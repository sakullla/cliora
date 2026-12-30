/**
 * What this phone has read, per computer. Nothing of it is sent to the desktop.
 * Tested by tests/native/mobile-read-state.test.mjs.
 *
 * An entry holds the last result that was compared (`marker`) and whether something came after the last visit.
 * A different marker is not always news: a desktop that restarts restores a conversation under another id, without
 * the turn and often with other message ids. Until a turn ends there, only the marker is taken over.
 */

import type { AcpReplyMarker, AcpSessionSnapshot, AcpSessionSummary, WorkbenchSession } from '../types/companion.ts';
import type { DraftStorageLike } from './companionModels.ts';

export const READ_STATE_PREFIX = 'cliora.mobile.readState.v1.';
export const MAX_READ_ENTRIES = 200;

type SessionEntry = {
  kind: 'acp';
  /** The id of the conversation while the desktop runs. */
  id: string;
  marker: AcpReplyMarker;
  unread: boolean;
  /** Everything up to this event of `id` was on the screen. */
  seq: number;
  /** Restored, and no turn has ended since. */
  restored?: boolean;
  at: number;
};
type TerminalEntry = { kind: 'pty'; id: string; running: boolean; unread: boolean; at: number };
type Entry = SessionEntry | TerminalEntry;
type Entries = Record<string, Entry>;

type ObservedSession = Pick<AcpSessionSummary, 'id' | 'tool_id' | 'state' | 'seq' | 'native_id' | 'reply_marker'>;
type ObservedTerminal = Pick<WorkbenchSession, 'id' | 'running'>;
type SeenSnapshot = Pick<AcpSessionSnapshot,
  'id' | 'toolId' | 'nativeSessionId' | 'state' | 'seq' | 'timeline' | 'lastTurnReason' | 'endReason'>;

/** A turn goes on: what it says so far is not a result yet. */
const BUSY = new Set(['starting', 'running', 'stopping', 'waiting_permission']);
const ENDED = new Set(['closed', 'failed']);
/** Ends that are nobody's result. They count only when they left a reply. */
const BROKEN_OFF = new Set(['cancelled', 'disconnected']);

const nativeKey = (toolId: string, nativeId: string) => JSON.stringify(['acp', toolId, nativeId]);
const sessionKey = (id: string) => JSON.stringify(['acp', id]);
const terminalKey = (id: string) => JSON.stringify(['pty', id]);

/** Whether `next` holds something that came after `base`, within one run of the desktop. */
export function isNewResult(base: AcpReplyMarker, next: AcpReplyMarker): boolean {
  if (!next.outcome) return false;
  const turnEnded = Boolean(next.turn_id) && next.turn_id !== base.turn_id;
  const otherReply = Boolean(next.message_id) && next.message_id !== base.message_id;
  if (BROKEN_OFF.has(next.outcome)) return otherReply || (turnEnded && next.length > base.length);
  return turnEnded || otherReply || next.outcome !== base.outcome;
}

/** The marker the desktop would send for this conversation. */
export function markerOf(snapshot: SeenSnapshot): AcpReplyMarker {
  let reply: { id: string; text: string } | null = null;
  let turnId: string | null = null;
  for (let i = snapshot.timeline.length - 1; i >= 0 && !(reply && turnId); i -= 1) {
    const item = snapshot.timeline[i];
    if (!turnId && item.kind === 'turn') turnId = item.turnId;
    if (!reply && item.kind === 'message' && item.role === 'agent' && !item.subagent) reply = item;
  }
  const { endReason, lastTurnReason } = snapshot;
  return {
    message_id: reply?.id ?? null,
    length: reply ? new TextEncoder().encode(reply.text).length : 0,
    outcome: endReason === 'failed' || endReason === 'exited' ? endReason : lastTurnReason,
    turn_id: turnId,
  };
}

const sameMarker = (a: AcpReplyMarker, b: AcpReplyMarker) =>
  (a.message_id ?? null) === (b.message_id ?? null) && a.length === b.length
  && a.outcome === b.outcome && (a.turn_id ?? null) === (b.turn_id ?? null);

function browserStorage(): DraftStorageLike | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function parseEntries(raw: string | null): Entries {
  try {
    const value = JSON.parse(raw ?? '{}') as Record<string, Partial<Omit<SessionEntry, 'kind'>> & { kind?: string }> | null;
    if (!value || typeof value !== 'object') return {};
    return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry && typeof entry.id === 'string'
      && (entry.kind === 'pty' || (entry.kind === 'acp' && typeof entry.marker === 'object' && entry.marker)))) as unknown as Entries;
  } catch {
    return {};
  }
}

export class ReadState {
  private hosts = new Map<string, Entries>();
  private unread = new Map<string, ReadonlySet<string>>();
  private listeners = new Set<() => void>();
  private revision = 0;
  private storage: DraftStorageLike | null | undefined;

  constructor(storage?: DraftStorageLike | null) {
    this.storage = storage;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getRevision = (): number => this.revision;

  /** Another tab of the app wrote, or the storage was replaced. */
  reload(key: string | null): void {
    if (key !== null && !key.startsWith(READ_STATE_PREFIX)) return;
    if (key === null) this.hosts.clear();
    else this.hosts.delete(key.slice(READ_STATE_PREFIX.length));
    this.changed();
  }

  /** `acp|<session>` and `pty|<session>` of everything unread on a computer. */
  unreadOf(hostId: string): ReadonlySet<string> {
    let set = this.unread.get(hostId);
    if (!set) {
      set = new Set(Object.values(this.entries(hostId)).filter((entry) => entry.unread)
        .map((entry) => `${entry.kind}|${entry.id}`));
      this.unread.set(hostId, set);
    }
    return set;
  }

  /** True once this computer has sent a marker, for the time before its features are known. */
  knowsMarkers(hostId: string): boolean {
    return Object.values(this.entries(hostId)).some((entry) => entry.kind === 'acp');
  }

  /** Compares what a computer lists now. A session seen for the first time counts as read. */
  observe(hostId: string, sessions: readonly ObservedSession[], terminals: readonly ObservedTerminal[]): void {
    const entries = { ...this.entries(hostId) };
    const listed = new Set<string>();
    let moved = false;
    const put = (key: string, entry: Entry) => {
      entries[key] = entry;
      moved = true;
    };

    const byKey = new Map<string, ObservedSession>();
    for (const session of sessions) {
      if (!session.reply_marker) continue;
      const own = sessionKey(session.id);
      const key = session.native_id ? nativeKey(session.tool_id, session.native_id) : own;
      if (key !== own && entries[own]) {
        // The CLI has named the conversation since.
        if (!entries[key]) put(key, entries[own]);
        delete entries[own];
      }
      // A conversation continued under a new id may be listed beside its ended self.
      const other = byKey.get(key);
      if (!other || ENDED.has(other.state) || !ENDED.has(session.state)) byKey.set(key, session);
    }

    for (const [key, session] of byKey) {
      listed.add(key);
      const next = session.reply_marker!;
      const known = entries[key];
      if (!known || known.kind !== 'acp') {
        put(key, { kind: 'acp', id: session.id, marker: next, unread: false, seq: 0, at: Date.now() });
        continue;
      }
      const moving = BUSY.has(session.state);
      if (known.id !== session.id) {
        // Restored. Only a turn that has ended since is news; what was unread stays unread.
        const ended = !moving && Boolean(next.turn_id) && Boolean(next.outcome) && !BROKEN_OFF.has(next.outcome);
        put(key, {
          kind: 'acp', id: session.id, marker: next, unread: known.unread || ended, seq: 0,
          restored: !next.turn_id || undefined, at: Date.now(),
        });
        continue;
      }
      if (moving || sameMarker(known.marker, next)) continue;
      const settled = known.restored && !next.turn_id;
      const isNew = !settled && session.seq > known.seq && isNewResult(known.marker, next);
      put(key, {
        ...known, marker: next, unread: known.unread || isNew, restored: settled || undefined, at: Date.now(),
      });
    }

    for (const terminal of terminals) {
      const key = terminalKey(terminal.id);
      listed.add(key);
      const known = entries[key];
      if (known?.kind === 'pty' && known.running === terminal.running) continue;
      put(key, {
        kind: 'pty', id: terminal.id, running: terminal.running,
        unread: known?.kind === 'pty' && (known.unread || !terminal.running), at: Date.now(),
      });
    }
    if (moved) this.save(hostId, entries, listed);
  }

  /** The latest content of a conversation is on the screen. */
  sessionSeen(hostId: string, snapshot: SeenSnapshot): void {
    const entries = this.entries(hostId);
    const own = sessionKey(snapshot.id);
    const key = Object.keys(entries).find((name) => entries[name].kind === 'acp' && entries[name].id === snapshot.id)
      ?? (snapshot.nativeSessionId ? nativeKey(snapshot.toolId, snapshot.nativeSessionId) : own);
    const known = entries[key];
    const marker = markerOf(snapshot);
    if (known?.kind === 'acp' && !known.unread && known.id === snapshot.id && known.seq === snapshot.seq
      && sameMarker(known.marker, marker)) return;
    const restored = !marker.turn_id && known?.kind === 'acp' && (known.restored || known.id !== snapshot.id);
    const next: Entries = { ...entries, [key]: {
      kind: 'acp', id: snapshot.id, marker, unread: false, seq: snapshot.seq, restored: restored || undefined, at: Date.now(),
    } };
    // While a reply streams in, only a cleared mark is worth a write.
    if (BUSY.has(snapshot.state) && known && !known.unread) this.hosts.set(hostId, next);
    else this.save(hostId, next, new Set([key]));
  }

  /** The output of an ended terminal was on the screen, or it was closed on this phone. */
  terminalSeen(hostId: string, id: string): void {
    const entries = this.entries(hostId);
    const known = entries[terminalKey(id)];
    if (known?.kind === 'pty' && !known.running && !known.unread) return;
    const key = terminalKey(id);
    this.save(hostId, { ...entries, [key]: { kind: 'pty', id, running: false, unread: false, at: Date.now() } }, new Set([key]));
  }

  markAllRead(hostId: string): void {
    if (this.unreadOf(hostId).size === 0) return;
    const entries = Object.fromEntries(Object.entries(this.entries(hostId))
      .map(([key, entry]) => [key, entry.unread ? { ...entry, unread: false } : entry]));
    this.save(hostId, entries, new Set());
  }

  clear(hostId: string, storage?: DraftStorageLike | null): number {
    const store = storage === undefined ? this.store() : storage;
    let removed = 0;
    try {
      const key = READ_STATE_PREFIX + hostId;
      if (store && store.getItem(key) !== null) {
        store.removeItem(key);
        removed = 1;
      }
    } catch {
      // Nothing to remove without a storage.
    }
    this.hosts.delete(hostId);
    this.changed();
    return removed;
  }

  private store(): DraftStorageLike | null {
    return this.storage === undefined ? browserStorage() : this.storage;
  }

  private entries(hostId: string): Entries {
    let entries = this.hosts.get(hostId);
    if (!entries) {
      let raw: string | null = null;
      try {
        raw = this.store()?.getItem(READ_STATE_PREFIX + hostId) ?? null;
      } catch {
        // Kept in memory only.
      }
      entries = parseEntries(raw);
      this.hosts.set(hostId, entries);
    }
    return entries;
  }

  private save(hostId: string, entries: Entries, listed: ReadonlySet<string>): void {
    const keys = Object.keys(entries);
    let kept = entries;
    if (keys.length > MAX_READ_ENTRIES) {
      // What the computer still lists stays before what it dropped, then the last used.
      const order = keys.sort((a, b) => Number(listed.has(b)) - Number(listed.has(a)) || entries[b].at - entries[a].at);
      kept = Object.fromEntries(order.slice(0, MAX_READ_ENTRIES).map((key) => [key, entries[key]]));
    }
    this.hosts.set(hostId, kept);
    try {
      this.store()?.setItem(READ_STATE_PREFIX + hostId, JSON.stringify(kept));
    } catch {
      // Full or blocked storage: the marks last until the app is closed.
    }
    this.changed();
  }

  private changed(): void {
    this.unread.clear();
    this.revision += 1;
    for (const listener of [...this.listeners]) listener();
  }
}

export const readState = new ReadState();
