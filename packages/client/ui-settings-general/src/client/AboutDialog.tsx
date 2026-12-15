import { useCallback } from 'react'
/** The About dialog: the product/version face, then the bundled release notes. */
import { useEffect, useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { CHANGELOG, CHANGELOG_VIEW_LIMIT, type ChangelogEntry } from './changelog.ts'
import { resolveCurrentVersion } from './current-version.ts'
import css from './AboutDialog.module.css'

/** Which face of the About dialog is showing. */
type AboutFace = 'about' | 'notes'

/** Props: open state, the locale seat, and the active-locale notes resolver. */
export interface AboutDialogProps {
  /** Whether the dialog is showing. */
  open: boolean
  /** Close the dialog (Modal Escape/mask/close affordances). */
  onClose(): void
  /** Locale seat of the settings namespace. */
  t: PropsLocale<'settings'>['t']
  /** Resolve one entry's zh/en bullet pairs into the active locale's notes. */
  resolveNotes(notes: ChangelogEntry['notes']): readonly string[]
}

/**
 * Render the About dialog: the current version first, then — after the
 * release-notes action — the newest {@link CHANGELOG_VIEW_LIMIT} bundled
 * releases with their localized notes. An empty changelog renders a localized
 * empty-state line instead of the list, and the truncation hint appears only
 * when more releases exist than one view renders.
 * @param props - open state, locale seat, and notes resolver.
 * @returns the modal tree, or nothing while closed.
 */
export function AboutDialog({ open, onClose, t, resolveNotes }: AboutDialogProps) {
  const [face, setFace] = useState<AboutFace>('about')
  const showAbout = useCallback(() => { setFace('about') }, [])
  const showNotes = useCallback(() => { setFace('notes') }, [])
  // Reopening always shows the product face first.
  useEffect(() => { if (open) setFace('about') }, [open])
  const version = resolveCurrentVersion()
  const entries = CHANGELOG.slice(0, CHANGELOG_VIEW_LIMIT)
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={face === 'about' ? t('general.about') : t('about.notes.title')}
      closeLabel={t('close')}
      {...(face === 'about' && version !== undefined
        ? { description: t('general.currentVersion', { version }) }
        : {})}
      footer={face === 'about'
        ? <Button variant="primary" onClick={showNotes}>{t('about.notes.open')}</Button>
        : <Button onClick={showAbout}>{t('about.notes.back')}</Button>}
    >
      {face === 'notes' && (
        <div className={css.notes}>
          {entries.length === 0
            ? <p className={css.empty}>{t('about.notes.empty')}</p>
            : (
              <>
                <ol className={css.list}>
                  {entries.map(entry => (
                    <li key={entry.version}>
                      <div className={css.entryHead}>
                        <span className={css.version}>{t('about.notes.version', { version: entry.version })}</span>
                        {entry.version === version && <span className={css.badge}>{t('about.notes.current')}</span>}
                        <span className={css.date}>{entry.date}</span>
                      </div>
                      <ul className={css.bullets}>
                        {resolveNotes(entry.notes).map(note => <li key={note}>{note}</li>)}
                      </ul>
                    </li>
                  ))}
                </ol>
                {CHANGELOG.length > CHANGELOG_VIEW_LIMIT && (
                  <p className={css.limit}>{t('about.notes.limit', { count: CHANGELOG_VIEW_LIMIT })}</p>
                )}
              </>
            )}
        </div>
      )}
    </Modal>
  )
}
