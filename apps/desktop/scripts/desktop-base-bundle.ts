/** Export, verify, and restore prebuilt Desktop base bundles for split-repository releases. */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type { DesktopAutoUpdateTarget } from './desktop-auto-update-environment.mjs'

/** Environment variable selecting a verified prebuilt base bundle archive or directory. */
export const DESKTOP_BASE_BUNDLE_ENV = 'DSH_DESKTOP_BASE_BUNDLE'

/** Manifest filename written inside the root of every base bundle. */
export const DESKTOP_BASE_BUNDLE_MANIFEST = 'base-bundle.json'

/** Current schema version for Desktop base bundle manifests. */
export const DESKTOP_BASE_BUNDLE_SCHEMA_VERSION = 1 as const

const ALLOWED_BUNDLE_PREFIXES = [
  'packed/dsh/',
  'packed/vendor/',
  'packed/landlock/',
  'packed/overrides/',
  'desktop-lib/',
  'electron/',
  'runtime/',
  'win7-overlay/',
] as const
const BUNDLE_TARGETS: readonly DesktopAutoUpdateTarget[] = [
  'mac-arm64',
  'mac-x64',
  'win-x64',
  'win7-ia32',
  'win7-x64',
  'kylin-x64',
  'kylin-arm64',
]
const BUNDLE_PLATFORMS = ['darwin', 'win32', 'linux'] as const
const BUNDLE_ARCHS = ['arm64', 'x64', 'ia32'] as const
const SHA256_PATTERN = /^[0-9a-f]{64}$/u
const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/u

/** One verified file entry inside a prebuilt Desktop base bundle. */
export interface DesktopBaseBundleFileRecord {
  /** Normalized POSIX path relative to the bundle root. */
  readonly path: string
  /** Exact file size in bytes. */
  readonly bytes: number
  /** Lowercase hexadecimal SHA-256 digest of the file bytes. */
  readonly sha256: string
  /** POSIX executable permission bit recorded when true on POSIX build hosts. */
  readonly executable?: boolean
}

/** Integrity-checked descriptor serialized as `base-bundle.json`. */
export interface DesktopBaseBundleManifest {
  /** Fixed manifest schema version (`1`). */
  readonly schemaVersion: 1
  /** Release version shared by `@deepseek-ai/dsh`, `@deepseek-ai/dsh-desktop-host`, and Electron. */
  readonly version: string
  /** Optional canonical target identifier when this archive includes target-specific prebuilts. */
  readonly target?: DesktopAutoUpdateTarget
  /** Optional operating system paired with a target-specific prebuilt bundle. */
  readonly platform?: 'darwin' | 'win32' | 'linux'
  /** Optional CPU architecture paired with a target-specific prebuilt bundle. */
  readonly arch?: 'arm64' | 'x64' | 'ia32'
  /** Optional Electron runtime version embedded in a target-specific prebuilt bundle. */
  readonly electronVersion?: string
  /** Optional Node.js version embedded in the target Electron runtime. */
  readonly nodeVersion?: string
  /** Optional Git commit hash recorded when exporting the base bundle. */
  readonly commit?: string
  /** Optional dirty-tree flag recorded when exporting the base bundle. */
  readonly dirty?: boolean
  /** Deterministically sorted file inventory covered by the bundle. */
  readonly files: readonly DesktopBaseBundleFileRecord[]
}

/** Repository build directories collected into a prebuilt base bundle. */
export interface DesktopBaseBundleSources {
  /** Packed `@deepseek-ai/dsh` family and host tarballs (`packed/dsh/`). */
  readonly packedDsh: string
  /** Packed `@deepseek-ai/cordis` vendor tarballs (`packed/vendor/`). */
  readonly packedVendor: string
  /** Packed `@deepseek-ai/node-addon-system` entry and optional native tarballs (`packed/landlock/`). */
  readonly packedLandlock: string
  /** Built Desktop shell outputs under `apps/desktop/lib/` (`desktop-lib/`). */
  readonly desktopLib: string
  /** Optional directory of target-specific third-party override tarballs (`packed/overrides/`). */
  readonly packedOverrides?: string
  /** Optional target Electron `.zip` archive (`electron/electron.zip`). */
  readonly electronArchive?: string
  /** Optional target runtime directory (`runtime/`). */
  readonly runtime?: string
  /** Optional prepared Windows 7 native runtime overlay (`win7-overlay/`). */
  readonly win7Overlay?: string
}

/** Local packaging directories populated when restoring a prebuilt base bundle. */
export interface DesktopBaseBundleDestinations {
  /** Destination for `packed/dsh/`. */
  readonly packedDsh: string
  /** Destination for `packed/vendor/`. */
  readonly packedVendor: string
  /** Destination for `packed/landlock/`. */
  readonly packedLandlock: string
  /** Destination for `desktop-lib/` (`apps/desktop/lib`). */
  readonly desktopLib: string
  /** Optional destination for `packed/overrides/` (cleared even when absent in core bundles). */
  readonly packedOverrides?: string
  /** Optional destination file path for `electron/electron.zip`. */
  readonly electronArchive?: string
  /** Optional destination directory for `runtime/`. */
  readonly runtime?: string
  /** Optional destination directory for `win7-overlay/`. */
  readonly win7Overlay?: string
}

function parseOptionalBundleTarget(value: unknown): DesktopAutoUpdateTarget | undefined {
  if (value === undefined) return undefined
  const matched = BUNDLE_TARGETS.find(item => item === value)
  if (matched === undefined) {
    throw new Error(`desktop base bundle: invalid manifest target ${JSON.stringify(value)}`)
  }
  return matched
}

function parseOptionalBundlePlatform(value: unknown): 'darwin' | 'win32' | 'linux' | undefined {
  if (value === undefined) return undefined
  const matched = BUNDLE_PLATFORMS.find(item => item === value)
  if (matched === undefined) {
    throw new Error(`desktop base bundle: invalid manifest platform ${JSON.stringify(value)}`)
  }
  return matched
}

function parseOptionalBundleArch(value: unknown): 'arm64' | 'x64' | 'ia32' | undefined {
  if (value === undefined) return undefined
  const matched = BUNDLE_ARCHS.find(item => item === value)
  if (matched === undefined) {
    throw new Error(`desktop base bundle: invalid manifest arch ${JSON.stringify(value)}`)
  }
  return matched
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function compareLexical(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function sha256File(path: string): { readonly bytes: number; readonly sha256: string } {
  const bytes = statSync(path).size
  const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex')
  return { bytes, sha256 }
}

function assertSafeRelativeBundlePath(rawPath: string): string {
  if (rawPath === '' || rawPath.includes('\0') || rawPath.includes('\\') || rawPath.startsWith('/') || WINDOWS_DRIVE_PREFIX.test(rawPath)) {
    throw new Error(`desktop base bundle: unsafe bundle path ${JSON.stringify(rawPath)}`)
  }
  const segments = rawPath.split('/')
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`desktop base bundle: invalid bundle path segments in ${JSON.stringify(rawPath)}`)
  }
  if (!ALLOWED_BUNDLE_PREFIXES.some(prefix => rawPath.startsWith(prefix))) {
    throw new Error(`desktop base bundle: unexpected bundle entry prefix for ${JSON.stringify(rawPath)}`)
  }
  return rawPath
}

function assertSafeArchiveMember(member: string): void {
  const cleaned = member.replace(/^\.\//u, '').replace(/\/+$/u, '')
  if (cleaned === '' || cleaned === '.') return
  if (cleaned.includes('\0') || cleaned.includes('\\') || cleaned.startsWith('/') || WINDOWS_DRIVE_PREFIX.test(cleaned)) {
    throw new Error(`desktop base bundle: unsafe archive member ${JSON.stringify(member)}`)
  }
  const segments = cleaned.split('/')
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`desktop base bundle: invalid archive traversal path ${JSON.stringify(member)}`)
  }
}

function collectFiles(root: string, prefix: string, files: DesktopBaseBundleFileRecord[]): void {
  if (!existsSync(root)) return
  const entries = readdirSync(root, { withFileTypes: true }).sort((left, right) => compareLexical(left.name, right.name))
  for (const entry of entries) {
    const fullPath = join(root, entry.name)
    const relativePath = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    const stats = lstatSync(fullPath)
    if (stats.isSymbolicLink()) {
      throw new Error(`desktop base bundle: symlinks are forbidden in bundle (${relativePath})`)
    }
    if (stats.isDirectory()) {
      collectFiles(fullPath, relativePath, files)
    } else if (stats.isFile()) {
      if (prefix === '' && entry.name === DESKTOP_BASE_BUNDLE_MANIFEST) continue
      const normalized = assertSafeRelativeBundlePath(relativePath)
      const digest = sha256File(fullPath)
      const executable = process.platform !== 'win32' && (stats.mode & 0o111) !== 0
      files.push({
        path: normalized,
        bytes: digest.bytes,
        sha256: digest.sha256,
        ...(executable ? { executable: true } : {}),
      })
    } else {
      throw new Error(`desktop base bundle: unsupported filesystem entry (${relativePath})`)
    }
  }
}

function assertArchivePath(bundlePath: string): boolean {
  return bundlePath.endsWith('.tar.gz') || bundlePath.endsWith('.tgz')
}

function extractArchiveToTempDir(archivePath: string, tempRoot: string): string {
  const localArchiveName = 'base-bundle.tar.gz'
  const localArchive = join(tempRoot, localArchiveName)
  copyFileSync(archivePath, localArchive)
  const listing = execFileSync('tar', ['-tzf', localArchiveName], {
    cwd: tempRoot,
    encoding: 'utf8',
    windowsHide: true,
  })
  for (const rawLine of listing.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line !== '') assertSafeArchiveMember(line)
  }
  const extracted = join(tempRoot, 'extracted')
  mkdirSync(extracted, { recursive: true })
  execFileSync('tar', ['-xzf', localArchiveName, '-C', 'extracted'], {
    cwd: tempRoot,
    windowsHide: true,
  })
  return extracted
}

function copyRequiredDirectory(
  source: string,
  destination: string,
  label: string,
  excludeTsBuildInfo = false,
  dereference = false,
): void {
  if (!existsSync(source) || !statSync(source).isDirectory()) {
    throw new Error(`desktop base bundle: missing ${label} directory at ${source}`)
  }
  rmSync(destination, { recursive: true, force: true })
  mkdirSync(dirname(destination), { recursive: true })
  cpSync(source, destination, {
    recursive: true,
    dereference,
    filter: entry => !(excludeTsBuildInfo && basename(entry).endsWith('.tsbuildinfo')),
  })
}

/**
 * Parse and validate a parsed `base-bundle.json` object against schema and required payload invariants.
 * @param value - Parsed JSON object from `base-bundle.json`.
 * @param expectedVersion - Optional expected Desktop/DSH version string.
 * @param expectedTarget - Optional expected canonical Desktop target identifier.
 * @returns Validated base bundle manifest.
 */
export function parseDesktopBaseBundleManifest(
  value: unknown,
  expectedVersion?: string,
  expectedTarget?: string,
): DesktopBaseBundleManifest {
  if (!isPlainRecord(value) || value.schemaVersion !== DESKTOP_BASE_BUNDLE_SCHEMA_VERSION) {
    throw new Error('desktop base bundle: invalid manifest schemaVersion')
  }
  if (typeof value.version !== 'string' || value.version.trim() === '') {
    throw new Error('desktop base bundle: manifest version must be a non-empty string')
  }
  if (expectedVersion !== undefined && value.version !== expectedVersion) {
    throw new Error(`desktop base bundle: bundle version ${value.version} does not match expected ${expectedVersion}`)
  }
  const target = parseOptionalBundleTarget(value.target)
  const platform = parseOptionalBundlePlatform(value.platform)
  const arch = parseOptionalBundleArch(value.arch)
  if (expectedTarget !== undefined && target !== undefined && target !== expectedTarget) {
    throw new Error(`desktop base bundle: bundle target ${target} does not match expected ${expectedTarget}`)
  }
  if (value.electronVersion !== undefined && (typeof value.electronVersion !== 'string' || value.electronVersion.trim() === '')) {
    throw new Error('desktop base bundle: manifest electronVersion must be a non-empty string when present')
  }
  if (value.nodeVersion !== undefined && (typeof value.nodeVersion !== 'string' || value.nodeVersion.trim() === '')) {
    throw new Error('desktop base bundle: manifest nodeVersion must be a non-empty string when present')
  }
  if (value.commit !== undefined && (typeof value.commit !== 'string' || value.commit.trim() === '')) {
    throw new Error('desktop base bundle: manifest commit must be a non-empty string when present')
  }
  if (value.dirty !== undefined && typeof value.dirty !== 'boolean') {
    throw new Error('desktop base bundle: manifest dirty flag must be a boolean when present')
  }
  if (!Array.isArray(value.files)) {
    throw new Error('desktop base bundle: manifest files must be an array')
  }

  const seenPaths = new Set<string>()
  const files: DesktopBaseBundleFileRecord[] = []
  let previousPath: string | undefined
  for (const entry of value.files) {
    if (
      !isPlainRecord(entry)
      || typeof entry.path !== 'string'
      || typeof entry.bytes !== 'number'
      || !Number.isSafeInteger(entry.bytes)
      || entry.bytes < 0
      || typeof entry.sha256 !== 'string'
      || !SHA256_PATTERN.test(entry.sha256)
      || (entry.executable !== undefined && typeof entry.executable !== 'boolean')
    ) {
      throw new Error('desktop base bundle: invalid file record in manifest')
    }
    const normalized = assertSafeRelativeBundlePath(entry.path)
    if (seenPaths.has(normalized)) {
      throw new Error(`desktop base bundle: duplicate file record ${normalized}`)
    }
    if (previousPath !== undefined && compareLexical(previousPath, normalized) >= 0) {
      throw new Error('desktop base bundle: manifest file records must be sorted lexicographically')
    }
    seenPaths.add(normalized)
    previousPath = normalized
    files.push({
      path: normalized,
      bytes: entry.bytes,
      sha256: entry.sha256,
      ...(entry.executable === true ? { executable: true } : {}),
    })
  }

  for (const requiredDir of ['packed/dsh/', 'packed/vendor/', 'packed/landlock/'] as const) {
    if (!files.some(file => file.path.startsWith(requiredDir) && file.path.endsWith('.tgz'))) {
      throw new Error(`desktop base bundle: manifest omits tarballs under ${requiredDir}`)
    }
  }
  for (const requiredDesktopFile of ['desktop-lib/main.js', 'desktop-lib/command-manager-entry.js'] as const) {
    if (!seenPaths.has(requiredDesktopFile)) {
      throw new Error(`desktop base bundle: manifest omits required artifact ${requiredDesktopFile}`)
    }
  }

  return {
    schemaVersion: DESKTOP_BASE_BUNDLE_SCHEMA_VERSION,
    version: value.version,
    ...(target === undefined ? {} : { target }),
    ...(platform === undefined ? {} : { platform }),
    ...(arch === undefined ? {} : { arch }),
    ...(typeof value.electronVersion === 'string' ? { electronVersion: value.electronVersion } : {}),
    ...(typeof value.nodeVersion === 'string' ? { nodeVersion: value.nodeVersion } : {}),
    ...(typeof value.commit === 'string' ? { commit: value.commit } : {}),
    ...(typeof value.dirty === 'boolean' ? { dirty: value.dirty } : {}),
    files,
  }
}

/**
 * Assemble a prebuilt Desktop base bundle directory and write its SHA-256 manifest.
 * @param sources - Directories containing prebuilt tarballs, `apps/desktop/lib`, and optional target prebuilts.
 * @param outputDir - Target directory populated with the base bundle payload and `base-bundle.json`.
 * @param metadata - Release version and optional target or Git commit metadata.
 * @returns Written and validated manifest.
 */
export function createDesktopBaseBundleDirectory(
  sources: DesktopBaseBundleSources,
  outputDir: string,
  metadata: {
    readonly version: string
    readonly commit?: string
    readonly dirty?: boolean
    readonly target?: DesktopAutoUpdateTarget
    readonly platform?: 'darwin' | 'win32' | 'linux'
    readonly arch?: 'arm64' | 'x64' | 'ia32'
    readonly electronVersion?: string
    readonly nodeVersion?: string
  },
): DesktopBaseBundleManifest {
  const targetDir = resolve(outputDir)
  rmSync(targetDir, { recursive: true, force: true })
  mkdirSync(targetDir, { recursive: true })

  copyRequiredDirectory(sources.packedDsh, join(targetDir, 'packed', 'dsh'), 'packed dsh')
  copyRequiredDirectory(sources.packedVendor, join(targetDir, 'packed', 'vendor'), 'packed vendor')
  copyRequiredDirectory(sources.packedLandlock, join(targetDir, 'packed', 'landlock'), 'packed landlock')
  copyRequiredDirectory(sources.desktopLib, join(targetDir, 'desktop-lib'), 'desktop lib', true)
  if (
    sources.packedOverrides !== undefined
    && existsSync(sources.packedOverrides)
    && statSync(sources.packedOverrides).isDirectory()
    && readdirSync(sources.packedOverrides).length > 0
  ) {
    copyRequiredDirectory(sources.packedOverrides, join(targetDir, 'packed', 'overrides'), 'packed overrides')
  }
  if (sources.electronArchive !== undefined) {
    if (!existsSync(sources.electronArchive) || !statSync(sources.electronArchive).isFile()) {
      throw new Error(`desktop base bundle: missing Electron archive at ${sources.electronArchive}`)
    }
    mkdirSync(join(targetDir, 'electron'), { recursive: true })
    copyFileSync(sources.electronArchive, join(targetDir, 'electron', 'electron.zip'))
  }
  if (sources.runtime !== undefined) {
    const runtimeDest = join(targetDir, 'runtime')
    copyRequiredDirectory(sources.runtime, runtimeDest, 'runtime', false, true)
    if (existsSync(join(runtimeDest, 'primary-runtime', 'dependencies', 'node', 'bin', 'electron-executable.path'))) {
      throw new Error('desktop base bundle: runtime must not contain host-specific electron-executable.path pointer')
    }
  }
  if (sources.win7Overlay !== undefined) {
    const overlayManifest = join(sources.win7Overlay, 'manifest.json')
    if (!existsSync(overlayManifest) || !statSync(overlayManifest).isFile()) {
      throw new Error(`desktop base bundle: missing win7-overlay manifest at ${overlayManifest}`)
    }
    copyRequiredDirectory(sources.win7Overlay, join(targetDir, 'win7-overlay'), 'win7 overlay', false, true)
  }

  const files: DesktopBaseBundleFileRecord[] = []
  collectFiles(targetDir, '', files)
  files.sort((left, right) => compareLexical(left.path, right.path))

  const manifest = parseDesktopBaseBundleManifest({
    schemaVersion: DESKTOP_BASE_BUNDLE_SCHEMA_VERSION,
    version: metadata.version,
    ...(metadata.target === undefined ? {} : { target: metadata.target }),
    ...(metadata.platform === undefined ? {} : { platform: metadata.platform }),
    ...(metadata.arch === undefined ? {} : { arch: metadata.arch }),
    ...(metadata.electronVersion === undefined ? {} : { electronVersion: metadata.electronVersion }),
    ...(metadata.nodeVersion === undefined ? {} : { nodeVersion: metadata.nodeVersion }),
    ...(metadata.commit === undefined ? {} : { commit: metadata.commit }),
    ...(metadata.dirty === undefined ? {} : { dirty: metadata.dirty }),
    files,
  }, metadata.version, metadata.target)

  writeFileSync(join(targetDir, DESKTOP_BASE_BUNDLE_MANIFEST), `${JSON.stringify(manifest, undefined, 2)}\n`, { mode: 0o600 })
  return manifest
}

/**
 * Package a verified base bundle directory into a `.tar.gz` archive without exposing drive colons to `tar`.
 * @param bundleDir - Directory containing `base-bundle.json` and bundle subdirectories.
 * @param archivePath - Destination `.tar.gz` or `.tgz` file path.
 * @returns Archive byte size and SHA-256 digest.
 */
export function packDesktopBaseBundleArchive(
  bundleDir: string,
  archivePath: string,
): { readonly bytes: number; readonly sha256: string } {
  const resolvedBundle = resolve(bundleDir)
  const resolvedArchive = resolve(archivePath)
  verifyDesktopBaseBundleDirectory(resolvedBundle)

  const outputDir = dirname(resolvedArchive)
  mkdirSync(outputDir, { recursive: true })
  const stageParent = mkdtempSync(join(outputDir, '.base-bundle-stage-'))
  try {
    const stageName = 'bundle'
    const stagedBundle = join(stageParent, stageName)
    cpSync(resolvedBundle, stagedBundle, { recursive: true })
    const tempArchiveName = 'archive.tar.gz'
    execFileSync('tar', ['-czf', tempArchiveName, '-C', stageName, '.'], {
      cwd: stageParent,
      windowsHide: true,
    })
    renameSync(join(stageParent, tempArchiveName), resolvedArchive)
    return sha256File(resolvedArchive)
  } finally {
    rmSync(stageParent, { recursive: true, force: true })
  }
}

/**
 * Verify a base bundle directory against `base-bundle.json`, checking every file's size, digest, and completeness.
 * @param bundleDir - Candidate base bundle directory.
 * @param expectedVersion - Optional expected version matching `manifest.version`.
 * @param expectedTarget - Optional expected target matching `manifest.target` when present.
 * @returns Verified base bundle manifest.
 */
export function verifyDesktopBaseBundleDirectory(
  bundleDir: string,
  expectedVersion?: string,
  expectedTarget?: string,
): DesktopBaseBundleManifest {
  const resolvedDir = resolve(bundleDir)
  if (!existsSync(resolvedDir) || !statSync(resolvedDir).isDirectory()) {
    throw new Error(`desktop base bundle: directory does not exist at ${resolvedDir}`)
  }
  const manifestPath = join(resolvedDir, DESKTOP_BASE_BUNDLE_MANIFEST)
  if (!existsSync(manifestPath) || lstatSync(manifestPath).isSymbolicLink() || !lstatSync(manifestPath).isFile()) {
    throw new Error(`desktop base bundle: missing ${DESKTOP_BASE_BUNDLE_MANIFEST} in ${resolvedDir}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    throw new Error(`desktop base bundle: failed to parse ${manifestPath}: ${String(error)}`)
  }
  const manifest = parseDesktopBaseBundleManifest(parsed, expectedVersion, expectedTarget)

  const actualFiles: DesktopBaseBundleFileRecord[] = []
  collectFiles(resolvedDir, '', actualFiles)
  actualFiles.sort((left, right) => compareLexical(left.path, right.path))

  if (actualFiles.length !== manifest.files.length) {
    throw new Error(
      `desktop base bundle: file inventory mismatch (expected ${String(manifest.files.length)}, found ${String(actualFiles.length)})`,
    )
  }
  for (let index = 0; index < manifest.files.length; index += 1) {
    const expected = manifest.files[index]
    const actual = actualFiles[index]
    if (expected === undefined || actual === undefined) {
      throw new Error('desktop base bundle: unexpected missing inventory entry')
    }
    if (expected.path !== actual.path) {
      throw new Error(`desktop base bundle: expected file ${expected.path}, found ${actual.path}`)
    }
    if (
      expected.bytes !== actual.bytes
      || expected.sha256 !== actual.sha256
      || (
        process.platform !== 'win32'
        && manifest.platform !== 'win32'
        && (expected.executable ?? false) !== (actual.executable ?? false)
      )
    ) {
      throw new Error(`desktop base bundle: integrity check failed for ${expected.path}`)
    }
  }
  return manifest
}

/**
 * Verify a base bundle provided either as a directory or as a `.tar.gz`/`.tgz` archive.
 * @param bundlePath - Path to the base bundle directory or `.tar.gz`/`.tgz` archive.
 * @param expectedVersion - Optional expected release version.
 * @param expectedTarget - Optional expected canonical Desktop target identifier.
 * @returns Verified base bundle manifest.
 */
export function verifyDesktopBaseBundle(
  bundlePath: string,
  expectedVersion?: string,
  expectedTarget?: string,
): DesktopBaseBundleManifest {
  const resolvedPath = resolve(bundlePath)
  if (!existsSync(resolvedPath)) {
    throw new Error(`desktop base bundle: bundle path does not exist: ${resolvedPath}`)
  }
  const stats = statSync(resolvedPath)
  if (stats.isDirectory()) {
    return verifyDesktopBaseBundleDirectory(resolvedPath, expectedVersion, expectedTarget)
  }
  if (!stats.isFile() || !assertArchivePath(resolvedPath)) {
    throw new Error(`desktop base bundle: expected a directory or .tar.gz/.tgz archive at ${resolvedPath}`)
  }
  const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-base-verify-'))
  try {
    const extracted = extractArchiveToTempDir(resolvedPath, tempRoot)
    return verifyDesktopBaseBundleDirectory(extracted, expectedVersion, expectedTarget)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

/**
 * Verify and restore a prebuilt base bundle into packaging target directories (`packed/*`, `apps/desktop/lib`, and target prebuilts).
 * @param bundlePath - Path to the verified base bundle directory or `.tar.gz`/`.tgz` archive.
 * @param destinations - Target directories receiving the packed tarballs, Desktop `lib/`, and optional runtime/Electron artifacts.
 * @param expectedVersion - Optional expected release version enforced during verification.
 * @param expectedTarget - Optional expected canonical Desktop target identifier enforced when present.
 * @returns Verified manifest restored into `destinations`.
 */
export function restoreDesktopBaseBundle(
  bundlePath: string,
  destinations: DesktopBaseBundleDestinations,
  expectedVersion?: string,
  expectedTarget?: string,
): DesktopBaseBundleManifest {
  const resolvedPath = resolve(bundlePath)
  if (!existsSync(resolvedPath)) {
    throw new Error(`desktop base bundle: bundle path does not exist: ${resolvedPath}`)
  }

  const restoreFromDirectory = (bundleDir: string): DesktopBaseBundleManifest => {
    const manifest = verifyDesktopBaseBundleDirectory(bundleDir, expectedVersion, expectedTarget)
    for (const [sourceRelative, destination, label] of [
      ['packed/dsh', destinations.packedDsh, 'packed dsh'],
      ['packed/vendor', destinations.packedVendor, 'packed vendor'],
      ['packed/landlock', destinations.packedLandlock, 'packed landlock'],
      ['desktop-lib', destinations.desktopLib, 'desktop lib'],
    ] as const) {
      const source = join(bundleDir, sourceRelative)
      rmSync(destination, { recursive: true, force: true })
      mkdirSync(dirname(destination), { recursive: true })
      cpSync(source, destination, { recursive: true })
      if (!existsSync(destination)) {
        throw new Error(`desktop base bundle: failed to restore ${label} to ${destination}`)
      }
    }
    if (destinations.packedOverrides !== undefined) {
      rmSync(destinations.packedOverrides, { recursive: true, force: true })
      mkdirSync(destinations.packedOverrides, { recursive: true })
      const overridesSource = join(bundleDir, 'packed', 'overrides')
      if (existsSync(overridesSource)) {
        cpSync(overridesSource, destinations.packedOverrides, { recursive: true })
      }
    }
    if (destinations.electronArchive !== undefined) {
      const electronSource = join(bundleDir, 'electron', 'electron.zip')
      if (existsSync(electronSource)) {
        mkdirSync(dirname(destinations.electronArchive), { recursive: true })
        copyFileSync(electronSource, destinations.electronArchive)
      }
    }
    if (destinations.runtime !== undefined) {
      const runtimeSource = join(bundleDir, 'runtime')
      if (existsSync(runtimeSource)) {
        rmSync(destinations.runtime, { recursive: true, force: true })
        mkdirSync(dirname(destinations.runtime), { recursive: true })
        cpSync(runtimeSource, destinations.runtime, { recursive: true, dereference: true })
      }
    }
    if (destinations.win7Overlay !== undefined) {
      rmSync(destinations.win7Overlay, { recursive: true, force: true })
      const overlaySource = join(bundleDir, 'win7-overlay')
      if (existsSync(overlaySource)) {
        mkdirSync(dirname(destinations.win7Overlay), { recursive: true })
        cpSync(overlaySource, destinations.win7Overlay, { recursive: true, dereference: true })
      }
    }
    for (const file of manifest.files) {
      if (file.path.startsWith('desktop-lib/')) {
        const rel = file.path.slice('desktop-lib/'.length)
        const restoredFile = join(destinations.desktopLib, ...rel.split('/'))
        if (!existsSync(restoredFile) || !lstatSync(restoredFile).isFile()) {
          throw new Error(`desktop base bundle: missing restored file ${restoredFile}`)
        }
        if (process.platform !== 'win32' && file.executable === true) chmodSync(restoredFile, 0o755)
      } else if (destinations.runtime !== undefined && file.path.startsWith('runtime/') && process.platform !== 'win32' && file.executable === true) {
        const rel = file.path.slice('runtime/'.length)
        const restoredFile = join(destinations.runtime, ...rel.split('/'))
        if (existsSync(restoredFile) && lstatSync(restoredFile).isFile()) chmodSync(restoredFile, 0o755)
      }
    }
    return manifest
  }

  const stats = statSync(resolvedPath)
  if (stats.isDirectory()) {
    return restoreFromDirectory(resolvedPath)
  }
  if (!stats.isFile() || !assertArchivePath(resolvedPath)) {
    throw new Error(`desktop base bundle: expected a directory or .tar.gz/.tgz archive at ${resolvedPath}`)
  }

  const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-base-restore-'))
  try {
    const extracted = extractArchiveToTempDir(resolvedPath, tempRoot)
    // Verify checksum integrity inside the extracted archive before mutating any destination directory.
    verifyDesktopBaseBundleDirectory(extracted, expectedVersion, expectedTarget)
    const manifest = restoreFromDirectory(extracted)
    for (const directory of [destinations.packedDsh, destinations.packedVendor, destinations.packedLandlock]) {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.tgz')) {
          const statsEntry = statSync(join(directory, entry.name))
          if (statsEntry.size === 0) {
            throw new Error(`desktop base bundle: restored tarball is empty: ${entry.name}`)
          }
        }
      }
    }
    return manifest
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
}
