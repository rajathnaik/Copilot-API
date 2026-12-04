export type SseJson = Record<string, unknown>
export type SseRewrite = 'unchanged' | 'changed' | 'drop'

export const defaultSseKeepaliveMs = 15_000
const keepaliveFrame = new TextEncoder().encode(': keepalive\n\n')

// Emits periodic SSE comment frames whenever an event stream sits quiet at an
// event boundary (start of stream or after a blank-line terminator). This keeps
// reverse proxies like Dev Tunnels from cutting off long silent thinking pauses
// at their idle timeout without ever splitting an in-flight SSE line or event.
export function withSseKeepalive(
  body: ReadableStream<Uint8Array>,
  intervalMs = defaultSseKeepaliveMs,
): ReadableStream<Uint8Array> {
  if (!(intervalMs > 0 && Number.isFinite(intervalMs))) return body
  const reader = body.getReader()
  let pending: ReturnType<typeof reader.read> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let cancelled = false
  let trailingNewlines = 2
  let endsWithCr = false

  const clear = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const trackBoundary = (chunk: Uint8Array) => {
    for (const byte of chunk) {
      if (byte === 0x0a) {
        trailingNewlines = Math.min(2, trailingNewlines + 1)
        endsWithCr = false
      } else if (byte === 0x0d) {
        endsWithCr = true
      } else {
        trailingNewlines = 0
        endsWithCr = false
      }
    }
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const read = pending ?? reader.read()
      if (!pending) {
        pending = read
        read.catch(() => {})
      }
      const atBoundary = trailingNewlines >= 2 && !endsWithCr
      if (!atBoundary) {
        pending = undefined
        const next = await read
        if (cancelled) return
        if (next.done) {
          controller.close()
          return
        }
        trackBoundary(next.value)
        controller.enqueue(next.value)
        return
      }
      const tick = new Promise<'keepalive'>((resolve) => {
        timer = setTimeout(() => {
          timer = undefined
          resolve('keepalive')
        }, intervalMs)
      })
      try {
        const outcome = await Promise.race([
          read.then((result) => ({ kind: 'read' as const, result })),
          tick.then(() => ({ kind: 'keepalive' as const })),
        ])
        if (cancelled) return
        if (outcome.kind === 'keepalive') {
          controller.enqueue(keepaliveFrame)
          return
        }
        pending = undefined
        if (outcome.result.done) {
          controller.close()
          return
        }
        trackBoundary(outcome.result.value)
        controller.enqueue(outcome.result.value)
      } catch (error) {
        pending = undefined
        if (cancelled) return
        throw error
      } finally {
        clear()
      }
    },
    async cancel(reason) {
      cancelled = true
      clear()
      pending = undefined
      await reader.cancel(reason)
    },
  })
}

function isRecord(value: unknown): value is SseJson {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function rewriteLine(
  line: string,
  rewrite: (event: SseJson) => SseRewrite,
): string | null {
  const carriage = line.endsWith('\r') ? '\r' : ''
  const content = carriage ? line.slice(0, -1) : line
  if (!content.startsWith('data:')) return line
  const data = content.slice(5).trimStart()
  if (!data.startsWith('{')) return line
  let event: unknown
  try {
    event = JSON.parse(data)
  } catch {
    return line
  }
  if (!isRecord(event)) return line
  const outcome = rewrite(event)
  if (outcome === 'drop') return null
  if (outcome === 'unchanged') return line
  return `data: ${JSON.stringify(event)}${carriage}`
}

// Rewrites the JSON `data:` lines of an event stream one line at a time.
// Other lines and unchanged events pass through byte for byte; a dropped
// event leaves only its blank separator, which clients ignore.
export function rewriteSseJson(
  body: ReadableStream<Uint8Array>,
  rewrite: (event: SseJson) => SseRewrite,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let pending = ''
  const write = (lines: string[]) =>
    lines
      .map((line) => rewriteLine(line, rewrite))
      .filter((line): line is string => line !== null)
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        pending += decoder.decode(chunk, { stream: true })
        const lines = pending.split('\n')
        pending = lines.pop() ?? ''
        const output = write(lines)
        if (output.length)
          controller.enqueue(encoder.encode(output.join('\n') + '\n'))
      },
      flush(controller) {
        pending += decoder.decode()
        if (!pending) return
        const [line] = write([pending])
        if (line !== undefined) controller.enqueue(encoder.encode(line))
      },
    }),
  )
}
