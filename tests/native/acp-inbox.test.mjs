import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acpInboxRequests } from '../../src/features/sessions/acpStore.ts';
import { acpLivePendingCount, acpPendingAttentionKind } from '../../src/features/sessions/acpSession.ts';
import { pendingApprovalItems, pendingAskUserItems, pendingItems } from '../../src/features/sessions/acp/acpView.ts';
import { collectBatchablePermissions } from '../../src/features/sessions/acp/acpBatchApproval.ts';

const allow = { optionId: 'yes', name: 'Allow once', kind: 'allow_once' };
const deny = { optionId: 'no', name: 'Deny once', kind: 'reject_once' };
function card(id, options = [allow, deny], extra = {}) {
  return { kind: 'tool', id, turnId: 'turn-1', callId: 'call-' + id, title: 'Check ' + id, locations: [],
    permission: { requestId: id, options }, ...extra };
}

test('rail, dock and inbox share one tail lookup for a long live conversation', () => {
  const history = Array(20000).fill({ kind: 'message' });
  const question = card('q');
  question.permission.userQuestion = true;
  history.push(card('older'), question, card('last'));
  let reads = 0;
  const timeline = new Proxy(history, { get: (array, prop) => {
    if (typeof prop === 'string' && /^\d+$/.test(prop)) reads++;
    return array[prop];
  } });
  const snapshot = { timeline, state: 'waiting_permission', pending: ['last', 'older', 'q'] };
  assert.equal(acpLivePendingCount(snapshot), 3);
  assert.equal(acpPendingAttentionKind(snapshot), 'approval');
  assert.deepEqual(pendingItems(snapshot), ['older', 'q', 'last']);
  assert.deepEqual(pendingApprovalItems(snapshot), ['older', 'last']);
  assert.deepEqual(pendingAskUserItems(snapshot), [question]);
  assert.deepEqual(acpInboxRequests(snapshot).map((item) => item.id), ['older', 'q', 'last']);
  assert.equal(reads, 3);
  const changed = { ...snapshot, pending: ['q'] };
  assert.equal(acpLivePendingCount(changed), 1);
  assert.equal(acpPendingAttentionKind(changed), 'question');
  assert.equal(reads, 5);
  assert.deepEqual(acpInboxRequests({ ...snapshot, state: 'closed' }), []);
  assert.deepEqual(acpInboxRequests({ ...snapshot, timeline: [], pending: ['gone'] }), []);
});

test('secret operations and duplicate option IDs are excluded from inline and batch approval', () => {
  const sensitive = [
    card('tail', undefined, { rawInput: 'log '.repeat(160) + 'read_secret hidden-name' }),
    card('title', undefined, { title: 'cliora-secret read hidden-name' }),
    card('tool', [{ ...allow, name: 'Use secret' }, deny]),
    card('ref', undefined, { rawInput: JSON.stringify({ secretIds: ['test-only'] }) }),
  ];
  const duplicate = card('ambiguous', [allow, { ...deny, optionId: 'yes' }]);
  const timeline = [...sensitive, duplicate, card('only-deny', [deny]), card('only-allow', [allow])];
  const actions = acpInboxRequests({ state: 'waiting_permission', timeline, pending: timeline.map((item) => item.id) });
  assert.equal(actions.length, 7);
  for (const action of actions.slice(0, 4)) {
    assert.equal(action.redlineReason, 'prompt_secret_redline');
    assert.equal(action.summary, undefined);
    assert.equal(action.label, '');
  }
  assert.equal(actions[4].redlineReason, 'ambiguous_options');
  const all = collectBatchablePermissions(timeline);
  assert.deepEqual(all.allowOnce.map((entry) => entry.requestId), ['only-allow']);
  assert.deepEqual(all.rejectOnce.map((entry) => entry.requestId), ['only-deny']);
});

test('an old approval cannot match a new turn, permission option or different operation', async () => {
  const { inlineActions, sameInboxApproval } = await import('../../src/features/sessions/inboxDecision.ts');
  const permission = acpInboxRequests({
    state: 'waiting_permission', pending: ['x'], timeline: [card('x', [deny])],
  })[0];
  assert.deepEqual(inlineActions(permission), { approve: false, deny: true });
  assert.ok(sameInboxApproval(permission, { ...permission }));
  for (const change of [{ id: 'y' }, { cardId: 'new' }, { turnId: '2' }, { summary: 'different' },
    { label: 'changed' }, { rejectOptionId: 'new-option' }, { redline: true }, { actionKind: 'access' }]) {
    assert.ok(!sameInboxApproval(permission, { ...permission, ...change }));
  }
  const write = { kind: 'access', requestId: 'w', decision: 'pending', accessKind: 'write', path: '/tmp/example', diff: {} };
  const access = acpInboxRequests({ state: 'waiting_permission', pending: ['w'], timeline: [write] })[0];
  assert.deepEqual(inlineActions(access), { approve: false, deny: false });
});
