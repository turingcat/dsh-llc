/** Runtime-first release version resolver for Web and Desktop settings surfaces. */

type DesktopVersionCarrier = typeof globalThis & {
  dshDesktop?: { protocolVersion?: number; appVersion?: unknown }
}

/**
 * Resolve the displayed release version.
 * In Desktop, prefer the Electron shell's runtime `appVersion` (`app.getVersion()`),
 * which reflects the packaged release version even when assembled over a prebuilt base bundle;
 * in Web or partial builds without the Desktop carrier, fall back to build-time `DSH_CLIENT_VERSION`.
 * @returns the active release version string, or undefined when absent.
 */
export function resolveCurrentVersion(): string | undefined {
  const carrier = (globalThis as DesktopVersionCarrier).dshDesktop
  if (carrier?.protocolVersion === 1 && typeof carrier.appVersion === 'string') {
    const runtimeVersion = carrier.appVersion.trim()
    if (runtimeVersion !== '') return runtimeVersion
  }
  return process.env.DSH_CLIENT_VERSION
}
