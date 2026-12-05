/**
 * 最小实验：验证 Windows 上 spawn 子进程的管道 stdio（pipe/pipe/ipc）是否
 * 会拖住子进程的事件循环导致无法自然退出。诊断 2026-11-03 排空失败用。
 * @author logic
 * @date 2026-11-03
 */
import { spawn } from 'node:child_process'

const variants = [
  { name: 'pipe-pipe', stdio: ['ignore', 'pipe', 'pipe'] },
  { name: 'pipe-pipe-ipc', stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
]

const exe = process.argv[2] ?? process.execPath
const runAsNode = process.argv[2] !== undefined ? { ELECTRON_RUN_AS_NODE: '1' } : {}
console.log(`exe=${exe}`)

for (const variant of variants) {
  const started = Date.now()
  const child = spawn(exe, ['-e', `
    const handles = process._getActiveHandles()
    const names = handles.map(h => h?.constructor?.name).join(',')
    process.stderr.write('child-handles:' + names, () => {
      if (process.connected) process.disconnect()
    })
    process.exitCode = 0
  `], { stdio: variant.stdio, env: { ...process.env, ...runAsNode } })
  let stderr = ''
  child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
  const outcome = await new Promise((resolve) => {
    const kill = setTimeout(() => { child.kill(); resolve({ code: null, signal: 'TIMEOUT-9s', ms: Date.now() - started }) }, 9_000)
    child.on('exit', (code, signal) => { clearTimeout(kill); resolve({ code, signal: signal ?? null, ms: Date.now() - started }) })
  })
  console.log(`[${variant.name}] exit=${String(outcome.code)} signal=${String(outcome.signal)} elapsed=${outcome.ms}ms ${stderr.trim()}`)
}
