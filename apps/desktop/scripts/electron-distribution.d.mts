/** Locked community Electron distribution (`Alex313031/electron-legacy`) supporting Win7 32/64, Win10, and Linux. */

/** Default pinned community Electron version supporting Windows 7 ia32/x64, Win10, macOS, and Linux. */
export const DESKTOP_ELECTRON_VERSION: '44.11.6'

/** Default GitHub release mirror serving `electron-v44.11.6-<platform>-<arch>.zip`. */
export const DESKTOP_ELECTRON_MIRROR: 'https://github.com/Alex313031/electron-legacy/releases/download/'

/** Default `node-gyp` headers disturl matching `DESKTOP_ELECTRON_VERSION`. */
export const DESKTOP_ELECTRON_HEADERS_DISTURL: 'https://thorium.rocks/electron-legacy/headers'

/** Embedded Node.js version shipped inside `DESKTOP_ELECTRON_VERSION`. */
export const DESKTOP_ELECTRON_NODE_VERSION: '24.22.3'

/** Verified SHA-256 digests from `Alex313031/electron-legacy` `v44.11.6` `SHASUMS256.txt`. */
export const DESKTOP_ELECTRON_ARCHIVE_SHA256: {
  readonly 'win32-ia32': string
  readonly 'win32-x64': string
  readonly 'linux-x64': string
  readonly 'linux-arm64': string
  readonly 'darwin-arm64': string
  readonly 'darwin-x64': string
}

/** Resolved Electron download and headers configuration. */
export interface DesktopElectronDistribution {
  readonly version: string
  readonly mirror: string
  readonly headersDistUrl: string
  readonly isDefaultLocked: boolean
}

/**
 * Resolve the Electron version, download mirror, and headers URL from packaging environment.
 * @param env - Packaging environment variables.
 * @returns Resolved distribution settings.
 */
export function resolveDesktopElectronDistribution(env?: NodeJS.ProcessEnv): DesktopElectronDistribution

/**
 * Locate the extracted Electron executable inside an unpacked distribution directory.
 * @param electronDir - Directory containing the extracted Electron zip contents.
 * @param platform - Target operating system.
 * @returns Path to the Electron executable.
 */
export function resolveDesktopElectronExecutable(
  electronDir: string,
  platform: 'win32' | 'darwin' | 'linux',
): string

/**
 * Download and verify the target Electron archive into `cacheRoot`.
 * @param options - Platform, architecture, and cache directory.
 * @returns Path to the verified local `.zip` archive.
 */
export function downloadDesktopElectronArchive(options: {
  readonly platform: 'win32' | 'darwin' | 'linux'
  readonly arch: 'arm64' | 'x64' | 'ia32'
  readonly cacheRoot: string
  readonly env?: NodeJS.ProcessEnv
}): Promise<string>
