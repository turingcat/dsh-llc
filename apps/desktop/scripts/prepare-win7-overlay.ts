/**
 * Prepare Windows 7 native runtime overlays (`x64` and `ia32`) from locked npm tarballs,
 * Win7-targeted ripgrep, PE forwarder/shim DLLs, LibreOffice JS `rm` patches, and app-local UCRT.
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { load } from 'js-yaml'
import { resolveNpmRegistry } from './desktop-release-environment.mjs'
import { generateForwardDef, readPeStaticImports, renamePeImportDlls, type GeneratedForwardDef } from './pe-imports.ts'

const APP_ROOT = resolve(import.meta.dirname, '..')
const REPOSITORY_ROOT = resolve(APP_ROOT, '..', '..')
const WIN7_ROOT = join(APP_ROOT, 'win7')

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u
const LIBREOFFICE_FS_IMPORT = /^import \{([^}]*\brm\b[^}]*)\} from "node:fs\/promises";$/gmu

/** Supported Windows 7 Desktop targets handled by the native runtime overlay builder. */
export type Win7Target = 'win7-x64' | 'win7-ia32'

/** Locked npm package pin and SRI integrity string extracted from the repository lockfile. */
export interface Win7OverlayPackagePin {
  readonly name: string
  readonly version: string
  readonly integrity: string
}

/** Generated shim `.def` tables and DLL rename maps derived from reference PE imports. */
export interface Win7ShimPlan {
  readonly dshoDef: GeneratedForwardDef
  readonly dshoRenames: Readonly<Record<string, string>>
  readonly dshloDef?: GeneratedForwardDef
  readonly dshloRenames?: Readonly<Record<string, string>>
  readonly dshkfDef?: GeneratedForwardDef
  readonly dshkfRenames?: Readonly<Record<string, string>>
}

/** One entry written into `manifest.json` inside a prepared Win7 runtime overlay. */
export interface Win7OverlayManifestEntry {
  readonly path: string
  readonly source: string
  readonly sha256: string
  readonly replaces?: string
}

/** Root structure serialized to `manifest.json` inside a Win7 runtime overlay. */
export interface Win7OverlayManifest {
  readonly schemaVersion: 1
  readonly pins: Readonly<Record<string, string>>
  readonly entries: readonly Win7OverlayManifestEntry[]
}

/** Inputs for assembling a validated Win7 overlay from an extracted reference `node_modules` tree. */
export interface BuildWin7OverlayOptions {
  readonly target: Win7Target
  readonly referenceNodeModules: string
  readonly outputDir: string
  readonly ucrtSource: string
  readonly rgExePath: string
  readonly shimDlls: {
    readonly dshw7: string
    readonly dsho: string
    readonly dshlo?: string
    readonly dshkf?: string
  }
  readonly pins: Readonly<Record<string, string>>
  readonly helperSource?: string
}

/** Inputs for preparing a complete Win7 runtime overlay on a Windows build host. */
export interface PrepareWin7OverlayOptions {
  readonly target: Win7Target
  readonly outputDir: string
  readonly cacheRoot: string
  readonly ucrtSource: string
  readonly lockfilePath?: string
  readonly env?: NodeJS.ProcessEnv
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function targetArch(target: Win7Target): 'x64' | 'ia32' {
  return target === 'win7-ia32' ? 'ia32' : 'x64'
}

function overlayPackageNames(target: Win7Target): readonly string[] {
  const arch = targetArch(target)
  return [
    '@vscode/ripgrep',
    `@vscode/ripgrep-win32-${arch}`,
    'sharp',
    `@img/sharp-win32-${arch}`,
    '@deepseek-ai/libreoffice-kit',
    ...(target === 'win7-x64' ? ['@deepseek-ai/libreoffice-kit-win32-x64'] : []),
    'sherpa-onnx-node',
    `sherpa-onnx-win-${arch}`,
    ...(target === 'win7-ia32' ? ['koffi', '@koromix/koffi-win32-ia32'] : []),
  ]
}

/**
 * Resolve exact overlay dependency versions and SRI digests from the repository pnpm lockfile.
 * @param target - Windows 7 architecture target (`win7-x64` or `win7-ia32`).
 * @param lockfilePath - Path to `pnpm-lock.yaml`; defaults to the workspace root lockfile.
 * @returns Locked package versions and integrity digests in deterministic order.
 */
export function resolveWin7OverlayLockPins(
  target: Win7Target,
  lockfilePath: string = resolve(REPOSITORY_ROOT, 'pnpm-lock.yaml'),
): readonly Win7OverlayPackagePin[] {
  const parsed: unknown = load(readFileSync(lockfilePath, 'utf8'))
  if (!isPlainRecord(parsed) || !isPlainRecord(parsed.packages)) {
    throw new Error(`win7 overlay: invalid lockfile structure at ${lockfilePath}`)
  }
  const packages = parsed.packages
  const entries = Object.entries(packages)
  const pins: Win7OverlayPackagePin[] = []

  for (const name of overlayPackageNames(target)) {
    // The native-only kit has no 32-bit Windows engine. Pin the matching
    // WASM-capable JS sources for both overlay construction and installation.
    if (target === 'win7-ia32' && name === '@deepseek-ai/libreoffice-kit') {
      pins.push({
        name,
        version: '0.1.1',
        integrity: 'sha512-vML+3Nh/159k/TWuxLfZU1O39BA0m+/jybfySu9dJaTHR2oAi+hHWud6iRhBaCie5N6ADfo4DNHajBk52pmRog==',
      })
      continue
    }
    const prefix = `${name}@`
    const matches = new Map<string, string>()
    for (const [key, metadata] of entries) {
      if (!key.startsWith(prefix)) continue
      const suffix = key.slice(prefix.length)
      const version = suffix.split('(')[0] ?? ''
      if (!EXACT_VERSION.test(version)) continue
      if (!isPlainRecord(metadata) || !isPlainRecord(metadata.resolution) || typeof metadata.resolution.integrity !== 'string') {
        throw new Error(`win7 overlay: lockfile entry ${key} lacks resolution.integrity`)
      }
      const existing = matches.get(version)
      if (existing !== undefined && existing !== metadata.resolution.integrity) {
        throw new Error(`win7 overlay: conflicting integrity values for ${name}@${version} in ${lockfilePath}`)
      }
      matches.set(version, metadata.resolution.integrity)
    }
    if (matches.size !== 1) {
      throw new Error(`win7 overlay: expected 1 locked version for ${name} in ${lockfilePath}, found ${String(matches.size)}`)
    }
    const [matched] = [...matches.entries()]
    if (matched === undefined) {
      throw new Error(`win7 overlay: missing locked version for ${name}`)
    }
    const [version, integrity] = matched
    pins.push({ name, version, integrity })
  }
  return pins
}

/**
 * Rewrite `@deepseek-ai/libreoffice-kit` ESM sources so `rm` clears Windows read-only attributes.
 * @param source - Original JS source (`lib/index.js` or `lib/cli.js`).
 * @param helperSource - Optional inline helper override; defaults to `apps/desktop/win7/shim/libreoffice-kit-rm.js`.
 * @returns Patched JS source using the read-only-aware `rm` helper.
 */
export function patchLibreOfficeKitRmSource(source: string, helperSource?: string): string {
  const helper = (helperSource ?? readFileSync(join(WIN7_ROOT, 'shim', 'libreoffice-kit-rm.js'), 'utf8'))
    .replaceAll('\r\n', '\n')
    .trimEnd()
  const matches = source.match(LIBREOFFICE_FS_IMPORT) ?? []
  if (matches.length !== 1) {
    throw new Error(`win7 overlay: expected 1 node:fs/promises rm import anchor, found ${String(matches.length)}`)
  }
  return source.replace(LIBREOFFICE_FS_IMPORT, (_full, imports: string) => {
    const rewrittenImports = imports.replace(/\brm\b/u, 'rm as fsRm')
    return `import {${rewrittenImports}} from "node:fs/promises";\n${helper}`
  })
}

function resolveLibreOfficeKitWin32Exe(referenceNodeModules: string): { readonly filename: string; readonly fullPath: string } {
  const binDir = join(referenceNodeModules, '@deepseek-ai', 'libreoffice-kit-win32-x64', 'bin')
  for (const filename of ['dsoffice.exe', 'libreoffice-kit.exe'] as const) {
    const fullPath = join(binDir, filename)
    if (existsSync(fullPath)) {
      return { filename, fullPath }
    }
  }
  throw new Error(`win7 overlay: reference LibreOffice Kit executable missing under ${binDir} (expected dsoffice.exe or libreoffice-kit.exe)`)
}

/**
 * Inspect reference PE binaries to build forwarder `.def` tables and DLL rename maps for Win7 shims.
 * @param target - Windows 7 architecture target (`win7-x64` or `win7-ia32`).
 * @param referenceNodeModules - Extracted reference `node_modules` directory.
 * @returns Generated `.def` specs and DLL rename dictionaries for `dsho`, `dshlo` (`x64`), and `dshkf` (`ia32`).
 */
export function planWin7ShimDefs(target: Win7Target, referenceNodeModules: string): Win7ShimPlan {
  const arch = targetArch(target)
  const ortPath = join(referenceNodeModules, `sherpa-onnx-win-${arch}`, 'onnxruntime.dll')
  if (!existsSync(ortPath)) {
    throw new Error(`win7 overlay: reference ONNX Runtime DLL missing at ${ortPath}`)
  }
  const ortImports = readPeStaticImports(readFileSync(ortPath))
  const dshoDlls = ['kernel32.dll', 'dxgi.dll', 'api-ms-win-core-path-l1-1-0.dll'] as const
  const dshoDef = generateForwardDef({
    imports: ortImports,
    library: 'dsho',
    dlls: dshoDlls,
    implemented: {
      CreateFile2: 'DshCreateFile2',
      GetSystemTimePreciseAsFileTime: 'DshGetSystemTimePreciseAsFileTime',
      GetProcessMitigationPolicy: 'DshGetProcessMitigationPolicy',
      CreateDXGIFactory2: 'DshCreateDXGIFactory2',
      PathCchRemoveBackslash: 'DshPathCchRemoveBackslash',
      PathCchRemoveFileSpec: 'DshPathCchRemoveFileSpec',
    },
  })
  const dshoRenames = Object.fromEntries(dshoDlls.map(dll => [dll, 'dsho.dll']))

  if (target !== 'win7-x64') {
    const koffiPath = join(referenceNodeModules, '@koromix', 'koffi-win32-ia32', 'win32_ia32', 'koffi.node')
    if (!existsSync(koffiPath)) {
      throw new Error(`win7 overlay: reference Koffi addon missing at ${koffiPath}`)
    }
    const koffiImports = readPeStaticImports(readFileSync(koffiPath))
    const dshkfDef = generateForwardDef({
      imports: koffiImports,
      library: 'dshkf',
      dlls: ['kernel32.dll'],
      implemented: {
        GetSystemTimePreciseAsFileTime: 'DshGetSystemTimePreciseAsFileTime',
      },
    })
    const dshkfRenames = { 'kernel32.dll': 'dshkf.dll' }
    return { dshoDef, dshoRenames, dshkfDef, dshkfRenames }
  }

  const { fullPath: kitExePath } = resolveLibreOfficeKitWin32Exe(referenceNodeModules)
  const kitImports = readPeStaticImports(readFileSync(kitExePath))
  const importedDlls = new Set(kitImports.map(entry => entry.dll.toLowerCase()))
  const dshloDlls = [
    'kernel32.dll',
    'bcrypt.dll',
    ...(importedDlls.has('user32.dll') ? ['user32.dll'] : []),
  ]
  const dshloDef = generateForwardDef({
    imports: kitImports,
    library: 'dshlo',
    dlls: dshloDlls,
    implemented: {
      GetCurrentPackageFullName: 'DshGetCurrentPackageFullName',
      GetSystemTimePreciseAsFileTime: 'DshGetSystemTimePreciseAsFileTime',
      BCryptKeyDerivation: 'DshBCryptKeyDerivation',
    },
    optionalImplemented: {
      SetThreadDpiAwarenessContext: 'DshSetThreadDpiAwarenessContext',
    },
  })
  const dshloRenames = Object.fromEntries(dshloDlls.map(dll => [dll, 'dshlo.dll']))
  return { dshoDef, dshoRenames, dshloDef, dshloRenames }
}

function collectWin7UcrtFiles(ucrtDir: string): string[] {
  if (!existsSync(ucrtDir)) {
    throw new Error(`win7 overlay: UCRT source directory missing at ${ucrtDir}`)
  }
  const files = readdirSync(ucrtDir)
    .filter(name => name === 'ucrtbase.dll' || /^api-ms-win-crt-.*\.dll$/iu.test(name))
    .sort()
  if (files.length < 10 || !files.includes('ucrtbase.dll')) {
    throw new Error(`win7 overlay: UCRT set incomplete under ${ucrtDir}; expected ucrtbase.dll and api-ms-win-crt-*.dll`)
  }
  return files
}

function verifyRegularFile(filePath: string, label: string): string {
  const stats = lstatSync(filePath, { throwIfNoEntry: false })
  if (stats === undefined || stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`win7 overlay: missing regular ${label} file at ${filePath}`)
  }
  return filePath
}

/**
 * Assemble an immutable Win7 runtime overlay tree and signed-off `manifest.json` from reference inputs.
 * @param options - Target, reference packages directory, compiled shims/ripgrep, UCRT directory, and pins.
 * @returns Validated manifest written to `<outputDir>/manifest.json`.
 */
export function buildWin7OverlayFromReference(options: BuildWin7OverlayOptions): Win7OverlayManifest {
  const { target, referenceNodeModules, outputDir, ucrtSource, rgExePath, shimDlls, pins, helperSource } = options
  const arch = targetArch(target)
  const outRoot = resolve(outputDir)
  const filesRoot = join(outRoot, 'files')
  rmSync(outRoot, { recursive: true, force: true })
  mkdirSync(filesRoot, { recursive: true })

  const entries: Win7OverlayManifestEntry[] = []
  const stageBytes = (relativeSource: string, bytes: Uint8Array, runtimePath: string, replaces?: string): void => {
    const dest = join(outRoot, relativeSource)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, bytes)
    entries.push({
      path: runtimePath,
      source: relativeSource.replaceAll('\\', '/'),
      sha256: sha256Hex(bytes),
      ...(replaces === undefined ? {} : { replaces }),
    })
  }
  const stageFile = (fromPath: string, relativeSource: string, runtimePath: string, replaces?: string): void => {
    stageBytes(relativeSource, readFileSync(verifyRegularFile(fromPath, relativeSource)), runtimePath, replaces)
  }

  const shimPlan = planWin7ShimDefs(target, referenceNodeModules)

  // 1. Static CRT ripgrep for Windows 7.
  const refRg = verifyRegularFile(join(referenceNodeModules, `@vscode/ripgrep-win32-${arch}`, 'bin', 'rg.exe'), 'reference rg.exe')
  stageFile(rgExePath, 'files/ripgrep/rg.exe', `node_modules/@vscode/ripgrep-win32-${arch}/bin/rg.exe`, sha256Hex(readFileSync(refRg)))

  // 2. sharp (libvips-42.dll import rewrite + dshw7.dll).
  const refVips = verifyRegularFile(join(referenceNodeModules, `@img/sharp-win32-${arch}`, 'lib', 'libvips-42.dll'), 'reference libvips')
  const origVipsBytes = readFileSync(refVips)
  const patchedVips = renamePeImportDlls(origVipsBytes, {
    'api-ms-win-core-synch-l1-2-0.dll': 'dshw7.dll',
    'bcryptprimitives.dll': 'dshw7.dll',
  })
  stageBytes(
    'files/sharp/libvips-42.dll',
    patchedVips.bytes,
    `node_modules/@img/sharp-win32-${arch}/lib/libvips-42.dll`,
    sha256Hex(origVipsBytes),
  )
  stageFile(shimDlls.dshw7, 'files/sharp/dshw7.dll', `node_modules/@img/sharp-win32-${arch}/lib/dshw7.dll`)

  // 3. LibreOffice Kit JS read-only cleanup patch (shared across x64 & ia32).
  for (const scriptName of ['index.js', 'cli.js'] as const) {
    const origJs = verifyRegularFile(
      join(referenceNodeModules, '@deepseek-ai', 'libreoffice-kit', 'lib', scriptName),
      `libreoffice-kit/lib/${scriptName}`,
    )
    const origText = readFileSync(origJs, 'utf8')
    const patchedText = patchLibreOfficeKitRmSource(origText, helperSource)
    stageBytes(
      `files/libreoffice-kit-lib/${scriptName}`,
      Buffer.from(patchedText, 'utf8'),
      `node_modules/@deepseek-ai/libreoffice-kit/lib/${scriptName}`,
      sha256Hex(Buffer.from(origText, 'utf8')),
    )
  }

  // 4. LibreOffice Kit native helper (win7-x64 only; ia32 uses WASM).
  if (target === 'win7-x64') {
    if (shimDlls.dshlo === undefined || shimPlan.dshloRenames === undefined) {
      throw new Error('win7 overlay: win7-x64 requires dshlo.dll and dshlo rename plan')
    }
    const { filename: kitExeFilename, fullPath: kitExePath } = resolveLibreOfficeKitWin32Exe(referenceNodeModules)
    const refKitExe = verifyRegularFile(kitExePath, `reference ${kitExeFilename}`)
    const origKitBytes = readFileSync(refKitExe)
    const patchedKit = renamePeImportDlls(origKitBytes, shimPlan.dshloRenames)
    stageBytes(
      `files/libreoffice-kit/${kitExeFilename}`,
      patchedKit.bytes,
      `node_modules/@deepseek-ai/libreoffice-kit-win32-x64/bin/${kitExeFilename}`,
      sha256Hex(origKitBytes),
    )
    stageFile(
      shimDlls.dshlo,
      'files/libreoffice-kit/dshlo.dll',
      'node_modules/@deepseek-ai/libreoffice-kit-win32-x64/bin/dshlo.dll',
    )
  }

  // 5. sherpa-onnx ONNX Runtime import rewrite + dsho.dll.
  const refOrt = verifyRegularFile(join(referenceNodeModules, `sherpa-onnx-win-${arch}`, 'onnxruntime.dll'), 'reference onnxruntime.dll')
  const origOrtBytes = readFileSync(refOrt)
  const patchedOrt = renamePeImportDlls(origOrtBytes, shimPlan.dshoRenames)
  stageBytes(
    'files/sherpa-onnx/onnxruntime.dll',
    patchedOrt.bytes,
    `node_modules/sherpa-onnx-win-${arch}/onnxruntime.dll`,
    sha256Hex(origOrtBytes),
  )
  stageFile(shimDlls.dsho, 'files/sherpa-onnx/dsho.dll', `node_modules/sherpa-onnx-win-${arch}/dsho.dll`)

  // 5b. koffi win32_ia32 import rewrite + dshkf.dll (win7-ia32 imports GetSystemTimePreciseAsFileTime).
  if (target === 'win7-ia32') {
    if (shimDlls.dshkf === undefined || shimPlan.dshkfRenames === undefined) {
      throw new Error('win7 overlay: win7-ia32 requires dshkf.dll and dshkf rename plan')
    }
    const refKoffi = verifyRegularFile(
      join(referenceNodeModules, '@koromix', 'koffi-win32-ia32', 'win32_ia32', 'koffi.node'),
      'reference koffi.node',
    )
    const origKoffiBytes = readFileSync(refKoffi)
    const patchedKoffi = renamePeImportDlls(origKoffiBytes, shimPlan.dshkfRenames)
    stageBytes(
      'files/koffi/koffi.node',
      patchedKoffi.bytes,
      'node_modules/@koromix/koffi-win32-ia32/win32_ia32/koffi.node',
      sha256Hex(origKoffiBytes),
    )
    stageFile(
      shimDlls.dshkf,
      'files/koffi/dshkf.dll',
      'node_modules/@koromix/koffi-win32-ia32/win32_ia32/dshkf.dll',
    )
  }

  // 6. App-local Universal CRT DLLs copied into native addon directories missing Win10 API sets on Win7.
  const ucrtFiles = collectWin7UcrtFiles(ucrtSource)
  const ucrtStaged: { readonly name: string; readonly source: string; readonly sha256: string }[] = []
  for (const name of ucrtFiles) {
    const content = readFileSync(verifyRegularFile(join(ucrtSource, name), `UCRT ${name}`))
    const source = `files/ucrt/${name}`
    const dest = join(outRoot, source)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, content)
    ucrtStaged.push({ name, source, sha256: sha256Hex(content) })
  }

  const ucrtTargets = target === 'win7-x64'
    ? [
      '@img/sharp-win32-x64/lib',
      '@deepseek-ai/libreoffice-kit-win32-x64/bin',
      'node-pty/prebuilds/win32-x64',
      'node-pty/prebuilds/win32-x64/conpty',
    ]
    : [
      '@img/sharp-win32-ia32/lib',
      'node-pty/prebuilds/win32-ia32',
    ]

  for (const dir of ucrtTargets) {
    for (const file of ucrtStaged) {
      if (existsSync(join(referenceNodeModules, dir, file.name))) continue
      entries.push({
        path: `node_modules/${dir}/${file.name}`,
        source: file.source,
        sha256: file.sha256,
      })
    }
  }

  const manifest: Win7OverlayManifest = { schemaVersion: 1, pins, entries }
  writeFileSync(join(outRoot, 'manifest.json'), `${JSON.stringify(manifest, undefined, 2)}\n`, 'utf8')
  return manifest
}

function verifyTarballSri(bytes: Uint8Array, expected: string, url: string): void {
  const dash = expected.indexOf('-')
  if (dash <= 0) throw new Error(`win7 overlay: invalid SRI integrity string ${expected}`)
  const algorithm = expected.slice(0, dash)
  if (algorithm !== 'sha512' && algorithm !== 'sha256' && algorithm !== 'sha1') {
    throw new Error(`win7 overlay: unsupported SRI hash algorithm ${algorithm}`)
  }
  const actual = `${algorithm}-${createHash(algorithm).update(bytes).digest('base64')}`
  if (actual !== expected) {
    throw new Error(`win7 overlay: integrity mismatch for ${url}; expected ${expected}, received ${actual}`)
  }
}

async function downloadVerifiedPackageTarball(
  pin: Win7OverlayPackagePin,
  registry: string,
  cacheRoot: string,
): Promise<string> {
  mkdirSync(cacheRoot, { recursive: true })
  const safeFile = `${pin.name.replace(/^@/u, '').replace('/', '+')}-${pin.version}.tgz`
  const cachedPath = join(cacheRoot, safeFile)
  const baseRegistry = registry.replace(/\/+$/u, '')
  const unscoped = pin.name.includes('/') ? pin.name.slice(pin.name.indexOf('/') + 1) : pin.name
  const url = `${baseRegistry}/${pin.name}/-/${unscoped}-${pin.version}.tgz`

  try {
    const existing = readFileSync(cachedPath)
    verifyTarballSri(existing, pin.integrity, cachedPath)
    return cachedPath
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== undefined && code !== 'ENOENT') throw error
  }

  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(`win7 overlay: failed to download ${url} (${String(response.status)})`)
  }
  const bytes = Buffer.from(await response.arrayBuffer())
  verifyTarballSri(bytes, pin.integrity, url)
  const tempPath = `${cachedPath}.${String(process.pid)}.tmp`
  try {
    writeFileSync(tempPath, bytes)
    renameSync(tempPath, cachedPath)
  } catch (error) {
    rmSync(tempPath, { force: true })
    throw error
  }
  return cachedPath
}

/**
 * Extract an npm tarball (`package/` root) using a CWD-relative archive name so Windows GNU `tar`
 * never misinterprets drive letters or `@` characters as remote shell specifications.
 * @param tgzPath - Verified `.tgz` archive path on the local filesystem.
 * @param destinationDir - Destination directory receiving the stripped package contents.
 * @param stageRoot - Temporary staging directory owned by the caller for extraction.
 */
export function extractPackageTarball(tgzPath: string, destinationDir: string, stageRoot: string): void {
  const outDir = join(stageRoot, 'out')
  rmSync(stageRoot, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })
  try {
    copyFileSync(tgzPath, join(stageRoot, 'archive.tgz'))
    execFileSync('tar', ['-xzf', 'archive.tgz', '--strip-components=1', '-C', 'out'], {
      cwd: stageRoot,
      windowsHide: true,
    })
    rmSync(destinationDir, { recursive: true, force: true })
    mkdirSync(dirname(destinationDir), { recursive: true })
    renameSync(outDir, destinationDir)
  } finally {
    rmSync(stageRoot, { recursive: true, force: true })
  }
}

function runPowerShellScript(scriptPath: string, args: readonly string[]): void {
  execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args], {
    stdio: 'inherit',
    windowsHide: true,
  })
}

/**
 * Compile Win7 static ripgrep and compatibility shims on Windows and prepare a verified native overlay.
 * @param options - Target (`win7-x64` or `win7-ia32`), output directory, cache directory, and UCRT source.
 * @returns Prepared manifest written to `<outputDir>/manifest.json`.
 */
export async function prepareWin7Overlay(options: PrepareWin7OverlayOptions): Promise<Win7OverlayManifest> {
  if (process.platform !== 'win32') {
    throw new Error(`win7 overlay: compiling ${options.target} shims and ripgrep requires a Windows build host`)
  }
  const arch = targetArch(options.target)
  const pins = resolveWin7OverlayLockPins(options.target, options.lockfilePath)
  const registry = resolveNpmRegistry(options.env ?? process.env)
  const tarballCache = join(options.cacheRoot, 'win7-overlay-tarballs')
  const workDir = mkdtempSync(join(tmpdir(), `dsh-win7-overlay-${options.target}-`))

  try {
    const referenceNodeModules = join(workDir, 'reference', 'node_modules')
    const tarStageRoot = join(workDir, 'tar-stage')
    for (const pin of pins) {
      const tgzPath = await downloadVerifiedPackageTarball(pin, registry, tarballCache)
      const pkgDir = join(referenceNodeModules, ...pin.name.split('/'))
      extractPackageTarball(tgzPath, pkgDir, tarStageRoot)
    }

    const defsDir = join(workDir, 'defs')
    const shimsDir = join(workDir, 'shims')
    mkdirSync(defsDir, { recursive: true })
    mkdirSync(shimsDir, { recursive: true })

    const rgExePath = join(workDir, `rg-15.0.0-${options.target}.exe`)
    runPowerShellScript(join(WIN7_ROOT, 'scripts', 'build-ripgrep.ps1'), [
      '-Arch',
      arch,
      '-OutPath',
      rgExePath,
      '-CacheDir',
      join(options.cacheRoot, 'win7-ripgrep'),
    ])

    const shimPlan = planWin7ShimDefs(options.target, referenceNodeModules)
    const dshoDefPath = join(defsDir, 'dsho.def')
    writeFileSync(dshoDefPath, shimPlan.dshoDef.content, 'ascii')

    runPowerShellScript(join(WIN7_ROOT, 'scripts', 'build-shim.ps1'), [
      '-Name',
      'dshw7',
      '-Arch',
      arch,
      '-Def',
      join(WIN7_ROOT, 'shim', 'dshw7.def'),
      '-OutDir',
      shimsDir,
    ])
    runPowerShellScript(join(WIN7_ROOT, 'scripts', 'build-shim.ps1'), [
      '-Name',
      'dsho',
      '-Arch',
      arch,
      '-Def',
      dshoDefPath,
      '-OutDir',
      shimsDir,
    ])

    let dshloDllPath: string | undefined
    let dshkfDllPath: string | undefined
    if (options.target === 'win7-x64') {
      if (shimPlan.dshloDef === undefined) {
        throw new Error('win7 overlay: missing dshlo def plan for win7-x64')
      }
      const dshloDefPath = join(defsDir, 'dshlo.def')
      writeFileSync(dshloDefPath, shimPlan.dshloDef.content, 'ascii')
      runPowerShellScript(join(WIN7_ROOT, 'scripts', 'build-shim.ps1'), [
        '-Name',
        'dshlo',
        '-Arch',
        'x64',
        '-Def',
        dshloDefPath,
        '-OutDir',
        shimsDir,
      ])
      dshloDllPath = join(shimsDir, 'dshlo.dll')
    } else {
      if (shimPlan.dshkfDef === undefined) {
        throw new Error('win7 overlay: missing dshkf def plan for win7-ia32')
      }
      const dshkfDefPath = join(defsDir, 'dshkf.def')
      writeFileSync(dshkfDefPath, shimPlan.dshkfDef.content, 'ascii')
      runPowerShellScript(join(WIN7_ROOT, 'scripts', 'build-shim.ps1'), [
        '-Name',
        'dshkf',
        '-Arch',
        'ia32',
        '-Def',
        dshkfDefPath,
        '-OutDir',
        shimsDir,
      ])
      dshkfDllPath = join(shimsDir, 'dshkf.dll')
    }

    const pinVersions = Object.fromEntries(pins.map(pin => [pin.name, pin.version]))
    return buildWin7OverlayFromReference({
      target: options.target,
      referenceNodeModules,
      outputDir: options.outputDir,
      ucrtSource: options.ucrtSource,
      rgExePath,
      shimDlls: {
        dshw7: join(shimsDir, 'dshw7.dll'),
        dsho: join(shimsDir, 'dsho.dll'),
        ...(dshloDllPath === undefined ? {} : { dshlo: dshloDllPath }),
        ...(dshkfDllPath === undefined ? {} : { dshkf: dshkfDllPath }),
      },
      pins: pinVersions,
    })
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}
