/** Compile and execute the native extraction supervisor without requiring a Windows desktop. */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

it.skipIf(process.platform === 'win32')('supervises extraction with and without the Windows 10 Job attribute', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-installer-extract-'))
  try {
    const executable = join(root, 'extract-test')
    execFileSync('c++', ['-std=c++17', fileURLToPath(new URL('./windows-installer-extract.cpp', import.meta.url)), '-o', executable], { stdio: 'pipe' })
    expect(() => execFileSync(executable, [], { stdio: 'pipe' })).not.toThrow()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
