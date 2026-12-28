import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { zipSync } from 'fflate'
import { expect, it } from 'vitest'
import {
  copyWin7Ucrt,
  downloadPrimaryRuntimeAsset,
  patchEmbedPythonPth,
  prepareOfficeSkillAssets,
  preparePrimaryRuntime,
  primaryRuntimePayloadDigest,
  resolvePrimaryRuntimeLockTarget,
  smokePrimaryRuntime,
  targetPythonPackages,
  targetPythonVersion,
  unpackPrimaryRuntimeWheel,
  win7UcrtContentDigest,
  type PrimaryRuntimeTarget,
} from './prepare.ts'
import lock from './lock.json' with { type: 'json' }

function win7WheelMetadata(): Record<string, Buffer> {
  const versions = lock.targets['win7-ia32'].pythonPackages
  return Object.fromEntries((['numpy', 'pandas'] as const).flatMap(name => [
    [name + '/__init__.py', Buffer.from('')],
    [name + '-' + versions[name] + '.dist-info/RECORD', Buffer.from(name + '/__init__.py,,\n')],
  ]))
}

it('covers every SDK wheel target plus Windows ARM64 and Windows 7 desktop targets with the shared interpreter lock', () => {
  const platforms = JSON.parse(readFileSync(new URL('../../python/sdk-runtime/platforms.json', import.meta.url), 'utf8')) as Record<string, unknown>
  const expected = [...Object.keys(platforms).map(target => target.replace('macos-', 'mac-')), 'win-arm64', 'win7-ia32', 'win7-x64'].sort()
  expect(Object.keys(lock.targets).sort()).toEqual(expected)
})

const libraryWheel = Buffer.from('UEsDBAoAAAAAAASeLl0sYMPjDAAAAAwAAAAJAAAAc2FtcGxlLnB5c2FtcGxlID0gNDIKUEsBAh4DCgAAAAAABJ4uXSxgw+MMAAAADAAAAAkAAAAAAAAAAQAAAKSBAAAAAHNhbXBsZS5weVBLBQYAAAAAAQABADcAAAAzAAAAAAA=', 'base64')
const relocatedWheel = Buffer.from('UEsDBAoAAAAAAASeLl3x0Nj9FAAAABQAAAAeAAAAc2FtcGxlLTEuMC5kYXRhL3NjcmlwdHMvc2FtcGxlcmVxdWlyZXMgcmVsb2NhdGlvbgpQSwECHgMKAAAAAAAEni5d8dDY/RQAAAAUAAAAHgAAAAAAAAABAAAApIEAAAAAc2FtcGxlLTEuMC5kYXRhL3NjcmlwdHMvc2FtcGxlUEsFBgAAAAABAAEATAAAAFAAAAAAAA==', 'base64')
const externalLibraryWheel = Buffer.from('UEsDBBQAAAAAAAAAIVyBOE8OHAAAABwAAAAhAAAAc2FtcGxlLTEuMC5kYXRhL3B1cmVsaWIvc2FtcGxlLnB5cmVxdWlyZXMgbGlicmFyeSByZWxvY2F0aW9uClBLAQIUAxQAAAAAAAAAIVyBOE8OHAAAABwAAAAhAAAAAAAAAAAAAACAAQAAAABzYW1wbGUtMS4wLmRhdGEvcHVyZWxpYi9zYW1wbGUucHlQSwUGAAAAAAEAAQBPAAAAWwAAAAAA', 'base64')

it.each(Object.entries(lock.targets))('records every locked wheel distribution and version for %s', (target, artifact) => {
  const normalize = (name: string): string => name.toLowerCase().replace(/[-_.]+/gu, '-')
  const distributions = [...artifact.wheels, ...lock.wheels].map(({ url }) => {
    const [name, version] = basename(new URL(url).pathname).split('-')
    return [normalize(name!), version] as const
  })
  const declared = Object.entries(targetPythonPackages(target as PrimaryRuntimeTarget, lock))
    .map(([name, version]) => [normalize(name), version] as const)
  expect(new Set(distributions.map(([name]) => name)).size).toBe(distributions.length)
  expect(new Set(declared.map(([name]) => name)).size).toBe(declared.length)
  expect(Object.fromEntries(distributions)).toEqual(Object.fromEntries(declared))
})

it('keeps a target payload identity independent of other target archives', () => {
  const changed = structuredClone(lock)
  changed.targets['win-x64'].wheels[0]!.sha256 = 'a'.repeat(64)
  expect(primaryRuntimePayloadDigest('mac-arm64', changed, '11.7.0')).toBe(primaryRuntimePayloadDigest('mac-arm64', lock, '11.7.0'))
  expect(primaryRuntimePayloadDigest('win-x64', changed, '11.7.0')).not.toBe(primaryRuntimePayloadDigest('win-x64', lock, '11.7.0'))
})

it('invalidates payload identity for shared wheels, package versions and package-manager changes', () => {
  const wheel = structuredClone(lock), distribution = structuredClone(lock)
  wheel.wheels[0]!.sha256 = 'a'.repeat(64)
  distribution.pythonPackages['python-docx'] = '1.2.1'
  const original = primaryRuntimePayloadDigest('mac-arm64', lock, '11.7.0')
  expect(primaryRuntimePayloadDigest('mac-arm64', wheel, '11.7.0')).not.toBe(original)
  expect(primaryRuntimePayloadDigest('mac-arm64', distribution, '11.7.0')).not.toBe(original)
  expect(primaryRuntimePayloadDigest('mac-arm64', lock, '11.7.1')).not.toBe(original)
})

it('reports missing distribution metadata before trying to execute a stale native payload', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-stale-runtime-'))
  try {
    await writeFile(join(root, 'runtime.json'), JSON.stringify({ desktopVersion: '1.0.0', platform: process.platform, arch: process.arch,
      components: { python: '3.12.14', numpy: '2.3.5', pandas: '3.0.1' } }))
    expect(() => { smokePrimaryRuntime(root) }).toThrow('missing Python distribution versions; prepare the payload')
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('extracts a hash-verified cached library without a Python installer or network request', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-wheel-'))
  try {
    const hash = createHash('sha256').update(libraryWheel).digest('hex')
    const archive = join(root, hash)
    await writeFile(archive, libraryWheel)
    expect(await downloadPrimaryRuntimeAsset('https://unused.invalid/library.whl', hash, root)).toBe(archive)
    await unpackPrimaryRuntimeWheel(archive, join(root, 'site-packages'))
    expect(await readFile(join(root, 'site-packages/sample.py'), 'utf8')).toBe('sample = 42\n')
    await writeFile(archive, 'corrupt archive')
    await expect(downloadPrimaryRuntimeAsset('https://unused.invalid/library.whl', hash, root)).rejects.toThrow('checksum mismatch')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('fully extracts a large deflate-compressed wheel entry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-large-wheel-'))
  try {
    const expected = Buffer.alloc(1024 * 1024)
    // Seeded xorshift bytes keep the compressed entry larger than the stream buffers.
    let state = 26
    for (let index = 0; index < expected.length; index++) {
      state ^= state << 13
      state ^= state >>> 17
      state ^= state << 5
      expected[index] = state & 255
    }
    const archive = join(root, 'large.whl')
    await writeFile(archive, zipSync({ 'large.bin': expected }, { level: 6 }))
    await unpackPrimaryRuntimeWheel(archive, root)
    expect(await readFile(join(root, 'large.bin'))).toEqual(expected)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('retains auxiliary wheel scripts without generating command wrappers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-wheel-'))
  try {
    const archive = join(root, 'relocated.whl')
    await writeFile(archive, relocatedWheel)
    await unpackPrimaryRuntimeWheel(archive, join(root, 'site-packages'))
    expect(await readFile(join(root, 'site-packages/sample-1.0.data/scripts/sample'), 'utf8')).toBe('requires relocation\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('rejects library files requiring an unsupported installation scheme', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-wheel-'))
  try {
    const archive = join(root, 'relocated.whl')
    await writeFile(archive, externalLibraryWheel)
    await expect(unpackPrimaryRuntimeWheel(archive, join(root, 'site-packages'))).rejects.toThrow('unsupported installation paths')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('copies complete Office resources outside the application archive and removes obsolete assets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-office-assets-'))
  try {
    const source = join(root, 'package', 'assets')
    const destination = join(root, 'Contents', 'Resources', 'runtime', 'office-skills')
    await mkdir(join(source, 'scripts'), { recursive: true })
    await writeFile(join(source, 'scripts', 'check_office.py'), 'print("checker")\n')
    for (const name of ['office-docx', 'office-pptx', 'office-xlsx']) {
      await mkdir(join(source, name))
      await writeFile(join(source, name, 'SKILL.md'), `# ${name}\n`)
    }
    await prepareOfficeSkillAssets(source, destination)
    await writeFile(join(destination, 'obsolete.py'), 'old helper')
    await prepareOfficeSkillAssets(source, destination)
    for (const name of ['office-docx', 'office-pptx', 'office-xlsx']) {
      expect(await readFile(join(destination, name, 'SKILL.md'), 'utf8')).toBe(`# ${name}\n`)
    }
    expect(await readFile(join(destination, 'scripts', 'check_office.py'), 'utf8')).toBe('print("checker")\n')
    await expect(readFile(join(destination, 'obsolete.py'))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('gives Python-only payloads a distinct identity', () => {
  expect(primaryRuntimePayloadDigest('linux-x64', lock, undefined)).not.toBe(primaryRuntimePayloadDigest('linux-x64', lock, '11.7.0'))
})

it('keeps carrier pnpm versions aligned with the shared payload build', () => {
  const root = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
    packageManager: string
    devDependencies: { pnpm: string }
  }
  const desktop = JSON.parse(readFileSync(new URL('../../apps/desktop/package.json', import.meta.url), 'utf8')) as {
    devDependencies: { pnpm: string }
  }
  expect(desktop.devDependencies.pnpm).toBe(root.devDependencies.pnpm)
  expect(root.packageManager).toBe(`pnpm@${root.devDependencies.pnpm}`)
})

it('resolves desktop aliases, target Python versions, ._pth patching, and Electron-reused Node preparation offline', async () => {
  expect(resolvePrimaryRuntimeLockTarget('kylin-x64')).toBe('linux-x64')
  expect(resolvePrimaryRuntimeLockTarget('kylin-arm64')).toBe('linux-arm64')
  expect(resolvePrimaryRuntimeLockTarget('win10-x64')).toBe('win-x64')
  expect(resolvePrimaryRuntimeLockTarget('win-ia32')).toBe('win7-ia32')
  expect(resolvePrimaryRuntimeLockTarget('win7-x64')).toBe('win7-x64')
  expect(() => resolvePrimaryRuntimeLockTarget('freebsd-x64')).toThrow(/unsupported target/u)

  expect(targetPythonVersion('win7-ia32')).toBe('3.11.18')
  expect(targetPythonVersion('win7-x64')).toBe('3.12.16')
  expect(targetPythonVersion('linux-x64')).toBe(lock.pythonVersion)
  expect(primaryRuntimePayloadDigest('win7-ia32', lock, '11.7.0', '24.22.3'))
    .not.toBe(primaryRuntimePayloadDigest('win7-ia32', lock, '11.7.0'))

  const root = await mkdtemp(join(tmpdir(), 'dsh-primary-prep-'))
  try {
    const pthDir = join(root, 'embed-python')
    mkdirSync(pthDir, { recursive: true })
    writeFileSync(join(pthDir, 'python311._pth'), 'python311.zip\n.\n#import site\n')
    patchEmbedPythonPth(pthDir)
    expect(readFileSync(join(pthDir, 'python311._pth'), 'utf8')).toBe('python311.zip\n.\nLib/site-packages\nimport site\n')

    const customLock = structuredClone(lock)
    const cache = join(root, 'cache')
    mkdirSync(cache, { recursive: true })
    const fakePythonArchive = zipSync({ 'python.exe': Buffer.from('py'), 'python311._pth': Buffer.from('python311.zip\n.\n#import site\n') })
    const fakeWheel = zipSync({ ...win7WheelMetadata(), 'pkg.py': Buffer.from('ok = True\n') })
    const pyHash = createHash('sha256').update(fakePythonArchive).digest('hex')
    const whlHash = createHash('sha256').update(fakeWheel).digest('hex')
    await writeFile(join(cache, pyHash), fakePythonArchive)
    await writeFile(join(cache, whlHash), fakeWheel)

    const targetUrl = customLock.targets['win7-ia32'].pythonUrl
    expect(targetUrl).toContain('PythonVista')
    // Reassign checksums on the cloned lock so embed-zip + electronNode preparation runs offline.
    customLock.targets['win7-ia32'].pythonSha256 = pyHash
    for (const wheel of [...customLock.targets['win7-ia32'].wheels, ...customLock.wheels]) {
      wheel.sha256 = whlHash
    }
    const launcherSource = join(root, 'node-launcher.exe')
    writeFileSync(launcherSource, 'pe-launcher')

    const output = join(root, 'out')
    await preparePrimaryRuntime({
      target: 'win7-ia32',
      output,
      cache,
      version: '0.2.0-rc.2',
      electronNode: { version: '24.22.3', launcherSource },
      runtimeLock: customLock,
    })
    const manifest = JSON.parse(readFileSync(join(output, 'primary-runtime', 'runtime.json'), 'utf8')) as {
      platform: string
      arch: string
      node?: string
      nodeRuntime?: string
      python: string
    }
    expect(manifest).toMatchObject({
      platform: 'win32',
      arch: 'ia32',
      node: '24.22.3',
      nodeRuntime: 'electron',
      python: '3.11.18',
    })
    expect(readFileSync(join(output, 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'), 'utf8')).toBe('pe-launcher')
    expect(readFileSync(join(output, 'primary-runtime', 'dependencies', 'python', 'python311._pth'), 'utf8')).toContain('Lib/site-packages\nimport site')
    chmodSync(join(output, 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'), 0o644)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('computes UCRT content digests, copies app-local UCRT DLLs, and injects them during Win7 preparation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-primary-ucrt-'))
  try {
    const incomplete = join(root, 'incomplete')
    mkdirSync(incomplete, { recursive: true })
    writeFileSync(join(incomplete, 'ucrtbase.dll'), 'base')
    expect(() => win7UcrtContentDigest(incomplete)).toThrow(/UCRT set incomplete/u)

    const ucrtDir = join(root, 'ucrt')
    mkdirSync(ucrtDir, { recursive: true })
    const ucrtNames = [
      'ucrtbase.dll',
      'api-ms-win-crt-runtime-l1-1-0.dll',
      'api-ms-win-crt-stdio-l1-1-0.dll',
      'api-ms-win-crt-string-l1-1-0.dll',
      'api-ms-win-crt-math-l1-1-0.dll',
      'api-ms-win-crt-heap-l1-1-0.dll',
      'api-ms-win-crt-convert-l1-1-0.dll',
      'api-ms-win-crt-locale-l1-1-0.dll',
      'api-ms-win-crt-time-l1-1-0.dll',
      'api-ms-win-crt-filesystem-l1-1-0.dll',
    ]
    for (const name of ucrtNames) writeFileSync(join(ucrtDir, name), `payload:${name}`)
    writeFileSync(join(ucrtDir, 'unrelated.dll'), 'ignored')

    const digestA = win7UcrtContentDigest(ucrtDir)
    expect(digestA).toMatch(/^[a-f\d]{64}$/u)
    expect(primaryRuntimePayloadDigest('win7-x64', lock, '11.7.0', '24.22.3', digestA))
      .not.toBe(primaryRuntimePayloadDigest('win7-x64', lock, '11.7.0', '24.22.3'))

    const copyDest = join(root, 'dest')
    copyWin7Ucrt(ucrtDir, [copyDest])
    expect(readFileSync(join(copyDest, 'ucrtbase.dll'), 'utf8')).toBe('payload:ucrtbase.dll')
    expect(() => readFileSync(join(copyDest, 'unrelated.dll'))).toThrow()

    writeFileSync(join(ucrtDir, 'ucrtbase.dll'), 'updated-base')
    expect(win7UcrtContentDigest(ucrtDir)).not.toBe(digestA)

    const customLock = structuredClone(lock)
    const cache = join(root, 'cache')
    mkdirSync(cache, { recursive: true })
    const fakePythonArchive = zipSync({
      'python.exe': Buffer.from('py'),
      'python311._pth': Buffer.from('python311.zip\n.\n#import site\n'),
      'DLLs/sentinel.pyd': Buffer.from('pyd'),
    })
    const fakeWheel = zipSync({
      ...win7WheelMetadata(),
      'pkg.py': Buffer.from('ok = True\n'),
      'pillow.libs/zlib.dll': Buffer.from('z'),
    })
    const pyHash = createHash('sha256').update(fakePythonArchive).digest('hex')
    const whlHash = createHash('sha256').update(fakeWheel).digest('hex')
    await writeFile(join(cache, pyHash), fakePythonArchive)
    await writeFile(join(cache, whlHash), fakeWheel)
    customLock.targets['win7-ia32'].pythonSha256 = pyHash
    for (const wheel of [...customLock.targets['win7-ia32'].wheels, ...customLock.wheels]) {
      wheel.sha256 = whlHash
    }
    const launcherSource = join(root, 'node-launcher.exe')
    writeFileSync(launcherSource, 'pe-launcher')

    const output = join(root, 'out')
    await preparePrimaryRuntime({
      target: 'win7-ia32',
      output,
      cache,
      version: '0.2.0-rc.2',
      electronNode: { version: '24.22.3', launcherSource },
      win7UcrtSource: ucrtDir,
      runtimeLock: customLock,
    })
    const pythonRoot = join(output, 'primary-runtime', 'dependencies', 'python')
    expect(readFileSync(join(pythonRoot, 'ucrtbase.dll'), 'utf8')).toBe('updated-base')
    expect(readFileSync(join(pythonRoot, 'DLLs', 'ucrtbase.dll'), 'utf8')).toBe('updated-base')
    expect(readFileSync(join(pythonRoot, 'Lib', 'site-packages', 'pillow.libs', 'ucrtbase.dll'), 'utf8')).toBe('updated-base')
    chmodSync(join(output, 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'), 0o644)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
