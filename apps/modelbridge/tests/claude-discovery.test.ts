import { afterEach, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  claudeCandidates,
  discoverClaude,
  inspectClaude,
  parseClaudeVersion,
} from '../electron/claude-discovery'
import { verifyClaudeCredential } from '../electron/claude-credential'
import { ClaudeInstallationPicker } from '../src/AppsPanel'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true })
})
function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-claude-path-'))
  directories.push(home)
  return home
}

test('Claude discovery covers native, PATH, npm prefix, spaces and POSIX installations', () => {
  const windows = claudeCandidates(
    {
      Path: ' "%tools%";C:\\bin',
      TOOLS: 'C:\\Tools With Spaces',
      APPDATA: 'C:\\Roaming',
      NPM_CONFIG_PREFIX: 'C:\\npm',
    },
    'C:\\home',
    'win32',
  )
  expect(windows).toContain('C:\\home\\.local\\bin\\claude.exe')
  expect(windows).toContain('C:\\Tools With Spaces\\claude.exe')
  expect(windows).toContain(
    'C:\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js',
  )
  expect(windows).toContain(
    'C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js',
  )
  expect(windows.some((file) => file.endsWith('.cmd'))).toBe(false)
  const unix = claudeCandidates(
    { PATH: '/usr/local/bin:/opt/bin' },
    '/home/dev',
    'linux',
  )
  expect(unix).toContain('/home/dev/.local/bin/claude')
  expect(unix).toContain(
    '/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js',
  )
  expect(parseClaudeVersion('2.1.336 (Claude Code)\r\n')).toBe('2.1.336')
  expect(parseClaudeVersion('2.1.336-beta.1 (Claude Code)')).toBe(
    '2.1.336-beta.1',
  )
  expect(() => parseClaudeVersion('Claude Desktop 2026')).toThrow(
    'valid Claude Code',
  )
})

test('discovery verifies only existing candidates and never exposes subprocess errors', async () => {
  const home = fixture()
  const root = path.join(home, '.local', 'bin')
  fs.mkdirSync(root, { recursive: true })
  const executable = path.join(
    root,
    process.platform === 'win32' ? 'claude.exe' : 'claude',
  )
  fs.writeFileSync(executable, '')
  const found = await discoverClaude({ PATH: '' }, home, async (candidate) => ({
    executable: candidate,
    version: '2.1.336',
    kind: 'native',
  }))
  expect(found.installations).toHaveLength(1)
  const failed = await discoverClaude({ PATH: '' }, home, () =>
    Promise.reject(new Error('secret-output')),
  )
  expect(failed.installations).toHaveLength(0)
  expect(failed.warnings.join('')).not.toContain('secret-output')
  expect(failed.warnings.join('')).toContain(executable)
  expect(await discoverClaude({ PATH: '' }, fixture())).toEqual({
    installations: [],
    warnings: [],
  })
})

test('discovery uses a refreshed installed PATH without restarting ModelBridge', async () => {
  const home = fixture()
  const installed = path.join(home, 'new installation')
  fs.mkdirSync(installed)
  const executable = path.join(
    installed,
    process.platform === 'win32' ? 'claude.exe' : 'claude',
  )
  fs.writeFileSync(executable, '')
  const found = await discoverClaude(
    { PATH: '' },
    home,
    async (candidate, env) => {
      expect(env?.PATH).toContain(installed)
      return { executable: candidate, kind: 'native', version: '2.1.336' }
    },
    () => Promise.resolve(installed),
  )
  expect(found.installations[0].executable).toBe(executable)
})

test('native and npm verification use bounded asynchronous subprocesses without shell wrappers', async () => {
  const home = fixture()
  const node = path.join(
    home,
    process.platform === 'win32' ? 'node.exe' : 'node',
  )
  fs.writeFileSync(node, '')
  const calls: unknown[][] = []
  const run = (...args: unknown[]) => {
    calls.push(args)
    return Promise.resolve({ stdout: '2.1.336 (Claude Code)\n', stderr: '' })
  }
  const native = path.join(
    home,
    process.platform === 'win32' ? 'claude.exe' : 'claude',
  )
  expect(
    (await inspectClaude(native, { ELECTRON_RUN_AS_NODE: '1' }, run)).kind,
  ).toBe('native')
  expect(calls[0][1]).toEqual(['--version'])
  expect(calls[0][2]).toMatchObject({
    env: {},
    timeout: 10_000,
    windowsHide: true,
  })
  const cli = path.join(home, 'cli.js')
  expect((await inspectClaude(cli, { PATH: home }, run)).kind).toBe('npm')
  expect(calls[1][0]).toBe(node)
  expect(calls[1][1]).toEqual([cli, '--version'])
  if (process.platform === 'win32') {
    expect(
      (
        await inspectClaude(
          cli,
          { PATH: ' "%node_home%" ', NODE_HOME: home },
          run,
        )
      ).kind,
    ).toBe('npm')
    expect(calls[2][0]).toBe(node)
  }
  await expect(inspectClaude(cli, { PATH: '' }, run)).rejects.toThrow('Node.js')
  await expect(inspectClaude('relative', {}, run)).rejects.toThrow('absolute')
  await expect(
    inspectClaude(native, {}, () => Promise.reject(new Error('secret-output'))),
  ).rejects.toThrow('Claude Code --version could not run')
  if (process.platform === 'win32')
    await expect(
      inspectClaude(path.join(home, 'claude.cmd'), {}, run),
    ).rejects.toThrow('shell wrapper')
})

test('the credential helper works through the actual system shell with spaced paths', async () => {
  const home = fixture()
  const script = path.join(home, 'helper with spaces.cjs')
  fs.writeFileSync(script, 'process.stdout.write(process.argv[2])')
  await verifyClaudeCredential(
    { command: process.execPath, args: [script, 'synthetic-local-key'] },
    'synthetic-local-key',
  )
  await expect(
    verifyClaudeCredential(
      { command: process.execPath, args: [script, 'wrong-key'] },
      'synthetic-local-key',
    ),
  ).rejects.toThrow('No harness settings were changed')
  const failed = () =>
    Promise.reject(new Error('stdout=secret-key stderr=secret-key'))
  await expect(
    verifyClaudeCredential(
      { command: 'missing', args: [] },
      'secret-key',
      failed,
    ),
  ).rejects.toThrow('No harness settings were changed')
})

test('the Claude setup picker has a stable not-found state and a manual executable selection', () => {
  const html = renderToStaticMarkup(
    createElement(ClaudeInstallationPicker, { onReady: () => {} }),
  )
  expect(html).toContain('Claude Code installation')
  expect(html).toContain('Not found')
  expect(html).toContain('Select executable')
  expect(html).toContain('Recheck')
})
