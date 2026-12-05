import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  createDesktopBaseBundleDirectory,
  packDesktopBaseBundleArchive,
  parseDesktopBaseBundleManifest,
  restoreDesktopBaseBundle,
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
})
