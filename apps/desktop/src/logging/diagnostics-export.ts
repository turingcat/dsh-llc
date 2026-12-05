/**
 * 诊断信息导出:把日志目录内容与运行环境汇总为一份可分享的文本文件。
 *
 * 面向"用户手动交给开发者排障"的场景,零第三方依赖(不做 zip 压缩),
 * 每个文件截取尾部,控制导出体积。
 * @author logic
 * @date 2026-09-24
 */

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DesktopLogger } from './desktop-logger.ts'
import { readDesktopInstallerLogText } from './installer-log.ts'

/** 每个日志文件最多导出的尾部字节数。 */
const MAX_TAIL_BYTES = 64 * 1024

/** 导出文本头部注入的环境摘要。 */
export interface DesktopDiagnosticsEnvironment {
  readonly appVersion: string
  readonly electronVersion: string
  readonly chromeVersion: string
  readonly nodeVersion: string
  readonly platform: string
  readonly arch: string
  readonly installId: string
  readonly locale: string
}

function readTail(path: string): string {
  try {
    const stats = statSync(path)
    if (!stats.isFile()) return ''
    if (stats.size <= MAX_TAIL_BYTES) return readFileSync(path, 'utf8')
    const handle = readFileSync(path)
    return `[仅保留末尾 ${String(MAX_TAIL_BYTES)} 字节]\n${handle.subarray(handle.length - MAX_TAIL_BYTES).toString('utf8')}`
  } catch { return '' }
}

/**
 * 汇总诊断文本。
 * @param logger - 日志器,提供目录与文件清单。
 * @param environment - 版本与安装信息。
 * @returns 可直接写入文件的文本内容。
 */
export function collectDesktopDiagnostics(logger: DesktopLogger, environment: DesktopDiagnosticsEnvironment): string {
  const sections: string[] = []
  sections.push([
    'HeyBuddy 桌面端诊断信息',
    `导出时间: ${new Date().toISOString()}`,
    `应用版本: ${environment.appVersion}`,
    `Electron: ${environment.electronVersion} / Chromium ${environment.chromeVersion} / Node ${environment.nodeVersion}`,
    `平台: ${environment.platform} ${environment.arch}`,
    `安装 ID: ${environment.installId}`,
    `语言: ${environment.locale}`,
    `日志目录: ${logger.directory}`,
  ].join('\n'))
  let names: readonly string[] = []
  try { names = readdirSync(logger.directory) } catch { /* 空目录继续 */ }
  for (const name of [...names].sort()) {
    const path = join(logger.directory, name)
    if (name.startsWith('installer-') && name.endsWith('.log')) {
      const text = readDesktopInstallerLogText(path).trim()
      if (text !== '') sections.push(`\n===== ${name} =====\n${text}`)
      continue
    }
    if (!existsSync(path) || !statSync(path).isFile()) continue
    if (name === 'upload-cursor.json' || name === 'upload-state.json' || name === 'logs-settings.json') continue
    const tail = readTail(path).trim()
    if (tail !== '') sections.push(`\n===== ${name} =====\n${tail}`)
  }
  return `${sections.join('\n')}\n`
}

/** 把诊断文本写入用户选择的路径;写失败向上抛出由调用方提示。 */
export function writeDesktopDiagnosticsFile(logger: DesktopLogger, environment: DesktopDiagnosticsEnvironment, target: string): void {
  writeFileSync(target, collectDesktopDiagnostics(logger, environment), { flush: true })
}
