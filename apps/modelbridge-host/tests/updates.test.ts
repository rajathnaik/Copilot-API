import { describe, expect, test } from 'bun:test'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { HostRuntime } from '../src/host-runtime'
import {
  applyBundleZip,
  compareVersions,
  downloadAndVerifyBundleZip,
  extractZipEntries,
  findHostUpdate,
  type HostAvailableUpdate,
  type UpdateFetch,
} from '../src/updates'

function crc32(data: Buffer): number {
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i]
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function makeTestZip(
  files: Array<{ name: string; content: string; deflate?: boolean }>,
): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8')
    const raw = Buffer.from(file.content, 'utf8')
    const method = file.deflate ? 8 : 0
    const body = file.deflate ? zlib.deflateRawSync(raw) : raw
    const crc = crc32(raw)

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4)
    localHeader.writeUInt16LE(0, 6)
    localHeader.writeUInt16LE(method, 8)
    localHeader.writeUInt32LE(crc, 14)
    localHeader.writeUInt32LE(body.length, 18)
    localHeader.writeUInt32LE(raw.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28)
    localParts.push(localHeader, nameBuf, body)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(20, 4)
    centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt16LE(0, 8)
    centralHeader.writeUInt16LE(method, 10)
    centralHeader.writeUInt32LE(crc, 16)
    centralHeader.writeUInt32LE(body.length, 20)
    centralHeader.writeUInt32LE(raw.length, 24)
    centralHeader.writeUInt16LE(nameBuf.length, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt32LE(offset, 42)
    centralParts.push(centralHeader, nameBuf)

    offset += localHeader.length + nameBuf.length + body.length
  }

  const centralBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, centralBuf, eocd])
}

describe('standalone host updates', () => {
  test('compareVersions handles numeric semver order', () => {
    expect(compareVersions('0.1.16', '0.1.15')).toBeGreaterThan(0)
    expect(compareVersions('0.1.15', '0.1.15')).toBe(0)
    expect(compareVersions('0.1.9', '0.1.15')).toBeLessThan(0)
    expect(compareVersions('0.2.0', '0.1.99')).toBeGreaterThan(0)
  })

  test('findHostUpdate finds the newest stable host bundle release', async () => {
    const root = 'https://github.com/rajathnaik/Copilot-API/releases'
    const fetcher: UpdateFetch = async () =>
      new Response(
        JSON.stringify([
          {
            tag_name: 'modelbridge-v0.1.17-beta.1',
            html_url: `${root}/tag/modelbridge-v0.1.17-beta.1`,
            published_at: '2026-04-21T00:00:00Z',
            draft: false,
            prerelease: true,
            assets: [
              {
                name: 'ModelBridgeHost-bundle.0.1.17-beta.1.zip',
                browser_download_url: `${root}/download/modelbridge-v0.1.17-beta.1/ModelBridgeHost-bundle.0.1.17-beta.1.zip`,
                size: 100,
              },
              {
                name: 'ModelBridgeHost-bundle.0.1.17-beta.1.zip.sha256',
                browser_download_url: `${root}/download/modelbridge-v0.1.17-beta.1/ModelBridgeHost-bundle.0.1.17-beta.1.zip.sha256`,
                size: 90,
              },
            ],
          },
          {
            tag_name: 'modelbridge-v0.1.16',
            html_url: `${root}/tag/modelbridge-v0.1.16`,
            published_at: '2026-04-20T00:00:00Z',
            draft: false,
            prerelease: false,
            assets: [
              {
                name: 'ModelBridgeHost-bundle.0.1.16.zip',
                browser_download_url: `${root}/download/modelbridge-v0.1.16/ModelBridgeHost-bundle.0.1.16.zip`,
                size: 123456,
              },
              {
                name: 'ModelBridgeHost-bundle.0.1.16.zip.sha256',
                browser_download_url: `${root}/download/modelbridge-v0.1.16/ModelBridgeHost-bundle.0.1.16.zip.sha256`,
                size: 102,
              },
            ],
          },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )

    const found = await findHostUpdate(fetcher, '0.1.15')
    expect(found).not.toBeNull()
    expect(found?.version).toBe('0.1.16')
    expect(found?.bundleUrl).toContain('ModelBridgeHost-bundle.0.1.16.zip')
    expect(found?.checksumUrl).toContain(
      'ModelBridgeHost-bundle.0.1.16.zip.sha256',
    )

    const alreadyCurrent = await findHostUpdate(fetcher, '0.1.16')
    expect(alreadyCurrent).toBeNull()
  })

  test('extractZipEntries supports STORE and DEFLATE and rejects corrupted CRC-32', () => {
    const zip = makeTestZip([
      {
        name: 'modelbridge-host.mjs',
        content: 'console.log("host")',
        deflate: true,
      },
      {
        name: 'host-launcher.mjs',
        content: 'console.log("launcher")',
        deflate: false,
      },
    ])
    const entries = extractZipEntries(zip)
    expect([...entries.keys()]).toEqual([
      'modelbridge-host.mjs',
      'host-launcher.mjs',
    ])
    expect(entries.get('modelbridge-host.mjs')?.toString('utf8')).toBe(
      'console.log("host")',
    )
    expect(entries.get('host-launcher.mjs')?.toString('utf8')).toBe(
      'console.log("launcher")',
    )

    // Corrupt a byte in the stored file payload
    const corrupted = Buffer.from(zip)
    const idx = corrupted.indexOf(Buffer.from('console.log("launcher")'))
    expect(idx).toBeGreaterThan(-1)
    corrupted[idx] ^= 0xff
    expect(() => extractZipEntries(corrupted)).toThrow(/CRC-32/u)
  })

  test('applyBundleZip updates allowlisted bundle files and ignores unexpected paths', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbh-upd-'))
    try {
      fs.writeFileSync(path.join(dir, 'modelbridge-host.mjs'), 'old host')
      fs.writeFileSync(path.join(dir, 'host-launcher.mjs'), 'old launcher')

      const zip = makeTestZip([
        {
          name: 'ModelBridgeHost-bundle/modelbridge-host.mjs',
          content: 'new host',
          deflate: true,
        },
        {
          name: 'ModelBridgeHost-bundle/host-launcher.mjs',
          content: 'new launcher',
          deflate: true,
        },
        {
          name: 'ModelBridgeHost-bundle/Install-ModelBridgeHost.bat',
          content: '@echo off\r\necho install\r\n',
          deflate: true,
        },
        {
          name: 'ModelBridgeHost-bundle/README.txt',
          content: 'new readme',
          deflate: false,
        },
        { name: '../evil.txt', content: 'nope', deflate: false },
        { name: 'unexpected.exe', content: 'nope', deflate: false },
      ])

      const portableData = path.join(dir, 'data')
      fs.mkdirSync(portableData, { recursive: true })
      fs.writeFileSync(path.join(portableData, 'state.json'), '{"keep":true}')

      const written = applyBundleZip(zip, dir)
      expect(written.sort()).toEqual([
        'Install-ModelBridgeHost.bat',
        'README.txt',
        'host-launcher.mjs',
        'modelbridge-host.mjs',
      ])
      expect(
        fs.readFileSync(path.join(dir, 'modelbridge-host.mjs'), 'utf8'),
      ).toBe('new host')
      expect(fs.readFileSync(path.join(dir, 'host-launcher.mjs'), 'utf8')).toBe(
        'new launcher',
      )
      expect(
        fs.readFileSync(path.join(portableData, 'state.json'), 'utf8'),
      ).toBe('{"keep":true}')
      expect(fs.existsSync(path.join(dir, 'unexpected.exe'))).toBe(false)
      expect(fs.existsSync(path.join(path.dirname(dir), 'evil.txt'))).toBe(
        false,
      )
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('downloadAndVerifyBundleZip verifies SHA-256 and rejects mismatched digests', async () => {
    const zip = makeTestZip([
      { name: 'modelbridge-host.mjs', content: 'v9.9.9', deflate: true },
      { name: 'host-launcher.mjs', content: 'launcher', deflate: true },
    ])
    const goodHash = crypto.createHash('sha256').update(zip).digest('hex')
    const info: HostAvailableUpdate = {
      version: '9.9.9',
      tag: 'modelbridge-v9.9.9',
      prerelease: false,
      pageUrl:
        'https://github.com/rajathnaik/Copilot-API/releases/tag/modelbridge-v9.9.9',
      publishedAt: '2026-04-20T00:00:00Z',
      bundleUrl:
        'https://github.com/rajathnaik/Copilot-API/releases/download/modelbridge-v9.9.9/ModelBridgeHost-bundle.9.9.9.zip',
      checksumUrl:
        'https://github.com/rajathnaik/Copilot-API/releases/download/modelbridge-v9.9.9/ModelBridgeHost-bundle.9.9.9.zip.sha256',
      size: zip.length,
    }
    const makeFetcher =
      (checksum: string): UpdateFetch =>
      async (url) => {
        if (url.endsWith('.sha256')) {
          return new Response(
            `${checksum}  ModelBridgeHost-bundle.9.9.9.zip\n`,
            { status: 200 },
          )
        }
        return new Response(new Uint8Array(zip), {
          status: 200,
          headers: { 'content-length': String(zip.length) },
        })
      }

    const progressValues: number[] = []
    const downloaded = await downloadAndVerifyBundleZip(
      makeFetcher(goodHash),
      info,
      (p) => progressValues.push(p),
    )
    expect(downloaded.equals(zip)).toBe(true)
    expect(progressValues.at(-1)).toBe(1)

    await expect(
      downloadAndVerifyBundleZip(
        makeFetcher('0'.repeat(64)),
        info,
        () => undefined,
      ),
    ).rejects.toThrow(/SHA-256/u)
  })

  test('HostRuntime checkForUpdates and installUpdate apply verified bundle and request restart', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbh-data-'))
    const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbh-bundle-'))
    fs.writeFileSync(path.join(bundleDir, 'modelbridge-host.mjs'), 'old')
    fs.writeFileSync(path.join(bundleDir, 'host-launcher.mjs'), 'old')

    const zip = makeTestZip([
      {
        name: 'modelbridge-host.mjs',
        content: 'updated-host-bundle',
        deflate: true,
      },
      {
        name: 'host-launcher.mjs',
        content: 'updated-launcher-bundle',
        deflate: true,
      },
    ])
    const hash = crypto.createHash('sha256').update(zip).digest('hex')
    const root = 'https://github.com/rajathnaik/Copilot-API/releases'

    let restarted = false
    const updateFetcher: UpdateFetch = async (url) => {
      if (url.includes('/releases?')) {
        return new Response(
          JSON.stringify([
            {
              tag_name: 'modelbridge-v9.9.9',
              html_url: `${root}/tag/modelbridge-v9.9.9`,
              published_at: '2026-04-20T00:00:00Z',
              draft: false,
              prerelease: false,
              assets: [
                {
                  name: 'ModelBridgeHost-bundle.9.9.9.zip',
                  browser_download_url: `${root}/download/modelbridge-v9.9.9/ModelBridgeHost-bundle.9.9.9.zip`,
                  size: zip.length,
                },
                {
                  name: 'ModelBridgeHost-bundle.9.9.9.zip.sha256',
                  browser_download_url: `${root}/download/modelbridge-v9.9.9/ModelBridgeHost-bundle.9.9.9.zip.sha256`,
                  size: 100,
                },
              ],
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('.sha256')) {
        return new Response(`${hash}  ModelBridgeHost-bundle.9.9.9.zip\n`, {
          status: 200,
        })
      }
      return new Response(new Uint8Array(zip), { status: 200 })
    }

    const runtime = new HostRuntime({
      dataDir,
      bundleDir,
      updateFetcher,
      onRequestRestart: () => {
        restarted = true
      },
    })
    try {
      const checked = await runtime.checkForUpdates()
      expect(checked.phase).toBe('available')
      expect(checked.latest?.version).toBe('9.9.9')
      expect(checked.canAutoUpdate).toBe(true)

      const installed = await runtime.installUpdate()
      expect(installed.phase).toBe('installing')
      expect(
        fs.readFileSync(path.join(bundleDir, 'modelbridge-host.mjs'), 'utf8'),
      ).toBe('updated-host-bundle')
      expect(
        fs.readFileSync(path.join(bundleDir, 'host-launcher.mjs'), 'utf8'),
      ).toBe('updated-launcher-bundle')

      await new Promise((resolve) => setTimeout(resolve, 250))
      expect(restarted).toBe(true)
    } finally {
      await runtime.dispose()
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(bundleDir, { recursive: true, force: true })
    }
  })
})
