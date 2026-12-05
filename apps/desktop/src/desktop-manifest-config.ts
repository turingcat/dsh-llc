/** Runtime resolution of packaged and development Desktop extension settings. */

/** Default product identifier used when no deployment-specific identifier is configured. */
export const DEFAULT_DESKTOP_PRODUCT_ID = 'deepseek-harness-desktop'

/** Validated extension, authentication, logging, and branding settings for one Desktop session. */
export interface DesktopRuntimeExtensionConfig {
  /** Extra DSH bundle package names mounted in the Desktop profile. */
  readonly builtinBundles: readonly string[]
  /** RPC namespace handling native password sign-in, when configured. */
  readonly authNamespace: string | undefined
  /** Endpoint receiving Desktop error/warn log batches, when configured. */
  readonly logUploadUrl: string | undefined
  /** Shared upload key header value, when configured. */
  readonly logUploadKey: string | undefined
  /** Product identifier reported in logs, crash reports, and provider attribution. */
  readonly productId: string
  /** Public HTTPS product URL reported in provider attribution headers, when configured. */
  readonly productUrl: string | undefined
}

const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._~-]*\/[a-z0-9][a-z0-9._~-]*|[a-z0-9][a-z0-9._~-]*)$/u
const AUTH_NAMESPACE_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/u
const LOG_UPLOAD_KEY_PATTERN = /^[A-Za-z0-9._-]+$/u
const PRODUCT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/u

function validateBundlesArray(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error('desktop extension config: dshBuiltinBundles must be an array')
  const seen = new Set<string>()
  const bundles: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') throw new Error('desktop extension config: dshBuiltinBundles entries must be strings')
    const trimmed = item.trim()
    if (!PACKAGE_NAME_PATTERN.test(trimmed)) {
      throw new Error(`desktop extension config: invalid bundle package name ${JSON.stringify(trimmed)}`)
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      bundles.push(trimmed)
    }
  }
  return bundles
}

function parseBundlesEnv(raw: string): string[] {
  const seen = new Set<string>()
  const bundles: string[] = []
  for (const part of raw.split(',')) {
    const trimmed = part.trim()
    if (trimmed === '') continue
    if (!PACKAGE_NAME_PATTERN.test(trimmed)) {
      throw new Error(`desktop extension config: invalid bundle package name ${JSON.stringify(trimmed)}`)
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      bundles.push(trimmed)
    }
  }
  return bundles
}

function validateAuthNamespace(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error('desktop extension config: authNamespace must be a string')
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  if (!AUTH_NAMESPACE_PATTERN.test(trimmed)) {
    throw new Error('desktop extension config: authNamespace must start with an ASCII letter and contain only letters, digits, "_" or "-"')
  }
  return trimmed
}

function validateLogUploadUrl(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error('desktop extension config: logUploadUrl must be a string')
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  if (/[\s"'$]/u.test(trimmed)) {
    throw new Error('desktop extension config: logUploadUrl must not contain whitespace, quotes, or "$"')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('desktop extension config: logUploadUrl must be a valid HTTP or HTTPS URL')
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username !== '' || parsed.password !== '') {
    throw new Error('desktop extension config: logUploadUrl must be an HTTP or HTTPS URL without credentials')
  }
  return parsed.toString()
}

function validateLogUploadKey(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error('desktop extension config: logUploadKey must be a string')
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  if (!LOG_UPLOAD_KEY_PATTERN.test(trimmed)) {
    throw new Error('desktop extension config: logUploadKey must contain only ASCII letters, digits, ".", "_", or "-"')
  }
  return trimmed
}

function validateProductId(value: unknown): string {
  if (value === undefined) return DEFAULT_DESKTOP_PRODUCT_ID
  if (typeof value !== 'string') throw new Error('desktop extension config: productId must be a string')
  const trimmed = value.trim()
  if (trimmed === '') return DEFAULT_DESKTOP_PRODUCT_ID
  if (!PRODUCT_ID_PATTERN.test(trimmed)) {
    throw new Error('desktop extension config: productId must contain only lowercase ASCII letters, digits, ".", "_", or "-"')
  }
  return trimmed
}

function validateProductUrl(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error('desktop extension config: productUrl must be a string')
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  if (/[\s()]/u.test(trimmed)) {
    throw new Error('desktop extension config: productUrl must not contain whitespace or parentheses')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('desktop extension config: productUrl must be a valid HTTPS URL')
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
    throw new Error('desktop extension config: productUrl must be an HTTPS URL without credentials')
  }
  return trimmed
}

function trimmedEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * Resolve Desktop extension settings from the application manifest and, in development, environment variables.
 * Packaged builds read only the signed manifest so ambient `DSH_DESKTOP_*` variables cannot alter shipped behavior.
 * @param manifest - Parsed application `package.json` fields.
 * @param isPackaged - Whether Electron runs from a packaged application archive.
 * @param env - Process environment consulted only when unpackaged.
 * @returns Validated runtime extension configuration with base-safe defaults.
 */
export function resolveDesktopRuntimeExtensionConfig(
  manifest: Record<string, unknown>,
  isPackaged: boolean,
  env: NodeJS.ProcessEnv = process.env,
): DesktopRuntimeExtensionConfig {
  if (isPackaged) {
    return {
      builtinBundles: validateBundlesArray(manifest.dshBuiltinBundles),
      authNamespace: validateAuthNamespace(manifest.dshAuthNamespace),
      logUploadUrl: validateLogUploadUrl(manifest.dshLogUploadUrl),
      logUploadKey: validateLogUploadKey(manifest.dshLogUploadKey),
      productId: validateProductId(manifest.dshProductId),
      productUrl: validateProductUrl(manifest.dshProductUrl),
    }
  }
  const envBundles = trimmedEnv(env, 'DSH_DESKTOP_BUILTIN_BUNDLES')
  const builtinBundles = envBundles !== undefined ? parseBundlesEnv(envBundles) : validateBundlesArray(manifest.dshBuiltinBundles)
  const envProductId = trimmedEnv(env, 'DSH_DESKTOP_PRODUCT_ID')
  return {
    builtinBundles,
    authNamespace: validateAuthNamespace(trimmedEnv(env, 'DSH_DESKTOP_AUTH_NAMESPACE') ?? manifest.dshAuthNamespace),
    logUploadUrl: validateLogUploadUrl(trimmedEnv(env, 'DSH_DESKTOP_LOG_UPLOAD_URL') ?? manifest.dshLogUploadUrl),
    logUploadKey: validateLogUploadKey(trimmedEnv(env, 'DSH_DESKTOP_LOG_UPLOAD_KEY') ?? manifest.dshLogUploadKey),
    productId: envProductId !== undefined ? validateProductId(envProductId) : validateProductId(manifest.dshProductId),
    productUrl: validateProductUrl(trimmedEnv(env, 'DSH_DESKTOP_PRODUCT_URL') ?? manifest.dshProductUrl),
  }
}
