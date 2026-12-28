import { appendFileSync, mkdirSync } from 'node:fs'
/** Launch the Desktop profile through the Web application and report its URL to Electron. */

import type { Context } from '@deepseek-ai/cordis'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { inspect, parseArgs } from 'node:util'
import { randomUUID } from 'node:crypto'
import type { PluginOperationRunId } from '@deepseek-ai/dsh-plugin-manager/diagnostic'
import { formatFatalDiagnostic, formatFatalMessage } from './fatal-diagnostic.ts'
import { credentialsDocumentFailureOf } from '@deepseek-ai/dsh-credentials-local/document-recovery'
import { loadLayeredEnv, loadProfileDirectory, reportSkippedBundles } from '@deepseek-ai/dsh-app-boot'
import { runProfile } from '@deepseek-ai/dsh/profile-boot'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import { localDragResource } from './file-drag.ts'
import * as sharedTexture from './shared-texture.ts'

import { installDesktopUpdateTaskControl } from './update-tasks.ts'
import { installDesktopQuitInspection } from './quit-inspection.ts'
import { installPlatformSessionPublisher } from './platform-session.ts'
import { installOperationDiagnostics } from './operation-diagnostics.ts'
import { DesktopAuthenticationEnd, receiveDesktopSecret } from './authentication.ts'
import * as DesktopAuthentication from '@deepseek-ai/dsh-host-authentication-desktop'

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
export function hostAppendLog(
  kind: 'error' | 'warn' | 'info',
  name: string,
  args: readonly unknown[],
  ts?: unknown,
  filePath: string | undefined = hostLogFile,
): void {
  if (filePath === undefined) return
  try {
    const date = ts instanceof Date ? ts : typeof ts === 'number' ? new Date(ts) : new Date()
    const message = hostRedact(args.map(hostSerializeArg).join(' ').slice(0, 8 * 1024))
    appendFileSync(filePath, `${JSON.stringify({ time: date.toISOString(), level: kind, source: `host-${name}`, pid: process.pid, message })}\n`, { flush: true })
  } catch { /* 忽略 */ }
}

/**
 * 将 Host 侧 warn/error 日志导出到 host.jsonl（DSH 0.3.0-rc.2 合并时遗漏了该导出器）。
 * 未注入 DSH_DESKTOP_LOG_FILE 且未传入自定义 sink 时跳过注册。
 */
export function installHostLogExporter(
  ctx: Pick<Context, 'logger'>,
  sink: (kind: 'error' | 'warn', name: string, args: readonly unknown[], ts?: unknown) => void = hostAppendLog,
): (() => Promise<void>) | undefined {
  if (hostLogFile === undefined && sink === hostAppendLog) return undefined
  return ctx.logger.exporter({
    levels: { default: 1 },
    export: (message) => {
      if (message.type === 'error' || message.type === 'warn') {
        sink(message.type, message.name, message.args, message.ts)
      }
    },
  })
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
  const runId = randomUUID() as PluginOperationRunId
  const authentication = receiveDesktopSecret(process)
  if (process.connected) process.send?.({ type: 'starting', runId }, (error) => {
    if (error !== null) authentication.dispose()
  })
  const send = (message: object): Promise<void> => new Promise((resolve, reject) => {
    if (!process.connected || process.send === undefined) { resolve(); return }
    process.send(message, (error) => { if (error === null) resolve(); else reject(error) })
  })
  let secret: string
  try {
    secret = await authentication.secret
    authentication.signal.throwIfAborted()
  } catch (error) {
    if (!(error instanceof DesktopAuthenticationEnd)) throw error
    if (error.kind === 'shutdown') await send({ type: 'shutdown-complete' })
    if (process.connected) process.disconnect()
    return
  }
  const runtimeDir = process.argv[2] as string
  const projectDir = process.argv[3] as string
  const { values, positionals: [pnpm, nodeBin] } = parseArgs({
    args: process.argv.slice(5),
    allowPositionals: true,
    options: { 'frame-receiver-path': { type: 'string' } },
  })
  const receiverPath = values['frame-receiver-path']
  if (receiverPath !== undefined && !isAbsolute(receiverPath)) throw new Error('--frame-receiver-path must be absolute')
  // Set before the launch-environment snapshot and profile evaluation; empty means the payload sits beside the runtime directory.
  process.env.DSH_PRIMARY_RUNTIME = process.argv[4] || join(runtimeDir, '..', 'runtime', 'primary-runtime')
  const installAnchor = join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
  const profile = loadProfileDirectory('dsh', projectDir, installAnchor)
  reportSkippedBundles('dsh', profile)
  const application = runProfile({
    environment: loadLayeredEnv('dsh'),
    profile: 'desktop',
    resolvedProfile: { profile, installAnchor },
    patchFiles: [],
    args: ['--no-open', '--host', '127.0.0.1', '--port', String(DESKTOP_WEBSERVER_PORT)],
    ...(pnpm === undefined ? {} : {
      packageManager: {
        command: process.execPath,
        args: ['--expose-internals', pnpm],
        env: {
          ELECTRON_RUN_AS_NODE: '1',
          DSH_DESKTOP_NODE_EXECUTABLE: process.execPath,
          PATH: `${nodeBin ?? ''}${delimiter}${process.env.PATH ?? ''}`,
        },
      },
    }),
  })
  let stopping: Promise<void> | undefined
  const dragReads = new Map<number, AbortController>()
  const dragTasks = new Set<Promise<void>>()
  const control: {
    updateTasks?: ReturnType<typeof installDesktopUpdateTaskControl>
    quitInspection?: ReturnType<typeof installDesktopQuitInspection>
  } = {}
  const armStopExitFallback = createStopExitFallback((census) => {
    hostAppendLog('warn', 'exit-fallback', [census])
    console.error(census)
  })
  const stop = (): Promise<void> => stopping ??= (async () => {
    armStopExitFallback(HOST_STOP_EXIT_BUDGET_MS)
    for (const abort of dragReads.values()) abort.abort()
    await Promise.allSettled(dragTasks)
    // Startup failure is reported by main; shutdown only owns a tree that booted.
    const running = await application.catch(() => undefined)
    await running?.shutdown.shutdown(0)
    await send({ type: 'shutdown-complete' })
    if (process.connected) process.disconnect()
    // A handle a disposed plugin left open would otherwise keep the Host alive past the shell's graceful
    // deadline; a startup failure keeps its own diagnostic exit.
    if (running !== undefined) process.exit()
  })()
  process.on('message', (message: unknown) => {
    if (typeof message !== 'object' || message === null || !('type' in message)) return
    if (message.type === 'shutdown') { void stop(); return }
    if (message.type === 'file-drag-cancel') {
      if ('requestId' in message && typeof message.requestId === 'number') dragReads.get(message.requestId)?.abort()
      return
    }
    if (message.type === 'file-drag-resource') {
      if (!('requestId' in message) || typeof message.requestId !== 'number' || !Number.isSafeInteger(message.requestId)
        || !('address' in message) || typeof message.address !== 'string') return
      const { requestId, address } = message
      const abort = new AbortController()
      dragReads.set(requestId, abort)
      const task = (async () => {
        try {
          if (stopping !== undefined) throw new Error('Host stopping')
          const { ctx } = await application
          const resource = await localDragResource(ctx, address, abort.signal)
          await send({ type: 'file-drag-resource', requestId, resource })
        } catch (error) {
          if (!abort.signal.aborted) console.error(error)
          await send({ type: 'file-drag-resource', requestId, resource: null, error: 'File drag resource unavailable' })
        } finally { dragReads.delete(requestId) }
      })().catch((error: unknown) => { console.error(error) })
      dragTasks.add(task)
      void task.finally(() => { dragTasks.delete(task) })
      return
    }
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
        const work = await control.updateTasks(message.action as 'inspect' | 'lock' | 'unlock')
        await send({ type: 'update-tasks', requestId: message.requestId, work })
      } catch (error) {
        await send({ type: 'update-tasks', requestId: message.requestId, work: null,
          error: error instanceof Error ? error.message : String(error) })
      }
    })().catch((error: unknown) => { console.error(error) })
  })
  const onAuthenticationEnd = (): void => { void stop() }
  authentication.signal.addEventListener('abort', onAuthenticationEnd, { once: true })
  if (authentication.signal.aborted) onAuthenticationEnd()
  process.once('disconnect', () => { void stop() })
  const { ctx } = await application
  const canPublish = (): boolean => stopping === undefined && process.connected && !authentication.signal.aborted
  if (!canPublish()) return
  installHostLogExporter(ctx)
  ctx.effect(() => () => {
    authentication.signal.removeEventListener('abort', onAuthenticationEnd)
    authentication.dispose()
  }, 'desktop-host: authentication channel')
  installOperationDiagnostics(ctx, record => send({ type: 'plugin-operation', record }), 32, runId)
  control.updateTasks = installDesktopUpdateTaskControl(ctx)
  control.quitInspection = installDesktopQuitInspection(ctx)
  if (receiverPath !== undefined) ctx.provide('desktopFrameReceiver', { path: receiverPath })
  await ctx.plugin(sharedTexture)
  installPlatformSessionPublisher(ctx, (session) => {
    if (process.connected) process.send?.({ type: 'platform-session', session })
  })
  await ctx.plugin(DesktopAuthentication, { readSecret: () => secret }).await()
  if (!canPublish()) return
  const admission = ctx.connection.authentication.authenticate({
    headers: { cookie: `dsh-desktop-session=${secret}` },
  })
  if ('rejection' in admission) throw new Error('Desktop authentication provider did not accept its startup credential')
  const url = `${ctx.webServer.protocol}//127.0.0.1:${String(ctx.webServer.port)}/`
  const injections = ctx.webServer.collectIndexInjections(admission.peer)
  if (!canPublish()) return
  process.send?.({ type: 'ready', url, injections }, (error) => { if (error !== null) console.error(error) })
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    const message = formatFatalMessage(error)
    // The shell receives the complete inspected error here, not through stderr:
    // stderr bytes and this IPC message race, and the shell reports the first
    // failure it sees.
    const diagnostic = formatFatalDiagnostic(error)
    // The credential store is a required startup entry, so its rejection of the document arrives here
    // inside the startup failure; the shell offers its specific recovery only when the Host names the document.
    const credentialsDocument = credentialsDocumentFailureOf(error)
    if (process.connected) {
      process.send?.(
        { type: 'fatal', message, diagnostic, ...credentialsDocument === undefined ? {} : { credentialsDocument } },
        (error) => { if (error !== null) console.error(error) },
      )
    }
    console.error(error)
    process.exitCode = 1
    if (process.connected) process.disconnect()
  })
}
