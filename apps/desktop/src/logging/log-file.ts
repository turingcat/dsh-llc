/**
 * JSONL 日志文件的追加、轮转与目录清理。
 *
 * 写入使用 appendFileSync + flush:单条同步落盘,保证崩溃前的最后一条
 * 记录不丢;每个 source 独占一个文件,天然回避多进程写同一文件的竞争。
 * @author logic
 * @date 2026-09-24
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { formatDesktopLogRecord, type DesktopLogRecord } from './log-record.ts'

/** 轮转与容量选项;maxFileBytes 触发轮转,maxHistoryFiles 限制历史文件数量。 */
export interface DesktopJsonlLogOptions {
  readonly maxFileBytes?: number
  readonly maxHistoryFiles?: number
}

const DEFAULT_MAX_FILE_BYTES = 8 * 1024 * 1024
const DEFAULT_MAX_HISTORY_FILES = 3

/** 单 source 独占的 JSONL 文件;构造时创建目录但延迟到首次写入才建文件。 */
export class DesktopJsonlLogFile {
  private bytes = 0
  private readonly maxFileBytes: number
  private readonly maxHistoryFiles: number

  /** @param path - 目标 JSONL 路径;目录在构造时创建。 */
  constructor(readonly path: string, options: DesktopJsonlLogOptions = {}) {
    mkdirSync(dirname(path), { recursive: true })
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
    this.maxHistoryFiles = options.maxHistoryFiles ?? DEFAULT_MAX_HISTORY_FILES
    this.bytes = existsSync(path) ? statSync(path).size : 0
  }

  /** 追加一条记录;超限时先轮转再写入。任何失败都向上抛出,由调用方决定降级。 */
  appendRecord(record: DesktopLogRecord): void {
    this.appendLine(formatDesktopLogRecord(record))
  }

  /** 追加一行原始 JSONL;行必须不含换行符。 */
  appendLine(line: string): void {
    if (line === '') return
    if (this.bytes >= this.maxFileBytes) this.rotate()
    const payload = line.endsWith('\n') ? line : `${line}\n`
    appendFileSync(this.path, payload, { flush: true })
    this.bytes += Buffer.byteLength(payload)
  }

  /** 把当前文件重命名为 <name>-1.jsonl,历史文件依次后移,最老的删除。 */
  private rotate(): void {
    const marker = this.path.lastIndexOf('.')
    const stem = marker > 0 ? this.path.slice(0, marker) : this.path
    const extension = marker > 0 ? this.path.slice(marker) : ''
    for (let index = this.maxHistoryFiles; index >= 1; index -= 1) {
      const current = `${stem}-${String(index)}${extension}`
      if (!existsSync(current)) continue
      if (index === this.maxHistoryFiles) unlinkSync(current)
      else renameSync(current, `${stem}-${String(index + 1)}${extension}`)
    }
    if (existsSync(this.path)) renameSync(this.path, `${stem}-1${extension}`)
    this.bytes = 0
    // 轮转后首次 append 会自动创建新文件,无需占位。
  }
}

/** 目录中不允许被清理的当前活动文件与状态文件。 */
const PRESERVED_LOG_FILES = new Set(['main.jsonl', 'renderer.jsonl', 'host.jsonl', 'host-stderr.jsonl',
  'upload-pending.jsonl', 'upload-cursor.json', 'upload-state.json', 'logs-settings.json', 'install-id.txt'])

/** 安装器日志最多保留的份数。 */
const MAX_INSTALLER_LOG_FILES = 10

/** 日志目录总体容量;超出时从最老的非活动文件开始删除。 */
export function pruneDesktopLogDirectory(directory: string, maxTotalBytes = 64 * 1024 * 1024): void {
  let entries: readonly string[]
  try { entries = readdirSync(directory) } catch { return }
  const candidates: { name: string; size: number; mtime: number }[] = []
  let total = 0
  for (const name of entries) {
    const path = join(directory, name)
    try {
      const stats = statSync(path)
      if (!stats.isFile()) continue
      total += stats.size
      if (!PRESERVED_LOG_FILES.has(name)) candidates.push({ name, size: stats.size, mtime: stats.mtimeMs })
    } catch { /* 竞争删除的文件直接跳过 */ }
  }
  const installerLogs = candidates.filter(entry => entry.name.startsWith('installer-')).sort((a, b) => a.mtime - b.mtime)
  const removable: { name: string; size: number; mtime: number }[] = []
  const installerExcess = Math.max(0, installerLogs.length - MAX_INSTALLER_LOG_FILES)
  for (let index = 0; index < installerExcess; index += 1) {
    // 超出保留份数的安装器日志无条件删除,不受总量阈值约束。
    const expired = installerLogs[index]
    if (expired !== undefined) {
      total -= expired.size
      try { unlinkSync(join(directory, expired.name)) } catch { /* 忽略 */ }
    }
  }
  // 非安装器日志按最老优先参与总量裁剪。
  removable.push(...candidates.filter(entry => !entry.name.startsWith('installer-')))
  removable.sort((a, b) => a.mtime - b.mtime)
  for (const entry of removable) {
    if (total <= maxTotalBytes) break
    total -= entry.size
    try { unlinkSync(join(directory, entry.name)) } catch { /* 忽略 */ }
  }
}
