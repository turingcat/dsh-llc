/**
 * Resolve the version one build publishes, which is not always the version the
 * repository declares.
 *
 * Desktop CI version mode `build-number` uses UTC date, workflow run number and attempt as
 * `.YYYYMMDD.run.attempt`; these identify unpublished builds, not release sequences.
 *
 * A production release publishes the version in the manifests, aligned with the
 * `dsh` npm package. A test build publishes a version that appends a date and a
 * sequence number, so one test feed can carry several builds of a single
 * product version: `0.1.6-alpha.1.20260916.1` from a prerelease base and
 * `0.1.6-test.20260916.1` from a stable one, as the release versions table in
 * `apps/desktop/packaging/README.md#release-versions` gives them. Passing that version here keeps it out
 * of the manifests, so the tracked version stays the product's while the build
 * version reaches electron-builder, the update feed, and the upload validation
 * as one input.
 *
 * `electron-updater` compares feed versions with `semver.gt` against the
 * installed `app.getVersion()`, so validation uses the same library. Sequence
 * numbers order builds within a feed under either form. The forms differ only
 * against the base itself: builds extending a prerelease outrank it, while
 * `0.1.6-test.1` ranks below `0.1.6`, which is why the stable form belongs to a
 * test feed that never serves the production release.
 */

import { parse } from 'semver'

/** Environment variable that carries the build version through one packaging and upload run. */
export const DESKTOP_BUILD_VERSION_ENV = 'DSH_DESKTOP_BUILD_VERSION'

/**
 * 标记构建版本来源的环境变量。值为 `tag` 时，版本来自指向 HEAD 的
 * `v<semver>` git tag（如 `v1.0.9` → `1.0.9`），它是对外发布的版本号
 * 本身，可以不与 manifests 声明的产品版本同支——这正是 tag 驱动发版的
 * 意义：产品版本留在外层清单里与上游对齐，tag 版本直达产物与更新源。
 * @author logic
 * @date 2026-09-29
 */
export const DESKTOP_BUILD_VERSION_SOURCE_ENV = 'DSH_DESKTOP_BUILD_VERSION_SOURCE'

/** `DSH_DESKTOP_BUILD_VERSION_SOURCE` 目前唯一识别的来源：git 版本 tag。 */
export const DESKTOP_BUILD_VERSION_SOURCE_TAG = 'tag'

/** Prerelease field that opens a test build's suffix on a stable product version. */
const STABLE_TEST_FIELD = 'test'

/**
 * Parse a version the updater would accept.
 * @param {string} version - Version to read.
 * @param {string} label - Description used in failures.
 * @returns {import('semver').SemVer} The parsed version.
 */
function parseVersion(version, label) {
  const parsed = parse(version, { loose: false })
  if (parsed === null) throw new Error(`desktop build version: ${label} ${version} is not a version`)
  if (parsed.build.length > 0) {
    // Build metadata does not participate in precedence, so two builds would compare equal to the updater.
    throw new Error(`desktop build version: ${label} ${version} cannot carry build metadata`)
  }
  return parsed
}

/**
 * The prerelease fields every build version for one product version starts with.
 * @param {import('semver').SemVer} product - Parsed product version.
 * @returns {readonly (string | number)[]} Fields a build version must repeat before its date.
 */
function requiredFields(product) {
  return product.prerelease.length === 0 ? [STABLE_TEST_FIELD] : product.prerelease
}

/**
 * Validate a build version against the product version it extends.
 * @param {string} buildVersion - Version this build publishes.
 * @param {string} productVersion - Version the manifests declare.
 * @returns {string} The version as semver normalizes it, which is what the artifacts will carry.
 */
export function validateDesktopBuildVersion(buildVersion, productVersion) {
  const build = parseVersion(buildVersion, 'build version')
  const product = parseVersion(productVersion, 'product version')
  if (build.version === product.version) return build.version
  if (build.compareMain(product) !== 0) {
    throw new Error(`desktop build version: ${buildVersion} must extend product version ${productVersion}`)
  }
  const required = requiredFields(product)
  const extendsProduct = build.prerelease.length > required.length
    && required.every((field, index) => build.prerelease[index] === field)
  if (!extendsProduct) {
    throw new Error(`desktop build version: ${buildVersion} must extend ${productVersion} as ${
      desktopBuildVersionPrefix(productVersion)}<date>.<sequence> or ${
      desktopBuildVersionPrefix(productVersion)}<date>.<run>.<attempt>`)
  }
  return build.version
}

/**
 * 校验来自 git 版本 tag 的构建版本。
 *
 * tag 版本不与产品版本比对：它是对外发布版本本身，允许与 manifests
 * 声明的产品版本不同支（例如 tag `v1.0.9` 对应产品版本 0.1.7-alpha.1）。
 * 仍要求它是合法 SemVer 且不携带 build metadata，因为更新源以
 * `semver.gt` 比较文件名版本与运行中版本，build metadata 不参与优先级。
 * @param {string} buildVersion - 版本 tag 携带的版本。
 * @returns {string} SemVer 规范化后的版本，即产物将携带的版本。
 * @author logic
 * @date 2026-09-29
 */
export function validateDesktopTagVersion(buildVersion) {
  return parseVersion(buildVersion, 'tag version').version
}

/**
 * Resolve the version a build publishes.
 * @param {NodeJS.ProcessEnv} env - Packaging or upload environment.
 * @param {string} productVersion - Version the manifests declare.
 * @returns {string} The build version when one is present, otherwise the product version.
 */
export function resolveDesktopBuildVersion(env, productVersion) {
  const buildVersion = env[DESKTOP_BUILD_VERSION_ENV]?.trim()
  if (buildVersion === undefined || buildVersion === '') return productVersion
  // tag 来源的版本只做 SemVer 校验；其余来源必须扩展产品版本。
  if (env[DESKTOP_BUILD_VERSION_SOURCE_ENV] === DESKTOP_BUILD_VERSION_SOURCE_TAG) {
    return validateDesktopTagVersion(buildVersion)
  }
  return validateDesktopBuildVersion(buildVersion, productVersion)
}

/**
 * Everything a build version carries before its date, including the trailing separator.
 * @param {string} productVersion - Version the manifests declare.
 * @returns {string} The prefix shared by every build version of that product version.
 */
export function desktopBuildVersionPrefix(productVersion) {
  const product = parseVersion(productVersion, 'product version')
  const [release] = product.version.split('-')
  return `${release}-${requiredFields(product).join('.')}.`
}

/**
 * Derive native versions before signing. Reserve the last 16-bit Windows
 * revision for the final build. Apple uses the fc stage for a release candidate.
 * @param {NodeJS.ProcessEnv} env - File-owned gateway and channel settings.
 * @param {string} version - Validated application SemVer.
 * @returns Gateway package identity, absent for the ordinary updater.
 */
export function gatewayPackageIdentity(env, version) {
  const requested = env.DSH_DESKTOP_UPDATE_CHANNEL
  if (env.DSH_DESKTOP_GATEWAY_UPDATE_ORIGIN === undefined) {
    if (requested === 'test') throw new Error('desktop package: test channel requires DSH_DESKTOP_GATEWAY_UPDATE_ORIGIN')
    return undefined
  }
  const parsed = parseVersion(version, 'gateway version')
  const channel = parsed.prerelease.length === 0 ? 'stable' : 'test'
  if (requested !== undefined && requested !== channel) {
    throw new Error('desktop package: DSH_DESKTOP_UPDATE_CHANNEL must match the gateway version (' + channel + ')')
  }
  const [stage, sequence] = parsed.prerelease
  if (stage !== undefined && (stage !== 'rc' || parsed.prerelease.length !== 2
    || typeof sequence !== 'number' || sequence < 1 || sequence > 255)) {
    throw new Error('desktop package: expected an RC sequence between 1 and 255 for native versions')
  }
  if (parsed.major > 9999 || parsed.minor > 99 || parsed.patch > 99) {
    throw new Error('desktop package: gateway version exceeds native version fields')
  }
  const short = [parsed.major, parsed.minor, parsed.patch].join('.')
  const buildNumber = String(sequence ?? 65535)
  return {
    channel,
    windows: { buildNumber, buildVersion: short + '.' + buildNumber },
    mac: { bundleShortVersion: short, bundleVersion: sequence === undefined ? short : short + 'fc' + String(sequence) },
  }
}
