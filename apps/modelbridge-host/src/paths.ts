import os from 'node:os'
import path from 'node:path'

export const hostVersion = '0.1.14'

export function defaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.MODELBRIDGE_HOST_DATA_DIR?.trim())
    return path.resolve(env.MODELBRIDGE_HOST_DATA_DIR.trim())
  if (process.platform === 'win32') {
    const appData = env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming')
    return path.join(appData, 'ModelBridgeHost')
  }
  return path.join(os.homedir(), '.config', 'modelbridge-host')
}
