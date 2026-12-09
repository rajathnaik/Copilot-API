import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { defaultDataDir } from './paths'

function findEdgeExecutable(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (process.platform !== 'win32') return null
  const candidates = [
    env['ProgramFiles(x86)'] ?
      path.join(
        env['ProgramFiles(x86)'],
        'Microsoft',
        'Edge',
        'Application',
        'msedge.exe',
      )
    : '',
    env.ProgramFiles ?
      path.join(
        env.ProgramFiles,
        'Microsoft',
        'Edge',
        'Application',
        'msedge.exe',
      )
    : '',
    env.LOCALAPPDATA ?
      path.join(
        env.LOCALAPPDATA,
        'Microsoft',
        'Edge',
        'Application',
        'msedge.exe',
      )
    : '',
  ].filter(Boolean)
  return candidates.find((file) => fs.existsSync(file)) ?? null
}

export function uiProfileDir(
  dataDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const base = dataDir?.trim() ? path.resolve(dataDir) : defaultDataDir(env)
  return path.join(base, 'ui-profile')
}

export function openExternalUrl(url: string): void {
  const parsed = new URL(url)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
    throw new Error('Only http and https URLs can be opened.')
  if (process.platform === 'win32') {
    execFile(
      path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'),
      ['/c', 'start', '', url],
      { windowsHide: true },
      () => undefined,
    )
    return
  }
  const opener = process.platform === 'darwin' ? 'open' : 'xdg-open'
  execFile(opener, [url], () => undefined)
}

/**
 * Opens the compact ModelBridge Host status window. On Windows this launches a
 * frameless Edge `--app` popup so it feels like a native utility without
 * bundling Chromium; falls back to the system browser if Edge is absent.
 */
export function openStatusWindow(url: string, dataDir?: string): void {
  const edge = findEdgeExecutable()
  if (edge) {
    const profile = uiProfileDir(dataDir)
    fs.mkdirSync(profile, { recursive: true })
    const child = spawn(
      edge,
      [
        `--app=${url}`,
        `--user-data-dir=${profile}`,
        '--window-size=470,740',
        '--no-first-run',
        '--no-default-browser-check',
      ],
      { detached: true, stdio: 'ignore', windowsHide: false },
    )
    child.unref()
    return
  }
  openExternalUrl(url)
}
