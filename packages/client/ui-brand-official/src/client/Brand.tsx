/** HeyBuddy brand occupants: the capsule-assistant mark and the product name. */

import type { SidebarBrandMarkOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { BRAND_MARK_DATA_URL } from './assets/brand-mark.ts'

/**
 * Render the HeyBuddy capsule-assistant mark from the shipped application
 * artwork. The same bitmap fills the sidebar and conversation-hero slots, the
 * packaged application and installer icons, and the favicons, so every surface
 * shows one mark.
 * @param props - Host-supplied mark presentation.
 * @returns the brand mark at the requested square size.
 */
export function HeyBuddyMark({ size, className }: { size?: number; className?: string | undefined }) {
  const edge = size ?? 24
  return <img className={className} src={BRAND_MARK_DATA_URL} width={edge} height={edge} alt="" draggable={false} />
}

/**
 * Render the official mark with the presentation requested by its host surface.
 * @param props - Host-supplied mark presentation; `className` preserves the
 * host geometry beside the headline it was placed in.
 * @returns the HeyBuddy brand mark.
 */
export function OfficialBrandMark({ size, className }: SidebarBrandMarkOwnerProps & { className?: string | undefined }) {
  return <HeyBuddyMark size={size} className={className} />
}

/**
 * Render the official name artwork without its independently slotted mark.
 * @returns the HeyBuddy product name.
 */
export function OfficialBrandName() {
  return <span>HeyBuddy</span>
}
