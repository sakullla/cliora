import { useCallback, useSyncExternalStore } from 'react';

/** One value per desktop that outlives the page, in memory only: gone once the app is closed. */
export function createHostState<T>(empty: T) {
  const values = new Map<string, T>();
  const listeners = new Set<() => void>();
  const get = (host: string) => values.get(host) ?? empty;
  return {
    get,
    set(host: string, patch: Partial<T>) {
      values.set(host, { ...get(host), ...patch });
      for (const listener of [...listeners]) listener();
    },
    use(host: string): T {
      const subscribe = useCallback((listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      }, []);
      return useSyncExternalStore(subscribe, () => get(host));
    },
  };
}
