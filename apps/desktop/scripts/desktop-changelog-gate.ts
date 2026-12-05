/**
 * 打包发布门禁：校验内置更新日志与本次构建版本一致。
 *
 * 桌面端"关于"弹窗的版本更新内容来自打包内置的 changelog.json（新到旧
 * 排序）。发条目与发版本必须同步：漏写条目，用户看到的更新内容就落后
 * 于实际安装的版本；条目领先于未发布的版本，同样是在展示不存在的发
 * 布。因此打包入口在解析出 tag 来源的构建版本后、创建任何 tag 之前调
 * 用本门禁，断言 changelog.json 最新条目的 version 与构建版本完全一
 * 致，不一致、没有任何条目、或最新条目仍是脚手架占位文案时直接失败，
 * 报错信息给出补条目的脚手架命令。本模块只读不写。
 *
 * @author logic
 * @date 2026-09-30
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** 打包内置更新日志相对仓库根的路径，门禁与脚手架命令共用。 */
export const DESKTOP_CHANGELOG_RELATIVE_PATH = 'packages/client/ui-settings-general/src/client/changelog.json'

/** 脚手架写入的占位文案前缀，门禁据此识别"条目还没有人工撰写"。 */
const PLACEHOLDER_PREFIX = 'TODO:'

/** changelog.json 单个条目中门禁需要读取的字段，其余字段（date 等）原样透传。 */
export interface DesktopChangelogEntry {
  /** 条目版本号，形如 `1.0.9`。 */
  readonly version: string
  /** 双语更新说明，zh 与 en 按索引对齐。 */
  readonly notes: { readonly zh: readonly string[]; readonly en: readonly string[] }
}

/** 文件读取器，可注入替身供测试。 */
export type ChangelogReader = (path: string) => string

/**
 * 读取并解析打包内置的 changelog.json。
 * @param options.repositoryRoot - 仓库根目录。
 * @param options.read - 可注入的文件读取器；缺省同步读真实文件。
 * @returns 解析出的条目数组（文件内新到旧）。
 * @throws Error 当文件不是合法 JSON 或结构不是数组时。
 * @author logic
 * @date 2026-09-30
 */
export function readDesktopChangelog(options: {
  readonly repositoryRoot: string
  readonly read?: ChangelogReader
}): readonly DesktopChangelogEntry[] {
  const path = join(options.repositoryRoot, DESKTOP_CHANGELOG_RELATIVE_PATH)
  const read = options.read ?? (source => readFileSync(source, 'utf8'))
  let parsed: unknown
  try {
    parsed = JSON.parse(read(path))
  } catch (error) {
    throw new Error(`desktop changelog gate: ${path} is not valid JSON (${String(error)})`)
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`desktop changelog gate: ${path} must contain a JSON array of entries`)
  }
  return parsed as readonly DesktopChangelogEntry[]
}

/**
 * 断言最新条目仍是人工撰写过的正式文案。
 * @param entry - changelog.json 的最新条目。
 * @param version - 该条目的版本号，用于报错定位。
 * @throws Error 当 zh/en 任一为空或仍含脚手架占位文案时。
 * @author logic
 * @date 2026-09-30
 */
function assertEntryWritten(entry: DesktopChangelogEntry, version: string): void {
  for (const [language, notes] of Object.entries(entry.notes)) {
    if (notes.length === 0 || notes.some(note => note.startsWith(PLACEHOLDER_PREFIX))) {
      throw new Error(`desktop changelog gate: the latest entry (${version}) still carries placeholder ${language} notes; `
        + 'fill in the release notes before packaging')
    }
  }
}

/**
 * 校验内置更新日志覆盖本次构建版本：最新条目的 version 必须与构建版本
 * 完全一致，且文案已人工撰写。
 * @param options.repositoryRoot - 仓库根目录。
 * @param options.version - 本次打包发布的构建版本（tag 来源，已规范化）。
 * @param options.read - 可注入的文件读取器；缺省同步读真实文件。
 * @throws Error 当没有任何条目、最新条目版本与构建版本不一致、或最新
 *   条目仍是占位文案时；报错信息包含补条目的脚手架命令。
 * @author logic
 * @date 2026-09-30
 */
export function assertDesktopChangelogCoversVersion(options: {
  readonly repositoryRoot: string
  readonly version: string
  readonly read?: ChangelogReader
}): void {
  const entries = readDesktopChangelog(options)
  const [latest] = entries
  if (latest === undefined) {
    throw new Error('desktop changelog gate: the bundled changelog has no entries; '
      + `add one for ${options.version}: pnpm --dir apps/desktop run changelog:entry ${options.version}`)
  }
  if (latest.version !== options.version) {
    throw new Error(`desktop changelog gate: the bundled changelog latest entry is ${String(latest.version)} `
      + `but this build publishes ${options.version}; add an entry first: `
      + `pnpm --dir apps/desktop run changelog:entry ${options.version}, `
      + 'then commit it before packaging')
  }
  assertEntryWritten(latest, options.version)
}
