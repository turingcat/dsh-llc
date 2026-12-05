/**
 * Centralize the non-secret product identity every provider request sends as `User-Agent`, keeping
 * adapters from drifting. See
 * `.agents/notes/implemented/architecture/2026-06-21-mandatory-app-attribution-headers.md`.
 *
 * App-attribution vocabulary for provider requests.
 * @module @deepseek-ai/dsh-llm/attribution
 */

import { createRequire } from 'node:module'

// The package's own manifest is the single source of the version so the
// User-Agent cannot drift from what is published (`./package.json` is an
// export of this package; the relative path resolves from both `src/` and
// the bundled `lib/`).
const { version } = createRequire(import.meta.url)('../package.json') as { version: string }

/**
 * Static public application identity sent to LLM providers.
 *
 * Every field is a public product fact, safe on every request: no secrets,
 * local paths, session ids, prompt text, or per-user identifiers belong here,
 * and nothing per-request may influence the values.
 */
export interface AppIdentity {
  /** `User-Agent` product token (lowercase, hyphenated). */
  product: string
  /** Product version; sourced from package metadata, never hand-copied. */
  version: string
  /** Repository home URL of the app, used as the `User-Agent` comment. */
  url: string
}

/**
 * The harness's own identity: the default every adapter sends. Deployments
 * that need a white-label identity pass their own {@link AppIdentity} to
 * {@link attributionHeaders} or configure `DSH_APP_IDENTITY_PRODUCT` and
 * `DSH_APP_IDENTITY_URL` — omission falls back to this default; nothing
 * can suppress attribution entirely.
 */
export const APP_IDENTITY: AppIdentity = {
  product: 'deepseek-harness',
  version,
  url: 'https://github.com/deepseek-ai/deepseek-harness',
}

const PRODUCT_TOKEN_PATTERN = /^[a-z0-9][a-z0-9._-]*$/u

/**
 * Resolve runtime provider attribution from optional environment overrides (`DSH_APP_IDENTITY_PRODUCT`,
 * `DSH_APP_IDENTITY_URL`), falling back safely to {@link APP_IDENTITY} on missing or malformed values.
 * @param environment - Process environment supplying optional attribution overrides.
 * @returns Effective static application identity.
 */
export function resolveAppIdentity(environment: NodeJS.ProcessEnv = process.env): AppIdentity {
  const rawProduct = environment.DSH_APP_IDENTITY_PRODUCT?.trim()
  const product = rawProduct !== undefined && PRODUCT_TOKEN_PATTERN.test(rawProduct)
    ? rawProduct
    : APP_IDENTITY.product

  let url = APP_IDENTITY.url
  const rawUrl = environment.DSH_APP_IDENTITY_URL?.trim()
  if (rawUrl !== undefined && rawUrl !== '' && !/[\s()]/u.test(rawUrl)) {
    try {
      const parsed = new URL(rawUrl)
      if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.username === '' && parsed.password === '') {
        url = rawUrl
      }
    } catch {
      // Malformed override URL falls back to APP_IDENTITY.url so attribution stays RFC-compliant.
    }
  }

  return { product, version, url }
}

/**
 * The standard `User-Agent` value: `product/version (+url)`. The
 * parenthesized `+url` comment is the conventional self-identification form
 * (RFC 9110 §10.1.5 product + comment syntax).
 * @param identity - the identity to render; defaults to {@link resolveAppIdentity}.
 * @returns the ready-to-send header value.
 */
export function userAgent(identity: AppIdentity = resolveAppIdentity()): string {
  return `${identity.product}/${identity.version} (+${identity.url})`
}

/**
 * Build the attribution headers an adapter must send on every provider
 * request. Header names are lowercase (HTTP field names are case-insensitive
 * on the wire).
 * @param identity - the identity to send; defaults to {@link resolveAppIdentity} — omission cannot suppress attribution.
 * @returns headers to merge into the provider request (currently just `user-agent`).
 */
export function attributionHeaders(
  identity: AppIdentity = resolveAppIdentity(),
): Record<string, string> {
  return { 'user-agent': userAgent(identity) }
}
