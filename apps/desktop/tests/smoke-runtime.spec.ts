/** Packaged runtime HTTP authentication and Office skill probe results. */

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import * as DesktopAuthentication from '@deepseek-ai/dsh-host-authentication-desktop'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { assertOfficeSkillsLoadable, fetchSmokeEndpoint, installSmokePlugin, smokeDesktopRuntime } from '../scripts/smoke-runtime.ts'
import { runtimeFixture } from './runtime-fixture.ts'

const boundary = vi.hoisted(() => ({
  start: vi.fn<() => Promise<{ url: string; injections: []; authenticationCookie: string }>>(),
  stop: vi.fn(async () => {}),
  run: vi.fn<(_executable: string, _args: string[], _options: { cwd?: string }) => Promise<{ stdout: string; stderr: string }>>(),
}))
vi.mock('../src/host-process.ts', () => ({
  DesktopHostProcess: class {
    start = boundary.start
    stop = boundary.stop
  },
}))
vi.mock('node:child_process', async (importOriginal) => {
  const { promisify } = await import('node:util')
  return { ...await importOriginal<typeof import('node:child_process')>(),
    execFile: Object.assign(vi.fn(), { [promisify.custom]: boundary.run }) }
})
afterEach(() => {
  boundary.start.mockReset()
  boundary.stop.mockClear()
  boundary.run.mockReset()
  vi.restoreAllMocks()
})

const loadedSkills = [
  { name: 'office', bytes: 1317 },
]

it.each([
  [200, 'desktop-installed-smoke-plugin@1.0.0', true],
  [200, 'desktop-installed-smoke-plugin@0.9.0', false],
  [404, 'desktop-installed-smoke-plugin@1.0.0', false],
] as const)('checks the installed route with the readiness Cookie (HTTP %i, %s)', async (status, body, active) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-smoke-auth-'))
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    if (!isAbsolute(root) || dirname(root) !== resolve(tmpdir()) || !basename(root).startsWith('dsh-smoke-auth-')) {
      throw new Error(`refusing unexpected fixture cleanup path: ${root}`)
    }
    await rm(root, { recursive: true, force: true })
  })
  const runtime = runtimeFixture(join(root, 'payload'))
  const resources = join(root, 'runtime')
  const primary = join(resources, 'primary-runtime')
  mkdirSync(primary, { recursive: true })
  writeFileSync(join(primary, 'runtime.json'), JSON.stringify({
    desktopVersion: '1.0.0', platform: process.platform, arch: process.arch,
    python: '3.12.0', pythonPackages: {},
  }))
  const secret = Buffer.alloc(32, 7).toString('base64url')
  const cookie = `dsh-desktop-session=${secret}`
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 }).await()
  await ctx.plugin(Connection).await()
  await ctx.plugin(DesktopAuthentication, { readSecret: () => secret }).await()
  const requests: { path: string | undefined; cookie: string | undefined }[] = []
  ctx.on('webserver/request', async (request, _response, next) => {
    requests.push({ path: request.url, cookie: request.headers.cookie })
    await next()
  })
  ctx.effect(() => ctx.webServer.registerFallback({
    handler(request, response) {
      const path = request.url
      if (path === '/') response.end('<html>packaged fixture</html>')
      else if (path === '/desktop-smoke') response.end('plugin route ready')
      else if (path === '/desktop-smoke-install') response.end(JSON.stringify({ application: 'applied' }))
      else if (path === '/desktop-smoke-installed') response.writeHead(status).end(body)
      else if (path === '/desktop-smoke-skills') response.end(JSON.stringify(loadedSkills))
      else if (path?.startsWith('/desktop-smoke-office/')) response.end('%PDF-1.7\nfixture\n%%EOF')
      else if (path?.startsWith('/desktop-smoke-office-operations/')) response.end(JSON.stringify({
        images: ['89504e470d0a1a0a'], converted: '504b0304', recalculated: path.endsWith('/xlsx') ? '504b0304' : null,
      }))
      else response.writeHead(404).end()
    },
  }))
  boundary.start.mockResolvedValue({ url: ctx.webServer.getOrigin(), injections: [], authenticationCookie: cookie })
  let smokeHome: string | undefined
  // Only package-manager and Office subprocess work is substituted; HTTP admission is real.
  boundary.run.mockImplementation(async (_executable, args, options) => {
    if (options.cwd === undefined) {
      const home = args.at(-1)!
      for (const extension of ['docx', 'xlsx', 'pptx']) writeFileSync(join(home, `input.${extension}`), 'fixture')
    } else {
      const home = options.cwd
      smokeHome = home
      const installed = join(home, 'profiles', 'desktop', 'node_modules', 'desktop-installed-smoke-plugin')
      if (args.includes('add')) {
        const source = args[args.indexOf('add') + 1]!.slice('file:'.length)
        cpSync(source, join(dirname(installed), basename(source)), { recursive: true })
      } else {
        if (!args.includes('remove') || !isAbsolute(home) || dirname(home) !== resolve(tmpdir())
          || !basename(home).startsWith('dsh-desktop-smoke-')) throw new Error('unexpected package-manager fixture operation')
        expect(readFileSync(join(installed, 'index.js'), 'utf8')).toContain('/desktop-smoke-installed')
        rmSync(installed, { recursive: true })
      }
    }
    return { stdout: '', stderr: '' }
  })
  vi.spyOn(console, 'log').mockImplementation(() => {})
  const smoke = smokeDesktopRuntime(join(root, 'payload'), process.execPath, runtime, {}, resources)
  if (!active) {
    await expect(smoke).rejects.toThrow('bundled pnpm plugin installation failed')
    expect(requests.at(-1)?.path).toBe('/desktop-smoke-installed')
    expect(boundary.stop).toHaveBeenCalledOnce()
    expect(existsSync(smokeHome!)).toBe(false)
    return
  }
  await smoke
  expect(boundary.run).toHaveBeenLastCalledWith(process.execPath, expect.arrayContaining([
    'add', `file:${join(smokeHome!, 'desktop-runtime-smoke-plugin')}`, '--offline', '--ignore-scripts',
  ]), expect.objectContaining({ cwd: smokeHome }))
  expect(requests.map(request => request.path)).toEqual([
    '/', '/desktop-smoke', '/desktop-smoke-install', '/desktop-smoke-installed', '/desktop-smoke-skills',
    '/desktop-smoke-office/docx', '/desktop-smoke-office/xlsx', '/desktop-smoke-office/pptx',
    '/desktop-smoke-office-operations/docx', '/desktop-smoke-office-operations/xlsx', '/desktop-smoke-office-operations/pptx',
  ])
  expect(requests.every(request => request.cookie === cookie)).toBe(true)
  expect(boundary.stop).toHaveBeenCalledOnce()
  expect(smokeHome).toBeDefined()
  expect(existsSync(smokeHome!)).toBe(false)
})

describe('bundled pnpm smoke installation', () => {
  const profile = join(tmpdir(), 'smoke', 'profiles', 'desktop')
  const manifest = join(profile, 'package.json')
  const output = `[EPERM] EPERM: operation not permitted, rename '${manifest}.1847656726' -> '${manifest}'`
  const run = { exitCode: 4294963248, kind: 'permission', output }
  const failed = { stage: 'install', application: 'failed', changed: false, packageResult: run }

  it('retries the Windows profile swap once after rollback and reports the contention', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const install = vi.fn().mockResolvedValueOnce(Response.json(failed)).mockResolvedValueOnce(Response.json({ application: 'applied' }))
    await expect(installSmokePlugin(install, profile, 'win32')).resolves.toContain('applied')
    expect(install).toHaveBeenCalledTimes(2)
    expect(warning).toHaveBeenCalledWith(expect.stringContaining(output))
  })

  it('surfaces persistent Windows lock failures after the second attempt', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const install = vi.fn(async () => Response.json(failed))
    await expect(installSmokePlugin(install, profile, 'win32')).rejects.toThrow('attempt 2')
    expect(install).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['pending module replacement', { stage: 'enable', application: 'restart-required', changed: true,
      enabled: true, restartReason: 'module-comparison', packageResult: { exitCode: 0 } }, 'win32'],
    ['non-Windows', failed, 'linux'],
    ['partial changes', { ...failed, changed: true }, 'win32'],
    ['timeout', { ...failed, packageResult: { ...run, timedOut: true } }, 'win32'],
    ['other profile', { ...failed, packageResult: { ...run, output: output.replaceAll(manifest, 'other') } }, 'win32'],
    ['unrelated permission failure', { ...failed, packageResult: { ...run, output: 'EPERM: open' } }, 'win32'],
    ['cancelled install', { ...failed, application: 'cancelled' }, 'win32'],
    ['enablement', { ...failed, stage: 'enable' }, 'win32'],
  ] as const)('fails immediately for %s', async (_reason, result, platform) => {
    const install = vi.fn(async () => Response.json(result))
    await expect(installSmokePlugin(install, profile, platform)).rejects.toThrow('attempt 1')
    expect(install).toHaveBeenCalledOnce()
  })
})

describe('assertOfficeSkillsLoadable', () => {
  it('accepts the office skill with a nonempty body and no path', () => {
    expect(() => { assertOfficeSkillsLoadable(loadedSkills) }).not.toThrow()
  })

  it('rejects an empty office skill and reports every result', () => {
    const results = [...loadedSkills.map(skill => ({ ...skill, bytes: 0 })), { name: 'other', bytes: 10 }]
    expect(() => { assertOfficeSkillsLoadable(results) }).toThrow(
      `desktop runtime: packaged Office skills are not loadable: ${JSON.stringify(results)}`,
    )
  })

  it('rejects results missing the office skill', () => {
    const results = [{ name: 'office-docx', bytes: 4543 }]
    expect(() => { assertOfficeSkillsLoadable(results) }).toThrow(
      `desktop runtime: packaged Office skills are not loadable: ${JSON.stringify(results)}`,
    )
  })

  it('ignores empty results for skills other than office', () => {
    expect(() => { assertOfficeSkillsLoadable([...loadedSkills, { name: 'other', bytes: 0 }]) }).not.toThrow()
  })
})

it('sets connection: close and retries once on a transient fetch TypeError while host is alive', async () => {
  const seenHeaders: Record<string, string>[] = []
  const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    seenHeaders.push((init?.headers ?? {}) as Record<string, string>)
    if (seenHeaders.length === 1) {
      throw new TypeError('fetch failed', { cause: new Error('other side closed') })
    }
    return new Response('ok', { status: 200 })
  }) as unknown as typeof fetch

  const res = await fetchSmokeEndpoint('office:docx', 'http://127.0.0.1:50560/desktop-smoke-office/docx', {
    headers: { cookie: 'a=1' },
    timeoutMs: 5_000,
    fetchImpl,
    retryDelayMs: 1,
    getHostFailure: () => undefined,
    getHostStderr: () => '',
  })

  expect(res.status).toBe(200)
  expect(seenHeaders).toEqual([
    { cookie: 'a=1', connection: 'close' },
    { cookie: 'a=1', connection: 'close' },
  ])
})

it('does not retry when host has already failed and surfaces cause, host failure, and stderr', async () => {
  const fetchImpl = vi.fn(async () => {
    throw new TypeError('fetch failed', { cause: new Error('ECONNRESET') })
  }) as unknown as typeof fetch

  await expect(
    fetchSmokeEndpoint('office:pptx', 'http://127.0.0.1:50560/desktop-smoke-office/pptx', {
      fetchImpl,
      retryDelayMs: 1,
      getHostFailure: () => new Error('dsh desktop host exited with 3221225477'),
      getHostStderr: () => 'FATAL ERROR: wasm out of memory',
    }),
  ).rejects.toThrow(/office:pptx request failed.*ECONNRESET.*exited with 3221225477.*wasm out of memory/su)
  expect(fetchImpl).toHaveBeenCalledTimes(1)
})
