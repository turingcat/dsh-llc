/** Browser entry for the Web client. */
import '@deepseek-ai/dsh-client-ui-theme/brand-font.css'
import { AppWebEntry, applyIndexInjections } from '@deepseek-ai/dsh-client-web'

interface DesktopBootGlobal {
  dshDesktopBoot?: {
    failed(message: string): Promise<void>
    ready(): Promise<{ injections: Parameters<typeof applyIndexInjections>[0]; streamBaseUrl: string }>
    log(record: { level: 'error' | 'warn' | 'info'; message: string; stack?: string; detail?: unknown }): Promise<void>
  }
}
const desktop = (globalThis as DesktopBootGlobal).dshDesktopBoot
const reportFailure = (reason: unknown): void => {
  if (desktop === undefined) throw reason
  void desktop.failed(reason instanceof Error ? reason.message : String(reason)).catch(console.error)
}

// 桌面环境注册渲染进程全局错误捕获:运行期错误转发主进程落盘;
// 浏览器环境没有该桥,保持原有行为。上报本身失败时静默,避免递归。
if (desktop !== undefined) {
  const reportLog = (level: 'error' | 'warn' | 'info', message: string, stack?: string, detail?: unknown): void => {
    const record = { level, message,
      ...(stack === undefined ? {} : { stack }), ...(detail === undefined ? {} : { detail }) }
    void desktop.log(record).catch(() => undefined)
  }
  window.addEventListener('error', (event) => {
    reportLog('error', event.message, event.error instanceof Error ? event.error.stack : undefined,
      { filename: event.filename, lineno: event.lineno, colno: event.colno })
  })
  window.addEventListener('unhandledrejection', (event) => {
    const reason: unknown = event.reason
    reportLog('error', reason instanceof Error ? reason.message : String(reason),
      reason instanceof Error ? reason.stack : undefined)
  })
}

try {
  const el = document.getElementById('root')
  if (el === null) throw new Error('web app: missing #root')
  const entry = new AppWebEntry(el)
  if (desktop !== undefined) {
    const gate = (globalThis as { __DSH_BOOT_READY__?: PromiseWithResolvers<void> }).__DSH_BOOT_READY__
    if (gate === undefined) throw new Error('desktop web: boot readiness is missing')
    void desktop.ready().then(async ({ injections, streamBaseUrl }) => {
      const transport = globalThis as { __DSH_TRANSPORT__?: { ownsHost: boolean; streamBaseUrl: string } }
      transport.__DSH_TRANSPORT__ = { ownsHost: true, streamBaseUrl }
      await applyIndexInjections(injections, src => new Promise<void>((resolve, reject) => {
        const script = document.createElement('script')
        script.src = src
        script.onload = () => { resolve() }
        script.onerror = () => { reject(new Error(`desktop web: failed to load ${src}`)) }
        document.head.append(script)
      }))
      gate.resolve()
    }).catch((error: unknown) => { gate.reject(error) })
  }
  void entry.run(desktop === undefined ? undefined : reportFailure)
} catch (reason) {
  reportFailure(reason)
}
