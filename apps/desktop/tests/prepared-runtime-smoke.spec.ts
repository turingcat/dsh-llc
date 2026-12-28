import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { smokePreparedRuntime } from '../scripts/smoke-prepared-runtime.ts'
import { smokeDesktopRuntime } from '../scripts/smoke-runtime.ts'
import { verifyRuntimeArchive } from '../scripts/verify-runtime-archive.ts'
import { verifyDesktopRuntime, writeDesktopRuntime } from '../src/runtime-tree.ts'
import { runtimeFixture } from './runtime-fixture.ts'

const { payload } = vi.hoisted(() => ({ payload: vi.fn(async (..._args: unknown[]) => ({ stdout: '' })) }))
vi.mock('node:child_process', async (importOriginal) => {
  const { promisify } = await import('node:util')
  return { ...await importOriginal<typeof import('node:child_process')>(),
    execFile: Object.assign(vi.fn(), { [promisify.custom]: payload }) }
})
vi.mock('../scripts/smoke-runtime.ts', () => ({ smokeDesktopRuntime: vi.fn(async () => {}) }))
vi.mock('../scripts/verify-runtime-archive.ts', () => ({ verifyRuntimeArchive: vi.fn(async () => undefined) }))

const roots: string[] = []
const hostArch = Object.getOwnPropertyDescriptor(process, 'arch')!
afterEach(() => {
  vi.unstubAllGlobals()
  Object.defineProperty(process, 'arch', hostArch)
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

it('retains payload progress and termination details when the child fails', async () => {
  const root = mkdtempSync(join(tmpdir(), 'prepared-runtime-failure-'))
  roots.push(root)
  const fixture = runtimeFixture(root)
  const target = { platform: 'win32' as const, arch: process.arch }
  writeDesktopRuntime(root, fixture.release, fixture.sharedPackages.map(entry => entry.name), target)
  const descriptor = await verifyDesktopRuntime(root, fixture.release.version, target)
  const failure = Object.assign(new Error('payload timed out'), {
    stdout: 'payload output\n', stderr: 'runtime payload: pty\n', killed: true, signal: 'SIGTERM',
  })
  payload.mockRejectedValueOnce(failure)
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  await expect(smokePreparedRuntime(root, join(root, 'electron'), join(root, 'runtime'), descriptor)).rejects.toBe(failure)
  expect(stdout).toHaveBeenCalledWith('payload output\n')
  expect(stderr).toHaveBeenCalledWith('runtime payload: pty\n')
  expect(stderr).toHaveBeenCalledWith('runtime payload: killed=true, signal=SIGTERM\n')
  expect(smokeDesktopRuntime).not.toHaveBeenCalled()
})

it('skips running Windows ARM64 binaries on an x64 build host', async () => {
  const root = mkdtempSync(join(tmpdir(), 'windows-cross-smoke-'))
  roots.push(root)
  const descriptor = { ...runtimeFixture(root), platform: 'win32' as const, arch: 'arm64' }
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' }, arch: { value: 'x64' } }))
  await smokePreparedRuntime(root, join(root, 'electron.exe'), root, descriptor)
  expect(payload).not.toHaveBeenCalled()
  expect(smokeDesktopRuntime).not.toHaveBeenCalled()
})

it('smokes an x64 target verified on an arm64 build host without revalidating against the host', async () => {
  const root = mkdtempSync(join(tmpdir(), 'prepared-runtime-target-'))
  roots.push(root)
  const fixture = runtimeFixture(root)
  const target = { platform: 'darwin' as const, arch: 'x64' }
  writeDesktopRuntime(root, fixture.release, fixture.sharedPackages.map(entry => entry.name), target)
  Object.defineProperty(process, 'arch', { ...hostArch, value: 'arm64' })
  await expect(verifyDesktopRuntime(root, fixture.release.version, { ...target, arch: process.arch }))
    .rejects.toThrow(/incompatible/u)
  const descriptor = await verifyDesktopRuntime(root, fixture.release.version, target)
  const electron = join(root, 'target-electron')
  const resources = join(root, 'runtime')
  await smokePreparedRuntime(root, electron, resources, descriptor)
  expect(payload.mock.calls[0]![0]).toBe(electron)
  expect(payload.mock.calls[0]![1]).toEqual(expect.arrayContaining([root, resources]))
  expect(smokeDesktopRuntime).toHaveBeenCalledWith(root, electron, descriptor, expect.any(Object), resources)
  const environment = vi.mocked(smokeDesktopRuntime).mock.calls[0]![3]
  expect(existsSync(environment.NARB_NATIVE_CACHE_DIR!)).toBe(false)
})

it('runs main-entry-smoke when smoking a packaged app.asar runtime', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'packaged-runtime-smoke-'))
  roots.push(baseDir)
  const archive = join(baseDir, 'app.asar')
  const root = join(archive, 'dsh')
  mkdirSync(root, { recursive: true })
  const fixture = runtimeFixture(root)
  const target = { platform: 'darwin' as const, arch: 'arm64' }
  writeDesktopRuntime(root, fixture.release, fixture.sharedPackages.map(entry => entry.name), target)
  const descriptor = await verifyDesktopRuntime(root, fixture.release.version, target)
  const electron = join(baseDir, 'target-electron')
  const resources = join(baseDir, 'runtime')

  await smokePreparedRuntime(root, electron, resources, descriptor)

  expect(verifyRuntimeArchive).toHaveBeenCalledWith(archive, descriptor)
  expect(payload.mock.calls).toHaveLength(2)
  expect(payload.mock.calls[0]![0]).toBe(electron)
  expect(payload.mock.calls[0]![1]).toEqual([
    '--experimental-vm-modules',
    '--disable-warning=ExperimentalWarning',
    resolve(import.meta.dirname, './fixtures/main-entry-smoke.mjs'),
    archive,
  ])
  expect(payload.mock.calls[1]![1]).toEqual(expect.arrayContaining([root, resources]))
})

it('fails main-entry-smoke when main.js imports an unbuilt dependency and passes once restored', () => {
  const appDir = mkdtempSync(join(tmpdir(), 'main-entry-smoke-fixture-'))
  roots.push(appDir)
  const fixturePath = resolve(import.meta.dirname, './fixtures/main-entry-smoke.mjs')

  mkdirSync(join(appDir, 'lib'), { recursive: true })
  mkdirSync(join(appDir, 'node_modules', '@deepseek-ai', 'cordis', 'src'), { recursive: true })
  mkdirSync(join(appDir, 'node_modules', '@deepseek-ai', 'cosmokit', 'lib'), { recursive: true })
  mkdirSync(join(appDir, 'node_modules', '@deepseek-ai', 'dsh-api-gateway', 'lib', 'types'), { recursive: true })

  writeFileSync(join(appDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-desktop',
    type: 'module',
    main: 'lib/main.js',
    dependencies: {
      '@deepseek-ai/cordis': '4.0.4',
      '@deepseek-ai/dsh-api-gateway': '0.2.0-rc.2',
    },
  }))
  writeFileSync(join(appDir, 'lib', 'main.js'), [
    'import { app } from "electron";',
    'import { Context } from "@deepseek-ai/cordis";',
    'import { REMOTE_STREAM_MUX_PATH } from "@deepseek-ai/dsh-api-gateway/stream-protocol";',
    'export { app, Context, REMOTE_STREAM_MUX_PATH };',
    '',
  ].join('\n'))

  writeFileSync(join(appDir, 'node_modules', '@deepseek-ai', 'cordis', 'package.json'), JSON.stringify({
    name: '@deepseek-ai/cordis',
    type: 'module',
    main: 'lib/index.js',
    exports: { '.': { default: './lib/index.js' } },
  }))
  writeFileSync(join(appDir, 'node_modules', '@deepseek-ai', 'cordis', 'src', 'index.ts'), 'export class Context {}\n')

  writeFileSync(join(appDir, 'node_modules', '@deepseek-ai', 'cosmokit', 'package.json'), JSON.stringify({
    name: '@deepseek-ai/cosmokit',
    type: 'module',
    main: 'lib/index.js',
    exports: { '.': { default: './lib/index.js' } },
  }))
  writeFileSync(join(appDir, 'node_modules', '@deepseek-ai', 'cosmokit', 'lib', 'index.js'), 'export const cosmokit = 1;\n')

  writeFileSync(join(appDir, 'node_modules', '@deepseek-ai', 'dsh-api-gateway', 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-api-gateway',
    type: 'module',
    main: 'lib/index.js',
    exports: {
      '.': { default: './lib/index.js' },
      './stream-protocol': { default: './lib/types/stream-protocol.js' },
    },
  }))
  writeFileSync(join(appDir, 'node_modules', '@deepseek-ai', 'dsh-api-gateway', 'lib', 'index.js'), 'export const gw = 1;\n')
  writeFileSync(join(appDir, 'node_modules', '@deepseek-ai', 'dsh-api-gateway', 'lib', 'types', 'stream-protocol.js'),
    'export const REMOTE_STREAM_MUX_PATH = "/mux";\n')

  const invoke = () => execFileSync(
    process.execPath,
    ['--experimental-vm-modules', '--disable-warning=ExperimentalWarning', fixturePath, appDir],
    { encoding: 'utf8' },
  )

  let stderr = ''
  let failed = false
  try {
    invoke()
  } catch (error) {
    failed = true
    stderr = typeof error === 'object' && error !== null && 'stderr' in error ? String(error.stderr) : String(error)
  }
  expect(failed).toBe(true)
  expect(stderr).toMatch(/ERR_MODULE_NOT_FOUND/u)
  expect(stderr).toMatch(/@deepseek-ai\/cordis\/lib\/index\.js/u)

  mkdirSync(join(appDir, 'node_modules', '@deepseek-ai', 'cordis', 'lib'), { recursive: true })
  writeFileSync(join(appDir, 'node_modules', '@deepseek-ai', 'cordis', 'lib', 'index.js'),
    'import { cosmokit } from "@deepseek-ai/cosmokit";\nexport class Context { static c = cosmokit; }\n')

  const output = JSON.parse(invoke()) as { main: string; checked: string[] }
  expect(output.main).toBe('lib/main.js')
  expect(output.checked).toEqual([
    '@deepseek-ai/cordis',
    '@deepseek-ai/dsh-api-gateway/stream-protocol',
  ])
})
