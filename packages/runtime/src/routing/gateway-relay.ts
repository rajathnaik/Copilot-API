import type { Protocol } from '../contracts'
import { record, sseResponseBody } from '../adapters/json'
import {
  responsesStreamToChat,
  responsesToChatResponse,
} from '../adapters/chat-completions'
import {
  responsesStreamToMessages,
  responsesToMessagesResponse,
} from '../adapters/anthropic-messages'
import { readBoundedText } from '../sources/source-service'
import { withSseKeepalive } from './sse-lines'
import { stabilizeResponseItemIds } from './stable-item-ids'
import { fail, type RouteMode } from './gateway-http'

export interface SuccessfulRelay {
  response: Response
  headers: Headers
  mode: RouteMode
  protocol: Protocol
  upstreamProtocol: Protocol
  requestedModel: string
  body: Record<string, unknown>
  keepaliveMs: number
}

// Returns a successful upstream answer to the client: unchanged when the
// route speaks the client's protocol, otherwise translated from Responses.
export async function relaySuccess(relay: SuccessfulRelay): Promise<Response> {
  const { response, headers, mode, protocol, requestedModel } = relay
  const streaming =
    !!response.body
    && (response.headers.get('content-type') ?? '').includes(
      'text/event-stream',
    )
  const output =
    streaming && response.body && relay.upstreamProtocol === 'responses' ?
      stabilizeResponseItemIds(response.body)
    : response.body
  if (mode !== 'hub') {
    if (streaming && output) {
      headers.set('cache-control', 'no-cache')
      headers.set('x-accel-buffering', 'no')
      return new Response(withSseKeepalive(output, relay.keepaliveMs), {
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
          record(relay.body.stream_options)?.include_usage === true,
        )
    return new Response(
      withSseKeepalive(sseResponseBody(frames), relay.keepaliveMs),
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
