import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  redactSecrets,
  type HermesConfigurationIntegration,
} from '@modelbridge/runtime/apps'

export interface HermesCommandResult {
  stdout: string
  stderr?: string
}

export type HermesCommandExecutor = (
  args: string[],
) => Promise<HermesCommandResult>

const executeHermes: HermesCommandExecutor = async (args) => {
  const result = await promisify(execFile)('hermes', args, {
    env: process.env,
    windowsHide: true,
    timeout: 15_000,
    maxBuffer: 128 * 1024,
    encoding: 'utf8',
  })
  return { stdout: result.stdout, stderr: result.stderr }
}

const errorCode = (error: unknown) =>
  error && typeof error === 'object' && 'code' in error ? error.code : undefined

const errorDetails = (error: unknown) => {
  const stderr =
    (
      error
      && typeof error === 'object'
      && 'stderr' in error
      && typeof error.stderr === 'string'
    ) ?
      error.stderr
    : ''
  const message = error instanceof Error ? error.message : String(error)
  return redactSecrets([stderr, message].filter(Boolean).join('\n')).slice(
    -2000,
  )
}

export function createHermesConfigurationIntegration(
  execute: HermesCommandExecutor = executeHermes,
): HermesConfigurationIntegration {
  return {
    async configure(model, provider, configPath) {
      let version: string
      try {
        const result = await execute(['--version'])
        version = result.stdout.trim() || 'unknown'
      } catch (error) {
        if (errorCode(error) === 'ENOENT') return { version: null }
        throw new Error(
          `Could not read the Hermes version: ${errorDetails(error)}`,
          { cause: error },
        )
      }

      const configArgs = ['--config', configPath]
      try {
        await execute([...configArgs, 'config', 'set', 'model.default', model])
        await execute([
          ...configArgs,
          'config',
          'set',
          'model.provider',
          provider,
        ])
        await execute([...configArgs, 'config', 'check'])
      } catch (error) {
        throw new Error(
          `Hermes ${version} rejected the ModelBridge configuration: ${errorDetails(error)}`,
          { cause: error },
        )
      }
      return { version }
    },
  }
}
