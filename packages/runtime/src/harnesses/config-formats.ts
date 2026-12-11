import {
  applyEdits,
  modify,
  parse as parseJsonc,
  parseTree,
  type Node as JsonNode,
  type ParseError,
} from 'jsonc-parser'
import JSON5 from 'json5'
import { isScalar, parseDocument, visit } from 'yaml'

export type KeyPath = string[]
export type Entry = { path: KeyPath; value: unknown }

export interface Format {
  read(text: string): unknown
  set(text: string, path: KeyPath, value: unknown): string
  preview?(text: string, key?: string): string
  // Saving rewrites the whole file, dropping comments and formatting.
  lossy(text: string): boolean
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export function get(value: unknown, keys: KeyPath): unknown {
  let current = value
  for (const key of keys) {
    if (!isRecord(current) || !Object.hasOwn(current, key)) return undefined
    current = current[key]
  }
  return current
}

export function stableObjectOrder(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableObjectOrder)
  if (!isRecord(value)) return value
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, stableObjectOrder(value[key])]),
  )
}

function setObject(
  target: Record<string, unknown>,
  keys: KeyPath,
  value: unknown,
) {
  let current = target
  for (const key of keys.slice(0, -1)) {
    const next = current[key]
    if (!isRecord(next)) current[key] = {}
    current = current[key] as Record<string, unknown>
  }
  const last = keys[keys.length - 1]
  if (value === undefined) delete current[last]
  else current[last] = value
}

export const eol = (text: string) => (text.includes('\r\n') ? '\r\n' : '\n')

export function strictJsonc(text: string): { value: unknown } | null {
  const errors: ParseError[] = []
  const value: unknown = parseJsonc(text, errors, { allowTrailingComma: true })
  return errors.length ? null : { value }
}

function jsoncSet(text: string, keys: KeyPath, value: unknown) {
  const base = text.trim() ? text : `{}${eol(text)}`
  const edits = modify(base, keys, value, {
    formattingOptions: { insertSpaces: true, tabSize: 2, eol: eol(text) },
  })
  return applyEdits(base, edits)
}

export const jsonFormat: Format = {
  read(text) {
    if (!text.trim()) return {}
    const parsed = strictJsonc(text)
    if (!parsed) throw new Error('The file is not valid JSON.')
    return parsed.value
  },
  set: jsoncSet,
  preview: jsonPreview,
  lossy: () => false,
}

export const json5Format: Format = {
  read(text) {
    if (!text.trim()) return {}
    const parsed = strictJsonc(text)
    if (parsed) return parsed.value
    try {
      return JSON5.parse(text)
    } catch {
      throw new Error('The file is not valid JSON5.')
    }
  },
  set(text, keys, value) {
    if (!text.trim() || strictJsonc(text)) return jsoncSet(text, keys, value)
    const data: unknown = JSON5.parse(text)
    if (!isRecord(data)) throw new Error('The file must contain an object.')
    setObject(data, keys, value)
    return `${JSON.stringify(data, null, 2)}${eol(text)}`
  },
  preview(text, key) {
    if (!text.trim() || strictJsonc(text)) return jsonPreview(text, key)
    const value: unknown = JSON5.parse(text)
    return JSON.stringify(redactedValue(value, key), null, 2)
  },
  lossy: (text) => !!text.trim() && !strictJsonc(text),
}

export const yamlFormat: Format = {
  read(text) {
    const document = parseDocument(text)
    const [error] = document.errors
    if (error) throw new Error(`The file is not valid YAML (${error.code}).`)
    return (document.toJS() as unknown) ?? {}
  },
  set(text, keys, value) {
    const document = parseDocument(text)
    if (value === undefined) document.deleteIn(keys)
    else document.setIn(keys, document.createNode(value))
    const output = document.toString()
    return eol(text) === '\r\n' ? output.replace(/\r?\n/gu, '\r\n') : output
  },
  preview(text, key) {
    const document = parseDocument(text)
    visit(document, {
      Pair(_name, pair) {
        if (
          isScalar(pair.key)
          && typeof pair.key.value === 'string'
          && sensitiveSetting.test(pair.key.value)
        )
          pair.value = document.createNode(
            secretMask(isScalar(pair.value) ? pair.value.value : null, key),
          )
      },
    })
    return document.toString()
  },
  lossy: () => false,
}

// Sets one key path, replacing any non-object parent so the edit cannot fail.
export function setPath(
  format: Format,
  text: string,
  keys: KeyPath,
  value: unknown,
) {
  const current = format.read(text)
  if (value === undefined && get(current, keys) === undefined) return text
  let next = text
  for (let depth = 1; depth < keys.length; depth++) {
    const parent = get(current, keys.slice(0, depth))
    if (parent === undefined) break
    if (!isRecord(parent)) {
      next = format.set(next, keys.slice(0, depth), {})
      break
    }
  }
  return format.set(next, keys, value)
}

export const LOCAL_KEY = '<modelbridge-local-key>'
export const sensitiveSetting =
  /(?:api[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|bearer[_-]?token|secret|password|authorization|headers)$/iu
export const secretMask = (value: unknown, key?: string) =>
  key !== undefined && value === key ? LOCAL_KEY : '••••••••'

function redactedValue(value: unknown, key?: string): unknown {
  if (Array.isArray(value))
    return value.map((item: unknown) => redactedValue(item, key))
  if (!isRecord(value)) return value
  return Object.fromEntries(
    Object.entries(value).map(([name, field]) => [
      name,
      sensitiveSetting.test(name) ?
        secretMask(field, key)
      : redactedValue(field, key),
    ]),
  )
}

function jsonPreview(text: string, key?: string): string {
  const edits: Array<{ start: number; length: number; content: string }> = []
  const walk = (node: JsonNode) => {
    if (node.type === 'property') {
      const name: unknown = node.children?.[0]?.value
      const value = node.children?.[1]
      if (typeof name === 'string' && sensitiveSetting.test(name) && value) {
        edits.push({
          start: value.offset,
          length: value.length,
          content: JSON.stringify(secretMask(value.value as unknown, key)),
        })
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

const SECRET =
  /((?:api_?key|auth_?token|secret|password|authorization)["']?\s*[:=]\s*["']?)([^"'\s,}]+)/giu

export function redactSecrets(text: string, key?: string) {
  const masked = key ? text.split(key).join(LOCAL_KEY) : text
  return masked.replace(SECRET, (_, prefix: string, value: string) =>
    value === LOCAL_KEY ? `${prefix}${value}` : `${prefix}••••••••`,
  )
}

export function previewText(format: Format, text: string | null, key?: string) {
  const value = text ?? ''
  return redactSecrets(format.preview?.(value, key) ?? value, key)
}
