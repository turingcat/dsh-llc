/** Prepare integrity-verified `node-pty@1.1.0` WinPTY+ConPTY override tarballs for Windows 7 (`ia32`/`x64`). */

import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { resolveDesktopElectronDistribution } from './electron-distribution.mjs'

const APP_ROOT = resolve(import.meta.dirname, '..')
const REPOSITORY_ROOT = resolve(APP_ROOT, '..', '..')

/** Pinned `node-pty` release retaining WinPTY alongside ConPTY for Windows 7 support. */
export const WIN7_NODE_PTY_VERSION = '1.1.0'

/** Official npm registry tarball URL for `node-pty@1.1.0`. */
export const WIN7_NODE_PTY_TARBALL_URL = 'https://registry.npmjs.org/node-pty/-/node-pty-1.1.0.tgz'

/** Expected SHA-1 digest from npm registry metadata for `node-pty@1.1.0`. */
export const WIN7_NODE_PTY_TARBALL_SHASUM = '161936d45a47751c2e3b694c365e73017417a887'

/** Expected SHA-512 SRI integrity from npm registry metadata for `node-pty@1.1.0`. */
export const WIN7_NODE_PTY_INTEGRITY = 'sha512-20JqtutY6JPXTUnL0ij1uad7Qe1baT46lyolh2sSENDd4sTzKZ4nmAFkeAARDKwmlLjPx6XKRlwRUxwjOy+lUg=='

const WIN7_X64_REQUIRED_FILES = [
  'pty.node',
  'winpty.dll',
  'winpty-agent.exe',
  'conpty.node',
  'conpty_console_list.node',
  'conpty/conpty.dll',
  'conpty/OpenConsole.exe',
] as const

const WIN7_IA32_REQUIRED_FILES = [
  'pty.node',
  'winpty.dll',
  'winpty-agent.exe',
  'conpty.node',
  'conpty_console_list.node',
] as const

/**
 * Disable MSVC Spectre-mitigated CRT library linkage in `node-pty`/`winpty` gyp files.
 * @param source - Raw `.gyp` file text.
 * @returns Patched `.gyp` text using `'SpectreMitigation': 'false'`.
 */
export function patchWin7NodePtyGyp(source: string): string {
  return source.replaceAll(/(["'])SpectreMitigation\1\s*:\s*(["'])Spectre\2/gu, '$1SpectreMitigation$1: $2false$2')
}

function verifyNodePtyTarball(bytes: Buffer): void {
  const sha1 = createHash('sha1').update(bytes).digest('hex')
  const sha512 = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
  if (sha1 !== WIN7_NODE_PTY_TARBALL_SHASUM || sha512 !== WIN7_NODE_PTY_INTEGRITY) {
    throw new Error(`win7 node-pty: checksum mismatch for ${WIN7_NODE_PTY_TARBALL_URL}`)
  }
}

async function downloadVerifiedNodePtyTarball(cacheRoot: string): Promise<string> {
  mkdirSync(cacheRoot, { recursive: true })
  const cachedPath = join(cacheRoot, `node-pty-${WIN7_NODE_PTY_VERSION}-${WIN7_NODE_PTY_TARBALL_SHASUM}.tgz`)
  try {
    const existing = readFileSync(cachedPath)
    verifyNodePtyTarball(existing)
    return cachedPath
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== undefined && code !== 'ENOENT') throw error
  }
  const response = await fetch(WIN7_NODE_PTY_TARBALL_URL)
  if (!response.ok) {
    throw new Error(`win7 node-pty: failed to download ${WIN7_NODE_PTY_TARBALL_URL} (${String(response.status)})`)
  }
  const bytes = Buffer.from(await response.arrayBuffer())
  verifyNodePtyTarball(bytes)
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

function stripPdbFiles(directory: string): void {
  if (!existsSync(directory)) return
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = join(directory, entry.name)
    if (entry.isDirectory()) stripPdbFiles(fullPath)
    else if (entry.isFile() && entry.name.endsWith('.pdb')) rmSync(fullPath, { force: true })
  }
}

function findVcvars32(env: NodeJS.ProcessEnv): string {
  const programFiles = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
  const vswhere = join(programFiles, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe')
  if (!existsSync(vswhere)) {
    throw new Error('win7 node-pty: Visual Studio C++ Build Tools (vswhere.exe) are required to compile win32-ia32')
  }
  const vsPath = execFileSync(vswhere, [
    '-latest',
    '-products',
    '*',
    '-requires',
    'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
    '-property',
    'installationPath',
  ], { encoding: 'utf8', windowsHide: true }).trim()
  const vcvars32 = join(vsPath, 'VC', 'Auxiliary', 'Build', 'vcvars32.bat')
  if (vsPath === '' || !existsSync(vcvars32)) {
    throw new Error('win7 node-pty: missing Visual Studio x86 toolchain (vcvars32.bat)')
  }
  return vcvars32
}

/**
 * Locate workspace `node-addon-api` and `node-gyp` build tool paths inside pnpm's store.
 * @returns Resolved `node-addon-api` package directory and `node-gyp.js` CLI path.
 */
export function resolveWin7NodePtyBuildTools(): { readonly nodeAddonApiDir: string; readonly nodeGypBin: string } {
  const pnpmAnchor = join(REPOSITORY_ROOT, 'node_modules', '.pnpm', 'package.json')
  const pnpmRequire = createRequire(
    existsSync(join(REPOSITORY_ROOT, 'node_modules', '.pnpm', 'node_modules')) ? pnpmAnchor : import.meta.url,
  )
  const nodeAddonApiDir = dirname(pnpmRequire.resolve('node-addon-api/package.json'))
  const nodeGypBin = pnpmRequire.resolve('node-gyp/bin/node-gyp.js')
  return { nodeAddonApiDir, nodeGypBin }
}

function compileWin7Ia32Prebuilds(pkgDir: string, env: NodeJS.ProcessEnv): void {
  if (process.platform !== 'win32') {
    throw new Error('win7 node-pty: compiling win7-ia32 binaries requires a Windows build host')
  }
  const { nodeAddonApiDir, nodeGypBin } = resolveWin7NodePtyBuildTools()
  const localAddonApi = join(pkgDir, 'node_modules', 'node-addon-api')
  mkdirSync(dirname(localAddonApi), { recursive: true })
  cpSync(nodeAddonApiDir, localAddonApi, { recursive: true, dereference: true })

  for (const gypRel of ['binding.gyp', join('deps', 'winpty', 'src', 'winpty.gyp')]) {
    const gypPath = join(pkgDir, gypRel)
    writeFileSync(gypPath, patchWin7NodePtyGyp(readFileSync(gypPath, 'utf8')), 'utf8')
  }

  const electron = resolveDesktopElectronDistribution(env)
  const vcvars32 = findVcvars32(env)
  const buildScript = join(pkgDir, 'build-win7-ia32.cmd')
  const cmdLines = [
    '@echo off',
    `call "${vcvars32}" >nul`,
    'if errorlevel 1 exit /b %errorlevel%',
    `"${process.execPath}" "${nodeGypBin}" rebuild --arch=ia32 --runtime=electron --target=${electron.version} --disturl=${electron.headersDistUrl}`,
  ]
  writeFileSync(buildScript, `${cmdLines.join('\r\n')}\r\n`, 'utf8')
  try {
    const comspec = env.ComSpec ?? 'cmd.exe'
    const result = spawnSync(comspec, ['/d', '/c', buildScript], {
      cwd: pkgDir,
      env,
      stdio: 'inherit',
      windowsHide: true,
    })
    if (result.error !== undefined) throw result.error
    if (result.status !== 0) {
      throw new Error(`win7 node-pty: win32-ia32 node-gyp rebuild exited with ${String(result.status ?? result.signal)}`)
    }
  } finally {
    rmSync(buildScript, { force: true })
  }

  const releaseDir = join(pkgDir, 'build', 'Release')
  const ia32PrebuildDir = join(pkgDir, 'prebuilds', 'win32-ia32')
  rmSync(join(pkgDir, 'prebuilds'), { recursive: true, force: true })
  mkdirSync(ia32PrebuildDir, { recursive: true })
  for (const file of WIN7_IA32_REQUIRED_FILES) {
    const src = join(releaseDir, file)
    if (!existsSync(src)) {
      throw new Error(`win7 node-pty: win32-ia32 build omitted required artifact ${file}`)
    }
    copyFileSync(src, join(ia32PrebuildDir, file))
  }
  rmSync(join(pkgDir, 'build'), { recursive: true, force: true })
  rmSync(join(pkgDir, 'node_modules'), { recursive: true, force: true })
}

/**
 * Prepare a verified `node-pty@1.1.0` override tarball for `win7-ia32` or `win7-x64`.
 * @param options - Win7 target, output tarball directory, cache directory, and environment.
 * @returns Path to the generated `.tgz` override package.
 */
export async function prepareWin7NodePtyOverride(options: {
  readonly target: 'win7-ia32' | 'win7-x64'
  readonly outputDir: string
  readonly cacheRoot: string
  readonly env?: NodeJS.ProcessEnv
}): Promise<string> {
  const { target, outputDir, cacheRoot, env = process.env } = options
  const upstreamTarball = await downloadVerifiedNodePtyTarball(cacheRoot)
  const workDir = mkdtempSync(join(tmpdir(), `dsh-win7-pty-${target}-`))
  try {
    const localTarball = join(workDir, 'upstream.tgz')
    copyFileSync(upstreamTarball, localTarball)
    execFileSync('tar', ['-xzf', 'upstream.tgz'], { cwd: workDir, windowsHide: true })
    const pkgDir = join(workDir, 'package')
    const manifestPath = join(pkgDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      scripts?: Record<string, string>
      [key: string]: unknown
    }
    if (manifest.scripts !== undefined) {
      const { install: _install, postinstall: _postinstall, ...restScripts } = manifest.scripts
      manifest.scripts = restScripts
    }
    manifest.gypfile = false
    writeFileSync(manifestPath, `${JSON.stringify(manifest, undefined, 2)}\n`, 'utf8')

    if (target === 'win7-x64') {
      const prebuildsDir = join(pkgDir, 'prebuilds')
      for (const entry of readdirSync(prebuildsDir, { withFileTypes: true })) {
        if (entry.name !== 'win32-x64') {
          rmSync(join(prebuildsDir, entry.name), { recursive: true, force: true })
        }
      }
      stripPdbFiles(join(prebuildsDir, 'win32-x64'))
      for (const required of WIN7_X64_REQUIRED_FILES) {
        if (!existsSync(join(prebuildsDir, 'win32-x64', required))) {
          throw new Error(`win7 node-pty: missing win32-x64 prebuild ${required}`)
        }
      }
    } else {
      compileWin7Ia32Prebuilds(pkgDir, env)
    }

    mkdirSync(outputDir, { recursive: true })
    const archiveFilename = `node-pty-${WIN7_NODE_PTY_VERSION}-${target}.tgz`
    const tempArchive = join(workDir, archiveFilename)
    execFileSync('tar', ['-czf', archiveFilename, 'package'], {
      cwd: workDir,
      windowsHide: true,
    })
    const destination = join(outputDir, archiveFilename)
    copyFileSync(tempArchive, destination)
    return destination
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}
