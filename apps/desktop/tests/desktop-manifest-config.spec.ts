import { describe, expect, it } from 'vitest'
import { DEFAULT_DESKTOP_PRODUCT_ID, resolveDesktopRuntimeExtensionConfig } from '../src/desktop-manifest-config.ts'
import { needsWelcome } from '../src/welcome-api.ts'

describe('resolveDesktopRuntimeExtensionConfig', () => {
  it('returns safe base defaults when neither manifest nor env configures extensions', () => {
    expect(resolveDesktopRuntimeExtensionConfig({}, false, {})).toEqual({
      builtinBundles: [],
      authNamespace: undefined,
      logUploadUrl: undefined,
      logUploadKey: undefined,
      productId: DEFAULT_DESKTOP_PRODUCT_ID,
      productUrl: undefined,
    })
  })

  it('ignores ambient environment overrides in packaged builds and validates manifest fields', () => {
    const manifest = {
      dshBuiltinBundles: ['@example/bundle-a', '@example/bundle-a'],
      dshAuthNamespace: 'exampleAuth',
      dshLogUploadUrl: 'https://collector.example.test/api/desktop/log/upload',
      dshLogUploadKey: 'packaged-key-1',
      dshProductId: 'example-desktop',
      dshProductUrl: 'https://example.com',
    }
    const env = {
      DSH_DESKTOP_BUILTIN_BUNDLES: '@override/bundle',
      DSH_DESKTOP_AUTH_NAMESPACE: 'overrideAuth',
      DSH_DESKTOP_LOG_UPLOAD_URL: 'https://override.example.test/upload',
      DSH_DESKTOP_LOG_UPLOAD_KEY: 'override-key',
      DSH_DESKTOP_PRODUCT_ID: 'override-desktop',
      DSH_DESKTOP_PRODUCT_URL: 'https://override.example.com',
    }
    expect(resolveDesktopRuntimeExtensionConfig(manifest, true, env)).toEqual({
      builtinBundles: ['@example/bundle-a'],
      authNamespace: 'exampleAuth',
      logUploadUrl: 'https://collector.example.test/api/desktop/log/upload',
      logUploadKey: 'packaged-key-1',
      productId: 'example-desktop',
      productUrl: 'https://example.com',
    })
  })

  it('prefers non-empty env overrides in development and falls back to manifest on empty env', () => {
    const manifest = {
      dshBuiltinBundles: ['@example/from-manifest'],
      dshAuthNamespace: 'manifestAuth',
      dshLogUploadUrl: 'https://manifest.example.test/upload',
      dshLogUploadKey: 'manifest-key',
      dshProductId: 'manifest-desktop',
      dshProductUrl: 'https://manifest.example.com',
    }
    expect(resolveDesktopRuntimeExtensionConfig(manifest, false, {
      DSH_DESKTOP_BUILTIN_BUNDLES: '@example/from-env',
      DSH_DESKTOP_AUTH_NAMESPACE: '',
      DSH_DESKTOP_LOG_UPLOAD_URL: '   ',
      DSH_DESKTOP_PRODUCT_ID: 'env-desktop',
      DSH_DESKTOP_PRODUCT_URL: 'https://env.example.com',
    })).toEqual({
      builtinBundles: ['@example/from-env'],
      authNamespace: 'manifestAuth',
      logUploadUrl: 'https://manifest.example.test/upload',
      logUploadKey: 'manifest-key',
      productId: 'env-desktop',
      productUrl: 'https://env.example.com',
    })
  })

  it('rejects malformed manifest extension fields', () => {
    expect(() => resolveDesktopRuntimeExtensionConfig({ dshBuiltinBundles: 'not-an-array' }, true))
      .toThrow(/dshBuiltinBundles must be an array/u)
    expect(() => resolveDesktopRuntimeExtensionConfig({ dshAuthNamespace: '1bad' }, true))
      .toThrow(/authNamespace/u)
    expect(() => resolveDesktopRuntimeExtensionConfig({ dshLogUploadUrl: 'ftp://example.com/log' }, true))
      .toThrow(/HTTP or HTTPS URL/u)
    expect(() => resolveDesktopRuntimeExtensionConfig({ dshLogUploadKey: 'bad key' }, true))
      .toThrow(/logUploadKey/u)
    expect(() => resolveDesktopRuntimeExtensionConfig({ dshProductId: 'BAD' }, true))
      .toThrow(/productId/u)
    expect(() => resolveDesktopRuntimeExtensionConfig({ dshProductUrl: 'http://example.com' }, true))
      .toThrow(/HTTPS URL/u)
  })
})

describe('needsWelcome', () => {
  it('skips welcome when authConfigured is false and gates on loggedIn otherwise', () => {
    expect(needsWelcome({ loggedIn: false, authConfigured: false })).toBe(false)
    expect(needsWelcome({ loggedIn: true, authConfigured: false })).toBe(false)
    expect(needsWelcome({ loggedIn: false, authConfigured: true })).toBe(true)
    expect(needsWelcome({ loggedIn: true, authConfigured: true })).toBe(false)
    expect(needsWelcome({ loggedIn: false })).toBe(true)
  })
})
