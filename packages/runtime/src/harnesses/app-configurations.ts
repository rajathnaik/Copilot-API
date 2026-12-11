import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  applyEdits,
  modify,
  parse as parseJsonc,
  parseTree,
  type Node as JsonNode,
  type ParseError,
} from 'jsonc-parser'
import JSON5 from 'json5'
import { isScalar, parseDocument, visit } from 'yaml'
import { z } from 'zod'
import {
  modelProtocolHeader,
  preferredVsCodeProtocol,
  type AvailableModel,
  type Credentials,
  type Protocol,
} from '../contracts'
import { atomicWrite, readOptional } from '../credentials/vault'
import { hash } from './codex-config'
import {
  COMPACT_CONTEXT_WINDOW,
  expandContextVariants,
  resolveContextVariant,
} from './context-variants'
import {
  claudeAuthOverrides,
  claudeFamilies,
  claudeHelperCommand,
  claudeModelPicker,
  claudeModelRoute,
  claudeProviderSwitches,
  isClaude1mModel,
  stripClaudeModelSuffix,
  type ClaudeCredentialHelper,
} from './claude-config'
export { claudeHelperCommand } from './claude-config'
export type { ClaudeCredentialHelper } from './claude-config'
import {
  deepseekCredential,
  deepseekEntries,
  deepseekFiles,
  deepseekPatchFormat,
  deepseekPaths,
  deepseekReference,
  writeDeepseekCredential,
  type DeepSeekProfile,
} from './deepseek-config'
import {
  vscodeConfigPath,
  vscodeModelsFormat,
  vscodeProviderEntry,
} from './vscode-config'
export {
  preferredVsCodeProtocol,
  vscodeConfigPath,
  vscodeEditionFolder,
} from './vscode-config'
export type { VsCodeEdition } from './vscode-config'

export const configurableApps = [
  'claude-code',
  'vscode',
  'hermes',
  'openclaw',
  'opencode',
  'deepseek',
  'deepseek-desktop',
] as const
export type ConfigurableApp = (typeof configurableApps)[number]
export const configurableAppSchema = z.enum(configurableApps)

export const appProtocols: Record<ConfigurableApp, Protocol> = {
  'claude-code': 'messages',
  vscode: 'chat-completions',
  hermes: 'chat-completions',
  openclaw: 'chat-completions',
  opencode: 'chat-completions',
  deepseek: 'chat-completions',
  'deepseek-desktop': 'chat-completions',
}

const appNames: Record<ConfigurableApp, string> = {
  'claude-code': 'Claude Code',
  vscode: 'VS Code',
  hermes: 'Hermes Agent',
  openclaw: 'OpenClaw',
  opencode: 'OpenCode',
  deepseek: 'DeepSeek Harness (Web)',
  'deepseek-desktop': 'DeepSeek Harness (Desktop)',
}

const PROVIDER = 'modelbridge'
const APP_HEADER = 'x-modelbridge-app'
const claudeLegacyPaths = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_CUSTOM_HEADERS',
].map((name) => ['env', name])

const claudeHelperLegacyPaths: KeyPath[] = [
  ['apiKeyHelper'],
  ...[
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'ANTHROPIC_DEFAULT_FABLE_MODEL',
    'ANTHROPIC_CUSTOM_HEADERS',
    'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
    'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
    ...claudeProviderSwitches,
    ...claudeAuthOverrides,
  ].map((name) => ['env', name]),
]

type KeyPath = string[]
type Entry = { path: KeyPath; value: unknown }
const originalSchema = z.object({
  path: z.array(z.string()).min(1),
  present: z.boolean(),
  value: z.unknown().optional(),
  // A parent object ModelBridge created; removed on restore only when empty.
  container: z.boolean().optional(),
})
type Original = z.infer<typeof originalSchema>
const originalCredentialSchema = z.object({
  created: z.boolean(),
  refsCreated: z.boolean().optional(),
  value: z.string().nullable(),
})
type OriginalCredential = z.infer<typeof originalCredentialSchema>
const savedSchema = z.object({
  created: z.boolean(),
  originals: z.array(originalSchema),
  credential: originalCredentialSchema.optional(),
  applied: z
    .object({
      model: z.string(),
      at: z.string(),
      fingerprint: z.string(),
      helper: z.string().optional(),
      origin: z.string().optional(),
    })
    .nullable(),
})
type Saved = z.infer<typeof savedSchema>

const hermesCompatibilitySchema = z.object({
  state: z.enum(['verified', 'unverified', 'needs-update']),
  version: z.string().nullable(),
  message: z.string().nullable(),
})
type HermesCompatibility = z.infer<typeof hermesCompatibilitySchema>

export interface AppConfigurationStatus {
  app: ConfigurableApp
  configPath: string
  exists: boolean
  // ModelBridge's settings are in place and unchanged since they were applied.
  configured: boolean
  // ModelBridge's settings were changed outside the app after being applied.
  externalEdit: boolean
  // The applied default model is no longer available.
  missingModel: boolean
  // The configured model list or default aliases no longer match available models.
  catalogStale: boolean
  // Models added or removed relative to the app's configured model list.
  catalogAdded: number
  catalogRemoved: number
  // The credential helper's executable/data directory or gateway moved.
  pathsStale?: boolean
  canRestore: boolean
  model: string | null
  hermesCompatibility?: HermesCompatibility
  // The model ModelBridge set as the app's default when it was applied.
  appliedModel?: string | null
  appliedAt: string | null
  error: string | null
}

export interface AppConfigurationPreview {
  id: string
  app: ConfigurableApp
  action: 'configure' | 'restore'
  configPath: string
  before: string
  after: string
  changes: string[]
  warnings: string[]
}

export interface AppConfigureOptions {
  modelId: string
  models: AvailableModel[]
  // Gateway origin without /v1, for example http://127.0.0.1:4321.
  origin: string
  key: string
  claudeHelper?: ClaudeCredentialHelper
}

export interface ClaudeConfigurationIntegration {
  helper: ClaudeCredentialHelper
  verify: () => Promise<void>
  models: () => AvailableModel[]
  origin: () => string
}

export interface HermesConfigurationIntegration {
  configure(
    model: string,
    provider: string,
    configPath: string,
  ): Promise<{ version: string | null }>
}

export interface VsCodeConfigurationIntegration {
  configPath: () => string | null
  verify: () => Promise<void>
  models: () => AvailableModel[]
  origin: () => string
}

interface Format {
  read(text: string): unknown
  set(text: string, path: KeyPath, value: unknown): string
  preview?(text: string, key?: string): string
  // Saving rewrites the whole file, dropping comments and formatting.
  lossy(text: string): boolean
}

interface Definition {
  configPath(env: NodeJS.ProcessEnv, home: string): string
  credential?(
    env: NodeJS.ProcessEnv,
    home: string,
  ): {
    file: string
    reference: string
  }
  format: Format
  paths: KeyPath[]
  entries(model: AvailableModel, options: AppConfigureOptions): Entry[]
  model(value: unknown): string | null
  // Extracts the model IDs written into the provider catalog, when the app stores one.
  catalogModels?(value: unknown): string[]
  changes: string[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function get(value: unknown, keys: KeyPath): unknown {
  let current = value
  for (const key of keys) {
    if (!isRecord(current) || !Object.hasOwn(current, key)) return undefined
    current = current[key]
  }
  return current
}

function stableObjectOrder(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableObjectOrder)
  if (!isRecord(value)) return value
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, stableObjectOrder(value[key])]),
  )
}

function setObject(
  target: Record<string, unknown>,
  keys: KeyPath,
  value: unknown,
) {
  let current = target
  for (const key of keys.slice(0, -1)) {
    const next = current[key]
    if (!isRecord(next)) current[key] = {}
    current = current[key] as Record<string, unknown>
  }
  const last = keys[keys.length - 1]
  if (value === undefined) delete current[last]
  else current[last] = value
}

const eol = (text: string) => (text.includes('\r\n') ? '\r\n' : '\n')

function strictJsonc(text: string): { value: unknown } | null {
  const errors: ParseError[] = []
  const value: unknown = parseJsonc(text, errors, { allowTrailingComma: true })
  return errors.length ? null : { value }
}

function jsoncSet(text: string, keys: KeyPath, value: unknown) {
  const base = text.trim() ? text : `{}${eol(text)}`
  const edits = modify(base, keys, value, {
    formattingOptions: { insertSpaces: true, tabSize: 2, eol: eol(text) },
  })
  return applyEdits(base, edits)
}

const jsonFormat: Format = {
  read(text) {
    if (!text.trim()) return {}
    const parsed = strictJsonc(text)
    if (!parsed) throw new Error('The file is not valid JSON.')
    return parsed.value
  },
  set: jsoncSet,
  preview: jsonPreview,
  lossy: () => false,
}

const json5Format: Format = {
  read(text) {
    if (!text.trim()) return {}
    const parsed = strictJsonc(text)
    if (parsed) return parsed.value
    try {
      return JSON5.parse(text)
    } catch {
      throw new Error('The file is not valid JSON5.')
    }
  },
  set(text, keys, value) {
    if (!text.trim() || strictJsonc(text)) return jsoncSet(text, keys, value)
    const data: unknown = JSON5.parse(text)
    if (!isRecord(data)) throw new Error('The file must contain an object.')
    setObject(data, keys, value)
    return `${JSON.stringify(data, null, 2)}${eol(text)}`
  },
  preview(text, key) {
    if (!text.trim() || strictJsonc(text)) return jsonPreview(text, key)
    const value: unknown = JSON5.parse(text)
    return JSON.stringify(redactedValue(value, key), null, 2)
  },
  lossy: (text) => !!text.trim() && !strictJsonc(text),
}

const yamlFormat: Format = {
  read(text) {
    const document = parseDocument(text)
    const [error] = document.errors
    if (error) throw new Error(`The file is not valid YAML (${error.code}).`)
    return (document.toJS() as unknown) ?? {}
  },
  set(text, keys, value) {
    const document = parseDocument(text)
    if (value === undefined) document.deleteIn(keys)
    else document.setIn(keys, document.createNode(value))
    const output = document.toString()
    return eol(text) === '\r\n' ? output.replace(/\r?\n/gu, '\r\n') : output
  },
  preview(text, key) {
    const document = parseDocument(text)
    visit(document, {
      Pair(_name, pair) {
        if (
          isScalar(pair.key)
          && typeof pair.key.value === 'string'
          && sensitiveSetting.test(pair.key.value)
        )
          pair.value = document.createNode(
            secretMask(isScalar(pair.value) ? pair.value.value : null, key),
          )
      },
    })
    return document.toString()
  },
  lossy: () => false,
}

// Sets one key path, replacing any non-object parent so the edit cannot fail.
function setPath(format: Format, text: string, keys: KeyPath, value: unknown) {
  const current = format.read(text)
  if (value === undefined && get(current, keys) === undefined) return text
  let next = text
  for (let depth = 1; depth < keys.length; depth++) {
    const parent = get(current, keys.slice(0, depth))
    if (parent === undefined) break
    if (!isRecord(parent)) {
      next = format.set(next, keys.slice(0, depth), {})
      break
    }
  }
  return format.set(next, keys, value)
}

function originalsFor(value: unknown, entries: Entry[]): Original[] {
  const originals: Original[] = []
  const recorded = new Set<string>()
  const record = (original: Original) => {
    const key = JSON.stringify(original.path)
    if (recorded.has(key)) return
    recorded.add(key)
    originals.push(original)
  }
  for (const { path: keys } of entries) {
    for (let depth = 1; depth < keys.length; depth++) {
      const prefix = keys.slice(0, depth)
      const parent = get(value, prefix)
      if (parent === undefined) {
        record({ path: prefix, present: false, container: true })
        continue
      }
      if (!isRecord(parent)) {
        record({ path: prefix, present: true, value: parent })
        break
      }
    }
    const current = get(value, keys)
    record(
      current === undefined ?
        { path: keys, present: false }
      : { path: keys, present: true, value: current },
    )
  }
  return originals
}

const byVersion = (left: AvailableModel, right: AvailableModel) =>
  right.id.localeCompare(left.id, undefined, { numeric: true })

const servable = (models: AvailableModel[], protocol: Protocol) =>
  models.filter((model) => model.protocols.includes(protocol))

// VS Code and Hermes route each model to its own native API, so any served
// protocol is enough.
const servableForApp = (app: ConfigurableApp, models: AvailableModel[]) =>
  app === 'vscode' || app === 'hermes' ?
    models.filter((model) => model.protocols.length > 0)
  : servable(models, appProtocols[app])

// Hermes fixes the transport per providers.<key> entry (per-model transports
// exist only in its built-in provider plugins), so I write one ModelBridge
// provider per native API and group each model under its preferred one.
const hermesProviders = [
  {
    protocol: 'chat-completions',
    key: PROVIDER,
    name: 'ModelBridge',
    transport: 'chat_completions',
  },
  {
    protocol: 'messages',
    key: `${PROVIDER}-messages`,
    name: 'ModelBridge (Messages)',
    transport: 'anthropic_messages',
  },
  {
    protocol: 'responses',
    key: `${PROVIDER}-responses`,
    name: 'ModelBridge (Responses)',
    transport: 'codex_responses',
  },
] as const satisfies readonly {
  protocol: Protocol
  key: string
  name: string
  transport: string
}[]

const hermesProviderFor = (model: AvailableModel) =>
  hermesProviders.find(
    (provider) => provider.protocol === preferredVsCodeProtocol(model),
  ) ?? hermesProviders[0]

const hermesLegacyPaths: KeyPath[] = [['providers', PROVIDER], ['model']]

const expandedForApp = (app: ConfigurableApp, models: AvailableModel[]) =>
  expandContextVariants(servableForApp(app, models))

// Prefers a compact same-source model of the given family, newest first.
function claudeFamilyModel(
  selected: AvailableModel,
  models: AvailableModel[],
  word: string,
): AvailableModel {
  if (selected.id.toLowerCase().includes(word)) return selected
  const baseIds = new Set(models.map((item) => item.id))
  const candidates = expandedForApp('claude-code', models)
    .filter(
      (item) =>
        baseIds.has(item.id)
        && item.sourceId === selected.sourceId
        && item.id.toLowerCase().includes(word),
    )
    .sort(byVersion)
  return candidates[0] ?? selected
}

const claudeFamilyRoute = (
  selected: AvailableModel,
  models: AvailableModel[],
  word: string,
) => claudeModelRoute(claudeFamilyModel(selected, models, word))

function claudeLimits(selected: AvailableModel, models: AvailableModel[]) {
  const routes = [
    selected,
    ...claudeFamilies.map((word) => claudeFamilyModel(selected, models, word)),
  ]
  // Non-[1m] routes use CLAUDE_CODE_MAX_CONTEXT_TOKENS directly, while [1m]
  // routes get a 1M context window in Claude Code.
  const compactContexts = routes
    .filter((item) => !isClaude1mModel(item))
    .map((item) => item.contextWindow ?? 200_000)
  const context =
    compactContexts.length > 0 ?
      Math.min(...compactContexts)
    : Math.min(selected.contextWindow ?? 200_000, COMPACT_CONTEXT_WINDOW)
  return {
    context: String(context),
    output: String(
      Math.min(...routes.map((item) => item.maxOutputTokens ?? 8_192)),
    ),
  }
}

const catalogIdsFromList = (list: unknown): string[] =>
  Array.isArray(list) ?
    list.flatMap((item) =>
      typeof item === 'string' ? [item]
      : isRecord(item) && typeof item.id === 'string' ? [item.id]
      : [],
    )
  : isRecord(list) ? Object.keys(list)
  : []

function deepseekDefinition(profile: DeepSeekProfile): Definition {
  return {
    configPath: (env, home) => deepseekFiles(env, home, profile).settings,
    credential: (env, home) => deepseekFiles(env, home, profile).credentials,
    format: deepseekPatchFormat,
    paths: deepseekPaths,
    entries: (model, { models, origin }) =>
      deepseekEntries(
        model,
        expandedForApp(
          profile === 'web' ? 'deepseek' : 'deepseek-desktop',
          models,
        ),
        origin,
        deepseekReference(profile),
      ),
    model: (value) => {
      const model = get(value, ['agent-default-model', 'config', 'model'])
      return typeof model === 'string' ? model : null
    },
    catalogModels: (value) =>
      catalogIdsFromList(
        get(value, ['llm-pi-ai', 'config', 'providers', PROVIDER, 'models']),
      ),
    changes: [
      'Adds the ModelBridge provider to this DeepSeek Harness profile and selects the exact model ID as its default for new sessions.',
      'Keeps existing DeepSeek sign-in, other providers and other profile settings unchanged.',
    ],
  }
}

const definitions: Record<ConfigurableApp, Definition> = {
  'claude-code': {
    configPath: (env, home) =>
      path.join(
        env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'),
        'settings.json',
      ),
    format: jsonFormat,
    paths: [['modelPicker'], ...claudeHelperLegacyPaths],
    entries: (model, { models, origin, key, claudeHelper }) => [
      {
        path: ['modelPicker'],
        value: claudeModelPicker(model, expandedForApp('claude-code', models)),
      },
      {
        path: ['apiKeyHelper'],
        value: claudeHelper ? claudeHelperCommand(claudeHelper) : undefined,
      },
      { path: ['env', 'ANTHROPIC_BASE_URL'], value: origin },
      { path: ['env', 'ANTHROPIC_AUTH_TOKEN'], value: claudeHelper ? '' : key },
      {
        path: ['env', 'ANTHROPIC_API_KEY'],
        value: claudeHelper ? '' : undefined,
      },
      ...(claudeHelper ?
        [
          ...claudeAuthOverrides
            .filter(
              (name) =>
                name !== 'ANTHROPIC_AUTH_TOKEN' && name !== 'ANTHROPIC_API_KEY',
            )
            .map((name) => ({ path: ['env', name], value: '' })),
          ...claudeProviderSwitches.map((name) => ({
            path: ['env', name],
            value: '0',
          })),
          {
            path: ['env', 'CLAUDE_CODE_MAX_CONTEXT_TOKENS'],
            value: claudeLimits(model, models).context,
          },
          {
            path: ['env', 'ANTHROPIC_DEFAULT_FABLE_MODEL'],
            value: claudeFamilyRoute(model, models, 'fable'),
          },
          {
            path: ['env', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS'],
            value: claudeLimits(model, models).output,
          },
        ]
      : []),
      { path: ['env', 'ANTHROPIC_MODEL'], value: claudeModelRoute(model) },
      {
        path: ['env', 'ANTHROPIC_DEFAULT_OPUS_MODEL'],
        value: claudeFamilyRoute(model, models, 'opus'),
      },
      {
        path: ['env', 'ANTHROPIC_DEFAULT_SONNET_MODEL'],
        value: claudeFamilyRoute(model, models, 'sonnet'),
      },
      {
        path: ['env', 'ANTHROPIC_DEFAULT_HAIKU_MODEL'],
        value: claudeFamilyRoute(model, models, 'haiku'),
      },
      {
        path: ['env', 'ANTHROPIC_CUSTOM_HEADERS'],
        value: `${APP_HEADER}: claude-code`,
      },
    ],
    model: (value) => {
      const model = get(value, ['env', 'ANTHROPIC_MODEL'])
      return typeof model === 'string' ? stripClaudeModelSuffix(model) : null
    },
    catalogModels: (value) => {
      const options = get(value, ['modelPicker', 'options'])
      return Array.isArray(options) ?
          options.flatMap((item) =>
            isRecord(item) && typeof item.model === 'string' ?
              [stripClaudeModelSuffix(item.model)]
            : [],
          )
        : []
    },
    changes: [
      'env.ANTHROPIC_BASE_URL points Claude Code at the local ModelBridge gateway.',
      "Uses only this machine's local credential. With the desktop helper, apiKeyHelper retrieves it on demand without embedding a fixed key.",
      'modelPicker lists every available ModelBridge model in /model, including compact (256k) and full-context variants when advertised. env.ANTHROPIC_MODEL and the family aliases select explicit routes on the same source; Haiku also runs background tasks.',
      'With helper authentication, competing credentials, deprecated background model overrides and cloud-provider switches are disabled in settings. Restore puts their previous values back.',
      'Other settings, permissions, hooks, MCP servers and saved sign-ins stay untouched. User settings env values override shell values; project, managed or command-line settings may override this configuration. Restart Claude Code to apply.',
    ],
  },
  vscode: {
    configPath: (env, home) => vscodeConfigPath(env, home, 'stable'),
    format: vscodeModelsFormat,
    paths: [['modelbridge']],
    entries: (model, { models, origin, key }) => [
      {
        path: ['modelbridge'],
        value: vscodeProviderEntry(
          model,
          expandedForApp('vscode', models),
          origin,
          key,
        ),
      },
    ],
    model: (value) => {
      const ids = catalogIdsFromList(get(value, ['modelbridge', 'models']))
      return ids[0] ?? null
    },
    catalogModels: (value) =>
      catalogIdsFromList(get(value, ['modelbridge', 'models'])),
    changes: [
      'Adds a ModelBridge Custom Endpoint provider to VS Code chatLanguageModels.json with every available model (including compact 256k and full-context variants when advertised) routed to its best native API (/v1/responses, /v1/messages or /v1/chat/completions).',
      "Sends this machine's 127.0.0.1-only key as an x-api-key request header (VS Code reserves apiKey for its own secret storage) and sets statefulResponses: false on Responses models for stateless gateway compatibility.",
      'Places the selected model first in the ModelBridge provider list; pick it from the VS Code Chat model picker after applying.',
      'Preserves other BYOK providers, comments and settings.json untouched. Restore removes only the ModelBridge provider entry.',
    ],
  },
  hermes: {
    configPath: (env, home) => {
      const base =
        env.HERMES_HOME
        || (process.platform === 'win32' ?
          path.join(
            env.LOCALAPPDATA?.trim() || path.join(home, 'AppData', 'Local'),
            'hermes',
          )
        : path.join(home, '.hermes'))
      return path.join(base, 'config.yaml')
    },
    format: yamlFormat,
    paths: [
      ...hermesProviders.map((provider) => ['providers', provider.key]),
      ['model'],
    ],
    entries: (model, { models, origin, key }) => {
      const expanded = expandedForApp('hermes', models)
      const selected = hermesProviderFor(model)
      return [
        ...hermesProviders.map((provider) => {
          const group = expanded.filter(
            (item) => hermesProviderFor(item).key === provider.key,
          )
          return {
            path: ['providers', provider.key],
            // An API with no selected models gets no provider entry.
            value:
              group.length === 0 ?
                undefined
              : {
                  name: provider.name,
                  api: `${origin}/v1`,
                  api_key: key,
                  transport: provider.transport,
                  default_model:
                    provider.key === selected.key ? model.id : group[0].id,
                  discover_models: true,
                  models_discovered: true,
                  // Hermes accepts a model map with per-model context limits,
                  // which it uses for compression instead of probing each model.
                  models: Object.fromEntries(
                    group.map((item) => [
                      item.id,
                      item.contextWindow ?
                        { context_length: item.contextWindow }
                      : {},
                    ]),
                  ),
                  extra_headers: {
                    [APP_HEADER]: 'hermes',
                    [modelProtocolHeader]: provider.protocol,
                  },
                },
          }
        }),
        {
          path: ['model'],
          value: { default: model.id, provider: `custom:${selected.key}` },
        },
      ]
    },
    model: (value) => {
      const model = get(value, ['model'])
      if (typeof model === 'string') return model
      const name = get(model, ['default'])
      return typeof name === 'string' ? name : null
    },
    catalogModels: (value) =>
      hermesProviders.flatMap((provider) =>
        catalogIdsFromList(get(value, ['providers', provider.key, 'models'])),
      ),
    changes: [
      'providers.modelbridge, providers.modelbridge-messages and providers.modelbridge-responses add ModelBridge at the local gateway once per native API: Claude models use Anthropic Messages, GPT models use Responses and the rest use Chat Completions. Hermes discovers each filtered model list from ModelBridge and uses the model map for context lengths; providers without models are left out.',
      'Its api_key is this machine’s local key, which only works on 127.0.0.1. Your remote host key is never written.',
      'model is replaced so Hermes defaults to the chosen model on its ModelBridge provider. /model switches between every listed model, including across these providers. Restore puts your previous model block back.',
      'When Hermes is installed, I use its version and config commands to apply the model selection and check the result. A failed check restores the previous managed settings; without the CLI, I mark the YAML setup unverified.',
      'Other settings and ~/.hermes/.env stay untouched. Start a new Hermes session to apply.',
    ],
  },
  openclaw: {
    configPath: (env, home) =>
      env.OPENCLAW_CONFIG_PATH
      || path.join(
        env.OPENCLAW_STATE_DIR
          || path.join(env.OPENCLAW_HOME || home, '.openclaw'),
        'openclaw.json',
      ),
    format: json5Format,
    paths: [
      ['models', 'providers', PROVIDER],
      ['agents', 'defaults', 'model', 'primary'],
    ],
    entries: (model, { models, origin, key }) => [
      {
        path: ['models', 'providers', PROVIDER],
        value: {
          baseUrl: `${origin}/v1`,
          apiKey: key,
          api: 'openai-completions',
          headers: { [APP_HEADER]: 'openclaw' },
          models: expandedForApp('openclaw', models).map((item) => ({
            id: item.id,
            name: `${item.name} (${item.sourceLabel})`,
            reasoning: !!item.reasoningEfforts?.length,
            input: item.inputModalities ?? ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            ...(item.contextWindow ?
              { contextWindow: item.contextWindow }
            : {}),
            ...(item.maxOutputTokens ?
              { maxTokens: item.maxOutputTokens }
            : {}),
          })),
        },
      },
      {
        path: ['agents', 'defaults', 'model', 'primary'],
        value: `${PROVIDER}/${model.id}`,
      },
    ],
    model: (value) => {
      const model = get(value, ['agents', 'defaults', 'model'])
      if (typeof model === 'string') return model
      const primary = get(model, ['primary'])
      return typeof primary === 'string' ? primary : null
    },
    catalogModels: (value) =>
      catalogIdsFromList(
        get(value, ['models', 'providers', PROVIDER, 'models']),
      ),
    changes: [
      'models.providers.modelbridge adds ModelBridge as an OpenAI-compatible provider at the local gateway, listing every available model.',
      'Its apiKey is this machine’s local key, which only works on 127.0.0.1. Your remote host key is never written.',
      'agents.defaults.model.primary makes the chosen model the default for new agent sessions.',
      'Other providers and settings stay untouched. Restart the OpenClaw gateway to apply.',
    ],
  },
  opencode: {
    configPath: (env, home) => {
      const directory = path.resolve(
        env.OPENCODE_CONFIG_DIR
          || path.join(
            env.XDG_CONFIG_HOME || path.join(home, '.config'),
            'opencode',
          ),
      )
      const jsonc = path.join(directory, 'opencode.jsonc')
      const json = path.join(directory, 'opencode.json')
      return fs.existsSync(jsonc) || !fs.existsSync(json) ? jsonc : json
    },
    format: jsonFormat,
    paths: [['providers', PROVIDER], ['model']],
    entries: (model, { models, origin, key }) => [
      {
        path: ['providers', PROVIDER],
        value: {
          name: 'ModelBridge',
          package: '@opencode/ai/providers/openai-compatible',
          settings: {
            baseURL: `${origin}/v1`,
            apiKey: key,
            transport: 'http',
            encoding: 'none',
            timeout: false,
            headerTimeout: 300_000,
            chunkTimeout: 330_000,
          },
          headers: { [APP_HEADER]: 'opencode' },
          compatibility: {
            maxTokensField: 'max_tokens',
            reasoningField: 'reasoning_content',
            requireReasoning: false,
          },
          models: Object.fromEntries(
            expandedForApp('opencode', models).map((item) => [
              item.id,
              {
                modelID: item.id,
                name: `${item.name} (${item.sourceLabel})`,
                capabilities: {
                  ...(item.supportsTools !== undefined && {
                    tools: item.supportsTools,
                  }),
                  input: item.inputModalities ?? ['text'],
                  output: ['text'],
                  ...(item.reasoningEfforts !== undefined && {
                    reasoning:
                      (
                        item.reasoningEfforts.some(
                          (effort) => effort !== 'none',
                        )
                      ) ?
                        {
                          supported: true,
                          toggle: item.reasoningEfforts.includes('none'),
                          effort: item.reasoningEfforts.filter(
                            (effort) => effort !== 'none',
                          ),
                        }
                      : { supported: false },
                  }),
                },
                limit: {
                  context: item.contextWindow ?? 32_000,
                  output: item.maxOutputTokens ?? 8192,
                },
              },
            ]),
          ),
        },
      },
      { path: ['model'], value: `${PROVIDER}/${model.id}` },
    ],
    model: (value) => {
      const model = get(value, ['model'])
      return typeof model === 'string' ? model : null
    },
    catalogModels: (value) => {
      const configured = get(value, ['providers', PROVIDER, 'models'])
      return isRecord(configured) ? Object.keys(configured) : []
    },
    changes: [
      'Adds an OpenCode 2.x ModelBridge provider at the local gateway and selects the exact model as the default.',
      "Stores only this machine's local key. Existing provider sign-ins, other providers and unrelated settings remain unchanged.",
      'Uses advertised model capabilities and limits; unknown limits are capped at 32,000 context tokens and 8,192 output tokens.',
      'Restart the local OpenCode server and start a new session. Project, managed or command-line settings may override this user configuration.',
    ],
  },
  deepseek: deepseekDefinition('web'),
  'deepseek-desktop': deepseekDefinition('desktop'),
}

const LOCAL_KEY = '<modelbridge-local-key>'
const sensitiveSetting =
  /(?:api[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|bearer[_-]?token|secret|password|authorization|headers)$/iu
const secretMask = (value: unknown, key?: string) =>
  key !== undefined && value === key ? LOCAL_KEY : '••••••••'

function redactedValue(value: unknown, key?: string): unknown {
  if (Array.isArray(value))
    return value.map((item: unknown) => redactedValue(item, key))
  if (!isRecord(value)) return value
  return Object.fromEntries(
    Object.entries(value).map(([name, field]) => [
      name,
      sensitiveSetting.test(name) ?
        secretMask(field, key)
      : redactedValue(field, key),
    ]),
  )
}

function jsonPreview(text: string, key?: string): string {
  const edits: Array<{ start: number; length: number; content: string }> = []
  const walk = (node: JsonNode) => {
    if (node.type === 'property') {
      const name: unknown = node.children?.[0]?.value
      const value = node.children?.[1]
      if (typeof name === 'string' && sensitiveSetting.test(name) && value) {
        edits.push({
          start: value.offset,
          length: value.length,
          content: JSON.stringify(secretMask(value.value as unknown, key)),
        })
        return
      }
    }
    for (const child of node.children ?? []) walk(child)
  }
  const tree = parseTree(text, [], { allowTrailingComma: true })
  if (tree) walk(tree)
  for (const edit of edits.sort((left, right) => right.start - left.start))
    text =
      text.slice(0, edit.start)
      + edit.content
      + text.slice(edit.start + edit.length)
  return text
}

const SECRET =
  /((?:api_?key|auth_?token|secret|password|authorization)["']?\s*[:=]\s*["']?)([^"'\s,}]+)/giu

export function redactSecrets(text: string, key?: string) {
  const masked = key ? text.split(key).join(LOCAL_KEY) : text
  return masked.replace(SECRET, (_, prefix: string, value: string) =>
    value === LOCAL_KEY ? `${prefix}${value}` : `${prefix}••••••••`,
  )
}

function previewText(format: Format, text: string | null, key?: string) {
  const value = text ?? ''
  return redactSecrets(format.preview?.(value, key) ?? value, key)
}

interface FileChange {
  file: string
  before: string | null
  content: string | null
}

interface Prepared extends FileChange {
  preview: AppConfigurationPreview
  credential?: FileChange & { original: OriginalCredential }
  originals: Original[]
  model: string
  fingerprint: string
  helper?: string
  origin?: string
}

function verifyFile(change: FileChange) {
  if (hash(readOptional(change.file)) !== hash(change.before))
    throw new Error(
      'A settings file changed after the preview. Nothing was overwritten; generate a fresh preview.',
    )
}

function writeFile(file: string, content: string | null) {
  if (content === null) fs.rmSync(file, { force: true })
  else atomicWrite(file, content)
}

function writePrepared(prepared: Prepared) {
  // A new route needs its key before it is enabled. Restore disables the
  // route first. Keep both files unchanged on a failed second write.
  const companion = prepared.credential
  const changes =
    !companion ? [prepared]
    : prepared.preview.action === 'restore' ? [prepared, companion]
    : [companion, prepared]
  for (const change of changes) verifyFile(change)
  const written: FileChange[] = []
  try {
    for (const change of changes) {
      if (change.content === change.before) continue
      if (written.length) verifyFile(change)
      writeFile(change.file, change.content)
      written.push(change)
    }
  } catch (error) {
    for (const change of written.reverse()) {
      try {
        if (readOptional(change.file) !== change.content)
          throw new Error('The file has already changed again.')
        writeFile(change.file, change.before)
      } catch {
        throw new Error(
          'DeepSeek Harness setup only partly changed. Review the current settings and generate a new Restore preview.',
          { cause: error },
        )
      }
    }
    throw error
  }
}

function rollbackManagedSettings(
  format: Format,
  paths: KeyPath[],
  before: string | null,
  current: string | null,
  expected: string | null,
  originals: Original[],
): string | null {
  if (current === null) return before
  const originalValue = format.read(before ?? '')
  const currentValue = format.read(current)
  const expectedValue = format.read(expected ?? '')
  for (const keys of paths) {
    const actual = get(currentValue, keys)
    if (
      !isDeepStrictEqual(actual, get(originalValue, keys))
      && !isDeepStrictEqual(actual, get(expectedValue, keys))
    )
      throw new Error(
        `Hermes settings at ${keys.join('.')} changed during the compatibility check.`,
      )
  }
  let restored = current
  for (const original of [...originals].sort(
    (left, right) => right.path.length - left.path.length,
  )) {
    if (original.container) {
      const currentContainer = get(format.read(restored), original.path)
      if (
        isRecord(currentContainer)
        && Object.keys(currentContainer).length === 0
      )
        restored = setPath(format, restored, original.path, undefined)
    } else {
      restored = setPath(
        format,
        restored,
        original.path,
        original.present ? original.value : undefined,
      )
    }
  }
  const restoredValue = format.read(restored)
  return isRecord(restoredValue) && Object.keys(restoredValue).length === 0 ?
      null
    : restored
}

export class AppConfigurations {
  private readonly previews = new Map<string, Prepared>()
  private writing = false

  constructor(
    private readonly credentials: Credentials,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly home: string = os.homedir(),
    private readonly claude?: ClaudeConfigurationIntegration,
    private readonly vscode?: VsCodeConfigurationIntegration,
    private readonly hermes?: HermesConfigurationIntegration,
  ) {}

  configPath(app: ConfigurableApp): string {
    if (app === 'vscode') {
      const selected = this.vscode?.configPath()
      if (selected) return selected
      const stable = vscodeConfigPath(this.env, this.home, 'stable')
      if (this.savedText(app, stable) !== null) return stable
      const insiders = vscodeConfigPath(this.env, this.home, 'insiders')
      return this.savedText(app, insiders) !== null ? insiders : stable
    }
    const preferred = definitions[app].configPath(this.env, this.home)
    if (app !== 'opencode' || this.savedText(app, preferred) !== null)
      return preferred
    // Keep Restore tied to the edited file if OpenCode's preferred filename changes.
    const other =
      preferred.endsWith('.jsonc') ? preferred.slice(0, -1) : `${preferred}c`
    return this.savedText(app, other) !== null ? other : preferred
  }

  private vaultId(app: ConfigurableApp, file: string) {
    return `app-configuration-${app}-${hash(file)}`
  }

  private compatibilityId(file: string) {
    return `app-compatibility-hermes-${hash(file)}`
  }

  private hermesCompatibility(file: string): HermesCompatibility | undefined {
    const id = this.compatibilityId(file)
    try {
      return hermesCompatibilitySchema.parse(
        JSON.parse(this.credentials.get(id)),
      )
    } catch (error) {
      if (
        error instanceof Error
        && error.message === 'No saved credential exists for this source.'
      )
        return undefined
      throw error
    }
  }

  canRestore(app: ConfigurableApp): boolean {
    return this.savedText(app) !== null
  }

  private savedText(
    app: ConfigurableApp,
    file = this.configPath(app),
  ): string | null {
    try {
      return this.credentials.get(this.vaultId(app, file))
    } catch {
      return null
    }
  }

  private saved(app: ConfigurableApp, file?: string): Saved | null {
    const raw = this.savedText(app, file)
    return raw === null ? null : savedSchema.parse(JSON.parse(raw))
  }

  private fingerprint(
    app: ConfigurableApp,
    value: unknown,
    credential?: string | null,
  ) {
    const fields = definitions[app].paths.map((keys) => {
      const field = get(value, keys) ?? null
      return app === 'hermes' ? stableObjectOrder(field) : field
    })
    if (credential !== undefined) fields.push(credential)
    return hash(JSON.stringify(fields))
  }

  private fingerprintMatches(
    app: ConfigurableApp,
    value: unknown,
    applied: NonNullable<Saved['applied']>,
    credential?: string | null,
  ) {
    if (this.fingerprint(app, value, credential) === applied.fingerprint)
      return true
    const legacyHash = (paths: KeyPath[]) =>
      hash(JSON.stringify(paths.map((keys) => get(value, keys) ?? null)))
    // Hermes setups before per-API providers owned only providers.modelbridge.
    if (app === 'hermes')
      return legacyHash(hermesLegacyPaths) === applied.fingerprint
    if (app !== 'claude-code') return false
    // Older Claude setups owned fewer paths (fixed-key before helper setup,
    // and 0.1.12 helper/fixed-key setup before modelPicker was added).
    const legacy = [
      ...(!applied.helper ? [claudeLegacyPaths] : []),
      claudeHelperLegacyPaths,
    ]
    return legacy.some((paths) => legacyHash(paths) === applied.fingerprint)
  }

  private credentialFile(app: ConfigurableApp) {
    const target = definitions[app].credential?.(this.env, this.home)
    if (!target) return undefined
    const before = readOptional(target.file)
    return {
      ...target,
      before,
      ...deepseekCredential(before, target.reference),
    }
  }

  status(
    app: ConfigurableApp,
    models?: AvailableModel[],
  ): AppConfigurationStatus {
    const configPath = this.configPath(app)
    const definition = definitions[app]
    const text = readOptional(configPath)
    const saved = this.saved(app, configPath)
    const base = {
      app,
      configPath,
      exists: text !== null,
      canRestore: !!saved,
      appliedModel: saved?.applied?.model ?? null,
      appliedAt: saved?.applied?.at ?? null,
      hermesCompatibility:
        app === 'hermes' ? this.hermesCompatibility(configPath) : undefined,
      pathsStale:
        (app === 'claude-code'
          && !!saved?.applied
          && !!this.claude
          && (saved.applied.helper !== claudeHelperCommand(this.claude.helper)
            || saved.applied.origin !== this.claude.origin()))
        || (app === 'vscode'
          && !!saved?.applied
          && !!this.vscode
          && !!saved.applied.origin
          && saved.applied.origin !== this.vscode.origin()),
    }
    let value: unknown
    let credential: string | null | undefined
    try {
      value = definition.format.read(text ?? '')
      credential = this.credentialFile(app)?.value
    } catch (error) {
      return {
        ...base,
        configured: false,
        externalEdit: false,
        missingModel: false,
        catalogStale: false,
        catalogAdded: 0,
        catalogRemoved: 0,
        model: null,
        error: error instanceof Error ? error.message : String(error),
      }
    }
    const configured =
      !!saved?.applied
      && (app !== 'opencode'
        || definition.configPath(this.env, this.home) === configPath)
      && this.fingerprintMatches(app, value, saved.applied, credential)
    const appliedModel =
      saved?.applied && models ?
        resolveContextVariant(servableForApp(app, models), saved.applied.model)
      : undefined
    const missingModel = !!saved?.applied && !!models && !appliedModel
    let catalogStale = false
    let catalogAdded = 0
    let catalogRemoved = 0
    if (configured && saved?.applied && models) {
      if (definition.catalogModels) {
        const written = new Set(definition.catalogModels(value))
        const expected = expandedForApp(app, models).map((model) => model.id)
        const expectedSet = new Set(expected)
        catalogAdded = expected.filter((id) => !written.has(id)).length
        catalogRemoved = [...written].filter(
          (id) => !expectedSet.has(id),
        ).length
        catalogStale = catalogAdded > 0 || catalogRemoved > 0
      }
      if (app === 'hermes' && !catalogStale) {
        // Same IDs can still sit under the wrong per-API provider, e.g. a
        // setup written before Claude and GPT models got native transports.
        const expanded = expandedForApp(app, models)
        catalogStale = hermesProviders.some((provider) => {
          const written = catalogIdsFromList(
            get(value, ['providers', provider.key, 'models']),
          ).sort()
          const expected = expanded
            .filter((item) => hermesProviderFor(item).key === provider.key)
            .map((item) => item.id)
            .sort()
          return JSON.stringify(written) !== JSON.stringify(expected)
        })
      }
      if (app === 'claude-code' && appliedModel) {
        const limits = claudeLimits(appliedModel, models)
        const aliasesStale =
          get(value, ['env', 'ANTHROPIC_MODEL'])
            !== claudeModelRoute(appliedModel)
          || get(value, ['env', 'ANTHROPIC_DEFAULT_OPUS_MODEL'])
            !== claudeFamilyRoute(appliedModel, models, 'opus')
          || get(value, ['env', 'ANTHROPIC_DEFAULT_SONNET_MODEL'])
            !== claudeFamilyRoute(appliedModel, models, 'sonnet')
          || get(value, ['env', 'ANTHROPIC_DEFAULT_HAIKU_MODEL'])
            !== claudeFamilyRoute(appliedModel, models, 'haiku')
          || (!!this.claude
            && (get(value, ['env', 'ANTHROPIC_DEFAULT_FABLE_MODEL'])
              !== claudeFamilyRoute(appliedModel, models, 'fable')
              || get(value, ['env', 'CLAUDE_CODE_MAX_CONTEXT_TOKENS'])
                !== limits.context
              || get(value, ['env', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS'])
                !== limits.output))
        catalogStale = catalogStale || aliasesStale
      }
    }
    return {
      ...base,
      configured,
      externalEdit: !!saved?.applied && !configured,
      missingModel,
      catalogStale,
      catalogAdded,
      catalogRemoved,
      model: definition.model(value),
      error: null,
    }
  }

  private read(app: ConfigurableApp, configPath = this.configPath(app)) {
    const before = readOptional(configPath)
    let value: unknown
    try {
      value = definitions[app].format.read(before ?? '')
    } catch (error) {
      throw new Error(
        `${appNames[app]} settings at ${configPath} could not be read. ${error instanceof Error ? error.message : String(error)} Fix the file and try again.`,
      )
    }
    if (!isRecord(value))
      throw new Error(
        `${appNames[app]} settings at ${configPath} must contain an object at the top level.`,
      )
    return { configPath, before, value }
  }

  private store(prepared: Prepared) {
    this.previews.clear()
    this.previews.set(prepared.preview.id, prepared)
    return prepared.preview
  }

  preview(
    app: ConfigurableApp,
    options: AppConfigureOptions,
  ): AppConfigurationPreview {
    const definition = definitions[app]
    const model = resolveContextVariant(
      servableForApp(app, options.models),
      options.modelId,
    )
    if (!model)
      throw new Error(
        `Choose an available model that ${appNames[app]} can use.`,
      )
    const configPath = this.configPath(app)
    if (
      app === 'opencode'
      && configPath !== definition.configPath(this.env, this.home)
    )
      throw new Error(
        'OpenCode now prefers another settings file. Restore the previously managed file before setting up ModelBridge again.',
      )
    const { before, value } = this.read(app, configPath)
    if (app === 'claude-code' && this.claude)
      options = { ...options, claudeHelper: this.claude.helper }
    const entries = definition.entries(model, options)
    const companion = this.credentialFile(app)
    let credential: Prepared['credential']
    if (companion) {
      // Both DeepSeek profiles own separate references in the same file.
      const peer = app === 'deepseek' ? 'deepseek-desktop' : 'deepseek'
      const sharedOrigin = this.saved(peer)?.credential
      credential = {
        file: companion.file,
        before: companion.before,
        content: writeDeepseekCredential(
          companion.before,
          companion.reference,
          options.key,
        ),
        original: {
          created: sharedOrigin?.created ?? companion.before === null,
          refsCreated: sharedOrigin?.refsCreated ?? !companion.hasRefs,
          value: companion.value,
        },
      }
    }
    let content = before ?? ''
    for (const entry of entries)
      content = setPath(definition.format, content, entry.path, entry.value)
    const warnings: string[] = []
    if (app === 'claude-code') {
      for (const word of claudeFamilies.filter(
        (word) => word !== 'fable' || options.claudeHelper,
      ))
        if (
          !options.models.some(
            (item) =>
              item.sourceId === model.sourceId
              && item.protocols.includes('messages')
              && item.id.toLowerCase().includes(word),
          )
        )
          warnings.push(
            `No ${word} model is available on this source. That alias uses the selected model; requests never switch accounts automatically.`,
          )
      if (options.claudeHelper) {
        const overridden: string[] = [
          ...claudeAuthOverrides,
          ...claudeProviderSwitches,
        ].filter((name) => get(value, ['env', name]) || this.env[name])
        if (get(value, ['apiKeyHelper']) !== undefined)
          overridden.push('apiKeyHelper')
        if (overridden.length)
          warnings.push(
            `Replaces competing setup values: ${overridden.join(', ')}. Restore preserves their original settings-file values; your shell is not changed.`,
          )
        warnings.push(
          'This config targets native Claude Code on this machine, not WSL or SSH. Built-in Chrome and computer-use integrations require eligible Anthropic sign-in; tool permissions are not granted by this setup.',
        )
        warnings.push(
          'Models with 512k+ context appear as compact (256k) and full-context variants in /model. Compact routes use CLAUDE_CODE_MAX_CONTEXT_TOKENS (200,000/8,192 bounds when unknown), while 1M routes append [1m].',
        )
      }
    }
    if (app === 'vscode') {
      warnings.push(
        'VS Code BYOK custom endpoints power Chat, Agent mode, tools and MCP servers. Inline completions, semantic search and embeddings still require GitHub Copilot.',
      )
      warnings.push(
        'Older VS Code versions may require enabling chat.agentHost.byokModels.enabled in VS Code settings.json. Models without advertised limits default to 128,000 context and 16,384 output tokens.',
      )
    }
    if (definition.format.lossy(before ?? ''))
      warnings.push(
        'This file uses JSON5-only syntax, so saving rewrites it as plain JSON. Comments and formatting are not kept; Restore brings back the values ModelBridge changed, not the comments.',
      )
    if (this.saved(app, configPath)?.applied && this.status(app).externalEdit)
      warnings.push(
        'ModelBridge settings in this file were edited outside the app. Applying replaces those edits.',
      )
    return this.store({
      preview: {
        id: randomUUID(),
        app,
        action: 'configure',
        configPath,
        before: previewText(definition.format, before, options.key),
        after: previewText(definition.format, content, options.key),
        changes:
          companion ?
            [
              ...definition.changes,
              `Stores only this machine's local key as ${companion.reference} in ${companion.file}.`,
            ]
          : definition.changes,
        warnings,
      },
      file: configPath,
      before,
      content,
      credential,
      originals: originalsFor(value, entries),
      model: model.id,
      fingerprint: this.fingerprint(
        app,
        definition.format.read(content),
        companion ? options.key : undefined,
      ),
      ...(app === 'claude-code' && options.claudeHelper ?
        {
          helper: claudeHelperCommand(options.claudeHelper),
          origin: options.origin,
        }
      : app === 'vscode' ?
        {
          origin: options.origin,
        }
      : {}),
    })
  }

  restore(app: ConfigurableApp): AppConfigurationPreview {
    const configPath = this.configPath(app)
    const saved = this.saved(app, configPath)
    if (!saved)
      throw new Error(
        `ModelBridge has not changed ${appNames[app]}’s settings on this machine.`,
      )
    const definition = definitions[app]
    const { before, value: currentValue } = this.read(app, configPath)
    const companion = this.credentialFile(app)
    const originalCredential = saved.credential
    const credential = companion
      && originalCredential && {
        file: companion.file,
        before: companion.before,
        content: writeDeepseekCredential(
          companion.before,
          companion.reference,
          originalCredential.value,
          originalCredential,
        ),
        original: originalCredential,
      }
    let content = before ?? ''
    const ordered = [...saved.originals].sort(
      (left, right) => right.path.length - left.path.length,
    )
    for (const original of ordered) {
      if (original.container) {
        const current = get(definition.format.read(content), original.path)
        if (isRecord(current) && Object.keys(current).length === 0)
          content = setPath(
            definition.format,
            content,
            original.path,
            undefined,
          )
      } else {
        // Descendants are restored first. Any fields left in a replacement
        // object are not ours to discard when restoring its original scalar.
        if (
          original.present
          && !isRecord(original.value)
          && definition.paths.some(
            (keys) =>
              keys.length > original.path.length
              && original.path.every((part, index) => keys[index] === part),
          )
        ) {
          const current = get(definition.format.read(content), original.path)
          if (isRecord(current) && Object.keys(current).length > 0)
            throw new Error(
              `Restoring ${original.path.join('.')} would overwrite other settings added there after setup. Review those settings before restoring.`,
            )
        }
        content = setPath(
          definition.format,
          content,
          original.path,
          original.present ? original.value : undefined,
        )
      }
    }
    const value = definition.format.read(content)
    const remove =
      saved.created && isRecord(value) && Object.keys(value).length === 0
    return this.store({
      preview: {
        id: randomUUID(),
        app,
        action: 'restore',
        configPath,
        before: previewText(definition.format, before),
        after: remove ? '' : previewText(definition.format, content),
        changes: [
          remove ?
            'ModelBridge created this file and nothing else is in it, so it is removed.'
          : 'Every setting ModelBridge changed goes back to its value before setup.',
          'Settings you changed elsewhere in the file stay as they are.',
          ...(companion ?
            [`Restores only ${companion.reference} in ${companion.file}.`]
          : []),
        ],
        warnings:
          (
            saved.applied
            && !this.fingerprintMatches(
              app,
              currentValue,
              saved.applied,
              companion?.value,
            )
          ) ?
            [
              'Restoring replaces settings changed outside ModelBridge. Review those changes below before confirming.',
            ]
          : [],
      },
      file: configPath,
      before,
      content: remove ? null : content,
      credential,
      originals: [],
      model: '',
      fingerprint: '',
    })
  }

  async apply(
    id: string,
    expectedApp?: ConfigurableApp,
  ): Promise<AppConfigurationStatus> {
    const prepared = this.previews.get(id)
    if (!prepared)
      throw new Error('The preview is stale. Generate a new preview first.')
    if (expectedApp !== undefined && prepared.preview.app !== expectedApp)
      throw new Error(
        'This preview belongs to a different app. Nothing was changed.',
      )
    if (this.writing)
      throw new Error(
        'Another settings change is in progress. Wait for it to finish.',
      )
    this.writing = true
    try {
      const { app, action } = prepared.preview
      if (app === 'claude-code' && action === 'configure' && this.claude) {
        await this.claude.verify()
        if (
          prepared.helper !== claudeHelperCommand(this.claude.helper)
          || prepared.origin !== this.claude.origin()
        )
          throw new Error(
            'Claude helper or gateway paths changed after the preview. Generate a fresh preview.',
          )
        const models = this.claude.models()
        const expanded = expandedForApp('claude-code', models)
        const model = expanded.find((item) => item.id === prepared.model)
        const parsed = definitions[app].format.read(prepared.content ?? '')
        const written = new Set(definitions[app].catalogModels?.(parsed) ?? [])
        const limits = model ? claudeLimits(model, models) : null
        if (
          !model
          || !limits
          || written.size !== expanded.length
          || expanded.some((item) => !written.has(item.id))
          || get(parsed, ['env', 'ANTHROPIC_MODEL']) !== claudeModelRoute(model)
          || claudeFamilies.some(
            (word) =>
              get(parsed, [
                'env',
                `ANTHROPIC_DEFAULT_${word.toUpperCase()}_MODEL`,
              ]) !== claudeFamilyRoute(model, models, word),
          )
          || get(parsed, ['env', 'CLAUDE_CODE_MAX_CONTEXT_TOKENS'])
            !== limits.context
          || get(parsed, ['env', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS'])
            !== limits.output
        )
          throw new Error(
            'Claude models changed after the preview. Generate a fresh preview.',
          )
      }
      if (app === 'vscode' && action === 'configure' && this.vscode) {
        await this.vscode.verify()
        if (prepared.origin !== this.vscode.origin())
          throw new Error(
            'VS Code gateway address changed after the preview. Generate a fresh preview.',
          )
        const models = expandedForApp('vscode', this.vscode.models())
        const written = new Set(
          definitions.vscode.catalogModels?.(
            definitions.vscode.format.read(prepared.content ?? ''),
          ) ?? [],
        )
        if (
          !models.some((item) => item.id === prepared.model)
          || written.size !== models.length
          || models.some((item) => !written.has(item.id))
        )
          throw new Error(
            'Available models changed after the preview. Generate a fresh preview.',
          )
      }
      if (this.configPath(app) !== prepared.file)
        throw new Error(
          'The settings target changed after the preview. Nothing was overwritten; generate a fresh preview.',
        )
      const vaultId = this.vaultId(app, prepared.file)
      if (action === 'restore') {
        writePrepared(prepared)
        await this.credentials.remove(vaultId)
        if (app === 'hermes')
          await this.credentials.remove(this.compatibilityId(prepared.file))
      } else {
        verifyFile(prepared)
        if (prepared.credential) verifyFile(prepared.credential)
        const saved = this.saved(app, prepared.file)
        const known = new Set(
          saved?.originals.map((original) => JSON.stringify(original.path)),
        )
        const next: Saved = {
          created: saved ? saved.created : prepared.before === null,
          originals: [
            ...(saved?.originals ?? []),
            ...prepared.originals.filter(
              (original) => !known.has(JSON.stringify(original.path)),
            ),
          ],
          credential: saved?.credential ?? prepared.credential?.original,
          applied: saved?.applied ?? null,
        }
        let hermesProvider: string | undefined
        if (app === 'hermes' && this.hermes) {
          const modelBlock = get(
            definitions.hermes.format.read(prepared.content ?? ''),
            ['model'],
          )
          const provider = get(modelBlock, ['provider'])
          if (typeof provider !== 'string')
            throw new Error(
              'Hermes model provider is missing from the prepared configuration.',
            )
          hermesProvider = provider
        }
        // Originals are saved before writing so a crash never loses them.
        const previousSavedText = this.savedText(app, prepared.file)
        await this.credentials.set(vaultId, JSON.stringify(next))
        writePrepared(prepared)
        let hermesCompatibility: HermesCompatibility | undefined
        if (app === 'hermes' && this.hermes && hermesProvider) {
          try {
            const checked = await this.hermes.configure(
              prepared.model,
              hermesProvider,
              prepared.file,
            )
            const actual = definitions.hermes.format.read(
              readOptional(prepared.file) ?? '',
            )
            const expected = definitions.hermes.format.read(
              prepared.content ?? '',
            )
            if (
              !definitions.hermes.paths.every((keys) =>
                isDeepStrictEqual(get(actual, keys), get(expected, keys)),
              )
            )
              throw new Error(
                'Hermes changed ModelBridge-managed settings during compatibility validation.',
              )
            hermesCompatibility =
              checked.version ?
                {
                  state: 'verified',
                  version: checked.version,
                  message: null,
                }
              : {
                  state: 'unverified',
                  version: null,
                  message:
                    'Hermes CLI was not found. ModelBridge applied the supported YAML configuration but could not verify it with Hermes.',
                }
          } catch (error) {
            try {
              const definition = definitions.hermes
              const restored = rollbackManagedSettings(
                definition.format,
                definition.paths,
                prepared.before,
                readOptional(prepared.file),
                prepared.content,
                prepared.originals,
              )
              writeFile(prepared.file, restored)
              if (previousSavedText === null)
                await this.credentials.remove(vaultId)
              else await this.credentials.set(vaultId, previousSavedText)
              const message =
                error instanceof Error ? error.message : String(error)
              await this.credentials.set(
                this.compatibilityId(prepared.file),
                JSON.stringify({
                  state: 'needs-update',
                  version: null,
                  message,
                } satisfies HermesCompatibility),
              )
              this.previews.clear()
            } catch (rollbackError) {
              throw new Error(
                `Hermes compatibility check failed and ModelBridge could not safely restore every setting. Review ${prepared.file} before continuing. ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
                { cause: error },
              )
            }
            throw new Error(
              `Hermes rejected the ModelBridge configuration. The previous managed settings were restored. ${error instanceof Error ? error.message : String(error)}`,
              { cause: error },
            )
          }
        }
        await this.credentials.set(
          vaultId,
          JSON.stringify({
            ...next,
            applied: {
              model: prepared.model,
              at: new Date().toISOString(),
              fingerprint: prepared.fingerprint,
              ...(prepared.helper ?
                { helper: prepared.helper, origin: prepared.origin }
              : prepared.origin ? { origin: prepared.origin }
              : {}),
            },
          }),
        )
        if (hermesCompatibility)
          await this.credentials.set(
            this.compatibilityId(prepared.file),
            JSON.stringify(hermesCompatibility),
          )
      }
      this.previews.clear()
      return this.status(app)
    } finally {
      this.writing = false
    }
  }
}
