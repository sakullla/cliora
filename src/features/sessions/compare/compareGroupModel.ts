import type { AcpSessionSnapshot, AcpWorktreeChanges } from '../../../types/acp';
import type { LaunchMode, WorktreeCleanupInspection } from '../../../types/launch';
import type { WorkbenchGridTopology } from '../grid/workbenchGridModel.ts';

/**
 * Pure data model for Multi-Agent Same-Prompt Parallel Worktree Compare (R13).
 *
 * A Compare Group launches 2–4 isolated Git Worktree candidates from the exact same
 * base ref with the same prompt, opens them simultaneously in the R10 2–4 pane grid,
 * aggregates per-candidate diff/status/duration/usage metrics, and supports 1-click
 * adoption (with a clean handoff hook to R1 Git delivery) plus safe cleanup of
 * rejected Worktrees.
 */

export const COMPARE_MIN_CANDIDATES = 2;
export const COMPARE_MAX_CANDIDATES = 4;
export const COMPARE_GROUPS_STORAGE_KEY = 'cliora:workbench-compare-groups-v1';

export type CompareCandidateSpec = {
  id: string;
  toolId: string;
  label: string;
  /** Optional preselected model value (applied as `initialSettings`). */
  model?: string;
  /** Optional saved preset id/name. */
  presetName?: string;
  mode: LaunchMode;
  interaction: 'acp' | 'terminal';
};

export type CompareCandidateStatus = 'launching' | 'running' | 'needs_input' | 'completed' | 'failed' | 'stopped' | 'unknown';

export type CompareCandidateRecord = {
  id: string;
  label: string;
  toolId: string;
  model?: string;
  presetName?: string;
  mode: LaunchMode;
  interaction: 'acp' | 'terminal';
  sessionId: string | null;
  worktreePath: string | null;
  branch: string | null;
  launchError: string | null;
  startedAt: number;
  finishedAt: number | null;
  cleanedUp?: boolean;
};

export type CompareGroup = {
  id: string;
  title: string;
  prompt: string;
  repositoryRoot: string;
  baseRef: string;
  baseCommit: string | null;
  createdAt: number;
  adoptedCandidateId: string | null;
  candidates: CompareCandidateRecord[];
};

export type CompareEligibility =
  | { allowed: true }
  | { allowed: false; reason: 'remote_target' | 'not_git_repo' | 'base_unavailable' | 'no_tools' };

export type CompareCandidateMetrics = {
  candidate: CompareCandidateRecord;
  status: CompareCandidateStatus;
  changedFiles: number;
  additions: number;
  deletions: number;
  durationMs: number;
  tokensUsed: number | null;
  costUsd: number | null;
  reportedCost: { amount: number; currency: string } | null;
  diffAvailable: boolean;
};

export type CompareAdoptHandoff = {
  groupId: string;
  candidate: CompareCandidateRecord;
  sessionId: string;
  worktreePath: string | null;
  branch: string | null;
  baseRef: string;
  rejectedCandidateIds: string[];
};

export type RejectedCleanupPlanItem = {
  candidateId: string;
  label: string;
  sessionId: string | null;
  worktreePath: string;
  branch: string | null;
  inspection: WorktreeCleanupInspection | null;
  requiresForceConfirm: boolean;
  blockedReason: string | null;
};

/** Validates whether parallel Worktree compare is allowed for the current workspace target. */
export function evaluateCompareEligibility(options: {
  isRemote: boolean;
  isGitRepo: boolean;
  baseAvailable: boolean;
  availableToolCount: number;
}): CompareEligibility {
  if (options.isRemote) return { allowed: false, reason: 'remote_target' };
  if (!options.isGitRepo) return { allowed: false, reason: 'not_git_repo' };
  if (!options.baseAvailable) return { allowed: false, reason: 'base_unavailable' };
  if (options.availableToolCount < 1) return { allowed: false, reason: 'no_tools' };
  return { allowed: true };
}

/** Validates candidate list and prompt before launching a Compare Group. */
export function validateCompareLaunch(
  prompt: string,
  candidates: readonly CompareCandidateSpec[],
): { valid: true } | { valid: false; reason: 'empty_prompt' | 'too_few_candidates' | 'too_many_candidates' | 'missing_tool' } {
  if (!prompt.trim()) return { valid: false, reason: 'empty_prompt' };
  if (candidates.length < COMPARE_MIN_CANDIDATES) return { valid: false, reason: 'too_few_candidates' };
  if (candidates.length > COMPARE_MAX_CANDIDATES) return { valid: false, reason: 'too_many_candidates' };
  if (candidates.some((item) => !item.toolId.trim())) return { valid: false, reason: 'missing_tool' };
  return { valid: true };
}

/** Picks the ideal R10 grid topology for N launched compare candidates. */
export function compareGridTopology(candidateCount: number): WorkbenchGridTopology {
  if (candidateCount <= 1) return '1';
  if (candidateCount === 2) return '2h';
  if (candidateCount === 3) return '3c';
  return '4g';
}

/** Short human-readable title derived from the shared compare prompt. */
export function buildCompareGroupTitle(prompt: string, fallback = 'Compare'): string {
  const firstLine = prompt.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? '';
  if (!firstLine) return fallback;
  return firstLine.length > 48 ? `${firstLine.slice(0, 47)}…` : firstLine;
}

/** Computes unified comparison metrics for one candidate from its live snapshot and Git diff stats. */
export function computeCandidateMetrics(
  candidate: CompareCandidateRecord,
  options: {
    snapshot?: Pick<AcpSessionSnapshot, 'state' | 'pending' | 'lastTurnReason' | 'endReason' | 'info'> | null;
    running?: boolean;
    exitCode?: number | null;
    changes?: AcpWorktreeChanges | null;
    nowMs?: number;
  },
): CompareCandidateMetrics {
  const now = options.nowMs ?? Date.now();
  let status: CompareCandidateStatus = 'launching';
  if (candidate.launchError) {
    status = 'failed';
  } else if (options.snapshot) {
    const snap = options.snapshot;
    if (snap.state === 'failed' || snap.endReason === 'failed' || snap.lastTurnReason === 'failed') {
      status = 'failed';
    } else if (snap.state === 'waiting_permission' || snap.pending.length > 0 || snap.state === 'auth_required') {
      status = 'needs_input';
    } else if (snap.state === 'running' || snap.state === 'starting' || snap.state === 'stopping') {
      status = 'running';
    } else if (snap.state === 'closed') {
      status = snap.lastTurnReason === 'end_turn' ? 'completed' : 'stopped';
    } else if (snap.state === 'ready') {
      status = snap.lastTurnReason === 'end_turn' ? 'completed' : snap.lastTurnReason === 'cancelled' ? 'stopped' : 'unknown';
    }
  } else if (candidate.sessionId) {
    if (options.running) status = 'running';
    else if (options.exitCode != null && options.exitCode !== 0) status = 'failed';
    else status = options.exitCode === 0 ? 'completed' : 'unknown';
  }

  const files = options.changes?.available ? options.changes.files : [];
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    if (typeof file.additions === 'number' && Number.isFinite(file.additions)) additions += file.additions;
    if (typeof file.deletions === 'number' && Number.isFinite(file.deletions)) deletions += file.deletions;
  }

  const endMs = candidate.finishedAt ?? now;
  const durationMs = Math.max(0, endMs - candidate.startedAt);
  const usage = options.snapshot?.info?.usage ?? null;
  const tokensUsed = usage && typeof usage.used === 'number' ? usage.used : null;
  const reportedCost = usage?.cost && Number.isFinite(usage.cost.amount) && usage.cost.currency?.trim() ? usage.cost : null;
  const costUsd = reportedCost?.currency.toUpperCase() === 'USD' ? reportedCost.amount : null;

  return {
    candidate,
    status,
    changedFiles: files.length,
    additions,
    deletions,
    durationMs,
    tokensUsed,
    costUsd,
    reportedCost,
    diffAvailable: Boolean(options.changes?.available),
  };
}

/** Deleting `path` would delete `kept` too. Case is ignored: it can only block more. */
function coversPath(path: string, kept: string): boolean {
  const [outer, inner] = [path, kept].map((value) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase());
  return inner === outer || inner.startsWith(outer + '/');
}

/**
 * Plans safe cleanup for rejected candidates in a Compare Group.
 * NEVER includes the adopted candidate or any candidate without a worktree path.
 */
export function planRejectedWorktreeCleanup(
  group: CompareGroup,
  adoptedCandidateId: string,
  inspections: Readonly<Record<string, WorktreeCleanupInspection | null | undefined>>,
  selectedCandidateIds?: ReadonlySet<string>,
): RejectedCleanupPlanItem[] {
  const items: RejectedCleanupPlanItem[] = [];
  const adoptedPath = group.candidates.find((item) => item.id === adoptedCandidateId)?.worktreePath;
  for (const candidate of group.candidates) {
    if (candidate.id === adoptedCandidateId) continue;
    if (candidate.cleanedUp) continue;
    if (selectedCandidateIds && !selectedCandidateIds.has(candidate.id)) continue;
    if (!candidate.worktreePath) continue;

    const inspection = inspections[candidate.id] ?? null;
    let requiresForceConfirm = false;
    let blockedReason: string | null = null;

    if (adoptedPath && coversPath(candidate.worktreePath, adoptedPath)) {
      blockedReason = 'adopted_worktree';
    } else if (!inspection || inspection.worktreePath !== candidate.worktreePath
      || !Array.isArray(inspection.otherRunningSessions) || !Array.isArray(inspection.dirtyFiles)
      || !Array.isArray(inspection.unmergedCommits) || typeof inspection.cleanAndMerged !== 'boolean') {
      blockedReason = 'inspection_unavailable';
    } else {
      if (inspection.managed !== true) {
        blockedReason = 'unmanaged_worktree';
      } else if (inspection.otherRunningSessions.length > 0) {
        blockedReason = 'other_sessions_running';
      } else if (!inspection.cleanAndMerged || inspection.dirtyFiles.length > 0 || inspection.unmergedCommits.length > 0) {
        requiresForceConfirm = true;
      }
    }

    items.push({
      candidateId: candidate.id,
      label: candidate.label,
      sessionId: candidate.sessionId,
      worktreePath: candidate.worktreePath,
      branch: candidate.branch,
      inspection,
      requiresForceConfirm,
      blockedReason,
    });
  }
  return items;
}

/** Record a first observed end once, never substitute the time a drawer was reopened. */
export function finishCompareCandidates(groups: CompareGroup[], finished: ReadonlyMap<string, number>): CompareGroup[] {
  let changed = false;
  const next = groups.map(group => {
    let updated = false;
    const candidates = group.candidates.map(candidate => {
      if (!candidate.sessionId || candidate.finishedAt != null) return candidate;
      const ended = finished.get(candidate.sessionId);
      if (ended == null || ended < candidate.startedAt) return candidate;
      changed = updated = true;
      return { ...candidate, finishedAt: ended };
    });
    return updated ? { ...group, candidates } : group;
  });
  return changed ? next : groups;
}

/** Marks one candidate as adopted inside a group list. */
export function markCompareCandidateAdopted(
  groups: readonly CompareGroup[],
  groupId: string,
  candidateId: string,
): CompareGroup[] {
  return groups.map((group) =>
    group.id === groupId ? { ...group, adoptedCandidateId: candidateId } : group,
  );
}

/** Marks specific candidates' worktrees as cleaned up. */
export function markCompareCandidatesCleaned(
  groups: readonly CompareGroup[],
  groupId: string,
  cleanedCandidateIds: ReadonlySet<string>,
): CompareGroup[] {
  return groups.map((group) => {
    if (group.id !== groupId) return group;
    return {
      ...group,
      candidates: group.candidates.map((candidate) =>
        cleanedCandidateIds.has(candidate.id) ? { ...candidate, cleanedUp: true } : candidate,
      ),
    };
  });
}

/** Remaps candidate session IDs after `workbench_restore`. */
export function remapCompareGroupSessionIds(
  groups: readonly CompareGroup[],
  restored: Record<string, string>,
): CompareGroup[] {
  if (!groups.length || !Object.keys(restored).length) return [...groups];
  let anyChanged = false;
  const next = groups.map((group) => {
    let groupChanged = false;
    const candidates = group.candidates.map((candidate) => {
      if (!candidate.sessionId) return candidate;
      const mapped = restored[candidate.sessionId];
      if (!mapped || mapped === candidate.sessionId) return candidate;
      groupChanged = true;
      anyChanged = true;
      return { ...candidate, sessionId: mapped };
    });
    return groupChanged ? { ...group, candidates } : group;
  });
  return anyChanged ? next : [...groups];
}

/** Removes groups that have no remaining live/known sessions unless recently adopted. */
export function pruneCompareGroups(
  groups: readonly CompareGroup[],
  liveSessionIds: ReadonlySet<string>,
): CompareGroup[] {
  return groups.filter((group) =>
    group.candidates.some((candidate) => candidate.sessionId && liveSessionIds.has(candidate.sessionId)),
  );
}

export function readStoredCompareGroups(): CompareGroup[] {
  try {
    const raw = localStorage.getItem(COMPARE_GROUPS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is CompareGroup =>
        Boolean(item && typeof item === 'object' && typeof (item as CompareGroup).id === 'string' && Array.isArray((item as CompareGroup).candidates)),
    );
  } catch {
    return [];
  }
}

export function writeStoredCompareGroups(groups: readonly CompareGroup[]): void {
  try {
    if (!groups.length) localStorage.removeItem(COMPARE_GROUPS_STORAGE_KEY);
    else localStorage.setItem(COMPARE_GROUPS_STORAGE_KEY, JSON.stringify(groups.slice(0, 20)));
  } catch {
    /* Storage is optional; degrade silently. */
  }
}
