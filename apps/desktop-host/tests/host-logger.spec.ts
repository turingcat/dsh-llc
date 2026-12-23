import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, onTestFinished } from 'vitest'
import { hostAppendLog, installHostLogExporter } from '../src/index.ts'

it('exports warn and error records to host.jsonl with redaction and ignores info/debug', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-host-logger-'))
  const logFile = join(dir, 'host.jsonl')
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  const dispose = installHostLogExporter(ctx, (kind, name, args, ts) => {
    hostAppendLog(kind, name, args, ts, logFile)
  })
  expect(dispose).toBeTypeOf('function')

  ctx.logger('heybuddyWeknora').warn('probe failed token=secret123')
  ctx.logger('heybuddyWechat').error(new Error('boom password=pw'))
  ctx.logger('heybuddyWeknora').info('ignored info')
  ctx.logger('heybuddyWeknora').debug('ignored debug')

  const firstLines = (await readFile(logFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as {
    level: string
    source: string
    message: string
    time: string
    pid: number
  })
  expect(firstLines).toHaveLength(2)
  expect(firstLines[0]).toMatchObject({
    level: 'warn',
    source: 'host-heybuddyWeknora',
    message: 'probe failed token=[REDACTED]',
  })
  expect(firstLines[1]).toMatchObject({
    level: 'error',
    source: 'host-heybuddyWechat',
  })
  expect(firstLines[1]!.message).toContain('password=[REDACTED]')
  expect(firstLines[1]!.message).not.toContain('password=pw')

  await dispose!()
  ctx.logger('heybuddyWeknora').warn('after dispose')
  const afterLines = (await readFile(logFile, 'utf8')).trim().split('\n')
  expect(afterLines).toHaveLength(2)
})

it('skips exporter installation when no log file or custom sink is provided', async () => {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  expect(installHostLogExporter(ctx)).toBeUndefined()
})
