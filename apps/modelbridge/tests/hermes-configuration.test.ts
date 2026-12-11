import { expect, test } from 'bun:test'
import {
  createHermesConfigurationIntegration,
  type HermesCommandResult,
} from '../electron/hermes-configuration'

test('Hermes configuration uses its versioned config commands and explicit target file', async () => {
  const calls: string[][] = []
  const execute = async (args: string[]): Promise<HermesCommandResult> => {
    calls.push(args)
    return { stdout: args[0] === '--version' ? 'Hermes 1.2.3' : '' }
  }
  const integration = createHermesConfigurationIntegration(execute)

  await expect(
    integration.configure(
      'pool/claude-opus-5.5',
      'custom:modelbridge-messages',
      'C:\\Users\\test\\.hermes\\config.yaml',
    ),
  ).resolves.toEqual({ version: 'Hermes 1.2.3' })
  expect(calls).toEqual([
    ['--version'],
    [
      '--config',
      'C:\\Users\\test\\.hermes\\config.yaml',
      'config',
      'set',
      'model.default',
      'pool/claude-opus-5.5',
    ],
    [
      '--config',
      'C:\\Users\\test\\.hermes\\config.yaml',
      'config',
      'set',
      'model.provider',
      'custom:modelbridge-messages',
    ],
    ['--config', 'C:\\Users\\test\\.hermes\\config.yaml', 'config', 'check'],
  ])
})

test('Hermes absence is reported as unverified, while validation errors stay explicit and redacted', async () => {
  const missing = Object.assign(new Error('not installed'), {
    code: 'ENOENT',
  })
  const absent = createHermesConfigurationIntegration(async () => {
    throw missing
  })
  await expect(
    absent.configure('pool/model', 'custom:modelbridge', 'config.yaml'),
  ).resolves.toEqual({ version: null })

  const failing = createHermesConfigurationIntegration(async (args) => {
    if (args[0] === '--version') return { stdout: 'Hermes 0.1' }
    throw Object.assign(new Error('config check failed'), {
      stderr: 'Invalid api_key: synthetic-secret-value',
    })
  })
  const error = await failing
    .configure('pool/model', 'custom:modelbridge', 'config.yaml')
    .then(
      () => null,
      (reason: unknown) => reason,
    )
  if (!(error instanceof Error))
    throw new Error('Hermes compatibility validation unexpectedly succeeded.')
  expect(error.message).toContain(
    'Hermes 0.1 rejected the ModelBridge configuration',
  )
  expect(error.message).not.toContain('synthetic-secret-value')
})
