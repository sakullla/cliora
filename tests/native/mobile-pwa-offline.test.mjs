import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

import { triggerHaptic } from '../../mobile-app/src/lib/haptics.ts';
import { purgeHostLocalData } from '../../mobile-app/src/lib/hostLocalCleanup.ts';
import { MobileSessionStore } from '../../mobile-app/src/lib/mobileSessionStore.ts';
import {
  clearAllOfflineSessionCaches,
  clearHostOfflineSessionCache,
  getOfflineSessionCacheStats,
  isOfflineSessionCacheEnabled,
  loadOfflineHostCache,
  MAX_OFFLINE_HYDRATED_SNAPSHOTS,
  MAX_OFFLINE_TIMELINE_TAIL,
  OFFLINE_CACHE_HOST_PREFIX,
  sanitizeSnapshotForOfflineCache,
  sanitizeTextForOfflineCache,
  saveOfflineAcpSnapshot,
  saveOfflineWorkbenchSummary,
  setOfflineSessionCacheEnabled,
} from '../../mobile-app/src/lib/offlineSessionCache.ts';
import {
  clearPushResyncPending,
  consumeWindowLaunchParams,
  markPushResyncPending,
  parseLaunchParams,
  readPushResyncPending,
} from '../../mobile-app/src/lib/pwaServiceWorker.ts';
import {
  createScreenWakeLockController,
  getWakeLockPreference,
  isWakeLockSupported,
  setWakeLockPreference,
} from '../../mobile-app/src/lib/wakeLock.ts';
import { WebCompanionEngine } from '../../mobile-app/src/lib/webEngine/engine.ts';
import { saveSessionDraft } from '../../mobile-app/src/models/companionModels.ts';
import { saveUnsavedNote } from '../../mobile-app/src/components/changes/useNoteDraft.ts';

function createMemoryStorage() {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    key(index) {
      return Array.from(map.keys())[index] ?? null;
    },
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
    keys() {
      return Array.from(map.keys());
    },
  };
}

function makeSnapshot(id, overrides = {}) {
  return {
    id,
    toolId: 'claude_code',
    projectId: 'proj-1',
    directory: '/srv/project/cliora',
    mode: 'normal',
    interaction: 'acp',
    state: 'ready',
    nativeSessionId: null,
    resume: 'none',
    authError: null,
    timeline: [
      {
        kind: 'message',
        id: `${id}-m1`,
        role: 'user',
        text: 'Check auth flow',
        truncated: false,
        turnId: 't1',
        subagent: null,
      },
      {
        kind: 'message',
        id: `${id}-m2`,
        role: 'agent',
        text: 'Auth checks look healthy.',
        truncated: false,
        turnId: 't1',
        subagent: null,
      },
    ],
    plan: [],
    plans: [],
    pending: [],
    grants: [],
    terminals: [],
    omittedTerminalIds: [],
    queue: { items: [], paused: false, error: '' },
    suggestions: [],
    autoApprove: false,
    autoApproveToggle: true,
    commands: [],
    config: { modes: null, options: [], models: null },
    info: { title: `Session ${id}`, updatedAt: '2026-12-28T10:00:00.000Z', usage: null },
    agent: {
      protocolVersion: 1,
      agentInfo: null,
      promptCapabilities: { image: false, audio: false, embeddedContext: false },
      sessionCapabilities: { list: false, resume: false, delete: false, close: false, fork: true },
      loadSession: false,
      authMethods: [],
      systemPrompt: { append: false, override: false },
      logout: false,
    },
    connection: {
      preference: 'auto',
      requested: 1,
      version: 1,
      generation: 1,
      transport: 'stdio',
      target: 'local',
      downgrade: null,
      limits: [],
    },
    foreground: {
      state: 'idle',
      stopReason: null,
      insertion: { state: 'none', messageId: null, idempotencyKey: null },
    },
    background: { known: false, items: [] },
    media: [],
    diagnostics: [],
    lastTurnReason: '',
    endReason: '',
    services: { kind: 'local', fs: true, terminal: true, files: true, reason: null },
    transport: {
      kind: 'stdio',
      target: 'local',
      name: null,
      host: null,
      scheme: null,
      secure: null,
      auth: 'none',
      generation: 1,
      phase: 'ready',
      error: null,
    },
    seq: 5,
    customTitle: null,
    archived: false,
    permissionProfile: 'manual',
    permissionProfileLocked: false,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// R8: Service Worker pushsubscriptionchange & share_target cache exclusion
// ---------------------------------------------------------------------------

test('R8: sw.js pushsubscriptionchange auto-resubscribes, marks pending sync without secrets, and notifies clients', async () => {
  const source = readFileSync(new URL('../../mobile-app/public/sw.js', import.meta.url), 'utf8');
  const origin = 'https://studio.example';
  const listeners = {};
  const metaStore = new Map();
  const shellStore = [];
  const subscribeCalls = [];
  const postedMessages = [];

  const caches = {
    open: async (name) => {
      if (name === 'cliora-pwa-meta-v1') {
        return {
          put: async (key, resp) => {
            metaStore.set(key, await resp.text());
          },
          match: async (key) => (metaStore.has(key) ? new Response(metaStore.get(key)) : undefined),
        };
      }
      return {
        match: async () => undefined,
        put: async (req) => {
          shellStore.push(typeof req === 'string' ? req : req.url);
        },
      };
    },
  };

  const self = {
    location: new URL(origin),
    navigator: { language: 'zh-CN' },
    registration: {
      pushManager: {
        subscribe: async (opts) => {
          subscribeCalls.push(opts);
          return { endpoint: 'https://push.example/rotated-2' };
        },
      },
      showNotification: async () => {},
    },
    clients: {
      matchAll: async () => [
        {
          url: `${origin}/`,
          postMessage: (msg) => postedMessages.push(msg),
        },
        {
          url: 'https://evil.example/',
          postMessage: (msg) => postedMessages.push({ evil: true, msg }),
        },
      ],
    },
    addEventListener: (type, fn) => {
      listeners[type] = fn;
    },
  };

  const page = () => {
    const response = new Response('<html />', { headers: { 'content-type': 'text/html' } });
    Object.defineProperty(response, 'type', { value: 'basic' });
    response.clone = page;
    return response;
  };

  vm.runInNewContext(source, {
    self,
    URL,
    URLSearchParams,
    Response,
    Headers,
    caches,
    fetch: async () => page(),
  });

  assert.equal(typeof listeners.pushsubscriptionchange, 'function');
  const keyBuf = new Uint8Array([4, 1, 2, 3]).buffer;
  let waitPromise;
  listeners.pushsubscriptionchange({
    oldSubscription: { endpoint: 'https://push.example/old-1', options: { applicationServerKey: keyBuf } },
    newSubscription: null,
    waitUntil: (p) => {
      waitPromise = p;
    },
  });
  await waitPromise;

  assert.equal(subscribeCalls.length, 1);
  assert.equal(subscribeCalls[0].userVisibleOnly, true);
  assert.equal(subscribeCalls[0].applicationServerKey, keyBuf);

  assert.equal(postedMessages.length, 1);
  assert.equal(postedMessages[0].type, 'CLIORA_PUSH_SUBSCRIPTION_CHANGED');
  assert.equal(postedMessages[0].resubscribed, true);
  assert.doesNotMatch(JSON.stringify(postedMessages[0]), /rotated-2|old-1/);

  const markerRaw = metaStore.get('/__cliora_push_resync_pending');
  assert.ok(markerRaw, 'Pending resync marker must be persisted in meta cache');
  const marker = JSON.parse(markerRaw);
  assert.equal(marker.pending, true);
  assert.equal(marker.resubscribed, true);
  assert.doesNotMatch(markerRaw, /rotated-2|old-1/);

  // Navigation with share_target params must never be cached into shell cache
  let navResponse;
  listeners.fetch({
    request: {
      url: `${origin}/?share_title=Note&share_text=sensitive+snippet&share_url=https://example.com`,
      method: 'GET',
      mode: 'navigate',
      headers: new Headers(),
    },
    respondWith: (p) => {
      navResponse = p;
    },
  });
  await navResponse;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(shellStore, []);
});

// ---------------------------------------------------------------------------
// R8: PWA manifest shortcuts & share_target parsing/scrubbing
// ---------------------------------------------------------------------------

test('R8: parseLaunchParams and consumeWindowLaunchParams sanitize shortcuts and share_target safely', () => {
  assert.deepEqual(parseLaunchParams('?action=new'), { action: 'new', shareText: null });
  assert.deepEqual(parseLaunchParams('?action=search'), { action: 'search', shareText: null });
  assert.equal(parseLaunchParams('?action=evil'), null);

  const shared = parseLaunchParams(
    '?share_title=Bug+Report&share_text=Line+1%00%07Line+2&share_url=https%3A%2F%2Fexample.com%2Fissue%2F1',
  );
  assert.deepEqual(shared, {
    action: null,
    shareText: 'Bug Report\nLine 1  Line 2\nhttps://example.com/issue/1',
  });

  // Dangerous URL schemes in share_url are strictly stripped
  const xss = parseLaunchParams('?share_url=javascript:alert(1)&share_text=safe+body');
  assert.deepEqual(xss, { action: null, shareText: 'safe body' });
  assert.equal(parseLaunchParams('?share_url=file:///etc/passwd'), null);
  assert.equal(parseLaunchParams('?share_url=data:text/html,hi'), null);

  // consumeWindowLaunchParams removes query params cleanly while preserving hash/unrelated params
  const prevWindow = globalThis.window;
  let replacedUrl = null;
  globalThis.window = {
    location: {
      href: 'https://studio.example/?action=new&share_text=hello&keep=1#anchor',
      search: '?action=new&share_text=hello&keep=1',
    },
    history: {
      replaceState(_state, _title, url) {
        replacedUrl = url;
      },
    },
  };
  try {
    const consumed = consumeWindowLaunchParams();
    assert.deepEqual(consumed, { action: 'new', shareText: 'hello' });
    assert.equal(replacedUrl, '/?keep=1#anchor');
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test('R8: push resync pending marker round-trips and clears across storage and Cache API', async () => {
  const prevStorage = globalThis.localStorage;
  const prevCaches = globalThis.caches;
  const mem = createMemoryStorage();
  const cacheMap = new Map();
  globalThis.localStorage = mem;
  globalThis.caches = {
    open: async () => ({
      match: async (k) => (cacheMap.has(k) ? new Response(cacheMap.get(k)) : undefined),
      delete: async (k) => cacheMap.delete(k),
    }),
  };
  try {
    assert.equal(await readPushResyncPending(), null);
    markPushResyncPending({ resubscribed: true, changedAt: 1000 });
    assert.deepEqual(await readPushResyncPending(), { pending: true, resubscribed: true, changedAt: 1000 });

    // Newer SW cache marker wins over older localStorage marker
    cacheMap.set('/__cliora_push_resync_pending', JSON.stringify({ pending: true, resubscribed: false, changedAt: 2000 }));
    assert.deepEqual(await readPushResyncPending(), { pending: true, resubscribed: false, changedAt: 2000 });

    await clearPushResyncPending();
    assert.equal(await readPushResyncPending(), null);
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
    if (prevCaches === undefined) delete globalThis.caches;
    else globalThis.caches = prevCaches;
  }
});

// ---------------------------------------------------------------------------
// R8: Haptics & Screen Wake Lock
// ---------------------------------------------------------------------------

test('R8: triggerHaptic respects prefers-reduced-motion and degrades silently without vibrate', () => {
  const calls = [];
  assert.equal(triggerHaptic('confirm', { prefersReducedMotion: false, vibrate: (p) => { calls.push(p); return true; } }), true);
  assert.equal(triggerHaptic('light', { prefersReducedMotion: false, vibrate: (p) => { calls.push(p); return true; } }), true);
  assert.equal(calls.length, 2);

  // Reduced motion suppresses all haptic output
  assert.equal(triggerHaptic('warning', { prefersReducedMotion: true, vibrate: (p) => { calls.push(p); return true; } }), false);
  assert.equal(calls.length, 2);

  // Missing or throwing vibrate degrades silently
  assert.equal(triggerHaptic('medium', { prefersReducedMotion: false, vibrate: null }), false);
  assert.equal(triggerHaptic('medium', { prefersReducedMotion: false, vibrate: () => { throw new Error('blocked'); } }), false);
});

test('R8: Screen Wake Lock preference defaults off and controller manages visibility lifecycle safely', async () => {
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = createMemoryStorage();
  try {
    assert.equal(getWakeLockPreference(), false);
    setWakeLockPreference(true);
    assert.equal(getWakeLockPreference(), true);
    setWakeLockPreference(false);
    assert.equal(getWakeLockPreference(), false);
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }

  assert.equal(isWakeLockSupported({}), false);

  let requests = 0;
  let releases = 0;
  const docListeners = new Set();
  const fakeDoc = {
    visibilityState: 'visible',
    addEventListener: (_t, fn) => docListeners.add(fn),
    removeEventListener: (_t, fn) => docListeners.delete(fn),
  };
  const fakeNav = {
    wakeLock: {
      request: async () => {
        requests += 1;
        const sentinel = {
          released: false,
          release: async () => {
            if (!sentinel.released) {
              sentinel.released = true;
              releases += 1;
            }
          },
          addEventListener() {},
          removeEventListener() {},
        };
        return sentinel;
      },
    },
  };
  assert.equal(isWakeLockSupported(fakeNav), true);

  const ctrl = createScreenWakeLockController({ navigator: fakeNav, document: fakeDoc });
  await ctrl.sync(true);
  assert.equal(requests, 1);
  assert.equal(ctrl.isHeld(), true);

  // Backgrounding releases automatically
  fakeDoc.visibilityState = 'hidden';
  for (const fn of docListeners) fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(releases, 1);
  assert.equal(ctrl.isHeld(), false);

  // Returning to foreground re-acquires automatically
  fakeDoc.visibilityState = 'visible';
  for (const fn of docListeners) fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(requests, 2);
  assert.equal(ctrl.isHeld(), true);

  // Dispose releases and unregisters listener
  await ctrl.dispose();
  assert.equal(releases, 2);
  assert.equal(docListeners.size, 0);

  // Unsupported / rejecting environment never throws
  const failingCtrl = createScreenWakeLockController({
    navigator: { wakeLock: { request: async () => { throw new Error('low battery'); } } },
    document: fakeDoc,
  });
  await failingCtrl.sync(true);
  assert.equal(failingCtrl.isHeld(), false);
  await failingCtrl.dispose();
});

// ---------------------------------------------------------------------------
// R9: Offline read-only session snapshot cache sanitization, LRU, hydration, cleanup
// ---------------------------------------------------------------------------

test('R9: sanitizeTextForOfflineCache and sanitizeSnapshotForOfflineCache strip secrets, credentials, and media binaries', () => {
  const dirtyText = [
    'Use {{cliora-secret:prod-api-key}} with Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
    'Authorization: Basic dXNlcjpzZWNyZXRwYXNz',
    'relay_token=super_secret_token_999',
    'OPENAI_API_KEY=sk-live-openai-secret-999',
    '{"api_key": "sk-json-secret-888", "password": "my secret phrase"}',
    'cliora-pair://v2/secret-ticket-xyz',
    '-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0\n-----END PRIVATE KEY-----',
    '-----BEGIN RSA PRIVATE KEY-----\nTRUNCATED_KEY_BODY_SECRET',
    'inline img: data:image/png;base64,' + 'A'.repeat(64),
  ].join('\n');

  const clean = sanitizeTextForOfflineCache(dirtyText);
  assert.doesNotMatch(
    clean,
    /prod-api-key|eyJhbGci|dXNlcjpzZWNyZXRwYXNz|super_secret_token_999|sk-live-openai-secret-999|sk-json-secret-888|my secret phrase|secret-ticket-xyz|MIIBVQIBADAN|TRUNCATED_KEY_BODY_SECRET|AAAA{16}/,
  );
  assert.ok(clean.includes('[secret]'));
  assert.ok(clean.includes('[redacted-private-key]'));
  assert.ok(clean.includes('[media-omitted-offline]'));

  const longTimeline = Array.from({ length: 120 }, (_, i) => ({
    kind: 'message',
    id: `m-${i}`,
    role: i % 2 === 0 ? 'user' : 'agent',
    text: i === 119 ? 'Final conclusion with {{cliora-secret:db-pass}}' : `Turn ${i}`,
    truncated: false,
    turnId: `t-${i}`,
    subagent: null,
  }));

  const rawSnap = makeSnapshot('acp-sec', {
    authError: 'Bearer secret-auth-error-token',
    timeline: longTimeline,
    media: [{ id: 'img-1', mimeType: 'image/png', sizeBytes: 50000 }],
    diagnostics: [{ level: 'error', message: 'internal trace' }],
    transport: {
      kind: 'stdio',
      target: 'local',
      name: null,
      host: null,
      scheme: null,
      secure: null,
      auth: 'bearer',
      generation: 1,
      phase: 'ready',
      error: 'token leak',
    },
  });

  const sanitized = sanitizeSnapshotForOfflineCache(rawSnap);
  assert.equal(sanitized.timeline.length, MAX_OFFLINE_TIMELINE_TAIL);
  assert.equal(sanitized.timeline.at(-1).id, 'm-119');
  assert.doesNotMatch(sanitized.timeline.at(-1).text, /db-pass/);
  assert.deepEqual(sanitized.media, []);
  assert.deepEqual(sanitized.diagnostics, []);
  assert.equal(sanitized.authError, null);
  assert.equal(sanitized.transport.auth, 'none');
  assert.equal(sanitized.transport.error, null);
});

test('R9: sanitizeSnapshotForOfflineCache scrubs access.diff, notice, compaction, plan/plans, subagent.plan, elicitation.detail, and terminals.command', () => {
  const secretPem = '-----BEGIN EC PRIVATE KEY-----\nSECRET_PEM_BODY_12345\n-----END EC PRIVATE KEY-----';
  const rawSnap = makeSnapshot('acp-all-fields', {
    plan: [
      {
        content: 'Deploy with Bearer top_secret_plan_bearer_12345 and {{cliora-secret:plan-key}}',
        priority: 'high',
        status: 'in_progress',
      },
    ],
    plans: [
      {
        id: 'top-plan-1',
        planId: 'p1',
        entries: [{ content: 'Set OPENAI_API_KEY=sk-top-plan-9999', priority: 'medium', status: 'pending' }],
        markdown: `### Plan\n${secretPem}\n${'p'.repeat(5000)}`,
        turnId: 't1',
        subagent: null,
      },
    ],
    terminals: [
      {
        terminalId: 'term-1',
        command: 'curl -H "Authorization: Bearer curl_bearer_secret_987654" -u a:b --data "password=term_cmd_pass" https://api.example',
        cwd: '/srv/app',
        output: 'API_KEY=term_out_secret_1111',
        truncated: false,
        exitStatus: null,
        released: false,
        subagent: null,
        agentOwned: false,
        cancel: true,
      },
    ],
    timeline: [
      {
        kind: 'access',
        id: 'acc-1',
        accessKind: 'write',
        path: '/etc/app/.env',
        detail: 'write .env with password=acc_detail_secret',
        decision: 'allowed_once',
        requestId: null,
        diff: {
          path: '/etc/app/.env',
          oldText: 'STRIPE_SECRET_KEY=sk_old_diff_secret_111\n{{cliora-secret:old-env-secret}}',
          newText: `DATABASE_PASSWORD=new_diff_secret_222\n${secretPem}\n${'d'.repeat(3000)}`,
          truncated: false,
          previousOmitted: false,
        },
        turnId: 't1',
        subagent: null,
        userPath: null,
      },
      {
        kind: 'notice',
        id: 'not-1',
        level: 'warning',
        code: 'custom',
        text: 'Notice leaked Bearer notice_bearer_secret_444 and {{cliora-secret:notice-secret}}',
        turnId: 't1',
        source: 'agent',
        subagent: null,
        rule: {
          ruleId: 'r1',
          toolKind: 'execute',
          commandPrefix: 'curl Bearer rule_secret_555555555',
          label: 'password=rule_label_secret',
        },
        profile: {
          profile: 'workspace_safe',
          reasonCode: 'ok',
          toolKind: 'execute',
          target: 'relay_token=profile_target_secret',
          summary: 'client_secret=profile_summary_secret',
        },
      },
      {
        kind: 'compaction',
        id: 'cmp-1',
        compactionId: 'c1',
        status: 'completed',
        summary: `Compacted summary with access_token=compaction_secret_666 and {{cliora-secret:cmp-sec}} ${'c'.repeat(5000)}`,
        truncated: false,
        progress: 100,
        turnId: 't1',
        subagent: null,
      },
      {
        kind: 'plan',
        id: 'pln-1',
        planId: 'p-tl-1',
        entries: [
          {
            content: 'Timeline plan step with refresh_token=tl_plan_secret_777',
            priority: 'high',
            status: 'pending',
          },
        ],
        markdown: 'Markdown plan with Bearer tl_plan_bearer_secret_888',
        turnId: 't1',
        subagent: null,
      },
      {
        kind: 'subagent',
        id: 'sub-1',
        sessionId: 'child-1',
        parent: null,
        title: 'Child',
        description: 'Child desc',
        state: 'running',
        stopReason: null,
        summary: 'Child summary',
        cwd: '/srv/app',
        additionalDirectories: null,
        capabilities: [],
        plan: [
          {
            content: 'Subagent step with private_key=subagent_plan_secret_999',
            priority: 'low',
            status: 'pending',
          },
        ],
        config: [{ id: 'cfg', name: 'k', description: 'password=sub_cfg_secret', category: null, type: 'select', currentValue: 'x', options: [] }],
        usage: null,
        turnId: 't1',
      },
      {
        kind: 'elicitation',
        id: 'el-1',
        mode: 'url',
        message: 'Confirm login',
        requestedSchema: {
          type: 'object',
          properties: {
            token: {
              type: 'string',
              title: 'API key',
              description: 'Example api_key=schema_desc_secret_000',
              default: 'schema_default_secret_value',
            },
          },
        },
        toolCallId: null,
        elicitationId: 'eid-1',
        url: 'https://login.example/oauth?code=secret',
        site: 'login.example',
        detail: 'Failed opening URL with Bearer elicitation_detail_secret_1234 and {{cliora-secret:el-sec}}',
        decision: 'open_failed',
        requestId: null,
        turnId: 't1',
        subagent: null,
      },
    ],
  });

  const sanitized = sanitizeSnapshotForOfflineCache(rawSnap);
  const serialized = JSON.stringify(sanitized);

  const leakedSecrets = [
    'top_secret_plan_bearer_12345',
    'plan-key',
    'sk-top-plan-9999',
    'SECRET_PEM_BODY_12345',
    'curl_bearer_secret_987654',
    'term_cmd_pass',
    'term_out_secret_1111',
    'acc_detail_secret',
    'sk_old_diff_secret_111',
    'old-env-secret',
    'new_diff_secret_222',
    'notice_bearer_secret_444',
    'notice-secret',
    'rule_secret_555555555',
    'rule_label_secret',
    'profile_target_secret',
    'profile_summary_secret',
    'compaction_secret_666',
    'cmp-sec',
    'tl_plan_secret_777',
    'tl_plan_bearer_secret_888',
    'subagent_plan_secret_999',
    'sub_cfg_secret',
    'schema_desc_secret_000',
    'schema_default_secret_value',
    'elicitation_detail_secret_1234',
    'el-sec',
    'https://login.example/oauth',
  ];
  for (const secret of leakedSecrets) {
    assert.equal(serialized.includes(secret), false, `Sanitized snapshot must not leak "${secret}"`);
  }

  // Verify length bounds on long text fields
  const accessItem = sanitized.timeline.find((i) => i.kind === 'access');
  assert.ok(accessItem.diff.newText.length <= 2_001);
  const compactionItem = sanitized.timeline.find((i) => i.kind === 'compaction');
  assert.ok(compactionItem.summary.length <= 4_001);
  assert.ok(sanitized.plans[0].markdown.length <= 4_001);
  const subagentItem = sanitized.timeline.find((i) => i.kind === 'subagent');
  assert.deepEqual(subagentItem.config, []);
});

test('R9: offlineSessionCache enforces host isolation, LRU snapshot cap, byte budget, toggle wipe, and host cleanup', () => {
  const storage = createMemoryStorage();
  assert.equal(isOfflineSessionCacheEnabled(storage), true);

  // Write more than MAX_OFFLINE_HYDRATED_SNAPSHOTS snapshots to host-a
  for (let i = 0; i < MAX_OFFLINE_HYDRATED_SNAPSHOTS + 3; i += 1) {
    saveOfflineAcpSnapshot('host-a', makeSnapshot(`s-${i}`), storage, { cachedAt: 1000 + i });
  }
  saveOfflineAcpSnapshot('host-b', makeSnapshot('b-1'), storage, { cachedAt: 5000 });

  const cacheA = loadOfflineHostCache('host-a', storage);
  const cacheB = loadOfflineHostCache('host-b', storage);
  assert.ok(cacheA);
  assert.ok(cacheB);
  assert.equal(Object.keys(cacheA.acpSnapshots).length, MAX_OFFLINE_HYDRATED_SNAPSHOTS);
  assert.equal('s-0' in cacheA.acpSnapshots, false, 'Oldest snapshot must be evicted by LRU');
  assert.equal(`s-${MAX_OFFLINE_HYDRATED_SNAPSHOTS + 2}` in cacheA.acpSnapshots, true);
  assert.equal('b-1' in cacheB.acpSnapshots, true, 'Other host must remain isolated');

  // Byte budget eviction under tight maxBytes
  const bigSnap = makeSnapshot('big-1', {
    timeline: Array.from({ length: 40 }, (_, i) => ({
      kind: 'message',
      id: `bm-${i}`,
      role: 'agent',
      text: `Chunk ${i}: ${'x'.repeat(1500)}`,
      truncated: false,
      turnId: 't1',
      subagent: null,
    })),
  });
  saveOfflineAcpSnapshot('host-budget', bigSnap, storage, { maxBytes: 12_000 });
  const rawBudget = storage.getItem(`${OFFLINE_CACHE_HOST_PREFIX}host-budget`);
  assert.ok(rawBudget && rawBudget.length <= 12_000, 'Serialized host cache must stay within byte budget');

  // purgeHostLocalData clears drafts, notes, and offline session cache for host-a only (leaving overview & host-b alone)
  storage.setItem('cliora.mobile.overviewCache.host-a', JSON.stringify({ kept: true }));
  saveSessionDraft('host-a', 's-5', 'draft text', storage);
  saveUnsavedNote(
    'host-a::s-5',
    'src/a.ts',
    {
      target: { line: { side: 'new', line: 10, lineKind: 'add', codeExcerpt: 'code' } },
      text: 'unsaved note',
      saved: '',
    },
    storage,
  );
  const purged = purgeHostLocalData('host-a', { storage });
  assert.equal(purged.composerDrafts, 1);
  assert.equal(purged.unsavedDiffNotes, 1);
  assert.equal(purged.offlineSessionCache, 1);
  assert.equal(loadOfflineHostCache('host-a', storage), null);
  assert.ok(loadOfflineHostCache('host-b', storage), 'host-b offline cache must stay intact');
  assert.equal(storage.getItem('cliora.mobile.overviewCache.host-a'), JSON.stringify({ kept: true }), 'overview cache must not be touched');

  // Disabling offline session cache immediately wipes all remaining host caches
  assert.ok(getOfflineSessionCacheStats(storage).hostCount >= 1);
  setOfflineSessionCacheEnabled(false, storage);
  assert.equal(isOfflineSessionCacheEnabled(storage), false);
  assert.equal(loadOfflineHostCache('host-b', storage), null);
  assert.equal(getOfflineSessionCacheStats(storage).hostCount, 0);

  // Re-enabling allows saving again and clearHostOfflineSessionCache / clearAllOfflineSessionCaches work cleanly
  setOfflineSessionCacheEnabled(true, storage);
  saveOfflineWorkbenchSummary('host-c', {
    acpSummaries: [{
      id: 'c-1',
      tool_id: 'claude_code',
      directory: '/repo',
      state: 'ready',
      title: 'C1',
      archived: false,
      pending_count: 0,
      timeline_count: 2,
      seq: 3,
      updated_at: 1765600000,
      has_ssh_owner: false,
      end_reason: '',
      permission_profile: 'manual',
      permission_profile_locked: false,
    }],
    ptySessions: [],
    syncedAt: 1765600500_000,
  }, storage);
  assert.equal(clearHostOfflineSessionCache('host-c', storage), 1);
  assert.equal(clearAllOfflineSessionCaches(storage), 0);
});

test('R9: MobileSessionStore hydrates offline cache without regressing live state and refreshes cleanly on reconnect', () => {
  const storage = createMemoryStorage();
  const store = new MobileSessionStore();
  const cachedSnap = makeSnapshot('acp-1', { seq: 5 });

  saveOfflineWorkbenchSummary('host-1', {
    acpSummaries: [{
      id: 'acp-1',
      tool_id: 'claude_code',
      directory: '/srv/project/cliora',
      state: 'ready',
      title: 'Cached Session',
      archived: false,
      pending_count: 0,
      timeline_count: 2,
      seq: 5,
      updated_at: 1765600000,
      has_ssh_owner: false,
      end_reason: '',
      permission_profile: 'manual',
      permission_profile_locked: false,
    }],
    ptySessions: [],
    syncedAt: 1765600100_000,
  }, storage);
  saveOfflineAcpSnapshot('host-1', cachedSnap, storage, { cachedAt: 1765600100_000 });

  const offline = loadOfflineHostCache('host-1', storage);
  assert.ok(offline);
  assert.equal(store.hydrateFromOfflineCache('host-1', offline), true);
  assert.equal(store.getHostOfflineCacheAt('host-1'), 1765600100_000);
  assert.equal(store.getAcpSession('host-1', 'acp-1')?.timeline.length, 2);
  assert.equal(store.isLiveHydratedSession('host-1', 'acp-1'), false, 'Offline-hydrated session must not be treated as live hydrated');

  // Reconnecting with live workbench summary clears offlineCacheAt and marks offline-cached session stale for refresh
  const { staleSessionIds } = store.applyWorkbenchSummary('host-1', {
    host_id: 'host-1',
    host_name: 'Studio',
    generated_at: 1765600200,
    attention: [],
    secret_notices: [],
    acp_sessions: [{
      id: 'acp-1',
      tool_id: 'claude_code',
      directory: '/srv/project/cliora',
      state: 'ready',
      title: 'Live Session',
      archived: false,
      pending_count: 0,
      timeline_count: 3,
      seq: 5,
      updated_at: 1765600200,
      has_ssh_owner: false,
      end_reason: '',
      permission_profile: 'manual',
      permission_profile_locked: false,
    }],
    pty_sessions: [],
    pty_grids: [],
    unattached_remote_sessions: [],
  });
  assert.equal(store.getHostOfflineCacheAt('host-1'), null);
  assert.deepEqual(staleSessionIds, ['acp-1']);
  assert.equal(store.isLiveHydratedSession('host-1', 'acp-1'), false, 'Unhydrated summary stub must not be treated as live hydrated');

  // Hydrating live snapshot marks session as live hydrated until host cache is deleted
  store.setAcpSnapshot('host-1', makeSnapshot('acp-1', { seq: 6 }));
  assert.equal(store.isLiveHydratedSession('host-1', 'acp-1'), true);

  // Attempting to re-hydrate offline cache over live synced state is strictly ignored (zero regression)
  assert.equal(store.hydrateFromOfflineCache('host-1', offline), false);
  assert.equal(store.getHostOfflineCacheAt('host-1'), null);
  assert.equal(store.getAcpSession('host-1', 'acp-1')?.info?.title, 'Session acp-1');

  store.deleteHostCache('host-1');
  assert.equal(store.isLiveHydratedSession('host-1', 'acp-1'), false);
});

test('reading the list of another computer does not swallow the reminder of its new request', () => {
  const values = new Map();
  const engine = new WebCompanionEngine({ storage: {
    getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: (key) => values.delete(key),
  } });
  try {
    const reminded = [];
    engine.dispatchLocalNotification = (_title, _body, kind, sessionId, _sessionKind, hostId) => reminded.push([hostId, kind, sessionId]);
    engine.activeHostId = 'here';
    const attention = [{ item_id: 'r1', kind: 'approval', session_id: 's', session_kind: 'acp', pending_count: 1 }];
    for (const hostId of ['here', 'there']) {
      engine.applyRpcResponseSideEffects(hostId, { kind: 'workbench_summary', payload: {
        host_id: hostId, acp_sessions: [], pty_sessions: [], pty_grids: [], attention, secret_notices: [],
      } });
      engine.handleAttentionUpdatedNotification(hostId, attention, []);
      engine.handleAttentionUpdatedNotification(hostId, attention, []);
    }
    assert.deepEqual(reminded, [['there', 'approval', 's']]);
  } finally {
    engine.dispose?.();
  }
});
