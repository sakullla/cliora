/* Cliora Mobile Companion PWA Service Worker (R7, R9)
 * - Caches static app shell assets only so offline cold launch opens cleanly.
 * - NEVER caches pairing tickets, short-code responses, #pair= fragments,
 *   /api/* calls, WebSockets, or decrypted transcript payloads.
 * - Handles desensitized Web Push (cliora-webpush-v1) & deep-link notificationclick
 *   with zero lock-screen blind allow/deny buttons.
 */

const SW_CACHE_PREFIX = 'cliora-pwa-shell-';
const SW_CACHE_VERSION = self.__CLIORA_SHELL?.version || 'dev';
const SHELL_CACHE = `${SW_CACHE_PREFIX}${SW_CACHE_VERSION}`;
const PUSH_META_CACHE = 'cliora-pwa-meta-v1';
const PUSH_RESYNC_MARKER_URL = '/__cliora_push_resync_pending';
/** There while the person wants session names in notifications. Written by the page. */
const PUSH_SESSION_NAMES_URL = '/__cliora_push_session_names';

const PRECACHE_SHELL_URLS = [
  ...(self.__CLIORA_SHELL?.assets || []),
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
];

const STATIC_ASSET_EXT_RE = /\.(?:js|mjs|css|png|svg|jpe?g|webp|ico|woff2?|wasm)$/i;
const SENSITIVE_QUERY_KEY_RE = /^(?:pair|ticket|token|secret|code|auth|key|share_title|share_text|share_url)$/i;

function isForbiddenCachePath(pathname) {
  const lower = pathname.toLowerCase();
  if (lower === '/sw.js') return true;
  if (lower === PUSH_RESYNC_MARKER_URL || lower === PUSH_SESSION_NAMES_URL) return true;
  if (lower === '/ws' || lower.startsWith('/ws/')) return true;
  if (lower === '/api' || lower.startsWith('/api/')) return true;
  if (lower.includes('pair-code') || lower.includes('pair_code')) return true;
  return false;
}

function hasSensitiveParams(url) {
  if (url.hash && /pair=|ticket=|token=|secret=/i.test(url.hash)) {
    return true;
  }
  for (const [key] of url.searchParams.entries()) {
    if (SENSITIVE_QUERY_KEY_RE.test(key)) {
      return true;
    }
  }
  return false;
}

function isCacheableStaticAssetUrl(url) {
  if (url.origin !== self.location.origin) return false;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (isForbiddenCachePath(url.pathname)) return false;
  if (hasSensitiveParams(url)) return false;
  if (url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/manifest.webmanifest') {
    return true;
  }
  if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/icons/')) {
    return true;
  }
  return STATIC_ASSET_EXT_RE.test(url.pathname);
}

function sanitizeSameOriginDeepLink(rawClickUrl, hostId, sessionId, sessionKind, kind) {
  const params = new URLSearchParams();
  if (hostId) params.set('hostId', String(hostId));
  if (sessionId) params.set('sessionId', String(sessionId));
  if (sessionKind) params.set('sessionKind', String(sessionKind));
  if (kind) params.set('kind', String(kind));

  if (typeof rawClickUrl === 'string' && rawClickUrl.trim()) {
    try {
      const parsed = new URL(rawClickUrl, self.location.origin);
      if (parsed.origin === self.location.origin && !hasSensitiveParams(parsed)) {
        return `${parsed.pathname}${parsed.search}`;
      }
    } catch {
      // Fall through to safe constructed deep link
    }
  }

  const query = params.toString();
  return query ? `/?${query}` : '/';
}

self.addEventListener('install', (event) => {
  // A partial update must not take over from a working offline installation.
  const shell = PRECACHE_SHELL_URLS.map((url) =>
    new Request(url, { cache: 'reload', mode: 'same-origin', credentials: 'omit', redirect: 'error' }));
  event.waitUntil(caches.open(SHELL_CACHE).then((cache) => cache.addAll(shell)));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(SW_CACHE_PREFIX) && key !== SHELL_CACHE)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (data && typeof data === 'object' && data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (!request || request.method !== 'GET') {
    return;
  }
  if (request.headers && request.headers.has('authorization')) {
    return;
  }

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  if (url.origin !== self.location.origin) {
    return;
  }
  if (isForbiddenCachePath(url.pathname)) {
    return;
  }

  // Navigation requests: network-first, cache canonical `/index.html` shell only (never sensitive URLs).
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (
            response &&
            response.ok &&
            response.type === 'basic' &&
            !hasSensitiveParams(url)
          ) {
            const contentType = (response.headers.get('content-type') || '').toLowerCase();
            if (contentType.includes('text/html')) {
              const copy = response.clone();
              caches
                .open(SHELL_CACHE)
                .then((cache) => cache.put('/index.html', copy))
                .catch(() => undefined);
            }
          }
          return response;
        })
        .catch(() =>
          caches.open(SHELL_CACHE).then(async (cache) => {
            const cachedIndex = await cache.match('/index.html');
            if (cachedIndex) return cachedIndex;
            const cachedRoot = await cache.match('/');
            if (cachedRoot) return cachedRoot;
            return new Response('Offline', {
              status: 503,
              headers: { 'Content-Type': 'text/plain; charset=utf-8' },
            });
          }),
        ),
    );
    return;
  }

  if (!isCacheableStaticAssetUrl(url)) {
    return;
  }

  // Immutable hashed Vite bundles under `/assets/`: cache-first for instant offline launch.
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.open(SHELL_CACHE).then(async (cache) => {
        const cached = await cache.match(request);
        if (cached) return cached;
        const response = await fetch(request);
        if (response && response.ok && response.type === 'basic') {
          cache.put(request, response.clone()).catch(() => undefined);
        }
        return response;
      }),
    );
    return;
  }

  // Other shell static files (`/manifest.webmanifest`, `/icons/*`): network-first with cache fallback.
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response && response.ok && response.type === 'basic') {
          const copy = response.clone();
          caches
            .open(SHELL_CACHE)
            .then((cache) => cache.put(request, copy))
            .catch(() => undefined);
        }
        return response;
      })
      .catch(() =>
        caches.open(SHELL_CACHE).then((cache) => cache.match(request)).then((hit) => {
          if (hit) return hit;
          return new Response('', { status: 504 });
        }),
      ),
  );
});

const DESENSITIZED_PUSH_LABELS = {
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

/** The same cleaning for the name of a computer and of a session. */
function sanitizePushName(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/\{\{cliora-secret:[^}]*\}\}/gi, '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > 48 ? `${cleaned.slice(0, 47)}…` : cleaned;
}

async function sessionNamesWanted() {
  try {
    const meta = await caches.open(PUSH_META_CACHE);
    return Boolean(await meta.match(PUSH_SESSION_NAMES_URL));
  } catch {
    return false;
  }
}

function normalizePushEventKind(rawEventKind, rawEventType) {
  const candidate = String(rawEventKind || rawEventType || '').trim().toLowerCase();
  if (candidate === 'secret_desktop_only') return 'secret_desktop_only';
  if (candidate === 'approval' || candidate === 'permission_required' || candidate === 'access_required') {
    return 'approval';
  }
  if (candidate === 'answer' || candidate === 'elicitation_required') return 'answer';
  if (candidate === 'failure' || candidate === 'task_failed' || candidate === 'error') return 'failure';
  if (candidate === 'completed' || candidate === 'task_completed') return 'completed';
  return 'attention';
}

self.addEventListener('push', (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json() || {};
    } catch {
      payload = {};
    }
  }

  const hostId = String(payload.host_id || payload.hostId || '').trim();
  const hostName = sanitizePushName(payload.host_name || payload.hostName || '');
  const sessionId = String(payload.session_id || payload.sessionId || '').trim();
  const sessionKind = String(payload.session_kind || payload.sessionKind || '').trim() || 'acp';
  const rawEventType = String(payload.event_type || payload.kind || '').trim();
  const eventKind = normalizePushEventKind(payload.event_kind || payload.eventKind, rawEventType);
  const kind = rawEventType || eventKind;

  // Strictly desensitized lock-screen copy: only sanitized host_name + closed-set event_kind, and the sanitized
  // session name where the person chose to see it. Never mirror arbitrary title/body/code/secrets onto the lock screen (R7, R9, R12).
  const isZh = typeof self.navigator !== 'undefined' && String(self.navigator.language || '').toLowerCase().startsWith('zh');
  const labels = isZh ? DESENSITIZED_PUSH_LABELS.zh : DESENSITIZED_PUSH_LABELS.en;
  const title = hostName ? `Cliora · ${hostName}` : 'Cliora';
  const label = labels[eventKind] || labels.attention;
  // A desktop that names no session_kind predates the choice and may send a project here.
  const sessionName = payload.session_kind ? sanitizePushName(payload.session_title) : '';

  const url = sanitizeSameOriginDeepLink(
    payload.click_url || payload.url,
    hostId,
    sessionId,
    sessionKind,
    kind,
  );
  const tag = hostId && sessionId ? `cliora:${hostId}:${sessionId}` : `cliora:${eventKind}`;

  // Strictly desensitized notification: zero lock-screen blind allow/deny buttons (R9).
  event.waitUntil((async () => {
    const body = sessionName && await sessionNamesWanted() ? `${label} · ${sessionName}` : label;
    await self.registration.showNotification(title, {
      body,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      tag,
      renotify: true,
      data: {
        hostId,
        hostName,
        sessionId,
        sessionKind,
        kind,
        eventKind,
        url,
      },
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = (event.notification && event.notification.data) || {};
  const hostId = String(data.hostId || data.host_id || '').trim();
  const sessionId = String(data.sessionId || data.session_id || '').trim();
  const sessionKind = String(data.sessionKind || data.session_kind || '').trim() || null;
  const kind = String(data.kind || data.event_type || 'approval').trim();
  const targetUrl = sanitizeSameOriginDeepLink(data.url, hostId, sessionId, sessionKind, kind);

  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then(async (clientList) => {
        for (const client of clientList) {
          if (client && 'focus' in client) {
            try {
              const clientOrigin = new URL(client.url).origin;
              if (clientOrigin === self.location.origin) {
                await client.focus();
                client.postMessage({
                  type: 'CLIORA_NOTIFICATION_CLICK',
                  route: {
                    hostId,
                    sessionId: sessionId || null,
                    sessionKind,
                    kind,
                  },
                });
                return;
              }
            } catch {
              // continue checking other clients
            }
          }
        }
        if (self.clients.openWindow) {
          await self.clients.openWindow(targetUrl);
        }
      }),
  );
});

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    (async () => {
      let nextSub = event.newSubscription || null;
      if (!nextSub && self.registration && self.registration.pushManager) {
        try {
          const appKey = event.oldSubscription && event.oldSubscription.options
            ? event.oldSubscription.options.applicationServerKey
            : null;
          if (appKey && typeof self.registration.pushManager.subscribe === 'function') {
            nextSub = await self.registration.pushManager.subscribe({
              userVisibleOnly: true,
              applicationServerKey: appKey,
            });
          } else if (typeof self.registration.pushManager.getSubscription === 'function') {
            nextSub = await self.registration.pushManager.getSubscription();
          }
        } catch {
          nextSub = null;
        }
      }

      const changedAt = Date.now();
      const resubscribed = Boolean(nextSub && nextSub.endpoint);

      // Persist a non-sensitive pending-sync marker so the next foreground open reconciles with desktop.
      try {
        if (typeof caches !== 'undefined' && caches && typeof caches.open === 'function') {
          const meta = await caches.open(PUSH_META_CACHE);
          await meta.put(
            PUSH_RESYNC_MARKER_URL,
            new Response(
              JSON.stringify({ pending: true, resubscribed, changedAt }),
              { headers: { 'Content-Type': 'application/json; charset=utf-8' } },
            ),
          );
        }
      } catch {
        // ignore restricted cache storage
      }

      try {
        if (self.clients && typeof self.clients.matchAll === 'function') {
          const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
          for (const client of clientList) {
            try {
              const clientOrigin = new URL(client.url).origin;
              if (clientOrigin === self.location.origin && typeof client.postMessage === 'function') {
                client.postMessage({
                  type: 'CLIORA_PUSH_SUBSCRIPTION_CHANGED',
                  resubscribed,
                  changedAt,
                });
              }
            } catch {
              // ignore individual client postMessage failures
            }
          }
        }
      } catch {
        // ignore client enumeration errors
      }
    })(),
  );
});
