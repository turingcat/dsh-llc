/** Windows 7 Job membership, breakaway retry, and architecture struct sizes over injected Win32 calls. */
import koffi from 'koffi'
import { describe, expect, it, vi } from 'vitest'
import {
  CREATE_SUSPENDED,
  CREATE_UNICODE_ENVIRONMENT,
  JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
  JOBOBJECT_EXTENDED_LIMIT_FLAGS_OFFSET,
  win32StructSizes,
} from '../src/abi.ts'
import { processInformationType } from '../src/ffi.ts'
import type { CurrentTokenProcessBindings, NativePtr } from '../src/index.ts'

vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(),
  release: () => '6.1.7601',
}))

// Each spec file runs in its own worker; restore the host platform before running tests.
const { spawnCurrentTokenJobProcess, spawnInheritedJobProcess, supportsNestedJobs } = await (async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' })
  try {
    return await import('../src/process.ts')
  } finally {
    Object.defineProperty(process, 'platform', descriptor)
  }
})()

const BREAKAWAY_FROM_JOB = 0x01000000
const BREAKAWAY_OK = 0x00000800

function api(results: number[], lastError = 5, assignment = 1): {
  bindings: CurrentTokenProcessBindings
  creationFlags: number[]
  jobLimits: number[]
  events: string[]
} {
  const creationFlags: number[] = []
  const jobLimits: number[] = []
  const events: string[] = []
  let error = 0
  const create = (flags: number, info: NativePtr): number => {
    creationFlags.push(flags)
    if ((results.shift() ?? 1) === 0) {
      error = lastError
      return 0
    }
    events.push('create')
    koffi.encode(info, processInformationType(), { hProcess: 60n, hThread: 61n, dwProcessId: 1234, dwThreadId: 5678 })
    return 1
  }
  const bindings: CurrentTokenProcessBindings = {
    createJobObjectW: () => 50n as NativePtr,
    setInformationJobObject: (_job: NativePtr, _cls: number, information: Buffer) => {
      jobLimits.push(information.readUInt32LE(JOBOBJECT_EXTENDED_LIMIT_FLAGS_OFFSET))
      return 1
    },
    getStdHandle: (selector: number) => BigInt(100 - selector) as NativePtr,
    uvGetOsfhandle: (fileDescriptor: number) => BigInt(100 + fileDescriptor) as NativePtr,
    setHandleInformation: () => 1,
    createProcessW: (...args: Parameters<CurrentTokenProcessBindings['createProcessW']>) => create(args[5], args[9]),
    createProcessAsUserW: (...args: Parameters<CurrentTokenProcessBindings['createProcessAsUserW']>) => create(args[6], args[10]),
    assignProcessToJobObject: () => {
      events.push('assign')
      error = 5
      return assignment
    },
    resumeThread: () => {
      events.push('resume')
      return 0
    },
    terminateProcess: () => {
      events.push('terminate')
      return 1
    },
    closeHandle: (handle: NativePtr) => {
      events.push(`close:${handle}`)
      return 1
    },
    getLastError: () => error,
    formatMessageW: () => 0,
    getFileType: () => 3,
    createPipe: () => {
      throw new Error('Job launch must inherit its carrier handles')
    },
    readFile: () => {
      throw new Error('Job launch must not drain output')
    },
    peekNamedPipe: () => {
      throw new Error('Job launch must not inspect output')
    },
    waitForSingleObject: () => {
      throw new Error('Job launch must not wait for exit')
    },
    getExitCodeProcess: () => {
      throw new Error('Job launch must not read exit status')
    },
    queryInformationJobObject: () => {
      throw new Error('Job launch must not poll for exit')
    },
    terminateJobObject: () => {
      events.push('terminate-job')
      return 1
    },
  }
  return { bindings, creationFlags, jobLimits, events }
}

const currentToken = {
  command: 'probe.exe',
  applicationName: 'C:\\resolved\\probe.exe',
  args: [],
  cwd: 'C:\\work',
  env: {},
  stdio: { stdin: 4, stdout: 5, stderr: 6 },
}
const restricted = { command: 'probe.exe', args: [], cwd: 'C:\\work', token: 70n as NativePtr }
const ordinaryFlags = CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT

describe('Job nesting on Windows 7', () => {
  it('selects pointer-width Win32 struct sizes for ia32 and 64-bit targets', () => {
    expect(win32StructSizes('ia32')).toEqual({
      jobObjectExtendedLimitSize: 112,
      startupInfoWSize: 68,
      processInformationSize: 16,
    })
    expect(win32StructSizes('x64')).toEqual({
      jobObjectExtendedLimitSize: 144,
      startupInfoWSize: 104,
      processInformationSize: 24,
    })
    expect(supportsNestedJobs('win32', '6.1.7601')).toBe(false)
    expect(supportsNestedJobs('win32', '6.2.9200')).toBe(true)
    expect(supportsNestedJobs('win32', '10.0.19045')).toBe(true)
    expect(supportsNestedJobs('win32', '')).toBe(false)
    expect(supportsNestedJobs('darwin', '6.1.7601')).toBe(true)
    expect(supportsNestedJobs()).toBe(process.platform !== 'win32')
  })

  it('leaves the creator Job and permits ordinary descendants to join their own Jobs', () => {
    const { bindings, creationFlags, jobLimits, events } = api([1])
    expect(spawnCurrentTokenJobProcess(bindings, currentToken)).toEqual({ pid: 1234, process: 60n, job: 50n })
    expect(creationFlags).toEqual([ordinaryFlags | BREAKAWAY_FROM_JOB])
    expect(jobLimits).toEqual([JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | BREAKAWAY_OK])
    expect(events.indexOf('assign')).toBeLessThan(events.indexOf('resume'))
  })

  it('retries an access-denied breakaway without changing ordinary stdio or environment', () => {
    const { bindings, creationFlags } = api([0, 1])
    expect(spawnCurrentTokenJobProcess(bindings, currentToken)).toEqual({ pid: 1234, process: 60n, job: 50n })
    expect(creationFlags).toEqual([ordinaryFlags | BREAKAWAY_FROM_JOB, ordinaryFlags])
  })

  it('retains the restricted token and disallows descendant breakaway in sandbox Jobs', () => {
    for (const results of [[1], [0, 1]]) {
      const { bindings, creationFlags, jobLimits, events } = api([...results])
      expect(spawnInheritedJobProcess(bindings, restricted)).toEqual({ pid: 1234, process: 60n, job: 50n })
      expect(creationFlags).toEqual(results.length === 1
        ? [CREATE_SUSPENDED | BREAKAWAY_FROM_JOB]
        : [CREATE_SUSPENDED | BREAKAWAY_FROM_JOB, CREATE_SUSPENDED])
      expect(jobLimits).toEqual([JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE])
      expect(events.indexOf('assign')).toBeLessThan(events.indexOf('resume'))
    }
  })

  it('reports non-access creation failures without retrying', () => {
    const { bindings, creationFlags } = api([0, 1], 2)
    expect(() => spawnCurrentTokenJobProcess(bindings, currentToken)).toThrow('CreateProcessW')
    expect(creationFlags).toEqual([ordinaryFlags | BREAKAWAY_FROM_JOB])
  })

  it.each(['ordinary', 'restricted'] as const)('terminates a suspended %s child when its Job cannot be assigned', (kind) => {
    const { bindings, events } = api([0, 1], 5, 0)
    expect(() => kind === 'ordinary'
      ? spawnCurrentTokenJobProcess(bindings, currentToken)
      : spawnInheritedJobProcess(bindings, restricted)).toThrow('AssignProcessToJobObject')
    expect(events).toContain('terminate')
    expect(events).toContain('close:50')
    expect(events).not.toContain('resume')
  })
})
