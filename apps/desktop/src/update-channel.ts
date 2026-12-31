/** Desktop update channel identifier shared across local settings, coordinator, and IPC. */
import type { DesktopUpdatePreferences } from './settings-file.ts'

/** Update channel identifier (`stable`, `develop` or `nightly`). */
export type DesktopUpdateChannel = DesktopUpdatePreferences['channel']

/** Enterprise feed, independent of the installed platform and ordinary provider settings. */
export type GatewayReleaseChannel = DesktopUpdatePreferences['gatewayChannel']

/**
 * @param version - Normalized application SemVer.
 * @returns The release family used for package defaults and notes filtering.
 */
export function gatewayReleaseChannel(version: string): GatewayReleaseChannel {
  return version.includes('-') ? 'test' : 'stable'
}
