import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GatewayUpdateFetch } from '../src/gateway-update.ts'
import type { DesktopUpdateState } from '../src/ipc.ts'
import { DesktopUpdatePreparationError } from '../src/update-error.ts'

const { openPathMock } = vi.hoisted(() => ({ openPathMock: vi.fn<(path: string) => Promise<string>>(async () => '') }))
vi.mock('electron', () => ({
  app: { getVersion: () => '1.0.0', quit: vi.fn() },
  shell: { openPath: openPathMock },
}))

const {
  GatewayUpdateCoordinator,
  gatewayInstallerFilename,
  gatewaySha256Url,
  parseGatewayDesktopRelease,
  parseGatewaySha256,
  resolveGatewayUpdateChannel,
  resolveGatewayUpdateOrigin,
} = await import('../src/gateway-update.ts')

type Channel = 'win-x64' | 'win7-x64' | 'win7-ia32' | 'mac-arm64' | 'kylin-x64' | 'kylin-arm64'

const DEFAULT_COS_ROOT = 'https://download.linyeyun.cn/heybuddy/stable'

function preReleaseBody(
  version = 'v1.1.0',
  overrides: Partial<Record<Channel, { format: string; filename: string; url: string; available: boolean }[]>> = {},
  payload: number[][] = [[4]],
) {
  const stripped = version.replace(/^[vV]/u, '')
  const defaults: Record<Channel, { format: string; filename: string; url: string; available: boolean }[]> = {
    'win-x64': [{
      format: 'exe',
      filename: `HeyBuddy-${stripped}-win-x64-unsigned.exe`,
      url: `${DEFAULT_COS_ROOT}/HeyBuddy-${stripped}-win-x64-unsigned.exe`,
      available: true,
    }],
    'win7-x64': [{
      format: 'exe',
      filename: `HeyBuddy-${stripped}-win7-x64-unsigned.exe`,
      url: `${DEFAULT_COS_ROOT}/HeyBuddy-${stripped}-win7-x64-unsigned.exe`,
      available: true,
    }],
    'win7-ia32': [{
      format: 'exe',
      filename: `HeyBuddy-${stripped}-win7-ia32-unsigned.exe`,
      url: `${DEFAULT_COS_ROOT}/HeyBuddy-${stripped}-win7-ia32-unsigned.exe`,
      available: true,
    }],
    'mac-arm64': [{
      format: 'dmg',
      filename: `HeyBuddy-${stripped}-mac-arm64-self-signed.dmg`,
      url: `${DEFAULT_COS_ROOT}/HeyBuddy-${stripped}-mac-arm64-self-signed.dmg`,
      available: true,
    }],
    'kylin-x64': [{
      format: 'deb',
      filename: `HeyBuddy-${stripped}-kylin-x64-unsigned.deb`,
      url: `${DEFAULT_COS_ROOT}/HeyBuddy-${stripped}-kylin-x64-unsigned.deb`,
      available: true,
    }],
    'kylin-arm64': [{
      format: 'deb',
      filename: `HeyBuddy-${stripped}-kylin-arm64-unsigned.deb`,
      url: `${DEFAULT_COS_ROOT}/HeyBuddy-${stripped}-kylin-arm64-unsigned.deb`,
      available: true,
    }],
  }
  const platforms = (Object.keys(defaults) as Channel[]).map(id => ({
    id,
    files: (overrides[id] ?? defaults[id]).map(file => ({
      ...file,
      url: file.url.replace(DEFAULT_COS_ROOT + '/', DEFAULT_COS_ROOT.replace('/stable', stripped.includes('-') ? '/rc' : '/stable') + '/releases/' + stripped + '/'),
      size: payload.flat().length,
      sha256: sha256Of(payload),
    })),
  }))
  return {
    success: true,
    message: '',
    data: {
      configured: true,
      channel: stripped.includes('-') ? 'test' : 'stable',
      update_available: true,
      version,
      platforms,
    },
  }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
}

function sha256Of(chunks: number[][]): string {
  const hash = createHash('sha256')
  for (const chunk of chunks) hash.update(new Uint8Array(chunk))
  return hash.digest('hex')
}

function checksumResponse(chunks: number[][], filename?: string): Response {
  const hex = sha256Of(chunks)
  const line = filename === undefined ? `${hex}\n` : `${hex}  ${filename}\n`
  return new Response(line, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } })
}

function downloadResponse(chunks: number[][], total?: number): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk))
      controller.close()
    },
  })
  const headers: Record<string, string> = {}
  if (total !== undefined) headers['content-length'] = String(total)
  return new Response(body, { status: 200, headers })
}

function gatedStream(first: Uint8Array[]): { body: ReadableStream<Uint8Array>; release: (chunk: Uint8Array) => void } {
  let release: (chunk: Uint8Array) => void = () => {}
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of first) controller.enqueue(chunk)
      release = (chunk) => { controller.enqueue(chunk); controller.close() }
    },
  })
  return { body, release }
}

interface Fixture {
  coordinator: InstanceType<typeof GatewayUpdateCoordinator>
  states: DesktopUpdateState[]
  fetchImpl: ReturnType<typeof vi.fn<GatewayUpdateFetch>>
  beforeRestart: ReturnType<typeof vi.fn<() => Promise<boolean>>>
  launchInstaller: ReturnType<typeof vi.fn>
  quit: ReturnType<typeof vi.fn>
  downloadDir: string
}

const coordinators: InstanceType<typeof GatewayUpdateCoordinator>[] = []
const directories: string[] = []
afterEach(() => {
  openPathMock.mockReset()
  openPathMock.mockResolvedValue('')
  for (const item of coordinators.splice(0)) item.dispose()
  for (const dir of directories.splice(0)) void rm(dir, { recursive: true, force: true })
})

async function fixture(options: {
  release?: () => Response
  feed?: 'stable' | 'test'
  installed?: string
  payload?: number[][]
  platform?: string
  channel?: Channel | undefined
  omitChannel?: boolean
  timeoutMs?: number
  useDefaultLauncher?: boolean
} = {}): Promise<Fixture> {
  const downloadDir = await mkdtemp(join(tmpdir(), 'gateway-update-'))
  directories.push(downloadDir)
  const fetchImpl = vi.fn<GatewayUpdateFetch>(async () => options.release?.() ?? jsonResponse(preReleaseBody('v1.1.0', {}, options.payload)))
  const beforeRestart = vi.fn<() => Promise<boolean>>(async () => true)
  const launchInstaller = vi.fn<() => Promise<void> | void>()
  const quit = vi.fn()
  const states: DesktopUpdateState[] = []
  const coordinator = new GatewayUpdateCoordinator(
    (state) => { states.push(state); return state },
    beforeRestart,
    {
      origin: 'https://gateway.example.com',
      downloadDir,
      platform: options.platform ?? 'win32',
      ...(options.omitChannel ? {} : 'channel' in options ? { channel: options.channel } : { channel: 'win-x64' }),
      timeoutMs: options.timeoutMs ?? 5_000,
      feed: options.feed ?? 'stable',
      currentVersion: () => options.installed ?? '1.0.0',
      fetchImpl,
      ...(options.useDefaultLauncher ? {} : { launchInstaller }),
      quit,
    },
  )
  coordinators.push(coordinator)
  return { coordinator, states, fetchImpl, beforeRestart, launchInstaller, quit, downloadDir }
}

describe('gateway update origin and channel resolution', () => {
  it('returns no channel for an absent origin setting', () => {
    expect(resolveGatewayUpdateOrigin(undefined)).toBeUndefined()
  })

  it('accepts one bare HTTPS origin and loopback HTTP only', () => {
    expect(resolveGatewayUpdateOrigin('https://gateway.example.com')).toBe('https://gateway.example.com')
    expect(resolveGatewayUpdateOrigin('http://127.0.0.1:3000')).toBe('http://127.0.0.1:3000')
    expect(() => resolveGatewayUpdateOrigin('http://gateway.example.com')).toThrow(/HTTPS origin/u)
    expect(() => resolveGatewayUpdateOrigin('https://user:pass@gateway.example.com')).toThrow(/HTTPS origin/u)
    expect(() => resolveGatewayUpdateOrigin('https://gateway.example.com/status')).toThrow(/HTTPS origin/u)
    expect(() => resolveGatewayUpdateOrigin('https://gateway.example.com/?q=1')).toThrow(/HTTPS origin/u)
  })

  it('resolves all 6 supported targets and refuses to fall back on explicit unsupported targets', () => {
    for (const target of ['win-x64', 'win7-x64', 'win7-ia32', 'mac-arm64', 'kylin-x64', 'kylin-arm64'] as const) {
      expect(resolveGatewayUpdateChannel(target, 'darwin', 'x64')).toBe(target)
    }
    expect(resolveGatewayUpdateChannel('mac-x64', 'darwin', 'arm64')).toBeUndefined()
    expect(resolveGatewayUpdateChannel('unknown-target', 'win32', 'x64')).toBeUndefined()

    expect(resolveGatewayUpdateChannel(undefined, 'win32', 'x64')).toBe('win-x64')
    expect(resolveGatewayUpdateChannel('', 'win32', 'ia32')).toBe('win7-ia32')
    expect(resolveGatewayUpdateChannel(undefined, 'darwin', 'arm64')).toBe('mac-arm64')
    expect(resolveGatewayUpdateChannel(undefined, 'linux', 'x64')).toBe('kylin-x64')
    expect(resolveGatewayUpdateChannel(undefined, 'linux', 'arm64')).toBe('kylin-arm64')
    expect(resolveGatewayUpdateChannel(undefined, 'darwin', 'x64')).toBeUndefined()
    expect(resolveGatewayUpdateChannel(undefined, 'win32', 'arm64')).toBeUndefined()
  })
})

describe('gateway desktop release parsing', () => {
  it.each([
    ['win-x64', 'HeyBuddy-1.1.0-rc.9-win-x64-unsigned.exe'],
    ['win7-x64', 'HeyBuddy-1.1.0-rc.9-win7-x64-unsigned.exe'],
    ['win7-ia32', 'HeyBuddy-1.1.0-rc.9-win7-ia32-unsigned.exe'],
    ['mac-arm64', 'HeyBuddy-1.1.0-rc.9-mac-arm64-self-signed.dmg'],
    ['kylin-x64', 'HeyBuddy-1.1.0-rc.9-kylin-x64-unsigned.deb'],
    ['kylin-arm64', 'HeyBuddy-1.1.0-rc.9-kylin-arm64-unsigned.deb'],
  ] as const)('parses %s from /api/desktop/pre-release including prerelease and unsigned/self-signed names', (channel, filename) => {
    expect(parseGatewayDesktopRelease(preReleaseBody('v1.1.0-rc.9'), channel, 'test')).toMatchObject({
      version: '1.1.0-rc.9',
      downloadUrl: 'https://download.linyeyun.cn/heybuddy/rc/releases/1.1.0-rc.9/' + filename,
      filename,
    })
  })

  it('parses optional release_notes from /api/desktop/pre-release and silently ignores malformed payloads', () => {
    const withNotes = preReleaseBody('v1.2.0')
    ;(withNotes.data as Record<string, unknown>).release_notes = {
      schema_version: 1,
      generated_at: '2026-12-24T08:00:00Z',
      releases: [{
        version: '1.2.0',
        date: '2026-12-24',
        summary: 'Improved startup stability.',
        highlights: ['Faster workspace launch'],
        highlights_source: 'copilot',
        changes: ['Reduced initialization latency'],
      }],
    }
    expect(parseGatewayDesktopRelease(withNotes, 'win-x64')).toMatchObject({
      version: '1.2.0',
      releaseNotes: {
        schemaVersion: 1,
        generatedAt: '2026-12-24T08:00:00Z',
        releases: [{
          version: '1.2.0',
          date: '2026-12-24',
          summary: 'Improved startup stability.',
          highlights: ['Faster workspace launch'],
          highlightsSource: 'copilot',
          changes: ['Reduced initialization latency'],
        }],
      },
    })

    const badNotes = preReleaseBody('v1.2.0')
    ;(badNotes.data as Record<string, unknown>).release_notes = { schema_version: 99, releases: 'invalid' }
    const parsedBad = parseGatewayDesktopRelease(badNotes, 'win-x64')
    expect(parsedBad).toBeDefined()
    expect(parsedBad?.version).toBe('1.2.0')
    expect(parsedBad?.releaseNotes).toBeUndefined()
  })

  it('accepts signed filenames, case-insensitive names, and percent-encoded URL basenames', () => {
    expect(parseGatewayDesktopRelease(preReleaseBody('1.2.0', {
      'win-x64': [{
        format: 'exe',
        filename: 'heybuddy-1.2.0-WIN-X64.EXE',
        url: 'https://download.linyeyun.cn/heybuddy/stable/heybuddy-1.2.0%2DWIN%2DX64.EXE',
        available: true,
      }],
    }), 'win-x64')).toMatchObject({
      version: '1.2.0',
      downloadUrl: 'https://download.linyeyun.cn/heybuddy/stable/releases/1.2.0/heybuddy-1.2.0%2DWIN%2DX64.EXE',
      filename: 'heybuddy-1.2.0-WIN-X64.EXE',
    })
  })

  it('treats unconfigured responses, missing platforms, unavailable files, or empty URLs as idle', () => {
    expect(parseGatewayDesktopRelease({
      success: true,
      data: { configured: false, version: '', platforms: [] },
    }, 'win-x64')).toBeUndefined()

    expect(parseGatewayDesktopRelease({
      success: true,
      data: { configured: true, version: 'v1.2.0', platforms: [] },
    }, 'mac-arm64')).toBeUndefined()

    expect(parseGatewayDesktopRelease(preReleaseBody('v1.2.0', {
      'kylin-x64': [{ format: 'deb', filename: '', url: '', available: false }],
    }), 'kylin-x64')).toBeUndefined()

    expect(parseGatewayDesktopRelease(preReleaseBody('v1.2.0', {
      'kylin-x64': [{ format: 'deb', filename: 'HeyBuddy-1.2.0-kylin-x64.deb', url: '   ', available: true }],
    }), 'kylin-x64')).toBeUndefined()

    expect(parseGatewayDesktopRelease(preReleaseBody('v1.2.0', {
      'kylin-x64': [{ format: 'tar.gz', filename: 'HeyBuddy-1.2.0-kylin-x64.tar.gz', url: `${DEFAULT_COS_ROOT}/HeyBuddy-1.2.0-kylin-x64.tar.gz`, available: true }],
    }), 'kylin-x64')).toBeUndefined()
  })

  it('rejects cross-channel names, version mismatches, invalid SemVer, and non-installer suffixes', () => {
    expect(() => parseGatewayDesktopRelease(preReleaseBody('v1.2.0', {
      'win7-ia32': [{
        format: 'exe',
        filename: 'HeyBuddy-1.2.0-win7-x64-unsigned.exe',
        url: `${DEFAULT_COS_ROOT}/HeyBuddy-1.2.0-win7-x64-unsigned.exe`,
        available: true,
      }],
    }), 'win7-ia32')).toThrow(/carries no version/u)

    expect(() => parseGatewayDesktopRelease(preReleaseBody('v1.2.0', {
      'win-x64': [{
        format: 'exe',
        filename: 'HeyBuddy-1.1.0-win-x64.exe',
        url: `${DEFAULT_COS_ROOT}/HeyBuddy-1.1.0-win-x64.exe`,
        available: true,
      }],
    }), 'win-x64')).toThrow(/does not match release version/u)

    expect(() => parseGatewayDesktopRelease(preReleaseBody('v1.2.0', {
      'win-x64': [{
        format: 'exe',
        filename: 'HeyBuddy-1.2.0-win-x64.exe.blockmap',
        url: `${DEFAULT_COS_ROOT}/HeyBuddy-1.2.0-win-x64.exe.blockmap`,
        available: true,
      }],
    }), 'win-x64')).toThrow(/carries no version/u)

    expect(() => parseGatewayDesktopRelease(preReleaseBody('v1.2', {
      'win-x64': [{
        format: 'exe',
        filename: 'HeyBuddy-1.2-win-x64.exe',
        url: `${DEFAULT_COS_ROOT}/HeyBuddy-1.2-win-x64.exe`,
        available: true,
      }],
    }), 'win-x64')).toThrow(/not valid SemVer/u)

    expect(() => parseGatewayDesktopRelease(preReleaseBody('v1.2.0', {
      'win-x64': [{
        format: 'exe',
        filename: 'HeyBuddy-latest-win-x64.exe',
        url: `${DEFAULT_COS_ROOT}/HeyBuddy-latest-win-x64.exe`,
        available: true,
      }],
    }), 'win-x64')).toThrow(/installer filename version is not valid SemVer/u)
  })

  it('enforces strict SemVer contract on both release version and installer filename version', () => {
    const forbiddenVectors = [
      '1.0.0--a',
      '1.0.0-rc.9007199254740992',
      '1.0.0-rc.999999999999999999999',
      'vv1.0.0',
      '1.0.0+build.1',
      '01.0.0',
      '1.0.0-rc.01',
      '1.0.0-rc.',
      'v1.0.0\n',
    ]
    for (const badVersion of forbiddenVectors) {
      expect(() => parseGatewayDesktopRelease(preReleaseBody(badVersion), 'win-x64')).toThrow(/not valid SemVer/u)

      const body = preReleaseBody('v1.2.0')
      const winPlatform = (body.data as { platforms: { id: string; files: { filename: string; url: string }[] }[] })
        .platforms.find(item => item.id === 'win-x64')!
      const file = winPlatform.files[0]!
      file.filename = file.filename.replace('1.2.0', badVersion)
      file.url = file.url.replace('HeyBuddy-1.2.0', 'HeyBuddy-' + encodeURIComponent(badVersion))
      expect(() => parseGatewayDesktopRelease(body, 'win-x64')).toThrow(/not valid SemVer|carries no version/u)
    }

    expect(parseGatewayDesktopRelease(preReleaseBody('v1.2.2-rc.10'), 'win-x64', 'test')?.version).toBe('1.2.2-rc.10')
    expect(parseGatewayDesktopRelease(preReleaseBody('1.0.0-rc.9007199254740991'), 'win-x64', 'test')?.version).toBe('1.0.0-rc.9007199254740991')
    expect(parseGatewayDesktopRelease(preReleaseBody('1.2.2'), 'win-x64')?.version).toBe('1.2.2')
  })

  it('rejects malformed URLs and malformed release envelopes', () => {
    expect(() => parseGatewayDesktopRelease(preReleaseBody('v1.2.0', {
      'win-x64': [{ format: 'exe', filename: 'x', url: 'not a url', available: true }],
    }))).toThrow(/not a URL/u)
    expect(() => parseGatewayDesktopRelease(preReleaseBody('v1.2.0', {
      'win-x64': [{ format: 'exe', filename: 'x', url: 'https://user:pass@download.linyeyun.cn/HeyBuddy-1.2.0-win-x64.exe', available: true }],
    }))).toThrow(/HTTP\(S\) URL/u)
    expect(() => parseGatewayDesktopRelease(preReleaseBody('v1.2.0', {
      'win-x64': [{ format: 'exe', filename: 'x', url: 'ftp://download.linyeyun.cn/HeyBuddy-1.2.0-win-x64.exe', available: true }],
    }))).toThrow(/HTTP\(S\) URL/u)

    expect(() => parseGatewayDesktopRelease('busy')).toThrow(/not an object/u)
    expect(() => parseGatewayDesktopRelease({ success: false })).toThrow(/refused/u)
    expect(() => parseGatewayDesktopRelease({ success: true })).toThrow(/no data object/u)
    expect(() => parseGatewayDesktopRelease({ success: true, data: { platforms: [] } })).toThrow(/invalid configured flag/u)
    expect(() => parseGatewayDesktopRelease({ success: true, data: { configured: true } })).toThrow(/no platforms list/u)
    expect(() => parseGatewayDesktopRelease({ success: true, data: { configured: true, version: '', platforms: [] } })).toThrow(/carries no version/u)
    expect(() => parseGatewayDesktopRelease({
      success: true,
      data: { configured: true, version: 'v1.2.0', platforms: [{ id: 'win-x64', files: 'not-an-array' }] },
    }, 'win-x64')).toThrow(/carries no files list/u)
  })
})

describe('gateway sha256 parsing and installer filename helpers', () => {
  it('parses standard, hash-only, BOM+CRLF, binary-mode asterisk, and path-prefixed checksum lines', () => {
    const digest = 'a'.repeat(64)
    expect(parseGatewaySha256(`${digest}  HeyBuddy-1.1.0-win-x64-unsigned.exe\n`, 'HeyBuddy-1.1.0-win-x64-unsigned.exe').toString('hex'))
      .toBe(digest)
    expect(parseGatewaySha256(`${digest.toUpperCase()}\n`, 'HeyBuddy-1.1.0-win-x64-unsigned.exe').toString('hex'))
      .toBe(digest)
    expect(parseGatewaySha256(`\uFEFF${digest.toUpperCase()}  *dist/installers/HeyBuddy-1.1.0-mac-arm64-self-signed.dmg\r\n`, 'HeyBuddy-1.1.0-mac-arm64-self-signed.dmg').toString('hex'))
      .toBe(digest)
    expect(parseGatewaySha256(`${digest}  C:\\out\\HeyBuddy-1.1.0-win-x64.exe\r\n`, 'HeyBuddy-1.1.0-win-x64.exe').toString('hex'))
      .toBe(digest)
  })

  it('rejects empty, multi-line, invalid-hex, and filename-mismatched checksum documents', () => {
    const digest = 'a'.repeat(64)
    expect(() => parseGatewaySha256('', 'HeyBuddy-1.1.0-win-x64.exe')).toThrow(/exactly one entry/u)
    expect(() => parseGatewaySha256(`${digest}  a.exe\n${digest}  b.exe\n`, 'a.exe')).toThrow(/exactly one entry/u)
    expect(() => parseGatewaySha256('not-a-hash  a.exe\n', 'a.exe')).toThrow(/invalid SHA-256 format/u)
    expect(() => parseGatewaySha256(`${digest}  other.exe\n`, 'HeyBuddy-1.1.0-win-x64.exe')).toThrow(/filename mismatch/u)
  })

  it('derives sibling .sha256 URLs and per-channel fallback filenames', () => {
    expect(gatewaySha256Url('https://download.linyeyun.cn/heybuddy/stable/HeyBuddy-1.1.0-win-x64-unsigned.exe'))
      .toBe('https://download.linyeyun.cn/heybuddy/stable/HeyBuddy-1.1.0-win-x64-unsigned.exe.sha256')

    expect(gatewayInstallerFilename('https://downloads.example.com/', '1.1.0', 'win-x64')).toBe('HeyBuddy-1.1.0-win-x64.exe')
    expect(gatewayInstallerFilename('https://downloads.example.com/', '1.1.0', 'win7-ia32')).toBe('HeyBuddy-1.1.0-win7-ia32.exe')
    expect(gatewayInstallerFilename('https://downloads.example.com/', '1.1.0', 'mac-arm64')).toBe('HeyBuddy-1.1.0-mac-arm64.dmg')
    expect(gatewayInstallerFilename('https://downloads.example.com/', '1.1.0', 'kylin-x64')).toBe('HeyBuddy-1.1.0-kylin-x64.deb')
    expect(gatewayInstallerFilename('https://downloads.example.com/', '1.1.0', 'kylin-arm64')).toBe('HeyBuddy-1.1.0-kylin-arm64.deb')
    expect(gatewayInstallerFilename('https://downloads.example.com/a:b|c*.exe', '1.1.0')).toBe('a_b_c_.exe')
    const longName = `${'x'.repeat(200)}.dmg`
    expect(gatewayInstallerFilename(`https://downloads.example.com/${longName}`, '1.1.0', 'mac-arm64'))
      .toBe(`${'x'.repeat(116)}.dmg`)
  })
})

describe('gateway update coordinator', () => {
  it.each([
    ['1.3.0-rc.6', '1.3.0-rc.8', 'available'],
    ['1.3.0-rc.9', '1.3.0-rc.10', 'available'],
    ['1.3.0-rc.8', '1.3.0', 'available'],
    ['1.3.0', '1.3.0-rc.10', 'idle'],
    ['1.3.0', '1.3.0', 'idle'],
  ])('compares %s with %s before offering an update', async (installed, version, phase) => {
    const feed = version.includes('-') ? 'test' : 'stable'
    const f = await fixture({ installed, feed, release: () => jsonResponse(preReleaseBody(version)) })
    expect((await f.coordinator.check()).phase).toBe(phase)
    expect(f.fetchImpl).toHaveBeenCalledWith('https://gateway.example.com/api/desktop/pre-release?channel=' + feed + '&version=' + installed,
      expect.objectContaining({ method: 'GET' }))
    if (phase === 'idle') await expect(f.coordinator.download(version)).rejects.toThrow('no checked update')
  })

  it('rejects mismatched response channels, URL roots, versions, sizes and digests', async () => {
    const body = preReleaseBody('1.3.0-rc.8')
    const { data } = body
    expect(() => parseGatewayDesktopRelease(body, 'win-x64', 'stable')).toThrow('channel mismatch')
    data.channel = 'stable'
    expect(() => parseGatewayDesktopRelease(body, 'win-x64', 'stable')).toThrow('channel mismatch')
    data.channel = 'test'
    const file = data.platforms[0]!.files[0]!
    const url = file.url
    for (const bad of [url.replace('/rc/', '/stable/'), url.replace('/1.3.0-rc.8/', '/1.3.0/')]) {
      file.url = bad
      expect(() => parseGatewayDesktopRelease(body, 'win-x64', 'test')).toThrow('release path')
    }
    file.url = url
    file.size = 0
    expect(() => parseGatewayDesktopRelease(body, 'win-x64', 'test')).toThrow('size')
    file.size = 1
    file.sha256 = '0'.repeat(64)
    const f = await fixture({ feed: 'test', release: () => jsonResponse(body) })
    await f.coordinator.check()
    f.fetchImpl.mockResolvedValueOnce(downloadResponse([[4]], 1))
      .mockResolvedValueOnce(checksumResponse([[4]], 'HeyBuddy-1.3.0-rc.8-win-x64-unsigned.exe'))
    const mismatch = await f.coordinator.download('1.3.0-rc.8')
    expect(mismatch.phase).toBe('error')
    expect(mismatch.message).toMatch(/checksum mismatch/u)
    expect(await readdir(f.downloadDir)).toEqual([])
    await expect(f.coordinator.install('1.3.0-rc.8')).rejects.toThrow('not ready')
  })

  it('retires delayed checks, filters notes and checks the new selection immediately', async () => {
    const f = await fixture()
    const first = Promise.withResolvers<Response>()
    const started = Promise.withResolvers<undefined>()
    const body = preReleaseBody('1.3.0-rc.8')
    Object.assign(body.data, { release_notes: { schema_version: 1, releases: [
      { version: '1.3.0-rc.8', date: '2026-12-31', summary: 'Preview' },
      { version: '1.2.0', date: '2026-12-30', summary: 'Stable' },
    ] } })
    f.fetchImpl.mockImplementationOnce(() => { started.resolve(undefined); return first.promise }).mockResolvedValueOnce(jsonResponse(body))
    const old = f.coordinator.check(true)
    await started.promise
    await f.coordinator.switchChannel('test', async () => {})
    expect(f.fetchImpl).toHaveBeenCalledTimes(2)
    first.resolve(jsonResponse(preReleaseBody('1.4.0')))
    await old
    const state = await f.coordinator.check()
    expect(state.version).toBe('1.3.0-rc.8')
    expect(state.releaseNotes?.releases.map(entry => entry.version)).toEqual(['1.3.0-rc.8'])
    expect(f.states.some(value => value.version === '1.4.0')).toBe(false)
  })

  it('bounds the delay before the first installer headers and refuses unrelated notes', async () => {
    const body = preReleaseBody()
    Object.assign(body.data, { release_notes: { channel: 'test', schema_version: 1, releases: [
      { version: '1.1.0', date: '2026-12-31', summary: 'Wrong feed' },
    ] } })
    const f = await fixture({ timeoutMs: 40, release: () => jsonResponse(body) })
    expect((await f.coordinator.check()).releaseNotes).toBeUndefined()
    f.fetchImpl.mockImplementationOnce(() => new Promise<Response>(() => {}))
    const timeout = await f.coordinator.download('1.1.0')
    expect(timeout.phase).toBe('error')
    expect(timeout.message).toMatch(/ETIMEDOUT/u)
  })

  it('cancels a stalled download, rejects the old confirmation and retains the channel on save failure', async () => {
    const f = await fixture()
    await f.coordinator.check()
    const old = f.coordinator.revision
    await expect(f.coordinator.switchChannel('test', async () => { throw new Error('read only') })).rejects.toThrow('read only')
    expect(f.coordinator.selectedChannel).toBe('stable')
    const started = Promise.withResolvers<undefined>()
    f.fetchImpl.mockImplementationOnce(() => { started.resolve(undefined); return new Promise<Response>(() => {}) })
      .mockResolvedValueOnce(jsonResponse(preReleaseBody('1.3.0-rc.8')))
    const download = f.coordinator.download('1.1.0')
    await started.promise
    await f.coordinator.switchChannel('test', async () => {})
    await download
    await expect(f.coordinator.download('1.1.0', old)).rejects.toThrow('stale')
    await expect(f.coordinator.install('1.1.0', old)).rejects.toThrow('not ready')
    expect(f.launchInstaller).not.toHaveBeenCalled()
  })

  it.each(['changed', 'deleted', 'during confirmation'])('discards a cache entry %s and allows a fresh download', async (fault) => {
    const f = await fixture()
    const filename = 'HeyBuddy-1.1.0-win-x64-unsigned.exe'
    const path = join(f.downloadDir, filename)
    const download = async () => {
      f.fetchImpl.mockResolvedValueOnce(downloadResponse([[4]], 1)).mockResolvedValueOnce(checksumResponse([[4]], filename))
      expect((await f.coordinator.download('1.1.0')).phase).toBe('ready')
    }
    await f.coordinator.check()
    await download()
    if (fault === 'deleted') await rm(path)
    if (fault === 'changed') await writeFile(path, new Uint8Array([5]))
    if (fault === 'during confirmation') {
      f.beforeRestart.mockImplementationOnce(async () => {
        await expect(f.coordinator.switchChannel('test', async () => {})).rejects.toThrow('in progress')
        await writeFile(path, 'replacement')
        return true
      })
    }
    const previous = f.coordinator.revision
    const install = f.coordinator.install('1.1.0', previous)
    await expect(f.coordinator.switchChannel('test', async () => {})).rejects.toThrow('in progress')
    expect(await install).toMatchObject({ phase: 'error', failedOperation: 'download', version: '1.1.0' })
    expect(f.beforeRestart).toHaveBeenCalledTimes(fault === 'during confirmation' ? 1 : 0)
    expect(f.launchInstaller).not.toHaveBeenCalled()
    await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
    await download()
    await expect(f.coordinator.install('1.1.0', previous)).rejects.toThrow('not ready')
    expect((await f.coordinator.install('1.1.0')).phase).toBe('installing')
    expect(f.launchInstaller).toHaveBeenCalledExactlyOnceWith(path)
  })

  it('removes a verified download on a channel switch and blocks installation while saving', async () => {
    const f = await fixture()
    const filename = 'HeyBuddy-1.1.0-win-x64-unsigned.exe'
    await f.coordinator.check()
    f.fetchImpl.mockResolvedValueOnce(downloadResponse([[4]], 1)).mockResolvedValueOnce(checksumResponse([[4]], filename))
    await f.coordinator.download('1.1.0')
    const saved = Promise.withResolvers<undefined>()
    const change = f.coordinator.switchChannel('test', () => saved.promise)
    await expect(f.coordinator.install('1.1.0')).rejects.toThrow('not ready')
    saved.resolve(undefined)
    await change
    await expect(readFile(join(f.downloadDir, filename))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(f.coordinator.install('1.1.0')).rejects.toThrow('not ready')
    expect(f.launchInstaller).not.toHaveBeenCalled()
  })

  it.each([
    ['win32', 'win-x64'],
    ['win32', 'win7-x64'],
    ['win32', 'win7-ia32'],
    ['darwin', 'mac-arm64'],
    ['linux', 'kylin-x64'],
    ['linux', 'kylin-arm64'],
  ] as const)('polls /api/desktop/pre-release and offers updates on %s (%s)', async (platform, channel) => {
    const f = await fixture({ platform, channel })
    expect(await f.coordinator.check()).toEqual({ phase: 'available', version: '1.1.0' })
    expect(f.fetchImpl).toHaveBeenCalledWith('https://gateway.example.com/api/desktop/pre-release?channel=stable&version=1.0.0',
      expect.objectContaining({ method: 'GET' }))
  })

  it('stays idle without contacting the gateway when channel is explicitly undefined or mismatches host platform, and defaults omitted channel to win-x64', async () => {
    const unsupported = await fixture({ platform: 'win32', channel: undefined })
    expect(await unsupported.coordinator.check()).toEqual({ phase: 'idle' })
    expect(unsupported.fetchImpl).not.toHaveBeenCalled()

    const omitted = await fixture({ platform: 'win32', omitChannel: true })
    expect(await omitted.coordinator.check()).toEqual({ phase: 'available', version: '1.1.0' })

    const mismatched = await fixture({ platform: 'darwin', channel: 'win-x64' })
    expect(await mismatched.coordinator.check()).toEqual({ phase: 'idle' })
    expect(mismatched.fetchImpl).not.toHaveBeenCalled()

    const disposedUnsupported = await fixture({ platform: 'darwin', channel: undefined })
    const sameTickCheck = disposedUnsupported.coordinator.check()
    disposedUnsupported.coordinator.dispose()
    expect(await sameTickCheck).toMatchObject({ phase: 'error', failedOperation: 'check' })
  })

  it('stays idle without an available release or for equal/lower versions', async () => {
    const unconfigured = await fixture({
      release: () => jsonResponse({ success: true, data: { configured: false, version: '', platforms: [] } }),
    })
    expect(await unconfigured.coordinator.check()).toEqual({ phase: 'idle' })

    const equal = await fixture({ release: () => jsonResponse(preReleaseBody('v1.0.0')) })
    expect(await equal.coordinator.check()).toEqual({ phase: 'idle' })

    const older = await fixture({ release: () => jsonResponse(preReleaseBody('v0.9.0')) })
    expect(await older.coordinator.check()).toEqual({ phase: 'idle', version: '0.9.0' })
  })

  it('reports check HTTP errors, non-JSON bodies, network codes, timeouts (ETIMEDOUT), and disposal abort', async () => {
    const refused = await fixture({ release: () => new Response('server error', { status: 503 }) })
    expect(await refused.coordinator.check()).toMatchObject({ phase: 'error', failedOperation: 'check', message: expect.stringMatching(/HTTP 503/u) })

    const badJson = await fixture({ release: () => new Response('<html>busy</html>', { status: 200 }) })
    expect(await badJson.coordinator.check()).toMatchObject({ phase: 'error', failedOperation: 'check' })

    const failure = new TypeError('fetch failed')
    ;(failure as Error & { cause: Error }).cause = Object.assign(new Error('lookup failed'), { code: 'ENOTFOUND' })
    const offline = await fixture()
    offline.fetchImpl.mockRejectedValueOnce(failure)
    expect(await offline.coordinator.check()).toMatchObject({ phase: 'error', failedOperation: 'check', message: expect.stringMatching(/ENOTFOUND/u) })

    const timedOut = await fixture({ timeoutMs: 30 })
    timedOut.fetchImpl.mockImplementationOnce(() => new Promise<Response>(() => {}))
    const expired = await timedOut.coordinator.check()
    expect(expired).toMatchObject({ phase: 'error', failedOperation: 'check' })
    expect(expired.message).toMatch(/ETIMEDOUT/u)

    const disposedCheck = await fixture({ timeoutMs: 5_000 })
    let receivedSignal: AbortSignal | undefined
    disposedCheck.fetchImpl.mockImplementationOnce((_input: string, init?: RequestInit) => {
      receivedSignal = init?.signal ?? undefined
      return new Promise<Response>(() => {})
    })
    const pendingCheck = disposedCheck.coordinator.check()
    await new Promise(resolve => setTimeout(resolve, 10))
    disposedCheck.coordinator.dispose()
    expect(receivedSignal?.aborted).toBe(true)
    expect(await pendingCheck).toMatchObject({ phase: 'error', failedOperation: 'check' })
  }, 10_000)

  it('downloads installer with progress, verifies sibling .sha256, and reaches ready', async () => {
    const f = await fixture({ platform: 'darwin', channel: 'mac-arm64', payload: [[4, 5], [6, 7]] })
    await f.coordinator.check()
    const payload = [[4, 5], [6, 7]]
    const filename = 'HeyBuddy-1.1.0-mac-arm64-self-signed.dmg'
    f.fetchImpl
      .mockResolvedValueOnce(downloadResponse(payload, 4))
      .mockResolvedValueOnce(checksumResponse(payload, filename))

    expect(await f.coordinator.download('1.1.0')).toEqual({ phase: 'ready', version: '1.1.0' })
    expect(f.fetchImpl).toHaveBeenNthCalledWith(2, `${DEFAULT_COS_ROOT}/releases/1.1.0/${filename}`, expect.objectContaining({ method: 'GET' }))
    expect(f.fetchImpl).toHaveBeenNthCalledWith(3, `${DEFAULT_COS_ROOT}/releases/1.1.0/${filename}.sha256`, expect.objectContaining({ method: 'GET' }))
    const written = await readFile(join(f.downloadDir, filename))
    expect([...written]).toEqual([4, 5, 6, 7])
    expect(f.states.filter(state => state.phase === 'verifying')).toEqual([
      { phase: 'verifying', version: '1.1.0', percent: 100 },
    ])
    expect(f.states).toEqual(expect.arrayContaining([
      { phase: 'downloading', version: '1.1.0', percent: 50 },
      { phase: 'verifying', version: '1.1.0', percent: 100 },
      { phase: 'ready', version: '1.1.0' },
    ]))
    expect((await readdir(f.downloadDir)).some(name => name.endsWith('.part'))).toBe(false)
  })

  it('throttles repeated progress values, supports unknown content-length, and rejects an empty installer body', async () => {
    const filename = 'HeyBuddy-1.1.0-win-x64-unsigned.exe'
    const throttledChunks = [[1], [1], Array<number>(998).fill(9)]
    const f = await fixture({ payload: throttledChunks })
    await f.coordinator.check()
    f.fetchImpl
      .mockResolvedValueOnce(downloadResponse(throttledChunks, 1000))
      .mockResolvedValueOnce(checksumResponse(throttledChunks, filename))
    expect(await f.coordinator.download('1.1.0')).toEqual({ phase: 'ready', version: '1.1.0' })
    expect(f.states.filter(state => state.phase === 'downloading')).toEqual([
      { phase: 'downloading', version: '1.1.0', percent: 0 },
    ])
    expect(f.states.filter(state => state.phase === 'verifying')).toEqual([
      { phase: 'verifying', version: '1.1.0', percent: 100 },
    ])

    const unknown = await fixture({ payload: [[6, 6]] })
    await unknown.coordinator.check()
    unknown.fetchImpl
      .mockResolvedValueOnce(downloadResponse([[6, 6]]))
      .mockResolvedValueOnce(checksumResponse([[6, 6]], filename))
    expect(await unknown.coordinator.download('1.1.0')).toEqual({ phase: 'ready', version: '1.1.0' })
    expect(unknown.states.filter(state => state.phase === 'downloading')).toEqual([
      { phase: 'downloading', version: '1.1.0', percent: 0 },
    ])
    expect(unknown.states.filter(state => state.phase === 'verifying')).toEqual([
      { phase: 'verifying', version: '1.1.0' },
    ])

    const empty = await fixture()
    await empty.coordinator.check()
    empty.fetchImpl
      .mockResolvedValueOnce(downloadResponse([]))
      .mockResolvedValueOnce(checksumResponse([], filename))
    expect(await empty.coordinator.download('1.1.0')).toMatchObject({ phase: 'error', failedOperation: 'download' })
    expect(await readdir(empty.downloadDir)).toEqual([])
  })

  it('rejects .sha256 404, null body, digest mismatch, filename mismatch, multi-line, oversized (>4 KiB), and stalled stream timeout while removing .part', async () => {
    const filename = 'HeyBuddy-1.1.0-win-x64-unsigned.exe'
    const runFailure = async (shaResp: Response, expectedMsg: RegExp, timeoutMs = 5_000): Promise<void> => {
      const f = await fixture({ timeoutMs, payload: [[1, 2, 3]] })
      await f.coordinator.check()
      f.fetchImpl
        .mockResolvedValueOnce(downloadResponse([[1, 2, 3]], 3))
        .mockResolvedValueOnce(shaResp)
      const res = await f.coordinator.download('1.1.0')
      expect(res).toMatchObject({ phase: 'error', failedOperation: 'download' })
      expect(res.message).toMatch(expectedMsg)
      expect(await readdir(f.downloadDir)).toEqual([])
    }

    await runFailure(new Response('not found', { status: 404 }), /HTTP 404/u)
    await runFailure(new Response(null, { status: 200 }), /no body/u)
    await runFailure(new Response(`${'0'.repeat(64)}  ${filename}\n`, { status: 200 }), /checksum mismatch/u)
    await runFailure(checksumResponse([[1, 2, 3]], 'wrong.exe'), /filename mismatch/u)
    await runFailure(new Response(`${sha256Of([[1, 2, 3]])}  ${filename}\nextra\n`, { status: 200 }), /exactly one entry/u)

    // Oversized by streaming chunks (> 4096 bytes) without Content-Length.
    const bigStream = downloadResponse([Array<number>(5000).fill(0x61)])
    await runFailure(bigStream, /exceeds maximum size/u)

    // Oversized by Content-Length header.
    await runFailure(new Response('x', { status: 200, headers: { 'content-length': '8192' } }), /exceeds maximum size/u)

    // Stalled .sha256 body stream after HTTP 200 headers.
    const { body: stalledShaBody } = gatedStream([new Uint8Array([0x61])])
    await runFailure(new Response(stalledShaBody, { status: 200 }), /ETIMEDOUT/u, 40)

    // Stalled .sha256 request before headers arrive.
    const shaHeaderTimeout = await fixture({ timeoutMs: 40, payload: [[1, 2, 3]] })
    await shaHeaderTimeout.coordinator.check()
    shaHeaderTimeout.fetchImpl
      .mockResolvedValueOnce(downloadResponse([[1, 2, 3]], 3))
      .mockImplementationOnce(() => new Promise<Response>(() => {}))
    const headerTimedOut = await shaHeaderTimeout.coordinator.download('1.1.0')
    expect(headerTimedOut).toMatchObject({ phase: 'error', failedOperation: 'download', message: expect.stringMatching(/ETIMEDOUT/u) })
    expect(await readdir(shaHeaderTimeout.downloadDir)).toEqual([])

    // Coordinator disposal mid-.sha256 fetch cascades through the linked parent signal.
    const shaDisposed = await fixture({ timeoutMs: 5_000, payload: [[1, 2, 3]] })
    await shaDisposed.coordinator.check()
    let shaSignal: AbortSignal | undefined
    shaDisposed.fetchImpl
      .mockResolvedValueOnce(downloadResponse([[1, 2, 3]], 3))
      .mockImplementationOnce((_input: string, init?: RequestInit) => {
        shaSignal = init?.signal ?? undefined
        return new Promise<Response>(() => {})
      })
    const pendingShaDownload = shaDisposed.coordinator.download('1.1.0')
    await new Promise(resolve => setTimeout(resolve, 15))
    shaDisposed.coordinator.dispose()
    expect(shaSignal?.aborted).toBe(true)
    expect(await pendingShaDownload).toMatchObject({ phase: 'error', failedOperation: 'download' })
    expect(await readdir(shaDisposed.downloadDir)).toEqual([])
  }, 10_000)

  it('rejects truncated downloads, download HTTP failures, stalled installer streams, and pre-.sha256 disposal race', async () => {
    const f = await fixture()
    await f.coordinator.check()
    f.fetchImpl.mockResolvedValueOnce(downloadResponse([[4]], 2))
    const truncated = await f.coordinator.download('1.1.0')
    expect(truncated).toMatchObject({ phase: 'error', failedOperation: 'download', message: expect.stringMatching(/truncated/u) })
    expect(f.states.some(state => state.phase === 'verifying')).toBe(false)
    expect(await readdir(f.downloadDir)).toEqual([])

    const emptyBody = await fixture()
    await emptyBody.coordinator.check()
    emptyBody.fetchImpl.mockResolvedValueOnce(new Response(null, { status: 200 }))
    expect(await emptyBody.coordinator.download('1.1.0')).toMatchObject({
      phase: 'error',
      failedOperation: 'download',
      message: expect.stringMatching(/no body/u),
    })
    expect(await readdir(emptyBody.downloadDir)).toEqual([])

    const stalled = await fixture({ timeoutMs: 40 })
    await stalled.coordinator.check()
    const { body } = gatedStream([new Uint8Array([1])])
    stalled.fetchImpl.mockResolvedValueOnce(new Response(body, { status: 200, headers: { 'content-length': '2' } }))
    const timedOut = await stalled.coordinator.download('1.1.0')
    expect(timedOut).toMatchObject({ phase: 'error', failedOperation: 'download', message: expect.stringMatching(/ETIMEDOUT/u) })

    // Disposal occurs during installer stream / before .sha256 runs: never renames .part.
    const raced = await fixture()
    await raced.coordinator.check()
    const shaFetchSpy = vi.fn()
    raced.fetchImpl.mockImplementationOnce(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([9]))
          raced.coordinator.dispose()
          controller.close()
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-length': '1' } })
    })
    raced.fetchImpl.mockImplementationOnce(shaFetchSpy)
    const disposedResult = await raced.coordinator.download('1.1.0')
    expect(disposedResult).toMatchObject({ phase: 'error', failedOperation: 'download' })
    expect(shaFetchSpy).not.toHaveBeenCalled()
    expect(await readdir(raced.downloadDir)).toEqual([])
  }, 10_000)

  it('awaits async launchInstaller before quit and skips quit if disposed mid-handoff', async () => {
    const order: string[] = []
    const f = await fixture({ platform: 'darwin', channel: 'mac-arm64', payload: [[7]] })
    await f.coordinator.check()
    const filename = 'HeyBuddy-1.1.0-mac-arm64-self-signed.dmg'
    f.fetchImpl
      .mockResolvedValueOnce(downloadResponse([[7]], 1))
      .mockResolvedValueOnce(checksumResponse([[7]], filename))
    await f.coordinator.download('1.1.0')

    f.launchInstaller.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 15))
      order.push('launched')
    })
    f.quit.mockImplementationOnce(() => { order.push('quit') })
    await f.coordinator.install('1.1.0')
    expect(order).toEqual(['launched', 'quit'])

    // Disposal mid-handoff prevents quit().
    const f2 = await fixture({ platform: 'linux', channel: 'kylin-x64', payload: [[8]] })
    await f2.coordinator.check()
    const debName = 'HeyBuddy-1.1.0-kylin-x64-unsigned.deb'
    f2.fetchImpl
      .mockResolvedValueOnce(downloadResponse([[8]], 1))
      .mockResolvedValueOnce(checksumResponse([[8]], debName))
    await f2.coordinator.download('1.1.0')
    f2.launchInstaller.mockImplementationOnce(async () => {
      f2.coordinator.dispose()
    })
    await f2.coordinator.install('1.1.0')
    expect(f2.quit).not.toHaveBeenCalled()
  })

  it.each([
    ['darwin', 'mac-arm64', 'HeyBuddy-1.1.0-mac-arm64-self-signed.dmg'],
    ['linux', 'kylin-x64', 'HeyBuddy-1.1.0-kylin-x64-unsigned.deb'],
  ] as const)('default %s launcher calls shell.openPath and handles success and error strings', async (platform, channel, filename) => {
    const ok = await fixture({ platform, channel, useDefaultLauncher: true })
    await ok.coordinator.check()
    ok.fetchImpl
      .mockResolvedValueOnce(downloadResponse([[4]], 1))
      .mockResolvedValueOnce(checksumResponse([[4]], filename))
    await ok.coordinator.download('1.1.0')
    openPathMock.mockResolvedValueOnce('')
    expect(await ok.coordinator.install('1.1.0')).toMatchObject({ phase: 'installing', version: '1.1.0' })
    expect(openPathMock).toHaveBeenCalledWith(join(ok.downloadDir, filename))
    expect(ok.quit).toHaveBeenCalledOnce()

    const fail = await fixture({ platform, channel, useDefaultLauncher: true })
    await fail.coordinator.check()
    fail.fetchImpl
      .mockResolvedValueOnce(downloadResponse([[4]], 1))
      .mockResolvedValueOnce(checksumResponse([[4]], filename))
    await fail.coordinator.download('1.1.0')
    openPathMock.mockResolvedValueOnce('No handler for package')
    expect(await fail.coordinator.install('1.1.0')).toMatchObject({
      phase: 'error',
      failedOperation: 'install',
      message: expect.stringMatching(/No handler for package/u),
    })
    expect(fail.quit).not.toHaveBeenCalled()
  })

  it('keeps manual check failure visibility, operation joining, staleness guards, and post-dispose rejection intact', async () => {
    const manualVis = await fixture({ release: () => new Response('server error', { status: 500 }) })
    expect(await manualVis.coordinator.check()).toMatchObject({ phase: 'error', failedOperation: 'check' })
    const afterAutomatic = manualVis.states.length
    expect(await manualVis.coordinator.check(true)).toMatchObject({ phase: 'error', failedOperation: 'check' })
    expect(manualVis.states.length).toBe(afterAutomatic + 2)

    const guards = await fixture({ payload: [[9]] })
    await expect(guards.coordinator.download('1.1.0')).rejects.toThrow(/no checked update/u)
    await expect(guards.coordinator.install('1.1.0')).rejects.toThrow(/not ready/u)
    await guards.coordinator.check()
    await expect(guards.coordinator.download('9.9.9')).rejects.toThrow(/stale/u)
    await expect(guards.coordinator.install('1.1.0')).rejects.toThrow(/not ready/u)

    const filename = 'HeyBuddy-1.1.0-win-x64-unsigned.exe'
    const { body, release } = gatedStream([])
    guards.fetchImpl
      .mockResolvedValueOnce(new Response(body, { status: 200 }))
      .mockResolvedValueOnce(checksumResponse([[9]], filename))
    const download = guards.coordinator.download('1.1.0')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(await guards.coordinator.check()).toMatchObject({ phase: 'downloading' })
    await expect(guards.coordinator.install('1.1.0')).rejects.toThrow(/not ready/u)
    release(new Uint8Array([9]))
    await download
    await expect(guards.coordinator.install('2.2.0')).rejects.toThrow(/not ready/u)

    const confirmation = Promise.withResolvers<boolean>()
    guards.beforeRestart.mockReturnValueOnce(confirmation.promise)
    const install = guards.coordinator.install('1.1.0')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(await guards.coordinator.check()).toMatchObject({ phase: 'installing' })
    confirmation.resolve(false)
    await install

    const polls = guards.fetchImpl.mock.calls.length
    expect(await guards.coordinator.check()).toMatchObject({ phase: 'ready' })
    expect(guards.fetchImpl.mock.calls.length).toBe(polls)

    const lateDispose = await fixture()
    await lateDispose.coordinator.check()
    const { body: abortBody, release: abortRelease } = gatedStream([new Uint8Array([1])])
    lateDispose.fetchImpl.mockResolvedValueOnce(new Response(abortBody, { status: 200, headers: { 'content-length': '2' } }))
    const abortedDownload = lateDispose.coordinator.download('1.1.0')
    await new Promise(resolve => setTimeout(resolve, 15))
    lateDispose.coordinator.dispose()
    expect(await abortedDownload).toMatchObject({ phase: 'error', failedOperation: 'download' })
    await expect(lateDispose.coordinator.check()).rejects.toThrow(/disposed/u)
    abortRelease(new Uint8Array([1]))
    await new Promise(resolve => setTimeout(resolve, 10))
  }, 10_000)

  it('keeps preparation failures, declined confirmation, and download failure retention semantics intact', async () => {
    const f = await fixture()
    await f.coordinator.check()
    f.fetchImpl.mockResolvedValueOnce(new Response('gone', { status: 404 }))
    expect(await f.coordinator.download('1.1.0')).toMatchObject({ phase: 'error', failedOperation: 'download' })
    const calls = f.fetchImpl.mock.calls.length
    expect(await f.coordinator.check()).toMatchObject({ phase: 'error', failedOperation: 'download' })
    expect(f.fetchImpl.mock.calls.length).toBe(calls)
    expect(await f.coordinator.check(true)).toMatchObject({ phase: 'available', version: '1.1.0' })

    const filename = 'HeyBuddy-1.1.0-win-x64-unsigned.exe'
    f.fetchImpl
      .mockResolvedValueOnce(downloadResponse([[4]], 1))
      .mockResolvedValueOnce(checksumResponse([[4]], filename))
    await f.coordinator.download('1.1.0')

    f.beforeRestart.mockResolvedValueOnce(false)
    expect(await f.coordinator.install('1.1.0')).toEqual({ phase: 'ready', version: '1.1.0' })
    expect(f.launchInstaller).not.toHaveBeenCalled()

    f.beforeRestart.mockRejectedValueOnce(new DesktopUpdatePreparationError(
      'stop-failed', 'stop failed copy', 'shutdown acknowledged false'))
    expect(await f.coordinator.install('1.1.0')).toEqual({
      phase: 'error',
      version: '1.1.0',
      failedOperation: 'install',
      message: 'stop failed copy',
      preparationFailure: 'stop-failed',
      technicalDetails: 'shutdown acknowledged false',
    })
  })

  it('propagates releaseNotes across available, downloading, verifying, ready, and installing states and clears on idle', async () => {
    const notesPayload = {
      schema_version: 1,
      generated_at: '2026-12-24T08:00:00Z',
      releases: [{
        version: '1.1.0',
        date: '2026-12-24',
        highlights: ['Smoother update experience'],
        highlights_source: 'copilot',
        changes: ['Display release highlights before download'],
      }],
    }
    const body = preReleaseBody('v1.1.0', {}, [[1, 2], [3, 4]])
    ;(body.data as Record<string, unknown>).release_notes = notesPayload
    const f = await fixture({ release: () => jsonResponse(body) })
    const checked = await f.coordinator.check()
    expect(checked.phase).toBe('available')
    expect(checked.releaseNotes?.releases[0]?.highlights).toEqual(['Smoother update experience'])

    const platforms = (body.data as { platforms: { id: string; files: { filename: string }[] }[] }).platforms
    const filename = platforms.find(p => p.id === 'win-x64')!.files[0]!.filename
    const payload = [[1, 2], [3, 4]]
    f.fetchImpl
      .mockResolvedValueOnce(downloadResponse(payload, 4))
      .mockResolvedValueOnce(checksumResponse(payload, filename))
    const ready = await f.coordinator.download('1.1.0')
    expect(ready.phase).toBe('ready')
    expect(ready.releaseNotes?.releases[0]?.version).toBe('1.1.0')
    expect(f.states.filter(s => s.phase === 'downloading' || s.phase === 'verifying').every(
      s => s.releaseNotes?.releases[0]?.version === '1.1.0',
    )).toBe(true)

    f.beforeRestart.mockResolvedValueOnce(false)
    const declined = await f.coordinator.install('1.1.0')
    expect(declined.phase).toBe('ready')
    expect(declined.releaseNotes?.releases[0]?.version).toBe('1.1.0')
    expect(f.states.find(s => s.phase === 'installing')?.releaseNotes?.releases[0]?.version).toBe('1.1.0')

    const idleFixture = await fixture({ release: () => jsonResponse(preReleaseBody('v1.0.0')) })
    expect(await idleFixture.coordinator.check()).toEqual({ phase: 'idle' })
  })

  it('preserves revision for identical same-version polls and invalidates stale confirmations when URL or releaseNotes change', async () => {
    const makeBody = (signed: boolean, highlight: string): Record<string, unknown> => {
      const body = preReleaseBody('v1.1.0', {}, [[1, 2]])
      const data = body.data as {
        platforms: { id: string; files: { format: string; filename: string; url: string; available: boolean }[] }[]
        release_notes?: unknown
      }
      if (signed) {
        const win = data.platforms.find(p => p.id === 'win-x64')!.files[0]!
        win.filename = win.filename.replace('-unsigned.exe', '.exe')
        win.url = win.url.replace('-unsigned.exe', '.exe')
      }
      data.release_notes = {
        schema_version: 1,
        generated_at: '2026-12-24T08:00:00Z',
        releases: [{
          version: '1.1.0',
          date: '2026-12-24',
          highlights: [highlight],
          highlights_source: 'copilot',
          changes: [highlight],
        }],
      }
      return body
    }

    let currentResponse = makeBody(false, 'Initial highlight')
    const f = await fixture({ release: () => jsonResponse(currentResponse) })

    // First discovery establishes candidate and initial revision.
    await f.coordinator.check()
    const rev0 = f.coordinator.revision

    // Identical poll keeps revision unchanged so open confirmation stays valid.
    await f.coordinator.check()
    expect(f.coordinator.revision).toBe(rev0)

    // Same version with changed releaseNotes advances revision and rejects stale confirmation.
    currentResponse = makeBody(false, 'Updated highlight')
    await f.coordinator.check()
    const rev1 = f.coordinator.revision
    expect(rev1).toBe(rev0 + 1)
    await expect(f.coordinator.download('1.1.0', rev0)).rejects.toThrow(/stale/u)

    // Same version with changed downloadUrl (unsigned -> signed) advances revision and rejects stale confirmation.
    currentResponse = makeBody(true, 'Updated highlight')
    await f.coordinator.check()
    const rev2 = f.coordinator.revision
    expect(rev2).toBe(rev1 + 1)
    await expect(f.coordinator.download('1.1.0', rev1)).rejects.toThrow(/stale/u)

    // Confirming with the latest revision succeeds.
    const platforms = (currentResponse.data as { platforms: { id: string; files: { filename: string }[] }[] }).platforms
    const signedFilename = platforms.find(p => p.id === 'win-x64')!.files[0]!.filename
    const payload = [[1, 2]]
    f.fetchImpl
      .mockResolvedValueOnce(downloadResponse(payload, 2))
      .mockResolvedValueOnce(checksumResponse(payload, signedFilename))
    const ready = await f.coordinator.download('1.1.0', rev2)
    expect(ready.phase).toBe('ready')
    await expect(f.coordinator.install('1.1.0', rev1)).rejects.toThrow(/not ready/u)
  })
})
