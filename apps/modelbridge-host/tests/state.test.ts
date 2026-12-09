import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  defaultWindowsInstallRoot,
  launcherScriptEnvVar,
  resolvePortableRootDir,
} from '../src/paths'
import { defaultDataDir, defaultHostPort, HostStateStore } from '../src/state'
import { uiProfileDir } from '../src/window-launcher'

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

  test('resolves portable <host-folder>/data for bundle scripts, launcher env, and compiled exe', () => {
    const bundleRoot = path.join(os.tmpdir(), 'mbh-portable-root')
    const launcherScript = path.join(bundleRoot, 'host-launcher.mjs')
    const hostScript = path.join(bundleRoot, 'modelbridge-host.mjs')
    const compiledExe = path.join(bundleRoot, 'ModelBridgeHost.exe')

    expect(
      resolvePortableRootDir(
        { [launcherScriptEnvVar]: launcherScript },
        ['node.exe', 'other.js'],
        'C:\\Program Files\\nodejs\\node.exe',
      ),
    ).toBe(path.resolve(bundleRoot))

    expect(
      defaultDataDir(
        {},
        ['node.exe', hostScript],
        'C:\\Program Files\\nodejs\\node.exe',
      ),
    ).toBe(path.join(path.resolve(bundleRoot), 'data'))

    expect(defaultDataDir({}, [compiledExe], compiledExe)).toBe(
      path.join(path.resolve(bundleRoot), 'data'),
    )

    if (process.platform === 'win32') {
      expect(
        defaultDataDir(
          {},
          ['bun.exe', 'src/main.ts'],
          'C:\\Users\\test\\.bun\\bin\\bun.exe',
        ),
      ).toBe(path.join(defaultWindowsInstallRoot, 'data'))
    }
  })

  test('places Edge UI profile inside the active host data directory', () => {
    const custom = path.join(os.tmpdir(), 'mbh-ui-data')
    expect(uiProfileDir(custom)).toBe(
      path.join(path.resolve(custom), 'ui-profile'),
    )
  })
})
