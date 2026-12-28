import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  deviceNotificationsEnabled,
  notificationEnabled,
  notificationKinds,
  pushResumePending,
  setDeviceNotificationsEnabled,
  setNotificationEnabled,
  setPushResumePending,
} from '../../mobile-app/src/lib/notificationPreferences.ts';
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

      assert.equal(pushResumePending(), false);
      setPushResumePending(true);
      assert.equal(pushResumePending(), true);
      setPushResumePending(false);
      assert.equal(pushResumePending(), false);
    } finally {
      delete globalThis.localStorage;
    }
  });
}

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
