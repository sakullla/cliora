/* Cliora Mobile Companion PWA Service Worker (R7, R9)
 * - Caches static app shell assets only so offline cold launch opens cleanly.
 * - NEVER caches pairing tickets, short-code responses, #pair= fragments,
 *   /api/* calls, WebSockets, or decrypted transcript payloads.
 * - Handles desensitized Web Push (cliora-webpush-v1) & deep-link notificationclick
 *   with zero lock-screen blind allow/deny buttons.
 */

const SW_CACHE_PREFIX = 'cliora-pwa-shell-';
const SW_CACHE_VERSION = 'v1';
const SHELL_CACHE = `${SW_CACHE_PREFIX}${SW_CACHE_VERSION}`;

const PRECACHE_SHELL_URLS = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png',
];

const STATIC_ASSET_EXT_RE = /\.(?:js|mjs|css|png|svg|jpe?g|webp|ico|woff2?|wasm)$/i;
const SENSITIVE_QUERY_KEY_RE = /^(?:pair|ticket|token|secret|code|auth|key)$/i;

function isForbiddenCachePath(pathname) {
  const lower = pathname.toLowerCase();
  if (lower === '/sw.js') return true;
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
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) =>
        Promise.all(
          PRECACHE_SHELL_URLS.map((assetUrl) =>
            fetch(new Request(assetUrl, { cache: 'reload' }))
              .then((res) => {
                if (res && res.ok && res.type === 'basic') {
                  return cache.put(assetUrl, res.clone());
                }
                return undefined;
              })
              .catch(() => undefined),
          ),
        ),
      ),
  );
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

self.addEventListener('push', (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json() || {};
    } catch {
      try {
        const rawText = event.data.text();
        payload = rawText ? { body: rawText } : {};
      } catch {
        payload = {};
      }
    }
  }

  const hostId = String(payload.host_id || payload.hostId || '').trim();
  const hostName = String(payload.host_name || payload.hostName || '').trim();
  const sessionId = String(payload.session_id || payload.sessionId || '').trim();
  const sessionKind = String(payload.session_kind || payload.sessionKind || '').trim() || 'acp';
  const kind = String(payload.event_type || payload.kind || 'approval').trim();
  const title =
    String(payload.title || '').trim() ||
    (hostName ? `Cliora · ${hostName}` : 'Cliora');
  const body =
    String(payload.body || '').trim() ||
    (payload.session_title ? String(payload.session_title) : 'Session needs your attention');

  const url = sanitizeSameOriginDeepLink(
    payload.click_url || payload.url,
    hostId,
    sessionId,
    sessionKind,
    kind,
  );
  const tag = hostId && sessionId ? `cliora:${hostId}:${sessionId}` : `cliora:${kind}`;

  // Strictly desensitized notification: zero lock-screen blind allow/deny buttons (R9).
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      tag,
      renotify: true,
      data: {
        hostId,
        sessionId,
        sessionKind,
        kind,
        url,
      },
    }),
  );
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
