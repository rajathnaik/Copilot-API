import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { listenGateway, type GatewayServer } from '../src/host/listen'

const fetch = () => new Response('ok')
const open: GatewayServer[] = []
// @hono/node-server swaps in its own Request/Response globals; I restore Bun's
// so later test files that use Bun.serve still get native responses.
const { Request: nativeRequest, Response: nativeResponse } = globalThis

async function close(server: GatewayServer) {
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

afterEach(async () => {
  await Promise.all(open.splice(0).map(close))
})

afterAll(() => {
  globalThis.Request = nativeRequest
  globalThis.Response = nativeResponse
})

describe('listenGateway', () => {
  test('keeps the preferred port when it is free', async () => {
    const probe = await listenGateway(fetch, 0)
    const { port } = probe
    await close(probe.server)
    const listening = await listenGateway(fetch, port, { fallback: true })
    open.push(listening.server)
    expect(listening).toMatchObject({ port, fellBack: false })
    const response = await globalThis.fetch(`http://127.0.0.1:${port}/`)
    expect(await response.text()).toBe('ok')
  })

  test('moves a sharing port that is already in use and reports it', async () => {
    const busy = await listenGateway(fetch, 0)
    open.push(busy.server)
    const listening = await listenGateway(fetch, busy.port, { fallback: true })
    open.push(listening.server)
    expect(listening.fellBack).toBe(true)
    expect(listening.port).not.toBe(busy.port)
  })

  test('fails on a busy port when clients depend on it', async () => {
    const busy = await listenGateway(fetch, 0)
    open.push(busy.server)
    let caught: unknown
    try {
      const listening = await listenGateway(fetch, busy.port)
      open.push(listening.server)
    } catch (error) {
      caught = error
    }
    expect((caught as { code?: string } | undefined)?.code).toBe('EADDRINUSE')
  })
})
