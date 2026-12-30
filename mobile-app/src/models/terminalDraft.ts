/**
 * Unsent terminal input, by computer and session. It can hold a password, so it lives in the memory of the app
 * only: a reload, a closed terminal and a removed computer end it, and nothing here touches the storage.
 */

const drafts = new Map<string, string>();
const listeners = new Set<() => void>();

const keyOf = (hostId: string, sessionId: string) => JSON.stringify([hostId, sessionId]);

export function readTerminalDraft(hostId: string, sessionId: string): string {
  return drafts.get(keyOf(hostId, sessionId)) ?? '';
}

export function setTerminalDraft(hostId: string, sessionId: string, next: string | ((draft: string) => string)): void {
  const key = keyOf(hostId, sessionId);
  const before = drafts.get(key) ?? '';
  const text = typeof next === 'function' ? next(before) : next;
  if (text === before) return;
  if (text) drafts.set(key, text);
  else drafts.delete(key);
  listeners.forEach((listener) => listener());
}

/** Drops the drafts of the terminals of a computer that no longer run. */
export function pruneTerminalDrafts(hostId: string, sessions: readonly { id: string; running: boolean }[]): void {
  const running = new Set(sessions.filter((session) => session.running).map((session) => session.id));
  for (const key of [...drafts.keys()]) {
    const [host, session] = JSON.parse(key) as [string, string];
    if (host === hostId && !running.has(session)) setTerminalDraft(host, session, '');
  }
}

export function subscribeTerminalDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Puts text at `at`, with a separator where it would touch other words. `caret` is behind the new text. */
export function insertIntoDraft(
  draft: string, text: string, at: number, separator: ' ' | '\n',
): { draft: string; caret: number } {
  const before = draft.slice(0, at);
  const after = draft.slice(at);
  const lead = before && !/\s$/.test(before) ? separator : '';
  const trail = after && !/^\s/.test(after) ? separator : '';
  return { draft: before + lead + text + trail + after, caret: before.length + lead.length + text.length };
}
