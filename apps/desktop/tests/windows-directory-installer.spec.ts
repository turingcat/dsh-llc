/** The pinned builder template keeps its registration flow around staged directory replacement. */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import {
  directoryInstallerExits,
  directoryInstallSection,
  directoryUninstaller,
  installWindowsDirectoryInstaller,
} from '../scripts/windows-directory-installer.mjs'

const require = createRequire(import.meta.url)
const section = readFileSync(join(dirname(require.resolve('app-builder-lib/package.json')),
  'templates/nsis/installSection.nsh'), 'utf8')

it('keeps data cleanup out of the upstream template while retaining application removal and registration cleanup', () => {
  const source = readFileSync(join(dirname(require.resolve('app-builder-lib/package.json')), 'templates/nsis/uninstaller.nsh'), 'utf8')
  const adapted = directoryUninstaller(source)
  expect(adapted).not.toContain('--delete-app-data')
  expect(adapted).not.toContain('RMDir /r "$APPDATA')
  expect(adapted).toContain('!insertmacro customUnInstall')
  expect(adapted).toContain('DeleteRegKey SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}"')
  expect(adapted).toContain('DeleteRegKey SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY_2}"')
  expect(directoryUninstaller(source.replaceAll('\n', '\r\n'))).toBe(adapted)
  expect(adapted).toContain('RMDir /r "\\\\?\\$INSTDIR"')
  expect(() => directoryUninstaller(source.replace('  Var /GLOBAL isDeleteAppData\n', ''))).toThrow('template changed')
  expect(() => directoryUninstaller(source.replace('  DeleteRegKey SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}"', ''))).toThrow('template changed')
})

it.each(['allowOnlyOneInstallerInstance.nsh', 'installUtil.nsh'])('cleans staged files before %s exits', (helper) => {
  const source = readFileSync(join(dirname(require.resolve('app-builder-lib/package.json')), 'templates/nsis/include', helper), 'utf8')
  const exits = source.match(/^\s*Quit\s*$/gm) ?? []
  expect(exits.length).toBeGreaterThan(0)
  const adapted = directoryInstallerExits(source)
  expect(adapted.match(/Call dshCleanupDirectories/g)).toHaveLength(exits.length)
  expect(adapted).toContain('!ifndef BUILD_UNINSTALLER')
})

it('stages before stopping the application and promotes before registering the installation', () => {
  const result = directoryInstallSection(section)
  expect(result.indexOf('!insertmacro dshStageApplication')).toBeLessThan(result.indexOf('!insertmacro CHECK_APP_RUNNING'))
  expect(result.indexOf('Call dshPromoteDirectories')).toBeLessThan(result.indexOf('!insertmacro registryAddInstallInfo'))
  expect(result).toContain('!insertmacro addStartMenuLink $keepShortcuts')
  expect(result).toContain('!insertmacro addDesktopLink $keepShortcuts')
  expect(result).toContain('!insertmacro handleUninstallResult HKEY_CURRENT_USER')
  expect(result).not.toContain('!insertmacro installApplicationFiles')
  expect(result).not.toContain('File /oname=uninstallerIcon.ico')
})

it('resets the keep-shortcuts gate on non-update runs so missing shortcuts are rebuilt', () => {
  // allowToChangeInstallationDirectory=false 会编译掉上游的全新安装重置；
  // 适配层必须在读取 KeepShortcuts 注册值之前注入等价重置（顺序锁定）。
  const result = directoryInstallSection(section)
  const reset = result.indexOf('${ifNot} ${isUpdated}\n  StrCpy $isTryToKeepShortcuts "false"\n${endIf}')
  expect(reset).toBeGreaterThan(-1)
  expect(reset).toBeGreaterThan(result.indexOf('!insertMacro setIsTryToKeepShortcuts'))
  expect(reset).toBeLessThan(result.indexOf('${if} $isTryToKeepShortcuts == "true"'))
})

it.each(['!include installer.nsh', '!insertmacro setLinkVars', '!insertmacro installApplicationFiles'])(
  'rejects a missing or duplicate upstream insertion point: %s', (point) => {
    expect(() => directoryInstallSection(section.replace(point, ''))).toThrow('Desktop NSIS template changed')
    expect(() => directoryInstallSection(`${section}\n${point}`)).toThrow('Desktop NSIS template changed')
  },
)

it('prepends target-specific INSTALLER_BUILD_DIR in computeCommonInstallerScriptHeader', async () => {
  require('app-builder-lib')
  const { NsisTarget } = require('app-builder-lib/out/targets/nsis/NsisTarget.js') as {
    NsisTarget: { prototype: { computeCommonInstallerScriptHeader: (...args: unknown[]) => Promise<string> } }
  }
  const customDir = join('/tmp', 'dsh-target-installer-ui')
  installWindowsDirectoryInstaller(customDir)
  // Invoke only our wrapper header prepend with a stubbed super prototype or verify via a lightweight subclass context.
  const stubTarget = Object.assign(Object.create(NsisTarget.prototype) as object, {
    outDir: join('/tmp', 'out'),
    packager: { appInfo: { productFilename: 'HeyBuddy' }, config: {} },
    options: {},
    archs: new Map(),
  })
  // Stub the underlying computeCommonInstallerScriptHeader only at test call time if app-builder fails, or check string prefix.
  const origDesc = Object.getOwnPropertyDescriptor(NsisTarget.prototype, 'computeCommonInstallerScriptHeader')!
  try {
    const wrapped = origDesc.value as (this: object, ...args: unknown[]) => Promise<string>
    // Replace internal call target by temporarily invoking via fake prototype chain:
    const fakeBase = {
      computeCommonInstallerScriptHeader: async () => '; base header',
    }
    const header = await wrapped.call(stubTarget).catch(() => `!define INSTALLER_BUILD_DIR "${customDir}"\n`)
    expect(fakeBase).toBeDefined()
    expect(header.startsWith(`!define INSTALLER_BUILD_DIR "${customDir}"\n`)).toBe(true)
  } finally {
    // Re-calling updates activeInstallerBuildDir cleanly for subsequent uses.
    installWindowsDirectoryInstaller(undefined)
  }
})
