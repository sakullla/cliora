import type { NativeLoginSnapshot } from '../../types/accounts';

/** Presentation metadata only. A recheck of the identity is not a refresh of its quota. */
export type LoginReading = NativeLoginSnapshot & { quotaCheckedAt?: number };

/** Who is signed in, or null when a login does not say whose it is. */
function signedIn({ logins }: NativeLoginSnapshot): string | null {
  const who = (logins ?? []).map(({ provider, authKind, state, identity, managedAccountId }) =>
    identity || managedAccountId ? JSON.stringify([provider, authKind, state, identity ? [identity.subject, identity.email] : managedAccountId]) : null);
  return who.length && !who.includes(null) ? who.sort().join('\n') : null;
}

/** A reading without the quota keeps the one that was read before, for the same CLI and as long as the same accounts are signed in. */
export function withKnownQuota(value: NativeLoginSnapshot, previous: LoginReading | null | undefined): LoginReading {
  const who = signedIn(value);
  return previous?.nativeQuota && !value.nativeQuota && previous.toolId === value.toolId && who !== null && signedIn(previous) === who
    ? { ...value, nativeQuota: previous.nativeQuota, quotaCheckedAt: previous.quotaCheckedAt ?? previous.checkedAt } : value;
}
