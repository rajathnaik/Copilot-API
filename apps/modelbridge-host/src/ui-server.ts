import { randomBytes, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import { z } from 'zod'
import type { HostRuntime } from './host-runtime'
import { renderHostPage } from './ui-page'
import { openExternalUrl } from './window-launcher'

const cookieName = 'mbh_session'

function secretEquals(actual: string | null, expected: string): boolean {
  if (!actual) return false
  const left = Buffer.from(actual, 'utf8')
  const right = Buffer.from(expected, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null
  for (const part of header.split(';')) {
    const [rawKey, ...rest] = part.trim().split('=')
    if (rawKey === name) return rest.join('=')
  }
  return null
}

function readBearer(header: string | undefined): string | null {
  if (!header) return null
  const match = /^Bearer\s+(\S+)$/iu.exec(header.trim())
  return match ? match[1] : null
}

function isAllowedExternalUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:') return false
    const host = url.hostname.toLowerCase()
    return (
      host === 'github.com'
      || host === 'microsoft.com'
      || host === 'www.microsoft.com'
      || host === 'login.microsoftonline.com'
      || host === 'learn.microsoft.com'
      || host.endsWith('.devtunnels.ms')
    )
  } catch {
    return false
  }
}

async function readJsonBody(request: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    size += buf.length
    if (size > 64 * 1024) throw new Error('Request body is too large.')
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  return JSON.parse(text) as unknown
}

function sendJson(
  response: http.ServerResponse,
  status: number,
  body: unknown,
): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  response.end(payload)
}

export interface UiServer {
  readonly port: number
  readonly token: string
  readonly launchUrl: string
  close(): Promise<void>
}

export interface UiServerOptions {
  runtime: HostRuntime
  onFocus?: () => void
  onQuit?: () => void
  openUrl?: (url: string) => void
  port?: number
}

const tunnelSignInSchema = z
  .object({
    provider: z.enum(['github', 'microsoft']).optional(),
  })
  .strict()

const settingsSchema = z
  .object({
    autoResumeSharing: z.boolean().optional(),
    autoReconnect: z.boolean().optional(),
    checkMinutes: z
      .union([z.literal(0), z.literal(15), z.literal(30), z.literal(60)])
      .optional(),
    startWithWindows: z.boolean().optional(),
  })
  .strict()

const limitsSchema = z
  .object({
    defaultMonthly: z
      .number()
      .nonnegative()
      .max(1_000_000)
      .nullable()
      .optional(),
    unit: z.enum(['credits', 'premium-requests']).optional(),
  })
  .strict()

const openUrlSchema = z.object({ url: z.string().url() }).strict()

const sharedModelsSchema = z
  .object({ modelIds: z.array(z.string().min(1)).max(500).nullable() })
  .strict()

export async function startUiServer(
  options: UiServerOptions,
): Promise<UiServer> {
  const token = randomBytes(24).toString('hex')
  const openUrl = options.openUrl ?? openExternalUrl
  const html = renderHostPage()
  let boundPort = options.port ?? 0

  const isValidHost = (hostHeader: string | undefined): boolean => {
    if (!hostHeader) return false
    const allowed = new Set([
      `127.0.0.1:${boundPort}`,
      `localhost:${boundPort}`,
    ])
    return allowed.has(hostHeader.toLowerCase())
  }

  const isAuthorized = (request: http.IncomingMessage): boolean =>
    secretEquals(readBearer(request.headers.authorization), token)
    || secretEquals(readCookie(request.headers.cookie, cookieName), token)

  const server = http.createServer((request, response) => {
    void (async () => {
      if (!isValidHost(request.headers.host)) {
        sendJson(response, 403, { ok: false, error: 'Forbidden host.' })
        return
      }

      const method = request.method ?? 'GET'
      const url = new URL(request.url ?? '/', `http://127.0.0.1:${boundPort}`)

      if (method === 'GET' && url.pathname === '/') {
        const queryToken = url.searchParams.get('token')
        if (queryToken !== null) {
          if (!secretEquals(queryToken, token)) {
            response.writeHead(401, { 'Content-Type': 'text/plain' })
            response.end('Unauthorized')
            return
          }
          response.writeHead(302, {
            'Set-Cookie': `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/`,
            Location: '/',
            'Cache-Control': 'no-store',
          })
          response.end()
          return
        }
        if (!isAuthorized(request)) {
          response.writeHead(401, { 'Content-Type': 'text/plain' })
          response.end('Unauthorized')
          return
        }
        response.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy':
            "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:",
        })
        response.end(html)
        return
      }

      if (!isAuthorized(request)) {
        sendJson(response, 401, { ok: false, error: 'Unauthorized.' })
        return
      }

      if (request.headers.origin) {
        const expectedOrigin = `http://127.0.0.1:${boundPort}`
        const localhostOrigin = `http://localhost:${boundPort}`
        if (
          request.headers.origin !== expectedOrigin
          && request.headers.origin !== localhostOrigin
        ) {
          sendJson(response, 403, { ok: false, error: 'Forbidden origin.' })
          return
        }
      }

      try {
        if (method === 'GET' && url.pathname === '/api/ping') {
          sendJson(response, 200, { ok: true, pid: process.pid })
          return
        }
        if (method === 'POST' && url.pathname === '/api/focus') {
          options.onFocus?.()
          sendJson(response, 200, { ok: true })
          return
        }
        if (method === 'GET' && url.pathname === '/api/state') {
          sendJson(response, 200, {
            ok: true,
            state: options.runtime.snapshot(),
          })
          return
        }
        if (method === 'POST' && url.pathname === '/api/copilot/signin') {
          const login = await options.runtime.beginCopilotSignIn()
          sendJson(response, 200, { ok: true, login })
          return
        }
        if (method === 'POST' && url.pathname === '/api/copilot/cancel') {
          options.runtime.cancelCopilotSignIn()
          sendJson(response, 200, { ok: true })
          return
        }
        if (method === 'POST' && url.pathname === '/api/copilot/signout') {
          await options.runtime.signOutCopilot()
          sendJson(response, 200, { ok: true })
          return
        }
        if (method === 'POST' && url.pathname === '/api/copilot/refresh') {
          await options.runtime.refreshModels()
          sendJson(response, 200, { ok: true })
          return
        }
        if (method === 'POST' && url.pathname === '/api/models/shared') {
          const body = sharedModelsSchema.parse(await readJsonBody(request))
          options.runtime.setSharedModels(body.modelIds)
          sendJson(response, 200, { ok: true })
          return
        }
        if (method === 'POST' && url.pathname === '/api/tunnel/signin') {
          const body = tunnelSignInSchema.parse(await readJsonBody(request))
          await options.runtime.beginTunnelSignIn(body.provider ?? 'github')
          sendJson(response, 200, { ok: true })
          return
        }
        if (method === 'POST' && url.pathname === '/api/tunnel/cancel') {
          options.runtime.cancelTunnelSignIn()
          sendJson(response, 200, { ok: true })
          return
        }
        if (method === 'POST' && url.pathname === '/api/tunnel/refresh-user') {
          const user = await options.runtime.refreshTunnelUser()
          sendJson(response, 200, { ok: true, user })
          return
        }
        if (method === 'POST' && url.pathname === '/api/sharing/start') {
          await options.runtime.startSharing()
          sendJson(response, 200, { ok: true })
          return
        }
        if (method === 'POST' && url.pathname === '/api/sharing/stop') {
          await options.runtime.stopSharing()
          sendJson(response, 200, { ok: true })
          return
        }
        if (method === 'POST' && url.pathname === '/api/tunnel/check') {
          const health = await options.runtime.checkTunnelNow()
          sendJson(response, 200, { ok: true, health })
          return
        }
        if (method === 'POST' && url.pathname === '/api/key/rotate') {
          const key = options.runtime.rotateApiKey()
          sendJson(response, 200, { ok: true, key })
          return
        }
        if (method === 'POST' && url.pathname === '/api/settings') {
          const body = settingsSchema.parse(await readJsonBody(request))
          await options.runtime.updateSettings(body)
          sendJson(response, 200, { ok: true })
          return
        }
        if (method === 'POST' && url.pathname === '/api/limits') {
          const body = limitsSchema.parse(await readJsonBody(request))
          options.runtime.updatePremiumLimits(body)
          sendJson(response, 200, { ok: true })
          return
        }
        if (method === 'POST' && url.pathname === '/api/usage/clear') {
          await options.runtime.clearUsage()
          sendJson(response, 200, { ok: true })
          return
        }
        if (method === 'POST' && url.pathname === '/api/updates/check') {
          const updates = await options.runtime.checkForUpdates()
          sendJson(response, 200, { ok: true, updates })
          return
        }
        if (method === 'POST' && url.pathname === '/api/updates/install') {
          const updates = await options.runtime.installUpdate()
          sendJson(response, 200, { ok: true, updates })
          return
        }
        if (method === 'POST' && url.pathname === '/api/open-url') {
          const body = openUrlSchema.parse(await readJsonBody(request))
          if (!isAllowedExternalUrl(body.url)) {
            sendJson(response, 400, {
              ok: false,
              error: 'URL host is not allowed.',
            })
            return
          }
          openUrl(body.url)
          sendJson(response, 200, { ok: true })
          return
        }
        if (method === 'POST' && url.pathname === '/api/quit') {
          sendJson(response, 200, { ok: true })
          setTimeout(() => options.onQuit?.(), 50)
          return
        }
        sendJson(response, 404, { ok: false, error: 'Not found.' })
      } catch (error) {
        sendJson(response, 400, {
          ok: false,
          error: error instanceof Error ? error.message : 'Operation failed.',
        })
      }
    })()
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, '127.0.0.1', () => resolve())
  })

  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind local UI server.')
  }
  boundPort = address.port

  return {
    port: boundPort,
    token,
    launchUrl: `http://127.0.0.1:${boundPort}/?token=${token}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error?: Error) => (error ? reject(error) : resolve()))
        const withCloseAll = server as { closeAllConnections?: () => void }
        withCloseAll.closeAllConnections?.()
      }),
  }
}
