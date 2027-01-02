import { useEffect, useMemo, useRef, useState } from 'react';
import type { WorktreeCleanupInspection, WorktreeCleanupReport, WorktreeCleanupTarget } from '../../types/launch';
import type { TeamMemberRecord, TeamRecord } from '../../types/team';
import { sameInspection } from './worktreeInspection.ts';

export type WorktreeCleanupCandidate = {
  id: string;
  label: string;
  sessionId: string | null;
  worktreePath: string;
  branch?: string | null;
  /** Paths that removing this worktree must never cover (for example an adopted candidate or team root). */
  protectedPaths?: readonly string[];
  /** Explicit pre-computed block reason (for example `adopted_worktree`). */
  blockedReason?: string | null;
};

export type WorktreeCleanupPlanItem = {
  id: string;
  label: string;
  sessionId: string | null;
  worktreePath: string;
  branch: string | null;
  inspection: WorktreeCleanupInspection | null;
  requiresForceConfirm: boolean;
  blockedReason: string | null;
};

export type WorktreeCleanupResult = {
  label: string;
  path: string;
  outcome: 'removed' | 'failed' | 'skipped';
  detail: string;
};

export type WorktreeCleanupState = {
  running: boolean;
  error: string;
  results: Readonly<Record<string, WorktreeCleanupResult>>;
};

export const EMPTY_WORKTREE_CLEANUP_STATE: WorktreeCleanupState = {
  running: false,
  error: '',
  results: {},
};

export type WorktreeCleanupPort = {
  inspect: (worktreePath: string) => Promise<WorktreeCleanupInspection>;
  remove: (worktreePath: string, confirm: boolean, expected?: WorktreeCleanupTarget) => Promise<WorktreeCleanupReport>;
  closeSession: (sessionId: string) => Promise<void>;
  onCleaned?: (ids: ReadonlySet<string>) => void;
};

export type WorktreeCleanupTexts = {
  changed: string;
  confirm: (name: string) => string;
};

function normalizePathKey(path: string): string {
  const normalized = path.trim().replace(/\\/g, '/');
  if (!normalized) return '';
  if (/^[A-Za-z]:\/?$/.test(normalized)) return normalized.slice(0, 2).toLowerCase() + '/';
  if (normalized === '/') return '/';
  return normalized.replace(/\/+$/, '').toLowerCase();
}

/** Deleting `path` would also delete `kept`. Case is ignored so protection only errs on the safe side. */
export function coversWorktreePath(path: string, kept: string): boolean {
  const outer = normalizePathKey(path);
  const inner = normalizePathKey(kept);
  if (!outer || !inner) return false;
  if (outer === '/') return inner.startsWith('/');
  return inner === outer || inner.startsWith(outer + '/');
}

/**
 * Plans safe worktree removal from inspected facts. Any missing/mismatched inspection,
 * unmanaged directory, protected path overlap, or running session blocks removal.
 */
export function planWorktreeCleanup(
  candidates: readonly WorktreeCleanupCandidate[],
  inspections: Readonly<Record<string, WorktreeCleanupInspection | null | undefined>>,
  options: {
    protectedPaths?: readonly string[];
    protectedReason?: string;
    selectedIds?: ReadonlySet<string>;
  } = {},
): WorktreeCleanupPlanItem[] {
  const sharedProtected = (options.protectedPaths ?? []).filter((value) => value.trim().length > 0);
  const protectedReason = options.protectedReason ?? 'protected_worktree';
  const items: WorktreeCleanupPlanItem[] = [];

  for (const candidate of candidates) {
    if (options.selectedIds && !options.selectedIds.has(candidate.id)) continue;
    const worktreePath = candidate.worktreePath.trim();
    if (!worktreePath) continue;

    const inspection = inspections[candidate.id] ?? null;
    const allProtected = [...sharedProtected, ...(candidate.protectedPaths ?? [])];
    let requiresForceConfirm = false;
    let blockedReason: string | null = candidate.blockedReason ?? null;

    if (!blockedReason && allProtected.some((kept) => coversWorktreePath(worktreePath, kept))) {
      blockedReason = protectedReason;
    } else if (
      !blockedReason &&
      (!inspection ||
        inspection.worktreePath !== worktreePath ||
        !Array.isArray(inspection.otherRunningSessions) ||
        !Array.isArray(inspection.dirtyFiles) ||
        !Array.isArray(inspection.unmergedCommits) ||
        typeof inspection.cleanAndMerged !== 'boolean')
    ) {
      blockedReason = 'inspection_unavailable';
    } else if (!blockedReason && inspection) {
      if (inspection.managed !== true) {
        blockedReason = 'unmanaged_worktree';
      } else if (inspection.otherRunningSessions.length > 0) {
        blockedReason = 'other_sessions_running';
      } else if (!inspection.cleanAndMerged || inspection.dirtyFiles.length > 0 || inspection.unmergedCommits.length > 0) {
        requiresForceConfirm = true;
      }
    }

    items.push({
      id: candidate.id,
      label: candidate.label,
      sessionId: candidate.sessionId,
      worktreePath,
      branch: candidate.branch ?? null,
      inspection,
      requiresForceConfirm,
      blockedReason,
    });
  }
  return items;
}

/** True when the candidate's own session is the sole running session blocking removal. */
export function isOwnSoleRunningSession(
  item: Pick<WorktreeCleanupPlanItem, 'blockedReason' | 'sessionId' | 'inspection'>,
): boolean {
  return (
    item.blockedReason === 'other_sessions_running' &&
    !!item.sessionId &&
    item.inspection?.otherRunningSessions.length === 1 &&
    item.inspection.otherRunningSessions[0] === item.sessionId
  );
}

/** Builds safe cleanup candidates for a team's independent member worktrees, protecting `team.workspaceDir`. */
export function buildTeamCleanupCandidates(
  team: Pick<TeamRecord, 'workspaceDir'>,
  members: readonly Pick<TeamMemberRecord, 'id' | 'name' | 'sessionId' | 'worktreePath' | 'sharedDirectory'>[],
  cleanedIds?: ReadonlySet<string>,
): WorktreeCleanupCandidate[] {
  const workspaceRoot = team.workspaceDir.trim();
  const protectedPaths = workspaceRoot ? [workspaceRoot] : [];
  const seen = new Map<string, WorktreeCleanupCandidate>();

  for (const member of members) {
    if (member.sharedDirectory) continue;
    if (cleanedIds?.has(member.id)) continue;
    const worktreePath = member.worktreePath?.trim();
    if (!worktreePath) continue;
    const key = normalizePathKey(worktreePath);
    const existing = seen.get(key);
    if (existing) {
      if (!existing.label.includes(member.name)) {
        existing.label = `${existing.label} · ${member.name}`;
      }
      if (!existing.sessionId && member.sessionId) {
        existing.sessionId = member.sessionId;
      }
      continue;
    }
    seen.set(key, {
      id: member.id,
      label: member.name,
      sessionId: member.sessionId,
      worktreePath,
      branch: null,
      protectedPaths,
    });
  }

  return [...seen.values()];
}

/**
 * Pure async batch runner shared by `useWorktreeCleanup` and unit tests.
 * Re-inspects every target right before deletion and refuses to remove any worktree whose
 * inspected state or detail changed since consent was shown.
 */
export async function executeWorktreeCleanupBatch(options: {
  targets: readonly WorktreeCleanupPlanItem[];
  confirmed: ReadonlySet<string>;
  port: WorktreeCleanupPort;
  texts: WorktreeCleanupTexts;
  isAllowed: (item: WorktreeCleanupPlanItem) => boolean;
  onReport: (item: WorktreeCleanupPlanItem, outcome: WorktreeCleanupResult['outcome'], detail?: string) => void;
  explainError?: (error: unknown) => string;
}): Promise<{ ok: boolean; unconfirmed?: WorktreeCleanupPlanItem }> {
  const { targets, confirmed, port, texts, isAllowed, onReport, explainError = () => texts.changed } = options;
  const unconfirmed = targets.find((item) => item.requiresForceConfirm && !confirmed.has(item.id));
  if (unconfirmed) {
    return { ok: false, unconfirmed };
  }
  for (const item of targets) {
    if (!isAllowed(item)) {
      onReport(item, 'skipped');
      continue;
    }
    try {
      const now = await port.inspect(item.worktreePath);
      if (!isAllowed(item)) {
        onReport(item, 'skipped');
        continue;
      }
      if (
        !item.inspection ||
        item.blockedReason ||
        !now ||
        !sameInspection(item.inspection, now) ||
        item.inspection.detail !== now.detail
      ) {
        onReport(item, 'failed', texts.changed);
        continue;
      }
      const result = await port.remove(
        item.worktreePath,
        item.requiresForceConfirm,
        now.mainCheckout && now.branch
          ? { mainCheckout: now.mainCheckout, branch: now.branch, missing: now.missing }
          : undefined,
      );
      if (result.removed === true) {
        onReport(item, 'removed');
        port.onCleaned?.(new Set([item.id]));
      } else {
        onReport(item, 'failed', result.detail || texts.changed);
      }
    } catch (error) {
      onReport(item, 'failed', explainError(error));
    }
  }
  return { ok: true };
}

export type WorktreeCleanupStateAdapter = {
  /** Snapshot for rendering. */
  state: WorktreeCleanupState;
  /** Reads the latest live state (important when backed by external memory that outlives unmount). */
  getState: () => WorktreeCleanupState;
  updateState: (patch: Partial<WorktreeCleanupState>) => void;
  onStart?: () => void;
  onStop?: () => void;
  isAllowed?: (item: WorktreeCleanupPlanItem) => boolean;
};

export type UseWorktreeCleanupOptions = {
  /** Scope identifier; changing it resets inspections and confirmations. */
  scopeKey: string;
  candidates: readonly WorktreeCleanupCandidate[];
  port: WorktreeCleanupPort;
  texts: WorktreeCleanupTexts;
  protectedPaths?: readonly string[];
  protectedReason?: string;
  /** Pause inspection while a side panel is closed (defaults to true). */
  enabled?: boolean;
  /** Optional external state adapter (e.g. CompareViewMemory); when omitted, hook keeps local state. */
  externalState?: WorktreeCleanupStateAdapter;
  explainError?: (error: unknown) => string;
};

export type WorktreeCleanupHandle = {
  plan: WorktreeCleanupPlanItem[];
  state: WorktreeCleanupState;
  busy: boolean;
  confirmed: ReadonlySet<string>;
  confirm: (id: string, checked: boolean) => void;
  run: (targets: readonly WorktreeCleanupPlanItem[]) => Promise<void>;
  retry: (item: WorktreeCleanupPlanItem) => Promise<void>;
  recheck: () => void;
  closeSession: (item: WorktreeCleanupPlanItem) => Promise<void>;
  checked: (id: string) => boolean;
};

/**
 * Shared safe worktree cleanup hook used by both `CompareFinish` and `TeamCleanupPanel`.
 * Consent covers exactly the inspection on screen: every worktree is re-inspected immediately
 * before removal, and anything that fails or changed is left untouched.
 */
export function useWorktreeCleanup({
  scopeKey,
  candidates,
  port,
  texts,
  protectedPaths,
  protectedReason,
  enabled = true,
  externalState,
  explainError = () => texts.changed,
}: UseWorktreeCleanupOptions): WorktreeCleanupHandle {
  const [localState, setLocalState] = useState<WorktreeCleanupState>(EMPTY_WORKTREE_CLEANUP_STATE);
  const localStateRef = useRef(localState);
  localStateRef.current = localState;
  const localStopRef = useRef(false);

  const state = externalState ? externalState.state : localState;
  const { running } = state;

  const [inspections, setInspections] = useState<Record<string, WorktreeCleanupInspection | null>>({});
  const [confirmed, setConfirmed] = useState<ReadonlySet<string>>(new Set());
  const [closing, setClosing] = useState(false);
  const [revision, setRevision] = useState(0);
  const open = useRef(false);

  const updateState = (patch: Partial<WorktreeCleanupState>) => {
    if (externalState) {
      externalState.updateState(patch);
      return;
    }
    const next = { ...localStateRef.current, ...patch };
    localStateRef.current = next;
    setLocalState(next);
  };
  const readState = () => (externalState ? externalState.getState() : localStateRef.current);

  const latest = useRef({ candidates, port, texts, externalState, explainError });
  latest.current = { candidates, port, texts, externalState, explainError };

  useEffect(() => {
    open.current = true;
    localStopRef.current = false;
    return () => {
      open.current = false;
      localStopRef.current = true;
      latest.current.externalState?.onStop?.();
    };
  }, [scopeKey]);

  const paths = JSON.stringify(
    enabled
      ? candidates
          .filter((item) => item.worktreePath.trim().length > 0)
          .map((item) => [item.id, item.worktreePath.trim()])
      : [],
  );

  useEffect(() => {
    if (!enabled || running || closing) return undefined;
    let current = true;
    setInspections({});
    setConfirmed(new Set());
    for (const [id, path] of JSON.parse(paths) as Array<[string, string]>) {
      void latest.current.port.inspect(path).catch(() => null).then((info) => {
        if (!current) return;
        // Neither a directory nor a managed ledger entry: already removed externally.
        if (info && info.managed === false && info.missing === true && info.worktreePath === path) {
          latest.current.port.onCleaned?.(new Set([id]));
        } else {
          setInspections((before) => ({ ...before, [id]: info }));
        }
      });
    }
    return () => {
      current = false;
    };
  }, [scopeKey, enabled, paths, running, closing, revision]);

  const plan = useMemo(
    () =>
      enabled
        ? planWorktreeCleanup(candidates, inspections, { protectedPaths, protectedReason })
        : [],
    [enabled, candidates, inspections, protectedPaths, protectedReason],
  );

  const busy = running || closing;
  const locked = () => readState().running || closing;

  function forget(ids: readonly string[]) {
    const current = readState();
    updateState({
      error: '',
      results: Object.fromEntries(Object.entries(current.results).filter(([id]) => !ids.includes(id))),
    });
  }

  async function run(targets: readonly WorktreeCleanupPlanItem[]) {
    if (locked() || !targets.length) return;
    const unconfirmed = targets.find((item) => item.requiresForceConfirm && !confirmed.has(item.id));
    if (unconfirmed) {
      updateState({ error: latest.current.texts.confirm(unconfirmed.label) });
      return;
    }
    forget(targets.map((item) => item.id));
    localStopRef.current = false;
    latest.current.externalState?.onStart?.();
    updateState({ running: true });

    const report = (item: WorktreeCleanupPlanItem, outcome: WorktreeCleanupResult['outcome'], detail = '') => {
      const current = readState();
      updateState({
        results: {
          ...current.results,
          [item.id]: { label: item.label, path: item.worktreePath, outcome, detail },
        },
      });
    };

    const allowed = (item: WorktreeCleanupPlanItem) => {
      const ext = latest.current.externalState;
      if (ext?.isAllowed) return ext.isAllowed(item);
      if (localStopRef.current) return false;
      return latest.current.candidates.some(
        (entry) => entry.id === item.id && entry.worktreePath.trim() === item.worktreePath,
      );
    };

    try {
      await executeWorktreeCleanupBatch({
        targets,
        confirmed,
        port: latest.current.port,
        texts: latest.current.texts,
        isAllowed: allowed,
        onReport: report,
        explainError: latest.current.explainError,
      });
    } finally {
      // Triggers fresh inspection of remaining worktrees and resets force-confirm checkboxes.
      updateState({ running: false });
    }
  }

  async function retry(item: WorktreeCleanupPlanItem) {
    if (locked()) return;
    if (!item.blockedReason) {
      await run([item]);
      return;
    }
    forget([item.id]);
    setRevision((value) => value + 1);
  }

  function recheck() {
    if (locked()) return;
    const { results } = readState();
    forget(Object.keys(results).filter((id) => results[id].outcome !== 'removed'));
    setRevision((value) => value + 1);
  }

  /** Ends the target's own session when it is the sole running session left in its worktree. */
  async function closeSession(item: WorktreeCleanupPlanItem) {
    const id = item.sessionId;
    if (locked() || !id) return;
    setClosing(true);
    updateState({ error: '' });
    try {
      const now = await latest.current.port.inspect(item.worktreePath);
      if (!open.current) return;
      if (
        now.managed &&
        now.worktreePath === item.worktreePath &&
        now.otherRunningSessions.length === 1 &&
        now.otherRunningSessions[0] === id
      ) {
        await latest.current.port.closeSession(id);
      }
    } catch (error) {
      updateState({ error: latest.current.explainError(error) });
    } finally {
      setClosing(false);
    }
  }

  function confirm(id: string, checked: boolean) {
    setConfirmed((before) => {
      const next = new Set(before);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  return {
    plan,
    state,
    busy,
    confirmed,
    confirm,
    run,
    retry,
    recheck,
    closeSession,
    checked: (id: string) => id in inspections,
  };
}
