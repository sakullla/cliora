import { lazy, memo, Suspense } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { ToolIcon } from '../../../components/ToolIcon';
import { Button } from '../../../components/ui';
import type { AcpSessionSnapshot, AcpWorktreeChanges } from '../../../types/acp';
import type { WorkbenchSession } from '../../../types/launch';
import { hideSecrets } from '../acp/requestSecrets';
import { taskChanges } from '../taskCenterModel';
import { computeCandidateMetrics, type CompareCandidateRecord, type CompareCandidateStatus } from './compareGroupModel';
import { latestCommand, latestReply, type SessionsRead } from './compareWorkspaceModel';
import styles from './CompareWorkspace.module.css';

const MarkdownView = lazy(() => import('../../../components/MarkdownView').then((module) => ({ default: memo(module.default) })));

const STATUS: Record<CompareCandidateStatus, { key: string; tone?: 'live' | 'wait' | 'bad' }> = {
  launching: { key: 'sessions.compareStatusLaunching', tone: 'live' },
  running: { key: 'sessions.compareStatusRunning', tone: 'live' },
  needs_input: { key: 'sessions.compareStatusNeedsInput', tone: 'wait' },
  completed: { key: 'sessions.compareStatusCompleted' },
  failed: { key: 'sessions.compareStatusFailed', tone: 'bad' },
  stopped: { key: 'sessions.compareStatusStopped' },
  unknown: { key: 'sessions.compareUnknown' },
};

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function CompareColumn({ candidate, session, snapshot, sessionsRead, changes, loading, current, adopted, readopt, busy, onOpenSession, onInspectDiff, onAdopt }: {
  candidate: CompareCandidateRecord;
  session?: WorkbenchSession;
  snapshot?: AcpSessionSnapshot;
  sessionsRead: SessionsRead;
  changes: AcpWorktreeChanges | null;
  loading: boolean;
  /** The one that is shown where only one fits. */
  current: boolean;
  adopted: boolean;
  /** Another candidate can be adopted instead. */
  readopt: boolean;
  busy: boolean;
  onOpenSession: (sessionId: string) => void;
  onInspectDiff: (sessionId: string) => void;
  onAdopt: () => void;
}) {
  const { t } = useTranslation();
  const metric = computeCandidateMetrics(candidate, { snapshot: snapshot ?? null, running: session?.running, exitCode: session?.exitCode, changes });
  const absent = !!candidate.sessionId && !session && !snapshot;
  const closed = absent && sessionsRead === 'known';
  const unread = absent && !closed ? (sessionsRead === 'loading' ? 'loading' : 'failed') : null;
  const status = STATUS[metric.status];
  const terminal = candidate.interaction === 'terminal';
  const reply = !terminal && snapshot ? latestReply(snapshot.timeline) : null;
  const command = !terminal && snapshot ? latestCommand(snapshot) : null;
  const work = snapshot ? taskChanges(snapshot.timeline) : null;
  const timed = candidate.finishedAt != null || ['running', 'needs_input', 'launching'].includes(metric.status);
  const facts = [
    work?.commands ? `${t('sessions.readCommands')} ${work.commands}` : '',
    work?.failures ? `${t('sessions.readErrors')} ${work.failures}` : '',
    metric.tokensUsed != null ? t('sessions.compareTokensUsed', { count: metric.tokensUsed }) : '',
    metric.reportedCost ? `${metric.reportedCost.amount.toFixed(4)} ${metric.reportedCost.currency}` : '',
  ].filter(Boolean);

  return <article className={styles.column} data-compare-column={candidate.id} data-current={current || undefined} data-adopted={adopted || undefined} aria-label={candidate.label}>
    <header className={styles.columnTop}>
      <div className={styles.columnHead}>
        <ToolIcon toolId={candidate.toolId} size={15} />
        <strong title={candidate.label}>{candidate.label}</strong>
        {adopted && <span className={styles.adopted} data-compare-adopted=""><Icon name="check" size={11} />{t('sessions.compareAdoptedBadge')}</span>}
        <span className={styles.status} data-status={unread ?? (closed ? 'closed' : metric.status)} data-tone={absent ? undefined : status.tone}>
          <i aria-hidden="true" />{t(unread === 'loading' ? 'sessions.compareSessionsLoading' : unread ? 'sessions.compareSessionsFailed' : closed ? 'sessions.compareStatusClosed' : status.key)}
        </span>
      </div>
      <div className={styles.facts}>
        {candidate.cleanedUp ? <span>{t('sessions.compareCleaned')}</span>
          : candidate.launchError ? null
            : metric.diffAvailable ? <span className={styles.amount}>
              <span data-compare-files-count="">{t(changes?.truncated ? 'sessions.compareFilesAtLeast' : 'sessions.compareFilesChanged', { count: metric.changedFiles })}</span>
              <span className={styles.plus}>+{metric.additions}</span>
              <span className={styles.minus}>-{metric.deletions}</span>
            </span>
              : <span>{t(loading ? 'sessions.compareLoadingMetrics' : 'sessions.compareDiffUnknown')}</span>}
        <span data-compare-duration={candidate.finishedAt ?? 'live'}>{timed ? formatDuration(metric.durationMs) : t('sessions.compareTimeUnknown')}</span>
        {facts.map((fact) => <span key={fact}>{fact}</span>)}
      </div>
      {command && <div className={styles.command} data-compare-command={command.exitCode} aria-label={t('sessions.compareLastCommand')}>
        <Icon name="terminal" size={12} aria-hidden="true" />
        <code title={hideSecrets(command.text).text}>{hideSecrets(command.text.replace(/\s+/g, ' ')).text}</code>
        <span data-failed={command.exitCode !== 0 || undefined}>{t('sessions.acpTerminalExit', { code: command.exitCode })}</span>
      </div>}
    </header>

    <div className={styles.reply} data-compare-reply={reply?.id ?? ''} tabIndex={reply ? 0 : undefined} role={reply ? 'region' : undefined} aria-label={reply ? `${candidate.label} · ${t('sessions.compareLastReply')}` : undefined}>
      {candidate.launchError ? <p className={styles.failure} role="alert">{candidate.launchError}</p>
        : reply ? <>
          <Suspense fallback={<p className={styles.plain}>{reply.text}</p>}><MarkdownView text={reply.text} tone="chat" /></Suspense>
          {reply.truncated && <p className={styles.quiet}>{t('sessions.compareReplyCut')}</p>}
        </>
          : <p className={styles.quiet}>{t(unread === 'loading' ? 'sessions.compareSessionsLoading' : unread ? 'sessions.compareReplyUnread' : terminal ? 'sessions.compareReplyTerminal' : closed ? 'sessions.compareReplyClosed' : 'sessions.compareReplyNone')}</p>}
    </div>

    <footer className={styles.actions}>
      {!adopted && <Button size="sm" variant="secondary" className={styles.adoptBtn} data-compare-adopt={candidate.id} disabled={busy || !candidate.sessionId || !!candidate.launchError || !!candidate.cleanedUp}
        icon={<Icon name="check" size={13} />} onClick={onAdopt}>{t(readopt ? 'sessions.compareReadopt' : 'sessions.compareAdoptAction')}</Button>}
      {session && <Button size="sm" variant="ghost" data-compare-open-session={candidate.sessionId} onClick={() => onOpenSession(session.id)}>{t('sessions.compareOpenSession')}</Button>}
      {session && snapshot && <Button size="sm" variant="ghost" data-compare-inspect-diff={candidate.id} onClick={() => onInspectDiff(session.id)}>{t('sessions.compareInspectDiff')}</Button>}
    </footer>
  </article>;
}
