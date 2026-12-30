import { BoundedCache } from '../../lib/boundedCache';
import { native } from '../../lib/native';
import type { NativeLoginSnapshot } from '../../types/accounts';
import { type LoginReading, withKnownQuota } from './nativeLoginQuota';

export { withKnownQuota };

const requests = new Map<string, Promise<NativeLoginSnapshot>>();
/** The last reading of each CLI on this computer: identities and, once asked for, their quota. Never a credential. */
const snapshots = new BoundedCache<string, LoginReading>(24, 600_000);

export const nativeLoginSnapshot = (toolId: string) => snapshots.get(toolId) ?? null;

export function keepNativeLogins(value: NativeLoginSnapshot, includesQuota: boolean) {
  if (!value?.toolId) return;
  snapshots.set(value.toolId, includesQuota ? value : withKnownQuota(value, snapshots.get(value.toolId)));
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
