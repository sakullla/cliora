import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  adoptPushPreferences,
  clearMutedSessions,
  deviceNotificationsEnabled,
  followMutedSessions,
  MAX_MUTED_SESSIONS,
  mutedSessionIds,
  notificationEnabled,
  notificationKinds,
  pushOwner,
  pushPreferences,
  sessionMuted,
  sessionNamesShown,
  setDeviceNotificationsEnabled,
  setNotificationEnabled,
  setPushOwner,
  setSessionMuted,
} from '../../mobile-app/src/lib/notificationPreferences.ts';
import { purgeHostLocalData } from '../../mobile-app/src/lib/hostLocalCleanup.ts';
import { HostSessions } from '../../mobile-app/src/lib/webEngine/completions.ts';
import { WebCompanionEngine } from '../../mobile-app/src/lib/webEngine/engine.ts';

const memory = () => {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
};
const blocked = {
  getItem() { throw new Error('blocked'); },
  setItem() { throw new Error('blocked'); },
  removeItem() { throw new Error('blocked'); },
};

for (const [name, storage] of [['browser storage', memory()], ['blocked storage', blocked]]) {
  test(`the phone switch overrides every kind and host and gives the choices back (${name})`, () => {
    globalThis.localStorage = storage;
    try {
      setNotificationEnabled('a', 'completed', false);
      setDeviceNotificationsEnabled(false);
      assert.equal(deviceNotificationsEnabled(), false);
      for (const host of ['a', 'b', 'paired-later']) {
        for (const kind of [...notificationKinds, 'unknown-kind']) assert.equal(notificationEnabled(host, kind), false, kind);
      }
      setDeviceNotificationsEnabled(true);
      assert.equal(notificationEnabled('a', 'completed'), false);
      assert.equal(notificationEnabled('a', 'approval'), true);
      assert.equal(notificationEnabled('b', 'completed'), true);
      setNotificationEnabled('a', 'completed', true);

      assert.equal(pushOwner(), null);
      const owner = { hostId: 'a', hostName: 'Studio', endpoint: 'https://push.example/1' };
      setPushOwner(owner);
      assert.deepEqual(pushOwner(), owner);
      setPushOwner({ ...owner, endpoint: null });
      assert.equal(pushOwner().endpoint, null);
      setPushOwner(null);
      assert.equal(pushOwner(), null);
    } finally {
      delete globalThis.localStorage;
    }
  });
}

test('a damaged record of the push host counts as none', () => {
  globalThis.localStorage = memory();
  try {
    for (const damaged of ['on', '{', '{}', '{"hostId":"a","hostName":"A"}', '[]']) {
      localStorage.setItem('cliora.mobile.notifications.pushOwner', damaged);
      assert.equal(pushOwner(), null, damaged);
    }
  } finally {
    delete globalThis.localStorage;
  }
});

test('the web engine delivers nothing while the phone is silenced', () => {
  const engine = new WebCompanionEngine();
  const received = [];
  engine.subscribeLocalNotifications((payload) => received.push(payload.kind));
  try {
    assert.equal(engine.dispatchLocalNotification('t', 'b', 'approval', 's', 'acp', 'host'), true);
    setDeviceNotificationsEnabled(false);
    assert.equal(engine.dispatchLocalNotification('t', 'b', 'approval', 's', 'acp', 'host'), false);
    setDeviceNotificationsEnabled(true);
    assert.equal(engine.dispatchLocalNotification('t', 'b', 'failure', 's', 'acp', 'host'), true);
    assert.deepEqual(received, ['approval', 'failure']);
  } finally {
    engine.dispose();
  }
});

for (const [name, storage] of [['browser storage', memory()], ['blocked storage', blocked]]) {
  test(`a muted session is followed through a restore and belongs to its host (${name})`, () => {
    globalThis.localStorage = storage;
    try {
      setSessionMuted('a', { id: 's1' }, true);
      followMutedSessions('a', [{ id: 's1', nativeId: 'n1' }, { id: 's2', nativeId: 'n2' }], []);
      followMutedSessions('a', [{ id: 's9', nativeId: 'n1' }, { id: 's1', nativeId: 'n3' }], []);
      assert.ok(sessionMuted('a', { id: 's9' }));
      assert.equal(sessionMuted('a', { id: 's1', nativeId: 'n3' }), false);
      assert.equal(sessionMuted('b', { id: 's9', nativeId: 'n1' }), false);
      assert.deepEqual(pushPreferences('a').muted_sessions, ['n1']);

      adoptPushPreferences('a', { ...pushPreferences('a'), completed: false, show_session_name: true });
      assert.equal(notificationEnabled('a', 'completed'), false);
      assert.equal(sessionNamesShown(), true);
      assert.deepEqual(mutedSessionIds('a'), ['n1', 's9']);
      setNotificationEnabled('a', 'approval', false);
      assert.equal(notificationEnabled('a', 'secret_desktop_only'), false, 'one of the approvals, as on the desktop');

      for (let i = 0; i < MAX_MUTED_SESSIONS; i += 1) setSessionMuted('a', { id: `x${i}` }, true);
      assert.equal(pushPreferences('a').muted_sessions.length, MAX_MUTED_SESSIONS);
      assert.equal(sessionMuted('a', { id: 's9' }), false, 'the oldest gave way');
      setSessionMuted('b', { id: 's' }, true);
      purgeHostLocalData('a');
      assert.deepEqual(mutedSessionIds('a'), []);
      assert.deepEqual(mutedSessionIds('b'), ['s']);
      clearMutedSessions('b');
      adoptPushPreferences('a', { ...pushPreferences('a'), approval: true, completed: true, show_session_name: false });
    } finally {
      delete globalThis.localStorage;
    }
  });
}

test('a muted terminal is silent in the web engine and forgotten once the computer no longer lists it', async () => {
  globalThis.localStorage = memory();
  const engine = new WebCompanionEngine();
  const received = [];
  engine.subscribeLocalNotifications(({ kind, sessionId }) => received.push(`${sessionId} ${kind}`));
  const slot = { live: {}, status: { hostName: 'Studio', routeAttempts: [] } };
  engine.slots.set('h', slot);
  let seq = 0;
  const exit = (session_id) => engine.handleLiveRemoteEvent(slot, 'h', ++seq, { event: 'pty_exit', data: { session_id, exit_code: 2 } });
  try {
    setSessionMuted('h', { id: 'pty-1', terminal: true }, true);
    setSessionMuted('h', { id: 'chat' }, true);
    await engine.invoke('mobile_set_notification_context', { context: {
      mutedByHost: {}, mutedSessionsByHost: { h: mutedSessionIds('h') }, focusedHostId: null, focusedSessionId: null,
    } });
    exit('pty-1');
    exit('pty-2');
    engine.dispatchLocalNotification('', '', 'approval', 'pty-1', 'pty', 'h');
    assert.deepEqual(received, ['pty-2 failure', 'pty-1 approval']);

    followMutedSessions('h', [], [{ id: 'pty-1' }]);
    assert.deepEqual(pushPreferences('h').muted_sessions, ['pty-1', 'chat'], 'an ended terminal that is still listed');
    adoptPushPreferences('h', pushPreferences('h'));
    followMutedSessions('h', [], []);
    assert.deepEqual(pushPreferences('h').muted_sessions, ['chat'], 'a conversation can come back');
  } finally {
    engine.slots.clear();
    engine.dispose();
    delete globalThis.localStorage;
  }
});

const listed = (turn_id, outcome = 'end_turn', more = {}) => ({
  id: 's', title: 'Nightly {{cliora-secret:KEY}}\nbuild', native_id: 'native', state: 'ready', seq: 1,
  reply_marker: { message_id: 'm', length: 1, outcome, turn_id }, ...more,
});

test('completions follow the marker: once per turn, and never for a stopped one', () => {
  const sessions = new HostSessions();
  assert.deepEqual(sessions.observe([listed('t1')]), [], 'what had ended before is no news');
  assert.deepEqual(sessions.observe([listed('t2')]), ['s']);
  assert.deepEqual(sessions.observe([listed('t2')]), []);
  sessions.report('s');
  assert.deepEqual(sessions.observe([listed('t3', 'cancelled')]), [], 'the events said end_turn');
  sessions.report('s');
  assert.deepEqual(sessions.observe([listed('t4')]), ['s']);
  assert.deepEqual(sessions.observe([listed('t5', 'failed')]), []);
  sessions.restart();
  assert.deepEqual(sessions.observe([listed('t6')]), []);
  // Reported before the first summary, and a desktop without markers.
  sessions.restart();
  sessions.report('s');
  assert.deepEqual(sessions.observe([listed('t7')]), ['s']);
  sessions.report('s');
  assert.deepEqual(sessions.observe([{ id: 's' }]), ['s']);
  assert.equal(sessions.tellsMarkers, false);
});

test('the web engine asks before it calls a turn completed, mutes by the native id and names only on request', async () => {
  const engine = new WebCompanionEngine();
  const received = [];
  engine.subscribeLocalNotifications(({ kind, sessionName }) => received.push(sessionName ? [kind, sessionName] : kind));
  const slot = { live: {}, status: { hostName: 'Studio', routeAttempts: [] } };
  engine.slots.set('h', slot);
  let summary = [listed('t1')];
  let asked = 0;
  engine.sendEncryptedRpcOnSession = async (_session, request) => {
    assert.equal(request.method, 'workbench_summary');
    asked += 1;
    return { kind: 'workbench_summary', payload: { acp_sessions: summary } };
  };
  let seq = 1;
  const status = (state, lastTurnReason = 'end_turn') => engine.handleLiveRemoteEvent(slot, 'h', 1, {
    event: 'acp_event', data: { session_id: 's', seq: ++seq, payload: { status: { state, lastTurnReason } } },
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const turn = async (next, state = 'running') => {
    status('running');
    if (state !== 'running') status(state);
    summary = [next];
    status('ready');
    await settle();
  };
  const context = (more) => engine.invoke('mobile_set_notification_context', { context: {
    mutedByHost: {}, focusedHostId: null, focusedSessionId: null, ...more,
  } });
  try {
    engine.applyRpcResponseSideEffects('h', { kind: 'workbench_summary', payload: {
      acp_sessions: summary, pty_sessions: [], pty_grids: [], attention: [], secret_notices: [],
    } });
    await turn(listed('t2', 'cancelled'));
    assert.equal(asked, 1);
    await turn(listed('t3', 'cancelled'), 'stopping');
    assert.equal(asked, 1, 'a turn that was stopping needs no question');
    assert.deepEqual(received, []);
    await turn(listed('t4'));
    assert.deepEqual(received.splice(0), ['completed']);

    await context({ mutedSessionsByHost: { h: ['native'] } });
    await turn(listed('t5'));
    engine.dispatchLocalNotification('', '', 'failure', 's', 'acp', 'h');
    engine.dispatchLocalNotification('', '', 'approval', 's', 'acp', 'h');
    assert.deepEqual(received.splice(0), ['approval']);

    await context({ showSessionNames: true });
    await turn(listed('t6'));
    assert.deepEqual(received.splice(0), [['completed', 'Nightly build']]);

    engine.store.updateHostName = engine.store.updateHostPolicy = () => {};
    // An older desktop is not asked: the events are all there is.
    engine.applyRpcResponseSideEffects('h', { kind: 'host_status', payload: { host_name: 'H', permission: 'control' } });
    const before = asked;
    await turn(listed('t7'));
    assert.equal(asked, before);
    assert.equal(received.length, 1);
  } finally {
    engine.slots.clear();
    engine.dispose();
  }
});
