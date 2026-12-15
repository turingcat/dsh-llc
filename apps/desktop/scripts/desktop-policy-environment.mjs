/** Resolve the required policy service from the same deployment as updater publication. */
import { resolveDesktopAutoUpdateEnvironment } from '@deepseek-ai/dsh-desktop-publisher/desktop-auto-update-environment.mjs'

function origin(value, name) {
  let url
  try { url = new URL(value) } catch { throw new Error(`desktop package: ${name} requires an HTTPS origin`) }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error(`desktop package: ${name} requires an HTTPS origin without credentials, path, query, or fragment`)
  }
  return url.origin
}

/**
 * Resolve mandatory policy metadata before preparing artifacts or accessing signing hardware.
 * @param {NodeJS.ProcessEnv} environment File-owned release settings; the unselected origin is not required.
 * @returns {{ origin: string, allowedPageOrigins: string[], authentication: 'anonymous' | 'feishu-test', [key: string]: unknown }} Selected policy.
 */
export function resolveDesktopPolicyEnvironment(environment) {
  const deployment = resolveDesktopAutoUpdateEnvironment(environment)
  const name = deployment === 'test' ? 'DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN' : 'DSH_DESKTOP_MANDATORY_UPDATE_PROD_ORIGIN'
  const selected = origin(environment[name], name)
  let settings = {}
  if (environment.DSH_DESKTOP_MANDATORY_UPDATE_CONFIG !== undefined) {
    try { settings = JSON.parse(environment.DSH_DESKTOP_MANDATORY_UPDATE_CONFIG) }
    catch { throw new Error('desktop package: DSH_DESKTOP_MANDATORY_UPDATE_CONFIG must be valid JSON') }
  }
  if (typeof settings !== 'object' || settings === null || Array.isArray(settings)
    || 'origin' in settings || 'authentication' in settings) {
    throw new Error('desktop package: policy options must be an object without origin or authentication; use the deployment origin settings')
  }
  const pages = settings.allowedPageOrigins ?? [selected]
  if (!Array.isArray(pages) || pages.length === 0) throw new Error('desktop package: allowedPageOrigins must be a nonempty array')
  const authOrigins = settings.allowedAuthOrigins
  if (deployment === 'test' && (!Array.isArray(authOrigins) || authOrigins.length === 0)) {
    throw new Error('desktop package: test policy requires nonempty allowedAuthOrigins')
  }
  if (deployment === 'production' && authOrigins !== undefined) {
    throw new Error('desktop package: production policy must not configure allowedAuthOrigins')
  }
  return { ...settings, origin: selected,
    allowedPageOrigins: pages.map(value => origin(value, 'allowedPageOrigins')),
    ...(deployment === 'test' ? { allowedAuthOrigins: authOrigins.map(value => origin(value, 'allowedAuthOrigins')) } : {}),
    authentication: deployment === 'test' ? 'feishu-test' : 'anonymous' }
}

function policyOrigin(value, allowLoopback) {
  if (typeof value !== 'string') throw new Error('desktop policy: origin must be a URL')
  const url = new URL(value)
  if (url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== ''
    || (url.protocol !== 'https:' && !(allowLoopback && url.protocol === 'http:' && url.hostname === '127.0.0.1'))) {
    throw new Error('desktop policy: expected an HTTPS origin without credentials, path, query, or fragment')
  }
  return url.origin
}

/**
 * Validate resolved mandatory-update policy metadata inside packaging hooks without loading unbuilt workspace packages.
 * @param {unknown} input - Policy metadata built by `resolveDesktopPolicyEnvironment`.
 * @param {boolean} [allowLoopback=false] - Allow HTTP 127.0.0.1 for anonymous local tests.
 * @returns {object | undefined} Normalized policy configuration, or undefined when omitted.
 */
export function validateDesktopPolicyConfig(input, allowLoopback = false) {
  if (input === undefined) return undefined
  if (typeof input !== 'object' || input === null || Array.isArray(input)
    || !Array.isArray(input.allowedPageOrigins) || input.allowedPageOrigins.length === 0) {
    throw new Error('desktop policy: configure origin and a nonempty allowedPageOrigins list')
  }
  const duration = (key, fallback) => {
    const value = input[key] ?? fallback
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1_000 || value > 2_147_483_647) {
      throw new Error(`desktop policy: ${key} must be an integer from 1000 through 2147483647`)
    }
    return value
  }
  const intervalMs = duration('intervalMs', 600_000)
  const maxBackoffMs = duration('maxBackoffMs', 3_600_000)
  const jitter = input.jitter ?? 0.2
  const authentication = input.authentication ?? 'anonymous'
  if (authentication !== 'anonymous' && authentication !== 'feishu-test') {
    throw new Error('desktop policy: authentication must be anonymous or feishu-test')
  }
  const authOrigins = input.allowedAuthOrigins
  if (authentication === 'feishu-test' && (!Array.isArray(authOrigins) || authOrigins.length === 0)) {
    throw new Error('desktop policy: test authentication requires nonempty allowedAuthOrigins')
  }
  if (authentication === 'anonymous' && authOrigins !== undefined) {
    throw new Error('desktop policy: anonymous policy must not configure allowedAuthOrigins')
  }
  if (typeof jitter !== 'number' || !Number.isFinite(jitter) || jitter < 0 || jitter > 1 || maxBackoffMs < intervalMs) {
    throw new Error('desktop policy: jitter must be in [0, 1] and maxBackoffMs must cover intervalMs')
  }
  return {
    origin: policyOrigin(input.origin, authentication === 'anonymous' && allowLoopback),
    allowedPageOrigins: input.allowedPageOrigins.map(item => policyOrigin(item, false)),
    allowedAuthOrigins: authentication === 'feishu-test' ? authOrigins.map(item => policyOrigin(item, false)) : [],
    intervalMs, timeoutMs: duration('timeoutMs', 15_000), maxBackoffMs, jitter, authentication,
  }
}
