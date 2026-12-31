/** Built settings UI uses the shell file API; external edits wait for a new shell startup. */
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { expect, it } from 'vitest'
import { DesktopUpdateSettings } from '../../desktop/src/update-settings.ts'
import type { DesktopChannelState, DesktopChannelChangeResult } from '../../desktop/src/ipc.ts'
import { captureStableAria, compareOrRefreshGolden, launchWebScaffold, watchConsole, webSnapshotMode } from './scaffold.ts'
import { openSettings } from './support.ts'

it('persists a Desktop channel from Settings and keeps external edits startup-only', async () => {
  const scaffold = await launchWebScaffold({})
  try {
    const browser = await chromium.launch()
    try {
      const settings = new DesktopUpdateSettings(join(scaffold.harnessHome, 'shell'))
      let state: DesktopChannelState = { channel: 'stable', unlocked: false, changing: false }
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: 'en-US' })
      const tripwire = watchConsole(page)
      let detailOpens = 0
      await page.exposeFunction('openUpdateDetails', () => { detailOpens++ })
      await page.exposeFunction('readChannel', () => state)
      const saveChannel = async (channel: NonNullable<DesktopChannelState['channel']>, unlocked: boolean): Promise<DesktopChannelChangeResult> => {
        try {
          if (state.gateway) {
            if (channel !== 'test' && channel !== 'stable') throw new Error('Unsupported gateway channel')
            await settings.saveGateway(channel)
            state = { channel, gateway: true, unlocked: false, changing: false }
          } else {
            if (channel === 'test') throw new Error('Unsupported provider channel')
            await settings.save(channel, unlocked)
            state = { channel, unlocked, changing: state.changing }
          }
          return { kind: 'applied', state }
        } catch (_error) { return { kind: 'failed', state, reason: 'format' } }
      }
      await page.exposeFunction('setChannel', (channel: NonNullable<DesktopChannelState['channel']>) => saveChannel(channel, state.unlocked))
      await page.exposeFunction('unlockNightly', () => saveChannel('nightly', true))
      await page.addInitScript(() => {
        const bridge = globalThis as typeof globalThis & {
          readChannel(): Promise<DesktopChannelState>
          openUpdateDetails(): Promise<void>
          setChannel(channel: NonNullable<DesktopChannelState['channel']>): Promise<DesktopChannelChangeResult>
          unlockNightly(): Promise<DesktopChannelChangeResult>
        }
        Object.assign(globalThis, { dshDesktop: { protocolVersion: 1, updates: {
          status: async () => ({ phase: 'idle' }), open: () => bridge.openUpdateDetails(), subscribe: () => () => {},
          channels: { get: () => bridge.readChannel(), set: (channel: NonNullable<DesktopChannelState['channel']>) => bridge.setChannel(channel),
            unlockNightly: () => bridge.unlockNightly(),
            subscribe: () => () => {} },
        } } })
      })
      state = { channel: 'test', gateway: true, unlocked: false, changing: false, olderVersion: '1.2.0-rc.9' }
      await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      const row = page.getByRole('group', { name: 'Update channel', exact: true })
      // The row names a selection before the shell answers; its selector is enabled again only after the save returned.
      const saved = (label: string): Promise<void> =>
        row.getByRole('button', { name: 'Update channel', exact: true, disabled: false }).filter({ hasText: label }).waitFor()
      const versionRow = page.getByText(/^Current version:/u)
      await openSettings(page, 'en')
      await saved('Test')
      await row.getByRole('status').filter({ hasText: '1.2.0-rc.9' }).waitFor()
      await compareOrRefreshGolden(fileURLToPath(new URL('./expected/desktop-channel/gateway.expected.md', import.meta.url)),
        await captureStableAria(page, '[role="group"][aria-label="Update channel"]', scaffold.workspaceCwd), webSnapshotMode())
      await row.getByRole('button', { name: 'Update channel' }).click()
      expect(await page.getByRole('menuitem').allTextContents()).toEqual(['Stable', 'Test'])
      await page.getByRole('menuitem', { name: 'Stable', exact: true }).click()
      await saved('Stable')
      expect(await settings.loadGateway('1.3.0-rc.8', 'test')).toMatchObject({ channel: 'stable' })
      state = { channel: 'stable', unlocked: false, changing: false }
      await page.reload({ waitUntil: 'load' })
      await openSettings(page, 'en')
      await versionRow.waitFor()
      await row.getByText('Stable', { exact: true }).waitFor()
      await row.getByRole('button', { name: 'Update channel', exact: true }).click()
      expect(await page.getByRole('menuitem').allTextContents()).toEqual(['Stable', 'Development'])
      await page.getByRole('menuitem', { name: 'Development', exact: true }).click()
      await saved('Development')
      expect(JSON.parse(await readFile(settings.path, 'utf8'))).toMatchObject({
        version: '1',
        updates: { channel: 'develop', channelUnlocked: false },
      })
      for (let i = 0; i < 4; i++) await versionRow.click()
      expect(await page.getByRole('dialog', { name: 'Switch to nightly updates?', exact: true }).count()).toBe(0)
      await versionRow.click()
      const unlockDialog = page.getByRole('dialog', { name: 'Switch to nightly updates?', exact: true })
      await unlockDialog.waitFor()
      await unlockDialog.getByRole('button', { name: 'Switch to nightly', exact: true }).click()
      await saved('Nightly')
      expect(JSON.parse(await readFile(settings.path, 'utf8'))).toMatchObject({
        version: '1',
        updates: { channel: 'nightly', channelUnlocked: true },
      })
      await row.getByRole('button', { name: 'Update channel', exact: true }).click()
      expect(await page.getByRole('menuitem').allTextContents()).toEqual(['Stable', 'Development', 'Nightly'])
      await page.getByRole('menuitem', { name: 'Stable', exact: true }).click()
      await saved('Stable')
      await page.getByText('Update channel changed', { exact: true }).waitFor()
      expect(JSON.parse(await readFile(settings.path, 'utf8'))).toMatchObject({
        version: '1',
        updates: { channel: 'stable', channelUnlocked: true },
      })
      await compareOrRefreshGolden(fileURLToPath(new URL('./expected/desktop-channel/stable.expected.md', import.meta.url)),
        await captureStableAria(page, '[role="group"][aria-label="Update channel"]', scaffold.workspaceCwd), webSnapshotMode())
      await writeFile(settings.path, JSON.stringify({ version: '1', updates: { channel: 'nightly', channelUnlocked: true } }))
      expect(await row.getByText('Stable', { exact: true }).count()).toBe(1)
      expect(await settings.load()).toEqual({ kind: 'ready', channel: 'nightly', unlocked: true, configVersion: '1' })
      await writeFile(settings.path, '{broken')
      await row.getByRole('button', { name: 'Update channel', exact: true }).click()
      await page.getByRole('menuitem', { name: 'Development', exact: true }).click()
      await page.getByText('Could not save: invalid settings file', { exact: true }).waitFor()
      await row.getByText('Stable', { exact: true }).waitFor()
      expect(await row.getByText('Stable', { exact: true }).count()).toBe(1)
      expect(await readFile(settings.path, 'utf8')).toBe('{broken')
      await compareOrRefreshGolden(fileURLToPath(new URL('./expected/desktop-channel/save-error.expected.md', import.meta.url)),
        await captureStableAria(page, '[role="group"][aria-label="Update channel"]', scaffold.workspaceCwd) + '\n'
          + await captureStableAria(page, '[role="alert"]', scaffold.workspaceCwd), webSnapshotMode())
      state = { ...state, error: 'format' }
      await page.reload({ waitUntil: 'load' })
      await page.getByRole('alert').filter({ hasText: 'Settings file error; updates are paused' }).waitFor()
      await page.getByRole('button', { name: 'View details', exact: true }).click()
      await expect.poll(() => detailOpens).toBe(1)
      expect(await readFile(settings.path, 'utf8')).toBe('{broken')
      expect(tripwire.pageErrors).toEqual([])
      expect(tripwire.warnings).toEqual([])
    } finally { await browser.close() }
  } finally { await scaffold.close() }
})
