import { expect, test } from 'bun:test'
import { createGateway, SourceService } from '../src/runtime'
import type { Credentials } from '../src/contracts'
import { applyAnthropicHeaders } from '../src/providers/anthropic-headers'

test('only Anthropic capability/version headers are copied and absent values preserve defaults', () => {
  const headers = new Headers({ 'anthropic-version': 'default' })
  applyAnthropicHeaders(headers)
  expect(headers.get('anthropic-version')).toBe('default')
  applyAnthropicHeaders(headers, {
    beta: 'future-tools-beta',
    version: '2023-06-01',
  })
  expect(headers.get('anthropic-beta')).toBe('future-tools-beta')
  expect(headers.get('anthropic-version')).toBe('2023-06-01')
})

test('Claude native Messages routes preserve tool-search fields, reasoning and beta headers across a remote hop without leaking client auth', async () => {
  const values = new Map<string, string>()
  const credentials: Credentials = {
    get: (id) => values.get(id) ?? '',
    set: (id, value) => {
      values.set(id, value)
    },
    remove: (id) => {
      values.delete(id)
    },
  }
  const received: Record<string, unknown>[] = []
  let receivedHeaders = new Headers()
  const sources = new SourceService(
    [],
    credentials,
    () => {},
    async (url, init) => {
      if (url.endsWith('/models'))
        return Response.json({ data: [{ id: 'claude-sonnet-5.5' }] })
      if (typeof init?.body !== 'string')
        throw new Error('Expected a JSON request body.')
      received.push(JSON.parse(init.body) as Record<string, unknown>)
      receivedHeaders = new Headers(init?.headers)
      return new Response(
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        {
          headers: { 'content-type': 'text/event-stream' },
        },
      )
    },
  )
  const source = await sources.add({
    kind: 'api',
    label: 'Synthetic Claude',
    baseUrl: 'https://provider.example/v1',
    protocol: 'messages',
    apiKey: 'upstream-secret',
    shared: true,
  })
  const host = createGateway(sources, 'host-key', true)
  const consumer = new SourceService(
    [],
    credentials,
    () => {},
    async (url, init) => host.request(new URL(url).pathname, init),
  )
  const remote = await consumer.add({
    kind: 'remote',
    label: 'Host',
    baseUrl: 'https://host.example/v1',
    protocol: 'messages',
    apiKey: 'host-key',
    shared: false,
  })
  const gateway = createGateway(consumer, 'local-key')
  const payload = {
    model: `${remote.id}/${source.id}/claude-sonnet-5.5`,
    stream: true,
    max_tokens: 100,
    tools: [
      {
        name: 'mcp_read',
        input_schema: { type: 'object' },
        defer_loading: true,
      },
    ],
    messages: [
      {
        role: 'assistant',
        content: [
          {
            type: 'thinking',
            thinking: 'reasoning',
            signature: 'synthetic-signed-thinking',
          },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tool_1',
            content: [{ type: 'tool_reference', tool_name: 'mcp_read' }],
          },
        ],
      },
    ],
  }
  const response = await gateway.request('/v1/messages?beta=true', {
    method: 'POST',
    headers: {
      'x-api-key': 'local-key',
      Authorization: 'Bearer local-key',
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'tool-search-beta,future-beta',
      'x-client-secret': 'do-not-forward',
    },
    body: JSON.stringify(payload),
  })
  expect(response.status).toBe(200)
  expect(await response.text()).toContain('message_stop')
  expect(received[0]).toEqual({ ...payload, model: 'claude-sonnet-5.5' })
  expect(receivedHeaders.get('x-api-key')).toBe('upstream-secret')
  expect(receivedHeaders.get('authorization')).toBeNull()
  expect(receivedHeaders.get('x-client-secret')).toBeNull()
  expect(receivedHeaders.get('anthropic-beta')).toBe(
    'tool-search-beta,future-beta',
  )
  expect(receivedHeaders.get('anthropic-version')).toBe('2023-06-01')
})
