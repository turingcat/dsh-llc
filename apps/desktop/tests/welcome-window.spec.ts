import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveDesktopLocale } from '../src/locale.ts'
import { needsWelcome, WELCOME_IPC, type WelcomeApi } from '../src/welcome-api.ts'

const electron = vi.hoisted(() => ({
  create: vi.fn<(options: unknown) => ReturnType<typeof createWindow>>(),
  root: '/desktop-app',
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcRenderer: { invoke: vi.fn() },
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
}))
vi.mock('electron', () => ({
  contextBridge: electron.contextBridge,
  ipcRenderer: electron.ipcRenderer,
  app: { getAppPath: () => electron.root },
  BrowserWindow: vi.fn(function (options: unknown) { return electron.create(options) }),
  ipcMain: {
    handle: (name: string, handler: (event: unknown, ...args: unknown[]) => Promise<unknown>) => {
      if (electron.handlers.has(name)) throw new Error(`duplicate IPC handler: ${name}`)
      electron.handlers.set(name, handler)
    },
    removeHandler: (name: string) => electron.handlers.delete(name),
  },
}))

const { openWelcomeWindow, welcomeWindowOptions } = await import('../src/welcome-window.ts')

function createWindow() {
  return {
    webContents: {
      mainFrame: {},
      setWindowOpenHandler: vi.fn<(handler: () => { action: string }) => void>(),
      on: vi.fn<(name: string, handler: (event: { preventDefault(): void }) => void) => void>(),
    },
    loadFile: vi.fn<(path: string) => Promise<undefined>>().mockResolvedValue(undefined),
    isDestroyed: vi.fn().mockReturnValue(false),
    destroy: vi.fn(),
    show: vi.fn(),
    once: vi.fn<(name: string, callback: () => void) => void>(),
  }
}

beforeEach(() => { electron.create.mockReset(); electron.handlers.clear() })

const operations = {
  signIn: async (): Promise<{ ok: true; provisioned: boolean } | { ok: false; message: string }> => ({ ok: true, provisioned: true }),
  analyticsEnabled: async () => true,
  takeNotice: async () => undefined,
}

it('forwards both two-argument and verification submissions from the isolated welcome page', async () => {
  vi.stubGlobal('process', { ...process, platform: 'darwin', argv: ['--dsh-welcome-locale=en'] })
  try {
    await import('../src/preload-welcome.ts')
  } finally {
    vi.unstubAllGlobals()
  }
  const api = electron.contextBridge.exposeInMainWorld.mock.calls.find(([name]) => name === 'dshWelcome')?.[1] as WelcomeApi
  await api.signIn('user', 'pass')
  await api.signIn('user', 'pass', '012345')
  expect(electron.ipcRenderer.invoke.mock.calls).toEqual([
    [WELCOME_IPC.signIn, 'user', 'pass'],
    [WELCOME_IPC.signIn, 'user', 'pass', '012345'],
  ])
})

describe('desktop welcome window', () => {
  it.each(['darwin', 'win32', 'linux'] as const)('keeps the %s preview fixed-size, sandboxed, and on the solid login background', (platform) => {
    const options = welcomeWindowOptions(platform, resolveDesktopLocale('zh-CN'))
    expect(options).toMatchObject({
      width: 600, height: 700, useContentSize: true, center: true, show: false,
      resizable: false, maximizable: false, fullscreenable: false,
      backgroundColor: '#ffffff',
      webPreferences: {
        nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true,
        additionalArguments: ['--dsh-welcome-locale=zh-CN'],
      },
    })
    expect(options.webPreferences?.preload).toMatch(/preload-welcome\.cjs$/u)
    // One clear palette: no native blur material on any platform.
    expect(options.vibrancy).toBeUndefined()
    expect(options.visualEffectState).toBeUndefined()
    expect(options.backgroundMaterial).toBeUndefined()
    if (platform === 'darwin') {
      expect(options.trafficLightPosition).toEqual({ x: 21, y: 21 })
    } else if (platform === 'win32') {
      expect(options.titleBarOverlay).toEqual({ color: '#ffffff', symbolColor: '#0f1115', height: 42 })
    }
  })

  it('waits for its local document and blocks renderer navigation', async () => {
    const window = createWindow()
    const loaded = Promise.withResolvers<undefined>()
    window.loadFile.mockReturnValue(loaded.promise)
    electron.create.mockReturnValue(window)
    const opening = openWelcomeWindow(resolveDesktopLocale('en'), operations)
    expect(window.show).not.toHaveBeenCalled()
    expect(window.loadFile).toHaveBeenCalledWith(join(electron.root, 'renderer', 'welcome.html'))
    expect(window.webContents.setWindowOpenHandler.mock.calls[0]![0]()).toEqual({ action: 'deny' })
    const event = { preventDefault: vi.fn() }
    window.webContents.on.mock.calls[0]![1](event)
    expect(event.preventDefault).toHaveBeenCalledOnce()
    loaded.resolve(undefined)
    expect(await opening).toBe(window)
    expect(window.show).toHaveBeenCalledOnce()
  })

  it('destroys a window whose document fails to load', async () => {
    const window = createWindow()
    window.loadFile.mockRejectedValue(new Error('missing welcome document'))
    electron.create.mockReturnValue(window)
    await expect(openWelcomeWindow(resolveDesktopLocale('en'), operations)).rejects.toThrow('missing welcome document')
    expect(window.destroy).toHaveBeenCalledOnce()
    expect(electron.handlers.size).toBe(0)
    expect(window.show).not.toHaveBeenCalled()
  })

  it('does not show a window closed while its document was loading', async () => {
    const window = createWindow()
    window.isDestroyed.mockReturnValue(true)
    electron.create.mockReturnValue(window)
    await openWelcomeWindow(resolveDesktopLocale('en'), operations)
    expect(window.show).not.toHaveBeenCalled()
    expect(window.destroy).not.toHaveBeenCalled()
  })

  it('destroys the window and clears its handlers when the document fails to load', async () => {
    const window = createWindow()
    window.loadFile.mockRejectedValueOnce(new Error('document missing'))
    electron.create.mockReturnValue(window)
    await expect(openWelcomeWindow(resolveDesktopLocale('en'), operations)).rejects.toThrow('document missing')
    expect(window.destroy).toHaveBeenCalledOnce()
    expect(window.show).not.toHaveBeenCalled()
    expect(electron.handlers.size).toBe(0)
  })

  it('accepts sign-in only from its own top frame, validates credentials, and removes handlers on close', async () => {
    const window = createWindow()
    electron.create.mockReturnValue(window)
    const signIn = vi.fn(operations.signIn)
    const takeNotice = vi.fn(async () => 'session-expired' as const)
    await openWelcomeWindow(resolveDesktopLocale('en'), { ...operations, signIn, takeNotice })
    const own = { sender: window.webContents, senderFrame: window.webContents.mainFrame }
    const submit = electron.handlers.get(WELCOME_IPC.signIn)!
    await expect(submit({ sender: {}, senderFrame: {} }, 'user', 'pass')).rejects.toThrow('unowned frame')
    await expect(submit({ ...own, senderFrame: {} }, 'user', 'pass')).rejects.toThrow('unowned frame')
    for (const invalid of [
      ['', 'pass'], ['user', ''], ['user', 42], [undefined, 'pass'],
      ['x'.repeat(513), 'pass'], ['user', 'x'.repeat(513)],
    ] as const) {
      expect(await submit(own, invalid[0], invalid[1])).toEqual({ ok: false, message: '' })
    }
    expect(signIn).not.toHaveBeenCalled()
    expect(await submit(own, 'user', 'pass')).toEqual({ ok: true, provisioned: true })
    expect(signIn).toHaveBeenCalledExactlyOnceWith('user', 'pass')
    const take = electron.handlers.get(WELCOME_IPC.takeNotice)!
    await expect(take({ ...own, senderFrame: {} })).rejects.toThrow('unowned frame')
    expect(takeNotice).not.toHaveBeenCalled()
    expect(await take(own)).toBe('session-expired')
    expect(takeNotice).toHaveBeenCalledOnce()
    window.once.mock.calls[0]![1]()
    expect(electron.handlers.size).toBe(0)
  })

  it('rejects malformed codes at IPC and keeps transport details in the main process', async () => {
    const window = createWindow()
    electron.create.mockReturnValue(window)
    const signIn = vi.fn(operations.signIn)
    const locale = resolveDesktopLocale('en')
    await openWelcomeWindow(locale, { ...operations, signIn })
    const own = { sender: window.webContents, senderFrame: window.webContents.mainFrame }
    const submit = electron.handlers.get(WELCOME_IPC.signIn)!
    for (const code of [null, 123456, {}, 'x'.repeat(65), ' '.repeat(513), '1'.padStart(513)]) {
      expect(await submit(own, 'user', 'pass', code)).toMatchObject({ ok: false })
    }
    expect(await submit(own, '   ', 'pass')).toMatchObject({ ok: false })
    expect(signIn).not.toHaveBeenCalled()
    await submit(own, ' user ', ' pass ', ' '.repeat(512))
    expect(signIn).toHaveBeenCalledExactlyOnceWith('user', ' pass ')
    const code = '0'.repeat(64)
    await submit(own, 'user', 'pass', code.padStart(511) + ' ')
    expect(signIn).toHaveBeenLastCalledWith('user', 'pass', code)
    signIn.mockRejectedValueOnce(new Error('private response body'))
    await expect(submit(own, 'user', 'pass')).resolves.toEqual({ ok: false, message: locale.messages.welcomeLoginUnavailable })
    expect(signIn).toHaveBeenCalledTimes(3)
  })

  it('does not show a superseded window when its delayed document finishes loading', async () => {
    const previous = createWindow()
    const current = createWindow()
    const loaded = Promise.withResolvers<undefined>()
    previous.loadFile.mockReturnValue(loaded.promise)
    electron.create.mockReturnValueOnce(previous).mockReturnValueOnce(current)
    const opening = openWelcomeWindow(resolveDesktopLocale('en'), operations)
    await openWelcomeWindow(resolveDesktopLocale('en'), operations)
    loaded.resolve(undefined)
    await opening
    expect(previous.show).not.toHaveBeenCalled()
    expect(current.show).toHaveBeenCalledOnce()
    previous.once.mock.calls[0]![1]()
    current.once.mock.calls[0]![1]()
  })

  it('replaces handlers before the previous native window emits closed', async () => {
    const previous = createWindow()
    const current = createWindow()
    electron.create.mockReturnValueOnce(previous).mockReturnValueOnce(current)
    const previousSignIn = vi.fn(operations.signIn)
    const currentSignIn = vi.fn(operations.signIn)
    await openWelcomeWindow(resolveDesktopLocale('en'), { ...operations, signIn: previousSignIn })
    const previousHandler = electron.handlers.get(WELCOME_IPC.signIn)!
    const previousSender = { sender: previous.webContents, senderFrame: previous.webContents.mainFrame }
    await openWelcomeWindow(resolveDesktopLocale('en'), { ...operations, signIn: currentSignIn })
    const currentHandler = electron.handlers.get(WELCOME_IPC.signIn)!
    await expect(previousHandler(previousSender, 'user', 'pass')).rejects.toThrow('unowned frame')
    await expect(currentHandler(previousSender, 'user', 'pass')).rejects.toThrow('unowned frame')
    previous.once.mock.calls[0]![1]()
    expect(electron.handlers.get(WELCOME_IPC.signIn)).toBe(currentHandler)
    await currentHandler({ sender: current.webContents, senderFrame: current.webContents.mainFrame }, 'user', 'pass')
    expect(currentSignIn).toHaveBeenCalledOnce()
    expect(previousSignIn).not.toHaveBeenCalled()
    current.once.mock.calls[0]![1]()
    expect(electron.handlers.size).toBe(0)
  })

  it('shows the entry until an account grant is stored, including after logout', () => {
    expect(needsWelcome({ loggedIn: false, authConfigured: false })).toBe(false)
    expect(needsWelcome({ loggedIn: true })).toBe(false)
    expect(needsWelcome({ loggedIn: false })).toBe(true)
  })
})

it('accepts only permitted event fields and reads the current policy over IPC', async () => {
  const window = createWindow()
  electron.create.mockReturnValue(window)
  const analytics = vi.fn(async () => {})
  let enabled = true
  await openWelcomeWindow(resolveDesktopLocale('en'), { ...operations, analytics, analyticsEnabled: async () => enabled })
  const own = { sender: window.webContents, senderFrame: window.webContents.mainFrame }
  const policy = electron.handlers.get(WELCOME_IPC.analyticsEnabled)!
  expect(await policy(own)).toBe(true)
  enabled = false
  expect(await policy(own)).toBe(false)
  const report = electron.handlers.get(WELCOME_IPC.analytics)!
  await report(own, 'auth_page_click', { button_name: 'api-key' })
  expect(analytics).toHaveBeenLastCalledWith('auth_page_click', { button_name: 'api-key' })
  await expect(report(own, 'auth_page_click', { button_name: 'api-key', token: 'private' })).rejects.toThrow('invalid analytics')
  await expect(report(own, 'desktop_app_launch', {})).rejects.toThrow('invalid analytics')
  await expect(report(own, 'auth_page_view', null)).rejects.toThrow('invalid analytics')
  await report(own, 'api_key_save_click', {})
  expect(analytics).toHaveBeenLastCalledWith('api_key_save_click', {})
})
