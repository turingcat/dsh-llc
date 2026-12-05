/** Desktop carriers keep a complete interpreter payload even when SDK carriers choose Python-only. */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  smokePayload: vi.fn(),
  smokeOaSidecar: vi.fn(),
}))

vi.mock('../../../scripts/primary-runtime/prepare.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../../../scripts/primary-runtime/prepare.ts')>(),
  smokePrimaryRuntime: mocks.smokePayload,
}))

vi.mock('../scripts/prepare-oa-sidecar.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../scripts/prepare-oa-sidecar.ts')>(),
  smokeOaSidecar: mocks.smokeOaSidecar,
}))

import { smokePrimaryRuntime } from '../scripts/prepare-primary-runtime.ts'

afterEach(() => {
  vi.clearAllMocks()
})

it('rejects a Python-only native Desktop payload before executing interpreters', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-python-only-'))
  try {
    await writeFile(join(root, 'runtime.json'), JSON.stringify({
      desktopVersion: '1.0.0', platform: process.platform, arch: process.arch,
      python: '3.12.14', pythonPackages: { numpy: '2.3.5', pandas: '3.0.1' },
    }))
    expect(() => { smokePrimaryRuntime(root) }).toThrow('Desktop payload must declare node and pnpm')
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('skips OA sidecar smoke when oa-sidecar is absent and runs it once present', async () => {
  if (!['darwin', 'win32', 'linux'].includes(process.platform) || !['x64', 'arm64'].includes(process.arch)) return
  const root = await mkdtemp(join(tmpdir(), 'desktop-base-primary-'))
  try {
    await writeFile(join(root, 'runtime.json'), JSON.stringify({
      desktopVersion: '1.0.0', platform: process.platform, arch: process.arch,
      python: '3.12.14', node: '22.19.0', pnpm: '11.7.0', pythonPackages: { numpy: '2.3.5' },
    }))
    smokePrimaryRuntime(root)
    expect(mocks.smokePayload).toHaveBeenCalledOnce()
    expect(mocks.smokeOaSidecar).not.toHaveBeenCalled()

    await mkdir(join(root, 'oa-sidecar'))
    smokePrimaryRuntime(root)
    expect(mocks.smokePayload).toHaveBeenCalledTimes(2)
    expect(mocks.smokeOaSidecar).toHaveBeenCalledOnce()
  } finally { await rm(root, { recursive: true, force: true }) }
})
