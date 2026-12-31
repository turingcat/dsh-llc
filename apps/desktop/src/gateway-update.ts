/**
 * 网关源桌面更新：new-api 站点通过 `GET /api/desktop/pre-release` 发布 6 个
 * 平台（`win-x64`、`win7-x64`、`win7-ia32`、`mac-arm64`、`kylin-x64`、`kylin-arm64`）
 * 的最新安装包元数据与直链。协调器按常规更新调度轮询该接口，仅在发布版本与
 * 安装包文件名中的合法 SemVer 一致且高于当前运行时才提供更新：仅链接变化绝不
 * 降级，也不向已安装该版本的用户重复推送。安装包以节流进度流式写入应用数据
 * 目录并同步计算 SHA-256，完成后拉取同名 `.sha256` 文件做恒定时间摘要比对再
 * 原子改名；Windows 经分离进程启动 NSIS 安装器并退出，macOS / 麒麟通过系统默认
 * 处理程序打开 `.dmg` / `.deb` 安装包后退出。
 * @author logic
 * @date 2026-09-28
 * @module desktop/gateway-update
 */

import { spawn } from 'node:child_process'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, rename, rm, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { app, shell } from 'electron'
import { gt, lt } from 'semver'
import { gatewayReleaseChannel, type GatewayReleaseChannel } from './update-channel.ts'
import type { DesktopUpdateState } from './ipc.ts'
import { DesktopUpdatePreparationError } from './update-error.ts'
import {
  normalizeStrictSemver,
  parseGatewayReleaseNotesFeed,
  type DesktopUpdateReleaseNotesFeed,
} from './update-release-notes.ts'

/** Minimal fetch type accepting the global fetch and test doubles alike. */
export type GatewayUpdateFetch = (input: string, init?: RequestInit) => Promise<Response>

/** Coordinator surface consumed by `main.ts`, satisfied by every update source. */
export interface DesktopUpdateOperations {
  readonly state: DesktopUpdateState
  readonly revision: number
  check(manual?: boolean): Promise<DesktopUpdateState>
  download(version: string, revision?: number): Promise<DesktopUpdateState>
  install(version: string, revision?: number): Promise<DesktopUpdateState>
  dispose(): void
}

/** Default deadline for one release/checksum request and for download inactivity. */
export const GATEWAY_UPDATE_TIMEOUT_MS = 15_000

/** Maximum accepted byte size for a sibling `.sha256` file. */
const MAX_SHA256_BYTES = 4096

/** Filename characters every platform forbids or mishandles, replaced with `_`. */
const UNSAFE_FILENAME_RE = /[\u0000-\u001f<>:"/\\|?*]/g

/** Longest installer basename kept, preserving the extension. */
const MAX_FILENAME_LENGTH = 120

/** Supported HeyBuddy gateway update channels matching `GET /api/desktop/pre-release` platform IDs. */
export type GatewayUpdateChannel =
  | 'win-x64'
  | 'win7-x64'
  | 'win7-ia32'
  | 'mac-arm64'
  | 'kylin-x64'
  | 'kylin-arm64'

interface GatewayChannelSpec {
  readonly platform: 'win32' | 'darwin' | 'linux'
  readonly format: 'exe' | 'dmg' | 'deb'
  readonly extension: '.exe' | '.dmg' | '.deb'
  readonly filenameRe: RegExp
}

/**
 * 构建器产物命名契约：版本段可能含 prerelease 连字符（如 `1.1.0-rc.9`），
 * 因此按通道锚定平台段、可选签名后缀（`-unsigned` / `-self-signed`）及扩展名，
 * 避免跨通道或 `.blockmap` / `.sha256` 误识别。
 */
const CHANNEL_SPECS: Record<GatewayUpdateChannel, GatewayChannelSpec> = {
  'win-x64': {
    platform: 'win32',
    format: 'exe',
    extension: '.exe',
    filenameRe: /^HeyBuddy-(?<version>.+)-win-x64(?:-unsigned)?\.exe$/iu,
  },
  'win7-x64': {
    platform: 'win32',
    format: 'exe',
    extension: '.exe',
    filenameRe: /^HeyBuddy-(?<version>.+)-win7-x64(?:-unsigned)?\.exe$/iu,
  },
  'win7-ia32': {
    platform: 'win32',
    format: 'exe',
    extension: '.exe',
    filenameRe: /^HeyBuddy-(?<version>.+)-win7-ia32(?:-unsigned)?\.exe$/iu,
  },
  'mac-arm64': {
    platform: 'darwin',
    format: 'dmg',
    extension: '.dmg',
    filenameRe: /^HeyBuddy-(?<version>.+)-mac-arm64(?:-self-signed)?\.dmg$/iu,
  },
  'kylin-x64': {
    platform: 'linux',
    format: 'deb',
    extension: '.deb',
    filenameRe: /^HeyBuddy-(?<version>.+)-kylin-x64(?:-unsigned)?\.deb$/iu,
  },
  'kylin-arm64': {
    platform: 'linux',
    format: 'deb',
    extension: '.deb',
    filenameRe: /^HeyBuddy-(?<version>.+)-kylin-arm64(?:-unsigned)?\.deb$/iu,
  },
}

function isGatewayUpdateChannel(value: string): value is GatewayUpdateChannel {
  return Object.hasOwn(CHANNEL_SPECS, value)
}

/**
 * Resolve the gateway update channel from packaged `dshDesktopTarget` metadata,
 * falling back to `(platform, arch)` only when `target` is absent or empty.
 * An explicit unsupported target (e.g. `mac-x64`) returns `undefined` without
 * falling back to runtime platform/arch heuristics.
 */
export function resolveGatewayUpdateChannel(
  target: string | undefined,
  platform: string = process.platform,
  arch: string = process.arch,
): GatewayUpdateChannel | undefined {
  if (target !== undefined) {
    const trimmed = target.trim()
    if (trimmed !== '') {
      return isGatewayUpdateChannel(trimmed) ? trimmed : undefined
    }
  }
  if (platform === 'win32' && arch === 'x64') return 'win-x64'
  if (platform === 'win32' && arch === 'ia32') return 'win7-ia32'
  if (platform === 'darwin' && arch === 'arm64') return 'mac-arm64'
  if (platform === 'linux' && arch === 'x64') return 'kylin-x64'
  if (platform === 'linux' && arch === 'arm64') return 'kylin-arm64'
  return undefined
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

/** One published Desktop release read from the gateway pre-release metadata endpoint. */
export interface GatewayDesktopRelease {
  readonly version: string
  readonly downloadUrl: string
  readonly filename: string
  readonly size: number
  readonly sha256: string
  readonly updateAvailable: boolean
  readonly releaseNotes?: DesktopUpdateReleaseNotesFeed
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Deterministic SHA-256 fingerprint for a gateway release candidate (version, URL, and release-notes content). */
function gatewayCandidateIdentity(release: GatewayDesktopRelease): string {
  const payload = {
    version: release.version,
    downloadUrl: release.downloadUrl,
    size: release.size,
    sha256: release.sha256,
    releaseNotes: release.releaseNotes === undefined
      ? null
      : {
        schemaVersion: release.releaseNotes.schemaVersion,
        releases: release.releaseNotes.releases.map(entry => ({
          version: entry.version,
          date: entry.date,
          summary: entry.summary ?? null,
          highlights: entry.highlights,
          highlightsSource: entry.highlightsSource ?? null,
          changes: entry.changes,
        })),
      },
  }
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

/**
 * 在链路边界解析 `GET /api/desktop/pre-release` 响应体：未配置、目标平台缺失或
 * 对应格式安装包不可用时返回 `undefined`（静默 `idle`）；已发布链接必须是不含
 * 凭据的 HTTP(S) 地址，其解码后的文件名遵循本通道产物命名且承载与 `data.version`
 * 一致的合法 SemVer 版本。
 * @param body - 解码后的 JSON 响应体。
 * @param channel - 桌面分发通道，缺省 `win-x64`。
 * @param feed - Requested release channel, checked against the response and installer path.
 * @returns 已发布的更新，或 `undefined` 表示当前通道暂无可用更新。
 * @throws Error 当站点拒绝请求、结构非法或版本/文件名不满足契约。
 */
export function parseGatewayDesktopRelease(
  body: unknown,
  channel: GatewayUpdateChannel = 'win-x64',
  feed: GatewayReleaseChannel = 'stable',
): GatewayDesktopRelease | undefined {
  if (!isRecord(body)) throw new Error('gateway update: release response is not an object')
  if (body.success === false) throw new Error('gateway update: release request was refused')
  const data = body.data
  if (!isRecord(data)) throw new Error('gateway update: release response carries no data object')
  if (data.configured === false) return undefined
  if (data.configured !== true) throw new Error('gateway update: release response has invalid configured flag')
  if (!Array.isArray(data.platforms)) throw new Error('gateway update: release response carries no platforms list')

  if (typeof data.version !== 'string' || data.version.trim() === '') {
    throw new Error('gateway update: release response carries no version')
  }
  const normalizedReleaseVersion = normalizeStrictSemver(data.version)
  if (normalizedReleaseVersion === undefined) {
    throw new Error('gateway update: release version is not valid SemVer')
  }

  const spec = CHANNEL_SPECS[channel]
  const platformEntry = data.platforms.find(item => isRecord(item) && item.id === channel)
  if (platformEntry === undefined || !isRecord(platformEntry)) return undefined
  if (!Array.isArray(platformEntry.files)) {
    throw new Error(`gateway update: platform ${channel} carries no files list`)
  }
  const matchedFile = platformEntry.files.find(
    item => isRecord(item) && item.format === spec.format && item.available === true,
  )
  if (matchedFile === undefined || !isRecord(matchedFile)) return undefined
  const rawUrl = matchedFile.url
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') return undefined

  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new Error(`gateway update: ${channel} download url is not a URL`)
  }
  if (url.username || url.password || !(url.protocol === 'https:' || url.protocol === 'http:')) {
    throw new Error(`gateway update: ${channel} download url must be an HTTP(S) URL without credentials`)
  }

  const segment = url.pathname.split('/').filter(part => part !== '').pop() ?? ''
  // URL 路径段是百分号编码的，解码后才可能还原出产物名；解码失败保留原值交由下方统一报错。
  let basename = segment
  try { basename = decodeURIComponent(segment) } catch { /* 保留编码形式 */ }
  const filenameVersion = spec.filenameRe.exec(basename)?.groups?.['version']
  if (filenameVersion === undefined) {
    throw new Error('gateway update: installer filename carries no version')
  }
  const normalizedFilenameVersion = normalizeStrictSemver(filenameVersion)
  if (normalizedFilenameVersion === undefined) {
    throw new Error('gateway update: installer filename version is not valid SemVer')
  }
  if (normalizedFilenameVersion !== normalizedReleaseVersion) {
    throw new Error('gateway update: installer filename version does not match release version')
  }

  if (data.channel !== feed || gatewayReleaseChannel(normalizedReleaseVersion) !== feed) {
    throw new Error('gateway update: release channel mismatch')
  }
  const directory = feed === 'test' ? 'rc' : 'stable'
  if (!url.pathname.endsWith(`/${directory}/releases/${normalizedReleaseVersion}/${segment}`)
    || matchedFile.filename !== basename || url.hash || url.protocol !== 'https:') {
    throw new Error('gateway update: unexpected release path or installer filename')
  }
  const { sha256, size } = matchedFile
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/iu.test(sha256)
    || typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) {
    throw new Error('gateway update: missing or invalid installer size or SHA-256')
  }
  const rawNotes = data.release_notes
  const notes = isRecord(rawNotes) && rawNotes.channel !== undefined && rawNotes.channel !== feed
    ? undefined : parseGatewayReleaseNotesFeed(rawNotes)
  const releaseNotes = notes === undefined ? undefined : {
    ...notes,
    releases: notes.releases.filter(entry => gatewayReleaseChannel(entry.version) === feed && !gt(entry.version, normalizedReleaseVersion)),
  }

  return {
    version: normalizedReleaseVersion,
    downloadUrl: url.toString(),
    filename: basename,
    sha256: sha256.toLowerCase(),
    size,
    updateAvailable: data.update_available === true,
    ...(releaseNotes === undefined ? {} : { releaseNotes }),
  }
}

/**
 * Parse a companion `.sha256` document (`<64-hex>[  [*]<filename>]`),
 * stripping optional UTF-8 BOM and validating single-line integrity plus
 * optional basename agreement with the downloaded installer.
 */
export function parseGatewaySha256(content: string, expectedFilename: string): Buffer {
  const cleaned = content.replace(/^\uFEFF/u, '')
  const lines = cleaned.split(/\r?\n/u).map(line => line.trim()).filter(line => line !== '')
  const [line] = lines
  if (lines.length !== 1 || line === undefined) {
    throw new Error('gateway update: checksum file must contain exactly one entry')
  }
  const match = /^([0-9a-f]{64})(?:[ \t]+\*?(.+))?$/iu.exec(line)
  const hex = match?.[1]
  if (match === null || hex === undefined) {
    throw new Error('gateway update: checksum file has invalid SHA-256 format')
  }
  const digest = Buffer.from(hex.toLowerCase(), 'hex')
  if (match[2] !== undefined) {
    const recordedName = match[2].trim()
    const recordedBasename = recordedName.split(/[/\\]/u).pop() ?? ''
    if (recordedBasename !== expectedFilename) {
      throw new Error(`gateway update: checksum filename mismatch (expected ${expectedFilename}, got ${recordedBasename})`)
    }
  }
  return digest
}

/** Derive the sibling `.sha256` URL by appending `.sha256` to the installer URL path. */
export function gatewaySha256Url(downloadUrl: string): string {
  const url = new URL(downloadUrl)
  url.pathname = `${url.pathname}.sha256`
  return url.toString()
}

/**
 * 从下载链接推导安装包文件名，并对路径分隔符与平台禁用字符做净化。链接
 * 缺少末段时使用回退名，其形态与构建器产物命名一致，因此回退名同样能被
 * 版本解析重新识别。
 * @param url - 已发布的安装包链接。
 * @param version - 回退名使用的发布版本。
 * @param channel - 桌面分发通道，缺省 `win-x64`。
 * @returns 非空的合法文件名。
 */
export function gatewayInstallerFilename(
  url: string,
  version: string,
  channel: GatewayUpdateChannel = 'win-x64',
): string {
  const segment = new URL(url).pathname.split('/').filter(part => part !== '').pop() ?? ''
  let decoded = segment
  try { decoded = decodeURIComponent(segment) } catch { /* 保留编码形式 */ }
  const base = decoded.replace(UNSAFE_FILENAME_RE, '_').trim().replace(/^\.+/, '')
  const fallback = `HeyBuddy-${version}-${channel}${CHANNEL_SPECS[channel].extension}`
  if (base === '') return fallback
  if (base.length <= MAX_FILENAME_LENGTH) return base
  const dot = base.lastIndexOf('.')
  const extension = dot > 0 ? base.slice(dot) : ''
  const keep = MAX_FILENAME_LENGTH - extension.length
  return keep > 0 ? `${base.slice(0, keep)}${extension}` : base.slice(0, MAX_FILENAME_LENGTH)
}

/** Create a Win7-safe TimeoutError recognized by `gatewayFailureMessage`. */
function createTimeoutError(message = 'The operation was aborted due to timeout'): Error {
  const error = new Error(message)
  error.name = 'TimeoutError'
  return error
}

function abortReasonToError(reason: unknown, fallback = 'gateway update: operation aborted'): Error {
  if (reason instanceof Error) return reason
  if (reason === undefined) return new Error(fallback)
  return new Error(String(reason))
}

/** Build a manual AbortController linked to a timeout and optional parent signal (Win7-safe, no `AbortSignal.any`). */
function createLinkedTimeoutAbort(
  timeoutMs: number,
  parent?: AbortSignal,
): { controller: AbortController; cleanup: () => void } {
  const controller = new AbortController()
  if (parent?.aborted) {
    controller.abort(abortReasonToError(parent.reason))
    return { controller, cleanup: () => {} }
  }
  const onParentAbort = (): void => {
    controller.abort(abortReasonToError(parent?.reason))
  }
  parent?.addEventListener('abort', onParentAbort, { once: true })
  const timer = setTimeout(() => {
    controller.abort(createTimeoutError())
  }, timeoutMs)
  return {
    controller,
    cleanup: () => {
      clearTimeout(timer)
      parent?.removeEventListener('abort', onParentAbort)
    },
  }
}

/** Race helper rejecting with the abort signal's reason when aborted; always call `cleanup()` in `finally`. */
function createAbortRace(signal: AbortSignal): { promise: Promise<never>; cleanup: () => void } {
  if (signal.aborted) {
    const rejected = Promise.reject(abortReasonToError(signal.reason))
    rejected.catch(() => undefined)
    return { promise: rejected, cleanup: () => {} }
  }
  let onAbort: (() => void) | undefined
  const promise = new Promise<never>((_, reject) => {
    onAbort = () => { reject(abortReasonToError(signal.reason)) }
    signal.addEventListener('abort', onAbort, { once: true })
  })
  return {
    promise,
    cleanup: () => {
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
    },
  }
}

/** Stream-read a small UTF-8 response body under an abort/timeout signal and strict byte cap. */
async function readBoundedText(response: Response, signal: AbortSignal, maxBytes: number): Promise<string> {
  if (response.body === null) throw new Error('gateway update: checksum response has no body')
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    void response.body.cancel().catch(() => undefined)
    throw new Error('gateway update: checksum response exceeds maximum size')
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  const abortRace = createAbortRace(signal)
  const iteration = (async () => {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        throw new Error('gateway update: checksum response exceeds maximum size')
      }
      chunks.push(value)
    }
  })()
  iteration.catch(() => undefined)
  try {
    await Promise.race([iteration, abortRace.promise])
  } catch (error) {
    void reader.cancel().catch(() => undefined)
    throw error
  } finally {
    abortRace.cleanup()
    try { reader.releaseLock() } catch { /* pending cancel owns release */ }
  }
  return Buffer.concat(chunks).toString('utf8')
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
  /** new-api gateway origin serving `/api/desktop/pre-release`. */
  readonly origin: string
  /** Directory the downloaded installer is written to. */
  readonly downloadDir: string
  /** Distribution channel selecting `/api/desktop/pre-release` platform entry and filename pattern. */
  readonly channel?: GatewayUpdateChannel | undefined
  /** Local user selection, independent of the platform above. */
  readonly feed: GatewayReleaseChannel
  /** Deadline for one release/checksum request and for download inactivity. */
  readonly timeoutMs?: number
  /** Host platform (`win32`, `darwin`, `linux`); defaults to `process.platform`. */
  readonly platform?: string
  /** Installed application version. */
  readonly currentVersion?: () => string
  /** Gateway, installer, and checksum HTTP client, replaceable at the test boundary. */
  readonly fetchImpl?: GatewayUpdateFetch
  /** Launches or opens the downloaded installer, replaceable at the test boundary. */
  readonly launchInstaller?: (installerPath: string) => Promise<void> | void
  /** Quits the application after the installer handoff succeeds. */
  readonly quit?: () => void
}

/**
 * Owns one gateway-published release until its download, SHA-256 verification,
 * and installation settle; operation joining, staleness guards, and disposal
 * mirror `DesktopUpdateCoordinator` so `main.ts` can select either source.
 */
export class GatewayUpdateCoordinator {
  private configurationError: 'startup' | 'cleanup' | undefined
  private feed: GatewayReleaseChannel
  private switching = false
  private generation = 0
  private current: DesktopUpdateState = { phase: 'idle' }
  private candidate: GatewayDesktopRelease | undefined
  private candidateFingerprint: string | undefined
  private installerPath = ''
  private downloaded = false
  private disposed = false
  private checkAbort: AbortController | undefined
  private downloadAbort: AbortController | undefined
  private checkOperation: Promise<DesktopUpdateState> | undefined
  private downloadOperation: Promise<DesktopUpdateState> | undefined
  private installOperation: Promise<DesktopUpdateState> | undefined

  private readonly timeoutMs: number
  private readonly platform: string
  private readonly origin: string
  private readonly downloadDir: string
  private readonly channel: GatewayUpdateChannel | undefined
  private readonly currentVersion: () => string
  private readonly fetchImpl: GatewayUpdateFetch
  private readonly launchInstaller: (installerPath: string) => Promise<void> | void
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
    this.feed = options.feed
    this.downloadDir = options.downloadDir
    this.channel = 'channel' in options ? options.channel : 'win-x64'
    this.currentVersion = options.currentVersion ?? (() => app.getVersion())
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init))
    this.launchInstaller = options.launchInstaller ?? (async (installerPath) => {
      if (this.platform === 'win32') {
        spawn(installerPath, [], { detached: true, stdio: 'ignore' }).unref()
        return
      }
      const openError = await shell.openPath(installerPath)
      if (openError !== '') {
        throw new Error(`gateway update: failed to open installer: ${openError}`)
      }
    })
    this.quit = options.quit ?? (() => { app.quit() })
  }

  /** Runtime release channel independent of the platform target. */
  get selectedChannel(): GatewayReleaseChannel { return this.feed }

  /** Invalid local selection or a failed retirement of an old installer. */
  get configurationFailure(): 'startup' | 'cleanup' | undefined { return this.configurationError }

  /**
   * @param detail - Safe diagnostic for a settings read or uncertain save.
   * @param reason - Which recovery action the shell should offer.
   */
  suspendConfiguration(detail: string, reason: 'startup' | 'cleanup' = 'startup'): void {
    this.configurationError = reason
    this.setState({ phase: 'error', failedOperation: 'configuration', message: detail })
  }

  /**
   * @param feed - Explicit local choice.
   * @param persist - Atomic preference write while old confirmations are blocked.
   * @returns After retiring old work and starting the first check on the selected feed.
   */
  async switchChannel(feed: GatewayReleaseChannel, persist: () => Promise<void>): Promise<'applied' | 'unchanged'> {
    this.assertLive()
    if (this.switching || this.installOperation !== undefined || this.current.phase === 'installing') {
      throw new Error('desktop update: selection or installation is in progress')
    }
    this.switching = true
    try {
      await persist()
      if (feed === this.feed && this.configurationError === undefined) return 'unchanged'
      this.generation++
      this.checkAbort?.abort()
      this.downloadAbort?.abort()
      await Promise.allSettled([this.checkOperation, this.downloadOperation])
      this.assertLive()
      this.candidate = undefined
      this.candidateFingerprint = undefined
      this.downloaded = false
      this.installerPath = ''
      try {
        await rm(this.downloadDir, { recursive: true, force: true })
      } catch (error) {
        this.suspendConfiguration('gateway update: could not remove previous installers', 'cleanup')
        throw error
      }
      this.assertLive()
      this.feed = feed
      this.configurationError = undefined
    } finally {
      this.switching = false
    }
    this.setState({ phase: 'checking' })
    void this.check().catch((error: unknown) => { console.error(error) })
    return 'applied'
  }

  /** Latest observable state; the installer path remains main-process-owned. */
  get state(): DesktopUpdateState { return this.current }

  /** Revision incremented whenever an existing candidate's version, URL, or notes change. */
  get revision(): number { return this.generation }

  /**
   * Poll the gateway pre-release endpoint without downloading, joining any
   * current check; a published release is offered only when its version exceeds
   * the running version, so a changed link never downgrades or re-offers.
   * @param manual - Whether a failed check must remain visible in the status indicator.
   * @returns The check result, including a silent automatic failure when applicable.
   */
  async check(manual = false): Promise<DesktopUpdateState> {
    this.assertLive()
    if (this.switching || this.configurationError !== undefined) return this.current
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
   * @param revision - Candidate revision captured by the user's confirmation; omitted uses the current candidate.
   * @returns Download readiness or failure, without authorizing installation.
   */
  async download(version: string, revision = this.generation): Promise<DesktopUpdateState> {
    this.assertLive()
    if (this.switching || this.configurationError !== undefined || revision !== this.generation) throw new Error('desktop update: download confirmation is stale')
    if (this.downloaded || this.installOperation !== undefined) return this.current
    this.downloadOperation ??= Promise.resolve().then(async () => {
      await this.checkOperation
      this.assertLive()
      if (this.switching || this.configurationError !== undefined || revision !== this.generation) throw new Error('desktop update: download confirmation is stale')
      if (this.candidate === undefined) throw new Error('desktop update: no checked update is available')
      if (version !== this.candidate.version) throw new Error('desktop update: download confirmation is stale')
      return await this.doDownload(this.candidate)
    }).finally(() => { this.downloadOperation = undefined })
    return this.downloadOperation
  }

  /**
   * Launch or open a downloaded installer after a separate user confirmation.
   * @param version - Exact version displayed in the confirmation, never a renderer-selected URL.
   * @param revision - Candidate revision captured by the confirmation; omitted uses the current candidate.
   * @returns Installation handoff or a recoverable preparation error.
   */
  async install(version: string, revision = this.generation): Promise<DesktopUpdateState> {
    this.assertLive()
    if (this.switching || this.configurationError !== undefined || revision !== this.generation
      || !this.downloaded || this.downloadOperation !== undefined
      || this.candidate === undefined || version !== this.candidate.version) {
      throw new Error('desktop update: confirmed target is not ready')
    }
    const release = this.candidate
    this.installOperation ??= Promise.resolve().then(async () => {
      this.setState({ phase: 'installing', version, ...this.releaseNotesField() })
      try {
        await this.verifyInstaller(release)
        if (!await this.beforeRestart()) return this.setState({ phase: 'ready', version, ...this.releaseNotesField() })
        this.assertLive()
        // The file can change while the confirmation is open or the Host is stopping.
        await this.verifyInstaller(release)
        await this.launchInstaller(this.installerPath)
        this.assertLive()
        this.quit()
        return this.current
      } catch (error) {
        return this.setState(this.failure(error, this.downloaded ? 'install' : 'download'))
      }
    }).finally(() => { this.installOperation = undefined })
    return this.installOperation
  }

  private async verifyInstaller(release: GatewayDesktopRelease): Promise<void> {
    try {
      const hash = createHash('sha256')
      await pipeline(createReadStream(this.installerPath), hash)
      if (hash.digest('hex') !== release.sha256 || !gt(release.version, this.currentVersion())) {
        throw new Error('gateway update: installer or installed version changed')
      }
    } catch (error) {
      this.downloaded = false
      this.generation++
      const retired = this.installerPath
      this.installerPath = ''
      await rm(retired, { force: true })
      throw error
    }
    this.assertLive()
  }

  /** Prevent pending network operations from publishing into closed UI. */
  dispose(): void {
    this.disposed = true
    this.checkAbort?.abort(new Error('desktop update: coordinator is disposed'))
    this.downloadAbort?.abort(new Error('desktop update: coordinator is disposed'))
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

  private releaseNotesField(): { releaseNotes?: DesktopUpdateReleaseNotesFeed } {
    return this.candidate?.releaseNotes === undefined ? {} : { releaseNotes: this.candidate.releaseNotes }
  }

  private async doCheck(): Promise<DesktopUpdateState> {
    let cleanupAbort: (() => void) | undefined
    let cleanupRace: (() => void) | undefined
    try {
      this.assertLive()
      if (this.channel === undefined || CHANNEL_SPECS[this.channel].platform !== this.platform) {
        return this.setState({ phase: 'idle' })
      }
      const { controller, cleanup } = createLinkedTimeoutAbort(this.timeoutMs)
      cleanupAbort = cleanup
      const abortRace = createAbortRace(controller.signal)
      cleanupRace = abortRace.cleanup
      this.checkAbort = controller
      const installed = this.currentVersion()
      const url = new URL('/api/desktop/pre-release', this.origin)
      url.searchParams.set('channel', this.feed)
      url.searchParams.set('version', installed)
      const request = (async () => {
        const response = await this.fetchImpl(url.href, {
          method: 'GET',
          signal: controller.signal,
        })
        if (!response.ok) throw new Error(`gateway update: release request failed (HTTP ${String(response.status)})`)
        const value: unknown = await response.json()
        return value
      })()
      request.catch(() => undefined)
      const body = await Promise.race([request, abortRace.promise])
      this.assertLive()
      if (controller.signal.aborted) return this.current
      const release = parseGatewayDesktopRelease(body, this.channel, this.feed)
      const nextCandidate = release?.updateAvailable && gt(release.version, installed) ? release : undefined
      const nextFingerprint = nextCandidate === undefined ? undefined : gatewayCandidateIdentity(nextCandidate)
      if (this.candidateFingerprint !== undefined && this.candidateFingerprint !== nextFingerprint) {
        this.generation += 1
      }
      this.candidate = nextCandidate
      this.candidateFingerprint = nextFingerprint
      if (release !== undefined && lt(release.version, installed)) {
        return this.setState({ phase: 'idle', version: release.version })
      }
      return this.setState(this.candidate === undefined
        ? { phase: 'idle' }
        : { phase: 'available', version: this.candidate.version, ...this.releaseNotesField() })
    } catch (error) {
      if (this.switching) return this.current
      if (this.candidateFingerprint !== undefined) {
        this.generation += 1
      }
      this.candidate = undefined
      this.candidateFingerprint = undefined
      return this.setState(this.failure(error, 'check'))
    } finally {
      cleanupRace?.()
      cleanupAbort?.()
      this.checkAbort = undefined
    }
  }

  private async doDownload(release: GatewayDesktopRelease): Promise<DesktopUpdateState> {
    const channel = this.channel
    if (channel === undefined) {
      return this.setState(this.failure(new Error('gateway update: no update channel is configured'), 'download'))
    }
    const filename = gatewayInstallerFilename(release.downloadUrl, release.version, channel)
    const finalPath = join(this.downloadDir, filename)
    const partPath = join(this.downloadDir, `${filename}.${randomUUID()}.part`)
    this.setState({ phase: 'downloading', version: release.version, percent: 0, ...this.releaseNotesField() })
    const controller = new AbortController()
    this.downloadAbort = controller
    const watchdog = new ChainWatchdog(this.timeoutMs, controller)
    watchdog.refresh()
    try {
      const headers = createAbortRace(controller.signal)
      const request = this.fetchImpl(release.downloadUrl, { method: 'GET', signal: controller.signal, redirect: 'error' })
      const response = await Promise.race([request, headers.promise]).finally(headers.cleanup)
      if (!response.ok) throw new Error(`gateway update: download request failed (HTTP ${String(response.status)})`)
      if (response.body === null) throw new Error('gateway update: download response has no body')
      const body = response.body
      const declared = Number(response.headers.get('content-length'))
      const total = Number.isFinite(declared) && declared > 0 ? declared : undefined
      await mkdir(this.downloadDir, { recursive: true })
      const handle = await open(partPath, 'wx')
      const hash = createHash('sha256')
      let received = 0
      // The entry state already announces zero percent; repeated floors stay unpublishable.
      let published = 0
      watchdog.refresh()
      // The fetch implementation owns body cancellation; racing the abort keeps
      // this coordinator's deadline effective even when a body ignores the signal.
      const abortRace = createAbortRace(controller.signal)
      const iteration = (async () => {
        for await (const chunk of body) {
          if (controller.signal.aborted) return
          if (received + chunk.byteLength > release.size) throw new Error('gateway update: installer exceeds published size')
          watchdog.refresh()
          hash.update(chunk)
          await handle.writeFile(chunk)
          received += chunk.byteLength
          if (total !== undefined) {
            const percent = Math.min(100, Math.floor((received / total) * 100))
            if (percent > published) {
              published = percent
              this.setState({ phase: percent >= 100 ? 'verifying' : 'downloading', version: release.version, percent, ...this.releaseNotesField() })
            }
          }
        }
      })()
      // A late loop failure after the abort already won the race stays unobserved.
      iteration.catch(() => undefined)
      try {
        await Promise.race([iteration, abortRace.promise])
      } finally {
        watchdog.stop()
        abortRace.cleanup()
        await handle.close()
      }
      controller.signal.throwIfAborted()
      this.assertLive()
      if (total !== undefined && received !== total) {
        throw new Error(`gateway update: download was truncated (${String(received)} of ${String(total)} bytes)`)
      }
      if (received !== release.size) throw new Error('gateway update: installer size mismatch')
      if (published < 100) {
        this.setState({ phase: 'verifying', version: release.version, ...this.releaseNotesField() })
      }

      const shaAbort = createLinkedTimeoutAbort(this.timeoutMs, controller.signal)
      const shaFetchRace = createAbortRace(shaAbort.controller.signal)
      try {
        const shaUrl = gatewaySha256Url(release.downloadUrl)
        const shaFetch = this.fetchImpl(shaUrl, { method: 'GET', signal: shaAbort.controller.signal, redirect: 'error' })
        shaFetch.catch(() => undefined)
        const shaResponse = await Promise.race([shaFetch, shaFetchRace.promise])
        if (!shaResponse.ok) {
          throw new Error(`gateway update: checksum request failed (HTTP ${String(shaResponse.status)})`)
        }
        const shaText = await readBoundedText(shaResponse, shaAbort.controller.signal, MAX_SHA256_BYTES)
        const expectedDigest = parseGatewaySha256(shaText, release.filename)
        const actualDigest = hash.digest()
        if (actualDigest.toString('hex') !== release.sha256 || !timingSafeEqual(actualDigest, expectedDigest)) {
          throw new Error(`gateway update: checksum mismatch for ${release.filename}`)
        }
      } finally {
        shaFetchRace.cleanup()
        shaAbort.cleanup()
      }

      controller.signal.throwIfAborted()
      this.assertLive()
      await rename(partPath, finalPath)
      if (controller.signal.aborted) return { phase: 'idle' }
      this.installerPath = finalPath
      this.downloaded = true
      return this.setState({ phase: 'ready', version: release.version, ...this.releaseNotesField() })
    } catch (error) {
      // The exclusive part file never reached its final name; removal is best-effort.
      try { await unlink(partPath) } catch (removal) {
        if (!(removal instanceof Error && (removal as NodeJS.ErrnoException).code === 'ENOENT')) {
          console.warn('gateway update: could not remove the partial download', removal)
        }
      }
      this.downloaded = false
      if (this.switching) return { phase: 'idle' }
      return this.setState(this.failure(error, 'download'))
    } finally {
      watchdog.stop()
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
