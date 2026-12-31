import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { syncPrebuiltSettingsClientVersion } from '../scripts/runtime-client-version.ts'

const tempDirs: string[] = []

function makeRuntimeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-runtime-client-version-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('syncPrebuiltSettingsClientVersion', () => {
  it('rewrites baked base version literals in prebuilt ui-settings-general client.js without touching changelog entries', () => {
    const root = makeRuntimeRoot()
    const clientPath = join(root, 'node_modules', '@deepseek-ai', 'dsh-client-ui-settings-general', 'lib', 'client.js')
    mkdirSync(join(root, 'node_modules', '@deepseek-ai', 'dsh-client-ui-settings-general', 'lib'), { recursive: true })
    writeFileSync(clientPath, [
      'const CHANGELOG = [{ version: "0.2.0-rc.3", date: "2026-12-06", notes: { zh: ["基线"], en: ["Base"] } }];',
      'function AboutDialog({ open, onClose, t, resolveNotes }) {',
      '\tconst version = "0.2.0-rc.3";',
      '\treturn Modal({ description: t("general.currentVersion", { version }) });',
      '}',
      'function CurrentVersionRow({ t }) {',
      '\treturn jsx("div", {',
      '\t\tclassName: row,',
      '\t\tchildren: t("general.currentVersion", { version: "0.2.0-rc.3" })',
      '\t});',
      '}',
      '',
    ].join('\n'), 'utf8')

    const updated = syncPrebuiltSettingsClientVersion(root, '0.2.0-rc.3', '1.1.0-rc.1')
    expect(updated).toBe(true)

    const result = readFileSync(clientPath, 'utf8')
    expect(result).toContain('const CHANGELOG = [{ version: "0.2.0-rc.3"')
    expect(result).toContain('const version = "1.1.0-rc.1";')
    expect(result).toContain('children: t("general.currentVersion", { version: "1.1.0-rc.1" })')
  })

  it('rewrites the fallback literal inside resolveCurrentVersion in newer prebuilt bundles as well', () => {
    const root = makeRuntimeRoot()
    const clientPath = join(root, 'node_modules', '@deepseek-ai', 'dsh-client-ui-settings-general', 'lib', 'client.js')
    mkdirSync(join(root, 'node_modules', '@deepseek-ai', 'dsh-client-ui-settings-general', 'lib'), { recursive: true })
    writeFileSync(clientPath, [
      'function resolveCurrentVersion() {',
      '\tconst carrier = globalThis.dshDesktop;',
      '\tif (carrier?.protocolVersion === 1 && typeof carrier.appVersion === "string") {',
      '\t\tconst runtimeVersion = carrier.appVersion.trim();',
      '\t\tif (runtimeVersion !== "") return runtimeVersion;',
      '\t}',
      '\treturn "0.2.0-rc.3";',
      '}',
      '',
    ].join('\n'), 'utf8')

    const updated = syncPrebuiltSettingsClientVersion(root, '0.2.0-rc.3', '1.1.0-rc.1')
    expect(updated).toBe(true)
    expect(readFileSync(clientPath, 'utf8')).toContain('return "1.1.0-rc.1";')
  })

  it.each(['1.3.0-rc.8', '1.3.0'])('rewrites only the minified fallback for %s', (version) => {
    const root = makeRuntimeRoot()
    const dir = join(root, 'node_modules', '@deepseek-ai', 'dsh-client-ui-settings-general', 'lib')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'client.js')
    const source = '(()=>{function resolveCurrentVersion(){const carrier=globalThis.dshDesktop;if(carrier?.protocolVersion===1&&typeof carrier.appVersion===`string`){const runtimeVersion=carrier.appVersion.trim();if(runtimeVersion!==``)return runtimeVersion}return`0.4.0-rc.1`}function unrelated(){return`0.4.0-rc.1`}})()'
    writeFileSync(path, source)
    expect(syncPrebuiltSettingsClientVersion(root, '0.4.0-rc.1', version)).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe(source.replace('0.4.0-rc.1', version))
  })

  it.each([
    'function resolveCurrentVersion(){}function unrelated(){return "1.0.0"}',
    'function resolveCurrentVersion(){return "1.0.0"}function resolveCurrentVersion(){return "1.0.0"}',
    'function resolveCurrentVersion(){return "1.0.0";return "1.0.0"}',
    'function unrelated(){return "1.0.0"}',
  ])('leaves a missing or ambiguous fallback untouched in %s', (source) => {
    const root = makeRuntimeRoot()
    const dir = join(root, 'node_modules', '@deepseek-ai', 'dsh-client-ui-settings-general', 'lib')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'client.js')
    writeFileSync(path, source)
    expect(() => syncPrebuiltSettingsClientVersion(root, '1.0.0', '1.1.0')).toThrow('expected exactly one')
    expect(readFileSync(path, 'utf8')).toBe(source)
  })

  it('requires a materialized settings client when publishing a different version', () => {
    const root = makeRuntimeRoot()
    expect(syncPrebuiltSettingsClientVersion(root, '0.2.0-rc.3', '0.2.0-rc.3')).toBe(false)
    expect(() => syncPrebuiltSettingsClientVersion(root, '0.2.0-rc.3', '1.1.0-rc.1')).toThrow('ENOENT')
  })
})
