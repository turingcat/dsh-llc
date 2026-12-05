/** Resolve and validate optional Desktop extension, authentication, logging, and product metadata settings. */

/** Environment variable naming extra comma-separated DSH bundle packages built into the Desktop profile. */
export const DESKTOP_BUILTIN_BUNDLES_ENV: 'DSH_DESKTOP_BUILTIN_BUNDLES'

/** Environment variable naming a local directory of external plugins (tarballs or package directories). */
export const DESKTOP_EXTRA_PLUGINS_DIR_ENV: 'DSH_DESKTOP_EXTRA_PLUGINS_DIR'

/** Environment variable naming the OA sidecar directory, or `'none'` to omit sidecar bundling. */
export const DESKTOP_OA_SIDECAR_DIR_ENV: 'DSH_DESKTOP_OA_SIDECAR_DIR'

/** Environment variable naming the RPC namespace used by native Desktop password sign-in. */
export const DESKTOP_AUTH_NAMESPACE_ENV: 'DSH_DESKTOP_AUTH_NAMESPACE'

/** Environment variable naming the packaged Desktop log upload endpoint URL. */
export const DESKTOP_LOG_UPLOAD_URL_ENV: 'DSH_DESKTOP_LOG_UPLOAD_URL'

/** Environment variable naming the shared authentication key sent with Desktop log and crash uploads. */
export const DESKTOP_LOG_UPLOAD_KEY_ENV: 'DSH_DESKTOP_LOG_UPLOAD_KEY'

/** Environment variable naming the packaged product identifier for log and attribution metadata. */
export const DESKTOP_PRODUCT_ID_ENV: 'DSH_DESKTOP_PRODUCT_ID'

/** Environment variable naming the packaged HTTPS product URL for LLM attribution headers. */
export const DESKTOP_PRODUCT_URL_ENV: 'DSH_DESKTOP_PRODUCT_URL'

/** Validated extension and branding configuration resolved from the packaging environment. */
export interface DesktopExtensionEnvironment {
  readonly builtinBundles: string[]
  readonly extraPluginsDir?: string
  readonly oaSidecarDir?: string
  readonly authNamespace?: string
  readonly logUploadUrl?: string
  readonly logUploadKey?: string
  readonly productId?: string
  readonly productUrl?: string
}

/**
 * Parse comma-separated DSH bundle package names, trimming whitespace and preserving first-seen order.
 * @param value - Raw comma-separated bundle list.
 * @returns Validated, deduplicated package names.
 */
export function parseDesktopBuiltinBundles(value?: string): string[]

/**
 * Resolve optional extension and branding fields from packaging environment variables without checking disk paths.
 * @param env - Packaging environment.
 * @returns Validated extension and branding settings.
 */
export function resolveDesktopExtensionEnvironment(env?: NodeJS.ProcessEnv): DesktopExtensionEnvironment

/**
 * Validate configured extension settings plus referenced filesystem directories.
 * @param env - Packaging environment.
 * @returns Nothing.
 */
export function validateDesktopExtensionEnvironment(env?: NodeJS.ProcessEnv): void

/**
 * Project resolved extension settings into `extraMetadata` fields merged into packaged `package.json`.
 * @param config - Validated extension configuration.
 * @returns Metadata entries present for this build.
 */
export function desktopExtensionExtraMetadata(config: DesktopExtensionEnvironment): Record<string, unknown>
