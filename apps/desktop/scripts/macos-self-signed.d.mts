import type { MacOSSigningEnvironment } from './desktop-release-environment.mjs'

/** Invocation-local certificate expected on every self-signed executable. */
export interface MacOSSelfSignedIdentity {
  readonly selfSigned: true
  readonly signingIdentity: string
  readonly certificateSha256: string
  readonly commonName: string
}

/** Developer ID release identity or an explicitly selected local certificate. */
export type MacOSCodeSigningEnvironment = MacOSSigningEnvironment | MacOSSelfSignedIdentity

/**
 * Read the explicit local signing selector; malformed values fail before packaging.
 * @param environment Packaging environment.
 * @returns Whether local certificate mode was explicitly selected.
 */
export function isMacOSSelfSigned(environment: NodeJS.ProcessEnv): boolean

/**
 * Resolve a release identity or an invocation-owned local certificate.
 * @param environment Packaging environment.
 * @returns Expected signing identity.
 */
export function resolveMacOSCodeSigningEnvironment(environment: NodeJS.ProcessEnv): MacOSCodeSigningEnvironment

/**
 * Generate a certificate, run packaging with a temporary keychain, and delete credentials without changing system trust.
 * @param environment Local packaging environment without Apple credentials.
 * @param action All signing work, settled before cleanup.
 * @returns Completion after packaging and credential cleanup.
 */
export function withMacOSSelfSignedIdentity(environment: NodeJS.ProcessEnv, action: (environment: NodeJS.ProcessEnv) => Promise<void>): Promise<void>
