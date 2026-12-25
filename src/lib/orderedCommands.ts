/**
 * Native commands run on background threads, so two calls can finish in either order. Calls that
 * overwrite the same state share a key here: each starts when the one before has settled, and a
 * failure does not stop the next. The first call starts at once.
 */
const tails = new Map<string, Promise<unknown>>();

export function inOrder<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = tails.get(key);
  const pending = previous ? previous.then(run, run) : run();
  tails.set(key, pending);
  const release = () => { if (tails.get(key) === pending) tails.delete(key); };
  void pending.then(release, release);
  return pending;
}

/** Reads see every change already requested under `key`, but do not hold up later changes. */
export function afterPending<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = tails.get(key);
  return previous ? previous.then(run, run) : run();
}
