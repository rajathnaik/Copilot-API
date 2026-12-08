import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type { HostSnapshot } from './host-runtime'

let embeddedIconBase64: string | null = null

export function setEmbeddedTrayIcon(base64: string): void {
  embeddedIconBase64 = base64
}

function loadTrayIconBase64(): string | null {
  if (embeddedIconBase64) return embeddedIconBase64
  try {
    const devIcon = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      'modelbridge',
      'assets',
      'icon.ico',
    )
    if (fs.existsSync(devIcon)) {
      return fs.readFileSync(devIcon).toString('base64')
    }
  } catch {
    // Fall back to default Windows application icon.
  }
  return null
}

function buildTrayPowerShellScript(parentPid: number): string {
  return `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$parentPid = ${parentPid}
$script:exiting = $false
$script:iconStream = $null

function Emit-Event([string]$name) {
  try {
    [Console]::Out.WriteLine((@{ event = $name } | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
  } catch {}
}

$statusItem = New-Object System.Windows.Forms.ToolStripMenuItem 'ModelBridge Host — Starting...'
$statusItem.Enabled = $false
$openItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Open Status'
$openItem.Font = New-Object System.Drawing.Font([System.Drawing.SystemFonts]::MenuFont, [System.Drawing.FontStyle]::Bold)
$copyUrlItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Copy Tunnel URL'
$copyUrlItem.Enabled = $false
$copyKeyItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Copy API Key'
$copyBothItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Copy URL + API Key'
$copyBothItem.Enabled = $false
$toggleSharingItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Start Sharing'
$toggleSharingItem.Enabled = $false
$refreshModelsItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Refresh Models'
$refreshModelsItem.Enabled = $false
$checkUpdatesItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Check for Updates'
$quitItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Quit ModelBridge Host'

$openItem.Add_Click({ Emit-Event 'open' })
$copyUrlItem.Add_Click({ Emit-Event 'copy-url' })
$copyKeyItem.Add_Click({ Emit-Event 'copy-key' })
$copyBothItem.Add_Click({ Emit-Event 'copy-both' })
$toggleSharingItem.Add_Click({ Emit-Event 'toggle-sharing' })
$refreshModelsItem.Add_Click({ Emit-Event 'refresh-models' })
$checkUpdatesItem.Add_Click({ Emit-Event 'check-updates' })
$quitItem.Add_Click({ Emit-Event 'quit' })

$menu = New-Object System.Windows.Forms.ContextMenuStrip
[void]$menu.Items.Add($statusItem)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($openItem)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($copyUrlItem)
[void]$menu.Items.Add($copyKeyItem)
[void]$menu.Items.Add($copyBothItem)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($toggleSharingItem)
[void]$menu.Items.Add($refreshModelsItem)
[void]$menu.Items.Add($checkUpdatesItem)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($quitItem)

$notifyIcon = New-Object System.Windows.Forms.NotifyIcon
$notifyIcon.Icon = [System.Drawing.SystemIcons]::Application
$notifyIcon.Text = 'ModelBridge Host'
$notifyIcon.ContextMenuStrip = $menu
$notifyIcon.Visible = $true

$notifyIcon.Add_MouseClick({
  param($s, $e)
  if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) { Emit-Event 'open' }
})
$notifyIcon.Add_DoubleClick({ Emit-Event 'open' })

$context = New-Object System.Windows.Forms.ApplicationContext

$powerHandler = [Microsoft.Win32.PowerModeChangedEventHandler]{
  param($s, $e)
  if ($e.Mode -eq [Microsoft.Win32.PowerModes]::Resume) { Emit-Event 'power-resume' }
}
[Microsoft.Win32.SystemEvents]::add_PowerModeChanged($powerHandler)

$shutdown = {
  if ($script:exiting) { return }
  $script:exiting = $true
  try { $pollTimer.Stop() } catch {}
  try { [Microsoft.Win32.SystemEvents]::remove_PowerModeChanged($powerHandler) } catch {}
  try { $notifyIcon.Visible = $false; $notifyIcon.Dispose() } catch {}
  if ($null -ne $script:iconStream) {
    try { $script:iconStream.Dispose() } catch {}
  }
  $context.ExitThread()
}

$handleCommand = {
  param([string]$line)
  try { $msg = $line | ConvertFrom-Json } catch { return }
  if ($null -eq $msg) { return }
  switch ($msg.cmd) {
    'quit' { & $shutdown }
    'icon' {
      if ($msg.base64) {
        try {
          $bytes = [Convert]::FromBase64String([string]$msg.base64)
          $ms = New-Object System.IO.MemoryStream (,$bytes)
          $icon = New-Object System.Drawing.Icon $ms
          $notifyIcon.Icon = $icon
          if ($null -ne $script:iconStream) { $script:iconStream.Dispose() }
          $script:iconStream = $ms
        } catch {}
      }
    }
    'copy' {
      if ($msg.text) {
        try {
          [System.Windows.Forms.Clipboard]::SetText([string]$msg.text)
          if ($msg.toast) {
            $notifyIcon.ShowBalloonTip(2000, 'ModelBridge Host', [string]$msg.toast, [System.Windows.Forms.ToolTipIcon]::Info)
          }
        } catch {}
      }
    }
    'toast' {
      if ($msg.text) {
        try {
          $notifyIcon.ShowBalloonTip(3000, 'ModelBridge Host', [string]$msg.text, [System.Windows.Forms.ToolTipIcon]::Info)
        } catch {}
      }
    }
    'state' {
      if ($msg.status) { $statusItem.Text = [string]$msg.status }
      if ($msg.tooltip) {
        $t = [string]$msg.tooltip
        $notifyIcon.Text = if ($t.Length -gt 63) { $t.Substring(0, 63) } else { $t }
      }
      $hasUrl = [bool]$msg.hasUrl
      $sharing = [bool]$msg.sharing
      $canShare = [bool]$msg.canShare
      $signedIn = [bool]$msg.signedIn
      $copyUrlItem.Enabled = $hasUrl
      $copyBothItem.Enabled = $hasUrl
      $toggleSharingItem.Text = if ($sharing) { 'Stop Sharing' } else { 'Start Sharing' }
      $toggleSharingItem.Enabled = $sharing -or $canShare
      $refreshModelsItem.Enabled = $signedIn
      if ($msg.updateLabel) { $checkUpdatesItem.Text = [string]$msg.updateLabel }
    }
  }
}

$stdinReader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), [System.Text.Encoding]::UTF8)
$script:readTask = $stdinReader.ReadLineAsync()
$script:tickCount = 0

$pollTimer = New-Object System.Windows.Forms.Timer
$pollTimer.Interval = 80
$pollTimer.Add_Tick({
  if ($script:exiting) { return }
  while ($null -ne $script:readTask -and $script:readTask.IsCompleted) {
    if ($script:readTask.IsFaulted -or $script:readTask.IsCanceled) {
      $script:readTask = $null
      & $shutdown
      return
    }
    $line = $script:readTask.Result
    if ($null -eq $line) {
      $script:readTask = $null
      & $shutdown
      return
    }
    $script:readTask = $stdinReader.ReadLineAsync()
    if ($line.Trim().Length -gt 0) { & $handleCommand $line }
  }
  $script:tickCount++
  if ($parentPid -gt 0 -and ($script:tickCount % 25) -eq 0) {
    try {
      $p = [System.Diagnostics.Process]::GetProcessById($parentPid)
      if ($p.HasExited) { & $shutdown }
    } catch {
      & $shutdown
    }
  }
})
$pollTimer.Start()
Emit-Event 'ready'
[System.Windows.Forms.Application]::Run($context)
`.trim()
}

const trayEventSchema = z.object({
  event: z.enum([
    'ready',
    'open',
    'copy-url',
    'copy-key',
    'copy-both',
    'toggle-sharing',
    'refresh-models',
    'check-updates',
    'power-resume',
    'quit',
  ]),
})

export type TrayEventName = Exclude<
  z.infer<typeof trayEventSchema>['event'],
  'ready'
>

export interface TrayBridge {
  update(snapshot: HostSnapshot): void
  copy(text: string, toast?: string): void
  notify(text: string): void
  dispose(): Promise<void>
}

function buildTraySummary(snapshot: HostSnapshot) {
  const statusMap: Record<HostSnapshot['stateSummary'], string> = {
    sharing: `Sharing · ${snapshot.copilot.modelCount} models`,
    reconnecting: 'Reconnecting tunnel…',
    ready: 'Ready (not sharing)',
    setup: 'Setup needed',
    error: 'Attention needed',
  }
  const status = statusMap[snapshot.stateSummary]
  const tooltip =
    snapshot.tunnel.running ?
      `ModelBridge Host — Sharing (${snapshot.copilot.modelCount} models)`
    : `ModelBridge Host — ${status}`
  const updateLabel =
    snapshot.updates.phase === 'available' && snapshot.updates.latest ?
      `Update Available (v${snapshot.updates.latest.version})…`
    : snapshot.updates.phase === 'checking' ? 'Checking for Updates…'
    : 'Check for Updates'
  return {
    cmd: 'state',
    status,
    tooltip,
    sharing: snapshot.tunnel.running,
    hasUrl: snapshot.tunnel.url !== null,
    canShare: snapshot.copilot.signedIn && snapshot.tunnel.user !== null,
    signedIn: snapshot.copilot.signedIn,
    updateLabel,
  }
}

export function buildTraySpawnArgs(parentPid: number): string[] {
  return [
    '-NoProfile',
    '-NonInteractive',
    '-STA',
    '-Command',
    buildTrayPowerShellScript(parentPid),
  ]
}

export function startTrayBridge(options: {
  onEvent: (event: TrayEventName) => void
  onError?: (message: string) => void
}): TrayBridge | null {
  if (process.platform !== 'win32') return null

  const psExe = path.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  )
  if (!fs.existsSync(psExe)) {
    options.onError?.('Windows PowerShell not found; tray icon disabled.')
    return null
  }

  let child: ChildProcessWithoutNullStreams
  try {
    child = spawn(psExe, buildTraySpawnArgs(process.pid), {
      windowsHide: true,
    })
  } catch (error) {
    options.onError?.(
      `Failed to start tray helper: ${error instanceof Error ? error.message : String(error)}`,
    )
    return null
  }

  let closed = false
  let buffer = ''

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk
    const lines = buffer.split(/\r?\n/u)
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.trim()) continue
      try {
        const parsed = trayEventSchema.safeParse(JSON.parse(line))
        if (parsed.success && parsed.data.event !== 'ready') {
          options.onEvent(parsed.data.event)
        }
      } catch {
        // Ignore non-JSON lines from PowerShell stdout.
      }
    }
  })

  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    const trimmed = chunk.trim()
    if (trimmed) options.onError?.(trimmed)
  })

  child.on('error', (error) => {
    options.onError?.(error.message)
  })
  child.on('close', () => {
    closed = true
  })

  const send = (payload: Record<string, unknown>) => {
    if (closed || !child.stdin.writable) return
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`)
    } catch {
      // Ignore write failures during shutdown.
    }
  }

  const iconBase64 = loadTrayIconBase64()
  if (iconBase64) send({ cmd: 'icon', base64: iconBase64 })

  return {
    update(snapshot) {
      send(buildTraySummary(snapshot))
    },
    copy(text, toast) {
      send({ cmd: 'copy', text, ...(toast ? { toast } : {}) })
    },
    notify(text) {
      send({ cmd: 'toast', text })
    },
    async dispose() {
      if (closed) return
      send({ cmd: 'quit' })
      try {
        child.stdin.end()
      } catch {
        // Ignore already closed stdin.
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            child.kill()
          } catch {
            // Already exited.
          }
          resolve()
        }, 1500)
        child.once('close', () => {
          clearTimeout(timer)
          resolve()
        })
      })
    },
  }
}
