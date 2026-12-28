import { useRef, useState } from 'react';
import type { AcpDiffComment } from '../../../../src/features/sessions/acp/diffCommentsModel.ts';
import type { DraftStorageLike } from '../../models/companionModels.ts';

export type Line = Pick<AcpDiffComment, 'side' | 'line' | 'lineKind' | 'codeExcerpt'>;
/** A new note on a line, or a saved note that is being changed. */
export type NoteTarget = { line: Line } | { id: string };

export const MOBILE_NOTE_DRAFTS_STORAGE_KEY = 'cliora.mobile.noteDrafts.v1';
export const MOBILE_NOTE_DRAFTS_MAX_ENTRIES = 30;
export const MOBILE_NOTE_DRAFTS_MAX_CHARS = 64 * 1024;

export type UnsavedNoteRecord = {
  target: NoteTarget;
  text: string;
  saved: string;
  updatedAt?: number;
};

/** Texts nobody saved yet, by conversation and file. Persisted to localStorage with LRU cap (R6). */
const unsaved = new Map<string, UnsavedNoteRecord>();
let hydratedStorage: DraftStorageLike | null = null;

const keyOf = (commentKey: string, path: string) => `${commentKey}\n${path}`;

function resolveStorage(storage?: DraftStorageLike | null): DraftStorageLike | null {
  if (storage !== undefined) return storage;
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
    return null;
  } catch {
    return null;
  }
}

function sanitizeLine(raw: unknown): Line | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.line !== 'number' || !Number.isFinite(rec.line) || rec.line < 1) return null;
  const side: Line['side'] = rec.side === 'old' ? 'old' : 'new';
  const lineKind: Line['lineKind'] = rec.lineKind === 'add' || rec.lineKind === 'delete'
    ? rec.lineKind
    : 'context';
  const codeExcerpt = typeof rec.codeExcerpt === 'string' ? rec.codeExcerpt : '';
  return { side, line: Math.floor(rec.line), lineKind, codeExcerpt };
}

function sanitizeTarget(raw: unknown): NoteTarget | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.id === 'string' && rec.id.trim()) {
    return { id: rec.id.trim() };
  }
  const line = sanitizeLine(rec.line);
  return line ? { line } : null;
}

function sanitizeRecord(raw: unknown): UnsavedNoteRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const target = sanitizeTarget(rec.target);
  if (!target) return null;
  if (typeof rec.text !== 'string' || !rec.text.trim()) return null;
  const saved = typeof rec.saved === 'string' ? rec.saved : '';
  if (rec.text === saved) return null;
  const updatedAt = typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : Date.now();
  return { target, text: rec.text, saved, updatedAt };
}

function targetSize(target: NoteTarget): number {
  return 'id' in target ? target.id.length : target.line.codeExcerpt.length;
}

function entrySize(key: string, record: UnsavedNoteRecord): number {
  return key.length + targetSize(record.target) + record.text.length + record.saved.length;
}

function trimToLruBounds(): void {
  let totalChars = 0;
  for (const [k, rec] of unsaved.entries()) {
    totalChars += entrySize(k, rec);
  }
  while (
    unsaved.size > MOBILE_NOTE_DRAFTS_MAX_ENTRIES ||
    (totalChars > MOBILE_NOTE_DRAFTS_MAX_CHARS && unsaved.size > 1)
  ) {
    const oldestKey = unsaved.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = unsaved.get(oldestKey);
    unsaved.delete(oldestKey);
    if (oldest) totalChars -= entrySize(oldestKey, oldest);
  }
}

function hydrateFromStorage(store: DraftStorageLike, replaceOnEmpty: boolean): void {
  let raw: string | null = null;
  try {
    raw = store.getItem(MOBILE_NOTE_DRAFTS_STORAGE_KEY);
  } catch {
    hydratedStorage = store;
    return;
  }
  hydratedStorage = store;
  if (!raw) {
    if (replaceOnEmpty) unsaved.clear();
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    if (replaceOnEmpty) unsaved.clear();
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    if (replaceOnEmpty) unsaved.clear();
    return;
  }
  const restored = new Map<string, UnsavedNoteRecord>();
  for (const [k, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!k.includes('\n')) continue;
    const clean = sanitizeRecord(value);
    if (clean) restored.set(k, clean);
  }
  unsaved.clear();
  for (const [k, v] of restored.entries()) unsaved.set(k, v);
  trimToLruBounds();
}

function ensureHydrated(storage?: DraftStorageLike | null): void {
  const store = resolveStorage(storage);
  if (!store || store === hydratedStorage) return;
  hydrateFromStorage(store, hydratedStorage !== null);
}

function persistUnsaved(storage?: DraftStorageLike | null): void {
  trimToLruBounds();
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    if (unsaved.size === 0) {
      store.removeItem(MOBILE_NOTE_DRAFTS_STORAGE_KEY);
      return;
    }
    store.setItem(MOBILE_NOTE_DRAFTS_STORAGE_KEY, JSON.stringify(Object.fromEntries(unsaved)));
  } catch {
    // Quota exceeded or restricted storage: evict oldest and retry once, otherwise stay functional in memory.
    try {
      while (unsaved.size > 1) {
        const oldestKey = unsaved.keys().next().value;
        if (oldestKey === undefined) break;
        unsaved.delete(oldestKey);
      }
      if (unsaved.size > 0) {
        store.setItem(MOBILE_NOTE_DRAFTS_STORAGE_KEY, JSON.stringify(Object.fromEntries(unsaved)));
      }
    } catch {
      // Keep working copy in memory.
    }
  }
}

/** Re-reads persisted unsaved diff notes (for page reload simulations or unit tests). */
export function reloadNoteDraftsFromStorage(storage?: DraftStorageLike | null): void {
  const store = resolveStorage(storage);
  if (!store) {
    unsaved.clear();
    hydratedStorage = null;
    return;
  }
  hydratedStorage = null;
  hydrateFromStorage(store, true);
}

export function readUnsavedNote(
  commentKey: string,
  path: string,
  storage?: DraftStorageLike | null,
): UnsavedNoteRecord | null {
  ensureHydrated(storage);
  return unsaved.get(keyOf(commentKey, path)) ?? null;
}

export function saveUnsavedNote(
  commentKey: string,
  path: string,
  draft: { target: NoteTarget; text: string; saved: string },
  storage?: DraftStorageLike | null,
): boolean {
  ensureHydrated(storage);
  const key = keyOf(commentKey, path);
  if (!draft.text.trim() || draft.text === draft.saved) {
    if (unsaved.delete(key)) persistUnsaved(storage);
    return false;
  }
  // Delete and re-insert so iteration order tracks MRU.
  unsaved.delete(key);
  unsaved.set(key, {
    target: draft.target,
    text: draft.text,
    saved: draft.saved,
    updatedAt: Date.now(),
  });
  persistUnsaved(storage);
  return true;
}

export function clearUnsavedNote(
  commentKey: string,
  path: string,
  storage?: DraftStorageLike | null,
): boolean {
  ensureHydrated(storage);
  const removed = unsaved.delete(keyOf(commentKey, path));
  if (removed) persistUnsaved(storage);
  return removed;
}

export function hasUnsavedNote(commentKey: string, path: string, storage?: DraftStorageLike | null): boolean {
  ensureHydrated(storage);
  return unsaved.has(keyOf(commentKey, path));
}

/** The files of a conversation with such a text, also when they are no longer among the changes. */
export function unsavedNotePaths(commentKey: string, storage?: DraftStorageLike | null): string[] {
  ensureHydrated(storage);
  const prefix = keyOf(commentKey, '');
  return [...unsaved.keys()]
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(commentKey.length + 1));
}

/** Clears every unsaved note belonging to one conversation (`commentKey = <hostKey>::<sessionId>`). */
export function clearSessionNoteDrafts(commentKey: string, storage?: DraftStorageLike | null): number {
  ensureHydrated(storage);
  const prefix = keyOf(commentKey, '');
  let removed = 0;
  for (const key of [...unsaved.keys()]) {
    if (key.startsWith(prefix)) {
      unsaved.delete(key);
      removed += 1;
    }
  }
  if (removed > 0) persistUnsaved(storage);
  return removed;
}

/** Purges every unsaved diff note belonging to `hostId` (keys whose `commentKey` starts with `<hostKey>::`). */
export function purgeHostNoteDrafts(hostId: string | null | undefined, storage?: DraftStorageLike | null): number {
  ensureHydrated(storage);
  const hostKey = (hostId ?? '').trim() || 'default';
  const prefix = `${hostKey}::`;
  let removed = 0;
  for (const key of [...unsaved.keys()]) {
    if (key.startsWith(prefix)) {
      unsaved.delete(key);
      removed += 1;
    }
  }
  if (removed > 0) persistUnsaved(storage);
  return removed;
}

/** The one note of a file that is being written. Leaving the file or reloading keeps it; cancel and save drop it. */
export function useNoteDraft(commentKey: string, path: string) {
  const [target, setTarget] = useState<NoteTarget | null>(() => readUnsavedNote(commentKey, path)?.target ?? null);
  /** Outlives the editor, which is mounted anew when its line moves. */
  const initial = readUnsavedNote(commentKey, path);
  const text = useRef(initial?.text ?? '');
  const saved = useRef(initial?.saved ?? '');

  const isDirty = () => Boolean(text.current.trim()) && text.current !== saved.current;
  const keep = (next: NoteTarget | null) => {
    if (next && isDirty()) {
      saveUnsavedNote(commentKey, path, { target: next, text: text.current, saved: saved.current });
    } else {
      clearUnsavedNote(commentKey, path);
    }
  };
  /** Takes the text along to another line. */
  const move = (next: NoteTarget | null) => {
    keep(next);
    setTarget(next);
  };
  const start = (next: NoteTarget | null, body = '') => {
    text.current = body;
    saved.current = body;
    move(next);
  };
  return {
    target, text, isDirty, move, start,
    close: () => start(null),
    write: (value: string) => {
      text.current = value;
      keep(target);
    },
  };
}
