import { useSyncExternalStore } from 'react';

/**
 * The host just picked, until the pages have moved to it. Moving every page is one long render, so the
 * switcher names the new host first and the pages follow in the next frame.
 */
let pending: string | null = null;
let turn = 0;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
function show(host: string | null) {
  if (pending === host) return;
  pending = host;
  for (const listener of listeners) listener();
}

export const usePendingHost = () => useSyncExternalStore(subscribe, () => pending);

/** Runs once the current state is on screen. A hidden window paints nothing, so a timer stands in for the frame. */
function afterPaint(run: () => void) {
  let done = false;
  const once = () => { if (!done) { done = true; run(); } };
  requestAnimationFrame(() => setTimeout(once, 0));
  setTimeout(once, 100);
}

/** Names `host` at once and moves the pages after that is painted. Of several quick picks only the last one moves them. */
export function nameHostThenSwitch(host: string, move: () => Promise<unknown>) {
  const own = ++turn;
  show(host);
  // The pages render after `move` settles; dropping the name earlier would show the previous host for a frame.
  const settle = () => afterPaint(() => { if (own === turn) show(null); });
  afterPaint(() => { if (own === turn) void move().then(settle, settle); });
}
