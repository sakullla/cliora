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
