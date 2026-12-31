import { officePackageDirectories } from '../../../scripts/libreoffice-packages.mjs'
import { X509Certificate } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  DESKTOP_PRODUCT_NAME,
  resolveDesktopAppId,
  resolveMacOSNotarizationEnvironment,
  resolveMacOSSigningEnvironment,
} from './desktop-release-environment.mjs'
import { notarizeMacOSDiskImageArtifact } from './notarize-macos-disk-images.mjs'
import { verifyMacOSSignatureAfterSign } from './verify-macos-signature.mjs'
import {
  createWindowsTokenSigner,
  installWindowsNsisBootstrapSigner,
  resolveWindowsUpdatePublisher,
  scrubWindowsSigningEnvironment,
} from './windows-sign.mjs'
import { resolveDesktopAutoUpdateConfig } from './desktop-auto-update-environment.mjs'
import { resolveDesktopBuildCommit } from './desktop-build-commit.mjs'
import { gatewayPackageIdentity, resolveDesktopBuildVersion } from './desktop-build-version.mjs'
import { resolveDesktopPolicyEnvironment, validateDesktopPolicyConfig } from './desktop-policy-environment.mjs'
import { desktopTargetBuildPaths, desktopTargetPlatform, resolveDesktopBuildTarget } from './desktop-build-paths.mjs'
import { installWindowsDirectoryInstaller } from './windows-directory-installer.mjs'
import { inspectWindowsRuntimeSignature, preserveWindowsRuntimeSignature, signWindowsCode } from './windows-runtime-signature.mjs'
import { createCachedSigner, windowsSigningPolicyIdentity } from './windows-signature-cache.mjs'
import { prepareWindowsSignatureCacheDirectory, resolveWindowsSignatureCacheDirectory } from './windows-signature-cache-directory.mjs'
import { prepareWindowsAsarUnpack, verifyWindowsAsarUnpack } from './windows-asar-unpack.mjs'
import { recordPackagingEvent } from './packaging-run.mjs'
import { isMacOSSelfSigned, resolveMacOSCodeSigningEnvironment } from './macos-self-signed.mjs'
import {
  resolveMacOSAppUpdateFeed,
  verifyMacOSAppUpdateConfig,
  writeMacOSAppUpdateConfig,
} from './macos-app-update-config.mjs'
import {
  desktopExtensionExtraMetadata,
  resolveDesktopExtensionEnvironment,
} from './desktop-extension-environment.mjs'
import { installLinuxLauncherWrapper } from './linux-launcher.mjs'

/** Validate the optional gateway update origin embedded into the packaged manifest. */
function gatewayUpdateOrigin(value) {
  let url
  try { url = new URL(value) } catch { throw new Error('desktop package: DSH_DESKTOP_GATEWAY_UPDATE_ORIGIN requires an HTTPS origin') }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && loopback))
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('desktop package: DSH_DESKTOP_GATEWAY_UPDATE_ORIGIN requires an HTTPS origin without credentials, path, query, or fragment')
  }
  return url.origin
}

/**
 * Create electron-builder configuration from one release environment.
 * @param {NodeJS.ProcessEnv} env - Packaging environment.
 * @param {NodeJS.Platform} hostPlatform - Build-host platform used when no explicit target is present.
 * @param {string} hostArch - Build-host architecture used when no explicit target is present.
 * @param {string | undefined} preparedRuntime - Verified private dsh tree for installed-update qualification; ordinary releases use the target tree.
 * @param {string | undefined} preparedRuntimeVersion - Version that private tree declares, which qualification rewrites away from the product version.
 * @returns {object} electron-builder configuration.
 */
export function createElectronBuilderConfig(
  env = process.env,
  hostPlatform = process.platform,
  hostArch = process.arch,
  preparedRuntime = undefined,
  preparedRuntimeVersion = undefined,
) {
  const appId = resolveDesktopAppId(env)
  const extensions = resolveDesktopExtensionEnvironment(env)
  const selfSigned = isMacOSSelfSigned(env)
  const policy = selfSigned ? undefined : resolveDesktopPolicyEnvironment(env)
  const gatewayOrigin = env.DSH_DESKTOP_GATEWAY_UPDATE_ORIGIN === undefined
    ? undefined
    : gatewayUpdateOrigin(env.DSH_DESKTOP_GATEWAY_UPDATE_ORIGIN)
  const buildTarget = resolveDesktopBuildTarget(env, hostPlatform, hostArch)
  const { platform: resolvedPlatform, arch: resolvedArch } = desktopTargetPlatform(buildTarget)
  if (env.DSH_DESKTOP_UNSIGNED !== undefined && !['0', '1'].includes(env.DSH_DESKTOP_UNSIGNED)) {
    throw new Error('desktop package: DSH_DESKTOP_UNSIGNED must be 0 or 1')
  }
  const unsigned = env.DSH_DESKTOP_UNSIGNED === '1'
  if (unsigned && resolvedPlatform !== 'win32' && resolvedPlatform !== 'linux') {
    throw new Error('desktop package: unsigned builds require Windows or Linux')
  }
  const packagesMacOS = resolvedPlatform === 'darwin'
  const packagesWindows = resolvedPlatform === 'win32'
  if (selfSigned && !packagesMacOS) throw new Error('desktop package: self-signed builds require macOS')
  const macOSSigning = packagesMacOS ? resolveMacOSCodeSigningEnvironment(env) : undefined
  if (packagesMacOS && !selfSigned) resolveMacOSNotarizationEnvironment(env)
  const buildPaths = desktopTargetBuildPaths(buildTarget)
  if (packagesWindows) installWindowsDirectoryInstaller(join(buildPaths.root, 'installer-ui'))
  let primaryRuntimeDestination
  let dshDestination
  let windowsCode = []
  const unpack = ['**/*.{node,dylib,dll,so,exe}', '**/*.so.*', '**/spawn-helper', '**/@vscode/ripgrep-*/bin/rg',
    `**/node_modules/@deepseek-ai/libreoffice-kit-${resolvedPlatform}-${resolvedArch}/**/*`,
    '**/node_modules/@deepseek-ai/libreoffice-kit-wasm/**/*']
  const windowsSigner = packagesWindows && !unsigned
    ? createWindowsTokenSigner({
        certificateFile: env.DSH_DESKTOP_WINDOWS_CER_FILE,
        signTool: env.DSH_DESKTOP_WINDOWS_SIGNTOOL,
        tokenPin: env.DSH_DESKTOP_WINDOWS_TOKEN_PIN,
        keyContainer: env.DSH_DESKTOP_WINDOWS_KEY_CONTAINER,
        preserveSignature: async path => {
          for (const [sourceRoot, destinationRoot] of [[join(buildPaths.runtime, 'primary-runtime'), primaryRuntimeDestination], [buildPaths.dsh, dshDestination]]) {
            if (destinationRoot !== undefined && await preserveWindowsRuntimeSignature(path, {
              sourceRoot, destinationRoot, runDirectory: env.DSH_DESKTOP_PACKAGING_RUN_DIR,
            })) return true
          }
          return false
        },
      })
    : undefined
  if (windowsSigner !== undefined) {
    installWindowsNsisBootstrapSigner({ sign: windowsSigner })
  }
  const update = unsigned || selfSigned ? undefined : resolveDesktopAutoUpdateConfig(env, resolvedPlatform, resolvedArch, buildTarget)
  if (preparedRuntime !== undefined) buildPaths.dsh = preparedRuntime
  // electron-builder merges extraMetadata into the packaged manifest, so a build version here reaches
  // the artifact names, the update feed, and the installed app.getVersion() the updater compares against.
  const productVersion = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')).version
  const buildVersion = resolveDesktopBuildVersion(env, productVersion)
  const gateway = gatewayPackageIdentity(env, buildVersion)
  const packaged = resolveDesktopBuildCommit(env)
  return {
    appId,
    ...(packagesWindows ? gateway?.windows : undefined),
    protocols: [{ name: DESKTOP_PRODUCT_NAME, schemes: ['dsh'] }],
    extraMetadata: {
      dshDesktopAppId: appId,
      dshDesktopTarget: buildTarget,
      ...(selfSigned ? { dshSelfSigned: true } : {}),
      dshMandatoryUpdatePolicy: policy,
      ...gatewayOrigin === undefined ? {} : { dshGatewayUpdateOrigin: gatewayOrigin, dshDesktopUpdateChannel: gateway?.channel },
      ...extensions.productUrl === undefined ? {} : { homepage: extensions.productUrl },
      ...desktopExtensionExtraMetadata(extensions),
      ...buildVersion === productVersion ? {} : { version: buildVersion },
      ...packaged === undefined ? {} : { dshBuildCommit: packaged.commit, dshBuildDirty: packaged.dirty },
    },
    productName: DESKTOP_PRODUCT_NAME,
    // Unsigned builds carry their own suffix so a shared file can never pass for a release artifact.
    artifactName: (buildTarget === 'mac-arm64' || buildTarget === 'mac-x64' || buildTarget === 'win-x64')
      ? `HeyBuddy-\${version}-\${os}-\${arch}${selfSigned ? '-self-signed' : unsigned ? '-unsigned' : ''}.\${ext}`
      : `HeyBuddy-\${version}-${buildTarget}${unsigned ? '-unsigned' : ''}.\${ext}`,
    directories: { output: selfSigned ? buildPaths.selfSignedArtifacts : unsigned ? buildPaths.unsignedArtifacts : buildPaths.artifacts },
    asar: true,
    electronDist: buildPaths.electron,
    // On Linux, afterPack wraps `heybuddy` with the POSIX IME launcher (moving the ELF binary to
    // `heybuddy.bin`) before electron-builder's doAddElectronFuses step; Electron already ships
    // with RunAsNode enabled by default.
    ...(resolvedPlatform === 'linux' ? {} : { electronFuses: { runAsNode: true } }),
    beforeBuild: async () => {
      if (resolvedPlatform !== 'win32') return true
      const installerUiDir = join(buildPaths.root, 'installer-ui')
      if (env.DSH_DESKTOP_PREBUILT_INSTALLER_UI !== '1') {
        await promisify(execFile)('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
          fileURLToPath(new URL('./prepare-windows-installer.ps1', import.meta.url)),
          '-OutputDirectory', installerUiDir], {
          env: scrubWindowsSigningEnvironment(env), windowsHide: true,
        })
      }
      const installerLogConfigPath = join(installerUiDir, 'installer-log-config.nsh')
      if (extensions.logUploadUrl !== undefined && extensions.logUploadKey !== undefined) {
        mkdirSync(installerUiDir, { recursive: true })
        const uploadOrigin = new URL(extensions.logUploadUrl).origin
        writeFileSync(
          installerLogConfigPath,
          `!define INSTALLER_LOG_UPLOAD_URL "${uploadOrigin}/api/desktop/log/upload-raw"\n!define INSTALLER_LOG_UPLOAD_KEY "${extensions.logUploadKey}"\n`,
          { mode: 0o600 },
        )
      } else {
        rmSync(installerLogConfigPath, { force: true })
      }
      if (windowsSigner !== undefined) {
        const frame = { path: join(installerUiDir, 'window-frame.dll'), hash: 'sha256', isNest: false }
        if (env.DSH_DESKTOP_PREBUILT_INSTALLER_UI === '1') {
          const runDirectory = env.DSH_DESKTOP_PACKAGING_RUN_DIR
          if (!runDirectory) throw new Error('Windows installer signing requires a supervised packaging run')
          await readFile(join(runDirectory, 'run.json'))
          const root = resolveWindowsSignatureCacheDirectory(env)
          await prepareWindowsSignatureCacheDirectory(root)
          const certificate = env.DSH_DESKTOP_WINDOWS_CER_FILE
          const policy = await windowsSigningPolicyIdentity(certificate, env.DSH_DESKTOP_WINDOWS_SIGNTOOL)
          const cached = createCachedSigner({
            root, identity: 'window-frame.dll:' + buildTarget + ':' + policy,
            thumbprint: new X509Certificate(await readFile(certificate)).fingerprint.replaceAll(':', ''),
            sign: windowsSigner, inspect: inspectWindowsRuntimeSignature,
            record: event => recordPackagingEvent(runDirectory, event),
          })
          await cached(frame)
        } else {
          await windowsSigner(frame)
        }
      }
      // A falsy result tells electron-builder to omit its production node_modules collection.
      return true
    },
    files: [
      'lib/main.js',
      'lib/welcome/**/*',
      'lib/preload-app.cjs',
      'lib/preload-mandatory.cjs',
      'lib/preload-platform-account.cjs',
      'lib/preload-update-dialog.cjs',
      'lib/preload-welcome.cjs',
      'renderer/**/*',
      'package.json',
      { from: buildPaths.dsh, to: 'dsh', filter: ['**/*'] },
      // electron-builder excludes a source directory's root node_modules.
      { from: join(buildPaths.dsh, 'node_modules'), to: 'dsh/node_modules', filter: ['**/*'] },
    ],
    asarUnpack: unpack,
    extraResources: [
      { from: buildPaths.runtime, to: 'runtime' },
      { from: fileURLToPath(new URL('../resources/icon-windows.png', import.meta.url)), to: 'icon.png' },
      // Windows tray bitmaps; macOS keeps the Dock and ships no menu bar icon.
      ...(packagesWindows ? [{ from: fileURLToPath(new URL('../resources/tray-windows.ico', import.meta.url)), to: 'tray.ico' }] : []),
    ],
    mac: {
      ...gateway?.mac,
      icon: fileURLToPath(new URL('../resources/icon-macos.png', import.meta.url)),
      category: 'public.app-category.developer-tools',
      // macOS matches the application locale against this bundle, not Electron Framework resources.
      extendInfo: { CFBundleLocalizations: ['en', 'zh_CN'] },
      identity: selfSigned ? '-' : macOSSigning?.signingIdentity,
      ...(selfSigned ? {
        timestamp: 'none',
        sign: async options => {
          const builderRequire = (await import('node:module')).createRequire(import.meta.url)
          const osxSign = await import(builderRequire.resolve('@electron/osx-sign', { paths: [builderRequire.resolve('app-builder-lib')] }))
          await osxSign.signAsync({ ...options, identity: macOSSigning.signingIdentity,
            keychain: env.CSC_KEYCHAIN, identityValidation: false, preAutoEntitlements: false,
            optionsForFile: path => ({ ...options.optionsForFile?.(path), timestamp: 'none' }) })
        },
      } : {}),
      forceCodeSigning: true,
      hardenedRuntime: true,
      extendInfo: { NSMicrophoneUsageDescription: 'HeyBuddy uses your microphone to transcribe speech into message drafts.' },
      entitlements: fileURLToPath(new URL('./macos-entitlements.plist', import.meta.url)),
      entitlementsInherit: fileURLToPath(new URL('./macos-entitlements.plist', import.meta.url)),
      // ASAR-unpacked native runtime files are pre-signed; PAK resources are sealed by their enclosing bundle.
      signIgnore: ['/Contents/Resources/app\\.asar\\.unpacked/dsh(?:/|$)', '/Contents/Resources/runtime/primary-runtime(?:/|$)', '\\.pak$'],
      notarize: !selfSigned,
      target: ['dmg', 'zip'],
    },
    dmg: {
      sign: !selfSigned,
      writeUpdateInfo: false,
    },
    beforePack: async context => {
      const office = await officePackageDirectories(buildPaths.dsh, { platform: resolvedPlatform, arch: resolvedArch })
      const patterns = office.map(directory => `**/${relative(buildPaths.dsh, directory).split(sep).join('/')}/**/*`)
      const existing = context.packager.config.asarUnpack ?? []
      context.packager.config.asarUnpack = [...(typeof existing === 'string' ? [existing] : existing), ...patterns]
      if (packagesWindows) windowsCode = await prepareWindowsAsarUnpack(context, buildPaths.dsh)
      if (windowsSigner !== undefined) {
        primaryRuntimeDestination = join(context.appOutDir, 'resources', 'runtime', 'primary-runtime')
        dshDestination = join(context.appOutDir, 'resources', 'app.asar.unpacked', 'dsh')
      }
      if (policy === undefined) return
      validateDesktopPolicyConfig(policy)
    },
    afterPack: async context => {
      const { verifyDesktopRuntime } = await import('../lib/types/runtime-tree.js')
      const resourcesDir = context.packager.getResourcesDir(context.appOutDir)
      if (resolvedPlatform === 'darwin' && update !== undefined) {
        await writeMacOSAppUpdateConfig(resourcesDir, resolveMacOSAppUpdateFeed(context.packager.config.publish),
          context.packager.appInfo.updaterCacheDirName)
      }
      if (resolvedPlatform === 'linux') {
        installLinuxLauncherWrapper(context.appOutDir, context.packager.config.linux?.executableName ?? 'heybuddy')
      }
      // The bundled runtime declares whichever version prepared it: the product version for an ordinary
      // release, and a rewritten one for installed-update qualification.
      await verifyDesktopRuntime(buildPaths.dsh,
        preparedRuntimeVersion ?? productVersion, { platform: resolvedPlatform, arch: resolvedArch })
      // Unsigned Windows builds skip electron-builder's afterSign hook.
      if (packagesWindows && unsigned) await verifyWindowsAsarUnpack(buildPaths.dsh, resourcesDir, windowsCode)
    },
    afterSign: async context => {
      if (windowsSigner !== undefined) {
        await signWindowsCode(context.appOutDir, {
          thumbprint: new X509Certificate(await readFile(env.DSH_DESKTOP_WINDOWS_CER_FILE)).fingerprint.replaceAll(':', ''),
          sign: windowsSigner,
          record: event => recordPackagingEvent(env.DSH_DESKTOP_PACKAGING_RUN_DIR, event),
        })
        await verifyWindowsAsarUnpack(buildPaths.dsh, context.packager.getResourcesDir(context.appOutDir), windowsCode)
      }
      if (context.electronPlatformName !== 'darwin') return
      const appPath = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
      if (update !== undefined) {
        await verifyMacOSAppUpdateConfig(appPath, resolveMacOSAppUpdateFeed(context.packager.config.publish),
          context.packager.appInfo.updaterCacheDirName)
      }
      verifyMacOSSignatureAfterSign(context, macOSSigning ?? resolveMacOSSigningEnvironment(env))
    },
    artifactBuildCompleted: artifact => {
      if (selfSigned || !artifact.file.endsWith('.dmg')) return
      return notarizeMacOSDiskImageArtifact(
        artifact,
        env,
        macOSSigning ?? resolveMacOSSigningEnvironment(env),
      )
    },
    win: {
      icon: fileURLToPath(new URL('../resources/icon-windows.png', import.meta.url)),
      forceCodeSigning: !unsigned,
      signtoolOptions: {
        sign: windowsSigner,
        publisherName: windowsSigner === undefined ? undefined : resolveWindowsUpdatePublisher(env.DSH_DESKTOP_WINDOWS_CER_FILE),
        signingHashAlgorithms: ['sha256'],
      },
      target: ['nsis'],
    },
    linux: {
      icon: fileURLToPath(new URL('../resources/icon-windows.png', import.meta.url)),
      category: 'Development',
      executableName: 'heybuddy',
      maintainer: 'HeyBuddy <support@heybuddy.local>',
      target: ['deb', 'tar.gz'],
      desktop: {
        entry: {
          Name: DESKTOP_PRODUCT_NAME,
          Comment: 'HeyBuddy Desktop',
          Categories: 'Development;Utility;',
          StartupWMClass: DESKTOP_PRODUCT_NAME,
        },
      },
    },
    deb: {
      depends: [
        'libgtk-3-0',
        'libnotify4',
        'libnss3',
        'libxss1',
        'libxtst6',
        'xdg-utils',
        'libatspi2.0-0',
        'libuuid1',
        'libsecret-1-0',
      ],
      recommends: [
        'fcitx-frontend-gtk3 | fcitx5-frontend-gtk3',
      ],
    },
    nsis: {
      installerSidebar: join(buildPaths.root, 'installer-ui', 'uninstaller-sidebar.bmp'),
      uninstallerSidebar: join(buildPaths.root, 'installer-ui', 'uninstaller-sidebar.bmp'),
      include: fileURLToPath(new URL('./installer.nsh', import.meta.url)),
      oneClick: false,
      perMachine: false,
      allowElevation: false,
      allowToChangeInstallationDirectory: false,
      installerLanguages: ['en_US', 'zh_CN'],
      differentialPackage: true,
    },
    detectUpdateChannel: false,
    publish: update === undefined ? null : [{ provider: 'generic', url: update.publicUrl, channel: 'nightly' }],
  }
}
