import { createHash, timingSafeEqual } from 'node:crypto'
import { applyAnthropicHeaders } from '../providers/anthropic-headers'
import { Hono, type Context } from 'hono'

import { bodyLimit } from 'hono/body-limit'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { ResponsesMessagesTranslationError } from '../providers/copilot-compatibility/messages-translation'
import {
  POOL_SOURCE_ID,
  canonicalModelId,
  directProtocols,
  modelProtocolHeader,
  protocolSchema,
  modelCapabilities,
  preferredVsCodeProtocol,
  type Model,
  type Protocol,
  type Source,
} from '../contracts'
import type { AnthropicMessagesPayload } from '../providers/copilot-compatibility/anthropic'
import {
  prepareNativeResponsesInput,
  withoutReplayedThinking,
} from '../providers/copilot-compatibility/cross-model-history'
import type { ResponseInputItem } from '../providers/copilot-compatibility/responses'
import {
  AdapterError,
  errorMessage,
  record,
  sseResponseBody,
} from '../adapters/json'
import {
  chatToResponsesRequest,
  responsesStreamToChat,
  responsesToChatResponse,
} from '../adapters/chat-completions'
import {
  anthropicErrorType,
  messagesToResponsesRequest,
  responsesStreamToMessages,
  responsesToMessagesResponse,
} from '../adapters/anthropic-messages'
import { createCodexCatalog } from '../harnesses/codex-catalog'
import {
  SourceService,
  refreshHeader,
  sourceHeaders,
  readBoundedText,
} from '../sources/source-service'
import { meteredFetch, type UpstreamUsage } from '../usage/usage-meter'
import { withStreamTimeouts } from '../sources/stream-timeouts'
import { classifyNetworkFailure } from '../sources/network-failure'
import { defaultSseKeepaliveMs, withSseKeepalive } from './sse-lines'
import {
  stabilizeResponseItemIds,
  withoutReplayedReasoningIds,
} from './stable-item-ids'
import {
  unnamedClientLabel,
  usageApps,
  type UsageApp,
  type UsageEntry,
} from '../usage/usage-ledger'

export interface UsageRecorder {
  record(entry: UsageEntry): void
}

export interface GatewayOptions {
  // Name this machine reports to remote ModelBridge hosts.
  clientName?: () => string | undefined
  // Minimum interval between client-triggered upstream catalog refreshes.
  refreshCooldownMs?: number
  // Interval between SSE keepalive comments on quiet streams. Set <= 0 to disable.
  sseKeepaliveMs?: number
  // Shorter header deadline used when another fallback host is available.
  failoverHeaderTimeoutMs?: number
  // Cooldown applied to a host after a failover-worthy failure so subsequent
  // turns skip straight to healthy hosts instead of repeating the timeout.
  unhealthyCooldownMs?: number
  // Largest accepted request body, checked after authentication.
  maxRequestBytes?: number
  // Clock override for deterministic tests.
  now?: () => number
}

export const clientHeader = 'x-modelbridge-client'
export const appHeader = 'x-modelbridge-app'

// A remote host may spend a while before its first byte (it can summarise a
// compaction first) and applies its own limits upstream, so I give it more
// room than Copilot gets. A streaming answer is never cut off mid-way.
const remoteSourceTimeouts = { headers: 300_000, idle: 330_000 }
const defaultFailoverHeaderTimeoutMs = 20_000
const defaultUnhealthyCooldownMs = 60_000
const maxUnhealthyCooldownMs = 300_000
const default404RefreshCooldownMs = 15_000
// Long 1M-context agent turns with screenshots can exceed 8 MiB of JSON.
export const defaultMaxRequestBytes = 32 * 1024 * 1024

function parseRetryAfterMs(
  header: string | null,
  currentMs: number,
): number | null {
  if (!header) return null
  const seconds = Number(header.trim())
  if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1000)
  const dateMs = Date.parse(header)
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - currentMs
    if (delta > 0) return delta
  }
  return null
}

function isReasoningVerificationError(text: string): boolean {
  return /could not be verified|invalid encrypted|encrypted_content/iu.test(
    text,
  )
}

// Names the coding tool behind a request: ModelBridge's own header first
// (the playground and client gateways set it), then the tool's user agent.
export function detectApp(
  declared: string | undefined,
  userAgent: string | undefined,
  originator: string | undefined,
): UsageApp {
  const named = usageApps.find((app) => app === declared?.trim().toLowerCase())
  if (named) return named
  const agent = `${userAgent ?? ''} ${originator ?? ''}`.toLowerCase()
  if (agent.includes('codex')) return 'codex'
  if (agent.includes('claude-cli') || agent.includes('claude-code'))
    return 'claude-code'
  if (agent.includes('vscode') || agent.includes('githubcopilotchat'))
    return 'vscode'
  if (agent.includes('hermes')) return 'hermes'
  if (agent.includes('openclaw')) return 'openclaw'
  if (agent.includes('opencode')) return 'opencode'
  return 'other'
}

// Client names are self-reported labels, not identities; they are cleaned so
// the host's dashboard and limits stay readable.
export function cleanClientName(value: string | null | undefined): string {
  const name = (value ?? '')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 64)
    .trim()
  return name || unnamedClientLabel
}

function matches(received: string | undefined, expected: string): boolean {
  if (!received) return false
  const wanted = Buffer.from(expected)
  const actual = Buffer.from(received)
  return actual.length === wanted.length && timingSafeEqual(actual, wanted)
}

// Anthropic clients such as Claude Code send the key in `x-api-key`.
function authorized(
  authorization: string | undefined,
  apiKey: string | undefined,
  key: string,
): boolean {
  return matches(authorization, `Bearer ${key}`) || matches(apiKey, key)
}

function isMessagesPath(path: string): boolean {
  return /\/v1\/messages(?:\/count_tokens)?$/u.test(path)
}

// Errors use the error format of the client's protocol.
function fail(
  protocol: Protocol,
  status: number,
  message: string,
  headers?: Headers,
): Response {
  const body =
    protocol === 'messages' ?
      { type: 'error', error: { type: anthropicErrorType(status), message } }
    : { error: { message } }
  const output = new Headers(headers)
  output.set('content-type', 'application/json')
  return new Response(JSON.stringify(body), { status, headers: output })
}

async function readJson(context: Context): Promise<unknown> {
  try {
    return await context.req.json()
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new HTTPException(400, {
        message: 'Request body must be valid JSON.',
      })
    throw error
  }
}
const endpoints: Record<Protocol, string> = {
  responses: 'responses',
  messages: 'messages',
  'chat-completions': 'chat/completions',
}

// HTTP statuses that indicate a host is rate-limited, out of credits, expired,
// or unreachable and should trigger failover to the next host in the pool.
function isPoolFailoverStatus(status: number): boolean {
  return (
    status === 401
    || status === 402
    || status === 403
    || status === 404
    || status === 408
    || status === 429
    || status >= 500
  )
}

type RouteMode = 'model' | 'native' | 'direct' | 'hub'

function resolveRouteMode(
  source: Source,
  model: Model,
  protocol: Protocol,
): RouteMode | undefined {
  const direct = directProtocols(source, model)
  if (protocol === model.protocol) return 'model'
  if (direct.includes(protocol))
    return source.kind === 'copilot' ? 'native' : 'direct'
  if (direct.includes('responses')) return 'hub'
  return undefined
}

export function createGateway(
  sources: SourceService,
  key: string | (() => string),
  sharedOnly = false,
  usage?: UsageRecorder,
  options: GatewayOptions = {},
) {
  const resolveKey = () => (typeof key === 'function' ? key() : key)
  if (!resolveKey().trim()) throw new Error('A gateway access key is required.')
  const now = options.now ?? Date.now
  const failoverHeaderTimeoutMs =
    options.failoverHeaderTimeoutMs ?? defaultFailoverHeaderTimeoutMs
  const unhealthyCooldownMs =
    options.unhealthyCooldownMs ?? defaultUnhealthyCooldownMs
  const refresh404CooldownMs =
    options.refreshCooldownMs ?? default404RefreshCooldownMs
  const unhealthy = new Map<string, { version: number; until: number }>()
  const last404RefreshAt = new Map<string, number>()

  const isCoolingDown = (sourceId: string, currentMs: number): boolean => {
    const entry = unhealthy.get(sourceId)
    if (!entry) return false
    if (
      currentMs >= entry.until
      || sources.sourceVersion(sourceId) !== entry.version
    ) {
      unhealthy.delete(sourceId)
      return false
    }
    return true
  }

  const markUnhealthy = (
    sourceId: string,
    currentMs: number,
    retryAfter: string | null = null,
  ) => {
    if (unhealthyCooldownMs <= 0) return
    const retryMs = parseRetryAfterMs(retryAfter, currentMs)
    const duration = Math.min(
      maxUnhealthyCooldownMs,
      Math.max(unhealthyCooldownMs, retryMs ?? 0),
    )
    unhealthy.set(sourceId, {
      version: sources.sourceVersion(sourceId),
      until: currentMs + duration,
    })
  }

  const app = new Hono()
  app.use('*', async (context, next) => {
    const activeKey = resolveKey()
    if (
      !activeKey.trim()
      || !authorized(
        context.req.header('authorization'),
        context.req.header('x-api-key'),
        activeKey,
      )
    )
      return fail(
        isMessagesPath(context.req.path) ? 'messages' : 'responses',
        401,
        'Gateway authentication required.',
      )
    await next()
  })
  const maxRequestBytes = options.maxRequestBytes ?? defaultMaxRequestBytes
  app.use(
    '*',
    bodyLimit({
      maxSize: maxRequestBytes,
      onError: (context) =>
        fail(
          isMessagesPath(context.req.path) ? 'messages' : 'responses',
          413,
          `The request is larger than ModelBridge's ${Math.round(maxRequestBytes / (1024 * 1024))} MiB limit. Start a new session or compact the conversation, and remove large images or attachments.`,
        ),
    }),
  )
  app.get('/health', (context) =>
    context.json({ product: 'ModelBridge', status: 'ready' }),
  )
  // The local gateway lists the curated model picker; ?all=1 lists every
  // model. Shared gateways always serve the host's full shared list.
  const listed = (all: boolean) =>
    sharedOnly || all ? sources.models(sharedOnly) : sources.pickerModels()
  app.get('/v1/models', async (context) => {
    if (
      context.req.header(refreshHeader) === '1'
      || context.req.query('refresh') === '1'
    )
      await sources.refreshIfStale(sharedOnly, options.refreshCooldownMs)
    const protocol = context.req.header(modelProtocolHeader)
    if (protocol && !protocolSchema.safeParse(protocol).success)
      return context.json(
        { error: { message: `Unsupported model protocol: ${protocol}` } },
        400,
      )
    const models = listed(context.req.query('all') === '1')
    const filtered =
      protocol ?
        models.filter((model) => preferredVsCodeProtocol(model) === protocol)
      : models
    return context.json({
      object: 'list',
      data: filtered.map((model) => ({
        id: model.id,
        name: model.name,
        object: 'model',
        modelbridge: {
          protocol: model.protocol,
          protocols: model.protocols,
          ...(model.premiumMultiplier !== undefined && {
            premiumMultiplier: model.premiumMultiplier,
          }),
          ...(model.pickerEnabled !== undefined && {
            pickerEnabled: model.pickerEnabled,
          }),
          source: model.sourceLabel,
          ...modelCapabilities(model),
        },
      })),
    })
  })
  app.get('/v1/codex/models', (context) => {
    const catalog = createCodexCatalog(listed(context.req.query('all') === '1'))
    if (!catalog.models.length)
      return context.json(
        {
          error: {
            message:
              'No Responses-compatible models are available for Codex on this gateway.',
          },
        },
        422,
      )
    const body = JSON.stringify(catalog)
    if (Buffer.byteLength(body) > 1024 * 1024)
      return context.json(
        {
          error: {
            message:
              'The Codex catalog exceeds its 1 MiB client limit. Reduce the exposed model set.',
          },
        },
        413,
      )
    const etag = `"${createHash('sha256').update(body).digest('hex')}"`
    const headers = {
      ETag: etag,
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache',
    }
    if (context.req.header('if-none-match') === etag)
      return context.body(null, 304, headers)
    return context.body(body, 200, headers)
  })
  // Claude Code checks prompt sizes before sending; an estimate is enough.
  app.post('/v1/messages/count_tokens', async (context) => {
    const body = record(await readJson(context))
    const size = JSON.stringify({
      system: body?.system,
      messages: body?.messages,
      tools: body?.tools,
    }).length
    return context.json({ input_tokens: Math.ceil(size / 4) })
  })
  for (const protocol of protocolSchema.options) {
    app.post(`/v1/${endpoints[protocol]}`, async (context) => {
      const body = record(await readJson(context))
      if (!body || typeof body.model !== 'string')
        return fail(protocol, 400, 'A source-qualified model is required.')
      const requestedModel = body.model
      const isPooled =
        !sharedOnly && requestedModel.startsWith(`${POOL_SOURCE_ID}/`)
      const routes = sources.resolveRoutes(requestedModel, sharedOnly)
      if (!routes.length)
        return fail(protocol, 404, 'Model is not available on this gateway.')
      const attempts = routes
        .map((route) => ({
          ...route,
          mode: resolveRouteMode(route.source, route.model, protocol),
        }))
        .filter(
          (
            attempt,
          ): attempt is { source: Source; model: Model; mode: RouteMode } =>
            attempt.mode !== undefined,
        )
      if (!attempts.length) {
        const direct = directProtocols(routes[0].source, routes[0].model)
        return fail(
          protocol,
          422,
          `This model does not accept /v1/${endpoints[protocol]} requests. Use ${direct.map((item) => `/v1/${endpoints[item]}`).join(' or ')}.`,
        )
      }
      const conversation = context.req.header('session_id')
      if (conversation && conversation.length > 256)
        return fail(
          protocol,
          400,
          'The session_id header exceeds 256 characters.',
        )
      const client =
        sharedOnly ? cleanClientName(context.req.header(clientHeader)) : null
      const app = detectApp(
        context.req.header(appHeader),
        context.req.header('user-agent'),
        context.req.header('originator'),
      )

      const canFailover = !sharedOnly && (isPooled || attempts.length > 1)
      const currentMs = now()
      const orderedAttempts =
        attempts.length > 1 ?
          [
            ...attempts.filter(
              (attempt) => !isCoolingDown(attempt.source.id, currentMs),
            ),
            ...attempts.filter((attempt) =>
              isCoolingDown(attempt.source.id, currentMs),
            ),
          ]
        : attempts

      for (let index = 0; index < orderedAttempts.length; index++) {
        const { source, model, mode } = orderedAttempts[index]
        const hasFallback = canFailover && index + 1 < orderedAttempts.length
        const sourceKey = sources.credentials.get(source.id)
        const report =
          usage
          && ((entry: UpstreamUsage) =>
            usage.record({
              ...entry,
              sourceId: source.id,
              source: source.label,
              kind: source.kind,
              access: sharedOnly ? 'remote' : 'local',
              ...(client && { client }),
              app,
            }))
        const upstreamProtocol: Protocol =
          mode === 'hub' ? 'responses' : protocol
        const messageHeaders =
          protocol === 'messages' && upstreamProtocol === 'messages' ?
            {
              beta: context.req.header('anthropic-beta'),
              version: context.req.header('anthropic-version'),
            }
          : undefined
        const attemptTimeouts =
          hasFallback ?
            {
              headers: failoverHeaderTimeoutMs,
              idle: remoteSourceTimeouts.idle,
            }
          : remoteSourceTimeouts
        let response: Response
        let errorText: string | null = null
        try {
          let activeModelId = model.id
          const payload: Record<string, unknown> = {
            ...(mode === 'hub' ?
              protocol === 'messages' ?
                messagesToResponsesRequest(body, model)
              : chatToResponsesRequest(body, model)
            : protocol === 'responses' ? withoutReplayedReasoningIds(body)
            : body),
            model: activeModelId,
          }
          if (source.kind === 'copilot')
            // Copilot applies the deadline per upstream request because one
            // proxied web-search turn can span several requests.
            response =
              mode !== 'hub' && protocol !== 'responses' ?
                await sources.copilot.forwardNative(
                  source,
                  protocol,
                  payload,
                  context.req.raw.signal,
                  conversation,
                  report,
                  messageHeaders,
                )
              : await sources.copilot.forward(
                  source,
                  model.upstreamProtocol ?? upstreamProtocol,
                  payload,
                  context.req.raw.signal,
                  conversation,
                  report,
                )
          else {
            const sendRemote = (
              targetModelId: string,
              nextPayload: Record<string, unknown>,
            ) => {
              const headersForSource = sourceHeaders(
                source,
                upstreamProtocol,
                sourceKey,
              )
              applyAnthropicHeaders(headersForSource, messageHeaders)
              if (conversation) headersForSource.set('session_id', conversation)
              if (source.kind === 'remote') {
                const name = options.clientName?.()
                if (name)
                  headersForSource.set(clientHeader, cleanClientName(name))
                headersForSource.set(appHeader, app)
              }
              return meteredFetch(
                withStreamTimeouts(sources.fetcher, attemptTimeouts),
                `${source.baseUrl}/${endpoints[upstreamProtocol]}`,
                {
                  method: 'POST',
                  headers: headersForSource,
                  body: JSON.stringify(nextPayload),
                  redirect: 'error',
                  signal: context.req.raw.signal,
                },
                report,
                {
                  model: targetModelId,
                  purpose: 'request',
                  client: context.req.raw.signal,
                },
              )
            }
            response = await sendRemote(activeModelId, payload)
            // When a remote host is reinstalled or rotates its internal source
            // UUID, its cached remote model ID returns 404. Auto-refresh its
            // catalog once and retry with the updated model ID.
            if (
              response.status === 404
              && source.kind === 'remote'
              && !context.req.raw.signal.aborted
              && now() - (last404RefreshAt.get(source.id) ?? -Infinity)
                >= refresh404CooldownMs
            ) {
              last404RefreshAt.set(source.id, now())
              await sources.refresh(source.id).catch(() => undefined)
              const refreshed = sources
                .list()
                .find((item) => item.id === source.id)
              const targetCanonical = canonicalModelId(activeModelId)
              const updatedModel = refreshed?.models.find(
                (candidate) =>
                  canonicalModelId(candidate.id) === targetCanonical,
              )
              if (updatedModel && updatedModel.id !== activeModelId) {
                await response.body?.cancel()
                activeModelId = updatedModel.id
                payload.model = activeModelId
                response = await sendRemote(activeModelId, payload)
              }
            }
            // Cross-host failover can send thinking signatures or encrypted
            // reasoning created by another host; retry once without them so
            // mid-conversation failovers succeed even against older hosts.
            if (
              response.status === 400
              && source.kind === 'remote'
              && !context.req.raw.signal.aborted
            ) {
              errorText = (await readBoundedText(response, 64 * 1024))
                .split(sourceKey)
                .join('[redacted]')
              if (
                upstreamProtocol === 'messages'
                && /signature/iu.test(errorText)
              ) {
                const unthought = withoutReplayedThinking(
                  payload as unknown as AnthropicMessagesPayload,
                )
                if (unthought) {
                  errorText = null
                  response = await sendRemote(
                    activeModelId,
                    unthought as unknown as Record<string, unknown>,
                  )
                }
              } else if (
                upstreamProtocol === 'responses'
                && Array.isArray(payload.input)
                && isReasoningVerificationError(errorText)
              ) {
                const retry = prepareNativeResponsesInput(
                  payload.input as Array<ResponseInputItem>,
                  { dropAllReasoning: true },
                )
                if (retry.changed) {
                  errorText = null
                  response = await sendRemote(activeModelId, {
                    ...payload,
                    input: retry.input,
                  })
                }
              }
            }
          }
        } catch (error) {
          if (
            error instanceof AdapterError
            || error instanceof ResponsesMessagesTranslationError
          )
            return fail(protocol, error.status, error.message)
          if (error instanceof z.ZodError)
            return fail(
              protocol,
              400,
              'The Copilot request has invalid fields. Check its input, tools and output limits.',
            )
          if (canFailover && !context.req.raw.signal.aborted)
            markUnhealthy(source.id, now())
          if (hasFallback && !context.req.raw.signal.aborted) {
            console.warn(
              `[ModelBridge] Pool failover from ${source.label} (${classifyNetworkFailure(error).reason}) to next host.`,
            )
            continue
          }
          console.error(
            `[ModelBridge] Source request failed (${error instanceof Error ? error.name : 'Unknown failure'}).`,
          )
          return fail(
            protocol,
            502,
            canFailover ?
              `All ${orderedAttempts.length} enabled hosts in the pool failed. Last error from ${source.label}: ${classifyNetworkFailure(error).reason}.`
            : `The selected source could not be reached: ${classifyNetworkFailure(error).reason}. No fallback source was used.`,
          )
        }
        const headers = new Headers()
        for (const name of ['content-type', 'retry-after', 'x-request-id']) {
          const value = response.headers.get(name)
          if (value) headers.set(name, value)
        }
        if (!response.ok) {
          const text =
            errorText
            ?? (await readBoundedText(response, 64 * 1024))
              .split(sourceKey)
              .join('[redacted]')
          if (
            canFailover
            && isPoolFailoverStatus(response.status)
            && !context.req.raw.signal.aborted
          )
            markUnhealthy(source.id, now(), response.headers.get('retry-after'))
          if (
            hasFallback
            && isPoolFailoverStatus(response.status)
            && !context.req.raw.signal.aborted
          ) {
            console.warn(
              `[ModelBridge] Pool failover from ${source.label} (HTTP ${response.status}) to next host.`,
            )
            continue
          }
          return mode === 'hub' ?
              fail(
                protocol,
                response.status,
                errorMessage(text, response.status),
                headers,
              )
            : new Response(text, { status: response.status, headers })
        }
        unhealthy.delete(source.id)
        if (canFailover || !requestedModel.startsWith(`${source.id}/`))
          headers.set('x-modelbridge-source', source.label)
        const keepaliveMs = options.sseKeepaliveMs ?? defaultSseKeepaliveMs
        const streaming =
          !!response.body
          && (response.headers.get('content-type') ?? '').includes(
            'text/event-stream',
          )
        const output =
          streaming && response.body && upstreamProtocol === 'responses' ?
            stabilizeResponseItemIds(response.body)
          : response.body
        if (mode !== 'hub') {
          if (streaming && output) {
            headers.set('cache-control', 'no-cache')
            headers.set('x-accel-buffering', 'no')
            return new Response(withSseKeepalive(output, keepaliveMs), {
              status: response.status,
              headers,
            })
          }
          return new Response(output, { status: response.status, headers })
        }
        if (streaming && output) {
          headers.set('content-type', 'text/event-stream')
          headers.set('cache-control', 'no-cache')
          headers.set('x-accel-buffering', 'no')
          const frames =
            protocol === 'messages' ?
              responsesStreamToMessages(output, requestedModel)
            : responsesStreamToChat(
                output,
                requestedModel,
                record(body.stream_options)?.include_usage === true,
              )
          return new Response(
            withSseKeepalive(sseResponseBody(frames), keepaliveMs),
            { status: 200, headers },
          )
        }
        let result: Record<string, unknown> | undefined
        try {
          result = record(
            JSON.parse(await readBoundedText(response, 16 * 1024 * 1024)),
          )
        } catch {
          result = undefined
        }
        if (!result)
          return fail(protocol, 502, 'The source returned an invalid response.')
        headers.set('content-type', 'application/json')
        return new Response(
          JSON.stringify(
            protocol === 'messages' ?
              responsesToMessagesResponse(result, requestedModel)
            : responsesToChatResponse(result, requestedModel),
          ),
          { status: 200, headers },
        )
      }
      return fail(protocol, 502, 'No enabled host in the pool succeeded.')
    })
  }
  app.onError((error, context) => {
    const protocol = isMessagesPath(context.req.path) ? 'messages' : 'responses'
    if (error instanceof HTTPException)
      return fail(protocol, error.status, error.message)
    console.error(`[ModelBridge] Request failed (${error.name}).`)
    return fail(
      protocol,
      500,
      'Gateway request failed. Check ModelBridge source status and saved credentials.',
    )
  })
  return app
}
