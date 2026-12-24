import { useEffect, useRef } from 'react';

export const BACK_PRIORITY = {
  TAB: 50,
  SESSION: 100,
  SESSION_SUBVIEW: 150,
  SESSION_OVERLAY: 200,
  MODAL_OVERLAY: 300,
  LIGHTBOX: 400,
  QR_SCANNER: 500,
} as const;

export type BackPriority = (typeof BACK_PRIORITY)[keyof typeof BACK_PRIORITY] | number;

export type BackSource = 'popstate' | 'edge-swipe' | 'programmatic';

export type BackHandlerResult = boolean | void;

export type BackHandlerFn = (source: BackSource) => BackHandlerResult;

export interface BackHandlerOptions {
  /** Whether left-edge swipe-back gesture may trigger this layer. Defaults to false. */
  swipeBack?: boolean;
  /** Optional identifier for debugging and testing. */
  id?: string;
}

export interface BackHandlerEntry {
  readonly key: number;
  readonly priority: number;
  readonly order: number;
  readonly swipeBack: boolean;
  readonly id?: string;
  readonly handler: BackHandlerFn;
}

export interface BackSentinelState {
  __clioraBackSentinel: true;
  token: number;
}

export interface BackHistoryWindowLike {
  history: {
    readonly state: unknown;
    pushState(data: unknown, unused: string, url?: string | URL | null): void;
    back(): void;
  };
  location: {
    readonly href: string;
  };
  addEventListener(type: 'popstate', listener: (event: Event) => void): void;
  removeEventListener(type: 'popstate', listener: (event: Event) => void): void;
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(id: ReturnType<typeof setTimeout>): void;
}

export function isBackSentinelState(state: unknown): state is BackSentinelState {
  return (
    typeof state === 'object' &&
    state !== null &&
    (state as Record<string, unknown>).__clioraBackSentinel === true
  );
}

export interface BackNavigationController {
  register(priority: BackPriority, handler: BackHandlerFn, options?: BackHandlerOptions): () => void;
  updateHandler(key: number, handler: BackHandlerFn): void;
  getActiveCount(): number;
  getTopEntry(): BackHandlerEntry | null;
  canHandleBack(): boolean;
  canEdgeSwipeBack(): boolean;
  dispatchBack(source?: BackSource): boolean;
  attachHistoryBridge(win: BackHistoryWindowLike): () => void;
  /** Exposed for diagnostics and tests. */
  getSentinelState(): 'idle' | 'active' | 'popping';
}

type InternalEntry = {
  key: number;
  priority: number;
  order: number;
  swipeBack: boolean;
  id?: string;
  handler: BackHandlerFn;
};

const POPPING_RECOVERY_MS = 400;
const POST_COMMIT_RECHECK_MS = 40;

export function createBackNavigationController(): BackNavigationController {
  const entries = new Map<number, InternalEntry>();
  let nextKey = 1;
  let nextOrder = 1;
  let nextToken = 1;

  let attachedWin: BackHistoryWindowLike | null = null;
  let sentinelState: 'idle' | 'active' | 'popping' = 'idle';
  let pendingPopMicrotask = false;
  let poppingRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  let postCommitTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = (
    win: BackHistoryWindowLike | null,
    timer: ReturnType<typeof setTimeout> | null,
  ) => {
    if (timer !== null && win) {
      win.clearTimeout(timer);
    }
  };

  const clearPoppingRecovery = () => {
    clearTimer(attachedWin, poppingRecoveryTimer);
    poppingRecoveryTimer = null;
  };

  const clearPostCommitTimer = () => {
    clearTimer(attachedWin, postCommitTimer);
    postCommitTimer = null;
  };

  const pushSentinel = () => {
    if (!attachedWin) return;
    if (sentinelState !== 'idle') return;
    clearPostCommitTimer();
    const state: BackSentinelState = {
      __clioraBackSentinel: true,
      token: nextToken++,
    };
    try {
      attachedWin.history.pushState(state, '', attachedWin.location.href);
      sentinelState = 'active';
    } catch {
      // Ignore History API errors in restricted sandboxes.
    }
  };

  const popSentinelIfNeeded = () => {
    if (!attachedWin) return;
    if (entries.size > 0) return;
    if (sentinelState !== 'active') return;
    if (!isBackSentinelState(attachedWin.history.state)) {
      sentinelState = 'idle';
      return;
    }
    clearPostCommitTimer();
    sentinelState = 'popping';
    clearPoppingRecovery();
    poppingRecoveryTimer = attachedWin.setTimeout(() => {
      poppingRecoveryTimer = null;
      if (sentinelState === 'popping') {
        sentinelState = 'idle';
        if (entries.size > 0) {
          pushSentinel();
        }
      }
    }, POPPING_RECOVERY_MS);
    try {
      attachedWin.history.back();
    } catch {
      clearPoppingRecovery();
      sentinelState = 'idle';
    }
  };

  const schedulePopCheck = () => {
    if (pendingPopMicrotask) return;
    pendingPopMicrotask = true;
    queueMicrotask(() => {
      pendingPopMicrotask = false;
      popSentinelIfNeeded();
    });
  };

  const syncSentinel = () => {
    if (!attachedWin) return;
    if (entries.size > 0) {
      clearPostCommitTimer();
      if (sentinelState === 'idle') {
        pushSentinel();
      }
    } else if (sentinelState === 'active') {
      schedulePopCheck();
    }
  };

  const getTopEntry = (): BackHandlerEntry | null => {
    let best: InternalEntry | null = null;
    for (const entry of entries.values()) {
      if (
        !best ||
        entry.priority > best.priority ||
        (entry.priority === best.priority && entry.order > best.order)
      ) {
        best = entry;
      }
    }
    return best;
  };

  const dispatchBack = (source: BackSource = 'programmatic'): boolean => {
    const top = getTopEntry();
    if (!top) return false;
    const result = top.handler(source);
    return result !== false;
  };

  const handlePopState = () => {
    if (!attachedWin) return;
    clearPostCommitTimer();

    if (sentinelState === 'popping') {
      clearPoppingRecovery();
      sentinelState = 'idle';
      if (entries.size > 0) {
        pushSentinel();
      }
      return;
    }

    // Browser/WebView has popped the sentinel entry.
    sentinelState = 'idle';

    if (entries.size === 0) {
      return;
    }

    const countBefore = entries.size;
    const handled = dispatchBack('popstate');

    // If the handler rejected back (e.g. non-dismissible sheet) or multiple layers exist,
    // immediately re-arm the sentinel so rapid back presses cannot exit the app.
    if (!handled || entries.size > 1 || (countBefore > 1 && entries.size > 0)) {
      pushSentinel();
      return;
    }

    // When a single handler was active and returned handled=true:
    // - If it unregistered synchronously, entries.size is already 0 -> leave sentinel idle.
    // - If it triggered an async React state update, re-check after commit so we re-arm ONLY
    //   if a layer actually remained active (e.g. internal sub-step), without push+pop churn.
    if (entries.size > 0) {
      postCommitTimer = attachedWin.setTimeout(() => {
        postCommitTimer = null;
        if (entries.size > 0 && sentinelState === 'idle') {
          pushSentinel();
        }
      }, POST_COMMIT_RECHECK_MS);
    }
  };

  const registerInternal = (
    priority: BackPriority,
    handler: BackHandlerFn,
    options?: BackHandlerOptions,
  ): { key: number; unregister: () => void } => {
    const key = nextKey++;
    const entry: InternalEntry = {
      key,
      priority,
      order: nextOrder++,
      swipeBack: Boolean(options?.swipeBack),
      id: options?.id,
      handler,
    };
    entries.set(key, entry);
    syncSentinel();
    return {
      key,
      unregister: () => {
        if (!entries.delete(key)) return;
        syncSentinel();
      },
    };
  };

  return {
    register(priority, handler, options) {
      return registerInternal(priority, handler, options).unregister;
    },
    updateHandler(key, handler) {
      const existing = entries.get(key);
      if (existing) {
        existing.handler = handler;
      }
    },
    getActiveCount() {
      return entries.size;
    },
    getTopEntry,
    canHandleBack() {
      return entries.size > 0;
    },
    canEdgeSwipeBack() {
      const top = getTopEntry();
      return Boolean(top?.swipeBack);
    },
    dispatchBack,
    attachHistoryBridge(win) {
      if (attachedWin && attachedWin !== win) {
        attachedWin.removeEventListener('popstate', handlePopState);
        clearPoppingRecovery();
        clearPostCommitTimer();
      }
      attachedWin = win;
      sentinelState = isBackSentinelState(win.history.state) ? 'active' : 'idle';
      win.addEventListener('popstate', handlePopState);
      syncSentinel();

      return () => {
        if (attachedWin !== win) return;
        win.removeEventListener('popstate', handlePopState);
        clearPoppingRecovery();
        clearPostCommitTimer();
        attachedWin = null;
      };
    },
    getSentinelState() {
      return sentinelState;
    },
  };
}

export const backNavigation = createBackNavigationController();

/**
 * Registers a prioritized back handler while `active` is true.
 * Updates to `onBack` never disturb stack ordering.
 */
export function useBackHandler(
  priority: BackPriority,
  active: boolean,
  onBack: BackHandlerFn,
  options?: BackHandlerOptions,
): void {
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const swipeBack = Boolean(options?.swipeBack);
  const id = options?.id;

  useEffect(() => {
    if (!active) return;
    return backNavigation.register(
      priority,
      (source) => onBackRef.current(source),
      { swipeBack, id },
    );
  }, [priority, active, swipeBack, id]);
}

/**
 * Attaches the single-sentinel History API bridge once at the app root.
 */
export function useBackHistoryBridge(): void {
  useEffect(() => {
    if (typeof window === 'undefined' || !window.history) return;
    return backNavigation.attachHistoryBridge(window);
  }, []);
}
