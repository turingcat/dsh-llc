/** Environment variable that carries the build version through one packaging and upload run. */
export const DESKTOP_BUILD_VERSION_ENV: 'DSH_DESKTOP_BUILD_VERSION'

/** 环境变量：标记构建版本来源；值为 `tag` 表示版本来自 git 版本 tag。 */
export const DESKTOP_BUILD_VERSION_SOURCE_ENV: 'DSH_DESKTOP_BUILD_VERSION_SOURCE'

/** `DSH_DESKTOP_BUILD_VERSION_SOURCE` 唯一识别的来源：git 版本 tag。 */
export const DESKTOP_BUILD_VERSION_SOURCE_TAG: 'tag'

/**
 * Validate a build version against the product version it extends.
 * @param buildVersion - Version this build publishes.
 * @param productVersion - Version the manifests declare.
 * @returns The version as semver normalizes it, which is what the artifacts will carry.
 */
export function validateDesktopBuildVersion(buildVersion: string, productVersion: string): string

/**
 * 校验来自 git 版本 tag 的构建版本（仅 SemVer 合法性，不与产品版本比对）。
 * @param buildVersion - 版本 tag 携带的版本。
 * @returns SemVer 规范化后的版本。
 */
export function validateDesktopTagVersion(buildVersion: string): string

/**
 * Resolve the version a build publishes.
 * @param env - Packaging or upload environment.
 * @param productVersion - Version the manifests declare.
 * @returns The build version when one is present, otherwise the product version.
 */
export function resolveDesktopBuildVersion(env: NodeJS.ProcessEnv, productVersion: string): string

/**
 * Everything a build version carries before its date, including the trailing separator.
 * @param productVersion - Version the manifests declare.
 * @returns The prefix shared by every build version of that product version.
 */
export function desktopBuildVersionPrefix(productVersion: string): string

/**
 * Derive native versions before signing. Reserve the last 16-bit Windows
 * revision for the final build. Apple uses the fc stage for a release candidate.
 * @param env - File-owned gateway and channel settings.
 * @param version - Validated application SemVer.
 * @returns Gateway package identity, absent for the ordinary updater.
 */
export function gatewayPackageIdentity(env: NodeJS.ProcessEnv, version: string): {
  channel: 'stable' | 'test'
  windows: { buildNumber: string; buildVersion: string }
  mac: { bundleShortVersion: string; bundleVersion: string }
} | undefined
