import { expect, it, vi } from 'vitest'
import { fetchSmokeEndpoint } from '../scripts/smoke-runtime.ts'

it('sets connection: close and retries once on a transient fetch TypeError while host is alive', async () => {
  const seenHeaders: Record<string, string>[] = []
  const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    seenHeaders.push((init?.headers ?? {}) as Record<string, string>)
    if (seenHeaders.length === 1) {
      throw new TypeError('fetch failed', { cause: new Error('other side closed') })
    }
    return new Response('ok', { status: 200 })
  }) as unknown as typeof fetch

  const res = await fetchSmokeEndpoint('office:docx', 'http://127.0.0.1:50560/desktop-smoke-office/docx', {
    headers: { cookie: 'a=1' },
    timeoutMs: 5_000,
    fetchImpl,
    retryDelayMs: 1,
    getHostFailure: () => undefined,
    getHostStderr: () => '',
  })

  expect(res.status).toBe(200)
  expect(seenHeaders).toEqual([
    { cookie: 'a=1', connection: 'close' },
    { cookie: 'a=1', connection: 'close' },
  ])
})

it('does not retry when host has already failed and surfaces cause, host failure, and stderr', async () => {
  const fetchImpl = vi.fn(async () => {
    throw new TypeError('fetch failed', { cause: new Error('ECONNRESET') })
  }) as unknown as typeof fetch

  await expect(
    fetchSmokeEndpoint('office:pptx', 'http://127.0.0.1:50560/desktop-smoke-office/pptx', {
      fetchImpl,
      retryDelayMs: 1,
      getHostFailure: () => new Error('dsh desktop host exited with 3221225477'),
      getHostStderr: () => 'FATAL ERROR: wasm out of memory',
    }),
  ).rejects.toThrow(/office:pptx request failed.*ECONNRESET.*exited with 3221225477.*wasm out of memory/su)
  expect(fetchImpl).toHaveBeenCalledTimes(1)
})
