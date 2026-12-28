import { isNativeTauriRuntime, remoteRpc } from '../../lib/mobileClient';
import { deviceNotificationsEnabled, pushOwner, setPushOwner, type PushOwner } from '../../lib/notificationPreferences';
import {
  browserWebPush,
  subscribeBrowserWebPush,
  unsubscribeBrowserWebPush,
  type BrowserPush,
} from '../../lib/pwaServiceWorker';
import { deriveCapabilities } from '../../models/companionModels';
import type { ConnectionStatus, HostProfileSummary, WebPushStatusPayload } from '../../types/companion';

/*
 * A browser has one push subscription, bound to the key of one host. The phone records which host that is
 * (`PushOwner`), because a host only tells whether it knows any subscription of this phone, not which one.
 */

export type StatusOf = (hostId: string) => ConnectionStatus | null;

/** Connected with full control. A read-only device may neither add nor remove its subscription. */
export function canChangePush(host: HostProfileSummary, status: ConnectionStatus | null): boolean {
  return deriveCapabilities({
    permission: status?.permission ?? host.permission,
    allowPersistentRules: host.allowPersistentRules,
    connectionState: status?.state ?? 'host_offline',
  }).canMutateWebPush;
}

/** The host sends to a subscription made with its present key. */
function sendsTo(push: BrowserPush, status: WebPushStatusPayload): boolean {
  return status.subscribed && (push.key === null || push.key === status.vapid_public_key?.replace(/=+$/, ''));
}

/**
 * The host of a subscription: the recorded one, or for a subscription of an earlier version the connected host whose
 * key it was made with. Null when neither fits; it is never guessed.
 */
async function findOwner(push: BrowserPush, hosts: HostProfileSummary[], statusOf: StatusOf): Promise<PushOwner | null> {
  const recorded = pushOwner();
  if (recorded?.endpoint === push.endpoint) return recorded;
  if (!push.key) return null;
  const connected = hosts.filter(({ hostId }) => statusOf(hostId)?.state === 'connected');
  const matches = await Promise.all(connected.map(({ hostId }) =>
    remoteRpc.webPushStatus(hostId).then((status) => sendsTo(push, status), () => false)));
  const host = connected[matches.indexOf(true)];
  return host ? { hostId: host.hostId, hostName: host.hostName, endpoint: push.endpoint } : null;
}

export type PushState = {
  /** What the host answers, or null while it is not connected. */
  status: WebPushStatusPayload | null;
  /** The host that pushes to this browser now. */
  owner: PushOwner | null;
  /** The browser has a subscription of a host that cannot be named. */
  unknownOwner: boolean;
  /** The subscription of the browser, whoever it belongs to. */
  endpoint: string | null;
};

export async function readPush(
  host: HostProfileSummary,
  hosts: HostProfileSummary[],
  statusOf: StatusOf,
): Promise<PushState> {
  const connected = (hostId: string) => statusOf(hostId)?.state === 'connected';
  const [status, push] = await Promise.all([
    connected(host.hostId) ? remoteRpc.webPushStatus(host.hostId) : null,
    browserWebPush().catch(() => null),
  ]);
  if (!push) return { status, owner: null, unknownOwner: false, endpoint: null };
  let owner = await findOwner(push, hosts, statusOf);
  const known = owner !== null || push.key === status?.vapid_public_key?.replace(/=+$/, '');
  if (owner) {
    // The browser may have changed while the hosts were asked.
    if (pushOwner()?.endpoint !== owner.endpoint && (await browserWebPush().catch(() => null))?.endpoint === push.endpoint) {
      setPushOwner(owner);
    }
    // A host can forget the subscription, for example when the desktop clears its list.
    const answer = owner.hostId === host.hostId
      ? status
      : connected(owner.hostId) ? await remoteRpc.webPushStatus(owner.hostId).catch(() => null) : null;
    if (answer && !sendsTo(push, answer)) owner = null;
  }
  return { status, owner, unknownOwner: !known, endpoint: push.endpoint };
}

/**
 * Subscribes this browser for `host` and ends the subscription of any other host. When it throws, the record and the
 * browser agree again: either nothing changed, or nothing is subscribed.
 */
export async function enablePush(
  host: HostProfileSummary,
  key: string,
  label: string | null,
  previousEndpoint: string | null,
  statusOf: StatusOf,
  hosts: HostProfileSummary[],
): Promise<void> {
  const before = pushOwner();
  const { hostId, hostName } = host;
  let endpoint: string | null = null;
  try {
    const subscription = await subscribeBrowserWebPush(key);
    endpoint = subscription.endpoint;
    // Recorded before the host answers: silencing the phone or removing the host meanwhile finds its owner.
    setPushOwner({ hostId, hostName, endpoint });
    if (!deviceNotificationsEnabled()) {
      await unsubscribeBrowserWebPush();
      setPushOwner({ hostId, hostName, endpoint: null });
      return;
    }
    await remoteRpc.webPushSubscribe({ ...subscription, label }, hostId);
  } catch (err) {
    let left = await browserWebPush().catch(() => null);
    if (left && left.endpoint === endpoint) {
      left = await unsubscribeBrowserWebPush().then(() => null, () => left);
    }
    const recorded = pushOwner();
    if (recorded?.endpoint && recorded.endpoint !== left?.endpoint) {
      // A host that was waiting to come back goes on waiting.
      setPushOwner(before?.endpoint === null ? before : null);
    }
    throw err;
  } finally {
    const previous = before?.endpoint && before.endpoint === previousEndpoint && before.hostId !== hostId
      ? hosts.find((item) => item.hostId === before.hostId)
      : undefined;
    if (previous && pushOwner()?.endpoint !== previousEndpoint && canChangePush(previous, statusOf(previous.hostId))) {
      void remoteRpc.webPushUnsubscribe(previousEndpoint, previous.hostId).catch(() => {});
    }
  }
}

/** Turns push off for the host in use. The browser decides; the host drops a dead subscription by itself later. */
export async function disablePush(hostId: string): Promise<void> {
  const ended = await unsubscribeBrowserWebPush();
  setPushOwner(null);
  await remoteRpc.webPushUnsubscribe(ended?.endpoint ?? null, hostId).catch(() => {});
}

/** The phone is silenced: ends push and remembers its host. Throws while push would still arrive. */
export async function silencePush(hosts: HostProfileSummary[], statusOf: StatusOf): Promise<void> {
  const ended = await unsubscribeBrowserWebPush();
  const recorded = pushOwner();
  const known = ended && recorded?.endpoint === ended.endpoint;
  if (known) setPushOwner({ ...recorded, endpoint: null });
  else if (recorded?.endpoint) setPushOwner(null);
  // Nothing arrives any more, so the switch does not wait for the hosts. One that is offline drops its copy when
  // its next push is refused.
  void (async () => {
    if (ended && !known) {
      const owner = await findOwner(ended, hosts, statusOf);
      if (owner && !pushOwner()) setPushOwner({ ...owner, endpoint: null });
    }
    if (deviceNotificationsEnabled()) return;
    for (const host of hosts) {
      if (canChangePush(host, statusOf(host.hostId))) void remoteRpc.webPushUnsubscribe(null, host.hostId).catch(() => {});
    }
  })();
}

/**
 * Ends push before its host is disconnected or removed. The browser stops it, so the host may be offline.
 * `unknown`: there is a subscription of an earlier version and no way to tell whose it is.
 */
export async function stopHostPush(
  host: HostProfileSummary,
  status: ConnectionStatus | null,
  onlyHost: boolean,
): Promise<'none' | 'stopped' | 'failed' | 'unknown'> {
  if (isNativeTauriRuntime()) return 'none';
  try {
    const push = await browserWebPush();
    if (!push) return 'none';
    const connected = status?.state === 'connected';
    const owner = await findOwner(push, [host], () => status);
    // With no other host paired, there is nobody else whose push could be ended by mistake.
    if (owner ? owner.hostId !== host.hostId : !onlyHost) return owner || (connected && push.key) ? 'none' : 'unknown';
    await unsubscribeBrowserWebPush();
    setPushOwner(null);
    if (canChangePush(host, status)) {
      // The connection ends next, so the host gets a moment to hear of it.
      await Promise.race([
        remoteRpc.webPushUnsubscribe(push.endpoint, host.hostId).catch(() => {}),
        new Promise((resolve) => { setTimeout(resolve, 3000); }),
      ]);
    }
    return 'stopped';
  } catch {
    return 'failed';
  }
}
