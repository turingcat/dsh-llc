/** Locked Windows 7 compatibility runtime inputs (PowerShell 7.2.24, UCRT source, and native overlay resolution). */
import { createHash } from 'node:crypto'
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** Bundled PowerShell 7 version compatible with Windows 7 SP1 (`x64` and `ia32`). */
export const WIN7_PWSH_VERSION = '7.2.24'

/** Locked official PowerShell 7.2.24 archives supplying `pwsh.exe` and app-local UCRT DLLs. */
export const WIN7_PWSH_ARCHIVES = {
  x64: {
    version: WIN7_PWSH_VERSION,
    url: 'https://github.com/PowerShell/PowerShell/releases/download/v7.2.24/PowerShell-7.2.24-win-x64.zip',
    sha256: 'a1ccb6d8ad52f917470a136c3752af4465f261bcbe570cf44f52aa69ae6e867e',
  },
  ia32: {
    version: WIN7_PWSH_VERSION,
    url: 'https://github.com/PowerShell/PowerShell/releases/download/v7.2.24/PowerShell-7.2.24-win-x86.zip',
    sha256: '6d9c88f5dcb0dad94d835329e9da104cd5e8aa4866c39c9a2f8303b4343a23a8',
  },
}

/**
 * Determine whether a Desktop build target requires Windows 7 compatibility shims and runtime assets.
 * @param target - Canonical Desktop build target identifier.
 * @returns `true` for `win7-x64` and `win7-ia32`.
 */
export function isWin7Target(target) {
  return target === 'win7-x64' || target === 'win7-ia32'
}

/**
 * Verify a local archive file against a locked lowercase SHA-256 digest.
 * @param archive - Path to a local archive file.
 * @param expected - Locked 64-character lowercase hexadecimal SHA-256 digest.
 * @returns Resolved archive path when integrity verification succeeds.
 */
export function verifyWin7Archive(archive, expected) {
  if (!/^[a-f0-9]{64}$/u.test(expected)) {
    throw new Error('Win7 runtime: a lowercase SHA-256 digest is required')
  }
  const resolved = resolve(archive)
  if (!statSync(resolved).isFile()) {
    throw new Error(`Win7 runtime: archive must name a readable local file (${resolved})`)
  }
  const actual = createHash('sha256').update(readFileSync(resolved)).digest('hex')
  if (actual !== expected) {
    throw new Error(`Win7 runtime: checksum mismatch for ${resolved}; expected ${expected}, received ${actual}`)
  }
  return resolved
}

/**
 * Resolve the locked PowerShell 7.2.24 archive descriptor (and optional local override) for a Windows 7 target.
 * @param target - Windows 7 target identifier (`win7-x64` or `win7-ia32`).
 * @param env - Packaging environment variables.
 * @returns Version, download URL, SHA-256 digest, and optional verified local archive path.
 */
export function resolveWin7PwshDistribution(target, env = process.env) {
  if (!isWin7Target(target)) {
    throw new Error(`Win7 runtime: unsupported PowerShell target ${String(target)}`)
  }
  const base = WIN7_PWSH_ARCHIVES[target === 'win7-ia32' ? 'ia32' : 'x64']
  const override = env.DSH_WIN7_PWSH_ARCHIVE
  if (override === undefined) return base
  if (override.trim() === '') {
    throw new Error('Win7 runtime: DSH_WIN7_PWSH_ARCHIVE must name a readable local file')
  }
  return {
    ...base,
    archive: verifyWin7Archive(override.trim(), base.sha256),
  }
}

/**
 * Resolve the prepared Windows 7 runtime overlay directory from `DSH_WIN7_RUNTIME_OVERLAY` or `defaultDir`.
 * @param defaultDir - Target-specific overlay directory produced during runtime preparation or base-bundle restore.
 * @param env - Packaging environment variables.
 * @returns Resolved directory path containing a valid `manifest.json` file.
 */
export function resolveWin7OverlayDirectory(defaultDir, env = process.env) {
  const configured = env.DSH_WIN7_RUNTIME_OVERLAY
  let chosen = defaultDir
  if (configured !== undefined) {
    if (configured.trim() === '') {
      throw new Error('Win7 runtime: DSH_WIN7_RUNTIME_OVERLAY must name a prepared native overlay directory')
    }
    chosen = configured.trim()
  }
  const resolved = resolve(chosen)
  const manifest = join(resolved, 'manifest.json')
  if (!statSync(manifest, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Win7 runtime: missing prepared overlay manifest at ${manifest}`)
  }
  return resolved
}

/**
 * Resolve an optional standalone generic updater URL for Windows 7 builds.
 * @param env - Packaging environment variables.
 * @returns Normalized HTTPS directory URL without credentials, query, or fragment, or `undefined`.
 */
export function resolveWin7UpdateUrl(env = process.env) {
  const value = env.DSH_WIN7_UPDATE_URL
  if (value === undefined || value === '') return undefined
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Win7 runtime: DSH_WIN7_UPDATE_URL must be an HTTPS directory URL without credentials, query or fragment')
  }
  return url.href.endsWith('/') ? url.href : `${url.href}/`
}

/**
 * Remove the Windows 10-only Computer Use registrations and helper payloads from a staged Win7 desktop.
 * @param root - Materialized DSH directory, never the shared base or package store.
 * @param target - Desktop build target.
 */
export function configureComputerUse(root, target) {
  if (!isWin7Target(target)) return
  const scope = join(root, 'node_modules', '@deepseek-ai')
  const patch = join(scope, 'dsh-web-app', 'cua.patch.yml')
  if (!statSync(patch).isFile()) throw new Error('win7: expected the Computer Use bundle patch')
  writeFileSync(patch, '[]\n')
  for (const pkg of ['dsh-cua-windows', 'dsh-cua-animations']) {
    rmSync(join(scope, pkg, 'native', 'bin'), { recursive: true, force: true })
  }
}

/**
 * Route the host package resolver to the legacy WASM engine before its converter validates options.
 * @param {string} source - Pinned Office Kit 0.1.1 entry.
 * @returns {string} Entry with the current resolver contract.
 */
export function patchWin7OfficeResolver(source) {
  const discovery = 'async function discoverRuntime()'
  const converter = 'async function resolveConverter(options)'
  const resolveCall = 'await resolveEngine()'
  if (!source.includes(discovery) || !source.includes(converter) || source.split(resolveCall).length !== 3) {
    throw new Error('Win7 Office Kit resolver template changed')
  }
  return source
    .replace(discovery, 'async function discoverRuntime({ resolveEnginePackage } = {})')
    .replace(converter, 'async function resolveConverter({ resolveEnginePackage, ...options } = {})')
    .replaceAll(resolveCall, 'await resolveEngine(resolveEnginePackage)')
}
