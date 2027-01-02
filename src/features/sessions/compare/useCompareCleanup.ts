import { useMemo, useRef } from 'react';
import { errorMessage } from '../../../lib/feedback';
import type { WorktreeCleanupInspection, WorktreeCleanupReport, WorktreeCleanupTarget } from '../../../types/launch';
import {
  useWorktreeCleanup,
  type WorktreeCleanupCandidate,
  type WorktreeCleanupPlanItem,
  type WorktreeCleanupPort,
} from '../worktreeCleanup';
import type { CompareGroup, RejectedCleanupPlanItem } from './compareGroupModel';
import { changeCompareView, type CompareViewMemory } from './compareWorkspaceModel';

export type CompareCleanupPort = {
  inspect: (worktreePath: string) => Promise<WorktreeCleanupInspection>;
  remove: (worktreePath: string, confirm: boolean, expected?: WorktreeCleanupTarget) => Promise<WorktreeCleanupReport>;
  closeSession: (sessionId: string) => Promise<void>;
  onCleaned: (groupId: string, candidateIds: ReadonlySet<string>) => void;
};

export type CompareCleanupPlanItem = RejectedCleanupPlanItem & WorktreeCleanupPlanItem;

/**
 * The worktrees of the candidates that were not adopted: what each would lose, and their removal.
 * Delegates to the shared `useWorktreeCleanup` hook while preserving `CompareViewMemory` lifecycle.
 */
export function useCompareCleanup(
  group: CompareGroup,
  memory: CompareViewMemory,
  port: CompareCleanupPort,
  texts: { changed: string; confirm: (name: string) => string },
) {
  const adopted = group.adoptedCandidateId;
  const latest = useRef({ group, port });
  latest.current = { group, port };

  const adoptedPath = useMemo(
    () => (adopted ? group.candidates.find((item) => item.id === adopted)?.worktreePath ?? null : null),
    [group, adopted],
  );
  const protectedPaths = useMemo(() => (adoptedPath ? [adoptedPath] : []), [adoptedPath]);

  const candidates = useMemo<WorktreeCleanupCandidate[]>(
    () =>
      adopted
        ? group.candidates
            .filter((item) => item.id !== adopted && !item.cleanedUp && item.worktreePath)
            .map((item) => ({
              id: item.id,
              label: item.label,
              sessionId: item.sessionId,
              worktreePath: item.worktreePath!,
              branch: item.branch,
            }))
        : [],
    [group, adopted],
  );

  const sharedPort = useMemo<WorktreeCleanupPort>(
    () => ({
      inspect: (path) => latest.current.port.inspect(path),
      remove: (path, confirm, expected) => latest.current.port.remove(path, confirm, expected),
      closeSession: (sessionId) => latest.current.port.closeSession(sessionId),
      onCleaned: (ids) => latest.current.port.onCleaned(latest.current.group.id, ids),
    }),
    [],
  );

  const handle = useWorktreeCleanup({
    scopeKey: `${group.id}:${adopted ?? ''}`,
    candidates,
    port: sharedPort,
    texts,
    protectedPaths,
    protectedReason: 'adopted_worktree',
    enabled: !!adopted,
    explainError: errorMessage,
    externalState: {
      state: memory.view.cleanup,
      getState: () => memory.view.cleanup,
      updateState: (patch) => changeCompareView(memory, { cleanup: patch }),
      onStart: () => { memory.stop = false; },
      onStop: () => { memory.stop = true; },
      isAllowed: (item) => {
        const now = latest.current.group;
        return !memory.stop
          && now.id === group.id
          && now.adoptedCandidateId === adopted
          && now.candidates.some(
            (entry) => entry.id === item.id && entry.worktreePath === item.worktreePath && !entry.cleanedUp,
          );
      },
    },
  });

  const plan = useMemo<CompareCleanupPlanItem[]>(
    () => handle.plan.map((item) => ({ ...item, candidateId: item.id })),
    [handle.plan],
  );

  const toShared = (item: RejectedCleanupPlanItem | WorktreeCleanupPlanItem): WorktreeCleanupPlanItem =>
    'id' in item ? item : { ...item, id: item.candidateId };

  return {
    plan,
    busy: handle.busy,
    confirmed: handle.confirmed,
    confirm: handle.confirm,
    run: (targets: readonly (RejectedCleanupPlanItem | WorktreeCleanupPlanItem)[]) =>
      handle.run(targets.map(toShared)),
    retry: (item: RejectedCleanupPlanItem | WorktreeCleanupPlanItem) => handle.retry(toShared(item)),
    recheck: handle.recheck,
    closeSession: (item: RejectedCleanupPlanItem | WorktreeCleanupPlanItem) => handle.closeSession(toShared(item)),
    checked: handle.checked,
  };
}
