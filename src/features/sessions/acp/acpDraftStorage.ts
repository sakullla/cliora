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
/** Debounce window (ms) before persisting typed draft edits to `localStorage`. */
export const ACP_DRAFT_DEBOUNCE_MS = 600;
/** Maximum wait (ms) for `requestIdleCallback` before forcing a scheduled draft flush. */
const ACP_DRAFT_IDLE_TIMEOUT_MS = 1000;

const memoryDrafts = new Map<string, string>();
const memoryUnsaved = new Set<string>();

let cachedDrafts: Map<string, string> | null = null;
let cachedUnsaved: string[] | null = null;
let cachedStorageRef: Storage | null = null;
let storageListenerWindow: Window | null = null;

function storage(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function handleCrossWindowStorage(event: StorageEvent): void {
  if (event.key === null || event.key === ACP_DRAFT_STORAGE_KEY) {
    cachedDrafts = null;
  }
  if (event.key === null || event.key === ACP_DRAFT_UNSAVED_ATTACHMENTS_KEY) {
    cachedUnsaved = null;
  }
}

function syncStorageContext(): Storage | null {
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function' && storageListenerWindow !== window) {
    if (storageListenerWindow && typeof storageListenerWindow.removeEventListener === 'function') {
      try {
        storageListenerWindow.removeEventListener('storage', handleCrossWindowStorage);
      } catch {
        // Ignore teardown failures on mock windows.
      }
    }
    window.addEventListener('storage', handleCrossWindowStorage);
    storageListenerWindow = window;
  }
  const store = storage();
  if (store !== cachedStorageRef) {
    cachedDrafts = null;
    cachedUnsaved = null;
    cachedStorageRef = store;
  }
  return store;
}

/** Drops the in-memory cache so the next read re-hydrates from `localStorage`. */
export function invalidateAcpDraftCache(): void {
  cachedDrafts = null;
  cachedUnsaved = null;
}

function loadDrafts(): Map<string, string> {
  const store = syncStorageContext();
  if (cachedDrafts !== null) return cachedDrafts;
  const loaded = new Map<string, string>();
  if (!store) {
    for (const [key, value] of memoryDrafts.entries()) loaded.set(key, value);
    cachedDrafts = loaded;
    return loaded;
  }
  try {
    const raw = store.getItem(ACP_DRAFT_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof key === 'string' && key && typeof value === 'string' && value.trim()) {
            loaded.set(key, value.length > ACP_DRAFT_MAX_CHARS ? value.slice(0, ACP_DRAFT_MAX_CHARS) : value);
          }
        }
      }
    }
    while (loaded.size > ACP_DRAFT_MAX_ENTRIES) {
      const oldest = loaded.keys().next().value;
      if (oldest !== undefined) loaded.delete(oldest);
    }
    memoryDrafts.clear();
    for (const [key, value] of loaded.entries()) memoryDrafts.set(key, value);
    cachedDrafts = loaded;
    return loaded;
  } catch {
    for (const [key, value] of memoryDrafts.entries()) loaded.set(key, value);
    cachedDrafts = loaded;
    return loaded;
  }
}

function persistDrafts(drafts: Map<string, string>): void {
  while (drafts.size > ACP_DRAFT_MAX_ENTRIES) {
    const oldest = drafts.keys().next().value;
    if (oldest !== undefined) drafts.delete(oldest);
  }
  cachedDrafts = drafts;
  memoryDrafts.clear();
  for (const [key, value] of drafts.entries()) {
    memoryDrafts.set(key, value);
  }
  const store = syncStorageContext();
  if (!store) return;
  try {
    if (drafts.size === 0) {
      store.removeItem(ACP_DRAFT_STORAGE_KEY);
      return;
    }
  } catch {
    return;
  }
  // Over the storage quota, the oldest drafts give way to the newest one; the
  // in-memory copy keeps them all for this run.
  const stored: Record<string, string> = {};
  for (const [key, value] of drafts.entries()) stored[key] = value;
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
  return loadDrafts().get(sessionId) ?? '';
}

export function writeAcpDraft(sessionId: string, text: string): void {
  if (!sessionId) return;
  const drafts = loadDrafts();
  if (!text.trim()) {
    if (!drafts.has(sessionId)) return;
    drafts.delete(sessionId);
    persistDrafts(drafts);
    return;
  }
  const bounded = text.length > ACP_DRAFT_MAX_CHARS ? text.slice(0, ACP_DRAFT_MAX_CHARS) : text;
  if (drafts.get(sessionId) === bounded) {
    let lastKey: string | undefined;
    for (const key of drafts.keys()) lastKey = key;
    if (lastKey === sessionId) return;
  }
  // Refresh LRU order by deleting and re-inserting at the tail.
  if (drafts.has(sessionId)) drafts.delete(sessionId);
  drafts.set(sessionId, bounded);
  persistDrafts(drafts);
}

/**
 * Schedules a debounced draft flush (default 600ms) and prefers `requestIdleCallback`
 * so serializing drafts to `localStorage` never interrupts active typing frames.
 * Returns a cancellation function that clears both timeout and pending idle work.
 */
export function scheduleIdleDraftFlush(
  flush: () => void,
  delayMs = ACP_DRAFT_DEBOUNCE_MS,
): () => void {
  let cancelled = false;
  let idleHandle: number | null = null;
  const win = typeof window !== 'undefined' ? window : null;
  const timer = setTimeout(() => {
    if (cancelled) return;
    if (win && typeof win.requestIdleCallback === 'function') {
      idleHandle = win.requestIdleCallback(() => {
        idleHandle = null;
        if (!cancelled) flush();
      }, { timeout: ACP_DRAFT_IDLE_TIMEOUT_MS });
      return;
    }
    flush();
  }, delayMs);
  return () => {
    cancelled = true;
    clearTimeout(timer);
    if (idleHandle !== null && win && typeof win.cancelIdleCallback === 'function') {
      win.cancelIdleCallback(idleHandle);
      idleHandle = null;
    }
  };
}

function readUnsavedKeys(): string[] {
  const store = syncStorageContext();
  if (cachedUnsaved !== null) return cachedUnsaved;
  if (!store) {
    cachedUnsaved = [...memoryUnsaved];
    return cachedUnsaved;
  }
  try {
    const raw = store.getItem(ACP_DRAFT_UNSAVED_ATTACHMENTS_KEY);
    if (!raw) {
      cachedUnsaved = [];
      return cachedUnsaved;
    }
    const parsed = JSON.parse(raw) as unknown;
    const keys = Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string' && item.length > 0)
      : [];
    cachedUnsaved = keys;
    memoryUnsaved.clear();
    for (const key of keys) memoryUnsaved.add(key);
    return keys;
  } catch {
    cachedUnsaved = [...memoryUnsaved];
    return cachedUnsaved;
  }
}

function writeUnsavedKeys(keys: string[]): void {
  const bounded = keys.slice(-ACP_DRAFT_MAX_ENTRIES);
  cachedUnsaved = bounded;
  memoryUnsaved.clear();
  for (const key of bounded) memoryUnsaved.add(key);
  const store = syncStorageContext();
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
  const drafts = loadDrafts();
  if (!drafts.has(sessionId)) {
    memoryDrafts.delete(sessionId);
    return;
  }
  drafts.delete(sessionId);
  persistDrafts(drafts);
}

export function remapAcpDraft(fromSessionId: string, toSessionId: string): void {
  if (!fromSessionId || !toSessionId || fromSessionId === toSessionId) return;
  const remappedUnsaved = remapUnsavedAcpDraftAttachments(fromSessionId, toSessionId);
  if (remappedUnsaved && typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent(ACP_DRAFT_ATTACHMENTS_MOVED_EVENT, { detail: toSessionId }));
  }
  const drafts = loadDrafts();
  if (!drafts.has(fromSessionId)) return;
  const value = drafts.get(fromSessionId)!;
  drafts.delete(fromSessionId);
  if (!drafts.has(toSessionId) && value.trim()) {
    drafts.set(toSessionId, value);
  }
  persistDrafts(drafts);
}
