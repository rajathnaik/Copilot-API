import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { inflateRawSync } from 'node:zlib'
import {
  compareVersions,
  fetchChecksum,
  fetchReleaseList,
  releasesUrl,
  selectRelease,
  type UpdateFetch,
} from '@modelbridge/runtime/host'
import { isCompiledExecutable, launcherScriptEnvVar } from './startup'

export const hostReleasesUrl = releasesUrl
const maxBundleBytes = 32 * 1024 * 1024

export const allowedBundleFiles = new Set([
  'modelbridge-host.mjs',
  'host-launcher.mjs',
  'Start-ModelBridgeHost.cmd',
  'Install-ModelBridgeHost.bat',
  'Install-ModelBridgeHost-Prerequisites.bat',
  'README.txt',
])

export interface HostAvailableUpdate {
  version: string
  tag: string
  prerelease: boolean
  publishedAt: string | null
  pageUrl: string
  bundleUrl: string
  checksumUrl: string
  size: number
}

export interface HostUpdateState {
  phase:
    | 'idle'
    | 'checking'
    | 'current'
    | 'available'
    | 'downloading'
    | 'installing'
    | 'error'
  current: string
  latest: HostAvailableUpdate | null
  progress: number | null
  error: string | null
  checkedAt: string | null
  canAutoUpdate: boolean
  bundleDir: string | null
}

export { compareVersions, type UpdateFetch }

/** Selects the newest published host bundle release above `current`. */
export function selectHostUpdate(
  releases: unknown,
  current: string,
): HostAvailableUpdate | null {
  const release = selectRelease(releases, current, {
    assetName: (version) => `ModelBridgeHost-bundle.${version}.zip`,
    // A stable host stays on stable releases; a pre-release host follows both.
    prereleases: current.includes('-'),
  })
  if (!release) return null
  const { assetUrl, ...rest } = release
  return { ...rest, bundleUrl: assetUrl }
}

export async function findHostUpdate(
  fetcher: UpdateFetch,
  current: string,
): Promise<HostAvailableUpdate | null> {
  return selectHostUpdate(
    await fetchReleaseList(fetcher, `ModelBridgeHost/${current}`),
    current,
  )
}

/**
 * Resolves the writable standalone bundle directory when running from
 * `modelbridge-host.mjs` + `host-launcher.mjs`, or returns `null` for compiled
 * EXEs / source checkouts where in-place bundle updates do not apply.
 */
export function resolveUpdatableBundleDir(
  options: {
    execPath?: string
    launcherScript?: string
    entryScript?: string
  } = {},
): string | null {
  const execPath = options.execPath ?? process.execPath
  if (isCompiledExecutable(execPath)) return null

  const launcher =
    options.launcherScript
    ?? (process.env[launcherScriptEnvVar]?.trim() || undefined)
  if (launcher) {
    const dir = path.dirname(path.resolve(launcher))
    if (
      fs.existsSync(path.join(dir, 'modelbridge-host.mjs'))
      && fs.existsSync(path.join(dir, 'host-launcher.mjs'))
    ) {
      return dir
    }
  }

  const entry = options.entryScript ?? process.argv[1]
  if (entry && path.basename(entry).toLowerCase() === 'modelbridge-host.mjs') {
    const dir = path.dirname(path.resolve(entry))
    if (fs.existsSync(path.join(dir, 'host-launcher.mjs'))) {
      return dir
    }
  }

  return null
}

// Standard IEEE 802.3 CRC-32 table for verifying ZIP entry integrity.
const crcTable = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

export function crc32(buffer: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buffer.length; i++) {
    c = crcTable[(c ^ buffer[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

/**
 * Pure-Node ZIP archive extractor (STORE + DEFLATE via `node:zlib`) so
 * bundle updates never invoke external shell or PowerShell archive commands.
 */
export function extractZipEntries(zipBuffer: Buffer): Map<string, Buffer> {
  // Locate End of Central Directory (EOCD) signature 0x06054b50 from the tail.
  const minEocd = 22
  if (zipBuffer.length < minEocd) {
    throw new Error('Downloaded update archive is truncated.')
  }
  const searchStart = Math.max(0, zipBuffer.length - 65_557)
  let eocdOffset = -1
  for (let i = zipBuffer.length - minEocd; i >= searchStart; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Downloaded update archive is not a valid ZIP file.')
  }

  const entryCount = zipBuffer.readUInt16LE(eocdOffset + 10)
  const centralDirSize = zipBuffer.readUInt32LE(eocdOffset + 12)
  const centralDirOffset = zipBuffer.readUInt32LE(eocdOffset + 16)
  if (centralDirOffset + centralDirSize > eocdOffset) {
    throw new Error('ZIP central directory bounds are invalid.')
  }

  const entries = new Map<string, Buffer>()
  let offset = centralDirOffset
  for (let idx = 0; idx < entryCount; idx++) {
    if (
      offset + 46 > centralDirOffset + centralDirSize
      || zipBuffer.readUInt32LE(offset) !== 0x02014b50
    ) {
      throw new Error('ZIP central directory header is corrupted.')
    }
    const compressionMethod = zipBuffer.readUInt16LE(offset + 10)
    const expectedCrc = zipBuffer.readUInt32LE(offset + 16)
    const compressedSize = zipBuffer.readUInt32LE(offset + 20)
    const uncompressedSize = zipBuffer.readUInt32LE(offset + 24)
    const nameLen = zipBuffer.readUInt16LE(offset + 28)
    const extraLen = zipBuffer.readUInt16LE(offset + 30)
    const commentLen = zipBuffer.readUInt16LE(offset + 32)
    const localHeaderOffset = zipBuffer.readUInt32LE(offset + 42)
    const rawName = zipBuffer
      .subarray(offset + 46, offset + 46 + nameLen)
      .toString('utf8')
    offset += 46 + nameLen + extraLen + commentLen

    // Skip directory entries.
    if (rawName.endsWith('/') || rawName.endsWith('\\')) continue

    if (
      localHeaderOffset + 30 > zipBuffer.length
      || zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50
    ) {
      throw new Error(`Invalid local header for ZIP entry "${rawName}".`)
    }
    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataEnd > zipBuffer.length) {
      throw new Error(`ZIP entry "${rawName}" extends past end of file.`)
    }

    const compressed = zipBuffer.subarray(dataStart, dataEnd)
    let data: Buffer
    if (compressionMethod === 0) {
      data = Buffer.from(compressed)
    } else if (compressionMethod === 8) {
      data = inflateRawSync(compressed)
    } else {
      throw new Error(
        `Unsupported ZIP compression method ${compressionMethod} for "${rawName}".`,
      )
    }

    if (data.length !== uncompressedSize) {
      throw new Error(`ZIP entry "${rawName}" decompressed size mismatch.`)
    }
    if (crc32(data) !== expectedCrc) {
      throw new Error(`ZIP entry "${rawName}" failed CRC-32 verification.`)
    }
    entries.set(rawName.replace(/\\/gu, '/'), data)
  }

  return entries
}

function normalizeBundleEntryName(rawName: string): string | null {
  const cleaned = rawName.replace(/\\/gu, '/').replace(/^\/+/u, '')
  if (!cleaned || cleaned.includes('..')) return null
  const parts = cleaned.split('/').filter(Boolean)
  if (parts.length === 1 && allowedBundleFiles.has(parts[0])) {
    return parts[0]
  }
  if (
    parts.length === 2
    && parts[0].toLowerCase().startsWith('modelbridgehost-bundle')
    && allowedBundleFiles.has(parts[1])
  ) {
    return parts[1]
  }
  return null
}

/** Downloads and SHA-256 verifies a host bundle ZIP release. */
export async function downloadAndVerifyBundleZip(
  fetcher: UpdateFetch,
  update: HostAvailableUpdate,
  onProgress: (fraction: number) => void,
): Promise<Buffer> {
  const expected = await fetchChecksum(fetcher, update.checksumUrl)
  if (update.size <= 0 || update.size > maxBundleBytes)
    throw new Error('The release bundle has an unexpected size.')

  const response = await fetcher(update.bundleUrl, {
    signal: AbortSignal.timeout(5 * 60_000),
  })
  if (!response.ok || !response.body)
    throw new Error(
      `The host bundle could not be downloaded (${response.status}).`,
    )

  const hash = createHash('sha256')
  const chunks: Buffer[] = []
  let received = 0
  const reader = response.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    const buf = Buffer.from(value)
    received += buf.byteLength
    if (received > update.size) {
      await reader.cancel()
      throw new Error('The downloaded bundle is larger than published.')
    }
    hash.update(buf)
    chunks.push(buf)
    onProgress(received / update.size)
  }

  if (hash.digest('hex') !== expected || received !== update.size) {
    throw new Error(
      'The downloaded bundle does not match its published SHA-256 checksum.',
    )
  }
  return Buffer.concat(chunks)
}

/** Atomically replaces allowlisted bundle files in `bundleDir` from a verified ZIP. */
export function applyBundleZip(zipBuffer: Buffer, bundleDir: string): string[] {
  const entries = extractZipEntries(zipBuffer)
  const staged = new Map<string, Buffer>()
  for (const [rawName, content] of entries) {
    const fileName = normalizeBundleEntryName(rawName)
    if (fileName) staged.set(fileName, content)
  }
  if (!staged.has('modelbridge-host.mjs') || !staged.has('host-launcher.mjs')) {
    throw new Error(
      'The downloaded archive is missing required ModelBridge Host bundle files.',
    )
  }

  fs.mkdirSync(bundleDir, { recursive: true })
  const written: string[] = []
  for (const [fileName, content] of staged) {
    const target = path.join(bundleDir, fileName)
    const temp = `${target}.update.${process.pid}.tmp`
    fs.writeFileSync(temp, content)
    fs.renameSync(temp, target)
    written.push(fileName)
  }
  return written.sort()
}
