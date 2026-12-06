import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpSessionSnapshot } from '../../../types/acp';
import { AcpCopyButton } from './AcpCopyButton';
import { visibleControls } from './acpView';
import styles from './acpComposer.module.css';

function errorText(value: unknown): string {
  return String((value as { message?: string })?.message ?? value);
}

function latestFailureDetail(snapshot: AcpSessionSnapshot): string {
  if (snapshot.authError?.trim()) return snapshot.authError.trim();
  for (let index = snapshot.timeline.length - 1; index >= 0; index -= 1) {
    const item = snapshot.timeline[index];
    if (item.kind === 'notice' && item.level === 'error' && item.text.trim()) {
      return item.text.trim();
    }
  }
  return '';
}

/**
 * Recovery banner shown in place of the disabled composer once an ACP conversation
 * has ended, failed, or disconnected. Mirrors the terminal endedBar while keeping
 * every action inside the pane's --term-* theme tokens and guarding against
 * duplicate launches. Closing the tab is the stage bar's own button; the bar holds
 * only the ways to carry on (R2).
 */
export function AcpEndedBar({
  snapshot,
  busy = false,
  reattaching = false,
  draft = '',
  onResume,
  onNewConversation,
  onOpenTerminal,
}: {
  snapshot: AcpSessionSnapshot;
  busy?: boolean;
  reattaching?: boolean;
  /** What the hidden input still holds: an unsent draft is shown, never dropped silently. */
  draft?: string;
  onResume?: () => Promise<void>;
  onNewConversation?: () => Promise<void>;
  onOpenTerminal?: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const [action, setAction] = useState<'' | 'resume' | 'new' | 'terminal'>('');
  const [error, setError] = useState('');

  const failed = snapshot.state === 'failed';
  // Why the conversation ended, not how the last turn did: 'exited' and 'failed' ended
  // it on their own, while a close is what the person asked for. lastTurnReason is the
  // older signal a snapshot recorded before the host published an endReason.
  const unexpectedEnd = snapshot.endReason === 'exited' || snapshot.endReason === 'failed';
  const disconnected = !failed && (unexpectedEnd || snapshot.lastTurnReason === 'disconnected');
  const failureReason = failed ? latestFailureDetail(snapshot) : '';
  const hostedDisconnect = snapshot.hasSshOwner && snapshot.endReason === 'exited';
  const title = t(hostedDisconnect ? 'sessions.sshDisconnectedTitle'
    : failed ? 'sessions.acpFailedTitle' : 'sessions.acpEndedTitle');
  const detail = failureReason
    ? visibleControls(failureReason)
    : disconnected
      ? t(hostedDisconnect ? 'sessions.acpReattachHint' : 'sessions.acpEndedDisconnected')
      : t('sessions.acpEndedHint');
  const disabled = busy || reattaching || !!action;

  async function runAction(kind: 'resume' | 'new' | 'terminal', task: () => Promise<void>) {
    if (disabled) return;
    setAction(kind);
    setError('');
    try {
      await task();
    } catch (value) {
      setError(errorText(value));
    } finally {
      setAction('');
    }
  }

  return <section
    className={styles.endedBar}
    data-acp-ended=""
    data-failed={failed || undefined}
    data-disconnected={disconnected || undefined}
    aria-label={title}
  >
    <div className={styles.endedMain}>
      <span className={styles.endedGlyph} aria-hidden="true">
        <Icon name={failed || disconnected ? 'alert' : 'info'} size={15} />
      </span>
      <div className={styles.endedCopy}>
        <strong className={styles.endedTitle}>{title}</strong>
        <p className={styles.endedDetail}>{detail}</p>
      </div>
      <div className={styles.endedActions}>
        {onResume && <button
          type="button"
          className={styles.button}
          data-variant="primary"
          data-acp-ended-resume=""
          disabled={disabled}
          aria-busy={(reattaching || action === 'resume') || undefined}
          onClick={() => void runAction('resume', onResume)}
        >
          <Icon name="refresh" size={13} />
          {t(reattaching || action === 'resume' ? 'sessions.reattaching' : 'sessions.reattachShort')}
        </button>}
        {onNewConversation && <button
          type="button"
          className={styles.button}
          data-variant={onResume ? 'secondary' : 'primary'}
          data-acp-ended-new=""
          disabled={disabled}
          aria-busy={action === 'new' || undefined}
          onClick={() => void runAction('new', onNewConversation)}
        >
          <Icon name={onResume ? 'plus' : 'refresh'} size={13} />
          {action === 'new'
            ? t('sessions.acpReopening')
            : t(onResume ? 'sessions.acpEndedNewConversation' : 'sessions.acpRestoreReopen')}
        </button>}
        {onOpenTerminal && <button
          type="button"
          className={styles.button}
          disabled={disabled}
          aria-busy={action === 'terminal' || undefined}
          onClick={() => void runAction('terminal', onOpenTerminal)}
        >
          <Icon name="terminal" size={13} />
          {action === 'terminal' ? t('sessions.acpOpeningTerminal') : t('sessions.acpOpenTerminalShort')}
        </button>}
      </div>
    </div>
    {error && <p className={styles.error} role="alert">{visibleControls(error)}</p>}
    {draft.trim() && <div className={styles.endedDraft} data-acp-ended-draft="">
      <span className={styles.endedDraftLabel}>{t('sessions.acpEndedDraftLabel')}</span>
      <p className={styles.endedDraftText}>{draft}</p>
      <AcpCopyButton className={styles.endedDraftCopy} text={draft} label={t('sessions.acpEndedDraftCopy')} />
    </div>}
  </section>;
}
