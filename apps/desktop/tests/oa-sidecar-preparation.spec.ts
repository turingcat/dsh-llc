/** Sidecar preparation owns source relocation and locked dependencies. */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { zipSync } from 'fflate'
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { readPeStaticImports } from '../scripts/pe-imports.ts'
import {
  prepareOaSidecar,
  oaSidecarPayloadDigest,
  planOaSidecarPydanticCoreShim,
  resolveOaSidecarSource,
} from '../scripts/prepare-oa-sidecar.ts'

function buildSyntheticPe(
  isPe64: boolean,
  dlls: readonly { readonly dllName: string; readonly symbols: readonly string[] }[],
): Buffer {
  const sectionRva = 0x1000
  const sectionRaw = 0x200
  const sectionBuf = Buffer.alloc(0x2000, 0)
  let cursor = 0
  const alloc = (size: number, align = 4): number => {
    cursor = (cursor + align - 1) & ~(align - 1)
    const offset = cursor
    cursor += size
    return offset
  }
  const writeAscii = (text: string): number => {
    const offset = alloc(text.length + 1, 1)
    sectionBuf.write(text, offset, 'ascii')
    return sectionRva + offset
  }

  const descriptorSize = (dlls.length + 1) * 20
  const importDirOffset = alloc(descriptorSize, 4)
  const thunkWidth = isPe64 ? 8 : 4
  for (const [index, spec] of dlls.entries()) {
    const descOffset = importDirOffset + index * 20
    const thunkOffset = alloc((spec.symbols.length + 1) * thunkWidth, 8)
    sectionBuf.writeUInt32LE(sectionRva + thunkOffset, descOffset)
    sectionBuf.writeUInt32LE(writeAscii(spec.dllName), descOffset + 12)
    for (const [symIndex, sym] of spec.symbols.entries()) {
      const hintOffset = alloc(2 + sym.length + 1, 2)
      sectionBuf.write(sym, hintOffset + 2, 'ascii')
      sectionBuf.writeUInt32LE(sectionRva + hintOffset, thunkOffset + symIndex * thunkWidth)
    }
  }

  const peOffset = 0x80
  const optionalSize = isPe64 ? 240 : 224
  const dataDirOffset = peOffset + 24 + (isPe64 ? 112 : 96)
  const sectionTableOffset = peOffset + 24 + optionalSize
  const image = Buffer.alloc(sectionRaw + cursor, 0)
  image.writeUInt16LE(0x5a4d, 0)
  image.writeUInt32LE(peOffset, 0x3c)
  image.writeUInt32LE(0x00004550, peOffset)
  image.writeUInt16LE(1, peOffset + 6)
  image.writeUInt16LE(optionalSize, peOffset + 20)
  image.writeUInt16LE(isPe64 ? 0x20b : 0x10b, peOffset + 24)
  image.writeUInt32LE(16, peOffset + 24 + (isPe64 ? 108 : 92))
  image.writeUInt32LE(sectionRva + importDirOffset, dataDirOffset + 8)
  image.writeUInt32LE(descriptorSize, dataDirOffset + 12)
  image.write('.idata', sectionTableOffset, 'ascii')
  image.writeUInt32LE(cursor, sectionTableOffset + 8)
  image.writeUInt32LE(sectionRva, sectionTableOffset + 12)
  image.writeUInt32LE(cursor, sectionTableOffset + 16)
  image.writeUInt32LE(sectionRaw, sectionTableOffset + 20)
  sectionBuf.subarray(0, cursor).copy(image, sectionRaw)
  return image
}

interface SidecarLock {
  readonly pythonPackages: Record<string, string>
  readonly wheels: readonly { readonly url: string; readonly sha256: string }[]
  readonly targets: Record<string, readonly { readonly url: string; readonly sha256: string }[]>
}

const oaSidecarRoot = resolve(import.meta.dirname, '../../../python/oa-sidecar')
const oaSidecarLockPath = join(oaSidecarRoot, 'runtime-lock.json')
const oaSidecarLock = existsSync(oaSidecarLockPath)
  ? (JSON.parse(readFileSync(oaSidecarLockPath, 'utf8')) as SidecarLock)
  : undefined

describe.skipIf(oaSidecarLock === undefined)('repository OA sidecar lock', () => {
  it.each(oaSidecarLock === undefined ? [] : Object.entries(oaSidecarLock.targets))('covers every locked distribution for Desktop %s', (_target, wheels) => {
    const normalize = (name: string): string => name.toLowerCase().replace(/[-_.]+/gu, '-')
    const records = [...oaSidecarLock!.wheels, ...wheels].map((wheel) => {
      const [name, version] = new URL(wheel.url).pathname.split('/').at(-1)!.split('-')
      expect(wheel.sha256).toMatch(/^[a-f\d]{64}$/u)
      return [normalize(name!), version] as const
    })
    expect(new Set(records.map(([name]) => name)).size).toBe(records.length)
    expect(Object.fromEntries(records)).toEqual(Object.fromEntries(
      Object.entries(oaSidecarLock!.pythonPackages).map(([name, version]) => [normalize(name), version]),
    ))
  })
})

it('resolves optional OA sidecar source directories and respects opt-out', async () => {
  const root = await mkdtemp(join(tmpdir(), 'oa-sidecar-resolve-'))
  try {
    const valid = join(root, 'valid')
    const missing = join(root, 'missing')
    await mkdir(valid)
    await mkdir(missing)
    await writeFile(join(valid, 'run.py'), '')
    await writeFile(join(valid, 'runtime-lock.json'), '{}')
    expect(resolveOaSidecarSource({ DSH_DESKTOP_OA_SIDECAR_DIR: 'none' }, valid)).toBeUndefined()
    expect(resolveOaSidecarSource({ DSH_DESKTOP_OA_SIDECAR_DIR: valid }, missing)).toBe(valid)
    expect(() => resolveOaSidecarSource({ DSH_DESKTOP_OA_SIDECAR_DIR: missing }, valid)).toThrow(/must contain run\.py/u)
    expect(resolveOaSidecarSource({}, valid)).toBe(valid)
    expect(resolveOaSidecarSource({}, missing)).toBeUndefined()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('copies source and protocols with verified wheels and changes identity with source bytes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'oa-sidecar-build-'))
  try {
    const source = join(root, 'source'), payload = join(root, 'payload'), cache = join(root, 'cache')
    await mkdir(join(source, 'src', 'seeyon_cli'), { recursive: true })
    await mkdir(join(source, 'docs', 'protocols'), { recursive: true })
    await mkdir(payload)
    await mkdir(cache)
    await writeFile(join(payload, 'runtime.json'), JSON.stringify({ payloadDigest: 'base-runtime' }))
    await writeFile(join(source, 'run.py'), 'print("ready")\n')
    await writeFile(join(source, 'check.py'), 'value = 1\n')
    await writeFile(join(source, 'src', 'seeyon_cli', 'sidecar.py'), 'value = 1\n')
    await writeFile(join(source, 'docs', 'protocols', 'review.yaml'), 'operation: review\n')
    const wheel = zipSync({ 'sample.py': Buffer.from('sample = 42\n') })
    const hash = createHash('sha256').update(wheel).digest('hex')
    await writeFile(join(cache, hash), wheel)
    await writeFile(join(source, 'runtime-lock.json'), JSON.stringify({ pythonPackages: { sample: '1.0' },
      wheels: [{ url: 'https://unused.invalid/sample.whl', sha256: hash }], targets: { 'mac-arm64': [] } }))
    const before = oaSidecarPayloadDigest(source)
    await mkdir(join(source, 'src', 'heybuddy_oa_sidecar.egg-info'))
    await writeFile(join(source, 'src', 'heybuddy_oa_sidecar.egg-info', 'SOURCES.txt'), '/developer-only-path')
    expect(oaSidecarPayloadDigest(source)).toBe(before)
    await prepareOaSidecar({ source, payload, cache, target: 'mac-arm64' })
    expect(await readdir(join(payload, 'oa-sidecar', 'src'))).toEqual(['seeyon_cli'])
    expect(await readFile(join(payload, 'oa-sidecar', 'src', 'seeyon_cli', 'sidecar.py'), 'utf8')).toBe('value = 1\n')
    expect(await readFile(join(payload, 'oa-sidecar', 'docs', 'protocols', 'review.yaml'), 'utf8')).toBe('operation: review\n')
    expect(await readFile(join(payload, 'oa-sidecar', 'site-packages', 'sample.py'), 'utf8')).toBe('sample = 42\n')
    const first = (JSON.parse(await readFile(join(payload, 'runtime.json'), 'utf8')) as { payloadDigest: string }).payloadDigest
    expect(first).not.toBe('base-runtime')
    await writeFile(join(source, 'src', 'seeyon_cli', 'sidecar.py'), 'value = 2\n')
    expect(oaSidecarPayloadDigest(source)).not.toBe(before)
    await writeFile(join(payload, 'runtime.json'), JSON.stringify({ payloadDigest: 'base-runtime' }))
    await prepareOaSidecar({ source, payload, cache, target: 'mac-arm64' })
    expect((JSON.parse(await readFile(join(payload, 'runtime.json'), 'utf8')) as { payloadDigest: string }).payloadDigest).not.toBe(first)
    await expect(prepareOaSidecar({ source, payload, cache, target: 'win-x64' })).rejects.toThrow('missing OA sidecar wheel target')
    await writeFile(join(cache, hash), 'corrupt')
    await expect(prepareOaSidecar({ source, payload, cache, target: 'mac-arm64' })).rejects.toThrow('checksum mismatch')
  } finally { await rm(root, { recursive: true, force: true }) }
})

describe('OA sidecar Windows 7 pydantic_core shim', () => {
  const pydanticImports = [
    {
      dllName: 'KERNEL32.dll',
      symbols: ['GetCurrentProcessId', 'GetSystemTimePreciseAsFileTime', 'TlsAlloc'],
    },
    {
      dllName: 'api-ms-win-core-synch-l1-2-0.dll',
      symbols: ['WaitOnAddress', 'WakeByAddressSingle', 'WakeByAddressAll'],
    },
    {
      dllName: 'bcryptprimitives.dll',
      symbols: ['ProcessPrng'],
    },
    {
      dllName: 'python312.dll',
      symbols: ['PyModule_Create2'],
    },
  ] as const

  it('rejects unshimmed synch or bcryptprimitives imports in pydantic_core', () => {
    const unexpectedPe = buildSyntheticPe(true, [
      ...pydanticImports.slice(0, 1),
      {
        dllName: 'api-ms-win-core-synch-l1-2-0.dll',
        symbols: ['WaitOnAddress', 'WakeByAddressSingle', 'WakeByAddressAll', 'SomeFutureSynchApi'],
      },
      pydanticImports[2],
    ])
    expect(() => planOaSidecarPydanticCoreShim(unexpectedPe)).toThrow(/unshimmed Windows 8\+ API/u)
  })

  it.each([
    { target: 'win7-x64', expectedArch: 'x64', isPe64: true, pydName: '_pydantic_core.cp312-win_amd64.pyd' },
    { target: 'win7-ia32', expectedArch: 'ia32', isPe64: false, pydName: '_pydantic_core.cp311-win32.pyd' },
  ] as const)('stages dshpc.dll and rewrites _pydantic_core imports for $target', async ({ target, expectedArch, isPe64, pydName }) => {
    const root = await mkdtemp(join(tmpdir(), `oa-sidecar-${target}-`))
    try {
      const source = join(root, 'source')
      const payload = join(root, 'payload')
      const cache = join(root, 'cache')
      await mkdir(join(source, 'src', 'seeyon_cli'), { recursive: true })
      await mkdir(join(source, 'docs', 'protocols'), { recursive: true })
      await mkdir(payload)
      await mkdir(cache)
      await writeFile(join(source, 'run.py'), 'print("ready")\n')
      await writeFile(join(source, 'check.py'), 'value = 1\n')
      await writeFile(join(source, 'src', 'seeyon_cli', 'sidecar.py'), 'value = 1\n')
      await writeFile(join(source, 'docs', 'protocols', 'review.yaml'), 'operation: review\n')

      const syntheticPyd = buildSyntheticPe(isPe64, [
        ...pydanticImports.slice(0, 3),
        { dllName: isPe64 ? 'python312.dll' : 'python311.dll', symbols: ['PyModule_Create2'] },
      ])
      const wheel = zipSync({ [`pydantic_core/${pydName}`]: syntheticPyd })
      const wheelHash = createHash('sha256').update(wheel).digest('hex')
      await writeFile(join(cache, wheelHash), wheel)
      await writeFile(join(source, 'runtime-lock.json'), JSON.stringify({
        pythonPackages: { 'pydantic-core': '2.50.2' },
        wheels: [],
        targets: { [target]: [{ url: `https://unused.invalid/${target}.whl`, sha256: wheelHash }] },
      }))

      const compile = async (
        dllContent: string, shared?: { root: string; commit: string },
      ): Promise<{ digest: string; defText: string }> => {
        await writeFile(join(payload, 'runtime.json'), JSON.stringify({ payloadDigest: 'base-runtime' }))
        let capturedDef = ''
        await prepareOaSidecar({
          source,
          payload,
          cache,
          target,
          ...(shared === undefined ? {} : { shared }),
          compileShim: (request) => {
            expect(request.name).toBe('dshpc')
            expect(request.arch).toBe(expectedArch)
            capturedDef = readFileSync(request.defPath, 'utf8')
            writeFileSync(join(request.outDir, 'dshpc.dll'), dllContent)
          },
        })
        const { payloadDigest } = JSON.parse(await readFile(join(payload, 'runtime.json'), 'utf8')) as { payloadDigest: string }
        return { digest: payloadDigest, defText: capturedDef }
      }

      const first = await compile('dshpc-dll-v1')
      expect(first.defText).toContain('LIBRARY dshpc')
      expect(first.defText).toContain('WaitOnAddress = DshWaitOnAddress')
      expect(first.defText).toContain('WakeByAddressSingle = DshWakeByAddressSingle')
      expect(first.defText).toContain('WakeByAddressAll = DshWakeByAddressAll')
      expect(first.defText).toContain('ProcessPrng = DshProcessPrng')
      expect(first.defText).toContain('GetSystemTimePreciseAsFileTime = DshGetSystemTimePreciseAsFileTime')
      expect(first.defText).toContain('GetCurrentProcessId = kernel32.GetCurrentProcessId')
      expect(first.defText).toContain('TlsAlloc = kernel32.TlsAlloc')

      const pydanticDir = join(payload, 'oa-sidecar', 'site-packages', 'pydantic_core')
      expect(await readFile(join(pydanticDir, 'dshpc.dll'), 'utf8')).toBe('dshpc-dll-v1')
      const patchedDlls = [...new Set(readPeStaticImports(await readFile(join(pydanticDir, pydName))).map(imp => imp.dll))]
      expect(patchedDlls).toEqual(['dshpc.dll', isPe64 ? 'python312.dll' : 'python311.dll'])

      const second = await compile('dshpc-dll-v2')
      expect(second.digest).not.toBe(first.digest)

      const shared = { root: join(root, 'shared'), commit: 'a'.repeat(40) }
      const rc = await compile('shared-dll', shared)
      expect(rc.defText).toContain('LIBRARY dshpc')
      await writeFile(join(pydanticDir, 'dshpc.dll'), 'per-package-signature')
      const stable = await compile('must-not-recompile', shared)
      expect(stable.defText).toBe('')
      expect(stable.digest).toBe(rc.digest)
      expect(await readFile(join(pydanticDir, 'dshpc.dll'), 'utf8')).toBe('shared-dll')
      const [key] = await readdir(shared.root)
      await writeFile(join(shared.root, key!, 'payload', 'oa-sidecar', 'run.py'), 'tampered')
      await expect(compile('untrusted', shared)).rejects.toThrow('integrity mismatch')
      await writeFile(join(source, 'run.py'), 'updated')
      expect((await compile('new-dll', shared)).digest).not.toBe(rc.digest)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
