import { join, sep } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  desktopTargetBuildPaths,
  desktopTargetPlatform,
  developmentRuntimeDirectory,
  normalizeDesktopBuildTarget,
  resolveDesktopBuildTarget,
} from '../scripts/desktop-build-paths.mjs'

describe('desktop build paths', () => {
  it('isolates every mutable build directory across all 7 desktop targets', () => {
    const targets = [
      desktopTargetBuildPaths('mac-arm64'),
      desktopTargetBuildPaths('mac-x64'),
      desktopTargetBuildPaths('win-x64'),
      desktopTargetBuildPaths('win7-ia32'),
      desktopTargetBuildPaths('win7-x64'),
      desktopTargetBuildPaths('kylin-x64'),
      desktopTargetBuildPaths('kylin-arm64'),
    ] as const
    const mutableKeys = [
      'root',
      'artifacts',
      'unsignedArtifacts',
      'runtime',
      'packageSet',
      'dsh',
      'dshPnpm',
      'electron',
      'packedDsh',
      'packedVendor',
      'packedLandlock',
      'packedOverrides',
      'win7Overlay',
    ] as const

    for (const key of mutableKeys) {
      expect(new Set(targets.map(target => target[key])).size).toBe(targets.length)
    }
    expect(targets[0].artifacts).toContain(join('targets', 'mac-arm64', 'artifacts'))
    expect(targets[3].packedOverrides).toContain(join('targets', 'win7-ia32', 'packed', 'overrides'))
    expect(targets[5].dsh).toContain(join('targets', 'kylin-x64', 'dsh'))
  })

  it('shares only the immutable upstream download cache', () => {
    const arm64 = desktopTargetBuildPaths('mac-arm64')
    const kylin = desktopTargetBuildPaths('kylin-arm64')
    expect(arm64.downloads).toBe(kylin.downloads)
    expect(arm64.downloads).not.toContain(`${sep}targets${sep}`)
  })

  it('resolves the development primary runtime from the build target rather than the host architecture', () => {
    expect(developmentRuntimeDirectory({}, 'darwin', 'arm64'))
      .toContain(join('targets', 'mac-arm64', 'runtime', 'primary-runtime'))
    expect(developmentRuntimeDirectory({}, 'darwin', 'x64'))
      .toContain(join('targets', 'mac-x64', 'runtime', 'primary-runtime'))
    expect(developmentRuntimeDirectory({}, 'win32', 'arm64'))
      .toContain(join('targets', 'win-x64', 'runtime', 'primary-runtime'))
    expect(developmentRuntimeDirectory({}, 'linux', 'arm64'))
      .toContain(join('targets', 'kylin-arm64', 'runtime', 'primary-runtime'))
  })

  it('maps every target to the platform and architecture of the payload it prepares', () => {
    expect(desktopTargetPlatform('mac-arm64')).toEqual({ platform: 'darwin', arch: 'arm64' })
    expect(desktopTargetPlatform('mac-x64')).toEqual({ platform: 'darwin', arch: 'x64' })
    expect(desktopTargetPlatform('win-x64')).toEqual({ platform: 'win32', arch: 'x64' })
    expect(desktopTargetPlatform('win7-x64')).toEqual({ platform: 'win32', arch: 'x64' })
    expect(desktopTargetPlatform('win7-ia32')).toEqual({ platform: 'win32', arch: 'ia32' })
    expect(desktopTargetPlatform('kylin-x64')).toEqual({ platform: 'linux', arch: 'x64' })
    expect(desktopTargetPlatform('kylin-arm64')).toEqual({ platform: 'linux', arch: 'arm64' })
    expect(() => desktopTargetPlatform('freebsd-x64' as 'mac-x64')).toThrow(/unsupported target/u)
  })

  it('normalizes aliases, respects DSH_DESKTOP_TARGET, and rejects unsupported targets', () => {
    expect(normalizeDesktopBuildTarget('win-ia32')).toBe('win7-ia32')
    expect(normalizeDesktopBuildTarget('win10-x64')).toBe('win-x64')
    expect(normalizeDesktopBuildTarget('linux-x64')).toBe('kylin-x64')
    expect(normalizeDesktopBuildTarget('linux-arm64')).toBe('kylin-arm64')
    expect(resolveDesktopBuildTarget({
      DSH_DESKTOP_TARGET: 'win7-ia32',
      DSH_DESKTOP_TARGET_PLATFORM: 'darwin',
      DSH_DESKTOP_TARGET_ARCH: 'arm64',
    }, 'darwin', 'arm64')).toBe('win7-ia32')
    expect(resolveDesktopBuildTarget({
      DSH_DESKTOP_TARGET_PLATFORM: 'darwin',
      DSH_DESKTOP_TARGET_ARCH: 'x64',
    }, 'darwin', 'arm64')).toBe('mac-x64')
    expect(resolveDesktopBuildTarget({}, 'win32', 'x64')).toBe('win-x64')
    expect(resolveDesktopBuildTarget({}, 'linux', 'x64')).toBe('kylin-x64')
    expect(() => resolveDesktopBuildTarget({}, 'freebsd', 'x64')).toThrow(/unsupported target/u)
    expect(() => desktopTargetBuildPaths('freebsd-x64' as 'mac-x64')).toThrow(/unsupported target/u)
  })
})
