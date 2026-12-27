import test from 'node:test';
import assert from 'node:assert/strict';
import { afterPending, inOrder } from '../../src/lib/orderedCommands.ts';

const deferred = () => { let resolve; let reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const turn = () => new Promise(resolve => setImmediate(resolve));

test("orderedCommands preserves FIFO ordering and afterPending sequencing", async () => {
  // the last of several quick changes is the one that stays
  await (async() => {
  // Like a native command on a thread pool: the first call takes longest.
  let theme = 'system';
  const set = (value, delay) => () => new Promise(resolve => setTimeout(() => { theme = value; resolve(value); }, delay));
  const answers = await Promise.all([inOrder('a', set('dark', 30)), inOrder('a', set('light', 10)), inOrder('a', set('system', 0))]);
  assert.deepEqual(answers, ['dark', 'light', 'system']);
  assert.equal(theme, 'system');
  })();

  // the first call starts at once, a failure does not stop the next, and keys are independent
  await (async() => {
  const started = [];
  const first = deferred();
  const failed = inOrder('b', () => { started.push('first'); return first.promise; });
  const second = inOrder('b', async () => { started.push('second'); return 2; });
  const other = inOrder('c', async () => { started.push('other'); return 3; });
  assert.deepEqual(started, ['first', 'other']);
  first.reject(new Error('busy'));
  await assert.rejects(failed, /busy/);
  assert.equal(await second, 2);
  assert.equal(await other, 3);
  await turn();
  await Promise.all([inOrder('b', async () => { started.push('again'); })]);
  assert.deepEqual(started, ['first', 'other', 'second', 'again']);
  })();

  // a read sees earlier changes and does not hold up later ones
  await (async() => {
  const change = deferred(); const slowRead = deferred(); const order = [];
  void inOrder('d', () => change.promise.then(() => { order.push('change'); }));
  const read = afterPending('d', () => { order.push('read'); return slowRead.promise; });
  const later = inOrder('d', async () => { order.push('later'); });
  change.resolve();
  await later;
  assert.deepEqual(order, ['change', 'read', 'later']);
  slowRead.resolve('done');
  assert.equal(await read, 'done');
  })();
});
