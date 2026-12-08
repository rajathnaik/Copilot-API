import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  buildWindowsShortcutBuffer,
  createWindowsStartupManager,
  formatLauncherStartupCommand,
  formatStartupCommand,
  parseWindowsShortcutBuffer,
  startupShortcutName,
} from '../src/startup'

function tempStartupDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mbh-startup-'))
}

describe('WindowsStartupManager', () => {
  test('formats startup command with --background and optional --data-dir', () => {
    expect(formatStartupCommand('C:\\Tools\\ModelBridgeHost.exe')).toBe(
      '"C:\\Tools\\ModelBridgeHost.exe" --background',
    )
    expect(
      formatStartupCommand(
        'C:\\Tools\\ModelBridgeHost.exe',
        'D:\\Profiles\\Host',
      ),
    ).toBe(
      '"C:\\Tools\\ModelBridgeHost.exe" --background --data-dir "D:\\Profiles\\Host"',
    )
  })

  test('encodes and parses a valid MS-SHLLINK .lnk binary with target, args, and working directory', () => {
    const buffer = buildWindowsShortcutBuffer({
      targetPath: 'C:\\Program Files\\nodejs\\node.exe',
      arguments:
        '"C:\\Tools\\ModelBridgeHost-bundle\\host-launcher.mjs" start --background',
      workingDirectory: 'C:\\Tools\\ModelBridgeHost-bundle',
      description: 'ModelBridge Host',
    })
    // Header size 0x4C + CLSID {00021401-0000-0000-C000-000000000046}
    expect(buffer.readUInt32LE(0)).toBe(0x4c)
    const parsed = parseWindowsShortcutBuffer(buffer)
    expect(parsed).toEqual({
      targetPath: 'C:\\Program Files\\nodejs\\node.exe',
      arguments:
        '"C:\\Tools\\ModelBridgeHost-bundle\\host-launcher.mjs" start --background',
      workingDirectory: 'C:\\Tools\\ModelBridgeHost-bundle',
    })
  })

  test('reports unsupported when running under uncompiled bun.exe', async () => {
    const dir = tempStartupDir()
    try {
      const mgr = createWindowsStartupManager({
        platform: 'win32',
        executablePath: 'C:\\Users\\test\\.bun\\bin\\bun.exe',
        startupDir: dir,
      })
      const status = await mgr.status()
      expect(status.supported).toBe(false)
      expect(status.enabled).toBe(false)
      expect(fs.readdirSync(dir)).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('creates, reads, and removes Startup .lnk shortcut for compiled EXE without child processes', async () => {
    const dir = tempStartupDir()
    try {
      const mgr = createWindowsStartupManager({
        platform: 'win32',
        executablePath: 'C:\\Portable\\ModelBridgeHost.exe',
        startupDir: dir,
      })
      const lnkPath = path.join(dir, startupShortcutName)

      expect((await mgr.status()).enabled).toBe(false)
      const enabled = await mgr.setEnabled(true)
      expect(enabled.supported).toBe(true)
      expect(enabled.enabled).toBe(true)
      expect(enabled.command).toBe(
        '"C:\\Portable\\ModelBridgeHost.exe" --background',
      )
      expect(fs.existsSync(lnkPath)).toBe(true)

      const reread = await mgr.status()
      expect(reread.enabled).toBe(true)
      expect(reread.command).toBe(
        '"C:\\Portable\\ModelBridgeHost.exe" --background',
      )

      const disabled = await mgr.setEnabled(false)
      expect(disabled.enabled).toBe(false)
      expect(fs.existsSync(lnkPath)).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('creates and reads Startup .lnk shortcut when running via host-launcher.mjs on node.exe', async () => {
    expect(
      formatLauncherStartupCommand(
        'C:\\Program Files\\nodejs\\node.exe',
        'C:\\Tools\\ModelBridgeHost-bundle\\host-launcher.mjs',
        'D:\\Profiles\\Host',
      ),
    ).toBe(
      '"C:\\Program Files\\nodejs\\node.exe" "C:\\Tools\\ModelBridgeHost-bundle\\host-launcher.mjs" start --background --data-dir "D:\\Profiles\\Host"',
    )

    const dir = tempStartupDir()
    try {
      const mgr = createWindowsStartupManager({
        platform: 'win32',
        executablePath: 'C:\\Program Files\\nodejs\\node.exe',
        launcherScript: 'C:\\Tools\\ModelBridgeHost-bundle\\host-launcher.mjs',
        startupDir: dir,
      })

      const initial = await mgr.status()
      expect(initial.supported).toBe(true)
      expect(initial.enabled).toBe(false)

      const enabled = await mgr.setEnabled(true)
      expect(enabled.enabled).toBe(true)
      expect(enabled.command).toBe(
        '"C:\\Program Files\\nodejs\\node.exe" "C:\\Tools\\ModelBridgeHost-bundle\\host-launcher.mjs" start --background',
      )

      const reread = await mgr.status()
      expect(reread.enabled).toBe(true)
      expect(reread.command).toBe(
        '"C:\\Program Files\\nodejs\\node.exe" "C:\\Tools\\ModelBridgeHost-bundle\\host-launcher.mjs" start --background',
      )
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
