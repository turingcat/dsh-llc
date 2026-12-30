/** Native onboarding reuses authenticated Web RPC and never reads credential values. */
import { describe, expect, it, vi } from 'vitest'
import { connectDesktopWelcome } from '../src/welcome-backend.ts'

function transport(preference?: string) {
  const namespaces: { ns: string; value: Record<string, unknown> }[] = [
    { ns: 'locale', value: preference === undefined ? {} : { preference } },
  ]
  const send = vi.fn<Parameters<typeof connectDesktopWelcome>[1]>(async (_input, init) => {
    if (init?.method !== 'POST') return new Response('index')
    const { rpcId, method } = JSON.parse(init.body as string) as {
      rpcId: string
      method: string
      payload: { args: Record<string, unknown> }
    }
    let value: unknown
    if (method === 'account/getState') value = { links: { usageUrl: 'http://localhost/usage', topUpUrl: 'http://localhost/top_up' }, status: 'signed-out', attempt: null }
    else if (method === 'settings/describe') value = { namespaces }
    else if (method === 'heybuddy/signIn') value = { ok: true, provisioned: true }
    else if (method === 'productAnalytics/enabled') value = true
    else if (method === 'productAnalytics/report') value = undefined
    else value = undefined
    return Response.json({ type: 'server-response', rpcId, result: { ok: true, value } })
  })
  return { send, namespaces }
}

const url = 'http://127.0.0.1:19387/?token=fixture'

describe('desktop welcome Web operations', () => {
  it('authenticates through Web and reads the signed-out entry state', async () => {
    const host = transport()
    const backend = await connectDesktopWelcome(url, host.send)
    expect(host.send).toHaveBeenCalledExactlyOnceWith(url, { credentials: 'include' })
    expect(await backend.analyticsEnabled()).toBe(true)
    expect(await backend.read()).toEqual({ loggedIn: false, localePreference: null })
    for (const [input, init] of host.send.mock.calls.slice(1)) {
      expect(input).toMatch(/^http:\/\/127\.0\.0\.1:19387\/api\//u)
      expect(init).toMatchObject({ credentials: 'include', redirect: 'error' })
    }
  })

  it('reports a stored account grant without credential values', async () => {
    const host = transport('zh')
    const backend = await connectDesktopWelcome(url, host.send)
    host.send.mockImplementation(async (_input, init) => {
      if (init?.method !== 'POST') return new Response('index')
      const { rpcId, method } = JSON.parse(init.body as string) as { rpcId: string; method: string }
      const value = method === 'account/getState'
        ? { links: { usageUrl: 'http://localhost/usage', topUpUrl: 'http://localhost/top_up' }, status: 'credential-stored', attempt: null }
        : { namespaces: host.namespaces }
      return Response.json({ type: 'server-response', rpcId, result: { ok: true, value } })
    })
    expect(await backend.read()).toEqual({ loggedIn: true, localePreference: 'zh' })
  })

  it('reads language without querying account or model providers', async () => {
    const host = transport('zh')
    const backend = await connectDesktopWelcome(url, host.send)
    host.send.mockClear()
    expect(await backend.readLocalePreference()).toBe('zh')
    expect(host.send).toHaveBeenCalledOnce()
    expect(host.send.mock.calls[0]![0]).toContain('/api/settings/describe')
  })

  it('rejects a malformed stored locale preference', async () => {
    const host = transport('zh')
    host.namespaces[0]!.value = { preference: 42 }
    const backend = await connectDesktopWelcome(url, host.send)
    await expect(backend.read()).rejects.toThrow('invalid locale preference')
  })

  it('accepts an explicit cookie reader alongside the session fetch', async () => {
    const host = transport()
    const cookies = vi.fn(async () => 'session=fixture')
    const backend = await connectDesktopWelcome(url, host.send, cookies)
    expect(backend.account).toBeTruthy()
    expect(await backend.read()).toMatchObject({ loggedIn: false })
  })

  it('refuses signIn when no authNamespace is configured', async () => {
    const host = transport()
    const backend = await connectDesktopWelcome(url, host.send)
    await expect(backend.account.signIn('user1', 'p@ss')).rejects.toThrow('sign-in namespace is not configured')
  })

  it('submits the password login through the configured namespace', async () => {
    const host = transport()
    const backend = await connectDesktopWelcome(url, host.send, undefined, { authNamespace: 'heybuddy' })
    expect(await backend.account.signIn('user1', 'p@ss')).toEqual({ ok: true, provisioned: true })
    const [, init] = host.send.mock.calls.at(-1)!
    expect(JSON.parse(init!.body as string)).toMatchObject({
      method: 'heybuddy/signIn',
      payload: { args: { loginName: 'user1', password: 'p@ss' } },
    })
  })

  it('carries the server refusal message of a rejected login', async () => {
    const host = transport()
    host.send.mockImplementation(async (_input, init) => {
      if (init?.method !== 'POST') return new Response('index')
      const { rpcId, method } = JSON.parse(init.body as string) as { rpcId: string; method: string }
      const value = method === 'heybuddy/signIn' ? { ok: false, message: '密码错误' } : undefined
      return Response.json({ type: 'server-response', rpcId, result: { ok: true, value } })
    })
    const backend = await connectDesktopWelcome(url, host.send, undefined, { authNamespace: 'heybuddy' })
    expect(await backend.account.signIn('user1', 'wrong')).toEqual({ ok: false, message: '密码错误' })
  })

  it('sends the code only on explicit resubmission and projects safe results', async () => {
    const host = transport()
    const backend = await connectDesktopWelcome(url, host.send, undefined, { authNamespace: 'heybuddy' })
    host.send.mockClear()
    host.send.mockImplementationOnce(async (_input, init) => {
      const { rpcId } = JSON.parse(init!.body as string) as { rpcId: string }
      const value = { ok: false, message: 'Verification required', requiresCode: true, token: 'private' }
      return Response.json({ type: 'server-response', rpcId, result: { ok: true, value } })
    })
    await expect(backend.account.signIn('user', ' pass ')).resolves.toEqual({ ok: false, message: 'Verification required', requiresCode: true })
    expect(host.send).toHaveBeenCalledOnce()
    await expect(backend.account.signIn('user', ' pass ', ' 012345 ')).resolves.toEqual({ ok: true, provisioned: true })
    expect(host.send).toHaveBeenCalledTimes(2)
    const [input, init] = host.send.mock.calls[1]!
    expect(input).toBe('http://127.0.0.1:19387/api/heybuddy/signIn')
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' })
    const { payload } = JSON.parse(init!.body as string) as { payload: unknown }
    expect(payload).toEqual({ args: { loginName: 'user', password: ' pass ', code: '012345' } })
  })

  it('keeps the legacy request for other namespaces when the code is blank', async () => {
    const host = transport()
    const backend = await connectDesktopWelcome(url, host.send, undefined, { authNamespace: 'exampleAuth' })
    host.send.mockClear()
    host.send.mockResolvedValueOnce(new Response(null, { status: 429 }))
    await expect(backend.account.signIn('user', 'pass', ' ')).rejects.toThrow('429')
    expect(host.send).toHaveBeenCalledOnce()
    const [input, init] = host.send.mock.calls[0]!
    expect(input).toBe('http://127.0.0.1:19387/api/exampleAuth/signIn')
    const { payload } = JSON.parse(init!.body as string) as { payload: unknown }
    expect(payload).toEqual({ args: { loginName: 'user', password: 'pass' } })
  })

  it('rejects an unmatched sign-in envelope', async () => {
    const host = transport()
    host.send.mockImplementation(async (_input, init) => {
      if (init?.method !== 'POST') return new Response('index')
      const { rpcId } = JSON.parse(init.body as string) as { rpcId: string }
      return Response.json({ type: 'server-response', rpcId, result: { ok: true, value: 'not-a-result' } })
    })
    const backend = await connectDesktopWelcome(url, host.send, undefined, { authNamespace: 'heybuddy' })
    await expect(backend.account.signIn('user1', 'pass')).rejects.toThrow('invalid sign-in result')
  })

  it('rejects unmatched RPC envelopes', async () => {
    const host = transport()
    const backend = await connectDesktopWelcome(url, host.send)
    host.send.mockResolvedValueOnce(Response.json({ type: 'server-response', rpcId: 'other', result: { ok: true } }))
    await expect(backend.read()).rejects.toThrow('Web RPC failed')
  })

  it('surfaces the gateway error code and message of a refused RPC', async () => {
    const host = transport()
    const backend = await connectDesktopWelcome(url, host.send, undefined, { authNamespace: 'heybuddy' })
    host.send.mockImplementationOnce(async (_input, init) => {
      if (init?.method !== 'POST') return new Response('index')
      const { rpcId } = JSON.parse(init.body as string) as { rpcId: string }
      return Response.json({ type: 'server-response', rpcId,
        result: { ok: false, error: { code: 'gateway/timeout', message: 'request deadline exceeded', details: {} } } })
    })
    await expect(backend.account.signIn('user1', 'pass')).rejects
      .toThrow('Web RPC failed (gateway/timeout: request deadline exceeded)')
  })

  it('surfaces the HTTP status and body of a failed request', async () => {
    const host = transport()
    const backend = await connectDesktopWelcome(url, host.send, undefined, { authNamespace: 'heybuddy' })
    host.send.mockImplementationOnce(async () => new Response('csrf token missing', { status: 403 }))
    await expect(backend.account.signIn('user1', 'pass')).rejects.toThrow('Web request failed (403: csrf token missing)')
  })

  it('submits native analytics through authenticated RPC with a bounded request', async () => {
    const host = transport()
    const backend = await connectDesktopWelcome(url, host.send)
    const event = { eventName: 'desktop_app_launch' as const, timestamp: 100, attributes: {} }
    await backend.report(event)
    const [input, init] = host.send.mock.calls.at(-1)!
    expect(input).toBe('http://127.0.0.1:19387/api/productAnalytics/report')
    expect(init?.credentials).toBe('include')
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    expect(JSON.parse(init!.body as string)).toMatchObject({ payload: { args: { event } } })
  })

  it('refuses an unauthenticated Web launch', async () => {
    const send = vi.fn<Parameters<typeof connectDesktopWelcome>[1]>(async () => new Response(null, { status: 401 }))
    await expect(connectDesktopWelcome(url, send)).rejects.toThrow('Web authentication failed')
  })
})
