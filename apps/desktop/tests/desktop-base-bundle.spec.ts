import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  createDesktopBaseBundleDirectory,
  packDesktopBaseBundleArchive,
  parseDesktopBaseBundleManifest,
  restoreDesktopBaseBundle,
  restoreDesktopWorkspaceDependencyOutputs,
  verifyDesktopBaseBundle,
  verifyDesktopBaseBundleDirectory,
} from '../scripts/desktop-base-bundle.ts'

function withTempDirectory(action: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'dsh-base-bundle-test-'))
  try {
    action(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function createFixtureSources(root: string) {
  const sources = {
    packedDsh: join(root, 'src-packed-dsh'),
    packedVendor: join(root, 'src-packed-vendor'),
    packedLandlock: join(root, 'src-packed-landlock'),
    desktopLib: join(root, 'src-desktop-lib'),
  }
  mkdirSync(sources.packedDsh, { recursive: true })
  mkdirSync(sources.packedVendor, { recursive: true })
  mkdirSync(sources.packedLandlock, { recursive: true })
  mkdirSync(join(sources.desktopLib, 'types'), { recursive: true })
  mkdirSync(join(sources.desktopLib, 'welcome'), { recursive: true })

  writeFileSync(join(sources.packedDsh, 'deepseek-ai-dsh-0.2.0-rc.2.tgz'), 'fixture-dsh-tgz')
  writeFileSync(join(sources.packedDsh, 'deepseek-ai-dsh-desktop-host-0.2.0-rc.2.tgz'), 'fixture-host-tgz')
  writeFileSync(join(sources.packedVendor, 'deepseek-ai-cordis-5.0.0.tgz'), 'fixture-vendor-tgz')
  writeFileSync(join(sources.packedLandlock, 'deepseek-ai-node-addon-system-0.1.2.tgz'), 'fixture-landlock-tgz')
  writeFileSync(join(sources.desktopLib, 'main.js'), 'export const main = true\n')
  writeFileSync(join(sources.desktopLib, 'command-manager-entry.js'), 'export const cmd = true\n')
  writeFileSync(join(sources.desktopLib, 'preload-app.cjs'), 'module.exports = {}\n')
  writeFileSync(join(sources.desktopLib, 'types', 'runtime-tree.js'), 'export function verifyDesktopRuntime() {}\n')
  writeFileSync(join(sources.desktopLib, 'welcome', 'welcome.js'), 'console.log("welcome")\n')
  // Build info caches should stay excluded from the portable base bundle.
  writeFileSync(join(sources.desktopLib, 'tsconfig.host.tsbuildinfo'), '{"ignored":true}\n')
  return sources
}

describe('Desktop base bundle', () => {
  it('round-trips create, verify, archive pack, archive verify, and restore without .tsbuildinfo files', () => {
    withTempDirectory((root) => {
      const sources = createFixtureSources(root)
      const bundleDir = join(root, 'bundle-dir')
      const manifest = createDesktopBaseBundleDirectory(sources, bundleDir, {
        version: '0.2.0-rc.2',
        commit: '0123456789abcdef0123456789abcdef01234567',
        dirty: false,
      })

      expect(manifest.version).toBe('0.2.0-rc.2')
      expect(manifest.commit).toBe('0123456789abcdef0123456789abcdef01234567')
      expect(manifest.dirty).toBe(false)
      expect(manifest.files.some(file => file.path.endsWith('.tsbuildinfo'))).toBe(false)
      expect(manifest.files.map(file => file.path)).toEqual([
        'desktop-lib/command-manager-entry.js',
        'desktop-lib/main.js',
        'desktop-lib/preload-app.cjs',
        'desktop-lib/types/runtime-tree.js',
        'desktop-lib/welcome/welcome.js',
        'packed/dsh/deepseek-ai-dsh-0.2.0-rc.2.tgz',
        'packed/dsh/deepseek-ai-dsh-desktop-host-0.2.0-rc.2.tgz',
        'packed/landlock/deepseek-ai-node-addon-system-0.1.2.tgz',
        'packed/vendor/deepseek-ai-cordis-5.0.0.tgz',
      ])

      expect(verifyDesktopBaseBundleDirectory(bundleDir, '0.2.0-rc.2')).toEqual(manifest)

      const archivePath = join(root, 'dist', 'dsh-desktop-base-0.2.0-rc.2.tar.gz')
      const packed = packDesktopBaseBundleArchive(bundleDir, archivePath)
      expect(packed.bytes).toBeGreaterThan(0)
      expect(packed.sha256).toMatch(/^[0-9a-f]{64}$/u)

      expect(verifyDesktopBaseBundle(archivePath, '0.2.0-rc.2')).toEqual(manifest)

      const destinations = {
        packedDsh: join(root, 'dest-packed', 'dsh'),
        packedVendor: join(root, 'dest-packed', 'vendor'),
        packedLandlock: join(root, 'dest-packed', 'landlock'),
        desktopLib: join(root, 'dest-desktop-lib'),
      }
      mkdirSync(destinations.desktopLib, { recursive: true })
      writeFileSync(join(destinations.desktopLib, 'stale.js'), 'stale\n')

      const restored = restoreDesktopBaseBundle(archivePath, destinations, '0.2.0-rc.2')
      expect(restored).toEqual(manifest)
      expect(readFileSync(join(destinations.desktopLib, 'main.js'), 'utf8')).toBe('export const main = true\n')
      expect(readFileSync(join(destinations.packedDsh, 'deepseek-ai-dsh-0.2.0-rc.2.tgz'), 'utf8')).toBe('fixture-dsh-tgz')
      expect(() => readFileSync(join(destinations.desktopLib, 'stale.js'), 'utf8')).toThrow()
    })
  })

  it('rejects version mismatches, tampered files, missing files, unexpected files, and manifest traversal', () => {
    withTempDirectory((root) => {
      const sources = createFixtureSources(root)
      const bundleDir = join(root, 'bundle-dir')
      createDesktopBaseBundleDirectory(sources, bundleDir, { version: '0.2.0-rc.2' })

      expect(() => verifyDesktopBaseBundle(bundleDir, '9.9.9')).toThrow(/does not match expected/u)

      // Tamper with a file inside the bundle.
      const mainPath = join(bundleDir, 'desktop-lib', 'main.js')
      writeFileSync(mainPath, 'tampered!\n')
      expect(() => verifyDesktopBaseBundleDirectory(bundleDir)).toThrow(/integrity check failed/u)
      writeFileSync(mainPath, 'export const main = true\n')
      expect(() => verifyDesktopBaseBundleDirectory(bundleDir)).not.toThrow()

      // Unexpected extra file fails inventory count check.
      const extraPath = join(bundleDir, 'desktop-lib', 'unexpected.js')
      writeFileSync(extraPath, 'extra\n')
      expect(() => verifyDesktopBaseBundleDirectory(bundleDir)).toThrow(/file inventory mismatch/u)
      rmSync(extraPath)

      // Missing file fails inventory count check.
      rmSync(mainPath)
      expect(() => verifyDesktopBaseBundleDirectory(bundleDir)).toThrow(/file inventory mismatch/u)
    })

    const validDigest = '0'.repeat(64)
    expect(() => parseDesktopBaseBundleManifest({
      schemaVersion: 1,
      version: '0.2.0-rc.2',
      files: [{ path: '/abs/escape.js', bytes: 1, sha256: validDigest }],
    })).toThrow(/unsafe bundle path/u)
    expect(() => parseDesktopBaseBundleManifest({
      schemaVersion: 1,
      version: '0.2.0-rc.2',
      files: [{ path: '../escape.js', bytes: 1, sha256: validDigest }],
    })).toThrow(/invalid bundle path segments/u)
    expect(() => parseDesktopBaseBundleManifest({
      schemaVersion: 1,
      version: '0.2.0-rc.2',
      files: [{ path: 'packed/dsh/../escape.tgz', bytes: 1, sha256: validDigest }],
    })).toThrow(/invalid bundle path segments/u)
    expect(() => parseDesktopBaseBundleManifest({
      schemaVersion: 1,
      version: '0.2.0-rc.2',
      files: [{ path: 'other/file.js', bytes: 1, sha256: validDigest }],
    })).toThrow(/unexpected bundle entry prefix/u)
  })

  it('round-trips target prebuilt bundles with overrides, Electron archive, runtime permissions, and pointer guards', () => {
    withTempDirectory((root) => {
      const base = createFixtureSources(root)
      const packedOverrides = join(root, 'src-packed-overrides')
      const electronArchive = join(root, 'src-electron.zip')
      const runtime = join(root, 'src-runtime')
      mkdirSync(packedOverrides, { recursive: true })
      mkdirSync(join(runtime, 'bin'), { recursive: true })
      mkdirSync(join(runtime, 'primary-runtime', 'dependencies', 'node', 'bin'), { recursive: true })
      writeFileSync(join(packedOverrides, 'node-pty-1.1.0-win7-ia32.tgz'), 'fixture-override')
      writeFileSync(electronArchive, 'fixture-electron-zip')
      writeFileSync(join(runtime, 'versions.json'), '{"schemaVersion":1,"node":"24.23.0","pnpm":"11.7.0"}\n')
      const launcherPath = join(runtime, 'bin', 'node')
      writeFileSync(launcherPath, '#!/bin/sh\necho ok\n')
      if (process.platform !== 'win32') chmodSync(launcherPath, 0o755)

      const pointerPath = join(runtime, 'primary-runtime', 'dependencies', 'node', 'bin', 'electron-executable.path')
      const win7Overlay = join(root, 'src-win7-overlay')
      mkdirSync(join(win7Overlay, 'files'), { recursive: true })
      writeFileSync(join(win7Overlay, 'manifest.json'), '{"schemaVersion":1,"entries":[]}\n')
      writeFileSync(join(win7Overlay, 'files', 'dshw7.dll'), 'fixture-shim')
      writeFileSync(pointerPath, '/abs/host/electron\n')
      expect(() => createDesktopBaseBundleDirectory({
        ...base,
        packedOverrides,
        electronArchive,
        runtime,
      }, join(root, 'leaked-bundle'), {
        version: '0.2.0-rc.2',
        target: 'kylin-x64',
        platform: 'linux',
        arch: 'x64',
        electronVersion: '44.12.2',
        nodeVersion: '24.23.0',
      })).toThrow(/electron-executable\.path/u)
      rmSync(pointerPath)

      const installerUi = join(root, 'src-installer-ui')
      mkdirSync(installerUi)
      writeFileSync(join(installerUi, 'window-frame.dll'), 'fixture-installer')
      const bundleDir = join(root, 'target-bundle-dir')
      const manifest = createDesktopBaseBundleDirectory({
        ...base,
        packedOverrides,
        electronArchive,
        runtime,
        win7Overlay,
        installerUi,
      }, bundleDir, {
        version: '0.2.0-rc.2',
        target: 'kylin-x64',
        platform: 'linux',
        arch: 'x64',
        electronVersion: '44.12.2',
        nodeVersion: '24.23.0',
      })

      expect(manifest.target).toBe('kylin-x64')
      expect(manifest.platform).toBe('linux')
      expect(manifest.arch).toBe('x64')
      expect(manifest.electronVersion).toBe('44.12.2')
      expect(manifest.nodeVersion).toBe('24.23.0')
      expect(manifest.files.some(file => file.path === 'electron/electron.zip')).toBe(true)
      expect(manifest.files.some(file => file.path === 'desktop-lib/installer-ui/window-frame.dll')).toBe(true)
      expect(manifest.files.some(file => file.path === 'packed/overrides/node-pty-1.1.0-win7-ia32.tgz')).toBe(true)
      expect(manifest.files.some(file => file.path === 'win7-overlay/manifest.json')).toBe(true)
      expect(manifest.files.some(file => file.path === 'win7-overlay/files/dshw7.dll')).toBe(true)
      if (process.platform !== 'win32') {
        expect(manifest.files.find(file => file.path === 'runtime/bin/node')?.executable).toBe(true)
      }

      const archivePath = join(root, 'dist', 'dsh-desktop-base-0.2.0-rc.2-kylin-x64.tar.gz')
      packDesktopBaseBundleArchive(bundleDir, archivePath)

      expect(() => verifyDesktopBaseBundle(archivePath, '0.2.0-rc.2', 'win7-ia32')).toThrow(/does not match expected win7-ia32/u)
      expect(verifyDesktopBaseBundle(archivePath, '0.2.0-rc.2', 'kylin-x64')).toEqual(manifest)

      const destinations = {
        packedDsh: join(root, 'dest', 'packed', 'dsh'),
        packedVendor: join(root, 'dest', 'packed', 'vendor'),
        packedLandlock: join(root, 'dest', 'packed', 'landlock'),
        packedOverrides: join(root, 'dest', 'packed', 'overrides'),
        desktopLib: join(root, 'dest', 'lib'),
        electronArchive: join(root, 'dest', 'downloads', 'electron.zip'),
        runtime: join(root, 'dest', 'runtime'),
        win7Overlay: join(root, 'dest', 'win7-overlay'),
      }
      mkdirSync(destinations.packedOverrides, { recursive: true })
      writeFileSync(join(destinations.packedOverrides, 'stale.tgz'), 'stale')
      mkdirSync(destinations.win7Overlay, { recursive: true })
      writeFileSync(join(destinations.win7Overlay, 'stale.dll'), 'stale-dll')

      const restored = restoreDesktopBaseBundle(archivePath, destinations, '0.2.0-rc.2', 'kylin-x64')
      expect(restored).toEqual(manifest)
      expect(readFileSync(destinations.electronArchive, 'utf8')).toBe('fixture-electron-zip')
      expect(readFileSync(join(destinations.packedOverrides, 'node-pty-1.1.0-win7-ia32.tgz'), 'utf8')).toBe('fixture-override')
      expect(existsSync(join(destinations.packedOverrides, 'stale.tgz'))).toBe(false)
      expect(readFileSync(join(destinations.win7Overlay, 'files', 'dshw7.dll'), 'utf8')).toBe('fixture-shim')
      expect(existsSync(join(destinations.win7Overlay, 'stale.dll'))).toBe(false)
      if (process.platform !== 'win32') {
        expect(statSync(join(destinations.runtime, 'bin', 'node')).mode & 0o111).toBeGreaterThan(0)
      }
    })
  })

  it('restores transitive workspace production dependency outputs from packed tarballs', () => {
    withTempDirectory((root) => {
      const repoRoot = join(root, 'repo')
      const appRoot = join(repoRoot, 'apps', 'desktop')
      const packedDsh = join(root, 'packed', 'dsh')
      const packedVendor = join(root, 'packed', 'vendor')
      const packedLandlock = join(root, 'packed', 'landlock')
      const stageRoot = join(root, 'tar-stage')
      mkdirSync(appRoot, { recursive: true })
      mkdirSync(packedDsh, { recursive: true })
      mkdirSync(packedVendor, { recursive: true })
      mkdirSync(packedLandlock, { recursive: true })

      writeFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'packages:\n  - vendor/*\n  - packages/*/*\n  - apps/*\n')
      writeFileSync(join(appRoot, 'package.json'), JSON.stringify({
        name: '@deepseek-ai/dsh-desktop',
        version: '0.2.0-rc.2',
        dependencies: {
          semver: '^7.8.5',
          '@deepseek-ai/cordis': 'workspace:~',
          '@deepseek-ai/dsh-api-gateway': 'workspace:*',
        },
      }))

      const makeWorkspacePackage = (
        relDir: string,
        manifest: Record<string, unknown>,
        opts: { staleLib?: boolean; packedFiles?: Record<string, string>; targetDir?: string } = {},
      ): void => {
        const pkgDir = join(repoRoot, relDir)
        mkdirSync(join(pkgDir, 'src'), { recursive: true })
        writeFileSync(join(pkgDir, 'package.json'), JSON.stringify(manifest))
        writeFileSync(join(pkgDir, 'src', 'index.ts'), 'export const source = true\n')
        if (opts.staleLib === true) {
          mkdirSync(join(pkgDir, 'lib'), { recursive: true })
          writeFileSync(join(pkgDir, 'lib', 'stale.js'), 'export const stale = true\n')
        }
        if (opts.packedFiles !== undefined && opts.targetDir !== undefined) {
          const pkgStage = join(stageRoot, String(manifest.name).replace(/^@/u, '').replaceAll('/', '-'))
          const pkgRoot = join(pkgStage, 'package')
          mkdirSync(pkgRoot, { recursive: true })
          writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify(manifest))
          for (const [relFile, content] of Object.entries(opts.packedFiles)) {
            const dest = join(pkgRoot, relFile)
            mkdirSync(join(dest, '..'), { recursive: true })
            writeFileSync(dest, content)
          }
          const tgzName = `${String(manifest.name).replace(/^@/u, '').replaceAll('/', '-')}-${String(manifest.version)}.tgz`
          execFileSync('tar', ['-czf', join(opts.targetDir, tgzName), 'package'], { cwd: pkgStage, windowsHide: true })
        }
      }

      makeWorkspacePackage('vendor/cordis', {
        name: '@deepseek-ai/cordis',
        version: '4.0.4',
        main: 'lib/index.js',
        exports: { '.': { types: './lib/types/index.d.ts', default: './lib/index.js' } },
        dependencies: { '@deepseek-ai/cosmokit': 'workspace:~' },
        peerDependencies: { '@deepseek-ai/cordis-plugin-loader': 'workspace:~' },
        peerDependenciesMeta: { '@deepseek-ai/cordis-plugin-loader': { optional: true } },
      }, {
        staleLib: true,
        targetDir: packedVendor,
        packedFiles: { 'lib/index.js': 'export class Context {}\n' },
      })

      makeWorkspacePackage('vendor/cosmokit', {
        name: '@deepseek-ai/cosmokit',
        version: '1.8.5',
        main: 'lib/index.js',
        exports: { '.': { types: './lib/types/index.d.ts', default: './lib/index.js' } },
      }, {
        targetDir: packedVendor,
        packedFiles: { 'lib/index.js': 'export const cosmokit = 1\n' },
      })

      // Optional peerDependency should NOT be treated as required.
      makeWorkspacePackage('vendor/cordis-plugin-loader', {
        name: '@deepseek-ai/cordis-plugin-loader',
        version: '1.0.5',
        main: 'lib/index.js',
      })

      makeWorkspacePackage('packages/api/gateway', {
        name: '@deepseek-ai/dsh-api-gateway',
        version: '0.2.0-rc.2',
        main: 'lib/index.js',
        exports: {
          '.': { types: './lib/types/index.d.ts', default: './lib/index.js' },
          './stream-protocol': { types: './lib/types/stream-protocol.d.ts', default: './lib/types/stream-protocol.js' },
        },
        dependencies: { '@deepseek-ai/dsh-typert-protocol': 'workspace:*' },
        peerDependencies: { '@deepseek-ai/dsh-client-connection': 'workspace:*' },
      }, {
        targetDir: packedDsh,
        packedFiles: {
          'lib/index.js': 'export const gateway = 1\n',
          'lib/types/stream-protocol.js': 'export const REMOTE_STREAM_MUX_PATH = "/mux"\n',
        },
      })

      // Non-optional peerDependency should NOT be treated as required when absent from dependencies.
      makeWorkspacePackage('packages/client/connection', {
        name: '@deepseek-ai/dsh-client-connection',
        version: '0.2.0-rc.2',
        main: 'lib/index.js',
      })

      makeWorkspacePackage('packages/typert/protocol', {
        name: '@deepseek-ai/dsh-typert-protocol',
        version: '0.2.0-rc.2',
        main: 'lib/index.js',
        exports: { '.': { default: './lib/index.js' } },
        dependencies: { '@deepseek-ai/dsh-brand': 'workspace:*' },
      }, {
        targetDir: packedDsh,
        packedFiles: { 'lib/index.js': 'export const protocol = 1\n' },
      })

      makeWorkspacePackage('packages/util/brand', {
        name: '@deepseek-ai/dsh-brand',
        version: '0.2.0-rc.2',
        main: 'lib/index.js',
        exports: { '.': { default: './lib/index.js' } },
      }, {
        targetDir: packedDsh,
        packedFiles: { 'lib/index.js': 'export const brand = 1\n' },
      })

      const restored = restoreDesktopWorkspaceDependencyOutputs({
        repositoryRoot: repoRoot,
        appRoot,
        packedDirectories: [packedDsh, packedVendor, packedLandlock],
      })

      expect(restored).toEqual([
        '@deepseek-ai/cordis',
        '@deepseek-ai/cosmokit',
        '@deepseek-ai/dsh-api-gateway',
        '@deepseek-ai/dsh-brand',
        '@deepseek-ai/dsh-typert-protocol',
      ])
      expect(readFileSync(join(repoRoot, 'vendor/cordis/lib/index.js'), 'utf8')).toBe('export class Context {}\n')
      expect(existsSync(join(repoRoot, 'vendor/cordis/lib/stale.js'))).toBe(false)
      expect(readFileSync(join(repoRoot, 'vendor/cordis/src/index.ts'), 'utf8')).toBe('export const source = true\n')
      expect(readFileSync(join(repoRoot, 'packages/api/gateway/lib/types/stream-protocol.js'), 'utf8'))
        .toBe('export const REMOTE_STREAM_MUX_PATH = "/mux"\n')
      expect(readFileSync(join(repoRoot, 'packages/util/brand/lib/index.js'), 'utf8')).toBe('export const brand = 1\n')
    })
  })

  it('rejects missing packed tarballs or tarballs missing declared runtime entrypoints', () => {
    withTempDirectory((root) => {
      const repoRoot = join(root, 'repo')
      const appRoot = join(repoRoot, 'apps', 'desktop')
      const packedVendor = join(root, 'packed', 'vendor')
      const stageRoot = join(root, 'tar-stage')
      mkdirSync(appRoot, { recursive: true })
      mkdirSync(join(repoRoot, 'vendor', 'cordis'), { recursive: true })
      mkdirSync(packedVendor, { recursive: true })

      writeFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'packages:\n  - vendor/*\n  - apps/*\n')
      writeFileSync(join(appRoot, 'package.json'), JSON.stringify({
        name: '@deepseek-ai/dsh-desktop',
        version: '0.2.0-rc.2',
        dependencies: { '@deepseek-ai/cordis': 'workspace:~' },
      }))
      writeFileSync(join(repoRoot, 'vendor', 'cordis', 'package.json'), JSON.stringify({
        name: '@deepseek-ai/cordis',
        version: '4.0.4',
        main: 'lib/index.js',
        exports: { '.': { default: './lib/index.js' } },
      }))

      expect(() => restoreDesktopWorkspaceDependencyOutputs({
        repositoryRoot: repoRoot,
        appRoot,
        packedDirectories: [packedVendor],
      })).toThrow(/missing packed tarball for desktop workspace dependency @deepseek-ai\/cordis/u)

      // Pack a tarball without lib/index.js and verify missing entrypoint check triggers.
      const pkgRoot = join(stageRoot, 'package')
      mkdirSync(join(pkgRoot, 'src'), { recursive: true })
      writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({ name: '@deepseek-ai/cordis', version: '4.0.4' }))
      writeFileSync(join(pkgRoot, 'src', 'index.ts'), 'export {}\n')
      execFileSync('tar', ['-czf', join(packedVendor, 'deepseek-ai-cordis-4.0.4.tgz'), 'package'], { cwd: stageRoot, windowsHide: true })

      expect(() => restoreDesktopWorkspaceDependencyOutputs({
        repositoryRoot: repoRoot,
        appRoot,
        packedDirectories: [packedVendor],
      })).toThrow(/missing runtime entrypoint lib\/index\.js/u)
    })
  })
})
