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
  reason:
    | 'ok'
    | 'native_app'
    | 'insecure_http'
    | 'ios_requires_homescreen'
    | 'no_service_worker'
    | 'no_push_manager'
    | 'no_notification_api';
};

export type DesensitizedPushEventKind =
  | 'approval'
  | 'answer'
  | 'failure'
  | 'completed'
  | 'secret_desktop_only'
  | 'attention';

const DESENSITIZED_PUSH_LABELS: Record<'zh' | 'en', Record<DesensitizedPushEventKind, string>> = {
  zh: {
    approval: '等待权限审批',
    answer: '等待表单 / 回答',
    failure: '任务执行失败',
    completed: '任务已完成',
    secret_desktop_only: '需回桌面端审批密钥',
    attention: '有待处理动态，请打开查看',
  },
  en: {
    approval: 'Waiting for approval',
    answer: 'Waiting for your answer',
    failure: 'Task failed',
    completed: 'Task completed',
    secret_desktop_only: 'Desktop secret approval required',
    attention: 'Open Cliora to review activity.',
  },
};

/**
 * Pure mirror of `public/sw.js` desensitized Web Push formatter (R7, R9, R12):
 * renders only sanitized `host_name` + closed-set `event_kind`, never mirroring untrusted
 * user-authored `title`, `body`, `session_title`, code snippets, or Prompt Secrets.
 */
export function formatDesensitizedPushNotification(
  payload: Record<string, unknown>,
  locale: 'zh' | 'en' = 'zh',
): { title: string; body: string; hostName: string; eventKind: DesensitizedPushEventKind } {
  const rawHostName = payload.host_name ?? payload.hostName;
  const cleanedHost =
    typeof rawHostName === 'string'
      ? rawHostName
          .replace(/\{\{cliora-secret:[^}]*\}\}/gi, '')
          .replace(/[\u0000-\u001f\u007f]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
      : '';
  const hostName = cleanedHost.length > 48 ? `${cleanedHost.slice(0, 47)}…` : cleanedHost;

  const rawCandidate = String(
    payload.event_kind ?? payload.eventKind ?? payload.event_type ?? payload.kind ?? '',
  )
    .trim()
    .toLowerCase();

  let eventKind: DesensitizedPushEventKind = 'attention';
  if (rawCandidate === 'secret_desktop_only') {
    eventKind = 'secret_desktop_only';
  } else if (
    rawCandidate === 'approval' ||
    rawCandidate === 'permission_required' ||
    rawCandidate === 'access_required'
  ) {
    eventKind = 'approval';
  } else if (rawCandidate === 'answer' || rawCandidate === 'elicitation_required') {
    eventKind = 'answer';
  } else if (
    rawCandidate === 'failure' ||
    rawCandidate === 'task_failed' ||
    rawCandidate === 'error'
  ) {
    eventKind = 'failure';
  } else if (rawCandidate === 'completed' || rawCandidate === 'task_completed') {
    eventKind = 'completed';
  }

  const labels = DESENSITIZED_PUSH_LABELS[locale] ?? DESENSITIZED_PUSH_LABELS.en;
  return {
    title: hostName ? `Cliora · ${hostName}` : 'Cliora',
    body: labels[eventKind],
    hostName,
    eventKind,
  };
}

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

/** Registers `/sw.js` in secure web/PWA origins, detects waiting updates, and relays `CLIORA_NOTIFICATION_CLICK`. */
export function registerPwaServiceWorker(callbacks: {
  enabled: boolean;
  onUpdateAvailable: () => void;
  onNotificationClick: (route: DeepLinkRoute) => void;
}): PwaSwHandle {
  let waitingWorker: ServiceWorker | null = null;
  let controller: ServiceWorker | null = null;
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
    const previous = controller;
    controller = navigator.serviceWorker.controller;
    // clients.claim() also fires on first install. The launch fragment may
    // already have been consumed and must survive the first claim.
    if (!previous || !controller || controller === previous) return;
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
    (window.location.protocol === 'http:' || window.location.protocol === 'https:') &&
    !isNativeTauriOrigin(window.location.protocol, window.location.hostname)
  ) {
    controller = navigator.serviceWorker.controller;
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

  const registration = activeRegistration ?? (await navigator.serviceWorker.ready);
  let subscription = await registration.pushManager.getSubscription();
  if (subscription && subscriptionKey(subscription) !== vapidPublicKey.replace(/=+$/, '')) {
    if (!(await subscription.unsubscribe())) throw new Error('push_unsubscribe_failed');
    subscription = null;
  }
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
    });
  }

  return pushRegistration(subscription);
}

async function browserPushSubscription(): Promise<PushSubscription | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  const registration = activeRegistration ?? (await navigator.serviceWorker.getRegistration('/'));
  return (await registration?.pushManager?.getSubscription()) ?? null;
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
  if (!(await existing.unsubscribe())) throw new Error('push_unsubscribe_failed');
  return ended;
}
