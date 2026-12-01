import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  IDLE_GAP_MS,
  createRateTracker,
  estimateTokens,
  observeRate,
  rateSettlesIn,
  readRate,
  turnOutput,
} from '../../src/features/sessions/acp/acpRate.ts';

const user = (id, turnId) => ({ kind: 'message', id, role: 'user', text: '继续', truncated: false, turnId, subagent: null });
const reply = (id, turnId, text, extra = {}) => ({ kind: 'message', id, role: 'agent', text, truncated: false, turnId, subagent: null, ...extra });
const tool = (id, turnId, rawInput, extra = {}) => ({ kind: 'tool', callId: id, id, turnId, title: 'write', toolKind: 'edit', status: 'in_progress', rawInput, subagent: null, ...extra });

/** Feeds a reply that grows by `step` characters every `every` ms. */
function stream(tracker, { turnId = 't1', start = 0, chunks = 10, every = 100, step = 40, state = 'running', seq = 1, prefix = [] }) {
  let text = '';
  let at = start;
  for (let index = 0; index < chunks; index += 1) {
    text += 'x'.repeat(step);
    at += every;
    observeRate(tracker, { seq: seq + index, state, timeline: [...prefix, user('u-' + turnId, turnId), reply('a-' + turnId, turnId, text)] }, at);
  }
  return { at, seq: seq + chunks, text };
}

test('tokens are estimated per CJK character and per four other characters', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abcdefgh'), 2);
  assert.equal(estimateTokens('你好世界'), 4);
  assert.equal(estimateTokens('你好abcd'), 3);
});

test('only reply and thought text from the current main turn count', () => {
  const cache = new Map();
  const timeline = [
    user('u0', 't0'), reply('a0', 't0', 'x'.repeat(400)),
    user('u1', 't1'), reply('th', 't1', 'y'.repeat(40), { role: 'thought' }),
    tool('w1', 't1', '{"path":"a.ts","content":"' + 'z'.repeat(12) + '"}'),
    reply('s1', 't1', 'q'.repeat(400), { subagent: 'child-1' }),
    { kind: 'notice', id: 'n1', level: 'info', code: '', text: 'note' },
    reply('a1', 't1', 'x'.repeat(80)),
  ];
  const first = turnOutput(timeline, cache);
  assert.equal(first.turnId, 'u1');
  assert.equal(first.tokens, 10 + 20);
  const grown = [...timeline.slice(0, -1), reply('a1', 't1', 'x'.repeat(80) + '你好')];
  assert.equal(turnOutput(grown, cache).tokens, 32);
  const replaced = [...timeline.slice(0, -1), reply('a1', 't1', '好'.repeat(82))];
  assert.equal(turnOutput(replaced, cache).tokens, 92);
});

test('a steady stream reads as its speed, live while it streams and as the turn average after it pauses', () => {
  const tracker = createRateTracker();
  // 40 characters = 10 tokens every 100 ms: 100 tokens per second.
  const { at } = stream(tracker, { chunks: 20 });
  const live = readRate(tracker, at);
  assert.ok(live);
  assert.equal(Math.round(live.live), 100);
  assert.equal(Math.round(live.average), 100);
  assert.equal(live.current, true);
  // After the pause the live figure is gone and the average stays.
  assert.equal(rateSettlesIn(tracker, at), IDLE_GAP_MS + 1);
  const later = readRate(tracker, at + IDLE_GAP_MS + 1);
  assert.equal(later.live, null);
  assert.equal(Math.round(later.average), 100);
  assert.equal(rateSettlesIn(tracker, at + IDLE_GAP_MS + 1), null);
});

test('time spent running a tool is neither writing time nor tokens', () => {
  const tracker = createRateTracker();
  const first = stream(tracker, { chunks: 10 });
  // A 30-second tool run, then the agent writes at the same pace again.
  const timeline = (text) => [user('u-t1', 't1'), reply('a-t1', 't1', first.text), reply('b', 't1', text)];
  let text = '';
  let at = first.at + 30000;
  for (let index = 0; index < 10; index += 1) {
    text += 'x'.repeat(40);
    observeRate(tracker, { seq: first.seq + index, state: 'running', timeline: timeline(text) }, at);
    at += 100;
  }
  assert.equal(Math.round(readRate(tracker, at).average), 100);
});

test('replayed history, a single burst and a fresh session show no rate', () => {
  const tracker = createRateTracker();
  assert.equal(readRate(tracker, 0), null);
  // A restore replays a whole reply while no turn runs.
  stream(tracker, { state: 'ready', chunks: 20 });
  assert.equal(readRate(tracker, 2100), null);
  // A reply that arrives in one piece has no measured time.
  const burst = createRateTracker();
  observeRate(burst, { seq: 1, state: 'running', timeline: [user('u', 't1')] }, 0);
  observeRate(burst, { seq: 2, state: 'running', timeline: [user('u', 't1'), reply('a', 't1', 'x'.repeat(4000))] }, 1200);
  assert.equal(readRate(burst, 1200), null);
});

test('a new turn starts its own count and shows the last turn’s average until it has one', () => {
  const tracker = createRateTracker();
  const first = stream(tracker, { chunks: 20 });
  observeRate(tracker, { seq: first.seq, state: 'ready', timeline: [user('u-t1', 't1'), reply('a-t1', 't1', first.text)] }, first.at + 10);
  const prefix = [user('u-t1', 't1'), reply('a-t1', 't1', first.text)];
  observeRate(tracker, { seq: first.seq + 1, state: 'running', timeline: [...prefix, user('u-t2', 't2')] }, first.at + 5000);
  const waiting = readRate(tracker, first.at + 5000);
  assert.equal(waiting.current, false);
  assert.equal(Math.round(waiting.average), 100);
  // The new turn writes twice as fast.
  const second = stream(tracker, { turnId: 't2', start: first.at + 5000, chunks: 20, step: 80, seq: first.seq + 2, prefix });
  const now = readRate(tracker, second.at);
  assert.equal(now.current, true);
  assert.equal(Math.round(now.live), 200);
  // The same sequence is read once: a render for another reason changes nothing.
  observeRate(tracker, { seq: second.seq - 1, state: 'running', timeline: [] }, second.at + 50);
  assert.equal(Math.round(readRate(tracker, second.at).live), 200);
});
