/**
 * 把刚构建出的 Windows 安装包发布到 new-api 网关：上传 + 更新下载链接
 * 一步完成，客户端轮询 /api/status 立即可见新版本。
 *
 * 网关侧 PUT /api/desktop/installer 以共享密钥鉴权（X-Desktop-Installer-Key，
 * 只授权这一个接口，适合 CI），流式落盘后原子更新
 * general_setting.desktop_download_url_windows，并按版本清理旧包。发布
 * 版本取自指向 HEAD 的版本 tag——与打包入口同一来源；本地按版本精确匹配
 * 产物（无后缀名或 --unsigned 打包的 -unsigned 名，产物目录还留有旧版本
 * 与 blockmap，不可按"唯一 exe"挑选），发布链接一律使用无后缀规范名。
 *
 * 上传用 node:https.request 显式携带 Content-Length（fetch 的流式 body
 * 必然 chunked，服务端预检会被绕过）；发布后回读 /api/status 与下载
 * HEAD 双重验证，任何一步不符都判定失败。
 *
 * 用法（通常由 build-desktop-unsigned.ps1 在打包成功后自动调用）:
 *   pnpm --dir apps/desktop run publish:gateway
 *
 * @author logic
 * @date 2026-09-29
 */

import { createReadStream } from 'node:fs'
import { existsSync, statSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { request as httpRequest } from 'node:http'
import { join, resolve } from 'node:path'
import { URL } from 'node:url'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { desktopTargetBuildPaths } from './desktop-build-paths.mjs'
import { loadDesktopPackageEnvironment } from './desktop-package-environment.mjs'
import {
  desktopVersionTagPrefix,
  readDesktopVersionTag,
  type DesktopVersionTagPrefix,
  type GitRunner,
} from './desktop-build-version-tag.ts'

/** 网关环境键：更新源 origin（打包时嵌入 manifest 的同一配置）。 */
const GATEWAY_ORIGIN_ENV = 'DSH_DESKTOP_GATEWAY_UPDATE_ORIGIN'

/** 网关环境键：安装包上传共享密钥（网关后台生成，只授权上传接口）。 */
const GATEWAY_INSTALLER_KEY_ENV = 'DSH_DESKTOP_GATEWAY_INSTALLER_KEY'

/** 可发布到 new-api 网关的 Windows 安装包通道。 */
export type DesktopGatewayTarget = 'win-x64' | 'win7-x64' | 'win7-ia32'

/** 各 Windows 通道在 `/api/status` 中对应的下载地址字段名。 */
export const GATEWAY_STATUS_FIELD: Record<DesktopGatewayTarget, string> = {
  'win-x64': 'desktop_download_url_windows',
  'win7-x64': 'desktop_download_url_win7_x64',
  'win7-ia32': 'desktop_download_url_win7_ia32',
}

/** 一次发布的产物与去向。 */
export interface DesktopGatewayPublishPlan {
  /** 本地安装包绝对路径。 */
  readonly installerPath: string
  /** 安装包字节数，作为 Content-Length 与发布后校验基准。 */
  readonly size: number
  /** 网关公开下载直链（无凭据，客户端按文件名解析版本）。 */
  readonly publishUrl: string
}

/** 网关上传响应体。 */
interface DesktopInstallerUploadResponse {
  readonly success?: boolean
  readonly message?: string
  readonly data?: { readonly url?: unknown; readonly size?: unknown; readonly pruned?: unknown }
}

/** 可注入的 HTTP 请求器，签名同 node:https.request。 */
export type DesktopHttpRequester = typeof httpsRequest
/**
 * 计划一次发布：从版本 tag 定位产物并推导发布链接。
 * @param options - 环境（origin 与密钥）、产物根目录、仓库根、可注入的
 *   git 执行器（测试用）。
 * @returns 发布计划。
 * @throws Error 当环境缺 origin/密钥、HEAD 无版本 tag 或产物不存在时。
 * @author logic
 * @date 2026-09-29
 */
export function planDesktopGatewayPublish(options: {
  readonly environment: NodeJS.ProcessEnv
  readonly repositoryRoot?: string | undefined
  readonly artifactsRoot?: string | undefined
  readonly git?: GitRunner | undefined
  readonly target?: DesktopGatewayTarget | undefined
}): DesktopGatewayPublishPlan {
  const origin = options.environment[GATEWAY_ORIGIN_ENV]?.trim()
  if (origin === undefined || origin === '') {
    throw new Error(`desktop publish: ${GATEWAY_ORIGIN_ENV} is not configured`)
  }
  const key = options.environment[GATEWAY_INSTALLER_KEY_ENV]?.trim()
  if (key === undefined || key === '') {
    throw new Error(`desktop publish: ${GATEWAY_INSTALLER_KEY_ENV} is not configured; `
      + 'generate one in the gateway system settings and put it in apps/desktop/.env.windows')
  }
  const target = options.target ?? 'win-x64'
  const prefix: DesktopVersionTagPrefix = desktopVersionTagPrefix(target)
  const repositoryRoot = options.repositoryRoot ?? resolve(import.meta.dirname, '..', '..', '..')
  const tagged = readDesktopVersionTag(repositoryRoot, options.git === undefined ? { prefix } : { git: options.git, prefix })
  if (tagged === undefined) throw new Error(`desktop publish: HEAD carries no ${prefix}<semver> tag; package first`)
  // 本地产物两种命名都接受：正式签名构建是无后缀名，--unsigned 打包带 -unsigned 后缀。
  // 发布链接一律使用规范名。
  const canonicalFilename = `HeyBuddy-${tagged.version}-${target}.exe`
  const localFilenames = [canonicalFilename, `HeyBuddy-${tagged.version}-${target}-unsigned.exe`]
  const artifactsRoot = options.artifactsRoot ?? desktopTargetBuildPaths(target).unsignedArtifacts
  const installerPath = localFilenames.map(name => join(artifactsRoot, name)).find(path => existsSync(path))
  if (installerPath === undefined) {
    throw new Error(`desktop publish: no ${localFilenames.join(' nor ')} under ${artifactsRoot}; package first`)
  }
  return { installerPath, size: statSync(installerPath).size, publishUrl: `${origin}/downloads/${canonicalFilename}` }
}

/**
 * 发起一次网关 HTTP 请求并把响应读完。
 * @param target - 完整目标 URL。
 * @param init - 方法、请求头与可选的请求体流。
 * @param requester - 可注入的请求器（测试用），缺省按协议选择。
 * @returns 状态码、响应头与响应体文本。
 * @author logic
 * @date 2026-09-29
 */
export async function desktopGatewayRequest(
  target: string,
  init: { readonly method: string; readonly headers: Record<string, string>; readonly body?: Readable },
  requester?: DesktopHttpRequester,
): Promise<{ readonly status: number; readonly headers: Record<string, string | string[] | undefined>; readonly body: string }> {
  const url = new URL(target)
  const transport = requester ?? (url.protocol === 'https:' ? httpsRequest : httpRequest)
  return await new Promise((resolveRequest, reject) => {
    const request = transport({
      hostname: url.hostname,
      port: url.port === '' ? undefined : Number(url.port),
      path: `${url.pathname}${url.search}`,
      method: init.method,
      headers: init.headers,
    }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      response.on('end', () => {
        resolveRequest({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') })
      })
      response.on('error', reject)
    })
    // socket 空闲超时：大文件上传期间 socket 持续活跃不会触发
    request.setTimeout(120_000, () => { request.destroy(new Error('desktop publish: gateway request timed out')) })
    request.on('error', reject)
    if (init.body !== undefined) void pipeline(init.body, request).catch(reject)
    else request.end()
  })
}

/**
 * 校验发布结果：/api/status 已指向新链接，且下载直链可 HEAD 到一致的大小。
 * @param options - 环境、发布计划、可注入请求器。
 * @throws Error 当任一验证不符时，错误信息说明哪一步失败。
 * @author logic
 * @date 2026-09-29
 */
export async function verifyDesktopGatewayPublish(options: {
  readonly environment: NodeJS.ProcessEnv
  readonly plan: DesktopGatewayPublishPlan
  readonly target?: DesktopGatewayTarget | undefined
  readonly requester?: DesktopHttpRequester | undefined
}): Promise<void> {
  const origin = options.environment[GATEWAY_ORIGIN_ENV]?.trim()
  if (origin === undefined || origin === '') throw new Error('desktop publish: gateway origin disappeared')
  const field = GATEWAY_STATUS_FIELD[options.target ?? 'win-x64']
  const status = await desktopGatewayRequest(`${origin}/api/status`, { method: 'GET', headers: {} }, options.requester)
  if (status.status !== 200) throw new Error(`desktop publish: /api/status answered HTTP ${String(status.status)}`)
  let published: unknown
  try {
    published = (JSON.parse(status.body) as { data?: Record<string, unknown> }).data?.[field]
  } catch {
    throw new Error('desktop publish: /api/status did not answer JSON')
  }
  if (published !== options.plan.publishUrl) {
    throw new Error(`desktop publish: /api/status ${field} still points at ${String(published)}, expected ${options.plan.publishUrl}`)
  }
  const head = await desktopGatewayRequest(options.plan.publishUrl, { method: 'HEAD', headers: {} }, options.requester)
  const length = head.headers['content-length']
  if (head.status !== 200) throw new Error(`desktop publish: HEAD ${options.plan.publishUrl} answered HTTP ${String(head.status)}`)
  if (length !== String(options.plan.size)) {
    throw new Error(`desktop publish: HEAD content-length ${String(length)} does not match the local ${String(options.plan.size)}`)
  }
}

/**
 * 上传安装包到网关并验证发布结果。
 * @param options - 环境、可选的产物根目录/仓库根/git 执行器与请求器注入。
 * @returns 发布计划与网关返回的清理明细。
 * @throws Error 当配置缺失、上传失败或发布验证不符时。
 * @author logic
 * @date 2026-09-29
 */
export async function publishDesktopGatewayInstaller(options: {
  readonly environment: NodeJS.ProcessEnv
  readonly repositoryRoot?: string
  readonly artifactsRoot?: string
  readonly git?: GitRunner
  readonly target?: DesktopGatewayTarget | undefined
  readonly requester?: DesktopHttpRequester | undefined
}): Promise<DesktopGatewayPublishPlan & { readonly pruned: readonly string[] }> {
  const plan = planDesktopGatewayPublish({
    environment: options.environment,
    repositoryRoot: options.repositoryRoot,
    artifactsRoot: options.artifactsRoot,
    git: options.git,
    target: options.target,
  })
  const key = options.environment[GATEWAY_INSTALLER_KEY_ENV]?.trim()
  if (key === undefined || key === '') throw new Error('desktop publish: installer key disappeared')
  const filename = plan.publishUrl.slice(plan.publishUrl.lastIndexOf('/') + 1)
  const uploadUrl = new URL('/api/desktop/installer', options.environment[GATEWAY_ORIGIN_ENV])
  uploadUrl.searchParams.set('filename', filename)
  uploadUrl.searchParams.set('publish_url', plan.publishUrl)
  const upload = await desktopGatewayRequest(uploadUrl.toString(), {
    method: 'PUT',
    headers: {
      'X-Desktop-Installer-Key': key,
      'Content-Length': String(plan.size),
    },
    body: createReadStream(plan.installerPath),
  }, options.requester)
  let payload: DesktopInstallerUploadResponse = {}
  try {
    payload = JSON.parse(upload.body) as DesktopInstallerUploadResponse
  } catch {
    // 非 JSON 响应按空载荷处理,由状态码判定
  }
  if (upload.status !== 200 || payload.success !== true) {
    const detail = payload.message ?? `HTTP ${String(upload.status)}`
    const hint = upload.status === 403 ? ' (check the gateway installer key)'
      : upload.status === 413 ? ' (the reverse proxy body limit rejects the installer)'
        : ''
    throw new Error(`desktop publish: upload failed: ${detail}${hint}`)
  }
  await verifyDesktopGatewayPublish({ environment: options.environment, plan, target: options.target, requester: options.requester })
  const pruned = Array.isArray(payload.data?.pruned) ? payload.data.pruned.filter((name): name is string => typeof name === 'string') : []
  return { ...plan, pruned }
}

if (process.argv[1] !== undefined && import.meta.filename === resolve(process.argv[1])) {
  const rawTarget = process.argv[2]
  if (rawTarget !== undefined && rawTarget !== 'win-x64' && rawTarget !== 'win7-x64' && rawTarget !== 'win7-ia32') {
    throw new Error(`desktop publish: unknown target ${rawTarget}; expected win-x64, win7-x64, or win7-ia32`)
  }
  const target: DesktopGatewayTarget = rawTarget ?? 'win-x64'
  const environment = loadDesktopPackageEnvironment('win32')
  const result = await publishDesktopGatewayInstaller({ environment, target })
  process.stdout.write(`desktop publish: ${result.publishUrl} (${String(result.size)} bytes)`
    + `${result.pruned.length === 0 ? '' : `, pruned ${result.pruned.join(', ')}`}\n`)
}

export { GATEWAY_ORIGIN_ENV, GATEWAY_INSTALLER_KEY_ENV }
