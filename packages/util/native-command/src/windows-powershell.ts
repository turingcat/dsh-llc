/** The PowerShell executable that runs host-native Windows adapters. */

import { release } from 'node:os'

/**
 * Select the host PowerShell executable. Windows 7 requires the bundled PowerShell 7
 * on PATH because its system PowerShell 2 lacks the adapters' JSON and constructor syntax.
 * WSL retains the Windows system executable without interpreting the Linux kernel version.
 * @param platform - Running platform.
 * @param osRelease - Running kernel version such as `6.1.7601`.
 * @returns `pwsh.exe` on Windows before 8 (NT 6.2), otherwise `powershell.exe`.
 */
export function windowsPowerShell(
  platform: NodeJS.Platform = process.platform,
  osRelease: string = release(),
): 'pwsh.exe' | 'powershell.exe' {
  if (platform !== 'win32') return 'powershell.exe'
  const [major = 0, minor = 0] = osRelease.split('.').map(Number)
  return major < 6 || (major === 6 && minor < 2) ? 'pwsh.exe' : 'powershell.exe'
}
