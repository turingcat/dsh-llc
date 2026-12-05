/** Locked community Electron distribution (`Alex313031/electron-legacy`) supporting Win7 32/64, Win10, and Linux. */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Default pinned community Electron version supporting Windows 7 ia32/x64, Win10, macOS, and Linux. */
export const DESKTOP_ELECTRON_VERSION = '44.11.6'

/** Default GitHub release mirror serving `electron-v44.11.6-<platform>-<arch>.zip`. */
export const DESKTOP_ELECTRON_MIRROR = 'https://github.com/Alex313031/electron-legacy/releases/download/'

/** Default `node-gyp` headers disturl matching `DESKTOP_ELECTRON_VERSION`. */
export const DESKTOP_ELECTRON_HEADERS_DISTURL = 'https://thorium.rocks/electron-legacy/headers'

/** Embedded Node.js version shipped inside `DESKTOP_ELECTRON_VERSION`. */
export const DESKTOP_ELECTRON_NODE_VERSION = '24.22.3'

/** Verified SHA-256 digests from `Alex313031/electron-legacy` `v44.11.6` `SHASUMS256.txt`. */
export const DESKTOP_ELECTRON_ARCHIVE_SHA256 = {
  'win32-ia32': 'd9a039996aafe48b5a8157ce73c6adb004fd4ce4cbf3049a975aaa51f154e988',
  'win32-x64': 'c324827bdb9b9b23aa9cffa4891eea7422c0f43e3949800ae624696e3cb68a34',
  'linux-x64': '0852ee34438a1f9590e1cd9641dcd7e81073f480eb540bb1f192838916e5fcde',
  'linux-arm64': '8fdd6410c1cc6650caa007c179dfb7b895e12e63eb50493f4f5a62bc7d71be2b',
  'darwin-arm64': 'f92c65506d697687d958ded5c1049272b664e032eb58e3b1f384cce3e3edbc1c',
  'darwin-x64': 'd9458c5a75594fb2aac080b783cf7100290158b6ac9fbdb0e147cec3a591c81d',
}

function normalizeMirror(raw) {
  const trimmed = raw.trim()
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`
}

function parseHttpUrl(raw, name) {
  const trimmed = raw.trim()
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch (error) {
    throw new Error(`${name} must be a valid HTTP(S) URL: ${String(error)}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${name} must use HTTP or HTTPS: ${trimmed}`)
  }
  return trimmed
}

/**
 * Resolve the Electron version, download mirror, and headers URL from packaging environment.
 * @param {NodeJS.ProcessEnv} [env] - Packaging environment variables.
 * @returns {{ version: string, mirror: string, headersDistUrl: string, isDefaultLocked: boolean }} Resolved distribution settings.
 */
export function resolveDesktopElectronDistribution(env = process.env) {
  let version = DESKTOP_ELECTRON_VERSION
  if (env.DSH_DESKTOP_ELECTRON_VERSION !== undefined) {
    const trimmedVersion = env.DSH_DESKTOP_ELECTRON_VERSION.trim()
    if (trimmedVersion === '') {
      throw new Error('DSH_DESKTOP_ELECTRON_VERSION must be a non-empty version')
    }
    version = trimmedVersion
  }
  const mirror = env.DSH_DESKTOP_ELECTRON_MIRROR === undefined
    ? DESKTOP_ELECTRON_MIRROR
    : normalizeMirror(parseHttpUrl(env.DSH_DESKTOP_ELECTRON_MIRROR, 'DSH_DESKTOP_ELECTRON_MIRROR'))
  const headersDistUrl = env.DSH_DESKTOP_ELECTRON_HEADERS_DISTURL === undefined
    ? DESKTOP_ELECTRON_HEADERS_DISTURL
    : parseHttpUrl(env.DSH_DESKTOP_ELECTRON_HEADERS_DISTURL, 'DSH_DESKTOP_ELECTRON_HEADERS_DISTURL').replace(/\/+$/u, '')
  return {
    version,
    mirror,
    headersDistUrl,
    isDefaultLocked: version === DESKTOP_ELECTRON_VERSION && mirror === DESKTOP_ELECTRON_MIRROR,
  }
}

/**
 * Locate the extracted Electron executable inside an unpacked distribution directory.
 * @param {string} electronDir - Directory containing the extracted Electron zip contents.
 * @param {'win32' | 'darwin' | 'linux'} platform - Target operating system.
 * @returns {string} Absolute or directory-relative path to the Electron executable.
 */
export function resolveDesktopElectronExecutable(electronDir, platform) {
  if (platform === 'win32') return join(electronDir, 'electron.exe')
  if (platform === 'darwin') return join(electronDir, 'Electron.app', 'Contents', 'MacOS', 'Electron')
  return join(electronDir, 'electron')
}

function sha256Digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function downloadToCache(url, destination, expectedSha256) {
  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(`desktop electron download: ${String(response.status)} ${url}`)
  }
  const bytes = Buffer.from(await response.arrayBuffer())
  if (expectedSha256 !== undefined) {
    const actualSha256 = sha256Digest(bytes)
    if (actualSha256 !== expectedSha256) {
      throw new Error(`desktop electron download: checksum mismatch for ${url} (expected ${expectedSha256}, got ${actualSha256})`)
    }
  }
  mkdirSync(dirname(destination), { recursive: true })
  const temporary = `${destination}.${String(process.pid)}.tmp`
  try {
    writeFileSync(temporary, bytes)
    renameSync(temporary, destination)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
  return destination
}

/**
 * Download and verify the target Electron archive into `cacheRoot`.
 * @param {{ platform: 'win32' | 'darwin' | 'linux', arch: 'arm64' | 'x64' | 'ia32', cacheRoot: string, env?: NodeJS.ProcessEnv }} options - Platform, architecture, and cache directory.
 * @returns {Promise<string>} Path to the verified local `.zip` archive.
 */
export async function downloadDesktopElectronArchive(options) {
  const { platform, arch, cacheRoot, env = process.env } = options
  const distribution = resolveDesktopElectronDistribution(env)
  const key = `${platform}-${arch}`
  let expectedSha256
  if (distribution.isDefaultLocked) {
    if (!Object.hasOwn(DESKTOP_ELECTRON_ARCHIVE_SHA256, key)) {
      throw new Error(`desktop electron distribution: unsupported locked target ${key}`)
    }
    expectedSha256 = DESKTOP_ELECTRON_ARCHIVE_SHA256[/** @type {keyof typeof DESKTOP_ELECTRON_ARCHIVE_SHA256} */ (key)]
  }

  const filename = `electron-v${distribution.version}-${platform}-${arch}.zip`
  const destination = expectedSha256 !== undefined
    ? join(cacheRoot, `${expectedSha256}.zip`)
    : join(cacheRoot, distribution.version, filename)

  try {
    const cached = readFileSync(destination)
    if (expectedSha256 === undefined || sha256Digest(cached) === expectedSha256) {
      return destination
    }
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error
  }

  const url = `${distribution.mirror}v${distribution.version}/${filename}`
  return downloadToCache(url, destination, expectedSha256)
}
