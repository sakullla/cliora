import { useEffect, useId, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { IconButton } from '../../components/ui';
import { isEditableTarget, withMod } from '../../lib/shortcut';
import { StageHeader, type StageFrame } from './StageHeader';
import type { StageView } from './stageView';
import styles from './StagePage.module.css';

/**
 * A view of the main area beside the sessions. The way back and Escape return to them; in a text field
 * Escape does nothing, so a draft is not left by accident. `hidden` keeps the content and its drafts.
 */
export function StagePage({ frame, view, title, note, hint, wide = false, narrow = false, hidden = false, backDisabled = false, onBack, actions, footer, children }: {
  frame: StageFrame;
  view: Exclude<StageView['kind'], 'sessions'>;
  title: string;
  /** State beside the title, in the title bar. */
  note?: ReactNode;
  hint?: string;
  /** The content lays out the whole page itself, up to its edges. */
  wide?: boolean;
  /** One column of text and fields, with the footer as wide as it. */
  narrow?: boolean;
  hidden?: boolean;
  /** While a write is under way that has to be seen through. */
  backDisabled?: boolean;
  onBack: () => void;
  actions?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const page = useRef<HTMLElement>(null);
  const back = useRef(onBack);
  back.current = onBack;
  const listening = frame.active && !hidden;

  useEffect(() => {
    if (hidden || page.current?.contains(document.activeElement)) return;
    page.current?.focus({ preventScroll: true });
  }, [hidden]);

  useEffect(() => {
    if (!listening) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || document.querySelector('dialog[open]')) return;
      if (event.key === 'Escape') {
        if (event.repeat || backDisabled || isEditableTarget(event.target)) return;
        event.preventDefault();
        back.current();
      } else if (withMod(event) && event.key.toLowerCase() === 's') {
        const save = page.current?.querySelector<HTMLButtonElement>('[data-dialog-save]');
        if (!save) return;
        event.preventDefault();
        if (!event.repeat && !save.disabled) save.click();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [listening, backDisabled]);

  return <section ref={page} className={styles.page} hidden={hidden} tabIndex={-1} aria-labelledby={titleId} data-stage-page={view}>
    {!hidden && <StageHeader
      frame={frame}
      lead={<>
        <IconButton size="sm" data-stage-back="" disabled={backDisabled} aria-label={t('sessions.stageBack')} title={`${t('sessions.stageBack')} (Esc)`} onClick={onBack} icon={<Icon name="arrowLeft" size={15} />} />
        <h2 id={titleId} className={styles.title} title={title}>{title}</h2>
        {note && <div className={styles.note}>{note}</div>}
      </>}
      tail={<>{actions}{frame.inbox}</>}
    />}
    <div className={styles.body} data-stage-body="" data-wide={wide || undefined} data-narrow={narrow || undefined}>
      {hint && <p className={styles.hint}>{hint}</p>}
      {children}
    </div>
    {footer && <footer className={styles.footer} data-narrow={narrow || undefined}>{footer}</footer>}
  </section>;
}
