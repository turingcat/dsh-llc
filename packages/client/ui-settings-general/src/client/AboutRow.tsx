/** The General Settings entry that requests the About dialog. */
import { Button, IconChevronRightOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './AboutRow.module.css'

/** Dialog-opening command supplied by the settings owner. */
export interface AboutRowInjected {
  /** Record one About-dialog open request (the shell root owns the dialog). */
  requestAbout(): void
}

/**
 * Render the About row; the settings shell root opens the dialog itself, so
 * the dialog also answers Desktop application-menu requests.
 * @param props - runtime share, localized copy, and the open-request command.
 * @returns the General Settings row.
 */
export function AboutRow({ t, requestAbout }:
  PropsRuntime<'settings.general.item'> & PropsLocale<'settings'> & InjectFace<AboutRowInjected>) {
  return (
    <div className={css.row}>
      <div>
        <div className={css.title}>{t('general.about')}</div>
        <div className={css.description}>{t('general.about.description')}</div>
      </div>
      <Button
        size="sm"
        aria-label={t('general.about')}
        icon={<IconChevronRightOutlineRegular size={16} />}
        onClick={requestAbout}
      />
    </div>
  )
}
