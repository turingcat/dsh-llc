import { describe, expect, it } from 'vitest'
import {
  MAX_CHANGE_LENGTH,
  MAX_CHANGES_PER_VERSION,
  MAX_DIALOG_CHANGES_PER_VERSION,
  MAX_DIALOG_HIGHLIGHTS,
  MAX_DIALOG_TOTAL_CHARS,
  MAX_DIALOG_VERSIONS,
  MAX_HIGHLIGHT_LENGTH,
  MAX_HIGHLIGHTS_PER_VERSION,
  MAX_SUMMARY_LENGTH,
  parseGatewayReleaseNotesFeed,
  selectCompactReleaseNotesForReady,
  selectReleaseNotesForUpgrade,
  type DesktopUpdateReleaseNotesFeed,
} from '../src/update-release-notes.ts'

function sampleFeed(): DesktopUpdateReleaseNotesFeed {
  return {
    schemaVersion: 1,
    generatedAt: '2026-12-24T08:00:00Z',
    releases: [
      {
        version: '1.2.2-rc.5',
        date: '2026-12-24',
        summary: 'Improved file preview performance and quick action confirmation.',
        highlights: [
          'Faster document preview and scan isolation',
          'Added confirmation dialog for quick actions',
        ],
        highlightsSource: 'copilot',
        changes: [
          'Optimize document preview routing for scanned attachments',
          'Add confirmation step and rollback selector for quick actions',
        ],
      },
      {
        version: '1.2.2-rc.4',
        date: '2026-12-23',
        summary: 'Added quick actions and fixed reconnect cache.',
        highlights: [
          'Added confirmation dialog for quick actions',
          'Fixed negative cache recovery after reconnect',
        ],
        highlightsSource: 'copilot',
        changes: [
          'Support quick action toolbar in detail view',
          'Clear stale availability cache on network recovery',
        ],
      },
      {
        version: '1.2.2-rc.3',
        date: '2026-12-21',
        highlights: [
          'Resolved startup retry loop',
          'Added timeout diagnostics',
          'Improved startup responsiveness',
        ],
        highlightsSource: 'curated',
        changes: [
          'Break provisioning retry loop during startup',
          'Add discovery timeout diagnostics',
        ],
      },
      {
        version: '1.2.2-rc.2',
        date: '2026-12-18',
        highlights: ['Earlier prerelease highlight'],
        highlightsSource: 'fallback',
        changes: ['Earlier prerelease change'],
      },
    ],
  }
}

describe('parseGatewayReleaseNotesFeed', () => {
  it('validates schema_version, normalizes versions, sorts descending, deduplicates, and sanitizes text', () => {
    const parsed = parseGatewayReleaseNotesFeed({
      schema_version: 1,
      generated_at: '2026-12-24T08:00:00Z\u0000',
      releases: [
        {
          version: 'v1.2.0',
          date: '2026-12-20',
          summary: '  Summary\twith\nnewlines\u0007  ',
          highlights: ['  First\r\nhighlight  ', '   ', 42],
          highlights_source: 'copilot',
          changes: ['Change A\u001b', '<img src=x onerror=alert(1)>'],
        },
        {
          version: '1.2.1',
          date: '2026-12-24',
          highlights: ['Newest highlight'],
          highlights_source: 'curated',
          changes: ['Change B'],
        },
        {
          // Duplicate normalized version must be ignored (first valid entry wins).
          version: '1.2.0',
          date: '2026-12-19',
          highlights: ['Duplicate highlight'],
          changes: ['Duplicate change'],
        },
        {
          // Invalid calendar date must be skipped.
          version: '1.2.2',
          date: '2026-02-30',
          highlights: ['Bad date'],
          changes: ['Bad date'],
        },
        {
          // Invalid SemVer must be skipped.
          version: 'not-semver',
          date: '2026-12-24',
          highlights: ['Bad version'],
          changes: ['Bad version'],
        },
        {
          // Unknown highlights_source is dropped while entry remains valid.
          version: '1.1.9',
          date: '2026-12-15',
          highlights: ['Older highlight'],
          highlights_source: 'unknown-source',
          changes: [],
        },
      ],
    })

    expect(parsed).toEqual({
      schemaVersion: 1,
      generatedAt: '2026-12-24T08:00:00Z',
      releases: [
        {
          version: '1.2.1',
          date: '2026-12-24',
          highlights: ['Newest highlight'],
          highlightsSource: 'curated',
          changes: ['Change B'],
        },
        {
          version: '1.2.0',
          date: '2026-12-20',
          summary: 'Summary with newlines',
          highlights: ['First highlight'],
          highlightsSource: 'copilot',
          changes: ['Change A', '<img src=x onerror=alert(1)>'],
        },
        {
          version: '1.1.9',
          date: '2026-12-15',
          highlights: ['Older highlight'],
          changes: [],
        },
      ],
    })
  })

  it('enforces item count and string length caps', () => {
    const parsed = parseGatewayReleaseNotesFeed({
      schema_version: 1,
      releases: [{
        version: '2.0.0',
        date: '2026-12-24',
        summary: 's'.repeat(MAX_SUMMARY_LENGTH + 50),
        highlights: Array.from({ length: MAX_HIGHLIGHTS_PER_VERSION + 4 }, (_, i) => `h${String(i)}-${'x'.repeat(MAX_HIGHLIGHT_LENGTH + 30)}`),
        highlights_source: 'fallback',
        changes: Array.from({ length: MAX_CHANGES_PER_VERSION + 5 }, (_, i) => `c${String(i)}-${'y'.repeat(MAX_CHANGE_LENGTH + 30)}`),
      }],
    })
    expect(parsed).toBeDefined()
    const entry = parsed!.releases[0]!
    expect(entry.summary?.length).toBe(MAX_SUMMARY_LENGTH)
    expect(entry.highlights).toHaveLength(MAX_HIGHLIGHTS_PER_VERSION)
    expect(entry.highlights.every(item => item.length <= MAX_HIGHLIGHT_LENGTH)).toBe(true)
    expect(entry.changes).toHaveLength(MAX_CHANGES_PER_VERSION)
    expect(entry.changes.every(item => item.length <= MAX_CHANGE_LENGTH)).toBe(true)
  })

  it('fails open with undefined for missing, unsupported, empty, or malformed feeds', () => {
    expect(parseGatewayReleaseNotesFeed(undefined)).toBeUndefined()
    expect(parseGatewayReleaseNotesFeed(null)).toBeUndefined()
    expect(parseGatewayReleaseNotesFeed('bad')).toBeUndefined()
    expect(parseGatewayReleaseNotesFeed({ schema_version: 2, releases: [] })).toBeUndefined()
    expect(parseGatewayReleaseNotesFeed({ schema_version: 1, releases: 'none' })).toBeUndefined()
    expect(parseGatewayReleaseNotesFeed({ schema_version: 1, releases: [] })).toBeUndefined()
    expect(parseGatewayReleaseNotesFeed({
      schema_version: 1,
      releases: [{ version: '1.0.0', date: '2026-12-24', highlights: [], changes: [] }],
    })).toBeUndefined()
  })

  it('enforces strict SemVer contract (single optional v/V, no build metadata, no leading zeros, safe integer, <=64 chars)', () => {
    const invalidVersions = [
      '1.0.0--a',
      '1.0.0-a.-b',
      '1.0.0-rc.9007199254740992',
      '1.0.0-rc.999999999999999999999',
      'vv1.0.0',
      'vv1.2.2',
      'VV1.2.2',
      'v 1.2.2',
      '=1.2.2',
      '1.0.0+build.1',
      '1.2.2+build.1',
      'v1.2.2-rc.1+sha.abc',
      '01.0.0',
      '01.2.2',
      '1.02.2',
      '1.2.03',
      '1.0.0-rc.01',
      '1.2.2-rc.01',
      '1.0.0-rc.',
      'v1.0.0\n',
      '1.0.0\t',
      '9007199254740992.0.0',
      '1.9007199254740992.0',
      '1.2.2-rc.9007199254740992',
      `1.2.3-${'a'.repeat(60)}`,
    ]
    const parsed = parseGatewayReleaseNotesFeed({
      schema_version: 1,
      releases: [
        ...invalidVersions.map(version => ({
          version,
          date: '2026-12-24',
          highlights: [`Invalid ${version}`],
          changes: [],
        })),
        { version: 'v1.2.2-rc.2', date: '2026-12-20', highlights: ['RC 2'], changes: [] },
        { version: 'V1.2.2-rc.10', date: '2026-12-22', highlights: ['RC 10'], changes: [] },
        { version: 'v1.2.2-rc.5', date: '2026-12-21', highlights: ['RC 5'], changes: [] },
        { version: 'v1.2.2', date: '2026-12-24', highlights: ['Stable'], changes: [] },
        { version: '1.0.0-rc.9007199254740991', date: '2026-12-19', highlights: ['Safe max pre'], changes: [] },
        { version: '1.2.3', date: '2026-02-29', highlights: ['Non-leap Feb 29'], changes: [] },
        { version: '1.2.1', date: '2024-02-29', highlights: ['Leap Feb 29'], changes: [] },
      ],
    })
    expect(parsed?.releases.map(entry => entry.version)).toEqual([
      '1.2.2',
      '1.2.2-rc.10',
      '1.2.2-rc.5',
      '1.2.2-rc.2',
      '1.2.1',
      '1.0.0-rc.9007199254740991',
    ])
  })
})

describe('selectReleaseNotesForUpgrade', () => {
  it('selects single-version highlights without version badges and includes per-version details', () => {
    const notes = selectReleaseNotesForUpgrade(sampleFeed(), '1.2.2-rc.4', '1.2.2-rc.5')
    expect(notes).toEqual({
      highlights: [
        { text: 'Faster document preview and scan isolation' },
        { text: 'Added confirmation dialog for quick actions' },
      ],
      versions: [{
        version: '1.2.2-rc.5',
        date: '2026-12-24',
        summary: 'Improved file preview performance and quick action confirmation.',
        changes: [
          'Optimize document preview routing for scanned attachments',
          'Add confirmation step and rollback selector for quick actions',
        ],
      }],
      omittedVersionCount: 0,
      highlightsHeading: 'Highlights',
      detailsHeading: 'What’s New',
      omittedVersionsLabel: '',
    })
  })

  it('aggregates cross-version prerelease range (current < v <= target), deduplicates highlights, and tags older highlights', () => {
    const notes = selectReleaseNotesForUpgrade(sampleFeed(), '1.2.2-rc.2', '1.2.2-rc.5')
    expect(notes).toBeDefined()
    expect(notes!.highlights).toEqual([
      { text: 'Faster document preview and scan isolation' },
      { text: 'Added confirmation dialog for quick actions' },
      { text: 'Fixed negative cache recovery after reconnect', version: '1.2.2-rc.4' },
      { text: 'Resolved startup retry loop', version: '1.2.2-rc.3' },
      { text: 'Added timeout diagnostics', version: '1.2.2-rc.3' },
    ])
    expect(notes!.highlights).toHaveLength(MAX_DIALOG_HIGHLIGHTS)
    expect(notes!.versions.map(v => v.version)).toEqual(['1.2.2-rc.5', '1.2.2-rc.4', '1.2.2-rc.3'])
    expect(notes!.omittedVersionCount).toBe(0)
  })

  it('excludes versions above targetVersion or at/below currentVersion and returns undefined on equal/downgrade', () => {
    const mid = selectReleaseNotesForUpgrade(sampleFeed(), '1.2.2-rc.2', '1.2.2-rc.4')
    expect(mid?.versions.map(v => v.version)).toEqual(['1.2.2-rc.4', '1.2.2-rc.3'])
    expect(selectReleaseNotesForUpgrade(sampleFeed(), '1.2.2-rc.5', '1.2.2-rc.5')).toBeUndefined()
    expect(selectReleaseNotesForUpgrade(sampleFeed(), '1.2.2-rc.5', '1.2.2-rc.4')).toBeUndefined()
    expect(selectReleaseNotesForUpgrade(sampleFeed(), 'invalid', '1.2.2-rc.5')).toBeUndefined()
    expect(selectReleaseNotesForUpgrade(sampleFeed(), 'vv1.2.2-rc.2', '1.2.2-rc.5')).toBeUndefined()
    expect(selectReleaseNotesForUpgrade(sampleFeed(), '1.2.2-rc.2', '1.2.2-rc.5+build.1')).toBeUndefined()
  })

  it('tags intermediate highlights with their source version when the target version entry is missing', () => {
    const partialFeed: DesktopUpdateReleaseNotesFeed = {
      schemaVersion: 1,
      releases: [{
        version: '1.0.1',
        date: '2026-12-22',
        highlights: ['Intermediate security fix'],
        highlightsSource: 'copilot',
        changes: ['Patched cache validation'],
      }],
    }
    const upgradeNotes = selectReleaseNotesForUpgrade(partialFeed, '1.0.0', '1.0.2')
    expect(upgradeNotes).toBeDefined()
    expect(upgradeNotes!.highlights).toEqual([
      { text: 'Intermediate security fix', version: '1.0.1' },
    ])
    expect(upgradeNotes!.versions.map(v => v.version)).toEqual(['1.0.1'])

    const compactNotes = selectCompactReleaseNotesForReady(partialFeed, '1.0.0', '1.0.2')
    expect(compactNotes).toEqual({
      highlights: [{ text: 'Intermediate security fix', version: '1.0.1' }],
      versions: [],
      omittedVersionCount: 0,
      highlightsHeading: 'Highlights',
      detailsHeading: 'What’s New',
      omittedVersionsLabel: '',
    })
  })

  it('truncates version count, per-version changes, and total character budget while preserving highlights', () => {
    const manyReleases = Array.from({ length: 8 }, (_, index) => {
      const minor = 8 - index
      return {
        version: `2.${String(minor)}.0`,
        date: `2026-12-${String(10 + minor).padStart(2, '0')}`,
        summary: `Summary for 2.${String(minor)}.0 ${'a'.repeat(160)}`,
        highlights: index === 0
          ? Array.from({ length: 5 }, (_, h) => `Highlight ${String(h + 1)} ${'b'.repeat(120)}`)
          : [],
        changes: Array.from({ length: 12 }, (_, c) => `Change ${String(minor)}.${String(c + 1)} ${'c'.repeat(160)}`),
      }
    })
    const feed: DesktopUpdateReleaseNotesFeed = { schemaVersion: 1, releases: manyReleases }
    const notes = selectReleaseNotesForUpgrade(feed, '2.0.0', '2.8.0', {
      highlightsHeading: 'Highlights',
      detailsHeading: 'Details',
      formatOmittedVersions: count => `${String(count)} omitted`,
    })
    expect(notes).toBeDefined()
    expect(notes!.highlights).toHaveLength(5)
    expect(notes!.versions.length).toBeLessThanOrEqual(MAX_DIALOG_VERSIONS)
    expect(notes!.versions.every(v => v.changes.length <= MAX_DIALOG_CHANGES_PER_VERSION)).toBe(true)
    expect(notes!.omittedVersionCount).toBeGreaterThanOrEqual(3)
    expect(notes!.omittedVersionsLabel).toBe(`${String(notes!.omittedVersionCount)} omitted`)

    let totalChars = 0
    for (const h of notes!.highlights) totalChars += h.text.length + (h.version?.length ?? 0)
    for (const v of notes!.versions) {
      totalChars += v.version.length + v.date.length + (v.summary?.length ?? 0)
      for (const c of v.changes) totalChars += c.length
    }
    expect(totalChars).toBeLessThanOrEqual(MAX_DIALOG_TOTAL_CHARS)
  })
})

describe('selectCompactReleaseNotesForReady', () => {
  it('keeps only top-pinned highlights when highlights exist', () => {
    const compact = selectCompactReleaseNotesForReady(sampleFeed(), '1.2.2-rc.2', '1.2.2-rc.5')
    expect(compact).toBeDefined()
    expect(compact!.highlights).toHaveLength(5)
    expect(compact!.versions).toEqual([])
    expect(compact!.omittedVersionCount).toBe(0)
  })

  it('falls back to latest version top 3 changes when highlights are absent', () => {
    const feed: DesktopUpdateReleaseNotesFeed = {
      schemaVersion: 1,
      releases: [{
        version: '1.3.0',
        date: '2026-12-24',
        highlights: [],
        changes: ['First fix', 'Second fix', 'Third fix', 'Fourth fix'],
      }],
    }
    const compact = selectCompactReleaseNotesForReady(feed, '1.2.0', '1.3.0')
    expect(compact).toEqual({
      highlights: [],
      versions: [{
        version: '1.3.0',
        date: '2026-12-24',
        changes: ['First fix', 'Second fix', 'Third fix'],
      }],
      omittedVersionCount: 0,
      highlightsHeading: 'Highlights',
      detailsHeading: 'What’s New',
      omittedVersionsLabel: '',
    })
  })
})
