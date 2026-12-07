import { afterEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  computeRestartDelayMs,
  parseLauncherArgs,
  readSupervisorRecord,
  runSupervisorLoop,
  supervisorFilePath,
  supervisorLogPath,
  trimCrashWindow,
  type BackoffPolicy,
} from '../src/launcher'
import { launcherScriptEnvVar } from '../src/startup'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbh-launcher-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
  process.exitCode = 0
})

describe('launcher CLI & supervisor', () => {
  test('parses launcher commands and flags accurately', () => {
    expect(parseLauncherArgs([])).toMatchObject({
      command: 'start',
      background: false,
      noTray: false,
      noUi: false,
    })
    expect(
      parseLauncherArgs([
        'start',
        '--background',
        '--no-tray',
        '--no-ui',
        '--data-dir',
        'D:\\Profile',
      ]),
    ).toMatchObject({
      command: 'start',
      background: true,
      noTray: true,
      noUi: true,
      dataDir: path.resolve('D:\\Profile'),
    })
    expect(parseLauncherArgs(['autostart', 'on'])).toMatchObject({
      command: 'autostart',
      autostartAction: 'on',
    })
    expect(parseLauncherArgs(['autostart'])).toMatchObject({
      command: 'autostart',
      autostartAction: 'status',
    })
    expect(parseLauncherArgs(['--supervise', '--background'])).toMatchObject({
      command: 'supervise',
      background: true,
    })
  })

  test('computes exponential backoff and trims crash window', () => {
    expect(computeRestartDelayMs(1)).toBe(2_000)
    expect(computeRestartDelayMs(2)).toBe(4_000)
    expect(computeRestartDelayMs(3)).toBe(8_000)
    expect(computeRestartDelayMs(4)).toBe(16_000)
    expect(computeRestartDelayMs(5)).toBe(30_000)
    expect(computeRestartDelayMs(8)).toBe(30_000)

    expect(trimCrashWindow([100, 50_000, 110_000], 125_000, 120_000)).toEqual([
      50_000, 110_000,
    ])
  })

  test('supervisor exits cleanly without restart when child exits with code 0', async () => {
    const dir = makeTempDir()
    const runsFile = path.join(dir, 'runs.log')
    const fakeBundle = path.join(dir, 'fake-host.mjs')
    fs.writeFileSync(
      fakeBundle,
      [
        "import fs from 'node:fs'",
        `fs.appendFileSync(${JSON.stringify(runsFile)}, JSON.stringify({ args: process.argv.slice(2), env: process.env[${JSON.stringify(launcherScriptEnvVar)}] }) + '\\n')`,
        'process.exit(0)',
      ].join('\n'),
      'utf8',
    )

    const fakeLauncher = path.join(dir, 'host-launcher.mjs')
    await runSupervisorLoop(
      {
        command: 'supervise',
        background: false,
        noTray: true,
        noUi: true,
        dataDir: dir,
        bundleScript: fakeBundle,
      },
      { launcherPath: fakeLauncher },
    )

    const lines = fs
      .readFileSync(runsFile, 'utf8')
      .trim()
      .split(/\r?\n/u)
      .map((l) => JSON.parse(l) as { args: string[]; env: string })
    expect(lines).toHaveLength(1)
    expect(lines[0].env).toBe(fakeLauncher)
    expect(lines[0].args).toContain('--no-tray')
    expect(lines[0].args).not.toContain('--background')
    expect(fs.existsSync(supervisorFilePath(dir))).toBe(false)
    expect(readSupervisorRecord(dir)).toBeNull()
  })

  test('supervisor restarts once after a crash with --background and then exits cleanly', async () => {
    const dir = makeTempDir()
    const stateFile = path.join(dir, 'attempt.txt')
    const runsFile = path.join(dir, 'runs.log')
    const fakeBundle = path.join(dir, 'fake-crash-host.mjs')
    fs.writeFileSync(
      fakeBundle,
      [
        "import fs from 'node:fs'",
        `const stateFile = ${JSON.stringify(stateFile)}`,
        `const runsFile = ${JSON.stringify(runsFile)}`,
        'const count = fs.existsSync(stateFile) ? Number(fs.readFileSync(stateFile, "utf8")) + 1 : 1',
        'fs.writeFileSync(stateFile, String(count), "utf8")',
        'fs.appendFileSync(runsFile, JSON.stringify({ count, args: process.argv.slice(2) }) + "\\n")',
        'process.exit(count === 1 ? 1 : 0)',
      ].join('\n'),
      'utf8',
    )

    const fastPolicy: BackoffPolicy = {
      baseDelayMs: 50,
      maxDelayMs: 100,
      healthyResetMs: 5_000,
      maxRapidCrashes: 5,
      rapidWindowMs: 10_000,
    }

    await runSupervisorLoop(
      {
        command: 'supervise',
        background: false,
        noTray: true,
        noUi: true,
        dataDir: dir,
        bundleScript: fakeBundle,
      },
      { launcherPath: path.join(dir, 'host-launcher.mjs'), policy: fastPolicy },
    )

    const runs = fs
      .readFileSync(runsFile, 'utf8')
      .trim()
      .split(/\r?\n/u)
      .map((l) => JSON.parse(l) as { count: number; args: string[] })
    expect(runs).toHaveLength(2)
    expect(runs[0].args).not.toContain('--background')
    expect(runs[1].args).toContain('--background')
    expect(fs.existsSync(supervisorFilePath(dir))).toBe(false)
    expect(fs.readFileSync(supervisorLogPath(dir), 'utf8')).toContain(
      'restarting host',
    )
  })

  test('supervisor stops when rapid crash circuit breaker trips', async () => {
    const dir = makeTempDir()
    const fakeBundle = path.join(dir, 'always-crash.mjs')
    fs.writeFileSync(fakeBundle, 'process.exit(2)\n', 'utf8')

    const tightPolicy: BackoffPolicy = {
      baseDelayMs: 20,
      maxDelayMs: 40,
      healthyResetMs: 5_000,
      maxRapidCrashes: 3,
      rapidWindowMs: 10_000,
    }

    await runSupervisorLoop(
      {
        command: 'supervise',
        background: true,
        noTray: true,
        noUi: true,
        dataDir: dir,
        bundleScript: fakeBundle,
      },
      {
        launcherPath: path.join(dir, 'host-launcher.mjs'),
        policy: tightPolicy,
      },
    )

    expect(process.exitCode).toBe(1)
    expect(fs.existsSync(supervisorFilePath(dir))).toBe(false)
    expect(fs.readFileSync(supervisorLogPath(dir), 'utf8')).toContain(
      'circuit breaker tripped',
    )
  })
})
