import os from 'node:os'
import path from 'node:path'

export const hostVersion = '0.1.19'
export const launcherScriptEnvVar = 'MODELBRIDGE_HOST_LAUNCHER_SCRIPT'
export const defaultWindowsInstallRoot = 'C:\\MB\\Host'

const bundledEntryNames = new Set(['host-launcher.mjs', 'modelbridge-host.mjs'])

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

/**
 * Resolves the portable folder containing the standalone host bundle or
 * executable so state, logs, and UI profile stay beside the host files
 * instead of under AppData.
 */
export function resolvePortableRootDir(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv,
  execPath: string = process.execPath,
): string | null {
  const launcherEnv = env[launcherScriptEnvVar]?.trim()
  if (launcherEnv) return path.dirname(path.resolve(launcherEnv))

  const entryScript = argv[1]?.trim()
  if (
    entryScript
    && bundledEntryNames.has(path.basename(entryScript).toLowerCase())
  ) {
    return path.dirname(path.resolve(entryScript))
  }

  if (isCompiledExecutable(execPath)) {
    return path.dirname(path.resolve(execPath))
  }

  return null
}

export function defaultDataDir(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv,
  execPath: string = process.execPath,
): string {
  if (env.MODELBRIDGE_HOST_DATA_DIR?.trim())
    return path.resolve(env.MODELBRIDGE_HOST_DATA_DIR.trim())
  const portableRoot = resolvePortableRootDir(env, argv, execPath)
  if (portableRoot) return path.join(portableRoot, 'data')
  if (process.platform === 'win32') {
    return path.join(defaultWindowsInstallRoot, 'data')
  }
  return path.join(os.homedir(), '.config', 'modelbridge-host')
}
