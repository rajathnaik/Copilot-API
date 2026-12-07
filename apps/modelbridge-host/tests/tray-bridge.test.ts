import { describe, expect, test } from 'bun:test'
import { buildTraySpawnArgs, startTrayBridge } from '../src/tray-bridge'

describe('tray-bridge', () => {
  test('uses plain readable PowerShell args without obfuscated or hidden-window EDR flags', () => {
    const args = buildTraySpawnArgs(12345)
    expect(args.slice(0, 4)).toEqual([
      '-NoProfile',
      '-NonInteractive',
      '-STA',
      '-Command',
    ])
    const joined = args.join(' ')
    expect(joined).not.toMatch(/-EncodedCommand/iu)
    expect(joined).not.toMatch(/-WindowStyle/iu)
    expect(joined).not.toMatch(/-ExecutionPolicy/iu)
    expect(joined).not.toMatch(
      /Add-Type\s+-(?:TypeDefinition|MemberDefinition)/iu,
    )
    // Keeping double quotes out of the PowerShell script prevents Windows argv escaping drift.
    expect(args[4]).not.toContain('"')
    expect(args[4]).toContain('$parentPid = 12345')
    expect(args[4]).toContain('PowerModeChanged')
  })

  if (process.platform === 'win32') {
    test('starts and disposes the Windows tray helper cleanly without errors', async () => {
      const errors: string[] = []
      const bridge = startTrayBridge({
        onEvent: () => undefined,
        onError: (msg) => errors.push(msg),
      })
      expect(bridge).not.toBeNull()
      // Give PowerShell a brief moment to initialize before clean quit.
      await new Promise((resolve) => setTimeout(resolve, 600))
      await bridge?.dispose()
      expect(errors).toEqual([])
    })
  }
})
