import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const startupShortcutName = 'ModelBridgeHost.lnk'

export interface StartupStatus {
  supported: boolean
  enabled: boolean
  command: string | null
  reason: string | null
}

export interface StartupManager {
  status(): Promise<StartupStatus>
  setEnabled(enabled: boolean): Promise<StartupStatus>
}

export interface ShortcutSpec {
  targetPath: string
  arguments: string
  workingDirectory?: string
  description?: string
  showCommand?: number
}

export const launcherScriptEnvVar = 'MODELBRIDGE_HOST_LAUNCHER_SCRIPT'

// Windows Shell Link ([MS-SHLLINK]) constants.
const shellLinkHeaderSize = 0x4c
const linkClsid = Buffer.from([
  0x01, 0x14, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0xc0, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x46,
])
const flagHasLinkTargetIdList = 0x00000001
const flagHasLinkInfo = 0x00000002
const flagHasName = 0x00000004
const flagHasWorkingDir = 0x00000010
const flagHasArguments = 0x00000020
const flagIsUnicode = 0x00000080
const swShowMinNoActive = 7

// My Computer CLSID ItemID: {20D04FE0-3AEA-1069-A2D8-08002B30309D}
const myComputerItemId = Buffer.from([
  0x14, 0x00, 0x1f, 0x50, 0xe0, 0x4f, 0xd0, 0x20, 0xea, 0x3a, 0x69, 0x10, 0xa2,
  0xd8, 0x08, 0x00, 0x2b, 0x30, 0x30, 0x9d,
])

function buildDriveItemId(driveRoot: string): Buffer {
  const buf = Buffer.alloc(25)
  buf.writeUInt16LE(25, 0)
  buf[2] = 0x2f
  Buffer.from(driveRoot, 'ascii').copy(buf, 3)
  return buf
}

function buildFileSystemItemId(name: string, isDirectory: boolean): Buffer {
  // Primary name (NUL-terminated ANSI, padded to even length).
  const ansiRaw = Buffer.from(name, 'latin1')
  const ansiLen = ansiRaw.length + 1
  const ansiPaddedLen = ansiLen + (ansiLen % 2)
  const primaryOffset = 14
  const extOffset = primaryOffset + ansiPaddedLen

  // Minimal 0xBEEF0004 v3 extension block carrying the full UTF-16LE long name.
  // Layout: uint16 size, uint16 version (0x0003), uint32 sig (0xBEEF0004),
  // uint32 ctime, uint32 atime, uint16 unknown (0x0014), utf16le name + NUL,
  // uint16 offsetToPrimary (extOffset).
  const unicodeName = Buffer.concat([
    Buffer.from(name, 'utf16le'),
    Buffer.from([0x00, 0x00]),
  ])
  const extSize = 2 + 2 + 4 + 4 + 4 + 2 + unicodeName.length + 2
  const ext = Buffer.alloc(extSize)
  ext.writeUInt16LE(extSize, 0)
  ext.writeUInt16LE(0x0003, 2)
  ext.writeUInt32LE(0xbeef0004, 4)
  ext.writeUInt16LE(0x0014, 16)
  unicodeName.copy(ext, 18)
  ext.writeUInt16LE(extOffset, extSize - 2)

  const totalSize = extOffset + extSize
  const item = Buffer.alloc(totalSize)
  item.writeUInt16LE(totalSize, 0)
  item[2] = isDirectory ? 0x31 : 0x32
  item.writeUInt16LE(isDirectory ? 0x0010 : 0x0020, 12)
  ansiRaw.copy(item, primaryOffset)
  ext.copy(item, extOffset)
  return item
}

function buildLinkTargetIdList(targetPath: string): Buffer | null {
  const normalized = targetPath.replace(/\//gu, '\\')
  const driveMatch = /^([A-Za-z]:\\)(.*)$/u.exec(normalized)
  if (!driveMatch) return null
  const driveRoot = driveMatch[1].toUpperCase()
  const segments = driveMatch[2].split('\\').filter(Boolean)
  if (segments.length === 0) return null

  const items: Buffer[] = [myComputerItemId, buildDriveItemId(driveRoot)]
  for (let i = 0; i < segments.length; i++) {
    items.push(buildFileSystemItemId(segments[i], i < segments.length - 1))
  }
  const body = Buffer.concat([...items, Buffer.from([0x00, 0x00])])
  const sizePrefix = Buffer.alloc(2)
  sizePrefix.writeUInt16LE(body.length, 0)
  return Buffer.concat([sizePrefix, body])
}

function encodeCountedUnicode(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf16le')
  const header = Buffer.alloc(2)
  header.writeUInt16LE(value.length, 0)
  return Buffer.concat([header, bytes])
}

function readCountedString(
  buffer: Buffer,
  offset: number,
  isUnicode: boolean,
): { value: string; nextOffset: number } | null {
  if (offset + 2 > buffer.length) return null
  const count = buffer.readUInt16LE(offset)
  const byteLength = isUnicode ? count * 2 : count
  const start = offset + 2
  const end = start + byteLength
  if (end > buffer.length) return null
  const value = buffer
    .subarray(start, end)
    .toString(isUnicode ? 'utf16le' : 'latin1')
  return { value, nextOffset: end }
}

function readNullTerminatedUtf16(buffer: Buffer, offset: number): string {
  let end = offset
  while (end + 1 < buffer.length) {
    if (buffer[end] === 0 && buffer[end + 1] === 0) break
    end += 2
  }
  return buffer.subarray(offset, end).toString('utf16le')
}

function readNullTerminatedAnsi(buffer: Buffer, offset: number): string {
  let end = offset
  while (end < buffer.length && buffer[end] !== 0) end++
  return buffer.subarray(offset, end).toString('latin1')
}

/**
 * Builds a standards-compliant Windows `.lnk` ([MS-SHLLINK]) binary in pure
 * Node.js with zero child processes (avoiding registry tools and COM automation
 * that corporate EDR policies frequently block).
 */
export function buildWindowsShortcutBuffer(spec: ShortcutSpec): Buffer {
  const idList = buildLinkTargetIdList(spec.targetPath)
  const hasName = Boolean(spec.description)
  const hasWorkingDir = Boolean(spec.workingDirectory)
  const hasArguments = Boolean(spec.arguments)

  const linkFlags =
    (idList ? flagHasLinkTargetIdList : 0)
    | flagHasLinkInfo
    | flagIsUnicode
    | (hasName ? flagHasName : 0)
    | (hasWorkingDir ? flagHasWorkingDir : 0)
    | (hasArguments ? flagHasArguments : 0)

  const header = Buffer.alloc(shellLinkHeaderSize)
  header.writeUInt32LE(shellLinkHeaderSize, 0)
  linkClsid.copy(header, 4)
  header.writeUInt32LE(linkFlags, 20)
  // FILE_ATTRIBUTE_ARCHIVE
  header.writeUInt32LE(0x20, 24)
  header.writeUInt32LE(spec.showCommand ?? swShowMinNoActive, 60)

  // LinkInfo with Unicode offsets (header size 0x24 = 36 bytes).
  const volumeId = Buffer.alloc(17)
  volumeId.writeUInt32LE(17, 0) // VolumeIDSize
  volumeId.writeUInt32LE(3, 4) // DRIVE_FIXED
  volumeId.writeUInt32LE(0, 8) // DriveSerialNumber
  volumeId.writeUInt32LE(16, 12) // VolumeLabelOffset (points to NUL byte)

  const localBasePathAnsi = Buffer.concat([
    Buffer.from(spec.targetPath, 'latin1'),
    Buffer.from([0x00]),
  ])
  const commonPathSuffixAnsi = Buffer.from([0x00])
  const localBasePathUnicode = Buffer.concat([
    Buffer.from(spec.targetPath, 'utf16le'),
    Buffer.from([0x00, 0x00]),
  ])
  const commonPathSuffixUnicode = Buffer.from([0x00, 0x00])

  const linkInfoHeaderSize = 0x24
  const volumeIdOffset = linkInfoHeaderSize
  const localBasePathOffset = volumeIdOffset + volumeId.length
  const commonPathSuffixOffset = localBasePathOffset + localBasePathAnsi.length
  const localBasePathOffsetUnicode =
    commonPathSuffixOffset + commonPathSuffixAnsi.length
  const commonPathSuffixOffsetUnicode =
    localBasePathOffsetUnicode + localBasePathUnicode.length
  const linkInfoSize =
    commonPathSuffixOffsetUnicode + commonPathSuffixUnicode.length

  const linkInfoHeader = Buffer.alloc(linkInfoHeaderSize)
  linkInfoHeader.writeUInt32LE(linkInfoSize, 0)
  linkInfoHeader.writeUInt32LE(linkInfoHeaderSize, 4)
  linkInfoHeader.writeUInt32LE(0x00000001, 8) // VolumeIDAndLocalBasePath
  linkInfoHeader.writeUInt32LE(volumeIdOffset, 12)
  linkInfoHeader.writeUInt32LE(localBasePathOffset, 16)
  linkInfoHeader.writeUInt32LE(0, 20) // CommonNetworkRelativeLinkOffset
  linkInfoHeader.writeUInt32LE(commonPathSuffixOffset, 24)
  linkInfoHeader.writeUInt32LE(localBasePathOffsetUnicode, 28)
  linkInfoHeader.writeUInt32LE(commonPathSuffixOffsetUnicode, 32)

  const stringParts: Buffer[] = []
  if (hasName && spec.description) {
    stringParts.push(encodeCountedUnicode(spec.description))
  }
  if (hasWorkingDir && spec.workingDirectory) {
    stringParts.push(encodeCountedUnicode(spec.workingDirectory))
  }
  if (hasArguments && spec.arguments) {
    stringParts.push(encodeCountedUnicode(spec.arguments))
  }

  const terminalBlock = Buffer.alloc(4) // 0x00000000

  return Buffer.concat([
    header,
    ...(idList ? [idList] : []),
    linkInfoHeader,
    volumeId,
    localBasePathAnsi,
    commonPathSuffixAnsi,
    localBasePathUnicode,
    commonPathSuffixUnicode,
    ...stringParts,
    terminalBlock,
  ])
}

/** Parses target path and arguments from a `.lnk` file written by ModelBridge Host. */
export function parseWindowsShortcutBuffer(buffer: Buffer): {
  targetPath: string | null
  arguments: string | null
  workingDirectory: string | null
} | null {
  if (buffer.length < shellLinkHeaderSize) return null
  if (buffer.readUInt32LE(0) !== shellLinkHeaderSize) return null
  if (!buffer.subarray(4, 20).equals(linkClsid)) return null

  const flags = buffer.readUInt32LE(20)
  const isUnicode = (flags & flagIsUnicode) !== 0
  let offset = shellLinkHeaderSize

  // Skip LinkTargetIDList if present (flag 0x01).
  if ((flags & 0x00000001) !== 0) {
    if (offset + 2 > buffer.length) return null
    const idListSize = buffer.readUInt16LE(offset)
    offset += 2 + idListSize
  }

  let targetPath: string | null = null
  if ((flags & flagHasLinkInfo) !== 0) {
    if (offset + 28 > buffer.length) return null
    const linkInfoSize = buffer.readUInt32LE(offset)
    const linkInfoHeaderSize = buffer.readUInt32LE(offset + 4)
    const linkInfoFlags = buffer.readUInt32LE(offset + 8)
    if (offset + linkInfoSize > buffer.length) return null
    if ((linkInfoFlags & 0x00000001) !== 0) {
      if (linkInfoHeaderSize >= 0x24) {
        const unicodeOffset = buffer.readUInt32LE(offset + 28)
        if (unicodeOffset > 0 && offset + unicodeOffset < buffer.length) {
          targetPath = readNullTerminatedUtf16(buffer, offset + unicodeOffset)
        }
      }
      if (!targetPath) {
        const ansiOffset = buffer.readUInt32LE(offset + 16)
        if (ansiOffset > 0 && offset + ansiOffset < buffer.length) {
          targetPath = readNullTerminatedAnsi(buffer, offset + ansiOffset)
        }
      }
    }
    offset += linkInfoSize
  }

  let workingDirectory: string | null = null
  let args: string | null = null

  // StringData order: NAME_STRING, RELATIVE_PATH, WORKING_DIR, COMMAND_LINE_ARGUMENTS, ICON_LOCATION.
  if ((flags & flagHasName) !== 0) {
    const next = readCountedString(buffer, offset, isUnicode)
    if (!next) return null
    offset = next.nextOffset
  }
  if ((flags & 0x00000008) !== 0) {
    const next = readCountedString(buffer, offset, isUnicode)
    if (!next) return null
    offset = next.nextOffset
  }
  if ((flags & flagHasWorkingDir) !== 0) {
    const next = readCountedString(buffer, offset, isUnicode)
    if (!next) return null
    workingDirectory = next.value
    offset = next.nextOffset
  }
  if ((flags & flagHasArguments) !== 0) {
    const next = readCountedString(buffer, offset, isUnicode)
    if (!next) return null
    args = next.value
    offset = next.nextOffset
  }

  return { targetPath, arguments: args, workingDirectory }
}

export function defaultWindowsStartupDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const appData = env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming')
  return path.join(
    appData,
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
    'Startup',
  )
}

export function formatStartupArguments(dataDir?: string): string {
  const parts = ['--background']
  if (dataDir) parts.push('--data-dir', `"${dataDir}"`)
  return parts.join(' ')
}

export function formatLauncherStartupArguments(
  launcherScriptPath: string,
  dataDir?: string,
): string {
  const parts = [`"${launcherScriptPath}"`, 'start', '--background']
  if (dataDir) parts.push('--data-dir', `"${dataDir}"`)
  return parts.join(' ')
}

export function formatStartupCommand(
  executablePath: string,
  dataDir?: string,
): string {
  return `"${executablePath}" ${formatStartupArguments(dataDir)}`
}

export function formatLauncherStartupCommand(
  runtimeExecutablePath: string,
  launcherScriptPath: string,
  dataDir?: string,
): string {
  return `"${runtimeExecutablePath}" ${formatLauncherStartupArguments(launcherScriptPath, dataDir)}`
}

export function isCompiledExecutable(
  execPath: string = process.execPath,
): boolean {
  const base = path.basename(execPath).toLowerCase()
  return (
    base !== 'bun.exe'
    && base !== 'bun'
    && base !== 'node.exe'
    && base !== 'node'
  )
}

export function createWindowsStartupManager(
  options: {
    executablePath?: string
    launcherScript?: string
    customDataDir?: string
    platform?: NodeJS.Platform
    startupDir?: string
  } = {},
): StartupManager {
  const platform = options.platform ?? process.platform
  const executablePath = options.executablePath ?? process.execPath
  const launcherScript =
    options.launcherScript
    ?? (process.env[launcherScriptEnvVar]?.trim() || undefined)
  const startupDir = options.startupDir ?? defaultWindowsStartupDir()
  const shortcutPath = path.join(startupDir, startupShortcutName)

  const readCurrent = (): string | null => {
    if (!fs.existsSync(shortcutPath)) return null
    try {
      const parsed = parseWindowsShortcutBuffer(fs.readFileSync(shortcutPath))
      if (!parsed?.targetPath) return shortcutPath
      return parsed.arguments ?
          `"${parsed.targetPath}" ${parsed.arguments}`
        : `"${parsed.targetPath}"`
    } catch {
      return shortcutPath
    }
  }

  return {
    status(): Promise<StartupStatus> {
      if (platform !== 'win32')
        return Promise.resolve({
          supported: false,
          enabled: false,
          command: null,
          reason: 'Start with Windows is only available on Windows.',
        })
      if (!launcherScript && !isCompiledExecutable(executablePath))
        return Promise.resolve({
          supported: false,
          enabled: false,
          command: null,
          reason:
            'Run ModelBridgeHost.exe or the standalone host-launcher.mjs bundle to enable Start with Windows.',
        })
      const command = readCurrent()
      return Promise.resolve({
        supported: true,
        enabled: command !== null,
        command,
        reason: null,
      })
    },

    async setEnabled(enabled: boolean): Promise<StartupStatus> {
      const current = await this.status()
      if (!current.supported)
        throw new Error(
          current.reason ?? 'Start with Windows is not available here.',
        )
      if (enabled) {
        const args =
          launcherScript ?
            formatLauncherStartupArguments(
              launcherScript,
              options.customDataDir,
            )
          : formatStartupArguments(options.customDataDir)
        const workingDirectory =
          launcherScript ?
            path.dirname(launcherScript)
          : path.dirname(executablePath)
        const buffer = buildWindowsShortcutBuffer({
          targetPath: executablePath,
          arguments: args,
          workingDirectory,
          description: 'ModelBridge Host (Background Copilot Tunnel)',
          showCommand: swShowMinNoActive,
        })
        fs.mkdirSync(startupDir, { recursive: true })
        const temp = `${shortcutPath}.${process.pid}.tmp`
        fs.writeFileSync(temp, buffer)
        fs.renameSync(temp, shortcutPath)
        const command = `"${executablePath}" ${args}`
        return { supported: true, enabled: true, command, reason: null }
      }
      if (fs.existsSync(shortcutPath)) {
        fs.unlinkSync(shortcutPath)
      }
      return { supported: true, enabled: false, command: null, reason: null }
    },
  }
}
