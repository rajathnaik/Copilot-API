import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultDataDir, hostVersion } from './paths'
import { createWindowsStartupManager, launcherScriptEnvVar } from './startup'

export type LauncherCommand =
  | 'start'
  | 'stop'
  | 'restart'
  | 'status'
  | 'ui'
  | 'autostart'
  | 'supervise'
  | 'version'
  | 'help'

export interface LauncherArgs {
  command: LauncherCommand
  autostartAction?: 'on' | 'off' | 'status'
  background: boolean
  noTray: boolean
  noUi: boolean
  dataDir?: string
  bundleScript?: string
}

export interface SupervisorRecord {
  pid: number
  childPid: number | null
  restarts: number
  startedAt: string
}

export interface RunningInstanceInfo {
  pid: number
  port: number
  token: string
  startedAt: string
}

export interface BackoffPolicy {
  baseDelayMs: number
  maxDelayMs: number
  healthyResetMs: number
  maxRapidCrashes: number
  rapidWindowMs: number
}

export const defaultBackoffPolicy: BackoffPolicy = {
  baseDelayMs: 2_000,
  maxDelayMs: 30_000,
  healthyResetMs: 60_000,
  maxRapidCrashes: 10,
  rapidWindowMs: 120_000,
}

export function parseLauncherArgs(argv: string[]): LauncherArgs {
  const result: LauncherArgs = {
    command: 'start',
    background: false,
    noTray: false,
    noUi: false,
  }
  const positionals: string[] = []
  let hasSuperviseFlag = false

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--supervise') hasSuperviseFlag = true
    else if (token === '--background') result.background = true
    else if (token === '--no-tray') result.noTray = true
    else if (token === '--no-ui') result.noUi = true
    else if (token === '--version' || token === '-v') {
      result.command = 'version'
      return result
    } else if (token === '--help' || token === '-h') {
      result.command = 'help'
      return result
    } else if (token === '--data-dir' && argv[i + 1]) {
      result.dataDir = path.resolve(argv[++i])
    } else if (token.startsWith('--data-dir=')) {
      result.dataDir = path.resolve(token.slice('--data-dir='.length))
    } else if (token === '--bundle' && argv[i + 1]) {
      result.bundleScript = path.resolve(argv[++i])
    } else if (token.startsWith('--bundle=')) {
      result.bundleScript = path.resolve(token.slice('--bundle='.length))
    } else if (!token.startsWith('-')) {
      positionals.push(token)
    }
  }

  if (hasSuperviseFlag) {
    result.command = 'supervise'
    return result
  }

  const [cmd, sub] = positionals
  if (
    cmd === 'start'
    || cmd === 'stop'
    || cmd === 'restart'
    || cmd === 'status'
    || cmd === 'ui'
    || cmd === 'autostart'
    || cmd === 'help'
    || cmd === 'version'
  ) {
    result.command = cmd
  } else if (cmd) {
    result.command = 'help'
  }

  if (result.command === 'autostart') {
    result.autostartAction =
      sub === 'on' || sub === 'off' || sub === 'status' ? sub : 'status'
  }
  return result
}

export function computeRestartDelayMs(
  consecutiveCrashes: number,
  policy: BackoffPolicy = defaultBackoffPolicy,
): number {
  const exponent = Math.max(0, consecutiveCrashes - 1)
  return Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** exponent)
}

export function trimCrashWindow(
  timestamps: number[],
  now: number,
  windowMs: number = defaultBackoffPolicy.rapidWindowMs,
): number[] {
  return timestamps.filter((ts) => now - ts <= windowMs)
}

export function supervisorFilePath(dataDir: string): string {
  return path.join(dataDir, 'supervisor.json')
}

export function supervisorLogPath(dataDir: string): string {
  return path.join(dataDir, 'supervisor.log')
}

export function instanceRecordPath(dataDir: string): string {
  return path.join(dataDir, 'instance.json')
}

function appendLog(dataDir: string, message: string): void {
  try {
    fs.mkdirSync(dataDir, { recursive: true })
    fs.appendFileSync(
      supervisorLogPath(dataDir),
      `${new Date().toISOString()} ${message}\n`,
      'utf8',
    )
  } catch {
    // Logging must never break lifecycle management.
  }
}

export function readSupervisorRecord(dataDir: string): SupervisorRecord | null {
  try {
    const raw = fs.readFileSync(supervisorFilePath(dataDir), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    const rec = parsed as Record<string, unknown>
    if (typeof rec.pid !== 'number' || !Number.isInteger(rec.pid)) return null
    return {
      pid: rec.pid,
      childPid: typeof rec.childPid === 'number' ? rec.childPid : null,
      restarts: typeof rec.restarts === 'number' ? rec.restarts : 0,
      startedAt: typeof rec.startedAt === 'string' ? rec.startedAt : '',
    }
  } catch {
    return null
  }
}

export function writeSupervisorRecord(
  dataDir: string,
  record: SupervisorRecord,
): void {
  fs.mkdirSync(dataDir, { recursive: true })
  const target = supervisorFilePath(dataDir)
  const temp = `${target}.${process.pid}.tmp`
  fs.writeFileSync(temp, JSON.stringify(record), 'utf8')
  fs.renameSync(temp, target)
}

export function removeSupervisorRecord(
  dataDir: string,
  expectedPid?: number,
): void {
  if (expectedPid !== undefined) {
    const current = readSupervisorRecord(dataDir)
    if (current && current.pid !== expectedPid) return
  }
  try {
    fs.unlinkSync(supervisorFilePath(dataDir))
  } catch {
    // Already removed.
  }
}

export function readRunningInstance(
  dataDir: string,
): RunningInstanceInfo | null {
  try {
    const raw = fs.readFileSync(instanceRecordPath(dataDir), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    const rec = parsed as Record<string, unknown>
    if (
      typeof rec.pid !== 'number'
      || typeof rec.port !== 'number'
      || typeof rec.token !== 'string'
      || typeof rec.startedAt !== 'string'
    )
      return null
    return {
      pid: rec.pid,
      port: rec.port,
      token: rec.token,
      startedAt: rec.startedAt,
    }
  } catch {
    return null
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function hostApiRequest(
  instance: RunningInstanceInfo,
  method: 'GET' | 'POST',
  route: string,
  timeoutMs = 2000,
): Promise<{
  ok: boolean
  status: number
  body: Record<string, unknown> | null
}> {
  try {
    const response = await fetch(`http://127.0.0.1:${instance.port}${route}`, {
      method,
      headers: { Authorization: `Bearer ${instance.token}` },
      signal: AbortSignal.timeout(timeoutMs),
    })
    let body: Record<string, unknown> | null = null
    try {
      const json: unknown = await response.json()
      if (json && typeof json === 'object') {
        body = json as Record<string, unknown>
      }
    } catch {
      body = null
    }
    return { ok: response.ok, status: response.status, body }
  } catch {
    return { ok: false, status: 0, body: null }
  }
}

async function pingRunningHost(
  dataDir: string,
): Promise<RunningInstanceInfo | null> {
  const instance = readRunningInstance(dataDir)
  if (!instance) return null
  const result = await hostApiRequest(instance, 'GET', '/api/ping', 1500)
  return result.ok ? instance : null
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function resolveCurrentScriptPath(): string {
  return path.resolve(fileURLToPath(import.meta.url))
}

export function resolveBundleScriptPath(
  args: LauncherArgs,
  launcherPath: string = resolveCurrentScriptPath(),
): string {
  if (args.bundleScript) return path.resolve(args.bundleScript)
  return path.join(path.dirname(launcherPath), 'modelbridge-host.mjs')
}

function buildHostChildArgs(
  bundleScript: string,
  args: LauncherArgs,
  forceBackground: boolean,
): string[] {
  const childArgs = [bundleScript]
  if (forceBackground || args.background) childArgs.push('--background')
  if (args.noTray) childArgs.push('--no-tray')
  if (args.noUi) childArgs.push('--no-ui')
  if (args.dataDir) childArgs.push('--data-dir', args.dataDir)
  return childArgs
}

function buildSupervisorForwardArgs(
  launcherPath: string,
  args: LauncherArgs,
): string[] {
  const forward = [launcherPath, '--supervise']
  if (args.background) forward.push('--background')
  if (args.noTray) forward.push('--no-tray')
  if (args.noUi) forward.push('--no-ui')
  if (args.dataDir) forward.push('--data-dir', args.dataDir)
  if (args.bundleScript) forward.push('--bundle', args.bundleScript)
  return forward
}

export async function runSupervisorLoop(
  args: LauncherArgs,
  options: {
    launcherPath?: string
    policy?: BackoffPolicy
  } = {},
): Promise<void> {
  const launcherPath = options.launcherPath ?? resolveCurrentScriptPath()
  const bundleScript = resolveBundleScriptPath(args, launcherPath)
  const dataDir = args.dataDir ?? defaultDataDir()
  const policy = options.policy ?? defaultBackoffPolicy

  if (!fs.existsSync(bundleScript)) {
    appendLog(dataDir, `bundle missing: ${bundleScript}`)
    process.exitCode = 1
    return
  }

  let stopping = false
  let activeChild: ReturnType<typeof spawn> | null = null
  let restarts = 0
  let consecutiveCrashes = 0
  let crashTimestamps: number[] = []
  const startedAt = new Date().toISOString()

  const requestStop = () => {
    if (stopping) return
    stopping = true
    appendLog(dataDir, 'supervisor received stop signal')
    if (activeChild && activeChild.exitCode === null) {
      try {
        activeChild.kill()
      } catch {
        // Already exited.
      }
    }
  }

  process.once('SIGINT', requestStop)
  process.once('SIGTERM', requestStop)

  writeSupervisorRecord(dataDir, {
    pid: process.pid,
    childPid: null,
    restarts: 0,
    startedAt,
  })
  appendLog(dataDir, `supervisor started (pid=${process.pid})`)

  try {
    while (!stopping) {
      const childArgs = buildHostChildArgs(bundleScript, args, restarts > 0)
      const launchTime = Date.now()
      const child = spawn(process.execPath, childArgs, {
        stdio: 'ignore',
        windowsHide: true,
        env: {
          ...process.env,
          [launcherScriptEnvVar]: launcherPath,
        },
      })
      activeChild = child

      writeSupervisorRecord(dataDir, {
        pid: process.pid,
        childPid: child.pid ?? null,
        restarts,
        startedAt,
      })

      const exit = await new Promise<{
        code: number | null
        signal: NodeJS.Signals | null
        error?: Error
      }>((resolve) => {
        child.once('error', (error) =>
          resolve({ code: 1, signal: null, error }),
        )
        child.once('exit', (code, signal) => resolve({ code, signal }))
      })
      activeChild = null

      if (stopping || exit.code === 0) {
        appendLog(
          dataDir,
          `host exited cleanly (code=${String(exit.code)}, signal=${String(exit.signal)})`,
        )
        break
      }

      const uptimeMs = Date.now() - launchTime
      if (uptimeMs >= policy.healthyResetMs) {
        consecutiveCrashes = 0
        crashTimestamps = []
      }
      consecutiveCrashes++
      const now = Date.now()
      crashTimestamps = trimCrashWindow(
        [...crashTimestamps, now],
        now,
        policy.rapidWindowMs,
      )

      appendLog(
        dataDir,
        `host exited unexpectedly (code=${String(exit.code)}, signal=${String(exit.signal)}, uptimeMs=${uptimeMs}${exit.error ? `, error=${exit.error.message}` : ''})`,
      )

      if (crashTimestamps.length >= policy.maxRapidCrashes) {
        appendLog(
          dataDir,
          `circuit breaker tripped after ${crashTimestamps.length} crashes in ${policy.rapidWindowMs}ms; stopping supervisor`,
        )
        process.exitCode = 1
        break
      }

      const delayMs = computeRestartDelayMs(consecutiveCrashes, policy)
      restarts++
      appendLog(
        dataDir,
        `restarting host in ${delayMs}ms (restart #${restarts})`,
      )
      const deadline = Date.now() + delayMs
      while (!stopping && Date.now() < deadline) {
        await sleep(Math.min(200, deadline - Date.now()))
      }
    }
  } finally {
    removeSupervisorRecord(dataDir, process.pid)
    appendLog(dataDir, 'supervisor stopped')
  }
}

async function handleStart(
  args: LauncherArgs,
  launcherPath: string,
): Promise<number> {
  const dataDir = args.dataDir ?? defaultDataDir()
  const bundleScript = resolveBundleScriptPath(args, launcherPath)
  if (!fs.existsSync(bundleScript)) {
    console.error(`Could not find host bundle at: ${bundleScript}`)
    return 1
  }

  const running = await pingRunningHost(dataDir)
  if (running) {
    if (!args.background && !args.noUi) {
      await hostApiRequest(running, 'POST', '/api/focus', 3000)
    }
    console.log(`ModelBridge Host is already running (PID ${running.pid}).`)
    return 0
  }

  const existingSup = readSupervisorRecord(dataDir)
  if (existingSup && isProcessAlive(existingSup.pid)) {
    console.log(
      `ModelBridge Host supervisor is already starting (PID ${existingSup.pid}).`,
    )
    return 0
  }
  if (existingSup) removeSupervisorRecord(dataDir, existingSup.pid)

  const child = spawn(
    process.execPath,
    buildSupervisorForwardArgs(launcherPath, args),
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    },
  )
  child.unref()

  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const live = await pingRunningHost(dataDir)
    if (live) {
      console.log(
        `ModelBridge Host started in background (host PID ${live.pid}, supervisor PID ${child.pid ?? 'unknown'}).`,
      )
      return 0
    }
    await sleep(150)
  }

  console.log(
    `ModelBridge Host supervisor launched (PID ${child.pid ?? 'unknown'}). Run "status" to inspect once initialized.`,
  )
  return 0
}

async function handleStop(args: LauncherArgs): Promise<number> {
  const dataDir = args.dataDir ?? defaultDataDir()
  const running = await pingRunningHost(dataDir)
  const sup = readSupervisorRecord(dataDir)

  if (!running && (!sup || !isProcessAlive(sup.pid))) {
    if (sup) removeSupervisorRecord(dataDir)
    console.log('ModelBridge Host is not running.')
    return 0
  }

  if (running) {
    await hostApiRequest(running, 'POST', '/api/quit', 3000)
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const stillHost = await pingRunningHost(dataDir)
      const stillSup = readSupervisorRecord(dataDir)
      if (!stillHost && (!stillSup || !isProcessAlive(stillSup.pid))) {
        console.log('ModelBridge Host stopped.')
        return 0
      }
      await sleep(150)
    }
  }

  const remainingSup = readSupervisorRecord(dataDir)
  if (remainingSup && isProcessAlive(remainingSup.pid)) {
    try {
      process.kill(remainingSup.pid)
    } catch {
      // Already exited.
    }
    await sleep(250)
  }
  const remainingHost = readRunningInstance(dataDir)
  if (remainingHost && isProcessAlive(remainingHost.pid)) {
    try {
      process.kill(remainingHost.pid)
    } catch {
      // Already exited.
    }
  }
  removeSupervisorRecord(dataDir)
  console.log('ModelBridge Host stopped.')
  return 0
}

async function handleStatus(
  args: LauncherArgs,
  launcherPath: string,
): Promise<number> {
  const dataDir = args.dataDir ?? defaultDataDir()
  const sup = readSupervisorRecord(dataDir)
  const supAlive = sup !== null && isProcessAlive(sup.pid)
  const running = await pingRunningHost(dataDir)

  const startup = await createWindowsStartupManager({
    executablePath: process.execPath,
    launcherScript: launcherPath,
    customDataDir: args.dataDir,
  }).status()

  if (!running) {
    console.log(
      [
        `ModelBridge Host v${hostVersion}: STOPPED`,
        `Supervisor: ${supAlive ? `running (PID ${sup.pid})` : 'not running'}`,
        `Start with Windows: ${
          startup.supported ?
            startup.enabled ?
              'enabled'
            : 'disabled'
          : 'unavailable'
        }`,
        `Data dir: ${dataDir}`,
      ].join('\n'),
    )
    return 1
  }

  const stateRes = await hostApiRequest(running, 'GET', '/api/state', 2500)
  const state = stateRes.body?.state as Record<string, unknown> | undefined
  const tunnel = state?.tunnel as Record<string, unknown> | undefined
  const copilot = state?.copilot as Record<string, unknown> | undefined
  const usage = state?.usage as Record<string, unknown> | undefined
  const summary =
    typeof state?.stateSummary === 'string' ? state.stateSummary : 'running'
  const tunnelUrl = typeof tunnel?.url === 'string' ? tunnel.url : null
  const modelCount =
    typeof copilot?.modelCount === 'number' ? copilot.modelCount : 0
  const month =
    Array.isArray(usage?.month) ?
      (usage.month as Record<string, unknown>[])
    : []
  const warnings = month
    .filter((entry) => entry.status === 'near' || entry.status === 'over')
    .map((entry) => {
      const client =
        typeof entry.clientId === 'string' ? entry.clientId : 'client'
      const level = typeof entry.status === 'string' ? entry.status : 'warning'
      return `${client}: ${level}`
    })

  console.log(
    [
      `ModelBridge Host v${hostVersion}: ${summary.toUpperCase()}`,
      `Host PID: ${running.pid} (supervisor: ${supAlive ? `PID ${sup.pid}, restarts=${sup.restarts}` : 'standalone'})`,
      `Copilot: ${copilot?.signedIn ? `signed in (${modelCount} models)` : 'not signed in'}`,
      `Dev Tunnel: ${tunnel?.running ? (tunnelUrl ?? 'running') : 'stopped'}`,
      `Soft Credit Limits: ${warnings.length ? `WARNING (${warnings.join(', ')})` : 'within soft limit'}`,
      `Start with Windows: ${
        startup.supported ?
          startup.enabled ?
            'enabled'
          : 'disabled'
        : 'unavailable'
      }`,
      `Data dir: ${dataDir}`,
    ].join('\n'),
  )
  return 0
}

async function handleUi(args: LauncherArgs): Promise<number> {
  const dataDir = args.dataDir ?? defaultDataDir()
  const running = await pingRunningHost(dataDir)
  if (!running) {
    console.error(
      'ModelBridge Host is not running. Run "node host-launcher.mjs start" first.',
    )
    return 1
  }
  const res = await hostApiRequest(running, 'POST', '/api/focus', 3000)
  if (!res.ok) {
    console.error('Could not focus ModelBridge Host window.')
    return 1
  }
  console.log('Opened ModelBridge Host status window.')
  return 0
}

async function handleAutostart(
  args: LauncherArgs,
  launcherPath: string,
): Promise<number> {
  const manager = createWindowsStartupManager({
    executablePath: process.execPath,
    launcherScript: launcherPath,
    customDataDir: args.dataDir,
  })
  const action = args.autostartAction ?? 'status'
  if (action === 'status') {
    const status = await manager.status()
    if (!status.supported) {
      console.log(`Autostart unavailable: ${status.reason ?? 'unsupported'}`)
      return 1
    }
    console.log(
      status.enabled ?
        `Autostart is ENABLED: ${status.command ?? ''}`
      : 'Autostart is DISABLED.',
    )
    return 0
  }
  const updated = await manager.setEnabled(action === 'on')
  console.log(
    updated.enabled ?
      `Autostart ENABLED (Startup folder shortcut, no admin required): ${updated.command ?? ''}`
    : 'Autostart DISABLED.',
  )
  return 0
}

function printHelp(): void {
  console.log(
    [
      `ModelBridge Host Launcher v${hostVersion}`,
      'Lightweight, IT-safe Node.js background supervisor for modelbridge-host.mjs.',
      '',
      'Usage: node host-launcher.mjs <command> [options]',
      '',
      'Commands:',
      '  start                 Start the supervised background host (default)',
      '  stop                  Gracefully stop both host and supervisor',
      '  restart               Restart the background host',
      '  status                Show live host, tunnel, soft-credit, and autostart status',
      '  ui                    Open/focus the compact status popup window',
      '  autostart on|off|status  Toggle Start with Windows (Startup folder, no admin)',
      '  help                  Show this help text',
      '',
      'Options:',
      '  --background          Start silently in the system tray (no popup on launch)',
      '  --no-tray             Disable the Windows system tray icon',
      '  --no-ui               Do not open the status window on launch',
      '  --data-dir <path>     Override profile directory',
      '  --bundle <path>       Override path to modelbridge-host.mjs',
      '  --version, -v         Print version and exit',
    ].join('\n'),
  )
}

export async function runLauncher(
  argv: string[] = process.argv.slice(2),
  launcherPath: string = resolveCurrentScriptPath(),
): Promise<number> {
  const args = parseLauncherArgs(argv)
  if (args.command === 'version') {
    console.log(`ModelBridge Host Launcher v${hostVersion}`)
    return 0
  }
  if (args.command === 'help') {
    printHelp()
    return 0
  }
  if (args.command === 'supervise') {
    await runSupervisorLoop(args, { launcherPath })
    return process.exitCode ? Number(process.exitCode) : 0
  }
  if (args.command === 'start') return handleStart(args, launcherPath)
  if (args.command === 'stop') return handleStop(args)
  if (args.command === 'restart') {
    await handleStop(args)
    return handleStart(args, launcherPath)
  }
  if (args.command === 'status') return handleStatus(args, launcherPath)
  if (args.command === 'ui') return handleUi(args)
  if (args.command === 'autostart') return handleAutostart(args, launcherPath)
  printHelp()
  return 0
}

function isDirectLauncherEntry(): boolean {
  const entry =
    typeof Bun !== 'undefined' && Bun.main ? Bun.main : process.argv[1]
  if (!entry) return false
  try {
    const resolvedEntry = path.resolve(entry)
    const resolvedSelf = path.resolve(fileURLToPath(import.meta.url))
    return resolvedEntry === resolvedSelf
  } catch {
    return false
  }
}

if (isDirectLauncherEntry()) {
  void runLauncher().then((code) => {
    if (code !== 0) process.exitCode = code
  })
}
