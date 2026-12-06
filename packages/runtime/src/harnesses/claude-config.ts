export interface ClaudeCredentialHelper {
  command: string
  args: string[]
}

export const claudeFamilies = ['opus', 'sonnet', 'haiku', 'fable'] as const

// apiKeyHelper is a shell command, unlike Codex's command/args configuration.
export function claudeHelperCommand(
  helper: ClaudeCredentialHelper,
  platform: NodeJS.Platform = process.platform,
) {
  const quote = (value: string) => {
    if (/[\0\r\n]/u.test(value))
      throw new Error(
        'The Claude credential helper path contains unsupported control characters.',
      )
    if (platform === 'win32') {
      if (/["%!]/u.test(value))
        throw new Error(
          'Claude Code helper paths on Windows cannot contain quotes, percent signs or exclamation marks.',
        )
      return `"${value}"`
    }
    return `'${value.replace(/'/gu, "'\\''")}'`
  }
  return [helper.command, ...helper.args].map(quote).join(' ')
}

export const claudeProviderSwitches = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_MANTLE',
] as const

export const claudeAuthOverrides = [
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
] as const
