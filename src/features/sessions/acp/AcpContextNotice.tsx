import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpUsage } from '../../../types/acp';
import { dismissContextNotice, observeContextNoticeUsage, useContextNoticeMemory } from './acpDetailContext';
import { contextNoticeState } from './acpView';
import styles from './acpComposer.module.css';

/**
 * The near-limit notice once the context window the agent reports is nearly full (R7,
 * ADR-7; ADR-3 of the UI redesign). It no longer takes a row of its own: the usage meter
 * on the input's action row turns amber, and this small chip beside it opens a popover
 * with `/compact` (only where the agent declared that command), the summary continuation
 * and "don't remind me". Closing it holds for this conversation until usage falls well
 * below the threshold and crosses it again (including while hidden, ADR-10). No usage
 * reported, no notice.
 */
export function AcpContextNotice({ sessionId, usage, canCompact, busy, onCompact, onSummary }: {
  sessionId: string;
  usage: AcpUsage | null | undefined;
  /** The agent declared a `compact` command. */
  canCompact: boolean;
  /** An action is in flight: the buttons wait. */
  busy: boolean;
  onCompact: () => void;
  onSummary: () => void;
}) {
  const { t } = useTranslation();
  const memory = useContextNoticeMemory(sessionId);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement | null>(null);
  const chipRef = useRef<HTMLButtonElement | null>(null);
  const popoverId = useId();
  useEffect(() => {
    observeContextNoticeUsage(sessionId, usage);
  }, [sessionId, usage]);
  const state = contextNoticeState(memory, usage);
  const show = state.show && state.ratio !== null;

  useEffect(() => {
    if (!open) return undefined;
    const close = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', close, true);
    return () => document.removeEventListener('pointerdown', close, true);
  }, [open]);
  useEffect(() => {
    if (!show) setOpen(false);
  }, [show]);

  const percent = state.ratio === null ? 0 : Math.min(100, Math.round(state.ratio * 100));
  const message = t('sessions.acpContextNotice', { percent });
  // Crossing the threshold is announced once through a live region that stays mounted, so screen
  // readers hear it when the chip appears; later percentage changes do not repeat it.
  const [announcement, setAnnouncement] = useState('');
  const messageRef = useRef(message);
  messageRef.current = message;
  useEffect(() => {
    setAnnouncement(show ? messageRef.current : '');
  }, [show]);
  const liveRegion = <span className="sr-only" role="status" data-acp-context-announce="">{announcement}</span>;

  if (!show || state.ratio === null) return liveRegion;
  const closeAnd = (action: () => void) => () => {
    setOpen(false);
    action();
  };

  return <>{liveRegion}<span
    ref={rootRef}
    className={styles.contextNotice}
    data-acp-context-notice=""
    data-open={open || undefined}
    onKeyDown={(event) => {
      if (event.key === 'Escape' && open) {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        chipRef.current?.focus();
      }
    }}
    onBlur={(event) => {
      // Tabbing out of the chip and popover closes the popover; focus moving inside keeps it open.
      const next = event.relatedTarget as Node | null;
      if (open && next && !event.currentTarget.contains(next)) setOpen(false);
    }}
  >
    <button
      ref={chipRef}
      type="button"
      className={styles.contextNoticeChip}
      data-acp-context-chip=""
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-controls={open ? popoverId : undefined}
      aria-label={message}
      title={message}
      onClick={() => setOpen((value) => !value)}
    >
      <Icon name="alert" size={12} className={styles.contextNoticeIcon} />
      <span className={styles.contextNoticeChipText}>{t('sessions.acpContextChip')}</span>
    </button>
    {open && <span
      id={popoverId}
      className={styles.contextNoticePopover}
      data-acp-context-popover=""
      role="dialog"
      aria-label={message}
    >
      <span className={styles.contextNoticeText}>{message}</span>
      <span className={styles.contextNoticeHint}>{t('sessions.acpContextNoticeHint')}</span>
      <span className={styles.contextNoticeActions}>
        {canCompact && <button type="button" className={styles.contextNoticeAction} data-variant="primary" data-acp-context-compact="" disabled={busy} onClick={closeAnd(onCompact)}>
          <Icon name="minimize" size={12} />
          {t('sessions.acpContextCompact')}
        </button>}
        <button type="button" className={styles.contextNoticeAction} data-acp-context-summary="" disabled={busy} title={t('sessions.acpContextSummaryHint')} onClick={closeAnd(onSummary)}>
          <Icon name="plus" size={12} />
          {t('sessions.acpNewWithSummary')}
        </button>
        <button
          type="button"
          className={styles.contextNoticeDismiss}
          data-acp-context-dismiss=""
          title={t('sessions.acpContextNoticeDismissHint')}
          onClick={closeAnd(() => dismissContextNotice(sessionId))}
        >
          {t('sessions.acpContextNoticeDismiss')}
        </button>
      </span>
    </span>}
  </span></>;
}
