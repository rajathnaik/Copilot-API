import { createHash } from 'node:crypto'

import type {
  ResponseOutputToolSearchCall,
  ResponseStreamEvent,
} from './responses'

const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u
const DEFAULT_TOOL_SEARCH_DESCRIPTION =
  'Search available deferred tools by keyword and load their definitions into the conversation.'
const DEFAULT_TOOL_SEARCH_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    query: { type: 'string', description: 'Search query for deferred tools.' },
    limit: {
      type: 'number',
      description: 'Maximum number of tools to return.',
    },
  },
  required: ['query'],
  additionalProperties: false,
}

export interface FlattenedNamespaceTool {
  name: string
  namespace: string
}

export interface NativeToolSearchBridge {
  flattenedByAlias: Map<string, FlattenedNamespaceTool>
  payload: Record<string, unknown>
  toolSearchAlias: string
}

interface SseChunk {
  data?: string
  event?: string
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const getString = (
  record: Record<string, unknown>,
  key: string,
): string | undefined =>
  typeof record[key] === 'string' && record[key].length > 0 ?
    record[key]
  : undefined

const stableHash = (value: string): string =>
  createHash('sha256').update(value).digest('hex').slice(0, 12)

const toolHasDeferredOrSearch = (tool: unknown): boolean => {
  if (!isRecord(tool)) return false
  if (tool.type === 'tool_search') {
    const execution = getString(tool, 'execution')
    return !execution || execution === 'client'
  }
  if (tool.defer_loading === true) return true
  if (tool.type === 'namespace' && Array.isArray(tool.tools)) {
    return tool.tools.some((child) => toolHasDeferredOrSearch(child))
  }
  return false
}

const inputHasToolSearch = (input: unknown): boolean => {
  if (!Array.isArray(input)) return false
  return input.some(
    (item) =>
      isRecord(item)
      && (item.type === 'tool_search_call'
        || item.type === 'tool_search_output'),
  )
}

export function needsNativeToolSearchBridge(
  payload: Record<string, unknown>,
): boolean {
  if (
    Array.isArray(payload.tools)
    && payload.tools.some((tool) => toolHasDeferredOrSearch(tool))
  ) {
    return true
  }
  if (inputHasToolSearch(payload.input)) return true
  if (
    isRecord(payload.tool_choice)
    && payload.tool_choice.type === 'tool_search'
  )
    return true
  return false
}

/**
 * Rewrites Codex's client-side `tool_search` / `defer_loading` protocol into
 * standard function tools for Copilot's native `/responses` endpoint so every
 * GPT model (not only native-search tiers) can lazy-load deferred MCP/app tools.
 */
export function prepareNativeToolSearchRequest(
  payload: Record<string, unknown>,
): NativeToolSearchBridge | null {
  if (!needsNativeToolSearchBridge(payload)) return null

  const usedNames = new Set<string>()
  const collectNames = (entries: Array<unknown>) => {
    for (const entry of entries) {
      if (!isRecord(entry)) continue
      if (entry.type === 'namespace' && Array.isArray(entry.tools)) {
        collectNames(entry.tools)
        continue
      }
      const name = getString(entry, 'name')
      if (name) usedNames.add(name)
    }
  }
  if (Array.isArray(payload.tools)) collectNames(payload.tools)
  if (Array.isArray(payload.input)) {
    for (const item of payload.input) {
      if (
        isRecord(item)
        && item.type === 'tool_search_output'
        && Array.isArray(item.tools)
      ) {
        collectNames(item.tools)
      }
    }
  }

  let toolSearchAlias = 'tool_search'
  if (usedNames.has(toolSearchAlias)) {
    let suffix = 0
    do {
      toolSearchAlias =
        suffix === 0 ? 'mb_tool_search' : `mb_tool_search_${suffix}`
      suffix += 1
    } while (usedNames.has(toolSearchAlias))
  }
  usedNames.add(toolSearchAlias)

  const flattenedByAlias = new Map<string, FlattenedNamespaceTool>()
  const aliasByOriginal = new Map<string, string>()
  const seenToolKeys = new Set<string>()
  const rewrittenTools: Array<unknown> = []
  let hasToolSearchTool = false

  const allocateFlattenedAlias = (namespace: string, name: string): string => {
    const key = `${namespace}\u0000${name}`
    const existing = aliasByOriginal.get(key)
    if (existing) return existing

    const preferred = `${namespace.replaceAll('.', '_')}__${name}`
    let alias: string
    if (TOOL_NAME_PATTERN.test(preferred) && !usedNames.has(preferred)) {
      alias = preferred
    } else {
      const sanitized = preferred.replace(/[^A-Za-z0-9_-]+/gu, '_')
      const candidate = `tool_${stableHash(key)}_${sanitized}`.slice(0, 64)
      alias =
        !usedNames.has(candidate) ?
          candidate
        : `tool_${stableHash(`${key}:collision`)}_${stableHash(preferred)}`.slice(
            0,
            64,
          )
    }
    usedNames.add(alias)
    aliasByOriginal.set(key, alias)
    flattenedByAlias.set(alias, { name, namespace })
    return alias
  }

  const stripDeferLoading = (
    tool: Record<string, unknown>,
  ): Record<string, unknown> => {
    if (!('defer_loading' in tool)) return tool
    const { defer_loading: _deferLoading, ...rest } = tool
    return rest
  }

  const addToolSearchFunction = (
    description?: string,
    parameters?: Record<string, unknown>,
  ) => {
    if (hasToolSearchTool) return
    hasToolSearchTool = true
    rewrittenTools.push({
      type: 'function',
      name: toolSearchAlias,
      description: description?.trim() || DEFAULT_TOOL_SEARCH_DESCRIPTION,
      parameters: parameters ?? DEFAULT_TOOL_SEARCH_PARAMETERS,
      strict: false,
    })
  }

  // Pass 1: rewrite Turn-1 tools, omitting `defer_loading: true` definitions.
  if (Array.isArray(payload.tools)) {
    for (const tool of payload.tools) {
      if (!isRecord(tool)) {
        rewrittenTools.push(tool)
        continue
      }
      if (tool.type === 'tool_search') {
        const execution = getString(tool, 'execution')
        if (!execution || execution === 'client') {
          addToolSearchFunction(
            getString(tool, 'description'),
            isRecord(tool.parameters) ? tool.parameters : undefined,
          )
          continue
        }
        rewrittenTools.push(tool)
        continue
      }
      if (tool.type === 'namespace' && Array.isArray(tool.tools)) {
        const activeChildren = (tool.tools as Array<unknown>)
          .filter((child) => !(isRecord(child) && child.defer_loading === true))
          .map((child): unknown =>
            isRecord(child) ? stripDeferLoading(child) : child,
          )
        if (activeChildren.length === 0) continue
        const nsName = getString(tool, 'name') ?? ''
        for (const child of activeChildren) {
          if (isRecord(child)) {
            const childName = getString(child, 'name')
            if (childName)
              seenToolKeys.add(
                `${String(child.type)}\u0000${nsName}\u0000${childName}`,
              )
          }
        }
        rewrittenTools.push({
          ...stripDeferLoading(tool),
          tools: activeChildren,
        })
        continue
      }
      if (tool.defer_loading === true) continue
      const name = getString(tool, 'name')
      if (name) seenToolKeys.add(`${String(tool.type)}\u0000\u0000${name}`)
      rewrittenTools.push(stripDeferLoading(tool))
    }
  }

  // Pass 2: collect deferred tools activated via `tool_search_output` items.
  const registerLoadedTool = (
    entry: unknown,
    namespaces: Array<string>,
  ): Array<string> => {
    if (!isRecord(entry)) return []
    if (entry.type === 'namespace' && Array.isArray(entry.tools)) {
      const ns = getString(entry, 'name')
      if (!ns) return []
      return entry.tools.flatMap((child) =>
        registerLoadedTool(child, [...namespaces, ns]),
      )
    }
    if (entry.type !== 'function' && entry.type !== 'custom') return []
    const name = getString(entry, 'name')
    if (!name) return []

    const namespace = namespaces.length > 0 ? namespaces.join('.') : undefined
    const key = `${entry.type}\u0000${namespace ?? ''}\u0000${name}`
    const cleaned = stripDeferLoading(entry)

    if (namespace && entry.type === 'function') {
      const alias = allocateFlattenedAlias(namespace, name)
      if (!seenToolKeys.has(key)) {
        seenToolKeys.add(key)
        rewrittenTools.push({
          ...cleaned,
          name: alias,
          parameters:
            isRecord(cleaned.parameters) ?
              cleaned.parameters
            : { type: 'object', properties: {} },
        })
      }
      return [alias]
    }

    if (!seenToolKeys.has(key)) {
      seenToolKeys.add(key)
      rewrittenTools.push(cleaned)
    }
    return [name]
  }

  const loadedNamesByItem = new Map<unknown, Array<string>>()
  let hasToolSearchCallInInput = false
  if (Array.isArray(payload.input)) {
    for (const item of payload.input) {
      if (!isRecord(item)) continue
      if (item.type === 'tool_search_call') {
        const execution = getString(item, 'execution')
        if (!execution || execution === 'client') {
          hasToolSearchCallInInput = true
        }
        continue
      }
      if (item.type === 'tool_search_output' && Array.isArray(item.tools)) {
        const loaded = item.tools.flatMap((entry) =>
          registerLoadedTool(entry, []),
        )
        loadedNamesByItem.set(item, loaded)
      }
    }
  }

  if (hasToolSearchCallInInput && !hasToolSearchTool) {
    addToolSearchFunction()
  }

  // Pass 3: rewrite `tool_search_call`, `tool_search_output`, and replayed
  // calls to flattened namespace tools in `input`.
  let rewrittenInput = payload.input
  if (Array.isArray(payload.input)) {
    rewrittenInput = (payload.input as Array<unknown>).map((item): unknown => {
      if (!isRecord(item)) return item
      if (item.type === 'tool_search_call') {
        const execution = getString(item, 'execution')
        if (execution && execution !== 'client') return item
        const rawArgs = item.arguments
        const serializedArgs =
          typeof rawArgs === 'string' ? rawArgs : (
            JSON.stringify(isRecord(rawArgs) ? rawArgs : {})
          )
        return {
          type: 'function_call',
          call_id: getString(item, 'call_id') ?? '',
          name: toolSearchAlias,
          arguments: serializedArgs,
          ...(getString(item, 'status') ? { status: item.status } : {}),
        }
      }
      if (item.type === 'tool_search_output') {
        const execution = getString(item, 'execution')
        if (execution && execution !== 'client') return item
        const loaded = loadedNamesByItem.get(item) ?? []
        const summary =
          loaded.length > 0 ?
            `Loaded tools: ${loaded.join(', ')}. These tools are now available to call.`
          : 'No matching deferred tools found.'
        return {
          type: 'function_call_output',
          call_id: getString(item, 'call_id') ?? '',
          output: summary,
          ...(getString(item, 'status') ? { status: item.status } : {}),
        }
      }
      if (item.type === 'function_call') {
        const name = getString(item, 'name')
        const namespace = getString(item, 'namespace')
        if (name && namespace) {
          const alias = aliasByOriginal.get(`${namespace}\u0000${name}`)
          if (alias) {
            const { namespace: _namespace, ...rest } = item
            return { ...rest, name: alias }
          }
        }
      }
      return item
    })
  }

  // Pass 4: rewrite `tool_choice` if explicitly forcing `tool_search`.
  let rewrittenToolChoice = payload.tool_choice
  if (
    isRecord(payload.tool_choice)
    && payload.tool_choice.type === 'tool_search'
  ) {
    rewrittenToolChoice = { type: 'function', name: toolSearchAlias }
  }

  const nextPayload: Record<string, unknown> = {
    ...payload,
    ...(Array.isArray(payload.tools) || rewrittenTools.length > 0 ?
      { tools: rewrittenTools }
    : {}),
    ...(rewrittenInput !== undefined ? { input: rewrittenInput } : {}),
    ...(rewrittenToolChoice !== undefined ?
      { tool_choice: rewrittenToolChoice }
    : {}),
  }

  return {
    flattenedByAlias,
    payload: nextPayload,
    toolSearchAlias,
  }
}

function parseToolSearchArguments(raw: unknown): Record<string, unknown> {
  if (isRecord(raw)) return raw
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (isRecord(parsed)) return parsed
  } catch {
    return {}
  }
  return {}
}

function toToolSearchCallId(itemId: unknown, callId: unknown): string {
  if (typeof itemId === 'string' && itemId.startsWith('tsc_')) return itemId
  if (typeof itemId === 'string' && itemId.startsWith('fc_')) {
    return `tsc_${itemId.slice(3)}`
  }
  const seed =
    typeof itemId === 'string' && itemId ? itemId
    : typeof callId === 'string' && callId ? callId
    : 'call'
  return `tsc_${stableHash(seed)}`
}

function toToolSearchStatus(
  status: unknown,
): ResponseOutputToolSearchCall['status'] {
  if (
    status === 'in_progress'
    || status === 'completed'
    || status === 'incomplete'
  ) {
    return status
  }
  return 'completed'
}

function rewriteOutputItem(
  item: unknown,
  bridge: NativeToolSearchBridge,
): unknown {
  if (!isRecord(item) || item.type !== 'function_call') return item
  const name = getString(item, 'name')
  if (name === bridge.toolSearchAlias) {
    return {
      id: toToolSearchCallId(item.id, item.call_id),
      type: 'tool_search_call',
      call_id: typeof item.call_id === 'string' ? item.call_id : '',
      execution: 'client',
      status: toToolSearchStatus(item.status),
      arguments: parseToolSearchArguments(item.arguments),
    } satisfies ResponseOutputToolSearchCall
  }
  if (name) {
    const original = bridge.flattenedByAlias.get(name)
    if (original) {
      return {
        ...item,
        name: original.name,
        namespace: original.namespace,
      }
    }
  }
  return item
}

export function rewriteNativeToolSearchResult(
  body: unknown,
  bridge: NativeToolSearchBridge,
): unknown {
  if (!isRecord(body) || !Array.isArray(body.output)) return body
  return {
    ...body,
    output: body.output.map((item) => rewriteOutputItem(item, bridge)),
  }
}

export async function* rewriteNativeToolSearchStream(
  chunks: AsyncIterable<SseChunk>,
  bridge: NativeToolSearchBridge,
): AsyncGenerator<ResponseStreamEvent> {
  const activeByIndex = new Map<
    number,
    { argumentsText: string; callId: string; id: string }
  >()
  const indexByItemId = new Map<string, number>()

  const findActive = (event: Record<string, unknown>) => {
    const outputIndex =
      typeof event.output_index === 'number' ? event.output_index : undefined
    if (outputIndex !== undefined && activeByIndex.has(outputIndex)) {
      return { outputIndex, entry: activeByIndex.get(outputIndex)! }
    }
    const itemId = getString(event, 'item_id')
    if (itemId) {
      const mappedIndex = indexByItemId.get(itemId)
      if (mappedIndex !== undefined && activeByIndex.has(mappedIndex)) {
        return {
          outputIndex: mappedIndex,
          entry: activeByIndex.get(mappedIndex)!,
        }
      }
    }
    return undefined
  }

  for await (const chunk of chunks) {
    if (!chunk.data || chunk.data === '[DONE]') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(chunk.data) as unknown
    } catch {
      continue
    }
    if (!isRecord(parsed) || typeof parsed.type !== 'string') continue

    const eventType = parsed.type

    if (eventType === 'response.output_item.added' && isRecord(parsed.item)) {
      const item = parsed.item
      if (
        item.type === 'function_call'
        && getString(item, 'name') === bridge.toolSearchAlias
      ) {
        const outputIndex =
          typeof parsed.output_index === 'number' ? parsed.output_index : 0
        const id = toToolSearchCallId(item.id, item.call_id)
        const callId = typeof item.call_id === 'string' ? item.call_id : ''
        const argumentsText =
          typeof item.arguments === 'string' ? item.arguments : ''
        activeByIndex.set(outputIndex, { id, callId, argumentsText })
        if (typeof item.id === 'string' && item.id) {
          indexByItemId.set(item.id, outputIndex)
        }
        yield {
          ...parsed,
          item: {
            id,
            type: 'tool_search_call',
            call_id: callId,
            execution: 'client',
            status: 'in_progress',
            arguments: {},
          } satisfies ResponseOutputToolSearchCall,
        } as unknown as ResponseStreamEvent
        continue
      }
      if (item.type === 'function_call') {
        const rewritten = rewriteOutputItem(item, bridge)
        if (rewritten !== item) {
          yield {
            ...parsed,
            item: rewritten,
          } as unknown as ResponseStreamEvent
          continue
        }
      }
    }

    if (eventType === 'response.function_call_arguments.delta') {
      const active = findActive(parsed)
      if (active) {
        if (typeof parsed.delta === 'string') {
          active.entry.argumentsText += parsed.delta
        }
        continue
      }
    }

    if (eventType === 'response.function_call_arguments.done') {
      const active = findActive(parsed)
      if (active) {
        if (typeof parsed.arguments === 'string') {
          active.entry.argumentsText = parsed.arguments
        }
        continue
      }
      const name = getString(parsed, 'name')
      if (name) {
        const original = bridge.flattenedByAlias.get(name)
        if (original) {
          yield {
            ...parsed,
            name: original.name,
          } as unknown as ResponseStreamEvent
          continue
        }
      }
    }

    if (eventType === 'response.output_item.done' && isRecord(parsed.item)) {
      const item = parsed.item
      const outputIndex =
        typeof parsed.output_index === 'number' ?
          parsed.output_index
        : undefined
      const itemId = getString(item, 'id')
      const active =
        (outputIndex !== undefined && activeByIndex.has(outputIndex) ?
          { outputIndex, entry: activeByIndex.get(outputIndex)! }
        : undefined)
        ?? (itemId && indexByItemId.has(itemId) ?
          {
            outputIndex: indexByItemId.get(itemId)!,
            entry: activeByIndex.get(indexByItemId.get(itemId)!)!,
          }
        : undefined)

      if (
        active
        || (item.type === 'function_call'
          && getString(item, 'name') === bridge.toolSearchAlias)
      ) {
        const id = active?.entry.id ?? toToolSearchCallId(item.id, item.call_id)
        const callId =
          typeof item.call_id === 'string' && item.call_id ?
            item.call_id
          : (active?.entry.callId ?? '')
        const rawArgs =
          typeof item.arguments === 'string' && item.arguments.trim() ?
            item.arguments
          : (active?.entry.argumentsText ?? '')
        if (active) activeByIndex.delete(active.outputIndex)
        if (itemId) indexByItemId.delete(itemId)
        yield {
          ...parsed,
          item: {
            id,
            type: 'tool_search_call',
            call_id: callId,
            execution: 'client',
            status: toToolSearchStatus(item.status),
            arguments: parseToolSearchArguments(rawArgs),
          } satisfies ResponseOutputToolSearchCall,
        } as unknown as ResponseStreamEvent
        continue
      }

      if (item.type === 'function_call') {
        const rewritten = rewriteOutputItem(item, bridge)
        if (rewritten !== item) {
          yield {
            ...parsed,
            item: rewritten,
          } as unknown as ResponseStreamEvent
          continue
        }
      }
    }

    if (isRecord(parsed.response) && Array.isArray(parsed.response.output)) {
      yield {
        ...parsed,
        response: rewriteNativeToolSearchResult(parsed.response, bridge),
      } as unknown as ResponseStreamEvent
      continue
    }

    yield parsed as unknown as ResponseStreamEvent
  }
}
