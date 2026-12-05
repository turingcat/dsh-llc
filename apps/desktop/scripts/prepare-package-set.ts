/** Select and copy the local npm tarball closures that supply Desktop dsh and its private Host. */

import { createHash } from 'node:crypto'
import {
  constants,
  copyFileSync,
  existsSync,
  globSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import * as yaml from 'js-yaml'
import {
  DESKTOP_HOST_PACKAGE,
  DESKTOP_HOST_RUNTIME_FILES,
  DESKTOP_PACKAGES_DIR,
  DESKTOP_PACKAGE_SET_FILE,
  parseDesktopCorePackageSet,
  type DesktopCorePackageRecord,
} from '../src/core-package-set.ts'
import { capture } from '../../../scripts/release/process.ts'
import { tarballFiles } from '../../../scripts/release/tarball.ts'
import { resolveDesktopTargetBuildPaths } from './desktop-build-paths.mjs'
import { parseDesktopBuiltinBundles } from './desktop-extension-environment.mjs'

const DSH_PACKAGE = '@deepseek-ai/dsh'
const ROOT_PACKAGES = [DSH_PACKAGE, DESKTOP_HOST_PACKAGE] as const
const APP_ROOT = resolve(import.meta.dirname, '..')
const REPOSITORY_ROOT = resolve(APP_ROOT, '..', '..')

const REQUIRED_DEPENDENCY_SECTIONS = ['dependencies', 'peerDependencies'] as const
const OPTIONAL_DEPENDENCY_SECTION = 'optionalDependencies'

/** Packed package information needed to form the local Desktop closure. */
export interface PackedDesktopPackage {
  readonly tarball: string
  readonly manifest: Readonly<Record<string, unknown>>
}

function dependencyNames(manifest: Readonly<Record<string, unknown>>, section: string): string[] {
  const value = manifest[section]
  if (value === undefined) return []
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`desktop package set: ${String(manifest.name)} has invalid ${section}`)
  }
  return Object.keys(value).sort()
}

/**
 * Select workspace dependencies rooted at dsh, its private Host, and any configured extension bundles; npm resolves external packages.
 * Reads the repository workspace manifest and package manifests to distinguish required local packages from npm-resolved externals.
 * @param available - Packed packages indexed by package name.
 * @param extraRoots - Optional extra bundle or plugin package names whose packed closure must be included.
 * @returns Selected packages sorted by name.
 */
export function selectDesktopPackageClosure(
  available: ReadonlyMap<string, PackedDesktopPackage>,
  extraRoots: readonly string[] = [],
): PackedDesktopPackage[] {
  const workspace = yaml.load(readFileSync(join(REPOSITORY_ROOT, 'pnpm-workspace.yaml'), 'utf8')) as { packages: string[] }
  const workspaceNames = new Set(globSync(workspace.packages.map(pattern => `${pattern}/package.json`), { cwd: REPOSITORY_ROOT })
    .map(path => (JSON.parse(readFileSync(join(REPOSITORY_ROOT, path), 'utf8')) as { name: string }).name))
  const selected = new Map<string, PackedDesktopPackage>()
  const visit = (name: string): void => {
    if (selected.has(name)) return
    const packed = available.get(name)
    if (packed === undefined) throw new Error(`desktop package set: packed inputs omit required package ${name}`)
    selected.set(name, packed)
    for (const section of REQUIRED_DEPENDENCY_SECTIONS) {
      for (const dependency of dependencyNames(packed.manifest, section)) {
        if (available.has(dependency)) visit(dependency)
        else if (workspaceNames.has(dependency)) {
          throw new Error(`desktop package set: ${name} requires unpacked package ${dependency}`)
        }
      }
    }
    for (const dependency of dependencyNames(packed.manifest, OPTIONAL_DEPENDENCY_SECTION)) {
      if (available.has(dependency)) visit(dependency)
    }
  }
  for (const name of [...ROOT_PACKAGES, ...extraRoots]) {
    if (!available.has(name)) throw new Error(`desktop package set: packed inputs omit ${name}`)
    visit(name)
  }
  return [...selected.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([, packed]) => packed)
}

function packedManifest(tarball: string): Record<string, unknown> {
  const value: unknown = JSON.parse(capture('tar', ['-xOzf', tarball, 'package/package.json']))
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`desktop package set: ${tarball} has no package manifest`)
  }
  return value as Record<string, unknown>
}

function addPackedDirectory(
  available: Map<string, PackedDesktopPackage>,
  input: string,
  required: boolean,
  overrideNames?: Set<string>,
): void {
  if (!required && !existsSync(input)) return
  const tarballs = readdirSync(input).filter(file => file.endsWith('.tgz')).sort()
  if (tarballs.length === 0) {
    if (required) throw new Error(`desktop package set: ${input} contains no tarballs`)
    return
  }
  const seenLocal = new Set<string>()
  for (const file of tarballs) {
    const tarball = join(input, file)
    const manifest = packedManifest(tarball)
    const name = manifest.name
    if (typeof name !== 'string' || name === '') throw new Error(`desktop package set: ${tarball} has no package name`)
    if (seenLocal.has(name) || (overrideNames === undefined && available.has(name))) {
      throw new Error(`desktop package set: duplicate packed package ${name}`)
    }
    seenLocal.add(name)
    overrideNames?.add(name)
    available.set(name, { tarball, manifest })
  }
}

function packedPackages(
  inputs: readonly string[],
  optionalInputs: readonly string[] = [],
  overrideInputs: readonly string[] = [],
): { readonly available: Map<string, PackedDesktopPackage>; readonly overrideNames: readonly string[] } {
  const available = new Map<string, PackedDesktopPackage>()
  for (const input of inputs) addPackedDirectory(available, input, true)
  for (const input of optionalInputs) addPackedDirectory(available, input, false)
  const overrideNames = new Set<string>()
  for (const input of overrideInputs) addPackedDirectory(available, input, false, overrideNames)
  return { available, overrideNames: [...overrideNames].sort() }
}

/**
 * Require every private Host file used before the Desktop profile can pass its health check.
 * @param files - Tarball paths rooted at `package/`.
 * @returns Nothing.
 */
export function assertDesktopHostPackageFiles(files: readonly string[]): void {
  const available = new Set(files)
  const missing = DESKTOP_HOST_RUNTIME_FILES
    .map(file => `package/${file}`)
    .filter(file => !available.has(file))
  if (missing.length > 0) {
    throw new Error(`desktop package set: ${DESKTOP_HOST_PACKAGE} tarball omits required file(s): ${missing.join(', ')}`)
  }
}

/** Optional inputs and extra root packages for {@link prepareDesktopPackageSet}. */
export interface PrepareDesktopPackageSetOptions {
  /** Optional tarball directories ignored when absent or empty (e.g., extension plugins). */
  readonly optionalInputs?: readonly string[]
  /** Optional third-party override tarball directories (e.g., Win7 `node-pty`) forced into the package set. */
  readonly overrideInputs?: readonly string[]
  /** Extra bundle or plugin package names rooted alongside dsh and its Host. */
  readonly extraRoots?: readonly string[]
}

/**
 * Prepare a package set from release tarball directories.
 * @param inputs - Required directories that must each contain at least one packed tarball.
 * @param output - Destination package-set directory.
 * @param options - Optional tarball directories, override tarballs, and extra bundle roots.
 */
export function prepareDesktopPackageSet(
  inputs: readonly string[],
  output: string,
  options: PrepareDesktopPackageSetOptions = {},
): void {
  const { available, overrideNames } = packedPackages(inputs, options.optionalInputs, options.overrideInputs)
  const roots = [...(options.extraRoots ?? []), ...overrideNames]
  const selected = selectDesktopPackageClosure(available, roots)
  const host = selected.find(packed => packed.manifest.name === DESKTOP_HOST_PACKAGE)
  if (host === undefined) throw new Error(`desktop package set: selected closure omits ${DESKTOP_HOST_PACKAGE}`)
  assertDesktopHostPackageFiles(tarballFiles(host.tarball))
  rmSync(output, { recursive: true, force: true })
  const packageDir = join(output, DESKTOP_PACKAGES_DIR)
  mkdirSync(packageDir, { recursive: true })
  const records: DesktopCorePackageRecord[] = selected.map((packed) => {
    const name = packed.manifest.name
    const version = packed.manifest.version
    if (typeof name !== 'string' || typeof version !== 'string') {
      throw new Error(`desktop package set: ${packed.tarball} has no package identity`)
    }
    const file = basename(packed.tarball)
    const destination = join(packageDir, file)
    copyFileSync(packed.tarball, destination, constants.COPYFILE_EXCL)
    const body = readFileSync(destination)
    return {
      name,
      version,
      file,
      bytes: statSync(destination).size,
      integrity: `sha512-${createHash('sha512').update(body).digest('base64')}`,
    }
  })
  const packageSet = parseDesktopCorePackageSet({ schemaVersion: 1, packages: records })
  writeFileSync(join(output, DESKTOP_PACKAGE_SET_FILE), `${JSON.stringify(packageSet, undefined, 2)}\n`, { mode: 0o600 })
}

function main(): void {
  const buildPaths = resolveDesktopTargetBuildPaths()
  const defaultRequiredInputs = [
    buildPaths.packedDsh,
    buildPaths.packedVendor,
    buildPaths.packedLandlock,
  ]
  const defaultOptionalInputs = [buildPaths.packedPlugins]
  const defaultOverrideInputs = [buildPaths.packedOverrides]
  const { values } = parseArgs({
    options: {
      from: { type: 'string', multiple: true },
      'optional-from': { type: 'string', multiple: true },
      'override-from': { type: 'string', multiple: true },
      'extra-root': { type: 'string', multiple: true },
      out: { type: 'string' },
    },
    allowPositionals: false,
  })
  const inputs = (values.from ?? defaultRequiredInputs).map(path => resolve(REPOSITORY_ROOT, path))
  const optionalInputs = (values['optional-from'] ?? (values.from === undefined ? defaultOptionalInputs : []))
    .map(path => resolve(REPOSITORY_ROOT, path))
  const overrideInputs = (values['override-from'] ?? (values.from === undefined ? defaultOverrideInputs : []))
    .map(path => resolve(REPOSITORY_ROOT, path))
  const extraRoots = values['extra-root'] ?? parseDesktopBuiltinBundles(process.env.DSH_DESKTOP_BUILTIN_BUNDLES)
  const output = values.out === undefined ? buildPaths.packageSet : resolve(REPOSITORY_ROOT, values.out)
  prepareDesktopPackageSet(inputs, output, { optionalInputs, overrideInputs, extraRoots })
  console.log(`desktop package set: prepared ${output}`)
}

if (import.meta.main) main()
