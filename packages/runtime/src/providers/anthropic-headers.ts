export interface AnthropicHeaders {
  beta?: string
  version?: string
}

export function applyAnthropicHeaders(
  target: Headers,
  headers?: AnthropicHeaders,
) {
  if (headers?.beta) target.set('anthropic-beta', headers.beta)
  if (headers?.version) target.set('anthropic-version', headers.version)
}
