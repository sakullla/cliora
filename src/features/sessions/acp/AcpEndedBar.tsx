import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpSessionSnapshot, AcpTimelineItem } from '../../../types/acp';
import { AcpCopyButton } from './AcpCopyButton';
import { AcpUnsentMessages } from './AcpQueue.tsx';
import { queueOf } from './acpQueue.ts';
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

type NoticeItem = Extract<AcpTimelineItem, { kind: 'notice' }>;

/** The host's prefix on a failed turn's notice; the bar already says the turn failed. */
function cleanTurnDetail(text: string): string {
  return text.replace(/^(?:agent\s*未能完成本轮[：:]\s*|The agent could not finish this turn:\s*)/i, '').trim() || text.trim();
}

/**
 * The conversation's last turn, when it ended without finishing (it failed or the
 * connection dropped) and nothing was asked after it, with the host's own line about why.
 * Once the conversation has ended, the ended bar says this once (D14), so the timeline
 * keeps only a quiet mark where that turn stopped.
 */
export function unfinishedTurnEnd(timeline: readonly AcpTimelineItem[]): { turnItemId: string; reason: 'failed' | 'disconnected'; detail: string } | null {
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    const item = timeline[index];
    if (item.kind === 'message' && item.role === 'user' && !item.subagent) return null;
    if (item.kind !== 'turn') continue;
    if (item.reason !== 'failed' && item.reason !== 'disconnected') return null;
    let notice: NoticeItem | undefined;
    if (item.reason === 'disconnected') {
      const previous = timeline[index - 1];
      if (previous?.kind === 'notice' && previous.level === 'error' && previous.code !== 'trimmed'
        && (!previous.turnId || !item.turnId || previous.turnId === item.turnId)) notice = previous;
    } else {
      notice = timeline.find((entry): entry is NoticeItem => entry.kind === 'notice' && entry.code === 'prompt_failed'
        && !!item.turnId && entry.turnId === item.turnId);
      if (!notice) {
        for (const offset of [-1, 1]) {
          const neighbor = timeline[index + offset];
          if (neighbor?.kind === 'notice' && neighbor.code === 'prompt_failed' && !neighbor.turnId) { notice = neighbor; break; }
        }
      }
    }
    return { turnItemId: item.id, reason: item.reason, detail: notice ? cleanTurnDetail(notice.text) : '' };
  }
  return null;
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
  onReconnect,
  onResumeHistory,
  onExportMarkdown,
  onOpenDiagnostics,
}: {
  snapshot: AcpSessionSnapshot;
  busy?: boolean;
  reattaching?: boolean;
  /** What the hidden input still holds: an unsent draft is shown, never dropped silently. */
  draft?: string;
  onResume?: () => Promise<void>;
  onNewConversation?: () => Promise<void>;
  onOpenTerminal?: () => Promise<void>;
  /** Direct reconnect action for disconnected endpoint conversations (R2). */
  onReconnect?: () => Promise<void> | void;
  /** Direct resume history action for endpoint conversations with a native session id (R2). */
  onResumeHistory?: () => Promise<void> | void;
  /** Open Markdown export dialog when the ended timeline has content (R9). */
  onExportMarkdown?: () => void;
  /** Opens the diagnostics dialog: the agent's error output, connection and protocol. */
  onOpenDiagnostics?: () => void;
}) {
  const { t } = useTranslation();
  const queue = queueOf(snapshot);
  const [action, setAction] = useState<'' | 'resume' | 'new' | 'terminal' | 'reconnect' | 'resumeHistory'>('');
  const [error, setError] = useState('');

  const failed = snapshot.state === 'failed';
  // Why the conversation ended, not how the last turn did: 'exited' and 'failed' ended
  // it on their own, while a close is what the person asked for. lastTurnReason is the
  // older signal a snapshot recorded before the host published an endReason.
  const unexpectedEnd = snapshot.endReason === 'exited' || snapshot.endReason === 'failed';
  const disconnected = !failed && (unexpectedEnd || snapshot.lastTurnReason === 'disconnected');
  const failureReason = failed ? latestFailureDetail(snapshot) : '';
  // One bar for the whole end (D14): the turn that did not finish, why the conversation
  // ended, and the raw error text folded below, in place of a red card in the timeline
  // and a diagnostics strip under it.
  const unfinished = unfinishedTurnEnd(snapshot.timeline ?? []);
  const errorDetail = [...new Set([failureReason, unfinished?.detail ?? ''].map((text) => text.trim()).filter(Boolean))].join('\n');
  const hostedDisconnect = snapshot.hasSshOwner && snapshot.endReason === 'exited';
  const isEndpoint = snapshot.transport?.target === 'endpoint';
  const showEndpointReconnect = isEndpoint && !!onReconnect && snapshot.transport?.phase !== 'ready';
  const showEndpointResumeHistory = isEndpoint && !!onResumeHistory && !!snapshot.nativeSessionId;
  const showExport = !!onExportMarkdown && (snapshot.timeline?.length ?? 0) > 0;
  const hasPrimaryRecovery = Boolean(onResume || showEndpointReconnect || showEndpointResumeHistory);
  const title = t(hostedDisconnect ? 'sessions.sshDisconnectedTitle'
    : failed ? 'sessions.acpFailedTitle'
      : disconnected ? 'sessions.acpEndedDisconnected' : 'sessions.acpEndedTitle');
  const detail = hostedDisconnect ? t('sessions.acpReattachHint')
    : failed ? t('sessions.acpEndedFailedDetail')
      : disconnected ? '' : t('sessions.acpEndedHint');
  const unsupported = isEndpoint && !showEndpointResumeHistory;
  const disabled = busy || reattaching || !!action;
  const terminalLabel = t(action === 'terminal' ? 'sessions.acpOpeningTerminal' : 'sessions.acpOpenTerminalShort');
  const diagnosticsLabel = snapshot.diagnostics?.length
    ? t('sessions.acpDiagnostics', { count: snapshot.diagnostics.length })
    : t('sessions.acpEndedDiagnostics');

  async function runAction(kind: 'resume' | 'new' | 'terminal' | 'reconnect' | 'resumeHistory', task: () => Promise<void> | void) {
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
      <div className={styles.endedCopy}>
        <p className={styles.endedTitleRow}>
          {(failed || disconnected) && <Icon name="alert" size={14} className={styles.endedGlyph} />}
          <strong className={styles.endedTitle}>{title}</strong>
          {unfinished && <span className={styles.endedTurn} data-acp-ended-turn={unfinished.reason}>{t('sessions.acpEndedTurnUnfinished')}</span>}
        </p>
        {(detail || unsupported) && <p className={styles.endedDetail}>{unsupported ? t('sessions.acpResumeUnsupported') : detail}</p>}
      </div>
      <div className={styles.endedActions}>
        {showEndpointResumeHistory && onResumeHistory && <button
          type="button"
          className={styles.button}
          data-variant="primary"
          data-acp-ended-resume-history=""
          disabled={disabled}
          aria-busy={action === 'resumeHistory' || undefined}
          onClick={() => void runAction('resumeHistory', onResumeHistory)}
        >
          <Icon name="clock" size={13} />
          {t(action === 'resumeHistory'
            ? showEndpointReconnect ? 'sessions.acpEndpointConnecting' : 'sessions.acpEndpointResuming'
            : showEndpointReconnect ? 'sessions.acpReconnectAndResume' : 'sessions.acpResumeHistory')}
        </button>}
        {showEndpointReconnect && onReconnect && <button
          type="button"
          className={styles.button}
          data-variant={showEndpointResumeHistory ? 'secondary' : 'primary'}
          data-acp-ended-reconnect=""
          disabled={disabled}
          aria-busy={action === 'reconnect' || undefined}
          onClick={() => void runAction('reconnect', onReconnect)}
        >
          <Icon name="refresh" size={13} />
          {t(action === 'reconnect' ? 'sessions.acpEndpointConnecting' : 'sessions.acpReconnectOnly')}
        </button>}
        {onResume && <button
          type="button"
          className={styles.button}
          data-variant={showEndpointReconnect || showEndpointResumeHistory ? 'secondary' : 'primary'}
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
          data-variant={hasPrimaryRecovery ? 'secondary' : 'primary'}
          data-acp-ended-new=""
          title={t('sessions.acpRestoreReopen')}
          disabled={disabled}
          aria-busy={action === 'new' || undefined}
          onClick={() => void runAction('new', onNewConversation)}
        >
          <Icon name={hasPrimaryRecovery ? 'plus' : 'refresh'} size={13} />
          {t(action === 'new' ? 'sessions.acpReopening' : 'sessions.acpEndedNewConversation')}
        </button>}
        {onOpenTerminal && <button
          type="button"
          className={`${styles.button} ${styles.endedTool}`}
          data-variant="quiet"
          data-acp-ended-terminal=""
          title={terminalLabel}
          aria-label={terminalLabel}
          disabled={disabled}
          aria-busy={action === 'terminal' || undefined}
          onClick={() => void runAction('terminal', onOpenTerminal)}
        >
          <Icon name="terminal" size={13} />
          <span>{terminalLabel}</span>
        </button>}
        {showExport && onExportMarkdown && <button
          type="button"
          className={`${styles.button} ${styles.endedTool}`}
          data-variant="quiet"
          title={t('sessions.acpExportMarkdownHint')}
          aria-label={t('sessions.acpExportMarkdown')}
          data-acp-ended-export=""
          disabled={busy}
          onClick={onExportMarkdown}
        >
          <Icon name="download" size={13} />
          <span>{t('sessions.acpExportMarkdown')}</span>
        </button>}
        {onOpenDiagnostics && <button
          type="button"
          className={`${styles.button} ${styles.endedTool}`}
          data-variant="quiet"
          aria-label={diagnosticsLabel}
          data-acp-ended-diagnostics=""
          title={t('sessions.acpEndedDiagnosticsHint')}
          onClick={onOpenDiagnostics}
        >
          <Icon name="info" size={13} />
          <span>{t('sessions.acpEndedDiagnostics')}</span>
        </button>}
      </div>
    </div>
    {error && <p className={styles.error} role="alert">{visibleControls(error)}</p>}
    {(errorDetail || draft.trim() || queue.items.length > 0) && <div className={styles.endedExtras} data-acp-ended-content="">
      {errorDetail && <details className={styles.endedError} data-acp-ended-error="">
        <summary className={styles.endedErrorSummary}>
          <Icon name="chevronRight" size={12} className={styles.endedErrorChevron} />
          <span>{t('sessions.acpEndedErrorDetails')}</span>
        </summary>
        <div className={styles.endedErrorBody}>
          <pre className={styles.endedErrorText}>{visibleControls(errorDetail)}</pre>
          <AcpCopyButton className={styles.endedErrorCopy} text={errorDetail} label={t('sessions.acpCopyError')} />
        </div>
      </details>}
      <AcpUnsentMessages draft={draft} queue={queue} />
    </div>}
  </section>;
}
