import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import {
  compareVersions,
  fetchChecksum,
  fetchReleaseList,
  releasesUrl,
  selectRelease,
  type UpdateFetch,
} from '@modelbridge/runtime/host'

export { compareVersions, releasesUrl }

const maxInstallerBytes = 1024 * 1024 * 1024

export interface AvailableUpdate {
  version: string
  tag: string
  prerelease: boolean
  publishedAt: string | null
  pageUrl: string
  installerUrl: string
  checksumUrl: string
  size: number
}

export interface UpdateState {
  phase:
    | 'idle'
    | 'checking'
    | 'current'
    | 'available'
    | 'downloading'
    | 'installing'
    | 'error'
  current: string
  latest: AvailableUpdate | null
  // Download progress from 0 to 1 while downloading.
  progress: number | null
  error: string | null
  checkedAt: string | null
}

type Fetch = UpdateFetch

/** Picks the newest published release, pre-releases included, above current. */
export function selectUpdate(
  releases: unknown,
  current: string,
): AvailableUpdate | null {
  const release = selectRelease(releases, current, {
    assetName: (version) => `ModelBridge.Setup.${version}.exe`,
    prereleases: true,
  })
  if (!release) return null
  const { assetUrl, ...rest } = release
  return { ...rest, installerUrl: assetUrl }
}

export async function findUpdate(
  fetcher: Fetch,
  current: string,
): Promise<AvailableUpdate | null> {
  return selectUpdate(
    await fetchReleaseList(fetcher, `ModelBridge/${current}`),
    current,
  )
}

/** Downloads the installer and verifies it against the published SHA-256. */
export async function downloadUpdate(
  fetcher: Fetch,
  update: AvailableUpdate,
  directory: string,
  onProgress: (fraction: number) => void,
): Promise<string> {
  const expected = await fetchChecksum(fetcher, update.checksumUrl)
  if (update.size <= 0 || update.size > maxInstallerBytes)
    throw new Error('The release installer has an unexpected size.')

  fs.rmSync(directory, { recursive: true, force: true })
  fs.mkdirSync(directory, { recursive: true })
  const target = path.join(directory, `ModelBridge.Setup.${update.version}.exe`)
  const partial = `${target}.partial`
  const response = await fetcher(update.installerUrl, {
    signal: AbortSignal.timeout(30 * 60_000),
  })
  if (!response.ok || !response.body)
    throw new Error(
      `The installer could not be downloaded (${response.status}).`,
    )
  const hash = createHash('sha256')
  const file = await fs.promises.open(partial, 'w')
  let received = 0
  try {
    const reader = response.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      received += value.byteLength
      if (received > update.size) {
        await reader.cancel()
        throw new Error('The installer download is larger than published.')
      }
      hash.update(value)
      await file.write(value)
      onProgress(received / update.size)
    }
  } catch (error) {
    await file.close()
    fs.rmSync(partial, { force: true })
    throw error
  }
  await file.close()
  if (hash.digest('hex') !== expected || received !== update.size) {
    fs.rmSync(partial, { force: true })
    throw new Error(
      'The downloaded installer does not match its published checksum, so it was deleted.',
    )
  }
  fs.renameSync(partial, target)
  return target
}
