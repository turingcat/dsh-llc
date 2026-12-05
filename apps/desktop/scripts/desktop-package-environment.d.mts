/** Load platform-local release settings without changing the caller's process environment. */

/**
 * Read the target's required UTF-8 dotenv file; release settings never fall back to ambient values.
 * @param platform Target platform.
 * @param environment Parent environment, retained only for unrelated build tools.
 * @param appRoot Desktop application directory; relative credential paths resolve here.
 * @param options Explicit local signing mode; its optional file contains no release credentials.
 * @returns Isolated environment with file-owned release settings.
 */
export function loadDesktopPackageEnvironment(
  platform: 'win32' | 'darwin' | 'linux',
  environment?: NodeJS.ProcessEnv,
  appRoot?: string,
  options?: { selfSigned?: boolean },
): NodeJS.ProcessEnv

/**
 * Validate release configuration before preparation without invoking a token or Apple's services.
 * @param environment File-owned release settings.
 * @param target Selected release target.
 * @param options Explicit packaging mode.
 * @returns Nothing.
 */
export function validateDesktopPackageEnvironment(
  environment: NodeJS.ProcessEnv,
  target: { platform: 'win32' | 'darwin' | 'linux', arch: string, name?: string },
  options?: { unsigned?: boolean, prepareOnly?: boolean, selfSigned?: boolean },
): void
