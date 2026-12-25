import { BoundedCache } from '../../lib/boundedCache';
import { native } from '../../lib/native';
import type { NativeLoginSnapshot } from '../../types/accounts';

const requests = new Map<string, Promise<NativeLoginSnapshot>>();
/** The last reading of each CLI on this computer: identities and, once asked for, their quota. Never a credential. */
const snapshots = new BoundedCache<string, NativeLoginSnapshot>(24, 600_000);

export const nativeLoginSnapshot = (toolId: string) => snapshots.get(toolId) ?? null;

/** A reading without the quota keeps the one that was read before, for the same CLI. */
export function keepNativeLogins(value: NativeLoginSnapshot, includesQuota: boolean) {
  if (!value?.toolId) return;
  const previous = snapshots.get(value.toolId);
  snapshots.set(value.toolId, !includesQuota && previous?.nativeQuota && !value.nativeQuota ? { ...value, nativeQuota: previous.nativeQuota } : value);
}

/** Reads who is signed in; readers at the same moment share one request. */
export function readNativeLogins(toolId: string) {
  const pending = requests.get(toolId);
  if (pending) return pending;
  const request = native.discoverNativeLogins(toolId)
    .then(value => { keepNativeLogins(value, false); return value; })
    .finally(() => { if (requests.get(toolId) === request) requests.delete(toolId); });
  requests.set(toolId, request);
  return request;
}
