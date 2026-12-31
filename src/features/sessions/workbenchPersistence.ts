import type {
  WorkbenchCompareGroupRecord, WorkbenchEdit, WorkbenchLegacyMetaMigration, WorkbenchSessionMetaRecord,
} from '../../types/workbenchMeta';
import { remapCompareGroupSessionIds, type CompareGroup } from './compare/compareGroupModel.ts';

/** Keep local edits made before startup reads finish. Submit each burst as one
 * transaction, in order, so a slow save cannot overwrite its successor. */
export function createWorkbenchWriter(
  save: (edits: WorkbenchEdit[]) => Promise<void>,
  failed: (error: unknown) => void,
) {
  let ready = false;
  let scheduled = false;
  let pending: WorkbenchEdit[] = [];
  let previous = Promise.resolve();
  function schedule() {
    if (!ready || !pending.length || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      const edits = pending;
      pending = [];
      previous = previous.then(() => save(edits)).catch(failed);
    });
  }
  return {
    enqueue(...edits: WorkbenchEdit[]) {
      pending.push(...edits);
      schedule();
    },
    start() {
      ready = true;
      schedule();
      return pending.slice();
    },
  };
}

function updateId(id: string | null, restored: Record<string, string>) {
  return id && Object.hasOwn(restored, id) ? restored[id] : id;
}

/** Mirror the native restore transaction, including inbound links from rows
 * whose own session was not replaced. */
export function editSessionMetadata(
  current: ReadonlyMap<string, WorkbenchSessionMetaRecord>,
  edits: readonly WorkbenchEdit[],
): ReadonlyMap<string, WorkbenchSessionMetaRecord> {
  const result = new Map(current);
  for (const edit of edits) {
    if (edit.kind === 'patch') {
      const { sessionId } = edit.meta;
      const prior = result.get(sessionId);
      result.set(sessionId, {
        starred: false, pinned: false, sortOrder: null, archived: false, customName: null,
        parentSessionId: null, forkAnchorId: null, handoffSourceId: null, meta: {},
        ...prior, ...edit.meta, updatedAt: Date.now(),
      });
    } else if (edit.kind === 'restore') {
      for (const [before, after] of Object.entries(edit.restored)) {
        const old = result.get(before);
        if (!old || before === after) continue;
        const next = result.get(after);
        result.delete(before);
        result.set(after, {
          ...old, sessionId: after, starred: old.starred || !!next?.starred,
          pinned: old.pinned || !!next?.pinned, archived: old.archived || !!next?.archived,
          sortOrder: next?.sortOrder ?? old.sortOrder, customName: next?.customName ?? old.customName,
          parentSessionId: next?.parentSessionId ?? old.parentSessionId,
          forkAnchorId: next?.forkAnchorId ?? old.forkAnchorId,
          handoffSourceId: next?.handoffSourceId ?? old.handoffSourceId,
          meta: { ...old.meta, ...next?.meta }, updatedAt: Math.max(old.updatedAt, next?.updatedAt ?? 0),
        });
      }
      for (const [id, row] of result) {
        const parentSessionId = updateId(row.parentSessionId, edit.restored);
        const handoffSourceId = updateId(row.handoffSourceId, edit.restored);
        if (parentSessionId !== row.parentSessionId || handoffSourceId !== row.handoffSourceId) {
          result.set(id, { ...row, parentSessionId, handoffSourceId });
        }
      }
    }
  }
  return result;
}

export function restoreStars(stars: ReadonlySet<string>, restored: Record<string, string>) {
  const next = new Set<string>();
  for (const key of stars) {
    try {
      const [host, id] = JSON.parse(key);
      next.add(JSON.stringify([host, updateId(id, restored)]));
    } catch { next.add(key); }
  }
  return next;
}

export function compareRecord(group: CompareGroup): WorkbenchCompareGroupRecord {
  return {
    id: group.id, title: group.title, repositoryRoot: group.repositoryRoot,
    adoptedCandidateId: group.adoptedCandidateId, data: group as unknown as Record<string, unknown>,
    createdAt: group.createdAt, updatedAt: Date.now(),
  };
}

export function compareEdits(previous: readonly CompareGroup[], groups: readonly CompareGroup[]): WorkbenchEdit[] {
  const saved = new Map(previous.map(group => [group.id, group]));
  const edits: WorkbenchEdit[] = [];
  for (const group of groups) {
    if (saved.get(group.id) !== group) edits.push({ kind: 'saveGroup', group: compareRecord(group) });
    saved.delete(group.id);
  }
  for (const id of saved.keys()) edits.push({ kind: 'deleteGroup', id });
  return edits;
}

export function hydrateWorkbench(data: WorkbenchLegacyMetaMigration, edits: readonly WorkbenchEdit[]) {
  const saved: CompareGroup[] = [];
  for (const rec of data.compareGroups) {
    const group = rec?.data as Partial<CompareGroup> | null;
    if (!group || !Array.isArray(group.candidates)) continue;
    saved.push({
      id: rec.id, title: rec.title || group.title || 'Compare',
      prompt: typeof group.prompt === 'string' ? group.prompt : '',
      repositoryRoot: rec.repositoryRoot || group.repositoryRoot || '',
      baseRef: typeof group.baseRef === 'string' ? group.baseRef : '',
      baseCommit: typeof group.baseCommit === 'string' ? group.baseCommit : null,
      createdAt: rec.createdAt, adoptedCandidateId: rec.adoptedCandidateId ?? group.adoptedCandidateId ?? null,
      candidates: group.candidates,
    });
  }
  let groups = saved;
  for (const edit of edits) {
    if (edit.kind === 'restore') groups = remapCompareGroupSessionIds(groups, edit.restored);
    if (edit.kind === 'saveGroup') {
      const group = edit.group.data as unknown as CompareGroup;
      groups = [group, ...groups.filter(g => g.id !== group.id)];
    }
    if (edit.kind === 'deleteGroup') groups = groups.filter(g => g.id !== edit.id);
  }
  const meta = editSessionMetadata(new Map(data.sessionMeta.map(item => [item.sessionId, item])), edits);
  return { saved, groups, meta };
}

export function legacyWorkbenchData(
  groups: readonly CompareGroup[],
  names: Record<string, string>,
  archived: ReadonlySet<string>,
  arrangement: { pinned: string[]; order: string[] },
  stars: ReadonlySet<string>,
): WorkbenchLegacyMetaMigration {
  const hosts = new Map<string, string>();
  for (const key of stars) {
    try {
      const pair = JSON.parse(key);
      if (Array.isArray(pair) && typeof pair[1] === 'string') hosts.set(pair[1], typeof pair[0] === 'string' ? pair[0] : '');
    } catch { /* Malformed legacy entry. */ }
  }
  const pinned = new Map(arrangement.pinned.map((id, index) => [id, index]));
  const order = new Map(arrangement.order.map((id, index) => [id, index]));
  const ids = new Set([...Object.keys(names), ...archived, ...pinned.keys(), ...order.keys(), ...hosts.keys()]);
  const updatedAt = Date.now();
  return {
    compareGroups: groups.map(compareRecord),
    sessionMeta: [...ids].map((sessionId) => ({
      sessionId, starred: hosts.has(sessionId), pinned: pinned.has(sessionId),
      sortOrder: pinned.get(sessionId) ?? order.get(sessionId) ?? null,
      archived: archived.has(sessionId), customName: Object.hasOwn(names, sessionId) ? names[sessionId] : null,
      parentSessionId: null, forkAnchorId: null, handoffSourceId: null,
      meta: hosts.get(sessionId) ? { starHostId: hosts.get(sessionId) } : {}, updatedAt,
    })),
  };
}
