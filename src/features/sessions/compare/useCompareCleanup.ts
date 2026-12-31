import { useEffect, useMemo, useRef, useState } from 'react';
import { errorMessage } from '../../../lib/feedback';
import type { WorktreeCleanupInspection, WorktreeCleanupReport, WorktreeCleanupTarget } from '../../../types/launch';
import { sameInspection } from '../worktreeInspection';
import { planRejectedWorktreeCleanup, type CompareGroup, type RejectedCleanupPlanItem } from './compareGroupModel';
import { changeCompareView, type CleanupResult, type CompareViewMemory } from './compareWorkspaceModel';

export type CompareCleanupPort = {
  inspect: (worktreePath: string) => Promise<WorktreeCleanupInspection>;
  remove: (worktreePath: string, confirm: boolean, expected?: WorktreeCleanupTarget) => Promise<WorktreeCleanupReport>;
  closeSession: (sessionId: string) => Promise<void>;
  onCleaned: (groupId: string, candidateIds: ReadonlySet<string>) => void;
};

/**
 * The worktrees of the candidates that were not adopted: what each would lose, and their removal.
 * Consent covers exactly the inspection on the screen, so every worktree is inspected again right
 * before it goes, and one that fails or changed is left alone.
 */
export function useCompareCleanup(group: CompareGroup, memory: CompareViewMemory, port: CompareCleanupPort, texts: { changed: string; confirm: (name: string) => string }) {
  const { running } = memory.view.cleanup;
  const adopted = group.adoptedCandidateId;
  const [inspections, setInspections] = useState<Record<string, WorktreeCleanupInspection | null>>({});
  const [confirmed, setConfirmed] = useState<ReadonlySet<string>>(new Set());
  const [closing, setClosing] = useState(false);
  const [revision, setRevision] = useState(0);
  const latest = useRef({ group, port });
  latest.current = { group, port };
  const open = useRef(false);

  useEffect(() => {
    open.current = true;
    return () => { open.current = false; memory.stop = true; };
  }, [memory]);

  const paths = JSON.stringify(adopted
    ? group.candidates.filter((item) => item.id !== adopted && !item.cleanedUp && item.worktreePath).map((item) => [item.id, item.worktreePath])
    : []);
  useEffect(() => {
    if (running || closing) return undefined;
    let current = true;
    setInspections({});
    setConfirmed(new Set());
    for (const [id, path] of JSON.parse(paths) as Array<[string, string]>) {
      void latest.current.port.inspect(path).catch(() => null).then((info) => {
        if (!current) return;
        // Neither a directory nor a record of it: it was removed somewhere else.
        if (info && info.managed === false && info.missing === true && info.worktreePath === path) {
          latest.current.port.onCleaned(group.id, new Set([id]));
        } else setInspections((before) => ({ ...before, [id]: info }));
      });
    }
    return () => { current = false; };
  }, [group.id, adopted, paths, running, closing, revision]);

  const plan = useMemo(() => adopted ? planRejectedWorktreeCleanup(group, adopted, inspections) : [], [group, adopted, inspections]);
  const busy = running || closing;
  const locked = () => memory.view.cleanup.running || closing;

  function forget(ids: readonly string[]) {
    changeCompareView(memory, { cleanup: {
      error: '', results: Object.fromEntries(Object.entries(memory.view.cleanup.results).filter(([id]) => !ids.includes(id))),
    } });
  }

  async function run(targets: readonly RejectedCleanupPlanItem[]) {
    if (locked() || !adopted || !targets.length) return;
    const unconfirmed = targets.find((item) => item.requiresForceConfirm && !confirmed.has(item.candidateId));
    if (unconfirmed) {
      changeCompareView(memory, { cleanup: { error: texts.confirm(unconfirmed.label) } });
      return;
    }
    forget(targets.map((item) => item.candidateId));
    memory.stop = false;
    changeCompareView(memory, { cleanup: { running: true } });
    const report = (item: RejectedCleanupPlanItem, outcome: CleanupResult['outcome'], detail = '') => changeCompareView(memory, { cleanup: {
      results: { ...memory.view.cleanup.results, [item.candidateId]: { label: item.label, path: item.worktreePath, outcome, detail } },
    } });
    const allowed = (item: RejectedCleanupPlanItem) => {
      const now = latest.current.group;
      return !memory.stop && now.id === group.id && now.adoptedCandidateId === adopted
        && now.candidates.some((entry) => entry.id === item.candidateId && entry.worktreePath === item.worktreePath && !entry.cleanedUp);
    };
    try {
      for (const item of targets) {
        if (!allowed(item)) { report(item, 'skipped'); continue; }
        try {
          const now = await latest.current.port.inspect(item.worktreePath);
          if (!allowed(item)) { report(item, 'skipped'); continue; }
          if (!item.inspection || item.blockedReason || !now || !sameInspection(item.inspection, now) || item.inspection.detail !== now.detail) {
            report(item, 'failed', texts.changed);
            continue;
          }
          const result = await latest.current.port.remove(item.worktreePath, item.requiresForceConfirm,
            now.mainCheckout && now.branch ? { mainCheckout: now.mainCheckout, branch: now.branch, missing: now.missing } : undefined);
          if (result.removed === true) {
            report(item, 'removed');
            latest.current.port.onCleaned(group.id, new Set([item.candidateId]));
          } else report(item, 'failed', result.detail || texts.changed);
        } catch (error) {
          report(item, 'failed', errorMessage(error));
        }
      }
    } finally {
      // Reads what is left again, which also asks for every consent anew.
      changeCompareView(memory, { cleanup: { running: false } });
    }
  }

  async function retry(item: RejectedCleanupPlanItem) {
    if (locked()) return;
    if (!item.blockedReason) { await run([item]); return; }
    forget([item.candidateId]);
    setRevision((value) => value + 1);
  }

  function recheck() {
    if (locked()) return;
    const { results } = memory.view.cleanup;
    forget(Object.keys(results).filter((id) => results[id].outcome !== 'removed'));
    setRevision((value) => value + 1);
  }

  /** Ends the candidate's own session when it is the only one left in its worktree. */
  async function closeSession(item: RejectedCleanupPlanItem) {
    const id = item.sessionId;
    if (locked() || !id) return;
    setClosing(true);
    changeCompareView(memory, { cleanup: { error: '' } });
    try {
      const now = await port.inspect(item.worktreePath);
      if (!open.current) return;
      if (now.managed && now.worktreePath === item.worktreePath && now.otherRunningSessions.length === 1 && now.otherRunningSessions[0] === id) {
        await port.closeSession(id);
      }
    } catch (error) {
      changeCompareView(memory, { cleanup: { error: errorMessage(error) } });
    } finally {
      setClosing(false);
    }
  }

  function confirm(id: string, checked: boolean) {
    setConfirmed((before) => {
      const next = new Set(before);
      if (checked) next.add(id); else next.delete(id);
      return next;
    });
  }

  return { plan, busy, confirmed, confirm, run, retry, recheck, closeSession, checked: (id: string) => id in inspections };
}
