import os from 'node:os'
import path from 'node:path'
import { createGateway, serve, SourceService } from '@modelbridge/runtime'
import {
  defaultTunnelHealthSettings,
  type Protocol,
  type Source,
  type TunnelHealthSettings,
} from '@modelbridge/runtime/contracts'
import type { CopilotLogin, CopilotQuota } from '@modelbridge/runtime/copilot'
import { DevTunnels } from '@modelbridge/runtime/dev-tunnels'
import {
  createDiagnosticsLog,
  describeError,
  TunnelProcess,
  TunnelWatchdog,
  type DiagnosticsLog,
  type TunnelHealth,
  type TunnelLoginProvider,
  type TunnelUser,
} from '@modelbridge/runtime/host'
import {
  premiumLimitStatus,
  type ClientLimitStatus,
  type PremiumLimits,
} from '@modelbridge/runtime/limits'
import { UsageLedger, type UsageTotals } from '@modelbridge/runtime/usage'
import { hostVersion } from './paths'
import {
  createWindowsStartupManager,
  type StartupManager,
  type StartupStatus,
} from './startup'
import { HostStateStore } from './state'
import {
  applyBundleZip,
  downloadAndVerifyBundleZip,
  findHostUpdate,
  resolveUpdatableBundleDir,
  type HostUpdateState,
  type UpdateFetch,
} from './updates'

export { hostVersion }

export type HostStateSummary =
  | 'sharing'
  | 'reconnecting'
  | 'ready'
  | 'setup'
  | 'error'

export interface HostModelInfo {
  id: string
  modelId: string
  name: string
  protocol: Protocol
  protocols: Protocol[]
  shared: boolean
  premiumMultiplier?: number
}

export interface HostSnapshot {
  version: string
  dataDir: string
  logFile: string
  stateSummary: HostStateSummary
  copilot: {
    signedIn: boolean
    account: string | null
    modelCount: number
    sharesAllModels: boolean
    models: HostModelInfo[]
    signingIn: boolean
    login: CopilotLogin | null
    error: string | null
    refreshing: boolean
    quota: CopilotQuota | null
    quotaError: string | null
  }
  tunnel: {
    running: boolean
    starting: boolean
    url: string | null
    tunnelId: string
    port: number | null
    user: TunnelUser | null
    checkingUser: boolean
    signingIn: boolean
    login: { url: string; code: string } | null
    error: string | null
    accountError: string | null
    health: TunnelHealth
  }
  apiKey: {
    masked: string
    value: string
  }
  settings: {
    autoResumeSharing: boolean
    autoReconnect: boolean
    checkMinutes: number
    startup: StartupStatus
  }
  usage: {
    today: UsageTotals
    thirtyDays: UsageTotals
    month: ClientLimitStatus[]
    limits: PremiumLimits
    lastError: string | null
  }
  updates: HostUpdateState
}

export interface HostRuntimeOptions {
  dataDir: string
  customDataDir?: string
  fetcher?: ConstructorParameters<typeof SourceService>[3]
  updateFetcher?: UpdateFetch
  tunnel?: TunnelProcess
  startup?: StartupManager
  networkPollMs?: number
  bundleDir?: string | null
  onRequestRestart?: () => void
}

function maskKey(key: string): string {
  if (key.length <= 12) return '••••••••'
  return `${key.slice(0, 8)}••••••••${key.slice(-4)}`
}

function networkFingerprint(): string {
  const interfaces = os.networkInterfaces()
  const entries: string[] = []
  for (const [name, list] of Object.entries(interfaces)) {
    if (!list) continue
    for (const info of list) {
      if (info.internal) continue
      entries.push(`${name}:${info.family}:${info.address}`)
    }
  }
  return entries.sort().join('|')
}

async function closeHttpServer(
  server: ReturnType<typeof serve> | null,
): Promise<void> {
  if (!server) return
  await new Promise<void>((resolve, reject) => {
    server.close((error?: Error) => (error ? reject(error) : resolve()))
    const withCloseAll = server as { closeAllConnections?: () => void }
    withCloseAll.closeAllConnections?.()
  })
}

async function listenGateway(
  gateway: ReturnType<typeof createGateway>,
  preferredPort: number,
): Promise<{ server: ReturnType<typeof serve>; port: number }> {
  const bind = (port: number) =>
    new Promise<{ server: ReturnType<typeof serve>; port: number }>(
      (resolve, reject) => {
        const server = serve(
          { fetch: gateway.fetch, hostname: '127.0.0.1', port },
          (address) => resolve({ server, port: address.port }),
        )
        if ('requestTimeout' in server) server.requestTimeout = 0
        server.once('error', reject)
      },
    )
  try {
    return await bind(preferredPort)
  } catch {
    return await bind(0)
  }
}

export class HostRuntime {
  readonly state: HostStateStore
  readonly sources: SourceService
  readonly tunnel: TunnelProcess
  readonly diagnostics: DiagnosticsLog
  private readonly startup: StartupManager
  private readonly watchdog: TunnelWatchdog
  private readonly listeners = new Set<() => void>()
  private readonly networkPollMs: number
  private readonly updateFetcher: UpdateFetch
  private readonly bundleDir: string | null
  private readonly onRequestRestart?: () => void

  private usage: UsageLedger | null = null
  private gatewayServer: ReturnType<typeof serve> | null = null
  private gatewayPort: number | null = null
  private tunnelUrl: string | null = null
  private sharingBusy = false
  private sharingOp: Promise<void> | null = null
  private sharingWantedInSession = false

  private copilotController: AbortController | null = null
  private copilotLogin: CopilotLogin | null = null
  private copilotError: string | null = null
  private copilotRefreshing = false
  private copilotQuota: CopilotQuota | null = null
  private copilotQuotaError: string | null = null

  private startupStatus: StartupStatus = {
    supported: false,
    enabled: false,
    command: null,
    reason: null,
  }
  private updateState: HostUpdateState
  private networkTimer: ReturnType<typeof setInterval> | null = null
  private lastNetwork = ''
  private disposed = false

  constructor(options: HostRuntimeOptions) {
    this.state = HostStateStore.open(options.dataDir)
    this.diagnostics = createDiagnosticsLog(
      options.dataDir,
      undefined,
      undefined,
      'modelbridge-host.log',
    )
    this.sources = new SourceService(
      this.state.get().sources,
      this.state.credentials,
      (next: Source[]) => this.state.setSources(next),
      options.fetcher,
    )
    this.tunnel = options.tunnel ?? new TunnelProcess()
    this.startup =
      options.startup
      ?? createWindowsStartupManager({
        customDataDir: options.customDataDir,
      })
    this.networkPollMs = options.networkPollMs ?? 15_000
    this.updateFetcher =
      options.updateFetcher ?? ((url, init) => fetch(url, init))
    this.bundleDir =
      options.bundleDir !== undefined ?
        options.bundleDir
      : resolveUpdatableBundleDir()
    this.onRequestRestart = options.onRequestRestart
    this.updateState = {
      phase: 'idle',
      current: hostVersion,
      latest: null,
      progress: null,
      error: null,
      checkedAt: null,
      canAutoUpdate: this.bundleDir !== null,
      bundleDir: this.bundleDir,
    }

    this.watchdog = new TunnelWatchdog({
      settings: () =>
        this.state.get().tunnelHealth ?? defaultTunnelHealthSettings,
      active: () => this.sharingWantedInSession && !this.disposed,
      hostConnections: async () => {
        const tunnels = new DevTunnels(this.state.get().tunnelId, (args) =>
          this.tunnel.command(args),
        )
        return tunnels.hostConnections()
      },
      reconnect: () => this.reconnectTunnel(),
      log: (event, detail) => this.log(event, detail),
    })

    this.tunnel.onUnexpectedStop = () => {
      this.log('tunnel stopped unexpectedly', this.tunnel.error ?? undefined)
      this.tunnelUrl = null
      if (!this.tunnel.replaced && this.sharingWantedInSession) {
        this.watchdog.notify('tunnel exited unexpectedly', {
          delayMs: 5_000,
          confirmed: true,
        })
      }
      this.emit()
    }
    this.tunnel.onHostWarning = (line) => {
      this.log('tunnel host warning', line)
      this.watchdog.notify('tunnel warning')
    }
  }

  log(event: string, detail?: string): void {
    void this.diagnostics.write(event, detail)
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // Never allow a UI/tray observer error to interrupt runtime operations.
      }
    }
  }

  async init(): Promise<void> {
    this.usage = await UsageLedger.open(
      path.join(this.state.directory, 'usage'),
    )
    this.log('host initialized', this.state.directory)

    // Keep every saved Copilot source shared, honoring my model selection.
    this.ensureCopilotShared()

    this.startupStatus = await this.startup.status().catch(
      (): StartupStatus => ({
        supported: false,
        enabled: false,
        command: null,
        reason: 'Could not read Windows startup settings.',
      }),
    )

    const copilot = this.copilotSource()
    if (copilot) {
      void this.refreshQuota(false)
    }

    try {
      await this.tunnel.prepare()
      await this.tunnel.refreshUser()
    } catch (error) {
      this.log('devtunnel startup check failed', describeError(error))
    }

    this.emit()

    const saved = this.state.get()
    if (
      saved.autoResumeSharing
      && saved.sharingWanted
      && this.copilotSource()
    ) {
      this.log('auto-resuming sharing on startup')
      void this.startSharing().catch((error: unknown) => {
        this.log('auto-resume sharing failed', describeError(error))
        if (saved.tunnelHealth.autoReconnect) {
          this.sharingWantedInSession = true
          this.watchdog.configure()
          this.watchdog.notify('startup auto-resume failed', {
            delayMs: 15_000,
            confirmed: true,
          })
        }
        this.emit()
      })
    }
  }

  copilotSource(): Source | null {
    return (
      this.sources.list().find((source) => source.kind === 'copilot') ?? null
    )
  }

  private ensureCopilotShared(): void {
    for (const source of this.sources.list()) {
      if (source.kind !== 'copilot' || source.shared) continue
      const known = source.sharedModelIds?.filter((id) =>
        source.models.some((model) => model.id === id),
      )
      this.sources.setShared(source.id, true, known ?? null)
    }
  }

  /** `null` shares every model, including newly discovered ones. */
  setSharedModels(modelIds: string[] | null): void {
    const source = this.copilotSource()
    if (!source)
      throw new Error('Sign in with GitHub Copilot before choosing models.')
    this.sources.setShared(source.id, true, modelIds)
    this.log(
      'shared models updated',
      modelIds === null ? 'all models' : `${modelIds.length} selected`,
    )
    this.emit()
  }

  async beginCopilotSignIn(): Promise<CopilotLogin> {
    if (this.copilotController)
      throw new Error('Copilot sign-in is already in progress.')
    this.copilotError = null
    const controller = new AbortController()
    this.copilotController = controller
    try {
      const flow = await this.sources.copilot.beginLogin(controller.signal)
      this.copilotLogin = flow.login
      this.emit()
      void flow
        .complete()
        .then(async (githubToken) => {
          await this.sources.addCopilot(
            githubToken,
            'GitHub Copilot',
            true,
            controller.signal,
          )
          this.ensureCopilotShared()
          this.copilotLogin = null
          this.copilotError = null
          this.log('copilot signed in')
          await this.refreshQuota(true)
          this.emit()
        })
        .catch((error: unknown) => {
          if (!controller.signal.aborted) {
            this.copilotError =
              error instanceof Error ?
                error.message
              : 'GitHub Copilot sign-in did not complete.'
            this.log('copilot sign-in failed', describeError(error))
          }
        })
        .finally(() => {
          if (this.copilotController === controller) {
            this.copilotController = null
            this.copilotLogin = null
            this.emit()
          }
        })
      return flow.login
    } catch (error) {
      this.copilotController = null
      this.copilotLogin = null
      this.copilotError =
        error instanceof Error ?
          error.message
        : 'Could not start GitHub Copilot sign-in.'
      this.emit()
      throw error
    }
  }

  cancelCopilotSignIn(): void {
    if (!this.copilotController) return
    this.copilotController.abort(new Error('Copilot sign-in cancelled.'))
    this.copilotController = null
    this.copilotLogin = null
    this.copilotError = null
    this.emit()
  }

  async signOutCopilot(): Promise<void> {
    this.cancelCopilotSignIn()
    if (
      this.tunnel.running
      || this.gatewayServer
      || this.sharingWantedInSession
    )
      await this.stopSharing()
    for (const source of this.sources.list()) {
      if (source.kind === 'copilot') await this.sources.remove(source.id)
    }
    this.copilotQuota = null
    this.copilotQuotaError = null
    this.copilotError = null
    this.log('copilot signed out')
    this.emit()
  }

  async refreshModels(): Promise<void> {
    const source = this.copilotSource()
    if (!source)
      throw new Error('Sign in with GitHub Copilot before refreshing models.')
    this.copilotRefreshing = true
    this.copilotError = null
    this.emit()
    try {
      await this.sources.refresh(source.id)
      this.ensureCopilotShared()
      await this.refreshQuota(true)
      this.log(
        'copilot models refreshed',
        `${this.copilotSource()?.models.length ?? 0} models`,
      )
    } catch (error) {
      this.copilotError =
        error instanceof Error ? error.message : 'Could not refresh models.'
      this.log('copilot model refresh failed', describeError(error))
      throw error
    } finally {
      this.copilotRefreshing = false
      this.emit()
    }
  }

  async refreshQuota(force = false): Promise<CopilotQuota | null> {
    const source = this.copilotSource()
    if (!source) return null
    try {
      this.copilotQuota = await this.sources.copilot.quota(source.id, force)
      this.copilotQuotaError = null
    } catch (error) {
      this.copilotQuotaError =
        error instanceof Error ? error.message : 'Could not read Copilot quota.'
    }
    this.emit()
    return this.copilotQuota
  }

  async beginTunnelSignIn(
    provider: TunnelLoginProvider = 'github',
  ): Promise<void> {
    await this.tunnel.prepare()
    this.tunnel.beginLogin(provider)
    this.emit()
    // Poll briefly so login device code appears promptly to listeners.
    const started = Date.now()
    while (
      this.tunnel.signingIn
      && !this.tunnel.login
      && Date.now() - started < 5000
    ) {
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    this.emit()
  }

  cancelTunnelSignIn(): void {
    this.tunnel.cancelLogin()
    this.emit()
  }

  async refreshTunnelUser(): Promise<TunnelUser | null> {
    await this.tunnel.prepare()
    try {
      const user = await this.tunnel.refreshUser()
      this.emit()
      return user
    } catch (error) {
      this.emit()
      throw error
    }
  }

  async startSharing(): Promise<void> {
    if (this.sharingOp) return this.sharingOp
    this.sharingOp = this.doStartSharing().finally(() => {
      this.sharingOp = null
      this.sharingBusy = false
      this.emit()
    })
    return this.sharingOp
  }

  private async doStartSharing(): Promise<void> {
    if (this.tunnel.running && this.gatewayServer && this.tunnelUrl) return
    const copilot = this.copilotSource()
    if (!copilot)
      throw new Error('Sign in with GitHub Copilot before starting sharing.')

    this.sharingBusy = true
    this.emit()

    await this.tunnel.prepare()
    const user = this.tunnel.user ?? (await this.tunnel.refreshUser())
    if (!user)
      throw new Error(
        'Sign in to Microsoft Dev Tunnels before starting sharing.',
      )

    if (!this.gatewayServer) {
      const gateway = createGateway(
        this.sources,
        () => this.state.apiKey(),
        true,
        this.usage ?? undefined,
      )
      const listening = await listenGateway(gateway, this.state.get().port)
      this.gatewayServer = listening.server
      this.gatewayPort = listening.port
      this.log('gateway listening', `127.0.0.1:${listening.port}`)
    }

    const tunnelId = this.state.get().tunnelId
    const port = this.gatewayPort
    if (port === null) throw new Error('Gateway failed to bind a local port.')

    try {
      const tunnels = new DevTunnels(tunnelId, (args) =>
        this.tunnel.command(args),
      )
      await tunnels.provision(port)
      this.tunnelUrl = await this.tunnel.start(tunnelId, port)
      this.sharingWantedInSession = true
      this.state.setSharingWanted(true)
      this.watchdog.reset()
      this.startNetworkMonitor()
      this.log('sharing started', `${this.tunnelUrl} -> 127.0.0.1:${port}`)
    } catch (error) {
      await closeHttpServer(this.gatewayServer)
      this.gatewayServer = null
      this.gatewayPort = null
      this.tunnelUrl = null
      throw error
    }
  }

  async stopSharing(): Promise<void> {
    if (this.sharingOp) {
      await this.sharingOp.catch(() => undefined)
    }
    this.sharingBusy = true
    this.sharingWantedInSession = false
    this.state.setSharingWanted(false)
    this.stopNetworkMonitor()
    this.watchdog.reset()
    this.emit()
    try {
      await this.tunnel.stop()
      await closeHttpServer(this.gatewayServer)
      this.gatewayServer = null
      this.gatewayPort = null
      this.tunnelUrl = null
      this.log('sharing stopped')
    } finally {
      this.sharingBusy = false
      this.emit()
    }
  }

  private async reconnectTunnel(): Promise<void> {
    if (!this.sharingWantedInSession || this.disposed) return
    await this.tunnel.stop()
    if (!this.gatewayServer) {
      const gateway = createGateway(
        this.sources,
        () => this.state.apiKey(),
        true,
        this.usage ?? undefined,
      )
      const listening = await listenGateway(gateway, this.state.get().port)
      this.gatewayServer = listening.server
      this.gatewayPort = listening.port
    }
    const port = this.gatewayPort
    if (port === null) throw new Error('Gateway port is unavailable.')
    const tunnelId = this.state.get().tunnelId
    const tunnels = new DevTunnels(tunnelId, (args) =>
      this.tunnel.command(args),
    )
    await tunnels.provision(port)
    this.tunnelUrl = await this.tunnel.start(tunnelId, port)
    this.emit()
  }

  async checkTunnelNow(): Promise<TunnelHealth> {
    const health = await this.watchdog.checkNow()
    this.emit()
    return health
  }

  notifySystemResume(): void {
    this.log('system resumed from sleep')
    if (this.sharingWantedInSession) {
      this.watchdog.notify('resumed from sleep', { delayMs: 8_000 })
      this.emit()
      return
    }
    const saved = this.state.get()
    if (
      saved.autoResumeSharing
      && saved.sharingWanted
      && this.copilotSource()
    ) {
      void this.startSharing().catch((error: unknown) => {
        this.log('wake resume failed', describeError(error))
        this.emit()
      })
    }
  }

  rotateApiKey(): string {
    const next = this.state.rotateApiKey()
    this.log('remote API key rotated')
    this.emit()
    return next
  }

  async updateSettings(patch: {
    autoResumeSharing?: boolean
    autoReconnect?: boolean
    checkMinutes?: TunnelHealthSettings['checkMinutes']
    startWithWindows?: boolean
  }): Promise<void> {
    if (patch.autoResumeSharing !== undefined) {
      this.state.setAutoResumeSharing(patch.autoResumeSharing)
    }
    if (patch.autoReconnect !== undefined || patch.checkMinutes !== undefined) {
      const current = this.state.get().tunnelHealth
      const nextHealth: TunnelHealthSettings = {
        autoReconnect: patch.autoReconnect ?? current.autoReconnect,
        checkMinutes: patch.checkMinutes ?? current.checkMinutes,
      }
      this.state.setTunnelHealth(nextHealth)
      this.watchdog.configure()
    }
    if (patch.startWithWindows !== undefined) {
      this.startupStatus = await this.startup.setEnabled(patch.startWithWindows)
    }
    this.emit()
  }

  updatePremiumLimits(patch: {
    defaultMonthly?: number | null
    unit?: 'credits' | 'premium-requests'
  }): void {
    const current = this.state.get().premiumLimits
    this.state.setPremiumLimits({
      ...current,
      ...(patch.defaultMonthly !== undefined && {
        defaultMonthly: patch.defaultMonthly,
      }),
      ...(patch.unit !== undefined && { unit: patch.unit }),
    })
    this.emit()
  }

  async clearUsage(): Promise<void> {
    await this.usage?.clear()
    this.emit()
  }

  async checkForUpdates(): Promise<HostUpdateState> {
    if (
      this.updateState.phase === 'checking'
      || this.updateState.phase === 'downloading'
      || this.updateState.phase === 'installing'
    ) {
      return this.updateState
    }
    this.updateState = {
      ...this.updateState,
      phase: 'checking',
      progress: null,
      error: null,
    }
    this.emit()
    try {
      const latest = await findHostUpdate(this.updateFetcher, hostVersion)
      this.updateState = {
        ...this.updateState,
        phase: latest ? 'available' : 'current',
        latest,
        progress: null,
        error: null,
        checkedAt: new Date().toISOString(),
      }
      this.log(
        'update check completed',
        latest ? `available ${latest.version}` : `up to date (${hostVersion})`,
      )
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Update check failed.'
      this.updateState = {
        ...this.updateState,
        phase: 'error',
        progress: null,
        error: message,
        checkedAt: new Date().toISOString(),
      }
      this.log('update check failed', message)
    }
    this.emit()
    return this.updateState
  }

  async installUpdate(): Promise<HostUpdateState> {
    const latest = this.updateState.latest
    if (!latest || this.updateState.phase !== 'available') {
      throw new Error('Check for updates before installing.')
    }
    if (!this.bundleDir) {
      throw new Error(
        'Automatic bundle updates are only available when running the standalone bundle. Open the release page to download the update.',
      )
    }
    this.updateState = {
      ...this.updateState,
      phase: 'downloading',
      progress: 0,
      error: null,
    }
    this.emit()
    try {
      let lastReported = 0
      const zip = await downloadAndVerifyBundleZip(
        this.updateFetcher,
        latest,
        (fraction) => {
          if (fraction - lastReported >= 0.05 || fraction >= 1) {
            lastReported = fraction
            this.updateState = { ...this.updateState, progress: fraction }
            this.emit()
          }
        },
      )
      this.updateState = {
        ...this.updateState,
        phase: 'installing',
        progress: 1,
      }
      this.emit()
      const written = applyBundleZip(zip, this.bundleDir)
      this.log(
        'host bundle updated',
        `v${latest.version} (${written.join(', ')})`,
      )
      setTimeout(() => this.onRequestRestart?.(), 150)
      return this.updateState
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Update install failed.'
      this.updateState = {
        ...this.updateState,
        phase: 'error',
        progress: null,
        error: message,
      }
      this.log('host bundle update failed', message)
      this.emit()
      throw error
    }
  }

  snapshot(): HostSnapshot {
    const saved = this.state.get()
    const copilot = this.copilotSource()
    const key = this.state.apiKey()
    const health = this.watchdog.health()
    const emptyTotals: UsageTotals = {
      requests: 0,
      prompts: 0,
      followUps: 0,
      failed: 0,
      cancelled: 0,
      webSearches: 0,
      unreported: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      premiumRequests: 0,
      costedRequests: 0,
      costUsd: null,
      averageDurationMs: null,
    }
    const today = this.usage?.summary('today').totals ?? emptyTotals
    const thirtyDays = this.usage?.summary('30d').totals ?? emptyTotals
    const month =
      this.usage ?
        premiumLimitStatus(this.usage.month(), saved.premiumLimits)
      : []

    const prefix = copilot ? `${copilot.id}/` : ''
    const models: HostModelInfo[] =
      copilot ?
        this.sources
          .models()
          .filter(
            (model) =>
              model.sourceId === copilot.id && model.id.startsWith(prefix),
          )
          .map((model) => {
            const modelId = model.id.slice(prefix.length)
            return {
              id: model.id,
              modelId,
              name: model.name,
              protocol: model.protocol,
              protocols: model.protocols,
              shared:
                copilot.sharedModelIds === undefined
                || copilot.sharedModelIds.includes(modelId),
              ...(model.premiumMultiplier !== undefined && {
                premiumMultiplier: model.premiumMultiplier,
              }),
            }
          })
      : []

    let stateSummary: HostStateSummary = 'setup'
    if (this.tunnel.running && this.tunnelUrl) stateSummary = 'sharing'
    else if (
      this.sharingBusy
      || health.phase === 'reconnecting'
      || health.phase === 'confirming'
      || health.phase === 'waiting'
    )
      stateSummary = 'reconnecting'
    else if (this.tunnel.error || this.copilotError) stateSummary = 'error'
    else if (copilot && this.tunnel.user) stateSummary = 'ready'

    return {
      version: hostVersion,
      dataDir: this.state.directory,
      logFile: this.diagnostics.file,
      stateSummary,
      copilot: {
        signedIn: copilot !== null,
        account: copilot?.account ?? this.copilotQuota?.login ?? null,
        modelCount: models.filter((model) => model.shared).length,
        sharesAllModels: copilot?.sharedModelIds === undefined,
        models,
        signingIn: this.copilotController !== null,
        login: this.copilotLogin,
        error: this.copilotError,
        refreshing: this.copilotRefreshing,
        quota: this.copilotQuota,
        quotaError: this.copilotQuotaError,
      },
      tunnel: {
        running: this.tunnel.running,
        starting: this.sharingBusy,
        url: this.tunnelUrl,
        tunnelId: saved.tunnelId,
        port: this.gatewayPort,
        user: this.tunnel.user,
        checkingUser: this.tunnel.checkingUser,
        signingIn: this.tunnel.signingIn,
        login: this.tunnel.login,
        error: this.tunnel.error,
        accountError: this.tunnel.accountError,
        health,
      },
      apiKey: {
        masked: maskKey(key),
        value: key,
      },
      settings: {
        autoResumeSharing: saved.autoResumeSharing,
        autoReconnect: saved.tunnelHealth.autoReconnect,
        checkMinutes: saved.tunnelHealth.checkMinutes,
        startup: this.startupStatus,
      },
      usage: {
        today,
        thirtyDays,
        month,
        limits: saved.premiumLimits,
        lastError: this.usage?.lastError ?? null,
      },
      updates: this.updateState,
    }
  }

  private startNetworkMonitor(): void {
    this.stopNetworkMonitor()
    this.lastNetwork = networkFingerprint()
    this.networkTimer = setInterval(() => {
      const next = networkFingerprint()
      if (next !== this.lastNetwork) {
        this.lastNetwork = next
        this.watchdog.notify('network changed')
      }
    }, this.networkPollMs)
    this.networkTimer.unref()
  }

  private stopNetworkMonitor(): void {
    if (this.networkTimer) clearInterval(this.networkTimer)
    this.networkTimer = null
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.stopNetworkMonitor()
    this.watchdog.dispose()
    this.cancelCopilotSignIn()
    await this.tunnel.dispose().catch(() => undefined)
    await closeHttpServer(this.gatewayServer).catch(() => undefined)
    this.gatewayServer = null
    this.gatewayPort = null
    this.tunnelUrl = null
    await this.usage?.flush().catch(() => undefined)
  }
}
