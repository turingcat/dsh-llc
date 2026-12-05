/**
 * stop-exit-fallback 的 spawn 集成测试：在真实子进程里验证 unref 定时器的
 * 两条关键语义——有残留句柄时预算耗尽后普查并自退；无句柄时进程自然退出、
 * 兜底不触发（fake timers 无法覆盖 unref 的真实事件循环行为）。
 *
 * @author logic
 * @date 2026-11-03
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const tsxLoader = import.meta.resolve('tsx/esm')
const moduleUrl = new URL('../src/stop-exit-fallback.ts', import.meta.url).href

const roots: string[] = []

/** 挂起型 fixture：arm 后保留一个 ref 定时器，无兜底时进程永不退出。 */
const HANG_FIXTURE = `
const { createStopExitFallback } = await import(process.argv[2])
const { writeFileSync, appendFileSync } = await import('node:fs')
const marker = process.argv[3]
const arm = createStopExitFallback(
  (census) => { writeFileSync(marker, census); process.stderr.write(census) },
  (code) => { appendFileSync(marker, '\\nexit ' + code); process.exit(code) },
)
arm(300)
setInterval(() => {}, 60_000)
`

/** 排空型 fixture：arm 后不挂任何句柄，事件循环自然排空退出。 */
const DRAIN_FIXTURE = `
const { createStopExitFallback } = await import(process.argv[2])
const { writeFileSync } = await import('node:fs')
createStopExitFallback((census) => { writeFileSync(process.argv[3], census) })(300)
`

function writeFixture(name: string, source: string): { fixture: string; marker: string } {
  const root = mkdtempSync(join(tmpdir(), 'dsh-stop-exit-fallback-'))
  roots.push(root)
  const fixture = join(root, name)
  writeFileSync(fixture, source)
  return { fixture, marker: join(root, 'marker') }
}

/** 运行 fixture 并返回退出码与耗时；超时视为失败（fixture 挂死）。 */
function runFixture(fixture: string, marker: string): Promise<{ code: number | null; elapsedMs: number }> {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', tsxLoader, fixture, moduleUrl, marker], { stdio: ['ignore', 'ignore', 'pipe'] })
    child.on('error', reject)
    child.on('exit', code => resolve({ code, elapsedMs: Date.now() - started }))
  })
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('stop-exit-fallback spawn semantics', () => {
  it('force-exits a handle-retaining process at the budget and reports the census', async () => {
    const { fixture, marker } = writeFixture('hang.mjs', HANG_FIXTURE)
    const { code, elapsedMs } = await runFixture(fixture, marker)
    expect(code).toBe(0)
    // 预算 300ms + 启动与调度余量；远小于无兜底时的无限挂起。
    expect(elapsedMs).toBeLessThan(10_000)
    expect(existsSync(marker)).toBe(true)
    const census = readFileSync(marker, 'utf8')
    expect(census).toContain('exit-fallback')
    expect(census).toContain('handles: ')
    expect(census).toContain('exit 0')
  }, 20_000)

  it('never fires when the event loop drains naturally', async () => {
    const { fixture, marker } = writeFixture('drain.mjs', DRAIN_FIXTURE)
    const { code, elapsedMs } = await runFixture(fixture, marker)
    expect(code).toBe(0)
    expect(elapsedMs).toBeLessThan(10_000)
    expect(existsSync(marker)).toBe(false)
  }, 20_000)
})
