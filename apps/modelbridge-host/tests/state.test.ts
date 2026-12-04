import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { defaultDataDir, defaultHostPort, HostStateStore } from '../src/state'

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mbh-state-'))
}

describe('HostStateStore', () => {
  test('initializes stable tunnelId, default port, and persisted mbh_ API key', () => {
    const dir = tempDir()
    try {
      const first = HostStateStore.open(dir)
      const initialKey = first.apiKey()
      const initialTunnelId = first.get().tunnelId

      expect(first.get().port).toBe(defaultHostPort)
      expect(initialTunnelId).toMatch(/^modelbridge-[a-f0-9]{32}$/u)
      expect(initialKey).toMatch(/^mbh_[a-f0-9]{48}$/u)
      expect(first.get().autoResumeSharing).toBe(true)
      expect(first.get().sharingWanted).toBe(false)

      const reopened = HostStateStore.open(dir)
      expect(reopened.get().tunnelId).toBe(initialTunnelId)
      expect(reopened.apiKey()).toBe(initialKey)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('rotates API key and persists the new secret across reloads', () => {
    const dir = tempDir()
    try {
      const store = HostStateStore.open(dir)
      const before = store.apiKey()
      const after = store.rotateApiKey()

      expect(after).not.toBe(before)
      expect(after).toMatch(/^mbh_[a-f0-9]{48}$/u)
      expect(store.apiKey()).toBe(after)

      const reopened = HostStateStore.open(dir)
      expect(reopened.apiKey()).toBe(after)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('respects MODELBRIDGE_HOST_DATA_DIR override', () => {
    const custom = path.join(os.tmpdir(), 'mbh-custom-profile')
    expect(defaultDataDir({ MODELBRIDGE_HOST_DATA_DIR: custom })).toBe(
      path.resolve(custom),
    )
  })
})
