/**
 * 渲染进程日志输入的校验:IPC 通道收到的是不可信结构化数据。
 *
 * 只接受 error/warn/info 三个级别、必填字符串 message、可选字符串 stack
 * 与可序列化 detail;其余一律拒绝,防止恶意页面借日志通道写任意内容。
 * @author logic
 * @date 2026-09-24
 */

/** 渲染进程允许上报的级别(不含 debug,避免高频噪音)。 */
export type DesktopRendererLogLevel = 'error' | 'warn' | 'info'

/** 通过校验后的渲染日志输入。 */
export interface DesktopRendererLogInput {
  readonly level: DesktopRendererLogLevel
  readonly message: string
  readonly stack?: string
  readonly detail?: unknown
}

/** message 的长度上限,超长直接拒绝(正常错误信息远小于该值)。 */
const MAX_MESSAGE_LENGTH = 16 * 1024

/** stack 的长度上限。 */
const MAX_STACK_LENGTH = 16 * 1024

/** 校验并收敛 IPC 载荷;不合法时返回 undefined,由主进程忽略该条。 */
export function parseDesktopRendererLogInput(value: unknown): DesktopRendererLogInput | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Readonly<Record<string, unknown>>
  const level = candidate.level
  if (level !== 'error' && level !== 'warn' && level !== 'info') return undefined
  const message = candidate.message
  if (typeof message !== 'string' || message === '' || message.length > MAX_MESSAGE_LENGTH) return undefined
  const stack = candidate.stack
  if (stack !== undefined && (typeof stack !== 'string' || stack.length > MAX_STACK_LENGTH)) return undefined
  const detail = candidate.detail
  if (detail !== undefined && (typeof detail === 'function' || typeof detail === 'symbol')) return undefined
  return { level, message, ...(stack === undefined ? {} : { stack }), ...(detail === undefined ? {} : { detail }) }
}
