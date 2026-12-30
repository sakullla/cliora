import { useSyncExternalStore } from 'react';
import type { RemoteTarget } from '../types/remote';

/**
 * Pinned and recently used hosts. Only host ids are kept, in this device's local storage: they are a
 * personal ordering, so they stay out of the database, exports and WebDAV sync.
 */
export type HostOrder = { pinned: readonly string[]; recent: readonly string[] };

const PINS_KEY = 'cliora:host-pins';
const RECENTS_KEY = 'cliora:host-recents';
/** More than are shown, because a pinned host is not repeated under the recent ones. */
const RECENTS_KEPT = 12;
export const RECENTS_SHOWN = 5;

function read(key: string): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(value) ? [...new Set(value.filter((item): item is string => typeof item === 'string' && !!item))] : [];
  } catch { return []; }
}

let order: HostOrder | null = null;
const listeners = new Set<() => void>();

export function getHostOrder(): HostOrder {
  order ??= { pinned: read(PINS_KEY), recent: read(RECENTS_KEY).slice(0, RECENTS_KEPT) };
  return order;
}

function commit(next: HostOrder) {
  const previous = getHostOrder();
  const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, index) => id === b[index]);
  if (same(previous.pinned, next.pinned) && same(previous.recent, next.recent)) return;
  order = next;
  try {
    localStorage.setItem(PINS_KEY, JSON.stringify(next.pinned));
    localStorage.setItem(RECENTS_KEY, JSON.stringify(next.recent));
  } catch { /* The order is an optional preference. */ }
  for (const listener of listeners) listener();
}

export function togglePinnedHost(id: string) {
  const { pinned, recent } = getHostOrder();
  commit({ pinned: pinned.includes(id) ? pinned.filter((item) => item !== id) : [...pinned, id], recent });
}

export function noteRecentHost(id: string) {
  if (!id || id === 'local') return;
  const { pinned, recent } = getHostOrder();
  commit({ pinned, recent: [id, ...recent.filter((item) => item !== id)].slice(0, RECENTS_KEPT) });
}

/** Drops ids of deleted hosts. Pass every saved host, disabled ones included, from a read that succeeded. */
export function keepHosts(ids: Iterable<string>) {
  const known = new Set(ids);
  const { pinned, recent } = getHostOrder();
  commit({ pinned: pinned.filter((id) => known.has(id)), recent: recent.filter((id) => known.has(id)) });
}

export function useHostOrder(): HostOrder {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, getHostOrder);
}

/** `user@host`, with the port when it is not 22. An IPv6 address gets brackets before a port. */
export function hostAddress(target: Pick<RemoteTarget, 'user' | 'host' | 'port'>): string {
  if (!target.port || target.port === 22) return `${target.user}@${target.host}`;
  return `${target.user}@${target.host.includes(':') && !target.host.startsWith('[') ? `[${target.host}]` : target.host}:${target.port}`;
}

/** Match all words across the name, address, user and default directory. */
export function hostQuery(query: string): (target: Pick<RemoteTarget, 'name' | 'user' | 'host' | 'port' | 'defaultPath'>) => boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return () => true;
  return (target) => {
    const text = `${target.name}\n${hostAddress(target)}\n${target.user}@${target.host}\n${target.defaultPath ?? ''}`.toLowerCase();
    return words.every((word) => text.includes(word));
  };
}
