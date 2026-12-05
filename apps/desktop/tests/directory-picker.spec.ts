import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow, IpcMainInvokeEvent, OpenDialogReturnValue, SaveDialogReturnValue } from 'electron'
import { DESKTOP_IPC } from '../src/ipc.ts'

const electron = vi.hoisted(() => ({
  handle: vi.fn<(channel: string, handler: (event: IpcMainInvokeEvent, arg?: unknown) => Promise<string | null>) => void>(),
  showOpenDialog: vi.fn<(window: BrowserWindow, options: unknown) => Promise<OpenDialogReturnValue>>(),
  showSaveDialog: vi.fn<(window: BrowserWindow, options: unknown) => Promise<SaveDialogReturnValue>>(),
  getPath: vi.fn<(name: string) => string>(() => '/Users/test/Downloads'),
}))
vi.mock('electron', () => ({ app: { getPath: electron.getPath }, ipcMain: { handle: electron.handle }, dialog: electron }))
const { installDesktopDirectoryPicker, installDesktopSaveFilePicker } = await import('../src/directory-picker.ts')

beforeEach(() => { vi.resetAllMocks() })

function createWindowFixture() {
  const frame = { url: 'dsh-app://app/' }
  const window = {
    webContents: { mainFrame: frame },
    isDestroyed: vi.fn(() => false),
    isMinimized: vi.fn(() => false),
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
  }
  let current: BrowserWindow | undefined = window as unknown as BrowserWindow
  const event = { sender: window.webContents, senderFrame: frame } as unknown as IpcMainInvokeEvent
  return { window, frame, event, getWindow: () => current, detach: () => { current = undefined } }
}

function fixture() {
  const base = createWindowFixture()
  installDesktopDirectoryPicker(base.getWindow)
  expect(electron.handle.mock.calls[0]?.[0]).toBe(DESKTOP_IPC.directoryPick)
  const handler = electron.handle.mock.calls[0]![1]
  return { ...base, handler }
}

describe('Desktop directory picker', () => {
  it('restores and focuses the parent window and shares an unanswered dialog', async () => {
    const f = fixture()
    f.window.isMinimized.mockReturnValue(true)
    let settle!: (value: OpenDialogReturnValue) => void
    electron.showOpenDialog.mockImplementation(() => new Promise((resolve) => { settle = resolve }))
    const first = f.handler(f.event)
    const second = f.handler(f.event)
    expect(electron.showOpenDialog).toHaveBeenCalledExactlyOnceWith(f.window, { properties: ['openDirectory', 'createDirectory'] })
    expect(f.window.restore).toHaveBeenCalledOnce()
    expect(f.window.show).toHaveBeenCalledOnce()
    expect(f.window.focus).toHaveBeenCalledOnce()
    settle({ canceled: false, filePaths: ['/workspace'] })
    await expect(Promise.all([first, second])).resolves.toEqual(['/workspace', '/workspace'])
    electron.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] })
    await expect(f.handler(f.event)).resolves.toBeNull()
    expect(electron.showOpenDialog).toHaveBeenCalledTimes(2)
  })

  it('releases a failed dialog so the user can retry', async () => {
    const f = fixture()
    electron.showOpenDialog.mockRejectedValueOnce(new Error('chooser failed'))
    await expect(f.handler(f.event)).rejects.toThrow('chooser failed')
    electron.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [] })
    await expect(f.handler(f.event)).resolves.toBeNull()
  })

  it('discards the selected path after the parent is destroyed', async () => {
    const f = fixture()
    electron.showOpenDialog.mockImplementation(async () => {
      f.window.isDestroyed.mockReturnValue(true)
      return { canceled: false, filePaths: ['/workspace'] }
    })
    await expect(f.handler(f.event)).resolves.toBeNull()
  })

  it('rejects other windows, subframes, shell pages, remote pages, and missing windows', async () => {
    const f = fixture()
    await expect(f.handler({ ...f.event, sender: {} } as IpcMainInvokeEvent)).rejects.toThrow('unowned renderer')
    await expect(f.handler({ ...f.event, senderFrame: {} } as IpcMainInvokeEvent)).rejects.toThrow('unowned renderer')
    for (const url of ['dsh-app://shell/startup.html', 'https://example.com/', 'http://127.0.0.1/']) {
      f.frame.url = url
      await expect(f.handler(f.event)).rejects.toThrow('unowned renderer')
    }
    f.window.isDestroyed.mockReturnValue(true)
    await expect(f.handler(f.event)).rejects.toThrow('unowned renderer')
    f.detach()
    await expect(f.handler(f.event)).rejects.toThrow('unowned renderer')
    expect(electron.showOpenDialog).not.toHaveBeenCalled()
  })
})

describe('Desktop save file picker', () => {
  function saveFixture() {
    const base = createWindowFixture()
    electron.getPath.mockReturnValue('/Users/test/Downloads')
    installDesktopSaveFilePicker(base.getWindow)
    const call = electron.handle.mock.calls.find(([channel]) => channel === DESKTOP_IPC.fileSavePick)
    expect(call).toBeTruthy()
    const handler = call![1]
    return { ...base, handler }
  }

  it('opens the native Save-As dialog with a sanitized default filename and returns null on cancel', async () => {
    const f = saveFixture()
    electron.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: '/Users/test/Desktop/报价表.xlsx' })
    await expect(f.handler(f.event, '../报价表.xlsx')).resolves.toBe('/Users/test/Desktop/报价表.xlsx')
    expect(electron.showSaveDialog).toHaveBeenCalledTimes(1)
    const [dialogWindow, dialogOptions] = electron.showSaveDialog.mock.calls[0]!
    expect(dialogWindow).toBe(f.window)
    expect((dialogOptions as { defaultPath?: string }).defaultPath).toContain('报价表.xlsx')
    electron.showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: '' })
    await expect(f.handler(f.event, 'report.pdf')).resolves.toBeNull()
  })

  it('rejects unowned renderers without opening a dialog', async () => {
    const f = saveFixture()
    f.frame.url = 'https://example.com/'
    await expect(f.handler(f.event, 'report.pdf')).rejects.toThrow('unowned renderer')
    expect(electron.showSaveDialog).not.toHaveBeenCalled()
  })
})
