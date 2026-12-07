import { describe, expect, test } from 'bun:test'
import {
  createWindowsStartupManager,
  formatLauncherStartupCommand,
  formatStartupCommand,
  parseRegistryValue,
} from '../src/startup'

describe('WindowsStartupManager', () => {
  test('formats startup Run command with --background and optional --data-dir', () => {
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

  test('parses REG_SZ value from reg.exe query output', () => {
    const output = [
      '',
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
      '    ModelBridgeHost    REG_SZ    "C:\\Tools\\ModelBridgeHost.exe" --background',
      '',
    ].join('\r\n')
    expect(parseRegistryValue(output, 'ModelBridgeHost')).toBe(
      '"C:\\Tools\\ModelBridgeHost.exe" --background',
    )
    expect(parseRegistryValue(output, 'OtherApp')).toBeNull()
  })

  test('reports unsupported when running under uncompiled bun.exe', async () => {
    const calls: string[][] = []
    const mgr = createWindowsStartupManager({
      platform: 'win32',
      executablePath: 'C:\\Users\\test\\.bun\\bin\\bun.exe',
      runRegistry: (args) => {
        calls.push(args)
        return Promise.resolve({ code: 1, stdout: '', stderr: '' })
      },
    })
    const status = await mgr.status()
    expect(status.supported).toBe(false)
    expect(status.enabled).toBe(false)
    expect(calls).toHaveLength(0)
  })

  test('adds, queries, and removes Run entry for compiled EXE', async () => {
    const reg: { value: string | null } = { value: null }
    const mgr = createWindowsStartupManager({
      platform: 'win32',
      executablePath: 'C:\\Portable\\ModelBridgeHost.exe',
      runRegistry: (args) => {
        const sub = args[0]
        if (sub === 'query') {
          if (!reg.value)
            return Promise.resolve({
              code: 1,
              stdout: '',
              stderr: 'ERROR: unable to find key',
            })
          return Promise.resolve({
            code: 0,
            stdout: `    ModelBridgeHost    REG_SZ    ${reg.value}\r\n`,
            stderr: '',
          })
        }
        if (sub === 'add') {
          const dIndex = args.indexOf('/d')
          reg.value = dIndex >= 0 ? args[dIndex + 1] : null
          return Promise.resolve({ code: 0, stdout: '', stderr: '' })
        }
        if (sub === 'delete') {
          reg.value = null
          return Promise.resolve({ code: 0, stdout: '', stderr: '' })
        }
        return Promise.resolve({ code: 1, stdout: '', stderr: '' })
      },
    })

    expect((await mgr.status()).enabled).toBe(false)
    const enabled = await mgr.setEnabled(true)
    expect(enabled.supported).toBe(true)
    expect(enabled.enabled).toBe(true)
    expect(reg.value).toBe('"C:\\Portable\\ModelBridgeHost.exe" --background')

    const disabled = await mgr.setEnabled(false)
    expect(disabled.enabled).toBe(false)
    expect(reg.value).toBeNull()
  })

  test('formats and registers HKCU Run entry when running via host-launcher.mjs on node.exe', async () => {
    expect(
      formatLauncherStartupCommand(
        'C:\\Program Files\\nodejs\\node.exe',
        'C:\\Tools\\ModelBridgeHost-bundle\\host-launcher.mjs',
        'D:\\Profiles\\Host',
      ),
    ).toBe(
      '"C:\\Program Files\\nodejs\\node.exe" "C:\\Tools\\ModelBridgeHost-bundle\\host-launcher.mjs" start --background --data-dir "D:\\Profiles\\Host"',
    )

    const reg: { value: string | null } = { value: null }
    const mgr = createWindowsStartupManager({
      platform: 'win32',
      executablePath: 'C:\\Program Files\\nodejs\\node.exe',
      launcherScript: 'C:\\Tools\\ModelBridgeHost-bundle\\host-launcher.mjs',
      runRegistry: (args) => {
        const sub = args[0]
        if (sub === 'query') {
          if (!reg.value)
            return Promise.resolve({ code: 1, stdout: '', stderr: '' })
          return Promise.resolve({
            code: 0,
            stdout: `    ModelBridgeHost    REG_SZ    ${reg.value}\r\n`,
            stderr: '',
          })
        }
        if (sub === 'add') {
          const dIndex = args.indexOf('/d')
          reg.value = dIndex >= 0 ? args[dIndex + 1] : null
          return Promise.resolve({ code: 0, stdout: '', stderr: '' })
        }
        if (sub === 'delete') {
          reg.value = null
          return Promise.resolve({ code: 0, stdout: '', stderr: '' })
        }
        return Promise.resolve({ code: 1, stdout: '', stderr: '' })
      },
    })

    const initial = await mgr.status()
    expect(initial.supported).toBe(true)
    expect(initial.enabled).toBe(false)

    const enabled = await mgr.setEnabled(true)
    expect(enabled.enabled).toBe(true)
    expect(reg.value).toBe(
      '"C:\\Program Files\\nodejs\\node.exe" "C:\\Tools\\ModelBridgeHost-bundle\\host-launcher.mjs" start --background',
    )
  })
})
