import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_DESKTOP_HOME_DISPLAY,
  DESKTOP_HOME_DIR_NAME,
  defaultDesktopHome,
  resolveDesktopHome,
  resolveDesktopPaths,
} from '../src/paths.ts'

describe('desktop paths', () => {
  it('defaults the desktop home to ~/.heybuddy, distinct from the CLI ~/.dsh default', () => {
    expect(DESKTOP_HOME_DIR_NAME).toBe('.heybuddy')
    expect(DEFAULT_DESKTOP_HOME_DISPLAY).toBe('~/.heybuddy')
    expect(defaultDesktopHome()).toBe(join(homedir(), '.heybuddy'))
    expect(resolveDesktopHome({})).toBe(join(homedir(), '.heybuddy'))
  })

  it('resolves an absolute profile and lock under the desktop home', () => {
    expect(resolveDesktopPaths()).toEqual({
      home: join(homedir(), '.heybuddy'),
      profile: join(homedir(), '.heybuddy', 'profiles', 'desktop'),
      lock: join(homedir(), '.heybuddy', 'profiles', 'desktop', 'lock'),
    })
    expect(resolveDesktopPaths(join('explicit', 'root'))).toMatchObject({
      home: resolve('explicit', 'root'),
      profile: join(resolve('explicit', 'root'), 'profiles', 'desktop'),
    })
  })

  it('lets a non-empty DSH_HOME override the default and expand a tilde prefix', () => {
    expect(resolveDesktopHome({ DSH_HOME: join('override', 'home') })).toBe(resolve(join('override', 'home')))
    expect(resolveDesktopHome({ DSH_HOME: '~/tilde-home' })).toBe(join(homedir(), 'tilde-home'))
  })

  it('treats an empty or whitespace-only DSH_HOME as unset', () => {
    expect(resolveDesktopHome({ DSH_HOME: '' })).toBe(join(homedir(), '.heybuddy'))
    expect(resolveDesktopHome({ DSH_HOME: '  ' })).toBe(join(homedir(), '.heybuddy'))
  })
})
