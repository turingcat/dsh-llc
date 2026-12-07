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

  it('is a no-op when buildVersion matches baseVersion or the client file is absent', () => {
    const root = makeRuntimeRoot()
    expect(syncPrebuiltSettingsClientVersion(root, '0.2.0-rc.3', '0.2.0-rc.3')).toBe(false)
    expect(syncPrebuiltSettingsClientVersion(root, '0.2.0-rc.3', '1.1.0-rc.1')).toBe(false)
  })
})
