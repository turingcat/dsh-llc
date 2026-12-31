import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadDesktopPackageEnvironment, validateDesktopPackageEnvironment } from '../scripts/desktop-package-environment.mjs'
import { resolveWindowsPackageSettings } from '../scripts/windows-package-settings.mjs'

const WINDOWS = { platform: 'win32', arch: 'x64', name: 'win-x64' } as const
const MACOS = { platform: 'darwin', arch: 'arm64', name: 'mac-arm64' } as const
const LINUX = { platform: 'linux', arch: 'x64', name: 'kylin-x64' } as const
const POLICY = { DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
  DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }) }
const RELEASE = { ...POLICY, DSH_DESKTOP_APP_ID: 'com.example.desktop', DOWNLOAD_TEST_ORIGIN: 'https://updates.example.com',
  DOWNLOAD_TEST_RELEASE_ID: '0123456789abcdef0123456789abcdef' }
const MAC_IDENTITY = { DSH_DESKTOP_MACOS_SIGNING_IDENTITY: 'Example Company (TEAMID1234)', DSH_DESKTOP_MACOS_TEAM_ID: 'TEAMID1234' }

async function withDirectory(action: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'desktop-env-'))
  try {
    await action(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

describe('Desktop local packaging configuration', () => {
  it('loads explicit self-signed mode without release files and rejects Apple credentials in local overrides', async () => {
    await withDirectory(async (directory) => {
      const options = { selfSigned: true }
      const env = loadDesktopPackageEnvironment('darwin', { APPLE_ID: 'stale', CSC_LINK: 'stale.p12',
        DSH_DESKTOP_MACOS_SELF_SIGNED: '0' }, directory, options)
      expect(env).toMatchObject({ DSH_DESKTOP_APP_ID: 'com.heybuddy.desktop.local', DSH_DESKTOP_MACOS_SELF_SIGNED: '1' })
      expect(env.APPLE_ID).toBeUndefined()
      expect(env.CSC_LINK).toBeUndefined()
      expect(() => { validateDesktopPackageEnvironment(env, MACOS, options) }).not.toThrow()
      expect(() => { validateDesktopPackageEnvironment(env, MACOS) }).toThrow()
      await writeFile(join(directory, '.env.macos.self-signed'), 'CSC_LINK=private.p12\n')
      expect(() => loadDesktopPackageEnvironment('darwin', {}, directory, options)).toThrow('unsupported local setting CSC_LINK')
      expect(() => loadDesktopPackageEnvironment('win32', {}, directory, options)).toThrow('self-signed requires macOS')
    })
  })
  it('takes cache concurrency from the Windows file and defaults to four without ambient overrides', async () => {
    await withDirectory(async (directory) => {
      const parent = { DSH_DESKTOP_WINDOWS_SIGNATURE_CACHE_CONCURRENCY: '8' }
      await writeFile(join(directory, '.env.windows'), '')
      expect(resolveWindowsPackageSettings(loadDesktopPackageEnvironment('win32', parent, directory)).signatureCacheConcurrency).toBe(4)
      await writeFile(join(directory, '.env.windows'), 'DSH_DESKTOP_WINDOWS_SIGNATURE_CACHE_CONCURRENCY=2\n')
      expect(resolveWindowsPackageSettings(loadDesktopPackageEnvironment('win32', parent, directory)).signatureCacheConcurrency).toBe(2)
    })
  })

  it.each(['1', '2', '4', '8'])('accepts cache concurrency %s', (value) => {
    const settings = resolveWindowsPackageSettings({ DSH_DESKTOP_WINDOWS_SIGNATURE_CACHE_CONCURRENCY: value })
    expect(settings.signatureCacheConcurrency).toBe(Number(value))
  })

  it.each(['', '0', '-1', '9', '1.5', 'Infinity', '01'])('rejects invalid cache concurrency %s', (value) => {
    expect(() => resolveWindowsPackageSettings({ DSH_DESKTOP_WINDOWS_SIGNATURE_CACHE_CONCURRENCY: value })).toThrow('integer from 1 to 8')
    for (const options of [{ unsigned: true }, { prepareOnly: true }]) {
      expect(() => {
        validateDesktopPackageEnvironment({ ...RELEASE, DSH_DESKTOP_WINDOWS_SIGNATURE_CACHE_CONCURRENCY: value }, WINDOWS, options)
      }).toThrow('integer from 1 to 8')
    }
  })

  it('selects the platform file, preserves literal secrets, and excludes stale ambient release settings', async () => {
    await withDirectory(async (directory) => {
      await writeFile(join(directory, '.env.windows'), '\uFEFFDSH_DESKTOP_APP_ID=com.example.windows\r\nDSH_DESKTOP_WINDOWS_TOKEN_PIN=" #!$%&literal "\r\nDSH_DESKTOP_WINDOWS_CER_FILE="keys/public certificate.cer"\r\n')
      await writeFile(join(directory, '.env.macos'), 'DSH_DESKTOP_APP_ID=com.example.mac\nAPPLE_KEYCHAIN_PROFILE=release\nCSC_LINK=keys/signing.p12\nCSC_KEY_PASSWORD=" # literal "\n')
      const parent = {
        PATH: 'build-tools', DSH_DESKTOP_APP_ID: 'com.stale.desktop',
        DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: '{"origin":"https://stale.example.com"}',
        dsh_desktop_mandatory_update_config: 'stale-policy',
        DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://stale.example.com',
        dsh_desktop_mandatory_update_prod_origin: 'https://stale.example.com',
        DSH_DESKTOP_WINDOWS_TOKEN_PIN: 'stale-pin', APPLE_ID: 'stale-apple-id',
        CSC_LINK: 'stale-certificate', DOWNLOAD_TEST_ORIGIN: 'https://stale.example.com',
        DOWNLOAD_TEST_RELEASE_ID: 'a'.repeat(32), download_test_release_id: 'b'.repeat(32),
        dsh_desktop_windows_key_container: 'case-insensitive-stale-container',
      }
      expect(loadDesktopPackageEnvironment('win32', parent, directory)).toEqual({
        PATH: 'build-tools', DSH_DESKTOP_APP_ID: 'com.example.windows',
        DSH_DESKTOP_WINDOWS_TOKEN_PIN: ' #!$%&literal ',
        DSH_DESKTOP_WINDOWS_CER_FILE: join(directory, 'keys', 'public certificate.cer'),
      })
      expect(loadDesktopPackageEnvironment('darwin', parent, directory)).toEqual({
        PATH: 'build-tools', DSH_DESKTOP_APP_ID: 'com.example.mac', APPLE_KEYCHAIN_PROFILE: 'release',
        CSC_LINK: join(directory, 'keys/signing.p12'), CSC_KEY_PASSWORD: ' # literal ',
      })
      expect(parent.DSH_DESKTOP_WINDOWS_TOKEN_PIN).toBe('stale-pin')
      expect(parent.dsh_desktop_mandatory_update_config).toBe('stale-policy')
    })
  })

  it.each(['win32', 'darwin'] as const)('owns the %s release ID in its platform file', async (platform) => {
    await withDirectory(async (directory) => {
      const settings = Object.entries(RELEASE).map(([name, value]) => `${name}='${value}'`).join('\n') + '\n'
      const file = join(directory, platform === 'win32' ? '.env.windows' : '.env.macos')
      const parent = { DOWNLOAD_TEST_RELEASE_ID: 'a'.repeat(32) }
      await writeFile(file, settings)
      expect(loadDesktopPackageEnvironment(platform, parent, directory).DOWNLOAD_TEST_RELEASE_ID).toBe(RELEASE.DOWNLOAD_TEST_RELEASE_ID)
      await writeFile(file, settings.replace(`DOWNLOAD_TEST_RELEASE_ID='${RELEASE.DOWNLOAD_TEST_RELEASE_ID}'\n`, ''))
      const missing = loadDesktopPackageEnvironment(platform, parent, directory)
      expect(missing.DOWNLOAD_TEST_RELEASE_ID).toBeUndefined()
      expect(() => {
        validateDesktopPackageEnvironment(missing, platform === 'win32' ? WINDOWS : MACOS)
      }).toThrow(/DOWNLOAD_TEST_RELEASE_ID/u)
      expect(parent.DOWNLOAD_TEST_RELEASE_ID).toBe('a'.repeat(32))
    })
  })

  it('loads mandatory update origins and options only from the platform file without changing its parent', async () => {
    await withDirectory(async (directory) => {
      const windowsPolicy = JSON.stringify({ intervalMs: 5000, allowedPageOrigins: ['https://download.example.invalid'] })
      const macPolicy = JSON.stringify({ intervalMs: 6000, allowedPageOrigins: ['https://download.example.invalid'] })
      const origins = { DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://test.example.invalid',
        DSH_DESKTOP_MANDATORY_UPDATE_PROD_ORIGIN: 'https://prod.example.invalid' }
      const lines = Object.entries(origins).map(([key, value]) => `${key}=${value}\n`).join('')
      await writeFile(join(directory, '.env.windows'), `${lines}DSH_DESKTOP_MANDATORY_UPDATE_CONFIG='${windowsPolicy}'\n`)
      await writeFile(join(directory, '.env.macos'), `${lines}DSH_DESKTOP_MANDATORY_UPDATE_CONFIG='${macPolicy}'\n`)
      const parent = { DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: 'stale-policy' }
      expect(loadDesktopPackageEnvironment('win32', parent, directory)).toEqual({ ...origins, DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: windowsPolicy })
      expect(loadDesktopPackageEnvironment('darwin', parent, directory)).toEqual({ ...origins, DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: macPolicy })
      expect(parent).toEqual({ DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: 'stale-policy' })
    })
  })

  it('requires the local file even when ambient configuration exists and rejects other-platform fields', async () => {
    await withDirectory(async (directory) => {
      expect(() => loadDesktopPackageEnvironment('win32', RELEASE, directory)).toThrow(/copy .*\.env.windows.example/u)
      await writeFile(join(directory, '.env.windows'), 'APPLE_APP_SPECIFIC_PASSWORD=secret-sentinel\n')
      expect(() => loadDesktopPackageEnvironment('win32', {}, directory)).toThrow(/unsupported setting APPLE_APP_SPECIFIC_PASSWORD/u)
      expect(() => loadDesktopPackageEnvironment('win32', {}, directory)).not.toThrow(/secret-sentinel/u)
    })
  })

  it('checks application and update configuration before Windows credentials while preserving unsigned and preparation modes', () => {
    expect(() => {
      validateDesktopPackageEnvironment({}, WINDOWS, { unsigned: true })
    }).toThrow(/DSH_DESKTOP_APP_ID/u)
    expect(() => {
      validateDesktopPackageEnvironment({ DSH_DESKTOP_APP_ID: 'invalid' }, WINDOWS)
    }).toThrow(/reverse-DNS/u)
    expect(() => {
      validateDesktopPackageEnvironment({ ...POLICY, DSH_DESKTOP_APP_ID: RELEASE.DSH_DESKTOP_APP_ID }, WINDOWS)
    }).toThrow(/DOWNLOAD_TEST_ORIGIN/u)
    expect(() => {
      validateDesktopPackageEnvironment(RELEASE, WINDOWS)
    }).toThrow(/DSH_DESKTOP_WINDOWS_CER_FILE/u)
    expect(() => {
      validateDesktopPackageEnvironment({ ...POLICY, DSH_DESKTOP_APP_ID: RELEASE.DSH_DESKTOP_APP_ID }, WINDOWS, { unsigned: true })
    }).not.toThrow()
    expect(() => {
      validateDesktopPackageEnvironment({ ...POLICY, DSH_DESKTOP_APP_ID: RELEASE.DSH_DESKTOP_APP_ID }, WINDOWS, { prepareOnly: true })
    }).not.toThrow()
  })

  it('accepts one local npm registry mirror and rejects other registry forms', () => {
    const release = { ...POLICY, DSH_DESKTOP_APP_ID: RELEASE.DSH_DESKTOP_APP_ID }
    expect(() => {
      validateDesktopPackageEnvironment({ ...release, DSH_DESKTOP_NPM_REGISTRY: 'https://registry.npmmirror.com/' }, WINDOWS, { unsigned: true })
    }).not.toThrow()
    for (const value of ['http://registry.example.com/', 'https://registry.example.com/path', 'https://user:secret@registry.example.com/', 'not-a-url']) {
      expect(() => {
        validateDesktopPackageEnvironment({ ...release, DSH_DESKTOP_NPM_REGISTRY: value }, WINDOWS, { unsigned: true })
      }).toThrow(/DSH_DESKTOP_NPM_REGISTRY/u)
    }
  })

  it('rejects incomplete macOS identity and credentials and checks referenced files without contacting Apple', async () => {
    expect(() => {
      validateDesktopPackageEnvironment(RELEASE, MACOS)
    }).toThrow(/DSH_DESKTOP_MACOS_SIGNING_IDENTITY/u)
    expect(() => {
      validateDesktopPackageEnvironment({ ...RELEASE, ...MAC_IDENTITY }, MACOS)
    }).toThrow(/macOS packaging requires/u)
    expect(() => {
      validateDesktopPackageEnvironment({ ...RELEASE, ...MAC_IDENTITY, APPLE_API_KEY: 'missing.p8' }, MACOS)
    }).toThrow(/APPLE_API_KEY_ID/u)
    expect(() => {
      validateDesktopPackageEnvironment({ ...RELEASE, ...MAC_IDENTITY, APPLE_KEYCHAIN_PROFILE: 'release' }, MACOS)
    }).toThrow(/CSC_LINK/u)
    expect(() => {
      validateDesktopPackageEnvironment({ ...RELEASE, ...MAC_IDENTITY, APPLE_KEYCHAIN_PROFILE: 'release', APPLE_API_KEY: '' }, MACOS)
    }).toThrow(/exactly one macOS notarization strategy/u)
    expect(() => {
      validateDesktopPackageEnvironment({ ...RELEASE, ...MAC_IDENTITY, APPLE_ID: 'user@example.com', APPLE_APP_SPECIFIC_PASSWORD: 'fixture', APPLE_TEAM_ID: 'TEAMID1234' }, MACOS)
    }).toThrow(/CSC_LINK/u)
    await withDirectory(async (directory) => {
      const appleApiKey = join(directory, 'AuthKey.p8')
      const environment = { ...RELEASE, ...MAC_IDENTITY, CSC_LINK: appleApiKey, CSC_KEY_PASSWORD: '', APPLE_API_KEY: appleApiKey, APPLE_API_KEY_ID: 'TEST123456', APPLE_API_ISSUER: '11111111-2222-3333-4444-555555555555' }
      expect(() => {
        validateDesktopPackageEnvironment(environment, MACOS)
      }).toThrow(/APPLE_API_KEY must identify a readable local file/u)
      await writeFile(appleApiKey, 'local-file-fixture')
      expect(() => {
        validateDesktopPackageEnvironment(environment, MACOS)
      }).not.toThrow()
      expect(() => {
        validateDesktopPackageEnvironment({ ...environment, CSC_KEY_PASSWORD: undefined }, MACOS)
      }).toThrow(/CSC_KEY_PASSWORD/u)
      expect(() => { validateDesktopPackageEnvironment({ ...environment, CSC_LINK: directory }, MACOS) }).toThrow(/CSC_LINK/u)
      expect(() => { validateDesktopPackageEnvironment({ ...environment, CSC_LINK: 'missing.p12' }, MACOS, { prepareOnly: true }) }).toThrow(/CSC_LINK/u)
      expect(() => {
        validateDesktopPackageEnvironment({ ...RELEASE, ...MAC_IDENTITY, APPLE_KEYCHAIN_PROFILE: 'release', APPLE_KEYCHAIN: directory }, MACOS)
      }).toThrow(/APPLE_KEYCHAIN/u)
    })
  })
})

it('owns macOS tuning in the local file and validates it before signing credentials', async () => {
  await withDirectory(async (directory) => {
    await writeFile(join(directory, '.env.macos'), 'DSH_DESKTOP_MACOS_PACK_CONCURRENCY=2\nDSH_DESKTOP_MACOS_DOWNLOAD_PROXY=http://proxy.example:8080\nDSH_DESKTOP_MACOS_NOTARIZATION_PROXY=\n')
    const env = loadDesktopPackageEnvironment('darwin', { DSH_DESKTOP_MACOS_PACK_CONCURRENCY: '99' }, directory)
    expect(env.DSH_DESKTOP_MACOS_PACK_CONCURRENCY).toBe('2')
    expect(env.DSH_DESKTOP_MACOS_NOTARIZATION_PROXY).toBe('')
    expect(() =>{  validateDesktopPackageEnvironment({ ...RELEASE, DSH_DESKTOP_MACOS_PACK_CONCURRENCY: '' }, MACOS) }).toThrow('PACK_CONCURRENCY')
    expect(() =>{  validateDesktopPackageEnvironment({ ...RELEASE, DSH_DESKTOP_MACOS_NOTARIZATION_PROXY: 'socks5://localhost:8080' }, MACOS) }).toThrow('NOTARIZATION_PROXY')
  })
})

describe('Desktop extension environment settings', () => {
  it('loads and validates extension settings, resolving relative paths and keeping self-signed secret-free', async () => {
    const { mkdir } = await import('node:fs/promises')
    await withDirectory(async (directory) => {
      const pluginsDir = join(directory, 'ext-plugins')
      const sidecarDir = join(directory, 'sidecar')
      await mkdir(pluginsDir)
      await mkdir(sidecarDir)
      await writeFile(join(sidecarDir, 'run.py'), '')
      await writeFile(join(sidecarDir, 'runtime-lock.json'), '{}')
      await writeFile(join(directory, '.env.windows'), [
        'DSH_DESKTOP_APP_ID=com.example.desktop',
        'DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN=https://policy.example.com',
        'DSH_DESKTOP_MANDATORY_UPDATE_CONFIG=\'{"allowedAuthOrigins":["https://login.example.com"]}\'',
        'DSH_DESKTOP_BUILTIN_BUNDLES=" @example/bundle-a , @example/bundle-b , @example/bundle-a "',
        'DSH_DESKTOP_BASE_BUNDLE=prebuilt/base.tar.gz',
        'DSH_DESKTOP_EXTRA_PLUGINS_DIR=ext-plugins',
        'DSH_DESKTOP_OA_SIDECAR_DIR=sidecar',
        'DSH_DESKTOP_AUTH_NAMESPACE=exampleAuth',
        'DSH_DESKTOP_LOG_UPLOAD_URL=https://collector.example.test/api/desktop/log/upload',
        'DSH_DESKTOP_LOG_UPLOAD_KEY=upload_key-01',
        'DSH_DESKTOP_PRODUCT_ID=example-desktop',
        'DSH_DESKTOP_PRODUCT_URL=https://example.com',
        '',
      ].join('\n'))
      const loaded = loadDesktopPackageEnvironment('win32', {
        DSH_DESKTOP_BASE_BUNDLE: 'stale/base.tar.gz',
        DSH_DESKTOP_BUILTIN_BUNDLES: 'stale-bundle',
        DSH_DESKTOP_LOG_UPLOAD_KEY: 'stale-key',
      }, directory)
      expect(loaded.DSH_DESKTOP_BASE_BUNDLE).toBe(join(directory, 'prebuilt', 'base.tar.gz'))
      expect(loaded.DSH_DESKTOP_EXTRA_PLUGINS_DIR).toBe(pluginsDir)
      expect(loaded.DSH_DESKTOP_OA_SIDECAR_DIR).toBe(sidecarDir)
      expect(() => { validateDesktopPackageEnvironment(loaded, WINDOWS, { unsigned: true }) }).not.toThrow()

      await writeFile(
        join(directory, '.env.macos.self-signed'),
        'DSH_DESKTOP_OA_SIDECAR_DIR=none\nDSH_DESKTOP_BUILTIN_BUNDLES=@example/bundle-a\nDSH_DESKTOP_BASE_BUNDLE=prebuilt/local-base.tar.gz\nDSH_DESKTOP_GATEWAY_UPDATE_ORIGIN=https://ai.linyeyun.cn\n',
      )
      const selfSigned = loadDesktopPackageEnvironment('darwin', {}, directory, { selfSigned: true })
      expect(selfSigned.DSH_DESKTOP_OA_SIDECAR_DIR).toBe('none')
      expect(selfSigned.DSH_DESKTOP_BASE_BUNDLE).toBe(join(directory, 'prebuilt', 'local-base.tar.gz'))
      expect(selfSigned.DSH_DESKTOP_GATEWAY_UPDATE_ORIGIN).toBe('https://ai.linyeyun.cn')
      expect(() => { validateDesktopPackageEnvironment(selfSigned, MACOS, { selfSigned: true }) }).not.toThrow()

      await writeFile(join(directory, '.env.macos.self-signed'), 'DSH_DESKTOP_LOG_UPLOAD_KEY=forbidden\n')
      expect(() => loadDesktopPackageEnvironment('darwin', {}, directory, { selfSigned: true })).toThrow('unsupported local setting')
    })
  })

  it('rejects malformed extension values and unreadable plugin or sidecar directories', async () => {
    const base = { ...POLICY, DSH_DESKTOP_APP_ID: RELEASE.DSH_DESKTOP_APP_ID }
    expect(() => { validateDesktopPackageEnvironment({ ...base, DSH_DESKTOP_BUILTIN_BUNDLES: 'INVALID NAME' }, WINDOWS, { unsigned: true }) })
      .toThrow(/invalid bundle package name/u)
    expect(() => { validateDesktopPackageEnvironment({ ...base, DSH_DESKTOP_AUTH_NAMESPACE: '123bad' }, WINDOWS, { unsigned: true }) })
      .toThrow(/DSH_DESKTOP_AUTH_NAMESPACE/u)
    expect(() => { validateDesktopPackageEnvironment({ ...base, DSH_DESKTOP_LOG_UPLOAD_URL: 'https://collector.example.test/"bad' }, WINDOWS, { unsigned: true }) })
      .toThrow(/DSH_DESKTOP_LOG_UPLOAD_URL/u)
    expect(() => { validateDesktopPackageEnvironment({ ...base, DSH_DESKTOP_LOG_UPLOAD_URL: 'https://user:pass@collector.example.test/log' }, WINDOWS, { unsigned: true }) })
      .toThrow(/without credentials/u)
    expect(() => { validateDesktopPackageEnvironment({ ...base, DSH_DESKTOP_PRODUCT_ID: 'UPPER_BAD' }, WINDOWS, { unsigned: true }) })
      .toThrow(/DSH_DESKTOP_PRODUCT_ID/u)
    expect(() => { validateDesktopPackageEnvironment({ ...base, DSH_DESKTOP_PRODUCT_URL: 'http://insecure.example.com' }, WINDOWS, { unsigned: true }) })
      .toThrow(/HTTPS URL/u)
    await withDirectory(async (directory) => {
      expect(() => { validateDesktopPackageEnvironment({ ...base, DSH_DESKTOP_EXTRA_PLUGINS_DIR: join(directory, 'missing') }, WINDOWS, { unsigned: true }) })
        .toThrow(/DSH_DESKTOP_EXTRA_PLUGINS_DIR/u)
      expect(() => { validateDesktopPackageEnvironment({ ...base, DSH_DESKTOP_OA_SIDECAR_DIR: directory }, WINDOWS, { unsigned: true }) })
        .toThrow(/DSH_DESKTOP_OA_SIDECAR_DIR/u)
    })
  })

  it('loads .env.linux for Linux targets, rejects Windows/macOS settings, and skips hardware signing requirements', async () => {
    await withDirectory(async (directory) => {
      await writeFile(join(directory, '.env.linux'), [
        'DSH_DESKTOP_APP_ID=com.example.kylin',
        'DSH_DESKTOP_AUTO_UPDATE_ENV=test',
        'DOWNLOAD_TEST_ORIGIN=https://updates.example.com',
        'DOWNLOAD_TEST_RELEASE_ID=0123456789abcdef0123456789abcdef',
        'DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN=https://policy.example.com',
        'DSH_DESKTOP_MANDATORY_UPDATE_CONFIG=\'{"allowedAuthOrigins":["https://login.example.com"]}\'',
        '',
      ].join('\n'))
      const loaded = loadDesktopPackageEnvironment('linux', { DSH_DESKTOP_WINDOWS_TOKEN_PIN: 'stale-pin' }, directory)
      expect(loaded.DSH_DESKTOP_APP_ID).toBe('com.example.kylin')
      expect(loaded.DSH_DESKTOP_WINDOWS_TOKEN_PIN).toBeUndefined()
      expect(() => { validateDesktopPackageEnvironment(loaded, LINUX) }).not.toThrow()
      expect(() => { validateDesktopPackageEnvironment(loaded, LINUX, { unsigned: true }) }).not.toThrow()

      await writeFile(join(directory, '.env.linux'), 'DSH_DESKTOP_WINDOWS_TOKEN_PIN=forbidden\n')
      expect(() => loadDesktopPackageEnvironment('linux', {}, directory)).toThrow(/unsupported setting DSH_DESKTOP_WINDOWS_TOKEN_PIN/u)
    })
  })
})

it.each([
  ['win32', '.env.windows'], ['linux', '.env.linux'], ['darwin', '.env.macos.self-signed'],
] as const)('takes the gateway choice only from the %s packaging file', async (platform, name) => {
  await withDirectory(async (directory) => {
    const options = { selfSigned: platform === 'darwin' }
    const file = join(directory, name)
    const parent = { DSH_DESKTOP_UPDATE_CHANNEL: 'stable' }
    await writeFile(file, '')
    expect(loadDesktopPackageEnvironment(platform, parent, directory, options).DSH_DESKTOP_UPDATE_CHANNEL).toBeUndefined()
    await writeFile(file, 'DSH_DESKTOP_UPDATE_CHANNEL=test')
    expect(() => loadDesktopPackageEnvironment(platform, parent, directory, options)).toThrow('requires DSH_DESKTOP_GATEWAY_UPDATE_ORIGIN')
    await writeFile(file, 'DSH_DESKTOP_UPDATE_CHANNEL=test\nDSH_DESKTOP_GATEWAY_UPDATE_ORIGIN=https://gateway.example.com')
    expect(loadDesktopPackageEnvironment(platform, parent, directory, options).DSH_DESKTOP_UPDATE_CHANNEL).toBe('test')
  })
})
