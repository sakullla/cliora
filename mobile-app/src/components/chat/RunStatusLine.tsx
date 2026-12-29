import { useEffect, useRef, useState } from 'react';
import { acpIsLive } from '@cliora/features/sessions/acpSession';
import { acpRunPhase, activityCommandTitle, waitedSpan } from '@cliora/features/sessions/acp/acpView';
import type { ProcessActivity } from '@cliora/features/sessions/acp/timelineModel';
import type { AcpSessionSnapshot } from '@cliora/types/acp';
import { useMobileI18n } from '../../i18n/mobileI18n';
import styles from './RunStatusLine.module.css';

/**
 * Quiet one-line run phase indicator above the composer while the agent is starting, thinking,
 * replying, waiting on the model, or compacting context. Renders nothing when idle, ended,
 * stopping, or waiting for user approval/input.
 */
export function RunStatusLine({
  snapshot,
  toolName,
  activity,
  liveProcessAtBottom,
}: {
  snapshot: AcpSessionSnapshot;
  toolName: string;
  activity: ProcessActivity | null;
  liveProcessAtBottom: boolean;
}) {
  const { t } = useMobileI18n();
  const phase = acpRunPhase(snapshot);
  const sinceRef = useRef(Date.now());
  const lastSeqRef = useRef(snapshot.seq);
  const waitOnAgent = phase.waitingFor === 'agent';
  const prevWaitRef = useRef(waitOnAgent);

  if (snapshot.seq !== lastSeqRef.current) {
    lastSeqRef.current = snapshot.seq;
    sinceRef.current = Date.now();
  }
  if (waitOnAgent && !prevWaitRef.current) {
    sinceRef.current = Date.now();
  }
  prevWaitRef.current = waitOnAgent;

  const compaction = phase.compaction ?? null;
  const compacting = Boolean(
    compaction
    && acpIsLive(snapshot)
    && snapshot.state !== 'starting'
    && snapshot.state !== 'stopping'
    && snapshot.state !== 'auth_required'
    && phase.phase !== 'waiting_permission'
    && phase.phase !== 'waiting_answer',
  );

  const visible = compacting || (
    acpIsLive(snapshot)
    && snapshot.state !== 'ready'
    && snapshot.state !== 'stopping'
    && snapshot.state !== 'auth_required'
    && phase.phase !== 'waiting_permission'
    && phase.phase !== 'waiting_answer'
  );

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!visible || !waitOnAgent || compacting) return undefined;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [visible, waitOnAgent, compacting]);

  if (!visible) return null;

  if (compacting && compaction) {
    return (
      <div className={styles.line} role="status" data-testid="chat-run-status" data-phase="compacting">
        <span className={styles.dot} aria-hidden="true" />
        <span className={styles.label}>{t('acp.compaction.running')}</span>
        {compaction.progress != null && compaction.progress > 0 && (
          <span className={styles.meta}>{compaction.progress.toLocaleString()}</span>
        )}
      </div>
    );
  }

  const waited = waitOnAgent ? waitedSpan(now - sinceRef.current) : null;
  // When a live process command row is already right at the bottom of the viewport and not stalled, avoid duplicating it.
  if (snapshot.state === 'running' && liveProcessAtBottom && activity?.kind === 'running' && !waited) {
    return null;
  }

  const quiet = Boolean(waited && activity && (activity.kind === 'replying' || activity.kind === 'thinking'));
  const doing = snapshot.state === 'running' && phase.phase === 'output' && activity && activity.kind !== 'waiting' && !quiet
    ? activity
    : null;

  const label = snapshot.state === 'starting'
    ? t('chat.starting')
    : !doing && waitOnAgent && snapshot.state === 'running'
      ? t('chat.waitingAgent', { tool: toolName })
      : doing?.kind === 'running'
        ? activityCommandTitle(doing.title) || t('chat.processRunning')
        : doing?.kind === 'thinking'
          ? t('acp.layer2.thinking')
          : doing?.kind === 'replying'
            ? t('acp.layer2.replying')
            : t('chat.processRunning');

  return (
    <div className={styles.line} role="status" data-testid="chat-run-status" data-phase={snapshot.state}>
      <span className={styles.dot} aria-hidden="true" />
      <span className={styles.label}>{label}</span>
      {waited && (
        <span className={styles.meta} data-testid="chat-run-waited">
          {waited.minutes > 0
            ? t('chat.waitedMinutes', { minutes: waited.minutes, seconds: waited.seconds })
            : t('chat.waitedSeconds', { count: waited.seconds })}
        </span>
      )}
    </div>
  );
}
