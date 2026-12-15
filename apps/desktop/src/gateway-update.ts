/**
 * 网关源桌面更新：new-api 站点通过 `GET /api/status` 发布 Windows 安装包
 * 下载链接（`desktop_download_url_windows`），版本号由安装包文件名承载——
 * 文件名须遵循构建器的 `HeyBuddy-${version}-${os}-${arch}.${ext}` 产物命名。
 * 协调器按常规更新调度轮询该接口，仅在文件名中的版本高于当前运行时才提供
 * 该发布：仅链接变化绝不降级，也不向已安装该版本的用户重复推送。安装包以
 * 节流进度下载到应用数据目录，随后交由分离进程中的 Windows 安装器完成安装。
 * 它实现与 `DesktopUpdateCoordinator` 相同的接口，因此 `main.ts` 中的调度、
 * 确认弹窗、状态呈现与日志无需改动即可复用。
 * @author logic
 * @date 2026-09-28
 * @module desktop/gateway-update
 */

import { spawn } from 'node:child_process'
import { mkdir, open, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { app } from 'electron'
import { gt, valid } from 'semver'
import type { DesktopUpdateState } from './ipc.ts'
import { DesktopUpdatePreparationError } from './update-error.ts'

/** Minimal fetch type accepting the global fetch and test doubles alike. */
export type GatewayUpdateFetch = (input: string, init?: RequestInit) => Promise<Response>

/** Coordinator surface consumed by `main.ts`, satisfied by every update source. */
export interface DesktopUpdateOperations {
  readonly state: DesktopUpdateState
  check(manual?: boolean): Promise<DesktopUpdateState>
  download(version: string): Promise<DesktopUpdateState>
  install(version: string): Promise<DesktopUpdateState>
  dispose(): void
}

/** Default deadline for one status request and for download inactivity. */
export const GATEWAY_UPDATE_TIMEOUT_MS = 15_000

/** Filename characters every platform forbids or mishandles, replaced with `_`. */
const UNSAFE_FILENAME_RE = /[\u0000-\u001f<>:"/\\|?*]/g

/** Longest installer basename kept, preserving the extension. */
const MAX_FILENAME_LENGTH = 120

/** Gateway Windows update channels mapped to `/api/status` fields and exe artifact names. */
export type GatewayUpdateChannel = 'win-x64' | 'win7-x64' | 'win7-ia32'

const CHANNEL_STATUS_FIELD: Record<GatewayUpdateChannel, string> = {
  'win-x64': 'desktop_download_url_windows',
  'win7-x64': 'desktop_download_url_win7_x64',
  'win7-ia32': 'desktop_download_url_win7_ia32',
}

/**
 * 构建器产物命名 `HeyBuddy-${version}-${channel}.exe`。版本段本身可能
 * 含 prerelease 连字符（如 `0.1.7-alpha.1`），因此按通道锚定结尾平台段，
 * 避免跨通道误识别。
 * @author logic
 * @date 2026-09-28
 */
const CHANNEL_ARTIFACT_FILENAME_RE: Record<GatewayUpdateChannel, RegExp> = {
  'win-x64': /^HeyBuddy-(?<version>.+)-win-x64\.exe$/iu,
  'win7-x64': /^HeyBuddy-(?<version>.+)-win7-x64\.exe$/iu,
  'win7-ia32': /^HeyBuddy-(?<version>.+)-win7-ia32\.exe$/iu,
}

/**
 * Normalize the configured gateway update origin: HTTPS anywhere, HTTP only
 * on loopback (development gateways). Mirrors the account provider's origin
 * rule, because both address the same new-api site.
 * @param value - configured origin, from the packaged manifest or the
 *   `DSH_DESKTOP_GATEWAY_UPDATE_ORIGIN` environment variable in development.
 * @returns the bare origin, or `undefined` when no gateway channel is set.
 * @throws Error for credentials, paths, or non-HTTPS non-loopback origins.
 */
export function resolveGatewayUpdateOrigin(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const url = new URL(value)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash
    || !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback))) {
    throw new Error('desktop update: gateway origin must be an HTTPS origin, or HTTP on loopback')
  }
  return url.origin
}

/** One published Desktop release read from the gateway status endpoint. */
export interface GatewayDesktopRelease {
  readonly version: string
  readonly windowsUrl: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * 在链路边界解析 `GET /api/status` 响应体：所选通道字段缺失或为空表示
 * 站点未向该通道发布任何更新；已发布的链接必须是不含凭据的 HTTP(S) 地址，
 * 且其文件名遵循本通道产物命名并承载一个合法 SemVer 版本。
 * @param body - 解码后的 JSON 响应体。
 * @param channel - Windows 分发通道，缺省 `win-x64`。
 * @returns 已发布的更新，或 `undefined` 表示站点未发布任何更新。
 * @throws Error 当站点拒绝请求，或以无法解析版本的文件名描述一次发布。
 * @author logic
 * @date 2026-09-28
 */
export function parseGatewayDesktopRelease(
  body: unknown,
  channel: GatewayUpdateChannel = 'win-x64',
): GatewayDesktopRelease | undefined {
  if (!isRecord(body)) throw new Error('gateway update: status response is not an object')
  if (body.success === false) throw new Error('gateway update: status request was refused')
  const data = body.data
  if (!isRecord(data)) throw new Error('gateway update: status response carries no data object')
  const field = CHANNEL_STATUS_FIELD[channel]
  const rawUrl = data[field]
  if (typeof rawUrl !== 'string' || rawUrl === '') return undefined
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new Error(`gateway update: ${field} is not a URL`)
  }
  if (url.username || url.password || !(url.protocol === 'https:' || url.protocol === 'http:')) {
    throw new Error(`gateway update: ${field} must be an HTTP(S) URL without credentials`)
  }
  const segment = url.pathname.split('/').filter(part => part !== '').pop() ?? ''
  // URL 路径段是百分号编码的，解码后才可能还原出产物名；解码失败的文件名同样
  // 无法匹配产物命名，因此吞掉异常并保留原值，交由下方统一的错误路径处理。
  let basename = segment
  try { basename = decodeURIComponent(segment) } catch { /* 保留编码形式 */ }
  const version = CHANNEL_ARTIFACT_FILENAME_RE[channel].exec(basename)?.groups?.['version']
  if (version === undefined) {
    throw new Error('gateway update: installer filename carries no version')
  }
  if (valid(version) === null) {
    throw new Error('gateway update: installer filename version is not valid SemVer')
  }
  return { version, windowsUrl: url.toString() }
}

/**
 * 从下载链接推导安装包文件名，并对路径分隔符与平台禁用字符做净化。链接
 * 缺少末段时使用回退名，其形态与构建器产物命名一致，因此回退名同样能被
 * 版本解析重新识别。
 * @param url - 已发布的 Windows 安装包链接。
 * @param version - 回退名使用的发布版本。
 * @param channel - Windows 分发通道，缺省 `win-x64`。
 * @returns 非空的合法文件名。
 * @author logic
 * @date 2026-09-28
 */
export function gatewayInstallerFilename(
  url: string,
  version: string,
  channel: GatewayUpdateChannel = 'win-x64',
): string {
  const segment = new URL(url).pathname.split('/').filter(part => part !== '').pop() ?? ''
  const base = segment.replace(UNSAFE_FILENAME_RE, '_').trim().replace(/^\.+/, '')
  const fallback = `HeyBuddy-${version}-${channel}.exe`
  if (base === '') return fallback
  if (base.length <= MAX_FILENAME_LENGTH) return base
  const dot = base.lastIndexOf('.')
  const extension = dot > 0 ? base.slice(dot) : ''
  const keep = MAX_FILENAME_LENGTH - extension.length
  return keep > 0 ? `${base.slice(0, keep)}${extension}` : base.slice(0, MAX_FILENAME_LENGTH)
}

/** Network transport error carrying the underlying cause code for classification. */
function gatewayFailureMessage(error: unknown): string {
  if (error instanceof Error && error.name === 'TimeoutError') {
    return 'gateway update: request timed out (ETIMEDOUT)'
  }
  const code = error instanceof Error && isRecord(error.cause) && typeof error.cause.code === 'string'
    ? error.cause.code
    : undefined
  const message = error instanceof Error ? error.message : String(error)
  return code === undefined ? message : `${message} (${code})`
}

/** Deployment inputs for one gateway-sourced update coordinator. */
export interface GatewayUpdateCoordinatorOptions {
  /** new-api gateway origin serving `/api/status`. */
  readonly origin: string
  /** Directory the downloaded installer is written to. */
  readonly downloadDir: string
  /** Windows distribution channel selecting `/api/status` field and filename pattern (default `win-x64`). */
  readonly channel?: GatewayUpdateChannel
  /** Deadline for one status request and for download inactivity. */
  readonly timeoutMs?: number
  /** Host platform; only `win32` consumes the Windows installer link. */
  readonly platform?: string
  /** Installed application version. */
  readonly currentVersion?: () => string
  /** Gateway and installer HTTP client, replaceable at the test boundary. */
  readonly fetchImpl?: GatewayUpdateFetch
  /** Launches the downloaded installer, replaceable at the test boundary. */
  readonly launchInstaller?: (installerPath: string) => void
  /** Quits the application after the installer owns the process tree. */
  readonly quit?: () => void
}

/**
 * Owns one gateway-published release until its download and installation
 * settle; operation joining, staleness guards, and disposal mirror
 * `DesktopUpdateCoordinator` so `main.ts` can select either source.
 */
export class GatewayUpdateCoordinator {
  readonly revision = 0
  readonly configurationFailure = undefined
  readonly selectedChannel = 'nightly' as const
  private current: DesktopUpdateState = { phase: 'idle' }
  private candidate: GatewayDesktopRelease | undefined
  private installerPath = ''
  private downloaded = false
  private disposed = false
  private downloadAbort: AbortController | undefined
  private checkOperation: Promise<DesktopUpdateState> | undefined
  private downloadOperation: Promise<DesktopUpdateState> | undefined
  private installOperation: Promise<DesktopUpdateState> | undefined

  private readonly timeoutMs: number
  private readonly platform: string
  private readonly origin: string
  private readonly downloadDir: string
  private readonly channel: GatewayUpdateChannel
  private readonly currentVersion: () => string
  private readonly fetchImpl: GatewayUpdateFetch
  private readonly launchInstaller: (installerPath: string) => void
  private readonly quit: () => void

  /**
   * @param publish - Receives observable states for every Desktop window.
   * @param beforeRestart - Completes task authorization, admission locking, and owned-process shutdown.
   * @param options - Gateway origin, download directory, and test boundaries.
   */
  constructor(
    private readonly publish: (state: DesktopUpdateState) => DesktopUpdateState,
    private readonly beforeRestart: () => Promise<boolean>,
    options: GatewayUpdateCoordinatorOptions,
  ) {
    this.timeoutMs = options.timeoutMs ?? GATEWAY_UPDATE_TIMEOUT_MS
    this.platform = options.platform ?? process.platform
    this.origin = options.origin
    this.downloadDir = options.downloadDir
    this.channel = options.channel ?? 'win-x64'
    this.currentVersion = options.currentVersion ?? (() => app.getVersion())
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init))
    this.launchInstaller = options.launchInstaller ?? ((installerPath) => {
      spawn(installerPath, [], { detached: true, stdio: 'ignore' }).unref()
    })
    this.quit = options.quit ?? (() => { app.quit() })
  }

  /** Latest observable state; the installer path remains main-process-owned. */
  get state(): DesktopUpdateState { return this.current }

  /**
   * Poll the gateway status endpoint without downloading, joining any current
   * check; a published release is offered only when its version exceeds the
   * running version, so a changed link never downgrades or re-offers.
   * @param manual - Whether a failed check must remain visible in the status indicator.
   * @returns The check result, including a silent automatic failure when applicable.
   */
  async check(manual = false): Promise<DesktopUpdateState> {
    this.assertLive()
    if (this.downloadOperation !== undefined || this.installOperation !== undefined || this.downloaded) return this.current
    if (!manual && this.current.phase === 'error' && this.current.failedOperation === 'download') return this.current
    this.checkOperation ??= Promise.resolve().then(() => this.doCheck())
      .finally(() => { this.checkOperation = undefined })
    const result = await this.checkOperation
    if (manual && result.phase === 'error') this.setState(result)
    return result
  }

  /**
   * @param version - Version shown in the user's download confirmation.
   * @returns Download readiness or failure, without authorizing installation.
   */
  async download(version: string): Promise<DesktopUpdateState> {
    this.assertLive()
    if (this.downloaded || this.installOperation !== undefined) return this.current
    this.downloadOperation ??= Promise.resolve().then(async () => {
      await this.checkOperation
      this.assertLive()
      if (this.candidate === undefined) throw new Error('desktop update: no checked update is available')
      if (version !== this.candidate.version) throw new Error('desktop update: download confirmation is stale')
      return await this.doDownload(this.candidate)
    }).finally(() => { this.downloadOperation = undefined })
    return this.downloadOperation
  }

  /**
   * Launch a downloaded installer after a separate user confirmation.
   * @param version - Exact version displayed in the confirmation, never a renderer-selected URL.
   * @returns Installation handoff or a recoverable preparation error.
   */
  async install(version: string): Promise<DesktopUpdateState> {
    this.assertLive()
    if (!this.downloaded || this.downloadOperation !== undefined || this.candidate === undefined
      || version !== this.candidate.version) throw new Error('desktop update: confirmed target is not ready')
    this.installOperation ??= Promise.resolve().then(async () => {
      this.setState({ phase: 'installing', version })
      try {
        if (!await this.beforeRestart()) return this.setState({ phase: 'ready', version })
        this.assertLive()
        this.launchInstaller(this.installerPath)
        this.quit()
        return this.current
      } catch (error) {
        return this.setState(this.failure(error, 'install'))
      }
    }).finally(() => { this.installOperation = undefined })
    return this.installOperation
  }

  /** Prevent pending network operations from publishing into closed UI. */
  dispose(): void {
    this.disposed = true
    this.downloadAbort?.abort()
  }

  private assertLive(): void {
    if (this.disposed) throw new Error('desktop update: coordinator is disposed')
  }

  private setState(state: DesktopUpdateState): DesktopUpdateState {
    if (!this.disposed) {
      this.current = state
      this.publish(state)
    }
    return state
  }

  private failure(error: unknown, failedOperation: 'check' | 'download' | 'install'): DesktopUpdateState {
    return { phase: 'error', ...this.target(), failedOperation,
      message: gatewayFailureMessage(error),
      ...(error instanceof DesktopUpdatePreparationError ? {
        preparationFailure: error.kind,
        ...(error.technicalDetails === undefined ? {} : { technicalDetails: error.technicalDetails }),
      } : {}) }
  }

  private target(): { version?: string } {
    return this.candidate === undefined ? {} : { version: this.candidate.version }
  }

  private async doCheck(): Promise<DesktopUpdateState> {
    try {
      this.assertLive()
      if (this.platform !== 'win32') return this.setState({ phase: 'idle' })
      const response = await this.fetchImpl(`${this.origin}/api/status`, {
        method: 'GET', signal: AbortSignal.timeout(this.timeoutMs),
      })
      if (!response.ok) throw new Error(`gateway update: status request failed (HTTP ${String(response.status)})`)
      const release = parseGatewayDesktopRelease(await response.json(), this.channel)
      this.candidate = release !== undefined && gt(release.version, this.currentVersion()) ? release : undefined
      return this.setState(this.candidate === undefined
        ? { phase: 'idle' }
        : { phase: 'available', version: this.candidate.version })
    } catch (error) {
      this.candidate = undefined
      return this.setState(this.failure(error, 'check'))
    }
  }

  private async doDownload(release: GatewayDesktopRelease): Promise<DesktopUpdateState> {
    const filename = gatewayInstallerFilename(release.windowsUrl, release.version, this.channel)
    const finalPath = join(this.downloadDir, filename)
    const partPath = join(this.downloadDir, `${filename}.${randomUUID()}.part`)
    this.setState({ phase: 'downloading', version: release.version, percent: 0 })
    const controller = new AbortController()
    this.downloadAbort = controller
    try {
      const response = await this.fetchImpl(release.windowsUrl, { method: 'GET', signal: controller.signal })
      if (!response.ok) throw new Error(`gateway update: download request failed (HTTP ${String(response.status)})`)
      if (response.body === null) throw new Error('gateway update: download response has no body')
      const body = response.body
      const declared = Number(response.headers.get('content-length'))
      const total = Number.isFinite(declared) && declared > 0 ? declared : undefined
      await mkdir(this.downloadDir, { recursive: true })
      const handle = await open(partPath, 'wx')
      let received = 0
      // The entry state already announces zero percent; repeated floors stay unpublishable.
      let published = 0
      const watchdog = new ChainWatchdog(this.timeoutMs, controller)
      // The fetch implementation owns body cancellation; racing the abort keeps
      // this coordinator's deadline effective even when a body ignores the signal.
      const aborted = new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => {
          const reason: unknown = controller.signal.reason
          reject(reason instanceof Error ? reason : new Error(String(reason)))
        }, { once: true })
      })
      const iteration = (async () => {
        for await (const chunk of body) {
          watchdog.refresh()
          await handle.write(chunk)
          received += chunk.byteLength
          if (total !== undefined) {
            const percent = Math.min(100, Math.floor((received / total) * 100))
            if (percent > published) {
              published = percent
              this.setState({ phase: percent >= 100 ? 'verifying' : 'downloading', version: release.version, percent })
            }
          }
        }
      })()
      // A late loop failure after the abort already won the race stays unobserved.
      iteration.catch(() => undefined)
      try {
        await Promise.race([iteration, aborted])
        this.setState({ phase: 'verifying', version: release.version })
      } finally {
        watchdog.stop()
        await handle.close()
      }
      if (total !== undefined && received !== total) {
        throw new Error(`gateway update: download was truncated (${String(received)} of ${String(total)} bytes)`)
      }
      await rename(partPath, finalPath)
      this.installerPath = finalPath
      this.downloaded = true
      return this.setState({ phase: 'ready', version: release.version })
    } catch (error) {
      // The exclusive part file never reached its final name; removal is best-effort.
      try { await unlink(partPath) } catch (removal) {
        if (!(removal instanceof Error && (removal as NodeJS.ErrnoException).code === 'ENOENT')) {
          console.warn('gateway update: could not remove the partial download', removal)
        }
      }
      this.downloaded = false
      return this.setState(this.failure(error, 'download'))
    } finally {
      this.downloadAbort = undefined
    }
  }
}

/** Aborts the controlled download when response chunks stay silent past the deadline. */
class ChainWatchdog {
  private timer: ReturnType<typeof setTimeout> | undefined

  /**
   * @param idleTimeoutMs - Maximum silence between response chunks.
   * @param controller - Download abort handle.
   */
  constructor(private readonly idleTimeoutMs: number, private readonly controller: AbortController) {}

  /** Restart the inactivity deadline after received activity. */
  refresh(): void {
    this.stop()
    this.timer = setTimeout(() => {
      this.controller.abort(new Error('gateway update: download connection timed out (ETIMEDOUT)'))
    }, this.idleTimeoutMs)
  }

  /** Stop the inactivity deadline at stream end or failure. */
  stop(): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
  }
}
