import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createAcpStore } from '../../src/features/sessions/acpStore.ts';
import { MobileSessionStore } from '../../mobile-app/src/lib/mobileSessionStore.ts';

// What the real outbox sent while pages reloaded, confirmations were lost and snapshots were
// answered late. Written by the Rust test of the same name in src-tauri/src/acp/delivery.rs.
const cases = JSON.parse(readFileSync(new URL('../fixtures/acp/delivery-interleavings.json', import.meta.url), 'utf8'));

function snapshot({ seq, messages, terminals }) {
  return {
    id: 'one', toolId: 'codex', projectId: null, directory: '/work', mode: 'normal', interaction: 'acp',
    state: 'running', nativeSessionId: 'native-1', resume: 'none', authError: null, pending: [], grants: [], plan: [], commands: [],
    timeline: messages.map(([id, text]) => ({ kind: 'message', id, role: 'agent', text, truncated: false, turnId: 'turn-1', subagent: null })),
    terminals: terminals.map(([terminalId, output]) => ({ terminalId, output, command: 'run', cwd: '/work', truncated: false, exitStatus: null, released: false })),
    config: { modes: null, options: [], models: null }, info: { title: null, updatedAt: null, usage: null },
    diagnostics: [], lastTurnReason: '', endReason: '', seq,
  };
}
const held = (snap) => ({
  seq: snap.seq,
  messages: snap.timeline.map(({ id, text }) => [id, text]),
  terminals: snap.terminals.map(({ terminalId, output }) => [terminalId, output]),
});

const readers = cases.flatMap(({ host, readers: logs }) => logs.map((log) => ({ host, log })));

test('the fixture holds joined events and events that arrive before their snapshot', () => {
  assert.ok(readers.some(({ log }) => log.some(({ event }) => event && (event.text.match(/;/g)?.length ?? 0) > 3)));
  assert.ok(readers.some(({ host, log }) => {
    const read = log.findIndex((step) => step.read);
    return log.slice(0, read).some(({ event }) => event.seq > log[read].read.seq) && host.seq > 0;
  }));
});

for (const [when, every] of [['after every event', 1], ['every few events', 5], ['once the window is shown again', Infinity]]) {
  test(`a window holds exactly the text of the host, folded ${when}`, () => {
    for (const { host, log } of readers) {
      const store = createAcpStore({ schedule: () => () => {} });
      log.forEach(({ read, event }, index) => {
        if (read) store.register(snapshot(read));
        else store.push(event);
        if ((index + 1) % every === 0) store.flush();
      });
      store.flush();
      assert.deepEqual(held(store.get('one').snapshot), host);
    }
  });

  test(`a phone holds exactly the text of the host, folded ${when}`, () => {
    for (const { host, log } of readers) {
      const store = new MobileSessionStore();
      log.forEach(({ read, event }, index) => {
        if (read) store.setAcpSnapshot('host', snapshot(read));
        else store.queueAcpEvent('host', 'one', event);
        if ((index + 1) % every === 0) store.flushNow();
      });
      store.flushNow();
      assert.deepEqual(held(store.getAcpSession('host', 'one')), host);
    }
  });
}

const chunk = (seq, text = `${seq};`) => ({ sessionId: 'one', seq, kind: 'chunk', messageId: 'm', role: 'agent', text, truncated: false, turnId: 'turn-1', subagent: null });
const upTo = (seq) => ({ seq, messages: [['m', Array.from({ length: seq }, (_, index) => `${index + 1};`).join('')]], terminals: [] });

test('a phone that missed events takes an older snapshot and what it heard since', () => {
  const store = new MobileSessionStore();
  store.setAcpSnapshot('host', snapshot(upTo(2)));
  store.queueAcpEvent('host', 'one', chunk(3));
  store.flushNow();
  // 4 to 6 went by while another conversation was open. The snapshot is read at 7, and 8 overtakes it.
  store.queueAcpEvent('host', 'one', chunk(7));
  store.queueAcpEvent('host', 'one', chunk(8));
  store.flushNow();
  const shown = store.setAcpSnapshot('host', snapshot(upTo(7)));
  assert.deepEqual(held(shown), upTo(8));
  // A read that is older still changes nothing.
  assert.deepEqual(held(store.setAcpSnapshot('host', snapshot(upTo(7)))), upTo(8));
  store.queueAcpEvent('host', 'one', chunk(9));
  store.flushNow();
  assert.deepEqual(held(store.getAcpSession('host', 'one')), upTo(9));
});

test('a window that heard more than it keeps before the first snapshot reads the conversation again', () => {
  const store = createAcpStore({ schedule: () => () => {} });
  for (let seq = 3; seq <= 9_000; seq += 1) store.push(chunk(seq, 'x'));
  store.flush();
  assert.equal(store.has('one'), false);
  store.register(snapshot(upTo(2)));
  assert.deepEqual(store.held(), {}, 'what was dropped is not in this snapshot');
  store.register(snapshot(upTo(9_000)));
  assert.deepEqual(store.held(), { one: 9_000 });
  assert.deepEqual(held(store.get('one').snapshot), upTo(9_000));
});
