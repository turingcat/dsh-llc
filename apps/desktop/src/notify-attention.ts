/**
 * 渲染端上报注意事件的系统通知：等待批准 / 等待回答 / 计划评审 / 任务完成
 * 四类事件各配壳层文案，点击把主窗口带回前台。通知只做提醒，绝不承载
 * 任何授权语义；去重由渲染端边沿检测保证，主进程每个请求弹一条。
 *
 * @author logic
 * @date 2026-10-13
 */
import { app, type BrowserWindow, Notification } from 'electron'
import type { DesktopAttentionKind, DesktopAttentionRequest } from './ipc.ts'
import { formatDesktopMessage, type DesktopLocale, type DesktopMessages } from './locale.ts'

/** 渲染端可上报的事件种类；顺序即 parse 校验白名单。 */
const ATTENTION_KINDS: readonly DesktopAttentionKind[] = ['approval', 'question', 'plan-review', 'completion']

/** sessionTitle 的最大长度；超长标题截断前直接拒绝，避免异常载荷。 */
const MAX_SESSION_TITLE_LENGTH = 200

/**
 * 校验渲染端上报的注意事件载荷。
 * @param input - 渲染端经 IPC 传入的原始值。
 * @returns 合法载荷；kind 非法或标题为空/超长时返回 undefined（调用方静默忽略）。
 */
export function parseDesktopAttentionRequest(input: unknown): DesktopAttentionRequest | undefined {
  if (typeof input !== 'object' || input === null) return undefined
  const { kind, sessionTitle } = input as { kind?: unknown; sessionTitle?: unknown }
  if (typeof kind !== 'string' || !ATTENTION_KINDS.includes(kind as DesktopAttentionKind)) return undefined
  if (typeof sessionTitle !== 'string' || sessionTitle.length === 0 || sessionTitle.length > MAX_SESSION_TITLE_LENGTH) {
    return undefined
  }
  return { kind: kind as DesktopAttentionKind, sessionTitle }
}

/** 每类事件的标题文案 key 与静音选择：完成类高频出现，静音只做视觉提醒。 */
const COPY_KEYS: Readonly<Record<DesktopAttentionKind, { title: keyof DesktopMessages; body: keyof DesktopMessages; silent: boolean }>> = {
  approval: { title: 'notifyApprovalTitle', body: 'notifyApprovalBody', silent: false },
  question: { title: 'notifyQuestionTitle', body: 'notifyQuestionBody', silent: false },
  'plan-review': { title: 'notifyPlanReviewTitle', body: 'notifyPlanReviewBody', silent: false },
  completion: { title: 'notifyCompleteTitle', body: 'notifyCompleteBody', silent: true },
}

/** 主进程注入的宿主能力；全部 getter 化以便测试替身与运行期实例更替。 */
export interface DesktopAttentionOptions {
  /** 壳层文案（含语言切换后的最新值）。 */
  readonly locale: () => DesktopLocale
  /** 点击通知后的回前台动作（focusPrimaryWindow）。 */
  readonly focus: () => void
  /** 任务栏目标窗口 getter；窗口可能被销毁重建。 */
  readonly flashTarget: () => BrowserWindow | undefined
  /** 原生平台标识，可注入替身供测试。 */
  readonly platform?: string
}

/** 弹出并持有注意通知；退出时统一释放。 */
export class DesktopAttentionNotifier {
  private readonly notifications = new Set<Notification>()
  /** 图标注意力（win32 闪任务栏 / darwin Dock 弹跳）当前附着的窗口与清理动作。 */
  private stopIconAttention: (() => void) | undefined
  private readonly platform: string

  /** @param options - 宿主能力注入。 */
  constructor(private readonly options: DesktopAttentionOptions) {
    this.platform = options.platform ?? process.platform
  }

  /**
   * 弹一次系统通知；不支持通知或系统拒绝时静默降级，绝不抛出。
   * @param request - 已通过 parse 校验的注意事件。
   */
  notify(request: DesktopAttentionRequest): void {
    this.showNotification(request)
    this.startIconAttention()
  }

  /** 释放全部持有的通知与图标注意力（退出时调用）。 */
  dispose(): void {
    for (const notification of [...this.notifications]) this.closeNotification(notification)
    this.clearIconAttention()
  }

  /** 弹通知本体；文案按当前 locale 取值，{session} 用会话标题填充。 */
  private showNotification(request: DesktopAttentionRequest): void {
    try {
      if (!Notification.isSupported()) return
      const messages = this.options.locale().messages
      const copy = COPY_KEYS[request.kind]
      const notification = new Notification({
        title: messages[copy.title],
        body: formatDesktopMessage(messages[copy.body], { session: request.sessionTitle }),
        silent: copy.silent,
      })
      this.notifications.add(notification)
      notification.on('failed', () => { this.closeNotification(notification) })
      notification.once('click', () => {
        this.closeNotification(notification)
        this.options.focus()
      })
      notification.show()
    } catch (error) { console.warn('desktop notify: notification unavailable', error) }
  }

  /**
   * 窗口未聚焦时的任务栏提示：首次进入未聚焦状态时启动一次，
   * 窗口获得焦点即清除；前台窗口跳过（通知本体照弹）。
   */
  private startIconAttention(): void {
    if (this.stopIconAttention !== undefined) return
    const window = this.options.flashTarget()
    if (window === undefined || window.isDestroyed() || window.isFocused()) return
    let bounce: number | undefined
    const clear = (): void => { this.clearIconAttention() }
    try {
      if (this.platform === 'win32') window.flashFrame(true)
      if (this.platform === 'darwin') bounce = app.dock?.bounce('informational')
    } catch (error) { console.warn('desktop notify: attention unavailable', error) }
    window.on('focus', clear)
    this.stopIconAttention = () => {
      window.off('focus', clear)
      try {
        if (this.platform === 'win32' && !window.isDestroyed()) window.flashFrame(false)
        if (bounce !== undefined) app.dock?.cancelBounce(bounce)
      } catch (error) { console.warn('desktop notify: could not clear attention', error) }
    }
  }

  /** 清除图标注意力；未启动时为空操作。 */
  private clearIconAttention(): void {
    const stop = this.stopIconAttention
    this.stopIconAttention = undefined
    try { stop?.() } catch (error) { console.warn('desktop notify: could not clear attention', error) }
  }

  /** 关闭一条通知并解除持有；重复调用安全。 */
  private closeNotification(notification: Notification): void {
    if (!this.notifications.delete(notification)) return
    notification.removeAllListeners()
    try { notification.close() } catch (error) { console.warn('desktop notify: could not close notification', error) }
  }
}
