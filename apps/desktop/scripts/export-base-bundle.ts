/** Export a prebuilt, integrity-verified Desktop base bundle (`packed/*` + `apps/desktop/lib`). */

import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { pnpmInvocation } from '../../../scripts/pnpm-invocation.ts'
import { readDesktopBuildCommit } from './desktop-build-commit.mjs'
import {
  createDesktopBaseBundleDirectory,
  packDesktopBaseBundleArchive,
  type DesktopBaseBundleManifest,
} from './desktop-base-bundle.ts'
import {
  withoutDesktopLogUploadKey,
  withoutDesktopUploadCredentials,
  withoutWindowsSigningEnvironment,
} from './package-target.ts'

const APP_ROOT = resolve(import.meta.dirname, '..')
const REPOSITORY_ROOT = resolve(APP_ROOT, '..', '..')
const DEFAULT_BASE_BUNDLE_DIR = join(APP_ROOT, '.desktop-build', 'base-bundle')

/** Parsed command-line options for `export-base-bundle.ts`. */
export interface BaseBundleExportOptions {
  /** Destination directory or `.tar.gz`/`.tgz` archive path. */
  readonly out: string | undefined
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
      'skip-build': { type: 'boolean', default: false },
      concurrency: { type: 'string', default: '4' },
    },
  })
  const rawOut = values.out
  if (rawOut !== undefined && rawOut.trim() === '') {
    throw new Error('desktop base bundle: --out requires a non-empty path')
  }
  return {
    out: rawOut === undefined ? undefined : resolve(REPOSITORY_ROOT, rawOut.trim()),
    skipBuild: values['skip-build'],
    concurrency: parsePositiveInteger(values.concurrency),
  }
}

/**
 * Build (unless skipped), pack, and export a prebuilt Desktop base bundle directory or `.tar.gz` archive.
 * @param options - Export destination, skip-build flag, and pack concurrency.
 * @returns Verified manifest for the exported bundle.
 */
export function exportDesktopBaseBundle(options: BaseBundleExportOptions): DesktopBaseBundleManifest {
  const desktopVersion = readPackageVersion(join(APP_ROOT, 'package.json'), 'desktop package')
  const dshVersion = readPackageVersion(join(REPOSITORY_ROOT, 'package.json'), 'dsh package')
  if (desktopVersion !== dshVersion) {
    throw new Error(`desktop base bundle: desktop version ${desktopVersion} does not match dsh version ${dshVersion}`)
  }

  const outPath = options.out ?? join(DEFAULT_BASE_BUNDLE_DIR, `dsh-desktop-base-${desktopVersion}.tar.gz`)
  const buildEnv = withoutDesktopLogUploadKey(withoutWindowsSigningEnvironment(withoutDesktopUploadCredentials(process.env)))
  if (!options.skipBuild) {
    runPnpmCommand(['run', 'build:official'], buildEnv, REPOSITORY_ROOT)
    runPnpmCommand(['--dir', 'native/system', 'run', 'build:ts'], buildEnv, REPOSITORY_ROOT)
  }

  const workDir = mkdtempSync(join(tmpdir(), 'dsh-base-export-'))
  try {
    const packedDsh = join(workDir, 'packed', 'dsh')
    const packedVendor = join(workDir, 'packed', 'vendor')
    const packedLandlock = join(workDir, 'packed', 'landlock')
    mkdirSync(packedDsh, { recursive: true })
    mkdirSync(packedVendor, { recursive: true })
    mkdirSync(packedLandlock, { recursive: true })

    runPnpmCommand(['run', 'release:pack', '--family', 'dsh', '--out', packedDsh, '--concurrency', String(options.concurrency)], buildEnv)
    runPnpmCommand(['--dir', 'apps/desktop-host', 'pack', '--pack-destination', packedDsh], buildEnv)
    runPnpmCommand(['run', 'release:pack', '--family', 'vendor', '--out', packedVendor, '--concurrency', String(options.concurrency)], buildEnv)
    runPnpmCommand(['--dir', 'native/system/packages/entry', 'pack', '--pack-destination', packedLandlock], buildEnv)

    const buildCommit = readDesktopBuildCommit(REPOSITORY_ROOT)
    const sources = {
      packedDsh,
      packedVendor,
      packedLandlock,
      desktopLib: join(APP_ROOT, 'lib'),
    } as const
    const metadata = {
      version: desktopVersion,
      commit: buildCommit.commit,
      dirty: buildCommit.dirty,
    } as const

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
  exportDesktopBaseBundle(parseBaseBundleExportArguments(process.argv.slice(2)))
}
