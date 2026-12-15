/** Materialize the complete production runtime before publishing Desktop resources. */

import { packagingStep } from './packaging-step.mjs'
import { spawn } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, relative, resolve } from 'node:path'
import { desktopNodeEnvironment } from '../src/node-environment.ts'
import { createRuntimeProjectMetadata } from '../src/project-manager.ts'
import { DESKTOP_HOST_PROTOCOL_VERSION } from '../src/host-protocol.ts'
import { parseDesktopRelease, type DesktopRelease } from '../src/release.ts'
import {
  DESKTOP_HOST_PACKAGE,
  DESKTOP_HOST_RUNTIME_FILES,
  DESKTOP_PACKAGES_DIR,
  DESKTOP_PACKAGE_SET_FILE,
  readDesktopCorePackageSet,
  verifyDesktopCoreLockfile,
} from '../src/core-package-set.ts'
import { smokePrimaryRuntime } from './prepare-primary-runtime.ts'
import { smokePreparedRuntime } from './smoke-prepared-runtime.ts'
import { prepareRuntimeManifests } from './prepare-runtime-manifests.ts'
import { writeDesktopRuntime, verifyDesktopRuntime } from '../src/runtime-tree.ts'
import {
  resolveDesktopAppId,
  resolveNpmRegistry,
} from './desktop-release-environment.mjs'
import {
  signMacOSRuntime,
} from './macos-runtime.ts'
import { desktopTargetPlatform, resolveDesktopBuildTarget, resolveDesktopTargetBuildPaths } from './desktop-build-paths.mjs'
import { resolveDesktopElectronExecutable } from './electron-distribution.mjs'
import { desktopRuntimeFileExclusion } from './runtime-file-policy.ts'
import { resolveMacOSCodeSigningEnvironment } from './macos-self-signed.mjs'
import { selectOfficeEngine } from '../../../scripts/libreoffice-packages.mjs'
import { applyRuntimeOverlay, pinRuntimeOverlayVersions } from './runtime-overlay.ts'
import { resolveDesktopBuildVersion } from './desktop-build-version.mjs'
import { syncPrebuiltSettingsClientVersion } from './runtime-client-version.ts'
import { configureComputerUse, isWin7Target, patchWin7OfficeResolver, resolveWin7OverlayDirectory } from './win7-runtime.mjs'

const APP_ROOT = resolve(import.meta.dirname, '..')
const BUILD_PATHS = resolveDesktopTargetBuildPaths()
const TARGET_NAME = resolveDesktopBuildTarget()
const TARGET = desktopTargetPlatform(TARGET_NAME)
const DSH_OUTPUT_ROOT = BUILD_PATHS.dsh
const BUILD_ROOT = mkdtempSync(join(tmpdir(), 'dsh-desktop-runtime-'))
const STORE_ROOT = join(BUILD_ROOT, 'store')
const RUNTIME_ROOT = BUILD_PATHS.runtime
const PNPM_BUILD_STATE = BUILD_PATHS.dshPnpm
const PACKAGE_SET_ROOT = BUILD_PATHS.packageSet
const NODE = resolveDesktopElectronExecutable(BUILD_PATHS.electron, TARGET.platform)
const PNPM = join(RUNTIME_ROOT, 'pnpm', 'bin', 'pnpm.mjs')

function manifestVersion(path: string, subject: string): string {
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown }
  if (typeof manifest.version !== 'string') throw new Error(`desktop runtime: ${subject} has no version`)
  return manifest.version
}

function desktopRelease(): DesktopRelease {
  const version = manifestVersion(join(APP_ROOT, 'package.json'), 'desktop package')
  const dshVersion = manifestVersion(resolve(APP_ROOT, '..', '..', 'package.json'), 'root dsh package')
  if (version !== dshVersion) {
    throw new Error(`desktop runtime: Electron ${version} must bind the same version of @deepseek-ai/dsh, found ${dshVersion}`)
  }
  const runtime = JSON.parse(readFileSync(join(RUNTIME_ROOT, 'versions.json'), 'utf8')) as Record<string, unknown>
  return parseDesktopRelease({
    schemaVersion: 1,
    version,
    hostProtocolVersion: DESKTOP_HOST_PROTOCOL_VERSION,
    nodeVersion: runtime.node,
    pnpmVersion: runtime.pnpm,
  })
}

function runPnpm(args: readonly string[]): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const [command, ...commandArgs] = args
    if (command === undefined) throw new Error('desktop runtime: pnpm command is required')
    const registry = resolveNpmRegistry(process.env)
    const config = join(PNPM_BUILD_STATE, 'config')
    const userConfig = join(config, 'npmrc')
    mkdirSync(config, { recursive: true })
    writeFileSync(userConfig, '')
    const child = spawn(NODE, [
      '--expose-internals',
      PNPM,
      `--config.registry=${registry}`,
      `--config.store-dir=${STORE_ROOT}`,
      '--config.enable-global-virtual-store=false',
      `--config.userconfig=${userConfig}`,
      command,
      ...commandArgs,
    ], {
      cwd: BUILD_ROOT,
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([name]) => (
          name !== 'NODE_OPTIONS' && name !== 'NODE_PATH' && !/^DSH_DESKTOP_/u.test(name) && !/^(?:npm|pnpm|corepack)_/iu.test(name)
        ))),
        NPM_CONFIG_REGISTRY: registry,
        NPM_CONFIG_STORE_DIR: STORE_ROOT,
        NPM_CONFIG_USERCONFIG: userConfig,
        ...desktopNodeEnvironment(NODE, join(RUNTIME_ROOT, 'bin'), {}),
        PATH: `${join(RUNTIME_ROOT, 'bin')}${delimiter}${process.env.PATH ?? ''}`,
        XDG_CACHE_HOME: join(PNPM_BUILD_STATE, 'cache'),
        XDG_CONFIG_HOME: config,
        XDG_STATE_HOME: join(PNPM_BUILD_STATE, 'state'),
      },
      stdio: 'inherit',
    })
    child.once('error', reject)
    child.once('close', (code, signal) => {
      if (code === 0) resolvePromise()
      else reject(new Error(`desktop runtime: pnpm exited with ${String(code ?? signal)}`))
    })
  })
}

async function main(): Promise<void> {
  try {
    await packagingStep(process.env.DSH_DESKTOP_PACKAGING_RUN_DIR, 'runtime:reset', async () => {
      rmSync(DSH_OUTPUT_ROOT, { recursive: true, force: true })
      rmSync(PNPM_BUILD_STATE, { recursive: true, force: true })
      mkdirSync(STORE_ROOT, { recursive: true })
    })
    const release = desktopRelease()
    await packagingStep(process.env.DSH_DESKTOP_PACKAGING_RUN_DIR, 'runtime:stage-packages', async () => {
      copyFileSync(join(PACKAGE_SET_ROOT, DESKTOP_PACKAGE_SET_FILE), join(BUILD_ROOT, DESKTOP_PACKAGE_SET_FILE))
      cpSync(join(PACKAGE_SET_ROOT, DESKTOP_PACKAGES_DIR), join(BUILD_ROOT, DESKTOP_PACKAGES_DIR), { recursive: true })
      createRuntimeProjectMetadata(BUILD_ROOT, release)
      if (TARGET_NAME === 'win7-ia32') {
        // @img/sharp-win32-ia32@0.35.3 ("^20.9.0") and node-addon-require-builtin-win32-ia32-msvc (">=20 <23")
        // declare upper-bounded engines.node unlike their x64 siblings, and @deepseek-ai/libreoffice-kit-wasm
        // declares os ["linux"], causing pnpm under Electron's Node 24 win32-ia32 runtime to skip them.
        writeFileSync(
          join(BUILD_ROOT, '.pnpmfile.cjs'),
          [
            'module.exports = {',
            '  hooks: {',
            '    readPackage(pkg) {',
            '      if ((pkg.name === "@img/sharp-win32-ia32" || pkg.name === "node-addon-require-builtin-win32-ia32-msvc") && pkg.engines && typeof pkg.engines.node === "string") {',
            '        pkg.engines = { ...pkg.engines, node: ">=20.9.0" }',
            '      }',
            '      if (pkg.name === "@deepseek-ai/libreoffice-kit-wasm" && Array.isArray(pkg.os)) {',
            '        delete pkg.os',
            '      }',
            '      return pkg',
            '    },',
            '  },',
            '}',
            '',
          ].join('\n'),
        )
      }
    })
    const win7Overlay = isWin7Target(TARGET_NAME)
      ? resolveWin7OverlayDirectory(BUILD_PATHS.win7Overlay, process.env)
      : undefined
    if (win7Overlay !== undefined) {
      pinRuntimeOverlayVersions(win7Overlay, join(BUILD_ROOT, 'pnpm-workspace.yaml'))
    }
    await packagingStep(process.env.DSH_DESKTOP_PACKAGING_RUN_DIR, 'runtime:lockfile', () => runPnpm(['install', '--lockfile-only']))
    verifyDesktopCoreLockfile(
      readFileSync(join(BUILD_ROOT, 'pnpm-lock.yaml'), 'utf8'),
      readDesktopCorePackageSet(BUILD_ROOT, release.version),
    )
    await packagingStep(process.env.DSH_DESKTOP_PACKAGING_RUN_DIR, 'runtime:install', () => runPnpm(['install', '--prod', '--frozen-lockfile', '--trust-lockfile']))
    const packageSet = readDesktopCorePackageSet(BUILD_ROOT, release.version)
    const target = TARGET
    const modules = join(BUILD_ROOT, 'node_modules')
    const officeManifest = JSON.parse(readFileSync(join(modules, '@deepseek-ai/libreoffice-kit/package.json'), 'utf8'))
    const officeEngine = selectOfficeEngine(officeManifest, target)
    mkdirSync(DSH_OUTPUT_ROOT, { recursive: true })
    await packagingStep(process.env.DSH_DESKTOP_PACKAGING_RUN_DIR, 'runtime:materialize-modules', async () => {
      cpSync(modules, join(DSH_OUTPUT_ROOT, 'node_modules'), {
        recursive: true, dereference: true,
        filter: source => desktopRuntimeFileExclusion(relative(modules, source), target, officeEngine) === undefined,
      })
    })
    if (win7Overlay !== undefined) {
      await packagingStep(process.env.DSH_DESKTOP_PACKAGING_RUN_DIR, 'runtime:win7-overlay', async () => {
        applyRuntimeOverlay(win7Overlay, DSH_OUTPUT_ROOT)
      })
    }
    configureComputerUse(DSH_OUTPUT_ROOT, TARGET_NAME)
    const buildVersion = resolveDesktopBuildVersion(process.env, release.version)
    syncPrebuiltSettingsClientVersion(DSH_OUTPUT_ROOT, release.version, buildVersion)
    if (officeEngine === 'wasm') {
      // Electron's ASAR fs.lstatSync(..., { throwIfNoEntry: false }) can return a falsy non-undefined
      // sentinel for missing entries inside app.asar, making libreoffice-kit's installedPackageExists()
      // mistake an absent native Linux package for an incomplete install before falling back to WASM.
      // Win7 ia32 also uses the WASM engine because no win32-ia32 native binary exists.
      for (const scriptName of ['index.js', 'cli.js'] as const) {
        const scriptPath = join(DSH_OUTPUT_ROOT, 'node_modules', '@deepseek-ai', 'libreoffice-kit', 'lib', scriptName)
        if (!existsSync(scriptPath)) continue
        let content = readFileSync(scriptPath, 'utf8')
        let changed = false
        const asarLstatNeedle = 'lstatSync(join(directory, name), { throwIfNoEntry: false }) !== void 0'
        if (content.includes(asarLstatNeedle)) {
          content = content.replaceAll(
            asarLstatNeedle,
            'Boolean(lstatSync(join(directory, name), { throwIfNoEntry: false })?.isDirectory?.())',
          )
          changed = true
        }
        const readEngineNeedle = 'async function readEngine(packageFile, backend, target) {\n\tconst root = dirname(packageFile);'
        if (content.includes(readEngineNeedle)) {
          content = content.replaceAll(
            readEngineNeedle,
            'async function readEngine(packageFile, backend, target) {\n\tconst rawRoot = dirname(packageFile);\n\tconst root = backend === "wasm" ? rawRoot.replace(/([\\\\/]app\\.asar)([\\\\/]|$)/u, "$1.unpacked$2") : rawRoot;',
          )
          changed = true
        }
        if (TARGET_NAME === 'win7-ia32') {
          if (scriptName === 'index.js') {
            content = patchWin7OfficeResolver(content)
            changed = true
          }
          const hostGateNeedle = 'if (platform !== "linux") throw new Error(`Unsupported LibreOfficeKit host: ${platform}-${arch}`);'
          if (content.includes(hostGateNeedle)) {
            content = content.replaceAll(
              hostGateNeedle,
              'if (platform !== "linux" && !(platform === "win32" && arch === "ia32")) throw new Error(`Unsupported LibreOfficeKit host: ${platform}-${arch}`);',
            )
            changed = true
          }
        }
        if (changed) writeFileSync(scriptPath, content, 'utf8')
      }
    }
    writeFileSync(join(DSH_OUTPUT_ROOT, 'package.json'), `${JSON.stringify({
      name: '@deepseek-ai/dsh-desktop-runtime', private: true, version: release.version, type: 'module',
      dependencies: Object.fromEntries(packageSet.packages.map(entry => [entry.name, entry.version])),
    }, undefined, 2)}\n`)
    for (const file of DESKTOP_HOST_RUNTIME_FILES) {
      if (!existsSync(join(DSH_OUTPUT_ROOT, 'node_modules', DESKTOP_HOST_PACKAGE, file))) {
        throw new Error(`desktop runtime: missing private Host file ${file}`)
      }
    }
    if (!existsSync(join(DSH_OUTPUT_ROOT, 'node_modules', '@deepseek-ai', `libreoffice-kit-${officeEngine}`, 'prebuilds.json'))) {
      throw new Error(`desktop runtime: missing required LibreOffice engine ${officeEngine}`)
    }
    if (TARGET.platform === 'darwin') {
      const macArch = target.arch
      if (macArch === 'ia32') {
        throw new Error('desktop runtime: macOS targets do not support ia32')
      }
      const appId = resolveDesktopAppId(process.env)
      const macSigning = resolveMacOSCodeSigningEnvironment(process.env)
      const signatureCache = join(BUILD_PATHS.root, 'signature-cache')
      await packagingStep(
        process.env.DSH_DESKTOP_PACKAGING_RUN_DIR,
        'sign:dsh-native',
        () => signMacOSRuntime(DSH_OUTPUT_ROOT, appId, macSigning, macArch, signatureCache),
      )
      await packagingStep(
        process.env.DSH_DESKTOP_PACKAGING_RUN_DIR,
        'sign:primary-native',
        () => signMacOSRuntime(join(RUNTIME_ROOT, 'primary-runtime'), appId, macSigning, macArch, signatureCache),
      )
    }
    await packagingStep(process.env.DSH_DESKTOP_PACKAGING_RUN_DIR, 'runtime:manifests', () => prepareRuntimeManifests(DSH_OUTPUT_ROOT))
    await packagingStep(process.env.DSH_DESKTOP_PACKAGING_RUN_DIR, 'runtime:primary-smoke', async () => smokePrimaryRuntime(join(RUNTIME_ROOT, 'primary-runtime'), { DSH_DESKTOP_NODE_EXECUTABLE: NODE }))
    await packagingStep(process.env.DSH_DESKTOP_PACKAGING_RUN_DIR, 'runtime:write-descriptor', async () => writeDesktopRuntime(DSH_OUTPUT_ROOT, release, packageSet.packages.map(entry => entry.name), target))
    const descriptor = await packagingStep(process.env.DSH_DESKTOP_PACKAGING_RUN_DIR, 'runtime:verify-before-smoke', () => verifyDesktopRuntime(DSH_OUTPUT_ROOT, release.version, target))
    if (!process.argv.includes('--defer-runtime-smoke')) {
      await packagingStep(process.env.DSH_DESKTOP_PACKAGING_RUN_DIR, 'runtime:smoke', () => smokePreparedRuntime(DSH_OUTPUT_ROOT, NODE, RUNTIME_ROOT, descriptor))
      await packagingStep(process.env.DSH_DESKTOP_PACKAGING_RUN_DIR, 'runtime:verify-after-smoke', () => verifyDesktopRuntime(DSH_OUTPUT_ROOT, release.version, target))
    }
  } catch (error) {
    rmSync(DSH_OUTPUT_ROOT, { recursive: true, force: true })
    throw error
  } finally {
    let cleaned = false
    const cleanup = (): void => {
      try { rmSync(BUILD_ROOT, { recursive: true, force: true }) }
      finally { rmSync(PNPM_BUILD_STATE, { recursive: true, force: true }) }
      cleaned = true
    }
    try { await packagingStep(process.env.DSH_DESKTOP_PACKAGING_RUN_DIR, 'runtime:cleanup', async () => cleanup()) }
    finally { if (!cleaned) cleanup() }
  }
}

await main()
