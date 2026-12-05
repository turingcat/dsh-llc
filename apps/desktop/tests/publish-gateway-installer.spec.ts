/**
 * 网关发布脚本的单测：计划推导（tag → 产物 → 直链）、上传失败的可诊断
 * 提示（403 密钥 / 413 反代上限）、发布后双重验证（/api/status 指向与
 * HEAD 大小一致）。HTTP 请求器全部注入替身，不发真实网络请求。
 * @author logic
 * @date 2026-09-29
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { request as httpsRequest } from 'node:https'
import {
  GATEWAY_INSTALLER_KEY_ENV,
  GATEWAY_ORIGIN_ENV,
  desktopGatewayRequest,
  planDesktopGatewayPublish,
  publishDesktopGatewayInstaller,
  verifyDesktopGatewayPublish,
} from '../scripts/publish-gateway-installer.ts'

const ENVIRONMENT = {
  [GATEWAY_ORIGIN_ENV]: 'https://updates.example.com',
  [GATEWAY_INSTALLER_KEY_ENV]: 'test-installer-key',
}

const INSTALLER = 'HeyBuddy-1.0.9-win-x64.exe'

const gitStub = { git: (args: readonly string[]) => {
  if (args[0] === 'tag' && args[1] === '--points-at') return 'v1.0.9\n'
  if (args[0] === 'status') return ''
  throw new Error(`unexpected git call: ${args.join(' ')}`)
} }

const directories: string[] = []

/** 建临时产物目录并写入假安装包，返回目录。 */
async function artifactsWith(content: string, filename: string = INSTALLER): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-publish-'))
  directories.push(directory)
  await writeFile(join(directory, filename), content)
  return directory
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map(async path => rm(path, { recursive: true, force: true })))
})

/** 一次可编排的响应：状态码、头与体。 */
interface StubResponse {
  readonly path?: string
  readonly status: number
  readonly headers?: Record<string, string>
  readonly body?: string
}

/**
 * 构造注入用请求器替身：按请求 path 依次出队预置响应，未匹配则失败。
 * 同时记录收到的请求（方法/路径/请求头），供断言上传参数。
 */
function stubRequester(responses: readonly StubResponse[]) {
  const requests: { method: string; path: string; headers: Record<string, string> }[] = []
  const queue = [...responses]
  type StubCallback = (response: EventEmitter & { statusCode: number; headers: Record<string, string> }) => void
  type StubRequest = EventEmitter & {
    write: (chunk: Buffer, callback?: (error?: Error | null) => void) => boolean
    end: (callback?: () => void) => void
    setTimeout: () => unknown
  }
  const requester = ((_options: object, callback: StubCallback) => {
    const options = _options as { method?: string; path?: string; headers?: Record<string, string> }
    const request = new EventEmitter() as unknown as StubRequest
    request.write = (_chunk, callback) => { callback?.(null); return true }
    request.end = (callback?: () => void) => { callback?.() }
    request.setTimeout = () => request
    queueMicrotask(() => {
      const index = queue.findIndex(response => response.path === undefined || (options.path ?? '').includes(response.path))
      const response = index >= 0 ? queue.splice(index, 1)[0] : undefined
      if (response === undefined) {
        request.emit('error', new Error(`stub requester: no response queued for ${String(options.path)}`))
        return
      }
      requests.push({ method: options.method ?? '', path: options.path ?? '', headers: options.headers ?? {} })
      const streamed = new EventEmitter() as EventEmitter & { statusCode: number; headers: Record<string, string> }
      streamed.statusCode = response.status
      streamed.headers = { ...response.headers }
      callback(streamed)
      queueMicrotask(() => {
        streamed.emit('data', Buffer.from(response.body ?? '', 'utf8'))
        streamed.emit('end')
      })
    })
    return request as never
  }) as unknown as typeof httpsRequest
  return { requester, requests }
}

describe('desktop gateway publish plan', () => {
  it('derives the artifact and the public URL from the version tag', async () => {
    const artifactsRoot = await artifactsWith('installer bytes')
    const plan = planDesktopGatewayPublish({ environment: ENVIRONMENT, artifactsRoot, git: gitStub.git })
    expect(plan).toEqual({
      installerPath: join(artifactsRoot, INSTALLER),
      size: 'installer bytes'.length,
      publishUrl: `https://updates.example.com/downloads/${INSTALLER}`,
    })
  })

  it('publishes an unsigned artifact under the canonical filename', async () => {
    // 上游合并后 --unsigned 打包产物带 -unsigned 后缀；发布链接仍必须是
    // 规范名（客户端按文件名解析版本，网关按上传 filename 落盘）。
    // @author logic
    // @date 2026-09-30
    const unsignedName = 'HeyBuddy-1.0.9-win-x64-unsigned.exe'
    const artifactsRoot = await artifactsWith('installer bytes', unsignedName)
    const plan = planDesktopGatewayPublish({ environment: ENVIRONMENT, artifactsRoot, git: gitStub.git })
    expect(plan).toEqual({
      installerPath: join(artifactsRoot, unsignedName),
      size: 'installer bytes'.length,
      publishUrl: `https://updates.example.com/downloads/${INSTALLER}`,
    })
  })

  it('requires the gateway origin and the installer key', () => {
    expect(() => planDesktopGatewayPublish({
      environment: { [GATEWAY_INSTALLER_KEY_ENV]: 'k' }, artifactsRoot: '.', git: gitStub.git,
    })).toThrow(/GATEWAY_UPDATE_ORIGIN is not configured/u)
    expect(() => planDesktopGatewayPublish({
      environment: { [GATEWAY_ORIGIN_ENV]: 'https://updates.example.com' }, artifactsRoot: '.', git: gitStub.git,
    })).toThrow(/GATEWAY_INSTALLER_KEY is not configured/u)
  })

  it('refuses to publish when the tagged artifact is missing', async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), 'dsh-publish-empty-'))
    directories.push(artifactsRoot)
    expect(() => planDesktopGatewayPublish({ environment: ENVIRONMENT, artifactsRoot, git: gitStub.git }))
      .toThrow(/nor .*-unsigned\.exe under .*; package first/u)
  })

  it('plans win7-x64 and win7-ia32 channels from independent tag prefixes and artifact names', async () => {
    const artifactsRoot = await artifactsWith('win7-64 bytes', 'HeyBuddy-1.0.36-win7-x64-unsigned.exe')
    const x64Git = (args: readonly string[]): string => {
      if (args[0] === 'tag' && args[1] === '--points-at') return 'win7-x64-v1.0.36\n'
      if (args[0] === 'status') return ''
      throw new Error(`unexpected git call: ${args.join(' ')}`)
    }
    expect(planDesktopGatewayPublish({
      environment: ENVIRONMENT,
      artifactsRoot,
      git: x64Git,
      target: 'win7-x64',
    })).toMatchObject({
      publishUrl: 'https://updates.example.com/downloads/HeyBuddy-1.0.36-win7-x64.exe',
      size: 'win7-64 bytes'.length,
    })

    const ia32Root = await artifactsWith('win7-32 bytes', 'HeyBuddy-1.0.5-win7-ia32-unsigned.exe')
    const ia32Git = (args: readonly string[]): string => {
      if (args[0] === 'tag' && args[1] === '--points-at') return 'win7-ia32-v1.0.5\n'
      if (args[0] === 'status') return ''
      throw new Error(`unexpected git call: ${args.join(' ')}`)
    }
    expect(planDesktopGatewayPublish({
      environment: ENVIRONMENT,
      artifactsRoot: ia32Root,
      git: ia32Git,
      target: 'win7-ia32',
    })).toMatchObject({
      publishUrl: 'https://updates.example.com/downloads/HeyBuddy-1.0.5-win7-ia32.exe',
      size: 'win7-32 bytes'.length,
    })
  })
})

describe('desktop gateway request', () => {
  it('sends a streaming body and reads the answer', async () => {
    const { requester } = stubRequester([{ path: '/upload', status: 200, body: 'ok' }])
    const response = await desktopGatewayRequest('https://updates.example.com/upload', {
      method: 'PUT', headers: { 'X-Test': '1' }, body: Readable.from([Buffer.from('payload')]),
    }, requester)
    expect(response.status).toBe(200)
    expect(response.body).toBe('ok')
  })
})

describe('desktop gateway publish verification', () => {
  const plan = {
    installerPath: 'unused',
    size: 15,
    publishUrl: `https://updates.example.com/downloads/${INSTALLER}`,
  }

  it('accepts a matching status answer and download size', async () => {
    const { requester } = stubRequester([
      { path: '/api/status', status: 200, body: JSON.stringify({ data: { desktop_download_url_windows: plan.publishUrl } }) },
      { path: '/downloads/', status: 200, headers: { 'content-length': '15' } },
    ])
    await expect(verifyDesktopGatewayPublish({ environment: ENVIRONMENT, plan, requester })).resolves.toBeUndefined()
  })

  it('rejects a status answer that still points elsewhere', async () => {
    const { requester } = stubRequester([
      { path: '/api/status', status: 200, body: JSON.stringify({ data: { desktop_download_url_windows: 'https://old.example.com/a.exe' } }) },
    ])
    await expect(verifyDesktopGatewayPublish({ environment: ENVIRONMENT, plan, requester }))
      .rejects.toThrow(/still points at/u)
  })

  it('rejects a download size mismatch', async () => {
    const { requester } = stubRequester([
      { path: '/api/status', status: 200, body: JSON.stringify({ data: { desktop_download_url_windows: plan.publishUrl } }) },
      { path: '/downloads/', status: 200, headers: { 'content-length': '14' } },
    ])
    await expect(verifyDesktopGatewayPublish({ environment: ENVIRONMENT, plan, requester }))
      .rejects.toThrow(/content-length/u)
  })
})

describe('desktop gateway installer publish', () => {
  it('uploads, verifies and reports pruned installers', async () => {
    const artifactsRoot = await artifactsWith('installer bytes')
    const { requester, requests } = stubRequester([
      {
        path: '/api/desktop/installer',
        status: 200,
        body: JSON.stringify({ success: true, data: { url: `https://updates.example.com/downloads/${INSTALLER}`, size: 15, pruned: ['HeyBuddy-1.0.8-win-x64.exe'] } }),
      },
      { path: '/api/status', status: 200, body: JSON.stringify({ data: { desktop_download_url_windows: `https://updates.example.com/downloads/${INSTALLER}` } }) },
      { path: '/downloads/', status: 200, headers: { 'content-length': '15' } },
    ])
    const result = await publishDesktopGatewayInstaller({ environment: ENVIRONMENT, artifactsRoot, git: gitStub.git, requester })
    expect(result.publishUrl).toBe(`https://updates.example.com/downloads/${INSTALLER}`)
    expect(result.pruned).toEqual(['HeyBuddy-1.0.8-win-x64.exe'])
    const upload = requests[0]
    if (upload === undefined) throw new Error('stub requester saw no upload request')
    expect(upload.method).toBe('PUT')
    expect(upload.headers['X-Desktop-Installer-Key']).toBe('test-installer-key')
    expect(upload.headers['Content-Length']).toBe('15')
    expect(upload.path).toContain('filename=HeyBuddy-1.0.9-win-x64.exe')
    expect(upload.path).toContain('publish_url=')
  })

  it('explains a rejected key', async () => {
    const artifactsRoot = await artifactsWith('installer bytes')
    const { requester } = stubRequester([
      { path: '/api/desktop/installer', status: 403, body: JSON.stringify({ success: false, message: 'invalid desktop installer key' }) },
    ])
    await expect(publishDesktopGatewayInstaller({ environment: ENVIRONMENT, artifactsRoot, git: gitStub.git, requester }))
      .rejects.toThrow(/invalid desktop installer key.*gateway installer key/u)
  })

  it('explains a reverse-proxy body limit rejection', async () => {
    const artifactsRoot = await artifactsWith('installer bytes')
    const { requester } = stubRequester([
      { path: '/api/desktop/installer', status: 413, body: '' },
    ])
    await expect(publishDesktopGatewayInstaller({ environment: ENVIRONMENT, artifactsRoot, git: gitStub.git, requester }))
      .rejects.toThrow(/413.*reverse proxy body limit/u)
  })
})
