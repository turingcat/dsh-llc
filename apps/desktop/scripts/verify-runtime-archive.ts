/** Verify runtime bytes and executable permissions using ASAR records and physical unpacked files. */
import { createHash } from 'node:crypto'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { readAsar, type Node } from 'app-builder-lib/out/asar/asar.js'
import type { DesktopRuntimeDescriptor, DesktopRuntimeFile } from '../src/runtime-tree.ts'

/**
 * Compare the complete archived dsh tree with the sealed preparation inventory.
 * @param archivePath - Application ASAR file beside its unpacked directory.
 * @param expected - Verified preparation descriptor, including its complete file inventory.
 * @returns Resolves when bytes, file membership and meaningful executable permissions match.
 */
export async function verifyRuntimeArchive(archivePath: string, expected: DesktopRuntimeDescriptor): Promise<void> {
  const archive = await readAsar(archivePath)
  const descriptor = await archive.readFile(join('dsh', 'desktop-runtime.json'))
  if (!descriptor.equals(Buffer.from(`${JSON.stringify(expected, undefined, 2)}\n`))) {
    throw new Error('desktop runtime: archived descriptor differs from preparation')
  }
  const files: DesktopRuntimeFile[] = []
  const unpacked = new Set<string>()
  async function visit(node: Node, path: string): Promise<void> {
    if (node.link !== undefined) throw new Error(`desktop runtime: unexpected ASAR link ${path}`)
    if (node.files !== undefined) {
      for (const [name, child] of Object.entries(node.files)) await visit(child, path === '' ? name : `${path}/${name}`)
      return
    }
    const name = join('dsh', ...path.split('/'))
    const physical = node.unpacked === true ? await lstat(join(`${archivePath}.unpacked`, name)) : undefined
    if (physical !== undefined && !physical.isFile()) throw new Error(`desktop runtime: unexpected unpacked entry ${path}`)
    if (node.unpacked === true) unpacked.add(join(`${archivePath}.unpacked`, name))
    if (path === 'desktop-runtime.json') return
    const body = await archive.readFile(name)
    // ASAR stores only owner-execute; group/other-only executable files fail the inventory comparison.
    const executable = process.platform !== 'win32' && (physical !== undefined
      ? (physical.mode & 0o111) !== 0
      : node.executable === true)
    files.push({ path, bytes: body.byteLength, sha256: createHash('sha256').update(body).digest('hex'), executable })
  }
  await visit(archive.getFile('dsh', false), '')
  const entries = await readdir(join(`${archivePath}.unpacked`, 'dsh'), { recursive: true, withFileTypes: true })
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' && unpacked.size === 0) return []
      throw error
    })
  for (const entry of entries) {
    if (entry.isDirectory()) continue
    const path = join(entry.parentPath, entry.name)
    if (!entry.isFile() || !unpacked.has(path)) throw new Error(`desktop runtime: unexpected unpacked entry ${path}`)
  }
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  const differences = describeInventoryDifferences(files, expected.files)
  if (differences !== undefined) throw new Error(`desktop runtime: ASAR integrity verification failed; ${differences}`)
}

/**
 * 归并对比两侧已按 path 排序的文件清单，返回前几条差异描述；完全一致时返回 undefined。
 * @author logic
 * @date 2026-09-24
 * @param actual - 归档侧清单（已按 path 排序）。
 * @param expected - 准备期封存清单（已按 path 排序）。
 * @returns 差异摘要字符串（missing/extra/mismatch + 期望/实际字节数与 sha256 前 16 位），无差异时为 undefined。
 */
function describeInventoryDifferences(actual: readonly DesktopRuntimeFile[], expected: readonly DesktopRuntimeFile[]): string | undefined {
  const differences: string[] = []
  let index = 0
  let upcoming: DesktopRuntimeFile | undefined = expected[index]
  for (const file of actual) {
    while (upcoming !== undefined && upcoming.path < file.path) {
      differences.push(`missing ${upcoming.path} expected ${formatInventoryFile(upcoming)} actual <absent>`)
      index += 1
      upcoming = expected[index]
    }
    if (upcoming !== undefined && upcoming.path === file.path) {
      if (upcoming.bytes !== file.bytes || upcoming.sha256 !== file.sha256 || upcoming.executable !== file.executable) {
        differences.push(`mismatch ${file.path} expected ${formatInventoryFile(upcoming)} actual ${formatInventoryFile(file)}`)
      }
      index += 1
      upcoming = expected[index]
    } else differences.push(`extra ${file.path} expected <absent> actual ${formatInventoryFile(file)}`)
  }
  while (upcoming !== undefined) {
    differences.push(`missing ${upcoming.path} expected ${formatInventoryFile(upcoming)} actual <absent>`)
    index += 1
    upcoming = expected[index]
  }
  if (differences.length === 0) return undefined
  return `${differences.slice(0, 3).join('; ')}${differences.length > 3 ? `; +${differences.length - 3} more` : ''}`
}

/**
 * 把清单条目压缩为错误信息用的单段描述：字节数/sha256 前 16 位，可执行位仅在为真时标注。
 * @author logic
 * @date 2026-09-24
 */
function formatInventoryFile(file: DesktopRuntimeFile): string {
  return `${file.bytes}B/${file.sha256.slice(0, 16)}${file.executable ? ' exec' : ''}`
}
