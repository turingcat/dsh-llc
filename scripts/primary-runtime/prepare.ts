/** Prepare pinned, relocatable script interpreters without installing into the build host. */

import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { cp } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import extractZip from 'extract-zip'
import { x as extractTar } from 'tar'
import {
  isCompatiblePrimaryRuntimeHost,
  parsePrimaryRuntime,
  workspaceDependencyPaths,
  type PrimaryRuntimeManifest,
} from '../../packages/skill/tool-workspace-dependencies/src/index.ts'
import { prunePrimaryRuntimePythonTests } from './prune-python-tests.ts'
import lock from './lock.json' with { type: 'json' }

/** A locked interpreter and wheel target. */
export type PrimaryRuntimeTarget = keyof typeof lock.targets

interface LockWheel {
  readonly url: string
  readonly sha256: string
}

interface LockTargetEntry {
  readonly nodeArchive?: string
  readonly nodeSha256?: string
  readonly pythonTarget?: string
  readonly pythonUrl?: string
  readonly pythonVersion?: string
  readonly pythonArchiveFormat?: string
  readonly pythonSha256: string
  readonly pythonPackages?: Readonly<Record<string, string>>
  readonly wheels: readonly LockWheel[]
}

const TARGET_ALIASES: Record<string, PrimaryRuntimeTarget> = {
  'kylin-x64': 'linux-x64',
  'kylin-arm64': 'linux-arm64',
  'win10-x64': 'win-x64',
  'win-ia32': 'win7-ia32',
}

function lockTargetEntry(target: PrimaryRuntimeTarget, runtimeLock: typeof lock = lock): LockTargetEntry {
  return runtimeLock.targets[target]
}

/**
 * Resolve a Desktop or SDK target name (or alias) to the locked interpreter target key.
 * @param target - Target identifier or Desktop alias (e.g. `kylin-x64`, `win7-ia32`).
 * @param runtimeLock - Locked interpreter table.
 * @returns Matching key inside `lock.targets`.
 */
export function resolvePrimaryRuntimeLockTarget(
  target: string,
  runtimeLock: typeof lock = lock,
): PrimaryRuntimeTarget {
  const mapped = Object.hasOwn(TARGET_ALIASES, target) ? TARGET_ALIASES[target] ?? target : target
  if (!Object.hasOwn(runtimeLock.targets, mapped)) {
    throw new Error(`primary runtime: unsupported target ${target}`)
  }
  return mapped as PrimaryRuntimeTarget
}

/**
 * Resolve the locked Python version for a target, defaulting to the top-level version.
 * @param target - Locked target key.
 * @param runtimeLock - Locked interpreter table.
 * @returns Python semantic version string.
 */
export function targetPythonVersion(target: PrimaryRuntimeTarget, runtimeLock: typeof lock = lock): string {
  return lockTargetEntry(target, runtimeLock).pythonVersion ?? runtimeLock.pythonVersion
}

/**
 * Resolve the complete declared Python distribution map for a target.
 * @param target - Locked target key.
 * @param runtimeLock - Locked interpreter table.
 * @returns Merged distribution name-to-version map.
 */
export function targetPythonPackages(
  target: PrimaryRuntimeTarget,
  runtimeLock: typeof lock = lock,
): Record<string, string> {
  return {
    ...runtimeLock.pythonPackages,
    ...(lockTargetEntry(target, runtimeLock).pythonPackages ?? {}),
  }
}

/**
 * Enable `Lib/site-packages` and `site` initialization inside an extracted Windows embeddable Python `._pth` file.
 * @param pythonDir - Extracted embeddable Python root directory.
 */
export function patchEmbedPythonPth(pythonDir: string): void {
  const pthFiles = readdirSync(pythonDir).filter(name => /^python\d+\._pth$/u.test(name)).sort()
  if (pthFiles.length === 0) {
    throw new Error(`primary runtime: missing embeddable Python ._pth file in ${pythonDir}`)
  }
  for (const filename of pthFiles) {
    const filePath = join(pythonDir, filename)
    const lines = readFileSync(filePath, 'utf8').replaceAll('\r\n', '\n').split('\n')
    const updated: string[] = []
    let sawSitePackages = false
    let sawImportSite = false
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed === 'Lib/site-packages' || trimmed === 'Lib\\site-packages') sawSitePackages = true
      if (/^#?\s*import\s+site$/u.test(trimmed)) {
        if (!sawSitePackages) {
          updated.push('Lib/site-packages')
          sawSitePackages = true
        }
        updated.push('import site')
        sawImportSite = true
      } else {
        updated.push(line)
      }
    }
    if (!sawSitePackages) updated.push('Lib/site-packages')
    if (!sawImportSite) updated.push('import site')
    const body = updated.join('\n').replace(/\n+$/u, '')
    writeFileSync(filePath, `${body}\n`, 'utf8')
  }
}

/**
 * Download or reuse an archive only when its bytes match the release lock.
 * @param url - Locked archive URL.
 * @param sha256 - Expected SHA-256 digest.
 * @param cache - Download cache directory.
 * @returns Verified local archive path.
 */
export async function downloadPrimaryRuntimeAsset(url: string, sha256: string, cache: string, algorithm: 'sha256' | 'sha512' = 'sha256'): Promise<string> {
  const destination = join(cache, sha256)
  let bytes: Buffer
  try { bytes = readFileSync(destination) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const response = await fetch(url)
    if (!response.ok) throw new Error(`primary runtime download: ${String(response.status)} ${url}`)
    bytes = Buffer.from(await response.arrayBuffer())
  }
  if (createHash(algorithm).update(bytes).digest('hex') !== sha256) throw new Error(`primary runtime download: checksum mismatch for ${url}`)
  writeFileSync(destination, bytes)
  return destination
}

/** Pinned npm tarball, without dependency resolution or lifecycle scripts. */
export interface RuntimeNpmArchive {
  /** Exact published package name. */
  readonly name: string
  /** Exact published version. */
  readonly version: string
  /** Registry tarball URL. */
  readonly url: string
  /** npm SHA-512 integrity. */
  readonly integrity: string
}

/**
 * Download and unpack one locked npm package without running its scripts.
 * @param artifact - Published tarball identity and integrity.
 * @param destination - Empty package directory.
 * @param cache - Verified archive cache.
 * @returns Resolves after package identity validation.
 */
export async function downloadRuntimeNpmPackage(artifact: RuntimeNpmArchive, destination: string, cache: string): Promise<void> {
  if (!/^sha512-[A-Za-z0-9+/]+={0,2}$/u.test(artifact.integrity)) throw new Error(`runtime download: invalid integrity for ${artifact.name}`)
  const checksum = Buffer.from(artifact.integrity.slice(7), 'base64').toString('hex')
  const archive = await downloadPrimaryRuntimeAsset(artifact.url, checksum, cache, 'sha512')
  mkdirSync(destination, { recursive: true })
  await extractTar({ file: archive, cwd: destination, strip: 1 })
  const installed = JSON.parse(readFileSync(join(destination, 'package.json'), 'utf8')) as { name?: string; version?: string }
  if (installed.name !== artifact.name || installed.version !== artifact.version) throw new Error(`runtime download: package identity mismatch for ${artifact.name}`)
}

/**
 * Prepare the locked standalone Node independently of Python and pnpm.
 * @param target - Target interpreter platform.
 * @param destination - Directory receiving bin/node and LICENSE.
 * @param cache - Verified archive cache.
 * @returns Resolves after extracting the interpreter.
 */
export async function downloadNodeRuntime(target: PrimaryRuntimeTarget, destination: string, cache: string): Promise<void> {
  const artifact = lockTargetEntry(target, lock)
  if (!artifact.nodeArchive || !artifact.nodeSha256) throw new Error(`primary runtime: no standalone Node for ${target}`)
  const filename = `node-v${lock.nodeVersion}-${artifact.nodeArchive}`
  const archive = await downloadPrimaryRuntimeAsset(`https://nodejs.org/dist/v${lock.nodeVersion}/${filename}`, artifact.nodeSha256, cache)
  const staging = mkdtempSync(join(tmpdir(), 'dsh-node-'))
  try {
    if (target.startsWith('win-')) await extractZip(archive, { dir: staging })
    else await extractTar({ file: archive, cwd: staging })
    const source = join(staging, filename.replace(/\.(?:zip|tar\.gz)$/u, ''))
    mkdirSync(join(destination, 'bin'), { recursive: true })
    cpSync(join(source, ...(target.startsWith('win-') ? ['node.exe'] : ['bin', 'node'])),
      join(destination, 'bin', target.startsWith('win-') ? 'node.exe' : 'node'))
    cpSync(join(source, 'LICENSE'), join(destination, 'LICENSE'))
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

async function pythonArchive(target: PrimaryRuntimeTarget, cache: string, runtimeLock: typeof lock = lock): Promise<string> {
  const artifact = lockTargetEntry(target, runtimeLock)
  if (artifact.pythonUrl !== undefined) {
    return downloadPrimaryRuntimeAsset(artifact.pythonUrl, artifact.pythonSha256, cache)
  }
  if (artifact.pythonTarget === undefined) {
    throw new Error(`primary runtime: target ${target} must specify pythonTarget or pythonUrl`)
  }
  const version = targetPythonVersion(target, runtimeLock)
  const filename = `cpython-${version}+${runtimeLock.pythonRelease}-${artifact.pythonTarget}-install_only_stripped.tar.gz`
  return downloadPrimaryRuntimeAsset(`https://github.com/astral-sh/python-build-standalone/releases/download/${runtimeLock.pythonRelease}/${encodeURIComponent(filename)}`, artifact.pythonSha256, cache)
}

/**
 * Identify the inputs that assemble one target's payload, excluding unrelated target locks.
 * @param target - Runtime target (or Desktop alias) whose archives are installed.
 * @param runtimeLock - Locked interpreter and wheel inputs.
 * @param pnpmVersion - Package-manager version copied into the payload.
 * @param electronNodeVersion - When reusing Electron's bundled Node runtime, its Node version.
 * @param win7UcrtDigest - Content digest of bundled Win7 app-local UCRT DLLs when injected.
 * @returns SHA-256 payload identity for installation reuse.
 */
export function primaryRuntimePayloadDigest(
  target: string,
  runtimeLock: typeof lock,
  pnpmVersion: string | undefined,
  electronNodeVersion?: string,
  win7UcrtDigest?: string,
): string {
  const resolvedTarget = resolvePrimaryRuntimeLockTarget(target, runtimeLock)
  const artifact = lockTargetEntry(resolvedTarget, runtimeLock)
  const pythonVersion = targetPythonVersion(resolvedTarget, runtimeLock)
  const pythonPackages = targetPythonPackages(resolvedTarget, runtimeLock)
  const { pythonRelease, wheels } = runtimeLock
  const nodeVersion = pnpmVersion === undefined
    ? undefined
    : electronNodeVersion ?? runtimeLock.nodeVersion
  const nodeRuntime = pnpmVersion === undefined
    ? undefined
    : electronNodeVersion !== undefined ? 'electron' : undefined
  // Identity preserves key order within the selected target, wheel records and distribution map, plus wheel-entry order.
  // Bump format when extraction or assembly changes payload bytes without changing locked inputs.
  return createHash('sha256').update(JSON.stringify({
    format: 4,
    target: resolvedTarget,
    pythonVersion,
    pythonRelease,
    nodeVersion,
    ...(nodeRuntime === undefined ? {} : { nodeRuntime }),
    artifact,
    wheels,
    pythonPackages,
    pnpm: pnpmVersion,
    ...(win7UcrtDigest === undefined ? {} : { win7UcrtDigest }),
  })).digest('hex')
}

function listWin7UcrtFiles(ucrtDir: string): string[] {
  const files = readdirSync(ucrtDir)
    .filter(name => name === 'ucrtbase.dll' || /^api-ms-win-crt-.*\.dll$/iu.test(name))
    .sort()
  if (files.length < 10 || !files.includes('ucrtbase.dll')) {
    throw new Error(`primary runtime: UCRT set incomplete under ${ucrtDir}; expected ucrtbase.dll and api-ms-win-crt-*.dll`)
  }
  return files
}

/**
 * Compute a host-path-independent content digest for the Win7 app-local Universal CRT DLL set.
 * @param ucrtSource - Directory containing `ucrtbase.dll` and `api-ms-win-crt-*.dll`.
 * @returns Lowercase hexadecimal SHA-256 digest covering filenames and bytes.
 */
export function win7UcrtContentDigest(ucrtSource: string): string {
  const ucrtDir = resolve(ucrtSource)
  const hash = createHash('sha256')
  for (const name of listWin7UcrtFiles(ucrtDir)) {
    const fileHash = createHash('sha256').update(readFileSync(join(ucrtDir, name))).digest('hex')
    hash.update(`${name}:${fileHash}\n`)
  }
  return hash.digest('hex')
}

/**
 * Copy app-local Universal CRT DLLs into each directory hosting Windows 7 Python/native binaries.
 * @param ucrtSource - Directory containing `ucrtbase.dll` and `api-ms-win-crt-*.dll`.
 * @param destinations - Target directories requiring local UCRT copies.
 */
export function copyWin7Ucrt(ucrtSource: string, destinations: readonly string[]): void {
  const ucrtDir = resolve(ucrtSource)
  const files = listWin7UcrtFiles(ucrtDir)
  for (const destination of destinations) {
    mkdirSync(destination, { recursive: true })
    for (const name of files) {
      copyFileSync(join(ucrtDir, name), join(destination, name))
    }
  }
}

/**
 * Unpack a locked library wheel, retaining auxiliary scripts in its distribution data directory.
 * @param archive - Hash-verified wheel archive.
 * @param destination - Absolute site-packages directory.
 * @returns Resolves after extraction without command wrappers; rejects other wheel installation schemes.
 */
export async function unpackPrimaryRuntimeWheel(archive: string, destination: string): Promise<void> {
  await extractZip(archive, {
    dir: destination,
    onEntry: (entry) => {
      const [directory, scheme] = entry.fileName.split('/')
      if (directory?.endsWith('.data') && scheme !== '' && scheme !== 'scripts') {
        throw new Error(`primary runtime: wheel requires unsupported installation paths: ${entry.fileName}`)
      }
    },
  })
}

/**
 * Copy the skill package's complete asset tree to ordinary filesystem resources.
 * @param source - The package's assets directory.
 * @param destination - External Office skill resource directory.
 * @returns Resolves after replacing the external assets with the complete package tree.
 */
export async function prepareOfficeSkillAssets(source: string, destination: string): Promise<void> {
  rmSync(destination, { recursive: true, force: true })
  await cp(source, destination, { recursive: true, dereference: true })
}

/** Optional Electron-reusing Node launcher inputs provided by Desktop packaging. */
export interface ElectronNodeRuntimeOptions {
  /** Node.js version embedded inside the target Electron distribution. */
  readonly version: string
  /** Prebuilt Windows `node.exe` or POSIX `node.sh` launcher copied to `dependencies/node/bin/node(.exe)`. */
  readonly launcherSource: string
}

/** Build-only inputs shared by Desktop and SDK carriers. */
export interface PreparePrimaryRuntimeOptions {
  /** Target (or Desktop alias) whose archives and wheels are downloaded. */
  readonly target: string
  /** Resource directory receiving primary-runtime/ and office-skills/. */
  readonly output: string
  /** SHA-256-addressed archive cache. */
  readonly cache: string
  /** Carrier release recorded in the legacy desktopVersion manifest field. */
  readonly version: string
  /** Omit Node.js and pnpm for carriers providing only Python. */
  readonly pythonOnly?: boolean
  /** Reuse Electron's bundled Node runtime (`ELECTRON_RUN_AS_NODE=1`) instead of downloading standalone Node.js. */
  readonly electronNode?: ElectronNodeRuntimeOptions
  /** Optional locked runtime descriptor override for offline verification. */
  readonly runtimeLock?: typeof lock
  /** Optional Windows 7 app-local Universal CRT source directory (`ucrtbase.dll` + `api-ms-win-crt-*.dll`). */
  readonly win7UcrtSource?: string
}

/**
 * Materialize locked interpreters, libraries and Office resources without executing target code.
 * @param options - Explicit target and carrier-owned output locations.
 * @returns Resolves after the complete payload and skills have been copied to the output directory.
 */
export async function preparePrimaryRuntime(options: PreparePrimaryRuntimeOptions): Promise<void> {
  const runtimeLock = options.runtimeLock ?? lock
  const target = resolvePrimaryRuntimeLockTarget(options.target, runtimeLock)
  const win7UcrtDigest = options.win7UcrtSource === undefined
    ? undefined
    : win7UcrtContentDigest(options.win7UcrtSource)
  const paths = { runtime: resolve(options.output), downloads: resolve(options.cache) }
  const artifact = lockTargetEntry(target, runtimeLock)
  const platform = target.startsWith('win') ? 'win32' : target.startsWith('linux-') ? 'linux' : 'darwin'
  const arch = target.endsWith('-ia32') ? 'ia32' : target.endsWith('-arm64') ? 'arm64' : 'x64'
  const pythonVersion = targetPythonVersion(target, runtimeLock)
  const pythonPackages = targetPythonPackages(target, runtimeLock)
  mkdirSync(paths.runtime, { recursive: true })
  mkdirSync(paths.downloads, { recursive: true })
  const staging = mkdtempSync(join(tmpdir(), 'dsh-primary-'))
  try {
    const output = join(staging, 'payload')
    const dependencies = join(output, 'dependencies')
    mkdirSync(dependencies, { recursive: true })
    let pnpmVersion: string | undefined
    if (!options.pythonOnly) {
      const nodeBinDir = join(dependencies, 'node', 'bin')
      const nodeModulesDir = join(dependencies, 'node', 'node_modules')
      mkdirSync(nodeBinDir, { recursive: true })
      mkdirSync(nodeModulesDir, { recursive: true })
      writeFileSync(join(nodeModulesDir, 'README.txt'), 'Reserved for bundled Node packages. pnpm uses its default installation directories.\n')
      const nodeExecutable = join(nodeBinDir, platform === 'win32' ? 'node.exe' : 'node')
      if (options.electronNode !== undefined) {
        cpSync(options.electronNode.launcherSource, nodeExecutable)
        if (platform !== 'win32') chmodSync(nodeExecutable, 0o755)
      } else {
        if (artifact.nodeArchive === undefined || artifact.nodeSha256 === undefined) {
          throw new Error(`primary runtime: target ${target} requires electronNode or --python-only`)
        }
        const nodeFilename = `node-v${runtimeLock.nodeVersion}-${artifact.nodeArchive}`
        const nodeArchive = await downloadPrimaryRuntimeAsset(`https://nodejs.org/dist/v${runtimeLock.nodeVersion}/${nodeFilename}`, artifact.nodeSha256, paths.downloads)
        const unpackedNode = join(staging, 'node')
        mkdirSync(unpackedNode)
        if (platform === 'win32') await extractZip(nodeArchive, { dir: unpackedNode })
        else await extractTar({ file: nodeArchive, cwd: unpackedNode })
        const nodeSource = join(unpackedNode, nodeFilename.replace(/\.(?:zip|tar\.gz)$/u, ''))
        cpSync(join(nodeSource, ...(platform === 'win32' ? ['node.exe'] : ['bin', 'node'])), nodeExecutable)
        cpSync(join(nodeSource, 'LICENSE'), join(dependencies, 'node', 'LICENSE'))
      }
      const require = createRequire(import.meta.url)
      const pnpmManifest = require.resolve('pnpm')
      pnpmVersion = (JSON.parse(readFileSync(pnpmManifest, 'utf8')) as { version: string }).version
      await cp(dirname(pnpmManifest), join(dependencies, 'pnpm'), { recursive: true, dereference: true })
    }

    const pythonFile = await pythonArchive(target, paths.downloads, runtimeLock)
    if (artifact.pythonArchiveFormat === 'embed-zip') {
      const pythonRoot = join(dependencies, 'python')
      mkdirSync(pythonRoot, { recursive: true })
      await extractZip(pythonFile, { dir: pythonRoot })
      mkdirSync(join(pythonRoot, 'Lib', 'site-packages'), { recursive: true })
      patchEmbedPythonPth(pythonRoot)
    } else {
      await extractTar({ file: pythonFile, cwd: dependencies })
    }

    const manifest: PrimaryRuntimeManifest = {
      desktopVersion: options.version,
      platform,
      arch,
      payloadDigest: primaryRuntimePayloadDigest(
        target,
        runtimeLock,
        pnpmVersion,
        options.electronNode?.version,
        win7UcrtDigest,
      ),
      python: pythonVersion,
      ...(pnpmVersion === undefined ? {} : {
        node: options.electronNode?.version ?? runtimeLock.nodeVersion,
        ...(options.electronNode === undefined ? {} : { nodeRuntime: 'electron' as const }),
        pnpm: pnpmVersion,
      }),
      pythonPackages,
    }
    const entries = workspaceDependencyPaths(output, manifest)
    for (const wheel of [...artifact.wheels, ...runtimeLock.wheels]) {
      await unpackPrimaryRuntimeWheel(await downloadPrimaryRuntimeAsset(wheel.url, wheel.sha256, paths.downloads), entries.pythonPackages)
    }
    prunePrimaryRuntimePythonTests(entries.pythonPackages, pythonPackages)
    if (options.win7UcrtSource !== undefined) {
      const pythonRoot = join(dependencies, 'python')
      const pythonDlls = join(pythonRoot, 'DLLs')
      const libDirs = readdirSync(entries.pythonPackages, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && entry.name.endsWith('.libs'))
        .map(entry => join(entries.pythonPackages, entry.name))
        .sort()
      copyWin7Ucrt(options.win7UcrtSource, [
        pythonRoot,
        ...(existsSync(pythonDlls) ? [pythonDlls] : []),
        ...libDirs,
      ])
    }
    writeFileSync(join(output, 'runtime.json'), `${JSON.stringify(manifest, undefined, 2)}\n`)
    const destination = join(paths.runtime, 'primary-runtime')
    rmSync(destination, { recursive: true, force: true })
    await cp(output, destination, { recursive: true, dereference: true })
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
  const require = createRequire(import.meta.url)
  await prepareOfficeSkillAssets(join(dirname(require.resolve('@deepseek-ai/dsh-skill-office/package.json')), 'assets'),
    join(paths.runtime, 'office-skills'))
}

/**
 * Execute the native payload's interpreters, package manager and Python libraries.
 * @param root - Final payload directory, including any platform signatures.
 * @param environment - Scrubbed subprocess environment; defaults to excluding credential-shaped names.
 */
export function smokePrimaryRuntime(root: string, environment: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/(?:KEY|SECRET|TOKEN|PASSWORD)/iu.test(name)),
)): void {
  const manifest = parsePrimaryRuntime(JSON.parse(readFileSync(join(root, 'runtime.json'), 'utf8')))
  if (!isCompatiblePrimaryRuntimeHost(manifest, process.platform, process.arch)) return
  if (Object.keys(manifest.pythonPackages).length === 0) throw new Error('primary runtime: missing Python distribution versions; prepare the payload before running its smoke checks.')
  const entries = workspaceDependencyPaths(root, manifest)
  const options = { stdio: 'inherit', timeout: 120_000, env: environment } as const
  execFileSync(entries.python, ['-I', '-B', '-c', 'import decimal, xml.parsers.expat, lzma, uuid, numpy, pandas; assert numpy.arange(4).sum() == 6; assert pandas.DataFrame({"n": [1, 2]}).n.sum() == 3'], options)
  execFileSync(entries.python, ['-I', '-B', join(import.meta.dirname, 'smoke.py'), JSON.stringify(manifest.pythonPackages),
    manifest.python, join(dirname(root), 'office-skills', 'scripts', 'check_office.py')], options)
  const hasPip = spawnSync(entries.python, ['-I', '-B', '-c', 'import importlib.util, sys; sys.exit(0 if importlib.util.find_spec("pip") else 1)'], {
    env: environment,
    timeout: 30_000,
    windowsHide: true,
  }).status === 0
  if (hasPip) execFileSync(entries.python, ['-I', '-B', '-m', 'pip', 'check'], options)
  if (entries.node !== undefined) execFileSync(entries.node, ['-e', `if (process.versions.node !== ${JSON.stringify(manifest.node)}) process.exit(1)`], options)
  if (entries.pnpm !== undefined && entries.node !== undefined) execFileSync(entries.node, [entries.pnpm, '--version'], options)
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    target: { type: 'string' }, output: { type: 'string' }, cache: { type: 'string' },
    'python-only': { type: 'boolean', default: false },
  } })
  if (!values.target || !values.output) {
    throw new Error(`Usage: pnpm run prepare:primary-runtime --target <${Object.keys(lock.targets).join('|')}> --output <directory> [--cache <directory>] [--python-only]`)
  }
  const target = resolvePrimaryRuntimeLockTarget(values.target)
  const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }
  const output = resolve(values.output)
  await preparePrimaryRuntime({
    target, output,
    cache: values.cache ?? join(tmpdir(), 'dsh-primary-runtime-downloads'), version,
    pythonOnly: values['python-only'],
  })
  smokePrimaryRuntime(join(output, 'primary-runtime'))
}
