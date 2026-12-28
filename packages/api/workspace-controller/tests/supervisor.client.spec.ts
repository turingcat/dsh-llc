/**
 * WorkspaceStreamSupervisor lifecycle: service-unavailable automatic rebuilds,
 * terminal failure preservation, connection-generation reopening, manual
 * restart, and retry deduplication. Drives the supervisor directly against the
 * Gateway client with a hand-held connection generation, so each mechanism is
 * timed exactly.
 *
 * @author logic
 * @date 2026-11-06
 */

import { describe, expect, onTestFinished, vi } from 'vitest'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { createClientTest, type TestClient, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import { openStream, type RemoteMock, type StreamScript } from '@deepseek-ai/dsh-remote-mock'
import {
  ClientWorkspaceModel,
  WorkspaceController,
  WorkspaceStreamSupervisor,
  type WorkspaceSnapshot,
} from '../src/client/index.ts'
import { FOLLOW, baseline, followGenerations, workspaceWorld } from './remote/workspace.client.ts'

/** The Gateway client alone: enough to drive the generated workspace remote. */
const API_ROSTER = webApp.closure(['@deepseek-ai/dsh-api-gateway'])
const it = createClientTest({ roster: API_ROSTER })
/** The first client boot pays the cold module transform of the plugin cone. */
const COLD_BOOT_TIMEOUT_MS = 60_000

/** A stream failure the Host answers as a business error before any baseline. */
const serviceUnavailable = (): StreamScript => (_args, stream) => {
  stream.fail(new RemoteError('gateway/service-unavailable', 'active Service workspaceController is unavailable', { endpoint: 'workspace/follow' }))
}

/** A terminal failure that is not retryable under the supervisor policy. */
const protocolViolation = (): StreamScript => (_args, stream) => {
  stream.fail(new RemoteError('gateway/protocol', 'follow violated the protocol', { endpoint: 'workspace/follow' }))
}

/** A hand-held connection generation the test drives explicitly. */
interface GenerationDrive {
  readonly generation: {
    getSnapshot(): { id: number } | undefined
    subscribe(listener: () => void): () => void
  }
  set(value: { id: number } | undefined): void
}

function driveableGeneration(): GenerationDrive {
  const listeners = new Set<() => void>()
  let value: { id: number } | undefined
  return {
    generation: {
      getSnapshot: () => value,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    set(next) {
      value = next
      for (const listener of [...listeners]) listener()
    },
  }
}

/** Build a supervisor over the Gateway remote and a test-held generation; the caller drives `drive.set`. */
async function supervisedModel(
  mock: RemoteMock,
  start: () => Promise<TestClient>,
  follow: StreamScript,
  initialGeneration?: { id: number },
): Promise<{ model: ClientWorkspaceModel; supervisor: WorkspaceStreamSupervisor; drive: GenerationDrive }> {
  mock.stream(FOLLOW, follow)
  const client = await start()
  const remote = client.ctx.remote
  const model = new ClientWorkspaceModel(remote.workspace)
  const drive = driveableGeneration()
  if (initialGeneration !== undefined) drive.set(initialGeneration)
  const supervisor = new WorkspaceStreamSupervisor(remote, { generation: drive.generation }, model)
  supervisor.start()
  return { model, supervisor, drive }
}

/** One Workspace row shaped like the follow fixtures, for increment frames. */
function supervisedView(id: string): import('../src/types.ts').WorkspaceView {
  return {
    workspaceId: id as import('../src/types.ts').WorkspaceId,
    defaultEnvironmentId: id as import('@deepseek-ai/dsh-workspace/types').EnvironmentId,
    path: `/work/${id}`,
    title: id,
    sessionIds: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

/** Fail the test with the current snapshot so a missed transition is diagnosable. */
function failUnless(model: ClientWorkspaceModel, ready: (s: WorkspaceSnapshot) => boolean, message: string): void {
  const snapshot = model.getSnapshot()
  if (ready(snapshot)) return
  throw new Error(`${message}, got ${JSON.stringify(snapshot, (_k: string, v: unknown) => typeof v === 'function' ? undefined : v)}`)
}

describe('WorkspaceStreamSupervisor', () => {
  it('auto-rebuilds on service-unavailable and clears the retry state', async ({ mock, start }) => {
    const { model, supervisor, drive } = await supervisedModel(
      mock, start, followGenerations([serviceUnavailable(), openStream([baseline('recovered')])]),
    )
    drive.set({ id: 1 })
    onTestFinished(async () => { await supervisor.dispose() })

    await vi.waitFor(() => {
      failUnless(model, s => s.retry && s.error?.code === 'gateway/service-unavailable', 'awaiting the scheduled retry')
    }, { timeout: 5_000, interval: 50 })
    // The 1s backoff rebuilds the stream and lands a second-generation baseline.
    await vi.waitFor(() => {
      failUnless(model,
        s => s.phase === 'ready' && s.state === 'idle' && !s.retry && s.items[0]?.workspaceId === 'recovered',
        'awaiting the recovered baseline')
    }, { timeout: 5_000, interval: 100 })
    expect(mock.log.streams(FOLLOW).map(row => row.state)).toEqual(['failed', 'open'])
  }, COLD_BOOT_TIMEOUT_MS)

  it('keeps a non-retryable failure and schedules no automatic reopen', async ({ mock, start }) => {
    const { model, supervisor, drive } = await supervisedModel(mock, start, protocolViolation())
    drive.set({ id: 1 })
    onTestFinished(async () => { await supervisor.dispose() })

    await vi.waitFor(() => {
      failUnless(model, s => s.state === 'error', 'awaiting the terminal error state')
    }, { timeout: 5_000, interval: 50 })
    expect(model.getSnapshot()).toMatchObject({ retry: false, error: { code: 'gateway/protocol' } })
    // Leave the regular backoff window: a protocol failure schedules nothing.
    await new Promise(resolve => setTimeout(resolve, 1_400))
    expect(mock.log.streams(FOLLOW).map(row => row.state)).toEqual(['failed'])
    expect(mock.log.requests(FOLLOW)).toHaveLength(1)
  }, COLD_BOOT_TIMEOUT_MS)

  it('stays inert before a generation, opens on it, and reopens a dead stream on the next', async ({ mock, start }) => {
    const { model, supervisor, drive } = await supervisedModel(
      mock, start, followGenerations([protocolViolation(), openStream([baseline('regeneration')])]),
    )
    onTestFinished(async () => { await supervisor.dispose() })

    // With no connection generation the stream must not open at all.
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(mock.log.requests(FOLLOW)).toHaveLength(0)

    // The first generation opens the follow; its terminal failure keeps the error.
    drive.set({ id: 1 })
    await vi.waitFor(() => {
      failUnless(model, s => s.state === 'error', 'awaiting the terminal error state')
    }, { timeout: 5_000, interval: 50 })

    // A later generation reopens the dead stream and lands the baseline.
    drive.set({ id: 2 })
    await vi.waitFor(() => {
      failUnless(model,
        s => s.phase === 'ready' && s.items[0]?.workspaceId === 'regeneration',
        'awaiting the regeneration baseline')
    }, { timeout: 5_000, interval: 50 })
  }, COLD_BOOT_TIMEOUT_MS)

  it('restart() reopens a terminal-dead stream on demand', async ({ mock, start }) => {
    const { model, supervisor, drive } = await supervisedModel(
      mock, start, followGenerations([protocolViolation(), openStream([baseline('manual')])]),
    )
    drive.set({ id: 1 })
    onTestFinished(async () => { await supervisor.dispose() })

    await vi.waitFor(() => {
      failUnless(model, s => s.state === 'error', 'awaiting the terminal error state')
    }, { timeout: 5_000, interval: 50 })
    supervisor.restart()
    await vi.waitFor(() => {
      failUnless(model,
        s => s.phase === 'ready' && s.items[0]?.workspaceId === 'manual',
        'awaiting the manual restart baseline')
    }, { timeout: 5_000, interval: 50 })
  }, COLD_BOOT_TIMEOUT_MS)

  it('a manual restart cancels the scheduled backoff and rebuilds once', async ({ mock, start }) => {
    let opens = 0
    const alwaysUnavailable: StreamScript = (_args, stream) => {
      opens++
      stream.fail(new RemoteError('gateway/service-unavailable', 'still down', { endpoint: 'workspace/follow' }))
    }
    const { model, supervisor, drive } = await supervisedModel(mock, start, alwaysUnavailable)
    drive.set({ id: 1 })
    onTestFinished(async () => { await supervisor.dispose() })

    await vi.waitFor(() => {
      const snapshot = model.getSnapshot()
      if (!(opens > 0 && snapshot.retry)) {
        throw new Error(`awaiting the scheduled retry, got opens ${opens}, ${JSON.stringify(snapshot)}`)
      }
    }, { timeout: 5_000, interval: 50 })

    // The first backoff is pending; a manual restart replaces it immediately.
    supervisor.restart()
    await vi.waitFor(() => { if (opens < 2) throw new Error(`awaiting the manual reopen, still ${opens}`) })
    // The cancelled 1s timer must not fire a third open; the restarted stream's
    // own 2s backoff has not elapsed.
    await new Promise(resolve => setTimeout(resolve, 1_400))
    expect(opens).toBe(2)
    expect(mock.log.streams(FOLLOW).map(row => row.state)).toEqual(['failed', 'failed'])
  }, COLD_BOOT_TIMEOUT_MS)

  it('dispose cancels a pending retry and stops the stream', async ({ mock, start }) => {
    let opens = 0
    const client = await supervisedModel(mock, start, (_args, stream) => {
      opens++
      stream.fail(new RemoteError('gateway/service-unavailable', 'down', { endpoint: 'workspace/follow' }))
    })
    const { model, supervisor, drive } = client
    drive.set({ id: 1 })
    await vi.waitFor(() => {
      const snapshot = model.getSnapshot()
      if (!(opens > 0 && snapshot.retry)) {
        throw new Error(`awaiting the scheduled retry, got opens ${opens}, ${JSON.stringify(snapshot)}`)
      }
    }, { timeout: 5_000, interval: 50 })

    await supervisor.dispose()
    const before = opens
    // No retained timer may reopen the stream after disposal.
    await new Promise(resolve => setTimeout(resolve, 1_400))
    expect(opens).toBe(before)
    expect(mock.log.streams(FOLLOW).map(row => row.state)).toEqual(['failed'])
  }, COLD_BOOT_TIMEOUT_MS)

  it('start is idempotent: a second call opens no additional stream', async ({ mock, start }) => {
    const { supervisor, drive } = await supervisedModel(mock, start, openStream([baseline('only')]))
    onTestFinished(async () => { await supervisor.dispose() })
    drive.set({ id: 1 })
    await vi.waitFor(() => {
      if (mock.log.requests(FOLLOW).length !== 1) {
        throw new Error(`expected exactly one open, got ${mock.log.requests(FOLLOW).length}`)
      }
    }, { timeout: 5_000, interval: 50 })

    supervisor.start()
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(mock.log.requests(FOLLOW)).toHaveLength(1)
  }, COLD_BOOT_TIMEOUT_MS)

  it('opens the stream immediately when a generation already exists at start', async ({ mock, start }) => {
    const { model, supervisor } = await supervisedModel(
      mock, start, openStream([baseline('ready-generation')]), { id: 7 },
    )
    onTestFinished(async () => { await supervisor.dispose() })

    await vi.waitFor(() => {
      failUnless(model, s => s.phase === 'ready' && s.items[0]?.workspaceId === 'ready-generation',
        'awaiting the start-time baseline')
    }, { timeout: 5_000, interval: 50 })
    expect(mock.log.requests(FOLLOW)).toHaveLength(1)
  }, COLD_BOOT_TIMEOUT_MS)

  it('restart() on a live stream reopens its generation instead of rebuilding the object', async ({ mock, start }) => {
    const { model, supervisor, drive } = await supervisedModel(
      mock, start, followGenerations([openStream([baseline('first')]), openStream([baseline('second')])]),
    )
    onTestFinished(async () => { await supervisor.dispose() })
    drive.set({ id: 1 })
    await vi.waitFor(() => {
      failUnless(model, s => s.phase === 'ready' && s.items[0]?.workspaceId === 'first', 'awaiting the first baseline')
    }, { timeout: 5_000, interval: 50 })

    // The stream is alive: restart reopens the current generation only. A
    // rebuild would have disposed the old object first and logged a cancel.
    supervisor.restart()
    await vi.waitFor(() => {
      failUnless(model, s => s.items[0]?.workspaceId === 'second', 'awaiting the reopened baseline')
    }, { timeout: 5_000, interval: 50 })
    expect(mock.log.streams(FOLLOW).map(row => row.state)).toEqual(['cancelled', 'open'])
  }, COLD_BOOT_TIMEOUT_MS)

  it('ignores a generation notification that reports no active generation', async ({ mock, start }) => {
    let opens = 0
    const { model, supervisor, drive } = await supervisedModel(mock, start, (_args, stream) => {
      opens++
      stream.fail(new RemoteError('gateway/service-unavailable', 'down', { endpoint: 'workspace/follow' }))
    })
    onTestFinished(async () => { await supervisor.dispose() })
    drive.set({ id: 1 })
    await vi.waitFor(() => {
      failUnless(model, () => opens === 1, 'awaiting the first open')
    }, { timeout: 5_000, interval: 50 })

    // A reconnect gap reports undefined: the dead stream stays dead and the
    // scheduled backoff keeps its slot; no extra open races it.
    drive.set(undefined)
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(opens).toBe(1)
    expect(model.getSnapshot()).toMatchObject({ retry: true })
  }, COLD_BOOT_TIMEOUT_MS)

  it('dispose before any stream opened releases nothing and stays inert', async ({ mock, start }) => {
    const { supervisor, drive } = await supervisedModel(mock, start, openStream([baseline('never')]))
    await supervisor.dispose()
    expect(mock.log.requests(FOLLOW)).toHaveLength(0)

    // A later generation must not resurrect a disposed supervisor.
    drive.set({ id: 1 })
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(mock.log.requests(FOLLOW)).toHaveLength(0)
  }, COLD_BOOT_TIMEOUT_MS)

  it('applies follow increments through the supervised accept sink', async ({ mock, start }) => {
    let push: ((frame: unknown) => void) | undefined
    const live: StreamScript = (_args, stream) => {
      stream.push(baseline('one'))
      push = (frame: unknown) => { stream.push(frame) }
    }
    const { model, supervisor, drive } = await supervisedModel(mock, start, live)
    onTestFinished(async () => { await supervisor.dispose() })
    drive.set({ id: 1 })
    await vi.waitFor(() => {
      failUnless(model, s => s.phase === 'ready' && s.items[0]?.workspaceId === 'one', 'awaiting the baseline')
    }, { timeout: 5_000, interval: 50 })

    // Every increment kind must ride the same sink the direct stream used.
    push!({ type: 'upsert', workspace: { ...supervisedView('two'), updatedAt: '2026-02-01T00:00:00.000Z' } })
    push!({ type: 'order', workspaceIds: ['two', 'one'] })
    push!({ type: 'archived', archivedSessionIds: ['archived-session'] })
    push!({ type: 'pinned', pinnedSessionIds: ['pinned-session'] })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(model.getSnapshot().items.map(item => item.workspaceId)).toEqual(['two', 'one'])

    push!({ type: 'remove', workspaceId: 'one' })
    await new Promise(resolve => setTimeout(resolve, 50))
    const settled = model.getSnapshot()
    expect(settled.items.map(item => item.workspaceId)).toEqual(['two'])
    expect(settled.archivedSessionIds).toEqual(['archived-session'])
    expect(settled.pinnedSessionIds).toEqual(['pinned-session'])
  }, COLD_BOOT_TIMEOUT_MS)
})

describe('WorkspaceController.restartList', () => {
  it('forwards the manual restart to its supervisor', async ({ mock, start }) => {
    mock.load(workspaceWorld)
    const client = await start()
    const remote = client.ctx.remote
    const model = new ClientWorkspaceModel(remote.workspace)
    const drive = driveableGeneration()
    const supervisor = new WorkspaceStreamSupervisor(remote, { generation: drive.generation }, model)
    const restart = vi.spyOn(supervisor, 'restart')
    const controller = new WorkspaceController(client.ctx, model, supervisor)

    controller.restartList()
    expect(restart).toHaveBeenCalledOnce()
    restart.mockRestore()
  }, COLD_BOOT_TIMEOUT_MS)

  it('is a no-op without a supervisor', async ({ mock, start }) => {
    mock.load(workspaceWorld)
    const client = await start()
    const remote = client.ctx.remote
    const controller = new WorkspaceController(client.ctx, new ClientWorkspaceModel(remote.workspace))
    controller.restartList()
    expect(true).toBe(true)
  }, COLD_BOOT_TIMEOUT_MS)
})
