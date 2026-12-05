/**
 * 桌面日志记录的类型、脱敏与序列化。
 *
 * 所有进程(主进程、渲染进程转发、host 子进程)的日志都统一为本文件定义的
 * JSONL 记录格式;写入前必须经过脱敏,避免凭证或密钥进入磁盘与上传通道。
 * @author logic
 * @date 2026-09-24
 */

/** 日志级别;上传通道只收集 error 与 warn。 */
export type DesktopLogLevel = 'error' | 'warn' | 'info' | 'debug'

/** 一条结构化日志记录;`detail` 必须可 JSON 序列化。 */
export interface DesktopLogRecord {
  readonly time: string
  readonly level: DesktopLogLevel
  readonly source: string
  readonly pid: number
  readonly message: string
  readonly stack?: string
  readonly detail?: unknown
}

/** 需要在对象字段与文本键值对中遮蔽的敏感键名。 */
const REDACT_KEY_PATTERN = new RegExp('^(?:password|passwd|pwd|token|secret|authorization|auth|cookie|credentials?'
  + '|apikey|api[-_]?key|private[-_]?key|access[-_]?key)$', 'i')

/** 单条文本的截断上限,防止异常大对象写满磁盘。 */
const MAX_TEXT_LENGTH = 8 * 1024

/** 堆栈的截断上限。 */
const MAX_STACK_LENGTH = 16 * 1024

/** 递归脱敏的最大深度,超出后以占位符代替。 */
const MAX_REDACT_DEPTH = 4

function truncateText(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…[截断 ${String(text.length - limit)} 字符]`
}

/** 遮蔽文本中常见的 `key=value`、`key: value`、`"key":"value"` 形态的敏感值。 */
export function redactDesktopLogText(text: string): string {
  return text
    .replace(/([{,]\s*")([^"]{0,64})("\s*:\s*)"((?:[^"\\]|\\.)*)"/gu, (_whole, lead: string, key: string, colon: string) =>
      REDACT_KEY_PATTERN.test(key) ? `${lead}${key}${colon}"[REDACTED]"` : _whole)
    .replace(/\b(password|passwd|pwd|token|secret|authorization|apikey|api_key|api-key)(\s*[=:]\s*)(\S+)/gi,
      (_whole, key: string, separator: string) => `${key}${separator}[REDACTED]`)
}

/** 递归脱敏任意可序列化值;字符串先脱敏再截断。 */
export function redactDesktopLogValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_REDACT_DEPTH) return '[DEPTH]'
  if (typeof value === 'string') return truncateText(redactDesktopLogText(value), MAX_TEXT_LENGTH)
  if (typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol') return String(value)
  if (Array.isArray(value)) return value.slice(0, 32).map(item => redactDesktopLogValue(item, depth + 1))
  if (typeof value === 'object' && value !== null) {
    if (value instanceof Error) return describeDesktopError(value)
    const source = value as Readonly<Record<string, unknown>>
    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(source).slice(0, 64)) {
      result[key] = REDACT_KEY_PATTERN.test(key) ? '[REDACTED]' : redactDesktopLogValue(item, depth + 1)
    }
    return result
  }
  return value
}

/** 把未知错误收敛为脱敏后的 message 与 stack;循环引用在 JSON.stringify 阶段兜底。 */
export function describeDesktopError(error: unknown): { message: string; stack?: string } {
  if (error instanceof Error) {
    return {
      message: truncateText(redactDesktopLogText(error.message), MAX_TEXT_LENGTH),
      ...(error.stack === undefined ? {} : { stack: truncateText(redactDesktopLogText(error.stack), MAX_STACK_LENGTH) }),
    }
  }
  return { message: truncateText(redactDesktopLogText(String(error)), MAX_TEXT_LENGTH) }
}

/** 序列化一条记录为 JSONL 行(不含换行符);序列化失败时退化为纯文本行。 */
export function formatDesktopLogRecord(record: DesktopLogRecord): string {
  try {
    return JSON.stringify(record)
  } catch {
    return JSON.stringify({
      time: record.time,
      level: record.level,
      source: record.source,
      pid: record.pid,
      message: `[序列化失败] ${truncateText(record.message, MAX_TEXT_LENGTH)}`,
    })
  }
}
