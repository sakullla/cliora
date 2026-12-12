import { useMemo, useSyncExternalStore } from 'react';

/**
 * "Kept" review marks for net-diff hunks (ADR-1). Keeping a hunk is a pure
 * review note: nothing on disk changes. A mark is keyed by session, the
 * repository-relative path and the hunk's content hash, so the same change
 * stays kept when other edits move it and a different change is never
 * mistaken for it. Marks live in localStorage, bounded like the review
 * comments: 256 per session and 40 sessions, least recently used first out.
 */

export const ACP_DIFF_KEPT_STORAGE_KEY = 'cliora:acp-diff-kept';
export const ACP_DIFF_KEPT_MAX_PER_SESSION = 256;
export const ACP_DIFF_KEPT_MAX_SESSIONS = 40;

const EMPTY: ReadonlySet<string> = new Set();
/** sessionId -> ordered marks (`path\u0000hash`), oldest first. Map order is the LRU order. */
const keptBySession = new Map<string, string[]>();
const listeners = new Set<() => void>();
let version = 0;
let hydrated: Storage | null | undefined;

function storageHandle(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function markOf(path: string, hash: string): string {
  return `${path}\u0000${hash}`;
}

function hydrate(): void {
  const storage = storageHandle();
  if (hydrated === storage) return;
  hydrated = storage;
  keptBySession.clear();
  if (!storage) return;
  let parsed: unknown;
  try {
    const raw = storage.getItem(ACP_DIFF_KEPT_STORAGE_KEY);
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  for (const [sessionId, list] of Object.entries(parsed as Record<string, unknown>)) {
    if (!sessionId || !Array.isArray(list)) continue;
    const marks = [...new Set(list.filter((item): item is string => typeof item === 'string' && item.includes('\u0000')))]
      .slice(-ACP_DIFF_KEPT_MAX_PER_SESSION);
    if (marks.length) keptBySession.set(sessionId, marks);
  }
  while (keptBySession.size > ACP_DIFF_KEPT_MAX_SESSIONS) {
    const oldest = keptBySession.keys().next().value;
    if (oldest === undefined) break;
    keptBySession.delete(oldest);
  }
}

function persist(): void {
  const storage = storageHandle();
  if (!storage) return;
  try {
    if (!keptBySession.size) {
      storage.removeItem(ACP_DIFF_KEPT_STORAGE_KEY);
      return;
    }
    storage.setItem(ACP_DIFF_KEPT_STORAGE_KEY, JSON.stringify(Object.fromEntries(keptBySession)));
  } catch {
    // Quota or restricted storage: the marks stay in memory for this run.
  }
}

function changed(): void {
  version += 1;
  persist();
  for (const listener of [...listeners]) listener();
}

/** Whether one hunk of `path` is marked kept in `sessionId`. */
export function isDiffHunkKept(sessionId: string, path: string, hash: string): boolean {
  hydrate();
  return keptBySession.get(sessionId)?.includes(markOf(path, hash)) ?? false;
}

/** The kept hunk hashes of one file. */
export function keptHunkHashes(sessionId: string, path: string): ReadonlySet<string> {
  hydrate();
  const list = keptBySession.get(sessionId);
  if (!list) return EMPTY;
  const prefix = `${path}\u0000`;
  const hashes = new Set<string>();
  for (const mark of list) if (mark.startsWith(prefix)) hashes.add(mark.slice(prefix.length));
  return hashes;
}

/** Mark hunks kept. Returns how many marks were new. */
export function keepDiffHunks(sessionId: string, entries: ReadonlyArray<{ path: string; hash: string }>): number {
  if (!sessionId || !entries.length) return 0;
  hydrate();
  const list = [...(keptBySession.get(sessionId) ?? [])];
  let added = 0;
  for (const { path, hash } of entries) {
    if (!path || !hash) continue;
    const mark = markOf(path, hash);
    const at = list.indexOf(mark);
    if (at >= 0) list.splice(at, 1);
    else added += 1;
    list.push(mark);
  }
  // Re-insert so this session becomes the most recently used one.
  keptBySession.delete(sessionId);
  keptBySession.set(sessionId, list.slice(-ACP_DIFF_KEPT_MAX_PER_SESSION));
  while (keptBySession.size > ACP_DIFF_KEPT_MAX_SESSIONS) {
    const oldest = keptBySession.keys().next().value;
    if (oldest === undefined) break;
    keptBySession.delete(oldest);
  }
  changed();
  return added;
}

/** Remove one kept mark. */
export function unkeepDiffHunk(sessionId: string, path: string, hash: string): boolean {
  hydrate();
  const list = keptBySession.get(sessionId);
  const mark = markOf(path, hash);
  if (!list?.includes(mark)) return false;
  const next = list.filter((item) => item !== mark);
  if (next.length) keptBySession.set(sessionId, next);
  else keptBySession.delete(sessionId);
  changed();
  return true;
}

/** Drop every mark of one session. */
export function clearDiffKept(sessionId: string): void {
  hydrate();
  if (!keptBySession.delete(sessionId)) return;
  changed();
}

/**
 * Move one session's marks to the id it continues under (a restore or reconnect gives
 * the conversation a new id). Marks the new id already holds stay; the moved ones join
 * them as the most recent, within the per-session bound.
 */
export function remapDiffKept(fromSessionId: string, toSessionId: string): void {
  const from = fromSessionId.trim();
  const to = toSessionId.trim();
  if (!from || !to || from === to) return;
  hydrate();
  const moved = keptBySession.get(from);
  if (!moved?.length) return;
  keptBySession.delete(from);
  const movedSet = new Set(moved);
  const merged = [...(keptBySession.get(to) ?? []).filter((mark) => !movedSet.has(mark)), ...moved];
  keptBySession.delete(to);
  keptBySession.set(to, merged.slice(-ACP_DIFF_KEPT_MAX_PER_SESSION));
  changed();
}

/** Re-read the stored marks (a reload, or a test changing localStorage directly). */
export function reloadDiffKeptFromStorage(): void {
  hydrated = undefined;
  hydrate();
  version += 1;
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The kept hunk hashes of one file, re-rendering when marks change. */
export function useKeptHunkHashes(sessionId: string, path: string): ReadonlySet<string> {
  const current = useSyncExternalStore(subscribe, readVersion, readVersion);
  return useMemo(
    () => (sessionId && path && current >= 0 ? keptHunkHashes(sessionId, path) : EMPTY),
    [current, sessionId, path],
  );
}

function readVersion(): number {
  return version;
}
