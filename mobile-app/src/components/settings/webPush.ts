import { isNativeTauriRuntime, remoteRpc } from '../../lib/mobileClient';
import { deviceNotificationsEnabled, pushOwner, setPushOwner, type PushOwner } from '../../lib/notificationPreferences';
import {
  browserPushRegistration,
  browserWebPush,
  clearPushResyncPending,
  evaluateWebPushContextSupport,
  readPushResyncPending,
  subscribeBrowserWebPush,
  unsubscribeBrowserWebPush,
  type BrowserPush,
} from '../../lib/pwaServiceWorker';
import { deriveCapabilities } from '../../models/companionModels';
import type { ConnectionStatus, HostProfileSummary, WebPushStatusPayload } from '../../types/companion';

/*
 * A browser has one push subscription, bound to the key of one host. The phone records which host that is
 * (`PushOwner`), because a host only tells whether it knows any subscription of this phone, not which one. For the same
 * reason an endpoint counts as registered only after that host has answered its registration.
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

const sameKey = (push: BrowserPush, status: WebPushStatusPayload) =>
  push.key === status.vapid_public_key?.replace(/=+$/, '');

/** How long leaving a host may wait for hosts: asking whose push it is and telling the host that it ended, together. */
const HOST_WAIT_MS = 3000;

/** `work`, or `otherwise` once `deadline` has passed or `signal` is aborted. */
async function within<T>(work: Promise<T>, otherwise: T, deadline: number, signal?: AbortSignal): Promise<T> {
  let stop = () => {};
  const stopped = new Promise<T>((resolve) => {
    stop = () => resolve(otherwise);
  });
  const timer = setTimeout(stop, Math.max(0, deadline - Date.now()));
  signal?.addEventListener('abort', stop);
  if (signal?.aborted) stop();
  try {
    return await Promise.race([work, stopped]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

/**
 * The host of a subscription: the recorded one, or the connected host whose key it was made with, for a subscription
 * of an earlier version or one that the browser renewed. It is never guessed: `none` when every host answered and it
 * fits none of them, `unknown` when that cannot be told.
 */
async function findOwner(
  push: BrowserPush,
  hosts: HostProfileSummary[],
  statusOf: StatusOf,
  recorded = pushOwner(),
): Promise<PushOwner | 'none' | 'unknown'> {
  if (recorded?.endpoint === push.endpoint) return recorded;
  if (!push.key) return 'unknown';
  const answers = await Promise.all(hosts.map(({ hostId }) => (statusOf(hostId)?.state === 'connected'
    ? remoteRpc.webPushStatus(hostId).catch(() => null)
    : null)));
  // A renewed subscription belongs to its host even if that has dropped the old one by now.
  const host = hosts.find(({ hostId }, index) => {
    const status = answers[index];
    return status && sameKey(push, status) && (status.subscribed || (recorded?.endpoint && recorded.hostId === hostId));
  });
  if (host) return { hostId: host.hostId, hostName: host.hostName, endpoint: push.endpoint, confirmed: false };
  return answers.includes(null) ? 'unknown' : 'none';
}

/** Marks the endpoint as registered, unless the browser's push was changed or ended meanwhile. */
function confirmOwner({ hostId, endpoint }: PushOwner): boolean {
  const recorded = pushOwner();
  if (!recorded || recorded.hostId !== hostId || recorded.endpoint !== endpoint) return false;
  setPushOwner({ ...recorded, confirmed: true });
  clearPushResyncFailure();
  void clearPushResyncPending();
  return true;
}

export type PushState = {
  /** What the host answers, or null while it is not connected. */
  status: WebPushStatusPayload | null;
  /** The host that pushes to this browser now. */
  owner: PushOwner | null;
  /** The browser is subscribed for this host, which has not confirmed the endpoint: pushes may not arrive. */
  unconfirmed: { owner: PushOwner; why: 'offline' | 'readonly' | 'failed'; error?: unknown } | null;
  /** The browser has a subscription of a host that cannot be named. */
  unknownOwner: boolean;
  /** The subscription of the browser, whoever it belongs to. */
  endpoint: string | null;
};

/** The registrations already sent again, by host and endpoint. Each is sent once until the reader asks for another. */
export type SentAgain = Map<string, Promise<WebPushStatusPayload>>;

export async function readPush(
  host: HostProfileSummary,
  hosts: HostProfileSummary[],
  statusOf: StatusOf,
  label: string | null,
  sentAgain: SentAgain,
): Promise<PushState> {
  const connected = (hostId: string) => statusOf(hostId)?.state === 'connected';
  const [status, push] = await Promise.all([
    connected(host.hostId) ? remoteRpc.webPushStatus(host.hostId) : null,
    browserWebPush().catch(() => null),
  ]);
  const state: PushState = {
    status, owner: null, unconfirmed: null, unknownOwner: false, endpoint: push?.endpoint ?? null,
  };
  if (!push) return state;
  const owner = await findOwner(push, hosts, statusOf);
  if (typeof owner === 'string') {
    return { ...state, unknownOwner: !status || !sameKey(push, status) };
  }
  // The browser may have changed while the hosts were asked.
  if (pushOwner()?.endpoint !== owner.endpoint && (await browserWebPush().catch(() => null))?.endpoint === push.endpoint) {
    setPushOwner(owner);
  }
  const answer = owner.hostId === host.hostId
    ? status
    : connected(owner.hostId) ? await remoteRpc.webPushStatus(owner.hostId).catch(() => null) : null;
  // Pushes signed with another key are refused.
  if (answer && push.key && !sameKey(push, answer)) return state;
  // A host can forget the subscription, for example when the desktop clears its list.
  if (owner.confirmed) {
    if (answer && !answer.subscribed) return state;
    if (answer?.subscribed && lastResyncFailure?.hostId === owner.hostId) {
      clearPushResyncFailure();
      void clearPushResyncPending();
    }
    return { ...state, owner };
  }

  if (!connected(owner.hostId)) return { ...state, unconfirmed: { owner, why: 'offline' } };
  const ownerHost = hosts.find(({ hostId }) => hostId === owner.hostId);
  if (!ownerHost || !canChangePush(ownerHost, statusOf(owner.hostId))) {
    return { ...state, unconfirmed: { owner, why: 'readonly' } };
  }
  const id = JSON.stringify([owner.hostId, push.endpoint]);
  let sent = sentAgain.get(id);
  if (!sent) {
    sent = browserPushRegistration().then((registration) => {
      if (registration?.endpoint !== push.endpoint) throw new Error('push_subscription_changed');
      return remoteRpc.webPushSubscribe({ ...registration, label }, owner.hostId);
    });
    sentAgain.set(id, sent);
  }
  try {
    const registered = await sent;
    if (!confirmOwner(owner)) return state;
    return { ...state, owner: { ...owner, confirmed: true }, status: owner.hostId === host.hostId ? registered : status };
  } catch (error) {
    return { ...state, unconfirmed: { owner, why: 'failed', error } };
  }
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
    setPushOwner({ hostId, hostName, endpoint, confirmed: false });
    if (!deviceNotificationsEnabled()) {
      await unsubscribeBrowserWebPush();
      setPushOwner({ hostId, hostName, endpoint: null });
      return;
    }
    await remoteRpc.webPushSubscribe({ ...subscription, label }, hostId);
    confirmOwner({ hostId, hostName, endpoint });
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
  clearPushResyncFailure();
  void clearPushResyncPending();
  await remoteRpc.webPushUnsubscribe(ended?.endpoint ?? null, hostId).catch(() => {});
}

/**
 * The phone is silenced: ends push and remembers its host. Throws while push would still arrive. `onLost` is called
 * when the host cannot be named, because its push then does not come back by itself.
 */
export async function silencePush(hosts: HostProfileSummary[], statusOf: StatusOf, onLost: () => void): Promise<void> {
  const ended = await unsubscribeBrowserWebPush();
  const recorded = pushOwner();
  const known = ended && recorded?.endpoint === ended.endpoint;
  if (known) setPushOwner({ hostId: recorded.hostId, hostName: recorded.hostName, endpoint: null });
  else if (recorded?.endpoint) setPushOwner(null);
  clearPushResyncFailure();
  void clearPushResyncPending();
  // Nothing arrives any more, so the switch does not wait for the hosts. One that is offline drops its copy when
  // its next push is refused.
  void (async () => {
    if (ended && !known) {
      const owner = await within(findOwner(ended, hosts, statusOf, recorded), 'unknown', Date.now() + HOST_WAIT_MS);
      if (typeof owner === 'string') onLost();
      else if (!pushOwner()) setPushOwner({ hostId: owner.hostId, hostName: owner.hostName, endpoint: null });
    }
    if (deviceNotificationsEnabled()) return;
    for (const host of hosts) {
      if (canChangePush(host, statusOf(host.hostId))) void remoteRpc.webPushUnsubscribe(null, host.hostId).catch(() => {});
    }
  })();
}

/** Ends push before its host is disconnected or removed. The browser stops it, so the host may be offline.
 * `unknown`: there is a subscription that is not recorded and no way to tell whose it is.
 * Aborting ends the wait. Push is then left alone, or `stopped` says that it had ended already.
 */
export async function stopHostPush(
  host: HostProfileSummary,
  status: ConnectionStatus | null,
  onlyHost: boolean,
  signal: AbortSignal,
): Promise<'none' | 'stopped' | 'failed' | 'unknown'> {
  if (isNativeTauriRuntime()) return 'none';
  const deadline = Date.now() + HOST_WAIT_MS;
  try {
    const push = await browserWebPush();
    if (!push) return 'none';
    const owner = await within(findOwner(push, [host], () => status), 'unknown', deadline, signal);
    if (signal.aborted) return 'none';
    if (typeof owner === 'object' ? owner.hostId !== host.hostId : !onlyHost) {
      return typeof owner === 'object' ? 'none' : owner;
    }
    // With no other host paired, there is nobody else whose push could be ended by mistake.
    await unsubscribeBrowserWebPush();
    setPushOwner(null);
    clearPushResyncFailure();
    void clearPushResyncPending();
    if (canChangePush(host, status)) {
      // The connection ends next, so the host gets a moment to hear of it.
      const told = remoteRpc.webPushUnsubscribe(push.endpoint, host.hostId).then(() => {}, () => {});
      await within(told, undefined, deadline, signal);
    }
    return 'stopped';
  } catch {
    return 'failed';
  }
}

// ---------------------------------------------------------------------------
// Background subscription rotation self-healing (R8)
// ---------------------------------------------------------------------------

export type PushResyncFailure = {
  hostId: string;
  hostName: string;
  error: unknown;
};

type ResyncListener = () => void;
const resyncListeners = new Set<ResyncListener>();
let lastResyncFailure: PushResyncFailure | null = null;
let inFlightResync: Promise<SyncWebPushResult> | null = null;

function setPushResyncFailure(next: PushResyncFailure | null): void {
  lastResyncFailure = next;
  for (const listener of resyncListeners) listener();
}

export function clearPushResyncFailure(): void {
  if (lastResyncFailure !== null) setPushResyncFailure(null);
}

export function getPushResyncFailure(): PushResyncFailure | null {
  return lastResyncFailure;
}

export function subscribePushResyncFailure(listener: ResyncListener): () => void {
  resyncListeners.add(listener);
  return () => {
    resyncListeners.delete(listener);
  };
}

export type SyncWebPushResult =
  | { status: 'idle' | 'skipped' | 'deferred_offline' | 'deferred_readonly' | 'unsupported' }
  | { status: 'synced'; hostId: string; endpoint: string }
  | { status: 'failed'; hostId: string; error: unknown };

/**
 * Reconciles a browser-rotated Web Push subscription (after SW `pushsubscriptionchange`) back
 * to the owning desktop automatically without requiring the user to open Notification Settings.
 */
export async function syncWebPushIfNeeded(
  hosts: HostProfileSummary[],
  statusOf: StatusOf,
  label: string | null,
  options?: { force?: boolean },
): Promise<SyncWebPushResult> {
  if (isNativeTauriRuntime()) return { status: 'unsupported' };
  if (inFlightResync) return inFlightResync;

  const work = (async (): Promise<SyncWebPushResult> => {
    const pending = await readPushResyncPending();
    if (!pending && !options?.force) return { status: 'idle' };

    const recorded = pushOwner();
    if (!recorded || !deviceNotificationsEnabled()) {
      clearPushResyncFailure();
      await clearPushResyncPending();
      return { status: 'skipped' };
    }

    const ownerHost = hosts.find((item) => item.hostId === recorded.hostId);
    if (!ownerHost) {
      clearPushResyncFailure();
      await clearPushResyncPending();
      return { status: 'skipped' };
    }

    const support = evaluateWebPushContextSupport();
    if (!support.supported) return { status: 'unsupported' };

    const hostConn = statusOf(ownerHost.hostId);
    if (hostConn?.state !== 'connected') {
      return { status: 'deferred_offline' };
    }
    if (!canChangePush(ownerHost, hostConn)) {
      if (recorded.endpoint) {
        setPushOwner({ ...recorded, confirmed: false });
      }
      return { status: 'deferred_readonly' };
    }

    try {
      const status = await remoteRpc.webPushStatus(ownerHost.hostId);
      if (!status.enabled || !status.supported || !status.vapid_public_key) {
        const err = new Error('web_push_host_disabled');
        setPushResyncFailure({ hostId: ownerHost.hostId, hostName: ownerHost.hostName, error: err });
        return { status: 'failed', hostId: ownerHost.hostId, error: err };
      }

      let currentPush = await browserWebPush().catch(() => null);
      let registration = await browserPushRegistration().catch(() => null);
      const needsResubscribe =
        !registration ||
        (currentPush?.key && !sameKey(currentPush, status));

      if (needsResubscribe) {
        if (typeof Notification === 'undefined' || Notification.permission !== 'granted') {
          throw new Error('notification_permission_denied');
        }
        registration = await subscribeBrowserWebPush(status.vapid_public_key);
        currentPush = { endpoint: registration.endpoint, key: status.vapid_public_key.replace(/=+$/, '') };
      }

      if (!registration) throw new Error('push_subscription_keys_missing');

      // Record the latest endpoint before RPC so an interrupted write is still tracked as unconfirmed.
      setPushOwner({
        hostId: ownerHost.hostId,
        hostName: ownerHost.hostName,
        endpoint: registration.endpoint,
        confirmed: false,
      });

      await remoteRpc.webPushSubscribe({ ...registration, label }, ownerHost.hostId);
      confirmOwner({
        hostId: ownerHost.hostId,
        hostName: ownerHost.hostName,
        endpoint: registration.endpoint,
      });
      clearPushResyncFailure();
      await clearPushResyncPending();
      return { status: 'synced', hostId: ownerHost.hostId, endpoint: registration.endpoint };
    } catch (error) {
      const curRecorded = pushOwner();
      if (curRecorded && curRecorded.hostId === ownerHost.hostId && curRecorded.endpoint) {
        setPushOwner({ ...curRecorded, confirmed: false });
      }
      setPushResyncFailure({ hostId: ownerHost.hostId, hostName: ownerHost.hostName, error });
      return { status: 'failed', hostId: ownerHost.hostId, error };
    }
  })();

  inFlightResync = work;
  try {
    return await work;
  } finally {
    if (inFlightResync === work) inFlightResync = null;
  }
}
