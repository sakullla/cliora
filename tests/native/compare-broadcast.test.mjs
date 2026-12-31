import assert from 'node:assert/strict';
import test from 'node:test';
import { broadcastToCandidates, terminalBroadcastInput } from '../../src/features/sessions/compare/compareBroadcast.ts';

test('compare dispatch runs independently, attempts each session once and distinguishes missing replies', async () => {
  const targets = ['first', 'slow', 'queue', 'lost', 'removed', 'error', 'unchecked'].map((id) => ({ id, label: id, sessionId: id }));
  targets[4].cleanedUp = true;
  targets[5].launchError = 'stopped';
  targets.push({ id: 'alias', sessionId: 'first' });
  const pending = Promise.withResolvers();
  const calls = [];
  const run = broadcastToCandidates(targets, [...targets.map((target) => target.id).filter(id => id !== 'unchecked'), 'first'], async (id) => {
    calls.push(id);
    if (id === 'first') return pending.promise;
    if (id === 'slow') throw new Error('Not available');
    if (id === 'lost') throw new Error('timeout');
    return 'queued';
  }, (error) => error.message);
  assert.deepEqual(calls, ['first', 'slow', 'queue', 'lost']);
  pending.resolve('sent');
  const result = await run;
  assert.equal(result.sent, 1);
  assert.equal(result.queued, 1);
  assert.deepEqual(result.failed.map(entry => [entry.id, entry.uncertain]), [['slow', false], ['lost', true]]);
});

test('compare terminal follow-ups reject actions and submit exactly once', () => {
  assert.equal(terminalBroadcastInput('Run 中文', false), 'Run 中文\r');
  assert.equal(terminalBroadcastInput('one\ntwo', false), null);
  assert.equal(terminalBroadcastInput('one\ntwo', true), '\x1b[200~one\ntwo\x1b[201~\r');
  for (const text of ['', '  ', 'a\tb', 'a\rb', 'a\x1b[201~x', '\x03stop', 'x\x9b4', '\0cancel']) {
    assert.equal(terminalBroadcastInput(text, true), null);
  }
});
