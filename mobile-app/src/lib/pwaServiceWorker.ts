/**
 * PWA Service Worker registration, safe update prompt lifecycle, Web Push VAPID
 * browser subscription helpers, and desensitized deep-link URL parsing (R7, R9).
 */

export type DeepLinkRoute = {
  hostId: string | null;
  sessionId: string | null;
  sessionKind: 'acp' | 'pty' | 'secret_prompt' | null;
  kind: string | null;
};

export type LaunchShortcutAction = 'new' | 'search';

export type WindowLaunchParams = {
  action: LaunchShortcutAction | null;
  shareText: string | null;
};

const MAX_SHARED_TEXT_CHARS = 16_384;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const PUSH_META_CACHE = 'cliora-pwa-meta-v1';
const PUSH_RESYNC_MARKER_URL = '/__cliora_push_resync_pending';
const PUSH_RESYNC_STORAGE_KEY = 'cliora.mobile.pushResyncPending';

export type PushResyncMarker = {
  pending: boolean;
  resubscribed: boolean;
  changedAt: number;
};

function sanitizeSharedField(raw: string | null, maxLen: number): string {
  if (!raw) return '';
  const cleaned = raw.replace(CONTROL_CHARS_RE, ' ').replace(/\r\n?/g, '\n').trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function sanitizeSharedUrl(raw: string | null): string {
  const cleaned = sanitizeSharedField(raw, 2048);
  if (!cleaned) return '';
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.href;
  } catch {
    return '';
  }
}

/**
 * Parses PWA shortcut (`?action=new|search`) and Web Share Target (`?share_title=...&share_text=...&share_url=...`)
 * launch parameters safely, rejecting dangerous URL schemes and capping payload length (R8).
 */
export function parseLaunchParams(search: string | null | undefined): WindowLaunchParams | null {
  const raw = (search ?? '').trim();
  if (!raw) return null;
  const params = new URLSearchParams(raw.startsWith('?') ? raw.slice(1) : raw);
  const rawAction = (params.get('action') || '').trim().toLowerCase();
  const action: LaunchShortcutAction | null =
    rawAction === 'new' || rawAction === 'search' ? rawAction : null;

  const title = sanitizeSharedField(params.get('share_title'), 512);
  const text = sanitizeSharedField(params.get('share_text'), MAX_SHARED_TEXT_CHARS);
  const url = sanitizeSharedUrl(params.get('share_url'));

  const parts: string[] = [];
  if (title && !text.includes(title)) parts.push(title);
  if (text) parts.push(text);
  if (url && !parts.some((part) => part.includes(url))) parts.push(url);

  const combined = parts.join('\n').trim();
  const shareText = combined
    ? combined.length > MAX_SHARED_TEXT_CHARS
      ? combined.slice(0, MAX_SHARED_TEXT_CHARS)
      : combined
    : null;

  if (!action && !shareText) return null;
  return { action, shareText };
}

/** Consumes `?action=...` and share target query params from `window.location.search` and scrubs them cleanly. */
export function consumeWindowLaunchParams(): WindowLaunchParams | null {
  if (typeof window === 'undefined' || !window.location) return null;
  const parsed = parseLaunchParams(window.location.search);
  const hasAnyParam = (() => {
    try {
      const sp = new URLSearchParams(window.location.search);
      return ['action', 'share_title', 'share_text', 'share_url'].some((k) => sp.has(k));
    } catch {
      return false;
    }
  })();
  if (hasAnyParam) {
    try {
      const nextUrl = new URL(window.location.href);
      for (const key of ['action', 'share_title', 'share_text', 'share_url']) {
        nextUrl.searchParams.delete(key);
      }
      window.history?.replaceState?.(null, '', `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`);
    } catch {
      // ignore history API errors in restricted environments
    }
  }
  return parsed;
}

export function markPushResyncPending(detail?: Partial<PushResyncMarker>): void {
  const marker: PushResyncMarker = {
    pending: true,
    resubscribed: Boolean(detail?.resubscribed),
    changedAt: typeof detail?.changedAt === 'number' && Number.isFinite(detail.changedAt)
      ? detail.changedAt
      : Date.now(),
  };
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(PUSH_RESYNC_STORAGE_KEY, JSON.stringify(marker));
    }
  } catch {
    // ignore restricted storage
  }
}

export async function readPushResyncPending(): Promise<PushResyncMarker | null> {
  let latest: PushResyncMarker | null = null;
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(PUSH_RESYNC_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PushResyncMarker> | null;
        if (parsed?.pending) {
          latest = {
            pending: true,
            resubscribed: Boolean(parsed.resubscribed),
            changedAt: typeof parsed.changedAt === 'number' ? parsed.changedAt : 0,
          };
        }
      }
    }
  } catch {
    // ignore malformed localStorage
  }

  try {
    if (typeof caches !== 'undefined' && caches && typeof caches.open === 'function') {
      const meta = await caches.open(PUSH_META_CACHE);
      const hit = await meta.match(PUSH_RESYNC_MARKER_URL);
      if (hit) {
        const parsed = (await hit.json().catch(() => null)) as Partial<PushResyncMarker> | null;
        if (parsed?.pending) {
          const fromSw: PushResyncMarker = {
            pending: true,
            resubscribed: Boolean(parsed.resubscribed),
            changedAt: typeof parsed.changedAt === 'number' ? parsed.changedAt : 0,
          };
          if (!latest || fromSw.changedAt >= latest.changedAt) {
            latest = fromSw;
          }
        }
      }
    }
  } catch {
    // ignore restricted cache storage
  }

  return latest;
}

export async function clearPushResyncPending(): Promise<void> {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(PUSH_RESYNC_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
  try {
    if (typeof caches !== 'undefined' && caches && typeof caches.open === 'function') {
      const meta = await caches.open(PUSH_META_CACHE);
      await meta.delete(PUSH_RESYNC_MARKER_URL);
    }
  } catch {
    // ignore
  }
}

/**
 * Parses deep-link query params (`?hostId=<id>&sessionId=<id>&sessionKind=acp|pty&kind=...`)
 * from Web Push `notificationclick` or external Webhook / ntfy / Bark notification links (R9).
 */
export function parseDeepLinkParams(search: string | null | undefined): DeepLinkRoute | null {
  const raw = (search ?? '').trim();
  if (!raw) return null;
  const params = new URLSearchParams(raw.startsWith('?') ? raw.slice(1) : raw);
  const hostId = (params.get('hostId') || params.get('host_id') || '').trim() || null;
  const sessionId = (params.get('sessionId') || params.get('session_id') || '').trim() || null;
  const rawSessionKind = (params.get('sessionKind') || params.get('session_kind') || '')
    .trim()
    .toLowerCase();
  const sessionKind: DeepLinkRoute['sessionKind'] =
    rawSessionKind === 'acp' || rawSessionKind === 'pty' || rawSessionKind === 'secret_prompt'
      ? rawSessionKind
      : null;
  const kind = (params.get('kind') || params.get('event_type') || '').trim() || null;
  if (!hostId && !sessionId) return null;
  return { hostId, sessionId, sessionKind, kind };
}

/** Consumes `?hostId=...&sessionId=...` from `window.location.search` and removes those params cleanly. */
export function consumeWindowDeepLinkParams(): DeepLinkRoute | null {
  if (typeof window === 'undefined' || !window.location) return null;
  const parsed = parseDeepLinkParams(window.location.search);
  if (!parsed) return null;
  try {
    const nextUrl = new URL(window.location.href);
    for (const key of ['hostId', 'host_id', 'sessionId', 'session_id', 'sessionKind', 'session_kind', 'kind', 'event_type']) {
      nextUrl.searchParams.delete(key);
    }
    window.history?.replaceState?.(null, '', `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`);
  } catch {
    // ignore history API errors in restricted environments
  }
  return parsed;
}

/** Converts a base64url VAPID public key string into a `Uint8Array` for `PushManager.subscribe`. */
export function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padded = base64Url.trim().replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  const base64 = padded + '='.repeat(padLen);
  const raw = atob(base64);
  const buf = new ArrayBuffer(raw.length);
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < raw.length; i += 1) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

/** Converts a browser PushSubscription key ArrayBuffer into unpadded base64url string. */
export function arrayBufferToBase64Url(buffer: ArrayBuffer | null | undefined): string {
  if (!buffer) return '';
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export type WebPushContextSupport = {
  supported: boolean;
  reason:
    | 'ok'
    | 'native_app'
    | 'insecure_http'
    | 'ios_requires_homescreen'
    | 'no_service_worker'
    | 'no_push_manager'
    | 'no_notification_api';
};

export function isIosBrowser(userAgent: string): boolean {
  return /iphone|ipad|ipod/i.test(userAgent);
}

export function isStandaloneDisplayMode(): boolean {
  if (typeof window === 'undefined') return false;
  const nav = navigator as Navigator & { standalone?: boolean };
  if (nav.standalone === true) return true;
  return Boolean(window.matchMedia?.('(display-mode: standalone)')?.matches);
}

function isNativeTauriOrigin(protocol: string, hostname: string): boolean {
  const host = hostname.toLowerCase();
  return protocol === 'tauri:' || host === 'tauri.localhost' || host.endsWith('.tauri.localhost');
}

/** Evaluates whether the current browser context can register Web Push (requires HTTPS / localhost secure context). */
export function evaluateWebPushContextSupport(env?: {
  protocol?: string;
  hostname?: string;
  isSecureContext?: boolean;
  isNativeApp?: boolean;
  hasServiceWorker?: boolean;
  hasPushManager?: boolean;
  hasNotification?: boolean;
  userAgent?: string;
  isStandalone?: boolean;
}): WebPushContextSupport {
  const protocol = env?.protocol ?? (typeof window !== 'undefined' ? window.location?.protocol : '');
  const hostname = (env?.hostname ?? (typeof window !== 'undefined' ? window.location?.hostname : '')).toLowerCase();
  if (env?.isNativeApp || isNativeTauriOrigin(protocol, hostname)) {
    return { supported: false, reason: 'native_app' };
  }
  const isLocalhost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  const isSecure =
    env?.isSecureContext ??
    (typeof window !== 'undefined'
      ? Boolean(window.isSecureContext || protocol === 'https:' || isLocalhost)
      : false);

  if (!isSecure || (protocol !== 'https:' && !isLocalhost)) {
    return { supported: false, reason: 'insecure_http' };
  }
  const ua = env?.userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  const standalone = env?.isStandalone ?? isStandaloneDisplayMode();
  const hasSw =
    env?.hasServiceWorker ?? (typeof navigator !== 'undefined' && 'serviceWorker' in navigator);
  const hasPush =
    env?.hasPushManager ?? (typeof window !== 'undefined' && 'PushManager' in window);
  const hasNotif =
    env?.hasNotification ?? (typeof window !== 'undefined' && 'Notification' in window);

  if (isIosBrowser(ua) && !standalone && (!hasPush || !hasNotif)) {
    return { supported: false, reason: 'ios_requires_homescreen' };
  }
  if (!hasSw) {
    return { supported: false, reason: 'no_service_worker' };
  }
  if (!hasPush) {
    return { supported: false, reason: 'no_push_manager' };
  }
  if (!hasNotif) {
    return { supported: false, reason: 'no_notification_api' };
  }
  return { supported: true, reason: 'ok' };
}

export type PwaSwHandle = {
  applyUpdate: () => void;
  unsubscribe: () => void;
};

let activeRegistration: ServiceWorkerRegistration | null = null;

/** Registers `/sw.js` in secure web/PWA origins, detects waiting updates, and relays SW messages. */
export function registerPwaServiceWorker(callbacks: {
  enabled: boolean;
  onUpdateAvailable: () => void;
  onNotificationClick: (route: DeepLinkRoute) => void;
  onPushSubscriptionChanged?: (detail: { resubscribed: boolean; changedAt: number }) => void;
}): PwaSwHandle {
  let waitingWorker: ServiceWorker | null = null;
  let controller: ServiceWorker | null = null;
  let reloading = false;
  let disposed = false;

  const onMessage = (event: MessageEvent) => {
    const data = event.data as {
      type?: string;
      route?: DeepLinkRoute;
      resubscribed?: boolean;
      changedAt?: number;
    } | null;
    if (data?.type === 'CLIORA_NOTIFICATION_CLICK' && data.route) {
      callbacks.onNotificationClick({
        hostId: data.route.hostId ?? null,
        sessionId: data.route.sessionId ?? null,
        sessionKind: data.route.sessionKind ?? null,
        kind: data.route.kind ?? null,
      });
    } else if (data?.type === 'CLIORA_PUSH_SUBSCRIPTION_CHANGED') {
      const detail = {
        resubscribed: Boolean(data.resubscribed),
        changedAt: typeof data.changedAt === 'number' ? data.changedAt : Date.now(),
      };
      markPushResyncPending(detail);
      callbacks.onPushSubscriptionChanged?.(detail);
    }
  };

  const onControllerChange = () => {
    if (reloading || disposed) return;
    const previous = controller;
    controller = navigator.serviceWorker.controller;
    // clients.claim() also fires on first install. The launch fragment may
    // already have been consumed and must survive the first claim.
    if (!previous || !controller || controller === previous) return;
    reloading = true;
    window.location.reload();
  };

  const isBrowserSwContext =
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    (window.isSecureContext ||
      window.location.protocol === 'https:' ||
      window.location.hostname === 'localhost' ||
      window.location.hostname === '127.0.0.1') &&
    (window.location.protocol === 'http:' || window.location.protocol === 'https:') &&
    !isNativeTauriOrigin(window.location.protocol, window.location.hostname);

  if (isBrowserSwContext) {
    navigator.serviceWorker.addEventListener?.('message', onMessage);
  }

  if (callbacks.enabled && isBrowserSwContext) {
    controller = navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener?.('controllerchange', onControllerChange);

    if (typeof navigator.serviceWorker.register === 'function') {
      void navigator.serviceWorker
        .register('/sw.js', { scope: '/' })
        .then((reg) => {
          if (disposed) return;
          activeRegistration = reg;
          if (reg.waiting && navigator.serviceWorker.controller) {
            waitingWorker = reg.waiting;
            callbacks.onUpdateAvailable();
          }
          reg.addEventListener('updatefound', () => {
            const installing = reg.installing;
            if (!installing) return;
            installing.addEventListener('statechange', () => {
              if (
                installing.state === 'installed' &&
                navigator.serviceWorker.controller &&
                !disposed
              ) {
                waitingWorker = reg.waiting ?? installing;
                callbacks.onUpdateAvailable();
              }
            });
          });
        })
        .catch(() => {
          // Silent graceful degradation on non-HTTPS / restricted contexts (R7)
        });
    }
  }

  return {
    applyUpdate: () => {
      const target = waitingWorker ?? activeRegistration?.waiting;
      if (target) {
        target.postMessage({ type: 'SKIP_WAITING' });
      } else if (typeof window !== 'undefined') {
        window.location.reload();
      }
    },
    unsubscribe: () => {
      disposed = true;
      if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener('message', onMessage);
        navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange);
      }
    },
  };
}

/** The error of a browser that did not answer in time. */
export const PUSH_BROWSER_TIMEOUT = 'push_browser_timeout';
const BROWSER_WAIT_MS = 5000;
/** Making a subscription asks the push service of the browser over the network. */
const SUBSCRIBE_WAIT_MS = 20000;

/** Some browsers never settle a call of the Service Worker or the push manager. Nothing here may wait for ever. */
async function answered<T>(work: Promise<T>, ms = BROWSER_WAIT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(PUSH_BROWSER_TIMEOUT)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

/** What a host needs to push to this browser. */
export type PushRegistration = { endpoint: string; p256dh: string; auth: string };

function pushRegistration(subscription: PushSubscription): PushRegistration {
  const { endpoint } = subscription;
  const p256dh = arrayBufferToBase64Url(subscription.getKey('p256dh'));
  const auth = arrayBufferToBase64Url(subscription.getKey('auth'));
  if (!endpoint || !p256dh || !auth) throw new Error('push_subscription_keys_missing');
  return { endpoint, p256dh, auth };
}

/**
 * Subscribes the browser PushManager using the host's VAPID public key (R9). A browser holds one subscription, bound
 * to one key: one made for another key is ended first, because that host's pushes would be refused.
 */
export async function subscribeBrowserWebPush(vapidPublicKey: string): Promise<PushRegistration> {
  const support = evaluateWebPushContextSupport();
  if (!support.supported) {
    throw new Error(support.reason);
  }
  const permission =
    Notification.permission === 'granted'
      ? 'granted'
      : await Notification.requestPermission();
  if (permission !== 'granted') {
    throw new Error('notification_permission_denied');
  }

  const registration = activeRegistration ?? (await answered(navigator.serviceWorker.ready));
  let subscription = await answered(registration.pushManager.getSubscription());
  if (subscription && subscriptionKey(subscription) !== vapidPublicKey.replace(/=+$/, '')) {
    if (!(await answered(subscription.unsubscribe()))) throw new Error('push_unsubscribe_failed');
    subscription = null;
  }
  if (!subscription) {
    const made = registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
    });
    try {
      subscription = await answered(made, SUBSCRIBE_WAIT_MS);
    } catch (err) {
      // One that comes too late belongs to nobody.
      void made.then((late) => late.unsubscribe()).catch(() => {});
      throw err;
    }
  }

  return pushRegistration(subscription);
}

async function browserPushSubscription(): Promise<PushSubscription | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  const registration = activeRegistration ?? (await answered(navigator.serviceWorker.getRegistration('/')));
  const manager = registration?.pushManager;
  return manager ? answered(manager.getSubscription()) : null;
}

/** `key` is the VAPID public key it was made for, or null in a browser that does not tell. */
export type BrowserPush = { endpoint: string; key: string | null };

function subscriptionKey(subscription: PushSubscription): string | null {
  const key = subscription.options?.applicationServerKey;
  return key ? arrayBufferToBase64Url(key) : null;
}

export async function browserWebPush(): Promise<BrowserPush | null> {
  const existing = await browserPushSubscription();
  return existing && { endpoint: existing.endpoint, key: subscriptionKey(existing) };
}

/** The present subscription as a host needs it, or null without one. Never makes one or asks for permission. */
export async function browserPushRegistration(): Promise<PushRegistration | null> {
  const existing = await browserPushSubscription();
  return existing && pushRegistration(existing);
}

/** Ends the browser's push subscription and returns what it was, or null without one. Throws if it stays active. */
export async function unsubscribeBrowserWebPush(): Promise<BrowserPush | null> {
  const existing = await browserPushSubscription();
  if (!existing) return null;
  const ended = { endpoint: existing.endpoint, key: subscriptionKey(existing) };
  if (!(await answered(existing.unsubscribe()))) throw new Error('push_unsubscribe_failed');
  return ended;
}
