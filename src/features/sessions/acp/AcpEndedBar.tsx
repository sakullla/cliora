import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, type IconName } from '../../../components/Icon';
import type { AcpSessionSnapshot, AcpTimelineItem } from '../../../types/acp';
import type { WorkbenchMenuNode } from '../workbenchMenuModel';
import { AcpCopyButton } from './AcpCopyButton';
import { AcpMoreMenu } from './AcpMoreMenu';
import { AcpUnsentMessages } from './AcpQueue.tsx';
import { queueOf } from './acpQueue.ts';
import { visibleControls } from './acpView';
import styles from './acpComposer.module.css';
import { errorMessage } from '../../../lib/feedback';

function errorText(value: unknown): string {
  return errorMessage(value);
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
  const title = t(hostedDisconnect ? 'sessions.sshDisconnectedTitle'
    : failed ? 'sessions.acpFailedTitle'
      : disconnected ? 'sessions.acpEndedDisconnected' : 'sessions.acpEndedTitle');
  const detail = hostedDisconnect ? t('sessions.acpReattachHint')
    : failed ? t('sessions.acpEndedFailedDetail')
      : disconnected ? '' : t('sessions.acpEndedHint');
  const unsupported = isEndpoint && !showEndpointResumeHistory;
  const disabled = busy || reattaching || !!action;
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

  type EndedAction = { id: string; kind: Exclude<typeof action, ''>; label: string; working: string; icon: IconName; hint?: string; run: () => Promise<void> | void };
  // The way that keeps most of the conversation leads; every other way is in the menu.
  const ways: EndedAction[] = [];
  if (showEndpointResumeHistory && onResumeHistory) ways.push({
    id: 'resume-history', kind: 'resumeHistory', icon: 'clock', run: onResumeHistory,
    label: t(showEndpointReconnect ? 'sessions.acpReconnectAndResume' : 'sessions.acpResumeHistory'),
    working: t(showEndpointReconnect ? 'sessions.acpEndpointConnecting' : 'sessions.acpEndpointResuming'),
  });
  if (showEndpointReconnect && onReconnect) ways.push({
    id: 'reconnect', kind: 'reconnect', icon: 'refresh', run: onReconnect,
    label: t('sessions.acpReconnectOnly'), working: t('sessions.acpEndpointConnecting'),
  });
  if (onResume) ways.push({
    id: 'resume', kind: 'resume', icon: 'refresh', run: onResume,
    label: t('sessions.reattachShort'), working: t('sessions.reattaching'),
  });
  if (onNewConversation) ways.push({
    id: 'new', kind: 'new', icon: 'plus', run: onNewConversation,
    label: t('sessions.acpEndedNewConversation'), working: t('sessions.acpReopening'), hint: t('sessions.acpRestoreReopen'),
  });
  if (onOpenTerminal) ways.push({
    id: 'terminal', kind: 'terminal', icon: 'terminal', run: onOpenTerminal,
    label: t('sessions.acpOpenTerminalShort'), working: t('sessions.acpOpeningTerminal'),
  });
  const [primary, ...rest] = ways;
  const running = action || (reattaching ? 'resume' : '');
  const inMenu = rest.find((way) => way.kind === running);

  function moreNodes(): WorkbenchMenuNode[] {
    const nodes: WorkbenchMenuNode[] = rest.map((way) => ({
      kind: 'action',
      id: way.id,
      label: way.label,
      title: way.hint,
      icon: way.icon,
      disabled,
      dataAttrs: { [`data-acp-ended-${way.id}`]: '' },
      onSelect: () => { void runAction(way.kind, way.run); },
    }));
    nodes.push({ kind: 'divider', id: 'ended-divider' });
    if (showExport) nodes.push({
      kind: 'action',
      id: 'export',
      label: t('sessions.acpExportMarkdown'),
      title: t('sessions.acpExportMarkdownHint'),
      icon: 'download',
      disabled: busy,
      dataAttrs: { 'data-acp-ended-export': '' },
      onSelect: onExportMarkdown,
    });
    if (onOpenDiagnostics) nodes.push({
      kind: 'action',
      id: 'diagnostics',
      label: snapshot.diagnostics?.length ? t('sessions.acpDiagnostics', { count: snapshot.diagnostics.length }) : t('sessions.acpEndedDiagnostics'),
      title: t('sessions.acpEndedDiagnosticsHint'),
      icon: 'info',
      dataAttrs: { 'data-acp-ended-diagnostics': '' },
      onSelect: onOpenDiagnostics,
    });
    return nodes;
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
        {primary && <button
          type="button"
          className={styles.button}
          data-variant="primary"
          {...{ [`data-acp-ended-${primary.id}`]: '' }}
          title={primary.hint}
          disabled={disabled}
          aria-busy={running === primary.kind || undefined}
          onClick={() => void runAction(primary.kind, primary.run)}
        >
          <Icon name={primary.icon} size={13} />
          {running === primary.kind ? primary.working : primary.label}
        </button>}
        {(rest.length > 0 || showExport || onOpenDiagnostics) && <AcpMoreMenu
          label={t('sessions.acpCardMore')}
          busy={!!inMenu}
          triggerAttrs={{ 'data-acp-ended-more': '' }}
          nodes={moreNodes}
        />}
        {inMenu && <span className={styles.endedWorking} role="status">{inMenu.working}</span>}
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
