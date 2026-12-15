// @vitest-environment jsdom
import { allowAllAccess, contextMenuHook, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { en, zh } from '../src/client/locales.ts'
import type { ChangelogEntry } from '../src/client/changelog.ts'
import { AboutDialog } from '../src/client/AboutDialog.tsx'
import { AboutRow } from '../src/client/AboutRow.tsx'
import { DesktopAboutSource } from '../src/client/about-source.ts'

// 受控 changelog 数据：组件读取的模块被 mock，各用例按需装填，弹窗的
// 列表/空态/截断提示/徽标行为不再依赖仓库里的真实数据。
const bundled = vi.hoisted(() => ({ entries: [] as ChangelogEntry[] }))
vi.mock('../src/client/changelog.ts', () => ({ CHANGELOG: bundled.entries, CHANGELOG_VIEW_LIMIT: 10 }))

/** 装填受控 changelog 数据；组件与断言读到的是同一数组。 */
function setChangelog(...entries: ChangelogEntry[]): void {
  bundled.entries.splice(0, bundled.entries.length, ...entries)
}

/** 单条受控条目：en 文案给定，zh 按前缀镜像以便断言。 */
function changelogEntry(version: string, enNotes: readonly string[] = ['First change', 'Second change']): ChangelogEntry {
  return { version, date: '2026-09-30', notes: { zh: enNotes.map(note => `中文：${note}`), en: [...enNotes] } }
}

// Every fixture carries the resource hook the resources plugin merges into GlobalStandardProps.
const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} })) as GlobalStandardProps['useResource']
const usePanelInfo: GlobalStandardProps['usePanelInfo'] = selector => selector({ activePanelId: null })

// Global standard kit stubs: none of these components consume the hooks.
const unusedHook = (() => { throw new Error('unused by the About row') }) as never
const kit = {
  useSessions: unusedHook, useSessionStatus: unusedHook,
  usePanelInfo, useSessionRetainInfo: () => undefined, useResource, useWorkspaces: unusedHook,
  ...allowAllAccess,
  useContextMenu: contextMenuHook(),
  ...responsiveHooks(), ...themeHooks(),
}

type SeatT = Parameters<typeof AboutRow>[0]['t']

function translator(dictionary: Record<string, string>): SeatT {
  return ((key: string, params?: Record<string, unknown>) => {
    let text = dictionary[key] ?? key
    for (const [name, value] of Object.entries(params ?? {})) text = text.replace(`{${name}}`, String(value))
    return text
  }) as SeatT
}

afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals() })

describe('About row', () => {
  it('renders the labels and records one open request per click', () => {
    const requestAbout = vi.fn()
    render(<AboutRow {...kit} t={translator(en)} requestAbout={requestAbout} />)
    expect(screen.getByText('About HeyBuddy')).toBeTruthy()
    expect(screen.getByText('Product information and release notes')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'About HeyBuddy' }))
    fireEvent.click(screen.getByRole('button', { name: 'About HeyBuddy' }))
    expect(requestAbout).toHaveBeenCalledTimes(2)
    // The row itself owns no dialog; the settings shell root does.
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('About dialog', () => {
  function mountDialog(dictionary: Record<string, string>, resolveNotes: (notes: { zh: string[]; en: string[] }) => readonly string[]) {
    return render(
      <AboutDialog open onClose={() => {}} t={translator(dictionary)} resolveNotes={resolveNotes} />,
    )
  }

  it('shows the About face with the installed version', () => {
    setChangelog(changelogEntry('1.0.9'))
    vi.stubEnv('DSH_CLIENT_VERSION', '1.0.9')
    mountDialog(en, notes => notes.en)
    expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('About HeyBuddy')
    expect(screen.getByText('Current version: 1.0.9')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'View release notes' })).toBeTruthy()
  })

  it('shows only the newest release entries with the current one marked', () => {
    // 11 条受控条目（新到旧）：恰好溢出单屏窗口一条，用于截断提示。
    setChangelog(...Array.from({ length: 11 }, (_, index) => changelogEntry(`1.0.${String(11 - index)}`)))
    vi.stubEnv('DSH_CLIENT_VERSION', '1.0.11')
    mountDialog(en, notes => notes.en)
    fireEvent.click(screen.getByRole('button', { name: 'View release notes' }))
    expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('Release notes')
    for (const version of ['1.0.11', '1.0.10', '1.0.9', '1.0.8', '1.0.7', '1.0.6', '1.0.5', '1.0.4', '1.0.3', '1.0.2']) {
      expect(screen.getByText(`V${version}`)).toBeTruthy()
    }
    expect(screen.queryByText('V1.0.1')).toBeNull()
    expect(screen.getByText('Showing the latest 10 releases')).toBeTruthy()
    expect(screen.getAllByText('Current').length).toBe(1)
  })

  it('hides the truncation hint while every release fits one view', () => {
    setChangelog(changelogEntry('1.0.9'))
    vi.stubEnv('DSH_CLIENT_VERSION', '1.0.9')
    mountDialog(en, notes => notes.en)
    fireEvent.click(screen.getByRole('button', { name: 'View release notes' }))
    expect(screen.getByText('V1.0.9')).toBeTruthy()
    expect(screen.queryByText(/Showing the latest/u)).toBeNull()
  })

  it('renders the empty state when no entries are bundled', () => {
    setChangelog()
    vi.stubEnv('DSH_CLIENT_VERSION', '1.0.9')
    mountDialog(en, notes => notes.en)
    fireEvent.click(screen.getByRole('button', { name: 'View release notes' }))
    expect(screen.getByText('No release notes yet')).toBeTruthy()
    expect(screen.queryByText(/^V\d/u)).toBeNull()
    expect(screen.queryByText(/Showing the latest/u)).toBeNull()
    expect(screen.queryByText('Current')).toBeNull()
  })

  it('returns to the About face with Back and closes on Escape', () => {
    setChangelog(changelogEntry('1.0.9'))
    vi.stubEnv('DSH_CLIENT_VERSION', '1.0.9')
    const onClose = vi.fn()
    render(<AboutDialog open onClose={onClose} t={translator(en)} resolveNotes={notes => notes.en} />)
    fireEvent.click(screen.getByRole('button', { name: 'View release notes' }))
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('About HeyBuddy')
    expect(screen.getByText('Current version: 1.0.9')).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('renders the Chinese notes through the zh dictionary and resolver', () => {
    setChangelog(...Array.from({ length: 11 }, (_, index) => changelogEntry(`1.0.${String(11 - index)}`)))
    vi.stubEnv('DSH_CLIENT_VERSION', '1.0.11')
    mountDialog(zh, notes => notes.zh)
    fireEvent.click(screen.getByRole('button', { name: '查看更新内容' }))
    expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('更新内容')
    expect(screen.getByText('仅显示最近 10 条版本更新')).toBeTruthy()
    // 受控条目默认文案相同，10 条可见条目都会渲染同一条 zh 文案。
    expect(screen.getAllByText('中文：First change').length).toBe(10)
    expect(screen.getAllByText('当前').length).toBe(1)
  })

  it('omits the version line and Current badge when a partial build has no version metadata', () => {
    setChangelog(changelogEntry('1.0.9'))
    vi.stubEnv('DSH_CLIENT_VERSION', undefined)
    mountDialog(en, notes => notes.en)
    expect(screen.queryByText(/Current version:/u)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'View release notes' }))
    expect(screen.queryByText('Current')).toBeNull()
  })

  it('omits the Current badge when the installed version has no entry', () => {
    setChangelog(changelogEntry('1.0.9'))
    vi.stubEnv('DSH_CLIENT_VERSION', '9.9.9')
    mountDialog(en, notes => notes.en)
    fireEvent.click(screen.getByRole('button', { name: 'View release notes' }))
    expect(screen.getByText('V1.0.9')).toBeTruthy()
    expect(screen.queryByText('Current')).toBeNull()
  })

  it('prefers the Desktop shell runtime appVersion over the build-time DSH_CLIENT_VERSION', () => {
    setChangelog(changelogEntry('1.1.0-rc.1'), changelogEntry('0.2.0-rc.3'))
    vi.stubEnv('DSH_CLIENT_VERSION', '0.2.0-rc.3')
    vi.stubGlobal('dshDesktop', { protocolVersion: 1, appVersion: '1.1.0-rc.1' })
    mountDialog(zh, notes => notes.zh)
    expect(screen.getByText('当前版本：1.1.0-rc.1')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '查看更新内容' }))
    const badges = screen.getAllByText('当前')
    expect(badges).toHaveLength(1)
    expect(badges[0]?.closest('li')?.textContent).toContain('V1.1.0-rc.1')
  })
})

describe('bundled changelog contract', () => {
  // 真实文件不经 mock 读取：这是对仓库内 changelog.json 本身的契约断言。
  it('ships written, index-aligned release entries', async () => {
    const actual = await vi.importActual<typeof import('../src/client/changelog.ts')>('../src/client/changelog.ts')
    expect(actual.CHANGELOG.length).toBeGreaterThan(0)
    for (const entry of actual.CHANGELOG) {
      expect(entry.version).toMatch(/^\d+\.\d+\.\d+/u)
      expect(entry.date).toMatch(/^\d{4}-\d{2}-\d{2}$/u)
      expect(entry.notes.zh.length).toBe(entry.notes.en.length)
      expect(entry.notes.zh.length).toBeGreaterThan(0)
      // 脚手架的 TODO 占位不允许进入提交的 changelog。
      for (const note of [...entry.notes.zh, ...entry.notes.en]) {
        expect(note.startsWith('TODO:')).toBe(false)
      }
    }
  })
})

describe('DesktopAboutSource', () => {
  it('relays carrier requests, accepts local requests, and detaches on dispose', () => {
    let carrier: () => void = () => {}
    const subscribe = vi.fn((listener: () => void) => {
      carrier = listener
      return () => { carrier = () => {} }
    })
    const source = new DesktopAboutSource({ subscribe })
    const seen: number[] = []
    const off = source.store.subscribe(() => { seen.push(source.store.getSnapshot()) })
    carrier()
    source.request()
    source.dispose()
    carrier()
    source.request()
    expect(seen).toEqual([1, 2])
    off()
  })

  it('stays at zero without a carrier', () => {
    const source = new DesktopAboutSource(undefined)
    expect(source.store.getSnapshot()).toBe(0)
    source.dispose()
  })
})
