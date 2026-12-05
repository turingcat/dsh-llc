/**
 * 手动诊断入口：按主进程的真实形态 spawn 桌面 Host（默认指向本机已安装的
 * 1.0.31），等 ready 后发 IPC shutdown，观察 dispose（ack）之后事件循环是否
 * 排空，并把拖住进程的残留句柄从普查时间线里 diff 出来。
 *
 * 用法（在仓库根执行）：
 *   pnpm exec tsx tests/host-drain-census/run-drain-census.ts [选项]
 * 选项（默认值取自 2026-11-03 本机 1.0.31 的真实 spawn 命令行）：
 *   --exe <path>          Electron 可执行文件
 *   --runtime-dir <path>  运行时包目录（app.asar\dsh）
 *   --project-dir <path>  桌面 profile 项目目录
 *   --primary-runtime <path>
 *   --pnpm <pnpm.mjs>
 *   --node-bin <dir>
 *   --shut-after-ms <n>   ready 后等多久再发 shutdown（默认 3000）
 *   --wait-ms <n>         shutdown 后观察窗口（默认 12000）
 *
 * 运行前提：先退出正在运行的 HeyBuddy（Host 的 webserver 硬编码 19388 端口，
 * 被占用时 webserver 启动失败、测不到目标路径）。census 输出默认写到
 * exts/host-drain-census/（不入库）。只读不删。
 *
 * @author logic
 * @date 2026-11-03
 */

import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const defaults = {
  exe: 'C:\\Users\\logic\\AppData\\Local\\Programs\\HeyBuddy\\HeyBuddy.exe',
  runtimeDir: 'C:\\Users\\logic\\AppData\\Local\\Programs\\HeyBuddy\\resources\\app.asar\\dsh',
  projectDir: 'C:\\Users\\logic\\.heybuddy\\profiles\\desktop',
  primaryRuntime: 'C:\\Users\\logic\\AppData\\Local\\Programs\\HeyBuddy\\resources\\runtime\\primary-runtime',
  pnpm: 'C:\\Users\\logic\\AppData\\Local\\Programs\\HeyBuddy\\resources\\runtime\\pnpm\\bin\\pnpm.mjs',
  nodeBin: 'C:\\Users\\logic\\AppData\\Local\\Programs\\HeyBuddy\\resources\\runtime\\bin',
  shutAfterMs: 3000,
  waitMs: 12_000,
}

function parseArgs(): typeof defaults & { outDir: string } {
  const options = { ...defaults, outDir: '' }
  const argv = process.argv.slice(2)
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index]?.replace(/^--/, '').replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
    const value = argv[index + 1]
    if (key === undefined || value === undefined) throw new Error(`参数不完整：${String(argv[index])}`)
    if (key === 'shutAfterMs' || key === 'waitMs') options[key] = Number(value)
    else (options as Record<string, string>)[key] = value
  }
  options.outDir = resolve(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'exts', 'host-drain-census'))
  return options
}

interface CensusFrame {
  t: number
  event: string
  handles: Record<string, number>
  requests: Record<string, number>
  code?: number
}

const options = parseArgs()
mkdirSync(options.outDir, { recursive: true })
const censusFile = join(options.outDir, 'census.jsonl')
const hostLogFile = join(options.outDir, 'host-diagnostics.jsonl')
appendFileSync(censusFile, '')
const probeUrl = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'probe.mjs')).href
const entry = join(options.runtimeDir, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js')

const startedAt = Date.now()
const child = spawn(options.exe, [
  '--expose-internals',
  '--import', probeUrl,
  entry,
  options.runtimeDir,
  options.projectDir,
  options.primaryRuntime,
  options.pnpm,
  options.nodeBin,
], {
  cwd: options.projectDir,
  env: {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    HOST_DRAIN_CENSUS_FILE: censusFile,
    DSH_DESKTOP_LOG_FILE: hostLogFile,
  },
  stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
})

let ackAt: number | undefined
let shutdownSentAt: number | undefined
let exited = false

child.stdout?.on('data', (chunk: Buffer) => process.stdout.write(`[host:stdout] ${String(chunk)}`))
child.stderr?.on('data', (chunk: Buffer) => process.stdout.write(`[host:stderr] ${String(chunk)}`))
child.on('message', (message: unknown) => {
  const type = (message as { type?: string } | null)?.type
  if (type === 'ready') {
    console.log(`[+${Date.now() - startedAt}ms] ready，${options.shutAfterMs}ms 后发送 shutdown`)
    setTimeout(() => {
      shutdownSentAt = Date.now()
      console.log(`[+${Date.now() - startedAt}ms] 发送 shutdown`)
      child.send({ type: 'shutdown' })
    }, options.shutAfterMs).unref?.()
  }
  if (type === 'shutdown-complete' && ackAt === undefined) {
    ackAt = Date.now()
    console.log(`[+${ackAt - startedAt}ms] 收到 shutdown-complete（dispose 成功）`)
  }
  if (type === 'fatal') {
    console.log(`[+${Date.now() - startedAt}ms] Host fatal：${JSON.stringify(message)}`)
  }
})
child.on('exit', (code, signal) => {
  exited = true
  const ackNote = ackAt === undefined ? '无 ack' : `ack 后 ${Date.now() - ackAt}ms`
  console.log(`[+${Date.now() - startedAt}ms] Host 退出（code=${String(code)} signal=${String(signal)}，${ackNote}）`)
})

setTimeout(() => {
  if (exited) return
  if (ackAt === undefined) {
    console.log('结论：未收到 ack（dispose 未完成）——与 stop-failed 事故签名不符，另查。')
  } else {
    console.log(`结论：ack 后 ${Date.now() - ackAt}ms 仍未退出——排空失败复现，见下方残留句柄。`)
  }
  child.kill()
}, options.shutAfterMs + options.waitMs).unref?.()

process.on('exit', () => {
  if (!exited) child.kill()
  try {
    const frames = readFileSync(censusFile, 'utf8').trim().split('\n').filter(line => line !== '')
      .map(line => JSON.parse(line) as CensusFrame)
    const ticks = frames.filter(frame => frame.event === 'tick')
    const baseline = ticks[0]
    const final = [...ticks].reverse().find(frame => ackAt === undefined || frame.t >= ackAt) ?? ticks[ticks.length - 1]
    console.log('\n==== 普查时间线摘要 ====')
    console.log(`基线帧（启动后）: handles=${JSON.stringify(baseline?.handles)} requests=${JSON.stringify(baseline?.requests)}`)
    console.log(`末帧（ack 后）  : handles=${JSON.stringify(final?.handles)} requests=${JSON.stringify(final?.requests)}`)
    const residual = Object.keys({ ...final?.handles, ...final?.requests })
      .filter(name => (final?.handles?.[name] ?? final?.requests?.[name] ?? 0) > 0)
    console.log(`\nack 后仍存活的事件循环成员（残留嫌疑，无论是否在基线中）：${residual.join(', ') || 'none'}`)
    const grown = residual.filter(name => (final?.handles?.[name] ?? final?.requests?.[name] ?? 0) > (baseline?.handles?.[name] ?? baseline?.requests?.[name] ?? 0))
    console.log(`相对基线新增/增长的：${grown.join(', ') || 'none'}`)
    console.log(`\ncensus 全文：${censusFile}`)
  } catch (error) {
    console.log(`census 解析失败：${error instanceof Error ? error.message : String(error)}`)
  }
})
