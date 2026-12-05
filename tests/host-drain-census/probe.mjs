/**
 * Host 排空普查探针：经 `node --import` 预载进真实桌面 Host 进程，每秒把
 * 事件循环句柄/请求的构造器名计数快照追加到 census 文件，并记录
 * shutdown-received / ack-sent / exit 生命周期标记（ack 探测通过包装
 * process.send 实现，不影响宿主发送行为）。
 * 探针定时器必须 unref：有常驻句柄时照常触发（正是待测条件）；无句柄时
 * 随进程自然退出，不污染测量。
 *
 * 运行前提：先退出正在运行的 HeyBuddy（Host 的 webserver 硬编码 19388 端口）。
 * 只读不删：除追加 census 文件外不写任何位置。
 *
 * @author logic
 * @date 2026-11-03
 */

const censusFile = process.env.HOST_DRAIN_CENSUS_FILE
if (censusFile === undefined) {
  throw new Error('host-drain-census probe: HOST_DRAIN_CENSUS_FILE 未设置')
}
const { appendFileSync } = await import('node:fs')

/** 构造器名 → 计数；单值异常不影响整帧。 */
function countByConstructor(values) {
  const counts = new Map()
  for (const value of values) {
    const name = value?.constructor?.name ?? 'unknown'
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return Object.fromEntries(counts)
}

/**
 * 诊断专用：Socket 类句柄的身份线索——远端端点；若与 process.stdout/stderr
 * 的底层 handle 是同一对象则直接标注 stdio 身份。仅写入本机 exts/ 下的
 * census 文件，不进产品日志，可记录端点细节。
 */
function describeSockets(values) {
  const stdoutHandle = process.stdout?._handle
  const stderrHandle = process.stderr?._handle
  const endpoints = []
  for (const value of values) {
    if (value?.constructor?.name !== 'Socket' && value?.constructor?.name !== 'TLSSocket') continue
    let identity = ''
    if (stdoutHandle !== undefined && value._handle === stdoutHandle) identity = 'stdout'
    else if (stderrHandle !== undefined && value._handle === stderrHandle) identity = 'stderr'
    try {
      const remote = `${value.remoteAddress ?? '?'}:${String(value.remotePort ?? '?')}`
      endpoints.push(identity !== '' ? `${remote}[${identity}]` : remote)
    } catch { /* 已销毁的 socket 读不到端点 */ }
  }
  return endpoints
}

function record(event, extra = {}) {
  try {
    const handles = process._getActiveHandles?.() ?? []
    const frame = {
      t: Date.now(),
      event,
      handles: countByConstructor(handles),
      sockets: describeSockets(handles),
      // 公开 API 的资源视图，与 _getActiveHandles 交叉验证是否有隐藏持有者。
      resources: process.getActiveResourcesInfo?.() ?? [],
      requests: countByConstructor(process._getActiveRequests?.() ?? []),
      liveTimers: [...liveTimers.values()].map(info => `${info.kind}(${info.delay}ms) ${info.stack}`),
      ...extra,
    }
    appendFileSync(censusFile, `${JSON.stringify(frame)}\n`)
  } catch { /* 探针失败不影响宿主 */ }
}

record('probe-loaded')

/*
 * 定时器溯源：包装 setTimeout/setInterval/clear*，记录每个存活定时器的创建
 * 调用栈（截取探针之外的前 3 帧）；普查帧附带"仍存活的定时器"清单，
 * 用于定位 dispose 后仍拖住事件循环的游离定时器出自哪段代码。
 */
const liveTimers = new Map()
const describeCaller = () => {
  const stack = String(new Error().stack ?? '')
    .split('\n')
    .filter(line => !line.includes('probe.mjs') && line.trim().startsWith('at '))
    .slice(0, 3)
    .map(line => line.trim().replace(/^at\s+/, ''))
    .join(' <- ')
  return stack
}
const originalSetTimeout = globalThis.setTimeout
const originalSetInterval = globalThis.setInterval
const originalClearTimeout = globalThis.clearTimeout
const originalClearInterval = globalThis.clearInterval
globalThis.setTimeout = (callback, delay, ...args) => {
  const info = { kind: 'timeout', delay, stack: describeCaller() }
  const wrapped = (...callArgs) => {
    const timer = liveTimerForCallback.get(wrapped)
    if (timer !== undefined) liveTimers.delete(timer)
    return callback(...callArgs)
  }
  const timer = originalSetTimeout(wrapped, delay, ...args)
  liveTimerForCallback.set(wrapped, timer)
  liveTimers.set(timer, info)
  return timer
}
globalThis.setInterval = (callback, delay, ...args) => {
  const info = { kind: 'interval', delay, stack: describeCaller() }
  const timer = originalSetInterval(callback, delay, ...args)
  liveTimers.set(timer, info)
  return timer
}
globalThis.clearTimeout = (timer, ...args) => {
  if (timer !== undefined) liveTimers.delete(timer)
  return originalClearTimeout(timer, ...args)
}
globalThis.clearInterval = (timer, ...args) => {
  if (timer !== undefined) liveTimers.delete(timer)
  return originalClearInterval(timer, ...args)
}
const liveTimerForCallback = new WeakMap()

// 与宿主自身的 message 监听共存（Node 支持多监听器），只观察不响应。
process.on('message', (message) => {
  if (message?.type === 'shutdown') record('shutdown-received')
})

const sendToParent = process.send?.bind(process)
if (sendToParent !== undefined) {
  process.send = (message, callback, ...rest) => {
    if (message?.type === 'shutdown-complete') {
      record('ack-sent')
      // 判定实验：ack 后 5s 若开关打开，unref stdio 两个句柄——
      // 若进程随即自然退出，即证明拖住事件循环的正是它们。
      if (process.env.HOST_DRAIN_CENSUS_UNREF_STDIO === '1') {
        setTimeout(() => {
          record('unref-stdio')
          process.stdout?.unref?.()
          process.stderr?.unref?.()
        }, 5000).unref?.()
      }
    }
    return sendToParent(message, callback, ...rest)
  }
}

process.on('exit', (code) => {
  try { appendFileSync(censusFile, `${JSON.stringify({ t: Date.now(), event: 'exit', code })}\n`) } catch { /* 忽略 */ }
})

const timer = setInterval(() => record('tick'), 1000)
timer.unref?.()
