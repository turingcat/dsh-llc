import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  configureComputerUse, isWin7Target, patchWin7OfficeResolver,
  resolveWin7OverlayDirectory,
  resolveWin7PwshDistribution,
  resolveWin7UpdateUrl,
  verifyWin7Archive,
  WIN7_PWSH_ARCHIVES,
  WIN7_PWSH_VERSION,
} from '../scripts/win7-runtime.mjs'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('win7 runtime helpers', () => {
  it('locks PowerShell 7.2.24 archives for win7-x64 and win7-ia32', () => {
    expect(WIN7_PWSH_VERSION).toBe('7.2.24')
    expect(isWin7Target('win7-x64')).toBe(true)
    expect(isWin7Target('win7-ia32')).toBe(true)
    expect(isWin7Target('win-x64')).toBe(false)
    expect(resolveWin7PwshDistribution('win7-x64', {})).toEqual(WIN7_PWSH_ARCHIVES.x64)
    expect(resolveWin7PwshDistribution('win7-ia32', {})).toEqual(WIN7_PWSH_ARCHIVES.ia32)
  })

  it('rejects bad digests, missing overlay manifests, and insecure update URLs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-win7-runtime-'))
    dirs.push(dir)
    const sample = join(dir, 'sample.zip')
    writeFileSync(sample, 'ok')
    const digest = createHash('sha256').update('ok').digest('hex')
    expect(verifyWin7Archive(sample, digest)).toBe(sample)
    expect(() => verifyWin7Archive(sample, 'not-hex')).toThrow(/lowercase SHA-256/u)
    expect(() => verifyWin7Archive(sample, '0'.repeat(64))).toThrow(/checksum mismatch/u)
    expect(() => resolveWin7PwshDistribution('win7-x64', { DSH_WIN7_PWSH_ARCHIVE: '   ' })).toThrow(/readable local file/u)

    expect(() => resolveWin7OverlayDirectory(dir, {})).toThrow(/missing prepared overlay manifest/u)
    writeFileSync(join(dir, 'manifest.json'), '{}')
    expect(resolveWin7OverlayDirectory(dir, {})).toBe(dir)
    expect(() => resolveWin7OverlayDirectory(dir, { DSH_WIN7_RUNTIME_OVERLAY: ' ' })).toThrow(/prepared native overlay/u)

    expect(resolveWin7UpdateUrl({})).toBeUndefined()
    expect(resolveWin7UpdateUrl({ DSH_WIN7_UPDATE_URL: 'https://updates.example.com/win7' })).toBe('https://updates.example.com/win7/')
    expect(() => resolveWin7UpdateUrl({ DSH_WIN7_UPDATE_URL: 'http://updates.example.com/win7' })).toThrow(/HTTPS directory URL/u)
  })
})

it.each(['win7-ia32', 'win7-x64', 'win-x64'])('stages Computer Use for supported builds only (%s)', (target) => {
  const root = mkdtempSync(join(tmpdir(), 'cua-target-'))
  dirs.push(root)
  const scope = join(root, 'node_modules', '@deepseek-ai')
  const patch = join(scope, 'dsh-web-app', 'cua.patch.yml')
  mkdirSync(dirname(patch), { recursive: true })
  writeFileSync(patch, '- insert: []')
  const binary = join(scope, 'dsh-cua-windows', 'native', 'bin', 'win-x64', 'helper.exe')
  mkdirSync(dirname(binary), { recursive: true })
  writeFileSync(binary, 'test')
  configureComputerUse(root, target)
  expect(readFileSync(patch, 'utf8').trim()).toBe(target === 'win-x64' ? '- insert: []' : '[]')
  expect(existsSync(binary)).toBe(target === 'win-x64')
})

it('routes discovery and conversion through the host resolver while keeping it out of legacy options', () => {
  const source = [
    'async function discoverRuntime() { return await resolveEngine() }',
    'async function resolveConverter(options) { resolveOptions(options); return await resolveEngine() }',
  ].join('\n')
  const patched = patchWin7OfficeResolver(source)
  expect(patched.match(/await resolveEngine\(resolveEnginePackage\)/gu)).toHaveLength(2)
  expect(patched).toContain('resolveConverter({ resolveEnginePackage, ...options } = {})')
  expect(() => patchWin7OfficeResolver(source.replace('await resolveEngine()', 'null'))).toThrow('template changed')
})
