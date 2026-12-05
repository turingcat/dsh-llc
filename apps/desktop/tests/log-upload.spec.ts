/** 日志上传队列测试:游标推进、开关、地址解析、失败重试与 pending 清理。 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DesktopLogger } from '../src/logging/desktop-logger.ts'
import {
  DesktopLogUploadFetcher,
  DesktopLogUploadQueue,
  DesktopLogUploadSettings,
  readOrCreateDesktopInstallId,
  resolveDesktopLogUploadKey,
  resolveDesktopLogUploadUrl,
} from '../src/logging/log-upload.ts'

function temporaryDirectory(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-log-upload-'))
}

beforeEach(() => { DesktopLogger.resetForTest() })

function createQueue(directory: string, options: {
  fetcher?: DesktopLogUploadFetcher
  url?: () => string | undefined
  enabled?: () => boolean
  uploadKey?: () => string | undefined
  product?: string
}): { queue: DesktopLogUploadQueue; logger: DesktopLogger } {
  const logger = DesktopLogger.initialize(directory, '1.0.0', {})
  const identity = { installId: 'test-install', appVersion: '1.0.0', platform: 'test', arch: 'x64', locale: 'en' }
  const queue = new DesktopLogUploadQueue(logger, identity,
    options.url ?? (() => 'https://collector.example.test/v1/logs'),
    options.enabled ?? (() => true),
    options.fetcher ?? (vi.fn(async () => new Response(null, { status: 204 }))),
    options.uploadKey,
    options.product)
  return { queue, logger }
}

describe('resolveDesktopLogUploadUrl', () => {
  it('env 优先且只接受 http/https,未配置或非法时回退显式配置或返回 undefined', () => {
    const fallback = 'https://collector.example.test/api/desktop/log/upload'
    expect(resolveDesktopLogUploadUrl({ DSH_LOG_UPLOAD_URL: 'https://a.example/x' }, fallback)).toBe('https://a.example/x')
    expect(resolveDesktopLogUploadUrl({ DSH_LOG_UPLOAD_URL: 'http://a.example/x' }, fallback)).toBe('http://a.example/x')
    expect(resolveDesktopLogUploadUrl({ DSH_LOG_UPLOAD_URL: 'file:///etc' }, fallback)).toBe(fallback)
    expect(resolveDesktopLogUploadUrl({ DSH_LOG_UPLOAD_URL: 'not a url' }, fallback)).toBe(fallback)
    expect(resolveDesktopLogUploadUrl({}, fallback)).toBe(fallback)
    expect(resolveDesktopLogUploadUrl({})).toBeUndefined()
    expect(resolveDesktopLogUploadUrl({ DSH_LOG_UPLOAD_URL: 'file:///etc' })).toBeUndefined()
    expect(resolveDesktopLogUploadUrl({}, 'not a url')).toBeUndefined()
  })
})

describe('resolveDesktopLogUploadKey', () => {
  it('env 优先并回退显式密钥,均未配置时返回 undefined', () => {
    expect(resolveDesktopLogUploadKey({ DSH_LOG_UPLOAD_KEY: ' env-key ' }, 'fallback-key')).toBe('env-key')
    expect(resolveDesktopLogUploadKey({}, ' fallback-key ')).toBe('fallback-key')
    expect(resolveDesktopLogUploadKey({ DSH_LOG_UPLOAD_KEY: '   ' }, '   ')).toBeUndefined()
    expect(resolveDesktopLogUploadKey({})).toBeUndefined()
  })
})

describe('DesktopLogUploadSettings', () => {
  it('默认开启并可持久化关闭', () => {
    const directory = temporaryDirectory()
    try {
      const settings = DesktopLogUploadSettings.within(directory)
      expect(settings.read()).toBe(true)
      settings.write(false)
      expect(settings.read()).toBe(false)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })
})

describe('readOrCreateDesktopInstallId', () => {
  it('生成后保持稳定', () => {
    const directory = temporaryDirectory()
    try {
      const first = readOrCreateDesktopInstallId(directory)
      expect(first).toBe(readOrCreateDesktopInstallId(directory))
      expect(first).not.toBe('unknown-install')
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })
})

describe('DesktopLogUploadQueue.flush', () => {
  it('只上传 error/warn 且成功后推进游标,重复 flush 不重发', async () => {
    const directory = temporaryDirectory()
    try {
      const uploads: unknown[][] = []
      const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
        const body = typeof init?.body === 'string' ? init.body : ''
        uploads.push((JSON.parse(body) as { records: unknown[] }).records)
        return new Response(null, { status: 204 })
      })
      const { queue, logger } = createQueue(directory, { fetcher })
      logger.record('error', 'main', '错误一')
      logger.record('info', 'main', '信息不传')
      logger.record('warn', 'renderer', '警告一')
      expect(await queue.flush()).toBe('sent')
      expect(fetcher).toHaveBeenCalledTimes(1)
      expect(uploads[0]).toHaveLength(2)
      expect(await queue.flush()).toBe('empty')
      expect(fetcher).toHaveBeenCalledTimes(1)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('服务端失败时游标不推进,下轮重试成功', async () => {
    const directory = temporaryDirectory()
    try {
      const { logger } = createQueue(directory, {})
      logger.record('error', 'main', '错误一')
      let fail = true
      const fetcher = vi.fn(async () => fail ? new Response(null, { status: 500 }) : new Response(null, { status: 204 }))
      const { queue } = createQueue(directory, { fetcher })
      expect(await queue.flush()).toBe('failed')
      fail = false
      expect(await queue.flush()).toBe('sent')
      expect(fetcher).toHaveBeenCalledTimes(2)
      expect(await queue.flush()).toBe('empty')
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('开关关闭或地址 getter 为空时完全不发请求', async () => {
    const directory = temporaryDirectory()
    try {
      const { logger } = createQueue(directory, {})
      logger.record('error', 'main', '错误一')
      const fetcher = vi.fn(async () => new Response(null, { status: 204 }))
      const unconfigured = createQueue(directory, { url: () => undefined, fetcher })
      expect(await unconfigured.queue.flush()).toBe('unconfigured')
      const disabled = createQueue(directory, { enabled: () => false, fetcher })
      expect(await disabled.queue.flush()).toBe('disabled')
      expect(fetcher).not.toHaveBeenCalled()
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('仅在配置密钥时携带密钥头并按 product 标记载荷', async () => {
    const directory = temporaryDirectory()
    try {
      const { logger } = createQueue(directory, {})
      logger.record('error', 'main', '错误一')
      const captured: { headers?: unknown; body?: string }[] = []
      const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
        captured.push({ headers: init?.headers, body: typeof init?.body === 'string' ? init.body : '' })
        return new Response(null, { status: 204 })
      })
      const withKey = createQueue(directory, { fetcher, uploadKey: () => 'a'.repeat(64), product: 'example-desktop' })
      expect(await withKey.queue.flush()).toBe('sent')
      expect(fetcher.mock.calls[0]?.[0]).toBe('https://collector.example.test/v1/logs')
      const sentHeaders = captured[0]?.headers as Record<string, string> | undefined
      expect(sentHeaders?.['content-type']).toBe('application/json')
      expect(sentHeaders?.['x-desktop-log-key']).toBe('a'.repeat(64))
      expect(JSON.parse(captured[0]!.body!)).toMatchObject({ kind: 'example-desktop-logs', product: 'example-desktop' })

      logger.record('error', 'main', '错误二')
      const withoutKey = createQueue(directory, { fetcher })
      expect(await withoutKey.queue.flush()).toBe('sent')
      const plainHeaders = captured[1]?.headers as Record<string, string> | undefined
      expect(plainHeaders).not.toHaveProperty('x-desktop-log-key')
      expect(JSON.parse(captured[1]!.body!)).toMatchObject({ kind: 'deepseek-harness-desktop-logs', product: 'deepseek-harness-desktop' })
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('单批字节超限时按体积切批', async () => {
    const directory = temporaryDirectory()
    try {
      const { logger } = createQueue(directory, {})
      // 每条约 10KB,250 条约 2.5MB,超过 2MB 批上限但远小于 400 条条数上限
      const longMessage = 'x'.repeat(10 * 1024)
      for (let index = 0; index < 250; index += 1) logger.record('error', 'main', `${longMessage}${String(index)}`)
      const sizes: number[] = []
      const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
        const body = typeof init?.body === 'string' ? init.body : ''
        sizes.push(Buffer.byteLength(body, 'utf8'))
        return new Response(null, { status: 204 })
      })
      const { queue } = createQueue(directory, { fetcher })
      expect(await queue.flush()).toBe('sent')
      expect(fetcher.mock.calls.length).toBeGreaterThan(1)
      for (const size of sizes) expect(size).toBeLessThanOrEqual(3 * 1024 * 1024)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('单条超过字节上限时独占成批而不丢弃', async () => {
    const directory = temporaryDirectory()
    try {
      // logger 写入侧自带 8KB 截断,超大行直接构造 JSONL 文件模拟外部写入
      const hugeLine = JSON.stringify({ time: '2026-09-24T00:00:00.000Z', level: 'error', source: 'main', pid: 1,
        message: 'y'.repeat(2100 * 1024) })
      const normalLine = JSON.stringify({ time: '2026-09-24T00:00:01.000Z', level: 'error', source: 'main', pid: 1,
        message: '普通错误' })
      writeFileSync(join(directory, 'main.jsonl'), `${hugeLine}\n${normalLine}\n`)
      const counts: number[] = []
      const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
        const body = typeof init?.body === 'string' ? init.body : ''
        counts.push((JSON.parse(body) as { records: unknown[] }).records.length)
        return new Response(null, { status: 204 })
      })
      const { queue } = createQueue(directory, { fetcher })
      expect(await queue.flush()).toBe('sent')
      // 超大行独占一批(1 条),普通行随下一批;两条都不丢
      expect(counts).toEqual([1, 1])
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('pending 文件随成功一并清空', async () => {
    const directory = temporaryDirectory()
    try {
      const pending = join(directory, 'upload-pending.jsonl')
      writeFileSync(pending, `${JSON.stringify({ time: '2026-09-24T00:00:00.000Z', level: 'error', source: 'installer', pid: 1, message: '安装失败' })}\n`)
      const { queue } = createQueue(directory, {})
      expect(await queue.flush()).toBe('sent')
      expect(readFileSync(pending, 'utf8')).toBe('')
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('游标文件损坏时从头重传,坏 JSON 行与 info 行被跳过', async () => {
    const directory = temporaryDirectory()
    try {
      const { logger } = createQueue(directory, {})
      logger.record('error', 'main', '错误一')
      appendFileSync(join(directory, 'main.jsonl'), 'not json at all\n')
      const fetcher = vi.fn(async (_input: unknown, _init?: RequestInit) => new Response(null, { status: 204 }))
      const { queue } = createQueue(directory, { fetcher })
      logger.record('warn', 'renderer', '警告二')
      expect(await queue.flush()).toBe('sent')
      const init = fetcher.mock.calls[0]?.[1]
      const encoded = init && typeof init.body === 'string' ? init.body : ''
      const records = (JSON.parse(encoded) as { records: { level: string }[] }).records
      expect(records.map(record => record.level)).toEqual(['error', 'warn'])
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('超过批上限时拆分为多批,每批不超过上限', async () => {
    const directory = temporaryDirectory()
    try {
      const { logger } = createQueue(directory, {})
      for (let index = 0; index < 401; index += 1) logger.record('error', 'main', `错误${String(index)}`)
      const sizes: number[] = []
      const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
        const body = typeof init?.body === 'string' ? init.body : ''
        sizes.push((JSON.parse(body) as { records: unknown[] }).records.length)
        return new Response(null, { status: 204 })
      })
      const { queue } = createQueue(directory, { fetcher })
      expect(await queue.flush()).toBe('sent')
      expect(fetcher).toHaveBeenCalledTimes(2)
      expect(sizes[0]).toBe(400)
      expect(sizes[1]).toBe(1)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('文件被轮转重置(比游标短)时从头重读', async () => {
    const directory = temporaryDirectory()
    try {
      const { logger } = createQueue(directory, {})
      logger.record('error', 'main', '旧错误')
      // 手工把游标推到远超现有文件长度,模拟轮转后的新文件。
      writeFileSync(join(directory, 'upload-cursor.json'), `${JSON.stringify({ files: { 'main.jsonl': 4096 } })}\n`)
      const fetcher = vi.fn(async () => new Response(null, { status: 204 }))
      const { queue } = createQueue(directory, { fetcher })
      expect(await queue.flush()).toBe('sent')
      expect(fetcher).toHaveBeenCalledTimes(1)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('只有半行(无换行)时不推进,也不上报', async () => {
    const directory = temporaryDirectory()
    try {
      writeFileSync(join(directory, 'main.jsonl'), '{"level":"error","message":"半行')
      const fetcher = vi.fn(async () => new Response(null, { status: 204 }))
      const { queue } = createQueue(directory, { fetcher })
      expect(await queue.flush()).toBe('empty')
      expect(fetcher).not.toHaveBeenCalled()
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('读取日志目录失败时返回 failed 且不发送', async () => {
    const directory = temporaryDirectory()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { logger } = createQueue(directory, {})
      logger.record('error', 'main', '错误一')
      rmSync(directory, { recursive: true, force: true })
      const fetcher = vi.fn(async () => new Response(null, { status: 204 }))
      const { queue } = createQueue(directory, { fetcher })
      expect(await queue.flush()).toBe('failed')
      expect(fetcher).not.toHaveBeenCalled()
    } finally { errorSpy.mockRestore(); rmSync(directory, { recursive: true, force: true }) }
  })

  it('start 后按周期触发,stop 后停止', async () => {
    vi.useFakeTimers()
    try {
      const directory = temporaryDirectory()
      const { logger } = createQueue(directory, {})
      logger.record('error', 'main', '错误一')
      const fetcher = vi.fn(async () => new Response(null, { status: 204 }))
      const { queue } = createQueue(directory, { fetcher })
      queue.start(5 * 60_000, 30_000)
      await vi.advanceTimersByTimeAsync(29_999)
      expect(fetcher).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(fetcher).toHaveBeenCalledTimes(1)
      queue.stop()
      await vi.advanceTimersByTimeAsync(20 * 60_000)
      expect(fetcher).toHaveBeenCalledTimes(1)
      rmSync(directory, { recursive: true, force: true })
    } finally { vi.useRealTimers() }
  })
})

describe('readOrCreateDesktopInstallId 损坏恢复', () => {
  it('空内容文件被重新生成', () => {
    const directory = temporaryDirectory()
    try {
      writeFileSync(join(directory, 'install-id.txt'), '   \n')
      const regenerated = readOrCreateDesktopInstallId(directory)
      expect(regenerated).not.toBe('')
      expect(readOrCreateDesktopInstallId(directory)).toBe(regenerated)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })
})
