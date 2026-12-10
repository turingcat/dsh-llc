import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { installLinuxLauncherWrapper, renderLinuxLauncherScript } from '../scripts/linux-launcher.mjs'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

interface FakeExecCapture {
  readonly argv: readonly string[]
  readonly env: Record<string, string | undefined>
}

function createWrappedApp(): { readonly root: string; readonly launcherPath: string; readonly binaryPath: string } {
  const root = mkdtempSync(join(tmpdir(), 'heybuddy-linux-launcher-'))
  roots.push(root)
  const appBinary = join(root, 'heybuddy')
  const probeScript = [
    `#!${process.execPath}`,
    'process.stdout.write(JSON.stringify({',
    '  argv: process.argv.slice(2),',
    '  env: {',
    '    ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE,',
    '    GTK_IM_MODULE: process.env.GTK_IM_MODULE,',
    '    QT_IM_MODULE: process.env.QT_IM_MODULE,',
    '    XMODIFIERS: process.env.XMODIFIERS,',
    '  },',
    '}))',
  ].join('\n')
  writeFileSync(appBinary, probeScript, { mode: 0o755 })
  chmodSync(appBinary, 0o755)
  const installed = installLinuxLauncherWrapper(root, 'heybuddy')
  return { root, ...installed }
}

function runLauncher(executable: string, args: readonly string[], env: Record<string, string | undefined>): FakeExecCapture {
  const cleanEnv: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin' }
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) cleanEnv[key] = value
  }
  const result = spawnSync(executable, args, { env: cleanEnv, encoding: 'utf8' })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    throw new Error(`launcher exited with ${String(result.status)}: ${result.stderr}`)
  }
  return JSON.parse(result.stdout) as FakeExecCapture
}

describe('Linux IME launcher wrapper', () => {
  it('validates the executable name and wraps idempotently', () => {
    expect(() => renderLinuxLauncherScript('../bad')).toThrow(/invalid executable name/u)
    const { root, launcherPath, binaryPath } = createWrappedApp()
    expect(existsSync(binaryPath)).toBe(true)
    const before = readFileSync(binaryPath, 'utf8')
    installLinuxLauncherWrapper(root, 'heybuddy')
    expect(readFileSync(binaryPath, 'utf8')).toBe(before)
    expect(readFileSync(launcherPath, 'utf8')).toContain('# HeyBuddy Linux IME launcher wrapper')
  })

  it.skipIf(process.platform === 'win32')('passes ELECTRON_RUN_AS_NODE=1 straight through without Chromium flags', () => {
    const { launcherPath } = createWrappedApp()
    const captured = runLauncher(launcherPath, ['-e', 'console.log(1)', 'hello world'], {
      ELECTRON_RUN_AS_NODE: '1',
      QT_IM_MODULE: 'fcitx',
      WAYLAND_DISPLAY: 'wayland-0',
      DISPLAY: ':0',
    })
    expect(captured.argv).toEqual(['-e', 'console.log(1)', 'hello world'])
    expect(captured.env.ELECTRON_RUN_AS_NODE).toBe('1')
    expect(captured.env.GTK_IM_MODULE).toBeUndefined()
  })

  it.skipIf(process.platform === 'win32')('resolves symlinks and configures GTK3 + fcitx when QT_IM_MODULE=fcitx', () => {
    const { root, launcherPath } = createWrappedApp()
    const linkPath = join(root, 'usr-bin-heybuddy')
    symlinkSync(launcherPath, linkPath)
    const captured = runLauncher(linkPath, ['--remote-debugging-port=19222', 'arg with space'], {
      DISPLAY: ':0',
      QT_IM_MODULE: 'fcitx',
      GTK_PATH: '/mock/gtk-immodules',
    })
    expect(captured.argv).toEqual(['--gtk-version=3', '--remote-debugging-port=19222', 'arg with space'])
    expect(captured.env.GTK_IM_MODULE).toBe('fcitx')
    expect(captured.env.XMODIFIERS).toBe('@im=fcitx')
    expect(captured.env.QT_IM_MODULE).toBe('fcitx')
  })

  it.skipIf(process.platform === 'win32')('upgrades xim or stale ibus to fcitx when GTK3 module is available and prefers X11 on Wayland+XWayland', () => {
    const { launcherPath } = createWrappedApp()
    const captured = runLauncher(launcherPath, [], {
      DISPLAY: ':0',
      WAYLAND_DISPLAY: 'wayland-0',
      XDG_SESSION_TYPE: 'wayland',
      GTK_IM_MODULE: 'ibus',
      QT_IM_MODULE: 'fcitx',
      GTK_PATH: '/mock/gtk-immodules',
    })
    expect(captured.argv).toEqual(['--gtk-version=3', '--ozone-platform=x11'])
    expect(captured.env.GTK_IM_MODULE).toBe('fcitx')
    expect(captured.env.XMODIFIERS).toBe('@im=fcitx')
  })

  it.skipIf(process.platform === 'win32')('enables Wayland IME for pure Wayland or fcitx5 Wayland sessions and honors CLI overrides', () => {
    const { launcherPath } = createWrappedApp()
    const pureWayland = runLauncher(launcherPath, [], {
      WAYLAND_DISPLAY: 'wayland-0',
      GTK_IM_MODULE: 'fcitx',
    })
    expect(pureWayland.argv).toEqual(['--gtk-version=3', '--enable-wayland-ime', '--wayland-text-input-version=3'])

    const cliOverride = runLauncher(launcherPath, ['--gtk-version=4', '--ozone-platform=wayland'], {
      DISPLAY: ':0',
      WAYLAND_DISPLAY: 'wayland-0',
      GTK_IM_MODULE: 'fcitx',
    })
    expect(cliOverride.argv).toEqual(['--gtk-version=4', '--ozone-platform=wayland'])
  })
})
