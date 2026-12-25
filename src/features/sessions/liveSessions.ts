import { useSyncExternalStore } from 'react';

/** A running session as the workbench names it, for pages that only point at it. */
export type LiveSession = {
  id: string;
  title: string;
  toolId: string;
  directory: string;
  /** The project or folder it runs in. */
  place: string;
  state: 'waiting' | 'working' | 'failed' | 'idle';
  /** The workbench's own word for that state. */
  label: string;
  startedAt: number;
};

const EMPTY: LiveSession[] = [];
let current: LiveSession[] = EMPTY;
let key = '[]';
const listeners = new Set<() => void>();

/** The workbench stays mounted behind other pages and is the only writer. An unchanged list renders nothing. */
export function publishLiveSessions(next: LiveSession[]) {
  const nextKey = JSON.stringify(next);
  if (nextKey === key) return;
  key = nextKey;
  current = next;
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export function useLiveSessions(): LiveSession[] {
  return useSyncExternalStore(subscribe, () => current, () => EMPTY);
}
