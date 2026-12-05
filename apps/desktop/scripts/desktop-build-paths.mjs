/** Resolve build-owned Desktop paths without sharing mutable state across release targets. */

import { join, resolve } from 'node:path'

const APP_ROOT = resolve(import.meta.dirname, '..')
const BUILD_ROOT = join(APP_ROOT, '.desktop-build')
const SUPPORTED_TARGETS = new Set([
  'mac-arm64',
  'mac-x64',
  'win-x64',
  'win7-ia32',
  'win7-x64',
  'kylin-x64',
  'kylin-arm64',
])

const TARGET_ALIASES = {
  'win-ia32': 'win7-ia32',
  'win10-x64': 'win-x64',
  'linux-x64': 'kylin-x64',
  'linux-arm64': 'kylin-arm64',
}

/**
 * Normalize an explicit target name or platform alias into its canonical Desktop build target.
 * @param {string} value - Candidate target name or alias.
 * @returns {'mac-arm64' | 'mac-x64' | 'win-x64' | 'win7-ia32' | 'win7-x64' | 'kylin-x64' | 'kylin-arm64'} Canonical Desktop target name.
 */
export function normalizeDesktopBuildTarget(value) {
  const trimmed = value.trim()
  const canonical = Object.hasOwn(TARGET_ALIASES, trimmed)
    ? TARGET_ALIASES[/** @type {keyof typeof TARGET_ALIASES} */ (trimmed)]
    : trimmed
  if (!SUPPORTED_TARGETS.has(canonical)) {
    throw new Error(`desktop build paths: unsupported target ${String(value)}`)
  }
  return /** @type {'mac-arm64' | 'mac-x64' | 'win-x64' | 'win7-ia32' | 'win7-x64' | 'kylin-x64' | 'kylin-arm64'} */ (canonical)
}

/**
 * Resolve the fixed build target selected by a packaging environment.
 * @param {NodeJS.ProcessEnv} env - Packaging environment.
 * @param {NodeJS.Platform} hostPlatform - Build-host platform used when no target override exists.
 * @param {string} hostArch - Build-host architecture used when no target override exists.
 * @returns {'mac-arm64' | 'mac-x64' | 'win-x64' | 'win7-ia32' | 'win7-x64' | 'kylin-x64' | 'kylin-arm64'} Supported Desktop target name.
 */
export function resolveDesktopBuildTarget(
  env = process.env,
  hostPlatform = process.platform,
  hostArch = process.arch,
) {
  const explicit = env.DSH_DESKTOP_TARGET?.trim()
  if (explicit !== undefined && explicit !== '') {
    return normalizeDesktopBuildTarget(explicit)
  }
  const platform = env.DSH_DESKTOP_TARGET_PLATFORM ?? env.npm_config_platform ?? hostPlatform
  const arch = env.DSH_DESKTOP_TARGET_ARCH ?? env.npm_config_arch
    ?? (platform === 'win32' || platform === 'win' ? 'x64' : hostArch)
  if (platform === 'darwin') return normalizeDesktopBuildTarget(`mac-${arch}`)
  if (platform === 'win32' || platform === 'win') {
    return normalizeDesktopBuildTarget(arch === 'ia32' ? 'win7-ia32' : `win-${arch}`)
  }
  if (platform === 'linux') return normalizeDesktopBuildTarget(`kylin-${arch}`)
  throw new Error(`desktop build paths: unsupported target ${platform}-${arch}`)
}

function assertSupportedTarget(target) {
  if (!SUPPORTED_TARGETS.has(target)) {
    throw new Error(`desktop build paths: unsupported target ${String(target)}`)
  }
}

/**
 * Return the mutable preparation and artifact directories owned by one release target.
 * @param {'mac-arm64' | 'mac-x64' | 'win-x64' | 'win7-ia32' | 'win7-x64' | 'kylin-x64' | 'kylin-arm64'} target - Supported Desktop target name.
 * @returns {{ root: string, artifacts: string, unsignedArtifacts: string, selfSignedArtifacts: string, runtime: string, packageSet: string, dsh: string, dshPnpm: string, electron: string, packedDsh: string, packedVendor: string, packedLandlock: string, packedPlugins: string, packedOverrides: string, win7Overlay: string, downloads: string }} Target paths plus the shared immutable download cache.
 */
export function desktopTargetBuildPaths(target) {
  assertSupportedTarget(target)
  const root = join(BUILD_ROOT, 'targets', target)
  const packed = join(root, 'packed')
  return {
    root,
    artifacts: join(root, 'artifacts'),
    unsignedArtifacts: join(root, 'unsigned-artifacts'),
    selfSignedArtifacts: join(root, 'self-signed-artifacts'),
    runtime: join(root, 'runtime'),
    packageSet: join(root, 'package-set'),
    dsh: join(root, 'dsh'),
    dshPnpm: join(root, 'dsh-pnpm'),
    electron: join(root, 'electron'),
    packedDsh: join(packed, 'dsh'),
    packedVendor: join(packed, 'vendor'),
    packedLandlock: join(packed, 'landlock'),
    packedPlugins: join(packed, 'plugins'),
    packedOverrides: join(packed, 'overrides'),
    win7Overlay: join(root, 'win7-overlay'),
    downloads: join(BUILD_ROOT, 'downloads'),
  }
}

/**
 * Return the platform and architecture of the payload one release target prepares.
 * @param {'mac-arm64' | 'mac-x64' | 'win-x64' | 'win7-ia32' | 'win7-x64' | 'kylin-x64' | 'kylin-arm64'} target - Supported Desktop target name.
 * @returns {{ platform: 'darwin' | 'win32' | 'linux', arch: 'arm64' | 'x64' | 'ia32' }} Platform and architecture of the prepared payload.
 */
export function desktopTargetPlatform(target) {
  assertSupportedTarget(target)
  const platform = target.startsWith('mac-') ? 'darwin' : target.startsWith('kylin-') ? 'linux' : 'win32'
  const arch = target.endsWith('-arm64') ? 'arm64' : target.endsWith('-ia32') ? 'ia32' : 'x64'
  return {
    platform: /** @type {'darwin' | 'win32' | 'linux'} */ (platform),
    arch: /** @type {'arm64' | 'x64' | 'ia32'} */ (arch),
  }
}

/**
 * Resolve the paths owned by the target selected in a packaging environment.
 * @param {NodeJS.ProcessEnv} env - Packaging environment.
 * @param {NodeJS.Platform} hostPlatform - Build-host platform used when no target override exists.
 * @param {string} hostArch - Build-host architecture used when no target override exists.
 * @returns {ReturnType<typeof desktopTargetBuildPaths>} Selected target paths.
 */
export function resolveDesktopTargetBuildPaths(
  env = process.env,
  hostPlatform = process.platform,
  hostArch = process.arch,
) {
  return desktopTargetBuildPaths(resolveDesktopBuildTarget(env, hostPlatform, hostArch))
}

/**
 * Resolve the primary-runtime directory an unpackaged development launch uses.
 * The build target fixes Windows to x64, so the shell cannot derive this directory from
 * the architecture of the process that launched it.
 * @param {NodeJS.ProcessEnv} env - Packaging environment.
 * @param {NodeJS.Platform} hostPlatform - Build-host platform used when no target override exists.
 * @param {string} hostArch - Build-host architecture used when no target override exists.
 * @returns {string} Primary-runtime directory prepared for the selected target.
 */
export function developmentRuntimeDirectory(
  env = process.env,
  hostPlatform = process.platform,
  hostArch = process.arch,
) {
  return join(resolveDesktopTargetBuildPaths(env, hostPlatform, hostArch).runtime, 'primary-runtime')
}
