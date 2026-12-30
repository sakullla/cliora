import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_READ_ENTRIES, READ_STATE_PREFIX, ReadState, markerOf } from '../../mobile-app/src/models/readState.ts';

const memory = () => {
  const values = new Map();
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: (key) => { values.delete(key); },
  };
};
const marker = (extra = {}) => ({ message_id: 'agent-t1-0', length: 10, outcome: 'end_turn', turn_id: 't1', ...extra });
const listed = (id, extra = {}, mark = {}) => ({
  id, tool_id: 'codex', state: 'ready', seq: 5, native_id: `native-${id}`, reply_marker: marker(mark), ...extra,
});
const start = (...sessions) => {
  const state = new ReadState(memory());
  state.observe('h', sessions, []);
  return state;
};
const unread = (state, host = 'h') => [...state.unreadOf(host)].sort();

test('a computer paired for the first time has nothing unread, a running session is news once it ends', () => {
  const state = start(...Array.from({ length: 20 }, (_, i) => listed(`s${i}`)), listed('run', { state: 'running' }));
  assert.deepEqual(unread(state), []);
  state.observe('h', [listed('run', { state: 'running', seq: 8 }, { length: 400 })], []);
  assert.deepEqual(unread(state), []);
  state.observe('h', [listed('run', { seq: 9 }, { turn_id: 't2', length: 500 })], []);
  assert.deepEqual(unread(state), ['acp|run']);
});

test('a reply, an end without a reply and a failure are news; a stopped turn only with a reply', () => {
  const cases = [
    [{ message_id: 'agent-t2-0', turn_id: 't2' }, true],
    [{ turn_id: 't2' }, true],
    [{ outcome: 'failed', turn_id: 't2' }, true],
    [{ outcome: 'exited' }, true],
    [{ outcome: 'cancelled', turn_id: 't2' }, false],
    [{ outcome: 'cancelled', turn_id: 't2', message_id: 'agent-t2-0' }, true],
    [{}, false],
  ];
  for (const [mark, expected] of cases) {
    const state = start(listed('a'));
    state.observe('h', [listed('a', { seq: 9 }, mark)], []);
    assert.equal(state.unreadOf('h').has('acp|a'), expected, JSON.stringify(mark));
  }
});

test('a restored conversation keeps what it was, read or unread, until a turn ends there', () => {
  const restored = [
    ['resumed without its messages', { message_id: null, length: 0, outcome: '', turn_id: null }],
    ['replayed under other ids', { message_id: 'replay-agent-3', outcome: '', turn_id: null }],
    ['closed again', { message_id: 'replay-agent-3', outcome: 'disconnected', turn_id: null }],
    ['failed to come back', { message_id: null, length: 0, outcome: 'failed', turn_id: null }],
  ];
  for (const wasUnread of [false, true]) {
    for (const [name, mark] of restored) {
      const state = start(listed('old', { native_id: 'n' }));
      if (wasUnread) state.observe('h', [listed('old', { native_id: 'n', seq: 9 }, { turn_id: 't2' })], []);
      const expected = (id) => (wasUnread ? [`acp|${id}`] : []);
      // The phone may see it start, or only afterwards. Its messages may arrive later still.
      state.observe('h', [listed('new', { native_id: 'n', state: 'starting', seq: 1 }, { message_id: null, length: 0, outcome: '', turn_id: null })], []);
      state.observe('h', [listed('new', { native_id: 'n', seq: 3 }, mark)], []);
      assert.deepEqual(unread(state), expected('new'), name);
      state.observe('h', [listed('late', { native_id: 'n', seq: 3 }, mark)], []);
      assert.deepEqual(unread(state), expected('late'), `${name}, seen at once`);
      // A real reply after the restore.
      state.observe('h', [listed('late', { native_id: 'n', seq: 8 }, { message_id: 'agent-t9-0', turn_id: 't1' })], []);
      assert.deepEqual(unread(state), ['acp|late'], `${name}, then a reply`);
    }
  }
});

test('a reply that came between the restore and the next look is news', () => {
  const state = start(listed('old', { native_id: 'n' }));
  state.observe('h', [listed('new', { native_id: 'n' }, { message_id: 'agent-t1-0', turn_id: 't1' })], []);
  assert.deepEqual(unread(state), ['acp|new']);
});

test('a conversation listed beside its ended self counts once', () => {
  const state = start(listed('old', { native_id: 'n' }));
  const both = [
    listed('new', { native_id: 'n' }, { message_id: null, length: 0, outcome: '', turn_id: null }),
    listed('old', { native_id: 'n', state: 'closed' }),
  ];
  for (let i = 0; i < 3; i += 1) state.observe('h', both, []);
  assert.deepEqual(unread(state), []);
});

test('a session that gets its native id later keeps its mark', () => {
  const state = start(listed('a', { native_id: null }));
  state.observe('h', [listed('a', { native_id: null, seq: 6 }, { turn_id: 't2' })], []);
  state.observe('h', [listed('a', { seq: 7 }, { turn_id: 't2' })], []);
  assert.deepEqual(unread(state), ['acp|a']);
});

test('what was on the screen is read, also after a restart of the app, and a later turn is news again', () => {
  const storage = memory();
  let state = new ReadState(storage);
  state.observe('h', [listed('a')], []);
  state.observe('h', [listed('a', { seq: 9 }, { turn_id: 't2', message_id: 'agent-t2-0', length: 6 })], []);
  const snapshot = {
    id: 'a', toolId: 'codex', nativeSessionId: 'native-a', state: 'ready', seq: 9, lastTurnReason: 'end_turn', endReason: '',
    timeline: [
      { kind: 'message', id: 'agent-t2-0', role: 'agent', text: '你好', subagent: null },
      { kind: 'message', id: 'child', role: 'agent', text: 'x', subagent: 'c' },
      { kind: 'turn', id: 't2-end', turnId: 't2', reason: 'end_turn' },
    ],
  };
  assert.deepEqual(markerOf(snapshot), marker({ message_id: 'agent-t2-0', length: 6, turn_id: 't2' }));
  assert.deepEqual(unread(new ReadState(storage)), ['acp|a']);
  state.sessionSeen('h', snapshot);
  state = new ReadState(storage);
  assert.deepEqual(unread(state), []);
  state.observe('h', [listed('a', { seq: 12 }, { turn_id: 't2', message_id: 'agent-t2-0', length: 6 })], []);
  assert.deepEqual(unread(state), []);
  state.observe('h', [listed('a', { seq: 15 }, { turn_id: 't3', message_id: 'agent-t2-0', length: 6 })], []);
  assert.deepEqual(unread(state), ['acp|a']);
});

test('a terminal is news when it ends, unless it was closed or seen here', () => {
  const state = start();
  state.observe('h', [], [{ id: 'a', running: true }, { id: 'b', running: true }, { id: 'c', running: false }]);
  state.terminalSeen('h', 'b');
  state.observe('h', [], [{ id: 'a', running: false }, { id: 'b', running: false }, { id: 'c', running: false }]);
  assert.deepEqual(unread(state), ['pty|a']);
  state.terminalSeen('h', 'a');
  assert.deepEqual(unread(state), []);
});

test('marks belong to one computer, are cleared together or with it, and stay bounded', () => {
  const storage = memory();
  const state = new ReadState(storage);
  for (const host of ['h', 'other']) {
    state.observe(host, [listed('a')], []);
    state.observe(host, [listed('a', { seq: 9 }, { turn_id: 't2' })], []);
  }
  state.markAllRead('h');
  assert.deepEqual([unread(state), unread(state, 'other')], [[], ['acp|a']]);
  assert.equal(state.clear('other'), 1);
  assert.equal(storage.getItem(`${READ_STATE_PREFIX}other`), null);
  assert.deepEqual(unread(state, 'other'), []);

  state.observe('h', Array.from({ length: MAX_READ_ENTRIES }, (_, i) => listed(`n${i}`)), []);
  const kept = JSON.parse(storage.getItem(`${READ_STATE_PREFIX}h`));
  assert.equal(Object.keys(kept).length, MAX_READ_ENTRIES);
  assert.equal(Object.values(kept).some((entry) => entry.id === 'a'), false, 'the one no longer listed goes first');
});

test('without markers nothing is recorded, and a broken record is ignored', () => {
  const storage = memory();
  storage.setItem(`${READ_STATE_PREFIX}h`, '{"x":null,"y":{"id":1},"z":');
  const state = new ReadState(storage);
  state.observe('h', [{ id: 'a', tool_id: 'codex', state: 'ready', seq: 1 }], []);
  assert.equal(state.knowsMarkers('h'), false);
  state.observe('h', [listed('a')], []);
  assert.equal(state.knowsMarkers('h'), true);
});
