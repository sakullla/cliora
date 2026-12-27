import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildPinnedAttentionList,
  buildRemoteHostLookup,
  matchesAttentionTarget,
  resolveSessionRemoteHost,
  groupAttention,
  preferRecentSnapshot,
  uniqueSecretNotices,
} from '../../mobile-app/src/models/companionModels.ts';
import { WebHostSyncState } from '../../mobile-app/src/lib/webEngine/sync.ts';
import { checkSubmission, composerDraft, sendRejected } from '../../mobile-app/src/models/composerDraft.ts';
import {
  notificationEnabled,
  recordActivity,
  setNotificationEnabled,
} from '../../mobile-app/src/lib/notificationPreferences.ts';

test("mobile redesign companion models, sync, and composer draft helpers", () => {
  // attachment and send state belongs to one host and session, including an ACK after switching
  (() => {
  const a = composerDraft('studio', 'main');
  a.setDraftText('one');
  a.setDraftImages([{ id: 'i', dataBase64: 'abc' }]);
  a.setDraftFiles([{ id: 'f', path: 'src/index.ts' }]);
  const snapshot = { seq: 5, timeline: [] };
  const sent = a.begin(snapshot);
  assert.ok(sent);
  for (const other of [composerDraft('studio', 'secondary'), composerDraft('remote', 'main')]) {
    assert.deepEqual(other.read().images, []);
    assert.deepEqual(other.read().files, []);
    assert.equal(other.read().text, '');
    assert.equal(other.read().submission, undefined);
  }
  const back = composerDraft('studio', 'main');
  assert.equal(back.read().images[0].dataBase64, 'abc');
  assert.equal(back.read().files[0].path, 'src/index.ts');
  assert.equal(back.begin(snapshot), undefined);
  back.setDraftText('newer draft');
  back.setDraftFiles(items => [...items, { id: 'new' }]);
  a.finish(sent, 'consume');
  assert.equal(back.read().text, 'newer draft');
  assert.deepEqual(back.read().images, []);
  assert.deepEqual(back.read().files, [{ id: 'new' }]);
  back.clear();
  })();

  // ambiguous sends survive remount and only new matches warn of potential replay
  (() => {
  const draft = composerDraft('studio', 'retry');
  draft.setDraftText('repeat');
  const old = { kind: 'message', id: 'old', role: 'user', text: 'repeat' };
  const snapshot = { seq: 7, timeline: [old], queue: { items: [{ id: 'old', text: old.text }] } };
  const intent = draft.begin(snapshot);
  draft.finish(intent, 'unknown');
  assert.equal(composerDraft('studio', 'retry').begin(snapshot), undefined);
  assert.equal(checkSubmission(intent, { ...snapshot, seq: 6 }), 'stale');
  assert.equal(checkSubmission(intent, snapshot), 'absent');
  assert.equal(checkSubmission(intent, { ...snapshot, timeline: [{ ...old, id: 'x', subagent: 'child' }] }), 'absent');
  assert.equal(checkSubmission(intent, { ...snapshot, timeline: [{ ...old, id: 'x' }] }), 'message');
  assert.equal(checkSubmission(intent, { ...snapshot, queue: { items: [{ ...old, id: 'y' }] } }), 'queued');
  assert.equal(sendRejected('invalid_request'), true);
  for (const code of ['rpc_timeout', 'host_offline', 'reconnecting', 'internal_error', 'unknown']) {
    assert.equal(sendRejected(code), false);
  }
  draft.clear();
  })();

  // task center combines questions and permissions only in one execution target and session
  (() => {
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
  })();

  // readonly notices survive reconnect once per session without displacing actionable tasks
  (() => {
  const notice = { aliases: ['A', 'B'], source: 'desktop', expires_at: 400, session_id: 's' };
  const notices = uniqueSecretNotices([notice, { ...notice, aliases: ['B', 'A'] }, { ...notice, session_id: 'y' }]);
  assert.equal(notices.length, 2);
  const pinned = buildPinnedAttentionList([
    { item_id: 'p', session_id: 's', kind: 'answer', pending_count: 1, updated_at: 100 },
  ], notices);
  assert.deepEqual(groupAttention(pinned).map((row) => row.kind),
    ['answer', 'secret_desktop_only', 'secret_desktop_only']);
  })();

  // stale lifecycle updates cannot close or resurrect a newer session or duplicate turn completion
  (() => {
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
  })();

  // notification opt-out isolates hosts and kinds even without browser storage
  (() => {
  setNotificationEnabled('a', 'completed', false);
  assert.equal(notificationEnabled('a', 'completed'), false);
  assert.equal(notificationEnabled('a', 'approval'), true);
  assert.equal(notificationEnabled('b', 'completed'), true);
  setNotificationEnabled('a', 'completed', true);
  assert.equal(notificationEnabled('a', 'completed'), true);
  })();

  // activity replaces duplicate events only within the source host and session and never keeps payload text
  (() => {
  const event = { id: 'one', hostId: 'A', kind: 'completed', timestamp: 5,
    sessionId: 's1', sessionKind: 'acp', title: 'synthetic title', body: 'synthetic body' };
  let history = recordActivity([], event, 'A');
  history[0].read = true;
  assert.equal(recordActivity(history, event, 'A'), history);
  history = recordActivity(history, { ...event, hostId: 'B' }, 'B');
  history = recordActivity(history, { ...event, sessionId: 's2' }, 'A');
  assert.equal(history.length, 3);
  assert.equal(history[2].read, true);
  const updated = recordActivity(history, { ...event, timestamp: 6 }, 'A');
  assert.equal(updated.length, 3);
  assert.equal(updated[0].read, false);
  assert.doesNotMatch(JSON.stringify(updated), /synthetic/);
  })();

  // ambiguous session IDs cannot redirect a local task to an SSH project or another remote target
  (() => {
  const local = { session_id: 's', target_id: null, host_label: 'local' };
  const ssh = { ...local, target_id: 'gpu', host_label: 'GPU' };
  const lookup = buildRemoteHostLookup({
    attention: [local, ssh], remoteTargets: [{ id: 'gpu', projects: [{ id: 'p' }] }],
  });
  const session = { id: 's', projectId: 'local-project' };
  assert.equal(resolveSessionRemoteHost(session, lookup).isRemote, false);
  assert.equal(matchesAttentionTarget(local, session, lookup), true);
  assert.equal(matchesAttentionTarget(ssh, session, lookup), false);
  const remote = { id: 's', projectId: 'remote:p', transport: { kind: 'sshStdio', target: 'remote' } };
  assert.equal(matchesAttentionTarget(local, remote, lookup), false);
  assert.equal(matchesAttentionTarget(ssh, remote, lookup), true);
  assert.equal(matchesAttentionTarget(ssh, { ...remote, targetId: 'other' }, lookup), false);
  const conflict = buildRemoteHostLookup({
    remoteTargets: [{ id: 'gpu', projects: [{ id: 'p' }] }, { id: 'other', projects: [{ id: 'p' }] }],
  });
  assert.equal(matchesAttentionTarget(ssh, remote, conflict), false);
  })();
});
