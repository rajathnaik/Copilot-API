import { z } from 'zod'
import { premiumLimitsSchema } from './usage/premium-limits'
export {
  CLAUDE_1M_CONTEXT_SUFFIX,
  CLAUDE_1M_CONTEXT_THRESHOLD,
  COMPACT_CONTEXT_WINDOW,
  CONTEXT_VARIANT_THRESHOLD,
  expandContextVariants,
  formatContextVariant,
  fullContextVariantId,
  resolveContextVariant,
} from './harnesses/context-variants'

export const protocolSchema = z.enum([
  'responses',
  'messages',
  'chat-completions',
])
export type Protocol = z.infer<typeof protocolSchema>
export const modelProtocolHeader = 'x-modelbridge-protocol'
export const reasoningEffortSchema = z.enum([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
])
export type ReasoningEffort = z.infer<typeof reasoningEffortSchema>

const tokenLimitSchema = z.number().int().positive().max(2_000_000)
export const modelCapabilitiesSchema = z.object({
  upstreamProtocol: protocolSchema.optional(),
  reasoningEfforts: z.array(reasoningEffortSchema).optional(),
  supportsTools: z.boolean().optional(),
  supportsParallelToolCalls: z.boolean().optional(),
  inputModalities: z
    .array(z.enum(['text', 'image']))
    .min(1)
    .optional(),
  contextWindow: tokenLimitSchema.optional(),
  maxOutputTokens: tokenLimitSchema.optional(),
  maxImageBytes: z.number().int().positive().optional(),
})
export type ModelCapabilities = z.infer<typeof modelCapabilitiesSchema>

// Copies only advertised capabilities so routing metadata never leaks into them.
export function modelCapabilities(model: ModelCapabilities): ModelCapabilities {
  return {
    upstreamProtocol: model.upstreamProtocol,
    reasoningEfforts: model.reasoningEfforts,
    supportsTools: model.supportsTools,
    supportsParallelToolCalls: model.supportsParallelToolCalls,
    inputModalities: model.inputModalities,
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxOutputTokens,
    maxImageBytes: model.maxImageBytes,
  }
}

export const modelSchema = z
  .object({
    id: z.string().trim().min(1).max(512),
    name: z.string().min(1),
    protocol: protocolSchema,
    ...modelCapabilitiesSchema.shape,
    // Protocols the source itself accepts for this model, beyond `protocol`.
    // Copilot lists them per model; a ModelBridge host advertises them.
    nativeProtocols: z.array(protocolSchema).min(1).max(3).optional(),
    // Copilot premium-request multiplier; kept out of advertised capabilities.
    premiumMultiplier: z.number().nonnegative().max(1000).optional(),
    // Copilot's own "show in the model picker" flag (model_picker_enabled).
    pickerEnabled: z.boolean().optional(),
  })
  .strict()
export type Model = z.infer<typeof modelSchema>

// Protocols a source accepts for a model without ModelBridge translating the
// request. Copilot models always accept Responses because ModelBridge already
// adapts Responses to each model's Copilot endpoint.
export function directProtocols(
  source: Pick<Source, 'kind'>,
  model: Pick<Model, 'protocol' | 'upstreamProtocol' | 'nativeProtocols'>,
): Protocol[] {
  const native =
    model.nativeProtocols
    ?? (source.kind === 'copilot' && model.upstreamProtocol ?
      [model.upstreamProtocol]
    : [])
  return [...new Set<Protocol>([model.protocol, ...native])]
}

// Protocols the gateway serves for a model: its direct protocols, plus Chat
// Completions and Messages translated through Responses when Responses is direct.
export function servedProtocols(
  source: Pick<Source, 'kind'>,
  model: Pick<Model, 'protocol' | 'upstreamProtocol' | 'nativeProtocols'>,
): Protocol[] {
  const direct = directProtocols(source, model)
  return direct.includes('responses') ? [...protocolSchema.options] : direct
}

const sharedModelIdsSchema = z
  .array(modelSchema.shape.id)
  .refine(
    (ids) => new Set(ids).size === ids.length,
    'Shared model identities must be unique.',
  )

export const POOL_SOURCE_ID = 'pool'
// The source of the local gateway's virtual router/<preset> models.
export const ROUTER_SOURCE_ID = 'router'
export const POOL_SOURCE_LABEL = 'Host Pool (Priority)'

const leadingUuidPrefix =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\//iu

// Strips remote ModelBridge source UUID prefixes so the same underlying model
// exposed by different hosts resolves to one canonical model ID in the pool.
export function canonicalModelId(modelId: string): string {
  let id = modelId
  while (leadingUuidPrefix.test(id)) {
    id = id.replace(leadingUuidPrefix, '')
  }
  return id
}

export function isSourceEnabled(source: Pick<Source, 'enabled'>): boolean {
  return source.enabled !== false
}

export const sourceSchema = z
  .object({
    id: z.string().uuid(),
    label: z.string().trim().min(1).max(100),
    kind: z.enum(['api', 'remote', 'copilot']),
    baseUrl: z.string().url(),
    shared: z.boolean(),
    enabled: z.boolean().optional(),
    sharedModelIds: sharedModelIdsSchema.optional(),
    webSearchModelId: z.string().trim().min(1).max(512).optional(),
    account: z.string().trim().min(1).max(100).optional(),
    models: z.array(modelSchema).min(1),
  })
  .strict()
export type Source = z.infer<typeof sourceSchema>

export const sourceEnabledInputSchema = z
  .object({
    sourceId: z.string().uuid(),
    enabled: z.boolean(),
  })
  .strict()

export const sourceReorderInputSchema = z
  .object({
    orderedIds: z
      .array(z.string().uuid())
      .min(1)
      .refine(
        (ids) => new Set(ids).size === ids.length,
        'Source order identities must be unique.',
      ),
  })
  .strict()

export const sourceInputSchema = z
  .object({
    label: z.string().trim().min(1).max(100),
    kind: z.enum(['api', 'remote']),
    baseUrl: z.string().url(),
    protocol: protocolSchema,
    apiKey: z.string().trim().min(1).max(8192).regex(/^\S+$/u),
    shared: z.boolean(),
  })
  .strict()
export type SourceInput = z.infer<typeof sourceInputSchema>
// Edits keep the source ID so harness configurations that reference its
// models stay valid. A new URL or key is verified before it is saved.
export const sourceUpdateSchema = z
  .object({
    sourceId: z.string().uuid(),
    label: sourceSchema.shape.label,
    baseUrl: z.string().url().optional(),
    apiKey: sourceInputSchema.shape.apiKey.optional(),
  })
  .strict()
export type SourceUpdate = z.infer<typeof sourceUpdateSchema>
export const sharingInputSchema = z
  .object({
    sourceId: z.string().uuid(),
    shared: z.boolean(),
    sharedModelIds: sharedModelIdsSchema.nullable().optional(),
  })
  .strict()
export const copilotInputSchema = z
  .object({
    label: z.string().trim().min(1).max(100),
    shared: z.boolean(),
  })
  .strict()

export interface AvailableModel extends ModelCapabilities {
  id: string
  name: string
  sourceId: string
  sourceLabel: string
  protocol: Protocol
  // Protocols the gateway serves for this model, directly or translated.
  protocols: Protocol[]
  // Copilot premium-request multiplier, when the source reports one.
  premiumMultiplier?: number
  // Enabled source IDs backing a pooled model, in priority order.
  poolSourceIds?: string[]
  // Copilot's default picker flag, carried through hosts and the pool.
  pickerEnabled?: boolean
  // Set by the model picker: false lists only the compact (256k) entry for
  // large-context models, true also lists the full-context entry.
  contextVariants?: boolean
  // Model picker's default reasoning effort for this model.
  defaultEffort?: ReasoningEffort
  // The model picker pinned this model to one host instead of the pool.
  pinned?: boolean
}

export const modelPickerEntrySchema = z
  .object({
    visible: z.boolean().optional(),
    extendedContext: z.boolean().optional(),
    effort: reasoningEffortSchema.optional(),
    pinnedSourceId: z.string().uuid().optional(),
  })
  .strict()
export type ModelPickerEntry = z.infer<typeof modelPickerEntrySchema>
// Apps that can narrow the picker; they name themselves to the gateway, so
// their live model lists follow the selection too.
export const pickerApps = [
  'codex',
  'claude-code',
  'vscode',
  'hermes',
  'openclaw',
  'opencode',
  'deepseek',
] as const
export type PickerApp = (typeof pickerApps)[number]
// DeepSeek's terminal and desktop apps share one gateway identity.
export function pickerAppFor(app: string): PickerApp | undefined {
  const key = app === 'deepseek-desktop' ? 'deepseek' : app
  return pickerApps.find((item) => item === key)
}
// Per-app narrowing of the picker: which picker models (canonical or router
// IDs) an app lists, and a context limit that makes the app compact sooner.
const appKeySchema = z.string().min(1).max(64)
export const appModelSettingsSchema = z
  .object({
    models: z.array(z.string().min(1).max(512)).max(1000).optional(),
    contextLimit: tokenLimitSchema.optional(),
  })
  .strict()
export type AppModelSettings = z.infer<typeof appModelSettingsSchema>
// Client-side model picker, keyed by canonical model ID. Models without an
// entry follow Copilot's picker flag; `seen` marks which models are not new.
export const modelPickerSchema = z
  .object({
    models: z.record(z.string().min(1).max(512), modelPickerEntrySchema),
    seen: z.array(z.string().min(1).max(512)).max(5000).optional(),
    apps: z.record(appKeySchema, appModelSettingsSchema).optional(),
  })
  .strict()
export type ModelPickerSettings = z.infer<typeof modelPickerSchema>
export const defaultModelPicker: ModelPickerSettings = { models: {} }
// A null field clears that override; a null model resets it to defaults.
export const modelPickerInputSchema = z
  .object({
    reset: z.boolean().optional(),
    changes: z
      .record(
        z.string().min(1).max(512),
        z
          .object({
            visible: z.boolean().nullable(),
            extendedContext: z.boolean().nullable(),
            effort: reasoningEffortSchema.nullable(),
            pinnedSourceId: z.string().uuid().nullable(),
          })
          .partial()
          .strict()
          .nullable(),
      )
      .optional(),
    // Changes one app's settings; null fields, or a null app, go back to the
    // full picker.
    apps: z
      .record(
        appKeySchema,
        z
          .object({
            models: appModelSettingsSchema.shape.models.unwrap().nullable(),
            contextLimit: tokenLimitSchema.nullable(),
          })
          .partial()
          .strict()
          .nullable(),
      )
      .optional(),
  })
  .strict()
export type ModelPickerInput = z.infer<typeof modelPickerInputSchema>

// Prefers the model's native upstream protocol so multi-API clients like
// VS Code avoid unnecessary gateway translation.
export function preferredVsCodeProtocol(model: AvailableModel): Protocol {
  if (
    model.upstreamProtocol
    && model.protocols.includes(model.upstreamProtocol)
  )
    return model.upstreamProtocol
  if (model.protocols.includes(model.protocol)) return model.protocol
  if (model.protocols.includes('responses')) return 'responses'
  if (model.protocols.includes('messages')) return 'messages'
  return 'chat-completions'
}

export function webSearchCandidates(source: Pick<Source, 'models'>) {
  return source.models.filter(
    (model) =>
      model.upstreamProtocol === 'responses' && model.supportsTools !== false,
  )
}

// Picks the model that runs proxied web searches for Messages-backed models.
// Auto prefers the newest full-size GPT model; mini, nano and codex variants
// are used only when nothing else exists.
export function webSearchModel(
  source: Pick<Source, 'models' | 'webSearchModelId'>,
) {
  const candidates = webSearchCandidates(source)
  const chosen = candidates.find(
    (model) => model.id === source.webSearchModelId,
  )
  if (chosen) return chosen
  const rank = (id: string) => {
    const version = /^gpt-(\d+)(?:\.(\d+))?/iu.exec(id)
    return {
      variant: /mini|nano|codex/iu.test(id) ? 1 : 0,
      version:
        version ? Number(version[1]) * 1000 + Number(version[2] ?? 0) : 0,
    }
  }
  return candidates
    .filter((model) => /^gpt-/iu.test(model.id))
    .sort((left, right) => {
      const a = rank(left.id)
      const b = rank(right.id)
      return (
        a.variant - b.variant
        || b.version - a.version
        || left.id.localeCompare(right.id)
      )
    })[0]
}

export interface Credentials {
  get(id: string): string
  set(id: string, value: string): void | Promise<void>
  remove(id: string): void | Promise<void>
}

export const roleSchema = z.enum(['host', 'client'])
export type Role = z.infer<typeof roleSchema>

export const tunnelCheckMinutes = [0, 15, 30, 60] as const
export const tunnelHealthSettingsSchema = z
  .object({
    autoReconnect: z.boolean(),
    // 0 turns the scheduled backstop check off; events still trigger checks.
    checkMinutes: z.union([
      z.literal(0),
      z.literal(15),
      z.literal(30),
      z.literal(60),
    ]),
  })
  .strict()
export type TunnelHealthSettings = z.infer<typeof tunnelHealthSettingsSchema>
export const defaultTunnelHealthSettings: TunnelHealthSettings = {
  autoReconnect: true,
  checkMinutes: 0,
}

export const stateSchema = z
  .object({
    version: z.literal(1),
    tunnelId: z.string().regex(/^modelbridge-[a-f0-9]{32}$/u),
    role: roleSchema.optional(),
    // Name this machine reports to remote hosts; defaults to the hostname.
    clientName: z.string().trim().min(1).max(64).optional(),
    premiumLimits: premiumLimitsSchema.optional(),
    tunnelHealth: tunnelHealthSettingsSchema.optional(),
    modelPicker: modelPickerSchema.optional(),
    sources: z.array(sourceSchema),
  })
  .strict()
export type ApplicationState = z.infer<typeof stateSchema>
