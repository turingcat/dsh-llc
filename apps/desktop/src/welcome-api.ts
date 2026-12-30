/** Operations available to the isolated native welcome renderer. */

import type { AccountView } from '@deepseek-ai/dsh-deepseek-account/types'
import type { ProductEventMap } from '@deepseek-ai/dsh-client-product-analytics/types'
import type { DesktopLocale } from './locale.ts'

/** IPC applies `credential` to every raw field. The `code` limit applies to the input box and the trimmed IPC value. */
export const WELCOME_LOGIN_LIMITS = { credential: 512, code: 64 } as const

/** Private native welcome channels, installed only while its window exists. */
export const WELCOME_IPC = {
  signIn: 'dsh-welcome:sign-in',
  analytics: 'dsh-welcome:analytics',
  analyticsEnabled: 'dsh-welcome:analytics-enabled',
  state: 'dsh-welcome:state',
  takeNotice: 'dsh-welcome:take-notice',
} as const

/** One direct password submission outcome; the refusal message renders beside
 * the form. `provisioned` reports whether the model gateway was configured by
 * this sign-in — the welcome window closes either way and the Models page
 * surfaces an incomplete provisioning with its automatic retry. */
export type WelcomeSignInResult =
  | { readonly ok: true; readonly provisioned: boolean }
  | { readonly ok: false; readonly message: string; readonly requiresCode?: true }

/**
 * One-time notification retained by the main process until Welcome receives it:
 * the account session expired, or a startup recovery moved the credentials document aside.
 */
export type WelcomeNotice = 'session-expired' | 'credentials-reset'

type WelcomeEventName = 'auth_page_view' | 'auth_page_click' | 'api_key_save_click'

/** Host-owned operations used by the welcome window. */
export interface WelcomeOperations {
  /** @param eventName - allowed welcome event. @param attributes - approved fields without credentials. */
  analytics?<K extends WelcomeEventName>(eventName: K, attributes: ProductEventMap[K]): Promise<void>
  /** @returns the Host's current effective collection policy. */
  analyticsEnabled(): Promise<boolean>
  /** @returns the pending notification, clearing it before another renderer can receive it. */
  takeNotice(): Promise<WelcomeNotice | undefined>
  /**
   * Submit once through the configured account provider.
   * @param loginName - account login name.
   * @param password - account password, including any surrounding spaces.
   * @param code - optional two-factor code. Blank input uses the two-argument call.
   * @returns provisioning status on success, or a refusal or challenge for display.
   */
  signIn(loginName: string, password: string, code?: string): Promise<WelcomeSignInResult>
}

/** The renderer receives localized copy, the sign-in action, and safe account snapshots. */
export type WelcomeApi = DesktopLocale & WelcomeOperations & {
  /** @param listener - safe account snapshot recipient. @returns subscription disposer. */
  onAccountState(listener: (state: AccountView) => void): () => void
}

/** Authentication facts supplied at cold start or after a completed sign-out. */
export interface WelcomeAuthentication {
  readonly loggedIn: boolean
  /** False skips the native welcome gate when no password-login backend is bundled. */
  readonly authConfigured?: boolean
}

/**
 * Decide whether a startup or sign-out requires the welcome entry.
 * @param authentication - current account facts.
 * @returns true when authentication is configured and no account grant is stored.
 */
export function needsWelcome(authentication: WelcomeAuthentication): boolean {
  if (authentication.authConfigured === false) return false
  return !authentication.loggedIn
}
