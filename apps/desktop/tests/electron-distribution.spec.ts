import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DESKTOP_ELECTRON_ARCHIVE_SHA256,
  DESKTOP_ELECTRON_HEADERS_DISTURL,
  DESKTOP_ELECTRON_MIRROR,
  DESKTOP_ELECTRON_NODE_VERSION,
  DESKTOP_ELECTRON_VERSION,
  downloadDesktopElectronArchive,
  resolveDesktopElectronDistribution,
  resolveDesktopElectronExecutable,
} from '../scripts/electron-distribution.mjs'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('desktop electron distribution', () => {
  it('locks the community Win7-compatible Electron release and SHA-256 inventory across all 6 targets', () => {
    expect(DESKTOP_ELECTRON_VERSION).toBe('44.11.6')
    expect(DESKTOP_ELECTRON_NODE_VERSION).toBe('24.22.3')
    expect(DESKTOP_ELECTRON_MIRROR).toBe('https://github.com/Alex313031/electron-legacy/releases/download/')
    expect(DESKTOP_ELECTRON_HEADERS_DISTURL).toBe('https://thorium.rocks/electron-legacy/headers')
    expect(Object.keys(DESKTOP_ELECTRON_ARCHIVE_SHA256).sort()).toEqual([
      'darwin-arm64',
      'darwin-x64',
      'linux-arm64',
      'linux-x64',
      'win32-ia32',
      'win32-x64',
    ])
    for (const digest of Object.values(DESKTOP_ELECTRON_ARCHIVE_SHA256)) {
      expect(digest).toMatch(/^[0-9a-f]{64}$/u)
    }
    expect(resolveDesktopElectronDistribution({})).toEqual({
      version: DESKTOP_ELECTRON_VERSION,
      mirror: DESKTOP_ELECTRON_MIRROR,
      headersDistUrl: DESKTOP_ELECTRON_HEADERS_DISTURL,
      isDefaultLocked: true,
    })
  })

  it('supports validated environment overrides and rejects malformed URLs or empty versions', () => {
    expect(resolveDesktopElectronDistribution({
      DSH_DESKTOP_ELECTRON_VERSION: '44.11.7',
      DSH_DESKTOP_ELECTRON_MIRROR: 'https://mirror.example.com/electron',
      DSH_DESKTOP_ELECTRON_HEADERS_DISTURL: 'https://headers.example.com/dist/',
    })).toEqual({
      version: '44.11.7',
      mirror: 'https://mirror.example.com/electron/',
      headersDistUrl: 'https://headers.example.com/dist',
      isDefaultLocked: false,
    })
    expect(() => resolveDesktopElectronDistribution({ DSH_DESKTOP_ELECTRON_VERSION: '   ' })).toThrow(/non-empty version/u)
    expect(() => resolveDesktopElectronDistribution({ DSH_DESKTOP_ELECTRON_MIRROR: 'not-a-url' })).toThrow(/must be a valid HTTP/u)
    expect(() => resolveDesktopElectronDistribution({ DSH_DESKTOP_ELECTRON_HEADERS_DISTURL: 'ftp://example.com' })).toThrow(/must use HTTP/u)
  })

  it('resolves unpacked Electron executables per operating system', () => {
    expect(resolveDesktopElectronExecutable('/electron', 'win32')).toBe(join('/electron', 'electron.exe'))
    expect(resolveDesktopElectronExecutable('/electron', 'linux')).toBe(join('/electron', 'electron'))
    expect(resolveDesktopElectronExecutable('/electron', 'darwin')).toBe(join('/electron', 'Electron.app', 'Contents', 'MacOS', 'Electron'))
  })

  it('rejects missing locked checksums for unsupported platform pairs and reuses cached override archives', async () => {
    const cacheRoot = mkdtempSync(join(tmpdir(), 'dsh-electron-cache-'))
    dirs.push(cacheRoot)
    await expect(downloadDesktopElectronArchive({
      platform: 'linux',
      arch: 'ia32',
      cacheRoot,
    })).rejects.toThrow(/unsupported locked target linux-ia32/u)

    const versionDir = join(cacheRoot, '44.99.0')
    mkdirSync(versionDir, { recursive: true })
    const zipPath = join(versionDir, 'electron-v44.99.0-linux-x64.zip')
    writeFileSync(zipPath, 'cached-zip')
    await expect(downloadDesktopElectronArchive({
      platform: 'linux',
      arch: 'x64',
      cacheRoot,
      env: { DSH_DESKTOP_ELECTRON_VERSION: '44.99.0' },
    })).resolves.toBe(zipPath)
  })
})
