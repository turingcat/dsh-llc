import { writeFileSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import extractZip from 'extract-zip'
import { packageTarget, parseDesktopPackageInvocation } from '../scripts/package-target.ts'
import { withMacOSNotarizationProxy } from '../scripts/macos-notarization-proxy.ts'
import { packageMacOSArtifacts } from '../scripts/package-macos.ts'
import { withWindowsSigningStage } from '../scripts/windows-signing-stage.mjs'
import { prepareWindowsSignatureCacheDirectory } from '../scripts/windows-signature-cache-directory.mjs'
import { restoreDesktopBaseBundle, restoreDesktopWorkspaceDependencyOutputs } from '../scripts/desktop-base-bundle.ts'
import { smokePrimaryRuntime } from '../scripts/prepare-primary-runtime.ts'
import { prepareWin7NodePtyOverride } from '../scripts/prepare-win7-node-pty.ts'
import { prepareWin7Overlay } from '../scripts/prepare-win7-overlay.ts'

vi.mock('extract-zip', () => ({ default: vi.fn(async () => {}) }))
vi.mock('../scripts/prepare-primary-runtime.ts', () => ({
  preparePrimaryRuntime: vi.fn(async () => {}),
  smokePrimaryRuntime: vi.fn(),
}))
vi.mock('../scripts/prepare-win7-node-pty.ts', () => ({
  prepareWin7NodePtyOverride: vi.fn(async () => '/fixture/node-pty-1.1.0.tgz'),
}))
vi.mock('../scripts/prepare-win7-overlay.ts', () => ({
  prepareWin7Overlay: vi.fn(async () => ({ schemaVersion: 1 as const, pins: {}, entries: [] })),
}))

vi.mock('../scripts/desktop-base-bundle.ts', () => ({
  DESKTOP_BASE_BUNDLE_ENV: 'DSH_DESKTOP_BASE_BUNDLE',
  restoreDesktopBaseBundle: vi.fn(() => ({ schemaVersion: 1 as const, version: '0.2.0-rc.2', files: [] })),
  restoreDesktopWorkspaceDependencyOutputs: vi.fn(() => []),
  verifyDesktopBaseBundle: vi.fn(() => ({ schemaVersion: 1 as const, version: '0.2.0-rc.2', files: [] })),
}))

vi.mock('../scripts/macos-notarization-proxy.ts', () => ({
  withMacOSNotarizationProxy: vi.fn(async (_proxy: string | undefined, action: () => Promise<void>) => action()),
}))
vi.mock('../scripts/notarize-macos.mjs', () => ({ notarizeMacOS: vi.fn(async () => {}) }))
vi.mock('../scripts/package-macos.ts', () => ({ packageMacOSArtifacts: vi.fn(async () => {}) }))

vi.mock('../scripts/windows-signing-stage.mjs', () => ({
  withWindowsSigningStage: vi.fn(async (_options: object, operation: () => Promise<void>) => operation()),
}))
vi.mock('../scripts/windows-signature-cache-directory.mjs', () => ({
  prepareWindowsSignatureCacheDirectory: vi.fn(async () => {}),
  resolveWindowsSignatureCacheDirectory: vi.fn(() => 'C:\\fixture-cache'),
}))

// Keep the real orchestration and manifest reads; this suite owns no release directories or subprocesses.
vi.mock('node:fs', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs')>(),
  rmSync: vi.fn(), mkdirSync: vi.fn(), writeFileSync: vi.fn(), renameSync: vi.fn(),
}))

afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks() })

const environment = { DSH_DESKTOP_APP_ID: 'com.example.test', DSH_DESKTOP_AUTO_UPDATE_ENV: 'test',
  DOWNLOAD_TEST_ORIGIN: 'https://updates.example.com', DOWNLOAD_TEST_RELEASE_ID: '0123456789abcdef0123456789abcdef',
  DSH_DESKTOP_WINDOWS_TOKEN_PIN: 'fixture-pin', DSH_DESKTOP_WINDOWS_SIGNATURE_CACHE_CONCURRENCY: '2' }

function supervisor(failure?: string) {
  vi.stubEnv('npm_execpath', 'fixture-pnpm.cjs')
  const stages: string[] = []
  const run = { directory: 'fixture-record', finish: vi.fn(),
    run: vi.fn(async (stage: string, _executable: string, _args: readonly string[], _options: { env: NodeJS.ProcessEnv }) => {
      stages.push(stage)
      if (stage === failure) throw new Error('stage refused')
    }) }
  return { run, stages }
}

it('checks self-signed macOS packages without notarization or release records', async () => {
  const { run, stages } = supervisor()
  await packageTarget(parseDesktopPackageInvocation(['mac-arm64', '--self-signed'], 'darwin', 'arm64'), {
    ...environment, DSH_DESKTOP_MACOS_SELF_SIGNED: '1',
  }, run)
  expect(stages).toContain('exec tsx scripts/smoke-packaged-runtime.ts')
  expect(stages.some(stage => stage.includes('--prepackaged') && stage.includes('zip'))).toBe(true)
  expect(stages.some(stage => stage.includes('--prepackaged') && stage.includes('dmg'))).toBe(true)
  expect(restoreDesktopWorkspaceDependencyOutputs).not.toHaveBeenCalled()
  expect(withMacOSNotarizationProxy).not.toHaveBeenCalled()
  expect(packageMacOSArtifacts).not.toHaveBeenCalled()
  expect(writeFileSync).not.toHaveBeenCalled()
})

it('requires one signing preflight before building, then records only the complete release', async () => {
  const { run, stages } = supervisor()
  await packageTarget(parseDesktopPackageInvocation(['win-x64'], 'win32', 'x64'), environment, run)
  expect(stages.slice(0, 2)).toEqual(['preflight:windows-signing', 'run build:official'])
  expect(stages.filter(stage => stage === 'preflight:windows-signing')).toHaveLength(1)
  expect(vi.mocked(withWindowsSigningStage).mock.calls.map(([options]) => options.stage))
    .toEqual(['preflight', 'artifacts'])
  expect(run.run.mock.calls[0]![3]).toMatchObject({ env: { DSH_DESKTOP_WINDOWS_TOKEN_PIN: 'fixture-pin' }, timeoutMs: 60_000 })
  expect(run.run.mock.calls[1]![3].env).not.toHaveProperty('DSH_DESKTOP_WINDOWS_TOKEN_PIN')
  expect(stages.indexOf('run sign:primary-runtime --dsh')).toBeGreaterThan(stages.indexOf('run prepare:dsh --defer-runtime-smoke'))
  expect(stages.at(-1)).toBe('exec tsx scripts/smoke-packaged-runtime.ts')
  for (const call of run.run.mock.calls) {
    if (call[0].startsWith('run prepare:') || call[0].includes('smoke-packaged-runtime')) {
      expect(call[3].env).not.toHaveProperty('DSH_DESKTOP_WINDOWS_TOKEN_PIN')
      expect(call[3].env).not.toHaveProperty('DSH_DESKTOP_WINDOWS_SIGNATURE_CACHE_CONCURRENCY')
    }
    if (call[0].startsWith('run sign:primary-runtime')) {
      expect(call[3].env).toHaveProperty('DSH_DESKTOP_WINDOWS_SIGNATURE_CACHE_CONCURRENCY', '2')
    }
  }
  expect(writeFileSync).toHaveBeenCalledOnce()
  const record = JSON.parse(vi.mocked(writeFileSync).mock.calls[0]![1] as string) as { publicUrl: string }
  expect(record.publicUrl).toBe('https://updates.example.com/dsh-desk/0123456789abcdef0123456789abcdef/feeds/win-x64/')
})

it('initializes shared storage only after acquiring the preflight stage lock', async () => {
  const { run } = supervisor()
  vi.mocked(withWindowsSigningStage).mockImplementationOnce(async (_options, operation) => {
    expect(prepareWindowsSignatureCacheDirectory).not.toHaveBeenCalled()
    await operation()
    expect(prepareWindowsSignatureCacheDirectory).toHaveBeenCalledOnce()
  })
  await packageTarget(parseDesktopPackageInvocation(['win-x64'], 'win32', 'x64'), environment, run)
})

it.each(['preflight:windows-signing', 'run build:official', 'run sign:primary-runtime', 'run prepare:dsh --defer-runtime-smoke', 'run sign:primary-runtime --dsh',
  'exec tsx scripts/smoke-packaged-runtime.ts',
  'exec electron-builder --config electron-builder.config.mjs --win --x64 --publish never'])
('never continues or records a release after %s fails', async (failure) => {
  const { run, stages } = supervisor(failure)
  await expect(packageTarget(parseDesktopPackageInvocation(['win-x64'], 'win32', 'x64'), environment, run)).rejects.toThrow('stage refused')
  expect(stages.at(-1)).toBe(failure)
  expect(stages.filter(stage => stage === failure)).toHaveLength(1)
  expect(writeFileSync).not.toHaveBeenCalled()
})

it.each(['--unsigned', '--prepare-only'])('keeps %s hardware-free and creates no release record', async (mode) => {
  const { run, stages } = supervisor()
  await packageTarget(parseDesktopPackageInvocation(['win-x64', mode], 'win32', 'x64'), environment, run)
  expect(stages[0]).toBe('run build:official')
  expect(stages).not.toContain('preflight:windows-signing')
  expect(stages).not.toContain('run sign:primary-runtime')
  expect(stages).not.toContain('run sign:primary-runtime --dsh')
  expect(withWindowsSigningStage).not.toHaveBeenCalled()
  for (const call of run.run.mock.calls) expect(call[3].env).not.toHaveProperty('DSH_DESKTOP_WINDOWS_TOKEN_PIN')
  expect(writeFileSync).not.toHaveBeenCalled()
  expect(stages.includes('exec tsx scripts/smoke-packaged-runtime.ts --unsigned')).toBe(mode === '--unsigned')
})

it('checks the assembled macOS runtime before notarizing and recording the release', async () => {
  const { run, stages } = supervisor()
  vi.mocked(packageMacOSArtifacts).mockImplementationOnce(async () => {
    expect(stages.at(-1)).toBe('exec tsx scripts/smoke-packaged-runtime.ts')
    expect(writeFileSync).not.toHaveBeenCalled()
  })
  await packageTarget(parseDesktopPackageInvocation(['mac-arm64'], 'darwin', 'arm64'), environment, run)
  expect(packageMacOSArtifacts).toHaveBeenCalledOnce()
  expect(writeFileSync).toHaveBeenCalledOnce()
})

it.each([false, true])('refuses macOS notarization and release records after an assembled-runtime failure (directory=%s)', async (directory) => {
  const { run } = supervisor('exec tsx scripts/smoke-packaged-runtime.ts')
  await expect(packageTarget(parseDesktopPackageInvocation(['mac-arm64', ...(directory ? ['--dir'] : [])], 'darwin', 'arm64'), environment, run))
    .rejects.toThrow('stage refused')
  expect(withMacOSNotarizationProxy).not.toHaveBeenCalled()
  expect(packageMacOSArtifacts).not.toHaveBeenCalled()
  expect(writeFileSync).not.toHaveBeenCalled()
})

it('checks macOS directory packages without writing a release record', async () => {
  const { run, stages } = supervisor()
  await packageTarget(parseDesktopPackageInvocation(['mac-arm64', '--dir'], 'darwin', 'arm64'), { ...environment, APPLE_KEYCHAIN_PROFILE: 'fixture' }, run)
  expect(stages.at(-1)).toBe('exec tsx scripts/smoke-packaged-runtime.ts')
  expect(packageMacOSArtifacts).not.toHaveBeenCalled()
  expect(writeFileSync).not.toHaveBeenCalled()
})

it.each([undefined, '2'])('passes macOS pack concurrency %s only to workspace packing and download routing only to download stages', async (concurrency) => {
  const { run } = supervisor()
  await packageTarget(parseDesktopPackageInvocation(['mac-arm64', '--prepare-only'], 'darwin', 'arm64'), {
    ...environment, DSH_DESKTOP_MACOS_PACK_CONCURRENCY: concurrency,
    DSH_DESKTOP_MACOS_DOWNLOAD_PROXY: 'http://downloads.example:8080',
    DSH_DESKTOP_MACOS_NOTARIZATION_PROXY: 'http://apple.example:8081',
  }, run)
  const calls = run.run.mock.calls
  const packs = calls.filter(call => call[0].startsWith('run release:pack'))
  expect(packs).toHaveLength(2)
  for (const call of packs) expect(call[2].slice(-2)).toEqual(['--concurrency', concurrency ?? '4'])
  for (const call of calls) {
    expect(call[3].env.HTTP_PROXY).toBe(/^run prepare:(?:runtime|dsh)$/u.test(call[0]) ? 'http://downloads.example:8080' : undefined)
  }
  expect(withMacOSNotarizationProxy).not.toHaveBeenCalled()
})

it.each([false, true])('scopes the Apple proxy around notarization (directory=%s)', async (directory) => {
  const { run } = supervisor()
  await packageTarget(parseDesktopPackageInvocation(['mac-arm64', ...(directory ? ['--dir'] : [])], 'darwin', 'arm64'), {
    ...environment, APPLE_KEYCHAIN_PROFILE: 'fixture', DSH_DESKTOP_MACOS_NOTARIZATION_PROXY: 'http://apple.example:8081',
  }, run)
  expect(withMacOSNotarizationProxy).toHaveBeenCalledExactlyOnceWith('http://apple.example:8081', expect.any(Function), undefined, undefined, expect.any(Function))
  expect(packageMacOSArtifacts).toHaveBeenCalledTimes(directory ? 0 : 1)
  if (!directory) {
    const signing = run.run.mock.calls.findIndex(call => call[0].includes('--config.mac.notarize=false'))
    expect(signing).toBeGreaterThan(-1)
    expect(run.run.mock.invocationCallOrder[signing]).toBeLessThan(vi.mocked(withMacOSNotarizationProxy).mock.invocationCallOrder[0]!)
  }
})

it('does not write a release completion record when Apple proxy cleanup fails', async () => {
  const { run } = supervisor()
  vi.mocked(withMacOSNotarizationProxy).mockRejectedValueOnce(new Error('proxy restoration failed'))
  await expect(packageTarget(parseDesktopPackageInvocation(['mac-arm64'], 'darwin', 'arm64'), environment, run))
    .rejects.toThrow('proxy restoration failed')
  expect(writeFileSync).not.toHaveBeenCalled()
})

it('strips DSH_DESKTOP_LOG_UPLOAD_KEY from non-builder stages and scrubs extension settings in --base-only', async () => {
  const { run } = supervisor()
  await packageTarget(parseDesktopPackageInvocation(['win-x64', '--unsigned'], 'win32', 'x64'), {
    ...environment,
    DSH_DESKTOP_BUILTIN_BUNDLES: '@example/account-bundle',
    DSH_DESKTOP_LOG_UPLOAD_URL: 'https://collector.example.test/api/desktop/log/upload',
    DSH_DESKTOP_LOG_UPLOAD_KEY: 'secret-log-key',
  }, run)
  for (const call of run.run.mock.calls) {
    if (call[0].startsWith('exec electron-builder')) {
      expect(call[3].env.DSH_DESKTOP_LOG_UPLOAD_KEY).toBe('secret-log-key')
    } else {
      expect(call[3].env).not.toHaveProperty('DSH_DESKTOP_LOG_UPLOAD_KEY')
    }
  }

  const base = supervisor()
  await packageTarget(parseDesktopPackageInvocation(['win-x64', '--unsigned', '--base-only'], 'win32', 'x64'), {
    ...environment,
    DSH_DESKTOP_BUILTIN_BUNDLES: '@example/account-bundle',
    DSH_DESKTOP_AUTH_NAMESPACE: 'example',
    DSH_DESKTOP_LOG_UPLOAD_URL: 'https://collector.example.test/api/desktop/log/upload',
    DSH_DESKTOP_LOG_UPLOAD_KEY: 'secret-log-key',
    DSH_DESKTOP_PRODUCT_ID: 'example-desktop',
    DSH_DESKTOP_PRODUCT_URL: 'https://example.com',
  }, base.run)
  for (const call of base.run.run.mock.calls) {
    expect(call[3].env).not.toHaveProperty('DSH_DESKTOP_BUILTIN_BUNDLES')
    expect(call[3].env).not.toHaveProperty('DSH_DESKTOP_AUTH_NAMESPACE')
    expect(call[3].env).not.toHaveProperty('DSH_DESKTOP_LOG_UPLOAD_URL')
    expect(call[3].env).not.toHaveProperty('DSH_DESKTOP_LOG_UPLOAD_KEY')
    expect(call[3].env).not.toHaveProperty('DSH_DESKTOP_PRODUCT_ID')
    expect(call[3].env).not.toHaveProperty('DSH_DESKTOP_PRODUCT_URL')
    expect(call[3].env.DSH_DESKTOP_OA_SIDECAR_DIR).toBe('none')
  }
})

it('restores a verified prebuilt base bundle and skips workspace core build and pack stages', async () => {
  const { run, stages } = supervisor()
  await packageTarget(parseDesktopPackageInvocation(['win-x64', '--unsigned', '--base-bundle', '/fixture/base.tar.gz'], 'win32', 'x64'), {
    ...environment,
    DSH_DESKTOP_EXTRA_PLUGINS_DIR: '/fixture/empty-plugins',
  }, run)
  expect(restoreDesktopBaseBundle).toHaveBeenCalledOnce()
  expect(vi.mocked(restoreDesktopBaseBundle).mock.calls[0]?.[0]).toBe('/fixture/base.tar.gz')
  expect(restoreDesktopWorkspaceDependencyOutputs).toHaveBeenCalledOnce()
  const restoreDepsCall = vi.mocked(restoreDesktopWorkspaceDependencyOutputs).mock.calls[0]?.[0]
  expect(restoreDepsCall?.repositoryRoot).toMatch(/dsh-llc$/u)
  expect(restoreDepsCall?.appRoot).toMatch(/apps[\\/]desktop$/u)
  expect(restoreDepsCall?.packedDirectories).toHaveLength(3)
  expect(restoreDepsCall?.packedDirectories[0]).toMatch(/packed[\\/]dsh$/u)
  expect(restoreDepsCall?.packedDirectories[1]).toMatch(/packed[\\/]vendor$/u)
  expect(restoreDepsCall?.packedDirectories[2]).toMatch(/packed[\\/]landlock$/u)
  expect(stages.some(stage => stage.includes('build:official'))).toBe(false)
  expect(stages.some(stage => stage.includes('release:pack'))).toBe(false)
  expect(stages.some(stage => stage.includes('desktop-host'))).toBe(false)
  expect(stages.some(stage => stage.includes('native/system'))).toBe(false)
  expect(stages).toContain('run prepare:runtime')
  expect(stages).toContain('run prepare:packages')
  expect(stages).toContain('run prepare:dsh')
  expect(stages).toContain('exec electron-builder --config electron-builder.config.mjs --win --x64 --publish never')
  expect(stages).toContain('exec tsx scripts/smoke-packaged-runtime.ts --unsigned')
})

it('extracts prebuilt target base bundles and skips run prepare:runtime for Kylin targets', async () => {
  vi.mocked(restoreDesktopBaseBundle).mockReturnValueOnce({
    schemaVersion: 1,
    version: '0.2.0-rc.2',
    target: 'kylin-x64',
    platform: 'linux',
    arch: 'x64',
    electronVersion: '44.11.6',
    nodeVersion: '24.22.3',
    files: [
      { path: 'desktop-lib/command-manager-entry.js', bytes: 1, sha256: '0'.repeat(64) },
      { path: 'desktop-lib/main.js', bytes: 1, sha256: '0'.repeat(64) },
      { path: 'electron/electron.zip', bytes: 1, sha256: '0'.repeat(64) },
      { path: 'packed/dsh/dsh.tgz', bytes: 1, sha256: '0'.repeat(64) },
      { path: 'packed/landlock/entry.tgz', bytes: 1, sha256: '0'.repeat(64) },
      { path: 'packed/vendor/cordis.tgz', bytes: 1, sha256: '0'.repeat(64) },
      { path: 'runtime/versions.json', bytes: 1, sha256: '0'.repeat(64) },
    ],
  })
  const { run, stages } = supervisor()
  await packageTarget(parseDesktopPackageInvocation(['kylin-x64', '--unsigned', '--base-bundle', '/fixture/kylin-base.tar.gz'], 'linux', 'x64'), {
    ...environment,
    DSH_DESKTOP_EXTRA_PLUGINS_DIR: '/fixture/empty-plugins',
  }, run)
  expect(vi.mocked(extractZip)).toHaveBeenCalledOnce()
  expect(vi.mocked(smokePrimaryRuntime)).toHaveBeenCalledOnce()
  expect(stages).not.toContain('run prepare:runtime')
  expect(stages).toContain('run prepare:packages')
  expect(stages).toContain('run prepare:dsh')
  expect(stages).toContain('exec electron-builder --config electron-builder.config.mjs --linux --x64 --publish never')
  expect(stages).toContain('exec tsx scripts/smoke-packaged-runtime.ts --unsigned')
})

it('restores win7Overlay from prebuilt Win7 base bundles and prepares Win7 overrides/overlay when building locally', async () => {
  vi.mocked(restoreDesktopBaseBundle).mockReturnValueOnce({
    schemaVersion: 1,
    version: '0.2.0-rc.2',
    target: 'win7-x64',
    platform: 'win32',
    arch: 'x64',
    electronVersion: '44.11.6',
    nodeVersion: '24.22.3',
    files: [
      { path: 'desktop-lib/main.js', bytes: 1, sha256: '0'.repeat(64) },
      { path: 'electron/electron.zip', bytes: 1, sha256: '0'.repeat(64) },
      { path: 'runtime/versions.json', bytes: 1, sha256: '0'.repeat(64) },
      { path: 'win7-overlay/manifest.json', bytes: 1, sha256: '0'.repeat(64) },
    ],
  })
  const prebuilt = supervisor()
  await packageTarget(parseDesktopPackageInvocation(['win7-x64', '--unsigned', '--base-bundle', '/fixture/win7-x64.tar.gz'], 'win32', 'x64'), {
    ...environment,
    DSH_DESKTOP_EXTRA_PLUGINS_DIR: '/fixture/empty-plugins',
  }, prebuilt.run)
  expect(vi.mocked(restoreDesktopBaseBundle).mock.calls[0]?.[1]).toHaveProperty('win7Overlay')
  expect(prepareWin7Overlay).not.toHaveBeenCalled()

  vi.clearAllMocks()
  const local = supervisor()
  await packageTarget(parseDesktopPackageInvocation(['win7-ia32', '--unsigned'], 'win32', 'x64'), {
    ...environment,
  }, local.run)
  expect(prepareWin7NodePtyOverride).toHaveBeenCalledWith(expect.objectContaining({ target: 'win7-ia32' }))
  expect(prepareWin7Overlay).toHaveBeenCalledWith(expect.objectContaining({ target: 'win7-ia32' }))
})
