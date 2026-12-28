/**
 * Pure domain models for Cliora Mobile Companion (zero DOM / Tauri dependencies).
 *
 * Uses relative type-only imports into `../../../src/` so both the Vite mobile bundle
 * and Node 26 native TypeScript unit tests (`tests/native/mobile-companion-models.test.mjs`)
 * can execute every function directly.
 */

import { parseWebHashLaunchParams } from './pairingLink.ts';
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
import type { AcpPromptCapabilities, AcpSessionSnapshot } from '../../../src/types/acp.ts';
import type { HistorySession } from '../../../src/types/history.ts';
import type { NumberedDiffRow } from '../../../src/lib/textDiff.ts';
import { isLikelyInlineMath } from '../../../src/lib/mathGuard.ts';

// ---------------------------------------------------------------------------
// 1. Attention prioritization (R3, ADR-4)
// ---------------------------------------------------------------------------

export const ATTENTION_PRIORITY: Readonly<Record<AttentionKind, number>> = {
  secret_desktop_only: 0,
  approval: 1,
  answer: 2,
  failure: 3,
};

export function waitingForUser(session: AcpSessionSnapshot): boolean {
  return session.state === 'waiting_permission' || session.state === 'auth_required' ||
    Boolean(session.pending?.length);
}

/** A session-level notification may predate the only remaining request. */
export function requestForAlert(snapshot: AcpSessionSnapshot | undefined, kind: string, id?: string): string | undefined {
  if (!id || !snapshot?.pending?.includes(id) || (kind !== 'approval' && kind !== 'answer')) return;
  for (const item of snapshot.timeline) {
    const requestId = item.kind === 'tool' ? item.permission?.requestId
      : item.kind === 'elicitation' || item.kind === 'access' ? item.requestId : null;
    if (requestId !== id) continue;
    const answer = item.kind === 'elicitation' || (item.kind === 'tool' && !!item.permission?.userQuestion);
    if ((kind === 'answer') === answer) return id;
  }
}

export type BatchReport = {
  items: Array<{ requestId: string; title: string }>;
  seq: number;
  sending: boolean;
  failed: boolean;
  verified: boolean;
};

// A new view of the same host/session must observe the outstanding RPC before
// it can act on cached permissions. Keep only IDs and sanitized display text.
const batchReports = new Map<string, BatchReport>();
const batchListeners = new Set<() => void>();
export function subscribeBatches(listener: () => void) {
  batchListeners.add(listener);
  return () => { batchListeners.delete(listener); };
}
export function readBatch(key: string) {
  return batchReports.get(key) ?? null;
}
export function replaceBatch(key: string, expected: BatchReport | null, next: BatchReport | null) {
  if (readBatch(key) !== expected) return false;
  if (next) batchReports.set(key, next);
  else batchReports.delete(key);
  batchListeners.forEach(listener => listener());
  return true;
}

/** A stream can grow an existing bubble. Never infer unread counts from protocol sequence gaps. */
export type ReadingAnchor = { id: string; length: number };

export function latestReply(timeline: AcpSessionSnapshot['timeline']): ReadingAnchor | null {
  for (let i = timeline.length - 1; i >= 0; i--) {
    const item = timeline[i];
    if (item.kind === 'message' && !item.subagent && item.role === 'agent' && item.text.trim()) {
      return { id: item.id, length: item.text.length };
    }
  }
  return null;
}

export function unreadReplies(timeline: AcpSessionSnapshot['timeline'], anchor: ReadingAnchor | null) {
  if (!anchor) return [];
  const start = timeline.findIndex(item => item.kind === 'message' && item.id === anchor.id);
  if (start === -1) return [];
  const replies = new Set<string>();
  for (let i = start; i < timeline.length; i++) {
    const item = timeline[i];
    if (item.kind === 'message' && !item.subagent && item.role === 'agent' && item.text.trim() &&
      (item.id !== anchor.id || item.text.length > anchor.length)) replies.add(item.id);
  }
  return [...replies];
}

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

export type AttentionGroup = AttentionItem & { requests: AttentionItem[] };

/** Group within ONE paired desktop. Preserve the wire's canonical sort, but put
 * actions the user can take on this device above read-only desktop reminders.
 * A failure stays separate from a pending answer even on the same session. */
export function groupAttention(items: readonly AttentionItem[]): AttentionGroup[] {
  const unique = new Map<string, AttentionItem>();
  for (const item of items) {
    const id = JSON.stringify([item.target_id || item.host_label, item.session_kind, item.session_id, item.item_id]);
    if ((unique.get(id)?.updated_at ?? -Infinity) < item.updated_at) unique.set(id, item);
  }
  const grouped = new Map<string, AttentionGroup>();
  for (const item of sortAttentionItems([...unique.values()])) {
    const merge = item.session_id && (item.kind === 'answer' || item.kind === 'approval');
    const key = JSON.stringify([item.target_id || item.host_label, item.session_kind, item.session_id, merge ? null : item.item_id]);
    const existing = grouped.get(key);
    if (existing) {
      existing.pending_count += Math.max(1, item.pending_count);
      existing.requests.push(item);
    } else {
      grouped.set(key, { ...item, pending_count: Math.max(1, item.pending_count), requests: [item] });
    }
  }
  return [...grouped.values()].sort((a, b) =>
    Number(a.kind === 'secret_desktop_only') - Number(b.kind === 'secret_desktop_only'));
}

export function preferRecentSnapshot(
  current: AcpSessionSnapshot | undefined,
  incoming: AcpSessionSnapshot,
): AcpSessionSnapshot {
  return current?.id === incoming.id && current.seq > incoming.seq ? current : incoming;
}

export function uniqueSecretNotices(notices: readonly SecretApprovalReadonlyNotice[]) {
  const seen = new Set<string>();
  return notices.filter((notice) => {
    const key = JSON.stringify([notice.session_id, notice.expires_at, notice.source, [...notice.aliases].sort()]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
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
  /** R2: Git Stage / Commit / Push / Merge / PR requires Control + HighRiskPersistent. */
  canGitWrite: boolean;
  /** R6: Compact / Rename / Archive / History delete require Control. */
  canManageSession: boolean;
  /** R9: Web Push subscribe / unsubscribe requires Control. */
  canMutateWebPush: boolean;
  /** R14: Emergency brake downgrade to `manual` is ALWAYS allowed under Control. */
  canDowngradePermissionProfile: boolean;
  /** R14: Upgrading to `workspace_safe` or `auto_yolo` requires Control + HighRiskPersistent. */
  canUpgradePermissionProfile: boolean;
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
    canGitWrite: highRiskUnlocked,
    canManageSession: canControl,
    canMutateWebPush: canControl,
    canDowngradePermissionProfile: canControl,
    canUpgradePermissionProfile: highRiskUnlocked,
  };
}

export type PermissionProfileValue = 'manual' | 'workspace_safe' | 'auto_yolo';

/** Derives effective R14 permission profile for both new and legacy desktop snapshots. */
export function resolveSessionPermissionProfile(snapshot: {
  permissionProfile?: PermissionProfileValue | null;
  autoApprove?: boolean | null;
}): PermissionProfileValue {
  if (
    snapshot.permissionProfile === 'manual' ||
    snapshot.permissionProfile === 'workspace_safe' ||
    snapshot.permissionProfile === 'auto_yolo'
  ) {
    return snapshot.permissionProfile;
  }
  return snapshot.autoApprove ? 'auto_yolo' : 'manual';
}

/**
 * Evaluates whether a mobile device may switch a session from `current` to `target` (R14):
 * - Emergency brake switch to `manual` is ALWAYS allowed under `Control`.
 * - Any non-noop switch to `workspace_safe` or `auto_yolo` (including `auto_yolo -> workspace_safe`)
 *   is gated by `HighRiskPersistent` (`canUpgradePermissionProfile`), matching backend `authz.rs`.
 * - Runtime-locked adapters (`locked === true`) cannot be switched.
 */
export function evaluatePermissionProfileSwitch(input: {
  current: PermissionProfileValue;
  target: PermissionProfileValue;
  capabilities: CapabilitySet;
  locked?: boolean;
  autoApproveToggle?: boolean;
}): { allowed: true } | { allowed: false; reason: 'readonly' | 'offline' | 'locked' | 'high_risk_locked' | 'auto_yolo_unsupported' } {
  if (input.capabilities.isReadOnly) {
    return { allowed: false, reason: 'readonly' };
  }
  if (!input.capabilities.isConnected) {
    return { allowed: false, reason: 'offline' };
  }
  if (input.locked) {
    return { allowed: false, reason: 'locked' };
  }
  if (input.target === 'auto_yolo' && input.autoApproveToggle === false) {
    return { allowed: false, reason: 'auto_yolo_unsupported' };
  }
  if (input.target === input.current) {
    return { allowed: true };
  }
  if (input.target === 'manual') {
    return input.capabilities.canDowngradePermissionProfile
      ? { allowed: true }
      : { allowed: false, reason: 'readonly' };
  }
  return input.capabilities.canUpgradePermissionProfile
    ? { allowed: true }
    : { allowed: false, reason: 'high_risk_locked' };
}

/** Formats an R3 line-range reference (`@relative/path:L12` or `@relative/path:L12-L25`). */
export function formatWorkspaceLineRangeMention(
  relativePath: string,
  startLine: number,
  endLine?: number | null,
): string {
  const cleanPath = relativePath.trim().replace(/^\/+/, '');
  const a = Math.max(1, Math.floor(startLine));
  const b = endLine != null && Number.isFinite(endLine) ? Math.max(1, Math.floor(endLine)) : a;
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  return lo === hi ? `@${cleanPath}:L${lo}` : `@${cleanPath}:L${lo}-L${hi}`;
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
  | 'ctrl_z'
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'enter'
  | 'clear'
  | 'slash'
  | 'dash'
  | 'pipe'
  | 'tilde';

export type PtyAccessoryKeyItem = {
  id: PtyAccessoryKey | 'ctrl' | 'alt';
  label: string;
  /** True for high-frequency AI CLI keys prioritized in the 390px first screen. */
  primary: boolean;
  /** True for sticky modifier toggle (`ctrl` / `alt`) rather than direct byte emission. */
  modifier?: boolean;
};

/** Ordered touch accessory bar definition: primary high-frequency keys first, extended keys scrollable right. */
export const PTY_ACCESSORY_KEY_ITEMS: readonly PtyAccessoryKeyItem[] = [
  { id: 'esc', label: 'Esc', primary: true },
  { id: 'tab', label: 'Tab', primary: true },
  { id: 'ctrl', label: 'Ctrl', primary: true, modifier: true },
  { id: 'alt', label: 'Alt', primary: true, modifier: true },
  { id: 'up', label: '↑', primary: true },
  { id: 'down', label: '↓', primary: true },
  { id: 'left', label: '←', primary: true },
  { id: 'right', label: '→', primary: true },
  { id: 'ctrl_c', label: 'Ctrl+C', primary: true },
  { id: 'enter', label: 'Enter', primary: true },
  { id: 'ctrl_d', label: 'Ctrl+D', primary: false },
  { id: 'ctrl_z', label: 'Ctrl+Z', primary: false },
  { id: 'clear', label: 'Clear', primary: false },
  { id: 'slash', label: '/', primary: false },
  { id: 'dash', label: '-', primary: false },
  { id: 'pipe', label: '|', primary: false },
  { id: 'tilde', label: '~', primary: false },
] as const;

/** Translates a touch accessory keybar button (or Ctrl/Alt-modified printable key) into VT escape bytes. */
export function buildPtyAccessorySequence(
  key: PtyAccessoryKey | string,
  ctrlArmed = false,
  altArmed = false,
): string {
  switch (key) {
    case 'esc':
      return '\x1b';
    case 'tab':
      return altArmed ? '\x1b\t' : '\t';
    case 'ctrl_c':
      return '\x03';
    case 'ctrl_d':
      return '\x04';
    case 'ctrl_z':
      return '\x1a';
    case 'up':
      return altArmed ? '\x1b[1;3A' : '\x1b[A';
    case 'down':
      return altArmed ? '\x1b[1;3B' : '\x1b[B';
    case 'right':
      return altArmed ? '\x1b[1;3C' : '\x1b[C';
    case 'left':
      return altArmed ? '\x1b[1;3D' : '\x1b[D';
    case 'enter':
      return altArmed ? '\x1b\r' : '\r';
    case 'clear':
      return '\x0c';
    case 'slash':
      return altArmed ? '\x1b/' : '/';
    case 'dash':
      return altArmed ? '\x1b-' : '-';
    case 'pipe':
      return altArmed ? '\x1b|' : '|';
    case 'tilde':
      return altArmed ? '\x1b~' : '~';
    default: {
      if (key.length === 1) {
        let base = key;
        if (ctrlArmed) {
          const upper = key.toUpperCase().charCodeAt(0);
          if (upper >= 65 && upper <= 90) {
            base = String.fromCharCode(upper - 64);
          }
        }
        return altArmed ? `\x1b${base}` : base;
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

/**
 * Classifies whether a PTY replay payload is an authoritative full-terminal snapshot
 * (from `session.replay.snapshot()`, which may include a `ModeTracker::prelude()` or
 * boundary-trimmed UTF-8/ANSI prefix and therefore must reset xterm and adopt
 * `replay.end_offset` verbatim) versus an incremental raw-byte delta slice.
 */
export function isFullPtyReplaySnapshot(
  replay: { start_offset: number; end_offset: number; truncated?: boolean | null },
  decodedByteLength: number,
  fullReset?: boolean,
): boolean {
  if (fullReset) return true;
  if (replay.truncated) return true;
  const expectedSpan = replay.end_offset - replay.start_offset;
  if (!Number.isFinite(expectedSpan) || expectedSpan < 0) return true;
  return decodedByteLength !== expectedSpan;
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

// ---------------------------------------------------------------------------
// 7. Cold-boot auto-connect, persistent option lock, notification routing & SSH host alignment
// ---------------------------------------------------------------------------

/**
 * Determines whether the mobile companion should automatically initiate `mobile_connect`
 * during cold-start bootstrap.
 *
 * Connects only when a paired `activeHostId` exists, initial state is `host_offline`,
 * and there is no explicit user disconnect or revocation reason (`reason` is null/empty).
 */
export function shouldAutoConnectOnBootstrap(
  activeHostId: string | null | undefined,
  status: Pick<MinimalConnectionStatus, 'state' | 'reason'>,
): boolean {
  if (!activeHostId || !activeHostId.trim()) return false;
  if (status.state !== 'host_offline') return false;
  return !(status.reason && status.reason.trim().length > 0);
}

/**
 * Matches desktop backend `rpc_handler.rs` persistent permission option gating (R10):
 * locks `allow_always`, `reject_always`, and any `*_always` persistent option kind
 * when `allowPersistentRules` is disabled.
 */
export function isPersistentPermissionOptionKind(kind: string | null | undefined): boolean {
  if (!kind) return false;
  return kind === 'allow_always' || kind === 'reject_always' || kind.endsWith('_always');
}

export type NotificationNavigationTarget =
  | { screen: 'workbench' }
  | { screen: 'acp'; sessionId: string }
  | { screen: 'pty'; sessionId: string };

/**
 * Resolves the in-app target screen from a desensitized local notification payload or OS action route (R8).
 * Prompt Secrets notices (`secret_desktop_only` / `secret_prompt`) ALWAYS route to Workbench Attention
 * rather than any approval screen.
 */
export function resolveNotificationNavigationTarget(
  route: {
    kind?: string | null;
    sessionId?: string | null;
    sessionKind?: string | null;
  },
  knownPtySessionIds: ReadonlySet<string> = new Set(),
): NotificationNavigationTarget {
  const sessionId = route.sessionId?.trim() || '';
  const kind = (route.kind ?? '').trim();
  const sessionKind = (route.sessionKind ?? '').trim();

  if (kind === 'secret_desktop_only' || sessionKind === 'secret_prompt' || !sessionId) {
    return { screen: 'workbench' };
  }
  if (sessionKind === 'pty' || (!sessionKind && knownPtySessionIds.has(sessionId))) {
    return { screen: 'pty', sessionId };
  }
  return { screen: 'acp', sessionId };
}

export type ResolvedSessionHost = {
  isRemote: boolean;
  targetId: string | null;
  hostLabel: string;
};

export type RemoteHostLookup = {
  targetNameById: ReadonlyMap<string, string>;
  projectToTargetId: ReadonlyMap<string, string>;
  sessionHostBySessionId: ReadonlyMap<string, { targetId: string | null; hostLabel: string }>;
};

export function matchesAttentionTarget(
  item: AttentionItem,
  session: { id: string; projectId?: string | null; targetId?: string | null; hostLabel?: string | null;
    transport?: { kind: string; target?: string | null } | null },
  lookup: RemoteHostLookup,
): boolean {
  if (session.id !== item.session_id) return false;
  const remoteProject = session.projectId?.startsWith('remote:');
  const projectTarget = remoteProject ? lookup.projectToTargetId.get(session.projectId!) : null;
  const ssh = session.transport?.kind === 'sshStdio';
  const explicit = session.targetId || (ssh ? session.transport?.target : null);
  const direct = explicit && explicit !== 'remote' && explicit !== 'local' ? explicit : null;
  if (direct && projectTarget && direct !== projectTarget) return false;
  const actual = direct || projectTarget;
  if (item.target_id) return item.target_id === actual;
  return !actual && !ssh && !remoteProject && (!item.host_label || item.host_label === 'local')
    && (!session.hostLabel || session.hostLabel === 'local');
}

export type RemoteHostLookupInput = {
  remoteTargets?: ReadonlyArray<{
    id: string;
    name?: string | null;
    host?: string | null;
    projects?: ReadonlyArray<{
      id: string;
      targetId?: string | null;
      remoteProjectKey?: string | null;
    }>;
  }> | null;
  remoteProjects?: ReadonlyArray<{
    id: string;
    isRemote?: boolean;
    targetId?: string | null;
    remoteProjectKey?: string | null;
  }> | null;
  attention?: ReadonlyArray<Pick<AttentionItem, 'session_id' | 'target_id' | 'host_label'>> | null;
  unattachedRemoteSessions?: ReadonlyArray<{
    projectId?: string | null;
    targetId?: string | null;
  }> | null;
};

/**
 * Builds lookup tables resolving `remote:<remote_project_id>` keys and SSH target IDs
 * into canonical `(targetId, displayHostLabel)` pairs so attached SSH PTY sessions,
 * SSH ACP sessions, Attention items, and unattached SSH sessions group under one host chip.
 */
export function buildRemoteHostLookup(input: RemoteHostLookupInput): RemoteHostLookup {
  const targetNameById = new Map<string, string>();
  const projectToTargetId = new Map<string, string>();
  const sessionHostBySessionId = new Map<string, { targetId: string | null; hostLabel: string }>();

  const ambiguousProjects = new Set<string>();
  const registerProjectMapping = (rawKey: string | null | undefined, targetId: string | null | undefined) => {
    const key = rawKey?.trim();
    const tid = targetId?.trim();
    if (!key || !tid) return;
    const bare = key.startsWith('remote:') ? key.slice('remote:'.length).trim() : key;
    if (!bare || ambiguousProjects.has(bare)) return;
    const prior = projectToTargetId.get(bare);
    if (prior && prior !== tid) {
      ambiguousProjects.add(bare);
      projectToTargetId.delete(bare);
      projectToTargetId.delete('remote:' + bare);
      return;
    }
    projectToTargetId.set(bare, tid);
    projectToTargetId.set('remote:' + bare, tid);
  };

  for (const target of input.remoteTargets ?? []) {
    const tid = target.id?.trim();
    if (!tid) continue;
    const display = target.name?.trim() || target.host?.trim() || tid;
    targetNameById.set(tid, display);
    for (const rp of target.projects ?? []) {
      const rpTargetId = rp.targetId?.trim() || tid;
      registerProjectMapping(rp.id, rpTargetId);
      registerProjectMapping(rp.remoteProjectKey, rpTargetId);
    }
  }

  for (const proj of input.remoteProjects ?? []) {
    if (!proj.targetId) continue;
    if (proj.isRemote || proj.id.startsWith('remote:') || proj.remoteProjectKey) {
      registerProjectMapping(proj.id, proj.targetId);
      registerProjectMapping(proj.remoteProjectKey, proj.targetId);
    }
  }

  for (const entry of input.unattachedRemoteSessions ?? []) {
    registerProjectMapping(entry.projectId, entry.targetId);
  }

  const seenTargets = new Map<string, string | null>();
  const ambiguousSessions = new Set<string>();
  for (const item of input.attention ?? []) {
    const sid = item.session_id?.trim();
    if (!sid) continue;
    const tid = item.target_id?.trim() || null;
    const rawLabel = item.host_label?.trim() || '';
    const isRemote = Boolean(tid || (rawLabel && rawLabel !== 'local'));
    const identity = tid || (isRemote ? rawLabel : null);
    if (seenTargets.has(sid) && seenTargets.get(sid) !== identity) {
      ambiguousSessions.add(sid);
      sessionHostBySessionId.delete(sid);
    }
    seenTargets.set(sid, identity);
    if (!isRemote || ambiguousSessions.has(sid)) continue;
    const label = (tid && targetNameById.get(tid)) || (rawLabel && rawLabel !== 'local' ? rawLabel : tid || 'SSH');
    sessionHostBySessionId.set(sid, { targetId: tid, hostLabel: label });
  }

  return { targetNameById, projectToTargetId, sessionHostBySessionId };
}

/**
 * Resolves a session's remote SSH target ID and display label using launch catalog metadata,
 * attention fallback, and finally raw project ID fallback.
 */
export function resolveSessionRemoteHost(
  session: {
    id?: string | null;
    projectId?: string | null;
    targetId?: string | null;
    hostLabel?: string | null;
  },
  lookup: RemoteHostLookup,
): ResolvedSessionHost {
  const explicitTargetId = session.targetId?.trim() || null;
  if (explicitTargetId) {
    const rawLabel = session.hostLabel?.trim();
    const hostLabel =
      lookup.targetNameById.get(explicitTargetId) ||
      (rawLabel && rawLabel !== 'local' ? rawLabel : explicitTargetId);
    return { isRemote: true, targetId: explicitTargetId, hostLabel };
  }

  const projectId = session.projectId?.trim() || '';
  if (projectId.startsWith('remote:')) {
    const bare = projectId.slice('remote:'.length).trim();
    const mappedTargetId = lookup.projectToTargetId.get(projectId) ?? lookup.projectToTargetId.get(bare);
    if (mappedTargetId) {
      return {
        isRemote: true,
        targetId: mappedTargetId,
        hostLabel: lookup.targetNameById.get(mappedTargetId) || mappedTargetId,
      };
    }

    const fromAttention = session.id ? lookup.sessionHostBySessionId.get(session.id) : undefined;
    if (fromAttention) {
      const tid = fromAttention.targetId || bare || 'SSH';
      return {
        isRemote: true,
        targetId: tid,
        hostLabel:
          (fromAttention.targetId && lookup.targetNameById.get(fromAttention.targetId)) ||
          fromAttention.hostLabel ||
          tid,
      };
    }

    const fallbackId = bare.split(':')[0] || bare || 'SSH';
    return {
      isRemote: true,
      targetId: fallbackId,
      hostLabel: lookup.targetNameById.get(fallbackId) || fallbackId,
    };
  }

  // A remote task may share a session id with a local session. Only use attention
  // as a display fallback when the session itself proves it belongs to SSH.
  if (session.hostLabel && session.hostLabel !== 'local') {
    return { isRemote: true, targetId: null, hostLabel: session.hostLabel };
  }
  return { isRemote: false, targetId: null, hostLabel: 'local' };
}

// ---------------------------------------------------------------------------
// Screens of the app. There is no URL router: App.tsx holds one route.
// ---------------------------------------------------------------------------

/** The first screen of the settings, or one of its subpages. A host page names its host. */
export type SettingsPage =
  | { page: 'root' }
  | { page: 'hosts' }
  | { page: 'host'; hostId: string }
  | { page: 'notifications' }
  | { page: 'appearance' }
  | { page: 'language' }
  | { page: 'device' };

export type ScreenRoute<Resume = unknown> =
  | { screen: 'home' }
  | { screen: 'overview' }
  | { screen: 'settings'; at: SettingsPage }
  | { screen: 'pty'; sessionId: string }
  | { screen: 'chat'; sessionId: string }
  /** `from` is the screen Back returns to; `resume` continues a saved session. */
  | { screen: 'newChat'; resume: Resume | null; from: ScreenRoute<Resume> };

export const SETTINGS_ROOT: SettingsPage = { page: 'root' };

/** The screen Back leads to: one level up in the settings, the opener of a new session, otherwise home. */
export function parentRoute<Resume>(route: ScreenRoute<Resume>): ScreenRoute<Resume> {
  if (route.screen === 'newChat') return route.from;
  if (route.screen === 'settings' && route.at.page !== 'root') {
    return { screen: 'settings', at: route.at.page === 'host' ? { page: 'hosts' } : SETTINGS_ROOT };
  }
  return { screen: 'home' };
}

/** Opens a new session above the current screen. A second request replaces the first and keeps its opener. */
export function newChatRoute<Resume>(
  current: ScreenRoute<Resume>,
  resume: Resume | null,
): ScreenRoute<Resume> {
  return { screen: 'newChat', resume, from: current.screen === 'newChat' ? current.from : current };
}

/** Sessions, and what a new session would resume or return to, belong to the host that was left. */
export function routeAfterHostSwitch<Resume>(route: ScreenRoute<Resume>): ScreenRoute<Resume> {
  if (route.screen === 'chat' || route.screen === 'pty') return { screen: 'home' };
  if (route.screen === 'newChat') {
    return { screen: 'newChat', resume: null, from: routeAfterHostSwitch(route.from) };
  }
  return route;
}

// ---------------------------------------------------------------------------
// 8. Theme preference, readable error classification, Markdown, Pairing & Diff UI models
// ---------------------------------------------------------------------------

export type MobileThemePreference = 'system' | 'light' | 'dark';
export type ResolvedMobileTheme = 'light' | 'dark';

export const LIGHT_THEME_COLOR = '#f3f5f9';
export const DARK_THEME_COLOR = '#0e1118';

export function parseThemePreference(raw: string | null | undefined): MobileThemePreference {
  if (raw === 'light' || raw === 'dark' || raw === 'system') return raw;
  return 'system';
}

export function resolveMobileTheme(
  pref: MobileThemePreference,
  prefersDark: boolean,
): ResolvedMobileTheme {
  if (pref === 'light') return 'light';
  if (pref === 'dark') return 'dark';
  return prefersDark ? 'dark' : 'light';
}

export function themeColorForMode(resolved: ResolvedMobileTheme): string {
  return resolved === 'dark' ? DARK_THEME_COLOR : LIGHT_THEME_COLOR;
}

export function nextThemePreference(current: MobileThemePreference): MobileThemePreference {
  if (current === 'system') return 'dark';
  if (current === 'dark') return 'light';
  return 'system';
}

export type ConnectionReasonCode =
  | 'revoked'
  | 'desktop_sleeping'
  | 'host_shutting_down'
  | 'host_offline'
  | 'unreachable_lan_only'
  | 'unreachable_routes'
  | 'network_lost'
  | 'timeout'
  | 'handshake_failed'
  | 'relay_unreachable'
  | 'mixed_content'
  | 'protocol_version_mismatch'
  | 'disconnected'
  | 'pty_exited'
  | 'session_closed'
  | 'session_failed'
  | 'unknown';

export type ClassifiedConnectionReason = {
  code: ConnectionReasonCode;
  exitCode: string | null;
};

export type RouteAttemptLike = {
  kind?: string | null;
  outcome?: string | null;
  detail?: string | null;
};

/** Only these locally recognized outcomes are safe for route diagnostics. */
export function routeDiagnostic(attempt: RouteAttemptLike) {
  if (attempt.outcome === 'connected') return null;
  const detail = (attempt.detail ?? '').toLowerCase();
  if (attempt.kind === 'relay') {
    if (attempt.outcome === 'host_offline') return 'hosts.relayDesktopOffline';
    if (/room_?full|too_many_clients|client_?limit/.test(detail)) return 'hosts.relayCapacity';
    if (/auth_?failed|invalid_?token/.test(detail)) return 'hosts.relayCredentials';
    if (/\b503\b/.test(detail)) return 'hosts.relayBusy';
  }
  const { code } = classifyConnectionReason(detail);
  if (code === 'timeout' || code === 'mixed_content' || code === 'handshake_failed') {
    return `conn.reason.${code}` as const;
  }
  return null;
}

/** Returns true when endpoints are non-empty and only advertise local LAN routes. */
export function isLanOnlyEndpoints(
  endpoints: ReadonlyArray<{ kind?: string | null }> | null | undefined,
): boolean {
  if (!endpoints || endpoints.length === 0) return false;
  return endpoints.every((ep) => ep?.kind === 'lan');
}

function isMixedContentAttempt(attempt: RouteAttemptLike | null | undefined): boolean {
  const detail = (attempt?.detail ?? '').toLowerCase();
  return (
    detail.includes('mixed_content') ||
    detail.includes('mixed content') ||
    detail.includes('insecure websocket') ||
    detail.includes('insecure ws://') ||
    detail.includes('https page')
  );
}

/**
 * Returns true only when at least one route was blocked/skipped due to mixed content
 * AND no non-mixed runnable route (e.g. wss:// tunnel or relay) was actually attempted.
 */
function hasMixedContentRouteFailure(
  routeAttempts: ReadonlyArray<RouteAttemptLike> | null | undefined,
): boolean {
  if (!routeAttempts || routeAttempts.length === 0) return false;
  const hasMixed = routeAttempts.some((attempt) => isMixedContentAttempt(attempt));
  if (!hasMixed) return false;
  const attemptedRunnableRoute = routeAttempts.some(
    (attempt) => attempt?.outcome !== 'skipped' && !isMixedContentAttempt(attempt),
  );
  return !attemptedRunnableRoute;
}

/**
 * Classifies raw internal backend/transport reason codes into structured i18n keys
 * so ConnectionBanner never leaks raw English identifiers to the user.
 */
export function classifyConnectionReason(
  reason: string | null | undefined,
  context?: {
    lanOnly?: boolean;
    routeAttempts?: ReadonlyArray<RouteAttemptLike> | null;
  },
): ClassifiedConnectionReason {
  const raw = (reason ?? '').trim();
  const lanOnly =
    context?.lanOnly ??
    (context?.routeAttempts && context.routeAttempts.length > 0
      ? isLanOnlyEndpoints(context.routeAttempts)
      : false);
  const mixedFromAttempts = hasMixedContentRouteFailure(context?.routeAttempts);

  if (!raw) {
    if (mixedFromAttempts) return { code: 'mixed_content', exitCode: null };
    return { code: 'unknown', exitCode: null };
  }
  const lower = raw.toLowerCase();

  if (lower.includes('revoked')) {
    return { code: 'revoked', exitCode: null };
  }
  if (lower.includes('protocol_version_mismatch') || lower.includes('protocol version mismatch')) {
    return { code: 'protocol_version_mismatch', exitCode: null };
  }
  if (lower.includes('sleep') || lower.includes('suspend')) {
    return { code: 'desktop_sleeping', exitCode: null };
  }
  if (lower.includes('shutting_down') || lower.includes('shutdown') || lower.includes('stopped')) {
    return { code: 'host_shutting_down', exitCode: null };
  }
  if (
    lower.includes('mixed_content') ||
    lower.includes('mixed content') ||
    lower.includes('insecure websocket') ||
    mixedFromAttempts
  ) {
    return { code: 'mixed_content', exitCode: null };
  }
  if (lower.includes('not connected to the relay') || lower.includes('desktop host is not connected')) {
    return { code: 'host_offline', exitCode: null };
  }
  if (
    lower.includes('unable to reach') ||
    lower.includes('any advertised route') ||
    lower.includes('any configured route') ||
    lower.includes('no endpoint candidates') ||
    lower.includes('no configured endpoints') ||
    lower.includes('econnrefused') ||
    lower.includes('failed to connect')
  ) {
    return { code: lanOnly ? 'unreachable_lan_only' : 'unreachable_routes', exitCode: null };
  }
  if (lower.includes('relay')) {
    return { code: 'relay_unreachable', exitCode: null };
  }
  if (lower.includes('handshake') || lower.includes('signature') || lower.includes('unauthenticated')) {
    return { code: 'handshake_failed', exitCode: null };
  }
  if (lower.includes('timeout') || lower.includes('timed out')) {
    return { code: 'timeout', exitCode: null };
  }
  if (lower.includes('wifi') || lower.includes('network') || lower.includes('socket') || lower.includes('reconnect')) {
    return { code: lanOnly ? 'unreachable_lan_only' : 'network_lost', exitCode: null };
  }
  if (lower === 'disconnected' || lower === 'user_disconnected' || lower === 'manual_disconnect') {
    return { code: 'disconnected', exitCode: null };
  }
  if (lower === 'host_offline' || lower === 'no_paired_host' || lower.includes('offline') || lower.includes('unreachable')) {
    return { code: lanOnly ? 'unreachable_lan_only' : 'host_offline', exitCode: null };
  }
  const ptyMatch = /^pty_exited(?:_(-?\d+|unknown))?$/i.exec(raw);
  if (ptyMatch) {
    const codeVal = ptyMatch[1] && ptyMatch[1].toLowerCase() !== 'unknown' ? ptyMatch[1] : null;
    return { code: 'pty_exited', exitCode: codeVal };
  }
  if (lower === 'closed' || lower === 'exited' || lower === 'completed') {
    return { code: 'session_closed', exitCode: null };
  }
  if (lower === 'failed' || lower.includes('error')) {
    return { code: 'session_failed', exitCode: null };
  }
  return { code: 'unknown', exitCode: null };
}

export type PairingErrorCode =
  | 'pairing_expired'
  | 'pairing_replayed'
  | 'pairing_invalid'
  | 'relay_as_tunnel'
  | 'protocol_version_mismatch'
  | 'short_code_unsupported_origin'
  | 'rate_limited'
  | 'short_code_failed'
  | 'mixed_content'
  | 'host_offline'
  | 'unreachable_lan_only'
  | 'unreachable'
  | 'handshake_failed'
  | 'timeout'
  | 'unknown';

/**
 * Maps any pairing error (`CommandError` from WebCompanionEngine or Tauri Rust)
 * into a localized i18n error code so PairingSheet & `#pair=` auto-pairing never
 * leak raw English transport strings and always provide Wi-Fi / Tailscale guidance.
 */
export function classifyPairingError(
  err: { code?: string | null; message?: string | null },
  options?: { lanOnly?: boolean },
): PairingErrorCode {
  const code = (err.code ?? '').trim().toLowerCase();
  const msg = (err.message ?? '').trim().toLowerCase();
  const lanOnly = Boolean(options?.lanOnly);

  if (code === 'short_code_unsupported_origin') {
    return 'short_code_unsupported_origin';
  }
  if (code === 'protocol_version_mismatch' || msg.includes('protocol version mismatch')) {
    return 'protocol_version_mismatch';
  }
  if (
    code === 'rate_limited' ||
    msg.includes('too many short-code attempts') ||
    msg.includes('rate limit')
  ) {
    return 'rate_limited';
  }
  if (code === 'short_code_failed') {
    return 'short_code_failed';
  }
  if (code === 'pairing_expired' || msg.includes('ticket expired') || msg.includes('pairing expired')) {
    return 'pairing_expired';
  }
  if (code === 'pairing_replayed' || msg.includes('already used') || msg.includes('replayed')) {
    return 'pairing_replayed';
  }
  if (code === 'relay_as_tunnel') return 'relay_as_tunnel';
  if (code === 'pairing_invalid') {
    return 'pairing_invalid';
  }
  if (
    code === 'mixed_content' ||
    msg.includes('mixed_content') ||
    msg.includes('mixed content') ||
    msg.includes('insecure websocket')
  ) {
    return 'mixed_content';
  }
  if (code === 'host_offline' || msg.includes('not connected to the relay') || msg.includes('host_offline')) {
    return lanOnly ? 'unreachable_lan_only' : 'host_offline';
  }
  if (
    code === 'reconnecting' ||
    msg.includes('unable to reach') ||
    msg.includes('any advertised route') ||
    msg.includes('any configured route') ||
    msg.includes('no endpoint candidates') ||
    msg.includes('unreachable') ||
    msg.includes('econnrefused') ||
    msg.includes('failed to connect')
  ) {
    return lanOnly ? 'unreachable_lan_only' : 'unreachable';
  }
  if (msg.includes('timeout') || msg.includes('timed out')) {
    return 'timeout';
  }
  if (code === 'unauthenticated' || msg.includes('handshake') || msg.includes('signature')) {
    return 'handshake_failed';
  }
  return 'unknown';
}

export type QuotaProgressTone = 'ok' | 'warning' | 'danger';

/** Maps usage percentage (0..100) to semantic progress bar tone. */
export function classifyQuotaProgressTone(usedPercent: number | null | undefined): QuotaProgressTone {
  if (usedPercent == null || !Number.isFinite(usedPercent)) return 'ok';
  if (usedPercent >= 90) return 'danger';
  if (usedPercent >= 75) return 'warning';
  return 'ok';
}

export type PairingInputKind = 'empty' | 'uri' | 'web_url' | 'short_code' | 'unknown';

export type ClassifiedPairingInput = {
  kind: PairingInputKind;
  normalized: string;
  targetSessionId: string | null;
  targetSessionKind: 'acp' | 'pty' | null;
};

const SHORT_CODE_RE = /^[A-Za-z0-9]{4}[-\s]?[A-Za-z0-9]{4}$/;

/**
 * Classifies and normalizes any pairing input pasted or scanned into PairingSheet:
 * - `cliora-pair://v2/<payload>`
 * - Web `#pair=<payload>[&session=<id>&kind=acp|pty]` URLs (normalized to `cliora-pair://v2/...`)
 * - 8-character single-use short codes (`ABCD-1234` / `ABCD1234`)
 */
export function classifyPairingInput(input: string): ClassifiedPairingInput {
  const trimmed = input.trim();
  if (!trimmed) {
    return { kind: 'empty', normalized: '', targetSessionId: null, targetSessionKind: null };
  }
  if (trimmed.startsWith('cliora-pair://')) {
    return { kind: 'uri', normalized: trimmed, targetSessionId: null, targetSessionKind: null };
  }

  const launch = parseWebHashLaunchParams(trimmed);
  if (launch) {
    return {
      kind: 'web_url',
      normalized: launch.uri,
      targetSessionId: launch.targetSessionId,
      targetSessionKind: launch.targetSessionKind,
    };
  }

  if (SHORT_CODE_RE.test(trimmed)) {
    const compact = trimmed.replace(/[-\s]/g, '').toUpperCase();
    return {
      kind: 'short_code',
      normalized: `${compact.slice(0, 4)}-${compact.slice(4)}`,
      targetSessionId: null,
      targetSessionKind: null,
    };
  }

  return { kind: 'unknown', normalized: trimmed, targetSessionId: null, targetSessionKind: null };
}

/**
 * Computes minimum character width for diff line-number gutters so 4-digit and 5-digit
 * line numbers never truncate on narrow mobile screens.
 */
export function computeDiffLineNumberDigits(rows: readonly NumberedDiffRow[]): number {
  let maxLine = 0;
  for (const row of rows) {
    if (row.kind === 'skip') {
      if (row.oldEnd > maxLine) maxLine = row.oldEnd;
      if (row.newEnd > maxLine) maxLine = row.newEnd;
    } else {
      if (row.oldLine != null && row.oldLine > maxLine) maxLine = row.oldLine;
      if (row.newLine != null && row.newLine > maxLine) maxLine = row.newLine;
    }
  }
  return Math.max(2, String(maxLine).length);
}

function stripVerbatimPrefix(pathStr: string): string {
  const trimmed = pathStr.trim();
  if (trimmed.startsWith('\\\\?\\UNC\\') || trimmed.startsWith('\\\\?\\unc\\')) {
    return `\\\\${trimmed.slice(8)}`;
  }
  if (trimmed.startsWith('\\\\?\\')) {
    return trimmed.slice(4);
  }
  return trimmed;
}

/** Formats a directory path concisely for mobile session cards (last 2 segments). */
export function formatCompactPath(pathStr: string | null | undefined): string {
  const raw = stripVerbatimPrefix(pathStr ?? '');
  if (!raw) return '';
  const parts = raw.replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length <= 2) return raw;
  return `…/${parts.slice(-2).join('/')}`;
}

export type LocalizedHistoryRoleKey = 'user' | 'assistant' | 'system' | 'tool';

export function normalizeHistoryRole(role: string | null | undefined): LocalizedHistoryRoleKey {
  const lower = (role ?? '').trim().toLowerCase();
  if (lower === 'user' || lower === 'human') return 'user';
  if (lower === 'system') return 'system';
  if (lower === 'tool') return 'tool';
  return 'assistant';
}

export type LocalizedRouteOutcomeKey = 'connected' | 'host_offline' | 'failed' | 'skipped';

export function normalizeRouteOutcome(outcome: string | null | undefined): LocalizedRouteOutcomeKey {
  const lower = (outcome ?? '').trim().toLowerCase();
  if (lower === 'connected') return 'connected';
  if (lower === 'host_offline') return 'host_offline';
  if (lower === 'skipped') return 'skipped';
  return 'failed';
}

// ---------------------------------------------------------------------------
// 9. Safe lightweight Markdown parser for mobile ACP messages (no HTML injection)
// ---------------------------------------------------------------------------

export type MarkdownTableAlignment = 'left' | 'center' | 'right' | null;

export type MarkdownBlock =
  | { type: 'code'; language: string; code: string }
  | { type: 'math'; latex: string }
  | { type: 'heading'; level: 1 | 2 | 3; text: string }
  | { type: 'blockquote'; text: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | {
      type: 'table';
      headers: string[];
      alignments: MarkdownTableAlignment[];
      rows: string[][];
    }
  | { type: 'paragraph'; text: string };

export type MarkdownInlineToken =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'math'; text: string }
  | { type: 'bold'; text: string }
  | { type: 'italic'; text: string }
  | { type: 'link'; label: string; href: string };

export type MarkdownTaskListItem = {
  checked: boolean;
  text: string;
};

/** Parses a GFM task list marker (`[ ] ...` or `[x] ...` / `[X] ...`) from a list item body. */
export function parseTaskListItem(raw: string): MarkdownTaskListItem | null {
  const match = /^\[([ xX])\]\s+(.*)$/.exec(raw);
  if (!match) return null;
  return {
    checked: match[1].toLowerCase() === 'x',
    text: match[2],
  };
}

const TABLE_DELIMITER_CELL_RE = /^:?-+:?$/;

function splitMarkdownTableRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.includes('|') || trimmed === '|') {
    return null;
  }

  const cells: string[] = [];
  let current = '';
  let inCode = false;
  let endedWithDelimiterPipe = false;
  const start = trimmed.startsWith('|') ? 1 : 0;

  for (let idx = start; idx < trimmed.length; idx += 1) {
    const ch = trimmed[idx];
    if (ch === '\\' && idx + 1 < trimmed.length && trimmed[idx + 1] === '|') {
      current += '|';
      idx += 1;
      endedWithDelimiterPipe = false;
      continue;
    }
    if (ch === '`') {
      if (inCode) {
        inCode = false;
      } else if (trimmed.indexOf('`', idx + 1) !== -1) {
        inCode = true;
      }
      current += ch;
      endedWithDelimiterPipe = false;
      continue;
    }
    if (!inCode && ch === '|') {
      cells.push(current.trim());
      current = '';
      endedWithDelimiterPipe = true;
      continue;
    }
    current += ch;
    endedWithDelimiterPipe = false;
  }

  if (!endedWithDelimiterPipe) {
    cells.push(current.trim());
  }

  return cells.length > 0 ? cells : null;
}

function parseMarkdownTableSeparator(line: string): MarkdownTableAlignment[] | null {
  const cells = splitMarkdownTableRow(line);
  if (!cells || cells.length === 0) return null;

  const alignments: MarkdownTableAlignment[] = [];
  for (const cell of cells) {
    if (!TABLE_DELIMITER_CELL_RE.test(cell)) {
      return null;
    }
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) {
      alignments.push('center');
    } else if (left) {
      alignments.push('left');
    } else if (right) {
      alignments.push('right');
    } else {
      alignments.push(null);
    }
  }
  return alignments;
}

function parseMarkdownTableHeader(
  lines: readonly string[],
  startIndex: number,
): { headers: string[]; alignments: MarkdownTableAlignment[] } | null {
  if (startIndex + 1 >= lines.length) return null;
  const headerLine = lines[startIndex];
  const sepLine = lines[startIndex + 1];
  if (!headerLine.includes('|') || !sepLine.includes('|')) {
    return null;
  }
  const headers = splitMarkdownTableRow(headerLine);
  const alignments = parseMarkdownTableSeparator(sepLine);
  if (!headers || !alignments || headers.length !== alignments.length) {
    return null;
  }
  return { headers, alignments };
}

function isMarkdownTableBodyStop(line: string): boolean {
  return (
    !line.trim() ||
    !line.includes('|') ||
    /^```/.test(line) ||
    /^[ \t]*\$\$/.test(line) ||
    /^(#{1,3})\s+/.test(line) ||
    /^>\s?/.test(line) ||
    /^\s*[-*+]\s+/.test(line) ||
    /^\s*\d+\.\s+/.test(line)
  );
}

const STANDALONE_DISPLAY_MATH_RE = /^[ \t]*\$\$([^$\r\n]+?)\$\$[ \t]*$/;
const DISPLAY_MATH_OPEN_RE = /^[ \t]*\$\$[ \t]*$/;

function matchDisplayMathBlock(
  lines: readonly string[],
  startIndex: number,
): { latex: string; nextIndex: number } | null {
  const firstLine = lines[startIndex];
  const single = STANDALONE_DISPLAY_MATH_RE.exec(firstLine);
  if (single && single[1].trim()) {
    return { latex: single[1].trim(), nextIndex: startIndex + 1 };
  }
  if (!DISPLAY_MATH_OPEN_RE.test(firstLine)) {
    return null;
  }
  const mathLines: string[] = [];
  let cursor = startIndex + 1;
  while (cursor < lines.length && !DISPLAY_MATH_OPEN_RE.test(lines[cursor])) {
    mathLines.push(lines[cursor]);
    cursor += 1;
  }
  // Unclosed `$$` (e.g. during streaming): leave as plain paragraph instead of swallowing text.
  if (cursor >= lines.length || !DISPLAY_MATH_OPEN_RE.test(lines[cursor])) {
    return null;
  }
  const latex = mathLines.join('\n').trim();
  if (!latex) {
    return null;
  }
  return { latex, nextIndex: cursor + 1 };
}

export function parseLightweightMarkdown(input: string): MarkdownBlock[] {
  const text = input.replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block ```lang
    const fenceMatch = /^```([A-Za-z0-9_+#.-]*)\s*$/.exec(line);
    if (fenceMatch) {
      const language = fenceMatch[1] || '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length && /^```\s*$/.test(lines[i])) {
        i += 1;
      }
      blocks.push({ type: 'code', language, code: codeLines.join('\n') });
      continue;
    }

    // Closed display math block `$$...$$`
    const mathBlock = matchDisplayMathBlock(lines, i);
    if (mathBlock) {
      blocks.push({ type: 'math', latex: mathBlock.latex });
      i = mathBlock.nextIndex;
      continue;
    }

    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Heading #, ##, ###
    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(line);
    if (headingMatch) {
      blocks.push({
        type: 'heading',
        level: headingMatch[1].length as 1 | 2 | 3,
        text: headingMatch[2].trim(),
      });
      i += 1;
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push({ type: 'blockquote', text: quoteLines.join('\n') });
      continue;
    }

    // GFM Markdown table
    const tableHeader = parseMarkdownTableHeader(lines, i);
    if (tableHeader) {
      const colCount = tableHeader.headers.length;
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && !isMarkdownTableBodyStop(lines[i])) {
        const parsedRow = splitMarkdownTableRow(lines[i]);
        if (!parsedRow) break;
        const normalizedRow =
          parsedRow.length >= colCount
            ? parsedRow.slice(0, colCount)
            : [...parsedRow, ...Array<string>(colCount - parsedRow.length).fill('')];
        rows.push(normalizedRow);
        i += 1;
      }
      blocks.push({
        type: 'table',
        headers: tableHeader.headers,
        alignments: tableHeader.alignments,
        rows,
      });
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ''));
        i += 1;
      }
      blocks.push({ type: 'list', ordered: false, items });
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
        i += 1;
      }
      blocks.push({ type: 'list', ordered: true, items });
      continue;
    }

    // Paragraph (coalesce contiguous plain lines)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^```/.test(lines[i]) &&
      !matchDisplayMathBlock(lines, i) &&
      !/^(#{1,3})\s+/.test(lines[i]) &&
      !/^>\s?/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !parseMarkdownTableHeader(lines, i)
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push({ type: 'paragraph', text: paraLines.join('\n') });
    }
  }

  return blocks;
}

const INLINE_TOKEN_RE = /(`[^`\n]+`)|(\*\*[^*\n]+?\*\*)|(\[[^\]\n]+\]\(https?:\/\/[^\s)]+\))|(\*[^*\n]+?\*)/g;

function isAsciiAlnumChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigitChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function isAsciiIdentStartChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return ch === '_' || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/** Splits a plain-text run into text + currency-guarded inline `$...$` math tokens. */
function splitInlineMathTokens(text: string): MarkdownInlineToken[] {
  if (!text || !text.includes('$')) {
    return text ? [{ type: 'text', text }] : [];
  }
  const out: MarkdownInlineToken[] = [];
  let buf = '';
  const flushBuf = () => {
    if (buf) {
      out.push({ type: 'text', text: buf });
      buf = '';
    }
  };

  let i = 0;
  const len = text.length;
  while (i < len) {
    const ch = text[i];
    if (ch === '\\' && text[i + 1] === '$') {
      buf += '$';
      i += 2;
      continue;
    }
    if (ch === '$' && text[i + 1] !== '$') {
      const prev = i > 0 ? text[i - 1] : undefined;
      const next = text[i + 1];
      const validOpen = !isAsciiAlnumChar(prev) && !!next && next !== ' ' && next !== '\t' && next !== '$';
      if (validOpen) {
        let search = i + 1;
        let closeIdx = -1;
        while (search < len) {
          const cur = text[search];
          if (cur === '\n' || cur === '\r' || cur === '`') break;
          if (cur === '\\' && search + 1 < len) {
            search += 2;
            continue;
          }
          if (cur === '$') {
            if (text[search + 1] === '$') break;
            closeIdx = search;
            break;
          }
          search += 1;
        }
        if (closeIdx !== -1) {
          const inner = text.slice(i + 1, closeIdx);
          const beforeClose = text[closeIdx - 1];
          const afterClose = text[closeIdx + 1];
          const envVarPattern =
            (beforeClose === '/' || beforeClose === ':' || beforeClose === '.' || beforeClose === '-') &&
            isAsciiIdentStartChar(afterClose);
          const validClose =
            beforeClose !== ' ' &&
            beforeClose !== '\t' &&
            !isAsciiDigitChar(afterClose) &&
            !envVarPattern;
          if (validClose && isLikelyInlineMath(inner)) {
            flushBuf();
            out.push({ type: 'math', text: inner });
            i = closeIdx + 1;
            continue;
          }
        }
      }
    }
    buf += ch;
    i += 1;
  }
  flushBuf();
  return out;
}

/** Safely tokenizes inline markdown (`code`, $math$, **bold**, *italic*, https links) without HTML injection. */
export function parseInlineMarkdown(input: string): MarkdownInlineToken[] {
  const tokens: MarkdownInlineToken[] = [];
  let lastIndex = 0;

  INLINE_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_TOKEN_RE.exec(input)) !== null) {
    if (match.index > lastIndex) {
      tokens.push(...splitInlineMathTokens(input.slice(lastIndex, match.index)));
    }
    const full = match[0];
    if (match[1]) {
      tokens.push({ type: 'code', text: full.slice(1, -1) });
    } else if (match[2]) {
      tokens.push({ type: 'bold', text: full.slice(2, -2) });
    } else if (match[3]) {
      const sep = full.indexOf('](');
      const label = full.slice(1, sep);
      const href = full.slice(sep + 2, -1);
      if (href.startsWith('http://') || href.startsWith('https://')) {
        tokens.push({ type: 'link', label, href });
      } else {
        tokens.push(...splitInlineMathTokens(full));
      }
    } else if (match[4]) {
      tokens.push({ type: 'italic', text: full.slice(1, -1) });
    }
    lastIndex = match.index + full.length;
  }

  if (lastIndex < input.length) {
    tokens.push(...splitInlineMathTokens(input.slice(lastIndex)));
  }
  return tokens;
}

/**
 * Strictly checks whether a Markdown document contains actual LaTeX math (display `$$...$$`
 * or valid inline `$expr$`) rather than ordinary `$` characters such as shell prompts (`$ npm test`),
 * currency (`$100`), or fenced code blocks. Prevents unnecessary KaTeX chunk downloads.
 */
export function markdownContainsMath(
  text: string,
  preParsedBlocks?: readonly MarkdownBlock[],
): boolean {
  if (!text || !text.includes('$')) return false;
  const blocks = preParsedBlocks ?? parseLightweightMarkdown(text);
  const inlineHasMath = (segment: string): boolean => {
    if (!segment.includes('$')) return false;
    return parseInlineMarkdown(segment).some((tok) => tok.type === 'math');
  };
  for (const block of blocks) {
    switch (block.type) {
      case 'math':
        return true;
      case 'code':
        // Fenced code blocks never render KaTeX.
        break;
      case 'heading':
      case 'paragraph':
        if (inlineHasMath(block.text)) return true;
        break;
      case 'blockquote':
        for (const line of block.text.split('\n')) {
          if (inlineHasMath(line)) return true;
        }
        break;
      case 'list':
        for (const item of block.items) {
          if (inlineHasMath(item)) return true;
        }
        break;
      case 'table':
        for (const header of block.headers) {
          if (inlineHasMath(header)) return true;
        }
        for (const row of block.rows) {
          for (const cell of row) {
            if (inlineHasMath(cell)) return true;
          }
        }
        break;
    }
  }
  return false;
}

export type DisambiguatedDiffPath = {
  path: string;
  basename: string;
  parentHint: string | null;
  label: string;
};

/**
 * Computes concise display labels for changed diff file chips, automatically prepending the
 * shortest distinguishing parent path segments whenever two or more files share the same basename
 * (e.g. `src/foo/index.ts` and `src/bar/index.ts` -> `foo/index.ts` & `bar/index.ts`).
 */
export function disambiguateDiffPaths(
  paths: readonly string[],
): Map<string, DisambiguatedDiffPath> {
  const result = new Map<string, DisambiguatedDiffPath>();
  const normalizedSegments = new Map<string, string[]>();
  const groupsByBase = new Map<string, string[]>();

  for (const rawPath of paths) {
    const clean = rawPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const parts = clean ? clean.split('/').filter(Boolean) : [rawPath];
    const base = parts[parts.length - 1] ?? rawPath;
    normalizedSegments.set(rawPath, parts);
    const group = groupsByBase.get(base);
    if (group) {
      if (!group.includes(rawPath)) group.push(rawPath);
    } else {
      groupsByBase.set(base, [rawPath]);
    }
  }

  for (const [base, group] of groupsByBase) {
    if (group.length === 1) {
      const p = group[0];
      result.set(p, { path: p, basename: base, parentHint: null, label: base });
      continue;
    }

    const maxDepth = Math.max(...group.map((p) => normalizedSegments.get(p)!.length));
    for (const p of group) {
      const parts = normalizedSegments.get(p)!;
      let chosenDepth = 2;
      while (chosenDepth <= maxDepth) {
        const suffix = parts.slice(-chosenDepth).join('/');
        const collides = group.some(
          (other) => other !== p && normalizedSegments.get(other)!.slice(-chosenDepth).join('/') === suffix,
        );
        if (!collides || chosenDepth >= parts.length) {
          break;
        }
        chosenDepth += 1;
      }
      const parentParts = parts.slice(Math.max(0, parts.length - chosenDepth), parts.length - 1);
      const parentHint = parentParts.length > 0 ? parentParts.join('/') : null;
      result.set(p, {
        path: p,
        basename: base,
        parentHint,
        label: parentHint ? `${parentHint}/${base}` : base,
      });
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// 10. Cross-platform path titles, SSH/UUID noise reduction, Usage formatting & Viewport math
// ---------------------------------------------------------------------------

/**
 * Extracts the final directory name from either Windows (`\`) or POSIX (`/`) paths,
 * stripping trailing separators and bare drive/root anchors (e.g. `/`, `C:\`, `C:/`).
 * Falls back to `fallback` when the path is empty or root-only.
 */
export function extractDirectoryBasename(
  rawPath: string | null | undefined,
  fallback = '',
): string {
  const trimmed = stripVerbatimPrefix(rawPath ?? '');
  if (!trimmed) return fallback;
  const normalized = trimmed.replace(/\\/g, '/').replace(/\/+$/g, '');
  if (!normalized || /^[A-Za-z]:$/.test(normalized)) {
    return fallback;
  }
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length === 0) return fallback;
  const last = parts[parts.length - 1];
  if (!last || /^[A-Za-z]:$/.test(last)) {
    return fallback;
  }
  return last;
}

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const OPAQUE_HEX_PREFIX_RE = /^(?:(?:ssh|remote|target|host|node|cliora)[:_-]+)?([0-9a-f]{8})(?:-[0-9a-f]{4}){2,}(?:-[0-9a-f]{4,12})?$/i;
const LONG_HEX_TOKEN_RE = /^(?:(?:ssh|remote|target|host|node|cliora)[:_-]+)?([0-9a-f]{16,})$/i;

/**
 * Formats an SSH remote host chip label for UI display without mutating underlying target IDs.
 * Named hosts render as `SSH · <name>`; unresolved UUID or long hex target IDs collapse to
 * a friendly short tag such as `SSH · #956c`.
 */
export function formatRemoteHostChipLabel(
  hostLabel: string | null | undefined,
  targetId?: string | null,
): string {
  const cleanCandidate = (raw: string | null | undefined): string => {
    const trimmed = (raw ?? '').trim().replace(/^ssh\s*[:·]\s*/i, '').trim();
    if (!trimmed || trimmed.toLowerCase() === 'local' || trimmed.toLowerCase() === 'ssh') {
      return '';
    }
    return trimmed;
  };

  const candidate = cleanCandidate(hostLabel) || cleanCandidate(targetId);
  if (!candidate) return 'SSH';

  const opaqueMatch = OPAQUE_HEX_PREFIX_RE.exec(candidate) ?? LONG_HEX_TOKEN_RE.exec(candidate);
  if (opaqueMatch) {
    return `SSH · #${opaqueMatch[1].slice(0, 4).toLowerCase()}`;
  }

  const embeddedUuid = UUID_PATTERN.exec(candidate);
  if (embeddedUuid) {
    return `SSH · #${embeddedUuid[0].slice(0, 4).toLowerCase()}`;
  }

  return `SSH · ${candidate}`;
}

/**
 * Compresses verbose remote session IDs (e.g. `cliora-<project_uuid>-<32_hex_suffix>` or
 * `cliora-codex-956c20be-...-123456801be3`) into a concise 6-char tail hash (`#801be3`)
 * so multiple sessions sharing a project UUID stay distinct, while preserving short IDs (`#rem-ssh-01`).
 */
export function formatShortSessionId(remoteSessionId: string | null | undefined): string {
  const trimmed = (remoteSessionId ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('#') && trimmed.length <= 13) {
    return trimmed;
  }

  if (trimmed.length <= 12) {
    return trimmed.startsWith('#') ? trimmed : `#${trimmed}`;
  }

  const alnum = trimmed.replace(/[^a-zA-Z0-9]/g, '');
  if (alnum.length >= 6) {
    return `#${alnum.slice(-6).toLowerCase()}`;
  }
  return `#${trimmed.slice(-6).toLowerCase()}`;
}

const EN_US_INT_FORMATTER = new Intl.NumberFormat('en-US', {
  maximumFractionDigits: 0,
});

const EN_US_MONEY_FORMATTER = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** Formats integer counts with thousands separators (`357230` -> `'357,230'`); missing/non-finite -> `'—'`. */
export function formatCompactCount(value: number | null | undefined): string {
  if (value == null || typeof value !== 'number' || !Number.isFinite(value)) {
    return '—';
  }
  return EN_US_INT_FORMATTER.format(Math.round(value));
}

/**
 * Formats token totals using `B` / `M` / `k` compact units (`62_419_860_000` -> `'62.42B'`,
 * `205_000` -> `'205.0k'`); missing/non-finite values return `'—'`.
 */
export function formatCompactTokens(count: number | null | undefined): string {
  if (count == null || typeof count !== 'number' || !Number.isFinite(count)) {
    return '—';
  }
  const abs = Math.abs(count);
  if (abs >= 1_000_000_000) {
    return `${(count / 1_000_000_000).toFixed(2)}B`;
  }
  if (abs >= 1_000_000) {
    return `${(count / 1_000_000).toFixed(2)}M`;
  }
  if (abs >= 1_000) {
    return `${(count / 1_000).toFixed(1)}k`;
  }
  return String(Math.round(count));
}

/**
 * Formats monetary amounts with thousands separators and 2 decimals
 * (`10535.77, 'USD'` -> `'$10,535.77'`, `'CNY'` -> `'¥...'`, others -> `'<CODE> 10,535.77'`).
 */
export function formatCurrencyAmount(
  amount: number | null | undefined,
  currency?: string | null,
): string {
  if (amount == null || typeof amount !== 'number' || !Number.isFinite(amount)) {
    return '—';
  }
  const code = (currency ?? 'USD').trim().toUpperCase() || 'USD';
  const sign = amount < 0 ? '-' : '';
  const formatted = EN_US_MONEY_FORMATTER.format(Math.abs(amount));
  if (code === 'USD' || code === '$') {
    return `${sign}$${formatted}`;
  }
  if (code === 'CNY' || code === 'RMB' || code === '¥') {
    return `${sign}¥${formatted}`;
  }
  return `${sign}${code} ${formatted}`;
}

const BUILTIN_TOOL_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  claude: 'Claude Code',
  claude_code: 'Claude Code',
  'claude-code': 'Claude Code',
  claudecode: 'Claude Code',
  codex: 'Codex',
  open_code: 'OpenCode',
  opencode: 'OpenCode',
  'open-code': 'OpenCode',
  antigravity: 'Antigravity',
  codebuddy: 'CodeBuddy',
  code_buddy: 'CodeBuddy',
  'code-buddy': 'CodeBuddy',
  deepseek: 'DeepSeek',
  grok: 'Grok',
  pi: 'Pi',
  omp: 'oh-my-pi',
  oh_my_pi: 'oh-my-pi',
  'oh-my-pi': 'oh-my-pi',
  cursor: 'Cursor',
  cline: 'Cline',
  devin: 'Devin',
  kiro: 'Kiro',
  zcode: 'ZCode',
  z_code: 'ZCode',
  kimi_code: 'Kimi Code',
  'kimi-code': 'Kimi Code',
  mimo_code: 'MiMo Code',
  'mimo-code': 'MiMo Code',
  minimax_code: 'MiniMax Code',
  'minimax-code': 'MiniMax Code',
  command_code: 'Command Code',
  'command-code': 'Command Code',
  qoder_cn: 'Qoder',
  qoder: 'Qoder',
  gemini: 'Gemini CLI',
  gemini_cli: 'Gemini CLI',
  'gemini-cli': 'Gemini CLI',
  aider: 'Aider',
};

type AdapterCatalogEntryLike = {
  id?: string | null;
  name?: string | null;
  descriptor?: { id?: string | null; name?: string | null } | null;
};

export type AdapterCatalogLookupInput =
  | ReadonlyMap<string, string>
  | ReadonlyArray<AdapterCatalogEntryLike>
  | {
      registered?: ReadonlyArray<AdapterCatalogEntryLike> | null;
      adapters?: ReadonlyArray<AdapterCatalogEntryLike> | null;
      [key: string]: unknown;
    }
  | null
  | undefined;

function canonicalToolKey(id: string): string {
  return id.trim().toLowerCase().replace(/[-_\s]+/g, '');
}

function lookupCatalogToolName(
  rawLower: string,
  rawCanonical: string,
  catalog: AdapterCatalogLookupInput,
): string | null {
  if (!catalog) return null;

  const tryMatchEntry = (entry: AdapterCatalogEntryLike | null | undefined): string | null => {
    if (!entry || typeof entry !== 'object') return null;
    const entryId = (entry.id ?? entry.descriptor?.id ?? '').trim();
    const entryName = (entry.name ?? entry.descriptor?.name ?? '').trim();
    if (!entryId || !entryName) return null;
    const lower = entryId.toLowerCase();
    if (lower === rawLower || canonicalToolKey(entryId) === rawCanonical) {
      return entryName;
    }
    return null;
  };

  if (catalog instanceof Map) {
    for (const [k, v] of catalog.entries()) {
      const name = typeof v === 'string' ? v.trim() : '';
      if (!name) continue;
      if (k.trim().toLowerCase() === rawLower || canonicalToolKey(k) === rawCanonical) {
        return name;
      }
    }
    return null;
  }

  if (Array.isArray(catalog)) {
    for (const entry of catalog) {
      const matched = tryMatchEntry(entry);
      if (matched) return matched;
    }
    return null;
  }

  if (typeof catalog === 'object') {
    const obj = catalog as {
      registered?: ReadonlyArray<AdapterCatalogEntryLike> | null;
      adapters?: ReadonlyArray<AdapterCatalogEntryLike> | null;
      [key: string]: unknown;
    };
    if (Array.isArray(obj.registered)) {
      for (const entry of obj.registered) {
        const matched = tryMatchEntry(entry);
        if (matched) return matched;
      }
    }
    if (Array.isArray(obj.adapters)) {
      for (const entry of obj.adapters) {
        const matched = tryMatchEntry(entry);
        if (matched) return matched;
      }
    }
    for (const [key, val] of Object.entries(obj)) {
      if (key === 'registered' || key === 'adapters' || key === 'managedIds' || key === 'preservedUnknown') {
        continue;
      }
      if (key.trim().toLowerCase() !== rawLower && canonicalToolKey(key) !== rawCanonical) {
        continue;
      }
      if (typeof val === 'string' && val.trim()) {
        return val.trim();
      }
      if (val && typeof val === 'object') {
        const rec = val as AdapterCatalogEntryLike;
        const name = (rec.name ?? rec.descriptor?.name ?? '').trim();
        if (name) return name;
      }
    }
  }

  return null;
}

/**
 * Resolves a CLI tool identifier (e.g. `open_code`, `claude`) to a canonical human-readable name:
 * 1. `adapterCatalog` canonical name (supports `AdapterCatalog.registered`, `CatalogAdapter[]`, Map, or Record)
 * 2. Built-in CLI display alias table
 * 3. Title Case fallback for snake_case / kebab-case identifiers
 */
export function formatToolDisplayName(
  rawId: string | null | undefined,
  adapterCatalog?: AdapterCatalogLookupInput,
): string {
  const trimmed = (rawId ?? '').trim();
  if (!trimmed) return '';

  const lower = trimmed.toLowerCase();
  const canonical = canonicalToolKey(trimmed);

  const fromCatalog = lookupCatalogToolName(lower, canonical, adapterCatalog);
  if (fromCatalog) return fromCatalog;

  const builtin = BUILTIN_TOOL_DISPLAY_NAMES[lower] ?? BUILTIN_TOOL_DISPLAY_NAMES[canonical];
  if (builtin) return builtin;

  if (!/[-_\s]/.test(trimmed) && /[A-Z]/.test(trimmed)) {
    return trimmed;
  }

  return trimmed
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(' ');
}

export const KEYBOARD_OPEN_THRESHOLD_PX = 120;

export type ViewportMetricsInput = {
  innerHeight: number | null | undefined;
  visualViewportHeight?: number | null;
  visualViewportOffsetTop?: number | null;
  /** Optional baseline height for environments where `innerHeight` shrinks alongside `visualViewport`. */
  baselineHeight?: number | null;
};

export type ViewportLayoutState = {
  hasVisualViewport: boolean;
  /** CSS value for `--vvh` (e.g. `'524px'`, or `'100dvh'` when `visualViewport` is absent). */
  cssHeight: string;
  /** CSS value for `--vvt` (clamped `>= 0px`). */
  cssOffsetTop: string;
  heightPx: number | null;
  offsetTopPx: number;
  keyboardInsetPx: number;
  keyboardOpen: boolean;
};

/**
 * Pure viewport & soft-keyboard state calculator backing `useMobileViewport`.
 * Falls back cleanly to `100dvh` when `window.visualViewport` is unavailable,
 * and marks `keyboardOpen = true` when obscured height exceeds `keyboardThresholdPx` (default 120px).
 */
export function computeViewportLayoutState(
  input: ViewportMetricsInput,
  keyboardThresholdPx = KEYBOARD_OPEN_THRESHOLD_PX,
): ViewportLayoutState {
  const innerHeight =
    typeof input.innerHeight === 'number' && Number.isFinite(input.innerHeight) && input.innerHeight > 0
      ? input.innerHeight
      : null;
  const vvHeight =
    typeof input.visualViewportHeight === 'number' &&
    Number.isFinite(input.visualViewportHeight) &&
    input.visualViewportHeight > 0
      ? input.visualViewportHeight
      : null;

  if (vvHeight === null) {
    return {
      hasVisualViewport: false,
      cssHeight: '100dvh',
      cssOffsetTop: '0px',
      heightPx: innerHeight,
      offsetTopPx: 0,
      keyboardInsetPx: 0,
      keyboardOpen: false,
    };
  }

  const rawOffsetTop =
    typeof input.visualViewportOffsetTop === 'number' && Number.isFinite(input.visualViewportOffsetTop)
      ? input.visualViewportOffsetTop
      : 0;
  const heightPx = Math.round(vvHeight);
  const offsetTopPx = Math.max(0, Math.round(rawOffsetTop));

  const referenceHeight = Math.max(
    innerHeight ?? 0,
    typeof input.baselineHeight === 'number' && Number.isFinite(input.baselineHeight) && input.baselineHeight > 0
      ? input.baselineHeight
      : 0,
  );
  const keyboardInsetPx = referenceHeight > 0 ? Math.max(0, Math.round(referenceHeight - vvHeight)) : 0;
  const keyboardOpen = keyboardInsetPx > keyboardThresholdPx;

  return {
    hasVisualViewport: true,
    cssHeight: `${heightPx}px`,
    cssOffsetTop: `${offsetTopPx}px`,
    heightPx,
    offsetTopPx,
    keyboardInsetPx,
    keyboardOpen,
  };
}

// ---------------------------------------------------------------------------
// 11. Per-session draft persistence, unread tab title, notification suppression & older-host RPC fallback
// ---------------------------------------------------------------------------

export const MOBILE_DRAFT_STORAGE_PREFIX = 'cliora.mobile.draft';

export type DraftStorageLike = {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
};

function resolveDraftStorage(storage?: DraftStorageLike | null): DraftStorageLike | null {
  if (storage !== undefined) return storage;
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Builds the canonical per-host-and-session draft key:
 * `cliora.mobile.draft.<hostId>.<sessionId>` (defaulting empty host IDs to `default`).
 * Returns `null` when `sessionId` is blank.
 */
export function buildSessionDraftStorageKey(
  hostId: string | null | undefined,
  sessionId: string | null | undefined,
): string | null {
  const sid = (sessionId ?? '').trim();
  if (!sid) return null;
  const hid = (hostId ?? '').trim() || 'default';
  return `${MOBILE_DRAFT_STORAGE_PREFIX}.${hid}.${sid}`;
}

/** Loads a persisted composer draft for `(hostId, sessionId)`, returning `''` when absent or unreadable. */
export function loadSessionDraft(
  hostId: string | null | undefined,
  sessionId: string | null | undefined,
  storage?: DraftStorageLike | null,
): string {
  const key = buildSessionDraftStorageKey(hostId, sessionId);
  const store = resolveDraftStorage(storage);
  if (!key || !store) return '';
  try {
    return store.getItem(key) ?? '';
  } catch {
    return '';
  }
}

/**
 * Persists a composer draft for `(hostId, sessionId)`.
 * Removes the stored entry when `draft` is empty or whitespace-only so storage stays clean.
 */
export function saveSessionDraft(
  hostId: string | null | undefined,
  sessionId: string | null | undefined,
  draft: string,
  storage?: DraftStorageLike | null,
): boolean {
  const key = buildSessionDraftStorageKey(hostId, sessionId);
  const store = resolveDraftStorage(storage);
  if (!key || !store) return false;
  try {
    if (!draft.trim()) {
      store.removeItem(key);
    } else {
      store.setItem(key, draft);
    }
    return true;
  } catch {
    return false;
  }
}

/** Clears any persisted composer draft for `(hostId, sessionId)` (e.g. after sending). */
export function clearSessionDraft(
  hostId: string | null | undefined,
  sessionId: string | null | undefined,
  storage?: DraftStorageLike | null,
): boolean {
  const key = buildSessionDraftStorageKey(hostId, sessionId);
  const store = resolveDraftStorage(storage);
  if (!key || !store) return false;
  try {
    store.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export const DEFAULT_DOCUMENT_TITLE = 'Cliora';

/**
 * Formats the browser tab `document.title` with an unread attention count badge:
 * - `<= 0` / null / non-finite -> `baseTitle` (e.g. `'Cliora'`)
 * - `1..99` -> `'(3) Cliora'`
 * - `> 99` -> `'(99+) Cliora'`
 */
export function formatUnreadDocumentTitle(
  unreadCount: number | null | undefined,
  baseTitle = DEFAULT_DOCUMENT_TITLE,
): string {
  const cleanBase = baseTitle.trim() || DEFAULT_DOCUMENT_TITLE;
  if (unreadCount == null || typeof unreadCount !== 'number' || !Number.isFinite(unreadCount)) {
    return cleanBase;
  }
  const count = Math.floor(unreadCount);
  if (count <= 0) {
    return cleanBase;
  }
  const badge = count > 99 ? '99+' : String(count);
  return `(${badge}) ${cleanBase}`;
}

export type SessionNotificationSuppressionInput = {
  notificationHostId?: string | null;
  notificationSessionId?: string | null;
  notificationKind?: string | null;
  activeHostId?: string | null;
  activeSessionId?: string | null;
  isPageVisible: boolean;
  /** Optional window focus signal (`document.hasFocus()`). Defaults to `true` when omitted. */
  isWindowFocused?: boolean;
};

/**
 * Returns `true` when an incoming local/browser attention notification should be suppressed
 * because the user is actively viewing the exact same host & session in a visible, focused foreground window.
 */
export function shouldSuppressSessionNotification(
  input: SessionNotificationSuppressionInput,
): boolean {
  if (!input.isPageVisible) return false;
  if (input.isWindowFocused === false) return false;

  const targetSessionId = (input.notificationSessionId ?? '').trim();
  const activeSessionId = (input.activeSessionId ?? '').trim();
  if (!targetSessionId || !activeSessionId) return false;
  if (targetSessionId !== activeSessionId) return false;

  const targetHostId = (input.notificationHostId ?? '').trim();
  const activeHostId = (input.activeHostId ?? '').trim();
  if (targetHostId && activeHostId && targetHostId !== activeHostId) {
    return false;
  }

  return true;
}

/**
 * Identifies wire errors returned by an older desktop host that does not recognize a newer
 * `cliora-remote-v1` RPC method (`code === 'invalid_request'` with `Invalid wire request payload`
 * or `unknown variant`), so the UI can show a graceful upgrade hint without disconnecting.
 */
export function isUnsupportedHostMethodError(err: unknown): boolean {
  if (err == null) return false;

  let code = '';
  let message = '';

  if (typeof err === 'string') {
    message = err;
  } else if (typeof err === 'object') {
    const rec = err as { code?: unknown; message?: unknown };
    if (typeof rec.code === 'string') {
      code = rec.code.trim().toLowerCase();
    }
    if (typeof rec.message === 'string') {
      message = rec.message;
    }
  }

  if (code === 'unsupported_method' || code === 'method_not_found') {
    return true;
  }
  if (code && code !== 'invalid_request') {
    return false;
  }

  const lower = message.trim().toLowerCase();
  if (!lower) return false;

  return (
    lower.includes('invalid wire request payload') ||
    lower.includes('unknown variant') ||
    lower.includes('unknown rpc method') ||
    lower.includes('unknown method') ||
    lower.includes('unsupported method')
  );
}
