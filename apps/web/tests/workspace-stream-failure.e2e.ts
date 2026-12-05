/**
 * A Workspace follow stream that the Host fails to serve: the hero composer
 * must surface the failure instead of a dead "choose a workspace" box, recover
 * automatically on a retryable code, and recover through the picker's manual
 * retry on a terminal code.
 */
import { chromium, type WebSocketRoute } from 'playwright'
import { describe, expect, it, onTestFailed, onTestFinished } from 'vitest'
import { launchWebScaffold, watchConsole } from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

interface StreamBreaker {
  /** Whether an incoming `workspace/follow` open is answered with an error frame instead of forwarding. */
  inject: boolean
  /** The number of `workspace/follow` open frames this test broke. */
  broken: number
  /** The total number of `workspace/follow` open frames observed, forwarded or broken. */
  opened: number
}

/** Answer `workspace/follow` opens with an error frame until `breakFollow.inject` flips; other frames pass through. */
function breakFollowStream(route: WebSocketRoute, breakFollow: StreamBreaker, code: string, failureMessage: string): void {
  const server = route.connectToServer()
  route.onMessage((message) => {
    if (typeof message === 'string') {
      const frame = JSON.parse(message) as { type?: string; streamId: string; endpoint?: string }
      if (frame.type === 'open' && frame.endpoint === 'workspace/follow') {
        breakFollow.opened++
        if (!breakFollow.inject) {
          server.send(message)
          return
        }
        breakFollow.broken++
        // Answer the page itself: the failure must reach the Client stream, so
        // it rides the client leg, not the forwarded Host leg.
        route.send(JSON.stringify({
          type: 'error', streamId: frame.streamId,
          error: { code, message: failureMessage, details: { endpoint: 'workspace/follow' } },
        }))
        return
      }
    }
    server.send(message)
  })
  server.onMessage((message) => { route.send(message) })
}

/** The hero composer's placeholder, the observable reason line of the inert box. */
async function heroPlaceholder(page: import('playwright').Page): Promise<string | null> {
  return page.locator('[data-composer-input]').first().getAttribute('data-placeholder')
}

describe('web e2e: Workspace stream failure recovery', () => {
  it('auto-recovers once the Host can serve the follow stream again', async () => {
    const scaffold = await launchWebScaffold({ firstUse: true })
    onTestFinished(() => scaffold.close())
    const browser = await chromium.launch()
    onTestFinished(() => browser.close())
    const page = await newEnglishPage(browser)
    const tripwire = watchConsole(page)
    onTestFailed(() => saveFailureShot(page, 'web-e2e-workspace-stream-failure-auto'))
    const breaker: StreamBreaker = { inject: true, broken: 0, opened: 0 }
    await page.routeWebSocket('**/api/remote.mux', (route) => {
      breakFollowStream(route, breaker, 'gateway/service-unavailable', 'active Service workspaceController is unavailable')
    })
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })

    // Every open fails while blocked: the composer must name the failure, not
    // mask it as a normal "choose a workspace" box or an endless "connecting".
    const input = page.locator('[data-composer-input]').first()
    await input.waitFor({ timeout: 20_000 })
    await expect.poll(() => heroPlaceholder(page), { timeout: 20_000 })
      .toBe('Workspace failed to load — click for details')
    expect(breaker.broken).toBeGreaterThanOrEqual(1)

    // Unblock the Host: the scheduled backoff reopens on its own — no click,
    // no reload — and the replacement baseline lands the editable composer.
    breaker.inject = false
    await page.locator('[data-composer-input][contenteditable="true"]').waitFor({ timeout: 30_000 })
    expect(tripwire.pageErrors).toEqual([])
  })

  it('surfaces a terminal failure and recovers through the picker retry', async () => {
    const scaffold = await launchWebScaffold({ firstUse: true })
    onTestFinished(() => scaffold.close())
    const browser = await chromium.launch()
    onTestFinished(() => browser.close())
    const page = await newEnglishPage(browser)
    const tripwire = watchConsole(page)
    onTestFailed(() => saveFailureShot(page, 'web-e2e-workspace-stream-failure-manual'))
    const breaker: StreamBreaker = { inject: true, broken: 0, opened: 0 }
    await page.routeWebSocket('**/api/remote.mux', (route) => {
      breakFollowStream(route, breaker, 'gateway/protocol', 'follow violated the protocol')
    })
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })

    const input = page.locator('[data-composer-input]').first()
    await input.waitFor({ timeout: 20_000 })
    await expect.poll(() => heroPlaceholder(page), { timeout: 20_000 })
      .toBe('Workspace failed to load — click for details')

    // The picker opens on it and shows the failure with a recovery action.
    await input.click()
    const alert = page.getByRole('alert').filter({ hasText: 'Workspace failed to load' })
    await alert.waitFor()
    await page.getByRole('button', { name: 'Retry', exact: true }).waitFor()

    // Let the Host answer and retry manually: the composer becomes editable.
    breaker.inject = false
    await page.getByRole('button', { name: 'Retry', exact: true }).click()
    await page.locator('[data-composer-input][contenteditable="true"]').waitFor({ timeout: 20_000 })
    expect(breaker.opened).toBeGreaterThanOrEqual(2)
    expect(tripwire.pageErrors).toEqual([])
  })
})
