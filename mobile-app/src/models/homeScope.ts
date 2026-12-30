/** Whether home lists the computer in use or all of them, and where the last session was started. */

import type { DraftStorageLike } from './companionModels.ts';

export type HomeScope = 'current' | 'all';

const SCOPE_KEY = 'cliora.mobile.homeScope';
const LAUNCH_HOST_KEY = 'cliora.mobile.lastLaunchHost';

function read(key: string, storage?: DraftStorageLike | null): string | null {
  try {
    return (storage === undefined ? globalThis.localStorage : storage)?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function write(key: string, value: string | null, storage?: DraftStorageLike | null): void {
  try {
    const store = storage === undefined ? globalThis.localStorage : storage;
    if (value === null) store?.removeItem(key);
    else store?.setItem(key, value);
  } catch {
    // The choice lasts until the app is closed.
  }
}

export const loadHomeScope = (storage?: DraftStorageLike | null): HomeScope =>
  (read(SCOPE_KEY, storage) === 'all' ? 'all' : 'current');
export const saveHomeScope = (scope: HomeScope, storage?: DraftStorageLike | null) =>
  write(SCOPE_KEY, scope === 'all' ? 'all' : null, storage);

/** The computer on which this phone last started a session. */
export const loadLaunchHost = (storage?: DraftStorageLike | null) => read(LAUNCH_HOST_KEY, storage);
export const saveLaunchHost = (hostId: string, storage?: DraftStorageLike | null) => write(LAUNCH_HOST_KEY, hostId, storage);
export function forgetLaunchHost(hostId: string, storage?: DraftStorageLike | null): void {
  if (loadLaunchHost(storage) === hostId) write(LAUNCH_HOST_KEY, null, storage);
}
