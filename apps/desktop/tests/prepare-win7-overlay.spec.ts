import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { applyRuntimeOverlay } from '../scripts/runtime-overlay.ts'
import { readPeStaticImports } from '../scripts/pe-imports.ts'
import {
  buildWin7OverlayFromReference,
  extractPackageTarball,
  patchLibreOfficeKitRmSource,
  planWin7ShimDefs,
  resolveWin7OverlayLockPins,
} from '../scripts/prepare-win7-overlay.ts'

const roots: string[] = []

function makeTempDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-prep-win7-overlay-'))
  roots.push(root)
  return root
}

function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, 'utf8')
}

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

function createMockUcrt(root: string): string {
  const dir = join(root, 'ucrt')
  const names = [
    'ucrtbase.dll',
    'api-ms-win-crt-convert-l1-1-0.dll',
    'api-ms-win-crt-environment-l1-1-0.dll',
    'api-ms-win-crt-filesystem-l1-1-0.dll',
    'api-ms-win-crt-heap-l1-1-0.dll',
    'api-ms-win-crt-locale-l1-1-0.dll',
    'api-ms-win-crt-math-l1-1-0.dll',
    'api-ms-win-crt-runtime-l1-1-0.dll',
    'api-ms-win-crt-stdio-l1-1-0.dll',
    'api-ms-win-crt-string-l1-1-0.dll',
  ]
  for (const name of names) writeText(join(dir, name), `ucrt:${name}`)
  return dir
}

const LIBREOFFICE_INDEX_SAMPLE = [
  'import { lstat, mkdir, mkdtemp, open, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";',
  'export async function cleanDir(p) { return rm(p, { recursive: true, force: true }); }',
  '',
].join('\n')

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('prepare-win7-overlay', () => {
  it('resolves exact lockfile versions and SRI digests for both win7-x64 and win7-ia32', () => {
    const x64Pins = resolveWin7OverlayLockPins('win7-x64')
    expect(x64Pins.map(pin => pin.name)).toEqual([
      '@vscode/ripgrep',
      '@vscode/ripgrep-win32-x64',
      'sharp',
      '@img/sharp-win32-x64',
      '@deepseek-ai/libreoffice-kit',
      '@deepseek-ai/libreoffice-kit-win32-x64',
      'sherpa-onnx-node',
      'sherpa-onnx-win-x64',
    ])
    for (const pin of x64Pins) expect(pin.integrity).toMatch(/^sha512-/u)

    const ia32Pins = resolveWin7OverlayLockPins('win7-ia32')
    expect(ia32Pins.map(pin => pin.name)).toEqual([
      '@vscode/ripgrep',
      '@vscode/ripgrep-win32-ia32',
      'sharp',
      '@img/sharp-win32-ia32',
      '@deepseek-ai/libreoffice-kit',
      'sherpa-onnx-node',
      'sherpa-onnx-win-ia32',
      'koffi',
      '@koromix/koffi-win32-ia32',
    ])
    expect(ia32Pins.find(pin => pin.name === '@deepseek-ai/libreoffice-kit')?.version).toBe('0.1.1')
    expect(x64Pins.find(pin => pin.name === '@deepseek-ai/libreoffice-kit')?.version).not.toBe('0.1.1')
    for (const pin of ia32Pins) expect(pin.integrity).toMatch(/^sha512-/u)
  })

  it('patches libreoffice-kit fs/promises rm import without requiring copyFile or symlink', () => {
    const patched = patchLibreOfficeKitRmSource(LIBREOFFICE_INDEX_SAMPLE, 'const rm = async () => {};\n')
    expect(patched).toContain('import { lstat, mkdir, mkdtemp, open, readFile, rm as fsRm, stat, unlink, writeFile } from "node:fs/promises";')
    expect(patched).toContain('const rm = async () => {};')
    expect(() => patchLibreOfficeKitRmSource('export const noop = true\n', 'const rm = null;')).toThrow(/import anchor/u)
  })

  it('handles optional user32.dll cleanly in dshlo planning and builds/applies overlays for x64 and ia32', () => {
    const root = makeTempDir()
    const ucrtSource = createMockUcrt(root)

    // Case 1: win7-x64 without user32.dll (matching @deepseek-ai/libreoffice-kit-win32-x64@0.1.1)
    const refX64 = join(root, 'ref-x64', 'node_modules')
    mkdirSync(join(refX64, '@vscode', 'ripgrep-win32-x64', 'bin'), { recursive: true })
    writeFileSync(join(refX64, '@vscode', 'ripgrep-win32-x64', 'bin', 'rg.exe'), 'upstream-rg-x64')
    mkdirSync(join(refX64, '@img', 'sharp-win32-x64', 'lib'), { recursive: true })
    writeFileSync(
      join(refX64, '@img', 'sharp-win32-x64', 'lib', 'libvips-42.dll'),
      buildSyntheticPe(true, [
        { dllName: 'api-ms-win-core-synch-l1-2-0.dll', symbols: ['WaitOnAddress'] },
        { dllName: 'bcryptprimitives.dll', symbols: ['ProcessPrng'] },
      ]),
    )
    writeText(join(refX64, '@deepseek-ai', 'libreoffice-kit', 'lib', 'index.js'), LIBREOFFICE_INDEX_SAMPLE)
    writeText(join(refX64, '@deepseek-ai', 'libreoffice-kit', 'lib', 'cli.js'), LIBREOFFICE_INDEX_SAMPLE)
    mkdirSync(join(refX64, '@deepseek-ai', 'libreoffice-kit-win32-x64', 'bin'), { recursive: true })
    writeFileSync(
      join(refX64, '@deepseek-ai', 'libreoffice-kit-win32-x64', 'bin', 'libreoffice-kit.exe'),
      buildSyntheticPe(true, [
        { dllName: 'kernel32.dll', symbols: ['GetCurrentPackageFullName', 'GetSystemTimePreciseAsFileTime'] },
        { dllName: 'bcrypt.dll', symbols: ['BCryptKeyDerivation'] },
      ]),
    )
    mkdirSync(join(refX64, 'sherpa-onnx-win-x64'), { recursive: true })
    writeFileSync(
      join(refX64, 'sherpa-onnx-win-x64', 'onnxruntime.dll'),
      buildSyntheticPe(true, [
        { dllName: 'kernel32.dll', symbols: ['CreateFile2', 'GetSystemTimePreciseAsFileTime', 'GetProcessMitigationPolicy'] },
        { dllName: 'dxgi.dll', symbols: ['CreateDXGIFactory2'] },
        { dllName: 'api-ms-win-core-path-l1-1-0.dll', symbols: ['PathCchRemoveBackslash', 'PathCchRemoveFileSpec'] },
      ]),
    )

    const planNoUser32 = planWin7ShimDefs('win7-x64', refX64)
    expect(planNoUser32.dshloRenames).toEqual({ 'kernel32.dll': 'dshlo.dll', 'bcrypt.dll': 'dshlo.dll' })
    expect(planNoUser32.dshloDef?.content).not.toContain('SetThreadDpiAwarenessContext')

    const shimsDir = join(root, 'shims')
    writeText(join(shimsDir, 'rg.exe'), 'win7-static-rg-x64')
    writeText(join(shimsDir, 'dshw7.dll'), 'dshw7-bytes')
    writeText(join(shimsDir, 'dsho.dll'), 'dsho-bytes')
    writeText(join(shimsDir, 'dshlo.dll'), 'dshlo-bytes')

    const overlayX64 = join(root, 'overlay-x64')
    const manifestX64 = buildWin7OverlayFromReference({
      target: 'win7-x64',
      referenceNodeModules: refX64,
      outputDir: overlayX64,
      ucrtSource,
      rgExePath: join(shimsDir, 'rg.exe'),
      shimDlls: {
        dshw7: join(shimsDir, 'dshw7.dll'),
        dsho: join(shimsDir, 'dsho.dll'),
        dshlo: join(shimsDir, 'dshlo.dll'),
      },
      pins: { sharp: '0.35.3' },
      helperSource: 'const rm = async () => {};\n',
    })
    expect(manifestX64.entries.some(entry => entry.path.endsWith('dshlo.dll'))).toBe(true)

    const runtimeX64 = join(root, 'runtime-x64')
    mkdirSync(runtimeX64, { recursive: true })
    // Copy reference tree cleanly to simulate fresh runtime materialization before applying overlay.
    const refRgOrig = readFileSync(join(refX64, '@vscode', 'ripgrep-win32-x64', 'bin', 'rg.exe'))
    mkdirSync(join(runtimeX64, 'node_modules', '@vscode', 'ripgrep-win32-x64', 'bin'), { recursive: true })
    writeFileSync(join(runtimeX64, 'node_modules', '@vscode', 'ripgrep-win32-x64', 'bin', 'rg.exe'), refRgOrig)
    for (const rel of [
      ['@img', 'sharp-win32-x64', 'lib', 'libvips-42.dll'],
      ['@deepseek-ai', 'libreoffice-kit', 'lib', 'index.js'],
      ['@deepseek-ai', 'libreoffice-kit', 'lib', 'cli.js'],
      ['@deepseek-ai', 'libreoffice-kit-win32-x64', 'bin', 'libreoffice-kit.exe'],
      ['sherpa-onnx-win-x64', 'onnxruntime.dll'],
    ] as const) {
      const dst = join(runtimeX64, 'node_modules', ...rel)
      mkdirSync(dirname(dst), { recursive: true })
      writeFileSync(dst, readFileSync(join(refX64, ...rel)))
    }
    const appliedX64 = applyRuntimeOverlay(overlayX64, runtimeX64)
    expect(appliedX64).toContain('node_modules/@img/sharp-win32-x64/lib/dshw7.dll')
    expect(appliedX64).toContain('node_modules/node-pty/prebuilds/win32-x64/conpty/ucrtbase.dll')
    expect(readPeStaticImports(readFileSync(join(runtimeX64, 'node_modules', 'sherpa-onnx-win-x64', 'onnxruntime.dll')))
      .every(imp => imp.dll === 'dsho.dll')).toBe(true)

    // Case 2: win7-x64 with dsoffice.exe (0.2.x) and user32.dll imported exercises SetThreadDpiAwarenessContext optional forwarding.
    writeFileSync(
      join(refX64, '@deepseek-ai', 'libreoffice-kit-win32-x64', 'bin', 'dsoffice.exe'),
      buildSyntheticPe(true, [
        { dllName: 'kernel32.dll', symbols: ['GetCurrentPackageFullName', 'GetSystemTimePreciseAsFileTime'] },
        { dllName: 'user32.dll', symbols: ['SetThreadDpiAwarenessContext'] },
        { dllName: 'bcrypt.dll', symbols: ['BCryptKeyDerivation'] },
      ]),
    )
    const planWithUser32 = planWin7ShimDefs('win7-x64', refX64)
    expect(planWithUser32.dshloRenames?.['user32.dll']).toBe('dshlo.dll')
    expect(planWithUser32.dshloDef?.content).toContain('SetThreadDpiAwarenessContext = DshSetThreadDpiAwarenessContext')
    const overlayDsoffice = join(root, 'overlay-x64-dsoffice')
    const manifestDsoffice = buildWin7OverlayFromReference({
      target: 'win7-x64',
      referenceNodeModules: refX64,
      outputDir: overlayDsoffice,
      ucrtSource,
      rgExePath: join(shimsDir, 'rg.exe'),
      shimDlls: {
        dshw7: join(shimsDir, 'dshw7.dll'),
        dsho: join(shimsDir, 'dsho.dll'),
        dshlo: join(shimsDir, 'dshlo.dll'),
      },
      pins: { sharp: '0.35.3' },
      helperSource: 'const rm = async () => {};\n',
    })
    expect(manifestDsoffice.entries.some(entry => entry.path === 'node_modules/@deepseek-ai/libreoffice-kit-win32-x64/bin/dsoffice.exe')).toBe(true)

    // Case 3: win7-ia32 skips libreoffice-kit-win32-x64 native binary and rewrites ia32 PE32 images.
    const refIa32 = join(root, 'ref-ia32', 'node_modules')
    mkdirSync(join(refIa32, '@vscode', 'ripgrep-win32-ia32', 'bin'), { recursive: true })
    writeFileSync(join(refIa32, '@vscode', 'ripgrep-win32-ia32', 'bin', 'rg.exe'), 'upstream-rg-ia32')
    mkdirSync(join(refIa32, '@img', 'sharp-win32-ia32', 'lib'), { recursive: true })
    writeFileSync(
      join(refIa32, '@img', 'sharp-win32-ia32', 'lib', 'libvips-42.dll'),
      buildSyntheticPe(false, [
        { dllName: 'api-ms-win-core-synch-l1-2-0.dll', symbols: ['WaitOnAddress'] },
        { dllName: 'bcryptprimitives.dll', symbols: ['ProcessPrng'] },
      ]),
    )
    writeText(join(refIa32, '@deepseek-ai', 'libreoffice-kit', 'lib', 'index.js'), LIBREOFFICE_INDEX_SAMPLE)
    writeText(join(refIa32, '@deepseek-ai', 'libreoffice-kit', 'lib', 'cli.js'), LIBREOFFICE_INDEX_SAMPLE)
    mkdirSync(join(refIa32, 'sherpa-onnx-win-ia32'), { recursive: true })
    writeFileSync(
      join(refIa32, 'sherpa-onnx-win-ia32', 'onnxruntime.dll'),
      buildSyntheticPe(false, [
        { dllName: 'kernel32.dll', symbols: ['CreateFile2', 'GetSystemTimePreciseAsFileTime', 'GetProcessMitigationPolicy'] },
        { dllName: 'dxgi.dll', symbols: ['CreateDXGIFactory2'] },
        { dllName: 'api-ms-win-core-path-l1-1-0.dll', symbols: ['PathCchRemoveBackslash', 'PathCchRemoveFileSpec'] },
      ]),
    )
    mkdirSync(join(refIa32, '@koromix', 'koffi-win32-ia32', 'win32_ia32'), { recursive: true })
    writeFileSync(
      join(refIa32, '@koromix', 'koffi-win32-ia32', 'win32_ia32', 'koffi.node'),
      buildSyntheticPe(false, [
        { dllName: 'kernel32.dll', symbols: ['GetCurrentProcessId', 'GetSystemTimePreciseAsFileTime'] },
        { dllName: 'advapi32.dll', symbols: ['SystemFunction036'] },
      ]),
    )
    writeText(join(shimsDir, 'dshkf.dll'), 'dshkf-bytes')

    const ia32Plan = planWin7ShimDefs('win7-ia32', refIa32)
    expect(ia32Plan.dshkfRenames).toEqual({ 'kernel32.dll': 'dshkf.dll' })
    expect(ia32Plan.dshkfDef?.content).toContain('LIBRARY dshkf')
    expect(ia32Plan.dshkfDef?.content).toContain('GetSystemTimePreciseAsFileTime = DshGetSystemTimePreciseAsFileTime')
    expect(ia32Plan.dshkfDef?.content).toContain('GetCurrentProcessId = kernel32.GetCurrentProcessId')

    const overlayIa32 = join(root, 'overlay-ia32')
    const manifestIa32 = buildWin7OverlayFromReference({
      target: 'win7-ia32',
      referenceNodeModules: refIa32,
      outputDir: overlayIa32,
      ucrtSource,
      rgExePath: join(shimsDir, 'rg.exe'),
      shimDlls: {
        dshw7: join(shimsDir, 'dshw7.dll'),
        dsho: join(shimsDir, 'dsho.dll'),
        dshkf: join(shimsDir, 'dshkf.dll'),
      },
      pins: { sharp: '0.35.3', koffi: '3.1.1' },
      helperSource: 'const rm = async () => {};\n',
    })
    expect(manifestIa32.entries.some(entry => entry.path.includes('dshlo.dll'))).toBe(false)
    expect(manifestIa32.entries.some(entry => entry.path === 'node_modules/sherpa-onnx-win-ia32/dsho.dll')).toBe(true)
    expect(manifestIa32.entries.some(entry => entry.path === 'node_modules/@koromix/koffi-win32-ia32/win32_ia32/dshkf.dll')).toBe(true)
    expect(manifestIa32.entries.some(entry => entry.path === 'node_modules/@koromix/koffi-win32-ia32/win32_ia32/koffi.node')).toBe(true)
    expect(manifestIa32.entries.some(entry => entry.path === 'node_modules/node-pty/prebuilds/win32-ia32/ucrtbase.dll')).toBe(true)
    expect(createHash('sha256').update(readFileSync(join(overlayIa32, 'files/sharp/dshw7.dll'))).digest('hex'))
      .toBe(manifestIa32.entries.find(entry => entry.path.endsWith('dshw7.dll'))?.sha256)

    const runtimeIa32 = join(root, 'runtime-ia32')
    mkdirSync(runtimeIa32, { recursive: true })
    for (const rel of [
      ['@vscode', 'ripgrep-win32-ia32', 'bin', 'rg.exe'],
      ['@img', 'sharp-win32-ia32', 'lib', 'libvips-42.dll'],
      ['@deepseek-ai', 'libreoffice-kit', 'lib', 'index.js'],
      ['@deepseek-ai', 'libreoffice-kit', 'lib', 'cli.js'],
      ['sherpa-onnx-win-ia32', 'onnxruntime.dll'],
      ['@koromix', 'koffi-win32-ia32', 'win32_ia32', 'koffi.node'],
    ] as const) {
      const dst = join(runtimeIa32, 'node_modules', ...rel)
      mkdirSync(dirname(dst), { recursive: true })
      writeFileSync(dst, readFileSync(join(refIa32, ...rel)))
    }
    const appliedIa32 = applyRuntimeOverlay(overlayIa32, runtimeIa32)
    expect(appliedIa32).toContain('node_modules/@koromix/koffi-win32-ia32/win32_ia32/dshkf.dll')
    expect([...new Set(readPeStaticImports(
      readFileSync(join(runtimeIa32, 'node_modules', '@koromix', 'koffi-win32-ia32', 'win32_ia32', 'koffi.node')),
    ).map(imp => imp.dll))]).toEqual(['dshkf.dll', 'advapi32.dll'])
  })

  it('extracts tarballs with @ in filenames via a relative stage file and removes staging dir', () => {
    const root = makeTempDir()
    const sourceTree = join(root, 'tar-src')
    writeText(join(sourceTree, 'package', 'lib', 'index.js'), 'export const ok = true\n')
    const archivePath = join(sourceTree, '@scope+pkg-1.0.0.tgz')
    execFileSync('tar', ['-czf', '@scope+pkg-1.0.0.tgz', 'package'], { cwd: sourceTree, windowsHide: true })

    const destinationDir = join(root, 'extracted', '@scope', 'pkg')
    const stageRoot = join(root, 'stage')
    extractPackageTarball(archivePath, destinationDir, stageRoot)

    expect(readFileSync(join(destinationDir, 'lib', 'index.js'), 'utf8')).toBe('export const ok = true\n')
    expect(existsSync(stageRoot)).toBe(false)
  })
})
