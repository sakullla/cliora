//! Shared ACP (Agent Client Protocol) conversation host.
//!
//! A local ACP agent is an ordinary child process that speaks JSON-RPC over
//! its standard input and output. This module owns everything that is the same
//! for every CLI: frame boundaries, request correlation, turn lifecycle, the
//! ordered timeline (messages, tool calls, notices, turn ends, subagents),
//! session settings, permission requests, cancellation, exit cleanup and the
//! retained snapshot a re-mounted view reads. Adapters only declare the
//! program, its arguments and the environment policy; nothing here knows a
//! product id.
//!
//! Boundaries this module keeps:
//!
//! - Standard output carries the protocol; standard error only produces a
//!   bounded, redacted diagnostic. Neither is forwarded to a terminal.
//! - Client capabilities are published only when the client can honour them
//!   (see `capabilities::client_capabilities`). A request for a capability the
//!   host did not advertise is answered with "method not found".
//! - File and terminal requests are served inside the session directory; a
//!   path or working directory outside it needs the user's approval, a session
//!   grant or YOLO (`access`). Cliora's own data is refused under any grant
//!   (`crate::safe_fs`). A terminal call with arguments, or a single program
//!   name, runs without a shell; a whole command line with empty arguments
//!   runs through the system shell (`cmd /D /V:OFF /S /C` on Windows,
//!   `/bin/sh -c` on Unix) — the ADR-9 revision, user decision 2026-11-27.
//!   Either way the
//!   command runs as a process tree the host ends on kill, release and session
//!   close (`terminal`).
//! - A permission request is bound to the live connection, the session (or a
//!   registered child session) and the turn that asked for it, and is answered
//!   at most once.
//! - A user-raised card with no turn (an outside image the user dropped)
//!   never holds `waiting_permission`, is withdrawn by Stop or session end,
//!   and accepts only allow once or deny.
//! - A prompt turn has no fixed deadline: it ends with the agent's own answer,
//!   the agent's exit or the user's stop. Every other request keeps the
//!   configured timeout. Only the agent's exit (or a closed connection) ends a
//!   turn as `disconnected`; a JSON-RPC error the agent answers the prompt with
//!   ends it as `failed`, with the agent's (redacted) reason as a notice, and
//!   the session stays usable.
//! - An agent that answers session/new with auth_required leaves the session
//!   waiting for a login (`auth_required`) instead of failing it; a login
//!   through `authenticate` then creates (or resumes) the session. A prompt
//!   answered with auth_required waits for a login the same way; that login
//!   keeps the protocol session it interrupted. Cliora never reads or stores
//!   the credentials.
//! - An elicitation form (`elicitation`) is bound like an authorization card:
//!   answered at most once, withdrawn with a cancel on stop, turn end or
//!   session end.
//! - A prompt's attachments (`prompt`) follow the agent's prompt capabilities;
//!   a file outside the directory needs the same approval as an agent's read.
//!   The project file list (`files`) and the native session history
//!   (`history`) never leave the session directory or the declared
//!   capabilities.
//! - A prompt body may hold a cliora-secret reference. The host never resolves
//!   it: the agent reaches the secret broker through the local session token,
//!   exactly like the terminal launch. No protocol body is logged here, and
//!   only the agent's own redacted standard error is retained.

pub mod access;
pub mod acp_registry;
pub mod capabilities;
pub mod checkpoint;
pub mod client_fs;
pub mod config_catalog;
pub mod custom_agents;
mod delivery;
pub mod drafts;
pub mod elicitation;
pub mod endpoints;
pub mod files;
pub mod history;
pub mod media;
pub mod permission_profile;
pub mod permission_rules;
pub mod prompt;
pub mod protocol;
pub mod queue;
pub mod services;
pub mod target;
pub mod terminal;
pub mod timeline;
pub mod transport;
pub mod worktree_diff;

use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Condvar, LazyLock, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use crate::adapters::{AcpCommand, LaunchMode};
use crate::launch::LaunchPlan;

pub use permission_profile::{AcpPermissionProfile, AcpProfileBasis};
pub use capabilities::{
    AcpAgentDescriptor, AcpAuthMethod, AcpAvailableCommand, AcpConfigChoice, AcpConfigOption, AcpCost,
    AcpImplementation, AcpMode, AcpModel, AcpModelUsage, AcpModels, AcpModes, AcpPlanEntry, AcpPromptCapabilities,
    AcpPromptSuggestion, AcpSessionCapabilities, AcpSessionConfig, AcpSessionInfo, AcpSystemPromptSupport, AcpUsage,
    AcpUsageMeta, LEGACY_MODEL_CONFIG_ID,
};
pub use checkpoint::{
    AcpCheckpointList, AcpCheckpointSummary, AcpHunkRange, AcpHunkRevertResult, AcpReviewFileDiff, AcpRevertFilePlan,
    AcpRevertPreview, AcpRevertResult, AcpUndoResult, TURN_BUSY_MESSAGE,
};
pub use worktree_diff::{AcpWorktreeChange, AcpWorktreeChanges, AcpWorktreeFileDiff};
pub use access::{AccessAnswer, AccessKind};
pub use drafts::AcpDraftAttachment;
pub use files::AcpFileList;
pub use history::{AcpNativeSession, AcpNativeSessionPage, AcpSubagentHistory};
pub use media::{AcpMediaBlob, AcpMediaRecord};
pub use protocol::{
    sanitize_initial_settings, AcpConnectionDescriptor, AcpDowngradeReason, AcpInitialSetting, InitialSettingSelector, McpServerSpec,
    McpTransportKind, ProtocolPreference, SessionEnvironment, SystemPromptMode, SystemPromptSpec, WireVersion,
};
pub use prompt::{AcpAttachment, AcpImageFile};
pub use services::AcpClientServices;
pub use transport::{AcpEndpointSettings, EndpointAuthMode, EndpointKind, EndpointSummary, TransportError, TransportStatus};
pub use terminal::{AcpTerminal, AcpTerminalExit};
pub use timeline::{
    AcpAccess, AcpAttachmentLabel, AcpCompaction, AcpElicitation, AcpFileDiff, AcpMessage, AcpNotice,
    AcpPermissionOption, AcpPermissionRequest, AcpPlanItem, AcpSubagent, AcpTimelineItem, AcpToolCall,
    AcpToolContent, AcpToolLocation, AcpTurnEnd,
};
use timeline::Timeline;

/// One conversation event, scoped to its session so two panels never mix.
pub const EVENT: &str = "cliora:acp-event";
/// Coalesced batch of ordered conversation events, emitted off the session
/// lock to keep high-frequency agent streams from flooding the WebView bridge.
pub const EVENT_BATCH: &str = "cliora:acp-events";
/// Coalescing window for bursts of ACP events before forwarding to WebView.
const EMIT_COALESCE_WINDOW: Duration = Duration::from_millis(12);
/// Upper bound of raw queued events drained per pump tick.
const EMIT_BATCH_MAX: usize = 512;
/// A single protocol line longer than this is a broken session, not something
/// to buffer without bound.
const MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;
// The SSH owner's private transport also carries prepared prompts and queue
// replies. Match its readline limit rather than applying the agent pipe limit.
const MAX_HOSTED_FRAME_BYTES: usize = 32 * 1024 * 1024;
/// Retained standard-error lines.
const MAX_DIAGNOSTICS: usize = 40;
/// Retained text per diagnostic line.
const MAX_DIAGNOSTIC_CHARS: usize = 500;
/// The kind recorded for a permission option the agent sent without one. It
/// matches no allow or reject kind, so nothing approves it automatically.
pub const UNKNOWN_PERMISSION_KIND: &str = "unknown";
/// The protocol's "authentication required" error code.
pub const AUTH_REQUIRED_CODE: i64 = -32000;
/// The code a request this client withdrew is settled with.
const REQUEST_CANCELLED_CODE: i64 = -32800;
/// An `authenticate` request may wait for the user to finish a login the agent
/// opened (a browser, a device code), so it waits at least this long.
const AUTH_TIMEOUT_FLOOR: Duration = Duration::from_secs(300);

/// A failed protocol request: the agent's error code when it sent one (none
/// for a timeout or an exit) and a redacted message.
#[derive(Clone, Debug)]
pub(crate) struct RpcError {
    pub code: Option<i64>,
    pub message: String,
    /// The agent itself answered with a JSON-RPC error; false for a timeout,
    /// a write failure or an exit, which the host reports on its own.
    pub reply: bool,
    /// The error's own `data`, kept only for version diagnostics.
    pub data: Option<Value>,
}

impl RpcError {
    fn local(message: impl Into<String>) -> Self {
        Self { code: None, message: message.into(), reply: false, data: None }
    }
}

/// The media records one tool update produced, handed to the timeline in the
/// order it asks for them: one record per image or audio block that carried
/// data.
#[derive(Default)]
struct ToolMedia {
    created: Vec<AcpMediaRecord>,
    cursor: usize,
}

impl ToolMedia {
    fn take(&mut self, _kind: &str, _mime_type: &str) -> Option<String> {
        let id = self.created.get(self.cursor).map(|record| record.id.clone());
        if id.is_some() {
            self.cursor += 1;
        }
        id
    }

    /// Announce every record the update produced, so a view can ask for it.
    fn publish(&self, session: &Session) {
        if !self.created.is_empty() {
            session.publish_media();
        }
    }
}

/// A reentrant lock that orders one session's publications (see
/// `Session::order`). Reentrant because a change may notice, settle and
/// publish while it already holds the order.
#[derive(Default)]
struct Order {
    owner: Mutex<(Option<std::thread::ThreadId>, usize)>,
    free: Condvar,
}

struct OrderGuard<'a>(&'a Order);

impl Order {
    fn lock(&self) -> OrderGuard<'_> {
        let me = std::thread::current().id();
        let mut owner = guard(&self.owner);
        loop {
            match owner.0 {
                None => {
                    *owner = (Some(me), 1);
                    break;
                }
                Some(holder) if holder == me => {
                    owner.1 += 1;
                    break;
                }
                Some(_) => owner = self.free.wait(owner).unwrap_or_else(|error| error.into_inner()),
            }
        }
        OrderGuard(self)
    }
}

impl Drop for OrderGuard<'_> {
    fn drop(&mut self) {
        let mut owner = guard(&self.0.owner);
        owner.1 = owner.1.saturating_sub(1);
        if owner.1 == 0 {
            owner.0 = None;
            self.0.free.notify_one();
        }
    }
}

/// Why establishing the protocol session did not finish.
enum SetupError {
    /// The agent wants the user to log in first; the session waits for that.
    AuthRequired(String),
    Failed(String),
}

static APP: OnceLock<AppHandle> = OnceLock::new();
static SESSIONS: LazyLock<Mutex<HashMap<String, Arc<Session>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
/// The attachments of an edited prompt a fork sends first (ADR-4), keyed by
/// the forked native session id until the conversation continuing it is
/// created. The launch envelope carries the text only; the pictures never
/// enter a launch plan or a restore record.
static FORK_ATTACHMENTS: LazyLock<Mutex<HashMap<String, Vec<AcpAttachment>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Source specification for a Launch-based ACP fork executed directly by the
/// new child process, eliminating cross-process exclusive-writer lock races.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AcpForkSource {
    pub source_native_id: String,
    pub message_id: Option<String>,
    pub cursor: Option<String>,
    /// Ephemeral key used to retrieve staged prompt attachments without
    /// embedding binary payloads inside `LaunchEnvelope` / `LaunchPlan`.
    pub staging_id: Option<String>,
}

/// The attachments a fork staged for the conversation continuing `native`.
/// Taken once: a later conversation of the same session never sends them.
pub(crate) fn take_fork_attachments(native: &str) -> Vec<AcpAttachment> {
    guard(&FORK_ATTACHMENTS).remove(native).unwrap_or_default()
}

/// Where an ACP conversation starts.
#[derive(Clone, Debug)]
pub struct AcpStart {
    pub tool_id: String,
    pub project_id: Option<String>,
    pub directory: PathBuf,
    pub mode: LaunchMode,
    /// Program, arguments and environment resolved by the adapter.
    pub command: AcpCommand,
    /// Extra variables the plan already holds (remote wiring, account context).
    pub environment: Vec<(String, String)>,
    pub remove_environment: Vec<String>,
    /// The stored connection key, handed over at spawn time only.
    pub credential: Option<(String, String)>,
    /// Session markers a nested terminal session must not inherit.
    pub session_markers: &'static [&'static str],
    /// First turn submitted once the session exists.
    pub initial_prompt: Option<String>,
    /// Native session to continue using the agent's negotiated resume method.
    /// If it cannot be continued, the launch returns the failure.
    pub resume_native_id: Option<String>,
    /// How long one protocol request may wait for its response. A prompt turn
    /// is not a request with a deadline and never uses this.
    pub timeout: Duration,
    /// A session mode to switch to once the session exists: the entry's
    /// declared YOLO mode, for a YOLO launch only.
    pub yolo_mode: Option<String>,
    /// Which protocol versions this connection may negotiate. A launch written
    /// before this field existed stays v1 only.
    pub protocol: ProtocolPreference,
    /// The extra working directories, system prompt and MCP collection of this
    /// attempt. Every new or resumed session sends the whole set.
    pub session_environment: SessionEnvironment,
    /// The endpoint this conversation talks to instead of a local or SSH child
    /// process. An endpoint conversation has no local program: `command` is the
    /// adapter's declaration only, and nothing is spawned.
    pub endpoint: Option<transport::EndpointPlan>,
    /// The SSH target this conversation runs on, as a read-only copy: a target
    /// row holds no credential (the password lives in the shared credential
    /// store), so nothing secret can travel in it. Every target-side operation
    /// goes through the channel opened from it.
    pub remote_target: Option<crate::remote::RemoteTarget>,
    /// Private remote process owner and whether this connection is reattaching.
    pub(crate) ssh_owner: Option<(uuid::Uuid, bool)>,
}

/// Where an initial setting is applied: a v1 session mode or a declared
/// configuration option (including the legacy model selector).
enum InitialTarget {
    Mode,
    Config(String),
}

pub(crate) fn remote_project(project_id: Option<&str>) -> bool {
    project_id.is_some_and(|id| id.starts_with("remote:"))
}

impl AcpStart {
    /// Build the start specification from a planned launch. The planner already
    /// validated the entry, the installation and the working directory.
    pub fn from_plan(plan: &LaunchPlan, credential: Option<(String, String)>) -> Result<Self, String> {
        let command = plan.acp.clone().ok_or("此启动不是 ACP 对话，未解析到 ACP 入口")?;
        let mut remove_environment = command.remove_environment.clone();
        if let Some((_, context)) = &plan.account_context {
            for key in &context.remove_environment {
                if !remove_environment.contains(key) {
                    remove_environment.push(key.clone());
                }
            }
        }
        let mut environment = command.environment.clone();
        environment.extend(plan.environment.iter().cloned());
        if let Some((_, context)) = &plan.account_context {
            environment.extend(
                context
                    .environment
                    .iter()
                    .map(|(name, value)| (name.clone(), value.clone())),
            );
        }
        let yolo_mode = if plan.mode == LaunchMode::Yolo { command.yolo_mode.clone() } else { None };
        Ok(Self {
            tool_id: plan.tool_id.clone(),
            project_id: plan.project_id.clone(),
            directory: plan.directory.clone(),
            mode: plan.mode,
            yolo_mode,
            command,
            environment,
            remove_environment,
            credential,
            session_markers: plan.session_markers,
            initial_prompt: plan
                .initial_prompt
                .as_deref()
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(ToOwned::to_owned),
            resume_native_id: plan.resume_native_id.clone(),
            timeout: Duration::from_secs(120),
            protocol: plan.protocol,
            session_environment: plan.session_environment.clone(),
            endpoint: None,
            // A target row carries no credential: the password is read from the
            // shared store by the launch path, never copied here.
            remote_target: plan.remote_target.clone(),
            ssh_owner: None,
        })
    }

    /// Which machine this conversation runs on, as far as client services go
    /// (ADR-7). An endpoint names an agent, not a host, so it is its own case.
    pub(crate) fn target(&self) -> services::TargetKind {
        if self.endpoint.is_some() {
            return services::TargetKind::Endpoint;
        }
        if remote_project(self.project_id.as_deref()) {
            return services::TargetKind::Ssh;
        }
        services::TargetKind::Local
    }
}

/// How far a submitted prompt got, and what the agent confirmed about it. This
/// is answered separately from the foreground state: "was my message taken"
/// is a different question from "is the agent still working".
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpInsertion {
    /// none (nothing submitted), sent (written, not confirmed), confirmed (the
    /// agent answered with a message id), failed (refused or errored) or
    /// unknown (the connection was lost before any answer).
    pub state: &'static str,
    /// The timeline message id the prompt was confirmed as: the agent's
    /// `messageId` in v2, this host's own id in v1.
    pub message_id: Option<String>,
    /// The protocol's idempotency key this submission carried, when it carried
    /// one. Only an explicit retry of the same submission reuses it; a
    /// reconnected session never resubmits on its own.
    pub idempotency_key: Option<String>,
}

/// The v2 foregroound lifecycle: what the agent said about its own turn.
/// `state` is one of unknown, running, requires_action or idle. In v1 it stays
/// `unknown` — v1 has no separate signal, so the prompt's own result is the
/// only settlement there is.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpForeground {
    /// Only local owners can atomically check the target of a mid-turn action.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action_turn_id: Option<String>,
    pub state: &'static str,
    /// The reason the agent gave with its idle state, as it sent it.
    pub stop_reason: Option<String>,
    /// The prompt submission this foreground belongs to.
    pub insertion: AcpInsertion,
}

impl Default for AcpForeground {
    fn default() -> Self {
        Self {
            action_turn_id: None,
            state: "unknown",
            stop_reason: None,
            insertion: AcpInsertion { state: "none", message_id: None, idempotency_key: None },
        }
    }
}

/// One unit of work the agent says is running in the background, apart from the
/// foreground turn. Its own state settles it; a foreground idle never does.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpBackgroundItem {
    /// tool, terminal or session.
    pub kind: &'static str,
    pub id: String,
    pub title: String,
    /// The state the agent reported for it, as it sent it.
    pub state: String,
    /// The child session it runs in, when it runs in one.
    pub session: Option<String>,
}

/// The agent's background work. `known` is the difference the view must keep:
/// an agent that never listed its background work has an *unknown* list, which
/// is not the same as an agent that reported nothing running. `known: false`
/// with an empty `items` means "not reported", never "nothing running".
#[derive(Clone, Debug, Serialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct AcpBackground {
    pub known: bool,
    pub items: Vec<AcpBackgroundItem>,
}

/// Full state of one conversation, for a view that mounts later.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpSessionSnapshot {    pub id: String,
    pub has_ssh_owner: bool,
    pub tool_id: String,
    pub project_id: Option<String>,
    pub directory: String,
    pub mode: LaunchMode,
    /// Always acp: a snapshot only exists for a conversation session.
    pub interaction: &'static str,
    /// One of starting, auth_required, ready, running, stopping,
    /// waiting_permission, closed or failed. "stopping" is a turn the user
    /// stopped that has not reported its own result yet; "auth_required" waits
    /// for the user to log in with one of `agent.authMethods`.
    pub state: &'static str,
    pub native_session_id: Option<String>,
    /// One of none, unsupported, loaded (replayed through session/load),
    /// resumed (session/resume, no replay) or failed.
    pub resume: &'static str,
    /// Why the session still needs a login: the agent's own answer, or the
    /// reason the last authentication failed. None once logged in.
    pub auth_error: Option<String>,
    /// Everything the conversation produced, in arrival order.
    pub timeline: Vec<AcpTimelineItem>,
    /// Request ids still waiting for the user's answer: authorization cards,
    /// out-of-directory approval cards and elicitation forms.
    pub pending: Vec<String>,
    /// Access categories (read, write, execute) the user allowed for the rest
    /// of this session. YOLO is the session's mode, not a grant.
    pub grants: Vec<&'static str>,
    /// Terminals the agent created, with their bounded output.
    pub terminals: Vec<AcpTerminal>,
    /// Ids of terminal records dropped past the retention bound that a tool
    /// call in the timeline may still name: their output was omitted, not
    /// empty. Bounded, and only ids the timeline still names.
    pub omitted_terminal_ids: Vec<String>,
    /// The agent's current plans, in their fixed order; empty when it has none.
    pub plans: Vec<AcpPlanItem>,
    /// The agent's current plan; empty when it has none. The legacy v1 field:
    /// it carries the entries of the newest plan, so a view that knows only one
    /// plan keeps working.
    pub plan: Vec<AcpPlanEntry>,
    /// The slash commands the agent currently offers.
    pub commands: Vec<AcpAvailableCommand>,
    /// Modes, configuration options and the legacy model list.
    pub config: AcpSessionConfig,
    /// Title and usage, as far as the agent reported them.
    pub info: AcpSessionInfo,
    /// What the agent declared during initialize.
    pub agent: AcpAgentDescriptor,
    /// Which protocol version this connection negotiated, why, and what it
    /// cannot do here. Read by the diagnostics view.
    pub connection: AcpConnectionDescriptor,
    /// What the agent said about its own foreground turn, and whether the last
    /// prompt was confirmed as inserted. Independent of the local session state.
    pub foreground: AcpForeground,
    /// The agent's background work, with the difference between "not reported"
    /// and "nothing running" kept.
    pub background: AcpBackground,
    /// Media this conversation holds, by id: images and audio the user sent, the
    /// agent sent back or a tool returned. Bounded; carries no bytes.
    pub media: Vec<AcpMediaRecord>,
    pub diagnostics: Vec<String>,
    /// The reason the last turn ended: one of end_turn, limit, refusal,
    /// cancelled, disconnected, failed or unknown. An empty string means no turn
    /// has ended yet; "unknown" means the agent ended the turn without a reason
    /// this host recognizes.
    pub last_turn_reason: &'static str,
    /// Why the conversation is no longer live: "" while it is; otherwise one of
    /// closed (the user closed it or the app shut down), exited (the agent process
    /// or connection ended on its own) or failed (the host could not finish or
    /// rebuild a connection). Only exited/failed are unexpected.
    pub end_reason: &'static str,
    pub seq: u64,
    /// What this host publishes and offers for this conversation's target: a
    /// local session serves files and terminals, an SSH target serves them
    /// through its verified channel, and an endpoint — or a target whose channel
    /// did not verify — publishes neither and says why.
    pub services: AcpClientServices,
    /// How the connection is carried: stdio, sshStdio, http or websocket, with
    /// the host, the authentication mode, the generation and the one error that
    /// broke it.
    pub transport: TransportStatus,
    /// Prompts waiting for the running turn to end, without attachment bytes.
    pub queue: queue::AcpQueue,
    /// Follow-up prompt suggestions published by `prompt_suggestions_update`.
    pub suggestions: Vec<AcpPromptSuggestion>,
    /// Whether the host approves the agent's requests without asking right now
    /// (YOLO, from the launch or switched while running).
    pub auto_approve: bool,
    /// Whether `auto_approve` may be switched while the conversation runs: the
    /// entry's YOLO is the host's own approval (`AcpYolo::Client`).
    pub auto_approve_toggle: bool,
    /// Active shared-service tiered permission profile (R14).
    pub permission_profile: AcpPermissionProfile,
    /// True when the conversation was launched in YOLO via runtime-locked
    /// launch arguments or native mode (`AcpYolo::Args` / `AcpYolo::Mode`) and
    /// cannot honestly downgrade at runtime.
    pub permission_profile_locked: bool,
    /// Unix timestamp in milliseconds when the session entered `stopping`;
    /// cleared once the turn settles (ADR-12).
    pub stopping_since: Option<u64>,
}

/// What a `status` event replaces: the fields of the snapshot that a
/// foreground or background report changes, and nothing of the timeline.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpStatus {
    pub state: &'static str,
    pub foreground: AcpForeground,
    pub background: AcpBackground,
    pub pending: Vec<String>,
    pub last_turn_reason: &'static str,
    pub end_reason: &'static str,
    /// Unix timestamp in milliseconds when the session entered `stopping` (ADR-12).
    pub stopping_since: Option<u64>,
}

/// One ordered event. A chunk carries only the text the agent just appended;
/// the snapshot holds the accumulated message.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpEvent {
    pub session_id: String,
    pub seq: u64,
    #[serde(flatten)]
    pub update: AcpUpdate,
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AcpUpdate {
    /// The whole conversation; it replaces whatever the view held.
    Snapshot { snapshot: Box<AcpSessionSnapshot> },
    /// The conversation's run state without its history: it replaces only these
    /// fields. An agent reports its foreground and background work far more
    /// often than the history changes, and a long history is megabytes.
    Status { status: AcpStatus },
    /// Text appended to one message. A message id the view does not hold yet
    /// starts a new message at the end of the timeline.
    Chunk { message_id: String, role: &'static str, text: String, truncated: bool, turn_id: String, subagent: Option<String> },
    /// The whole current state of one tool call, merged in place.
    Tool { call: AcpToolCall },
    /// Any other timeline item (notice, turn end, subagent, session message),
    /// inserted or replaced in place.
    Item { item: AcpTimelineItem },
    /// The whole plan; an empty list clears it.
    Plan { entries: Vec<AcpPlanEntry> },
    /// The whole command list.
    Commands { commands: Vec<AcpAvailableCommand> },
    /// The whole session configuration.
    Config { config: AcpSessionConfig },
    /// Title and usage.
    Info { info: AcpSessionInfo },
    /// The request ids still waiting for an answer.
    Pending { pending: Vec<String> },
    /// A terminal the agent created; it replaces the view's copy.
    Terminal { terminal: AcpTerminal },
    /// The bounded set of media records the host still holds. Bytes are read by id.
    Media { records: Vec<AcpMediaRecord> },
    /// Output appended to a terminal: drop `dropped` UTF-16 code units from the head of (held output + text); exit and release are reported here too.
    TerminalOutput { terminal_id: String, text: String, dropped: usize, truncated: bool, exit_status: Option<AcpTerminalExit>, released: bool },
    /// The whole queue of waiting prompts.
    Queue { queue: queue::AcpQueue },
    /// One timeline item was renamed in place (e.g. a v2 user prompt confirmed
    /// with the agent's own messageId) without resending the whole history.
    Rekey { from: String, to: String },
    /// Follow-up prompt suggestions from `prompt_suggestions_update` (empty clears).
    Suggestions { suggestions: Vec<AcpPromptSuggestion> },
}

/// The streams a session talks to. A subprocess supplies its pipes; a test
/// supplies an in-memory pair, so the protocol is exercised without an
/// external agent, a model or a paid inference call.
pub(crate) struct AcpIo {
    pub reader: Box<dyn Read + Send>,
    pub writer: Box<dyn Write + Send>,
    /// The agent's standard error: diagnostics only, never conversation.
    pub diagnostics: Option<Box<dyn Read + Send>>,
    /// Stops the agent. A test pair simply drops its stream.
    #[allow(clippy::type_complexity)]
    pub shutdown: Option<Box<dyn FnMut() + Send>>,
}

fn guard<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

fn sessions() -> MutexGuard<'static, HashMap<String, Arc<Session>>> {
    guard(&SESSIONS)
}

/// Known benign upstream agent stderr telemetry that is neither an error nor an
/// actionable warning and would otherwise flood the bounded diagnostics buffer.
fn is_benign_diagnostic_noise(line: &str) -> bool {
    if line.starts_with("[idle-compaction] skip:") {
        return true;
    }
    // Tagged timing telemetry of a call that succeeded, such as
    // `[session/models] phase=set-model durationMs=5 outcome=success`.
    if line.starts_with('[') && line.split_whitespace().any(|field| field == "outcome=success") {
        return true;
    }
    if line.starts_with("Unexpected case:") && line.contains("\"subtype\":\"vcs_state_changed\"") {
        return true;
    }
    false
}

/// One inbound media block: kind (`image` / `audio`), MIME type and base64 data.
type InboundMedia = (&'static str, String, Option<String>);

/// The text of one chunk and the inbound media it carries. Media is kept as a
/// bounded record, never in the message text: the text only says what
/// arrived, and the record holds what it was.
fn chunk_parts(update: &Value) -> (String, Vec<InboundMedia>) {
    let mut inbound: Vec<InboundMedia> = Vec::new();
    if let Some(block) = update.get("content") {
        if let Some(kind @ ("image" | "audio")) = block.get("type").and_then(Value::as_str) {
            let mime = block.get("mimeType").and_then(Value::as_str).unwrap_or(kind);
            inbound.push((
                if kind == "image" { "image" } else { "audio" },
                mime.to_owned(),
                block.get("data").and_then(Value::as_str).map(ToOwned::to_owned),
            ));
        }
    }
    let text = update.get("content").and_then(timeline::block_text).unwrap_or_default();
    (text, inbound)
}

/// Collapses consecutive identical diagnostic lines into `<line> (×N)` so
/// repeated warnings never evict earlier actionable diagnostics.
fn collapse_repeated_diagnostic(previous: &str, incoming: &str) -> Option<String> {
    if previous == incoming {
        return Some(format!("{incoming} (×2)"));
    }
    if let Some(rest) = previous.strip_prefix(incoming) {
        if let Some(count_str) = rest.strip_prefix(" (×").and_then(|s| s.strip_suffix(')')) {
            if let Ok(count) = count_str.parse::<usize>() {
                return Some(format!("{incoming} (×{})", count.saturating_add(1)));
            }
        }
    }
    None
}

/// Background item states that mean the work item has already finished.
fn is_terminal_background_state(state: &str) -> bool {
    matches!(
        state.trim().to_ascii_lowercase().as_str(),
        "completed"
            | "complete"
            | "done"
            | "exited"
            | "stopped"
            | "cancelled"
            | "canceled"
            | "failed"
            | "error"
            | "idle"
            | "released"
            | "finished"
            | "closed"
    )
}

fn normalize_subagent_match_text(text: Option<&str>) -> Option<String> {
    text.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase)
}

fn subagent_is_active_state(state: Option<&str>) -> bool {
    match state.map(str::trim).filter(|s| !s.is_empty()) {
        None => true,
        Some(s) => !is_terminal_background_state(s),
    }
}

fn merge_subagent_fallback_metadata(patch: &mut serde_json::Map<String, Value>, old: &AcpSubagent) {
    if !patch.contains_key("title") {
        if let Some(v) = &old.title {
            patch.insert("title".into(), Value::String(v.clone()));
        }
    }
    if !patch.contains_key("description") {
        if let Some(v) = &old.description {
            patch.insert("description".into(), Value::String(v.clone()));
        }
    }
    if !patch.contains_key("role") {
        if let Some(v) = &old.role {
            patch.insert("role".into(), Value::String(v.clone()));
        }
    }
    if !patch.contains_key("agentType") {
        if let Some(v) = &old.agent_type {
            patch.insert("agentType".into(), Value::String(v.clone()));
        }
    }
    if !patch.contains_key("model") {
        if let Some(v) = &old.model {
            patch.insert("model".into(), Value::String(v.clone()));
        }
    }
    if !patch.contains_key("workspace") {
        if let Some(v) = &old.workspace {
            patch.insert("workspace".into(), Value::String(v.clone()));
        }
    }
    if !patch.contains_key("cwd") {
        if let Some(v) = &old.cwd {
            patch.insert("cwd".into(), Value::String(v.clone()));
        }
    }
    if !patch.contains_key("summary") && !old.summary.is_empty() {
        patch.insert("summary".into(), Value::String(old.summary.clone()));
    }
    if !patch.contains_key("referenceSessionId") {
        if let Some(v) = &old.reference_session_id {
            patch.insert("referenceSessionId".into(), Value::String(v.clone()));
        }
    }
    if !patch.contains_key("loadState") {
        if let Some(v) = &old.load_state {
            patch.insert("loadState".into(), Value::String(v.clone()));
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SubagentMatchStrength {
    None,
    Weak,
    Strong,
}

fn subagent_title_is_generic(
    title: Option<&str>,
    role: Option<&str>,
    agent_type: Option<&str>,
    other_role: Option<&str>,
    other_type: Option<&str>,
) -> bool {
    let Some(t) = title else {
        return false;
    };
    Some(t) == role || Some(t) == agent_type || Some(t) == other_role || Some(t) == other_type
}

fn collect_specific_task_texts(
    title: Option<&str>,
    title_is_generic: bool,
    description: Option<&str>,
) -> Vec<String> {
    let mut texts = Vec::new();
    if let Some(t) = title.filter(|_| !title_is_generic) {
        texts.push(t.to_owned());
    }
    if let Some(d) = description {
        if !texts.iter().any(|existing| existing == d) {
            texts.push(d.to_owned());
        }
    }
    texts
}

fn subagent_metadata_match_strength(
    existing: &AcpSubagent,
    title: Option<&str>,
    description: Option<&str>,
    role: Option<&str>,
    agent_type: Option<&str>,
) -> SubagentMatchStrength {
    let u_title = normalize_subagent_match_text(title);
    let u_desc = normalize_subagent_match_text(description);
    let u_role = normalize_subagent_match_text(role);
    let u_type = normalize_subagent_match_text(agent_type);
    let o_title = normalize_subagent_match_text(existing.title.as_deref());
    let o_desc = normalize_subagent_match_text(existing.description.as_deref());
    let o_role = normalize_subagent_match_text(existing.role.as_deref());
    let o_type = normalize_subagent_match_text(existing.agent_type.as_deref());

    // 1. Reject all explicit field conflicts FIRST before accepting any match.
    if u_desc.is_some() && o_desc.is_some() && u_desc != o_desc {
        return SubagentMatchStrength::None;
    }
    if u_role.is_some() && o_role.is_some() && u_role != o_role {
        return SubagentMatchStrength::None;
    }
    if u_type.is_some() && o_type.is_some() && u_type != o_type {
        return SubagentMatchStrength::None;
    }

    let u_title_generic = subagent_title_is_generic(
        u_title.as_deref(),
        u_role.as_deref(),
        u_type.as_deref(),
        o_role.as_deref(),
        o_type.as_deref(),
    );
    let o_title_generic = subagent_title_is_generic(
        o_title.as_deref(),
        o_role.as_deref(),
        o_type.as_deref(),
        u_role.as_deref(),
        u_type.as_deref(),
    );
    if u_title.is_some() && o_title.is_some() && u_title != o_title {
        let generic_cross_match =
            (o_title_generic && u_title == o_desc) || (u_title_generic && o_title == u_desc);
        if !generic_cross_match {
            return SubagentMatchStrength::None;
        }
    }

    // 2. Cross title/description task-text disjointness check: when both sides
    // carry specific task text (excluding generic role/type fallback titles),
    // reject if their task texts have zero intersection so weak role equality
    // can never merge two distinct tasks.
    let u_task_texts = collect_specific_task_texts(u_title.as_deref(), u_title_generic, u_desc.as_deref());
    let o_task_texts = collect_specific_task_texts(o_title.as_deref(), o_title_generic, o_desc.as_deref());
    if !u_task_texts.is_empty() && !o_task_texts.is_empty() {
        let intersects = u_task_texts.iter().any(|t| o_task_texts.contains(t));
        return if intersects {
            SubagentMatchStrength::Strong
        } else {
            SubagentMatchStrength::None
        };
    }

    // 3. No conflicting task text: allow weak match on role, agent_type, or
    // generic title equality (callers enforce active-only + uniqueness).
    if (u_role.is_some() && u_role == o_role)
        || (u_type.is_some() && u_type == o_type)
        || (u_title.is_some() && u_title == o_title)
    {
        return SubagentMatchStrength::Weak;
    }
    SubagentMatchStrength::None
}

fn select_reconcile_candidate<'a>(
    candidates: &[&'a AcpSubagent],
    title: Option<&str>,
    description: Option<&str>,
    role: Option<&str>,
    agent_type: Option<&str>,
    incoming_active: bool,
) -> Option<&'a AcpSubagent> {
    let active: Vec<&AcpSubagent> = candidates
        .iter()
        .copied()
        .filter(|s| subagent_is_active_state(s.state.as_deref()))
        .collect();
    let mut strong_active = Vec::new();
    let mut weak_active = Vec::new();
    for candidate in active {
        match subagent_metadata_match_strength(candidate, title, description, role, agent_type) {
            SubagentMatchStrength::Strong => strong_active.push(candidate),
            SubagentMatchStrength::Weak => weak_active.push(candidate),
            SubagentMatchStrength::None => {}
        }
    }
    if !strong_active.is_empty() {
        return match strong_active.as_slice() {
            [only] => Some(*only),
            _ => None,
        };
    }
    if !weak_active.is_empty() {
        return match weak_active.as_slice() {
            [only] => Some(*only),
            _ => None,
        };
    }
    // Never reconcile a newly running subagent into an already-completed card.
    if incoming_active {
        return None;
    }
    // For already-terminal incoming updates, only allow a unique strong match
    // among terminal candidates.
    let strong_inactive: Vec<&AcpSubagent> = candidates
        .iter()
        .copied()
        .filter(|s| !subagent_is_active_state(s.state.as_deref()))
        .filter(|s| {
            subagent_metadata_match_strength(s, title, description, role, agent_type)
                == SubagentMatchStrength::Strong
        })
        .collect();
    match strong_inactive.as_slice() {
        [only] => Some(*only),
        _ => None,
    }
}

/// A diagnostic line never carries a secret reference or a token-shaped run.
pub fn redact(line: &str) -> String {
    let mut text = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(start) = rest.find("{{cliora-secret:") {
        text.push_str(&rest[..start]);
        match rest[start..].find("}}") {
            Some(end) => {
                text.push_str("{{cliora-secret:<已隐藏>}}");
                rest = &rest[start + end + 2..];
            }
            None => {
                text.push_str("{{cliora-secret:<已隐藏>");
                rest = "";
            }
        }
    }
    text.push_str(rest);
    // A long unbroken run of token characters is treated as a credential.
    let mut masked = String::with_capacity(text.len());
    let mut run = String::new();
    fn flush(run: &mut String, masked: &mut String) {
        if run.len() >= 32 {
            masked.push_str("<已隐藏>");
        } else {
            masked.push_str(run);
        }
        run.clear();
    }
    for character in text.chars() {
        if character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '+' | '/' | '=' | '.') {
            run.push(character);
        } else {
            flush(&mut run, &mut masked);
            masked.push(character);
        }
    }
    flush(&mut run, &mut masked);
    if masked.chars().count() > MAX_DIAGNOSTIC_CHARS {
        let kept: String = masked.chars().take(MAX_DIAGNOSTIC_CHARS).collect();
        return format!("{kept}…（已截断）");
    }
    masked
}

/// An open authorization request: the protocol id to answer and the tool call
/// whose card shows it.
struct PendingPermission {
    id: Value,
    request_id: String,
    item_id: String,
    turn_id: String,
    subagent: Option<String>,
    options: Vec<AcpPermissionOption>,
    /// The rule the card's secondary menu may save for it (ADR-9).
    rule_candidate: Option<permission_rules::AcpRuleCandidate>,
}

/// One request this client sent and the agent has not answered yet.
struct Waiting {
    /// The method it asked for, so a caller can name the request it cancels.
    method: String,
    sender: Sender<Result<Value, RpcError>>,
}

/// A request of this client still waiting for the agent.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpOutgoingRequest {
    pub id: u64,
    pub method: String,
}

/// Tracks the local user message inserted by `begin_turn` in ACP v2 so that
/// server echoes (`user_message_chunk`) during the active turn merge into the
/// local message instead of producing duplicate user bubbles or doubled text.
struct LocalPromptEcho {
    turn_id: String,
    local_id: String,
    current_id: String,
    confirmed_id: Option<String>,
    insertion_settled: bool,
    echo_id: Option<String>,
    normalized_text: String,
    matched_bytes: usize,
    text_completed: bool,
    image_attachments: usize,
    audio_attachments: usize,
    file_attachments: usize,
}

impl LocalPromptEcho {
    fn new(turn_id: String, local_id: String, text: &str, attachments: &[AcpAttachment]) -> Self {
        let normalized_text = text.replace("\r\n", "\n");
        let text_completed = normalized_text.is_empty();
        let mut image_attachments = 0;
        let mut audio_attachments = 0;
        let mut file_attachments = 0;
        for attachment in attachments {
            match attachment {
                AcpAttachment::Image { .. } => image_attachments += 1,
                AcpAttachment::Audio { .. } => audio_attachments += 1,
                AcpAttachment::File { .. } => file_attachments += 1,
            }
        }
        Self {
            turn_id,
            current_id: local_id.clone(),
            local_id,
            confirmed_id: None,
            insertion_settled: false,
            echo_id: None,
            normalized_text,
            matched_bytes: 0,
            text_completed,
            image_attachments,
            audio_attachments,
            file_attachments,
        }
    }

    fn match_text_chunk(&mut self, incoming: &str) -> bool {
        if incoming.is_empty() || self.text_completed {
            return false;
        }
        let norm = incoming.replace("\r\n", "\n");
        let remaining = &self.normalized_text[self.matched_bytes..];
        if remaining.starts_with(&norm) {
            self.matched_bytes += norm.len();
            if self.matched_bytes >= self.normalized_text.len() {
                self.text_completed = true;
            }
            return true;
        }
        if self.matched_bytes == 0
            && !self.normalized_text.trim().is_empty()
            && self.normalized_text.trim() == norm.trim()
        {
            self.matched_bytes = self.normalized_text.len();
            self.text_completed = true;
            return true;
        }
        false
    }
}

struct Turn {
    id: String,
    cancel_requested: bool,
    /// How far the prompt got. Changed only under the turn lock, so a stop
    /// and the turn's own thread agree on who tells the agent to cancel.
    phase: TurnPhase,
    /// A v2 terminal state the agent reported while this prompt was still being
    /// written. The agent can answer as soon as it has read the prompt, before
    /// the write returns here; the turn's own thread applies the end once it
    /// marks the prompt sent, so the end is never lost to that thread's timing.
    ended_while_sending: Option<&'static str>,
    /// JSON-RPC request id of the in-flight `session/prompt`, once written.
    prompt_request_id: Option<u64>,
    /// Set once `force_stop_turn` begins settling this turn, so concurrent calls
    /// stay idempotent.
    force_stopping: bool,
}

/// Where a turn's prompt stands.
#[derive(Clone, Copy, PartialEq, Eq)]
enum TurnPhase {
    /// The attachments are being resolved (maybe waiting for an approval):
    /// nothing reached the agent, and a stop simply ends the turn.
    Preparing,
    /// Committed to send: the prompt is being written. A stop now is sent by
    /// the turn's own thread right after the prompt, never before it.
    Sending,
    /// The prompt is on the wire: a stop sends session/cancel itself.
    Sent,
}

/// Which session an incoming frame speaks for.
enum Scope {
    /// The conversation itself.
    Root,
    /// A registered child session.
    Child(String),
    /// Some other session: not ours to show.
    Foreign,
}

/// Bounded streamed content buffer kept for suppressed adapter-projected tools
/// so chunked receipts (e.g. async subagent `conversationId`) can still be
/// parsed without resurrecting raw tool cards.
const MAX_PROJECTED_STREAM_CHARS: usize = 16_384;
const MAX_PROJECTED_STREAM_SESSIONS: usize = 16;

/// Remembers a suppressed adapter-projected tool call so sparse follow-up
/// `tool_call_update` frames preserve tool identity and never resurrect raw cards.
#[derive(Clone, Debug)]
struct ProjectedToolState {
    tool_identity: Value,
    subagent_session_id: Option<String>,
    suppressed: bool,
    /// Set when a completed tool update intentionally kept its projected
    /// subagent active or unchanged (e.g. async background launch or
    /// keep-alive patch), so trailing sparse `completed` updates never coerce
    /// the subagent to `idle` or trigger terminal settlement.
    preserve_active_on_completion: bool,
    /// Bounded accumulated text from `tool_call_content_chunk` frames on a
    /// suppressed projected tool.
    streamed_text: String,
    /// Bounded session references seen inside `tool_call_content_chunk`
    /// `{ "type": "session", "sessionId": ... }` blocks.
    streamed_session_ids: Vec<String>,
}

type ProjectedToolKey = (Option<String>, String);
type PlanTaskList = Vec<(String, AcpPlanEntry)>;
type PlanTasksMap = HashMap<ProjectedToolKey, PlanTaskList>;

/// Completion state for an isolated v2 `session/resume` child history replay.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SubagentReplaySignal {
    Pending,
    Completed,
    Disconnected,
}

/// Isolated, bounded read-only capture used while lazily loading one child
/// subagent's history via `session/load` or `session/resume(replay=true)`.
/// Never touches the parent session's `native_session_id` or `replaying`.
struct SubagentHistoryCapture {
    child_session_id: String,
    timeline: Timeline,
    item_limit: usize,
    truncated: bool,
    /// Suppressed/projected tool calls tracked inside isolated child replay so
    /// sparse updates and v2 `tool_call_content_chunk` never resurrect raw cards.
    projected_tools: HashMap<String, ProjectedToolState>,
    /// Accumulated `PlanTaskUpsert` entries scoped to this isolated replay.
    plan_tasks: HashMap<String, Vec<(String, AcpPlanEntry)>>,
    /// Wakes `load_subagent_history` when v2 `replay_complete` arrives or the session closes.
    done: Arc<(Mutex<SubagentReplaySignal>, Condvar)>,
}

pub(crate) struct Session {
    ssh_owner: Option<(uuid::Uuid, bool)>,
    id: String,
    tool_id: String,
    project_id: Option<String>,
    directory: PathBuf,
    mode: LaunchMode,
    state: Mutex<&'static str>,
    /// Unix timestamp in milliseconds when the session entered `stopping`;
    /// cleared whenever the session leaves `stopping` (ADR-12).
    stopping_since: Mutex<Option<u64>>,
    /// Turn ids settled via `force_stop_turn`, so their prompt waiter threads
    /// exit quietly instead of re-settling the turn as `disconnected`.
    force_stopped_turns: Mutex<std::collections::HashSet<String>>,
    /// Turn ids that have already run `finish_turn`, preventing duplicate
    /// settlement when an agent reply races with `force_stop_turn`.
    settled_turns: Mutex<std::collections::HashSet<String>>,
    native_session_id: Mutex<Option<String>>,
    resume: Mutex<&'static str>,
    timeline: Mutex<Timeline>,
    permissions: Mutex<Vec<PendingPermission>>,
    plan: Mutex<Vec<AcpPlanEntry>>,
    commands: Mutex<Vec<AcpAvailableCommand>>,
    config: Mutex<AcpSessionConfig>,
    info: Mutex<AcpSessionInfo>,
    agent: Mutex<AcpAgentDescriptor>,
    /// The negotiated protocol version of this connection and its descriptor.
    /// A v2 request answered with v1 changes it once, before any session.
    version: Mutex<WireVersion>,
    connection: Mutex<AcpConnectionDescriptor>,
    /// The session environment this attempt sends on every new or resumed
    /// session: additional directories, system prompt and the MCP set.
    environment: SessionEnvironment,
    /// What the agent declared about each part of the session environment. A
    /// part it did not declare is never sent.
    environment_support: Mutex<protocol::EnvironmentSupport>,
    /// Registered child sessions and the session that owns each (None: the
    /// conversation itself).
    children: Mutex<HashMap<String, Option<String>>>,
    diagnostics: Mutex<Vec<String>>,
    last_turn_reason: Mutex<&'static str>,
    /// Why the conversation stopped being live (see the snapshot field). Written
    /// once, by the end that happened first: a deliberate close and a process
    /// that died at almost the same moment must not turn into each other.
    end_reason: Mutex<&'static str>,
    seq: AtomicU64,
    /// An attempt that will be retried on a fresh transport stays silent: its
    /// failure is not a conversation the view ever shows.
    silent: AtomicBool,
    /// An opening attempt can receive protocol updates before it has a tab.
    opening: AtomicBool,
    /// Orders state changes, their seq and their events (see `order`).
    order: Order,
    writer: Mutex<Option<Box<dyn Write + Send>>>,
    #[allow(clippy::type_complexity)]
    shutdown: Mutex<Option<Box<dyn FnMut() + Send>>>,
    requests: Mutex<HashMap<u64, Waiting>>,
    next_request: AtomicU64,
    /// Why the session still needs a login (see the snapshot field).
    auth_error: Mutex<Option<String>>,
    /// The native session the launch asked to continue; kept so a login can
    /// retry it.
    resume_target: Option<String>,
    /// Source specification when this child process forks directly from an
    /// existing native session during `establish` (kept so a login can retry it).
    fork_source: Option<AcpForkSource>,
    /// The launch's first prompt until it has been submitted (or dropped
    /// because the requested resume did not happen).
    initial_prompt: Mutex<Option<String>>,
    /// The attachments sent with that first prompt: an edited prompt a fork
    /// resends (ADR-4). Dropped together with it.
    initial_attachments: Mutex<Vec<AcpAttachment>>,
    /// The mode, model and thought level the launch chose, until they have been
    /// applied once the session is ready (ADR-3). Taken, so a reconnect never
    /// applies them again over a later change.
    initial_settings: Mutex<Vec<AcpInitialSetting>>,
    /// A session mode to switch to once the session exists (YOLO entries).
    yolo_mode: Option<String>,
    /// A session/load is replaying history: chunks without a message id are
    /// distinct history messages, not increments of the latest one.
    replaying: AtomicBool,
    /// What the agent last said about its foreground turn and the prompt it
    /// belongs to.
    foreground: Mutex<AcpForeground>,
    /// The agent's background list, if it ever published one.
    background: Mutex<AcpBackground>,
    /// Media records of this conversation (images, audio), bounded.
    media: Mutex<media::Media>,
    /// The stable words the agent used for its own notices, bounded.
    agent_notice_codes: Mutex<Vec<&'static str>>,
    /// The idempotency key the next submission carries: set only when the user
    /// explicitly retries one submission, and spent by that one submission.
    next_idempotency_key: Mutex<Option<String>>,
    /// Elicitation forms still waiting for an answer.
    elicitations: Mutex<Vec<elicitation::PendingElicitation>>,
    /// Url elicitations still waiting for an answer, keyed by the connection's
    /// own `elicitationId` as well as by their JSON-RPC id.
    url_elicitations: Mutex<Vec<elicitation::PendingUrl>>,
    /// Pages the browser refused to open, kept reopenable by `elicitationId`.
    /// The address lives here only, never in the timeline.
    url_reopen: Mutex<Vec<elicitation::Reopenable>>,
    /// The project files offered to `@` references, briefly cached.
    files: Mutex<Option<files::FileIndex>>,
    turn: Mutex<Option<Turn>>,
    /// Prompts waiting for the running turn to end (see `queue`). A remote
    /// conversation's copy mirrors its kernel's.
    queue: Mutex<queue::QueueState>,
    /// Active ACP v2 local prompt tracking for deduplicating server user echoes.
    prompt_echo: Mutex<Option<LocalPromptEcho>>,
    /// Maps a local provisional message id to its early-echo rekeyed id until `finish_insertion`
    /// runs, so a rapid next turn replacing `prompt_echo` never strands an earlier turn's id.
    prompt_echo_aliases: Mutex<HashMap<String, String>>,
    /// Context token usage observed when a root compaction enters `"running"`,
    /// used to auto-settle stuck compactions when a later `usage_update` drops significantly.
    compaction_baseline_used: Mutex<Option<u64>>,
    timeout: Duration,
    /// The local secret-broker approval scope. Keeping this guard alive is what
    /// makes a secret reference usable for exactly this session.
    secret_session: Mutex<Option<crate::secrets::session::LocalSession>>,
    /// Active shared-service tiered permission profile (R14), stored lock-free
    /// as `AcpPermissionProfile::to_u8()`.
    permission_profile: AtomicU8,
    /// Whether this conversation may switch auto-approval (`AutoYolo`) while it
    /// runs: only an entry whose YOLO is the host's own (`AcpYolo::Client`),
    /// from the registry, never from the CLI's name.
    auto_approve_toggle: bool,
    /// True when launched in `LaunchMode::Yolo` with a non-runtime-toggleable
    /// adapter (`AcpYolo::Args`/`Mode`), so the process itself is locked to YOLO.
    permission_profile_locked: bool,
    /// Categories allowed for the rest of this session.
    grants: Mutex<access::Grants>,
    /// Out-of-directory approval cards still waiting for an answer.
    accesses: Mutex<Vec<access::PendingAccess>>,
    terminals: Mutex<terminal::Terminals>,
    /// Signalled when a terminal exits or is released.
    terminal_changed: Condvar,
    /// The environment a terminal command receives: the agent's own.
    terminal_environment: ChildEnvironment,
    /// Which machine this conversation runs on, and what the host may honestly
    /// do there (ADR-7).
    target: services::TargetKind,
    services: AcpClientServices,
    /// How this connection is carried: stdio, sshStdio, http or websocket, with
    /// the host, the authentication mode and the one failure that broke it.
    transport_status: Arc<Mutex<TransportStatus>>,
    /// The endpoint this conversation talks to, kept in memory so a reconnect
    /// can open a *new* generation. A local or SSH session has none.
    endpoint: Option<transport::EndpointLink>,
    /// The connection generation every frame and write of this session belongs
    /// to. A reconnect advances it; a frame of an older generation is dropped.
    generation: transport::Generation,
    /// Tells an endpoint connection which protocol session it now speaks, so that
    /// session's responses travel on its own stream. Replaced with each new
    /// connection generation.
    bind: Mutex<Option<transport::EndpointBind>>,
    /// The verified channel to the SSH target, when this conversation runs on
    /// one. Every target-side file and terminal operation goes through it.
    channel: Option<Arc<target::TargetChannel>>,
    /// Follow-up prompt suggestions from the latest `prompt_suggestions_update`.
    suggestions: Mutex<Vec<AcpPromptSuggestion>>,
    /// Local Git turn-level read-only checkpoints (empty for non-local/non-Git).
    checkpoints: Mutex<checkpoint::CheckpointStore>,
    /// Background worker recording post-turn checkpoint state off the turn-end critical path.
    checkpoint_after_worker: Mutex<Option<std::thread::JoinHandle<()>>>,
    /// Logout JSON-RPC method negotiated during initialize (`"logout"` or `"auth/logout"`).
    logout_method: Mutex<Option<&'static str>>,
    /// Latest root-scope cursor anchor reported by `cursor_update`.
    last_cursor: Mutex<Option<String>>,
    /// Suppressed/projected tool calls tracked by `(subagent, toolCallId)` across sparse updates.
    projected_tools: Mutex<HashMap<ProjectedToolKey, ProjectedToolState>>,
    /// Task items accumulated by adapter `PlanTaskUpsert` projections per `(subagent, plan_id)`.
    plan_tasks: Mutex<PlanTasksMap>,
    /// Active isolated subagent history loader, if one is currently running.
    subagent_loader: Mutex<Option<SubagentHistoryCapture>>,
    /// Bounded in-memory cache of lazily loaded child subagent histories.
    subagent_histories: Mutex<HashMap<String, (Vec<AcpTimelineItem>, bool)>>,
}

/// How one connection attempt starts: the version it asks for, its generation
/// and the rejection the previous attempt answered (a v1 retry only).
pub(crate) struct ConnectionStart {
    pub version: WireVersion,
    pub generation: u64,
    pub downgrade: Option<AcpDowngradeReason>,
}

/// How one attempt is carried: the live status the diagnostics view shows and,
/// for an endpoint, the plan and credential a reconnect opens a new generation
/// with. A local or SSH session has no endpoint link.
pub(crate) struct SessionTransport {
    pub status: Arc<Mutex<TransportStatus>>,
    pub endpoint: Option<transport::EndpointLink>,
    /// Binds the protocol session this transport speaks (an endpoint only).
    pub bind: Option<transport::EndpointBind>,
    /// The verified SSH target channel of this attempt, or the reason one could
    /// not be opened.
    pub channel: Option<Result<Arc<target::TargetChannel>, String>>,
}

impl SessionTransport {
    fn for_local(remote: bool, generation: u64) -> Self {
        Self { status: Arc::new(Mutex::new(TransportStatus::stdio(remote, generation))), endpoint: None, bind: None, channel: None }
    }
}

/// What one connection attempt produced, before a session owns it.
pub(crate) struct Connected {
    pub io: AcpIo,
    pub secret_session: Option<crate::secrets::session::LocalSession>,
    pub transport: SessionTransport,
}

impl Session {
    fn remote(&self) -> bool { remote_project(self.project_id.as_deref()) }

    /// The machine this conversation runs on. Client services are decided from
    /// it, never from the agent's name or the transport's shape.
    fn target(&self) -> services::TargetKind {
        self.target
    }

    fn services(&self) -> AcpClientServices {
        self.services.clone()
    }

    /// Whether this conversation's files and terminals are the ones on *this*
    /// machine. A remote target and an endpoint both answer no: a local path
    /// check would validate the wrong machine (or a machine an endpoint never
    /// named).
    fn is_local(&self) -> bool {
        self.target() == services::TargetKind::Local
    }

    /// The verified channel to the SSH target, or none when this conversation
    /// runs here or over an endpoint.
    fn channel(&self) -> Option<Arc<target::TargetChannel>> {
        self.channel.clone()
    }

    /// Record the protocol session this conversation now speaks. An endpoint
    /// connection learns it here, never by reading a frame.
    fn set_native(&self, native: Option<String>) {
        *guard(&self.native_session_id) = native.clone();
        if let Some(native_id) = native.as_deref() {
            self.on_native_session_bound_checkpoints(native_id);
        }
        let bind = self.bind.lock().unwrap_or_else(|error| error.into_inner()).clone();
        if let Some(bind) = bind {
            bind(native);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn new(
        id: String,
        spec: &AcpStart,
        fork_source: Option<AcpForkSource>,
        start: ConnectionStart,
        writer: Box<dyn Write + Send>,
        shutdown: Option<Box<dyn FnMut() + Send>>,
        secret_session: Option<crate::secrets::session::LocalSession>,
        session_transport: SessionTransport,
    ) -> Self {
        let target = spec.target();
        let ConnectionStart { version, generation, downgrade } = start;
        let fork_attachment_key = fork_source
            .as_ref()
            .and_then(|fork| fork.staging_id.as_deref())
            .or(spec.resume_native_id.as_deref());
        let staged_attachments = fork_attachment_key.map(take_fork_attachments).unwrap_or_default();
        Self {
            id,
            ssh_owner: spec.ssh_owner,
            tool_id: spec.tool_id.clone(),
            project_id: spec.project_id.clone(),
            directory: spec.directory.clone(),
            mode: spec.mode,
            state: Mutex::new("starting"),
            stopping_since: Mutex::new(None),
            force_stopped_turns: Mutex::new(std::collections::HashSet::new()),
            settled_turns: Mutex::new(std::collections::HashSet::new()),
            native_session_id: Mutex::new(None),
            resume: Mutex::new("none"),
            timeline: Mutex::new(Timeline::default()),
            permissions: Mutex::new(Vec::new()),
            plan: Mutex::new(Vec::new()),
            commands: Mutex::new(Vec::new()),
            config: Mutex::new(AcpSessionConfig::default()),
            info: Mutex::new(AcpSessionInfo::default()),
            agent: Mutex::new(AcpAgentDescriptor::default()),
            version: Mutex::new(version),
            connection: Mutex::new(AcpConnectionDescriptor::new(
                spec.protocol,
                version,
                generation,
                match target {
                    services::TargetKind::Local => "stdio",
                    services::TargetKind::Ssh => "sshStdio",
                    services::TargetKind::Endpoint => spec.endpoint.as_ref().map_or("http", |plan| plan.kind.key()),
                },
                target.key(),
                downgrade,
            )),
            environment: SessionEnvironment { initial_settings: Vec::new(), ..spec.session_environment.clone() },
            environment_support: Mutex::new(protocol::EnvironmentSupport::default()),
            children: Mutex::new(HashMap::new()),
            diagnostics: Mutex::new(Vec::new()),
            last_turn_reason: Mutex::new(""),
            end_reason: Mutex::new(""),
            seq: AtomicU64::new(0),
            silent: AtomicBool::new(spec.ssh_owner.is_some_and(|(_, attaching)| attaching)),
            opening: AtomicBool::new(false),
            order: Order::default(),
            writer: Mutex::new(Some(writer)),
            shutdown: Mutex::new(shutdown),
            requests: Mutex::new(HashMap::new()),
            next_request: AtomicU64::new(0),
            auth_error: Mutex::new(None),
            resume_target: spec.resume_native_id.clone(),
            fork_source,
            initial_prompt: Mutex::new(spec.initial_prompt.clone()),
            initial_attachments: Mutex::new(staged_attachments),
            initial_settings: Mutex::new(spec.session_environment.initial_settings.clone()),
            yolo_mode: spec.yolo_mode.clone(),
            replaying: AtomicBool::new(false),
            foreground: Mutex::new(AcpForeground::default()),
            background: Mutex::new(AcpBackground::default()),
            media: Mutex::new(media::Media::default()),
            agent_notice_codes: Mutex::new(Vec::new()),
            next_idempotency_key: Mutex::new(None),
            elicitations: Mutex::new(Vec::new()),
            url_elicitations: Mutex::new(Vec::new()),
            url_reopen: Mutex::new(Vec::new()),
            files: Mutex::new(None),
            turn: Mutex::new(None),
            queue: Mutex::new(queue::QueueState::default()),
            prompt_echo: Mutex::new(None),
            prompt_echo_aliases: Mutex::new(HashMap::new()),
            compaction_baseline_used: Mutex::new(None),
            timeout: spec.timeout,
            secret_session: Mutex::new(secret_session),
            permission_profile: AtomicU8::new(
                if spec.mode == LaunchMode::Yolo {
                    AcpPermissionProfile::AutoYolo.to_u8()
                } else {
                    AcpPermissionProfile::Manual.to_u8()
                },
            ),
            auto_approve_toggle: auto_approve_toggle(spec),
            permission_profile_locked: spec.mode == LaunchMode::Yolo && !auto_approve_toggle(spec),
            grants: Mutex::new(access::Grants::default()),
            accesses: Mutex::new(Vec::new()),
            terminals: Mutex::new(terminal::Terminals::default()),
            terminal_changed: Condvar::new(),
            terminal_environment: child_environment(spec),
            target,
            // An SSH conversation publishes the v1 file and terminal services
            // only once its target channel answered for this attempt; anything
            // less is stated as unavailable with its reason. An endpoint never
            // publishes them.
            services: match (&session_transport.channel, target) {
                (Some(Ok(_)), services::TargetKind::Ssh) => AcpClientServices::for_ssh(),
                _ => AcpClientServices::for_target(target),
            },
            channel: session_transport.channel.and_then(Result::ok),
            transport_status: session_transport.status,
            endpoint: session_transport.endpoint,
            generation: transport::Generation::new(generation),
            bind: Mutex::new(session_transport.bind),
            suggestions: Mutex::new(Vec::new()),
            checkpoints: Mutex::new(checkpoint::CheckpointStore::default()),
            checkpoint_after_worker: Mutex::new(None),
            logout_method: Mutex::new(None),
            last_cursor: Mutex::new(None),
            projected_tools: Mutex::new(HashMap::new()),
            plan_tasks: Mutex::new(HashMap::new()),
            subagent_loader: Mutex::new(None),
            subagent_histories: Mutex::new(HashMap::new()),
        }
    }

    /// Hold the session's publication order. A change that the view learns
    /// through a delta holds it from the change to the emit, and a snapshot
    /// holds it while it is read and emitted. So a snapshot contains exactly
    /// the changes whose events carry a lower seq, and events leave in seq
    /// order. Reentrant on one thread; never taken while a state lock is held,
    /// and never held across a wait for the agent or the user.
    fn order(&self) -> OrderGuard<'_> {
        self.order.lock()
    }

    /// Emit the whole conversation. The snapshot carries the seq of its own
    /// event, read under the publication order.
    fn publish(&self) {
        let _order = self.order();
        if self.silent.load(Ordering::SeqCst) || self.opening.load(Ordering::SeqCst) { return; }
        let mut snapshot = self.snapshot();
        let seq = self.next_seq();
        snapshot.seq = seq;
        emit(AcpEvent { session_id: self.id.clone(), seq, update: AcpUpdate::Snapshot { snapshot: Box::new(snapshot) } });
    }

    /// Publish only the run state (see `AcpUpdate::Status`). For changes that
    /// touch nothing of the timeline: foreground and background reports.
    fn publish_status(&self) {
        let _order = self.order();
        let state = *guard(&self.state);
        let stopping_since = if state == "stopping" { *guard(&self.stopping_since) } else { None };
        let status = AcpStatus {
            state,
            foreground: guard(&self.foreground).clone(),
            background: guard(&self.background).clone(),
            pending: self.pending_ids(),
            last_turn_reason: *guard(&self.last_turn_reason),
            end_reason: *guard(&self.end_reason),
            stopping_since,
        };
        self.emit_update(AcpUpdate::Status { status });
    }

    fn next_seq(&self) -> u64 {
        self.seq.fetch_add(1, Ordering::SeqCst) + 1
    }

    /// Stop publishing this attempt: it is replaced by a retried connection.
    fn silence(&self) {
        self.silent.store(true, Ordering::SeqCst);
    }

    /// Emit one delta. The caller that changed state for it holds `order()`
    /// across the change and this call.
    fn emit_update(&self, update: AcpUpdate) {
        let _order = self.order();
        let seq = self.next_seq();
        if !self.silent.load(Ordering::SeqCst) {
            emit(AcpEvent { session_id: self.id.clone(), seq, update });
        }
    }

    fn pending_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> =
            guard(&self.permissions).iter().map(|pending| pending.request_id.clone()).collect();
        ids.extend(self.access_pending_ids());
        ids.extend(self.elicitation_pending_ids());
        ids.extend(self.url_pending_ids());
        ids
    }

    fn emit_pending(&self) {
        let _order = self.order();
        self.emit_update(AcpUpdate::Pending { pending: self.pending_ids() });
        self.emit_queue_view_ordered();
    }

    fn publish_media(&self) {
        let _order = self.order();
        let records = guard(&self.media).states();
        self.emit_update(AcpUpdate::Media { records });
    }

    /// The whole state, read under the publication order: every change whose
    /// event has been numbered is in it, none whose event has not. Its seq is
    /// left with the outbox under that same order, so no later event is joined
    /// with one that is already in it. The outbox lock is taken last here and
    /// nothing else is ever locked while it is held.
    fn snapshot(&self) -> AcpSessionSnapshot {
        let _order = self.order();
        // One lock for both: a second guard in the literal below would wait on the first.
        let (terminals, omitted_terminal_ids) = {
            let terminals = guard(&self.terminals);
            (terminals.states(), terminals.omitted_ids())
        };
        // The timeline is read once: two guards of it in the literal below would
        // wait on each other (a temporary in a struct literal lives to the end of
        // the statement).
        let (timeline, plans) = {
            let items = guard(&self.timeline);
            (items.items().to_vec(), items.plans())
        };
        let state = *guard(&self.state);
        let stopping_since = if state == "stopping" { *guard(&self.stopping_since) } else { None };
        let pending = self.pending_ids();
        let agent = guard(&self.agent).clone();
        let queue = self.queue_view_for(agent.session_capabilities.steer, !pending.is_empty() || state == "waiting_permission");
        let seq = self.seq.load(Ordering::SeqCst);
        guard(&OUTBOX).snapshot_read(&self.id, seq);
        AcpSessionSnapshot {
            id: self.id.clone(),
            has_ssh_owner: self.ssh_owner.is_some(),
            tool_id: self.tool_id.clone(),
            project_id: self.project_id.clone(),
            directory: self.directory.display().to_string(),
            mode: self.current_mode(),
            interaction: "acp",
            state,
            native_session_id: guard(&self.native_session_id).clone(),
            resume: *guard(&self.resume),
            auth_error: guard(&self.auth_error).clone(),
            timeline,
            pending,
            grants: guard(&self.grants).list(),
            terminals,
            omitted_terminal_ids,
            plan: guard(&self.plan).clone(),
            plans,
            commands: guard(&self.commands).clone(),
            config: guard(&self.config).clone(),
            info: guard(&self.info).clone(),
            agent,
            connection: guard(&self.connection).clone(),
            foreground: guard(&self.foreground).clone(),
            background: guard(&self.background).clone(),
            media: guard(&self.media).states(),
            diagnostics: guard(&self.diagnostics).clone(),
            last_turn_reason: *guard(&self.last_turn_reason),
            end_reason: *guard(&self.end_reason),
            seq,
            // What this host may do for the agent here, and how the session is
            // carried: two statements the view shows before the user acts.
            services: self.services(),
            transport: guard(&self.transport_status).clone(),
            queue,
            suggestions: guard(&self.suggestions).clone(),
            auto_approve: self.yolo(),
            auto_approve_toggle: self.auto_approve_toggle,
            permission_profile: self.permission_profile(),
            permission_profile_locked: self.permission_profile_locked,
            stopping_since,
        }
    }

    /// Active shared-service permission profile (R14).
    pub(super) fn permission_profile(&self) -> AcpPermissionProfile {
        AcpPermissionProfile::from_u8(self.permission_profile.load(Ordering::SeqCst))
    }

    /// Whether the host approves everything without asking right now (`AutoYolo`).
    pub(super) fn yolo(&self) -> bool {
        self.permission_profile() == AcpPermissionProfile::AutoYolo
    }

    /// The mode this conversation runs in now: its launch mode, or the one the
    /// user switched to. A fork and the restore record carry it.
    fn current_mode(&self) -> LaunchMode {
        if !self.auto_approve_toggle {
            return self.mode;
        }
        if self.yolo() { LaunchMode::Yolo } else { LaunchMode::Normal }
    }

    /// The project an "always allow" rule of this conversation belongs to.
    fn rule_project_key(&self) -> String {
        permission_rules::project_key(self.project_id.as_deref(), &self.directory)
    }

    fn current_turn_id(&self) -> String {
        guard(&self.turn).as_ref().map(|turn| turn.id.clone()).unwrap_or_default()
    }

    /// The state a live session returns to: only a pending card bound to a
    /// turn (the agent's permission, access or form request) keeps it
    /// `waiting_permission`; a user-raised card without a turn never does. An
    /// active turn keeps it running, otherwise it is ready.
    fn settle_state(&self) {
        // Read and decide under the publication order: a stop that marks the
        // session stopping does so under the same order, so whichever runs
        // last sees the other's change (the turn gone, or stopping set).
        let _order = self.order();
        if self.resolve_state() {
            self.publish();
        }
    }

    /// `settle_state` for a change that touched only the run state (an agent's
    /// foreground or background report): it publishes the status, not the
    /// whole conversation.
    fn settle_status(&self) {
        let _order = self.order();
        if self.resolve_state() {
            self.publish_status();
        }
    }

    /// Decide the session's state (see `settle_state`). False when there is
    /// nothing to publish: a closed or failed session keeps its state.
    fn resolve_state(&self) -> bool {
        // A closed or failed session never comes back: a late turn result only
        // records its reason.
        if matches!(*guard(&self.state), "closed" | "failed") {
            return false;
        }
        // A session that is still being set up (or waits for a login) keeps
        // that state: a form answered meanwhile must not make it look ready.
        if matches!(*guard(&self.state), "starting" | "auth_required") {
            return true;
        }
        let previous = *guard(&self.state);
        // The user's own card (a dropped image) waits in the pending list but
        // never masks the turn: a running turn stays running (and stoppable),
        // an idle session stays ready.
        let waiting = !guard(&self.permissions).is_empty()
            || self.agent_access_waiting()
            || !guard(&self.elicitations).is_empty()
            || !guard(&self.url_elicitations).is_empty();
        let running = guard(&self.turn).is_some();
        let next = if waiting {
            "waiting_permission"
        } else if running {
            // A stop was requested but the agent has not reported its own
            // result yet: the turn is still open, so the session stays stopping
            // instead of looking running again.
            if previous == "stopping" {
                "stopping"
            } else {
                "running"
            }
        } else {
            "ready"
        };
        *guard(&self.state) = next;
        if next != "stopping" {
            *guard(&self.stopping_since) = None;
        }
        true
    }

    /// A diagnostic that reads the same every time it recurs (an update kind
    /// this host does not read) is kept once while it is still listed, so a
    /// stream of them, even interleaved, never buries the actionable lines.
    fn diagnostic_once(&self, line: &str) {
        let line = redact(line.trim_end_matches('\r'));
        let repeated = format!("{line} (×");
        if guard(&self.diagnostics).iter().any(|existing| *existing == line || existing.starts_with(&repeated)) {
            return;
        }
        self.diagnostic(&line);
    }

    fn diagnostic(&self, line: &str) {
        let line = redact(line.trim_end_matches('\r'));
        let trimmed = line.trim();
        if trimmed.is_empty() || is_benign_diagnostic_noise(trimmed) {
            return;
        }
        let mut diagnostics = guard(&self.diagnostics);
        if let Some(last) = diagnostics.last_mut() {
            if let Some(collapsed) = collapse_repeated_diagnostic(last, &line) {
                *last = collapsed;
                return;
            }
        }
        diagnostics.push(line);
        let overflow = diagnostics.len().saturating_sub(MAX_DIAGNOSTICS);
        if overflow > 0 {
            diagnostics.drain(..overflow);
        }
    }

    /// A host notice enters the timeline, so a view that mounts later still
    /// reads it in its place. `code` is the stable word the view uses; a notice
    /// the agent announced keeps `source: "agent"` so it never reads as this
    /// host's own report.
    fn notice(&self, level: &'static str, code: &'static str, text: impl Into<String>) {
        self.push_notice("host", level, code, text.into(), None);
    }

    /// One notice, from the host or from the agent, in its turn's place.
    fn push_notice(&self, source: &'static str, level: &'static str, code: &'static str, text: String, subagent: Option<&str>) -> AcpTimelineItem {
        self.push_notice_for_turn(source, level, code, text, self.current_turn_id(), subagent)
    }

    /// One notice explicitly bound to `turn_id` (used when an async reply settles
    /// after `self.turn` was already cleared by an ACP v2 `state_update`).
    fn push_notice_for_turn(&self, source: &'static str, level: &'static str, code: &'static str, text: String, turn_id: String, subagent: Option<&str>) -> AcpTimelineItem {
        self.push_notice_with_rule(source, level, code, text, turn_id, subagent, None)
    }

    /// One notice that may carry the rule it reports (`rule_allowed`).
    #[allow(clippy::too_many_arguments)]
    fn push_notice_with_rule(
        &self,
        source: &'static str,
        level: &'static str,
        code: &'static str,
        text: String,
        turn_id: String,
        subagent: Option<&str>,
        rule: Option<permission_rules::AcpRuleBasis>,
    ) -> AcpTimelineItem {
        self.push_notice_with_basis(source, level, code, text, turn_id, subagent, rule, None)
    }

    /// One notice carrying an optional saved-rule basis or tiered permission profile basis.
    #[allow(clippy::too_many_arguments)]
    fn push_notice_with_basis(
        &self,
        source: &'static str,
        level: &'static str,
        code: &'static str,
        text: String,
        turn_id: String,
        subagent: Option<&str>,
        rule: Option<permission_rules::AcpRuleBasis>,
        profile: Option<permission_profile::AcpProfileBasis>,
    ) -> AcpTimelineItem {
        let _order = self.order();
        let item = {
            let mut timeline = guard(&self.timeline);
            let id = timeline.auto_id("notice");
            let item = AcpTimelineItem::Notice(AcpNotice {
                id,
                level,
                code,
                text,
                turn_id,
                source,
                subagent: subagent.map(ToOwned::to_owned),
                rule,
                profile,
            });
            timeline.upsert(item.clone());
            item
        };
        self.emit_update(AcpUpdate::Item { item: item.clone() });
        item
    }

    /// Drop the oldest finished history once the timeline is over budget, and
    /// republish the whole conversation so every view drops the same items.
    fn trim_timeline(&self) {
        let turn = guard(&self.turn).as_ref().map(|turn| turn.id.clone());
        let trimmed = guard(&self.timeline).trim(turn.as_deref());
        if trimmed {
            // A dropped terminal record only matters while a card names it.
            let named: std::collections::HashSet<String> = guard(&self.timeline)
                .items()
                .iter()
                .filter_map(|item| match item {
                    AcpTimelineItem::Tool(call) => Some(call),
                    _ => None,
                })
                .flat_map(|call| call.content.iter())
                .filter_map(|content| match content {
                    AcpToolContent::Terminal { terminal_id } => Some(terminal_id.clone()),
                    _ => None,
                })
                .collect();
            guard(&self.terminals).retain_omitted(|id| named.contains(id));
            self.publish();
        }
    }

    fn write_value(&self, value: &Value) -> Result<(), String> {
        self.write_for_turn(value, None)
    }

    fn write_for_turn(&self, value: &Value, expected: Option<&str>) -> Result<(), String> {
        let mut frame = serde_json::to_vec(value).map_err(|error| format!("无法编码协议帧：{error}"))?;
        if self.ssh_owner.is_some() && frame.len() > MAX_HOSTED_FRAME_BYTES {
            return Err("ACP 消息超过远端会话的 32 MiB 上限，请减少附件后重试".into());
        }
        frame.push(b'\n');
        // Access and elicitation register under turn -> writer. Never wait for
        // a blocked pipe while holding turn. Revalidate after any contention.
        let mut writer = if let Some(id) = expected {
            loop {
                let turn = guard(&self.turn);
                if !turn.as_ref().is_some_and(|turn| turn.id == id) {
                    return Err("当前轮次已变化，请重新选择发送方式".into());
                }
                match self.writer.try_lock() {
                    Ok(writer) => break writer,
                    Err(std::sync::TryLockError::Poisoned(error)) => break error.into_inner(),
                    Err(std::sync::TryLockError::WouldBlock) => {
                        drop(turn);
                        drop(guard(&self.writer));
                    }
                }
            }
        } else {
            guard(&self.writer)
        };
        let Some(writer) = writer.as_mut() else {
            return Err("会话已结束，无法继续对话".into());
        };
        writer
            .write_all(&frame)
            .and_then(|()| writer.flush())
            .map_err(|error| format!("无法写入 ACP 协议：{error}"))
    }

    /// Register and write one request. The frame is on the wire when this
    /// returns, so a later notification (a stop, a second turn) can never be
    /// observed before the request it belongs to.
    fn send_request(
        &self,
        method: &str,
        params: Value,
    ) -> Result<(u64, std::sync::mpsc::Receiver<Result<Value, RpcError>>), String> {
        self.send_request_for_turn(method, params, None)
    }

    fn send_request_for_turn(
        &self,
        method: &str,
        params: Value,
        target: Option<&str>,
    ) -> Result<(u64, std::sync::mpsc::Receiver<Result<Value, RpcError>>), String> {
        let id = self.next_request.fetch_add(1, Ordering::SeqCst) + 1;
        let (sender, receiver) = std::sync::mpsc::channel();
        guard(&self.requests).insert(id, Waiting { method: method.to_owned(), sender });
        let frame = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        if let Err(error) = self.write_for_turn(&frame, target) {
            guard(&self.requests).remove(&id);
            return Err(error);
        }
        Ok((id, receiver))
    }

    /// One request with the configured deadline. A prompt turn does not use
    /// this: it has no deadline of its own.
    fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        self.request_raw(method, params, self.timeout).map_err(|error| error.message)
    }

    /// One request with an explicit deadline, keeping the agent's error code.
    fn request_raw(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, RpcError> {
        self.request_for_turn(method, params, timeout, None)
    }

    fn request_for_turn(&self, method: &str, params: Value, timeout: Duration, target: Option<&str>) -> Result<Value, RpcError> {
        let (id, receiver) = self.send_request_for_turn(method, params, target).map_err(RpcError::local)?;
        let context = if self.remote() { crate::remote::operations::current() } else { None };
        let deadline = Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let wait = if let Some(ctx) = &context {
                if let Err(error) = ctx.check() {
                    guard(&self.requests).remove(&id);
                    return Err(RpcError::local(error.to_string()));
                }
                remaining.min(Duration::from_millis(100))
            } else { remaining };
            match receiver.recv_timeout(wait) {
                Ok(result) => return result,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) if Instant::now() < deadline => continue,
                Err(_) => {
                    guard(&self.requests).remove(&id);
                    return Err(RpcError::local(format!("等待 agent 回应 {method} 超时，请确认该 CLI 支持 ACP")));
                }
            }
        }
    }

    fn resolve_response(&self, id: u64, mut result: Result<Value, RpcError>) {
        let waiting = guard(&self.requests).remove(&id);
        if let Some(waiting) = waiting {
            // Apply owner queue replies in wire order, before the caller or
            // a later notification can report a different queue.
            if self.ssh_owner.is_some() && matches!(waiting.method.as_str(), "_cliora/queue" | "_cliora/live") {
                if let Ok(payload) = &mut result {
                    if let Some(queue) = payload.get_mut("queue") {
                        if let Err(error) = self.remote_queue_report(queue.take()) {
                            result = Err(RpcError::local(error));
                        }
                    } else if waiting.method == "_cliora/queue" {
                        result = Err(RpcError::local("远端会话内核返回的队列无法读取"));
                    }
                }
            }
            let _ = waiting.sender.send(result);
        }
    }

    /// Withdraw one request this client sent (`$/cancel_request`). The agent is
    /// told the numeric id it received, and the waiting caller is unblocked with
    /// a cancellation instead of waiting for the deadline. A request that
    /// already finished — or never existed — is refused, so a late press cannot
    /// cancel somebody else's work.
    fn cancel_outgoing(&self, request_id: &Value) -> Result<(), String> {
        let number = normalize_request_id(request_id).ok_or("请求编号无效")?;
        if !guard(&self.requests).contains_key(&number) {
            return Err("该请求已结束或不存在".into());
        }
        self.write_value(&json!({
            "jsonrpc": "2.0",
            "method": "$/cancel_request",
            "params": { "requestId": number },
        }))?;
        self.resolve_response(
            number,
            Err(RpcError { code: Some(REQUEST_CANCELLED_CODE), message: "请求已取消".into(), reply: false, data: None }),
        );
        Ok(())
    }

    /// The requests this client is still waiting on, oldest first. A caller that
    /// wants to withdraw one (a history list, a long read) reads its id here and
    /// passes it back to `cancel_outgoing`.
    fn outgoing(&self) -> Vec<AcpOutgoingRequest> {
        let mut list: Vec<AcpOutgoingRequest> = guard(&self.requests)
            .iter()
            .map(|(id, waiting)| AcpOutgoingRequest { id: *id, method: waiting.method.clone() })
            .collect();
        list.sort_by_key(|request| request.id);
        list
    }

    /// One frame of the connection generation it belongs to. A frame that
    /// arrives from a generation this session no longer runs (a reconnected
    /// endpoint, a late read of a previous stream) is dropped without touching
    /// the state: it is not a duplicate to be merged, it is a different
    /// connection's traffic.
    fn handle_frame(self: &Arc<Self>, generation: u64, line: &[u8]) {
        if generation != self.generation.current() {
            self.diagnostic("已丢弃上一个连接世代的协议帧");
            return;
        }
        self.handle_line(line);
    }

    fn handle_line(self: &Arc<Self>, line: &[u8]) {
        let text = match std::str::from_utf8(line) {
            Ok(text) => text.trim(),
            Err(_) => {
                self.diagnostic("协议行不是有效 UTF-8，已忽略");
                return;
            }
        };
        if text.is_empty() {
            return;
        }
        let mut value: Value = match serde_json::from_str(text) {
            Ok(value) => value,
            Err(_) => {
                self.diagnostic("协议行不是 JSON，已忽略");
                return;
            }
        };
        if let Some(id) = value.get("id") {
            if value.get("method").is_none() {
                let Some(number) = id.as_u64() else { return };
                if let Some(error) = value.get("error") {
                    let message = error
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("agent 拒绝了该请求");
                    let code = error.get("code").and_then(Value::as_i64);
                    let data = error.get("data").cloned().filter(|value| !value.is_null());
                    self.resolve_response(number, Err(RpcError { code, message: redact(message), reply: true, data }));
                } else {
                    self.resolve_response(number, Ok(value["result"].take()));
                }
                return;
            }
            let method = value.get("method").and_then(Value::as_str).unwrap_or_default().to_owned();
            let id = value["id"].take();
            let params = value.get_mut("params").map(Value::take).unwrap_or(Value::Null);
            self.handle_request(&method, id, params);
            return;
        }
        let method = value.get("method").and_then(Value::as_str).unwrap_or_default().to_owned();
        let params = value.get_mut("params").map(Value::take).unwrap_or(Value::Null);
        self.handle_notification(&method, params);
    }

    /// The session a frame names: the conversation, a registered child, or a
    /// session this connection never showed. Before the conversation's own id
    /// is known every frame is the conversation's.
    fn scope_of(&self, params: &Value) -> Scope {
        let Some(sent) = params.get("sessionId").and_then(Value::as_str) else {
            return Scope::Root;
        };
        let native = guard(&self.native_session_id).clone();
        if native.as_deref() == Some(sent) {
            return Scope::Root;
        }
        if guard(&self.children).contains_key(sent) {
            return Scope::Child(sent.to_owned());
        }
        if native.is_none() {
            Scope::Root
        } else {
            Scope::Foreign
        }
    }

    fn handle_request(self: &Arc<Self>, method: &str, id: Value, params: Value) {
        if let Some(sent) = params.get("sessionId").and_then(Value::as_str) {
            let is_loading_child = {
                let native = guard(&self.native_session_id);
                let loader = guard(&self.subagent_loader);
                native.as_deref() != Some(sent)
                    && loader.as_ref().is_some_and(|cap| cap.child_session_id == sent)
            };
            if is_loading_child {
                match method {
                    "session/request_permission" => {
                        let _ = self.answer_permission(&id, json!({ "outcome": "cancelled" }));
                    }
                    "elicitation/create" => {
                        self.answer_result(&id, json!({ "action": "cancel" }));
                    }
                    _ => {
                        self.answer_error(&id, -32601, "子会话历史回放为只读模式");
                    }
                }
                return;
            }
        }
        match method {
            "session/request_permission" => self.open_permission(id, params),
            "elicitation/create" => {
                // The two modes are validated and registered separately: a url
                // request never becomes a form, and each keeps its own pending.
                if params.get("mode").and_then(Value::as_str) == Some("url") {
                    self.open_url_elicitation(id, params);
                } else {
                    self.open_elicitation(id, params);
                }
            }
            // Some agents send the completion as a request: it is the same
            // completion, acknowledged with an empty result.
            "elicitation/complete" => {
                self.complete_url_elicitation(&params);
                self.answer_result(&id, json!({}));
            }
            "fs/read_text_file" | "fs/write_text_file" | "terminal/create" | "terminal/output"
            | "terminal/wait_for_exit" | "terminal/kill" | "terminal/release" => self.serve_client(method, id, params),
            // Only advertised capabilities are served; anything else is refused
            // explicitly instead of left hanging.
            _ => {
                let _ = self.write_value(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32601, "message": "客户端未提供该能力" },
                }));
                self.diagnostic(&format!("agent 请求了未声明的客户端能力：{method}"));
            }
        }
    }

    /// Serve one file-system or terminal request on its own worker: an
    /// approval card or a wait for exit must never stall the protocol reader.
    /// Each request is answered exactly once, with its result or an error.
    fn serve_client(self: &Arc<Self>, method: &str, id: Value, params: Value) {
        if let Some(reason) = self.services().refuse() {
            self.answer_error(&id, -32601, &reason);
            return;
        }
        let subagent = match self.scope_of(&params) {
            Scope::Root => None,
            Scope::Child(child) => Some(child),
            Scope::Foreign => {
                self.answer_error(&id, -32602, "该请求不属于本会话");
                self.diagnostic(&format!("收到其他会话的客户端请求：{method}"));
                return;
            }
        };
        let session = Arc::clone(self);
        let method = method.to_owned();
        let rpc_id = id.clone();
        std::thread::spawn(move || {
            let child = subagent.as_deref();
            let result = match method.as_str() {
                "fs/read_text_file" => session.read_text_file(child, &params, Some(&rpc_id)),
                "fs/write_text_file" => session.write_text_file(child, &params, Some(&rpc_id)),
                "terminal/create" => session.create_terminal(child, &params, Some(&rpc_id)),
                "terminal/output" => session.terminal_output(&params),
                "terminal/wait_for_exit" => session.wait_for_exit(&params),
                "terminal/kill" => params
                    .get("terminalId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "缺少参数 terminalId".to_string())
                    .and_then(|terminal| session.kill_terminal(terminal))
                    .map(|()| json!({})),
                "terminal/release" => params
                    .get("terminalId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "缺少参数 terminalId".to_string())
                    .and_then(|terminal| session.release_terminal(terminal))
                    .map(|()| json!({})),
                _ => Err("客户端未提供该能力".to_string()),
            };
            match result {
                Ok(value) => session.answer_result(&id, value),
                Err(error) => session.answer_error(&id, -32603, &error),
            }
        });
    }

    fn answer_permission(&self, id: &Value, outcome: Value) -> Result<(), String> {
        self.write_value(&json!({ "jsonrpc": "2.0", "id": id, "result": { "outcome": outcome } }))
    }

    fn open_permission(&self, id: Value, params: Value) {
        let cancelled_outcome = json!({ "outcome": "cancelled" });
        let subagent = match self.scope_of(&params) {
            Scope::Root => None,
            Scope::Child(child) => Some(child),
            Scope::Foreign => {
                let _ = self.answer_permission(&id, cancelled_outcome);
                self.diagnostic("收到其他会话的授权请求，已取消");
                return;
            }
        };
        let request_id = id.to_string();
        let (turn_id, cancelled) = {
            let turn = guard(&self.turn);
            (
                turn.as_ref().map(|turn| turn.id.clone()).unwrap_or_default(),
                turn.as_ref().is_some_and(|turn| turn.cancel_requested),
            )
        };
        let options: Vec<AcpPermissionOption> = params
            .get("options")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| {
                        Some(AcpPermissionOption {
                            option_id: item.get("optionId").and_then(Value::as_str)?.to_owned(),
                            name: item.get("name").and_then(Value::as_str).unwrap_or("选项").to_owned(),
                            // ACP requires a kind on every option. A missing one is
                            // never guessed as an allow kind: anything that picks
                            // options by kind (YOLO) must not approve it.
                            kind: item
                                .get("kind")
                                .and_then(Value::as_str)
                                .unwrap_or(UNKNOWN_PERMISSION_KIND)
                                .to_owned(),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        // A card asked for by a turn the user already stopped is withdrawn as
        // soon as it arrives: it must never appear under a stopped turn.
        if cancelled {
            let _ = self.answer_permission(&id, cancelled_outcome);
            self.notice("warning", "permission_cancelled", "本轮已停止，新的授权请求已取消");
            return;
        }
        // A request that arrives while history is replaying belongs to that
        // history: it was answerable when it happened, never now.
        if self.replaying.load(Ordering::SeqCst) {
            let _ = self.answer_permission(&id, cancelled_outcome);
            self.diagnostic("回放中的授权请求不可再答，已取消");
            return;
        }
        // The conversation's own request needs a live turn. A child's request
        // is accepted without one, because a child keeps working independently
        // after its parent's turn ends; its pending lifecycle is tied to the
        // child session itself (until answered, child terminal state, explicit
        // stop, or session close), never cancelled by the parent's finish_turn.
        if options.is_empty() || (turn_id.is_empty() && subagent.is_none()) {
            let _ = self.answer_permission(&id, cancelled_outcome);
            self.notice("warning", "permission_orphaned", "该授权请求不对应进行中的轮次，已取消");
            return;
        }
        let mut tool = params.get("toolCall").cloned().unwrap_or_else(|| json!({}));
        if !tool.is_object() {
            tool = json!({});
        }
        if tool.get("toolCallId").and_then(Value::as_str).is_none() {
            tool["toolCallId"] = Value::String(format!("permission-{request_id}"));
        }
        // v2 states the title, the description and the object the request is
        // about at the top level. They are applied to that tool or terminal
        // first, so the card shows one object with one title rather than a
        // second, unlabelled row.
        apply_permission_subject(&mut tool, &params);
        // YOLO picks an allow-once option at once and records the decision.
        // A request without one (only allow-always, only rejections) still
        // reaches the user: an "always" rule could outlive this session.
        let user_question = crate::adapters::Registry::builtins().get(&self.tool_id)
            .is_some_and(|adapter| adapter.acp_user_question(&tool));
        if user_question {
            // The title and wire options already carry everything the user needs.
            if let Some(call) = tool.as_object_mut() { call.remove("rawInput"); }
        }
        let allow_once = Self::yolo_option(&options).cloned();
        let project_key = self.rule_project_key();
        // The rule this request could be covered by: only a request with one
        // allow-once option whose project/agent and scope read reliably (never
        // a question, and never an endpoint conversation without a project key).
        let has_rule_scope = !project_key.trim().is_empty() && !self.tool_id.trim().is_empty();
        let scope = (has_rule_scope && !user_question && allow_once.is_some())
            .then(|| permission_rules::scope(&tool))
            .flatten();
        let rule_candidate = scope.as_ref().and_then(permission_rules::candidate);
        let profile = self.permission_profile();
        if let Some(option) = allow_once.clone() {
            if let permission_profile::ProfileDecision::Allow(basis) =
                permission_profile::evaluate(profile, &tool, &self.directory, user_question)
            {
                let call = {
                    let _order = self.order();
                    let mut timeline = guard(&self.timeline);
                    let call = timeline
                        .upsert_tool(subagent.as_deref(), &turn_id, &tool, "工具调用")
                        .and_then(|call| timeline.set_tool_auto_allowed(&call.id, Some(basis.clone())));
                    if let Some(call) = &call {
                        self.emit_update(AcpUpdate::Tool { call: call.clone() });
                    }
                    call
                };
                let _ = self.answer_permission(&id, json!({ "outcome": "selected", "optionId": option.option_id }));
                let title = call.map(|call| call.title).unwrap_or_else(|| "工具调用".to_owned());
                let code = if profile == AcpPermissionProfile::AutoYolo {
                    "yolo_allowed"
                } else {
                    "profile_allowed"
                };
                self.push_notice_with_basis(
                    "host",
                    "info",
                    code,
                    format!("已自动允许：{title}（{}）", option.name),
                    self.current_turn_id(),
                    subagent.as_deref(),
                    None,
                    Some(basis),
                );
                return;
            }
        }
        // A saved "always allow" rule of this project and agent answers the
        // request with its allow-once option and leaves the rule as the reason.
        // Read from the database each time, so a deleted rule stops at once.
        // Prompt Secrets requests never produce a scope and never match a rule.
        if let (Some(option), Some(scope)) = (allow_once.as_ref(), scope.as_ref()) {
            if let Some(rule) = permission_rules::lookup(&project_key, &self.tool_id, scope) {
                let call = {
                    let _order = self.order();
                    let call = guard(&self.timeline).upsert_tool(subagent.as_deref(), &turn_id, &tool, "工具调用");
                    if let Some(call) = &call {
                        self.emit_update(AcpUpdate::Tool { call: call.clone() });
                    }
                    call
                };
                let _ = self.answer_permission(&id, json!({ "outcome": "selected", "optionId": option.option_id }));
                let title = call.map(|call| call.title).unwrap_or_else(|| "工具调用".to_owned());
                self.push_notice_with_rule(
                    "host",
                    "info",
                    "rule_allowed",
                    format!("已自动允许：{title}（{}）", option.name),
                    self.current_turn_id(),
                    None,
                    Some(permission_rules::AcpRuleBasis::from(&rule)),
                );
                return;
            }
        }
        let order = self.order();
        let description = params
            .get("description")
            .and_then(Value::as_str)
            .or_else(|| params.get("subject").and_then(|subject| subject.get("description")).and_then(Value::as_str))
            .map(|text| timeline::cap(text, timeline::MAX_MESSAGE_CHARS).0);
        let subject = permission_subject(&params);
        let call = {
            let mut timeline = guard(&self.timeline);
            timeline
                .upsert_tool(subagent.as_deref(), &turn_id, &tool, "工具调用需要授权")
                .and_then(|call| {
                    timeline.set_permission(
                        &call.id,
                        Some(AcpPermissionRequest {
                            user_question,
                            request_id: request_id.clone(),
                            turn_id: turn_id.clone(),
                            options: options.clone(),
                            description: description.clone(),
                            subject: subject.clone(),
                            rule_candidate: rule_candidate.clone(),
                        }),
                    )
                })
        };
        let Some(call) = call else {
            drop(order);
            let _ = self.answer_permission(&id, cancelled_outcome);
            self.diagnostic("授权请求缺少工具调用，已取消");
            return;
        };
        guard(&self.permissions).push(PendingPermission {
            id,
            request_id,
            item_id: call.id.clone(),
            turn_id,
            subagent,
            options,
            rule_candidate,
        });
        self.emit_update(AcpUpdate::Tool { call });
        self.emit_pending();
        drop(order);
        self.settle_status();
    }

    /// Answer a request the user no longer can, and take its card off the
    /// tool call. The caller publishes the new pending set.
    /// Take the pending permission cards `matches` selects and detach each from
    /// its tool in one publication step, so no snapshot ever shows a card gone
    /// from the panel yet still on its tool; then answer each one `cancelled`.
    /// Returns whether any card was withdrawn.
    fn withdraw_permissions(&self, matches: impl Fn(&PendingPermission) -> bool) -> bool {
        let dropped: Vec<PendingPermission> = {
            let _order = self.order();
            let dropped: Vec<PendingPermission> = {
                let mut permissions = guard(&self.permissions);
                let (dropped, kept) = std::mem::take(&mut *permissions).into_iter().partition(|pending| matches(pending));
                *permissions = kept;
                dropped
            };
            for pending in &dropped {
                let call = guard(&self.timeline).finish_permission(&pending.item_id, None);
                if let Some(call) = call {
                    self.emit_update(AcpUpdate::Tool { call });
                }
            }
            dropped
        };
        for pending in &dropped {
            let _ = self.answer_permission(&pending.id, json!({ "outcome": "cancelled" }));
        }
        !dropped.is_empty()
    }

    fn handle_notification(&self, method: &str, params: Value) {
        match method {
            "_cliora/diagnostic" if self.ssh_owner.is_some() => {
                if let Some(text) = params["text"].as_str() { self.diagnostic(&redact(text)); }
            }
            "_cliora/queue" if self.ssh_owner.is_some() => {
                if let Err(error) = self.remote_queue_report(params) {
                    self.diagnostic(&error);
                }
            }
            // A turn the kernel started (a queued prompt, or one still running
            // when this desktop attached). A turn this host started is its own.
            "_cliora/turn" if self.ssh_owner.is_some() => {
                if params["running"] == true {
                    let opened_turn_id = {
                        let mut turn = guard(&self.turn);
                        if turn.is_some() { return; }
                        let id = format!("turn-{}", self.next_seq());
                        *turn = Some(Turn {
                            id: id.clone(),
                            phase: TurnPhase::Sent,
                            cancel_requested: false,
                            ended_while_sending: None,
                            prompt_request_id: None,
                            force_stopping: false,
                        });
                        id
                    };
                    let adopted = guard(&self.timeline).adopt_trailing_empty_turn(&opened_turn_id);
                    if adopted {
                        self.publish();
                    }
                    self.settle_status();
                } else if let Some(id) = {
                    let turn = guard(&self.turn);
                    turn.as_ref().filter(|turn| !turn.force_stopping).map(|turn| turn.id.clone())
                } {
                    self.finish_turn(&id, stop_reason(params["stopReason"].as_str()));
                }
            }
            "session/update" => self.apply_update(params),
            "elicitation/complete" => self.complete_url_elicitation(&params),
            "$/cancel_request" => self.cancel_client_request(&params),
            "auth/status_update" | "_auth/status_update" => self.apply_auth_status_update(&params),
            "$/progress" | "notifications/progress" | "session/status_update" => {}
            _ => {
                let projection = crate::adapters::Registry::builtins()
                    .get(&self.tool_id)
                    .and_then(|adapter| adapter.acp_normalize_notification(method, &params));
                if let Some(projection) = projection {
                    let _order = self.order();
                    self.apply_adapter_projection(projection, None, None);
                } else {
                    self.diagnostic(&format!("未处理的通知：{method}"));
                }
            }
        }
    }

    /// Standard and vendor-prefixed authentication status notifications
    /// (`auth/status_update`, `_auth/status_update`). Settles an open login wall
    /// when the agent reports authentication succeeded, and logs only genuine
    /// error messages rather than flooding diagnostics with "unhandled".
    fn apply_auth_status_update(&self, params: &Value) {
        let status = params
            .get("status")
            .or_else(|| params.get("state"))
            .and_then(Value::as_str)
            .map(str::to_ascii_lowercase)
            .unwrap_or_default();
        let authenticated = params.get("authenticated").and_then(Value::as_bool);
        let detail = params
            .get("error")
            .and_then(|value| value.as_str().or_else(|| value.get("message").and_then(Value::as_str)))
            .or_else(|| params.get("message").and_then(Value::as_str))
            .map(str::trim)
            .filter(|text| !text.is_empty());

        if authenticated == Some(true) || matches!(status.as_str(), "authenticated" | "ready" | "ok" | "logged_in") {
            let needs_auth = *guard(&self.state) == "auth_required";
            if needs_auth {
                *guard(&self.auth_error) = None;
                self.publish();
            }
            return;
        }
        if let Some(detail) = detail {
            if authenticated == Some(false) || matches!(status.as_str(), "error" | "failed" | "expired" | "unauthenticated") {
                self.diagnostic(&format!("认证状态更新：{detail}"));
            }
        }
    }

    /// The agent withdrew one of its own pending requests (`$/cancel_request`).
    /// Only that request is settled — the other cards of the same turn and of
    /// the same category stay answerable — and the agent receives the cancel its
    /// own request expects.
    fn cancel_client_request(&self, params: &Value) {
        let Some(requested) = params.get("requestId") else {
            self.diagnostic("取消请求缺少 requestId，已忽略");
            return;
        };
        // Permission cards: the JSON-RPC id is the card's id.
        let mut settled = self.withdraw_permissions(|pending| same_request_id(&pending.id, requested));
        // Forms: the JSON-RPC id is kept with the pending form.
        let form = {
            let mut forms = guard(&self.elicitations);
            forms.iter().position(|form| same_request_id(&form.id, requested)).map(|index| forms.remove(index))
        };
        if let Some(pending) = form {
            let _ = self.write_value(&json!({ "jsonrpc": "2.0", "id": pending.id, "result": { "action": "cancel" } }));
            self.settle_form(&pending.item_id, "cancelled");
            settled = true;
        }
        if self.cancel_url_request(requested) {
            settled = true;
        }
        if self.cancel_access_request(requested) {
            settled = true;
        }
        if settled {
            self.emit_pending();
            self.settle_status();
            self.diagnostic("agent 撤回了它自己的一个待答请求");
        } else {
            self.diagnostic("取消请求指向已结束或不存在的请求，已忽略");
        }
    }

    fn apply_update(&self, params: Value) {
        if self.capture_subagent_history_update(&params) {
            return;
        }
        let subagent = match self.scope_of(&params) {
            Scope::Root => None,
            Scope::Child(child) => Some(child),
            Scope::Foreign => {
                self.diagnostic("收到其他会话的更新，已忽略");
                return;
            }
        };
        let update = params.get("update").cloned().unwrap_or(Value::Null);
        let kind = update.get("sessionUpdate").and_then(Value::as_str).unwrap_or_default();
        let child = subagent.as_deref();
        // Every session update changes state and emits its delta under the
        // publication order, so a snapshot read meanwhile never holds a change
        // whose event comes after it. Nothing here waits for anyone.
        let _order = self.order();
        match kind {
            "agent_message_chunk" => self.append_chunk("agent", &update, child),
            "agent_thought_chunk" => self.append_chunk("thought", &update, child),
            "user_message_chunk" => {
                self.append_chunk("user", &update, child);
                self.observe_adapter_update(kind, &update, child);
            }
            "user_message" => {
                self.user_message(&update, child);
                self.observe_adapter_update(kind, &update, child);
            }
            "session_message_chunk" => {
                self.append_chunk("session", &update, child);
                self.observe_adapter_update(kind, &update, child);
            }
            "session_message" => {
                self.session_message(&update, child);
                self.observe_adapter_update(kind, &update, child);
            }
            // Whole-message forms: the content replaces what the message held.
            "agent_message" => self.whole_message("agent", &update, child),
            "agent_thought" => self.whole_message("thought", &update, child),
            "tool_call" | "tool_call_update" => self.upsert_tool(&update, child),
            "tool_call_content_chunk" => self.append_tool_content(&update, child),
            // The v2 foreground: the only signal that settles a v2 turn.
            "state_update" => self.apply_state_update(&update, child),
            // The replay ended. It ends the replay only: no turn end, no idle.
            // A child session's replay_complete must never close root replay.
            "replay_complete" => {
                if child.is_none() {
                    self.replay_complete();
                }
            }
            "subagent_update" | "subagent_spawned" | "subagent_state_update" => {
                self.register_subagent(&update, child)
            }
            "plan_update" | "plan_removed" | "compaction_update" | "compaction_summary_chunk" => {
                self.apply_plan_or_compaction(kind, &update, child)
            }
            "notice" => {
                self.apply_agent_notice(&update, child);
                self.observe_adapter_update(kind, &update, child);
            }
            // v2 display terminals: shown, never executed here.
            "terminal_update" | "terminal_output_chunk" => self.apply_display_terminal(kind, &update, child),
            // A child's own plan, commands, settings, title, usage and prompt
            // suggestions describe the child, not this conversation; its
            // commands and suggestions must never be offered as input.
            "plan" | "available_commands_update" | "current_mode_update" | "config_option_update"
            | "session_info_update" | "usage_update" | "prompt_suggestions_update"
                if child.is_some() => self.apply_child_update(kind, &update, child),
            "plan" => {
                // A v1 plan has no id: it replaces the one plan of its session,
                // in place, and its entries are what the legacy field carries.
                self.apply_plan_or_compaction("plan", &update, child);
            }
            "available_commands_update" => {
                let commands = capabilities::parse_commands(&update);
                *guard(&self.commands) = commands.clone();
                self.emit_update(AcpUpdate::Commands { commands });
            }
            "current_mode_update" => {
                let Some(current) = update.get("currentModeId").and_then(Value::as_str) else {
                    self.diagnostic("模式更新缺少模式编号，已忽略");
                    return;
                };
                let config = {
                    let mut config = guard(&self.config);
                    match config.modes.as_mut() {
                        Some(modes) => modes.current_mode_id = current.to_owned(),
                        None => {
                            config.modes = Some(AcpModes {
                                current_mode_id: current.to_owned(),
                                available_modes: Vec::new(),
                            })
                        }
                    }
                    config.clone()
                };
                self.emit_update(AcpUpdate::Config { config });
            }
            "config_option_update" => {
                let value = update.get("configOptions").unwrap_or(&Value::Null);
                let diagnostics = {
                    let _order = self.order();
                    let (options, diagnostics) = match self.version() {
                        WireVersion::V1 => (protocol::v1::config_options(value), Vec::new()),
                        WireVersion::V2 => protocol::v2::config_options(value),
                    };
                    guard(&self.config).options = options;
                    diagnostics
                };
                for line in diagnostics {
                    self.diagnostic(&line);
                }
                let config = guard(&self.config).clone();
                self.emit_update(AcpUpdate::Config { config });
            }
            "session_info_update" => {
                let info = {
                    let mut info = guard(&self.info);
                    capabilities::apply_session_info(&mut info, &update);
                    info.clone()
                };
                self.emit_update(AcpUpdate::Info { info });
            }
            "usage_update" => {
                let Some(mut usage) = capabilities::parse_usage(&update) else {
                    self.diagnostic("用量更新缺少字段，已忽略");
                    return;
                };
                let extra_meta = crate::adapters::Registry::builtins()
                    .get(&self.tool_id)
                    .and_then(|adapter| adapter.acp_extract_usage_meta(&update));
                usage.meta = capabilities::merge_usage_meta(usage.meta, extra_meta);
                let (info, prev_used) = {
                    let mut info = guard(&self.info);
                    let prev_used = info.usage.as_ref().map(|prev| prev.used);
                    info.usage = Some(usage.clone());
                    (info.clone(), prev_used)
                };
                self.emit_update(AcpUpdate::Info { info });
                if guard(&self.timeline).has_running_compaction(None) {
                    let should_settle = {
                        let mut baseline = guard(&self.compaction_baseline_used);
                        let reference = baseline.or(prev_used);
                        if let Some(base) = reference {
                            if base > 0 && usage.used.saturating_mul(100) <= base.saturating_mul(80) {
                                *baseline = None;
                                true
                            } else {
                                *baseline = Some(base.max(usage.used));
                                false
                            }
                        } else {
                            *baseline = Some(usage.used);
                            false
                        }
                    };
                    if should_settle {
                        self.settle_running_compactions(None, "completed");
                    }
                }
            }
            "background_update" | "background_tasks_update" => {
                self.apply_background(&update);
                self.publish_status();
            }
            "session_title_update" | "title_update" => {
                if let Some(title) = update.get("title").and_then(Value::as_str).map(str::trim).filter(|title| !title.is_empty()) {
                    let info = {
                        let mut info = guard(&self.info);
                        info.title = Some(timeline::cap(title, 200).0);
                        info.clone()
                    };
                    self.emit_update(AcpUpdate::Info { info });
                }
            }
            "current_model_update" => {
                if let Some(model_id) = update
                    .get("currentModelId")
                    .or_else(|| update.get("modelId"))
                    .and_then(Value::as_str)
                    .filter(|id| !id.is_empty())
                {
                    let config = {
                        let mut config = guard(&self.config);
                        if let Some(models) = config.models.as_mut() {
                            models.current_model_id = model_id.to_owned();
                        }
                        config.clone()
                    };
                    self.emit_update(AcpUpdate::Config { config });
                }
            }
            "prompt_suggestions_update" => {
                let suggestions = capabilities::parse_prompt_suggestions(&update);
                *guard(&self.suggestions) = suggestions.clone();
                self.emit_update(AcpUpdate::Suggestions { suggestions });
            }
            "cursor_update" => {
                if child.is_none() {
                    self.apply_cursor_update(&update);
                }
            }
            "vcs_state_changed" | "heartbeat" | "ping" => {}
            other if other.starts_with('_') => {}
            other => {
                let projection = crate::adapters::Registry::builtins()
                    .get(&self.tool_id)
                    .and_then(|adapter| adapter.acp_normalize_notification(other, &update));
                if let Some(projection) = projection {
                    self.apply_adapter_projection(projection, child, None);
                } else {
                    self.diagnostic_once(&format!("未处理的会话更新：{other}"));
                }
            }
        }
    }

    /// In ACP v2 active turns, merge a server `user_message_chunk` echo into
    /// the local user message inserted by `begin_turn` instead of duplicating
    /// the user bubble or doubling its text. History replays (`replaying=true`)
    /// and child sessions never enter this path.
    fn try_merge_user_echo(
        &self,
        update: &Value,
        raw_text: &str,
        inbound: &[(&'static str, String, Option<String>)],
    ) -> bool {
        let capped_msg_id = update
            .get("messageId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .map(|id| timeline::cap(id, 200).0);
        let msg_id = capped_msg_id.as_deref();
        let content_type = update
            .get("content")
            .and_then(|block| block.get("type"))
            .and_then(Value::as_str);
        let active_turn_id = self.current_turn_id();
        let rekey_plan: Option<(String, String)> = {
            let mut slot = guard(&self.prompt_echo);
            let Some(echo) = slot.as_mut() else {
                return false;
            };
            if active_turn_id != echo.turn_id && echo.insertion_settled {
                return false;
            }
            let same_confirmed = msg_id.is_some_and(|id| {
                echo.confirmed_id.as_deref() == Some(id) || echo.current_id.as_str() == id
            });
            let same_echo_id = msg_id.is_some_and(|id| echo.echo_id.as_deref() == Some(id));
            let id_eligible_for_attachment = same_confirmed
                || same_echo_id
                || msg_id.is_none()
                || echo.confirmed_id.is_none()
                || (active_turn_id == echo.turn_id && echo.echo_id.is_none());

            let matched = if !inbound.is_empty() {
                if id_eligible_for_attachment {
                    let mut consumed = false;
                    for (kind, _, _) in inbound {
                        match *kind {
                            "image" if echo.image_attachments > 0 => {
                                echo.image_attachments -= 1;
                                consumed = true;
                            }
                            "audio" if echo.audio_attachments > 0 => {
                                echo.audio_attachments -= 1;
                                consumed = true;
                            }
                            _ => {}
                        }
                    }
                    consumed || same_confirmed || same_echo_id
                } else {
                    false
                }
            } else if matches!(content_type, Some("resource" | "resource_link"))
                && echo.file_attachments > 0
                && id_eligible_for_attachment
            {
                echo.file_attachments -= 1;
                true
            } else if !raw_text.is_empty() {
                if echo.match_text_chunk(raw_text) {
                    true
                } else {
                    same_confirmed || same_echo_id
                }
            } else {
                false
            };

            if !matched {
                return false;
            }

            if let Some(capped) = capped_msg_id {
                if echo.echo_id.is_none() {
                    echo.echo_id = Some(capped.clone());
                }
                if echo.confirmed_id.is_none() && echo.current_id == echo.local_id && capped != echo.local_id {
                    Some((echo.local_id.clone(), capped))
                } else {
                    None
                }
            } else {
                None
            }
        };

        if let Some((local_id, target_id)) = rekey_plan {
            let renamed = {
                let mut timeline = guard(&self.timeline);
                let renamed = timeline.rekey(&local_id, &target_id);
                if renamed == target_id {
                    // The agent named this prompt itself (ADR-4).
                    timeline.bind_user_message(&target_id);
                }
                renamed
            };
            if renamed == target_id {
                guard(&self.media).rebind_message(&local_id, &target_id);
                {
                    let mut aliases = guard(&self.prompt_echo_aliases);
                    if aliases.len() >= 32 {
                        aliases.clear();
                    }
                    aliases.insert(local_id.clone(), target_id.clone());
                }
                if let Some(echo) = guard(&self.prompt_echo).as_mut().filter(|entry| entry.local_id == local_id) {
                    echo.current_id = target_id;
                }
                self.publish();
            }
        }
        true
    }

    /// v2 `user_message`: a whole user message under the agent's id. Omitted
    /// `content` patches metadata only; an array, a single block or `null`
    /// replaces the content. A live root message is first matched block by
    /// block against the local prompt echo, like echoed chunks (Claude sends
    /// the whole prompt before it answers `session/prompt`), so the prompt
    /// stays one bubble. Otherwise a message the timeline already holds has its
    /// text replaced (an empty replacement is the clear a replay sends before
    /// it re-sends chunks), and a new message enters block by block so its
    /// media keeps a bounded record.
    fn user_message(&self, update: &Value, subagent: Option<&str>) {
        let Some(message_id) = update.get("messageId").and_then(Value::as_str).filter(|id| !id.is_empty()) else {
            self.diagnostic("用户消息缺少消息编号，已忽略");
            return;
        };
        let Some(content) = update.get("content") else { return };
        let blocks: Vec<&Value> = match content {
            Value::Array(blocks) => blocks.iter().collect(),
            Value::Object(_) => vec![content],
            _ => Vec::new(),
        };
        let chunk = |block: &Value| json!({ "messageId": message_id, "content": block });
        if subagent.is_none() && !self.replaying.load(Ordering::SeqCst) {
            // The first block with content decides whether this is the echo;
            // once it is, the remaining blocks are consumed the same way.
            let mut echoed: Option<bool> = None;
            for block in &blocks {
                let piece = chunk(block);
                let (text, inbound) = chunk_parts(&piece);
                if text.is_empty() && inbound.is_empty() {
                    continue;
                }
                let merged = self.try_merge_user_echo(&piece, &text, &inbound);
                if echoed.is_none() {
                    echoed = Some(merged);
                    if !merged {
                        break;
                    }
                }
            }
            if echoed == Some(true) {
                return;
            }
        }
        let held = guard(&self.timeline).has_message("user", message_id, subagent);
        if held {
            let text = match content {
                Value::Null => None,
                _ => Some(blocks.iter().filter_map(|block| timeline::block_text(block)).collect::<Vec<_>>().join("\n")),
            };
            let turn_id = self.current_turn_id();
            let item = {
                let mut timeline = guard(&self.timeline);
                let item = timeline.set_message("user", message_id, subagent, &turn_id, text.as_deref(), None, None);
                let bound = if subagent.is_none() { timeline.bind_user_message(message_id) } else { None };
                bound.unwrap_or(item)
            };
            self.emit_update(AcpUpdate::Item { item });
            self.trim_timeline();
            return;
        }
        for block in blocks {
            self.append_chunk_from("user", &chunk(block), subagent, false);
        }
    }

    fn append_chunk(&self, role: &'static str, update: &Value, subagent: Option<&str>) {
        self.append_chunk_from(role, update, subagent, true);
    }

    /// One chunk into the timeline. `echo` lets a live root user chunk be
    /// absorbed by the local prompt echo; a whole `user_message` that already
    /// failed that match passes `false` so its blocks are never consumed later.
    fn append_chunk_from(&self, role: &'static str, update: &Value, subagent: Option<&str>, echo: bool) {
        let (mut text, inbound) = chunk_parts(update);
        if text.is_empty() && inbound.is_empty() {
            return;
        }
        if echo
            && role == "user"
            && subagent.is_none()
            && !self.replaying.load(Ordering::SeqCst)
            && self.try_merge_user_echo(update, &text, &inbound)
        {
            return;
        }
        if !inbound.is_empty() {
            let kinds: Vec<String> = inbound
                .iter()
                .map(|(kind, mime, _)| format!("{}（{mime}）", if *kind == "image" { "图片" } else { "音频" }))
                .collect();
            if !text.is_empty() {
                text.push('\n');
            }
            text.push_str(&kinds.join("、"));
        }
        let turn_id = self.current_turn_id();
        if matches!(role, "agent" | "thought") && !self.replaying.load(Ordering::SeqCst) {
            self.settle_running_compactions(subagent, "completed");
        }
        let (outcome, refreshed_subagent, bound_message) = {
            let mut timeline = guard(&self.timeline);
            // History replayed by session/load arrives without turns. A replayed
            // block without a message id is one history message: it gets an id
            // of its own (role and replay order) instead of continuing the
            // previous block, so two messages never fold into one.
            let replayed = match update.get("messageId").and_then(Value::as_str) {
                Some(_) => None,
                None if self.replaying.load(Ordering::SeqCst) => Some(timeline.auto_id(&format!("replay-{role}"))),
                None => None,
            };
            let named = update.get("messageId").and_then(Value::as_str);
            let message_id = named.or(replayed.as_deref());
            let outcome = timeline.append_chunk(role, message_id, subagent, &turn_id, &text);
            // A root prompt filed under the id the agent sent may be named back
            // to it (ADR-4); a replay-order id never is.
            let bound = if role == "user" && subagent.is_none() && !outcome.id.is_empty() && named == Some(outcome.id.as_str()) {
                timeline.bind_user_message(&outcome.id)
            } else {
                None
            };
            let refreshed = if role == "agent" {
                subagent.and_then(|child| timeline.refresh_subagent_summary(child))
            } else {
                None
            };
            (outcome, refreshed, bound)
        };
        let has_media = !inbound.is_empty();
        for (kind, mime, data) in inbound {
            let bytes = data.as_deref().and_then(|data| base64::engine::general_purpose::STANDARD.decode(data).ok());
            match bytes {
                Some(bytes) => {
                    guard(&self.media).add(kind, &mime, "inbound", Some(bytes), Some(&outcome.id), None);
                }
                None => {
                    guard(&self.media).add_unavailable(kind, &mime, "inbound", "undecodable", Some(&outcome.id), None);
                    self.diagnostic("入站媒体数据无法解码，已保留记录与原因");
                }
            }
        }
        if has_media {
            self.publish_media();
        }
        if outcome.collapsed_duplicate {
            self.publish();
        } else if !outcome.text.is_empty() {
            self.emit_update(AcpUpdate::Chunk {
                message_id: outcome.id,
                role: outcome.role,
                text: outcome.text,
                truncated: outcome.truncated,
                turn_id: outcome.turn_id,
                subagent: outcome.subagent,
            });
        }
        // The chunk made the message; the whole item carries its binding.
        if let Some(item) = bound_message.filter(|_| !outcome.collapsed_duplicate) {
            self.emit_update(AcpUpdate::Item { item });
        }
        if let Some(entry) = refreshed_subagent {
            self.emit_update(AcpUpdate::Item { item: AcpTimelineItem::Subagent(entry) });
        }
        self.trim_timeline();
    }

    /// An agent message or thought delivered whole rather than as chunks. With
    /// a message id and a content array, single content object, or `null`, the
    /// content replaces what that message held (adopting a preceding auto-ID'd
    /// streamed message of the same round when one matches) so repeated
    /// deliveries never duplicate the text. Without an id it is read as a chunk.
    fn whole_message(&self, role: &'static str, update: &Value, subagent: Option<&str>) {
        let message_id = update.get("messageId").and_then(Value::as_str).filter(|id| !id.is_empty());
        let content = update.get("content");
        let (Some(message_id), Some(content @ (Value::Array(_) | Value::Object(_) | Value::Null))) = (message_id, content) else {
            self.append_chunk(role, update, subagent);
            return;
        };
        let text = match content {
            Value::Array(blocks) => Some(blocks.iter().filter_map(timeline::block_text).collect::<Vec<_>>().join("\n")),
            Value::Object(_) => Some(timeline::block_text(content).unwrap_or_default()),
            Value::Null => None,
            _ => None,
        };
        let turn_id = self.current_turn_id();
        if matches!(role, "agent" | "thought") && !self.replaying.load(Ordering::SeqCst) {
            self.settle_running_compactions(subagent, "completed");
        }
        let (item, refreshed, adopted) = {
            let mut timeline = guard(&self.timeline);
            let adopted = timeline.adopt_auto_message(role, message_id, subagent, text.as_deref());
            let item = timeline.set_message(role, message_id, subagent, &turn_id, text.as_deref(), None, None);
            let refreshed = if role == "agent" {
                subagent.and_then(|child| timeline.refresh_subagent_summary(child))
            } else {
                None
            };
            (item, refreshed, adopted)
        };
        if let Some(old_id) = adopted {
            guard(&self.media).rebind_message(&old_id, item.id());
            self.publish();
        } else {
            self.emit_update(AcpUpdate::Item { item });
        }
        if let Some(entry) = refreshed {
            self.emit_update(AcpUpdate::Item { item: AcpTimelineItem::Subagent(entry) });
        }
        self.trim_timeline();
    }

    /// A message another session sent, as it appears in this transcript. Its
    /// content replaces whatever the message held; its sender and recipient are
    /// kept independently as the protocol named them, so two sessions that
    /// reuse one message id are never tied together by that id alone.
    fn session_message(&self, update: &Value, subagent: Option<&str>) {
        let Some(message_id) = update.get("messageId").and_then(Value::as_str) else {
            self.diagnostic("会话消息缺少消息编号，已忽略");
            return;
        };
        let Some(content) = update.get("content") else { return };
        let text = match content {
            Value::Null => None,
            other => Some(
                other
                    .as_array()
                    .map(|blocks| blocks.iter().filter_map(timeline::block_text).collect::<Vec<_>>().join("\n"))
                    .unwrap_or_default(),
            ),
        };
        let sender = update
            .get("senderSessionId")
            .or_else(|| update.get("fromSessionId"))
            .and_then(Value::as_str);
        let recipient = update
            .get("recipientSessionId")
            .or_else(|| update.get("toSessionId"))
            .and_then(Value::as_str);
        let turn_id = self.current_turn_id();
        let item = guard(&self.timeline).set_message(
            "session",
            message_id,
            subagent,
            &turn_id,
            text.as_deref(),
            sender,
            recipient,
        );
        self.emit_update(AcpUpdate::Item { item });
        self.trim_timeline();
    }

    fn apply_cursor_update(&self, update: &Value) {
        let Some(cursor) = update
            .get("cursorId")
            .or_else(|| update.get("cursor"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
        else {
            return;
        };
        let bounded = timeline::cap(cursor, 500).0;
        *guard(&self.last_cursor) = Some(bounded.clone());
        let anchor_message_id = update
            .get("anchor")
            .and_then(|anchor| anchor.get("messageId"))
            .or_else(|| update.get("messageId"))
            .and_then(Value::as_str);
        let turn_id = self.current_turn_id();
        let updated = guard(&self.timeline).attach_cursor(anchor_message_id, &turn_id, &bounded);
        if let Some(item) = updated {
            self.emit_update(AcpUpdate::Item { item });
        }
    }

    fn projected_tool_key(subagent: Option<&str>, call_id: &str) -> ProjectedToolKey {
        (subagent.map(ToOwned::to_owned), call_id.to_owned())
    }

    fn parse_input_object(value: &Value) -> Option<serde_json::Map<String, Value>> {
        match value {
            Value::Object(map) => Some(map.clone()),
            Value::String(text) => serde_json::from_str::<Value>(text)
                .ok()
                .and_then(|parsed| parsed.as_object().cloned()),
            _ => None,
        }
    }

    fn merge_tool_identity(update: &Value, identity: &Value) -> Value {
        let mut merged = update.clone();
        if let (Some(dst), Some(src)) = (merged.as_object_mut(), identity.as_object()) {
            for key in ["name", "toolName", "title", "_meta"] {
                let missing_or_empty = match dst.get(key) {
                    None | Some(Value::Null) => true,
                    Some(Value::String(s)) => s.trim().is_empty(),
                    _ => false,
                };
                if missing_or_empty {
                    if let Some(value) = src.get(key) {
                        dst.insert(key.to_owned(), value.clone());
                    }
                }
            }
            if let Some(src_raw_input) = src.get("rawInput").and_then(Value::as_object) {
                let target_key = ["rawInput", "input", "args"]
                    .into_iter()
                    .find(|key| dst.get(*key).and_then(Self::parse_input_object).is_some());
                if let Some(key) = target_key {
                    // Remove a null `rawInput` if we are merging into fallback `input`/`args`,
                    // so adapters checking `rawInput.or_else(input)` do not get shadowed.
                    if key != "rawInput" && dst.get("rawInput").is_some_and(Value::is_null) {
                        dst.remove("rawInput");
                    }
                    if let Some(mut obj) = dst.get(key).and_then(Self::parse_input_object) {
                        for (k, v) in src_raw_input {
                            obj.entry(k.clone()).or_insert_with(|| v.clone());
                        }
                        dst.insert(key.to_owned(), Value::Object(obj));
                    }
                } else if dst.get("rawInput").is_none() || dst.get("rawInput").is_some_and(Value::is_null) {
                    dst.insert("rawInput".to_owned(), Value::Object(src_raw_input.clone()));
                }
            }
        }
        merged
    }

    fn collect_chunk_content_parts(value: &Value, text_out: &mut String, sessions_out: &mut Vec<String>) {
        match value {
            Value::String(text) => {
                if !text.is_empty() {
                    text_out.push_str(text);
                }
            }
            Value::Array(items) => {
                for item in items {
                    Self::collect_chunk_content_parts(item, text_out, sessions_out);
                }
            }
            Value::Object(map) => {
                if map.get("type").and_then(Value::as_str) == Some("content") {
                    if let Some(inner) = map.get("content") {
                        Self::collect_chunk_content_parts(inner, text_out, sessions_out);
                        return;
                    }
                }
                if map.get("type").and_then(Value::as_str) == Some("session") {
                    if let Some(sid) = ["sessionId", "session_id", "conversationId", "conversation_id"]
                        .iter()
                        .find_map(|k| map.get(*k).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()))
                    {
                        if !sessions_out.iter().any(|existing| existing == sid) {
                            sessions_out.push(sid.to_owned());
                        }
                    }
                    return;
                }
                if let Some(text) = timeline::block_text(value) {
                    if !text.is_empty() {
                        text_out.push_str(&text);
                    }
                } else if let Some(text) = map.get("text").and_then(Value::as_str) {
                    if !text.is_empty() {
                        text_out.push_str(text);
                    }
                }
            }
            _ => {}
        }
    }

    fn append_projected_chunk_content(state: &mut ProjectedToolState, update: &Value) -> bool {
        let mut chunk_text = String::new();
        let mut chunk_sessions = Vec::new();
        if let Some(content) = update.get("content").filter(|v| !v.is_null()) {
            Self::collect_chunk_content_parts(content, &mut chunk_text, &mut chunk_sessions);
        } else {
            for key in ["rawOutput", "output", "text"] {
                if let Some(field) = update.get(key).filter(|v| !v.is_null()) {
                    Self::collect_chunk_content_parts(field, &mut chunk_text, &mut chunk_sessions);
                    if !chunk_text.is_empty() || !chunk_sessions.is_empty() {
                        break;
                    }
                }
            }
        }
        let mut changed = false;
        if !chunk_text.is_empty() {
            let current_chars = state.streamed_text.chars().count();
            if current_chars < MAX_PROJECTED_STREAM_CHARS {
                let remaining = MAX_PROJECTED_STREAM_CHARS - current_chars;
                let (slice, _) = timeline::cap(&chunk_text, remaining);
                if !slice.is_empty() {
                    state.streamed_text.push_str(&slice);
                    changed = true;
                }
            }
        }
        for sid in chunk_sessions {
            if state.streamed_session_ids.len() >= MAX_PROJECTED_STREAM_SESSIONS {
                break;
            }
            if !state.streamed_session_ids.iter().any(|existing| existing == &sid) {
                state.streamed_session_ids.push(sid);
                changed = true;
            }
        }
        changed
    }

    fn projected_stream_content_blocks(state: &ProjectedToolState) -> Vec<Value> {
        let mut blocks = Vec::new();
        if !state.streamed_text.is_empty() {
            blocks.push(json!({ "type": "text", "text": state.streamed_text }));
        }
        for sid in &state.streamed_session_ids {
            blocks.push(json!({ "type": "session", "sessionId": sid }));
        }
        blocks
    }

    fn value_has_payload(value: &Value) -> bool {
        match value {
            Value::Null => false,
            Value::String(text) => !text.trim().is_empty(),
            Value::Array(items) => !items.is_empty(),
            Value::Object(map) => !map.is_empty(),
            _ => true,
        }
    }

    /// Merge remembered tool identity (and any accumulated streamed chunks) onto
    /// a sparse follow-up `tool_call_update` so adapter normalizers can still
    /// identify the tool and inspect streamed receipts when the agent omits
    /// `name`/`title`/`_meta`/`rawOutput` on completion.
    fn enrich_projected_tool_update(&self, subagent: Option<&str>, call_id: Option<&str>, update: &Value) -> Value {
        let Some(call_id) = call_id else {
            return update.clone();
        };
        let key = Self::projected_tool_key(subagent, call_id);
        let remembered = guard(&self.projected_tools).get(&key).cloned();
        let Some(state) = remembered else {
            return update.clone();
        };
        let mut merged = Self::merge_tool_identity(update, &state.tool_identity);
        let has_payload = ["rawOutput", "output", "content"]
            .iter()
            .any(|k| merged.get(*k).is_some_and(Self::value_has_payload));
        if !has_payload {
            let blocks = Self::projected_stream_content_blocks(&state);
            if !blocks.is_empty() {
                if let Some(obj) = merged.as_object_mut() {
                    obj.insert("content".to_owned(), Value::Array(blocks));
                }
            }
        }
        merged
    }

    fn extract_tool_identity(update: &Value) -> Value {
        let mut map = serde_json::Map::new();
        for key in ["name", "toolName", "title", "_meta"] {
            if let Some(value) = update.get(key) {
                map.insert(key.to_owned(), value.clone());
            }
        }
        let raw_input = ["rawInput", "input", "args"]
            .into_iter()
            .find_map(|key| update.get(key).and_then(Self::parse_input_object));
        if let Some(raw_input) = raw_input {
            let mut input_id = serde_json::Map::new();
            for key in [
                "tool",
                "action",
                "Action",
                "command",
                "Command",
                "type",
                "conversationId",
                "conversation_id",
                "sessionId",
                "session_id",
                "subagentSessionId",
                "subagentId",
                "agentId",
                "agent_id",
                "Recipient",
                "recipient",
                "targetConversationId",
                "target_conversation_id",
            ] {
                if let Some(value) = raw_input.get(key).filter(|v| v.is_string()) {
                    input_id.insert(key.to_owned(), value.clone());
                }
            }
            for key in [
                "ConversationIds",
                "conversationIds",
                "conversation_ids",
                "sessionIds",
                "session_ids",
                "subagentIds",
            ] {
                if let Some(items) = raw_input.get(key).and_then(Value::as_array) {
                    let strings: Vec<Value> = items
                        .iter()
                        .take(64)
                        .filter(|v| v.is_string())
                        .cloned()
                        .collect();
                    if !strings.is_empty() {
                        input_id.insert(key.to_owned(), Value::Array(strings));
                    }
                }
            }
            for key in ["run_in_background", "runInBackground", "async", "Async", "isAsync", "background", "Background"] {
                if let Some(value) = raw_input.get(key).filter(|v| v.is_boolean()) {
                    input_id.insert(key.to_owned(), value.clone());
                }
            }
            if !input_id.is_empty() {
                map.insert("rawInput".to_owned(), Value::Object(input_id));
            }
        }
        Value::Object(map)
    }

    fn record_projected_tool_in(
        map: &mut HashMap<ProjectedToolKey, ProjectedToolState>,
        subagent: Option<&str>,
        call_id: &str,
        update: &Value,
        subagent_session_id: Option<String>,
        suppressed: bool,
        preserve_active_on_completion: bool,
    ) {
        let key = Self::projected_tool_key(subagent, call_id);
        if map.len() >= 1_024 && !map.contains_key(&key) {
            map.clear();
        }
        let mut identity = map
            .get(&key)
            .and_then(|existing| existing.tool_identity.as_object().cloned())
            .unwrap_or_default();
        if let Some(fresh) = Self::extract_tool_identity(update).as_object() {
            for (k, v) in fresh {
                identity.entry(k.clone()).or_insert_with(|| v.clone());
            }
        }
        let prev = map.get(&key);
        let prev_subagent = prev.and_then(|existing| existing.subagent_session_id.clone());
        let prev_suppressed = prev.is_some_and(|existing| existing.suppressed);
        let prev_preserve = prev.is_some_and(|existing| existing.preserve_active_on_completion);
        let prev_streamed_text = prev.map(|existing| existing.streamed_text.clone()).unwrap_or_default();
        let prev_streamed_sessions = prev.map(|existing| existing.streamed_session_ids.clone()).unwrap_or_default();
        map.insert(
            key,
            ProjectedToolState {
                tool_identity: Value::Object(identity),
                subagent_session_id: subagent_session_id.or(prev_subagent),
                suppressed: suppressed || prev_suppressed,
                preserve_active_on_completion: preserve_active_on_completion || prev_preserve,
                streamed_text: prev_streamed_text,
                streamed_session_ids: prev_streamed_sessions,
            },
        );
    }

    fn record_projected_tool(
        &self,
        subagent: Option<&str>,
        call_id: Option<&str>,
        update: &Value,
        subagent_session_id: Option<String>,
        suppressed: bool,
        preserve_active_on_completion: bool,
    ) {
        let Some(call_id) = call_id else {
            return;
        };
        let mut map = guard(&self.projected_tools);
        Self::record_projected_tool_in(
            &mut map,
            subagent,
            call_id,
            update,
            subagent_session_id,
            suppressed,
            preserve_active_on_completion,
        );
    }

    fn upsert_plan_task_in(
        tasks_map: &mut PlanTasksMap,
        subagent: Option<&str>,
        plan_id: &str,
        task_id: String,
        content: Option<String>,
        status: Option<&'static str>,
        priority: Option<&'static str>,
    ) -> Vec<AcpPlanEntry> {
        let key = (subagent.map(ToOwned::to_owned), plan_id.to_owned());
        if tasks_map.len() >= 256 && !tasks_map.contains_key(&key) {
            tasks_map.clear();
        }
        let list = tasks_map.entry(key).or_default();
        if let Some((_, existing)) = list.iter_mut().find(|(id, _)| id == &task_id) {
            if let Some(text) = content.filter(|t| !t.trim().is_empty()) {
                existing.content = text;
            }
            if let Some(next_status) = status {
                existing.status = next_status;
            }
            if let Some(next_priority) = priority {
                existing.priority = next_priority;
            }
        } else if list.len() < 200 {
            list.push((
                task_id,
                AcpPlanEntry {
                    content: content.unwrap_or_else(|| "任务".to_owned()),
                    priority: priority.unwrap_or("medium"),
                    status: status.unwrap_or("pending"),
                },
            ));
        }
        list.iter().map(|(_, entry)| entry.clone()).collect()
    }

    /// Read-only adapter observation hook for message and notice updates
    /// (`user_message`, `user_message_chunk`, `session_message`,
    /// `session_message_chunk`, `notice`). Keeps all vendor-specific message
    /// parsing strictly inside each CLI adapter without branching on CLI IDs.
    fn observe_adapter_update(&self, kind: &str, update: &Value, subagent: Option<&str>) {
        let Some(adapter) = crate::adapters::Registry::builtins().get(&self.tool_id) else {
            return;
        };
        let mut projection = None;
        if matches!(kind, "user_message_chunk" | "session_message_chunk") {
            let role = if kind == "user_message_chunk" { "user" } else { "session" };
            let turn_id = self.current_turn_id();
            let msg_id = update.get("messageId").and_then(Value::as_str).filter(|id| !id.is_empty());
            let assembled = {
                let timeline = guard(&self.timeline);
                msg_id
                    .and_then(|mid| {
                        timeline.items().iter().rev().find_map(|item| match item {
                            AcpTimelineItem::Message(msg)
                                if msg.role == role
                                    && msg.subagent.as_deref() == subagent
                                    && (msg.id == mid || msg.id.ends_with(&format!("::{mid}")))
                                    && !msg.text.is_empty() =>
                            {
                                Some(msg.text.clone())
                            }
                            _ => None,
                        })
                    })
                    .or_else(|| {
                        timeline.items().iter().rev().find_map(|item| match item {
                            AcpTimelineItem::Message(msg)
                                if msg.role == role
                                    && msg.subagent.as_deref() == subagent
                                    && msg.turn_id == turn_id
                                    && !msg.text.is_empty() =>
                            {
                                Some(msg.text.clone())
                            }
                            _ => None,
                        })
                    })
            };
            if let Some(text) = assembled {
                let synthesized = json!({
                    "sessionUpdate": kind,
                    "content": { "type": "text", "text": text },
                });
                projection = adapter.acp_normalize_notification(kind, &synthesized);
            }
        }
        if projection.is_none() {
            projection = adapter.acp_normalize_notification(kind, update);
        }
        if let Some(projection) = projection {
            self.apply_adapter_projection(projection, subagent, None);
        }
    }

    /// Apply a shared domain projection returned by an adapter ACP hook.
    /// Returns `true` when the raw tool call card should be suppressed.
    fn apply_adapter_projection(
        &self,
        projection: crate::adapters::AcpAdapterProjection,
        subagent: Option<&str>,
        call_id: Option<&str>,
    ) -> bool {
        use crate::adapters::AcpAdapterProjection;
        let is_subagent_patch = matches!(projection, AcpAdapterProjection::SubagentPatch { .. });
        let turn_id = self.current_turn_id();
        match projection {
            AcpAdapterProjection::Batch(items) => {
                let mut suppress = false;
                for item in items {
                    if self.apply_adapter_projection(item, subagent, None) {
                        suppress = true;
                    }
                }
                suppress
            }
            AcpAdapterProjection::SettleActiveSubagents { state, suppress_tool } => {
                let active_targets: Vec<(String, Option<String>)> = {
                    let timeline = guard(&self.timeline);
                    timeline
                        .items()
                        .iter()
                        .filter_map(|item| match item {
                            AcpTimelineItem::Subagent(sub)
                                if subagent_is_active_state(sub.state.as_deref())
                                    && (subagent.is_none() || sub.parent.as_deref() == subagent) =>
                            {
                                Some((sub.session_id.clone(), sub.parent.clone()))
                            }
                            _ => None,
                        })
                        .collect()
                };
                let settled: Vec<AcpSubagent> = {
                    let mut timeline = guard(&self.timeline);
                    active_targets
                        .iter()
                        .map(|(sid, owner)| {
                            timeline.patch_subagent(
                                sid,
                                owner.as_deref(),
                                &turn_id,
                                &json!({ "state": state }),
                            )
                        })
                        .collect()
                };
                for entry in settled {
                    let sid = entry.session_id.clone();
                    self.emit_update(AcpUpdate::Item { item: AcpTimelineItem::Subagent(entry) });
                    if is_terminal_background_state(state) {
                        self.settle_subagent_terminal(&sid, Some(state));
                    }
                }
                if !active_targets.is_empty() {
                    self.trim_timeline();
                }
                suppress_tool
            }
            AcpAdapterProjection::PlanSteps { plan_id, entries, markdown, suppress_tool } => {
                let owner = subagent.and_then(|child| guard(&self.children).get(child).cloned().flatten());
                let (item, child_item) = {
                    let mut timeline = guard(&self.timeline);
                    let item = timeline.upsert_plan(subagent, &turn_id, &plan_id, entries, markdown.map(Some));
                    let child_item = subagent.map(|child| {
                        AcpTimelineItem::Subagent(timeline.sync_subagent_plan(child, owner.as_deref(), &turn_id))
                    });
                    (item, child_item)
                };
                if subagent.is_none() {
                    let aggregated: Vec<AcpPlanEntry> = guard(&self.timeline)
                        .plans()
                        .into_iter()
                        .filter(|plan| plan.subagent.is_none())
                        .flat_map(|plan| plan.entries)
                        .collect();
                    *guard(&self.plan) = aggregated.clone();
                    self.emit_update(AcpUpdate::Plan { entries: aggregated });
                }
                self.emit_update(AcpUpdate::Item { item: AcpTimelineItem::Plan(item) });
                if let Some(child_item) = child_item {
                    self.emit_update(AcpUpdate::Item { item: child_item });
                }
                self.trim_timeline();
                suppress_tool
            }
            AcpAdapterProjection::PlanTaskUpsert { plan_id, task_id, content, status, priority, suppress_tool } => {
                let entries = {
                    let mut tasks_map = guard(&self.plan_tasks);
                    Self::upsert_plan_task_in(&mut tasks_map, subagent, &plan_id, task_id, content, status, priority)
                };
                self.apply_adapter_projection(
                    AcpAdapterProjection::PlanSteps { plan_id, entries, markdown: None, suppress_tool },
                    subagent,
                    call_id,
                )
            }
            AcpAdapterProjection::SubagentRef { subagent: proj, suppress_tool }
            | AcpAdapterProjection::SubagentPatch { subagent: proj, suppress_tool } => {
                let native = guard(&self.native_session_id).clone();
                // If an earlier call update created a provisional card under
                // `call_id` (or native `subagent_update` already reconciled it
                // to a canonical session id), preserve or migrate the card in
                // place so there are zero duplicates.
                let prev_state = call_id.and_then(|cid| {
                    let key = Self::projected_tool_key(subagent, cid);
                    guard(&self.projected_tools).get(&key).cloned()
                });
                let prev_id = prev_state
                    .as_ref()
                    .and_then(|state| state.subagent_session_id.clone());
                let prev_preserve_active = prev_state
                    .as_ref()
                    .is_some_and(|state| state.preserve_active_on_completion);
                let explicit_ref = proj
                    .reference_session_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let proj_id = proj.session_id.trim();
                let is_provisional_proj = explicit_ref.is_none() && call_id.is_some_and(|cid| proj_id == cid);
                let mut target_session_id = if let Some(ref_id) = explicit_ref {
                    ref_id.to_owned()
                } else if !proj_id.is_empty() && !is_provisional_proj {
                    proj_id.to_owned()
                } else if let Some(prev) = prev_id.clone() {
                    prev
                } else if let Some(existing_native) = self.find_native_subagent_for_provisional(subagent, &turn_id, &proj) {
                    existing_native
                } else if !proj_id.is_empty() {
                    proj_id.to_owned()
                } else if let Some(cid) = call_id {
                    cid.to_owned()
                } else {
                    return suppress_tool;
                };
                if native.as_deref() == Some(target_session_id.as_str()) {
                    return suppress_tool;
                }
                // `SubagentPatch` (whether from a tool like `send_message`/
                // `manage_subagents` or a system notification) may ONLY update
                // an existing subagent; never fabricate a nameless ghost card
                // for an unknown or trimmed session id while preserving
                // `suppress_tool` semantics.
                if is_subagent_patch {
                    let resolved_in_timeline = {
                        let timeline = guard(&self.timeline);
                        if timeline.get(&timeline::subagent_item_id(&target_session_id)).is_some() {
                            Some(target_session_id.clone())
                        } else {
                            timeline.items().iter().find_map(|item| match item {
                                AcpTimelineItem::Subagent(s)
                                    if s.reference_session_id.as_deref() == Some(target_session_id.as_str()) =>
                                {
                                    Some(s.session_id.clone())
                                }
                                _ => None,
                            })
                        }
                    };
                    if let Some(existing_id) = resolved_in_timeline {
                        target_session_id = existing_id;
                    } else {
                        if guard(&self.children).contains_key(&target_session_id)
                            && proj.state.as_deref().is_some_and(is_terminal_background_state)
                        {
                            self.settle_subagent_terminal(&target_session_id, proj.state.as_deref());
                        }
                        return suppress_tool;
                    }
                }
                let mut patch = serde_json::Map::new();
                if let Some(title) = proj.title.as_deref().filter(|s| !s.trim().is_empty()) {
                    patch.insert("title".into(), Value::String(title.to_owned()));
                }
                if let Some(description) = proj.description.as_deref().filter(|s| !s.trim().is_empty()) {
                    patch.insert("description".into(), Value::String(description.to_owned()));
                }
                if let Some(role) = proj.role.as_deref().filter(|s| !s.trim().is_empty()) {
                    patch.insert("role".into(), Value::String(role.to_owned()));
                }
                if let Some(agent_type) = proj.agent_type.as_deref().filter(|s| !s.trim().is_empty()) {
                    patch.insert("agentType".into(), Value::String(agent_type.to_owned()));
                }
                if let Some(model) = proj.model.as_deref().filter(|s| !s.trim().is_empty()) {
                    patch.insert("model".into(), Value::String(model.to_owned()));
                }
                if let Some(workspace) = proj.workspace.as_deref().filter(|s| !s.trim().is_empty()) {
                    patch.insert("workspace".into(), Value::String(workspace.to_owned()));
                    patch.insert("cwd".into(), Value::String(workspace.to_owned()));
                }
                if let Some(ref_id) = explicit_ref {
                    patch.insert("referenceSessionId".into(), Value::String(ref_id.to_owned()));
                }
                if let Some(state) = proj.state.as_deref().filter(|s| !s.trim().is_empty()) {
                    patch.insert("state".into(), Value::String(state.to_owned()));
                }
                if let Some(summary) = proj.summary.as_deref().filter(|s| !s.trim().is_empty()) {
                    patch.insert("summary".into(), Value::String(summary.to_owned()));
                }
                // Register child session ownership so live child updates and
                // permission requests route to `Scope::Child(...)`. When migrating
                // from a provisional `call_id`, drop the stale provisional entry.
                let owner = {
                    let mut children = guard(&self.children);
                    let migrated_owner = prev_id
                        .as_deref()
                        .filter(|p| *p != target_session_id.as_str())
                        .and_then(|p| children.remove(p))
                        .unwrap_or_else(|| subagent.map(ToOwned::to_owned));
                    let owner = children
                        .entry(target_session_id.clone())
                        .or_insert_with(|| migrated_owner.clone())
                        .clone();
                    if let Some(ref_id) = explicit_ref {
                        if native.as_deref() != Some(ref_id) {
                            children.entry(ref_id.to_owned()).or_insert_with(|| migrated_owner.clone());
                        }
                    }
                    owner
                };
                let (entry, migrated_provisional) = {
                    let mut timeline = guard(&self.timeline);
                    let mut migrated = false;
                    let mut existing_subagent = match timeline.get(&timeline::subagent_item_id(&target_session_id)) {
                        Some(AcpTimelineItem::Subagent(existing)) => Some(existing.clone()),
                        _ => None,
                    };
                    // Carry forward earlier metadata if migrating from provisional call_id.
                    // When the canonical target does not yet exist, rekey the provisional
                    // item in place so its timeline position and metadata stay intact.
                    if let Some(prev) = prev_id.as_deref().filter(|p| *p != target_session_id.as_str()) {
                        let prev_item_id = timeline::subagent_item_id(prev);
                        if existing_subagent.is_none() && timeline.rekey_subagent(prev, &target_session_id) {
                            migrated = true;
                            existing_subagent = match timeline.get(&timeline::subagent_item_id(&target_session_id)) {
                                Some(AcpTimelineItem::Subagent(rekeyed)) => Some(rekeyed.clone()),
                                _ => None,
                            };
                        } else if let Some(AcpTimelineItem::Subagent(old)) = timeline.get(&prev_item_id).cloned() {
                            merge_subagent_fallback_metadata(&mut patch, &old);
                            if !patch.contains_key("state")
                                && existing_subagent.as_ref().and_then(|e| e.state.as_deref()).is_none()
                            {
                                if let Some(v) = &old.state {
                                    patch.insert("state".into(), Value::String(v.clone()));
                                }
                            }
                            migrated = timeline.remove(&prev_item_id);
                        }
                    }
                    // Guard against a fast-return race: if this is a trailing update of the
                    // same launcher tool call (`prev_id == target_session_id`) and the
                    // subagent already reached a terminal state, never regress it to `running`
                    // or overwrite its terminal state with a tool-level `idle`.
                    if !is_subagent_patch
                        && prev_id.as_deref() == Some(target_session_id.as_str())
                        && existing_subagent
                            .as_ref()
                            .and_then(|e| e.state.as_deref())
                            .is_some_and(is_terminal_background_state)
                        && matches!(patch.get("state").and_then(Value::as_str), Some("running" | "idle"))
                    {
                        patch.remove("state");
                    }
                    // Guard against trailing sparse/empty-payload completion updates on an
                    // already-identified async launcher: a tool-level `idle` without an
                    // explicit outcome summary must not downgrade an active subagent to `idle`.
                    if !is_subagent_patch
                        && prev_preserve_active
                        && existing_subagent
                            .as_ref()
                            .is_some_and(|e| subagent_is_active_state(e.state.as_deref()))
                        && patch.get("state").and_then(Value::as_str) == Some("idle")
                        && !patch.contains_key("summary")
                    {
                        patch.remove("state");
                    }
                    let existing_load_state = existing_subagent.and_then(|e| e.load_state);
                    if existing_load_state.is_none() && patch.contains_key("referenceSessionId") {
                        patch.insert("loadState".into(), Value::String("idle".into()));
                    }
                    let entry = timeline.patch_subagent(&target_session_id, owner.as_deref(), &turn_id, &Value::Object(patch));
                    (entry, migrated)
                };
                let final_state = entry.state.clone();
                if let Some(cid) = call_id {
                    self.record_projected_tool(
                        subagent,
                        Some(cid),
                        &Value::Null,
                        Some(target_session_id.clone()),
                        suppress_tool,
                        false,
                    );
                }
                if migrated_provisional {
                    // The provisional item is gone; a snapshot is what removes it from live views.
                    self.trim_timeline();
                    self.publish();
                } else {
                    self.emit_update(AcpUpdate::Item { item: AcpTimelineItem::Subagent(entry) });
                    self.trim_timeline();
                }
                if final_state.as_deref().is_some_and(is_terminal_background_state) {
                    self.settle_subagent_terminal(&target_session_id, final_state.as_deref());
                }
                suppress_tool
            }
            AcpAdapterProjection::CompactionSettled { compaction_id, status, summary } => {
                if guard(&self.timeline).has_running_compaction(subagent) {
                    let settled = guard(&self.timeline).settle_running_compactions(subagent, status);
                    if subagent.is_none() {
                        *guard(&self.compaction_baseline_used) = None;
                    }
                    for mut item in settled {
                        if let Some(text) = summary.as_deref().filter(|s| !s.trim().is_empty()) {
                            let updated = guard(&self.timeline).upsert_compaction(
                                subagent,
                                &turn_id,
                                &item.compaction_id,
                                Some(status),
                                Some(text),
                                item.progress,
                            );
                            item = updated;
                        }
                        self.emit_update(AcpUpdate::Item { item: AcpTimelineItem::Compaction(item) });
                    }
                } else {
                    let cid = compaction_id.unwrap_or_else(|| format!("compaction-{turn_id}"));
                    let item = guard(&self.timeline).upsert_compaction(
                        subagent,
                        &turn_id,
                        &cid,
                        Some(status),
                        summary.as_deref(),
                        None,
                    );
                    self.emit_update(AcpUpdate::Item { item: AcpTimelineItem::Compaction(item) });
                }
                self.trim_timeline();
                false
            }
            AcpAdapterProjection::ToolSummary { .. } => false,
        }
    }

    fn is_explicit_active_state(state: Option<&str>) -> bool {
        state.map(str::trim).is_some_and(|s| {
            s.eq_ignore_ascii_case("running") || s.eq_ignore_ascii_case("requires_action")
        })
    }

    fn projection_preserves_active_on_completion(
        projection: &crate::adapters::AcpAdapterProjection,
        tool_update_completed: bool,
    ) -> bool {
        use crate::adapters::AcpAdapterProjection;
        if !tool_update_completed {
            return false;
        }
        match projection {
            AcpAdapterProjection::SubagentRef { subagent, .. }
            | AcpAdapterProjection::SubagentPatch { subagent, .. } => {
                !subagent
                    .state
                    .as_deref()
                    .is_some_and(is_terminal_background_state)
            }
            AcpAdapterProjection::Batch(items) => items
                .iter()
                .any(|item| Self::projection_preserves_active_on_completion(item, tool_update_completed)),
            _ => false,
        }
    }

    /// For streamed `tool_call_content_chunk` updates, only mark
    /// `preserve_active_on_completion` when a `SubagentRef` explicitly carries
    /// an active state (`running`/`requires_action`) or the chunk yields a
    /// non-terminal `SubagentPatch`. Mid-stream chunks with `state: None` from
    /// synchronous subagents must not set this flag.
    fn chunk_projection_preserves_active(projection: &crate::adapters::AcpAdapterProjection) -> bool {
        use crate::adapters::AcpAdapterProjection;
        match projection {
            AcpAdapterProjection::SubagentRef { subagent, .. } => {
                Self::is_explicit_active_state(subagent.state.as_deref())
            }
            AcpAdapterProjection::SubagentPatch { subagent, .. } => !subagent
                .state
                .as_deref()
                .is_some_and(is_terminal_background_state),
            AcpAdapterProjection::Batch(items) => items.iter().any(Self::chunk_projection_preserves_active),
            _ => false,
        }
    }

    /// Probe whether an in-progress subagent projection carries an async launch
    /// signal (such as `run_in_background`, `isAsync`, or an async creation
    /// receipt) that should keep the subagent active when a sparse `completed`
    /// `tool_call_update` later closes the launcher tool call.
    fn in_progress_update_preserves_active_on_completion(
        adapter: &dyn crate::adapters::CliAdapter,
        enriched: &Value,
    ) -> bool {
        let is_transient_running = |raw: &str| {
            matches!(
                raw.trim().to_ascii_lowercase().as_str(),
                "running" | "in_progress" | "pending" | "active"
            )
        };
        let has_transient_output_state = ["rawOutput", "output"]
            .iter()
            .filter_map(|k| enriched.get(*k).and_then(Value::as_object))
            .any(|obj| {
                ["state", "status"]
                    .iter()
                    .filter_map(|k| obj.get(*k).and_then(Value::as_str))
                    .any(is_transient_running)
            });
        let has_transient_meta_state = enriched
            .get("_meta")
            .and_then(Value::as_object)
            .is_some_and(|meta| {
                meta.values()
                    .filter_map(|v| v.get("subagent").and_then(Value::as_object))
                    .any(|sub| {
                        ["state", "status"]
                            .iter()
                            .filter_map(|k| sub.get(*k).and_then(Value::as_str))
                            .any(is_transient_running)
                    })
            });
        if has_transient_output_state || has_transient_meta_state {
            return false;
        }
        let mut probe = enriched.clone();
        if let Some(obj) = probe.as_object_mut() {
            obj.insert("status".to_owned(), Value::String("completed".to_owned()));
        } else {
            return false;
        }
        adapter
            .acp_normalize_tool_call(&probe)
            .is_some_and(|proj| Self::projection_preserves_active_on_completion(&proj, true))
    }

    fn upsert_tool(&self, update: &Value, subagent: Option<&str>) {
        let turn_id = self.current_turn_id();
        let call_id = update.get("toolCallId").and_then(Value::as_str);
        let enriched = self.enrich_projected_tool_update(subagent, call_id, update);
        let raw_tool_status = update
            .get("status")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase());
        let tool_update_completed = matches!(raw_tool_status.as_deref(), Some("completed" | "done"));
        let adapter = crate::adapters::Registry::builtins().get(&self.tool_id);
        let projection = adapter.and_then(|a| a.acp_normalize_tool_call(&enriched));
        let mut tool_patch: Option<crate::adapters::AcpToolPatch> = None;
        match projection {
            Some(crate::adapters::AcpAdapterProjection::ToolSummary { patch }) => {
                tool_patch = Some(patch);
            }
            Some(other) => {
                let mut preserve_active =
                    Self::projection_preserves_active_on_completion(&other, tool_update_completed);
                if !preserve_active
                    && !tool_update_completed
                    && !matches!(
                        raw_tool_status.as_deref(),
                        Some("failed" | "error" | "cancelled" | "canceled")
                    )
                    && matches!(
                        other,
                        crate::adapters::AcpAdapterProjection::SubagentRef { .. }
                            | crate::adapters::AcpAdapterProjection::SubagentPatch { .. }
                            | crate::adapters::AcpAdapterProjection::Batch(_)
                    )
                {
                    if let Some(a) = adapter {
                        preserve_active =
                            Self::in_progress_update_preserves_active_on_completion(a, &enriched);
                    }
                }
                let suppress = self.apply_adapter_projection(other, subagent, call_id);
                if suppress {
                    self.record_projected_tool(
                        subagent,
                        call_id,
                        &enriched,
                        None,
                        true,
                        preserve_active,
                    );
                    if !self.replaying.load(Ordering::SeqCst) {
                        self.settle_running_compactions(subagent, "completed");
                    }
                    return;
                }
            }
            None => {
                // Sparse completion update for a previously suppressed tool call:
                // keep it suppressed (and settle its subagent state only when the
                // tool does not preserve an active background subagent on completion).
                if let Some(state) = call_id.and_then(|cid| {
                    let key = Self::projected_tool_key(subagent, cid);
                    guard(&self.projected_tools).get(&key).cloned()
                }) {
                    if state.suppressed {
                        if let (Some(sub_id), Some(raw_status)) = (
                            state.subagent_session_id.as_deref(),
                            raw_tool_status.as_deref(),
                        ) {
                            let mapped_state = match raw_status {
                                "completed" | "done" if !state.preserve_active_on_completion => Some("idle"),
                                "failed" | "error" => Some("failed"),
                                "cancelled" | "canceled" => Some("cancelled"),
                                "in_progress" | "pending" => Some("running"),
                                _ => None,
                            };
                            if let Some(mapped) = mapped_state {
                                let entry = {
                                    let mut timeline = guard(&self.timeline);
                                    let existing_state = match timeline.get(&timeline::subagent_item_id(sub_id)) {
                                        Some(AcpTimelineItem::Subagent(existing)) => Some(existing.state.clone()),
                                        _ => None,
                                    };
                                    match existing_state {
                                        None => None,
                                        Some(Some(cur))
                                            if mapped == "idle" && is_terminal_background_state(&cur) =>
                                        {
                                            None
                                        }
                                        Some(_) => {
                                            let owner = guard(&self.children).get(sub_id).cloned().flatten();
                                            Some(timeline.patch_subagent(
                                                sub_id,
                                                owner.as_deref(),
                                                &turn_id,
                                                &json!({ "state": mapped }),
                                            ))
                                        }
                                    }
                                };
                                if let Some(entry) = entry {
                                    self.emit_update(AcpUpdate::Item { item: AcpTimelineItem::Subagent(entry) });
                                    if is_terminal_background_state(mapped) {
                                        self.settle_subagent_terminal(sub_id, Some(mapped));
                                    }
                                }
                            }
                        }
                        return;
                    }
                }
            }
        }
        // v2 tool results can address their images and audio by media id, so those
        // bytes are kept. A v1 result has no such address in the timeline: keeping
        // its bytes would spend the bounded media budget on something nothing can
        // ever show again, so v1 keeps the type only, as before.
        let mut media = match self.version() {
            WireVersion::V2 => self.record_tool_media(update, call_id),
            WireVersion::V1 => ToolMedia::default(),
        };
        let (call, refreshed_subagent) = {
            let mut timeline = guard(&self.timeline);
            let mut call = match self.version() {
                // v2 tool updates are upserts with three cases: omitted keeps,
                // `null` clears, a value replaces.
                WireVersion::V2 => {
                    timeline.upsert_tool_v2(subagent, &turn_id, update, "工具调用", &mut |kind, mime| media.take(kind, mime))
                }
                WireVersion::V1 => timeline.upsert_tool(subagent, &turn_id, update, "工具调用"),
            };
            if let (Some(ref current_call), Some(patch)) = (&call, tool_patch.as_ref()) {
                if let Some(patched) = timeline.apply_tool_patch(
                    subagent,
                    &current_call.call_id,
                    patch.title.as_deref(),
                    patch.tool_kind,
                    &patch.locations,
                ) {
                    call = Some(patched);
                }
            }
            let refreshed = call
                .as_ref()
                .and_then(|_| subagent.and_then(|child| timeline.refresh_subagent_summary(child)));
            (call, refreshed)
        };
        let Some(call) = call else {
            self.diagnostic("工具更新缺少调用编号，已忽略");
            return;
        };
        if !self.replaying.load(Ordering::SeqCst) {
            self.settle_running_compactions(subagent, "completed");
        }
        media.publish(self);
        // A command the agent ran itself, reported through `_meta`: its terminal
        // record goes out before the card that embeds it.
        self.observe_agent_terminal(update, &call, subagent);
        let call_id = call.call_id.clone();
        let call_status = call.status;
        let call_title = call.title.clone();
        let terminal_ids: Vec<String> = call
            .content
            .iter()
            .filter_map(|content| match content {
                AcpToolContent::Terminal { terminal_id } => Some(terminal_id.clone()),
                _ => None,
            })
            .collect();
        self.emit_update(AcpUpdate::Tool { call: call.clone() });
        self.register_tool_session_refs(&call, subagent, &turn_id);
        if let Some(entry) = refreshed_subagent {
            self.emit_update(AcpUpdate::Item { item: AcpTimelineItem::Subagent(entry) });
        }
        if matches!(call_status, "completed" | "failed" | "cancelled") {
            let mut pruned = self.prune_background_item(&call_id);
            for term_id in &terminal_ids {
                pruned |= self.prune_background_item(term_id);
            }
            if pruned {
                self.publish_status();
            }
        } else if !call_title.is_empty() {
            let mut changed = self.enrich_background_item(&call_id, "tool", &call_title, call_status);
            for term_id in &terminal_ids {
                changed |= self.enrich_background_item(term_id, "terminal", &call_title, call_status);
            }
            if changed {
                self.publish_status();
            }
        }
        self.trim_timeline();
    }

    /// One v2 `tool_call_content_chunk`: another piece of a tool's output,
    /// appended to the call it names. A chunk that arrives before the call's
    /// first update creates the call rather than being dropped.
    fn append_tool_content(&self, update: &Value, subagent: Option<&str>) {
        let turn_id = self.current_turn_id();
        let call_id = update.get("toolCallId").and_then(Value::as_str);
        if let Some(cid) = call_id {
            let key = Self::projected_tool_key(subagent, cid);
            let suppressed_state = {
                let mut map = guard(&self.projected_tools);
                if let Some(state) = map.get_mut(&key) {
                    if state.suppressed {
                        Self::append_projected_chunk_content(state, update);
                        Some(state.clone())
                    } else {
                        None
                    }
                } else {
                    None
                }
            };
            if let Some(state) = suppressed_state {
                // Feed the accumulated chunked output + remembered tool identity
                // back to the adapter so streamed receipts (such as an async
                // subagent `conversationId`) migrate the projected card in place
                // without ever resurrecting a raw tool card.
                let mut synthesized = Self::merge_tool_identity(update, &state.tool_identity);
                let blocks = Self::projected_stream_content_blocks(&state);
                if !blocks.is_empty() {
                    if let Some(obj) = synthesized.as_object_mut() {
                        obj.insert("content".to_owned(), Value::Array(blocks));
                    }
                }
                let projection = crate::adapters::Registry::builtins()
                    .get(&self.tool_id)
                    .and_then(|adapter| adapter.acp_normalize_tool_call(&synthesized));
                if let Some(proj) = projection {
                    if !matches!(proj, crate::adapters::AcpAdapterProjection::ToolSummary { .. }) {
                        let preserve_active = Self::chunk_projection_preserves_active(&proj);
                        let _ = self.apply_adapter_projection(proj, subagent, Some(cid));
                        if preserve_active {
                            self.record_projected_tool(subagent, Some(cid), &Value::Null, None, true, true);
                        }
                    }
                }
                return;
            }
        }
        // The variant is v2's; a v1 peer that sends it gets the same handling but
        // no media budget, since a v1 tool result cannot address a record.
        let mut media = match self.version() {
            WireVersion::V2 => self.record_tool_media(update, call_id),
            WireVersion::V1 => ToolMedia::default(),
        };
        let (call, refreshed_subagent) = {
            let mut timeline = guard(&self.timeline);
            let call = timeline.append_tool_content(subagent, &turn_id, update, &mut |kind, mime| media.take(kind, mime));
            let refreshed = call
                .as_ref()
                .and_then(|_| subagent.and_then(|child| timeline.refresh_subagent_summary(child)));
            (call, refreshed)
        };
        let Some(call) = call else {
            self.diagnostic("工具内容片段缺少调用编号，已忽略");
            return;
        };
        media.publish(self);
        let _order = self.order();
        self.emit_update(AcpUpdate::Tool { call: call.clone() });
        self.register_tool_session_refs(&call, subagent, &turn_id);
        if let Some(entry) = refreshed_subagent {
            self.emit_update(AcpUpdate::Item { item: AcpTimelineItem::Subagent(entry) });
        }
        self.trim_timeline();
    }

    /// Register child session ownership whenever a tool call emits
    /// `content: [{ type: "session", sessionId }]` so subsequent child updates
    /// and permission requests route to `Scope::Child` instead of `Scope::Foreign`.
    fn register_tool_session_refs(&self, call: &AcpToolCall, owner: Option<&str>, turn_id: &str) {
        let native = guard(&self.native_session_id).clone();
        for piece in &call.content {
            let AcpToolContent::Session { session_id } = piece else {
                continue;
            };
            let child_id = session_id.trim();
            if child_id.is_empty() || native.as_deref() == Some(child_id) || owner == Some(child_id) {
                continue;
            }
            let parent = {
                let mut children = guard(&self.children);
                children
                    .entry(child_id.to_owned())
                    .or_insert_with(|| owner.map(ToOwned::to_owned))
                    .clone()
            };
            let created = {
                let mut timeline = guard(&self.timeline);
                if timeline.get(&timeline::subagent_item_id(child_id)).is_some() {
                    None
                } else {
                    let mut patch = serde_json::Map::new();
                    if !call.title.trim().is_empty() {
                        patch.insert("title".into(), Value::String(call.title.clone()));
                    }
                    let mapped_state = match call.status {
                        "pending" | "in_progress" => Some("running"),
                        "completed" => Some("idle"),
                        "failed" => Some("failed"),
                        "cancelled" => Some("cancelled"),
                        _ => None,
                    };
                    if let Some(state) = mapped_state {
                        patch.insert("state".into(), Value::String(state.to_owned()));
                    }
                    patch.insert("referenceSessionId".into(), Value::String(child_id.to_owned()));
                    let entry = timeline.patch_subagent(
                        child_id,
                        parent.as_deref(),
                        turn_id,
                        &Value::Object(patch),
                    );
                    Some(entry)
                }
            };
            if let Some(entry) = created {
                let final_state = entry.state.clone();
                self.emit_update(AcpUpdate::Item { item: AcpTimelineItem::Subagent(entry) });
                if final_state.as_deref().is_some_and(is_terminal_background_state) {
                    self.settle_subagent_terminal(child_id, final_state.as_deref());
                }
            }
        }
    }

    /// The media records one tool update needs, in the order the timeline asks
    /// for them. Only a block that carries data becomes a record; a block that
    /// names nothing keeps its type and no id.
    fn record_tool_media(&self, update: &Value, call_id: Option<&str>) -> ToolMedia {
        let mut media = ToolMedia::default();
        let block = update.get("content");
        let blocks: Vec<&Value> = match block {
            Some(Value::Array(items)) => items.iter().collect(),
            Some(value @ Value::Object(_)) => vec![value],
            _ => Vec::new(),
        };
        for entry in blocks {
            let block = match entry.get("type").and_then(Value::as_str) {
                Some("content") => entry.get("content").unwrap_or(&Value::Null),
                _ => entry,
            };
            let kind = match block.get("type").and_then(Value::as_str) {
                Some("image") => "image",
                Some("audio") => "audio",
                _ => continue,
            };
            let mime_type = block.get("mimeType").and_then(Value::as_str).unwrap_or(kind);
            let bytes = block
                .get("data")
                .and_then(Value::as_str)
                .and_then(|data| base64::engine::general_purpose::STANDARD.decode(data).ok());
            let record = match bytes {
                Some(bytes) => guard(&self.media).add(kind, mime_type, "tool", Some(bytes), None, call_id),
                None => guard(&self.media).add_unavailable(kind, mime_type, "tool", "not-reported", None, call_id),
            };
            media.created.push(record);
        }
        media
    }

    /// The v2 foreground state. It is the only signal that settles a v2 turn:
    /// the prompt's own answer only confirms the user's message was inserted.
    /// A child session's state is the child's own and never drives this turn.
    fn apply_state_update(&self, update: &Value, subagent: Option<&str>) {
        let (state, stop) = match update.get("state") {
            Some(Value::String(state)) => (
                Some(state.as_str()),
                update.get("stopReason").and_then(Value::as_str),
            ),
            Some(other) => (
                other.get("state").and_then(Value::as_str),
                other.get("stopReason").and_then(Value::as_str),
            ),
            None => (None, None),
        };
        let Some(state) = state else {
            self.diagnostic("前台状态更新缺少状态，已忽略");
            return;
        };
        // The closed set of states the host acts on. Anything else is reported as
        // unknown and settles nothing: a state this host does not understand is
        // not evidence that the turn ended.
        let state = match state {
            "running" => "running",
            "requires_action" | "requiresAction" => "requires_action",
            "idle" => "idle",
            "cancelled" | "canceled" => "cancelled",
            "error" | "failed" => "failed",
            _ => "unknown",
        };
        if let Some(child) = subagent {
            let owner = guard(&self.children).get(child).cloned().flatten();
            let turn_id = self.current_turn_id();
            // The child's own stop reason belongs to the child's record.
            let mut patch = json!({ "state": state });
            if let Some(stop) = stop {
                patch["stopReason"] = Value::String(timeline::cap(stop, 100).0);
            }
            let item = {
                let mut timeline = guard(&self.timeline);
                let entry = timeline.patch_subagent(child, owner.as_deref(), &turn_id, &patch);
                AcpTimelineItem::Subagent(entry)
            };
            self.emit_update(AcpUpdate::Item { item });
            if matches!(state, "idle" | "cancelled" | "failed") {
                self.settle_subagent_terminal(child, Some(state));
            }
            return;
        }
        {
            let mut foreground = guard(&self.foreground);
            foreground.state = state;
            if state == "running" {
                foreground.stop_reason = None;
            } else if let Some(stop) = stop {
                foreground.stop_reason = Some(timeline::cap(stop, 100).0);
            }
        }
        self.apply_background(update);
        // Only an explicit terminal state of the agent ends a v2 turn: idle with
        // its own reason, cancelled, or error. `running`, `requires_action` and
        // every unknown state leave the turn open, its cards answerable and the
        // session unable to accept a second prompt — which is the truth: the
        // agent has not said it is done.
        let reason = match state {
            "idle" => Some(stop_reason(guard(&self.foreground).stop_reason.as_deref())),
            "cancelled" => Some("cancelled"),
            "failed" => Some("failed"),
            _ => None,
        };
        if let Some(reason) = reason {
            let open = {
                let mut turn = guard(&self.turn);
                match turn.as_mut() {
                    Some(turn) if turn.force_stopping => None,
                    Some(turn) if turn.phase == TurnPhase::Sent => Some((turn.id.clone(), true)),
                    // The prompt's write has not returned on the turn's own thread
                    // yet, but the agent already read it and ended the turn. The
                    // end is kept for that thread instead of being dropped, which
                    // would leave the turn running with nothing left to settle it.
                    Some(turn) if turn.phase == TurnPhase::Sending => {
                        turn.ended_while_sending = Some(reason);
                        Some((turn.id.clone(), false))
                    }
                    _ => None,
                }
            };
            if let Some((turn_id, finish_now)) = open {
                if reason == "failed" {
                    if let Some(error) = update.get("error").filter(|value| value.is_object()) {
                        let code = error.get("code").and_then(Value::as_i64);
                        let message = error.get("message").and_then(Value::as_str).map(str::trim).filter(|text| !text.is_empty());
                        if code == Some(AUTH_REQUIRED_CODE) {
                            self.require_auth(redact(message.unwrap_or("需要重新登录")));
                        } else if let Some(message) = message {
                            self.push_notice_for_turn("host", "error", "prompt_failed", format!("agent 未能完成本轮：{}", redact(message)), turn_id.clone(), None);
                        }
                    }
                }
                if finish_now {
                    self.finish_turn(&turn_id, reason);
                }
                return;
            }
            // Even without an open turn (e.g. idle auto-compaction between turns), a terminal
            // state_update must settle any lingering running root compaction.
            let compaction_status = match reason {
                "cancelled" => "cancelled",
                "failed" | "disconnected" => "failed",
                _ => "completed",
            };
            self.settle_running_compactions(None, compaction_status);
        }
        // Nothing was settled: the session's own state may still change (a card
        // answered meanwhile, or a stop that is still waiting for its result).
        // Only the run state changed, so only the status is published.
        self.settle_status();
    }

    /// The agent's background list, when it published one. An update that omits
    /// it leaves the previous report alone; an empty array is a report that
    /// nothing is running, which is not the same as never having reported.
    ///
    /// Lightweight background references (e.g. `exec-<uuid>` without kind/title)
    /// are enriched from live terminals and timeline records, and entries whose
    /// own state or linked terminal/tool/subagent has already ended are pruned so
    /// finished work never lingers permanently above the composer.
    fn apply_background(&self, update: &Value) {
        let Some(list) = update
            .get("background")
            .or_else(|| update.get("tasks"))
            .or_else(|| update.get("items"))
        else {
            return;
        };
        let terminals = guard(&self.terminals).states();
        // Read the timeline in place: a long conversation is megabytes, and an
        // agent reports its background list on every command it starts or ends.
        let timeline = guard(&self.timeline);
        let timeline_items = timeline.items();
        let mut seen = std::collections::HashSet::new();
        let mut items = Vec::new();
        for item in list.as_array().into_iter().flatten().take(timeline::MAX_BACKGROUND_ITEMS) {
            let id = if let Some(raw_id) = item.as_str() {
                timeline::cap(raw_id.trim(), 200).0
            } else {
                item.get("id")
                    .or_else(|| item.get("toolCallId"))
                    .or_else(|| item.get("terminalId"))
                    .or_else(|| item.get("sessionId"))
                    .or_else(|| item.get("processId"))
                    .or_else(|| item.get("taskId"))
                    .and_then(Value::as_str)
                    .map(|id| timeline::cap(id.trim(), 200).0)
                    .unwrap_or_default()
            };
            if id.is_empty() || !seen.insert(id.clone()) {
                continue;
            }
            let raw_kind = item
                .get("kind")
                .or_else(|| item.get("type"))
                .and_then(Value::as_str)
                .map(str::to_ascii_lowercase);
            let mut kind = match raw_kind.as_deref() {
                Some("tool" | "tool_call") => "tool",
                Some("terminal" | "exec" | "command" | "shell" | "process" | "bash") => "terminal",
                Some("session" | "subagent" | "agent") => "session",
                _ => {
                    if item.get("terminalId").is_some() {
                        "terminal"
                    } else if item.get("toolCallId").is_some() {
                        "tool"
                    } else if item.get("sessionId").is_some() {
                        "session"
                    } else {
                        "other"
                    }
                }
            };
            let mut title = item
                .get("title")
                .or_else(|| item.get("command"))
                .or_else(|| item.get("description"))
                .or_else(|| item.get("label"))
                .or_else(|| item.get("name"))
                .and_then(Value::as_str)
                .map(|title| timeline::cap(title.trim(), 300).0)
                .unwrap_or_default();
            let mut state = item
                .get("state")
                .or_else(|| item.get("status"))
                .and_then(Value::as_str)
                .map(|state| timeline::cap(state.trim(), 100).0)
                .unwrap_or_default();
            let mut session = item.get("sessionId").and_then(Value::as_str).map(|sid| timeline::cap(sid, 200).0);

            if is_terminal_background_state(&state) {
                continue;
            }

            // Cross-reference with known terminals & timeline items to enrich title/kind and drop finished ones.
            if let Some(term) = terminals.iter().find(|term| term.terminal_id == id) {
                if term.exit_status.is_some() || term.released {
                    continue;
                }
                if kind == "other" {
                    kind = "terminal";
                }
                if title.is_empty() && !term.command.is_empty() {
                    title = timeline::cap(&term.command, 300).0;
                }
                if state.is_empty() {
                    state = "running".to_owned();
                }
            }
            let mut ended = false;
            for entry in timeline_items {
                match entry {
                    AcpTimelineItem::Tool(call)
                        if call.call_id == id
                            || call.content.iter().any(|content| {
                                matches!(content, AcpToolContent::Terminal { terminal_id } if terminal_id == &id)
                            }) =>
                    {
                        if matches!(call.status, "completed" | "failed" | "cancelled") {
                            ended = true;
                            break;
                        }
                        if kind == "other" {
                            kind = if call.tool_kind == "execute" { "terminal" } else { "tool" };
                        }
                        if title.is_empty() && !call.title.is_empty() {
                            title = timeline::cap(&call.title, 300).0;
                        }
                        if state.is_empty() {
                            state = call.status.to_owned();
                        }
                    }
                    AcpTimelineItem::Subagent(sub) if sub.session_id == id => {
                        if sub.state.as_deref().is_some_and(is_terminal_background_state) {
                            ended = true;
                            break;
                        }
                        if kind == "other" {
                            kind = "session";
                        }
                        if title.is_empty() {
                            if let Some(sub_title) = sub.title.as_deref().filter(|t| !t.is_empty()) {
                                title = timeline::cap(sub_title, 300).0;
                            }
                        }
                        if state.is_empty() {
                            if let Some(sub_state) = sub.state.as_deref() {
                                state = sub_state.to_owned();
                            }
                        }
                        if session.is_none() {
                            session = Some(sub.session_id.clone());
                        }
                    }
                    _ => {}
                }
            }
            if ended {
                continue;
            }
            if kind == "other" && (id.starts_with("exec-") || id.starts_with("term-") || id.starts_with("cmd-")) {
                kind = "terminal";
            }
            items.push(AcpBackgroundItem { kind, id, title, state, session });
        }
        drop(timeline);
        let mut background = guard(&self.background);
        background.known = true;
        background.items = items;
    }

    fn prune_background_item(&self, id: &str) -> bool {
        if id.is_empty() {
            return false;
        }
        let mut background = guard(&self.background);
        let before = background.items.len();
        background.items.retain(|item| item.id != id && item.session.as_deref() != Some(id));
        background.items.len() != before
    }

    fn enrich_background_item(&self, id: &str, kind: &'static str, title: &str, state: &str) -> bool {
        if id.is_empty() {
            return false;
        }
        let mut background = guard(&self.background);
        let mut changed = false;
        for item in &mut background.items {
            if item.id == id || item.session.as_deref() == Some(id) {
                if item.kind == "other" && kind != "other" {
                    item.kind = kind;
                    changed = true;
                }
                if item.title.is_empty() && !title.is_empty() {
                    item.title = timeline::cap(title, 300).0;
                    changed = true;
                }
                if item.state.is_empty() && !state.is_empty() && !is_terminal_background_state(state) {
                    item.state = timeline::cap(state, 100).0;
                    changed = true;
                }
            }
        }
        changed
    }

    /// `replay_complete` closes the replay it belongs to and nothing else: it
    /// is not an idle state and does not end a turn. Items that arrived during
    /// the replay already merged with the live ones by their entity key.
    fn replay_complete(&self) {
        if !self.replaying.swap(false, Ordering::SeqCst) {
            self.diagnostic("收到重复的回放完成通知，已忽略");
            return;
        }
        *guard(&self.resume) = "resumed";
        *guard(&self.foreground) = AcpForeground::default();
        self.settle_all_running_compactions("completed");
        self.settle_replayed_running_subagents("completed");
        self.settle_state();
    }

    /// Settle any subagents still left in an active state at the end of a
    /// historical replay (`session/load` or v2 `replay_complete`) so archived
    /// background subagents without a trailing return frame never stay stuck
    /// at "running". Already-settled subagents (completed/failed/cancelled)
    /// are left untouched.
    fn settle_replayed_running_subagents(&self, state: &'static str) {
        let _order = self.order();
        let active_targets: Vec<(String, Option<String>)> = {
            let timeline = guard(&self.timeline);
            timeline
                .items()
                .iter()
                .filter_map(|item| match item {
                    AcpTimelineItem::Subagent(sub) if subagent_is_active_state(sub.state.as_deref()) => {
                        Some((sub.session_id.clone(), sub.parent.clone()))
                    }
                    _ => None,
                })
                .collect()
        };
        if active_targets.is_empty() {
            return;
        }
        let turn_id = self.current_turn_id();
        let settled: Vec<AcpSubagent> = {
            let mut timeline = guard(&self.timeline);
            active_targets
                .iter()
                .map(|(sid, owner)| {
                    timeline.patch_subagent(sid, owner.as_deref(), &turn_id, &json!({ "state": state }))
                })
                .collect()
        };
        for entry in settled {
            let sid = entry.session_id.clone();
            self.emit_update(AcpUpdate::Item { item: AcpTimelineItem::Subagent(entry) });
            if is_terminal_background_state(state) {
                self.settle_subagent_terminal(&sid, Some(state));
            }
        }
        self.trim_timeline();
    }

    /// Plans and compactions, keyed by their own id inside their session.
    fn apply_plan_or_compaction(&self, kind: &str, update: &Value, subagent: Option<&str>) {
        let turn_id = self.current_turn_id();
        let plan_id = update.get("planId").and_then(Value::as_str).unwrap_or_default();
        match kind {
            // A v1 plan has no id: it replaces the one plan of its session, and
            // the pinned panel is where it shows. It gets no timeline entry, so
            // the same plan is never drawn twice.
            "plan" => {
                let entries = capabilities::parse_plan(update);
                if subagent.is_none() {
                    *guard(&self.plan) = entries.clone();
                    self.emit_update(AcpUpdate::Plan { entries });
                }
            }
            "plan_update" => {
                let entries = capabilities::parse_plan(update);
                // An update that omits `markdown` keeps what the plan had; `null`
                // clears it; a string replaces it.
                let markdown = patch_text(update, "markdown");
                let owner = subagent.and_then(|child| guard(&self.children).get(child).cloned().flatten());
                let (item, child_item) = {
                    let mut timeline = guard(&self.timeline);
                    let item = timeline.upsert_plan(subagent, &turn_id, plan_id, entries.clone(), markdown);
                    let child_item = subagent.map(|child| {
                        AcpTimelineItem::Subagent(timeline.sync_subagent_plan(child, owner.as_deref(), &turn_id))
                    });
                    (item, child_item)
                };
                if subagent.is_none() {
                    // The legacy one-plan field follows the newest plan; the
                    // event that carries the change is the plan item itself.
                    *guard(&self.plan) = entries;
                }
                self.emit_update(AcpUpdate::Item { item: AcpTimelineItem::Plan(item) });
                if let Some(child_item) = child_item {
                    self.emit_update(AcpUpdate::Item { item: child_item });
                }
            }
            "plan_removed" => {
                if plan_id.is_empty() {
                    self.diagnostic("计划移除缺少计划编号，已忽略");
                    return;
                }
                let owner = subagent.and_then(|child| guard(&self.children).get(child).cloned().flatten());
                let (removed, child_item) = {
                    let mut timeline = guard(&self.timeline);
                    let removed = timeline.remove_plan(subagent, plan_id);
                    let child_item = if removed.is_some() {
                        subagent.map(|child| {
                            AcpTimelineItem::Subagent(timeline.sync_subagent_plan(child, owner.as_deref(), &turn_id))
                        })
                    } else {
                        None
                    };
                    (removed, child_item)
                };
                if removed.is_none() {
                    self.diagnostic("计划移除指向未知计划，已忽略");
                    return;
                }
                if subagent.is_none() {
                    let entries: Vec<AcpPlanEntry> = guard(&self.timeline)
                        .plans()
                        .into_iter()
                        .filter(|plan| plan.subagent.is_none())
                        .flat_map(|plan| plan.entries)
                        .collect();
                    *guard(&self.plan) = entries.clone();
                    self.emit_update(AcpUpdate::Plan { entries });
                }
                if let Some(child_item) = child_item {
                    self.emit_update(AcpUpdate::Item { item: child_item });
                }
                // The item is gone; a snapshot is what removes it from a view.
                self.publish();
            }
            _ => {
                let Some(compaction_id) = update.get("compactionId").and_then(Value::as_str) else {
                    self.diagnostic("压缩更新缺少标识，已忽略");
                    return;
                };
                let status = update.get("status").and_then(Value::as_str);
                let summary = if kind == "compaction_summary_chunk" {
                    update.get("content").and_then(|content| match content {
                        Value::String(text) => Some(text.as_str()),
                        other => other.get("text").and_then(Value::as_str),
                    })
                } else {
                    update.get("summary").and_then(Value::as_str)
                };
                let progress = update.get("progress").and_then(Value::as_u64);
                let item = guard(&self.timeline).upsert_compaction(subagent, &turn_id, compaction_id, status, summary, progress);
                if subagent.is_none() {
                    if item.status == "running" {
                        let current_used = guard(&self.info).usage.as_ref().map(|usage| usage.used);
                        let mut baseline = guard(&self.compaction_baseline_used);
                        if baseline.is_none() {
                            *baseline = current_used;
                        }
                    } else if !guard(&self.timeline).has_running_compaction(None) {
                        *guard(&self.compaction_baseline_used) = None;
                    }
                }
                self.emit_update(AcpUpdate::Item { item: AcpTimelineItem::Compaction(item) });
            }
        }
        self.trim_timeline();
    }

    /// Auto-settle any still-running compaction entries in `subagent` scope and
    /// emit item deltas so the UI never stays stuck on a stale running indicator.
    fn settle_running_compactions(&self, subagent: Option<&str>, status: &'static str) {
        let settled = guard(&self.timeline).settle_running_compactions(subagent, status);
        if settled.is_empty() {
            return;
        }
        if subagent.is_none() {
            *guard(&self.compaction_baseline_used) = None;
        }
        for item in settled {
            self.emit_update(AcpUpdate::Item { item: AcpTimelineItem::Compaction(item) });
        }
    }

    /// Auto-settle all running compaction entries across root and child scopes
    /// (e.g. when a historical replay finishes).
    fn settle_all_running_compactions(&self, status: &'static str) {
        let settled = guard(&self.timeline).settle_all_running_compactions(status);
        if settled.is_empty() {
            return;
        }
        *guard(&self.compaction_baseline_used) = None;
        for item in settled {
            self.emit_update(AcpUpdate::Item { item: AcpTimelineItem::Compaction(item) });
        }
    }

    /// A notice the agent itself announced. It keeps `source: "agent"` so the
    /// view never words it as this host's own report.
    fn apply_agent_notice(&self, update: &Value, subagent: Option<&str>) {
        let text = update
            .get("text")
            .or_else(|| update.get("message"))
            .and_then(Value::as_str)
            .map(|text| timeline::cap(text, 4_000).0);
        let Some(text) = text.filter(|text| !text.trim().is_empty()) else {
            self.diagnostic("会话通知缺少正文，已忽略");
            return;
        };
        let level = match update.get("level").and_then(Value::as_str) {
            Some("warning") => "warning",
            Some("error") => "error",
            _ => "info",
        };
        let code = match update.get("code").and_then(Value::as_str) {
            Some(code) if code.chars().count() <= 60 => Some(code),
            _ => None,
        };
        // A notice the agent sent while replaying history is history: it was
        // shown once when it happened and is not shown again.
        if self.replaying.load(Ordering::SeqCst) {
            self.diagnostic("回放中的会话通知不回放");
            return;
        }
        let code = code.map(|code| self.intern_notice_code(code)).unwrap_or("");
        self.push_notice("agent", level, code, text, subagent);
        self.trim_timeline();
    }

    /// Keep one of the agent's own notice codes as a stable word. The set is
    /// bounded: once full, a new code is reported as free text instead.
    fn intern_notice_code(&self, code: &str) -> &'static str {
        let mut known = guard(&self.agent_notice_codes);
        if let Some(found) = known.iter().copied().find(|known| *known == code) {
            return found;
        }
        if known.len() >= timeline::MAX_AGENT_NOTICE_CODES {
            return "";
        }
        let leaked: &'static str = Box::leak(code.to_owned().into_boxed_str());
        known.push(leaked);
        leaked
    }

    /// A v2 display terminal: `terminal_update` opens or patches the record,
    /// `terminal_output_chunk` appends bytes. Nothing is executed, no file is
    /// written and no process exists here — this is an agent-owned record shown
    /// read-only, exactly like one described through `_meta`.
    fn apply_display_terminal(&self, kind: &str, update: &Value, subagent: Option<&str>) {
        let Some(id) = update
            .get("terminalId")
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty())
            .map(|id| timeline::cap(id, 200).0)
        else {
            self.diagnostic("终端更新缺少终端编号，已忽略");
            return;
        };
        let _order = self.order();
        let opened = {
            let mut terminals = guard(&self.terminals);
            let command = update.get("command").and_then(Value::as_str).unwrap_or_default();
            let cwd = update
                .get("cwd")
                .and_then(Value::as_str)
                .filter(|cwd| !cwd.is_empty());
            let fallback_cwd = crate::safe_fs::display(&self.directory);
            terminals.open_display(&id, command, cwd, &fallback_cwd, subagent)
        };
        let (terminal, changed) = match opened {
            Ok(pair) => pair,
            Err(()) => {
                self.diagnostic("终端更新指向本机启动的终端，已忽略");
                return;
            }
        };
        // Only publish the full terminal record when it is new or its metadata
        // (command/cwd) changed: emitting it on every `terminal_output_chunk`
        // would re-send the entire accumulated buffer on every chunk (O(N^2)).
        if changed {
            self.emit_update(AcpUpdate::Terminal { terminal });
        }
        // Only a terminal object that published `cancel` may be stopped by the
        // user; a later update that withdraws it takes the action away.
        if let Some(cancel) = timeline::capabilities_of(update) {
            let cancel = cancel.iter().any(|name| name == "cancel");
            if let Some(terminal) = guard(&self.terminals).set_cancel(&id, cancel) {
                self.emit_update(AcpUpdate::Terminal { terminal });
            }
        }
        if kind == "terminal_output_chunk" {
            // ACP v2 defines `terminal_output_chunk.data` with `contentEncoding: "base64"`
            // (RFC 4648). Keep `dataBase64` as an accepted alias for older fixtures.
            let encoded = update
                .get("dataBase64")
                .or_else(|| update.get("data"))
                .and_then(Value::as_str);
            let bytes = match encoded {
                Some("") => Vec::new(),
                Some(encoded) => match base64::engine::general_purpose::STANDARD.decode(encoded) {
                    Ok(bytes) => bytes,
                    Err(_) => {
                        self.diagnostic("终端输出片段不是有效的 base64，已忽略");
                        return;
                    }
                },
                None => Vec::new(),
            };
            if let Some((text, dropped, truncated)) = guard(&self.terminals).display_output(&id, &bytes) {
                if !text.is_empty() || dropped > 0 {
                    self.emit_update(AcpUpdate::TerminalOutput {
                        terminal_id: id.clone(),
                        text,
                        dropped,
                        truncated,
                        exit_status: None,
                        released: false,
                    });
                }
            }
        } else if let Some(output) = update.get("output").filter(|value| !value.is_null()) {
            // ACP v2 `terminal_update.output` carries an authoritative snapshot
            // `{ data: "<base64>", truncated?: bool }` (or a base64 string).
            let encoded = output
                .as_str()
                .or_else(|| output.get("dataBase64").and_then(Value::as_str))
                .or_else(|| output.get("data").and_then(Value::as_str));
            let truncated = output.get("truncated").and_then(Value::as_bool).unwrap_or(false);
            if let Some(encoded) = encoded {
                match base64::engine::general_purpose::STANDARD.decode(encoded) {
                    Ok(bytes) => {
                        if let Some(terminal) = guard(&self.terminals).display_replace(&id, &bytes, truncated) {
                            self.emit_update(AcpUpdate::Terminal { terminal });
                        }
                    }
                    Err(_) => {
                        self.diagnostic("终端输出快照不是有效的 base64，已忽略");
                    }
                }
            }
        }
        let exit = update.get("exitStatus").or_else(|| update.get("exit"));
        let released = update.get("released").and_then(Value::as_bool).unwrap_or(false);
        if let Some(report) = exit.filter(|value| !value.is_null()) {
            if let Some((text, dropped, truncated)) = guard(&self.terminals).display_flush(&id) {
                self.emit_update(AcpUpdate::TerminalOutput {
                    terminal_id: id.clone(),
                    text,
                    dropped,
                    truncated,
                    exit_status: None,
                    released: false,
                });
            }
            let status = AcpTerminalExit {
                exit_code: report.get("exitCode").and_then(Value::as_i64).and_then(|code| i32::try_from(code).ok()),
                signal: report.get("signal").and_then(Value::as_str).map(|signal| timeline::cap(signal, 100).0),
            };
            let exited = guard(&self.terminals).display_exit(&id, status, true);
            if let Some(terminal) = exited {
                self.emit_update(AcpUpdate::TerminalOutput {
                    terminal_id: id.clone(),
                    text: String::new(),
                    dropped: 0,
                    truncated: terminal.truncated,
                    exit_status: terminal.exit_status.clone(),
                    released: terminal.released,
                });
                if self.prune_background_item(&id) {
                    self.publish_status();
                }
            }
        } else if released {
            if let Some((text, dropped, truncated)) = guard(&self.terminals).display_flush(&id) {
                self.emit_update(AcpUpdate::TerminalOutput {
                    terminal_id: id.clone(),
                    text,
                    dropped,
                    truncated,
                    exit_status: None,
                    released: false,
                });
            }
            let released_term = guard(&self.terminals).release_display(&id);
            if let Some(terminal) = released_term {
                self.emit_update(AcpUpdate::TerminalOutput {
                    terminal_id: id.clone(),
                    text: String::new(),
                    dropped: 0,
                    truncated: terminal.truncated,
                    exit_status: terminal.exit_status.clone(),
                    released: true,
                });
                if self.prune_background_item(&id) {
                    self.publish_status();
                }
            }
        } else if let Some(command) = update.get("command").and_then(Value::as_str).filter(|cmd| !cmd.is_empty()) {
            if self.enrich_background_item(&id, "terminal", command, "running") {
                self.publish_status();
            }
        }
    }

    /// Updates that describe a child session itself rather than the
    /// conversation: its plan, commands, settings, title and usage stay with the
    /// child. Its commands are never offered as this conversation's input.
    fn apply_child_update(&self, kind: &str, update: &Value, child: Option<&str>) {
        let Some(child) = child else { return };
        match kind {
            "plan" => {
                let entries = capabilities::parse_plan(update);
                let owner = guard(&self.children).get(child).cloned().flatten();
                let turn_id = self.current_turn_id();
                let (item, child_item) = {
                    let mut timeline = guard(&self.timeline);
                    let plan = timeline.upsert_plan(Some(child), &turn_id, "", entries.clone(), None);
                    // The child's own record carries its plan, so a view that
                    // opens the child reads it there and not in the parent's.
                    let mut entry = timeline.patch_subagent(child, owner.as_deref(), &turn_id, &json!({}));
                    entry.plan = entries;
                    timeline.upsert(AcpTimelineItem::Subagent(entry.clone()));
                    (AcpTimelineItem::Plan(plan), AcpTimelineItem::Subagent(entry))
                };
                self.emit_update(AcpUpdate::Item { item });
                self.emit_update(AcpUpdate::Item { item: child_item });
            }
            "usage_update" => {
                let Some(mut usage) = capabilities::parse_usage(update) else {
                    self.diagnostic("子会话用量更新缺少字段，已忽略");
                    return;
                };
                let extra_meta = crate::adapters::Registry::builtins()
                    .get(&self.tool_id)
                    .and_then(|adapter| adapter.acp_extract_usage_meta(update));
                usage.meta = capabilities::merge_usage_meta(usage.meta, extra_meta);
                let owner = guard(&self.children).get(child).cloned().flatten();
                let turn_id = self.current_turn_id();
                let item = {
                    let mut timeline = guard(&self.timeline);
                    let mut entry = timeline.patch_subagent(child, owner.as_deref(), &turn_id, &json!({}));
                    entry.usage = Some(usage);
                    timeline.upsert(AcpTimelineItem::Subagent(entry.clone()));
                    AcpTimelineItem::Subagent(entry)
                };
                self.emit_update(AcpUpdate::Item { item });
            }
            "config_option_update" => {
                let value = update.get("configOptions").unwrap_or(&Value::Null);
                let (options, diagnostics) = match self.version() {
                    WireVersion::V1 => (protocol::v1::config_options(value), Vec::new()),
                    WireVersion::V2 => protocol::v2::config_options(value),
                };
                for line in diagnostics {
                    self.diagnostic(&line);
                }
                let owner = guard(&self.children).get(child).cloned().flatten();
                let turn_id = self.current_turn_id();
                let item = {
                    let mut timeline = guard(&self.timeline);
                    let mut entry = timeline.patch_subagent(child, owner.as_deref(), &turn_id, &json!({}));
                    // The child's configuration belongs to the child: it never
                    // replaces this conversation's own controls.
                    entry.config = options;
                    timeline.upsert(AcpTimelineItem::Subagent(entry.clone()));
                    AcpTimelineItem::Subagent(entry)
                };
                self.emit_update(AcpUpdate::Item { item });
            }
            "session_info_update" => {
                if let Some(title_patch) = update.get("title") {
                    if title_patch.is_null() || title_patch.as_str().is_some() {
                        let owner = guard(&self.children).get(child).cloned().flatten();
                        let turn_id = self.current_turn_id();
                        let item = {
                            let mut timeline = guard(&self.timeline);
                            let entry = timeline.patch_subagent(
                                child,
                                owner.as_deref(),
                                &turn_id,
                                &json!({ "title": title_patch }),
                            );
                            AcpTimelineItem::Subagent(entry)
                        };
                        self.emit_update(AcpUpdate::Item { item });
                    }
                }
            }
            "available_commands_update" | "current_mode_update" => {
                // Kept out of this conversation's own settings on purpose: a
                // child's commands are not the parent's, and the parent's input
                // must never offer them.
                self.diagnostic("子会话的命令与模式更新不进入父会话");
            }
            "prompt_suggestions_update" => {
                // Child prompt suggestions stay isolated from the main composer.
            }
            _ => {}
        }
    }

    /// Find an adapter-projected provisional subagent (still keyed by `toolCallId`)
    /// that corresponds to an incoming native `subagent_update` so the two merge
    /// cleanly into one card instead of showing duplicate running cards.
    fn find_provisional_subagent_for_native(
        &self,
        child: &str,
        owner: Option<&str>,
        turn_id: &str,
        update: &Value,
    ) -> Option<String> {
        let explicit_call_id = ["toolCallId", "callId", "parentToolCallId"]
            .iter()
            .find_map(|key| update.get(*key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()));
        let provisional_ids: std::collections::HashSet<String> = {
            let map = guard(&self.projected_tools);
            if let Some(cid) = explicit_call_id {
                let key = Self::projected_tool_key(owner, cid);
                if let Some(prov) = map
                    .get(&key)
                    .and_then(|state| state.subagent_session_id.as_deref())
                    .filter(|prov| *prov != child)
                {
                    return Some(prov.to_owned());
                }
            }
            map.iter()
                .filter_map(|((scope, cid), state)| {
                    if scope.as_deref() == owner
                        && state.subagent_session_id.as_deref() == Some(cid.as_str())
                        && cid != child
                    {
                        Some(cid.clone())
                    } else {
                        None
                    }
                })
                .collect()
        };
        let timeline = guard(&self.timeline);
        // Reconcile if another card already references this exact child session id.
        if let Some(matched) = timeline.items().iter().find_map(|item| match item {
            AcpTimelineItem::Subagent(s)
                if s.session_id != child && s.reference_session_id.as_deref() == Some(child) =>
            {
                Some(s.session_id.clone())
            }
            _ => None,
        }) {
            return Some(matched);
        }
        if timeline.get(&timeline::subagent_item_id(child)).is_some() || provisional_ids.is_empty() {
            return None;
        }
        let candidates: Vec<&AcpSubagent> = timeline
            .items()
            .iter()
            .filter_map(|item| match item {
                AcpTimelineItem::Subagent(s)
                    if provisional_ids.contains(&s.session_id)
                        && s.reference_session_id.is_none()
                        && s.parent.as_deref() == owner
                        && s.turn_id == turn_id =>
                {
                    Some(s)
                }
                _ => None,
            })
            .collect();
        if candidates.is_empty() {
            return None;
        }
        let u_title = update.get("title").and_then(Value::as_str);
        let u_desc = update.get("description").and_then(Value::as_str);
        let u_role = update.get("role").and_then(Value::as_str);
        let u_type = update
            .get("agentType")
            .or_else(|| update.get("agent_type"))
            .and_then(Value::as_str);
        let u_state = match update.get("state") {
            Some(Value::String(text)) => Some(text.as_str()),
            Some(other) => other.get("state").and_then(Value::as_str),
            None => None,
        };
        let incoming_active = subagent_is_active_state(u_state);
        if let Some(matched) =
            select_reconcile_candidate(&candidates, u_title, u_desc, u_role, u_type, incoming_active)
        {
            return Some(matched.session_id.clone());
        }
        // Sparse native update (no title/description/role/type): reconcile only when
        // incoming is active and there is a single active provisional projected subagent in this turn.
        if incoming_active
            && normalize_subagent_match_text(u_title).is_none()
            && normalize_subagent_match_text(u_desc).is_none()
            && normalize_subagent_match_text(u_role).is_none()
            && normalize_subagent_match_text(u_type).is_none()
        {
            let active: Vec<&AcpSubagent> = candidates
                .into_iter()
                .filter(|s| subagent_is_active_state(s.state.as_deref()))
                .collect();
            if active.len() == 1 {
                return Some(active[0].session_id.clone());
            }
        }
        None
    }

    /// Find an already-registered native subagent in the same turn and owner
    /// scope when a provisional adapter projection arrives after `subagent_update`.
    fn find_native_subagent_for_provisional(
        &self,
        owner: Option<&str>,
        turn_id: &str,
        proj: &crate::adapters::AcpSubagentProjection,
    ) -> Option<String> {
        let bound_ids: std::collections::HashSet<String> = guard(&self.projected_tools)
            .iter()
            .filter_map(|((scope, _), state)| {
                if scope.as_deref() == owner {
                    state.subagent_session_id.clone()
                } else {
                    None
                }
            })
            .collect();
        let timeline = guard(&self.timeline);
        let candidates: Vec<&AcpSubagent> = timeline
            .items()
            .iter()
            .filter_map(|item| match item {
                AcpTimelineItem::Subagent(s)
                    if s.parent.as_deref() == owner
                        && s.turn_id == turn_id
                        && !bound_ids.contains(&s.session_id) =>
                {
                    Some(s)
                }
                _ => None,
            })
            .collect();
        if candidates.is_empty() {
            return None;
        }
        let incoming_active = subagent_is_active_state(proj.state.as_deref());
        select_reconcile_candidate(
            &candidates,
            proj.title.as_deref(),
            proj.description.as_deref(),
            proj.role.as_deref(),
            proj.agent_type.as_deref(),
            incoming_active,
        )
        .map(|s| s.session_id.clone())
    }

    /// Register or patch a child session. The first announcement fixes the
    /// child's owner; a later update patches only the fields it names, and can
    /// never move the child under another parent, make it its own parent or
    /// point it at the conversation itself.
    fn register_subagent(&self, update: &Value, owner: Option<&str>) {
        let update_kind = update.get("sessionUpdate").and_then(Value::as_str).unwrap_or_default();
        let explicit_child = ["sessionId", "subagentSessionId", "childSessionId", "agentSessionId"]
            .iter()
            .find_map(|key| update.get(*key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()));
        let Some(child) = explicit_child else {
            if update_kind == "subagent_state_update" {
                if let Some(child_from_scope) = owner {
                    self.apply_state_update(update, Some(child_from_scope));
                    return;
                }
            }
            self.diagnostic("子会话更新缺少会话编号，已忽略");
            return;
        };
        if update_kind == "subagent_state_update" && owner == Some(child) {
            self.apply_state_update(update, Some(child));
            return;
        }
        let native = guard(&self.native_session_id).clone();
        if native.as_deref() == Some(child) || owner == Some(child) {
            self.diagnostic("子会话更新指向会话自身，已忽略");
            return;
        }
        let turn_id = self.current_turn_id();
        let reconciled_prov = self.find_provisional_subagent_for_native(child, owner, &turn_id, update);
        if let Some(prov_id) = reconciled_prov.as_deref() {
            let mut map = guard(&self.projected_tools);
            for ((scope, _), state) in map.iter_mut() {
                if scope.as_deref() == owner && state.subagent_session_id.as_deref() == Some(prov_id) {
                    state.subagent_session_id = Some(child.to_owned());
                }
            }
        }
        let parent = {
            let mut children = guard(&self.children);
            let migrated_owner = reconciled_prov
                .as_deref()
                .and_then(|prov| children.remove(prov))
                .unwrap_or_else(|| owner.map(ToOwned::to_owned));
            children
                .entry(child.to_owned())
                .or_insert(migrated_owner)
                .clone()
        };
        let _order = self.order();
        let (item, final_state, migrated_provisional) = {
            let mut timeline = guard(&self.timeline);
            let mut merged = update.as_object().cloned().unwrap_or_default();
            if update_kind == "subagent_spawned" && !merged.contains_key("state") {
                merged.insert("state".into(), Value::String("running".into()));
            }
            let mut migrated = false;
            if let Some(prov_id) = reconciled_prov.as_deref() {
                let prov_item_id = timeline::subagent_item_id(prov_id);
                if let Some(AcpTimelineItem::Subagent(old)) = timeline.get(&prov_item_id).cloned() {
                    merge_subagent_fallback_metadata(&mut merged, &old);
                    migrated = timeline.remove(&prov_item_id);
                }
            }
            let entry = timeline.patch_subagent(child, parent.as_deref(), &turn_id, &Value::Object(merged));
            let final_state = entry.state.clone();
            (AcpTimelineItem::Subagent(entry), final_state, migrated)
        };
        if migrated_provisional {
            self.trim_timeline();
            self.publish();
        } else {
            self.emit_update(AcpUpdate::Item { item });
        }
        if final_state.as_deref().is_some_and(is_terminal_background_state) {
            self.settle_subagent_terminal(child, final_state.as_deref());
        }
    }

    /// Start one turn. Only one turn may run at a time; a failure to send is
    /// reported to the caller instead of becoming a silent gap. The turn has no
    /// deadline: it ends with the agent's answer, its exit or the user's stop.
    fn begin_turn(self: &Arc<Self>, text: &str, attachments: &[AcpAttachment], idempotency_key: Option<&str>) -> Result<(), String> {
        if matches!(*guard(&self.state), "starting" | "auth_required") {
            return Err("会话尚未建立，请先完成登录或等待连接".into());
        }
        // A key belongs to one submission: it is kept for this attempt only and
        // spent by the prompt below.
        *guard(&self.next_idempotency_key) = idempotency_key.map(|key| timeline::cap(key, 200).0);
        // A prompt is real-time by definition: whatever the replay still had to
        // deliver has been overtaken by this submission.
        self.replaying.store(false, Ordering::SeqCst);
        // Images are checked before a turn exists: a refused attachment never
        // opens a turn the agent will not see.
        self.check_attachments(attachments)?;
        // Hydrate persisted checkpoints and advance `self.seq` before minting
        // `turn_id` so resumed sessions never collide with pre-restart turns.
        self.hydrate_checkpoints_if_needed();
        let turn_id = {
            let mut turn = guard(&self.turn);
            if turn.is_some() {
                return Err("当前轮次尚未结束，请先停止或等待结果".into());
            }
            let mut turn_id = format!("turn-{}", self.next_seq());
            while self.has_checkpoint_turn_id(&turn_id) {
                turn_id = format!("turn-{}", self.next_seq());
            }
            *turn = Some(Turn {
                id: turn_id.clone(),
                cancel_requested: false,
                phase: TurnPhase::Preparing,
                ended_while_sending: None,
                prompt_request_id: None,
                force_stopping: false,
            });
            turn_id
        };
        // The user's message enters the timeline first, so an approval card
        // its attachment raises stands after the message that caused it. The
        // labels are provisional until the files are resolved.
        let message_id = format!("{turn_id}-user");
        let (capped, truncated) = timeline::cap(text, timeline::MAX_MESSAGE_CHARS);
        let user_message = |labels: Vec<AcpAttachmentLabel>| {
            AcpTimelineItem::Message(AcpMessage {
                id: message_id.clone(),
                role: "user",
                text: capped.clone(),
                truncated,
                turn_id: turn_id.clone(),
                subagent: None,
                attachments: labels,
                sender: None,
                recipient: None,
                protocol_bound: false,
                steer_confirmed: false,
                cursor: None,
            })
        };
        let provisional: Vec<AcpAttachmentLabel> = attachments
            .iter()
            .map(|attachment| match attachment {
                AcpAttachment::Image { mime_type, .. } => {
                    AcpAttachmentLabel { kind: "image", name: mime_type.clone(), delivery: None }
                }
                AcpAttachment::Audio { mime_type, .. } => {
                    AcpAttachmentLabel { kind: "audio", name: mime_type.clone(), delivery: None }
                }
                AcpAttachment::File { path } => {
                    AcpAttachmentLabel { kind: "file", name: path.replace('\\', "/"), delivery: None }
                }
            })
            .collect();
        {
            let _order = self.order();
            let cleared_suggestions = {
                let mut current = guard(&self.suggestions);
                if current.is_empty() {
                    false
                } else {
                    current.clear();
                    true
                }
            };
            if cleared_suggestions {
                self.emit_update(AcpUpdate::Suggestions { suggestions: Vec::new() });
            }
            let item = user_message(provisional.clone());
            guard(&self.timeline).upsert(item.clone());
            self.emit_update(AcpUpdate::Item { item });
            self.settle_status();
        }
        // A file outside the directory asks for approval under this turn, so
        // the turn exists before the files are resolved. Any refusal ends the
        // turn before anything reached the agent.
        let built = self.prompt_blocks(text, attachments).and_then(|built| {
            // A stop that arrived while an attachment waited for approval
            // ends the turn here: the prompt was never sent. Otherwise the
            // turn commits to sending, under the same lock a stop checks.
            let mut turn = guard(&self.turn);
            match turn.as_mut() {
                Some(turn) if turn.id == turn_id && !turn.cancel_requested => {
                    turn.phase = TurnPhase::Sending;
                    Ok(built)
                }
                _ => Err("本轮已停止，提示词没有发送".to_string()),
            }
        });
        let (blocks, labels) = match built {
            Ok(built) => built,
            Err(error) => {
                {
                    let mut turn = guard(&self.turn);
                    if turn.as_ref().is_some_and(|turn| turn.id == turn_id) {
                        *turn = None;
                    }
                }
                // Nothing reached the agent: the message leaves the timeline.
                guard(&self.timeline).remove(&message_id);
                self.settle_state();
                return Err(error);
            }
        };
        if labels != provisional {
            let _order = self.order();
            let item = user_message(labels);
            guard(&self.timeline).upsert(item.clone());
            self.emit_update(AcpUpdate::Item { item });
            self.settle_status();
        }
        // Images and recordings the user attached are held as media of this
        // conversation before they leave, and bound to the message: a later
        // snapshot or replay then shows the picture with its own message instead
        // of guessing by arrival order (R25).
        let mut has_media = false;
        for attachment in attachments {
            let (kind, mime_type, data_base64) = match attachment {
                AcpAttachment::Image { mime_type, data_base64 } => ("image", mime_type, data_base64),
                AcpAttachment::Audio { mime_type, data_base64 } => ("audio", mime_type, data_base64),
                AcpAttachment::File { .. } => continue,
            };
            let bytes = base64::engine::general_purpose::STANDARD.decode(data_base64).ok();
            match bytes {
                Some(bytes) => guard(&self.media).add(kind, mime_type, "user", Some(bytes), Some(&message_id), None),
                None => guard(&self.media).add_unavailable(kind, mime_type, "user", "undecodable", Some(&message_id), None),
            };
            has_media = true;
        }
        if has_media {
            self.publish_media();
        }
        let native = guard(&self.native_session_id).clone().unwrap_or_default();
        // A key only ever belongs to one submission: it is sent with the retry
        // the user asked for, and never with a fresh prompt of its own.
        let idempotency = guard(&self.next_idempotency_key).take();
        let params = match self.version() {
            WireVersion::V1 => protocol::v1::prompt(&native, &blocks),
            WireVersion::V2 => protocol::v2::prompt(&native, &blocks, idempotency.as_deref()),
        };
        // The submission is on its way: until the agent answers, nothing is known
        // about whether it was inserted. The state rides on the publish the turn
        // start already causes, so a prompt does not cost an extra snapshot.
        {
            let mut foreground = guard(&self.foreground);
            foreground.insertion.state = "sent";
            foreground.insertion.message_id = Some(message_id.clone());
            foreground.insertion.idempotency_key = idempotency.clone();
        }
        *guard(&self.prompt_echo) = Some(LocalPromptEcho::new(turn_id.clone(), message_id.clone(), &capped, attachments));
        // Capture a read-only local Git checkpoint before the prompt runs.
        self.capture_checkpoint_before_turn(&turn_id, text);
        // The prompt must be written before this returns: a stop or a second
        // turn issued right after must never overtake it on the wire.
        let (prompt_request_id, receiver) = match self.send_request("session/prompt", params) {
            Ok(pair) => pair,
            Err(error) => {
                *guard(&self.turn) = None;
                *guard(&self.prompt_echo) = None;
                guard(&self.foreground).insertion.state = "failed";
                self.settle_status();
                return Err(error);
            }
        };
        #[cfg(test)]
        test_hooks::pause_after_prompt_write();
        // A stop that arrived while the prompt was being written left the
        // cancel to this thread, so it follows the prompt on the wire.
        let (stop_requested, ended, force_stopping) = {
            let mut turn = guard(&self.turn);
            match turn.as_mut() {
                Some(turn) if turn.id == turn_id => {
                    turn.phase = TurnPhase::Sent;
                    if turn.force_stopping {
                        (false, None, true)
                    } else {
                        turn.prompt_request_id = Some(prompt_request_id);
                        (turn.cancel_requested, turn.ended_while_sending.take(), false)
                    }
                }
                _ => {
                    // Distinguish a deliberate force-stop (already settled) from an
                    // unexpected agent disconnect during send (where `exited()` cleared
                    // `self.turn` before we spawned the waiter thread, so we must still
                    // settle insertion state and record the disconnected turn end).
                    let forced = guard(&self.force_stopped_turns).contains(&turn_id);
                    (false, None, forced)
                }
            }
        };
        if force_stopping {
            guard(&self.requests).remove(&prompt_request_id);
            return Ok(());
        }
        if ended.is_none() && !stop_requested && self.ssh_owner.is_none() {
            let _order = self.order();
            if self.current_turn_id() == turn_id {
                guard(&self.foreground).action_turn_id = Some(turn_id.clone());
                self.publish_status();
            }
        }
        if let Some(reason) = ended {
            // The agent ended the turn before the write returned here: it is
            // over, and no cancel follows it.
            self.finish_turn(&turn_id, reason);
        } else if stop_requested {
            let params = match self.version() {
                WireVersion::V1 => protocol::v1::cancel(&native),
                WireVersion::V2 => protocol::v2::cancel(&native),
            };
            let _ = self.write_value(&json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": params }));
        }
        let session = Arc::clone(self);
        std::thread::spawn(move || {
            // No deadline: a long turn is still a turn. The sender is dropped
            // or answered with a local error when the agent exits; only that
            // is a lost connection. The agent's own error reply ends the turn
            // as failed and the session stays usable; an auth_required reply
            // waits for a login instead, keeping the protocol session.
            let reply = receiver.recv();
            if guard(&session.force_stopped_turns).remove(&turn_id) {
                return;
            }
            let reason = match &reply {
                Ok(Ok(result)) => stop_reason(result.get("stopReason").and_then(Value::as_str)),
                Ok(Err(error)) if error.reply && session.needs_login(error, false) => {
                    // Waiting for the login first: the turn's end then
                    // settles into auth_required, never briefly into ready.
                    session.require_auth(redact(&error.message));
                    "failed"
                }
                Ok(Err(error)) if error.reply => {
                    session.push_notice_for_turn("host", "error", "prompt_failed", format!("agent 未能完成本轮：{}", redact(&error.message)), turn_id.clone(), None);
                    "failed"
                }
                Ok(Err(error)) => {
                    session.notice("error", "", error.message.clone());
                    "disconnected"
                }
                Err(_) => "disconnected",
            };
            // v2: the prompt's answer confirms insertion only. The turn itself is
            // settled by the agent's own `state_update` — never by this answer and
            // never by a timer. Only an explicit terminal signal ends it here: the
            // agent's own error answer, or the loss of the connection. v1 has no
            // separate signal, so its prompt result is the settlement.
            if session.version() == WireVersion::V2 {
                session.finish_insertion(&message_id, &reply);
                if matches!(reason, "failed" | "disconnected") {
                    session.finish_turn(&turn_id, reason);
                }
                return;
            }
            session.finish_turn(&turn_id, reason);
        });
        Ok(())
    }

    /// What the agent's answer to a v2 prompt says about the user's message:
    /// the id it was inserted as, or that it was refused. The foreground state
    /// is untouched here — it is the agent's own report.
    fn finish_insertion(&self, local_id: &str, reply: &Result<Result<Value, RpcError>, std::sync::mpsc::RecvError>) {
        let _order = self.order();
        let (state, message_id) = match reply {
            Ok(Ok(result)) => {
                let confirmed = result.get("messageId").and_then(Value::as_str).filter(|id| !id.is_empty());
                ("confirmed", confirmed.map(|id| timeline::cap(id, 200).0))
            }
            Ok(Err(error)) if error.reply => ("failed", None),
            _ => ("unknown", None),
        };
        // The agent's own id becomes the message's id, so a later echo of the
        // same message merges into this one instead of appearing twice. When an
        // early echo already created or rekeyed to `id`, merge and still rebind
        // the provisional media records to `id`.
        let aliased_id = guard(&self.prompt_echo_aliases).remove(local_id);
        let mut needs_snapshot = false;
        let mut renamed_pair: Option<(String, String)> = None;
        let mut media_rebound = false;
        let mut bound_item: Option<AcpTimelineItem> = None;
        let rebound = message_id.as_deref().and_then(|id| {
            let current_id = {
                guard(&self.prompt_echo)
                    .as_ref()
                    .filter(|entry| entry.local_id == local_id)
                    .map(|entry| entry.current_id.clone())
                    .or_else(|| aliased_id.clone())
                    .unwrap_or_else(|| local_id.to_owned())
            };
            let (final_id, changed, merged, target_is_user) = {
                let mut timeline = guard(&self.timeline);
                let len_before = timeline.items().len();
                let (final_id, changed) = timeline.rekey_user_message(&current_id, id);
                let merged = timeline.items().len() != len_before;
                let target_is_user = matches!(
                    timeline.get(id),
                    Some(AcpTimelineItem::Message(message)) if message.role == "user" && message.subagent.is_none()
                );
                if final_id == id || target_is_user {
                    // The agent confirmed this id: it may be named back (ADR-4).
                    bound_item = timeline.bind_user_message(id);
                }
                (final_id, changed, merged, target_is_user)
            };
            if final_id == id || target_is_user {
                if merged {
                    needs_snapshot = true;
                } else if changed && current_id != id {
                    renamed_pair = Some((current_id.clone(), id.to_owned()));
                }
                // The pictures the user attached belong to the message the agent
                // confirmed, not to this host's provisional id.
                let mut media = guard(&self.media);
                let had_media = !media.states().is_empty();
                media.rebind_message(local_id, id);
                if current_id != local_id && current_id != id {
                    media.rebind_message(&current_id, id);
                }
                if had_media {
                    media_rebound = true;
                }
                if let Some(echo) = guard(&self.prompt_echo).as_mut().filter(|entry| entry.local_id == local_id) {
                    echo.current_id = id.to_owned();
                    echo.confirmed_id = Some(id.to_owned());
                }
                Some(id.to_owned())
            } else {
                if let Some(echo) = guard(&self.prompt_echo).as_mut().filter(|entry| entry.local_id == local_id) {
                    echo.confirmed_id = Some(id.to_owned());
                }
                None
            }
        });
        {
            let mut slot = guard(&self.prompt_echo);
            if slot.as_ref().is_some_and(|entry| entry.local_id == local_id) {
                if state == "failed" {
                    *slot = None;
                } else if let Some(echo) = slot.as_mut() {
                    echo.insertion_settled = true;
                }
            }
        }
        {
            let mut foreground = guard(&self.foreground);
            if foreground.insertion.message_id.as_deref() == Some(local_id) {
                foreground.insertion.state = state;
                if let Some(id) = rebound.or(message_id) {
                    foreground.insertion.message_id = Some(id);
                } else if state == "failed" {
                    foreground.insertion.message_id = None;
                }
            }
        }
        if needs_snapshot {
            self.publish();
        } else {
            if let Some((from, to)) = renamed_pair {
                self.emit_update(AcpUpdate::Rekey { from, to });
            }
            if let Some(item) = bound_item {
                self.emit_update(AcpUpdate::Item { item });
            }
            if media_rebound {
                self.publish_media();
            }
            self.publish_status();
        }
    }

    fn finish_turn(&self, turn_id: &str, reason: &'static str) {
        self.finish_turn_inner(turn_id, reason, false);
    }

    fn finish_turn_inner(&self, turn_id: &str, reason: &'static str, forced: bool) {
        {
            let mut turn = guard(&self.turn);
            if let Some(active) = turn.as_ref().filter(|active| active.id == turn_id) {
                if !forced && active.force_stopping {
                    return;
                }
                *turn = None;
            }
            let mut settled = guard(&self.settled_turns);
            if settled.contains(turn_id) {
                return;
            }
            if settled.len() >= 32 {
                settled.clear();
            }
            settled.insert(turn_id.to_owned());
        }
        {
            let mut foreground = guard(&self.foreground);
            if foreground.action_turn_id.as_deref() == Some(turn_id) {
                foreground.action_turn_id = None;
            }
        }
        *guard(&self.last_turn_reason) = reason;
        *guard(&self.stopping_since) = None;
        if self.version() == WireVersion::V1 {
            let mut slot = guard(&self.prompt_echo);
            if slot.as_ref().is_some_and(|echo| echo.turn_id == turn_id) {
                *slot = None;
            }
        }
        // Only withdraw the root conversation's own pending cards when the root
        // turn ends; background subagents keep independent lifecycles until
        // the subagent itself reaches a terminal state or the conversation stops.
        let mut withdrew = self.withdraw_permissions(|pending| pending.subagent.is_none() && pending.turn_id == turn_id);
        withdrew |= self.withdraw_accesses(|pending| pending.subagent.is_none() && pending.turn_id == turn_id);
        withdrew |= self.withdraw_elicitations(|pending| pending.subagent.is_none() && pending.turn_id == turn_id);
        withdrew |= self.withdraw_urls(|pending| pending.subagent.is_none() && pending.turn_id == turn_id);
        if withdrew {
            self.emit_pending();
        }
        let compaction_status = match reason {
            "cancelled" => "cancelled",
            "failed" | "disconnected" => "failed",
            _ => "completed",
        };
        let item = AcpTimelineItem::Turn(AcpTurnEnd {
            id: format!("{turn_id}-end"),
            turn_id: turn_id.to_owned(),
            reason,
        });
        {
            let _order = self.order();
            let (settled_compactions, collapsed_duplicates) = {
                let mut timeline = guard(&self.timeline);
                let settled = timeline.settle_running_compactions(None, compaction_status);
                let collapsed = timeline.collapse_all_round_duplicates();
                timeline.upsert(item.clone());
                (settled, collapsed)
            };
            if !settled_compactions.is_empty() {
                *guard(&self.compaction_baseline_used) = None;
            }
            if collapsed_duplicates {
                self.publish();
            } else {
                for compaction in settled_compactions {
                    self.emit_update(AcpUpdate::Item { item: AcpTimelineItem::Compaction(compaction) });
                }
                self.emit_update(AcpUpdate::Item { item });
            }
        }
        self.settle_status();
        // Taken in its own statement: the session list must not stay locked
        // while the checkpoint is recorded.
        let registered = sessions().get(&self.id).cloned();
        if let Some(session) = registered {
            session.record_checkpoint_after_turn(turn_id);
        } else if self.target() == services::TargetKind::Local {
            guard(&self.checkpoints).record_after_turn(&self.directory, turn_id);
        }
        // The queue acts on the end once the session has settled, on its own
        // thread: the caller may hold this session's order while another
        // thread holds the session list.
        if self.ssh_owner.is_none() && !guard(&self.queue).items.is_empty() {
            let id = self.id.clone();
            std::thread::spawn(move || {
                let session = sessions().get(&id).cloned();
                if let Some(session) = session { session.queue_after_turn(reason); }
            });
        }
    }

    /// Withdraw any lingering pending cards owned by a specific child subagent.
    fn withdraw_subagent_pending(&self, child: &str) {
        let mut withdrew = self.withdraw_permissions(|pending| pending.subagent.as_deref() == Some(child));
        withdrew |= self.withdraw_accesses(|pending| pending.subagent.as_deref() == Some(child));
        withdrew |= self.withdraw_elicitations(|pending| pending.subagent.as_deref() == Some(child));
        withdrew |= self.withdraw_urls(|pending| pending.subagent.as_deref() == Some(child));
        if withdrew {
            self.emit_pending();
            self.settle_status();
        }
    }

    /// Settle compactions, background entries, and pending requests owned by a
    /// subagent that just entered a terminal state (`idle`/`cancelled`/`failed`).
    fn settle_subagent_terminal(&self, child: &str, state: Option<&str>) {
        let compaction_status = match state.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
            Some("cancelled" | "canceled") => "cancelled",
            Some("failed" | "error") => "failed",
            _ => "completed",
        };
        self.settle_running_compactions(Some(child), compaction_status);
        let collapsed = {
            let _order = self.order();
            let collapsed = guard(&self.timeline).collapse_round_duplicates(Some(child));
            if collapsed {
                self.publish();
            }
            collapsed
        };
        if !collapsed && self.prune_background_item(child) {
            self.publish_status();
        } else if collapsed {
            let _ = self.prune_background_item(child);
            self.publish_status();
        }
        self.withdraw_subagent_pending(child);
    }

    fn cancel_turn(&self) -> Result<(), String> {
        let native = guard(&self.native_session_id).clone().unwrap_or_default();
        let (turn_id, phase) = {
            let mut turn = guard(&self.turn);
            let Some(turn) = turn.as_mut() else {
                drop(turn);
                // Heal any client still displaying a stale "running" snapshot
                // after the turn already settled.
                self.settle_state();
                return Err("当前没有进行中的轮次".into());
            };
            turn.cancel_requested = true;
            (turn.id.clone(), turn.phase)
        };
        // A card from this turn cannot be answered any more: the user withdrew
        // the whole turn, so the cards leave the panel now rather than waiting
        // for the agent's own result. Whoever clicks a retired card is refused,
        // because it is no longer in the pending list.
        let mut withdrew = self.withdraw_permissions(|_| true);
        withdrew |= self.withdraw_accesses(|_| true);
        withdrew |= self.withdraw_elicitations(|_| true);
        withdrew |= self.withdraw_urls(|_| true);
        if withdrew {
            self.emit_pending();
        }
        // Mark the session stopping before writing `session/cancel` to the wire:
        // once all cards are withdrawn the session must never remain in
        // `waiting_permission`, and a fast agent reply settling the turn during
        // `write_value` must transition `stopping -> ready` cleanly rather than
        // racing past the state update. Preserve the original `stopping_since`
        // across repeated cancel requests so the grace period stays continuous.
        {
            let _order = self.order();
            let open = guard(&self.turn).as_ref().is_some_and(|turn| turn.id == turn_id);
            if open && !matches!(*guard(&self.state), "closed" | "failed") {
                *guard(&self.state) = "stopping";
                guard(&self.foreground).action_turn_id = Some(turn_id.clone());
                let mut since = guard(&self.stopping_since);
                if since.is_none() {
                    *since = Some(now_epoch_ms());
                }
            }
            self.publish_status();
        }
        // Only a prompt on the wire is cancelled through the protocol. One
        // still being prepared never reaches the agent (its thread ends the
        // turn), and one being written is cancelled by its own thread right
        // after it. Calling `cancel_turn` again while already `stopping`
        // resends `session/cancel` without resetting `stopping_since` (ADR-12).
        if phase == TurnPhase::Sent {
            let params = match self.version() {
                WireVersion::V1 => protocol::v1::cancel(&native),
                WireVersion::V2 => protocol::v2::cancel(&native),
            };
            self.write_for_turn(&json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": params }), Some(&turn_id))?;
        }
        Ok(())
    }

    /// Force-stop a stuck turn that did not settle after `session/cancel` (ADR-12).
    /// Idempotent when no turn is active: re-settles state and returns `Ok(())`.
    fn force_stop_turn(&self, expected_turn: Option<&str>) -> Result<(), String> {
        if matches!(*guard(&self.state), "closed" | "failed") {
            return Ok(());
        }
        let turn_id = {
            let mut turn = guard(&self.turn);
            let Some(turn) = turn.as_mut() else {
                drop(turn);
                self.settle_state();
                return Ok(());
            };
            // The user confirmed a particular stopping turn. A queued successor
            // can already be running when the desktop or phone reply arrives.
            if !turn.cancel_requested || guard(&self.stopping_since).is_none()
                || expected_turn.is_some_and(|id| id != turn.id) {
                return Err("停止目标已变化，请重新确认当前轮次".into());
            }
            if turn.force_stopping {
                return Ok(());
            }
            turn.cancel_requested = true;
            turn.force_stopping = true;
            let turn_id = turn.id.clone();
            let prompt_request_id = turn.prompt_request_id.take();
            // Register this turn as force-stopped and drop its stuck `session/prompt`
            // waiter BEFORE any agent I/O (`withdraw_*` / `session/cancel`), while
            // `self.turn` still holds this force-stopping turn so no next turn can
            // start or have its own waiter touched.
            {
                let mut stopped = guard(&self.force_stopped_turns);
                if stopped.len() >= 16 {
                    stopped.clear();
                }
                stopped.insert(turn_id.clone());
            }
            if let Some(id) = prompt_request_id {
                guard(&self.requests).remove(&id);
            } else {
                guard(&self.requests).retain(|_, waiting| waiting.method != "session/prompt");
            }
            turn_id
        };
        // Normal cancellation already withdrew approvals and sent cancel.
        // A blocked stdin must not prevent local settlement or be retried
        // against a newer prompt.
        self.push_notice_for_turn(
            "host",
            "warning",
            "force_stopped",
            "agent 未在预期时间内响应停止，已强制结束本轮。".into(),
            turn_id.clone(),
            None,
        );
        self.finish_turn_inner(&turn_id, "cancelled", true);
        if self.ssh_owner.is_some() && self.writer.try_lock().is_ok() {
            let timeout = self.timeout.min(Duration::from_secs(5));
            if let Err(error) = self.request_raw("_cliora/force_stop", json!({}), timeout) {
                self.diagnostic(&format!("远端强制停止未确认：{}", error.message));
            }
        }
        Ok(())
    }

    fn pending_permission_option_kind(&self, request_id: &str, option_id: &str) -> Option<String> {
        let permissions = guard(&self.permissions);
        permissions
            .iter()
            .find(|item| item.request_id == request_id)
            .and_then(|item| item.options.iter().find(|opt| opt.option_id == option_id))
            .map(|opt| opt.kind.clone())
    }

    fn respond(&self, request_id: &str, option_id: Option<&str>) -> Result<(), String> {
        let pending = {
            let mut permissions = guard(&self.permissions);
            let index = permissions
                .iter()
                .position(|item| item.request_id == request_id)
                .ok_or("该授权请求已失效或已回答")?;
            if let Some(option) = option_id {
                // An option outside the card is not an answer: keep the card.
                if !permissions[index].options.iter().any(|item| item.option_id == option) {
                    return Err("该选项不属于此授权请求".into());
                }
            }
            permissions.remove(index)
        };
        let outcome = match option_id {
            Some(option) => json!({ "outcome": "selected", "optionId": option }),
            None => json!({ "outcome": "cancelled" }),
        };
        let written = self.answer_permission(&pending.id, outcome);
        let chosen = option_id.filter(|_| written.is_ok()).and_then(|id| pending.options.iter().find(|o| o.option_id == id));
        {
            let _order = self.order();
            let call = guard(&self.timeline).finish_permission(&pending.item_id, chosen.map(|o| o.name.as_str()));
            if let Some(call) = call {
                self.emit_update(AcpUpdate::Tool { call });
            }
        }
        self.emit_pending();
        self.settle_status();
        written
    }

    /// Switch the session mode. The mode must be one the agent declared. A
    /// refused switch keeps the previous mode, and the unchanged snapshot is
    /// published so a view that already showed the new value returns to it.
    fn set_mode(&self, mode_id: &str) -> Result<(), String> {
        // v2 removed session modes: they are configuration options there, and a
        // mode id would be an unread field.
        if self.version() == WireVersion::V2 {
            return Err("v2 不提供会话模式，请改用配置项切换".into());
        }
        let declared = guard(&self.config)
            .modes
            .as_ref()
            .map(|modes| modes.available_modes.iter().any(|mode| mode.id == mode_id));
        match declared {
            None => return Err("该 agent 没有声明会话模式".into()),
            Some(false) => return Err("该模式不在 agent 声明的模式中".into()),
            Some(true) => {}
        }
        let native = guard(&self.native_session_id).clone().unwrap_or_default();
        if let Err(error) = self.request("session/set_mode", protocol::v1::set_mode(&native, mode_id)) {
            self.publish();
            return Err(format!("切换模式失败：{error}"));
        }
        let _order = self.order();
        let config = {
            let mut config = guard(&self.config);
            if let Some(modes) = config.modes.as_mut() {
                modes.current_mode_id = mode_id.to_owned();
            }
            config.clone()
        };
        self.emit_update(AcpUpdate::Config { config });
        Ok(())
    }

    /// Set one configuration option (or, under v1, the legacy model). The value
    /// must fit the option the agent declared. A refused change keeps the
    /// previous value and republishes it.
    fn set_config(&self, config_id: &str, value: &Value) -> Result<(), String> {
        let native = guard(&self.native_session_id).clone().unwrap_or_default();
        let version = self.version();
        let (method, params) = {
            let config = guard(&self.config);
            if let Some(option) = config.options.iter().find(|option| option.id == config_id) {
                match option.kind {
                    "boolean" => {
                        let Some(flag) = value.as_bool() else {
                            return Err("该配置项只接受开或关".into());
                        };
                        let params = match version {
                            WireVersion::V1 => protocol::v1::set_config(&native, config_id, "boolean", &Value::Bool(flag)),
                            WireVersion::V2 => protocol::v2::set_config(&native, config_id, "boolean", &Value::Bool(flag)),
                        };
                        ("session/set_config_option", params)
                    }
                    kind => {
                        let Some(choice) = value.as_str() else {
                            return Err("该配置项需要选择一个取值".into());
                        };
                        if !option.options.iter().any(|item| item.value == choice) {
                            return Err("该取值不在 agent 声明的选项中".into());
                        }
                        let value = Value::String(choice.to_owned());
                        let params = match version {
                            WireVersion::V1 => protocol::v1::set_config(&native, config_id, kind, &value),
                            WireVersion::V2 => protocol::v2::set_config(&native, config_id, kind, &value),
                        };
                        ("session/set_config_option", params)
                    }
                }
            } else if version == WireVersion::V1 && config_id == LEGACY_MODEL_CONFIG_ID && config.models.is_some() {
                let Some(model) = value.as_str() else {
                    return Err("模型需要选择一个取值".into());
                };
                let known = config
                    .models
                    .as_ref()
                    .is_some_and(|models| models.available_models.iter().any(|item| item.model_id == model));
                if !known {
                    return Err("该模型不在 agent 声明的模型中".into());
                }
                ("session/set_model", protocol::v1::legacy_set_model(&native, model))
            } else {
                return Err("该 agent 没有声明这个配置项".into());
            }
        };
        let result = match self.request(method, params) {
            Ok(result) => result,
            Err(error) => {
                self.publish();
                return Err(format!("修改配置失败：{error}"));
            }
        };
        let _order = self.order();
        let config = {
            let mut config = guard(&self.config);
            if method == "session/set_model" {
                if let (Some(models), Some(model)) = (config.models.as_mut(), value.as_str()) {
                    models.current_model_id = model.to_owned();
                }
            } else if let Some(options) = result.get("configOptions").filter(|value| value.is_array()) {
                // The answer carries the full set: other options may have moved too.
                match version {
                    WireVersion::V1 => config.options = protocol::v1::config_options(options),
                    WireVersion::V2 => {
                        let (parsed, unknown) = protocol::v2::config_options(options);
                        config.options = parsed;
                        for line in unknown {
                            self.diagnostic(&line);
                        }
                    }
                }
            } else if let Some(option) = config.options.iter_mut().find(|option| option.id == config_id) {
                option.current_value = value.clone();
            }
            config.clone()
        };
        self.emit_update(AcpUpdate::Config { config });
        Ok(())
    }

    /// Release an auxiliary protocol session (such as a newly forked session or
    /// a lazily inspected child subagent session) on this connection without ever
    /// closing this conversation's own `native_session_id`.
    ///
    /// Waits synchronously for the `session/close` acknowledgement when the
    /// negotiated protocol supports closing (`WireVersion::V2`, or v1 with
    /// `sessionCapabilities.close`), so a subsequent process can resume the
    /// session immediately without hitting an exclusive-writer lock. Both `Ok`
    /// and JSON-RPC `-32002` (not found) are treated as safely released.
    pub(super) fn release_auxiliary_session(&self, auxiliary_native_id: &str) {
        let auxiliary_id = auxiliary_native_id.trim();
        if auxiliary_id.is_empty() {
            return;
        }
        if matches!(*guard(&self.state), "failed" | "closed") {
            return;
        }
        if guard(&self.native_session_id).as_deref() == Some(auxiliary_id) {
            return;
        }
        let version = self.version();
        let declared = match version {
            WireVersion::V2 => true,
            WireVersion::V1 => guard(&self.agent).session_capabilities.close,
        };
        if !declared {
            return;
        }
        let params = match version {
            WireVersion::V1 => protocol::v1::session_close(auxiliary_id),
            WireVersion::V2 => protocol::v2::session_close(auxiliary_id),
        };
        const AUXILIARY_CLOSE_TIMEOUT: Duration = Duration::from_secs(10);
        let timeout = self.timeout.min(AUXILIARY_CLOSE_TIMEOUT);
        match self.request_raw("session/close", params, timeout) {
            Ok(_) => {}
            Err(error) if error.code == Some(-32002) => {}
            Err(error) => {
                self.diagnostic(&format!("释放辅助会话失败（{auxiliary_id}）：{}", error.message));
            }
        }
    }

    /// Run the end of this conversation. An agent that stopped reading keeps the
    /// writer inside a full pipe, and everything that ends the session needs the
    /// writer first: once it has been busy for `WRITER_STUCK`, the connection is
    /// cut, which fails that write and lets the end go on.
    fn ending<T>(&self, end: impl FnOnce() -> T) -> T {
        const STEP: Duration = Duration::from_millis(100);
        const WRITER_STUCK: Duration = Duration::from_secs(2);
        let (running, ended) = std::sync::mpsc::channel::<()>();
        std::thread::scope(|scope| {
            scope.spawn(move || {
                let mut busy_since = None;
                while ended.recv_timeout(STEP) == Err(std::sync::mpsc::RecvTimeoutError::Timeout) {
                    if !matches!(self.writer.try_lock(), Err(std::sync::TryLockError::WouldBlock)) {
                        busy_since = None;
                    } else if busy_since.get_or_insert_with(Instant::now).elapsed() >= WRITER_STUCK {
                        let shutdown = guard(&self.shutdown).take();
                        if let Some(mut shutdown) = shutdown {
                            shutdown();
                        }
                        return;
                    }
                }
            });
            // Dropped with the end, also when it panics, so the watch stops.
            let _running = running;
            end()
        })
    }

    /// Tell the agent this conversation is over before the local session goes
    /// away: v2 always closes the session, v1 does it when the agent declared
    /// `session/close`. A turn still running is cancelled first, so the agent
    /// does not keep working for a session the user closed. Closing a tab and
    /// deleting a session from the agent's history stay separate operations.
    fn close_protocol(&self) {
        self.ending(|| self.close_protocol_now());
    }

    fn close_protocol_now(&self) {
        if matches!(*guard(&self.state), "failed" | "closed") {
            return;
        }
        let Some(native) = guard(&self.native_session_id).clone() else { return };
        let version = self.version();
        // Requests still waiting for the user are answered first: nothing may
        // stay open in a session that is being closed, and each agent request
        // receives its own cancel before the close.
        let mut withdrew = self.withdraw_permissions(|_| true);
        withdrew |= self.withdraw_accesses(|_| true);
        withdrew |= self.withdraw_elicitations(|_| true);
        withdrew |= self.withdraw_urls(|_| true);
        if withdrew {
            self.emit_pending();
        }
        if guard(&self.turn).is_some() {
            let params = match version {
                WireVersion::V1 => protocol::v1::cancel(&native),
                WireVersion::V2 => protocol::v2::cancel(&native),
            };
            let _ = self.write_value(&json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": params }));
        }
        let declared = match version {
            // `capabilities.session` publishes the close baseline in v2.
            WireVersion::V2 => true,
            WireVersion::V1 => guard(&self.agent).session_capabilities.close,
        };
        if !declared {
            self.diagnostic("该 agent 未声明 session/close；关闭只清理本机会话与恢复记录");
            return;
        }
        let params = match version {
            WireVersion::V1 => protocol::v1::session_close(&native),
            WireVersion::V2 => protocol::v2::session_close(&native),
        };
        {
            // Record deliberate close before sending `session/close` and
            // waiting for acknowledgement so an agent that exits immediately
            // on close cannot race `read_stdout -> exited(None, "exited")`
            // into reporting an unexpected disconnect.
            let mut reason = guard(&self.end_reason);
            if reason.is_empty() {
                *reason = "closed";
            }
        }
        // Wait briefly for `session/close` acknowledgement before dropping the
        // writer/subprocess so exclusive session locks are cleanly released if
        // the user immediately resumes the session after closing the tab.
        const CLOSE_ACK_TIMEOUT: Duration = Duration::from_millis(1500);
        let timeout = self.timeout.min(CLOSE_ACK_TIMEOUT);
        match self.request_raw("session/close", params, timeout) {
            Ok(_) => self.diagnostic("agent 已确认关闭会话"),
            Err(error) if error.code == Some(-32002) => self.diagnostic("agent 会话已关闭（-32002）"),
            Err(error) => self.diagnostic(&format!("等待 agent 关闭会话未确认：{}", error.message)),
        }
    }

    /// Final cleanup. Content stays for the view; the connection, its waiting
    /// requests and its authorization cards do not. `end_reason` says who ended
    /// the conversation (see the snapshot field); the first end keeps it, so a
    /// process that also dies while the user closes it stays a close.
    fn exited(&self, exit_code: Option<i32>, end_reason: &'static str) {
        self.ending(|| self.exited_now(exit_code, end_reason));
    }

    fn exited_now(&self, exit_code: Option<i32>, end_reason: &'static str) {
        // An open form is answered with a cancel while the connection may
        // still carry it; after this nothing can answer it.
        self.withdraw_elicitations(|_| true);
        self.withdraw_urls(|_| true);
        guard(&self.url_reopen).clear();
        guard(&self.background).items.clear();
        guard(&self.writer).take();
        if let Some(mut shutdown) = guard(&self.shutdown).take() {
            shutdown();
        }
        guard(&self.secret_session).take();
        // Media belongs to a live conversation: its bytes are released with the
        // session, never held by a closed one (R12/R25).
        guard(&self.media).clear();
        *guard(&self.turn) = None;
        // Approval cards are refused and every command the agent started ends
        // with the session: nothing it ran outlives the conversation.
        self.withdraw_accesses(|_| true);
        self.close_terminals();
        let dropped: Vec<PendingPermission> = std::mem::take(&mut *guard(&self.permissions));
        let compaction_exit_status = if *guard(&self.state) == "failed" || end_reason == "failed" {
            "failed"
        } else {
            "cancelled"
        };
        {
            let mut timeline = guard(&self.timeline);
            for pending in &dropped {
                timeline.finish_permission(&pending.item_id, None);
            }
            timeline.settle_all_running_compactions(compaction_exit_status);
        }
        *guard(&self.compaction_baseline_used) = None;
        let waiting: Vec<u64> = guard(&self.requests).keys().copied().collect();
        for id in waiting {
            self.resolve_response(id, Err(RpcError::local("agent 已退出")));
        }
        {
            let mut foreground = guard(&self.foreground);
            if foreground.insertion.state == "sent" {
                foreground.insertion.state = "unknown";
            }
        }
        if *guard(&self.state) != "failed" {
            *guard(&self.state) = "closed";
        }
        *guard(&self.stopping_since) = None;
        let effective_reason = {
            // The first end is the one that happened: a read that ends while the
            // user closes the session must not make a deliberate close look
            // unexpected, nor the reverse.
            let mut reason = guard(&self.end_reason);
            if reason.is_empty() {
                *reason = end_reason;
            }
            *reason
        };
        if (*guard(&self.last_turn_reason)).is_empty() {
            *guard(&self.last_turn_reason) = "disconnected";
        }
        if self.ssh_owner.is_some() && effective_reason == "exited" {
            self.diagnostic("SSH 连接已断开");
        } else {
            self.diagnostic(&format!("agent 已退出{}", exit_code.map(|code| format!("（退出码 {code}）")).unwrap_or_default()));
        }
        self.wake_subagent_loader_disconnected();
        self.publish();
    }

    fn wake_subagent_loader_disconnected(&self) {
        if let Some(capture) = guard(&self.subagent_loader).as_ref() {
            let (lock, cv) = &*capture.done;
            let mut signal = guard(lock);
            if *signal == SubagentReplaySignal::Pending {
                *signal = SubagentReplaySignal::Disconnected;
                cv.notify_all();
            }
        }
    }

    fn fail(&self, message: &str) {
        *guard(&self.state) = "failed";
        *guard(&self.stopping_since) = None;
        *guard(&self.last_turn_reason) = "failed";
        // A failure is the host's own end: it stays one even when the process
        // that failed is wound down afterwards.
        *guard(&self.end_reason) = "failed";
        guard(&self.timeline).settle_all_running_compactions("failed");
        *guard(&self.compaction_baseline_used) = None;
        self.diagnostic(message);
        self.notice("error", "", message.to_owned());
        self.wake_subagent_loader_disconnected();
        self.publish();
    }

    /// Open a *new* connection generation for an endpoint conversation
    /// (ADR-7). Nothing is replayed: every write the previous generation did
    /// not confirm stays unknown, and the protocol session is only continued by
    /// an explicit resume/replay the user asks for afterwards. A late frame of
    /// the retired generation is dropped by the generation check, never applied
    /// to the new connection.
    fn reconnect(self: &Arc<Self>) -> Result<AcpSessionSnapshot, String> {
        let Some(link) = self.endpoint.clone() else {
            return Err("只有 HTTP/WebSocket 端点会话可以建立新的连接世代".into());
        };
        if matches!(*guard(&self.state), "running" | "stopping") {
            return Err("会话正在运行，请先停止当前轮次再重新连接".into());
        }
        // The previous generation ends here: its writer, its streams and its
        // queue are closed before the next one exists.
        if let Some(mut shutdown) = guard(&self.shutdown).take() {
            shutdown();
        }
        *guard(&self.writer) = None;
        let generation = self.generation.advance();
        {
            let mut status = guard(&self.transport_status);
            status.phase = "reconnecting";
            status.error = None;
            status.generation = generation;
        }
        let attempt = match transport::open_endpoint(&link, generation) {
            Ok(attempt) => attempt,
            Err(error) => {
                let mut status = guard(&self.transport_status);
                status.phase = "failed";
                status.error = Some(TransportError::new("endpointUnreachable", error.clone()));
                drop(status);
                self.publish();
                return Err(error);
            }
        };
        let transport::EndpointTransport { io, status: attempt_status, bind: attempt_bind } = attempt;
        // The new generation owns the binding from here: a stream is opened on
        // the new connection, never on the retired one.
        *guard(&self.bind) = Some(attempt_bind);
        let AcpIo { reader, writer, shutdown, diagnostics } = io;
        *guard(&self.writer) = Some(writer);
        *guard(&self.shutdown) = shutdown;
        // A reconnected transport is usable for the next write: the HTTP
        // streams open on that write, and a WebSocket is already open. Nothing
        // is pending, and nothing was replayed.
        let mut fresh = guard(&attempt_status).clone();
        fresh.phase = "ready";
        fresh.error = None;
        fresh.generation = generation;
        *guard(&self.transport_status) = fresh;
        {
            let mut connection = guard(&self.connection);
            connection.generation = generation;
        }
        let reader_session = Arc::clone(self);
        std::thread::spawn(move || read_frames(reader_session, reader, generation));
        if let Some(diagnostics) = diagnostics {
            let diagnostic_session = Arc::clone(self);
            std::thread::spawn(move || read_diagnostics(diagnostic_session, diagnostics));
        }
        // A new connection is a new protocol connection: the agent is asked to
        // initialize again, speaking the version this conversation already
        // negotiated. This creates no session and writes nothing to it.
        let version = self.version();
        let params = match version {
            WireVersion::V1 => protocol::v1::initialize(&self.services()),
            WireVersion::V2 => protocol::v2::initialize(),
        };
        let initialized = self.request_raw("initialize", params, self.timeout).and_then(|result| {
            match protocol::interpret_initialize(version, &result) {
                protocol::Negotiation::Accepted(agreed) => {
                    self.adopt_version(agreed, &result);
                    Ok(())
                }
                protocol::Negotiation::NoCommonVersion { supported, message } => {
                    let supported = if supported.is_empty() { "未声明".to_owned() } else { supported.iter().map(u64::to_string).collect::<Vec<_>>().join("、") };
                    Err(RpcError::local(format!("新连接请求版本 {} 与 agent 支持的版本 {supported} 没有共同版本：{message}", version.number())))
                }
            }
        });
        if let Err(error) = initialized {
            let message = format!("新连接无法完成协议初始化：{}", error.message);
            self.fail(&message);
            self.publish();
            return Err(message);
        }
        // The conversation's protocol session, if it has one, gets its stream on
        // this connection: a resume's answer must travel on it.
        let known = guard(&self.native_session_id).clone();
        if let Some(native) = known {
            self.set_native(Some(native));
        }
        // A reconnected transport is usable for the next write: the HTTP
        // streams open on that write, and a WebSocket is already open. Nothing
        // is pending, and nothing was replayed.
        let mut fresh = guard(&attempt_status).clone();
        fresh.phase = "ready";
        fresh.error = None;
        fresh.generation = generation;
        *guard(&self.transport_status) = fresh;
        {
            let mut connection = guard(&self.connection);
            connection.generation = generation;
        }
        // A reconnected transport carries a live connection but no protocol
        // session: the agent knows nothing about the conversation until the
        // user resumes it.
        *guard(&self.state) = "ready";
        // Live again, so the snapshot's own rule holds: end_reason stays "" while
        // the conversation is. The end that led here was already published, and
        // the next unexpected one must remind like the first.
        *guard(&self.end_reason) = "";
        self.notice(
            "info",
            "transportReconnected",
            format!("已建立第 {generation} 代连接；上一个连接未确认的写入没有重放，继续历史请在对话中显式恢复"),
        );
        self.diagnostic(&format!("端点连接已切换到第 {generation} 代"));
        self.publish();
        Ok(self.snapshot())
    }

    /// Continue the protocol session on the connection that replaced the one it
    /// was created on: `session/resume` with a replay from the start (v2), or
    /// v1's declared resume/load. Only this explicit action asks for the
    /// history — a reconnect on its own never resends a write and never asks
    /// the agent to guess what happened.
    fn resume_after_reconnect(self: &Arc<Self>) -> Result<AcpSessionSnapshot, String> {
        if self.endpoint.is_none() {
            return Err("只有 HTTP/WebSocket 端点会话需要在新连接上恢复历史".into());
        }
        if matches!(*guard(&self.state), "running" | "stopping") {
            return Err("会话正在运行，请先停止当前轮次再恢复历史".into());
        }
        let known = guard(&self.native_session_id).clone();
        let Some(native) = known else {
            return Err("该会话没有可恢复的协议会话编号，无法恢复历史".into());
        };
        match self.establish_with(Some(native)) {
            Ok(true) => {
                *guard(&self.state) = "ready";
                self.notice("info", "transportResumed", "已在新连接上恢复原协议会话并重放历史");
                self.diagnostic("连接世代恢复：session/resume（含历史重放）");
                self.publish();
                Ok(self.snapshot())
            }
            // `establish` only answers false when it opened a fresh session; that
            // never happens on an explicit resume.
            Ok(false) => Err("端点没有按原会话恢复，原记录已保留；请重新选择会话".into()),
            Err(SetupError::AuthRequired(reason)) => {
                self.require_auth(reason);
                Ok(self.snapshot())
            }
            Err(SetupError::Failed(message)) => {
                self.publish();
                Err(message)
            }
        }
    }
}

/// The turn outcome, as a closed set. A missing or unrecognized reason is its
/// own outcome: the turn did end, but claiming it ended normally would tell the
/// user the agent finished the work when it may have stopped for a reason this
/// host does not know.
/// One field of a patch: absent keeps the value, `null` clears it, a string
/// replaces it. The outer `None` is "not named by this update".
/// v2 states what an authorization request is about beside the options: a
/// top-level `title`, a `description` and a `subject` naming the object (an
/// object with `kind`/`id`, or a bare id). They are folded into the tool call
/// this request addresses, so the view shows the tool or terminal the agent
/// already reported instead of a second, differently named row.
fn merge_subject_tool_call(tool: &mut Value, subject_tc: &Value) {
    let (Some(dst), Some(src)) = (tool.as_object_mut(), subject_tc.as_object()) else {
        return;
    };
    let synthetic_id = dst
        .get("toolCallId")
        .and_then(Value::as_str)
        .is_some_and(|id| id.starts_with("permission-"));
    for key in [
        "toolCallId",
        "kind",
        "title",
        "rawInput",
        "content",
        "locations",
        "_meta",
        "status",
        "rawOutput",
        "toolName",
        "name",
    ] {
        if let Some(value) = src.get(key).filter(|v| !v.is_null()) {
            let missing = !dst.contains_key(key)
                || dst.get(key).is_some_and(Value::is_null)
                || (key == "toolCallId" && synthetic_id);
            if missing {
                dst.insert(key.to_owned(), value.clone());
            }
        }
    }
}

fn apply_permission_subject(tool: &mut Value, params: &Value) {
    let subject = params.get("subject").filter(|value| !value.is_null());
    let subject_tc = subject
        .and_then(|s| s.get("toolCall").or_else(|| s.get("tool_call")))
        .filter(|value| value.is_object());
    if let Some(tc) = subject_tc {
        merge_subject_tool_call(tool, tc);
    }
    let subject_id = subject
        .and_then(|subject| {
            subject
                .as_str()
                .or_else(|| subject.get("toolCallId").and_then(Value::as_str))
                .or_else(|| subject_tc.and_then(|tc| tc.get("toolCallId")).and_then(Value::as_str))
                .or_else(|| subject.get("subjectId").and_then(Value::as_str))
                .or_else(|| subject.get("id").and_then(Value::as_str))
                .or_else(|| subject.get("terminalId").and_then(Value::as_str))
        })
        .or_else(|| params.get("toolCallId").and_then(Value::as_str));
    if tool.get("toolCallId").and_then(Value::as_str).is_some_and(|id| id.starts_with("permission-")) {
        if let Some(id) = subject_id {
            tool["toolCallId"] = Value::String(timeline::cap(id, 500).0);
        }
    }
    let title = params
        .get("title")
        .and_then(Value::as_str)
        .or_else(|| subject.and_then(|subject| subject.get("title")).and_then(Value::as_str));
    if let Some(title) = title {
        tool["title"] = Value::String(timeline::cap(title, 1_000).0);
    }
    // A subject typed as a terminal is executed by the agent, so the card reads
    // as an execution rather than an untyped "other" call.
    let kind = subject.and_then(|subject| subject.get("kind").or_else(|| subject.get("type")).and_then(Value::as_str));
    if let Some(kind) = kind.filter(|_| tool.get("kind").is_none()) {
        let kind = match kind {
            "tool_call" | "toolCall" => "other",
            "terminal" => "execute",
            other => other,
        };
        tool["kind"] = Value::String(kind.to_owned());
    }
}

/// The label v2 gives the object an authorization request is about: a bare
/// string, or the name/title/id of the object it names. Bounded and never
/// invented when the request did not carry one.
fn permission_subject(params: &Value) -> Option<String> {
    let subject = params.get("subject").filter(|value| !value.is_null())?;
    let subject_tc = subject
        .get("toolCall")
        .or_else(|| subject.get("tool_call"))
        .filter(|value| value.is_object());
    let text = subject
        .as_str()
        .or_else(|| subject.get("title").and_then(Value::as_str))
        .or_else(|| subject.get("name").and_then(Value::as_str))
        .or_else(|| subject.get("path").and_then(Value::as_str))
        .or_else(|| subject.get("id").and_then(Value::as_str))
        .or_else(|| subject.get("toolCallId").and_then(Value::as_str))
        .or_else(|| subject.get("terminalId").and_then(Value::as_str))
        .or_else(|| subject_tc.and_then(|tc| tc.get("title")).and_then(Value::as_str))
        .or_else(|| subject_tc.and_then(|tc| tc.get("toolCallId")).and_then(Value::as_str))?;
    Some(timeline::cap(text, 500).0)
}

fn patch_text(update: &Value, key: &str) -> Option<Option<String>> {
    match update.get(key) {
        None => None,
        Some(Value::Null) => Some(None),
        Some(value) => Some(value.as_str().map(|text| timeline::cap(text, timeline::MAX_MESSAGE_CHARS).0)),
    }
}

fn stop_reason(reason: Option<&str>) -> &'static str {
    match reason {
        Some("end_turn") => "end_turn",
        Some("max_tokens") | Some("max_turn_requests") => "limit",
        Some("refusal") => "refusal",
        Some("cancelled") => "cancelled",
        Some("error") => "failed",
        _ => "unknown",
    }
}

/// What a turn's ending means for the user, in the closed set the UI shows.
pub fn turn_reason_text(reason: &str) -> &'static str {
    match reason {
        "end_turn" => "本轮结束，可以继续输入",
        "limit" => "本轮达到该 agent 的回合或输出上限，可再次发送",
        "refusal" => "agent 拒绝了本轮请求",
        "cancelled" => "本轮已停止",
        "disconnected" => "与 agent 的连接已断开，可新建会话重试",
        "failed" => "agent 返回了错误，本轮未完成，可修改后再次发送",
        "unknown" => "agent 报告了未知的结束原因，本轮已结束，可再次发送",
        _ => "本轮已结束",
    }
}

/// Background emitter for Tauri WebView events. Keeping `app.emit` off the
/// session's `order()` lock guarantees that WebView IPC backpressure never
/// stalls the protocol reader or commands, coalescing bursts over a 12ms
/// window prevents high-frequency token/tool/terminal streams from flooding
/// the UI thread, and the outbox holds back what the window has not caught up
/// with (see `delivery`).
struct EmitPump {
    queue: Mutex<VecDeque<AcpEvent>>,
    wake: Condvar,
    /// The window confirmed a batch since the pump last looked.
    confirmed: AtomicBool,
}

/// One batch as the window receives it; it answers with `acp_events_ack`.
#[derive(Clone, Serialize)]
struct AcpEventBatch<'a> {
    batch: u64,
    events: &'a [AcpEvent],
}

static EMIT_PUMP: OnceLock<Arc<EmitPump>> = OnceLock::new();
/// A leaf lock: snapshots take it while they hold their session's `order()`.
static OUTBOX: LazyLock<Mutex<delivery::Outbox>> = LazyLock::new(|| Mutex::new(delivery::Outbox::new(Instant::now())));

fn start_emit_pump(app: AppHandle) -> Arc<EmitPump> {
    let pump = Arc::new(EmitPump {
        queue: Mutex::new(VecDeque::new()),
        wake: Condvar::new(),
        confirmed: AtomicBool::new(false),
    });
    let worker = Arc::clone(&pump);
    std::thread::Builder::new()
        .name("acp-emit-pump".into())
        .spawn(move || {
            let mut last_drain = Instant::now() - EMIT_COALESCE_WINDOW;
            loop {
                let due = guard(&OUTBOX).due_in(Instant::now());
                let raw: Vec<AcpEvent> = {
                    let mut queue = guard(&worker.queue);
                    let idle = |queue: &mut VecDeque<AcpEvent>| queue.is_empty() && !worker.confirmed.load(Ordering::SeqCst);
                    queue = match due {
                        Some(due) => worker.wake.wait_timeout_while(queue, due, idle).unwrap_or_else(|e| e.into_inner()).0,
                        None => worker.wake.wait_while(queue, idle).unwrap_or_else(|e| e.into_inner()),
                    };
                    worker.confirmed.store(false, Ordering::SeqCst);
                    // If we just drained a burst, collect incoming events briefly so
                    // rapid token/tool/terminal updates coalesce into one IPC call.
                    let rest = EMIT_COALESCE_WINDOW.saturating_sub(last_drain.elapsed());
                    if !queue.is_empty() && !rest.is_zero() {
                        queue = worker
                            .wake
                            .wait_timeout_while(queue, rest, |queue| queue.len() < EMIT_BATCH_MAX)
                            .unwrap_or_else(|e| e.into_inner())
                            .0;
                    }
                    let count = queue.len().min(EMIT_BATCH_MAX);
                    queue.drain(..count).collect()
                };
                if !raw.is_empty() {
                    last_drain = Instant::now();
                    let events = guard(&OUTBOX).join(raw);
                    // A phone does not wait for this window.
                    for event in &events {
                        crate::mobile_remote::events::publish_acp_event(event);
                    }
                    enqueue_observed_configs(&app, &events);
                    guard(&OUTBOX).add(events);
                }
                let next = guard(&OUTBOX).take(Instant::now());
                // Always emit on the single ordered batch channel so a 1-event
                // update on EVENT can never overtake a multi-event batch (such
                // as TurnEnd + Status: ready) on EVENT_BATCH.
                if let Some((batch, events)) = next {
                    let _ = app.emit(EVENT_BATCH, AcpEventBatch { batch, events: &events });
                }
            }
        })
        .ok();
    pump
}

/// The window took this batch of events: the next one may leave.
pub fn confirm_events(batch: u64) {
    let Some(pump) = EMIT_PUMP.get() else { return };
    guard(&OUTBOX).confirm(batch);
    // Under the queue lock, so a pump about to wait does not miss it.
    let _queue = guard(&pump.queue);
    pump.confirmed.store(true, Ordering::SeqCst);
    pump.wake.notify_one();
}

struct ConfigCatalogWorker {
    queue: Mutex<VecDeque<(String, ProtocolPreference, Vec<config_catalog::AcpCatalogSelector>)>>,
    last_enqueued: Mutex<HashMap<(String, ProtocolPreference), Vec<config_catalog::AcpCatalogSelector>>>,
    wake: Condvar,
}

static CONFIG_CATALOG_WORKER: OnceLock<Arc<ConfigCatalogWorker>> = OnceLock::new();

fn start_config_catalog_worker(app: AppHandle) -> Arc<ConfigCatalogWorker> {
    let worker = Arc::new(ConfigCatalogWorker {
        queue: Mutex::new(VecDeque::new()),
        last_enqueued: Mutex::new(HashMap::new()),
        wake: Condvar::new(),
    });
    let bg = Arc::clone(&worker);
    let _ = std::thread::Builder::new()
        .name("acp-config-catalog".into())
        .spawn(move || loop {
            let item = {
                let mut q = guard(&bg.queue);
                while q.is_empty() {
                    q = bg.wake.wait(q).unwrap_or_else(|e| e.into_inner());
                }
                q.pop_front()
            };
            let Some((tool_id, protocol, selectors)) = item else { continue };
            if let Some(db) = crate::commands::app_database(&app) {
                let _ = config_catalog::record_selectors(&db, &tool_id, protocol, selectors);
            }
        });
    worker
}

/// Enqueue observed ACP session config selectors (`mode` / `model` / `thought_level`)
/// for asynchronous SQLite persistence off the `acp-emit-pump` thread, deduplicating
/// unchanged observations in memory so multi-tool bursts never stall event delivery.
fn enqueue_observed_configs(app: &AppHandle, batch: &[AcpEvent]) {
    let mut updates: Vec<(String, ProtocolPreference, Vec<config_catalog::AcpCatalogSelector>)> = Vec::new();
    for event in batch {
        match &event.update {
            AcpUpdate::Snapshot { snapshot } => {
                let selectors = config_catalog::selectors_from_config(&snapshot.config);
                if !selectors.is_empty() {
                    updates.push((snapshot.tool_id.clone(), snapshot.connection.preference, selectors));
                }
            }
            AcpUpdate::Config { config } => {
                let selectors = config_catalog::selectors_from_config(config);
                if !selectors.is_empty() {
                    let key = {
                        let map = sessions();
                        map.get(&event.session_id)
                            .map(|session| (session.tool_id.clone(), guard(&session.connection).preference))
                    };
                    if let Some((tool_id, protocol)) = key {
                        updates.push((tool_id, protocol, selectors));
                    }
                }
            }
            _ => {}
        }
    }
    if updates.is_empty() {
        return;
    }
    let worker = CONFIG_CATALOG_WORKER.get_or_init(|| start_config_catalog_worker(app.clone()));
    let mut changed = false;
    {
        let mut last = guard(&worker.last_enqueued);
        let mut q = guard(&worker.queue);
        for (tool_id, protocol, selectors) in updates {
            let cache_key = (tool_id.clone(), protocol);
            if last.get(&cache_key) == Some(&selectors) {
                continue;
            }
            last.insert(cache_key, selectors.clone());
            if q.len() >= 128 {
                q.pop_front();
            }
            q.push_back((tool_id, protocol, selectors));
            changed = true;
        }
    }
    if changed {
        worker.wake.notify_one();
    }
}

/// Coalesce a batch of ordered events without changing the final state of any
/// session or breaking `seq` monotonicity:
/// - a full snapshot drops superseded earlier events for that session in the batch;
/// - consecutive chunks into the same message join;
/// - interleaved plain terminal outputs for the same terminal join at the newer seq;
/// - interleaved `AcpUpdate::Tool` updates for the same `(session_id, call.id)` collapse
///   to the newest copy at the newest seq (preserving an earlier first occurrence only
///   when a `Chunk`/`Item` appeared after it, so brand-new tool creation order never flips);
/// - interleaved `AcpUpdate::Status` updates for the same session keep only the newest copy.
///
/// Appended text never joins across a snapshot in `reads`: its reader could not
/// take only the part it lacks. The other updates carry whole states.
fn coalesce_events(events: Vec<AcpEvent>, reads: &delivery::Reads) -> Vec<AcpEvent> {
    let mut out: Vec<AcpEvent> = Vec::with_capacity(events.len());
    for event in events {
        if matches!(event.update, AcpUpdate::Snapshot { .. }) {
            out.retain(|prior| prior.session_id != event.session_id);
            out.push(event);
            continue;
        }
        match &event.update {
            AcpUpdate::Chunk { message_id, role, text, truncated, turn_id, subagent } => {
                let last_pos = out.iter().rposition(|prior| prior.session_id == event.session_id);
                if let Some(pos) = last_pos.filter(|pos| !reads.between(&event.session_id, out[*pos].seq, event.seq)) {
                    if let AcpUpdate::Chunk {
                        message_id: prev_id,
                        role: prev_role,
                        text: prev_text,
                        truncated: prev_trunc,
                        turn_id: prev_turn,
                        subagent: prev_sub,
                    } = &mut out[pos].update
                    {
                        if prev_id == message_id && prev_role == role && prev_turn == turn_id && prev_sub == subagent {
                            prev_text.push_str(text);
                            *prev_trunc |= *truncated;
                            out[pos].seq = event.seq;
                            continue;
                        }
                    }
                }
                out.push(event);
            }
            AcpUpdate::TerminalOutput {
                terminal_id,
                text,
                dropped: 0,
                truncated: false,
                exit_status: None,
                released: false,
            } => {
                let prev_pos = out.iter().rposition(|prior| {
                    prior.session_id == event.session_id
                        && matches!(
                            &prior.update,
                            AcpUpdate::TerminalOutput { terminal_id: prev_id, .. } if prev_id == terminal_id
                        )
                });
                if let Some(pos) = prev_pos {
                    let is_plain_prev = matches!(
                        &out[pos].update,
                        AcpUpdate::TerminalOutput {
                            dropped: 0,
                            truncated: false,
                            exit_status: None,
                            released: false,
                            ..
                        }
                    );
                    // Never pull pre-snapshot output deltas past an authoritative
                    // `AcpUpdate::Terminal` replacement for the same terminal.
                    let has_intervening_terminal_snapshot = out[pos + 1..].iter().any(|later| {
                        later.session_id == event.session_id
                            && matches!(&later.update, AcpUpdate::Terminal { terminal } if terminal.terminal_id == *terminal_id)
                    });
                    if is_plain_prev && !has_intervening_terminal_snapshot && !reads.between(&event.session_id, out[pos].seq, event.seq) {
                        let mut merged_event = out.remove(pos);
                        if let AcpUpdate::TerminalOutput { text: prev_text, .. } = &mut merged_event.update {
                            prev_text.push_str(text);
                        }
                        merged_event.seq = event.seq;
                        out.push(merged_event);
                        continue;
                    }
                }
                out.push(event);
            }
            AcpUpdate::Tool { call } => {
                let prev_pos = out.iter().rposition(|prior| {
                    prior.session_id == event.session_id
                        && matches!(&prior.update, AcpUpdate::Tool { call: prev } if prev.id == call.id)
                });
                if let Some(pos) = prev_pos {
                    let has_intervening_timeline_item = out[pos + 1..].iter().any(|later| {
                        later.session_id == event.session_id
                            && (matches!(
                                &later.update,
                                AcpUpdate::Chunk { .. } | AcpUpdate::Item { .. } | AcpUpdate::Rekey { .. }
                            ) || matches!(
                                &later.update,
                                AcpUpdate::Tool { call: other } if other.id != call.id
                            ))
                    });
                    let has_earlier_anchor = out[..pos].iter().any(|earlier| {
                        earlier.session_id == event.session_id
                            && matches!(&earlier.update, AcpUpdate::Tool { call: prev } if prev.id == call.id)
                    });
                    if !has_intervening_timeline_item || has_earlier_anchor {
                        out.remove(pos);
                    }
                }
                out.push(event);
            }
            AcpUpdate::Status { .. } => {
                if let Some(pos) = out.iter().rposition(|prior| {
                    prior.session_id == event.session_id && matches!(&prior.update, AcpUpdate::Status { .. })
                }) {
                    out.remove(pos);
                }
                out.push(event);
            }
            _ => out.push(event),
        }
    }
    out
}

fn emit(event: AcpEvent) {
    #[cfg(test)]
    tests::record(&event);
    report_power(&event);
    if let Some(app) = APP.get() {
        let pump = EMIT_PUMP.get_or_init(|| start_emit_pump(app.clone()));
        let mut queue = guard(&pump.queue);
        queue.push_back(event);
        pump.wake.notify_one();
    } else {
        // Headless tests have no Tauri AppHandle / EmitPump thread; publish directly.
        crate::mobile_remote::events::publish_acp_event(&event);
    }
}

/// Broadcast a worktree-changed sync event after a checkpoint/hunk revert or undo (R5, ADR-4).
/// Must only be called after releasing `Session::checkpoints` and `Session::order` locks.
pub(crate) fn emit_worktree_changed(session_id: &str, reason: &str) {
    if let Some(app) = APP.get() {
        let _ = app.emit(
            "cliora:acp-worktree-changed",
            serde_json::json!({
                "sessionId": session_id,
                "reason": reason,
            }),
        );
    }
    crate::mobile_remote::events::publish_acp_worktree_changed(session_id, reason);
}

/// Lightweight backend-authoritative summary of one live ACP session for the
/// Attention aggregator (R3, ADR-4). Reads only metadata without cloning timeline history.
#[derive(Clone, Debug)]
pub(crate) struct AcpAttentionSummary {
    pub id: String,
    pub tool_id: String,
    pub directory: String,
    pub title: String,
    pub state: &'static str,
    pub last_turn_reason: &'static str,
    pub end_reason: &'static str,
    pub auth_error: Option<String>,
    pub target_id: Option<String>,
    pub host_label: String,
    pub pending_approvals: u32,
    pub pending_answers: u32,
    pub seq: u64,
}

/// Read lightweight authoritative summaries for all ACP sessions in lock-safe order
/// (cloning `Arc<Session>` before dropping `SESSIONS`).
pub(crate) fn list_attention_summaries() -> Vec<AcpAttentionSummary> {
    let all: Vec<Arc<Session>> = sessions().values().cloned().collect();
    let mut out = Vec::with_capacity(all.len());
    for session in all {
        let state = *guard(&session.state);
        let last_turn_reason = *guard(&session.last_turn_reason);
        let end_reason = *guard(&session.end_reason);
        let auth_error = guard(&session.auth_error).clone();
        let title = guard(&session.info)
            .title
            .clone()
            .unwrap_or_default();
        let pending_permissions = guard(&session.permissions).len();
        let pending_accesses = session.access_pending_ids().len();
        let pending_elicitations = session.elicitation_pending_ids().len();
        let pending_urls = session.url_pending_ids().len();
        let (target_id, host_label) = match session.channel() {
            Some(channel) => {
                let target = channel.target();
                let label = if target.name.trim().is_empty() {
                    target.host.clone()
                } else {
                    target.name.clone()
                };
                (Some(target.id.clone()), label)
            }
            None => (
                session
                    .project_id
                    .as_deref()
                    .and_then(|id| id.strip_prefix("remote:"))
                    .map(|rest| rest.split(':').next().unwrap_or(rest).to_owned()),
                "local".to_owned(),
            ),
        };
        out.push(AcpAttentionSummary {
            id: session.id.clone(),
            tool_id: session.tool_id.clone(),
            directory: session.directory.display().to_string(),
            title,
            state,
            last_turn_reason,
            end_reason,
            auth_error,
            target_id,
            host_label,
            pending_approvals: u32::try_from(pending_permissions + pending_accesses).unwrap_or(u32::MAX),
            pending_answers: u32::try_from(pending_elicitations + pending_urls).unwrap_or(u32::MAX),
            seq: session.seq.load(Ordering::SeqCst),
        });
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

/// Every published state reaches the keep-awake hold (ADR-8): a status or a
/// snapshot names the session's state, the other updates do not change it.
fn report_power(event: &AcpEvent) {
    let state = match &event.update {
        AcpUpdate::Status { status } => status.state,
        AcpUpdate::Snapshot { snapshot } => snapshot.state,
        _ => return,
    };
    crate::power::report(&event.session_id, state);
}

/// Whether a conversation of this launch may switch auto-approval while it
/// runs: the entry approves on the client side. Read from the resolved command
/// or, when the command no longer carries it, from the registry descriptor.
fn auto_approve_toggle(spec: &AcpStart) -> bool {
    let yolo = spec.command.yolo.or_else(|| {
        crate::adapters::Registry::builtins().get(&spec.tool_id).and_then(|adapter| adapter.acp().entry).and_then(|entry| entry.yolo)
    });
    yolo.is_some_and(|yolo| yolo.toggles_at_runtime())
}

pub fn install(app: AppHandle) {
    use tauri::Manager;
    // Cliora's own data (database, credentials, sessions) is never served to
    // an agent, whatever it was granted.
    let paths = app.path();
    for directory in [paths.app_data_dir(), paths.app_local_data_dir(), paths.app_config_dir()]
        .into_iter()
        .flatten()
    {
        crate::safe_fs::protect(&directory);
    }
    let _ = APP.set(app.clone());
    let _ = EMIT_PUMP.get_or_init(|| start_emit_pump(app));
}

/// How much conversation one answer of `list_changed` carries. The window reads
/// it in one piece, so everything at once would hold it for that long.
const MAX_LIST_CHARS: usize = 1_000_000;

/// The conversations a window does not hold yet, or lost updates of, unknown
/// ones first. `known` names what it holds by seq. Updates still on their way
/// are not lost: they arrive in order on the event channel. The answer is
/// bounded, so the window asks again until nothing is left.
pub fn list_changed(known: &HashMap<String, u64>) -> Vec<AcpSessionSnapshot> {
    let mut handles: Vec<Arc<Session>> = sessions().values().cloned().collect();
    handles.retain(|session| {
        known.get(&session.id).is_none_or(|held| {
            let received = guard(&OUTBOX).received(&session.id);
            *held < received.unwrap_or_else(|| session.seq.load(Ordering::SeqCst))
        })
    });
    handles.sort_by(|left, right| (known.contains_key(&left.id), &left.id).cmp(&(known.contains_key(&right.id), &right.id)));
    let mut chars = 0;
    let mut out = Vec::new();
    for session in handles {
        chars += guard(&session.timeline).weight();
        if !out.is_empty() && chars > MAX_LIST_CHARS {
            break;
        }
        out.push(session.snapshot());
    }
    out
}

pub fn list() -> Vec<AcpSessionSnapshot> {
    // Release the global session registry before taking each session's `order()`
    // lock so lookups such as `local_directory` never stall while another
    // conversation is streaming or snapshotting.
    let handles: Vec<Arc<Session>> = sessions().values().cloned().collect();
    let mut snapshots: Vec<_> = handles.into_iter().map(|session| session.snapshot()).collect();
    snapshots.sort_by(|left, right| left.id.cmp(&right.id));
    snapshots
}

/// Minimal identity of a live SSH-hosted ACP conversation, used by remote
/// review commands without cloning the full timeline snapshot.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct RemoteReviewSession {
    pub id: String,
    pub project_id: Option<String>,
    pub remote_session_id: String,
    pub tool_id: String,
    pub directory: String,
    pub mode: LaunchMode,
}

fn remote_review_from(session: &Session) -> Option<RemoteReviewSession> {
    let (key, _) = session.ssh_owner?;
    Some(RemoteReviewSession {
        id: session.id.clone(),
        project_id: session.project_id.clone(),
        remote_session_id: key.to_string(),
        tool_id: session.tool_id.clone(),
        directory: session.directory.to_string_lossy().into_owned(),
        mode: session.current_mode(),
    })
}

pub(crate) fn remote_review_session(id: &str) -> Option<RemoteReviewSession> {
    let session = sessions().get(id)?.clone();
    remote_review_from(&session)
}

pub(crate) fn remote_review_sessions() -> Vec<RemoteReviewSession> {
    sessions()
        .values()
        .filter_map(|session| remote_review_from(session))
        .collect()
}

/// Local path resolution hints from a live ACP session: its working directory,
/// configured additional directories, and file paths touched by its tool calls
/// (most recent first).
pub(crate) struct LocalPathContext {
    pub(crate) directory: PathBuf,
    pub(crate) additional_directories: Vec<PathBuf>,
    pub(crate) referenced_paths: Vec<String>,
}

/// Route repository operations by live host identity without cloning a transcript.
pub(crate) fn local_directory(id: &str) -> Result<Option<PathBuf>, String> {
    let session = lookup(id)?;
    Ok((session.target() == services::TargetKind::Local).then(|| session.directory.clone()))
}

pub(crate) fn local_path_context(id: &str) -> Result<Option<LocalPathContext>, String> {
    let session = lookup(id)?;
    if session.target() != services::TargetKind::Local {
        return Ok(None);
    }
    let directory = session.directory.clone();
    let additional_directories = session
        .environment
        .additional_directories
        .iter()
        .map(PathBuf::from)
        .collect();
    let mut referenced_paths = Vec::new();
    let mut seen = std::collections::HashSet::new();
    {
        let timeline = guard(&session.timeline);
        for item in timeline.items().iter().rev() {
            if let timeline::AcpTimelineItem::Tool(call) = item {
                for loc in call.locations.iter().rev() {
                    if !loc.path.is_empty() && seen.insert(loc.path.clone()) {
                        referenced_paths.push(loc.path.clone());
                    }
                }
                for content in call.content.iter().rev() {
                    if let timeline::AcpToolContent::Diff { path, old_path, .. } = content {
                        if !path.is_empty() && seen.insert(path.clone()) {
                            referenced_paths.push(path.clone());
                        }
                        if let Some(old) = old_path {
                            if !old.is_empty() && seen.insert(old.clone()) {
                                referenced_paths.push(old.clone());
                            }
                        }
                    }
                }
            }
        }
    }
    Ok(Some(LocalPathContext {
        directory,
        additional_directories,
        referenced_paths,
    }))
}

pub(crate) fn running_local_directories() -> Vec<(String, PathBuf)> {
    let handles: Vec<Arc<Session>> = sessions().values().cloned().collect();
    handles
        .into_iter()
        .filter(|s| s.target() == services::TargetKind::Local && !matches!(*guard(&s.state), "failed" | "closed"))
        .map(|s| (s.id.clone(), s.directory.clone()))
        .collect()
}

pub(crate) fn is_live(id: &str) -> bool {
    sessions().get(id).is_some_and(|session| !matches!(*guard(&session.state), "closed" | "failed"))
}

pub fn snapshot(id: &str) -> Result<AcpSessionSnapshot, String> {
    Ok(lookup(id)?.snapshot())
}

/// Add one host notice to a live conversation. The restore path uses it to say
/// what it could not bring back, instead of pretending the session is complete.
pub(crate) fn host_notice(id: &str, level: &'static str, code: &'static str, text: &str) {
    if let Ok(session) = lookup(id) {
        session.notice(level, code, text.to_owned());
    }
}

pub fn native_session_id(id: &str) -> Option<String> {
    sessions().get(id).and_then(|session| guard(&session.native_session_id).clone())
}

/// The ids of every conversation the host still holds, live or ended.
pub fn list_ids() -> Vec<String> {
    let mut ids: Vec<String> = sessions().keys().cloned().collect();
    ids.sort();
    ids
}

/// One change to a conversation's queue of waiting prompts.
pub fn queue(id: &str, op: queue::QueueOp) -> Result<queue::QueueChange, String> {
    lookup(id)?.queue_apply(op)
}

/// Put back the queue a local conversation had before a restart. It waits for
/// the person (see `QueueState::restored`).
pub(crate) fn restore_queue(id: &str, state: queue::QueueState) {
    if let Ok(session) = lookup(id) {
        if session.ssh_owner.is_none() && !state.items.is_empty() {
            session.set_queue(state.restored());
        }
    }
}

/// Submit one turn of plain text.
pub fn prompt(id: &str, text: &str) -> Result<(), String> {
    prompt_with(id, text, &[], None)
}

/// Submit one turn: the text and its attachments. An image needs the agent's
/// image capability; a file inside the session directory is embedded or
/// linked, one outside it needs the user's approval first.
pub fn prompt_with(
    id: &str,
    text: &str,
    attachments: &[AcpAttachment],
    idempotency_key: Option<&str>,
) -> Result<(), String> {
    if text.trim().is_empty() && attachments.is_empty() {
        return Err("提示词为空".into());
    }
    lookup(id)?.begin_turn(text, attachments, idempotency_key)
}

/// Log in with one of the methods the agent declared, then create (or
/// resume) the protocol session. A failure keeps the session waiting for a
/// login and records why, so the user can retry.
pub fn authenticate(id: &str, method_id: &str) -> Result<(), String> {
    lookup(id)?.authenticate(method_id)
}

/// Request native context compaction (`session/compact`), strictly gated on
/// `sessionCapabilities.compact`.
pub fn compact(id: &str) -> Result<(), String> {
    lookup(id)?.compact_session()
}

/// Lazily load bounded read-only history for a reference-backed subagent
/// session (e.g. `conversationId` from `invoke_subagent`) without modifying
/// the parent session's `native_session_id` or `replaying` state.
pub fn load_subagent_history(
    id: &str,
    child_session_id: &str,
    offset: Option<usize>,
    limit: Option<usize>,
) -> Result<AcpSubagentHistory, String> {
    lookup(id)?.load_subagent_history(child_session_id, offset, limit)
}

/// Sign out with a declared method (v1 `logout`, v2 `auth/logout`). The agent
/// must publish the capability; only this conversation's login is affected.
pub fn logout(id: &str, method_id: Option<&str>) -> Result<(), String> {
    lookup(id)?.logout(method_id)
}

/// Answer an open url elicitation once: accept (validate again and open the
/// page), decline or cancel. Opening failure is kept apart from "waiting for
/// the agent's completion".
pub fn respond_url_elicitation(id: &str, request_id: &str, action: &str) -> Result<(), String> {
    let session = lookup(id)?;
    let result = session.respond_url_elicitation(request_id, action);
    if result.is_ok() {
        session.queue_handle_steer();
    }
    result
}

/// Try to open an accepted url elicitation again; the request itself is
/// already answered and the agent hears nothing new.
pub fn open_elicitation_url(id: &str, elicitation_id: &str) -> Result<(), String> {
    lookup(id)?.open_elicitation_url(elicitation_id)
}

/// Ask the agent to stop one work item it published a `cancel` capability for:
/// a tool call or terminal (v2 requests), or a child session (`session/cancel`,
/// both versions). `scope` is the child a tool call belongs to; a call whose id
/// is not unique without it is refused rather than guessed.
pub fn cancel_work_item(id: &str, kind: &str, target: &str, scope: Option<&str>) -> Result<(), String> {
    lookup(id)?.cancel_work_item(kind, target, scope)
}

/// Answer an open elicitation form once: accept (with content), decline or
/// cancel. A late or repeated answer is refused.
pub fn respond_elicitation(id: &str, request_id: &str, action: &str, content: Option<&Value>) -> Result<(), String> {
    let session = lookup(id)?;
    let result = session.respond_elicitation(request_id, action, content);
    if result.is_ok() {
        session.queue_handle_steer();
    }
    result
}

/// Files inside the session directory, as relative paths, for `@` references.
pub fn list_files(id: &str, query: &str, limit: usize) -> Result<AcpFileList, String> {
    list_files_with_refresh(id, query, limit, false)
}

/// Files inside the session directory for `@` references, with optional forced cache refresh.
pub fn list_files_with_refresh(id: &str, query: &str, limit: usize, refresh: bool) -> Result<AcpFileList, String> {
    let session = lookup(id)?;
    if let Some(reason) = session.services().files_refusal() { return Err(reason); }
    session.list_files(query, limit, refresh)
}

/// Read an image file the user dropped on the composer, for its preview and an
/// image block. Inside the session directory it is read directly; outside, the
/// access rules apply with a card of the user's own (see `access`). Refused
/// with the reason when the agent did not declare images, the format or header
/// is wrong, or the file is over the limit.
pub fn read_image(id: &str, path: &str) -> Result<AcpImageFile, String> {
    lookup(id)?.read_image(path)
}

/// Read a relative image file strictly inside a local session's workspace
/// directory for Markdown preview. Refuses non-local sessions, absolute paths,
/// parent traversal and symlinks without opening approval cards or gating on
/// agent image capability or session liveness.
pub fn read_workspace_image(id: &str, path: &str) -> Result<AcpImageFile, String> {
    lookup(id)?.read_workspace_image(path)
}

/// The bytes of one media record of a conversation, for a preview that shows
/// the real picture (R25). The record is addressed by its own id; its bytes are
/// never part of a snapshot, an event or a log.
pub fn media_blob(id: &str, media_id: &str) -> Result<AcpMediaBlob, String> {
    let session = lookup(id)?;
    let blob = guard(&session.media).blob(media_id);
    if let Some(blob) = blob {
        return Ok(blob);
    }
    let reason = guard(&session.media)
        .states()
        .into_iter()
        .find(|record| record.id == media_id)
        .and_then(|record| record.reason);
    Err(match reason {
        Some("oversize") => "该媒体超过保留上限，原图未随会话提供".to_string(),
        Some("unsupported") => "该媒体格式无法预览".to_string(),
        Some("undecodable") => "该媒体数据无法解码".to_string(),
        Some("empty") => "该媒体数据为空".to_string(),
        Some(_) => "该媒体原始数据未随会话提供".to_string(),
        None => "该媒体不属于这个会话".to_string(),
    })
}

/// One page of the agent's own session history for this directory.
pub fn native_sessions(id: &str, cursor: Option<&str>) -> Result<AcpNativeSessionPage, String> {
    lookup(id)?.native_sessions(cursor)
}

/// Remove one native session from the agent's history.
pub fn delete_native_session(id: &str, native_id: &str) -> Result<(), String> {
    lookup(id)?.delete_native_session(native_id)
}

/// Read-only real Git worktree changes for one ACP session.
pub fn worktree_changes(id: &str) -> Result<AcpWorktreeChanges, String> {
    Ok(lookup(id)?.worktree_changes())
}

/// Read-only real Git diff of one changed worktree file.
pub fn worktree_file_diff(id: &str, path: &str) -> Result<AcpWorktreeFileDiff, String> {
    lookup(id)?.worktree_file_diff(path)
}

/// Availability and summary list of local Git turn checkpoints for one session.
pub fn checkpoints(id: &str) -> Result<AcpCheckpointList, String> {
    Ok(lookup(id)?.checkpoints())
}

/// Dry-run preview of reverting a single file or whole turn checkpoint.
pub fn preview_revert(id: &str, turn_id: &str, path: Option<&str>) -> Result<AcpRevertPreview, String> {
    lookup(id)?.preview_revert(turn_id, path)
}

/// Execute a local Git checkpoint revert and append a host timeline notice.
pub fn revert_checkpoint(id: &str, turn_id: &str, path: Option<&str>) -> Result<AcpRevertResult, String> {
    lookup(id)?.revert_checkpoint(turn_id, path)
}

/// Checkpoint-net diff of one file for hunk review (ADR-1): the scope's
/// pre-turn blob against the file on disk now.
pub fn review_file_diff(id: &str, scope: &str, path: &str) -> Result<AcpReviewFileDiff, String> {
    Ok(lookup(id)?.review_file_diff(scope, path))
}

/// Revert one hunk of a reviewed net diff when the file still matches it.
pub fn revert_hunk(
    id: &str,
    scope: &str,
    path: &str,
    base_ref: &str,
    expected_hash: &str,
    hunk: AcpHunkRange,
) -> Result<AcpHunkRevertResult, String> {
    lookup(id)?.revert_hunk(scope, path, base_ref, expected_hash, hunk)
}

/// Undo the latest hunk, file or turn revert of one session (ADR-2).
pub fn undo_revert(id: &str, undo_id: &str) -> Result<AcpUndoResult, String> {
    lookup(id)?.undo_revert(undo_id)
}

/// Result of preparing a `session/fork` launch: an endpoint session opens
/// directly on a fresh connection, while a local/SSH session hands a
/// `LaunchEnvelope` to the unified workbench launcher.
pub(crate) enum ForkTarget {
    Endpoint(Box<AcpSessionSnapshot>),
    Launch(Box<crate::launch::LaunchEnvelope>),
}

/// The prompt a fork sends first once the forked session has been resumed:
/// an edited message, or the original one again (ADR-4).
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AcpForkPrompt {
    pub text: String,
    pub attachments: Vec<AcpAttachment>,
}

/// The longest prompt a conversation carries over the protocol: a first prompt
/// sent once a launch or a fork is ready is held to the same limit as the
/// user message it becomes in the timeline, so anything that was sent and
/// shown can be edited and sent again (a regenerated turn, an edit).
pub const MAX_PROMPT_CHARS: usize = timeline::MAX_MESSAGE_CHARS;

/// Stable error codes of a fork prompt refused before anything is forked; the
/// view words them in the user's language.
pub const FORK_PROMPT_EMPTY: &str = "acp_fork_prompt_empty";
pub const FORK_PROMPT_TOO_LONG: &str = "acp_fork_prompt_too_long";

/// Why a fork did not open its conversation: nothing was forked (`Fork`, or
/// `Prompt` with a stable code when the prompt itself could not be sent), or
/// the agent forked the session but the conversation continuing it could not
/// start (`Start`), so the prompt it was to send is still the user's.
#[derive(Debug)]
pub(crate) enum ForkError {
    Fork(String),
    Prompt(&'static str),
    Start(String),
}

impl ForkError {
    pub(crate) fn message(&self) -> &str {
        match self {
            Self::Fork(message) | Self::Start(message) => message,
            Self::Prompt(code) => code,
        }
    }
}

/// Call `session/fork` (strictly gated on `sessionCapabilities.fork`) and
/// prepare the independent child conversation launch targeting the forked
/// native session id. With `initial`, the child sends that prompt once the
/// forked session has been resumed (never when it was not); a prompt the
/// child could not send is refused before anything is forked.
pub(crate) fn fork_session_prepare(
    id: &str,
    source_native_id: Option<&str>,
    message_id: Option<&str>,
    initial: Option<AcpForkPrompt>,
) -> Result<ForkTarget, ForkError> {
    let session = lookup(id).map_err(ForkError::Fork)?;
    let initial = match initial {
        Some(prompt) => {
            let text = prompt.text.trim().to_owned();
            if text.is_empty() {
                return Err(ForkError::Prompt(FORK_PROMPT_EMPTY));
            }
            if text.chars().count() > MAX_PROMPT_CHARS {
                return Err(ForkError::Prompt(FORK_PROMPT_TOO_LONG));
            }
            session.check_attachments(&prompt.attachments).map_err(ForkError::Fork)?;
            Some(AcpForkPrompt { text, attachments: prompt.attachments })
        }
        None => None,
    };
    let (initial_prompt, attachments) = match initial {
        Some(prompt) => (Some(prompt.text), prompt.attachments),
        None => (None, Vec::new()),
    };
    let inherited_settings = session.fork_inherited_settings();
    let preference = guard(&session.connection).preference;
    if let Some(link) = session.endpoint.clone() {
        let forked_native_id = session.fork_native_session(source_native_id, message_id).map_err(ForkError::Fork)?;
        // Release the newly forked session from this live connection before another
        // endpoint connection attempts to resume/load it, preventing self-occupancy
        // errors on agents that hold an exclusive session lock per subscription.
        session.release_auxiliary_session(&forked_native_id);
        if !attachments.is_empty() {
            guard(&FORK_ATTACHMENTS).insert(forked_native_id.clone(), attachments);
        }
        let mut spec = endpoint_spec();
        spec.protocol = preference;
        // A fork continues with auto-approval as it is now, not as it launched.
        spec.mode = session.current_mode();
        spec.resume_native_id = Some(forked_native_id.clone());
        spec.session_environment = session.environment.clone();
        spec.session_environment.initial_settings = inherited_settings;
        spec.initial_prompt = initial_prompt;
        let started = start_endpoint(spec, link, None);
        // Taken by the new conversation, or left by a start that failed.
        take_fork_attachments(&forked_native_id);
        let snapshot = started.map_err(ForkError::Start)?;
        return Ok(ForkTarget::Endpoint(Box::new(snapshot)));
    }
    // Launch-based forks (local and SSH) never call `session/fork` in the parent
    // process: the new child process executes `session/fork` itself during
    // `establish`, owning the newly forked session from millisecond 0 without
    // cross-process lock handoff races.
    let mut fork_source = session
        .prepare_fork_source(source_native_id, message_id)
        .map_err(ForkError::Fork)?;
    if !attachments.is_empty() {
        let staging_id = uuid::Uuid::new_v4().to_string();
        guard(&FORK_ATTACHMENTS).insert(staging_id.clone(), attachments);
        fork_source.staging_id = Some(staging_id);
    }
    let directory = if session.directory.as_os_str().is_empty() {
        None
    } else {
        Some(session.directory.display().to_string())
    };
    let envelope = crate::launch::LaunchEnvelope {
        request: crate::launch::LaunchRequest {
            tool_id: session.tool_id.clone(),
            project_id: session.project_id.clone(),
            session_id: None,
            directory,
            initial_prompt,
            mode: session.current_mode(),
            resume_latest: false,
            agent: None,
            session_options: None,
            remote_intent: None,
            interaction: Some(crate::launch::InteractionMode::Acp),
        },
        worktree_intent: crate::launch::WorktreeIntent::Given,
        task_text: None,
        worktree: crate::launch::WorktreeLaunchOptions::default(),
        acp_terminal_login: false,
        resume_native_id: None,
        fork_source: Some(fork_source),
        protocol: Some(preference),
        additional_directories: session.environment.additional_directories.clone(),
        system_prompt: session.environment.system_prompt.clone(),
        mcp_servers: session.environment.mcp_servers.clone(),
        // Inherit the active session settings (mode/model/thought_level) on fork.
        acp_initial_settings: inherited_settings,
        initial_attachments: Vec::new(),
    };
    Ok(ForkTarget::Launch(Box::new(envelope)))
}

/// Maximum bytes accepted by `acp_export_markdown` (16 MiB).
const MAX_EXPORT_MARKDOWN_BYTES: usize = 16 * 1024 * 1024;

/// Safely write sanitized conversation Markdown to a user-chosen absolute path.
/// Refuses relative paths, symlinks, non-regular targets and Cliora's own
/// protected data directories.
pub fn export_markdown(destination: &str, content: &str) -> Result<(), String> {
    let trimmed = destination.trim();
    if trimmed.is_empty() {
        return Err("导出文件路径不能为空".into());
    }
    if content.len() > MAX_EXPORT_MARKDOWN_BYTES {
        return Err("导出内容超过 16 MiB 上限".into());
    }
    let path = std::path::Path::new(trimmed);
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err("导出目标为符号链接，已拒绝写入".into());
        }
    }
    let resolved = crate::safe_fs::resolve_local_target(path, crate::safe_fs::Expect::FileOrNew)?;
    crate::safe_fs::write_text_atomic(&resolved, content)?;
    Ok(())
}

pub fn cancel(id: &str) -> Result<(), String> {
    lookup(id)?.cancel_turn()
}

pub fn force_stop(id: &str, expected_turn: Option<&str>) -> Result<(), String> {
    lookup(id)?.force_stop_turn(expected_turn)
}

fn now_epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

/// Look up the protocol `kind` (e.g. `allow_once`, `allow_always`, `reject_always`)
/// of a pending permission option without consuming or modifying the card.
pub fn pending_permission_option_kind(
    id: &str,
    request_id: &str,
    option_id: &str,
) -> Option<String> {
    lookup(id)
        .ok()?
        .pending_permission_option_kind(request_id, option_id)
}

/// Answer a pending authorization request. The option must belong to the card;
/// no option withdraws the request. The card is consumed, so a repeated answer
/// is an error rather than a second protocol reply.
pub fn respond_permission(id: &str, request_id: &str, option_id: Option<&str>) -> Result<(), String> {
    let session = lookup(id)?;
    let result = session.respond(request_id, option_id);
    if result.is_ok() {
        session.queue_handle_steer();
    }
    result
}

/// Answer an out-of-directory approval card: once, for the rest of the
/// session (that category), or deny. The card is consumed; a late or repeated
/// answer is an error.
pub fn respond_access(id: &str, access_id: &str, decision: &str) -> Result<(), String> {
    let answer = AccessAnswer::parse(decision).ok_or("未知的审批答复")?;
    let session = lookup(id)?;
    let result = session.respond_access(access_id, answer);
    if result.is_ok() {
        session.queue_handle_steer();
    }
    result
}

/// Revoke session grants; the next access of each category asks again.
pub fn revoke_grants(id: &str, kinds: &[String]) -> Result<(), String> {
    let kinds: Vec<AccessKind> = kinds
        .iter()
        .map(|kind| AccessKind::parse(kind).ok_or_else(|| format!("未知的授权类别：{kind}")))
        .collect::<Result<_, _>>()?;
    lookup(id)?.revoke_grants(&kinds);
    Ok(())
}

/// End a terminal's process tree at the user's request. The terminal stays
/// readable; the agent sees the exit like any other.
pub fn kill_terminal(id: &str, terminal_id: &str) -> Result<(), String> {
    lookup(id)?.kill_terminal(terminal_id)
}

/// Current shared-service permission profile of a live conversation (R14).
pub fn permission_profile(id: &str) -> Result<AcpPermissionProfile, String> {
    Ok(lookup(id)?.permission_profile())
}

/// Switch the shared-service tiered permission profile of a running conversation (R14).
///
/// - Locked sessions (launched in YOLO via `AcpYolo::Args` / `AcpYolo::Mode`) cannot
///   honestly change at runtime and return an explicit error.
/// - Switching to `AutoYolo` requires `auto_approve_toggle` (`AcpYolo::Client`).
/// - Switching between `Manual` and `WorkspaceSafe` works on any live unlocked session.
pub fn set_permission_profile(id: &str, profile: AcpPermissionProfile) -> Result<LaunchMode, String> {
    let session = lookup(id)?;
    if matches!(*guard(&session.state), "closed" | "failed") {
        return Err("会话已结束，无法切换权限档位".into());
    }
    if session.permission_profile_locked {
        return Err("此会话通过启动参数锁定为 YOLO 模式，运行中无法切换权限档位".into());
    }
    if profile == AcpPermissionProfile::AutoYolo && !session.auto_approve_toggle {
        return Err("此会话不支持运行中切换为 Auto-YOLO，请使用 Workspace Safe 或重启会话".into());
    }
    let next = profile.to_u8();
    let changed = session.permission_profile.swap(next, Ordering::SeqCst) != next;
    if changed {
        session.publish();
    }
    Ok(session.current_mode())
}

/// Switch auto-approval of a running conversation (ADR-9). Only a conversation
/// whose entry approves on the client side may; the next request is decided by
/// the new value. Returns the mode the restore record should keep.
pub fn set_auto_approve(id: &str, enabled: bool) -> Result<LaunchMode, String> {
    let session = lookup(id)?;
    if !session.auto_approve_toggle {
        return Err("此会话不支持运行中切换自动批准".into());
    }
    if matches!(*guard(&session.state), "closed" | "failed") {
        return Err("会话已结束，无法切换自动批准".into());
    }
    let next = if enabled {
        AcpPermissionProfile::AutoYolo
    } else {
        AcpPermissionProfile::Manual
    };
    let changed = session.permission_profile.swap(next.to_u8(), Ordering::SeqCst) != next.to_u8();
    if changed {
        session.publish();
    }
    Ok(session.current_mode())
}

/// What saving an "always allow" rule for a waiting request needs: the
/// project and agent it belongs to, the rule itself and the allow-once option
/// that answers this request. Only a request that offered a candidate has one.
pub(crate) struct RuleDraft {
    pub project_key: String,
    pub tool_id: String,
    pub candidate: permission_rules::AcpRuleCandidate,
    pub option_id: String,
}

pub(crate) fn permission_rule_draft(id: &str, request_id: &str) -> Result<RuleDraft, String> {
    let session = lookup(id)?;
    let project_key = session.rule_project_key();
    if project_key.trim().is_empty() || session.tool_id.trim().is_empty() {
        return Err("此请求无法保存为规则".into());
    }
    let permissions = guard(&session.permissions);
    let pending = permissions.iter().find(|pending| pending.request_id == request_id).ok_or("该授权请求已结束")?;
    let candidate = pending.rule_candidate.clone().ok_or("此请求无法保存为规则")?;
    let option = Session::yolo_option(&pending.options).ok_or("此请求无法保存为规则")?;
    Ok(RuleDraft {
        project_key,
        tool_id: session.tool_id.clone(),
        candidate,
        option_id: option.option_id.clone(),
    })
}

/// Switch the session mode to one the agent declared.
pub fn set_mode(id: &str, mode_id: &str) -> Result<(), String> {
    lookup(id)?.set_mode(mode_id)
}

/// Set one declared configuration option (or the legacy model selector under
/// `LEGACY_MODEL_CONFIG_ID`). A select takes a string value, a boolean a bool.
pub fn set_config(id: &str, config_id: &str, value: &Value) -> Result<(), String> {
    lookup(id)?.set_config(config_id, value)
}

/// The remote owner may outlive SSH once its recovery key is durable.
pub(crate) fn retain_ssh_owner(id: &str) -> Result<(), String> {
    let session = lookup(id)?;
    if session.ssh_owner.is_some_and(|(_, attaching)| !attaching) && guard(&session.native_session_id).is_some() {
        session.request("_cliora/commit", json!({}))?;
    }
    Ok(())
}

/// Release this desktop's transport without ending a persistent SSH agent.
pub(crate) fn detach(id: &str) {
    let session = sessions().remove(id);
    if let Some(session) = session {
        session.ending(|| guard(&session.writer).take());
        crate::session_baseline::forget(id);
        session.exited(None, "closed");
    }
    // A silenced attempt publishes no final state; the hold must not wait for it.
    crate::power::forget(id);
    crate::mobile_remote::events::forget_acp_session(id);
    guard(&OUTBOX).forget(id);
}

pub fn close(id: &str) -> Result<(), String> {
    let session = sessions().get(id).cloned();
    if let Some(session) = session {
        session.close_protocol();
        if let Some((key, _)) = session.ssh_owner {
            if session.request("_cliora/end", json!({})).is_err() {
                let channel = session.channel().ok_or("无法确认远端会话已结束，恢复记录已保留")?;
                let line = crate::remote::session_kernel::command("acp", "end", &key.to_string(), &[]);
                crate::remote::run_command(channel.target(), &line)
                    .map_err(|error| error.to_string())?;
            }
        }
        detach(id);
    }
    let _ = crate::session_host::close_for_owner(id);
    Ok(())
}

/// Establish a new connection generation for an endpoint conversation. A
/// local or SSH session answers that it has no generation to rebuild: its
/// process is the connection, and a retry is a new launch.
pub fn reconnect(id: &str) -> Result<AcpSessionSnapshot, String> {
    lookup(id)?.reconnect()
}

/// Continue the conversation on the connection that replaced the disconnected
/// one. This is the only call that asks the agent to replay: a reconnect alone
/// never resends anything.
pub fn resume_after_reconnect(id: &str) -> Result<AcpSessionSnapshot, String> {
    lookup(id)?.resume_after_reconnect()
}

/// What a connection test found. `ok` is false with the reason when the
/// endpoint could not be reached or refused this client; a certificate or host
/// identity problem is named instead of being retried without verification.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointTest {
    pub ok: bool,
    pub transport: Option<TransportStatus>,
    pub agent: Option<String>,
    pub protocol_version: Option<u64>,
    pub services: Option<AcpClientServices>,
    /// The failure as the view shows it, already redacted.
    pub error: Option<String>,
    /// untrusted, hostname or handshake when a certificate or identity check
    /// failed. Never "verified off".
    pub certificate: Option<&'static str>,
}

/// Open a real conversation over one stored endpoint, report what it negotiated
/// and close it again. Nothing is left running: a test must not leave a live
/// session, a tab or an agent behind.
/// The kernel start an endpoint conversation uses: no local program, no local
/// directory and no client services. A connection test and a conversation start
/// differ only in what happens after the handshake.
fn endpoint_spec() -> AcpStart {
    AcpStart {
        tool_id: "endpoint".into(),
        project_id: None,
        directory: PathBuf::new(),
        mode: LaunchMode::Normal,
        command: AcpCommand {
            program: PathBuf::new(),
            args: Vec::new(),
            environment: Vec::new(),
            remove_environment: Vec::new(),
            origin: "bridge",
            yolo: None,
            yolo_mode: None,
        },
        environment: Vec::new(),
        remove_environment: Vec::new(),
        credential: None,
        session_markers: &[],
        initial_prompt: None,
        resume_native_id: None,
        timeout: Duration::from_secs(30),
        yolo_mode: None,
        protocol: ProtocolPreference::Auto,
        session_environment: SessionEnvironment::default(),
        endpoint: None,
        remote_target: None,
        ssh_owner: None,
    }
}

/// Optional launch parameters forwarded when starting a stored endpoint
/// conversation (`acp_start_endpoint`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EndpointLaunchOptions {
    pub protocol: Option<ProtocolPreference>,
    pub mode: Option<LaunchMode>,
    pub resume_native_id: Option<String>,
    pub session_environment: Option<SessionEnvironment>,
    pub initial_prompt: Option<String>,
}

fn apply_endpoint_options(spec: &mut AcpStart, options: EndpointLaunchOptions) {
    if let Some(protocol) = options.protocol {
        spec.protocol = protocol;
    }
    if let Some(mode) = options.mode {
        spec.mode = mode;
    }
    if let Some(resume_native_id) = options
        .resume_native_id
        .map(|id| id.trim().to_owned())
        .filter(|id| !id.is_empty())
    {
        spec.resume_native_id = Some(resume_native_id);
    }
    if let Some(session_environment) = options.session_environment {
        spec.session_environment = session_environment;
    }
    if let Some(initial_prompt) = options
        .initial_prompt
        .map(|text| text.trim().to_owned())
        .filter(|text| !text.is_empty())
    {
        spec.initial_prompt = Some(initial_prompt);
    }
}

/// Start a real conversation over one stored endpoint. The transport is the same
/// one a connection test uses; nothing here re-implements it. The credential is
/// read from the shared store and travels with this connection only.
pub fn start_stored_endpoint(
    settings: &transport::AcpEndpointSettings,
    credential: Option<String>,
    options: Option<EndpointLaunchOptions>,
) -> Result<AcpSessionSnapshot, String> {
    let plan = transport::plan_endpoint(settings)?;
    if plan.auth == EndpointAuthMode::Bearer && credential.is_none() {
        return Err("端点需要凭据认证，但共享凭据库没有提供该引用".into());
    }
    let link = transport::EndpointLink::new(plan, credential.map(transport::EndpointCredential));
    let mut spec = endpoint_spec();
    if let Some(mut options) = options {
        if let Some(environment) = options.session_environment.as_mut() {
            environment.initial_settings = sanitize_initial_settings(&environment.initial_settings)?;
        }
        apply_endpoint_options(&mut spec, options);
    }
    start_endpoint(spec, link, None)
}

pub fn test_endpoint(settings: &transport::AcpEndpointSettings, credential: Option<String>) -> EndpointTest {
    let plan = match transport::plan_endpoint(settings) {
        Ok(plan) => plan,
        Err(error) => return EndpointTest { ok: false, transport: None, agent: None, protocol_version: None, services: None, error: Some(error), certificate: None },
    };
    if plan.auth == EndpointAuthMode::Bearer && credential.is_none() {
        return EndpointTest {
            ok: false,
            transport: Some(TransportStatus::endpoint(&plan, 1)),
            agent: None,
            protocol_version: None,
            services: None,
            error: Some("端点需要凭据认证，但共享凭据库没有提供该引用".into()),
            certificate: None,
        };
    }
    let link = transport::EndpointLink::new(plan, credential.map(transport::EndpointCredential));
    let spec = endpoint_spec();
    match start_endpoint(spec, link, None) {
        Ok(snapshot) => {
            let name = snapshot
                .agent
                .agent_info
                .as_ref()
                .map(|info| info.title.clone().unwrap_or_else(|| info.name.clone()));
            let result = EndpointTest {
                ok: true,
                transport: Some(snapshot.transport.clone()),
                agent: name,
                protocol_version: Some(snapshot.connection.version),
                services: Some(snapshot.services.clone()),
                error: None,
                certificate: None,
            };
            let _ = close(&snapshot.id);
            result
        }
        Err(error) => {
            let certificate = transport::tls_failure(&error);
            EndpointTest {
                ok: false,
                transport: None,
                agent: None,
                protocol_version: None,
                services: None,
                error: Some(redact(&error)),
                certificate,
            }
        }
    }
}

pub fn shutdown() {
    let all: Vec<Arc<Session>> = sessions().drain().map(|(_, session)| session).collect();
    // At once: each waits for its own agent, and quitting must not add them up.
    std::thread::scope(|scope| {
        for session in &all {
            scope.spawn(move || {
                if session.ssh_owner.is_none() {
                    session.close_protocol();
                } else {
                    // Detach before local cleanup can answer a pending desktop approval.
                    session.ending(|| guard(&session.writer).take());
                }
                crate::session_baseline::forget(&session.id);
                // The app is going away: nobody is left to be reminded.
                session.exited(None, "closed");
            });
        }
    });
}

fn lookup(id: &str) -> Result<Arc<Session>, String> {
    sessions().get(id).cloned().ok_or_else(|| "ACP 会话不存在或已结束".to_string())
}

/// Why one connection attempt did not finish.
enum OpenFailure {
    /// The agent cannot speak the requested version and nothing was created: a
    /// fresh connection may retry v1 (ADR-1 rule 2).
    Retry(protocol::VersionRejection),
    Failed(String),
}

/// The streams one attempt talks to. A retry gets a brand-new pair, so no
/// reader, writer, late response or event of the first attempt can reach the
/// second connection.
type Connector<'a> = dyn FnMut(u64) -> Result<Connected, String> + 'a;

/// Start a real conversation: spawn the agent, then run the shared handshake.
pub(crate) fn start(spec: AcpStart, credential: Option<(String, String)>, restored: Option<Option<crate::session_baseline::SessionBaseline>>) -> Result<AcpSessionSnapshot, String> {
    start_with_attachments(spec, Vec::new(), credential, restored)
}

/// Start a real conversation carrying optional launcher `initial_attachments`
/// into the shared first-turn pipeline (survives `auth_required` and v2->v1
/// protocol retry without changing `AcpStart`).
pub(crate) fn start_with_attachments(
    spec: AcpStart,
    initial_attachments: Vec<AcpAttachment>,
    credential: Option<(String, String)>,
    restored: Option<Option<crate::session_baseline::SessionBaseline>>,
) -> Result<AcpSessionSnapshot, String> {
    start_with_options(spec, initial_attachments, None, credential, restored)
}

/// Start a real conversation carrying optional launcher `initial_attachments`
/// and/or a child-executed `AcpForkSource` (survives `auth_required` and v2->v1
/// protocol retry without changing `AcpStart`).
pub(crate) fn start_with_options(
    spec: AcpStart,
    initial_attachments: Vec<AcpAttachment>,
    fork_source: Option<AcpForkSource>,
    credential: Option<(String, String)>,
    restored: Option<Option<crate::session_baseline::SessionBaseline>>,
) -> Result<AcpSessionSnapshot, String> {
    let mut spec = spec;
    spec.credential = credential;
    let mut connect = |generation: u64| spawn_connected(&spec, generation);
    open_negotiating_with_options(&spec, &initial_attachments, fork_source.as_ref(), &mut connect, restored)
}

/// Start a conversation over a configured HTTP or WebSocket endpoint. Nothing
/// is spawned and no local secret-broker session is created: the endpoint gets
/// its own credential (resolved from the shared store before this call) and
/// nothing else.
pub(crate) fn start_endpoint(
    mut spec: AcpStart,
    link: transport::EndpointLink,
    restored: Option<Option<crate::session_baseline::SessionBaseline>>,
) -> Result<AcpSessionSnapshot, String> {
    spec.endpoint = Some(link.plan.clone());
    spec.credential = None;
    let mut connect = |generation: u64| {
        let attempt = transport::open_endpoint(&link, generation)?;
        Ok(Connected {
            io: attempt.io,
            secret_session: None,
            transport: SessionTransport { status: attempt.status, endpoint: Some(link.clone()), bind: Some(Arc::clone(&attempt.bind)), channel: None },
        })
    };
    open_negotiating(&spec, &mut connect, restored)
}

/// Start from an already connected stream pair: the tests use this, and the
/// process start uses it once the child owns the pipes and its broker session.
#[cfg(test)]
pub(crate) fn open(spec: AcpStart, io: AcpIo) -> Result<AcpSessionSnapshot, String> {
    open_with(spec, io, None, None)
}

/// Start a forked child session from an already connected stream pair (tests).
#[cfg(test)]
pub(crate) fn open_fork(spec: AcpStart, fork_source: AcpForkSource, io: AcpIo) -> Result<AcpSessionSnapshot, String> {
    let remote = remote_project(spec.project_id.as_deref());
    let mut slot = Some(Connected { io, secret_session: None, transport: SessionTransport::for_local(remote, 1) });
    let mut connect = move |_generation: u64| slot.take().ok_or_else(|| "测试连接没有第二个 transport".to_string());
    open_negotiating_with_options(&spec, &[], Some(&fork_source), &mut connect, None)
}

/// A test start that supplies a fresh stream pair per connection generation, so
/// a v1 retry after a version rejection is exercised end to end.
#[cfg(test)]
pub(crate) fn open_negotiating_with(
    spec: AcpStart,
    mut connect: impl FnMut(u64) -> Result<AcpIo, String>,
) -> Result<AcpSessionSnapshot, String> {
    let mut connect = |generation: u64| {
        let io = connect(generation)?;
        let remote = remote_project(spec.project_id.as_deref());
        Ok(Connected { io, secret_session: None, transport: SessionTransport::for_local(remote, generation) })
    };
    open_negotiating(&spec, &mut connect, None)
}

/// One attempt on one already connected pair: the tests own the only transport,
/// so a version rejection that would need a retry has nowhere to go.
#[cfg(test)]
fn open_with(
    spec: AcpStart,
    io: AcpIo,
    secret_session: Option<crate::secrets::session::LocalSession>,
    restored: Option<Option<crate::session_baseline::SessionBaseline>>,
) -> Result<AcpSessionSnapshot, String> {
    let remote = remote_project(spec.project_id.as_deref());
    let mut slot = Some(Connected { io, secret_session, transport: SessionTransport::for_local(remote, 1) });
    let mut connect = move |_generation: u64| slot.take().ok_or_else(|| "测试连接没有第二个 transport".to_string());
    open_negotiating(&spec, &mut connect, restored)
}

/// Whether a rejection leaves v1 as a possible common version. A v2-only (or
/// newer) agent that answered another version has nothing to retry; a `-32022`
/// that lists v1, and a pre-v2 initialize that could not read the request, do.
fn may_retry_v1(rejection: &protocol::VersionRejection) -> bool {
    rejection.supported.is_empty() || rejection.supported.contains(&1)
}

/// Negotiate the version for this connection, then run one attempt.
///
/// An `Auto` launch asks for v2 first. When the agent answers v1 on the same
/// connection, that connection speaks v1 from there on. Only a proved version
/// rejection — `-32022`, or an initialize that could not read the requested
/// version — closes the attempt with nothing created and starts a fresh
/// transport/process that asks for v1. Authentication, business errors and any
/// error after initialization never retry.
fn open_negotiating(
    spec: &AcpStart,
    connect: &mut Connector<'_>,
    restored: Option<Option<crate::session_baseline::SessionBaseline>>,
) -> Result<AcpSessionSnapshot, String> {
    open_negotiating_with_options(spec, &[], None, connect, restored)
}

fn open_negotiating_with_options(
    spec: &AcpStart,
    initial_attachments: &[AcpAttachment],
    fork_source: Option<&AcpForkSource>,
    connect: &mut Connector<'_>,
    restored: Option<Option<crate::session_baseline::SessionBaseline>>,
) -> Result<AcpSessionSnapshot, String> {
    let requested = WireVersion::requested(spec.protocol);
    // The attempt's session takes a fork's staged attachments; a retried attempt
    // gets them again (ADR-4).
    let fork_attachment_key = fork_source
        .and_then(|fork| fork.staging_id.as_deref())
        .or(spec.resume_native_id.as_deref());
    let staged = fork_attachment_key.and_then(|key| guard(&FORK_ATTACHMENTS).get(key).cloned());
    let first = connect(1)?;
    match open_attempt(spec, initial_attachments, fork_source.cloned(), first, restored.clone(), requested, 1, None) {
        Ok(snapshot) => Ok(snapshot),
        Err(OpenFailure::Retry(rejection)) => {
            if spec.protocol != ProtocolPreference::Auto || requested != WireVersion::V2 || !may_retry_v1(&rejection) {
                return Err(no_common_version_message(&rejection));
            }
            if let (Some(key), Some(attachments)) = (fork_attachment_key, staged) {
                guard(&FORK_ATTACHMENTS).insert(key.to_owned(), attachments);
            }
            // A fresh transport and process: the failed attempt is gone and
            // nothing was created on it.
            let second = connect(2)?;
            match open_attempt(spec, initial_attachments, fork_source.cloned(), second, restored, WireVersion::V1, 2, Some(rejection.reason())) {
                Ok(snapshot) => Ok(snapshot),
                Err(OpenFailure::Retry(rejection)) => Err(no_common_version_message(&rejection)),
                Err(OpenFailure::Failed(message)) => Err(message),
            }
        }
        Err(OpenFailure::Failed(message)) => Err(message),
    }
}

/// The readable no-common-version diagnostic, with both sides stated.
fn no_common_version_message(rejection: &protocol::VersionRejection) -> String {
    let supported = if rejection.supported.is_empty() {
        "未声明".to_owned()
    } else {
        rejection.supported.iter().map(u64::to_string).collect::<Vec<_>>().join("、")
    };
    let message = format!(
        "本次请求的版本 {} 与 agent 支持的版本 {} 没有共同版本，无法建立对话",
        rejection.requested, supported
    );
    // The agent's own wording is added only when it says something else.
    if rejection.message.is_empty() || rejection.message.contains("没有共同版本") {
        message
    } else {
        format!("{message}。agent 的说明：{}", rejection.message)
    }
}

/// The one attempt path. A session that cannot finish its handshake — or whose
/// first turn cannot be submitted — is failed and never registered: a launcher
/// that shows an error must not leave a live session or agent behind, and a v1
/// retry must not leave a failed tab from the attempt it replaced.
#[allow(clippy::too_many_arguments)]
fn open_attempt(
    spec: &AcpStart,
    initial_attachments: &[AcpAttachment],
    fork_source: Option<AcpForkSource>,
    connected: Connected,
    restored: Option<Option<crate::session_baseline::SessionBaseline>>,
    requested: WireVersion,
    generation: u64,
    downgrade: Option<AcpDowngradeReason>,
) -> Result<AcpSessionSnapshot, OpenFailure> {
    let Connected { io, secret_session, transport: mut session_transport } = connected;
    let local = spec.target() == services::TargetKind::Local;
    if local && !spec.directory.is_dir() {
        return Err(OpenFailure::Failed("工作目录不存在，无法在选定的目录创建 ACP 会话".into()));
    }
    // An SSH conversation verifies its target channel before anything is
    // published: the directories are resolved *there*, and a target that cannot
    // answer leaves the file and terminal services unavailable with a reason —
    // the conversation itself still starts, and nothing falls back to this
    // machine.
    if local {
        // no channel: a local conversation serves the local file system
    } else if let Some(target) = spec.remote_target.clone() {
        let additional = spec.session_environment.additional_directories.clone();
        session_transport.channel = Some(
            target::TargetChannel::open(target, &spec.directory.display().to_string(), &additional)
                .map(Arc::new),
        );
    }
    let id = uuid::Uuid::new_v4().to_string();
    if local {
        match restored {
            Some(original) => crate::session_baseline::restore(&id, original),
            None => crate::session_baseline::capture(&id, &spec.directory),
        }
    }
    let AcpIo { reader, writer, diagnostics, shutdown } = io;
    let session = Arc::new(Session::new(
        id.clone(),
        spec,
        fork_source,
        ConnectionStart { version: requested, generation, downgrade },
        writer,
        shutdown,
        secret_session,
        session_transport,
    ));
    if !initial_attachments.is_empty() {
        *guard(&session.initial_attachments) = initial_attachments.to_vec();
    }
    // Keep startup updates in order, but don't create a tab before workbench
    // actions can actually reach this session.
    session.opening.store(true, Ordering::SeqCst);
    // A retried connection says what the first one answered, so the view can
    // explain the downgrade instead of silently showing version 1.
    if let Some(reason) = guard(&session.connection).downgrade.clone() {
        session.diagnostic(&format!(
            "上一个连接请求版本 {} 被拒绝（{}），已用新的 transport 重试版本 1",
            reason.requested, reason.message
        ));
    }
    // What the target answered about this conversation's directories: the
    // services the agent may use are decided from it, and the view can say why.
    match session.channel() {
        Some(channel) => session.diagnostic(&format!(
            "SSH 目标通道已验证：{}@{}，会话目录 {}",
            channel.target().user,
            channel.target().host,
            channel.root()
        )),
        None if spec.target() == services::TargetKind::Ssh => {
            session.diagnostic("SSH 目标通道未能验证：文件与终端能力不发布，也不会回退到本机")
        }
        None => {}
    }

    let reader_session = Arc::clone(&session);
    std::thread::spawn(move || read_frames(reader_session, reader, generation));
    if let Some(diagnostics) = diagnostics {
        let diagnostic_session = Arc::clone(&session);
        std::thread::spawn(move || read_diagnostics(diagnostic_session, diagnostics));
    }

    let handshake = (|| -> Result<VersionReply, OpenFailure> {
        let params = match requested {
            WireVersion::V1 => protocol::v1::initialize(&session.services()),
            WireVersion::V2 => protocol::v2::initialize(),
        };
        let result = session.request_raw("initialize", params, session.timeout).map_err(|error| {
            match protocol::version_rejection(requested, error.code, &error.message, error.data.as_ref()) {
                Some(rejection) => {
                    session.diagnostic(&format!("agent 拒绝了版本 {} 的初始化：{}", requested.number(), error.message));
                    OpenFailure::Retry(rejection)
                }
                None => OpenFailure::Failed(error.message),
            }
        })?;
        match protocol::interpret_initialize(requested, &result) {
            protocol::Negotiation::Accepted(version) => Ok(VersionReply { version, result }),
            protocol::Negotiation::NoCommonVersion { supported, message } => {
                Err(OpenFailure::Retry(protocol::VersionRejection {
                    code: None,
                    requested: requested.number(),
                    supported,
                    message,
                }))
            }
        }
    })();
    let reply = match handshake {
        Ok(reply) => reply,
        Err(failure) => {
            session.silence();
            let end_reason = if let OpenFailure::Failed(message) = &failure {
                session.fail(message);
                "failed"
            } else { "exited" };
            crate::session_baseline::forget(&id);
            session.exited(None, end_reason);
            return Err(failure);
        }
    };
    session.adopt_version(reply.version, &reply.result);
    match session.establish() {
        Ok(resumed) => {
            if let Err(error) = session.become_ready(resumed) {
                session.silence();
                session.fail(&error);
                crate::session_baseline::forget(&id);
                session.exited(None, "failed");
                return Err(OpenFailure::Failed(error));
            }
        }
        // The agent wants a login first. That is not a failed start: the
        // session stays, lists the agent's methods and waits for the user.
        Err(SetupError::AuthRequired(reason)) => session.require_auth(reason),
        Err(SetupError::Failed(error)) => {
            session.silence();
            session.fail(&error);
            crate::session_baseline::forget(&id);
            session.exited(None, "failed");
            return Err(OpenFailure::Failed(error));
        }
    }
    let attached = spec.ssh_owner.is_some_and(|(_, attaching)| attaching);
    if attached && matches!(*guard(&session.state), "closed" | "failed") {
        return Err(OpenFailure::Failed("重连期间 SSH 连接已断开".into()));
    }
    let _order = session.order();
    sessions().insert(id, Arc::clone(&session));
    session.opening.store(false, Ordering::SeqCst);
    session.silent.store(false, Ordering::SeqCst);
    session.publish();
    Ok(session.snapshot())
}

/// What a successful initialize answered: the version this connection speaks
/// plus the raw result both version parsers read.
struct VersionReply {
    version: WireVersion,
    result: Value,
}

/// Resolve a bare or relative stdio MCP command (e.g. `npx`, `~/bin/mcp`,
/// `./scripts/mcp.sh`) to an absolute path on the local host without following
/// symlinks (so shims such as volta/asdf/nvm keep their `argv[0]`).
fn resolve_local_mcp_command(command: &str, cwd: &Path) -> Option<String> {
    let expanded = if let Some(rest) = command.strip_prefix("~/").or_else(|| command.strip_prefix("~\\")) {
        dirs::home_dir()
            .map(|home| home.join(rest).to_string_lossy().into_owned())
            .unwrap_or_else(|| command.to_owned())
    } else {
        command.to_owned()
    };
    let resolved = terminal::resolve_program(&expanded, cwd).ok()?;
    let cleaned: PathBuf = resolved
        .components()
        .filter(|component| !matches!(component, std::path::Component::CurDir))
        .collect();
    cleaned.is_absolute().then(|| crate::launch::terminal_path(&cleaned).ok()).flatten()
}

impl Session {
    /// The protocol version this connection actually speaks.
    pub(super) fn version(&self) -> WireVersion {
        *guard(&self.version)
    }

    /// The connection descriptor for one negotiated version, keeping how this
    /// connection is carried and which machine it runs on.
    fn descriptor_for(&self, version: WireVersion) -> AcpConnectionDescriptor {
        let held = guard(&self.connection);
        AcpConnectionDescriptor::new(held.preference, version, held.generation, held.transport, held.target, held.downgrade.clone())
    }

    /// Whether the agent is replaying history right now: a card or a notice that
    /// arrives meanwhile belongs to that history.
    pub(super) fn is_replaying(&self) -> bool {
        self.replaying.load(Ordering::SeqCst)
    }

    /// Take the version the initialize answer selected and the agent's
    /// declaration. A v2 request answered with v1 keeps this connection and
    /// speaks v1 from here on; the descriptor records what really happened.
    fn adopt_version(&self, version: WireVersion, result: &Value) {
        let (mut declared, mut support, logout_method) = match version {
            WireVersion::V1 => {
                // v1 sends the historical session/new fields; adapters may
                // augment system prompt or vendor extension capabilities via
                // `acp_augment_capabilities`.
                let support = protocol::EnvironmentSupport::v1();
                let agent = capabilities::agent_descriptor(result);
                let logout_method = capabilities::v1_logout_method(result);
                (agent, support, logout_method)
            }
            WireVersion::V2 => {
                let (agent, support) = protocol::v2::agent_descriptor(result);
                let logout_method = agent.logout.then_some("auth/logout");
                (agent, support, logout_method)
            }
        };
        if let Some(adapter) = crate::adapters::Registry::builtins().get(&self.tool_id) {
            adapter.acp_augment_capabilities(result, &mut declared, &mut support);
        }
        *guard(&self.environment_support) = support;
        *guard(&self.logout_method) = logout_method.or_else(|| declared.logout.then_some("auth/logout"));
        if !declared.auth_methods.is_empty() {
            let names: Vec<&str> = declared.auth_methods.iter().map(|method| method.id.as_str()).collect();
            self.diagnostic(&format!("可用的登录方式：{}（仅供参考，不是错误）", names.join(", ")));
        }
        {
            let mut current = guard(&self.version);
            *current = version;
            let rebuilt = self.descriptor_for(version);
            *guard(&self.connection) = rebuilt;
        }
        *guard(&self.agent) = declared;
        let limits = guard(&self.connection).limits.clone();
        for limit in limits {
            self.diagnostic(&format!("连接说明：{limit}（正常信息，不是错误）"));
        }
    }

    /// Gate the session environment on the target, the version and what the
    /// agent declared. A value it did not declare is left out and named; an
    /// invalid value keeps the user's input and stops the launch.
    fn environment_plan(&self) -> protocol::EnvironmentPlan {
        let local_resolver = |command: &str, cwd: &Path| resolve_local_mcp_command(command, cwd);
        let resolver = self.is_local().then_some(&local_resolver as &protocol::CommandResolver);
        protocol::plan_environment_with_resolver(
            &self.environment,
            self.version(),
            &self.directory,
            *guard(&self.environment_support),
            resolver,
        )
    }

    /// The session/new parameters of the negotiated version.
    fn new_session_params(&self, cwd: &str, wire: &protocol::WireEnvironment) -> Value {
        match self.version() {
            WireVersion::V1 => protocol::v1::session_new(cwd, wire),
            WireVersion::V2 => protocol::v2::session_new(cwd, wire),
        }
    }

    /// The session/resume parameters of the negotiated version. v2 never sends
    /// `session/load`: a restore resumes and asks for the whole replay with
    /// `{ "type": "start" }`.
    fn resume_session_params(&self, native: &str, cwd: &str, wire: &protocol::WireEnvironment, replay: bool) -> Value {
        match self.version() {
            WireVersion::V1 => protocol::v1::session_resume(native, cwd, wire),
            WireVersion::V2 => protocol::v2::session_resume(native, cwd, wire, replay),
        }
    }

    /// Whether a failed session request means "log in first": the protocol's
    /// auth_required code, or a legacy session/new reply explicitly asking for login.
    fn needs_login(&self, error: &RpcError, allow_legacy: bool) -> bool {
        if error.code == Some(AUTH_REQUIRED_CODE) { return true; }
        if !allow_legacy || error.code.is_none() || guard(&self.agent).auth_methods.is_empty() { return false; }
        let message = error.message.to_lowercase();
        ["not logged in", "authentication required", "login required", "please log in", "未登录", "需要登录"]
            .iter().any(|phrase| message.contains(phrase))
    }

    /// Create the protocol session, or continue the one the launch named.
    ///
    /// v1 prefers `session/resume` (no replay) when the agent declares it, then
    /// `session/load` (history replay). v2 always resumes and never sends
    /// `session/load`. A resume that cannot happen is a failure that keeps the
    /// original record and the reason: a fresh session is only ever opened by
    /// the user, and the launch's first prompt is never resent into it.
    /// Validate fork capability, source session identity, environment plan, and
    /// cursor anchor on the parent session without calling `session/fork` here.
    fn prepare_fork_source(
        &self,
        source_native_id: Option<&str>,
        message_id: Option<&str>,
    ) -> Result<AcpForkSource, String> {
        if !guard(&self.agent).session_capabilities.fork {
            return Err("该 agent 没有声明会话分叉能力（sessionCapabilities.fork），无法执行协议分叉".into());
        }
        let current_native = guard(&self.native_session_id).clone();
        let target_native = source_native_id
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| current_native.clone())
            .ok_or_else(|| "当前会话尚未分配协议会话编号，无法分叉".to_string())?;
        let plan = self.environment_plan();
        if plan.failed() {
            let message = plan
                .blocking
                .iter()
                .map(protocol::EnvironmentIssue::text)
                .collect::<Vec<_>>()
                .join("；");
            return Err(format!("会话环境无法发送：{message}"));
        }
        let trimmed_message_id = message_id
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(ToOwned::to_owned);
        let forking_current = current_native.as_deref() == Some(target_native.as_str());
        let cursor = if forking_current {
            match trimmed_message_id.as_deref() {
                Some(id) => guard(&self.timeline).message_cursor(id),
                None => guard(&self.last_cursor).clone(),
            }
        } else {
            None
        };
        Ok(AcpForkSource {
            source_native_id: target_native,
            message_id: trimmed_message_id,
            cursor,
            staging_id: None,
        })
    }

    /// Returns whether the requested session was continued.
    fn establish(&self) -> Result<bool, SetupError> {
        if self.ssh_owner.is_some_and(|(_, attaching)| attaching) {
            let native = self.resume_target.clone().ok_or_else(|| SetupError::Failed("缺少原远端会话编号".into()))?;
            let setup = self.request("_cliora/attach", json!({"sessionId": native})).map_err(SetupError::Failed)?;
            self.set_native(Some(native));
            self.apply_session_setup(&setup);
            // The owner replays the retained session history in _cliora/live.
            *guard(&self.resume) = "loaded";
            return Ok(true);
        }
        if let Some(fork) = self.fork_source.as_ref() {
            return self.establish_fork(fork);
        }
        self.establish_with(self.resume_target.clone())
    }

    /// Execute `session/fork` directly inside the newly launched child process,
    /// then replay history in the same process when supported (non-fatal if the
    /// agent does not support or refuses same-process replay).
    fn establish_fork(&self, fork: &AcpForkSource) -> Result<bool, SetupError> {
        let cwd = crate::launch::terminal_path(&self.directory).map_err(SetupError::Failed)?;
        let plan = self.environment_plan();
        if plan.failed() {
            let message = plan
                .blocking
                .iter()
                .map(protocol::EnvironmentIssue::text)
                .collect::<Vec<_>>()
                .join("；");
            return Err(SetupError::Failed(format!("会话环境无法发送：{message}")));
        }
        for issue in &plan.skipped {
            self.diagnostic(&issue.text());
        }
        if let Some(text) = plan.skipped_text() {
            self.notice("warning", "environment_not_applied", format!("部分会话环境未发送：{text}"));
        }
        if !guard(&self.agent).session_capabilities.fork {
            let reason = "该 agent 没有声明会话分叉能力（sessionCapabilities.fork），无法执行协议分叉";
            self.diagnostic(reason);
            return Err(SetupError::Failed(reason.to_owned()));
        }
        let fork_params = match self.version() {
            WireVersion::V1 => protocol::v1::session_fork(
                &fork.source_native_id,
                &cwd,
                &plan.wire,
                fork.message_id.as_deref(),
                fork.cursor.as_deref(),
            ),
            WireVersion::V2 => protocol::v2::session_fork(
                &fork.source_native_id,
                &cwd,
                &plan.wire,
                fork.message_id.as_deref(),
                fork.cursor.as_deref(),
            ),
        };
        let result = match self.request_raw("session/fork", fork_params, self.timeout) {
            Ok(result) => result,
            Err(error) if self.needs_login(&error, false) => return Err(SetupError::AuthRequired(error.message)),
            Err(error) => {
                *guard(&self.resume) = "failed";
                let reason = format!("分叉会话失败：{}", error.message);
                self.diagnostic(&reason);
                return Err(SetupError::Failed(reason));
            }
        };
        let forked_native_id = result
            .get("sessionId")
            .or_else(|| result.get("forkedSessionId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(ToOwned::to_owned)
            .ok_or_else(|| SetupError::Failed("agent 未返回分叉后的会话编号".into()))?;
        self.apply_session_setup(&result);
        self.set_native(Some(forked_native_id.clone()));
        *guard(&self.resume) = "resumed";

        // Same-process history replay: this process is the sole owner of
        // `forked_native_id`, so replaying never collides with another client.
        // If the agent does not support or rejects in-process replay, keep the
        // established forked session alive without failing startup.
        let replay_call = {
            let agent = guard(&self.agent);
            match self.version() {
                WireVersion::V2 => agent
                    .session_capabilities
                    .resume
                    .then_some(("session/resume", "resumed")),
                WireVersion::V1 => agent
                    .load_session
                    .then_some(("session/load", "loaded")),
            }
        };
        if let Some((method, outcome)) = replay_call {
            *guard(&self.prompt_echo) = None;
            guard(&self.prompt_echo_aliases).clear();
            self.replaying.store(true, Ordering::SeqCst);
            let replay_params = match method {
                "session/load" => protocol::v1::session_load(&forked_native_id, &cwd, &plan.wire),
                _ => self.resume_session_params(&forked_native_id, &cwd, &plan.wire, true),
            };
            let replay_result = self.request_raw(method, replay_params, self.timeout);
            self.replaying.store(false, Ordering::SeqCst);
            match replay_result {
                Ok(replay_setup) => {
                    self.apply_session_setup(&replay_setup);
                    *guard(&self.resume) = outcome;
                    if self.version() == WireVersion::V2 {
                        self.replaying.store(true, Ordering::SeqCst);
                    } else if method == "session/load" {
                        self.settle_all_running_compactions("completed");
                        self.settle_replayed_running_subagents("completed");
                    }
                }
                Err(error) => {
                    self.diagnostic(&format!(
                        "分叉后同进程回放历史未完成（{method}）：{}；已保留分叉会话继续对话",
                        error.message
                    ));
                }
            }
        }
        Ok(true)
    }

    /// `establish` with the protocol session to continue named explicitly: a
    /// reconnect resumes the one it already had, and nothing else is resent.
    fn establish_with(&self, resume: Option<String>) -> Result<bool, SetupError> {
        let cwd = crate::launch::terminal_path(&self.directory).map_err(SetupError::Failed)?;
        // One plan per attempt: it decides what may be sent, what blocks the
        // launch and what the agent did not declare. An undeclared part is left
        // out and named; the user's input stays where they typed it.
        let plan = self.environment_plan();
        if plan.failed() {
            let message = plan.blocking.iter().map(protocol::EnvironmentIssue::text).collect::<Vec<_>>().join("；");
            return Err(SetupError::Failed(format!("会话环境无法发送：{message}")));
        }
        for issue in &plan.skipped {
            self.diagnostic(&issue.text());
        }
        if let Some(text) = plan.skipped_text() {
            self.notice("warning", "environment_not_applied", format!("部分会话环境未发送：{text}"));
        }
        if let Some(native) = resume {
            let method = self.resume_method();
            let Some((method, outcome)) = method else {
                *guard(&self.resume) = "unsupported";
                let reason = match self.version() {
                    WireVersion::V1 => "该 agent 不支持恢复原会话（未声明 session/resume 或 session/load），原记录已保留；请明确新建会话",
                    WireVersion::V2 => "该 agent 未发布会话基线，无法恢复原会话，原记录已保留；请明确新建会话",
                };
                self.diagnostic(reason);
                return Err(SetupError::Failed(reason.to_owned()));
            };
            // The replay that answers a load or resume names this session: the
            // id is known before the first replayed update arrives, so another
            // session's frames are still told apart.
            // A reconnect already owns the original binding. A failed request
            // must leave it available for retry and for login, which otherwise
            // falls back to the launch plan and can open an unrelated session.
            let already_bound = guard(&self.native_session_id).as_ref() == Some(&native);
            if !already_bound {
                self.set_native(Some(native.clone()));
            }
            // v1 `session/load` replays inside its own answer; a v2 resume asks
            // for a replay that streams afterwards, so its replay state lasts
            // until `replay_complete`.
            let asks_replay = method == "session/load" || self.version() == WireVersion::V2;
            *guard(&self.prompt_echo) = None;
            guard(&self.prompt_echo_aliases).clear();
            self.replaying.store(asks_replay, Ordering::SeqCst);
            let params = match method {
                "session/load" => protocol::v1::session_load(&native, &cwd, &plan.wire),
                _ => self.resume_session_params(&native, &cwd, &plan.wire, true),
            };
            let result = self.request_raw(method, params, self.timeout);
            self.replaying.store(false, Ordering::SeqCst);
            match result {
                Ok(result) => {
                    self.apply_session_setup(&result);
                    *guard(&self.resume) = outcome;
                    if asks_replay && self.version() == WireVersion::V2 {
                        // The replayed updates are on their way; the first prompt
                        // of this session also ends the state (see begin_turn).
                        self.replaying.store(true, Ordering::SeqCst);
                    } else if method == "session/load" {
                        // v1 `session/load` replayed synchronously before returning:
                        // settle any compaction or background subagent left running
                        // in the historical stream.
                        self.settle_all_running_compactions("completed");
                        self.settle_replayed_running_subagents("completed");
                    }
                    return Ok(true);
                }
                Err(error) => {
                    if !already_bound {
                        self.set_native(None);
                    }
                    if self.needs_login(&error, false) {
                        return Err(SetupError::AuthRequired(error.message));
                    }
                    *guard(&self.resume) = "failed";
                    if error.reply && error.message.contains("session is in use by another") {
                        self.diagnostic(&error.message);
                        return Err(SetupError::Failed(
                            "原会话正被另一个客户端占用。请在该客户端关闭会话，然后重试恢复。原记录与环境已保留。".into(),
                        ));
                    }
                    let reason = format!(
                        "无法恢复原会话（{method}）：{}。原记录与环境已保留；如需新会话请明确新建，首条提示不会自动重发",
                        error.message
                    );
                    self.diagnostic(&reason);
                    return Err(SetupError::Failed(reason));
                }
            }
        }
        let result = match self.request_raw("session/new", self.new_session_params(&cwd, &plan.wire), self.timeout) {
            Ok(result) => result,
            Err(error) if self.needs_login(&error, true) => return Err(SetupError::AuthRequired(error.message)),
            Err(error) => return Err(SetupError::Failed(error.message)),
        };
        let native = result
            .get("sessionId")
            .and_then(Value::as_str)
            .ok_or_else(|| SetupError::Failed("agent 未返回会话编号，无法继续对话".into()))?
            .to_owned();
        self.apply_session_setup(&result);
        self.set_native(Some(native));
        Ok(false)
    }

    /// The resume method this version may use, or none when the agent declared
    /// no way to continue a session. A restore wants the history: v1 prefers
    /// the replaying `session/load` and only then `session/resume` (which keeps
    /// the conversation but replays nothing); v2 always resumes and asks for the
    /// replay with `replayFrom: { "type": "start" }`.
    fn resume_method(&self) -> Option<(&'static str, &'static str)> {
        let agent = guard(&self.agent);
        match self.version() {
            // v2 removed session/load: resume is the baseline.
            WireVersion::V2 => agent.session_capabilities.resume.then_some(("session/resume", "resumed")),
            WireVersion::V1 => {
                if agent.load_session {
                    Some(("session/load", "loaded"))
                } else if agent.session_capabilities.resume {
                    Some(("session/resume", "resumed"))
                } else {
                    None
                }
            }
        }
    }

    /// Apply a session answer the way the negotiated version reports it, keeping
    /// any unknown-configuration diagnostic for the view. The answer replaces
    /// the whole option and command set; the snapshot a view reads afterwards
    /// carries it.
    fn apply_session_setup(&self, result: &Value) {
        match self.version() {
            WireVersion::V1 => protocol::v1::apply_session_setup(&mut guard(&self.config), &mut guard(&self.commands), result),
            WireVersion::V2 => {
                let diagnostics = protocol::v2::apply_session_setup(&mut guard(&self.config), &mut guard(&self.commands), result);
                for line in diagnostics {
                    self.diagnostic(&line);
                }
            }
        }
    }


    /// The session exists: it accepts prompts. A declared YOLO mode is
    /// switched to, then the launch's first prompt is submitted — unless the
    /// launch asked to continue a session that did not come back, in which
    /// case the prompt is dropped rather than sent into a different one.
    fn become_ready(self: &Arc<Self>, resumed: bool) -> Result<(), String> {
        *guard(&self.auth_error) = None;
        {
            // An agent that exited while the session was being established
            // stays closed: it never looks ready, and nothing is sent to it.
            let _order = self.order();
            let mut state = guard(&self.state);
            if matches!(*state, "closed" | "failed") {
                return Ok(());
            }
            *state = "ready";
        }
        self.publish();
        if self.ssh_owner.is_some_and(|(_, attaching)| attaching) {
            let replay = self.request("_cliora/live", json!({}))?;
            if replay.get("truncated") == Some(&Value::Bool(true)) {
                self.notice("warning", "remote_replay_truncated", "远端回放已达到保留上限，仅显示最近的消息");
            }
            return Ok(());
        }
        // A YOLO entry that declares a mode switches to it before the first
        // turn. A refusal is reported, and the host still approves on the
        // client side.
        if let Some(mode) = self.yolo_mode.as_deref() {
            if let Err(error) = self.set_mode(mode) {
                self.notice("warning", "yolo_mode_failed", format!("未能切换到 YOLO 模式：{error}"));
            }
        }
        // The mode, model and thought level chosen before launch, after the
        // YOLO switch and before the first prompt (ADR-3). Taken once.
        let settings = std::mem::take(&mut *guard(&self.initial_settings));
        if !settings.is_empty() {
            self.apply_initial_settings(&settings);
        }
        let attachments = std::mem::take(&mut *guard(&self.initial_attachments));
        let prompt = guard(&self.initial_prompt).take();
        if prompt.is_none() && attachments.is_empty() {
            return Ok(());
        }
        if (self.resume_target.is_some() || self.fork_source.is_some()) && !resumed {
            self.notice("info", "prompt_not_sent", "原会话没有恢复，首条提示没有发送");
            return Ok(());
        }
        self.begin_turn(prompt.as_deref().unwrap_or(""), &attachments, None)
    }

    /// Where one initial setting goes in the configuration the agent declared
    /// for this session: a declared option holding the value (the remembered
    /// id first, then the option of the same category), else under v1 the
    /// session modes or the legacy model list. `None` when the value is not
    /// declared here. The flag says the value is already the current one.
    fn initial_setting_target(&self, setting: &AcpInitialSetting) -> Option<(InitialTarget, bool)> {
        let config = guard(&self.config);
        let value = setting.value.as_str();
        let holds = |option: &&AcpConfigOption| option.kind != "boolean" && option.options.iter().any(|choice| choice.value == value);
        let by_id = setting.config_id.as_deref().and_then(|id| config.options.iter().find(|option| option.id == id)).filter(holds);
        let by_category = || config.options.iter().filter(|option| option.category.as_deref() == Some(setting.selector.category())).find(holds);
        if let Some(option) = by_id.or_else(by_category) {
            let current = option.current_value.as_str() == Some(value);
            return Some((InitialTarget::Config(option.id.clone()), current));
        }
        if self.version() != WireVersion::V1 || config.options.iter().any(|option| option.category.as_deref() == Some(setting.selector.category())) {
            return None;
        }
        match setting.selector {
            InitialSettingSelector::Mode => config.modes.as_ref()
                .filter(|modes| modes.available_modes.iter().any(|mode| mode.id == value))
                .map(|modes| (InitialTarget::Mode, modes.current_mode_id == value)),
            InitialSettingSelector::Model => config.models.as_ref()
                .filter(|models| models.available_models.iter().any(|model| model.model_id == value))
                .map(|models| (InitialTarget::Config(LEGACY_MODEL_CONFIG_ID.to_owned()), models.current_model_id == value)),
            InitialSettingSelector::ThoughtLevel => None,
        }
    }

    /// Apply the launch's initial settings through the same checked paths a
    /// view uses. A value the agent did not declare, or a switch it refused, is
    /// skipped: the session keeps the agent's default and one merged notice
    /// names what was kept. A YOLO entry that switches modes keeps its own mode.
    fn apply_initial_settings(&self, settings: &[AcpInitialSetting]) {
        let mut kept = Vec::new();
        for setting in settings {
            if setting.selector == InitialSettingSelector::Mode && self.yolo_mode.is_some() {
                continue;
            }
            let outcome = match self.initial_setting_target(setting) {
                Some((_, true)) => Ok(()),
                Some((InitialTarget::Mode, false)) => self.set_mode(&setting.value),
                Some((InitialTarget::Config(id), false)) => self.set_config(&id, &Value::String(setting.value.clone())),
                None => Err("agent 没有声明这个取值".to_owned()),
            };
            if let Err(error) = outcome {
                self.diagnostic(&format!("启动设置{}「{}」未应用：{error}", setting.selector.label(), setting.value));
                kept.push(format!("{}（{}）", setting.selector.label(), setting.value));
            }
        }
        if !kept.is_empty() {
            self.notice("info", "initial_settings_skipped", format!("已沿用 agent 默认值：{}", kept.join("、")));
        }
    }

    /// Wait for a login. The snapshot lists the agent's methods; the reason is
    /// kept for the view.
    fn require_auth(&self, reason: String) {
        if matches!(*guard(&self.state), "closed" | "failed") {
            return;
        }
        self.diagnostic(&format!("agent 要求先登录：{reason}"));
        *guard(&self.auth_error) = Some(reason);
        *guard(&self.state) = "auth_required";
        *guard(&self.stopping_since) = None;
        self.queue_pause();
        self.notice("warning", "auth_required", "该 agent 需要先登录，请选择一种登录方式");
        self.publish();
    }

    /// Log in through the agent with a declared method, then establish the
    /// session the launch wanted. Only an `agent` method is answered through
    /// the protocol; a terminal method runs in a terminal instead.
    fn authenticate(self: &Arc<Self>, method_id: &str) -> Result<(), String> {
        let methods = guard(&self.agent).auth_methods.clone();
        // An agent that declared no way to log in is never asked to: a call it
        // cannot honour would only look like a login failure.
        if methods.is_empty() {
            return Err("该 agent 未声明任何登录方式，无法执行协议登录".into());
        }
        let method = methods
            .iter()
            .find(|method| method.id == method_id)
            .cloned()
            .ok_or("该登录方式不在 agent 声明的方式中")?;
        if method.kind != "agent" {
            return Err("该登录方式需要在终端中完成，请使用「用终端登录」".into());
        }
        {
            let mut state = guard(&self.state);
            if *state != "auth_required" {
                return Err("该会话当前不需要登录".into());
            }
            *state = "starting";
        }
        self.publish();
        let timeout = self.timeout.max(AUTH_TIMEOUT_FLOOR);
        let (rpc_method, params) = match self.version() {
            WireVersion::V1 => ("authenticate", protocol::v1::authenticate(method_id)),
            // v2 renamed the method; the declared method id still identifies it.
            WireVersion::V2 => ("auth/login", protocol::v2::authenticate(method_id)),
        };
        if let Err(error) = self.request_raw(rpc_method, params, timeout) {
            return Err(self.auth_failed(format!("登录失败：{}", error.message)));
        }
        // A turn asked for the login: the protocol session already exists and
        // keeps its conversation, so it is not created again.
        if guard(&self.native_session_id).is_some() {
            *guard(&self.auth_error) = None;
            {
                let _order = self.order();
                let mut state = guard(&self.state);
                if matches!(*state, "closed" | "failed") {
                    return Err("登录后 agent 已退出，会话已结束".into());
                }
                *state = "ready";
            }
            self.notice("info", "authenticated", format!("已通过「{}」登录", method.name));
            self.settle_state();
            return Ok(());
        }
        match self.establish() {
            Ok(resumed) => {
                self.notice("info", "authenticated", format!("已通过「{}」登录", method.name));
                self.become_ready(resumed)?;
                if matches!(*guard(&self.state), "closed" | "failed") {
                    return Err("登录后 agent 已退出，会话已结束".into());
                }
                Ok(())
            }
            Err(SetupError::AuthRequired(reason)) => Err(self.auth_failed(format!("登录后 agent 仍要求登录：{reason}"))),
            Err(SetupError::Failed(reason)) => Err(self.auth_failed(format!("登录后仍无法建立会话：{reason}"))),
        }
    }

    /// A login that did not work: the session keeps waiting for one, and the
    /// reason is kept for the view. Returns the reason for the caller.
    fn auth_failed(&self, reason: String) -> String {
        {
            let mut state = guard(&self.state);
            if !matches!(*state, "closed" | "failed") {
                *state = "auth_required";
            }
        }
        *guard(&self.auth_error) = Some(reason.clone());
        self.diagnostic(&reason);
        self.publish();
        reason
    }

    /// Sign out through the agent's declared method. Only this connection's
    /// login ends: the confirm text the view shows names the program, the
    /// target and the account, and nothing here touches another host or
    /// account. A method the agent did not declare is refused instead of
    /// guessed, and an agent that published no logout method is left alone.
    fn logout(self: &Arc<Self>, method_id: Option<&str>) -> Result<(), String> {
        let agent = guard(&self.agent).clone();
        if !agent.logout {
            return Err("该 agent 未声明退出登录能力".into());
        }
        if let Some(method_id) = method_id.filter(|id| !id.is_empty()) {
            if !agent.auth_methods.iter().any(|method| method.id == method_id) {
                return Err("该登录方式不在 agent 声明的方式中".into());
            }
        }
        let timeout = self.timeout.max(AUTH_TIMEOUT_FLOOR);
        let (rpc_method, params) = match self.version() {
            WireVersion::V1 => (
                guard(&self.logout_method).unwrap_or("logout"),
                protocol::v1::logout(method_id),
            ),
            WireVersion::V2 => ("auth/logout", protocol::v2::logout(method_id)),
        };
        if let Err(error) = self.request_raw(rpc_method, params, timeout) {
            return Err(format!("退出登录失败：{}", error.message));
        }
        // The agent signed out: this conversation can no longer talk to it
        // without a login, and it says so instead of pretending to be ready.
        *guard(&self.auth_error) = Some("已退出登录，需要重新登录".into());
        {
            let _order = self.order();
            let mut state = guard(&self.state);
            if !matches!(*state, "closed" | "failed") {
                *state = "auth_required";
            }
        }
        self.notice("info", "logged_out", "已退出登录；只影响本次会话使用的登录");
        self.publish();
        Ok(())
    }

    /// Snapshot the active session settings (`mode`, `model`, `thought_level`)
    /// so a forked session inherits the parent's configuration.
    fn fork_inherited_settings(&self) -> Vec<AcpInitialSetting> {
        let config = guard(&self.config);
        let mut settings = Vec::new();
        let find_option = |category: &str, ids: &[&str]| {
            config.options.iter().find(|opt| {
                opt.kind != "boolean"
                    && (opt.category.as_deref() == Some(category) || ids.contains(&opt.id.as_str()))
            })
        };
        if let Some(option) = find_option("mode", &["mode", "permission_mode", "approval_mode"]) {
            if let Some(value) = option.current_value.as_str().map(str::trim).filter(|v| !v.is_empty()) {
                settings.push(AcpInitialSetting {
                    selector: InitialSettingSelector::Mode,
                    config_id: Some(option.id.clone()),
                    value: value.to_owned(),
                });
            }
        } else if let Some(modes) = config.modes.as_ref() {
            let value = modes.current_mode_id.trim();
            if !value.is_empty() {
                settings.push(AcpInitialSetting {
                    selector: InitialSettingSelector::Mode,
                    config_id: None,
                    value: value.to_owned(),
                });
            }
        }
        if let Some(option) = find_option("model", &["model"]) {
            if let Some(value) = option.current_value.as_str().map(str::trim).filter(|v| !v.is_empty()) {
                settings.push(AcpInitialSetting {
                    selector: InitialSettingSelector::Model,
                    config_id: Some(option.id.clone()),
                    value: value.to_owned(),
                });
            }
        } else if let Some(models) = config.models.as_ref() {
            let value = models.current_model_id.trim();
            if !value.is_empty() {
                settings.push(AcpInitialSetting {
                    selector: InitialSettingSelector::Model,
                    config_id: None,
                    value: value.to_owned(),
                });
            }
        }
        if let Some(option) = find_option("thought_level", &["thought_level", "reasoning_effort", "effort"]) {
            if let Some(value) = option.current_value.as_str().map(str::trim).filter(|v| !v.is_empty()) {
                settings.push(AcpInitialSetting {
                    selector: InitialSettingSelector::ThoughtLevel,
                    config_id: Some(option.id.clone()),
                    value: value.to_owned(),
                });
            }
        }
        settings
    }

    /// Request native `session/compact` when the agent declared
    /// `sessionCapabilities.compact`.
    fn compact_session(&self) -> Result<(), String> {
        if !guard(&self.agent).session_capabilities.compact {
            return Err("该 agent 未声明原生上下文压缩能力（sessionCapabilities.compact）".into());
        }
        if matches!(*guard(&self.state), "closed" | "failed" | "starting" | "auth_required") {
            return Err("当前会话状态不可执行上下文压缩".into());
        }
        let native = guard(&self.native_session_id)
            .clone()
            .ok_or_else(|| "当前会话尚未分配协议会话编号，无法压缩".to_string())?;
        let params = match self.version() {
            WireVersion::V1 => protocol::v1::session_compact(&native),
            WireVersion::V2 => protocol::v2::session_compact(&native),
        };
        let result = self
            .request("session/compact", params)
            .map_err(|error| format!("上下文压缩失败：{error}"))?;
        let _order = self.order();
        if guard(&self.timeline).has_running_compaction(None) {
            self.settle_running_compactions(None, "completed");
        } else if let Some(summary) = result
            .get("summary")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let turn_id = self.current_turn_id();
            let cid = result
                .get("compactionId")
                .and_then(Value::as_str)
                .unwrap_or("native-compact");
            let item = guard(&self.timeline).upsert_compaction(None, &turn_id, cid, Some("completed"), Some(summary), None);
            self.emit_update(AcpUpdate::Item { item: AcpTimelineItem::Compaction(item) });
        }
        Ok(())
    }

    /// Route `session/update` frames belonging to the child session currently
    /// being loaded by `load_subagent_history` into an isolated bounded timeline
    /// without touching the parent session's `native_session_id`, `replaying`,
    /// or main timeline.
    fn capture_subagent_history_update(&self, params: &Value) -> bool {
        let Some(sent) = params.get("sessionId").and_then(Value::as_str) else {
            return false;
        };
        if guard(&self.native_session_id).as_deref() == Some(sent) {
            return false;
        }
        let mut slot = guard(&self.subagent_loader);
        let Some(capture) = slot.as_mut() else {
            return false;
        };
        if capture.child_session_id != sent {
            return false;
        }
        let update = params.get("update").cloned().unwrap_or(Value::Null);
        let kind = update.get("sessionUpdate").and_then(Value::as_str).unwrap_or_default();
        if kind == "replay_complete" {
            let (lock, cv) = &*capture.done;
            *guard(lock) = SubagentReplaySignal::Completed;
            cv.notify_all();
            return true;
        }
        if capture.timeline.items().len() >= capture.item_limit
            || capture.timeline.weight() >= history::MAX_SUBAGENT_HISTORY_CHARS
        {
            capture.truncated = true;
            return true;
        }
        let child = Some(capture.child_session_id.as_str());
        let version = self.version();
        match kind {
            "agent_message_chunk" => {
                let (text, _) = chunk_parts(&update);
                if !text.is_empty() {
                    let msg_id = update.get("messageId").and_then(Value::as_str);
                    capture.timeline.append_chunk("agent", msg_id, child, "", &text);
                }
            }
            "agent_thought_chunk" => {
                let (text, _) = chunk_parts(&update);
                if !text.is_empty() {
                    let msg_id = update.get("messageId").and_then(Value::as_str);
                    capture.timeline.append_chunk("thought", msg_id, child, "", &text);
                }
            }
            "user_message_chunk" => {
                let (text, _) = chunk_parts(&update);
                if !text.is_empty() {
                    let msg_id = update.get("messageId").and_then(Value::as_str);
                    capture.timeline.append_chunk("user", msg_id, child, "", &text);
                }
            }
            "agent_message" | "agent_thought" | "user_message" => {
                let role = match kind {
                    "agent_thought" => "thought",
                    "user_message" => "user",
                    _ => "agent",
                };
                let msg_id = update
                    .get("messageId")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(|| capture.timeline.auto_id(&format!("replay-{role}")));
                let text = update
                    .get("content")
                    .and_then(|c| match c {
                        Value::Array(blocks) => {
                            let joined: Vec<String> = blocks.iter().filter_map(timeline::block_text).collect();
                            (!joined.is_empty()).then(|| joined.join("\n"))
                        }
                        other => timeline::block_text(other),
                    });
                capture.timeline.set_message(role, &msg_id, child, "", text.as_deref(), None, None);
            }
            "tool_call" | "tool_call_update" => {
                let call_id = update.get("toolCallId").and_then(Value::as_str);
                let enriched = call_id
                    .and_then(|cid| capture.projected_tools.get(cid))
                    .map(|state| Self::merge_tool_identity(&update, &state.tool_identity))
                    .unwrap_or_else(|| update.clone());
                let adapter_proj = crate::adapters::Registry::builtins()
                    .get(&self.tool_id)
                    .and_then(|adapter| adapter.acp_normalize_tool_call(&enriched));
                let mut record_suppressed = |cid: Option<&str>, src: &Value| {
                    if let Some(cid) = cid {
                        if capture.projected_tools.len() >= 1_024 && !capture.projected_tools.contains_key(cid) {
                            capture.projected_tools.clear();
                        }
                        let mut identity = capture
                            .projected_tools
                            .get(cid)
                            .and_then(|existing| existing.tool_identity.as_object().cloned())
                            .unwrap_or_default();
                        if let Some(fresh) = Self::extract_tool_identity(src).as_object() {
                            for (k, v) in fresh {
                                identity.entry(k.clone()).or_insert_with(|| v.clone());
                            }
                        }
                        capture.projected_tools.insert(
                            cid.to_owned(),
                            ProjectedToolState {
                                tool_identity: Value::Object(identity),
                                subagent_session_id: None,
                                suppressed: true,
                                preserve_active_on_completion: false,
                                streamed_text: String::new(),
                                streamed_session_ids: Vec::new(),
                            },
                        );
                    }
                };
                match adapter_proj {
                    Some(crate::adapters::AcpAdapterProjection::PlanSteps { plan_id, entries, markdown, suppress_tool }) => {
                        capture.timeline.upsert_plan(child, "", &plan_id, entries, markdown.map(Some));
                        if suppress_tool {
                            record_suppressed(call_id, &enriched);
                            return true;
                        }
                    }
                    Some(crate::adapters::AcpAdapterProjection::PlanTaskUpsert {
                        plan_id,
                        task_id,
                        content,
                        status,
                        priority,
                        suppress_tool,
                    }) => {
                        let list = capture.plan_tasks.entry(plan_id.clone()).or_default();
                        if let Some((_, existing)) = list.iter_mut().find(|(id, _)| id == &task_id) {
                            if let Some(text) = content.filter(|t| !t.trim().is_empty()) {
                                existing.content = text;
                            }
                            if let Some(next_status) = status {
                                existing.status = next_status;
                            }
                            if let Some(next_priority) = priority {
                                existing.priority = next_priority;
                            }
                        } else if list.len() < 200 {
                            list.push((
                                task_id,
                                AcpPlanEntry {
                                    content: content.unwrap_or_else(|| "任务".to_owned()),
                                    priority: priority.unwrap_or("medium"),
                                    status: status.unwrap_or("pending"),
                                },
                            ));
                        }
                        let entries: Vec<AcpPlanEntry> = list.iter().map(|(_, entry)| entry.clone()).collect();
                        capture.timeline.upsert_plan(child, "", &plan_id, entries, None);
                        if suppress_tool {
                            record_suppressed(call_id, &enriched);
                            return true;
                        }
                    }
                    Some(
                        crate::adapters::AcpAdapterProjection::SubagentRef { suppress_tool, .. }
                        | crate::adapters::AcpAdapterProjection::SubagentPatch { suppress_tool, .. }
                        | crate::adapters::AcpAdapterProjection::SettleActiveSubagents { suppress_tool, .. },
                    ) => {
                        if suppress_tool {
                            record_suppressed(call_id, &enriched);
                            return true;
                        }
                    }
                    Some(crate::adapters::AcpAdapterProjection::Batch(items)) => {
                        let any_suppressed = items.iter().any(|item| matches!(
                            item,
                            crate::adapters::AcpAdapterProjection::PlanSteps { suppress_tool: true, .. }
                                | crate::adapters::AcpAdapterProjection::PlanTaskUpsert { suppress_tool: true, .. }
                                | crate::adapters::AcpAdapterProjection::SubagentRef { suppress_tool: true, .. }
                                | crate::adapters::AcpAdapterProjection::SubagentPatch { suppress_tool: true, .. }
                                | crate::adapters::AcpAdapterProjection::SettleActiveSubagents { suppress_tool: true, .. }
                        ));
                        if any_suppressed {
                            record_suppressed(call_id, &enriched);
                            return true;
                        }
                    }
                    Some(crate::adapters::AcpAdapterProjection::ToolSummary { patch }) => {
                        let call = match version {
                            WireVersion::V2 => capture.timeline.upsert_tool_v2(child, "", &update, "工具调用", &mut |_, _| None),
                            WireVersion::V1 => capture.timeline.upsert_tool(child, "", &update, "工具调用"),
                        };
                        if let Some(call) = call {
                            capture.timeline.apply_tool_patch(
                                child,
                                &call.call_id,
                                patch.title.as_deref(),
                                patch.tool_kind,
                                &patch.locations,
                            );
                        }
                        return true;
                    }
                    Some(crate::adapters::AcpAdapterProjection::CompactionSettled { .. }) => {}
                    None => {
                        if call_id.is_some_and(|cid| capture.projected_tools.get(cid).is_some_and(|s| s.suppressed)) {
                            return true;
                        }
                    }
                }
                match version {
                    WireVersion::V2 => {
                        capture.timeline.upsert_tool_v2(child, "", &update, "工具调用", &mut |_, _| None);
                    }
                    WireVersion::V1 => {
                        capture.timeline.upsert_tool(child, "", &update, "工具调用");
                    }
                }
            }
            "tool_call_content_chunk" => {
                let call_id = update.get("toolCallId").and_then(Value::as_str);
                if call_id.is_some_and(|cid| capture.projected_tools.get(cid).is_some_and(|s| s.suppressed)) {
                    return true;
                }
                capture.timeline.append_tool_content(child, "", &update, &mut |_, _| None);
            }
            "plan" | "plan_update" => {
                let entries = capabilities::parse_plan(&update);
                let plan_id = update.get("planId").and_then(Value::as_str).unwrap_or_default();
                capture.timeline.upsert_plan(child, "", plan_id, entries, None);
            }
            _ => {}
        }
        if capture.timeline.items().len() >= capture.item_limit
            || capture.timeline.weight() >= history::MAX_SUBAGENT_HISTORY_CHARS
        {
            capture.truncated = true;
        }
        true
    }

    fn set_subagent_load_state(&self, child_session_id: &str, load_state: &str, summary: Option<&str>) {
        let _order = self.order();
        let updated = {
            let mut timeline = guard(&self.timeline);
            let target_key = timeline
                .items()
                .iter()
                .find_map(|item| match item {
                    AcpTimelineItem::Subagent(sub)
                        if sub.session_id == child_session_id
                            || sub.reference_session_id.as_deref() == Some(child_session_id) =>
                    {
                        Some(sub.session_id.clone())
                    }
                    _ => None,
                });
            let Some(key) = target_key else {
                return;
            };
            let owner = guard(&self.children).get(&key).cloned().flatten();
            let turn_id = self.current_turn_id();
            let mut patch = json!({ "loadState": load_state });
            if let Some(summary) = summary.filter(|s| !s.trim().is_empty()) {
                patch["summary"] = Value::String(summary.to_owned());
            }
            timeline.patch_subagent(&key, owner.as_deref(), &turn_id, &patch)
        };
        self.emit_update(AcpUpdate::Item { item: AcpTimelineItem::Subagent(updated) });
    }

    /// Lazily load bounded, read-only history for a reference-backed subagent.
    /// Never overwrites `self.native_session_id` or `self.replaying`.
    fn load_subagent_history(
        &self,
        child_session_id: &str,
        offset: Option<usize>,
        limit: Option<usize>,
    ) -> Result<AcpSubagentHistory, String> {
        let child_id = child_session_id.trim();
        if child_id.is_empty() {
            return Err("缺少子会话编号".into());
        }
        if guard(&self.native_session_id).as_deref() == Some(child_id) {
            return Err("不能将主会话作为子会话历史加载".into());
        }
        if let Some((cached, truncated)) = guard(&self.subagent_histories).get(child_id).cloned() {
            return Ok(history::page_subagent_history(child_id, &cached, truncated, offset, limit, None));
        }
        // If inline child items already exist in the main timeline (e.g. from
        // live `subagent_update` streaming), serve them directly without RPC.
        let inline: Vec<AcpTimelineItem> = guard(&self.timeline)
            .items()
            .iter()
            .filter(|item| match item {
                AcpTimelineItem::Message(m) => m.subagent.as_deref() == Some(child_id),
                AcpTimelineItem::Tool(t) => t.subagent.as_deref() == Some(child_id),
                AcpTimelineItem::Notice(n) => n.subagent.as_deref() == Some(child_id),
                AcpTimelineItem::Access(a) => a.subagent.as_deref() == Some(child_id),
                AcpTimelineItem::Elicitation(e) => e.subagent.as_deref() == Some(child_id),
                AcpTimelineItem::Plan(p) => p.subagent.as_deref() == Some(child_id),
                AcpTimelineItem::Compaction(c) => c.subagent.as_deref() == Some(child_id),
                AcpTimelineItem::Turn(_) | AcpTimelineItem::Subagent(_) => false,
            })
            .take(history::MAX_SUBAGENT_HISTORY_ITEMS)
            .cloned()
            .collect();
        // Never send `session/resume`, `session/load`, or `session/close` for a
        // child session that is registered and still live on this connection, or
        // already streamed inline items into the timeline: doing so can block or
        // prematurely close an active native subagent.
        let is_live_registered_child = {
            let registered = guard(&self.children).contains_key(child_id);
            if registered {
                let timeline = guard(&self.timeline);
                let subagent_entry = timeline
                    .get(&timeline::subagent_item_id(child_id))
                    .and_then(|item| match item {
                        AcpTimelineItem::Subagent(sub) => Some(sub),
                        _ => None,
                    })
                    .or_else(|| {
                        timeline.items().iter().rev().find_map(|item| match item {
                            AcpTimelineItem::Subagent(sub)
                                if sub.reference_session_id.as_deref() == Some(child_id) =>
                            {
                                Some(sub)
                            }
                            _ => None,
                        })
                    });
                match subagent_entry {
                    Some(sub) => subagent_is_active_state(sub.state.as_deref()),
                    None => true,
                }
            } else {
                false
            }
        };
        if is_live_registered_child || !inline.is_empty() {
            return Ok(history::page_subagent_history(child_id, &inline, false, offset, limit, None));
        }
        if matches!(*guard(&self.state), "closed" | "failed" | "starting" | "auth_required") {
            return Err("当前会话已断开或未就绪，无法加载子会话历史".into());
        }
        let (method, params) = {
            let cwd = crate::launch::terminal_path(&self.directory)?;
            let wire = protocol::WireEnvironment::default();
            let agent = guard(&self.agent).clone();
            match self.version() {
                WireVersion::V1 => {
                    if !agent.load_session {
                        return Ok(history::page_subagent_history(
                            child_id,
                            &inline,
                            false,
                            offset,
                            limit,
                            Some("该 agent 未声明 loadSession 能力，仅展示已有摘要".into()),
                        ));
                    }
                    ("session/load", protocol::v1::session_load(child_id, &cwd, &wire))
                }
                WireVersion::V2 => {
                    if !agent.session_capabilities.resume {
                        return Ok(history::page_subagent_history(
                            child_id,
                            &inline,
                            false,
                            offset,
                            limit,
                            Some("该 agent 未声明会话恢复能力，仅展示已有摘要".into()),
                        ));
                    }
                    ("session/resume", protocol::v2::session_resume(child_id, &cwd, &wire, true))
                }
            }
        };
        let version = self.version();
        let done = Arc::new((Mutex::new(SubagentReplaySignal::Pending), Condvar::new()));
        {
            let mut loader = guard(&self.subagent_loader);
            if loader.is_some() {
                return Err("正在加载另一个子会话历史，请稍后再试".into());
            }
            *loader = Some(SubagentHistoryCapture {
                child_session_id: child_id.to_owned(),
                timeline: Timeline::new(history::MAX_SUBAGENT_HISTORY_CHARS),
                item_limit: history::MAX_SUBAGENT_HISTORY_ITEMS,
                truncated: false,
                projected_tools: HashMap::new(),
                plan_tasks: HashMap::new(),
                done: Arc::clone(&done),
            });
        }
        struct LoaderGuard<'a>(&'a Session);
        impl Drop for LoaderGuard<'_> {
            fn drop(&mut self) {
                *guard(&self.0.subagent_loader) = None;
            }
        }
        let _guard = LoaderGuard(self);
        self.set_subagent_load_state(child_id, "loading", None);
        let timeout = self.timeout.min(Duration::from_secs(15));
        let started = Instant::now();
        let rpc_result = self.request_raw(method, params, timeout);
        let mut replay_error: Option<String> = None;
        if rpc_result.is_ok() && version == WireVersion::V2 {
            // ACP v2 `session/resume` with `replayFrom: { type: "start" }`
            // answers the RPC first and streams child `session/update` frames
            // afterwards until `replay_complete`. Keep `subagent_loader` active
            // until that signal arrives so replayed frames remain isolated and
            // bounded instead of leaking into the parent timeline.
            let (lock, cv) = &*done;
            let mut signal = guard(lock);
            while *signal == SubagentReplaySignal::Pending {
                let remaining = timeout.saturating_sub(started.elapsed());
                if remaining.is_zero() {
                    replay_error = Some("加载子会话历史超时，未收到回放完成信号".into());
                    break;
                }
                let (next, wait_result) = cv.wait_timeout(signal, remaining).unwrap_or_else(|e| e.into_inner());
                signal = next;
                if wait_result.timed_out() && *signal == SubagentReplaySignal::Pending {
                    replay_error = Some("加载子会话历史超时，未收到回放完成信号".into());
                    break;
                }
            }
            if *signal == SubagentReplaySignal::Disconnected {
                replay_error = Some("加载子会话历史失败：与 agent 的连接已断开".into());
            }
        }
        let captured = guard(&self.subagent_loader).take();
        if rpc_result.is_ok() {
            self.release_auxiliary_session(child_id);
        }
        let (items, truncated) = captured
            .map(|cap| (cap.timeline.items().to_vec(), cap.truncated))
            .unwrap_or_default();
        match rpc_result {
            Ok(_) if replay_error.is_none() => {
                let reply_summary = items.iter().rev().find_map(|item| match item {
                    AcpTimelineItem::Message(m) if m.role == "agent" && !m.text.trim().is_empty() => {
                        Some(m.text.clone())
                    }
                    _ => None,
                });
                self.set_subagent_load_state(child_id, "loaded", reply_summary.as_deref());
                {
                    let mut cache = guard(&self.subagent_histories);
                    if cache.len() >= history::MAX_CACHED_SUBAGENTS && !cache.contains_key(child_id) {
                        cache.clear();
                    }
                    cache.insert(child_id.to_owned(), (items.clone(), truncated));
                }
                Ok(history::page_subagent_history(child_id, &items, truncated, offset, limit, None))
            }
            Ok(_) => {
                self.set_subagent_load_state(child_id, "error", None);
                Ok(history::page_subagent_history(
                    child_id,
                    &items,
                    truncated,
                    offset,
                    limit,
                    replay_error,
                ))
            }
            Err(error) => {
                self.set_subagent_load_state(child_id, "error", None);
                Ok(history::page_subagent_history(
                    child_id,
                    &items,
                    truncated,
                    offset,
                    limit,
                    Some(format!("加载子会话历史失败：{}", error.message)),
                ))
            }
        }
    }

    /// Ask the agent to stop one of its own work items (v2 only). The object
    /// itself must publish `cancel`: this host never offers a stop the agent
    /// did not say it accepts, and a withdrawn capability removes it at once.
    /// Stop one work item. `scope` is the child session a tool call was reported
    /// under, when the view knows it: the same `toolCallId` can exist in the
    /// conversation and in several children, so a call that cannot be resolved
    /// to exactly one session is refused rather than stopping the wrong one.
    ///
    /// A tool call and a terminal are stopped through the v2 requests
    /// `tool_call/cancel` / `terminal/cancel`; a child session is stopped through
    /// `session/cancel`, which both versions define, so a v1 child can be
    /// stopped on its own. Every path needs the object's own `cancel`
    /// capability: a withdrawal removes the action.
    fn cancel_work_item(&self, kind: &str, target: &str, scope: Option<&str>) -> Result<(), String> {
        let version = self.version();
        let native = guard(&self.native_session_id).clone().unwrap_or_default();
        match kind {
            "tool" => {
                if version != WireVersion::V2 {
                    return Err("该协议版本不提供按工具取消，请停止整个轮次".into());
                }
                let call = self.resolve_tool(target, scope)?;
                if !call.capabilities.iter().any(|name| name == "cancel") {
                    return Err("该工具调用没有声明可以取消".into());
                }
                // A child's tool call is cancelled in that child's session, so a
                // parent and a child that report the same id never interfere.
                let session = call.subagent.clone().unwrap_or_else(|| native.clone());
                self.request_raw("tool_call/cancel", protocol::v2::tool_cancel(&session, target), self.timeout)
                    .map(|_| ())
                    .map_err(|error| format!("取消该工具调用失败：{}", error.message))
            }
            "terminal" => {
                if version != WireVersion::V2 {
                    return Err("该协议版本不提供按终端取消，请停止整个轮次".into());
                }
                if !guard(&self.terminals).may_cancel(target) {
                    return Err("该终端没有声明可以取消".into());
                }
                self.request_raw("terminal/cancel", protocol::v2::terminal_cancel(&native, target), self.timeout)
                    .map(|_| ())
                    .map_err(|error| format!("取消该终端失败：{}", error.message))
            }
            "session" => {
                // A child session is stopped through session/cancel, which v1 and
                // v2 both define, and only when that child published the
                // capability itself.
                let child = match guard(&self.timeline).items().iter().find_map(|item| match item {
                    AcpTimelineItem::Subagent(child) if child.session_id == target => Some(child.clone()),
                    _ => None,
                }) {
                    Some(child) => child,
                    None => return Err("该子会话不在本会话中".into()),
                };
                if !child.capabilities.iter().any(|name| name == "cancel") {
                    return Err("该子会话没有声明可以取消".into());
                }
                if matches!(*guard(&self.state), "closed" | "failed") {
                    return Err("会话已结束".into());
                }
                self.write_value(&json!({
                    "jsonrpc": "2.0",
                    "method": "session/cancel",
                    "params": { "sessionId": target },
                }))?;
                self.notice("info", "subagent_cancelled", format!("已请求取消子会话：{}", child.summary));
                Ok(())
            }
            _ => Err("未知的工作项类型".into()),
        }
    }

    /// The one tool call `call_id` names. With a scope it must be that child's
    /// call; without one the id must be unique across the conversation and every
    /// child, or nothing is stopped.
    fn resolve_tool(&self, call_id: &str, scope: Option<&str>) -> Result<AcpToolCall, String> {
        let matches: Vec<AcpToolCall> = guard(&self.timeline)
            .items()
            .iter()
            .filter_map(|item| match item {
                AcpTimelineItem::Tool(call) if call.call_id == call_id => Some(call.clone()),
                _ => None,
            })
            .collect();
        if let Some(scope) = scope {
            let wanted = if scope.is_empty() { None } else { Some(scope) };
            let mut scoped = matches.into_iter().filter(|call| call.subagent.as_deref() == wanted);
            let first = scoped.next().ok_or("该工具调用不属于指定的会话")?;
            if scoped.next().is_some() {
                return Err("该工具调用在指定会话中出现多次，无法唯一确定".into());
            }
            return Ok(first);
        }
        match matches.len() {
            0 => Err("该工具调用不在本会话中".into()),
            1 => Ok(matches.into_iter().next().unwrap()),
            // A parent and a child may report the same toolCallId: stopping
            // "the" call would be a guess, so nothing is stopped.
            _ => Err("同一 toolCallId 同时出现在多个会话中，请从所属子会话取消".into()),
        }
    }
}

/// A JSON-RPC id as a number. The wire allows a number or a string, and an agent
/// may echo one form for the other, so both are read the same way.
pub(crate) fn normalize_request_id(value: &Value) -> Option<u64> {
    match value {
        Value::Number(number) => number.as_u64().or_else(|| number.as_i64().and_then(|value| u64::try_from(value).ok())),
        Value::String(text) => text.trim().parse::<u64>().ok(),
        _ => None,
    }
}

/// Whether two request ids name the same request. A number and the same digits
/// as a string are one id; anything else is compared exactly.
pub(crate) fn same_request_id(left: &Value, right: &Value) -> bool {
    match (normalize_request_id(left), normalize_request_id(right)) {
        (Some(left), Some(right)) => left == right,
        _ => left == right,
    }
}

/// Ask the agent to withdraw one of the requests this client sent (the history
/// list, a long read). The id is the one the agent received; the caller waiting
/// on it is unblocked with a cancellation.
pub fn cancel_request(id: &str, request_id: &Value) -> Result<(), String> {
    lookup(id)?.cancel_outgoing(request_id)
}

/// The requests this client is still waiting on: a caller can withdraw one by
/// its id instead of waiting for the deadline.
pub fn outgoing_requests(id: &str) -> Result<Vec<AcpOutgoingRequest>, String> {
    Ok(lookup(id)?.outgoing())
}

fn read_frames(session: Arc<Session>, reader: Box<dyn Read + Send>, generation: u64) {
    let limit = if session.ssh_owner.is_some() { MAX_HOSTED_FRAME_BYTES } else { MAX_FRAME_BYTES };
    let mut reader = BufReader::new(reader);
    let mut line = Vec::new();
    loop {
        // Bound each line before allocating for it. BufRead scans each byte
        // once and reuses the allocation across small protocol frames.
        match (&mut reader).take((limit + 1) as u64).read_until(b'\n', &mut line) {
            Ok(0) => break,
            Ok(read) if line.last() == Some(&b'\n') => {
                session.handle_frame(generation, &line[..read - 1]);
                if line.capacity() > 64 * 1024 {
                    line = Vec::new();
                } else {
                    line.clear();
                }
            }
            Ok(read) if read > limit => {
                if generation == session.generation.current() {
                    session.fail("协议帧超过大小上限，已断开");
                    session.exited(None, "failed");
                }
                return;
            }
            Ok(_) => break, // EOF in the middle of a frame.
            Err(error) => {
                session.diagnostic(&format!("读取协议输出失败：{error}"));
                break;
            }
        }
    }
    // A retired generation's end says nothing about the connection that
    // replaced it.
    if generation != session.generation.current() {
        return;
    }
    if *guard(&session.state) != "failed" {
        // The agent's own connection ended: nobody asked it to.
        session.exited(None, "exited");
    }
}

fn read_diagnostics(session: Arc<Session>, mut reader: Box<dyn Read + Send>) {
    let mut buffer: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 4 * 1024];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(read) => {
                buffer.extend_from_slice(&chunk[..read]);
                while let Some(position) = buffer.iter().position(|byte| *byte == b'\n') {
                    let line: Vec<u8> = buffer.drain(..=position).collect();
                    if let Ok(text) = std::str::from_utf8(&line[..line.len().saturating_sub(1)]) {
                        session.diagnostic(text);
                    }
                }
                if buffer.len() > MAX_FRAME_BYTES {
                    buffer.clear();
                }
            }
            Err(_) => break,
        }
    }
}

/// The environment a child agent receives: the adapter's removals and values,
/// the plan's, the selected account's and the stored connection key. The
/// caller's own environment is never copied wholesale, and a removed name is
/// never set again.
#[derive(Clone, Default)]
pub(crate) struct ChildEnvironment {
    pub set: Vec<(String, String)>,
    pub remove: Vec<String>,
}

pub(crate) fn child_environment(spec: &AcpStart) -> ChildEnvironment {
    // A session token belongs to the process that owns the broker session. The
    // child gets the token of its own session; whatever this process holds must
    // never be inherited, so the name is removed before that value is written.
    let mut forbidden = vec!["NO_COLOR".to_owned(), crate::secrets::session::ENV.to_owned()];
    forbidden.extend(spec.session_markers.iter().map(|name| (*name).to_owned()));
    forbidden.extend(spec.command.remove_environment.iter().cloned());
    // Clear inherited account values first. An explicit binding then supplies
    // its own directory and credential, exactly as the PTY launch does.
    let mut remove = forbidden.clone();
    for key in &spec.remove_environment {
        if !remove.contains(key) { remove.push(key.clone()); }
    }
    let mut set = std::collections::BTreeMap::new();
    for (name, value) in spec.command.environment.iter().chain(&spec.environment).chain(&spec.credential) {
        if !forbidden.contains(name) { set.insert(name.clone(), value.clone()); }
    }
    let set = set.into_iter().collect();
    ChildEnvironment { set, remove }
}

/// Spawn the agent and hand its pipes to the shared session. The environment is
/// the planned one: the adapter's removals, the selected account and the stored
/// connection key, never the caller's whole environment.
///
/// The child also receives the token of its own secret-broker session. The
/// guard is returned with the streams because dropping it revokes the session:
/// the conversation keeps it for as long as the agent runs, exactly like the
/// terminal launch, and a prompt body still only carries a reference.
/// One stdio connection attempt: the child process, its broker session and the
/// transport status the view reads. A local retry spawns a new child; nothing
/// of the previous one survives.
fn spawn_connected(spec: &AcpStart, generation: u64) -> Result<Connected, String> {
    let (io, secret_session) = spawn_io(spec)?;
    let remote = remote_project(spec.project_id.as_deref());
    Ok(Connected { io, secret_session, transport: SessionTransport::for_local(remote, generation) })
}

fn spawn_io(spec: &AcpStart) -> Result<(AcpIo, Option<crate::secrets::session::LocalSession>), String> {
    let program = &spec.command.program;
    let remote = remote_project(spec.project_id.as_deref());
    if !remote && !program.is_file() {
        return Err("ACP 入口程序不存在，请在工具页重新检测安装路径".into());
    }
    let cwd = crate::launch::terminal_path(&spec.directory)?;
    // A batch entry cannot be a process image; the command interpreter runs it
    // instead, and arguments stay literal through raw_arg. Terminal commands
    // share the same wrapping.
    let mut command = if remote {
        let mut ssh = crate::background_process::command(program);
        if let Some((key, attaching)) = spec.ssh_owner {
            let (line, options) = spec.command.args.split_last().ok_or("缺少 SSH ACP 入口")?;
            let key = key.to_string();
            let entry = if attaching {
                crate::remote::session_kernel::command("acp", "attach", &key, &["--takeover"])
            } else {
                crate::remote::session_kernel::create("acp", &key, &spec.tool_id, &spec.directory.to_string_lossy(), spec.mode, line)
            };
            #[cfg(all(test, unix))]
            let entry = if spec.remote_target.is_none() {
                entry.replace("\"$HOME/.cliora/agent/cliora-remote-agent\"", &crate::remote::shell_quote(&crate::remote::tests::real_agent_binary().to_string_lossy()))
            } else { entry };
            ssh.args(options).arg(entry);
        } else {
            ssh.args(&spec.command.args);
        }
        ssh
    } else {
        let mut agent = terminal::program_command(program, &spec.command.args);
        agent.current_dir(&cwd);
        agent
    };
    command
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    let environment = child_environment(spec);
    for name in &environment.remove {
        command.env_remove(name);
    }
    for (name, value) in &environment.set {
        command.env(name, value);
    }
    // An agent that starts children of its own must be killed as a tree, the
    // same way a workbench terminal is: give the child its own process group so
    // termination reaches its descendants too.
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    // The broker session outlives this call: the token goes to the child, the
    // guard travels with the session so the grant ends when the agent does.
    let secret_session = (!remote).then(crate::secrets::session::LocalSession::new);
    if let Some(session) = &secret_session {
        command.env(crate::secrets::session::ENV, session.token());
    }
    let context = if remote { crate::remote::operations::current() } else { None };
    let slot = context.as_ref().map(|ctx| crate::remote::operations::acquire_bound(ctx)).transpose().map_err(|e| e.to_string())?;
    if let Some(ctx) = &context { ctx.check().map_err(|e| e.to_string())?; }
    let mut child = command.spawn().map_err(|error| format!("无法启动 ACP 入口：{error}"))?;
    if let Some(ctx) = &context { ctx.dispatched(); }
    drop(slot);
    #[cfg(target_os = "macos")]
    if let Some(session) = &secret_session { session.bind_root(child.id()); }
    // A pipe that cannot be taken would leave a running agent with no host, so
    // the child is terminated before the error travels up.
    let Some(stdin) = child.stdin.take() else {
        crate::background_process::terminate(&mut child);
        return Err("无法连接 ACP 进程的标准输入".into());
    };
    let Some(stdout) = child.stdout.take() else {
        crate::background_process::terminate(&mut child);
        return Err("无法连接 ACP 进程的标准输出".into());
    };
    let stderr = child.stderr.take();
    let shell = Arc::new(Mutex::new(child));
    let killer = Arc::clone(&shell);
    Ok((
        AcpIo {
            reader: Box::new(stdout),
            writer: Box::new(stdin),
            diagnostics: stderr.map(|stderr| Box::new(stderr) as Box<dyn Read + Send>),
            shutdown: Some(Box::new(move || {
                if let Ok(mut child) = killer.lock() {
                    crate::background_process::terminate(&mut child);
                }
            })),
        },
        secret_session,
    ))
}

#[cfg(windows)]
fn interpreter_program() -> PathBuf {
    std::env::var_os("COMSPEC")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("C:\\Windows\\System32\\cmd.exe"))
}

#[cfg(not(windows))]
fn interpreter_program() -> PathBuf {
    PathBuf::from("/bin/sh")
}

/// Wait until the session has no active turn and has settled its state after
/// the last one. Tests use it so an assertion never reads a half-finished
/// turn: the turn is cleared before its end is recorded and the state settles.
#[cfg(test)]
pub(crate) fn wait_until_idle(id: &str, timeout: Duration) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    loop {
        let session = lookup(id)?;
        let settled = !matches!(*guard(&session.state), "running" | "stopping");
        if guard(&session.turn).is_none() && settled {
            return Ok(());
        }
        if Instant::now() > deadline {
            return Err("等待轮次结束超时".into());
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Test-only pauses at fixed points of a turn, set per thread so concurrent
/// tests are untouched. They make a race window deterministic instead of
/// depending on the scheduler of a loaded machine.
#[cfg(test)]
pub(crate) mod test_hooks {
    use std::cell::Cell;
    use std::time::Duration;

    thread_local! {
        static AFTER_PROMPT_WRITE: Cell<Option<Duration>> = const { Cell::new(None) };
    }

    /// Hold the prompting thread after the prompt is written and before the
    /// turn is marked sent, for every prompt on this thread until cleared.
    pub(crate) fn set_pause_after_prompt_write(pause: Option<Duration>) {
        AFTER_PROMPT_WRITE.with(|cell| cell.set(pause));
    }

    pub(super) fn pause_after_prompt_write() {
        if let Some(pause) = AFTER_PROMPT_WRITE.with(Cell::get) {
            std::thread::sleep(pause);
        }
    }
}

#[cfg(test)]
#[path = "../../../tests/launch/acp.rs"]
mod tests;

#[cfg(test)]
#[path = "../../../tests/launch/acp_timeline.rs"]
mod timeline_tests;

#[cfg(test)]
#[path = "../../../tests/launch/acp_client.rs"]
mod client_tests;

#[cfg(test)]
#[path = "../../../tests/launch/acp_session_ops.rs"]
mod session_ops_tests;

#[cfg(test)]
#[path = "../../../tests/launch/acp_protocol.rs"]
mod protocol_tests;

#[cfg(test)]
#[path = "../../../tests/launch/acp_v2_events.rs"]
mod v2_event_tests;

#[cfg(test)]
#[path = "../../../tests/launch/acp_interaction.rs"]
mod interaction_tests;

#[cfg(test)]
#[path = "../../../tests/launch/acp_transport.rs"]
mod transport_tests;

#[cfg(test)]
#[path = "../../../tests/launch/acp_services.rs"]
mod services_tests;

#[cfg(test)]
#[path = "../../../tests/launch/acp_live.rs"]
mod live_tests;

#[cfg(test)]
#[path = "../../../tests/launch/acp_responsiveness.rs"]
mod responsiveness_tests;

#[cfg(test)]
mod refinement_tests {
    use super::tests::{events_of, messages, pair, snapshot_of, spec, temp_dir, tools, wait_for, Agent};
    use super::*;
    use std::path::Path;
    use std::time::Duration;

    fn reply(agent: &Agent, frame: &Value, result: Value) {
        agent.send(json!({ "jsonrpc": "2.0", "id": frame["id"], "result": result }));
    }

    fn update(agent: &Agent, session: &str, update: Value) {
        agent.send(json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": { "sessionId": session, "update": update },
        }));
    }

    fn v2_spec(directory: &Path) -> AcpStart {
        let mut start = spec(directory);
        start.protocol = ProtocolPreference::Auto;
        start
    }

    fn v2_open(agent: &mut Agent, native: &str) {
        let initialize = agent.next_line();
        assert_eq!(initialize["method"], "initialize");
        reply(
            agent,
            &initialize,
            json!({
                "protocolVersion": 2,
                "info": { "name": "fixture-v2", "title": "Fixture v2", "version": "2.0.0" },
                "capabilities": {
                    "session": {
                        "prompt": { "image": {}, "audio": {} },
                    },
                },
            }),
        );
        let created = agent.next_line();
        assert_eq!(created["method"], "session/new");
        reply(agent, &created, json!({ "sessionId": native }));
    }

    #[test]
    fn reconnect_keeps_the_original_session_after_failure_and_login_until_an_explicit_retry() {
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            let initialize = agent.next_line();
            reply(&agent, &initialize, json!({
                "protocolVersion": 1,
                "agentCapabilities": { "loadSession": true },
                "authMethods": [{ "id": "login", "name": "Login" }]
            }));
            let created = agent.next_line();
            assert_eq!(created["method"], "session/new");
            reply(&agent, &created, json!({ "sessionId": "original" }));
            for code in [-32603, AUTH_REQUIRED_CODE] {
                let load = agent.next_line();
                assert_eq!(load["method"], "session/load");
                assert_eq!(load["params"]["sessionId"], "original");
                agent.send(json!({
                    "jsonrpc": "2.0", "id": load["id"], "error": { "code": code, "message": "retry" }
                }));
            }
            let login = agent.next_line();
            assert_eq!(login["method"], "authenticate");
            reply(&agent, &login, json!({}));
            let retry = agent.next_line();
            assert_eq!(retry["method"], "session/load");
            assert_eq!(retry["params"]["sessionId"], "original");
            reply(&agent, &retry, json!({}));
            agent.stay_connected();
        });
        let id = open(spec(directory.path()), io).unwrap().id;
        let session = lookup(&id).unwrap();
        let resume = || session.establish_with(snapshot_of(&id).native_session_id);
        assert!(matches!(resume(), Err(SetupError::Failed(_))));
        assert_eq!(snapshot_of(&id).native_session_id.as_deref(), Some("original"));
        match resume() {
            Err(SetupError::AuthRequired(reason)) => session.require_auth(reason),
            _ => panic!("expected a login challenge"),
        }
        assert_eq!(snapshot_of(&id).native_session_id.as_deref(), Some("original"));
        authenticate(&id, "login").unwrap();
        assert!(matches!(resume(), Ok(true)));
        close(&id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn checked_guidance_uses_native_or_one_confirmed_interrupt_for_the_bound_turn() {
        for native in [false, true] {
            let directory = temp_dir();
            let (io, mut agent) = pair();
            let worker = std::thread::spawn(move || {
                let initialize = agent.next_line();
                let caps = if native { json!({"steer": {}}) } else { json!({}) };
                reply(&agent, &initialize, json!({
                    "protocolVersion": 2,
                    "info": {"name":"fixture-v2","version":"2.0.0"},
                    "capabilities": {"session": caps}
                }));
                let created = agent.next_line();
                reply(&agent, &created, json!({"sessionId":"guided"}));
                let first = agent.next_line();
                assert_eq!(first["method"], "session/prompt");
                reply(&agent, &first, json!({"messageId":"u-1"}));
                let action = agent.next_line();
                if native {
                    assert_eq!(action["method"], "session/steer");
                    reply(&agent, &action, json!({}));
                } else {
                    assert_eq!(action["method"], "session/cancel");
                    update(&agent, "guided", json!({"sessionUpdate":"state_update","state":"idle","stopReason":"cancelled"}));
                    let next = agent.next_line();
                    assert_eq!(next["method"], "session/prompt");
                    assert_eq!(next["params"]["prompt"][0]["text"], "follow up");
                    reply(&agent, &next, json!({"messageId":"u-2"}));
                }
                update(&agent, "guided", json!({"sessionUpdate":"state_update","state":"idle","stopReason":"end_turn"}));
                agent.stay_connected();
            });
            let id = open(v2_spec(directory.path()), io).unwrap().id;
            prompt(&id, "start").unwrap();
            let target = snapshot_of(&id).foreground.action_turn_id.unwrap();
            let guide = |turn_id: String, interrupt| queue(&id, queue::QueueOp::Guide {
                turn_id,
                interrupt,
                prompt: queue::GuidePrompt::Draft {
                    text: "follow up".into(),
                    attachments: vec![],
                    labels: vec![],
                },
            });
            assert!(queue(&id, queue::QueueOp::Guide {
                turn_id: target.clone(), interrupt: !native,
                prompt: queue::GuidePrompt::Draft {
                    text: "长".repeat(200_001), attachments: vec![], labels: vec![],
                },
            }).is_err());
            let image = queue(&id, queue::QueueOp::Add {
                text: "image".into(), attachments: vec![png_attachment().1],
                labels: vec![], immediate: false,
            }).unwrap().queue.items[0].id.clone();
            assert!(queue(&id, queue::QueueOp::Guide {
                turn_id: target.clone(), interrupt: !native,
                prompt: queue::GuidePrompt::Queued { id: image.clone() },
            }).is_err());
            queue(&id, queue::QueueOp::Remove { id: image }).unwrap();

            // Access registration can run before the ordered publication of a
            // pending card. A competing action must observe the registration.
            let session = lookup(&id).unwrap();
            let turn = guard(&session.turn);
            let barrier = Arc::new(std::sync::Barrier::new(2));
            let started = barrier.clone();
            let (other, bound) = (id.clone(), target.clone());
            let contender = std::thread::spawn(move || {
                started.wait();
                queue(&other, queue::QueueOp::Guide {
                    turn_id: bound, interrupt: !native,
                    prompt: queue::GuidePrompt::Draft {
                        text: "while pending".into(), attachments: vec![], labels: vec![],
                    },
                }).is_err()
            });
            barrier.wait();
            let (sender, _rx) = std::sync::mpsc::channel();
            guard(&session.accesses).push(access::PendingAccess {
                request_id: "guard".into(), item_id: "access".into(), turn_id: target.clone(),
                subagent: None, kind: access::AccessKind::Read, by_user: false, rpc_id: None, sender,
            });
            drop(turn);
            assert!(contender.join().unwrap());
            guard(&session.accesses).clear();
            assert!(guide("previous".into(), !native).is_err());
            assert!(guide(target.clone(), native).is_err());
            assert!(snapshot_of(&id).queue.items.is_empty());
            guide(target, !native).unwrap();
            wait_for(|| {
                let s = snapshot_of(&id);
                (s.state == "ready" && s.queue.items.is_empty() && s.foreground.action_turn_id.is_none()
                    && s.timeline.iter().any(|item| matches!(item, AcpTimelineItem::Message(m) if m.text == "follow up")))
                    .then_some(())
            }, "补充要求仅提交给选中的轮次");
            close(&id).unwrap();
            worker.join().unwrap();
        }
    }

    #[test]
    fn checked_guidance_rejects_stale_files_without_cancelling_the_active_turn() {
        let directory = temp_dir();
        let path = directory.path().join("note.md");
        std::fs::write(&path, "test").unwrap();
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            v2_open(&mut agent, "files");
            let first = agent.next_line();
            assert_eq!(first["method"], "session/prompt");
            reply(&agent, &first, json!({"messageId":"u-1"}));
            agent
        });
        let id = open(v2_spec(directory.path()), io).unwrap().id;
        prompt(&id, "start").unwrap();
        let mut agent = worker.join().unwrap();
        let target = snapshot_of(&id).foreground.action_turn_id.unwrap();
        let guide = |prompt| queue(&id, queue::QueueOp::Guide {
            turn_id: target.clone(), interrupt: true, prompt,
        });
        let attachments = vec![AcpAttachment::File { path: "note.md".into() }];
        let draft = queue::GuidePrompt::Draft {
            text: "draft".into(), attachments: attachments.clone(), labels: vec![],
        };
        let queued = queue(&id, queue::QueueOp::Add {
            text: "queued".into(), attachments, labels: vec![], immediate: false,
        }).unwrap().queue;
        let promote = queue::GuidePrompt::Queued { id: queued.items[0].id.clone() };
        let assert_rejected = |reason: &str| {
            for prompt in [draft.clone(), promote.clone()] {
                let result = guide(prompt);
                // guide writes session/cancel synchronously before returning.
                assert!(agent.buffer.is_empty());
                assert_eq!(agent.inbox.try_recv(), Err(std::sync::mpsc::TryRecvError::Empty), "unexpected cancel");
                assert!(result.unwrap_err().contains(reason));
                let snapshot = snapshot_of(&id);
                assert_eq!(snapshot.state, "running");
                assert_eq!(snapshot.foreground.action_turn_id.as_ref(), Some(&target));
                assert_eq!(snapshot.queue, queued);
            }
        };
        std::fs::remove_file(&path).unwrap();
        assert_rejected("文件不存在");
        std::fs::create_dir(&path).unwrap();
        assert_rejected("目标不是普通文件");
        std::fs::remove_dir(&path).unwrap();
        std::fs::write(&path, "restored").unwrap();
        guide(promote).unwrap();
        assert_eq!(agent.next_line()["method"], "session/cancel");
        update(&agent, "files", json!({"sessionUpdate":"state_update","state":"idle","stopReason":"cancelled"}));
        let next = agent.next_line();
        assert_eq!(next["method"], "session/prompt");
        assert_eq!(next["params"]["prompt"][0]["text"], "queued");
        assert_eq!(next["params"]["prompt"][1]["type"], "resource_link");
        reply(&agent, &next, json!({"messageId":"u-2"}));
        update(&agent, "files", json!({"sessionUpdate":"state_update","state":"idle","stopReason":"end_turn"}));
        wait_for(|| (snapshot_of(&id).state == "ready").then_some(()), "附件恢复后可提前发送");
        close(&id).unwrap();
    }

    fn png_attachment() -> (Vec<u8>, AcpAttachment) {
        let png = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4];
        let encoded = base64::engine::general_purpose::STANDARD.encode(&png);
        (png, AcpAttachment::Image { mime_type: "image/png".into(), data_base64: encoded })
    }

    #[test]
    fn running_compaction_auto_settles_on_turn_end_agent_chunk_usage_drop_and_exit() {
        // 1) Turn end (end_turn -> completed; cancelled -> cancelled).
        {
            let directory = temp_dir();
            let (io, mut agent) = pair();
            let worker = std::thread::spawn(move || {
                v2_open(&mut agent, "v2-compact-turn");
                let prompt1 = agent.next_line();
                update(
                    &agent,
                    "v2-compact-turn",
                    json!({ "sessionUpdate": "compaction_update", "compactionId": "c-end", "status": "running", "progress": 800 }),
                );
                update(&agent, "v2-compact-turn", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
                reply(&agent, &prompt1, json!({ "messageId": "u-1" }));

                let prompt2 = agent.next_line();
                update(
                    &agent,
                    "v2-compact-turn",
                    json!({ "sessionUpdate": "compaction_update", "compactionId": "c-cancel", "status": "running" }),
                );
                update(&agent, "v2-compact-turn", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "cancelled" }));
                reply(&agent, &prompt2, json!({ "messageId": "u-2" }));
                agent.stay_connected();
            });
            let snap = open(v2_spec(directory.path()), io).unwrap();
            prompt_with(&snap.id, "第一轮", &[], None).unwrap();
            wait_until_idle(&snap.id, Duration::from_secs(8)).unwrap();
            let current = snapshot_of(&snap.id);
            let c_end = current
                .timeline
                .iter()
                .find_map(|item| match item {
                    AcpTimelineItem::Compaction(c) if c.compaction_id == "c-end" => Some(c),
                    _ => None,
                })
                .expect("c-end 存在");
            assert_eq!(c_end.status, "completed");

            prompt_with(&snap.id, "第二轮", &[], None).unwrap();
            wait_until_idle(&snap.id, Duration::from_secs(8)).unwrap();
            let current = snapshot_of(&snap.id);
            let c_cancel = current
                .timeline
                .iter()
                .find_map(|item| match item {
                    AcpTimelineItem::Compaction(c) if c.compaction_id == "c-cancel" => Some(c),
                    _ => None,
                })
                .expect("c-cancel 存在");
            assert_eq!(c_cancel.status, "cancelled");
            close(&snap.id).unwrap();
            worker.join().unwrap();
        }

        // 2) Subsequent agent_message_chunk settles running compaction immediately (before turn end).
        {
            let directory = temp_dir();
            let (io, mut agent) = pair();
            let worker = std::thread::spawn(move || {
                v2_open(&mut agent, "v2-compact-chunk");
                let prompt = agent.next_line();
                reply(&agent, &prompt, json!({ "messageId": "u-1" }));
                update(
                    &agent,
                    "v2-compact-chunk",
                    json!({ "sessionUpdate": "compaction_update", "compactionId": "c-chunk", "status": "running", "progress": 600 }),
                );
                update(
                    &agent,
                    "v2-compact-chunk",
                    json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "继续回复正文" } }),
                );
                agent.stay_connected();
            });
            let snap = open(v2_spec(directory.path()), io).unwrap();
            prompt_with(&snap.id, "压缩后继续答", &[], None).unwrap();
            wait_for(
                || {
                    let current = snapshot_of(&snap.id);
                    current.timeline.iter().find_map(|item| match item {
                        AcpTimelineItem::Compaction(c) if c.compaction_id == "c-chunk" && c.status == "completed" => Some(()),
                        _ => None,
                    })
                },
                "后续 agent_message_chunk 自动收口 running 压缩项",
            );
            close(&snap.id).unwrap();
            worker.join().unwrap();
        }

        // 3) Context usage_update drop >= 20% settles running compaction; minor drop keeps it running.
        {
            let directory = temp_dir();
            let (io, mut agent) = pair();
            let worker = std::thread::spawn(move || {
                v2_open(&mut agent, "v2-compact-usage");
                update(&agent, "v2-compact-usage", json!({ "sessionUpdate": "usage_update", "used": 100000, "size": 200000 }));
                let prompt = agent.next_line();
                reply(&agent, &prompt, json!({ "messageId": "u-1" }));
                update(
                    &agent,
                    "v2-compact-usage",
                    json!({ "sessionUpdate": "compaction_update", "compactionId": "c-usage", "status": "running" }),
                );
                // 10% drop should NOT settle yet.
                update(&agent, "v2-compact-usage", json!({ "sessionUpdate": "usage_update", "used": 90000, "size": 200000 }));
                std::thread::sleep(Duration::from_millis(60));
                // 35% drop from 100k baseline MUST settle.
                update(&agent, "v2-compact-usage", json!({ "sessionUpdate": "usage_update", "used": 65000, "size": 200000 }));
                agent.stay_connected();
            });
            let snap = open(v2_spec(directory.path()), io).unwrap();
            wait_for(
                || snapshot_of(&snap.id).info.usage.as_ref().filter(|u| u.used == 100_000).map(|_| ()),
                "初始用量到达",
            );
            prompt_with(&snap.id, "观察用量回落", &[], None).unwrap();
            wait_for(
                || {
                    let current = snapshot_of(&snap.id);
                    current.timeline.iter().find_map(|item| match item {
                        AcpTimelineItem::Compaction(c) if c.compaction_id == "c-usage" && c.status == "completed" => Some(()),
                        _ => None,
                    })
                },
                "用量显著回落后自动收口 running 压缩项",
            );
            close(&snap.id).unwrap();
            worker.join().unwrap();
        }

        // 4) Session exit while compaction is still running settles it cleanly.
        {
            let directory = temp_dir();
            let (io, mut agent) = pair();
            let worker = std::thread::spawn(move || {
                v2_open(&mut agent, "v2-compact-exit");
                let prompt = agent.next_line();
                reply(&agent, &prompt, json!({ "messageId": "u-1" }));
                update(
                    &agent,
                    "v2-compact-exit",
                    json!({ "sessionUpdate": "compaction_update", "compactionId": "c-exit", "status": "running" }),
                );
                // Drop agent stream immediately to simulate abrupt process exit.
                std::thread::sleep(Duration::from_millis(40));
            });
            let snap = open(v2_spec(directory.path()), io).unwrap();
            prompt_with(&snap.id, "中途退出", &[], None).unwrap();
            wait_for(
                || {
                    let current = snapshot_of(&snap.id);
                    (current.state == "closed").then_some(())
                },
                "会话退出",
            );
            let current = snapshot_of(&snap.id);
            let c_exit = current
                .timeline
                .iter()
                .find_map(|item| match item {
                    AcpTimelineItem::Compaction(c) if c.compaction_id == "c-exit" => Some(c),
                    _ => None,
                })
                .expect("c-exit 存在");
            assert_eq!(c_exit.status, "cancelled");
            worker.join().unwrap();
        }
    }

    #[test]
    fn running_compaction_auto_settles_on_idle_state_replay_and_tool_or_thought() {
        // 1) Terminal state_update with NO open turn (idle background compaction on root & failed on child).
        {
            let directory = temp_dir();
            let (io, mut agent) = pair();
            let worker = std::thread::spawn(move || {
                v2_open(&mut agent, "v2-compact-idle");
                // No prompt sent -> open turn is None.
                update(
                    &agent,
                    "v2-compact-idle",
                    json!({ "sessionUpdate": "compaction_update", "compactionId": "c-idle-root", "status": "running", "progress": 500 }),
                );
                update(
                    &agent,
                    "v2-compact-idle",
                    json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }),
                );
                // Register a child subagent, start a child compaction, then settle child via terminal state_update.
                update(
                    &agent,
                    "v2-compact-idle",
                    json!({ "sessionUpdate": "subagent_update", "sessionId": "child-compact-1", "title": "子任务", "state": "running" }),
                );
                update(
                    &agent,
                    "child-compact-1",
                    json!({ "sessionUpdate": "compaction_update", "compactionId": "c-idle-child", "status": "running" }),
                );
                update(
                    &agent,
                    "child-compact-1",
                    json!({ "sessionUpdate": "state_update", "state": "failed" }),
                );
                agent.stay_connected();
            });
            let snap = open(v2_spec(directory.path()), io).unwrap();
            wait_for(
                || {
                    let current = snapshot_of(&snap.id);
                    let root_done = current.timeline.iter().any(|item| matches!(
                        item,
                        AcpTimelineItem::Compaction(c) if c.compaction_id == "c-idle-root" && c.status == "completed"
                    ));
                    let child_done = current.timeline.iter().any(|item| matches!(
                        item,
                        AcpTimelineItem::Compaction(c) if c.compaction_id == "c-idle-child" && c.status == "failed"
                    ));
                    (root_done && child_done).then_some(())
                },
                "无 open turn 的终态 state_update 应自动收口主/子作用域 running 压缩项",
            );
            close(&snap.id).unwrap();
            worker.join().unwrap();
        }

        // 2) v2 replay_complete settles any unclosed running compaction from history replay.
        {
            let directory = temp_dir();
            let (io, mut agent) = pair();
            let worker = std::thread::spawn(move || {
                let initialize = agent.next_line();
                reply(
                    &agent,
                    &initialize,
                    json!({
                        "protocolVersion": 2,
                        "info": { "name": "fixture-v2", "title": "Fixture v2", "version": "2.0.0" },
                        "capabilities": { "session": { "resume": {} } },
                    }),
                );
                let resumed = agent.next_line();
                assert_eq!(resumed["method"], "session/resume");
                reply(&agent, &resumed, json!({ "sessionId": "v2-replay-1" }));
                update(
                    &agent,
                    "v2-replay-1",
                    json!({ "sessionUpdate": "compaction_update", "compactionId": "c-v2-replay", "status": "running" }),
                );
                update(&agent, "v2-replay-1", json!({ "sessionUpdate": "replay_complete" }));
                agent.stay_connected();
            });
            let mut start = v2_spec(directory.path());
            start.resume_native_id = Some("v2-replay-1".into());
            let snap = open(start, io).unwrap();
            wait_for(
                || {
                    snapshot_of(&snap.id).timeline.iter().find_map(|item| match item {
                        AcpTimelineItem::Compaction(c) if c.compaction_id == "c-v2-replay" && c.status == "completed" => Some(()),
                        _ => None,
                    })
                },
                "v2 replay_complete 自动收口回放遗留的 running 压缩项",
            );
            close(&snap.id).unwrap();
            worker.join().unwrap();
        }

        // 3) v1 session/load completion settles any unclosed running compaction from history load.
        {
            let directory = temp_dir();
            let (io, mut agent) = pair();
            let worker = std::thread::spawn(move || {
                let initialize = agent.next_line();
                reply(
                    &agent,
                    &initialize,
                    json!({
                        "protocolVersion": 1,
                        "agentCapabilities": { "loadSession": true },
                    }),
                );
                let load = agent.next_line();
                assert_eq!(load["method"], "session/load");
                update(
                    &agent,
                    "v1-load-1",
                    json!({ "sessionUpdate": "compaction_update", "compactionId": "c-v1-load", "status": "running" }),
                );
                reply(&agent, &load, json!({ "sessionId": "v1-load-1" }));
                agent.stay_connected();
            });
            let mut start = spec(directory.path());
            start.resume_native_id = Some("v1-load-1".into());
            let snap = open(start, io).unwrap();
            let c_load = snapshot_of(&snap.id)
                .timeline
                .into_iter()
                .find_map(|item| match item {
                    AcpTimelineItem::Compaction(c) if c.compaction_id == "c-v1-load" => Some(c),
                    _ => None,
                })
                .expect("v1 session/load 压缩项存在");
            assert_eq!(c_load.status, "completed");
            close(&snap.id).unwrap();
            worker.join().unwrap();
        }

        // 4) Non-replay tool_call (upsert_tool) and agent_thought_chunk settle running compaction immediately.
        {
            let directory = temp_dir();
            let (io, mut agent) = pair();
            let worker = std::thread::spawn(move || {
                v2_open(&mut agent, "v2-compact-progress");
                let prompt = agent.next_line();
                reply(&agent, &prompt, json!({ "messageId": "u-1" }));
                update(
                    &agent,
                    "v2-compact-progress",
                    json!({ "sessionUpdate": "compaction_update", "compactionId": "c-before-tool", "status": "running" }),
                );
                update(
                    &agent,
                    "v2-compact-progress",
                    json!({ "sessionUpdate": "tool_call", "toolCallId": "call-after-c1", "title": "读取文件", "kind": "read", "status": "in_progress" }),
                );
                update(
                    &agent,
                    "v2-compact-progress",
                    json!({ "sessionUpdate": "compaction_update", "compactionId": "c-before-thought", "status": "running" }),
                );
                update(
                    &agent,
                    "v2-compact-progress",
                    json!({ "sessionUpdate": "agent_thought_chunk", "content": { "type": "text", "text": "继续思考下一步" } }),
                );
                agent.stay_connected();
            });
            let snap = open(v2_spec(directory.path()), io).unwrap();
            prompt_with(&snap.id, "压缩后调用工具与思考", &[], None).unwrap();
            wait_for(
                || {
                    let current = snapshot_of(&snap.id);
                    let settled_tool = current.timeline.iter().any(|item| matches!(
                        item,
                        AcpTimelineItem::Compaction(c) if c.compaction_id == "c-before-tool" && c.status == "completed"
                    ));
                    let settled_thought = current.timeline.iter().any(|item| matches!(
                        item,
                        AcpTimelineItem::Compaction(c) if c.compaction_id == "c-before-thought" && c.status == "completed"
                    ));
                    (settled_tool && settled_thought).then_some(())
                },
                "tool_call 与 agent_thought_chunk 推进时应自动收口 running 压缩项",
            );
            close(&snap.id).unwrap();
            worker.join().unwrap();
        }
    }

    #[test]
    fn claude_ask_user_question_waits_for_user_in_yolo_while_regular_tool_auto_approves() {
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            agent.handshake(false);
            let prompt = agent.next_line();
            // 1. Regular Bash tool must still auto-approve in YOLO mode.
            agent.send(json!({
                "jsonrpc": "2.0", "id": 101, "method": "session/request_permission",
                "params": {
                    "sessionId": "session-1",
                    "toolCall": {
                        "toolCallId": "toolu_bash",
                        "kind": "execute",
                        "title": "Bash: cargo test",
                        "_meta": { "claudeCode": { "toolName": "Bash" } },
                        "rawInput": { "command": "cargo test" },
                    },
                    "options": [
                        { "optionId": "allow-once", "kind": "allow_once", "name": "允许一次" },
                        { "optionId": "reject-once", "kind": "reject_once", "name": "拒绝" },
                    ],
                },
            }));
            let bash_reply = agent.next_line();
            assert_eq!(bash_reply["id"], 101);
            assert_eq!(bash_reply["result"]["outcome"], json!({ "outcome": "selected", "optionId": "allow-once" }));

            // 2. AskUserQuestion (metadata + questions shape) must NOT auto-approve in YOLO mode.
            agent.send(json!({
                "jsonrpc": "2.0", "id": 102, "method": "session/request_permission",
                "params": {
                    "sessionId": "session-1",
                    "toolCall": {
                        "toolCallId": "toolu_ask_1",
                        "kind": "other",
                        "title": "选择部署方式",
                        "_meta": { "claudeCode": { "toolName": "AskUserQuestion" } },
                        "rawInput": {
                            "questions": [{ "question": "选择部署方式", "options": [{ "label": "灰度" }, { "label": "全量" }] }],
                        },
                    },
                    "options": [
                        { "optionId": "opt-canary", "kind": "allow_once", "name": "灰度" },
                        { "optionId": "opt-full", "kind": "allow_once", "name": "全量" },
                    ],
                },
            }));
            let ask_reply = agent.next_line();
            assert_eq!(ask_reply["id"], 102);
            assert_eq!(ask_reply["result"]["outcome"], json!({ "outcome": "selected", "optionId": "opt-full" }));
            reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
            agent.stay_connected();
        });

        let mut start = spec(directory.path());
        start.tool_id = "claude_code".into();
        start.mode = LaunchMode::Yolo;
        let session = open(start, io).unwrap();
        prompt(&session.id, "开始部署").unwrap();

        let asked = wait_for(
            || {
                let s = snapshot_of(&session.id);
                (s.pending.iter().any(|p| p == "102")
                    && tools(&s).iter().any(|c| c.call_id == "toolu_ask_1" && c.permission.as_ref().is_some_and(|p| p.user_question)))
                .then_some(s)
            },
            "等待 Claude AskUserQuestion",
        );
        assert_eq!(asked.state, "waiting_permission");
        assert!(asked.timeline.iter().any(|item| matches!(item, AcpTimelineItem::Notice(n) if n.code == "yolo_allowed")));
        let ask_call = tools(&asked).into_iter().find(|c| c.call_id == "toolu_ask_1").unwrap();
        assert!(ask_call.raw_input.is_none(), "user_question 移除原始 rawInput");

        respond_permission(&session.id, "102", Some("opt-full")).unwrap();
        wait_until_idle(&session.id, Duration::from_secs(8)).unwrap();
        let done = snapshot_of(&session.id);
        let settled_ask = tools(&done).into_iter().find(|c| c.call_id == "toolu_ask_1").unwrap();
        assert_eq!(settled_ask.status, "completed");
        assert!(matches!(&settled_ask.content[0], AcpToolContent::Text { text, .. } if text == "全量"));
        close(&session.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn subagent_live_chunks_tools_and_v2_plans_refresh_subagent_item_in_real_time() {
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let (step1_tx, step1_rx) = std::sync::mpsc::channel::<()>();
        let (step2_tx, step2_rx) = std::sync::mpsc::channel::<()>();
        let (step3_tx, step3_rx) = std::sync::mpsc::channel::<()>();
        let worker = std::thread::spawn(move || {
            v2_open(&mut agent, "v2-1");
            let prompt = agent.next_line();
            reply(&agent, &prompt, json!({ "messageId": "u-1" }));
            update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "running" }));
            update(&agent, "v2-1", json!({
                "sessionUpdate": "subagent_update",
                "sessionId": "child-1",
                "title": "子代理排查",
                "state": "running",
            }));
            // Step 1: child tool call updates live summary.
            update(&agent, "child-1", json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "c1",
                "title": "扫描测试日志",
                "kind": "search",
                "status": "in_progress",
            }));
            let _ = step1_rx.recv_timeout(Duration::from_secs(10));
            // Step 2: tool completes and child streams agent_message_chunk + v2 plan_update.
            update(&agent, "child-1", json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "c1",
                "status": "completed",
            }));
            update(&agent, "child-1", json!({
                "sessionUpdate": "agent_message_chunk",
                "messageId": "cm1",
                "content": { "type": "text", "text": "已定位失败原因" },
            }));
            update(&agent, "child-1", json!({
                "sessionUpdate": "plan_update",
                "planId": "cp1",
                "entries": [{ "content": "修复子测试", "priority": "high", "status": "in_progress" }],
            }));
            let _ = step2_rx.recv_timeout(Duration::from_secs(10));
            // Step 3: child removes v2 plan.
            update(&agent, "child-1", json!({
                "sessionUpdate": "plan_removed",
                "planId": "cp1",
            }));
            let _ = step3_rx.recv_timeout(Duration::from_secs(10));
            update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
            agent.stay_connected();
        });

        let snapshot = open(v2_spec(directory.path()), io).unwrap();
        prompt_with(&snapshot.id, "并行排查", &[], None).unwrap();

        let subagent_of = |snap: &AcpSessionSnapshot| {
            snap.timeline.iter().find_map(|item| match item {
                AcpTimelineItem::Subagent(child) if child.session_id == "child-1" => Some(child.clone()),
                _ => None,
            })
        };

        let s1 = wait_for(
            || subagent_of(&snapshot_of(&snapshot.id)).filter(|c| c.summary == "扫描测试日志"),
            "子工具刷新实时摘要",
        );
        assert_eq!(s1.summary, "扫描测试日志");
        let _ = step1_tx.send(());

        let s2 = wait_for(
            || subagent_of(&snapshot_of(&snapshot.id)).filter(|c| c.summary == "已定位失败原因" && c.plan.len() == 1),
            "子回复与 v2 子计划刷新",
        );
        assert_eq!(s2.plan[0].content, "修复子测试");
        let _ = step2_tx.send(());

        let s3 = wait_for(
            || subagent_of(&snapshot_of(&snapshot.id)).filter(|c| c.plan.is_empty()),
            "v2 子计划移除同步",
        );
        assert!(s3.plan.is_empty());
        let _ = step3_tx.send(());

        wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
        let subagent_updates: Vec<String> = events_of(&snapshot.id)
            .into_iter()
            .filter_map(|event| match event.update {
                AcpUpdate::Item { item: AcpTimelineItem::Subagent(child) } if child.session_id == "child-1" => {
                    Some(child.summary)
                }
                _ => None,
            })
            .collect();
        assert!(subagent_updates.contains(&"扫描测试日志".to_owned()), "增量推送子工具摘要：{subagent_updates:?}");
        assert!(subagent_updates.contains(&"已定位失败原因".to_owned()), "增量推送子回复摘要：{subagent_updates:?}");
        close(&snapshot.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn whole_agent_message_and_thought_replace_instead_of_reporting_unhandled() {
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            v2_open(&mut agent, "v2-1");
            let prompt = agent.next_line();
            reply(&agent, &prompt, json!({ "messageId": "u-1" }));
            update(&agent, "v2-1", json!({
                "sessionUpdate": "agent_thought",
                "messageId": "th-1",
                "content": [{ "type": "text", "text": "先想想" }],
            }));
            for text in ["半句", "完整回答"] {
                update(&agent, "v2-1", json!({
                    "sessionUpdate": "agent_message",
                    "messageId": "am-1",
                    "content": [{ "type": "text", "text": text }],
                }));
            }
            update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
            agent.stay_connected();
        });

        let snapshot = open(v2_spec(directory.path()), io).unwrap();
        prompt_with(&snapshot.id, "开始", &[], None).unwrap();
        wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
        let current = snapshot_of(&snapshot.id);
        let all = messages(&current);
        let thought = all.iter().find(|m| m.id == "th-1").unwrap();
        assert_eq!(thought.role, "thought");
        assert_eq!(thought.text, "先想想");
        let answer = all.iter().find(|m| m.id == "am-1").unwrap();
        assert_eq!(answer.role, "agent");
        assert_eq!(answer.text, "完整回答");
        assert!(!current.diagnostics.iter().any(|line| line.contains("未处理的会话更新")));
        close(&snapshot.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn session_message_retains_sender_or_recipient_independently() {
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            v2_open(&mut agent, "v2-1");
            let prompt = agent.next_line();
            reply(&agent, &prompt, json!({ "messageId": "u-1" }));
            update(&agent, "v2-1", json!({
                "sessionUpdate": "session_message",
                "messageId": "sm-sender-only",
                "senderSessionId": "child-a",
                "content": [{ "type": "text", "text": "仅带发送方" }],
            }));
            update(&agent, "v2-1", json!({
                "sessionUpdate": "session_message",
                "messageId": "sm-recipient-only",
                "recipientSessionId": "child-b",
                "content": [{ "type": "text", "text": "仅带接收方" }],
            }));
            update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
            agent.stay_connected();
        });

        let snapshot = open(v2_spec(directory.path()), io).unwrap();
        prompt_with(&snapshot.id, "派发", &[], None).unwrap();
        wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
        let current = snapshot_of(&snapshot.id);
        let session_msgs: Vec<AcpMessage> = messages(&current).into_iter().filter(|m| m.role == "session").collect();
        let sender_only = session_msgs.iter().find(|m| m.id == "sm-sender-only").unwrap();
        assert_eq!(sender_only.sender.as_deref(), Some("child-a"));
        assert_eq!(sender_only.recipient, None);
        let recipient_only = session_msgs.iter().find(|m| m.id == "sm-recipient-only").unwrap();
        assert_eq!(recipient_only.sender, None);
        assert_eq!(recipient_only.recipient.as_deref(), Some("child-b"));
        close(&snapshot.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn v2_user_echo_before_finish_insertion_deduplicates_and_rebinds_media() {
        let directory = temp_dir();
        let (png, attachment) = png_attachment();
        let encoded = base64::engine::general_purpose::STANDARD.encode(&png);
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            v2_open(&mut agent, "v2-1");
            let prompt = agent.next_line();
            // Echo arrives BEFORE session/prompt reply, carrying messageId and echoed image.
            update(&agent, "v2-1", json!({
                "sessionUpdate": "user_message_chunk",
                "messageId": "u-1",
                "content": { "type": "text", "text": "/$sakullla-dev:using-workflow" },
            }));
            update(&agent, "v2-1", json!({
                "sessionUpdate": "user_message_chunk",
                "messageId": "u-1",
                "content": { "type": "image", "mimeType": "image/png", "data": encoded },
            }));
            reply(&agent, &prompt, json!({ "messageId": "u-1" }));
            update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
            agent.stay_connected();
        });

        let snapshot = open(v2_spec(directory.path()), io).unwrap();
        prompt_with(&snapshot.id, "/$sakullla-dev:using-workflow", &[attachment], None).unwrap();
        wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
        wait_for(
            || (snapshot_of(&snapshot.id).foreground.insertion.state == "confirmed").then_some(()),
            "先到回显轮次完成插入确认",
        );
        let current = snapshot_of(&snapshot.id);
        let users: Vec<AcpMessage> = messages(&current).into_iter().filter(|m| m.role == "user").collect();
        assert_eq!(users.len(), 1, "先于 finish_insertion 的回显不能产生两条用户气泡：{users:?}");
        assert_eq!(users[0].id, "u-1");
        assert_eq!(users[0].text, "/$sakullla-dev:using-workflow");
        assert_eq!(users[0].attachments.len(), 1, "保留用户附件标签");
        assert_eq!(current.media.len(), 1, "不额外复制入站媒体记录");
        assert_eq!(current.media[0].source, "user");
        assert_eq!(current.media[0].message_id.as_deref(), Some("u-1"));
        assert!(media_blob(&snapshot.id, &current.media[0].id).is_ok());
        close(&snapshot.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn v2_user_echo_after_finish_insertion_same_id_never_doubles_text() {
        let directory = temp_dir();
        let (_png, attachment) = png_attachment();
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            v2_open(&mut agent, "v2-1");
            let prompt = agent.next_line();
            reply(&agent, &prompt, json!({ "messageId": "u-2" }));
            update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "running" }));
            // Multi-chunk echo arriving AFTER finish_insertion with the same messageId.
            update(&agent, "v2-1", json!({
                "sessionUpdate": "user_message_chunk",
                "messageId": "u-2",
                "content": { "type": "text", "text": "hello " },
            }));
            update(&agent, "v2-1", json!({
                "sessionUpdate": "user_message_chunk",
                "messageId": "u-2",
                "content": { "type": "text", "text": "world" },
            }));
            update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
            agent.stay_connected();
        });

        let snapshot = open(v2_spec(directory.path()), io).unwrap();
        prompt_with(&snapshot.id, "hello world", &[attachment], None).unwrap();
        wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
        wait_for(
            || (snapshot_of(&snapshot.id).foreground.insertion.state == "confirmed").then_some(()),
            "同 ID 回显轮次完成插入确认",
        );
        let current = snapshot_of(&snapshot.id);
        let users: Vec<AcpMessage> = messages(&current).into_iter().filter(|m| m.role == "user").collect();
        assert_eq!(users.len(), 1, "晚于 finish_insertion 的同 ID 回显只保留一条气泡：{users:?}");
        assert_eq!(users[0].id, "u-2");
        assert_eq!(users[0].text, "hello world", "文本不能翻倍");
        assert_eq!(users[0].attachments.len(), 1);
        assert_eq!(current.media[0].message_id.as_deref(), Some("u-2"));
        close(&snapshot.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn v2_user_echo_with_different_or_missing_message_id_deduplicates_without_merging_distinct_turns() {
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            v2_open(&mut agent, "v2-1");
            // Turn 1: echo with DIFFERENT messageId after finish_insertion.
            let p1 = agent.next_line();
            reply(&agent, &p1, json!({ "messageId": "u-3" }));
            update(&agent, "v2-1", json!({
                "sessionUpdate": "user_message_chunk",
                "messageId": "codex-echo-99",
                "content": { "type": "text", "text": "同一句话" },
            }));
            update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));

            // Turn 2: echo with MISSING messageId before finish_insertion (same text as Turn 1!).
            let p2 = agent.next_line();
            update(&agent, "v2-1", json!({
                "sessionUpdate": "user_message_chunk",
                "content": { "type": "text", "text": "同一句话" },
            }));
            reply(&agent, &p2, json!({ "messageId": "u-4" }));
            update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
            agent.stay_connected();
        });

        let snapshot = open(v2_spec(directory.path()), io).unwrap();
        prompt_with(&snapshot.id, "同一句话", &[], None).unwrap();
        wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
        wait_for(
            || (snapshot_of(&snapshot.id).foreground.insertion.state == "confirmed").then_some(()),
            "第一轮完成插入确认",
        );
        prompt_with(&snapshot.id, "同一句话", &[], None).unwrap();
        wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
        wait_for(
            || (snapshot_of(&snapshot.id).foreground.insertion.state == "confirmed").then_some(()),
            "第二轮完成插入确认",
        );

        let current = snapshot_of(&snapshot.id);
        let users: Vec<AcpMessage> = messages(&current).into_iter().filter(|m| m.role == "user").collect();
        assert_eq!(users.len(), 2, "两轮独立发送各保留一条用户气泡，回显不重复：{users:?}");
        assert_eq!(users[0].id, "u-3");
        assert_eq!(users[0].text, "同一句话");
        assert_eq!(users[1].id, "u-4");
        assert_eq!(users[1].text, "同一句话");
        close(&snapshot.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn v2_finish_insertion_rebinds_media_even_when_echo_message_id_already_exists() {
        let directory = temp_dir();
        let (_png, attachment) = png_attachment();
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            v2_open(&mut agent, "v2-1");
            let prompt = agent.next_line();
            // Simulate an agent that echoes transformed text under the confirmed
            // messageId before replying to session/prompt, so `u-pre` already
            // exists in the timeline when finish_insertion runs.
            update(&agent, "v2-1", json!({
                "sessionUpdate": "user_message_chunk",
                "messageId": "u-pre",
                "content": { "type": "text", "text": "[expanded] hello" },
            }));
            reply(&agent, &prompt, json!({ "messageId": "u-pre" }));
            update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
            agent.stay_connected();
        });

        let snapshot = open(v2_spec(directory.path()), io).unwrap();
        prompt_with(&snapshot.id, "hello", &[attachment], None).unwrap();
        wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
        wait_for(
            || (snapshot_of(&snapshot.id).foreground.insertion.state == "confirmed").then_some(()),
            "预存在回显 ID 轮次完成插入确认",
        );
        let current = snapshot_of(&snapshot.id);
        let users: Vec<AcpMessage> = messages(&current).into_iter().filter(|m| m.role == "user").collect();
        assert_eq!(users.len(), 1, "已存在回显 messageId 时合并为单条用户气泡：{users:?}");
        assert_eq!(users[0].id, "u-pre");
        assert_eq!(users[0].text, "hello");
        assert_eq!(users[0].attachments.len(), 1);
        let user_media = current.media.iter().find(|r| r.source == "user").expect("用户媒体记录存在");
        assert_eq!(user_media.message_id.as_deref(), Some("u-pre"), "临时媒体记录必须重绑定至回显 messageId");
        close(&snapshot.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn v2_replay_does_not_merge_duplicate_historical_user_messages() {
        let directory = temp_dir();
        let mut start = v2_spec(directory.path());
        start.resume_native_id = Some("native-replay".into());
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            let initialize = agent.next_line();
            reply(
                &agent,
                &initialize,
                json!({
                    "protocolVersion": 2,
                    "info": { "name": "fixture-v2", "title": "Fixture v2", "version": "2.0.0" },
                    "capabilities": { "session": { "prompt": { "image": {} } } },
                }),
            );
            let resume = agent.next_line();
            assert_eq!(resume["method"], "session/resume");
            reply(&agent, &resume, json!({ "sessionId": "native-replay" }));
            // Replay identical historical user prompts (with ids and without ids).
            update(&agent, "native-replay", json!({
                "sessionUpdate": "user_message_chunk",
                "messageId": "h-1",
                "content": { "type": "text", "text": "重复历史问题" },
            }));
            update(&agent, "native-replay", json!({
                "sessionUpdate": "user_message_chunk",
                "messageId": "h-2",
                "content": { "type": "text", "text": "重复历史问题" },
            }));
            update(&agent, "native-replay", json!({
                "sessionUpdate": "user_message_chunk",
                "content": { "type": "text", "text": "重复历史问题" },
            }));
            update(&agent, "native-replay", json!({
                "sessionUpdate": "user_message_chunk",
                "content": { "type": "text", "text": "重复历史问题" },
            }));
            update(&agent, "native-replay", json!({ "sessionUpdate": "replay_complete" }));
            agent.stay_connected();
        });

        let snapshot = open(start, io).unwrap();
        let replayed = wait_for(
            || {
                let current = snapshot_of(&snapshot.id);
                let users: Vec<_> = messages(&current).into_iter().filter(|m| m.role == "user").collect();
                (users.len() >= 4).then_some(users)
            },
            "重放四条相同文本历史用户消息",
        );
        assert_eq!(replayed.len(), 4, "历史重放期间不得误合并相同文本的用户消息：{replayed:?}");
        close(&snapshot.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn v2_image_only_and_attachment_first_echo_after_finish_insertion_with_different_id_deduplicates() {
        let directory = temp_dir();
        let (png, att1) = png_attachment();
        let (_, att2) = png_attachment();
        let encoded = base64::engine::general_purpose::STANDARD.encode(&png);
        let (t1_confirmed_tx, t1_confirmed_rx) = std::sync::mpsc::channel::<()>();
        let (t2_confirmed_tx, t2_confirmed_rx) = std::sync::mpsc::channel::<()>();
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            v2_open(&mut agent, "v2-1");
            // Turn 1: image-only prompt (empty text), confirmed first, then echoed under a different messageId.
            let p1 = agent.next_line();
            reply(&agent, &p1, json!({ "messageId": "u-img-only" }));
            let _ = t1_confirmed_rx.recv_timeout(Duration::from_secs(10));
            update(&agent, "v2-1", json!({
                "sessionUpdate": "user_message_chunk",
                "messageId": "echo-img-only",
                "content": { "type": "image", "mimeType": "image/png", "data": encoded.clone() },
            }));
            update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));

            // Turn 2: attachment-first prompt (image echoed BEFORE text) after finish_insertion with a different >200-char id.
            let p2 = agent.next_line();
            let long_echo_id = format!("echo-attach-{}", "x".repeat(220));
            reply(&agent, &p2, json!({ "messageId": "u-attach-first" }));
            let _ = t2_confirmed_rx.recv_timeout(Duration::from_secs(10));
            update(&agent, "v2-1", json!({
                "sessionUpdate": "user_message_chunk",
                "messageId": long_echo_id.clone(),
                "content": { "type": "image", "mimeType": "image/png", "data": encoded },
            }));
            update(&agent, "v2-1", json!({
                "sessionUpdate": "user_message_chunk",
                "messageId": long_echo_id,
                "content": { "type": "text", "text": "看这张图" },
            }));
            update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
            agent.stay_connected();
        });

        let snapshot = open(v2_spec(directory.path()), io).unwrap();

        prompt_with(&snapshot.id, "", &[att1], None).unwrap();
        wait_for(
            || {
                let s = snapshot_of(&snapshot.id);
                (s.foreground.insertion.state == "confirmed"
                    && s.foreground.insertion.message_id.as_deref() == Some("u-img-only"))
                .then_some(())
            },
            "纯图轮次确认插入",
        );
        let _ = t1_confirmed_tx.send(());
        wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
        let after_t1 = snapshot_of(&snapshot.id);
        let users_t1: Vec<AcpMessage> = messages(&after_t1).into_iter().filter(|m| m.role == "user").collect();
        assert_eq!(users_t1.len(), 1, "纯图消息在确认后以不同 ID 回显不得生成重复气泡：{users_t1:?}");
        assert_eq!(users_t1[0].id, "u-img-only");
        assert_eq!(users_t1[0].text, "");
        assert_eq!(users_t1[0].attachments.len(), 1);
        assert_eq!(after_t1.media.len(), 1, "纯图回显不得复制入站媒体记录");
        assert_eq!(after_t1.media[0].source, "user");
        assert_eq!(after_t1.media[0].message_id.as_deref(), Some("u-img-only"));

        prompt_with(&snapshot.id, "看这张图", &[att2], None).unwrap();
        wait_for(
            || {
                let s = snapshot_of(&snapshot.id);
                (s.foreground.insertion.state == "confirmed"
                    && s.foreground.insertion.message_id.as_deref() == Some("u-attach-first"))
                .then_some(())
            },
            "附件先到轮次确认插入",
        );
        let _ = t2_confirmed_tx.send(());
        wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
        let after_t2 = snapshot_of(&snapshot.id);
        let users_t2: Vec<AcpMessage> = messages(&after_t2).into_iter().filter(|m| m.role == "user").collect();
        assert_eq!(users_t2.len(), 2, "附件先于正文回显且带超长不同 ID 时不生成重复气泡：{users_t2:?}");
        assert_eq!(users_t2[1].id, "u-attach-first");
        assert_eq!(users_t2[1].text, "看这张图");
        assert_eq!(users_t2[1].attachments.len(), 1);
        assert_eq!(after_t2.media.len(), 2, "两轮各仅保留 1 条用户媒体记录，无入站重复媒体");
        assert!(after_t2.media.iter().all(|r| r.source == "user"));
        assert_eq!(after_t2.media[1].message_id.as_deref(), Some("u-attach-first"));

        close(&snapshot.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn v2_whole_user_message_echo_stays_one_bubble_and_cursor_updates_are_silent() {
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            v2_open(&mut agent, "v2-1");
            let prompt = agent.next_line();
            // Claude Agent ACP: the whole prompt as `user_message`, a fork cursor
            // before it and a metadata-only reset, all before the prompt answer.
            update(&agent, "v2-1", json!({
                "sessionUpdate": "user_message",
                "messageId": "u-1",
                "content": [{ "type": "text", "text": "查一下车辆" }],
            }));
            update(&agent, "v2-1", json!({
                "sessionUpdate": "cursor_update",
                "cursorId": "before:u-1",
                "capabilities": { "fork": {} },
                "anchor": { "type": "user_message", "messageId": "u-1", "position": "before" },
            }));
            update(&agent, "v2-1", json!({ "sessionUpdate": "user_message", "messageId": "u-1", "_meta": null }));
            reply(&agent, &prompt, json!({ "messageId": "u-1" }));
            update(&agent, "v2-1", json!({
                "sessionUpdate": "agent_message",
                "messageId": "am-1",
                "content": [{ "type": "text", "text": "已查到" }],
            }));
            update(&agent, "v2-1", json!({ "sessionUpdate": "prompt_suggestions_update", "suggestions": [] }));
            update(&agent, "v2-1", json!({ "sessionUpdate": "_vendor_extension", "value": 1 }));
            update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
            agent.stay_connected();
        });

        let snapshot = open(v2_spec(directory.path()), io).unwrap();
        prompt_with(&snapshot.id, "查一下车辆", &[], None).unwrap();
        wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
        wait_for(
            || messages(&snapshot_of(&snapshot.id)).iter().any(|m| m.id == "am-1").then_some(()),
            "等待回复到达",
        );
        let current = snapshot_of(&snapshot.id);
        let users: Vec<_> = messages(&current).into_iter().filter(|m| m.role == "user").collect();
        assert_eq!(users.len(), 1, "整条用户消息回显不应再生成一个气泡：{users:?}");
        assert_eq!(users[0].id, "u-1");
        assert_eq!(users[0].text, "查一下车辆");
        assert!(
            !current.diagnostics.iter().any(|line| line.contains("未处理的会话更新")),
            "user_message、cursor_update、prompt_suggestions_update 和扩展更新不应告警：{:?}",
            current.diagnostics
        );
        close(&snapshot.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn v2_out_of_turn_user_message_is_created_replaced_and_unknown_kinds_reported_once() {
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let (idle_tx, idle_rx) = std::sync::mpsc::channel::<()>();
        let worker = std::thread::spawn(move || {
            v2_open(&mut agent, "v2-1");
            let prompt = agent.next_line();
            reply(&agent, &prompt, json!({ "messageId": "u-0" }));
            update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
            let _ = idle_rx.recv_timeout(Duration::from_secs(10));
            // A replay primer for a message the client does not hold creates nothing.
            update(&agent, "v2-1", json!({ "sessionUpdate": "user_message", "messageId": "ext-1", "content": [] }));
            update(&agent, "v2-1", json!({
                "sessionUpdate": "user_message",
                "messageId": "ext-1",
                "content": [{ "type": "text", "text": "另一端的消息" }],
            }));
            update(&agent, "v2-1", json!({
                "sessionUpdate": "user_message",
                "messageId": "ext-1",
                "content": [{ "type": "text", "text": "改写后的消息" }],
            }));
            for _ in 0..3 {
                update(&agent, "v2-1", json!({ "sessionUpdate": "future_kind" }));
                update(&agent, "v2-1", json!({ "sessionUpdate": "cursor_update", "cursorId": "before:x" }));
            }
            update(&agent, "v2-1", json!({
                "sessionUpdate": "agent_message",
                "messageId": "done",
                "content": [{ "type": "text", "text": "结束" }],
            }));
            agent.stay_connected();
        });

        let snapshot = open(v2_spec(directory.path()), io).unwrap();
        prompt_with(&snapshot.id, "开始", &[], None).unwrap();
        wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
        let _ = idle_tx.send(());
        wait_for(
            || messages(&snapshot_of(&snapshot.id)).iter().any(|m| m.id == "done").then_some(()),
            "等待轮次外消息处理完",
        );
        let current = snapshot_of(&snapshot.id);
        let external: Vec<_> = messages(&current).into_iter().filter(|m| m.id == "ext-1").collect();
        assert_eq!(external.len(), 1);
        assert_eq!(external[0].role, "user");
        assert_eq!(external[0].text, "改写后的消息", "整条用户消息替换内容而不是追加");
        let unknown: Vec<_> = current.diagnostics.iter().filter(|line| line.contains("未处理的会话更新")).collect();
        assert_eq!(unknown.len(), 1, "同一未知类型只记一条：{:?}", current.diagnostics);
        assert!(unknown[0].contains("future_kind"));
        close(&snapshot.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn v2_ended_idless_or_failed_turn_does_not_swallow_later_out_of_turn_user_message() {
        let directory = temp_dir();
        let (t1_idle_tx, t1_idle_rx) = std::sync::mpsc::channel::<()>();
        let (t2_idle_tx, t2_idle_rx) = std::sync::mpsc::channel::<()>();
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            v2_open(&mut agent, "v2-1");
            // Turn 1: prompt succeeds WITHOUT messageId, then turn ends.
            let p1 = agent.next_line();
            reply(&agent, &p1, json!({}));
            update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
            let _ = t1_idle_rx.recv_timeout(Duration::from_secs(10));
            // Out-of-turn user message with identical text must NOT be swallowed.
            update(&agent, "v2-1", json!({
                "sessionUpdate": "user_message_chunk",
                "messageId": "later-1",
                "content": { "type": "text", "text": "无编号消息" },
            }));

            // Turn 2: prompt fails with JSON-RPC error.
            let p2 = agent.next_line();
            agent.send(json!({
                "jsonrpc": "2.0",
                "id": p2["id"],
                "error": { "code": -32001, "message": "rejected" },
            }));
            let _ = t2_idle_rx.recv_timeout(Duration::from_secs(10));
            update(&agent, "v2-1", json!({
                "sessionUpdate": "user_message_chunk",
                "messageId": "later-2",
                "content": { "type": "text", "text": "失败消息" },
            }));
            agent.stay_connected();
        });

        let snapshot = open(v2_spec(directory.path()), io).unwrap();

        prompt_with(&snapshot.id, "无编号消息", &[], None).unwrap();
        wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
        wait_for(
            || (snapshot_of(&snapshot.id).foreground.insertion.state == "confirmed").then_some(()),
            "无 messageId 插入结算",
        );
        let _ = t1_idle_tx.send(());
        wait_for(
            || {
                let s = snapshot_of(&snapshot.id);
                messages(&s).iter().any(|m| m.role == "user" && m.id == "later-1").then_some(())
            },
            "轮次结束后的无编号轮次不再吞掉后续用户消息",
        );

        prompt_with(&snapshot.id, "失败消息", &[], None).unwrap();
        wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
        let _ = t2_idle_tx.send(());
        wait_for(
            || {
                let s = snapshot_of(&snapshot.id);
                messages(&s).iter().any(|m| m.role == "user" && m.id == "later-2").then_some(())
            },
            "失败轮次清理 prompt_echo 后不再吞掉后续用户消息",
        );

        close(&snapshot.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn v1_duplicate_agent_question_and_user_echo_and_single_object_whole_message_do_not_duplicate() {
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let (post_end_tx, post_end_rx) = std::sync::mpsc::channel::<()>();
        let questions = "关于「零存留」的具体行为，您希望采用哪种模式？\n- [1] (Recommended) 仅内存保留\n- [2] 立即清理";
        let q_clone = questions.to_owned();
        let worker = std::thread::spawn(move || {
            agent.handshake(false);
            let p1 = agent.next_line();
            // v1 agent echoes user prompt during active turn
            update(&agent, "session-1", json!({
                "sessionUpdate": "user_message_chunk",
                "content": { "type": "text", "text": "优化部署方案" },
            }));
            // Agent streams questions, then finishes turn, then re-emits the same questions out-of-turn
            // AND sends a whole-message single object carrying the same content.
            update(&agent, "session-1", json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": q_clone },
            }));
            reply(&agent, &p1, json!({ "stopReason": "end_turn" }));
            let _ = post_end_rx.recv_timeout(Duration::from_secs(8));
            // Single-chunk duplicate after end_turn
            update(&agent, "session-1", json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": q_clone },
            }));
            // Named whole message with single-object content matching the streamed reply
            update(&agent, "session-1", json!({
                "sessionUpdate": "agent_message",
                "messageId": "srv-q-1",
                "content": { "type": "text", "text": q_clone },
            }));
            // Repeated named whole message with single-object content must replace, never append
            update(&agent, "session-1", json!({
                "sessionUpdate": "agent_message",
                "messageId": "srv-q-1",
                "content": { "type": "text", "text": q_clone },
            }));
            agent.stay_connected();
        });

        let snapshot = open(spec(directory.path()), io).unwrap();
        prompt(&snapshot.id, "优化部署方案").unwrap();
        wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
        let _ = post_end_tx.send(());
        wait_for(
            || {
                let s = snapshot_of(&snapshot.id);
                messages(&s).iter().any(|m| m.role == "agent" && m.id == "srv-q-1").then_some(())
            },
            "等待服务端整条消息归并到原回复",
        );

        let current = snapshot_of(&snapshot.id);
        let users: Vec<_> = messages(&current).into_iter().filter(|m| m.role == "user").collect();
        let agents: Vec<_> = messages(&current).into_iter().filter(|m| m.role == "agent").collect();
        assert_eq!(users.len(), 1, "v1 活跃轮次用户回显不得重复：{users:?}");
        assert_eq!(agents.len(), 1, "同轮及轮次结束后重复的提问/回复不得产生多条气泡：{agents:?}");
        assert_eq!(agents[0].text, questions, "重复整条消息不得把正文拼接成两份");

        close(&snapshot.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn auth_status_updates_and_benign_noise_do_not_pollute_diagnostics_and_background_tasks_prune_on_exit() {
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            agent.handshake(false);
            // Auth status & progress notifications should be handled without "未处理的通知".
            agent.send(json!({
                "jsonrpc": "2.0",
                "method": "_auth/status_update",
                "params": { "status": "authenticated" },
            }));
            agent.send(json!({
                "jsonrpc": "2.0",
                "method": "auth/status_update",
                "params": { "authenticated": true },
            }));
            agent.send(json!({
                "jsonrpc": "2.0",
                "method": "$/progress",
                "params": { "token": "t1", "value": { "kind": "report" } },
            }));
            // Benign session update should not emit "未处理的会话更新".
            update(&agent, "session-1", json!({ "sessionUpdate": "vcs_state_changed", "kind": "push" }));
            // Display terminal + bare background reference (`exec-...` without kind/title)
            update(&agent, "session-1", json!({
                "sessionUpdate": "terminal_update",
                "terminalId": "exec-8e3f170f-dc4f",
                "command": "npm run build",
                "cwd": "/repo",
            }));
            update(&agent, "session-1", json!({
                "sessionUpdate": "state_update",
                "state": "running",
                "background": [
                    { "id": "exec-8e3f170f-dc4f" },
                    { "id": "exec-done-1", "state": "completed" }
                ],
            }));
            // Wait until prompt arrives so test can assert enriched running background task first.
            let p1 = agent.next_line();
            // Terminal exits: background task must automatically prune even without a new background: [].
            update(&agent, "session-1", json!({
                "sessionUpdate": "terminal_update",
                "terminalId": "exec-8e3f170f-dc4f",
                "exitStatus": { "exitCode": 0 },
            }));
            reply(&agent, &p1, json!({ "stopReason": "end_turn" }));
            agent.stay_connected();
        });

        let snapshot = open(spec(directory.path()), io).unwrap();
        wait_for(
            || {
                let s = snapshot_of(&snapshot.id);
                (s.background.known && s.background.items.len() == 1).then_some(())
            },
            "等待后台任务按终端信息补全并过滤已完成项",
        );
        let running = snapshot_of(&snapshot.id);
        assert_eq!(running.background.items[0].kind, "terminal");
        assert_eq!(running.background.items[0].title, "npm run build");
        assert_eq!(running.background.items[0].state, "running");
        assert!(
            !running.diagnostics.iter().any(|line| line.contains("未处理的通知") || line.contains("未处理的会话更新")),
            "认证状态和进度通知不应产生未处理告警：{:?}",
            running.diagnostics
        );

        prompt(&snapshot.id, "继续").unwrap();
        wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
        wait_for(
            || snapshot_of(&snapshot.id).background.items.is_empty().then_some(()),
            "终端退出后应自动清理对应后台任务",
        );

        // Verify benign noise filter and consecutive diagnostic collapsing directly.
        assert!(is_benign_diagnostic_noise("[idle-compaction] skip: cache TTL is unknown, not 1h"));
        assert!(is_benign_diagnostic_noise(
            "Unexpected case: {\"type\":\"system\",\"subtype\":\"vcs_state_changed\",\"kind\":\"push\"}"
        ));
        assert!(!is_benign_diagnostic_noise("fatal: connection refused"));
        assert!(is_benign_diagnostic_noise(
            "[session/models] <已隐藏> phase=set-model durationMs=5 model=opus outcome=success"
        ));
        assert!(!is_benign_diagnostic_noise("[session/models] phase=set-model outcome=error"));
        assert_eq!(
            collapse_repeated_diagnostic("warn: retry", "warn: retry").as_deref(),
            Some("warn: retry (×2)")
        );
        assert_eq!(
            collapse_repeated_diagnostic("warn: retry (×2)", "warn: retry").as_deref(),
            Some("warn: retry (×3)")
        );

        close(&snapshot.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn coalesce_events_merges_hot_streaming_updates_and_preserves_cross_session_order() {
        let status = |state: &'static str| AcpStatus {
            state,
            foreground: AcpForeground::default(),
            background: AcpBackground::default(),
            pending: Vec::new(),
            last_turn_reason: "",
            end_reason: "",
            stopping_since: None,
        };
        let chunk = |session: &str, seq: u64, msg: &str, text: &str| AcpEvent {
            session_id: session.to_string(),
            seq,
            update: AcpUpdate::Chunk {
                message_id: msg.to_string(),
                role: "agent",
                text: text.to_string(),
                truncated: false,
                turn_id: "t1".to_string(),
                subagent: None,
            },
        };
        let term = |session: &str, seq: u64, tid: &str, text: &str| AcpEvent {
            session_id: session.to_string(),
            seq,
            update: AcpUpdate::TerminalOutput {
                terminal_id: tid.to_string(),
                text: text.to_string(),
                dropped: 0,
                truncated: false,
                exit_status: None,
                released: false,
            },
        };
        let batch = vec![
            chunk("s1", 1, "m1", "hel"),
            chunk("s1", 2, "m1", "lo "),
            chunk("s2", 1, "m9", "other"),
            chunk("s1", 3, "m1", "world"),
            term("s1", 4, "t1", "line1\n"),
            term("s1", 5, "t1", "line2\n"),
            AcpEvent {
                session_id: "s1".to_string(),
                seq: 6,
                update: AcpUpdate::Status { status: status("running") },
            },
            AcpEvent {
                session_id: "s1".to_string(),
                seq: 7,
                update: AcpUpdate::Status { status: status("ready") },
            },
        ];
        let out = coalesce_events(batch, &delivery::Reads::default());
        assert_eq!(out.len(), 4);
        assert_eq!(out[0].session_id, "s1");
        assert_eq!(out[0].seq, 3);
        match &out[0].update {
            AcpUpdate::Chunk { text, .. } => assert_eq!(text, "hello world"),
            other => panic!("unexpected update: {other:?}"),
        }
        assert_eq!(out[1].session_id, "s2");
        assert_eq!(out[2].seq, 5);
        match &out[2].update {
            AcpUpdate::TerminalOutput { text, .. } => assert_eq!(text, "line1\nline2\n"),
            other => panic!("unexpected update: {other:?}"),
        }
        assert_eq!(out[3].seq, 7);
        match &out[3].update {
            AcpUpdate::Status { status } => assert_eq!(status.state, "ready"),
            other => panic!("unexpected update: {other:?}"),
        }

        // A Snapshot drops earlier events for the same session but keeps other sessions intact.
        let mut with_snap = out;
        with_snap.push(AcpEvent {
            session_id: "s1".to_string(),
            seq: 8,
            update: AcpUpdate::Snapshot {
                snapshot: Box::new(AcpSessionSnapshot {
                    id: "s1".to_string(),
                    tool_id: "codex".to_string(),
                    project_id: None,
                    has_ssh_owner: false,
                    directory: "/work".to_string(),
                    mode: LaunchMode::Normal,
                    interaction: "acp",
                    state: "ready",
                    native_session_id: None,
                    resume: "none",
                    auth_error: None,
                    timeline: Vec::new(),
                    pending: Vec::new(),
                    grants: Vec::new(),
                    terminals: Vec::new(),
                    omitted_terminal_ids: Vec::new(),
                    plans: Vec::new(),
                    plan: Vec::new(),
                    commands: Vec::new(),
                    config: AcpSessionConfig::default(),
                    info: AcpSessionInfo::default(),
                    agent: AcpAgentDescriptor::default(),
                    connection: AcpConnectionDescriptor::new(
                        ProtocolPreference::Auto,
                        WireVersion::V2,
                        1,
                        "negotiated",
                        "local",
                        None,
                    ),
                    foreground: AcpForeground::default(),
                    background: AcpBackground::default(),
                    media: Vec::new(),
                    diagnostics: Vec::new(),
                    last_turn_reason: "",
                    end_reason: "",
                    seq: 8,
                    services: AcpClientServices::for_target(services::TargetKind::Local),
                    transport: TransportStatus::stdio(false, 1),
                    queue: queue::AcpQueue::default(),
                    suggestions: Vec::new(),
                    auto_approve: false,
                    auto_approve_toggle: false,
                    permission_profile: AcpPermissionProfile::Manual,
                    permission_profile_locked: false,
                    stopping_since: None,
                }),
            },
        });
        let snapped = coalesce_events(with_snap, &delivery::Reads::default());
        assert_eq!(snapped.len(), 2);
        assert_eq!(snapped[0].session_id, "s2");
        assert_eq!(snapped[1].session_id, "s1");
        assert!(matches!(snapped[1].update, AcpUpdate::Snapshot { .. }));
    }

    #[test]
    fn endpoint_launch_options_apply_all_fields_to_endpoint_spec() {
        let mut spec = endpoint_spec();
        apply_endpoint_options(
            &mut spec,
            EndpointLaunchOptions {
                protocol: Some(ProtocolPreference::V1Only),
                mode: Some(LaunchMode::Yolo),
                resume_native_id: Some("  native-99 ".into()),
                session_environment: SessionEnvironment {
                    additional_directories: vec!["/extra".into()],
                    system_prompt: Some(SystemPromptSpec {
                        text: "stay concise".into(),
                        mode: SystemPromptMode::Append,
                    }),
                    mcp_servers: Vec::new(),
                    initial_settings: Vec::new(),
                }
                .into(),
                initial_prompt: Some("  hello endpoint  ".into()),
            },
        );
        assert_eq!(spec.protocol, ProtocolPreference::V1Only);
        assert_eq!(spec.mode, LaunchMode::Yolo);
        assert_eq!(spec.resume_native_id.as_deref(), Some("native-99"));
        assert_eq!(spec.session_environment.additional_directories, vec!["/extra"]);
        assert_eq!(spec.initial_prompt.as_deref(), Some("hello endpoint"));
    }

    #[test]
    fn export_markdown_writes_safely_and_enforces_boundaries() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("chat.md");
        export_markdown(&target.display().to_string(), "# Chat\n{{cliora-secret:abc}}\n").unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "# Chat\n{{cliora-secret:abc}}\n");

        // Relative path rejected.
        assert!(export_markdown("relative.md", "nope").is_err());
        // Empty path rejected.
        assert!(export_markdown("   ", "nope").is_err());
        // Oversize rejected.
        let huge = "a".repeat(MAX_EXPORT_MARKDOWN_BYTES + 1);
        assert!(export_markdown(&target.display().to_string(), &huge).is_err());

        // Protected directory rejected.
        let protected_dir = tempfile::tempdir().unwrap();
        crate::safe_fs::protect(protected_dir.path());
        let protected_file = protected_dir.path().join("leak.md");
        assert!(export_markdown(&protected_file.display().to_string(), "nope").is_err());

        #[cfg(unix)]
        {
            let link = dir.path().join("link.md");
            std::os::unix::fs::symlink(&target, &link).unwrap();
            assert!(export_markdown(&link.display().to_string(), "overwrite").is_err());
            assert_eq!(std::fs::read_to_string(&target).unwrap(), "# Chat\n{{cliora-secret:abc}}\n");
        }
    }

    #[test]
    fn prompt_suggestions_update_publishes_isolates_subagent_and_clears_on_begin_turn() {
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            v2_open(&mut agent, "v2-1");
            // Main session publishes prompt suggestions.
            update(
                &agent,
                "v2-1",
                json!({
                    "sessionUpdate": "prompt_suggestions_update",
                    "suggestions": [
                        "Run tests",
                        { "label": "Inspect diff", "prompt": "Show me the git diff" }
                    ]
                }),
            );
            // Register a child session and send suggestions for the child; must be isolated.
            update(
                &agent,
                "v2-1",
                json!({
                    "sessionUpdate": "subagent_update",
                    "sessionId": "child-1",
                    "title": "Helper",
                }),
            );
            update(
                &agent,
                "child-1",
                json!({
                    "sessionUpdate": "prompt_suggestions_update",
                    "suggestions": ["Child suggestion must not leak"]
                }),
            );
            let p1 = agent.next_line();
            reply(&agent, &p1, json!({ "messageId": "u-1" }));
            update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
            agent.stay_connected();
        });

        let snapshot = open(v2_spec(directory.path()), io).unwrap();
        wait_for(
            || {
                let s = snapshot_of(&snapshot.id);
                (s.suggestions.len() == 2 && s.timeline.iter().any(|item| matches!(item, AcpTimelineItem::Subagent(_))))
                    .then_some(())
            },
            "收到主会话建议与子会话注册",
        );
        let current = snapshot_of(&snapshot.id);
        assert_eq!(current.suggestions[0].label, "Run tests");
        assert_eq!(current.suggestions[1].prompt, "Show me the git diff");
        assert!(
            !current.suggestions.iter().any(|s| s.prompt.contains("Child suggestion")),
            "子会话建议不得覆盖主会话：{:?}",
            current.suggestions
        );
        assert!(
            events_of(&snapshot.id).iter().any(|ev| matches!(&ev.update, AcpUpdate::Suggestions { suggestions } if suggestions.len() == 2)),
            "应当发出 AcpUpdate::Suggestions 增量事件"
        );

        // Starting a new turn clears suggestions immediately.
        prompt(&snapshot.id, "继续").unwrap();
        wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
        assert!(snapshot_of(&snapshot.id).suggestions.is_empty(), "begin_turn 必须清空建议");
        close(&snapshot.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn session_fork_is_capability_gated_and_sends_rpc_when_declared() {
        // Case 1: agent does NOT declare fork -> refused without RPC.
        let dir1 = temp_dir();
        let (io1, mut agent1) = pair();
        let worker1 = std::thread::spawn(move || {
            v2_open(&mut agent1, "v2-no-fork");
            agent1.stay_connected();
        });
        let snap1 = open(v2_spec(dir1.path()), io1).unwrap();
        assert!(!snap1.agent.session_capabilities.fork);
        let err = match fork_session_prepare(&snap1.id, None, None, None) {
            Ok(_) => panic!("未声明 fork 时必须拒绝"),
            Err(err) => err,
        };
        assert!(matches!(err, ForkError::Fork(_)), "{err:?}");
        assert!(err.message().contains("sessionCapabilities.fork"), "{err:?}");
        close(&snap1.id).unwrap();
        worker1.join().unwrap();

        // Case 2: agent declares fork -> parent never calls session/fork; LaunchEnvelope carries AcpForkSource
        // and the new child process executes session/fork directly.
        let dir2 = temp_dir();
        let (io2, mut agent2) = pair();
        let worker2 = std::thread::spawn(move || {
            let init = agent2.next_line();
            reply(
                &agent2,
                &init,
                json!({
                    "protocolVersion": 2,
                    "info": { "name": "forker", "version": "1.0" },
                    "capabilities": { "session": { "fork": {} } },
                }),
            );
            let created = agent2.next_line();
            reply(&agent2, &created, json!({ "sessionId": "v2-parent" }));
            let close_parent = agent2.next_line();
            assert_eq!(close_parent["method"], "session/close", "父进程不应调用 session/fork，应直接等到关闭：{close_parent}");
            assert_eq!(close_parent["params"]["sessionId"], "v2-parent");
            reply(&agent2, &close_parent, json!({}));
            agent2.stay_connected();
        });
        let snap2 = open(v2_spec(dir2.path()), io2).unwrap();
        assert!(snap2.agent.session_capabilities.fork);
        let fork_source = match fork_session_prepare(&snap2.id, None, Some("msg-42"), None).unwrap() {
            ForkTarget::Launch(envelope) => {
                assert!(envelope.resume_native_id.is_none());
                assert_eq!(envelope.request.interaction, Some(crate::launch::InteractionMode::Acp));
                let fork = envelope.fork_source.expect("Launch fork must carry fork_source");
                assert_eq!(fork.source_native_id, "v2-parent");
                assert_eq!(fork.message_id.as_deref(), Some("msg-42"));
                fork
            }
            ForkTarget::Endpoint(_) => panic!("本地会话应返回 LaunchEnvelope"),
        };

        // Child process executes session/fork itself while parent stays alive.
        let dir3 = temp_dir();
        let (io3, mut agent3) = pair();
        let worker3 = std::thread::spawn(move || {
            let init = agent3.next_line();
            reply(
                &agent3,
                &init,
                json!({
                    "protocolVersion": 2,
                    "info": { "name": "forker", "version": "1.0" },
                    "capabilities": { "session": { "fork": {} } },
                }),
            );
            let fork_req = agent3.next_line();
            assert_eq!(fork_req["method"], "session/fork");
            assert_eq!(fork_req["params"]["sessionId"], "v2-parent");
            assert_eq!(fork_req["params"]["messageId"], "msg-42");
            reply(&agent3, &fork_req, json!({ "sessionId": "v2-forked-1" }));
            agent3.stay_connected();
        });
        let child_snap = open_fork(v2_spec(dir3.path()), fork_source, io3).unwrap();
        assert_eq!(child_snap.native_session_id.as_deref(), Some("v2-forked-1"));
        close(&child_snap.id).unwrap();
        worker3.join().unwrap();

        close(&snap2.id).unwrap();
        worker2.join().unwrap();
    }

    #[test]
    fn v2_url_elicitation_works_end_to_end_with_declared_url_capability() {
        struct OpenerReset;
        impl Drop for OpenerReset {
            fn drop(&mut self) {
                super::elicitation::set_test_opener(None);
            }
        }
        super::elicitation::set_test_opener(Some(true));
        let _reset = OpenerReset;
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            let init = agent.next_line();
            assert_eq!(init["params"]["capabilities"]["elicitation"], json!({ "form": {}, "url": {} }));
            reply(
                &agent,
                &init,
                json!({
                    "protocolVersion": 2,
                    "info": { "name": "v2-url", "version": "1.0" },
                    "capabilities": { "session": {} },
                }),
            );
            let created = agent.next_line();
            reply(&agent, &created, json!({ "sessionId": "v2-url-1" }));
            let p1 = agent.next_line();
            reply(&agent, &p1, json!({ "messageId": "u-url" }));
            agent.send(json!({
                "jsonrpc": "2.0",
                "id": 91,
                "method": "elicitation/create",
                "params": {
                    "sessionId": "v2-url-1",
                    "mode": "url",
                    "elicitationId": "oauth-1",
                    "url": "https://auth.example.com/authorize?code=secret",
                    "message": "请打开浏览器完成授权"
                }
            }));
            let answer = agent.next_line();
            assert_eq!(answer["id"], 91);
            assert_eq!(answer["result"]["action"], "accept");
            agent.send(json!({
                "jsonrpc": "2.0",
                "method": "elicitation/complete",
                "params": { "sessionId": "v2-url-1", "elicitationId": "oauth-1" }
            }));
            update(&agent, "v2-url-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
            agent.stay_connected();
        });

        let snapshot = open(v2_spec(directory.path()), io).unwrap();
        prompt(&snapshot.id, "登录").unwrap();
        let request_id = wait_for(
            || {
                snapshot_of(&snapshot.id).timeline.into_iter().find_map(|item| match item {
                    AcpTimelineItem::Elicitation(card) if card.mode == "url" => card.request_id,
                    _ => None,
                })
            },
            "收到 v2 URL elicitation 卡片",
        );
        respond_url_elicitation(&snapshot.id, &request_id, "accept").unwrap();
        wait_for(
            || {
                snapshot_of(&snapshot.id).timeline.into_iter().find_map(|item| match item {
                    AcpTimelineItem::Elicitation(card)
                        if card.elicitation_id.as_deref() == Some("oauth-1") && card.decision == "completed" =>
                    {
                        Some(())
                    }
                    _ => None,
                })
            },
            "v2 URL elicitation 完成闭环",
        );
        wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
        close(&snapshot.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn ssh_outside_write_attaches_diff_to_access_card_and_reads_remote_git_changes() {
        use std::process::Command;
        let fixture = crate::remote::RemoteTarget {
            id: "ssh-diff-bind".into(),
            name: "fixture-ssh-diff-bind".into(),
            host: "fixture-ssh-diff-bind.invalid".into(),
            port: 22,
            user: "fixture".into(),
            auth_method: "key".into(),
            identity_file: None,
            ssh_config: None,
            default_path: None,
            enabled: true,
            created_at: 1,
            updated_at: 1,
        };
        crate::remote::with_fixture_target(&fixture, |home| {
            let root = std::path::Path::new(home).join("repo");
            let outside = std::path::Path::new(home).join("outside");
            std::fs::create_dir_all(&root).unwrap();
            std::fs::create_dir_all(&outside).unwrap();
            std::fs::write(outside.join("ext.txt"), "before\n").unwrap();
            // Initialize a Git repo on the remote target too so we test SSH worktree_changes!
            let init = Command::new("git")
                .arg("-C")
                .arg(&root)
                .args(["init", "-b", "main"])
                .status()
                .unwrap();
            assert!(init.success());
            std::fs::write(root.join("tracked.txt"), "one\n").unwrap();
            assert!(Command::new("git")
                .arg("-C")
                .arg(&root)
                .args(["add", "."])
                .status()
                .unwrap()
                .success());
            assert!(Command::new("git")
                .arg("-C")
                .arg(&root)
                .args(["commit", "-m", "init"])
                .env("GIT_AUTHOR_NAME", "Test")
                .env("GIT_AUTHOR_EMAIL", "t@t")
                .env("GIT_COMMITTER_NAME", "Test")
                .env("GIT_COMMITTER_EMAIL", "t@t")
                .status()
                .unwrap()
                .success());
            std::fs::write(root.join("tracked.txt"), "one\ntwo\n").unwrap();

            let mut start = tests::spec(&root);
            start.project_id = Some("remote:ssh-diff-bind".into());
            start.remote_target = Some(fixture.clone());
            let outside_target = outside.join("ext.txt").display().to_string();

            let (io, mut agent) = pair();
            let worker = std::thread::spawn(move || {
                let init = agent.next_line();
                reply(&agent, &init, json!({ "protocolVersion": 1, "agentCapabilities": {} }));
                let created = agent.next_line();
                reply(&agent, &created, json!({ "sessionId": "ssh-s1" }));
                let prompt_req = agent.next_line();
                agent.send(json!({
                    "jsonrpc": "2.0",
                    "id": 77,
                    "method": "fs/write_text_file",
                    "params": {
                        "sessionId": "ssh-s1",
                        "path": outside_target,
                        "content": "after\n"
                    }
                }));
                let write_reply = agent.next_line();
                assert_eq!(write_reply["id"], 77);
                assert!(write_reply.get("result").is_some(), "审批通过后写入应成功：{write_reply}");
                reply(&agent, &prompt_req, json!({ "stopReason": "end_turn" }));
                agent.stay_connected();
            });

            let snap = open(start, io).unwrap();
            // Verify SSH worktree_changes & worktree_file_diff work on the verified target!
            let wt = worktree_changes(&snap.id).unwrap();
            assert!(wt.available, "{wt:?}");
            assert!(wt.files.iter().any(|f| f.path == "tracked.txt" && f.status == "modify"));
            let diff = worktree_file_diff(&snap.id, "tracked.txt").unwrap();
            assert_eq!(diff.old_text.as_deref(), Some("one\n"));
            assert_eq!(diff.new_text, "one\ntwo\n");
            // SSH checkpoints must explicitly report ssh_unsupported.
            let cp = checkpoints(&snap.id).unwrap();
            assert!(!cp.available);
            assert_eq!(cp.reason, Some("ssh_unsupported"));

            prompt(&snap.id, "修改目录外文件").unwrap();
            let access_id = wait_for(
                || {
                    snapshot_of(&snap.id).timeline.into_iter().find_map(|item| match item {
                        AcpTimelineItem::Access(card) if card.decision == "pending" => card.request_id,
                        _ => None,
                    })
                },
                "收到 SSH 目录外写入审批卡片",
            );
            respond_access(&snap.id, &access_id, "once").unwrap();
            wait_until_idle(&snap.id, Duration::from_secs(8)).unwrap();

            let final_snap = snapshot_of(&snap.id);
            let access = final_snap
                .timeline
                .iter()
                .find_map(|item| match item {
                    AcpTimelineItem::Access(card) if card.access_kind == "write" => Some(card),
                    _ => None,
                })
                .expect("时间线应包含目录外写入访问记录");
            let attached = access.diff.as_ref().expect("SSH 目录外写入的 Diff 必须绑定在对应 Access 卡片上");
            assert_eq!(attached.old_text.as_deref(), Some("before\n"));
            assert_eq!(attached.new_text, "after\n");

            close(&snap.id).unwrap();
            worker.join().unwrap();
        });
    }

    #[test]
    fn antigravity_v1_fixture_covers_auth_logout_meta_steps_subagent_lazy_load_and_drift() {
        use crate::adapters::CliAdapter;
        let fixture: Value = serde_json::from_str(include_str!("../../../tests/fixtures/acp/antigravity-v1.json")).unwrap();
        let agy = &crate::adapters::ANTIGRAVITY;
        // Adapter launch flags, AcpYolo::Args ownership, & terminal login args.
        assert_eq!(agy.acp_terminal_login_args(), Some(vec!["login".to_owned()]));
        assert!(agy.acp_accepts_agent());
        assert!(agy.acp_accepts_session_options());
        let agy_yolo = agy.acp().entry.expect("antigravity acp entry").yolo;
        assert_eq!(
            agy_yolo,
            Some(crate::adapters::AcpYolo::Args { args: &["--dangerously-skip-permissions"] }),
            "Antigravity must declare irreversible --dangerously-skip-permissions via AcpYolo::Args"
        );
        assert!(!agy_yolo.unwrap().toggles_at_runtime(), "AcpYolo::Args cannot toggle off at runtime");
        let mut opts = std::collections::BTreeMap::new();
        opts.insert("sandbox".into(), "workspace-write".into());
        let dyn_args = agy.acp_launch_args(&crate::adapters::AcpLaunchContext {
            mode: LaunchMode::Yolo,
            agent: Some("architect".into()),
            additional_directories: vec!["/extra/docs".into()],
            sandbox: None,
            session_options: opts,
            version: Some("1.5.31".into()),
        });
        assert_eq!(
            dyn_args,
            vec![
                "--stdio",
                "--add-dir",
                "/extra/docs",
                "--agent",
                "architect",
                "--sandbox",
                "workspace-write"
            ],
            "acp_launch_args must not duplicate --dangerously-skip-permissions owned by AcpYolo::Args"
        );
        assert!(agy.acp_user_question(&fixture["askQuestionTool"]));

        let directory = temp_dir();
        let (io, mut agent) = pair();
        let fx = fixture.clone();
        let worker = std::thread::spawn(move || {
            let init = agent.next_line();
            assert_eq!(init["method"], "initialize");
            reply(&agent, &init, fx["initializeResult"].clone());

            let created = agent.next_line();
            assert_eq!(created["method"], "session/new");
            // Adapter-augmented v1 systemPrompt.append must flow onto session/new.
            assert_eq!(created["params"]["systemPrompt"]["mode"], "append");
            reply(&agent, &created, json!({ "sessionId": "agy-root-1" }));

            let prompt_req = agent.next_line();
            assert_eq!(prompt_req["method"], "session/prompt");
            update(&agent, "agy-root-1", fx["updateStepsToolCall"].clone());
            update(&agent, "agy-root-1", fx["invokeSubagentStart"].clone());
            update(&agent, "agy-root-1", fx["invokeSubagentDone"].clone());
            update(&agent, "agy-root-1", fx["manageSubagentsPatch"].clone());
            update(&agent, "agy-root-1", fx["sendMessagePatch"].clone());
            update(&agent, "agy-root-1", fx["toolWithSummary"].clone());
            update(&agent, "agy-root-1", fx["usageUpdate"].clone());
            update(&agent, "agy-root-1", fx["schemaDriftToolCall"].clone());
            reply(&agent, &prompt_req, json!({ "stopReason": "end_turn" }));

            // Isolated lazy session/load for child subagent.
            let load_req = agent.next_line();
            assert_eq!(load_req["method"], "session/load");
            assert_eq!(load_req["params"]["sessionId"], "agy-child-conv-42");
            for frame in fx["subagentReplay"].as_array().unwrap() {
                update(&agent, "agy-child-conv-42", frame.clone());
            }
            reply(&agent, &load_req, json!({}));
            let close_child = agent.next_line();
            assert_eq!(close_child["method"], "session/close");
            assert_eq!(close_child["params"]["sessionId"], "agy-child-conv-42");
            reply(&agent, &close_child, json!({}));

            // Nested v1 agentCapabilities.auth.logout dispatches `auth/logout`.
            let logout_req = agent.next_line();
            assert_eq!(logout_req["method"], "auth/logout");
            reply(&agent, &logout_req, json!({}));
            agent.stay_connected();
        });

        let mut start = spec(directory.path());
        start.tool_id = "antigravity".into();
        start.session_environment.system_prompt = Some(SystemPromptSpec {
            text: "Prefer concise diffs".into(),
            mode: SystemPromptMode::Append,
        });
        let snap = open(start, io).unwrap();
        assert!(!snap.auto_approve_toggle, "Antigravity AcpYolo::Args must not advertise runtime YOLO toggle");
        assert!(snap.agent.logout, "nested v1 auth.logout must be recognized");
        assert!(snap.agent.system_prompt.append, "_meta.antigravity.systemPrompt.append");
        assert_eq!(
            snap.agent.extensions.as_ref().and_then(|e| e.pointer("/antigravity/tier")).and_then(Value::as_str),
            Some("pro")
        );

        prompt(&snap.id, "Audit protocol").unwrap();
        wait_until_idle(&snap.id, Duration::from_secs(8)).unwrap();
        let after = snapshot_of(&snap.id);

        // 5-state plan normalized from update_steps without raw tool card.
        let statuses: Vec<&str> = after.plan.iter().map(|e| e.status).collect();
        assert_eq!(statuses, vec!["completed", "in_progress", "skipped", "failed", "pending"]);
        let tools: Vec<&AcpToolCall> = after
            .timeline
            .iter()
            .filter_map(|item| match item {
                AcpTimelineItem::Tool(t) => Some(t),
                _ => None,
            })
            .collect();
        assert!(!tools.iter().any(|t| t.call_id == "agy-steps-1"), "update_steps suppressed");
        assert!(!tools.iter().any(|t| t.call_id == "agy-sub-call-1"), "invoke_subagent suppressed");
        assert!(!tools.iter().any(|t| t.call_id == "agy-manage-1"), "manage_subagents suppressed");
        assert!(!tools.iter().any(|t| t.call_id == "agy-send-1"), "send_message suppressed");
        // toolSummary & inferred file locations applied to regular tool.
        let edit_tool = tools.iter().find(|t| t.call_id == "agy-edit-1").expect("edit tool present");
        assert_eq!(edit_tool.title, "Update ACP capabilities parser");
        assert_eq!(edit_tool.locations.len(), 1);
        assert_eq!(edit_tool.locations[0].path, "/workspace/demo/src/acp/capabilities.rs");
        assert_eq!(edit_tool.locations[0].line, Some(160));
        // Schema drift on malformed update_steps degrades to a readable tool card.
        assert!(tools.iter().any(|t| t.call_id == "agy-drift-1"), "schema drift falls back to tool card");

        // Single reference-backed subagent with conversationId and full metadata.
        let subagents: Vec<&AcpSubagent> = after
            .timeline
            .iter()
            .filter_map(|item| match item {
                AcpTimelineItem::Subagent(s) => Some(s),
                _ => None,
            })
            .collect();
        assert_eq!(subagents.len(), 1);
        let sub = subagents[0];
        assert_eq!(sub.session_id, "agy-child-conv-42");
        assert_eq!(sub.reference_session_id.as_deref(), Some("agy-child-conv-42"));
        assert_eq!(sub.role.as_deref(), Some("Protocol Auditor"));
        assert_eq!(sub.agent_type.as_deref(), Some("researcher"));
        assert_eq!(sub.model.as_deref(), Some("gemini-2.5-pro"));
        assert_eq!(sub.workspace.as_deref(), Some("/workspace/demo"));
        assert_eq!(sub.load_state.as_deref(), Some("idle"));
        assert_eq!(
            sub.summary, "Audit settled cleanly",
            "send_message rawInput.Message must never overwrite the subagent summary"
        );

        // Replay the incremental AcpEvent stream (matching live frontend consumption)
        // to verify provisional subagent migration emits a Snapshot and leaves
        // zero ghost subagent cards (`subagent:agy-sub-call-1`).
        let mut live_items: HashMap<String, AcpTimelineItem> = HashMap::new();
        let mut saw_migration_snapshot = false;
        for ev in events_of(&snap.id) {
            match ev.update {
                AcpUpdate::Snapshot { snapshot } => {
                    live_items.clear();
                    for item in snapshot.timeline {
                        live_items.insert(item.id().to_owned(), item);
                    }
                    if live_items.contains_key("subagent:agy-child-conv-42")
                        && !live_items.contains_key("subagent:agy-sub-call-1")
                    {
                        saw_migration_snapshot = true;
                    }
                }
                AcpUpdate::Item { item } => {
                    live_items.insert(item.id().to_owned(), item);
                }
                AcpUpdate::Tool { call } => {
                    live_items.insert(call.id.clone(), AcpTimelineItem::Tool(call));
                }
                _ => {}
            }
        }
        assert!(saw_migration_snapshot, "migrating provisional subagent must publish a Snapshot event");
        let live_subagents: Vec<&AcpSubagent> = live_items
            .values()
            .filter_map(|item| match item {
                AcpTimelineItem::Subagent(s) => Some(s),
                _ => None,
            })
            .collect();
        assert_eq!(live_subagents.len(), 1, "live incremental stream must not retain ghost provisional subagent");
        assert_eq!(live_subagents[0].session_id, "agy-child-conv-42");

        // Usage meta extracted from _meta.antigravity.
        let usage_meta = after.info.usage.as_ref().and_then(|u| u.meta.as_ref()).expect("usage meta");
        assert_eq!(usage_meta.tier.as_deref(), Some("pro"));
        assert_eq!(usage_meta.turn_input_tokens, Some(3200));
        assert_eq!(usage_meta.turn_output_tokens, Some(850));

        // Isolated bounded load_subagent_history preserves parent native_session_id & Secret placeholders.
        let page1 = load_subagent_history(&snap.id, "agy-child-conv-42", Some(0), Some(2)).unwrap();
        assert!(page1.error.is_none());
        assert_eq!(page1.total_items, 3);
        assert_eq!(page1.items.len(), 2);
        assert_eq!(page1.next_offset, Some(2));
        let page2 = load_subagent_history(&snap.id, "agy-child-conv-42", page1.next_offset, Some(2)).unwrap();
        assert_eq!(page2.items.len(), 1);
        assert_eq!(page2.next_offset, None);
        let serialized = serde_json::to_string(&page2.items).unwrap();
        assert!(serialized.contains("{{cliora-secret:00000000-0000-0000-0000-000000000001}}"));
        let post_load = snapshot_of(&snap.id);
        assert_eq!(post_load.native_session_id.as_deref(), Some("agy-root-1"), "parent native_session_id untouched");

        logout(&snap.id, None).unwrap();
        close(&snap.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn claude_v1_v2_fixture_covers_todo_task_subagent_dedup_cursor_fork_compact_and_other() {
        let fixture: Value = serde_json::from_str(include_str!("../../../tests/fixtures/acp/claude-v1-v2.json")).unwrap();
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let fx = fixture.clone();
        let worker = std::thread::spawn(move || {
            let init = agent.next_line();
            assert_eq!(init["method"], "initialize");
            reply(&agent, &init, fx["initializeResult"].clone());

            let created = agent.next_line();
            assert_eq!(created["method"], "session/new");
            reply(
                &agent,
                &created,
                json!({
                    "sessionId": "cc-root-1",
                    "configOptions": [{
                        "configId": "permission_mode",
                        "type": "select",
                        "category": "mode",
                        "name": "Permission Mode",
                        "currentValue": "acceptEdits",
                        "options": [
                            { "value": "plan", "name": "Plan" },
                            { "value": "acceptEdits", "name": "Accept Edits" }
                        ]
                    }]
                }),
            );

            let p1 = agent.next_line();
            assert_eq!(p1["method"], "session/prompt");
            update(&agent, "cc-root-1", json!({ "sessionUpdate": "user_message", "messageId": "u-1", "content": [{ "type": "text", "text": "Review changes" }] }));
            update(&agent, "cc-root-1", fx["cursorUpdate"].clone());
            reply(&agent, &p1, json!({ "messageId": "u-1" }));
            update(&agent, "cc-root-1", fx["todoWriteToolCall"].clone());
            update(&agent, "cc-root-1", fx["taskCreateToolCall"].clone());
            update(&agent, "cc-root-1", fx["taskUpdateToolCall"].clone());
            update(&agent, "cc-root-1", fx["agentToolCall"].clone());
            update(&agent, "cc-root-1", fx["v2SubagentUpdateSameId"].clone());
            update(&agent, "cc-root-1", fx["usageUpdate"].clone());
            update(&agent, "cc-root-1", fx["schemaDriftToolCall"].clone());
            // AskUserQuestion / elicitation with custom Other text.
            let mut ask_params = fx["askUserOtherElicitation"].clone();
            ask_params["sessionId"] = json!("cc-root-1");
            agent.send(json!({ "jsonrpc": "2.0", "id": 91, "method": "elicitation/create", "params": ask_params }));
            let ans = agent.next_line();
            assert_eq!(ans["id"], 91);
            assert_eq!(ans["result"], json!({ "action": "accept", "content": { "target": "custom-canary-eu" } }));
            update(&agent, "cc-root-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));

            // Native session/compact.
            let compact_req = agent.next_line();
            assert_eq!(compact_req["method"], "session/compact");
            assert_eq!(compact_req["params"]["sessionId"], "cc-root-1");
            reply(&agent, &compact_req, json!({ "summary": "Compacted Claude context" }));

            // Launch fork delegates session/fork to the new child process, so parent stays untouched until close.
            agent.stay_connected();
        });

        let mut start = v2_spec(directory.path());
        start.tool_id = "claude_code".into();
        let snap = open(start, io).unwrap();
        assert!(snap.agent.session_capabilities.compact);

        prompt(&snap.id, "Review changes").unwrap();
        let req_id = wait_for(
            || {
                snapshot_of(&snap.id).timeline.into_iter().find_map(|item| match item {
                    AcpTimelineItem::Elicitation(e) if e.decision == "pending" => e.request_id,
                    _ => None,
                })
            },
            "等待 AskUser Other 表单",
        );
        respond_elicitation(&snap.id, &req_id, "accept", Some(&json!({ "target": "custom-canary-eu" }))).unwrap();
        wait_until_idle(&snap.id, Duration::from_secs(8)).unwrap();

        let after = snapshot_of(&snap.id);
        // Subagent from Agent tool + v2 subagent_update deduplicates into 1 card.
        let subagents: Vec<&AcpSubagent> = after
            .timeline
            .iter()
            .filter_map(|item| match item {
                AcpTimelineItem::Subagent(s) => Some(s),
                _ => None,
            })
            .collect();
        assert_eq!(subagents.len(), 1);
        assert_eq!(subagents[0].session_id, "cc-sub-7");
        assert_eq!(subagents[0].agent_type.as_deref(), Some("Explore"));
        // TodoWrite (plan_id="") and TaskCreate/TaskUpdate (plan_id="tasks")
        // coexist cleanly without clobbering each other in both timeline & plan.
        let root_plans: Vec<&timeline::AcpPlanItem> = after
            .timeline
            .iter()
            .filter_map(|item| match item {
                AcpTimelineItem::Plan(p) if p.subagent.is_none() => Some(p),
                _ => None,
            })
            .collect();
        let todo_plan = root_plans.iter().find(|p| p.plan_id.is_empty()).expect("TodoWrite plan item preserved");
        assert_eq!(todo_plan.entries.len(), 3);
        assert_eq!(todo_plan.entries[0].content, "Audit adapter contracts");
        assert_eq!(todo_plan.entries[0].status, "completed");
        assert_eq!(todo_plan.entries[1].content, "Wire compact RPC");
        assert_eq!(todo_plan.entries[1].status, "in_progress");
        assert_eq!(todo_plan.entries[2].content, "Skip legacy shim");
        assert_eq!(todo_plan.entries[2].status, "skipped");
        let tasks_plan = root_plans.iter().find(|p| p.plan_id == "tasks").expect("TaskCreate/TaskUpdate plan item present");
        assert_eq!(tasks_plan.entries.len(), 1);
        assert_eq!(tasks_plan.entries[0].content, "Verify fork permission mode");
        assert_eq!(tasks_plan.entries[0].status, "completed");
        assert_eq!(after.plan.len(), 4, "root snapshot.plan aggregates TodoWrite + tasks without loss");
        assert!(after.plan.iter().any(|e| e.content == "Audit adapter contracts" && e.status == "completed"));
        assert!(after.plan.iter().any(|e| e.content == "Wire compact RPC" && e.status == "in_progress"));
        assert!(after.plan.iter().any(|e| e.content == "Skip legacy shim" && e.status == "skipped"));
        assert!(after.plan.iter().any(|e| e.content == "Verify fork permission mode" && e.status == "completed"));
        // Schema drift degraded cleanly to raw tool card.
        assert!(after.timeline.iter().any(|item| matches!(item, AcpTimelineItem::Tool(t) if t.call_id == "cc-drift-1")));
        // Usage meta carries subagent tokens & model usage.
        let meta = after.info.usage.as_ref().and_then(|u| u.meta.as_ref()).expect("claude usage meta");
        assert_eq!(meta.subagent_tokens, Some(9200));
        assert_eq!(meta.model_usage.len(), 1);
        // Cursor bound to user message u-1.
        let user_msg = messages(&after).into_iter().find(|m| m.id == "u-1").expect("u-1 message");
        assert_eq!(user_msg.cursor.as_deref(), Some("cursor:cc-u1"));

        // Native session/compact succeeds.
        compact(&snap.id).unwrap();

        // Fork prepares AcpForkSource carrying cursor and inherits permission_mode = acceptEdits.
        let target = fork_session_prepare(&snap.id, None, Some("u-1"), None).unwrap();
        let ForkTarget::Launch(envelope) = target else { panic!("expected launch fork target") };
        assert!(envelope.resume_native_id.is_none());
        let fork = envelope.fork_source.expect("expected fork_source");
        assert_eq!(fork.source_native_id, "cc-root-1");
        assert_eq!(fork.message_id.as_deref(), Some("u-1"));
        assert_eq!(fork.cursor.as_deref(), Some("cursor:cc-u1"));
        assert_eq!(envelope.acp_initial_settings.len(), 1);
        assert_eq!(envelope.acp_initial_settings[0].selector, InitialSettingSelector::Mode);
        assert_eq!(envelope.acp_initial_settings[0].config_id.as_deref(), Some("permission_mode"));
        assert_eq!(envelope.acp_initial_settings[0].value, "acceptEdits");

        close(&snap.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn codex_v1_v2_fixture_covers_active_turn_elicitation_queue_subagent_compacted_and_quota() {
        use crate::adapters::CliAdapter;
        let fixture: Value = serde_json::from_str(include_str!("../../../tests/fixtures/acp/codex-v1-v2.json")).unwrap();
        assert!(crate::adapters::CODEX.acp_user_question(&fixture["requestUserInputTool"]));

        let directory = temp_dir();
        let (io, mut agent) = pair();
        let fx = fixture.clone();
        let worker = std::thread::spawn(move || {
            let init = agent.next_line();
            reply(&agent, &init, fx["initializeResult"].clone());
            let created = agent.next_line();
            reply(&agent, &created, json!({ "sessionId": "cdx-root-1" }));

            // Turn 1: active-turn elicitation (omitted mode on v2 + Other text) while follow-up is queued.
            let p1 = agent.next_line();
            assert_eq!(p1["method"], "session/prompt");
            update(&agent, "cdx-root-1", json!({ "sessionUpdate": "user_message", "messageId": "u-cdx-1", "content": [{ "type": "text", "text": "Run turn 1" }] }));
            update(&agent, "cdx-root-1", fx["cursorUpdate"].clone());
            reply(&agent, &p1, json!({ "messageId": "u-cdx-1" }));

            update(&agent, "cdx-root-1", fx["updatePlanToolCall"].clone());
            update(&agent, "cdx-root-1", fx["codexSubagentToolCall"].clone());
            update(&agent, "cdx-root-1", fx["usageUpdate"].clone());
            update(&agent, "cdx-root-1", fx["schemaDriftToolCall"].clone());
            // Start a running compaction, then settle it via `thread/compacted`.
            update(&agent, "cdx-root-1", json!({ "sessionUpdate": "compaction_update", "compactionId": "cmp-1", "status": "running" }));
            agent.send(json!({ "jsonrpc": "2.0", "method": "thread/compacted", "params": fx["threadCompactedNotification"].clone() }));

            // Child subagent permission request attributed to cdx-child-9.
            agent.send(json!({
                "jsonrpc": "2.0",
                "id": 77,
                "method": "session/request_permission",
                "params": {
                    "sessionId": "cdx-child-9",
                    "toolCall": { "toolCallId": "child-perm-1", "title": "Read Cargo.toml", "kind": "read" },
                    "options": [{ "optionId": "allow", "name": "Allow", "kind": "allow_once" }]
                }
            }));
            let perm_ans = agent.next_line();
            assert_eq!(perm_ans["id"], 77);
            assert_eq!(perm_ans["result"]["outcome"]["optionId"], "allow");

            // Active-turn non-blocking elicitation (v2 omitted mode + Other custom value).
            let mut el_params = fx["activeTurnElicitation"].clone();
            el_params["sessionId"] = json!("cdx-root-1");
            agent.send(json!({ "jsonrpc": "2.0", "id": 78, "method": "elicitation/create", "params": el_params }));
            let el_ans = agent.next_line();
            assert_eq!(el_ans["id"], 78);
            assert_eq!(el_ans["result"], json!({ "action": "accept", "content": { "driver": "duckdb" } }));

            // Finish turn 1 -> queued prompt must dispatch automatically without deadlock!
            update(&agent, "cdx-root-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));

            let p2 = agent.next_line();
            assert_eq!(p2["method"], "session/prompt");
            assert_eq!(p2["params"]["prompt"][0]["text"], "Queued follow-up after elicitation");
            reply(&agent, &p2, json!({ "messageId": "u-cdx-2" }));
            update(&agent, "cdx-root-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
            agent.stay_connected();
        });

        let mut start = v2_spec(directory.path());
        start.tool_id = "codex".into();
        let snap = open(start, io).unwrap();

        prompt(&snap.id, "Run turn 1").unwrap();
        // Queue a follow-up prompt while turn 1 is active (before elicitation arrives).
        queue(
            &snap.id,
            queue::QueueOp::Add {
                text: "Queued follow-up after elicitation".into(),
                attachments: Vec::new(),
                labels: Vec::new(),
                immediate: false,
            },
        )
        .unwrap();

        // Approve child subagent permission request.
        let child_perm_req = wait_for(
            || {
                snapshot_of(&snap.id).timeline.into_iter().find_map(|item| match item {
                    AcpTimelineItem::Tool(t) if t.subagent.as_deref() == Some("cdx-child-9") => {
                        t.permission.map(|p| p.request_id)
                    }
                    _ => None,
                })
            },
            "等待 Codex 子会话权限请求",
        );
        respond_permission(&snap.id, &child_perm_req, Some("allow")).unwrap();

        // Answer non-blocking active-turn elicitation with custom Other value.
        let el_req = wait_for(
            || {
                snapshot_of(&snap.id).timeline.into_iter().find_map(|item| match item {
                    AcpTimelineItem::Elicitation(e) if e.decision == "pending" => e.request_id,
                    _ => None,
                })
            },
            "等待 Codex 活跃轮次非阻塞 Elicitation",
        );
        respond_elicitation(&snap.id, &el_req, "accept", Some(&json!({ "driver": "duckdb" }))).unwrap();

        // Both turn 1 AND the queued turn 2 must complete without deadlock!
        wait_for(
            || {
                let s = snapshot_of(&snap.id);
                (s.state == "ready"
                    && s.queue.items.is_empty()
                    && messages(&s).iter().any(|m| m.id == "u-cdx-2"))
                .then_some(())
            },
            "等待排队消息在 Elicitation 后自动发送完成",
        );

        let after = snapshot_of(&snap.id);
        assert_eq!(after.plan.len(), 3);
        assert_eq!(after.plan[0].status, "completed");
        // thread/compacted settled cmp-1 cleanly.
        let compacted = after.timeline.iter().find_map(|item| match item {
            AcpTimelineItem::Compaction(c) if c.compaction_id == "cmp-1" => Some(c),
            _ => None,
        }).expect("compaction entry present");
        assert_eq!(compacted.status, "completed");
        assert!(compacted.summary.contains("42 older turns"));
        // _meta.quota.model_usage extracted.
        let meta = after.info.usage.as_ref().and_then(|u| u.meta.as_ref()).expect("codex usage meta");
        assert_eq!(meta.tier.as_deref(), Some("plus"));
        assert_eq!(meta.model_usage.len(), 1);
        assert_eq!(meta.model_usage[0].model, "gpt-5.3-codex");
        assert_eq!(meta.model_usage[0].input_tokens, Some(24000));
        assert_eq!(meta.model_usage[0].cached_tokens, Some(8000));
        // Schema drift degraded cleanly to raw tool card.
        assert!(after.timeline.iter().any(|item| matches!(item, AcpTimelineItem::Tool(t) if t.call_id == "cdx-drift-1")));

        close(&snap.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn v2_load_subagent_history_awaits_replay_complete_bounds_and_isolates_parent_timeline() {
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            let init = agent.next_line();
            assert_eq!(init["method"], "initialize");
            reply(
                &agent,
                &init,
                json!({
                    "protocolVersion": 2,
                    "info": { "name": "claude-agent-acp", "title": "Claude Code", "version": "0.112.0" },
                    "capabilities": { "session": { "resume": {} } }
                }),
            );
            let created = agent.next_line();
            assert_eq!(created["method"], "session/new");
            reply(&agent, &created, json!({ "sessionId": "v2-root-1" }));

            // Turn 1 registers two reference-backed subagents in `self.children`.
            let p1 = agent.next_line();
            assert_eq!(p1["method"], "session/prompt");
            reply(&agent, &p1, json!({ "messageId": "u-root-1" }));
            update(
                &agent,
                "v2-root-1",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "call-sub-a",
                    "title": "Agent",
                    "status": "completed",
                    "_meta": { "claudeCode": { "toolName": "Agent" } },
                    "rawInput": { "description": "Inspect v2 replay", "subagent_type": "Explore" },
                    "rawOutput": { "sessionId": "v2-child-1", "summary": "Initial summary" }
                }),
            );
            update(
                &agent,
                "v2-root-1",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "call-sub-b",
                    "title": "Agent",
                    "status": "completed",
                    "_meta": { "claudeCode": { "toolName": "Agent" } },
                    "rawInput": { "description": "Truncated child replay", "subagent_type": "Explore" },
                    "rawOutput": { "sessionId": "v2-child-overflow" }
                }),
            );
            update(&agent, "v2-root-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));

            // First lazy load: v2 session/resume replies FIRST, then streams child
            // frames asynchronously, then ends with `replay_complete`.
            let resume1 = agent.next_line();
            assert_eq!(resume1["method"], "session/resume");
            assert_eq!(resume1["params"]["sessionId"], "v2-child-1");
            assert_eq!(resume1["params"]["replayFrom"]["type"], "start");
            reply(&agent, &resume1, json!({ "sessionId": "v2-child-1" }));
            // Delay frames slightly so the RPC response is guaranteed processed first.
            std::thread::sleep(Duration::from_millis(40));
            update(
                &agent,
                "v2-child-1",
                json!({ "sessionUpdate": "user_message", "messageId": "cu-1", "content": [{ "type": "text", "text": "Inspect protocol" }] }),
            );
            update(
                &agent,
                "v2-child-1",
                json!({ "sessionUpdate": "agent_thought_chunk", "messageId": "ct-1", "content": { "type": "text", "text": "Checking v2 framing" } }),
            );
            // Suppressed TodoWrite + sparse completion update + tool_call_content_chunk
            // must NOT resurrect a raw tool card inside the child history.
            update(
                &agent,
                "v2-child-1",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "child-todo-1",
                    "title": "TodoWrite",
                    "status": "in_progress",
                    "_meta": { "claudeCode": { "toolName": "TodoWrite" } },
                    "rawInput": { "todos": [{ "content": "Child step 1", "status": "completed", "priority": "high" }] }
                }),
            );
            update(
                &agent,
                "v2-child-1",
                json!({ "sessionUpdate": "tool_call_update", "toolCallId": "child-todo-1", "status": "completed" }),
            );
            update(
                &agent,
                "v2-child-1",
                json!({
                    "sessionUpdate": "tool_call_content_chunk",
                    "toolCallId": "child-todo-1",
                    "content": { "type": "content", "content": { "type": "text", "text": "suppressed chunk" } }
                }),
            );
            // Child TaskCreate + TaskUpdate inside replay.
            update(
                &agent,
                "v2-child-1",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "child-tc-1",
                    "title": "TaskCreate",
                    "status": "completed",
                    "_meta": { "claudeCode": { "toolName": "TaskCreate" } },
                    "rawInput": { "subject": "Child task item" },
                    "rawOutput": { "taskId": "ctask-1" }
                }),
            );
            update(
                &agent,
                "v2-child-1",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "child-tu-1",
                    "title": "TaskUpdate",
                    "status": "completed",
                    "_meta": { "claudeCode": { "toolName": "TaskUpdate" } },
                    "rawInput": { "taskId": "ctask-1", "status": "completed" }
                }),
            );
            // Normal child tool call + content chunk.
            update(
                &agent,
                "v2-child-1",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "child-read-1",
                    "title": "Read file",
                    "kind": "read",
                    "status": "in_progress"
                }),
            );
            update(
                &agent,
                "v2-child-1",
                json!({
                    "sessionUpdate": "tool_call_content_chunk",
                    "toolCallId": "child-read-1",
                    "content": { "type": "content", "content": { "type": "text", "text": "line 1\n" } }
                }),
            );
            update(
                &agent,
                "v2-child-1",
                json!({ "sessionUpdate": "agent_message_chunk", "messageId": "ca-1", "content": { "type": "text", "text": "Child v2 replay done" } }),
            );
            update(&agent, "v2-child-1", json!({ "sessionUpdate": "replay_complete" }));
            let close1 = agent.next_line();
            assert_eq!(close1["method"], "session/close");
            assert_eq!(close1["params"]["sessionId"], "v2-child-1");
            reply(&agent, &close1, json!({}));

            // Second lazy load: exceeds MAX_SUBAGENT_HISTORY_ITEMS; must bound cleanly
            // and still consume `replay_complete` immediately without timing out.
            let resume2 = agent.next_line();
            assert_eq!(resume2["method"], "session/resume");
            assert_eq!(resume2["params"]["sessionId"], "v2-child-overflow");
            reply(&agent, &resume2, json!({ "sessionId": "v2-child-overflow" }));
            for idx in 0..(history::MAX_SUBAGENT_HISTORY_ITEMS + 25) {
                update(
                    &agent,
                    "v2-child-overflow",
                    json!({
                        "sessionUpdate": "agent_message",
                        "messageId": format!("ov-{idx}"),
                        "content": [{ "type": "text", "text": format!("msg {idx}") }]
                    }),
                );
            }
            update(&agent, "v2-child-overflow", json!({ "sessionUpdate": "replay_complete" }));
            let close2 = agent.next_line();
            assert_eq!(close2["method"], "session/close");
            assert_eq!(close2["params"]["sessionId"], "v2-child-overflow");
            reply(&agent, &close2, json!({}));
            agent.stay_connected();
        });

        let mut start = v2_spec(directory.path());
        start.tool_id = "claude_code".into();
        let snap = open(start, io).unwrap();
        prompt(&snap.id, "Start parent").unwrap();
        wait_until_idle(&snap.id, Duration::from_secs(8)).unwrap();

        let page = load_subagent_history(&snap.id, "v2-child-1", Some(0), Some(20)).unwrap();
        assert!(page.error.is_none(), "unexpected error: {:?}", page.error);
        assert!(!page.truncated);
        // Expected items: cu-1 (user), ct-1 (thought), plan:"" (TodoWrite), plan:"tasks" (TaskCreate/Update),
        // child-read-1 (tool), ca-1 (agent) = 6 items, with ZERO raw cards for suppressed tools.
        assert_eq!(page.total_items, 6, "captured items: {:?}", page.items);
        assert!(
            !page.items.iter().any(|item| matches!(item, AcpTimelineItem::Tool(t) if matches!(t.call_id.as_str(), "child-todo-1" | "child-tc-1" | "child-tu-1"))),
            "suppressed tools & sparse updates/chunks must not reappear in child history"
        );
        assert!(page.items.iter().any(|item| matches!(item, AcpTimelineItem::Message(m) if m.role == "agent" && m.text.contains("Child v2 replay done"))));
        assert!(page.items.iter().any(|item| matches!(item, AcpTimelineItem::Plan(p) if p.plan_id == "tasks" && p.entries.len() == 1 && p.entries[0].status == "completed")));
        assert!(page.items.iter().any(|item| matches!(item, AcpTimelineItem::Tool(t) if t.call_id == "child-read-1")));

        // Verify zero leakage into the parent timeline & parent native_session_id untouched.
        let parent_after = snapshot_of(&snap.id);
        assert_eq!(parent_after.native_session_id.as_deref(), Some("v2-root-1"));
        assert!(
            !parent_after.timeline.iter().any(|item| match item {
                AcpTimelineItem::Message(m) => m.subagent.as_deref() == Some("v2-child-1"),
                AcpTimelineItem::Tool(t) => t.subagent.as_deref() == Some("v2-child-1"),
                AcpTimelineItem::Plan(p) => p.subagent.as_deref() == Some("v2-child-1"),
                _ => false,
            }),
            "v2 child replay frames must not leak into parent timeline"
        );
        let child_card = parent_after
            .timeline
            .iter()
            .find_map(|item| match item {
                AcpTimelineItem::Subagent(s) if s.session_id == "v2-child-1" => Some(s),
                _ => None,
            })
            .expect("child subagent card present");
        assert_eq!(child_card.load_state.as_deref(), Some("loaded"));
        assert_eq!(child_card.summary, "Child v2 replay done");

        // Second child hits MAX_SUBAGENT_HISTORY_ITEMS bound and still completes promptly.
        let started = Instant::now();
        let overflow = load_subagent_history(&snap.id, "v2-child-overflow", Some(0), Some(10)).unwrap();
        assert!(started.elapsed() < Duration::from_secs(3), "truncated replay must wake on replay_complete");
        assert!(overflow.error.is_none());
        assert!(overflow.truncated);
        assert_eq!(overflow.total_items, history::MAX_SUBAGENT_HISTORY_ITEMS);
        let parent_final = snapshot_of(&snap.id);
        assert!(
            !parent_final.timeline.iter().any(|item| matches!(item, AcpTimelineItem::Message(m) if m.subagent.as_deref() == Some("v2-child-overflow"))),
            "overflow child frames must not leak into parent timeline"
        );

        close(&snap.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn plan_tasks_and_suppressed_tool_chunks_are_scoped_per_subagent() {
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            let init = agent.next_line();
            reply(
                &agent,
                &init,
                json!({
                    "protocolVersion": 2,
                    "info": { "name": "claude-agent-acp", "title": "Claude Code", "version": "0.112.0" },
                    "capabilities": { "session": {} }
                }),
            );
            let created = agent.next_line();
            reply(&agent, &created, json!({ "sessionId": "sc-root-1" }));

            let p1 = agent.next_line();
            reply(&agent, &p1, json!({ "messageId": "u-sc-1" }));

            // Root creates a task and registers a provisional subagent -> migrated to real id.
            update(
                &agent,
                "sc-root-1",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "shared-call-1",
                    "title": "TaskCreate",
                    "status": "completed",
                    "_meta": { "claudeCode": { "toolName": "TaskCreate" } },
                    "rawInput": { "subject": "Root task A" },
                    "rawOutput": { "taskId": "t-1" }
                }),
            );
            // v2 tool_call_content_chunk for suppressed root tool must NOT resurrect a raw tool card.
            update(
                &agent,
                "sc-root-1",
                json!({
                    "sessionUpdate": "tool_call_content_chunk",
                    "toolCallId": "shared-call-1",
                    "content": { "type": "content", "content": { "type": "text", "text": "must be ignored" } }
                }),
            );
            // Provisional subagent call without sessionId, then completion with sessionId="sc-child-1".
            update(
                &agent,
                "sc-root-1",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "prov-call-9",
                    "title": "Agent",
                    "status": "in_progress",
                    "_meta": { "claudeCode": { "toolName": "Agent" } },
                    "rawInput": { "description": "Child worker", "subagent_type": "Explore" }
                }),
            );
            update(
                &agent,
                "sc-root-1",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "prov-call-9",
                    "status": "completed",
                    "rawOutput": { "sessionId": "sc-child-1" }
                }),
            );
            // Stale provisional call_id must no longer be routed as Scope::Child.
            update(
                &agent,
                "prov-call-9",
                json!({ "sessionUpdate": "agent_message", "messageId": "stale-msg", "content": [{ "type": "text", "text": "should be ignored as foreign" }] }),
            );
            // Child creates its OWN task with the SAME taskId ("t-1") and uses the SAME toolCallId ("shared-call-1")
            // for a regular non-suppressed tool call.
            update(
                &agent,
                "sc-child-1",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "child-tc-1",
                    "title": "TaskCreate",
                    "status": "completed",
                    "_meta": { "claudeCode": { "toolName": "TaskCreate" } },
                    "rawInput": { "subject": "Child task B" },
                    "rawOutput": { "taskId": "t-1" }
                }),
            );
            update(
                &agent,
                "sc-child-1",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "shared-call-1",
                    "title": "Read child file",
                    "kind": "read",
                    "status": "in_progress"
                }),
            );
            update(
                &agent,
                "sc-child-1",
                json!({
                    "sessionUpdate": "tool_call_content_chunk",
                    "toolCallId": "shared-call-1",
                    "content": { "type": "content", "content": { "type": "text", "text": "child tool output" } }
                }),
            );
            update(&agent, "sc-root-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
            agent.stay_connected();
        });

        let mut start = v2_spec(directory.path());
        start.tool_id = "claude_code".into();
        let snap = open(start, io).unwrap();
        prompt(&snap.id, "Test scoping").unwrap();
        wait_until_idle(&snap.id, Duration::from_secs(8)).unwrap();

        let after = snapshot_of(&snap.id);
        // Root plan contains ONLY "Root task A", untouched by child's same taskId "t-1".
        assert_eq!(after.plan.len(), 1);
        assert_eq!(after.plan[0].content, "Root task A");
        let child_plan = after
            .timeline
            .iter()
            .find_map(|item| match item {
                AcpTimelineItem::Plan(p) if p.subagent.as_deref() == Some("sc-child-1") && p.plan_id == "tasks" => Some(p),
                _ => None,
            })
            .expect("child plan isolated under sc-child-1");
        assert_eq!(child_plan.entries.len(), 1);
        assert_eq!(child_plan.entries[0].content, "Child task B");

        // Root suppressed `shared-call-1` has NO raw tool card even after tool_call_content_chunk,
        // while child's same-named `shared-call-1` tool call + chunk is preserved!
        assert!(
            !after.timeline.iter().any(|item| matches!(item, AcpTimelineItem::Tool(t) if t.subagent.is_none() && t.call_id == "shared-call-1")),
            "root suppressed tool must not be resurrected by tool_call_content_chunk"
        );
        let child_tool = after
            .timeline
            .iter()
            .find_map(|item| match item {
                AcpTimelineItem::Tool(t) if t.subagent.as_deref() == Some("sc-child-1") && t.call_id == "shared-call-1" => Some(t),
                _ => None,
            })
            .expect("child tool call with same call_id must remain unaffected by root suppression");
        assert!(
            child_tool.content.iter().any(|c| matches!(c, timeline::AcpToolContent::Text { text, .. } if text.contains("child tool output"))),
            "child tool content chunk must append cleanly"
        );

        // Stale provisional call_id was removed from `self.children` and ignored as foreign.
        assert!(
            !after.timeline.iter().any(|item| matches!(item, AcpTimelineItem::Message(m) if m.id == "stale-msg")),
            "stale provisional call_id must not remain registered in self.children"
        );

        close(&snap.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn acp_close_cascade_closes_bound_companion_terminals() {
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            let init = agent.next_line();
            reply(
                &agent,
                &init,
                json!({
                    "protocolVersion": 2,
                    "info": { "name": "test-agent", "title": "Test", "version": "1.0.0" },
                    "capabilities": { "session": {} }
                }),
            );
            let created = agent.next_line();
            assert_eq!(created["method"], "session/new");
            reply(&agent, &created, json!({ "sessionId": "acp-companion-owner" }));
            agent.stay_connected();
        });

        let snap = open(v2_spec(directory.path()), io).unwrap();
        struct OwnerCleanup(String);
        impl Drop for OwnerCleanup {
            fn drop(&mut self) {
                let _ = crate::session_host::close_for_owner(&self.0);
            }
        }
        let _cleanup = OwnerCleanup(snap.id.clone());

        let companion = crate::session_host::open_companion(&snap.id, directory.path()).unwrap();
        assert_eq!(crate::session_host::list_companions(&snap.id).len(), 1);
        assert!(crate::session_host::is_companion(&companion.id));

        // Closing via acp::close (the shared path used by desktop acp_close,
        // workbench_restore::close_conversation, and mobile_remote RpcRequest::AcpClose)
        // must reclaim all companion PTYs bound to this ACP session.
        close(&snap.id).unwrap();
        assert!(crate::session_host::list_companions(&snap.id).is_empty());
        assert!(crate::session_host::local_directory(&companion.id).is_err());
        worker.join().unwrap();
    }

    #[test]
    fn native_subagent_update_and_provisional_adapter_projection_reconcile_without_duplicate_cards() {
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            let init = agent.next_line();
            reply(
                &agent,
                &init,
                json!({
                    "protocolVersion": 2,
                    "info": { "name": "claude-agent-acp", "title": "Claude Code", "version": "0.112.0" },
                    "capabilities": { "session": {} }
                }),
            );
            let created = agent.next_line();
            reply(&agent, &created, json!({ "sessionId": "dedup-root-1" }));

            let p1 = agent.next_line();
            reply(&agent, &p1, json!({ "messageId": "u-dedup-1" }));

            // Case 1: Provisional Agent tool_call arrives BEFORE native subagent_update,
            // and the follow-up tool_call_update completes without repeating sessionId.
            update(
                &agent,
                "dedup-root-1",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "prov-call-a",
                    "title": "Agent",
                    "status": "in_progress",
                    "_meta": { "claudeCode": { "toolName": "Agent" } },
                    "rawInput": {
                        "description": "Audit lock release",
                        "subagent_type": "Explore",
                        "model": "claude-sonnet-4-6"
                    }
                }),
            );
            update(
                &agent,
                "dedup-root-1",
                json!({
                    "sessionUpdate": "subagent_update",
                    "sessionId": "native-sub-a",
                    "title": "Audit lock release",
                    "state": "running"
                }),
            );
            update(
                &agent,
                "dedup-root-1",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "prov-call-a",
                    "status": "completed",
                    "rawOutput": { "summary": "Lock release verified" }
                }),
            );

            // Case 2: Native subagent_update arrives BEFORE provisional Agent tool_call.
            update(
                &agent,
                "dedup-root-1",
                json!({
                    "sessionUpdate": "subagent_update",
                    "sessionId": "native-sub-b",
                    "title": "Check cursor scope",
                    "state": "running"
                }),
            );
            update(
                &agent,
                "dedup-root-1",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "prov-call-b",
                    "title": "Agent",
                    "status": "in_progress",
                    "_meta": { "claudeCode": { "toolName": "Agent" } },
                    "rawInput": {
                        "description": "Check cursor scope",
                        "subagent_type": "Explore"
                    }
                }),
            );

            // Case 3: Distinct concurrent subagent in the same turn stays separate.
            update(
                &agent,
                "dedup-root-1",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "prov-call-c",
                    "title": "Agent",
                    "status": "in_progress",
                    "_meta": { "claudeCode": { "toolName": "Agent" } },
                    "rawInput": {
                        "description": "Inspect unrelated module",
                        "subagent_type": "Explore"
                    }
                }),
            );

            update(&agent, "dedup-root-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
            let close_req = agent.next_line();
            assert_eq!(close_req["method"], "session/close");
            reply(&agent, &close_req, json!({}));
        });

        let mut start = v2_spec(directory.path());
        start.tool_id = "claude_code".into();
        let snap = open(start, io).unwrap();
        prompt(&snap.id, "Run parallel subagents").unwrap();
        wait_until_idle(&snap.id, Duration::from_secs(8)).unwrap();

        let after = snapshot_of(&snap.id);
        let subagents: Vec<&AcpSubagent> = after
            .timeline
            .iter()
            .filter_map(|item| match item {
                AcpTimelineItem::Subagent(s) => Some(s),
                _ => None,
            })
            .collect();
        let ids: Vec<&str> = subagents.iter().map(|s| s.session_id.as_str()).collect();
        assert_eq!(ids, vec!["native-sub-a", "native-sub-b", "prov-call-c"], "must reconcile without duplicates: {subagents:?}");
        let sub_a = subagents.iter().find(|s| s.session_id == "native-sub-a").unwrap();
        assert_eq!(sub_a.agent_type.as_deref(), Some("Explore"));
        assert_eq!(sub_a.model.as_deref(), Some("claude-sonnet-4-6"));
        assert_eq!(sub_a.summary, "Lock release verified");
        let sub_b = subagents.iter().find(|s| s.session_id == "native-sub-b").unwrap();
        assert_eq!(sub_b.agent_type.as_deref(), Some("Explore"));

        // Replaying the live incremental AcpEvent stream must also leave zero ghost provisional cards.
        let mut live_items: HashMap<String, AcpTimelineItem> = HashMap::new();
        for ev in events_of(&snap.id) {
            match ev.update {
                AcpUpdate::Snapshot { snapshot } => {
                    live_items.clear();
                    for item in snapshot.timeline {
                        live_items.insert(item.id().to_owned(), item);
                    }
                }
                AcpUpdate::Item { item } => {
                    live_items.insert(item.id().to_owned(), item);
                }
                _ => {}
            }
        }
        assert!(!live_items.contains_key("subagent:prov-call-a"), "provisional card must be removed from live stream");
        assert!(!live_items.contains_key("subagent:prov-call-b"), "matched provisional card must never enter live stream");
        assert!(live_items.contains_key("subagent:native-sub-a"));
        assert!(live_items.contains_key("subagent:native-sub-b"));
        assert!(live_items.contains_key("subagent:prov-call-c"));

        close(&snap.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn subagent_reconciliation_rejects_conflicting_descriptions_and_prefers_unique_active_same_role() {
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            let init = agent.next_line();
            reply(
                &agent,
                &init,
                json!({
                    "protocolVersion": 2,
                    "info": { "name": "antigravity-acp", "title": "Antigravity", "version": "1.5.31" },
                    "capabilities": { "session": {} }
                }),
            );
            let created = agent.next_line();
            reply(&agent, &created, json!({ "sessionId": "role-dedup-root" }));

            let p1 = agent.next_line();
            reply(&agent, &p1, json!({ "messageId": "u-role-1" }));

            // --- Scenario 1: Concurrent same role ("Explorer") with shared generic title
            // ("Explorer") and different descriptions ("Audit auth" vs "Audit billing"). ---
            update(
                &agent,
                "role-dedup-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "prov-auth",
                    "title": "Run invoke_subagent",
                    "status": "in_progress",
                    "rawInput": {
                        "Role": "Explorer",
                        "TypeName": "researcher",
                        "Prompt": "Audit auth"
                    }
                }),
            );
            update(
                &agent,
                "role-dedup-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "prov-billing",
                    "title": "Run invoke_subagent",
                    "status": "in_progress",
                    "rawInput": {
                        "Role": "Explorer",
                        "TypeName": "researcher",
                        "Prompt": "Audit billing"
                    }
                }),
            );
            // Native update for billing shares generic title "Explorer" + role "Explorer",
            // with description "Audit billing" -> MUST reconcile ONLY with prov-billing,
            // never with prov-auth!
            update(
                &agent,
                "role-dedup-root",
                json!({
                    "sessionUpdate": "subagent_update",
                    "sessionId": "native-billing",
                    "title": "Explorer",
                    "role": "Explorer",
                    "description": "Audit billing",
                    "state": "running"
                }),
            );
            // Native update with same role "Explorer" and specific title "Inspect storage"
            // (no description) vs remaining active prov-auth ("Audit auth") -> cross
            // title/description disjointness MUST reject merging!
            update(
                &agent,
                "role-dedup-root",
                json!({
                    "sessionUpdate": "subagent_update",
                    "sessionId": "native-storage",
                    "title": "Inspect storage",
                    "role": "Explorer",
                    "state": "running"
                }),
            );

            // --- Scenario 2: Same turn, first same-role subagent completes, then a second
            // same-role subagent starts (provisional before native). ---
            update(
                &agent,
                "role-dedup-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "prov-auditor-done",
                    "title": "Run invoke_subagent",
                    "status": "in_progress",
                    "rawInput": { "Role": "Auditor" }
                }),
            );
            update(
                &agent,
                "role-dedup-root",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "prov-auditor-done",
                    "status": "completed",
                    "rawOutput": { "summary": "First audit done" }
                }),
            );
            update(
                &agent,
                "role-dedup-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "prov-auditor-active",
                    "title": "Run invoke_subagent",
                    "status": "in_progress",
                    "rawInput": { "Role": "Auditor" }
                }),
            );
            update(
                &agent,
                "role-dedup-root",
                json!({
                    "sessionUpdate": "subagent_update",
                    "sessionId": "native-auditor-2",
                    "role": "Auditor",
                    "state": "running"
                }),
            );

            // --- Scenario 3: Same turn, first same-role subagent completes, then a second
            // same-role subagent's native update arrives BEFORE its provisional tool_call. ---
            update(
                &agent,
                "role-dedup-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "prov-reviewer-done",
                    "title": "Run invoke_subagent",
                    "status": "completed",
                    "rawInput": { "Role": "Reviewer" },
                    "rawOutput": { "summary": "First review done" }
                }),
            );
            update(
                &agent,
                "role-dedup-root",
                json!({
                    "sessionUpdate": "subagent_update",
                    "sessionId": "native-reviewer-2",
                    "role": "Reviewer",
                    "state": "running"
                }),
            );
            update(
                &agent,
                "role-dedup-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "prov-reviewer-2",
                    "title": "Run invoke_subagent",
                    "status": "in_progress",
                    "rawInput": { "Role": "Reviewer" }
                }),
            );

            // --- Scenario 4: Two concurrent identical weak-only active candidates must NOT
            // guess when an ambiguous weak-only native update arrives. ---
            update(
                &agent,
                "role-dedup-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "prov-ambig-1",
                    "title": "Run invoke_subagent",
                    "status": "in_progress",
                    "rawInput": { "Role": "Worker" }
                }),
            );
            update(
                &agent,
                "role-dedup-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "prov-ambig-2",
                    "title": "Run invoke_subagent",
                    "status": "in_progress",
                    "rawInput": { "Role": "Worker" }
                }),
            );
            update(
                &agent,
                "role-dedup-root",
                json!({
                    "sessionUpdate": "subagent_update",
                    "sessionId": "native-ambig-x",
                    "role": "Worker",
                    "state": "running"
                }),
            );

            update(&agent, "role-dedup-root", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
            let close_req = agent.next_line();
            assert_eq!(close_req["method"], "session/close");
            reply(&agent, &close_req, json!({}));
        });

        let mut start = v2_spec(directory.path());
        start.tool_id = "antigravity".into();
        let snap = open(start, io).unwrap();
        prompt(&snap.id, "Test concurrent same-role subagent reconciliation").unwrap();
        wait_until_idle(&snap.id, Duration::from_secs(8)).unwrap();

        let after = snapshot_of(&snap.id);
        let subagents: Vec<&AcpSubagent> = after
            .timeline
            .iter()
            .filter_map(|item| match item {
                AcpTimelineItem::Subagent(s) => Some(s),
                _ => None,
            })
            .collect();
        let ids: Vec<&str> = subagents.iter().map(|s| s.session_id.as_str()).collect();

        // Scenario 1 assertions: prov-billing merged into native-billing; prov-auth & native-storage kept separate.
        assert!(ids.contains(&"prov-auth"), "prov-auth must not be overwritten: {ids:?}");
        assert!(ids.contains(&"native-billing"), "native-billing must exist: {ids:?}");
        assert!(!ids.contains(&"prov-billing"), "prov-billing must be reconciled into native-billing: {ids:?}");
        assert!(ids.contains(&"native-storage"), "native-storage must stay separate from prov-auth: {ids:?}");
        let auth = subagents.iter().find(|s| s.session_id == "prov-auth").unwrap();
        assert_eq!(auth.description.as_deref(), Some("Audit auth"));
        let billing = subagents.iter().find(|s| s.session_id == "native-billing").unwrap();
        assert_eq!(billing.description.as_deref(), Some("Audit billing"));

        // Scenario 2 assertions: completed prov-auditor-done preserved; active prov-auditor-active merged into native-auditor-2.
        assert!(ids.contains(&"prov-auditor-done"), "completed earlier same-role subagent must not be deleted: {ids:?}");
        assert!(ids.contains(&"native-auditor-2"), "active second same-role subagent must exist: {ids:?}");
        assert!(!ids.contains(&"prov-auditor-active"), "active provisional subagent must reconcile into native-auditor-2: {ids:?}");

        // Scenario 3 assertions: completed prov-reviewer-done preserved; prov-reviewer-2 merged into active native-reviewer-2.
        assert!(ids.contains(&"prov-reviewer-done"), "completed earlier reviewer must not be overwritten: {ids:?}");
        assert!(ids.contains(&"native-reviewer-2"), "active second reviewer must exist: {ids:?}");
        assert!(!ids.contains(&"prov-reviewer-2"), "provisional second reviewer must merge into active native-reviewer-2: {ids:?}");

        // Scenario 4 assertions: ambiguous weak-only candidates must not be blindly merged.
        assert!(ids.contains(&"prov-ambig-1"), "ambiguous candidate 1 preserved: {ids:?}");
        assert!(ids.contains(&"prov-ambig-2"), "ambiguous candidate 2 preserved: {ids:?}");
        assert!(ids.contains(&"native-ambig-x"), "ambiguous native card kept separate: {ids:?}");

        close(&snap.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn close_protocol_marks_closed_before_waiting_so_fast_exit_never_reports_exited() {
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            let init = agent.next_line();
            reply(
                &agent,
                &init,
                json!({
                    "protocolVersion": 2,
                    "info": { "name": "fast-exit-agent", "title": "FastExit", "version": "1.0.0" },
                    "capabilities": { "session": {} }
                }),
            );
            let created = agent.next_line();
            reply(&agent, &created, json!({ "sessionId": "fast-close-1" }));

            let close_req = agent.next_line();
            assert_eq!(close_req["method"], "session/close");
            // Agent immediately closes its stdout pipe upon seeing session/close
            // without even waiting, racing `read_stdout -> exited(None, "exited")`
            // against `close() -> detach()`.
            drop(agent);
        });

        let snap = open(v2_spec(directory.path()), io).unwrap();
        close(&snap.id).unwrap();
        worker.join().unwrap();

        let emitted = events_of(&snap.id);
        let end_reasons: Vec<&str> = emitted
            .iter()
            .filter_map(|ev| match &ev.update {
                AcpUpdate::Snapshot { snapshot } if !snapshot.end_reason.is_empty() => Some(snapshot.end_reason),
                AcpUpdate::Status { status } if !status.end_reason.is_empty() => Some(status.end_reason),
                _ => None,
            })
            .collect();
        assert!(!end_reasons.is_empty(), "closing must publish a final closed snapshot");
        assert!(
            end_reasons.iter().all(|reason| *reason == "closed"),
            "deliberate close must never emit end_reason=exited: {end_reasons:?}"
        );
    }

    #[test]
    fn merge_tool_identity_preserves_fallback_input_key_without_shadowing() {
        let initial = json!({
            "name": "collabAgentToolCall",
            "title": "collabAgentToolCall",
            "rawInput": { "tool": "wait", "receiverThreadIds": ["t-1"] }
        });
        let identity = Session::extract_tool_identity(&initial);

        // Follow-up uses fallback `input` key without `rawInput`: must merge into `input`
        // and NOT insert a shadowing `rawInput` that hides `agentsStates`.
        let update_with_input = json!({
            "status": "completed",
            "input": { "receiverThreadIds": ["t-1"], "agentsStates": { "t-1": { "status": "completed" } } }
        });
        let merged = Session::merge_tool_identity(&update_with_input, &identity);
        assert!(merged.get("rawInput").is_none(), "must not insert shadowing rawInput: {merged}");
        assert_eq!(merged["input"]["tool"], "wait");
        assert_eq!(merged["input"]["agentsStates"]["t-1"]["status"], "completed");

        // Follow-up with `rawInput: null` and valid `input`: removes null `rawInput` and merges into `input`.
        let update_null_raw = json!({
            "status": "completed",
            "rawInput": null,
            "input": { "receiverThreadIds": ["t-2"] }
        });
        let merged_null = Session::merge_tool_identity(&update_null_raw, &identity);
        assert!(merged_null.get("rawInput").is_none(), "null rawInput should be cleared");
        assert_eq!(merged_null["input"]["tool"], "wait");
        assert_eq!(merged_null["input"]["receiverThreadIds"][0], "t-2");

        // Follow-up with JSON-encoded string `rawInput`: parses and merges identity keys.
        let update_string_raw = json!({
            "status": "completed",
            "rawInput": "{\"receiverThreadIds\":[\"t-3\"]}"
        });
        let merged_str = Session::merge_tool_identity(&update_string_raw, &identity);
        assert_eq!(merged_str["rawInput"]["tool"], "wait");
        assert_eq!(merged_str["rawInput"]["receiverThreadIds"][0], "t-3");
    }

    #[test]
    fn workspace_safe_profile_auto_allows_safe_ops_and_intercepts_risky_and_secrets_in_live_session() {
        let directory = temp_dir();
        std::fs::write(directory.path().join("README.md"), "hello").unwrap();
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            let init = agent.next_line();
            reply(
                &agent,
                &init,
                json!({
                    "protocolVersion": 1,
                    "agentInfo": { "name": "profile-agent", "version": "1.0.0" },
                    "agentCapabilities": {}
                }),
            );
            let created = agent.next_line();
            reply(&agent, &created, json!({ "sessionId": "prof-1" }));

            let prompt_req = agent.next_line();
            assert_eq!(prompt_req["method"], "session/prompt");

            // 1. In-workspace read -> auto-approved by WorkspaceSafe
            agent.send(
                json!({
                    "jsonrpc": "2.0",
                    "id": 201,
                    "method": "session/request_permission",
                    "params": {
                        "sessionId": "prof-1",
                        "toolCall": {
                            "toolCallId": "call-safe-read",
                            "title": "Read README.md",
                            "kind": "read",
                            "rawInput": { "path": "README.md" }
                        },
                        "options": [
                            { "optionId": "allow-1", "name": "Allow once", "kind": "allow_once" },
                            { "optionId": "deny-1", "name": "Deny", "kind": "reject_once" }
                        ]
                    }
                }),
            );
            let read_reply = agent.next_line();
            assert_eq!(read_reply["id"], 201);
            assert_eq!(read_reply["result"]["outcome"]["outcome"], "selected");
            assert_eq!(read_reply["result"]["outcome"]["optionId"], "allow-1");

            // 2. Destructive rm -rf -> MUST intercept & wait for user
            agent.send(
                json!({
                    "jsonrpc": "2.0",
                    "id": 202,
                    "method": "session/request_permission",
                    "params": {
                        "sessionId": "prof-1",
                        "toolCall": {
                            "toolCallId": "call-rm",
                            "title": "rm -rf .",
                            "kind": "execute",
                            "rawInput": { "command": "rm -rf ." }
                        },
                        "options": [
                            { "optionId": "allow-rm", "name": "Allow once", "kind": "allow_once" },
                            { "optionId": "deny-rm", "name": "Deny", "kind": "reject_once" }
                        ]
                    }
                }),
            );
            let rm_reply = agent.next_line();
            assert_eq!(rm_reply["id"], 202);
            assert_eq!(rm_reply["result"]["outcome"]["optionId"], "deny-rm");

            // 3. Prompt Secret even after switching to AutoYolo -> MUST intercept
            agent.send(
                json!({
                    "jsonrpc": "2.0",
                    "id": 203,
                    "method": "session/request_permission",
                    "params": {
                        "sessionId": "prof-1",
                        "toolCall": {
                            "toolCallId": "call-secret",
                            "title": "cliora-secrets-test: read_secret",
                            "kind": "other",
                            "rawInput": { "secretIds": ["00000000-0000-0000-0000-000000000099"] }
                        },
                        "options": [
                            { "optionId": "allow-sec", "name": "Allow once", "kind": "allow_once" },
                            { "optionId": "deny-sec", "name": "Deny", "kind": "reject_once" }
                        ]
                    }
                }),
            );
            let sec_reply = agent.next_line();
            assert_eq!(sec_reply["id"], 203);
            assert_eq!(sec_reply["result"]["outcome"]["optionId"], "deny-sec");

            reply(&agent, &prompt_req, json!({ "stopReason": "end_turn" }));
            drop(agent);
        });

        let mut spec = spec(directory.path());
        spec.command.yolo = Some(crate::adapters::AcpYolo::Client);
        let snap = open(spec, io).unwrap();
        assert_eq!(snap.permission_profile, AcpPermissionProfile::Manual);
        assert!(!snap.permission_profile_locked);

        // Switch to WorkspaceSafe
        let mode = set_permission_profile(&snap.id, AcpPermissionProfile::WorkspaceSafe).unwrap();
        assert_eq!(mode, LaunchMode::Normal);
        assert_eq!(permission_profile(&snap.id).unwrap(), AcpPermissionProfile::WorkspaceSafe);

        prompt(&snap.id, "Run checks").unwrap();

        // Wait for destructive rm -rf to become pending (proves call-safe-read was auto-allowed and call-rm intercepted)
        let pending_rm = wait_for(
            || {
                let s = snapshot(&snap.id).unwrap();
                s.timeline.iter().find_map(|item| match item {
                    AcpTimelineItem::Tool(call) if call.call_id == "call-rm" && call.permission.is_some() => {
                        call.permission.as_ref().map(|p| p.request_id.clone())
                    }
                    _ => None,
                })
            },
            "destructive rm -rf must wait for explicit approval",
        );

        // Verify call-safe-read carries transparent auto_allowed basis & profile_allowed notice
        let mid_snap = snapshot(&snap.id).unwrap();
        let read_call = mid_snap
            .timeline
            .iter()
            .find_map(|item| match item {
                AcpTimelineItem::Tool(call) if call.call_id == "call-safe-read" => Some(call),
                _ => None,
            })
            .expect("call-safe-read present");
        let basis = read_call.auto_allowed.as_ref().expect("auto_allowed basis attached");
        assert_eq!(basis.profile, AcpPermissionProfile::WorkspaceSafe);
        assert_eq!(basis.reason_code, "workspace_read");
        assert!(mid_snap.timeline.iter().any(|item| matches!(
            item,
            AcpTimelineItem::Notice(n) if n.code == "profile_allowed" && n.profile.as_ref().is_some_and(|p| p.reason_code == "workspace_read")
        )));

        // Switch to AutoYolo before answering rm so the next secret call runs under AutoYolo
        let yolo_mode = set_permission_profile(&snap.id, AcpPermissionProfile::AutoYolo).unwrap();
        assert_eq!(yolo_mode, LaunchMode::Yolo);
        respond_permission(&snap.id, &pending_rm, Some("deny-rm")).unwrap();

        // Prompt Secret must STILL block in AutoYolo
        let pending_sec = wait_for(
            || {
                let s = snapshot(&snap.id).unwrap();
                s.timeline.iter().find_map(|item| match item {
                    AcpTimelineItem::Tool(call) if call.call_id == "call-secret" && call.permission.is_some() => {
                        call.permission.as_ref().map(|p| p.request_id.clone())
                    }
                    _ => None,
                })
            },
            "prompt secret must remain intercepted even in AutoYolo",
        );
        respond_permission(&snap.id, &pending_sec, Some("deny-sec")).unwrap();

        wait_for(
            || {
                let s = snapshot(&snap.id).unwrap();
                (s.state == "ready" || s.state == "closed").then_some(())
            },
            "turn finishes cleanly",
        );
        close(&snap.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn antigravity_async_subagent_lifecycle_stays_running_until_return_or_force_cancel() {
        let fixture: Value = serde_json::from_str(include_str!("../../../tests/fixtures/acp/antigravity-v1.json")).unwrap();
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let fx = fixture.clone();
        let worker = std::thread::spawn(move || {
            let init = agent.next_line();
            reply(&agent, &init, fx["initializeResult"].clone());
            let created = agent.next_line();
            reply(&agent, &created, json!({ "sessionId": "agy-async-root" }));

            // Turn 1: launch 2 async background subagents + send follow-up message.
            let p1 = agent.next_line();
            assert_eq!(p1["method"], "session/prompt");
            update(&agent, "agy-async-root", fx["invokeSubagentAsyncStart"].clone());
            update(&agent, "agy-async-root", fx["invokeSubagentAsyncReceipt"].clone());
            // Trailing sparse completion update on the async invoke_subagent call must NOT flip subagent to idle.
            update(
                &agent,
                "agy-async-root",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": fx["invokeSubagentAsyncReceipt"]["toolCallId"].clone(),
                    "status": "completed"
                }),
            );
            update(&agent, "agy-async-root", fx["invokeSubagentAsyncSecond"].clone());
            // Trailing sparse completion update on structural receipt call must also keep running.
            update(
                &agent,
                "agy-async-root",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": fx["invokeSubagentAsyncSecond"]["toolCallId"].clone(),
                    "status": "completed"
                }),
            );
            update(&agent, "agy-async-root", fx["sendMessageKeepAlive"].clone());
            // send_message completion with rawOutput {"status":"completed"} must NOT flip subagent to idle.
            update(
                &agent,
                "agy-async-root",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-async-send-1",
                    "status": "completed",
                    "rawOutput": { "status": "completed" }
                }),
            );
            // Sparse follow-up completion on send_message must NOT flip subagent to idle.
            update(
                &agent,
                "agy-async-root",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-async-send-1",
                    "status": "completed"
                }),
            );
            reply(&agent, &p1, json!({ "stopReason": "end_turn" }));

            // Turn 2: subagent 99 returns via <SYSTEM_MESSAGE>, unrelated sender ignored,
            // then force-cancel notice settles only still-running subagent 100.
            let p2 = agent.next_line();
            assert_eq!(p2["method"], "session/prompt");
            update(&agent, "agy-async-root", fx["subagentReturnMessage"].clone());
            update(&agent, "agy-async-root", fx["unrelatedParentMessage"].clone());
            update(&agent, "agy-async-root", fx["forceCancelNotice"].clone());
            reply(&agent, &p2, json!({ "stopReason": "end_turn" }));

            // Turn 3: launch two more async subagents and kill via manage_subagents ConversationIds & kill_all.
            let p3 = agent.next_line();
            assert_eq!(p3["method"], "session/prompt");
            update(
                &agent,
                "agy-async-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "agy-async-call-3",
                    "title": "Run invoke_subagent",
                    "status": "completed",
                    "rawInput": { "Role": "Worker C" },
                    "rawOutput": { "conversationId": "agy-bg-kill-1", "logAbsoluteUri": "file:///tmp/k1.log" }
                }),
            );
            update(
                &agent,
                "agy-async-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "agy-async-call-4",
                    "title": "Run invoke_subagent",
                    "status": "completed",
                    "rawInput": { "Role": "Worker D" },
                    "rawOutput": { "conversationId": "agy-bg-kill-2", "logAbsoluteUri": "file:///tmp/k2.log" }
                }),
            );
            update(
                &agent,
                "agy-async-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "agy-async-call-5",
                    "title": "Run invoke_subagent",
                    "status": "completed",
                    "rawInput": { "Role": "Worker E" },
                    "rawOutput": { "conversationId": "agy-bg-kill-3", "logAbsoluteUri": "file:///tmp/k3.log" }
                }),
            );
            update(
                &agent,
                "agy-async-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "agy-manage-kill-list",
                    "title": "Run manage_subagents",
                    "status": "completed",
                    "rawInput": { "Action": "kill", "ConversationIds": ["agy-bg-kill-1", "agy-bg-kill-2"] }
                }),
            );
            update(
                &agent,
                "agy-async-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "agy-manage-kill-all",
                    "title": "Run manage_subagents",
                    "status": "completed",
                    "rawInput": { "Action": "kill_all" }
                }),
            );
            reply(&agent, &p3, json!({ "stopReason": "end_turn" }));

            agent.stay_connected();
        });

        let mut start = spec(directory.path());
        start.tool_id = "antigravity".into();
        let snap = open(start, io).unwrap();

        prompt(&snap.id, "Delegate async audits").unwrap();
        wait_until_idle(&snap.id, Duration::from_secs(8)).unwrap();
        let after_launch = snapshot_of(&snap.id);
        let subs_after_launch: Vec<&AcpSubagent> = after_launch
            .timeline
            .iter()
            .filter_map(|item| match item {
                AcpTimelineItem::Subagent(s) => Some(s),
                _ => None,
            })
            .collect();
        assert_eq!(subs_after_launch.len(), 2);
        let sub99 = subs_after_launch.iter().find(|s| s.session_id == "agy-async-conv-99").expect("sub 99");
        let sub100 = subs_after_launch.iter().find(|s| s.session_id == "agy-async-conv-100").expect("sub 100");
        assert_eq!(sub99.state.as_deref(), Some("running"), "async launch + send_message must stay running");
        assert!(!sub99.summary.contains("Created the following subagent"), "receipt must not pollute summary");
        assert!(
            sub99.summary.is_empty(),
            "send_message rawInput.Message must not pollute running subagent summary: {:?}",
            sub99.summary
        );
        assert_eq!(sub100.state.as_deref(), Some("running"), "structural async receipt must stay running");
        assert!(sub100.summary.is_empty(), "structural async receipt must have empty summary");

        prompt(&snap.id, "Await return and cancel").unwrap();
        wait_until_idle(&snap.id, Duration::from_secs(8)).unwrap();
        let after_settle = snapshot_of(&snap.id);
        let subs_after_settle: Vec<&AcpSubagent> = after_settle
            .timeline
            .iter()
            .filter_map(|item| match item {
                AcpTimelineItem::Subagent(s) => Some(s),
                _ => None,
            })
            .collect();
        assert_eq!(
            subs_after_settle.len(),
            2,
            "unrelated parent sender in SYSTEM_MESSAGE must not create a phantom subagent"
        );
        let sub99 = subs_after_settle.iter().find(|s| s.session_id == "agy-async-conv-99").expect("sub 99");
        let sub100 = subs_after_settle.iter().find(|s| s.session_id == "agy-async-conv-100").expect("sub 100");
        assert_eq!(
            sub99.state.as_deref(),
            Some("completed"),
            "return message marks subagent completed and force-cancel does not overwrite completed subagent"
        );
        assert!(sub99.summary.contains("Audited all contrast tokens"));
        assert_eq!(
            sub100.state.as_deref(),
            Some("cancelled"),
            "force-cancel notice settles still-active subagent to cancelled"
        );

        prompt(&snap.id, "Kill batch and kill all").unwrap();
        wait_until_idle(&snap.id, Duration::from_secs(8)).unwrap();
        let after_kill = snapshot_of(&snap.id);
        for sid in ["agy-bg-kill-1", "agy-bg-kill-2", "agy-bg-kill-3"] {
            let sub = after_kill
                .timeline
                .iter()
                .find_map(|item| match item {
                    AcpTimelineItem::Subagent(s) if s.session_id == sid => Some(s),
                    _ => None,
                })
                .unwrap_or_else(|| panic!("missing subagent {sid}"));
            assert_eq!(sub.state.as_deref(), Some("cancelled"), "{sid} should be cancelled");
        }
        // Previously completed sub99 remains completed even after kill_all.
        let sub99_final = after_kill
            .timeline
            .iter()
            .find_map(|item| match item {
                AcpTimelineItem::Subagent(s) if s.session_id == "agy-async-conv-99" => Some(s),
                _ => None,
            })
            .expect("sub 99 final");
        assert_eq!(sub99_final.state.as_deref(), Some("completed"));

        close(&snap.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn antigravity_parallel_subagents_prevent_ghost_cards_migrate_nested_and_streamed_ids_and_settle() {
        let fixture: Value = serde_json::from_str(include_str!("../../../tests/fixtures/acp/antigravity-v1.json")).unwrap();
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let fx = fixture.clone();
        let worker = std::thread::spawn(move || {
            let init = agent.next_line();
            reply(&agent, &init, fx["initializeResult"].clone());
            let created = agent.next_line();
            reply(&agent, &created, json!({ "sessionId": "agy-par-root" }));

            // Turn 1: launch 3 parallel async subagents via nested rawOutput, streamed
            // tool_call_content_chunk, and content array; send messages to known & unknown targets.
            let p1 = agent.next_line();
            assert_eq!(p1["method"], "session/prompt");
            // 1) Start all 3 provisional cards in arrival order.
            update(&agent, "agy-par-root", fx["invokeSubagentNestedStart"].clone());
            update(&agent, "agy-par-root", fx["invokeSubagentStreamedStart"].clone());
            update(
                &agent,
                "agy-par-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "agy-content-call-3",
                    "title": "Run invoke_subagent",
                    "kind": "other",
                    "status": "in_progress",
                    "rawInput": {
                        "Role": "Content Auditor",
                        "TypeName": "worker",
                        "Prompt": "Verify content-block conversationId migration",
                        "Model": "gemini-2.5-pro",
                        "Workspace": "/workspace/demo"
                    }
                }),
            );
            // 2) Complete them out of order to verify in-place rekey preserves arrival order.
            update(
                &agent,
                "agy-par-root",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-content-call-3",
                    "status": "completed",
                    "content": [{
                        "type": "text",
                        "text": "{\"conversationId\":\"agy-content-conv-3\",\"logAbsoluteUri\":\"file:///tmp/agy-content-conv-3.log\"}"
                    }]
                }),
            );
            update(&agent, "agy-par-root", fx["invokeSubagentStreamedChunk1"].clone());
            update(&agent, "agy-par-root", fx["invokeSubagentStreamedChunk2"].clone());
            update(&agent, "agy-par-root", fx["invokeSubagentStreamedDone"].clone());
            update(&agent, "agy-par-root", fx["invokeSubagentNestedDone"].clone());

            // 3) send_message to known subagent 1 (must NOT pollute summary or flip to idle).
            update(&agent, "agy-par-root", fx["sendMessageCorrectionKnown"].clone());
            // 4) send_message & manage_subagents to unknown target (must NOT create ghost card, must stay suppressed).
            update(&agent, "agy-par-root", fx["sendMessageUnknownTarget"].clone());
            update(
                &agent,
                "agy-par-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "agy-manage-unknown-1",
                    "title": "Run manage_subagents",
                    "kind": "other",
                    "status": "completed",
                    "rawInput": {
                        "Action": "status",
                        "conversationId": "agy-unknown-ghost-999"
                    },
                    "rawOutput": { "state": "running" }
                }),
            );
            reply(&agent, &p1, json!({ "stopReason": "end_turn" }));

            // Turn 2: settle sub 1 via whole user_message, sub 2 via multi-chunk user_message_chunk,
            // sub 3 via force-cancel notice; also verify fast-return race on sub 4.
            let p2 = agent.next_line();
            assert_eq!(p2["method"], "session/prompt");
            update(
                &agent,
                "agy-par-root",
                json!({
                    "sessionUpdate": "user_message",
                    "messageId": "agy-ret-nested-1",
                    "content": [{
                        "type": "text",
                        "text": "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-27T03:20:00Z sender=agy-nested-conv-1 priority=MESSAGE_PRIORITY_HIGH content={\"status\":\"completed\",\"summary\":\"Audited src/acp cleanly\"}\n</SYSTEM_MESSAGE>"
                    }]
                }),
            );
            update(&agent, "agy-par-root", fx["streamedReturnChunk1"].clone());
            update(&agent, "agy-par-root", fx["streamedReturnChunk2"].clone());
            update(&agent, "agy-par-root", fx["forceCancelNotice"].clone());

            // Fast-return race: sub 4 migrates on chunk, settles via return message BEFORE
            // trailing tool_call_update { status: "completed" } arrives.
            update(
                &agent,
                "agy-par-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "agy-fast-call-4",
                    "title": "Run invoke_subagent",
                    "kind": "other",
                    "status": "in_progress",
                    "rawInput": { "Role": "Fast Worker", "Prompt": "Quick check" }
                }),
            );
            update(
                &agent,
                "agy-par-root",
                json!({
                    "sessionUpdate": "tool_call_content_chunk",
                    "toolCallId": "agy-fast-call-4",
                    "content": {
                        "type": "text",
                        "text": "Created the following subagent:\n{\"conversationId\":\"agy-fast-conv-4\"}\nIt will send you a message when it finishes."
                    }
                }),
            );
            update(
                &agent,
                "agy-par-root",
                json!({
                    "sessionUpdate": "user_message",
                    "messageId": "agy-ret-fast-4",
                    "content": [{
                        "type": "text",
                        "text": "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-27T03:21:00Z sender=agy-fast-conv-4 priority=MESSAGE_PRIORITY_HIGH content=Fast check passed\n</SYSTEM_MESSAGE>"
                    }]
                }),
            );
            update(
                &agent,
                "agy-par-root",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-fast-call-4",
                    "status": "completed"
                }),
            );
            reply(&agent, &p2, json!({ "stopReason": "end_turn" }));
            agent.stay_connected();
        });

        let mut start = spec(directory.path());
        start.tool_id = "antigravity".into();
        let snap = open(start, io).unwrap();

        prompt(&snap.id, "Run 3 parallel subagents").unwrap();
        wait_until_idle(&snap.id, Duration::from_secs(8)).unwrap();
        let after_launch = snapshot_of(&snap.id);

        // Zero raw tool cards leaked for suppressed invoke_subagent / send_message / manage_subagents.
        let leaked_tools: Vec<&str> = after_launch
            .timeline
            .iter()
            .filter_map(|item| match item {
                AcpTimelineItem::Tool(t) => Some(t.call_id.as_str()),
                _ => None,
            })
            .collect();
        assert!(leaked_tools.is_empty(), "suppressed subagent tools must not leak raw cards: {leaked_tools:?}");

        let subs_after_launch: Vec<&AcpSubagent> = after_launch
            .timeline
            .iter()
            .filter_map(|item| match item {
                AcpTimelineItem::Subagent(s) => Some(s),
                _ => None,
            })
            .collect();
        let launch_ids: Vec<&str> = subs_after_launch.iter().map(|s| s.session_id.as_str()).collect();
        assert_eq!(
            launch_ids,
            vec!["agy-nested-conv-1", "agy-stream-conv-2", "agy-content-conv-3"],
            "must migrate all 3 in-place preserving arrival order with zero ghost cards"
        );
        for (sub, expected_role) in subs_after_launch
            .iter()
            .zip(["Nested Auditor", "Stream Auditor", "Content Auditor"])
        {
            assert_eq!(sub.role.as_deref(), Some(expected_role));
            assert_eq!(sub.state.as_deref(), Some("running"));
            assert_eq!(sub.reference_session_id.as_deref(), Some(sub.session_id.as_str()));
            assert!(
                sub.summary.is_empty(),
                "running async subagent {} must have empty summary (not polluted by receipt or send_message): {:?}",
                sub.session_id,
                sub.summary
            );
        }

        prompt(&snap.id, "Settle parallel subagents").unwrap();
        wait_until_idle(&snap.id, Duration::from_secs(8)).unwrap();
        let after_settle = snapshot_of(&snap.id);
        let subs_after_settle: Vec<&AcpSubagent> = after_settle
            .timeline
            .iter()
            .filter_map(|item| match item {
                AcpTimelineItem::Subagent(s) => Some(s),
                _ => None,
            })
            .collect();
        assert_eq!(subs_after_settle.len(), 4);

        let sub1 = subs_after_settle.iter().find(|s| s.session_id == "agy-nested-conv-1").unwrap();
        assert_eq!(sub1.state.as_deref(), Some("completed"));
        assert_eq!(sub1.summary, "Audited src/acp cleanly");

        let sub2 = subs_after_settle.iter().find(|s| s.session_id == "agy-stream-conv-2").unwrap();
        assert_eq!(sub2.state.as_deref(), Some("completed"));
        assert_eq!(sub2.summary, "Streamed subagent finished cleanly");

        let sub3 = subs_after_settle.iter().find(|s| s.session_id == "agy-content-conv-3").unwrap();
        assert_eq!(sub3.state.as_deref(), Some("cancelled"));

        let sub4 = subs_after_settle.iter().find(|s| s.session_id == "agy-fast-conv-4").unwrap();
        assert_eq!(
            sub4.state.as_deref(),
            Some("completed"),
            "trailing completed tool_call_update must not regress already-completed subagent back to running"
        );
        assert_eq!(sub4.summary, "Fast check passed");

        close(&snap.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn antigravity_session_load_replay_settles_dangling_subagents_and_preserves_settled_states() {
        let fixture: Value = serde_json::from_str(include_str!("../../../tests/fixtures/acp/antigravity-v1.json")).unwrap();
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let fx = fixture.clone();
        let worker = std::thread::spawn(move || {
            let init = agent.next_line();
            reply(&agent, &init, fx["initializeResult"].clone());
            let load = agent.next_line();
            assert_eq!(load["method"], "session/load");
            assert_eq!(load["params"]["sessionId"], "agy-replay-root");

            // Replayed historical subagent A: launched async, then failed via SYSTEM_MESSAGE.
            update(&agent, "agy-replay-root", fx["invokeSubagentNestedStart"].clone());
            update(&agent, "agy-replay-root", fx["invokeSubagentNestedDone"].clone());
            update(
                &agent,
                "agy-replay-root",
                json!({
                    "sessionUpdate": "user_message",
                    "messageId": "replay-ret-a",
                    "content": [{
                        "type": "text",
                        "text": "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-27T01:00:00Z sender=agy-nested-conv-1 priority=MESSAGE_PRIORITY_HIGH content={\"status\":\"failed\",\"summary\":\"Historical lint failed\"}\n</SYSTEM_MESSAGE>"
                    }]
                }),
            );
            // Replayed historical subagent B: launched async via chunks, no trailing return message in log.
            update(&agent, "agy-replay-root", fx["invokeSubagentStreamedStart"].clone());
            update(&agent, "agy-replay-root", fx["invokeSubagentStreamedChunk1"].clone());
            update(&agent, "agy-replay-root", fx["invokeSubagentStreamedChunk2"].clone());
            update(&agent, "agy-replay-root", fx["invokeSubagentStreamedDone"].clone());
            // Replayed send_message targeting unknown/trimmed session id must create no ghost card.
            update(&agent, "agy-replay-root", fx["sendMessageUnknownTarget"].clone());

            reply(&agent, &load, json!({}));
            agent.stay_connected();
        });

        let mut start = spec(directory.path());
        start.tool_id = "antigravity".into();
        start.resume_native_id = Some("agy-replay-root".into());
        let snap = open(start, io).unwrap();

        let subs: Vec<&AcpSubagent> = snap
            .timeline
            .iter()
            .filter_map(|item| match item {
                AcpTimelineItem::Subagent(s) => Some(s),
                _ => None,
            })
            .collect();
        assert_eq!(subs.len(), 2, "unknown send_message during replay must not create a ghost subagent");
        let sub_a = subs.iter().find(|s| s.session_id == "agy-nested-conv-1").expect("sub A");
        assert_eq!(sub_a.state.as_deref(), Some("failed"));
        assert_eq!(sub_a.summary, "Historical lint failed");

        let sub_b = subs.iter().find(|s| s.session_id == "agy-stream-conv-2").expect("sub B");
        assert_eq!(
            sub_b.state.as_deref(),
            Some("completed"),
            "v1 session/load replay must settle dangling historical running subagents"
        );
        assert_eq!(sub_b.role.as_deref(), Some("Stream Auditor"));

        close(&snap.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn antigravity_empty_payload_completions_in_progress_receipts_and_non_async_chunks() {
        let fixture: Value = serde_json::from_str(include_str!("../../../tests/fixtures/acp/antigravity-v1.json")).unwrap();
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let fx = fixture.clone();
        let worker = std::thread::spawn(move || {
            let init = agent.next_line();
            reply(&agent, &init, fx["initializeResult"].clone());
            let created = agent.next_line();
            reply(&agent, &created, json!({ "sessionId": "agy-edge-root" }));

            let p1 = agent.next_line();
            assert_eq!(p1["method"], "session/prompt");

            // 1) Streamed async receipt followed by trailing `tool_call_update { status: "completed", content: [] }`.
            update(
                &agent,
                "agy-edge-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "agy-ec-1",
                    "title": "Run invoke_subagent",
                    "kind": "other",
                    "status": "in_progress",
                    "rawInput": { "Role": "Empty Content Auditor", "Prompt": "Check empty array completion" }
                }),
            );
            update(
                &agent,
                "agy-edge-root",
                json!({
                    "sessionUpdate": "tool_call_content_chunk",
                    "toolCallId": "agy-ec-1",
                    "content": {
                        "type": "text",
                        "text": "Created the following subagent:\n{\"conversationId\":\"agy-edge-conv-1\",\"logAbsoluteUri\":\"file:///tmp/e1.log\"}\nIt will send you a message when it finishes."
                    }
                }),
            );
            update(
                &agent,
                "agy-edge-root",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-ec-1",
                    "status": "completed",
                    "content": []
                }),
            );

            // 2) Streamed async receipt followed by `tool_call_update { status: "completed", rawOutput: "" }`
            //    and a second trailing `rawOutput: {}` frame.
            update(
                &agent,
                "agy-edge-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "agy-ec-2",
                    "title": "Run invoke_subagent",
                    "kind": "other",
                    "status": "in_progress",
                    "rawInput": { "Role": "Empty Output Auditor", "Prompt": "Check empty string/object completion" }
                }),
            );
            update(
                &agent,
                "agy-edge-root",
                json!({
                    "sessionUpdate": "tool_call_content_chunk",
                    "toolCallId": "agy-ec-2",
                    "content": {
                        "type": "text",
                        "text": "{\"conversationId\":\"agy-edge-conv-2\",\"logAbsoluteUri\":\"file:///tmp/e2.log\"}"
                    }
                }),
            );
            update(
                &agent,
                "agy-edge-root",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-ec-2",
                    "status": "completed",
                    "rawOutput": ""
                }),
            );
            update(
                &agent,
                "agy-edge-root",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-ec-2",
                    "status": "completed",
                    "rawOutput": {}
                }),
            );

            // 3) Earlier `in_progress` `tool_call_update` carrying async receipt followed by
            //    sparse `tool_call_update { status: "completed" }`.
            update(
                &agent,
                "agy-edge-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "agy-ec-3",
                    "title": "Run invoke_subagent",
                    "kind": "other",
                    "status": "in_progress",
                    "rawInput": { "Role": "InProgress Receipt Auditor", "Prompt": "Check sparse completion after in_progress receipt" }
                }),
            );
            update(
                &agent,
                "agy-edge-root",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-ec-3",
                    "status": "in_progress",
                    "rawOutput": "Created the following subagent:\n{\"conversationId\":\"agy-edge-conv-3\",\"logAbsoluteUri\":\"file:///tmp/e3.log\"}\nIt will send you a message when it finishes."
                }),
            );
            update(
                &agent,
                "agy-edge-root",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-ec-3",
                    "status": "completed"
                }),
            );

            // 4) Earlier `in_progress` async receipt followed by non-empty trailing update with
            //    only `{ conversationId }` (which normalizes to tool-level `idle`, no summary).
            update(
                &agent,
                "agy-edge-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "agy-ec-4",
                    "title": "Run invoke_subagent",
                    "kind": "other",
                    "status": "in_progress",
                    "rawInput": { "Role": "Trailing Ref Auditor", "Prompt": "Check trailing id-only completion" }
                }),
            );
            update(
                &agent,
                "agy-edge-root",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-ec-4",
                    "status": "in_progress",
                    "rawOutput": {
                        "conversationId": "agy-edge-conv-4",
                        "logAbsoluteUri": "file:///tmp/e4.log"
                    }
                }),
            );
            update(
                &agent,
                "agy-edge-root",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-ec-4",
                    "status": "completed",
                    "rawOutput": { "conversationId": "agy-edge-conv-4" }
                }),
            );

            // 5) Nested wrapper `rawOutput: { status: "completed", result: { conversationId, logAbsoluteUri } }`
            //    and empty `rawOutput: {}` alongside JSON receipt in `content`.
            update(
                &agent,
                "agy-edge-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "agy-ec-5",
                    "title": "Run invoke_subagent",
                    "kind": "other",
                    "status": "in_progress",
                    "rawInput": { "Role": "Wrapper Auditor", "Prompt": "Check wrapped status=completed receipt" }
                }),
            );
            update(
                &agent,
                "agy-edge-root",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-ec-5",
                    "status": "completed",
                    "rawOutput": {
                        "status": "completed",
                        "result": {
                            "conversationId": "agy-edge-conv-5",
                            "logAbsoluteUri": "file:///tmp/e5.log"
                        }
                    }
                }),
            );
            update(
                &agent,
                "agy-edge-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "agy-ec-6",
                    "title": "Run invoke_subagent",
                    "kind": "other",
                    "status": "in_progress",
                    "rawInput": { "Role": "Content Fallback Auditor", "Prompt": "Check empty rawOutput with content receipt" }
                }),
            );
            update(
                &agent,
                "agy-edge-root",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-ec-6",
                    "status": "completed",
                    "rawOutput": {},
                    "content": [{
                        "type": "text",
                        "text": "{\"conversationId\":\"agy-edge-conv-6\",\"logAbsoluteUri\":\"file:///tmp/e6.log\"}"
                    }]
                }),
            );

            // 6) Non-async subagent streaming mid-stream `tool_call_content_chunk` (no `status`, no async receipt)
            //    followed by `tool_call_update { status: "completed", content: [] }` must settle to `idle`.
            update(
                &agent,
                "agy-edge-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "agy-sync-chunk-1",
                    "title": "Run invoke_subagent",
                    "kind": "other",
                    "status": "in_progress",
                    "rawInput": { "Role": "Sync Stream Worker", "Prompt": "Summarize README synchronously" }
                }),
            );
            update(
                &agent,
                "agy-edge-root",
                json!({
                    "sessionUpdate": "tool_call_content_chunk",
                    "toolCallId": "agy-sync-chunk-1",
                    "content": { "type": "text", "text": "Summarized README cleanly" }
                }),
            );
            update(
                &agent,
                "agy-edge-root",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-sync-chunk-1",
                    "status": "completed",
                    "content": []
                }),
            );

            // 7) Non-async subagent emitting a mid-stream `session` content chunk
            //    (`SubagentRef { state: None }`) followed by `tool_call_update { status: "completed", content: [] }`
            //    must NOT set `preserve_active_on_completion` and must settle to `idle`.
            update(
                &agent,
                "agy-edge-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "agy-sync-chunk-2",
                    "title": "Run invoke_subagent",
                    "kind": "other",
                    "status": "in_progress",
                    "rawInput": { "Role": "Sync Session Worker", "Prompt": "Check status synchronously" }
                }),
            );
            update(
                &agent,
                "agy-edge-root",
                json!({
                    "sessionUpdate": "tool_call_content_chunk",
                    "toolCallId": "agy-sync-chunk-2",
                    "content": { "type": "session", "sessionId": "agy-sync-conv-2" }
                }),
            );
            update(
                &agent,
                "agy-edge-root",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-sync-chunk-2",
                    "status": "completed",
                    "content": []
                }),
            );

            reply(&agent, &p1, json!({ "stopReason": "end_turn" }));

            // Turn 2: return messages settle async subagents cleanly.
            let p2 = agent.next_line();
            assert_eq!(p2["method"], "session/prompt");
            update(
                &agent,
                "agy-edge-root",
                json!({
                    "sessionUpdate": "user_message",
                    "messageId": "agy-edge-ret-all",
                    "content": [{
                        "type": "text",
                        "text": "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-27T04:00:00Z sender=agy-edge-conv-1 priority=MESSAGE_PRIORITY_HIGH content=Done 1\n[Message] timestamp=2026-12-27T04:00:01Z sender=agy-edge-conv-2 priority=MESSAGE_PRIORITY_HIGH content=Done 2\n[Message] timestamp=2026-12-27T04:00:02Z sender=agy-edge-conv-3 priority=MESSAGE_PRIORITY_HIGH content=Done 3\n[Message] timestamp=2026-12-27T04:00:03Z sender=agy-edge-conv-4 priority=MESSAGE_PRIORITY_HIGH content=Done 4\n[Message] timestamp=2026-12-27T04:00:04Z sender=agy-edge-conv-5 priority=MESSAGE_PRIORITY_HIGH content=Done 5\n[Message] timestamp=2026-12-27T04:00:05Z sender=agy-edge-conv-6 priority=MESSAGE_PRIORITY_HIGH content=Done 6\n</SYSTEM_MESSAGE>"
                    }]
                }),
            );
            reply(&agent, &p2, json!({ "stopReason": "end_turn" }));
            agent.stay_connected();
        });

        let mut start = spec(directory.path());
        start.tool_id = "antigravity".into();
        let snap = open(start, io).unwrap();

        prompt(&snap.id, "Exercise async and sync edge cases").unwrap();
        wait_until_idle(&snap.id, Duration::from_secs(8)).unwrap();
        let after_launch = snapshot_of(&snap.id);
        let subs: Vec<&AcpSubagent> = after_launch
            .timeline
            .iter()
            .filter_map(|item| match item {
                AcpTimelineItem::Subagent(s) => Some(s),
                _ => None,
            })
            .collect();
        assert_eq!(subs.len(), 8, "6 async + 2 sync subagents with zero duplicates/ghosts");

        for sid in [
            "agy-edge-conv-1",
            "agy-edge-conv-2",
            "agy-edge-conv-3",
            "agy-edge-conv-4",
            "agy-edge-conv-5",
            "agy-edge-conv-6",
        ] {
            let sub = subs
                .iter()
                .find(|s| s.session_id == sid)
                .unwrap_or_else(|| panic!("missing migrated async subagent {sid}"));
            assert_eq!(
                sub.state.as_deref(),
                Some("running"),
                "{sid} must stay running across empty/sparse/wrapped completion updates"
            );
            assert!(sub.summary.is_empty(), "{sid} must not leak creation receipt into summary");
        }

        let sync_sub = subs
            .iter()
            .find(|s| s.session_id == "agy-sync-chunk-1")
            .expect("missing non-async chunked subagent");
        assert_eq!(
            sync_sub.state.as_deref(),
            Some("idle"),
            "non-async chunked subagent must settle to idle on completion"
        );
        assert_eq!(sync_sub.summary, "Summarized README cleanly");

        let sync_session_sub = subs
            .iter()
            .find(|s| s.session_id == "agy-sync-conv-2")
            .expect("missing non-async session-chunk subagent");
        assert_eq!(
            sync_session_sub.state.as_deref(),
            Some("idle"),
            "non-async subagent emitting a state=None session chunk must settle to idle on completion"
        );

        prompt(&snap.id, "Receive return messages").unwrap();
        wait_until_idle(&snap.id, Duration::from_secs(8)).unwrap();
        let after_return = snapshot_of(&snap.id);
        for (idx, sid) in [
            "agy-edge-conv-1",
            "agy-edge-conv-2",
            "agy-edge-conv-3",
            "agy-edge-conv-4",
            "agy-edge-conv-5",
            "agy-edge-conv-6",
        ]
        .iter()
        .enumerate()
        {
            let sub = after_return
                .timeline
                .iter()
                .find_map(|item| match item {
                    AcpTimelineItem::Subagent(s) if s.session_id == *sid => Some(s),
                    _ => None,
                })
                .unwrap_or_else(|| panic!("missing settled async subagent {sid}"));
            assert_eq!(sub.state.as_deref(), Some("completed"), "{sid} should settle to completed");
            assert_eq!(sub.summary, format!("Done {}", idx + 1));
        }

        close(&snap.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn claude_background_agent_tool_stays_running_across_sparse_completion() {
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            let init = agent.next_line();
            reply(&agent, &init, json!({ "protocolVersion": 2, "info": { "name": "claude-agent-acp", "version": "0.112.0" }, "capabilities": { "session": {} } }));
            let created = agent.next_line();
            reply(&agent, &created, json!({ "sessionId": "cc-bg-root" }));

            let p1 = agent.next_line();
            reply(&agent, &p1, json!({ "messageId": "u-bg-1" }));
            // Initial tool_call sets run_in_background=true; sparse completion update omits rawInput.
            update(
                &agent,
                "cc-bg-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "cc-bg-call-1",
                    "title": "Agent",
                    "kind": "other",
                    "status": "in_progress",
                    "_meta": { "claudeCode": { "toolName": "Agent" } },
                    "rawInput": {
                        "description": "Background audit",
                        "subagent_type": "Explore",
                        "run_in_background": true
                    }
                }),
            );
            update(
                &agent,
                "cc-bg-root",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "cc-bg-call-1",
                    "status": "completed",
                    "rawOutput": { "agentId": "cc-bg-sub-1" }
                }),
            );
            // Second background launch signaled via output.isAsync + status=async_launched,
            // followed by a trailing sparse completed update (no run_in_background in rawInput).
            update(
                &agent,
                "cc-bg-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "cc-bg-call-2",
                    "title": "Agent",
                    "kind": "other",
                    "status": "completed",
                    "_meta": { "claudeCode": { "toolName": "Agent" } },
                    "rawInput": { "description": "Background check 2", "subagent_type": "Explore" },
                    "rawOutput": { "agentId": "cc-bg-sub-2", "isAsync": true, "status": "async_launched" }
                }),
            );
            update(
                &agent,
                "cc-bg-root",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "cc-bg-call-2",
                    "status": "completed"
                }),
            );
            // Third background launch: run_in_background=true followed by a sparse completed frame
            // with NO rawOutput at all (must stay running, never degrade to idle).
            update(
                &agent,
                "cc-bg-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "cc-bg-call-3",
                    "title": "Agent",
                    "kind": "other",
                    "status": "in_progress",
                    "_meta": { "claudeCode": { "toolName": "Agent" } },
                    "rawInput": {
                        "description": "Background sparse audit",
                        "subagent_type": "Explore",
                        "run_in_background": true
                    }
                }),
            );
            update(
                &agent,
                "cc-bg-root",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "cc-bg-call-3",
                    "status": "completed"
                }),
            );
            // Fourth background launch: run_in_background=true followed by a plain-text (non-JSON)
            // rawOutput completed frame (must stay running, never degrade to idle).
            update(
                &agent,
                "cc-bg-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "cc-bg-call-4",
                    "title": "Agent",
                    "kind": "other",
                    "status": "in_progress",
                    "_meta": { "claudeCode": { "toolName": "Agent" } },
                    "rawInput": {
                        "description": "Background plain-text audit",
                        "subagent_type": "Explore",
                        "run_in_background": true
                    }
                }),
            );
            update(
                &agent,
                "cc-bg-root",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "cc-bg-call-4",
                    "status": "completed",
                    "rawOutput": "Background agent launched successfully."
                }),
            );
            // Synchronous Agent call (no run_in_background, no isAsync) still settles to idle on sparse completed.
            update(
                &agent,
                "cc-bg-root",
                json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "cc-sync-call-1",
                    "title": "Agent",
                    "kind": "other",
                    "status": "in_progress",
                    "_meta": { "claudeCode": { "toolName": "Agent" } },
                    "rawInput": {
                        "description": "Synchronous check",
                        "subagent_type": "Explore"
                    }
                }),
            );
            update(
                &agent,
                "cc-bg-root",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "cc-sync-call-1",
                    "status": "completed"
                }),
            );
            update(&agent, "cc-bg-root", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
            agent.stay_connected();
        });

        let mut start = v2_spec(directory.path());
        start.tool_id = "claude_code".into();
        let snap = open(start, io).unwrap();

        prompt(&snap.id, "Launch background agents").unwrap();
        wait_until_idle(&snap.id, Duration::from_secs(8)).unwrap();
        let after = snapshot_of(&snap.id);
        for sid in ["cc-bg-sub-1", "cc-bg-sub-2", "cc-bg-call-3", "cc-bg-call-4"] {
            let sub = after
                .timeline
                .iter()
                .find_map(|item| match item {
                    AcpTimelineItem::Subagent(s) if s.session_id == sid => Some(s),
                    _ => None,
                })
                .unwrap_or_else(|| panic!("missing background subagent {sid}"));
            assert_eq!(sub.state.as_deref(), Some("running"), "{sid} must remain running on async tool completion");
        }
        let sync_sub = after
            .timeline
            .iter()
            .find_map(|item| match item {
                AcpTimelineItem::Subagent(s) if s.session_id == "cc-sync-call-1" => Some(s),
                _ => None,
            })
            .expect("missing synchronous subagent cc-sync-call-1");
        assert_eq!(
            sync_sub.state.as_deref(),
            Some("idle"),
            "synchronous Agent call must still settle to idle on sparse completed update"
        );

        close(&snap.id).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn coalesce_events_merges_interleaved_tools_and_preserves_order_and_monotonic_seq() {
        let make_tool = |seq: u64, call_id: &str, title: &str| AcpEvent {
            session_id: "s1".into(),
            seq,
            update: AcpUpdate::Tool {
                call: AcpToolCall {
                    id: format!("tool:{call_id}"),
                    call_id: call_id.into(),
                    title: title.into(),
                    tool_kind: "execute",
                    status: "in_progress",
                    content: Vec::new(),
                    locations: Vec::new(),
                    raw_input: None,
                    output: None,
                    turn_id: "t1".into(),
                    subagent: None,
                    capabilities: Vec::new(),
                    permission: None,
                    auto_allowed: None,
                },
            },
        };
        let make_term = |seq: u64, text: &str| AcpEvent {
            session_id: "s1".into(),
            seq,
            update: AcpUpdate::TerminalOutput {
                terminal_id: "term-1".into(),
                text: text.into(),
                dropped: 0,
                truncated: false,
                exit_status: None,
                released: false,
            },
        };

        // 1) Interleaved parallel tool updates preserve brand-new creation order (c1 before c2)
        //    while collapsing arbitrarily many subsequent updates into O(1) events with monotonic seq.
        let batch = coalesce_events(vec![
            make_tool(1, "c1", "v1"),
            make_tool(2, "c2", "a1"),
            make_term(3, "out1\n"),
            make_tool(4, "c1", "v2"),
            make_tool(5, "c2", "a2"),
            make_term(6, "out2\n"),
            make_tool(7, "c1", "v3"),
            make_tool(8, "c2", "a3"),
            make_tool(9, "c1", "v4"),
        ], &delivery::Reads::default());
        // Creation anchors (c1 @ 1, c2 @ 2) stay in order, terminal outputs merge (@ 6),
        // and all intermediate updates collapse to final c2 (@ 8) and c1 (@ 9).
        assert_eq!(batch.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![1, 2, 6, 8, 9]);
        assert!(matches!(&batch[0].update, AcpUpdate::Tool { call } if call.call_id == "c1" && call.title == "v1"));
        assert!(matches!(&batch[1].update, AcpUpdate::Tool { call } if call.call_id == "c2" && call.title == "a1"));
        assert!(matches!(&batch[2].update, AcpUpdate::TerminalOutput { text, .. } if text == "out1\nout2\n"));
        assert!(matches!(&batch[3].update, AcpUpdate::Tool { call } if call.call_id == "c2" && call.title == "a3"));
        assert!(matches!(&batch[4].update, AcpUpdate::Tool { call } if call.call_id == "c1" && call.title == "v4"));

        // 2) Intervening AcpUpdate::Terminal replacement blocks pre-snapshot TerminalOutput coalescing.
        let batch_with_term_snapshot = coalesce_events(vec![
            make_term(20, "before-snapshot\n"),
            AcpEvent {
                session_id: "s1".into(),
                seq: 21,
                update: AcpUpdate::Terminal {
                    terminal: AcpTerminal {
                        terminal_id: "term-1".into(),
                        command: "echo".into(),
                        cwd: "/tmp".into(),
                        output: "authoritative-snapshot\n".into(),
                        truncated: false,
                        exit_status: None,
                        released: false,
                        subagent: None,
                        agent_owned: true,
                        cancel: false,
                    },
                },
            },
            make_term(22, "after-snapshot\n"),
            make_term(23, "more-after\n"),
        ], &delivery::Reads::default());
        assert_eq!(batch_with_term_snapshot.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![20, 21, 23]);
        assert!(matches!(&batch_with_term_snapshot[0].update, AcpUpdate::TerminalOutput { text, .. } if text == "before-snapshot\n"));
        assert!(matches!(&batch_with_term_snapshot[1].update, AcpUpdate::Terminal { .. }));
        assert!(matches!(&batch_with_term_snapshot[2].update, AcpUpdate::TerminalOutput { text, .. } if text == "after-snapshot\nmore-after\n"));

        // 3) Interleaved Tool + Chunk + repeated Tool updates preserves creation anchor before Chunk.
        let batch_with_chunk = coalesce_events(vec![
            make_tool(10, "c1", "start"),
            AcpEvent {
                session_id: "s1".into(),
                seq: 11,
                update: AcpUpdate::Chunk {
                    message_id: "m1".into(),
                    role: "agent",
                    text: "hello".into(),
                    truncated: false,
                    turn_id: "t1".into(),
                    subagent: None,
                },
            },
            make_tool(12, "c1", "mid"),
            make_tool(13, "c1", "done"),
        ], &delivery::Reads::default());
        assert_eq!(batch_with_chunk.len(), 3);
        assert_eq!(batch_with_chunk.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![10, 11, 13]);
        assert!(matches!(&batch_with_chunk[0].update, AcpUpdate::Tool { call } if call.title == "start"));
        assert!(matches!(&batch_with_chunk[1].update, AcpUpdate::Chunk { text, .. } if text == "hello"));
        assert!(matches!(&batch_with_chunk[2].update, AcpUpdate::Tool { call } if call.title == "done"));
    }
}
