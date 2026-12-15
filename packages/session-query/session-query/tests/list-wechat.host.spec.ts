/**
 * applySessionListMetadata 对 wechat 来源消息的活跃时间处理：
 * wechat 是真人从微信驱动的外部输入（fork 约定），与本地 user 同等推进 lastPromptAt。
 * @author logic
 * @date 2026-10-09
 */

import { describe, expect, it } from 'vitest'

import type { SessionEvent } from '@deepseek-ai/dsh-session'

import { sessionListMetadataDefinition } from '../src/list-metadata.ts'
const applySessionListMetadata = sessionListMetadataDefinition.apply

/** 最小可用的 user/message 事件构造。 */
function userMessage(time: number, kind: 'user' | 'wechat' | string): SessionEvent {
  return {
    type: 'user/message',
    seq: 1,
    time,
    data: {
      id: 'm-1',
      content: [{ type: 'text', text: 'hi' }],
      source: { kind },
    },
  } as unknown as SessionEvent
}

describe('applySessionListMetadata wechat source', () => {
  it('advances lastPromptAt for a wechat user message (same as local user)', () => {
    const result = applySessionListMetadata(
      { blank: false, lastPromptAt: null },
      userMessage(1_000, 'wechat'),
    )
    expect(result.lastPromptAt).toBe(1_000)
  })

  it('keeps lastPromptAt for non-user non-wechat sources (e.g. skill-injection)', () => {
    const result = applySessionListMetadata(
      { blank: false, lastPromptAt: 500 },
      userMessage(2_000, 'skill-invocation'),
    )
    expect(result.lastPromptAt).toBe(500)
  })

  it('advances for local user too (regression guard)', () => {
    const result = applySessionListMetadata(
      { blank: false, lastPromptAt: null },
      userMessage(3_000, 'user'),
    )
    expect(result.lastPromptAt).toBe(3_000)
  })
})
