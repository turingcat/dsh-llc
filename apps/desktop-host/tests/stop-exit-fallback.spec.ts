/**
 * stop-exit-fallback 单元测试：到期普查并自退、预算内不触发、
 * 输出失败不阻断退出、重复 arm 幂等。
 *
 * @author logic
 * @date 2026-11-03
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStopExitFallback, formatActiveHandlesCensus, HOST_STOP_EXIT_BUDGET_MS } from '../src/stop-exit-fallback.ts'

describe('stop-exit-fallback', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('emits a handle census and exits with the dispose-requested code at the budget', () => {
    const emit = vi.fn()
    const exit = vi.fn()
    createStopExitFallback(emit, exit)(HOST_STOP_EXIT_BUDGET_MS)
    vi.advanceTimersByTime(HOST_STOP_EXIT_BUDGET_MS - 1)
    expect(emit).not.toHaveBeenCalled()
    expect(exit).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(emit).toHaveBeenCalledTimes(1)
    expect(String(emit.mock.calls[0]?.[0])).toContain('exit-fallback')
    expect(exit).toHaveBeenCalledWith(0)
  })

  it('still exits when the census emit throws', () => {
    const exit = vi.fn()
    createStopExitFallback(() => { throw new Error('emit failed') }, exit)(100)
    vi.advanceTimersByTime(100)
    expect(exit).toHaveBeenCalledWith(0)
  })

  it('arms only once for repeated calls', () => {
    const emit = vi.fn()
    const exit = vi.fn()
    const arm = createStopExitFallback(emit, exit)
    arm(100)
    arm(200)
    vi.advanceTimersByTime(200)
    expect(exit).toHaveBeenCalledTimes(1)
  })

  it('reports constructor-name counts for live handles and requests', () => {
    const census = formatActiveHandlesCensus()
    expect(census).toContain('desktop host exit-fallback')
    expect(census).toMatch(/handles: .+; requests: /)
    // 普查只允许类型名与计数，不允许出现句柄对象序列化。
    expect(census).not.toContain('[object')
  })
})
