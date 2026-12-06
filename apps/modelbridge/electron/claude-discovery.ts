import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile, type ExecFileOptions } from 'node:child_process'
import { promisify } from 'node:util'
import { refreshRegistryPath } from '@modelbridge/runtime/host'

const execute = promisify(execFile)
export type ClaudeCommandRunner = (
  command: string,
  args: string[],
  options: ExecFileOptions,
) => Promise<{ stdout: string | Buffer; stderr: string | Buffer }>
export interface ClaudeInstallation {
  executable: string
  version: string
  kind: 'native' | 'npm'
}

function pathRoots(env: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
  return (env.PATH ?? env.Path ?? '')
    .split(platform === 'win32' ? ';' : ':')
    .map((root) => {
      const unquoted = root.trim().replace(/^"|"$/gu, '')
      return platform === 'win32' ?
          unquoted.replace(/%([^%]+)%/gu, (original: string, key: string) => {
            const name = Object.keys(env).find(
              (name) => name.toLowerCase() === key.toLowerCase(),
            )
            return (name ? env[name] : undefined) ?? original
          })
        : unquoted
    })
    .filter(Boolean)
}

// Resolve npm's JS entry point instead of executing shell wrappers (.cmd/.ps1).
export function claudeCandidates(
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
  platform: NodeJS.Platform = process.platform,
) {
  const paths = platform === 'win32' ? path.win32 : path.posix
  const roots = [
    paths.join(home, '.local', 'bin'),
    ...pathRoots(env, platform),
    ...(env.APPDATA ? [paths.join(env.APPDATA, 'npm')] : []),
    ...((env.NPM_CONFIG_PREFIX ?? env.npm_config_prefix) ?
      [env.NPM_CONFIG_PREFIX ?? env.npm_config_prefix ?? '']
    : []),
    paths.join(home, '.claude', 'local'),
  ]
  return [
    ...new Set(
      roots.flatMap((root) => [
        paths.join(root, platform === 'win32' ? 'claude.exe' : 'claude'),
        paths.join(
          root,
          'node_modules',
          '@anthropic-ai',
          'claude-code',
          'cli.js',
        ),
        paths.join(
          root,
          '..',
          'lib',
          'node_modules',
          '@anthropic-ai',
          'claude-code',
          'cli.js',
        ),
      ]),
    ),
  ]
}

export function parseClaudeVersion(value: string) {
  const match = /^(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\s+\(Claude Code\)$/u.exec(
    value.trim(),
  )
  if (!match)
    throw new Error(
      'The executable did not report a valid Claude Code version.',
    )
  return match[1]
}

export async function inspectClaude(
  executable: string,
  env: NodeJS.ProcessEnv = process.env,
  run: ClaudeCommandRunner = execute,
): Promise<ClaudeInstallation> {
  if (!path.isAbsolute(executable))
    throw new Error(
      'Select an absolute Claude Code executable or npm cli.js path.',
    )
  const npm = path.basename(executable) === 'cli.js'
  if (
    !npm
    && process.platform === 'win32'
    && !executable.toLowerCase().endsWith('.exe')
  )
    throw new Error('Select claude.exe or npm cli.js, not a shell wrapper.')
  const environment = { ...env }
  delete environment.ELECTRON_RUN_AS_NODE
  let command = executable
  if (npm) {
    if (env === process.env && process.platform === 'win32')
      environment.PATH = `${env.PATH ?? env.Path ?? ''}${path.delimiter}${await refreshRegistryPath()}`
    const node = pathRoots(environment, process.platform)
      .map((root) =>
        path.join(root, process.platform === 'win32' ? 'node.exe' : 'node'),
      )
      .find((candidate) => fs.existsSync(candidate))
    if (!node)
      throw new Error(
        'The npm Claude Code installation needs Node.js on PATH. Install native Claude Code or select a working Node.js installation.',
      )
    command = node
  }
  const { stdout } = await run(
    command,
    npm ? [executable, '--version'] : ['--version'],
    {
      env: environment,
      timeout: 10_000,
      windowsHide: true,
      maxBuffer: 64 * 1024,
    },
  ).catch(() => {
    throw new Error(
      'Claude Code --version could not run. Check the selected executable and Node.js installation.',
    )
  })
  return {
    executable,
    version: parseClaudeVersion(stdout.toString()),
    kind: npm ? 'npm' : 'native',
  }
}

export async function discoverClaude(
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
  inspect: typeof inspectClaude = inspectClaude,
  readInstalledPath: () => Promise<string> = () =>
    env === process.env ? refreshRegistryPath() : Promise.resolve(''),
) {
  const searchEnv = {
    ...env,
    PATH: `${env.PATH ?? env.Path ?? ''}${path.delimiter}${await readInstalledPath()}`,
  }
  const installations: ClaudeInstallation[] = []
  const warnings: string[] = []
  const seen = new Set<string>()
  for (const candidate of claudeCandidates(searchEnv, home)) {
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
        `Could not verify Claude Code at ${candidate}. Check --version or select another installation.`,
      )
    }
  }
  return { installations, warnings }
}
