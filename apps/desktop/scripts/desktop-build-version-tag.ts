/**
 * 从 git tag 读取构建版本号，tag 是桌面构建版本的唯一来源。
 *
 * 每个对外分发的安装包都必须能从版本号回到它的源码：构建前先打
 * `v<semver>` tag（如 `v1.0.9`），打包入口在解析版本时读取指向 HEAD
 * 的版本 tag，把 tag 携带的版本交给 electron-builder，从而进入产物
 * 文件名、安装器元数据与安装后的 `app.getVersion()`——网关更新源正是
 * 用安装包文件名中的版本与运行中版本做 `semver.gt` 比较。因此：
 *
 *   - HEAD 上没有版本 tag 时直接失败：没有版本可取的构建不该产出
 *     安装包，报错信息给出打 tag 的用法；
 *   - `v` 开头却不是合法 SemVer 的 tag（如 `v1.0`）点名失败，而不是
 *     静默忽略，避免"明明打了 tag"的困惑；
 *   - 多个版本 tag 指向同一提交时失败：构建版本不允许有歧义；
 *   - 已跟踪文件存在未提交改动时失败：版本号必须严格代表源码状态，
 *     指向 tag 的树不能混入 tag 之外的修改。未跟踪文件不参与判断，
 *     因为构建输出与本地目录常驻未跟踪状态。
 *
 * @author logic
 * @date 2026-09-29
 */

import { execFileSync } from 'node:child_process'
import { parse } from 'semver'

/** 版本 tag 的形态：`v` 紧跟完整 SemVer 版本。 */
const VERSION_TAG_PREFIX = 'v'

/** 一次读取允许 `git tag --points-at HEAD` 返回的最大行数，防御异常仓库。 */
const MAX_TAGS = 16

/** 从 git 读取的结果：指向 HEAD 的版本 tag 与它携带的版本号。 */
export interface DesktopVersionTag {
  /** 形如 `v1.0.9` 的 tag 名。 */
  readonly tag: string
  /** SemVer 规范化后的版本号，如 `1.0.9`。 */
  readonly version: string
}

/** git 命令执行器，可注入替身以便测试。 */
export type GitRunner = (args: readonly string[]) => string

/** 报错信息中最多展示的未提交改动条目数。 */
const MAX_DIRTY_ENTRIES = 5

/**
 * 断言已跟踪文件没有未提交改动。
 *
 * 版本号必须精确代表源码状态：指向 tag 的树不能混入 tag 之外的修改，
 * 创建 tag 前同样如此。只看已跟踪文件，未跟踪目录（构建输出、本地
 * 资料）常驻未跟踪状态，不影响判断。
 * @param git - git 执行器。
 * @param label - 报错信息中说明场景的标签（如即将创建的 tag 名）。
 * @throws Error 当已跟踪文件存在未提交改动时。
 * @author logic
 * @date 2026-09-29
 */
export function assertTrackedTreeClean(git: GitRunner, label: string): void {
  const dirty = git(['status', '--porcelain', '--untracked-files=no']).split('\n')
    .map(line => line.trim()).filter(line => line !== '')
  if (dirty.length > 0) {
    const shown = dirty.slice(0, MAX_DIRTY_ENTRIES).join('; ')
    throw new Error(`desktop build version tag: tracked files have uncommitted changes under ${label} (${
      shown}${dirty.length > MAX_DIRTY_ENTRIES ? `; and ${String(dirty.length - MAX_DIRTY_ENTRIES)} more` : ''
    }); commit or stash them before packaging`)
  }
}

/**
 * 判定一个 tag 名是否携带合法且无 build metadata 的 SemVer 版本。
 * @param tag - 待判定的 tag 名。
 * @returns 规范化后的版本号；不合法时返回 undefined。
 */
export function parseDesktopVersionTag(tag: string): string | undefined {
  if (!tag.startsWith(VERSION_TAG_PREFIX)) return undefined
  const version = parse(tag.slice(VERSION_TAG_PREFIX.length), { loose: false })
  // build metadata 不参与优先级比较，两个携带它的版本对更新源是同一个
  // 版本，因此版本 tag 不接受它。
  if (version === null || version.build.length > 0) return undefined
  return version.version
}

/**
 * 读取指向 HEAD 的版本 tag，并校验构建前置条件。
 * @param repositoryRoot - 待打包的仓库根目录。
 * @param options.git - 可注入的 git 执行器；缺省同步执行真实 git。
 * @param options.whenMissing - HEAD 无版本 tag 时报错（默认）还是返回
 *   undefined（交由调用方决定是否自动创建下一个 tag）。
 * @returns 指向 HEAD 的版本 tag 及其携带的版本号；无 tag 且选择返回
 *   undefined 时为 undefined。
 * @throws Error 当 HEAD 无版本 tag（默认行为）、tag 名不合法、多个版本
 *   tag 歧义，或已跟踪文件存在未提交改动时。
 */
export function readDesktopVersionTag(
  repositoryRoot: string,
  options: { readonly git?: GitRunner; readonly whenMissing?: 'error' | 'undefined' } = {},
): DesktopVersionTag | undefined {
  const git: GitRunner = options.git
    ?? (args => execFileSync('git', [...args], { cwd: repositoryRoot, encoding: 'utf8' }).trim())
  const tags = git(['tag', '--points-at', 'HEAD']).split('\n').map(line => line.trim()).filter(line => line !== '')
  if (tags.length > MAX_TAGS) {
    throw new Error(`desktop build version tag: HEAD carries ${String(tags.length)} tags, refusing to pick one`)
  }
  const found: DesktopVersionTag[] = []
  for (const tag of tags) {
    const version = parseDesktopVersionTag(tag)
    if (version !== undefined) found.push({ tag, version })
  }
  if (found.length === 0) {
    const malformed = tags.filter(tag => tag.startsWith(VERSION_TAG_PREFIX))
    if (malformed.length > 0) {
      throw new Error(`desktop build version tag: ${malformed.join(', ')} ${
        malformed.length === 1 ? 'is not a valid version tag' : 'are not valid version tags'
      }; expected v<major>.<minor>.<patch>[-<prerelease>] such as v1.0.9`)
    }
    if (options.whenMissing === 'undefined') return undefined
    throw new Error('desktop build version tag: HEAD carries no v<semver> tag; '
      + 'tag the commit first, e.g. git tag -a v1.0.9 -m "HeyBuddy 1.0.9"')
  }
  if (found.length > 1) {
    throw new Error(`desktop build version tag: HEAD carries several version tags (${
      found.map(entry => entry.tag).join(', ')}); keep exactly one to name the build`)
  }
  // 版本号必须精确代表源码状态，已跟踪文件不得有未提交改动。
  assertTrackedTreeClean(git, found[0]!.tag)
  return found[0]!
}
