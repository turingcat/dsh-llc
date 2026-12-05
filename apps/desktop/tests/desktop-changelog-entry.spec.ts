/**
 * 更新日志条目脚手架的单测：日期格式、占位条目形状、头插与防重、序列
 * 化格式，以及缺省版本取自注入的 tag 计划（HEAD 已有 tag 用它、没有取
 * 下一个），显式版本参数走 SemVer 校验。
 * @author logic
 * @date 2026-09-30
 */

import { describe, expect, it } from 'vitest'
import { planDesktopVersionTag, type DesktopVersionTagPlan } from '../scripts/desktop-tag-version.ts'
import {
  buildDesktopChangelogEntry,
  desktopChangelogEntryDate,
  formatDesktopChangelog,
  insertDesktopChangelogEntry,
  parseDesktopChangelogVersion,
  resolveDesktopChangelogEntryVersion,
} from '../scripts/desktop-changelog-entry.ts'

/** 已有条目：门禁读取面之外的 date 等字段原样保留。 */
const existing = [
  { version: '1.0.9', date: '2026-09-30', notes: { zh: ['正式说明'], en: ['Written note'] } },
]

/** tag 计划替身：返回给定计划并忽略入参。 */
function planStub(plan: DesktopVersionTagPlan): typeof planDesktopVersionTag {
  return () => plan
}

describe('desktop changelog entry', () => {
  it('formats the local date with zero padding', () => {
    // 注入固定时钟：月、日个位数必须补零。
    expect(desktopChangelogEntryDate(() => new Date(2026, 8, 5))).toBe('2026-09-05')
    expect(desktopChangelogEntryDate(() => new Date(2026, 10, 30))).toBe('2026-11-30')
  })

  it('builds a placeholder entry with TODO notes in both languages', () => {
    const entry = buildDesktopChangelogEntry('1.0.10', '2026-09-30')
    expect(entry.version).toBe('1.0.10')
    expect(entry.date).toBe('2026-09-30')
    expect(entry.notes.zh.length).toBe(1)
    expect(entry.notes.zh[0]!.startsWith('TODO:')).toBe(true)
    expect(entry.notes.en.length).toBe(1)
    expect(entry.notes.en[0]!.startsWith('TODO:')).toBe(true)
  })

  it('inserts at the head and keeps the existing order', () => {
    const next = insertDesktopChangelogEntry(existing, buildDesktopChangelogEntry('1.0.10', '2026-09-30'))
    expect(next.map(entry => entry.version)).toEqual(['1.0.10', '1.0.9'])
  })

  it('refuses a duplicate entry version', () => {
    // 重复版本会破坏新到旧列表与渲染 key 的唯一性。
    expect(() => insertDesktopChangelogEntry(existing, buildDesktopChangelogEntry('1.0.9', '2026-09-30')))
      .toThrow(/1\.0\.9 already has an entry/u)
  })

  it('formats with two-space indent and exactly one trailing newline', () => {
    const text = formatDesktopChangelog(insertDesktopChangelogEntry(existing, buildDesktopChangelogEntry('1.0.10', '2026-09-30')))
    expect(text.endsWith('\n')).toBe(true)
    expect(text.endsWith('\n\n')).toBe(false)
    expect(text).toBe(`${JSON.stringify([
      { version: '1.0.10', date: '2026-09-30', notes: { zh: ['TODO: 待补充本版本中文更新说明'], en: ['TODO: fill in the English release notes'] } },
      ...existing,
    ], null, 2)}\n`)
  })

  it('accepts an explicit SemVer version without build metadata', () => {
    expect(parseDesktopChangelogVersion('v1.2.0-rc.1')).toBe('1.2.0-rc.1')
    expect(parseDesktopChangelogVersion('1.0.10')).toBe('1.0.10')
  })

  it.each(['patch', '1.0', '1.0.9+build'])('rejects %j as an explicit version', (request) => {
    expect(() => parseDesktopChangelogVersion(request))
      .toThrow(/is not a SemVer version without build metadata/u)
  })

  it('defaults to the next planned tag when HEAD carries none', () => {
    // HEAD 无 tag：下一个打包会自动创建的版本就是要补条目的版本。
    const resolved = resolveDesktopChangelogEntryVersion(undefined, {
      repositoryRoot: '.',
      plan: planStub({ existing: undefined, next: { tag: 'v1.0.10', version: '1.0.10', base: '1.0.9' } }),
    })
    expect(resolved).toEqual({ version: '1.0.10', fromExistingTag: false })
  })

  it('defaults to the existing tag on HEAD and marks its origin', () => {
    const resolved = resolveDesktopChangelogEntryVersion(undefined, {
      repositoryRoot: '.',
      plan: planStub({ existing: { tag: 'v1.0.10', version: '1.0.10' }, next: undefined }),
    })
    expect(resolved).toEqual({ version: '1.0.10', fromExistingTag: true })
  })

  it('forwards the requested tag prefix to the version planner', () => {
    let seenPrefix: string | undefined
    const resolved = resolveDesktopChangelogEntryVersion(undefined, {
      repositoryRoot: '.',
      prefix: 'win7-ia32-v',
      plan: (options) => {
        seenPrefix = options.prefix
        return { existing: undefined, next: { tag: 'win7-ia32-v1.0.1', version: '1.0.1', base: undefined } }
      },
    })
    expect(seenPrefix).toBe('win7-ia32-v')
    expect(resolved).toEqual({ version: '1.0.1', fromExistingTag: false })
  })
})
