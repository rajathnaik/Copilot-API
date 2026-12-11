import { createHash } from 'node:crypto'
import {
  POOL_SOURCE_ID,
  ROUTER_SOURCE_ID,
  canonicalModelId,
  protocolSchema,
  type AvailableModel,
  type Protocol,
  type ReasoningEffort,
} from '../contracts'
import { resolveSupportedReasoningEffort } from '../providers/copilot-compatibility/reasoning-effort'

export { ROUTER_SOURCE_ID } from '../contracts'

// I route the local gateway's virtual `router/<preset>` models to concrete
// picker models from the request alone: no extra model call, no transcript
// replay. The picker selection is the allowlist.
export const ROUTER_SOURCE_LABEL = 'ModelBridge Router'
export const routerRouteHeader = 'x-modelbridge-route'

export type RouterPresetId = 'frontier-lite' | 'budget-max'
export type TaskKind = 'hard' | 'investigate' | 'chore' | 'clear-change'

interface RouteDefinition {
  name: string
  // Higher ranks are stronger; a follow-up only ever escalates.
  rank: number
  families: string[]
  effort: ReasoningEffort
  description: string
}

interface PresetDefinition {
  id: RouterPresetId
  name: string
  description: string
  // The first route is used when the request gives no clear signal.
  routes: RouteDefinition[]
  kinds: Record<TaskKind, string>
  // Budget Max picks the cheapest available family by premium multiplier;
  // Frontier Lite takes the first available family in order.
  cheapest: boolean
}

const families: Record<string, RegExp> = {
  opus: /^claude-opus/u,
  sonnet: /^claude-sonnet/u,
  haiku: /^claude-haiku/u,
  sol: /-sol$/u,
  terra: /-terra$/u,
  luna: /-luna$/u,
  gpt: /^gpt-\d+(\.\d+)*$/u,
  'gpt-codex': /^gpt-\d+(\.\d+)*-codex$/u,
  'gpt-mini': /^gpt-\d+(\.\d+)*-mini$/u,
  'mai-code': /^mai-code-\d+(\.\d+)*$/u,
  'mai-code-flash': /^mai-code-\d+(\.\d+)*-flash$/u,
  flash: /^gemini-\d+(\.\d+)*-flash/u,
  'gemini-pro': /^gemini-\d+(\.\d+)*-pro/u,
}

export const routerPresets: PresetDefinition[] = [
  {
    id: 'frontier-lite',
    name: 'Frontier Lite (router)',
    description:
      'Quality first: a strong daily model, the strongest model for hard debugging and review, an efficient model for bounded investigation and a fast one for chores.',
    routes: [
      {
        name: 'daily',
        rank: 2,
        families: ['sol', 'gpt', 'sonnet', 'gpt-codex', 'opus'],
        effort: 'medium',
        description: 'Ambiguous tasks, coding and synthesis.',
      },
      {
        name: 'deep',
        rank: 3,
        families: ['opus', 'sol', 'gpt', 'sonnet'],
        effort: 'high',
        description: 'Hard debugging, architecture and consequential review.',
      },
      {
        name: 'investigate',
        rank: 1,
        families: ['terra', 'gpt-codex', 'sonnet', 'mai-code', 'gpt'],
        effort: 'medium',
        description: 'Bounded browser, repository, SQL and log investigation.',
      },
      {
        name: 'quick',
        rank: 0,
        families: ['haiku', 'flash', 'gpt-mini', 'mai-code-flash', 'luna'],
        effort: 'low',
        description: 'Small chores and quick answers.',
      },
    ],
    kinds: {
      hard: 'deep',
      investigate: 'investigate',
      chore: 'quick',
      'clear-change': 'daily',
    },
    cheapest: false,
  },
  {
    id: 'budget-max',
    name: 'Budget Max (router)',
    description:
      'Cost first: an efficient model gathers evidence, a stronger one plans hard work, and a cheap executor runs clear, verifiable changes.',
    routes: [
      {
        name: 'gather',
        rank: 1,
        families: ['terra', 'mai-code', 'gpt-codex', 'gpt-mini', 'flash'],
        effort: 'medium',
        description: 'Gather evidence and handle unclear requests.',
      },
      {
        name: 'plan',
        rank: 2,
        families: ['sol', 'gpt', 'sonnet', 'gemini-pro'],
        effort: 'high',
        description:
          'Difficult planning, inconclusive evidence or broader work.',
      },
      {
        name: 'execute',
        rank: 0,
        families: ['mai-code-flash', 'flash', 'gpt-mini', 'haiku', 'luna'],
        effort: 'low',
        description: 'Clear changes with clear verification steps.',
      },
    ],
    kinds: {
      hard: 'plan',
      investigate: 'gather',
      chore: 'execute',
      'clear-change': 'execute',
    },
    cheapest: true,
  },
]

const hardPattern =
  /\b(why|root[- ]?cause|cause|debug\w*|diagnos\w*|architect\w*|design|trade-?offs?|review\w*|race condition|deadlock|flaky|leak\w*|regression|security|vulnerab\w*|migrat\w*|crash\w*|inconclusive|still (fail\w*|broken)|doesn'?t work|not working|same error|broader than)\b/iu
const investigatePattern =
  /\b(find|search|where|look ?up|locate|list|grep|logs?|sql|query|browse|inspect|show me|which files?|trace|check)\b/iu
const chorePattern =
  /\b(rename|typo|format|lint|commit|push|git|bump|one[- ]liner?|small|quick|what is|what does|undo|revert)\b/iu
const changePattern =
  /\b(implement|add|change|update|replace|apply|fix|remove|edit)\b/iu
const verifyPattern = /\b(test|verify|run|build|assert|expect)\w*\b/iu
const fileReferencePattern = /(`[^`]+`|\b[\w./\\-]+\.[a-z]{1,5}\b)/iu

// Classifies the latest user request; the order makes mixed requests
// deterministic: "find the cause and fix it" is hard work.
export function classifyRequest(text: string): TaskKind | null {
  const request = text.trim()
  if (!request) return null
  if (hardPattern.test(request)) return 'hard'
  if (
    changePattern.test(request)
    && fileReferencePattern.test(request)
    && verifyPattern.test(request)
  )
    return 'clear-change'
  if (investigatePattern.test(request)) return 'investigate'
  if (request.length <= 200 && chorePattern.test(request)) return 'chore'
  return null
}

interface Turns {
  first: string
  latest: string
  latestImages: number
  count: number
}

const injectedText =
  /^\s*(<(environment_context|user_instructions|permissions|turn_aborted|system-reminder|INSTRUCTIONS)\b|# AGENTS\.md)/u

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ?
      (value as Record<string, unknown>)
    : undefined
}

// Text and image counts of one user message; tool results and harness
// context blocks are not user requests.
function userContent(content: unknown): { text: string; images: number } {
  if (typeof content === 'string')
    return { text: injectedText.test(content) ? '' : content, images: 0 }
  if (!Array.isArray(content)) return { text: '', images: 0 }
  const texts: string[] = []
  let images = 0
  for (const part of content) {
    const item = record(part)
    if (!item) continue
    if (
      ['text', 'input_text'].includes(String(item.type))
      && typeof item.text === 'string'
      && !injectedText.test(item.text)
    )
      texts.push(item.text)
    else if (['image', 'image_url', 'input_image'].includes(String(item.type)))
      images++
  }
  return { text: texts.join('\n'), images }
}

export function userTurns(protocol: Protocol, body: unknown): Turns {
  const request = record(body) ?? {}
  const messages =
    protocol === 'responses' ?
      typeof request.input === 'string' ?
        [{ role: 'user', content: request.input }]
      : Array.isArray(request.input) ? request.input
      : []
    : Array.isArray(request.messages) ? request.messages
    : []
  const turns = messages.flatMap((message) => {
    const item = record(message)
    if (item?.role !== 'user') return []
    const content = userContent(item.content)
    return content.text.trim() || content.images ? [content] : []
  })
  return {
    first: turns[0]?.text ?? '',
    latest: turns.at(-1)?.text ?? '',
    latestImages: turns.at(-1)?.images ?? 0,
    count: turns.length,
  }
}

function hasTools(body: unknown): boolean {
  const tools = record(body)?.tools
  return Array.isArray(tools) && tools.length > 0
}

function canonical(model: AvailableModel): string {
  return canonicalModelId(
    model.sourceId === POOL_SOURCE_ID ?
      model.id.slice(POOL_SOURCE_ID.length + 1)
    : model.id,
  )
}

function version(id: string): number[] {
  return (id.match(/\d+(\.\d+)*/u)?.[0] ?? '0').split('.').map(Number)
}

function newerFirst(left: AvailableModel, right: AvailableModel): number {
  const a = version(canonical(left))
  const b = version(canonical(right))
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const delta = (b[index] ?? 0) - (a[index] ?? 0)
    if (delta) return delta
  }
  return 0
}

// The newest model of a family that the picker lists.
export function familyModel(
  models: AvailableModel[],
  family: string,
): AvailableModel | undefined {
  const pattern = families[family]
  if (!pattern) return undefined
  return models
    .filter((model) => pattern.test(canonical(model)))
    .sort(newerFirst)[0]
}

interface Requirements {
  protocol?: Protocol
  images?: boolean
  tools?: boolean
  tokens?: number
}

function fits(model: AvailableModel, needs: Requirements): boolean {
  return (
    (!needs.protocol || model.protocols.includes(needs.protocol))
    && (!needs.images || model.inputModalities?.includes('image') === true)
    && (!needs.tools || model.supportsTools !== false)
    && (!needs.tokens
      || model.contextWindow === undefined
      || model.contextWindow >= needs.tokens)
  )
}

function routeModel(
  preset: PresetDefinition,
  route: RouteDefinition,
  models: AvailableModel[],
  needs: Requirements,
): AvailableModel | undefined {
  const candidates = route.families.flatMap((family) => {
    const model = familyModel(models, family)
    return model && fits(model, needs) ? [model] : []
  })
  if (!preset.cheapest) return candidates[0]
  return candidates.reduce<AvailableModel | undefined>(
    (best, model) =>
      !best || (model.premiumMultiplier ?? 1) < (best.premiumMultiplier ?? 1) ?
        model
      : best,
    undefined,
  )
}

export interface RouterSelection {
  preset: RouterPresetId
  // Manual override: a route name, or "sticky" to keep the first-turn route.
  override?: string
}

export function parseRouterModel(id: string): RouterSelection | null {
  if (!id.startsWith(`${ROUTER_SOURCE_ID}/`)) return null
  const [presetId, override] = id.slice(ROUTER_SOURCE_ID.length + 1).split(':')
  const preset = routerPresets.find((item) => item.id === presetId)
  if (!preset) return null
  return { preset: preset.id, ...(override && { override }) }
}

export interface RouteDecision {
  preset: RouterPresetId
  route: string
  modelId: string
  modelName: string
  effort?: ReasoningEffort
  reason:
    | 'first-turn'
    | 'follow-up'
    | 'same-turn'
    | 'escalated'
    | 'override'
    | 'sticky'
  kind: TaskKind | null
  // Routes whose families had no listed model that fits this request.
  unavailable: string[]
}

export interface RouteRequest {
  model: string
  protocol: Protocol
  body: unknown
  sessionId?: string
  // Route name from the x-modelbridge-route header.
  override?: string
}

interface Incumbent {
  route: string
  turn: string
  at: number
}

const cacheLimit = 1000
const cacheTtlMs = 12 * 60 * 60 * 1000

export class Router {
  private readonly conversations = new Map<string, Incumbent>()

  constructor(
    private readonly models: () => AvailableModel[],
    private readonly now: () => number = Date.now,
  ) {}

  // Routes a request. Dry runs report the decision without remembering it.
  route(request: RouteRequest, dryRun = false): RouteDecision | null {
    const selection = parseRouterModel(request.model)
    if (!selection) return null
    const preset = routerPresets.find((item) => item.id === selection.preset)!
    const models = this.models()
    const turns = userTurns(request.protocol, request.body)
    const needs: Requirements = {
      protocol: request.protocol,
      images: turns.latestImages > 0,
      tools: hasTools(request.body),
      tokens: Math.ceil(JSON.stringify(request.body ?? {}).length / 4),
    }
    const key = conversationKey(preset.id, request.sessionId, turns.first)
    const turn = digest(`${turns.count}:${turns.latest}`)
    const incumbent = this.recall(key)
    const kind = classifyRequest(turns.latest)
    const classified = kind ? preset.kinds[kind] : preset.routes[0].name
    const override = [request.override, selection.override].find(
      (name) => name && preset.routes.some((route) => route.name === name),
    )
    const sticky = selection.override === 'sticky'
    let wanted = classified
    let reason: RouteDecision['reason'] = 'first-turn'
    if (override) {
      wanted = override
      reason = 'override'
    } else if (incumbent && incumbent.turn === turn) {
      wanted = incumbent.route
      reason = 'same-turn'
    } else if (incumbent && sticky) {
      wanted = incumbent.route
      reason = 'sticky'
    } else if (incumbent) {
      // Mid-conversation I only move up, and only for clearly harder work:
      // a cold cache costs more than a slightly stronger model saves.
      const current = rankOf(preset, incumbent.route)
      const escalates = kind === 'hard' && rankOf(preset, classified) > current
      wanted = escalates ? classified : incumbent.route
      reason = escalates ? 'escalated' : 'follow-up'
    }
    const unavailable: string[] = []
    const ordered = [
      preset.routes.find((route) => route.name === wanted)!,
      ...preset.routes.filter((route) => route.name !== wanted),
    ]
    let chosen: { route: RouteDefinition; model: AvailableModel } | undefined
    // Size estimates include base64 images, so I relax the context check
    // before giving up on images or tools.
    const relaxed = [
      needs,
      { ...needs, tokens: undefined },
      { protocol: needs.protocol },
    ]
    for (const candidate of relaxed.flatMap((level) =>
      ordered.map((route) => ({ route, needs: level })),
    )) {
      const model = routeModel(preset, candidate.route, models, candidate.needs)
      if (model) {
        chosen = { route: candidate.route, model }
        break
      }
      if (!unavailable.includes(candidate.route.name))
        unavailable.push(candidate.route.name)
    }
    if (!chosen) return null
    if (!dryRun)
      this.remember(key, { route: chosen.route.name, turn, at: this.now() })
    const effort =
      chosen.model.reasoningEfforts?.length ?
        resolveSupportedReasoningEffort(
          chosen.route.effort,
          chosen.model.reasoningEfforts,
        )
      : undefined
    return {
      preset: preset.id,
      route: chosen.route.name,
      modelId: chosen.model.id,
      modelName: chosen.model.name,
      ...(effort && { effort: effort as ReasoningEffort }),
      reason,
      kind,
      unavailable: unavailable.filter((name) => name !== chosen.route.name),
    }
  }

  private recall(key: string): Incumbent | undefined {
    const entry = this.conversations.get(key)
    if (!entry) return undefined
    if (this.now() - entry.at > cacheTtlMs) {
      this.conversations.delete(key)
      return undefined
    }
    return entry
  }

  private remember(key: string, entry: Incumbent) {
    this.conversations.delete(key)
    this.conversations.set(key, entry)
    if (this.conversations.size > cacheLimit)
      this.conversations.delete(this.conversations.keys().next().value!)
  }
}

function rankOf(preset: PresetDefinition, name: string): number {
  return preset.routes.find((route) => route.name === name)?.rank ?? 0
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32)
}

function conversationKey(
  preset: string,
  sessionId: string | undefined,
  first: string,
): string {
  return `${preset}:${sessionId ? `s:${digest(sessionId)}` : `m:${digest(first)}`}`
}

// Writes the route's effort into the request in each protocol's own field.
export function withRouteEffort(
  protocol: Protocol,
  body: Record<string, unknown>,
  effort: ReasoningEffort | undefined,
): Record<string, unknown> {
  if (!effort) return body
  if (protocol === 'responses')
    return { ...body, reasoning: { ...record(body.reasoning), effort } }
  if (protocol === 'chat-completions')
    return { ...body, reasoning_effort: effort }
  return { ...body, output_config: { ...record(body.output_config), effort } }
}

// The routes each preset resolves to right now, for listings and dry runs.
export function describeRouters(models: AvailableModel[]) {
  return routerPresets.map((preset) => ({
    id: `${ROUTER_SOURCE_ID}/${preset.id}`,
    name: preset.name,
    description: preset.description,
    routes: preset.routes.map((route) => {
      const model = routeModel(preset, route, models, {})
      const effort =
        model?.reasoningEfforts?.length ?
          resolveSupportedReasoningEffort(route.effort, model.reasoningEfforts)
        : undefined
      return {
        name: route.name,
        description: route.description,
        families: route.families,
        model: model?.id ?? null,
        ...(effort && { effort }),
      }
    }),
  }))
}

// Virtual picker entries for the presets that resolve at least one route.
// I leave reasoning efforts out so clients don't override the route's effort.
export function routerModels(models: AvailableModel[]): AvailableModel[] {
  return routerPresets.flatMap((preset) => {
    const resolved = preset.routes.flatMap((route) => {
      const model = routeModel(preset, route, models, {})
      return model ? [model] : []
    })
    if (!resolved.length) return []
    const windows = resolved.flatMap((model) =>
      model.contextWindow ? [model.contextWindow] : [],
    )
    const outputs = resolved.flatMap((model) =>
      model.maxOutputTokens ? [model.maxOutputTokens] : [],
    )
    const model: AvailableModel = {
      id: `${ROUTER_SOURCE_ID}/${preset.id}`,
      name: preset.name,
      sourceId: ROUTER_SOURCE_ID,
      sourceLabel: ROUTER_SOURCE_LABEL,
      protocol: 'responses',
      protocols: [...protocolSchema.options],
      supportsTools: resolved.every((item) => item.supportsTools === true),
      supportsParallelToolCalls: resolved.every(
        (item) => item.supportsParallelToolCalls !== false,
      ),
      inputModalities:
        resolved.some((item) => item.inputModalities?.includes('image')) ?
          ['text', 'image']
        : ['text'],
      ...(windows.length && { contextWindow: Math.min(...windows) }),
      ...(outputs.length && { maxOutputTokens: Math.min(...outputs) }),
      contextVariants: false,
    }
    return [model]
  })
}
