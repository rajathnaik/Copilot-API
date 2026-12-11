import { describe, expect, test } from 'bun:test'
import {
  compareVersions,
  fetchChecksum,
  fetchReleaseList,
  releasesUrl,
  selectRelease,
} from '../src/host/releases'

const root = 'https://github.com/rajathnaik/Copilot-API/releases'
const assetName = (version: string) => `App.${version}.zip`

function release(version: string, options: { prerelease?: boolean } = {}) {
  const tag = `modelbridge-v${version}`
  const asset = (name: string) => ({
    name,
    browser_download_url: `${root}/download/${tag}/${name}`,
    size: 10,
  })
  return {
    tag_name: tag,
    draft: false,
    prerelease: options.prerelease ?? false,
    published_at: null,
    html_url: `${root}/tag/${tag}`,
    assets: [asset(assetName(version)), asset(`${assetName(version)}.sha256`)],
  }
}

describe('compareVersions', () => {
  test('orders releases and pre-release identifiers semantically', () => {
    expect(compareVersions('0.1.10', '0.1.9')).toBe(1)
    expect(compareVersions('0.2.0-dev.2', '0.2.0')).toBe(-1)
    expect(compareVersions('0.2.0-dev.10', '0.2.0-dev.9')).toBe(1)
    expect(compareVersions('0.2.0-dev', '0.2.0-dev.1')).toBe(-1)
    expect(compareVersions('0.2.0-1', '0.2.0-beta')).toBe(-1)
    expect(compareVersions('0.2.0-alpha', '0.2.0-beta')).toBe(-1)
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0)
    expect(() => compareVersions('1.0', '1.0.0')).toThrow()
  })
})

describe('selectRelease', () => {
  test('picks the newest release with its checksum and honors the prerelease policy', () => {
    const list = [
      release('0.1.19'),
      release('0.2.0-dev.1', { prerelease: true }),
      { ...release('0.3.0'), assets: [] },
      { ...release('0.4.0'), html_url: 'https://example.com/fake' },
      { ...release('0.5.0'), draft: true },
    ]
    expect(
      selectRelease(list, '0.1.18', { assetName, prereleases: false }),
    ).toMatchObject({
      version: '0.1.19',
      assetUrl: `${root}/download/modelbridge-v0.1.19/App.0.1.19.zip`,
      checksumUrl: `${root}/download/modelbridge-v0.1.19/App.0.1.19.zip.sha256`,
    })
    expect(
      selectRelease(list, '0.1.18', { assetName, prereleases: true })?.version,
    ).toBe('0.2.0-dev.1')
    expect(
      selectRelease(list, '0.2.0', { assetName, prereleases: true }),
    ).toBeNull()
  })
})

describe('release downloads', () => {
  test('explains rate limits and other release-list failures', async () => {
    const seen: string[] = []
    const ok = await fetchReleaseList(async (url, init) => {
      seen.push(url, new Headers(init?.headers).get('user-agent') ?? '')
      return Response.json([])
    }, 'ModelBridge/1.0.0')
    expect(ok).toEqual([])
    expect(seen).toEqual([releasesUrl, 'ModelBridge/1.0.0'])
    await expect(
      fetchReleaseList(async () => new Response('', { status: 429 }), 'x'),
    ).rejects.toThrow('limiting update checks')
    await expect(
      fetchReleaseList(async () => new Response('', { status: 500 }), 'x'),
    ).rejects.toThrow('GitHub returned 500')
  })

  test('reads a checksum file and rejects missing or malformed ones', async () => {
    const digest = 'AB'.repeat(32)
    expect(
      await fetchChecksum(
        async () => new Response(`${digest}  App.zip\n`),
        'u',
      ),
    ).toBe(digest.toLowerCase())
    await expect(
      fetchChecksum(async () => new Response('', { status: 404 }), 'u'),
    ).rejects.toThrow('could not be downloaded (404)')
    await expect(
      fetchChecksum(async () => new Response('not a hash'), 'u'),
    ).rejects.toThrow('not valid')
  })
})
