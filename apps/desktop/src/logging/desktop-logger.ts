/**
 * 桌面主进程日志器单例与进程级错误兜底。
 *
 * 初始化越早越好(main.ts 模块顶层),这样 whenReady 之前的启动失败也能落盘。
 * 所有写入失败都会降级为 console 输出,日志系统自身绝不拖垮应用。
 * @author logic
 * @date 2026-09-24
 */

import { join } from 'node:path'
import { pruneDesktopLogDirectory, DesktopJsonlLogFile } from './log-file.ts'
import { describeDesktopError, redactDesktopLogText, redactDesktopLogValue, type DesktopLogLevel, type DesktopLogRecord } from './log-record.ts'

/** 默认落盘级别;debug 记录仅在诊断时通过环境变量打开。 */
const DEFAULT_LEVEL: DesktopLogLevel = 'info'

const LEVEL_ORDER: Readonly<Record<DesktopLogLevel, number>> = { error: 0, warn: 1, info: 2, debug: 3 }

/** host 子进程 stderr 聚合缓冲的合并窗口。 */
const HOST_STDERR_FLUSH_MILLIS = 250

function resolveLevel(environment: NodeJS.ProcessEnv): DesktopLogLevel {
  const configured = environment.DSH_LOG_LEVEL
  if (configured === 'error' || configured === 'warn' || configured === 'info' || configured === 'debug') return configured
  return DEFAULT_LEVEL
}

/** 主进程统一日志器;每个 source 独立 JSONL 文件。 */
export class DesktopLogger {
  private static current: DesktopLogger | undefined
  private readonly files = new Map<string, DesktopJsonlLogFile>()
  private readonly levelValue: number
  private disabled = false
  private hostStderrBuffer = ''
  private hostStderrTimer: ReturnType<typeof setTimeout> | undefined

  private constructor(
    /** 日志根目录(userData/logs)。 */
    readonly directory: string,
    /** 应用版本,来自 app.getVersion()。 */
    readonly version: string,
    level: DesktopLogLevel,
  ) {
    this.levelValue = LEVEL_ORDER[level]
  }

  /** 幂等初始化;重复调用返回已存在的实例(目录与版本取首次值)。 */
  static initialize(directory: string, version: string, environment: NodeJS.ProcessEnv = process.env): DesktopLogger {
    DesktopLogger.current ??= new DesktopLogger(directory, version, resolveLevel(environment))
    return DesktopLogger.current
  }

  /** 取当前实例;未初始化时为 undefined,调用方需自行跳过。 */
  static get instance(): DesktopLogger | undefined { return DesktopLogger.current }

  /** 仅供测试:重置单例,让下一次 initialize 采用新的目录与级别。 */
  static resetForTest(): void { DesktopLogger.current = undefined }

  /** 当前生效的落盘级别。 */
  get level(): DesktopLogLevel {
    return (Object.keys(LEVEL_ORDER) as DesktopLogLevel[]).find(level => LEVEL_ORDER[level] === this.levelValue) ?? DEFAULT_LEVEL
  }

  /** 记录一条日志;任何磁盘错误只触发一次降级提示。 */
  record(level: DesktopLogLevel, source: string, message: string, options: { detail?: unknown; stack?: string } = {}): void {
    if (this.disabled || LEVEL_ORDER[level] > this.levelValue) return
    const record: DesktopLogRecord = {
      time: new Date().toISOString(),
      level,
      source,
      pid: process.pid,
      message: redactDesktopLogText(message),
      ...(options.detail === undefined ? {} : { detail: redactDesktopLogValue(options.detail) }),
      ...(options.stack === undefined ? {} : { stack: options.stack }),
    }
    try {
      this.fileFor(source).appendRecord(record)
    } catch (failure) {
      this.disabled = true
      console.error('desktop logging: 写入失败,后续日志仅输出到控制台', failure)
    }
  }

  /** 记录未知错误;message/stack 取自 describeDesktopError。 */
  logError(error: unknown, source: string, context?: string): void {
    const { message, stack } = describeDesktopError(error)
    this.record('error', source, context === undefined ? message : `${context}: ${message}`, stack === undefined ? {} : { stack })
  }

  /** host 子进程 stderr 片段;合并短窗口后统一落盘,避免高频小写入。 */
  hostStderrChunk(chunk: string): void {
    if (this.disabled || chunk === '') return
    this.hostStderrBuffer += chunk
    if (this.hostStderrTimer !== undefined) return
    this.hostStderrTimer = setTimeout(() => {
      this.hostStderrTimer = undefined
      const buffered = this.hostStderrBuffer
      this.hostStderrBuffer = ''
      if (buffered === '') return
      const lowered = buffered.toLowerCase()
      const level: DesktopLogLevel = lowered.includes('error') || lowered.includes('fatal') || lowered.includes('unhandled') ? 'error' : 'info'
      this.record(level, 'host-stderr', buffered.trim().slice(-16 * 1024))
    }, HOST_STDERR_FLUSH_MILLIS)
    this.hostStderrTimer.unref()
  }

  /** 启动时执行一次:目录清理。 */
  prune(): void {
    if (this.disabled) return
    try { pruneDesktopLogDirectory(this.directory) } catch { /* 清理失败不影响运行 */ }
  }

  private fileFor(source: string): DesktopJsonlLogFile {
    let file = this.files.get(source)
    if (file === undefined) {
      // source 同时用于文件名,收敛为安全字符,防止路径穿越。
      const safe = source.replace(/[^a-zA-Z0-9_-]/gu, '-')
      file = new DesktopJsonlLogFile(join(this.directory, `${safe}.jsonl`))
      this.files.set(source, file)
    }
    return file
  }
}

/**
 * 注册主进程级错误兜底:uncaughtException / unhandledRejection。
 *
 * 这里只负责落盘与控制台,不主动退出进程——致命路径仍由 reportFatal 的
 * 恢复对话框与 Electron 默认行为接管,避免与既有恢复流程冲突。
 * @author logic
 * @date 2026-09-24
 * @param logger - 已初始化的日志器。
 * @returns 便于测试而返回的卸载函数。
 */
export function installDesktopGlobalErrorHandlers(logger: DesktopLogger): () => void {
  const onUncaughtException = (error: unknown): void => { logger.logError(error, 'main', 'uncaughtException') }
  const onUnhandledRejection = (reason: unknown): void => { logger.logError(reason, 'main', 'unhandledRejection') }
  process.on('uncaughtException', onUncaughtException)
  process.on('unhandledRejection', onUnhandledRejection)
  return () => {
    process.off('uncaughtException', onUncaughtException)
    process.off('unhandledRejection', onUnhandledRejection)
  }
}
