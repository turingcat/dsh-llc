/** Bundled PowerShell selection for Windows 7 desktop and command-management processes. */
import { existsSync } from 'node:fs'
import { release } from 'node:os'
import { join } from 'node:path'

/**
 * Identify Windows kernels before Windows 8, which cannot use nested Jobs or ConPTY.
 * @param osRelease - Windows kernel version string.
 * @returns Whether the kernel predates NT 6.2.
 */
export function isPreWindows8(osRelease: string): boolean {
  const [major = 0, minor = 0] = osRelease.split('.').map(Number)
  return major < 6 || (major === 6 && minor < 2)
}

/**
 * Put the Win7 build's bundled PowerShell 7 first on PATH; reject incomplete Win7 installations.
 * @param environment - Host process environment variables.
 * @param resourcesPath - Application resources directory.
 * @param platform - Running operating system platform.
 * @param osRelease - Running OS kernel version string.
 * @returns Original environment on newer hosts, or PowerShell-prefixed environment on Windows 7.
 */
export function win7HostEnvironment(
  environment: NodeJS.ProcessEnv,
  resourcesPath: string,
  platform: NodeJS.Platform = process.platform,
  osRelease: string = release(),
): NodeJS.ProcessEnv {
  if (platform !== 'win32' || !isPreWindows8(osRelease)) return environment
  const pwsh = join(resourcesPath, 'runtime', 'pwsh')
  if (!existsSync(join(pwsh, 'pwsh.exe'))) {
    throw new Error('Windows 7 requires the bundled PowerShell runtime; reinstall the Win7 client')
  }
  const key = Object.keys(environment).find(name => name.toUpperCase() === 'PATH') ?? 'Path'
  const current = environment[key]
  return { ...environment, [key]: current === undefined || current === '' ? pwsh : `${pwsh};${current}` }
}

/**
 * Disable Chromium GPU hardware acceleration on pre-Windows 8 kernels unless explicitly opted in.
 * Legacy VM display drivers can stall or render blank windows during ANGLE/D3D11 initialization.
 * Must be called before Electron's `app.whenReady()` settles.
 * @param application - Electron `app` handle.
 * @param platform - Running operating system platform.
 * @param osRelease - Running OS kernel version string.
 * @param env - Process environment allowing `DSH_DESKTOP_WIN7_HARDWARE_ACCELERATION=1` opt-in.
 * @returns Whether hardware acceleration was disabled.
 */
export function configureWin7ElectronApp(
  application: { disableHardwareAcceleration?: () => void },
  platform: NodeJS.Platform = process.platform,
  osRelease: string = release(),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (platform !== 'win32' || !isPreWindows8(osRelease)) return false
  if (env.DSH_DESKTOP_WIN7_HARDWARE_ACCELERATION === '1') return false
  application.disableHardwareAcceleration?.()
  return true
}
