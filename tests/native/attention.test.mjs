import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attentionBadgeCount, attentionReasonFor, buildAttentionSnapshot, completedTurns } from '../../src/lib/attention.ts';
import { acpLivePendingCount, acpPendingAttentionKind } from '../../src/features/sessions/acpSession.ts';
import { DEFAULT_NOTIFICATION_PREFERENCES, notificationPreferences } from '../../src/types/attention.ts';

const row = (overrides = {}) => ({
  id: 's1',
  targetId: null,
  toolId: 'codex',
  toolName: 'Codex',
  title: '修复登录',
  place: 'cliora',
  running: true,
  task: 'working',
  attentionKind: null,
  unread: false,
  ...overrides,
});

test('attention reason follows the shared task state, not the CLI id', () => {
  assert.equal(attentionReasonFor(row({ task: 'needsYou', attentionKind: 'approval' })), 'approval');
  assert.equal(attentionReasonFor(row({ task: 'needsYou', attentionKind: 'question' })), 'answer');
  assert.equal(attentionReasonFor(row({ task: 'needsYou', attentionKind: null })), 'approval');
  assert.equal(attentionReasonFor(row({ task: 'error', unread: true })), 'failure');
  assert.equal(attentionReasonFor(row({ task: 'error', unread: false })), null);
  assert.equal(attentionReasonFor(row({ task: 'ended' })), null);
  assert.equal(attentionReasonFor(row({ task: 'working' })), null);
});

test('the snapshot carries running and waiting sessions only, with a stable attention start', () => {
  const first = buildAttentionSnapshot([
    row({ task: 'needsYou', attentionKind: 'approval' }),
    row({ id: 's2', task: 'working' }),
    row({ id: 's3', task: 'ended', running: false }),
    row({ id: 's4', task: 'error', unread: true }),
    row({ id: 's5', task: 'unknown', running: false }),
  ], { s1: 100 }, 500);
  assert.deepEqual(first.snapshot.sessions.map(session => session.sessionId), ['s1', 's2', 's4']);
  assert.equal(first.snapshot.sessions[0].sinceMs, 100);
  assert.equal(first.snapshot.sessions[0].reason, 'approval');
  assert.equal(first.snapshot.sessions[1].reason, null);
  assert.equal(first.snapshot.sessions[1].sinceMs, 0);
  assert.equal(first.snapshot.sessions[2].reason, 'failure');
  assert.equal(first.snapshot.sessions[2].sinceMs, 500);
  assert.deepEqual(first.since, { s1: 100, s4: 500 });

  const second = buildAttentionSnapshot([row({ task: 'working' })], first.since, 900);
  assert.deepEqual(second.since, {});
  assert.deepEqual(second.snapshot.sessions.map(session => session.sessionId), ['s1']);
});

test('a snapshot has display fields only, so no prompt or transcript can leak into a notification', () => {
  const { snapshot } = buildAttentionSnapshot([row({ task: 'needsYou' })], {}, 10);
  assert.deepEqual(Object.keys(snapshot.sessions[0]).sort(), [
    'place', 'reason', 'running', 'sessionId', 'sinceMs', 'targetId', 'title', 'toolId', 'toolName',
  ]);
  assert.equal(snapshot.sessions.length, 1);
});

test('remote sessions keep their target so an opened notification can switch host first', () => {
  const { snapshot } = buildAttentionSnapshot([row({ targetId: 'host-a', task: 'needsYou' })], {}, 10);
  assert.equal(snapshot.sessions[0].targetId, 'host-a');
});

test('completion needs a previous working turn and a current input-ready interface', () => {
  const rows = [
    row({ id: 'done', task: 'unknown' }),
    row({ id: 'waiting', task: 'needsYou', attentionKind: 'approval' }),
    row({ id: 'streaming', task: 'working' }),
    row({ id: 'gone', task: 'ended', running: false }),
  ];
  const { events, tasks } = completedTurns(rows, {
    done: 'working',
    waiting: 'working',
    streaming: 'working',
    gone: 'working',
  }, { done: true, waiting: true, streaming: true, gone: true }, 42);
  assert.deepEqual(events.map(event => event.id), ['done']);
  assert.equal(events[0].completedAtMs, 42);
  assert.equal(tasks.done, 'unknown');
});

test('no completion is reported when the interface is not input-ready or the turn is still running', () => {
  const noInput = completedTurns([row({ task: 'unknown' })], { s1: 'working' }, { s1: false }, 1);
  assert.equal(noInput.events.length, 0);
  const stillWorking = completedTurns([row({ task: 'working' })], { s1: 'working' }, { s1: true }, 1);
  assert.equal(stillWorking.events.length, 0);
  const firstSample = completedTurns([row({ task: 'unknown' })], {}, { s1: true }, 1);
  assert.equal(firstSample.events.length, 0);
});

test('notification defaults are on for waiting and failures, off for completion', () => {
  assert.equal(DEFAULT_NOTIFICATION_PREFERENCES.enabled, true);
  assert.equal(DEFAULT_NOTIFICATION_PREFERENCES.needsYou, true);
  assert.equal(DEFAULT_NOTIFICATION_PREFERENCES.failure, true);
  assert.equal(DEFAULT_NOTIFICATION_PREFERENCES.completed, false);
  assert.deepEqual(notificationPreferences({ completed: true }), { ...DEFAULT_NOTIFICATION_PREFERENCES, completed: true });
  assert.deepEqual(notificationPreferences(undefined), DEFAULT_NOTIFICATION_PREFERENCES);
});

test('Dock badge count excludes normal completed unread turns and drops to zero once cleared', () => {
  const mixed = buildAttentionSnapshot([
    row({ id: 'done-unread', task: 'readyReview', unread: true }),
    row({ id: 'idle-unread', task: 'unknown', unread: true }),
    row({ id: 'read-err', task: 'error', unread: false, running: false }),
    row({ id: 'needs-ans', task: 'needsYou', attentionKind: 'question' }),
  ], {}, 100);
  assert.equal(attentionBadgeCount(mixed.snapshot), 1);

  const cleared = buildAttentionSnapshot([
    row({ id: 'done-unread', task: 'readyReview', unread: true }),
    row({ id: 'read-err', task: 'error', unread: false, running: false }),
  ], mixed.since, 200);
  assert.equal(attentionBadgeCount(cleared.snapshot), 0);
});

test('acpLivePendingCount and acpPendingAttentionKind ignore orphaned pending ids not present in timeline', () => {
  const orphan = { state: 'ready', pending: ['ghost-req-1'], timeline: [] };
  assert.equal(acpLivePendingCount(orphan), 0);
  assert.equal(acpPendingAttentionKind(orphan), null);

  const withQuestion = {
    state: 'waiting_permission',
    pending: ['ghost-req', 'el-1'],
    timeline: [
      { kind: 'elicitation', id: 'e1', decision: 'pending', requestId: 'el-1' },
      { kind: 'elicitation', id: 'e2', decision: 'accepted', requestId: 'ghost-req' },
    ],
  };
  assert.equal(acpLivePendingCount(withQuestion), 1);
  assert.equal(acpPendingAttentionKind(withQuestion), 'question');

  const withApproval = {
    state: 'waiting_permission',
    pending: ['perm-1'],
    timeline: [
      { kind: 'tool', id: 't1', permission: { requestId: 'perm-1', userQuestion: false } },
    ],
  };
  assert.equal(acpLivePendingCount(withApproval), 1);
  assert.equal(acpPendingAttentionKind(withApproval), 'approval');

  const authWait = { state: 'auth_required', pending: [], timeline: [] };
  assert.equal(acpLivePendingCount(authWait), 0);
  assert.equal(acpPendingAttentionKind(authWait), 'question');
});
