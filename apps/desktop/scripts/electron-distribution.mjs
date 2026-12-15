/** Locked community Electron distribution (`Alex313031/electron-legacy`) supporting Win7 32/64, Win10, and Linux. */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Default pinned community Electron version supporting Windows 7 ia32/x64, Win10, macOS, and Linux. */
export const DESKTOP_ELECTRON_VERSION = '44.12.2'

/** Default GitHub release mirror serving `electron-v44.12.2-<platform>-<arch>.zip`. */
export const DESKTOP_ELECTRON_MIRROR = 'https://github.com/Alex313031/electron-legacy/releases/download/'

/** Default `node-gyp` headers disturl matching `DESKTOP_ELECTRON_VERSION`. */
export const DESKTOP_ELECTRON_HEADERS_DISTURL = 'https://thorium.rocks/electron-legacy/headers'

/** Embedded Node.js version shipped inside `DESKTOP_ELECTRON_VERSION`. */
export const DESKTOP_ELECTRON_NODE_VERSION = '24.23.0'

/** Verified SHA-256 digests from `Alex313031/electron-legacy` `v44.12.2` `SHASUMS256.txt`. */
export const DESKTOP_ELECTRON_ARCHIVE_SHA256 = {
  'win32-ia32': 'b17200272c5dbdb5b80e15c7b4b68435c35573ceb3bc5b1369dafd9fa32501aa',
  'win32-x64': 'b7d7d68fe43b3c1d88fd54e8c0dc2df5d4b4c8d08bcf66fefe9d7d27c819bda4',
  'linux-x64': '4cd0f3ae7a1c95dde0320681628023804f56beed5b7d109c586964e267dc9936',
  'linux-arm64': '909eb238381b193c2493f946989d629f9e3496ffbfb28114bbc62b0a2546169d',
  'darwin-arm64': '5a4dc6de954dd767048159b8369aeb564e3fe35ffb688d0320094d791a0d187c',
  'darwin-x64': '93516de570445a411835617d0737571d76c32b091918f6e37fbf3a6141ba88ca',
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
