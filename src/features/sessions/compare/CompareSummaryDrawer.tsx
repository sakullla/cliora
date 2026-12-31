import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { ToolIcon } from '../../../components/ToolIcon';
import { containDialogScroll } from '../../../lib/dialogScroll';
import type { AcpSessionSnapshot, AcpWorktreeChanges, AcpWorktreeFileDiff } from '../../../types/acp';
import type { WorkbenchSession, WorktreeCleanupInspection, WorktreeCleanupReport } from '../../../types/launch';
import { AcpDiff } from '../acp/AcpDiff';
import {
  computeCandidateMetrics,
  planRejectedWorktreeCleanup,
  type CompareAdoptHandoff,
  type CompareCandidateRecord,
  type CompareGroup,
} from './compareGroupModel';
import { taskChanges } from '../taskCenterModel';
import type { BroadcastOutcome } from './compareBroadcast';
import styles from './Compare.module.css';

export type CompareSummaryDrawerProps = {
  open: boolean;
  group: CompareGroup | null;
  sessionsById: ReadonlyMap<string, WorkbenchSession>;
  /** The live conversation of a candidate, and how to hear about its changes: new steps alone do
   *  not re-render the workbench, so the drawer listens itself while it is open. */
  readSnapshot: (sessionId: string) => AcpSessionSnapshot | undefined;
  subscribeSnapshot: (sessionId: string, listener: () => void) => () => void;
  onFetchChanges: (sessionId: string) => Promise<AcpWorktreeChanges | null>;
  /** Compares the same relative file path between two candidate worktree directories (Candidate A vs B, R3). */
  onCompareFileDiff?: (leftDirectory: string, rightDirectory: string, path: string) => Promise<AcpWorktreeFileDiff>;
  onInspectWorktreeCleanup: (worktreePath: string) => Promise<WorktreeCleanupInspection>;
  onCloseCandidate: (sessionId: string) => Promise<void>;
  onCleanupWorktree: (worktreePath: string, confirm: boolean) => Promise<WorktreeCleanupReport>;
  onInspectDiff: (sessionId: string) => void;
  onFocusGrid: (group: CompareGroup) => void;
  /** Clean handoff hook to adopt a candidate (and hand off to Twiglane review). */
  onAdoptCandidate: (handoff: CompareAdoptHandoff) => void;
  /** Sends a broadcast follow-up message to selected compare candidates (R2). */
  onBroadcastFollowup?: (
    candidateIds: string[],
    message: string,
  ) => Promise<BroadcastOutcome>;
  /** Launches Twiglane review for the adopted candidate's worktree (R2 / R13). */
  onReviewAdoptedTwiglane?: (sessionId: string) => void;
  onCandidatesCleaned: (groupId: string, candidateIds: ReadonlySet<string>) => void;
  onClose: () => void;
};

function formatDuration(ms: number): string {
  const secs = Math.max(0, Math.round(ms / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}m ${rem}s`;
}

/**
 * Unified Compare Summary drawer (R13) displaying per-candidate status, changed files,
 * +/- lines, duration, usage, 1-click "Adopt candidate", and safe rejected Worktree cleanup.
 */
export function CompareSummaryDrawer({
  open,
  group,
  sessionsById,
  readSnapshot,
  subscribeSnapshot,
  onFetchChanges,
  onCompareFileDiff,
  onInspectWorktreeCleanup,
  onCloseCandidate,
  onCleanupWorktree,
  onInspectDiff,
  onFocusGrid,
  onAdoptCandidate,
  onBroadcastFollowup,
  onReviewAdoptedTwiglane,
  onCandidatesCleaned,
  onClose,
}: CompareSummaryDrawerProps) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const [changesBySession, setChangesBySession] = useState<Record<string, AcpWorktreeChanges | null>>({});
  const [loadingChanges, setLoadingChanges] = useState(false);
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [inspections, setInspections] = useState<Record<string, WorktreeCleanupInspection | null>>({});
  const [selectedCleanupIds, setSelectedCleanupIds] = useState<Set<string>>(() => new Set());
  const [confirmedDirtyIds, setConfirmedDirtyIds] = useState<Set<string>>(() => new Set());
  const [cleaning, setCleaning] = useState(false);
  const [retryingCandidateId, setRetryingCandidateId] = useState<string | null>(null);
  const [failedCleanupByCandidate, setFailedCleanupByCandidate] = useState<Record<string, string>>({});
  const [checkRevision, setCheckRevision] = useState(0);
  const checkGeneration = useRef(0);
  const [cleanupFeedback, setCleanupFeedback] = useState('');
  const [cleanupError, setCleanupError] = useState('');
  // Broadcast follow-up state (R2).
  const [broadcastSelectedIds, setBroadcastSelectedIds] = useState<Set<string>>(() => new Set());
  const [broadcastText, setBroadcastText] = useState('');
  const [broadcasting, setBroadcasting] = useState(false);
  const [broadcastStatus, setBroadcastStatus] = useState('');
  const [broadcastError, setBroadcastError] = useState('');
  const broadcastAttempt = useRef<symbol | null>(null);
  const cleanupSectionRef = useRef<HTMLElement>(null);
  // Candidate A vs B file diff comparison state (R3).
  const [abOpen, setAbOpen] = useState(false);
  const [abLeftId, setAbLeftId] = useState<string>('');
  const [abRightId, setAbRightId] = useState<string>('');
  const [abPath, setAbPath] = useState<string>('');
  const [abLoading, setAbLoading] = useState(false);
  const [abError, setAbError] = useState('');
  const [abDiff, setAbDiff] = useState<AcpWorktreeFileDiff | null>(null);
  const abSeqRef = useRef(0);
  const compareFileDiffRef = useRef(onCompareFileDiff);
  compareFileDiffRef.current = onCompareFileDiff;

  const fetchChangesRef = useRef(onFetchChanges);
  fetchChangesRef.current = onFetchChanges;
  const inspectCleanupRef = useRef(onInspectWorktreeCleanup);
  inspectCleanupRef.current = onInspectWorktreeCleanup;
  const groupId = group?.id ?? null;
  const adoptedCandidateId = group?.adoptedCandidateId ?? null;
  const candidateKey = JSON.stringify(group?.candidates.map(item => [item.id, item.sessionId, item.worktreePath, item.cleanedUp]));

  const [, setSnapshotRevision] = useState(0);
  const sessionKey = JSON.stringify(group?.candidates.flatMap((item) => item.sessionId ?? []) ?? []);
  useEffect(() => {
    if (!open) return undefined;
    let timer: number | null = null;
    // A streaming candidate changes every frame; the figures only have to keep up with a reader.
    const refresh = () => {
      timer ??= window.setTimeout(() => { timer = null; setSnapshotRevision((value) => value + 1); }, 200);
    };
    const stops = (JSON.parse(sessionKey) as string[]).map((id) => subscribeSnapshot(id, refresh));
    // Whatever arrived between this render and the subscription.
    refresh();
    return () => {
      stops.forEach((stop) => stop());
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [open, sessionKey, subscribeSnapshot]);
  const snapshotsById = new Map((open && group ? group.candidates : []).flatMap((item): Array<[string, AcpSessionSnapshot]> => {
    const snapshot = item.sessionId ? readSnapshot(item.sessionId) : undefined;
    return item.sessionId && snapshot ? [[item.sessionId, snapshot]] : [];
  }));

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !open || !group) return undefined;
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!dialog.open) dialog.showModal();
    closeBtnRef.current?.focus({ preventScroll: true });
    const release = containDialogScroll(dialog);
    return () => {
      release();
      if (dialog.open) dialog.close();
      const target = returnFocusRef.current;
      returnFocusRef.current = null;
      if (target?.isConnected) {
        requestAnimationFrame(() => target.focus({ preventScroll: true }));
      }
    };
  }, [open, groupId]);

  useEffect(() => {
    setCleaning(false);
    setRetryingCandidateId(null);
    broadcastAttempt.current = null;
    setBroadcasting(false);
    if (!open || !groupId) return undefined;
    setCleanupFeedback('');
    setCleanupError('');
    setFailedCleanupByCandidate({});
    setBroadcastText('');
    setBroadcastStatus('');
    setBroadcastError('');
    setBroadcastSelectedIds(
      new Set(
        (group?.candidates ?? [])
          .filter((item) => Boolean(item.sessionId && !item.launchError && !item.cleanedUp))
          .map((item) => item.id),
      ),
    );
    setPromptExpanded(false);
    setAbOpen(false);
    setAbDiff(null);
    setAbError('');
    setAbPath('');
    const withWorktree = (group?.candidates ?? []).filter((item) => Boolean(item.worktreePath));
    setAbLeftId(withWorktree[0]?.id ?? '');
    setAbRightId(withWorktree[1]?.id ?? '');
    return undefined;
  }, [open, groupId]);

  useEffect(() => {
    if (!open || !group) return undefined;
    let cancelled = false;
    setChangesBySession({});
    setLoadingChanges(true);
    const ids = group.candidates.map((item) => item.sessionId).filter((id): id is string => Boolean(id));
    void Promise.all(
      ids.map(async (sessionId) => {
        try {
          const result = await fetchChangesRef.current(sessionId);
          return [sessionId, result] as const;
        } catch {
          return [sessionId, null] as const;
        }
      }),
    ).then((entries) => {
      if (cancelled) return;
      const next: Record<string, AcpWorktreeChanges | null> = {};
      for (const [id, value] of entries) next[id] = value;
      setChangesBySession(next);
      setLoadingChanges(false);
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, groupId, candidateKey]);

  useLayoutEffect(() => {
    setCleaning(false);
    setRetryingCandidateId(null);
    if (!open || !group || !adoptedCandidateId) return undefined;
    let cancelled = false;
    setInspections({});
    const rejected = group.candidates.filter(
      (item) => item.id !== adoptedCandidateId && !item.cleanedUp && item.worktreePath,
    );
    setSelectedCleanupIds(new Set(rejected.map((item) => item.id)));
    setConfirmedDirtyIds(new Set());
    void Promise.all(
      rejected.map(async (candidate) => {
        try {
          const info = await inspectCleanupRef.current(candidate.worktreePath!);
          return [candidate.id, info] as const;
        } catch {
          return [candidate.id, null] as const;
        }
      }),
    ).then((entries) => {
      if (cancelled) return;
      const next: Record<string, WorktreeCleanupInspection | null> = {};
      for (const [id, value] of entries) next[id] = value;
      setInspections(next);
    });
    return () => { cancelled = true; checkGeneration.current++; };
  }, [open, groupId, adoptedCandidateId, candidateKey, checkRevision]);

  const metrics = useMemo(() => {
    if (!group) return [];
    return group.candidates.map((candidate) => {
      const session = candidate.sessionId ? sessionsById.get(candidate.sessionId) : undefined;
      const snapshot = candidate.sessionId ? snapshotsById.get(candidate.sessionId) : undefined;
      const changes = candidate.sessionId ? changesBySession[candidate.sessionId] ?? null : null;
      return computeCandidateMetrics(candidate, {
        snapshot: snapshot ?? null,
        running: session?.running,
        exitCode: session?.exitCode,
        changes,
      });
    });
  }, [group, sessionsById, snapshotsById, changesBySession]);

  const cleanupPlan = useMemo(() => {
    if (!group || !group.adoptedCandidateId) return [];
    return planRejectedWorktreeCleanup(group, group.adoptedCandidateId, inspections);
  }, [group, inspections]);

  const comparableCandidates = useMemo(
    () => (group ? group.candidates.filter((item) => Boolean(item.worktreePath && !item.cleanedUp && !item.launchError)) : []),
    [group],
  );
  const effectiveLeft = useMemo(
    () => comparableCandidates.find((item) => item.id === abLeftId) ?? comparableCandidates[0] ?? null,
    [comparableCandidates, abLeftId],
  );
  const effectiveRight = useMemo(
    () => comparableCandidates.find((item) => item.id === abRightId && item.id !== effectiveLeft?.id)
      ?? comparableCandidates.find((item) => item.id !== effectiveLeft?.id)
      ?? null,
    [comparableCandidates, abRightId, effectiveLeft?.id],
  );
  const abFileList = useMemo(() => {
    if (!effectiveLeft || !effectiveRight) return [];
    const leftFiles = new Set((effectiveLeft.sessionId ? changesBySession[effectiveLeft.sessionId]?.files : null)?.map((f) => f.path) ?? []);
    const rightFiles = new Set((effectiveRight.sessionId ? changesBySession[effectiveRight.sessionId]?.files : null)?.map((f) => f.path) ?? []);
    const allPaths = new Set([...leftFiles, ...rightFiles]);
    const list = [...allPaths].map((path) => ({
      path,
      presence: (leftFiles.has(path) && rightFiles.has(path) ? 'both' : leftFiles.has(path) ? 'left' : 'right') as 'both' | 'left' | 'right',
    }));
    list.sort((a, b) => {
      const rank = (p: 'both' | 'left' | 'right') => (p === 'both' ? 0 : p === 'left' ? 1 : 2);
      return rank(a.presence) - rank(b.presence) || a.path.localeCompare(b.path);
    });
    return list;
  }, [effectiveLeft, effectiveRight, changesBySession]);

  const effectiveAbPath = useMemo(() => {
    if (!abFileList.length) return '';
    if (abPath && abFileList.some((item) => item.path === abPath)) return abPath;
    return abFileList[0].path;
  }, [abFileList, abPath]);

  useEffect(() => {
    if (!open || !abOpen || !effectiveLeft?.worktreePath || !effectiveRight?.worktreePath || !effectiveAbPath || !compareFileDiffRef.current) {
      setAbDiff(null);
      setAbError('');
      setAbLoading(false);
      return undefined;
    }
    const seq = (abSeqRef.current += 1);
    setAbLoading(true);
    setAbError('');
    void compareFileDiffRef.current(effectiveLeft.worktreePath, effectiveRight.worktreePath, effectiveAbPath)
      .then((diff) => {
        if (abSeqRef.current !== seq) return;
        setAbDiff(diff);
        setAbLoading(false);
      })
      .catch((err) => {
        if (abSeqRef.current !== seq) return;
        setAbDiff(null);
        setAbError(err instanceof Error ? err.message : String(err ?? t('sessions.compareAbDiffFailed')));
        setAbLoading(false);
      });
    return () => { abSeqRef.current += 1; };
  }, [open, abOpen, effectiveLeft?.worktreePath, effectiveRight?.worktreePath, effectiveAbPath, t]);

  if (!open || !group) return null;

  function handleAdopt(candidate: CompareCandidateRecord) {
    if (!group || !candidate.sessionId) return;
    const rejectedCandidateIds = group.candidates
      .filter((item) => item.id !== candidate.id)
      .map((item) => item.id);
    onAdoptCandidate({
      groupId: group.id,
      candidate,
      sessionId: candidate.sessionId,
      worktreePath: candidate.worktreePath,
      branch: candidate.branch,
      baseRef: group.baseRef,
      rejectedCandidateIds,
    });
  }

  async function closeAndRecheck(path: string, id: string) {
    const generation = checkGeneration.current;
    setCleaning(true);
    setCleanupError('');
    try {
      const latest = await onInspectWorktreeCleanup(path);
      if (generation !== checkGeneration.current) return;
      if (latest.managed && latest.worktreePath === path && latest.otherRunningSessions.length === 1
        && latest.otherRunningSessions[0] === id) await onCloseCandidate(id);
    } catch (error) {
      if (generation === checkGeneration.current) setCleanupError(String(error));
    } finally {
      if (generation === checkGeneration.current) {
        setCleaning(false);
        setCheckRevision(value => value + 1);
      }
    }
  }

  async function runCleanupTargets(targets: typeof cleanupPlan) {
    if (!group || !group.adoptedCandidateId || !targets.length) {
      setCleaning(false);
      setRetryingCandidateId(null);
      return;
    }
    const unconfirmedDirty = targets.find((item) => item.requiresForceConfirm && !confirmedDirtyIds.has(item.candidateId));
    if (unconfirmedDirty) {
      setCleanupError(t('sessions.compareCleanupConfirmNeeded', { name: unconfirmedDirty.label }));
      setCleaning(false);
      setRetryingCandidateId(null);
      return;
    }
    setCleaning(true);
    setCleanupError('');
    setCleanupFeedback('');
    const cleaned = new Set<string>();
    const failures: string[] = [];
    const nextFailedByCandidate: Record<string, string> = { ...failedCleanupByCandidate };
    const generation = checkGeneration.current;
    try {
      for (const item of targets) {
        delete nextFailedByCandidate[item.candidateId];
        const update = (inspection: WorktreeCleanupInspection | null) => {
          setInspections(prev => ({ ...prev, [item.candidateId]: inspection }));
          setConfirmedDirtyIds(prev => {
            const next = new Set(prev);
            next.delete(item.candidateId);
            return next;
          });
        };
        try {
          const latest = await onInspectWorktreeCleanup(item.worktreePath);
          if (generation !== checkGeneration.current) break;
          // Discard consent applies only to the exact inspection the user saw.
          if (!latest || JSON.stringify(latest) !== JSON.stringify(item.inspection)) {
            update(latest);
            const msg = t('sessions.compareCleanupChanged', { name: item.label });
            nextFailedByCandidate[item.candidateId] = msg;
            failures.push(msg);
            continue;
          }
          const report = await onCleanupWorktree(item.worktreePath, item.requiresForceConfirm);
          if (report.removed === true) {
            cleaned.add(item.candidateId);
          } else {
            const fresh = await onInspectWorktreeCleanup(item.worktreePath);
            if (generation !== checkGeneration.current) break;
            update(fresh);
            const msg = report.detail || t('sessions.compareCleanupChanged', { name: item.label });
            nextFailedByCandidate[item.candidateId] = msg;
            failures.push(msg);
          }
        } catch (err) {
          if (generation !== checkGeneration.current) break;
          update(null);
          const msg = err instanceof Error ? err.message : String(err);
          nextFailedByCandidate[item.candidateId] = msg;
          failures.push(`${item.label}: ${msg}`);
        }
        if (generation !== checkGeneration.current) break;
      }
      if (generation !== checkGeneration.current) {
        if (cleaned.size) onCandidatesCleaned(group.id, cleaned);
        return;
      }
      setFailedCleanupByCandidate(nextFailedByCandidate);
      if (cleaned.size > 0) {
        onCandidatesCleaned(group.id, cleaned);
        setCleanupFeedback(t('sessions.compareCleanupSucceeded', { count: cleaned.size }));
      }
      if (failures.length > 0) {
        setCleanupError(failures.join('; '));
      }
    } finally {
      setCleaning(false);
      setRetryingCandidateId(null);
    }
  }

  async function handleCleanupRejected() {
    if (!group || !group.adoptedCandidateId || cleaning) return;
    const targets = cleanupPlan.filter(
      (item) => selectedCleanupIds.has(item.candidateId) && !item.blockedReason,
    );
    await runCleanupTargets(targets);
  }

  async function handleRetrySingleCleanup(item: (typeof cleanupPlan)[number]) {
    if (!group || !group.adoptedCandidateId || cleaning || retryingCandidateId !== null) return;
    setRetryingCandidateId(item.candidateId);
    try {
      if (item.blockedReason === 'inspection_unavailable') {
        const generation = checkGeneration.current;
        try {
          const info = await onInspectWorktreeCleanup(item.worktreePath);
          if (generation !== checkGeneration.current) return;
          setInspections((prev) => ({ ...prev, [item.candidateId]: info }));
          setFailedCleanupByCandidate((prev) => {
            const next = { ...prev };
            delete next[item.candidateId];
            return next;
          });
        } catch (err) {
          if (generation === checkGeneration.current) {
            setFailedCleanupByCandidate((prev) => ({ ...prev, [item.candidateId]: err instanceof Error ? err.message : String(err) }));
          }
        }
        return;
      }
      await runCleanupTargets([item]);
    } finally {
      setRetryingCandidateId(null);
    }
  }

  const statusText = (status: string) => {
    switch (status) {
      case 'running': return t('sessions.compareStatusRunning');
      case 'needs_input': return t('sessions.compareStatusNeedsInput');
      case 'completed': return t('sessions.compareStatusCompleted');
      case 'failed': return t('sessions.compareStatusFailed');
      case 'unknown': return t('sessions.compareUnknown');
      case 'stopped': return t('sessions.compareStatusStopped');
      default: return t('sessions.compareStatusLaunching');
    }
  };

  const promptLong = group.prompt.length > 96 || group.prompt.includes('\n');
  const adoptedCandidate = group.adoptedCandidateId
    ? group.candidates.find((c) => c.id === group.adoptedCandidateId) ?? null
    : null;
  const broadcastCandidates = group.candidates.filter((item) =>
    Boolean(item.sessionId && !item.launchError && !item.cleanedUp),
  );

  async function handleBroadcastSubmit() {
    if (!onBroadcastFollowup || broadcastAttempt.current || !broadcastText.trim()) return;
    const targets = broadcastCandidates
      .filter((item) => broadcastSelectedIds.has(item.id))
      .map((item) => item.id);
    if (!targets.length) return;
    const attempt = Symbol();
    broadcastAttempt.current = attempt;
    setBroadcasting(true);
    setBroadcastStatus('');
    setBroadcastError('');
    try {
      const outcome = await onBroadcastFollowup(targets, broadcastText.trim());
      if (broadcastAttempt.current !== attempt) return;
      setBroadcastStatus([
        outcome.sent && t('sessions.compareBroadcastSent', { count: outcome.sent }),
        outcome.queued && t('sessions.compareBroadcastQueued', { count: outcome.queued }),
      ].filter(Boolean).join(' · '));
      if (outcome.failed.length > 0) {
        // Explicit retry keeps the text and only the definitely failed recipients.
        setBroadcastSelectedIds(new Set(outcome.failed.filter((item) => !item.uncertain).map((item) => item.id)));
        setBroadcastError(
          t('sessions.compareBroadcastPartialFail', {
            items: outcome.failed.map((f) => `${f.label}: ${f.reason}`).join(' · '),
          }),
        );
      } else if (outcome.sent + outcome.queued > 0) setBroadcastText('');
      else setBroadcastError(t('sessions.compareBroadcastSessionEnded'));
    } catch (err) {
      if (broadcastAttempt.current !== attempt) return;
      setBroadcastError(err instanceof Error ? err.message : String(err ?? t('sessions.compareBroadcastFailed')));
    } finally {
      if (broadcastAttempt.current === attempt) {
        broadcastAttempt.current = null;
        setBroadcasting(false);
      }
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className={styles.summaryDialog}
      aria-label={t('sessions.compareSummaryTitle')}
      data-compare-summary-drawer=""
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section className={styles.summaryDrawer}>
        <header className={styles.summaryHeader}>
          <div className={styles.summaryHeaderMeta}>
            <h3>{t('sessions.compareSummaryTitle')} · {group.title}</h3>
            <div className={styles.promptWrap}>
              <p
                className={styles.summaryPrompt}
                data-expanded={promptExpanded || undefined}
                title={promptExpanded ? undefined : group.prompt}
              >
                {group.prompt}
              </p>
              {promptLong && (
                <button
                  type="button"
                  className={styles.promptToggle}
                  data-compare-prompt-toggle=""
                  aria-expanded={promptExpanded}
                  onClick={() => setPromptExpanded((v) => !v)}
                >
                  {promptExpanded ? t('sessions.comparePromptCollapse') : t('sessions.comparePromptExpand')}
                </button>
              )}
            </div>
            <span className={styles.branchLine}>
              {t('sessions.compareBaseRef', { ref: group.baseRef })} · {t('sessions.compareCandidateCount', { count: group.candidates.length })}
            </span>
          </div>
          <div className={styles.cardActions}>
            <button type="button" className={styles.secondaryBtn} data-compare-open-grid="" onClick={() => { onFocusGrid(group); onClose(); }}>
              <Icon name="migration" size={12} />
              <span>{t('sessions.compareOpenInGrid')}</span>
            </button>
            <button ref={closeBtnRef} type="button" className={styles.secondaryBtn} data-compare-summary-close="" onClick={onClose}>
              <Icon name="close" size={12} />
              <span>{t('common.dialog.close')}</span>
            </button>
          </div>
        </header>

        <div className={styles.summaryBody}>
          {loadingChanges && (
            <div className={styles.panelSubtitle} role="status">{t('sessions.compareLoadingMetrics')}</div>
          )}

          <div className={styles.cardsGrid}>
            {metrics.map((metric) => {
              const { candidate } = metric;
              const adopted = group.adoptedCandidateId === candidate.id;
              const duration = <span data-compare-duration={candidate.finishedAt ?? 'live'}>
                {candidate.finishedAt != null || ['running', 'needs_input', 'launching'].includes(metric.status)
                  ? formatDuration(metric.durationMs) : t('sessions.compareTimeUnknown')}
              </span>;
              const snapshot = candidate.sessionId ? snapshotsById.get(candidate.sessionId) : null;
              const results = snapshot ? taskChanges(snapshot.timeline) : null;
              return (
                <article
                  key={candidate.id}
                  className={styles.candidateCard}
                  data-compare-summary-card={candidate.id}
                  data-adopted={adopted ? 'true' : undefined}
                >
                  <div className={styles.cardHead}>
                    <div className={styles.cardTitle}>
                      <ToolIcon toolId={candidate.toolId} size={15} />
                      <strong>{candidate.label}</strong>
                    </div>
                    <span className={styles.statusPill} data-status={metric.status}>
                      {adopted ? t('sessions.compareAdoptedBadge') : statusText(metric.status)}
                    </span>
                  </div>

                  {candidate.branch && (
                    <div className={styles.branchLine} title={candidate.worktreePath ?? undefined}>
                      {candidate.branch}
                    </div>
                  )}

                  {candidate.launchError ? (
                    <div className={styles.cleanupWarn}>{candidate.launchError} · {duration}</div>
                  ) : (
                    <div className={styles.statsRow}>
                      {loadingChanges && !metric.diffAvailable ? (
                        <span className={styles.statsSkeleton} data-compare-metrics-skeleton="" aria-hidden="true" />
                      ) : metric.diffAvailable ? <>
                        <span data-compare-files-count="">{t('sessions.compareFilesChanged', { count: metric.changedFiles })}</span>
                        <span className={styles.diffPlus}>+{metric.additions}</span>
                        <span className={styles.diffMinus}>-{metric.deletions}</span>
                      </> : <span>{t('sessions.compareDiffUnknown')}</span>}
                      {duration}
                      <span>{metric.tokensUsed != null ? t('sessions.compareTokensUsed', { count: metric.tokensUsed }) : t('sessions.compareUsageUnknown')}</span>
                      {metric.reportedCost && <span>{metric.reportedCost.amount.toFixed(4)} {metric.reportedCost.currency}</span>}
                      {results && !!results.commands && <span>{t('sessions.readCommands')} {results.commands}</span>}
                      {results && !!results.failures && <span className={styles.diffMinus}>{t('sessions.readErrors')} {results.failures}</span>}
                    </div>
                  )}

                  <div className={styles.cardActions}>
                    <button
                      type="button"
                      className={styles.secondaryBtn}
                      data-compare-inspect-diff={candidate.id}
                      disabled={!candidate.sessionId}
                      onClick={() => { if (candidate.sessionId) { onInspectDiff(candidate.sessionId); onClose(); } }}
                    >
                      <Icon name="gitCompare" size={12} />
                      <span>{t('sessions.compareInspectDiff')}</span>
                    </button>
                    <button
                      type="button"
                      className={styles.primaryBtn}
                      data-compare-adopt={candidate.id}
                      disabled={cleaning || !candidate.sessionId || Boolean(candidate.launchError)}
                      onClick={() => handleAdopt(candidate)}
                    >
                      <Icon name="check" size={12} />
                      <span>{adopted ? t('sessions.compareAdoptedAction') : t('sessions.compareAdoptAction')}</span>
                    </button>
                  </div>
                </article>
              );
            })}
          </div>

          {onBroadcastFollowup && broadcastCandidates.length > 0 && (
            <section className={styles.broadcastSection} data-compare-broadcast="">
              <div className={styles.broadcastHead}>
                <h4>{t('sessions.compareBroadcastTitle')}</h4>
                <div className={styles.broadcastTargets}>
                  {broadcastCandidates.map((cand) => {
                    const checked = broadcastSelectedIds.has(cand.id);
                    return (
                      <label key={cand.id} className={styles.broadcastTargetCheck}>
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={broadcasting}
                          data-compare-broadcast-target={cand.id}
                          onChange={(event) => {
                            setBroadcastSelectedIds((prev) => {
                              const next = new Set(prev);
                              if (event.target.checked) next.add(cand.id);
                              else next.delete(cand.id);
                              return next;
                            });
                          }}
                        />
                        <span>{cand.label}</span>
                      </label>
                    );
                  })}
                </div>
              </div>
              <div className={styles.broadcastRow}>
                <input
                  type="text"
                  className={styles.broadcastInput}
                  data-compare-broadcast-input=""
                  value={broadcastText}
                  disabled={broadcasting}
                  placeholder={t('sessions.compareBroadcastPlaceholder')}
                  aria-label={t('sessions.compareBroadcastTitle')}
                  onChange={(event) => setBroadcastText(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      void handleBroadcastSubmit();
                    }
                  }}
                />
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  data-compare-broadcast-send=""
                  disabled={broadcasting || !broadcastText.trim() || !broadcastCandidates.some((c) => broadcastSelectedIds.has(c.id))}
                  onClick={() => void handleBroadcastSubmit()}
                >
                  <Icon name="arrowUp" size={12} />
                  <span>{broadcasting ? t('sessions.compareBroadcasting') : t('sessions.compareBroadcastSend')}</span>
                </button>
              </div>
              {broadcastStatus && <div className={styles.cleanupDone} role="status" data-compare-broadcast-status="">{broadcastStatus}</div>}
              {broadcastError && <div className={styles.cleanupItemError} role="alert" data-compare-broadcast-error="">{broadcastError}</div>}
            </section>
          )}

          {adoptedCandidate && (
            <section className={styles.adoptedChain} data-compare-adopted-chain="">
              <div className={styles.adoptedChainCopy}>
                <strong>{t('sessions.compareAdoptedNextTitle', { label: adoptedCandidate.label })}</strong>
                <span>{t('sessions.compareAdoptedNextHint')}</span>
              </div>
              <div className={styles.adoptedChainActions}>
                {adoptedCandidate.sessionId && onReviewAdoptedTwiglane && (
                  <button
                    type="button"
                    className={styles.primaryBtn}
                    data-compare-adopted-twiglane=""
                    onClick={() => {
                      onReviewAdoptedTwiglane(adoptedCandidate.sessionId!);
                      onClose();
                    }}
                  >
                    <Icon name="arrowUpRight" size={12} />
                    <span>{t('sessions.compareAdoptedTwiglane')}</span>
                  </button>
                )}
                {cleanupPlan.length > 0 && (
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    data-compare-adopted-jump-cleanup=""
                    onClick={() => cleanupSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })}
                  >
                    <Icon name="trash" size={12} />
                    <span>{t('sessions.compareAdoptedCleanup', { count: cleanupPlan.length })}</span>
                  </button>
                )}
              </div>
            </section>
          )}

          {comparableCandidates.length >= 2 && onCompareFileDiff && (
            <section className={styles.abSection} data-compare-ab-section="">
              <div className={styles.abHeader}>
                <div className={styles.abTitleGroup}>
                  <Icon name="gitCompare" size={13} />
                  <h4>{t('sessions.compareAbTitle')}</h4>
                </div>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  data-compare-ab-toggle=""
                  aria-expanded={abOpen}
                  onClick={() => setAbOpen((value) => !value)}
                >
                  <Icon name={abOpen ? 'chevronDown' : 'chevronRight'} size={12} />
                  <span>{abOpen ? t('sessions.compareAbHide') : t('sessions.compareAbShow')}</span>
                </button>
              </div>
              {abOpen && effectiveLeft && effectiveRight && (
                <div className={styles.abBody} data-compare-ab-body="">
                  <div className={styles.abSelectors}>
                    <label className={styles.abSelectField}>
                      <span>{t('sessions.compareAbLeft')}</span>
                      <select
                        className={styles.abSelect}
                        data-compare-ab-left=""
                        value={effectiveLeft.id}
                        onChange={(event) => setAbLeftId(event.target.value)}
                      >
                        {comparableCandidates.map((cand) => (
                          <option key={cand.id} value={cand.id}>{cand.label}</option>
                        ))}
                      </select>
                    </label>
                    <span className={styles.abVs}>vs</span>
                    <label className={styles.abSelectField}>
                      <span>{t('sessions.compareAbRight')}</span>
                      <select
                        className={styles.abSelect}
                        data-compare-ab-right=""
                        value={effectiveRight.id}
                        onChange={(event) => setAbRightId(event.target.value)}
                      >
                        {comparableCandidates.filter((cand) => cand.id !== effectiveLeft.id).map((cand) => (
                          <option key={cand.id} value={cand.id}>{cand.label}</option>
                        ))}
                      </select>
                    </label>
                  </div>

                  {abFileList.length === 0 ? (
                    <p className={styles.panelSubtitle} data-compare-ab-empty="">{t('sessions.compareAbNoFiles')}</p>
                  ) : (
                    <>
                      <div className={styles.abFileChips} role="tablist" aria-label={t('sessions.compareAbFilesLabel')}>
                        {abFileList.map((file) => (
                          <button
                            key={file.path}
                            type="button"
                            role="tab"
                            aria-selected={effectiveAbPath === file.path}
                            className={styles.abFileChip}
                            data-compare-ab-file={file.path}
                            data-presence={file.presence}
                            data-selected={effectiveAbPath === file.path ? 'true' : undefined}
                            onClick={() => setAbPath(file.path)}
                          >
                            <span className={styles.abFilePath}>{file.path}</span>
                            <span className={styles.abPresenceTag}>
                              {file.presence === 'both'
                                ? t('sessions.compareAbPresenceBoth')
                                : file.presence === 'left'
                                  ? t('sessions.compareAbPresenceLeft')
                                  : t('sessions.compareAbPresenceRight')}
                            </span>
                          </button>
                        ))}
                      </div>
                      {abLoading && <div className={styles.panelSubtitle} role="status">{t('sessions.compareAbLoading')}</div>}
                      {abError && <div className={styles.cleanupItemError} role="alert" data-compare-ab-error="">{abError}</div>}
                      {!abLoading && !abError && abDiff && (
                        abDiff.isBinary ? (
                          <div className={styles.panelSubtitle}>{t('sessions.acpDiffBinary', { path: abDiff.path })}</div>
                        ) : (abDiff.oldText ?? '') === abDiff.newText ? (
                          <div className={styles.panelSubtitle} data-compare-ab-identical="">{t('sessions.compareAbIdentical')}</div>
                        ) : (
                          <div className={styles.abDiffWrap} data-compare-ab-diff="">
                            <AcpDiff
                              path={abDiff.path}
                              oldText={abDiff.oldText}
                              newText={abDiff.newText}
                              truncated={abDiff.truncated}
                              label={`${effectiveLeft.label} → ${effectiveRight.label} · ${abDiff.path}`}
                              open
                              embedded
                            />
                          </div>
                        )
                      )}
                    </>
                  )}
                </div>
              )}
            </section>
          )}

          {cleanupFeedback && cleanupPlan.length === 0 && (
            <div className={styles.cleanupSection} data-compare-cleanup-section="">
              <div className={styles.cleanupDone} role="status" data-compare-cleanup-done="">{cleanupFeedback}</div>
            </div>
          )}

          {group.adoptedCandidateId && cleanupPlan.length > 0 && (
            <section ref={cleanupSectionRef} className={styles.cleanupSection} data-compare-cleanup-section="">
              <h4>{t('sessions.compareCleanupTitle')}</h4>
              <div className={styles.panelSubtitle}>{t('sessions.compareCleanupDesc')}</div>
              {cleanupPlan.map((item) => {
                const checked = selectedCleanupIds.has(item.candidateId);
                const dirtyConfirmed = confirmedDirtyIds.has(item.candidateId);
                const itemFailure = failedCleanupByCandidate[item.candidateId];
                const canRetryRow = Boolean(itemFailure)
                  || (item.blockedReason === 'inspection_unavailable' && item.candidateId in inspections);
                return (
                  <div key={item.candidateId} className={styles.cleanupRow} data-compare-cleanup-row={item.candidateId}>
                    <div className={styles.cleanupRowBody}>
                      <label className={styles.cleanupCheckLabel} data-disabled={Boolean(item.blockedReason) || undefined}>
                        <input
                          type="checkbox"
                          checked={checked && !item.blockedReason}
                          disabled={Boolean(item.blockedReason) || cleaning}
                          onChange={(event) => {
                            setSelectedCleanupIds((prev) => {
                              const next = new Set(prev);
                              if (event.target.checked) next.add(item.candidateId);
                              else next.delete(item.candidateId);
                              return next;
                            });
                          }}
                        />
                        <strong>{item.label}</strong>
                        {item.branch && <span className={styles.branchLine}>({item.branch})</span>}
                      </label>
                      {item.blockedReason && (
                        <div className={styles.cleanupWarn}>
                          {item.blockedReason === 'inspection_unavailable'
                            ? t(item.candidateId in inspections ? 'sessions.compareCheckFailed' : 'sessions.compareChecking')
                            : t('sessions.compareCleanupBlocked')}
                          {item.blockedReason === 'other_sessions_running' && item.sessionId &&
                            item.inspection?.otherRunningSessions.length === 1 && item.inspection.otherRunningSessions[0] === item.sessionId &&
                            <button type="button" className={styles.secondaryBtn} disabled={cleaning}
                              data-compare-close-session={item.sessionId}
                              onClick={() => void closeAndRecheck(item.worktreePath, item.sessionId!)}>
                              {t('sessions.compareCloseSession')}
                            </button>}
                        </div>
                      )}
                      {item.requiresForceConfirm && !item.blockedReason && (
                        <div className={styles.cleanupWarn}>
                          <div>
                            {t('sessions.compareCleanupDirtyWarn', {
                              dirty: item.inspection?.dirtyFiles.length ?? 0,
                              unmerged: item.inspection?.unmergedCommits.length ?? 0,
                            })}
                          </div>
                          {item.inspection && <div>{[...item.inspection.dirtyFiles, ...item.inspection.unmergedCommits].join(' · ')}</div>}
                          {checked && (
                            <label className={styles.cleanupConfirmLabel}>
                              <input
                                type="checkbox"
                                data-compare-confirm-dirty={item.candidateId}
                                checked={dirtyConfirmed}
                                disabled={cleaning}
                                onChange={(event) => {
                                  setConfirmedDirtyIds((prev) => {
                                    const next = new Set(prev);
                                    if (event.target.checked) next.add(item.candidateId);
                                    else next.delete(item.candidateId);
                                    return next;
                                  });
                                }}
                              />
                              <span>{t('sessions.compareCleanupConfirmDirty')}</span>
                            </label>
                          )}
                        </div>
                      )}
                      {itemFailure && (
                        <div className={styles.cleanupItemError} role="alert" data-compare-cleanup-item-error={item.candidateId}>
                          <span>{itemFailure}</span>
                        </div>
                      )}
                    </div>
                    {canRetryRow && (
                      <button
                        type="button"
                        className={styles.secondaryBtn}
                        data-compare-cleanup-retry={item.candidateId}
                        disabled={cleaning || retryingCandidateId === item.candidateId}
                        onClick={() => void handleRetrySingleCleanup(item)}
                      >
                        <Icon name="refresh" size={11} />
                        <span>{t('sessions.acpDiffErrorRetry')}</span>
                      </button>
                    )}
                  </div>
                );
              })}

              {cleanupError && <div className={styles.cleanupWarn} role="alert" data-compare-cleanup-error="">{cleanupError}</div>}
              {cleanupFeedback && <div className={styles.cleanupDone} role="status" data-compare-cleanup-done="">{cleanupFeedback}</div>}

              <div className={styles.cleanupFooter}>
                <button type="button" className={styles.secondaryBtn} disabled={cleaning} data-compare-check-again=""
                  onClick={() => { setCleanupError(''); setFailedCleanupByCandidate({}); setCheckRevision(value => value + 1); }}>
                  {t('sessions.compareRecheck')}
                </button>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  data-compare-cleanup-submit=""
                  disabled={cleaning || !cleanupPlan.some(item => !item.blockedReason && selectedCleanupIds.has(item.candidateId))}
                  onClick={() => void handleCleanupRejected()}
                >
                  <Icon name="trash" size={12} />
                  <span>{cleaning ? t('sessions.compareCleaning') : t('sessions.compareCleanupSelected')}</span>
                </button>
              </div>
            </section>
          )}
        </div>
      </section>
    </dialog>
  );
}
