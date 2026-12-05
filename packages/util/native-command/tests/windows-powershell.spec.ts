import { describe, expect, it } from 'vitest'
import { windowsPowerShell } from '../src/index.ts'

describe('windowsPowerShell', () => {
  it.each(['6.2.9200', '6.3.9600', '10.0.26100'])('uses system PowerShell on Windows %s', (release) => {
    expect(windowsPowerShell('win32', release)).toBe('powershell.exe')
  })

  it.each(['5.1.2600', '6.1.7601', ''])('uses the bundled PowerShell on pre-Windows 8 (%s)', (release) => {
    expect(windowsPowerShell('win32', release)).toBe('pwsh.exe')
  })

  it('keeps WSL kernel numbers separate from Windows versions', () => {
    expect(windowsPowerShell('linux', '5.15.167.4-microsoft-standard-WSL2')).toBe('powershell.exe')
    expect(windowsPowerShell('darwin', '23.6.0')).toBe('powershell.exe')
  })

  it('defaults to runtime platform and OS release', () => {
    expect(['pwsh.exe', 'powershell.exe']).toContain(windowsPowerShell())
  })
})
