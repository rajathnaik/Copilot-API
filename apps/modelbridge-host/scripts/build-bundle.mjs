import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const appDir = path.resolve(scriptDir, '..')
const repoRoot = path.resolve(appDir, '..', '..')
const outDir = path.join(appDir, 'out')
const bundleDir = path.join(appDir, 'release', 'ModelBridgeHost-bundle')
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

fs.mkdirSync(outDir, { recursive: true })
fs.mkdirSync(bundleDir, { recursive: true })

// 1. Generate bundle entry embedding icon.ico for the Windows system tray.
const bundleEntry = path.join(outDir, 'bundle-entry.ts')
const iconBase64 =
  fs.existsSync(iconPath) ? fs.readFileSync(iconPath).toString('base64') : null
const entryLines = ["import { runCli, setEmbeddedTrayIcon } from '../src/main'"]
if (iconBase64) {
  entryLines.push('', `setEmbeddedTrayIcon(${JSON.stringify(iconBase64)})`)
}
entryLines.push('', 'void runCli()', '')
fs.writeFileSync(bundleEntry, entryLines.join('\n'), 'utf8')

// 2. Bundle single-file Node.js/Bun ESM host runtime (~330 KB).
const hostBundle = path.join(bundleDir, 'modelbridge-host.mjs')
console.log('[build:host:bundle] Bundling modelbridge-host.mjs...')
execFileSync(
  'bun',
  [
    'build',
    '--target=node',
    '--format=esm',
    '--minify',
    bundleEntry,
    '--outfile',
    hostBundle,
  ],
  { cwd: appDir, stdio: 'inherit' },
)

// 3. Bundle thin zero-dependency Node.js supervisor (~10 KB).
const launcherBundle = path.join(bundleDir, 'host-launcher.mjs')
console.log('[build:host:bundle] Bundling host-launcher.mjs...')
execFileSync(
  'bun',
  [
    'build',
    '--target=node',
    '--format=esm',
    '--minify',
    path.join(appDir, 'src', 'launcher.ts'),
    '--outfile',
    launcherBundle,
  ],
  { cwd: appDir, stdio: 'inherit' },
)

// 4. Write a clean double-click convenience launcher (plain .cmd, no VBS/PS).
const startCmd = path.join(bundleDir, 'Start-ModelBridgeHost.cmd')
fs.writeFileSync(
  startCmd,
  [
    '@echo off',
    'where node >nul 2>nul',
    'if errorlevel 1 (',
    '  echo Node.js 22+ is required on PATH to run ModelBridge Host.',
    '  pause',
    '  exit /b 1',
    ')',
    'node "%~dp0host-launcher.mjs" start %*',
    '',
  ].join('\r\n'),
  'utf8',
)

const installerName = 'Install-ModelBridgeHost.bat'
const installerBat = path.join(bundleDir, installerName)
const installerSource = fs.readFileSync(
  path.join(scriptDir, installerName),
  'utf8',
)
fs.writeFileSync(installerBat, installerSource.replace(/\r?\n/g, '\r\n'))

const prerequisitesName = 'Install-ModelBridgeHost-Prerequisites.bat'
const prerequisitesBat = path.join(bundleDir, prerequisitesName)
const prerequisitesSource = fs.readFileSync(
  path.join(scriptDir, prerequisitesName),
  'utf8',
)
fs.writeFileSync(
  prerequisitesBat,
  prerequisitesSource.replace(/\r?\n/g, '\r\n'),
)

// 5. Write concise drop-in README.
const readmeTxt = path.join(bundleDir, 'README.txt')
fs.writeFileSync(
  readmeTxt,
  [
    `ModelBridge Host Standalone Bundle v${pkg.version}`,
    '================================================',
    '',
    'Lightweight, background-only Copilot host over Microsoft Dev Tunnels.',
    'Runs directly on signed Node.js 22+ (or Bun) with no Electron, no admin',
    'rights, no unsigned EXE, no VBS/Scheduled Tasks, and no sleep overrides.',
    '',
    'Prerequisites:',
    '  - Node.js 22+ (node on PATH)',
    '  - Microsoft Dev Tunnels CLI (devtunnel on PATH)',
    `  I run ${prerequisitesName} to check both.`,
    '  It asks before installing missing tools via WinGet. The Node.js',
    '  installer may ask for administrator approval.',
    '',
    'Install to a custom folder (defaults to C:\\MB\\Host):',
    `  Double-click ${installerName} to copy this bundle into C:\\MB\\Host`,
    '  (or any custom folder you choose) and optionally migrate existing data.',
    '  You can also extract and run directly from any writable folder.',
    '',
    'Quick Start:',
    '  Double-click Start-ModelBridgeHost.cmd, or run:',
    '    node host-launcher.mjs start               Start in background & open status window',
    '    node host-launcher.mjs start --background  Start silently in the system tray',
    '    node host-launcher.mjs status              Check host, tunnel, and soft credit limit status',
    '    node host-launcher.mjs ui                  Reopen the compact status popup',
    '    node host-launcher.mjs stop                Gracefully stop host and supervisor',
    '    node host-launcher.mjs restart             Restart the background host',
    '    node host-launcher.mjs autostart on|off    Toggle Start with Windows (Startup folder)',
    '',
    'Notes:',
    '  - Credit limits are soft (warn-only) and never hard-block requests.',
    '  - Sleep / Modern Standby is left under Windows control; the tunnel',
    '    watchdog automatically reconnects when the laptop wakes.',
    '  - Portable data, credentials, logs, and UI profile stay inside',
    '    <host-folder>\\data (nothing is written to AppData; override with --data-dir).',
    '',
  ].join('\r\n'),
  'utf8',
)

const files = [
  hostBundle,
  launcherBundle,
  startCmd,
  installerBat,
  prerequisitesBat,
  readmeTxt,
]
let totalBytes = 0
for (const file of files) {
  const bytes = fs.statSync(file).size
  totalBytes += bytes
  console.log(
    `[build:host:bundle]   ${path.basename(file).padEnd(28)} ${(bytes / 1024).toFixed(1)} KB`,
  )
}
console.log(
  `[build:host:bundle] Ready: ${bundleDir} (${(totalBytes / 1024).toFixed(1)} KB total)`,
)
