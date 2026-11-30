import { afterEach, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import {
  compareVersions,
  downloadUpdate,
  findUpdate,
  releasesUrl,
  selectUpdate,
  type AvailableUpdate,
} from '../electron/updates'

const releases = 'https://github.com/pmalik8/Copilot-API/releases'
const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true })
})

function release(
  version: string,
  options: { draft?: boolean; prerelease?: boolean; assets?: string[] } = {},
) {
  const name = `ModelBridge.Setup.${version}.exe`
  const tag = `modelbridge-v${version}`
  return {
    tag_name: tag,
    draft: options.draft ?? false,
    prerelease: options.prerelease ?? true,
    published_at: '2026-11-03T00:00:00Z',
    html_url: `${releases}/tag/${tag}`,
    assets: (options.assets ?? [name, `${name}.sha256`]).map((asset) => ({
      name: asset,
      browser_download_url: `${releases}/download/${tag}/${asset}`,
      size: 4,
    })),
  }
}

test('orders versions with pre-releases below their release', () => {
  expect(compareVersions('0.1.3', '0.1.2')).toBe(1)
  expect(compareVersions('0.1.10', '0.1.9')).toBe(1)
  expect(compareVersions('0.2.0-dev.7', '0.2.0')).toBe(-1)
  expect(compareVersions('0.2.0-dev.10', '0.2.0-dev.9')).toBe(1)
  expect(compareVersions('0.2.0-dev.1', '0.2.0-dev')).toBe(1)
  expect(compareVersions('1.0.0-alpha', '1.0.0-1')).toBe(1)
  expect(compareVersions('0.1.2', '0.1.2')).toBe(0)
})

test('selects the newest installable release, skipping drafts and incomplete releases', () => {
  const candidates = [
    release('0.1.9', { draft: true }),
    release('0.1.8', { assets: ['ModelBridge.Setup.0.1.8.exe'] }),
    { ...release('0.1.11'), tag_name: 'gateway-v0.1.11' },
    release('0.1.7'),
    release('0.1.4-dev.1'),
    release('0.1.4', { prerelease: false }),
    release('0.1.2'),
  ]
  expect(selectUpdate(candidates, '0.1.3')).toMatchObject({
    version: '0.1.4',
    prerelease: false,
    installerUrl: `${releases}/download/modelbridge-v0.1.4/ModelBridge.Setup.0.1.4.exe`,
  })
  expect(selectUpdate(candidates, '0.1.4')).toBeNull()
})

test('starts a new update track at 0.1.1 without offering the historical 0.1.7 build', () => {
  const history = [release('0.1.7'), release('0.1.1')]
  expect(selectUpdate(history, '0.1.1')).toBeNull()
  expect(selectUpdate(history, '0.1.7')).toBeNull()
  expect(selectUpdate([...history, release('0.1.2')], '0.1.1')).toMatchObject({
    version: '0.1.2',
  })
})

test('checks only the new repo and rejects assets outside the expected tag and repository', async () => {
  const candidate = release('0.1.6')
  const wrongPage = {
    ...release('0.1.9'),
    html_url:
      'https://github.com/other/Copilot-API/releases/tag/modelbridge-v0.1.9',
  }
  const wrongInstaller = release('0.1.10')
  wrongInstaller.assets[0].browser_download_url =
    wrongInstaller.assets[0].browser_download_url.replace(
      '/pmalik8/',
      '/other/',
    )
  const wrongChecksum = release('0.1.11')
  wrongChecksum.assets[1].browser_download_url =
    wrongChecksum.assets[1].browser_download_url.replace(
      '/modelbridge-v0.1.11/',
      '/modelbridge-v0.1.7/',
    )
  const emptyAsset = release('0.1.12')
  emptyAsset.assets[0].size = 0
  const result = await findUpdate(async (url, init) => {
    expect(url).toBe(
      'https://api.github.com/repos/pmalik8/Copilot-API/releases?per_page=30',
    )
    expect(url).toBe(releasesUrl)
    expect(new Headers(init?.headers).get('user-agent')).toBe(
      'ModelBridge/0.1.1',
    )
    return Response.json([
      wrongPage,
      wrongInstaller,
      wrongChecksum,
      emptyAsset,
      candidate,
    ])
  }, '0.1.1')
  expect(result).toMatchObject({
    version: '0.1.6',
    pageUrl: candidate.html_url,
    installerUrl: candidate.assets[0].browser_download_url,
    checksumUrl: candidate.assets[1].browser_download_url,
  })
})

test('explains GitHub rate limits during the check', async () => {
  const fetcher = async () => new Response('', { status: 403 })
  await expect(findUpdate(fetcher, '0.1.3')).rejects.toThrow('limiting')
})

function update(content: Buffer): AvailableUpdate {
  const candidate = release('0.1.4')
  return {
    version: '0.1.4',
    tag: 'modelbridge-v0.1.4',
    prerelease: true,
    publishedAt: null,
    pageUrl: candidate.html_url,
    installerUrl: candidate.assets[0].browser_download_url,
    checksumUrl: candidate.assets[1].browser_download_url,
    size: content.length,
  }
}

test('downloads and verifies the installer against the published checksum', async () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), 'modelbridge-update-'),
  )
  directories.push(directory)
  const content = Buffer.from('installer bytes')
  const digest = createHash('sha256').update(content).digest('hex')
  const served = (checksum: string) => async (url: string) =>
    url.endsWith('.sha256') ?
      new Response(`${checksum}  ModelBridge.Setup.0.1.4.exe\n`)
    : new Response(content)
  const progress: number[] = []
  const file = await downloadUpdate(
    served(digest.toUpperCase()),
    update(content),
    directory,
    (value) => progress.push(value),
  )
  expect(fs.readFileSync(file)).toEqual(content)
  expect(progress.at(-1)).toBe(1)

  await expect(
    downloadUpdate(
      served('0'.repeat(64)),
      update(content),
      directory,
      () => {},
    ),
  ).rejects.toThrow('does not match')
  expect(fs.readdirSync(directory)).toEqual([])
})
