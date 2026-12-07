import { execFile } from 'node:child_process'
import path from 'node:path'

export const startupRegistryKey =
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
export const startupValueName = 'ModelBridgeHost'

export interface StartupStatus {
  supported: boolean
  enabled: boolean
  command: string | null
  reason: string | null
}

export interface StartupManager {
  status(): Promise<StartupStatus>
  setEnabled(enabled: boolean): Promise<StartupStatus>
}

export type RegistryRunner = (
  args: string[],
) => Promise<{ code: number; stdout: string; stderr: string }>

const defaultRegRunner: RegistryRunner = (args) =>
  new Promise((resolve, reject) => {
    const regExe = path.join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'System32',
      'reg.exe',
    )
    execFile(
      regExe,
      args,
      { windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024 },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') {
          reject(new Error(error.message))
          return
        }
        resolve({
          code: error ? Number(error.code) : 0,
          stdout: String(stdout),
          stderr: String(stderr),
        })
      },
    )
  })

export const launcherScriptEnvVar = 'MODELBRIDGE_HOST_LAUNCHER_SCRIPT'

export function formatStartupCommand(
  executablePath: string,
  dataDir?: string,
): string {
  const parts = [`"${executablePath}"`, '--background']
  if (dataDir) parts.push('--data-dir', `"${dataDir}"`)
  return parts.join(' ')
}

export function formatLauncherStartupCommand(
  runtimeExecutablePath: string,
  launcherScriptPath: string,
  dataDir?: string,
): string {
  const parts = [
    `"${runtimeExecutablePath}"`,
    `"${launcherScriptPath}"`,
    'start',
    '--background',
  ]
  if (dataDir) parts.push('--data-dir', `"${dataDir}"`)
  return parts.join(' ')
}

export function isCompiledExecutable(
  execPath: string = process.execPath,
): boolean {
  const base = path.basename(execPath).toLowerCase()
  return (
    base !== 'bun.exe'
    && base !== 'bun'
    && base !== 'node.exe'
    && base !== 'node'
  )
}

export function parseRegistryValue(
  output: string,
  name: string,
): string | null {
  for (const line of output.split(/\r?\n/u)) {
    const match = new RegExp(
      `^\\s*${name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\s+REG_(?:EXPAND_)?SZ\\s+(.+?)\\s*$`,
      'iu',
    ).exec(line)
    if (match) return match[1].trim()
  }
  return null
}

export function createWindowsStartupManager(
  options: {
    executablePath?: string
    launcherScript?: string
    customDataDir?: string
    platform?: NodeJS.Platform
    runRegistry?: RegistryRunner
  } = {},
): StartupManager {
  const platform = options.platform ?? process.platform
  const executablePath = options.executablePath ?? process.execPath
  const launcherScript =
    options.launcherScript
    ?? (process.env[launcherScriptEnvVar]?.trim() || undefined)
  const runRegistry = options.runRegistry ?? defaultRegRunner

  const readCurrent = async (): Promise<string | null> => {
    const result = await runRegistry([
      'query',
      startupRegistryKey,
      '/v',
      startupValueName,
    ])
    if (result.code !== 0) return null
    return parseRegistryValue(result.stdout, startupValueName)
  }

  return {
    async status(): Promise<StartupStatus> {
      if (platform !== 'win32')
        return {
          supported: false,
          enabled: false,
          command: null,
          reason: 'Start with Windows is only available on Windows.',
        }
      if (!launcherScript && !isCompiledExecutable(executablePath))
        return {
          supported: false,
          enabled: false,
          command: null,
          reason:
            'Run ModelBridgeHost.exe or the standalone host-launcher.mjs bundle to enable Start with Windows.',
        }
      const command = await readCurrent()
      return {
        supported: true,
        enabled: command !== null,
        command,
        reason: null,
      }
    },

    async setEnabled(enabled: boolean): Promise<StartupStatus> {
      const current = await this.status()
      if (!current.supported)
        throw new Error(
          current.reason ?? 'Start with Windows is not available here.',
        )
      if (enabled) {
        const command =
          launcherScript ?
            formatLauncherStartupCommand(
              executablePath,
              launcherScript,
              options.customDataDir,
            )
          : formatStartupCommand(executablePath, options.customDataDir)
        const result = await runRegistry([
          'add',
          startupRegistryKey,
          '/v',
          startupValueName,
          '/t',
          'REG_SZ',
          '/d',
          command,
          '/f',
        ])
        if (result.code !== 0)
          throw new Error(
            `Could not enable Start with Windows: ${(result.stderr || result.stdout).trim() || `reg.exe exited with ${result.code}`}`,
          )
        return { supported: true, enabled: true, command, reason: null }
      }
      const result = await runRegistry([
        'delete',
        startupRegistryKey,
        '/v',
        startupValueName,
        '/f',
      ])
      if (result.code !== 0 && current.enabled)
        throw new Error(
          `Could not disable Start with Windows: ${(result.stderr || result.stdout).trim() || `reg.exe exited with ${result.code}`}`,
        )
      return { supported: true, enabled: false, command: null, reason: null }
    },
  }
}
