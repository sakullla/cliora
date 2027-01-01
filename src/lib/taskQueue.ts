export type QueueStop = { stopped: boolean };

/**
 * Runs `items` in order with at most `limit` at a time. `stop.stopped` lets the ones under way finish
 * and hands every item that has not started to `skip`. A rejection only ends its own item: `run` is
 * expected to record its failure, and the queue goes on.
 */
export async function runQueue<T>(items: readonly T[], limit: number, stop: QueueStop, run: (item: T) => Promise<void>, skip: (item: T) => void): Promise<void> {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('Invalid concurrency limit');
  let next = 0;
  async function worker() {
    while (next < items.length && !stop.stopped) {
      const item = items[next++];
      try { await run(item); } catch { /* The item keeps its own failure. */ }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  for (const item of items.slice(next)) skip(item);
}
