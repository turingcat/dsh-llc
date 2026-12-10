/** Render the POSIX Linux launcher script that wraps the packaged Electron binary. */
export function renderLinuxLauncherScript(executableName?: string): string

/** Wrap the packaged Linux Electron executable in `appOutDir` with the POSIX IME launcher. */
export function installLinuxLauncherWrapper(
  appOutDir: string,
  executableName?: string,
): { readonly launcherPath: string; readonly binaryPath: string }
