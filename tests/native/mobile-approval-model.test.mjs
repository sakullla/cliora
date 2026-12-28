import assert from 'node:assert/strict';
import test from 'node:test';
import {
  collectPendingEntries, describePermission, followingRequest, permissionChoices, reconcileBatch, tapTooSoon,
} from '../../mobile-app/src/models/approvalModel.ts';

const tool = (requestId, extra = {}, permission = {}) => ({
  kind: 'tool', id: `t-${requestId}`, callId: requestId, title: 'Edit a.ts', toolKind: 'edit', status: 'pending', content: [],
  locations: [], rawInput: null, output: null, capabilities: [], turnId: '1', subagent: null, ...extra,
  permission: { requestId, turnId: '1', options: [], ...permission },
});

test('only open requests are listed, and those without loaded content are counted', () => {
  const timeline = [tool('a'), tool('b'), tool('q', {}, { userQuestion: true }), tool('old')];
  const { entries, missing } = collectPendingEntries({ pending: ['a', 'b', 'q', 'far'], timeline }, new Set(['a']));
  assert.deepEqual(entries.map((entry) => [entry.kind, entry.requestId]), [['permission', 'b'], ['question', 'q']]);
  assert.equal(missing, 1);
});

test('the request on screen stays; when it goes, the next one in order follows', () => {
  assert.equal(followingRequest(['a', 'b', 'c'], 'b', ['new', 'b', 'c']), 'b');
  assert.equal(followingRequest(['a', 'b', 'c'], 'b', ['a', 'c']), 'c');
  assert.equal(followingRequest(['a', 'b'], 'b', ['a']), 'a');
  assert.equal(followingRequest(['a'], 'a', []), null);
});

test('taps are ignored for 300 ms', () => {
  assert.equal(tapTooSoon(1000, 1299), true);
  assert.equal(tapTooSoon(1000, 1300), false);
});

test('a change without content is reported as missing, a command that was cut as cut', () => {
  assert.equal(describePermission(tool('a'), '/srv').diffMissing, true);
  const change = { type: 'diff', path: '/srv/a.ts', oldText: '', newText: 'x' };
  assert.equal(describePermission(tool('a', { content: [change] }), '/srv').diffMissing, false);
  assert.equal(describePermission(tool('a', { toolKind: 'read' }), '/srv').diffMissing, false);
  const run = (rawInput) => describePermission(tool('a', { toolKind: 'execute', title: 'Run', rawInput }, { subject: 'npm test' }), '/srv');
  assert.equal(run('{"command":"npm test"}').commandCut, false);
  assert.equal(run('{"command":"npm te').commandCut, true);
});

test('a lasting option is never the main button', () => {
  const always = { optionId: '1', name: 'Always', kind: 'allow_always' };
  const once = { optionId: '2', name: 'Once', kind: 'allow_once' };
  const choices = permissionChoices([always, once]);
  assert.equal(choices.allow, once);
  assert.deepEqual(choices.others, [{ option: always, persistent: true }]);
  assert.equal(permissionChoices([always]).allow, null);
});

test('an item the computer did not report on counts as failed', () => {
  const items = ['a', 'b', 'c'].map((requestId) => ({ requestId, title: requestId, optionId: '1' }));
  const result = reconcileBatch(items, [{ request_id: 'a', status: 'settled' }, { request_id: 'b', status: 'already_settled' }]);
  assert.deepEqual([result.settled, result.elsewhere, result.failed].map((group) => group.map((item) => item.requestId)), [['a'], ['b'], ['c']]);
});
