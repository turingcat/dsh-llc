/** Build one release target with matching Electron and dsh architecture. */

import { spawn } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, existsSync, globSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { dirname, join, resolve } from 'node:path'
import extractZip from 'extract-zip'
import {
  desktopBuildRecordFilename,
  resolveDesktopAutoUpdateConfig,
  type DesktopAutoUpdateTarget,
} from './desktop-auto-update-environment.mjs'
import { desktopTargetBuildPaths, normalizeDesktopBuildTarget } from './desktop-build-paths.mjs'
import { resolveDesktopElectronExecutable } from './electron-distribution.mjs'
import { smokePrimaryRuntime } from './prepare-primary-runtime.ts'
import { prepareOaSidecar, resolveOaSidecarSource } from './prepare-oa-sidecar.ts'
import { prepareWin7NodePtyOverride } from './prepare-win7-node-pty.ts'
import { prepareWin7Overlay } from './prepare-win7-overlay.ts'
import { isWin7Target } from './win7-runtime.mjs'
import { packageMacOSArtifacts, type DesktopPrepackagedArtifact } from './package-macos.ts'
import { loadDesktopPackageEnvironment, validateDesktopPackageEnvironment } from './desktop-package-environment.mjs'
import { createPackagingRun, recordPackagingEvent } from './packaging-run.mjs'
import { withWindowsSigningStage } from './windows-signing-stage.mjs'
import { prepareWindowsSignatureCacheDirectory, resolveWindowsSignatureCacheDirectory } from './windows-signature-cache-directory.mjs'
import { withMacOSSigningKeychain } from './macos-signing-keychain.mjs'
import { withMacOSSelfSignedIdentity } from './macos-self-signed.mjs'
import { macOSDownloadEnvironment, resolveMacOSPackageSettings } from './macos-package-settings.mjs'
import { packagingErrorDetails, packagingStep } from './packaging-step.mjs'
import { notarizeMacOS } from './notarize-macos.mjs'
import { DESKTOP_PRODUCT_NAME, resolveMacOSNotarizationEnvironment } from './desktop-release-environment.mjs'
import {
  DESKTOP_BUILD_VERSION_ENV,
  DESKTOP_BUILD_VERSION_SOURCE_ENV,
  DESKTOP_BUILD_VERSION_SOURCE_TAG,
  gatewayPackageIdentity,
  resolveDesktopBuildVersion,
  validateDesktopBuildVersion,
  validateDesktopTagVersion,
} from './desktop-build-version.mjs'
import { createDesktopVersionTag, planDesktopVersionTag } from './desktop-tag-version.ts'
import { assertDesktopChangelogCoversVersion } from './desktop-changelog-gate.ts'
import { suggestDesktopBuildVersion } from './desktop-build-version-discovery.ts'
import { desktopBuildCommitEnvironment, readDesktopBuildCommit, resolveDesktopBuildCommit } from './desktop-build-commit.mjs'
import { requireDesktopToolchain } from './desktop-toolchain-preflight.ts'
import { withMacOSNotarizationProxy } from './macos-notarization-proxy.ts'
import {
  DESKTOP_AUTH_NAMESPACE_ENV,
  DESKTOP_BUILTIN_BUNDLES_ENV,
  DESKTOP_EXTRA_PLUGINS_DIR_ENV,
  DESKTOP_LOG_UPLOAD_KEY_ENV,
  DESKTOP_LOG_UPLOAD_URL_ENV,
  DESKTOP_OA_SIDECAR_DIR_ENV,
  DESKTOP_PRODUCT_ID_ENV,
  DESKTOP_PRODUCT_URL_ENV,
  parseDesktopBuiltinBundles,
} from './desktop-extension-environment.mjs'
import {
  DESKTOP_BASE_BUNDLE_ENV,
  restoreDesktopBaseBundle,
  restoreDesktopWorkspaceDependencyOutputs,
  verifyDesktopBaseBundle,
} from './desktop-base-bundle.ts'

const APP_ROOT = resolve(import.meta.dirname, '..')
const REPOSITORY_ROOT = resolve(APP_ROOT, '..', '..')
const WINDOWS_SIGNING_ENV_PREFIX = 'DSH_DESKTOP_WINDOWS_'
const WINDOWS_SIGNING_ENV_NAMES = [
  'DSH_DESKTOP_WINDOWS_CER_FILE',
  'DSH_DESKTOP_WINDOWS_KEY_CONTAINER',
  'DSH_DESKTOP_WINDOWS_SIGNTOOL',
  'DSH_DESKTOP_WINDOWS_TOKEN_PIN',
  'DSH_DESKTOP_WINDOWS_SIGNATURE_CACHE_DIR',
  'DSH_DESKTOP_WINDOWS_SIGNATURE_CACHE_CONCURRENCY',
] as const
const DESKTOP_UPLOAD_CREDENTIAL_ENV_NAMES = new Set([
  'DOWNLOAD_TEST_COS_SECRET_ID',
  'DOWNLOAD_TEST_COS_SECRET_KEY',
  'DOWNLOAD_PROD_COS_SECRET_ID',
  'DOWNLOAD_PROD_COS_SECRET_KEY',
])
const BASE_ONLY_STRIPPED_ENV_NAMES = new Set<string>([
  DESKTOP_BUILTIN_BUNDLES_ENV,
  DESKTOP_EXTRA_PLUGINS_DIR_ENV,
  DESKTOP_AUTH_NAMESPACE_ENV,
  DESKTOP_LOG_UPLOAD_URL_ENV,
  DESKTOP_LOG_UPLOAD_KEY_ENV,
  DESKTOP_PRODUCT_ID_ENV,
  DESKTOP_PRODUCT_URL_ENV,
])

/** `--build-version` value that numbers a build after the ones already taken. */
const AUTOMATIC_BUILD_VERSION = 'auto'

/** Fixed platform and architecture identifiers exposed by package scripts. */
export type DesktopPackageTargetName = DesktopAutoUpdateTarget

/** One supported release target and its electron-builder selectors. */
export interface DesktopPackageTarget {
  readonly name: DesktopPackageTargetName
  readonly platform: 'darwin' | 'win32' | 'linux'
  readonly arch: 'arm64' | 'x64' | 'ia32'
  readonly builderPlatform: '--mac' | '--win' | '--linux'
  readonly builderArch: '--arm64' | '--x64' | '--ia32'
}

const TARGETS: Record<DesktopPackageTargetName, DesktopPackageTarget> = {
  'mac-arm64': {
    name: 'mac-arm64',
    platform: 'darwin',
    arch: 'arm64',
    builderPlatform: '--mac',
    builderArch: '--arm64',
  },
  'mac-x64': {
    name: 'mac-x64',
    platform: 'darwin',
    arch: 'x64',
    builderPlatform: '--mac',
    builderArch: '--x64',
  },
  'win-x64': {
    name: 'win-x64',
    platform: 'win32',
    arch: 'x64',
    builderPlatform: '--win',
    builderArch: '--x64',
  },
  'win7-ia32': {
    name: 'win7-ia32',
    platform: 'win32',
    arch: 'ia32',
    builderPlatform: '--win',
    builderArch: '--ia32',
  },
  'win7-x64': {
    name: 'win7-x64',
    platform: 'win32',
    arch: 'x64',
    builderPlatform: '--win',
    builderArch: '--x64',
  },
  'kylin-x64': {
    name: 'kylin-x64',
    platform: 'linux',
    arch: 'x64',
    builderPlatform: '--linux',
    builderArch: '--x64',
  },
  'kylin-arm64': {
    name: 'kylin-arm64',
    platform: 'linux',
    arch: 'arm64',
    builderPlatform: '--linux',
    builderArch: '--arm64',
  },
}

/**
 * Remove Windows signing configuration from package preparation subprocesses.
 * @param environment - Packaging command environment.
 * @returns A copy without Windows signing fields.
 */
export function withoutWindowsSigningEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(environment)
    .filter(([name]) => !name.startsWith(WINDOWS_SIGNING_ENV_PREFIX)))
}

/**
 * Select signing and NSIS-compatible archive filters for electron-builder.
 * @param environment - Target packaging environment.
 * @param unsigned - Whether to create a local unsigned Windows artifact.
 * @returns Packaging environment without certificate inputs for unsigned builds.
 */
export function desktopElectronBuilderEnvironment(environment: NodeJS.ProcessEnv, unsigned: boolean): NodeJS.ProcessEnv {
  const selected: NodeJS.ProcessEnv = { ...environment, DSH_DESKTOP_UNSIGNED: unsigned ? '1' : '0' }
  if (selected.DSH_DESKTOP_GATEWAY_UPDATE_ORIGIN && selected.DSH_DESKTOP_TARGET_PLATFORM === 'linux') {
    // electron-builder otherwise appends CI job numbers as Debian revisions.
    for (const name of ['BUILD_NUMBER', 'TRAVIS_BUILD_NUMBER', 'APPVEYOR_BUILD_NUMBER', 'CIRCLE_BUILD_NUM', 'BUILD_BUILDNUMBER', 'CI_PIPELINE_IID']) {
      delete selected[name]
    }
  }
  // The bundled NSIS decoder cannot extract 7-Zip's automatic ARM64-filtered entries.
  if (environment.DSH_DESKTOP_TARGET_PLATFORM === 'win32') selected.ELECTRON_BUILDER_7Z_FILTER = 'BCJ'
  if (!unsigned) return selected
  return {
    ...Object.fromEntries(Object.entries(withoutWindowsSigningEnvironment(selected))
      .filter(([name]) => !/^(?:WIN_)?CSC_/iu.test(name))),
    CSC_IDENTITY_AUTO_DISCOVERY: 'false',
    DSH_DESKTOP_UNSIGNED: '1',
  }
}

/**
 * Remove upload-only COS credentials from every packaging subprocess.
 * @param environment - Packaging command environment.
 * @returns A copy without Desktop upload credentials.
 */
export function withoutDesktopUploadCredentials(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(environment)
    .filter(([name]) => !DESKTOP_UPLOAD_CREDENTIAL_ENV_NAMES.has(name)))
}

/**
 * Remove the Desktop log upload key from build and runtime preparation subprocesses.
 * @param environment - Packaging command environment.
 * @returns A copy without `DSH_DESKTOP_LOG_UPLOAD_KEY`.
 */
export function withoutDesktopLogUploadKey(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(environment)
    .filter(([name]) => name !== DESKTOP_LOG_UPLOAD_KEY_ENV))
}

function resolveBaseBundleInputPath(raw: string): string {
  const cwdResolved = resolve(raw)
  if (existsSync(cwdResolved)) return cwdResolved
  const repoResolved = resolve(REPOSITORY_ROOT, raw)
  if (existsSync(repoResolved)) return repoResolved
  return cwdResolved
}

function withBaseOnlyExtensionEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(environment).filter(([name]) => !BASE_ONLY_STRIPPED_ENV_NAMES.has(name))),
    [DESKTOP_OA_SIDECAR_DIR_ENV]: 'none',
  }
}

function tryNormalizeTargetName(value: string): DesktopPackageTargetName | undefined {
  try {
    return normalizeDesktopBuildTarget(value)
  } catch {
    return undefined
  }
}

function packageVersion(path: string, label: string): string {
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown }
  if (typeof manifest.version !== 'string' || manifest.version === '') {
    throw new Error(`desktop package: ${label} has no version`)
  }
  return manifest.version
}

function writeReleaseRecord(
  target: DesktopPackageTarget,
  environment: NodeJS.ProcessEnv,
  artifactsRoot: string,
): void {
  const desktopVersion = packageVersion(join(APP_ROOT, 'package.json'), 'desktop package')
  const dshVersion = packageVersion(join(REPOSITORY_ROOT, 'package.json'), 'dsh package')
  if (desktopVersion !== dshVersion) {
    throw new Error(`desktop package: desktop version ${desktopVersion} does not match dsh version ${dshVersion}`)
  }
  const buildVersion = resolveDesktopBuildVersion(environment, dshVersion)
  const packaged = resolveDesktopBuildCommit(environment)
  const update = resolveDesktopAutoUpdateConfig(environment, target.platform, target.arch, target.name)
  const recordPath = join(artifactsRoot, desktopBuildRecordFilename(target.name))
  const temporaryPath = `${recordPath}.tmp`
  writeFileSync(temporaryPath, `${JSON.stringify({
    schemaVersion: 1,
    target: target.name,
    version: buildVersion,
    // 上传校验按来源分支：tag 版本不与产品版本比对，其余必须扩展它。
    ...(environment[DESKTOP_BUILD_VERSION_SOURCE_ENV] === DESKTOP_BUILD_VERSION_SOURCE_TAG
      ? { source: DESKTOP_BUILD_VERSION_SOURCE_TAG }
      : {}),
    environment: update.environment,
    publicUrl: update.publicUrl,
    // Upload reads this to tag the commit a production release was packaged from.
    ...packaged === undefined ? {} : { commit: packaged.commit, dirty: packaged.dirty },
  }, null, 2)}\n`)
  renameSync(temporaryPath, recordPath)
}

/**
 * Resolve a named release target and reject hosts that cannot execute its packaged runtime.
 * @param name - One of the fixed Desktop release target names.
 * @param hostPlatform - Build-host Node.js platform.
 * @param hostArch - Build-host Node.js architecture.
 * @returns The target selectors shared by runtime preparation and electron-builder.
 */
export function resolveDesktopPackageTarget(
  name: string,
  hostPlatform: NodeJS.Platform = process.platform,
  hostArch: string = process.arch,
): DesktopPackageTarget {
  const canonical = tryNormalizeTargetName(name)
  if (canonical === undefined) {
    throw new Error(`desktop package: unsupported target ${JSON.stringify(name)}; expected ${Object.keys(TARGETS).join(', ')}`)
  }
  const target = TARGETS[canonical]
  if (target.platform === 'win32' && (hostPlatform !== 'win32' || hostArch !== 'x64')) {
    throw new Error(`desktop package: ${target.name} requires a Windows x64 build host`)
  }
  if (target.platform === 'linux' && (hostPlatform !== 'linux' || hostArch !== target.arch)) {
    throw new Error(`desktop package: ${target.name} requires a Linux ${target.arch} build host`)
  }
  if (target.platform === 'darwin' && hostPlatform !== 'darwin') {
    throw new Error(`desktop package: ${target.name} requires a macOS build host`)
  }
  if (target.name === 'mac-arm64' && hostArch !== 'arm64') {
    throw new Error('desktop package: mac-arm64 requires an Apple Silicon build host')
  }
  if (target.name === 'mac-x64' && hostArch !== 'arm64' && hostArch !== 'x64') {
    throw new Error('desktop package: mac-x64 requires an Intel Mac or Apple Silicon with Rosetta')
  }
  return target
}

interface DesktopPackageInvocation {
  readonly target: DesktopPackageTarget
  readonly directory: boolean
  readonly prepareOnly: boolean
  readonly unsigned: boolean
  readonly selfSigned: boolean
  readonly check: boolean
  readonly baseOnly: boolean
  /** Prebuilt base bundle path overriding workspace build and core packing stages. */
  readonly baseBundle: string | undefined
  /** Build identifier to publish under, when this build does not publish the product version. */
  readonly requestedBuildVersion: string | undefined
  /** Treat `--build-version` as an independent SemVer release tag version instead of extending `productVersion`. */
  readonly tagVersion: boolean
}

function hostTargetName(platform: NodeJS.Platform, arch: string): DesktopPackageTargetName {
  const raw = platform === 'darwin'
    ? `mac-${arch}`
    : platform === 'win32'
      ? (arch === 'ia32' ? 'win7-ia32' : `win-${arch}`)
      : platform === 'linux'
        ? `kylin-${arch}`
        : `${platform}-${arch}`
  const canonical = tryNormalizeTargetName(raw)
  if (canonical === undefined) throw new Error(`desktop package: unsupported build host ${platform}-${arch}`)
  return canonical
}

/**
 * Repository-relative plugin package directories that ship inside the bundled
 * dsh runtime when explicitly selected via `DSH_DESKTOP_BUILTIN_BUNDLES`.
 * @returns Directory paths relative to the repository root.
 */
function pluginPackageDirectories(): readonly string[] {
  return globSync('plugins/*/*/package.json', { cwd: REPOSITORY_ROOT }).sort()
    .map(manifest => manifest.replaceAll('\\', '/').slice(0, -'/package.json'.length))
}

function externalPluginPackageDirectories(extraDir: string): readonly string[] {
  const manifests = globSync(['package.json', '*/package.json', '*/*/package.json'], { cwd: extraDir })
    .filter(path => !/(?:^|[\\/])(?:node_modules|\.desktop-build)(?:[\\/]|$)/u.test(path))
    .sort()
  const directories = new Set<string>()
  for (const manifest of manifests) {
    directories.add(manifest === 'package.json' ? extraDir : resolve(extraDir, dirname(manifest)))
  }
  return [...directories].sort()
}

/**
 * Parse the fixed-target packaging command line.
 * @param argv - Arguments after the script entry point.
 * @param hostPlatform - Build-host Node.js platform.
 * @param hostArch - Build-host Node.js architecture.
 * @returns The validated target and whether to emit an unpacked directory.
 */
export function parseDesktopPackageInvocation(
  argv: readonly string[],
  hostPlatform: NodeJS.Platform = process.platform,
  hostArch: string = process.arch,
): DesktopPackageInvocation {
  const { values, positionals } = parseArgs({
    // `pnpm run <script> -- --build-version x` forwards the separator itself, and the script's own
    // preset arguments come first, so it can land anywhere; parseArgs would read the rest as targets.
    args: argv.filter(argument => argument !== '--'),
    allowPositionals: true,
    options: {
      dir: { type: 'boolean', default: false },
      'prepare-only': { type: 'boolean', default: false },
      unsigned: { type: 'boolean', default: false },
      'self-signed': { type: 'boolean', default: false },
      check: { type: 'boolean', default: false },
      'base-only': { type: 'boolean', default: false },
      'base-bundle': { type: 'string' },
      'build-version': { type: 'string' },
      'tag-version': { type: 'boolean', default: false },
    },
  })
  if (positionals.length > 1) throw new Error('desktop package: expected at most one target')
  const name = positionals[0] ?? hostTargetName(hostPlatform, hostArch)
  const normalizedName = tryNormalizeTargetName(name)
  if (values['self-signed'] && values.unsigned) throw new Error('desktop package: cannot combine --self-signed and --unsigned')
  if (values['self-signed'] && normalizedName !== undefined && TARGETS[normalizedName].platform !== 'darwin') {
    throw new Error('desktop package: --self-signed requires macOS')
  }
  if (values['self-signed'] && normalizedName === undefined && !name.startsWith('mac-')) {
    throw new Error('desktop package: --self-signed requires macOS')
  }
  if (values.unsigned && (normalizedName === undefined || (TARGETS[normalizedName].platform !== 'win32' && TARGETS[normalizedName].platform !== 'linux'))) {
    throw new Error('desktop package: --unsigned requires Windows or Linux')
  }
  if (values.unsigned && values['prepare-only']) throw new Error('desktop package: --unsigned cannot use --prepare-only')
  const rawBaseBundle = values['base-bundle']
  const trimmedBaseBundle = rawBaseBundle?.trim()
  if (rawBaseBundle !== undefined && (trimmedBaseBundle === undefined || trimmedBaseBundle === '')) {
    throw new Error('desktop package: --base-bundle requires a value')
  }
  const baseBundle = trimmedBaseBundle === undefined ? undefined : resolveBaseBundleInputPath(trimmedBaseBundle)
  const requestedBuildVersion = values['build-version']?.trim()
  if (values['build-version'] !== undefined && (requestedBuildVersion === undefined || requestedBuildVersion === '')) {
    throw new Error('desktop package: --build-version requires a value')
  }
  const tagVersion = values['tag-version']
  if (tagVersion && (requestedBuildVersion === undefined || requestedBuildVersion === AUTOMATIC_BUILD_VERSION)) {
    throw new Error('desktop package: --tag-version requires an explicit SemVer --build-version')
  }
  return {
    target: resolveDesktopPackageTarget(name, hostPlatform, hostArch),
    directory: values.dir,
    prepareOnly: values['prepare-only'],
    unsigned: values.unsigned,
    selfSigned: values['self-signed'],
    check: values.check,
    baseOnly: values['base-only'],
    baseBundle,
    requestedBuildVersion,
    tagVersion,
  }
}

/**
 * Build the electron-builder command arguments for one validated target.
 * @param target - Supported release target.
 * @param directory - Whether to stop at an unpacked application directory.
 * @param artifact - Optional single artifact built from an existing signed application.
 * @returns Arguments that keep publishing under the separate validated upload command.
 */
export function desktopElectronBuilderArguments(
  target: DesktopPackageTarget,
  directory: boolean,
  artifact?: DesktopPrepackagedArtifact,
): readonly string[] {
  return [
    'exec',
    'electron-builder',
    '--config',
    'electron-builder.config.mjs',
    target.builderPlatform,
    ...(artifact === undefined ? [] : [artifact.format]),
    target.builderArch,
    '--publish',
    'never',
    ...(directory ? ['--dir'] : []),
    ...(artifact === undefined ? [] : [
      ...(target.platform === 'darwin' ? ['--config.mac.notarize=false'] : []),
      '--prepackaged', artifact.appPath,
      '--config.directories.output', artifact.output,
    ]),
  ]
}

function runPnpm(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = APP_ROOT,
  run?: ReturnType<typeof createPackagingRun>,
): Promise<void> {
  const pnpmEntry = process.env.npm_execpath
  if (pnpmEntry === undefined || pnpmEntry === '') {
    throw new Error('desktop package: invoke this script through a pnpm package command')
  }
  if (run !== undefined) return run.run(args.join(' '), process.execPath, [pnpmEntry, ...args], { cwd, env })
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [pnpmEntry, ...args], {
      cwd,
      env,
      stdio: 'inherit',
    })
    child.once('error', reject)
    child.once('close', (code, signal) => {
      if (code === 0) resolvePromise()
      else reject(new Error(`desktop package: pnpm ${args.join(' ')} exited with ${String(code ?? signal)}`))
    })
  })
}

/** 一次打包运行解析出的构建版本及其来源。 */
interface DesktopResolvedBuildVersion {
  readonly version: string
  /** 版本来自指向 HEAD 的 git 版本 tag；其余来源（manifest、显式参数、auto 编号）为 false。 */
  readonly fromVersionTag: boolean
}

/**
 * Resolve the version one run publishes from what its command line asked for.
 *
 * 无显式 `--build-version` 时版本由 git 决定，规则是"有变更提交才发新
 * 版本"：HEAD 已有版本 tag（上个版本后没有新提交）就直接沿用；没有则
 * 自上个版本 tag 后有了新提交，自动创建下一个 tag（无历史时从 1.0.9
 * 起步）。tag 来源的版本在创建任何 tag 之前先过发布门禁：内置
 * changelog.json 的最新条目必须是这个版本且文案已撰写，失败即中止，
 * 不留下孤儿 tag。`--check` 只报告将要创建的版本，不落任何 tag。
 * `--prepare-only` 只预置 runtime、不产出安装包，豁免 tag 与门禁并沿用
 * 产品版本。
 * @param invocation - Validated packaging request.
 * @param productVersion - Version the manifests declare.
 * @param environment - Release settings, which name the bucket automatic numbering reads.
 * @returns The resolved version and whether it came from a version tag.
 */
async function resolveRequestedBuildVersion(
  invocation: DesktopPackageInvocation,
  productVersion: string,
  environment: NodeJS.ProcessEnv,
): Promise<DesktopResolvedBuildVersion> {
  const requested = invocation.requestedBuildVersion
  if (invocation.tagVersion) {
    if (requested === undefined || requested === AUTOMATIC_BUILD_VERSION) {
      throw new Error('desktop package: --tag-version requires an explicit SemVer --build-version')
    }
    return { version: validateDesktopTagVersion(requested), fromVersionTag: true }
  }
  if (invocation.selfSigned && requested === undefined) return { version: productVersion, fromVersionTag: false }
  if (invocation.selfSigned && requested === AUTOMATIC_BUILD_VERSION) throw new Error('desktop package: self-signed builds require an explicit version instead of auto')
  if (requested === undefined) {
    if (invocation.prepareOnly) return { version: productVersion, fromVersionTag: false }
    const plan = planDesktopVersionTag({ repositoryRoot: REPOSITORY_ROOT })
    const version = plan.existing?.version ?? plan.next?.version
    if (version === undefined) throw new Error('desktop package: version tag plan is empty')
    // 发布门禁：必须在创建 tag 之前校验，失败不留下孤儿 tag。
    assertDesktopChangelogCoversVersion({ repositoryRoot: REPOSITORY_ROOT, version })
    const planned = plan.next
    if (plan.existing === undefined && planned !== undefined) {
      if (invocation.check) {
        process.stdout.write(`desktop package: would auto-tag ${planned.tag} on publish\n`)
      } else {
        createDesktopVersionTag({ repositoryRoot: REPOSITORY_ROOT })
        process.stdout.write(`desktop package: auto-tagged ${planned.tag}${
          planned.base === undefined ? ' (first release)' : ` after ${planned.base}`
        }; push it with: git push origin ${planned.tag}\n`)
      }
    }
    return { version, fromVersionTag: true }
  }
  if (requested !== AUTOMATIC_BUILD_VERSION) {
    return { version: validateDesktopBuildVersion(requested, productVersion), fromVersionTag: false }
  }
  const paths = desktopTargetBuildPaths(invocation.target.name)
  return {
    version: await suggestDesktopBuildVersion({
      productVersion, target: invocation.target.name, environment,
      // Unsigned builds land beside the signed output, so numbering has to read the directory this run writes.
      artifactsRoot: invocation.unsigned ? paths.unsignedArtifacts : paths.artifacts,
    }),
    fromVersionTag: false,
  }
}

async function main(): Promise<void> {
  const invocation = parseDesktopPackageInvocation(process.argv.slice(2))
  const { target } = invocation
  const loadedEnvironment = loadDesktopPackageEnvironment(target.platform, process.env, APP_ROOT, { selfSigned: invocation.selfSigned })
  const environment = invocation.baseOnly ? withBaseOnlyExtensionEnvironment(loadedEnvironment) : loadedEnvironment
  const productVersion = packageVersion(join(APP_ROOT, 'package.json'), 'desktop package')
  // Release settings come from the target dotenv file alone, so the version this run publishes is an
  // argument; the environment variable below only carries it to the child processes that build.
  const resolvedVersion = await resolveRequestedBuildVersion(invocation, productVersion, environment)
  const buildVersion = resolvedVersion.version
  gatewayPackageIdentity(environment, buildVersion)
  environment[DESKTOP_BUILD_VERSION_ENV] = buildVersion
  // 来源标记无条件管理：非 tag 路径必须清掉，否则 shell 残留的 tag 来源
  // 会让子进程对显式指定的版本跳过"扩展产品版本"校验。
  if (resolvedVersion.fromVersionTag) environment[DESKTOP_BUILD_VERSION_SOURCE_ENV] = DESKTOP_BUILD_VERSION_SOURCE_TAG
  else delete environment[DESKTOP_BUILD_VERSION_SOURCE_ENV]
  const baseBundle = invocation.baseBundle ?? environment[DESKTOP_BASE_BUNDLE_ENV]?.trim()
  if (invocation.check) {
    validateDesktopPackageEnvironment(environment, target, invocation)
    if (baseBundle !== undefined && baseBundle !== '') verifyDesktopBaseBundle(resolveBaseBundleInputPath(baseBundle), productVersion, target.name)
    await requireDesktopToolchain(target.platform, environment)
    process.stdout.write(`desktop package: ${target.name} would publish ${buildVersion}; local configuration and toolchain valid, signing and notarization were not attempted\n`)
    return
  }
  process.stdout.write(`desktop package: ${target.name} publishes ${buildVersion}${buildVersion === productVersion ? '' : ` for product version ${productVersion}`}\n`)
  const packaged = readDesktopBuildCommit(REPOSITORY_ROOT)
  Object.assign(environment, desktopBuildCommitEnvironment(packaged))
  const secrets = Object.entries(environment).filter(([name]) => /KEY|SECRET|TOKEN|PASSWORD|APPLE_ID/iu.test(name)).map(([, value]) => value ?? '')
  const run = createPackagingRun(join(APP_ROOT, '.desktop-build', 'packaging-runs'), {
    target: target.name, unsigned: invocation.unsigned, selfSigned: invocation.selfSigned,
    directory: invocation.directory, prepareOnly: invocation.prepareOnly,
    version: buildVersion, productVersion, node: process.version,
    commit: packaged.commit,
    dirty: packaged.dirty,
  }, { parallel: target.platform === 'darwin', secrets })
  console.log(`DESKTOP_PACKAGING_RECORD ${run.directory}`)
  const previousDirectory = process.env.DSH_DESKTOP_PACKAGING_RUN_DIR
  process.env.DSH_DESKTOP_PACKAGING_RUN_DIR = run.directory
  let success = false
  try {
    await packagingStep(run.directory, 'configuration', async () => { validateDesktopPackageEnvironment(environment, target, invocation) }, secrets)
    await packagingStep(run.directory, 'toolchain', () => requireDesktopToolchain(target.platform, environment), secrets)
    if (target.platform === 'darwin') {
      const settings = resolveMacOSPackageSettings(environment)
      recordPackagingEvent(run.directory, { type: 'macos-settings', packConcurrency: settings.packConcurrency,
        downloadProxyConfigured: settings.downloadProxy !== undefined,
        notarizationProxyConfigured: settings.notarizationProxy !== undefined })
      const signingKeychain = invocation.selfSigned ? withMacOSSelfSignedIdentity : withMacOSSigningKeychain
      await packagingStep(run.directory, 'macos-package', () => signingKeychain(environment,
        signingEnvironment => packageTarget(invocation, signingEnvironment, run)), secrets)
    } else if (target.platform === 'win32') {
      await packagingStep(run.directory, 'windows-package', () => packageTarget(invocation, environment, run), secrets)
    } else {
      await packagingStep(run.directory, 'linux-package', () => packageTarget(invocation, environment, run), secrets)
    }
    success = true
  } catch (error) {
    process.stderr.write(`${packagingErrorDetails(error, secrets)}\n`)
    process.stderr.write(`desktop package: failed; see ${run.directory}/events.jsonl\n`)
    process.exitCode = 1
  } finally {
    if (previousDirectory === undefined) delete process.env.DSH_DESKTOP_PACKAGING_RUN_DIR
    else process.env.DSH_DESKTOP_PACKAGING_RUN_DIR = previousDirectory
    run.finish(success)
  }
}

/**
 * Prepare one release only after its signing preflight, without publishing from the builder.
 * @param invocation Validated host, target and packaging mode.
 * @param environment File-owned release configuration.
 * @param run Persistent stage supervisor; required for signed Windows packaging and enabled for all release commands.
 * @returns Resolves after preparation or complete packaging; any failed stage prevents a release record.
 */
export async function packageTarget(
  invocation: DesktopPackageInvocation,
  environment: NodeJS.ProcessEnv,
  run: ReturnType<typeof createPackagingRun> | undefined,
): Promise<void> {
  const { target } = invocation
  const execute = (args: readonly string[], env: NodeJS.ProcessEnv, cwd: string = APP_ROOT) => runPnpm(args, env, cwd, run)
  const journal = target.platform === 'darwin' ? process.env.DSH_DESKTOP_PACKAGING_RUN_DIR : undefined
  const proxyEvent = (status: string) => { if (journal) recordPackagingEvent(journal, { type: 'notarization-proxy', status }) }
  const mac = target.platform === 'darwin' ? resolveMacOSPackageSettings(environment) : undefined
  const packArguments = mac === undefined ? [] : ['--concurrency', String(mac.packConcurrency)]
  const buildPaths = desktopTargetBuildPaths(target.name)
  const artifactsRoot = invocation.selfSigned ? buildPaths.selfSignedArtifacts : buildPaths.artifacts
  const releaseRecordPath = join(buildPaths.artifacts, desktopBuildRecordFilename(target.name))
  if (!invocation.prepareOnly && !invocation.unsigned && !invocation.selfSigned) {
    rmSync(releaseRecordPath, { force: true })
    rmSync(`${releaseRecordPath}.tmp`, { force: true })
  }
  const effectiveEnv = invocation.baseOnly ? withBaseOnlyExtensionEnvironment(environment) : environment
  const buildEnv = withoutDesktopLogUploadKey(withoutWindowsSigningEnvironment(withoutDesktopUploadCredentials(effectiveEnv)))
  const targetEnv: NodeJS.ProcessEnv = {
    ...buildEnv,
    DSH_DESKTOP_TARGET: target.name,
    DSH_DESKTOP_TARGET_PLATFORM: target.platform,
    DSH_DESKTOP_TARGET_ARCH: target.arch,
    ...(invocation.selfSigned ? { DSH_DESKTOP_MACOS_SELF_SIGNED: '1' } : {}),
  }
  const downloadEnv = macOSDownloadEnvironment(targetEnv, mac?.downloadProxy)
  const electronBuilderEnv = desktopElectronBuilderEnvironment(downloadEnv, invocation.unsigned)
  delete electronBuilderEnv.DSH_DESKTOP_PREBUILT_INSTALLER_UI
  if (!invocation.baseOnly && effectiveEnv[DESKTOP_LOG_UPLOAD_KEY_ENV] !== undefined) {
    electronBuilderEnv[DESKTOP_LOG_UPLOAD_KEY_ENV] = effectiveEnv[DESKTOP_LOG_UPLOAD_KEY_ENV]
  }
  for (const name of WINDOWS_SIGNING_ENV_NAMES) {
    if (!invocation.unsigned && effectiveEnv[name] !== undefined) electronBuilderEnv[name] = effectiveEnv[name]
  }
  const signPrimaryRuntime = target.platform === 'win32' && !invocation.unsigned && !invocation.prepareOnly
  const signedStage = async (stage: string, operation: () => Promise<void>): Promise<void> => {
    if (!signPrimaryRuntime) return operation()
    if (run === undefined) throw new Error('desktop package: signed Windows packaging requires a supervised run')
    const controller = new AbortController()
    const interrupted = (): void => controller.abort()
    const detach = (): void => {
      process.removeListener('SIGINT', interrupted)
      process.removeListener('SIGTERM', interrupted)
    }
    process.once('SIGINT', interrupted)
    process.once('SIGTERM', interrupted)
    try {
      const options = { stage, signal: controller.signal, record: (event: object): void => recordPackagingEvent(run.directory, event) }
      await withWindowsSigningStage(options, async () => {
        detach()
        await operation()
      })
    } finally { detach() }
  }
  if (signPrimaryRuntime) {
    if (run === undefined) throw new Error('desktop package: signed Windows packaging requires a supervised run')
    await signedStage('preflight', async () => {
      await prepareWindowsSignatureCacheDirectory(resolveWindowsSignatureCacheDirectory(environment))
      await run.run('preflight:windows-signing', process.execPath,
        ['--import', 'tsx/esm', join(APP_ROOT, 'scripts/windows-signing-preflight.ts')],
        { cwd: APP_ROOT, env: electronBuilderEnv, timeoutMs: 60_000 })
    })
  }
  const rawBaseBundle = invocation.baseBundle ?? effectiveEnv[DESKTOP_BASE_BUNDLE_ENV]?.trim()
  const baseBundle = rawBaseBundle !== undefined && rawBaseBundle !== '' ? resolveBaseBundleInputPath(rawBaseBundle) : undefined
  let hasPrebuiltRuntime = false
  if (baseBundle !== undefined) {
    const productVersion = packageVersion(join(APP_ROOT, 'package.json'), 'desktop package')
    const baseElectronArchive = join(buildPaths.downloads, `base-bundle-${target.name}-electron.zip`)
    const restored = restoreDesktopBaseBundle(baseBundle, {
      packedDsh: buildPaths.packedDsh,
      packedVendor: buildPaths.packedVendor,
      packedLandlock: buildPaths.packedLandlock,
      packedOverrides: buildPaths.packedOverrides,
      desktopLib: join(APP_ROOT, 'lib'),
      electronArchive: baseElectronArchive,
      runtime: buildPaths.runtime,
      win7Overlay: buildPaths.win7Overlay,
    }, productVersion, target.name)
    if (target.platform === 'win32' && restored.files.some(file => file.path === 'desktop-lib/installer-ui/window-frame.dll')) {
      const installer = join(buildPaths.root, 'installer-ui')
      rmSync(installer, { recursive: true, force: true })
      cpSync(join(APP_ROOT, 'lib', 'installer-ui'), installer, { recursive: true })
      electronBuilderEnv.DSH_DESKTOP_PREBUILT_INSTALLER_UI = '1'
    }
    const restoredWorkspaceDeps = restoreDesktopWorkspaceDependencyOutputs({
      repositoryRoot: REPOSITORY_ROOT,
      appRoot: APP_ROOT,
      packedDirectories: [
        buildPaths.packedDsh,
        buildPaths.packedVendor,
        buildPaths.packedLandlock,
      ],
    })
    hasPrebuiltRuntime = restored.target !== undefined
      && restored.files.some(file => file.path === 'electron/electron.zip')
      && restored.files.some(file => file.path.startsWith('runtime/'))
    if (hasPrebuiltRuntime) {
      rmSync(buildPaths.electron, { recursive: true, force: true })
      await extractZip(baseElectronArchive, { dir: buildPaths.electron })
      if (target.platform !== 'win32') {
        const nodeLauncherDest = join(buildPaths.runtime, 'primary-runtime', 'dependencies', 'node', 'bin', 'node')
        const nodeLauncherSrc = join(import.meta.dirname, 'node-launcher', 'node.sh')
        if (existsSync(nodeLauncherDest) && existsSync(nodeLauncherSrc)) {
          copyFileSync(nodeLauncherSrc, nodeLauncherDest)
          chmodSync(nodeLauncherDest, 0o755)
        }
      }
    }
    process.stdout.write(`desktop package: restored verified base bundle ${restored.version} (${String(restored.files.length)} files, ${String(restoredWorkspaceDeps.length)} desktop workspace dependencies) from ${baseBundle}\n`)
  } else {
    await execute(['run', 'build:official'], buildEnv, REPOSITORY_ROOT)
    await execute(['run', 'release:pack', '--family', 'dsh', '--out', buildPaths.packedDsh, ...packArguments], buildEnv, REPOSITORY_ROOT)
    await execute([
      '--dir',
      'apps/desktop-host',
      'pack',
      '--pack-destination',
      buildPaths.packedDsh,
    ], buildEnv, REPOSITORY_ROOT)
    await execute(['run', 'release:pack', '--family', 'vendor', '--out', buildPaths.packedVendor, ...packArguments], buildEnv, REPOSITORY_ROOT)
  }
  // Extension bundles and external plugins are included only when requested by
  // configuration (external plugin directory or DSH_DESKTOP_BUILTIN_BUNDLES);
  // base builds leave packedPlugins empty.
  rmSync(buildPaths.packedPlugins, { recursive: true, force: true })
  mkdirSync(buildPaths.packedPlugins, { recursive: true })
  if (!invocation.baseOnly) {
    const extraDir = effectiveEnv[DESKTOP_EXTRA_PLUGINS_DIR_ENV]?.trim()
    if (extraDir !== undefined && extraDir !== '') {
      if (existsSync(extraDir)) {
        for (const entry of readdirSync(extraDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          if (entry.isFile() && entry.name.endsWith('.tgz')) {
            copyFileSync(join(extraDir, entry.name), join(buildPaths.packedPlugins, entry.name))
          }
        }
      }
      for (const pluginPackage of externalPluginPackageDirectories(extraDir)) {
        await execute([
          '--dir',
          pluginPackage,
          'pack',
          '--pack-destination',
          buildPaths.packedPlugins,
        ], buildEnv, REPOSITORY_ROOT)
      }
    } else if (parseDesktopBuiltinBundles(effectiveEnv[DESKTOP_BUILTIN_BUNDLES_ENV]).length > 0) {
      for (const pluginPackage of pluginPackageDirectories()) {
        await execute([
          '--dir',
          pluginPackage,
          'pack',
          '--pack-destination',
          buildPaths.packedPlugins,
        ], buildEnv, REPOSITORY_ROOT)
      }
    }
  }
  if (baseBundle === undefined) {
    rmSync(buildPaths.packedLandlock, { recursive: true, force: true })
    mkdirSync(buildPaths.packedLandlock, { recursive: true })
    rmSync(buildPaths.packedOverrides, { recursive: true, force: true })
    mkdirSync(buildPaths.packedOverrides, { recursive: true })
    await execute(['--dir', 'native/system', 'run', 'build:ts'], buildEnv, REPOSITORY_ROOT)
    await execute([
      '--dir',
      'native/system/packages/entry',
      'pack',
      '--pack-destination',
      buildPaths.packedLandlock,
    ], buildEnv, REPOSITORY_ROOT)
  }
  if (!hasPrebuiltRuntime) {
    if (target.name === 'win7-ia32' || target.name === 'win7-x64') {
      const hasOverrides = existsSync(buildPaths.packedOverrides)
        && readdirSync(buildPaths.packedOverrides).some(file => file.endsWith('.tgz'))
      if (!hasOverrides) {
        await prepareWin7NodePtyOverride({
          target: target.name,
          outputDir: buildPaths.packedOverrides,
          cacheRoot: buildPaths.downloads,
          env: downloadEnv,
        })
      }
    }
    if (target.platform === 'linux') {
      const hasLinuxNative = existsSync(buildPaths.packedLandlock)
        && readdirSync(buildPaths.packedLandlock).some(file => file.includes(`linux-${target.arch}`) && file.endsWith('.tgz'))
      if (!hasLinuxNative) {
        await execute(['--dir', 'native/system', 'run', 'build:native'], buildEnv, REPOSITORY_ROOT)
        await execute([
          '--dir',
          `native/system/packages/linux-${target.arch}`,
          'pack',
          '--pack-destination',
          buildPaths.packedLandlock,
        ], buildEnv, REPOSITORY_ROOT)
      }
    }
    await execute(['run', 'prepare:runtime', ...(signPrimaryRuntime ? ['--defer-primary-runtime-smoke'] : [])], downloadEnv)
    if (isWin7Target(target.name) && effectiveEnv.DSH_WIN7_RUNTIME_OVERLAY === undefined) {
      await prepareWin7Overlay({
        target: target.name,
        outputDir: buildPaths.win7Overlay,
        cacheRoot: buildPaths.downloads,
        ucrtSource: join(buildPaths.runtime, 'pwsh'),
        env: downloadEnv,
      })
    }
  } else {
    if (!invocation.baseOnly) {
      const sidecarSource = resolveOaSidecarSource(effectiveEnv)
      if (sidecarSource !== undefined) {
        await prepareOaSidecar({
          target: target.name,
          payload: join(buildPaths.runtime, 'primary-runtime'),
          cache: buildPaths.downloads,
          source: sidecarSource,
          ...(effectiveEnv.DSH_DESKTOP_UPDATE_CHANNEL && effectiveEnv.DSH_DESKTOP_BUILD_COMMIT ? {
            shared: { root: join(buildPaths.root, 'shared-sidecar'), commit: effectiveEnv.DSH_DESKTOP_BUILD_COMMIT },
          } : {}),
        })
      }
    }
    if (!signPrimaryRuntime) {
      smokePrimaryRuntime(join(buildPaths.runtime, 'primary-runtime'), {
        DSH_DESKTOP_NODE_EXECUTABLE: resolveDesktopElectronExecutable(buildPaths.electron, target.platform),
      })
    }
  }
  if (signPrimaryRuntime) await execute(['run', 'sign:primary-runtime'], electronBuilderEnv)
  await execute(['run', 'prepare:packages'], targetEnv)
  await execute(['run', 'prepare:dsh', ...(signPrimaryRuntime ? ['--defer-runtime-smoke'] : [])], downloadEnv)
  if (signPrimaryRuntime) await execute(['run', 'sign:primary-runtime', '--dsh'], electronBuilderEnv)
  if (invocation.prepareOnly) return
  if (invocation.selfSigned) {
    await execute(desktopElectronBuilderArguments(target, true), electronBuilderEnv)
    await execute(['exec', 'tsx', 'scripts/smoke-packaged-runtime.ts'], targetEnv)
    if (!invocation.directory) {
      const appPath = join(artifactsRoot, target.arch === 'arm64' ? 'mac-arm64' : 'mac', `${DESKTOP_PRODUCT_NAME}.app`)
      for (const format of ['zip', 'dmg'] as const) {
        await execute(desktopElectronBuilderArguments(target, false, { format, appPath, output: artifactsRoot }), electronBuilderEnv)
      }
    }
  } else if (target.platform === 'darwin' && !invocation.directory) {
    if (target.arch === 'ia32') {
      throw new Error('desktop package: macOS targets do not support ia32')
    }
    const macArch = target.arch
    await execute([
      ...desktopElectronBuilderArguments(target, true),
      '--config.mac.notarize=false',
    ], electronBuilderEnv)
    await execute(['exec', 'tsx', 'scripts/smoke-packaged-runtime.ts'], targetEnv)
    await withMacOSNotarizationProxy(mac?.notarizationProxy, () => packageMacOSArtifacts({
      arch: macArch,
      // electron-builder named these artifacts after the published version, so locating them uses the same identifier.
      version: resolveDesktopBuildVersion(environment, packageVersion(join(APP_ROOT, 'package.json'), 'desktop package')),
      artifactsRoot: buildPaths.artifacts,
      environment: electronBuilderEnv,
    }, artifact => execute(desktopElectronBuilderArguments(target, false, artifact), electronBuilderEnv)), undefined, undefined, proxyEvent)
  } else if (target.platform === 'darwin') {
    await execute([...desktopElectronBuilderArguments(target, true), '--config.mac.notarize=false'], electronBuilderEnv)
    await execute(['exec', 'tsx', 'scripts/smoke-packaged-runtime.ts'], targetEnv)
    const appPath = join(buildPaths.artifacts, target.arch === 'arm64' ? 'mac-arm64' : 'mac', `${DESKTOP_PRODUCT_NAME}.app`)
    await withMacOSNotarizationProxy(mac?.notarizationProxy,
      () => notarizeMacOS({ appPath, ...resolveMacOSNotarizationEnvironment(environment) }), undefined, undefined, proxyEvent)
  } else {
    await signedStage('artifacts', () => execute(desktopElectronBuilderArguments(target, invocation.directory), electronBuilderEnv))
    await execute(['exec', 'tsx', 'scripts/smoke-packaged-runtime.ts', ...(invocation.unsigned ? ['--unsigned'] : [])], targetEnv)
  }
  if (!invocation.directory && !invocation.unsigned && !invocation.selfSigned) {
    writeReleaseRecord(target, electronBuilderEnv, buildPaths.artifacts)
  }
  if (journal) recordPackagingEvent(journal, { type: 'artifacts', directory: artifactsRoot })
}

if (process.argv[1] !== undefined && import.meta.filename === resolve(process.argv[1])) await main()
