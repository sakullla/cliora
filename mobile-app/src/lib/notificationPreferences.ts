import type { WebPushPreferences } from '../types/companion.ts';

export const notificationKinds = [
  'approval', 'answer', 'completed', 'failure', 'disconnected', 'quota', 'secret_desktop_only', 'info',
] as const;
export type NotificationKind = typeof notificationKinds[number];

/** The kinds a person can choose, for the alerts of this phone and for background push alike. */
export const chosenKinds = ['approval', 'answer', 'completed', 'failure'] as const;
export type ChosenKind = typeof chosenKinds[number];

const transient = new Map<string, string | null>();
const listeners = new Set<() => void>();
let revision = 0;

export function subscribeNotificationPreferences(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Moves with every change here, also of another tab once `notificationPreferencesChanged` is called for it. */
export function notificationPreferencesRevision(): number {
  return revision;
}

export function notificationPreferencesChanged(): void {
  revision += 1;
  for (const listener of [...listeners]) listener();
}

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

function choose(key: string, value: string | null) {
  if (read(key) === value) return;
  write(key, value);
  notificationPreferencesChanged();
}

const PREFIX = 'cliora.mobile.notifications.';
const DEVICE_KEY = PREFIX + 'device';
const NAMES_KEY = PREFIX + 'sessionNames';
const MUTED_PREFIX = PREFIX + 'muted.';
const PUSH_OWNER_KEY = PREFIX + 'pushOwner';
const PUSH_SENT_KEY = PREFIX + 'pushSent';

/** Whether a changed storage key belongs to the choices here. `null`: the storage was cleared. */
export function isNotificationPreferenceKey(key: string | null): boolean {
  return key === null || key.startsWith(PREFIX);
}

/** The switch for the whole phone. It leaves the choice of kinds alone. */
export function deviceNotificationsEnabled(): boolean {
  return read(DEVICE_KEY) !== 'off';
}

export function setDeviceNotificationsEnabled(enabled: boolean) {
  choose(DEVICE_KEY, enabled ? null : 'off');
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
  return PREFIX + JSON.stringify([hostId, kind]);
}

/** The choice itself, which stays while the phone is silenced. A secret approval is one of the approvals. */
export function kindChosen(hostId: string, kind: string): boolean {
  return read(preferenceKey(hostId, kind === 'secret_desktop_only' ? 'approval' : kind)) !== 'off';
}

/** False for every host and kind while the phone is silenced. */
export function notificationEnabled(hostId: string, kind: string): boolean {
  return deviceNotificationsEnabled() && kindChosen(hostId, kind);
}

export function setNotificationEnabled(hostId: string, kind: NotificationKind, enabled: boolean) {
  choose(preferenceKey(hostId, kind), enabled ? null : 'off');
}

/** Off unless chosen: the name of a session would show on the lock screen. */
export function sessionNamesShown(): boolean {
  return read(NAMES_KEY) === 'on';
}

export function setSessionNamesShown(shown: boolean) {
  choose(NAMES_KEY, shown ? 'on' : null);
}

/** Mirrors `mobile_protocol::MAX_MUTED_SESSIONS`. The oldest give way. */
export const MAX_MUTED_SESSIONS = 200;

/** `key` is the session id of the CLI, which survives a restore, or `id` where none is known. */
type MutedSession = { key: string; id: string; terminal?: true };
/** A terminal has no other id than its own and is gone for good once the host no longer lists it. */
type KnownSession = { id: string; nativeId?: string | null; terminal?: boolean };

function mutedOf(hostId: string): MutedSession[] {
  try {
    const value = JSON.parse(read(MUTED_PREFIX + hostId) ?? '[]') as MutedSession[];
    return Array.isArray(value)
      ? value.filter((item) => typeof item?.key === 'string' && typeof item.id === 'string') : [];
  } catch {
    return [];
  }
}

function saveMuted(hostId: string, muted: MutedSession[]) {
  choose(MUTED_PREFIX + hostId, muted.length ? JSON.stringify(muted.slice(-MAX_MUTED_SESSIONS)) : null);
}

const isSession = (item: MutedSession, { id, nativeId }: KnownSession) =>
  item.id === id || item.key === id || (Boolean(nativeId) && item.key === nativeId);

export function sessionMuted(hostId: string, session: KnownSession): boolean {
  return mutedOf(hostId).some((item) => isSession(item, session));
}

/** A muted session reports neither its completion nor its failure. Approvals and questions still come. */
export function setSessionMuted(hostId: string, session: KnownSession, muted: boolean) {
  const others = mutedOf(hostId).filter((item) => !isSession(item, session));
  const { id, nativeId, terminal } = session;
  saveMuted(hostId, muted ? [...others, { key: nativeId || id, id, ...(terminal && { terminal }) }] : others);
}

/** Every id under which a muted session of this host may appear. */
export function mutedSessionIds(hostId: string): string[] {
  return [...new Set(mutedOf(hostId).flatMap(({ key, id }) => [key, id]))];
}

/**
 * What the host lists now: a restored session has a new id, and the CLI may have named one since it was muted.
 * Terminals that are no longer among `terminals` are forgotten.
 */
export function followMutedSessions(
  hostId: string, sessions: readonly KnownSession[], terminals: readonly { id: string }[],
) {
  const muted = mutedOf(hostId);
  if (muted.length === 0) return;
  saveMuted(hostId, muted.filter((item) => !item.terminal || terminals.some(({ id }) => id === item.id)).map((item) => {
    if (item.terminal) return item;
    const session = sessions.find((known) => known.nativeId && item.key === known.nativeId)
      ?? sessions.find((known) => isSession(item, known));
    return session ? { key: session.nativeId || item.key, id: session.id } : item;
  }));
}

export function clearMutedSessions(hostId: string): number {
  const had = mutedOf(hostId).length > 0;
  saveMuted(hostId, []);
  return had ? 1 : 0;
}

/** The preferences that a host has confirmed for a subscription. */
export type PushSent = { hostId: string; endpoint: string; preferences: WebPushPreferences };

export function pushSent(): PushSent | null {
  try {
    const value = JSON.parse(read(PUSH_SENT_KEY) ?? 'null') as PushSent | null;
    return value && typeof value.hostId === 'string' && typeof value.endpoint === 'string' ? value : null;
  } catch {
    return null;
  }
}

export function setPushSent(sent: PushSent | null) {
  write(PUSH_SENT_KEY, sent && JSON.stringify(sent));
}

/** What `hostId` is to push in the background. */
export function pushPreferences(hostId: string): WebPushPreferences {
  return {
    approval: kindChosen(hostId, 'approval'),
    answer: kindChosen(hostId, 'answer'),
    completed: kindChosen(hostId, 'completed'),
    failure: kindChosen(hostId, 'failure'),
    show_session_name: sessionNamesShown(),
    muted_sessions: mutedOf(hostId).map(({ key }) => key),
  };
}

/** Takes over what the host answered: that is what applies. */
export function adoptPushPreferences(hostId: string, effective: WebPushPreferences) {
  for (const kind of chosenKinds) setNotificationEnabled(hostId, kind, effective[kind]);
  setSessionNamesShown(effective.show_session_name);
  const known = mutedOf(hostId);
  saveMuted(hostId, effective.muted_sessions.map((key) => known.find((item) => item.key === key) ?? { key, id: key }));
}
