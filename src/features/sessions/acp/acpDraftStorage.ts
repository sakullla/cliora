/**
 * Pure-frontend plain-text draft persistence for ACP sessions (R9, ADR-1).
 * Keyed by sessionId in `localStorage` with bounded entry count and character length,
 * silently falling back to an in-memory map when storage is unavailable or full.
 * Never persists binary/base64 image attachments.
 */

export const ACP_DRAFT_STORAGE_KEY = 'cliora:acp-drafts';
export const ACP_DRAFT_MAX_CHARS = 50_000;
export const ACP_DRAFT_MAX_ENTRIES = 40;

const memoryDrafts = new Map<string, string>();

function storage(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function readAll(): Record<string, string> {
  const store = storage();
  if (!store) {
    return Object.fromEntries(memoryDrafts.entries());
  }
  try {
    const raw = store.getItem(ACP_DRAFT_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof key === 'string' && key && typeof value === 'string' && value.trim()) {
        clean[key] = value.length > ACP_DRAFT_MAX_CHARS ? value.slice(0, ACP_DRAFT_MAX_CHARS) : value;
      }
    }
    return clean;
  } catch {
    return Object.fromEntries(memoryDrafts.entries());
  }
}

function writeAll(entries: Record<string, string>) {
  const keys = Object.keys(entries);
  while (keys.length > ACP_DRAFT_MAX_ENTRIES) {
    const oldest = keys.shift();
    if (oldest !== undefined) delete entries[oldest];
  }
  memoryDrafts.clear();
  for (const [key, value] of Object.entries(entries)) {
    memoryDrafts.set(key, value);
  }
  const store = storage();
  if (!store) return;
  try {
    if (keys.length === 0) {
      store.removeItem(ACP_DRAFT_STORAGE_KEY);
    } else {
      store.setItem(ACP_DRAFT_STORAGE_KEY, JSON.stringify(entries));
    }
  } catch {
    // Storage quota exceeded or blocked: keep in-memory fallback silently.
  }
}

export function readAcpDraft(sessionId: string): string {
  if (!sessionId) return '';
  const all = readAll();
  return all[sessionId] ?? '';
}

export function writeAcpDraft(sessionId: string, text: string): void {
  if (!sessionId) return;
  const all = readAll();
  if (!text.trim()) {
    if (!Object.hasOwn(all, sessionId)) return;
    delete all[sessionId];
    writeAll(all);
    return;
  }
  const bounded = text.length > ACP_DRAFT_MAX_CHARS ? text.slice(0, ACP_DRAFT_MAX_CHARS) : text;
  // Refresh LRU order by deleting and re-inserting at the tail.
  if (Object.hasOwn(all, sessionId)) delete all[sessionId];
  all[sessionId] = bounded;
  writeAll(all);
}

export function clearAcpDraft(sessionId: string): void {
  if (!sessionId) return;
  const all = readAll();
  if (!Object.hasOwn(all, sessionId)) {
    memoryDrafts.delete(sessionId);
    return;
  }
  delete all[sessionId];
  writeAll(all);
}

export function remapAcpDraft(fromSessionId: string, toSessionId: string): void {
  if (!fromSessionId || !toSessionId || fromSessionId === toSessionId) return;
  const all = readAll();
  if (!Object.hasOwn(all, fromSessionId)) return;
  const value = all[fromSessionId];
  delete all[fromSessionId];
  if (!Object.hasOwn(all, toSessionId) && value.trim()) {
    all[toSessionId] = value;
  }
  writeAll(all);
}
