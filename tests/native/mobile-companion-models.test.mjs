import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildNumberedDiffRows } from '../../src/lib/textDiff.ts';
import { diffHunkRanges, extractDiffHunks } from '../../src/features/sessions/acp/diffHunksModel.ts';
import {
  ATTENTION_PRIORITY,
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
  isLanOnlyEndpoints,
  isPersistentPermissionOptionKind,
  isUnsupportedHostMethodError,
  KEYBOARD_OPEN_THRESHOLD_PX,
  LIGHT_THEME_COLOR,
  loadSessionDraft,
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
  parseDeepLinkParams,
  urlBase64ToUint8Array,
} from '../../mobile-app/src/lib/pwaServiceWorker.ts';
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

test('Attention prioritization orders secret_desktop_only > approval > answer > failure, then newest updated_at', () => {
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
});

test('Reconnect state transitions cleanly separate reconnecting, host_offline, revoked, and session_ended', () => {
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
});

test('Read-only capability gating, high-risk persistent lock, and Prompt Secrets red line', () => {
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
});

test('PTY width-mode ownership prevents desktop resize storms and encodes accessory keys accurately', () => {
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
});

test('Offline overview cache freshness, faithful quota classification, and history filtering', () => {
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
});

test('Shared diff hunk range conversion matches diffHunkRanges across line-1, mid-file, and post-skip pure insertions/deletions', () => {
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
});

test('Cold-boot auto-connect policy, persistent option lock, notification routing, and SSH remote project -> target resolution', () => {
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
});

test('Theme preference resolution, readable connection error classification, semantic quota tones, pairing normalization & adaptive diff gutter', () => {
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
      normalized: 'cliora-pair://v1/xyz789',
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
});

test('Safe lightweight Markdown parser extracts code blocks, lists, quotes, inline tokens and rejects unsafe javascript: links', () => {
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
});

test('Cross-platform path basename extraction, SSH host/UUID noise reduction, and short session IDs (R3)', () => {
  // Windows & POSIX path basenames
  assert.equal(
    extractDirectoryBasename('C:\\Users\\12976\\project\\nginx-reverse-emby'),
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
});

test('Usage count/token/currency formatters and canonical CLI tool display names (R4)', () => {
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
});

test('visualViewport layout calculation and extended PTY accessory keybar definitions (R1/R2)', () => {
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
    ['esc', 'tab', 'ctrl', 'up', 'down', 'left', 'right', 'ctrl_c', 'enter'],
  );
  assert.deepEqual(
    PTY_ACCESSORY_KEY_ITEMS.filter((item) => !item.primary).map((item) => item.id),
    ['ctrl_d', 'clear', 'slash', 'dash', 'pipe', 'tilde'],
  );
  assert.equal(buildPtyAccessorySequence('slash'), '/');
  assert.equal(buildPtyAccessorySequence('dash'), '-');
  assert.equal(buildPtyAccessorySequence('pipe'), '|');
  assert.equal(buildPtyAccessorySequence('tilde'), '~');
});

test('GFM Markdown table parser handles alignments, escaped/code pipes, padding, mixed blocks, and rejects non-tables (R1)', () => {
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
});

test('Per-host-and-session draft storage helpers isolate sessions and handle storage errors safely (R2)', () => {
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
});

test('Unread document title formatter, active-session notification suppression, and older-host RPC classification (R5/R7/R8)', () => {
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
});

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

test('launcherModels: per-host MRU persistence, workspace/project resolution, and adapter capability normalization (R5)', () => {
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
});

test('launcherModels: per-host ACP config catalog merge, live snapshot observation, and pre-launch sanitization (R6)', () => {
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
});

test('launcherModels: launch readiness guards, PTY attachment block, resume helpers, and clean request builders (R4–R8)', () => {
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
});

test('R1 & R2: strips Windows verbatim prefixes, handles mixed slashes/UNC parents, and removes microphone/speech permissions', () => {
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
});

test('M2 R5: Rich Markdown parser handles GFM task lists, display/inline KaTeX math with currency guards, and unclosed streaming blocks', () => {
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
});

test('M2 R2/R3/R14/R16: Permission profile emergency brake, Git write high-risk gate, line-range mention, and custom agent badge', () => {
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
});

test('M2 R7/R9: PWA Service Worker cache safety policy, deep-link routing, and Web Push HTTPS guard', () => {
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

  // Base64url VAPID key conversion round-trip
  const sampleBytes = new Uint8Array([4, 1, 2, 3, 250, 251, 252, 253, 254, 255]);
  const b64u = arrayBufferToBase64Url(sampleBytes.buffer);
  assert.ok(!b64u.includes('+') && !b64u.includes('/') && !b64u.includes('='));
  assert.deepEqual(Array.from(urlBase64ToUint8Array(b64u)), Array.from(sampleBytes));
});
