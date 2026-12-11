import { POOL_SOURCE_ID, type AvailableModel } from '../contracts'
import { codexInstructionsTemplate } from './codex-instructions'
import {
  COMPACT_CONTEXT_WINDOW,
  CONTEXT_VARIANT_THRESHOLD,
  expandContextVariants,
  formatContextVariant,
  fullContextVariantId,
} from './context-variants'

export const codexCatalogMaxBytes = 1024 * 1024
export const CODEX_COMPACT_CONTEXT_WINDOW = COMPACT_CONTEXT_WINDOW
export const CODEX_CONTEXT_VARIANT_THRESHOLD = CONTEXT_VARIANT_THRESHOLD

const compactInstructions =
  'Help the user with software engineering tasks. Inspect relevant context before editing, preserve existing behavior, and verify your work. Follow the active sandbox and approval policy. Only use tools provided by the client.'

export const formatCodexContextVariant = formatContextVariant

export function codexFullContextSlug(
  slug: string,
  model: Pick<AvailableModel, 'contextWindow' | 'protocol'>,
): string | null {
  if (model.protocol !== 'responses') return null
  return fullContextVariantId(slug, model)
}

export function resolveCodexCatalogModel(
  models: AvailableModel[],
  modelId: string,
): AvailableModel | undefined {
  const eligible = models.filter((model) => model.protocol === 'responses')
  const exact = eligible.find((model) => model.id === modelId)
  if (exact) return exact
  return eligible.find(
    (model) => codexFullContextSlug(model.id, model) === modelId,
  )
}

export function codexDefaultReasoning(model: AvailableModel) {
  if (
    model.defaultEffort
    && model.reasoningEfforts?.includes(model.defaultEffort)
  )
    return model.defaultEffort
  return model.reasoningEfforts?.includes('medium') ?
      'medium'
    : (model.reasoningEfforts?.[0] ?? 'none')
}

function codexModel(
  model: AvailableModel,
  priority: number,
  instructions: string,
) {
  const reasoning = (model.reasoningEfforts ?? []).some(
    (effort) => effort !== 'none',
  )
  const contextWindow = model.contextWindow ?? 10_000
  const maxOutputTokens =
    model.maxOutputTokens ?
      Math.min(model.maxOutputTokens, contextWindow)
    : undefined
  return {
    slug: model.id,
    display_name:
      model.pinned ? `${model.name} (${model.sourceLabel})` : model.name,
    description:
      model.sourceId === POOL_SOURCE_ID ?
        'ModelBridge host pool (priority order with automatic failover).'
      : `ModelBridge source: ${model.sourceLabel}. No fallback provider.`,
    model_messages: {
      instructions_template: instructions,
      instructions_variables: null,
    },
    input_modalities: model.inputModalities ?? ['text'],
    supports_image_detail_original: false,
    supports_reasoning_summary_parameter: reasoning,
    supports_reasoning_summaries: reasoning,
    default_reasoning_summary: reasoning ? 'auto' : 'none',
    reasoning_summary_format: 'experimental' as const,
    default_reasoning_level: codexDefaultReasoning(model),
    supported_reasoning_levels: (model.reasoningEfforts ?? []).map(
      (effort) => ({
        effort,
        description: `Reasoning effort advertised by ${model.sourceLabel}: ${effort}`,
      }),
    ),
    shell_type:
      model.supportsTools ? ('unified_exec' as const) : ('disabled' as const),
    apply_patch_tool_type: model.supportsTools ? 'freeform' : null,
    web_search_tool_type: 'text' as const,
    supports_search_tool: model.supportsTools === true,
    supports_parallel_tool_calls:
      model.supportsTools === true && model.supportsParallelToolCalls !== false,
    visibility: 'list' as const,
    supported_in_api: true,
    priority,
    support_verbosity: false,
    context_window: contextWindow,
    max_context_window: contextWindow,
    ...(maxOutputTokens && { max_output_tokens: maxOutputTokens }),
    effective_context_window_percent: 95,
    // Codex applies this limit to tool output, not to the model context.
    truncation_policy: { mode: 'tokens' as const, limit: 10_000 },
    experimental_supported_tools: [],
  }
}

// Prefer Codex-native instructions, but never drop models to fit the 1 MiB
// client limit; fall back to compact instructions for the whole catalog.
export function createCodexCatalog(models: AvailableModel[]) {
  const expanded = expandContextVariants(
    models.filter((model) => model.protocol === 'responses'),
  )
  const build = (instructions: string) => ({
    models: expanded.map((model, index) =>
      codexModel(model, index, instructions),
    ),
  })
  const native = build(codexInstructionsTemplate)
  return Buffer.byteLength(JSON.stringify(native)) <= codexCatalogMaxBytes ?
      native
    : build(compactInstructions)
}
