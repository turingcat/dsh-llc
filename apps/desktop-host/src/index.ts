/** Launch the Desktop profile through the Web application and report its URL to Electron. */

import { delimiter, dirname, join } from 'node:path'
import { appendFileSync, mkdirSync } from 'node:fs'
import { inspect } from 'node:util'
import { loadLayeredEnv, loadProfileDirectory, reportSkippedBundles } from '@deepseek-ai/dsh-app-boot'
import { runProfile } from '@deepseek-ai/dsh/profile-boot'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import * as desktopOffice from './office.ts'

import { installDesktopUpdateTaskControl } from './update-tasks.ts'
import { installDesktopQuitInspection } from './quit-inspection.ts'
import { installPlatformSessionPublisher } from './platform-session.ts'
import { installOfficeEngineResolution } from './office-engine.ts'
import { createStopExitFallback, HOST_STOP_EXIT_BUDGET_MS } from './stop-exit-fallback.ts'

/**
 * host 进程日志:由 Electron 主进程经 DSH_DESKTOP_LOG_FILE 注入路径。
 * 脱敏正则与 apps/desktop/src/logging/log-record.ts 保持一致(独立包无法共享,修改需双侧同步)。
 * @author logic
 * @date 2026-09-24
 */
const hostLogFile = process.env.DSH_DESKTOP_LOG_FILE
const HOST_REDACT_PATTERN = /\b(password|passwd|pwd|token|secret|authorization|apikey|api_key|api-key)(\s*[=:]\s*)(\S+)/gi
const HOST_JSON_REDACT_PATTERN = new RegExp('([{,]\\s*")([^"]{0,64})("\\s*:\\s*)"'
  + '((?:[^"\\\\]|\\\\.)*)"', 'gu')
const HOST_REDACT_KEY = new RegExp('^(?:password|passwd|pwd|token|secret|authorization|auth|cookie|credentials?'
  + '|apikey|api[-_]?key|private[-_]?key|access[-_]?key)$', 'i')

function hostRedact(text: string): string {
  return text
    .replace(HOST_JSON_REDACT_PATTERN, (_whole, lead: string, key: string, colon: string) =>
      HOST_REDACT_KEY.test(key) ? `${lead}${key}${colon}"[REDACTED]"` : _whole)
    .replace(HOST_REDACT_PATTERN, (_match, key: string, separator: string) => `${key}${separator}[REDACTED]`)
}

/** JSON.stringify 对 undefined/function/symbol 返回 undefined;显式标注以通过类型与 lint。 */
function hostSafeStringify(value: unknown): string | undefined {
  try { return JSON.stringify(value) } catch { return undefined }
}

function hostSerializeArg(arg: unknown): string {
  if (typeof arg === 'string') return arg
  if (arg instanceof Error) return `${arg.message}\n${arg.stack ?? ''}`
  return hostSafeStringify(arg) ?? inspect(arg, { depth: 4 })
}

/** 追加一条 JSONL 到 host 日志文件;任何失败都静默,日志不拖垮业务。 */
function hostAppendLog(kind: 'error' | 'warn' | 'info', name: string, args: readonly unknown[], ts?: unknown): void {
  if (hostLogFile === undefined) return
  try {
    const date = ts instanceof Date ? ts : typeof ts === 'number' ? new Date(ts) : new Date()
    const message = hostRedact(args.map(hostSerializeArg).join(' ').slice(0, 8 * 1024))
    appendFileSync(hostLogFile, `${JSON.stringify({ time: date.toISOString(), level: kind, source: `host-${name}`, pid: process.pid, message })}\n`, { flush: true })
  } catch { /* 忽略 */ }
}

// 目录在模块加载时确保一次;uncaughtException 兜底也依赖它已存在。
if (hostLogFile !== undefined) {
  try { mkdirSync(dirname(hostLogFile), { recursive: true }) } catch { /* 忽略 */ }
  process.on('uncaughtException', (error: unknown) => {
    hostAppendLog('error', 'fatal', [error])
    console.error(error)
    // fail-loud:未捕获异常后进程状态不可信,记录即退出;stderr 同时进入主进程诊断环。
    process.exit(1)
  })
}

// 上游桌面版 webserver 固定端口；本版本固定为其 +1，允许两代应用在本机共存运行。
// 开发联调可用 DSH_DESKTOP_WEBSERVER_PORT 覆盖（例如同时运行安装版与 dev 版时各占一端口）；
// 安装版不带该变量，行为不变。
// @author logic
// @date 2026-11-09
const UPSTREAM_DESKTOP_WEBSERVER_PORT = 19387
const DESKTOP_WEBSERVER_PORT = Number(process.env.DSH_DESKTOP_WEBSERVER_PORT ?? UPSTREAM_DESKTOP_WEBSERVER_PORT + 1)

async function main(): Promise<void> {
  const bootStartedAt = Date.now()
  hostAppendLog('info', 'startup', [`boot-start platform=${process.platform} arch=${process.arch}`])
  const runtimeDir = process.argv[2] as string
  const projectDir = process.argv[3] as string
  process.env.DSH_BUNDLED_PRIMARY_RUNTIME = process.argv[4] ?? join(runtimeDir, '..', 'runtime', 'primary-runtime')
  installOfficeEngineResolution(runtimeDir)
  const installAnchor = join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
  const profile = loadProfileDirectory('dsh', projectDir, installAnchor)
  reportSkippedBundles('dsh', profile)
  hostAppendLog('info', 'startup', [`profile-loaded elapsedMs=${String(Date.now() - bootStartedAt)}`])
  const application = runProfile({
    environment: loadLayeredEnv('dsh'),
    profile: 'desktop',
    resolvedProfile: { profile, installAnchor },
    patchFiles: [],
    args: ['--no-open', '--port', String(DESKTOP_WEBSERVER_PORT)],
    ...(process.argv[5] === undefined ? {} : {
      packageManager: {
        command: process.execPath,
        args: ['--expose-internals', process.argv[5]],
        env: {
          ELECTRON_RUN_AS_NODE: '1',
          DSH_DESKTOP_NODE_EXECUTABLE: process.execPath,
          PATH: `${process.argv[6] ?? ''}${delimiter}${process.env.PATH ?? ''}`,
        },
      },
    }),
  })
  let stopping: Promise<void> | undefined
  const control: {
    updateTasks?: ReturnType<typeof installDesktopUpdateTaskControl>
    quitInspection?: ReturnType<typeof installDesktopQuitInspection>
  } = {}
  const send = (message: object): Promise<void> => new Promise((resolve, reject) => {
    if (!process.connected || process.send === undefined) { resolve(); return }
    process.send(message, (error) => { if (error === null) resolve(); else reject(error) })
  })
  /*
   * 停机自退兜底（2026-11-03 自动更新 stop-failed 事故的根修）：
   * 在 stop() 入口 arm 有界预算（8s < 主进程 10s 优雅窗口）。dispose 成功后
   * 事件循环若被残留句柄拖住，预算耗尽即输出句柄普查并自退——覆盖 await
   * application 无界挂死与 disconnect 触发的 stop()（主进程崩溃后防孤儿）两条盲区。
   * 普查双写：Host 日志文件 + stderr（主进程收进 host-stderr.jsonl）。
   * @author logic
   * @date 2026-11-03
   */
  const armStopExitFallback = createStopExitFallback((census) => {
    hostAppendLog('warn', 'exit-fallback', [census])
    console.error(census)
  })
  const stop = (): Promise<void> => stopping ??= (async () => {
    armStopExitFallback(HOST_STOP_EXIT_BUDGET_MS)
    // Startup failure is reported by main; shutdown only owns a tree that booted.
    const running = await application.catch(() => undefined)
    await running?.shutdown.shutdown(0)
    await send({ type: 'shutdown-complete' })
    if (process.connected) process.disconnect()
  })()
  process.on('message', (message: unknown) => {
    if (typeof message !== 'object' || message === null || !('type' in message)) return
    if (message.type === 'shutdown') { void stop(); return }
    if (message.type === 'quit-inspection') {
      if (!('requestId' in message) || !Number.isSafeInteger(message.requestId)) return
      const requestId = message.requestId
      void (async () => {
        try {
          if (stopping !== undefined || control.quitInspection === undefined) throw new Error('desktop quit: Host is unavailable')
          const inspection = await control.quitInspection()
          await send({ type: 'quit-inspection', requestId, ...inspection })
        } catch (error) {
          // The shell treats an unknown state as interruptible work and asks before quitting.
          await send({ type: 'quit-inspection', requestId, activeTasks: true, scheduledTasks: false,
            error: error instanceof Error ? error.message : String(error) })
        }
      })().catch((error: unknown) => { console.error(error) })
      return
    }
    if (message.type !== 'update-tasks' || !('requestId' in message) || !Number.isSafeInteger(message.requestId)
      || !('action' in message) || !['inspect', 'lock', 'unlock'].includes(String(message.action))) return
    void (async () => {
      try {
        if (stopping !== undefined || control.updateTasks === undefined) throw new Error('desktop update: Host is unavailable')
        const active = await control.updateTasks(message.action as 'inspect' | 'lock' | 'unlock')
        await send({ type: 'update-tasks', requestId: message.requestId, active })
      } catch (error) {
        await send({ type: 'update-tasks', requestId: message.requestId, active: true,
          error: error instanceof Error ? error.message : String(error) })
      }
    })().catch((error: unknown) => { console.error(error) })
  })
  process.once('disconnect', () => { void stop() })
  const { ctx } = await application
  hostAppendLog('info', 'startup', [`application-ready elapsedMs=${String(Date.now() - bootStartedAt)}`])
  // cordis 结构化日志落盘:exporter 只收 warn 及以上级别(数值越小越严重,default: 1 即 warn 起)。
  if (hostLogFile !== undefined) {
    ctx.logger.exporter({
      levels: { default: 1 },
      export: (message) => {
        if (message.type === 'error' || message.type === 'warn') {
          hostAppendLog(message.type, message.name, message.args, message.ts)
        }
      },
    })
  }
  control.updateTasks = installDesktopUpdateTaskControl(ctx)
  control.quitInspection = installDesktopQuitInspection(ctx)
  await ctx.plugin(desktopOffice, {
    runtimeDir,
    source: process.argv[4] ?? join(runtimeDir, '..', 'runtime', 'primary-runtime'),
    root: join(resolveDshHome(), 'dsh-runtimes', 'dsh-primary-runtime'),
  })
  hostAppendLog('info', 'startup', [`office-ready elapsedMs=${String(Date.now() - bootStartedAt)}`])
  installPlatformSessionPublisher(ctx, (session) => {
    if (process.connected) process.send?.({ type: 'platform-session', session })
  })
  const url = ctx.connection.authenticatedUrl(`http://127.0.0.1:${String(ctx.webServer.port)}`)
  if (process.connected) process.send?.({ type: 'ready', url, injections: ctx.webServer.collectIndexInjections() }, (error) => { if (error !== null) console.error(error) })
  hostAppendLog('info', 'startup', [`ready-sent elapsedMs=${String(Date.now() - bootStartedAt)}`])
}

/** Upper bound of the startup diagnostic carried over IPC; the head holds the message and stack. */
const MAX_FATAL_DIAGNOSTIC_CHARS = 64 * 1024

if (import.meta.main) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    // The shell receives the complete inspected error here, not through stderr:
    // stderr bytes and this IPC message race, and the shell reports the first
    // failure it sees.
    const diagnostic = inspect(error, { depth: 4, maxArrayLength: 50 }).slice(0, MAX_FATAL_DIAGNOSTIC_CHARS)
    if (process.connected) process.send?.({ type: 'fatal', message, diagnostic }, (error) => { if (error !== null) console.error(error) })
    console.error(error)
    process.exitCode = 1
    if (process.connected) process.disconnect()
  })
}
