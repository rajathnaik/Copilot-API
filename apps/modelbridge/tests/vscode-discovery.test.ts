import { afterEach, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  discoverVsCode,
  inspectVsCode,
  parseVsCodeVersion,
  vscodeCandidates,
  type VsCodeCommandRunner,
} from '../electron/vscode-discovery'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true })
})

function tempDir(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  directories.push(dir)
  return dir
}

function createVsCodeLayout(
  root: string,
  options: {
    exeName?: string
    commitDir?: string
    product: Record<string, unknown>
    portable?: boolean
  },
) {
  const exeName = options.exeName ?? 'Code.exe'
  const exe = path.join(root, exeName)
  const appRoot =
    options.commitDir ?
      path.join(root, options.commitDir, 'resources', 'app')
    : path.join(root, 'resources', 'app')
  fs.mkdirSync(path.join(appRoot, 'out'), { recursive: true })
  fs.writeFileSync(exe, '')
  fs.writeFileSync(
    path.join(appRoot, 'product.json'),
    JSON.stringify(options.product),
  )
  fs.writeFileSync(path.join(appRoot, 'out', 'cli.js'), '')
  if (options.commitDir) {
    fs.mkdirSync(path.join(root, 'bin'), { recursive: true })
    fs.writeFileSync(
      path.join(root, 'bin', 'code.cmd'),
      `"%~dp0..\\Code.exe" "%~dp0..\\${options.commitDir}\\resources\\app\\out\\cli.js" %*\r\n`,
    )
  }
  if (options.portable)
    fs.mkdirSync(path.join(root, 'data', 'user-data'), { recursive: true })
  return { exe, cliJs: path.join(appRoot, 'out', 'cli.js') }
}

test('vscodeCandidates expands Windows, macOS and Linux install locations', () => {
  const win = vscodeCandidates(
    {
      LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local',
      ProgramFiles: 'C:\\Program Files',
      PATH: '"%LOCALAPPDATA%\\Programs\\Microsoft VS Code\\bin"',
    },
    'C:\\Users\\dev',
    'win32',
  )
  expect(win).toContain(
    'C:\\Users\\dev\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe',
  )
  expect(win).toContain(
    'C:\\Users\\dev\\AppData\\Local\\Programs\\Microsoft VS Code Insiders\\Code - Insiders.exe',
  )
  expect(win).toContain('C:\\Program Files\\Microsoft VS Code\\Code.exe')

  const mac = vscodeCandidates(
    { PATH: '/usr/local/bin' },
    '/Users/dev',
    'darwin',
  )
  expect(mac).toContain(
    '/Applications/Visual Studio Code.app/Contents/MacOS/Electron',
  )
  expect(mac).toContain(
    '/Applications/Visual Studio Code - Insiders.app/Contents/MacOS/Electron',
  )

  const linux = vscodeCandidates(
    { PATH: '/usr/local/bin' },
    '/home/dev',
    'linux',
  )
  expect(linux).toContain('/usr/share/code/code')
  expect(linux).toContain('/usr/share/code-insiders/code-insiders')
})

test('parseVsCodeVersion parses 3-line version output and rejects garbage', () => {
  expect(
    parseVsCodeVersion(
      '1.149.0\nfd90a6deb021003d28f232fd2199a70348aa3d28\nx64\n',
    ),
  ).toBe('1.149.0')
  expect(parseVsCodeVersion('1.150.0-insider\nabc123\nx64\n')).toBe(
    '1.150.0-insider',
  )
  expect(() => parseVsCodeVersion('Cursor 3.27.22')).toThrow(
    'valid VS Code version',
  )
})

test('inspectVsCode verifies modern commit-dir Stable, classic Insiders and portable layouts while rejecting forks', async () => {
  const root = tempDir('mb-vscode-inspect-')
  const appData = path.join(root, 'Roaming')
  const env: NodeJS.ProcessEnv = { APPDATA: appData }

  const stable = createVsCodeLayout(path.join(root, 'Microsoft VS Code'), {
    commitDir: 'fd90a6deb0',
    product: {
      applicationName: 'code',
      nameShort: 'Code',
      nameLong: 'Visual Studio Code',
    },
  })
  const insiders = createVsCodeLayout(
    path.join(root, 'Microsoft VS Code Insiders'),
    {
      exeName: 'Code - Insiders.exe',
      product: {
        applicationName: 'code-insiders',
        nameShort: 'Code - Insiders',
        nameLong: 'Visual Studio Code - Insiders',
      },
    },
  )
  const portable = createVsCodeLayout(path.join(root, 'VSCodePortable'), {
    product: { applicationName: 'code', nameLong: 'Visual Studio Code' },
    portable: true,
  })
  const cursor = createVsCodeLayout(path.join(root, 'Cursor'), {
    exeName: 'Code.exe',
    product: {
      applicationName: 'cursor',
      nameShort: 'Cursor',
      nameLong: 'Cursor',
    },
  })

  const calls: Array<{ command: string; args: string[]; nodeMode?: string }> =
    []
  const runner: VsCodeCommandRunner = async (command, args, options) => {
    calls.push({
      command,
      args,
      nodeMode: options.env?.ELECTRON_RUN_AS_NODE,
    })
    return { stdout: '1.149.0\nfd90a6deb0\nx64\n', stderr: '' }
  }

  const foundStable = await inspectVsCode(
    stable.exe,
    env,
    runner,
    root,
    'win32',
  )
  expect(foundStable).toEqual({
    executable: stable.exe,
    version: '1.149.0',
    edition: 'stable',
    configPath: path.join(appData, 'Code', 'User', 'chatLanguageModels.json'),
  })
  expect(calls[0]).toEqual({
    command: stable.exe,
    args: [stable.cliJs, '--version'],
    nodeMode: '1',
  })

  const foundInsiders = await inspectVsCode(
    insiders.exe,
    env,
    runner,
    root,
    'win32',
  )
  expect(foundInsiders.edition).toBe('insiders')
  expect(foundInsiders.configPath).toBe(
    path.join(appData, 'Code - Insiders', 'User', 'chatLanguageModels.json'),
  )

  const foundPortable = await inspectVsCode(
    portable.exe,
    env,
    runner,
    root,
    'win32',
  )
  expect(foundPortable.configPath).toBe(
    path.join(
      root,
      'VSCodePortable',
      'data',
      'user-data',
      'User',
      'chatLanguageModels.json',
    ),
  )

  await expect(
    inspectVsCode(cursor.exe, env, runner, root, 'win32'),
  ).rejects.toThrow('not Microsoft Visual Studio Code (found Cursor)')
  await expect(
    inspectVsCode('Code.exe', env, runner, root, 'win32'),
  ).rejects.toThrow('absolute VS Code executable')
  await expect(
    inspectVsCode(
      path.join(root, 'Microsoft VS Code', 'bin', 'code.cmd'),
      env,
      runner,
      root,
      'win32',
    ),
  ).rejects.toThrow('not a shell wrapper')
  await expect(
    inspectVsCode(
      path.join(root, 'missing', 'Code.exe'),
      env,
      runner,
      root,
      'win32',
    ),
  ).rejects.toThrow('does not exist')
})

test('discoverVsCode deduplicates candidates and sanitizes inspection failures', async () => {
  const root = tempDir('mb-vscode-discover-')
  const programs = path.join(root, 'AppData', 'Local', 'Programs')
  const stable = createVsCodeLayout(path.join(programs, 'Microsoft VS Code'), {
    commitDir: 'fd90a6deb0',
    product: { applicationName: 'code', nameLong: 'Visual Studio Code' },
  })
  const bad = createVsCodeLayout(
    path.join(programs, 'Microsoft VS Code Insiders'),
    {
      exeName: 'Code - Insiders.exe',
      product: {
        applicationName: 'code-insiders',
        nameLong: 'Visual Studio Code - Insiders',
      },
    },
  )
  const env: NodeJS.ProcessEnv = {
    LOCALAPPDATA: path.join(root, 'AppData', 'Local'),
    APPDATA: path.join(root, 'AppData', 'Roaming'),
    PATH: path.join(programs, 'Microsoft VS Code', 'bin'),
  }
  const result = await discoverVsCode(
    env,
    root,
    async (executable) => {
      if (executable === bad.exe)
        throw new Error('SECRET_TOKEN=should_not_appear_in_warning')
      return {
        executable,
        version: '1.149.0',
        edition: 'stable',
        configPath: path.join(root, 'chatLanguageModels.json'),
      }
    },
    () => Promise.resolve(''),
  )
  expect(result.installations).toHaveLength(1)
  expect(result.installations[0].executable).toBe(stable.exe)
  expect(result.warnings).toHaveLength(1)
  expect(result.warnings[0]).toContain(bad.exe)
  expect(result.warnings[0]).not.toContain('SECRET_TOKEN')
})
