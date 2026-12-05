/**
 * 崩溃报告补报:启动时扫描日志目录中未上报的 crash-*.log,逐个上传全文到
 * new-api 的 /api/desktop/crash/upload,2xx 后把文件重命名加 .uploaded 标记。
 * 语义 at-least-once:失败(网络/非 2xx)不标记,留待下次启动重试;重试产生
 * 的重复行由查询端容忍。只处理与 crash-report.ts 命名规则一致的文件,其余
 * 文件一概不动;总开关与「自动上传错误日志」菜单项共用。
 * @author logic
 * @date 2026-10-10
 */

import { readdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { DesktopLogUploadFetcher, DesktopLogUploadIdentity } from './log-upload.ts'
import { resolveDesktopLogUploadKey, resolveDesktopLogUploadUrl } from './log-upload.ts'

/** 崩溃文件命名规则(与 crash-report.ts 的 CRASH_REPORT_NAME 一致,尾部捕获来源)。 */
const CRASH_FILE_NAME = /^crash-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-(host|web-boot|renderer|main)\.log$/u

/** 与服务端 desktopLogMaxCrashBytes 对齐的全文上限(字节)。 */
const MAX_CRASH_BYTES = 512 * 1024

/** 一轮补报的结果,供测试与诊断日志使用。 */
export type DesktopCrashFlushResult = 'disabled' | 'unconfigured' | 'empty' | 'sent' | 'failed'

/**
 * 解析崩溃上传地址:与日志上传端点同 origin(端点选择不同路径段);
 * 未配置或非法时返回 `undefined`。
 * @param environment - 进程环境变量。
 * @param fallbackLogUrl - 构建/清单注入的可选默认日志上传 URL。
 * @returns 崩溃上报 endpoint URL,或 `undefined`。
 */
export function resolveDesktopCrashUploadUrl(environment: NodeJS.ProcessEnv, fallbackLogUrl?: string): string | undefined {
  const uploadUrl = resolveDesktopLogUploadUrl(environment, fallbackLogUrl)
  if (uploadUrl === undefined) return undefined
  try {
    return `${new URL(uploadUrl).origin}/api/desktop/crash/upload`
  } catch {
    return undefined
  }
}

/**
 * 补报一轮崩溃报告;所有失败都在内部消化,永不 reject。
 * @param directory - 日志目录(crash-*.log 所在地)。
 * @param identity - 上报身份(与日志上传共用 installId 等)。
 * @param enabled - 用户开关读取器(与「自动上传错误日志」共用)。
 * @param environment - 进程环境(解析端点覆盖)。
 * @param fetcher - 上传请求函数,默认全局 fetch。
 * @param options - 清单注入的可选默认日志端点与上传密钥回退。
 * @returns 本轮补报状态。
 */
export async function uploadPendingCrashReports(
  directory: string,
  identity: DesktopLogUploadIdentity,
  enabled: () => boolean,
  environment: NodeJS.ProcessEnv,
  fetcher: DesktopLogUploadFetcher = fetch,
  options: { readonly fallbackLogUrl?: string | undefined; readonly fallbackKey?: string | undefined } = {},
): Promise<DesktopCrashFlushResult> {
  if (!enabled()) return 'disabled'
  const url = resolveDesktopCrashUploadUrl(environment, options.fallbackLogUrl)
  if (url === undefined) return 'unconfigured'
  const uploadKey = resolveDesktopLogUploadKey(environment, options.fallbackKey)
  let names: string[]
  try {
    names = readdirSync(directory).filter(name => CRASH_FILE_NAME.test(name))
  } catch {
    return 'empty'
  }
  if (names.length === 0) return 'empty'
  const query = new URLSearchParams({
    install_id: identity.installId,
    app_version: identity.appVersion,
    platform: identity.platform,
    arch: identity.arch,
    locale: identity.locale,
  })
  let uploaded = 0
  for (const name of names) {
    const source = CRASH_FILE_NAME.exec(name)?.[1] ?? 'main'
    const path = join(directory, name)
    try {
      const raw = readFileSync(path)
      if (raw.byteLength > MAX_CRASH_BYTES) continue
      const response = await fetcher(`${url}?${query.toString()}&source=${source}`, {
        method: 'POST',
        headers: {
          'content-type': 'text/plain',
          ...(uploadKey === undefined ? {} : { 'x-desktop-log-key': uploadKey }),
        },
        body: raw.toString('utf8'),
      })
      if (!response.ok) throw new Error(`crash upload HTTP ${String(response.status)}`)
      // 2xx 才标记;重命名失败视为未上报,下次启动重试
      renameSync(path, `${path}.uploaded`)
      uploaded += 1
    } catch {
      // 单个文件失败不阻断其余文件;本轮整体记为 failed 提示下次重试
    }
  }
  return uploaded > 0 ? 'sent' : 'failed'
}

/**
 * 跳过条件辅助:目录中不存在待补报文件时快速返回,供调用方决定是否记录日志。
 * @param directory - 日志目录。
 */
export function hasPendingCrashReports(directory: string): boolean {
  try {
    return readdirSync(directory).some(name => CRASH_FILE_NAME.test(name) && statSync(join(directory, name)).isFile())
  } catch {
    return false
  }
}
