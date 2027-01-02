/**
 * Shared TypeScript contracts for Mobile Remote Control (`cliora-remote-v1`, R1–R11).
 *
 * Intentionally zero `@tauri-apps/*` imports so `mobile-app/` can reuse these types
 * directly through its `@cliora/*` alias alongside the desktop frontend.
 *
 * Wire casing mirrors Rust:
 * - Shared `mobile-protocol` structs use `snake_case` fields (`RemoteAuditEntry`,
 *   `PtyGridState`, `AttentionItem`, `SecretApprovalReadonlyNotice`, `RemoteLaunchRequest`, ...).
 * - Desktop `src-tauri/src/mobile_remote/*` IPC payloads and `cliora:session-grid` /
 *   `cliora:acp-worktree-changed` events use `camelCase` fields.
 */

export type DevicePermission = 'readonly' | 'control';

export type DevicePlatform = 'ios' | 'android' | 'web' | 'desktop' | 'unknown';

export type TransportKind = 'lan' | 'tailscale' | 'tunnel' | 'relay';

export type EndpointCandidate = {
  kind: TransportKind;
  url: string;
  priority: number;
};

export type NotifyChannelKind = 'webhook' | 'ntfy' | 'bark';

export type NotifyEventType =
  | 'approval'
  | 'answer'
  | 'secret_desktop_only'
  | 'completed'
  | 'failure'
  | 'test';

export const CONFIGURABLE_NOTIFY_EVENTS: readonly Exclude<NotifyEventType, 'test'>[] = [
  'approval',
  'answer',
  'secret_desktop_only',
  'completed',
  'failure',
] as const;

export type AuditEventKind =
  | 'paired'
  | 'pair_rejected'
  | 'connected'
  | 'disconnected'
  | 'permission_changed'
  | 'revoked'
  | 'approval_submitted'
  | 'checkpoint_reverted'
  | 'high_risk_action'
  | 'forbidden_rejected';

export type AuditOutcome = 'allowed' | 'denied' | 'failed';

export type MobileRemoteErrorCode =
  | 'protocol_version_mismatch'
  | 'unauthenticated'
  | 'device_revoked'
  | 'service_disabled'
  | 'pairing_expired'
  | 'pairing_replayed'
  | 'pairing_invalid'
  | 'forbidden_read_only'
  | 'forbidden_high_risk_locked'
  | 'forbidden_secret_redline'
  | 'forbidden_unsupported_write'
  | 'already_settled'
  | 'not_found'
  | 'invalid_request'
  | 'session_ended'
  | 'host_offline'
  | 'conflict'
  | 'unsupported_capability'
  | 'internal_error';

export type RpcErrorPayload = {
  code: MobileRemoteErrorCode;
  message: string;
  retryable: boolean;
  details?: unknown;
};

export type RemoteAuditEntry = {
  id: string;
  timestamp: number;
  event_kind: AuditEventKind;
  outcome: AuditOutcome;
  device_id?: string | null;
  device_name?: string | null;
  transport?: TransportKind | null;
  action?: string | null;
  session_id?: string | null;
  reason_code?: MobileRemoteErrorCode | null;
};

export type PtyWidthOwner =
  | { mode: 'desktop' }
  | { mode: 'mobile'; device_id: string };

/** Wire format returned by `mobile_remote_list_pty_grids` / `mobile_remote_reclaim_pty_width` (`mobile_protocol::PtyGridState`). */
export type PtyGridState = {
  session_id: string;
  cols: number;
  rows: number;
  owner: PtyWidthOwner;
};

/** Desktop event payload emitted on `cliora:session-grid` (`session_host::SessionGridEvent`). */
export type SessionGridEvent = {
  sessionId: string;
  cols: number;
  rows: number;
  owner: PtyWidthOwner;
};

/** Desktop event payload emitted on `cliora:acp-worktree-changed`. */
export type AcpWorktreeChangedEvent = {
  sessionId: string;
  reason: string;
};

export type ConnectionState =
  | 'connected'
  | 'reconnecting'
  | 'host_offline'
  | 'session_ended';

export type SessionKind = 'acp' | 'pty' | 'secret_prompt';

export type AttentionKind =
  | 'secret_desktop_only'
  | 'approval'
  | 'answer'
  | 'failure';

export type AttentionItem = {
  item_id: string;
  kind: AttentionKind;
  session_id?: string | null;
  session_kind: SessionKind;
  host_label: string;
  target_id?: string | null;
  title: string;
  project_name?: string | null;
  tool_id?: string | null;
  summary: string;
  pending_count: number;
  expires_at?: number | null;
  updated_at: number;
  secret_aliases?: string[];
};

/** Structurally omits `approval_id`, `secret_id`, and any secret value (R10/R11). */
export type SecretApprovalReadonlyNotice = {
  aliases: string[];
  source: string;
  expires_at: number;
  session_id?: string | null;
};

export type RemoteAcpAttachment =
  | { type: 'image'; mime_type: string; data_base64: string }
  | { type: 'audio'; mime_type: string; data_base64: string }
  | { type: 'file'; path: string }
  /** A file uploaded with `acp_attachment_upload`; only for a host with the `attachment_upload` feature. */
  | { type: 'uploaded'; upload_id: string };

export type BatchPermissionDecision = {
  request_id: string;
  option_id?: string | null;
  cancelled: boolean;
};

export type BatchPermissionItemStatus = 'settled' | 'already_settled' | 'failed';

export type BatchPermissionItemResult = {
  request_id: string;
  status: BatchPermissionItemStatus;
  error?: string | null;
};

export type AccessDecision = 'once' | 'session' | 'deny';

export type ElicitationAction = 'accept' | 'decline' | 'cancel';

export type RemoteHunkRange = {
  old_start: number;
  old_count: number;
  new_start: number;
  new_count: number;
};

export type RewindTarget =
  | { kind: 'turn'; turn_id: string; path?: string | null }
  | {
      kind: 'hunk';
      scope: string;
      path: string;
      base_ref: string;
      expected_hash: string;
      hunk: RemoteHunkRange;
    };

export type RemoteLaunchInteraction = 'acp' | 'terminal';

export type RemoteLaunchMode = 'normal' | 'yolo';

export type RemoteGitMergeMode = 'merge' | 'squash' | 'rebase';

export type RemotePermissionProfile = 'manual' | 'workspace_safe' | 'auto_yolo';

export type WebPushStatusPayload = {
  enabled: boolean;
  supported: boolean;
  vapid_public_key?: string | null;
  subscribed: boolean;
  subscription_count: number;
  companion_entry_url?: string | null;
  relay_push_available: boolean;
};

export type DiscoveredLanHost = {
  hostId: string;
  hostName: string;
  ip: string;
  port: number;
  wsUrl: string;
  matchedHostId?: string | null;
  isPaired: boolean;
  ipChanged: boolean;
};

export type RemoteWorktreeMode = 'given' | 'create';

export type RemoteWorktreeBase =
  | { kind: 'default' }
  | { kind: 'head' }
  | { kind: 'reference'; reference: string };

export type RemoteAcpInitialSettingSelector = 'mode' | 'model' | 'thought_level';

export type RemoteAcpInitialSetting = {
  selector: RemoteAcpInitialSettingSelector;
  configId?: string | null;
  value: string;
};

export type RemoteAcpCatalogChoice = {
  value: string;
  name: string;
};

export type RemoteAcpCatalogSelector = {
  selector: RemoteAcpInitialSettingSelector;
  configId: string | null;
  options: RemoteAcpCatalogChoice[];
};

export type RemoteAcpConfigCatalogEntry = {
  toolId: string;
  protocol: 'auto' | 'v1';
  selectors: RemoteAcpCatalogSelector[];
  updatedAt: number;
};

export type DirectoryListingPayload = {
  parent: string;
  items: string[];
  truncated: boolean;
  is_git_repo: boolean;
};

export type RemoteLaunchRequest = {
  tool_id: string;
  interaction: RemoteLaunchInteraction;
  project_id?: string | null;
  workspace_id?: string | null;
  repository_id?: string | null;
  directory?: string | null;
  worktree_path?: string | null;
  worktree_mode?: RemoteWorktreeMode | null;
  worktree_base?: RemoteWorktreeBase | null;
  worktree_branch?: string | null;
  target_id?: string | null;
  preset_id?: string | null;
  mode?: RemoteLaunchMode;
  initial_prompt?: string | null;
  initial_attachments?: RemoteAcpAttachment[];
  acp_initial_settings?: RemoteAcpInitialSetting[];
  resume_native_id?: string | null;
};

// --- Desktop Settings IPC contracts (`src-tauri/src/mobile_remote/*`, camelCase) ---

export type MobileRemoteConfig = {
  enabled: boolean;
  bindPort: number;
  keepAwake: boolean;
  allowPersistentRules: boolean;
  hostName: string;
  hostId: string;
  hostPubkeyB64: string;
  tunnelUrl: string;
  relayUrl: string;
  relayRoomId: string;
  hasRelayToken: boolean;
  notifyAlwaysExternal: boolean;
  companionEntryUrl?: string;
  webPushEnabled?: boolean;
  mdnsEnabled?: boolean;
  vapidSubject?: string;
  updatedAt: number;
};

export type MobileRemoteConfigUpdate = {
  enabled?: boolean;
  bindPort?: number;
  keepAwake?: boolean;
  allowPersistentRules?: boolean;
  hostName?: string;
  tunnelUrl?: string;
  relayUrl?: string;
  relayRoomId?: string;
  relayToken?: string;
  notifyAlwaysExternal?: boolean;
  companionEntryUrl?: string;
  webPushEnabled?: boolean;
  mdnsEnabled?: boolean;
  vapidSubject?: string;
};

export type TailscaleInfo = {
  available: boolean;
  running: boolean;
  ip?: string | null;
  magicDnsHost?: string | null;
  serveHttpsUrl?: string | null;
  serveHttpsActive: boolean;
};

export type MdnsStatus = {
  active: boolean;
  serviceType: string;
  advertisedIp?: string | null;
  port?: number | null;
};

/** Mirrors `mobile_protocol::WebPushPreferences`, in snake_case as on the wire. */
export type WebPushPreferences = {
  approval: boolean;
  answer: boolean;
  completed: boolean;
  failure: boolean;
  show_session_name: boolean;
  muted_sessions: string[];
};

export type WebPushSubscriptionMeta = {
  id: string;
  deviceId: string;
  endpointHash: string;
  redactedTarget: string;
  label?: string | null;
  createdAt: number;
  lastSentAt?: number | null;
  lastStatus?: string | null;
  lastError?: string | null;
  preferences: WebPushPreferences;
};

export type DesktopWebPushSummary = {
  enabled: boolean;
  vapidReady: boolean;
  vapidPublicKey?: string | null;
  subscriptionCount: number;
  subscriptions: WebPushSubscriptionMeta[];
};

export type PairedDeviceRecord = {
  deviceId: string;
  name: string;
  platform: DevicePlatform;
  pubkeyB64: string;
  permission: DevicePermission;
  createdAt: number;
  lastSeenAt: number;
  lastTransport?: TransportKind | null;
  revokedAt?: number | null;
};

export type NotifyChannelRecord = {
  channelId: string;
  kind: NotifyChannelKind;
  name: string;
  endpointUrl: string;
  hasCredential: boolean;
  enabled: boolean;
  events: NotifyEventType[];
  lastStatus?: string | null;
  lastError?: string | null;
  lastSentAt?: number | null;
  createdAt: number;
};

export type NotifyChannelDraft = {
  channelId?: string | null;
  kind: NotifyChannelKind;
  name: string;
  endpointUrl: string;
  credential?: string | null;
  enabled: boolean;
  events: NotifyEventType[];
};

export type RelayBridgeState = 'disabled' | 'connecting' | 'connected' | 'error';

export type RelayBridgeStatus = {
  state: RelayBridgeState;
  error?: string | null;
  url?: string | null;
  roomId?: string | null;
  lastResponseAt?: number | null;
  nextRetryAt?: number | null;
  retryAttempt?: number;
  maxRetryAttempts?: number;
};

export type QuickTunnelState = 'idle' | 'starting' | 'running' | 'error';

export type QuickTunnelStatus = {
  available: boolean;
  binaryPath?: string | null;
  state: QuickTunnelState;
  publicUrl?: string | null;
  error?: string | null;
  startedAt?: number | null;
};

export type MobileRemoteDiagnosticPath =
  | 'listener'
  | 'lan'
  | 'tailscale'
  | 'quick_tunnel'
  | 'custom_tunnel'
  | 'relay_web'
  | 'relay_device'
  | 'relay';

export type MobileDiagnosticStage = 'relay_health' | 'relay_room' | 'relay_host'
  | 'relay_web' | 'tunnel_web' | 'quick_web' | 'relay_device';

export type MobileRemoteDiagnosticStatus = 'ok' | 'warn' | 'error' | 'unconfigured';

export type MobileRemoteDiagnosticCheck = {
  path: MobileRemoteDiagnosticPath;
  status: MobileRemoteDiagnosticStatus;
  code: string;
  url?: string | null;
  latencyMs?: number | null;
  detail?: string | null;
};

export type MobileRemoteDiagnosis = {
  checkedAt: number;
  serviceEnabled: boolean;
  checks: MobileRemoteDiagnosticCheck[];
};

export type MobileRemoteChangedKind =
  | 'status_changed'
  | 'device_paired'
  | 'device_connected'
  | 'device_disconnected'
  | 'device_revoked'
  | 'relay_changed'
  | 'tunnel_changed';

/** Desktop event payload emitted on `cliora:mobile-remote-changed`. */
export type MobileRemoteChangedEvent = {
  kind: MobileRemoteChangedKind;
  deviceId?: string | null;
  deviceName?: string | null;
  platform?: DevicePlatform | null;
  transport?: TransportKind | null;
  state?: string | null;
  error?: string | null;
  timestamp: number;
};

export type ActiveConnectionInfo = {
  connectionId: string;
  deviceId: string;
  deviceName: string;
  transport: TransportKind;
  connectedAt: number;
};

export type MobileRemoteStatus = {
  config: MobileRemoteConfig;
  hostFingerprint: string;
  running: boolean;
  listenAddr?: string | null;
  listenError?: string | null;
  endpoints: EndpointCandidate[];
  relay: RelayBridgeStatus;
  quickTunnel?: QuickTunnelStatus;
  tailscale?: TailscaleInfo;
  mdns?: MdnsStatus;
  webPush?: DesktopWebPushSummary;
  webBundleEmbedded?: boolean;
  activeConnections: ActiveConnectionInfo[];
  activeDeviceCount: number;
  pairedDeviceCount: number;
  pendingSecretApprovals: number;
};

export type IssuedPairingTicket = {
  ticketId: string;
  uri: string;
  qrSvg: string;
  appTarget?: string | null;
  relayWebUrl?: string | null;
  relayWebQrSvg?: string | null;
  webUrl: string;
  webQrSvg: string;
  shortCode: string;
  targetSessionId?: string | null;
  targetSessionKind?: 'acp' | 'pty' | null;
  hostId: string;
  hostName: string;
  hostFingerprint: string;
  endpoints: EndpointCandidate[];
  issuedAt: number;
  expiresAt: number;
  ttlSeconds: number;
};

export type NotifyDeliveryResult = {
  channelId: string;
  ok: boolean;
  error?: string | null;
  sentAt: number;
};

/** Normalize either camelCase `SessionGridEvent` or snake_case `PtyGridState` into `SessionGridEvent`. */
export function normalizeSessionGridEvent(raw: SessionGridEvent | PtyGridState): SessionGridEvent {
  if ('sessionId' in raw) {
    return raw;
  }
  return {
    sessionId: raw.session_id,
    cols: raw.cols,
    rows: raw.rows,
    owner: raw.owner,
  };
}
