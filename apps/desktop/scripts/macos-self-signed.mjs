/** Generate invocation-local macOS signing credentials without changing system trust. */
import { execFileSync } from 'node:child_process'
import { randomBytes, X509Certificate } from 'node:crypto'
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withMacOSSigningKeychain } from './macos-signing-keychain.mjs'
import { resolveMacOSSigningEnvironment } from './desktop-release-environment.mjs'

/**
 * Read the explicit local signing selector; malformed values fail before packaging.
 * @param {NodeJS.ProcessEnv} environment Packaging environment.
 * @returns {boolean} Whether the local certificate mode was explicitly selected.
 */
export function isMacOSSelfSigned(environment) {
  const value = environment.DSH_DESKTOP_MACOS_SELF_SIGNED
  if (value !== undefined && value !== '0' && value !== '1') throw new Error('desktop package: DSH_DESKTOP_MACOS_SELF_SIGNED must be 0 or 1')
  return value === '1'
}

/**
 * Resolve a release identity or an invocation-owned local certificate.
 * @param {NodeJS.ProcessEnv} environment Packaging environment.
 * @returns {import('./macos-self-signed.mjs').MacOSCodeSigningEnvironment} Expected signing identity.
 */
export function resolveMacOSCodeSigningEnvironment(environment) {
  if (!isMacOSSelfSigned(environment)) return resolveMacOSSigningEnvironment(environment)
  const signingIdentity = environment.DSH_DESKTOP_MACOS_SIGNING_IDENTITY ?? ''
  const certificateSha256 = environment.DSH_DESKTOP_MACOS_CERTIFICATE_SHA256 ?? ''
  const commonName = environment.DSH_DESKTOP_MACOS_CERTIFICATE_COMMON_NAME ?? ''
  if (!/^[A-F\d]{40}$/u.test(signingIdentity) || !/^[A-F\d]{64}$/u.test(certificateSha256) || !commonName) {
    throw new Error('desktop macOS signing: local certificate identity is incomplete; use --self-signed')
  }
  return { selfSigned: true, signingIdentity, certificateSha256, commonName }
}

/**
 * Generate a private certificate, run packaging through a temporary keychain, and delete the credentials.
 * The certificate is never added to user or system trust settings.
 * @param {NodeJS.ProcessEnv} environment Local packaging environment without Apple credentials.
 * @param {(environment: NodeJS.ProcessEnv) => Promise<void>} action All signing work, settled before cleanup.
 * @returns {Promise<void>} Resolves after packaging and credential cleanup.
 */
export async function withMacOSSelfSignedIdentity(environment, action) {
  if (process.platform !== 'darwin') throw new Error('desktop macOS signing: self-signed packages require macOS')
  const directory = mkdtempSync(join(tmpdir(), 'heybuddy-local-certificate-'))
  const password = randomBytes(32).toString('hex')
  const execute = (args) => {
    try { execFileSync('/usr/bin/openssl', args, { stdio: 'pipe', timeout: 30_000 }) }
    catch { throw new Error('desktop macOS signing: local certificate generation failed') }
  }
  try {
    const config = join(directory, 'openssl.cnf')
    copyFileSync(fileURLToPath(new URL('./macos-self-signed.cnf', import.meta.url)), config)
    const key = join(directory, 'private-key.pem')
    const certificate = join(directory, 'certificate.pem')
    const p12 = join(directory, 'identity.p12')
    execute(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30', '-keyout', key, '-out', certificate, '-config', config])
    chmodSync(key, 0o600)
    execute(['pkcs12', '-export', '-out', p12, '-inkey', key, '-in', certificate, '-passout', `pass:${password}`,
      '-keypbe', 'PBE-SHA1-3DES', '-certpbe', 'PBE-SHA1-3DES', '-macalg', 'sha1'])
    chmodSync(p12, 0o600)
    const parsed = new X509Certificate(readFileSync(certificate))
    await withMacOSSigningKeychain({ ...environment,
      DSH_DESKTOP_MACOS_SELF_SIGNED: '1',
      DSH_DESKTOP_MACOS_SIGNING_IDENTITY: parsed.fingerprint.replaceAll(':', ''),
      DSH_DESKTOP_MACOS_CERTIFICATE_SHA256: parsed.fingerprint256.replaceAll(':', ''),
      DSH_DESKTOP_MACOS_CERTIFICATE_COMMON_NAME: parsed.toLegacyObject().subject.CN,
      CSC_LINK: p12, CSC_KEY_PASSWORD: password,
    }, action)
  } finally { rmSync(directory, { recursive: true, force: true }) }
}
