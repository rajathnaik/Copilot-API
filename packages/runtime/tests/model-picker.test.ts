import { expect, test } from 'bun:test'
import { modelProtocolHeader, type AvailableModel } from '../src/contracts'
import { expandContextVariants } from '../src/harnesses/context-variants'
import { createCodexCatalog } from '../src/harnesses/codex-catalog'
import { createGateway, SourceService } from '../src/runtime'
import {
  appModelKey,
  curatedModels,
  equivalentPickerModel,
  modelsForApp,
  pickerCandidates,
  updatePicker,
} from '../src/sources/model-picker'

const hostA = '00000000-0000-4000-8000-00000000000a'
const hostB = '00000000-0000-4000-8000-00000000000b'

const model = (
  sourceId: string,
  id: string,
  extra: Partial<AvailableModel> = {},
): AvailableModel => ({
  id: `${sourceId}/${id}`,
  name: id,
  sourceId,
  sourceLabel: sourceId === 'pool' ? 'Host pool' : `Host ${sourceId.slice(-1)}`,
  protocol: 'responses',
  protocols: ['responses'],
  ...extra,
})

// Two hosts serving the same three models: the pool entry plus both direct
// entries, the way SourceService.models() lists them.
const listed = [
  model('pool', 'gpt-6', { reasoningEfforts: ['low', 'medium', 'high'] }),
  model('pool', 'claude-opus-5', { contextWindow: 1_000_000 }),
  model('pool', 'legacy', { pickerEnabled: false }),
  ...[hostA, hostB].flatMap((host) => [
    model(host, 'gpt-6', { reasoningEfforts: ['low', 'medium', 'high'] }),
    model(host, 'claude-opus-5', { contextWindow: 1_000_000 }),
    model(host, 'legacy', { pickerEnabled: false }),
  ]),
]

test('the curated list has one pooled entry per model and follows Copilot picker flags', () => {
  const curated = curatedModels(listed, { models: {} })
  expect(curated.map((item) => item.id)).toEqual([
    'pool/gpt-6',
    'pool/claude-opus-5',
  ])
  const shown = curatedModels(listed, {
    models: { legacy: { visible: true }, 'gpt-6': { visible: false } },
  })
  expect(shown.map((item) => item.id)).toEqual([
    'pool/claude-opus-5',
    'pool/legacy',
  ])
  // Hiding everything would leave apps with nothing to use.
  const hidden = curatedModels(listed, {
    models: Object.fromEntries(
      ['gpt-6', 'claude-opus-5', 'legacy'].map((id) => [
        id,
        { visible: false },
      ]),
    ),
  })
  expect(hidden).toHaveLength(3)
})

test('pins, effort and extended context shape the app catalogs', () => {
  const curated = curatedModels(listed, {
    models: {
      'gpt-6': { pinnedSourceId: hostB, effort: 'high' },
      'claude-opus-5': { extendedContext: true },
    },
  })
  expect(curated[0]).toMatchObject({
    id: `${hostB}/gpt-6`,
    pinned: true,
    defaultEffort: 'high',
  })
  const catalog = createCodexCatalog(curated)
  expect(catalog.models.map((item) => item.slug)).toEqual([
    `${hostB}/gpt-6`,
    'pool/claude-opus-5',
    'pool/claude-opus-5-1m',
  ])
  expect(catalog.models[0]).toMatchObject({
    display_name: 'gpt-6 (Host b)',
    default_reasoning_level: 'high',
  })

  const compactOnly = expandContextVariants(
    curatedModels(listed, { models: {} }),
  )
  expect(
    compactOnly.map((item) => [item.id, item.name, item.contextWindow]),
  ).toEqual([
    ['pool/gpt-6', 'gpt-6', undefined],
    ['pool/claude-opus-5', 'claude-opus-5', 256_000],
  ])
})

test('picker changes merge, clear and mark models as seen', () => {
  expect(
    pickerCandidates(listed, { models: {} }).some((item) => item.isNew),
  ).toBe(false)
  let settings = updatePicker({ models: {} }, listed.slice(0, 1), {
    'gpt-6': { visible: false, effort: 'low' },
  })
  expect(settings).toEqual({
    models: { 'gpt-6': { visible: false, effort: 'low' } },
    seen: ['gpt-6'],
  })
  const fresh = pickerCandidates(listed, settings)
  expect(
    fresh.filter((item) => item.isNew).map((item) => item.canonicalId),
  ).toEqual(['claude-opus-5', 'legacy'])
  expect(fresh[0]).toMatchObject({ visible: false, effort: 'low' })
  expect(fresh[1]).toMatchObject({
    supportsExtendedContext: true,
    hosts: [
      { sourceId: hostA, modelId: `${hostA}/claude-opus-5` },
      { sourceId: hostB, modelId: `${hostB}/claude-opus-5` },
    ],
  })
  settings = updatePicker(settings, listed, { 'gpt-6': { effort: null } })
  expect(settings.models).toEqual({ 'gpt-6': { visible: false } })
  settings = updatePicker(settings, listed, { 'gpt-6': null })
  expect(settings.models).toEqual({})
  expect(settings.seen).toEqual(['claude-opus-5', 'gpt-6', 'legacy'])
  expect(updatePicker(settings, listed, {}, { reset: true }).models).toEqual({})
})

test('apps configured with a host or full-context ID move to the curated entry', () => {
  const curated = curatedModels(listed, { models: {} })
  expect(equivalentPickerModel(curated, `${hostA}/gpt-6`)).toBe('pool/gpt-6')
  expect(equivalentPickerModel(curated, `${hostA}/claude-opus-5-1m`)).toBe(
    'pool/claude-opus-5',
  )
  const extended = curatedModels(listed, {
    models: { 'claude-opus-5': { extendedContext: true } },
  })
  expect(equivalentPickerModel(extended, `${hostA}/claude-opus-5-1m`)).toBe(
    'pool/claude-opus-5-1m',
  )
  expect(equivalentPickerModel(curated, `${hostA}/legacy`)).toBeNull()
})

test('per-app selections narrow and cap the models one app lists', () => {
  const curated = curatedModels(listed, { models: {} })
  const router = model('router', 'frontier-lite')
  const all = [...curated, router]
  let settings = updatePicker(
    { models: {} },
    listed,
    {},
    {
      apps: {
        codex: { models: ['claude-opus-5', 'router/frontier-lite'] },
        hermes: { contextLimit: 200_000 },
      },
    },
  )
  expect(appModelKey(router)).toBe('router/frontier-lite')
  expect(modelsForApp(all, settings, 'codex').map((item) => item.id)).toEqual([
    'pool/claude-opus-5',
    'router/frontier-lite',
  ])
  expect(modelsForApp(all, settings, undefined)).toBe(all)
  const capped = modelsForApp(all, settings, 'hermes')
  expect(capped).toHaveLength(3)
  expect(capped[1]).toMatchObject({
    contextWindow: 200_000,
    contextVariants: false,
  })
  // A partial change keeps the other field; an emptied app is dropped.
  settings = updatePicker(
    settings,
    listed,
    {},
    {
      apps: {
        codex: { contextLimit: 128_000 },
        hermes: { contextLimit: null },
      },
    },
  )
  expect(settings.apps).toEqual({
    codex: {
      models: ['claude-opus-5', 'router/frontier-lite'],
      contextLimit: 128_000,
    },
  })
  // A selection that matches nothing falls back to every model.
  settings = updatePicker(
    settings,
    listed,
    {},
    {
      apps: { codex: { models: ['gone'] } },
    },
  )
  expect(modelsForApp(all, settings, 'codex')).toHaveLength(3)
  expect(
    updatePicker(settings, listed, {}, { apps: { codex: null } }).apps,
  ).toBeUndefined()
})

test('the local gateway lists the curated picker while hidden models stay listable and shared lists stay complete', async () => {
  const sources = new SourceService(
    [],
    { get: () => 'synthetic', set: () => {}, remove: () => {} },
    () => {},
    async () =>
      Response.json({
        data: [
          { id: 'one', modelbridge: { protocol: 'responses' } },
          {
            id: 'two',
            modelbridge: { protocol: 'responses', pickerEnabled: false },
          },
        ],
      }),
  )
  for (const label of ['First', 'Second'])
    await sources.add({
      label,
      kind: 'remote',
      baseUrl: `https://${label.toLowerCase()}.example/v1`,
      protocol: 'responses',
      apiKey: 'synthetic',
      shared: true,
    })
  let saved: unknown
  sources.usePicker(undefined, (next) => {
    saved = next
  })
  const local = createGateway(sources, 'local')
  const headers = { Authorization: 'Bearer local' }
  const ids = async (
    gateway: typeof local,
    url: string,
    auth: Record<string, string> = headers,
  ) =>
    (
      (await (await gateway.request(url, { headers: auth })).json()) as {
        data: Array<{ id: string }>
      }
    ).data.map((item) => item.id)
  expect(await ids(local, '/v1/models')).toEqual(['pool/one'])
  expect(await ids(local, '/v1/models?all=1')).toHaveLength(6)
  sources.setPicker(
    updatePicker(sources.pickerSettings(), sources.models(), {
      two: { visible: true },
    }),
  )
  expect(saved).toMatchObject({ models: { two: { visible: true } } })
  expect(await ids(local, '/v1/models')).toEqual(['pool/one', 'pool/two'])
  // An app that names itself lists only its own selection.
  sources.setPicker(
    updatePicker(
      sources.pickerSettings(),
      sources.models(),
      {},
      { apps: { hermes: { models: ['two'] } } },
    ),
  )
  expect(
    await ids(local, '/v1/models', {
      ...headers,
      'x-modelbridge-app': 'hermes',
    }),
  ).toEqual(['pool/two'])
  expect(await ids(local, '/v1/models')).toEqual(['pool/one', 'pool/two'])
  const remote = createGateway(sources, 'remote', true)
  expect(
    await ids(remote, '/v1/models', { Authorization: 'Bearer remote' }),
  ).toHaveLength(4)
})

test('model protocol header exposes only models assigned to each Hermes transport', async () => {
  const sources = new SourceService(
    [],
    { get: () => 'synthetic', set: () => {}, remove: () => {} },
    () => {},
    async () =>
      Response.json({
        data: [
          {
            id: 'claude',
            modelbridge: {
              protocol: 'messages',
              protocols: ['messages'],
              upstreamProtocol: 'messages',
            },
          },
          {
            id: 'gpt',
            modelbridge: {
              protocol: 'responses',
              protocols: ['responses', 'messages', 'chat-completions'],
              upstreamProtocol: 'responses',
            },
          },
          {
            id: 'chat-only',
            modelbridge: {
              protocol: 'chat-completions',
              protocols: ['chat-completions'],
              upstreamProtocol: 'chat-completions',
            },
          },
        ],
      }),
  )
  await sources.add({
    label: 'Remote',
    kind: 'remote',
    baseUrl: 'https://remote.example/v1',
    protocol: 'responses',
    apiKey: 'synthetic',
    shared: true,
  })
  const gateway = createGateway(sources, 'local')
  const list = async (protocol: string) => {
    const response = await gateway.request('/v1/models', {
      headers: {
        Authorization: 'Bearer local',
        [modelProtocolHeader]: protocol,
      },
    })
    expect(response.status).toBe(200)
    return (
      (await response.json()) as { data: Array<{ id: string }> }
    ).data.map((item) => item.id.split('/').at(-1))
  }

  expect(await list('messages')).toEqual(['claude'])
  expect(await list('responses')).toEqual(['gpt'])
  expect(await list('chat-completions')).toEqual(['chat-only'])
  const invalid = await gateway.request('/v1/models', {
    headers: {
      Authorization: 'Bearer local',
      [modelProtocolHeader]: 'invalid',
    },
  })
  expect(invalid.status).toBe(400)
})
