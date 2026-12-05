import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AcpSessionSnapshot } from '../../../types/acp';
import { acpIsLive } from '../acpSession';
import { activityCommandTitle, acpRunPhase, visibleControls, waitedSpan } from './acpView';
import type { ProcessActivity } from './timelineModel';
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
function activityKey(activity: ProcessActivity): string {
  switch (activity.kind) {
    case 'waiting': return 'sessions.acpProcessWaiting';
    case 'replying': return 'sessions.acpProcessReplying';
    case 'thinking': return 'sessions.acpProcessThinking';
    case 'running': return 'sessions.acpProcessRunning';
    default: return 'sessions.acpProcessWorking';
  }
}

export function AcpRunStatus({ snapshot, toolName, activity = null, active = true }: {
  snapshot: AcpSessionSnapshot;
  toolName: string;
  /** What the open turn is doing now (the last process's activity): while it outputs,
   *  the line names it ("正在执行 npm run build") instead of a generic wait. */
  activity?: ProcessActivity | null;
  /** Pause the 1-second wait timer while the pane is hidden in the background. */
  active?: boolean;
}) {
  const { t } = useTranslation();
  const phase = acpRunPhase(snapshot);
  // A new sequence number means the conversation produced something new, so the waited
  // figure resets inline without scheduling an extra post-commit setState on every chunk (R3).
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

  const [, setTick] = useState(0);
  // Only a visible wait on the agent ticks, once per second, so streaming chunks and hidden tabs trigger zero extra renders.
  useEffect(() => {
    if (!waitOnAgent || !active) return undefined;
    const timer = window.setInterval(() => setTick((value) => value + 1), 1_000);
    return () => window.clearInterval(timer);
  }, [waitOnAgent, active]);
  // Starting is said by the stage bar, the empty card and the input's placeholder: a line
  // here would only repeat "正在连接" (R1).
  if (snapshot.state === 'ready' || snapshot.state === 'starting' || snapshot.state === 'auth_required' || !acpIsLive(snapshot)) return null;
  // The stage bar words every wait for a person as "等你处理"; the line names the wait.
  const lineKey = phase.labelKey === 'sessions.acpStateWaiting' ? 'sessions.taskNeedsApproval' : phase.labelKey;
  const waited = waitOnAgent ? waitedSpan(Date.now() - sinceRef.current) : null;
  // The activity speaks for an output phase only: a question or an approval keeps its
  // own word, and the pending bar beside it already counts what waits for the person.
  // A reply or a thought that has been quiet past the wait threshold is no longer being
  // written: the line says it waits for the agent instead of "正在回复" for minutes. A
  // command keeps its name, since a long build is still that build.
  const quiet = !!waited && !!activity && (activity.kind === 'replying' || activity.kind === 'thinking');
  const doing = snapshot.state === 'running' && phase.phase === 'output' && activity && activity.kind !== 'waiting' && !quiet ? activity : null;
  return <p className={styles.runStatus} data-acp-status={phase.phase} data-waited={waited ? `${waited.minutes}m${waited.seconds}s` : undefined}>
    <span className={styles.runStatusPulse} aria-hidden="true" />
    {doing
      ? <span className={styles.runStatusLabel} data-acp-activity={doing.kind} title={doing.kind === 'running' ? visibleControls(doing.title) : undefined}>{t(activityKey(doing), { title: doing.kind === 'running' ? visibleControls(activityCommandTitle(doing.title)) : '' })}</span>
      : <span className={styles.runStatusLabel}>{t(lineKey)}</span>}
    {waitOnAgent && !doing && <span className={styles.runStatusFor}>{t('sessions.acpPhaseWaitingAgent', { tool: toolName })}</span>}
    {waited && <span className={styles.runStatusWaited} data-acp-waited="">{waited.minutes > 0
      ? t('sessions.acpPhaseWaitedMinutes', { minutes: waited.minutes, seconds: waited.seconds })
      : t('sessions.acpPhaseWaitedSeconds', { count: waited.seconds })}</span>}
  </p>;
}
