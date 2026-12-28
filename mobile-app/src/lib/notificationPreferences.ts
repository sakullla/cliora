import type { LocalNotificationPayload, LocalNotificationRoute } from '../types/companion.ts';

export type ActivityNotice = LocalNotificationRoute & {
  requestId?: string;
  key: string;
  hostName: string;
  read: boolean;
  timestamp: number;
};

export function activityKey(event: LocalNotificationPayload): string {
  return JSON.stringify([event.hostId, event.sessionKind, event.sessionId, event.kind, event.id]);
}

/** Keep route metadata only. A newer revision replaces the same event without losing other hosts. */
export function recordActivity(
  history: ActivityNotice[],
  event: LocalNotificationPayload,
  hostName: string,
  requestId?: string,
): ActivityNotice[] {
  const key = activityKey(event);
  const previous = history.find((entry) => entry.key === key);
  if (previous && previous.timestamp >= event.timestamp) return history;
  const entry: ActivityNotice = {
    key, hostName, read: false, timestamp: event.timestamp, hostId: event.hostId,
    sessionId: event.sessionId, sessionKind: event.sessionKind, kind: event.kind,
    ...(requestId && { requestId }),
  };
  return [entry, ...history.filter((existing) => existing.key !== key)].slice(0, 128);
}

export const notificationKinds = [
  'approval', 'answer', 'completed', 'failure', 'disconnected', 'quota', 'secret_desktop_only', 'info',
] as const;
export type NotificationKind = typeof notificationKinds[number];

export function knownNotificationKind(kind: string): NotificationKind | 'other' {
  return notificationKinds.find((candidate) => candidate === kind) ?? 'other';
}

const transient = new Map<string, string | null>();

function read(key: string): string | null {
  try { return localStorage.getItem(key); }
  catch { return transient.get(key) ?? null; }
}

function write(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch { transient.set(key, value); }
}

const DEVICE_KEY = 'cliora.mobile.notifications.device';
const PUSH_OWNER_KEY = 'cliora.mobile.notifications.pushOwner';

/** The switch for the whole phone. It leaves the choice of kinds alone. */
export function deviceNotificationsEnabled(): boolean {
  return read(DEVICE_KEY) !== 'off';
}

export function setDeviceNotificationsEnabled(enabled: boolean) {
  write(DEVICE_KEY, enabled ? null : 'off');
}

/**
 * The host that the browser's one push subscription belongs to. The name stays readable after the host is removed.
 * Without an endpoint, push was on when the phone was silenced and comes back for this host only.
 * `confirmed`: the host has answered that it registered this very endpoint. Its status does not tell which one it has.
 */
export type PushOwner = { hostId: string; hostName: string; endpoint: string | null; confirmed?: boolean };

export function pushOwner(): PushOwner | null {
  try {
    const value = JSON.parse(read(PUSH_OWNER_KEY) ?? 'null') as PushOwner | null;
    return value && typeof value.hostId === 'string' && typeof value.hostName === 'string'
      && (value.endpoint === null || typeof value.endpoint === 'string') ? value : null;
  } catch {
    return null;
  }
}

export function setPushOwner(owner: PushOwner | null) {
  write(PUSH_OWNER_KEY, owner && JSON.stringify(owner));
}

function preferenceKey(hostId: string, kind: string): string {
  return 'cliora.mobile.notifications.' + JSON.stringify([hostId, kind]);
}

/** False for every host and kind while the phone is silenced. */
export function notificationEnabled(hostId: string, kind: string): boolean {
  return deviceNotificationsEnabled() && read(preferenceKey(hostId, kind)) !== 'off';
}

export function setNotificationEnabled(hostId: string, kind: NotificationKind, enabled: boolean) {
  write(preferenceKey(hostId, kind), enabled ? null : 'off');
}
