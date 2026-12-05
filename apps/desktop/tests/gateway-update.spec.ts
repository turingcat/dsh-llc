import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DesktopUpdateState } from '../src/ipc.ts'
import { DesktopUpdatePreparationError } from '../src/update-error.ts'

vi.mock('electron', () => ({ app: { getVersion: () => '1.0.0' } }))

const {
  GatewayUpdateCoordinator, gatewayInstallerFilename, parseGatewayDesktopRelease, resolveGatewayUpdateOrigin,
} = await import('../src/gateway-update.ts')

const PUBLISHED_RELEASE = {
  desktop_download_url_windows: 'https://downloads.example.com/HeyBuddy-1.1.0-win-x64.exe',
}

function statusResponse(data: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { 'content-type': 'application/json' } })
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
  fetchImpl: ReturnType<typeof vi.fn>
  beforeRestart: ReturnType<typeof vi.fn>
  launchInstaller: ReturnType<typeof vi.fn>
  quit: ReturnType<typeof vi.fn>
  downloadDir: string
}

const coordinators: InstanceType<typeof GatewayUpdateCoordinator>[] = []
const directories: string[] = []
afterEach(() => {
  for (const item of coordinators.splice(0)) item.dispose()
  for (const dir of directories.splice(0)) void rm(dir, { recursive: true, force: true })
})

async function fixture(options: {
  status?: () => Response
  platform?: string
  timeoutMs?: number
} = {}): Promise<Fixture> {
  const downloadDir = await mkdtemp(join(tmpdir(), 'gateway-update-'))
  directories.push(downloadDir)
  const fetchImpl = vi.fn(async () => options.status?.() ?? statusResponse(PUBLISHED_RELEASE))
  const beforeRestart = vi.fn<() => Promise<boolean>>(async () => true)
  const launchInstaller = vi.fn()
  const quit = vi.fn()
  const states: DesktopUpdateState[] = []
  const coordinator = new GatewayUpdateCoordinator(
    (state) => { states.push(state); return state },
    beforeRestart,
    {
      origin: 'https://gateway.example.com',
      downloadDir,
      platform: options.platform ?? 'win32',
      timeoutMs: options.timeoutMs ?? 5_000,
      currentVersion: () => '1.0.0',
      fetchImpl,
      launchInstaller,
      quit,
    },
  )
  coordinators.push(coordinator)
  return { coordinator, states, fetchImpl, beforeRestart, launchInstaller, quit, downloadDir }
}

describe('gateway update origin resolution', () => {
  it('returns no channel for an absent setting', () => {
    expect(resolveGatewayUpdateOrigin(undefined)).toBeUndefined()
  })

  it('accepts one bare HTTPS origin', () => {
    expect(resolveGatewayUpdateOrigin('https://gateway.example.com')).toBe('https://gateway.example.com')
  })

  it('accepts HTTP only on loopback hosts', () => {
    expect(resolveGatewayUpdateOrigin('http://127.0.0.1:3000')).toBe('http://127.0.0.1:3000')
  })

  it('rejects HTTP away from loopback', () => {
    expect(() => resolveGatewayUpdateOrigin('http://gateway.example.com')).toThrow(/HTTPS origin/u)
  })

  it('rejects origins carrying credentials or paths', () => {
    expect(() => resolveGatewayUpdateOrigin('https://user:pass@gateway.example.com')).toThrow(/HTTPS origin/u)
    expect(() => resolveGatewayUpdateOrigin('https://gateway.example.com/status')).toThrow(/HTTPS origin/u)
    expect(() => resolveGatewayUpdateOrigin('https://gateway.example.com/?q=1')).toThrow(/HTTPS origin/u)
  })
})

describe('gateway desktop release parsing', () => {
  it('reads the release version from the installer filename', () => {
    expect(parseGatewayDesktopRelease({
      success: true,
      data: { desktop_download_url_windows: 'https://downloads.example.com/HeyBuddy-1.2.0-win-x64.exe' },
    })).toEqual({ version: '1.2.0', windowsUrl: 'https://downloads.example.com/HeyBuddy-1.2.0-win-x64.exe' })
  })

  it('keeps a prerelease version intact', () => {
    expect(parseGatewayDesktopRelease({
      success: true,
      data: { desktop_download_url_windows: 'https://downloads.example.com/HeyBuddy-0.1.7-alpha.1-win-x64.exe' },
    })?.version).toBe('0.1.7-alpha.1')
  })

  it('matches the artifact naming case-insensitively', () => {
    expect(parseGatewayDesktopRelease({
      success: true,
      data: { desktop_download_url_windows: 'https://downloads.example.com/heybuddy-1.2.0-WIN-X64.EXE' },
    })?.version).toBe('1.2.0')
  })

  it('treats an absent or empty download URL as no published release', () => {
    expect(parseGatewayDesktopRelease({ success: true, data: {} })).toBeUndefined()
    expect(parseGatewayDesktopRelease({ success: true, data: { desktop_download_url_windows: '' } })).toBeUndefined()
  })

  it('reads win7-x64 and win7-ia32 channels with channel-specific artifact names', () => {
    expect(parseGatewayDesktopRelease({
      success: true,
      data: { desktop_download_url_win7_x64: 'https://downloads.example.com/HeyBuddy-1.0.36-win7-x64.exe' },
    }, 'win7-x64')).toEqual({
      version: '1.0.36',
      windowsUrl: 'https://downloads.example.com/HeyBuddy-1.0.36-win7-x64.exe',
    })
    expect(parseGatewayDesktopRelease({
      success: true,
      data: { desktop_download_url_win7_ia32: 'https://downloads.example.com/HeyBuddy-1.0.36-win7-ia32.exe' },
    }, 'win7-ia32')).toEqual({
      version: '1.0.36',
      windowsUrl: 'https://downloads.example.com/HeyBuddy-1.0.36-win7-ia32.exe',
    })
  })

  it('keeps Win7 channels idle when their fields are absent or empty and rejects cross-channel names', () => {
    expect(parseGatewayDesktopRelease({ success: true, data: {} }, 'win7-x64')).toBeUndefined()
    expect(parseGatewayDesktopRelease({
      success: true,
      data: {
        desktop_download_url_win7_x64: '',
        desktop_download_url_windows: 'https://downloads.example.com/HeyBuddy-1.2.0-win-x64.exe',
      },
    }, 'win7-x64')).toBeUndefined()
    expect(() => parseGatewayDesktopRelease({
      data: { desktop_download_url_win7_x64: 'https://downloads.example.com/HeyBuddy-1.2.0-win-x64.exe' },
    }, 'win7-x64')).toThrow(/carries no version/u)
    expect(() => parseGatewayDesktopRelease({
      data: { desktop_download_url_win7_ia32: 'https://downloads.example.com/HeyBuddy-1.2.0-win7-x64.exe' },
    }, 'win7-ia32')).toThrow(/carries no version/u)
    expect(() => parseGatewayDesktopRelease({
      data: { desktop_download_url_windows: 'https://downloads.example.com/HeyBuddy-1.0.36-win7-x64.exe' },
    })).toThrow(/carries no version/u)
  })

  it('derives the fallback installer filename per channel', () => {
    expect(gatewayInstallerFilename('https://downloads.example.com/', '1.0.36', 'win7-x64'))
      .toBe('HeyBuddy-1.0.36-win7-x64.exe')
    expect(gatewayInstallerFilename('https://downloads.example.com/', '1.0.36', 'win7-ia32'))
      .toBe('HeyBuddy-1.0.36-win7-ia32.exe')
    expect(gatewayInstallerFilename('https://downloads.example.com/', '1.2.0'))
      .toBe('HeyBuddy-1.2.0-win-x64.exe')
  })

  it('rejects an installer filename that carries no version', () => {
    expect(() => parseGatewayDesktopRelease({
      data: { desktop_download_url_windows: 'https://downloads.example.com/HeyBuddy-windows-x64-setup.exe' },
    })).toThrow(/carries no version/u)
    expect(() => parseGatewayDesktopRelease({
      data: { desktop_download_url_windows: 'https://downloads.example.com/HeyBuddy-win-x64.exe' },
    })).toThrow(/carries no version/u)
    expect(() => parseGatewayDesktopRelease({
      data: { desktop_download_url_windows: 'https://downloads.example.com/app.exe' },
    })).toThrow(/carries no version/u)
    // electron-builder 与安装包同名产出 .blockmap，扩展名锚点必须把它排除在安装包之外。
    expect(() => parseGatewayDesktopRelease({
      data: { desktop_download_url_windows: 'https://downloads.example.com/HeyBuddy-1.2.0-win-x64.exe.blockmap' },
    })).toThrow(/carries no version/u)
  })

  it('reads the version from a percent-encoded installer filename', () => {
    expect(parseGatewayDesktopRelease({
      success: true,
      data: { desktop_download_url_windows: 'https://downloads.example.com/HeyBuddy-1.2.0%2Dwin%2Dx64.exe' },
    })?.version).toBe('1.2.0')
  })

  it('rejects an installer filename version that is not valid SemVer', () => {
    expect(() => parseGatewayDesktopRelease({
      data: { desktop_download_url_windows: 'https://downloads.example.com/HeyBuddy-latest-win-x64.exe' },
    })).toThrow(/not valid SemVer/u)
    // 形如 1.2 的版本能匹配产物命名，但 semver 不接受。此处必须拦下，否则 doCheck
    // 会在 semver.gt 内部抛出无法归因到发布配置的异常。
    expect(() => parseGatewayDesktopRelease({
      data: { desktop_download_url_windows: 'https://downloads.example.com/HeyBuddy-1.2-win-x64.exe' },
    })).toThrow(/not valid SemVer/u)
  })

  it('ignores a leftover desktop_latest_version field', () => {
    expect(parseGatewayDesktopRelease({
      success: true,
      data: {
        desktop_latest_version: '9.9.9',
        desktop_download_url_windows: 'https://downloads.example.com/HeyBuddy-1.2.0-win-x64.exe',
      },
    })?.version).toBe('1.2.0')
  })

  it('rejects download URLs that are malformed, credentialed, or not HTTP(S)', () => {
    expect(() => parseGatewayDesktopRelease({
      data: { desktop_download_url_windows: 'not a url' },
    })).toThrow(/not a URL/u)
    expect(() => parseGatewayDesktopRelease({
      data: { desktop_download_url_windows: 'https://user:pass@downloads.example.com/app.exe' },
    })).toThrow(/HTTP\(S\) URL/u)
    expect(() => parseGatewayDesktopRelease({
      data: { desktop_download_url_windows: 'ftp://downloads.example.com/app.exe' },
    })).toThrow(/HTTP\(S\) URL/u)
  })

  it('rejects malformed status envelopes', () => {
    expect(() => parseGatewayDesktopRelease('busy')).toThrow(/not an object/u)
    expect(() => parseGatewayDesktopRelease({ success: false })).toThrow(/refused/u)
    expect(() => parseGatewayDesktopRelease({ success: true })).toThrow(/no data object/u)
  })
})

describe('gateway installer filename', () => {
  it('keeps the URL basename for ordinary artifacts', () => {
    expect(gatewayInstallerFilename('https://downloads.example.com/d/HeyBuddy-1.1.0-setup.exe', '1.1.0'))
      .toBe('HeyBuddy-1.1.0-setup.exe')
  })

  it('falls back to a versioned artifact name when the URL has no basename', () => {
    expect(gatewayInstallerFilename('https://downloads.example.com/', '1.1.0')).toBe('HeyBuddy-1.1.0-win-x64.exe')
  })

  it('replaces filename characters the platform forbids', () => {
    expect(gatewayInstallerFilename('https://downloads.example.com/a:b|c*.exe', '1.1.0')).toBe('a_b_c_.exe')
  })

  it('caps long basenames while preserving the extension', () => {
    const name = `${'x'.repeat(200)}.exe`
    expect(gatewayInstallerFilename(`https://downloads.example.com/${name}`, '1.1.0'))
      .toBe(`${'x'.repeat(116)}.exe`)
    expect(gatewayInstallerFilename(`https://downloads.example.com/${'x'.repeat(200)}`, '1.1.0'))
      .toBe('x'.repeat(120))
    expect(gatewayInstallerFilename(`https://downloads.example.com/${'x'.repeat(5)}.${'e'.repeat(130)}`, '1.1.0'))
      .toBe(`${'x'.repeat(5)}.${'e'.repeat(130)}`.slice(0, 120))
  })
})

describe('gateway update coordinator', () => {
  it('offers a published greater version and keeps it available across polls', async () => {
    const f = await fixture()
    expect(await f.coordinator.check()).toEqual({ phase: 'available', version: '1.1.0' })
    expect(f.fetchImpl).toHaveBeenCalledWith('https://gateway.example.com/api/status',
      expect.objectContaining({ method: 'GET' }))
    expect(await f.coordinator.check()).toEqual({ phase: 'available', version: '1.1.0' })
    expect(f.fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('stays idle without a published release', async () => {
    const f = await fixture({ status: () => statusResponse({}) })
    expect(await f.coordinator.check()).toEqual({ phase: 'idle' })
  })

  it('never offers an equal or lower version', async () => {
    const f = await fixture({ status: () => statusResponse({
      desktop_download_url_windows: 'https://downloads.example.com/HeyBuddy-1.0.0-win-x64.exe',
    }) })
    expect(await f.coordinator.check()).toEqual({ phase: 'idle' })
    const older = await fixture({ status: () => statusResponse({
      desktop_download_url_windows: 'https://downloads.example.com/HeyBuddy-0.9.0-win-x64.exe',
    }) })
    expect(await older.coordinator.check()).toEqual({ phase: 'idle' })
  })

  it('reports an unparseable installer filename as a check failure', async () => {
    // 无法解析版本的发布必须变成可见的检查失败，而不是静默的 idle——否则运营
    // 上传错文件名时看到的仍是"没有新版本"，与本次修复前的故障现象一致。
    const f = await fixture({ status: () => statusResponse({
      desktop_download_url_windows: 'https://downloads.example.com/HeyBuddy-setup.exe',
    }) })
    const failed = await f.coordinator.check(true)
    expect(failed).toMatchObject({ phase: 'error', failedOperation: 'check' })
    expect(failed.message).toMatch(/carries no version/u)
  })

  it('does not contact the gateway off Windows', async () => {
    const f = await fixture({ platform: 'darwin' })
    expect(await f.coordinator.check()).toEqual({ phase: 'idle' })
    expect(f.fetchImpl).not.toHaveBeenCalled()
  })

  it('reports a refused status request as a check failure with its HTTP code', async () => {
    const f = await fixture({ status: () => new Response('server error', { status: 503 }) })
    const refused = await f.coordinator.check()
    expect(refused).toMatchObject({ phase: 'error', failedOperation: 'check' })
    expect(refused.message).toMatch(/HTTP 503/u)
  })

  it('surfaces status bodies that are not JSON as check failures', async () => {
    const f = await fixture({ status: () => new Response('<html>busy</html>', { status: 200 }) })
    expect(await f.coordinator.check()).toMatchObject({ phase: 'error', failedOperation: 'check' })
  })

  it('classifies network failures by their transport cause code', async () => {
    const failure = new TypeError('fetch failed')
    ;(failure as Error & { cause: Error }).cause = Object.assign(new Error('lookup failed'), { code: 'ENOTFOUND' })
    const f = await fixture()
    f.fetchImpl.mockRejectedValueOnce(failure)
    const offline = await f.coordinator.check()
    expect(offline).toMatchObject({ phase: 'error', failedOperation: 'check' })
    expect(offline.message).toMatch(/ENOTFOUND/u)
  })

  it('marks request timeouts with a stable timeout code', async () => {
    const timeout = new Error('The operation was aborted due to timeout')
    timeout.name = 'TimeoutError'
    const f = await fixture()
    f.fetchImpl.mockRejectedValueOnce(timeout)
    const expired = await f.coordinator.check()
    expect(expired).toMatchObject({ phase: 'error', failedOperation: 'check' })
    expect(expired.message).toMatch(/ETIMEDOUT/u)
  })

  it('keeps one manual check failure visible while automatic checks stay silent', async () => {
    const f = await fixture({ status: () => new Response('server error', { status: 500 }) })
    expect(await f.coordinator.check()).toMatchObject({ phase: 'error', failedOperation: 'check' })
    const publishedForAutomatic = f.states.length
    expect(await f.coordinator.check(true)).toMatchObject({ phase: 'error', failedOperation: 'check' })
    expect(f.states.length).toBe(publishedForAutomatic + 2)
  })

  it('does not clear a download failure on an automatic check', async () => {
    const f = await fixture()
    await f.coordinator.check()
    f.fetchImpl.mockResolvedValueOnce(new Response('gone', { status: 404 }))
    expect(await f.coordinator.download('1.1.0')).toMatchObject({ phase: 'error', failedOperation: 'download' })
    const calls = f.fetchImpl.mock.calls.length
    expect(await f.coordinator.check()).toMatchObject({ phase: 'error', failedOperation: 'download' })
    expect(f.fetchImpl.mock.calls.length).toBe(calls)
    expect(await f.coordinator.check(true)).toMatchObject({ phase: 'available', version: '1.1.0' })
  })

  it('rejects downloads before any check and stale confirmations', async () => {
    const f = await fixture()
    await expect(f.coordinator.download('1.1.0')).rejects.toThrow(/no checked update/u)
    await f.coordinator.check()
    await expect(f.coordinator.download('9.9.9')).rejects.toThrow(/stale/u)
  })

  it('downloads the linked installer with progress and verifies it before readiness', async () => {
    const f = await fixture()
    await f.coordinator.check()
    f.fetchImpl.mockResolvedValueOnce(downloadResponse([[4], [4]], 2))
    expect(await f.coordinator.download('1.1.0')).toEqual({ phase: 'ready', version: '1.1.0' })
    const written = await readFile(join(f.downloadDir, 'HeyBuddy-1.1.0-win-x64.exe'))
    expect([...written]).toEqual([4, 4])
    expect(f.states).toEqual(expect.arrayContaining([
      { phase: 'downloading', version: '1.1.0', percent: 50 },
      { phase: 'verifying', version: '1.1.0', percent: 100 },
      { phase: 'ready', version: '1.1.0' },
    ]))
    expect((await readdir(f.downloadDir)).some(name => name.endsWith('.part'))).toBe(false)
  })

  it('throttles repeated progress values and completes without a declared length', async () => {
    const f = await fixture()
    await f.coordinator.check()
    f.fetchImpl.mockResolvedValueOnce(downloadResponse([[1], [1], Array<number>(998).fill(9)], 1000))
    expect(await f.coordinator.download('1.1.0')).toEqual({ phase: 'ready', version: '1.1.0' })
    expect(f.states.filter(state => state.phase === 'downloading')).toEqual([
      { phase: 'downloading', version: '1.1.0', percent: 0 },
    ])
    expect(f.states).toContainEqual({ phase: 'verifying', version: '1.1.0', percent: 100 })

    const unknown = await fixture()
    await unknown.coordinator.check()
    unknown.fetchImpl.mockResolvedValueOnce(downloadResponse([[6, 6]]))
    expect(await unknown.coordinator.download('1.1.0')).toEqual({ phase: 'ready', version: '1.1.0' })
    expect(unknown.states.filter(state => state.phase === 'downloading')).toEqual([
      { phase: 'downloading', version: '1.1.0', percent: 0 },
    ])
  })

  it('rejects truncated downloads and removes the partial file', async () => {
    const f = await fixture()
    await f.coordinator.check()
    f.fetchImpl.mockResolvedValueOnce(downloadResponse([[4]], 2))
    const truncated = await f.coordinator.download('1.1.0')
    expect(truncated).toMatchObject({ phase: 'error', failedOperation: 'download' })
    expect(truncated.message).toMatch(/truncated/u)
    expect(await readdir(f.downloadDir)).toEqual([])
  })

  it('reports download HTTP failures and absent bodies', async () => {
    const f = await fixture()
    await f.coordinator.check()
    f.fetchImpl.mockResolvedValueOnce(new Response(null, { status: 404 }))
    const missing = await f.coordinator.download('1.1.0')
    expect(missing).toMatchObject({ phase: 'error', failedOperation: 'download' })
    expect(missing.message).toMatch(/HTTP 404/u)
    await f.coordinator.check(true)
    f.fetchImpl.mockResolvedValueOnce(new Response())
    const empty = await f.coordinator.download('1.1.0')
    expect(empty).toMatchObject({ phase: 'error', failedOperation: 'download' })
    expect(empty.message).toMatch(/no body/u)
  })

  it('aborts a stalled download through its idle deadline', async () => {
    const f = await fixture({ timeoutMs: 40 })
    await f.coordinator.check()
    const { body } = gatedStream([new Uint8Array([1])])
    f.fetchImpl.mockResolvedValueOnce(new Response(body, { status: 200, headers: { 'content-length': '2' } }))
    const settled = await f.coordinator.download('1.1.0')
    expect(settled).toMatchObject({ phase: 'error', failedOperation: 'download' })
    expect(settled.message).toMatch(/ETIMEDOUT/u)
  }, 10_000)

  it('keeps polls from racing an in-flight download, installation, or finished download', async () => {
    const f = await fixture()
    await f.coordinator.check()
    const { body, release } = gatedStream([])
    f.fetchImpl.mockResolvedValueOnce(new Response(body, { status: 200 }))
    const download = f.coordinator.download('1.1.0')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(await f.coordinator.check()).toMatchObject({ phase: 'downloading' })
    release(new Uint8Array([9]))
    await download

    const confirmation = Promise.withResolvers<boolean>()
    f.beforeRestart.mockReturnValueOnce(confirmation.promise)
    const install = f.coordinator.install('1.1.0')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(await f.coordinator.check()).toMatchObject({ phase: 'installing' })
    confirmation.resolve(false)
    await install

    const polls = f.fetchImpl.mock.calls.length
    expect(await f.coordinator.check()).toMatchObject({ phase: 'ready' })
    expect(f.fetchImpl.mock.calls.length).toBe(polls)
  }, 10_000)

  it('launches the downloaded installer and quits after a confirmed restart', async () => {
    const f = await fixture()
    await f.coordinator.check()
    f.fetchImpl.mockResolvedValueOnce(downloadResponse([[4]], 1))
    await f.coordinator.download('1.1.0')
    expect(f.coordinator.state).toMatchObject({ phase: 'ready', version: '1.1.0' })
    const polls = f.fetchImpl.mock.calls.length
    expect(await f.coordinator.download('1.1.0')).toMatchObject({ phase: 'ready', version: '1.1.0' })
    expect(f.fetchImpl.mock.calls.length).toBe(polls)
    expect(await f.coordinator.install('1.1.0')).toMatchObject({ phase: 'installing', version: '1.1.0' })
    expect(f.launchInstaller).toHaveBeenCalledWith(join(f.downloadDir, 'HeyBuddy-1.1.0-win-x64.exe'))
    expect(f.quit).toHaveBeenCalledOnce()
  })

  it('completes an empty installer body and reports no progress', async () => {
    const f = await fixture()
    await f.coordinator.check()
    f.fetchImpl.mockResolvedValueOnce(downloadResponse([]))
    expect(await f.coordinator.download('1.1.0')).toEqual({ phase: 'ready', version: '1.1.0' })
    expect((await readFile(join(f.downloadDir, 'HeyBuddy-1.1.0-win-x64.exe'))).length).toBe(0)
  })

  it('rejects installations racing a download or naming another version', async () => {
    const f = await fixture()
    await f.coordinator.check()
    const { body, release } = gatedStream([])
    f.fetchImpl.mockResolvedValueOnce(new Response(body, { status: 200 }))
    const download = f.coordinator.download('1.1.0')
    await expect(f.coordinator.install('1.1.0')).rejects.toThrow(/not ready/u)
    release(new Uint8Array([9]))
    await download
    await expect(f.coordinator.install('2.2.0')).rejects.toThrow(/not ready/u)
  }, 10_000)

  it('returns to readiness when the installation confirmation is declined', async () => {
    const f = await fixture()
    await f.coordinator.check()
    f.fetchImpl.mockResolvedValueOnce(downloadResponse([[4]], 1))
    await f.coordinator.download('1.1.0')
    f.beforeRestart.mockResolvedValueOnce(false)
    expect(await f.coordinator.install('1.1.0')).toEqual({ phase: 'ready', version: '1.1.0' })
    expect(f.launchInstaller).not.toHaveBeenCalled()
  })

  it('rejects installations without a prepared target', async () => {
    const f = await fixture()
    await expect(f.coordinator.install('1.1.0')).rejects.toThrow(/not ready/u)
    await f.coordinator.check()
    await expect(f.coordinator.install('1.1.0')).rejects.toThrow(/not ready/u)
  })

  it('carries preparation failures and non-Error rejections into install errors', async () => {
    const f = await fixture()
    await f.coordinator.check()
    f.fetchImpl.mockResolvedValueOnce(downloadResponse([[4]], 1))
    await f.coordinator.download('1.1.0')
    f.beforeRestart.mockRejectedValueOnce(new DesktopUpdatePreparationError(
      'stop-failed', 'stop failed copy', 'shutdown acknowledged false'))
    expect(await f.coordinator.install('1.1.0')).toEqual({ phase: 'error', version: '1.1.0', failedOperation: 'install',
      message: 'stop failed copy', preparationFailure: 'stop-failed', technicalDetails: 'shutdown acknowledged false' })
    f.beforeRestart.mockRejectedValueOnce(new DesktopUpdatePreparationError('tasks-changed', 'tasks changed copy'))
    expect(await f.coordinator.install('1.1.0')).toEqual({ phase: 'error', version: '1.1.0', failedOperation: 'install',
      message: 'tasks changed copy', preparationFailure: 'tasks-changed' })
    f.beforeRestart.mockRejectedValueOnce('plain refusal')
    expect(await f.coordinator.install('1.1.0')).toMatchObject({ phase: 'error', failedOperation: 'install',
      message: 'plain refusal' })
  })

  it('reports installer launch failures as install errors', async () => {
    const f = await fixture()
    await f.coordinator.check()
    f.fetchImpl.mockResolvedValueOnce(downloadResponse([[4]], 1))
    await f.coordinator.download('1.1.0')
    f.launchInstaller.mockImplementationOnce(() => { throw new Error('spawn ENOENT') })
    expect(await f.coordinator.install('1.1.0')).toMatchObject({ phase: 'error', failedOperation: 'install',
      message: 'spawn ENOENT' })
    expect(f.quit).not.toHaveBeenCalled()
  })

  it('stops polling and aborts downloads after disposal', async () => {
    const f = await fixture()
    await f.coordinator.check()
    const { body, release } = gatedStream([new Uint8Array([1])])
    f.fetchImpl.mockResolvedValueOnce(new Response(body, { status: 200, headers: { 'content-length': '2' } }))
    const download = f.coordinator.download('1.1.0')
    await new Promise(resolve => setTimeout(resolve, 20))
    f.coordinator.dispose()
    expect(await download).toMatchObject({ phase: 'error', failedOperation: 'download' })
    await expect(f.coordinator.check()).rejects.toThrow(/disposed/u)
    // The aborted stream can still deliver late chunks; their write failure stays unobserved.
    release(new Uint8Array([1]))
    await new Promise(resolve => setTimeout(resolve, 10))
  })

  it('falls back to process-owned defaults when only the deployment inputs are given', async () => {
    const downloadDir = await mkdtemp(join(tmpdir(), 'gateway-update-defaults-'))
    directories.push(downloadDir)
    const states: DesktopUpdateState[] = []
    const coordinator = new GatewayUpdateCoordinator(
      (state) => { states.push(state); return state },
      async () => true,
      { origin: 'https://gateway.example.com', downloadDir, fetchImpl: async () => statusResponse(PUBLISHED_RELEASE) },
    )
    coordinators.push(coordinator)
    // The default version source reads the Electron application version; only
    // Windows consumes the published Windows installer link.
    expect(await coordinator.check()).toEqual(process.platform === 'win32'
      ? { phase: 'available', version: '1.1.0' }
      : { phase: 'idle' })
    coordinator.dispose()
  })
})
