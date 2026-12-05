/**
 * 更新日志发布门禁的单测：门禁要求 changelog.json 最新条目与构建版本
 * 一致且文案已撰写，这里用注入的文件读取替身覆盖一致通过、版本不一
 * 致、空数组、非法 JSON 与占位文案各失败路径，不依赖真实仓库数据。
 * @author logic
 * @date 2026-09-30
 */

import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import {
  DESKTOP_CHANGELOG_RELATIVE_PATH,
  assertDesktopChangelogCoversVersion,
  readDesktopChangelog,
} from '../scripts/desktop-changelog-gate.ts'

/** 一份合法 changelog JSON：单条已撰写条目。 */
const WRITTEN = JSON.stringify([{ version: '1.0.9', date: '2026-09-30', notes: { zh: ['正式说明'], en: ['Written note'] } }])

/** 读取替身：返回预置内容并记录收到的路径。 */
function readStub(content: string) {
  const paths: string[] = []
  return {
    paths,
    read: (path: string): string => {
      paths.push(path)
      return content
    },
  }
}

describe('desktop changelog gate', () => {
  it('passes when the latest entry matches the build version and is written', () => {
    const stub = readStub(WRITTEN)
    expect(() => assertDesktopChangelogCoversVersion({ repositoryRoot: '.', version: '1.0.9', read: stub.read })).not.toThrow()
  })

  it('reads the changelog at the fixed repository-relative path', () => {
    const stub = readStub(WRITTEN)
    assertDesktopChangelogCoversVersion({ repositoryRoot: 'root', version: '1.0.9', read: stub.read })
    expect(stub.paths).toEqual([join('root', DESKTOP_CHANGELOG_RELATIVE_PATH)])
  })

  it('fails naming both versions and the scaffold command on a mismatch', () => {
    const stub = readStub(WRITTEN)
    expect(() => assertDesktopChangelogCoversVersion({ repositoryRoot: '.', version: '1.0.10', read: stub.read }))
      .toThrow(/latest entry is 1\.0\.9 .* publishes 1\.0\.10.*changelog:entry 1\.0\.10/us)
  })

  it('fails with the scaffold command when no entries exist', () => {
    const stub = readStub('[]')
    expect(() => assertDesktopChangelogCoversVersion({ repositoryRoot: '.', version: '1.0.9', read: stub.read }))
      .toThrow(/has no entries.*changelog:entry 1\.0\.9/us)
  })

  it('fails on placeholder notes in the latest entry', () => {
    // 脚手架的 TODO 占位进入打包即失败：条目必须人工撰写后才可发布。
    const stub = readStub(JSON.stringify([{ version: '1.0.9', date: '2026-09-30', notes: { zh: ['TODO: 待补充'], en: ['Written'] } }]))
    expect(() => assertDesktopChangelogCoversVersion({ repositoryRoot: '.', version: '1.0.9', read: stub.read }))
      .toThrow(/placeholder zh notes/u)
    const empty = readStub(JSON.stringify([{ version: '1.0.9', date: '2026-09-30', notes: { zh: [], en: ['Written'] } }]))
    expect(() => assertDesktopChangelogCoversVersion({ repositoryRoot: '.', version: '1.0.9', read: empty.read }))
      .toThrow(/placeholder/u)
  })

  it('fails naming the file when it is not valid JSON or not an array', () => {
    const broken = readStub('{ not json')
    expect(() => readDesktopChangelog({ repositoryRoot: '.', read: broken.read })).toThrow(/not valid JSON/u)
    const notArray = readStub('{"version": "1.0.9"}')
    expect(() => readDesktopChangelog({ repositoryRoot: '.', read: notArray.read })).toThrow(/must contain a JSON array/u)
  })
})
