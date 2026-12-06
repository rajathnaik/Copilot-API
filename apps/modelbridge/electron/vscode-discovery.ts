import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile, type ExecFileOptions } from 'node:child_process'
import { promisify } from 'node:util'
import { refreshRegistryPath } from '@modelbridge/runtime/host'
import { vscodeConfigPath, type VsCodeEdition } from '@modelbridge/runtime/apps'

const execute = promisify(execFile)

export type VsCodeCommandRunner = (
  command: string,
  args: string[],
  options: ExecFileOptions,
) => Promise<{ stdout: string | Buffer; stderr: string | Buffer }>

export interface VsCodeInstallation {
  executable: string
  version: string
  edition: VsCodeEdition
  configPath: string
}

interface VsCodeProduct {
  applicationName?: unknown
  nameShort?: unknown
  nameLong?: unknown
}

function pathRoots(env: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
  return (env.PATH ?? env.Path ?? '')
    .split(platform === 'win32' ? ';' : ':')
    .map((root) => {
      const unquoted = root.trim().replace(/^"|"$/gu, '')
      return platform === 'win32' ?
          unquoted.replace(/%([^%]+)%/gu, (original: string, key: string) => {
            const name = Object.keys(env).find(
              (item) => item.toLowerCase() === key.toLowerCase(),
            )
            return (name ? env[name] : undefined) ?? original
          })
        : unquoted
    })
    .filter(Boolean)
}

export function vscodeCandidates(
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
  platform: NodeJS.Platform = process.platform,
) {
  const paths = platform === 'win32' ? path.win32 : path.posix
  const candidates: string[] = []
  if (platform === 'win32') {
    const programRoots = [
      env.LOCALAPPDATA ? paths.join(env.LOCALAPPDATA, 'Programs') : null,
      paths.join(home, 'AppData', 'Local', 'Programs'),
      env.ProgramFiles ?? null,
      env['ProgramFiles(x86)'] ?? null,
    ].filter((value): value is string => !!value)
    for (const root of programRoots) {
      candidates.push(
        paths.join(root, 'Microsoft VS Code', 'Code.exe'),
        paths.join(root, 'Microsoft VS Code Insiders', 'Code - Insiders.exe'),
      )
    }
    for (const root of pathRoots(env, platform)) {
      candidates.push(
        paths.join(root, 'Code.exe'),
        paths.join(root, 'Code - Insiders.exe'),
      )
      if (paths.basename(root).toLowerCase() === 'bin') {
        candidates.push(
          paths.join(root, '..', 'Code.exe'),
          paths.join(root, '..', 'Code - Insiders.exe'),
        )
      }
    }
  } else if (platform === 'darwin') {
    for (const root of ['/Applications', paths.join(home, 'Applications')]) {
      candidates.push(
        paths.join(
          root,
          'Visual Studio Code.app',
          'Contents',
          'MacOS',
          'Electron',
        ),
        paths.join(
          root,
          'Visual Studio Code - Insiders.app',
          'Contents',
          'MacOS',
          'Electron',
        ),
      )
    }
    for (const root of pathRoots(env, platform)) {
      candidates.push(
        paths.join(root, 'code'),
        paths.join(root, 'code-insiders'),
      )
    }
  } else {
    candidates.push(
      '/usr/share/code/code',
      '/usr/share/code-insiders/code-insiders',
      '/opt/visual-studio-code/code',
      '/opt/visual-studio-code-insiders/code-insiders',
    )
    for (const root of pathRoots(env, platform)) {
      candidates.push(
        paths.join(root, 'code'),
        paths.join(root, 'code-insiders'),
      )
    }
  }
  return [...new Set(candidates)]
}

export function parseVsCodeVersion(value: string) {
  const line = value
    .split(/\r?\n/u)
    .map((item) => item.trim())
    .find(Boolean)
  const match = /^(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)$/u.exec(line ?? '')
  if (!match)
    throw new Error('The executable did not report a valid VS Code version.')
  return match[1]
}

function hasAppRoot(candidate: string): boolean {
  return (
    fs.existsSync(path.join(candidate, 'product.json'))
    && fs.existsSync(path.join(candidate, 'out', 'cli.js'))
  )
}

function preferredCommitDir(installDir: string): string | null {
  for (const name of ['code.cmd', 'code-insiders.cmd']) {
    const wrapper = path.join(installDir, 'bin', name)
    if (!fs.existsSync(wrapper)) continue
    try {
      const text = fs.readFileSync(wrapper, 'utf8')
      const match = /\\([0-9a-f]{7,40})\\resources\\app\\out\\cli\.js/iu.exec(
        text,
      )
      if (match) return match[1]
    } catch {
      // Ignore unreadable wrapper scripts and fall back to scanning subdirs.
    }
  }
  return null
}

function resolveAppRoot(executable: string): {
  appRoot: string
  installDir: string
} {
  const resolved =
    fs.existsSync(executable) ? fs.realpathSync(executable) : executable
  const installDir = path.dirname(resolved)
  const directCandidates = [
    path.join(installDir, 'resources', 'app'),
    path.join(installDir, '..', 'Resources', 'app'),
    ...(path.basename(installDir).toLowerCase() === 'bin' ?
      [
        path.join(installDir, '..'),
        path.join(installDir, '..', 'resources', 'app'),
      ]
    : []),
  ]
  for (const candidate of directCandidates) {
    if (hasAppRoot(candidate)) return { appRoot: candidate, installDir }
  }
  const preferred = preferredCommitDir(installDir)
  if (preferred) {
    const candidate = path.join(installDir, preferred, 'resources', 'app')
    if (hasAppRoot(candidate)) return { appRoot: candidate, installDir }
  }
  // Modern Windows VS Code stores resources under a commit-hash subdirectory.
  try {
    const entries = fs
      .readdirSync(installDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        const appRoot = path.join(installDir, entry.name, 'resources', 'app')
        if (!hasAppRoot(appRoot)) return null
        const stat = fs.statSync(path.join(appRoot, 'product.json'))
        return { appRoot, mtimeMs: stat.mtimeMs }
      })
      .filter((item): item is { appRoot: string; mtimeMs: number } => !!item)
      .sort((left, right) => right.mtimeMs - left.mtimeMs)
    if (entries[0]) return { appRoot: entries[0].appRoot, installDir }
  } catch {
    // Fall through to unified error below.
  }
  throw new Error(
    'Could not find VS Code product metadata beside this executable. Select Code.exe (or Code - Insiders.exe).',
  )
}

function readEdition(appRoot: string): VsCodeEdition {
  let product: VsCodeProduct
  try {
    product = JSON.parse(
      fs.readFileSync(path.join(appRoot, 'product.json'), 'utf8'),
    ) as VsCodeProduct
  } catch {
    throw new Error('Could not read VS Code product.json.')
  }
  if (product.applicationName === 'code') return 'stable'
  if (product.applicationName === 'code-insiders') return 'insiders'
  const label =
    typeof product.nameLong === 'string' && product.nameLong.trim() ?
      product.nameLong.trim()
    : typeof product.nameShort === 'string' && product.nameShort.trim() ?
      product.nameShort.trim()
    : (
      typeof product.applicationName === 'string'
      && product.applicationName.trim()
    ) ?
      product.applicationName.trim()
    : null
  throw new Error(
    label ?
      `The selected executable is not Microsoft Visual Studio Code (found ${label}).`
    : 'The selected executable is not Microsoft Visual Studio Code.',
  )
}

function installationConfigPath(
  installDir: string,
  edition: VsCodeEdition,
  env: NodeJS.ProcessEnv,
  home: string,
  platform: NodeJS.Platform,
): string {
  if (env.VSCODE_USER_DATA_DIR?.trim())
    return vscodeConfigPath(env, home, edition, platform)
  const portable =
    platform === 'darwin' ?
      path.join(
        installDir,
        '..',
        '..',
        '..',
        edition === 'insiders' ?
          'code-insiders-portable-data'
        : 'code-portable-data',
        'user-data',
      )
    : path.join(installDir, 'data', 'user-data')
  if (fs.existsSync(portable))
    return path.join(portable, 'User', 'chatLanguageModels.json')
  return vscodeConfigPath(env, home, edition, platform)
}

export async function inspectVsCode(
  executable: string,
  env: NodeJS.ProcessEnv = process.env,
  run: VsCodeCommandRunner = execute,
  home = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): Promise<VsCodeInstallation> {
  if (!path.isAbsolute(executable))
    throw new Error('Select an absolute VS Code executable path.')
  if (platform === 'win32' && !executable.toLowerCase().endsWith('.exe'))
    throw new Error(
      'Select Code.exe or Code - Insiders.exe, not a shell wrapper.',
    )
  if (!fs.existsSync(executable))
    throw new Error('The selected VS Code executable does not exist.')
  const { appRoot, installDir } = resolveAppRoot(executable)
  const edition = readEdition(appRoot)
  const cliJs = path.join(appRoot, 'out', 'cli.js')
  const environment: NodeJS.ProcessEnv = {
    ...env,
    ELECTRON_RUN_AS_NODE: '1',
    VSCODE_DEV: '',
  }
  const { stdout } = await run(executable, [cliJs, '--version'], {
    env: environment,
    timeout: 10_000,
    windowsHide: true,
    maxBuffer: 64 * 1024,
  }).catch(() => {
    throw new Error(
      'VS Code --version could not run. Check the selected installation.',
    )
  })
  return {
    executable,
    version: parseVsCodeVersion(stdout.toString()),
    edition,
    configPath: installationConfigPath(
      installDir,
      edition,
      env,
      home,
      platform,
    ),
  }
}

export async function discoverVsCode(
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
  inspect: typeof inspectVsCode = inspectVsCode,
  readInstalledPath: () => Promise<string> = () =>
    env === process.env ? refreshRegistryPath() : Promise.resolve(''),
) {
  const searchEnv = {
    ...env,
    PATH: `${env.PATH ?? env.Path ?? ''}${path.delimiter}${await readInstalledPath()}`,
  }
  const installations: VsCodeInstallation[] = []
  const warnings: string[] = []
  const seen = new Set<string>()
  for (const candidate of vscodeCandidates(searchEnv, home)) {
    if (!fs.existsSync(candidate)) continue
    try {
      const resolved = fs.realpathSync(candidate)
      const real =
        process.platform === 'win32' ? resolved.toLowerCase() : resolved
      if (seen.has(real)) continue
      seen.add(real)
      installations.push(await inspect(candidate, searchEnv))
    } catch {
      // Subprocess errors can include inherited credentials. Report only the path.
      warnings.push(
        `Could not verify VS Code at ${candidate}. Check the installation or select Code.exe manually.`,
      )
    }
  }
  return { installations, warnings }
}
