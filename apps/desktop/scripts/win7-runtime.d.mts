/** Locked Windows 7 compatibility runtime inputs (PowerShell 7.2.24, UCRT source, and native overlay resolution). */

/** Bundled PowerShell 7 version compatible with Windows 7 SP1 (`x64` and `ia32`). */
export const WIN7_PWSH_VERSION: '7.2.24'

/** Locked archive entry describing PowerShell 7.2.24 for one Windows architecture. */
export interface Win7PwshArchive {
  readonly version: string
  readonly url: string
  readonly sha256: string
  readonly archive?: string
}

/** Locked official PowerShell 7.2.24 archives supplying `pwsh.exe` and app-local UCRT DLLs. */
export const WIN7_PWSH_ARCHIVES: {
  readonly x64: Win7PwshArchive
  readonly ia32: Win7PwshArchive
}

/**
 * Determine whether a Desktop build target requires Windows 7 compatibility shims and runtime assets.
 * @param target - Canonical Desktop build target identifier.
 * @returns `true` for `win7-x64` and `win7-ia32`.
 */
export function isWin7Target(target: string): target is 'win7-x64' | 'win7-ia32'

/**
 * Verify a local archive file against a locked lowercase SHA-256 digest.
 * @param archive - Path to a local archive file.
 * @param expected - Locked 64-character lowercase hexadecimal SHA-256 digest.
 * @returns Resolved archive path when integrity verification succeeds.
 */
export function verifyWin7Archive(archive: string, expected: string): string

/**
 * Resolve the locked PowerShell 7.2.24 archive descriptor (and optional local override) for a Windows 7 target.
 * @param target - Windows 7 target identifier (`win7-x64` or `win7-ia32`).
 * @param env - Packaging environment variables.
 * @returns Version, download URL, SHA-256 digest, and optional verified local archive path.
 */
export function resolveWin7PwshDistribution(
  target: 'win7-x64' | 'win7-ia32',
  env?: NodeJS.ProcessEnv,
): Win7PwshArchive

/**
 * Resolve the prepared Windows 7 runtime overlay directory from `DSH_WIN7_RUNTIME_OVERLAY` or `defaultDir`.
 * @param defaultDir - Target-specific overlay directory produced during runtime preparation or base-bundle restore.
 * @param env - Packaging environment variables.
 * @returns Resolved directory path containing a valid `manifest.json` file.
 */
export function resolveWin7OverlayDirectory(defaultDir: string, env?: NodeJS.ProcessEnv): string

/**
 * Resolve an optional standalone generic updater URL for Windows 7 builds.
 * @param env - Packaging environment variables.
 * @returns Normalized HTTPS directory URL without credentials, query, or fragment, or `undefined`.
 */
export function resolveWin7UpdateUrl(env?: NodeJS.ProcessEnv): string | undefined

/** Remove Computer Use from the materialized Win7 desktop only. */
export function configureComputerUse(root: string, target: string): void

/** Pass the host resolver to the 32-bit Windows WASM engine. */
export function patchWin7OfficeResolver(source: string): string
