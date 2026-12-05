/** Window-owned workspace directory and file save dialogs for the local Desktop renderer. */

import { basename, join } from 'node:path'
import { app, dialog, ipcMain, type BrowserWindow } from 'electron'
import { DESKTOP_IPC, assertDesktopSender } from './ipc.ts'

/**
 * Install the application-lifetime directory picker IPC handler.
 * @param getWindow - Current local application window; shell pages and subframes cannot open dialogs.
 */
export function installDesktopDirectoryPicker(getWindow: () => BrowserWindow | undefined): void {
  const pending = new WeakMap<BrowserWindow, Promise<string | null>>()
  ipcMain.handle(DESKTOP_IPC.directoryPick, async (event) => {
    const window = getWindow()
    if (window === undefined || window.isDestroyed() || event.sender !== window.webContents
      || event.senderFrame !== window.webContents.mainFrame) {
      throw new Error('dsh desktop: rejected directory picker from an unowned renderer')
    }
    assertDesktopSender(event, ['app'])
    const existing = pending.get(window)
    if (existing !== undefined) return existing
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
    const result = dialog.showOpenDialog(window, { properties: ['openDirectory', 'createDirectory'] }).then(
      ({ canceled, filePaths }) => window.isDestroyed() || canceled ? null : filePaths[0] ?? null,
    ).finally(() => { pending.delete(window) })
    pending.set(window, result)
    return result
  })
}

function safeDefaultFilename(value: unknown): string {
  if (typeof value !== 'string') return 'attachment'
  const cleaned = basename(value.replace(/[\u0000-\u001f<>:"/\\|?*]/gu, '_').trim()).replace(/^\.+/u, '')
  return cleaned === '' || /^[_\s.]*$/u.test(cleaned) ? 'attachment' : cleaned
}

function defaultSavePath(filename: string): string {
  try {
    const downloads = app.getPath('downloads')
    if (typeof downloads === 'string' && downloads.trim() !== '') return join(downloads, filename)
  } catch {
    // app.getPath may throw in stripped environments; fall back to the bare filename.
  }
  return filename
}

/**
 * Install the application-lifetime Save-As dialog IPC handler.
 * @param getWindow - Current local application window; shell pages and subframes cannot open dialogs.
 */
export function installDesktopSaveFilePicker(getWindow: () => BrowserWindow | undefined): void {
  const pending = new WeakMap<BrowserWindow, Promise<string | null>>()
  ipcMain.handle(DESKTOP_IPC.fileSavePick, async (event, defaultFilename: unknown) => {
    const window = getWindow()
    if (window === undefined || window.isDestroyed() || event.sender !== window.webContents
      || event.senderFrame !== window.webContents.mainFrame) {
      throw new Error('dsh desktop: rejected save file picker from an unowned renderer')
    }
    assertDesktopSender(event, ['app'])
    const existing = pending.get(window)
    if (existing !== undefined) return existing
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
    const filename = safeDefaultFilename(defaultFilename)
    const result = dialog.showSaveDialog(window, { defaultPath: defaultSavePath(filename) }).then(
      ({ canceled, filePath }) => window.isDestroyed() || canceled || typeof filePath !== 'string' || filePath.trim() === ''
        ? null
        : filePath,
    ).finally(() => { pending.delete(window) })
    pending.set(window, result)
    return result
  })
}
