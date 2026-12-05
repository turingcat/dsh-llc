/** 日志核心模块测试:脱敏、轮转、级别控制、渲染输入校验与安装器日志导入。 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DesktopJsonlLogFile, pruneDesktopLogDirectory } from '../src/logging/log-file.ts'
import { describeDesktopError, formatDesktopLogRecord, redactDesktopLogText, redactDesktopLogValue } from '../src/logging/log-record.ts'
import { DesktopLogger, installDesktopGlobalErrorHandlers } from '../src/logging/desktop-logger.ts'
import { parseDesktopRendererLogInput } from '../src/logging/renderer-log-input.ts'
import { importDesktopInstallerLogs, readDesktopInstallerLogText } from '../src/logging/installer-log.ts'
import { collectDesktopDiagnostics, writeDesktopDiagnosticsFile } from '../src/logging/diagnostics-export.ts'

function temporaryDirectory(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-logging-'))
}

beforeEach(() => { DesktopLogger.resetForTest() })

describe('redactDesktopLogText', () => {
  it('遮蔽常见键值对形态的敏感值', () => {
    expect(redactDesktopLogText('login ok token=abc123 user=bob')).toBe('login ok token=[REDACTED] user=bob')
    expect(redactDesktopLogText('password: hunter2')).toBe('password: [REDACTED]')
  })

  it('遮蔽 JSON 形态的敏感值并保留普通字段', () => {
    const redacted = redactDesktopLogText('{"password":"hunter2","name":"bob"}')
    expect(redacted).toContain('"password":"[REDACTED]"')
    expect(redacted).toContain('"name":"bob"')
  })
})

describe('redactDesktopLogValue', () => {
  it('递归遮蔽对象敏感键并截断超长字符串', () => {
    const redacted = redactDesktopLogValue({ token: 'abc', nested: { apiKey: 'x', ok: 1 } }) as Record<string, unknown>
    expect(redacted.token).toBe('[REDACTED]')
    expect((redacted.nested as Record<string, unknown>).apiKey).toBe('[REDACTED]')
    expect((redacted.nested as Record<string, unknown>).ok).toBe(1)
    const long = redactDesktopLogValue('x'.repeat(20 * 1024)) as string
    expect(long.length).toBeLessThan(10 * 1024)
  })

  it('超过最大深度后以占位符代替,循环引用不会栈溢出', () => {
    const deep: Record<string, unknown> = {}
    let cursor: Record<string, unknown> = deep
    for (let index = 0; index < 10; index += 1) {
      cursor.child = {}
      cursor = cursor.child as Record<string, unknown>
    }
    expect(JSON.stringify(redactDesktopLogValue(deep))).toContain('[DEPTH]')
    const circular: Record<string, unknown> = { name: 'self' }
    circular.self = circular
    const redacted = redactDesktopLogValue(circular) as Record<string, unknown>
    expect(redacted.name).toBe('self')
    // 深度限制在若干层后截断,既不栈溢出也不再展开。
    expect(JSON.stringify(redacted)).toContain('[DEPTH]')
  })

  it('bigint 与 symbol 转字符串,超长数组与超多键被截断', () => {
    expect(redactDesktopLogValue(10n)).toBe('10')
    expect(redactDesktopLogValue(Symbol.for('标记'))).toContain('标记')
    const array = redactDesktopLogValue(Array.from({ length: 40 }, (_v, index) => index)) as unknown[]
    expect(array).toHaveLength(32)
    const many: Record<string, unknown> = {}
    for (let index = 0; index < 80; index += 1) many[`k${String(index)}`] = index
    expect(Object.keys(redactDesktopLogValue(many) as Record<string, unknown>)).toHaveLength(64)
  })
})

describe('formatDesktopLogRecord', () => {
  it('detail 无法序列化时退化为纯文本行而不抛出', () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const line = formatDesktopLogRecord({ time: '2026-09-24T00:00:00.000Z', level: 'error', source: 'main', pid: 1,
      message: 'boom', detail: circular })
    const parsed = JSON.parse(line) as { message: string; level: string }
    expect(parsed.message).toContain('[序列化失败]')
    expect(parsed.message).toContain('boom')
    expect(parsed.level).toBe('error')
  })
})

describe('describeDesktopError', () => {
  it('保留 message 与 stack', () => {
    const error = new Error('boom')
    const described = describeDesktopError(error)
    expect(described.message).toBe('boom')
    expect(described.stack).toContain('boom')
  })
})

describe('DesktopJsonlLogFile', () => {
  it('超限后轮转并保留历史文件', () => {
    const directory = temporaryDirectory()
    try {
      const file = new DesktopJsonlLogFile(join(directory, 'main.jsonl'), { maxFileBytes: 64, maxHistoryFiles: 2 })
      for (let index = 0; index < 40; index += 1) file.appendLine(`{"i":${String(index)}}`)
      const names = readdirSync(directory).sort()
      expect(names).toEqual(['main-1.jsonl', 'main-2.jsonl', 'main.jsonl'])
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })
})

describe('pruneDesktopLogDirectory', () => {
  it('超份数的安装器日志被优先清理,活动文件保留', () => {
    const directory = temporaryDirectory()
    try {
      for (let index = 0; index < 12; index += 1) writeFileSync(join(directory, `installer-${String(index)}.log`), 'x')
      writeFileSync(join(directory, 'main.jsonl'), 'x')
      pruneDesktopLogDirectory(directory, 64 * 1024 * 1024)
      const names = readdirSync(directory)
      expect(names.filter(name => name.startsWith('installer-'))).toHaveLength(10)
      expect(names).toContain('main.jsonl')
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })
})

describe('DesktopLogger', () => {
  it('按级别过滤并写入对应 source 文件', () => {
    const directory = temporaryDirectory()
    try {
      const logger = DesktopLogger.initialize(directory, '1.0.0', { DSH_LOG_LEVEL: 'info' })
      expect(logger.level).toBe('info')
      logger.record('error', 'main', '错误A')
      logger.record('debug', 'main', '调试不落盘')
      const lines = readFileSync(join(directory, 'main.jsonl'), 'utf8').trim().split('\n')
      expect(lines).toHaveLength(1)
      const parsed = JSON.parse(lines[0] ?? '') as { level: string; message: string }
      expect(parsed.level).toBe('error')
      expect(parsed.message).toBe('错误A')
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('logError 带上下文与无堆栈错误均可记录', () => {
    const directory = temporaryDirectory()
    try {
      const logger = DesktopLogger.initialize(directory, '1.0.0', {})
      logger.logError(new Error('有堆栈'), 'main', '上下文一')
      const bare = new Error('无堆栈')
      delete bare.stack
      logger.logError(bare, 'main')
      const lines = readFileSync(join(directory, 'main.jsonl'), 'utf8').trim().split('\n')
      expect(lines).toHaveLength(2)
      const first = JSON.parse(lines[0] ?? '') as { message: string; stack?: string }
      const second = JSON.parse(lines[1] ?? '') as { message: string; stack?: string }
      expect(first.message).toBe('上下文一: 有堆栈')
      expect(first.stack).toContain('Error')
      expect(second.message).toBe('无堆栈')
      expect(second.stack).toBeUndefined()
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })
})

describe('parseDesktopRendererLogInput', () => {
  it('接受合法载荷并拒绝非法字段', () => {
    expect(parseDesktopRendererLogInput({ level: 'error', message: 'x' }))?.toEqual({ level: 'error', message: 'x' })
    expect(parseDesktopRendererLogInput({ level: 'debug', message: 'x' })).toBeUndefined()
    expect(parseDesktopRendererLogInput({ level: 'error' })).toBeUndefined()
    expect(parseDesktopRendererLogInput('noise')).toBeUndefined()
    expect(parseDesktopRendererLogInput({ level: 'info', message: 'x', stack: 5 })).toBeUndefined()
  })
})

describe('importDesktopInstallerLogs', () => {
  it('导入 UTF-16LE 安装器日志中的 ERROR/WARN 行并跳过 INFO', () => {
    const directory = temporaryDirectory()
    try {
      const content = '[20260924153000] ERROR extract failed with exit code 2\r\n[20260924153001] INFO installer started\r\n[20260924153002] WARN disk low\r\n'
      writeFileSync(join(directory, 'installer-20260924-153000.log'), `﻿${content}`, 'utf16le')
      const imported = importDesktopInstallerLogs(directory, 4242)
      expect(imported).toBe(2)
      const pending = readFileSync(join(directory, 'upload-pending.jsonl'), 'utf8').trim().split('\n')
      const levels = pending.map(line => (JSON.parse(line) as { level: string; source: string; pid: number }).level)
      expect(levels).toEqual(['error', 'warn'])
      const first = JSON.parse(pending[0] ?? '') as { time: string; source: string; pid: number }
      expect(first.source).toBe('installer')
      expect(first.pid).toBe(4242)
      // 时间按本地时区往返验证,不依赖运行机器的时区设定。
      const roundTrip = new Date(first.time)
      expect(roundTrip.getFullYear()).toBe(2026)
      expect(roundTrip.getMonth()).toBe(8)
      expect(roundTrip.getDate()).toBe(24)
      expect(roundTrip.getHours()).toBe(15)
      // 已导入过的文件(时间戳未再更新)不会重复导入。
      expect(importDesktopInstallerLogs(directory, 4242)).toBe(0)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('无 BOM 的 UTF-8 安装器日志同样可导入,格式不符的行被跳过', () => {
    const directory = temporaryDirectory()
    try {
      const content = '[20260924080101] ERROR plain utf8 failure\n[bad line without pattern]\n'
      writeFileSync(join(directory, 'installer-utf8.log'), content, 'utf8')
      expect(importDesktopInstallerLogs(directory, 1)).toBe(1)
      const pending = readFileSync(join(directory, 'upload-pending.jsonl'), 'utf8').trim().split('\n')
      expect(pending).toHaveLength(1)
      expect((JSON.parse(pending[0] ?? '') as { message: string }).message).toBe('plain utf8 failure')
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('时间字段非法时回退为当前时间而不是抛出', () => {
    const directory = temporaryDirectory()
    try {
      // 13 月不存在:行格式匹配但日期非法,导入不失败且 time 是合法 ISO。
      writeFileSync(join(directory, 'installer-badtime.log'), '﻿[20261332259999] ERROR bad time\r\n', 'utf16le')
      expect(importDesktopInstallerLogs(directory, 1)).toBe(1)
      const first = JSON.parse(readFileSync(join(directory, 'upload-pending.jsonl'), 'utf8').split('\n')[0] ?? '') as { time: string }
      expect(Number.isNaN(Date.parse(first.time))).toBe(false)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('目录不存在时导入 0 条且不抛出', () => {
    expect(importDesktopInstallerLogs(join(tmpdir(), `missing-${String(Date.now())}`), 1)).toBe(0)
  })
})

describe('readDesktopInstallerLogText', () => {
  it('返回解码文本;文件缺失或不可读时返回空串', () => {
    const directory = temporaryDirectory()
    try {
      writeFileSync(join(directory, 'installer-a.log'), '﻿[20260924080000] ERROR x\r\n', 'utf16le')
      expect(readDesktopInstallerLogText(join(directory, 'installer-a.log'))).toContain('ERROR x')
      expect(readDesktopInstallerLogText(join(directory, 'missing.log'))).toBe('')
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })
})

describe('DesktopJsonlLogFile.appendLine', () => {
  it('空行不产生写入', () => {
    const directory = temporaryDirectory()
    try {
      const file = new DesktopJsonlLogFile(join(directory, 'main.jsonl'))
      file.appendLine('')
      expect(readdirSync(directory)).toEqual([])
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })
})

describe('pruneDesktopLogDirectory 总量裁剪', () => {
  it('总量超限时从最老的非安装器文件开始删除', () => {
    const directory = temporaryDirectory()
    try {
      const oldPath = join(directory, 'old-extra.log')
      const newPath = join(directory, 'new-extra.log')
      writeFileSync(oldPath, 'x'.repeat(1200))
      writeFileSync(newPath, 'x'.repeat(1200))
      // 同毫秒创建会 mtime 平局;显式把 old 拨回一分钟前保证顺序确定。
      const earlier = new Date(Date.now() - 60_000)
      utimesSync(oldPath, earlier, earlier)
      writeFileSync(join(directory, 'main.jsonl'), 'x')
      pruneDesktopLogDirectory(directory, 2048)
      const names = readdirSync(directory).sort()
      // 最老的 old-extra 被删,new-extra 与活动文件保留。
      expect(names).toEqual(['main.jsonl', 'new-extra.log'])
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('同名目录与不可统计的条目被跳过,不影响裁剪', () => {
    const directory = temporaryDirectory()
    try {
      mkdirSync(join(directory, 'installer-dir.log'))
      writeFileSync(join(directory, 'big-extra.log'), 'x'.repeat(2048))
      writeFileSync(join(directory, 'main.jsonl'), 'x')
      pruneDesktopLogDirectory(directory, 1024)
      const names = readdirSync(directory).sort()
      expect(names).toContain('installer-dir.log')
      expect(names).not.toContain('big-extra.log')
      expect(names).toContain('main.jsonl')
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })
})

describe('DesktopLogger 单例与降级', () => {
  it('initialize 幂等,重复调用返回同一实例', () => {
    const first = DesktopLogger.initialize(temporaryDirectory(), '1.0.0', {})
    const second = DesktopLogger.initialize(temporaryDirectory(), '2.0.0', {})
    expect(second).toBe(first)
    rmSync(first.directory, { recursive: true, force: true })
    rmSync(second.directory, { recursive: true, force: true })
  })

  it('source 中的路径字符被清洗,防止写出日志目录', () => {
    const directory = temporaryDirectory()
    try {
      const logger = DesktopLogger.initialize(directory, '1.0.0', {})
      logger.record('error', 'a/../evil', '消息')
      expect(readdirSync(directory)).toEqual(['a----evil.jsonl'])
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('目录不可创建时降级为仅控制台,后续记录不再抛出', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const logger = DesktopLogger.initialize(`${temporaryDirectory()}\0`, '1.0.0', {})
      expect(() => { logger.record('error', 'main', '第一次失败') }).not.toThrow()
      expect(() => { logger.record('error', 'main', '第二次静默') }).not.toThrow()
      expect(errorSpy).toHaveBeenCalledTimes(1)
    } finally { errorSpy.mockRestore() }
  })
})

describe('DesktopLogger.hostStderrChunk', () => {
  it('缓冲窗口内合并片段,含错误关键词记 error,普通输出记 info', async () => {
    vi.useFakeTimers()
    try {
      const directory = temporaryDirectory()
      const logger = DesktopLogger.initialize(directory, '1.0.0', {})
      logger.hostStderrChunk('worker ')
      logger.hostStderrChunk('started')
      await vi.advanceTimersByTimeAsync(300)
      logger.hostStderrChunk('\nfatal: boom')
      await vi.advanceTimersByTimeAsync(300)
      const lines = readFileSync(join(directory, 'host-stderr.jsonl'), 'utf8').trim().split('\n')
      expect(lines).toHaveLength(2)
      const first = JSON.parse(lines[0] ?? '') as { level: string; message: string }
      const second = JSON.parse(lines[1] ?? '') as { level: string; message: string }
      expect(first.level).toBe('info')
      expect(first.message).toBe('worker started')
      expect(second.level).toBe('error')
      expect(second.message).toContain('fatal: boom')
      rmSync(directory, { recursive: true, force: true })
    } finally { vi.useRealTimers() }
  })

  it('空片段不触发定时器,超长片段截断到上限', async () => {
    vi.useFakeTimers()
    try {
      const directory = temporaryDirectory()
      const logger = DesktopLogger.initialize(directory, '1.0.0', {})
      logger.hostStderrChunk('')
      await vi.advanceTimersByTimeAsync(300)
      expect(readdirSync(directory)).toEqual([])
      logger.hostStderrChunk('e'.repeat(40 * 1024))
      await vi.advanceTimersByTimeAsync(300)
      const first = JSON.parse(readFileSync(join(directory, 'host-stderr.jsonl'), 'utf8').split('\n')[0] ?? '') as { message: string }
      expect(first.message.length).toBeLessThanOrEqual(16 * 1024)
      rmSync(directory, { recursive: true, force: true })
    } finally { vi.useRealTimers() }
  })
})

describe('installDesktopGlobalErrorHandlers', () => {
  it('uncaughtException 与 unhandledRejection 落盘,卸载后停止记录', () => {
    const directory = temporaryDirectory()
    const logger = DesktopLogger.initialize(directory, '1.0.0', {})
    const teardown = installDesktopGlobalErrorHandlers(logger)
    try {
      process.emit('uncaughtException', new Error('同步异常A'))
      process.emit('unhandledRejection', new Error('未处理拒绝B'), Promise.resolve())
      const lines = readFileSync(join(directory, 'main.jsonl'), 'utf8').trim().split('\n')
      expect(lines).toHaveLength(2)
      expect(lines[0]).toContain('uncaughtException')
      expect(lines[0]).toContain('同步异常A')
      expect(lines[1]).toContain('unhandledRejection')
      expect(lines[1]).toContain('未处理拒绝B')
    } finally { teardown() }
    // 卸载后手动 emit 需要临时兜底监听,否则 Node 视为未捕获异常使测试进程崩溃。
    const sink = (): void => {}
    process.on('uncaughtException', sink)
    try { process.emit('uncaughtException', new Error('卸载后C')) } finally { process.off('uncaughtException', sink) }
    expect(readFileSync(join(directory, 'main.jsonl'), 'utf8').trim().split('\n')).toHaveLength(2)
    rmSync(directory, { recursive: true, force: true })
  })
})

describe('parseDesktopRendererLogInput 边界', () => {
  it('空消息与超长载荷被拒绝,合法 stack 与 detail 保留', () => {
    expect(parseDesktopRendererLogInput({ level: 'info', message: '' })).toBeUndefined()
    expect(parseDesktopRendererLogInput({ level: 'info', message: 'x'.repeat(17 * 1024) })).toBeUndefined()
    expect(parseDesktopRendererLogInput({ level: 'warn', message: 'ok', stack: 's'.repeat(17 * 1024) })).toBeUndefined()
    expect(parseDesktopRendererLogInput({ level: 'warn', message: 'ok', stack: 'at frame', detail: { code: 7 } }))
      ?.toEqual({ level: 'warn', message: 'ok', stack: 'at frame', detail: { code: 7 } })
  })
})

describe('diagnostics-export', () => {
  it('汇总环境与日志内容,跳过状态文件', () => {
    const directory = temporaryDirectory()
    try {
      const logger = DesktopLogger.initialize(directory, '1.0.0', {})
      logger.record('error', 'main', '诊断样例错误')
      writeFileSync(join(directory, 'upload-cursor.json'), '{"files":{}}')
      writeFileSync(join(directory, 'installer-x.log'), '﻿[20260924080000] ERROR 安装错误\r\n', 'utf16le')
      const text = collectDesktopDiagnostics(logger, {
        appVersion: '1.0.0', electronVersion: '44', chromeVersion: '1', nodeVersion: '22',
        platform: 'win32', arch: 'x64', installId: 'diag-install', locale: 'zh-CN',
      })
      expect(text).toContain('应用版本: 1.0.0')
      expect(text).toContain('安装 ID: diag-install')
      expect(text).toContain('诊断样例错误')
      expect(text).toContain('安装错误')
      expect(text).not.toContain('upload-cursor.json')
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('日志目录缺失时仍输出环境头;写入函数落盘成功', () => {
    const directory = temporaryDirectory()
    const logger = DesktopLogger.initialize(directory, '1.0.0', {})
    rmSync(directory, { recursive: true, force: true })
    const text = collectDesktopDiagnostics(logger, {
      appVersion: '1.0.0', electronVersion: '', chromeVersion: '', nodeVersion: '',
      platform: 'win32', arch: 'x64', installId: 'i', locale: 'en',
    })
    expect(text).toContain('HeyBuddy 桌面端诊断信息')
    const target = join(tmpdir(), `diagnostics-${String(Date.now())}.txt`)
    try {
      writeDesktopDiagnosticsFile(logger, {
        appVersion: '1.0.0', electronVersion: '', chromeVersion: '', nodeVersion: '',
        platform: 'win32', arch: 'x64', installId: 'i', locale: 'en',
      }, target)
      expect(readFileSync(target, 'utf8')).toContain('应用版本: 1.0.0')
    } finally { rmSync(target, { force: true }) }
  })
})
