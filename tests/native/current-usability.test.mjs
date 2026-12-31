import assert from 'node:assert/strict';
import test from 'node:test';
import { translationResources } from '../../src/i18n/catalog.ts';
import { boundAccount, currentUsability, toolNeedsAttention, toolProblems } from '../../src/features/tools/currentUsability.ts';

const tool = (change = {}) => ({
  probe: { selectedPath: '/bin/x', installations: [{ path: '/bin/x', status: change.status ?? 'available' }], dependencies: change.dependencies ?? [{ name: 'node', status: 'found' }], nativeWrites: { state: change.writes ?? 'supported', reason: '' } },
  nativeContextError: change.context ?? null, recoveryNeeded: change.recovery ?? [], appliedFileState: change.file ?? 'unchanged',
});
const judge = (change = {}) => currentUsability({ tool: tool(change), rebind: false, account: 'none', quotaReading: false, quotaAuth: false, quotaSpent: false, ...change.rest });
const missing = [{ name: 'git', status: 'missing' }];

test('each single problem is named and none is called usable', () => {
  for (const [problem, change] of Object.entries({
    missing: { status: 'probe_failed' }, dependency: { dependencies: missing }, recovery: { recovery: ['tx'] }, context: { context: 'lost' },
    rebind: { rest: { rebind: true } }, account: { rest: { account: 'expired' } }, auth: { rest: { quotaAuth: true } }, spent: { rest: { quotaSpent: true } },
  })) assert.deepEqual(judge(change), { state: 'problem', problem, more: 0 }, problem);
  for (const account of ['expired', 'error', 'signed_out']) assert.equal(judge({ rest: { account } }).problem, 'account', account);
});

test('the worst problem leads and the others are counted, one cause once', () => {
  assert.deepEqual(judge({ status: 'missing', dependencies: missing, recovery: ['tx'], rest: { quotaSpent: true } }), { state: 'problem', problem: 'missing', more: 3 });
  assert.deepEqual(judge({ dependencies: missing, rest: { quotaSpent: true } }), { state: 'problem', problem: 'spent', more: 1 });
  assert.deepEqual(judge({ context: 'rebind', rest: { rebind: true } }), { state: 'problem', problem: 'rebind', more: 0 });
  assert.deepEqual(judge({ rest: { account: 'expired', quotaAuth: true } }), { state: 'problem', problem: 'account', more: 0 });
});

test('an account that has not answered is not confirmed, unless something else is known to be wrong', () => {
  for (const reason of ['reading', 'failed', 'gone', 'pending', 'unknown']) {
    assert.deepEqual(judge({ rest: { account: reason } }), { state: 'unconfirmed', reason });
    assert.equal(judge({ dependencies: missing, rest: { account: reason } }).problem, 'dependency');
  }
  assert.deepEqual(judge({ rest: { quotaReading: true } }), { state: 'unconfirmed', reason: 'quota' });
});

test('a version that cannot be written is still usable', () => {
  assert.deepEqual(judge({ writes: 'unsupported', rest: { account: 'signed_in' } }), { state: 'usable' });
});

test('only the account of the configuration counts', () => {
  const read = (change = {}) => ({ accounts: [{ id: 'a', state: 'signed_in' }, { id: 'b', state: 'expired' }], loading: false, error: '', ...change });
  assert.equal(boundAccount('a', read()), 'signed_in');
  assert.equal(boundAccount('b', read()), 'expired');
  assert.equal(boundAccount(null, read({ error: 'x' })), 'none');
  assert.equal(boundAccount('a', read({ error: 'x' })), 'failed');
  assert.equal(boundAccount('a', read({ accounts: [], loading: true })), 'reading');
  assert.equal(boundAccount('a', read({ accounts: [] })), 'gone');
});

test('the diagnostics button is marked whenever the line names a problem of the CLI', () => {
  for (const change of [{ status: 'missing' }, { dependencies: missing }, { recovery: ['tx'] }, { context: 'lost' }]) {
    assert.equal(toolProblems(tool(change)).length, 1);
    assert.equal(toolNeedsAttention(tool(change)), true);
  }
  assert.equal(toolNeedsAttention(tool()), false);
  assert.equal(toolNeedsAttention(tool({ file: 'changed' })), true);
});

test('every problem and every reason has words in both languages', () => {
  for (const language of ['zh', 'en']) {
    const words = translationResources[language].translation.tools.current;
    for (const id of ['missing', 'recovery', 'context', 'dependency', 'rebind', 'account', 'auth', 'spent']) assert.ok(words[id], id);
    for (const id of ['reading', 'failed', 'gone', 'pending', 'unknown', 'quota']) assert.ok(words.unconfirmedHint[id], id);
  }
});
