/** Materialize the repository-owned OA worker and its hash-locked Python dependencies. */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { downloadPrimaryRuntimeAsset, unpackPrimaryRuntimeWheel } from '../../../scripts/primary-runtime/prepare.ts'
import {
  isCompatiblePrimaryRuntimeHost,
  parsePrimaryRuntime,
  workspaceDependencyPaths,
} from '../../../packages/skill/tool-workspace-dependencies/src/index.ts'
import { generateForwardDef, readPeStaticImports, renamePeImportDlls, type GeneratedForwardDef } from './pe-imports.ts'
import { inventoryDesktopRuntime } from '../src/runtime-tree.ts'
import { isWin7Target } from './win7-runtime.mjs'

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

const APP_ROOT = resolve(import.meta.dirname, '..')
const PYDANTIC_CORE_SHIM_DLLS = ['kernel32.dll', 'api-ms-win-core-synch-l1-2-0.dll', 'bcryptprimitives.dll'] as const
const PYDANTIC_CORE_IMPLEMENTED_SYMBOLS: Readonly<Record<string, string>> = {
  WaitOnAddress: 'DshWaitOnAddress',
  WakeByAddressSingle: 'DshWakeByAddressSingle',
  WakeByAddressAll: 'DshWakeByAddressAll',
  ProcessPrng: 'DshProcessPrng',
  GetSystemTimePreciseAsFileTime: 'DshGetSystemTimePreciseAsFileTime',
}
const UNSHIMMED_WIN8_FORWARDER = /=\s*(?:api-ms-win-core-synch-l1-2-0|bcryptprimitives)\./iu

/** Planned Win7 `.def` exports and PE import DLL renames for OA sidecar `pydantic_core`. */
export interface OaSidecarShimPlan {
  readonly def: GeneratedForwardDef
  readonly renames: Readonly<Record<string, string>>
}

/** Request passed to the Win7 shim compiler when materializing `dshpc.dll`. */
export interface OaSidecarShimCompileRequest {
  readonly name: 'dshpc'
  readonly arch: 'x64' | 'ia32'
  readonly defPath: string
  readonly outDir: string
}

/**
 * Inspect `pydantic_core` native extension PE imports and plan its Windows 7 `dshpc.dll` forwarder shim.
 * @param pydBytes - Original `_pydantic_core.*.pyd` image bytes.
 * @returns Generated `.def` table and DLL rename mapping to `dshpc.dll`.
 */
export function planOaSidecarPydanticCoreShim(pydBytes: Uint8Array): OaSidecarShimPlan {
  const imports = readPeStaticImports(pydBytes)
  const def = generateForwardDef({
    imports,
    library: 'dshpc',
    dlls: PYDANTIC_CORE_SHIM_DLLS,
    implemented: PYDANTIC_CORE_IMPLEMENTED_SYMBOLS,
  })
  if (UNSHIMMED_WIN8_FORWARDER.test(def.content)) {
    throw new Error('OA sidecar: pydantic_core imports an unshimmed Windows 8+ API from synch or bcryptprimitives')
  }
  const renames = Object.fromEntries(PYDANTIC_CORE_SHIM_DLLS.map(dll => [dll, 'dshpc.dll']))
  return { def, renames }
}

function defaultCompileOaSidecarShim(request: OaSidecarShimCompileRequest): void {
  if (process.platform !== 'win32') {
    throw new Error(`OA sidecar: compiling Win7 ${request.name}.dll requires a Windows build host`)
  }
  execFileSync('powershell.exe', [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    join(APP_ROOT, 'win7', 'scripts', 'build-shim.ps1'),
    '-Name',
    request.name,
    '-Arch',
    request.arch,
    '-Def',
    request.defPath,
    '-OutDir',
    request.outDir,
  ], { stdio: 'inherit', windowsHide: true })
}

function applyWin7PydanticCoreShim(options: {
  readonly target: 'win7-x64' | 'win7-ia32'
  readonly packages: string
  readonly lock: SidecarLock
  readonly compileShim: (request: OaSidecarShimCompileRequest) => void
}): string | undefined {
  const pydanticCoreDir = join(options.packages, 'pydantic_core')
  const requiresPydanticCore = Object.keys(options.lock.pythonPackages)
    .some(name => name.toLowerCase().replace(/[-_.]+/gu, '-') === 'pydantic-core')
  if (!requiresPydanticCore && !existsSync(pydanticCoreDir)) return undefined
  if (!existsSync(pydanticCoreDir)) {
    throw new Error(`OA sidecar: pydantic-core is locked but ${pydanticCoreDir} is missing`)
  }
  const pydMatches = readdirSync(pydanticCoreDir)
    .filter(name => name.startsWith('_pydantic_core') && name.endsWith('.pyd'))
    .sort()
  if (pydMatches.length !== 1) {
    throw new Error(`OA sidecar: expected 1 _pydantic_core.*.pyd under ${pydanticCoreDir}, found ${String(pydMatches.length)}`)
  }
  const pydPath = join(pydanticCoreDir, pydMatches[0]!)
  const origBytes = readFileSync(pydPath)
  const plan = planOaSidecarPydanticCoreShim(origBytes)
  const tempDir = mkdtempSync(join(tmpdir(), `dsh-oa-win7-shim-${options.target}-`))
  try {
    const defPath = join(tempDir, 'dshpc.def')
    writeFileSync(defPath, plan.def.content, 'ascii')
    options.compileShim({
      name: 'dshpc',
      arch: options.target === 'win7-ia32' ? 'ia32' : 'x64',
      defPath,
      outDir: pydanticCoreDir,
    })
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
  const dshpcDllPath = join(pydanticCoreDir, 'dshpc.dll')
  if (!existsSync(dshpcDllPath)) {
    throw new Error(`OA sidecar: compiled shim missing at ${dshpcDllPath}`)
  }
  const dllBytes = readFileSync(dshpcDllPath)
  if (dllBytes.byteLength === 0) {
    throw new Error(`OA sidecar: compiled shim is empty at ${dshpcDllPath}`)
  }
  const patched = renamePeImportDlls(origBytes, plan.renames)
  writeFileSync(pydPath, patched.bytes)
  const postImports = readPeStaticImports(patched.bytes)
  const remainingUnshimmed = postImports.filter(entry =>
    (PYDANTIC_CORE_SHIM_DLLS as readonly string[]).includes(entry.dll))
  if (remainingUnshimmed.length > 0 || !postImports.some(entry => entry.dll === 'dshpc.dll')) {
    throw new Error(`OA sidecar: Win7 PE import verification failed for ${pydPath}`)
  }
  return createHash('sha256')
    .update(plan.def.content)
    .update('\0')
    .update(patched.bytes)
    .update('\0')
    .update(dllBytes)
    .digest('hex')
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
  readonly compileShim?: (request: OaSidecarShimCompileRequest) => void
  /** Target-local unsigned staging directory and the packaging code revision. */
  readonly shared?: { root: string; commit: string }
}): Promise<void> {
  const source = options.source ?? resolve(import.meta.dirname, '../../../python/oa-sidecar')
  if (options.shared !== undefined) {
    const { shared, ...inputs } = options
    const key = createHash('sha256').update(JSON.stringify([
      shared.commit, options.target, oaSidecarPayloadDigest(source), readFileSync(join(options.payload, 'runtime.json'), 'utf8'),
    ])).digest('hex')
    const directory = join(shared.root, key)
    const staged = join(directory, 'payload')
    if (!existsSync(directory)) {
      mkdirSync(shared.root, { recursive: true })
      const temp = mkdtempSync(join(shared.root, 'stage-'))
      try {
        const payload = join(temp, 'payload')
        mkdirSync(payload)
        copyFileSync(join(inputs.payload, 'runtime.json'), join(payload, 'runtime.json'))
        await prepareOaSidecar({ ...inputs, payload })
        writeFileSync(join(temp, 'inventory.json'), JSON.stringify(inventoryDesktopRuntime(payload)))
        renameSync(temp, directory)
      } finally {
        rmSync(temp, { recursive: true, force: true })
      }
    } else {
      console.log('desktop package: reusing prepared OA sidecar', options.target, key)
    }
    if (JSON.stringify(inventoryDesktopRuntime(staged)) !== readFileSync(join(directory, 'inventory.json'), 'utf8')) {
      throw new Error('desktop package: prepared OA sidecar integrity mismatch')
    }
    rmSync(join(inputs.payload, 'oa-sidecar'), { recursive: true, force: true })
    cpSync(staged, inputs.payload, { recursive: true })
    return
  }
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
  let win7ShimDigest: string | undefined
  if (isWin7Target(options.target)) {
    win7ShimDigest = applyWin7PydanticCoreShim({
      target: options.target,
      packages,
      lock,
      compileShim: options.compileShim ?? defaultCompileOaSidecarShim,
    })
  }
  const manifestFile = join(options.payload, 'runtime.json')
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as { payloadDigest: string }
  const digest = createHash('sha256').update(manifest.payloadDigest).update(oaSidecarPayloadDigest(source))
  if (win7ShimDigest !== undefined) digest.update(win7ShimDigest)
  manifest.payloadDigest = digest.digest('hex')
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
