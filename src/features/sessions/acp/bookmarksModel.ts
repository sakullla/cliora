import { useCallback, useSyncExternalStore } from 'react';
import type { AcpTimelineItem } from '../../../types/acp';

/**
 * Local message bookmarks (ADR-7): a reading aid on this device only. They hold message
 * ids per workbench session, live in localStorage bounded per session and LRU across
 * sessions, and never enter an export, WebDAV sync or the remote host.
 */

/** Bookmarks kept per session; adding past it drops the oldest one. */
export const ACP_BOOKMARKS_MAX_PER_SESSION = 200;
/** Sessions kept; the least recently used one goes first. */
export const ACP_BOOKMARKS_MAX_SESSIONS = 40;
export const ACP_BOOKMARKS_STORAGE_KEY = 'cliora:acp-bookmarks';

const EMPTY: readonly string[] = Object.freeze([]);
const bySession = new Map<string, readonly string[]>();
const listeners = new Set<() => void>();
let hydratedStorage: Storage | null = null;

function storageHandle(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function notify() {
  for (const listener of [...listeners]) listener();
}

function trimSessions(map: Map<string, readonly string[]>) {
  while (map.size > ACP_BOOKMARKS_MAX_SESSIONS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function cleanList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const list: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const id = entry.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    list.push(id);
  }
  return list.slice(-ACP_BOOKMARKS_MAX_PER_SESSION);
}

function hydrate(storage: Storage) {
  hydratedStorage = storage;
  bySession.clear();
  let parsed: unknown = null;
  try {
    const raw = storage.getItem(ACP_BOOKMARKS_STORAGE_KEY);
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  for (const [rawId, rawList] of Object.entries(parsed as Record<string, unknown>)) {
    const sessionId = rawId.trim();
    const list = cleanList(rawList);
    if (sessionId && list.length) bySession.set(sessionId, Object.freeze(list));
  }
  trimSessions(bySession);
}

function ensureHydrated() {
  const storage = storageHandle();
  if (!storage || storage === hydratedStorage) return;
  hydrate(storage);
}

function persist() {
  trimSessions(bySession);
  const storage = storageHandle();
  if (!storage) return;
  try {
    if (bySession.size === 0) storage.removeItem(ACP_BOOKMARKS_STORAGE_KEY);
    else storage.setItem(ACP_BOOKMARKS_STORAGE_KEY, JSON.stringify(Object.fromEntries(bySession)));
  } catch {
    // Quota exceeded or restricted storage: stay functional in memory.
  }
}

/** Stores a session's list as the most recently used one. */
function commit(sessionId: string, list: readonly string[]) {
  bySession.delete(sessionId);
  if (list.length) bySession.set(sessionId, Object.freeze(list.slice(-ACP_BOOKMARKS_MAX_PER_SESSION)));
  persist();
  notify();
}

/** Re-reads the stored bookmarks (a reload, or a test changing localStorage directly). */
export function reloadBookmarksFromStorage(): void {
  const storage = storageHandle();
  if (!storage) return;
  hydrate(storage);
  notify();
}

export function subscribeBookmarks(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** A session's bookmarked message ids, oldest first. */
export function readBookmarks(sessionId: string): readonly string[] {
  const key = sessionId.trim();
  if (!key) return EMPTY;
  ensureHydrated();
  return bySession.get(key) ?? EMPTY;
}

export function isBookmarked(sessionId: string, messageId: string): boolean {
  return readBookmarks(sessionId).includes(messageId);
}

/** Adds or removes one bookmark; returns whether the message is bookmarked now. */
export function toggleBookmark(sessionId: string, messageId: string): boolean {
  const key = sessionId.trim();
  const id = messageId.trim();
  if (!key || !id) return false;
  ensureHydrated();
  const existing = bySession.get(key) ?? EMPTY;
  if (existing.includes(id)) {
    commit(key, existing.filter((item) => item !== id));
    return false;
  }
  commit(key, [...existing, id]);
  return true;
}

export function clearBookmarks(sessionId: string): void {
  const key = sessionId.trim();
  if (!key) return;
  ensureHydrated();
  if (!bySession.has(key)) return;
  bySession.delete(key);
  persist();
  notify();
}

/** Moves a session's bookmarks to the id it was restored under. */
export function remapBookmarks(fromSessionId: string, toSessionId: string): void {
  const from = fromSessionId.trim();
  const to = toSessionId.trim();
  if (!from || !to || from === to) return;
  ensureHydrated();
  const existing = bySession.get(from);
  if (!existing?.length) return;
  bySession.delete(from);
  const target = bySession.get(to) ?? EMPTY;
  commit(to, [...target, ...existing.filter((id) => !target.includes(id))]);
}

/** The bookmarked items in timeline order: the order a jump walks them in. */
export function bookmarksInTimeline(timeline: readonly AcpTimelineItem[], bookmarks: readonly string[]): string[] {
  if (!bookmarks.length) return [];
  const marked = new Set(bookmarks);
  return timeline.filter((item) => marked.has(item.id)).map((item) => item.id);
}

/**
 * The next (+1) or previous (-1) bookmark from `current`, wrapping around the ends.
 * Without a current one (or one no longer bookmarked) it starts at the first or last.
 */
export function cycleBookmark(ordered: readonly string[], current: string | null, delta: -1 | 1): string | null {
  if (!ordered.length) return null;
  const at = current ? ordered.indexOf(current) : -1;
  if (at < 0) return delta > 0 ? ordered[0] : ordered[ordered.length - 1];
  return ordered[(at + delta + ordered.length) % ordered.length];
}

/** Whether Alt+B (next) or Alt+Shift+B (previous) asks for a bookmark jump. */
export function bookmarkJumpDelta(event: Pick<KeyboardEvent, 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'key' | 'code'> & { isComposing?: boolean }): -1 | 1 | null {
  if (event.isComposing || !event.altKey || event.ctrlKey || event.metaKey) return null;
  // Option+B on macOS reports a dead key, so match the physical key as well.
  if (event.code !== 'KeyB' && event.key.toLowerCase() !== 'b') return null;
  return event.shiftKey ? -1 : 1;
}

/** One session's bookmarks, re-rendering only when they change. */
export function useSessionBookmarks(sessionId: string): readonly string[] {
  const read = useCallback(() => readBookmarks(sessionId), [sessionId]);
  return useSyncExternalStore(subscribeBookmarks, read, read);
}

/** Whether one message is bookmarked; only that message re-renders when it flips. */
export function useMessageBookmarked(sessionId: string, messageId: string): boolean {
  const read = useCallback(() => isBookmarked(sessionId, messageId), [sessionId, messageId]);
  return useSyncExternalStore(subscribeBookmarks, read, read);
}
