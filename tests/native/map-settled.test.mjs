import test from 'node:test';
import assert from 'node:assert/strict';
import { mapSettled } from '../../src/lib/mapSettled.ts';

test('bounded IPC requests fill free slots, preserve input order and isolate failures', async () => {
  const first = Promise.withResolvers();
  const last = Promise.withResolvers();
  const seen = [];
  let active = 0;
  let peak = 0;
  const items = ['slow', 'failed', 'next', 'last'];
  const results = mapSettled(items, 2, async (item) => {
    seen.push(item);
    peak = Math.max(peak, ++active);
    try {
      if (item === 'slow') await first.promise;
      if (item === 'failed') throw new Error('rejected');
      if (item === 'last') last.resolve();
      return item;
    } finally {
      active--;
    }
  });
  assert.deepEqual(seen, ['slow', 'failed']);
  await last.promise;
  assert.deepEqual(seen, items);
  first.resolve();
  const settled = await results;
  assert.equal(peak, 2);
  assert.deepEqual(settled.map((result) => result.status === 'fulfilled' ? result.value : result.reason.message),
    ['slow', 'rejected', 'next', 'last']);
  assert.deepEqual(await mapSettled([], 1, async () => assert.fail()), []);
  await assert.rejects(mapSettled(items, 0, async () => assert.fail()), RangeError);
});
