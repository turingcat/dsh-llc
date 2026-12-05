import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { APP_IDENTITY, attributionHeaders, resolveAppIdentity, userAgent } from '@deepseek-ai/dsh-llm'
import type { AppIdentity } from '@deepseek-ai/dsh-llm'

const manifest = createRequire(import.meta.url)('../package.json') as { version: string }

/** A white-label identity exercising every override hook. */
const forkIdentity: AppIdentity = {
  product: 'fork-agent',
  version: '9.9.9',
  url: 'https://example.com/fork-agent',
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('APP_IDENTITY', () => {
  it('sources the version from the package manifest, never a hand-copied constant', () => {
    expect(APP_IDENTITY.version).toBe(manifest.version)
  })

  it('carries only static public product facts', () => {
    expect(APP_IDENTITY).toEqual({
      product: 'deepseek-harness',
      version: manifest.version,
      url: 'https://github.com/deepseek-ai/deepseek-harness',
    })
  })
})

describe('resolveAppIdentity', () => {
  it('applies valid environment overrides and falls back safely on malformed values', () => {
    expect(resolveAppIdentity({})).toEqual(APP_IDENTITY)
    expect(resolveAppIdentity({
      DSH_APP_IDENTITY_PRODUCT: 'example-desktop',
      DSH_APP_IDENTITY_URL: 'https://example.com',
    })).toEqual({
      product: 'example-desktop',
      version: manifest.version,
      url: 'https://example.com',
    })
    expect(resolveAppIdentity({
      DSH_APP_IDENTITY_PRODUCT: 'INVALID PRODUCT',
      DSH_APP_IDENTITY_URL: 'https://user:secret@example.com/path',
    })).toEqual(APP_IDENTITY)
    expect(resolveAppIdentity({
      DSH_APP_IDENTITY_PRODUCT: 'example-desktop',
      DSH_APP_IDENTITY_URL: 'https://example.com/(bad)',
    })).toEqual({
      product: 'example-desktop',
      version: manifest.version,
      url: APP_IDENTITY.url,
    })
  })
})

describe('userAgent', () => {
  it('renders product/version with the +url comment and honors env overrides', () => {
    expect(userAgent()).toBe(
      `deepseek-harness/${manifest.version} (+https://github.com/deepseek-ai/deepseek-harness)`,
    )
    vi.stubEnv('DSH_APP_IDENTITY_PRODUCT', 'example-desktop')
    vi.stubEnv('DSH_APP_IDENTITY_URL', 'https://example.com')
    expect(userAgent()).toBe(`example-desktop/${manifest.version} (+https://example.com)`)
  })

  it('renders a custom identity', () => {
    expect(userAgent(forkIdentity)).toBe('fork-agent/9.9.9 (+https://example.com/fork-agent)')
  })
})

describe('attributionHeaders', () => {
  it('defaults to the provider-neutral baseline: User-Agent and nothing else', () => {
    expect(attributionHeaders()).toEqual({ 'user-agent': userAgent() })
  })

  it('maps a custom identity onto the User-Agent header only', () => {
    expect(attributionHeaders(forkIdentity)).toEqual({
      'user-agent': 'fork-agent/9.9.9 (+https://example.com/fork-agent)',
    })
  })
})
