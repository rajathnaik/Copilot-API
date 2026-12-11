import { serve } from '@hono/node-server'

export type GatewayServer = ReturnType<typeof serve>

export interface Listening {
  server: GatewayServer
  port: number
  // True when the preferred port was taken and the OS picked another one.
  fellBack: boolean
}

export interface ListenOptions {
  hostname?: string
  // Only ports that clients never store (sharing ports) may move.
  fallback?: boolean
}

// Hyper-V and WinNAT reserve port ranges on Windows, which surfaces as EACCES.
const portUnavailable = new Set(['EADDRINUSE', 'EACCES'])

function bind(
  fetch: (request: Request) => Response | Promise<Response>,
  port: number,
  hostname: string,
): Promise<{ server: GatewayServer; port: number }> {
  return new Promise((resolve, reject) => {
    const server = serve({ fetch, hostname, port }, (address) =>
      resolve({ server, port: address.port }),
    )
    if ('requestTimeout' in server) server.requestTimeout = 0
    server.once('error', reject)
  })
}

/**
 * I bind the gateway to its preferred loopback port. With `fallback`, a busy
 * or reserved port moves to one the OS picks instead of failing; other errors
 * still throw.
 */
export async function listenGateway(
  fetch: (request: Request) => Response | Promise<Response>,
  preferredPort: number,
  options: ListenOptions = {},
): Promise<Listening> {
  const hostname = options.hostname ?? '127.0.0.1'
  try {
    return { ...(await bind(fetch, preferredPort, hostname)), fellBack: false }
  } catch (error) {
    const code = (error as { code?: unknown }).code
    if (
      !options.fallback
      || preferredPort === 0
      || typeof code !== 'string'
      || !portUnavailable.has(code)
    )
      throw error
    return { ...(await bind(fetch, 0, hostname)), fellBack: true }
  }
}
