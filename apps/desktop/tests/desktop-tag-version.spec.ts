/**
 * 版本 tag 自动递增创建的单测：下一个版本由已发布历史推导而非人工
 * 记忆，这里用注入的 git 替身覆盖递增、起点、防回退、防重名与干净树
 * 约束，不依赖真实仓库状态。
 * @author logic
 * @date 2026-09-29
 */

import { describe, expect, it } from 'vitest'
import { createDesktopVersionTag, planDesktopVersionTag } from '../scripts/desktop-tag-version.ts'

/** git 替身：按子命令路由预置输出，并记录全部调用。 */
function gitStub(options: { pointsAtHead?: string; mergedTags?: string; existingTag?: string; status?: string } = {}) {
  const calls: string[][] = []
  const created: string[][] = []
  return {
    calls,
    created,
    run: (command: string, args: readonly string[]): string => {
      if (command !== 'git') throw new Error(`unexpected command: ${command}`)
      calls.push([...args])
      if (args[0] === 'tag' && args[1] === '--points-at') return options.pointsAtHead ?? ''
      if (args[0] === 'tag' && args[1] === '--list' && args[2] === '--merged') return options.mergedTags ?? ''
      if (args[0] === 'tag' && args[1] === '--list') return options.existingTag ?? ''
      if (args[0] === 'status') return options.status ?? ''
      if (args[0] === 'tag' && args[1] === '-a') {
        created.push([...args])
        return ''
      }
      throw new Error(`unexpected git call: ${args.join(' ')}`)
    },
  }
}

describe('desktop tag version', () => {
  it('starts at the first release when no version tag exists', () => {
    const stub = gitStub({ mergedTags: 'dsh-v0.1.7-alpha.1\n' })
    expect(createDesktopVersionTag({ repositoryRoot: '.', run: stub.run })).toEqual({
      tag: 'v1.0.9', version: '1.0.9', base: undefined,
    })
    expect(stub.created).toEqual([['tag', '-a', 'v1.0.9', '-m', 'HeyBuddy 1.0.9']])
  })

  it('increments patch by default after the highest published tag', () => {
    const stub = gitStub({ mergedTags: 'v1.0.9\ndsh-v0.1.7-alpha.1\nv1.0.10\n' })
    expect(createDesktopVersionTag({ repositoryRoot: '.', run: stub.run }).version).toBe('1.0.11')
  })

  it('increments minor or major on request', () => {
    const tags = { mergedTags: 'v1.0.10\n' }
    expect(createDesktopVersionTag({ repositoryRoot: '.', bump: 'minor', run: gitStub(tags).run }).version).toBe('1.1.0')
    expect(createDesktopVersionTag({ repositoryRoot: '.', bump: 'major', run: gitStub(tags).run }).version).toBe('2.0.0')
  })

  it('settles a prerelease base onto its release when incrementing', () => {
    // semver 中 1.1.0-rc.1 的 patch 递增是 1.1.0 本身，候选版收尾即正式版。
    const stub = gitStub({ mergedTags: 'v1.1.0-rc.1\n' })
    expect(createDesktopVersionTag({ repositoryRoot: '.', run: stub.run }).version).toBe('1.1.0')
  })

  it('accepts an explicit greater version with a prerelease', () => {
    const stub = gitStub({ mergedTags: 'v1.0.10\n' })
    const creation = createDesktopVersionTag({ repositoryRoot: '.', bump: '1.2.0-rc.1', run: stub.run })
    expect(creation.version).toBe('1.2.0-rc.1')
    expect(stub.created).toEqual([['tag', '-a', 'v1.2.0-rc.1', '-m', 'HeyBuddy 1.2.0-rc.1']])
  })

  it('rejects an explicit version that does not outrank the published one', () => {
    const stub = gitStub({ mergedTags: 'v1.0.10\n' })
    expect(() => createDesktopVersionTag({ repositoryRoot: '.', bump: '1.0.9', run: stub.run }))
      .toThrow(/does not outrank the published 1\.0\.10/u)
  })

  it('rejects an explicit version that equals the published one', () => {
    const stub = gitStub({ mergedTags: 'v1.0.10\n' })
    expect(() => createDesktopVersionTag({ repositoryRoot: '.', bump: '1.0.10', run: stub.run }))
      .toThrow(/does not outrank the published 1\.0\.10/u)
  })

  it.each(['tonight', '1.0', '1.0.9+build'])('rejects %j as the bump argument', (bump) => {
    expect(() => createDesktopVersionTag({ repositoryRoot: '.', bump, run: gitStub().run }))
      .toThrow(/neither patch\/minor\/major nor a SemVer version/u)
  })

  it('refuses to reuse an existing tag name', () => {
    // 历史最高是 1.0.9，但 v1.0.10 已被（别的分支）占用。
    const stub = gitStub({ mergedTags: 'v1.0.9\n', existingTag: 'v1.0.10\n' })
    expect(() => createDesktopVersionTag({ repositoryRoot: '.', run: stub.run })).toThrow(/v1\.0\.10 already exists/u)
    expect(stub.created).toEqual([])
  })

  it('requires a clean tracked tree before creating the tag', () => {
    const stub = gitStub({ mergedTags: 'v1.0.9\n', status: ' M apps/desktop/package.json\n' })
    expect(() => createDesktopVersionTag({ repositoryRoot: '.', run: stub.run })).toThrow(/uncommitted changes/u)
    expect(stub.created).toEqual([])
  })

  it('plans the existing tag when HEAD already carries one', () => {
    // 上个版本发布后没有新提交：计划直接沿用现有 tag，不创建下一个。
    const stub = gitStub({ pointsAtHead: 'v1.0.10\n', mergedTags: 'v1.0.10\n' })
    expect(planDesktopVersionTag({ repositoryRoot: '.', run: stub.run })).toEqual({
      existing: { tag: 'v1.0.10', version: '1.0.10' },
      next: undefined,
    })
    expect(stub.created).toEqual([])
  })

  it('plans the next tag without creating it', () => {
    // 有新提交（HEAD 无版本 tag）：计划给出下一个版本，但不落任何 tag。
    const stub = gitStub({ mergedTags: 'v1.0.9\n' })
    expect(planDesktopVersionTag({ repositoryRoot: '.', run: stub.run })).toEqual({
      existing: undefined,
      next: { tag: 'v1.0.10', version: '1.0.10', base: '1.0.9' },
    })
    expect(stub.created).toEqual([])
  })

  it('refuses to create when HEAD already carries a version tag', () => {
    // 无变更不发布：同一提交重复打 tag 会产生歧义版本。
    const stub = gitStub({ pointsAtHead: 'v1.0.10\n', mergedTags: 'v1.0.10\n' })
    expect(() => createDesktopVersionTag({ repositoryRoot: '.', run: stub.run }))
      .toThrow(/HEAD already carries v1\.0\.10/u)
    expect(stub.created).toEqual([])
  })

  it('derives independent win7-x64-v and win7-ia32-v tags without colliding with v*', () => {
    const stub = gitStub({ mergedTags: 'v1.2.0\nwin7-x64-v1.0.36\nwin7-ia32-v1.0.2\n' })
    expect(createDesktopVersionTag({ repositoryRoot: '.', prefix: 'win7-x64-v', run: stub.run })).toEqual({
      tag: 'win7-x64-v1.0.37', version: '1.0.37', base: '1.0.36',
    })
    expect(createDesktopVersionTag({ repositoryRoot: '.', prefix: 'win7-ia32-v', run: stub.run })).toEqual({
      tag: 'win7-ia32-v1.0.3', version: '1.0.3', base: '1.0.2',
    })
    expect(stub.created).toEqual([
      ['tag', '-a', 'win7-x64-v1.0.37', '-m', 'HeyBuddy Win7 1.0.37'],
      ['tag', '-a', 'win7-ia32-v1.0.3', '-m', 'HeyBuddy Win7 1.0.3'],
    ])
  })
})
