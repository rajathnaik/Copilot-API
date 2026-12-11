import type { AvailableModel } from '../contracts'

export const COMPACT_CONTEXT_WINDOW = 256_000
export const CONTEXT_VARIANT_THRESHOLD = 512_000
export const CLAUDE_1M_CONTEXT_SUFFIX = '[1m]'
export const CLAUDE_1M_CONTEXT_THRESHOLD = 1_000_000

export function formatContextVariant(contextWindow: number): {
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

export function fullContextVariantId(
  id: string,
  model: Pick<AvailableModel, 'contextWindow'>,
): string | null {
  if (
    typeof model.contextWindow !== 'number'
    || model.contextWindow < CONTEXT_VARIANT_THRESHOLD
  ) {
    return null
  }
  const { suffix } = formatContextVariant(model.contextWindow)
  if (id.toLowerCase().endsWith(suffix)) return null
  return `${id}${suffix}`
}

export function expandContextVariants(
  models: AvailableModel[],
): AvailableModel[] {
  const existingIds = new Set(models.map((model) => model.id))
  const expanded: AvailableModel[] = []
  for (const model of models) {
    const fullId = fullContextVariantId(model.id, model)
    if (
      fullId
      && model.contextVariants === false
      && typeof model.contextWindow === 'number'
    ) {
      // Extended context is opt-in in the model picker; until then I only list
      // the compact entry under the plain model name.
      expanded.push(compactVariant(model, model.name))
    } else if (
      fullId
      && !existingIds.has(fullId)
      && typeof model.contextWindow === 'number'
    ) {
      const { label } = formatContextVariant(model.contextWindow)
      expanded.push(compactVariant(model, `${model.name} (256k)`))
      expanded.push({
        ...model,
        id: fullId,
        name: `${model.name} (${label})`,
        contextWindow: model.contextWindow,
      })
    } else {
      expanded.push(model)
    }
  }
  return expanded
}

function compactVariant(model: AvailableModel, name: string): AvailableModel {
  return {
    ...model,
    name,
    contextWindow: COMPACT_CONTEXT_WINDOW,
    ...(model.maxOutputTokens !== undefined && {
      maxOutputTokens: Math.min(model.maxOutputTokens, COMPACT_CONTEXT_WINDOW),
    }),
  }
}

export function resolveContextVariant(
  models: AvailableModel[],
  modelId: string,
): AvailableModel | undefined {
  return expandContextVariants(models).find((model) => model.id === modelId)
}
