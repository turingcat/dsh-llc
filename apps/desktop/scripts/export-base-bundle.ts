/** Export a prebuilt, integrity-verified Desktop base bundle (`packed/*` + `apps/desktop/lib` + optional target runtime). */

import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { pnpmInvocation } from '../../../scripts/pnpm-invocation.ts'
import type { DesktopAutoUpdateTarget } from './desktop-auto-update-environment.mjs'
import { readDesktopBuildCommit } from './desktop-build-commit.mjs'
import { desktopTargetBuildPaths, normalizeDesktopBuildTarget } from './desktop-build-paths.mjs'
import { downloadDesktopElectronArchive, resolveDesktopElectronDistribution } from './electron-distribution.mjs'
import {
  createDesktopBaseBundleDirectory,
  packDesktopBaseBundleArchive,
  restoreDesktopBaseBundle,
  type DesktopBaseBundleManifest,
} from './desktop-base-bundle.ts'
import {
  resolveDesktopPackageTarget,
  withoutDesktopLogUploadKey,
  withoutDesktopUploadCredentials,
  withoutWindowsSigningEnvironment,
} from './package-target.ts'
import { prepareWin7NodePtyOverride } from './prepare-win7-node-pty.ts'
import { prepareWin7Overlay } from './prepare-win7-overlay.ts'
import { isWin7Target } from './win7-runtime.mjs'

const APP_ROOT = resolve(import.meta.dirname, '..')
const REPOSITORY_ROOT = resolve(APP_ROOT, '..', '..')
const DEFAULT_BASE_BUNDLE_DIR = join(APP_ROOT, '.desktop-build', 'base-bundle')

/** Parsed command-line options for `export-base-bundle.ts`. */
export interface BaseBundleExportOptions {
  /** Destination directory or `.tar.gz`/`.tgz` archive path. */
  readonly out: string | undefined
  /** Optional target identifier when exporting a self-contained target prebuilt base bundle. */
  readonly target: DesktopAutoUpdateTarget | undefined
  /** Optional platform-independent core base bundle path reused instead of rebuilding workspace packages. */
  readonly coreBundle: string | undefined
  /** Whether to skip running `build:official` and `native/system` TypeScript compilation. */
  readonly skipBuild: boolean
  /** Workspace packing worker concurrency (positive integer). */
  readonly concurrency: number
}

function readPackageVersion(manifestPath: string, label: string): string {
  const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (typeof parsed !== 'object' || parsed === null || !('version' in parsed) || typeof parsed.version !== 'string' || parsed.version === '') {
    throw new Error(`desktop base bundle: ${label} has no version`)
  }
  return parsed.version
}

function parsePositiveInteger(raw: string): number {
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isSafeInteger(parsed) || parsed < 1 || String(parsed) !== raw) {
    throw new Error(`desktop base bundle: --concurrency must be a positive integer, got ${JSON.stringify(raw)}`)
  }
  return parsed
}

function resolveInputPath(raw: string): string {
  const cwdResolved = resolve(raw)
  if (existsSync(cwdResolved)) return cwdResolved
  const repoResolved = resolve(REPOSITORY_ROOT, raw)
  if (existsSync(repoResolved)) return repoResolved
  return cwdResolved
}

function runPnpmCommand(args: readonly string[], env: NodeJS.ProcessEnv, cwd: string = REPOSITORY_ROOT): void {
  const invocation = pnpmInvocation(args, env)
  const result = spawnSync(invocation.command, invocation.args, {
    cwd,
    env,
    stdio: 'inherit',
  })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    throw new Error(`desktop base bundle: pnpm ${args.join(' ')} exited with ${String(result.status ?? result.signal)}`)
  }
}

/**
 * Parse command-line arguments for exporting a Desktop base bundle.
 * @param argv - Raw arguments after the script path.
 * @returns Validated export options.
 */
export function parseBaseBundleExportArguments(argv: readonly string[]): BaseBundleExportOptions {
  const { values } = parseArgs({
    args: argv.filter(argument => argument !== '--'),
    allowPositionals: false,
    options: {
      out: { type: 'string' },
      target: { type: 'string' },
      'core-bundle': { type: 'string' },
      'skip-build': { type: 'boolean', default: false },
      concurrency: { type: 'string', default: '4' },
    },
  })
  const rawOut = values.out
  if (rawOut !== undefined && rawOut.trim() === '') {
    throw new Error('desktop base bundle: --out requires a non-empty path')
  }
  const rawTarget = values.target
  if (rawTarget !== undefined && rawTarget.trim() === '') {
    throw new Error('desktop base bundle: --target requires a non-empty target name')
  }
  const rawCoreBundle = values['core-bundle']
  if (rawCoreBundle !== undefined && rawCoreBundle.trim() === '') {
    throw new Error('desktop base bundle: --core-bundle requires a non-empty path')
  }
  const target = rawTarget === undefined ? undefined : normalizeDesktopBuildTarget(rawTarget)
  if (rawCoreBundle !== undefined && target === undefined) {
    throw new Error('desktop base bundle: --core-bundle requires --target')
  }
  return {
    out: rawOut === undefined ? undefined : resolve(REPOSITORY_ROOT, rawOut.trim()),
    target,
    coreBundle: rawCoreBundle === undefined ? undefined : resolveInputPath(rawCoreBundle.trim()),
    skipBuild: values['skip-build'],
    concurrency: parsePositiveInteger(values.concurrency),
  }
}

/**
 * Build (unless skipped or restored from a core bundle), pack, and export a Desktop base bundle directory or `.tar.gz` archive.
 * @param options - Export destination, optional target/core bundle selectors, skip-build flag, and pack concurrency.
 * @returns Verified manifest for the exported bundle.
 */
export async function exportDesktopBaseBundle(options: BaseBundleExportOptions): Promise<DesktopBaseBundleManifest> {
  const desktopVersion = readPackageVersion(join(APP_ROOT, 'package.json'), 'desktop package')
  const dshVersion = readPackageVersion(join(REPOSITORY_ROOT, 'package.json'), 'dsh package')
  if (desktopVersion !== dshVersion) {
    throw new Error(`desktop base bundle: desktop version ${desktopVersion} does not match dsh version ${dshVersion}`)
  }

  const defaultName = options.target === undefined
    ? `dsh-desktop-base-${desktopVersion}.tar.gz`
    : `dsh-desktop-base-${desktopVersion}-${options.target}.tar.gz`
  const outPath = options.out ?? join(DEFAULT_BASE_BUNDLE_DIR, defaultName)
  const buildEnv: NodeJS.ProcessEnv = {
    ...withoutDesktopLogUploadKey(withoutWindowsSigningEnvironment(withoutDesktopUploadCredentials(process.env))),
    TSX_TSCONFIG_PATH: join(REPOSITORY_ROOT, 'tsconfig.json'),
  }

  const packageTarget = options.target === undefined ? undefined : resolveDesktopPackageTarget(options.target)
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-base-export-'))
  try {
    const packedDsh = join(workDir, 'packed', 'dsh')
    const packedVendor = join(workDir, 'packed', 'vendor')
    const packedLandlock = join(workDir, 'packed', 'landlock')
    const packedOverrides = join(workDir, 'packed', 'overrides')
    mkdirSync(packedDsh, { recursive: true })
    mkdirSync(packedVendor, { recursive: true })
    mkdirSync(packedLandlock, { recursive: true })
    mkdirSync(packedOverrides, { recursive: true })

    if (options.coreBundle !== undefined) {
      restoreDesktopBaseBundle(options.coreBundle, {
        packedDsh,
        packedVendor,
        packedLandlock,
        desktopLib: join(APP_ROOT, 'lib'),
      }, desktopVersion)
    } else {
      if (!options.skipBuild) {
        runPnpmCommand(['run', 'build:official'], buildEnv, REPOSITORY_ROOT)
        runPnpmCommand(['--dir', 'native/system', 'run', 'build:ts'], buildEnv, REPOSITORY_ROOT)
      }
      runPnpmCommand(['run', 'release:pack', '--family', 'dsh', '--out', packedDsh, '--concurrency', String(options.concurrency)], buildEnv)
      runPnpmCommand(['--dir', 'apps/desktop-host', 'pack', '--pack-destination', packedDsh], buildEnv)
      runPnpmCommand(['run', 'release:pack', '--family', 'vendor', '--out', packedVendor, '--concurrency', String(options.concurrency)], buildEnv)
      runPnpmCommand(['--dir', 'native/system/packages/entry', 'pack', '--pack-destination', packedLandlock], buildEnv)
    }

    let installerUi: string | undefined
    let electronArchive: string | undefined
    let runtimeDir: string | undefined
    let win7OverlayDir: string | undefined
    let electronVersion: string | undefined
    let nodeVersion: string | undefined

    if (packageTarget !== undefined) {
      const targetBuildPaths = desktopTargetBuildPaths(packageTarget.name)
      if (packageTarget.platform === 'win32') {
        const output = join(workDir, 'installer-ui')
        execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
          join(APP_ROOT, 'scripts', 'prepare-windows-installer.ps1'), '-OutputDirectory', output],
        { env: buildEnv, stdio: 'inherit', windowsHide: true })
        installerUi = join(workDir, 'installer-assets')
        mkdirSync(installerUi)
        for (const name of readdirSync(output)) {
          if (name.endsWith('.bmp') || name === 'window-frame.dll') copyFileSync(join(output, name), join(installerUi, name))
        }
      }
      if (packageTarget.name === 'win7-ia32' || packageTarget.name === 'win7-x64') {
        await prepareWin7NodePtyOverride({
          target: packageTarget.name,
          outputDir: packedOverrides,
          cacheRoot: targetBuildPaths.downloads,
          env: buildEnv,
        })
      }
      if (packageTarget.platform === 'linux') {
        runPnpmCommand(['--dir', 'native/system', 'run', 'build:native'], buildEnv, REPOSITORY_ROOT)
        runPnpmCommand([
          '--dir',
          `native/system/packages/linux-${packageTarget.arch}`,
          'pack',
          '--pack-destination',
          packedLandlock,
        ], buildEnv, REPOSITORY_ROOT)
      }

      const electronDist = resolveDesktopElectronDistribution(buildEnv)
      electronVersion = electronDist.version
      electronArchive = await downloadDesktopElectronArchive({
        platform: packageTarget.platform,
        arch: packageTarget.arch,
        cacheRoot: targetBuildPaths.downloads,
        env: buildEnv,
      })
      runPnpmCommand(['--dir', 'apps/desktop', 'run', 'prepare:runtime'], {
        ...buildEnv,
        DSH_DESKTOP_TARGET: packageTarget.name,
        DSH_DESKTOP_TARGET_PLATFORM: packageTarget.platform,
        DSH_DESKTOP_TARGET_ARCH: packageTarget.arch,
        DSH_DESKTOP_OA_SIDECAR_DIR: 'none',
      }, REPOSITORY_ROOT)

      runtimeDir = targetBuildPaths.runtime
      rmSync(join(runtimeDir, 'primary-runtime', 'dependencies', 'node', 'bin', 'electron-executable.path'), { force: true })
      const runtimeVersions = JSON.parse(readFileSync(join(runtimeDir, 'versions.json'), 'utf8')) as { node?: unknown }
      if (typeof runtimeVersions.node !== 'string' || runtimeVersions.node === '') {
        throw new Error('desktop base bundle: prepared runtime versions.json has no node version')
      }
      nodeVersion = runtimeVersions.node
      if (isWin7Target(packageTarget.name)) {
        const preparedOverlay = targetBuildPaths.win7Overlay
        await prepareWin7Overlay({
          target: packageTarget.name,
          outputDir: preparedOverlay,
          cacheRoot: targetBuildPaths.downloads,
          ucrtSource: join(runtimeDir, 'pwsh'),
          env: buildEnv,
        })
        win7OverlayDir = preparedOverlay
      }
    }

    const hasOverrides = readdirSync(packedOverrides).some(file => file.endsWith('.tgz'))
    const buildCommit = readDesktopBuildCommit(REPOSITORY_ROOT)
    const sources = {
      packedDsh,
      packedVendor,
      packedLandlock,
      desktopLib: join(APP_ROOT, 'lib'),
      ...(installerUi === undefined ? {} : { installerUi }),
      ...(hasOverrides ? { packedOverrides } : {}),
      ...(electronArchive === undefined ? {} : { electronArchive }),
      ...(runtimeDir === undefined ? {} : { runtime: runtimeDir }),
      ...(win7OverlayDir === undefined ? {} : { win7Overlay: win7OverlayDir }),
    }
    const metadata = {
      version: desktopVersion,
      commit: buildCommit.commit,
      dirty: buildCommit.dirty,
      ...(packageTarget === undefined ? {} : {
        target: packageTarget.name,
        platform: packageTarget.platform,
        arch: packageTarget.arch,
        ...(electronVersion === undefined ? {} : { electronVersion }),
        ...(nodeVersion === undefined ? {} : { nodeVersion }),
      }),
    }

    if (outPath.endsWith('.tar.gz') || outPath.endsWith('.tgz')) {
      const stagedBundle = join(workDir, 'bundle')
      const manifest = createDesktopBaseBundleDirectory(sources, stagedBundle, metadata)
      const archive = packDesktopBaseBundleArchive(stagedBundle, outPath)
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(`${outPath}.sha256`, `${archive.sha256}  ${basename(outPath)}\n`, { mode: 0o644 })
      process.stdout.write(`desktop base bundle: exported ${outPath} (version ${manifest.version}, ${String(manifest.files.length)} files)\n`)
      return manifest
    }

    const manifest = createDesktopBaseBundleDirectory(sources, outPath, metadata)
    process.stdout.write(`desktop base bundle: exported ${outPath} (version ${manifest.version}, ${String(manifest.files.length)} files)\n`)
    return manifest
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

if (process.argv[1] !== undefined && import.meta.filename === resolve(process.argv[1])) {
  await exportDesktopBaseBundle(parseBaseBundleExportArguments(process.argv.slice(2)))
}
