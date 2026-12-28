/**
 * workspace follow 流的监督器：终态失败后重建流对象，并对"receiver 服务未激活"
 * 这类可恢复失败做退避重试，使工作区列表具备与会话侧一致的自愈能力。
 * @author logic
 * @date 2026-11-06
 */

import { isRemoteFailure, type ClientRemote } from '@deepseek-ai/dsh-api-gateway/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteFailure } from '@deepseek-ai/dsh-typert-protocol'
import type { WorkspaceBaseline, WorkspaceId, WorkspaceView } from '../types.ts'
import { createWorkspaceStateStream, type WorkspaceStateStream } from './index.ts'
import type { ClientWorkspaceModel, WorkspaceFollowSink } from './model.ts'

/** service-unavailable 后的重建退避延迟（毫秒），封顶后保持末值。协议内重试节奏，同 RemoteStream 自身策略。 */
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 30_000]

/** 终态失败是否值得自动重建 follow 流。
 * 只有 `gateway/service-unavailable` 明确表示"receiver 服务未激活"，且不伴随连接
 * 世代变化，必须主动定时重试；其余码表示 Host 明确拒绝或协议违规，交给 UI 呈现并
 * 等待手动重试。
 *
 * @param error - 状态流上报的终态失败。
 * @returns true 表示应按退避自动重建 follow 流。
 */
export function isRetryableWorkspaceStreamFailure(error: RemoteFailure): boolean {
  return error.code === 'gateway/service-unavailable'
}

/**
 * 监督器消费的最小连接世代源：世代值本身只用于"是否已建立"的判断，
 * 结构上兼容 `ConnectionHandle` 的 `generation` 成员。
 */
export interface WorkspaceGenerationSource {
  readonly generation: {
    /** 当前世代，未建立时为 undefined。 */
    getSnapshot(): object | undefined
    /** 订阅世代建立、替换与丢失；返回退订函数。 */
    subscribe(listener: () => void): () => void
  }
}

/**
 * Reconnecting Workspace 状态流的所有者。
 * - 连接世代建立时（`connection.generation` 有值）立即重开当前流（活流只重开
 *   generation，保留已发布的基线），与 session-controller 的连接世代策略对齐；
 * - `gateway/service-unavailable` 终态失败按退避表重建流对象（死流的 lifetime 不可
 *   复位，只能重建）；其余终态失败保持错误呈现并等待 `restart()` 手动重试。
 */
export class WorkspaceStreamSupervisor {
  private current: WorkspaceStateStream | undefined
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private retryAttempt = 0
  private alive = false
  private started = false
  private disposeGeneration: (() => void) | undefined

  /**
   * @param remote - Client Remote face 携带 workspace 命名空间与流工厂。
   * @param connection - Host 连接世代源，世代建立时触发流重开。
   * @param model - 状态流写入的工作区模型。
   */
  constructor(
    private readonly remote: ClientRemote,
    private readonly connection: WorkspaceGenerationSource,
    private readonly model: ClientWorkspaceModel,
  ) {}

  /**
   * 首次建立流并订阅连接世代变化；重复调用惰性。
   * 世代已就绪时立即建立（apply 时最常见）；否则等世代建立事件驱动重开。
   */
  start(): void {
    if (this.started) return
    this.started = true
    this.disposeGeneration = this.connection.generation.subscribe(() => { this.onGeneration() })
    if (this.connection.generation.getSnapshot() !== undefined) this.restart()
  }

  /** 重开当前流（活流只重开 generation）或重建已死流的流对象；取消未排定的自动重试。 */
  restart(): void {
    this.cancelRetry()
    if (this.alive) {
      this.current?.restart()
      return
    }
    this.rebuild()
  }

  /** 永久停止：退订世代、清定时器并释放当前流。 */
  async dispose(): Promise<void> {
    this.disposeGeneration?.()
    this.disposeGeneration = undefined
    this.cancelRetry()
    const stream = this.current
    this.current = undefined
    this.alive = false
    if (stream !== undefined) await stream.dispose()
  }

  private onGeneration(): void {
    if (this.connection.generation.getSnapshot() === undefined) return
    this.restart()
  }

  private rebuild(): void {
    const opening = createWorkspaceStateStream(this.remote, {
      accept: this.accept(),
      carrierFailed: () => { this.model.handleCarrierFailure() },
      failed: (error: unknown) => { this.onFailed(error) },
    })
    this.alive = true
    const previous = this.current
    this.current = opening
    // 旧流对象已死（lifetime 已 abort），dispose 幂等保险。
    void previous?.dispose()
    opening.start()
  }

  private onFailed(error: unknown): void {
    this.alive = false
    // 保持现状语义：非 RemoteFailure 会经模型向上抛出。
    this.model.handleStreamFailure(error)
    if (!isRemoteFailure(error) || !isRetryableWorkspaceStreamFailure(error)) return
    this.model.handleRetryScheduled(error)
    const delay = RETRY_DELAYS_MS[Math.min(this.retryAttempt, RETRY_DELAYS_MS.length - 1)]
    this.retryAttempt++
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      this.rebuild()
    }, delay)
  }

  private cancelRetry(): void {
    if (this.retryTimer === undefined) return
    clearTimeout(this.retryTimer)
    this.retryTimer = undefined
  }

  /** 基线被接受即复位退避计数：连续失败从零重新累计。 */
  private accept(): WorkspaceFollowSink {
    return {
      replaceBaseline: (value: WorkspaceBaseline) => {
        this.model.replaceBaseline(value)
        this.retryAttempt = 0
      },
      upsertEnvironment: (environment) => { this.model.upsertEnvironment(environment) },
      removeEnvironment: (id) => { this.model.removeEnvironment(id) },
      upsertView: (workspace: WorkspaceView) => { this.model.upsertView(workspace) },
      removeView: (workspaceId: WorkspaceId) => { this.model.removeView(workspaceId) },
      replaceOrder: (workspaceIds: readonly WorkspaceId[]) => { this.model.replaceOrder(workspaceIds) },
      replaceArchived: (archivedSessionIds: readonly SessionId[]) => { this.model.replaceArchived(archivedSessionIds) },
      replacePinned: (pinnedSessionIds: readonly SessionId[]) => { this.model.replacePinned(pinnedSessionIds) },
    }
  }
}
