import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createGateway, serve, SourceService } from '@modelbridge/runtime'
import type { Source } from '@modelbridge/runtime/contracts'
import { HostStateStore } from '../src/state'

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mbh-gw-'))
}

describe('Zero-downtime API key rotation', () => {
  test('gateway accepts rotated key immediately and rejects old key without restart', async () => {
    const dir = tempDir()
    try {
      const state = HostStateStore.open(dir)
      const sources = new SourceService(
        state.get().sources,
        state.credentials,
        (next: Source[]) => state.setSources(next),
      )
      const gateway = createGateway(sources, () => state.apiKey(), true)
      const { server, port } = await new Promise<{
        server: ReturnType<typeof serve>
        port: number
      }>((resolve) => {
        const s = serve(
          { fetch: gateway.fetch, hostname: '127.0.0.1', port: 0 },
          (info) => resolve({ server: s, port: info.port }),
        )
      })
      try {
        const oldKey = state.apiKey()
        const firstRes = await fetch(`http://127.0.0.1:${port}/v1/models`, {
          headers: { Authorization: `Bearer ${oldKey}` },
        })
        expect(firstRes.status).toBe(200)

        const newKey = state.rotateApiKey()
        expect(newKey).not.toBe(oldKey)

        const staleRes = await fetch(`http://127.0.0.1:${port}/v1/models`, {
          headers: { Authorization: `Bearer ${oldKey}` },
        })
        expect(staleRes.status).toBe(401)

        const freshRes = await fetch(`http://127.0.0.1:${port}/v1/models`, {
          headers: { Authorization: `Bearer ${newKey}` },
        })
        expect(freshRes.status).toBe(200)
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
