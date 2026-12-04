import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { atomicWrite, readOptional } from '@modelbridge/runtime/credentials'

const instanceSchema = z.object({
  pid: z.number().int().positive(),
  port: z.number().int().min(1).max(65535),
  token: z.string().min(16),
  startedAt: z.string().min(1),
})

export type InstanceRecord = z.infer<typeof instanceSchema>

export function instanceFilePath(dataDir: string): string {
  return path.join(dataDir, 'instance.json')
}

export function readInstanceRecord(dataDir: string): InstanceRecord | null {
  const raw = readOptional(instanceFilePath(dataDir))
  if (!raw) return null
  try {
    return instanceSchema.parse(JSON.parse(raw))
  } catch {
    return null
  }
}

export function writeInstanceRecord(
  dataDir: string,
  record: InstanceRecord,
): void {
  atomicWrite(instanceFilePath(dataDir), JSON.stringify(record))
}

export function removeInstanceRecord(
  dataDir: string,
  expectedToken: string,
): void {
  const current = readInstanceRecord(dataDir)
  if (!current || current.token !== expectedToken) return
  try {
    fs.unlinkSync(instanceFilePath(dataDir))
  } catch {
    // Ignore if already removed during shutdown.
  }
}

/**
 * Checks whether another ModelBridge Host instance is already serving this
 * profile directory. When it is alive, optionally asks it to open its UI.
 */
export async function handOffToRunningInstance(
  dataDir: string,
  options: { focus: boolean; fetcher?: typeof fetch },
): Promise<boolean> {
  const record = readInstanceRecord(dataDir)
  if (!record) return false
  const fetcher = options.fetcher ?? fetch
  const baseUrl = `http://127.0.0.1:${record.port}`
  try {
    const ping = await fetcher(`${baseUrl}/api/ping`, {
      headers: { Authorization: `Bearer ${record.token}` },
      signal: AbortSignal.timeout(1500),
    })
    if (!ping.ok) return false
    if (options.focus) {
      await fetcher(`${baseUrl}/api/focus`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${record.token}` },
        signal: AbortSignal.timeout(3000),
      }).catch(() => undefined)
    }
    return true
  } catch {
    return false
  }
}
