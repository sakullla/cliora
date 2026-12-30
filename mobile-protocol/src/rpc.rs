//! Typed workbench, attention, PTY, launch, and read-only overview RPCs and events (R3–R11).
//!
//! Security invariants enforced structurally by this schema:
//! - No RPC exists to approve Prompt Secrets or read raw secrets / credentials (R10/R11).
//! - `SecretApprovalReadonlyNotice` omits `approval_id`, `secret_id`, and any secret value (ADR-5).
//! - No RPC exists for desktop heavy-config writes (CLI config edits, plugin/agent/skill/MCP installs,
//!   prompt/rule library mutations, WebDAV sync settings, memory writes, or SSH host CRUD) (R11).
//! - High-risk persistent rules (`acp_add_permission_rule`), `autoApprove` (`acp_set_auto_approve`),
//!   and YOLO session launches require `AuthzTier::HighRiskPersistent` (locked by default).

use std::cmp::Reverse;
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::authz::{AuthzTier, DevicePermission};
use crate::error::RpcErrorPayload;
use crate::identity::TransportKind;
use crate::notify::NotifyChannelKind;

/// Top-level message carried inside an authenticated `SessionCipher` encrypted frame.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WireMessage {
    Request { id: u64, request: RpcRequest },
    Response { id: u64, result: RpcResult },
    Event { seq: u64, event: RemoteEvent },
    Ping { timestamp: u64 },
    Pong { timestamp: u64 },
}

/// Encrypted RPC result wrapper.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum RpcResult {
    Ok { data: RpcResponse },
    Err { error: RpcErrorPayload },
}

/// Explicit connection status state machine exposed to the mobile UI (R2, ADR-3).
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionState {
    Connected,
    /// Mobile network disconnected / reconnecting; desktop tasks may still be running.
    Reconnecting,
    /// Relay confirmed host offline or desktop remote service stopped/sleeping.
    HostOffline,
    /// Target session has ended or failed.
    SessionEnded,
}

/// Kind of session represented in the authoritative Attention center.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionKind {
    Acp,
    Pty,
    SecretPrompt,
}

/// Backend-authoritative Attention priority kind (ADR-4: `secret_desktop_only > approval > answer > failure`).
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttentionKind {
    SecretDesktopOnly,
    Approval,
    Answer,
    Failure,
}

impl AttentionKind {
    /// Lower numeric value sorts higher (pinned closer to top of mobile Workbench home).
    pub const fn priority(self) -> u8 {
        match self {
            Self::SecretDesktopOnly => 0,
            Self::Approval => 1,
            Self::Answer => 2,
            Self::Failure => 3,
        }
    }
}

/// Single authoritative item pinned in the mobile Attention center (R3, ADR-4).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct AttentionItem {
    pub item_id: String,
    pub kind: AttentionKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub session_kind: SessionKind,
    /// `"local"` for desktop-local sessions, or configured SSH remote target display label.
    pub host_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_id: Option<String>,
    pub summary: String,
    #[serde(default)]
    pub pending_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
    pub updated_at: u64,
    /// Secret aliases shown ONLY for read-only desktop-approval cards; never secret values or `approval_id`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub secret_aliases: Vec<String>,
}

/// Sort attention items in canonical priority order:
/// `secret_desktop_only` > `approval` > `answer` > `failure`, then most recently updated first.
pub fn sort_attention_items(items: &mut [AttentionItem]) {
    items.sort_by_key(|item| (item.kind.priority(), Reverse(item.updated_at), item.item_id.clone()));
}

/// Read-only Prompt Secrets pending notification broadcast to mobile clients (R10, ADR-5).
///
/// Structurally omits `approval_id`, `secret_id`, and any secret value so mobile clients
/// can display "Return to desktop to approve secret" without any capability to approve or read it.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct SecretApprovalReadonlyNotice {
    pub aliases: Vec<String>,
    pub source: String,
    pub expires_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

/// Which endpoint currently owns a PTY session's terminal column width (R6, ADR-4).
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum PtyWidthOwner {
    #[default]
    Desktop,
    Mobile {
        device_id: String,
    },
}

/// Synchronized PTY grid dimensions and width ownership broadcast via `cliora:session-grid` (R6).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct PtyGridState {
    pub session_id: String,
    pub cols: u16,
    pub rows: u16,
    pub owner: PtyWidthOwner,
}

/// Media or file attachment sent with a mobile ACP prompt or queued message (R4).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RemoteAcpAttachment {
    Image {
        mime_type: String,
        data_base64: String,
    },
    Audio {
        mime_type: String,
        data_base64: String,
    },
    File {
        path: String,
    },
    /// A file this device uploaded with `RpcRequest::AcpAttachmentUpload`. The host looks it up by
    /// device and `upload_id`; no storage path ever crosses the wire. Only sent to a host whose
    /// `HostStatusPayload::features` contains `FEATURE_ATTACHMENT_UPLOAD`.
    Uploaded {
        upload_id: String,
    },
}

/// `HostStatusPayload::features`: `AcpSessionSummary` carries `reply_marker` and `native_id`.
pub const FEATURE_REPLY_MARKER: &str = "reply_marker";
/// `HostStatusPayload::features`: `acp_attachment_upload`, `acp_attachment_discard` and
/// `RemoteAcpAttachment::Uploaded` are available.
pub const FEATURE_ATTACHMENT_UPLOAD: &str = "attachment_upload";
/// `HostStatusPayload::features`: `web_push_set_preferences` is available and applied to every push.
pub const FEATURE_PUSH_PREFERENCES: &str = "push_preferences";
/// Most muted sessions one device keeps. The host drops the oldest entries, the front of the list.
pub const MAX_MUTED_SESSIONS: usize = 200;

/// Largest decoded chunk of one `RpcRequest::AcpAttachmentUpload`.
pub const ATTACHMENT_CHUNK_BYTES: usize = 256 * 1024;
/// Largest uploaded file.
pub const MAX_ATTACHMENT_FILE_BYTES: u64 = 5 * 1024 * 1024;
/// Most uploaded bytes one device may hold on the host without having sent them.
pub const MAX_DEVICE_UNSENT_BYTES: u64 = 200 * 1024 * 1024;
/// Most pictures and files together in one message.
pub const MAX_MESSAGE_ATTACHMENTS: usize = 8;

/// Initial prompt sent once a forked ACP session has been resumed (R7, ADR-3).
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
pub struct RemoteAcpForkPrompt {
    pub text: String,
    #[serde(default)]
    pub attachments: Vec<RemoteAcpAttachment>,
}

/// One decision inside a batch tool permission response (R4).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct BatchPermissionDecision {
    pub request_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub option_id: Option<String>,
    #[serde(default)]
    pub cancelled: bool,
}

/// Per-item execution status inside a batch tool permission acknowledgement (R1).
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BatchPermissionItemStatus {
    Settled,
    AlreadySettled,
    Failed,
}

/// Per-item outcome returned in `ActionAckPayload::batch_results` for
/// `RpcRequest::AcpRespondBatchPermission` (R1).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct BatchPermissionItemResult {
    pub request_id: String,
    pub status: BatchPermissionItemStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Three-way out-of-directory access approval decision matching desktop `acp_respond_access` (R4).
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccessDecision {
    Once,
    Session,
    Deny,
}

impl AccessDecision {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Once => "once",
            Self::Session => "session",
            Self::Deny => "deny",
        }
    }
}

/// User action on a structured form or URL elicitation card (R4).
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ElicitationAction {
    Accept,
    Decline,
    Cancel,
}

/// Line-range coordinates for a single reviewed diff hunk matching desktop `AcpHunkRange` (R5).
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct HunkRange {
    pub old_start: usize,
    pub old_count: usize,
    pub new_start: usize,
    pub new_count: usize,
}

/// Target for checkpoint preview or confirmed rewind (R5).
///
/// Mirrors desktop `acp_preview_revert` / `acp_revert_checkpoint` (full turn or single file)
/// and `acp_revert_hunk` (conflict-checked hunk revert with `base_ref` and `expected_hash`).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RewindTarget {
    Turn {
        turn_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        path: Option<String>,
    },
    Hunk {
        scope: String,
        path: String,
        base_ref: String,
        expected_hash: String,
        hunk: HunkRange,
    },
}

/// Interaction mode when launching a new workbench session from mobile (R7).
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteLaunchInteraction {
    Acp,
    Terminal,
}

/// Closed launch permission mode matching desktop `LaunchMode` (`normal` | `yolo`) (R7, R10).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteLaunchMode {
    #[default]
    Normal,
    Yolo,
}

/// Worktree merge mode for R2 Git delivery RPCs (matches desktop `GitMergeMode`).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteGitMergeMode {
    #[default]
    Merge,
    Squash,
    Rebase,
}

/// Shared-service tiered ACP permission profile (R14; aligned with desktop `AcpPermissionProfile`).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemotePermissionProfile {
    #[default]
    Manual,
    WorkspaceSafe,
    AutoYolo,
}

impl RemotePermissionProfile {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::WorkspaceSafe => "workspace_safe",
            Self::AutoYolo => "auto_yolo",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "manual" => Some(Self::Manual),
            "workspace_safe" => Some(Self::WorkspaceSafe),
            "auto_yolo" => Some(Self::AutoYolo),
            _ => None,
        }
    }

    pub const fn rank(self) -> u8 {
        match self {
            Self::Manual => 0,
            Self::WorkspaceSafe => 1,
            Self::AutoYolo => 2,
        }
    }
}

/// Self-hosted VAPID Web Push status returned by `WebPushStatus`, `WebPushSubscribe`,
/// and `WebPushUnsubscribe` (R9).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct WebPushStatusPayload {
    pub enabled: bool,
    pub supported: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vapid_public_key: Option<String>,
    pub subscribed: bool,
    pub subscription_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub companion_entry_url: Option<String>,
    #[serde(default)]
    pub relay_push_available: bool,
}

/// What a device wants pushed while it is not connected. Kept by the host with each subscription.
/// A missing field means what hosts did before preferences existed, except that the session name
/// is no longer sent unless asked for.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct WebPushPreferences {
    /// Waiting for an approval, including one that can only be given on the desktop.
    pub approval: bool,
    pub answer: bool,
    pub completed: bool,
    pub failure: bool,
    /// Put the sanitized session name into the push. It then shows on the lock screen.
    pub show_session_name: bool,
    /// Sessions that push no completion or failure, by `AcpSessionSummary::native_id`, or by
    /// session id where there is none. Approvals and questions are pushed regardless.
    pub muted_sessions: Vec<String>,
}

impl Default for WebPushPreferences {
    fn default() -> Self {
        Self {
            approval: true,
            answer: true,
            completed: true,
            failure: true,
            show_session_name: false,
            muted_sessions: Vec::new(),
        }
    }
}

impl WebPushPreferences {
    /// Trim and deduplicate the muted sessions, keeping the latest `MAX_MUTED_SESSIONS`.
    pub fn normalized(mut self) -> Self {
        let mut kept: Vec<String> = Vec::new();
        for id in self.muted_sessions.iter().rev() {
            let id = id.trim();
            if kept.len() == MAX_MUTED_SESSIONS {
                break;
            }
            if !id.is_empty() && id.len() <= 256 && !kept.iter().any(|known| known == id) {
                kept.push(id.to_owned());
            }
        }
        kept.reverse();
        self.muted_sessions = kept;
        self
    }
}

/// Request payload to launch or resume a workbench session on desktop or a configured SSH target (R7).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RemoteLaunchRequest {
    pub tool_id: String,
    pub interaction: RemoteLaunchInteraction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub directory: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    /// `"given"` (default) or `"create"` to create a new isolated local Git worktree.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_mode: Option<String>,
    /// Optional `WorktreeBase` (`default` | `head` | `reference`) when `worktree_mode == "create"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_base: Option<serde_json::Value>,
    /// Optional explicit branch name when `worktree_mode == "create"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_branch: Option<String>,
    /// Configured SSH remote target ID, or `None` for local desktop.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<String>,
    /// Closed launch mode (`normal` default, or `yolo` which requires `AuthzTier::HighRiskPersistent`).
    #[serde(default)]
    pub mode: RemoteLaunchMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initial_prompt: Option<String>,
    /// Optional initial attachments submitted with the first ACP turn (refused for non-ACP / resume).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub initial_attachments: Vec<RemoteAcpAttachment>,
    /// Optional pre-launch ACP config settings (`mode` / `model` / `thought_level`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub acp_initial_settings: Vec<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume_native_id: Option<String>,
}

/// An explicit choice bound to one live turn. Absent for legacy clients
/// and for ordinary enqueue operations.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct TurnAction {
    pub turn_id: String,
    pub interrupt: bool,
}

/// All permitted mobile remote control RPC requests.
///
/// Structurally excludes Prompt Secrets approval/read and desktop heavy-config writes (R10/R11).
#[allow(clippy::large_enum_variant)]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "method", content = "params", rename_all = "snake_case")]
pub enum RpcRequest {
    // --- Host, subscription, and authoritative Attention (ReadOnly) ---
    HostStatus,
    Subscribe {
        #[serde(default)]
        acp_cursors: BTreeMap<String, u64>,
        #[serde(default)]
        pty_offsets: BTreeMap<String, u64>,
        /// Optional focused session ID; desktop streams full `AcpEvent`/`PtyOutput` only for this session.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        focused_session_id: Option<String>,
        /// When `true`, skip non-focused catch-up snapshot dumps and rely on lightweight summary + on-demand fetch.
        #[serde(default)]
        summary_only: bool,
    },
    /// Update the connection's currently focused session for server-side live event filtering (R6).
    SetFocusSession {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
    },
    WorkbenchSnapshot,
    /// Lightweight workbench summary omitting full ACP timelines to avoid multi-session frame bloat (R6, R9).
    WorkbenchSummary,
    AttentionList,

    // --- ACP read operations (ReadOnly) ---
    AcpListSessions,
    AcpGetSnapshot {
        session_id: String,
        /// Optional maximum number of trailing timeline items to return (windowed pagination).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tail_limit: Option<usize>,
        /// Optional exclusive upper sequence cursor for fetching older timeline windows.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        before_seq: Option<u64>,
    },
    AcpCatchUp {
        session_id: String,
        after_seq: u64,
    },
    AcpGetMedia {
        session_id: String,
        media_id: String,
    },
    AcpGetWorktreeDiff {
        session_id: String,
    },
    AcpGetWorktreeFileDiff {
        session_id: String,
        path: String,
        /// Optional review scope (`"worktree"` | `"turn"` | `"all"`) to return merged review hunks
        /// in the same response and avoid duplicate full-file transfers (R6, R9).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        review_scope: Option<String>,
    },
    AcpReviewFileDiff {
        session_id: String,
        scope: String,
        path: String,
    },
    AcpListCheckpoints {
        session_id: String,
    },
    AcpPreviewRewind {
        session_id: String,
        target: RewindTarget,
    },
    AcpListFiles {
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        query: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
    },
    /// Lazily load bounded read-only history for a reference-backed subagent session (R5).
    AcpSubagentHistory {
        session_id: String,
        child_session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        offset: Option<usize>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<usize>,
    },

    // --- ACP control operations (Control) ---
    AcpSendPrompt {
        session_id: String,
        text: String,
        #[serde(default)]
        attachments: Vec<RemoteAcpAttachment>,
    },
    AcpStopTurn {
        session_id: String,
    },
    AcpForceStop {
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
    },
    AcpSetMode {
        session_id: String,
        mode_id: String,
    },
    AcpSetConfig {
        session_id: String,
        config_id: String,
        value: serde_json::Value,
    },
    AcpCancelWorkItem {
        session_id: String,
        kind: String,
        target: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        subagent: Option<String>,
    },
    AcpKillTerminal {
        session_id: String,
        terminal_id: String,
    },
    AcpReconnect {
        session_id: String,
    },
    AcpResumeSession {
        session_id: String,
    },
    AcpClose {
        session_id: String,
    },
    AcpForkSession {
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source_native_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        initial_prompt: Option<RemoteAcpForkPrompt>,
    },
    AcpRespondPermission {
        session_id: String,
        request_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        option_id: Option<String>,
        #[serde(default)]
        cancelled: bool,
    },
    AcpRespondBatchPermission {
        session_id: String,
        decisions: Vec<BatchPermissionDecision>,
    },
    AcpRespondAccess {
        session_id: String,
        request_id: String,
        decision: AccessDecision,
    },
    AcpRespondElicitation {
        session_id: String,
        request_id: String,
        action: ElicitationAction,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        content: Option<serde_json::Value>,
    },
    AcpQueueAdd {
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        action: Option<TurnAction>,
        text: String,
        #[serde(default)]
        attachments: Vec<RemoteAcpAttachment>,
    },
    /// Upload one chunk of a file (Control). The answer states how many bytes the host holds, so
    /// an interrupted upload continues from there. The same bytes at the same place are accepted
    /// again; different bytes are a `conflict`. An `offset` past what the host holds writes nothing
    /// and only reports the position to continue from.
    AcpAttachmentUpload {
        /// Chosen by the phone: 8 to 64 characters of `[A-Za-z0-9_-]`.
        upload_id: String,
        /// The file's own name, for display only.
        name: String,
        #[serde(default)]
        mime_type: String,
        total_bytes: u64,
        offset: u64,
        data_base64: String,
    },
    /// Cancel an upload or remove an uploaded file that was not sent (Control, idempotent).
    AcpAttachmentDiscard {
        upload_id: String,
    },
    AcpQueueUpdate {
        session_id: String,
        item_id: String,
        text: String,
    },
    AcpQueueRemove {
        session_id: String,
        item_id: String,
    },
    AcpQueueSetPaused {
        session_id: String,
        paused: bool,
    },
    AcpQueueSendNow {
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        action: Option<TurnAction>,
        item_id: String,
    },
    /// Reorder a queued prompt earlier (`delta < 0`) or later (`delta > 0`) on the desktop host (R2, R6).
    AcpQueueReorder {
        session_id: String,
        item_id: String,
        delta: i32,
    },
    AcpRewindCheckpoint {
        session_id: String,
        target: RewindTarget,
        confirmed: bool,
    },
    AcpUndoRewind {
        session_id: String,
        undo_id: String,
        confirmed: bool,
    },

    // --- ACP high-risk persistent authorization (HighRiskPersistent — locked by default) ---
    /// Persist the "always allow" rule offered by pending permission `request_id` and settle it atomically.
    AcpAddPermissionRule {
        session_id: String,
        request_id: String,
    },
    AcpSetAutoApprove {
        session_id: String,
        enabled: bool,
    },

    // --- PTY terminal operations ---
    PtyListSessions,
    PtyReplay {
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after_offset: Option<u64>,
    },
    PtyWriteInput {
        session_id: String,
        data_base64: String,
    },
    PtySetWidthMode {
        session_id: String,
        take_control: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cols: Option<u16>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rows: Option<u16>,
    },
    PtyResize {
        session_id: String,
        cols: u16,
        rows: u16,
    },
    PtyClose {
        session_id: String,
    },

    // --- Quick launch, resume, and SSH session attach (R7) ---
    LaunchCatalog,
    /// Read-only directory browser on local desktop (`target_id: None`) or configured SSH target.
    ListDirectories {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        path: Option<String>,
    },
    /// Read-only preview of the Git worktree base commit and proposed branch for a local directory.
    WorktreeBasePreview {
        directory: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        base: Option<serde_json::Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        task_text: Option<String>,
    },
    LaunchSession {
        request: RemoteLaunchRequest,
    },
    AttachRemoteSession {
        target_id: String,
        remote_session_id: String,
    },

    // --- Read-only overview: quota, history, usage (R9 — ReadOnly) ---
    OverviewSnapshot,
    OverviewRefreshQuota {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_id: Option<String>,
    },
    OverviewHistoryList {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        query: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        offset: Option<u32>,
    },
    OverviewHistoryDetail {
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source: Option<String>,
    },
    OverviewUsageReport {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        days: Option<u32>,
    },

    // --- Read-only saved Prompt template insertion (R5, R9 — ReadOnly, never decrypts secrets) ---
    /// List/search saved desktop prompt templates (read-only; method name intentionally avoids
    /// `prompt_library` / `secret` substrings for older-host `unknown variant` compatibility).
    PromptsList {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        query: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<usize>,
    },
    /// Fetch one saved desktop prompt template's raw text (unresolved placeholders only).
    PromptsGet {
        id: String,
    },

    // --- Offline external notification channel status & diagnostic test (R6, R9, R11) ---
    /// Query desensitized status of configured desktop Webhook/ntfy/Bark channels (ReadOnly).
    NotifyChannelsStatus,
    /// Trigger one desensitized diagnostic test notification on a configured channel (Control).
    NotifyChannelTest {
        channel_id: String,
    },

    // --- R2 Git Delivery (status ReadOnly; write ops HighRiskPersistent, never force-push) ---
    /// Inspect Git branch, ahead/behind, staged/unstaged files, and recent commits (ReadOnly).
    GitDeliveryStatus {
        session_id: String,
    },
    /// Stage or unstage specific files or all changes (HighRiskPersistent).
    GitStage {
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        paths: Option<Vec<String>>,
        #[serde(default)]
        unstage: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_revision: Option<String>,
    },
    /// Commit staged (or all) changes in the session's local Git repository (HighRiskPersistent).
    GitCommit {
        session_id: String,
        title: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        body: Option<String>,
        #[serde(default)]
        stage_all: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_revision: Option<String>,
    },
    /// Safe push of current branch to remote — structurally forbids force-push (HighRiskPersistent).
    GitPush {
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        remote: Option<String>,
        #[serde(default)]
        set_upstream: bool,
    },
    /// Merge/squash/rebase an isolated Worktree branch back to base with safe conflict abort (HighRiskPersistent).
    GitMergeWorktree {
        session_id: String,
        #[serde(default)]
        mode: RemoteGitMergeMode,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target_branch: Option<String>,
        #[serde(default)]
        keep_conflicts: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        squash_message: Option<String>,
    },
    /// Create a Pull/Merge Request via local `gh`/`glab` CLI or return remote web PR fallback URL (HighRiskPersistent).
    GitCreatePr {
        session_id: String,
        title: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        body: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        base_branch: Option<String>,
        #[serde(default)]
        draft: bool,
    },

    // --- R3 Shared Read-Only Workspace File Tree & Bounded Code Viewer (ReadOnly) ---
    /// List a directory level within the session's workspace root (ReadOnly).
    WorkspaceListTree {
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        relative_path: Option<String>,
        #[serde(default)]
        show_hidden: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        query: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<usize>,
    },
    /// Read bounded source text for one file within the session's workspace root (ReadOnly).
    WorkspaceReadFile {
        session_id: String,
        relative_path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        start_line: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_lines: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_bytes: Option<u64>,
    },

    // --- R6 ACP Session Maintenance (compact / rename / archive / native history) ---
    /// Compact ACP conversation context (`session/compact` with `/compact` fallback) (Control).
    AcpCompact {
        session_id: String,
    },
    /// Set (or clear when empty) a custom display title for an ACP session (Control).
    AcpRenameSession {
        session_id: String,
        title: String,
    },
    /// Archive or unarchive an ACP session without stopping a running agent (Control).
    AcpSetArchived {
        session_id: String,
        archived: bool,
    },
    /// Query native agent session history (`session/list`) (ReadOnly).
    AcpHistoryList {
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cursor: Option<String>,
    },
    /// Delete a non-active native agent history entry (`session/delete`) (Control).
    AcpHistoryDelete {
        session_id: String,
        native_id: String,
    },

    // --- R9 Self-Hosted VAPID Web Push Subscriptions ---
    /// Inspect desktop host VAPID public key and current device's subscription state (ReadOnly).
    WebPushStatus,
    /// Register a browser PushManager subscription for this paired device (Control).
    WebPushSubscribe {
        endpoint: String,
        p256dh: String,
        auth: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        label: Option<String>,
    },
    /// Remove one or all Web Push subscriptions registered by this paired device (Control).
    WebPushUnsubscribe {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        endpoint: Option<String>,
    },
    /// Replace what this paired device wants pushed (Control). Applies to all its subscriptions
    /// and is refused while it has none. Answered with the preferences now in effect. Only sent to
    /// a host whose `HostStatusPayload::features` contains `FEATURE_PUSH_PREFERENCES`.
    WebPushSetPreferences {
        preferences: WebPushPreferences,
    },

    // --- R14 Tiered ACP Permission Profile (Manual = Control emergency brake; upgrades = HighRiskPersistent) ---
    AcpSetPermissionProfile {
        session_id: String,
        profile: RemotePermissionProfile,
    },
}

impl RpcRequest {
    /// Canonical snake_case method name for logging and sanitized audit records.
    pub const fn method_name(&self) -> &'static str {
        match self {
            Self::HostStatus => "host_status",
            Self::Subscribe { .. } => "subscribe",
            Self::SetFocusSession { .. } => "set_focus_session",
            Self::WorkbenchSnapshot => "workbench_snapshot",
            Self::WorkbenchSummary => "workbench_summary",
            Self::AttentionList => "attention_list",
            Self::AcpListSessions => "acp_list_sessions",
            Self::AcpGetSnapshot { .. } => "acp_get_snapshot",
            Self::AcpCatchUp { .. } => "acp_catch_up",
            Self::AcpGetMedia { .. } => "acp_get_media",
            Self::AcpGetWorktreeDiff { .. } => "acp_get_worktree_diff",
            Self::AcpGetWorktreeFileDiff { .. } => "acp_get_worktree_file_diff",
            Self::AcpReviewFileDiff { .. } => "acp_review_file_diff",
            Self::AcpListCheckpoints { .. } => "acp_list_checkpoints",
            Self::AcpPreviewRewind { .. } => "acp_preview_rewind",
            Self::AcpListFiles { .. } => "acp_list_files",
            Self::AcpSubagentHistory { .. } => "acp_subagent_history",
            Self::AcpSendPrompt { .. } => "acp_send_prompt",
            Self::AcpStopTurn { .. } => "acp_stop_turn",
            Self::AcpForceStop { .. } => "acp_force_stop",
            Self::AcpSetMode { .. } => "acp_set_mode",
            Self::AcpSetConfig { .. } => "acp_set_config",
            Self::AcpCancelWorkItem { .. } => "acp_cancel_work_item",
            Self::AcpKillTerminal { .. } => "acp_kill_terminal",
            Self::AcpReconnect { .. } => "acp_reconnect",
            Self::AcpResumeSession { .. } => "acp_resume_session",
            Self::AcpClose { .. } => "acp_close",
            Self::AcpForkSession { .. } => "acp_fork_session",
            Self::AcpRespondPermission { .. } => "acp_respond_permission",
            Self::AcpRespondBatchPermission { .. } => "acp_respond_batch_permission",
            Self::AcpRespondAccess { .. } => "acp_respond_access",
            Self::AcpRespondElicitation { .. } => "acp_respond_elicitation",
            Self::AcpQueueAdd { .. } => "acp_queue_add",
            Self::AcpAttachmentUpload { .. } => "acp_attachment_upload",
            Self::AcpAttachmentDiscard { .. } => "acp_attachment_discard",
            Self::AcpQueueUpdate { .. } => "acp_queue_update",
            Self::AcpQueueRemove { .. } => "acp_queue_remove",
            Self::AcpQueueSetPaused { .. } => "acp_queue_set_paused",
            Self::AcpQueueSendNow { .. } => "acp_queue_send_now",
            Self::AcpQueueReorder { .. } => "acp_queue_reorder",
            Self::AcpRewindCheckpoint { .. } => "acp_rewind_checkpoint",
            Self::AcpUndoRewind { .. } => "acp_undo_rewind",
            Self::AcpAddPermissionRule { .. } => "acp_add_permission_rule",
            Self::AcpSetAutoApprove { .. } => "acp_set_auto_approve",
            Self::PtyListSessions => "pty_list_sessions",
            Self::PtyReplay { .. } => "pty_replay",
            Self::PtyWriteInput { .. } => "pty_write_input",
            Self::PtySetWidthMode { .. } => "pty_set_width_mode",
            Self::PtyResize { .. } => "pty_resize",
            Self::PtyClose { .. } => "pty_close",
            Self::LaunchCatalog => "launch_catalog",
            Self::ListDirectories { .. } => "list_directories",
            Self::WorktreeBasePreview { .. } => "worktree_base_preview",
            Self::LaunchSession { .. } => "launch_session",
            Self::AttachRemoteSession { .. } => "attach_remote_session",
            Self::OverviewSnapshot => "overview_snapshot",
            Self::OverviewRefreshQuota { .. } => "overview_refresh_quota",
            Self::OverviewHistoryList { .. } => "overview_history_list",
            Self::OverviewHistoryDetail { .. } => "overview_history_detail",
            Self::OverviewUsageReport { .. } => "overview_usage_report",
            Self::PromptsList { .. } => "prompts_list",
            Self::PromptsGet { .. } => "prompts_get",
            Self::NotifyChannelsStatus => "notify_channels_status",
            Self::NotifyChannelTest { .. } => "notify_channel_test",
            Self::GitDeliveryStatus { .. } => "git_delivery_status",
            Self::GitStage { .. } => "git_stage",
            Self::GitCommit { .. } => "git_commit",
            Self::GitPush { .. } => "git_push",
            Self::GitMergeWorktree { .. } => "git_merge_worktree",
            Self::GitCreatePr { .. } => "git_create_pr",
            Self::WorkspaceListTree { .. } => "workspace_list_tree",
            Self::WorkspaceReadFile { .. } => "workspace_read_file",
            Self::AcpCompact { .. } => "acp_compact",
            Self::AcpRenameSession { .. } => "acp_rename_session",
            Self::AcpSetArchived { .. } => "acp_set_archived",
            Self::AcpHistoryList { .. } => "acp_history_list",
            Self::AcpHistoryDelete { .. } => "acp_history_delete",
            Self::WebPushStatus => "web_push_status",
            Self::WebPushSubscribe { .. } => "web_push_subscribe",
            Self::WebPushUnsubscribe { .. } => "web_push_unsubscribe",
            Self::WebPushSetPreferences { .. } => "web_push_set_preferences",
            Self::AcpSetPermissionProfile { .. } => "acp_set_permission_profile",
        }
    }

    /// Required authorization tier enforced by the desktop host before executing this RPC.
    pub fn authz_tier(&self) -> AuthzTier {
        match self {
            Self::HostStatus
            | Self::Subscribe { .. }
            | Self::SetFocusSession { .. }
            | Self::WorkbenchSnapshot
            | Self::WorkbenchSummary
            | Self::AttentionList
            | Self::AcpListSessions
            | Self::AcpGetSnapshot { .. }
            | Self::AcpCatchUp { .. }
            | Self::AcpGetMedia { .. }
            | Self::AcpGetWorktreeDiff { .. }
            | Self::AcpGetWorktreeFileDiff { .. }
            | Self::AcpReviewFileDiff { .. }
            | Self::AcpListCheckpoints { .. }
            | Self::AcpPreviewRewind { .. }
            | Self::AcpListFiles { .. }
            | Self::AcpSubagentHistory { .. }
            | Self::PtyListSessions
            | Self::PtyReplay { .. }
            | Self::LaunchCatalog
            | Self::ListDirectories { .. }
            | Self::WorktreeBasePreview { .. }
            | Self::OverviewSnapshot
            | Self::OverviewRefreshQuota { .. }
            | Self::OverviewHistoryList { .. }
            | Self::OverviewHistoryDetail { .. }
            | Self::OverviewUsageReport { .. }
            | Self::PromptsList { .. }
            | Self::PromptsGet { .. }
            | Self::NotifyChannelsStatus
            | Self::GitDeliveryStatus { .. }
            | Self::WorkspaceListTree { .. }
            | Self::WorkspaceReadFile { .. }
            | Self::AcpHistoryList { .. }
            | Self::WebPushStatus => AuthzTier::ReadOnly,

            Self::AcpSendPrompt { .. }
            | Self::AcpStopTurn { .. }
            | Self::AcpForceStop { .. }
            | Self::AcpSetMode { .. }
            | Self::AcpSetConfig { .. }
            | Self::AcpCancelWorkItem { .. }
            | Self::AcpKillTerminal { .. }
            | Self::AcpReconnect { .. }
            | Self::AcpResumeSession { .. }
            | Self::AcpClose { .. }
            | Self::AcpForkSession { .. }
            | Self::AcpRespondPermission { .. }
            | Self::AcpRespondBatchPermission { .. }
            | Self::AcpRespondAccess { .. }
            | Self::AcpRespondElicitation { .. }
            | Self::AcpQueueAdd { .. }
            | Self::AcpAttachmentUpload { .. }
            | Self::AcpAttachmentDiscard { .. }
            | Self::AcpQueueUpdate { .. }
            | Self::AcpQueueRemove { .. }
            | Self::AcpQueueSetPaused { .. }
            | Self::AcpQueueSendNow { .. }
            | Self::AcpQueueReorder { .. }
            | Self::AcpRewindCheckpoint { .. }
            | Self::AcpUndoRewind { .. }
            | Self::PtyWriteInput { .. }
            | Self::PtySetWidthMode { .. }
            | Self::PtyResize { .. }
            | Self::PtyClose { .. }
            | Self::AttachRemoteSession { .. }
            | Self::NotifyChannelTest { .. }
            | Self::AcpCompact { .. }
            | Self::AcpRenameSession { .. }
            | Self::AcpSetArchived { .. }
            | Self::AcpHistoryDelete { .. }
            | Self::WebPushSubscribe { .. }
            | Self::WebPushUnsubscribe { .. }
            | Self::WebPushSetPreferences { .. } => AuthzTier::Control,

            Self::LaunchSession { request } => match request.mode {
                RemoteLaunchMode::Yolo => AuthzTier::HighRiskPersistent,
                RemoteLaunchMode::Normal => AuthzTier::Control,
            },

            Self::AcpSetPermissionProfile { profile, .. } => match profile {
                // R14 emergency brake: downgrading to Manual is always allowed under Control.
                RemotePermissionProfile::Manual => AuthzTier::Control,
                RemotePermissionProfile::WorkspaceSafe | RemotePermissionProfile::AutoYolo => {
                    AuthzTier::HighRiskPersistent
                }
            },

            Self::AcpAddPermissionRule { .. }
            | Self::AcpSetAutoApprove { .. }
            | Self::GitStage { .. }
            | Self::GitCommit { .. }
            | Self::GitPush { .. }
            | Self::GitMergeWorktree { .. }
            | Self::GitCreatePr { .. } => AuthzTier::HighRiskPersistent,
        }
    }
}

/// Defense-in-depth classification for raw JSON method names sent by a tampered client
/// that fail deserialization into `RpcRequest` (ADR-6, R10, R11).
///
/// Allows the desktop host to classify forbidden Prompt Secrets or heavy-config write probes
/// into the exact audit reason (`ForbiddenSecretRedline` / `ForbiddenUnsupportedWrite`).
pub fn classify_forbidden_raw_method(method: &str) -> Option<AuthzTier> {
    let lower = method.trim().to_ascii_lowercase();
    if lower.contains("secret") || lower.contains("credential") || lower.contains("keychain") {
        return Some(AuthzTier::ForbiddenSecretRedline);
    }

    const HEAVY_CONFIG_KEYWORDS: &[&str] = &[
        "config_write",
        "write_config",
        "save_config",
        "plugin_install",
        "install_plugin",
        "agent_install",
        "skill_install",
        "mcp_install",
        "mcp_write",
        "prompt_library",
        "rule_write",
        "save_rule",
        "webdav",
        "sync_config",
        "memory_write",
        "save_memory",
        "ssh_target_write",
        "save_remote_target",
        "delete_remote_target",
        "save_notify_channel",
        "upsert_notify_channel",
        "delete_notify_channel",
        "custom_agent_save",
        "custom_agent_delete",
        "save_custom_agent",
        "delete_custom_agent",
        "acp_registry_install",
        "install_acp_registry",
        "git_push_force",
        "force_push",
        "port_proxy",
        "localhost_proxy",
    ];
    if HEAVY_CONFIG_KEYWORDS
        .iter()
        .any(|needle| lower.contains(needle))
    {
        return Some(AuthzTier::ForbiddenHeavyConfig);
    }

    None
}

/// Host status metadata returned by `RpcRequest::HostStatus`.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct HostStatusPayload {
    pub host_id: String,
    pub host_name: String,
    pub protocol: String,
    pub app_version: String,
    pub permission: DevicePermission,
    pub allow_persistent_rules: bool,
    pub keep_awake_enabled: bool,
    pub transport: TransportKind,
    pub server_time: u64,
    /// Optional capabilities of this host (`FEATURE_*`). Absent on hosts that predate it; unknown
    /// names are ignored.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub features: Vec<String>,
}

/// What the agent last produced in a conversation, from which the phone tells whether there is
/// something new to read. The user's own messages, renaming and archiving leave it unchanged; a
/// new reply and the end of a turn change it.
///
/// A different marker does not by itself mean a new reply: after a conversation is restored
/// `outcome` can be empty, and `turn_id` or `message_id` can differ for the same content. Do not
/// decide by equality alone.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
pub struct AcpReplyMarker {
    /// The last reply of the conversation itself, not of a subagent. Absent before the first one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    /// Length of that reply as the host holds it, in bytes. Grows while the reply streams.
    #[serde(default)]
    pub length: u64,
    /// How the last turn ended (`end_turn`, `failed`, `cancelled`, ...). Empty while no turn has
    /// ended since the conversation was opened or restored. A turn the user stopped is `cancelled`
    /// even when the agent reports a normal end.
    #[serde(default)]
    pub outcome: String,
    /// The turn that ended last, so a turn that ends without a reply still changes the marker.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
}

/// Result returned after registering live event subscriptions & catch-up cursors.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SubscribeResult {
    pub acp_catchups: Vec<AcpCatchUpPayload>,
    pub pty_replays: Vec<PtyReplayPayload>,
    pub attention: Vec<AttentionItem>,
    pub secret_notices: Vec<SecretApprovalReadonlyNotice>,
}

/// Lightweight ACP session metadata for `WorkbenchSummary` without full timeline/terminal payloads (R6, R9).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AcpSessionSummary {
    pub id: String,
    pub tool_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    pub directory: String,
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_title: Option<String>,
    #[serde(default)]
    pub archived: bool,
    #[serde(default)]
    pub pending_count: usize,
    #[serde(default)]
    pub timeline_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_message_preview: Option<String>,
    pub seq: u64,
    #[serde(default)]
    pub updated_at: u64,
    #[serde(default)]
    pub has_ssh_owner: bool,
    #[serde(default)]
    pub end_reason: String,
    #[serde(default)]
    pub permission_profile: RemotePermissionProfile,
    #[serde(default)]
    pub permission_profile_locked: bool,
    /// The agent's own session id. It stays the same when a restore gives the conversation a new
    /// `id`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_marker: Option<AcpReplyMarker>,
}

/// How much of an uploaded file the host holds, returned by `RpcRequest::AcpAttachmentUpload`.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct AttachmentUploadPayload {
    pub upload_id: String,
    pub received_bytes: u64,
    pub total_bytes: u64,
    /// The whole file arrived and can be sent as `RemoteAcpAttachment::Uploaded`.
    pub complete: bool,
}

/// Lightweight authoritative workbench home summary omitting full ACP timelines (R6, R9).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct WorkbenchSummaryPayload {
    pub host_id: String,
    pub host_name: String,
    pub generated_at: u64,
    pub attention: Vec<AttentionItem>,
    pub secret_notices: Vec<SecretApprovalReadonlyNotice>,
    pub acp_sessions: Vec<AcpSessionSummary>,
    pub pty_sessions: Vec<serde_json::Value>,
    pub pty_grids: Vec<PtyGridState>,
    #[serde(default)]
    pub unattached_remote_sessions: Vec<serde_json::Value>,
}

/// Authoritative workbench home snapshot (R3, R4, R6, R7).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct WorkbenchSnapshotPayload {
    pub host_id: String,
    pub host_name: String,
    pub generated_at: u64,
    pub attention: Vec<AttentionItem>,
    pub secret_notices: Vec<SecretApprovalReadonlyNotice>,
    pub acp_sessions: Vec<serde_json::Value>,
    pub pty_sessions: Vec<serde_json::Value>,
    pub pty_grids: Vec<PtyGridState>,
    /// Unattached remote SSH sessions discovered via `remote::session_kernel::list`.
    #[serde(default)]
    pub unattached_remote_sessions: Vec<serde_json::Value>,
}

/// ACP reconnect catch-up response (R2, R9, ADR-3: 2048-event ring buffer or full snapshot fallback).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum AcpCatchUpPayload {
    Delta {
        session_id: String,
        events: Vec<serde_json::Value>,
        latest_seq: u64,
    },
    FullSnapshot {
        session_id: String,
        snapshot: serde_json::Value,
        latest_seq: u64,
        truncated: bool,
    },
}

/// Generic acknowledgement payload for mutating RPCs and idempotent approvals (R1, R3, ADR-4).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ActionAckPayload {
    pub settled: bool,
    #[serde(default)]
    pub already_settled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// Optional per-item results returned by `RpcRequest::AcpRespondBatchPermission` (R1).
    /// Omitted on wire for ordinary ACKs so older clients deserialize without changes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch_results: Option<Vec<BatchPermissionItemResult>>,
}

/// PTY replay payload with truncation flag and active width ownership (R2, R6, ADR-3).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct PtyReplayPayload {
    pub session_id: String,
    pub data_base64: String,
    pub start_offset: u64,
    pub end_offset: u64,
    pub cols: u16,
    pub rows: u16,
    pub truncated: bool,
    pub owner: PtyWidthOwner,
}

/// Read-only catalog of configured desktop projects, worktrees, tools, presets, and SSH targets (R7).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct LaunchCatalogPayload {
    pub generated_at: u64,
    pub projects: Vec<serde_json::Value>,
    pub workspaces: Vec<serde_json::Value>,
    pub presets: Vec<serde_json::Value>,
    pub adapters: Vec<serde_json::Value>,
    pub remote_targets: Vec<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub home_directory: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub acp_config_catalog: Vec<serde_json::Value>,
}

/// Read-only overview snapshot preserving desktop adapter capability metadata and errors (R9, ADR-7).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct OverviewSnapshotPayload {
    pub host_id: String,
    pub host_name: String,
    pub synced_at: u64,
    pub adapter_catalog: serde_json::Value,
    pub quota_items: Vec<serde_json::Value>,
    pub usage_report: serde_json::Value,
    pub recent_history: Vec<serde_json::Value>,
    #[serde(default)]
    pub failures: Vec<serde_json::Value>,
}

/// Cached read-only overview snapshot stored locally on the mobile companion for offline viewing (R9).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct OfflineOverviewCache {
    pub host_id: String,
    pub host_name: String,
    pub cached_at: u64,
    pub snapshot: OverviewSnapshotPayload,
}

/// Structured outcome of a confirmed turn/file checkpoint revert matching desktop `AcpRevertResult` (R5).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct AcpRevertOutcomePayload {
    pub turn_id: String,
    pub restored: Vec<String>,
    pub deleted: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub undo_id: Option<String>,
}

/// Structured outcome of a conflict-checked hunk revert matching desktop `AcpHunkRevertResult` (R5).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct AcpHunkRevertOutcomePayload {
    /// `reverted`, `conflict`, `turn_busy`, or `unavailable`.
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub undo_id: Option<String>,
}

/// Structured outcome of undoing the latest revert matching desktop `AcpUndoResult` (R5).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct AcpUndoOutcomePayload {
    /// `restored`, `changed_since_revert`, `expired`, `turn_busy`, or `unavailable`.
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub paths: Vec<String>,
}

/// Sanitized read-only prompt summary returned by `RpcRequest::PromptsList` (R5, R9).
///
/// Carries only template preview and metadata; never touches `CredentialStore` or resolves secrets.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct RemotePromptSummary {
    pub id: String,
    pub title: String,
    pub preview: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    #[serde(default)]
    pub favorite: bool,
    pub updated_at: u64,
    #[serde(default)]
    pub has_secret_refs: bool,
}

/// Sanitized read-only prompt document returned by `RpcRequest::PromptsGet` (R5, R9).
///
/// `body` contains only raw template text (including any unresolved `{{cliora-secret:<uuid>}}`
/// placeholders); desktop never decrypts or returns secret values.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct RemotePromptDocument {
    pub id: String,
    pub title: String,
    pub body: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    pub updated_at: u64,
    #[serde(default)]
    pub has_secret_refs: bool,
}

/// Desensitized status of one configured desktop offline notification channel (R6, R9, R11).
///
/// Structurally omits raw `endpoint_url` and credentials; `redacted_target` carries only the
/// redacted `scheme://host[:port]/<redacted>` summary.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct RemoteNotifyChannelStatus {
    pub id: String,
    pub name: String,
    pub kind: NotifyChannelKind,
    pub enabled: bool,
    pub redacted_target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_sent_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

/// Typed RPC responses matching `RpcRequest`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "payload", rename_all = "snake_case")]
pub enum RpcResponse {
    HostStatus(HostStatusPayload),
    Subscribed(SubscribeResult),
    WorkbenchSnapshot(WorkbenchSnapshotPayload),
    WorkbenchSummary(WorkbenchSummaryPayload),
    AttentionList {
        items: Vec<AttentionItem>,
        secret_notices: Vec<SecretApprovalReadonlyNotice>,
    },
    AcpSessions {
        sessions: Vec<serde_json::Value>,
    },
    AcpSnapshot {
        session: serde_json::Value,
        #[serde(default)]
        has_more_history: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        oldest_seq: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        total_items: Option<usize>,
    },
    AcpCatchUp(AcpCatchUpPayload),
    AcpMedia {
        mime_type: String,
        data_base64: String,
    },
    AcpWorktreeDiff {
        diff: serde_json::Value,
    },
    AcpWorktreeFileDiff {
        diff: serde_json::Value,
        /// Optional merged review diff payload (hunks/metadata) when `review_scope` was requested (R6, R9).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        review_diff: Option<serde_json::Value>,
    },
    AcpReviewFileDiff {
        diff: serde_json::Value,
    },
    AcpCheckpoints {
        checkpoints: serde_json::Value,
    },
    AcpFiles {
        files: serde_json::Value,
    },
    AcpSubagentHistory(serde_json::Value),
    AcpRewindPreview {
        preview: serde_json::Value,
    },
    AcpRevertResult(AcpRevertOutcomePayload),
    AcpHunkRevertResult(AcpHunkRevertOutcomePayload),
    AcpUndoResult(AcpUndoOutcomePayload),
    AcpPermissionRule {
        rule: serde_json::Value,
    },
    ActionAck(ActionAckPayload),
    AcpAttachmentUpload(AttachmentUploadPayload),
    PtySessions {
        sessions: Vec<serde_json::Value>,
    },
    PtyReplay(PtyReplayPayload),
    PtyGrid(PtyGridState),
    LaunchCatalog(LaunchCatalogPayload),
    Directories {
        parent: String,
        items: Vec<String>,
        truncated: bool,
        #[serde(default)]
        is_git_repo: bool,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        drives: Vec<String>,
    },
    WorktreeBasePreview {
        preview: serde_json::Value,
    },
    LaunchResult {
        result: serde_json::Value,
    },
    OverviewSnapshot(OverviewSnapshotPayload),
    OverviewQuota {
        items: Vec<serde_json::Value>,
        synced_at: u64,
    },
    OverviewHistoryList {
        items: Vec<serde_json::Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        total: Option<u64>,
        #[serde(default)]
        failures: Vec<serde_json::Value>,
    },
    OverviewHistoryDetail {
        detail: serde_json::Value,
    },
    OverviewUsageReport {
        report: serde_json::Value,
        synced_at: u64,
    },
    PromptsList {
        items: Vec<RemotePromptSummary>,
        total: usize,
    },
    PromptsGet(RemotePromptDocument),
    NotifyChannelsStatus {
        always_external: bool,
        channels: Vec<RemoteNotifyChannelStatus>,
    },
    NotifyChannelTest {
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        status_code: Option<u16>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    GitDeliveryStatus {
        status: serde_json::Value,
    },
    GitCommitResult {
        result: serde_json::Value,
    },
    GitPushResult {
        result: serde_json::Value,
    },
    GitMergeWorktreeResult {
        result: serde_json::Value,
    },
    GitCreatePrResult {
        result: serde_json::Value,
    },
    WorkspaceTree {
        tree: serde_json::Value,
    },
    WorkspaceFile {
        file: serde_json::Value,
    },
    AcpHistoryList {
        page: serde_json::Value,
    },
    WebPushStatus(WebPushStatusPayload),
    WebPushPreferences(WebPushPreferences),
    AcpPermissionProfile {
        session_id: String,
        profile: RemotePermissionProfile,
        locked: bool,
    },
}

/// Live server-push events streamed over the E2EE channel (R3–R6, R8, R10).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "event", content = "data", rename_all = "snake_case")]
pub enum RemoteEvent {
    AttentionUpdated {
        items: Vec<AttentionItem>,
        secret_notices: Vec<SecretApprovalReadonlyNotice>,
    },
    AcpEvent {
        session_id: String,
        seq: u64,
        payload: serde_json::Value,
    },
    AcpWorktreeChanged {
        session_id: String,
        reason: String,
    },
    PtyCreated {
        session: serde_json::Value,
    },
    PtyOutput {
        session_id: String,
        offset: u64,
        data_base64: String,
    },
    PtyState {
        session_id: String,
        session: serde_json::Value,
    },
    PtyExit {
        session_id: String,
        exit_code: Option<i32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        state_revision: Option<u64>,
    },
    PtyGridChanged(PtyGridState),
    SecretPendingReadonly(SecretApprovalReadonlyNotice),
    SecretPendingCleared {
        remaining: u32,
    },
    DevicePolicyChanged {
        permission: DevicePermission,
        allow_persistent_rules: bool,
    },
    HostShuttingDown {
        reason: String,
    },
    SessionMetaUpdated {
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        custom_title: Option<String>,
        archived: bool,
    },
    AcpPermissionProfileChanged {
        session_id: String,
        profile: RemotePermissionProfile,
        locked: bool,
    },
    /// Explicit catch-up signal emitted when the desktop broadcast event bus lags and drops events (R6).
    StreamLagged {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
        dropped: u64,
    },
}
