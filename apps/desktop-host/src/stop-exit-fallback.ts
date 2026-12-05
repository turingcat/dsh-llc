/**
 * 桌面 Host 停机路径的有界自退兜底：dispose 成功后 Host 只设置 exitCode、
 * 依赖事件循环自然排空退出（apps/cli/src/process-shutdown.ts 的上游刻意设计，
 * 规避 nodejs/node#56645 的 Windows libuv 断言）。但 dispose 未回收的常驻句柄
 * 会让进程无限期滞留——Windows 上主进程的 SIGTERM 等价 TerminateProcess，
 * Host 无法自救，自动更新的"安全停止任务"步骤因此必败（2026-11-03 事故）。
 * 本模块在 stop() 入口 arm 一个 unref 定时器：预算内自然退出则定时器随进程
 * 消亡、完全无感；到点仍存活则输出句柄普查后以 dispose 请求的退出码自退。
 * 语义等同上游决策笔记认可的外部信号强杀，只是由 Host 自己执行、留足排空窗口。
 *
 * @author logic
 * @date 2026-11-03
 * @module @deepseek-ai/dsh-desktop-host/stop-exit-fallback
 */

/** stop() 入口到强制自退的总预算；须小于主进程 stop() 的 10s 优雅窗口。 */
export const HOST_STOP_EXIT_BUDGET_MS = 8_000

/** 句柄普查文本上限（字符）：stderr 会进入主进程诊断环且 UI 可展开，只放类型名与计数。 */
const CENSUS_MAX_CHARS = 4_096

/** 内部诊断 API 的最小类型面；缺席时普查降级，不影响退出。 */
type InternalsReportingProcess = NodeJS.Process & {
  _getActiveHandles?: () => object[]
  _getActiveRequests?: () => object[]
}

/**
 * 按 `Set` 内的构造器名聚合计数。
 * @param values - 句柄或请求对象集合。
 * @returns `名称(计数)` 片段数组。
 */
function countByConstructor(values: readonly object[]): string[] {
  const counts = new Map<string, number>()
  for (const value of values) {
    const name = value.constructor?.name ?? 'unknown'
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return [...counts.entries()].map(([name, count]) => `${name}(${count})`)
}

/**
 * 汇总当前事件循环残留的句柄/请求为一段单行普查文本（仅构造器名与计数，
 * 不含端点、句柄细节等可能携带凭据的信息），超长时截断到 {@link CENSUS_MAX_CHARS}。
 * @returns 普查文本；内部 API 缺失时返回降级说明。
 */
export function formatActiveHandlesCensus(): string {
  const reporting = process as InternalsReportingProcess
  try {
    const handles = countByConstructor(reporting._getActiveHandles?.() ?? [])
    const requests = countByConstructor(reporting._getActiveRequests?.() ?? [])
    const census = `desktop host exit-fallback: 事件循环未在预算内排空，残留 handles: ${handles.join(', ') || 'none'}; requests: ${requests.join(', ') || 'none'}`
    return census.length <= CENSUS_MAX_CHARS ? census : `${census.slice(0, CENSUS_MAX_CHARS)}…[截断]`
  } catch (error) {
    return `desktop host exit-fallback: 事件循环未在预算内排空，句柄普查不可用（${error instanceof Error ? error.message : String(error)}）`
  }
}

/**
 * 创建一次性自退兜底。
 * @param emit - 预算耗尽时输出普查文本（落 Host 日志与 stderr 双通道由调用方决定）。
 * @param exit - 强制退出函数，默认 `process.exit`；测试可注入。
 * @returns arm 函数：给定预算（毫秒）武装定时器，重复调用幂等。定时器 unref——
 *   事件循环已排空时进程自然退出、定时器随之消亡；仍被残留句柄拖住时定时器照常触发。
 */
export function createStopExitFallback(
  emit: (census: string) => void,
  exit: (code: number) => void = (code) => { process.exit(code) },
): (budgetMs: number) => void {
  let armed = false
  return (budgetMs: number): void => {
    if (armed) return
    armed = true
    const timer = setTimeout(() => {
      // 普查与输出任何失败都不阻断退出：兜底的唯一职责是让进程在预算内有终点。
      let census: string
      try {
        census = formatActiveHandlesCensus()
      } catch {
        census = 'desktop host exit-fallback: 事件循环未在预算内排空'
      }
      try {
        emit(census)
      } catch { /* 输出失败不阻断退出 */ }
      exit(0)
    }, budgetMs)
    timer.unref()
  }
}
