import type { WorktreeCleanupInspection, WorktreeLedgerEntry } from '../../types/launch';

type Target = Pick<WorktreeLedgerEntry, 'mainCheckout' | 'worktreePath' | 'branch' | 'missing'>;

export function inspectedTarget(result: WorktreeCleanupInspection | null | undefined, target: Target): result is WorktreeCleanupInspection {
  return !!result?.managed && result.worktreePath === target.worktreePath &&
    result.mainCheckout === target.mainCheckout && (result.branch ?? '') === target.branch &&
    !!result.missing === !!target.missing;
}

/** An explicit discard applies to the inspected entries, never a later list. */
export function sameInspection(previous: WorktreeCleanupInspection, next: WorktreeCleanupInspection) {
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => b[i] === v);
  return previous.managed === next.managed && previous.worktreePath === next.worktreePath &&
    previous.mainCheckout === next.mainCheckout && previous.branch === next.branch &&
    previous.missing === next.missing && previous.cleanAndMerged === next.cleanAndMerged &&
    same(previous.otherRunningSessions, next.otherRunningSessions) &&
    same(previous.dirtyFiles, next.dirtyFiles) && same(previous.unmergedCommits, next.unmergedCommits);
}
