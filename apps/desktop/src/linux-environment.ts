/** Linux GTK/Ozone input method defaults for KylinOS (Fcitx/Sogou) and Wayland/X11 sessions. */

/** Electron command-line subset needed to configure Linux UI and IME switches before `app.whenReady()`. */
export interface LinuxElectronAppHandle {
  readonly commandLine?: {
    appendSwitch(name: string, value?: string): void
    hasSwitch?(name: string): boolean
  }
}

/** Applied Linux GTK/Ozone input method settings recorded in startup diagnostics. */
export interface LinuxElectronEnvironment {
  readonly gtkVersion: string | undefined
  readonly ozonePlatform: string | undefined
  readonly waylandIme: boolean
  readonly gtkImModule: string | undefined
  readonly sessionType: string | undefined
}

function normalizedEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key]?.trim()
  return value === undefined || value === '' ? undefined : value
}

function isWaylandSession(env: NodeJS.ProcessEnv): boolean {
  return normalizedEnv(env, 'WAYLAND_DISPLAY') !== undefined
    || normalizedEnv(env, 'XDG_SESSION_TYPE')?.toLowerCase() === 'wayland'
}

/**
 * Configure Chromium GTK and Ozone IME switches on Linux before `app.whenReady()` settles.
 *
 * KylinOS V10 ships Sogou Pinyin on top of Fcitx 4, whose GTK frontend (`im-fcitx.so`) only
 * exists for GTK 2/3 and lacks reliable native Wayland `text-input-v3` support. Pinning GTK 3
 * and preferring X11/XWayland when `DISPLAY` is available keeps Fcitx 4 / Sogou Pinyin working
 * on Chromium 144+ while preserving explicit CLI and environment overrides.
 *
 * @param application - Electron `app` handle.
 * @param platform - Running operating system platform.
 * @param env - Process environment allowing `DSH_DESKTOP_LINUX_GTK_VERSION` and `DSH_DESKTOP_LINUX_OZONE_PLATFORM` overrides.
 * @returns Applied Linux IME configuration, or `undefined` on non-Linux platforms.
 */
export function configureLinuxElectronApp(
  application: LinuxElectronAppHandle,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): LinuxElectronEnvironment | undefined {
  if (platform !== 'linux') return undefined
  const commandLine = application.commandLine
  const hasSwitch = (name: string): boolean => commandLine?.hasSwitch?.(name) === true

  let gtkVersion: string | undefined
  if (!hasSwitch('gtk-version')) {
    const preferredGtk = normalizedEnv(env, 'DSH_DESKTOP_LINUX_GTK_VERSION') ?? '3'
    if (preferredGtk.toLowerCase() !== 'auto') {
      commandLine?.appendSwitch('gtk-version', preferredGtk)
      gtkVersion = preferredGtk
    }
  }

  const wayland = isWaylandSession(env)
  const hasX11Display = normalizedEnv(env, 'DISPLAY') !== undefined
  const gtkImModule = normalizedEnv(env, 'GTK_IM_MODULE')
  const explicitOzone = hasSwitch('ozone-platform') || hasSwitch('ozone-platform-hint')

  let ozonePlatform: string | undefined
  if (!explicitOzone) {
    const preferredOzone = normalizedEnv(env, 'DSH_DESKTOP_LINUX_OZONE_PLATFORM')
    if (preferredOzone !== undefined && preferredOzone.toLowerCase() !== 'auto') {
      commandLine?.appendSwitch('ozone-platform', preferredOzone)
      ozonePlatform = preferredOzone
    } else if (wayland && hasX11Display && gtkImModule !== 'fcitx5') {
      commandLine?.appendSwitch('ozone-platform', 'x11')
      ozonePlatform = 'x11'
    }
  }

  let waylandIme = false
  if (!hasSwitch('enable-wayland-ime')) {
    const usesNativeWayland = ozonePlatform === 'wayland'
      || (ozonePlatform === undefined && !explicitOzone && wayland)
    if (usesNativeWayland) {
      commandLine?.appendSwitch('enable-wayland-ime')
      if (!hasSwitch('wayland-text-input-version')) {
        commandLine?.appendSwitch('wayland-text-input-version', '3')
      }
      waylandIme = true
    }
  }

  return {
    gtkVersion,
    ozonePlatform,
    waylandIme,
    gtkImModule,
    sessionType: normalizedEnv(env, 'XDG_SESSION_TYPE') ?? (wayland ? 'wayland' : hasX11Display ? 'x11' : undefined),
  }
}
