import type {
  AccessDecision,
  AttentionItem,
  AttentionKind,
  BatchPermissionDecision,
  ConnectionState,
  DevicePermission,
  DevicePlatform,
  DirectoryListingPayload as BaseDirectoryListingPayload,
  ElicitationAction,
  EndpointCandidate,
  MobileRemoteErrorCode,
  NotifyChannelKind,
  PtyGridState,
  PtyWidthOwner,
  RemoteAcpAttachment,
  RemoteAcpCatalogChoice,
  RemoteAcpCatalogSelector,
  RemoteAcpConfigCatalogEntry,
  RemoteAcpInitialSetting,
  RemoteAcpInitialSettingSelector,
  RemoteHunkRange,
  RemoteLaunchInteraction,
  RemoteLaunchMode,
  RemoteLaunchRequest,
  RemoteWorktreeBase,
  RemoteWorktreeMode,
  RewindTarget,
  RpcErrorPayload,
  SecretApprovalReadonlyNotice,
  SessionKind,
  TransportKind,
} from '@cliora/types/mobileRemote';
import type {
  AcpAccess,
  AcpCheckpointList,
  AcpElicitation,
  AcpEvent,
  AcpFileList,
  AcpHunkRevertResult,
  AcpInitialSetting,
  AcpInitialSettingSelector,
  AcpProtocolPreference,
  AcpQueue,
  AcpRevertPreview,
  AcpRevertResult,
  AcpReviewFileDiff,
  AcpSessionConfig,
  AcpSessionSnapshot as BaseAcpSessionSnapshot,
  AcpSubagentHistory,
  AcpTimelineItem,
  AcpToolCall,
  AcpUndoResult,
  AcpWorktreeChanges,
  AcpWorktreeFileDiff,
} from '@cliora/types/acp';
import type {
  LaunchResult,
  Project,
  RemoteSessionIndexEntry,
  WorkbenchSession,
  WorkbenchWorktree,
  WorktreeBase,
  WorktreeBasePreview,
} from '@cliora/types/launch';
import type { HistoryDetail, HistorySession, UsageReport } from '@cliora/types/history';
import type { UsageCache, UsageError, UsageMetric } from '@cliora/types/usage';
import type { RemoteProject, RemoteTarget } from '@cliora/types/remote';
import type { AcpLaunchPreset } from '@cliora/types/acpPresets';
import type {
  BusinessWorkspace,
  WorkspaceLocation,
  WorkspaceRepository,
} from '@cliora/types/workspaces';

export type {
  AccessDecision,
  AcpAccess,
  AcpCheckpointList,
  AcpElicitation,
  AcpEvent,
  AcpFileList,
  AcpHunkRevertResult,
  AcpInitialSetting,
  AcpInitialSettingSelector,
  AcpLaunchPreset,
  AcpProtocolPreference,
  AcpQueue,
  AcpRevertPreview,
  AcpRevertResult,
  AcpReviewFileDiff,
  AcpSessionConfig,
  AcpSubagentHistory,
  AcpTimelineItem,
  AcpToolCall,
  AcpUndoResult,
  AcpWorktreeChanges,
  AcpWorktreeFileDiff,
  AttentionItem,
  AttentionKind,
  BatchPermissionDecision,
  BusinessWorkspace,
  ConnectionState,
  DevicePermission,
  DevicePlatform,
  ElicitationAction,
  EndpointCandidate,
  HistoryDetail,
  HistorySession,
  LaunchResult,
  MobileRemoteErrorCode,
  NotifyChannelKind,
  Project,
  PtyGridState,
  PtyWidthOwner,
  RemoteAcpAttachment,
  RemoteAcpCatalogChoice,
  RemoteAcpCatalogSelector,
  RemoteAcpConfigCatalogEntry,
  RemoteAcpInitialSetting,
  RemoteAcpInitialSettingSelector,
  RemoteHunkRange,
  RemoteLaunchInteraction,
  RemoteLaunchMode,
  RemoteLaunchRequest,
  RemoteProject,
  RemoteSessionIndexEntry,
  RemoteTarget,
  RemoteWorktreeBase,
  RemoteWorktreeMode,
  RewindTarget,
  RpcErrorPayload,
  SecretApprovalReadonlyNotice,
  SessionKind,
  TransportKind,
  UsageCache,
  UsageError,
  UsageMetric,
  UsageReport,
  WorkbenchSession,
  WorkbenchWorktree,
  WorkspaceLocation,
  WorkspaceRepository,
  WorktreeBase,
  WorktreeBasePreview,
};

/** R14 Shared-Service Tiered Permission Profile (`src-tauri/src/acp/permission_profile.rs`). */
export type AcpPermissionProfile = 'manual' | 'workspace_safe' | 'auto_yolo';

/** Mobile companion view of `AcpSessionSnapshot` with M2/M4 optional fields (graceful fallback on older hosts). */
export type AcpSessionSnapshot = BaseAcpSessionSnapshot & {
  permissionProfile?: AcpPermissionProfile;
  permissionProfileLocked?: boolean;
  customTitle?: string | null;
  archived?: boolean;
};

/** Mirrors `mobile_protocol::RpcResponse::Directories` with optional Windows logical `drives`. */
export type DirectoryListingPayload = BaseDirectoryListingPayload & {
  drives?: string[];
};

/** Mirrors `mobile-app/src-tauri/src/commands.rs::CommandError`. */
export type CommandError = {
  code: string;
  message: string;
  retryable: boolean;
};

/** Mirrors `mobile-app/src-tauri/src/commands.rs::NativeCapabilities`. */
export type NativeCapabilities = {
  platform: DevicePlatform;
  nativeNotifications: boolean;
  cameraQrScanner: boolean;
  photoPicker: boolean;
  lanDiscovery?: boolean;
};

/** Mirrors R8 `mobile_discover_lan_hosts` entry (`mobile-app/src-tauri/`). */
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

// --- R2 Git Delivery Types (`src-tauri/src/git_delivery.rs`, camelCase) ---

export type GitInProgressOp = 'merge' | 'rebase' | 'cherryPick' | 'revert' | 'bisect';
export type GitPrCliKind = 'gh' | 'glab';
export type GitMergeMode = 'merge' | 'squash' | 'rebase';
export type GitMergeOutcome = 'merged' | 'rebased' | 'conflictAborted' | 'conflictKept';

export type GitStatusFile = {
  path: string;
  code: string;
  origPath?: string | null;
};

export type GitCommitSummary = {
  oid: string;
  shortOid: string;
  subject: string;
  author: string;
  relativeTime: string;
};

export type GitDeliveryStatus = {
  indexRevision?: string | null;
  worktreeRevision?: string | null;
  available: boolean;
  reason?: string | null;
  repoRoot?: string | null;
  branch?: string | null;
  detachedHead: boolean;
  headOid?: string | null;
  upstream?: string | null;
  remoteName?: string | null;
  remoteUrl?: string | null;
  ahead: number;
  behind: number;
  inProgressOp?: GitInProgressOp | null;
  isLinkedWorktree: boolean;
  mainCheckout?: string | null;
  defaultBaseBranch?: string | null;
  stagedFiles: GitStatusFile[];
  unstagedFiles: GitStatusFile[];
  untrackedFiles: GitStatusFile[];
  conflictedFiles: string[];
  recentCommits: GitCommitSummary[];
  prCli?: GitPrCliKind | null;
  webPrUrl?: string | null;
};

export type GitCommitResult = {
  oid: string;
  shortOid: string;
  title: string;
  status: GitDeliveryStatus;
};

export type GitPushResult = {
  remote: string;
  branch: string;
  upstream?: string | null;
  remoteUrl?: string | null;
  webPrUrl?: string | null;
  output: string;
  status: GitDeliveryStatus;
};

export type GitMergeWorktreeResult = {
  outcome: GitMergeOutcome;
  mode: GitMergeMode;
  sourceBranch: string;
  targetBranch: string;
  conflictedFiles: string[];
  conflictDirectory?: string | null;
  aborted: boolean;
  agentHandoffPrompt?: string | null;
  message: string;
  status: GitDeliveryStatus;
};

export type GitCreatePrResult = {
  created: boolean;
  cliUsed?: GitPrCliKind | null;
  prUrl?: string | null;
  fallbackWebUrl?: string | null;
  branch: string;
  message: string;
};

// --- R3 Workspace Read-Only File Tree & Code Viewer Types (`src-tauri/src/workspace_files.rs`, camelCase) ---

export type WorkspaceEntryKind = 'dir' | 'file';

export type WorkspaceTreeEntry = {
  name: string;
  path: string;
  kind: WorkspaceEntryKind;
  sizeBytes?: number | null;
  hasChildren?: boolean | null;
};

export type WorkspaceTreeListing = {
  root: string;
  relativePath: string;
  entries: WorkspaceTreeEntry[];
  truncated: boolean;
  showHidden: boolean;
};

export type WorkspaceFileStatus = 'ok' | 'binary' | 'tooLarge';

export type WorkspaceFileContent = {
  path: string;
  status: WorkspaceFileStatus;
  content?: string | null;
  sizeBytes: number;
  totalLines?: number | null;
  startLine?: number | null;
  endLine?: number | null;
  truncated: boolean;
  language?: string | null;
  reason?: string | null;
};

// --- R6 Native Agent History List Types ---

export type AcpNativeSessionSummary = {
  sessionId: string;
  title?: string | null;
  cwd?: string | null;
  updatedAt?: string | null;
  messageCount?: number | null;
};

export type AcpHistoryListPage = {
  sessions: AcpNativeSessionSummary[];
  nextCursor?: string | null;
  activeNativeId?: string | null;
};

// --- R9 Self-Hosted Web Push (VAPID) Status Payload (snake_case) ---

export type WebPushStatusPayload = {
  enabled: boolean;
  supported: boolean;
  vapid_public_key?: string | null;
  subscribed: boolean;
  subscription_count: number;
  companion_entry_url?: string | null;
  relay_push_available: boolean;
};

/**
 * Mirrors `mobile_protocol::WebPushPreferences`: what the desktop pushes to this device in the background. It applies
 * to the device's subscriptions, so the desktop refuses it before `web_push_subscribe`, keeps it when the endpoint
 * changes and forgets it with `web_push_unsubscribe`: send it again after subscribing.
 */
export type WebPushPreferences = {
  /** Includes approvals that can only be given on the desktop. */
  approval: boolean;
  answer: boolean;
  completed: boolean;
  failure: boolean;
  show_session_name: boolean;
  /**
   * `native_id ?? id` of the sessions that push no completion or failure; approvals and questions still come. The
   * desktop keeps the last 200.
   */
  muted_sessions: string[];
};

/** Mirrors `mobile-app/src-tauri/src/storage.rs::DeviceIdentitySummary`. */
export type DeviceIdentitySummary = {
  deviceId: string;
  devicePubkeyB64: string;
  fingerprint: string;
  deviceName: string;
  platform: DevicePlatform;
};

/** Mirrors `mobile-app/src-tauri/src/storage.rs::HostProfileSummary`. */
export type HostProfileSummary = {
  hostId: string;
  hostName: string;
  hostPubkeyB64: string;
  hostFingerprint: string;
  permission: DevicePermission;
  allowPersistentRules: boolean;
  endpoints: EndpointCandidate[];
  relayRoomId?: string | null;
  hasRelayToken: boolean;
  pairedAt: number;
  lastConnectedAt?: number | null;
  lastTransport?: TransportKind | null;
  enabled: boolean;
};

/** Mirrors `mobile-app/src-tauri/src/storage.rs::HostListResponse`. */
export type HostListResponse = {
  activeHostId?: string | null;
  hosts: HostProfileSummary[];
};

/** Mirrors `mobile-app/src-tauri/src/storage.rs::ProfileBackupExportResult`. */
export type ProfileBackupExportResult = {
  format: string;
  payload: string;
  hostCount: number;
  exportedAt: number;
};

/** Mirrors `mobile-app/src-tauri/src/storage.rs::ProfileBackupImportResult`. */
export type ProfileBackupImportResult = {
  identity: DeviceIdentitySummary;
  hosts: HostListResponse;
  importedHostCount: number;
  /** As they were exported and not checked. Missing in a backup of an earlier version. */
  preferences?: BackupPreferences | null;
};

/** Settings of this phone inside a backup. Both runtimes only pass them on; an earlier version ignores them. */
export type BackupPreferences = { quickReplies?: unknown };

/** Mirrors `mobile-app/src-tauri/src/storage.rs::MobileStorageStatus`. */
export type MobileStorageStatus = {
  persistent: boolean;
  backend: 'native_fs' | 'local_storage' | 'memory_fallback' | string;
  hostCount: number;
};

/** Mirrors `mobile-app/src-tauri/src/transport.rs::RouteAttemptSummary`. */
export type RouteAttemptSummary = {
  kind: TransportKind;
  url: string;
  outcome: 'connected' | 'host_offline' | 'failed' | 'skipped' | string;
  detail?: string | null;
};

/** Mirrors `mobile-app/src-tauri/src/transport.rs::PairingTicketPreview`. */
export type PairingTicketPreview = {
  ticketId: string;
  hostId: string;
  hostName: string;
  hostFingerprint: string;
  endpoints: EndpointCandidate[];
  relayRoomId?: string | null;
  hasRelayToken: boolean;
  issuedAt: number;
  expiresAt: number;
};

/** Mirrors `mobile-app/src-tauri/src/connection.rs::PairOutcome`. */
export type PairOutcome = {
  host: HostProfileSummary;
  transport: TransportKind;
  attempts: RouteAttemptSummary[];
};

/** Mirrors `mobile-app/src-tauri/src/connection.rs::ConnectionStatus`. */
export type ConnectionStatus = {
  hostId?: string | null;
  hostName?: string | null;
  state: ConnectionState;
  activeTransport?: TransportKind | null;
  activeEndpoint?: string | null;
  permission?: DevicePermission | null;
  allowPersistentRules: boolean;
  sessionBindingId?: string | null;
  reason?: string | null;
  attemptCount: number;
  lastConnectedAt?: number | null;
  lastResponseAt?: number | null;
  retryAt?: number | null;
  routeAttempts: RouteAttemptSummary[];
};

/** Mirrors `mobile-app/src-tauri/src/sync.rs::SessionEndedInfo`. */
export type SessionEndedInfo = {
  sessionId: string;
  reason: string;
  exitCode?: number | null;
  endedAt: number;
};

/** Mirrors `mobile-app/src-tauri/src/sync.rs::HostSyncCursors`. */
export type HostSyncCursors = {
  hostId: string;
  acpCursors: Record<string, number>;
  ptyOffsets: Record<string, number>;
  ptyGrids: Record<string, PtyGridState>;
  endedSessions: Record<string, SessionEndedInfo>;
};

export type CatalogProject = Project & {
  isRemote?: boolean;
  targetId?: string;
  remoteProjectKey?: string;
  worktrees?: WorkbenchWorktree[];
  worktreeError?: string;
};

export type CatalogRemoteTarget = RemoteTarget & {
  projects?: Array<RemoteProject & { remoteProjectKey?: string }>;
};

export type CatalogAdapter = {
  descriptor?: {
    id: string;
    name: string;
  };
  id?: string;
  name?: string;
  installed?: boolean;
  acp?:
    | boolean
    | {
        entry?: { yolo?: unknown } | null;
        state?: string;
        reason?: string;
        evidence?: string;
        defaultProtocol?: AcpProtocolPreference;
        remoteRefusal?: string | null;
      };
  acpSupported?: boolean;
  acpReason?: string | null;
  yoloAvailable?: boolean;
  yoloSupported?: boolean;
  launchForm?: string;
  launch?: {
    state?: string;
    reason?: string;
  };
  launchSupported?: boolean;
  /** R16 read-only custom stdio ACP agent marker from desktop `LaunchCatalog`. */
  custom?: boolean;
  source?: string | null;
};

/** Mirrors `mobile_protocol::LaunchCatalogPayload`. */
export type LaunchCatalogPayload = {
  generated_at: number;
  projects: CatalogProject[];
  workspaces: Array<BusinessWorkspace | Record<string, unknown>>;
  presets: AcpLaunchPreset[];
  adapters: CatalogAdapter[];
  remote_targets: CatalogRemoteTarget[];
  home_directory?: string | null;
  acp_config_catalog?: RemoteAcpConfigCatalogEntry[];
};

/** Mirrors one entry produced by `src-tauri/src/mobile_remote/rpc_handler.rs::build_quota_items`. */
export type QuotaOverviewItem = {
  queryId?: string | null;
  name: string;
  site?: string | null;
  toolId?: string | null;
  supported: boolean;
  status: 'ok' | 'error' | 'unsupported' | 'unconfigured' | 'idle' | string;
  enabled?: boolean;
  reason?: string | null;
  cache?: UsageCache | null;
};

export type OverviewFailure = {
  source?: string;
  toolId?: string;
  error?: string;
  message?: string;
};

/** Mirrors `mobile_protocol::OverviewSnapshotPayload`. */
export type OverviewSnapshotPayload = {
  host_id: string;
  host_name: string;
  synced_at: number;
  adapter_catalog: Record<string, unknown>;
  quota_items: QuotaOverviewItem[];
  usage_report: UsageReport | null;
  recent_history: HistorySession[];
  failures: OverviewFailure[];
};

/** Mirrors `mobile-app/src-tauri/src/connection.rs::OverviewFetchResult`. */
export type OverviewFetchResult = {
  hostId: string;
  hostName: string;
  fromCache: boolean;
  cachedAt: number;
  snapshot: OverviewSnapshotPayload;
};

/** Mirrors `mobile_protocol::OfflineOverviewCache`. */
export type OfflineOverviewCache = {
  host_id: string;
  host_name: string;
  cached_at: number;
  snapshot: OverviewSnapshotPayload;
};

/** Names in `HostStatusPayload.features`. A desktop that predates a name does not send it; ignore unknown ones. */
export type HostFeature = 'reply_marker' | 'attachment_upload' | 'push_preferences';

/**
 * Mirrors `mobile_protocol::AcpReplyMarker`: what the agent last produced. Sending a message, renaming and archiving
 * leave it unchanged. `outcome` is empty while no turn has ended since the desktop opened or restored the conversation,
 * and `cancelled` for a turn the user stopped, whatever the agent reported.
 *
 * A different marker does not by itself mean a new reply: after a restore `outcome` can be empty, and `turn_id` or
 * `message_id` can differ for the same content. Do not decide by equality alone.
 */
export type AcpReplyMarker = {
  message_id?: string | null;
  length: number;
  outcome: string;
  turn_id?: string | null;
};

/** Mirrors `mobile_protocol::AttachmentUploadPayload`: continue the upload at `received_bytes`. */
export type AttachmentUploadPayload = {
  upload_id: string;
  received_bytes: number;
  total_bytes: number;
  complete: boolean;
};

/** One chunk of an upload. `upload_id` is chosen here: 8 to 64 characters of `[A-Za-z0-9_-]`. */
export type AttachmentUploadChunk = {
  upload_id: string;
  name: string;
  mime_type: string;
  total_bytes: number;
  offset: number;
  data_base64: string;
};

/** Mirrors `mobile_protocol::AcpSessionSummary` (lightweight home metadata without full timeline). */
export type AcpSessionSummary = {
  id: string;
  tool_id: string;
  project_id?: string | null;
  directory: string;
  state: string;
  title?: string | null;
  custom_title?: string | null;
  archived: boolean;
  pending_count: number;
  timeline_count: number;
  last_message_preview?: string | null;
  seq: number;
  updated_at: number;
  has_ssh_owner: boolean;
  end_reason: string;
  permission_profile: AcpPermissionProfile;
  permission_profile_locked: boolean;
  /** The agent's own session id; it survives a restore that changes `id`. Absent on older desktops. */
  native_id?: string | null;
  /** Absent on older desktops. */
  reply_marker?: AcpReplyMarker | null;
};

/** Mirrors `mobile_protocol::WorkbenchSummaryPayload` (R6, R9). */
export type WorkbenchSummaryPayload = {
  host_id: string;
  host_name: string;
  generated_at: number;
  attention: AttentionItem[];
  secret_notices: SecretApprovalReadonlyNotice[];
  acp_sessions: AcpSessionSummary[];
  pty_sessions: WorkbenchSession[];
  pty_grids: PtyGridState[];
  unattached_remote_sessions: RemoteSessionIndexEntry[];
};

/** Mirrors `mobile_protocol::WorkbenchSnapshotPayload`. */
export type WorkbenchSnapshotPayload = {
  host_id: string;
  host_name: string;
  generated_at: number;
  attention: AttentionItem[];
  secret_notices: SecretApprovalReadonlyNotice[];
  acp_sessions: AcpSessionSnapshot[];
  pty_sessions: WorkbenchSession[];
  pty_grids: PtyGridState[];
  unattached_remote_sessions: RemoteSessionIndexEntry[];
};

export type AcpCatchUpPayload =
  | {
      mode: 'delta';
      session_id: string;
      events: AcpEvent[];
      latest_seq: number;
    }
  | {
      mode: 'full_snapshot';
      session_id: string;
      snapshot: AcpSessionSnapshot;
      latest_seq: number;
      truncated: boolean;
    };

export type PtyReplayPayload = {
  session_id: string;
  data_base64: string;
  start_offset: number;
  end_offset: number;
  cols: number;
  rows: number;
  truncated: boolean;
  owner: PtyWidthOwner;
};

export type BatchPermissionItemStatus = 'settled' | 'already_settled' | 'failed';

export type BatchPermissionItemResult = {
  request_id: string;
  status: BatchPermissionItemStatus;
  error?: string | null;
};

export type ActionAckPayload = {
  settled: boolean;
  already_settled: boolean;
  detail?: string | null;
  batch_results?: BatchPermissionItemResult[] | null;
};

export type SubscribeResult = {
  acp_catchups: AcpCatchUpPayload[];
  pty_replays: PtyReplayPayload[];
  attention: AttentionItem[];
  secret_notices: SecretApprovalReadonlyNotice[];
};

export type HostStatusPayload = {
  host_id: string;
  host_name: string;
  protocol: string;
  app_version: string;
  permission: DevicePermission;
  allow_persistent_rules: boolean;
  keep_awake_enabled: boolean;
  transport: TransportKind;
  server_time: number;
  /** Optional capabilities, see `HostFeature`. Absent on older desktops. */
  features?: string[];
};

export type AcpRevertOutcomePayload = {
  turn_id: string;
  restored: string[];
  deleted: string[];
  undo_id?: string | null;
};

export type AcpHunkRevertOutcomePayload = {
  status: string;
  reason?: string | null;
  path: string;
  undo_id?: string | null;
};

export type AcpUndoOutcomePayload = {
  status: string;
  reason?: string | null;
  paths: string[];
};

/** Mirrors `mobile_protocol::RemoteAcpForkPrompt`. */
export type RemoteAcpForkPrompt = {
  text: string;
  attachments?: RemoteAcpAttachment[];
};

export type AcpCancelWorkItemKind = 'tool' | 'terminal' | 'session';

/** Mirrors `mobile_protocol::RemotePromptSummary` (read-only; never contains resolved secrets). */
export type RemotePromptSummary = {
  id: string;
  title: string;
  preview: string;
  tags?: string[];
  favorite: boolean;
  updated_at: number;
  has_secret_refs: boolean;
};

/** Mirrors `mobile_protocol::RemotePromptDocument` (raw template text only; unresolved placeholders). */
export type RemotePromptDocument = {
  id: string;
  title: string;
  body: string;
  tags?: string[];
  updated_at: number;
  has_secret_refs: boolean;
};

/** Mirrors `mobile_protocol::RemoteNotifyChannelStatus` (strictly desensitized target summary). */
export type RemoteNotifyChannelStatus = {
  id: string;
  name: string;
  kind: NotifyChannelKind;
  enabled: boolean;
  redacted_target: string;
  last_sent_at?: number | null;
  last_status?: string | null;
  last_error?: string | null;
};

export type NotifyChannelsStatusPayload = {
  always_external: boolean;
  channels: RemoteNotifyChannelStatus[];
};

export type NotifyChannelTestPayload = {
  ok: boolean;
  status_code?: number | null;
  error?: string | null;
};

/** Mirrors `mobile_protocol::RpcRequest` (`#[serde(tag = "method", content = "params", rename_all = "snake_case")]`). */
export type RpcRequest =
  | { method: 'host_status' }
  | {
      method: 'subscribe';
      params: {
        acp_cursors: Record<string, number>;
        pty_offsets: Record<string, number>;
        focused_session_id?: string | null;
        summary_only?: boolean;
      };
    }
  | { method: 'set_focus_session'; params: { session_id?: string | null } }
  | { method: 'workbench_snapshot' }
  | { method: 'workbench_summary' }
  | { method: 'attention_list' }
  | { method: 'acp_list_sessions' }
  | {
      method: 'acp_get_snapshot';
      params: { session_id: string; tail_limit?: number | null; before_seq?: number | null };
    }
  | { method: 'acp_catch_up'; params: { session_id: string; after_seq: number } }
  | { method: 'acp_get_media'; params: { session_id: string; media_id: string } }
  | { method: 'acp_get_worktree_diff'; params: { session_id: string } }
  | {
      method: 'acp_get_worktree_file_diff';
      params: { session_id: string; path: string; review_scope?: string | null };
    }
  | { method: 'acp_review_file_diff'; params: { session_id: string; scope: string; path: string } }
  | { method: 'acp_list_checkpoints'; params: { session_id: string } }
  | { method: 'acp_preview_rewind'; params: { session_id: string; target: RewindTarget } }
  | { method: 'acp_list_files'; params: { session_id: string; query?: string | null; limit?: number | null } }
  | {
      method: 'acp_subagent_history';
      params: {
        session_id: string;
        child_session_id: string;
        offset?: number | null;
        limit?: number | null;
      };
    }
  | { method: 'acp_send_prompt'; params: { session_id: string; text: string; attachments: RemoteAcpAttachment[] } }
  | { method: 'acp_stop_turn'; params: { session_id: string } }
  | { method: 'acp_force_stop'; params: { session_id: string; turn_id?: string } }
  | { method: 'acp_set_mode'; params: { session_id: string; mode_id: string } }
  | { method: 'acp_set_config'; params: { session_id: string; config_id: string; value: unknown } }
  | {
      method: 'acp_cancel_work_item';
      params: { session_id: string; kind: AcpCancelWorkItemKind | string; target: string; subagent?: string | null };
    }
  | { method: 'acp_kill_terminal'; params: { session_id: string; terminal_id: string } }
  | { method: 'acp_reconnect'; params: { session_id: string } }
  | { method: 'acp_resume_session'; params: { session_id: string } }
  | { method: 'acp_close'; params: { session_id: string } }
  | {
      method: 'acp_fork_session';
      params: {
        session_id: string;
        source_native_id?: string | null;
        message_id?: string | null;
        initial_prompt?: RemoteAcpForkPrompt | null;
      };
    }
  | {
      method: 'acp_respond_permission';
      params: { session_id: string; request_id: string; option_id?: string | null; cancelled?: boolean };
    }
  | { method: 'acp_respond_batch_permission'; params: { session_id: string; decisions: BatchPermissionDecision[] } }
  | { method: 'acp_respond_access'; params: { session_id: string; request_id: string; decision: AccessDecision } }
  | {
      method: 'acp_respond_elicitation';
      params: { session_id: string; request_id: string; action: ElicitationAction; content?: Record<string, unknown> | null };
    }
  | { method: 'acp_queue_add'; params: { session_id: string; action?: { turn_id: string; interrupt: boolean }; text: string; attachments: RemoteAcpAttachment[] } }
  | { method: 'acp_attachment_upload'; params: AttachmentUploadChunk }
  | { method: 'acp_attachment_discard'; params: { upload_id: string } }
  | { method: 'acp_queue_update'; params: { session_id: string; item_id: string; text: string } }
  | { method: 'acp_queue_remove'; params: { session_id: string; item_id: string } }
  | { method: 'acp_queue_set_paused'; params: { session_id: string; paused: boolean } }
  | { method: 'acp_queue_send_now'; params: { session_id: string; action?: { turn_id: string; interrupt: boolean }; item_id: string } }
  | { method: 'acp_queue_reorder'; params: { session_id: string; item_id: string; delta: number } }
  | { method: 'acp_rewind_checkpoint'; params: { session_id: string; target: RewindTarget; confirmed: boolean } }
  | { method: 'acp_undo_rewind'; params: { session_id: string; undo_id: string; confirmed: boolean } }
  | { method: 'acp_add_permission_rule'; params: { session_id: string; request_id: string } }
  | { method: 'acp_set_auto_approve'; params: { session_id: string; enabled: boolean } }
  | { method: 'pty_list_sessions' }
  | { method: 'pty_replay'; params: { session_id: string; after_offset?: number | null } }
  | { method: 'pty_write_input'; params: { session_id: string; data_base64: string } }
  | {
      method: 'pty_set_width_mode';
      params: { session_id: string; take_control: boolean; cols?: number | null; rows?: number | null };
    }
  | { method: 'pty_resize'; params: { session_id: string; cols: number; rows: number } }
  | { method: 'pty_close'; params: { session_id: string } }
  | { method: 'launch_catalog' }
  | { method: 'list_directories'; params: { target_id?: string | null; path?: string | null } }
  | {
      method: 'worktree_base_preview';
      params: { directory: string; base?: WorktreeBase | null; task_text?: string | null };
    }
  | { method: 'launch_session'; params: { request: RemoteLaunchRequest } }
  | { method: 'attach_remote_session'; params: { target_id: string; remote_session_id: string } }
  | { method: 'overview_snapshot' }
  | { method: 'overview_refresh_quota'; params: { tool_id?: string | null } }
  | {
      method: 'overview_history_list';
      params: { query?: string | null; tool_id?: string | null; limit?: number | null; offset?: number | null };
    }
  | { method: 'overview_history_detail'; params: { session_id: string; source?: string | null } }
  | { method: 'overview_usage_report'; params: { days?: number | null } }
  | { method: 'prompts_list'; params: { query?: string | null; limit?: number | null } }
  | { method: 'prompts_get'; params: { id: string } }
  | { method: 'notify_channels_status' }
  | { method: 'notify_channel_test'; params: { channel_id: string } }
  // R2 Git Delivery
  | { method: 'git_delivery_status'; params: { session_id: string } }
  | {
      method: 'git_stage';
      params: { session_id: string; paths?: string[] | null; unstage?: boolean; expected_revision?: string | null };
    }
  | {
      method: 'git_commit';
      params: { session_id: string; title: string; body?: string | null; stage_all?: boolean; expected_revision?: string | null };
    }
  | {
      method: 'git_push';
      params: { session_id: string; remote?: string | null; set_upstream?: boolean };
    }
  | {
      method: 'git_merge_worktree';
      params: {
        session_id: string;
        mode: GitMergeMode;
        target_branch?: string | null;
        keep_conflicts?: boolean;
        squash_message?: string | null;
      };
    }
  | {
      method: 'git_create_pr';
      params: {
        session_id: string;
        title: string;
        body?: string | null;
        base_branch?: string | null;
        draft?: boolean;
      };
    }
  // R3 Workspace Read-Only Files
  | {
      method: 'workspace_list_tree';
      params: {
        session_id: string;
        relative_path?: string | null;
        show_hidden?: boolean;
        query?: string | null;
        limit?: number | null;
      };
    }
  | {
      method: 'workspace_read_file';
      params: {
        session_id: string;
        relative_path: string;
        start_line?: number | null;
        max_lines?: number | null;
        max_bytes?: number | null;
      };
    }
  // R6 Session Maintenance
  | { method: 'acp_compact'; params: { session_id: string } }
  | { method: 'acp_rename_session'; params: { session_id: string; title: string } }
  | { method: 'acp_set_archived'; params: { session_id: string; archived: boolean } }
  | { method: 'acp_history_list'; params: { session_id: string; cursor?: string | null } }
  | { method: 'acp_history_delete'; params: { session_id: string; native_id: string } }
  // R9 Web Push (VAPID)
  | { method: 'web_push_status' }
  | {
      method: 'web_push_subscribe';
      params: { endpoint: string; p256dh: string; auth: string; label?: string | null };
    }
  | { method: 'web_push_unsubscribe'; params: { endpoint?: string | null } }
  | { method: 'web_push_set_preferences'; params: { preferences: WebPushPreferences } }
  // R14 Permission Profile
  | {
      method: 'acp_set_permission_profile';
      params: { session_id: string; profile: AcpPermissionProfile };
    };

/** Mirrors `mobile_protocol::RpcResponse` (`#[serde(tag = "kind", content = "payload", rename_all = "snake_case")]`). */
export type RpcResponse =
  | { kind: 'host_status'; payload: HostStatusPayload }
  | { kind: 'subscribed'; payload: SubscribeResult }
  | { kind: 'workbench_snapshot'; payload: WorkbenchSnapshotPayload }
  | { kind: 'workbench_summary'; payload: WorkbenchSummaryPayload }
  | { kind: 'attention_list'; payload: { items: AttentionItem[]; secret_notices: SecretApprovalReadonlyNotice[] } }
  | { kind: 'acp_sessions'; payload: { sessions: AcpSessionSnapshot[] } }
  | {
      kind: 'acp_snapshot';
      payload: {
        session: AcpSessionSnapshot;
        has_more_history?: boolean;
        oldest_seq?: number | null;
        total_items?: number | null;
      };
    }
  | { kind: 'acp_catch_up'; payload: AcpCatchUpPayload }
  | { kind: 'acp_media'; payload: { mime_type: string; data_base64: string } }
  | { kind: 'acp_worktree_diff'; payload: { diff: AcpWorktreeChanges } }
  | {
      kind: 'acp_worktree_file_diff';
      payload: { diff: AcpWorktreeFileDiff; review_diff?: AcpReviewFileDiff | null };
    }
  | { kind: 'acp_review_file_diff'; payload: { diff: AcpReviewFileDiff } }
  | { kind: 'acp_checkpoints'; payload: { checkpoints: AcpCheckpointList } }
  | { kind: 'acp_files'; payload: { files: AcpFileList } }
  | { kind: 'acp_subagent_history'; payload: AcpSubagentHistory }
  | { kind: 'acp_rewind_preview'; payload: { preview: AcpRevertPreview | AcpReviewFileDiff } }
  | { kind: 'acp_revert_result'; payload: AcpRevertOutcomePayload }
  | { kind: 'acp_hunk_revert_result'; payload: AcpHunkRevertOutcomePayload }
  | { kind: 'acp_undo_result'; payload: AcpUndoOutcomePayload }
  | { kind: 'acp_permission_rule'; payload: { rule: Record<string, unknown> } }
  | { kind: 'action_ack'; payload: ActionAckPayload }
  | { kind: 'acp_attachment_upload'; payload: AttachmentUploadPayload }
  | { kind: 'pty_sessions'; payload: { sessions: WorkbenchSession[] } }
  | { kind: 'pty_replay'; payload: PtyReplayPayload }
  | { kind: 'pty_grid'; payload: PtyGridState }
  | { kind: 'launch_catalog'; payload: LaunchCatalogPayload }
  | { kind: 'directories'; payload: DirectoryListingPayload }
  | { kind: 'worktree_base_preview'; payload: { preview: WorktreeBasePreview } }
  | { kind: 'launch_result'; payload: { result: LaunchResult } }
  | { kind: 'overview_snapshot'; payload: OverviewSnapshotPayload }
  | { kind: 'overview_quota'; payload: { items: QuotaOverviewItem[]; synced_at: number } }
  | { kind: 'overview_history_list'; payload: { items: HistorySession[]; total?: number | null; failures: OverviewFailure[] } }
  | { kind: 'overview_history_detail'; payload: { detail: HistoryDetail } }
  | { kind: 'overview_usage_report'; payload: { report: UsageReport; synced_at: number } }
  | { kind: 'prompts_list'; payload: { items: RemotePromptSummary[]; total: number } }
  | { kind: 'prompts_get'; payload: RemotePromptDocument }
  | { kind: 'notify_channels_status'; payload: NotifyChannelsStatusPayload }
  | { kind: 'notify_channel_test'; payload: NotifyChannelTestPayload }
  // R2 Git Delivery
  | { kind: 'git_delivery_status'; payload: { status: GitDeliveryStatus } }
  | { kind: 'git_commit_result'; payload: { result: GitCommitResult } }
  | { kind: 'git_push_result'; payload: { result: GitPushResult } }
  | { kind: 'git_merge_worktree_result'; payload: { result: GitMergeWorktreeResult } }
  | { kind: 'git_create_pr_result'; payload: { result: GitCreatePrResult } }
  // R3 Workspace Read-Only Files
  | { kind: 'workspace_tree'; payload: { tree: WorkspaceTreeListing } }
  | { kind: 'workspace_file'; payload: { file: WorkspaceFileContent } }
  // R6 Session Maintenance
  | { kind: 'acp_history_list'; payload: { page: AcpHistoryListPage } }
  // R9 Web Push (VAPID)
  | { kind: 'web_push_status'; payload: WebPushStatusPayload }
  | { kind: 'web_push_preferences'; payload: WebPushPreferences }
  // R14 Permission Profile
  | {
      kind: 'acp_permission_profile';
      payload: { session_id: string; profile: AcpPermissionProfile; locked: boolean };
    };

/** Mirrors `mobile_protocol::RemoteEvent` (`#[serde(tag = "event", content = "data", rename_all = "snake_case")]`). */
export type RemoteEvent =
  | { event: 'attention_updated'; data: { items: AttentionItem[]; secret_notices: SecretApprovalReadonlyNotice[] } }
  | { event: 'acp_event'; data: { session_id: string; seq: number; payload: AcpEvent } }
  | { event: 'acp_worktree_changed'; data: { session_id: string; reason: string } }
  | { event: 'pty_created'; data: { session: WorkbenchSession } }
  | { event: 'pty_output'; data: { session_id: string; offset: number; data_base64: string } }
  | { event: 'pty_state'; data: { session_id: string; session: WorkbenchSession } }
  | { event: 'pty_exit'; data: { session_id: string; exit_code?: number | null; state_revision?: number | null } }
  | { event: 'pty_grid_changed'; data: PtyGridState }
  | { event: 'secret_pending_readonly'; data: SecretApprovalReadonlyNotice }
  | { event: 'secret_pending_cleared'; data: { remaining: number } }
  | { event: 'device_policy_changed'; data: { permission: DevicePermission; allow_persistent_rules: boolean } }
  | { event: 'host_shutting_down'; data: { reason: string } }
  | { event: 'session_meta_updated'; data: { session_id: string; custom_title?: string | null; archived: boolean } }
  | {
      event: 'acp_permission_profile_changed';
      data: { session_id: string; profile: AcpPermissionProfile; locked: boolean };
    }
  | {
      event: 'stream_lagged';
      data: { session_id?: string | null; dropped: number };
    };

/** Mirrors `mobile-app/src-tauri/src/connection.rs::CompanionEvent`. */
export type CompanionEvent =
  | { kind: 'connection_status_changed'; payload: ConnectionStatus }
  | { kind: 'subscribed'; payload: { host_id: string; result: SubscribeResult } }
  | { kind: 'remote_event'; payload: { host_id: string; seq: number; event: RemoteEvent } }
  | { kind: 'session_ended'; payload: { host_id: string; info: SessionEndedInfo } }
  | { kind: 'host_switched'; payload: { host_id: string } }
  | { kind: 'overview_cached'; payload: { host_id: string; cached_at: number } };

export type ActiveSessionRoute =
  | { kind: 'acp'; sessionId: string; attention?: { kind: 'approval' | 'answer'; requestId?: string } }
  | { kind: 'pty'; sessionId: string };

/** Strictly normalized session kind carried by local notifications (`notifications.rs`). */
export type NotificationSessionKind = 'acp' | 'pty' | 'secret_prompt';

export type LocalNotificationContext = {
  mutedByHost: Record<string, string[]>;
  /** Session ids and native ids whose completion and failure stay silent. */
  mutedSessionsByHost?: Record<string, string[]>;
  /** Off unless the person chose to see session names, which then show on the lock screen. */
  showSessionNames?: boolean;
  focusedHostId: string | null;
  focusedSessionId: string | null;
  locale?: 'zh' | 'en' | null;
};

/** Mirrors `mobile-app/src-tauri/src/notifications.rs::LocalNotificationPayload`. */
export type LocalNotificationPayload = {
  id: string;
  hostId: string;
  hostName: string;
  kind: string;
  title: string;
  body: string;
  sessionId?: string | null;
  sessionKind?: NotificationSessionKind | null;
  /** The cleaned name, only while session names are shown. */
  sessionName?: string | null;
  locale?: 'zh' | 'en' | null;
  timestamp: number;
};

/** Mirrors `mobile-app/src-tauri/src/notifications.rs::LocalNotificationRoute`. */
export type LocalNotificationRoute = {
  hostId: string;
  sessionId?: string | null;
  sessionKind?: NotificationSessionKind | null;
  kind: string;
};

export type MobileThemePreference = 'system' | 'light' | 'dark';

export type ResolvedMobileTheme = 'light' | 'dark';
