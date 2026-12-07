import { expect, test } from 'bun:test'
import {
  COMPACT_CONTEXT_WINDOW,
  expandContextVariants,
  formatContextVariant,
  fullContextVariantId,
  resolveContextVariant,
  type AvailableModel,
} from '../src/contracts'
import { createGateway, SourceService } from '../src/runtime'

const sample = (
  id: string,
  extra: Partial<AvailableModel> = {},
): AvailableModel => ({
  id: `src/${id}`,
  name: id,
  sourceId: 'src',
  sourceLabel: 'GitHub Copilot',
  protocol: 'messages',
  protocols: ['messages', 'chat-completions'],
  supportsTools: true,
  ...extra,
})

test('formatContextVariant formats millions and thousands cleanly', () => {
  expect(formatContextVariant(1_000_000)).toEqual({
    suffix: '-1m',
    label: '1M',
  })
  expect(formatContextVariant(1_048_576)).toEqual({
    suffix: '-1m',
    label: '1M',
  })
  expect(formatContextVariant(1_500_000)).toEqual({
    suffix: '-1.5m',
    label: '1.5M',
  })
  expect(formatContextVariant(512_000)).toEqual({
    suffix: '-512k',
    label: '512k',
  })
  expect(formatContextVariant(256_000)).toEqual({
    suffix: '-256k',
    label: '256k',
  })
})

test('expandContextVariants splits >=512k models across all protocols with collision and output guards', () => {
  const models: AvailableModel[] = [
    sample('claude-opus-5.5', {
      name: 'Claude Opus 5.5',
      contextWindow: 1_000_000,
      maxOutputTokens: 300_000,
    }),
    sample('mid-512', {
      name: 'Mid 512',
      protocol: 'chat-completions',
      protocols: ['chat-completions'],
      contextWindow: 512_000,
      maxOutputTokens: 32_000,
    }),
    sample('gpt-5.4', {
      name: 'GPT-5.4',
      protocol: 'responses',
      protocols: ['responses', 'messages', 'chat-completions'],
      contextWindow: 400_000,
    }),
    sample('custom', { name: 'Custom', contextWindow: 1_000_000 }),
    sample('custom-1m', { name: 'Custom 1M', contextWindow: 1_000_000 }),
  ]

  const expanded = expandContextVariants(models)
  expect(expanded.map((item) => item.id)).toEqual([
    'src/claude-opus-5.5',
    'src/claude-opus-5.5-1m',
    'src/mid-512',
    'src/mid-512-512k',
    'src/gpt-5.4',
    'src/custom',
    'src/custom-1m',
  ])
  expect(expanded[0]).toMatchObject({
    name: 'Claude Opus 5.5 (256k)',
    contextWindow: COMPACT_CONTEXT_WINDOW,
    maxOutputTokens: COMPACT_CONTEXT_WINDOW,
  })
  expect(expanded[1]).toMatchObject({
    id: 'src/claude-opus-5.5-1m',
    name: 'Claude Opus 5.5 (1M)',
    contextWindow: 1_000_000,
    maxOutputTokens: 300_000,
  })
  expect(expanded[2]).toMatchObject({
    name: 'Mid 512 (256k)',
    contextWindow: COMPACT_CONTEXT_WINDOW,
    maxOutputTokens: 32_000,
  })
  expect(expanded[3]).toMatchObject({
    id: 'src/mid-512-512k',
    name: 'Mid 512 (512k)',
    contextWindow: 512_000,
  })
  expect(expanded[4]).toMatchObject({
    name: 'GPT-5.4',
    contextWindow: 400_000,
  })
  expect(expanded[5]).toMatchObject({
    name: 'Custom',
    contextWindow: 1_000_000,
  })
  expect(
    fullContextVariantId('src/claude-opus-5.5-1m', {
      contextWindow: 1_000_000,
    }),
  ).toBeNull()
  expect(
    resolveContextVariant(models, 'src/claude-opus-5.5-1m')?.contextWindow,
  ).toBe(1_000_000)
  expect(
    resolveContextVariant(models, 'src/claude-opus-5.5')?.contextWindow,
  ).toBe(COMPACT_CONTEXT_WINDOW)
  expect(resolveContextVariant(models, 'src/unknown')).toBeUndefined()
})

test('gateway resolves context variants across Messages and Chat Completions, handles [1m], and enforces sharing', async () => {
  const forwarded: Array<{ url: string; model?: string }> = []
  const sources = new SourceService(
    [],
    { get: () => 'synthetic', set: () => {}, remove: () => {} },
    () => {},
    async (url, init) => {
      if (url.endsWith('/models')) {
        const isChat = url.includes('chat.example')
        return Response.json({
          data:
            isChat ?
              [
                {
                  id: 'mid-chat',
                  modelbridge: {
                    protocol: 'chat-completions',
                    contextWindow: 512_000,
                  },
                },
              ]
            : [
                {
                  id: 'claude-opus-5.5',
                  modelbridge: {
                    protocol: 'messages',
                    contextWindow: 1_000_000,
                  },
                },
                {
                  id: 'claude-small',
                  modelbridge: {
                    protocol: 'messages',
                    contextWindow: 200_000,
                  },
                },
              ],
        })
      }
      const body = JSON.parse(
        typeof init?.body === 'string' ? init.body : '{}',
      ) as { model?: string }
      forwarded.push({ url, model: body.model })
      return Response.json(
        url.endsWith('/messages') ?
          {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: body.model,
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1 },
          }
        : {
            id: 'chat_1',
            object: 'chat.completion',
            model: body.model,
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'ok' },
                finish_reason: 'stop',
              },
            ],
          },
      )
    },
  )

  const messagesSource = await sources.add({
    label: 'Anthropic API',
    kind: 'api',
    baseUrl: 'https://messages.example/v1',
    protocol: 'messages',
    apiKey: 'synthetic',
    shared: true,
  })
  const chatSource = await sources.add({
    label: 'Chat API',
    kind: 'api',
    baseUrl: 'https://chat.example/v1',
    protocol: 'chat-completions',
    apiKey: 'synthetic',
    shared: true,
  })

  // /v1/models stays canonical (unexpanded) so remote clients do not double-expand.
  expect(sources.models().map((item) => item.id)).toEqual([
    `${messagesSource.id}/claude-opus-5.5`,
    `${messagesSource.id}/claude-small`,
    `${chatSource.id}/mid-chat`,
  ])

  // [1m] only resolves for >=1M models, never for <1M models.
  expect(
    sources.resolve(`${messagesSource.id}/claude-opus-5.5-1m[1m]`)?.model.id,
  ).toBe('claude-opus-5.5')
  expect(
    sources.resolve(`${messagesSource.id}/claude-opus-5.5[1m]`)?.model.id,
  ).toBe('claude-opus-5.5')
  expect(sources.resolve(`${messagesSource.id}/claude-small[1m]`)).toBeNull()
  expect(sources.resolve(`${chatSource.id}/mid-chat-512k[1m]`)).toBeNull()

  const gateway = createGateway(sources, 'local-key', true)
  const headers = {
    'x-api-key': 'local-key',
    'Content-Type': 'application/json',
  }

  // Messages accepts both -1m and -1m[1m] and forwards canonical model ID upstream.
  for (const model of [
    `${messagesSource.id}/claude-opus-5.5-1m`,
    `${messagesSource.id}/claude-opus-5.5-1m[1m]`,
  ]) {
    const res = await gateway.request('/v1/messages', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    })
    expect(res.status).toBe(200)
  }

  // Chat Completions accepts -512k and forwards canonical model ID upstream.
  const chatRes = await gateway.request('/v1/chat/completions', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: `${chatSource.id}/mid-chat-512k`,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  })
  expect(chatRes.status).toBe(200)

  expect(forwarded).toEqual([
    { url: 'https://messages.example/v1/messages', model: 'claude-opus-5.5' },
    { url: 'https://messages.example/v1/messages', model: 'claude-opus-5.5' },
    { url: 'https://chat.example/v1/chat/completions', model: 'mid-chat' },
  ])

  // Revoking model sharing blocks -1m and -1m[1m] variants immediately.
  sources.setShared(messagesSource.id, true, ['claude-small'])
  for (const model of [
    `${messagesSource.id}/claude-opus-5.5-1m`,
    `${messagesSource.id}/claude-opus-5.5-1m[1m]`,
  ]) {
    const res = await gateway.request('/v1/messages', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    })
    expect(res.status).toBe(404)
  }
})
