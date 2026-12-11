import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'bun:test'
import {
  CODEX_COMPACT_CONTEXT_WINDOW,
  codexFullContextSlug,
  createCodexCatalog,
} from '../src/harnesses/codex-catalog'
import { CodexConfigurations } from '../src/harnesses/codex-configurations'
import { createGateway, SourceService } from '../src/runtime'

test('Codex uses a native models envelope and exact qualified routes, with conservative capabilities', () => {
  const catalog = createCodexCatalog([
    {
      id: 'source/one',
      name: 'One',
      sourceId: 'source',
      sourceLabel: 'Host',
      protocol: 'responses',
      protocols: ['responses'],
      supportsTools: true,
      contextWindow: 32000,
    },
    {
      id: 'source/two',
      name: 'Two',
      sourceId: 'source',
      sourceLabel: 'Host',
      protocol: 'responses',
      protocols: ['responses'],
    },
    {
      id: 'source/messages',
      name: 'Messages',
      sourceId: 'source',
      sourceLabel: 'Host',
      protocol: 'messages',
      protocols: ['messages'],
    },
  ])
  expect(catalog.models.map((model) => model.slug)).toEqual([
    'source/one',
    'source/two',
  ])
  expect(catalog.models[0]).toMatchObject({
    display_name: 'One',
    shell_type: 'unified_exec',
    context_window: 32000,
    visibility: 'list',
    supported_in_api: true,
  })
  expect(
    catalog.models[0].model_messages.instructions_template.trim(),
  ).not.toBe('')
  expect(catalog.models[0].input_modalities).toEqual(['text'])
  expect(catalog.models[0].supports_reasoning_summary_parameter).toBe(false)
  expect(catalog.models[1]).toMatchObject({
    shell_type: 'disabled',
    context_window: 10000,
    supported_reasoning_levels: [],
  })
})

test('native catalog is authenticated, sharing-scoped and refreshed by deterministic ETag', async () => {
  const sources = new SourceService(
    [],
    { get: () => 'synthetic', set: () => {}, remove: () => {} },
    () => {},
    () =>
      Promise.resolve(
        Response.json({
          data: [
            {
              id: 'one',
              modelbridge: {
                protocol: 'responses',
                supportsTools: true,
                contextWindow: 32000,
              },
            },
          ],
        }),
      ),
  )
  const source = await sources.add({
    label: 'Host',
    kind: 'api',
    baseUrl: 'https://provider.example/v1',
    protocol: 'responses',
    apiKey: 'synthetic',
    shared: false,
  })

  const gateway = createGateway(sources, 'local', true)
  expect((await gateway.request('/v1/codex/models')).status).toBe(401)
  const headers = { Authorization: 'Bearer local' }
  expect((await gateway.request('/v1/codex/models', { headers })).status).toBe(
    422,
  )
  sources.setShared(source.id, true)
  const first = await gateway.request('/v1/codex/models', { headers })
  expect(await first.json()).toMatchObject({
    models: [{ slug: `${source.id}/one`, shell_type: 'unified_exec' }],
  })
  const etag = first.headers.get('etag')
  if (!etag) throw new Error('Native catalog is missing ETag.')
  expect(
    (
      await gateway.request('/v1/codex/models', {
        headers: { ...headers, 'If-None-Match': etag },
      })
    ).status,
  ).toBe(304)
  await sources.add({
    label: 'Another host',
    kind: 'api',
    baseUrl: 'https://another.example/v1',
    protocol: 'responses',
    apiKey: 'synthetic',
    shared: true,
  })
  const changed = await gateway.request('/v1/codex/models', {
    headers: { ...headers, 'If-None-Match': etag },
  })
  expect(changed.status).toBe(200)
  expect(changed.headers.get('etag')).not.toBe(etag)
  expect(await changed.json()).toMatchObject({ models: [{}, {}] })
  sources.setShared(source.id, false)
  const remaining = sources.list().find((item) => item.id !== source.id)
  if (!remaining) throw new Error('Additional test source is missing.')
  sources.setShared(remaining.id, false)
  expect(
    (
      await gateway.request('/v1/codex/models', {
        headers: { ...headers, 'If-None-Match': etag },
      })
    ).status,
  ).toBe(422)
})

test('native catalog filters model selections and invalidates a cached catalog when access changes', async () => {
  const sources = new SourceService(
    [],
    { get: () => 'synthetic', set: () => {}, remove: () => {} },
    () => {},
    async () => Response.json({ data: [{ id: 'one' }, { id: 'two' }] }),
  )
  const source = await sources.add({
    label: 'Selected host',
    kind: 'api',
    baseUrl: 'https://provider.example/v1',
    protocol: 'responses',
    apiKey: 'synthetic',
    shared: true,
  })
  const remote = createGateway(sources, 'remote-key', true)
  const headers = { Authorization: 'Bearer remote-key' }
  const all = await remote.request('/v1/codex/models', { headers })
  const etag = all.headers.get('etag')
  if (!etag) throw new Error('Missing catalog ETag.')
  sources.setShared(source.id, true, ['two'])
  const selected = await remote.request('/v1/codex/models', {
    headers: { ...headers, 'If-None-Match': etag },
  })
  expect(selected.status).toBe(200)
  expect(selected.headers.get('etag')).not.toBe(etag)
  expect(await selected.json()).toMatchObject({
    models: [{ slug: `${source.id}/two` }],
  })
  sources.setShared(source.id, true, [])
  expect((await remote.request('/v1/codex/models', { headers })).status).toBe(
    422,
  )
  const local = createGateway(sources, 'local-key')
  const localCatalog = await local.request('/v1/codex/models', {
    headers: { Authorization: 'Bearer local-key' },
  })
  expect(await localCatalog.json()).toMatchObject({
    models: [{ slug: `${source.id}/one` }, { slug: `${source.id}/two` }],
  })
})

test('Codex catalog enforces the actual native client response-size limit', async () => {
  const sources = new SourceService(
    [],
    { get: () => 'synthetic', set: () => {}, remove: () => {} },
    () => {},
    () =>
      Promise.resolve(
        Response.json({
          data: Array.from({ length: 2000 }, (_, index) => ({
            id: `model-${index}`,
            name: 'Model'.repeat(20),
          })),
        }),
      ),
  )
  await sources.add({
    label: 'Catalog limit fixture',
    kind: 'api',
    baseUrl: 'https://provider.example/v1',
    protocol: 'responses',
    apiKey: 'synthetic',
    shared: false,
  })
  const response = await createGateway(sources, 'local').request(
    '/v1/codex/models',
    { headers: { Authorization: 'Bearer local' } },
  )
  expect(response.status).toBe(413)
  expect(await response.text()).toContain('1 MiB')
})

test('Codex catalog splits >=512k models into 256k default and full-context variants without slug collisions', () => {
  const catalog = createCodexCatalog([
    {
      id: 'copilot/claude-opus-5.5',
      name: 'Claude Opus 5.5',
      sourceId: 'copilot',
      sourceLabel: 'GitHub Copilot',
      protocol: 'responses',
      protocols: ['responses'],
      supportsTools: true,
      contextWindow: 1_000_000,
      maxOutputTokens: 64_000,
    },
    {
      id: 'copilot/gemini-4-neon',
      name: 'Gemini 4 Neon',
      sourceId: 'copilot',
      sourceLabel: 'GitHub Copilot',
      protocol: 'responses',
      protocols: ['responses'],
      supportsTools: true,
      contextWindow: 1_048_576,
    },
    {
      id: 'copilot/mid-512',
      name: 'Mid 512',
      sourceId: 'copilot',
      sourceLabel: 'GitHub Copilot',
      protocol: 'responses',
      protocols: ['responses'],
      supportsTools: true,
      contextWindow: 512_000,
    },
    {
      id: 'copilot/gpt-5.4',
      name: 'GPT-5.4',
      sourceId: 'copilot',
      sourceLabel: 'GitHub Copilot',
      protocol: 'responses',
      protocols: ['responses'],
      supportsTools: true,
      contextWindow: 400_000,
    },
    // Upstream already publishes both base and `-1m`; collision guard keeps both intact.
    {
      id: 'copilot/custom',
      name: 'Custom',
      sourceId: 'copilot',
      sourceLabel: 'GitHub Copilot',
      protocol: 'responses',
      protocols: ['responses'],
      supportsTools: true,
      contextWindow: 1_000_000,
    },
    {
      id: 'copilot/custom-1m',
      name: 'Custom Native 1M',
      sourceId: 'copilot',
      sourceLabel: 'GitHub Copilot',
      protocol: 'responses',
      protocols: ['responses'],
      supportsTools: true,
      contextWindow: 1_000_000,
    },
  ])

  expect(catalog.models.map((m) => m.slug)).toEqual([
    'copilot/claude-opus-5.5',
    'copilot/claude-opus-5.5-1m',
    'copilot/gemini-4-neon',
    'copilot/gemini-4-neon-1m',
    'copilot/mid-512',
    'copilot/mid-512-512k',
    'copilot/gpt-5.4',
    'copilot/custom',
    'copilot/custom-1m',
  ])

  const bySlug = new Map(catalog.models.map((m) => [m.slug, m]))
  expect(bySlug.get('copilot/claude-opus-5.5')).toMatchObject({
    display_name: 'Claude Opus 5.5 (256k)',
    context_window: CODEX_COMPACT_CONTEXT_WINDOW,
    max_context_window: CODEX_COMPACT_CONTEXT_WINDOW,
    max_output_tokens: 64_000,
    supports_search_tool: true,
  })
  expect(bySlug.get('copilot/claude-opus-5.5-1m')).toMatchObject({
    display_name: 'Claude Opus 5.5 (1M)',
    context_window: 1_000_000,
    max_context_window: 1_000_000,
    max_output_tokens: 64_000,
    supports_search_tool: true,
  })
  expect(bySlug.get('copilot/gemini-4-neon-1m')).toMatchObject({
    display_name: 'Gemini 4 Neon (1M)',
    context_window: 1_048_576,
    max_context_window: 1_048_576,
  })
  expect(bySlug.get('copilot/mid-512-512k')).toMatchObject({
    display_name: 'Mid 512 (512k)',
    context_window: 512_000,
    max_context_window: 512_000,
  })
  expect(bySlug.get('copilot/gpt-5.4')).toMatchObject({
    display_name: 'GPT-5.4',
    context_window: 400_000,
    max_context_window: 400_000,
  })
  expect(bySlug.get('copilot/custom')).toMatchObject({
    display_name: 'Custom',
    context_window: 1_000_000,
  })
  expect(
    codexFullContextSlug('copilot/claude-opus-5.5', {
      protocol: 'responses',
      contextWindow: 1_000_000,
    }),
  ).toBe('copilot/claude-opus-5.5-1m')
})

test('gateway resolves Codex full-context variant slugs and strips the suffix upstream while respecting sharing', async () => {
  const upstreamModels: string[] = []
  const sources = new SourceService(
    [],
    { get: () => 'synthetic', set: () => {}, remove: () => {} },
    () => {},
    async (url, init) => {
      if (url.endsWith('/models')) {
        return Response.json({
          data: [
            {
              id: 'claude-opus-5.5',
              modelbridge: {
                protocol: 'responses',
                supportsTools: true,
                contextWindow: 1_000_000,
              },
            },
          ],
        })
      }
      const rawBody = typeof init?.body === 'string' ? init.body : '{}'
      const body = JSON.parse(rawBody) as { model?: string }
      upstreamModels.push(body.model ?? '')
      return Response.json({ id: 'resp_1', status: 'completed', output: [] })
    },
  )
  const source = await sources.add({
    label: 'Host',
    kind: 'api',
    baseUrl: 'https://provider.example/v1',
    protocol: 'responses',
    apiKey: 'synthetic',
    shared: true,
  })

  const fullSlug = `${source.id}/claude-opus-5.5-1m`
  expect(sources.resolve(fullSlug)?.model.id).toBe('claude-opus-5.5')

  const gateway = createGateway(sources, 'local-key', true)
  const res = await gateway.request('/v1/responses', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer local-key',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ model: fullSlug, input: 'hi' }),
  })
  expect(res.status).toBe(200)
  expect(upstreamModels).toEqual(['claude-opus-5.5'])

  // Revoking model access also blocks the -1m variant slug.
  sources.setShared(source.id, true, [])
  const revoked = await gateway.request('/v1/responses', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer local-key',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ model: fullSlug, input: 'hi' }),
  })
  expect(revoked.status).toBe(404)
})

test('CodexConfigurations accepts full-context variant slugs without flagging missingModel', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-codex-variant-'))
  try {
    const store = new Map<string, string>()
    const configs = await CodexConfigurations.open(
      path.join(dir, 'config.toml'),
      path.join(dir, 'codex'),
      {
        get: (id) => {
          const v = store.get(id)
          if (!v) throw new Error('missing')
          return v
        },
        set: (id, value) => {
          store.set(id, value)
        },
        remove: (id) => {
          store.delete(id)
        },
      },
      { command: 'modelbridge', args: ['credential'] },
    )
    const models = [
      {
        id: 'copilot/claude-opus-5.5',
        name: 'Claude Opus 5.5',
        sourceId: 'copilot',
        sourceLabel: 'GitHub Copilot',
        protocol: 'responses' as const,
        protocols: ['responses' as const],
        supportsTools: true,
        contextWindow: 1_000_000,
      },
    ]
    const preview = configs.preview(
      'Opus 1M',
      'copilot/claude-opus-5.5-1m',
      models,
      'http://127.0.0.1:4321/v1',
    )
    await configs.apply(preview.id)
    const status = configs.status(models)
    expect(status.effective.model).toBe('copilot/claude-opus-5.5-1m')
    expect(status.missingModel).toBe(false)
    expect(status.catalogStale).toBe(false)

    // Picker changes rewrite only the ModelBridge-owned catalog file.
    const config = fs.readFileSync(path.join(dir, 'config.toml'), 'utf8')
    const updated = [
      ...models,
      {
        ...models[0],
        id: 'copilot/gpt-6',
        name: 'GPT-6',
        contextWindow: 400_000,
      },
    ]
    expect(configs.status(updated).catalogStale).toBe(true)
    expect(await configs.syncCatalog(updated)).toBe(true)
    expect(configs.status(updated).catalogStale).toBe(false)
    expect(fs.readFileSync(path.join(dir, 'config.toml'), 'utf8')).toBe(config)
    expect(fs.readFileSync(preview.catalogPath, 'utf8')).toContain(
      'copilot/gpt-6',
    )
    // A catalog without the configured default needs a full re-apply.
    expect(await configs.syncCatalog([updated[1]])).toBe(false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
