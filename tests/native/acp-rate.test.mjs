import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  EMPTY_ACP_RATE_READING,
  RATE_MIN_SPAN_MS,
  RATE_STALL_MS,
  RATE_WINDOW_MS,
  createAcpRateTracker,
  estimateTextTokens,
  formatAcpRate,
  hasAcpRateTelemetry,
  observeAcpRate,
  readAcpRate,
  sameAcpRateDisplay,
  tickAcpRate,
} from '../../src/features/sessions/acp/acpRate.ts';
import {
  RATE_HIDE_ROOM,
  RATE_SHOW_ROOM,
  nextRateFits,
} from '../../src/features/sessions/acp/composerModel.ts';

function makeSnapshot({
  id = 'sess-1',
  state = 'ready',
  timeline = [],
} = {}) {
  return { id, state, timeline };
}

function makeMessage(id, role, text, extra = {}) {
  return {
    kind: 'message',
    id,
    role,
    text,
    truncated: false,
    turnId: 'turn-1',
    subagent: null,
    ...extra,
  };
}

function makeTool(id, status, extra = {}) {
  return {
    kind: 'tool',
    id,
    callId: id,
    title: 'run test',
    toolKind: 'execute',
    status,
    content: [],
    locations: [],
    rawInput: null,
    capabilities: [],
    turnId: 'turn-1',
    subagent: null,
    permission: null,
    ...extra,
  };
}

test('acpRate.ts has zero DOM, React, or Tauri imports so Desktop and mobile-app can share it', () => {
  const source = readFileSync(new URL('../../src/features/sessions/acp/acpRate.ts', import.meta.url), 'utf8');
  const codeOnly = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  assert.doesNotMatch(codeOnly, /from\s+['"](?:react|react-dom|@tauri-apps\/)/);
  assert.doesNotMatch(codeOnly, /\b(?:window|document|HTMLElement|localStorage)\b/);
});

test('estimateTextTokens is strictly linear, additive, and handles ASCII + CJK text', () => {
  assert.equal(estimateTextTokens(''), 0);
  assert.equal(estimateTextTokens('abcd'), 1);
  assert.equal(estimateTextTokens('a'.repeat(40)), 10);
  assert.equal(estimateTextTokens('你好世界'), 3); // 4 CJK * 0.75 = 3
  const partA = 'Hello 世界 ';
  const partB = 'streaming 输出测试 1234';
  assert.equal(estimateTextTokens(partA + partB), estimateTextTokens(partA) + estimateTextTokens(partB));
});

test('formatAcpRate formats <10 with 1 decimal (floor 0.1) and >=10 as rounded integer', () => {
  assert.equal(formatAcpRate(null), '');
  assert.equal(formatAcpRate(undefined), '');
  assert.equal(formatAcpRate(Number.NaN), '');
  assert.equal(formatAcpRate(0), '');
  assert.equal(formatAcpRate(-5), '');
  assert.equal(formatAcpRate(0.03), '0.1');
  assert.equal(formatAcpRate(0.5), '0.5');
  assert.equal(formatAcpRate(4.24), '4.2');
  assert.equal(formatAcpRate(4.26), '4.3');
  assert.equal(formatAcpRate(9.94), '9.9');
  assert.equal(formatAcpRate(9.96), '10');
  assert.equal(formatAcpRate(10), '10');
  assert.equal(formatAcpRate(42.4), '42');
  assert.equal(formatAcpRate(42.6), '43');
});

test('initial snapshot and session switch seed baseline without spiking from historical messages', () => {
  let tracker = createAcpRateTracker();
  const initial = makeSnapshot({
    id: 's1',
    state: 'ready',
    timeline: [makeMessage('m1', 'agent', 'a'.repeat(4000))],
  });
  let res = observeAcpRate(tracker, initial, 1000);
  tracker = res.tracker;
  assert.deepEqual(res.reading, EMPTY_ACP_RATE_READING);
  assert.equal(hasAcpRateTelemetry(res.reading), false);

  // Switching to a different session with large history resets cleanly.
  const other = makeSnapshot({
    id: 's2',
    state: 'running',
    timeline: [makeMessage('m2', 'agent', 'b'.repeat(4000))],
  });
  res = observeAcpRate(tracker, other, 1200);
  assert.equal(res.reading.streaming, false);
  assert.equal(res.reading.live, null);
  assert.equal(res.reading.turnTokens, 0);
});

test('sliding window computes exact live TPS across warmup, steady 3s window, and speed shifts', () => {
  let tracker = createAcpRateTracker();
  // Seed idle session.
  ({ tracker } = observeAcpRate(tracker, makeSnapshot({ id: 's1', state: 'running', timeline: [] }), 0));

  // Emit 10 tokens (40 ASCII chars) every 250ms => exact 40 tok/s.
  let text = '';
  let reading = EMPTY_ACP_RATE_READING;
  for (let step = 0; step <= 16; step += 1) {
    const t = step * 250;
    text += 'a'.repeat(40);
    ({ tracker, reading } = observeAcpRate(
      tracker,
      makeSnapshot({ id: 's1', state: 'running', timeline: [makeMessage('m1', 'agent', text)] }),
      t,
    ));
    if (step === 0) {
      // Single point in time has no velocity yet.
      assert.equal(reading.live, null);
    } else if (step === 4) {
      // Warmup at 1000ms: 40 tokens over 1.0s = 40 tok/s.
      assert.equal(reading.streaming, true);
      assert.ok(Math.abs(reading.live - 40) < 0.01, `expected ~40 tok/s at warmup, got ${reading.live}`);
      assert.equal(formatAcpRate(reading.live), '40');
    } else if (step === 12) {
      // Exact 3s window boundary (RATE_WINDOW_MS): 120 tokens over 3.0s = 40 tok/s.
      assert.ok(Math.abs(reading.live - 40) < 0.01, `expected ~40 tok/s at 3s boundary, got ${reading.live}`);
    } else if (step === 16) {
      // Steady state at 4s: 120 tokens over 3.0s = 40 tok/s.
      assert.ok(Math.abs(reading.live - 40) < 0.01, `expected ~40 tok/s at steady state, got ${reading.live}`);
      assert.ok(Math.abs(reading.turnAverage - 40) < 0.01);
      assert.equal(reading.turnTokens, 170);
    }
  }

  // Speed doubles to 80 tok/s (20 tokens every 250ms) for 3s => smoothly reaches 80 tok/s.
  for (let step = 17; step <= 28; step += 1) {
    const t = step * 250;
    text += 'a'.repeat(80);
    ({ tracker, reading } = observeAcpRate(
      tracker,
      makeSnapshot({ id: 's1', state: 'running', timeline: [makeMessage('m1', 'agent', text)] }),
      t,
    ));
  }
  assert.ok(Math.abs(reading.live - 80) < 0.01, `expected ~80 tok/s after speedup, got ${reading.live}`);
});

test('slow stream preserves 1 decimal place below 10 tok/s without rounding to zero', () => {
  let tracker = createAcpRateTracker();
  ({ tracker } = observeAcpRate(tracker, makeSnapshot({ id: 's1', state: 'running', timeline: [] }), 0));

  let text = 'abcd'.repeat(2); // 2 tokens
  ({ tracker } = observeAcpRate(
    tracker,
    makeSnapshot({ id: 's1', state: 'running', timeline: [makeMessage('m1', 'agent', text)] }),
    1000,
  ));
  text += 'abcd'.repeat(2); // +2 tokens over 1000ms => 2.0 tok/s
  const { reading } = observeAcpRate(
    tracker,
    makeSnapshot({ id: 's1', state: 'running', timeline: [makeMessage('m1', 'agent', text)] }),
    2000,
  );
  assert.equal(reading.streaming, true);
  assert.ok(Math.abs(reading.live - 2.0) < 0.01);
  assert.equal(formatAcpRate(reading.live), '2.0');
});

test('stall decay smoothly drops live TPS and hides at RATE_STALL_MS while retaining turn average', () => {
  let tracker = createAcpRateTracker();
  ({ tracker } = observeAcpRate(tracker, makeSnapshot({ id: 's1', state: 'running', timeline: [] }), 0));

  let text = '';
  let reading = EMPTY_ACP_RATE_READING;
  for (let step = 0; step <= 12; step += 1) {
    text += 'a'.repeat(40); // 10 tokens every 250ms => 40 tok/s
    ({ tracker, reading } = observeAcpRate(
      tracker,
      makeSnapshot({ id: 's1', state: 'running', timeline: [makeMessage('m1', 'agent', text)] }),
      step * 250,
    ));
  }
  assert.ok(Math.abs(reading.live - 40) < 0.01);

  // 1000ms without new chunks (still < RATE_STALL_MS): sliding window decays gracefully.
  const midTick = tickAcpRate(tracker, 3000 + 1000);
  tracker = midTick.tracker;
  assert.equal(midTick.reading.streaming, true);
  assert.ok(midTick.reading.live < 40 && midTick.reading.live > 20, `expected decayed live rate, got ${midTick.reading.live}`);

  // At RATE_STALL_MS (2500ms silent): live rate hides cleanly, turn average stays intact.
  const stalled = tickAcpRate(tracker, 3000 + RATE_STALL_MS);
  tracker = stalled.tracker;
  assert.equal(stalled.reading.streaming, false);
  assert.equal(stalled.reading.live, null);
  assert.ok(Math.abs(stalled.reading.turnAverage - 40) < 0.01);
  assert.equal(stalled.reading.turnTokens, 130);

  // Resuming after a 10s silence starts a clean burst and does NOT dilute turnAverage with the 10s stall.
  text += 'a'.repeat(40);
  ({ tracker } = observeAcpRate(
    tracker,
    makeSnapshot({ id: 's1', state: 'running', timeline: [makeMessage('m1', 'agent', text)] }),
    13000,
  ));
  text += 'a'.repeat(40);
  ({ tracker, reading } = observeAcpRate(
    tracker,
    makeSnapshot({ id: 's1', state: 'running', timeline: [makeMessage('m1', 'agent', text)] }),
    13250,
  ));
  assert.equal(reading.streaming, true);
  assert.ok(Math.abs(reading.live - 40) < 0.01);
  assert.ok(Math.abs(reading.turnAverage - 40) < 0.01);
});

test('entering foreground tool execution or waiting_permission hides live TPS and preserves turn average', () => {
  let tracker = createAcpRateTracker();
  ({ tracker } = observeAcpRate(tracker, makeSnapshot({ id: 's1', state: 'running', timeline: [] }), 0));

  const msg1 = makeMessage('m1', 'agent', 'a'.repeat(80)); // 20 tokens
  ({ tracker } = observeAcpRate(tracker, makeSnapshot({ id: 's1', state: 'running', timeline: [msg1] }), 0));
  const msg2 = makeMessage('m1', 'agent', 'a'.repeat(160)); // +20 tokens in 500ms => 40 tok/s
  let res = observeAcpRate(tracker, makeSnapshot({ id: 's1', state: 'running', timeline: [msg2] }), 500);
  tracker = res.tracker;
  assert.equal(res.reading.streaming, true);
  assert.ok(Math.abs(res.reading.live - 40) < 0.01);

  // Foreground tool starts executing with no new text delta => live rate hides immediately.
  res = observeAcpRate(
    tracker,
    makeSnapshot({ id: 's1', state: 'running', timeline: [msg2, makeTool('t1', 'in_progress')] }),
    600,
  );
  tracker = res.tracker;
  assert.equal(res.reading.streaming, false);
  assert.equal(res.reading.live, null);
  assert.ok(Math.abs(res.reading.turnAverage - 40) < 0.01);

  // Waiting for permission also suppresses live TPS while keeping turn stats.
  res = observeAcpRate(
    tracker,
    makeSnapshot({ id: 's1', state: 'waiting_permission', timeline: [msg2, makeTool('t1', 'pending')] }),
    1000,
  );
  tracker = res.tracker;
  assert.equal(res.reading.streaming, false);
  assert.equal(res.reading.live, null);
  assert.ok(Math.abs(res.reading.turnAverage - 40) < 0.01);
});

test('turn completion clears live TPS and moves turn stats into previousAverage / previousTokens', () => {
  let tracker = createAcpRateTracker();
  ({ tracker } = observeAcpRate(tracker, makeSnapshot({ id: 's1', state: 'running', timeline: [] }), 0));

  ({ tracker } = observeAcpRate(
    tracker,
    makeSnapshot({ id: 's1', state: 'running', timeline: [makeMessage('m1', 'thought', 'a'.repeat(40))] }),
    100,
  ));
  let res = observeAcpRate(
    tracker,
    makeSnapshot({
      id: 's1',
      state: 'running',
      timeline: [
        makeMessage('m1', 'thought', 'a'.repeat(40)),
        makeMessage('m2', 'agent', 'a'.repeat(120)), // +30 tokens in 500ms => 60 tok/s
      ],
    }),
    600,
  );
  tracker = res.tracker;
  assert.equal(res.reading.streaming, true);
  assert.ok(Math.abs(res.reading.live - 60) < 0.01);
  assert.equal(res.reading.turnTokens, 40);

  // Turn finishes -> idle state.
  res = observeAcpRate(
    tracker,
    makeSnapshot({
      id: 's1',
      state: 'ready',
      timeline: [
        makeMessage('m1', 'thought', 'a'.repeat(40)),
        makeMessage('m2', 'agent', 'a'.repeat(120)),
        { kind: 'turn', id: 'turn-end-1', turnId: 'turn-1', reason: 'end_turn' },
      ],
    }),
    900,
  );
  tracker = res.tracker;
  assert.equal(res.reading.streaming, false);
  assert.equal(res.reading.live, null);
  assert.equal(res.reading.turnAverage, null);
  assert.equal(res.reading.turnTokens, 0);
  assert.ok(Math.abs(res.reading.previousAverage - 60) < 0.01);
  assert.equal(res.reading.previousTokens, 40);
  assert.equal(hasAcpRateTelemetry(res.reading), true);

  // Reading later while idle keeps previousAverage and never resurrects live TPS.
  const later = readAcpRate(tracker, 60_000);
  assert.equal(later.streaming, false);
  assert.equal(later.live, null);
  assert.ok(Math.abs(later.previousAverage - 60) < 0.01);
});

test('user messages and subagent messages do not distort main stream TPS, and rapid chunks clamp against spikes', () => {
  let tracker = createAcpRateTracker();
  ({ tracker } = observeAcpRate(tracker, makeSnapshot({ id: 's1', state: 'running', timeline: [] }), 0));

  // User prompt and subagent output should not count as main output tokens.
  let res = observeAcpRate(
    tracker,
    makeSnapshot({
      id: 's1',
      state: 'running',
      timeline: [
        makeMessage('u1', 'user', 'x'.repeat(2000)),
        makeMessage('sub1', 'agent', 'y'.repeat(2000), { subagent: 'child-1' }),
      ],
    }),
    500,
  );
  tracker = res.tracker;
  assert.equal(res.reading.live, null);
  assert.equal(res.reading.turnTokens, 0);

  // Rapid 10ms gap between two small chunks clamps span to RATE_MIN_SPAN_MS instead of spiking to 1000 tok/s.
  ({ tracker } = observeAcpRate(
    tracker,
    makeSnapshot({ id: 's1', state: 'running', timeline: [makeMessage('a1', 'agent', 'a'.repeat(40))] }),
    1000,
  ));
  res = observeAcpRate(
    tracker,
    makeSnapshot({ id: 's1', state: 'running', timeline: [makeMessage('a1', 'agent', 'a'.repeat(80))] }),
    1010,
  );
  const expectedCapped = 10 / (RATE_MIN_SPAN_MS / 1000);
  assert.ok(Math.abs(res.reading.live - expectedCapped) < 0.01, `expected clamped ${expectedCapped}, got ${res.reading.live}`);
});

test('nextRateFits hysteresis gates inline tok/s vs pulse dot without oscillation', () => {
  assert.equal(RATE_WINDOW_MS, 3000);
  let fits = false;
  fits = nextRateFits(RATE_SHOW_ROOM - 2, fits);
  assert.equal(fits, false);
  fits = nextRateFits(RATE_SHOW_ROOM, fits);
  assert.equal(fits, true);
  // Stays inline inside deadband down to RATE_HIDE_ROOM.
  fits = nextRateFits(RATE_HIDE_ROOM, fits);
  assert.equal(fits, true);
  // Collapses to pulse dot below RATE_HIDE_ROOM.
  fits = nextRateFits(RATE_HIDE_ROOM - 1, fits);
  assert.equal(fits, false);
  // Requires clearing RATE_SHOW_ROOM again to re-expand.
  fits = nextRateFits(RATE_HIDE_ROOM + 8, fits);
  assert.equal(fits, false);
  fits = nextRateFits(RATE_SHOW_ROOM + 4, fits);
  assert.equal(fits, true);
});

test('O(1) incremental append cache produces exact token deltas and sameAcpRateDisplay suppresses redundant UI updates', () => {
  let tracker = createAcpRateTracker();
  const history = Array.from({ length: 120 }, (_, i) => makeMessage(`h-${i}`, 'agent', `Historical line ${i} 你好世界`.repeat(10)));
  const initialTimeline = [...history];
  ({ tracker } = observeAcpRate(tracker, makeSnapshot({ id: 's-perf', state: 'running', timeline: initialTimeline }), 0));

  // Identical timeline reference short-circuits cleanly without altering tokens.
  const sameRef = observeAcpRate(tracker, makeSnapshot({ id: 's-perf', state: 'running', timeline: initialTimeline }), 100);
  assert.equal(sameRef.reading.turnTokens, 0);
  tracker = sameRef.tracker;

  // Incremental appends on the active message match full-text estimation identically.
  let active = 'Hello 世界 ';
  ({ tracker } = observeAcpRate(
    tracker,
    makeSnapshot({ id: 's-perf', state: 'running', timeline: [...history, makeMessage('live-1', 'agent', active)] }),
    1000,
  ));
  active += 'streaming 增量缓存验证 1234';
  const step2 = observeAcpRate(
    tracker,
    makeSnapshot({ id: 's-perf', state: 'running', timeline: [...history, makeMessage('live-1', 'agent', active)] }),
    1500,
  );
  assert.equal(step2.tracker.messageTokens['live-1'], estimateTextTokens(active));
  assert.equal(step2.reading.streaming, true);

  // sameAcpRateDisplay detects identical visible formatting (avoiding redundant React state updates).
  const readingA = { streaming: true, live: 42.1, turnAverage: 39.8, turnTokens: 120, previousAverage: null, previousTokens: 0 };
  const readingB = { streaming: true, live: 42.4, turnAverage: 40.2, turnTokens: 120, previousAverage: null, previousTokens: 0 };
  const readingC = { streaming: true, live: 43.1, turnAverage: 40.2, turnTokens: 120, previousAverage: null, previousTokens: 0 };
  assert.equal(sameAcpRateDisplay(readingA, readingB), true);
  assert.equal(sameAcpRateDisplay(readingA, readingC), false);
});
