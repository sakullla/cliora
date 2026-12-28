import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  canRedeemSameOriginShortCode,
  checkPairingOrigin,
  redeemPairingShortCode,
} from '../../mobile-app/src/lib/mobileClient.ts';
import { buildNumberedDiffRows } from '../../src/lib/textDiff.ts';
import { diffHunkRanges, extractDiffHunks } from '../../src/features/sessions/acp/diffHunksModel.ts';
import {
  buildSegments,
  findSubagentInTree,
  flattenSubagentSegments,
} from '../../src/features/sessions/acp/timelineModel.ts';
import {
  ATTENTION_PRIORITY,
  latestReply,
  unreadReplies,
  requestForAlert,
  routeDiagnostic,
  waitingForUser,
  buildEffectiveElicitationContent,
  buildPinnedAttentionList,
  buildPtyAccessorySequence,
  buildRemoteHostLookup,
  buildSessionDraftStorageKey,
  checkControlAction,
  classifyConnectionReason,
  classifyPairingError,
  classifyPairingInput,
  classifyQuotaItem,
  classifyQuotaProgressTone,
  clearSessionDraft,
  computeDiffLineNumberDigits,
  computeMobilePtyDimensions,
  computeViewportLayoutState,
  DARK_THEME_COLOR,
  DEFAULT_DOCUMENT_TITLE,
  decodeBase64Bytes,
  decodeUtf8Base64,
  deriveCapabilities,
  describeConnectionBanner,
  disambiguateDiffPaths,
  encodeUtf8Base64,
  evaluateOfflineCacheFreshness,
  evaluatePermissionProfileSwitch,
  extractDirectoryBasename,
  filterHistoryItems,
  formatCompactCount,
  formatCompactPath,
  formatCompactTokens,
  formatCurrencyAmount,
  formatRemainingCountdown,
  formatRemoteHostChipLabel,
  formatShortSessionId,
  formatToolDisplayName,
  formatUnreadDocumentTitle,
  formatWorkspaceLineRangeMention,
  getPtyWidthMode,
  hunkToRemoteHunkRange,
  isFullPtyReplaySnapshot,
  isLanOnlyEndpoints,
  isPersistentPermissionOptionKind,
  isUnsupportedHostMethodError,
  KEYBOARD_OPEN_THRESHOLD_PX,
  LIGHT_THEME_COLOR,
  newChatRoute,
  parentRoute,
  routeAfterHostSwitch,
  loadSessionDraft,
  markdownContainsMath,
  MOBILE_DRAFT_STORAGE_PREFIX,
  nextThemePreference,
  normalizeHistoryRole,
  normalizeRouteOutcome,
  parseInlineMarkdown,
  parseLightweightMarkdown,
  parseTaskListItem,
  parseThemePreference,
  PTY_ACCESSORY_KEY_ITEMS,
  ptyBytesPastEnd,
  resolveEffectiveConnectionState,
  resolveMobileTheme,
  resolveNotificationNavigationTarget,
  resolveSessionPermissionProfile,
  resolveSessionRemoteHost,
  saveSessionDraft,
  shouldAutoConnectOnBootstrap,
  shouldSendPtyResize,
  shouldSuppressSessionNotification,
  sortAttentionItems,
  themeColorForMode,
  transitionConnectionStatus,
  validateImageAttachment,
} from '../../mobile-app/src/models/companionModels.ts';
import {
  arrayBufferToBase64Url,
  buildDeepLinkUrl,
  classifySwRequestCachePolicy,
  evaluateWebPushContextSupport,
  formatDesensitizedPushNotification,
  registerPwaServiceWorker,
  parseDeepLinkParams,
  urlBase64ToUint8Array,
} from '../../mobile-app/src/lib/pwaServiceWorker.ts';
import {
  checkAggregateImageBudget,
  computeScaledDimensions,
  formatCompactImageSize,
  isHeicImageFile,
  MAX_AGGREGATE_ENCODED_IMAGE_BYTES,
} from '../../mobile-app/src/lib/imageAttachmentCompressor.ts';
import {
  acpSummaryToStubSnapshot,
  computeAcpConfigFingerprint,
  MobileSessionStore,
} from '../../mobile-app/src/lib/mobileSessionStore.ts';
import {
  buildBasicCompatLaunchRequest,
  buildLauncherMruStorageKey,
  buildNewSessionRequest,
  buildResumeSessionRequest,
  computeParentDirectory,
  evaluateLaunchReadiness,
  extractCatalogEntryFromSnapshot,
  extractTargetProjects,
  extractWorkspaceRepos,
  filterResumeHistory,
  findToolConfigCatalog,
  hasExtendedLaunchFields,
  isRemoteHistorySession,
  loadLauncherMru,
  loadObservedAcpConfigCatalog,
  mergeAcpConfigCatalogs,
  mergeHistorySessions,
  normalizeCatalogAdapters,
  recordObservedAcpConfig,
  resolveInitialLauncherContext,
  resolvePreferredToolForProject,
  resolveRemoteTargetIdForHistory,
  saveLauncherMru,
  sanitizePreLaunchSettings,
  stripWindowsVerbatimPrefix,
  supportsResumeFollowUpPrompt,
  updatePreLaunchSetting,
} from '../../mobile-app/src/models/launcherModels.ts';
import {
  OPTIONAL_ANDROID_FEATURES,
  REQUIRED_ANDROID_PERMISSIONS,
  REQUIRED_IOS_PLIST_STRINGS,
} from '../../scripts/mobile-release.mjs';

// ---------------------------------------------------------------------------
// 12. Prompt-First Session Launcher models: MRU, ACP catalog merge, guards & resume (R4–R8)
// ---------------------------------------------------------------------------

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

/** The provider and the words of every screen. */
function readMobileI18n() {
  const folder = new URL('../../mobile-app/src/i18n/', import.meta.url);
  const areas = fs.readdirSync(new URL('areas/', folder)).map((name) => `areas/${name}`);
  assert.ok(areas.length >= 10);
  return ['mobileI18n.tsx', ...areas].map((name) => fs.readFileSync(new URL(name, folder), 'utf8')).join('\n');
}

test("mobile reading anchors, relay diagnostics, PWA controller claim, and late notification isolation", () => {
  // mobile reading anchors count visible replies once and tolerate replay, growth and truncated history
  (() => {
  const msg = { id: 'first', kind: 'message', role: 'agent', text: 'Hello' };
  const prior = [msg, { ...msg, id: 'background', subagent: { id: 'hidden' } }, { kind: 'end_turn' }];
  const anchor = latestReply(prior);
  assert.deepEqual(anchor, { id: 'first', length: 5 });
  assert.deepEqual(unreadReplies(prior, anchor), []);
  const grown = { ...msg, text: 'Hello world' };
  const second = { ...msg, id: 'second' };
  assert.deepEqual(unreadReplies([grown, grown, second, second, { kind: 'end_turn' }], anchor), ['first', 'second']);
  assert.deepEqual(unreadReplies([second], anchor), []);
  assert.deepEqual(unreadReplies([second], null), []);
  })();

  // relay diagnostics distinguish host state and capacity without displaying untrusted details
  (() => {
  const attempt = { kind: 'relay', outcome: 'failed' };
  assert.equal(routeDiagnostic({ ...attempt, detail: 'relay error (RoomFull): sensitive' }), 'hosts.relayCapacity');
  assert.equal(routeDiagnostic({ ...attempt, detail: 'auth_failed' }), 'hosts.relayCredentials');
  assert.equal(routeDiagnostic({ ...attempt, detail: 'HTTP 503' }), 'hosts.relayBusy');
  assert.equal(routeDiagnostic({ ...attempt, outcome: 'host_offline' }), 'hosts.relayDesktopOffline');
  assert.equal(routeDiagnostic({ ...attempt, detail: 'a private message' }), null);
  assert.equal(routeDiagnostic({ ...attempt, outcome: 'connected', detail: 'HTTP 503' }), null);
  })();

  // PWA first controller claim preserves the launch, while replacing a controller reloads exactly once
  (() => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  try {
    for (const initialController of [null, {}]) {
      let reloads = 0;
      const serviceWorker = Object.assign(new EventTarget(), {
        controller: initialController, register: async () => new EventTarget(),
      });
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { serviceWorker } });
      Object.defineProperty(globalThis, 'window', { configurable: true, value: {
        location: { protocol: 'https:', hostname: 'relay.invalid', reload: () => { reloads++; } },
      } });
      const handle = registerPwaServiceWorker({
        enabled: true, onUpdateAvailable() {}, onNotificationClick() {},
      });
      const change = controller => {
        serviceWorker.controller = controller;
        serviceWorker.dispatchEvent(new Event('controllerchange'));
      };
      if (!initialController) change({});
      change(serviceWorker.controller);
      assert.equal(reloads, 0);
      change({});
      change({});
      assert.equal(reloads, 1);
      handle.unsubscribe();
      change({});
      assert.equal(reloads, 1);
    }
  } finally {
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    else delete globalThis.navigator;
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete globalThis.window;
  }
  })();

  // late notifications never inherit a newer request even if it is the only one still pending
  (() => {
  const session = {
    state: 'running', pending: ['req-1', 'req-2'],
    timeline: [
      { kind: 'tool', permission: { requestId: 'req-1' } },
      { kind: 'elicitation', requestId: 'req-2' },
      { kind: 'tool', permission: { requestId: 'settled' } },
    ],
  };
  assert.equal(waitingForUser(session), true);
  assert.equal(requestForAlert(session, 'approval'), undefined);
  assert.equal(requestForAlert(session, 'approval', 'settled'), undefined);
  assert.equal(requestForAlert(session, 'approval', 'req-2'), undefined);
  assert.equal(requestForAlert(session, 'approval', 'req-1'), 'req-1');
  assert.equal(requestForAlert(session, 'answer', 'req-2'), 'req-2');
  assert.equal(requestForAlert(session, 'secret_desktop_only', 'req-1'), undefined);
  session.pending.push('settled');
  assert.equal(requestForAlert(session, 'approval'), undefined);
  session.pending = [];
  assert.equal(waitingForUser(session), false);
  assert.equal(requestForAlert(session, 'approval'), undefined);
  assert.equal(waitingForUser({ state: 'auth_required' }), true);
  })();
});

test("attention prioritization, reconnect transitions, capability gating, and Prompt Secrets red line", () => {
  // Attention prioritization orders secret_desktop_only > approval > answer > failure, then newest updated_at
  (() => {
  assert.equal(ATTENTION_PRIORITY.secret_desktop_only, 0);
  assert.equal(ATTENTION_PRIORITY.approval, 1);
  assert.equal(ATTENTION_PRIORITY.answer, 2);
  assert.equal(ATTENTION_PRIORITY.failure, 3);

  const items = [
    {
      item_id: 'fail-1',
      kind: 'failure',
      session_id: 'acp-fail',
      session_kind: 'acp',
      host_label: 'local',
      title: 'Build failed',
      summary: 'exit 1',
      pending_count: 1,
      updated_at: 2000,
    },
    {
      item_id: 'appr-old',
      kind: 'approval',
      session_id: 'acp-1',
      session_kind: 'acp',
      host_label: 'local',
      title: 'Run tests',
      summary: 'cargo test',
      pending_count: 1,
      updated_at: 1000,
    },
    {
      item_id: 'appr-new',
      kind: 'approval',
      session_id: 'acp-2',
      session_kind: 'acp',
      host_label: 'prod-gpu',
      title: 'Deploy script',
      summary: 'bash deploy.sh',
      pending_count: 2,
      updated_at: 1500,
    },
    {
      item_id: 'ans-1',
      kind: 'answer',
      session_id: 'acp-3',
      session_kind: 'acp',
      host_label: 'local',
      title: 'Elicitation',
      summary: 'Pick region',
      pending_count: 1,
      updated_at: 1900,
    },
  ];

  const sorted = sortAttentionItems(items);
  assert.deepEqual(
    sorted.map((i) => i.item_id),
    ['appr-new', 'appr-old', 'ans-1', 'fail-1'],
  );

  // Merging standalone Prompt Secrets read-only notice pins it above everything else without approval_id.
  const merged = buildPinnedAttentionList(
    sorted,
    [
      {
        aliases: ['PROD_API_KEY', 'OPENAI_KEY'],
        source: 'claude-code',
        expires_at: 2180,
        session_id: 'acp-1',
      },
    ],
    'local',
  );
  assert.equal(merged[0].kind, 'secret_desktop_only');
  assert.deepEqual(merged[0].secret_aliases, ['PROD_API_KEY', 'OPENAI_KEY']);
  assert.equal('approval_id' in merged[0], false);
  assert.equal(merged.length, 5);

  // Duplicate notice already represented in attention list is not duplicated.
  const mergedAgain = buildPinnedAttentionList(
    merged,
    [
      {
        aliases: ['PROD_API_KEY', 'OPENAI_KEY'],
        source: 'claude-code',
        expires_at: 2180,
        session_id: 'acp-1',
      },
    ],
    'local',
  );
  assert.equal(mergedAgain.length, 5);

  assert.equal(formatRemainingCountdown(2180, 2055), '2:05');
  assert.equal(formatRemainingCountdown(2000, 2055), '0:00');
  assert.equal(formatRemainingCountdown(null, 2055), null);
  })();

  // Reconnect state transitions cleanly separate reconnecting, host_offline, revoked, and session_ended
  (() => {
  const initial = {
    hostId: 'host-a',
    hostName: 'Studio-Linux',
    state: 'connected',
    activeTransport: 'lan',
    activeEndpoint: 'ws://192.168.1.10:37219',
    permission: 'control',
    allowPersistentRules: false,
    reason: null,
    attemptCount: 0,
    lastConnectedAt: 1000,
  };

  // Phone loses Wi-Fi -> reconnecting (desktop tasks may still be running)
  const reconnecting = transitionConnectionStatus(initial, {
    type: 'network_lost',
    reason: 'wifi_switched',
  });
  assert.equal(reconnecting.state, 'reconnecting');
  assert.equal(reconnecting.attemptCount, 1);
  assert.equal(reconnecting.activeTransport, null);
  assert.equal(resolveEffectiveConnectionState(reconnecting, null), 'reconnecting');
  const reconBanner = describeConnectionBanner('reconnecting', reconnecting.reason);
  assert.equal(reconBanner.visible, true);
  assert.equal(reconBanner.tone, 'warning');
  assert.equal(reconBanner.canRetry, true);

  // Failover succeeds over self-hosted relay
  const recovered = transitionConnectionStatus(reconnecting, {
    type: 'connected',
    transport: 'relay',
    endpoint: 'wss://relay.example.com/ws',
    nowSecs: 1020,
  });
  assert.equal(recovered.state, 'connected');
  assert.equal(recovered.activeTransport, 'relay');
  assert.equal(recovered.attemptCount, 0);
  assert.equal(describeConnectionBanner('connected', null).visible, false);

  // Target session ends while host stays connected -> session_ended
  const endedState = resolveEffectiveConnectionState(recovered, {
    sessionId: 'acp-1',
    reason: 'closed',
    exitCode: 0,
    endedAt: 1030,
  });
  assert.equal(endedState, 'session_ended');
  const endedBanner = describeConnectionBanner(endedState, null);
  assert.equal(endedBanner.visible, true);
  assert.equal(endedBanner.tone, 'info');
  assert.equal(endedBanner.canRetry, false);

  // Desktop shuts down -> host_offline overrides session_ended
  const offline = transitionConnectionStatus(recovered, {
    type: 'host_offline',
    reason: 'desktop_sleeping',
  });
  assert.equal(offline.state, 'host_offline');
  assert.equal(
    resolveEffectiveConnectionState(offline, {
      sessionId: 'acp-1',
      reason: 'closed',
      exitCode: 0,
      endedAt: 1030,
    }),
    'host_offline',
  );
  const offlineBanner = describeConnectionBanner('host_offline', offline.reason);
  assert.equal(offlineBanner.tone, 'danger');
  assert.equal(offlineBanner.canRetry, true);
  assert.equal(offlineBanner.revoked, false);

  // Device revoked disables retry and prompts re-pairing
  const revoked = transitionConnectionStatus(recovered, {
    type: 'device_revoked',
    reason: 'device_revoked',
  });
  const revokedBanner = describeConnectionBanner(revoked.state, revoked.reason);
  assert.equal(revokedBanner.revoked, true);
  assert.equal(revokedBanner.canRetry, false);
  })();

  // Read-only capability gating, high-risk persistent lock, and Prompt Secrets red line
  (() => {
  // 1. Read-only connected device
  const readonlyCaps = deriveCapabilities({
    permission: 'readonly',
    allowPersistentRules: true, // even if host enabled persistent rules, readonly stays blocked
    connectionState: 'connected',
    sessionLive: true,
  });
  assert.equal(readonlyCaps.isReadOnly, true);
  assert.equal(readonlyCaps.canControl, false);
  assert.equal(readonlyCaps.canApproveSecret, false);
  assert.deepEqual(checkControlAction(readonlyCaps, 'send_prompt'), {
    allowed: false,
    reason: 'readonly',
  });
  assert.deepEqual(checkControlAction(readonlyCaps, 'approve_standard'), {
    allowed: false,
    reason: 'readonly',
  });
  assert.deepEqual(checkControlAction(readonlyCaps, 'rewind_checkpoint'), {
    allowed: false,
    reason: 'readonly',
  });
  assert.deepEqual(checkControlAction(readonlyCaps, 'pty_write'), {
    allowed: false,
    reason: 'readonly',
  });
  assert.deepEqual(checkControlAction(readonlyCaps, 'pty_take_width'), {
    allowed: false,
    reason: 'readonly',
  });
  assert.deepEqual(checkControlAction(readonlyCaps, 'launch_normal'), {
    allowed: false,
    reason: 'readonly',
  });
  assert.deepEqual(checkControlAction(readonlyCaps, 'approve_secret'), {
    allowed: false,
    reason: 'secret_redline',
  });

  // 2. Control device with default locked persistent rules / autoApprove
  const controlLocked = deriveCapabilities({
    permission: 'control',
    allowPersistentRules: false,
    connectionState: 'connected',
    sessionLive: true,
  });
  assert.equal(controlLocked.canControl, true);
  assert.equal(controlLocked.canApproveStandard, true);
  assert.equal(controlLocked.canManagePersistentRules, false);
  assert.equal(controlLocked.canSetAutoApprove, false);
  assert.equal(controlLocked.canLaunchYolo, false);
  assert.equal(controlLocked.canApproveSecret, false);
  assert.deepEqual(checkControlAction(controlLocked, 'send_prompt'), { allowed: true });
  assert.deepEqual(checkControlAction(controlLocked, 'rewind_checkpoint'), { allowed: true });
  assert.deepEqual(checkControlAction(controlLocked, 'add_persistent_rule'), {
    allowed: false,
    reason: 'high_risk_locked',
  });
  assert.deepEqual(checkControlAction(controlLocked, 'set_auto_approve'), {
    allowed: false,
    reason: 'high_risk_locked',
  });
  assert.deepEqual(checkControlAction(controlLocked, 'launch_yolo'), {
    allowed: false,
    reason: 'high_risk_locked',
  });
  assert.deepEqual(checkControlAction(controlLocked, 'approve_secret'), {
    allowed: false,
    reason: 'secret_redline',
  });

  // 3. Control device with desktop persistent-rules switch enabled: high-risk unlocks, Prompt Secrets STILL blocked
  const controlUnlocked = deriveCapabilities({
    permission: 'control',
    allowPersistentRules: true,
    connectionState: 'connected',
    sessionLive: true,
  });
  assert.deepEqual(checkControlAction(controlUnlocked, 'add_persistent_rule'), { allowed: true });
  assert.deepEqual(checkControlAction(controlUnlocked, 'set_auto_approve'), { allowed: true });
  assert.deepEqual(checkControlAction(controlUnlocked, 'launch_yolo'), { allowed: true });
  assert.deepEqual(checkControlAction(controlUnlocked, 'approve_secret'), {
    allowed: false,
    reason: 'secret_redline',
  });

  // 4. Ended session disables writes & PTY input
  const endedCaps = deriveCapabilities({
    permission: 'control',
    allowPersistentRules: true,
    connectionState: 'connected',
    sessionLive: false,
  });
  assert.deepEqual(checkControlAction(endedCaps, 'send_prompt'), {
    allowed: false,
    reason: 'session_ended',
  });
  assert.deepEqual(checkControlAction(endedCaps, 'pty_write'), {
    allowed: false,
    reason: 'session_ended',
  });
  })();
});

test("PTY width-mode, offline cache/quota/history, diff hunk ranges, and auto-connect/SSH routing", () => {
  // PTY width-mode ownership prevents desktop resize storms and encodes accessory keys accurately
  (() => {
  const desktopGrid = { session_id: 'pty-1', cols: 120, rows: 36, owner: { mode: 'desktop' } };
  const myMobileGrid = {
    session_id: 'pty-1',
    cols: 46,
    rows: 24,
    owner: { mode: 'mobile', device_id: 'dev-iphone' },
  };
  const otherMobileGrid = {
    session_id: 'pty-1',
    cols: 50,
    rows: 24,
    owner: { mode: 'mobile', device_id: 'dev-pixel' },
  };

  assert.deepEqual(getPtyWidthMode(desktopGrid, 'dev-iphone'), {
    mode: 'desktop',
    ownedByThisDevice: false,
    ownerLabel: 'desktop',
  });
  assert.equal(shouldSendPtyResize(desktopGrid, 'dev-iphone', 'control'), false);

  assert.deepEqual(getPtyWidthMode(myMobileGrid, 'dev-iphone'), {
    mode: 'mobile',
    ownedByThisDevice: true,
    ownerLabel: 'this_mobile',
  });
  assert.equal(shouldSendPtyResize(myMobileGrid, 'dev-iphone', 'control'), true);
  assert.equal(shouldSendPtyResize(myMobileGrid, 'dev-iphone', 'readonly'), false);

  assert.deepEqual(getPtyWidthMode(otherMobileGrid, 'dev-iphone'), {
    mode: 'mobile',
    ownedByThisDevice: false,
    ownerLabel: 'other_mobile',
  });
  assert.equal(shouldSendPtyResize(otherMobileGrid, 'dev-iphone', 'control'), false);

  const dims = computeMobilePtyDimensions(390, 420, 12);
  assert.ok(dims.cols >= 32 && dims.cols <= 160);
  assert.ok(dims.rows >= 12 && dims.rows <= 60);

  assert.equal(buildPtyAccessorySequence('esc'), '\x1b');
  assert.equal(buildPtyAccessorySequence('tab'), '\t');
  assert.equal(buildPtyAccessorySequence('ctrl_c'), '\x03');
  assert.equal(buildPtyAccessorySequence('ctrl_d'), '\x04');
  assert.equal(buildPtyAccessorySequence('up'), '\x1b[A');
  assert.equal(buildPtyAccessorySequence('down'), '\x1b[B');
  assert.equal(buildPtyAccessorySequence('right'), '\x1b[C');
  assert.equal(buildPtyAccessorySequence('left'), '\x1b[D');
  assert.equal(buildPtyAccessorySequence('enter'), '\r');
  assert.equal(buildPtyAccessorySequence('clear'), '\x0c');
  assert.equal(buildPtyAccessorySequence('l', true), '\x0c');
  assert.equal(buildPtyAccessorySequence('z', true), '\x1a');

  const roundtrip = decodeUtf8Base64(encodeUtf8Base64('echo 你好 Cliora\r\n'));
  assert.equal(roundtrip, 'echo 你好 Cliora\r\n');

  // Exact UTF-8 byte offsets and partial-overlap suffix slicing (R2/R6)
  const chunk1 = decodeBase64Bytes(encodeUtf8Base64('你好')); // 6 UTF-8 bytes (not 2 UTF-16 chars)
  assert.equal(chunk1.length, 6);
  const step1 = ptyBytesPastEnd(chunk1, 100, null);
  assert.equal(step1.endOffset, 106);
  assert.equal(new TextDecoder().decode(step1.bytes), '你好');

  // Duplicate chunk already before stream end is dropped
  const dup = ptyBytesPastEnd(chunk1, 100, step1.endOffset);
  assert.equal(dup.bytes.length, 0);
  assert.equal(dup.endOffset, 106);

  // Partially overlapping chunk starting at 103 ('好世界') slices exact fresh suffix ('世界')
  const overlap = decodeBase64Bytes(encodeUtf8Base64('好世界')); // 9 UTF-8 bytes
  const step2 = ptyBytesPastEnd(overlap, 103, step1.endOffset);
  assert.equal(step2.endOffset, 112);
  assert.equal(new TextDecoder().decode(step2.bytes), '世界');
  })();

  // Offline overview cache freshness, faithful quota classification, and history filtering
  (() => {
  const now = 1_765_600_000;
  assert.deepEqual(evaluateOfflineCacheFreshness(now - 30, false, now), {
    isOfflineCache: false,
    ageSeconds: 30,
    freshness: 'live',
  });
  assert.deepEqual(evaluateOfflineCacheFreshness(now - 300, true, now), {
    isOfflineCache: true,
    ageSeconds: 300,
    freshness: 'fresh',
  });
  assert.deepEqual(evaluateOfflineCacheFreshness(now - 3600, true, now), {
    isOfflineCache: true,
    ageSeconds: 3600,
    freshness: 'stale',
  });
  assert.deepEqual(evaluateOfflineCacheFreshness(now - 90_000, true, now), {
    isOfflineCache: true,
    ageSeconds: 90_000,
    freshness: 'expired',
  });

  // Unsupported adapter never offers retry or fabricates quota
  assert.deepEqual(
    classifyQuotaItem({
      supported: false,
      status: 'unsupported',
      reason: 'CLI adapter does not support official quota queries',
    }),
    { status: 'unsupported', canRetry: false, errorMessages: [] },
  );

  // Error adapter preserves real error message and allows retry
  assert.deepEqual(
    classifyQuotaItem({
      supported: true,
      status: 'error',
      cache: {
        success: null,
        errors: [{ message: 'HTTP 401 token expired' }],
      },
    }),
    { status: 'error', canRetry: true, errorMessages: ['HTTP 401 token expired'] },
  );

  const history = [
    { id: 'h1', toolId: 'claude', title: 'Fix mobile diff', cwd: '/repo/cliora', model: 'sonnet' },
    { id: 'h2', toolId: 'codex', title: 'Refactor relay', cwd: '/repo/relay', model: 'o3' },
  ];
  assert.deepEqual(
    filterHistoryItems(history, 'relay', 'all').map((h) => h.id),
    ['h2'],
  );
  assert.deepEqual(
    filterHistoryItems(history, '', 'claude').map((h) => h.id),
    ['h1'],
  );
  })();

  // Shared diff hunk range conversion matches diffHunkRanges across line-1, mid-file, and post-skip pure insertions/deletions
  (() => {
  const cases = [
    {
      name: 'replacement hunk',
      oldText: 'line1\nline2\nline3\nline4\n',
      newText: 'line1\nline2-edited\nline2-extra\nline3\nline4\n',
      expected: [{ old_start: 2, old_count: 1, new_start: 2, new_count: 2 }],
    },
    {
      name: 'line-1 pure insertion',
      oldText: 'line1\nline2\n',
      newText: 'inserted-top\nline1\nline2\n',
      expected: [{ old_start: 1, old_count: 0, new_start: 1, new_count: 1 }],
    },
    {
      name: 'line-1 pure deletion',
      oldText: 'deleted-top\nline1\nline2\n',
      newText: 'line1\nline2\n',
      expected: [{ old_start: 1, old_count: 1, new_start: 1, new_count: 0 }],
    },
    {
      name: 'mid-file pure deletion (line 2 of 3)',
      oldText: 'line1\nline2\nline3\n',
      newText: 'line1\nline3\n',
      expected: [{ old_start: 2, old_count: 1, new_start: 2, new_count: 0 }],
    },
    {
      name: 'mid-file pure insertion after line 1',
      oldText: 'line1\nline2\n',
      newText: 'line1\ninserted-mid\nline2\n',
      expected: [{ old_start: 2, old_count: 0, new_start: 2, new_count: 1 }],
    },
    {
      name: 'post-skip pure deletion after unchanged prefix',
      oldText: Array.from({ length: 12 }, (_, i) => `l${i + 1}`).join('\n') + '\n',
      newText:
        Array.from({ length: 12 }, (_, i) => `l${i + 1}`)
          .filter((l) => l !== 'l10')
          .join('\n') + '\n',
      expected: [{ old_start: 10, old_count: 1, new_start: 10, new_count: 0 }],
    },
  ];

  for (const tc of cases) {
    const built = buildNumberedDiffRows(tc.oldText, tc.newText);
    const hunks = extractDiffHunks(built.rows);
    const shared = diffHunkRanges(built.rows, hunks);
    const actual = hunks.map((h) => hunkToRemoteHunkRange(built.rows, h));
    assert.deepEqual(actual, tc.expected, `${tc.name} mismatch`);
    assert.deepEqual(
      actual,
      shared.map((r) => ({
        old_start: r.oldStart,
        old_count: r.oldCount,
        new_start: r.newStart,
        new_count: r.newCount,
      })),
      `${tc.name} drifted from shared diffHunkRanges`,
    );
  }

  // Elicitation default merging keeps schema defaults and respects explicit clear
  assert.deepEqual(
    buildEffectiveElicitationContent(
      { env: { default: 'staging' }, retries: { default: 3 }, note: {} },
      { retries: undefined, note: 'ok' },
    ),
    { env: 'staging', note: 'ok' },
  );

  assert.deepEqual(
    validateImageAttachment({ mimeType: 'image/png', size: 1024 }, 0, { image: true }),
    { ok: true },
  );
  assert.deepEqual(
    validateImageAttachment({ mimeType: 'image/png', size: 1024 }, 0, { image: false }),
    { ok: false, code: 'capability_unsupported' },
  );
  assert.deepEqual(
    validateImageAttachment({ mimeType: 'application/pdf', size: 1024 }, 0, { image: true }),
    { ok: false, code: 'unsupported_mime' },
  );
  assert.deepEqual(
    validateImageAttachment({ mimeType: 'image/png', size: 6 * 1024 * 1024 }, 0, { image: true }),
    { ok: false, code: 'too_large' },
  );
  assert.deepEqual(
    validateImageAttachment({ mimeType: 'image/png', size: 1024 }, 8, { image: true }),
    { ok: false, code: 'too_many' },
  );
  })();

  // Cold-boot auto-connect policy, persistent option lock, notification routing, and SSH remote project -> target resolution
  (() => {
  // 1. Cold-boot auto-connect (R1/R2)
  assert.equal(
    shouldAutoConnectOnBootstrap('host-studio', { state: 'host_offline', reason: null }),
    true,
  );
  assert.equal(
    shouldAutoConnectOnBootstrap('host-studio', { state: 'host_offline', reason: '   ' }),
    true,
  );
  assert.equal(
    shouldAutoConnectOnBootstrap('host-studio', { state: 'host_offline', reason: 'disconnected' }),
    false,
  );
  assert.equal(
    shouldAutoConnectOnBootstrap('host-studio', { state: 'host_offline', reason: 'device_revoked' }),
    false,
  );
  assert.equal(
    shouldAutoConnectOnBootstrap('host-studio', { state: 'connected', reason: null }),
    false,
  );
  assert.equal(
    shouldAutoConnectOnBootstrap(null, { state: 'host_offline', reason: null }),
    false,
  );

  // 2. Persistent permission option lock (R10)
  assert.equal(isPersistentPermissionOptionKind('allow_always'), true);
  assert.equal(isPersistentPermissionOptionKind('reject_always'), true);
  assert.equal(isPersistentPermissionOptionKind('custom_always'), true);
  assert.equal(isPersistentPermissionOptionKind('allow_once'), false);
  assert.equal(isPersistentPermissionOptionKind('reject_once'), false);
  assert.equal(isPersistentPermissionOptionKind(null), false);

  // 3. Local notification click-to-navigate routing (R8)
  assert.deepEqual(
    resolveNotificationNavigationTarget({
      kind: 'approval',
      sessionId: 'acp-macmini',
      sessionKind: 'acp',
    }),
    { screen: 'acp', sessionId: 'acp-macmini' },
  );
  assert.deepEqual(
    resolveNotificationNavigationTarget({
      kind: 'failure',
      sessionId: 'pty-main',
      sessionKind: 'pty',
    }),
    { screen: 'pty', sessionId: 'pty-main' },
  );
  assert.deepEqual(
    resolveNotificationNavigationTarget(
      { kind: 'failure', sessionId: 'pty-main', sessionKind: null },
      new Set(['pty-main']),
    ),
    { screen: 'pty', sessionId: 'pty-main' },
  );
  assert.deepEqual(
    resolveNotificationNavigationTarget({
      kind: 'secret_desktop_only',
      sessionId: 'acp-main',
      sessionKind: 'secret_prompt',
    }),
    { screen: 'workbench' },
  );
  assert.deepEqual(
    resolveNotificationNavigationTarget({
      kind: 'approval',
      sessionId: null,
      sessionKind: 'acp',
    }),
    { screen: 'workbench' },
  );

  // 4. SSH remote:<remote_project_id> -> RemoteTarget ID & display name resolution (R3)
  const lookup = buildRemoteHostLookup({
    remoteTargets: [
      {
        id: 'prod-gpu',
        name: 'Prod GPU',
        host: '10.0.0.9',
        projects: [
          {
            id: 'gpu-proj',
            targetId: 'prod-gpu',
            remoteProjectKey: 'remote:gpu-proj',
          },
        ],
      },
    ],
    attention: [
      {
        session_id: 'pty-attn-fallback',
        target_id: 'staging-box',
        host_label: 'Staging Box',
      },
    ],
  });

  // Attached SSH PTY session resolves remote:gpu-proj -> targetId='prod-gpu', hostLabel='Prod GPU'
  assert.deepEqual(
    resolveSessionRemoteHost({ id: 'pty-ssh-1', projectId: 'remote:gpu-proj' }, lookup),
    { isRemote: true, targetId: 'prod-gpu', hostLabel: 'Prod GPU' },
  );
  // Unattached remote session with targetId resolves to the same canonical targetId + display name
  assert.deepEqual(
    resolveSessionRemoteHost({ projectId: 'remote:gpu-proj', targetId: 'prod-gpu' }, lookup),
    { isRemote: true, targetId: 'prod-gpu', hostLabel: 'Prod GPU' },
  );
  // Fallback via attention item when launch catalog lacks the remote project
  assert.deepEqual(
    resolveSessionRemoteHost({ id: 'pty-attn-fallback', projectId: 'remote:unknown-proj' }, lookup),
    { isRemote: true, targetId: 'staging-box', hostLabel: 'Staging Box' },
  );
  // Raw fallback when neither catalog nor attention knows the remote project
  assert.deepEqual(
    resolveSessionRemoteHost({ id: 'pty-orphan', projectId: 'remote:orphan-proj' }, lookup),
    { isRemote: true, targetId: 'orphan-proj', hostLabel: 'orphan-proj' },
  );
  // Local project stays local
  assert.deepEqual(
    resolveSessionRemoteHost({ id: 'pty-local', projectId: 'proj-cliora' }, lookup),
    { isRemote: false, targetId: null, hostLabel: 'local' },
  );
  })();
});

test("theme/error/usage formatters, path basename reduction, visualViewport, and draft/unread helpers", () => {
  // Theme preference resolution, readable connection error classification, semantic quota tones, pairing normalization & adaptive diff gutter
  (() => {
  // 1. Theme resolution & theme-color sync
  assert.equal(parseThemePreference('dark'), 'dark');
  assert.equal(parseThemePreference('light'), 'light');
  assert.equal(parseThemePreference('system'), 'system');
  assert.equal(parseThemePreference('bogus'), 'system');
  assert.equal(resolveMobileTheme('system', true), 'dark');
  assert.equal(resolveMobileTheme('system', false), 'light');
  assert.equal(resolveMobileTheme('light', true), 'light');
  assert.equal(resolveMobileTheme('dark', false), 'dark');
  assert.equal(themeColorForMode('light'), LIGHT_THEME_COLOR);
  assert.equal(themeColorForMode('dark'), DARK_THEME_COLOR);
  assert.equal(nextThemePreference('system'), 'dark');
  assert.equal(nextThemePreference('dark'), 'light');
  assert.equal(nextThemePreference('light'), 'system');

  // 2. Readable connection error classification
  assert.deepEqual(classifyConnectionReason('device_revoked'), { code: 'revoked', exitCode: null });
  assert.deepEqual(classifyConnectionReason('desktop_sleeping'), { code: 'desktop_sleeping', exitCode: null });
  assert.deepEqual(classifyConnectionReason('host_shutting_down'), { code: 'host_shutting_down', exitCode: null });
  assert.deepEqual(classifyConnectionReason('wifi_lost'), { code: 'network_lost', exitCode: null });
  assert.deepEqual(classifyConnectionReason('mixed_content_blocked'), { code: 'mixed_content', exitCode: null });
  assert.deepEqual(classifyConnectionReason('relay_disconnected'), { code: 'relay_unreachable', exitCode: null });
  assert.deepEqual(classifyConnectionReason('handshake_failed'), { code: 'handshake_failed', exitCode: null });
  assert.deepEqual(classifyConnectionReason('request timed out'), { code: 'timeout', exitCode: null });
  assert.deepEqual(classifyConnectionReason('disconnected'), { code: 'disconnected', exitCode: null });
  assert.deepEqual(classifyConnectionReason('pty_exited_137'), { code: 'pty_exited', exitCode: '137' });
  assert.deepEqual(classifyConnectionReason('pty_exited_unknown'), { code: 'pty_exited', exitCode: null });
  assert.deepEqual(classifyConnectionReason('closed'), { code: 'session_closed', exitCode: null });
  assert.deepEqual(classifyConnectionReason('failed'), { code: 'session_failed', exitCode: null });
  assert.deepEqual(
    classifyConnectionReason('Unable to reach desktop host on any configured route', { lanOnly: true }),
    { code: 'unreachable_lan_only', exitCode: null },
  );
  assert.deepEqual(
    classifyConnectionReason('Unable to reach desktop host on any configured route', { lanOnly: false }),
    { code: 'unreachable_routes', exitCode: null },
  );
  assert.deepEqual(
    classifyConnectionReason('Unable to reach desktop host on any advertised route', {
      routeAttempts: [{ kind: 'lan', outcome: 'skipped', detail: 'Mixed content blocked insecure WebSocket on HTTPS page' }],
    }),
    { code: 'mixed_content', exitCode: null },
  );
  // HTTPS cross-network deployments skip ws:// LAN before trying wss:// tunnel/relay;
  // those real tunnel/relay failures must NOT be misclassified as mixed_content!
  assert.deepEqual(
    classifyConnectionReason('Unable to reach desktop host on any configured route', {
      lanOnly: false,
      routeAttempts: [
        { kind: 'lan', outcome: 'skipped', detail: 'mixed_content_blocked: insecure ws:// endpoint skipped on HTTPS page' },
        { kind: 'tunnel', outcome: 'failed', detail: 'WebSocket connection failed' },
      ],
    }),
    { code: 'unreachable_routes', exitCode: null },
  );
  assert.deepEqual(
    classifyConnectionReason('desktop host is not connected to the relay room', {
      lanOnly: false,
      routeAttempts: [
        { kind: 'lan', outcome: 'skipped', detail: 'mixed_content_blocked: insecure ws:// endpoint skipped on HTTPS page' },
        { kind: 'relay', outcome: 'host_offline', detail: 'desktop host is not connected to the relay room' },
      ],
    }),
    { code: 'host_offline', exitCode: null },
  );
  assert.deepEqual(
    classifyConnectionReason('Unable to reach desktop host on any configured route', {
      lanOnly: false,
      routeAttempts: [
        { kind: 'lan', outcome: 'skipped', detail: 'mixed_content_blocked: insecure ws:// endpoint skipped on HTTPS page' },
        { kind: 'tailscale', outcome: 'skipped', detail: 'mixed_content_blocked: insecure ws:// endpoint skipped on HTTPS page' },
      ],
    }),
    { code: 'mixed_content', exitCode: null },
  );

  // 2b. LAN-only endpoint detection & pairing error classification
  assert.equal(isLanOnlyEndpoints([{ kind: 'lan' }]), true);
  assert.equal(isLanOnlyEndpoints([{ kind: 'lan' }, { kind: 'relay' }]), false);
  assert.equal(isLanOnlyEndpoints([]), false);
  assert.equal(
    classifyPairingError(
      { code: 'reconnecting', message: 'Unable to reach desktop host on any advertised route' },
      { lanOnly: true },
    ),
    'unreachable_lan_only',
  );
  assert.equal(
    classifyPairingError(
      { code: 'reconnecting', message: 'Unable to reach desktop host on any advertised route' },
      { lanOnly: false },
    ),
    'unreachable',
  );
  assert.equal(
    classifyPairingError({ code: 'host_offline', message: 'desktop host is not connected to the relay room' }),
    'host_offline',
  );
  assert.equal(
    classifyPairingError({ code: 'mixed_content', message: 'Blocked insecure WebSocket' }),
    'mixed_content',
  );
  assert.equal(
    classifyPairingError({ code: 'pairing_expired', message: 'Ticket expired' }),
    'pairing_expired',
  );
  assert.equal(
    classifyPairingError({ code: 'pairing_replayed', message: 'Ticket already used' }),
    'pairing_replayed',
  );
  assert.equal(
    classifyPairingError({
      code: 'short_code_unsupported_origin',
      message: 'Short-code redemption is only supported on the desktop-served Web companion origin',
    }),
    'short_code_unsupported_origin',
  );
  assert.equal(
    classifyPairingError({
      code: 'rate_limited',
      message: 'Too many short-code attempts; please wait and retry',
    }),
    'rate_limited',
  );
  assert.equal(
    classifyPairingError({
      code: 'short_code_failed',
      message: 'Short-code redemption failed (HTTP 500)',
    }),
    'short_code_failed',
  );

  // 3. Semantic quota progress bar tones
  assert.equal(classifyQuotaProgressTone(38), 'ok');
  assert.equal(classifyQuotaProgressTone(74), 'ok');
  assert.equal(classifyQuotaProgressTone(75), 'warning');
  assert.equal(classifyQuotaProgressTone(89), 'warning');
  assert.equal(classifyQuotaProgressTone(90), 'danger');
  assert.equal(classifyQuotaProgressTone(100), 'danger');

  // 4. Pairing input classification (URI, Web #pair URL with deep link, 8-char short code)
  assert.deepEqual(classifyPairingInput(''), {
    kind: 'empty',
    normalized: '',
    targetSessionId: null,
    targetSessionKind: null,
  });
  assert.deepEqual(classifyPairingInput('cliora-pair://v1/abc123'), {
    kind: 'uri',
    normalized: 'cliora-pair://v1/abc123',
    targetSessionId: null,
    targetSessionKind: null,
  });
  assert.deepEqual(
    classifyPairingInput('https://100.88.1.5:37219/#pair=xyz789&session=acp-main&kind=acp'),
    {
      kind: 'web_url',
      normalized: 'cliora-pair://v2/xyz789',
      targetSessionId: 'acp-main',
      targetSessionKind: 'acp',
    },
  );
  assert.deepEqual(classifyPairingInput('ab12cd34'), {
    kind: 'short_code',
    normalized: 'AB12-CD34',
    targetSessionId: null,
    targetSessionKind: null,
  });
  assert.deepEqual(classifyPairingInput('QW98-ER76'), {
    kind: 'short_code',
    normalized: 'QW98-ER76',
    targetSessionId: null,
    targetSessionKind: null,
  });

  // 5. Diff line-number gutter digit sizing
  assert.equal(
    computeDiffLineNumberDigits([
      { kind: 'equal', oldLine: 1, newLine: 1, text: 'a' },
      { kind: 'insert', oldLine: null, newLine: 42, text: 'b' },
    ]),
    2,
  );
  assert.equal(
    computeDiffLineNumberDigits([
      { kind: 'skip', count: 1200, oldStart: 1, oldEnd: 1200, newStart: 1, newEnd: 1200 },
      { kind: 'insert', oldLine: null, newLine: 1201, text: 'line' },
    ]),
    4,
  );

  // 6. Compact path, history role, route outcome normalization
  assert.equal(formatCompactPath('/srv/project/cliora'), '…/project/cliora');
  assert.equal(formatCompactPath('/cliora'), '/cliora');
  assert.equal(normalizeHistoryRole('user'), 'user');
  assert.equal(normalizeHistoryRole('assistant'), 'assistant');
  assert.equal(normalizeHistoryRole('system'), 'system');
  assert.equal(normalizeRouteOutcome('connected'), 'connected');
  assert.equal(normalizeRouteOutcome('host_offline'), 'host_offline');
  assert.equal(normalizeRouteOutcome('skipped'), 'skipped');
  assert.equal(normalizeRouteOutcome('timeout'), 'failed');
  })();

  // Cross-platform path basename extraction, SSH host/UUID noise reduction, and short session IDs (R3)
  (() => {
  // Windows & POSIX path basenames
  assert.equal(
    extractDirectoryBasename('C:\\Users\\demo\\project\\nginx-reverse-emby'),
    'nginx-reverse-emby',
  );
  assert.equal(extractDirectoryBasename('C:\\Users\\dev\\my-app\\\\'), 'my-app');
  assert.equal(extractDirectoryBasename('/srv/project/cliora/'), 'cliora');
  assert.equal(extractDirectoryBasename('C:\\Users/dev\\mixed-sep/'), 'mixed-sep');
  assert.equal(extractDirectoryBasename('~/workspace/demo'), 'demo');
  assert.equal(extractDirectoryBasename('cliora'), 'cliora');
  assert.equal(extractDirectoryBasename('/', 'codex'), 'codex');
  assert.equal(extractDirectoryBasename('C:\\', 'claude'), 'claude');
  assert.equal(extractDirectoryBasename('D:/', 'opencode'), 'opencode');
  assert.equal(extractDirectoryBasename('C:', 'fallback'), 'fallback');
  assert.equal(extractDirectoryBasename('   ', 'fallback'), 'fallback');
  assert.equal(extractDirectoryBasename(null, 'fallback'), 'fallback');

  // Friendly SSH host chip labels (never leaks raw UUIDs, preserves named hosts & IPs)
  assert.equal(formatRemoteHostChipLabel('Prod GPU', 'prod-gpu'), 'SSH · Prod GPU');
  assert.equal(
    formatRemoteHostChipLabel('Prod GPU', '956c20be-68fc-4a1d-9b2c-123456801be3'),
    'SSH · Prod GPU',
  );
  assert.equal(formatRemoteHostChipLabel('SSH · Prod GPU', 'prod-gpu'), 'SSH · Prod GPU');
  assert.equal(formatRemoteHostChipLabel('ssh:prod-gpu', 'prod-gpu'), 'SSH · prod-gpu');
  assert.equal(formatRemoteHostChipLabel('SSH: Prod GPU', 'prod-gpu'), 'SSH · Prod GPU');
  assert.equal(formatRemoteHostChipLabel('10.0.0.9', 'prod-gpu'), 'SSH · 10.0.0.9');
  assert.equal(
    formatRemoteHostChipLabel('956c20be-68fc-4a1d-9b2c-123456801be3'),
    'SSH · #956c',
  );
  assert.equal(
    formatRemoteHostChipLabel('ssh:956C20BE-68FC-4A1D-9B2C-123456801BE3'),
    'SSH · #956c',
  );
  assert.equal(
    formatRemoteHostChipLabel('remote:956c20be-68fc-4a1d-9b2c-123456801be3'),
    'SSH · #956c',
  );
  assert.equal(
    formatRemoteHostChipLabel('', '956c20be-68fc-4a1d-9b2c-123456801be3'),
    'SSH · #956c',
  );
  assert.equal(formatRemoteHostChipLabel('956c20be68fc4a1d9b2c1234'), 'SSH · #956c');
  assert.equal(formatRemoteHostChipLabel('', null), 'SSH');

  // Concise remote session tail tags (distinct tails even when sharing a project UUID)
  const sameProjectSessionA = formatShortSessionId(
    'cliora-956c20be-68fc-4a1d-9b2c-123456801be3-a1b2c3d4e5f60718293a4b5c6d11aa22',
  );
  const sameProjectSessionB = formatShortSessionId(
    'cliora-956c20be-68fc-4a1d-9b2c-123456801be3-ff00112233445566778899aabb99ee77',
  );
  assert.equal(sameProjectSessionA, '#11aa22');
  assert.equal(sameProjectSessionB, '#99ee77');
  assert.notEqual(sameProjectSessionA, sameProjectSessionB);
  assert.equal(
    formatShortSessionId('cliora-codex-956c20be-68fc-4a1d-9b2c-123456801be3'),
    '#801be3',
  );
  assert.equal(formatShortSessionId('956C20BE-68FC-4A1D-9B2C-123456801BE3'), '#801be3');
  assert.equal(formatShortSessionId('cliora-session-abcdef987654'), '#987654');
  assert.equal(formatShortSessionId('rem-ssh-01'), '#rem-ssh-01');
  assert.equal(formatShortSessionId('#801be3'), '#801be3');
  assert.equal(formatShortSessionId('   '), '');
  assert.equal(formatShortSessionId(null), '');
  })();

  // Usage count/token/currency formatters and canonical CLI tool display names (R4)
  (() => {
  // Compact counts with thousands separators
  assert.equal(formatCompactCount(357230), '357,230');
  assert.equal(formatCompactCount(2675), '2,675');
  assert.equal(formatCompactCount(0), '0');
  assert.equal(formatCompactCount(null), '—');
  assert.equal(formatCompactCount(undefined), '—');
  assert.equal(formatCompactCount(Number.NaN), '—');
  assert.equal(formatCompactCount(Number.POSITIVE_INFINITY), '—');

  // Compact tokens supporting B / M / k and em-dash for empty/non-finite
  assert.equal(formatCompactTokens(62_419_860_000), '62.42B');
  assert.equal(formatCompactTokens(1_250_000), '1.25M');
  assert.equal(formatCompactTokens(205_000), '205.0k');
  assert.equal(formatCompactTokens(88_000), '88.0k');
  assert.equal(formatCompactTokens(999), '999');
  assert.equal(formatCompactTokens(0), '0');
  assert.equal(formatCompactTokens(null), '—');
  assert.equal(formatCompactTokens(undefined), '—');
  assert.equal(formatCompactTokens(Number.NaN), '—');

  // Currency formatting with thousands separators
  assert.equal(formatCurrencyAmount(10535.77, 'USD'), '$10,535.77');
  assert.equal(formatCurrencyAmount(10535.77), '$10,535.77');
  assert.equal(formatCurrencyAmount(1234.5, 'cny'), '¥1,234.50');
  assert.equal(formatCurrencyAmount(88.5, 'EUR'), 'EUR 88.50');
  assert.equal(formatCurrencyAmount(-12.5, 'USD'), '-$12.50');
  assert.equal(formatCurrencyAmount(null, 'USD'), '—');
  assert.equal(formatCurrencyAmount(Number.NaN, 'USD'), '—');

  // Tool display name resolution: adapter catalog > built-in aliases > Title Case fallback
  assert.equal(formatToolDisplayName('open_code'), 'OpenCode');
  assert.equal(formatToolDisplayName('claude'), 'Claude Code');
  assert.equal(formatToolDisplayName('claude_code'), 'Claude Code');
  assert.equal(formatToolDisplayName('codex'), 'Codex');
  assert.equal(formatToolDisplayName('antigravity'), 'Antigravity');
  assert.equal(formatToolDisplayName('codebuddy'), 'CodeBuddy');
  assert.equal(formatToolDisplayName('deepseek'), 'DeepSeek');
  assert.equal(formatToolDisplayName('grok'), 'Grok');
  assert.equal(formatToolDisplayName('pi'), 'Pi');
  assert.equal(formatToolDisplayName('my_custom_cli'), 'My Custom Cli');
  assert.equal(formatToolDisplayName('custom-agent'), 'Custom Agent');
  assert.equal(formatToolDisplayName('MyCustomCLI'), 'MyCustomCLI');
  assert.equal(formatToolDisplayName(''), '');

  // AdapterCatalog.registered & CatalogAdapter[] & Map override built-ins
  assert.equal(
    formatToolDisplayName('open_code', {
      registered: [{ id: 'opencode', name: 'OpenCode Studio' }],
    }),
    'OpenCode Studio',
  );
  assert.equal(
    formatToolDisplayName('custom_runner', [
      { descriptor: { id: 'custom_runner', name: 'Custom Runner Pro' } },
    ]),
    'Custom Runner Pro',
  );
  assert.equal(
    formatToolDisplayName('codex', new Map([['codex', 'Codex Enterprise']])),
    'Codex Enterprise',
  );
  })();

  // visualViewport layout calculation and extended PTY accessory keybar definitions (R1/R2)
  (() => {
  // Fallback to 100dvh when visualViewport is unavailable
  assert.deepEqual(
    computeViewportLayoutState({ innerHeight: 844, visualViewportHeight: null }),
    {
      hasVisualViewport: false,
      cssHeight: '100dvh',
      cssOffsetTop: '0px',
      heightPx: 844,
      offsetTopPx: 0,
      keyboardInsetPx: 0,
      keyboardOpen: false,
    },
  );

  // Full portrait viewport without keyboard
  assert.deepEqual(
    computeViewportLayoutState({
      innerHeight: 844,
      visualViewportHeight: 844,
      visualViewportOffsetTop: 0,
    }),
    {
      hasVisualViewport: true,
      cssHeight: '844px',
      cssOffsetTop: '0px',
      heightPx: 844,
      offsetTopPx: 0,
      keyboardInsetPx: 0,
      keyboardOpen: false,
    },
  );

  // Minor browser toolbar delta (<= 120px threshold) does NOT trigger keyboardOpen
  const toolbarState = computeViewportLayoutState({
    innerHeight: 844,
    visualViewportHeight: 844 - KEYBOARD_OPEN_THRESHOLD_PX,
    visualViewportOffsetTop: 0,
  });
  assert.equal(toolbarState.keyboardOpen, false);
  assert.equal(toolbarState.keyboardInsetPx, KEYBOARD_OPEN_THRESHOLD_PX);

  // iOS soft keyboard open (> 120px delta) with scrolled visualViewport offsetTop
  assert.deepEqual(
    computeViewportLayoutState({
      innerHeight: 844,
      visualViewportHeight: 524,
      visualViewportOffsetTop: 48,
    }),
    {
      hasVisualViewport: true,
      cssHeight: '524px',
      cssOffsetTop: '48px',
      heightPx: 524,
      offsetTopPx: 48,
      keyboardInsetPx: 320,
      keyboardOpen: true,
    },
  );

  // Negative rubber-band overscroll offsetTop is clamped to 0px
  const overscroll = computeViewportLayoutState({
    innerHeight: 844,
    visualViewportHeight: 844,
    visualViewportOffsetTop: -14,
  });
  assert.equal(overscroll.offsetTopPx, 0);
  assert.equal(overscroll.cssOffsetTop, '0px');

  // High-frequency-first PTY accessory keybar ordering + extended key byte sequences
  assert.deepEqual(
    PTY_ACCESSORY_KEY_ITEMS.filter((item) => item.primary).map((item) => item.id),
    ['esc', 'tab', 'ctrl', 'alt', 'up', 'down', 'left', 'right', 'ctrl_c', 'enter'],
  );
  assert.deepEqual(
    PTY_ACCESSORY_KEY_ITEMS.filter((item) => !item.primary).map((item) => item.id),
    ['ctrl_d', 'ctrl_z', 'clear', 'slash', 'dash', 'pipe', 'tilde'],
  );
  assert.equal(buildPtyAccessorySequence('ctrl_z'), '\x1a');
  assert.equal(buildPtyAccessorySequence('b', false, true), '\x1bb');
  assert.equal(buildPtyAccessorySequence('c', true, true), '\x1b\x03');
  assert.equal(buildPtyAccessorySequence('up', false, true), '\x1b[1;3A');
  assert.equal(buildPtyAccessorySequence('slash'), '/');
  assert.equal(buildPtyAccessorySequence('dash'), '-');
  assert.equal(buildPtyAccessorySequence('pipe'), '|');
  assert.equal(buildPtyAccessorySequence('tilde'), '~');
  })();

  // Per-host-and-session draft storage helpers isolate sessions and handle storage errors safely (R2)
  (() => {
  assert.equal(MOBILE_DRAFT_STORAGE_PREFIX, 'cliora.mobile.draft');
  assert.equal(
    buildSessionDraftStorageKey('host-studio', 'acp-1'),
    'cliora.mobile.draft.host-studio.acp-1',
  );
  assert.equal(
    buildSessionDraftStorageKey('', 'acp-1'),
    'cliora.mobile.draft.default.acp-1',
  );
  assert.equal(
    buildSessionDraftStorageKey(null, 'acp-1'),
    'cliora.mobile.draft.default.acp-1',
  );
  assert.equal(buildSessionDraftStorageKey('host-studio', '   '), null);
  assert.equal(buildSessionDraftStorageKey('host-studio', null), null);

  const backing = new Map();
  const mockStorage = {
    getItem: (key) => (backing.has(key) ? backing.get(key) : null),
    setItem: (key, value) => {
      backing.set(key, value);
    },
    removeItem: (key) => {
      backing.delete(key);
    },
  };

  // Isolate drafts across sessions and hosts
  assert.equal(saveSessionDraft('host-a', 'acp-1', 'Fix login flow ', mockStorage), true);
  assert.equal(saveSessionDraft('host-a', 'acp-2', 'Review diff', mockStorage), true);
  assert.equal(saveSessionDraft('host-b', 'acp-1', 'Other host draft', mockStorage), true);

  assert.equal(loadSessionDraft('host-a', 'acp-1', mockStorage), 'Fix login flow ');
  assert.equal(loadSessionDraft('host-a', 'acp-2', mockStorage), 'Review diff');
  assert.equal(loadSessionDraft('host-b', 'acp-1', mockStorage), 'Other host draft');
  assert.equal(loadSessionDraft('host-a', 'acp-missing', mockStorage), '');

  // Saving empty/whitespace-only draft removes stored key cleanly
  assert.equal(saveSessionDraft('host-a', 'acp-2', '   ', mockStorage), true);
  assert.equal(backing.has('cliora.mobile.draft.host-a.acp-2'), false);
  assert.equal(loadSessionDraft('host-a', 'acp-2', mockStorage), '');

  // Clearing removes only the targeted session draft
  assert.equal(clearSessionDraft('host-a', 'acp-1', mockStorage), true);
  assert.equal(loadSessionDraft('host-a', 'acp-1', mockStorage), '');
  assert.equal(loadSessionDraft('host-b', 'acp-1', mockStorage), 'Other host draft');

  // Null or throwing storage never throws
  assert.equal(loadSessionDraft('host-a', 'acp-1', null), '');
  assert.equal(saveSessionDraft('host-a', 'acp-1', 'draft', null), false);
  assert.equal(clearSessionDraft('host-a', 'acp-1', null), false);

  const throwingStorage = {
    getItem: () => {
      throw new Error('SecurityError');
    },
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
    removeItem: () => {
      throw new Error('SecurityError');
    },
  };
  assert.equal(loadSessionDraft('host-a', 'acp-1', throwingStorage), '');
  assert.equal(saveSessionDraft('host-a', 'acp-1', 'draft', throwingStorage), false);
  assert.equal(clearSessionDraft('host-a', 'acp-1', throwingStorage), false);
  })();

  // Unread document title formatter, active-session notification suppression, and older-host RPC classification (R5/R7/R8)
  (() => {
  // 1. Browser tab unread-title badge
  assert.equal(DEFAULT_DOCUMENT_TITLE, 'Cliora');
  assert.equal(formatUnreadDocumentTitle(0), 'Cliora');
  assert.equal(formatUnreadDocumentTitle(-3), 'Cliora');
  assert.equal(formatUnreadDocumentTitle(null), 'Cliora');
  assert.equal(formatUnreadDocumentTitle(undefined), 'Cliora');
  assert.equal(formatUnreadDocumentTitle(Number.NaN), 'Cliora');
  assert.equal(formatUnreadDocumentTitle(Number.POSITIVE_INFINITY), 'Cliora');
  assert.equal(formatUnreadDocumentTitle(1), '(1) Cliora');
  assert.equal(formatUnreadDocumentTitle(3.8), '(3) Cliora');
  assert.equal(formatUnreadDocumentTitle(99), '(99) Cliora');
  assert.equal(formatUnreadDocumentTitle(100), '(99+) Cliora');
  assert.equal(formatUnreadDocumentTitle(4, 'Cliora Mobile'), '(4) Cliora Mobile');
  assert.equal(formatUnreadDocumentTitle(2, '   '), '(2) Cliora');

  // 2. Active-session notification suppression
  assert.equal(
    shouldSuppressSessionNotification({
      notificationHostId: 'host-a',
      notificationSessionId: 'acp-1',
      notificationKind: 'approval',
      activeHostId: 'host-a',
      activeSessionId: 'acp-1',
      isPageVisible: true,
      isWindowFocused: true,
    }),
    true,
  );
  // Omitting isWindowFocused defaults to focused when page is visible
  assert.equal(
    shouldSuppressSessionNotification({
      notificationSessionId: 'acp-1',
      activeSessionId: 'acp-1',
      isPageVisible: true,
    }),
    true,
  );
  // Hidden tab -> never suppress
  assert.equal(
    shouldSuppressSessionNotification({
      notificationHostId: 'host-a',
      notificationSessionId: 'acp-1',
      activeHostId: 'host-a',
      activeSessionId: 'acp-1',
      isPageVisible: false,
      isWindowFocused: true,
    }),
    false,
  );
  // Unfocused window -> never suppress
  assert.equal(
    shouldSuppressSessionNotification({
      notificationHostId: 'host-a',
      notificationSessionId: 'acp-1',
      activeHostId: 'host-a',
      activeSessionId: 'acp-1',
      isPageVisible: true,
      isWindowFocused: false,
    }),
    false,
  );
  // Different session -> never suppress
  assert.equal(
    shouldSuppressSessionNotification({
      notificationHostId: 'host-a',
      notificationSessionId: 'acp-2',
      activeHostId: 'host-a',
      activeSessionId: 'acp-1',
      isPageVisible: true,
    }),
    false,
  );
  // Different host with colliding session ID -> never suppress
  assert.equal(
    shouldSuppressSessionNotification({
      notificationHostId: 'host-b',
      notificationSessionId: 'acp-1',
      activeHostId: 'host-a',
      activeSessionId: 'acp-1',
      isPageVisible: true,
    }),
    false,
  );
  // On Workbench home (no active session) or host-wide notification without session -> never suppress
  assert.equal(
    shouldSuppressSessionNotification({
      notificationHostId: 'host-a',
      notificationSessionId: 'acp-1',
      activeHostId: 'host-a',
      activeSessionId: null,
      isPageVisible: true,
    }),
    false,
  );
  assert.equal(
    shouldSuppressSessionNotification({
      notificationHostId: 'host-a',
      notificationSessionId: null,
      notificationKind: 'secret_desktop_only',
      activeHostId: 'host-a',
      activeSessionId: 'acp-1',
      isPageVisible: true,
    }),
    false,
  );

  // 3. Older-host unsupported-RPC error classification
  assert.equal(
    isUnsupportedHostMethodError({
      code: 'invalid_request',
      message: 'Invalid wire request payload: unknown variant `acp_list_files`, expected one of ...',
    }),
    true,
  );
  assert.equal(
    isUnsupportedHostMethodError({
      code: 'invalid_request',
      message: 'Invalid wire request payload: data did not match any variant',
    }),
    true,
  );
  assert.equal(
    isUnsupportedHostMethodError({
      code: 'invalid_request',
      message: "Unknown RPC method 'acp_fork_session'",
    }),
    true,
  );
  assert.equal(
    isUnsupportedHostMethodError({ code: 'unsupported_method', message: 'Not implemented' }),
    true,
  );
  assert.equal(
    isUnsupportedHostMethodError({ code: 'method_not_found', message: 'No handler' }),
    true,
  );
  assert.equal(
    isUnsupportedHostMethodError(new Error('Invalid wire request payload: unknown variant `acp_set_mode`')),
    true,
  );
  assert.equal(
    isUnsupportedHostMethodError('unknown variant `acp_reconnect`'),
    true,
  );

  // Must NOT misclassify validation, red-line, capability, or network errors
  assert.equal(
    isUnsupportedHostMethodError({ code: 'invalid_request', message: 'Missing required field session_id' }),
    false,
  );
  assert.equal(
    isUnsupportedHostMethodError({
      code: 'forbidden_secret_redline',
      message: 'Invalid wire request payload',
    }),
    false,
  );
  assert.equal(
    isUnsupportedHostMethodError({
      code: 'forbidden_unsupported_write',
      message: 'Unsupported write method',
    }),
    false,
  );
  assert.equal(
    isUnsupportedHostMethodError({
      code: 'unsupported_capability',
      message: 'Fork launch requires desktop AppHandle',
    }),
    false,
  );
  assert.equal(
    isUnsupportedHostMethodError({ code: 'host_offline', message: 'Desktop offline' }),
    false,
  );
  assert.equal(isUnsupportedHostMethodError(null), false);
  assert.equal(isUnsupportedHostMethodError(undefined), false);
  assert.equal(isUnsupportedHostMethodError({}), false);
  })();
});

test("Markdown, GFM table, KaTeX math parsing, mobileI18n, and diff path disambiguation", () => {
  // Safe lightweight Markdown parser extracts code blocks, lists, quotes, inline tokens and rejects unsafe javascript: links
  (() => {
  const sample = [
    '## Summary',
    'Updated `authz.rs` with **strict** *checks* and [docs](https://cliora.dev) plus [bad](javascript:alert(1)).',
    '',
    '- First item',
    '- Second item',
    '',
    '> Red line stays desktop-only',
    '',
    '```rust',
    'fn allow_secret() -> bool { false }',
    '```',
  ].join('\n');

  const blocks = parseLightweightMarkdown(sample);
  assert.equal(blocks.length, 5);
  assert.deepEqual(blocks[0], { type: 'heading', level: 2, text: 'Summary' });
  assert.equal(blocks[1].type, 'paragraph');
  assert.deepEqual(blocks[2], { type: 'list', ordered: false, items: ['First item', 'Second item'] });
  assert.deepEqual(blocks[3], { type: 'blockquote', text: 'Red line stays desktop-only' });
  assert.deepEqual(blocks[4], {
    type: 'code',
    language: 'rust',
    code: 'fn allow_secret() -> bool { false }',
  });

  const inline = parseInlineMarkdown(blocks[1].type === 'paragraph' ? blocks[1].text : '');
  assert.ok(inline.some((tok) => tok.type === 'code' && tok.text === 'authz.rs'));
  assert.ok(inline.some((tok) => tok.type === 'bold' && tok.text === 'strict'));
  assert.ok(inline.some((tok) => tok.type === 'italic' && tok.text === 'checks'));
  assert.ok(inline.some((tok) => tok.type === 'link' && tok.href === 'https://cliora.dev'));
  // javascript: link is NOT parsed as a link token
  assert.equal(
    inline.some((tok) => tok.type === 'link' && tok.href.startsWith('javascript:')),
    false,
  );
  })();

  // GFM Markdown table parser handles alignments, escaped/code pipes, padding, mixed blocks, and rejects non-tables (R1)
  (() => {
  const sample = [
    '## Matrix',
    'Intro line right above table:',
    '| Tool | Mode | Score |',
    '| :--- | :---: | ---: |',
    '| `codex | claude` | **ready** | 98 |',
    '| foo \\| bar | [docs](https://cliora.dev) |',
    '| extra | col | 100 | ignored |',
    '- Next list item without blank line',
    '',
    'Col A | Col B',
    '--- | ---',
    '1 | 2',
    '',
    '> Quote after table',
    '',
    '```markdown',
    '| Not | A Table |',
    '| --- | --- |',
    '```',
  ].join('\n');

  const blocks = parseLightweightMarkdown(sample);
  assert.equal(blocks.length, 7);
  assert.deepEqual(blocks[0], { type: 'heading', level: 2, text: 'Matrix' });
  assert.deepEqual(blocks[1], { type: 'paragraph', text: 'Intro line right above table:' });
  assert.deepEqual(blocks[2], {
    type: 'table',
    headers: ['Tool', 'Mode', 'Score'],
    alignments: ['left', 'center', 'right'],
    rows: [
      ['`codex | claude`', '**ready**', '98'],
      ['foo | bar', '[docs](https://cliora.dev)', ''],
      ['extra', 'col', '100'],
    ],
  });
  assert.deepEqual(blocks[3], {
    type: 'list',
    ordered: false,
    items: ['Next list item without blank line'],
  });
  assert.deepEqual(blocks[4], {
    type: 'table',
    headers: ['Col A', 'Col B'],
    alignments: [null, null],
    rows: [['1', '2']],
  });
  assert.deepEqual(blocks[5], { type: 'blockquote', text: 'Quote after table' });
  assert.deepEqual(blocks[6], {
    type: 'code',
    language: 'markdown',
    code: '| Not | A Table |\n| --- | --- |',
  });

  // Header-only table (no body rows)
  const headerOnly = parseLightweightMarkdown('| Name | Value |\n| --- | ---: |');
  assert.deepEqual(headerOnly, [
    {
      type: 'table',
      headers: ['Name', 'Value'],
      alignments: [null, 'right'],
      rows: [],
    },
  ]);

  // Non-tables must NOT be misparsed as tables
  const mismatchedCols = parseLightweightMarkdown('| A | B |\n| --- |\n| 1 | 2 |');
  assert.equal(mismatchedCols.length, 1);
  assert.equal(mismatchedCols[0].type, 'paragraph');

  const setextLike = parseLightweightMarkdown('Heading\n---');
  assert.equal(setextLike.length, 1);
  assert.equal(setextLike[0].type, 'paragraph');

  const nonDelimiter = parseLightweightMarkdown('| A | B |\n| foo | bar |');
  assert.equal(nonDelimiter.length, 1);
  assert.equal(nonDelimiter[0].type, 'paragraph');

  // Inline tokens inside table cell preserve safe links and block javascript: links
  const cellInline = parseInlineMarkdown('[ok](https://cliora.dev) [bad](javascript:alert(1))');
  assert.ok(cellInline.some((tok) => tok.type === 'link' && tok.href === 'https://cliora.dev'));
  assert.equal(
    cellInline.some((tok) => tok.type === 'link' && tok.href.startsWith('javascript:')),
    false,
  );
  })();

  // M2 R5: Rich Markdown parser handles GFM task lists, display/inline KaTeX math with currency guards, and unclosed streaming blocks
  (() => {
  // GFM task lists
  assert.deepEqual(parseTaskListItem('[ ] Todo item'), { checked: false, text: 'Todo item' });
  assert.deepEqual(parseTaskListItem('[x] Done item'), { checked: true, text: 'Done item' });
  assert.deepEqual(parseTaskListItem('[X] Done upper'), { checked: true, text: 'Done upper' });
  assert.equal(parseTaskListItem('Regular bullet'), null);

  // Display math (single-line & multi-line) + streaming unclosed fallback
  const md = [
    'Before $E = mc^2$ and currency $100 and $200 with code `$x^2$`.',
    '',
    '$$',
    '\\sum_{i=1}^n i = \\frac{n(n+1)}{2}',
    '$$',
    '',
    '$$a^2 + b^2 = c^2$$',
    '',
    '$$',
    'unclosed_streaming_math',
  ].join('\n');

  const blocks = parseLightweightMarkdown(md);
  assert.equal(blocks[0].type, 'paragraph');
  assert.deepEqual(blocks[1], { type: 'math', latex: '\\sum_{i=1}^n i = \\frac{n(n+1)}{2}' });
  assert.deepEqual(blocks[2], { type: 'math', latex: 'a^2 + b^2 = c^2' });
  // Unclosed display math stays plain paragraph instead of crashing or swallowing
  assert.equal(blocks[3].type, 'paragraph');
  assert.ok(blocks[3].text.includes('unclosed_streaming_math'));

  // Inline math with currency guard
  const tokens = parseInlineMarkdown(blocks[0].type === 'paragraph' ? blocks[0].text : '');
  assert.ok(tokens.some((tok) => tok.type === 'math' && tok.text === 'E = mc^2'));
  assert.ok(tokens.some((tok) => tok.type === 'code' && tok.text === '$x^2$'));
  // Currency `$100 and $200` MUST NOT become math
  assert.equal(
    tokens.some((tok) => tok.type === 'math' && tok.text.includes('100')),
    false,
  );
  })();

  // T5 R9 / R10: mobileI18n drops desktop @cliora/i18n/catalog, cleans cliora-remote-v1 remnants,
  // and strict markdownContainsMath ignores ordinary $ characters
  (() => {
  const i18nSrc = readMobileI18n();
  assert.doesNotMatch(i18nSrc, /@cliora\/i18n\/catalog/);
  assert.doesNotMatch(i18nSrc, /cliora-remote-v1/);
  const buildDocSrc = fs.readFileSync(
    new URL('../../mobile-app/src-tauri/MOBILE_BUILD.md', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(buildDocSrc, /cliora-remote-v1|cliora-pair:\/\/v1/);

  // Ordinary $ characters, shell prompts, currency, and code blocks must NEVER trigger KaTeX download
  assert.equal(markdownContainsMath('Run `$ npm test` to verify.'), false);
  assert.equal(markdownContainsMath('$ npm test\necho $HOME'), false);
  assert.equal(markdownContainsMath('Budget is $100 to $250 per month.'), false);
  assert.equal(markdownContainsMath('```bash\necho $FOO\n```'), false);
  assert.equal(markdownContainsMath('```tex\n$$x^2 + y^2 = z^2$$\n```'), false);

  // Genuine inline and display LaTeX math DO trigger KaTeX loading
  assert.equal(markdownContainsMath('Euler identity: $e^{i\\pi} + 1 = 0$.'), true);
  assert.equal(markdownContainsMath('$$\nE = mc^2\n$$'), true);
  })();

  // T5 R7: disambiguateDiffPaths prepends minimal distinguishing parent segments only for colliding basenames
  (() => {
  const map = disambiguateDiffPaths([
    'src/authz.rs',
    'packages/alpha/index.ts',
    'packages/beta/index.ts',
    'crates/a/shared/mod.rs',
    'crates/b/shared/mod.rs',
  ]);
  assert.equal(map.get('src/authz.rs')?.label, 'authz.rs');
  assert.equal(map.get('src/authz.rs')?.parentHint, null);
  assert.equal(map.get('packages/alpha/index.ts')?.label, 'alpha/index.ts');
  assert.equal(map.get('packages/beta/index.ts')?.label, 'beta/index.ts');
  assert.equal(map.get('crates/a/shared/mod.rs')?.label, 'a/shared/mod.rs');
  assert.equal(map.get('crates/b/shared/mod.rs')?.label, 'b/shared/mod.rs');
  })();
});

test("relay check without ticket and launcherModels MRU, catalog, readiness, and request builders", async () => {
  // mobile Web checks the relay without a ticket and blocks same-origin code exchange only on a known relay
  await (async () => {
  const previousWindow = globalThis.window;
  const previousFetch = globalThis.fetch;
  const calls = [];
  try {
    globalThis.window = { location: new URL('https://relay.invalid/web?code=synthetic#pair=synthetic') };
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init });
      return Response.json({
        protocol: 'cliora-remote-v2', status: 'ok', active_rooms: 0, max_frame_bytes: 1024,
      });
    };
    const check = checkPairingOrigin();
    await assert.rejects(redeemPairingShortCode('ABCD-1234'), { code: 'short_code_unsupported_origin' });
    assert.equal(await check, 'relay');
    assert.equal(canRedeemSameOriginShortCode(), false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://relay.invalid/healthz');
    assert.equal(calls[0].init.body, undefined);
    assert.equal(calls[0].init.credentials, 'omit');
    assert.equal(calls[0].init.referrerPolicy, 'no-referrer');
    assert.equal(calls[0].init.redirect, 'error');
    globalThis.window.location = new URL('https://desktop.invalid/');
    globalThis.fetch = async () => new Response('<html/>', { status: 404 });
    assert.equal(await checkPairingOrigin(), 'web');
    globalThis.fetch = async () => Response.json({ status: 'ok', protocol: 'cliora-remote-v1' });
    assert.equal(await checkPairingOrigin(), 'web');
    assert.equal(canRedeemSameOriginShortCode(), true);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    globalThis.fetch = previousFetch;
  }
  })();

  // launcherModels: per-host MRU persistence, workspace/project resolution, and adapter capability normalization (R5)
  (() => {
  const store = createMemoryStorage();
  assert.equal(buildLauncherMruStorageKey('host-a'), 'cliora.mobile.launcher.mru.host-a');
  assert.equal(loadLauncherMru('host-a', store), null);

  // Corrupted storage degrades safely to null
  store.setItem(buildLauncherMruStorageKey('host-a'), '{invalid-json');
  assert.equal(loadLauncherMru('host-a', store), null);

  const catalog = {
    generated_at: 1765600000,
    home_directory: '/home/dev',
    projects: [
      {
        id: 'proj-alpha',
        name: 'Alpha',
        path: '/srv/alpha',
        available: true,
        preferredTool: 'codex',
        lastOpened: 10,
        modelOverrides: {},
        selectedProfiles: {},
        appliedProfiles: {},
        reapplyProfiles: {},
        isRemote: false,
        worktrees: [{ name: 'alpha', branch: 'main', path: '/srv/alpha', current: true }],
      },
      {
        id: 'proj-beta',
        name: 'Beta',
        path: '/srv/beta',
        available: true,
        preferredTool: 'claude',
        lastOpened: 20,
        modelOverrides: {},
        selectedProfiles: {},
        appliedProfiles: {},
        reapplyProfiles: {},
        isRemote: false,
        worktrees: [],
      },
    ],
    workspaces: [
      {
        id: 'ws-1',
        name: 'Platform Monorepo',
        revision: 1,
        manifestPath: null,
        manifestRevision: null,
        error: null,
        repositories: [
          {
            id: 'repo-api',
            name: 'api-server',
            favorite: false,
            locations: [
              {
                id: 'loc-1',
                hostId: 'local',
                path: '/srv/ws/api-server',
                projectId: null,
                targetId: null,
                available: true,
                kind: 'repository',
                reason: null,
                worktrees: [{ name: 'api-server', branch: 'main', path: '/srv/ws/api-server', current: true }],
              },
            ],
          },
        ],
      },
    ],
    presets: [
      {
        id: 'preset-strict',
        name: 'Strict',
        protocol: 'v1',
        additionalDirectories: [],
        systemPrompt: null,
        mcpServers: [],
        endpointId: null,
        updatedAt: 100,
      },
    ],
    adapters: [
      {
        descriptor: { id: 'aider', name: 'Aider' },
        installed: true,
        acpSupported: false,
        acpReason: 'Aider only supports interactive terminal',
        yoloSupported: false,
        launchSupported: true,
      },
      {
        descriptor: { id: 'claude', name: 'Claude Code' },
        installed: true,
        acpSupported: true,
        yoloSupported: true,
        launchSupported: true,
      },
      {
        descriptor: { id: 'codex', name: 'Codex CLI' },
        installed: false,
        acpSupported: true,
        yoloSupported: true,
        launchSupported: true,
      },
      // Legacy older-host descriptor without enriched booleans defaults safely to supported
      { descriptor: { id: 'legacy_cli', name: 'Legacy CLI' } },
    ],
    remote_targets: [
      {
        id: 'prod-gpu',
        name: 'Prod GPU',
        host: '10.0.0.9',
        port: 22,
        user: 'ml',
        authMethod: 'key',
        enabled: true,
        createdAt: 1,
        updatedAt: 1,
        projects: [
          {
            id: 'gpu-train',
            targetId: 'prod-gpu',
            name: 'Train',
            path: '/workspace/train',
            updatedAt: 1,
            remoteProjectKey: 'remote:gpu-train',
          },
        ],
      },
    ],
    acp_config_catalog: [],
  };

  const normalized = normalizeCatalogAdapters(catalog.adapters);
  assert.equal(normalized.length, 4);
  assert.equal(normalized[0].acpSupported, false);
  assert.equal(normalized[0].acpReason, 'Aider only supports interactive terminal');
  assert.equal(normalized[2].installed, false);
  assert.equal(normalized[3].installed, true);
  assert.equal(normalized[3].acpSupported, true);

  // Preferred tool skips uninstalled local tool ('codex'), honors installed ('claude'), and allows remote tool
  assert.equal(resolvePreferredToolForProject(catalog.projects[0], normalized, 'claude', 'local'), 'claude');
  assert.equal(resolvePreferredToolForProject(catalog.projects[1], normalized, 'aider', 'local'), 'claude');
  assert.equal(resolvePreferredToolForProject(catalog.projects[0], normalized, 'claude', 'prod-gpu'), 'codex');

  // Without MRU: prefers installed ACP-capable adapter ('claude') over ACP-unsupported ('aider')
  const initialNoMru = resolveInitialLauncherContext(catalog, null);
  assert.equal(initialNoMru.targetId, 'local');
  assert.equal(initialNoMru.locationKind, 'project');
  assert.equal(initialNoMru.projectId, 'proj-alpha');
  assert.equal(initialNoMru.toolId, 'claude');
  assert.equal(initialNoMru.interaction, 'acp');

  // Save per-host MRU for workspace repo + preset and verify restoration isolated per host
  saveLauncherMru(
    'host-a',
    {
      targetId: 'local',
      locationKind: 'workspace',
      projectId: null,
      workspaceId: 'ws-1',
      repositoryId: 'repo-api',
      directory: '/srv/ws/api-server',
      toolId: 'claude',
      interaction: 'acp',
      presetId: 'preset-strict',
      updatedAt: 500,
    },
    store,
  );
  const loadedMru = loadLauncherMru('host-a', store);
  assert.equal(loadedMru?.workspaceId, 'ws-1');
  assert.equal(loadLauncherMru('host-b', store), null);

  const restored = resolveInitialLauncherContext(catalog, loadedMru);
  assert.equal(restored.locationKind, 'workspace');
  assert.equal(restored.workspaceId, 'ws-1');
  assert.equal(restored.repositoryId, 'repo-api');
  assert.equal(restored.presetId, 'preset-strict');

  assert.equal(extractWorkspaceRepos(catalog.workspaces, 'local').length, 1);
  assert.equal(extractWorkspaceRepos(catalog.workspaces, 'prod-gpu').length, 0);
  assert.equal(extractTargetProjects(catalog, 'prod-gpu')[0].id, 'remote:gpu-train');
  })();

  // launcherModels: per-host ACP config catalog merge, live snapshot observation, and pre-launch sanitization (R6)
  (() => {
  const store = createMemoryStorage();
  const snap = {
    toolId: 'claude',
    connection: { preference: 'v1' },
    config: {
      modes: {
        currentModeId: 'architect',
        availableModes: [
          { id: 'architect', name: 'Architect' },
          { id: 'code', name: 'Code' },
        ],
      },
      options: [],
      models: {
        currentModelId: 'claude-sonnet-4',
        availableModels: [
          { modelId: 'claude-sonnet-4', name: 'Claude Sonnet 4' },
          { modelId: 'claude-opus-4', name: 'Claude Opus 4' },
        ],
      },
    },
  };

  const extracted = extractCatalogEntryFromSnapshot(snap, 2000);
  assert.ok(extracted);
  assert.equal(extracted.toolId, 'claude');
  assert.equal(extracted.selectors.length, 2);

  const rec1 = recordObservedAcpConfig('host-a', snap, store, 2000);
  assert.equal(rec1.changed, true);
  // Recording identical selectors again reports changed=false
  const rec2 = recordObservedAcpConfig('host-a', snap, store, 2001);
  assert.equal(rec2.changed, false);
  assert.equal(loadObservedAcpConfigCatalog('host-b', store).length, 0);

  const desktopCatalog = [
    {
      toolId: 'claude',
      protocol: 'v1',
      selectors: [
        {
          selector: 'model',
          configId: 'model',
          options: [{ value: 'older-model', name: 'Older Model' }],
        },
      ],
      updatedAt: 1000,
    },
    {
      toolId: 'codex',
      protocol: 'v1',
      selectors: [
        {
          selector: 'thought_level',
          configId: 'reasoning_effort',
          options: [
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
          ],
        },
      ],
      updatedAt: 3000,
    },
  ];

  const merged = mergeAcpConfigCatalogs(desktopCatalog, rec1.entries);
  const claudeCat = findToolConfigCatalog(merged, 'claude', 'v1');
  assert.ok(claudeCat);
  // Newer mobile-observed catalog (updatedAt=2000) wins over older desktop catalog (updatedAt=1000)
  assert.equal(claudeCat.selectors.length, 2);
  assert.equal(findToolConfigCatalog(merged, 'unknown-tool', 'v1'), null);

  // Pre-launch settings update & sanitization strips selectors not present in tool catalog
  let settings = updatePreLaunchSetting([], 'model', 'claude-opus-4', '__legacy_model__');
  settings = updatePreLaunchSetting(settings, 'thought_level', 'high', 'reasoning');
  const sanitized = sanitizePreLaunchSettings(settings, claudeCat);
  assert.equal(sanitized.length, 1);
  assert.equal(sanitized[0].selector, 'model');
  assert.equal(sanitized[0].value, 'claude-opus-4');
  })();

  // launcherModels: launch readiness guards, PTY attachment block, resume helpers, and clean request builders (R4–R8)
  (() => {
  const baseCaps = deriveCapabilities({
    permission: 'control',
    allowPersistentRules: false,
    connectionState: 'connected',
    sessionLive: true,
  });

  const acpAdapter = {
    id: 'claude',
    name: 'Claude Code',
    installed: true,
    acpSupported: true,
    acpReason: null,
    yoloSupported: true,
    launchSupported: true,
    launchReason: null,
    remoteAcpRefusal: null,
  };
  const ptyOnlyAdapter = {
    ...acpAdapter,
    id: 'aider',
    name: 'Aider',
    acpSupported: false,
    acpReason: 'Terminal only',
    yoloSupported: false,
  };

  // 1. PTY + attachments strictly blocked (never silently drop)
  const ptyAttach = evaluateLaunchReadiness({
    mode: 'new',
    capabilities: baseCaps,
    targetId: 'local',
    interaction: 'terminal',
    permMode: 'normal',
    adapter: acpAdapter,
    toolId: 'claude',
    hasLocation: true,
    attachmentCount: 2,
    worktreeChoice: 'current',
    isGitRepo: true,
    resumeSession: null,
    resumeIsRemote: false,
    resumeFollowUpPrompt: '',
  });
  assert.equal(ptyAttach.canSubmit, false);
  assert.ok(ptyAttach.blockers.some((b) => b.code === 'pty_attachments_unsupported'));

  // 2. ACP-unsupported tool gives explicit blocker with switch_to_pty action
  const acpUnsupported = evaluateLaunchReadiness({
    mode: 'new',
    capabilities: baseCaps,
    targetId: 'local',
    interaction: 'acp',
    permMode: 'normal',
    adapter: ptyOnlyAdapter,
    toolId: 'aider',
    hasLocation: true,
    attachmentCount: 0,
    worktreeChoice: 'current',
    isGitRepo: true,
    resumeSession: null,
    resumeIsRemote: false,
    resumeFollowUpPrompt: '',
  });
  assert.equal(acpUnsupported.canSubmit, false);
  assert.equal(acpUnsupported.blockers[0].code, 'acp_unsupported');
  assert.equal(acpUnsupported.blockers[0].action, 'switch_to_pty');

  // 3. Readonly & offline & locked YOLO strictly blocked
  const readonlyCaps = deriveCapabilities({
    permission: 'readonly',
    allowPersistentRules: false,
    connectionState: 'connected',
  });
  assert.equal(
    evaluateLaunchReadiness({
      mode: 'new',
      capabilities: readonlyCaps,
      targetId: 'local',
      interaction: 'acp',
      permMode: 'normal',
      adapter: acpAdapter,
      toolId: 'claude',
      hasLocation: true,
      attachmentCount: 0,
      worktreeChoice: 'current',
      isGitRepo: true,
      resumeSession: null,
      resumeIsRemote: false,
      resumeFollowUpPrompt: '',
    }).blockers[0].code,
    'readonly',
  );

  // 4. Resume follow-up prompt policy (allowed for local/remote ACP & local PTY, blocked for remote PTY)
  assert.equal(supportsResumeFollowUpPrompt('acp', false), true);
  assert.equal(supportsResumeFollowUpPrompt('acp', true), true);
  assert.equal(supportsResumeFollowUpPrompt('terminal', false), true);
  assert.equal(supportsResumeFollowUpPrompt('terminal', true), false);

  // 5. New session request carries worktree create, attachments, and ACP initial settings
  const newReq = buildNewSessionRequest({
    toolId: 'claude',
    interaction: 'acp',
    targetId: 'local',
    locationKind: 'project',
    projectId: 'proj-cliora',
    workspaceId: null,
    repositoryId: null,
    directory: '/srv/project/cliora',
    worktreeChoice: 'create',
    existingWorktreePath: null,
    worktreeBase: { kind: 'reference', reference: 'main' },
    worktreeBranch: 'feat/mobile-launcher',
    presetId: 'preset-strict',
    permMode: 'normal',
    initialPrompt: 'Implement feature',
    attachments: [{ type: 'image', mime_type: 'image/png', data_base64: 'AAAA' }],
    acpInitialSettings: [{ selector: 'model', configId: 'model', value: 'claude-opus-4' }],
    catalogEntry: {
      toolId: 'claude',
      protocol: 'v1',
      selectors: [{ selector: 'model', configId: 'model', options: [{ value: 'claude-opus-4', name: 'Opus 4' }] }],
      updatedAt: 100,
    },
  });
  assert.equal(newReq.worktree_mode, 'create');
  assert.deepEqual(newReq.worktree_base, { kind: 'reference', reference: 'main' });
  assert.equal(newReq.worktree_branch, 'feat/mobile-launcher');
  assert.equal(newReq.initial_attachments?.length, 1);
  assert.equal(newReq.acp_initial_settings?.length, 1);
  assert.equal(hasExtendedLaunchFields(newReq), true);

  const basicCompat = buildBasicCompatLaunchRequest(newReq);
  assert.equal(hasExtendedLaunchFields(basicCompat), false);
  assert.equal(basicCompat.tool_id, 'claude');

  // 6. Resume request NEVER leaks worktree/attachments and strips remote PTY follow-up
  const remoteHist = {
    id: 'h-rem-1',
    toolId: 'claude',
    nativeId: 'nat-rem-1',
    title: 'Train model',
    cwd: '/workspace/train',
    projectId: 'remote:gpu-proj',
    updatedAt: 200,
    messageCount: 4,
  };
  assert.equal(isRemoteHistorySession(remoteHist), true);
  assert.equal(
    resolveRemoteTargetIdForHistory(remoteHist, {
      generated_at: 1,
      projects: [],
      workspaces: [],
      presets: [],
      adapters: [],
      remote_targets: [
        {
          id: 'prod-gpu',
          name: 'Prod GPU',
          host: '10.0.0.9',
          port: 22,
          user: 'ml',
          authMethod: 'key',
          enabled: true,
          createdAt: 1,
          updatedAt: 1,
          projects: [{ id: 'gpu-proj', targetId: 'prod-gpu', name: 'Train', path: '/workspace/train', updatedAt: 1 }],
        },
      ],
    }),
    'prod-gpu',
  );
  const remotePtyResume = buildResumeSessionRequest({
    session: remoteHist,
    interaction: 'terminal',
    presetId: 'preset-strict',
    permMode: 'normal',
    followUpPrompt: 'Should not be sent on remote PTY',
    catalog: null,
  });
  assert.equal(remotePtyResume.initial_prompt, null);
  assert.equal(remotePtyResume.worktree_mode, null);
  assert.equal(remotePtyResume.worktree_path, null);
  assert.equal(remotePtyResume.preset_id, null);

  // 6b. Remote PTY resume readiness guard: typing follow-up in ACP then switching to Remote PTY blocks until switched back to ACP or cleared
  const remoteAcpWithFollowUp = evaluateLaunchReadiness({
    mode: 'resume',
    capabilities: baseCaps,
    targetId: 'prod-gpu',
    interaction: 'acp',
    permMode: 'normal',
    adapter: acpAdapter,
    toolId: 'claude',
    hasLocation: true,
    attachmentCount: 0,
    worktreeChoice: 'current',
    isGitRepo: false,
    resumeSession: remoteHist,
    resumeIsRemote: true,
    resumeFollowUpPrompt: 'Continue training with lr=1e-4',
  });
  assert.equal(remoteAcpWithFollowUp.canSubmit, true);
  assert.equal(remoteAcpWithFollowUp.blockers.length, 0);

  const remotePtyWithFollowUp = evaluateLaunchReadiness({
    mode: 'resume',
    capabilities: baseCaps,
    targetId: 'prod-gpu',
    interaction: 'terminal',
    permMode: 'normal',
    adapter: acpAdapter,
    toolId: 'claude',
    hasLocation: true,
    attachmentCount: 0,
    worktreeChoice: 'current',
    isGitRepo: false,
    resumeSession: remoteHist,
    resumeIsRemote: true,
    resumeFollowUpPrompt: 'Continue training with lr=1e-4',
  });
  assert.equal(remotePtyWithFollowUp.canSubmit, false);
  assert.equal(remotePtyWithFollowUp.blockers[0].code, 'remote_pty_followup_unsupported');
  assert.equal(remotePtyWithFollowUp.blockers[0].action, 'switch_to_acp');

  const remotePtyOnlyWithFollowUp = evaluateLaunchReadiness({
    mode: 'resume',
    capabilities: baseCaps,
    targetId: 'prod-gpu',
    interaction: 'terminal',
    permMode: 'normal',
    adapter: ptyOnlyAdapter,
    toolId: 'aider',
    hasLocation: true,
    attachmentCount: 0,
    worktreeChoice: 'current',
    isGitRepo: false,
    resumeSession: { ...remoteHist, toolId: 'aider' },
    resumeIsRemote: true,
    resumeFollowUpPrompt: 'Continue aider session',
  });
  assert.equal(remotePtyOnlyWithFollowUp.canSubmit, false);
  assert.equal(remotePtyOnlyWithFollowUp.blockers[0].code, 'remote_pty_followup_unsupported');
  assert.equal(remotePtyOnlyWithFollowUp.blockers[0].action, 'clear_followup');

  const remotePtyClearedFollowUp = evaluateLaunchReadiness({
    mode: 'resume',
    capabilities: baseCaps,
    targetId: 'prod-gpu',
    interaction: 'terminal',
    permMode: 'normal',
    adapter: acpAdapter,
    toolId: 'claude',
    hasLocation: true,
    attachmentCount: 0,
    worktreeChoice: 'current',
    isGitRepo: false,
    resumeSession: remoteHist,
    resumeIsRemote: true,
    resumeFollowUpPrompt: '   ',
  });
  assert.equal(remotePtyClearedFollowUp.canSubmit, true);
  assert.equal(remotePtyClearedFollowUp.blockers.length, 0);

  // 7. History merging/filtering and parent directory traversal
  const mergedHist = mergeHistorySessions([remoteHist], [remoteHist], null);
  assert.equal(mergedHist.length, 1);
  assert.equal(filterResumeHistory(mergedHist, 'train', 'claude').length, 1);
  assert.equal(filterResumeHistory(mergedHist, 'train', 'codex').length, 0);

  assert.equal(computeParentDirectory('/srv/project/cliora'), '/srv/project');
  assert.equal(computeParentDirectory('/srv/project/cliora/'), '/srv/project');
  assert.equal(computeParentDirectory('/srv'), '/');
  assert.equal(computeParentDirectory('/'), null);
  assert.equal(computeParentDirectory('C:\\work\\repo'), 'C:\\work');
  assert.equal(computeParentDirectory('C:\\'), null);
  })();
});

test("Windows verbatim path normalization, permission brake, Git write gate, and PWA SW/push safety", () => {
  // R1 & R2: strips Windows verbatim prefixes, handles mixed slashes/UNC parents, and removes microphone/speech permissions
  (() => {
  // Windows verbatim prefix stripping
  assert.equal(stripWindowsVerbatimPrefix('\\\\?\\C:\\Users\\dev\\repo'), 'C:\\Users\\dev\\repo');
  assert.equal(stripWindowsVerbatimPrefix('\\\\?\\UNC\\fileserver\\share\\proj'), '\\\\fileserver\\share\\proj');
  assert.equal(stripWindowsVerbatimPrefix('\\\\?\\unc\\fileserver\\share\\proj'), '\\\\fileserver\\share\\proj');
  assert.equal(stripWindowsVerbatimPrefix('/srv/project/cliora'), '/srv/project/cliora');

  // computeParentDirectory with verbatim prefixes, UNC share roots, and mixed slashes
  assert.equal(computeParentDirectory('\\\\?\\C:\\Users\\dev\\repo'), 'C:\\Users\\dev');
  assert.equal(computeParentDirectory('\\\\?\\C:\\Users'), 'C:\\');
  assert.equal(computeParentDirectory('\\\\?\\C:\\'), null);
  assert.equal(computeParentDirectory('C:\\Users/dev\\cliora'), 'C:\\Users\\dev');
  assert.equal(computeParentDirectory('C:/Users\\dev/cliora'), 'C:\\Users\\dev');
  assert.equal(computeParentDirectory('C:/Users'), 'C:\\');
  assert.equal(computeParentDirectory('C:/'), null);
  assert.equal(computeParentDirectory('\\\\?\\UNC\\srv\\share\\dir\\sub'), '\\\\srv\\share\\dir');
  assert.equal(computeParentDirectory('\\\\?\\UNC\\srv\\share\\dir'), '\\\\srv\\share');
  assert.equal(computeParentDirectory('\\\\?\\UNC\\srv\\share'), null);
  assert.equal(computeParentDirectory('\\\\srv\\share\\'), null);

  // companionModels display helpers strip verbatim prefixes cleanly
  assert.equal(formatCompactPath('\\\\?\\C:\\'), 'C:\\');
  assert.equal(formatCompactPath('\\\\?\\C:\\Users\\dev\\cliora'), '…/dev/cliora');
  assert.equal(extractDirectoryBasename('\\\\?\\C:\\Users\\dev\\cliora'), 'cliora');
  assert.equal(extractDirectoryBasename('\\\\?\\C:\\', 'root'), 'root');

  // Request builders never leak \\?\ prefixes downstream
  const req = buildNewSessionRequest({
    toolId: 'claude',
    interaction: 'acp',
    targetId: 'local',
    locationKind: 'custom',
    projectId: null,
    workspaceId: null,
    repositoryId: null,
    directory: '\\\\?\\C:\\Users\\dev\\cliora',
    worktreeChoice: 'existing',
    existingWorktreePath: '\\\\?\\C:\\Users\\dev\\cliora-wt',
    worktreeBase: null,
    worktreeBranch: '',
    presetId: null,
    permMode: 'normal',
    initialPrompt: 'hi',
    attachments: [],
    acpInitialSettings: [],
    catalogEntry: null,
  });
  assert.equal(req.directory, 'C:\\Users\\dev\\cliora');
  assert.equal(req.worktree_path, 'C:\\Users\\dev\\cliora-wt');

  // Defense-in-depth: pre-upgrade Windows MRU & older-host catalog project/worktree paths strip \\?\
  const mruMem = new Map();
  const mruStore = {
    getItem: (k) => mruMem.get(k) ?? null,
    setItem: (k, v) => { mruMem.set(k, v); },
    removeItem: (k) => { mruMem.delete(k); },
  };
  mruStore.setItem(
    buildLauncherMruStorageKey('win-host'),
    JSON.stringify({
      targetId: 'local',
      locationKind: 'custom',
      projectId: null,
      workspaceId: null,
      repositoryId: null,
      directory: '\\\\?\\C:\\Users\\dev\\legacy-mru',
      toolId: 'claude',
      interaction: 'acp',
      presetId: null,
      updatedAt: 100,
    }),
  );
  const loadedMru = loadLauncherMru('win-host', mruStore);
  assert.equal(loadedMru?.directory, 'C:\\Users\\dev\\legacy-mru');

  const resolvedFromRawMru = resolveInitialLauncherContext(
    { generated_at: 1, projects: [], workspaces: [], presets: [], adapters: [] },
    {
      targetId: 'local',
      locationKind: 'custom',
      projectId: null,
      workspaceId: null,
      repositoryId: null,
      directory: '\\\\?\\UNC\\fileserver\\share\\raw-mru',
      toolId: 'claude',
      interaction: 'acp',
      presetId: null,
      updatedAt: 100,
    },
  );
  assert.equal(resolvedFromRawMru.customDirectory, '\\\\fileserver\\share\\raw-mru');

  const extractedProjects = extractTargetProjects(
    {
      generated_at: 1,
      projects: [
        {
          id: 'p-win',
          name: 'WinProj',
          path: '\\\\?\\C:\\Users\\dev\\win-proj',
          available: true,
          preferredTool: null,
          lastOpened: 1,
          modelOverrides: {},
          selectedProfiles: {},
          appliedProfiles: {},
          reapplyProfiles: {},
          worktrees: [
            { name: 'wt-1', branch: 'feat', path: '\\\\?\\C:\\Users\\dev\\win-proj-wt', current: false },
          ],
        },
      ],
      workspaces: [],
      presets: [],
      adapters: [],
    },
    'local',
  );
  assert.equal(extractedProjects[0].path, 'C:\\Users\\dev\\win-proj');
  assert.equal(extractedProjects[0].worktrees?.[0].path, 'C:\\Users\\dev\\win-proj-wt');

  const extractedWsRepos = extractWorkspaceRepos(
    [
      {
        id: 'ws-1',
        name: 'WinWS',
        repositories: [
          {
            id: 'repo-1',
            name: 'Repo1',
            locations: [
              {
                path: '\\\\?\\C:\\Users\\dev\\ws-repo',
                available: true,
                worktrees: [
                  { name: 'wt-ws', branch: 'main', path: '\\\\?\\C:\\Users\\dev\\ws-repo-wt', current: true },
                ],
              },
            ],
          },
        ],
      },
    ],
    'local',
  );
  assert.equal(extractedWsRepos[0].directory, 'C:\\Users\\dev\\ws-repo');
  assert.equal(extractedWsRepos[0].worktrees[0].path, 'C:\\Users\\dev\\ws-repo-wt');

  const compatReq = buildBasicCompatLaunchRequest({
    ...req,
    directory: '\\\\?\\C:\\Users\\dev\\compat',
    worktree_path: '\\\\?\\C:\\Users\\dev\\compat-wt',
  });
  assert.equal(compatReq.directory, 'C:\\Users\\dev\\compat');
  assert.equal(compatReq.worktree_path, 'C:\\Users\\dev\\compat-wt');

  // R1: Android/iOS release manifest & plist contracts omit microphone & speech recognition
  assert.ok(!REQUIRED_ANDROID_PERMISSIONS.includes('android.permission.RECORD_AUDIO'));
  assert.ok(!OPTIONAL_ANDROID_FEATURES.includes('android.hardware.microphone'));
  assert.ok(!('NSMicrophoneUsageDescription' in REQUIRED_IOS_PLIST_STRINGS));
  assert.ok(!('NSSpeechRecognitionUsageDescription' in REQUIRED_IOS_PLIST_STRINGS));
  })();

  // M2 R2/R3/R14/R16: Permission profile emergency brake, Git write high-risk gate, line-range mention, and custom agent badge
  (() => {
  // R3 line-range mention formatting
  assert.equal(formatWorkspaceLineRangeMention('src/App.tsx', 12), '@src/App.tsx:L12');
  assert.equal(formatWorkspaceLineRangeMention('/src/App.tsx', 12, 25), '@src/App.tsx:L12-L25');
  assert.equal(formatWorkspaceLineRangeMention('src/App.tsx', 25, 12), '@src/App.tsx:L12-L25');

  // R2 & R14 capabilities
  const ctrlBasic = deriveCapabilities({
    permission: 'control',
    allowPersistentRules: false,
    connectionState: 'connected',
  });
  const ctrlHighRisk = deriveCapabilities({
    permission: 'control',
    allowPersistentRules: true,
    connectionState: 'connected',
  });
  const readonlyCaps = deriveCapabilities({
    permission: 'readonly',
    allowPersistentRules: true,
    connectionState: 'connected',
  });

  assert.equal(ctrlBasic.canGitWrite, false);
  assert.equal(ctrlBasic.canUpgradePermissionProfile, false);
  assert.equal(ctrlBasic.canDowngradePermissionProfile, true);
  assert.equal(ctrlBasic.canManageSession, true);
  assert.equal(ctrlHighRisk.canGitWrite, true);
  assert.equal(ctrlHighRisk.canUpgradePermissionProfile, true);
  assert.equal(readonlyCaps.canGitWrite, false);
  assert.equal(readonlyCaps.canDowngradePermissionProfile, false);
  assert.equal(readonlyCaps.canManageSession, false);

  // R14 emergency brake downgrade vs gated upgrade
  assert.equal(resolveSessionPermissionProfile({ autoApprove: false }), 'manual');
  assert.equal(resolveSessionPermissionProfile({ autoApprove: true }), 'auto_yolo');
  assert.equal(
    resolveSessionPermissionProfile({ permissionProfile: 'workspace_safe', autoApprove: false }),
    'workspace_safe',
  );

  // Emergency brake: switch to Manual is ALWAYS allowed under Control (from WorkspaceSafe or AutoYolo)
  assert.deepEqual(
    evaluatePermissionProfileSwitch({
      current: 'workspace_safe',
      target: 'manual',
      capabilities: ctrlBasic,
    }),
    { allowed: true },
  );
  assert.deepEqual(
    evaluatePermissionProfileSwitch({
      current: 'auto_yolo',
      target: 'manual',
      capabilities: ctrlBasic,
    }),
    { allowed: true },
  );
  // Any non-noop switch to WorkspaceSafe or AutoYolo (including auto_yolo -> workspace_safe)
  // requires HighRiskPersistent, matching backend authz.rs
  assert.deepEqual(
    evaluatePermissionProfileSwitch({
      current: 'manual',
      target: 'workspace_safe',
      capabilities: ctrlBasic,
    }),
    { allowed: false, reason: 'high_risk_locked' },
  );
  assert.deepEqual(
    evaluatePermissionProfileSwitch({
      current: 'auto_yolo',
      target: 'workspace_safe',
      capabilities: ctrlBasic,
    }),
    { allowed: false, reason: 'high_risk_locked' },
  );
  // Both Manual -> WorkspaceSafe and AutoYolo -> WorkspaceSafe allowed with HighRiskPersistent
  assert.deepEqual(
    evaluatePermissionProfileSwitch({
      current: 'manual',
      target: 'workspace_safe',
      capabilities: ctrlHighRisk,
    }),
    { allowed: true },
  );
  assert.deepEqual(
    evaluatePermissionProfileSwitch({
      current: 'auto_yolo',
      target: 'workspace_safe',
      capabilities: ctrlHighRisk,
    }),
    { allowed: true },
  );
  // Locked runtime adapter refuses switch
  assert.deepEqual(
    evaluatePermissionProfileSwitch({
      current: 'auto_yolo',
      target: 'manual',
      capabilities: ctrlHighRisk,
      locked: true,
    }),
    { allowed: false, reason: 'locked' },
  );
  // Readonly cannot switch
  assert.deepEqual(
    evaluatePermissionProfileSwitch({
      current: 'workspace_safe',
      target: 'manual',
      capabilities: readonlyCaps,
    }),
    { allowed: false, reason: 'readonly' },
  );

  // R16 read-only custom stdio agent normalization
  const normalized = normalizeCatalogAdapters([
    { id: 'custom-local-bot', name: 'Local Bot', installed: true, acp: true, custom: true },
    { id: 'claude', name: 'Claude Code', installed: true, acp: true },
  ]);
  assert.equal(normalized[0].custom, true);
  assert.equal(normalized[1].custom, false);
  })();

  // M2 R7/R9: PWA Service Worker cache safety policy, deep-link routing, and Web Push HTTPS guard
  (() => {
  const origin = 'https://studio.tailnet.ts.net';

  // Allowed static shell assets
  assert.equal(
    classifySwRequestCachePolicy({ url: `${origin}/assets/index-abc.js`, origin, method: 'GET' }),
    'cache_first_asset',
  );
  assert.equal(
    classifySwRequestCachePolicy({ url: `${origin}/icons/icon-192.png`, origin, method: 'GET' }),
    'network_first_static',
  );
  assert.equal(
    classifySwRequestCachePolicy({ url: `${origin}/manifest.webmanifest`, origin, method: 'GET' }),
    'network_first_static',
  );
  assert.equal(
    classifySwRequestCachePolicy({ url: `${origin}/`, origin, method: 'GET', mode: 'navigate' }),
    'navigate_shell',
  );

  // Strictly forbidden: pairing tickets, short codes, #pair=, /api/*, /ws, POST, auth headers, cross-origin, sw.js
  for (const forbidden of [
    { url: `${origin}/api/pair-code`, method: 'POST' },
    { url: `${origin}/api/pair-code`, method: 'GET' },
    { url: `${origin}/api/push/subscribe`, method: 'POST' },
    { url: `${origin}/ws`, method: 'GET' },
    { url: `${origin}/#pair=secret-ticket-payload`, method: 'GET', mode: 'navigate' },
    { url: `${origin}/?pair=secret-ticket`, method: 'GET', mode: 'navigate' },
    { url: `${origin}/?ticket=abc`, method: 'GET', mode: 'navigate' },
    { url: `${origin}/assets/index.js`, method: 'GET', hasAuthorizationHeader: true },
    { url: 'https://evil.example.com/assets/index.js', method: 'GET' },
    { url: `${origin}/sw.js`, method: 'GET' },
  ]) {
    assert.equal(
      classifySwRequestCachePolicy({ origin, ...forbidden }),
      'skip',
      `Expected SW cache policy to SKIP ${forbidden.method} ${forbidden.url}`,
    );
  }

  // Deep-link round-trip
  const dlUrl = buildDeepLinkUrl({
    hostId: 'host-studio',
    sessionId: 'acp-main',
    sessionKind: 'acp',
    kind: 'approval',
  });
  assert.equal(dlUrl, '/?hostId=host-studio&sessionId=acp-main&sessionKind=acp&kind=approval');
  assert.deepEqual(parseDeepLinkParams(dlUrl.slice(1)), {
    hostId: 'host-studio',
    sessionId: 'acp-main',
    sessionKind: 'acp',
    kind: 'approval',
  });
  assert.equal(parseDeepLinkParams('?foo=bar'), null);

  // Web Push HTTPS context check
  assert.deepEqual(
    evaluateWebPushContextSupport({
      protocol: 'http:',
      hostname: '192.168.1.20',
      isSecureContext: false,
      hasServiceWorker: true,
      hasPushManager: true,
      hasNotification: true,
    }),
    { supported: false, reason: 'insecure_http' },
  );
  assert.deepEqual(
    evaluateWebPushContextSupport({
      protocol: 'https:',
      hostname: 'studio.tailnet.ts.net',
      isSecureContext: true,
      hasServiceWorker: true,
      hasPushManager: true,
      hasNotification: true,
    }),
    { supported: true, reason: 'ok' },
  );
  // Native Tauri Android/iOS origins report native_app (never insecure_http)
  assert.deepEqual(
    evaluateWebPushContextSupport({
      protocol: 'http:',
      hostname: 'tauri.localhost',
      isSecureContext: false,
      hasServiceWorker: false,
      hasPushManager: false,
      hasNotification: false,
    }),
    { supported: false, reason: 'native_app' },
  );
  assert.deepEqual(
    evaluateWebPushContextSupport({
      protocol: 'tauri:',
      hostname: 'localhost',
      isSecureContext: true,
      hasServiceWorker: false,
      hasPushManager: false,
      hasNotification: false,
    }),
    { supported: false, reason: 'native_app' },
  );
  assert.deepEqual(
    evaluateWebPushContextSupport({
      protocol: 'https:',
      hostname: 'studio.tailnet.ts.net',
      isSecureContext: true,
      isNativeApp: true,
      hasServiceWorker: true,
      hasPushManager: true,
      hasNotification: true,
    }),
    { supported: false, reason: 'native_app' },
  );

  // Base64url VAPID key conversion round-trip
  const sampleBytes = new Uint8Array([4, 1, 2, 3, 250, 251, 252, 253, 254, 255]);
  const b64u = arrayBufferToBase64Url(sampleBytes.buffer);
  assert.ok(!b64u.includes('+') && !b64u.includes('/') && !b64u.includes('='));
  assert.deepEqual(Array.from(urlBase64ToUint8Array(b64u)), Array.from(sampleBytes));
  })();
});

test("subagent group alignment, desensitized push formatting, and media/image budget helpers", () => {
  // R7 & R11: mobile companion aligns with shared subagentGroup / nested parent tree, compact Plan, Sheet/Drawer deep inspection, and removes launcher kbd-hint
  (() => {
  // 1. Shared timelineModel keeps parallel subagents outside Process at fixed position and builds nested parent tree
  const timeline = [
    { kind: 'message', id: 'u1', role: 'user', text: 'Run parallel checks', truncated: false, turnId: 't1', subagent: null },
    { kind: 'tool', id: 'tool-1', callId: 'c1', title: 'Read package.json', toolKind: 'read', status: 'completed', content: [], locations: [], rawInput: null, capabilities: [], turnId: 't1', subagent: null },
    { kind: 'subagent', id: 'sub-a', sessionId: 'child-a', parent: null, title: 'Auditor A', state: 'completed', stopReason: 'end_turn', summary: 'Clean', capabilities: [], turnId: 't1' },
    { kind: 'subagent', id: 'sub-a-nested', sessionId: 'child-a-1', parent: 'child-a', title: 'Nested Verifier', state: 'completed', stopReason: 'end_turn', summary: 'Verified', capabilities: [], turnId: 't1' },
    { kind: 'tool', id: 'tool-nested', callId: 'cn1', title: 'Check diff', toolKind: 'read', status: 'completed', content: [], locations: [], rawInput: null, capabilities: [], turnId: 't1', subagent: 'child-a-1' },
    { kind: 'subagent', id: 'sub-b', sessionId: 'child-b', parent: null, title: 'Auditor B', state: 'completed', stopReason: 'end_turn', summary: 'OK', capabilities: [], turnId: 't1' },
    { kind: 'message', id: 'a1', role: 'agent', text: 'All done.', truncated: false, turnId: 't1', subagent: null },
    { kind: 'turn', id: 'end-1', turnId: 't1', reason: 'end_turn', subagent: null },
  ];

  const segments = buildSegments(timeline, { turnOpen: false, pending: [], unifiedProcess: true });
  const group = segments.find((seg) => seg.kind === 'subagentGroup');
  assert.ok(group && group.kind === 'subagentGroup', 'Expected parallel top-level subagents to group into subagentGroup');
  assert.equal(group.subagents.length, 2, 'Nested child subagent must not flatten to top-level group');
  assert.equal(group.subagents[0].nestedSubagents?.length, 1);
  assert.equal(group.subagents[0].nestedSubagents?.[0].item.sessionId, 'child-a-1');
  assert.equal(group.subagents[0].nestedSubagents?.[0].children.length, 1);

  const flat = flattenSubagentSegments(segments);
  const foundNested = findSubagentInTree(flat, 'child-a-1');
  assert.ok(foundNested, 'findSubagentInTree must locate nested child subagents');
  assert.equal(foundNested.ancestors.length, 1);
  assert.equal(foundNested.ancestors[0].item.sessionId, 'child-a');

  // 2. Verify clean-room Mobile PWA uses modular CSS tokens & ChatTimeline + ChatScreen
  const i18nSrc = readMobileI18n();
  const tokensSrc = fs.readFileSync(
    new URL('../../mobile-app/src/styles/tokens.css', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(i18nSrc, /launch\.promptHintWide/);
  assert.match(tokensSrc, /--acp-composer-radius/);

  const timelineSrc = fs.readFileSync(
    new URL('../../mobile-app/src/components/ChatTimeline.tsx', import.meta.url),
    'utf8',
  );
  const chatSrc = fs.readFileSync(
    new URL('../../mobile-app/src/components/ChatScreen.tsx', import.meta.url),
    'utf8',
  );
  assert.match(timelineSrc, /seg\.kind === 'subagentGroup'/);
  assert.match(timelineSrc, /unifiedProcess: true/);
  assert.match(chatSrc, /testId="step-detail-sheet"/);
  })();

  // T5 R7: desensitized push formatting shows host_name + closed-set event_kind and strips secrets; iOS non-standalone gets Add to Home Screen guidance
  (() => {
  const formatted = formatDesensitizedPushNotification(
    {
      host_name: 'Studio-Mac {{cliora-secret:API_KEY}}\n',
      event_kind: 'approval',
      title: 'UNTRUSTED RAW PROMPT TEXT',
      body: 'rm -rf /secret/path',
    },
    'zh',
  );
  assert.equal(formatted.title, 'Cliora · Studio-Mac');
  assert.equal(formatted.body, '等待权限审批');
  assert.ok(!formatted.title.includes('cliora-secret'));
  assert.ok(!formatted.body.includes('UNTRUSTED'));
  assert.ok(!formatted.body.includes('rm -rf'));

  const enCompleted = formatDesensitizedPushNotification(
    { host_name: 'BuildBox', event_kind: 'completed' },
    'en',
  );
  assert.equal(enCompleted.title, 'Cliora · BuildBox');
  assert.equal(enCompleted.body, 'Task completed');

  const iosSupport = evaluateWebPushContextSupport({
    protocol: 'https:',
    hostname: 'relay.example.com',
    isSecureContext: true,
    isNativeApp: false,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1',
    isStandalone: false,
    hasServiceWorker: true,
    hasPushManager: false,
    hasNotification: false,
  });
  assert.deepEqual(iosSupport, { supported: false, reason: 'ios_requires_homescreen' });
  })();

  // T5 R8: image compressor helpers, aggregate payload budget, HEIC detection, voice support detection, and protocol_version_mismatch classification
  (() => {
  assert.equal(isHeicImageFile({ name: 'IMG_001.HEIC', type: '' }), true);
  assert.equal(isHeicImageFile({ name: 'photo.heif', type: 'image/heif' }), true);
  assert.equal(isHeicImageFile({ name: 'shot.png', type: 'image/png' }), false);

  assert.deepEqual(computeScaledDimensions(4000, 3000, 2000), { width: 2000, height: 1500, scaled: true });
  assert.deepEqual(computeScaledDimensions(800, 600, 2048), { width: 800, height: 600, scaled: false });
  assert.equal(formatCompactImageSize(2 * 1024 * 1024), '2.0 MB');

  assert.equal(checkAggregateImageBudget(1_000_000, 1_000_000).ok, true);
  assert.equal(checkAggregateImageBudget(MAX_AGGREGATE_ENCODED_IMAGE_BYTES - 100, 500).ok, false);

  assert.equal(classifyConnectionReason('protocol_version_mismatch').code, 'protocol_version_mismatch');
  assert.equal(
    classifyPairingError({ code: 'protocol_version_mismatch', message: 'Protocol version mismatch' }),
    'protocol_version_mismatch',
  );
  })();
});

test("MobileSessionStore streaming isolation, unhydrated delta buffering, and summary reconciliation", () => {
  // T5 R9: MobileSessionStore isolates streaming deltas from App meta listeners, deduplicates config fingerprints, and caches per host
  (() => {
  const store = new MobileSessionStore();
  let listCalls = 0;
  let sessionCalls = 0;
  let ptyOutputCalls = 0;
  const unsubList = store.subscribeAcpList('host-a', () => { listCalls += 1; });
  const unsubSession = store.subscribeAcpSession('host-a', 'acp-1', () => { sessionCalls += 1; });
  const unsubPty = store.subscribePtyOutput('host-a', 'pty-1', () => { ptyOutputCalls += 1; });

  const stub = acpSummaryToStubSnapshot({
    id: 'acp-1',
    tool_id: 'claude',
    directory: '/srv/a',
    state: 'running',
    title: 'Fix bug',
    archived: false,
    pending_count: 0,
    timeline_count: 1,
    seq: 1,
    updated_at: 1765600000,
    has_ssh_owner: false,
    end_reason: '',
    permission_profile: 'manual',
    permission_profile_locked: false,
  });
  store.setAcpSnapshot('host-a', {
    ...stub,
    seq: 1,
    timeline: [
      { kind: 'message', id: 'm1', role: 'agent', text: 'Hello', truncated: false, turnId: 't1', subagent: null },
    ],
  });
  assert.equal(listCalls, 1);
  assert.equal(sessionCalls, 1);

  // Queue 5 streaming token deltas; flush once per frame -> session listener fires once, list listener fires 0 times!
  for (let i = 0; i < 5; i += 1) {
    store.queueAcpEvent('host-a', 'acp-1', {
      kind: 'chunk',
      sessionId: 'acp-1',
      seq: 2 + i,
      messageId: 'm1',
      role: 'agent',
      text: ` token${i}`,
      turnId: 't1',
      subagent: null,
    });
  }
  store.flushNow();
  assert.equal(sessionCalls, 2, 'batched streaming deltas should notify session subscriber once');
  assert.equal(listCalls, 1, 'streaming text deltas must NOT re-render App/Workbench list');
  assert.match(store.getAcpSession('host-a', 'acp-1')?.timeline[0]?.text ?? '', /token4/);

  // PTY output batching never triggers ACP list
  store.queuePtyOutput('host-a', 'pty-1', 0, 'aGVsbG8=');
  store.queuePtyOutput('host-a', 'pty-1', 5, 'd29ybGQ=');
  store.flushNow();
  assert.equal(ptyOutputCalls, 1);
  assert.equal(store.getPtyOutputChunks('host-a', 'pty-1').length, 2);
  assert.equal(listCalls, 1);

  // Config fingerprint stays identical when only timeline changes
  const fp1 = computeAcpConfigFingerprint(store.getAcpSession('host-a', 'acp-1'));
  const fp2 = computeAcpConfigFingerprint(store.getAcpSession('host-a', 'acp-1'));
  assert.equal(fp1, fp2);

  // Per-host snapshot cache stays intact when another host syncs
  store.applyWorkbenchSummary('host-b', {
    host_id: 'host-b',
    host_name: 'Host B',
    generated_at: 1765600100,
    attention: [],
    secret_notices: [],
    acp_sessions: [],
    pty_sessions: [],
    pty_grids: [],
    unattached_remote_sessions: [],
  });
  assert.ok(store.getAcpSession('host-a', 'acp-1'), 'host-a cache must survive host-b sync');

  unsubList();
  unsubSession();
  unsubPty();
  })();

  // T5-A2 R9: MobileSessionStore buffers unhydrated deltas until full snapshot arrives and reconciles summary pending counts
  (() => {
  const store = new MobileSessionStore();

  // 1. Seed unhydrated summary stub (seq: 0, timeline: [], acpHydrated: false)
  store.applyWorkbenchSummary('host-1', {
    host_id: 'host-1',
    host_name: 'Host 1',
    generated_at: 1765600200,
    attention: [],
    secret_notices: [],
    acp_sessions: [
      {
        id: 'acp-stream',
        tool_id: 'claude',
        directory: '/srv/proj',
        state: 'running',
        title: 'Streaming task',
        archived: false,
        pending_count: 1,
        timeline_count: 20,
        seq: 100,
        updated_at: 1765600200,
        has_ssh_owner: false,
        end_reason: '',
        permission_profile: 'manual',
        permission_profile_locked: false,
      },
    ],
    pty_sessions: [],
    pty_grids: [],
    unattached_remote_sessions: [],
  });
  assert.equal(store.isSessionHydrated('host-1', 'acp-stream'), false);
  assert.equal(store.getAcpSession('host-1', 'acp-stream')?.seq, 0);

  // 2. Live non-snapshot deltas (seq 99 older than snapshot, seq 101 newer than snapshot) arrive BEFORE acp_get_snapshot returns
  store.queueAcpEvent('host-1', 'acp-stream', {
    kind: 'chunk',
    sessionId: 'acp-stream',
    seq: 99,
    messageId: 'm-hist',
    role: 'agent',
    text: ' DUPLICATE_SHOULD_SKIP',
    turnId: 't1',
    subagent: null,
  });
  store.flushNow();
  store.applyAcpDeltaEvents('host-1', 'acp-stream', [
    {
      kind: 'chunk',
      sessionId: 'acp-stream',
      seq: 101,
      messageId: 'm-hist',
      role: 'agent',
      text: ' +delta101',
      turnId: 't1',
      subagent: null,
    },
  ]);

  // Unhydrated stub must NOT advance seq or become marked hydrated from non-snapshot deltas
  assert.equal(store.isSessionHydrated('host-1', 'acp-stream'), false);
  assert.equal(store.getAcpSession('host-1', 'acp-stream')?.seq, 0);
  assert.equal(store.getAcpSession('host-1', 'acp-stream')?.timeline.length, 0);

  // 3. Full snapshot resolves at seq 100 -> must NOT be discarded, must replay seq 101 and skip seq 99
  const stub = acpSummaryToStubSnapshot({
    id: 'acp-stream',
    tool_id: 'claude',
    directory: '/srv/proj',
    state: 'running',
    title: 'Streaming task',
    archived: false,
    pending_count: 1,
    timeline_count: 2,
    seq: 100,
    updated_at: 1765600200,
    has_ssh_owner: false,
    end_reason: '',
    permission_profile: 'manual',
    permission_profile_locked: false,
  });
  const hydrated = store.setAcpSnapshot('host-1', {
    ...stub,
    seq: 100,
    pending: ['req-real-1'],
    config: {
      modes: { currentModeId: 'code', availableModes: [{ id: 'code', name: 'Code' }] },
      models: null,
      options: [],
    },
    timeline: [
      { kind: 'message', id: 'm-user', role: 'user', text: 'Build it', truncated: false, turnId: 't1', subagent: null },
      { kind: 'message', id: 'm-hist', role: 'agent', text: 'Working', truncated: false, turnId: 't1', subagent: null },
    ],
  });
  assert.equal(store.isSessionHydrated('host-1', 'acp-stream'), true);
  assert.equal(hydrated.seq, 101);
  assert.equal(hydrated.timeline.length, 2);
  assert.equal(hydrated.timeline[0].id, 'm-user');
  assert.equal(hydrated.timeline[1].text, 'Working +delta101');
  assert.deepEqual(hydrated.pending, ['req-real-1']);
  assert.equal(hydrated.config.modes?.currentModeId, 'code');

  // 4. Reconciling summary pending_count on an already-hydrated unfocused session:
  // (a) Older in-flight summary (seq 90 < 101) MUST NOT wipe live pending ['req-real-1']
  const olderRes = store.applyWorkbenchSummary('host-1', {
    host_id: 'host-1',
    host_name: 'Host 1',
    generated_at: 1765600201,
    attention: [],
    secret_notices: [],
    acp_sessions: [
      {
        id: 'acp-stream',
        tool_id: 'claude',
        directory: '/srv/proj',
        state: 'ready',
        title: 'Streaming task',
        archived: false,
        pending_count: 0,
        timeline_count: 2,
        seq: 90,
        updated_at: 1765600201,
        has_ssh_owner: false,
        end_reason: '',
        permission_profile: 'manual',
        permission_profile_locked: false,
      },
    ],
    pty_sessions: [],
    pty_grids: [],
    unattached_remote_sessions: [],
  });
  assert.deepEqual(olderRes.staleSessionIds, []);
  assert.deepEqual(store.getAcpSession('host-1', 'acp-stream')?.pending, ['req-real-1']);
  assert.equal(store.getAcpSession('host-1', 'acp-stream')?.state, 'running');
  assert.equal(store.isSessionHydrated('host-1', 'acp-stream'), true);

  // (b) Newer summary where desktop settled the pending approval (pending_count: 0, seq: 105) clears pending[]
  const settledRes = store.applyWorkbenchSummary('host-1', {
    host_id: 'host-1',
    host_name: 'Host 1',
    generated_at: 1765600205,
    attention: [],
    secret_notices: [],
    acp_sessions: [
      {
        id: 'acp-stream',
        tool_id: 'claude',
        directory: '/srv/proj',
        state: 'running',
        title: 'Streaming task',
        archived: false,
        pending_count: 0,
        timeline_count: 3,
        seq: 105,
        updated_at: 1765600205,
        has_ssh_owner: false,
        end_reason: '',
        permission_profile: 'manual',
        permission_profile_locked: false,
      },
    ],
    pty_sessions: [],
    pty_grids: [],
    unattached_remote_sessions: [],
  });
  assert.deepEqual(settledRes.staleSessionIds, ['acp-stream']);
  assert.deepEqual(store.getAcpSession('host-1', 'acp-stream')?.pending, []);
  assert.equal(waitingForUser(store.getAcpSession('host-1', 'acp-stream')), false);
  assert.equal(store.isSessionHydrated('host-1', 'acp-stream'), false);

  // Re-hydrate at seq 105 with 0 pending, then test background session gaining 2 new pending requests
  store.setAcpSnapshot('host-1', {
    ...hydrated,
    seq: 105,
    state: 'running',
    pending: [],
  });
  const newPendingRes = store.applyWorkbenchSummary('host-1', {
    host_id: 'host-1',
    host_name: 'Host 1',
    generated_at: 1765600210,
    attention: [],
    secret_notices: [],
    acp_sessions: [
      {
        id: 'acp-stream',
        tool_id: 'claude',
        directory: '/srv/proj',
        state: 'waiting_permission',
        title: 'Streaming task',
        archived: false,
        pending_count: 2,
        timeline_count: 5,
        seq: 110,
        updated_at: 1765600210,
        has_ssh_owner: false,
        end_reason: '',
        permission_profile: 'manual',
        permission_profile_locked: false,
      },
    ],
    pty_sessions: [],
    pty_grids: [],
    unattached_remote_sessions: [],
  });
  assert.deepEqual(newPendingRes.staleSessionIds, ['acp-stream']);
  assert.equal(store.getAcpSession('host-1', 'acp-stream')?.pending.length, 2);
  assert.equal(waitingForUser(store.getAcpSession('host-1', 'acp-stream')), true);
  assert.equal(store.isSessionHydrated('host-1', 'acp-stream'), false);

  // 5. Full snapshot delivered via AcpEvent (kind === 'snapshot') hydrates unhydrated session & replays newer deltas
  store.queueAcpEvent('host-1', 'acp-ev-snap', {
    kind: 'chunk',
    sessionId: 'acp-ev-snap',
    seq: 12,
    messageId: 'm1',
    role: 'agent',
    text: ' world',
    turnId: 't1',
    subagent: null,
  });
  store.flushNow();
  assert.equal(store.isSessionHydrated('host-1', 'acp-ev-snap'), false);

  const evSnapBase = acpSummaryToStubSnapshot({
    id: 'acp-ev-snap',
    tool_id: 'claude',
    directory: '/srv/proj',
    state: 'running',
    title: 'Event Snapshot',
    archived: false,
    pending_count: 0,
    timeline_count: 1,
    seq: 10,
    updated_at: 1765600215,
    has_ssh_owner: false,
    end_reason: '',
    permission_profile: 'manual',
    permission_profile_locked: false,
  });
  store.queueAcpEvent('host-1', 'acp-ev-snap', {
    kind: 'snapshot',
    sessionId: 'acp-ev-snap',
    seq: 10,
    snapshot: {
      ...evSnapBase,
      seq: 10,
      timeline: [
        { kind: 'message', id: 'm1', role: 'agent', text: 'Hello', truncated: false, turnId: 't1', subagent: null },
      ],
    },
  });
  store.flushNow();
  assert.equal(store.isSessionHydrated('host-1', 'acp-ev-snap'), true);
  assert.equal(store.getAcpSession('host-1', 'acp-ev-snap')?.seq, 12);
  assert.equal(store.getAcpSession('host-1', 'acp-ev-snap')?.timeline[0]?.text, 'Hello world');
  })();
});

test("MobileSessionStore windowed ACP pagination and PTY replay snapshot classification", () => {
  // T5 R6/R9: MobileSessionStore persists windowed ACP pagination, prepends older pages without clobbering live seq/state, and guards non-progress cursors
  (() => {
  const store = new MobileSessionStore();
  let paginationNotifies = 0;
  const unsub = store.subscribeAcpHistoryPagination('host-1', 'acp-long', () => {
    paginationNotifies += 1;
  });

  const makeMsg = (idx, text = `msg-${idx}`) => ({
    kind: 'message',
    id: `m-${idx}`,
    role: idx % 2 === 0 ? 'user' : 'agent',
    text,
    truncated: false,
    turnId: `t-${Math.floor(idx / 2)}`,
    subagent: null,
  });

  const baseSnap = acpSummaryToStubSnapshot({
    id: 'acp-long',
    tool_id: 'claude',
    directory: '/srv/proj',
    state: 'running',
    title: 'Long Session',
    archived: false,
    pending_count: 1,
    timeline_count: 450,
    seq: 100,
    updated_at: 1765600300,
    has_ssh_owner: false,
    end_reason: '',
    permission_profile: 'manual',
    permission_profile_locked: false,
  });

  // 1. Initial windowed hydration: tail 250..449 (200 items)
  const page1 = {
    ...baseSnap,
    seq: 100,
    pending: ['req-live-1'],
    media: [{ id: 'med-new', mimeType: 'image/png', size: 120 }],
    timeline: Array.from({ length: 200 }, (_, i) => makeMsg(250 + i)),
  };
  store.setAcpSnapshot('host-1', page1, {
    hasMoreHistory: true,
    oldestSeq: 250,
    totalItems: 450,
  });
  assert.deepEqual(store.getAcpHistoryPagination('host-1', 'acp-long'), {
    hasMoreHistory: true,
    oldestSeq: 250,
    totalItems: 450,
  });
  assert.equal(paginationNotifies, 1);

  // 2. Live streaming chunk arrives at seq 101 on the newest message
  store.queueAcpEvent('host-1', 'acp-long', {
    kind: 'chunk',
    sessionId: 'acp-long',
    seq: 101,
    messageId: 'm-449',
    role: 'agent',
    text: ' +live-tail',
    turnId: 't-224',
    subagent: null,
  });
  store.flushNow();
  assert.equal(store.getAcpSession('host-1', 'acp-long')?.seq, 101);
  assert.equal(store.getAcpSession('host-1', 'acp-long')?.timeline.at(-1)?.text, 'msg-449 +live-tail');

  // 3. Prepend older page (items 50..250, with intentional overlap on m-250 and a higher server seq 105)
  // Must NOT overwrite live seq=101 (so events 102..105 aren't dropped!) or live text/pending,
  // must deduplicate m-250, and must backfill older media metadata.
  const page2 = {
    ...baseSnap,
    seq: 105,
    state: 'ready',
    pending: [],
    media: [{ id: 'med-old', mimeType: 'image/jpeg', size: 64 }],
    timeline: Array.from({ length: 201 }, (_, i) => makeMsg(50 + i, i === 200 ? 'stale-250' : `msg-${50 + i}`)),
  };
  const afterPage2 = store.prependAcpHistoryPage('host-1', 'acp-long', page2, {
    hasMoreHistory: true,
    oldestSeq: 50,
    totalItems: 452,
  });
  assert.ok(afterPage2);
  assert.equal(afterPage2.timeline.length, 400);
  assert.equal(afterPage2.timeline[0].id, 'm-50');
  assert.equal(afterPage2.timeline[200].id, 'm-250');
  assert.equal(afterPage2.timeline[200].text, 'msg-250'); // kept existing item on overlap
  assert.equal(afterPage2.timeline.at(-1)?.text, 'msg-449 +live-tail');
  assert.equal(afterPage2.seq, 101);
  assert.equal(afterPage2.state, 'running');
  assert.deepEqual(afterPage2.pending, ['req-live-1']);
  assert.deepEqual(afterPage2.media.map((m) => m.id), ['med-old', 'med-new']);
  assert.deepEqual(store.getAcpHistoryPagination('host-1', 'acp-long'), {
    hasMoreHistory: true,
    oldestSeq: 50,
    totalItems: 452,
  });

  // 4. Non-progressing cursor guard (oldestSeq >= previous oldestSeq) terminates pagination cleanly
  store.prependAcpHistoryPage('host-1', 'acp-long', { ...baseSnap, timeline: [] }, {
    hasMoreHistory: true,
    oldestSeq: 50,
    totalItems: 452,
  });
  assert.deepEqual(store.getAcpHistoryPagination('host-1', 'acp-long'), {
    hasMoreHistory: false,
    oldestSeq: null,
    totalItems: 452,
  });

  // 5. Final page load + windowed refresh prefix preservation on a fresh session
  const baseSnap2 = { ...baseSnap, id: 'acp-long-2' };
  store.setAcpSnapshot(
    'host-1',
    {
      ...baseSnap2,
      seq: 102,
      timeline: Array.from({ length: 200 }, (_, i) => makeMsg(250 + i)),
    },
    {
      hasMoreHistory: true,
      oldestSeq: 50,
      totalItems: 250,
    },
  );
  const page3 = {
    ...baseSnap2,
    seq: 102,
    timeline: Array.from({ length: 50 }, (_, i) => makeMsg(200 + i)),
  };
  const afterPage3 = store.prependAcpHistoryPage('host-1', 'acp-long-2', page3, {
    hasMoreHistory: false,
    oldestSeq: null,
    totalItems: 250,
  });
  assert.equal(afterPage3?.timeline.length, 250);
  assert.deepEqual(store.getAcpHistoryPagination('host-1', 'acp-long-2'), {
    hasMoreHistory: false,
    oldestSeq: null,
    totalItems: 250,
  });

  // Windowed refresh (e.g. after stream_lagged) that overlaps existing loaded timeline preserves earlier prefix
  const lagRefreshTail = {
    ...baseSnap2,
    seq: 120,
    timeline: Array.from({ length: 200 }, (_, i) => makeMsg(252 + i)),
  };
  const mergedRefresh = store.setAcpSnapshot('host-1', lagRefreshTail, {
    hasMoreHistory: true,
    oldestSeq: 52,
    totalItems: 252,
  });
  assert.equal(mergedRefresh.timeline.length, 252);
  assert.equal(mergedRefresh.timeline[0].id, 'm-200');
  assert.equal(mergedRefresh.timeline.at(-1)?.id, 'm-451');
  assert.deepEqual(store.getAcpHistoryPagination('host-1', 'acp-long-2'), {
    hasMoreHistory: false,
    oldestSeq: null,
    totalItems: 252,
  });

  // 6. Live full AcpUpdate::Snapshot event on an already-hydrated paginated session resets hasMoreHistory
  const baseSnap3 = { ...baseSnap, id: 'acp-long-3' };
  store.setAcpSnapshot(
    'host-1',
    {
      ...baseSnap3,
      seq: 100,
      timeline: Array.from({ length: 200 }, (_, i) => makeMsg(250 + i)),
    },
    {
      hasMoreHistory: true,
      oldestSeq: 250,
      totalItems: 450,
    },
  );
  assert.equal(store.getAcpHistoryPagination('host-1', 'acp-long-3').hasMoreHistory, true);
  // Stale full snapshot event (seq < existing.seq) must NOT clear pagination
  store.queueAcpEvent('host-1', 'acp-long-3', {
    kind: 'snapshot',
    sessionId: 'acp-long-3',
    seq: 90,
    snapshot: {
      ...baseSnap3,
      seq: 90,
      timeline: Array.from({ length: 10 }, (_, i) => makeMsg(i)),
    },
  });
  store.flushNow();
  assert.equal(store.getAcpHistoryPagination('host-1', 'acp-long-3').hasMoreHistory, true);
  // Fresh full snapshot event (seq >= existing.seq, e.g. rewind/config broadcast) replaces timeline and clears pagination
  const fullLiveTimeline = Array.from({ length: 450 }, (_, i) => makeMsg(i));
  store.queueAcpEvent('host-1', 'acp-long-3', {
    kind: 'snapshot',
    sessionId: 'acp-long-3',
    seq: 110,
    snapshot: {
      ...baseSnap3,
      seq: 110,
      timeline: fullLiveTimeline,
    },
  });
  store.flushNow();
  assert.equal(store.getAcpSession('host-1', 'acp-long-3')?.timeline.length, 450);
  assert.deepEqual(store.getAcpHistoryPagination('host-1', 'acp-long-3'), {
    hasMoreHistory: false,
    oldestSeq: null,
    totalItems: 450,
  });

  // 7. Session removal clears pagination metadata and notifies listener
  const countBeforeRemove = paginationNotifies;
  store.removeAcpSession('host-1', 'acp-long');
  assert.equal(store.getAcpHistoryPagination('host-1', 'acp-long').hasMoreHistory, false);
  assert.equal(store.getAcpHistoryPagination('host-1', 'acp-long').totalItems, null);
  assert.ok(paginationNotifies > countBeforeRemove);
  unsub();
  })();

  // T5 R6.1: isFullPtyReplaySnapshot classifies full snapshots, wrapped mode preludes, and incremental deltas accurately
  (() => {
  // Explicit fullReset (e.g. stream_lagged recovery) is always a full snapshot even when spans match
  assert.equal(
    isFullPtyReplaySnapshot({ start_offset: 0, end_offset: 120, truncated: false }, 120, true),
    true,
  );
  // Wrapped 256 KB ring buffer (`truncated: true`) is a full snapshot
  assert.equal(
    isFullPtyReplaySnapshot({ start_offset: 300_000, end_offset: 562_144, truncated: true }, 262_144, false),
    true,
  );
  // Mode prelude or boundary-trim byte-length mismatch (`raw.length !== end_offset - start_offset`) is a full snapshot
  assert.equal(
    isFullPtyReplaySnapshot({ start_offset: 300_000, end_offset: 562_144, truncated: false }, 262_152, false),
    true,
  );
  // Exact incremental raw-byte delta slice (normal Subscribed catch-up) is NOT a full reset
  assert.equal(
    isFullPtyReplaySnapshot({ start_offset: 1000, end_offset: 1256, truncated: false }, 256, false),
    false,
  );
  // Empty delta slice is NOT a full reset
  assert.equal(
    isFullPtyReplaySnapshot({ start_offset: 1000, end_offset: 1000, truncated: false }, 0, false),
    false,
  );

  // MobileSessionStore preserves fullReset flag and flushes queued PTY output before emitting replay
  const store = new MobileSessionStore();
  let observedChunksWhenReplayFired = 0;
  const unsubReplay = store.subscribePtyReplay('host-1', 'pty-1', () => {
    observedChunksWhenReplayFired = store.getPtyOutputChunks('host-1', 'pty-1').length;
  });
  store.queuePtyOutput('host-1', 'pty-1', 2000, encodeUtf8Base64('POST-GAP'));
  store.setPtyReconnectReplays(
    'host-1',
    [
      {
        session_id: 'pty-1',
        data_base64: encodeUtf8Base64('FULL-SNAP'),
        start_offset: 0,
        end_offset: 1999,
        cols: 100,
        rows: 30,
        truncated: false,
        owner: { mode: 'desktop', device_id: null },
      },
    ],
    { fullReset: true },
  );
  const entry = store.getPtyReconnectReplay('host-1', 'pty-1');
  assert.equal(entry?.fullReset, true);
  assert.equal(entry?.replay.end_offset, 1999);
  assert.equal(observedChunksWhenReplayFired, 1);
  unsubReplay();
  })();
});

test('routes: back goes one level up, a new session returns to its opener, and a host switch leaves nothing behind', () => {
  const home = { screen: 'home' };
  const settings = (at) => ({ screen: 'settings', at });
  assert.deepEqual(parentRoute(settings({ page: 'host', hostId: 'a' })), settings({ page: 'hosts' }));
  assert.deepEqual(parentRoute(settings({ page: 'hosts' })), settings({ page: 'root' }));
  for (const page of ['notifications', 'appearance', 'language', 'device']) {
    assert.deepEqual(parentRoute(settings({ page })), settings({ page: 'root' }));
  }
  assert.deepEqual(parentRoute(settings({ page: 'root' })), home);
  assert.deepEqual(parentRoute({ screen: 'chat', sessionId: 's' }), home);

  const chat = { screen: 'chat', sessionId: 's' };
  const fromChat = newChatRoute(chat, null);
  assert.deepEqual(parentRoute(fromChat), chat);
  // Resuming from an open page replaces it and does not nest.
  assert.deepEqual(newChatRoute(fromChat, { nativeSessionId: 'n' }), {
    screen: 'newChat', resume: { nativeSessionId: 'n' }, from: chat,
  });

  assert.deepEqual(routeAfterHostSwitch(chat), home);
  assert.deepEqual(routeAfterHostSwitch({ screen: 'pty', sessionId: 'p' }), home);
  assert.deepEqual(routeAfterHostSwitch(newChatRoute(chat, { nativeSessionId: 'n' })), {
    screen: 'newChat', resume: null, from: home,
  });
  assert.deepEqual(routeAfterHostSwitch(settings({ page: 'hosts' })), settings({ page: 'hosts' }));
});

test('the browser suite rebuilds the mobile app when its public files or the shared desktop sources change', () => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'cliora-mobile-rebuild-'));
  try {
    const put = (file, content = '', time = 1) => {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), content);
      fs.utimesSync(path.join(dir, file), time, time);
    };
    for (const file of ['test-ui.mjs', 'ui-test-report.mjs']) {
      put(`scripts/${file}`, fs.readFileSync(new URL(`../../scripts/${file}`, import.meta.url)));
    }
    const config = ['index.html', 'vite.config.ts', 'tsconfig.json', 'package-lock.json'];
    for (const file of ['src/index.ts', ...config, 'mobile-app/src/main.tsx', 'mobile-app/public/sw.js', ...config.map((name) => `mobile-app/${name}`)]) put(file);
    const log = (name) => `require('node:fs').appendFileSync(${JSON.stringify(path.join(dir, 'log'))}, '${name} ');`;
    put('node_modules/@playwright/test/cli.js', '');
    put('mobile-app/node_modules/typescript/bin/tsc', log('tsc'));
    put('mobile-app/node_modules/vite/bin/vite.js', log('vite'));
    put('mobile-app/scripts/precache.mjs', `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(path.join(dir, 'log'))}, 'precache ');`);

    const builds = (changed, env = {}) => {
      put('dist/index.html', '', 9);
      put('mobile-app/dist/index.html', '', 5);
      put('log');
      if (changed) put(changed, fs.readFileSync(path.join(dir, changed)), 7);
      const run = spawnSync(process.execPath, ['scripts/test-ui.mjs', '--reporter=line'], {
        cwd: dir, encoding: 'utf8', env: { ...process.env, CLIORA_MOBILE_DIST_DIR: '', ...env },
      });
      assert.equal(run.status, 0, run.stderr);
      if (changed) fs.utimesSync(path.join(dir, changed), 1, 1);
      return fs.readFileSync(path.join(dir, 'log'), 'utf8').trim();
    };
    assert.equal(builds(null), '');
    for (const changed of ['mobile-app/public/sw.js', 'src/index.ts', 'mobile-app/src/main.tsx']) {
      assert.equal(builds(changed), 'tsc vite precache', changed);
    }
    assert.equal(builds('src/index.ts', { CLIORA_MOBILE_DIST_DIR: '/elsewhere' }), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
