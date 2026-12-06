/** Verify packaged Desktop main-process ESM syntax and bare runtime imports under Electron RunAsNode. */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { isBuiltin, registerHooks } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'

const archivePath = process.argv[2]
assert.ok(archivePath, 'Pass the packaged app.asar path or application root directory')

const asarRoot = resolve(archivePath)
const manifest = JSON.parse(readFileSync(join(asarRoot, 'package.json'), 'utf8'))
assert.equal(typeof manifest.main, 'string', 'Packaged application manifest must declare string main entrypoint')
assert.notEqual(manifest.main.trim(), '', 'Packaged application manifest main entrypoint must be non-empty')

const mainPath = join(asarRoot, manifest.main)
const mainUrl = pathToFileURL(mainPath).href
const mainCode = readFileSync(mainPath, 'utf8')
const mainModule = new vm.SourceTextModule(mainCode, { identifier: mainUrl })

const specifiers = [...new Set(mainModule.dependencySpecifiers)]
  .filter(specifier => specifier !== 'electron' && !isBuiltin(specifier))

const electronStubSource = [
  'class StubClass {}',
  'const stubObj = {};',
  'export const app = stubObj;',
  'export const autoUpdater = stubObj;',
  'export const BrowserWindow = StubClass;',
  'export const clipboard = stubObj;',
  'export const dialog = stubObj;',
  'export const ipcMain = stubObj;',
  'export const Menu = stubObj;',
  'export const nativeImage = stubObj;',
  'export const nativeTheme = stubObj;',
  'export const net = stubObj;',
  'export const Notification = StubClass;',
  'export const powerMonitor = stubObj;',
  'export const protocol = stubObj;',
  'export const session = stubObj;',
  'export const shell = stubObj;',
  'export const systemPreferences = stubObj;',
  'export const Tray = StubClass;',
  'export const WebContentsView = StubClass;',
  'export default {',
  '  app, autoUpdater, BrowserWindow, clipboard, dialog, ipcMain, Menu,',
  '  nativeImage, nativeTheme, net, Notification, powerMonitor, protocol,',
  '  session, shell, systemPreferences, Tray, WebContentsView,',
  '};',
].join('\n')
const electronStubUrl = `data:text/javascript,${encodeURIComponent(electronStubSource)}`

const HOOK_PREFIX = 'dsh-main-smoke:'
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(HOOK_PREFIX)) {
      const target = specifier.slice(HOOK_PREFIX.length)
      return nextResolve(target, { ...context, parentURL: mainUrl })
    }
    if (specifier === 'electron') {
      return { shortCircuit: true, url: electronStubUrl }
    }
    return nextResolve(specifier, context)
  },
})

for (const specifier of specifiers) {
  await import(`${HOOK_PREFIX}${specifier}`)
}

process.stdout.write(`${JSON.stringify({ main: manifest.main, checked: specifiers })}\n`)
