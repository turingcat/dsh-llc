/** 崩溃报告补报测试:文件筛选、2xx 标记、失败保留与开关语义。 */
import { describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DesktopLogUploadFetcher } from '../src/logging/log-upload.ts'
import { hasPendingCrashReports, resolveDesktopCrashUploadUrl, uploadPendingCrashReports } from '../src/logging/crash-upload.ts'

const identity = { installId: 'test-install', appVersion: '1.0.0', platform: 'win32', arch: 'x64', locale: 'zh-CN' }

function temporaryDirectory(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-crash-upload-'))
}

// 一份命名合法的崩溃文件名(与 crash-report.ts 的生成规则一致)
const crashName = 'crash-2026-10-10T11-00-00-001Z-renderer.log'

const fallbackLogUrl = 'https://collector.example.test/api/desktop/log/upload'
const fallbackKey = 'a'.repeat(64)

describe('resolveDesktopCrashUploadUrl', () => {
  it('与日志上传端点同 origin,路径指向 crash 端点;未配置或均非法时返回 undefined', () => {
    expect(resolveDesktopCrashUploadUrl({})).toBeUndefined()
    expect(resolveDesktopCrashUploadUrl({ DSH_LOG_UPLOAD_URL: 'not a url' })).toBeUndefined()
    expect(resolveDesktopCrashUploadUrl({}, fallbackLogUrl)).toBe('https://collector.example.test/api/desktop/crash/upload')
    expect(resolveDesktopCrashUploadUrl({ DSH_LOG_UPLOAD_URL: 'http://localhost:3000/api/desktop/log/upload' }, fallbackLogUrl))
      .toBe('http://localhost:3000/api/desktop/crash/upload')
    expect(resolveDesktopCrashUploadUrl({ DSH_LOG_UPLOAD_URL: 'not a url' }, fallbackLogUrl))
      .toBe('https://collector.example.test/api/desktop/crash/upload')
  })
})

describe('uploadPendingCrashReports', () => {
  it('未配置端点时返回 unconfigured 且不发送请求', async () => {
    const directory = temporaryDirectory()
    try {
      writeFileSync(join(directory, crashName), 'report\n')
      const fetcher = vi.fn<DesktopLogUploadFetcher>()
      const result = await uploadPendingCrashReports(directory, identity, () => true, {}, fetcher)
      expect(result).toBe('unconfigured')
      expect(fetcher).not.toHaveBeenCalled()
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('开关关闭时直接跳过', async () => {
    const directory = temporaryDirectory()
    try {
      writeFileSync(join(directory, crashName), 'report\n')
      const fetcher = vi.fn()
      const result = await uploadPendingCrashReports(directory, identity, () => false, {}, fetcher, { fallbackLogUrl, fallbackKey })
      expect(result).toBe('disabled')
      expect(fetcher).not.toHaveBeenCalled()
      expect(existsSync(join(directory, crashName))).toBe(true)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('上传命名合法的文件并在 2xx 后加 .uploaded 标记;其余文件不动', async () => {
    const directory = temporaryDirectory()
    try {
      writeFileSync(join(directory, crashName), 'report body\n')
      writeFileSync(join(directory, 'crash-notes.txt'), 'not a crash file\n')
      const fetcher = vi.fn<DesktopLogUploadFetcher>(async (input, init) => {
        expect(input).toContain('https://collector.example.test/api/desktop/crash/upload?')
        expect(input).toContain('source=renderer')
        expect(init?.method).toBe('POST')
        expect(new Headers(init?.headers).get('x-desktop-log-key')).toBe(fallbackKey)
        return new Response(null, { status: 200 })
      })
      const result = await uploadPendingCrashReports(directory, identity, () => true, {}, fetcher, { fallbackLogUrl, fallbackKey })
      expect(result).toBe('sent')
      expect(readdirSync(directory)).toContain(`${crashName}.uploaded`)
      expect(readdirSync(directory)).toContain('crash-notes.txt')
      expect(hasPendingCrashReports(directory)).toBe(false)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('非 2xx 不标记,本轮记为 failed 留待下次重试', async () => {
    const directory = temporaryDirectory()
    try {
      writeFileSync(join(directory, crashName), 'report body\n')
      const fetcher = vi.fn<DesktopLogUploadFetcher>(async () => new Response(null, { status: 500 }))
      const result = await uploadPendingCrashReports(directory, identity, () => true, {}, fetcher, { fallbackLogUrl, fallbackKey })
      expect(result).toBe('failed')
      expect(readdirSync(directory)).toContain(crashName)
      expect(hasPendingCrashReports(directory)).toBe(true)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('目录不存在或为空时返回 empty', async () => {
    const fetcher = vi.fn<DesktopLogUploadFetcher>()
    expect(await uploadPendingCrashReports(join(tmpdir(), 'dsh-crash-missing-dir'), identity, () => true, {}, fetcher, { fallbackLogUrl })).toBe('empty')
    const directory = temporaryDirectory()
    try {
      expect(await uploadPendingCrashReports(directory, identity, () => true, {}, fetcher, { fallbackLogUrl })).toBe('empty')
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('env URL 非法时仍走显式回退端点完成上传', async () => {
    const directory = temporaryDirectory()
    try {
      writeFileSync(join(directory, crashName), 'report\n')
      const fetcher = vi.fn<DesktopLogUploadFetcher>(async (input, init) => {
        expect(input).toContain('https://collector.example.test/api/desktop/crash/upload?')
        expect(new Headers(init?.headers).has('x-desktop-log-key')).toBe(false)
        return new Response(null, { status: 200 })
      })
      const result = await uploadPendingCrashReports(directory, identity, () => true, { DSH_LOG_UPLOAD_URL: 'not a url' }, fetcher, { fallbackLogUrl })
      expect(result).toBe('sent')
      expect(fetcher).toHaveBeenCalledTimes(1)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('超过 512KB 的文件跳过不上传也不标记,本轮记为 failed', async () => {
    const directory = temporaryDirectory()
    try {
      writeFileSync(join(directory, crashName), Buffer.alloc(512 * 1024 + 1, 0x63))
      const fetcher = vi.fn<DesktopLogUploadFetcher>()
      const result = await uploadPendingCrashReports(directory, identity, () => true, {}, fetcher, { fallbackLogUrl })
      expect(result).toBe('failed')
      expect(fetcher).not.toHaveBeenCalled()
      expect(readdirSync(directory)).toContain(crashName)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('四种来源的文件名全部识别并携带对应 source 参数;已标记 .uploaded 的文件不再处理', async () => {
    const directory = temporaryDirectory()
    try {
      const sources = ['host', 'web-boot', 'renderer', 'main'] as const
      const seen: string[] = []
      for (const source of sources) {
        writeFileSync(join(directory, `crash-2026-10-10T11-00-00-00${sources.indexOf(source) + 1}Z-${source}.log`), `body ${source}\n`)
      }
      const markedName = 'crash-2026-10-10T10-00-00-001Z-main.log.uploaded'
      writeFileSync(join(directory, markedName), 'already uploaded\n')
      const fetcher = vi.fn<DesktopLogUploadFetcher>(async (input) => {
        seen.push(new URL(input).searchParams.get('source') ?? '')
        return new Response(null, { status: 200 })
      })
      const result = await uploadPendingCrashReports(directory, identity, () => true, {}, fetcher, { fallbackLogUrl, fallbackKey })
      expect(result).toBe('sent')
      expect([...seen].sort()).toEqual([...sources].sort())
      expect(readdirSync(directory)).toContain(markedName)
      expect(readdirSync(directory)).not.toContain('crash-2026-10-10T10-00-00-001Z-main.log')
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('单个文件重命名失败不阻断其余文件:成功者标记,被阻者保留,整体记为 sent', async () => {
    const directory = temporaryDirectory()
    try {
      const blockedName = 'crash-2026-10-10T11-00-00-001Z-host.log'
      const okName = 'crash-2026-10-10T11-00-00-002Z-main.log'
      writeFileSync(join(directory, blockedName), 'blocked\n')
      writeFileSync(join(directory, okName), 'ok\n')
      // 预占标记名(目录)使 renameSync 失败,模拟目标被占用
      mkdirSync(join(directory, `${blockedName}.uploaded`))
      const fetcher = vi.fn<DesktopLogUploadFetcher>(async () => new Response(null, { status: 200 }))
      const result = await uploadPendingCrashReports(directory, identity, () => true, {}, fetcher, { fallbackLogUrl })
      expect(result).toBe('sent')
      expect(fetcher).toHaveBeenCalledTimes(2)
      expect(readdirSync(directory)).toContain(okName + '.uploaded')
      expect(existsSync(join(directory, blockedName))).toBe(true)
      expect(hasPendingCrashReports(directory)).toBe(true)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })
})
