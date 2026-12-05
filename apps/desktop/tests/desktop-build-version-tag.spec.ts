/**
 * git 版本 tag 读取的单测：tag 是构建版本的唯一来源，无 tag、tag 名
 * 不合法、多 tag 歧义、已跟踪文件未提交这四种状态都必须让打包失败，
 * 因此这里用注入的 git 替身逐一覆盖，不依赖真实仓库状态。
 * @author logic
 * @date 2026-09-29
 */

import { describe, expect, it } from 'vitest'
import {
  desktopVersionTagPrefix,
  readDesktopVersionTag,
  WIN7_IA32_VERSION_TAG_PREFIX,
  WIN7_X64_VERSION_TAG_PREFIX,
} from '../scripts/desktop-build-version-tag.ts'

/** 一次用例的 git 替身：按子命令返回预置输出，并记录全部调用。 */
function gitStub(tagOutput: string, statusOutput = '') {
  const calls: string[][] = []
  return {
    calls,
    git: (args: readonly string[]): string => {
      calls.push([...args])
      if (args[0] === 'tag') return tagOutput
      if (args[0] === 'status') return statusOutput
      throw new Error(`unexpected git call: ${args.join(' ')}`)
    },
  }
}

describe('desktop build version tag', () => {
  it('reads the version tag pointing at HEAD', () => {
    const stub = gitStub('v1.0.9\n')
    expect(readDesktopVersionTag('.', { git: stub.git })).toEqual({ tag: 'v1.0.9', version: '1.0.9' })
    expect(stub.calls[0]).toEqual(['tag', '--points-at', 'HEAD'])
  })

  it('normalizes and keeps prerelease versions', () => {
    const tagged = readDesktopVersionTag('.', { git: gitStub('v1.1.0-rc.1\n').git })
    expect(tagged?.version).toBe('1.1.0-rc.1')
  })

  it('can return undefined for a missing tag instead of failing', () => {
    // 打包入口据 undefined 判断"自上个版本后有新提交"，自动创建下一个 tag。
    expect(readDesktopVersionTag('.', { git: gitStub('').git, whenMissing: 'undefined' })).toBeUndefined()
    expect(() => readDesktopVersionTag('.', { git: gitStub('v1.0\n').git, whenMissing: 'undefined' }))
      .toThrow(/not a valid version tag/u)
  })

  it('ignores unrelated tag prefixes such as the npm family', () => {
    // 只有 dsh-v* 指向 HEAD 时视为没有版本 tag，而不是把它当版本来源。
    expect(() => readDesktopVersionTag('.', { git: gitStub('dsh-v0.1.7-alpha.1\n').git }))
      .toThrow(/no v<semver> tag/u)
  })

  it('fails when HEAD carries no version tag', () => {
    expect(() => readDesktopVersionTag('.', { git: gitStub('').git }))
      .toThrow(/no v<semver> tag.*git tag -a v/u)
  })

  it('names a malformed v-prefixed tag instead of ignoring it', () => {
    expect(() => readDesktopVersionTag('.', { git: gitStub('v1.0\n').git }))
      .toThrow(/v1\.0 .*not a valid version tag/u)
    // build metadata 不参与更新源的优先级比较，版本 tag 不接受它。
    expect(() => readDesktopVersionTag('.', { git: gitStub('v1.0.9+build.1\n').git }))
      .toThrow(/v1\.0\.9\+build\.1 .*not a valid version tag/u)
  })

  it('fails when several version tags point at HEAD', () => {
    expect(() => readDesktopVersionTag('.', { git: gitStub('v1.0.9\nv1.0.10\n').git }))
      .toThrow(/several version tags \(v1\.0\.9, v1\.0\.10\)/u)
  })

  it('rejects uncommitted changes to tracked files', () => {
    const stub = gitStub('v1.0.9\n', ' M apps/desktop/package.json\nM  apps/desktop/scripts/package-target.ts\n')
    expect(() => readDesktopVersionTag('.', { git: stub.git })).toThrow(/uncommitted changes/u)
    // 只看已跟踪文件：git status 必须以 --untracked-files=no 运行。
    expect(stub.calls.at(-1)).toEqual(['status', '--porcelain', '--untracked-files=no'])
  })

  it('checks tracked changes only, so untracked directories never block a build', () => {
    // --untracked-files=no 的输出只含已跟踪文件的改动；空输出即干净。
    const tagged = readDesktopVersionTag('.', { git: gitStub('v1.0.9\n', '').git })
    expect(tagged?.version).toBe('1.0.9')
  })

  it('keeps v, win7-x64-v, and win7-ia32-v tag series isolated on the same commit', () => {
    const stub = gitStub('v1.2.0\nwin7-x64-v1.0.37\nwin7-ia32-v1.0.12\n')
    expect(readDesktopVersionTag('.', { git: stub.git })).toEqual({ tag: 'v1.2.0', version: '1.2.0' })
    expect(readDesktopVersionTag('.', { git: stub.git, prefix: WIN7_X64_VERSION_TAG_PREFIX }))
      .toEqual({ tag: 'win7-x64-v1.0.37', version: '1.0.37' })
    expect(readDesktopVersionTag('.', { git: stub.git, prefix: WIN7_IA32_VERSION_TAG_PREFIX }))
      .toEqual({ tag: 'win7-ia32-v1.0.12', version: '1.0.12' })
    expect(desktopVersionTagPrefix('win7-x64')).toBe(WIN7_X64_VERSION_TAG_PREFIX)
    expect(desktopVersionTagPrefix('win7-ia32')).toBe(WIN7_IA32_VERSION_TAG_PREFIX)
    expect(desktopVersionTagPrefix('win-x64')).toBe('v')
  })
})
