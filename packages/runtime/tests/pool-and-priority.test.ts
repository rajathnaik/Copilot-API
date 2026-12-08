import { describe, expect, test } from 'bun:test'
import {
  POOL_SOURCE_ID,
  canonicalModelId,
  type Credentials,
} from '../src/contracts'
import { createGateway } from '../src/routing/gateway'
import { SourceService, type SourceFetch } from '../src/sources/source-service'

function memoryCredentials(): Credentials {
  const values = new Map<string, string>()
  return {
    get(id) {
      const value = values.get(id)
      if (!value) throw new Error(`Missing credential ${id}`)
      return value
    },
    async set(id, value) {
      values.set(id, value)
    },
    async remove(id) {
      values.delete(id)
    },
  }
}

describe('multi-host enable, priority ordering, and pooled failover', () => {
  test('canonicalModelId strips remote source UUID prefixes', () => {
    expect(canonicalModelId('gpt-5.4')).toBe('gpt-5.4')
    expect(
      canonicalModelId('11111111-1111-4111-8111-111111111111/gpt-5.4'),
    ).toBe('gpt-5.4')
    expect(
      canonicalModelId(
        '11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/claude-opus-4.6',
      ),
    ).toBe('claude-opus-4.6')
  })

  test('pools identical models across remote hosts in priority order and respects enable toggle', async () => {
    const hostAUuid = '11111111-1111-4111-8111-111111111111'
    const hostBUuid = '22222222-2222-4222-8222-222222222222'

    const calls: Array<{ url: string; model?: string }> = []
    let hostAMode: 'ok' | '429' | '503' | '400' | 'offline' = 'ok'

    const fetcher: SourceFetch = async (url, init) => {
      if (url.endsWith('/v1/models')) {
        const remoteId = url.includes('host-a') ? hostAUuid : hostBUuid
        return new Response(
          JSON.stringify({
            object: 'list',
            data: [
              {
                id: `${remoteId}/gpt-5.4`,
                name: 'GPT-5.4',
                modelbridge: {
                  protocol: 'responses',
                  protocols: ['responses', 'chat-completions'],
                  contextWindow: 1_000_000,
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }

      const rawBody = typeof init?.body === 'string' ? init.body : '{}'
      const parsed = JSON.parse(rawBody) as { model?: string }
      calls.push({ url, model: parsed.model })

      if (url.includes('host-a')) {
        if (hostAMode === 'offline') throw new TypeError('fetch failed')
        if (hostAMode === '429')
          return new Response(
            JSON.stringify({ error: { message: 'rate limited' } }),
            {
              status: 429,
              headers: { 'content-type': 'application/json' },
            },
          )
        if (hostAMode === '503')
          return new Response(
            JSON.stringify({ error: { message: 'tunnel down' } }),
            {
              status: 503,
              headers: { 'content-type': 'application/json' },
            },
          )
        if (hostAMode === '400')
          return new Response(
            JSON.stringify({ error: { message: 'bad input' } }),
            {
              status: 400,
              headers: { 'content-type': 'application/json' },
            },
          )
        return new Response(
          JSON.stringify({ id: 'resp_a', output_text: 'from-host-a' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }

      return new Response(
        JSON.stringify({ id: 'resp_b', output_text: 'from-host-b' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const creds = memoryCredentials()
    let saved: ReturnType<SourceService['list']> = []
    const sources = new SourceService(
      [],
      creds,
      (next) => {
        saved = next
      },
      fetcher,
    )

    const hostA = await sources.add({
      label: 'Host A',
      kind: 'remote',
      baseUrl: 'https://host-a.example.test',
      protocol: 'responses',
      apiKey: 'key-a',
      shared: false,
    })
    // Single source does not emit pool models yet.
    expect(sources.models().some((m) => m.sourceId === POOL_SOURCE_ID)).toBe(
      false,
    )

    const hostB = await sources.add({
      label: 'Host B',
      kind: 'remote',
      baseUrl: 'https://host-b.example.test',
      protocol: 'responses',
      apiKey: 'key-b',
      shared: false,
    })

    // With 2 hosts, pool/gpt-5.4 is exposed with priority order [hostA, hostB].
    const poolModel = sources.models().find((m) => m.id === 'pool/gpt-5.4')
    expect(poolModel).toBeDefined()
    expect(poolModel?.poolSourceIds).toEqual([hostA.id, hostB.id])

    const gateway = createGateway(sources, 'local-secret')
    const headers = {
      Authorization: 'Bearer local-secret',
      'Content-Type': 'application/json',
    }

    // 1. Healthy pool routes to #1 (Host A)
    calls.length = 0
    const res1 = await gateway.request('/v1/responses', {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'pool/gpt-5.4', input: 'hi' }),
    })
    expect(res1.status).toBe(200)
    expect(res1.headers.get('x-modelbridge-source')).toBe('Host A')
    expect(calls).toHaveLength(1)
    expect(calls[0].model).toBe(`${hostAUuid}/gpt-5.4`)

    // 2. Host A rate-limited (429) -> automatically fails over to #2 (Host B)
    calls.length = 0
    hostAMode = '429'
    const res2 = await gateway.request('/v1/responses', {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'pool/gpt-5.4', input: 'hi' }),
    })
    expect(res2.status).toBe(200)
    expect(res2.headers.get('x-modelbridge-source')).toBe('Host B')
    expect(calls).toHaveLength(2)
    expect(calls[1].model).toBe(`${hostBUuid}/gpt-5.4`)

    // 3. Host A offline (network error) -> automatically fails over to Host B
    calls.length = 0
    hostAMode = 'offline'
    const res3 = await gateway.request('/v1/responses', {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'pool/gpt-5.4', input: 'hi' }),
    })
    expect(res3.status).toBe(200)
    expect(res3.headers.get('x-modelbridge-source')).toBe('Host B')
    expect(calls).toHaveLength(2)

    // 4. Client validation error (400) does NOT fail over to Host B
    calls.length = 0
    hostAMode = '400'
    const res4 = await gateway.request('/v1/responses', {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'pool/gpt-5.4', input: 'bad' }),
    })
    expect(res4.status).toBe(400)
    expect(calls).toHaveLength(1)

    // 5. Direct pinned host request does NOT fail over when Host A is offline
    calls.length = 0
    hostAMode = 'offline'
    const resPinned = await gateway.request('/v1/responses', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: `${hostA.id}/${hostAUuid}/gpt-5.4`,
        input: 'hi',
      }),
    })
    expect(resPinned.status).toBe(502)
    expect(calls).toHaveLength(1)

    // 6. Disabling Host A removes its direct models and routes pool directly to Host B without touching Host A
    hostAMode = 'ok'
    sources.setEnabled(hostA.id, false)
    expect(saved.find((s) => s.id === hostA.id)?.enabled).toBe(false)
    expect(sources.models().some((m) => m.sourceId === hostA.id)).toBe(false)
    expect(
      sources.models().find((m) => m.id === 'pool/gpt-5.4')?.poolSourceIds,
    ).toEqual([hostB.id])

    calls.length = 0
    const resDisabled = await gateway.request('/v1/responses', {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'pool/gpt-5.4', input: 'hi' }),
    })
    expect(resDisabled.status).toBe(200)
    expect(resDisabled.headers.get('x-modelbridge-source')).toBe('Host B')
    expect(calls).toHaveLength(1)

    // 7. Re-enabling Host A and reordering Host B above Host A routes to Host B first
    sources.setEnabled(hostA.id, true)
    sources.reorder([hostB.id, hostA.id])
    expect(sources.list().map((s) => s.id)).toEqual([hostB.id, hostA.id])
    expect(
      sources.models().find((m) => m.id === 'pool/gpt-5.4')?.poolSourceIds,
    ).toEqual([hostB.id, hostA.id])

    calls.length = 0
    const resReordered = await gateway.request('/v1/responses', {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'pool/gpt-5.4', input: 'hi' }),
    })
    expect(resReordered.status).toBe(200)
    expect(resReordered.headers.get('x-modelbridge-source')).toBe('Host B')
    expect(calls).toHaveLength(1)
  })
})
