import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  assertDesktopHostPackageFiles,
  prepareDesktopPackageSet,
  selectDesktopPackageClosure,
  type PackedDesktopPackage,
} from '../scripts/prepare-package-set.ts'

function packed(name: string, manifest: Record<string, unknown> = {}): PackedDesktopPackage {
  return { tarball: `${name}.tgz`, manifest: { name, version: '1.0.0', ...manifest } }
}

function writeTgz(destination: string, files: Readonly<Record<string, string>>): void {
  const stage = mkdtempSync(join(tmpdir(), 'dsh-tgz-stage-'))
  try {
    for (const [relativePath, content] of Object.entries(files)) {
      const target = join(stage, 'package', relativePath)
      mkdirSync(join(target, '..'), { recursive: true })
      writeFileSync(target, content)
    }
    execFileSync('tar', ['-czf', destination, 'package'], { cwd: stage })
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

describe('desktop package-set selection', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('does not select a packaging target when imported as a library', async () => {
    vi.stubEnv('DSH_DESKTOP_TARGET_PLATFORM', 'linux')
    vi.stubEnv('DSH_DESKTOP_TARGET_ARCH', 'x64')
    vi.resetModules()
    await expect(import('../scripts/prepare-package-set.ts')).resolves.toHaveProperty('prepareDesktopPackageSet')
  })

  it('includes only the available internal production closure', () => {
    const available = new Map<string, PackedDesktopPackage>([
      ['@deepseek-ai/dsh', packed('@deepseek-ai/dsh', {
        dependencies: { '@deepseek-ai/dsh-base': '^1.0.0', external: '^2.0.0' },
        optionalDependencies: { '@deepseek-ai/platform-package': '1.0.0', '@deepseek-ai/missing-platform': '1.0.0' },
      })],
      ['@deepseek-ai/dsh-desktop-host', packed('@deepseek-ai/dsh-desktop-host', {
        dependencies: { '@deepseek-ai/dsh': '^1.0.0' },
      })],
      ['@deepseek-ai/dsh-base', packed('@deepseek-ai/dsh-base', {
        peerDependencies: { '@deepseek-ai/cordis': '^1.0.0' },
      })],
      ['@deepseek-ai/cordis', packed('@deepseek-ai/cordis')],
      ['@deepseek-ai/platform-package', packed('@deepseek-ai/platform-package')],
      ['@deepseek-ai/unused', packed('@deepseek-ai/unused')],
    ])
    expect(selectDesktopPackageClosure(available).map(entry => entry.manifest.name)).toEqual([
      '@deepseek-ai/cordis',
      '@deepseek-ai/dsh',
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-desktop-host',
      '@deepseek-ai/platform-package',
    ])
  })

  it.each([
    '@deepseek-ai/dsh-base', '@deepseek-ai/cordis', '@deepseek-ai/node-addon-system',
  ])('rejects required prepared package %s absent from the packed release inputs', (dependency) => {
    const available = new Map<string, PackedDesktopPackage>([
      ['@deepseek-ai/dsh', packed('@deepseek-ai/dsh', {
        dependencies: { [dependency]: '^1.0.0' },
      })],
      ['@deepseek-ai/dsh-desktop-host', packed('@deepseek-ai/dsh-desktop-host', {
        dependencies: { '@deepseek-ai/dsh': '^1.0.0' },
      })],
    ])
    expect(() => selectDesktopPackageClosure(available)).toThrow(/unpacked package/u)
    expect(() => selectDesktopPackageClosure(new Map([
      ['@deepseek-ai/dsh', packed('@deepseek-ai/dsh')],
    ]))).toThrow(/omit @deepseek-ai\/dsh-desktop-host/u)
  })

  it('leaves independently published Office packages to npm resolution', () => {
    const available = new Map<string, PackedDesktopPackage>([
      ['@deepseek-ai/dsh', packed('@deepseek-ai/dsh', {
        dependencies: {
          '@deepseek-ai/libreoffice-kit': '0.0.1',
          '@deepseek-ai/libreoffice-kit-wasm': '0.0.1',
        },
      })],
      ['@deepseek-ai/dsh-desktop-host', packed('@deepseek-ai/dsh-desktop-host')],
    ])
    expect(selectDesktopPackageClosure(available).map(entry => entry.manifest.name)).toEqual([
      '@deepseek-ai/dsh', '@deepseek-ai/dsh-desktop-host',
    ])
  })

  it('requires both Desktop Host and public CLI entries', () => {
    const files = [
      'package/lib/index.js',
      'package/lib/cli.js',
      'package/cordis.patch.yml',
    ]
    expect(() => {
      assertDesktopHostPackageFiles(files)
    }).not.toThrow()
    expect(() => {
      assertDesktopHostPackageFiles(files.slice(1))
    }).toThrow(/lib\/index\.js/u)
    expect(() => { assertDesktopHostPackageFiles(files.slice(0, 1)) }).toThrow(/lib\/cli\.js/u)
  })

  it('includes configured extra roots and rejects missing extra roots', () => {
    const available = new Map<string, PackedDesktopPackage>([
      ['@deepseek-ai/dsh', packed('@deepseek-ai/dsh')],
      ['@deepseek-ai/dsh-desktop-host', packed('@deepseek-ai/dsh-desktop-host')],
      ['@example/account-bundle', packed('@example/account-bundle', {
        dependencies: { '@example/account': '^1.0.0' },
      })],
      ['@example/account', packed('@example/account')],
      ['@example/unused', packed('@example/unused')],
    ])
    expect(selectDesktopPackageClosure(available, ['@example/account-bundle']).map(entry => entry.manifest.name)).toEqual([
      '@deepseek-ai/dsh',
      '@deepseek-ai/dsh-desktop-host',
      '@example/account',
      '@example/account-bundle',
    ])
    expect(() => selectDesktopPackageClosure(available, ['@example/missing-bundle'])).toThrow(/packed inputs omit @example\/missing-bundle/u)
  })

  it('skips missing or empty optional tarball inputs while requiring non-empty required inputs', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-pkg-set-'))
    try {
      const requiredDir = join(root, 'required')
      const emptyRequiredDir = join(root, 'empty-required')
      const emptyOptionalDir = join(root, 'empty-optional')
      const missingOptionalDir = join(root, 'missing-optional')
      const outputDir = join(root, 'out')
      mkdirSync(requiredDir)
      mkdirSync(emptyRequiredDir)
      mkdirSync(emptyOptionalDir)
      writeTgz(join(requiredDir, 'dsh.tgz'), {
        'package.json': JSON.stringify({ name: '@deepseek-ai/dsh', version: '1.0.0' }),
      })
      writeTgz(join(requiredDir, 'host.tgz'), {
        'package.json': JSON.stringify({ name: '@deepseek-ai/dsh-desktop-host', version: '1.0.0' }),
        'lib/index.js': '',
        'cordis.patch.yml': '[]',
        'lib/cli.js': '',
      })
      prepareDesktopPackageSet([requiredDir], outputDir, {
        optionalInputs: [missingOptionalDir, emptyOptionalDir],
        extraRoots: [],
      })
      expect(existsSync(join(outputDir, 'desktop-packages.json'))).toBe(true)
      const descriptor = JSON.parse(readFileSync(join(outputDir, 'desktop-packages.json'), 'utf8')) as { packages: { name: string }[] }
      expect(descriptor.packages.map(pkg => pkg.name)).toEqual(['@deepseek-ai/dsh', '@deepseek-ai/dsh-desktop-host'])
      expect(() => { prepareDesktopPackageSet([requiredDir, emptyRequiredDir], outputDir) }).toThrow(/contains no tarballs/u)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
