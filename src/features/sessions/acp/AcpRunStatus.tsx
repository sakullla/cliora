import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AcpSessionSnapshot } from '../../../types/acp';
import { acpIsLive } from '../acpSession';
import { acpRunPhase, waitedSpan } from './acpView';
import styles from './acp.module.css';

/**
 * The line under the timeline: the same phase the stage bar words at the top and the
 * input's main button acts on, said where the turn's output stops (R21). While it
 * waits for the agent it says what it waits for, and once the wait grows long it says
 * how long, so "处理中" never leaves the reader guessing.
 *
 * It renders nothing for a conversation that is simply idle, and nothing once it has
 * ended: the ended bar already owns that state (its title is derived from the same
 * snapshot state), so the pane never shows the same state twice in two wordings.
 */
export function AcpRunStatus({ snapshot, toolName }: { snapshot: AcpSessionSnapshot; toolName: string }) {
  const { t } = useTranslation();
  const phase = acpRunPhase(snapshot);
  // A new sequence number means the conversation produced something new, so the waited
  // figure counts from the last of them. Both start together, so a fresh mount never
  // shows a figure for time that did not pass.
  const since = useRef(Date.now());
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const at = Date.now();
    since.current = at;
    setNow(at);
  }, [snapshot.seq]);
  const waitOnAgent = phase.waitingFor === 'agent';
  // Only a wait on the agent ticks: how long a question has sat with the person
  // waiting to be answered is not the conversation's own delay.
  useEffect(() => {
    if (!waitOnAgent) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [waitOnAgent]);
  if (snapshot.state === 'ready' || snapshot.state === 'auth_required' || !acpIsLive(snapshot)) return null;
  const waited = waitOnAgent ? waitedSpan(now - since.current) : null;
  return <p className={styles.runStatus} data-acp-status={phase.phase} data-waited={waited ? `${waited.minutes}m${waited.seconds}s` : undefined}>
    <span className={styles.runStatusPulse} aria-hidden="true" />
    <span className={styles.runStatusLabel}>{t(phase.labelKey)}</span>
    {waitOnAgent && <span className={styles.runStatusFor}>{t('sessions.acpPhaseWaitingAgent', { tool: toolName })}</span>}
    {waited && <span className={styles.runStatusWaited} data-acp-waited="">{waited.minutes > 0
      ? t('sessions.acpPhaseWaitedMinutes', { minutes: waited.minutes, seconds: waited.seconds })
      : t('sessions.acpPhaseWaitedSeconds', { count: waited.seconds })}</span>}
  </p>;
}
