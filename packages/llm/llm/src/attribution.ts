/**
 * Centralize the non-secret product identity every provider request sends as `User-Agent`, keeping
 * adapters from drifting. See
 * `docs/subsystems/llm-streaming.md#appidentity--app-attribution`.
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
  /** RFC 9110 product token appended after the comment, such as `dsh-profile/web`. */
  suffix?: string | undefined
}

// RFC 9110 §10.1.5 `product = token ["/" product-version]`.
const PRODUCT = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+(?:\/[!#$%&'*+.^_`|~0-9A-Za-z-]+)?$/

/**
 * Read the launching application's `User-Agent` suffix on each use, so a launcher may set it after this module loads.
 * It is a process environment value rather than plugin `Config` because {@link attributionHeaders} runs without a
 * plugin context.
 * @returns the validated `DSH_USER_AGENT_SUFFIX`, or undefined when unset or empty.
 * @throws Error when the value is not an RFC 9110 product token.
 */
function launchSuffix(): string | undefined {
  const value = process.env.DSH_USER_AGENT_SUFFIX
  if (value === undefined || value === '') return undefined
  if (!PRODUCT.test(value)) throw new Error(`DSH_USER_AGENT_SUFFIX must be an RFC 9110 product token; got ${JSON.stringify(value)}`)
  return value
}

/**
 * The harness's own identity: the default every adapter sends. Its `suffix`
 * reads `DSH_USER_AGENT_SUFFIX`. Deployments
 * that need a white-label identity pass their own {@link AppIdentity} to
 * {@link attributionHeaders} or configure `DSH_APP_IDENTITY_PRODUCT` and
 * `DSH_APP_IDENTITY_URL` — omission falls back to this default; nothing
 * can suppress attribution entirely.
 */
export const APP_IDENTITY: AppIdentity = {
  product: 'deepseek-harness',
  version,
  url: 'https://github.com/deepseek-ai/deepseek-harness',
  get suffix() { return launchSuffix() },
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

  return { product, version, url, get suffix() { return launchSuffix() } }
}

/**
 * The standard `User-Agent` value: `product/version (+url)`, then ` suffix` when present. The
 * parenthesized `+url` comment is the conventional self-identification form
 * (RFC 9110 §10.1.5 product + comment syntax).
 * @param identity - the identity to render; defaults to {@link resolveAppIdentity}.
 * @returns the ready-to-send header value.
 */
export function userAgent(identity: AppIdentity = resolveAppIdentity()): string {
  const base = `${identity.product}/${identity.version} (+${identity.url})`
  return identity.suffix === undefined ? base : `${base} ${identity.suffix}`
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
