/** Client-owned relay of Desktop application-menu About requests. */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { DesktopAboutBridge } from '../types.ts'

/**
 * Publishes a monotonic About-dialog open-request counter. The General-section
 * row and the Desktop application menu both raise it; the settings shell root
 * observes growth and opens the one About dialog.
 */
export class DesktopAboutSource {
  /** Framework-observed request counter; SettingsRoot opens the dialog on growth. */
  readonly store = createSnapshotStore(0)
  private live = true
  private readonly unsubscribe: (() => void) | undefined

  /** @param bridge - Optional isolated Electron API, absent in ordinary browsers. */
  constructor(bridge: DesktopAboutBridge | undefined) {
    this.unsubscribe = bridge?.subscribe(() => { this.request() })
  }

  /** Record one open request from the About row or the Desktop application menu. */
  request(): void {
    if (!this.live) return
    this.store.set(this.store.getSnapshot() + 1)
  }

  /** Detach the carrier and ignore any later menu click. */
  dispose(): void { this.live = false; this.unsubscribe?.() }
}
