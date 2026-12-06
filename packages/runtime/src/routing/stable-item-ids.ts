// Copilot encrypts every Responses stream item id with a fresh nonce, so one
// item arrives under a different id in each event. Clients that key items by
// id (such as the Codex desktop app) then render a message twice: once from
// its streamed text and again from its completed item. Every event for an
// output index therefore reuses the id from that index's first event.
import { rewriteSseJson } from './sse-lines'

type Json = Record<string, unknown>

const terminalTypes = new Set([
  'response.completed',
  'response.incomplete',
  'response.failed',
])

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stabilize(event: Json, ids: Map<number, string>): boolean {
  let changed = false
  const index = event.output_index
  if (typeof index === 'number') {
    const holder =
      isRecord(event.item) && typeof event.item.id === 'string' ? event.item
      : typeof event.item_id === 'string' ? event
      : undefined
    const key = holder === event ? 'item_id' : 'id'
    const id = holder?.[key]
    if (holder && typeof id === 'string') {
      const stable = ids.get(index)
      if (stable === undefined) ids.set(index, id)
      else if (stable !== id) {
        holder[key] = stable
        changed = true
      }
    }
  }
  if (
    typeof event.type === 'string'
    && terminalTypes.has(event.type)
    && isRecord(event.response)
    && Array.isArray(event.response.output)
  ) {
    for (const [position, item] of event.response.output.entries()) {
      const stable = ids.get(position)
      if (
        stable !== undefined
        && isRecord(item)
        && typeof item.id === 'string'
        && item.id !== stable
      ) {
        item.id = stable
        changed = true
      }
    }
  }
  return changed
}

export function stabilizeResponseItemIds(
  body: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const ids = new Map<number, string>()
  return rewriteSseJson(body, (event) =>
    stabilize(event, ids) ? 'changed' : 'unchanged',
  )
}

/**
 * Copilot checks a replayed reasoning item's id against the one sealed in its
 * `encrypted_content`, but clients cannot be relied on to keep that id: VS
 * Code's custom endpoints replace it with their own `rs_byok_*` ids, and the
 * streamed id above is the first event's rather than the sealed one. The
 * encrypted payload alone identifies the item (Codex already omits the id), so
 * replayed encrypted reasoning is forwarded without it.
 */
export function withoutReplayedReasoningIds(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const input = payload.input
  if (!Array.isArray(input)) return payload
  let changed = false
  const next = input.map((item: unknown) => {
    if (
      !isRecord(item)
      || item.type !== 'reasoning'
      || !('id' in item)
      || typeof item.encrypted_content !== 'string'
      || !item.encrypted_content
    )
      return item
    changed = true
    const { id: _id, ...rest } = item
    return rest
  })
  return changed ? { ...payload, input: next } : payload
}
