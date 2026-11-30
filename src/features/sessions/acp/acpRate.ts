import type { AcpSessionSnapshot, AcpTimelineItem } from '../../../types/acp';

/**
 * How fast the agent is writing, in tokens per second.
 *
 * ACP reports the context window (`usage_update`) but not the tokens a turn generates,
 * so the rate is estimated here from what streams into the current turn: the main
 * agent's reply and thoughts and the tool inputs it writes (a file it is creating is
 * output too). Characters become tokens by a fixed rule — one per CJK character, one
 * per four other characters — so every figure is an estimate and is shown as one.
 *
 * Only time spent writing counts. A pause longer than IDLE_GAP_MS (a tool running, an
 * approval waiting) is neither time nor tokens: the chunk that ends it is the first of a
 * new stretch. Replayed history, a restore or a reply that arrives in one piece never
 * produces a rate, because a rate needs at least MIN_WINDOW_MS of measured writing.
 * Subagents are left out: they are other generations, often in parallel.
 */

/** A longer pause between two chunks is not writing time. */
export const IDLE_GAP_MS = 2000;
/** The live rate reads the writing of this last stretch. */
export const WINDOW_MS = 3000;
/** Less measured writing than this shows no rate: one burst is not a speed. */
export const MIN_WINDOW_MS = 800;

const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/g;

/** Tokens a text is likely to be: one per CJK character, one per four of the rest. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjk = text.match(CJK)?.length ?? 0;
  return cjk + (text.length - cjk) / 4;
}

type Counted = { length: number; tokens: number };

/** The text of one item that the main agent generated, or null. */
function generated(item: AcpTimelineItem): string | null {
  if (item.kind === 'message') return (item.role === 'agent' || item.role === 'thought') && !item.subagent ? item.text : null;
  if (item.kind === 'tool') return item.subagent ? null : item.rawInput;
  return null;
}

/**
 * The newest turn and the tokens its items hold so far. A turn is everything after the
 * person's last message (its id names the turn), so a chunk the host sent without a
 * turn id still counts. Only that tail is read, and an item's count grows by its
 * appended text alone, so a long reply is not counted again on every chunk.
 */
export function turnOutput(timeline: readonly AcpTimelineItem[], cache: Map<string, Counted>): { turnId: string; tokens: number } {
  let tokens = 0;
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    const item = timeline[index];
    if (item.kind === 'message' && item.role === 'user' && !item.subagent) return { turnId: item.id, tokens };
    const text = generated(item);
    if (!text) continue;
    const key = `${item.kind}:${item.id}`;
    const known = cache.get(key);
    let counted: Counted;
    if (known && known.length === text.length) counted = known;
    else if (known && known.length < text.length) counted = { length: text.length, tokens: known.tokens + estimateTokens(text.slice(known.length)) };
    else counted = { length: text.length, tokens: estimateTokens(text) };
    cache.set(key, counted);
    tokens += counted.tokens;
  }
  return { turnId: '', tokens };
}

/** One measured stretch: tokens written over `ms` that ended at `at`. */
type Stretch = { at: number; tokens: number; ms: number };

export type AcpRateTracker = {
  seq: number;
  turnId: string;
  /** Estimated tokens of the turn at the last observation. */
  tokens: number;
  /** When the turn's output last grew (or was first seen). */
  grewAt: number | null;
  window: Stretch[];
  /** Measured writing of the turn so far. */
  activeTokens: number;
  activeMs: number;
  /** The previous turn's average, kept until this one has its own. */
  previous: { tokens: number; ms: number; total: number } | null;
  cache: Map<string, Counted>;
};

export function createRateTracker(): AcpRateTracker {
  return { seq: -1, turnId: '', tokens: 0, grewAt: null, window: [], activeTokens: 0, activeMs: 0, previous: null, cache: new Map() };
}

/** Whether this state can be writing a turn's output. */
function writing(state: AcpSessionSnapshot['state']): boolean {
  return state === 'running' || state === 'stopping' || state === 'waiting_permission';
}

/**
 * Takes one snapshot into account at `now`. The same sequence is read once. A new turn
 * starts a new count and keeps the last turn's average; output that grows while no turn
 * runs (a replay, a restore) only moves the baseline.
 */
export function observeRate(tracker: AcpRateTracker, snapshot: Pick<AcpSessionSnapshot, 'seq' | 'state' | 'timeline'>, now: number): void {
  if (snapshot.seq === tracker.seq) return;
  tracker.seq = snapshot.seq;
  let output = turnOutput(snapshot.timeline, tracker.cache);
  if (output.turnId !== tracker.turnId) {
    if (tracker.activeMs >= MIN_WINDOW_MS) tracker.previous = { tokens: tracker.activeTokens, ms: tracker.activeMs, total: tracker.tokens };
    // Only the new turn's items are remembered from now on.
    tracker.cache.clear();
    output = turnOutput(snapshot.timeline, tracker.cache);
    tracker.turnId = output.turnId;
    tracker.tokens = output.tokens;
    tracker.grewAt = null;
    tracker.window = [];
    tracker.activeTokens = 0;
    tracker.activeMs = 0;
    if (!writing(snapshot.state)) return;
    // A turn that opens with output already in it (a chunk folded with its start) has no
    // measured time yet: that output is the baseline.
    tracker.grewAt = now;
    return;
  }
  const delta = output.tokens - tracker.tokens;
  tracker.tokens = output.tokens;
  if (!(delta > 0)) return;
  if (!writing(snapshot.state)) {
    tracker.grewAt = null;
    return;
  }
  const since = tracker.grewAt == null ? Infinity : now - tracker.grewAt;
  tracker.grewAt = now;
  if (since > IDLE_GAP_MS || since <= 0) return;
  tracker.window.push({ at: now, tokens: delta, ms: since });
  tracker.activeTokens += delta;
  tracker.activeMs += since;
  while (tracker.window.length && now - tracker.window[0].at > WINDOW_MS) tracker.window.shift();
}

export type AcpOutputRate = {
  /** Tokens per second right now, while output is arriving; null between stretches. */
  live: number | null;
  /** The turn's average so far, or the previous turn's once this one has none. */
  average: number | null;
  /** Whether `average` belongs to the running turn. */
  current: boolean;
  /** Estimated tokens the running (or last) turn has written. */
  tokens: number;
};

/** What the rate reads at `now`; null when there is nothing measured to show. */
export function readRate(tracker: AcpRateTracker, now: number): AcpOutputRate | null {
  const recent = tracker.grewAt != null && now - tracker.grewAt <= IDLE_GAP_MS;
  const window = recent ? tracker.window.filter((stretch) => now - stretch.at <= WINDOW_MS) : [];
  const windowMs = window.reduce((sum, stretch) => sum + stretch.ms, 0);
  const live = windowMs >= MIN_WINDOW_MS ? window.reduce((sum, stretch) => sum + stretch.tokens, 0) / (windowMs / 1000) : null;
  const current = tracker.activeMs >= MIN_WINDOW_MS;
  const average = current ? tracker.activeTokens / (tracker.activeMs / 1000)
    : tracker.previous ? tracker.previous.tokens / (tracker.previous.ms / 1000) : null;
  if (live == null && average == null) return null;
  return { live, average, current, tokens: current || !tracker.previous ? tracker.tokens : tracker.previous.total };
}

/** When the live rate next changes on its own (a stretch ends), or null. */
export function rateSettlesIn(tracker: AcpRateTracker, now: number): number | null {
  if (tracker.grewAt == null) return null;
  const left = tracker.grewAt + IDLE_GAP_MS - now;
  return left > 0 ? left + 1 : null;
}

/* One tracker per conversation, outside React, so a pane that remounts keeps its count. */
const trackers = new Map<string, AcpRateTracker>();

export function acpRateTracker(sessionId: string): AcpRateTracker {
  let tracker = trackers.get(sessionId);
  if (!tracker) {
    tracker = createRateTracker();
    trackers.set(sessionId, tracker);
  }
  return tracker;
}

/** The conversation was closed: its count goes with it. */
export function clearAcpRate(sessionId: string): void {
  trackers.delete(sessionId);
}
