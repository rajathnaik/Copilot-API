import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const appDir = path.resolve(scriptDir, '..')
const repoRoot = path.resolve(appDir, '..', '..')
const outDir = path.join(appDir, 'out')
const releaseDir = path.join(appDir, 'release')
const iconPath = path.join(
  repoRoot,
  'apps',
  'modelbridge',
  'assets',
  'icon.ico',
)
const pkg = JSON.parse(
  fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'),
)

function normalizeWindowsVersion(version) {
  const parts = String(version)
    .split(/[-+]/u)[0]
    .split('.')
    .map((part) => Number(part) || 0)
  while (parts.length < 4) parts.push(0)
  return parts.slice(0, 4).join('.')
}

fs.mkdirSync(outDir, { recursive: true })
fs.mkdirSync(releaseDir, { recursive: true })

// 1. Generate compiled entry embedding icon.ico for the native tray icon.
const compiledEntry = path.join(outDir, 'compiled-entry.ts')
const iconBase64 =
  fs.existsSync(iconPath) ? fs.readFileSync(iconPath).toString('base64') : null
const entryLines = ["import { runCli, setEmbeddedTrayIcon } from '../src/main'"]
if (iconBase64) {
  entryLines.push('', `setEmbeddedTrayIcon(${JSON.stringify(iconBase64)})`)
}
entryLines.push('', 'void runCli()', '')
fs.writeFileSync(compiledEntry, entryLines.join('\n'), 'utf8')

// 2. Compile standalone single-file Windows EXE with Bun.
const outExe = path.join(releaseDir, 'ModelBridgeHost.exe')
const stagingExe = path.join(outDir, `ModelBridgeHost-${process.pid}.exe`)
const bunArgs = [
  'build',
  '--compile',
  '--target=bun-windows-x64',
  '--minify',
  '--windows-hide-console',
  '--windows-title=ModelBridge Host',
  '--windows-publisher=ModelBridge',
  `--windows-version=${normalizeWindowsVersion(pkg.version)}`,
  '--windows-description=ModelBridge Host - Share GitHub Copilot models over Dev Tunnels',
  '--windows-copyright=ModelBridge',
]
if (fs.existsSync(iconPath)) bunArgs.push(`--windows-icon=${iconPath}`)
bunArgs.push(compiledEntry, '--outfile', stagingExe)

console.log('[build:host] Compiling standalone ModelBridgeHost.exe...')
let built = false
let lastError = null
for (let attempt = 1; attempt <= 3; attempt++) {
  try {
    if (fs.existsSync(stagingExe)) fs.unlinkSync(stagingExe)
    execFileSync('bun', bunArgs, { cwd: appDir, stdio: 'inherit' })
    built = true
    break
  } catch (error) {
    lastError = error
    if (attempt < 3) {
      console.warn(
        `[build:host] Compile attempt ${attempt} failed (Windows metadata lock); retrying...`,
      )
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 750)
    }
  }
}
if (!built) throw lastError

if (fs.existsSync(outExe)) fs.unlinkSync(outExe)
fs.renameSync(stagingExe, outExe)

const stats = fs.statSync(outExe)
console.log(
  `[build:host] Ready: ${outExe} (${(stats.size / (1024 * 1024)).toFixed(2)} MB)`,
)
