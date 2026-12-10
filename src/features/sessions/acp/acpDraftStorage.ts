/**
 * Pure-frontend plain-text draft persistence for ACP sessions (R9, ADR-1).
 * Keyed by sessionId in `localStorage` with bounded entry count and character length,
 * silently falling back to an in-memory map when storage is unavailable or full.
 * Never persists binary/base64 image attachments: the pictures and files a draft carries
 * are kept by the host (`acp.setDraftAttachments`, ADR-6). A long pasted block is saved
 * here expanded, as the text it stands for, so a draft is bounded like a prompt.
 */

export const ACP_DRAFT_STORAGE_KEY = 'cliora:acp-drafts';
/** Records sessions whose draft attachments exceeded the 24 MiB save bound so a reload
 *  or restore still informs the reader instead of dropping them silently (R6, ADR-10). */
export const ACP_DRAFT_UNSAVED_ATTACHMENTS_KEY = 'cliora:acp-draft-unsaved';
/** Dispatched on `window` with the new session id once a restored conversation's draft
 *  attachments were moved to it, so an input already showing it reads them again. */
export const ACP_DRAFT_ATTACHMENTS_MOVED_EVENT = 'cliora:acp-draft-attachments-moved';
/** The same bound as a conversation prompt (`MAX_PROMPT_CHARS` in the host). */
export const ACP_DRAFT_MAX_CHARS = 200_000;
export const ACP_DRAFT_MAX_ENTRIES = 40;

const memoryDrafts = new Map<string, string>();
const memoryUnsaved = new Set<string>();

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
      return;
    }
  } catch {
    return;
  }
  // Over the storage quota, the oldest drafts give way to the newest one; the
  // in-memory copy keeps them all for this run.
  const stored = { ...entries };
  for (;;) {
    try {
      store.setItem(ACP_DRAFT_STORAGE_KEY, JSON.stringify(stored));
      return;
    } catch {
      const oldest = Object.keys(stored)[0];
      if (oldest === undefined || Object.keys(stored).length <= 1) return;
      delete stored[oldest];
    }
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

function readUnsavedKeys(): string[] {
  const store = storage();
  if (!store) return [...memoryUnsaved];
  try {
    const raw = store.getItem(ACP_DRAFT_UNSAVED_ATTACHMENTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string' && item.length > 0)
      : [];
  } catch {
    return [...memoryUnsaved];
  }
}

function writeUnsavedKeys(keys: string[]): void {
  const bounded = keys.slice(-ACP_DRAFT_MAX_ENTRIES);
  memoryUnsaved.clear();
  for (const key of bounded) memoryUnsaved.add(key);
  const store = storage();
  if (!store) return;
  try {
    if (!bounded.length) store.removeItem(ACP_DRAFT_UNSAVED_ATTACHMENTS_KEY);
    else store.setItem(ACP_DRAFT_UNSAVED_ATTACHMENTS_KEY, JSON.stringify(bounded));
  } catch {
    // Ignore storage quota / privacy-mode failures; memory fallback stays current.
  }
}

export function hasUnsavedAcpDraftAttachments(sessionId: string): boolean {
  return Boolean(sessionId) && readUnsavedKeys().includes(sessionId);
}

export function markUnsavedAcpDraftAttachments(sessionId: string): void {
  if (!sessionId) return;
  const next = readUnsavedKeys().filter((item) => item !== sessionId);
  next.push(sessionId);
  writeUnsavedKeys(next);
}

export function clearUnsavedAcpDraftAttachments(sessionId: string): void {
  if (!sessionId) return;
  const current = readUnsavedKeys();
  const next = current.filter((item) => item !== sessionId);
  if (next.length !== current.length) {
    writeUnsavedKeys(next);
  } else {
    memoryUnsaved.delete(sessionId);
  }
}

export function remapUnsavedAcpDraftAttachments(fromSessionId: string, toSessionId: string): boolean {
  if (!fromSessionId || !toSessionId || fromSessionId === toSessionId) return false;
  const current = readUnsavedKeys();
  if (!current.includes(fromSessionId)) return false;
  const next = current.filter((item) => item !== fromSessionId && item !== toSessionId);
  next.push(toSessionId);
  writeUnsavedKeys(next);
  return true;
}

export function clearAcpDraft(sessionId: string, options?: { keepUnsavedAttachments?: boolean }): void {
  if (!sessionId) return;
  if (!options?.keepUnsavedAttachments) {
    clearUnsavedAcpDraftAttachments(sessionId);
  }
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
  const remappedUnsaved = remapUnsavedAcpDraftAttachments(fromSessionId, toSessionId);
  if (remappedUnsaved && typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent(ACP_DRAFT_ATTACHMENTS_MOVED_EVENT, { detail: toSessionId }));
  }
  const all = readAll();
  if (!Object.hasOwn(all, fromSessionId)) return;
  const value = all[fromSessionId];
  delete all[fromSessionId];
  if (!Object.hasOwn(all, toSessionId) && value.trim()) {
    all[toSessionId] = value;
  }
  writeAll(all);
}
