/**
 * Bundled release notes for the About dialog, sourced from this repository's
 * tagged releases (`changelog.json`, newest first).
 * @module @deepseek-ai/dsh-client-ui-settings-general/client/changelog
 */

import entries from './changelog.json'

/** One release's user-visible notes, localized per dictionary language. */
export interface ChangelogEntry {
  /** Release version string, matching the `v<semver>` repository tag (such as `v1.0.9`) without the `v` prefix. */
  version: string
  /** Release date in `YYYY-MM-DD` form. */
  date: string
  /** Note bullets keyed by dictionary language; the zh and en lists are index-aligned pairs. */
  notes: { zh: string[]; en: string[] }
}

/** All bundled releases, newest first. */
export const CHANGELOG: readonly ChangelogEntry[] = entries

/** How many of the newest releases one release-notes view renders. */
export const CHANGELOG_VIEW_LIMIT = 10
