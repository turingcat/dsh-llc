/** Resolve and validate optional Desktop extension, authentication, logging, and product metadata settings. */

import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** Environment variable naming extra comma-separated DSH bundle packages built into the Desktop profile. */
export const DESKTOP_BUILTIN_BUNDLES_ENV = 'DSH_DESKTOP_BUILTIN_BUNDLES'

/** Environment variable naming a local directory of external plugins (tarballs or package directories). */
export const DESKTOP_EXTRA_PLUGINS_DIR_ENV = 'DSH_DESKTOP_EXTRA_PLUGINS_DIR'

/** Environment variable naming the OA sidecar directory, or `'none'` to omit sidecar bundling. */
export const DESKTOP_OA_SIDECAR_DIR_ENV = 'DSH_DESKTOP_OA_SIDECAR_DIR'

/** Environment variable naming the RPC namespace used by native Desktop password sign-in. */
export const DESKTOP_AUTH_NAMESPACE_ENV = 'DSH_DESKTOP_AUTH_NAMESPACE'

/** Environment variable naming the packaged Desktop log upload endpoint URL. */
export const DESKTOP_LOG_UPLOAD_URL_ENV = 'DSH_DESKTOP_LOG_UPLOAD_URL'

/** Environment variable naming the shared authentication key sent with Desktop log and crash uploads. */
export const DESKTOP_LOG_UPLOAD_KEY_ENV = 'DSH_DESKTOP_LOG_UPLOAD_KEY'

/** Environment variable naming the packaged product identifier for log and attribution metadata. */
export const DESKTOP_PRODUCT_ID_ENV = 'DSH_DESKTOP_PRODUCT_ID'

/** Environment variable naming the packaged HTTPS product URL for LLM attribution headers. */
export const DESKTOP_PRODUCT_URL_ENV = 'DSH_DESKTOP_PRODUCT_URL'

const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._~-]*\/[a-z0-9][a-z0-9._~-]*|[a-z0-9][a-z0-9._~-]*)$/u
const AUTH_NAMESPACE_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/u
const LOG_UPLOAD_KEY_PATTERN = /^[A-Za-z0-9._-]+$/u
const PRODUCT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/u

function optionalTrimmed(env, name) {
  const value = env[name]
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * Parse comma-separated DSH bundle package names, trimming whitespace and preserving first-seen order.
 * @param {string | undefined} value - Raw comma-separated bundle list.
 * @returns {string[]} Validated, deduplicated package names.
 */
export function parseDesktopBuiltinBundles(value) {
  if (value === undefined) return []
  const seen = new Set()
  const bundles = []
  for (const part of value.split(',')) {
    const trimmed = part.trim()
    if (trimmed === '') continue
    if (!PACKAGE_NAME_PATTERN.test(trimmed)) {
      throw new Error(`desktop extension environment: invalid bundle package name ${JSON.stringify(trimmed)}`)
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      bundles.push(trimmed)
    }
  }
  return bundles
}

/**
 * Resolve optional extension and branding fields from packaging environment variables without checking disk paths.
 * @param {NodeJS.ProcessEnv} env - Packaging environment.
 * @returns {{ builtinBundles: string[], extraPluginsDir?: string, oaSidecarDir?: string, authNamespace?: string, logUploadUrl?: string, logUploadKey?: string, productId?: string, productUrl?: string }} Validated settings.
 */
export function resolveDesktopExtensionEnvironment(env = process.env) {
  const builtinBundles = parseDesktopBuiltinBundles(env[DESKTOP_BUILTIN_BUNDLES_ENV])
  const extraPluginsDir = optionalTrimmed(env, DESKTOP_EXTRA_PLUGINS_DIR_ENV)
  const rawSidecar = optionalTrimmed(env, DESKTOP_OA_SIDECAR_DIR_ENV)
  const oaSidecarDir = rawSidecar === 'none' ? 'none' : rawSidecar

  const authNamespace = optionalTrimmed(env, DESKTOP_AUTH_NAMESPACE_ENV)
  if (authNamespace !== undefined && !AUTH_NAMESPACE_PATTERN.test(authNamespace)) {
    throw new Error(`desktop extension environment: ${DESKTOP_AUTH_NAMESPACE_ENV} must start with an ASCII letter and contain only letters, digits, "_" or "-"`)
  }

  let logUploadUrl
  const rawLogUrl = optionalTrimmed(env, DESKTOP_LOG_UPLOAD_URL_ENV)
  if (rawLogUrl !== undefined) {
    if (/[\s"'$]/u.test(rawLogUrl)) {
      throw new Error(`desktop extension environment: ${DESKTOP_LOG_UPLOAD_URL_ENV} must not contain whitespace, quotes, or "$"`)
    }
    let parsed
    try { parsed = new URL(rawLogUrl) }
    catch { throw new Error(`desktop extension environment: ${DESKTOP_LOG_UPLOAD_URL_ENV} must be a valid HTTP or HTTPS URL`) }
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username !== '' || parsed.password !== '') {
      throw new Error(`desktop extension environment: ${DESKTOP_LOG_UPLOAD_URL_ENV} must be an HTTP or HTTPS URL without credentials`)
    }
    logUploadUrl = parsed.toString()
  }

  const logUploadKey = optionalTrimmed(env, DESKTOP_LOG_UPLOAD_KEY_ENV)
  if (logUploadKey !== undefined && !LOG_UPLOAD_KEY_PATTERN.test(logUploadKey)) {
    throw new Error(`desktop extension environment: ${DESKTOP_LOG_UPLOAD_KEY_ENV} must contain only ASCII letters, digits, ".", "_", or "-"`)
  }

  const productId = optionalTrimmed(env, DESKTOP_PRODUCT_ID_ENV)
  if (productId !== undefined && !PRODUCT_ID_PATTERN.test(productId)) {
    throw new Error(`desktop extension environment: ${DESKTOP_PRODUCT_ID_ENV} must contain only lowercase ASCII letters, digits, ".", "_", or "-"`)
  }

  let productUrl
  const rawProductUrl = optionalTrimmed(env, DESKTOP_PRODUCT_URL_ENV)
  if (rawProductUrl !== undefined) {
    if (/[\s()]/u.test(rawProductUrl)) {
      throw new Error(`desktop extension environment: ${DESKTOP_PRODUCT_URL_ENV} must not contain whitespace or parentheses`)
    }
    let parsed
    try { parsed = new URL(rawProductUrl) }
    catch { throw new Error(`desktop extension environment: ${DESKTOP_PRODUCT_URL_ENV} must be a valid HTTPS URL`) }
    if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
      throw new Error(`desktop extension environment: ${DESKTOP_PRODUCT_URL_ENV} must be an HTTPS URL without credentials`)
    }
    productUrl = rawProductUrl
  }

  return {
    builtinBundles,
    ...(extraPluginsDir === undefined ? {} : { extraPluginsDir }),
    ...(oaSidecarDir === undefined ? {} : { oaSidecarDir }),
    ...(authNamespace === undefined ? {} : { authNamespace }),
    ...(logUploadUrl === undefined ? {} : { logUploadUrl }),
    ...(logUploadKey === undefined ? {} : { logUploadKey }),
    ...(productId === undefined ? {} : { productId }),
    ...(productUrl === undefined ? {} : { productUrl }),
  }
}

/**
 * Validate configured extension settings plus referenced filesystem directories.
 * @param {NodeJS.ProcessEnv} env - Packaging environment.
 * @returns {void}
 */
export function validateDesktopExtensionEnvironment(env = process.env) {
  const resolved = resolveDesktopExtensionEnvironment(env)
  if (resolved.extraPluginsDir !== undefined) {
    let readable = false
    try {
      readable = statSync(resolved.extraPluginsDir).isDirectory()
      if (readable) accessSync(resolved.extraPluginsDir, constants.R_OK)
    } catch {
      readable = false
    }
    if (!readable) {
      throw new Error(`desktop extension environment: ${DESKTOP_EXTRA_PLUGINS_DIR_ENV} must identify a readable directory`)
    }
  }
  if (resolved.oaSidecarDir !== undefined && resolved.oaSidecarDir !== 'none') {
    let validSidecar = false
    try {
      validSidecar = statSync(resolved.oaSidecarDir).isDirectory()
        && existsSync(join(resolved.oaSidecarDir, 'run.py'))
        && existsSync(join(resolved.oaSidecarDir, 'runtime-lock.json'))
    } catch {
      validSidecar = false
    }
    if (!validSidecar) {
      throw new Error(`desktop extension environment: ${DESKTOP_OA_SIDECAR_DIR_ENV} must identify a directory containing run.py and runtime-lock.json`)
    }
  }
}

/**
 * Project resolved extension settings into `extraMetadata` fields merged into packaged `package.json`.
 * @param {{ builtinBundles: readonly string[], authNamespace?: string, logUploadUrl?: string, logUploadKey?: string, productId?: string, productUrl?: string }} config - Validated extension configuration.
 * @returns {Record<string, unknown>} Metadata entries present for this build.
 */
export function desktopExtensionExtraMetadata(config) {
  return {
    ...(config.builtinBundles.length > 0 ? { dshBuiltinBundles: [...config.builtinBundles] } : {}),
    ...(config.authNamespace === undefined ? {} : { dshAuthNamespace: config.authNamespace }),
    ...(config.logUploadUrl === undefined ? {} : { dshLogUploadUrl: config.logUploadUrl }),
    ...(config.logUploadKey === undefined ? {} : { dshLogUploadKey: config.logUploadKey }),
    ...(config.productId === undefined ? {} : { dshProductId: config.productId }),
    ...(config.productUrl === undefined ? {} : { dshProductUrl: config.productUrl }),
  }
}
