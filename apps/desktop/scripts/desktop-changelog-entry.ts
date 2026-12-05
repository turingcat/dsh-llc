/**
 * 更新日志条目脚手架：向打包内置的 changelog.json 头部插入新条目模板。
 *
 * 发版门禁（desktop-changelog-gate.ts）要求 changelog.json 最新条目的
 * 版本与本次构建版本一致，本命令就是补条目的入口：缺省版本取自版本
 * tag 计划（与打包入口同一计划：HEAD 已有 tag 用它，没有则取将要创建
 * 的下一个），也可显式指定版本提前拟稿。写入的是占位模板（zh/en 各一
 * 条 TODO 文案，date 取当天），人工填写后提交，再走打包——打包门禁会
 * 拒绝仍是占位的条目。同版本条目已存在时不重复写入（幂等），重复版本
 * 也会破坏新到旧列表与渲染 key 的唯一性。
 *
 * 用法：
 *   pnpm --dir apps/desktop run changelog:entry            # 版本来自 tag 计划
 *   pnpm --dir apps/desktop run changelog:entry 1.1.0-rc.1 # 显式版本
 *
 * @author logic
 * @date 2026-09-30
 */

import { renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parse } from 'semver'
import { planDesktopVersionTag } from './desktop-tag-version.ts'
import { desktopVersionTagPrefix, type DesktopVersionTagPrefix } from './desktop-build-version-tag.ts'
import { parseArgs } from 'node:util'
import {
  DESKTOP_CHANGELOG_RELATIVE_PATH,
  readDesktopChangelog,
  type DesktopChangelogEntry,
} from './desktop-changelog-gate.ts'

/** 仓库根目录：本脚本位于 apps/desktop/scripts，根在上三级。 */
const REPOSITORY_ROOT = resolve(import.meta.dirname, '..', '..', '..')

/** 脚手架写入的中文占位文案，填完后整条删除。 */
const PLACEHOLDER_ZH = 'TODO: 待补充本版本中文更新说明'

/** 脚手架写入的英文占位文案，填完后整条删除。 */
const PLACEHOLDER_EN = 'TODO: fill in the English release notes'

/** 脚手架写入的一条条目：在门禁读取面之上补上文件格式的 date 字段。 */
export interface DesktopChangelogEntryInput extends DesktopChangelogEntry {
  /** 发布日期（`YYYY-MM-DD`）。 */
  readonly date: string
}

/**
 * 格式化当天的日期。
 * @param now - 可注入的时钟，测试用；缺省取当前时间。
 * @returns 本地时区的 `YYYY-MM-DD` 日期字符串。
 * @author logic
 * @date 2026-09-30
 */
export function desktopChangelogEntryDate(now: () => Date = () => new Date()): string {
  const today = now()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${String(today.getFullYear())}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`
}

/**
 * 构造一条占位条目模板。
 * @param version - 条目版本号。
 * @param date - 发布日期（`YYYY-MM-DD`）。
 * @returns 头部插入用的新条目，zh/en 各一条 TODO 占位。
 * @author logic
 * @date 2026-09-30
 */
export function buildDesktopChangelogEntry(version: string, date: string): DesktopChangelogEntryInput {
  return { version, date, notes: { zh: [PLACEHOLDER_ZH], en: [PLACEHOLDER_EN] } }
}

/**
 * 把新条目插入列表头部。
 * @param existing - changelog.json 现有条目（新到旧）。
 * @param entry - 待插入的新条目。
 * @returns 新条目在头部的新列表。
 * @throws Error 当 existing 中已有同版本条目时。
 * @author logic
 * @date 2026-09-30
 */
export function insertDesktopChangelogEntry(
  existing: readonly DesktopChangelogEntry[],
  entry: DesktopChangelogEntry,
): readonly DesktopChangelogEntry[] {
  if (existing.some(other => other.version === entry.version)) {
    throw new Error(`desktop changelog entry: ${entry.version} already has an entry`)
  }
  return [entry, ...existing]
}

/**
 * 序列化整份 changelog：2 空格缩进，文件尾恰好一个换行。
 * @param entries - 全部条目（新到旧）。
 * @returns 可直接写盘的 JSON 文本。
 * @author logic
 * @date 2026-09-30
 */
export function formatDesktopChangelog(entries: readonly DesktopChangelogEntry[]): string {
  return `${JSON.stringify(entries, null, 2)}\n`
}

/**
 * 解析显式版本参数：必须是完整 SemVer 且不带 build metadata。
 * @param request - 命令行传入的版本字符串。
 * @returns 规范化后的版本号。
 * @throws Error 当参数不是合法版本时。
 * @author logic
 * @date 2026-09-30
 */
export function parseDesktopChangelogVersion(request: string): string {
  const version = parse(request, { loose: false })
  if (version === null || version.build.length > 0) {
    throw new Error(`desktop changelog entry: ${JSON.stringify(request)} is not a SemVer version without build metadata`)
  }
  return version.version
}

/**
 * 原子写入 changelog.json：先写临时文件再改名，失败不留半写文件。
 * @param path - changelog.json 的绝对路径。
 * @param content - 序列化后的完整 JSON 文本。
 * @author logic
 * @date 2026-09-30
 */
function writeDesktopChangelog(path: string, content: string): void {
  const temporaryPath = `${path}.tmp`
  writeFileSync(temporaryPath, content)
  renameSync(temporaryPath, path)
}

/**
 * 解析本次要补条目的版本：显式参数优先，缺省取版本 tag 计划。
 * @param request - 可选的显式版本参数。
 * @param options - 仓库根目录、可选 tag 计划注入函数及前缀。
 * @returns 条目版本号，及它是否来自 HEAD 上已有的 tag。
 * @throws Error 当参数非法或计划为空时。
 * @author logic
 * @date 2026-09-30
 */
export function resolveDesktopChangelogEntryVersion(
  request: string | undefined,
  options: {
    readonly repositoryRoot: string
    readonly plan?: typeof planDesktopVersionTag
    readonly prefix?: DesktopVersionTagPrefix | undefined
  },
): { readonly version: string; readonly fromExistingTag: boolean } {
  if (request !== undefined) return { version: parseDesktopChangelogVersion(request), fromExistingTag: false }
  const plan = (options.plan ?? planDesktopVersionTag)({ repositoryRoot: options.repositoryRoot, prefix: options.prefix })
  const planned = plan.existing ?? plan.next
  if (planned === undefined) throw new Error('desktop changelog entry: version tag plan is empty')
  return { version: planned.version, fromExistingTag: plan.existing !== undefined }
}

/** 命令行入口：解析版本、幂等检查、写入条目并打印后续步骤。 */
function main(): void {
  const repositoryRoot = REPOSITORY_ROOT
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { 'desktop-target': { type: 'string' } },
  })
  const desktopTarget = values['desktop-target']
  if (
    desktopTarget !== undefined
    && desktopTarget !== 'win-x64'
    && desktopTarget !== 'win7-x64'
    && desktopTarget !== 'win7-ia32'
  ) {
    throw new Error(`desktop changelog entry: unknown --desktop-target ${desktopTarget}; expected win-x64, win7-x64, or win7-ia32`)
  }
  const { version, fromExistingTag } = resolveDesktopChangelogEntryVersion(positionals[0], {
    repositoryRoot,
    prefix: desktopVersionTagPrefix(desktopTarget),
  })
  const path = join(repositoryRoot, DESKTOP_CHANGELOG_RELATIVE_PATH)
  const entries = readDesktopChangelog({ repositoryRoot })
  if (entries[0]?.version === version) {
    process.stdout.write(`desktop changelog entry: changelog already covers ${version}; nothing to add\n`)
    return
  }
  const entry = buildDesktopChangelogEntry(version, desktopChangelogEntryDate())
  writeDesktopChangelog(path, formatDesktopChangelog(insertDesktopChangelogEntry(entries, entry)))
  process.stdout.write(`desktop changelog entry: added ${version} to ${DESKTOP_CHANGELOG_RELATIVE_PATH}\n`)
  process.stdout.write('next steps:\n'
    + '  1. fill in the zh/en notes in the new entry (search for TODO)\n'
    + '  2. commit the entry (packaging requires a clean tracked tree)\n'
    + '  3. package: powershell -NoProfile -ExecutionPolicy Bypass -File .\\build-desktop-unsigned.ps1\n')
  if (fromExistingTag) {
    // HEAD 已有 tag 才走到这里：补条目并提交会让 HEAD 越过该 tag，下次
    // 打包将创建下一个版本；要保住原版本号需删 tag 后重打。
    process.stdout.write(`note: HEAD already carries the tag for ${version}; committing this entry moves HEAD past it, `
      + 'and the next package run creates the next version (or retag manually to keep this one)\n')
  }
}

if (process.argv[1] !== undefined && import.meta.filename === resolve(process.argv[1])) main()
