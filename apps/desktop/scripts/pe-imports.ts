/**
 * Parse and rewrite Portable Executable (PE32 and PE32+) static import tables.
 *
 * Replaces the Windows-only `dumpbin` + PowerShell import-patching workflow with
 * deterministic, host-neutral PE inspection and `.def` generation for Win7 shims.
 */

/** One symbol imported statically from an external DLL in a PE file. */
export interface PeStaticImport {
  readonly dll: string
  readonly name: string
}

/** Input parameters for generating a shim module-definition (`.def`) file. */
export interface ForwardDefOptions {
  readonly imports: readonly PeStaticImport[]
  readonly library: string
  readonly dlls: readonly string[]
  readonly implemented: Readonly<Record<string, string>>
  readonly optionalImplemented?: Readonly<Record<string, string>>
}

/** Generated `.def` source and export accounting. */
export interface GeneratedForwardDef {
  readonly content: string
  readonly exportCount: number
  readonly implementedCount: number
  readonly forwardedCount: number
}

/** Result of in-place PE import DLL renaming. */
export interface RenamePeImportsResult {
  readonly bytes: Buffer
  readonly renamed: readonly string[]
}

interface PeSection {
  readonly virtualAddress: number
  readonly span: number
  readonly pointerToRawData: number
}

interface ParsedPeHeader {
  readonly isPe64: boolean
  readonly numberOfRvaAndSizes: number
  readonly dataDirectoriesOffset: number
  readonly optionalEnd: number
  readonly sections: readonly PeSection[]
  u16(offset: number): number
  u32(offset: number): number
  rvaToOffset(rva: number): number
  readAsciiZ(offset: number, context: string): { readonly text: string; readonly end: number }
}

function parsePeHeader(bytes: Uint8Array): ParsedPeHeader {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const u16 = (offset: number): number => {
    if (offset < 0 || offset + 2 > bytes.byteLength) {
      throw new Error(`pe-imports: truncated 16-bit read at offset 0x${offset.toString(16)}`)
    }
    return view.getUint16(offset, true)
  }
  const u32 = (offset: number): number => {
    if (offset < 0 || offset + 4 > bytes.byteLength) {
      throw new Error(`pe-imports: truncated 32-bit read at offset 0x${offset.toString(16)}`)
    }
    return view.getUint32(offset, true)
  }

  if (bytes.byteLength < 0x40 || u16(0) !== 0x5a4d) {
    throw new Error('pe-imports: missing MZ header; input is not a PE file')
  }
  const pe = u32(0x3c)
  if (u32(pe) !== 0x00004550) {
    throw new Error('pe-imports: missing PE signature')
  }
  const sectionCount = u16(pe + 6)
  const optionalSize = u16(pe + 20)
  const optional = pe + 24
  const optionalEnd = optional + optionalSize
  if (optionalEnd > bytes.byteLength) {
    throw new Error('pe-imports: optional header exceeds file size')
  }

  const magic = u16(optional)
  if (magic !== 0x10b && magic !== 0x20b) {
    throw new Error(`pe-imports: unsupported PE optional header magic 0x${magic.toString(16)}`)
  }
  const isPe64 = magic === 0x20b
  const rvaCountOffset = optional + (isPe64 ? 108 : 92)
  const dataDirectoriesOffset = optional + (isPe64 ? 112 : 96)
  if (rvaCountOffset + 4 > optionalEnd) {
    throw new Error('pe-imports: optional header too small for data directory table')
  }
  const numberOfRvaAndSizes = u32(rvaCountOffset)

  const sections: PeSection[] = []
  for (let index = 0; index < sectionCount; index++) {
    const entry = optionalEnd + index * 40
    const virtualSize = u32(entry + 8)
    const virtualAddress = u32(entry + 12)
    const rawSize = u32(entry + 16)
    const pointerToRawData = u32(entry + 20)
    sections.push({ virtualAddress, span: Math.max(virtualSize, rawSize), pointerToRawData })
  }

  const rvaToOffset = (rva: number): number => {
    for (const section of sections) {
      if (rva >= section.virtualAddress && rva < section.virtualAddress + section.span) {
        const offset = rva - section.virtualAddress + section.pointerToRawData
        if (offset >= bytes.byteLength) {
          throw new Error(`pe-imports: RVA 0x${rva.toString(16)} maps past end of file`)
        }
        return offset
      }
    }
    throw new Error(`pe-imports: RVA 0x${rva.toString(16)} is outside every section`)
  }

  const readAsciiZ = (offset: number, context: string): { readonly text: string; readonly end: number } => {
    let end = offset
    while (end < bytes.byteLength && bytes[end] !== 0) end++
    if (end >= bytes.byteLength) {
      throw new Error(`pe-imports: unterminated ASCII string (${context}) at offset 0x${offset.toString(16)}`)
    }
    const text = Buffer.from(bytes.buffer, bytes.byteOffset + offset, end - offset).toString('ascii')
    return { text, end }
  }

  return { isPe64, numberOfRvaAndSizes, dataDirectoriesOffset, optionalEnd, sections, u16, u32, rvaToOffset, readAsciiZ }
}

function importDirectoryRva(header: ParsedPeHeader): number {
  const entry = header.dataDirectoriesOffset + 8
  if (header.numberOfRvaAndSizes < 2 || entry + 8 > header.optionalEnd) {
    return 0
  }
  return header.u32(entry)
}

/**
 * List static DLL symbol imports from a PE32 or PE32+ image.
 * @param bytes - Complete PE executable or DLL image bytes.
 * @returns Ordered static imports with lowercase DLL names and symbol names or `#<ordinal>`.
 */
export function readPeStaticImports(bytes: Uint8Array): PeStaticImport[] {
  const header = parsePeHeader(bytes)
  const importRva = importDirectoryRva(header)
  if (importRva === 0) return []

  const results: PeStaticImport[] = []
  let descriptor = header.rvaToOffset(importRva)
  while (header.u32(descriptor + 12) !== 0) {
    const originalFirstThunk = header.u32(descriptor)
    const nameRva = header.u32(descriptor + 12)
    const firstThunk = header.u32(descriptor + 16)
    const dll = header.readAsciiZ(header.rvaToOffset(nameRva), 'import DLL name').text.toLowerCase()
    const thunkRva = originalFirstThunk !== 0 ? originalFirstThunk : firstThunk
    if (thunkRva !== 0) {
      let thunkOffset = header.rvaToOffset(thunkRva)
      if (header.isPe64) {
        while (true) {
          const lo = header.u32(thunkOffset)
          const hi = header.u32(thunkOffset + 4)
          if (lo === 0 && hi === 0) break
          if ((hi & 0x80000000) !== 0) {
            results.push({ dll, name: `#${String(lo & 0xffff)}` })
          } else {
            if (hi !== 0) throw new Error(`pe-imports: invalid 64-bit hint/name thunk RVA in ${dll}`)
            const nameOffset = header.rvaToOffset(lo) + 2
            results.push({ dll, name: header.readAsciiZ(nameOffset, `import symbol from ${dll}`).text })
          }
          thunkOffset += 8
        }
      } else {
        while (true) {
          const value = header.u32(thunkOffset)
          if (value === 0) break
          if ((value & 0x80000000) !== 0) {
            results.push({ dll, name: `#${String(value & 0xffff)}` })
          } else {
            const nameOffset = header.rvaToOffset(value & 0x7fffffff) + 2
            results.push({ dll, name: header.readAsciiZ(nameOffset, `import symbol from ${dll}`).text })
          }
          thunkOffset += 4
        }
      }
    }
    descriptor += 20
  }
  return results
}

/**
 * Rename imported DLL strings in a copied PE image and clear any Bound Import Directory.
 * @param bytes - Source PE executable or DLL bytes.
 * @param renames - Case-insensitive map from original DLL name to replacement DLL name.
 * @returns Updated PE bytes and log of applied renames.
 */
export function renamePeImportDlls(bytes: Uint8Array, renames: Readonly<Record<string, string>>): RenamePeImportsResult {
  const copy = Buffer.from(bytes)
  const header = parsePeHeader(copy)
  const importRva = importDirectoryRva(header)
  if (importRva === 0) {
    throw new Error('pe-imports: PE image has no import directory')
  }

  const wanted = new Map<string, { readonly key: string; readonly replacement: string; matched: boolean }>()
  for (const [key, replacement] of Object.entries(renames)) {
    wanted.set(key.toLowerCase(), { key, replacement, matched: false })
  }

  const renamed: string[] = []
  let descriptor = header.rvaToOffset(importRva)
  while (header.u32(descriptor + 12) !== 0) {
    const nameOffset = header.rvaToOffset(header.u32(descriptor + 12))
    const { text: currentName, end } = header.readAsciiZ(nameOffset, 'import descriptor DLL name')
    const entry = wanted.get(currentName.toLowerCase())
    if (entry !== undefined) {
      const replacementBytes = Buffer.from(entry.replacement, 'ascii')
      if (replacementBytes.length > end - nameOffset) {
        throw new Error(`pe-imports: replacement ${entry.replacement} is longer than ${currentName}`)
      }
      copy.fill(0, nameOffset, end)
      replacementBytes.copy(copy, nameOffset)
      entry.matched = true
      renamed.push(`${currentName} -> ${entry.replacement}`)
    }
    descriptor += 20
  }

  const missing = [...wanted.values()].filter(entry => !entry.matched).map(entry => entry.key)
  if (missing.length > 0) {
    throw new Error(`pe-imports: DLL(s) not imported by PE image: ${missing.join(', ')}`)
  }

  const boundEntry = header.dataDirectoriesOffset + 11 * 8
  if (header.numberOfRvaAndSizes > 11 && boundEntry + 8 <= header.optionalEnd && header.u32(boundEntry) !== 0) {
    copy.fill(0, boundEntry, boundEntry + 8)
    renamed.push('bound import directory cleared')
  }
  return { bytes: copy, renamed }
}

/**
 * Generate a `.def` forwarding table for a shim DLL wrapping one or more system DLLs.
 * @param options - Imported symbols, target library name, intercepted DLLs, and implemented symbols.
 * @returns Generated `.def` text and export counts.
 */
export function generateForwardDef(options: ForwardDefOptions): GeneratedForwardDef {
  const wantedDlls = new Set(options.dlls.map(dll => dll.toLowerCase()))
  const uniqueRows = new Map<string, PeStaticImport>()
  for (const row of options.imports) {
    const dll = row.dll.toLowerCase()
    if (!wantedDlls.has(dll)) continue
    if (row.name.startsWith('#')) {
      throw new Error(`pe-imports: ordinal import ${dll}!${row.name} cannot be forwarded by name`)
    }
    uniqueRows.set(`${dll}\0${row.name}`, { dll, name: row.name })
  }

  const rows = [...uniqueRows.values()]
  const dllsBySymbol = new Map<string, Set<string>>()
  for (const row of rows) {
    let set = dllsBySymbol.get(row.name)
    if (set === undefined) {
      set = new Set<string>()
      dllsBySymbol.set(row.name, set)
    }
    set.add(row.dll)
  }
  const ambiguous = [...dllsBySymbol.entries()].filter(([, set]) => set.size > 1).map(([name]) => name)
  if (ambiguous.length > 0) {
    throw new Error(`pe-imports: symbol imported from multiple listed DLLs: ${ambiguous.join(', ')}`)
  }

  const missingImplemented = Object.keys(options.implemented).filter(name => !dllsBySymbol.has(name))
  if (missingImplemented.length > 0) {
    throw new Error(`pe-imports: implemented symbol not imported: ${missingImplemented.join(', ')}`)
  }

  const implemented = new Map<string, string>([
    ...Object.entries(options.optionalImplemented ?? {}),
    ...Object.entries(options.implemented),
  ])

  rows.sort((left, right) => {
    if (left.dll !== right.dll) return left.dll < right.dll ? -1 : 1
    if (left.name !== right.name) return left.name < right.name ? -1 : 1
    return 0
  })

  const lines = [`LIBRARY ${options.library}`, 'EXPORTS']
  let implementedCount = 0
  for (const row of rows) {
    const customTarget = implemented.get(row.name)
    if (customTarget !== undefined) implementedCount++
    const forwardModule = row.dll.replace(/\.[^.]+$/u, '')
    lines.push(`  ${row.name} = ${customTarget ?? `${forwardModule}.${row.name}`}`)
  }

  return {
    content: `${lines.join('\n')}\n`,
    exportCount: rows.length,
    implementedCount,
    forwardedCount: rows.length - implementedCount,
  }
}
