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

    let clock = 1_000_000
    const gateway = createGateway(sources, 'local-secret', false, undefined, {
      now: () => clock,
      unhealthyCooldownMs: 60_000,
    })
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

    // 2b. While Host A is cooling down, the next request goes straight to Host B without hitting Host A again
    calls.length = 0
    const resCooldown = await gateway.request('/v1/responses', {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'pool/gpt-5.4', input: 'hi' }),
    })
    expect(resCooldown.status).toBe(200)
    expect(resCooldown.headers.get('x-modelbridge-source')).toBe('Host B')
    expect(calls).toHaveLength(1)
    expect(calls[0].model).toBe(`${hostBUuid}/gpt-5.4`)

    // 3. After cooldown expires, Host A offline (network error) -> fails over to Host B
    clock += 61_000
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

    // 4. After cooldown expires, client validation error (400) does NOT fail over to Host B
    clock += 61_000
    calls.length = 0
    hostAMode = '400'
    const res4 = await gateway.request('/v1/responses', {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'pool/gpt-5.4', input: 'bad' }),
    })
    expect(res4.status).toBe(400)
    expect(calls).toHaveLength(1)

    // 5. Direct pinned host request does NOT fail over when Host A is enabled and offline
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

    // 6. Disabling Host A removes its direct models, routes pool to Host B, AND
    //    reroutes legacy apps still pointing at Host A's direct model ID to Host B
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

    calls.length = 0
    const resLegacyDirect = await gateway.request('/v1/responses', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: `${hostA.id}/${hostAUuid}/gpt-5.4`,
        input: 'hi',
      }),
    })
    expect(resLegacyDirect.status).toBe(200)
    expect(resLegacyDirect.headers.get('x-modelbridge-source')).toBe('Host B')
    expect(calls).toHaveLength(1)
    expect(calls[0].model).toBe(`${hostBUuid}/gpt-5.4`)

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

  test('fails over quickly when primary host stalls before headers and resets cooldown on refresh/reorder', async () => {
    const hostAUuid = '11111111-1111-4111-8111-111111111111'
    const hostBUuid = '22222222-2222-4222-8222-222222222222'
    let stallHostA = true
    const hits: string[] = []

    const fetcher: SourceFetch = async (url, init) => {
      if (url.endsWith('/v1/models')) {
        const remoteId = url.includes('host-a') ? hostAUuid : hostBUuid
        return Response.json({
          object: 'list',
          data: [
            {
              id: `${remoteId}/gpt-5.4`,
              name: 'GPT-5.4',
              modelbridge: {
                protocol: 'responses',
                protocols: ['responses', 'chat-completions'],
              },
            },
          ],
        })
      }
      if (url.includes('host-a')) {
        hits.push('host-a')
        if (stallHostA) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => {
                const reason: unknown = init.signal?.reason
                reject(reason instanceof Error ? reason : new Error('aborted'))
              },
              { once: true },
            )
          })
        }
        return Response.json({ id: 'resp_a', output_text: 'ok-a' })
      }
      hits.push('host-b')
      return Response.json({ id: 'resp_b', output_text: 'ok-b' })
    }

    const sources = new SourceService(
      [],
      memoryCredentials(),
      () => {},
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
    await sources.add({
      label: 'Host B',
      kind: 'remote',
      baseUrl: 'https://host-b.example.test',
      protocol: 'responses',
      apiKey: 'key-b',
      shared: false,
    })

    const gateway = createGateway(sources, 'local-secret', false, undefined, {
      failoverHeaderTimeoutMs: 60,
      unhealthyCooldownMs: 60_000,
    })
    const headers = {
      Authorization: 'Bearer local-secret',
      'Content-Type': 'application/json',
    }

    const started = Date.now()
    const res1 = await gateway.request('/v1/responses', {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'pool/gpt-5.4', input: 'hi' }),
    })
    expect(res1.status).toBe(200)
    expect(res1.headers.get('x-modelbridge-source')).toBe('Host B')
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(hits).toEqual(['host-a', 'host-b'])

    // Manual refresh of Host A clears its cooldown immediately.
    stallHostA = false
    hits.length = 0
    await sources.refresh(hostA.id)
    const res2 = await gateway.request('/v1/responses', {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'pool/gpt-5.4', input: 'hi' }),
    })
    expect(res2.status).toBe(200)
    expect(res2.headers.get('x-modelbridge-source')).toBe('Host A')
    expect(hits).toEqual(['host-a'])
  })

  test('auto-refreshes stale remote host model UUID on 404 and retries with updated ID', async () => {
    let remoteUuid = '11111111-1111-4111-8111-111111111111'
    const newRemoteUuid = '99999999-9999-4999-8999-999999999999'
    const requestedModels: string[] = []

    const fetcher: SourceFetch = async (url, init) => {
      if (url.endsWith('/v1/models')) {
        return Response.json({
          object: 'list',
          data: [
            {
              id: `${remoteUuid}/gpt-5.4`,
              name: 'GPT-5.4',
              modelbridge: {
                protocol: 'responses',
                protocols: ['responses', 'chat-completions'],
              },
            },
          ],
        })
      }
      const parsed = JSON.parse(
        typeof init?.body === 'string' ? init.body : '{}',
      ) as { model: string }
      requestedModels.push(parsed.model)
      if (parsed.model !== `${remoteUuid}/gpt-5.4`) {
        return Response.json(
          { error: { message: 'Model is not available on this gateway.' } },
          { status: 404 },
        )
      }
      return Response.json({ id: 'resp_ok', output_text: 'recovered' })
    }

    const sources = new SourceService(
      [],
      memoryCredentials(),
      () => {},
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

    // Simulate Host A being reinstalled and generating a new internal Copilot UUID.
    remoteUuid = newRemoteUuid

    const gateway = createGateway(sources, 'local-secret')
    const res = await gateway.request('/v1/responses', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer local-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: `${hostA.id}/11111111-1111-4111-8111-111111111111/gpt-5.4`,
        input: 'hi',
      }),
    })
    expect(res.status).toBe(200)
    expect(requestedModels).toEqual([
      '11111111-1111-4111-8111-111111111111/gpt-5.4',
      `${newRemoteUuid}/gpt-5.4`,
    ])
  })

  test('recovers mid-conversation cross-host failover when Claude thinking signatures or Responses reasoning fail verification', async () => {
    const hostAUuid = '11111111-1111-4111-8111-111111111111'
    const hostBUuid = '22222222-2222-4222-8222-222222222222'
    const hostBPayloads: Record<string, unknown>[] = []

    const fetcher: SourceFetch = async (url, init) => {
      if (url.endsWith('/v1/models')) {
        const remoteId = url.includes('host-a') ? hostAUuid : hostBUuid
        return Response.json({
          object: 'list',
          data: [
            {
              id: `${remoteId}/claude-opus-4.6`,
              name: 'Claude Opus 4.6',
              modelbridge: {
                protocol: 'responses',
                protocols: ['responses', 'messages', 'chat-completions'],
              },
            },
            {
              id: `${remoteId}/gpt-5.4`,
              name: 'GPT-5.4',
              modelbridge: {
                protocol: 'responses',
                protocols: ['responses', 'chat-completions'],
              },
            },
          ],
        })
      }
      if (url.includes('host-a')) {
        return Response.json(
          { error: { message: 'rate limited' } },
          { status: 429 },
        )
      }
      const parsed = JSON.parse(
        typeof init?.body === 'string' ? init.body : '{}',
      ) as Record<string, unknown>
      hostBPayloads.push(parsed)
      if (url.endsWith('/v1/messages')) {
        const messages = parsed.messages as Array<{
          role: string
          content: Array<{ type: string }>
        }>
        const hasThinking = messages.some(
          (m) =>
            m.role === 'assistant'
            && Array.isArray(m.content)
            && m.content.some(
              (b) => b.type === 'thinking' || b.type === 'redacted_thinking',
            ),
        )
        if (hasThinking) {
          return Response.json(
            {
              type: 'error',
              error: {
                type: 'invalid_request_error',
                message: 'Invalid signature in thinking block',
              },
            },
            { status: 400 },
          )
        }
        return Response.json({
          id: 'msg_ok',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'continued cleanly' }],
        })
      }
      const input = parsed.input as Array<{ type?: string }>
      if (input.some((item) => item.type === 'reasoning')) {
        return Response.json(
          {
            error: {
              message:
                'The encrypted_content for reasoning item could not be verified.',
            },
          },
          { status: 400 },
        )
      }
      return Response.json({ id: 'resp_ok', output_text: 'continued cleanly' })
    }

    const sources = new SourceService(
      [],
      memoryCredentials(),
      () => {},
      fetcher,
    )
    await sources.add({
      label: 'Host A',
      kind: 'remote',
      baseUrl: 'https://host-a.example.test',
      protocol: 'responses',
      apiKey: 'key-a',
      shared: false,
    })
    await sources.add({
      label: 'Host B',
      kind: 'remote',
      baseUrl: 'https://host-b.example.test',
      protocol: 'responses',
      apiKey: 'key-b',
      shared: false,
    })

    const gateway = createGateway(sources, 'local-secret')
    const headers = {
      Authorization: 'Bearer local-secret',
      'Content-Type': 'application/json',
    }

    // 1. Claude Code (/v1/messages) with thinking + redacted_thinking from Host A fails over to Host B and strips rejected thinking
    const msgRes = await gateway.request('/v1/messages', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'pool/claude-opus-4.6',
        max_tokens: 100,
        messages: [
          { role: 'user', content: 'hi' },
          {
            role: 'assistant',
            content: [
              {
                type: 'thinking',
                thinking: 'hmm',
                signature: 'sig-from-host-a',
              },
              { type: 'redacted_thinking', data: 'opaque-from-host-a' },
              { type: 'text', text: 'hello' },
            ],
          },
          { role: 'user', content: 'next step' },
        ],
      }),
    })
    expect(msgRes.status).toBe(200)
    expect(msgRes.headers.get('x-modelbridge-source')).toBe('Host B')
    expect(hostBPayloads).toHaveLength(2)

    // 2. Codex / VS Code (/v1/responses) mid-tool-loop encrypted reasoning fails over to Host B and retries without reasoning
    hostBPayloads.length = 0
    const respRes = await gateway.request('/v1/responses', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'pool/gpt-5.4',
        input: [
          { type: 'message', role: 'user', content: 'run tool' },
          {
            type: 'reasoning',
            encrypted_content: 'enc-from-host-a-mid-tool-loop',
          },
          {
            type: 'function_call',
            call_id: 'call_1',
            name: 'shell',
            arguments: '{}',
          },
          { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
        ],
      }),
    })
    expect(respRes.status).toBe(200)
    expect(respRes.headers.get('x-modelbridge-source')).toBe('Host B')
    expect(hostBPayloads).toHaveLength(2)
  })

  test('host CopilotProvider retries native /v1/messages on thinking signature 400 and /v1/responses on mid-tool-loop reasoning 400', async () => {
    const sentMessages: Array<Record<string, unknown>> = []
    const sentResponses: Array<Record<string, unknown>> = []

    const fetcher: SourceFetch = async (url, init) => {
      if (url === 'https://api.github.com/copilot_internal/v2/token') {
        return Response.json({
          token: 'copilot-tok',
          refresh_in: 1800,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          endpoints: { api: 'https://api.githubcopilot.com' },
        })
      }
      if (url === 'https://api.github.com/user') {
        return Response.json({ login: 'tester' })
      }
      if (url === 'https://api.githubcopilot.com/models') {
        return Response.json({
          data: [
            {
              id: 'claude-opus-4.6',
              name: 'Claude Opus 4.6',
              supported_endpoints: ['/v1/messages', '/responses'],
            },
            {
              id: 'gpt-5.4',
              name: 'GPT-5.4',
              supported_endpoints: ['/responses'],
            },
          ],
        })
      }
      const parsed = JSON.parse(
        typeof init?.body === 'string' ? init.body : '{}',
      ) as Record<string, unknown>
      if (url.endsWith('/v1/messages')) {
        sentMessages.push(parsed)
        const messages = parsed.messages as Array<{
          role: string
          content: Array<{ type: string }>
        }>
        const hasThinking = messages.some(
          (m) =>
            m.role === 'assistant'
            && Array.isArray(m.content)
            && m.content.some(
              (b) => b.type === 'thinking' || b.type === 'redacted_thinking',
            ),
        )
        if (hasThinking) {
          return Response.json(
            {
              type: 'error',
              error: {
                type: 'invalid_request_error',
                message: 'Invalid signature in thinking block',
              },
            },
            { status: 400 },
          )
        }
        return Response.json({
          id: 'msg_native_ok',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'ok' }],
        })
      }
      if (url.endsWith('/responses')) {
        sentResponses.push(parsed)
        const input = parsed.input as Array<{ type?: string }>
        if (input.some((item) => item.type === 'reasoning')) {
          return Response.json(
            {
              error: {
                message: 'Encrypted reasoning item could not be verified.',
              },
            },
            { status: 400 },
          )
        }
        return Response.json({ id: 'resp_native_ok', output: [] })
      }
      return new Response('unexpected', { status: 404 })
    }

    const sources = new SourceService(
      [],
      memoryCredentials(),
      () => {},
      fetcher,
    )
    const copilot = await sources.addCopilot('gh-token', 'Host Copilot', true)
    const gateway = createGateway(sources, 'host-secret', true)
    const headers = {
      Authorization: 'Bearer host-secret',
      'Content-Type': 'application/json',
    }

    const msgRes = await gateway.request('/v1/messages', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: `${copilot.id}/claude-opus-4.6`,
        max_tokens: 100,
        messages: [
          { role: 'user', content: 'hi' },
          {
            role: 'assistant',
            content: [
              {
                type: 'thinking',
                thinking: 'plan',
                signature: 'other-host-sig',
              },
              { type: 'text', text: 'working' },
            ],
          },
          { role: 'user', content: 'continue' },
        ],
      }),
    })
    expect(msgRes.status).toBe(200)
    expect(sentMessages).toHaveLength(2)

    const respRes = await gateway.request('/v1/responses', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: `${copilot.id}/gpt-5.4`,
        input: [
          { type: 'message', role: 'user', content: 'run tool' },
          {
            type: 'reasoning',
            encrypted_content: 'other-host-mid-tool-loop',
          },
          {
            type: 'function_call',
            call_id: 'call_1',
            name: 'shell',
            arguments: '{}',
          },
          { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
        ],
      }),
    })
    expect(respRes.status).toBe(200)
    expect(sentResponses).toHaveLength(2)
  })
})
