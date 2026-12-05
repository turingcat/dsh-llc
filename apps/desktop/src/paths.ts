/** Filesystem ownership for the Electron-managed desktop installation. */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DSH_HOME_ENV, expandHomePath } from '@deepseek-ai/dsh-home-paths'

/** Directory name for the HeyBuddy desktop home under the OS home. */
export const DESKTOP_HOME_DIR_NAME = '.heybuddy'

/** Stable user-facing display form for the default HeyBuddy desktop home. */
export const DEFAULT_DESKTOP_HOME_DISPLAY = `~/${DESKTOP_HOME_DIR_NAME}`

/** Stable desktop installation paths under the desktop home. */
export interface DesktopPaths {
  readonly home: string
  readonly profile: string
  readonly lock: string
}

/**
 * Resolve the HeyBuddy desktop home using Node's platform path rules.
 * @returns the absolute default desktop home path.
 */
export function defaultDesktopHome(): string {
  return join(homedir(), DESKTOP_HOME_DIR_NAME)
}

/**
 * Resolve the single-root HeyBuddy desktop home.
 *
 * Precedence, highest first: `$DSH_HOME`, then `~/.heybuddy`. An empty or
 * whitespace-only `$DSH_HOME` is treated as unset, so a blank override never
 * resolves the home to the current working directory. Unlike CLI dsh, whose
 * default home is `~/.dsh`, the desktop keeps its user data under its own
 * product-named root.
 * @param env - environment mapping used to read `DSH_HOME`.
 * @returns the normalized absolute desktop home path.
 */
export function resolveDesktopHome(env: Record<string, string | undefined> = process.env): string {
  const fromEnv = env[DSH_HOME_ENV]
  return resolve(expandHomePath(fromEnv !== undefined && fromEnv.trim().length > 0 ? fromEnv : defaultDesktopHome()))
}

/**
 * Resolve every Electron-owned path without changing the shared data roots.
 * @param dshHome - desktop home; omission resolves `$DSH_HOME`, then `~/.heybuddy`.
 * @returns immutable desktop path set.
 */
export function resolveDesktopPaths(dshHome: string = resolveDesktopHome()): DesktopPaths {
  const home = resolve(dshHome)
  return {
    home,
    profile: join(home, 'profiles', 'desktop'),
    lock: join(home, 'profiles', 'desktop', 'lock'),
  }
}
