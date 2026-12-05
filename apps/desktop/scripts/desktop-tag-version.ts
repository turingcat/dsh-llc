/**
 * 计算并创建下一个桌面版本 tag：有变更提交才发新版本。
 *
 * 发版版本号由 `v<semver>` tag 决定。HEAD 已有版本 tag 说明上个版本发布
 * 后没有新提交，直接沿用即可；没有 tag 才创建下一个——读取当前提交历史
 * （`--merged HEAD`）上已发布的最高版本，默认递增 patch（`1.0.9` →
 * `1.0.10`），也可以指定 `minor` / `major` 或显式版本。仓库尚无任何版本
 * tag 时从 `1.0.9` 起步——HeyBuddy 的第一个发布版本。创建前要求已跟踪
 * 文件干净（与打包时的版本解析同一约束）；显式指定的版本必须高于当前
 * 最高版本，因为更新源只对更高版本提示更新。构建入口按同一计划工作：
 * 有变更自动打 tag，无变更沿用现有 tag（`--check` 只报告不创建）。
 *
 * 用法：
 *   pnpm --dir apps/desktop run tag:version            # patch +1
 *   pnpm --dir apps/desktop run tag:version minor      # 次版本 +1
 *   pnpm --dir apps/desktop run tag:version 2.0.0-rc.1 # 显式版本
 *
 * @author logic
 * @date 2026-09-29
 */

import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { gt, inc, parse } from 'semver'
import {
  DESKTOP_VERSION_TAG_PREFIX,
  assertTrackedTreeClean,
  desktopVersionTagPrefix,
  parseDesktopVersionTag,
  readDesktopVersionTag,
  type DesktopVersionTag,
  type DesktopVersionTagPrefix,
  type GitRunner,
} from './desktop-build-version-tag.ts'

/** 仓库根目录：本脚本位于 apps/desktop/scripts，根在上三级。 */
const REPOSITORY_ROOT = resolve(import.meta.dirname, '..', '..', '..')

/** HeyBuddy 的第一个发布版本：仓库尚无版本 tag 时的起点。 */
const FIRST_VERSION = '1.0.9'

/** 允许的递增方式。 */
const BUMPS = new Set(['patch', 'minor', 'major'])

/** 一次创建动作的结果：新 tag、它携带的版本、递增所基于的最高历史版本。 */
export interface DesktopVersionTagCreation {
  readonly tag: string
  readonly version: string
  /** 递增所基于的最高历史版本；首版没有历史，为 undefined。 */
  readonly base: string | undefined
}

/** 本次构建的版本 tag 计划：HEAD 现有 tag，或将要创建的下一个，二者恰有其一。 */
export interface DesktopVersionTagPlan {
  /** HEAD 上已有的版本 tag；无（自上个版本 tag 后有新提交，或首版）为 undefined。 */
  readonly existing: DesktopVersionTag | undefined
  /** 无 existing 时将要创建的下一个 tag；有 existing 时为 undefined。 */
  readonly next: DesktopVersionTagCreation | undefined
}

/** git 执行选项：仓库根目录、可选递增参数与 tag 前缀 + 可注入执行器。 */
interface DesktopGitOptions {
  readonly repositoryRoot: string
  /** 递增参数：缺省 patch；或 patch/minor/major；或显式 SemVer 版本。 */
  readonly bump?: string | undefined
  /** 版本 tag 前缀；缺省 `v`。 */
  readonly prefix?: DesktopVersionTagPrefix | undefined
  readonly run?: (command: string, args: readonly string[]) => string
}

/**
 * 构造 git 执行器：注入替身供测试，缺省同步执行真实 git。
 * @param options - 仓库根目录与可选执行器。
 * @returns git 执行器。
 */
function gitRunnerFor(options: DesktopGitOptions): GitRunner {
  const run = options.run
  if (run !== undefined) return args => run('git', args)
  return args => execFileSync('git', [...args], { cwd: options.repositoryRoot, encoding: 'utf8' }).trim()
}

/**
 * 解析命令行请求的版本动作。
 * @param request - 命令行参数：缺省 patch；或 patch/minor/major；或显式 SemVer 版本。
 * @returns 递增方式或显式版本。
 * @throws Error 当参数既不是递增方式也不是合法版本时。
 */
function resolveBump(request: string | undefined): { readonly bump: 'patch' | 'minor' | 'major' } | { readonly explicit: string } {
  if (request === undefined || BUMPS.has(request)) return { bump: (request ?? 'patch') as 'patch' | 'minor' | 'major' }
  const version = parse(request, { loose: false })
  if (version === null || version.build.length > 0) {
    throw new Error(`desktop tag version: ${JSON.stringify(request)} is neither patch/minor/major nor a SemVer version without build metadata`)
  }
  return { explicit: version.version }
}

/**
 * 从已发布历史推导下一个版本。
 * @param git - git 执行器。
 * @param bump - 递增参数，缺省 patch。
 * @returns 递增所基于的最高历史版本与下一个版本。
 * @throws Error 当参数非法、显式版本不高于历史最高、或无法推导时。
 */
function computeNextVersion(
  git: GitRunner,
  bump: string | undefined,
  prefix: DesktopVersionTagPrefix,
): { readonly base: string | undefined; readonly next: string } {
  // 只统计当前提交历史可达的 tag：别的分支上更高的版本不代表本线已发布。
  const history = git(['tag', '--list', '--merged', 'HEAD'])
    .split('\n').map(line => line.trim()).filter(line => line !== '')
  const published = history
    .map(tag => parseDesktopVersionTag(tag, prefix))
    .filter((version): version is string => version !== undefined)
  const base = published.reduce<string | undefined>(
    (highest, version) => highest === undefined || gt(version, highest) ? version : highest,
    undefined)
  const action = resolveBump(bump)
  const next = 'explicit' in action
    ? action.explicit
    : base === undefined
      ? FIRST_VERSION
      : inc(base, action.bump)
  if (next === null) throw new Error(`desktop tag version: cannot derive the next version from ${String(base)}`)
  if (base !== undefined && 'explicit' in action && !gt(next, base)) {
    throw new Error(`desktop tag version: ${next} does not outrank the published ${base}; `
      + 'update sources only offer a greater version')
  }
  return { base, next }
}

/**
 * 计划本次构建的版本 tag，不创建任何东西。
 *
 * HEAD 已有版本 tag（自上个版本发布后没有新提交）→ existing；没有 →
 * next（下一个版本）。两条路径都要求已跟踪文件干净，与创建、打包同一
 * 约束——不干净的树不可能有确定的版本。
 * @param options - 仓库根目录、可选递增参数，以及可注入的 git 执行器。
 * @returns 版本 tag 计划。
 */
export function planDesktopVersionTag(options: DesktopGitOptions): DesktopVersionTagPlan {
  const git = gitRunnerFor(options)
  const prefix = options.prefix ?? DESKTOP_VERSION_TAG_PREFIX
  const existing = readDesktopVersionTag(options.repositoryRoot, { git, whenMissing: 'undefined', prefix })
  if (existing !== undefined) return { existing, next: undefined }
  const { base, next } = computeNextVersion(git, options.bump, prefix)
  const tag = `${prefix}${next}`
  if (git(['tag', '--list', tag]) !== '') {
    throw new Error(`desktop tag version: ${tag} already exists`)
  }
  assertTrackedTreeClean(git, tag)
  return { existing: undefined, next: { tag, version: next, base } }
}

/**
 * 创建下一个版本 tag。
 *
 * HEAD 已有版本 tag 时拒绝创建：同一提交没有新变更可发布，重复打 tag
 * 会产生歧义版本（构建读取时多 tag 报错）。
 * @param options - 仓库根目录、可选递增参数与 tag 前缀，以及可注入的 git 执行器。
 * @returns 创建结果；tag 已创建于当前 HEAD。
 * @throws Error 当 HEAD 已有版本 tag、树不干净、参数非法、显式版本不高
 *   于历史最高、或 tag 名已被占用时。
 */
export function createDesktopVersionTag(options: DesktopGitOptions): DesktopVersionTagCreation {
  const git = gitRunnerFor(options)
  const prefix = options.prefix ?? DESKTOP_VERSION_TAG_PREFIX
  const existing = readDesktopVersionTag(options.repositoryRoot, { git, whenMissing: 'undefined', prefix })
  if (existing !== undefined) {
    throw new Error(`desktop tag version: HEAD already carries ${existing.tag}; `
      + 'commit changes first — a version is only published for new commits')
  }
  const plan = planDesktopVersionTag(options)
  const creation = plan.next
  if (creation === undefined) throw new Error('desktop tag version: nothing to create')
  const label = prefix === DESKTOP_VERSION_TAG_PREFIX ? 'HeyBuddy' : 'HeyBuddy Win7'
  git(['tag', '-a', creation.tag, '-m', `${label} ${creation.version}`])
  return creation
}

if (process.argv[1] !== undefined && import.meta.filename === resolve(process.argv[1])) {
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
    throw new Error(`desktop tag version: unknown --desktop-target ${desktopTarget}; expected win-x64, win7-x64, or win7-ia32`)
  }
  const creation = createDesktopVersionTag({
    repositoryRoot: REPOSITORY_ROOT,
    bump: positionals[0],
    prefix: desktopVersionTagPrefix(desktopTarget),
  })
  const from = creation.base === undefined ? 'first release' : `after ${creation.base}`
  process.stdout.write(`desktop tag version: created ${creation.tag} (${from}); push it and package:\n`
    + `  git push origin ${creation.tag}\n`)
}
