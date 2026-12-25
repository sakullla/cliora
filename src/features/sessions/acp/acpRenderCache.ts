import { createContext, useCallback, useContext, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { AcpSessionSnapshot, AcpTerminal, AcpToolCall } from '../../../types/acp';
import { acpIsLive, acpTerminal } from '../acpSession.ts';
import type { HighlightRun } from './acpHighlight';
import { AcpSessionContext } from './acpImageCache.ts';

export type AcpTimelineRowState = Pick<AcpSessionSnapshot, 'id' | 'state' | 'pending' | 'terminals' | 'omittedTerminalIds' | 'directory' | 'media'>;

/**
 * Per-terminal subscription registry decoupled from `rowSnapshot` (R4).
 * When a terminal streams output, only tool cards bound to that `terminalId`
 * are notified instead of re-rendering every mounted timeline row.
 */
export type AcpTerminalRegistry = {
  get: (terminalId: string) => AcpTerminal | undefined;
  /** Monotonic version counter for a terminal id (0 when absent). */
  versionOf: (terminalId: string) => number;
  subscribe: (terminalId: string, listener: () => void) => () => void;
  /** Synchronously updates the latest map and queues changed ids without firing listeners (safe during render). Returns changed terminal ids. */
  sync: (terminals: readonly AcpTerminal[]) => string[];
  /** Drains queued changed terminal ids and notifies subscribers (call in useEffect; safe under StrictMode/concurrent renders). */
  flush: () => void;
  /** Notifies subscribers for the given changed terminal ids (call in useEffect). */
  notify: (changedIds: readonly string[]) => void;
};

export function createAcpTerminalRegistry(initial: readonly AcpTerminal[] = []): AcpTerminalRegistry {
  let seq = 0;
  const byId = new Map<string, AcpTerminal>();
  const versions = new Map<string, number>();
  const pendingNotify = new Set<string>();
  for (const term of initial) {
    seq += 1;
    byId.set(term.terminalId, term);
    versions.set(term.terminalId, seq);
  }
  const listeners = new Map<string, Set<() => void>>();

  const notify = (changedIds: readonly string[]) => {
    for (const id of changedIds) {
      const set = listeners.get(id);
      if (!set) continue;
      for (const listener of [...set]) listener();
    }
  };

  return {
    get(terminalId: string) {
      return byId.get(terminalId);
    },
    versionOf(terminalId: string) {
      return versions.get(terminalId) ?? 0;
    },
    subscribe(terminalId: string, listener: () => void) {
      let set = listeners.get(terminalId);
      if (!set) listeners.set(terminalId, set = new Set());
      set.add(listener);
      return () => {
        const current = listeners.get(terminalId);
        if (!current) return;
        current.delete(listener);
        if (!current.size) listeners.delete(terminalId);
      };
    },
    sync(terminals: readonly AcpTerminal[]) {
      const changed: string[] = [];
      const seen = new Set<string>();
      for (const term of terminals) {
        seen.add(term.terminalId);
        if (byId.get(term.terminalId) !== term) {
          seq += 1;
          byId.set(term.terminalId, term);
          versions.set(term.terminalId, seq);
          pendingNotify.add(term.terminalId);
          changed.push(term.terminalId);
        }
      }
      for (const id of [...byId.keys()]) {
        if (!seen.has(id)) {
          seq += 1;
          byId.delete(id);
          versions.delete(id);
          pendingNotify.add(id);
          changed.push(id);
        }
      }
      return changed;
    },
    flush() {
      if (pendingNotify.size === 0) return;
      const batch = [...pendingNotify];
      pendingNotify.clear();
      notify(batch);
    },
    notify,
  };
}

export const AcpTerminalLookupContext = createContext<AcpTerminalRegistry | null>(null);

/** Reads a single terminal by id, subscribing only to that terminal when inside AcpTimeline. */
export function useAcpTerminal(
  terminalId: string | null | undefined,
  snapshot: Pick<AcpTimelineRowState, 'terminals'>,
): AcpTerminal | undefined {
  const registry = useContext(AcpTerminalLookupContext);
  const subscribe = useCallback(
    (listener: () => void) => (registry && terminalId ? registry.subscribe(terminalId, listener) : () => {}),
    [registry, terminalId],
  );
  const read = useCallback(
    () => (terminalId ? (registry ? registry.get(terminalId) : (acpTerminal(snapshot, terminalId) ?? undefined)) : undefined),
    [registry, terminalId, snapshot],
  );
  return useSyncExternalStore(subscribe, read, read);
}

/**
 * Returns a row snapshot hydrated ONLY with the terminals referenced by `call`.
 * Calls without terminal content incur zero subscriptions and keep `snapshot` intact.
 */
export function useAcpCallSnapshot(call: AcpToolCall | null, snapshot: AcpTimelineRowState): AcpTimelineRowState {
  const registry = useContext(AcpTerminalLookupContext);
  const terminalIds = useMemo(() => {
    const ids: string[] = [];
    if (!call) return ids;
    for (const content of call.content) {
      if (content.type === 'terminal' && !ids.includes(content.terminalId)) {
        ids.push(content.terminalId);
      }
    }
    return ids;
  }, [call]);

  const subscribe = useCallback((listener: () => void) => {
    if (!registry || terminalIds.length === 0) return () => {};
    const unsubs = terminalIds.map((id) => registry.subscribe(id, listener));
    return () => { for (const unsub of unsubs) unsub(); };
  }, [registry, terminalIds]);

  const readVersion = useCallback(() => {
    if (!registry || terminalIds.length === 0) return '';
    let key = '';
    for (let i = 0; i < terminalIds.length; i += 1) {
      const id = terminalIds[i];
      key += `${id}:${registry.versionOf(id)}|`;
    }
    return key;
  }, [registry, terminalIds]);

  const version = useSyncExternalStore(subscribe, readVersion, readVersion);

  return useMemo(() => {
    if (!registry || terminalIds.length === 0) return snapshot;
    const resolved: AcpTerminal[] = [];
    for (const id of terminalIds) {
      const term = registry.get(id);
      if (term) resolved.push(term);
    }
    return { ...snapshot, terminals: resolved };
    // `version` triggers recomputation only when one of this call's terminals changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [registry, terminalIds, snapshot, version]);
}

/**
 * What one conversation's view remembers outside its components (R13). The timeline
 * renders only the segments near the viewport and nothing while its pane is hidden, so
 * a segment unmounts often; what the reader opened or folded, where they were reading
 * and the code blocks already highlighted must not live in those components. Everything
 * here is per session and front-end only, and it is dropped when the session is closed
 * (the store's retire), together with its data, queue and pictures.
 */

/** Where the reader was: following the latest output, or a segment and the distance
 *  scrolled into it. `itemId` is the segment's first item: a regroup renames the segment
 *  (an item folding into a process), the item keeps its id (R4). */
export type TimelineAnchor = { following: boolean; key: string | null; offset: number; itemId?: string | null };

/** A conversation keeps the measured heights of at most this many segments once its view
 *  unmounts. */
export const TIMELINE_SIZES_LIMIT = 4_000;

/**
 * Lets a row leave auto-follow before it moves what the reader is looking at itself
 * (R4): opening the earlier steps keeps the steps on screen where they are, and output
 * that keeps streaming must not pull them away. Provided by the timeline.
 */
export const TimelineFollowContext = createContext<() => void>(() => {});

type SessionCache = {
  /** Open/fold choices by a prefixed item or segment id. */
  memory: Map<string, unknown>;
  /** View-wide settings of the conversation (`view:` keys: the detailed-process switch,
   *  the context notice). Few and long-lived, so they never compete with the fold
   *  choices for the memory's bound. */
  settings: Map<string, unknown>;
  /** Highlighted runs by language and source, oldest first. */
  highlights: Map<string, HighlightRun[]>;
  highlightRuns: number;
  anchor: TimelineAnchor | null;
  /** Measured segment heights by segment key, kept when the view unmounts (an ended
   *  conversation that is not on screen): mounting again places every row at its real
   *  height instead of an estimate (R4). */
  sizes: ReadonlyMap<string, number> | null;
};

/** A long conversation keeps this many highlighted blocks; older ones highlight again. */
export const HIGHLIGHT_CACHE_LIMIT = 160;
export const HIGHLIGHT_RUN_LIMIT = 64_000;
/** Skip caching huge source blobs as Map keys to keep JS heap bounded. */
export const HIGHLIGHT_MAX_CODE_CHARS = 24_000;
/** Bound per-session fold/open UI memory so long runs never leak unbounded keys. */
export const VIEW_MEMORY_LIMIT = 1_200;

const sessions = new Map<string, SessionCache>();

function cacheOf(sessionId: string): SessionCache {
  let cache = sessions.get(sessionId);
  if (!cache) sessions.set(sessionId, cache = { memory: new Map(), settings: new Map(), highlights: new Map(), highlightRuns: 0, anchor: null, sizes: null });
  return cache;
}

export function readViewSetting<T>(sessionId: string, key: string): T | undefined {
  return sessions.get(sessionId)?.settings.get(key) as T | undefined;
}

export function writeViewSetting(sessionId: string, key: string, value: unknown) {
  cacheOf(sessionId).settings.set(key, value);
}

/** Forgets the open/fold choices whose key starts with one of `prefixes`, so their
 *  views fall back to their defaults; every other choice stays. */
export function clearViewMemory(sessionId: string, prefixes: readonly string[]) {
  const memory = sessions.get(sessionId)?.memory;
  if (!memory) return;
  for (const key of [...memory.keys()]) {
    if (prefixes.some((prefix) => key.startsWith(prefix))) memory.delete(key);
  }
}

/**
 * Bumped when the remembered choices of a conversation were reset from outside the
 * views holding them (the detailed-process switch, ADR-5): every mounted view reads its
 * remembered value again, so a forgotten choice gives way to the default at once.
 */
export const ViewMemoryEpochContext = createContext(0);

export function readViewMemory<T>(sessionId: string, key: string): T | undefined {
  return sessions.get(sessionId)?.memory.get(key) as T | undefined;
}

export function writeViewMemory(sessionId: string, key: string, value: unknown) {
  const memory = cacheOf(sessionId).memory;
  memory.delete(key);
  memory.set(key, value);
  while (memory.size > VIEW_MEMORY_LIMIT) {
    const oldest = memory.keys().next().value;
    if (oldest === undefined) break;
    memory.delete(oldest);
  }
}

function highlightKey(code: string, language: string): string {
  return language + '\u0000' + code;
}

export function readHighlight(sessionId: string, code: string, language: string): HighlightRun[] | null {
  if (code.length > HIGHLIGHT_MAX_CODE_CHARS) return null;
  const highlights = sessions.get(sessionId)?.highlights;
  if (!highlights) return null;
  const key = highlightKey(code, language);
  const runs = highlights.get(key);
  if (!runs) return null;
  highlights.delete(key);
  highlights.set(key, runs);
  return runs;
}

export function writeHighlight(sessionId: string, code: string, language: string, runs: HighlightRun[]) {
  if (code.length > HIGHLIGHT_MAX_CODE_CHARS || runs.length > HIGHLIGHT_RUN_LIMIT) return;
  const cache = cacheOf(sessionId);
  const { highlights } = cache;
  const key = highlightKey(code, language);
  cache.highlightRuns += runs.length - (highlights.get(key)?.length ?? 0);
  highlights.delete(key);
  highlights.set(key, runs);
  while (highlights.size > HIGHLIGHT_CACHE_LIMIT || cache.highlightRuns > HIGHLIGHT_RUN_LIMIT) {
    const oldest = highlights.entries().next().value;
    if (!oldest) break;
    cache.highlightRuns -= oldest[1].length;
    highlights.delete(oldest[0]);
  }
}

export function readTimelineAnchor(sessionId: string): TimelineAnchor | null {
  return sessions.get(sessionId)?.anchor ?? null;
}

export function writeTimelineAnchor(sessionId: string, anchor: TimelineAnchor) {
  cacheOf(sessionId).anchor = anchor;
}

export function readTimelineSizes(sessionId: string): ReadonlyMap<string, number> | null {
  return sessions.get(sessionId)?.sizes ?? null;
}

/** Keeps the measured heights (the last TIMELINE_SIZES_LIMIT given, in timeline order).
 *  Written as a view unmounts, which also happens after the session was closed and its
 *  cache dropped: nothing is kept for a session the cache no longer holds. */
export function writeTimelineSizes(sessionId: string, sizes: Iterable<[string, number]>) {
  const cache = sessions.get(sessionId);
  if (!cache) return;
  const entries = Array.isArray(sizes) ? sizes : [...sizes];
  cache.sizes = new Map(entries.length > TIMELINE_SIZES_LIMIT ? entries.slice(-TIMELINE_SIZES_LIMIT) : entries);
}

/** The session was closed: everything its view remembered goes with it. */
export function clearAcpRenderCache(sessionId: string) {
  sessions.delete(sessionId);
}

/** Whether anything is still held for a session (tests and measurements). */
export function hasAcpRenderCache(sessionId: string): boolean {
  return sessions.has(sessionId);
}

/**
 * Whether an open tool body would draw the same from either snapshot. A body reads
 * only whether the session is live, its directory, the media records of the pictures
 * it shows, and, for each terminal the call names, that terminal and whether it was
 * omitted. Output streaming into another call's terminal changes the row's snapshot
 * but not this; a body that compared the whole snapshot would diff its edit again on
 * every line of that output.
 */
export function toolBodySnapshotEqual(call: AcpToolCall, previous: AcpTimelineRowState, next: AcpTimelineRowState): boolean {
  if (previous === next) return true;
  if (acpIsLive(previous) !== acpIsLive(next) || previous.directory !== next.directory) return false;
  for (const content of call.content) {
    // A picture the host published after the call arrived is drawn only if the body
    // renders again for its record (R25); an unrelated record changes nothing here.
    if (content.type === 'image' && content.mediaId && previous.media !== next.media) {
      const record = (snapshot: AcpTimelineRowState) => snapshot.media?.find((entry) => entry.id === content.mediaId);
      if (record(previous) !== record(next)) return false;
    }
    if (content.type !== 'terminal') continue;
    if (acpTerminal(previous, content.terminalId) !== acpTerminal(next, content.terminalId)) return false;
    const omitted = (snapshot: AcpTimelineRowState) => (snapshot.omittedTerminalIds ?? []).includes(content.terminalId);
    if (omitted(previous) !== omitted(next)) return false;
  }
  return true;
}

/** Props comparison for a memoized tool body: every prop the same, the snapshot as far
 *  as the body reads it (toolBodySnapshotEqual). */
export function toolBodyPropsEqual<P extends { call: AcpToolCall; snapshot: AcpTimelineRowState }>(previous: P, next: P): boolean {
  const keys = Object.keys(next) as (keyof P)[];
  if (keys.length !== Object.keys(previous).length) return false;
  for (const key of keys) if (key !== 'snapshot' && !Object.is(previous[key], next[key])) return false;
  return toolBodySnapshotEqual(next.call, previous.snapshot, next.snapshot);
}

/**
 * A piece of view state that outlives the component showing it: the value starts from
 * what this session's view remembered under `key` and every change is remembered.
 * An empty `key` keeps the value in the component alone.
 */
/**
 * Whether a find or locate reveal opens a folded view on this render; call it during
 * render and open when it returns true. `forceKey` is '' while nothing targets the view.
 * With a revision (`revisioned`), the reveal already applied is remembered for the
 * session under `key`: a view that virtualization unmounts and mounts again, or that
 * loses the target for a moment (find paused while the reader visits another session),
 * keeps what the reader folded since, and only a new reveal opens it again. Without
 * one, the state is per mount and starts unforced, so a view that mounts already
 * targeted opens too.
 */
export function useRevealOnce(key: string, forceKey: string, revisioned: boolean): boolean {
  const [remembered, setRemembered] = useViewMemory(key, '');
  const [mounted, setMounted] = useState('');
  if (revisioned) {
    if (!forceKey || forceKey === remembered) return false;
    setRemembered(forceKey);
    return true;
  }
  if (forceKey === mounted) return false;
  setMounted(forceKey);
  return !!forceKey;
}

export function useViewMemory<T>(key: string, fallback: T): [T, (value: T | ((current: T) => T)) => void] {
  const sessionId = useContext(AcpSessionContext);
  const epoch = useContext(ViewMemoryEpochContext);
  const remembered = () => {
    const value = key ? readViewMemory<T>(sessionId, key) : undefined;
    return value === undefined ? fallback : value;
  };
  const [state, setState] = useState<{ epoch: number; value: T }>(() => ({ epoch, value: remembered() }));
  let value = state.value;
  if (state.epoch !== epoch) {
    // The choices were reset elsewhere: what is remembered now is the value.
    value = remembered();
    setState({ epoch, value });
  }
  const latest = useRef(value);
  latest.current = value;
  const set = useCallback((next: T | ((current: T) => T)) => {
    const resolved = typeof next === 'function' ? (next as (current: T) => T)(latest.current) : next;
    latest.current = resolved;
    if (key) writeViewMemory(sessionId, key, resolved);
    setState((current) => ({ epoch: current.epoch, value: resolved }));
  }, [sessionId, key]);
  return [value, set];
}
