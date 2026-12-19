import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildPinnedAttentionList,
  groupAttention,
  preferRecentSnapshot,
  uniqueSecretNotices,
} from '../../mobile-app/src/models/companionModels.ts';
import { WebHostSyncState } from '../../mobile-app/src/lib/webEngine/sync.ts';
import {
  notificationEnabled,
  setNotificationEnabled,
} from '../../mobile-app/src/lib/notificationPreferences.ts';

test('task center combines questions and permissions only in one execution target and session', () => {
  const approval = {
    item_id: 'a', session_kind: 'acp', session_id: 's', host_label: 'same',
    target_id: 'alpha', updated_at: 2, pending_count: 2, kind: 'approval',
  };
  const question = { ...approval, item_id: 'q', pending_count: 1, kind: 'answer' };
  const original = Object.freeze([
    approval, question, { ...approval, updated_at: 1, pending_count: 8 },
    { ...approval, target_id: 'beta' }, { ...approval, session_kind: 'pty' },
    { ...approval, session_id: 'other' }, { ...approval, item_id: 'f', kind: 'failure' },
  ]);
  const result = groupAttention(original);
  assert.equal(result.length, 5);
  const combined = result.find((item) => item.requests.length === 2);
  assert.equal(combined.pending_count, 3);
  assert.deepEqual(combined.requests, [approval, question]);
  assert.equal(approval.pending_count, 2);
  assert.equal(groupAttention([question])[0].pending_count, 1);
});

test('readonly notices survive reconnect once per session without displacing actionable tasks', () => {
  const notice = { aliases: ['A', 'B'], source: 'desktop', expires_at: 400, session_id: 's' };
  const notices = uniqueSecretNotices([notice, { ...notice, aliases: ['B', 'A'] }, { ...notice, session_id: 'y' }]);
  assert.equal(notices.length, 2);
  const pinned = buildPinnedAttentionList([
    { item_id: 'p', session_id: 's', kind: 'answer', pending_count: 1, updated_at: 100 },
  ], notices);
  assert.deepEqual(groupAttention(pinned).map((row) => row.kind),
    ['answer', 'secret_desktop_only', 'secret_desktop_only']);
});

test('stale lifecycle updates cannot close or resurrect a newer session or duplicate turn completion', () => {
  const sync = new WebHostSyncState();
  const live = { id: 's', seq: 9, state: 'running' };
  const old = { id: 's', seq: 7, state: 'failed' };
  assert.equal(preferRecentSnapshot(live, old), live);
  sync.recordAcpSnapshot(live, 1);
  sync.applyAcpCatchup({ session_id: 's', latest_seq: 7, mode: 'full_snapshot', snapshot: old }, 2);
  sync.recordAcpSnapshot(old, 3);
  assert.equal(sync.isSessionEnded('s'), false);
  const event = { status: { state: 'ready', lastTurnReason: 'end_turn' } };
  assert.equal(sync.isCompletingTurn('s', 7, event), false);
  assert.equal(sync.isCompletingTurn('s', 10, event), true);
  sync.recordAcpEvent('s', 10, event, 4);
  assert.equal(sync.isCompletingTurn('s', 10, event), false);
  sync.recordAcpEvent('s', 12, { state: 'closed' }, 5);
  sync.recordAcpEvent('s', 11, { state: 'running' }, 6);
  assert.equal(sync.isSessionEnded('s'), true);
});

test('notification opt-out isolates hosts and kinds even without browser storage', () => {
  setNotificationEnabled('a', 'completed', false);
  assert.equal(notificationEnabled('a', 'completed'), false);
  assert.equal(notificationEnabled('a', 'approval'), true);
  assert.equal(notificationEnabled('b', 'completed'), true);
  setNotificationEnabled('a', 'completed', true);
  assert.equal(notificationEnabled('a', 'completed'), true);
});
