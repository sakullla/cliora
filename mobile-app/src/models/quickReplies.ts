/** Short replies kept on this phone for every computer. They are part of the backup. */

import type { DraftStorageLike } from './companionModels.ts';

export const QUICK_REPLIES_KEY = 'cliora.mobile.quickReplies';
export const MAX_QUICK_REPLIES = 12;
export const MAX_QUICK_REPLY_CHARS = 500;

export type QuickReplies = {
  enabled: boolean;
  /** Null until something was changed: then the built-in ones are offered, in the language of the app. */
  items: string[] | null;
};

const BUILT_IN: QuickReplies = { enabled: true, items: null };

/** One reply as it is kept: no blank ends, bounded. Empty when there is nothing to keep. */
export const cleanQuickReply = (text: string): string =>
  Array.from(text.trim()).slice(0, MAX_QUICK_REPLY_CHARS).join('').trim();

/** Reads stored or imported data. Null when it is not a list of replies at all. */
export function parseQuickReplies(value: unknown): QuickReplies | null {
  if (!value || typeof value !== 'object') return null;
  const { enabled, items } = value as { enabled?: unknown; items?: unknown };
  if (items !== null && items !== undefined && !Array.isArray(items)) return null;
  return {
    enabled: enabled !== false,
    items: Array.isArray(items)
      ? items.filter((item): item is string => typeof item === 'string').map(cleanQuickReply)
        .filter(Boolean).slice(0, MAX_QUICK_REPLIES)
      : null,
  };
}

export function moveQuickReply(items: readonly string[], index: number, delta: 1 | -1): string[] {
  const next = [...items];
  const to = index + delta;
  if (index < 0 || index >= next.length || to < 0 || to >= next.length) return next;
  [next[index], next[to]] = [next[to], next[index]];
  return next;
}

export function createQuickReplies(storage?: DraftStorageLike | null) {
  const listeners = new Set<() => void>();
  const store = () => {
    try {
      return storage === undefined ? globalThis.localStorage : storage;
    } catch {
      return null;
    }
  };
  let current: QuickReplies | null = null;
  const read = (): QuickReplies => {
    if (current) return current;
    try {
      current = parseQuickReplies(JSON.parse(store()?.getItem(QUICK_REPLIES_KEY) ?? 'null'));
    } catch {
      current = null;
    }
    return (current ??= BUILT_IN);
  };
  return {
    read,
    set(patch: Partial<QuickReplies>) {
      current = parseQuickReplies({ ...read(), ...patch }) ?? BUILT_IN;
      try {
        store()?.setItem(QUICK_REPLIES_KEY, JSON.stringify(current));
      } catch {
        // They last until the app is closed.
      }
      listeners.forEach((listener) => listener());
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const quickReplies = createQuickReplies();

/** Puts text after what is already written, which stays as it is. */
export function appendToDraft(draft: string, text: string): string {
  if (!draft.trim()) return text;
  return `${draft}${/\n$/.test(draft) ? '' : '\n'}${text}`;
}
