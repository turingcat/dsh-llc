/** Sidecar preparation owns source relocation and locked dependencies. */
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { zipSync } from 'fflate'
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { prepareOaSidecar, oaSidecarPayloadDigest, resolveOaSidecarSource } from '../scripts/prepare-oa-sidecar.ts'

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
