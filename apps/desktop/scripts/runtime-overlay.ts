/**
 * Apply a prepared file overlay to the materialized Desktop runtime before its descriptor is written.
 *
 * Windows 7 payloads pin both their source content and the originals they replace. Every entry names
 * a regular file; directory payloads are expanded by the builder. Validation completes before writing.
 */

import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, writeFileSync, type Stats } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { dump, load } from 'js-yaml'

/** One regular file copied from an overlay-relative source to a runtime-relative destination. */
interface RuntimeOverlayEntry {
  readonly path: string
  readonly source: string
  readonly sha256: string
  /** SHA-256 the existing file must have; absent means the entry adds a path that must not exist yet. */
  readonly replaces?: string
}

/** `manifest.json` at the overlay root. */
interface RuntimeOverlayManifest {
  readonly schemaVersion: 1
  /** Exact versions of the packages whose files the entries replace, keyed by package name. */
  readonly pins?: Readonly<Record<string, string>>
  readonly entries: readonly RuntimeOverlayEntry[]
}

const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u
const SHA256 = /^[a-f\d]{64}$/u

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function portablePath(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.split('/').some(part =>
    part === '' || part === '.' || part === '..' || /[<>:"\\|?*\u0000-\u001f]/u.test(part)
    || /[. ]$/u.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))) {
    throw new Error(`runtime overlay: invalid ${label} ${JSON.stringify(value)}; use a portable relative file path`)
  }
}

function regularDirectory(path: string): string {
  const root = resolve(path)
  const stat = lstatSync(root)
  if (stat.isSymbolicLink()) throw new Error(`runtime overlay: symbolic link directory ${root}`)
  if (!stat.isDirectory()) throw new Error(`runtime overlay: ${root} is not a directory`)
  return root
}

function inspect(root: string, path: string, label: string): { full: string; stat: Stats | undefined } {
  const parts = path.split('/')
  let full = root
  let stat: Stats | undefined
  for (const [index, part] of parts.entries()) {
    full = join(full, part)
    stat = lstatSync(full, { throwIfNoEntry: false })
    if (stat?.isSymbolicLink()) throw new Error(`runtime overlay: ${label} ${path} contains a symbolic link: ${full}`)
    if (index < parts.length - 1 && stat !== undefined && !stat.isDirectory()) {
      throw new Error(`runtime overlay: ${label} ${path} has a parent that is not a directory: ${full}`)
    }
    if (stat === undefined) return { full: join(root, ...parts), stat }
  }
  return { full, stat }
}

function readManifest(overlay: string): RuntimeOverlayManifest {
  const { full, stat } = inspect(regularDirectory(overlay), 'manifest.json', 'manifest')
  if (stat === undefined || !stat.isFile()) throw new Error(`runtime overlay: ${overlay} manifest must be a regular file`)
  const manifest: unknown = JSON.parse(readFileSync(full, 'utf8'))
  if (!record(manifest) || manifest.schemaVersion !== 1 || !Array.isArray(manifest.entries)) {
    throw new Error(`runtime overlay: ${overlay} has no schemaVersion 1 manifest`)
  }
  const entries: RuntimeOverlayEntry[] = []
  const destinations: string[] = []
  for (const [index, entry] of manifest.entries.entries()) {
    if (!record(entry) || typeof entry.sha256 !== 'string' || !SHA256.test(entry.sha256)
      || (entry.replaces !== undefined && (typeof entry.replaces !== 'string' || !SHA256.test(entry.replaces)))) {
      throw new Error(`runtime overlay: invalid entry ${index}; sha256 and replaces must be lowercase SHA-256 digests`)
    }
    portablePath(entry.source, `entry ${index} source`)
    portablePath(entry.path, `entry ${index} path`)
    const destination = entry.path.toLowerCase()
    if (destinations.some(path => destination === path || destination.startsWith(`${path}/`) || path.startsWith(`${destination}/`))) {
      throw new Error(`runtime overlay: entry ${index} path ${entry.path} overlaps another destination`)
    }
    destinations.push(destination)
    entries.push({
      path: entry.path,
      source: entry.source,
      sha256: entry.sha256,
      ...(entry.replaces === undefined ? {} : { replaces: entry.replaces }),
    })
  }
  const pins: Record<string, string> = {}
  if (manifest.pins !== undefined) {
    if (!record(manifest.pins)) throw new Error('runtime overlay: invalid pins; expected a package/version mapping')
    for (const [name, version] of Object.entries(manifest.pins)) {
      if (!PACKAGE_NAME.test(name) || typeof version !== 'string' || !EXACT_VERSION.test(version)) {
        throw new Error(`runtime overlay: invalid pin ${JSON.stringify(name)}: ${JSON.stringify(version)}`)
      }
      Object.defineProperty(pins, name, { value: version, enumerable: true })
    }
  }
  return { schemaVersion: 1, entries, pins }
}

function sha256(content: Uint8Array): string {
  return createHash('sha256').update(content).digest('hex')
}

/**
 * Copy validated files into the runtime tree, refusing mismatched content and symbolic links.
 * The builder owns both trees during this call; concurrent filesystem mutation is unsupported.
 * @param overlay - Directory holding `manifest.json` and the entry sources.
 * @param runtimeRoot - Materialized Desktop runtime root.
 * @returns Runtime-relative paths written, in manifest order.
 */
export function applyRuntimeOverlay(overlay: string, runtimeRoot: string): string[] {
  const manifest = readManifest(overlay)
  const sourceRoot = regularDirectory(overlay)
  const destinationRoot = regularDirectory(runtimeRoot)
  const files: { path: string; target: string; content: Buffer; mode: number }[] = []
  for (const entry of manifest.entries) {
    const source = inspect(sourceRoot, entry.source, 'source')
    const target = inspect(destinationRoot, entry.path, 'path')
    if (source.stat === undefined) throw new Error(`runtime overlay: source ${entry.source} is missing`)
    if (!source.stat.isFile()) throw new Error(`runtime overlay: source ${entry.source} must be a regular file`)
    const content = readFileSync(source.full)
    const payloadDigest = sha256(content)
    if (payloadDigest !== entry.sha256) {
      throw new Error(`runtime overlay: source ${entry.source} has SHA-256 ${payloadDigest}, expected ${entry.sha256}`)
    }
    if (entry.replaces === undefined) {
      if (target.stat !== undefined) throw new Error(`runtime overlay: ${entry.path} already exists, but the entry adds a new path`)
    } else {
      if (target.stat === undefined || !target.stat.isFile()) {
        throw new Error(`runtime overlay: ${entry.path} is missing or is not a regular file; expected SHA-256 ${entry.replaces}`)
      }
      const actual = sha256(readFileSync(target.full))
      if (actual !== entry.replaces) {
        const prefix = `runtime overlay: ${entry.path} has SHA-256 ${actual}, expected ${entry.replaces}`
        throw new Error(`${prefix}; rebuild the overlay for this dependency version`)
      }
    }
    files.push({ path: entry.path, target: target.full, content, mode: source.stat.mode })
  }
  for (const file of files) {
    mkdirSync(dirname(file.target), { recursive: true })
    writeFileSync(file.target, file.content, { mode: file.mode })
  }
  return files.map(file => file.path)
}

/**
 * Add the overlay's version pins to the runtime project's pnpm overrides before its lockfile is resolved.
 * External dependencies otherwise resolve to whatever is newest in range on the day of packaging.
 * @param overlay - Directory holding `manifest.json`.
 * @param workspaceFile - The runtime project's `pnpm-workspace.yaml`.
 * @returns The pins added, keyed by package name.
 */
export function pinRuntimeOverlayVersions(overlay: string, workspaceFile: string): Record<string, string> {
  const pins = readManifest(overlay).pins ?? {}
  const workspace: unknown = load(readFileSync(workspaceFile, 'utf8')) ?? {}
  if (!record(workspace)) {
    throw new Error(`runtime overlay: ${workspaceFile} workspace and overrides must be mappings; override values must be strings`)
  }
  const overrides: Record<string, string> = {}
  if (workspace.overrides !== undefined) {
    if (!record(workspace.overrides)) {
      throw new Error(`runtime overlay: ${workspaceFile} workspace and overrides must be mappings; override values must be strings`)
    }
    for (const [name, value] of Object.entries(workspace.overrides)) {
      if (typeof value !== 'string') {
        throw new Error(`runtime overlay: ${workspaceFile} workspace and overrides must be mappings; override values must be strings`)
      }
      Object.defineProperty(overrides, name, { value, enumerable: true, configurable: true, writable: true })
    }
  }
  for (const [name, version] of Object.entries(pins)) {
    if (Object.hasOwn(overrides, name) && overrides[name] !== version) {
      throw new Error(`runtime overlay: pin ${name}@${version} conflicts with override ${JSON.stringify(overrides[name])}`)
    }
    Object.defineProperty(overrides, name, { value: version, enumerable: true, configurable: true, writable: true })
  }
  writeFileSync(workspaceFile, dump({ ...workspace, overrides }, { lineWidth: -1 }))
  return { ...pins }
}
