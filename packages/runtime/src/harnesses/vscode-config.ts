import path from 'node:path'
import {
  applyEdits,
  modify,
  parse as parseJsonc,
  parseTree,
  type Node as JsonNode,
  type ParseError,
} from 'jsonc-parser'
import {
  preferredVsCodeProtocol,
  type AvailableModel,
  type Protocol,
} from '../contracts'
export { preferredVsCodeProtocol } from '../contracts'

export type VsCodeEdition = 'stable' | 'insiders'

export const vscodeProviderName = 'ModelBridge'
export const vscodeProviderVendor = 'customendpoint'
export const vscodeAppHeader = 'x-modelbridge-app'
// VS Code treats the provider-level apiKey as a reference into its private
// secret storage (`${input:chat.lm.secret.*}`), so a plain key written there
// resolves to nothing. Custom endpoints accept this header instead and then
// stop sending their own Authorization header.
export const vscodeKeyHeader = 'x-api-key'

const DEFAULT_CONTEXT_WINDOW = 128_000
const DEFAULT_MAX_OUTPUT = 16_384

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const eol = (text: string) => (text.includes('\r\n') ? '\r\n' : '\n')

function strictJsonc(text: string): { value: unknown } | null {
  const errors: ParseError[] = []
  const value: unknown = parseJsonc(text, errors, { allowTrailingComma: true })
  return errors.length ? null : { value }
}

export function vscodeEditionFolder(edition: VsCodeEdition): string {
  return edition === 'insiders' ? 'Code - Insiders' : 'Code'
}

export function vscodeConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string,
  edition: VsCodeEdition = 'stable',
  platform: NodeJS.Platform = process.platform,
): string {
  const paths = platform === 'win32' ? path.win32 : path.posix
  const override = env.VSCODE_USER_DATA_DIR?.trim()
  if (override)
    return paths.join(
      paths.resolve(override),
      'User',
      'chatLanguageModels.json',
    )
  const folder = vscodeEditionFolder(edition)
  if (platform === 'win32') {
    const appData =
      env.VSCODE_APPDATA?.trim()
      || env.APPDATA?.trim()
      || paths.join(home, 'AppData', 'Roaming')
    return paths.join(appData, folder, 'User', 'chatLanguageModels.json')
  }
  if (platform === 'darwin')
    return paths.join(
      home,
      'Library',
      'Application Support',
      folder,
      'User',
      'chatLanguageModels.json',
    )
  const configHome = env.XDG_CONFIG_HOME?.trim() || paths.join(home, '.config')
  return paths.join(configHome, folder, 'User', 'chatLanguageModels.json')
}

export function vscodeProtocolPath(protocol: Protocol): string {
  if (protocol === 'responses') return '/v1/responses'
  if (protocol === 'messages') return '/v1/messages'
  return '/v1/chat/completions'
}

function modelTokenLimits(model: AvailableModel) {
  const contextWindow = model.contextWindow ?? DEFAULT_CONTEXT_WINDOW
  // VS Code's custom endpoint math requires positive maxOutputTokens and
  // maxInputTokens + maxOutputTokens <= contextWindow.
  const rawOutput = model.maxOutputTokens ?? DEFAULT_MAX_OUTPUT
  const maxOutputTokens = Math.max(
    1,
    Math.min(rawOutput, Math.max(1, Math.floor(contextWindow / 2))),
  )
  const maxInputTokens = Math.max(1, contextWindow - maxOutputTokens)
  return { contextWindow, maxInputTokens, maxOutputTokens }
}

export function vscodeModelEntry(
  model: AvailableModel,
  origin: string,
  key: string,
) {
  const apiType = preferredVsCodeProtocol(model)
  const { contextWindow, maxInputTokens, maxOutputTokens } =
    modelTokenLimits(model)
  const efforts = model.reasoningEfforts?.filter((effort) => effort !== 'none')
  return {
    id: model.id,
    name: `${model.name} (${model.sourceLabel})`,
    url: `${origin}${vscodeProtocolPath(apiType)}`,
    apiType,
    ...(apiType === 'responses' ? { statefulResponses: false } : {}),
    toolCalling: model.supportsTools !== false,
    vision: model.inputModalities?.includes('image') ?? false,
    contextWindow,
    maxInputTokens,
    maxOutputTokens,
    ...(efforts?.length ?
      {
        thinking: true,
        supportsReasoningEffort: efforts,
        reasoningEffortFormat: apiType,
      }
    : {}),
    requestHeaders: { [vscodeKeyHeader]: key, [vscodeAppHeader]: 'vscode' },
  }
}

export function vscodeProviderEntry(
  selected: AvailableModel,
  models: AvailableModel[],
  origin: string,
  key: string,
) {
  const ordered = [
    selected,
    ...models.filter((item) => item.id !== selected.id),
  ]
  return {
    name: vscodeProviderName,
    vendor: vscodeProviderVendor,
    models: ordered.map((item) => vscodeModelEntry(item, origin, key)),
  }
}

function isManagedProvider(entry: unknown): boolean {
  return (
    isRecord(entry)
    && entry.vendor === vscodeProviderVendor
    && entry.name === vscodeProviderName
  )
}

function parseProviderArray(text: string): {
  items: unknown[]
  managedIndex: number | undefined
} {
  if (!text.trim()) return { items: [], managedIndex: undefined }
  const parsed = strictJsonc(text)
  if (!parsed) throw new Error('The file is not valid JSON.')
  if (!Array.isArray(parsed.value))
    throw new Error(
      'VS Code chatLanguageModels.json must contain a JSON array at the top level.',
    )
  let managedIndex: number | undefined
  for (const [index, item] of parsed.value.entries()) {
    if (!isManagedProvider(item)) continue
    if (managedIndex !== undefined)
      throw new Error(
        'More than one ModelBridge customendpoint provider exists in chatLanguageModels.json. Remove duplicates and try again.',
      )
    managedIndex = index
  }
  return { items: parsed.value, managedIndex }
}

function detectIndent(text: string): {
  insertSpaces: boolean
  tabSize: number
} {
  const line = text.split(/\r?\n/u).find((item) => /^[ \t]+\S/u.test(item))
  if (line?.startsWith('\t')) return { insertSpaces: false, tabSize: 2 }
  return { insertSpaces: true, tabSize: 2 }
}

const LOCAL_KEY = '<modelbridge-local-key>'
const sensitiveSetting =
  /(?:api[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|bearer[_-]?token|secret|password|authorization|headers)$/iu
const secretMask = (value: unknown, key?: string) =>
  key !== undefined && value === key ? LOCAL_KEY : '••••••••'
const headerContainer = /headers$/iu

function redactJsonc(text: string, key?: string): string {
  const edits: Array<{ start: number; length: number; content: string }> = []
  const mask = (value: JsonNode) =>
    edits.push({
      start: value.offset,
      length: value.length,
      content: JSON.stringify(secretMask(value.value as unknown, key)),
    })
  const walk = (node: JsonNode) => {
    if (node.type === 'property') {
      const name: unknown = node.children?.[0]?.value
      const value = node.children?.[1]
      if (typeof name === 'string' && sensitiveSetting.test(name) && value) {
        // Header maps can hold any credential name, so mask every value
        // except ModelBridge's non-secret attribution header.
        if (headerContainer.test(name) && value.type === 'object') {
          for (const header of value.children ?? []) {
            const headerName: unknown = header.children?.[0]?.value
            const headerValue = header.children?.[1]
            if (headerValue && headerName !== vscodeAppHeader) mask(headerValue)
          }
          return
        }
        mask(value)
        return
      }
    }
    for (const child of node.children ?? []) walk(child)
  }
  const tree = parseTree(text, [], { allowTrailingComma: true })
  if (tree) walk(tree)
  for (const edit of edits.sort((left, right) => right.start - left.start))
    text =
      text.slice(0, edit.start)
      + edit.content
      + text.slice(edit.start + edit.length)
  return text
}

// Exposes the top-level chatLanguageModels.json array as a keyed record so
// AppConfigurations can track, preview and restore only the ModelBridge entry.
export const vscodeModelsFormat = {
  read(text: string) {
    const { items, managedIndex } = parseProviderArray(text)
    const otherCount =
      managedIndex === undefined ? items.length : items.length - 1
    return {
      ...(managedIndex !== undefined ?
        { modelbridge: items[managedIndex] }
      : {}),
      ...(otherCount > 0 ? { otherProviders: true } : {}),
    }
  },
  set(text: string, keys: string[], value: unknown) {
    if (keys.length !== 1 || keys[0] !== 'modelbridge')
      throw new Error(
        `Unsupported VS Code configuration key: ${keys.join('.')}`,
      )
    const { managedIndex } = parseProviderArray(text)
    const ending = eol(text)
    const base = text.trim() ? text : `[]${ending}`
    if (value === undefined) {
      if (managedIndex === undefined) return text
      const edits = modify(base, [managedIndex], undefined, {
        formattingOptions: { ...detectIndent(base), eol: ending },
      })
      return applyEdits(base, edits)
    }
    const edits = modify(base, [managedIndex ?? -1], value, {
      formattingOptions: { ...detectIndent(base), eol: ending },
      isArrayInsertion: managedIndex === undefined,
    })
    return applyEdits(base, edits)
  },
  preview(text: string, key?: string) {
    if (!text.trim()) return text
    return redactJsonc(text, key)
  },
  lossy: () => false,
}
