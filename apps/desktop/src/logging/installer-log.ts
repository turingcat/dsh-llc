/**
 * NSIS 安装器日志导入:读取用户机上的 installer-*.log 并转成待上传记录。
 *
 * NSIS(Unicode 构建)的 FileWrite 产出 UTF-16LE 文本,行格式约定为
 * `[YYYYMMDDHHMMSS] LEVEL 消息`;安装器侧只在失败或关键里程碑时落笔,
 * 因此这里只导入包含 ERROR/WARN 行、且上次导入之后新修改过的文件。
 * 转换结果写入 upload-pending.jsonl,由上传队列随错误日志一并发出。
 * @author logic
 * @date 2026-09-24
 */

import { appendFileSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DesktopLogLevel, DesktopLogRecord } from './log-record.ts'
import { redactDesktopLogText, formatDesktopLogRecord } from './log-record.ts'

/** installer 行格式的正则:14 位本地时间 + 级别 + 消息。 */
const INSTALLER_LINE_PATTERN = /^\[(\d{14})\]\s+(ERROR|WARN|INFO)\s+(.*)$/u

/** 待上传安装器日志的每文件行数上限,防止异常大的文件撑爆请求体。 */
const MAX_LINES_PER_FILE = 200

function decodeInstallerText(buffer: Buffer): string {
  // UTF-16LE BOM 直接按 UTF-16 解码;无 BOM 时退回 UTF-8 兼容旧格式。
  if (buffer.length >= 2 && buffer[0] === 0xFF && buffer[1] === 0xFE) return buffer.subarray(2).toString('utf16le')
  return buffer.toString('utf8')
}

/** 把 14 位本地时间(如 20260924153000)解析为 ISO 字符串;解析失败返回当前时间。 */
function parseInstallerTime(compact: string): string {
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(compact)
  if (match === null) return new Date().toISOString()
  const [, year, month, day, hour, minute, second] = match
  // NSIS 只记录挂钟时间;按本机时区解释为绝对时刻后转 ISO。
  const date = new Date(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second))
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString()
}

interface UploadState { imported?: Record<string, number> }

function readUploadState(path: string): UploadState {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (typeof parsed === 'object' && parsed !== null && 'imported' in parsed
      && typeof parsed.imported === 'object' && parsed.imported !== null) {
      return parsed as UploadState
    }
  } catch { /* 缺失按从未导入处理 */ }
  return {}
}

/**
 * 扫描并导入新的安装器日志。
 * @param directory - 日志根目录(userData/logs)。
 * @param pid - 主进程 pid,用于记录来源标识。
 * @returns 本次导入的记录条数。
 */
export function importDesktopInstallerLogs(directory: string, pid: number = process.pid): number {
  const statePath = join(directory, 'upload-state.json')
  const pendingPath = join(directory, 'upload-pending.jsonl')
  const state = readUploadState(statePath)
  let names: readonly string[]
  try { names = readdirSync(directory) } catch { return 0 }
  const candidates = names
    .filter(name => name.startsWith('installer-') && name.endsWith('.log'))
    .map((name) => {
      const path = join(directory, name)
      try {
        const stats = statSync(path)
        return stats.isFile() ? { name, path, mtimeMs: stats.mtimeMs } : undefined
      } catch { return undefined }
    })
    .filter((entry): entry is { name: string; path: string; mtimeMs: number } => entry !== undefined)
    // 已按文件名 + 修改时间精确去重,避免毫秒精度竞争造成重复导入。
    .filter(entry => state.imported?.[entry.name] !== entry.mtimeMs)
  if (candidates.length === 0) return 0
  let imported = 0
  const pending: string[] = []
  const readFiles: string[] = []
  for (const entry of candidates) {
    let text: string
    try { text = decodeInstallerText(readFileSync(entry.path)) } catch { continue }
    readFiles.push(entry.name)
    for (const rawLine of text.split(/\r\n|\n/u).slice(-MAX_LINES_PER_FILE)) {
      const match = INSTALLER_LINE_PATTERN.exec(rawLine.trim())
      if (match === null || match[1] === undefined || match[2] === undefined || match[3] === undefined) continue
      const level = match[2].toLowerCase() as DesktopLogLevel
      if (level !== 'error' && level !== 'warn') continue
      const record: DesktopLogRecord = {
        time: parseInstallerTime(match[1]),
        level,
        source: 'installer',
        pid,
        message: redactDesktopLogText(match[3]),
        detail: { file: entry.name },
      }
      pending.push(formatDesktopLogRecord(record))
      imported += 1
    }
  }
  if (imported > 0) {
    try {
      appendFileSync(pendingPath, pending.map(line => `${line}\n`).join(''), { flush: true })
    } catch { return 0 }
  }
  try {
    // 只登记成功读取过的文件;读取失败的保留原值,下轮重试。
    const importedState = { ...(state.imported ?? {}) }
    for (const name of readFiles) {
      const entry = candidates.find(candidate => candidate.name === name)
      if (entry !== undefined) importedState[name] = entry.mtimeMs
    }
    writeFileSync(statePath, `${JSON.stringify({ imported: importedState })}\n`, { mode: 0o600, flush: true })
  } catch { /* 忽略 */ }
  return imported
}

/** 供诊断导出使用:读取安装器日志的纯文本(已解码)。 */
export function readDesktopInstallerLogText(path: string): string {
  try {
    if (!existsSync(path)) return ''
    return decodeInstallerText(readFileSync(path))
  } catch { return '' }
}
