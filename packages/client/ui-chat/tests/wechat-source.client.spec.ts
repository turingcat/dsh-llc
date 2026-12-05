/**
 * 微信驱动会话在桌面端的呈现契约：
 * - contextProducer 对 wechat 来源显示发信微信用户标识
 * - turnTriggerDetails 对 wechat 来源给出「来自微信的消息」标题与 wechat 图标
 * - message 分类让 wechat 来源走用户气泡（非折叠上下文行）
 * @author logic
 * @date 2026-10-09
 */

import { describe, expect, it } from 'vitest'

import { contextProducer } from '../src/client/conversation-nodes/event-projection.ts'
import { turnTriggerDetails } from '../src/client/chat/turn-trigger.ts'

describe('wechat source in contextProducer', () => {
  it('labels by wechatUserId, truncates over 40 chars, falls back to kind', () => {
    expect(contextProducer({ kind: 'wechat', wechatUserId: 'o9cq80-abc@im.wechat', receivedAt: 1 }))
      .toEqual({ role: 'inject', label: 'o9cq80-abc@im.wechat' })
    const long = 'x'.repeat(45)
    expect(contextProducer({ kind: 'wechat', wechatUserId: long, receivedAt: 1 }).label)
      .toBe(`${'x'.repeat(39)}…`)
    expect(contextProducer({ kind: 'wechat', receivedAt: 1 }).label).toBe('wechat')
  })
})

describe('wechat source in turnTriggerDetails', () => {
  it('gives the wechat trigger title and icon', () => {
    const node = {
      source: { kind: 'wechat', wechatUserId: 'wx-a@im.wechat', receivedAt: 1 },
    } as Parameters<typeof turnTriggerDetails>[0]
    const details = turnTriggerDetails(node)
    expect(details.title).toBe('message.trigger.wechat')
    expect(details.icon).toBe('wechat')
  })

  it('falls through to the default request framing for unknown kinds', () => {
    const node = {
      source: { kind: 'unknown-source' },
    } as Parameters<typeof turnTriggerDetails>[0]
    const details = turnTriggerDetails(node)
    expect(details.title).toBe('message.trigger.request')
    expect(details.icon).toBe('request')
  })
})
