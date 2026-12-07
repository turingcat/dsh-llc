import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { configureWin7ElectronApp, win7HostEnvironment } from '../src/win7-environment.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

it('puts bundled PowerShell first on Windows 7 while preserving PATH casing and other settings', () => {
  const root = mkdtempSync(join(tmpdir(), 'heybuddy-win7-pwsh-'))
  roots.push(root)
  const pwsh = join(root, 'runtime', 'pwsh')
  mkdirSync(pwsh, { recursive: true })
  writeFileSync(join(pwsh, 'pwsh.exe'), '')
  const environment = { Path: 'C:\\Windows', DSH_HOME: 'profile' }
  expect(win7HostEnvironment(environment, root, 'win32', '6.1.7601'))
    .toEqual({ Path: `${pwsh};C:\\Windows`, DSH_HOME: 'profile' })
  expect(win7HostEnvironment({}, root, 'win32', '6.1.7601')).toEqual({ Path: pwsh })
  expect(win7HostEnvironment(environment, root, 'win32', '10.0.19045')).toBe(environment)
  expect(win7HostEnvironment(environment, root, 'darwin', '25.0.0')).toBe(environment)
  expect(environment.Path).toBe('C:\\Windows')
})

it('fails early when the Windows 7 PowerShell runtime is absent', () => {
  const root = mkdtempSync(join(tmpdir(), 'heybuddy-win7-missing-'))
  roots.push(root)
  expect(() => win7HostEnvironment({}, root, 'win32', '6.1.7601')).toThrow(/bundled PowerShell/u)
})

it('disables hardware acceleration on pre-Windows 8 kernels unless opted out', () => {
  const disable = vi.fn()
  expect(configureWin7ElectronApp({ disableHardwareAcceleration: disable }, 'win32', '6.1.7601', {})).toBe(true)
  expect(disable).toHaveBeenCalledTimes(1)

  disable.mockClear()
  expect(configureWin7ElectronApp({ disableHardwareAcceleration: disable }, 'win32', '6.1.7601', {
    DSH_DESKTOP_WIN7_HARDWARE_ACCELERATION: '1',
  })).toBe(false)
  expect(configureWin7ElectronApp({ disableHardwareAcceleration: disable }, 'win32', '10.0.19045', {})).toBe(false)
  expect(configureWin7ElectronApp({ disableHardwareAcceleration: disable }, 'darwin', '6.1.7601', {})).toBe(false)
  expect(disable).not.toHaveBeenCalled()
})
