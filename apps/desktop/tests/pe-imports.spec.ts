import { describe, expect, it } from 'vitest'
import { generateForwardDef, readPeStaticImports, renamePeImportDlls } from '../scripts/pe-imports.ts'

interface SyntheticDllSpec {
  readonly dllName: string
  readonly symbols: readonly ({ readonly kind: 'name'; readonly name: string } | { readonly kind: 'ordinal'; readonly ordinal: number })[]
}

function buildSyntheticPe(options: {
  readonly isPe64: boolean
  readonly useOriginalFirstThunk?: boolean
  readonly includeBoundImport?: boolean
  readonly dlls: readonly SyntheticDllSpec[]
}): Buffer {
  // Single section at RVA 0x1000, file offset 0x200.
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

  const descriptorSize = (options.dlls.length + 1) * 20
  const importDirOffset = alloc(descriptorSize, 4)
  const importDirRva = sectionRva + importDirOffset
  const thunkWidth = options.isPe64 ? 8 : 4

  for (const [index, spec] of options.dlls.entries()) {
    const descOffset = importDirOffset + index * 20
    const thunkOffset = alloc((spec.symbols.length + 1) * thunkWidth, 8)
    const thunkRva = sectionRva + thunkOffset
    const dllNameRva = writeAscii(spec.dllName)

    if (options.useOriginalFirstThunk !== false) {
      sectionBuf.writeUInt32LE(thunkRva, descOffset)
    } else {
      sectionBuf.writeUInt32LE(thunkRva, descOffset + 16)
    }
    sectionBuf.writeUInt32LE(dllNameRva, descOffset + 12)

    for (const [symIndex, symbol] of spec.symbols.entries()) {
      const slot = thunkOffset + symIndex * thunkWidth
      if (symbol.kind === 'ordinal') {
        if (options.isPe64) {
          sectionBuf.writeUInt32LE(symbol.ordinal & 0xffff, slot)
          sectionBuf.writeUInt32LE(0x80000000, slot + 4)
        } else {
          sectionBuf.writeUInt32LE(((symbol.ordinal & 0xffff) | 0x80000000) >>> 0, slot)
        }
      } else {
        const hintNameOffset = alloc(2 + symbol.name.length + 1, 2)
        sectionBuf.writeUInt16LE(0, hintNameOffset)
        sectionBuf.write(symbol.name, hintNameOffset + 2, 'ascii')
        sectionBuf.writeUInt32LE(sectionRva + hintNameOffset, slot)
      }
    }
  }

  const peOffset = 0x80
  const optionalSize = options.isPe64 ? 240 : 224
  const dataDirOffset = peOffset + 24 + (options.isPe64 ? 112 : 96)
  const sectionTableOffset = peOffset + 24 + optionalSize
  const totalSize = sectionRaw + cursor
  const image = Buffer.alloc(totalSize, 0)

  image.writeUInt16LE(0x5a4d, 0)
  image.writeUInt32LE(peOffset, 0x3c)
  image.writeUInt32LE(0x00004550, peOffset)
  image.writeUInt16LE(1, peOffset + 6)
  image.writeUInt16LE(optionalSize, peOffset + 20)
  image.writeUInt16LE(options.isPe64 ? 0x20b : 0x10b, peOffset + 24)
  image.writeUInt32LE(16, peOffset + 24 + (options.isPe64 ? 108 : 92))

  // Import directory = entry 1
  image.writeUInt32LE(importDirRva, dataDirOffset + 8)
  image.writeUInt32LE(descriptorSize, dataDirOffset + 12)

  // Bound import directory = entry 11
  if (options.includeBoundImport) {
    image.writeUInt32LE(0x1800, dataDirOffset + 11 * 8)
    image.writeUInt32LE(0x40, dataDirOffset + 11 * 8 + 4)
  }

  image.write('.idata', sectionTableOffset, 'ascii')
  image.writeUInt32LE(cursor, sectionTableOffset + 8)
  image.writeUInt32LE(sectionRva, sectionTableOffset + 12)
  image.writeUInt32LE(cursor, sectionTableOffset + 16)
  image.writeUInt32LE(sectionRaw, sectionTableOffset + 20)
  sectionBuf.subarray(0, cursor).copy(image, sectionRaw)
  return image
}

describe('pe-imports', () => {
  it('reads static named and ordinal imports from PE32+ and PE32 images and renames DLLs', () => {
    const pe64 = buildSyntheticPe({
      isPe64: true,
      includeBoundImport: true,
      dlls: [
        {
          dllName: 'KERNEL32.dll',
          symbols: [{ kind: 'name', name: 'GetSystemTimePreciseAsFileTime' }, { kind: 'name', name: 'Sleep' }],
        },
        {
          dllName: 'api-ms-win-core-synch-l1-2-0.dll',
          symbols: [{ kind: 'name', name: 'WaitOnAddress' }, { kind: 'ordinal', ordinal: 42 }],
        },
      ],
    })

    expect(readPeStaticImports(pe64)).toEqual([
      { dll: 'kernel32.dll', name: 'GetSystemTimePreciseAsFileTime' },
      { dll: 'kernel32.dll', name: 'Sleep' },
      { dll: 'api-ms-win-core-synch-l1-2-0.dll', name: 'WaitOnAddress' },
      { dll: 'api-ms-win-core-synch-l1-2-0.dll', name: '#42' },
    ])

    const patched = renamePeImportDlls(pe64, {
      'API-MS-WIN-CORE-SYNCH-L1-2-0.DLL': 'dshw7.dll',
    })
    expect(patched.renamed).toEqual([
      'api-ms-win-core-synch-l1-2-0.dll -> dshw7.dll',
      'bound import directory cleared',
    ])
    expect(readPeStaticImports(patched.bytes).map(row => row.dll)).toEqual([
      'kernel32.dll',
      'kernel32.dll',
      'dshw7.dll',
      'dshw7.dll',
    ])
    // Original buffer remains unmodified.
    expect(readPeStaticImports(pe64)[2]?.dll).toBe('api-ms-win-core-synch-l1-2-0.dll')

    // PE32 (ia32) falling back to FirstThunk when OriginalFirstThunk is 0
    const pe32 = buildSyntheticPe({
      isPe64: false,
      useOriginalFirstThunk: false,
      dlls: [
        {
          dllName: 'bcryptprimitives.dll',
          symbols: [{ kind: 'name', name: 'ProcessPrng' }, { kind: 'ordinal', ordinal: 9 }],
        },
      ],
    })
    expect(readPeStaticImports(pe32)).toEqual([
      { dll: 'bcryptprimitives.dll', name: 'ProcessPrng' },
      { dll: 'bcryptprimitives.dll', name: '#9' },
    ])
  })

  it('rejects oversized replacements, missing import DLLs, and invalid PE inputs', () => {
    const pe = buildSyntheticPe({
      isPe64: false,
      dlls: [{ dllName: 'dxgi.dll', symbols: [{ kind: 'name', name: 'CreateDXGIFactory2' }] }],
    })
    expect(() => renamePeImportDlls(pe, { 'dxgi.dll': 'very-long-shim-name.dll' })).toThrow(/longer/u)
    expect(() => renamePeImportDlls(pe, { 'kernel32.dll': 'dsho.dll' })).toThrow(/not imported/u)
    expect(() => readPeStaticImports(Buffer.from('not-a-pe'))).toThrow(/MZ header/u)
  })

  it('generates forwarder .def files with required and optional implementations', () => {
    const imports = [
      { dll: 'kernel32.dll', name: 'GetSystemTimePreciseAsFileTime' },
      { dll: 'kernel32.dll', name: 'CreateFileW' },
      { dll: 'bcrypt.dll', name: 'BCryptKeyDerivation' },
    ]
    const def = generateForwardDef({
      imports,
      library: 'dshlo',
      dlls: ['kernel32.dll', 'user32.dll', 'bcrypt.dll'],
      implemented: {
        GetSystemTimePreciseAsFileTime: 'DshGetSystemTimePreciseAsFileTime',
        BCryptKeyDerivation: 'DshBCryptKeyDerivation',
      },
      optionalImplemented: {
        SetThreadDpiAwarenessContext: 'DshSetThreadDpiAwarenessContext',
      },
    })
    expect(def.exportCount).toBe(3)
    expect(def.implementedCount).toBe(2)
    expect(def.forwardedCount).toBe(1)
    expect(def.content).toBe([
      'LIBRARY dshlo',
      'EXPORTS',
      '  BCryptKeyDerivation = DshBCryptKeyDerivation',
      '  CreateFileW = kernel32.CreateFileW',
      '  GetSystemTimePreciseAsFileTime = DshGetSystemTimePreciseAsFileTime',
      '',
    ].join('\n'))

    expect(() => generateForwardDef({
      imports: [{ dll: 'kernel32.dll', name: '#7' }],
      library: 'dshlo',
      dlls: ['kernel32.dll'],
      implemented: {},
    })).toThrow(/ordinal/u)

    expect(() => generateForwardDef({
      imports: [
        { dll: 'kernel32.dll', name: 'Dup' },
        { dll: 'user32.dll', name: 'Dup' },
      ],
      library: 'dshlo',
      dlls: ['kernel32.dll', 'user32.dll'],
      implemented: {},
    })).toThrow(/multiple/u)

    expect(() => generateForwardDef({
      imports,
      library: 'dshlo',
      dlls: ['kernel32.dll'],
      implemented: { MissingFn: 'DshMissingFn' },
    })).toThrow(/not imported/u)
  })
})
