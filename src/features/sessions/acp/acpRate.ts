import type { AcpSessionSnapshot, AcpTimelineItem } from '../../../types/acp';

/** Sliding window (ms) over which estimated live output speed is averaged. */
export const RATE_WINDOW_MS = 3000;
/** Inactivity threshold (ms) after which live speed stalls and hides. */
export const RATE_STALL_MS = 2500;
/** Minimum elapsed span (ms) used to bound initial rate calculation against spikes. */
export const RATE_MIN_SPAN_MS = 250;
/** Minimum measured tokens required before reporting a live or average rate. */
export const RATE_MIN_TOKENS = 1;
/** Recommended UI tick interval (ms) for decaying live speed while streaming. */
export const RATE_TICK_MS = 500;

export type AcpRateSnapshot = Pick<AcpSessionSnapshot, 'id' | 'state' | 'timeline'>;

export type AcpRateSample = {
  at: number;
  tokens: number;
};

export type AcpRateReading = {
  /** True while actively streaming text with a non-null estimated live TPS. */
  streaming: boolean;
  /** Sliding-window estimated live output speed (tok/s), or null when stalled/idle. */
  live: number | null;
  /** Active-burst average estimated speed (tok/s) for the current turn, or null. */
  turnAverage: number | null;
  /** Estimated output tokens produced so far in the current turn. */
  turnTokens: number;
  /** Active-burst average estimated speed (tok/s) of the last completed turn, or null. */
  previousAverage: number | null;
  /** Estimated output tokens produced in the last completed turn. */
  previousTokens: number;
};

export type AcpRateTracker = {
  sessionId: string | null;
  initialized: boolean;
  wasInTurn: boolean;
  streamingAllowed: boolean;
  turnEndCount: number;
  messageTokens: Record<string, number>;
  /** Last seen text per message id for O(1) unchanged reuse and O(delta) append estimation. */
  messageTexts: Record<string, string>;
  /** Cached timeline reference to short-circuit identical snapshots in O(1). */
  lastTimeline: readonly AcpTimelineItem[] | null;
  lastHasRunningTool: boolean;
  samples: AcpRateSample[];
  burstStartedAt: number | null;
  lastChunkAt: number | null;
  turnTotalTokens: number;
  turnMeasuredTokens: number;
  turnActiveMs: number;
  previousAverage: number | null;
  previousTokens: number;
  toolStalled: boolean;
};

export const EMPTY_ACP_RATE_READING: AcpRateReading = {
  streaming: false,
  live: null,
  turnAverage: null,
  turnTokens: 0,
  previousAverage: null,
  previousTokens: 0,
};

function isStreamingState(state: AcpSessionSnapshot['state']): boolean {
  return state === 'running' || state === 'stopping';
}

function isTurnInProgress(state: AcpSessionSnapshot['state']): boolean {
  return state === 'running' || state === 'stopping' || state === 'waiting_permission';
}

/**
 * Estimates token count from streaming text deltas.
 * Strictly linear and additive (`f(a + b) === f(a) + f(b)`):
 * CJK / Kana / Hangul characters count ~0.75 tokens each; other characters count ~0.25 tokens each.
 * Always presented with `≈` so estimated telemetry is never mistaken for server-reported usage.
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (
      (code >= 0x3040 && code <= 0x30ff)
      || (code >= 0x3400 && code <= 0x4dbf)
      || (code >= 0x4e00 && code <= 0x9fff)
      || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjk += 1;
    }
  }
  const other = text.length - cjk;
  return cjk * 0.75 + other * 0.25;
}

/**
 * Formats an estimated tok/s value:
 * - below 10 tok/s: 1 decimal place (minimum 0.1) so slow streams never display as 0
 * - 10 tok/s and above: rounded integer to minimize visual jitter
 * - null / non-finite / <= 0: empty string
 */
export function formatAcpRate(rate: number | null | undefined): string {
  if (rate == null || !Number.isFinite(rate) || rate <= 0) return '';
  if (rate < 10) {
    const oneDecimal = Math.round(rate * 10) / 10;
    if (oneDecimal >= 10) return String(Math.round(rate));
    return Math.max(0.1, oneDecimal).toFixed(1);
  }
  return String(Math.round(rate));
}

/** Whether a rate reading contains any live or turn/previous speed or token telemetry. */
export function hasAcpRateTelemetry(reading: AcpRateReading | null | undefined): boolean {
  if (!reading) return false;
  return reading.live != null
    || reading.turnAverage != null
    || reading.previousAverage != null
    || reading.turnTokens > 0
    || reading.previousTokens > 0;
}

/** Whether two rate readings produce identical visible UI text and streaming state. */
export function sameAcpRateDisplay(a: AcpRateReading, b: AcpRateReading): boolean {
  if (a === b) return true;
  return a.streaming === b.streaming
    && a.turnTokens === b.turnTokens
    && a.previousTokens === b.previousTokens
    && formatAcpRate(a.live) === formatAcpRate(b.live)
    && formatAcpRate(a.turnAverage) === formatAcpRate(b.turnAverage)
    && formatAcpRate(a.previousAverage) === formatAcpRate(b.previousAverage);
}

export function createAcpRateTracker(sessionId: string | null = null): AcpRateTracker {
  return {
    sessionId,
    initialized: false,
    wasInTurn: false,
    streamingAllowed: false,
    turnEndCount: 0,
    messageTokens: {},
    messageTexts: {},
    lastTimeline: null,
    lastHasRunningTool: false,
    samples: [],
    burstStartedAt: null,
    lastChunkAt: null,
    turnTotalTokens: 0,
    turnMeasuredTokens: 0,
    turnActiveMs: 0,
    previousAverage: null,
    previousTokens: 0,
    toolStalled: false,
  };
}

function isLikelyAppend(prev: string, next: string): boolean {
  const prevLen = prev.length;
  if (prevLen === 0 || next.length <= prevLen) return false;
  if (next.charCodeAt(0) !== prev.charCodeAt(0)) return false;
  if (next.charCodeAt(prevLen - 1) !== prev.charCodeAt(prevLen - 1)) return false;
  if (prevLen > 2) {
    const mid = prevLen >> 1;
    if (next.charCodeAt(mid) !== prev.charCodeAt(mid)) return false;
  }
  if (prevLen > 8) {
    const q1 = prevLen >> 2;
    const q3 = (prevLen * 3) >> 2;
    if (next.charCodeAt(q1) !== prev.charCodeAt(q1) || next.charCodeAt(q3) !== prev.charCodeAt(q3)) {
      return false;
    }
  }
  return true;
}

function collectTimeline(
  timeline: readonly AcpTimelineItem[] | null | undefined,
  prevTokens?: Record<string, number>,
  prevTexts?: Record<string, string>,
): {
  messageTokens: Record<string, number>;
  messageTexts: Record<string, string>;
  deltaTokens: number;
  turnEndCount: number;
  hasRunningTool: boolean;
} {
  const messageTokens: Record<string, number> = {};
  const messageTexts: Record<string, string> = {};
  let deltaTokens = 0;
  let turnEndCount = 0;
  let hasRunningTool = false;
  if (!timeline) return { messageTokens, messageTexts, deltaTokens, turnEndCount, hasRunningTool };
  for (let i = 0; i < timeline.length; i += 1) {
    const item = timeline[i];
    if (item.kind === 'message') {
      if ((item.role === 'agent' || item.role === 'thought') && !item.subagent && item.text) {
        const text = item.text;
        const oldText = prevTexts?.[item.id];
        const oldTok = prevTokens?.[item.id];
        let tok: number;
        if (oldText === text && oldTok !== undefined) {
          tok = oldTok;
        } else if (oldText !== undefined && oldTok !== undefined && isLikelyAppend(oldText, text)) {
          // O(delta) incremental estimation for streaming chunk appends.
          const added = estimateTextTokens(text.slice(oldText.length));
          tok = oldTok + added;
          deltaTokens += added;
        } else {
          tok = estimateTextTokens(text);
          if (prevTokens) {
            const base = oldTok ?? 0;
            if (tok > base) deltaTokens += tok - base;
          }
        }
        messageTokens[item.id] = tok;
        messageTexts[item.id] = text;
      }
    } else if (item.kind === 'turn') {
      turnEndCount += 1;
    } else if (item.kind === 'tool' && !item.subagent && item.status === 'in_progress') {
      hasRunningTool = true;
    }
  }
  return { messageTokens, messageTexts, deltaTokens, turnEndCount, hasRunningTool };
}

function computeTurnAverage(measuredTokens: number, activeMs: number): number | null {
  if (measuredTokens < RATE_MIN_TOKENS || activeMs <= 0) return null;
  const spanMs = Math.max(activeMs, RATE_MIN_SPAN_MS);
  return measuredTokens / (spanMs / 1000);
}

function computeLiveRate(tracker: AcpRateTracker, now: number): number | null {
  if (!tracker.streamingAllowed || tracker.toolStalled) return null;
  if (tracker.lastChunkAt == null || tracker.burstStartedAt == null) return null;
  const effectiveNow = Math.max(now, tracker.lastChunkAt);
  if (effectiveNow - tracker.lastChunkAt >= RATE_STALL_MS) return null;
  if (tracker.samples.length < 2) return null;

  if (effectiveNow - tracker.burstStartedAt >= RATE_WINDOW_MS) {
    const cutoff = effectiveNow - RATE_WINDOW_MS;
    let sum = 0;
    for (const sample of tracker.samples) {
      if (sample.at > cutoff) sum += sample.tokens;
    }
    if (sum < RATE_MIN_TOKENS) return null;
    return sum / (RATE_WINDOW_MS / 1000);
  }

  let sum = 0;
  for (let index = 1; index < tracker.samples.length; index += 1) {
    sum += tracker.samples[index].tokens;
  }
  if (sum < RATE_MIN_TOKENS) return null;
  const spanMs = Math.max(effectiveNow - tracker.samples[0].at, RATE_MIN_SPAN_MS);
  return sum / (spanMs / 1000);
}

/** Purely reads the current live, turn-average, and previous-turn TPS at `now`. */
export function readAcpRate(tracker: AcpRateTracker, now: number = Date.now()): AcpRateReading {
  if (!tracker.initialized) return EMPTY_ACP_RATE_READING;
  const live = computeLiveRate(tracker, now);
  const turnAverage = computeTurnAverage(tracker.turnMeasuredTokens, tracker.turnActiveMs);
  return {
    streaming: live != null,
    live,
    turnAverage,
    turnTokens: Math.round(tracker.turnTotalTokens),
    previousAverage: tracker.previousAverage,
    previousTokens: tracker.previousTokens,
  };
}

/** Advances decay at `now` without a new snapshot (used on periodic UI ticks while streaming). */
export function tickAcpRate(
  tracker: AcpRateTracker,
  now: number = Date.now(),
): { tracker: AcpRateTracker; reading: AcpRateReading } {
  const reading = readAcpRate(tracker, now);
  if (
    reading.live == null
    && tracker.samples.length > 0
    && tracker.lastChunkAt != null
    && now - tracker.lastChunkAt >= RATE_STALL_MS
  ) {
    const next: AcpRateTracker = {
      ...tracker,
      samples: [],
      burstStartedAt: null,
      lastChunkAt: null,
    };
    return { tracker: next, reading };
  }
  return { tracker, reading };
}

/**
 * Observes a new `AcpSessionSnapshot` and updates sliding-window live TPS and turn averages
 * from incremental `agent` / `thought` text deltas.
 */
export function observeAcpRate(
  tracker: AcpRateTracker,
  snapshot: AcpRateSnapshot | null | undefined,
  now: number = Date.now(),
): { tracker: AcpRateTracker; reading: AcpRateReading } {
  if (!snapshot) {
    return { tracker: createAcpRateTracker(null), reading: EMPTY_ACP_RATE_READING };
  }

  const inTurn = isTurnInProgress(snapshot.state);
  const streamingAllowed = isStreamingState(snapshot.state);

  // Seed baseline on first observation or when switching sessions without counting history as a burst.
  if (!tracker.initialized || tracker.sessionId !== snapshot.id) {
    const collected = collectTimeline(snapshot.timeline);
    const seeded: AcpRateTracker = {
      sessionId: snapshot.id,
      initialized: true,
      wasInTurn: inTurn,
      streamingAllowed,
      turnEndCount: collected.turnEndCount,
      messageTokens: collected.messageTokens,
      messageTexts: collected.messageTexts,
      lastTimeline: snapshot.timeline ?? null,
      lastHasRunningTool: collected.hasRunningTool,
      samples: [],
      burstStartedAt: null,
      lastChunkAt: null,
      turnTotalTokens: 0,
      turnMeasuredTokens: 0,
      turnActiveMs: 0,
      previousAverage: null,
      previousTokens: 0,
      toolStalled: collected.hasRunningTool,
    };
    return { tracker: seeded, reading: readAcpRate(seeded, now) };
  }

  const sameTimelineRef = snapshot.timeline != null && snapshot.timeline === tracker.lastTimeline;
  const collected = sameTimelineRef
    ? {
      messageTokens: tracker.messageTokens,
      messageTexts: tracker.messageTexts,
      deltaTokens: 0,
      turnEndCount: tracker.turnEndCount,
      hasRunningTool: tracker.lastHasRunningTool,
    }
    : collectTimeline(snapshot.timeline, tracker.messageTokens, tracker.messageTexts);

  const deltaTokens = collected.deltaTokens;

  let samples = tracker.samples;
  let burstStartedAt = tracker.burstStartedAt;
  let lastChunkAt = tracker.lastChunkAt;
  let turnTotalTokens = tracker.turnTotalTokens;
  let turnMeasuredTokens = tracker.turnMeasuredTokens;
  let turnActiveMs = tracker.turnActiveMs;
  let previousAverage = tracker.previousAverage;
  let previousTokens = tracker.previousTokens;
  let toolStalled = tracker.toolStalled;

  if (deltaTokens > 0) {
    toolStalled = false;
    const sampleAt = lastChunkAt != null ? Math.max(now, lastChunkAt) : now;
    turnTotalTokens += deltaTokens;

    if (lastChunkAt != null && sampleAt - lastChunkAt <= RATE_STALL_MS) {
      const dt = sampleAt - lastChunkAt;
      turnActiveMs += dt;
      turnMeasuredTokens += deltaTokens;
      if (dt === 0 && samples.length > 0) {
        const last = samples[samples.length - 1];
        samples = [...samples.slice(0, -1), { at: last.at, tokens: last.tokens + deltaTokens }];
      } else {
        const cutoff = sampleAt - RATE_WINDOW_MS;
        const keepAllWarmup = burstStartedAt != null && sampleAt - burstStartedAt < RATE_WINDOW_MS;
        const retained = keepAllWarmup ? samples : samples.filter((sample) => sample.at > cutoff);
        samples = [...retained, { at: sampleAt, tokens: deltaTokens }];
      }
    } else {
      burstStartedAt = sampleAt;
      samples = [{ at: sampleAt, tokens: deltaTokens }];
    }
    lastChunkAt = sampleAt;
  } else if (!streamingAllowed || collected.hasRunningTool) {
    // Pause burst cleanly while waiting for approval or executing a foreground tool.
    toolStalled = streamingAllowed && collected.hasRunningTool;
    samples = [];
    burstStartedAt = null;
    lastChunkAt = null;
  }

  const turnCompleted = (tracker.wasInTurn && !inTurn) || collected.turnEndCount > tracker.turnEndCount;
  if (turnCompleted) {
    if (turnTotalTokens >= RATE_MIN_TOKENS) {
      previousAverage = computeTurnAverage(turnMeasuredTokens, turnActiveMs);
      previousTokens = Math.round(turnTotalTokens);
    }
    samples = [];
    burstStartedAt = null;
    lastChunkAt = null;
    turnTotalTokens = 0;
    turnMeasuredTokens = 0;
    turnActiveMs = 0;
    toolStalled = false;
  }

  const next: AcpRateTracker = {
    sessionId: snapshot.id,
    initialized: true,
    wasInTurn: inTurn,
    streamingAllowed,
    turnEndCount: collected.turnEndCount,
    messageTokens: collected.messageTokens,
    messageTexts: collected.messageTexts,
    lastTimeline: snapshot.timeline ?? null,
    lastHasRunningTool: collected.hasRunningTool,
    samples,
    burstStartedAt,
    lastChunkAt,
    turnTotalTokens,
    turnMeasuredTokens,
    turnActiveMs,
    previousAverage,
    previousTokens,
    toolStalled,
  };

  return { tracker: next, reading: readAcpRate(next, now) };
}
