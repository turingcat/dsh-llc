import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { load } from 'js-yaml'
import { afterEach, describe, expect, it } from 'vitest'
import { applyRuntimeOverlay, pinRuntimeOverlayVersions } from '../scripts/runtime-overlay.ts'

const roots: string[] = []

function directory(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-desktop-overlay-'))
  roots.push(root)
  return root
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function overlay(manifest: Record<string, unknown>): string {
  const root = directory()
  write(join(root, 'files/rg.exe'), 'win7 rg')
  write(join(root, 'files/shim.dll'), 'shim')
  write(join(root, 'manifest.json'), JSON.stringify({ schemaVersion: 1, entries: [], ...manifest }))
  return root
}

const shim = { path: 'node_modules/rg/bin/shim.dll', source: 'files/shim.dll', sha256: digest('shim') }

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('Windows 7 runtime overlay', () => {
  it('replaces files whose original and payload digests match and adds new paths', () => {
    const runtime = directory()
    write(join(runtime, 'node_modules/rg/bin/rg.exe'), 'upstream rg')
    const source = overlay({ entries: [
      { path: 'node_modules/rg/bin/rg.exe', source: 'files/rg.exe', sha256: digest('win7 rg'), replaces: digest('upstream rg') },
      shim,
    ] })
    expect(applyRuntimeOverlay(source, runtime)).toEqual(['node_modules/rg/bin/rg.exe', shim.path])
    expect(readFileSync(join(runtime, 'node_modules/rg/bin/rg.exe'), 'utf8')).toBe('win7 rg')
    expect(readFileSync(join(runtime, shim.path), 'utf8')).toBe('shim')
  })

  it('refuses an original the overlay was not built for and an added path that already exists', () => {
    const runtime = directory()
    write(join(runtime, 'node_modules/rg/bin/rg.exe'), 'newer rg')
    expect(() => applyRuntimeOverlay(overlay({ entries: [
      { path: 'node_modules/rg/bin/rg.exe', source: 'files/rg.exe', sha256: digest('win7 rg'), replaces: digest('upstream rg') },
    ] }), runtime)).toThrow(/rebuild the overlay/u)
    expect(() => applyRuntimeOverlay(overlay({ entries: [{ ...shim, path: 'node_modules/rg/bin/rg.exe' }] }), runtime))
      .toThrow(/already exists/u)
    expect(readFileSync(join(runtime, 'node_modules/rg/bin/rg.exe'), 'utf8')).toBe('newer rg')
  })

  it('checks every entry before writing any files', () => {
    const runtime = directory()
    const source = overlay({ entries: [shim, { ...shim, path: 'missing.dll', replaces: digest('upstream') }] })
    expect(() => applyRuntimeOverlay(source, runtime)).toThrow(/missing/u)
    expect(existsSync(join(runtime, shim.path))).toBe(false)
  })

  it('refuses a payload changed after its manifest was generated', () => {
    const runtime = directory()
    const source = overlay({ entries: [shim] })
    write(join(source, shim.source), 'changed shim')
    expect(() => applyRuntimeOverlay(source, runtime)).toThrow(/source.*SHA-256/u)
    expect(existsSync(join(runtime, shim.path))).toBe(false)
  })

  it.each([null, [], 'manifest', 1, { schemaVersion: 2, entries: [] }, { schemaVersion: 1, entries: null }])(
    'rejects malformed manifest JSON values (%j)', (manifest) => {
      const source = overlay({})
      write(join(source, 'manifest.json'), JSON.stringify(manifest))
      expect(() => applyRuntimeOverlay(source, directory())).toThrow(/runtime overlay:.*manifest/u)
    },
  )

  it.each([null, [], 'entry', {}, { ...shim, sha256: undefined }, { ...shim, sha256: 'short' },
    { ...shim, replaces: 1 }, { ...shim, path: 1 }, { ...shim, source: null }])(
    'rejects malformed entries (%j)', (entry) => {
      expect(() => applyRuntimeOverlay(overlay({ entries: [entry] }), directory())).toThrow(/runtime overlay:.*entry/u)
    },
  )

  it.each(['../outside', '/outside', 'C:/outside', 'C:outside', 'files\\outside', 'files/../outside',
    '.', 'files//outside', 'files/./outside', 'files/name:stream', 'files/name.', 'files/NUL.dll']) (
    'refuses nonportable source and destination paths (%s)', (path) => {
      expect(() => applyRuntimeOverlay(overlay({ entries: [{ ...shim, path }] }), directory())).toThrow(/path/u)
      expect(() => applyRuntimeOverlay(overlay({ entries: [{ ...shim, source: path }] }), directory())).toThrow(/source/u)
    },
  )

  it('refuses duplicate and overlapping destinations with Windows case comparison', () => {
    for (const path of [shim.path, shim.path.toUpperCase(), `${shim.path}/child`, 'node_modules/rg']) {
      expect(() => applyRuntimeOverlay(overlay({ entries: [shim, { ...shim, path }] }), directory()))
        .toThrow(/overlap/u)
    }
  })

  it('requires each source to be a regular file', () => {
    const source = overlay({ entries: [{ ...shim, source: 'files' }] })
    expect(() => applyRuntimeOverlay(source, directory())).toThrow(/source.*regular file/u)
    expect(() => applyRuntimeOverlay(overlay({ entries: [{ ...shim, source: 'missing.dll' }] }), directory()))
      .toThrow(/source.*missing/u)
  })

  it('refuses source symlinks and symlinked manifests', () => {
    const outside = directory()
    write(join(outside, 'shim.dll'), 'shim')
    const source = overlay({ entries: [{ ...shim, source: 'linked/shim.dll' }] })
    symlinkSync(outside, join(source, 'linked'), 'junction')
    expect(() => applyRuntimeOverlay(source, directory())).toThrow(/symbolic link/u)
    symlinkSync(join(outside, 'shim.dll'), join(source, 'shim-link.dll'), 'file')
    write(join(source, 'manifest.json'), JSON.stringify({ schemaVersion: 1, entries: [{ ...shim, source: 'shim-link.dll' }] }))
    expect(() => applyRuntimeOverlay(source, directory())).toThrow(/symbolic link/u)
    rmSync(join(source, 'manifest.json'))
    symlinkSync(join(outside, 'shim.dll'), join(source, 'manifest.json'), 'file')
    expect(() => applyRuntimeOverlay(source, directory())).toThrow(/symbolic link/u)
  })

  it('refuses symlinked target ancestors and dangling destination links', () => {
    const runtime = directory()
    const outside = directory()
    symlinkSync(outside, join(runtime, 'node_modules'), 'junction')
    expect(() => applyRuntimeOverlay(overlay({ entries: [shim] }), runtime)).toThrow(/symbolic link/u)
    expect(existsSync(join(outside, 'rg/bin/shim.dll'))).toBe(false)
    const otherRuntime = directory()
    symlinkSync(join(outside, 'missing'), join(otherRuntime, 'shim.dll'), 'file')
    expect(() => applyRuntimeOverlay(overlay({ entries: [{ ...shim, path: 'shim.dll' }] }), otherRuntime))
      .toThrow(/symbolic link/u)
  })

  it('refuses replacing directories and symlinks even when they point to matching content', () => {
    const runtime = directory()
    mkdirSync(join(runtime, 'directory'))
    const source = overlay({ entries: [{ ...shim, path: 'directory', replaces: digest('shim') }] })
    expect(() => applyRuntimeOverlay(source, runtime)).toThrow(/regular file/u)
    write(join(runtime, 'original'), 'shim')
    symlinkSync(join(runtime, 'original'), join(runtime, 'linked'), 'file')
    expect(() => applyRuntimeOverlay(overlay({ entries: [{ ...shim, path: 'linked', replaces: digest('shim') }] }), runtime))
      .toThrow(/symbolic link/u)
  })

  it('adds version pins to the runtime project overrides and keeps its other settings', () => {
    const workspace = join(directory(), 'pnpm-workspace.yaml')
    write(workspace, 'packages:\n  - .\n\noverrides:\n  "@deepseek-ai/dsh": "file:./packages/dsh.tgz"\nnodeLinker: hoisted\n')
    const pins = { sharp: '0.35.5', '@img/sharp-win32-x64': '0.35.5' }
    expect(pinRuntimeOverlayVersions(overlay({ pins }), workspace)).toEqual(pins)
    expect(load(readFileSync(workspace, 'utf8'))).toEqual({
      packages: ['.'],
      overrides: { '@deepseek-ai/dsh': 'file:./packages/dsh.tgz', ...pins },
      nodeLinker: 'hoisted',
    })
  })

  it('leaves the workspace without pins unchanged in meaning', () => {
    const workspace = join(directory(), 'pnpm-workspace.yaml')
    write(workspace, 'packages:\n  - .\n')
    expect(pinRuntimeOverlayVersions(overlay({}), workspace)).toEqual({})
    expect(load(readFileSync(workspace, 'utf8'))).toEqual({ packages: ['.'], overrides: {} })
  })

  it.each([null, [], 'sharp', { sharp: '^0.35.5' }, { '../sharp': '0.35.5' }, { sharp: 1 }])(
    'rejects invalid package pins (%j)', (pins) => {
      const workspace = join(directory(), 'pnpm-workspace.yaml')
      write(workspace, 'packages:\n  - .\n')
      expect(() => pinRuntimeOverlayVersions(overlay({ pins }), workspace)).toThrow(/invalid pin/u)
      expect(readFileSync(workspace, 'utf8')).toBe('packages:\n  - .\n')
    },
  )

  it('rejects pins that conflict with an existing override without changing the workspace', () => {
    const workspace = join(directory(), 'pnpm-workspace.yaml')
    write(workspace, 'overrides:\n  sharp: "0.35.3"\n')
    expect(() => pinRuntimeOverlayVersions(overlay({ pins: { sharp: '0.35.5' } }), workspace)).toThrow(/conflicts/u)
    expect(readFileSync(workspace, 'utf8')).toBe('overrides:\n  sharp: "0.35.3"\n')
  })

  it.each(['[]', 'settings', 'overrides: []', 'overrides:\n  sharp: 35']) (
    'rejects malformed runtime workspace settings (%s)', (yaml) => {
      const workspace = join(directory(), 'pnpm-workspace.yaml')
      write(workspace, yaml)
      expect(() => pinRuntimeOverlayVersions(overlay({}), workspace)).toThrow(/workspace/u)
      expect(readFileSync(workspace, 'utf8')).toBe(yaml)
    },
  )
})
