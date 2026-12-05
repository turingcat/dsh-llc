/** Desktop resource locations and signing-aware verification for the shared runtime builder. */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { preparePrimaryRuntime as preparePayload, smokePrimaryRuntime as smokePayload } from '../../../scripts/primary-runtime/prepare.ts'
import {
  isCompatiblePrimaryRuntimeHost,
  parsePrimaryRuntime,
  workspaceDependencyPaths,
} from '../../../packages/skill/tool-workspace-dependencies/src/index.ts'
import { desktopTargetPlatform, resolveDesktopBuildTarget, resolveDesktopTargetBuildPaths } from './desktop-build-paths.mjs'
import { resolveDesktopElectronExecutable } from './electron-distribution.mjs'
import { isWin7Target } from './win7-runtime.mjs'
import { scrubWindowsSigningEnvironment } from './windows-sign.mjs'
import { prepareOaSidecar, resolveOaSidecarSource, smokeOaSidecar } from './prepare-oa-sidecar.ts'

/** Pre-resolved Electron binary and Node runtime version reused by the primary runtime launcher. */
export interface DesktopElectronNodeSelection {
  readonly version: string
  readonly executablePath: string
}

function resolveElectronNodeRuntime(
  electronDir: string,
  platform: 'win32' | 'darwin' | 'linux',
  explicit?: DesktopElectronNodeSelection,
): DesktopElectronNodeSelection {
  if (explicit !== undefined) return explicit
  const packagedCandidate = resolveDesktopElectronExecutable(electronDir, platform)
  let executablePath: string
  if (existsSync(packagedCandidate)) {
    executablePath = packagedCandidate
  } else {
    const electron: unknown = createRequire(import.meta.url)('electron')
    if (typeof electron !== 'string' || electron === '') {
      throw new Error('primary runtime: Electron executable is unavailable for Node mode preparation')
    }
    executablePath = electron
  }
  const version = execFileSync(executablePath, ['-p', 'process.versions.node'], {
    encoding: 'utf8',
    env: { ...scrubWindowsSigningEnvironment(process.env), ELECTRON_RUN_AS_NODE: '1' },
  }).trim()
  return { version, executablePath }
}

/**
 * Prepare Desktop resources for its selected packaging target, reusing Electron as the Node runtime.
 * @param options - Preparation options including deferred smoke checks and pre-resolved Electron binary.
 * @returns Resolves after preparation and, unless deferred, native-target execution checks.
 */
export async function preparePrimaryRuntime(options: {
  readonly deferSmoke?: boolean
  readonly electronNode?: DesktopElectronNodeSelection
  readonly win7UcrtSource?: string
} = {}): Promise<void> {
  const target = resolveDesktopBuildTarget()
  const { platform, arch } = desktopTargetPlatform(target)
  const paths = resolveDesktopTargetBuildPaths()
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
  const electronNode = resolveElectronNodeRuntime(paths.electron, platform, options.electronNode)
  const win7UcrtSource = options.win7UcrtSource
    ?? (isWin7Target(target) && existsSync(join(paths.runtime, 'pwsh', 'ucrtbase.dll')) ? join(paths.runtime, 'pwsh') : undefined)

  if (platform === 'win32') {
    if (arch !== 'ia32' && arch !== 'x64') {
      throw new Error(`primary runtime: unsupported Windows launcher architecture ${arch}`)
    }
    const launcherDir = mkdtempSync(join(tmpdir(), 'dsh-node-launcher-'))
    try {
      const launcherPath = join(launcherDir, 'node.exe')
      execFileSync('powershell.exe', [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        join(import.meta.dirname, 'node-launcher', 'compile-node-launcher.ps1'),
        '-Arch',
        arch,
        '-OutputPath',
        launcherPath,
      ], {
        stdio: 'inherit',
        windowsHide: true,
        env: scrubWindowsSigningEnvironment(process.env),
      })
      await preparePayload({
        target,
        output: paths.runtime,
        cache: paths.downloads,
        version,
        electronNode: { version: electronNode.version, launcherSource: launcherPath },
        ...(win7UcrtSource === undefined ? {} : { win7UcrtSource }),
      })
    } finally {
      rmSync(launcherDir, { recursive: true, force: true })
    }
  } else {
    const launcherSource = join(import.meta.dirname, 'node-launcher', 'node.sh')
    await preparePayload({
      target,
      output: paths.runtime,
      cache: paths.downloads,
      version,
      electronNode: { version: electronNode.version, launcherSource },
    })
  }

  const sidecarSource = resolveOaSidecarSource(process.env)
  if (sidecarSource !== undefined) {
    await prepareOaSidecar({
      target,
      payload: join(paths.runtime, 'primary-runtime'),
      cache: paths.downloads,
      source: sidecarSource,
    })
  }
  if (!options.deferSmoke) {
    smokePrimaryRuntime(join(paths.runtime, 'primary-runtime'), {
      DSH_DESKTOP_NODE_EXECUTABLE: electronNode.executablePath,
    })
  }
}

/**
 * Verify Desktop's complete payload after preparation or platform signing.
 * @param root - Final payload directory, including any platform signatures.
 * @param extraEnvironment - Additional environment overrides passed to runtime smoke subprocesses.
 */
export function smokePrimaryRuntime(root: string, extraEnvironment?: NodeJS.ProcessEnv): void {
  const manifest = parsePrimaryRuntime(JSON.parse(readFileSync(join(root, 'runtime.json'), 'utf8')))
  if (!isCompatiblePrimaryRuntimeHost(manifest, process.platform, process.arch)) return
  if (Object.keys(manifest.pythonPackages).length === 0) throw new Error('primary runtime: missing Python distribution versions; prepare the payload before running its smoke checks.')
  const entries = workspaceDependencyPaths(root, manifest)
  if (entries.node === undefined || entries.pnpm === undefined) throw new Error('primary runtime: the Desktop payload must declare node and pnpm components.')
  const environment = { ...scrubWindowsSigningEnvironment(process.env), ...extraEnvironment }
  smokePayload(root, environment)
  if (existsSync(join(root, 'oa-sidecar'))) smokeOaSidecar(root, environment)
}

if (import.meta.main) await preparePrimaryRuntime()
