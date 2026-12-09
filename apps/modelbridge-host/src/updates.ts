import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { z } from 'zod'
import { isCompiledExecutable, launcherScriptEnvVar } from './startup'

const releaseRepository = 'rajathnaik/Copilot-API'
export const hostReleasesUrl = `https://api.github.com/repos/${releaseRepository}/releases?per_page=30`
const releaseRoot = `https://github.com/${releaseRepository}/releases`
const tagPrefix = 'modelbridge-v'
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

export type UpdateFetch = (url: string, init?: RequestInit) => Promise<Response>

const releasesSchema = z.array(
  z.object({
    tag_name: z.string(),
    draft: z.boolean(),
    prerelease: z.boolean(),
    published_at: z.string().nullable(),
    html_url: z.string().url(),
    assets: z.array(
      z.object({
        name: z.string(),
        browser_download_url: z.string().url(),
        size: z.number(),
      }),
    ),
  }),
)

const versionPattern =
  /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u

/** Semantic version comparison, including pre-release identifiers. */
export function compareVersions(left: string, right: string): number {
  const a = versionPattern.exec(left)
  const b = versionPattern.exec(right)
  if (!a || !b) throw new Error(`Cannot compare versions ${left} and ${right}.`)
  for (let index = 1; index <= 3; index++) {
    const difference = Number(a[index]) - Number(b[index])
    if (difference) return Math.sign(difference)
  }
  if (!a[4] || !b[4])
    return (
      a[4] ? -1
      : b[4] ? 1
      : 0
    )
  const x = a[4].split('.')
  const y = b[4].split('.')
  for (let index = 0; index < Math.max(x.length, y.length); index++) {
    if (x[index] === undefined) return -1
    if (y[index] === undefined) return 1
    const numeric = /^\d+$/u
    const xn = numeric.test(x[index])
    const yn = numeric.test(y[index])
    if (xn && yn) {
      const difference = Number(x[index]) - Number(y[index])
      if (difference) return Math.sign(difference)
    } else if (xn !== yn) return xn ? -1 : 1
    else if (x[index] !== y[index]) return x[index] < y[index] ? -1 : 1
  }
  return 0
}

/** Selects the newest published host bundle release above `current`. */
export function selectHostUpdate(
  releases: unknown,
  current: string,
): HostAvailableUpdate | null {
  const allowPrerelease = current.includes('-')
  let best: HostAvailableUpdate | null = null
  for (const release of releasesSchema.parse(releases)) {
    const tag = release.tag_name
    if (release.draft || !tag.startsWith(tagPrefix)) continue
    if (release.prerelease && !allowPrerelease) continue
    const version = tag.slice(tagPrefix.length)
    if (!versionPattern.test(version)) continue
    if (compareVersions(version, current) <= 0) continue
    if (best && compareVersions(version, best.version) <= 0) continue
    const pageUrl = `${releaseRoot}/tag/${tag}`
    if (release.html_url !== pageUrl) continue
    const assetUrl = (file: string) => `${releaseRoot}/download/${tag}/${file}`
    const findAsset = (file: string) =>
      release.assets.find(
        (asset) =>
          asset.name === file
          && asset.browser_download_url === assetUrl(file)
          && asset.size > 0,
      )
    const bundleName = `ModelBridgeHost-bundle.${version}.zip`
    const bundle = findAsset(bundleName)
    const checksum = findAsset(`${bundleName}.sha256`)
    if (!bundle || !checksum) continue
    best = {
      version,
      tag,
      prerelease: release.prerelease,
      publishedAt: release.published_at,
      pageUrl,
      bundleUrl: bundle.browser_download_url,
      checksumUrl: checksum.browser_download_url,
      size: bundle.size,
    }
  }
  return best
}

export async function findHostUpdate(
  fetcher: UpdateFetch,
  current: string,
): Promise<HostAvailableUpdate | null> {
  const response = await fetcher(hostReleasesUrl, {
    headers: {
      accept: 'application/vnd.github+json',
      'user-agent': `ModelBridgeHost/${current}`,
    },
    signal: AbortSignal.timeout(20_000),
  })
  if (response.status === 403 || response.status === 429)
    throw new Error(
      'GitHub is limiting update checks right now. Try again in an hour.',
    )
  if (!response.ok)
    throw new Error(`GitHub returned ${response.status} for the release list.`)
  return selectHostUpdate(await response.json(), current)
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
  const checksumResponse = await fetcher(update.checksumUrl, {
    signal: AbortSignal.timeout(30_000),
  })
  if (!checksumResponse.ok)
    throw new Error(
      `The release checksum could not be downloaded (${checksumResponse.status}).`,
    )
  const expected = /^([a-f0-9]{64})\b/iu
    .exec((await checksumResponse.text()).trim())?.[1]
    ?.toLowerCase()
  if (!expected) throw new Error('The release checksum file is not valid.')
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
