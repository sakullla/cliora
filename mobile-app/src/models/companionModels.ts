/**
 * Pure domain models for Cliora Mobile Companion (zero DOM / Tauri dependencies).
 *
 * Uses relative type-only imports into `../../../src/` so both the Vite mobile bundle
 * and Node 26 native TypeScript unit tests (`tests/native/mobile-companion-models.test.mjs`)
 * can execute every function directly.
 */

import type {
  AttentionItem,
  AttentionKind,
  ConnectionState,
  DevicePermission,
  PtyGridState,
  RemoteHunkRange,
  SecretApprovalReadonlyNotice,
  TransportKind,
} from '../../../src/types/mobileRemote.ts';
import type { AcpPromptCapabilities } from '../../../src/types/acp.ts';
import type { HistorySession } from '../../../src/types/history.ts';
import type { NumberedDiffRow } from '../../../src/lib/textDiff.ts';

// ---------------------------------------------------------------------------
// 1. Attention prioritization (R3, ADR-4)
// ---------------------------------------------------------------------------

export const ATTENTION_PRIORITY: Readonly<Record<AttentionKind, number>> = {
  secret_desktop_only: 0,
  approval: 1,
  answer: 2,
  failure: 3,
};

/**
 * Deterministic canonical Attention order matching `mobile_protocol::sort_attention_items`:
 * `secret_desktop_only` > `approval` > `answer` > `failure`, then newest `updated_at` first,
 * then ascending `item_id` for tie-breaking.
 */
export function sortAttentionItems(items: readonly AttentionItem[]): AttentionItem[] {
  return [...items].sort((a, b) => {
    const pDiff = (ATTENTION_PRIORITY[a.kind] ?? 99) - (ATTENTION_PRIORITY[b.kind] ?? 99);
    if (pDiff !== 0) return pDiff;
    if (b.updated_at !== a.updated_at) return b.updated_at - a.updated_at;
    return a.item_id.localeCompare(b.item_id);
  });
}

/**
 * Merges standalone `SecretApprovalReadonlyNotice` records into the Attention list if the backend
 * did not already include a matching `secret_desktop_only` card, ensuring Prompt Secrets red-line
 * items are ALWAYS pinned at the very top without exposing any `approval_id` or secret value.
 */
export function buildPinnedAttentionList(
  items: readonly AttentionItem[],
  secretNotices: readonly SecretApprovalReadonlyNotice[],
  hostLabel = 'local',
): AttentionItem[] {
  const result: AttentionItem[] = [...items];
  const existingKeys = new Set(
    items
      .filter((item) => item.kind === 'secret_desktop_only')
      .map((item) => `${item.session_id ?? ''}|${(item.secret_aliases ?? []).join(',')}|${item.expires_at ?? 0}`),
  );

  secretNotices.forEach((notice, index) => {
    const key = `${notice.session_id ?? ''}|${notice.aliases.join(',')}|${notice.expires_at}`;
    if (existingKeys.has(key)) return;
    existingKeys.add(key);
    result.push({
      item_id: `secret-notice-${notice.session_id ?? 'global'}-${notice.expires_at}-${index}`,
      kind: 'secret_desktop_only',
      session_id: notice.session_id ?? null,
      session_kind: 'secret_prompt',
      host_label: hostLabel,
      target_id: null,
      title: notice.source || 'Prompt Secrets',
      project_name: null,
      tool_id: null,
      summary: notice.aliases.join(', '),
      pending_count: Math.max(1, notice.aliases.length),
      expires_at: notice.expires_at,
      updated_at: notice.expires_at,
      secret_aliases: [...notice.aliases],
    });
  });

  return sortAttentionItems(result);
}

/** Formats remaining countdown seconds for expiring desktop-only secret approvals or permissions. */
export function formatRemainingCountdown(expiresAtSecs: number | null | undefined, nowSecs: number): string | null {
  if (!expiresAtSecs || !Number.isFinite(expiresAtSecs)) return null;
  const remaining = Math.max(0, Math.floor(expiresAtSecs - nowSecs));
  const mins = Math.floor(remaining / 60);
  const secs = remaining % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// 2. Reconnect & three-state connection transitions (R2, ADR-3)
// ---------------------------------------------------------------------------

export type MinimalConnectionStatus = {
  hostId?: string | null;
  hostName?: string | null;
  state: ConnectionState;
  activeTransport?: TransportKind | null;
  activeEndpoint?: string | null;
  permission?: DevicePermission | null;
  allowPersistentRules: boolean;
  reason?: string | null;
  attemptCount: number;
  lastConnectedAt?: number | null;
};

export type MinimalSessionEnded = {
  sessionId: string;
  reason: string;
  exitCode?: number | null;
  endedAt: number;
};

export type ConnectionTransitionInput =
  | { type: 'network_lost'; reason?: string | null }
  | { type: 'reconnect_attempt'; attemptCount?: number }
  | { type: 'connected'; transport: TransportKind; endpoint?: string | null; nowSecs: number }
  | { type: 'host_offline'; reason?: string | null }
  | { type: 'device_revoked'; reason?: string | null }
  | { type: 'host_switched'; hostId: string; hostName: string };

/**
 * Pure state machine for host-level connection status transitions, preserving distinction between:
 * - `reconnecting` (phone network lost / attempting failover; desktop tasks may still be running)
 * - `host_offline` (relay reported host offline, desktop shut down, or credentials revoked)
 * - `connected` (active E2EE session)
 */
export function transitionConnectionStatus(
  prev: MinimalConnectionStatus,
  event: ConnectionTransitionInput,
): MinimalConnectionStatus {
  switch (event.type) {
    case 'network_lost':
      return {
        ...prev,
        state: 'reconnecting',
        activeTransport: null,
        reason: event.reason ?? 'network_disconnected',
        attemptCount: Math.max(1, prev.attemptCount + 1),
      };
    case 'reconnect_attempt':
      return {
        ...prev,
        state: 'reconnecting',
        attemptCount: event.attemptCount ?? prev.attemptCount + 1,
      };
    case 'connected':
      return {
        ...prev,
        state: 'connected',
        activeTransport: event.transport,
        activeEndpoint: event.endpoint ?? prev.activeEndpoint ?? null,
        reason: null,
        attemptCount: 0,
        lastConnectedAt: event.nowSecs,
      };
    case 'host_offline':
      return {
        ...prev,
        state: 'host_offline',
        activeTransport: null,
        reason: event.reason ?? 'host_offline',
      };
    case 'device_revoked':
      return {
        ...prev,
        state: 'host_offline',
        activeTransport: null,
        reason: event.reason ?? 'device_revoked',
        attemptCount: 0,
      };
    case 'host_switched':
      return {
        ...prev,
        hostId: event.hostId,
        hostName: event.hostName,
        state: 'reconnecting',
        activeTransport: null,
        activeEndpoint: null,
        reason: null,
        attemptCount: 1,
      };
  }
}

/**
 * Resolves the effective banner state for the current screen, cleanly separating:
 * 1. `host_offline` (desktop service stopped / relay confirmed offline / revoked)
 * 2. `reconnecting` (phone link dropped; desktop tasks may still be running)
 * 3. `session_ended` (host reachable, target session ended or failed)
 * 4. `connected` (healthy)
 */
export function resolveEffectiveConnectionState(
  hostStatus: Pick<MinimalConnectionStatus, 'state'>,
  activeSessionEnded: MinimalSessionEnded | null | undefined,
): ConnectionState {
  if (hostStatus.state === 'host_offline') return 'host_offline';
  if (hostStatus.state === 'reconnecting') return 'reconnecting';
  if (activeSessionEnded) return 'session_ended';
  return hostStatus.state;
}

export type ConnectionBannerModel = {
  visible: boolean;
  state: ConnectionState;
  tone: 'info' | 'warning' | 'danger';
  canRetry: boolean;
  revoked: boolean;
};

export function describeConnectionBanner(
  effectiveState: ConnectionState,
  reason?: string | null,
): ConnectionBannerModel {
  const revoked = Boolean(reason && reason.toLowerCase().includes('revoked'));
  if (effectiveState === 'connected') {
    return { visible: false, state: 'connected', tone: 'info', canRetry: false, revoked: false };
  }
  if (effectiveState === 'reconnecting') {
    return { visible: true, state: 'reconnecting', tone: 'warning', canRetry: true, revoked: false };
  }
  if (effectiveState === 'host_offline') {
    return { visible: true, state: 'host_offline', tone: 'danger', canRetry: !revoked, revoked };
  }
  return { visible: true, state: 'session_ended', tone: 'info', canRetry: false, revoked: false };
}

// ---------------------------------------------------------------------------
// 3. Read-only & layered capability gating (R4, R5, R6, R7, R10, R11)
// ---------------------------------------------------------------------------

export type CapabilitySet = {
  isReadOnly: boolean;
  isConnected: boolean;
  canControl: boolean;
  canWriteSession: boolean;
  canApproveStandard: boolean;
  /** Always false: mobile can NEVER approve or read Prompt Secrets (R10/R11). */
  canApproveSecret: false;
  canManagePersistentRules: boolean;
  canSetAutoApprove: boolean;
  canLaunchNormal: boolean;
  canLaunchYolo: boolean;
  canRewind: boolean;
  canWritePty: boolean;
  canTakePtyWidth: boolean;
  canAttachRemoteSession: boolean;
};

export function deriveCapabilities(input: {
  permission: DevicePermission | null | undefined;
  allowPersistentRules: boolean;
  connectionState: ConnectionState;
  sessionLive?: boolean;
}): CapabilitySet {
  const isReadOnly = input.permission !== 'control';
  const isConnected = input.connectionState === 'connected';
  const sessionLive = input.sessionLive ?? true;
  const canControl = !isReadOnly && isConnected;
  const canWriteSession = canControl && sessionLive;
  const highRiskUnlocked = canControl && Boolean(input.allowPersistentRules);

  return {
    isReadOnly,
    isConnected,
    canControl,
    canWriteSession,
    canApproveStandard: canControl,
    canApproveSecret: false,
    canManagePersistentRules: highRiskUnlocked,
    canSetAutoApprove: highRiskUnlocked,
    canLaunchNormal: canControl,
    canLaunchYolo: highRiskUnlocked,
    canRewind: canControl,
    canWritePty: canWriteSession,
    canTakePtyWidth: canWriteSession,
    canAttachRemoteSession: canControl,
  };
}

export type ControlActionKind =
  | 'send_prompt'
  | 'stop_turn'
  | 'approve_standard'
  | 'approve_secret'
  | 'add_persistent_rule'
  | 'set_auto_approve'
  | 'queue_mutate'
  | 'rewind_checkpoint'
  | 'pty_write'
  | 'pty_take_width'
  | 'launch_normal'
  | 'launch_yolo'
  | 'attach_remote';

export type ActionGateResult =
  | { allowed: true }
  | {
      allowed: false;
      reason: 'secret_redline' | 'readonly' | 'high_risk_locked' | 'offline' | 'session_ended';
    };

export function checkControlAction(caps: CapabilitySet, action: ControlActionKind): ActionGateResult {
  if (action === 'approve_secret') {
    return { allowed: false, reason: 'secret_redline' };
  }
  if (caps.isReadOnly) {
    return { allowed: false, reason: 'readonly' };
  }
  if (!caps.isConnected) {
    return { allowed: false, reason: 'offline' };
  }
  switch (action) {
    case 'add_persistent_rule':
      return caps.canManagePersistentRules
        ? { allowed: true }
        : { allowed: false, reason: 'high_risk_locked' };
    case 'set_auto_approve':
      return caps.canSetAutoApprove
        ? { allowed: true }
        : { allowed: false, reason: 'high_risk_locked' };
    case 'launch_yolo':
      return caps.canLaunchYolo
        ? { allowed: true }
        : { allowed: false, reason: 'high_risk_locked' };
    case 'send_prompt':
    case 'stop_turn':
    case 'queue_mutate':
      return caps.canWriteSession
        ? { allowed: true }
        : { allowed: false, reason: 'session_ended' };
    case 'pty_write':
      return caps.canWritePty
        ? { allowed: true }
        : { allowed: false, reason: 'session_ended' };
    case 'pty_take_width':
      return caps.canTakePtyWidth
        ? { allowed: true }
        : { allowed: false, reason: 'session_ended' };
    case 'approve_standard':
    case 'rewind_checkpoint':
    case 'launch_normal':
    case 'attach_remote':
      return caps.canControl ? { allowed: true } : { allowed: false, reason: 'offline' };
  }
}

// ---------------------------------------------------------------------------
// 4. PTY width-mode ownership & accessory keys (R6)
// ---------------------------------------------------------------------------

export type PtyWidthMode = 'desktop' | 'mobile';

export function getPtyWidthMode(
  grid: Pick<PtyGridState, 'owner'> | null | undefined,
  currentDeviceId?: string | null,
): { mode: PtyWidthMode; ownedByThisDevice: boolean; ownerLabel: 'desktop' | 'this_mobile' | 'other_mobile' } {
  if (!grid || grid.owner.mode === 'desktop') {
    return { mode: 'desktop', ownedByThisDevice: false, ownerLabel: 'desktop' };
  }
  const ownedByThisDevice = Boolean(currentDeviceId && grid.owner.device_id === currentDeviceId);
  return {
    mode: 'mobile',
    ownedByThisDevice,
    ownerLabel: ownedByThisDevice ? 'this_mobile' : 'other_mobile',
  };
}

/**
 * Only allows issuing `pty_resize` when the device holds `control` permission AND explicitly owns
 * PTY width (`owner.mode === 'mobile'` matching `currentDeviceId`). Default desktop-width mode
 * NEVER resizes the desktop PTY!
 */
export function shouldSendPtyResize(
  grid: Pick<PtyGridState, 'owner'> | null | undefined,
  currentDeviceId: string | null | undefined,
  permission: DevicePermission | null | undefined,
): boolean {
  if (permission !== 'control' || !currentDeviceId || !grid) return false;
  return grid.owner.mode === 'mobile' && grid.owner.device_id === currentDeviceId;
}

/** Computes safe portrait terminal cols/rows for mobile width-takeover mode. */
export function computeMobilePtyDimensions(
  containerWidthPx: number,
  containerHeightPx: number,
  fontSizePx = 12,
): { cols: number; rows: number } {
  const safeFont = Math.max(9, Math.min(20, fontSizePx));
  const charWidth = safeFont * 0.62;
  const lineHeight = safeFont * 1.38;
  const cols = Math.max(32, Math.min(160, Math.floor(Math.max(0, containerWidthPx - 16) / charWidth)));
  const rows = Math.max(12, Math.min(60, Math.floor(Math.max(0, containerHeightPx - 12) / lineHeight)));
  return { cols, rows };
}

export type PtyAccessoryKey =
  | 'esc'
  | 'tab'
  | 'ctrl_c'
  | 'ctrl_d'
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'enter'
  | 'clear';

/** Translates a touch accessory keybar button (or Ctrl-modified printable key) into VT escape bytes. */
export function buildPtyAccessorySequence(key: PtyAccessoryKey | string, ctrlArmed = false): string {
  switch (key) {
    case 'esc':
      return '\x1b';
    case 'tab':
      return '\t';
    case 'ctrl_c':
      return '\x03';
    case 'ctrl_d':
      return '\x04';
    case 'up':
      return '\x1b[A';
    case 'down':
      return '\x1b[B';
    case 'right':
      return '\x1b[C';
    case 'left':
      return '\x1b[D';
    case 'enter':
      return '\r';
    case 'clear':
      return '\x0c';
    default: {
      if (ctrlArmed && key.length === 1) {
        const upper = key.toUpperCase().charCodeAt(0);
        if (upper >= 65 && upper <= 90) {
          return String.fromCharCode(upper - 64);
        }
      }
      return key;
    }
  }
}

export function encodeUtf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function decodeBase64Bytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function decodeUtf8Base64(b64: string): string {
  if (!b64) return '';
  return new TextDecoder('utf-8', { fatal: false }).decode(decodeBase64Bytes(b64));
}

/**
 * Exact byte-level PTY stream deduplication matching desktop `SessionTerminal.tsx::bytesPastEnd`.
 * Uses raw decoded UTF-8 byte lengths (`Uint8Array.length`, never UTF-16 code units) and
 * slices partially overlapping prefixes so reconnect / replay catch-up never duplicates or drops bytes.
 */
export function ptyBytesPastEnd(
  bytes: Uint8Array,
  offset: number | undefined,
  endOffset: number | null,
): { bytes: Uint8Array; endOffset: number | null } {
  if (offset === undefined || !Number.isFinite(offset)) {
    return { bytes, endOffset };
  }
  const chunkEnd = offset + bytes.length;
  if (endOffset === null) {
    return { bytes, endOffset: chunkEnd };
  }
  if (chunkEnd <= endOffset) {
    return { bytes: new Uint8Array(0), endOffset };
  }
  const kept = offset >= endOffset ? bytes : bytes.subarray(endOffset - offset);
  return { bytes: kept, endOffset: chunkEnd };
}

// ---------------------------------------------------------------------------
// 5. Offline overview cache freshness & quota classification (R9)
// ---------------------------------------------------------------------------

export type CacheFreshness = 'live' | 'fresh' | 'stale' | 'expired';

export type OfflineCacheFreshnessResult = {
  isOfflineCache: boolean;
  ageSeconds: number;
  freshness: CacheFreshness;
};

/**
 * Classifies read-only overview freshness so offline snapshots are never mistaken for live data:
 * - `live`: freshly fetched from online desktop (`fromCache === false`)
 * - `fresh`: offline cache `< 15 min` old
 * - `stale`: offline cache `15 min .. 24 h` old
 * - `expired`: offline cache `>= 24 h` old (still readable, strongly marked outdated)
 */
export function evaluateOfflineCacheFreshness(
  cachedAtSecs: number | null | undefined,
  fromCache: boolean,
  nowSecs: number,
): OfflineCacheFreshnessResult {
  const safeCachedAt = typeof cachedAtSecs === 'number' && Number.isFinite(cachedAtSecs) ? cachedAtSecs : nowSecs;
  const ageSeconds = Math.max(0, Math.floor(nowSecs - safeCachedAt));
  if (!fromCache) {
    return { isOfflineCache: false, ageSeconds, freshness: 'live' };
  }
  if (ageSeconds < 15 * 60) {
    return { isOfflineCache: true, ageSeconds, freshness: 'fresh' };
  }
  if (ageSeconds < 24 * 60 * 60) {
    return { isOfflineCache: true, ageSeconds, freshness: 'stale' };
  }
  return { isOfflineCache: true, ageSeconds, freshness: 'expired' };
}

export type ClassifiedQuotaStatus = 'ok' | 'error' | 'unsupported' | 'unconfigured' | 'idle';

export function classifyQuotaItem(item: {
  supported?: boolean;
  status?: string | null;
  reason?: string | null;
  cache?: { success?: unknown; errors?: Array<{ message?: string }> } | null;
}): {
  status: ClassifiedQuotaStatus;
  canRetry: boolean;
  errorMessages: string[];
} {
  if (item.supported === false || item.status === 'unsupported') {
    return { status: 'unsupported', canRetry: false, errorMessages: [] };
  }
  if (item.status === 'unconfigured') {
    return { status: 'unconfigured', canRetry: false, errorMessages: [] };
  }
  const cacheErrors = (item.cache?.errors ?? [])
    .map((err) => (err?.message ?? '').trim())
    .filter(Boolean);
  if (item.status === 'error' || (cacheErrors.length > 0 && !item.cache?.success)) {
    return {
      status: 'error',
      canRetry: true,
      errorMessages: cacheErrors.length > 0 ? cacheErrors : [item.reason || 'Quota query failed'],
    };
  }
  if (item.status === 'ok' || item.cache?.success) {
    return { status: 'ok', canRetry: true, errorMessages: cacheErrors };
  }
  return { status: 'idle', canRetry: true, errorMessages: [] };
}

export function filterHistoryItems(
  items: readonly HistorySession[],
  query: string,
  toolId: string,
): HistorySession[] {
  const needle = query.trim().toLowerCase();
  const normalizedTool = toolId.trim().toLowerCase();
  return items.filter((item) => {
    if (normalizedTool && normalizedTool !== 'all' && item.toolId.toLowerCase() !== normalizedTool) {
      return false;
    }
    if (!needle) return true;
    const haystack = `${item.title ?? ''} ${item.toolId ?? ''} ${item.cwd ?? ''} ${item.model ?? ''}`.toLowerCase();
    return haystack.includes(needle);
  });
}

// ---------------------------------------------------------------------------
// 6. Diff hunk range conversion & image attachment validation (R4, R5)
// ---------------------------------------------------------------------------

/**
 * Converts a diff hunk in numbered unified rows into exact 1-based `RemoteHunkRange`
 * coordinates matching `src/features/sessions/acp/diffHunksModel.ts::diffHunkRanges`
 * and desktop `src-tauri/src/acp/checkpoint.rs::splice_hunk`.
 *
 * Tracks 1-based `nextOld`/`nextNew` cursors from the top of `rows` so pure insertions
 * and pure deletions (including at line 1) always produce valid 1-based splice anchors.
 */
export function hunkToRemoteHunkRange(
  rows: readonly NumberedDiffRow[],
  hunk: { startRowIndex: number; endRowIndex: number },
): RemoteHunkRange {
  let nextOld = 1;
  let nextNew = 1;

  for (let i = 0; i < hunk.startRowIndex && i < rows.length; i += 1) {
    const row = rows[i];
    if (row.kind === 'skip') {
      nextOld = row.oldEnd + 1;
      nextNew = row.newEnd + 1;
    } else if (row.kind === 'equal') {
      nextOld = (row.oldLine ?? nextOld) + 1;
      nextNew = (row.newLine ?? nextNew) + 1;
    } else if (row.kind === 'delete') {
      nextOld = (row.oldLine ?? nextOld) + 1;
    } else {
      nextNew = (row.newLine ?? nextNew) + 1;
    }
  }

  const oldStart = nextOld;
  const newStart = nextNew;
  let oldCount = 0;
  let newCount = 0;

  for (let i = hunk.startRowIndex; i <= hunk.endRowIndex && i < rows.length; i += 1) {
    const row = rows[i];
    if (row.kind === 'delete') {
      oldCount += 1;
    } else if (row.kind === 'insert') {
      newCount += 1;
    }
  }

  return {
    old_start: oldStart,
    old_count: oldCount,
    new_start: newStart,
    new_count: newCount,
  };
}

/**
 * Merges schema `default` values underneath user-entered elicitation form values
 * so pre-filled fields participate in required-field validation and submission.
 */
export function buildEffectiveElicitationContent(
  properties: Record<string, { default?: unknown }> | undefined,
  entered: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  if (properties) {
    for (const [key, field] of Object.entries(properties)) {
      if (field && field.default !== undefined) {
        merged[key] = field.default;
      }
    }
  }
  if (entered) {
    for (const [key, value] of Object.entries(entered)) {
      if (value === undefined) {
        delete merged[key];
      } else {
        merged[key] = value;
      }
    }
  }
  return merged;
}

export const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);
export const MAX_IMAGE_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGE_ATTACHMENTS = 8;

export type AttachmentValidationResult =
  | { ok: true }
  | { ok: false; code: 'capability_unsupported' | 'unsupported_mime' | 'too_large' | 'too_many' };

export function validateImageAttachment(
  file: { mimeType: string; size: number },
  existingCount: number,
  capabilities?: Partial<AcpPromptCapabilities> | null,
): AttachmentValidationResult {
  if (capabilities && capabilities.image === false) {
    return { ok: false, code: 'capability_unsupported' };
  }
  if (existingCount >= MAX_IMAGE_ATTACHMENTS) {
    return { ok: false, code: 'too_many' };
  }
  if (!SUPPORTED_IMAGE_MIME_TYPES.has(file.mimeType.toLowerCase())) {
    return { ok: false, code: 'unsupported_mime' };
  }
  if (file.size > MAX_IMAGE_ATTACHMENT_BYTES) {
    return { ok: false, code: 'too_large' };
  }
  return { ok: true };
}
