import { existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Arch, Platform } from 'electron-builder'
import { Packager } from 'app-builder-lib'
import { describe, expect, it, vi } from 'vitest'

const { execute } = vi.hoisted(() => ({ execute: vi.fn(async () => undefined) }))
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>()
  const { promisify } = await import('node:util')
  return { ...original, execFile: Object.assign(vi.fn(), { [promisify.custom]: execute }) }
})

describe('installer preparation preserves application dependencies', () => {
  it.each(['win32', 'darwin'] as const)('rejects a missing production policy before signing on %s', async (platform) => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    expect(() => createElectronBuilderConfig({ DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_AUTO_UPDATE_ENV: 'production',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://test.example.com',
    }, platform, 'x64')).toThrow('DSH_DESKTOP_MANDATORY_UPDATE_PROD_ORIGIN')
  })
  it.each(['win32', 'darwin'] as const)('keeps electron-builder responsible for node_modules on %s', async (platform) => {
    execute.mockClear()
    const env = {
      DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
      DSH_DESKTOP_TARGET_PLATFORM: platform,
      DSH_DESKTOP_TARGET_ARCH: 'x64',
      DSH_DESKTOP_UNSIGNED: platform === 'win32' ? '1' : '0',
      DSH_DESKTOP_MACOS_SIGNING_IDENTITY: 'Example Company (TEAMID1234)',
      DSH_DESKTOP_MACOS_TEAM_ID: 'TEAMID1234',
      APPLE_KEYCHAIN_PROFILE: 'installer-test',
      DOWNLOAD_TEST_ORIGIN: 'https://desktop-updates.example.com', DOWNLOAD_TEST_RELEASE_ID: '0123456789abcdef0123456789abcdef',
    }
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
    try {
      const { createElectronBuilderConfig } = await import('../electron-builder.config.mjs')
      const config = createElectronBuilderConfig(env, platform, 'x64')
      const aboutIcon = config.extraResources.find(resource => resource.to === 'icon.png')
      expect(aboutIcon).toBeDefined()
      expect(readFileSync(aboutIcon!.from)).toEqual(readFileSync(new URL('../resources/icon-windows.png', import.meta.url)))
      // Only the Windows package carries the tray bitmaps; macOS keeps the Dock.
      const trayIcon = config.extraResources.find(resource => resource.to === 'tray.ico')
      if (platform === 'win32') {
        expect(readFileSync(trayIcon!.from)).toEqual(readFileSync(new URL('../resources/tray-windows.ico', import.meta.url)))
      } else {
        expect(trayIcon).toBeUndefined()
      }
      const packager = new Packager({ projectDir: tmpdir() })
      // A foreign source-build target avoids rebuilding modules; the real dependency ownership decision still runs.
      Object.defineProperties(packager, {
        config: { value: { beforeBuild: config.beforeBuild, buildDependenciesFromSource: true } },
        framework: { value: { isNpmRebuildRequired: true, version: '42.0.0' } },
        appInfo: { value: { type: 'module' } },
      })
      vi.spyOn(packager, 'getWorkspaceRoot').mockResolvedValue(tmpdir())
      await packager.installAppDependencies(process.platform === 'win32' ? Platform.LINUX : Platform.WINDOWS, Arch.x64)
      expect(packager.areNodeModulesHandledExternally).toBe(false)
      expect(execute).toHaveBeenCalledTimes(platform === 'win32' ? 1 : 0)
    } finally {
      vi.unstubAllEnvs()
      vi.restoreAllMocks()
    }
  })

  it('names unsigned Windows artifacts and target-specific Win7/Kylin installers cleanly', async () => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const base = {
      DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
      DOWNLOAD_TEST_ORIGIN: 'https://updates.example.com',
      DOWNLOAD_TEST_RELEASE_ID: '0123456789abcdef0123456789abcdef',
    }
    const winX64 = createElectronBuilderConfig({
      ...base,
      DSH_DESKTOP_TARGET_PLATFORM: 'win32',
      DSH_DESKTOP_TARGET_ARCH: 'x64',
      DSH_DESKTOP_UNSIGNED: '1',
    }, 'win32', 'x64')
    expect(winX64.artifactName).toBe('HeyBuddy-${version}-${os}-${arch}-unsigned.${ext}')
    expect(winX64.extraMetadata.dshDesktopTarget).toBe('win-x64')

    const win7Ia32 = createElectronBuilderConfig({
      ...base,
      DSH_DESKTOP_TARGET: 'win7-ia32',
      DSH_DESKTOP_GATEWAY_UPDATE_ORIGIN: 'http://127.0.0.1:3000',
      DSH_DESKTOP_UNSIGNED: '1',
    }, 'win32', 'x64')
    expect(win7Ia32.artifactName).toBe('HeyBuddy-${version}-win7-ia32-unsigned.${ext}')
    expect(win7Ia32.extraMetadata.dshDesktopTarget).toBe('win7-ia32')

    const kylinArm = createElectronBuilderConfig({
      ...base,
      DSH_DESKTOP_TARGET: 'kylin-arm64',
    }, 'linux', 'arm64')
    expect(kylinArm.artifactName).toBe('HeyBuddy-${version}-kylin-arm64.${ext}')
    expect(kylinArm.extraMetadata.dshDesktopTarget).toBe('kylin-arm64')
    expect(kylinArm.linux).toMatchObject({
      executableName: 'heybuddy',
      target: ['deb', 'tar.gz'],
      category: 'Development',
    })
    expect(kylinArm.deb.depends).toEqual(expect.arrayContaining(['libgtk-3-0', 'libsecret-1-0']))
    expect(kylinArm.deb.recommends).toEqual(expect.arrayContaining(['fcitx-frontend-gtk3 | fcitx5-frontend-gtk3']))
    const macArm = createElectronBuilderConfig({
      DSH_DESKTOP_APP_ID: 'com.heybuddy.desktop.local',
      DSH_DESKTOP_MACOS_SELF_SIGNED: '1',
      DSH_DESKTOP_MACOS_SIGNING_IDENTITY: 'A'.repeat(40),
      DSH_DESKTOP_MACOS_CERTIFICATE_SHA256: 'B'.repeat(64),
      DSH_DESKTOP_MACOS_CERTIFICATE_COMMON_NAME: 'HeyBuddy Local Test',
      DSH_DESKTOP_TARGET: 'mac-arm64',
      DSH_DESKTOP_GATEWAY_UPDATE_ORIGIN: 'https://ai.linyeyun.cn',
    }, 'darwin', 'arm64')
    expect(macArm.extraMetadata.dshDesktopTarget).toBe('mac-arm64')
    expect(macArm.extraMetadata.dshGatewayUpdateOrigin).toBe('https://ai.linyeyun.cn')
  })

  it('packages every preload entry point the shell loads', async () => {
    const { readdirSync, readFileSync } = await import('node:fs')
    const sourceDirectory = new URL('../src/', import.meta.url)
    const referenced = new Set<string>()
    for (const entry of readdirSync(sourceDirectory, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      for (const match of readFileSync(new URL(entry.name, sourceDirectory), 'utf8').matchAll(/preload-[a-z-]+\.cjs/gu)) referenced.add(match[0])
    }
    expect(referenced.size).toBeGreaterThan(0)
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const config = createElectronBuilderConfig({
      DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_AUTO_UPDATE_ENV: 'production',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://harness-test.deepseek.com',
      DSH_DESKTOP_MANDATORY_UPDATE_PROD_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MACOS_SIGNING_IDENTITY: 'Example Company (TEAMID1234)',
      DSH_DESKTOP_MACOS_TEAM_ID: 'TEAMID1234',
      APPLE_KEYCHAIN_PROFILE: 'installer-test',
    }, 'darwin', 'arm64')
    const packaged = new Set(config.files.filter((entry): entry is string => typeof entry === 'string'))
    for (const name of referenced) expect(packaged.has(`lib/${name}`)).toBe(true)
  })

  it('embeds configured extension metadata and writes or removes installer-log-config.nsh on win32 beforeBuild', async () => {
    const { desktopTargetBuildPaths } = await import('../scripts/desktop-build-paths.mjs')
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const installerConfigPath = join(desktopTargetBuildPaths('win-x64').root, 'installer-ui', 'installer-log-config.nsh')
    const baseEnv = {
      DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
      DSH_DESKTOP_TARGET_PLATFORM: 'win32',
      DSH_DESKTOP_TARGET_ARCH: 'x64',
      DSH_DESKTOP_UNSIGNED: '1',
    }
    try {
      const bare = createElectronBuilderConfig(baseEnv, 'win32', 'x64')
      expect(bare.extraMetadata).not.toHaveProperty('dshBuiltinBundles')
      expect(bare.extraMetadata).not.toHaveProperty('dshLogUploadUrl')
      expect(bare.extraMetadata).not.toHaveProperty('dshLogUploadKey')

      const configured = createElectronBuilderConfig({
        ...baseEnv,
        DSH_DESKTOP_BUILTIN_BUNDLES: '@example/bundle-a, @example/bundle-b',
        DSH_DESKTOP_AUTH_NAMESPACE: 'exampleAuth',
        DSH_DESKTOP_LOG_UPLOAD_URL: 'https://collector.example.test/api/desktop/log/upload',
        DSH_DESKTOP_LOG_UPLOAD_KEY: 'installer-secret-key',
        DSH_DESKTOP_PRODUCT_ID: 'example-desktop',
        DSH_DESKTOP_PRODUCT_URL: 'https://example.com',
      }, 'win32', 'x64')
      expect(configured.extraMetadata).toMatchObject({
        dshBuiltinBundles: ['@example/bundle-a', '@example/bundle-b'],
        dshAuthNamespace: 'exampleAuth',
        dshLogUploadUrl: 'https://collector.example.test/api/desktop/log/upload',
        dshLogUploadKey: 'installer-secret-key',
        dshProductId: 'example-desktop',
        dshProductUrl: 'https://example.com',
      })

      execute.mockClear()
      await configured.beforeBuild()
      expect(existsSync(installerConfigPath)).toBe(true)
      const nsh = readFileSync(installerConfigPath, 'utf8')
      expect(nsh).toContain('!define INSTALLER_LOG_UPLOAD_URL "https://collector.example.test/api/desktop/log/upload-raw"')
      expect(nsh).toContain('!define INSTALLER_LOG_UPLOAD_KEY "installer-secret-key"')

      await bare.beforeBuild()
      expect(existsSync(installerConfigPath)).toBe(false)
    } finally {
      rmSync(installerConfigPath, { force: true })
    }
  })
})

it.each(['win7-ia32', 'win7-x64', 'win-x64', 'kylin-x64', 'kylin-arm64', 'mac-arm64'])(
  'seals separate RC and stable identities over the same %s inputs before signing', async (target) => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const mac = target === 'mac-arm64'
    const config = (version: string, channel: string) => createElectronBuilderConfig({
      DSH_DESKTOP_APP_ID: mac ? 'com.heybuddy.desktop.local' : 'com.example.installer',
      DSH_DESKTOP_GATEWAY_UPDATE_ORIGIN: 'https://gateway.example.com',
      DSH_DESKTOP_TARGET: target,
      DSH_DESKTOP_BUILD_VERSION: version,
      DSH_DESKTOP_BUILD_VERSION_SOURCE: 'tag',
      DSH_DESKTOP_UPDATE_CHANNEL: channel,
      ...(mac ? {
        DSH_DESKTOP_MACOS_SELF_SIGNED: '1',
        DSH_DESKTOP_MACOS_SIGNING_IDENTITY: 'A'.repeat(40),
        DSH_DESKTOP_MACOS_CERTIFICATE_SHA256: 'B'.repeat(64),
        DSH_DESKTOP_MACOS_CERTIFICATE_COMMON_NAME: 'HeyBuddy Local Test',
      } : {
        DSH_DESKTOP_UNSIGNED: '1',
        DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
        DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
      }),
    })
    expect(() => config('1.3.0-rc.8', 'stable')).toThrow('must match')
    expect(() => config('1.3.0', 'test')).toThrow('must match')
    expect(() => config('1.3.0-rc.256', 'test')).toThrow('RC sequence')
    const rc = config('1.3.0-rc.8', 'test')
    const stable = config('1.3.0', 'stable')
    expect(rc.extraMetadata).toMatchObject({ version: '1.3.0-rc.8', dshDesktopUpdateChannel: 'test', dshDesktopTarget: target })
    expect(stable.extraMetadata).toMatchObject({ version: '1.3.0', dshDesktopUpdateChannel: 'stable', dshDesktopTarget: target })
    expect(rc.appId).toBe(stable.appId)
    expect(rc.files).toEqual(stable.files)
    expect(rc.extraResources).toEqual(stable.extraResources)
    expect(rc.artifactName).toEqual(stable.artifactName)
    if (mac) {
      expect(rc.mac).toMatchObject({ bundleShortVersion: '1.3.0', bundleVersion: '1.3.0fc8', forceCodeSigning: true })
      expect(stable.mac).toMatchObject({ bundleShortVersion: '1.3.0', bundleVersion: '1.3.0', forceCodeSigning: true })
    } else if (target.startsWith('win')) {
      expect(rc).toMatchObject({ buildNumber: '8', buildVersion: '1.3.0.8', nsis: { differentialPackage: true } })
      expect(stable).toMatchObject({ buildNumber: '65535', buildVersion: '1.3.0.65535' })
    } else {
      expect(rc.linux.target).toEqual(['deb', 'tar.gz'])
      expect(rc.buildNumber).toBeUndefined()
    }
  },
)
