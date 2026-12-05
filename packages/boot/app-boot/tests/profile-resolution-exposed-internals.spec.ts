/** Exposed Node internals must work without a recognized Electron addon build. */
import { expect, it, vi } from 'vitest'
import { installRuntimeInterception } from '../src/profile-resolution/resolver.ts'

vi.mock('node:module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:module')>()
  const addon = actual.createRequire(import.meta.url)('node-addon-require-builtin') as {
    requireBuiltin(moduleId: string): unknown
  }
  const createRequire = (url: string | URL): NodeJS.Require => new Proxy(actual.createRequire(url), {
    apply(require, receiver, args: [string]) {
      if (args[0] === 'node-addon-require-builtin') throw new Error('unrecognized Electron build')
      if (args[0].startsWith('internal/')) return addon.requireBuiltin(args[0])
      const result: unknown = Reflect.apply(require, receiver, args)
      return result
    },
  })
  return new Proxy(actual, {
    get(target, key): unknown {
      return key === 'createRequire' ? createRequire : Reflect.get(target, key)
    },
  })
})

it('installs and restores profile routing through the exposed builtin modules', () => {
  const execArgv = [...process.execArgv]
  process.execArgv.push('--expose-internals')
  let interception: ReturnType<typeof installRuntimeInterception> | undefined
  try {
    interception = installRuntimeInterception({
      profilesDir: '/profiles',
      profileDir: '/profiles/web',
      localPackageNames: [],
      linkedRoots: [],
      entries: [],
    })
    expect(interception.packageDir('not-installed', 'file:///outside/index.js')).toBeUndefined()
  } finally {
    interception?.dispose()
    process.execArgv.splice(0, process.execArgv.length, ...execArgv)
  }
})
