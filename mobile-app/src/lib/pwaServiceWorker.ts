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

export type SwCachePolicyDecision = 'skip' | 'navigate_shell' | 'cache_first_asset' | 'network_first_static';

const STATIC_ASSET_EXT_RE = /\.(?:js|mjs|css|png|svg|jpe?g|webp|ico|woff2?|wasm)$/i;
const SENSITIVE_QUERY_KEY_RE = /^(?:pair|ticket|token|secret|code|auth|key)$/i;

/**
 * Pure mirror of `public/sw.js` cache safety policy so Node unit tests can exhaustively
 * verify that pairing tickets, short-code responses, `#pair=` fragments, `/api/*`, `/ws`,
 * and authenticated requests are NEVER cached.
 */
export function classifySwRequestCachePolicy(input: {
  url: string;
  origin: string;
  method?: string;
  mode?: string;
  hasAuthorizationHeader?: boolean;
}): SwCachePolicyDecision {
  const method = (input.method ?? 'GET').toUpperCase();
  if (method !== 'GET' || input.hasAuthorizationHeader) {
    return 'skip';
  }
  let parsed: URL;
  try {
    parsed = new URL(input.url, input.origin);
  } catch {
    return 'skip';
  }
  if (parsed.origin !== input.origin) {
    return 'skip';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return 'skip';
  }
  const lowerPath = parsed.pathname.toLowerCase();
  if (
    lowerPath === '/sw.js' ||
    lowerPath === '/ws' ||
    lowerPath.startsWith('/ws/') ||
    lowerPath === '/api' ||
    lowerPath.startsWith('/api/') ||
    lowerPath.includes('pair-code') ||
    lowerPath.includes('pair_code')
  ) {
    return 'skip';
  }

  let hasSensitive = false;
  if (parsed.hash && /pair=|ticket=|token=|secret=/i.test(parsed.hash)) {
    hasSensitive = true;
  }
  for (const [key] of parsed.searchParams.entries()) {
    if (SENSITIVE_QUERY_KEY_RE.test(key)) {
      hasSensitive = true;
      break;
    }
  }

  if (input.mode === 'navigate') {
    return hasSensitive ? 'skip' : 'navigate_shell';
  }
  if (hasSensitive) {
    return 'skip';
  }
  if (parsed.pathname.startsWith('/assets/')) {
    return 'cache_first_asset';
  }
  if (
    parsed.pathname === '/' ||
    parsed.pathname === '/index.html' ||
    parsed.pathname === '/manifest.webmanifest' ||
    parsed.pathname.startsWith('/icons/') ||
    STATIC_ASSET_EXT_RE.test(parsed.pathname)
  ) {
    return 'network_first_static';
  }
  return 'skip';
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

/** Builds a clean relative same-origin deep-link path (`/?hostId=...&sessionId=...`). */
export function buildDeepLinkUrl(route: {
  hostId?: string | null;
  sessionId?: string | null;
  sessionKind?: string | null;
  kind?: string | null;
}): string {
  const params = new URLSearchParams();
  if (route.hostId?.trim()) params.set('hostId', route.hostId.trim());
  if (route.sessionId?.trim()) params.set('sessionId', route.sessionId.trim());
  if (route.sessionKind?.trim()) params.set('sessionKind', route.sessionKind.trim());
  if (route.kind?.trim()) params.set('kind', route.kind.trim());
  const query = params.toString();
  return query ? `/?${query}` : '/';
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
  reason: 'ok' | 'insecure_http' | 'no_service_worker' | 'no_push_manager' | 'no_notification_api';
};

/** Evaluates whether the current browser context can register Web Push (requires HTTPS / localhost secure context). */
export function evaluateWebPushContextSupport(env?: {
  protocol?: string;
  hostname?: string;
  isSecureContext?: boolean;
  hasServiceWorker?: boolean;
  hasPushManager?: boolean;
  hasNotification?: boolean;
}): WebPushContextSupport {
  const protocol = env?.protocol ?? (typeof window !== 'undefined' ? window.location?.protocol : '');
  const hostname = (env?.hostname ?? (typeof window !== 'undefined' ? window.location?.hostname : '')).toLowerCase();
  const isLocalhost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  const isSecure =
    env?.isSecureContext ??
    (typeof window !== 'undefined'
      ? Boolean(window.isSecureContext || protocol === 'https:' || isLocalhost)
      : false);

  if (!isSecure || (protocol !== 'https:' && !isLocalhost)) {
    return { supported: false, reason: 'insecure_http' };
  }
  const hasSw =
    env?.hasServiceWorker ?? (typeof navigator !== 'undefined' && 'serviceWorker' in navigator);
  if (!hasSw) {
    return { supported: false, reason: 'no_service_worker' };
  }
  const hasPush =
    env?.hasPushManager ?? (typeof window !== 'undefined' && 'PushManager' in window);
  if (!hasPush) {
    return { supported: false, reason: 'no_push_manager' };
  }
  const hasNotif =
    env?.hasNotification ?? (typeof window !== 'undefined' && 'Notification' in window);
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

/** Registers `/sw.js` in secure web/PWA origins, detects waiting updates, and relays `CLIORA_NOTIFICATION_CLICK`. */
export function registerPwaServiceWorker(callbacks: {
  enabled: boolean;
  onUpdateAvailable: () => void;
  onNotificationClick: (route: DeepLinkRoute) => void;
}): PwaSwHandle {
  let waitingWorker: ServiceWorker | null = null;
  let reloading = false;
  let disposed = false;

  const onMessage = (event: MessageEvent) => {
    const data = event.data as { type?: string; route?: DeepLinkRoute } | null;
    if (data?.type === 'CLIORA_NOTIFICATION_CLICK' && data.route) {
      callbacks.onNotificationClick({
        hostId: data.route.hostId ?? null,
        sessionId: data.route.sessionId ?? null,
        sessionKind: data.route.sessionKind ?? null,
        kind: data.route.kind ?? null,
      });
    }
  };

  const onControllerChange = () => {
    if (reloading || disposed) return;
    reloading = true;
    window.location.reload();
  };

  if (
    callbacks.enabled &&
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    (window.isSecureContext ||
      window.location.protocol === 'https:' ||
      window.location.hostname === 'localhost' ||
      window.location.hostname === '127.0.0.1') &&
    (window.location.protocol === 'http:' || window.location.protocol === 'https:')
  ) {
    navigator.serviceWorker.addEventListener('message', onMessage);
    navigator.serviceWorker.addEventListener('controllerchange', onControllerChange);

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

/** Subscribes the browser PushManager using the host's VAPID public key (R9). */
export async function subscribeBrowserWebPush(vapidPublicKey: string): Promise<{
  endpoint: string;
  p256dh: string;
  auth: string;
}> {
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

  const registration = activeRegistration ?? (await navigator.serviceWorker.ready);
  let subscription = await registration.pushManager.getSubscription();
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
    });
  }

  const p256dh = arrayBufferToBase64Url(subscription.getKey('p256dh'));
  const auth = arrayBufferToBase64Url(subscription.getKey('auth'));
  if (!subscription.endpoint || !p256dh || !auth) {
    throw new Error('push_subscription_keys_missing');
  }
  return {
    endpoint: subscription.endpoint,
    p256dh,
    auth,
  };
}

/** Unsubscribes any active browser PushManager subscription and returns its endpoint if present. */
export async function unsubscribeBrowserWebPush(): Promise<string | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }
  try {
    const registration = activeRegistration ?? (await navigator.serviceWorker.getRegistration('/'));
    if (!registration?.pushManager) return null;
    const existing = await registration.pushManager.getSubscription();
    if (!existing) return null;
    const endpoint = existing.endpoint;
    await existing.unsubscribe();
    return endpoint;
  } catch {
    return null;
  }
}
