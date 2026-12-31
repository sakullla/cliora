import { useEffect, useState, useSyncExternalStore } from 'react';
import { quotaAlerts } from '../../lib/quotaAlerts';

export const useQuotaMatters = () => useSyncExternalStore(quotaAlerts.subscribe, quotaAlerts.matters);
export const useQuotaPreferences = () => useSyncExternalStore(quotaAlerts.subscribe, quotaAlerts.preferences);
export const useQuotaPlaceShown = () => useSyncExternalStore(quotaAlerts.subscribe, quotaAlerts.hasPlace);

/** While mounted and active this view is where the alerts of the screen stand. */
export function useQuotaPlace(active: boolean) {
  useEffect(() => active ? quotaAlerts.addPlace() : undefined, [active]);
}

/** The time for countdowns, kept to the minute. It reads nothing. */
export function useMinute(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}
