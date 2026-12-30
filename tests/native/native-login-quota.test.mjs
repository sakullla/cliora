import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withKnownQuota } from '../../src/features/tools/nativeLoginQuota.ts';

const login = (subject, extra = {}) => ({ provider: 'demo', authKind: 'oauth', state: 'signed_in', identity: subject ? { subject, email: `${subject}@example.com`, plan: null, source: 'fixture' } : null, detail: null, managedAccountId: null, ...extra });
const quota = [{ label: 'Daily', remaining: 0.5, resetAt: null }];
const read = (logins, extra = {}) => ({ toolId: 'demo', nativeQuotaAvailable: true, checkedAt: 1, logins, ...extra });
const kept = (before, now) => withKnownQuota(read(now, { checkedAt: 2 }), read(before, { nativeQuota: quota })).nativeQuota;

test("nativeLoginQuota status classification and read-only display", () => {
  // the quota read before stays while the same accounts are signed in
  (() => {
  assert.deepEqual(kept([login('one')], [login('one')]), quota);
  assert.deepEqual(kept([login('one'), login('two')], [login('two'), login('one')]), quota, 'order says nothing');
  assert.deepEqual(kept([login('one')], [login('one', { managedAccountId: 'm1', detail: 'moved' })]), quota, 'taking the login over does not change whose it is');
  assert.deepEqual(kept([login(null, { managedAccountId: 'm1' })], [login(null, { managedAccountId: 'm1' })]), quota);
  })();

  // another account, a sign-out or an unnamed login never shows the quota read before
  (() => {
  for (const now of [[login('two')], [], [login('one'), login('two')], [login('one', { state: 'signed_out' })], [login('one', { provider: 'other' })], [login('one', { authKind: 'api_key' })], [login(null)]]) assert.equal(kept([login('one')], now), undefined, JSON.stringify(now));
  assert.equal(kept([login(null)], [login(null)]), undefined, 'two unnamed logins may be two accounts');
  assert.equal(withKnownQuota(read([login('one')], { toolId: 'other' }), read([login('one')], { nativeQuota: quota })).nativeQuota, undefined);
  })();

  // a reading that brings its own quota keeps that
  (() => {
  const own = [{ label: 'Daily', remaining: 0.1, resetAt: null }];
  assert.deepEqual(withKnownQuota(read([login('one')], { nativeQuota: own }), read([login('one')], { nativeQuota: quota })).nativeQuota, own);
  })();
});

test('rechecking a login does not make an earlier quota look newer', () => {
  const user = [login('same')];
  const first = read(user, { nativeQuota: quota });
  const seen = withKnownQuota(read(user, { checkedAt: 12 }), first);
  const later = withKnownQuota(read(user, { checkedAt: 45 }), seen);
  assert.equal(later.checkedAt, 45);
  assert.equal(later.quotaCheckedAt, 1);
  assert.equal(withKnownQuota(read(user, { checkedAt: 50, nativeQuota: quota }), later).quotaCheckedAt, undefined);
  assert.equal(withKnownQuota(read([login('other')]), later).quotaCheckedAt, undefined);
});
