import { existsSync, statSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  patchWin7NodePtyGyp,
  resolveWin7NodePtyBuildTools,
  WIN7_NODE_PTY_INTEGRITY,
  WIN7_NODE_PTY_TARBALL_SHASUM,
  WIN7_NODE_PTY_VERSION,
} from '../scripts/prepare-win7-node-pty.ts'

describe('win7 node-pty override helper', () => {
  it('pins node-pty 1.1.0 with npm registry shasum and integrity digests', () => {
    expect(WIN7_NODE_PTY_VERSION).toBe('1.1.0')
    expect(WIN7_NODE_PTY_TARBALL_SHASUM).toMatch(/^[0-9a-f]{40}$/u)
    expect(WIN7_NODE_PTY_INTEGRITY).toMatch(/^sha512-[A-Za-z0-9+/]+={0,2}$/u)
  })

  it('disables SpectreMitigation for both single- and double-quoted gyp entries', () => {
    const input = [
      "'SpectreMitigation': 'Spectre',",
      '"SpectreMitigation": "Spectre",',
      "'OtherSetting': 'Keep',",
    ].join('\n')
    expect(patchWin7NodePtyGyp(input)).toBe([
      "'SpectreMitigation': 'false',",
      '"SpectreMitigation": "false",',
      "'OtherSetting': 'Keep',",
    ].join('\n'))
  })

  it('resolves node-addon-api and node-gyp from pnpm workspace storage', () => {
    const tools = resolveWin7NodePtyBuildTools()
    expect(statSync(tools.nodeAddonApiDir).isDirectory()).toBe(true)
    expect(existsSync(tools.nodeGypBin)).toBe(true)
    expect(tools.nodeGypBin).toMatch(/node-gyp\.js$/u)
  })
})
