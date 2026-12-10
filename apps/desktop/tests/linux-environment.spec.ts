import { describe, expect, it, vi } from 'vitest'
import { configureLinuxElectronApp } from '../src/linux-environment.ts'

function createCommandLine(existing: readonly string[] = []) {
  const switches = new Map<string, string | undefined>()
  const existingSet = new Set(existing)
  return {
    switches,
    commandLine: {
      hasSwitch: vi.fn((name: string) => existingSet.has(name) || switches.has(name)),
      appendSwitch: vi.fn((name: string, value?: string) => {
        switches.set(name, value)
      }),
    },
  }
}

describe('configureLinuxElectronApp', () => {
  it('does nothing on non-Linux platforms', () => {
    const { commandLine } = createCommandLine()
    expect(configureLinuxElectronApp({ commandLine }, 'win32', { DISPLAY: ':0' })).toBeUndefined()
    expect(configureLinuxElectronApp({ commandLine }, 'darwin', { DISPLAY: ':0' })).toBeUndefined()
    expect(commandLine.appendSwitch).not.toHaveBeenCalled()
  })

  it('pins GTK 3 on Linux X11 sessions for Fcitx/Sogou compatibility', () => {
    const { commandLine, switches } = createCommandLine()
    const result = configureLinuxElectronApp({ commandLine }, 'linux', {
      DISPLAY: ':0',
      XDG_SESSION_TYPE: 'x11',
      GTK_IM_MODULE: 'fcitx',
    })
    expect(result).toEqual({
      gtkVersion: '3',
      ozonePlatform: undefined,
      waylandIme: false,
      gtkImModule: 'fcitx',
      sessionType: 'x11',
    })
    expect(switches).toEqual(new Map([['gtk-version', '3']]))
  })

  it('prefers X11/XWayland under Wayland when DISPLAY is available and IM is fcitx4/unset', () => {
    const { commandLine, switches } = createCommandLine()
    const result = configureLinuxElectronApp({ commandLine }, 'linux', {
      DISPLAY: ':0',
      WAYLAND_DISPLAY: 'wayland-0',
      XDG_SESSION_TYPE: 'wayland',
      GTK_IM_MODULE: 'fcitx',
    })
    expect(result).toEqual({
      gtkVersion: '3',
      ozonePlatform: 'x11',
      waylandIme: false,
      gtkImModule: 'fcitx',
      sessionType: 'wayland',
    })
    expect(switches).toEqual(new Map([
      ['gtk-version', '3'],
      ['ozone-platform', 'x11'],
    ]))
  })

  it('enables Wayland IME under pure Wayland (no DISPLAY) or fcitx5 Wayland sessions', () => {
    const pureWayland = createCommandLine()
    expect(configureLinuxElectronApp({ commandLine: pureWayland.commandLine }, 'linux', {
      WAYLAND_DISPLAY: 'wayland-0',
      GTK_IM_MODULE: 'fcitx',
    })).toMatchObject({
      gtkVersion: '3',
      ozonePlatform: undefined,
      waylandIme: true,
      sessionType: 'wayland',
    })
    expect(pureWayland.switches).toEqual(new Map([
      ['gtk-version', '3'],
      ['enable-wayland-ime', undefined],
      ['wayland-text-input-version', '3'],
    ]))

    const fcitx5Wayland = createCommandLine()
    expect(configureLinuxElectronApp({ commandLine: fcitx5Wayland.commandLine }, 'linux', {
      DISPLAY: ':0',
      WAYLAND_DISPLAY: 'wayland-0',
      GTK_IM_MODULE: 'fcitx5',
    })).toMatchObject({
      gtkVersion: '3',
      ozonePlatform: undefined,
      waylandIme: true,
    })
  })

  it('respects explicit CLI switches and environment overrides', () => {
    const cliOverride = createCommandLine(['gtk-version', 'ozone-platform'])
    expect(configureLinuxElectronApp({ commandLine: cliOverride.commandLine }, 'linux', {
      DISPLAY: ':0',
      WAYLAND_DISPLAY: 'wayland-0',
    })).toMatchObject({
      gtkVersion: undefined,
      ozonePlatform: undefined,
      waylandIme: false,
    })
    expect(cliOverride.commandLine.appendSwitch).not.toHaveBeenCalled()

    const envOverride = createCommandLine()
    expect(configureLinuxElectronApp({ commandLine: envOverride.commandLine }, 'linux', {
      DISPLAY: ':0',
      WAYLAND_DISPLAY: 'wayland-0',
      DSH_DESKTOP_LINUX_GTK_VERSION: 'auto',
      DSH_DESKTOP_LINUX_OZONE_PLATFORM: 'wayland',
    })).toMatchObject({
      gtkVersion: undefined,
      ozonePlatform: 'wayland',
      waylandIme: true,
    })
    expect(envOverride.switches).toEqual(new Map([
      ['ozone-platform', 'wayland'],
      ['enable-wayland-ime', undefined],
      ['wayland-text-input-version', '3'],
    ]))
  })
})
