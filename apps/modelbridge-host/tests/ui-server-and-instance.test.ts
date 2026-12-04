import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { HostRuntime } from '../src/host-runtime'
import {
  handOffToRunningInstance,
  readInstanceRecord,
  removeInstanceRecord,
  writeInstanceRecord,
} from '../src/single-instance'
import { startUiServer } from '../src/ui-server'

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mbh-ui-'))
}

describe('UiServer and single-instance handoff', () => {
  test('enforces token auth, origin checks, key rotation, and focus handoff', async () => {
    const dir = tempDir()
    const runtime = new HostRuntime({ dataDir: dir })
    let focusCount = 0
    const server = await startUiServer({
      runtime,
      onFocus: () => {
        focusCount += 1
      },
    })
    try {
      // Unauthenticated ping and state requests are blocked
      const unauthPing = await fetch(`http://127.0.0.1:${server.port}/api/ping`)
      expect(unauthPing.status).toBe(401)
      const unauthRes = await fetch(`http://127.0.0.1:${server.port}/api/state`)
      expect(unauthRes.status).toBe(401)

      // Bearer-authenticated ping works for single-instance detection
      const pingRes = await fetch(`http://127.0.0.1:${server.port}/api/ping`, {
        headers: { Authorization: `Bearer ${server.token}` },
      })
      expect(pingRes.status).toBe(200)
      const pingJson = (await pingRes.json()) as { ok: boolean; pid: number }
      expect(pingJson.ok).toBe(true)
      expect(pingJson.pid).toBe(process.pid)

      // Launch URL sets HttpOnly cookie and redirects to /
      const bootRes = await fetch(server.launchUrl, { redirect: 'manual' })
      expect(bootRes.status).toBe(302)
      const setCookie = bootRes.headers.get('set-cookie') ?? ''
      expect(setCookie).toContain('HttpOnly')
      expect(setCookie).toContain('SameSite=Strict')
      const cookiePair = setCookie.split(';')[0]

      // Cross-origin requests are blocked even with valid credentials
      const evilOrigin = await fetch(
        `http://127.0.0.1:${server.port}/api/state`,
        {
          headers: {
            Cookie: cookiePair,
            Origin: 'https://evil.example',
          },
        },
      )
      expect(evilOrigin.status).toBe(403)

      // Authenticated state & key rotation work via cookie
      const stateRes = await fetch(
        `http://127.0.0.1:${server.port}/api/state`,
        {
          headers: { Cookie: cookiePair },
        },
      )
      expect(stateRes.status).toBe(200)
      const initial = (await stateRes.json()) as {
        ok: boolean
        state: {
          apiKey: { value: string }
          settings: { autoResumeSharing: boolean }
        }
      }
      expect(initial.ok).toBe(true)
      expect(initial.state.apiKey.value).toMatch(/^mbh_/u)

      const rotateRes = await fetch(
        `http://127.0.0.1:${server.port}/api/key/rotate`,
        {
          method: 'POST',
          headers: { Cookie: cookiePair },
        },
      )
      expect(rotateRes.status).toBe(200)
      const rotated = (await rotateRes.json()) as {
        ok: boolean
        key: string
      }
      expect(rotated.ok).toBe(true)
      expect(rotated.key).toMatch(/^mbh_/u)
      expect(rotated.key).not.toBe(initial.state.apiKey.value)

      // Single-instance handoff detects running server and triggers onFocus
      writeInstanceRecord(dir, {
        pid: process.pid,
        port: server.port,
        token: server.token,
        startedAt: new Date().toISOString(),
      })
      expect(readInstanceRecord(dir)?.port).toBe(server.port)
      const handedOff = await handOffToRunningInstance(dir, { focus: true })
      expect(handedOff).toBe(true)
      expect(focusCount).toBe(1)

      removeInstanceRecord(dir, server.token)
      expect(readInstanceRecord(dir)).toBeNull()
    } finally {
      await server.close()
      await runtime.dispose()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('ignores stale instance.json pointing to an unused port', async () => {
    const dir = tempDir()
    try {
      writeInstanceRecord(dir, {
        pid: 999_999,
        port: 1,
        token: 'stale-token',
        startedAt: new Date().toISOString(),
      })
      const handedOff = await handOffToRunningInstance(dir, { focus: true })
      expect(handedOff).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
