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
  'approval', 'answer', 'completed', 'failure', 'disconnected', 'quota', 'secret_desktop_only',
] as const;
export type NotificationKind = typeof notificationKinds[number];

export function knownNotificationKind(kind: string): NotificationKind | 'other' {
  return notificationKinds.find((candidate) => candidate === kind) ?? 'other';
}

const transient = new Map<string, boolean>();

function preferenceKey(hostId: string, kind: string): string {
  return 'cliora.mobile.notifications.' + JSON.stringify([hostId, kind]);
}

export function notificationEnabled(hostId: string, kind: string): boolean {
  const key = preferenceKey(hostId, kind);
  try { return localStorage.getItem(key) !== 'off'; }
  catch { return transient.get(key) ?? true; }
}

export function setNotificationEnabled(hostId: string, kind: NotificationKind, enabled: boolean) {
  const key = preferenceKey(hostId, kind);
  try {
    if (enabled) localStorage.removeItem(key);
    else localStorage.setItem(key, 'off');
  } catch { transient.set(key, enabled); }
}
