/**
 * Optional Screen Wake Lock preference & lifecycle controller (R8).
 *
 * Defaults to off. When enabled by the user, acquires a screen wake lock only while the page
 * is visible and a session or terminal is actively running; releases on backgrounding and
 * re-acquires automatically when returning to the foreground. Degrades silently if unsupported.
 */

import { useEffect, useSyncExternalStore } from 'react';

const WAKE_LOCK_STORAGE_KEY = 'cliora.mobile.wakeLock';

type Listener = () => void;

const listeners = new Set<Listener>();
let memoryFallback: boolean | null = null;

export interface WakeLockSentinelLike {
  released?: boolean;
  release: () => Promise<void>;
  addEventListener?: (type: 'release', listener: () => void) => void;
  removeEventListener?: (type: 'release', listener: () => void) => void;
}

export interface WakeLockNavigatorLike {
  wakeLock?: {
    request: (type: 'screen') => Promise<WakeLockSentinelLike>;
  };
}

export function isWakeLockSupported(nav?: WakeLockNavigatorLike | null): boolean {
  const target = nav !== undefined ? nav : (typeof navigator !== 'undefined' ? (navigator as WakeLockNavigatorLike) : null);
  return Boolean(target?.wakeLock && typeof target.wakeLock.request === 'function');
}

export function getWakeLockPreference(): boolean {
  try {
    if (typeof localStorage !== 'undefined') {
      return localStorage.getItem(WAKE_LOCK_STORAGE_KEY) === 'on';
    }
  } catch {
    // ignore restricted storage
  }
  return memoryFallback === true;
}

export function setWakeLockPreference(enabled: boolean): void {
  memoryFallback = enabled;
  try {
    if (typeof localStorage !== 'undefined') {
      if (enabled) localStorage.setItem(WAKE_LOCK_STORAGE_KEY, 'on');
      else localStorage.removeItem(WAKE_LOCK_STORAGE_KEY);
    }
  } catch {
    // ignore restricted storage
  }
  for (const listener of listeners) listener();
}

export function subscribeWakeLockPreference(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useWakeLockPreference(): [boolean, (enabled: boolean) => void] {
  const enabled = useSyncExternalStore(
    subscribeWakeLockPreference,
    getWakeLockPreference,
    getWakeLockPreference,
  );
  return [enabled, setWakeLockPreference];
}

export type ScreenWakeLockController = {
  sync: (active: boolean) => Promise<void>;
  dispose: () => Promise<void>;
  isHeld: () => boolean;
};

/**
 * Imperative controller for acquiring/releasing screen wake lock safely across visibility transitions.
 * Accepts optional `env` overrides for unit testing.
 */
export function createScreenWakeLockController(env?: {
  navigator?: WakeLockNavigatorLike | null;
  document?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'> | null;
}): ScreenWakeLockController {
  const nav = env && 'navigator' in env
    ? env.navigator
    : (typeof navigator !== 'undefined' ? (navigator as WakeLockNavigatorLike) : null);
  const doc = env && 'document' in env
    ? env.document
    : (typeof document !== 'undefined' ? document : null);

  let desired = false;
  let disposed = false;
  let sentinel: WakeLockSentinelLike | null = null;
  let requesting = false;

  const onSentinelRelease = () => {
    sentinel = null;
  };

  const releaseCurrent = async () => {
    const cur = sentinel;
    sentinel = null;
    if (!cur) return;
    try {
      cur.removeEventListener?.('release', onSentinelRelease);
      if (!cur.released) await cur.release();
    } catch {
      // ignore wake lock release errors
    }
  };

  const reconcile = async () => {
    if (disposed) {
      await releaseCurrent();
      return;
    }
    const visible = !doc || doc.visibilityState === 'visible';
    const shouldHold = desired && visible && isWakeLockSupported(nav);
    if (!shouldHold) {
      await releaseCurrent();
      return;
    }
    if (sentinel || requesting) return;
    requesting = true;
    try {
      const acquired = await nav!.wakeLock!.request('screen');
      if (disposed || !desired || (doc && doc.visibilityState !== 'visible')) {
        await acquired.release().catch(() => {});
        return;
      }
      sentinel = acquired;
      sentinel.addEventListener?.('release', onSentinelRelease);
    } catch {
      // Silent graceful degradation when browser denies wake lock (e.g. low battery / policy)
    } finally {
      requesting = false;
    }
  };

  const onVisibilityChange = () => {
    void reconcile();
  };

  doc?.addEventListener?.('visibilitychange', onVisibilityChange);

  return {
    sync: async (active: boolean) => {
      desired = active;
      await reconcile();
    },
    dispose: async () => {
      disposed = true;
      desired = false;
      doc?.removeEventListener?.('visibilitychange', onVisibilityChange);
      await releaseCurrent();
    },
    isHeld: () => Boolean(sentinel && !sentinel.released),
  };
}

/** Holds a Screen Wake Lock while the user preference is enabled and `active` is true. */
export function useScreenWakeLock(active: boolean): void {
  const [enabled] = useWakeLockPreference();
  const shouldHold = enabled && active;

  useEffect(() => {
    if (!shouldHold || !isWakeLockSupported()) return;
    const controller = createScreenWakeLockController();
    void controller.sync(true);
    return () => {
      void controller.dispose();
    };
  }, [shouldHold]);
}
