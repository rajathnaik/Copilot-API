import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import {
  modelProtocolHeader,
  preferredVsCodeProtocol,
  type AvailableModel,
  type Protocol,
} from '../contracts'
import {
  COMPACT_CONTEXT_WINDOW,
  expandContextVariants,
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
} from './claude-config'
import {
  deepseekEntries,
  deepseekFiles,
  deepseekPatchFormat,
  deepseekPaths,
  deepseekReference,
  type DeepSeekProfile,
} from './deepseek-config'
import {
  vscodeConfigPath,
  vscodeModelsFormat,
  vscodeProviderEntry,
} from './vscode-config'
import {
  type KeyPath,
  type Entry,
  type Format,
  isRecord,
  get,
  jsonFormat,
  json5Format,
  yamlFormat,
} from './config-formats'
import { type AppConfigureOptions } from './app-configurations'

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

export const appNames: Record<ConfigurableApp, string> = {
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
export const claudeLegacyPaths = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_CUSTOM_HEADERS',
].map((name) => ['env', name])

export const claudeHelperLegacyPaths: KeyPath[] = [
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

const byVersion = (left: AvailableModel, right: AvailableModel) =>
  right.id.localeCompare(left.id, undefined, { numeric: true })

const servable = (models: AvailableModel[], protocol: Protocol) =>
  models.filter((model) => model.protocols.includes(protocol))

// VS Code and Hermes route each model to its own native API, so any served
// protocol is enough.
export const servableForApp = (
  app: ConfigurableApp,
  models: AvailableModel[],
) =>
  app === 'vscode' || app === 'hermes' ?
    models.filter((model) => model.protocols.length > 0)
  : servable(models, appProtocols[app])

// Hermes fixes the transport per providers.<key> entry (per-model transports
// exist only in its built-in provider plugins), so I write one ModelBridge
// provider per native API and group each model under its preferred one.
export const hermesProviders = [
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

export const hermesProviderFor = (model: AvailableModel) =>
  hermesProviders.find(
    (provider) => provider.protocol === preferredVsCodeProtocol(model),
  ) ?? hermesProviders[0]

export const hermesLegacyPaths: KeyPath[] = [['providers', PROVIDER], ['model']]

export const expandedForApp = (
  app: ConfigurableApp,
  models: AvailableModel[],
) => expandContextVariants(servableForApp(app, models))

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

export const claudeFamilyRoute = (
  selected: AvailableModel,
  models: AvailableModel[],
  word: string,
) => claudeModelRoute(claudeFamilyModel(selected, models, word))

export function claudeLimits(
  selected: AvailableModel,
  models: AvailableModel[],
) {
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

export const catalogIdsFromList = (list: unknown): string[] =>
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

export const definitions: Record<ConfigurableApp, Definition> = {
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
