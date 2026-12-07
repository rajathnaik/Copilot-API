import { afterEach, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parse as parseJsonc } from 'jsonc-parser'
import {
  AppConfigurations,
  preferredVsCodeProtocol,
  vscodeConfigPath,
} from '../src/harnesses/app-configurations'
import {
  vscodeModelsFormat,
  vscodeProviderEntry,
} from '../src/harnesses/vscode-config'
import { CredentialStore } from '../src/credentials/vault'
import type { AvailableModel } from '../src/contracts'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true })
})

const models: AvailableModel[] = [
  {
    id: 'src/gpt-5.4',
    name: 'GPT-5.4',
    sourceId: 'src',
    sourceLabel: 'Work Copilot',
    protocol: 'responses',
    upstreamProtocol: 'responses',
    protocols: ['responses', 'messages', 'chat-completions'],
    supportsTools: true,
    inputModalities: ['text', 'image'],
    contextWindow: 272_000,
    maxOutputTokens: 32_768,
    reasoningEfforts: ['none', 'low', 'medium', 'high'],
  },
  {
    id: 'src/claude-sonnet-4.6',
    name: 'Claude Sonnet 4.6',
    sourceId: 'src',
    sourceLabel: 'Work Copilot',
    protocol: 'responses',
    upstreamProtocol: 'messages',
    protocols: ['responses', 'messages', 'chat-completions'],
    supportsTools: true,
    inputModalities: ['text', 'image'],
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    reasoningEfforts: ['low', 'high'],
  },
  {
    id: 'src/chat-only',
    name: 'Chat Only',
    sourceId: 'src',
    sourceLabel: 'OpenAI API',
    protocol: 'chat-completions',
    protocols: ['chat-completions'],
    supportsTools: false,
  },
]

const origin = 'http://127.0.0.1:4321'
const key = 'mb_local_vscode_test_key'

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-vscode-config-'))
  directories.push(home)
  const vault = CredentialStore.open(path.join(home, 'credentials.json'))
  const env: NodeJS.ProcessEnv = {
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
  }
  return { home, vault, env }
}

test('vscodeConfigPath resolves overrides and platform defaults for Stable and Insiders', () => {
  expect(
    vscodeConfigPath(
      { VSCODE_USER_DATA_DIR: 'C:\\Custom\\Profile' },
      'C:\\Users\\dev',
      'stable',
      'win32',
    ),
  ).toBe('C:\\Custom\\Profile\\User\\chatLanguageModels.json')
  expect(
    vscodeConfigPath(
      { VSCODE_APPDATA: 'C:\\Roaming' },
      'C:\\Users\\dev',
      'insiders',
      'win32',
    ),
  ).toBe('C:\\Roaming\\Code - Insiders\\User\\chatLanguageModels.json')
  expect(vscodeConfigPath({}, '/Users/dev', 'stable', 'darwin')).toBe(
    '/Users/dev/Library/Application Support/Code/User/chatLanguageModels.json',
  )
  expect(vscodeConfigPath({}, '/Users/dev', 'insiders', 'darwin')).toBe(
    '/Users/dev/Library/Application Support/Code - Insiders/User/chatLanguageModels.json',
  )
  expect(
    vscodeConfigPath(
      { XDG_CONFIG_HOME: '/cfg' },
      '/home/dev',
      'stable',
      'linux',
    ),
  ).toBe('/cfg/Code/User/chatLanguageModels.json')
})

test('vscodeProviderEntry routes each model to its native protocol with safe bounds', () => {
  expect(preferredVsCodeProtocol(models[0])).toBe('responses')
  expect(preferredVsCodeProtocol(models[1])).toBe('messages')
  expect(preferredVsCodeProtocol(models[2])).toBe('chat-completions')
  expect(
    preferredVsCodeProtocol({
      ...models[2],
      protocol: 'chat-completions',
      protocols: ['messages'],
    }),
  ).toBe('messages')

  const entry = vscodeProviderEntry(models[1], models, origin, key)
  expect(entry.name).toBe('ModelBridge')
  expect(entry.vendor).toBe('customendpoint')
  // apiKey is a VS Code secret-storage reference, never a plain key.
  expect('apiKey' in entry).toBe(false)
  expect(entry.models.map((item) => item.id)).toEqual([
    'src/claude-sonnet-4.6',
    'src/gpt-5.4',
    'src/chat-only',
  ])
  expect(entry.models[0]).toMatchObject({
    url: `${origin}/v1/messages`,
    apiType: 'messages',
    toolCalling: true,
    vision: true,
    contextWindow: 200_000,
    maxInputTokens: 183_616,
    maxOutputTokens: 16_384,
    thinking: true,
    supportsReasoningEffort: ['low', 'high'],
    reasoningEffortFormat: 'messages',
    requestHeaders: { 'x-api-key': key, 'x-modelbridge-app': 'vscode' },
  })
  expect('statefulResponses' in entry.models[0]).toBe(false)
  expect(entry.models[1]).toMatchObject({
    url: `${origin}/v1/responses`,
    apiType: 'responses',
    statefulResponses: false,
    supportsReasoningEffort: ['low', 'medium', 'high'],
    reasoningEffortFormat: 'responses',
  })
  expect(entry.models[2]).toMatchObject({
    url: `${origin}/v1/chat/completions`,
    apiType: 'chat-completions',
    toolCalling: false,
    vision: false,
    contextWindow: 128_000,
    maxInputTokens: 111_616,
    maxOutputTokens: 16_384,
  })
  expect('thinking' in entry.models[2]).toBe(false)
})

test('VS Code setup merges into chatLanguageModels.json, preserves comments/providers, redacts secrets and restores cleanly', async () => {
  const { home, vault, env } = fixture()
  const configs = new AppConfigurations(vault, env, home)
  const file = configs.configPath('vscode')
  const original = `[
\t// existing BYOK provider
\t{
\t\t"name": "Remote Copilot",
\t\t"vendor": "customendpoint",
\t\t"apiKey": "sk-other-provider-secret",
\t\t"models": [
\t\t\t{
\t\t\t\t"id": "other/model",
\t\t\t\t"name": "Other",
\t\t\t\t"url": "https://example.invalid/v1/chat/completions"
\t\t\t}
\t\t]
\t}
]
`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, original)

  const preview = configs.preview('vscode', {
    modelId: models[0].id,
    models,
    origin,
    key,
  })
  expect(preview.before).not.toContain('sk-other-provider-secret')
  expect(preview.after).not.toContain('sk-other-provider-secret')
  expect(preview.after).not.toContain(key)
  expect(preview.after).toContain('<modelbridge-local-key>')
  expect(preview.after).toContain('"x-modelbridge-app": "vscode"')

  await configs.apply(preview.id, 'vscode')
  const written = fs.readFileSync(file, 'utf8')
  expect(written).toContain('// existing BYOK provider')
  const parsed = parseJsonc(written) as Array<Record<string, unknown>>
  expect(parsed).toHaveLength(2)
  expect(parsed[0]).toMatchObject({
    name: 'Remote Copilot',
    apiKey: 'sk-other-provider-secret',
  })
  expect(parsed[1]).toMatchObject({
    name: 'ModelBridge',
    vendor: 'customendpoint',
  })
  expect(parsed[1]).not.toHaveProperty('apiKey')
  for (const model of parsed[1].models as Array<Record<string, unknown>>)
    expect(model.requestHeaders).toEqual({
      'x-api-key': key,
      'x-modelbridge-app': 'vscode',
    })
  expect(configs.status('vscode', models)).toMatchObject({
    configured: true,
    model: models[0].id,
    catalogStale: false,
    missingModel: false,
    canRestore: true,
  })

  const restore = configs.restore('vscode')
  await configs.apply(restore.id, 'vscode')
  const restored = fs.readFileSync(file, 'utf8')
  expect(restored).toContain('// existing BYOK provider')
  expect(parseJsonc(restored)).toEqual(parseJsonc(original))
  expect(configs.canRestore('vscode')).toBe(false)
})

test('vscodeModelsFormat rejects non-arrays, duplicate ModelBridge providers and invalid keys', () => {
  expect(() => vscodeModelsFormat.read('{"not":"an-array"}')).toThrow(
    'JSON array',
  )
  expect(() =>
    vscodeModelsFormat.read(
      JSON.stringify([
        { name: 'ModelBridge', vendor: 'customendpoint', models: [] },
        { name: 'ModelBridge', vendor: 'customendpoint', models: [] },
      ]),
    ),
  ).toThrow('More than one ModelBridge')
  expect(() => vscodeModelsFormat.set('[]', ['other'], {})).toThrow(
    'Unsupported VS Code configuration key',
  )
})

test('VS Code integration tracks origin staleness, edition switching, apply verification and Insiders restore fallback', async () => {
  const { home, vault, env } = fixture()
  const insidersFile = vscodeConfigPath(env, home, 'insiders')
  let activePath: string | null = insidersFile
  let activeOrigin = origin
  let activeModels = [...models]
  let verifyOk = true
  const configs = new AppConfigurations(vault, env, home, undefined, {
    configPath: () => activePath,
    verify: async () => {
      if (!verifyOk) throw new Error('VS Code installation missing.')
    },
    models: () => activeModels,
    origin: () => activeOrigin,
  })

  const preview = configs.preview('vscode', {
    modelId: models[0].id,
    models: activeModels,
    origin: activeOrigin,
    key,
  })
  verifyOk = false
  await expect(configs.apply(preview.id, 'vscode')).rejects.toThrow(
    'VS Code installation missing.',
  )
  verifyOk = true

  activeOrigin = 'http://127.0.0.1:4999'
  await expect(configs.apply(preview.id, 'vscode')).rejects.toThrow(
    'gateway address changed',
  )
  activeOrigin = origin

  activeModels = models.slice(0, 2)
  await expect(configs.apply(preview.id, 'vscode')).rejects.toThrow(
    'Available models changed',
  )
  activeModels = [...models]

  await configs.apply(preview.id, 'vscode')
  expect(fs.existsSync(insidersFile)).toBe(true)

  activeOrigin = 'http://127.0.0.1:5001'
  expect(configs.status('vscode', activeModels).pathsStale).toBe(true)
  activeOrigin = origin
  expect(configs.status('vscode', activeModels).pathsStale).toBe(false)
  expect(configs.status('vscode', models.slice(0, 2))).toMatchObject({
    catalogStale: true,
    catalogRemoved: 1,
  })

  // Without an active selection (e.g. Settings restore), Insiders backup is still discovered.
  activePath = null
  expect(configs.configPath('vscode')).toBe(insidersFile)
  expect(configs.canRestore('vscode')).toBe(true)
  verifyOk = false
  await configs.apply(configs.restore('vscode').id, 'vscode')
  expect(fs.existsSync(insidersFile)).toBe(false)
})

test('VS Code setup expands >=512k models into 256k and full-context variants and accepts -1m defaults', async () => {
  const { home, vault, env } = fixture()
  const largeModels: AvailableModel[] = [
    {
      id: 'src/claude-opus-5.5',
      name: 'Claude Opus 5.5',
      sourceId: 'src',
      sourceLabel: 'GitHub Copilot',
      protocol: 'responses',
      upstreamProtocol: 'messages',
      protocols: ['responses', 'messages', 'chat-completions'],
      supportsTools: true,
      inputModalities: ['text', 'image'],
      contextWindow: 1_000_000,
      maxOutputTokens: 64_000,
    },
    {
      id: 'src/mid-512',
      name: 'Mid 512',
      sourceId: 'src',
      sourceLabel: 'GitHub Copilot',
      protocol: 'chat-completions',
      protocols: ['chat-completions'],
      contextWindow: 512_000,
      maxOutputTokens: 32_000,
    },
    models[0],
  ]
  const configs = new AppConfigurations(vault, env, home, undefined, {
    configPath: () => null,
    verify: () => Promise.resolve(),
    models: () => largeModels,
    origin: () => origin,
  })

  const preview = configs.preview('vscode', {
    modelId: 'src/claude-opus-5.5-1m',
    models: largeModels,
    origin,
    key,
  })
  await configs.apply(preview.id, 'vscode')

  const file = configs.configPath('vscode')
  const parsed = parseJsonc(fs.readFileSync(file, 'utf8')) as Array<{
    models: Array<{
      id: string
      name: string
      apiType: string
      contextWindow: number
      maxInputTokens: number
      maxOutputTokens: number
    }>
  }>
  const written = parsed[0].models
  expect(written.map((item) => item.id)).toEqual([
    'src/claude-opus-5.5-1m',
    'src/claude-opus-5.5',
    'src/mid-512',
    'src/mid-512-512k',
    'src/gpt-5.4',
  ])
  expect(written[0]).toMatchObject({
    id: 'src/claude-opus-5.5-1m',
    name: 'Claude Opus 5.5 (1M) (GitHub Copilot)',
    apiType: 'messages',
    contextWindow: 1_000_000,
    maxInputTokens: 936_000,
    maxOutputTokens: 64_000,
  })
  expect(written[1]).toMatchObject({
    id: 'src/claude-opus-5.5',
    name: 'Claude Opus 5.5 (256k) (GitHub Copilot)',
    apiType: 'messages',
    contextWindow: 256_000,
    maxInputTokens: 192_000,
    maxOutputTokens: 64_000,
  })
  expect(written[3]).toMatchObject({
    id: 'src/mid-512-512k',
    name: 'Mid 512 (512k) (GitHub Copilot)',
    contextWindow: 512_000,
    maxInputTokens: 480_000,
    maxOutputTokens: 32_000,
  })
  expect(configs.status('vscode', largeModels)).toMatchObject({
    configured: true,
    missingModel: false,
    catalogStale: false,
    model: 'src/claude-opus-5.5-1m',
  })
})
