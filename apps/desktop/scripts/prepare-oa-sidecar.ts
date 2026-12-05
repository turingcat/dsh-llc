/** Materialize the repository-owned OA worker and its hash-locked Python dependencies. */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { downloadPrimaryRuntimeAsset, unpackPrimaryRuntimeWheel } from '../../../scripts/primary-runtime/prepare.ts'
import {
  isCompatiblePrimaryRuntimeHost,
  parsePrimaryRuntime,
  workspaceDependencyPaths,
} from '../../../packages/skill/tool-workspace-dependencies/src/index.ts'

/** Locked downloadable Python wheel. */
interface Wheel {
  readonly url: string
  readonly sha256: string
}

/** Desktop-only dependency lock; Office libraries come from the shared interpreter payload. */
interface SidecarLock {
  readonly pythonPackages: Record<string, string>
  readonly wheels: readonly Wheel[]
  readonly targets: Record<string, readonly Wheel[]>
}

function buildArtifact(name: string): boolean {
  return name === '__pycache__' || name.endsWith('.egg-info')
}

/**
 * Hash executable source, protocol data and wheel records for payload replacement.
 * @param source - Repository-owned OA sidecar directory.
 * @returns Deterministic identity independent of build-directory placement.
 */
export function oaSidecarPayloadDigest(source: string): string {
  const hash = createHash('sha256')
  const add = (relative: string): void => {
    hash.update(relative).update('\0').update(readFileSync(join(source, relative))).update('\0')
  }
  const visit = (relative: string): void => {
    for (const entry of readdirSync(join(source, relative), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      if (buildArtifact(entry.name)) continue
      const child = `${relative}/${entry.name}`
      if (entry.isDirectory()) visit(child)
      else if (entry.isFile()) add(child)
      else throw new Error(`OA sidecar source must contain ordinary files: ${child}`)
    }
  }
  for (const file of ['run.py', 'check.py', 'runtime-lock.json']) add(file)
  for (const directory of ['src', 'docs']) visit(directory)
  return hash.digest('hex')
}

/**
 * Resolve the OA sidecar source directory when bundling is enabled and available.
 * Returning `undefined` skips OA sidecar preparation in base-only builds or repos without `python/oa-sidecar`.
 * @param environment - Build environment supplying optional `DSH_DESKTOP_OA_SIDECAR_DIR` (`'none'` opts out).
 * @param defaultSource - Repository-relative default sidecar source directory.
 * @returns Validated sidecar source directory, or `undefined` to skip sidecar preparation.
 */
export function resolveOaSidecarSource(
  environment: NodeJS.ProcessEnv = process.env,
  defaultSource: string = resolve(import.meta.dirname, '../../../python/oa-sidecar'),
): string | undefined {
  const configured = environment.DSH_DESKTOP_OA_SIDECAR_DIR?.trim()
  if (configured === 'none') return undefined
  if (configured !== undefined && configured !== '') {
    const directory = resolve(configured)
    if (!existsSync(join(directory, 'run.py')) || !existsSync(join(directory, 'runtime-lock.json'))) {
      throw new Error(`desktop oa-sidecar: DSH_DESKTOP_OA_SIDECAR_DIR (${directory}) must contain run.py and runtime-lock.json`)
    }
    return directory
  }
  return existsSync(join(defaultSource, 'run.py')) && existsSync(join(defaultSource, 'runtime-lock.json'))
    ? defaultSource
    : undefined
}

/**
 * Copy the OA worker beside the bundled interpreter and extract only verified wheels.
 * @param options - Target, primary payload and download cache; source defaults to this repository.
 * @returns Resolves after source, dependencies and updated payload identity are complete.
 */
export async function prepareOaSidecar(options: {
  readonly target: string
  readonly payload: string
  readonly cache: string
  readonly source?: string
}): Promise<void> {
  const source = options.source ?? resolve(import.meta.dirname, '../../../python/oa-sidecar')
  const lock = JSON.parse(readFileSync(join(source, 'runtime-lock.json'), 'utf8')) as SidecarLock
  const targetWheels = lock.targets[options.target]
  if (targetWheels === undefined) throw new Error(`missing OA sidecar wheel target: ${options.target}`)
  const destination = join(options.payload, 'oa-sidecar')
  rmSync(destination, { recursive: true, force: true })
  mkdirSync(destination, { recursive: true })
  for (const file of ['run.py', 'check.py', 'runtime-lock.json', 'src', 'docs']) {
    cpSync(join(source, file), join(destination, file), {
      recursive: true, filter: path => !path.split(/[\\/]/u).some(buildArtifact),
    })
  }
  const packages = join(destination, 'site-packages')
  mkdirSync(packages)
  mkdirSync(options.cache, { recursive: true })
  for (const wheel of [...lock.wheels, ...targetWheels]) {
    await unpackPrimaryRuntimeWheel(await downloadPrimaryRuntimeAsset(wheel.url, wheel.sha256, options.cache), packages)
  }
  const manifestFile = join(options.payload, 'runtime.json')
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as { payloadDigest: string }
  manifest.payloadDigest = createHash('sha256').update(manifest.payloadDigest).update(oaSidecarPayloadDigest(source)).digest('hex')
  writeFileSync(manifestFile, `${JSON.stringify(manifest, undefined, 2)}\n`)
}

/**
 * Execute the real bundled worker without access to development commands or credentials.
 * @param root - Final native primary runtime, after any required signing.
 * @param environment - Carrier-scrubbed subprocess environment.
 */
export function smokeOaSidecar(root: string, environment: NodeJS.ProcessEnv): void {
  const manifest = parsePrimaryRuntime(JSON.parse(readFileSync(join(root, 'runtime.json'), 'utf8')))
  if (!isCompatiblePrimaryRuntimeHost(manifest, process.platform, process.arch)) return
  const python = workspaceDependencyPaths(root, manifest).python
  const entry = join(root, 'oa-sidecar', 'run.py')
  execFileSync(python, ['-I', '-B', '-X', 'utf8', entry, '--self-check'], {
    encoding: 'utf8', timeout: 30_000, windowsHide: true,
    cwd: dirname(root), env: { ...environment, PATH: '', PYTHONPATH: '' },
  })
  const stdout = execFileSync(python, ['-I', '-B', '-X', 'utf8', entry, '--once'], {
    input: '{}\n', encoding: 'utf8', timeout: 30_000, windowsHide: true,
    cwd: dirname(root), env: { ...environment, PATH: '', PYTHONPATH: '' },
  })
  const response = JSON.parse(stdout) as { id: string; ok: boolean; error?: { code: string } }
  if (response.id !== '' || response.ok !== false || response.error?.code !== 'invalid_request') {
    throw new Error('bundled OA sidecar smoke returned an invalid protocol response')
  }
}
