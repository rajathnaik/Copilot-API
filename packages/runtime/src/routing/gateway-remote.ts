import {
  applyAnthropicHeaders,
  type AnthropicHeaders,
} from '../providers/anthropic-headers'
import { canonicalModelId, type Protocol, type Source } from '../contracts'
import type { AnthropicMessagesPayload } from '../providers/copilot-compatibility/anthropic'
import {
  prepareNativeResponsesInput,
  withoutReplayedThinking,
} from '../providers/copilot-compatibility/cross-model-history'
import type { ResponseInputItem } from '../providers/copilot-compatibility/responses'
import {
  type SourceService,
  readBoundedText,
  sourceHeaders,
} from '../sources/source-service'
import {
  withStreamTimeouts,
  type StreamTimeouts,
} from '../sources/stream-timeouts'
import { meteredFetch, type UsageReporter } from '../usage/usage-meter'
import type { UsageApp } from '../usage/usage-ledger'
import { endpoints } from './gateway-http'

export const clientHeader = 'x-modelbridge-client'
export const appHeader = 'x-modelbridge-app'

export interface ApiSourceRequest {
  source: Source
  sourceKey: string
  upstreamProtocol: Protocol
  modelId: string
  payload: Record<string, unknown>
  messageHeaders: AnthropicHeaders | undefined
  conversation: string | undefined
  app: UsageApp
  clientName: string | undefined
  timeouts: StreamTimeouts
  signal: AbortSignal
  report: UsageReporter | undefined
}

export interface CatalogRefreshPolicy {
  now: () => number
  cooldownMs: number
  lastRefreshAt: Map<string, number>
}

export interface ApiSourceResult {
  response: Response
  // Already-read (and redacted) error text when a recovery retry was considered.
  errorText: string | null
}

function isReasoningVerificationError(text: string): boolean {
  return /could not be verified|invalid encrypted|encrypted_content/iu.test(
    text,
  )
}

// Sends a request to a remote ModelBridge host or a direct API source, with
// the two recoveries a mid-conversation host switch needs.
export async function sendToApiSource(
  sources: SourceService,
  request: ApiSourceRequest,
  refresh: CatalogRefreshPolicy,
): Promise<ApiSourceResult> {
  const { source, sourceKey, upstreamProtocol, payload, signal } = request
  let activeModelId = request.modelId
  const send = (
    targetModelId: string,
    nextPayload: Record<string, unknown>,
  ) => {
    const headers = sourceHeaders(source, upstreamProtocol, sourceKey)
    applyAnthropicHeaders(headers, request.messageHeaders)
    if (request.conversation) headers.set('session_id', request.conversation)
    if (source.kind === 'remote') {
      if (request.clientName) headers.set(clientHeader, request.clientName)
      headers.set(appHeader, request.app)
    }
    return meteredFetch(
      withStreamTimeouts(sources.fetcher, request.timeouts),
      `${source.baseUrl}/${endpoints[upstreamProtocol]}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(nextPayload),
        redirect: 'error',
        signal,
      },
      request.report,
      { model: targetModelId, purpose: 'request', client: signal },
    )
  }
  let response = await send(activeModelId, payload)
  // When a remote host is reinstalled or rotates its internal source UUID,
  // its cached remote model ID returns 404. Auto-refresh its catalog once and
  // retry with the updated model ID.
  if (
    response.status === 404
    && source.kind === 'remote'
    && !signal.aborted
    && refresh.now() - (refresh.lastRefreshAt.get(source.id) ?? -Infinity)
      >= refresh.cooldownMs
  ) {
    refresh.lastRefreshAt.set(source.id, refresh.now())
    await sources.refresh(source.id).catch(() => undefined)
    const refreshed = sources.list().find((item) => item.id === source.id)
    const targetCanonical = canonicalModelId(activeModelId)
    const updatedModel = refreshed?.models.find(
      (candidate) => canonicalModelId(candidate.id) === targetCanonical,
    )
    if (updatedModel && updatedModel.id !== activeModelId) {
      await response.body?.cancel()
      activeModelId = updatedModel.id
      payload.model = activeModelId
      response = await send(activeModelId, payload)
    }
  }
  // Cross-host failover can send thinking signatures or encrypted reasoning
  // created by another host; retry once without them so mid-conversation
  // failovers succeed even against older hosts.
  if (response.status !== 400 || source.kind !== 'remote' || signal.aborted)
    return { response, errorText: null }
  const errorText = (await readBoundedText(response, 64 * 1024))
    .split(sourceKey)
    .join('[redacted]')
  if (upstreamProtocol === 'messages' && /signature/iu.test(errorText)) {
    const unthought = withoutReplayedThinking(
      payload as unknown as AnthropicMessagesPayload,
    )
    if (unthought)
      return {
        response: await send(
          activeModelId,
          unthought as unknown as Record<string, unknown>,
        ),
        errorText: null,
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
    if (retry.changed)
      return {
        response: await send(activeModelId, { ...payload, input: retry.input }),
        errorText: null,
      }
  }
  return { response, errorText }
}
