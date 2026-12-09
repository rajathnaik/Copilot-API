import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { HostRuntime, hostVersion } from './host-runtime'
import {
  handOffToRunningInstance,
  removeInstanceRecord,
  writeInstanceRecord,
} from './single-instance'
import { defaultDataDir } from './state'
import {
  setEmbeddedTrayIcon,
  startTrayBridge,
  type TrayBridge,
  type TrayEventName,
} from './tray-bridge'
import { startUiServer } from './ui-server'
import { resolveUpdatableBundleDir } from './updates'
import { openStatusWindow } from './window-launcher'

export { setEmbeddedTrayIcon }

export interface CliArgs {
  background: boolean
  noTray: boolean
  noUi: boolean
  dataDir?: string
  uiPort?: number
  showVersion: boolean
  showHelp: boolean
}

export function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    background: false,
    noTray: false,
    noUi: false,
    showVersion: false,
    showHelp: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--background') args.background = true
    else if (token === '--no-tray') args.noTray = true
    else if (token === '--no-ui') args.noUi = true
    else if (token === '--version' || token === '-v') args.showVersion = true
    else if (token === '--help' || token === '-h') args.showHelp = true
    else if (token === '--data-dir' && argv[i + 1]) {
      args.dataDir = path.resolve(argv[++i])
    } else if (token.startsWith('--data-dir=')) {
      args.dataDir = path.resolve(token.slice('--data-dir='.length))
    } else if (token === '--ui-port' && argv[i + 1]) {
      args.uiPort = Number(argv[++i])
    }
  }
  return args
}

export async function runCli(
  argv: string[] = process.argv.slice(2),
): Promise<void> {
  const args = parseCliArgs(argv)
  if (args.showVersion) {
    console.log(`ModelBridge Host v${hostVersion}`)
    return
  }
  if (args.showHelp) {
    console.log(
      [
        `ModelBridge Host v${hostVersion}`,
        'Compact background Copilot model host over Microsoft Dev Tunnels.',
        '',
        'Options:',
        '  --background         Start silently in the system tray',
        '  --no-tray            Disable system tray icon',
        '  --no-ui              Do not open the status window on launch',
        '  --data-dir <path>    Override profile directory',
        '  --version, -v        Print version and exit',
      ].join('\n'),
    )
    return
  }

  const dataDir = args.dataDir ?? defaultDataDir()
  const alreadyRunning = await handOffToRunningInstance(dataDir, {
    focus: !args.background && !args.noUi,
  })
  if (alreadyRunning) return

  const bundleDir = resolveUpdatableBundleDir()
  const requestRestartAfterUpdate = () => {
    if (!bundleDir) return
    const launcherScript = path.join(bundleDir, 'host-launcher.mjs')
    if (!fs.existsSync(launcherScript)) return
    const restartArgs = [launcherScript, 'restart']
    if (args.dataDir) restartArgs.push('--data-dir', args.dataDir)
    if (args.noTray) restartArgs.push('--no-tray')
    if (args.noUi) restartArgs.push('--no-ui')
    const child = spawn(process.execPath, restartArgs, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    child.unref()
  }

  const runtime = new HostRuntime({
    dataDir,
    customDataDir: args.dataDir,
    bundleDir,
    onRequestRestart: requestRestartAfterUpdate,
  })

  let tray: TrayBridge | null = null
  let shuttingDown = false
  let uiServer: Awaited<ReturnType<typeof startUiServer>> | null = null

  const openUi = () => {
    if (!uiServer) return
    openStatusWindow(uiServer.launchUrl, dataDir)
  }

  const shutdown = async () => {
    if (shuttingDown) return
    shuttingDown = true
    runtime.log('host shutting down')
    if (uiServer) removeInstanceRecord(dataDir, uiServer.token)
    await tray?.dispose().catch(() => undefined)
    await uiServer?.close().catch(() => undefined)
    await runtime.dispose().catch(() => undefined)
    process.exit(0)
  }

  uiServer = await startUiServer({
    runtime,
    port: args.uiPort,
    onFocus: openUi,
    onQuit: () => void shutdown(),
  })

  writeInstanceRecord(dataDir, {
    pid: process.pid,
    port: uiServer.port,
    token: uiServer.token,
    startedAt: new Date().toISOString(),
  })

  const handleTrayEvent = (event: TrayEventName) => {
    const snap = runtime.snapshot()
    if (event === 'open') {
      openUi()
    } else if (event === 'copy-url' && snap.tunnel.url) {
      tray?.copy(snap.tunnel.url, 'Copied Dev Tunnel URL')
    } else if (event === 'copy-key') {
      tray?.copy(snap.apiKey.value, 'Copied API Key')
    } else if (event === 'copy-both' && snap.tunnel.url) {
      tray?.copy(
        `URL: ${snap.tunnel.url}\nAPI Key: ${snap.apiKey.value}`,
        'Copied URL + API Key',
      )
    } else if (event === 'toggle-sharing') {
      if (snap.tunnel.running) {
        void runtime.stopSharing().catch((error: unknown) => {
          runtime.log('tray stop failed', String(error))
        })
      } else {
        void runtime.startSharing().catch((error: unknown) => {
          runtime.log('tray start failed', String(error))
          openUi()
        })
      }
    } else if (event === 'refresh-models') {
      void runtime.refreshModels().catch((error: unknown) => {
        runtime.log('tray refresh failed', String(error))
      })
    } else if (event === 'check-updates') {
      void runtime
        .checkForUpdates()
        .then((updates) => {
          if (updates.phase === 'available' && updates.latest) {
            tray?.notify(
              `Update v${updates.latest.version} is available. Opening status window…`,
            )
            openUi()
          } else if (updates.phase === 'current') {
            tray?.notify(`ModelBridge Host v${updates.current} is up to date.`)
          } else if (updates.error) {
            tray?.notify(`Update check failed: ${updates.error}`)
          }
        })
        .catch((error: unknown) => {
          runtime.log('tray update check failed', String(error))
        })
    } else if (event === 'power-resume') {
      runtime.notifySystemResume()
    } else if (event === 'quit') {
      void shutdown()
    }
  }

  if (!args.noTray) {
    tray = startTrayBridge({
      onEvent: handleTrayEvent,
      onError: (msg) => runtime.log('tray error', msg),
    })
  }

  runtime.onChange(() => {
    tray?.update(runtime.snapshot())
  })

  process.once('SIGINT', () => void shutdown())
  process.once('SIGTERM', () => void shutdown())

  await runtime.init()
  tray?.update(runtime.snapshot())

  if (!args.background && !args.noUi) {
    openUi()
  }
}

function isDirectSourceEntry(): boolean {
  const entry =
    typeof Bun !== 'undefined' && Bun.main ? Bun.main : process.argv[1]
  if (!entry) return false
  try {
    const resolvedEntry = path.resolve(entry)
    const resolvedSelf = path.resolve(fileURLToPath(import.meta.url))
    return (
      resolvedEntry === resolvedSelf
      && path.basename(resolvedEntry).toLowerCase() === 'main.ts'
    )
  } catch {
    return false
  }
}

if (isDirectSourceEntry()) {
  void runCli()
}
