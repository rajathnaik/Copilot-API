import type { AvailableModel } from '../contracts'
import {
  CLAUDE_1M_CONTEXT_SUFFIX,
  CLAUDE_1M_CONTEXT_THRESHOLD,
  formatContextVariant,
} from './context-variants'

export interface ClaudeCredentialHelper {
  command: string
  args: string[]
}

export const claudeFamilies = ['opus', 'sonnet', 'haiku', 'fable'] as const

export function isClaude1mModel(
  model: Pick<AvailableModel, 'contextWindow'>,
): boolean {
  return (
    typeof model.contextWindow === 'number'
    && model.contextWindow >= CLAUDE_1M_CONTEXT_THRESHOLD
  )
}

// Claude Code enables a 1M context window on unrecognized custom model IDs
// when the route carries the [1m] suffix (and strips [1m] when forwarding).
export function claudeModelRoute(
  model: Pick<AvailableModel, 'id' | 'contextWindow'>,
): string {
  if (!isClaude1mModel(model) || model.id.endsWith(CLAUDE_1M_CONTEXT_SUFFIX))
    return model.id
  return `${model.id}${CLAUDE_1M_CONTEXT_SUFFIX}`
}

export function stripClaudeModelSuffix(id: string): string {
  return id.endsWith(CLAUDE_1M_CONTEXT_SUFFIX) ?
      id.slice(0, -CLAUDE_1M_CONTEXT_SUFFIX.length)
    : id
}

export function claudeModelPicker(
  selected: AvailableModel,
  models: AvailableModel[],
) {
  const ordered = [
    selected,
    ...models.filter((item) => item.id !== selected.id),
  ]
  return {
    replaceBuiltInOptions: true,
    options: ordered.map((item) => ({
      model: claudeModelRoute(item),
      label: `${item.name} (${item.sourceLabel})`,
      description:
        item.contextWindow ?
          `${formatContextVariant(item.contextWindow).label} context`
        : 'ModelBridge',
    })),
  }
}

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
