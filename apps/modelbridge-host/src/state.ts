import { randomBytes } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import {
  defaultTunnelHealthSettings,
  sourceSchema,
  tunnelHealthSettingsSchema,
  type Source,
  type TunnelHealthSettings,
} from '@modelbridge/runtime/contracts'
import {
  atomicWrite,
  CredentialStore,
  readOptional,
} from '@modelbridge/runtime/credentials'
import {
  noPremiumLimits,
  premiumLimitsSchema,
  type PremiumLimits,
} from '@modelbridge/runtime/limits'

export const defaultHostPort = 4323
export const remoteAccessKeyId = 'remote-access'

const hostStateSchema = z
  .object({
    version: z.literal(1),
    tunnelId: z.string().regex(/^modelbridge-[a-f0-9]{32}$/u),
    port: z.number().int().min(1024).max(65535).default(defaultHostPort),
    sources: z.array(sourceSchema).default([]),
    autoResumeSharing: z.boolean().default(true),
    sharingWanted: z.boolean().default(false),
    tunnelHealth: tunnelHealthSettingsSchema.default(
      defaultTunnelHealthSettings,
    ),
    premiumLimits: premiumLimitsSchema.default(noPremiumLimits),
  })
  .strict()

export type HostState = z.infer<typeof hostStateSchema>

export function defaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.MODELBRIDGE_HOST_DATA_DIR?.trim())
    return path.resolve(env.MODELBRIDGE_HOST_DATA_DIR.trim())
  if (process.platform === 'win32') {
    const appData = env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming')
    return path.join(appData, 'ModelBridgeHost')
  }
  return path.join(os.homedir(), '.config', 'modelbridge-host')
}

export function generateApiKey(): string {
  return `mbh_${randomBytes(24).toString('hex')}`
}

export function generateTunnelId(): string {
  return `modelbridge-${randomBytes(16).toString('hex')}`
}

export class HostStateStore {
  private readonly file: string
  readonly credentials: CredentialStore
  private data: HostState

  private constructor(
    readonly directory: string,
    credentials: CredentialStore,
    data: HostState,
  ) {
    this.file = path.join(directory, 'host-state.json')
    this.credentials = credentials
    this.data = data
  }

  static open(directory: string): HostStateStore {
    const stateFile = path.join(directory, 'host-state.json')
    const credentials = CredentialStore.open(
      path.join(directory, 'credentials.json'),
    )
    const raw = readOptional(stateFile)
    const data: HostState =
      raw === null ?
        {
          version: 1,
          tunnelId: generateTunnelId(),
          port: defaultHostPort,
          sources: [],
          autoResumeSharing: true,
          sharingWanted: false,
          tunnelHealth: { ...defaultTunnelHealthSettings },
          premiumLimits: structuredClone(noPremiumLimits),
        }
      : hostStateSchema.parse(JSON.parse(raw))

    // I persist the initial state and API key immediately so the tunnel identity
    // and client key remain stable across restarts.
    const store = new HostStateStore(directory, credentials, data)
    if (raw === null) store.save()
    store.ensureApiKey()
    return store
  }

  get(): HostState {
    return structuredClone(this.data)
  }

  ensureApiKey(): string {
    try {
      return this.credentials.get(remoteAccessKeyId)
    } catch {
      const key = generateApiKey()
      this.credentials.set(remoteAccessKeyId, key)
      return key
    }
  }

  apiKey(): string {
    return this.ensureApiKey()
  }

  rotateApiKey(): string {
    const key = generateApiKey()
    this.credentials.set(remoteAccessKeyId, key)
    return key
  }

  setSources(sources: Source[]): void {
    this.update({ sources: z.array(sourceSchema).parse(sources) })
  }

  setSharingWanted(sharingWanted: boolean): void {
    this.update({ sharingWanted })
  }

  setAutoResumeSharing(autoResumeSharing: boolean): void {
    this.update({ autoResumeSharing })
  }

  setTunnelHealth(tunnelHealth: TunnelHealthSettings): void {
    this.update({
      tunnelHealth: tunnelHealthSettingsSchema.parse(tunnelHealth),
    })
  }

  setPremiumLimits(premiumLimits: PremiumLimits): void {
    this.update({
      premiumLimits: premiumLimitsSchema.parse(premiumLimits),
    })
  }

  private update(patch: Partial<HostState>): void {
    const next = hostStateSchema.parse({ ...this.data, ...patch })
    atomicWrite(this.file, JSON.stringify(next, null, 2))
    this.data = next
  }

  private save(): void {
    atomicWrite(this.file, JSON.stringify(this.data, null, 2))
  }
}
