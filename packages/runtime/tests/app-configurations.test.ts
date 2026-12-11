import { afterEach, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import JSON5 from 'json5'
import { parse as parseYaml } from 'yaml'
import {
  AppConfigurations,
  configurableApps,
  redactSecrets,
  type HermesConfigurationIntegration,
} from '../src/harnesses/app-configurations'
import { CredentialStore } from '../src/credentials/vault'
import { hash } from '../src/harnesses/codex-config'
import type { AvailableModel } from '../src/contracts'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true })
})

const model = (id: string, extra: Partial<AvailableModel> = {}) => ({
  id: `host/${id}`,
  name: id,
  sourceId: 'host',
  sourceLabel: 'Remote Copilot',
  protocol: 'messages' as const,
  protocols: ['messages' as const, 'chat-completions' as const],
  ...extra,
})
const models: AvailableModel[] = [
  model('claude-sonnet-4.5'),
  model('claude-opus-4.6', { reasoningEfforts: ['low', 'high'] }),
  model('claude-haiku-4.5'),
  model('claude-haiku-5.5', {
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
    inputModalities: ['text', 'image'],
  }),
  model('gpt-responses-only', {
    protocol: 'responses',
    protocols: ['responses'],
  }),
]
const origin = 'http://127.0.0.1:4321'
const key = 'mb_local_secret_value'

function fixture(hermes?: HermesConfigurationIntegration) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'modelbridge-apps-'))
  directories.push(home)
  const vault = CredentialStore.open(path.join(home, 'credentials.json'))
  const env = { LOCALAPPDATA: path.join(home, 'AppData', 'Local') }
  return {
    home,
    vault,
    configurations: new AppConfigurations(
      vault,
      env,
      home,
      undefined,
      undefined,
      hermes,
    ),
  }
}

test('Claude Code settings are merged, redacted in preview and fully restored', async () => {
  const { configurations } = fixture()
  const file = configurations.configPath('claude-code')
  const original = `{
  // personal settings
  "theme": "dark",
  "env": { "ANTHROPIC_API_KEY": "sk-ant-personal", "OTHER": "keep" },
}
`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, original)

  const preview = configurations.preview('claude-code', {
    modelId: 'host/claude-sonnet-4.5',
    models,
    origin,
    key,
  })
  expect(preview.after).not.toContain(key)
  expect(preview.after).not.toContain('sk-ant-personal')
  expect(preview.before).not.toContain('sk-ant-personal')
  expect(preview.after).toContain('<modelbridge-local-key>')
  await configurations.apply(preview.id)

  const written = fs.readFileSync(file, 'utf8')
  expect(written).toContain('// personal settings')
  const settings = JSON5.parse<{ theme: string; env: Record<string, string> }>(
    written,
  )
  expect(settings.theme).toBe('dark')
  expect(settings.env).toEqual({
    OTHER: 'keep',
    ANTHROPIC_BASE_URL: origin,
    ANTHROPIC_AUTH_TOKEN: key,
    ANTHROPIC_MODEL: 'host/claude-sonnet-4.5',
    ANTHROPIC_DEFAULT_OPUS_MODEL: 'host/claude-opus-4.6',
    ANTHROPIC_DEFAULT_SONNET_MODEL: 'host/claude-sonnet-4.5',
    ANTHROPIC_DEFAULT_HAIKU_MODEL: 'host/claude-haiku-5.5',
    ANTHROPIC_CUSTOM_HEADERS: 'x-modelbridge-app: claude-code',
  })
  expect(configurations.status('claude-code', models)).toMatchObject({
    configured: true,
    externalEdit: false,
    missingModel: false,
    canRestore: true,
    model: 'host/claude-sonnet-4.5',
  })
  expect(
    configurations.status('claude-code', models.slice(1)).missingModel,
  ).toBe(true)

  await configurations.apply(configurations.restore('claude-code').id)
  expect(JSON5.parse(fs.readFileSync(file, 'utf8'))).toEqual(
    JSON5.parse(original),
  )
  expect(configurations.status('claude-code')).toMatchObject({
    configured: false,
    canRestore: false,
  })
})

test('a settings file ModelBridge created is removed on restore', async () => {
  const { configurations } = fixture()
  const file = configurations.configPath('claude-code')
  const preview = configurations.preview('claude-code', {
    modelId: 'host/claude-haiku-4.5',
    models,
    origin,
    key,
  })
  await configurations.apply(preview.id)
  expect(fs.existsSync(file)).toBe(true)
  const restore = configurations.restore('claude-code')
  expect(restore.after).toBe('')
  await configurations.apply(restore.id)
  expect(fs.existsSync(file)).toBe(false)
})

test.each([...configurableApps])(
  '%s can restore after restart without a model and protects unreadable settings',
  async (app) => {
    const { configurations, home } = fixture()
    const file = configurations.configPath(app)
    expect(configurations.canRestore(app)).toBe(false)
    const preview = configurations.preview(app, {
      modelId: models[0].id,
      models,
      origin,
      key,
    })
    expect(configurations.canRestore(app)).toBe(false)
    await configurations.apply(preview.id)

    const reopened = new AppConfigurations(
      CredentialStore.open(path.join(home, 'credentials.json')),
      { LOCALAPPDATA: path.join(home, 'AppData', 'Local') },
      home,
    )
    expect(reopened.status(app, []).missingModel).toBe(true)
    expect(reopened.canRestore(app)).toBe(true)
    const written = fs.readFileSync(file, 'utf8')
    fs.writeFileSync(file, '[invalid')
    expect(reopened.canRestore(app)).toBe(true)
    expect(() => reopened.restore(app)).toThrow('could not be read')
    expect(fs.readFileSync(file, 'utf8')).toBe('[invalid')

    fs.writeFileSync(file, written)
    const restore = reopened.restore(app)
    expect(restore.before).not.toContain(key)
    await reopened.apply(restore.id)
    expect(fs.existsSync(file)).toBe(false)
    expect(reopened.canRestore(app)).toBe(false)
  },
)

test('Hermes YAML keeps comments, replaces the model block and restores it', async () => {
  const { configurations, home } = fixture()
  const file = configurations.configPath('hermes')
  expect(file).toBe(
    process.platform === 'win32' ?
      path.join(home, 'AppData', 'Local', 'hermes', 'config.yaml')
    : path.join(home, '.hermes', 'config.yaml'),
  )
  const original =
    '# my hermes\nmodel:\n  default: gpt-4o\n  provider: openrouter\nproviders:\n  work:\n    api: https://work/v1\n    key_env: WORK_KEY\nterminal:\n  backend: local\n'
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, original)

  const preview = configurations.preview('hermes', {
    modelId: 'host/claude-opus-4.6',
    models,
    origin,
    key,
  })
  expect(preview.after).not.toContain(key)
  await configurations.apply(preview.id)
  const written = fs.readFileSync(file, 'utf8')
  expect(written).toContain('# my hermes')
  const config = parseYaml(written) as Record<string, Record<string, unknown>>
  expect(config.model).toEqual({
    default: 'host/claude-opus-4.6',
    provider: 'custom:modelbridge-messages',
  })
  expect(config.providers.work).toEqual({
    api: 'https://work/v1',
    key_env: 'WORK_KEY',
  })
  expect(config.providers.modelbridge).toBeUndefined()
  const providerModels = (provider: string) =>
    Object.keys(
      (config.providers[provider] as { models: Record<string, unknown> })
        .models,
    )
  expect(config.providers['modelbridge-messages']).toMatchObject({
    name: 'ModelBridge (Messages)',
    api: `${origin}/v1`,
    api_key: key,
    transport: 'anthropic_messages',
    default_model: 'host/claude-opus-4.6',
    discover_models: true,
    models_discovered: true,
    extra_headers: {
      'x-modelbridge-app': 'hermes',
      'x-modelbridge-protocol': 'messages',
    },
  })
  expect(providerModels('modelbridge-messages')).toEqual([
    'host/claude-sonnet-4.5',
    'host/claude-opus-4.6',
    'host/claude-haiku-4.5',
    'host/claude-haiku-5.5',
  ])
  expect(
    (
      config.providers['modelbridge-messages'] as {
        models: Record<string, { context_length?: number }>
      }
    ).models['host/claude-haiku-5.5'],
  ).toEqual({ context_length: 200_000 })
  expect(config.providers['modelbridge-responses']).toMatchObject({
    transport: 'codex_responses',
    default_model: 'host/gpt-responses-only',
    discover_models: true,
    models_discovered: true,
    extra_headers: {
      'x-modelbridge-app': 'hermes',
      'x-modelbridge-protocol': 'responses',
    },
  })
  expect(providerModels('modelbridge-responses')).toEqual([
    'host/gpt-responses-only',
  ])
  expect(configurations.status('hermes', models)).toMatchObject({
    configured: true,
    catalogStale: false,
  })

  await configurations.apply(
    configurations.preview('hermes', {
      modelId: 'host/gpt-responses-only',
      models,
      origin,
      key,
    }).id,
  )
  expect(
    (parseYaml(fs.readFileSync(file, 'utf8')) as typeof config).model,
  ).toEqual({
    default: 'host/gpt-responses-only',
    provider: 'custom:modelbridge-responses',
  })

  await configurations.apply(configurations.restore('hermes').id)
  expect(parseYaml(fs.readFileSync(file, 'utf8'))).toEqual(parseYaml(original))
})

test('Hermes moves an older Chat Completions-only setup onto native per-API providers', async () => {
  const { configurations, vault } = fixture()
  const file = configurations.configPath('hermes')
  const chatOnly = models
    .filter((item) => item.protocols.includes('chat-completions'))
    .map((item) => ({ ...item, protocol: 'chat-completions' as const }))
  await configurations.apply(
    configurations.preview('hermes', {
      modelId: chatOnly[0].id,
      models: chatOnly,
      origin,
      key,
    }).id,
  )
  const legacy = parseYaml(fs.readFileSync(file, 'utf8')) as {
    providers: Record<string, unknown>
    model: unknown
  }
  expect(Object.keys(legacy.providers)).toEqual(['modelbridge'])
  // Earlier builds fingerprinted only providers.modelbridge and model.
  const vaultId = `app-configuration-hermes-${hash(file)}`
  const saved = JSON.parse(vault.get(vaultId)) as {
    applied: { fingerprint: string }
  }
  saved.applied.fingerprint = hash(
    JSON.stringify([legacy.providers.modelbridge, legacy.model]),
  )
  vault.set(vaultId, JSON.stringify(saved))
  expect(configurations.status('hermes', chatOnly)).toMatchObject({
    configured: true,
    externalEdit: false,
    catalogStale: false,
  })

  // The same IDs now prefer Anthropic Messages, so the layout is stale.
  const native = models.filter((item) =>
    item.protocols.includes('chat-completions'),
  )
  expect(configurations.status('hermes', native)).toMatchObject({
    configured: true,
    catalogStale: true,
    catalogAdded: 0,
    catalogRemoved: 0,
  })
  await configurations.apply(
    configurations.preview('hermes', {
      modelId: native[0].id,
      models: native,
      origin,
      key,
    }).id,
  )
  const upgraded = parseYaml(fs.readFileSync(file, 'utf8')) as {
    providers: Record<string, unknown>
    model: unknown
  }
  expect(Object.keys(upgraded.providers)).toEqual(['modelbridge-messages'])
  expect(upgraded.model).toEqual({
    default: native[0].id,
    provider: 'custom:modelbridge-messages',
  })
  expect(configurations.status('hermes', native).catalogStale).toBe(false)

  await configurations.apply(configurations.restore('hermes').id)
  expect(fs.existsSync(file)).toBe(false)
})

test('Hermes configuration uses its CLI and records the validated version', async () => {
  const calls: Array<[string, string, string]> = []
  const hermes: HermesConfigurationIntegration = {
    configure: async (modelId, provider, configPath) => {
      calls.push([modelId, provider, configPath])
      return { version: 'Hermes 1.2.3' }
    },
  }
  const { configurations } = fixture(hermes)
  const preview = configurations.preview('hermes', {
    modelId: 'host/claude-opus-4.6',
    models,
    origin,
    key,
  })

  const status = await configurations.apply(preview.id)
  expect(calls).toEqual([
    [
      'host/claude-opus-4.6',
      'custom:modelbridge-messages',
      configurations.configPath('hermes'),
    ],
  ])
  expect(status.hermesCompatibility).toEqual({
    state: 'verified',
    version: 'Hermes 1.2.3',
    message: null,
  })
})

test('Hermes rejection rolls back only ModelBridge settings and marks compatibility', async () => {
  const hermes: HermesConfigurationIntegration = {
    configure: async (_modelId, _provider, configPath) => {
      fs.appendFileSync(configPath, 'later_user_setting: keep\n')
      throw new Error('Hermes config check failed.')
    },
  }
  const { configurations } = fixture(hermes)
  const file = configurations.configPath('hermes')
  const original =
    'model:\n  default: native-model\n  provider: openrouter\nproviders:\n  work:\n    api: https://work/v1\n'
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, original)
  const preview = configurations.preview('hermes', {
    modelId: 'host/claude-opus-4.6',
    models,
    origin,
    key,
  })

  await expect(configurations.apply(preview.id)).rejects.toThrow(
    'previous managed settings were restored',
  )
  expect(parseYaml(fs.readFileSync(file, 'utf8'))).toEqual({
    ...(parseYaml(original) as Record<string, unknown>),
    later_user_setting: 'keep',
  })
  expect(configurations.status('hermes')).toMatchObject({
    configured: false,
    canRestore: false,
    hermesCompatibility: {
      state: 'needs-update',
      version: null,
      message: 'Hermes config check failed.',
    },
  })
})

test('Hermes rejection removes a config file created by the failed setup', async () => {
  const hermes: HermesConfigurationIntegration = {
    configure: async () => {
      throw new Error('Unsupported Hermes config version.')
    },
  }
  const { configurations } = fixture(hermes)
  const file = configurations.configPath('hermes')
  const preview = configurations.preview('hermes', {
    modelId: 'host/claude-opus-4.6',
    models,
    origin,
    key,
  })

  await expect(configurations.apply(preview.id)).rejects.toThrow(
    'previous managed settings were restored',
  )
  expect(fs.existsSync(file)).toBe(false)
  expect(configurations.status('hermes')).toMatchObject({
    exists: false,
    canRestore: false,
    hermesCompatibility: { state: 'needs-update' },
  })
})

test('OpenClaw JSON5 is rewritten with a warning and a string model is restored', async () => {
  const { configurations } = fixture()
  const file = configurations.configPath('openclaw')
  const original = `{
  // JSON5 features
  gateway: { port: 18789 },
  agents: { defaults: { model: 'anthropic/claude' } },
}
`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, original)
  const preview = configurations.preview('openclaw', {
    modelId: 'host/claude-haiku-5.5',
    models,
    origin,
    key,
  })
  expect(preview.warnings[0]).toContain('JSON5')
  await configurations.apply(preview.id)
  const config = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    gateway: unknown
    agents: { defaults: { model: { primary: string } } }
    models: { providers: { modelbridge: Record<string, unknown> } }
  }
  expect(config.gateway).toEqual({ port: 18789 })
  expect(config.agents.defaults.model.primary).toBe(
    'modelbridge/host/claude-haiku-5.5',
  )
  const provider = config.models.providers.modelbridge
  expect(provider).toMatchObject({
    baseUrl: `${origin}/v1`,
    apiKey: key,
    api: 'openai-completions',
    headers: { 'x-modelbridge-app': 'openclaw' },
  })
  expect(provider.models).toContainEqual({
    id: 'host/claude-haiku-5.5',
    name: 'claude-haiku-5.5 (Remote Copilot)',
    reasoning: false,
    input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 32_000,
  })

  await configurations.apply(configurations.restore('openclaw').id)
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(
    JSON5.parse(original),
  )
})

test('restoring an original OpenClaw scalar never discards later fallback settings', async () => {
  const { configurations } = fixture()
  const file = configurations.configPath('openclaw')
  const original = {
    agents: { defaults: { model: 'anthropic/claude' } },
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(original))
  const preview = configurations.preview('openclaw', {
    modelId: 'host/claude-haiku-5.5',
    models,
    origin,
    key,
  })
  await configurations.apply(preview.id)
  const applied = fs.readFileSync(file, 'utf8')
  const withFallback = applied.replace(
    '"primary": "modelbridge/host/claude-haiku-5.5"',
    '"primary": "modelbridge/host/claude-haiku-5.5", "fallbacks": ["native/fallback"]',
  )
  expect(withFallback).not.toBe(applied)
  fs.writeFileSync(file, withFallback)
  expect(() => configurations.restore('openclaw')).toThrow(
    'would overwrite other settings',
  )
  expect(fs.readFileSync(file, 'utf8')).toBe(withFallback)
  expect(configurations.canRestore('openclaw')).toBe(true)
  fs.writeFileSync(file, applied)
  await configurations.apply(configurations.restore('openclaw').id)
  expect(JSON.parse(fs.readFileSync(file, 'utf8')) as unknown).toEqual(original)
})

test('external edits are detected and stale previews never overwrite', async () => {
  const { configurations } = fixture()
  const file = configurations.configPath('claude-code')
  const preview = configurations.preview('claude-code', {
    modelId: 'host/claude-sonnet-4.5',
    models,
    origin,
    key,
  })
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '{"theme":"light"}')
  await expect(configurations.apply(preview.id)).rejects.toThrow(
    'changed after',
  )

  await configurations.apply(
    configurations.preview('claude-code', {
      modelId: 'host/claude-sonnet-4.5',
      models,
      origin,
      key,
    }).id,
  )
  const settings = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    env: Record<string, string>
  }
  settings.env.ANTHROPIC_MODEL = 'something-else'
  fs.writeFileSync(file, JSON.stringify(settings))
  expect(configurations.status('claude-code')).toMatchObject({
    configured: false,
    externalEdit: true,
  })

  const restore = configurations.restore('claude-code')
  expect(restore.warnings.join(' ')).toContain('changed outside ModelBridge')
  await configurations.apply(restore.id)
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
    theme: 'light',
  })
})

test('unreadable settings are reported instead of overwritten', () => {
  const { configurations } = fixture()
  const file = configurations.configPath('hermes')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, 'model: [unclosed\n')
  expect(configurations.status('hermes').error).toContain('YAML')
  expect(() =>
    configurations.preview('hermes', {
      modelId: 'host/claude-sonnet-4.5',
      models,
      origin,
      key,
    }),
  ).toThrow('could not be read')
})

test('redaction masks secrets in every supported format', () => {
  expect(redactSecrets('api_key: abc123\nname: x')).toBe(
    'api_key: ••••••••\nname: x',
  )
  expect(redactSecrets('"apiKey": "abc"')).toBe('"apiKey": "••••••••"')
  expect(redactSecrets('"ANTHROPIC_AUTH_TOKEN": "zzz"', 'zzz')).toBe(
    '"ANTHROPIC_AUTH_TOKEN": "<modelbridge-local-key>"',
  )
  expect(redactSecrets('max_tokens: 100')).toBe('max_tokens: 100')
})

test('an explicitly targeted apply cannot use another harness preview', async () => {
  const { configurations } = fixture()
  const preview = configurations.preview('opencode', {
    modelId: models[0].id,
    models,
    origin,
    key,
  })
  await expect(configurations.apply(preview.id, 'hermes')).rejects.toThrow(
    'different app',
  )
  expect(configurations.canRestore('opencode')).toBe(false)
  expect(fs.existsSync(configurations.configPath('opencode'))).toBe(false)
  await configurations.apply(preview.id, 'opencode')
  expect(configurations.status('opencode').configured).toBe(true)
})

test('restore previews hide entire bearer tokens and multiline YAML secrets', async () => {
  const { configurations } = fixture()
  const claude = configurations.configPath('claude-code')
  fs.mkdirSync(path.dirname(claude), { recursive: true })
  fs.writeFileSync(
    claude,
    '{"env":{"ANTHROPIC_AUTH_TOKEN":"Bearer synthetic-token with spaces"}}',
  )
  const preview = configurations.preview('claude-code', {
    modelId: models[0].id,
    models,
    origin,
    key,
  })
  expect(preview.before).not.toContain('synthetic-token')
  await configurations.apply(preview.id)
  const restore = configurations.restore('claude-code')
  expect(restore.after).not.toContain('synthetic-token')

  const hermes = configurations.configPath('hermes')
  fs.mkdirSync(path.dirname(hermes), { recursive: true })
  fs.writeFileSync(
    hermes,
    'providers:\n  modelbridge:\n    api_key: |\n      synthetic-multiline-token\n      second-secret-line\n',
  )
  const yamlPreview = configurations.preview('hermes', {
    modelId: models[0].id,
    models,
    origin,
    key,
  })
  expect(yamlPreview.before).not.toContain('synthetic-multiline-token')
  expect(yamlPreview.before).not.toContain('second-secret-line')
})

test.each([...configurableApps])(
  '%s keeps the original backup across repeated setup and restore preserves later edits',
  async (app) => {
    const { home, vault, configurations } = fixture()
    const file = configurations.configPath(app)
    const isYaml = app === 'hermes' || app.startsWith('deepseek')
    const original =
      app === 'hermes' ?
        'model:\n  default: native-model\n  provider: native\nterminal:\n  backend: local\n'
      : app.startsWith('deepseek') ?
        '- id: agent-default-model\n  config:\n    provider: native\n    model: native-model\n    reasoningEffort: high\n'
      : app === 'openclaw' ?
        '{"agents":{"defaults":{"model":{"primary":"native/model"}}},"gateway":{"port":1234}}'
      : app === 'opencode' ?
        '{"model":"native/model","providers":{"native":{"name":"Native provider"}}}'
      : app === 'vscode' ?
        '[{"name":"Existing","vendor":"customendpoint","apiKey":"sk-existing","models":[{"id":"existing/model","name":"Existing","url":"https://example.invalid/v1/chat/completions"}]}]'
      : '{"env":{"ANTHROPIC_MODEL":"native-model","ANTHROPIC_API_KEY":"synthetic-native-key"},"theme":"light"}'
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, original)
    for (const model of models.slice(0, 2))
      await configurations.apply(
        configurations.preview(app, {
          modelId: model.id,
          models,
          origin,
          key,
        }).id,
      )
    const updated = fs.readFileSync(file, 'utf8')
    const parse = (text: string): unknown =>
      isYaml ? parseYaml(text) : JSON5.parse(text)
    const extra =
      app.startsWith('deepseek') ?
        '- id: later-user-setting\n  disabled: true\n'
      : app === 'hermes' ? 'later_user_setting: keep\n'
      : ''
    const expected =
      isYaml ? parse(original + extra)
      : app === 'vscode' ?
        [
          ...(parse(original) as unknown[]),
          { name: 'Later', vendor: 'customendpoint', models: [] },
        ]
      : {
          ...(parse(original) as Record<string, unknown>),
          laterUserSetting: 'keep',
        }
    fs.writeFileSync(
      file,
      isYaml ? updated + extra
      : app === 'vscode' ?
        JSON.stringify([
          ...(parse(updated) as unknown[]),
          { name: 'Later', vendor: 'customendpoint', models: [] },
        ])
      : JSON.stringify({
          ...(parse(updated) as Record<string, unknown>),
          laterUserSetting: 'keep',
        }),
    )
    const restarted = new AppConfigurations(
      vault,
      { LOCALAPPDATA: path.join(home, 'AppData', 'Local') },
      home,
    )
    await restarted.apply(restarted.restore(app).id)
    expect(parse(fs.readFileSync(file, 'utf8'))).toEqual(expected)
    expect(restarted.canRestore(app)).toBe(false)
  },
)

test.each([
  'hermes',
  'openclaw',
  'opencode',
  'deepseek',
  'deepseek-desktop',
] as const)(
  '%s reports stale catalog counts when models are added or retired, and clears after re-applying',
  async (app) => {
    const { configurations } = fixture()
    const initial = models.slice(0, 3)
    const preview = configurations.preview(app, {
      modelId: initial[0].id,
      models: initial,
      origin,
      key,
    })
    await configurations.apply(preview.id)
    expect(configurations.status(app, initial)).toMatchObject({
      configured: true,
      missingModel: false,
      catalogStale: false,
      catalogAdded: 0,
      catalogRemoved: 0,
    })

    // Keep default model, retire one model, and add two new models.
    const changed = [
      initial[0],
      initial[1],
      model('claude-sonnet-5.0'),
      model('gpt-5.2'),
    ]
    expect(configurations.status(app, changed)).toMatchObject({
      configured: true,
      missingModel: false,
      catalogStale: true,
      catalogAdded: 2,
      catalogRemoved: 1,
    })

    const update = configurations.preview(app, {
      modelId: initial[0].id,
      models: changed,
      origin,
      key,
    })
    await configurations.apply(update.id)
    expect(configurations.status(app, changed)).toMatchObject({
      configured: true,
      missingModel: false,
      catalogStale: false,
      catalogAdded: 0,
      catalogRemoved: 0,
    })
  },
)

test('Claude Code reports stale aliases when a newer family model is discovered', async () => {
  const { configurations } = fixture()
  const preview = configurations.preview('claude-code', {
    modelId: models[0].id,
    models,
    origin,
    key,
  })
  await configurations.apply(preview.id)
  expect(configurations.status('claude-code', models)).toMatchObject({
    configured: true,
    catalogStale: false,
    catalogAdded: 0,
    catalogRemoved: 0,
  })

  const expanded = [...models, model('claude-opus-5.0')]
  expect(configurations.status('claude-code', expanded)).toMatchObject({
    configured: true,
    missingModel: false,
    catalogStale: true,
  })

  await configurations.apply(
    configurations.preview('claude-code', {
      modelId: models[0].id,
      models: expanded,
      origin,
      key,
    }).id,
  )
  expect(configurations.status('claude-code', expanded).catalogStale).toBe(
    false,
  )
})

test.each([
  'hermes',
  'openclaw',
  'opencode',
  'deepseek',
  'deepseek-desktop',
] as const)(
  '%s expands >=512k models into 256k and full-context variants and accepts -1m defaults',
  async (app) => {
    const { configurations } = fixture()
    const large = [
      model('claude-opus-5.5', {
        name: 'Claude Opus 5.5',
        contextWindow: 1_000_000,
        maxOutputTokens: 64_000,
      }),
      model('gpt-5.4', {
        name: 'GPT-5.4',
        contextWindow: 400_000,
        maxOutputTokens: 32_000,
      }),
    ]
    const preview = configurations.preview(app, {
      modelId: 'host/claude-opus-5.5-1m',
      models: large,
      origin,
      key,
    })
    await configurations.apply(preview.id, app)
    const text = fs.readFileSync(configurations.configPath(app), 'utf8')
    expect(text).toContain('host/claude-opus-5.5-1m')
    expect(text).toContain('host/claude-opus-5.5')
    expect(text).toContain('host/gpt-5.4')
    if (app !== 'hermes') {
      expect(text).toContain('Claude Opus 5.5 (256k)')
      expect(text).toContain('Claude Opus 5.5 (1M)')
      expect(text).toContain('256000')
      expect(text).toContain('1000000')
    }
    expect(configurations.status(app, large)).toMatchObject({
      configured: true,
      missingModel: false,
      catalogStale: false,
      catalogAdded: 0,
      catalogRemoved: 0,
    })
  },
)
