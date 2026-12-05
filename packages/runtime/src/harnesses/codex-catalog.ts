import type { AvailableModel } from '../contracts'
import { codexInstructionsTemplate } from './codex-instructions'

export const codexCatalogMaxBytes = 1024 * 1024
export const CODEX_COMPACT_CONTEXT_WINDOW = 256_000
export const CODEX_CONTEXT_VARIANT_THRESHOLD = 512_000

const compactInstructions =
  'Help the user with software engineering tasks. Inspect relevant context before editing, preserve existing behavior, and verify your work. Follow the active sandbox and approval policy. Only use tools provided by the client.'

export function formatCodexContextVariant(contextWindow: number): {
  label: string
  suffix: string
} {
  if (contextWindow >= 1_000_000) {
    const millions = contextWindow / 1_000_000
    const rounded = Math.round(millions)
    const tag =
      Math.abs(millions - rounded) <= 0.05 ?
        `${rounded}`
      : `${Number(millions.toFixed(1))}`
    return { suffix: `-${tag}m`, label: `${tag}M` }
  }
  const thousands = Math.round(contextWindow / 1_000)
  return { suffix: `-${thousands}k`, label: `${thousands}k` }
}

export function codexFullContextSlug(
  slug: string,
  model: Pick<AvailableModel, 'contextWindow' | 'protocol'>,
): string | null {
  if (model.protocol !== 'responses') return null
  if (
    typeof model.contextWindow !== 'number'
    || model.contextWindow < CODEX_CONTEXT_VARIANT_THRESHOLD
  ) {
    return null
  }
  const { suffix } = formatCodexContextVariant(model.contextWindow)
  if (slug.toLowerCase().endsWith(suffix)) return null
  return `${slug}${suffix}`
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
  return model.reasoningEfforts?.includes('medium') ?
      'medium'
    : (model.reasoningEfforts?.[0] ?? 'none')
}

function codexModel(
  model: AvailableModel,
  priority: number,
  instructions: string,
  override?: {
    contextWindow: number
    displayName: string
    slug: string
  },
) {
  const reasoning = (model.reasoningEfforts ?? []).some(
    (effort) => effort !== 'none',
  )
  const contextWindow = override?.contextWindow ?? model.contextWindow ?? 10_000
  const maxOutputTokens =
    model.maxOutputTokens ?
      Math.min(model.maxOutputTokens, contextWindow)
    : undefined
  return {
    slug: override?.slug ?? model.id,
    display_name:
      override?.displayName ?? `${model.name} / ${model.sourceLabel}`,
    description: `ModelBridge source: ${model.sourceLabel}. No fallback provider.`,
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
  const eligible = models.filter((model) => model.protocol === 'responses')
  const existingSlugs = new Set(eligible.map((model) => model.id))
  const build = (instructions: string) => {
    const entries: Array<ReturnType<typeof codexModel>> = []
    for (const model of eligible) {
      const fullSlug = codexFullContextSlug(model.id, model)
      if (
        fullSlug
        && !existingSlugs.has(fullSlug)
        && typeof model.contextWindow === 'number'
      ) {
        const { label } = formatCodexContextVariant(model.contextWindow)
        entries.push(
          codexModel(model, entries.length, instructions, {
            slug: model.id,
            displayName: `${model.name} (256k) / ${model.sourceLabel}`,
            contextWindow: CODEX_COMPACT_CONTEXT_WINDOW,
          }),
        )
        entries.push(
          codexModel(model, entries.length, instructions, {
            slug: fullSlug,
            displayName: `${model.name} (${label}) / ${model.sourceLabel}`,
            contextWindow: model.contextWindow,
          }),
        )
      } else {
        entries.push(codexModel(model, entries.length, instructions))
      }
    }
    return { models: entries }
  }
  const native = build(codexInstructionsTemplate)
  return Buffer.byteLength(JSON.stringify(native)) <= codexCatalogMaxBytes ?
      native
    : build(compactInstructions)
}
