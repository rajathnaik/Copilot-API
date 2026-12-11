import {
  CONTEXT_VARIANT_THRESHOLD,
  fullContextVariantId,
} from '../harnesses/context-variants'
import {
  POOL_SOURCE_ID,
  ROUTER_SOURCE_ID,
  canonicalModelId,
  modelPickerEntrySchema,
  modelPickerSchema,
  type AppModelSettings,
  type AvailableModel,
  type ModelPickerEntry,
  type ModelPickerSettings,
  type ReasoningEffort,
} from '../contracts'

export interface PickerHost {
  sourceId: string
  sourceLabel: string
  modelId: string
}

// One row per canonical model in the picker UI and CLI.
export interface PickerCandidate {
  canonicalId: string
  name: string
  // The model ID apps receive for this row.
  routeId: string
  sourceLabel: string
  visible: boolean
  // Copilot's own picker flag; models without one default to visible.
  defaultVisible: boolean
  isNew: boolean
  extendedContext: boolean
  supportsExtendedContext: boolean
  contextWindow?: number
  reasoningEfforts: ReasoningEffort[]
  effort?: ReasoningEffort
  pinnedSourceId?: string
  hosts: PickerHost[]
}

interface Group {
  pool?: AvailableModel
  direct: AvailableModel[]
}

export function pickerCanonicalId(model: AvailableModel): string {
  const prefix = `${model.sourceId}/`
  return model.sourceId === POOL_SOURCE_ID ?
      model.id.slice(POOL_SOURCE_ID.length + 1)
    : canonicalModelId(
        model.id.startsWith(prefix) ? model.id.slice(prefix.length) : model.id,
      )
}

function groupModels(models: AvailableModel[]) {
  const groups = new Map<string, Group>()
  for (const model of models) {
    const id = pickerCanonicalId(model)
    const group = groups.get(id) ?? { direct: [] }
    if (model.sourceId === POOL_SOURCE_ID) group.pool = model
    else group.direct.push(model)
    groups.set(id, group)
  }
  return groups
}

function defaultVisible(group: Group): boolean {
  const flags = [group.pool, ...group.direct].flatMap((model) =>
    model?.pickerEnabled === undefined ? [] : [model.pickerEnabled],
  )
  return flags.length === 0 || flags.some(Boolean)
}

// The pool entry fails over across hosts in priority order; a pin selects one
// host's entry while that host still serves the model.
function route(
  group: Group,
  entry: ModelPickerEntry | undefined,
): AvailableModel | undefined {
  if (entry?.pinnedSourceId) {
    const pinned = group.direct.find(
      (model) => model.sourceId === entry.pinnedSourceId,
    )
    if (pinned) return { ...pinned, pinned: true }
  }
  return group.pool ?? group.direct[0]
}

function decorate(
  model: AvailableModel,
  entry: ModelPickerEntry | undefined,
): AvailableModel {
  const effort = entry?.effort
  return {
    ...model,
    contextVariants: entry?.extendedContext === true,
    ...(effort
      && model.reasoningEfforts?.includes(effort) && { defaultEffort: effort }),
  }
}

// One entry per canonical model, filtered by the picker. If the selection
// would leave apps with no models, every model is listed instead.
export function curatedModels(
  models: AvailableModel[],
  settings: ModelPickerSettings,
): AvailableModel[] {
  const selected: AvailableModel[] = []
  const fallback: AvailableModel[] = []
  for (const [id, group] of groupModels(models)) {
    const entry = settings.models[id]
    const model = route(group, entry)
    if (!model) continue
    const decorated = decorate(model, entry)
    fallback.push(decorated)
    if (entry?.visible ?? defaultVisible(group)) selected.push(decorated)
  }
  return selected.length ? selected : fallback
}

export function pickerCandidates(
  models: AvailableModel[],
  settings: ModelPickerSettings,
): PickerCandidate[] {
  const seen = settings.seen ? new Set(settings.seen) : null
  const result: PickerCandidate[] = []
  for (const [id, group] of groupModels(models)) {
    const entry = settings.models[id]
    const model = route(group, entry)
    if (!model) continue
    const fallbackVisible = defaultVisible(group)
    result.push({
      canonicalId: id,
      name: model.name,
      routeId: model.id,
      sourceLabel: model.sourceLabel,
      visible: entry?.visible ?? fallbackVisible,
      defaultVisible: fallbackVisible,
      isNew: !!seen && !seen.has(id),
      extendedContext: entry?.extendedContext === true,
      supportsExtendedContext:
        (model.contextWindow ?? 0) >= CONTEXT_VARIANT_THRESHOLD,
      ...(model.contextWindow !== undefined && {
        contextWindow: model.contextWindow,
      }),
      reasoningEfforts: model.reasoningEfforts ?? [],
      ...(entry?.effort && { effort: entry.effort }),
      ...(entry?.pinnedSourceId && { pinnedSourceId: entry.pinnedSourceId }),
      hosts: group.direct.map((item) => ({
        sourceId: item.sourceId,
        sourceLabel: item.sourceLabel,
        modelId: item.id,
      })),
    })
  }
  return result
}

export type PickerChange = Partial<{
  [Key in keyof ModelPickerEntry]: ModelPickerEntry[Key] | null
}>
export type AppModelChange = Partial<{
  [Key in keyof AppModelSettings]: AppModelSettings[Key] | null
}>

// Applies per-model changes (null clears a field, a null change resets the
// model to defaults) and marks every current model as seen.
export function updatePicker(
  settings: ModelPickerSettings,
  models: AvailableModel[],
  changes: Record<string, PickerChange | null>,
  options: {
    reset?: boolean
    apps?: Record<string, AppModelChange | null>
  } = {},
): ModelPickerSettings {
  const next: ModelPickerSettings['models'] =
    options.reset ? {} : structuredClone(settings.models)
  for (const [id, change] of Object.entries(changes)) {
    if (change === null) {
      delete next[id]
      continue
    }
    const merged: Record<string, unknown> = { ...next[id] }
    for (const [key, value] of Object.entries(change)) {
      if (value === null || value === undefined) delete merged[key]
      else merged[key] = value
    }
    const entry = modelPickerEntrySchema.parse(merged)
    if (Object.keys(entry).length) next[id] = entry
    else delete next[id]
  }
  const seen = new Set(settings.seen ?? [])
  for (const model of models) seen.add(pickerCanonicalId(model))
  // A reset returns models to Copilot's defaults but keeps per-app choices.
  const apps: Record<string, AppModelSettings> = { ...settings.apps }
  for (const [app, change] of Object.entries(options.apps ?? {})) {
    const merged: AppModelSettings = { ...(change && apps[app]) }
    if (change?.models !== undefined) merged.models = change.models ?? undefined
    if (change?.contextLimit !== undefined)
      merged.contextLimit = change.contextLimit ?? undefined
    if (merged.models || merged.contextLimit)
      apps[app] = Object.fromEntries(
        Object.entries(merged).filter(([, value]) => value !== undefined),
      )
    else delete apps[app]
  }
  return modelPickerSchema.parse({
    models: next,
    seen: [...seen].sort(),
    ...(Object.keys(apps).length > 0 && { apps }),
  })
}

// The ID a per-app selection stores: router presets by ID, everything else
// by canonical model so a host change keeps the selection.
export function appModelKey(model: AvailableModel): string {
  return model.sourceId === ROUTER_SOURCE_ID ?
      model.id
    : pickerCanonicalId(model)
}

// Narrows the app models for one app. An empty result falls back to every
// model so an app is never left with nothing to select.
export function modelsForApp(
  models: AvailableModel[],
  settings: ModelPickerSettings,
  app: string | undefined,
): AvailableModel[] {
  const entry = app ? settings.apps?.[app] : undefined
  if (!entry) return models
  const allowed = entry.models && new Set(entry.models)
  const picked =
    allowed ? models.filter((model) => allowed.has(appModelKey(model))) : models
  const listed = picked.length ? picked : models
  const limit = entry.contextLimit
  if (!limit) return listed
  return listed.map((model) =>
    model.contextWindow === undefined || model.contextWindow <= limit ?
      model
    : {
        ...model,
        contextWindow: limit,
        contextVariants: false,
        ...(model.maxOutputTokens !== undefined && {
          maxOutputTokens: Math.min(model.maxOutputTokens, limit),
        }),
      },
  )
}

// Maps a previously written model ID (host-qualified, pooled or full-context)
// to the curated entry serving the same canonical model.
export function equivalentPickerModel(
  curated: AvailableModel[],
  id: string,
): string | null {
  if (curated.some((model) => model.id === id)) return id
  for (const model of curated) {
    const full = fullContextVariantId(model.id, model)
    if (full === id && model.contextVariants) return id
  }
  const target =
    id.startsWith(`${POOL_SOURCE_ID}/`) ?
      id.slice(POOL_SOURCE_ID.length + 1)
    : canonicalModelId(id)
  for (const model of curated) {
    const canonical = pickerCanonicalId(model)
    if (canonical === target) return model.id
    const full = fullContextVariantId(canonical, model)
    if (full === target)
      return model.contextVariants ?
          (fullContextVariantId(model.id, model) ?? model.id)
        : model.id
  }
  return null
}
