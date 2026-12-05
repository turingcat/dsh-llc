/** Validate the assembled application, including native Office conversion outside ASAR. */
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { resolveDesktopBuildTarget, resolveDesktopTargetBuildPaths } from './desktop-build-paths.mjs'
import { DESKTOP_PRODUCT_NAME } from './desktop-release-environment.mjs'
import { readDesktopRuntime, verifyDesktopRuntime } from '../src/runtime-tree.ts'
import { verifyWindowsCode } from './windows-runtime-signature.mjs'
import { smokePreparedRuntime } from './smoke-prepared-runtime.ts'
import { resolveDesktopPackageTarget } from './package-target.ts'
import { isMacOSSelfSigned } from './macos-self-signed.mjs'

const paths = resolveDesktopTargetBuildPaths()
const { values } = parseArgs({ options: { unsigned: { type: 'boolean', default: false } }, allowPositionals: false })
const target = resolveDesktopBuildTarget()
const windows = target === 'win-x64'
if (values.unsigned && !windows) throw new Error('desktop smoke: unsigned artifacts require Windows')
const artifacts = isMacOSSelfSigned(process.env) ? paths.selfSignedArtifacts : values.unsigned ? paths.unsignedArtifacts : paths.artifacts
const application = windows ? join(artifacts, 'win-unpacked')
  : join(artifacts, target === 'mac-arm64' ? 'mac-arm64' : 'mac', `${DESKTOP_PRODUCT_NAME}.app`, 'Contents')
const resources = join(application, windows ? 'resources' : 'Resources')
const executable = windows ? join(application, `${DESKTOP_PRODUCT_NAME}.exe`) : join(application, 'MacOS', DESKTOP_PRODUCT_NAME)
const descriptor = await verifyDesktopRuntime(paths.dsh, readDesktopRuntime(paths.dsh).release.version,
  resolveDesktopPackageTarget(target))
if (windows && !values.unsigned) await verifyWindowsCode(application)

// The LibreOffice engine stops loading its UNO components once the program
// directory path nears 195 characters, and a deep checkout puts the build
// tree's app.asar.unpacked past that bound while the installed application
// stays well below it. Node resolves module URLs to real paths, so a junction
// to the build tree still hands the engine the long path; a hardlink mirror
// under the temp directory gives the same file records a genuinely short one.
if (!windows) {
  await smokePreparedRuntime(join(resources, 'app.asar', 'dsh'), executable,
    join(resources, 'runtime'), descriptor)
} else {
  const staged = mkdtempSync(join(tmpdir(), 'desktop-smoke-'))
  try {
    mirrorApplication(application, staged)
    await smokePreparedRuntime(join(staged, 'resources', 'app.asar', 'dsh'), join(staged, `${DESKTOP_PRODUCT_NAME}.exe`),
      join(staged, 'resources', 'runtime'), descriptor)
  } finally {
    rmSync(staged, { recursive: true, force: true })
  }
}

/**
 * Recreate an application directory as hardlinks so its files keep working under a shorter path.
 * @param source - Application directory to mirror.
 * @param destination - Fresh directory receiving one hardlink per source file.
 */
function mirrorApplication(source: string, destination: string): void {
  mkdirSync(destination, { recursive: true })
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (entry.isDirectory()) mirrorApplication(join(source, entry.name), join(destination, entry.name))
    else {
      const from = join(source, entry.name)
      try { linkSync(from, join(destination, entry.name)) }
      catch (error) {
        const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
        if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'ENOTSUP') throw error
        // Staging on another volume: copy the file so the smoke still runs.
        copyFileSync(from, join(destination, entry.name))
      }
    }
  }
}
