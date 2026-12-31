/** Exercise the installer hook against a real cache and a timestamp-varying token substitute. */
import { X509Certificate } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rootCertificates } from 'node:tls'
import { expect, it, vi } from 'vitest'
import { createElectronBuilderConfig } from '../scripts/electron-builder-config.mjs'

const mock = vi.hoisted(() => ({ root: '', thumbprint: '', calls: 0, timestamped: true }))
vi.mock('../scripts/desktop-build-paths.mjs', async (load) => {
  const paths = await load<typeof import('../scripts/desktop-build-paths.mjs')>()
  return { ...paths, desktopTargetBuildPaths: (target: 'win-x64' | 'win7-x64') => ({
    ...paths.desktopTargetBuildPaths(target), root: join(mock.root, target),
  }) }
})
vi.mock('../scripts/windows-signature-cache-directory.mjs', () => ({
  resolveWindowsSignatureCacheDirectory: () => join(mock.root, 'cache'),
  prepareWindowsSignatureCacheDirectory: vi.fn(),
}))
vi.mock('../scripts/windows-sign.mjs', () => ({
  installWindowsNsisBootstrapSigner: vi.fn(),
  resolveWindowsUpdatePublisher: () => 'Fixture Publisher',
  createWindowsTokenSigner: () => async ({ path }: { path: string }) => {
    await writeFile(path, (await readFile(path, 'utf8')) + ':signed:' + String(++mock.calls))
  },
  scrubWindowsSigningEnvironment: () => ({}),
}))
vi.mock('../scripts/windows-runtime-signature.mjs', () => ({
  inspectWindowsRuntimeSignature: async () => ({ status: 'Valid', timestamped: mock.timestamped, thumbprint: mock.thumbprint }),
}))

it('restores the exact signed frame only for matching bytes, target, certificate and toolchain', async (t) => {
  mock.root = await realpath(await mkdtemp(join(tmpdir(), 'installer-signature-')))
  t.onTestFinished(() => rm(mock.root, { recursive: true, force: true }))
  await writeFile(join(mock.root, 'run.json'), '{}')
  const certificate = join(mock.root, 'certificate.cer')
  const tool = join(mock.root, 'signtool.exe')
  await writeFile(tool, 'first tool')
  async function changeIdentity(index: number): Promise<void> {
    const pem = rootCertificates[index]!
    await writeFile(certificate, pem)
    mock.thumbprint = new X509Certificate(pem).fingerprint.replaceAll(':', '')
  }
  await changeIdentity(0)
  async function prepare(version: string, target = 'win-x64', input = 'original'): Promise<string> {
    const dir = join(mock.root, target, 'installer-ui')
    await mkdir(dir, { recursive: true })
    const path = join(dir, 'window-frame.dll')
    await writeFile(path, input)
    const config = createElectronBuilderConfig({
      DSH_DESKTOP_APP_ID: 'com.example.installer', DSH_DESKTOP_TARGET: target,
      DSH_DESKTOP_AUTO_UPDATE_ENV: 'production', DSH_DESKTOP_MANDATORY_UPDATE_PROD_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_GATEWAY_UPDATE_ORIGIN: 'https://gateway.example.com',
      DSH_DESKTOP_BUILD_VERSION: version, DSH_DESKTOP_BUILD_VERSION_SOURCE: 'tag',
      DSH_DESKTOP_UPDATE_CHANNEL: version.includes('-') ? 'test' : 'stable',
      DSH_DESKTOP_PREBUILT_INSTALLER_UI: '1', DSH_DESKTOP_PACKAGING_RUN_DIR: mock.root,
      DSH_DESKTOP_WINDOWS_CER_FILE: certificate, DSH_DESKTOP_WINDOWS_SIGNTOOL: tool,
    }, 'win32', 'x64')
    await config.beforeBuild()
    return readFile(path, 'utf8')
  }
  const first = await prepare('1.3.0-rc.8')
  expect(await prepare('1.3.0')).toBe(first)
  expect(mock.calls).toBe(1)
  mock.timestamped = false
  await expect(prepare('1.3.0')).rejects.toThrow('invalid cached signature')
  mock.timestamped = true
  mock.thumbprint = '0'.repeat(40)
  await expect(prepare('1.3.0')).rejects.toThrow('invalid cached signature')
  await changeIdentity(0)
  const cache = join(mock.root, 'cache')
  const [entry] = await readdir(cache)
  await writeFile(join(cache, entry!, 'payload'), 'corrupted')
  await expect(prepare('1.3.0')).rejects.toThrow('corrupt signed payload')
  expect(mock.calls).toBe(1)
  expect(await prepare('1.3.0', 'win7-x64')).not.toBe(first)
  expect(await prepare('1.3.0', 'win-x64', 'changed')).not.toBe(first)
  await changeIdentity(1)
  expect(await prepare('1.3.0')).not.toBe(first)
  await writeFile(tool, 'new tool')
  expect(await prepare('1.3.0')).not.toBe(first)
  expect(mock.calls).toBe(5)
})
