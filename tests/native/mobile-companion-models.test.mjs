import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildNumberedDiffRows } from '../../src/lib/textDiff.ts';
import { extractDiffHunks } from '../../src/features/sessions/acp/diffHunksModel.ts';
import {
  ATTENTION_PRIORITY,
  buildPinnedAttentionList,
  buildPtyAccessorySequence,
  checkControlAction,
  classifyQuotaItem,
  computeMobilePtyDimensions,
  decodeUtf8Base64,
  deriveCapabilities,
  describeConnectionBanner,
  encodeUtf8Base64,
  evaluateOfflineCacheFreshness,
  filterHistoryItems,
  formatRemainingCountdown,
  getPtyWidthMode,
  hunkToRemoteHunkRange,
  resolveEffectiveConnectionState,
  shouldSendPtyResize,
  sortAttentionItems,
  transitionConnectionStatus,
  validateImageAttachment,
} from '../../mobile-app/src/models/companionModels.ts';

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

test('Shared diff hunk range conversion and image attachment validation preserve safety bounds', () => {
  const oldText = 'line1\nline2\nline3\nline4\n';
  const newText = 'line1\nline2-edited\nline2-extra\nline3\nline4\n';
  const built = buildNumberedDiffRows(oldText, newText);
  const hunks = extractDiffHunks(built.rows);
  assert.equal(hunks.length, 1);
  const range = hunkToRemoteHunkRange(built.rows, hunks[0]);
  assert.deepEqual(range, {
    old_start: 2,
    old_count: 1,
    new_start: 2,
    new_count: 2,
  });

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
