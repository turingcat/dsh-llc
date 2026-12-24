/**
 * Generic release-notes parsing, sanitization, and SemVer range aggregation
 * for Desktop update dialogs. All parsing is fail-open so malformed or absent
 * metadata never blocks update checks, downloads, or installation.
 */

import { gt, lte, parse, rcompare } from 'semver'
import type {
  DesktopUpdateReleaseEntry,
  DesktopUpdateReleaseNotesFeed,
  ReleaseNotesHighlightsSource,
} from './ipc.ts'

export type {
  DesktopUpdateReleaseEntry,
  DesktopUpdateReleaseNotesFeed,
  ReleaseNotesHighlightsSource,
} from './ipc.ts'

/** Supported schema version for gateway release-notes feeds. */
export const RELEASE_NOTES_SCHEMA_VERSION = 1 as const

/** Hard caps enforced at feed parsing boundaries. */
export const MAX_VERSION_LENGTH = 64
export const MAX_FEED_RELEASES = 30
export const MAX_HIGHLIGHTS_PER_VERSION = 5
export const MAX_HIGHLIGHT_LENGTH = 200
export const MAX_CHANGES_PER_VERSION = 20
export const MAX_CHANGE_LENGTH = 240
export const MAX_SUMMARY_LENGTH = 300

/** Hard caps enforced when constructing dialog payloads. */
export const MAX_DIALOG_HIGHLIGHTS = 5
export const MAX_DIALOG_VERSIONS = 5
export const MAX_DIALOG_CHANGES_PER_VERSION = 8
export const MAX_DIALOG_TOTAL_CHARS = 3_500
export const MAX_READY_FALLBACK_CHANGES = 3

/** One top-pinned highlight rendered inside an update dialog. */
export interface DesktopUpdateHighlightItem {
  readonly text: string
  readonly version?: string
}

/** One version section rendered below the highlights block. */
export interface DesktopUpdateVersionNotes {
  readonly version: string
  readonly date: string
  readonly summary?: string
  readonly changes: readonly string[]
}

/** Main-owned structured release-notes payload rendered by the isolated dialog. */
export interface DesktopUpdateDialogNotes {
  readonly highlights: readonly DesktopUpdateHighlightItem[]
  readonly versions: readonly DesktopUpdateVersionNotes[]
  readonly omittedVersionCount: number
  readonly highlightsHeading: string
  readonly detailsHeading: string
  readonly omittedVersionsLabel: string
}

/** Optional localized headings supplied by the shell locale. */
export interface DesktopUpdateNotesLabels {
  readonly highlightsHeading: string
  readonly detailsHeading: string
  readonly formatOmittedVersions: (count: number) => string
}

const DEFAULT_NOTES_LABELS: DesktopUpdateNotesLabels = {
  highlightsHeading: 'Highlights',
  detailsHeading: 'What’s New',
  formatOmittedVersions: (count: number) => `${String(count)} earlier version(s) not shown`,
}

const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu
const ANY_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u
const WHITESPACE_RUN_RE = /[\r\n\t]+/gu
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/u
/**
 * Strict SemVer without build metadata (checked after stripping at most one leading `v`/`V`):
 * rejects leading zeros in numeric core or prerelease segments, `-`-prefixed prerelease identifiers
 * (e.g. `1.0.0--a`), `vv` prefixes, and `+build`.
 */
const SEMVER_NUM_SEG = '(0|[1-9]\\d*)'
const SEMVER_PRE_ID = '(?:0|[1-9]\\d*|\\d*[A-Za-z][0-9A-Za-z-]*)'
const STRICT_SEMVER_CORE_PRE_RE = new RegExp(
  `^${SEMVER_NUM_SEG}\\.${SEMVER_NUM_SEG}\\.${SEMVER_NUM_SEG}(?:-(${SEMVER_PRE_ID}(?:\\.${SEMVER_PRE_ID})*))?$`,
  'u',
)
const NUMERIC_IDENTIFIER_RE = /^(?:0|[1-9]\d*)$/u
const HIGHLIGHTS_SOURCES = new Set<ReleaseNotesHighlightsSource>(['copilot', 'curated', 'fallback'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function truncateCodePoints(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text
  const codePoints = Array.from(text)
  if (codePoints.length <= maxLength) return text
  return codePoints.slice(0, maxLength).join('').trimEnd()
}

function truncateWithEllipsis(text: string, maxLength: number): string {
  if (maxLength <= 1) return ''
  const codePoints = Array.from(text)
  if (codePoints.length <= maxLength) return text
  return `${codePoints.slice(0, maxLength - 1).join('').trimEnd()}…`
}

function sanitizeLine(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value
    .replace(CONTROL_CHARS_RE, '')
    .replace(WHITESPACE_RUN_RE, ' ')
    .trim()
  if (cleaned === '') return undefined
  const bounded = truncateCodePoints(cleaned, maxLength)
  return bounded === '' ? undefined : bounded
}

function isSafeNonNegativeIntegerSegment(segment: string): boolean {
  const num = Number(segment)
  return Number.isSafeInteger(num) && num >= 0 && String(num) === segment
}

export function normalizeStrictSemver(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  if (ANY_CONTROL_CHAR_RE.test(value)) return undefined
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.includes('+')) return undefined
  const stripped = trimmed.replace(/^[vV]/u, '')
  if (stripped === '' || stripped.length > MAX_VERSION_LENGTH) return undefined
  const match = STRICT_SEMVER_CORE_PRE_RE.exec(stripped)
  if (match === null) return undefined
  const [, major, minor, patch, prerelease] = match
  if (
    major === undefined
    || minor === undefined
    || patch === undefined
    || !isSafeNonNegativeIntegerSegment(major)
    || !isSafeNonNegativeIntegerSegment(minor)
    || !isSafeNonNegativeIntegerSegment(patch)
  ) {
    return undefined
  }
  if (prerelease !== undefined) {
    for (const part of prerelease.split('.')) {
      if (NUMERIC_IDENTIFIER_RE.test(part) && !isSafeNonNegativeIntegerSegment(part)) {
        return undefined
      }
    }
  }
  const parsed = parse(stripped, { loose: false })
  if (parsed === null || parsed.build.length > 0) return undefined
  return parsed.version
}

function parseIsoDate(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  const match = ISO_DATE_RE.exec(trimmed)
  if (match === null) return undefined
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const probe = new Date(Date.UTC(year, month - 1, day))
  if (
    probe.getUTCFullYear() !== year
    || probe.getUTCMonth() !== month - 1
    || probe.getUTCDate() !== day
  ) {
    return undefined
  }
  return trimmed
}

function parseStringList(value: unknown, maxItems: number, maxLength: number): readonly string[] {
  if (!Array.isArray(value)) return []
  const items: string[] = []
  for (const raw of value) {
    if (items.length >= maxItems) break
    const cleaned = sanitizeLine(raw, maxLength)
    if (cleaned !== undefined) items.push(cleaned)
  }
  return items
}

function normalizeDedupKey(text: string): string {
  return text.trim().replace(/\s+/gu, ' ').toLowerCase()
}

/**
 * Parse and sanitize a raw `release_notes` object from the gateway metadata payload.
 * Returns `undefined` on any missing, unsupported, or malformed input without throwing.
 * @param raw - Untrusted `data.release_notes` value from the gateway response.
 * @returns Validated, deduplicated, SemVer-descending feed, or `undefined`.
 */
export function parseGatewayReleaseNotesFeed(raw: unknown): DesktopUpdateReleaseNotesFeed | undefined {
  try {
    if (!isRecord(raw)) return undefined
    if (raw.schema_version !== RELEASE_NOTES_SCHEMA_VERSION) return undefined
    if (!Array.isArray(raw.releases)) return undefined

    const generatedAt = sanitizeLine(raw.generated_at, 64)
    const seen = new Set<string>()
    const entries: DesktopUpdateReleaseEntry[] = []

    for (const item of raw.releases) {
      if (!isRecord(item)) continue
      const version = normalizeStrictSemver(item.version)
      if (version === undefined || seen.has(version)) continue
      const date = parseIsoDate(item.date)
      if (date === undefined) continue

      const summary = sanitizeLine(item.summary, MAX_SUMMARY_LENGTH)
      const highlights = parseStringList(item.highlights, MAX_HIGHLIGHTS_PER_VERSION, MAX_HIGHLIGHT_LENGTH)
      const changes = parseStringList(item.changes, MAX_CHANGES_PER_VERSION, MAX_CHANGE_LENGTH)
      if (highlights.length === 0 && changes.length === 0 && summary === undefined) continue

      const rawSource = typeof item.highlights_source === 'string' ? item.highlights_source.trim() : undefined
      const highlightsSource = rawSource !== undefined && HIGHLIGHTS_SOURCES.has(rawSource as ReleaseNotesHighlightsSource)
        ? rawSource as ReleaseNotesHighlightsSource
        : undefined

      seen.add(version)
      entries.push({
        version,
        date,
        ...(summary === undefined ? {} : { summary }),
        highlights,
        ...(highlightsSource === undefined ? {} : { highlightsSource }),
        changes,
      })
    }

    if (entries.length === 0) return undefined
    entries.sort((left, right) => rcompare(left.version, right.version))

    return {
      schemaVersion: RELEASE_NOTES_SCHEMA_VERSION,
      ...(generatedAt === undefined ? {} : { generatedAt }),
      releases: entries.slice(0, MAX_FEED_RELEASES),
    }
  } catch {
    return undefined
  }
}

function selectVersionsInRange(
  feed: DesktopUpdateReleaseNotesFeed | undefined,
  currentVersion: string,
  targetVersion: string,
): readonly DesktopUpdateReleaseEntry[] {
  if (feed === undefined) return []
  const current = normalizeStrictSemver(currentVersion)
  const target = normalizeStrictSemver(targetVersion)
  if (current === undefined || target === undefined || !gt(target, current)) return []

  const seen = new Set<string>()
  const matched: DesktopUpdateReleaseEntry[] = []
  for (const entry of feed.releases) {
    const version = normalizeStrictSemver(entry.version)
    if (version === undefined || seen.has(version)) continue
    if (!gt(version, current) || !lte(version, target)) continue
    seen.add(version)
    matched.push(version === entry.version ? entry : { ...entry, version })
  }
  matched.sort((left, right) => rcompare(left.version, right.version))
  return matched
}

function collectAggregatedHighlights(
  matched: readonly DesktopUpdateReleaseEntry[],
  targetVersion: string,
): readonly DesktopUpdateHighlightItem[] {
  const highlights: DesktopUpdateHighlightItem[] = []
  const seen = new Set<string>()
  for (const entry of matched) {
    if (highlights.length >= MAX_DIALOG_HIGHLIGHTS) break
    const isTargetVersion = entry.version === targetVersion
    for (const raw of entry.highlights) {
      if (highlights.length >= MAX_DIALOG_HIGHLIGHTS) break
      const text = sanitizeLine(raw, MAX_HIGHLIGHT_LENGTH)
      if (text === undefined) continue
      const key = normalizeDedupKey(text)
      if (seen.has(key)) continue
      seen.add(key)
      highlights.push(isTargetVersion ? { text } : { text, version: entry.version })
    }
  }
  return highlights
}

/**
 * Aggregate release notes for the upgrade span `currentVersion < v <= targetVersion`
 * for the download confirmation dialog: top-pinned highlights followed by per-version
 * details ordered newest-first, bounded by item and total character budgets.
 * @param feed - Validated release-notes feed from the update candidate.
 * @param currentVersion - Currently installed SemVer version.
 * @param targetVersion - Target update SemVer version.
 * @param labels - Optional localized headings.
 * @returns Structured dialog notes, or `undefined` when no notes match the range.
 */
export function selectReleaseNotesForUpgrade(
  feed: DesktopUpdateReleaseNotesFeed | undefined,
  currentVersion: string,
  targetVersion: string,
  labels: DesktopUpdateNotesLabels = DEFAULT_NOTES_LABELS,
): DesktopUpdateDialogNotes | undefined {
  const normalizedTarget = normalizeStrictSemver(targetVersion)
  const matched = selectVersionsInRange(feed, currentVersion, targetVersion)
  if (normalizedTarget === undefined || matched.length === 0) return undefined

  const highlights = collectAggregatedHighlights(matched, normalizedTarget)
  let remainingBudget = MAX_DIALOG_TOTAL_CHARS
  for (const item of highlights) {
    remainingBudget -= Array.from(item.text).length + (item.version === undefined ? 0 : item.version.length + 1)
  }
  if (remainingBudget < 0) remainingBudget = 0

  const candidates = matched.slice(0, MAX_DIALOG_VERSIONS)
  let omittedVersionCount = matched.length - candidates.length
  const versions: DesktopUpdateVersionNotes[] = []

  for (let index = 0; index < candidates.length; index += 1) {
    const entry = candidates[index]
    if (entry === undefined) continue
    const headerCost = entry.version.length + entry.date.length
    if (remainingBudget <= headerCost + 8) {
      omittedVersionCount += candidates.length - index
      break
    }
    remainingBudget -= headerCost

    let summary: string | undefined
    if (entry.summary !== undefined) {
      const cleanedSummary = sanitizeLine(entry.summary, MAX_SUMMARY_LENGTH)
      if (cleanedSummary !== undefined) {
        const summaryLen = Array.from(cleanedSummary).length
        if (summaryLen <= remainingBudget) {
          summary = cleanedSummary
          remainingBudget -= summaryLen
        } else if (remainingBudget >= 24) {
          summary = truncateWithEllipsis(cleanedSummary, remainingBudget)
          remainingBudget = 0
        }
      }
    }

    const changes: string[] = []
    for (const rawChange of entry.changes) {
      if (changes.length >= MAX_DIALOG_CHANGES_PER_VERSION || remainingBudget <= 0) break
      const cleanedChange = sanitizeLine(rawChange, MAX_CHANGE_LENGTH)
      if (cleanedChange === undefined) continue
      const changeLen = Array.from(cleanedChange).length
      if (changeLen <= remainingBudget) {
        changes.push(cleanedChange)
        remainingBudget -= changeLen
      } else if (remainingBudget >= 24) {
        const truncated = truncateWithEllipsis(cleanedChange, remainingBudget)
        if (truncated !== '') changes.push(truncated)
        remainingBudget = 0
        break
      } else {
        remainingBudget = 0
        break
      }
    }

    if (summary === undefined && changes.length === 0) {
      if (entry.summary !== undefined || entry.changes.length > 0) {
        omittedVersionCount += 1
      }
      continue
    }

    versions.push({
      version: entry.version,
      date: entry.date,
      ...(summary === undefined ? {} : { summary }),
      changes,
    })
  }

  if (highlights.length === 0 && versions.length === 0) return undefined

  return {
    highlights,
    versions,
    omittedVersionCount,
    highlightsHeading: labels.highlightsHeading,
    detailsHeading: labels.detailsHeading,
    omittedVersionsLabel: omittedVersionCount > 0 ? labels.formatOmittedVersions(omittedVersionCount) : '',
  }
}

/**
 * Build a compact release-notes summary for the install-and-restart confirmation dialog:
 * retains up to 5 top-pinned highlights, or falls back to the latest version's top 3 changes
 * when no highlights are present.
 * @param feed - Validated release-notes feed from the update candidate.
 * @param currentVersion - Currently installed SemVer version.
 * @param targetVersion - Target update SemVer version.
 * @param labels - Optional localized headings.
 * @returns Compact dialog notes, or `undefined` when no notes match the range.
 */
export function selectCompactReleaseNotesForReady(
  feed: DesktopUpdateReleaseNotesFeed | undefined,
  currentVersion: string,
  targetVersion: string,
  labels: DesktopUpdateNotesLabels = DEFAULT_NOTES_LABELS,
): DesktopUpdateDialogNotes | undefined {
  const normalizedTarget = normalizeStrictSemver(targetVersion)
  const matched = selectVersionsInRange(feed, currentVersion, targetVersion)
  if (normalizedTarget === undefined || matched.length === 0) return undefined

  const highlights = collectAggregatedHighlights(matched, normalizedTarget)
  if (highlights.length > 0) {
    return {
      highlights,
      versions: [],
      omittedVersionCount: 0,
      highlightsHeading: labels.highlightsHeading,
      detailsHeading: labels.detailsHeading,
      omittedVersionsLabel: '',
    }
  }

  const [latest] = matched
  if (latest === undefined) return undefined
  const fallbackChanges = latest.changes
    .slice(0, MAX_READY_FALLBACK_CHANGES)
    .map(item => sanitizeLine(item, MAX_CHANGE_LENGTH))
    .filter((item): item is string => item !== undefined)
  const summary = sanitizeLine(latest.summary, MAX_SUMMARY_LENGTH)
  if (fallbackChanges.length === 0 && summary === undefined) return undefined

  return {
    highlights: [],
    versions: [{
      version: latest.version,
      date: latest.date,
      ...(summary === undefined ? {} : { summary }),
      changes: fallbackChanges,
    }],
    omittedVersionCount: 0,
    highlightsHeading: labels.highlightsHeading,
    detailsHeading: labels.detailsHeading,
    omittedVersionsLabel: '',
  }
}
