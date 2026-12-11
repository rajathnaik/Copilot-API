import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { CopilotProvider } from '../providers/copilot'
import {
  CLAUDE_1M_CONTEXT_SUFFIX,
  CLAUDE_1M_CONTEXT_THRESHOLD,
  fullContextVariantId,
} from '../harnesses/context-variants'
import {
  POOL_SOURCE_ID,
  POOL_SOURCE_LABEL,
  canonicalModelId,
  isSourceEnabled,
  sourceEnabledInputSchema,
  sourceInputSchema,
  sourceReorderInputSchema,
  sourceSchema,
  sourceUpdateSchema,
  protocolSchema,
  modelCapabilities,
  modelCapabilitiesSchema,
  servedProtocols,
  sharingInputSchema,
  webSearchCandidates,
  defaultModelPicker,
  modelPickerSchema,
  type AvailableModel,
  type Credentials,
  type Model,
  type ModelPickerSettings,
  type Protocol,
  type Source,
  type SourceInput,
  type SourceUpdate,
} from '../contracts'
import { classifyNetworkFailure } from './network-failure'
import { routerModels } from '../routing/router-presets'
import {
  curatedModels,
  modelsForApp,
  pickerCandidates,
  type PickerCandidate,
} from './model-picker'

export type SourceFetch = (url: string, init?: RequestInit) => Promise<Response>

export const refreshHeader = 'x-modelbridge-refresh'

export function normalizeBaseUrl(value: string, kind: Source['kind']): string {
  const url = new URL(value)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
    throw new Error('Sources require HTTPS; HTTP is allowed only on loopback.')
  if (url.username || url.password || url.search || url.hash)
    throw new Error(
      'Source URLs must not contain credentials, queries, or fragments.',
    )
  url.pathname = url.pathname.replace(/\/+$/u, '')
  if (kind === 'remote') {
    if (url.pathname !== '/' && url.pathname !== '/v1')
      throw new Error(
        'Enter a remote ModelBridge root URL, optionally ending in /v1.',
      )
    url.pathname = '/v1'
  }
  return url.toString().replace(/\/+$/u, '')
}

export function sourceHeaders(
  source: Pick<Source, 'kind'>,
  protocol: SourceInput['protocol'],
  key: string,
): Headers {
  const headers = new Headers({
    Accept: 'application/json',
    'Content-Type': 'application/json',
  })
  if (source.kind === 'api' && protocol === 'messages') {
    headers.set('x-api-key', key)
    headers.set('anthropic-version', '2023-06-01')
  } else headers.set('Authorization', `Bearer ${key}`)
  return headers
}

const discoverySchema = z.object({
  data: z
    .array(
      z.object({
        id: z.string().trim().min(1).max(512),
        name: z.string().optional(),
        modelbridge: z
          .object({
            protocol: protocolSchema,
            protocols: z.array(protocolSchema).min(1).max(3).optional(),
            premiumMultiplier: z.number().nonnegative().max(1000).optional(),
            pickerEnabled: z.boolean().optional(),
            ...modelCapabilitiesSchema.shape,
          })
          .optional(),
      }),
    )
    .min(1),
})

export async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const decoder = new TextDecoder()
  let size = 0
  let text = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return text + decoder.decode()
      size += value.byteLength
      if (size > maxBytes)
        throw new Error(`Source response exceeds the ${maxBytes}-byte limit.`)
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    await reader.cancel()
    reader.releaseLock()
  }
}

const leadingUuidPrefix =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\//iu

export class SourceService {
  private sources: Source[]
  private changeSeq = 0
  private readonly sourceVersions = new Map<string, number>()
  private readonly lastRefreshedAt = new Map<string, number>()
  private readonly refreshing = new Map<string, Promise<void>>()
  private picker: ModelPickerSettings = defaultModelPicker
  private persistPicker?: (settings: ModelPickerSettings) => void
  readonly copilot: CopilotProvider

  private markChanged(ids: string[]) {
    const next = ++this.changeSeq
    for (const id of ids) this.sourceVersions.set(id, next)
  }

  sourceVersion(id: string): number {
    return this.sourceVersions.get(id) ?? 0
  }

  constructor(
    initial: Source[],
    readonly credentials: Credentials,
    private readonly persist: (sources: Source[]) => void,
    readonly fetcher: SourceFetch = fetch,
    copilot?: CopilotProvider,
  ) {
    this.copilot = copilot ?? new CopilotProvider(credentials, fetcher)
    this.sources = z.array(sourceSchema).parse(initial)
    if (
      new Set(this.sources.map((source) => source.id)).size
      !== this.sources.length
    )
      throw new Error('Saved source identities must be unique.')
    for (const source of this.sources) {
      if (normalizeBaseUrl(source.baseUrl, source.kind) !== source.baseUrl)
        throw new Error(
          'Saved source URLs must be normalized and valid for their source type.',
        )
      if (
        new Set(source.models.map((model) => model.id)).size
        !== source.models.length
      )
        throw new Error(
          'Saved model identities must be unique within each source.',
        )
    }
  }

  list(): Source[] {
    return structuredClone(this.sources)
  }

  setShared(
    id: string,
    shared: boolean,
    sharedModelIds?: string[] | null,
  ): void {
    const existing = this.sources.find((source) => source.id === id)
    if (!existing) throw new Error('The selected source does not exist.')
    const selection =
      sharingInputSchema.shape.sharedModelIds.parse(sharedModelIds)
    if (
      selection?.some((id) => !existing.models.some((model) => model.id === id))
    )
      throw new Error(
        'Only currently available models from this source may be selected for sharing.',
      )
    const next = this.sources.map((source) =>
      source.id === id ?
        {
          ...source,
          shared,
          ...(selection === undefined ?
            {}
          : { sharedModelIds: selection ?? undefined }),
        }
      : source,
    )
    this.persist(next)
    this.sources = next
  }

  setWebSearchModel(id: string, modelId: string | null): void {
    const existing = this.sources.find((source) => source.id === id)
    if (!existing) throw new Error('The selected source does not exist.')
    if (existing.kind !== 'copilot')
      throw new Error('Only Copilot sources run proxied web searches.')
    if (
      modelId !== null
      && !webSearchCandidates(existing).some((model) => model.id === modelId)
    )
      throw new Error(
        'Choose a Responses model with tool support from this source for web search.',
      )
    const next = this.sources.map((source) => {
      if (source.id !== id) return source
      const updated = { ...source }
      if (modelId === null) delete updated.webSearchModelId
      else updated.webSearchModelId = modelId
      return updated
    })
    this.persist(next)
    this.sources = next
  }

  setEnabled(id: string, enabled: boolean): void {
    const parsed = sourceEnabledInputSchema.parse({ sourceId: id, enabled })
    const existing = this.sources.find(
      (source) => source.id === parsed.sourceId,
    )
    if (!existing) throw new Error('The selected source does not exist.')
    const next = this.sources.map((source) =>
      source.id === parsed.sourceId ?
        { ...source, enabled: parsed.enabled }
      : source,
    )
    this.persist(next)
    this.sources = next
    this.markChanged([parsed.sourceId])
  }

  // Reorders sources according to `orderedIds`. When `orderedIds` is a subset
  // (e.g. only remote/API hosts from the Hosts tab), those sources are placed
  // into the slots they previously occupied without disturbing other kinds.
  reorder(orderedIds: string[]): void {
    const { orderedIds: ids } = sourceReorderInputSchema.parse({ orderedIds })
    const byId = new Map(this.sources.map((source) => [source.id, source]))
    for (const id of ids) {
      if (!byId.has(id))
        throw new Error('Cannot reorder: one or more sources do not exist.')
    }
    const idSet = new Set(ids)
    let cursor = 0
    const next = this.sources.map((source) =>
      idSet.has(source.id) ? byId.get(ids[cursor++])! : source,
    )
    this.persist(next)
    this.sources = next
    this.markChanged(ids)
  }

  private availableModels(source: Source, sharedOnly: boolean) {
    if (!isSourceEnabled(source)) return []
    if (!sharedOnly) return source.models
    if (!source.shared) return []
    return source.models.filter(
      (model) =>
        source.sharedModelIds === undefined
        || source.sharedModelIds.includes(model.id),
    )
  }

  private pooledModels(): AvailableModel[] {
    if (this.sources.length < 2) return []
    const configuredCounts = new Map<string, number>()
    for (const source of this.sources) {
      const seen = new Set<string>()
      for (const model of source.models) {
        const canonical = canonicalModelId(model.id)
        if (!seen.has(canonical)) {
          seen.add(canonical)
          configuredCounts.set(
            canonical,
            (configuredCounts.get(canonical) ?? 0) + 1,
          )
        }
      }
    }
    const groups = new Map<
      string,
      {
        primary: { source: Source; model: Model }
        protocols: Set<Protocol>
        sourceIds: string[]
        pickerEnabled?: boolean
      }
    >()
    for (const source of this.sources) {
      if (!isSourceEnabled(source)) continue
      for (const model of source.models) {
        const canonical = canonicalModelId(model.id)
        if ((configuredCounts.get(canonical) ?? 0) < 2) continue
        const served = servedProtocols(source, model)
        const existing = groups.get(canonical)
        if (!existing) {
          groups.set(canonical, {
            primary: { source, model },
            protocols: new Set(served),
            sourceIds: [source.id],
            pickerEnabled: model.pickerEnabled,
          })
        } else {
          for (const proto of served) existing.protocols.add(proto)
          if (!existing.sourceIds.includes(source.id)) {
            existing.sourceIds.push(source.id)
          }
          if (model.pickerEnabled !== undefined)
            existing.pickerEnabled =
              existing.pickerEnabled === true || model.pickerEnabled
        }
      }
    }
    const result: AvailableModel[] = []
    for (const [canonical, group] of groups) {
      const { model } = group.primary
      result.push({
        id: `${POOL_SOURCE_ID}/${canonical}`,
        name: model.name,
        sourceId: POOL_SOURCE_ID,
        sourceLabel: POOL_SOURCE_LABEL,
        protocol: model.protocol,
        protocols: [...group.protocols],
        ...modelCapabilities(model),
        ...(model.premiumMultiplier !== undefined && {
          premiumMultiplier: model.premiumMultiplier,
        }),
        poolSourceIds: group.sourceIds,
        ...(group.pickerEnabled !== undefined && {
          pickerEnabled: group.pickerEnabled,
        }),
      })
    }
    return result
  }

  models(sharedOnly = false): AvailableModel[] {
    const direct = this.sources.flatMap((source) =>
      this.availableModels(source, sharedOnly).map((model) => ({
        id: `${source.id}/${model.id}`,
        name: model.name,
        sourceId: source.id,
        sourceLabel: source.label,
        protocol: model.protocol,
        protocols: servedProtocols(source, model),
        ...modelCapabilities(model),
        ...(model.premiumMultiplier !== undefined && {
          premiumMultiplier: model.premiumMultiplier,
        }),
        ...(model.pickerEnabled !== undefined && {
          pickerEnabled: model.pickerEnabled,
        }),
      })),
    )
    if (!sharedOnly && this.sources.length >= 2) {
      return [...this.pooledModels(), ...direct]
    }
    return direct
  }

  // Client-side model picker. Apps and the local /v1/models list only these
  // curated models; every model stays routable by its exact ID.
  usePicker(
    initial: ModelPickerSettings | undefined,
    persist: (settings: ModelPickerSettings) => void,
  ): void {
    this.picker = modelPickerSchema.parse(initial ?? defaultModelPicker)
    this.persistPicker = persist
  }

  pickerSettings(): ModelPickerSettings {
    return structuredClone(this.picker)
  }

  setPicker(settings: ModelPickerSettings): void {
    const next = modelPickerSchema.parse(settings)
    this.persistPicker?.(next)
    this.picker = next
  }

  pickerModels(): AvailableModel[] {
    return curatedModels(this.models(), this.picker)
  }

  // Models offered to app integrations: the picker plus the router presets
  // that the picker's models can serve, narrowed by the app's own selection.
  appModels(app?: string): AvailableModel[] {
    const curated = this.pickerModels()
    return modelsForApp(
      [...curated, ...routerModels(curated)],
      this.picker,
      app,
    )
  }

  pickerCandidates(): PickerCandidate[] {
    return pickerCandidates(this.models(), this.picker)
  }

  resolve(id: string, sharedOnly = false) {
    return this.resolveRoutes(id, sharedOnly)[0] ?? null
  }

  resolveRoutes(
    id: string,
    sharedOnly = false,
  ): Array<{ source: Source; model: Model }> {
    if (!sharedOnly && id.startsWith(`${POOL_SOURCE_ID}/`)) {
      return this.resolvePoolRoutes(id.slice(POOL_SOURCE_ID.length + 1))
    }
    const exact = this.findExact(id, sharedOnly)
    if (exact) return [exact]
    const variant = this.findVariant(id, sharedOnly)
    if (variant) return [variant]
    // Claude Code appends [1m] for 1M-context custom routes; accept it even if
    // a client forwards the suffix directly, but only for models advertising >=1M.
    if (id.endsWith(CLAUDE_1M_CONTEXT_SUFFIX)) {
      const stripped = id.slice(0, -CLAUDE_1M_CONTEXT_SUFFIX.length)
      const match =
        this.findExact(stripped, sharedOnly)
        ?? this.findVariant(stripped, sharedOnly)
      if (
        match
        && (match.model.contextWindow ?? 0) >= CLAUDE_1M_CONTEXT_THRESHOLD
      )
        return [match]
    }
    // When a host is disabled or removed in a multi-host setup, apps whose
    // saved config still references that host's UUID fall back to active
    // enabled hosts serving the same canonical model in priority order.
    if (!sharedOnly && leadingUuidPrefix.test(id)) {
      const prefix = id.slice(0, id.indexOf('/'))
      const existing = this.sources.find((source) => source.id === prefix)
      if (!existing || !isSourceEnabled(existing)) {
        const fallback = this.resolvePoolRoutes(
          canonicalModelId(id.slice(prefix.length + 1)),
        )
        if (fallback.length) return fallback
      }
    }
    return []
  }

  private resolvePoolRoutes(
    targetId: string,
  ): Array<{ source: Source; model: Model }> {
    const routes: Array<{ source: Source; model: Model }> = []
    const claude1m = targetId.endsWith(CLAUDE_1M_CONTEXT_SUFFIX)
    const stripped =
      claude1m ? targetId.slice(0, -CLAUDE_1M_CONTEXT_SUFFIX.length) : targetId
    for (const source of this.sources) {
      if (!isSourceEnabled(source)) continue
      const match =
        source.models.find(
          (candidate) => canonicalModelId(candidate.id) === targetId,
        )
        ?? source.models.find(
          (candidate) =>
            fullContextVariantId(canonicalModelId(candidate.id), candidate)
            === targetId,
        )
        ?? (claude1m ?
          source.models.find(
            (candidate) =>
              (candidate.contextWindow ?? 0) >= CLAUDE_1M_CONTEXT_THRESHOLD
              && (canonicalModelId(candidate.id) === stripped
                || fullContextVariantId(
                  canonicalModelId(candidate.id),
                  candidate,
                ) === stripped),
          )
        : undefined)
      if (match) routes.push({ source, model: match })
    }
    return routes
  }

  private findExact(id: string, sharedOnly: boolean) {
    for (const source of this.sources) {
      const model = this.availableModels(source, sharedOnly).find(
        (candidate) => `${source.id}/${candidate.id}` === id,
      )
      if (model) return { source, model }
    }
    return null
  }

  private findVariant(id: string, sharedOnly: boolean) {
    for (const source of this.sources) {
      const model = this.availableModels(source, sharedOnly).find(
        (candidate) =>
          fullContextVariantId(`${source.id}/${candidate.id}`, candidate)
          === id,
      )
      if (model) return { source, model }
    }
    return null
  }

  async add(value: SourceInput): Promise<Source> {
    const input = sourceInputSchema.parse(value)
    const baseUrl = normalizeBaseUrl(input.baseUrl, input.kind)
    const models = await this.discover(
      input.kind,
      baseUrl,
      input.protocol,
      input.apiKey,
    )
    // Adding a host URL that is already connected reconnects that source in
    // place, so a new key never leaves a duplicate host behind.
    const existing =
      input.kind === 'remote' ?
        this.sources.find(
          (source) => source.kind === 'remote' && source.baseUrl === baseUrl,
        )
      : undefined
    if (existing) {
      const updated = await this.replace({ ...existing, models }, input.apiKey)
      this.lastRefreshedAt.set(updated.id, Date.now())
      this.markChanged([updated.id])
      return updated
    }
    const source: Source = {
      id: randomUUID(),
      label: input.label,
      kind: input.kind,
      baseUrl,
      shared: input.shared,
      models,
    }
    await this.credentials.set(source.id, input.apiKey)
    const next = [...this.sources, source]
    try {
      this.persist(next)
    } catch (error) {
      await this.credentials.remove(source.id)
      throw error
    }
    this.sources = next
    this.lastRefreshedAt.set(source.id, Date.now())
    this.markChanged([source.id])
    return structuredClone(source)
  }

  async update(value: SourceUpdate): Promise<Source> {
    const input = sourceUpdateSchema.parse(value)
    const existing = this.sources.find((source) => source.id === input.sourceId)
    if (!existing) throw new Error('The selected source does not exist.')
    if (existing.kind === 'copilot') {
      if (
        input.apiKey !== undefined
        || (input.baseUrl !== undefined && input.baseUrl !== existing.baseUrl)
      )
        throw new Error(
          'Copilot sources can only be renamed. Sign in again to renew their access.',
        )
      return this.replace({ ...existing, label: input.label })
    }
    const baseUrl = normalizeBaseUrl(
      input.baseUrl ?? existing.baseUrl,
      existing.kind,
    )
    if (
      existing.kind === 'remote'
      && this.sources.some(
        (source) =>
          source.id !== existing.id
          && source.kind === 'remote'
          && source.baseUrl === baseUrl,
      )
    )
      throw new Error(
        'Another connected host already uses this URL. Remove one of them instead.',
      )
    if (baseUrl === existing.baseUrl && input.apiKey === undefined)
      return this.replace({ ...existing, label: input.label })
    const models = await this.discover(
      existing.kind,
      baseUrl,
      existing.models[0].protocol,
      input.apiKey ?? this.credentials.get(existing.id),
    )
    const updated = await this.replace(
      { ...existing, label: input.label, baseUrl, models },
      input.apiKey,
    )
    this.lastRefreshedAt.set(updated.id, Date.now())
    this.markChanged([updated.id])
    return updated
  }

  async remove(id: string): Promise<void> {
    const next = this.sources.filter((source) => source.id !== id)
    if (next.length === this.sources.length)
      throw new Error('The selected source does not exist.')
    this.persist(next)
    this.sources = next
    this.lastRefreshedAt.delete(id)
    this.refreshing.delete(id)
    this.copilot.forget(id)
    await this.credentials.remove(id)
  }

  // Saves a changed source, and its new key when given, restoring the old key
  // if the source list cannot be saved.
  private async replace(updated: Source, key?: string): Promise<Source> {
    const source = sourceSchema.parse(updated)
    let previous: string | undefined
    if (key !== undefined) {
      try {
        previous = this.credentials.get(source.id)
      } catch {
        previous = undefined
      }
      await this.credentials.set(source.id, key)
    }
    const next = this.sources.map((item) =>
      item.id === source.id ? source : item,
    )
    try {
      this.persist(next)
    } catch (error) {
      if (key !== undefined) {
        if (previous === undefined) await this.credentials.remove(source.id)
        else await this.credentials.set(source.id, previous)
      }
      throw error
    }
    this.sources = next
    return structuredClone(source)
  }

  private async discover(
    kind: SourceInput['kind'],
    baseUrl: string,
    protocol: SourceInput['protocol'],
    apiKey: string,
    options?: { refresh?: boolean },
  ): Promise<Source['models']> {
    const headers = sourceHeaders({ kind }, protocol, apiKey)
    if (kind === 'remote' && options?.refresh) headers.set(refreshHeader, '1')
    let response: Response
    try {
      response = await this.fetcher(`${baseUrl}/models`, {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      })
    } catch (error) {
      const failure = classifyNetworkFailure(error)
      throw new Error(
        failure.kind === 'timeout' ?
          'Source discovery failed: the endpoint did not respond within 30 seconds. If it is a ModelBridge host, its tunnel may have lost its connection; on the host, open Host setup and use Check tunnel now.'
        : failure.kind === 'redirect' ?
          'Source discovery failed: the endpoint answered with a redirect. Dev Tunnels redirects to a sign-in page when a tunnel does not allow anonymous access; check the URL and the host’s tunnel access.'
        : `Source discovery failed: ${failure.reason}. Check the endpoint, network, and tunnel access.`,
        { cause: error },
      )
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(
        `Source discovery returned HTTP ${response.status}. Check its credentials and availability.`,
      )
    }
    const catalogText = await readBoundedText(response, 4 * 1024 * 1024)
    let catalog: z.infer<typeof discoverySchema>
    try {
      catalog = discoverySchema.parse(JSON.parse(catalogText))
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof z.ZodError)
        throw new Error(
          'Source discovery returned an invalid JSON model catalog.',
          { cause: error },
        )
      throw error
    }
    if (
      new Set(catalog.data.map((model) => model.id)).size
      !== catalog.data.length
    )
      throw new Error('Source discovery returned duplicate model identities.')
    return catalog.data.map((model) => {
      if (kind === 'remote' && !model.modelbridge)
        throw new Error(
          'The remote endpoint does not advertise ModelBridge capabilities.',
        )
      return {
        id: model.id,
        name: model.name || model.id,
        protocol: model.modelbridge?.protocol ?? protocol,
        ...(model.modelbridge && modelCapabilities(model.modelbridge)),
        // A ModelBridge host lists every protocol it serves for the model, so
        // the client forwards those requests instead of translating them.
        ...(kind === 'remote'
          && model.modelbridge?.protocols && {
            nativeProtocols: [...new Set(model.modelbridge.protocols)],
          }),
        ...(kind === 'remote'
          && model.modelbridge?.premiumMultiplier !== undefined && {
            premiumMultiplier: model.modelbridge.premiumMultiplier,
          }),
        ...(kind === 'remote'
          && model.modelbridge?.pickerEnabled !== undefined && {
            pickerEnabled: model.modelbridge.pickerEnabled,
          }),
      }
    })
  }

  async addCopilot(
    githubToken: string,
    label: string,
    shared: boolean,
    signal?: AbortSignal,
  ): Promise<Source> {
    const [catalog, account] = await Promise.all([
      this.copilot.discover(githubToken, signal),
      this.copilot.account(githubToken, signal),
    ])
    signal?.throwIfAborted()
    const existing =
      account ?
        this.sources.find(
          (source) => source.kind === 'copilot' && source.account === account,
        )
      : undefined
    if (existing) {
      // Signing in again with the same GitHub account renews the existing
      // source, keeping its sharing choices instead of adding a duplicate.
      const updated = sourceSchema.parse({ ...existing, ...catalog })
      const previous = this.credentials.get(existing.id)
      await this.credentials.set(existing.id, githubToken)
      const next = this.sources.map((source) =>
        source.id === existing.id ? updated : source,
      )
      try {
        this.persist(next)
      } catch (error) {
        await this.credentials.set(existing.id, previous)
        throw error
      }
      this.sources = next
      this.lastRefreshedAt.set(existing.id, Date.now())
      this.copilot.forget(existing.id)
      return structuredClone(updated)
    }
    const source = sourceSchema.parse({
      id: randomUUID(),
      kind: 'copilot',
      label,
      shared,
      ...(account && { account }),
      ...catalog,
    })
    await this.credentials.set(source.id, githubToken)
    try {
      this.persist([...this.sources, source])
    } catch (error) {
      await this.credentials.remove(source.id)
      throw error
    }
    this.sources.push(source)
    this.lastRefreshedAt.set(source.id, Date.now())
    return structuredClone(source)
  }

  // Labels saved Copilot sources with their GitHub account and folds sources
  // for the same account into one, keeping the shared (or oldest) source and
  // its sharing choices. Sources whose account cannot be read are left alone.
  async mergeCopilotAccounts(): Promise<number> {
    const accounts = new Map<string, string>()
    for (const source of this.sources) {
      if (source.kind !== 'copilot') continue
      let account: string | null | undefined = source.account
      if (!account) {
        let token: string
        try {
          token = this.credentials.get(source.id)
        } catch {
          continue
        }
        account = await this.copilot.account(token)
      }
      if (account) accounts.set(source.id, account)
    }
    const keepers = new Map<string, Source>()
    for (const source of this.sources) {
      const account = accounts.get(source.id)
      if (!account) continue
      const keeper = keepers.get(account)
      if (!keeper || (source.shared && !keeper.shared))
        keepers.set(account, source)
    }
    const removed = this.sources.filter((source) => {
      const account = accounts.get(source.id)
      return account !== undefined && keepers.get(account)?.id !== source.id
    })
    const next = this.sources
      .filter((source) => !removed.includes(source))
      .map((source) => {
        const account = accounts.get(source.id)
        return account && source.account !== account ?
            { ...source, account }
          : source
      })
    if (
      !removed.length
      && next.every((source, index) => source === this.sources[index])
    )
      return 0
    this.persist(next)
    this.sources = next
    for (const source of removed) {
      this.copilot.forget(source.id)
      await this.credentials.remove(source.id)
    }
    return removed.length
  }

  async refresh(id: string): Promise<void> {
    const active = this.refreshing.get(id)
    if (active) return active
    const existing = this.sources.find((source) => source.id === id)
    if (!existing) throw new Error('The selected source does not exist.')
    const task = (async () => {
      let replacement: Source
      if (existing.kind === 'copilot') {
        replacement = sourceSchema.parse({
          ...existing,
          ...(await this.copilot.refresh(id)),
        })
      } else {
        replacement = {
          ...existing,
          models: await this.discover(
            existing.kind,
            existing.baseUrl,
            existing.models[0].protocol,
            this.credentials.get(id),
            { refresh: existing.kind === 'remote' },
          ),
        }
      }
      if (!this.sources.some((source) => source.id === id)) return
      const next = this.sources.map((source) =>
        source.id === id ?
          {
            ...source,
            models: replacement.models,
            baseUrl: replacement.baseUrl,
          }
        : source,
      )
      this.persist(next)
      this.sources = next
      this.lastRefreshedAt.set(id, Date.now())
      this.markChanged([id])
    })().finally(() => {
      if (this.refreshing.get(id) === task) this.refreshing.delete(id)
    })
    this.refreshing.set(id, task)
    return task
  }

  // Refreshes exposed sources whose catalog is older than minIntervalMs,
  // ignoring individual upstream failures so /v1/models can still serve cached data.
  async refreshIfStale(
    sharedOnly: boolean,
    minIntervalMs = 60_000,
  ): Promise<void> {
    const now = Date.now()
    const targets = this.sources.filter(
      (source) =>
        (!sharedOnly || source.shared)
        && now - (this.lastRefreshedAt.get(source.id) ?? 0) >= minIntervalMs,
    )
    await Promise.allSettled(targets.map((source) => this.refresh(source.id)))
  }
}
