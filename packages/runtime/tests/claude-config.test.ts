import { afterEach, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  AppConfigurations,
  type ClaudeConfigurationIntegration,
} from '../src/harnesses/app-configurations'
import { claudeHelperCommand } from '../src/harnesses/claude-config'
import { hash } from '../src/harnesses/codex-config'
import { CredentialStore } from '../src/credentials/vault'
import type { AvailableModel } from '../src/contracts'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true })
})
const models: AvailableModel[] = ['sonnet', 'opus', 'haiku'].map((family) => ({
  id: `source/claude-${family}-5.5`,
  sourceId: 'source',
  sourceLabel: 'Own account',
  name: `Claude ${family}`,
  protocol: 'messages',
  protocols: ['messages'],
}))
const origin = 'http://127.0.0.1:4321'
const key = 'synthetic-local-key'
function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-claude-config-'))
  directories.push(home)
  const vault = CredentialStore.open(path.join(home, 'credentials.json'))
  const integration: ClaudeConfigurationIntegration = {
    helper: {
      command: 'C:\\Model Bridge\\ModelBridge.exe',
      args: ['--modelbridge-credential', `--user-data-dir=${home}`],
    },
    verify: () => Promise.resolve(),
    models: () => models,
    origin: () => origin,
  }
  const configs = new AppConfigurations(vault, {}, home, integration)
  const preview = () =>
    configs.preview('claude-code', {
      modelId: models[0].id,
      models: integration.models(),
      origin,
      key,
    })
  return {
    home,
    vault,
    integration,
    configs,
    preview,
    file: configs.configPath('claude-code'),
  }
}

test('helper command quotes arguments for cmd and sh and rejects unsafe Windows expansion', () => {
  expect(
    claudeHelperCommand(
      {
        command: 'C:\\Program Files\\ModelBridge.exe',
        args: ['--user-data-dir=C:\\My Data'],
      },
      'win32',
    ),
  ).toBe('"C:\\Program Files\\ModelBridge.exe" "--user-data-dir=C:\\My Data"')
  expect(
    claudeHelperCommand(
      { command: "/my path/it's-helper", args: ['a;$(echo bad)'] },
      'linux',
    ),
  ).toBe("'/my path/it'\\''s-helper' 'a;$(echo bad)'")
  for (const command of ['bad\npath', 'bad%PATH%', 'bad!', 'bad"'])
    expect(() => claudeHelperCommand({ command, args: [] }, 'win32')).toThrow()
})

test('Claude helper setup preserves unrelated settings and fully restores competing auth and provider values', async () => {
  const { configs, preview, file } = fixture()
  const original = {
    apiKeyHelper: 'old-helper',
    permissions: { deny: ['Bash(rm *)'] },
    hooks: { Stop: [] },
    env: {
      ANTHROPIC_API_KEY: 'personal-secret',
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_SUBAGENT_MODEL: 'stock-model',
      OTHER: 'keep',
    },
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(original))
  const proposed = preview()
  expect(proposed.after).not.toContain(key)
  expect(proposed.before).not.toContain('personal-secret')
  expect(proposed.warnings.join('')).toContain('CLAUDE_CODE_USE_BEDROCK')
  await configs.apply(proposed.id)
  const written = JSON.parse(fs.readFileSync(file, 'utf8')) as typeof original
  expect(written.apiKeyHelper).toContain('--modelbridge-credential')
  expect(written.env.ANTHROPIC_API_KEY).toBe('')
  expect(written.env.CLAUDE_CODE_USE_BEDROCK).toBe('0')
  expect(written.env.CLAUDE_CODE_SUBAGENT_MODEL).toBe('')
  expect(
    (written.env as Record<string, string>).ANTHROPIC_DEFAULT_FABLE_MODEL,
  ).toBe(models[0].id)
  expect(written.permissions).toEqual(original.permissions)
  expect(written.hooks).toEqual(original.hooks)
  expect(configs.status('claude-code', models)).toMatchObject({
    configured: true,
    pathsStale: false,
  })
  await configs.apply(configs.restore('claude-code').id)
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(original)
})

test('helper and model validation run before any settings write and restore does not need either', async () => {
  const { configs, integration, preview, file } = fixture()
  const proposed = preview()
  integration.verify = () => Promise.reject(new Error('helper unavailable'))
  await expect(configs.apply(proposed.id)).rejects.toThrow('helper unavailable')
  expect(fs.existsSync(file)).toBe(false)
  expect(configs.canRestore('claude-code')).toBe(false)
  integration.verify = () => Promise.resolve()
  integration.models = () => []
  await expect(configs.apply(proposed.id)).rejects.toThrow('models changed')
  expect(fs.existsSync(file)).toBe(false)
  integration.models = () => models
  await configs.apply(proposed.id)
  integration.verify = () => Promise.reject(new Error('Claude uninstalled'))
  await configs.apply(configs.restore('claude-code').id)
  expect(fs.existsSync(file)).toBe(false)
})

test('paths are stale after executable/data moves or gateway changes and cannot change after preview', async () => {
  const { configs, integration, preview, file } = fixture()
  const proposed = preview()
  integration.helper.args.push('--new-data-path')
  await expect(configs.apply(proposed.id)).rejects.toThrow('paths changed')
  expect(fs.existsSync(file)).toBe(false)
  await configs.apply(preview().id)
  integration.helper.command = 'D:\\Moved\\ModelBridge.exe'
  expect(configs.status('claude-code', models).pathsStale).toBe(true)
  await configs.apply(preview().id)
  expect(configs.status('claude-code', models).pathsStale).toBe(false)
  integration.origin = () => 'http://127.0.0.1:5432'
  expect(configs.status('claude-code', models).pathsStale).toBe(true)
})

test('family aliases stay on the selected source even if another account has newer models', async () => {
  const { configs, integration, preview, file } = fixture()
  integration.models = () => [
    models[0],
    ...models.slice(1).map((model) => ({
      ...model,
      id: model.id.replace('source/', 'other/'),
      sourceId: 'other',
    })),
  ]
  const proposed = preview()
  expect(proposed.warnings.join('')).toContain('No haiku model')
  await configs.apply(proposed.id)
  const written = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    env: Record<string, string>
  }
  expect(written.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe(models[0].id)
  expect(written.env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe(models[0].id)
  expect(configs.status('claude-code', integration.models()).catalogStale).toBe(
    false,
  )
})

test('helper validation cannot overwrite concurrent edits and aliases changing invalidates preview', async () => {
  const { configs, integration, preview, file } = fixture()
  const proposed = preview()
  integration.models = () => [
    ...models,
    { ...models[2], id: 'source/claude-haiku-6' },
  ]
  await expect(configs.apply(proposed.id)).rejects.toThrow('models changed')
  integration.models = () => models
  integration.verify = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '{"theme":"user-edit"}')
    return Promise.resolve()
  }
  await expect(configs.apply(proposed.id)).rejects.toThrow(
    'changed after the preview',
  )
  expect(fs.readFileSync(file, 'utf8')).toBe('{"theme":"user-edit"}')
})

test('legacy fixed-key setup upgrades without false external edits and keeps the original restore', async () => {
  const { home, vault, integration, configs, preview, file } = fixture()
  const old = new AppConfigurations(vault, {}, home)
  await old.apply(
    old.preview('claude-code', { modelId: models[0].id, models, origin, key })
      .id,
  )
  const written = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    env: Record<string, string>
  }
  const vaultId = `app-configuration-claude-code-${hash(file)}`
  const saved = JSON.parse(vault.get(vaultId)) as {
    applied: { fingerprint: string }
  }
  saved.applied.fingerprint = hash(
    JSON.stringify(
      [
        'ANTHROPIC_BASE_URL',
        'ANTHROPIC_AUTH_TOKEN',
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_MODEL',
        'ANTHROPIC_DEFAULT_OPUS_MODEL',
        'ANTHROPIC_DEFAULT_SONNET_MODEL',
        'ANTHROPIC_DEFAULT_HAIKU_MODEL',
        'ANTHROPIC_CUSTOM_HEADERS',
      ].map((name) => written.env[name] ?? null),
    ),
  )
  await vault.set(vaultId, JSON.stringify(saved))
  expect(configs.status('claude-code', models)).toMatchObject({
    configured: true,
    externalEdit: false,
    pathsStale: true,
  })
  expect(configs.restore('claude-code').warnings).toEqual([])
  await configs.apply(preview().id)
  expect(configs.status('claude-code', integration.models()).pathsStale).toBe(
    false,
  )
  await configs.apply(configs.restore('claude-code').id)
  expect(fs.existsSync(file)).toBe(false)
})
