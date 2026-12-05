/**
 * 日志上传客户端:游标增量读取、批量 POST、失败重试与开关管理。
 *
 * 语义是 at-least-once:游标只在服务端确认(2xx)后推进,进程崩溃或网络
 * 失败都会在下一轮(或下次启动)重试;轮转造成的历史文件重发也按可重复
 * 处理。上传内容只包含 error/warn 级记录,且写入前已经过脱敏。
 * 接收端协议用 DSH_LOG_UPLOAD_URL 占位;未配置或非 http(s) 时完全不上传。
 * @author logic
 * @date 2026-09-24
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, statSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DEFAULT_DESKTOP_PRODUCT_ID } from '../desktop-manifest-config.ts'
import type { DesktopLogger } from './desktop-logger.ts'
import type { DesktopLogRecord } from './log-record.ts'

/** 一轮 flush 的结果,供测试与诊断日志使用。 */
export type DesktopLogFlushResult = 'disabled' | 'unconfigured' | 'empty' | 'sent' | 'failed'

/** 上传批大小上限(条)。 */
const MAX_RECORDS_PER_BATCH = 400

/** 单批请求体字节上限;服务端默认放行 4096KB,这里留出协议包装与余量。 */
const MAX_BATCH_BYTES = 2 * 1024 * 1024

/** 单文件单轮读取上限(字节),超大文件分多轮推进游标。 */
const MAX_BYTES_PER_SCAN = 4 * 1024 * 1024

/** 上传身份信息;服务端凭 installId 聚合同一安装的多次上报。 */
export interface DesktopLogUploadIdentity {
  readonly installId: string
  readonly appVersion: string
  readonly platform: string
  readonly arch: string
  readonly locale: string
}

/** 上传请求函数;放宽签名以同时接受全局 fetch 与 Electron net.fetch。 */
export type DesktopLogUploadFetcher = (input: string, init?: RequestInit) => Promise<Response>

function validHttpUrl(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined
  try {
    const url = new URL(value)
    return (url.protocol === 'https:' || url.protocol === 'http:') ? url.toString() : undefined
  } catch { return undefined }
}

/**
 * 解析上传地址:环境变量 `DSH_LOG_UPLOAD_URL` 优先,非法或未配置时回退显式 `fallbackUrl`,
 * 两者均未配置或非法时返回 `undefined` 并跳过上传。
 * @param environment - 进程环境变量。
 * @param fallbackUrl - 构建/清单注入的可选默认上传端点。
 * @returns 合法 HTTP(S) URL,或 `undefined`。
 */
export function resolveDesktopLogUploadUrl(environment: NodeJS.ProcessEnv, fallbackUrl?: string): string | undefined {
  return validHttpUrl(environment.DSH_LOG_UPLOAD_URL) ?? validHttpUrl(fallbackUrl)
}

/**
 * 解析上传共享密钥:环境变量 `DSH_LOG_UPLOAD_KEY` 优先,否则使用可选 `fallbackKey`。
 * @param environment - 进程环境变量。
 * @param fallbackKey - 构建/清单注入的可选默认上传密钥。
 * @returns 非空密钥,或 `undefined`。
 */
export function resolveDesktopLogUploadKey(environment: NodeJS.ProcessEnv, fallbackKey?: string): string | undefined {
  const configured = environment.DSH_LOG_UPLOAD_KEY?.trim()
  if (configured !== undefined && configured !== '') return configured
  const fallback = fallbackKey?.trim()
  return fallback !== undefined && fallback !== '' ? fallback : undefined
}

/** 安装 ID:首次生成后持久化在日志目录,卸载重装才会更换。 */
export function readOrCreateDesktopInstallId(directory: string): string {
  const path = join(directory, 'install-id.txt')
  try {
    if (existsSync(path)) {
      const existing = readFileSync(path, 'utf8').trim()
      if (existing !== '') return existing
    }
    const created = randomUUID()
    writeFileSync(path, `${created}\n`, { mode: 0o600, flush: true })
    return created
  } catch { return 'unknown-install' }
}

/** 上传开关持久化;默认开启,用户可在菜单中关闭。 */
export class DesktopLogUploadSettings {
  private constructor(readonly path: string) {}

  /** 读取开关;文件缺失或损坏时返回默认值 true。 */
  read(): boolean {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.path, 'utf8'))
      if (typeof parsed === 'object' && parsed !== null && 'enabled' in parsed
        && typeof parsed.enabled === 'boolean') {
        return parsed.enabled
      }
    } catch { /* 缺失或损坏都按默认处理 */ }
    return true
  }

  /** 写入开关;失败时静默,下一轮读取仍回退默认值。 */
  write(enabled: boolean): void {
    try { writeFileSync(this.path, `${JSON.stringify({ enabled })}\n`, { mode: 0o600, flush: true }) } catch { /* 忽略 */ }
  }

  /** 在日志目录下创建开关存储。 */
  static within(directory: string): DesktopLogUploadSettings {
    mkdirSync(directory, { recursive: true })
    return new DesktopLogUploadSettings(join(directory, 'logs-settings.json'))
  }
}

/** 游标状态:每个 JSONL 文件已确认上传到的字节偏移。 */
interface CursorState { files: Record<string, number> }

function readCursor(path: string): CursorState {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (typeof parsed === 'object' && parsed !== null && 'files' in parsed
      && typeof parsed.files === 'object' && parsed.files !== null) {
      return parsed as CursorState
    }
  } catch { /* 缺失从零开始 */ }
  return { files: {} }
}

/** 判断一行 JSONL 是否为待上传的 error/warn 记录。 */
function isUploadableLine(line: string): boolean {
  if (line === '') return false
  try {
    const record: unknown = JSON.parse(line)
    if (typeof record !== 'object' || record === null || !('level' in record)) return false
    const level = record.level
    return level === 'error' || level === 'warn'
  } catch { return false }
}

function chunk(lines: string[], maxRecords: number, maxBytes: number): string[][] {
  const batches: string[][] = []
  let current: string[] = []
  let bytes = 0
  for (const line of lines) {
    const lineBytes = Buffer.byteLength(line, 'utf8')
    // 当前批已有内容且再加入会超限(条数或字节)时切批;单条自身超限时独占一批由服务端截断。
    if (current.length > 0 && (current.length >= maxRecords || bytes + lineBytes > maxBytes)) {
      batches.push(current)
      current = []
      bytes = 0
    }
    current.push(line)
    bytes += lineBytes
  }
  if (current.length > 0) batches.push(current)
  return batches
}

/** 上传队列;构造后调用 start() 周期执行 flush。 */
export class DesktopLogUploadQueue {
  private timer: ReturnType<typeof setInterval> | undefined
  private recovering = false

  constructor(
    private readonly logger: DesktopLogger,
    private readonly identity: DesktopLogUploadIdentity,
    private readonly url: () => string | undefined,
    private readonly enabled: () => boolean,
    private readonly fetcher: DesktopLogUploadFetcher = fetch,
    private readonly uploadKey: () => string | undefined = () => undefined,
    private readonly product: string = DEFAULT_DESKTOP_PRODUCT_ID,
  ) {}

  /** 周期 flush;interval 与首次延迟都使用 unref 计时器,不阻止退出。 */
  start(intervalMillis: number, initialDelayMillis = intervalMillis): void {
    if (this.timer !== undefined) return
    const fire = (): void => { void this.flush().catch(() => undefined) }
    const initial = setTimeout(fire, initialDelayMillis)
    initial.unref()
    this.timer = setInterval(fire, intervalMillis)
    this.timer.unref()
  }

  /** 停止周期 flush;测试与关停时使用。 */
  stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  /** 执行一轮上传;所有失败都在内部消化,永不 reject。 */
  async flush(): Promise<DesktopLogFlushResult> {
    if (!this.enabled()) return 'disabled'
    const url = this.url()
    if (url === undefined) return 'unconfigured'
    const directory = this.logger.directory
    const pendingPath = join(directory, 'upload-pending.jsonl')
    const cursorPath = join(directory, 'upload-cursor.json')
    // 游标只在整轮成功后落盘;中途失败即丢弃内存进度,下轮重来(at-least-once)。
    const cursor: CursorState = { files: { ...readCursor(cursorPath).files } }
    const lines: string[] = []
    let pendingLineCount = 0
    try {
      if (existsSync(pendingPath)) {
        const pending = readFileSync(pendingPath, 'utf8').split('\n').filter(line => line !== '')
        pendingLineCount = pending.length
        lines.push(...pending)
      }
      for (const name of readdirSync(directory)) {
        if (!name.endsWith('.jsonl') || name === 'upload-pending.jsonl') continue
        const { lines: scanned, nextOffset } = this.readNewRecords(join(directory, name), cursor.files[name] ?? 0)
        if (scanned.length === 0) continue
        cursor.files[name] = nextOffset
        lines.push(...scanned)
      }
    } catch (failure) {
      this.logger.logError(failure, 'upload', '读取待上传日志失败')
      return 'failed'
    }
    if (lines.length === 0) return 'empty'
    // 全部来源合并后统一分批(条数 + 字节双上限),pending 行排在最前。
    const batches = chunk(lines, MAX_RECORDS_PER_BATCH, MAX_BATCH_BYTES)
    const lastPendingBatchIndex = pendingLineCount === 0 ? -1 : Math.ceil(pendingLineCount / MAX_RECORDS_PER_BATCH) - 1
    for (let index = 0; index < batches.length; index += 1) {
      const batch = batches[index]
      if (batch === undefined) continue
      try {
        const key = this.uploadKey()?.trim()
        const response = await this.fetcher(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(key === undefined || key === '' ? {} : { 'x-desktop-log-key': key }),
          },
          body: JSON.stringify({
            schemaVersion: 1,
            kind: `${this.product}-logs`,
            product: this.product,
            identity: this.identity,
            records: batch.map(line => JSON.parse(line) as DesktopLogRecord),
          }),
        })
        if (!response.ok) throw new Error(`upload HTTP ${String(response.status)}`)
        // 含 pending 行的最后一批成功即清空 pending 文件。
        if (index === lastPendingBatchIndex) writeFileSync(pendingPath, '', { flag: 'w', flush: true })
      } catch (failure) {
        this.recovering = true
        this.logger.logError(failure, 'upload', '日志上传失败,等待下轮重试')
        return 'failed'
      }
    }
    try {
      writeFileSync(cursorPath, `${JSON.stringify(cursor)}\n`, { mode: 0o600, flush: true })
    } catch (failure) {
      this.logger.logError(failure, 'upload', '持久化上传游标失败')
      return 'failed'
    }
    if (this.recovering) {
      this.recovering = false
      this.logger.record('info', 'upload', '日志上传恢复')
    }
    return 'sent'
  }

  /**
   * 读取一个 JSONL 文件在 offset 之后的新行;只返回 error/warn 记录。
   * 按最后一个换行符对齐,保证 offset 始终落在行边界。
   */
  private readNewRecords(path: string, offset: number): { lines: string[]; nextOffset: number } {
    let size = 0
    try { size = statSync(path).size } catch { return { lines: [], nextOffset: offset } }
    // 文件比游标短说明发生了轮转重置;从头读,宁可重发不可漏发。
    const start = size < offset ? 0 : offset
    if (size <= start) return { lines: [], nextOffset: offset }
    let handle: number | undefined
    try { handle = openSync(path, 'r') } catch { return { lines: [], nextOffset: offset } }
    try {
      const length = Math.min(size - start, MAX_BYTES_PER_SCAN)
      const buffer = Buffer.alloc(length)
      const bytesRead = readSync(handle, buffer, 0, length, start)
      const text = buffer.subarray(0, bytesRead).toString('utf8')
      const boundary = text.lastIndexOf('\n')
      if (boundary === -1) return { lines: [], nextOffset: offset }
      const lines = text.slice(0, boundary).split('\n').filter(isUploadableLine)
      return { lines, nextOffset: start + Buffer.byteLength(text.slice(0, boundary + 1), 'utf8') }
    } finally { closeSync(handle) }
  }
}
