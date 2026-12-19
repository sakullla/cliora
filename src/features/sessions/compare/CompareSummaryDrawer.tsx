import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { ToolIcon } from '../../../components/ToolIcon';
import type { AcpSessionSnapshot, AcpWorktreeChanges } from '../../../types/acp';
import type { WorkbenchSession, WorktreeCleanupInspection, WorktreeCleanupReport } from '../../../types/launch';
import {
  computeCandidateMetrics,
  planRejectedWorktreeCleanup,
  type CompareAdoptHandoff,
  type CompareCandidateRecord,
  type CompareGroup,
} from './compareGroupModel';
import { taskChanges } from '../taskCenterModel';
import type { AcpStore } from '../acpStore';
import { VerificationSummary } from '../VerificationSummary';
import styles from './Compare.module.css';

export type CompareSummaryDrawerProps = {
  open: boolean;
  group: CompareGroup | null;
  sessionsById: ReadonlyMap<string, WorkbenchSession>;
  snapshotsById: ReadonlyMap<string, AcpSessionSnapshot>;
  store: AcpStore;
  onLocateCheck: (sessionId: string, itemId: string) => void;
  onFetchChanges: (sessionId: string) => Promise<AcpWorktreeChanges | null>;
  onInspectWorktreeCleanup: (worktreePath: string) => Promise<WorktreeCleanupInspection>;
  onCloseCandidate: (sessionId: string) => Promise<void>;
  onCleanupWorktree: (worktreePath: string, confirm: boolean) => Promise<WorktreeCleanupReport>;
  onInspectDiff: (sessionId: string) => void;
  onFocusGrid: (group: CompareGroup) => void;
  /** Clean handoff hook to adopt a candidate (and hand off to R1 Git merge/commit/PR). */
  onAdoptCandidate: (handoff: CompareAdoptHandoff) => void;
  onCandidatesCleaned: (groupId: string, candidateIds: ReadonlySet<string>) => void;
  onClose: () => void;
};

// A terminal exit does not necessarily change the workbench's rail summary.
function CandidateChecks({ store, sessionId, onLocate }: {
  store: AcpStore;
  sessionId: string;
  onLocate: (itemId: string) => void;
}) {
  const subscribe = useCallback((notify: () => void) => store.subscribe(sessionId, notify), [store, sessionId]);
  const snapshot = useSyncExternalStore(subscribe, () => store.get(sessionId)?.snapshot);
  return <VerificationSummary snapshot={snapshot} onLocate={onLocate} />;
}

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
  snapshotsById,
  store,
  onLocateCheck,
  onFetchChanges,
  onInspectWorktreeCleanup,
  onCloseCandidate,
  onCleanupWorktree,
  onInspectDiff,
  onFocusGrid,
  onAdoptCandidate,
  onCandidatesCleaned,
  onClose,
}: CompareSummaryDrawerProps) {
  const { t } = useTranslation();
  const [changesBySession, setChangesBySession] = useState<Record<string, AcpWorktreeChanges | null>>({});
  const [loadingChanges, setLoadingChanges] = useState(false);
  const [inspections, setInspections] = useState<Record<string, WorktreeCleanupInspection | null>>({});
  const [selectedCleanupIds, setSelectedCleanupIds] = useState<Set<string>>(() => new Set());
  const [confirmedDirtyIds, setConfirmedDirtyIds] = useState<Set<string>>(() => new Set());
  const [cleaning, setCleaning] = useState(false);
  const [checkRevision, setCheckRevision] = useState(0);
  const checkGeneration = useRef(0);
  const [cleanupFeedback, setCleanupFeedback] = useState('');
  const [cleanupError, setCleanupError] = useState('');

  const fetchChangesRef = useRef(onFetchChanges);
  fetchChangesRef.current = onFetchChanges;
  const inspectCleanupRef = useRef(onInspectWorktreeCleanup);
  inspectCleanupRef.current = onInspectWorktreeCleanup;
  const groupId = group?.id ?? null;
  const adoptedCandidateId = group?.adoptedCandidateId ?? null;
  const candidateKey = JSON.stringify(group?.candidates.map(item => [item.id, item.sessionId, item.worktreePath, item.cleanedUp]));

  useEffect(() => {
    if (!open || !groupId) return undefined;
    setCleanupFeedback('');
    setCleanupError('');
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
    if (!open || !group || !adoptedCandidateId) return undefined;
    let cancelled = false;
    setInspections({});
    setCleaning(false);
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
      if (generation === checkGeneration.current) setCheckRevision(value => value + 1);
    }
  }

  async function handleCleanupRejected() {
    if (!group || !group.adoptedCandidateId || cleaning) return;
    const targets = cleanupPlan.filter(
      (item) => selectedCleanupIds.has(item.candidateId) && !item.blockedReason,
    );
    if (!targets.length) return;
    // Refuse to force-clean dirty/unmerged worktrees unless explicitly confirmed.
    const unconfirmedDirty = targets.find((item) => item.requiresForceConfirm && !confirmedDirtyIds.has(item.candidateId));
    if (unconfirmedDirty) {
      setCleanupError(t('sessions.compareCleanupConfirmNeeded', { name: unconfirmedDirty.label }));
      return;
    }
    setCleaning(true);
    setCleanupError('');
    setCleanupFeedback('');
    const cleaned = new Set<string>();
    const failures: string[] = [];
    const generation = checkGeneration.current;
    for (const item of targets) {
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
          failures.push(t('sessions.compareCleanupChanged', { name: item.label }));
          continue;
        }
        const report = await onCleanupWorktree(item.worktreePath, item.requiresForceConfirm);
        if (report.removed === true) cleaned.add(item.candidateId);
        else {
          const fresh = await onInspectWorktreeCleanup(item.worktreePath);
          if (generation !== checkGeneration.current) break;
          update(fresh);
          failures.push(report.detail || t('sessions.compareCleanupChanged', { name: item.label }));
        }
      } catch (err) {
        if (generation !== checkGeneration.current) break;
        update(null);
        failures.push(`${item.label}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (generation !== checkGeneration.current) break;
    }
    if (generation !== checkGeneration.current) {
      if (cleaned.size) onCandidatesCleaned(group.id, cleaned);
      return;
    }
    if (cleaned.size > 0) {
      onCandidatesCleaned(group.id, cleaned);
      setCleanupFeedback(t('sessions.compareCleanupSucceeded', { count: cleaned.size }));
    }
    if (failures.length > 0) {
      setCleanupError(failures.join('; '));
    }
    setCleaning(false);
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

  return (
    <div
      className={styles.drawerBackdrop}
      role="presentation"
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <section
        className={styles.summaryDrawer}
        role="dialog"
        aria-modal="true"
        aria-label={t('sessions.compareSummaryTitle')}
        data-compare-summary-drawer=""
      >
        <header className={styles.summaryHeader}>
          <div className={styles.summaryHeaderMeta}>
            <h3>{t('sessions.compareSummaryTitle')} · {group.title}</h3>
            <p className={styles.summaryPrompt} title={group.prompt}>{group.prompt}</p>
            <span className={styles.branchLine}>
              {t('sessions.compareBaseRef', { ref: group.baseRef })} · {t('sessions.compareCandidateCount', { count: group.candidates.length })}
            </span>
          </div>
          <div className={styles.cardActions}>
            <button type="button" className={styles.secondaryBtn} data-compare-open-grid="" onClick={() => { onFocusGrid(group); onClose(); }}>
              <Icon name="migration" size={12} />
              <span>{t('sessions.compareOpenInGrid')}</span>
            </button>
            <button type="button" className={styles.secondaryBtn} data-compare-summary-close="" onClick={onClose}>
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
                      {metric.diffAvailable ? <>
                        <span data-compare-files-count="">{t('sessions.compareFilesChanged', { count: metric.changedFiles })}</span>
                        <span className={styles.diffPlus}>+{metric.additions}</span>
                        <span className={styles.diffMinus}>-{metric.deletions}</span>
                      </> : !loadingChanges && <span>{t('sessions.compareDiffUnknown')}</span>}
                      {duration}
                      <span>{metric.tokensUsed != null ? t('sessions.compareTokensUsed', { count: metric.tokensUsed }) : t('sessions.compareUsageUnknown')}</span>
                      {metric.reportedCost && <span>{metric.reportedCost.amount.toFixed(4)} {metric.reportedCost.currency}</span>}
                      {results && !!results.commands && <span>{t('sessions.readCommands')} {results.commands}</span>}
                      {results && !!results.failures && <span className={styles.diffMinus}>{t('sessions.readErrors')} {results.failures}</span>}
                    </div>
                  )}

                  {candidate.sessionId && !candidate.launchError && <CandidateChecks store={store}
                    sessionId={candidate.sessionId} onLocate={itemId => {
                      if (candidate.sessionId) onLocateCheck(candidate.sessionId, itemId);
                      onClose();
                    }} />}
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

          {cleanupFeedback && cleanupPlan.length === 0 && (
            <div className={styles.cleanupSection} data-compare-cleanup-section="">
              <div className={styles.cleanupDone} role="status" data-compare-cleanup-done="">{cleanupFeedback}</div>
            </div>
          )}

          {group.adoptedCandidateId && cleanupPlan.length > 0 && (
            <section className={styles.cleanupSection} data-compare-cleanup-section="">
              <h4>{t('sessions.compareCleanupTitle')}</h4>
              <div className={styles.panelSubtitle}>{t('sessions.compareCleanupDesc')}</div>
              {cleanupPlan.map((item) => {
                const checked = selectedCleanupIds.has(item.candidateId);
                const dirtyConfirmed = confirmedDirtyIds.has(item.candidateId);
                return (
                  <div key={item.candidateId} className={styles.cleanupRow} data-compare-cleanup-row={item.candidateId}>
                    <div>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: item.blockedReason ? 'not-allowed' : 'pointer' }}>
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
                            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, marginTop: 4 }}>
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
                    </div>
                  </div>
                );
              })}

              {cleanupError && <div className={styles.cleanupWarn} role="alert" data-compare-cleanup-error="">{cleanupError}</div>}
              {cleanupFeedback && <div className={styles.cleanupDone} role="status" data-compare-cleanup-done="">{cleanupFeedback}</div>}

              <div>
                <button type="button" className={styles.secondaryBtn} disabled={cleaning} data-compare-check-again=""
                  onClick={() => { setCleanupError(''); setCheckRevision(value => value + 1); }}>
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
    </div>
  );
}
