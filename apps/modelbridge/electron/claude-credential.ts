import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  claudeHelperCommand,
  type ClaudeCredentialHelper,
} from '@modelbridge/runtime/apps'
import type { ClaudeCommandRunner } from './claude-discovery'

const execute = promisify(execFile)

export async function verifyClaudeCredential(
  helper: ClaudeCredentialHelper,
  expected: string,
  run: ClaudeCommandRunner = execute,
) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  try {
    const command = claudeHelperCommand(helper)
    const windows = process.platform === 'win32'
    const { stdout } = await run(
      windows ?
        (process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe')
      : '/bin/sh',
      windows ? ['/d', '/s', '/c', `"${command}"`] : ['-c', command],
      {
        env,
        timeout: 30_000,
        windowsHide: true,
        windowsVerbatimArguments: windows,
        maxBuffer: 64 * 1024,
      },
    )
    if (!expected || stdout.toString().trim() !== expected)
      throw new Error('Unexpected helper output.')
  } catch {
    // execFile errors contain stdout/stderr, which may contain the local key.
    throw new Error(
      'Claude Code could not retrieve the expected local key through the credential helper. No harness settings were changed.',
    )
  }
}
