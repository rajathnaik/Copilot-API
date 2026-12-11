import { z } from 'zod'

export type UpdateFetch = (url: string, init?: RequestInit) => Promise<Response>

const releaseRepository = 'rajathnaik/Copilot-API'
export const releasesUrl = `https://api.github.com/repos/${releaseRepository}/releases?per_page=30`
const releaseRoot = `https://github.com/${releaseRepository}/releases`
const tagPrefix = 'modelbridge-v'

/** One verified release asset plus its `.sha256` companion. */
export interface ReleaseAsset {
  version: string
  tag: string
  prerelease: boolean
  publishedAt: string | null
  pageUrl: string
  assetUrl: string
  checksumUrl: string
  size: number
}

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

/** Semantic version order, including pre-release identifiers. */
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

/**
 * I pick the newest published release above `current` that carries the named
 * asset and its checksum at the canonical GitHub URLs; anything else is
 * skipped so a tampered release listing can't redirect the download.
 */
export function selectRelease(
  releases: unknown,
  current: string,
  options: { assetName: (version: string) => string; prereleases: boolean },
): ReleaseAsset | null {
  let best: ReleaseAsset | null = null
  for (const release of releasesSchema.parse(releases)) {
    const tag = release.tag_name
    if (release.draft || !tag.startsWith(tagPrefix)) continue
    if (release.prerelease && !options.prereleases) continue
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
    const name = options.assetName(version)
    const asset = findAsset(name)
    const checksum = findAsset(`${name}.sha256`)
    if (!asset || !checksum) continue
    best = {
      version,
      tag,
      prerelease: release.prerelease,
      publishedAt: release.published_at,
      pageUrl,
      assetUrl: asset.browser_download_url,
      checksumUrl: checksum.browser_download_url,
      size: asset.size,
    }
  }
  return best
}

/** Fetches the release list, turning GitHub rate limits into plain advice. */
export async function fetchReleaseList(
  fetcher: UpdateFetch,
  userAgent: string,
): Promise<unknown> {
  const response = await fetcher(releasesUrl, {
    headers: {
      accept: 'application/vnd.github+json',
      'user-agent': userAgent,
    },
    signal: AbortSignal.timeout(20_000),
  })
  if (response.status === 403 || response.status === 429)
    throw new Error(
      'GitHub is limiting update checks right now. Try again in an hour.',
    )
  if (!response.ok)
    throw new Error(`GitHub returned ${response.status} for the release list.`)
  return response.json()
}

/** Downloads a `.sha256` file and returns its lowercase hex digest. */
export async function fetchChecksum(
  fetcher: UpdateFetch,
  url: string,
): Promise<string> {
  const response = await fetcher(url, { signal: AbortSignal.timeout(30_000) })
  if (!response.ok)
    throw new Error(
      `The release checksum could not be downloaded (${response.status}).`,
    )
  const expected = /^([a-f0-9]{64})\b/iu
    .exec((await response.text()).trim())?.[1]
    ?.toLowerCase()
  if (!expected) throw new Error('The release checksum file is not valid.')
  return expected
}
