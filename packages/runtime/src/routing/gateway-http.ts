import { anthropicErrorType } from '../adapters/anthropic-messages'
import type { Protocol } from '../contracts'

export const endpoints: Record<Protocol, string> = {
  responses: 'responses',
  messages: 'messages',
  'chat-completions': 'chat/completions',
}

// How one route serves a request: in its own protocol, natively through
// Copilot, directly through another API, or translated through Responses.
export type RouteMode = 'model' | 'native' | 'direct' | 'hub'

export function isMessagesPath(path: string): boolean {
  return /\/v1\/messages(?:\/count_tokens)?$/u.test(path)
}

// Errors use the error format of the client's protocol.
export function fail(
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
