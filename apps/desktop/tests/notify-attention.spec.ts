/** 渲染端注意事件通知模块的行为测试：文案、静音、点击回前台、图标注意力与载荷校验。 */
import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopAttentionNotifier, parseDesktopAttentionRequest } from '../src/notify-attention.ts'
import { resolveDesktopLocale } from '../src/locale.ts'

const native = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events')
  const notices: Notice[] = []
  let showImpl: (notice: never) => void = () => {}
  class Notice extends EventEmitter {
    static isSupported = vi.fn(() => true)
    show = vi.fn(() => { showImpl(this as never) })
    close = vi.fn()
    constructor(readonly options: unknown) { super(); notices.push(this) }
  }
  return {
    notices,
    Notice,
    dock: { bounce: vi.fn(() => 17), cancelBounce: vi.fn() },
    /** 让后续所有 show 抛异常，模拟系统拒绝通知。 */
    failShow: () => { showImpl = () => { throw new Error('rejected') } },
  }
})
vi.mock('electron', () => ({ Notification: native.Notice, app: { dock: native.dock } }))

let notifier: DesktopAttentionNotifier | undefined
afterEach(() => {
  notifier?.dispose()
  notifier = undefined
  native.notices.length = 0
  vi.clearAllMocks()
  native.Notice.isSupported.mockReturnValue(true)
})

type AttentionKind = 'approval' | 'question' | 'plan-review' | 'completion'

function setup(platform: string, focused = false) {
  const window = Object.assign(new EventEmitter(), {
    focused,
    isFocused() { return this.focused },
    isDestroyed: () => false,
    flashFrame: vi.fn(),
  })
  const focus = vi.fn()
  notifier = new DesktopAttentionNotifier({
    locale: () => resolveDesktopLocale('zh'),
    focus,
    flashTarget: () => window as unknown as BrowserWindow,
    platform,
  })
  const notify = (kind: AttentionKind, sessionTitle = '修复登录'): void => {
    notifier!.notify({ kind, sessionTitle })
  }
  return { window, focus, notify }
}

it.each([
  ['approval', '等待你的批准', '修复登录：代理请求使用工具，点击返回应用处理。', false],
  ['question', '代理在等你回答', '修复登录：有提问等待你的回复，点击返回应用。', false],
  ['plan-review', '计划等待评审', '修复登录：计划已就绪，点击返回应用评审。', false],
  ['completion', '任务已完成', '修复登录：任务已结束，点击查看结果。', true],
])('渲染 %s 事件的本地化文案与静音选择', (kind, title, body, silent) => {
  const f = setup('win32')
  f.notify(kind as AttentionKind)
  expect(native.notices).toHaveLength(1)
  expect(native.notices[0]!.options).toEqual({ title, body, silent })
})

it('点击关闭通知并回到窗口前台；陈旧句柄重复点击不再触发', () => {
  const f = setup('win32')
  f.notify('approval')
  native.notices[0]!.emit('click')
  expect(f.focus).toHaveBeenCalledOnce()
  expect(native.notices[0]!.close).toHaveBeenCalledOnce()
  native.notices[0]!.emit('click')
  expect(f.focus).toHaveBeenCalledOnce()
})

it('系统拒绝通知（failed）后继续接受后续事件', () => {
  const f = setup('win32')
  f.notify('completion')
  native.notices[0]!.emit('failed')
  expect(() => { f.notify('completion') }).not.toThrow()
  expect(native.notices).toHaveLength(2)
})

it('不支持通知的平台静默降级，图标注意力保留', () => {
  const f = setup('win32')
  native.Notice.isSupported.mockReturnValue(false)
  expect(() => { f.notify('approval') }).not.toThrow()
  expect(native.notices).toHaveLength(0)
  expect(f.window.flashFrame).toHaveBeenCalledWith(true)
})

it('show 抛异常被吞掉，不中断流程', () => {
  const f = setup('win32')
  native.failShow()
  expect(() => { f.notify('approval') }).not.toThrow()
  expect(native.notices).toHaveLength(1)
  expect(() => { notifier!.dispose() }).not.toThrow()
})

it('win32 未聚焦窗口闪一次任务栏，聚焦后清除并解绑监听', () => {
  const f = setup('win32')
  f.notify('approval')
  f.notify('question')
  expect(f.window.flashFrame).toHaveBeenCalledTimes(1)
  expect(f.window.flashFrame).toHaveBeenCalledWith(true)
  f.window.emit('focus')
  expect(f.window.flashFrame).toHaveBeenLastCalledWith(false)
  expect(f.window.listenerCount('focus')).toBe(0)
})

it('darwin 弹 Dock 提示，dispose 取消弹跳', () => {
  const f = setup('darwin')
  f.notify('completion')
  expect(native.dock.bounce).toHaveBeenCalledWith('informational')
  f.window.emit('focus')
  // Dock 弹跳在获得焦点时一并清理（clearIconAttention 内部触发 cancelBounce）。
  expect(native.dock.cancelBounce).toHaveBeenCalledWith(17)
})

it('前台窗口跳过图标注意力，通知本体照弹', () => {
  const f = setup('win32', true)
  f.notify('approval')
  expect(native.notices).toHaveLength(1)
  expect(f.window.flashFrame).not.toHaveBeenCalled()
})

it('dispose 关闭全部持有的通知', () => {
  const f = setup('win32')
  f.notify('approval')
  f.notify('completion')
  notifier!.dispose()
  expect(native.notices[0]!.close).toHaveBeenCalledOnce()
  expect(native.notices[1]!.close).toHaveBeenCalledOnce()
})

// —— 错误与防御路径 ——

it('未显式注入 platform 时回退 process.platform', () => {
  const window = Object.assign(new EventEmitter(), {
    focused: false,
    isFocused() { return this.focused },
    isDestroyed: () => false,
    flashFrame: vi.fn(),
  })
  const focus = vi.fn()
  notifier = new DesktopAttentionNotifier({
    locale: () => resolveDesktopLocale('zh'),
    focus,
    flashTarget: () => window as unknown as BrowserWindow,
  })
  expect(() => { notifier!.notify({ kind: 'approval', sessionTitle: '会话' }) }).not.toThrow()
  expect(native.notices).toHaveLength(1)
  if (process.platform === 'win32') expect(window.flashFrame).toHaveBeenCalledWith(true)
})

it('非 win32/darwin 平台既不闪任务栏也不弹 Dock，通知本体照弹', () => {
  const f = setup('linux')
  f.notify('approval')
  expect(native.notices).toHaveLength(1)
  expect(f.window.flashFrame).not.toHaveBeenCalled()
  expect(native.dock.bounce).not.toHaveBeenCalled()
})

it('启动图标注意力时原生调用抛异常被吞掉', () => {
  const window = Object.assign(new EventEmitter(), {
    focused: false,
    isFocused() { return this.focused },
    isDestroyed: () => false,
    flashFrame: vi.fn(() => { throw new Error('taskbar unavailable') }),
  })
  notifier = new DesktopAttentionNotifier({
    locale: () => resolveDesktopLocale('zh'),
    focus: () => {},
    flashTarget: () => window as unknown as BrowserWindow,
    platform: 'win32',
  })
  expect(() => { notifier!.notify({ kind: 'approval', sessionTitle: '会话' }) }).not.toThrow()
  expect(native.notices).toHaveLength(1)
})

it('清除图标注意力时 flashFrame(false) 抛异常被吞掉', () => {
  const f = setup('win32')
  f.window.flashFrame.mockImplementation((value: boolean) => {
    if (!value) throw new Error('clear unavailable')
  })
  f.notify('approval')
  expect(() => { f.window.emit('focus') }).not.toThrow()
  expect(f.window.listenerCount('focus')).toBe(0)
})

it('stop 过程本身抛异常（off 失败）由 clear 的兜底 catch 吞掉', () => {
  const window = Object.assign(new EventEmitter(), {
    focused: false,
    isFocused() { return this.focused },
    isDestroyed: () => false,
    flashFrame: vi.fn(),
    off: () => { throw new Error('off failed') },
  })
  notifier = new DesktopAttentionNotifier({
    locale: () => resolveDesktopLocale('zh'),
    focus: () => {},
    flashTarget: () => window as unknown as BrowserWindow,
    platform: 'win32',
  })
  notifier.notify({ kind: 'approval', sessionTitle: '会话' })
  expect(() => { notifier!.dispose() }).not.toThrow()
})

it('closeNotification 对已关闭通知的重复调用安全（重入保护）', () => {
  const f = setup('win32')
  f.notify('approval')
  const notice = native.notices[0]!
  notice.emit('click')
  expect(notice.close).toHaveBeenCalledOnce()
  // 白盒触发已解除持有的通知再次关闭：不得再次 close 或抛出。
  const repeat = (): void => {
    (notifier as unknown as { closeNotification(n: unknown): void }).closeNotification(notice)
  }
  expect(repeat).not.toThrow()
  expect(notice.close).toHaveBeenCalledOnce()
})

it('关闭通知本体抛异常被吞掉', () => {
  const f = setup('win32')
  f.notify('approval')
  native.notices[0]!.close = vi.fn(() => { throw new Error('close rejected') })
  expect(() => { notifier!.dispose() }).not.toThrow()
})

describe('parseDesktopAttentionRequest 载荷校验', () => {
  it('接受全部四种 kind 与非空标题', () => {
    for (const kind of ['approval', 'question', 'plan-review', 'completion'] as const) {
      expect(parseDesktopAttentionRequest({ kind, sessionTitle: '会话' })).toEqual({ kind, sessionTitle: '会话' })
    }
  })
  it('拒绝非法载荷', () => {
    expect(parseDesktopAttentionRequest(undefined)).toBeUndefined()
    expect(parseDesktopAttentionRequest('approval')).toBeUndefined()
    expect(parseDesktopAttentionRequest({ kind: 'other', sessionTitle: 'x' })).toBeUndefined()
    expect(parseDesktopAttentionRequest({ kind: 'approval' })).toBeUndefined()
    expect(parseDesktopAttentionRequest({ kind: 'approval', sessionTitle: '' })).toBeUndefined()
    expect(parseDesktopAttentionRequest({ kind: 'approval', sessionTitle: 'x'.repeat(201) })).toBeUndefined()
  })
})
