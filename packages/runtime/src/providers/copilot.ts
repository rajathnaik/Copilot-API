import { createHash, randomUUID } from 'node:crypto'
import {
  applyAnthropicHeaders,
  type AnthropicHeaders,
} from './anthropic-headers'
import { z } from 'zod'
import { events } from 'fetch-event-stream'
import {
  decodeMessagesCompaction,
  encodeMessagesCompaction,
  findWebSearchTool,
  MESSAGES_COMPACTION_PROMPT,
  translateResponsesToMessages,
  translateAnthropicToResponses,
  ResponsesMessagesTranslationError,
  type ResponsesToMessagesTranslation,
} from './copilot-compatibility/messages-translation'
import { translateMessagesStream } from './copilot-compatibility/messages-stream-translation'
import { requestContext } from './copilot-compatibility/context'
import {
  prepareNativeResponsesInput,
  withoutReplayedThinking,
} from './copilot-compatibility/cross-model-history'
import {
  prepareNativeToolSearchRequest,
  rewriteNativeToolSearchResult,
  rewriteNativeToolSearchStream,
  type NativeToolSearchBridge,
} from './copilot-compatibility/tool-search-bridge'
import type {
  AnthropicMessagesPayload,
  AnthropicResponse,
} from './copilot-compatibility/anthropic'
import type {
  ResponseInputItem,
  ResponseStreamEvent,
} from './copilot-compatibility/responses'
import { normalizeCopilotRequest } from './copilot-compatibility/request-normalization'
import {
  nativeChatPayload,
  nativeInitiatorIsAgent,
  nativeMessagesPayload,
} from './copilot-compatibility/native-requests'
import { rewriteSseJson } from '../routing/sse-lines'
import {
  collectResponse,
  extractWebSearchResult,
  proxyWebSearch,
  WebSearchResultCache,
  type WebSearchOutcome,
  type WebSearchRound,
} from './copilot-compatibility/web-search-proxy'
import type { Credentials, Protocol, Source } from '../contracts'
import {
  protocolSchema,
  reasoningEffortSchema,
  webSearchModel,
} from '../contracts'
import { resolveSupportedReasoningEffort } from './copilot-compatibility/reasoning-effort'
import { translateToOpenAI } from './copilot-compatibility/chat-translation'
import {
  chatAsMessages,
  decodeChatResponse,
} from './copilot-compatibility/chat-bridge'
import { readBoundedText, type SourceFetch } from '../sources/source-service'
import { withStreamTimeouts } from '../sources/stream-timeouts'
import {
  meteredFetch,
  type UpstreamPurpose,
  type UsageReporter,
} from '../usage/usage-meter'

// Direct protocol retained from the inherited Copilot API integration.
const clientId = 'Iv1.b507a08c87ecfe98'
const userAgent = 'GitHubCopilotChat/0.67.0'
const editorVersion = '1.139.1'
const deviceSchema = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.string().url(),
  expires_in: z.number().int().positive(),
  interval: z.number().int().positive(),
})
const tokenSchema = z.object({
  token: z.string().min(1),
  refresh_in: z.number().positive(),
  expires_at: z.number().positive(),
  endpoints: z.object({ api: z.string().url().optional() }).optional(),
})
const catalogSchema = z.object({
  data: z
    .array(
      z.object({
        id: z.string().min(1).max(512),
        name: z.string().optional(),
        model_picker_enabled: z.boolean().optional(),
        supported_endpoints: z.array(z.string()).optional(),
        policy: z.object({ state: z.string() }).optional(),
        billing: z
          .object({
            is_premium: z.boolean().optional(),
            multiplier: z.number().nonnegative().max(1000).optional(),
          })
          .passthrough()
          .optional(),
        capabilities: z
          .object({
            type: z.string().optional(),
            supports: z
              .object({
                tool_calls: z.boolean().optional(),
                parallel_tool_calls: z.boolean().optional(),
                vision: z.boolean().optional(),
                reasoning_effort: z.array(z.string()).optional(),
              })
              .optional(),
            limits: z
              .object({
                max_context_window_tokens: z
                  .number()
                  .int()
                  .positive()
                  .max(2_000_000)
                  .optional(),
                max_output_tokens: z
                  .number()
                  .int()
                  .positive()
                  .max(2_000_000)
                  .optional(),
                vision: z
                  .object({
                    max_prompt_image_size: z
                      .number()
                      .int()
                      .positive()
                      .optional(),
                  })
                  .passthrough()
                  .optional(),
              })
              .optional(),
          })
          .optional(),
      }),
    )
    .min(1),
})
type CopilotToken = z.infer<typeof tokenSchema> & {
  refreshAt: number
  api: string
}
const quotaDetailSchema = z
  .object({
    entitlement: z.number().optional(),
    remaining: z.number().optional(),
    quota_remaining: z.number().optional(),
    credits_used: z.number().nonnegative().optional(),
    percent_remaining: z.number().optional(),
    unlimited: z.boolean().optional(),
    overage_count: z.number().optional(),
    overage_permitted: z.boolean().optional(),
  })
  .passthrough()
const quotaSchema = z
  .object({
    login: z.string().optional(),
    copilot_plan: z.string().optional(),
    quota_reset_date: z.string().optional(),
    quota_reset_date_utc: z.string().optional(),
    token_based_billing: z.boolean().optional(),
    quota_snapshots: z
      .object({
        premium_interactions: quotaDetailSchema.optional(),
        chat: quotaDetailSchema.optional(),
        completions: quotaDetailSchema.optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough()

export interface CopilotQuotaDetail {
  entitlement: number | null
  remaining: number | null
  percentRemaining: number | null
  unlimited: boolean
  overageCount: number
  overagePermitted: boolean
  creditsUsed: number | null
}

export interface CopilotQuota {
  login: string | null
  plan: string | null
  resetDate: string | null
  checkedAt: number
  premium: CopilotQuotaDetail | null
  chat: CopilotQuotaDetail | null
  completions: CopilotQuotaDetail | null
  tokenBasedBilling: boolean
}

function quotaDetail(
  value: z.infer<typeof quotaDetailSchema> | undefined,
): CopilotQuotaDetail | null {
  if (!value) return null
  return {
    entitlement: value.entitlement ?? null,
    remaining: value.remaining ?? value.quota_remaining ?? null,
    percentRemaining: value.percent_remaining ?? null,
    unlimited: value.unlimited ?? false,
    overageCount: value.overage_count ?? 0,
    overagePermitted: value.overage_permitted ?? false,
    creditsUsed: value.credits_used ?? null,
  }
}

export interface CopilotLogin {
  url: string
  code: string
  expiresAt: number
}

function apiUrl(value: string): string {
  const url = new URL(value)
  if (
    url.protocol !== 'https:'
    || url.username
    || url.password
    || url.search
    || url.hash
    || !(
      url.hostname === 'api.githubcopilot.com'
      || /^api\.(?:individual|business|enterprise)\.githubcopilot\.com$/u.test(
        url.hostname,
      )
    )
  )
    throw new Error(
      'Copilot token exchange returned an unexpected service endpoint. Credentials were not forwarded.',
    )
  if (url.pathname !== '/')
    throw new Error('Copilot service endpoint must not include a path.')
  return url.origin
}

export class CopilotProvider {
  private readonly tokens = new Map<string, CopilotToken>()
  private readonly refreshing = new Map<string, Promise<CopilotToken>>()
  private readonly deviceId = randomUUID()
  private readonly sessionId = randomUUID()
  private readonly searchResults: WebSearchResultCache
  // Plain-text summaries of GPT compactions, reused while a Claude model
  // continues the same compacted conversation.
  private readonly handoffs: WebSearchResultCache
  private readonly quotas = new Map<string, CopilotQuota>()
  // Model requests may stream for as long as they keep producing output.
  private readonly upstream: SourceFetch

  constructor(
    private readonly credentials: Credentials,
    private readonly fetcher: SourceFetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly sleep: (
      ms: number,
      signal: AbortSignal,
    ) => Promise<void> = (ms, signal) =>
      new Promise((resolve, reject) => {
        signal.throwIfAborted()
        const abort = () => {
          clearTimeout(timer)
          const reason: unknown = signal.reason
          reject(
            reason instanceof Error ? reason : (
              new Error('Copilot operation was cancelled.')
            ),
          )
        }
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', abort)
          resolve()
        }, ms)
        signal.addEventListener('abort', abort, { once: true })
      }),
    private readonly requestTimeout = 120_000,
    idleTimeout = 300_000,
  ) {
    this.upstream = withStreamTimeouts(fetcher, {
      headers: requestTimeout,
      idle: idleTimeout,
    })
    this.searchResults = new WebSearchResultCache(now)
    this.handoffs = new WebSearchResultCache(now, 50)
  }

  private async json(url: string, init: RequestInit): Promise<unknown> {
    const response = await this.fetcher(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.any([
        init.signal ?? new AbortController().signal,
        AbortSignal.timeout(30_000),
      ]),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(
        `Copilot returned HTTP ${response.status}. Check sign-in, subscription entitlement and network access.`,
      )
    }
    return JSON.parse(
      await readBoundedText(response, 4 * 1024 * 1024),
    ) as unknown
  }

  async beginLogin(signal: AbortSignal) {
    const device = deviceSchema.parse(
      await this.json('https://github.com/login/device/code', {
        method: 'POST',
        signal,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ client_id: clientId, scope: 'read:user' }),
      }),
    )
    if (device.verification_uri !== 'https://github.com/login/device')
      throw new Error('GitHub returned an unexpected sign-in URL.')
    const expiresAt = this.now() + device.expires_in * 1000
    return {
      login: {
        url: device.verification_uri,
        code: device.user_code,
        expiresAt,
      },
      complete: async () => {
        let interval = device.interval
        while (this.now() < expiresAt) {
          signal.throwIfAborted()
          await this.sleep((interval + 1) * 1000, signal)
          if (this.now() >= expiresAt) break
          const result = z
            .object({
              access_token: z.string().min(1).optional(),
              error: z.string().optional(),
              error_description: z.string().optional(),
              interval: z.number().positive().optional(),
            })
            .parse(
              await this.json('https://github.com/login/oauth/access_token', {
                method: 'POST',
                signal,
                headers: {
                  Accept: 'application/json',
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                  client_id: clientId,
                  device_code: device.device_code,
                  grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
                }),
              }),
            )
          if (result.access_token) return result.access_token
          if (result.error === 'slow_down')
            interval = Math.max(interval + 5, result.interval ?? 0)
          else if (result.error !== 'authorization_pending')
            throw new Error(
              `GitHub sign-in failed: ${result.error_description ?? result.error ?? 'No access token returned.'}`,
            )
        }
        throw new Error('GitHub sign-in expired. Start Copilot sign-in again.')
      },
    }
  }

  private async exchange(
    githubToken: string,
    signal?: AbortSignal,
  ): Promise<CopilotToken> {
    const token = tokenSchema.parse(
      await this.json('https://api.github.com/copilot_internal/v2/token', {
        signal,
        headers: {
          authorization: `token ${githubToken}`,
          'user-agent': userAgent,
          'x-github-api-version': '2025-04-01',
          'x-vscode-user-agent-library-version': 'electron-fetch',
        },
      }),
    )
    return {
      ...token,
      api: apiUrl(token.endpoints?.api ?? 'https://api.githubcopilot.com'),
      refreshAt: this.now() + Math.max(1000, token.refresh_in * 1000 - 60_000),
    }
  }

  private async token(id: string): Promise<CopilotToken> {
    const existing = this.tokens.get(id)
    if (
      existing
      && Math.min(existing.refreshAt, existing.expires_at * 1000 - 60_000)
        > this.now()
    )
      return existing
    const pending = this.refreshing.get(id)
    if (pending) return pending
    const operation = this.exchange(this.credentials.get(id)).then((value) => {
      this.tokens.set(id, value)
      return value
    })
    this.refreshing.set(id, operation)
    try {
      return await operation
    } finally {
      this.refreshing.delete(id)
    }
  }

  private headers(
    token: CopilotToken,
    discovery = false,
    conversation?: string,
  ): Headers {
    const requestId = randomUUID()
    return new Headers({
      Authorization: `Bearer ${token.token}`,
      'content-type': 'application/json',
      'copilot-integration-id': 'vscode-chat',
      'editor-device-id': this.deviceId,
      'editor-version': `vscode/${editorVersion}`,
      'editor-plugin-version': 'copilot-chat/0.67.0',
      'user-agent': userAgent,
      'openai-intent': 'conversation-agent',
      'x-github-api-version': '2026-08-01',
      'x-vscode-user-agent-library-version': 'electron-fetch',
      'x-request-id': requestId,
      'x-agent-task-id': conversation ?? requestId,
      'x-interaction-id': conversation ?? requestId,
      'x-interaction-type': discovery ? 'model-access' : 'conversation-agent',
      'vscode-sessionid': this.sessionId,
    })
  }

  private async catalog(token: CopilotToken, signal?: AbortSignal) {
    const catalog = catalogSchema.parse(
      await this.json(`${token.api}/models`, {
        headers: this.headers(token, true),
        signal,
      }),
    )
    const models: Source['models'] = []
    for (const model of catalog.data) {
      if (
        model.capabilities?.type === 'embeddings'
        || model.policy?.state === 'disabled'
      )
        continue
      const endpoints = model.supported_endpoints ?? ['/chat/completions']
      const accepted = new Set<Protocol>()
      for (const item of endpoints) {
        if (/(?:^|\/)responses$/u.test(item)) accepted.add('responses')
        else if (/(?:^|\/)messages$/u.test(item)) accepted.add('messages')
        else if (/chat\/completions$/u.test(item))
          accepted.add('chat-completions')
      }
      const protocol: Protocol | undefined =
        accepted.has('responses') ? 'responses'
        : accepted.has('messages') ? 'messages'
        : accepted.has('chat-completions') ? 'chat-completions'
        : undefined
      if (!protocol) continue
      models.push({
        id: model.id,
        name: model.name || model.id,
        protocol: 'responses',
        upstreamProtocol: protocol,
        nativeProtocols: protocolSchema.options.filter((item) =>
          accepted.has(item),
        ),
        reasoningEfforts:
          model.capabilities?.supports?.reasoning_effort?.flatMap((value) => {
            const effort = reasoningEffortSchema.safeParse(value)
            return effort.success ? [effort.data] : []
          }),
        supportsTools: model.capabilities?.supports?.tool_calls,
        supportsParallelToolCalls:
          model.capabilities?.supports?.parallel_tool_calls,
        inputModalities:
          (
            model.capabilities?.supports?.vision
            || model.capabilities?.limits?.vision
          ) ?
            ['text', 'image']
          : ['text'],
        contextWindow: model.capabilities?.limits?.max_context_window_tokens,
        maxOutputTokens: model.capabilities?.limits?.max_output_tokens,
        maxImageBytes:
          model.capabilities?.limits?.vision?.max_prompt_image_size,
        premiumMultiplier:
          model.billing?.multiplier
          ?? (model.billing?.is_premium === false ? 0 : undefined),
        ...(model.model_picker_enabled !== undefined && {
          pickerEnabled: model.model_picker_enabled,
        }),
      })
    }
    if (!models.length)
      throw new Error(
        'Copilot discovery returned no enabled inference models with supported endpoints.',
      )
    if (new Set(models.map((model) => model.id)).size !== models.length)
      throw new Error('Copilot discovery returned duplicate model identities.')
    return { baseUrl: `${token.api}/v1`, models }
  }

  async discover(githubToken: string, signal?: AbortSignal) {
    return this.catalog(await this.exchange(githubToken, signal), signal)
  }

  // Identifies the GitHub account behind a sign-in so one subscription maps
  // to one source. Returns null when GitHub cannot be reached.
  async account(githubToken: string, signal?: AbortSignal) {
    try {
      const value = z
        .object({ login: z.string().trim().min(1).max(100) })
        .parse(
          await this.json('https://api.github.com/user', {
            signal,
            headers: {
              Accept: 'application/json',
              authorization: `token ${githubToken}`,
              'user-agent': userAgent,
            },
          }),
        )
      return value.login.toLowerCase()
    } catch {
      signal?.throwIfAborted()
      return null
    }
  }

  forget(id: string) {
    this.tokens.delete(id)
    this.quotas.delete(id)
  }

  async refresh(id: string) {
    this.tokens.delete(id)
    return this.catalog(await this.token(id))
  }

  // Reads the subscription's premium-request allowance and reset date.
  // Results are cached for a minute unless a refresh is requested.
  async quota(id: string, refresh = false): Promise<CopilotQuota> {
    const cached = this.quotas.get(id)
    if (cached && !refresh && this.now() - cached.checkedAt < 60_000)
      return cached
    const value = quotaSchema.parse(
      await this.json('https://api.github.com/copilot_internal/user', {
        headers: {
          Accept: 'application/json',
          authorization: `token ${this.credentials.get(id)}`,
          'editor-version': `vscode/${editorVersion}`,
          'editor-plugin-version': 'copilot-chat/0.67.0',
          'user-agent': userAgent,
          'x-github-api-version': '2025-04-01',
          'x-vscode-user-agent-library-version': 'electron-fetch',
        },
      }),
    )
    const quota: CopilotQuota = {
      login: value.login ?? null,
      plan: value.copilot_plan ?? null,
      resetDate: value.quota_reset_date_utc ?? value.quota_reset_date ?? null,
      checkedAt: this.now(),
      premium: quotaDetail(value.quota_snapshots?.premium_interactions),
      chat: quotaDetail(value.quota_snapshots?.chat),
      completions: quotaDetail(value.quota_snapshots?.completions),
      tokenBasedBilling: value.token_based_billing ?? false,
    }
    this.quotas.set(id, quota)
    return quota
  }

  // Chat Completions and Messages requests for a model Copilot serves on that
  // endpoint go straight through, without the Responses translation.
  async forwardNative(
    source: Source,
    protocol: 'chat-completions' | 'messages',
    body: Record<string, unknown>,
    signal: AbortSignal,
    conversation?: string,
    report?: UsageReporter,
    messageHeaders?: AnthropicHeaders,
  ): Promise<Response> {
    const token = await this.token(source.id)
    const model = source.models.find((item) => item.id === body.model)
    const prepared =
      protocol === 'messages' ?
        { payload: nativeMessagesPayload(body), usage: true }
      : nativeChatPayload(body, model?.reasoningEfforts)
    const { payload } = prepared
    const agent = nativeInitiatorIsAgent(protocol, payload)
    const sendNative = (nextPayload: Record<string, unknown>) => {
      const nextSerialized = JSON.stringify(nextPayload)
      const headers = this.headers(token, false, conversation)
      if (protocol === 'messages')
        applyAnthropicHeaders(headers, messageHeaders)
      headers.set('x-initiator', agent ? 'agent' : 'user')
      if (/"type":"(?:image_url|image)"/u.test(nextSerialized))
        headers.set('copilot-vision-request', 'true')
      return meteredFetch(
        this.upstream,
        `${token.api}${protocol === 'messages' ? '/v1/messages' : '/chat/completions'}`,
        {
          method: 'POST',
          headers,
          body: nextSerialized,
          redirect: 'error',
          signal,
        },
        report,
        {
          model: typeof body.model === 'string' ? body.model : 'unknown',
          purpose: 'request',
          client: signal,
          initiator: agent ? 'agent' : 'user',
          premium: agent ? 0 : (model?.premiumMultiplier ?? null),
        },
        this.now,
      )
    }
    let response = await sendNative(payload)
    if (protocol === 'messages' && response.status === 400) {
      const unthought = withoutReplayedThinking(
        payload as unknown as AnthropicMessagesPayload,
      )
      if (unthought && /signature/iu.test(await response.clone().text())) {
        await response.body?.cancel()
        response = await sendNative(
          unthought as unknown as Record<string, unknown>,
        )
      }
    }
    if (!response.ok) return this.failure(source.id, token, response)
    if (prepared.usage || !response.body || payload.stream !== true)
      return response
    // Usage is always requested so the meter can count the tokens; clients
    // that did not ask for it get the stream they expect.
    return new Response(
      rewriteSseJson(response.body, (event) => {
        if (!('usage' in event)) return 'unchanged'
        if (Array.isArray(event.choices) && !event.choices.length) return 'drop'
        delete event.usage
        return 'changed'
      }),
      { status: response.status, headers: response.headers },
    )
  }

  // `signal` is the client's connection; each upstream request adds its own
  // start and idle limits so multi-request web-search turns are not cut
  // short. `report`
  // receives the usage of every upstream request, including searches.
  async forward(
    source: Source,
    protocol: Protocol,
    body: Record<string, unknown>,
    signal: AbortSignal,
    conversation?: string,
    report?: UsageReporter,
  ): Promise<Response> {
    const token = await this.token(source.id)
    const payload = { ...body }
    const model = source.models.find((item) => item.id === body.model)
    normalizeCopilotRequest(payload, model?.maxImageBytes)
    const input = payload.input
    const last: unknown = Array.isArray(input) ? input.at(-1) : undefined
    const initiator =
      last && typeof last === 'object' ?
        !('role' in last)
        || !last.role
        || (typeof last.role === 'string'
          && last.role.toLowerCase() === 'assistant')
      : false
    const reasoning = payload.reasoning
    if (
      reasoning
      && typeof reasoning === 'object'
      && 'effort' in reasoning
      && typeof reasoning.effort === 'string'
    ) {
      const effort = resolveSupportedReasoningEffort(
        reasoning.effort,
        model?.reasoningEfforts,
      )
      if (effort) payload.reasoning = { ...reasoning, effort }
    }
    delete payload.service_tier
    const endpoint =
      protocol === 'messages' ? '/v1/messages'
      : protocol === 'chat-completions' ? '/chat/completions'
      : '/responses'
    const vision = JSON.stringify(payload).includes('"input_image"')
    const modelId = typeof body.model === 'string' ? body.model : 'unknown'
    const post = (
      upstream: unknown,
      agent: boolean,
      purpose: UpstreamPurpose,
    ) => {
      const headers = this.headers(token, false, conversation)
      headers.set('x-initiator', agent ? 'agent' : 'user')
      if (vision) headers.set('copilot-vision-request', 'true')
      return meteredFetch(
        this.upstream,
        `${token.api}${endpoint}`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(upstream),
          redirect: 'error',
          signal,
        },
        report,
        {
          model: modelId,
          purpose,
          client: signal,
          initiator: agent ? 'agent' : 'user',
          // Copilot charges premium requests only for user-initiated turns.
          premium:
            agent || purpose !== 'request' ?
              0
            : (model?.premiumMultiplier ?? null),
        },
        this.now,
      )
    }
    const send = async (
      upstream: unknown,
      agent: boolean,
      purpose: UpstreamPurpose = 'request',
    ) => {
      const response = await post(upstream, agent, purpose)
      const unthought =
        protocol === 'messages' && response.status === 400 ?
          withoutReplayedThinking(upstream as AnthropicMessagesPayload)
        : undefined
      if (!unthought || !/signature/iu.test(await response.clone().text()))
        return response
      await response.body?.cancel()
      return post(unthought, agent, purpose)
    }
    if (protocol === 'responses') {
      const input = payload.input
      if (Array.isArray(input))
        payload.input = prepareNativeResponsesInput(
          input as Array<ResponseInputItem>,
        ).input
      const respond = async (
        upstream: Response,
        bridge: NativeToolSearchBridge | null,
      ) => {
        if (!upstream.ok) return this.failure(source.id, token, upstream)
        if (!bridge) return upstream
        const contentType = upstream.headers.get('content-type') ?? ''
        if (payload.stream || contentType.includes('text/event-stream')) {
          return eventStream(
            rewriteNativeToolSearchStream(events(upstream), bridge),
          )
        }
        const decoded: unknown = JSON.parse(
          await readBoundedText(upstream, 8 * 1024 * 1024),
        )
        return Response.json(rewriteNativeToolSearchResult(decoded, bridge))
      }
      const bridge = prepareNativeToolSearchRequest(payload)
      const response = await send(bridge?.payload ?? payload, initiator)
      if (response.ok || response.status !== 400 || !Array.isArray(input))
        return respond(response, bridge)
      // Reasoning from another host or earlier model cannot always be
      // verified on failover; drop earlier turns' reasoning first, and fall
      // back to dropping all replayed reasoning when a mid-tool-loop turn fails.
      const isReasoningVerificationError = (text: string) =>
        /could not be verified|invalid encrypted|encrypted_content/iu.test(text)
      const detail = await response.clone().text()
      if (!isReasoningVerificationError(detail))
        return this.failure(source.id, token, response)
      const retryEarlier = prepareNativeResponsesInput(
        input as Array<ResponseInputItem>,
        { dropEarlierReasoning: true },
      )
      const firstRetry =
        retryEarlier.changed ? retryEarlier : (
          prepareNativeResponsesInput(input as Array<ResponseInputItem>, {
            dropAllReasoning: true,
          })
        )
      if (!firstRetry.changed) return this.failure(source.id, token, response)
      await response.body?.cancel()
      const retryPayload = { ...payload, input: firstRetry.input }
      const retryBridge = prepareNativeToolSearchRequest(retryPayload)
      const second = await send(retryBridge?.payload ?? retryPayload, initiator)
      if (second.ok || second.status !== 400 || !retryEarlier.changed)
        return respond(second, retryBridge)
      const secondDetail = await second.clone().text()
      const retryAll = prepareNativeResponsesInput(
        input as Array<ResponseInputItem>,
        { dropAllReasoning: true },
      )
      if (!isReasoningVerificationError(secondDetail) || !retryAll.changed)
        return this.failure(source.id, token, second)
      await second.body?.cancel()
      const allPayload = { ...payload, input: retryAll.input }
      const allBridge = prepareNativeToolSearchRequest(allPayload)
      const third = await send(allBridge?.payload ?? allPayload, initiator)
      return respond(third, allBridge)
    }
    if (Array.isArray(payload.input))
      payload.input = await this.rehydrateCompactions(
        source,
        token,
        payload.input as Array<ResponseInputItem>,
        signal,
        report,
      )
    const translate = (value: Record<string, unknown>) =>
      requestContext.run({ sessionAffinity: conversation }, () => {
        z.object({
          model: z.string(),
          instructions: z.string().nullish(),
          input: z
            .union([z.string(), z.array(z.object({}).passthrough())])
            .optional(),
          tools: z
            .array(z.object({ type: z.string() }).passthrough())
            .nullish(),
          max_output_tokens: z.number().int().positive().nullish(),
          stream: z.boolean().nullish(),
        })
          .passthrough()
          .parse(value)
        const translation = translateResponsesToMessages(
          { ...value, model: z.string().parse(value.model) },
          {
            model: z.string().parse(value.model),
            webSearchResult: (id, query) =>
              this.searchResults.lookup(id, query),
          },
        )
        const chat =
          protocol === 'chat-completions' ?
            translateToOpenAI(translation.messagesPayload, {
              validateReasoningEffort: !!model?.reasoningEfforts?.length,
              reasoningEffortSupport: model?.reasoningEfforts,
            })
          : null
        if (chat && value.stream) chat.stream_options = { include_usage: true }
        return { translation, chat }
      })
    const first = translate(payload)
    if (findWebSearchTool(first.translation.registry))
      return this.forwardWithWebSearch(source, token, payload, signal, {
        initiator,
        translate,
        send,
        report,
      })
    const { translation, chat } = first
    const response = await send(chat ?? translation.messagesPayload, initiator)
    if (!response.ok) return this.failure(source.id, token, response)
    if (!payload.stream) {
      const decoded: unknown = JSON.parse(
        await readBoundedText(response, 8 * 1024 * 1024),
      )
      if (chat)
        return Response.json(
          translateAnthropicToResponses(
            decodeChatResponse(decoded),
            translation,
          ),
        )
      const body = z
        .custom<AnthropicResponse>((value: unknown) => {
          if (!value || typeof value !== 'object') return false
          return (
            'id' in value
            && typeof value.id === 'string'
            && 'content' in value
            && Array.isArray(value.content)
            && 'type' in value
            && value.type === 'message'
            && 'usage' in value
            && typeof value.usage === 'object'
          )
        })
        .safeParse(decoded)
      if (!body.success)
        throw new ResponsesMessagesTranslationError(
          'Copilot returned an invalid Messages response.',
          502,
        )
      return Response.json(
        translateAnthropicToResponses(body.data, translation),
      )
    }
    return eventStream(
      translateMessagesStream(
        chat ? chatAsMessages(response) : events(response),
        translation,
      ),
    )
  }

  // Messages and chat models cannot use Copilot's hosted web search, so
  // ModelBridge exposes it as a function tool and answers each call with a
  // GPT Responses search before continuing the turn.
  private async forwardWithWebSearch(
    source: Source,
    token: CopilotToken,
    payload: Record<string, unknown>,
    signal: AbortSignal,
    upstream: {
      initiator: boolean
      translate: (value: Record<string, unknown>) => {
        translation: ResponsesToMessagesTranslation
        chat: Record<string, unknown> | null
      }
      send: (
        body: unknown,
        agent: boolean,
        purpose?: UpstreamPurpose,
      ) => Promise<Response>
      report?: UsageReporter
    },
  ): Promise<Response> {
    const input: Array<ResponseInputItem> =
      typeof payload.input === 'string' ?
        [{ type: 'message', role: 'user', content: payload.input }]
      : Array.isArray(payload.input) ?
        (payload.input as Array<ResponseInputItem>)
      : []
    const round = async (
      items: Array<ResponseInputItem>,
      agent: boolean,
      purpose: UpstreamPurpose,
    ) => {
      const { translation, chat } = upstream.translate({
        ...payload,
        input: items,
        stream: true,
      })
      const response = await upstream.send(
        chat ?? translation.messagesPayload,
        agent,
        purpose,
      )
      return { response, translation, chat }
    }
    const rounds = ({
      response,
      translation,
      chat,
    }: Awaited<ReturnType<typeof round>>): WebSearchRound => ({
      events: translateMessagesStream(
        chat ? chatAsMessages(response) : events(response),
        translation,
      ),
      registry: translation.registry,
    })
    const first = await round(input, upstream.initiator, 'request')
    if (!first.response.ok)
      return this.failure(source.id, token, first.response)
    const stream = proxyWebSearch(rounds(first), {
      input,
      next: async (items) => {
        const next = await round(items, true, 'continuation')
        if (next.response.ok) return rounds(next)
        if (next.response.status === 401) this.tokens.delete(source.id)
        await next.response.body?.cancel()
        throw new Error(
          `Copilot returned HTTP ${next.response.status} while continuing after web search.`,
        )
      },
      search: (query) =>
        this.webSearch(source, token, query, signal, upstream.report),
      remember: (id, query, text) =>
        this.searchResults.remember(id, query, text),
    })
    if (payload.stream) return eventStream(stream)
    const collected = await collectResponse(stream)
    if (collected.ok && collected.result) return Response.json(collected.result)
    return Response.json(
      {
        error: {
          type: 'web_search_failed',
          message:
            collected.message
            ?? 'Copilot failed to complete the web search turn.',
        },
      },
      { status: 502 },
    )
  }

  private async webSearch(
    source: Source,
    token: CopilotToken,
    query: string,
    signal: AbortSignal,
    report?: UsageReporter,
  ): Promise<WebSearchOutcome> {
    const failed = (text: string): WebSearchOutcome => ({
      failed: true,
      text,
      sources: [],
    })
    const model = webSearchModel(source)
    if (!model)
      return failed(
        'Web search is unavailable because this Copilot subscription has no GPT Responses model with tool support.',
      )
    const effort =
      model.reasoningEfforts?.length ?
        resolveSupportedReasoningEffort('low', model.reasoningEfforts)
      : undefined
    const headers = this.headers(token, false)
    headers.set('x-initiator', 'agent')
    const deadline = this.deadline(signal)
    try {
      const response = await meteredFetch(
        this.fetcher,
        `${token.api}/responses`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model: model.id,
            instructions:
              'Search the web for the query and answer concisely with the facts found. Cite every source you used.',
            input: query,
            tools: [{ type: 'web_search', search_context_size: 'low' }],
            include: ['web_search_call.action.sources'],
            stream: true,
            store: false,
            ...(effort && { reasoning: { effort } }),
          }),
          redirect: 'error',
          signal: deadline,
        },
        report,
        {
          model: model.id,
          purpose: 'web-search',
          client: signal,
          initiator: 'agent',
          premium: 0,
        },
        this.now,
      )
      if (!response.ok) {
        if (response.status === 401) this.tokens.delete(source.id)
        await response.body?.cancel()
        return failed(
          `Web search failed because Copilot returned HTTP ${response.status} for ${model.id}.`,
        )
      }
      const items: Array<unknown> = []
      let completed: { output?: unknown; output_text?: unknown } | undefined
      for await (const message of events(response, deadline)) {
        if (!message.data || message.data === '[DONE]') continue
        const event: unknown = JSON.parse(message.data)
        if (!event || typeof event !== 'object' || !('type' in event)) continue
        if (event.type === 'response.output_item.done' && 'item' in event)
          items.push(event.item)
        if (
          event.type === 'response.completed'
          && 'response' in event
          && event.response
          && typeof event.response === 'object'
        )
          completed = event.response
      }
      const output =
        Array.isArray(completed?.output) && completed.output.length ?
          completed.output
        : items
      return extractWebSearchResult(
        output,
        typeof completed?.output_text === 'string' ? completed.output_text : '',
      )
    } catch (error) {
      // Only a client disconnect ends the turn; a slow or broken search is
      // reported to the model so it can continue without the result.
      if (signal.aborted) throw error
      return failed(
        deadline.aborted ?
          `Web search for ${model.id} timed out.`
        : `Web search failed: ${error instanceof Error ? error.message : 'unknown error'}.`,
      )
    }
  }

  // A Claude model cannot read a compaction GPT encrypted, but GPT can, so
  // ModelBridge asks a GPT model for the same handoff summary in plain text.
  private async rehydrateCompactions(
    source: Source,
    token: CopilotToken,
    input: Array<ResponseInputItem>,
    signal: AbortSignal,
    report?: UsageReporter,
  ): Promise<Array<ResponseInputItem>> {
    const output: Array<ResponseInputItem> = []
    for (const item of input) {
      const encrypted =
        item && typeof item === 'object' && item.type === 'compaction' ?
          (item as { encrypted_content?: unknown }).encrypted_content
        : undefined
      if (
        typeof encrypted !== 'string'
        || decodeMessagesCompaction(encrypted)
      ) {
        output.push(item)
        continue
      }
      const key = createHash('sha256').update(encrypted).digest('hex')
      const summary =
        this.handoffs.get(key)
        ?? (await this.summariseCompaction(source, token, item, signal, report))
      if (!summary) {
        output.push(item)
        continue
      }
      this.handoffs.set(key, summary)
      output.push({
        type: 'compaction',
        encrypted_content: encodeMessagesCompaction(summary),
      } as ResponseInputItem)
    }
    return output
  }

  private async summariseCompaction(
    source: Source,
    token: CopilotToken,
    compaction: ResponseInputItem,
    signal: AbortSignal,
    report?: UsageReporter,
  ): Promise<string | undefined> {
    const model = webSearchModel(source)
    if (!model) return undefined
    const headers = this.headers(token, false)
    headers.set('x-initiator', 'agent')
    try {
      const response = await meteredFetch(
        this.upstream,
        `${token.api}/responses`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model: model.id,
            input: [
              compaction,
              {
                type: 'message',
                role: 'user',
                content: MESSAGES_COMPACTION_PROMPT,
              },
            ],
            stream: true,
            store: false,
          }),
          redirect: 'error',
          signal,
        },
        report,
        {
          model: model.id,
          purpose: 'continuation',
          client: signal,
          initiator: 'agent',
          premium: 0,
        },
        this.now,
      )
      if (!response.ok) {
        if (response.status === 401) this.tokens.delete(source.id)
        await response.body?.cancel()
        return undefined
      }
      let text = ''
      for await (const message of events(response, signal)) {
        if (!message.data || message.data === '[DONE]') continue
        const event: unknown = JSON.parse(message.data)
        if (
          event
          && typeof event === 'object'
          && 'type' in event
          && event.type === 'response.output_text.delta'
          && 'delta' in event
          && typeof event.delta === 'string'
        )
          text += event.delta
      }
      return text.trim() || undefined
    } catch (error) {
      if (signal.aborted) throw error
      return undefined
    }
  }

  private deadline(signal: AbortSignal) {
    return AbortSignal.any([signal, AbortSignal.timeout(this.requestTimeout)])
  }

  private async failure(
    id: string,
    token: CopilotToken,
    response: Response,
  ): Promise<Response> {
    if (response.status === 401) this.tokens.delete(id)
    const text = (await readBoundedText(response, 64 * 1024))
      .split(token.token)
      .join('[redacted]')
      .split(this.credentials.get(id))
      .join('[redacted]')
    const headers = new Headers({
      'Content-Type': response.headers.get('content-type') ?? 'text/plain',
    })
    for (const name of ['retry-after', 'x-request-id']) {
      const value = response.headers.get(name)
      if (value) headers.set(name, value)
    }
    return new Response(text, { status: response.status, headers })
  }
}

function eventStream(iterator: AsyncGenerator<ResponseStreamEvent>) {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = await iterator.next()
        if (next.done) controller.close()
        else
          controller.enqueue(
            encoder.encode(
              `event: ${next.value.type}\ndata: ${JSON.stringify(next.value)}\n\n`,
            ),
          )
      },
      async cancel() {
        await iterator.return(undefined)
      },
    }),
    {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'X-Accel-Buffering': 'no',
      },
    },
  )
}
