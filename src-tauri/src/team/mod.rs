//! Autonomous Cross-CLI Agent Team backend orchestration engine (R1/R2).
//!
//! Design principles:
//! - Zero intrusion into user Git repositories or global CLI native configs.
//! - All state (teams, members, DAG tasks, dependencies, path leases, Mailbox)
//!   persists in Cliora's local-only SQLite tables.
//! - Lazy per-user local IPC (`ipc.rs`, physically isolated from `secrets/ipc.rs`)
//!   starts only when an active team needs it and stops cleanly when idle.
//! - Dual-channel member integration:
//!   1. ACP members receive an ephemeral `cliora-team` stdio MCP server via
//!      `SessionEnvironment.mcp_servers` plus session-scoped env fallback.
//!   2. Terminal (PTY) members and non-MCP ACP bridges use session-scoped
//!      environment variables + the early-dispatched thin CLI helper.

pub mod cli;
pub mod dag;
pub mod feature;
mod idle;
pub mod ipc;
pub(crate) mod launching;
pub mod mcp;
pub mod scheduler;
pub mod store;
mod turns;
pub use turns::TurnPermit;
pub(crate) use store::UsageDelta;

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use crate::database::Database;
use crate::team::dag::{
    DeliveryState, LeaseConflict, MailboxKind, MemberLaunchMode, MemberStatus, OrchestrationMode,
    SkipTaskMode, TaskStatus, TeamStatus, TransportMode, VerificationGate,
};
use crate::team::ipc::{
    MemberTokenGrant, TeamIpcHandler, TeamIpcOperation, TeamIpcResponse, TeamIpcServer,
    TokenRegistry,
};
use crate::team::scheduler::{
    CompleteTaskResult, LiveWakeTransport, SendMessageResult, WakeTransport,
};
use crate::team::store::{
    ClaimOutcome, CreateTeamInput, CreateTeamMemberInput, CreateTeamTaskInput,
    StartupRecoveryReport, TeamDetail, TeamMailboxRecord, TeamMemberRecord, TeamRecord,
    TeamTaskRecord, UpdateTeamMemberInput, UpdateTeamTaskInput,
};

pub const TEAM_MCP_SERVER_NAME: &str = "cliora-team";
pub const ENV_TEAM_SOCKET: &str = "CLIORA_TEAM_SOCKET";
pub const ENV_TEAM_TOKEN: &str = "CLIORA_TEAM_TOKEN";
pub const ENV_TEAM_ID: &str = "CLIORA_TEAM_ID";
pub const ENV_TEAM_MEMBER_ID: &str = "CLIORA_TEAM_MEMBER_ID";
pub const ENV_TEAM_HELPER: &str = "CLIORA_TEAM_HELPER";
const ENV_TEAM_LEAD: &str = "CLIORA_TEAM_LEAD";
const ENV_LEAD_ONLY_PLANNING: &str = "CLIORA_TEAM_LEAD_ONLY_PLANNING";
pub const TEAM_UPDATED_EVENT: &str = "cliora:team-updated";
pub const TEAM_MAILBOX_EVENT: &str = "cliora:team-mailbox";

/// Ephemeral session-scoped launch context injected into a member's `LaunchPlan`.
/// Never written to SQLite or `workbench_restore`.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberLaunchContext {
    pub team_id: String,
    pub member_id: String,
    pub is_lead: bool,
    pub lead_only_planning: bool,
    pub socket_address: String,
    pub token: String,
    pub helper_executable: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default)]
    pub initial_cost_watermark_usd: f64,
}

impl MemberLaunchContext {
    /// Session-scoped environment variables injected into both ACP and PTY members.
    pub fn environment_pairs(&self) -> Vec<(String, String)> {
        vec![
            (ENV_TEAM_SOCKET.to_owned(), self.socket_address.clone()),
            (ENV_TEAM_TOKEN.to_owned(), self.token.clone()),
            (ENV_TEAM_ID.to_owned(), self.team_id.clone()),
            (ENV_TEAM_MEMBER_ID.to_owned(), self.member_id.clone()),
            (ENV_TEAM_HELPER.to_owned(), self.helper_executable.clone()),
        ]
    }

    /// Ephemeral stdio MCP server spec dynamically injected into ACP `session/new.mcpServers`.
    pub fn mcp_server_spec(&self) -> crate::acp::McpServerSpec {
        let mut environment = BTreeMap::new();
        environment.insert(ENV_TEAM_SOCKET.to_owned(), self.socket_address.clone());
        environment.insert(ENV_TEAM_TOKEN.to_owned(), self.token.clone());
        environment.insert(ENV_TEAM_ID.to_owned(), self.team_id.clone());
        environment.insert(ENV_TEAM_MEMBER_ID.to_owned(), self.member_id.clone());
        // A discovery hint only. The broker checks the live role in SQLite.
        environment.insert(ENV_TEAM_LEAD.to_owned(), u8::from(self.is_lead).to_string());
        environment.insert(ENV_LEAD_ONLY_PLANNING.to_owned(), u8::from(self.lead_only_planning).to_string());
        crate::acp::McpServerSpec {
            name: TEAM_MCP_SERVER_NAME.to_owned(),
            transport: crate::acp::McpTransportKind::Stdio,
            command: self.helper_executable.clone(),
            args: vec![mcp::MCP_ARGUMENT.to_owned()],
            environment,
            url: String::new(),
            headers: BTreeMap::new(),
        }
    }
}

/// Returns true when a `McpServerSpec` is an ephemeral Cliora Agent Team MCP entry
/// that must never be persisted in `workbench_restore`.
pub fn is_ephemeral_team_mcp(spec: &crate::acp::McpServerSpec) -> bool {
    spec.name == TEAM_MCP_SERVER_NAME
        || spec.args.iter().any(|arg| arg == mcp::MCP_ARGUMENT)
}

/// Returns true when an environment variable key belongs to ephemeral Agent Team wiring.
pub fn is_team_env_key(key: &str) -> bool {
    key.eq_ignore_ascii_case(ENV_TEAM_SOCKET)
        || key.eq_ignore_ascii_case(ENV_TEAM_TOKEN)
        || key.eq_ignore_ascii_case(ENV_TEAM_ID)
        || key.eq_ignore_ascii_case(ENV_TEAM_MEMBER_ID)
        || key.eq_ignore_ascii_case(ENV_TEAM_HELPER)
        || key.eq_ignore_ascii_case(ENV_TEAM_LEAD)
        || key.eq_ignore_ascii_case(ENV_LEAD_ONLY_PLANNING)
}

struct RuntimeState {
    app: Mutex<Option<AppHandle>>,
    db: Mutex<Option<Arc<Database>>>,
    tokens: Arc<TokenRegistry>,
    idle: idle::IdleQueue,
    server: Mutex<Option<TeamIpcServer>>,
    /// Held for writing while the feature is switched and for reading while the listener
    /// starts. Always taken before the database and the server lock.
    toggle: RwLock<()>,
    /// Active `session_id -> (team_id, member_id)` lookup table for O(1) runtime hooks
    /// (`on_session_idle`, `on_session_usage`, `on_session_ended`) without touching SQLite
    /// for non-team sessions.
    bound_sessions: Mutex<HashMap<String, (String, String)>>,
    /// Ephemeral staged initial goal attachments for newly created teams,
    /// consumed once on Lead kickoff (or transferred to its fallback mailbox
    /// message) and cleared when the team ends, is deleted, or shuts down.
    initial_attachments: Mutex<HashMap<String, Vec<crate::acp::AcpAttachment>>>,
    /// Ephemeral staged attachments for live mailbox messages (e.g. human
    /// commands with images/files or deferred Lead kickoff fallback).
    /// Keyed by `message_id -> (team_id, attachments)`.
    message_attachments: Mutex<HashMap<String, (String, Vec<crate::acp::AcpAttachment>)>>,
    /// Lock-free O(1) gate so non-team sessions pay a single atomic load on turn end / usage updates.
    has_active_runtime: AtomicBool,
}

impl RuntimeState {
    fn new() -> Self {
        Self {
            app: Mutex::new(None),
            db: Mutex::new(None),
            tokens: Arc::new(TokenRegistry::new()),
            idle: idle::IdleQueue::default(),
            server: Mutex::new(None),
            toggle: RwLock::new(()),
            bound_sessions: Mutex::new(HashMap::new()),
            initial_attachments: Mutex::new(HashMap::new()),
            message_attachments: Mutex::new(HashMap::new()),
            has_active_runtime: AtomicBool::new(false),
        }
    }
}

static RUNTIME: OnceLock<RuntimeState> = OnceLock::new();

#[cfg(test)]
pub(crate) static RUNTIME_TEST_LOCK: Mutex<()> = Mutex::new(());

fn runtime() -> &'static RuntimeState {
    RUNTIME.get_or_init(RuntimeState::new)
}

fn redact_team_text(text: &str) -> String {
    mask_team_tokens(crate::text_redaction::sanitize_export_text(text))
}

pub(crate) fn mask_team_tokens(cleaned: String) -> String {
    match RUNTIME.get() {
        Some(runtime) => runtime.tokens.mask_tokens(cleaned),
        None => cleaned,
    }
}

fn refresh_active_flag() {
    let rt = runtime();
    let has_server = rt
        .server
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .is_some();
    let has_sessions = !rt
        .bound_sessions
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .is_empty();
    let active = has_server || has_sessions || !rt.tokens.is_empty();
    rt.has_active_runtime.store(active, Ordering::Release);
}

fn register_bound_session(session_id: &str, team_id: &str, member_id: &str) {
    let rt = runtime();
    {
        let mut sessions = rt.bound_sessions.lock().unwrap_or_else(|e| e.into_inner());
        sessions.retain(|_, (tid, mid)| !(tid == team_id && mid == member_id));
        sessions.insert(session_id.to_owned(), (team_id.to_owned(), member_id.to_owned()));
    }
    rt.has_active_runtime.store(true, Ordering::Release);
}

fn unregister_bound_session(session_id: &str) -> Option<(String, String)> {
    let removed = runtime()
        .bound_sessions
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(session_id);
    refresh_active_flag();
    removed
}

fn unregister_member_sessions(team_id: &str, member_id: &str) {
    runtime()
        .bound_sessions
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|_, (tid, mid)| !(tid == team_id && mid == member_id));
    refresh_active_flag();
}

fn unregister_team_sessions(team_id: &str) {
    runtime()
        .bound_sessions
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|_, (tid, _)| tid != team_id);
    refresh_active_flag();
}

pub(crate) fn stage_initial_attachments(
    team_id: &str,
    attachments: Vec<crate::acp::AcpAttachment>,
) {
    if attachments.is_empty() {
        return;
    }
    runtime()
        .initial_attachments
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(team_id.to_owned(), attachments);
}

pub(crate) fn peek_initial_attachments(team_id: &str) -> Vec<crate::acp::AcpAttachment> {
    runtime()
        .initial_attachments
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(team_id)
        .cloned()
        .unwrap_or_default()
}

pub(crate) fn take_initial_attachments(team_id: &str) -> Vec<crate::acp::AcpAttachment> {
    runtime()
        .initial_attachments
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(team_id)
        .unwrap_or_default()
}

pub(crate) fn stage_message_attachments(
    team_id: &str,
    message_id: &str,
    attachments: Vec<crate::acp::AcpAttachment>,
) {
    if attachments.is_empty() {
        return;
    }
    runtime()
        .message_attachments
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(message_id.to_owned(), (team_id.to_owned(), attachments));
}

pub(crate) fn collect_message_attachments(
    messages: &[TeamMailboxRecord],
) -> Vec<crate::acp::AcpAttachment> {
    let map = runtime()
        .message_attachments
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut out = Vec::new();
    let mut images = 0usize;
    let mut audio = 0usize;
    let mut files = 0usize;
    for msg in messages {
        if let Some((_, items)) = map.get(&msg.id) {
            for item in items {
                match item {
                    crate::acp::AcpAttachment::Image { .. } => {
                        if images >= crate::acp::prompt::MAX_IMAGES {
                            continue;
                        }
                        images += 1;
                    }
                    crate::acp::AcpAttachment::Audio { .. } => {
                        if audio >= crate::acp::prompt::MAX_AUDIO {
                            continue;
                        }
                        audio += 1;
                    }
                    crate::acp::AcpAttachment::File { .. } => {
                        if files >= crate::acp::prompt::MAX_FILES {
                            continue;
                        }
                        files += 1;
                    }
                }
                out.push(item.clone());
            }
        }
    }
    out
}

pub(crate) fn clear_message_attachments(message_id: &str) {
    runtime()
        .message_attachments
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(message_id);
}

pub(crate) fn clear_team_attachments(team_id: &str) {
    runtime()
        .initial_attachments
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(team_id);
    runtime()
        .message_attachments
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|_, (tid, _)| tid != team_id);
}

fn lookup_bound_session(session_id: &str) -> Option<(String, String)> {
    if session_id.is_empty() {
        return None;
    }
    if let Some(found) = runtime()
        .bound_sessions
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(session_id)
        .cloned()
    {
        return Some(found);
    }
    runtime()
        .tokens
        .find_session(session_id)
        .map(|grant| (grant.team_id, grant.member_id))
}

/// Install the desktop `AppHandle` for UI event broadcasts. Does NOT open any
/// socket or spawn any background thread.
pub fn install(app: AppHandle) {
    *runtime().app.lock().unwrap_or_else(|e| e.into_inner()) = Some(app);
}

fn emit_team_updated(team_id: &str) {
    let app = runtime().app.lock().unwrap_or_else(|e| e.into_inner()).clone();
    if let Some(app) = app {
        let _ = app.emit(TEAM_UPDATED_EVENT, json!({ "teamId": team_id }));
    }
}

// Events go to every webview. Keep the text on the requested inbox page.
fn mailbox_notice(msg: &TeamMailboxRecord) -> Value {
    json!({
        "id": msg.id, "teamId": msg.team_id,
        "fromMemberId": msg.from_member_id, "toMemberId": msg.to_member_id,
        "taskId": msg.task_id, "kind": msg.kind,
        "deliveryState": msg.delivery_state, "createdAt": msg.created_at,
    })
}

fn emit_mailbox_event(msg: &TeamMailboxRecord) {
    let app = runtime().app.lock().unwrap_or_else(|e| e.into_inner()).clone();
    if let Some(app) = app {
        let _ = app.emit(TEAM_MAILBOX_EVENT, mailbox_notice(msg));
    }
}

/// Whether the local Team IPC listener is currently running.
pub fn is_ipc_running() -> bool {
    runtime()
        .server
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .is_some()
}

/// Lazily start the per-user Team IPC server if it is not already listening.
pub fn ensure_ipc_running(db: &Arc<Database>) -> Result<String, String> {
    let _toggle = runtime().toggle.read().unwrap_or_else(|e| e.into_inner());
    feature::require(db)?;
    start_listener(db)
}

fn start_listener(db: &Arc<Database>) -> Result<String, String> {
    *runtime().db.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::clone(db));
    let mut guard = runtime().server.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(existing) = guard.as_ref() {
        runtime().has_active_runtime.store(true, Ordering::Release);
        return Ok(existing.address().to_owned());
    }
    let handler = Arc::new(BrokerHandler {
        db: Arc::clone(db),
        transport: Arc::new(LiveWakeTransport),
    });
    let server = TeamIpcServer::start(None, runtime().tokens.clone(), handler)?;
    let address = server.address().to_owned();
    *guard = Some(server);
    drop(guard);
    runtime().has_active_runtime.store(true, Ordering::Release);
    Ok(address)
}

/// Tokens cover both launches in progress and bound sessions. A team
/// definition alone needs neither a socket nor a listening thread.
fn stop_ipc_if_idle() {
    let mut guard = runtime().server.lock().unwrap_or_else(|e| e.into_inner());
    if runtime().tokens.is_empty() {
        if let Some(server) = guard.take() {
            server.stop();
        }
    }
    drop(guard);
    refresh_active_flag();
}

/// Startup recovery: pauses interrupted active teams (`preRestartActive=true`),
/// keeps `verifying` tasks & handoffs intact, resets empty-board `leadKickoffSent`,
/// rolls back unread `waking`/`delivered` receipts, and emits `cliora:team-updated`
/// after commit. Never starts the IPC listener eagerly.
pub fn recover_on_startup(db: &Arc<Database>) -> Result<StartupRecoveryReport, String> {
    *runtime().db.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::clone(db));
    let report = store::recover_on_startup(db)?;
    for team_id in &report.affected_team_ids {
        emit_team_updated(team_id);
    }
    Ok(report)
}

/// Immediately persist a bound session's native conversation ID into SQLite so
/// SIGKILL / crashes / direct quits never lose recovery anchors.
pub(crate) fn on_session_native_id_ready(session_id: &str, native_id: &str, protocol: &str) {
    if !runtime().has_active_runtime.load(Ordering::Acquire) {
        return;
    }
    if lookup_bound_session(session_id).is_none() {
        return;
    }
    let db = runtime()
        .db
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    if let Some(db) = db {
        on_session_native_id_ready_with_db(&db, session_id, native_id, None, None, Some(protocol));
    }
}

pub(crate) fn on_session_native_id_ready_with_db(
    db: &Database,
    session_id: &str,
    native_id: &str,
    account_id: Option<&str>,
    context_id: Option<&str>,
    protocol: Option<&str>,
) {
    let saved = crate::workbench_restore::get(db, session_id).ok().flatten();
    let eff_account = account_id.or_else(|| saved.as_ref().and_then(|s| s.account_id.as_deref()));
    let eff_context = context_id.or_else(|| saved.as_ref().and_then(|s| s.context_id.as_deref()));
    let eff_protocol = protocol.or_else(|| {
        saved.as_ref().map(|s| match s.interaction {
            crate::launch::InteractionMode::Terminal => "terminal",
            crate::launch::InteractionMode::Acp => match s.protocol {
                crate::acp::ProtocolPreference::Auto => "auto",
                crate::acp::ProtocolPreference::V1Only => "v1",
            },
        })
    });
    let _ = store::update_member_recovery_anchor_by_session(
        db,
        session_id,
        Some(native_id),
        eff_account,
        eff_context,
        eff_protocol,
        None,
    );
}

/// Flush live bound team members' latest native session IDs and cost watermarks
/// before application shutdown. Idempotent and safe when no team is active.
pub(crate) fn checkpoint_live_members(db: &Database) {
    let Ok(members) = store::list_live_bound_members(db) else {
        return;
    };
    for member in members {
        let Some(session_id) = member.session_id.as_deref() else {
            continue;
        };
        let saved = crate::workbench_restore::get(db, session_id).ok().flatten();
        let (native_id, protocol, watermark) = match member.launch_mode {
            MemberLaunchMode::Acp => (
                crate::acp::native_session_id(session_id)
                    .or_else(|| saved.as_ref().and_then(|s| s.native_id.clone())),
                crate::acp::session_protocol_str(session_id).map(ToOwned::to_owned).or_else(|| {
                    saved.as_ref().map(|s| match s.protocol {
                        crate::acp::ProtocolPreference::Auto => "auto".to_owned(),
                        crate::acp::ProtocolPreference::V1Only => "v1".to_owned(),
                    })
                }),
                crate::acp::team_cost_watermark(session_id),
            ),
            MemberLaunchMode::Terminal => (
                saved.as_ref().and_then(|s| s.native_id.clone()),
                Some("terminal".to_owned()),
                None,
            ),
        };
        let _ = store::update_member_recovery_anchor_by_session(
            db,
            session_id,
            native_id.as_deref(),
            saved.as_ref().and_then(|s| s.account_id.as_deref()),
            saved.as_ref().and_then(|s| s.context_id.as_deref()),
            protocol.as_deref(),
            watermark,
        );
    }
}

/// Clean shutdown called on application exit. Revokes all tokens and removes socket.
pub fn shutdown() {
    runtime().has_active_runtime.store(false, Ordering::Release);
    runtime().tokens.clear();
    runtime()
        .bound_sessions
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
    runtime()
        .initial_attachments
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
    runtime()
        .message_attachments
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
    let mut guard = runtime().server.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(server) = guard.take() {
        server.stop();
    }
    drop(guard);
    *runtime().db.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

/// Called by `session_host` and `acp` when a session closes or exits.
/// Instant O(1) lock-free no-op when no Agent Team is active.
pub fn on_session_ended(session_id: &str) {
    if !runtime().has_active_runtime.load(Ordering::Acquire) {
        return;
    }
    let unbound = unregister_bound_session(session_id);
    let revoked = runtime().tokens.revoke_session(session_id);
    refresh_active_flag();
    if unbound.is_none() && revoked.is_none() {
        return;
    }
    let db = runtime()
        .db
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    if let Some(db) = db {
        if let Ok(Some((team_id, _member_id))) = store::mark_session_disconnected(&db, session_id) {
            emit_team_updated(&team_id);
        } else if let Some(grant) = revoked {
            emit_team_updated(&grant.team_id);
        } else if let Some((team_id, _)) = unbound {
            emit_team_updated(&team_id);
        }
    }
    stop_ipc_if_idle();
}

/// A human stop or a failed automatic prompt must not immediately start
/// another turn. This hook runs outside the ACP turn lock.
pub(crate) fn on_auto_turn_interrupted(session_id: &str) {
    let Some((team, member)) = lookup_bound_session(session_id) else { return; };
    let db = runtime().db.lock().unwrap_or_else(|e| e.into_inner()).clone();
    if let Some(db) = db {
        if let Ok(true) = store::interrupt::stop_turn(&db, &team, &member, session_id) {
            emit_team_updated(&team);
        }
    }
}

/// Called by `acp` when a session finishes a turn (or completes auth) and
/// transitions back to `"ready"` with no pending approval/blocking prompt.
/// Instant O(1) lock-free no-op when no Agent Team runtime is active.
pub fn on_session_idle(session_id: &str) {
    if !runtime().has_active_runtime.load(Ordering::Acquire) {
        return;
    }
    let Some((team_id, member_id)) = lookup_bound_session(session_id) else {
        return;
    };
    let db = runtime()
        .db
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let Some(db) = db else {
        return;
    };
    idle::dispatch(db, team_id, member_id, session_id.to_owned());
}

/// Cost deltas arrive immediately. Token-only updates are coalesced per turn.
pub(crate) fn on_session_usage(session_id: &str, delta: UsageDelta) {
    if delta == UsageDelta::default() || !runtime().has_active_runtime.load(Ordering::Acquire) {
        return;
    }
    let Some((team_id, member_id)) = lookup_bound_session(session_id) else {
        return;
    };
    let db = runtime()
        .db
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let Some(db) = db else {
        return;
    };
    if let Ok((usage, tripped)) = store::record_usage(&db, &team_id, &member_id, delta) {
        if tripped {
            emit_team_updated(&team_id);
        } else if let Some(app) = runtime().app.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            let _ = app.emit(TEAM_UPDATED_EVENT, json!({ "teamId": team_id, "usage": usage }));
        }
    }
}

pub fn create_team(db: &Arc<Database>, input: CreateTeamInput) -> Result<TeamDetail, String> {
    let detail = store::create_team(db, input)?;
    emit_team_updated(&detail.team.id);
    Ok(detail)
}

pub fn list_teams(db: &Database) -> Result<Vec<store::views::TeamListItem>, String> {
    store::views::list(db)
}

pub fn get_team_detail(db: &Database, team_id: &str) -> Result<TeamDetail, String> {
    store::get_team_detail(db, team_id)
}

pub fn add_member(
    db: &Database,
    team_id: &str,
    member: CreateTeamMemberInput,
) -> Result<TeamMemberRecord, String> {
    let record = store::add_member(db, team_id, member)?;
    emit_team_updated(team_id);
    Ok(record)
}

pub fn update_member(
    db: &Database,
    team_id: &str,
    member_id: &str,
    patch: UpdateTeamMemberInput,
) -> Result<TeamMemberRecord, String> {
    let updated = store::update_member(db, team_id, member_id, patch)?;
    // If live ACP member's permission profile changed between manual / workspace_safe,
    // apply immediately to the running session when possible.
    if updated.launch_mode == MemberLaunchMode::Acp {
        if let (Some(session_id), Some(profile)) = (
            updated.session_id.as_deref(),
            crate::acp::AcpPermissionProfile::parse(&updated.permission_profile),
        ) {
            let _ = crate::acp::set_permission_profile(session_id, profile);
        }
    }
    emit_team_updated(team_id);
    Ok(updated)
}

pub fn remove_member(
    db: &Database,
    team_id: &str,
    member_id: &str,
) -> Result<(), String> {
    store::remove_member(db, team_id, member_id)?;
    runtime().tokens.revoke_member(team_id, member_id);
    unregister_member_sessions(team_id, member_id);
    stop_ipc_if_idle();
    emit_team_updated(team_id);
    Ok(())
}

pub fn delete_team(db: &Database, team_id: &str) -> Result<(), String> {
    store::delete_team(db, team_id)?;
    runtime().tokens.revoke_team(team_id);
    unregister_team_sessions(team_id);
    clear_team_attachments(team_id);
    stop_ipc_if_idle();
    emit_team_updated(team_id);
    Ok(())
}

pub fn set_orchestration_mode(
    db: &Database,
    team_id: &str,
    mode: OrchestrationMode,
) -> Result<TeamRecord, String> {
    let team = store::set_orchestration_mode(db, team_id, mode)?;
    if mode == OrchestrationMode::Auto && team.status == TeamStatus::Active {
        let _ = scheduler::try_auto_dispatch_ready_tasks(db, &LiveWakeTransport, team_id);
    }
    emit_team_updated(team_id);
    Ok(team)
}

pub fn dispatch_ready(
    db: &Database,
    team_id: &str,
    task_id: Option<&str>,
) -> Result<Vec<String>, String> {
    feature::require(db)?;
    let dispatched =
        scheduler::dispatch_ready_explicit(db, &LiveWakeTransport, team_id, task_id)?;
    emit_team_updated(team_id);
    Ok(dispatched)
}

fn sanitize_terminal_nudge_segment(raw: &str) -> String {
    let redacted = redact_team_text(raw);
    let mut single_line = String::with_capacity(redacted.len());
    for ch in redacted.chars() {
        if matches!(ch, '\r' | '\n' | '\t') {
            single_line.push(' ');
        } else if !ch.is_control() {
            single_line.push(ch);
        }
    }
    single_line.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn format_terminal_nudge_summary(
    team_name: &str,
    target_task: Option<(&str, &str)>,
) -> String {
    if let Some((title, task_id)) = target_task {
        format!(
            "请继续处理当前团队任务「{}」（任务 ID：{}），完成后提交结果并同步状态。",
            sanitize_terminal_nudge_segment(title),
            sanitize_terminal_nudge_segment(task_id)
        )
    } else {
        format!(
            "请查看团队「{}」的当前待办与收件箱并继续推进。",
            sanitize_terminal_nudge_segment(team_name)
        )
    }
}

/// Send a concise human-triggered task nudge to a live Terminal (PTY) member
/// without exposing internal CLI helper syntax in the UI.
pub fn nudge_terminal_member(
    db: &Database,
    team_id: &str,
    member_id: &str,
    task_id: Option<&str>,
) -> Result<String, String> {
    feature::require(db)?;
    let team = store::get_team(db, team_id)?;
    if !team.status.is_live() {
        return Err("团队已结束，无法向终端成员发送任务指令".into());
    }
    let member = store::get_member(db, member_id)?;
    if member.team_id != team_id {
        return Err("成员不属于指定团队".into());
    }
    if member.launch_mode != MemberLaunchMode::Terminal {
        return Err("仅终端模式成员支持快捷发送终端任务指令".into());
    }
    let session_id = member
        .session_id
        .as_deref()
        .ok_or_else(|| "成员尚未启动或会话已断开".to_owned())?;
    if !crate::session_host::is_live_local_session(session_id) {
        return Err("本机终端会话已结束".into());
    }
    let detail = store::get_team_detail(db, team_id)?;
    let target_task = if let Some(tid) = task_id {
        detail.tasks.iter().find(|t| t.id == tid)
    } else {
        detail
            .tasks
            .iter()
            .find(|t| {
                t.claimed_by_member_id.as_deref() == Some(member_id)
                    && matches!(t.status, TaskStatus::InProgress | TaskStatus::Verifying)
            })
            .or_else(|| {
                detail.tasks.iter().find(|t| {
                    t.status == TaskStatus::Ready
                        && (t.assigned_member_id.as_deref() == Some(member_id)
                            || t.assigned_member_id.is_none())
                })
            })
    };
    let summary = format_terminal_nudge_summary(
        &team.name,
        target_task.map(|task| (task.title.as_str(), task.id.as_str())),
    );
    let line = format!("{summary}\r");
    crate::session_host::write_bytes(session_id, line.as_bytes())?;
    emit_team_updated(team_id);
    Ok(summary)
}

/// Prepare ephemeral session-scoped IPC credentials for launching one team member.
/// Starts the per-user Team IPC listener lazily on demand.
pub fn prepare_member_launch(
    db: &Arc<Database>,
    team_id: &str,
    member_id: &str,
) -> Result<MemberLaunchContext, String> {
    feature::require(db)?;
    let member = store::get_member(db, member_id)?;
    if member.team_id != team_id {
        return Err("成员不属于指定团队".into());
    }
    let team = store::get_team(db, team_id)?;
    if !team.status.is_live() {
        return Err("团队已结束，不能再启动成员".into());
    }
    if member.session_id.is_some() {
        return Err("成员已有会话，请先停止原会话".into());
    }
    let helper_executable = std::env::current_exe()
        .map_err(|e| format!("无法定位 Cliora 可执行文件路径：{e}"))?
        .to_string_lossy()
        .into_owned();
    let token = runtime().tokens.issue(team_id, member_id, None)?;
    let socket_address = match ensure_ipc_running(db) {
        Ok(address) => address,
        Err(error) => {
            runtime().tokens.revoke_token(&token);
            return Err(error);
        }
    };
    Ok(MemberLaunchContext {
        team_id: team_id.to_owned(),
        member_id: member_id.to_owned(),
        is_lead: member.is_lead,
        lead_only_planning: team.lead_only_planning(),
        socket_address,
        token,
        helper_executable,
        model: member.model.clone(),
        initial_cost_watermark_usd: 0.0,
    })
}

/// Roll back an uncommitted `prepare_member_launch` call when launching or
/// binding the member session fails: revokes the issued single-session token
/// and stops the local IPC listener if no other member needs it.
pub fn abort_member_launch(token: &str) {
    runtime().tokens.revoke_token(token);
    stop_ipc_if_idle();
}

/// Bind a newly started ACP or PTY `session_id` to a team member, persist any
/// resolved isolated `worktree_path`, update its effective `transport_mode`
/// (`mcp` vs `cli_fallback` when an ACP bridge does not declare `mcp.stdio`),
/// and asynchronously trigger ready-task dispatch (or one-shot Lead kickoff when
/// the task board is empty).
pub fn bind_member_session(
    db: &Arc<Database>,
    team_id: &str,
    member_id: &str,
    session_id: &str,
    token: Option<&str>,
    worktree_path: Option<&str>,
) -> Result<TeamMemberRecord, String> {
    let member = store::get_member(db, member_id)?;
    if member.team_id != team_id {
        return Err("成员不属于指定团队".into());
    }
    *runtime().db.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::clone(db));
    let Some(token) = token else {
        // Legacy desktop clients can only look up an existing binding. A
        // regular workbench session has no team IPC or member credentials.
        if member.session_id.as_deref() == Some(session_id)
            && lookup_bound_session(session_id) == Some((team_id.into(), member_id.into()))
        {
            return Ok(member);
        }
        return Err("仅允许绑定通过团队启动的成员会话".into());
    };
    if !runtime().tokens.bind_session(token, team_id, member_id, session_id) {
        return Err("成员启动凭据已失效或会话已绑定".into());
    }
    let transport_mode = match member.launch_mode {
        MemberLaunchMode::Terminal => TransportMode::CliFallback,
        MemberLaunchMode::Acp => {
            if crate::acp::team_session_activity(session_id)
                .is_some_and(|activity| !activity.mcp_stdio_supported)
            {
                TransportMode::CliFallback
            } else {
                TransportMode::Mcp
            }
        }
    };
    let updated = store::bind_member_session(
        db,
        team_id,
        member_id,
        Some(session_id),
        Some(transport_mode),
        Some(MemberStatus::Idle),
        worktree_path,
    )?;
    register_bound_session(session_id, team_id, member_id);
    if runtime().tokens.verify(token).is_none() {
        unregister_bound_session(session_id);
        store::mark_session_disconnected(db, session_id)?;
        return Err("会话在团队绑定期间已断开".into());
    }
    // Persist durable recovery anchors immediately on bind (covers both ACP
    // sessions whose `set_native` fired before bind and pre-assigned PTY IDs).
    let saved = crate::workbench_restore::get(db, session_id).ok().flatten();
    let native_id = match member.launch_mode {
        MemberLaunchMode::Acp => crate::acp::native_session_id(session_id)
            .or_else(|| saved.as_ref().and_then(|s| s.native_id.clone())),
        MemberLaunchMode::Terminal => saved.as_ref().and_then(|s| s.native_id.clone()),
    };
    let protocol = match member.launch_mode {
        MemberLaunchMode::Acp => crate::acp::session_protocol_str(session_id).or_else(|| {
            saved.as_ref().map(|s| match s.protocol {
                crate::acp::ProtocolPreference::Auto => "auto",
                crate::acp::ProtocolPreference::V1Only => "v1",
            })
        }),
        MemberLaunchMode::Terminal => Some("terminal"),
    };
    let _ = store::set_member_recovery_anchor(
        db,
        team_id,
        member_id,
        Some(session_id),
        native_id.as_deref(),
        saved.as_ref().and_then(|s| s.account_id.as_deref()),
        saved.as_ref().and_then(|s| s.context_id.as_deref()),
        protocol,
        false,
    );
    emit_team_updated(team_id);
    if member.launch_mode == MemberLaunchMode::Acp {
        idle::dispatch(Arc::clone(db), team_id.to_owned(), member_id.to_owned(), session_id.to_owned());
    }
    store::get_member(db, member_id).or(Ok(updated))
}

pub fn stop_member(
    db: &Database,
    team_id: &str,
    member_id: &str,
) -> Result<TeamMemberRecord, String> {
    let member = store::get_member(db, member_id)?;
    if member.team_id != team_id {
        return Err("成员不属于指定团队".into());
    }
    runtime().tokens.revoke_member(team_id, member_id);
    unregister_member_sessions(team_id, member_id);
    if let Some(session_id) = member.session_id.as_deref() {
        store::mark_session_disconnected(db, session_id)?;
        launching::close_member(db, &member);
    }
    let updated = store::set_member_status(db, team_id, member_id, MemberStatus::Stopped)?;
    stop_ipc_if_idle();
    emit_team_updated(team_id);
    Ok(updated)
}

pub fn update_limits(db: &Database, team_id: &str, limits: store::TeamLimits) -> Result<TeamRecord, String> {
    let team = store::update_limits(db, team_id, limits)?;
    emit_team_updated(team_id);
    Ok(team)
}

pub fn pause_team(db: &Database, team_id: &str, reason: Option<&str>) -> Result<TeamRecord, String> {
    let updated = store::update_team_status(
        db,
        team_id,
        TeamStatus::Paused,
        reason.or(Some("已手动暂停全队")),
    )?;
    emit_team_updated(team_id);
    Ok(updated)
}

pub fn resume_team(db: &Arc<Database>, team_id: &str) -> Result<(TeamRecord, Vec<String>), String> {
    feature::require(db)?;
    if runtime().tokens.has_team(team_id) && !is_ipc_running() {
        ensure_ipc_running(db)?;
    }
    store::update_team_status(db, team_id, TeamStatus::Active, None)?;
    let cycle = scheduler::dispatch_ready_or_kickoff(
        db,
        &LiveWakeTransport,
        team_id,
    )?;
    emit_team_updated(team_id);
    Ok((store::get_team(db, team_id)?, cycle.dispatched_tasks))
}

pub fn disband_team(db: &Database, team_id: &str) -> Result<TeamRecord, String> {
    end_team(db, team_id, TeamStatus::Disbanded, Some("团队已解散"))
}

pub fn complete_team(db: &Database, team_id: &str) -> Result<TeamRecord, String> {
    end_team(db, team_id, TeamStatus::Completed, None)
}

fn end_team(db: &Database, team_id: &str, status: TeamStatus, reason: Option<&str>) -> Result<TeamRecord, String> {
    let members = store::list_members(db, team_id)?;
    let updated = store::update_team_status(db, team_id, status, reason)?;
    runtime().tokens.revoke_team(team_id);
    unregister_team_sessions(team_id);
    clear_team_attachments(team_id);
    for member in &members {
        launching::close_member(db, member);
    }
    stop_ipc_if_idle();
    emit_team_updated(team_id);
    Ok(updated)
}

pub fn create_tasks(
    db: &Database,
    team_id: &str,
    inputs: &[CreateTeamTaskInput],
) -> Result<(Vec<TeamTaskRecord>, Vec<String>), String> {
    let created = store::create_tasks_batch(db, team_id, inputs)?;
    let dispatched = scheduler::try_auto_dispatch_ready_tasks(
        db,
        &LiveWakeTransport,
        team_id,
    )?;
    emit_team_updated(team_id);
    Ok((created, dispatched))
}

pub fn update_task(
    db: &Database,
    team_id: &str,
    task_id: &str,
    patch: UpdateTeamTaskInput,
) -> Result<TeamTaskRecord, String> {
    feature::require(db)?;
    let updated = store::update_task(db, team_id, task_id, patch)?;
    if updated.status == TaskStatus::Ready {
        scheduler::try_auto_dispatch_ready_tasks(db, &LiveWakeTransport, team_id)?;
    }
    emit_team_updated(team_id);
    Ok(updated)
}

pub fn claim_task(
    db: &Database,
    team_id: &str,
    task_id: &str,
    member_id: &str,
) -> Result<ClaimOutcome, String> {
    let outcome = store::claim_task_atomic(db, team_id, task_id, member_id)?;
    emit_team_updated(team_id);
    Ok(outcome)
}

pub fn complete_task(
    db: &Database,
    team_id: &str,
    actor_member_id: Option<&str>,
    task_id: &str,
    result_summary: &str,
    reviewer_decision: Option<&str>,
    reviewer_notes: Option<&str>,
) -> Result<CompleteTaskResult, String> {
    feature::require(db)?;
    let result = scheduler::handle_complete_task(
        db,
        &LiveWakeTransport,
        team_id,
        actor_member_id,
        task_id,
        result_summary,
        reviewer_decision,
        reviewer_notes,
        &[],
    )?;
    emit_team_updated(team_id);
    Ok(result)
}

pub fn approve_task_gate(
    db: &Database,
    team_id: &str,
    task_id: &str,
    note: Option<&str>,
    expected: scheduler::GateAttempt,
) -> Result<CompleteTaskResult, String> {
    feature::require(db)?;
    let result = scheduler::approve_task_gate_human(
        db,
        &LiveWakeTransport,
        team_id,
        task_id,
        note,
        expected,
    )?;
    emit_team_updated(team_id);
    Ok(result)
}

pub fn retry_task(
    db: &Database,
    team_id: &str,
    task_id: &str,
    reassign_member_id: Option<Option<&str>>,
) -> Result<(TeamTaskRecord, Vec<String>), String> {
    feature::require(db)?;
    let (task, _) = store::transition_task_status(
        db,
        team_id,
        task_id,
        TaskStatus::Ready,
        Some("人工触发任务重试"),
        reassign_member_id,
    )?;
    let dispatched = if task.status == TaskStatus::Ready {
        scheduler::try_auto_dispatch_ready_tasks(
            db,
            &LiveWakeTransport,
            team_id,
        )?
    } else {
        Vec::new()
    };
    emit_team_updated(team_id);
    Ok((task, dispatched))
}

pub fn reassign_task(
    db: &Database,
    team_id: &str,
    task_id: &str,
    member_id: Option<&str>,
) -> Result<(TeamTaskRecord, Vec<String>), String> {
    feature::require(db)?;
    let task = store::reassign_task(db, team_id, task_id, member_id)?;
    let dispatched = if task.status == TaskStatus::Ready {
        scheduler::try_auto_dispatch_ready_tasks(
            db,
            &LiveWakeTransport,
            team_id,
        )?
    } else {
        Vec::new()
    };
    emit_team_updated(team_id);
    Ok((task, dispatched))
}

pub fn skip_task(
    db: &Database,
    team_id: &str,
    task_id: &str,
    reason: Option<&str>,
    mode: SkipTaskMode,
) -> Result<TeamTaskRecord, String> {
    feature::require(db)?;
    let (task, unlocked) = store::skip_task(db, team_id, task_id, reason, mode)?;
    if !unlocked.is_empty() {
        let _ = scheduler::try_auto_dispatch_ready_tasks(db, &LiveWakeTransport, team_id);
    }
    emit_team_updated(team_id);
    Ok(task)
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RecoveredMemberOutcome {
    pub member_id: String,
    pub member_name: String,
    pub session_id: String,
    pub native_session_id: Option<String>,
    pub resumed_native: bool,
    pub worktree_path: String,
    pub detail: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FailedMemberRecovery {
    pub member_id: String,
    pub member_name: String,
    pub code: String,
    pub detail: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TeamRecoveryReport {
    pub team_id: String,
    pub team_name: String,
    pub recovered: Vec<RecoveredMemberOutcome>,
    pub degraded_to_fresh: Vec<RecoveredMemberOutcome>,
    pub failed: Vec<FailedMemberRecovery>,
    pub resumed_tasks: Vec<String>,
    pub dispatched_tasks: Vec<String>,
}

/// Core R1 recovery orchestrator (shared by production desktop command and tests).
/// Starts lazy IPC, validates worktree existence, attempts native session resume
/// with `cost_watermark_usd` backfill, degrades gracefully to a fresh session in
/// the same worktree with a bounded (`<= 4 KiB`) zero-secret breakpoint summary,
/// migrates saved queues/drafts/attachments, restores paused tasks, and kicks off
/// scheduling.
pub fn recover_team_with_launcher(
    db: &Arc<Database>,
    team_id: &str,
    member_ids: Option<&[String]>,
    launcher: &dyn launching::MemberRecoveryLauncher,
    transport: &dyn WakeTransport,
) -> Result<TeamRecoveryReport, String> {
    feature::require(db)?;
    let detail = store::get_team_detail(db, team_id)?;
    let team = detail.team.clone();
    if !team.status.is_live() {
        return Err("团队已结束，无法恢复".into());
    }

    let targets: Vec<TeamMemberRecord> = match member_ids.filter(|ids| !ids.is_empty()) {
        Some(requested) => detail
            .members
            .iter()
            .filter(|m| requested.iter().any(|id| id == &m.id) && m.session_id.is_none())
            .cloned()
            .collect(),
        None => {
            let paused: Vec<_> = detail
                .members
                .iter()
                .filter(|m| m.session_id.is_none() && m.status == MemberStatus::Paused)
                .cloned()
                .collect();
            if !paused.is_empty() {
                paused
            } else {
                // If no member is in `paused` (e.g. brand-new or all idle offline),
                // recover offline idle/failed members when recovering a team.
                detail
                    .members
                    .iter()
                    .filter(|m| m.session_id.is_none() && m.status != MemberStatus::Stopped)
                    .cloned()
                    .collect()
            }
        }
    };

    let mut report = TeamRecoveryReport {
        team_id: team.id.clone(),
        team_name: team.name.clone(),
        ..Default::default()
    };

    let mut recovered_member_ids: Vec<String> = Vec::new();

    for member in targets {
        // Validate target worktree / workspace directory exists on disk before
        // spawning anything. Never silently recreate in the wrong directory.
        let (target_dir, missing_is_worktree) = if !member.shared_directory {
            if let Some(wt) = member.worktree_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                (wt.to_owned(), true)
            } else {
                (team.workspace_dir.trim().to_owned(), false)
            }
        } else {
            (team.workspace_dir.trim().to_owned(), false)
        };
        if target_dir.is_empty() || !std::path::Path::new(&target_dir).is_dir() {
            let detail_msg = if missing_is_worktree {
                format!(
                    "成员「{}」的原独立工作树不存在（{}），已阻止在错误目录启动；请重建工作树或改派任务",
                    member.name, target_dir
                )
            } else {
                format!(
                    "成员「{}」的工作目录不存在（{}），请检查目录后重试",
                    member.name, target_dir
                )
            };
            report.failed.push(FailedMemberRecovery {
                member_id: member.id.clone(),
                member_name: member.name.clone(),
                code: "worktree_missing".into(),
                detail: detail_msg,
            });
            continue;
        }

        let profile = match crate::acp::AcpPermissionProfile::parse(&member.permission_profile) {
            Some(p) => p,
            None => {
                report.failed.push(FailedMemberRecovery {
                    member_id: member.id.clone(),
                    member_name: member.name.clone(),
                    code: "invalid_profile".into(),
                    detail: "成员权限档位无效".into(),
                });
                continue;
            }
        };

        let saved_session = member
            .last_session_id
            .as_deref()
            .and_then(|old_id| crate::workbench_restore::get(db, old_id).ok().flatten());
        let native_session_id = member
            .native_session_id
            .clone()
            .or_else(|| saved_session.as_ref().and_then(|s| s.native_id.clone()));
        let account_id = member
            .resume_account_id
            .clone()
            .or_else(|| saved_session.as_ref().and_then(|s| s.account_id.clone()));
        let context_id = member
            .resume_context_id
            .clone()
            .or_else(|| saved_session.as_ref().and_then(|s| s.context_id.clone()));
        let protocol = member
            .resume_protocol
            .as_deref()
            .map(|p| launching::parse_protocol_preference(Some(p)))
            .or_else(|| saved_session.as_ref().map(|s| s.protocol))
            .unwrap_or_default();

        let mut ctx = match prepare_member_launch(db, team_id, &member.id) {
            Ok(ctx) => ctx,
            Err(err) => {
                report.failed.push(FailedMemberRecovery {
                    member_id: member.id.clone(),
                    member_name: member.name.clone(),
                    code: "ipc_prepare_failed".into(),
                    detail: err,
                });
                continue;
            }
        };

        // Phase 1: attempt native session resume with cost_watermark_usd backfill.
        let mut degrade_reason: Option<String> = None;
        let launch_result = if native_session_id.is_some() {
            ctx.initial_cost_watermark_usd = member.cost_watermark_usd;
            let spec = launching::RecoveryLaunchSpec {
                team: team.clone(),
                member: member.clone(),
                context: ctx.clone(),
                directory: target_dir.clone(),
                profile,
                native_session_id: native_session_id.clone(),
                account_id: account_id.clone(),
                context_id: context_id.clone(),
                protocol,
                saved_session: saved_session.clone(),
            };
            match launcher.launch_member(&spec, true) {
                Ok(outcome) => Ok((spec, outcome)),
                Err(reason) => {
                    degrade_reason = Some(reason);
                    // Phase 2: degrade gracefully to a fresh session in the SAME worktree.
                    ctx.initial_cost_watermark_usd = 0.0;
                    let fresh_spec = launching::RecoveryLaunchSpec {
                        team: team.clone(),
                        member: member.clone(),
                        context: ctx.clone(),
                        directory: target_dir.clone(),
                        profile,
                        native_session_id: None,
                        account_id: account_id.clone(),
                        context_id: context_id.clone(),
                        protocol,
                        saved_session: saved_session.clone(),
                    };
                    launcher
                        .launch_member(&fresh_spec, false)
                        .map(|outcome| (fresh_spec, outcome))
                }
            }
        } else {
            degrade_reason = Some("原会话未记录原生会话标识，已新建会话并投递断点摘要".into());
            ctx.initial_cost_watermark_usd = 0.0;
            let fresh_spec = launching::RecoveryLaunchSpec {
                team: team.clone(),
                member: member.clone(),
                context: ctx.clone(),
                directory: target_dir.clone(),
                profile,
                native_session_id: None,
                account_id: account_id.clone(),
                context_id: context_id.clone(),
                protocol,
                saved_session: saved_session.clone(),
            };
            launcher
                .launch_member(&fresh_spec, false)
                .map(|outcome| (fresh_spec, outcome))
        };

        let (spec, outcome) = match launch_result {
            Ok(pair) => pair,
            Err(err) => {
                abort_member_launch(&ctx.token);
                report.failed.push(FailedMemberRecovery {
                    member_id: member.id.clone(),
                    member_name: member.name.clone(),
                    code: "launch_failed".into(),
                    detail: err,
                });
                continue;
            }
        };

        // Migrate saved queue, drafts, workspace context & mobile uploads from old session.
        if let Some(old_id) = member.last_session_id.as_deref() {
            let _ = crate::workbench_restore::migrate_team_session_state(
                db,
                old_id,
                &outcome.session_id,
                &member.tool_id,
                outcome.native_session_id.as_deref(),
            );
        }

        // Insert bounded (<= 4 KiB) zero-secret breakpoint summary BEFORE binding
        // the degraded fresh session so `bind_member_session`'s background idle
        // dispatch (e.g. on an already-active team) never races ahead of the summary.
        let inserted_summary_id = if !outcome.resumed_native {
            let member_tasks: Vec<TeamTaskRecord> = detail
                .tasks
                .iter()
                .filter(|t| {
                    !t.status.is_terminal()
                        && (t.claimed_by_member_id.as_deref() == Some(member.id.as_str())
                            || t.assigned_member_id.as_deref() == Some(member.id.as_str())
                            || (member.is_lead && t.status == TaskStatus::Paused))
                })
                .cloned()
                .collect();
            let unread =
                store::read_inbox(db, team_id, &member.id, false, false).unwrap_or_default();
            let summary = scheduler::format_recovery_breakpoint_summary(
                &team,
                &member,
                &member_tasks,
                &unread,
            );
            store::insert_mailbox(
                db,
                store::InsertMailboxParams {
                    team_id,
                    from_member_id: None,
                    to_member_id: Some(&member.id),
                    task_id: member_tasks.first().map(|t| t.id.as_str()),
                    kind: MailboxKind::System,
                    subject: "断点恢复摘要",
                    body: &summary,
                    delivery_state: DeliveryState::Deferred,
                },
            )
            .ok()
            .map(|msg| msg.id)
        } else {
            None
        };

        let bound = match launcher.bind_member(db, &spec, &outcome) {
            Ok(updated) => updated,
            Err(err) => {
                if let Some(summary_id) = inserted_summary_id.as_deref() {
                    let _ = store::delete_mailbox_message(db, team_id, summary_id);
                }
                abort_member_launch(&ctx.token);
                report.failed.push(FailedMemberRecovery {
                    member_id: member.id.clone(),
                    member_name: member.name.clone(),
                    code: "bind_failed".into(),
                    detail: err,
                });
                continue;
            }
        };

        // Record updated anchors; reset cost watermark to 0 when degraded to a fresh session.
        let protocol_label = match outcome.interaction {
            crate::launch::InteractionMode::Terminal => Some("terminal"),
            crate::launch::InteractionMode::Acp => Some(match protocol {
                crate::acp::ProtocolPreference::Auto => "auto",
                crate::acp::ProtocolPreference::V1Only => "v1",
            }),
        };
        let _ = store::set_member_recovery_anchor(
            db,
            team_id,
            &member.id,
            Some(&outcome.session_id),
            outcome.native_session_id.as_deref(),
            account_id.as_deref(),
            context_id.as_deref(),
            protocol_label,
            !outcome.resumed_native,
        );

        recovered_member_ids.push(member.id.clone());
        let item = RecoveredMemberOutcome {
            member_id: bound.id.clone(),
            member_name: bound.name.clone(),
            session_id: outcome.session_id.clone(),
            native_session_id: outcome.native_session_id.clone(),
            resumed_native: outcome.resumed_native,
            worktree_path: outcome.directory.clone(),
            detail: outcome.detail.clone().or(degrade_reason.clone()),
        };
        if outcome.resumed_native {
            report.recovered.push(item);
        } else {
            report.degraded_to_fresh.push(item);
        }
    }

    let has_online_member = !recovered_member_ids.is_empty()
        || store::list_members(db, team_id)?
            .iter()
            .any(|m| m.session_id.is_some());

    if has_online_member {
        report.resumed_tasks = store::finalize_team_recovery(db, team_id, &recovered_member_ids)?;
        let cycle = scheduler::dispatch_ready_or_kickoff(db, transport, team_id)?;
        report.dispatched_tasks = cycle.dispatched_tasks;
    }

    emit_team_updated(team_id);
    Ok(report)
}

/// Automatically recover all teams that were active prior to restart when BOTH
/// `agent_teams_enabled` and `agent_teams_auto_resume` are enabled. Manually
/// paused teams (`preRestartActive != true`) are never touched.
pub fn auto_resume_pending_with_launcher(
    db: &Arc<Database>,
    launcher: &dyn launching::MemberRecoveryLauncher,
    transport: &dyn WakeTransport,
) -> Result<Vec<TeamRecoveryReport>, String> {
    let enabled = db.with_read_connection(|conn| {
        Ok(Database::agent_teams_enabled(conn)? && Database::agent_teams_auto_resume(conn)?)
    })?;
    if !enabled {
        return Ok(Vec::new());
    }
    let team_ids = store::list_pre_restart_active_team_ids(db)?;
    let mut reports = Vec::with_capacity(team_ids.len());
    for team_id in team_ids {
        match recover_team_with_launcher(db, &team_id, None, launcher, transport) {
            Ok(report) => reports.push(report),
            Err(detail) => reports.push(TeamRecoveryReport {
                team_id: team_id.clone(),
                team_name: String::new(),
                failed: vec![FailedMemberRecovery {
                    member_id: String::new(),
                    member_name: String::new(),
                    code: "team_recovery_failed".into(),
                    detail,
                }],
                ..Default::default()
            }),
        }
    }
    Ok(reports)
}

#[allow(clippy::too_many_arguments)]
pub fn send_message(
    db: &Database,
    team_id: &str,
    from_member_id: Option<&str>,
    to_member_id: Option<&str>,
    task_id: Option<&str>,
    kind: MailboxKind,
    subject: &str,
    body: &str,
) -> Result<SendMessageResult, String> {
    post_message(db, store::InsertMailboxParams {
        team_id, from_member_id, to_member_id, task_id, kind, subject, body,
        delivery_state: DeliveryState::Deferred,
    })
}

pub fn post_message(db: &Database, input: store::InsertMailboxParams<'_>) -> Result<SendMessageResult, String> {
    post_message_with_attachments(db, input, Vec::new())
}

pub fn post_message_with_attachments(
    db: &Database,
    mut input: store::InsertMailboxParams<'_>,
    attachments: Vec<crate::acp::AcpAttachment>,
) -> Result<SendMessageResult, String> {
    crate::acp::validate_team_attachments(&attachments)?;
    if input.to_member_id.is_none() && input.kind == MailboxKind::Direct {
        input.kind = MailboxKind::Broadcast;
    }
    feature::require(db)?;
    let fallback_body = if input.body.trim().is_empty() && !attachments.is_empty() {
        Some(format!("已附带 {} 项附件", attachments.len()))
    } else {
        None
    };
    let stage_attachments =
        !attachments.is_empty() && input.delivery_state != DeliveryState::InboxOnly;
    let effective_input = store::InsertMailboxParams {
        body: fallback_body.as_deref().unwrap_or(input.body),
        ..input
    };
    let message = store::insert_mailbox(db, effective_input)?;
    if stage_attachments {
        stage_message_attachments(&message.team_id, &message.id, attachments);
    }
    let result = scheduler::deliver_message(db, &LiveWakeTransport, message)?;
    emit_mailbox_event(&result.message);
    emit_team_updated(&result.message.team_id);
    Ok(result)
}

pub fn read_inbox(
    db: &Database,
    team_id: &str,
    member_id: &str,
    include_read: bool,
    mark_read: bool,
) -> Result<Vec<TeamMailboxRecord>, String> {
    let messages = store::read_inbox(db, team_id, member_id, include_read, mark_read)?;
    if mark_read && !messages.is_empty() {
        emit_team_updated(team_id);
    }
    Ok(messages)
}

pub fn list_mailbox(
    db: &Database,
    team_id: &str,
    limit: usize,
) -> Result<Vec<TeamMailboxRecord>, String> {
    store::list_mailbox(db, team_id, limit)
}

pub fn check_lease_conflicts(
    db: &Database,
    team_id: &str,
    member_id: &str,
    task_id: &str,
) -> Result<Vec<LeaseConflict>, String> {
    store::check_lease_conflicts(db, team_id, member_id, task_id)
}

pub fn record_member_usage(
    db: &Database,
    team_id: &str,
    member_id: &str,
    delta_tokens: u64,
    delta_cost_usd: f64,
) -> Result<bool, String> {
    let tripped = store::record_member_usage(db, team_id, member_id, delta_tokens, delta_cost_usd)?;
    emit_team_updated(team_id);
    Ok(tripped)
}

/// IPC request handler shared between production broker and integration tests.
pub struct BrokerHandler {
    pub db: Arc<Database>,
    pub transport: Arc<dyn WakeTransport>,
}

impl TeamIpcHandler for BrokerHandler {
    fn handle(&self, grant: MemberTokenGrant, operation: TeamIpcOperation) -> TeamIpcResponse {
        match self.dispatch(grant, operation) {
            Ok(data) => TeamIpcResponse::success(data),
            Err(message) if message == feature::DISABLED => {
                TeamIpcResponse::failure(ipc::CODE_ERROR, feature::MEMBER_PAUSED)
            }
            Err(message) => TeamIpcResponse::failure(ipc::CODE_ERROR, message),
        }
    }
}

impl BrokerHandler {
    fn dispatch(
        &self,
        grant: MemberTokenGrant,
        operation: TeamIpcOperation,
    ) -> Result<Value, String> {
        feature::require(&self.db)?;
        let team_id = &grant.team_id;
        let member_id = &grant.member_id;
        let request = store::Request::from_operation(&grant, &operation)?;
        match operation {
            TeamIpcOperation::TeamStatus { offset } => store::context::status(&self.db, team_id, member_id, offset),
            TeamIpcOperation::ListReadyTasks { offset } => {
                store::context::ready_page(&self.db, team_id, member_id, offset)
            }
            TeamIpcOperation::TaskContext { task_id } => {
                store::context::task_context(&self.db, team_id, &task_id)
            }
            TeamIpcOperation::CreateTasks { tasks, .. } => {
                // Security guardrail (R1): untrusted agent members may never configure
                // host-executed `VerificationGate::Command` via the coordination IPC.
                // Command gates are strictly desktop/human-configured.
                if tasks.iter().any(|task| {
                    matches!(task.verification_gate, Some(VerificationGate::Command { .. }))
                }) {
                    return Err(
                        "Agent 成员不可通过团队协调通道提交 command 类型验证门禁；仅允许桌面端人工配置命令门禁或使用 reviewer 门禁"
                            .into(),
                    );
                }
                let (created, replayed) = store::create_tasks_once(
                    &self.db, team_id, &tasks, Some(member_id), request.as_ref(),
                )?;
                let dispatched = if replayed {
                    Vec::new()
                } else {
                    let result = scheduler::try_auto_dispatch_ready_tasks(
                        &self.db, self.transport.as_ref(), team_id,
                    );
                    emit_team_updated(team_id);
                    result?
                };
                Ok(json!({
                    "replayed": replayed,
                    "tasks": created.iter().zip(&tasks).map(|(task, input)| json!({
                        "id": task.id, "clientKey": input.client_key, "title": task.title,
                        "updatedAt": task.updated_at,
                        "status": if dispatched.contains(&task.id) { TaskStatus::InProgress } else { task.status },
                    })).collect::<Vec<_>>(),
                    "autoDispatched": dispatched,
                }))
            }
            TeamIpcOperation::UpdateTask { patch } => {
                let task = store::update_task_as_lead(&self.db, team_id, member_id, patch)?;
                let dispatched = task.status == TaskStatus::Ready
                    && scheduler::try_auto_dispatch_ready_tasks(
                        &self.db, self.transport.as_ref(), team_id,
                    )?.contains(&task.id);
                emit_team_updated(team_id);
                Ok(json!({
                    "taskId": task.id, "updatedAt": task.updated_at,
                    "status": if dispatched { TaskStatus::InProgress } else { task.status },
                }))
            }
            TeamIpcOperation::ClaimTask { task_id } => {
                let outcome = store::claim_task_atomic(&self.db, team_id, &task_id, member_id)?;
                emit_team_updated(team_id);
                match outcome {
                    ClaimOutcome::Claimed { contract, leases, .. } => Ok(json!({
                        "outcome": "claimed",
                        "contract": store::context::member_contract(&contract),
                        "leaseCount": leases.len(),
                    })),
                    ClaimOutcome::LeaseConflict { conflicts } => Ok(json!({
                        "outcome": "lease_conflict", "conflictCount": conflicts.len(),
                        "conflicts": &conflicts[..conflicts.len().min(4)],
                    })),
                    other => serde_json::to_value(other).map_err(|e| e.to_string()),
                }
            }
            TeamIpcOperation::CompleteTask {
                task_id,
                result_summary,
                reviewer_decision,
                reviewer_notes,
            } => {
                let result = scheduler::handle_complete_task(
                    &self.db,
                    self.transport.as_ref(),
                    team_id,
                    Some(member_id),
                    &task_id,
                    &result_summary,
                    reviewer_decision.as_deref(),
                    reviewer_notes.as_deref(),
                    &[],
                )?;
                emit_team_updated(team_id);
                Ok(json!({
                    "task": { "id": result.task.id, "status": result.task.status,
                        "gateRetries": result.task.gate_retries },
                    "diagnostic": result.task.last_gate_diagnostic,
                    "unlockedTaskCount": result.unlocked_tasks.len(),
                    "unlockedTasks": result.unlocked_tasks.iter().take(8)
                        .map(|task| json!({ "id": task.id, "title": task.title }))
                        .collect::<Vec<_>>(),
                    "autoDispatched": result.auto_dispatched,
                    "escalatedToHuman": result.escalated_to_human,
                }))
            }
            TeamIpcOperation::SendMessage { to_member_id, task_id, subject, body, inbox_only, .. } => {
                let kind = if to_member_id.is_some() {
                    MailboxKind::Direct
                } else {
                    MailboxKind::Broadcast
                };
                let (message, replayed) = store::insert_mailbox_once(
                    &self.db,
                    store::InsertMailboxParams {
                        team_id,
                        from_member_id: Some(member_id),
                        to_member_id: to_member_id.as_deref(),
                        task_id: task_id.as_deref(),
                        kind,
                        subject: subject.as_deref().unwrap_or(""),
                        body: &body,
                        delivery_state: if inbox_only { DeliveryState::InboxOnly } else { DeliveryState::Deferred },
                    },
                    request.as_ref(),
                )?;
                let result = if replayed {
                    SendMessageResult {
                        message, deliveries: Vec::new(), circuit_breaker_tripped: false,
                    }
                } else {
                    let result = scheduler::deliver_message(&self.db, self.transport.as_ref(), message);
                    emit_team_updated(team_id);
                    let result = result?;
                    emit_mailbox_event(&result.message);
                    result
                };
                Ok(json!({
                    "replayed": replayed,
                    "message": { "id": result.message.id, "deliveryState": result.message.delivery_state },
                    "deliveries": result.deliveries,
                    "circuitBreakerTripped": result.circuit_breaker_tripped,
                }))
            }
            TeamIpcOperation::ReadInbox { include_read, message_id, before_message_id } => {
                let page = store::read_inbox_page(
                    &self.db, team_id, member_id, include_read,
                    message_id.as_deref(), before_message_id.as_deref(),
                )?;
                if page.changed {
                    emit_team_updated(team_id);
                }
                Ok(json!({
                    "messages": page.messages, "mayHaveMore": page.has_more,
                    "nextBeforeMessageId": page.next_before,
                }))
            }
        }
    }
}

/// Helper to create a `DeliveryState` summary for testing / diagnostics.
#[allow(dead_code)]
pub fn delivery_state_label(state: DeliveryState) -> &'static str {
    state.as_str()
}

#[cfg(test)]
mod tests {
    mod coordination;
    mod feature_switch;
    mod long_run;
    mod recovery;
    mod views;

    use super::*;
    use std::collections::HashMap;
    use std::sync::{Arc, Barrier, Mutex};
    use tempfile::tempdir;

    use crate::team::dag::{VerificationGate, MAX_MAILBOX_BODY_BYTES};
    use crate::team::scheduler::WakeDelivery;

    #[derive(Default)]
    struct MockWakeTransport {
        wakes: Mutex<Vec<(String, String)>>,
        active_turns: Mutex<Option<Vec<TurnPermit>>>,
        waiting_approval: Mutex<std::collections::HashSet<String>>,
        busy_ptys: Mutex<std::collections::HashSet<String>>,
        busy_acps: Mutex<std::collections::HashSet<String>>,
        idle_members: Mutex<std::collections::HashSet<String>>,
    }

    impl MockWakeTransport {
        fn set_idle(&self, member_id: &str) {
            self.idle_members.lock().unwrap().insert(member_id.to_owned());
        }
        fn set_waiting_approval(&self, member_id: &str, waiting: bool) {
            let mut set = self.waiting_approval.lock().unwrap();
            if waiting {
                set.insert(member_id.to_owned());
            } else {
                set.remove(member_id);
            }
        }
        fn set_busy_pty(&self, member_id: &str, busy: bool) {
            let mut set = self.busy_ptys.lock().unwrap();
            if busy {
                set.insert(member_id.to_owned());
            } else {
                set.remove(member_id);
            }
        }
        fn set_busy_acp(&self, member_id: &str, busy: bool) {
            let mut set = self.busy_acps.lock().unwrap();
            if busy {
                set.insert(member_id.to_owned());
            } else {
                set.remove(member_id);
            }
        }
        fn wake_log(&self) -> Vec<(String, String)> {
            self.wakes.lock().unwrap().clone()
        }
    }

    impl WakeTransport for MockWakeTransport {
        fn deliver_wake(
            &self,
            member: &TeamMemberRecord,
            wake_prompt: &str,
            permit: TurnPermit,
        ) -> WakeDelivery {
            if self.waiting_approval.lock().unwrap().contains(&member.id) {
                return WakeDelivery::Deferred {
                    reason: "waiting_approval".into(),
                };
            }
            if member.launch_mode == MemberLaunchMode::Terminal
                && self.busy_ptys.lock().unwrap().contains(&member.id)
            {
                return WakeDelivery::Deferred {
                    reason: "pty_busy".into(),
                };
            }
            if let Some(turns) = self.active_turns.lock().unwrap().as_mut() {
                turns.push(permit);
            }
            self.wakes
                .lock()
                .unwrap()
                .push((member.id.clone(), wake_prompt.to_owned()));
            if member.launch_mode == MemberLaunchMode::Acp
                && self.busy_acps.lock().unwrap().contains(&member.id)
            {
                return WakeDelivery::Queued;
            }
            WakeDelivery::Delivered
        }

        fn is_member_waiting_approval(&self, member: &TeamMemberRecord) -> bool {
            self.waiting_approval.lock().unwrap().contains(&member.id)
        }

        fn is_member_idle_for_dispatch(
            &self,
            member: &TeamMemberRecord,
        ) -> bool {
            if member.status != MemberStatus::Idle {
                return false;
            }
            if self.waiting_approval.lock().unwrap().contains(&member.id) {
                return false;
            }
            if member.launch_mode == MemberLaunchMode::Terminal
                && self.busy_ptys.lock().unwrap().contains(&member.id)
            {
                return false;
            }
            self.idle_members.lock().unwrap().contains(&member.id)
        }
    }

    fn open_test_db() -> (tempfile::TempDir, Arc<Database>) {
        let dir = tempdir().unwrap();
        let db = Arc::new(Database::open(&dir.path().join("team-test.db")).unwrap());
        db.update_preferences(|p| p.agent_teams_enabled = true).unwrap();
        (dir, db)
    }

    fn sample_team_input(workspace: &str) -> CreateTeamInput {
        CreateTeamInput {
            name: "Cross-CLI Team".into(),
            goal: "Ship feature with independent review".into(),
            project_id: Some("proj-1".into()),
            workspace_dir: workspace.to_owned(),
            max_concurrency: Some(2),
            max_auto_rounds: Some(3),
            max_gate_retries: Some(2),
            cost_budget_usd: Some(5.0),
            config: None,
            base_ref: None,
            initial_attachments: Vec::new(),
            members: vec![
                CreateTeamMemberInput {
                    id: Some("lead".into()),
                    name: "Lead".into(),
                    role: "planner".into(),
                    role_prompt: "Split work into DAG tasks".into(),
                    is_lead: true,
                    tool_id: "claude".into(),
                    launch_mode: MemberLaunchMode::Acp,
                    model: None,
                    permission_profile: "manual".into(),
                    worktree_path: None,
                    shared_directory: true,
                },
                CreateTeamMemberInput {
                    id: Some("worker-a".into()),
                    name: "Worker A".into(),
                    role: "worker".into(),
                    role_prompt: "Implement backend".into(),
                    is_lead: false,
                    tool_id: "codex".into(),
                    launch_mode: MemberLaunchMode::Acp,
                    model: None,
                    permission_profile: "workspace_safe".into(),
                    worktree_path: None,
                    shared_directory: true,
                },
                CreateTeamMemberInput {
                    id: Some("worker-b".into()),
                    name: "Worker B".into(),
                    role: "reviewer".into(),
                    role_prompt: "Verify in terminal".into(),
                    is_lead: false,
                    tool_id: "opencode".into(),
                    launch_mode: MemberLaunchMode::Terminal,
                    model: None,
                    permission_profile: "manual".into(),
                    worktree_path: None,
                    shared_directory: true,
                },
            ],
            tasks: Vec::new(),
        }
    }

    #[test]
    fn dag_cycle_rejection_and_atomic_double_claim_prevention() {
        let (_dir, db) = open_test_db();
        let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
        let team_id = &detail.team.id;

        // Creating cyclic batch T1 <-> T2 must fail atomically with zero tasks written.
        let cyclic = store::create_tasks_batch(
            &db,
            team_id,
            &[
                CreateTeamTaskInput {
                    client_key: Some("t1".into()),
                    title: "Task 1".into(),
                    depends_on: vec!["t2".into()],
                    ..Default::default()
                },
                CreateTeamTaskInput {
                    client_key: Some("t2".into()),
                    title: "Task 2".into(),
                    depends_on: vec!["t1".into()],
                    ..Default::default()
                },
            ],
        );
        assert!(cyclic.is_err());
        assert!(store::get_team_detail(&db, team_id).unwrap().tasks.is_empty());

        // Create valid DAG: T1 -> T2.
        let created = store::create_tasks_batch(
            &db,
            team_id,
            &[
                CreateTeamTaskInput {
                    client_key: Some("t1".into()),
                    title: "Implement auth".into(),
                    goal: "Add token check".into(),
                    owned_paths: vec!["src/auth".into()],
                    acceptance_criteria: vec!["unit tests pass".into()],
                    ..Default::default()
                },
                CreateTeamTaskInput {
                    client_key: Some("t2".into()),
                    title: "Wire auth route".into(),
                    goal: "Use auth check".into(),
                    depends_on: vec!["t1".into()],
                    owned_paths: vec!["src/routes".into()],
                    ..Default::default()
                },
            ],
        )
        .unwrap();
        assert_eq!(created[0].status, TaskStatus::Ready);
        assert_eq!(created[1].status, TaskStatus::Blocked);

        // Concurrent race between worker-a and worker-b for T1: strictly ONE wins.
        let t1_id = created[0].id.clone();
        let barrier = Arc::new(Barrier::new(2));
        let db1 = db.clone();
        let db2 = db.clone();
        let team1 = team_id.clone();
        let team2 = team_id.clone();
        let task1 = t1_id.clone();
        let task2 = t1_id.clone();
        let b1 = barrier.clone();
        let b2 = barrier.clone();

        let h1 = std::thread::spawn(move || {
            b1.wait();
            store::claim_task_atomic(&db1, &team1, &task1, "worker-a").unwrap()
        });
        let h2 = std::thread::spawn(move || {
            b2.wait();
            store::claim_task_atomic(&db2, &team2, &task2, "worker-b").unwrap()
        });

        let r1 = h1.join().unwrap();
        let r2 = h2.join().unwrap();
        let claimed_count = [&r1, &r2]
            .iter()
            .filter(|r| matches!(r, ClaimOutcome::Claimed { .. }))
            .count();
        let refused_count = [&r1, &r2]
            .iter()
            .filter(|r| matches!(r, ClaimOutcome::AlreadyClaimed { .. }))
            .count();
        assert_eq!(claimed_count, 1, "exactly one member must win atomic claim");
        assert_eq!(refused_count, 1, "second member must be rejected");
    }

    #[test]
    fn path_lease_blocks_shared_directory_overlap_and_allows_separate_worktree() {
        let (_dir, db) = open_test_db();
        let mut input = sample_team_input("/repo");
        // Give worker-b a separate git_worktree only in the second phase.
        let detail = store::create_team(&db, input.clone()).unwrap();
        let team_id = &detail.team.id;

        let tasks = store::create_tasks_batch(
            &db,
            team_id,
            &[
                CreateTeamTaskInput {
                    title: "Edit auth core".into(),
                    owned_paths: vec!["src/auth".into()],
                    ..Default::default()
                },
                CreateTeamTaskInput {
                    title: "Edit auth login".into(),
                    owned_paths: vec!["src/auth/login.rs".into()],
                    ..Default::default()
                },
            ],
        )
        .unwrap();

        let first = store::claim_task_atomic(&db, team_id, &tasks[0].id, "worker-a").unwrap();
        assert!(matches!(first, ClaimOutcome::Claimed { .. }));

        // worker-b shares `/repo` -> MUST be blocked by lease conflict!
        let second = store::claim_task_atomic(&db, team_id, &tasks[1].id, "worker-b").unwrap();
        match second {
            ClaimOutcome::LeaseConflict { conflicts } => {
                assert_eq!(conflicts.len(), 1);
                assert_eq!(conflicts[0].existing_task_id, tasks[0].id);
            }
            other => panic!("expected LeaseConflict, got {other:?}"),
        }

        // Now create a second team where worker-b runs in an isolated git_worktree -> allowed!
        input.members[2].worktree_path = Some("/repo-wt-worker-b".into());
        input.members[2].shared_directory = false;
        input.members[0].id = Some("lead-2".into());
        input.members[1].id = Some("worker-a-2".into());
        input.members[2].id = Some("worker-b-2".into());
        let team2 = store::create_team(&db, input).unwrap();
        let t2 = store::create_tasks_batch(
            &db,
            &team2.team.id,
            &[
                CreateTeamTaskInput {
                    title: "Edit auth core".into(),
                    owned_paths: vec!["src/auth".into()],
                    ..Default::default()
                },
                CreateTeamTaskInput {
                    title: "Edit auth login".into(),
                    owned_paths: vec!["src/auth/login.rs".into()],
                    ..Default::default()
                },
            ],
        )
        .unwrap();
        assert!(matches!(
            store::claim_task_atomic(&db, &team2.team.id, &t2[0].id, "worker-a-2").unwrap(),
            ClaimOutcome::Claimed { .. }
        ));
        assert!(matches!(
            store::claim_task_atomic(&db, &team2.team.id, &t2[1].id, "worker-b-2").unwrap(),
            ClaimOutcome::Claimed { .. }
        ));
    }

    #[test]
    fn command_verification_gate_retries_unlocks_and_escalates() {
        let (dir, db) = open_test_db();
        let detail = store::create_team(&db, sample_team_input(dir.path().to_str().unwrap())).unwrap();
        let team_id = &detail.team.id;
        let transport = MockWakeTransport::default();
        transport.set_idle("worker-a");
        transport.set_idle("worker-b");

        let marker = dir.path().join("gate-pass.flag");
        #[cfg(unix)]
        let (cmd, args) = (
            "/bin/sh".to_owned(),
            vec![
                "-c".to_owned(),
                format!("test -f \"{}\"", marker.display()),
            ],
        );
        #[cfg(windows)]
        let (cmd, args) = (
            "cmd.exe".to_owned(),
            vec![
                "/C".to_owned(),
                format!("if exist \"{}\" (exit /b 0) else (echo missing 1>&2 & exit /b 1)", marker.display()),
            ],
        );

        let tasks = store::create_tasks_batch(
            &db,
            team_id,
            &[
                CreateTeamTaskInput {
                    client_key: Some("t1".into()),
                    title: "Build artifact".into(),
                    owned_paths: vec!["src/mod.rs".into()],
                    verification_gate: Some(VerificationGate::Command {
                        command: cmd.clone(),
                        args: args.clone(),
                        timeout_secs: Some(10),
                        cwd: None,
                    }),
                    max_retries: Some(1),
                    ..Default::default()
                },
                CreateTeamTaskInput {
                    client_key: Some("t2".into()),
                    title: "Downstream task".into(),
                    depends_on: vec!["t1".into()],
                    assigned_member_id: Some("worker-b".into()),
                    ..Default::default()
                },
            ],
        )
        .unwrap();

        assert!(matches!(
            store::claim_task_atomic(&db, team_id, &tasks[0].id, "worker-a").unwrap(),
            ClaimOutcome::Claimed { .. }
        ));

        // 1st attempt: gate fails -> stays in_progress for retry, T2 stays blocked!
        let attempt1 = scheduler::handle_complete_task(
            &db,
            &transport,
            team_id,
            Some("worker-a"),
            &tasks[0].id,
            "first try",
            None,
            None,
            &[],
        )
        .unwrap();
        assert!(!attempt1.escalated_to_human);
        assert_eq!(attempt1.task.status, TaskStatus::InProgress);
        assert_eq!(attempt1.task.gate_retries, 1);
        assert!(attempt1.unlocked_tasks.is_empty());
        assert_eq!(store::get_task(&db, &tasks[1].id).unwrap().status, TaskStatus::Blocked);

        // Now create the marker file so the 2nd attempt passes!
        std::fs::write(&marker, "ok").unwrap();
        let attempt2 = scheduler::handle_complete_task(
            &db,
            &transport,
            team_id,
            Some("worker-a"),
            &tasks[0].id,
            "fixed and verified",
            None,
            None,
            &[],
        )
        .unwrap();
        assert_eq!(attempt2.task.status, TaskStatus::Completed);
        assert_eq!(attempt2.unlocked_tasks.len(), 1);
        assert_eq!(attempt2.unlocked_tasks[0].id, tasks[1].id);
        assert!(attempt2.unlocked_tasks[0].upstream_summary.contains("fixed and verified"));
        // Worker-b was idle and assigned T2 -> auto-dispatched!
        assert_eq!(attempt2.auto_dispatched, vec![tasks[1].id.clone()]);

        // Also test exceeding retry cap -> escalates to waiting_human and releases leases.
        std::fs::remove_file(&marker).unwrap();
        let t3 = store::create_tasks_batch(
            &db,
            team_id,
            &[CreateTeamTaskInput {
                title: "Always failing gate".into(),
                owned_paths: vec!["src/fail.rs".into()],
                verification_gate: Some(VerificationGate::Command {
                    command: cmd,
                    args,
                    timeout_secs: Some(10),
                    cwd: None,
                }),
                max_retries: Some(0),
                ..Default::default()
            }],
        )
        .unwrap();
        assert!(matches!(
            store::claim_task_atomic(&db, team_id, &t3[0].id, "worker-a").unwrap(),
            ClaimOutcome::Claimed { .. }
        ));
        let escalated = scheduler::handle_complete_task(
            &db,
            &transport,
            team_id,
            Some("worker-a"),
            &t3[0].id,
            "still failing",
            None,
            None,
            &[],
        )
        .unwrap();
        assert!(escalated.escalated_to_human);
        assert_eq!(escalated.task.status, TaskStatus::WaitingHuman);
        let detail_after = store::get_team_detail(&db, team_id).unwrap();
        assert!(detail_after.active_leases.iter().all(|l| l.task_id != t3[0].id));
    }

    #[test]
    fn mailbox_limits_pty_busy_deferral_approval_redline_and_circuit_breakers() {
        let (_dir, db) = open_test_db();
        let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
        let team_id = &detail.team.id;
        let transport = MockWakeTransport::default();

        // 1. Oversized (> 8 KiB) Mailbox message must be rejected.
        let oversized = "a".repeat(MAX_MAILBOX_BODY_BYTES + 1);
        let err = scheduler::handle_send_message(
            &db,
            &transport,
            team_id,
            Some("worker-a"),
            Some("worker-b"),
            None,
            MailboxKind::Direct,
            "too big",
            &oversized,
        )
        .unwrap_err();
        assert!(err.contains("8192"));

        // 2. Busy PTY must NOT be blindly injected -> delivery is Deferred!
        transport.set_busy_pty("worker-b", true);
        let pty_deferred = scheduler::handle_send_message(
            &db,
            &transport,
            team_id,
            Some("worker-a"),
            Some("worker-b"),
            None,
            MailboxKind::Direct,
            "check",
            "please inspect output",
        )
        .unwrap();
        assert_eq!(pty_deferred.message.delivery_state, DeliveryState::Deferred);
        assert!(transport.wake_log().is_empty(), "must never inject into busy PTY");

        // 3. Approval redline: waiting_approval member must NOT be woken/bypassed!
        transport.set_waiting_approval("worker-a", true);
        let approval_held = scheduler::handle_send_message(
            &db,
            &transport,
            team_id,
            Some("lead"),
            Some("worker-a"),
            None,
            MailboxKind::Direct,
            "ping",
            "status update",
        )
        .unwrap();
        assert_eq!(approval_held.message.delivery_state, DeliveryState::Deferred);
        assert_eq!(
            store::get_member(&db, "worker-a").unwrap().status,
            MemberStatus::WaitingApproval
        );
        assert!(transport.wake_log().is_empty());

        // 4. Busy ACP queues safely instead of dropping.
        transport.set_waiting_approval("worker-a", false);
        store::set_member_status(&db, team_id, "worker-a", MemberStatus::Idle).unwrap();
        transport.set_busy_acp("worker-a", true);
        let acp_queued = scheduler::handle_send_message(
            &db,
            &transport,
            team_id,
            Some("lead"),
            Some("worker-a"),
            None,
            MailboxKind::Direct,
            "next",
            "handle edge case",
        )
        .unwrap();
        assert_eq!(acp_queued.message.delivery_state, DeliveryState::Delivered);
        assert_eq!(acp_queued.deliveries[0].1, WakeDelivery::Queued);

        // 5. Ping-pong auto-wake circuit breaker trips when reaching max_auto_rounds (3).
        transport.set_busy_pty("worker-b", false);
        let mut tripped = false;
        for i in 0..5 {
            let res = scheduler::handle_send_message(
                &db,
                &transport,
                team_id,
                Some("worker-a"),
                Some("worker-b"),
                None,
                MailboxKind::Direct,
                "ping",
                &format!("round {i}"),
            )
            .unwrap();
            if res.circuit_breaker_tripped {
                tripped = true;
                break;
            }
        }
        assert!(tripped, "ping-pong messaging must trip max_auto_rounds circuit breaker");
        assert_eq!(store::get_team(&db, team_id).unwrap().status, TeamStatus::WaitingHuman);

        // 6. Cost budget soft cap trips when usage reaches cost_budget_usd ($5.0).
        store::update_team_status(&db, team_id, TeamStatus::Active, None).unwrap();
        let budget_tripped = store::record_member_usage(&db, team_id, "worker-a", 120_000, 5.25).unwrap();
        assert!(budget_tripped);
        assert_eq!(store::get_team(&db, team_id).unwrap().status, TeamStatus::WaitingHuman);
    }

    #[test]
    fn startup_recovery_pauses_in_progress_keeps_verifying_and_sets_pre_restart_active() {
        let (_dir, db) = open_test_db();
        let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
        let team_id = &detail.team.id;
        let tasks = store::create_tasks_batch(
            &db,
            team_id,
            &[
                CreateTeamTaskInput {
                    title: "Running task".into(),
                    owned_paths: vec!["src/a.rs".into()],
                    ..Default::default()
                },
                CreateTeamTaskInput {
                    title: "Verifying task".into(),
                    owned_paths: vec!["src/b.rs".into()],
                    ..Default::default()
                },
            ],
        )
        .unwrap();
        store::bind_member_session(&db, team_id, "worker-a", Some("sess-a"), None, None, None).unwrap();
        store::claim_task_atomic(&db, team_id, &tasks[0].id, "worker-a").unwrap();
        store::claim_task_atomic(&db, team_id, &tasks[1].id, "worker-b").unwrap();
        store::mark_task_verifying(&db, &store::get_task(&db, &tasks[1].id).unwrap(), "done").unwrap();

        let report = store::recover_on_startup(&db).unwrap();
        assert_eq!(report.paused_tasks, 1, "only in_progress tasks become paused");
        assert_eq!(report.released_leases, 1, "verifying task keeps its lease intact");
        assert!(report.paused_members >= 2);
        assert_eq!(report.paused_teams, 1);

        let after = store::get_team_detail(&db, team_id).unwrap();
        assert_eq!(after.team.status, TeamStatus::Paused);
        assert!(after.team.pre_restart_active());
        assert_eq!(after.active_leases.len(), 1);
        assert_eq!(
            after.tasks.iter().find(|t| t.id == tasks[0].id).unwrap().status,
            TaskStatus::Paused
        );
        assert_eq!(
            after.tasks.iter().find(|t| t.id == tasks[1].id).unwrap().status,
            TaskStatus::Verifying
        );
        assert!(after.members.iter().all(|m| m.session_id.is_none()));
        assert_eq!(
            after.members.iter().find(|m| m.id == "worker-a").unwrap().last_session_id.as_deref(),
            Some("sess-a")
        );
    }

    #[test]
    fn ipc_roundtrip_enforces_per_member_token_and_cleans_up_socket() {
        let (_dir, db) = open_test_db();
        let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
        let team_id = &detail.team.id;
        let tokens = Arc::new(TokenRegistry::new());
        let lead_token = tokens.issue(team_id, "lead", Some("sess-lead")).unwrap();
        let worker_token = tokens.issue(team_id, "worker-a", Some("sess-worker")).unwrap();

        let transport = Arc::new(MockWakeTransport::default());
        let handler = Arc::new(BrokerHandler {
            db: db.clone(),
            transport,
        });

        #[cfg(unix)]
        let sock_addr = _dir.path().join("team-ipc-test.sock").to_string_lossy().into_owned();
        #[cfg(windows)]
        let sock_addr = format!(r"\\.\pipe\cliora-team-test-{}", uuid::Uuid::new_v4());

        let server = TeamIpcServer::start(Some(sock_addr.clone()), tokens.clone(), handler).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let sock_mode = std::fs::metadata(&sock_addr).unwrap().permissions().mode() & 0o777;
            assert_eq!(sock_mode, 0o600, "team IPC socket must be 0600");
        }

        // Unknown token is rejected.
        let unauth = ipc::call(Some(&sock_addr), "invalid-token", TeamIpcOperation::TeamStatus { offset: 0 }).unwrap();
        assert!(!unauth.ok);
        assert_eq!(unauth.code, ipc::CODE_UNAUTHORIZED);

        // Lead creates DAG task via IPC.
        let created = ipc::call(
            Some(&sock_addr),
            &lead_token,
            TeamIpcOperation::CreateTasks {
                request_id: None,
                tasks: vec![CreateTeamTaskInput {
                    title: "IPC task".into(),
                    goal: "Verify end-to-end".into(),
                    owned_paths: vec!["src/ipc.rs".into()],
                    ..Default::default()
                }],
            },
        )
        .unwrap();
        assert!(created.ok);
        let task_id = created.data.as_ref().unwrap()["tasks"][0]["id"]
            .as_str()
            .unwrap()
            .to_owned();

        let version = &created.data.as_ref().unwrap()["tasks"][0]["updatedAt"];
        let patch = json!({
            "expectedUpdatedAt": version, "goal": "Edited goal", "assignedMemberId": "worker-a",
        });
        let edit = cli::parse(&[
            "--token".into(), lead_token.clone(), "update-task".into(),
            "--task".into(), task_id.clone(), "--json".into(), patch.to_string(),
        ]).unwrap().operation;
        assert!(!ipc::call(Some(&sock_addr), &worker_token, edit.clone()).unwrap().ok);
        let saved = ipc::call(Some(&sock_addr), &lead_token, edit.clone()).unwrap();
        assert!(saved.ok);
        let saved_at = &saved.data.as_ref().unwrap()["updatedAt"];
        assert_ne!(saved_at, version);
        assert!(!ipc::call(Some(&sock_addr), &lead_token, edit).unwrap().ok);

        // Worker lists ready tasks, claims, sends mailbox, and completes via IPC.
        let ready = ipc::call(Some(&sock_addr), &worker_token, TeamIpcOperation::ListReadyTasks { offset: 0 }).unwrap();
        assert!(ready.ok);
        assert_eq!(ready.data.as_ref().unwrap()["tasks"].as_array().unwrap().len(), 1);
        assert_eq!(&ready.data.as_ref().unwrap()["tasks"][0]["updatedAt"], saved_at);
        assert_eq!(ready.data.as_ref().unwrap()["tasks"][0]["goal"], "Edited goal");

        let claimed = ipc::call(
            Some(&sock_addr),
            &worker_token,
            TeamIpcOperation::ClaimTask { task_id: task_id.clone() },
        )
        .unwrap();
        assert!(claimed.ok);
        assert_eq!(claimed.data.as_ref().unwrap()["outcome"], "claimed");

        let sent = ipc::call(
            Some(&sock_addr),
            &worker_token,
            TeamIpcOperation::SendMessage {
                inbox_only: false,
                request_id: None,
                to_member_id: Some("lead".into()),
                task_id: Some(task_id.clone()),
                subject: Some("done".into()),
                body: "IPC work finished".into(),
            },
        )
        .unwrap();
        assert!(sent.ok);

        let inbox = ipc::call(
            Some(&sock_addr),
            &lead_token,
            TeamIpcOperation::ReadInbox { include_read: false, message_id: None, before_message_id: None },
        )
        .unwrap();
        assert!(inbox.ok);
        assert_eq!(inbox.data.as_ref().unwrap()["messages"].as_array().unwrap().len(), 1);

        // Revoking worker token immediately blocks subsequent calls.
        tokens.revoke_session("sess-worker");
        let after_revoke = ipc::call(Some(&sock_addr), &worker_token, TeamIpcOperation::TeamStatus { offset: 0 }).unwrap();
        assert!(!after_revoke.ok);
        assert_eq!(after_revoke.code, ipc::CODE_UNAUTHORIZED);

        // Stopping server cleans up Unix socket file.
        server.stop();
        #[cfg(unix)]
        assert!(!std::path::Path::new(&sock_addr).exists());
    }

    #[test]
    fn mcp_tools_and_cli_parser_validate_cleanly_without_sqlite() {
        let mcp = mcp::TeamMcp::new(None, "tok");
        let names: Vec<String> = mcp.tools().into_iter().map(|t| t.name.into_owned()).collect();
        for expected in [
            "team_status",
            "task_context",
            "list_ready_tasks",
            "create_tasks",
            "claim_task",
            "complete_task",
            "send_message",
            "read_inbox",
        ] {
            assert!(names.iter().any(|n| n == expected), "missing MCP tool {expected}");
        }

        let inv = cli::parse(&[
            "--socket".into(),
            "/tmp/team.sock".into(),
            "--token".into(),
            "abc123".into(),
            "claim".into(),
            "--task".into(),
            "task-1".into(),
        ])
        .unwrap();
        assert_eq!(inv.socket.as_deref(), Some("/tmp/team.sock"));
        assert_eq!(inv.token, "abc123");
        assert!(matches!(inv.operation, TeamIpcOperation::ClaimTask { .. }));

        // Secret redaction strips bearer/API key shapes from gate diagnostics.
        let raw = "error: Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456 and sk-proj-1234567890abcdef";
        let redacted = scheduler::redact_gate_output(raw, &["super-secret-token-value".into()]);
        assert!(!redacted.contains("eyJhbGciOiJIUzI1NiJ9"));
        assert!(!redacted.contains("1234567890abcdef"));
        assert!(redacted.contains("[REDACTED]"));

        // Verify zero-residual context helper & ephemeral MCP predicate.
        let ctx = MemberLaunchContext {
            team_id: "t1".into(),
            member_id: "m1".into(),
            is_lead: false,
            lead_only_planning: true,
            socket_address: "/tmp/team.sock".into(),
            token: "secret-tok".into(),
            helper_executable: "/usr/local/bin/cliora".into(),
            model: None,
            initial_cost_watermark_usd: 0.0,
        };
        let spec = ctx.mcp_server_spec();
        assert!(is_ephemeral_team_mcp(&spec));
        assert_eq!(spec.name, TEAM_MCP_SERVER_NAME);
        assert_eq!(spec.environment[ENV_LEAD_ONLY_PLANNING], "1");
        assert!(is_team_env_key("cliora_team_lead_only_planning"));
        assert_eq!(spec.args, vec![mcp::MCP_ARGUMENT.to_owned()]);
        let env_map: HashMap<String, String> = ctx.environment_pairs().into_iter().collect();
        assert_eq!(env_map.get(ENV_TEAM_TOKEN).map(String::as_str), Some("secret-tok"));
    }

    #[test]
    fn reviewer_verification_gate_rejects_retries_and_approves_to_unlock_downstream() {
        let (_dir, db) = open_test_db();
        let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
        let team_id = &detail.team.id;
        let transport = MockWakeTransport::default();
        transport.set_idle("worker-a");
        transport.set_idle("worker-b");

        let tasks = store::create_tasks_batch(
            &db,
            team_id,
            &[
                CreateTeamTaskInput {
                    client_key: Some("impl".into()),
                    title: "Implement parser".into(),
                    owned_paths: vec!["src/parser.rs".into()],
                    verification_gate: Some(VerificationGate::Reviewer {
                        reviewer_member_id: "worker-b".into(),
                        instructions: Some("Check edge cases".into()),
                    }),
                    max_retries: Some(2),
                    ..Default::default()
                },
                CreateTeamTaskInput {
                    client_key: Some("docs".into()),
                    title: "Write docs".into(),
                    depends_on: vec!["impl".into()],
                    ..Default::default()
                },
            ],
        )
        .unwrap();

        assert!(matches!(
            store::claim_task_atomic(&db, team_id, &tasks[0].id, "worker-a").unwrap(),
            ClaimOutcome::Claimed { .. }
        ));

        // Worker completes -> task moves to `verifying`, reviewer gets handoff message, downstream stays blocked.
        let verifying = scheduler::handle_complete_task(
            &db,
            &transport,
            team_id,
            Some("worker-a"),
            &tasks[0].id,
            "parser done",
            None,
            None,
            &[],
        )
        .unwrap();
        assert_eq!(verifying.task.status, TaskStatus::Verifying);
        assert!(verifying.unlocked_tasks.is_empty());
        assert_eq!(store::get_task(&db, &tasks[1].id).unwrap().status, TaskStatus::Blocked);

        // Unauthorized member cannot approve Reviewer gate.
        let wrong_actor = scheduler::handle_complete_task(
            &db,
            &transport,
            team_id,
            Some("worker-a"),
            &tasks[0].id,
            "",
            Some("approve"),
            None,
            &[],
        );
        assert!(wrong_actor.is_err());

        // Reviewer rejects -> returns to in_progress with gate_feedback, downstream still blocked.
        let rejected = scheduler::handle_complete_task(
            &db,
            &transport,
            team_id,
            Some("worker-b"),
            &tasks[0].id,
            "",
            Some("reject"),
            Some("missing null check"),
            &[],
        )
        .unwrap();
        assert_eq!(rejected.task.status, TaskStatus::InProgress);
        assert_eq!(rejected.task.gate_retries, 1);
        assert_eq!(store::get_task(&db, &tasks[1].id).unwrap().status, TaskStatus::Blocked);

        // Worker resubmits -> verifying -> Reviewer approves -> completed & downstream unlocked!
        let re_verify = scheduler::handle_complete_task(
            &db,
            &transport,
            team_id,
            Some("worker-a"),
            &tasks[0].id,
            "added null check",
            None,
            None,
            &[],
        )
        .unwrap();
        assert_eq!(re_verify.task.status, TaskStatus::Verifying);

        let approved = scheduler::handle_complete_task(
            &db,
            &transport,
            team_id,
            Some("worker-b"),
            &tasks[0].id,
            "",
            Some("approve"),
            Some("LGTM"),
            &[],
        )
        .unwrap();
        assert_eq!(approved.task.status, TaskStatus::Completed);
        assert_eq!(approved.unlocked_tasks.len(), 1);
        assert_eq!(approved.unlocked_tasks[0].id, tasks[1].id);
        assert!(approved.unlocked_tasks[0].upstream_summary.contains("added null check"));
    }

    #[test]
    fn launch_injection_and_workbench_restore_leave_zero_ephemeral_residuals() {
        let dir = tempdir().unwrap();
        let ctx = MemberLaunchContext {
            team_id: "team-1".into(),
            member_id: "member-1".into(),
            is_lead: true,
            lead_only_planning: false,
            socket_address: "/tmp/cliora-team.sock".into(),
            token: "ephemeral-secret-session-token".into(),
            helper_executable: "/usr/local/bin/cliora".into(),
            model: None,
            initial_cost_watermark_usd: 0.0,
        };

        let make_plan = |interaction: crate::launch::InteractionMode| crate::launch::LaunchPlan {
            resume_native_id: None,
            interaction,
            acp: None,
            initial_prompt: None,
            initial_attachments: Vec::new(),
            account_version: None,
            account_context: None,
            tool_id: "codex".into(),
            project_id: Some("proj-1".into()),
            mode: crate::adapters::LaunchMode::Normal,
            executable: std::path::PathBuf::from("/usr/bin/env"),
            cli_args: vec!["codex".into()],
            remote_spawn_cli_args: None,
            directory: dir.path().to_path_buf(),
            terminal: crate::launch::TerminalId::Workbench,
            session_markers: &[],
            credential: None,
            remote_session_id: None,
            remote_end_args: None,
            environment: Vec::new(),
            user_environment: Vec::new(),
            user_environment_secret_keys: Default::default(),
            env_summary: Default::default(),
            env_group_ids: Vec::new(),
            protocol: crate::acp::ProtocolPreference::V1Only,
            session_environment: crate::acp::SessionEnvironment {
                mcp_servers: vec![crate::acp::McpServerSpec {
                    name: "user-mcp".into(),
                    transport: crate::acp::McpTransportKind::Stdio,
                    command: "npx".into(),
                    args: vec!["-y".into(), "demo-mcp".into()],
                    environment: Default::default(),
                    url: String::new(),
                    headers: Default::default(),
                }],
                ..Default::default()
            },
            remote_target: None,
        };

        // ACP plan receives BOTH session env vars and ephemeral `cliora-team` MCP server.
        let mut acp_plan = make_plan(crate::launch::InteractionMode::Acp);
        crate::launch::inject_team_member_context(&mut acp_plan, &ctx);
        assert_eq!(acp_plan.session_environment.mcp_servers.len(), 2);
        assert!(acp_plan
            .session_environment
            .mcp_servers
            .iter()
            .any(|s| s.name == TEAM_MCP_SERVER_NAME));
        assert!(acp_plan.environment.iter().any(|(k, _)| k == ENV_TEAM_TOKEN));

        // workbench_restore::from_plan strips ephemeral `cliora-team` MCP so it never persists!
        let saved = crate::workbench_restore::from_plan(&acp_plan).unwrap();
        assert_eq!(saved.mcp_servers.len(), 1);
        assert_eq!(saved.mcp_servers[0].name, "user-mcp");

        // Terminal plan receives ONLY env vars (no ephemeral MCP added to session_environment).
        let mut pty_plan = make_plan(crate::launch::InteractionMode::Terminal);
        pty_plan.session_environment.mcp_servers.clear();
        crate::launch::inject_team_member_context(&mut pty_plan, &ctx);
        assert!(pty_plan.session_environment.mcp_servers.is_empty());
        assert!(pty_plan.environment.iter().any(|(k, _)| k == ENV_TEAM_SOCKET));
        assert!(pty_plan.environment.iter().any(|(k, _)| k == ENV_TEAM_HELPER));

        // Copyable native_command must NEVER expose the single-session bearer token!
        let script = crate::launch::native_command(&pty_plan).unwrap();
        assert!(!script.contains("ephemeral-secret-session-token"));
        assert!(script.contains(ENV_TEAM_SOCKET));
    }

    #[test]
    fn live_terminal_uses_pull_even_when_idle_and_leaves_task_ready() {
        let (_dir, db) = open_test_db();
        let mut input = sample_team_input("/repo");
        input.tasks = vec![CreateTeamTaskInput {
            title: "Terminal job".into(),
            assigned_member_id: Some("worker-b".into()),
            ..Default::default()
        }];
        let detail = store::create_team(&db, input).unwrap();
        let team = &detail.team.id;
        let member = store::bind_member_session(
            &db, team, "worker-b", Some("terminal"), None, None, None,
        ).unwrap();
        let transport = LiveWakeTransport;
        assert!(!transport.is_member_idle_for_dispatch(&member));
        assert!(matches!(transport.deliver_wake(&member, "hello", TurnPermit::acquire(team, &member.id, 1).unwrap()), WakeDelivery::Deferred { .. }));
        let cycle = scheduler::dispatch_ready_or_kickoff(&db, &transport, team).unwrap();
        assert!(cycle.dispatched_tasks.is_empty());
        assert!(matches!(
            store::claim_task_atomic(&db, team, &detail.tasks[0].id, &member.id).unwrap(),
            ClaimOutcome::Claimed { .. }
        ));
        assert_eq!(store::get_team(&db, team).unwrap().auto_wake_count, 0);
    }

    #[cfg(unix)]
    #[test]
    fn command_gate_timeout_kills_process_group_cleanly() {
        let dir = tempdir().unwrap();
        let outcome = scheduler::run_command_gate(
            "/bin/sh",
            &["-c".into(), "sleep 30 & wait".into()],
            dir.path(),
            Some(1),
            &[],
        );
        assert!(!outcome.passed);
        assert!(outcome.timed_out);
        assert!(outcome.diagnostic.contains("超时"));
    }

    #[test]
    fn lazy_ipc_stays_idle_without_active_team_and_stops_on_disband() {
        let _guard = RUNTIME_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (_dir, db) = open_test_db();
        shutdown();
        assert!(!is_ipc_running(), "IPC must not listen before any team is created");

        // Startup recovery on empty DB must NOT start IPC.
        let report = recover_on_startup(&db).unwrap();
        assert_eq!(report.paused_tasks, 0);
        assert!(!is_ipc_running(), "recover_on_startup must keep IPC idle");

        let detail = create_team(&db, sample_team_input("/repo")).unwrap();
        assert!(!is_ipc_running(), "a saved team without sessions needs no listener");
        let _ctx = prepare_member_launch(&db, &detail.team.id, "lead").unwrap();
        assert!(is_ipc_running(), "first member launch must start IPC");

        // Disbanding the last live team stops IPC and revokes tokens.
        disband_team(&db, &detail.team.id).unwrap();
        assert!(!is_ipc_running(), "disbanding last live team must stop IPC");
    }

    #[test]
    fn ipc_blocks_agent_command_gate_and_enforces_cwd_and_verifying_verdict_guard() {
        let (dir, db) = open_test_db();
        let workspace = dir.path().join("workspace");
        let outside = dir.path().join("outside");
        let member_wt = dir.path().join("wt-worker-b");
        std::fs::create_dir_all(workspace.join("sub")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::create_dir_all(&member_wt).unwrap();

        let mut input = sample_team_input(workspace.to_str().unwrap());
        input.members[2].worktree_path = Some(member_wt.to_string_lossy().into_owned());
        let detail = store::create_team(&db, input).unwrap();
        let team_id = &detail.team.id;

        // 1. Agent IPC CreateTasks MUST reject VerificationGate::Command (both MCP & CLI funnel here).
        let tokens = Arc::new(TokenRegistry::new());
        let worker_token = tokens.issue(team_id, "worker-a", Some("sess-a")).unwrap();
        let transport = Arc::new(MockWakeTransport::default());
        let handler = Arc::new(BrokerHandler {
            db: db.clone(),
            transport: transport.clone(),
        });

        #[cfg(unix)]
        let sock_addr = dir.path().join("gate-guard.sock").to_string_lossy().into_owned();
        #[cfg(windows)]
        let sock_addr = format!(r"\\.\pipe\cliora-team-gate-guard-{}", uuid::Uuid::new_v4());

        let server = TeamIpcServer::start(Some(sock_addr.clone()), tokens.clone(), handler).unwrap();
        let rejected = ipc::call(
            Some(&sock_addr),
            &worker_token,
            TeamIpcOperation::CreateTasks {
                request_id: None,
                tasks: vec![CreateTeamTaskInput {
                    title: "Injected command gate".into(),
                    verification_gate: Some(VerificationGate::Command {
                        command: "/bin/sh".into(),
                        args: vec!["-c".into(), "echo pwned".into()],
                        timeout_secs: Some(5),
                        cwd: Some(outside.to_string_lossy().into_owned()),
                    }),
                    ..Default::default()
                }],
            },
        )
        .unwrap();
        assert!(!rejected.ok, "IPC must reject agent-submitted VerificationGate::Command");
        assert!(
            store::get_team_detail(&db, team_id).unwrap().tasks.is_empty(),
            "rejected IPC command gate must not write any task"
        );

        // Agent IPC CreateTasks still allows Reviewer gate targeting a valid team member.
        let allowed_reviewer = ipc::call(
            Some(&sock_addr),
            &worker_token,
            TeamIpcOperation::CreateTasks {
                request_id: None,
                tasks: vec![CreateTeamTaskInput {
                    title: "Reviewer gated task".into(),
                    verification_gate: Some(VerificationGate::Reviewer {
                        reviewer_member_id: "worker-b".into(),
                        instructions: Some("Check carefully".into()),
                    }),
                    ..Default::default()
                }],
            },
        )
        .unwrap();
        assert!(allowed_reviewer.ok, "IPC must still permit Reviewer gate");
        server.stop();

        // 2. Desktop-configured command gate validates cwd boundary (rejects .., outside abs, symlink escape).
        let traversal_err = store::create_tasks_batch(
            &db,
            team_id,
            &[CreateTeamTaskInput {
                title: "Bad relative cwd".into(),
                verification_gate: Some(VerificationGate::Command {
                    command: "true".into(),
                    args: Vec::new(),
                    timeout_secs: Some(5),
                    cwd: Some("../outside".into()),
                }),
                ..Default::default()
            }],
        );
        assert!(traversal_err.is_err(), "command gate cwd with .. must be rejected");

        let outside_err = store::create_tasks_batch(
            &db,
            team_id,
            &[CreateTeamTaskInput {
                title: "Outside abs cwd".into(),
                verification_gate: Some(VerificationGate::Command {
                    command: "true".into(),
                    args: Vec::new(),
                    timeout_secs: Some(5),
                    cwd: Some(outside.to_string_lossy().into_owned()),
                }),
                ..Default::default()
            }],
        );
        assert!(outside_err.is_err(), "command gate cwd outside team workspace must be rejected");

        #[cfg(unix)]
        {
            let escape_link = workspace.join("escape-link");
            std::os::unix::fs::symlink(&outside, &escape_link).unwrap();
            let symlink_err = store::create_tasks_batch(
                &db,
                team_id,
                &[CreateTeamTaskInput {
                    title: "Symlink escape cwd".into(),
                    verification_gate: Some(VerificationGate::Command {
                        command: "true".into(),
                        args: Vec::new(),
                        timeout_secs: Some(5),
                        cwd: Some("escape-link".into()),
                    }),
                    ..Default::default()
                }],
            );
            assert!(symlink_err.is_err(), "command gate cwd symlink outside workspace must be rejected");
        }

        // Valid relative cwd inside workspace and member worktree are accepted.
        let valid_tasks = store::create_tasks_batch(
            &db,
            team_id,
            &[
                CreateTeamTaskInput {
                    client_key: Some("cmd1".into()),
                    title: "Valid relative command gate".into(),
                    verification_gate: Some(VerificationGate::Command {
                        command: "true".into(),
                        args: Vec::new(),
                        timeout_secs: Some(5),
                        cwd: Some("sub".into()),
                    }),
                    ..Default::default()
                },
                CreateTeamTaskInput {
                    client_key: Some("cmd2".into()),
                    title: "Valid worktree command gate".into(),
                    depends_on: vec!["cmd1".into()],
                    verification_gate: Some(VerificationGate::Command {
                        command: "true".into(),
                        args: Vec::new(),
                        timeout_secs: Some(5),
                        cwd: Some(member_wt.to_string_lossy().into_owned()),
                    }),
                    ..Default::default()
                },
            ],
        )
        .unwrap();

        // 3. store::update_task must reject invalid Reviewer member ID and out-of-bounds command cwd.
        let bad_reviewer_update = store::update_task(
            &db,
            team_id,
            &valid_tasks[0].id,
            UpdateTeamTaskInput {
                verification_gate: Some(Some(VerificationGate::Reviewer {
                    reviewer_member_id: "non-existent-member".into(),
                    instructions: None,
                })),
                ..Default::default()
            },
        );
        assert!(bad_reviewer_update.is_err(), "update_task must validate Reviewer belongs to team");

        let bad_cwd_update = store::update_task(
            &db,
            team_id,
            &valid_tasks[0].id,
            UpdateTeamTaskInput {
                verification_gate: Some(Some(VerificationGate::Command {
                    command: "true".into(),
                    args: Vec::new(),
                    timeout_secs: Some(5),
                    cwd: Some(outside.to_string_lossy().into_owned()),
                })),
                ..Default::default()
            },
        );
        assert!(bad_cwd_update.is_err(), "update_task must validate Command cwd boundary");

        // 4. When a Command-gated task is in `verifying`, NO member may self-approve it via reviewerDecision!
        assert!(matches!(
            store::claim_task_atomic(&db, team_id, &valid_tasks[0].id, "worker-a").unwrap(),
            ClaimOutcome::Claimed { .. }
        ));
        store::mark_task_verifying(&db, &store::get_task(&db, &valid_tasks[0].id).unwrap(), "claiming done").unwrap();

        for actor in ["worker-a", "worker-b", "lead"] {
            let self_approve = scheduler::handle_complete_task(
                &db,
                transport.as_ref(),
                team_id,
                Some(actor),
                &valid_tasks[0].id,
                "",
                Some("approve"),
                Some("bypass"),
                &[],
            );
            assert!(
                self_approve.is_err(),
                "member {actor} must NOT be allowed to approve a Command-gated verifying task"
            );
        }
        assert_eq!(store::get_task(&db, &valid_tasks[0].id).unwrap().status, TaskStatus::Verifying);
        assert_eq!(store::get_task(&db, &valid_tasks[1].id).unwrap().status, TaskStatus::Blocked);

        // Human override (`actor_member_id = None`) is still allowed and unlocks downstream.
        let human_override = scheduler::handle_complete_task(
            &db,
            transport.as_ref(),
            team_id,
            None,
            &valid_tasks[0].id,
            "",
            Some("approve"),
            Some("manual override"),
            &[],
        )
        .unwrap();
        assert_eq!(human_override.task.status, TaskStatus::Completed);
        assert_eq!(store::get_task(&db, &valid_tasks[1].id).unwrap().status, TaskStatus::Ready);
    }

    #[test]
    fn blocked_task_reassign_and_retry_preserve_dag_dependencies() {
        let (_dir, db) = open_test_db();
        let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
        let team_id = &detail.team.id;

        let tasks = store::create_tasks_batch(
            &db,
            team_id,
            &[
                CreateTeamTaskInput {
                    client_key: Some("t1".into()),
                    title: "Upstream task".into(),
                    ..Default::default()
                },
                CreateTeamTaskInput {
                    client_key: Some("t2".into()),
                    title: "Blocked downstream task".into(),
                    depends_on: vec!["t1".into()],
                    assigned_member_id: Some("worker-a".into()),
                    ..Default::default()
                },
            ],
        )
        .unwrap();
        assert_eq!(tasks[0].status, TaskStatus::Ready);
        assert_eq!(tasks[1].status, TaskStatus::Blocked);

        // Reassigning a blocked task updates assigned_member_id but MUST keep it Blocked!
        let (reassigned, dispatched) = reassign_task(&db, team_id, &tasks[1].id, Some("worker-b")).unwrap();
        assert_eq!(reassigned.assigned_member_id.as_deref(), Some("worker-b"));
        assert_eq!(reassigned.status, TaskStatus::Blocked, "reassign_task must not bypass unfinished deps");
        assert!(dispatched.is_empty());

        // Retrying a blocked task MUST also keep it Blocked while T1 is unfinished!
        let (retried, dispatched_retry) = retry_task(&db, team_id, &tasks[1].id, None).unwrap();
        assert_eq!(retried.status, TaskStatus::Blocked, "retry_task must not bypass unfinished deps");
        assert!(dispatched_retry.is_empty());

        // Once T1 completes, T2 unlocks to Ready and retains its reassigned member!
        store::claim_task_atomic(&db, team_id, &tasks[0].id, "worker-a").unwrap();
        store::finalize_task_completed(&db, &store::get_task(&db, &tasks[0].id).unwrap(), Some("t1 done"), None).unwrap();
        let t2_after = store::get_task(&db, &tasks[1].id).unwrap();
        assert_eq!(t2_after.status, TaskStatus::Ready);
        assert_eq!(t2_after.assigned_member_id.as_deref(), Some("worker-b"));

        // Claiming T2 and pausing/retrying when T1 IS complete transitions T2 back to Ready.
        store::claim_task_atomic(&db, team_id, &tasks[1].id, "worker-b").unwrap();
        store::transition_task_status(&db, team_id, &tasks[1].id, TaskStatus::Paused, Some("paused"), None).unwrap();
        let (retried_ready, _) = retry_task(&db, team_id, &tasks[1].id, Some(Some("worker-a"))).unwrap();
        assert_eq!(retried_ready.status, TaskStatus::Ready);
        assert_eq!(retried_ready.assigned_member_id.as_deref(), Some("worker-a"));
        assert!(retried_ready.upstream_summary.contains("t1 done"));
    }

    #[test]
    fn pause_resume_restores_busy_idle_offline_members_and_resets_wake_cycle_base() {
        let (_dir, db) = open_test_db();
        let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
        let team_id = &detail.team.id;
        let transport = MockWakeTransport::default();

        // Bind live sessions for worker-a and worker-b; leave lead offline (`session_id = None`) and paused.
        store::bind_member_session(&db, team_id, "worker-a", Some("sess-a"), None, Some(MemberStatus::Idle), None).unwrap();
        store::bind_member_session(&db, team_id, "worker-b", Some("sess-b"), None, Some(MemberStatus::Idle), None).unwrap();
        store::set_member_status(&db, team_id, "lead", MemberStatus::Paused).unwrap();
        transport.set_idle("worker-a");
        transport.set_idle("worker-b");

        let tasks = store::create_tasks_batch(
            &db,
            team_id,
            &[
                CreateTeamTaskInput {
                    title: "Active task on worker-a".into(),
                    assigned_member_id: Some("worker-a".into()),
                    ..Default::default()
                },
                CreateTeamTaskInput {
                    title: "Second task assigned to worker-a".into(),
                    assigned_member_id: Some("worker-a".into()),
                    ..Default::default()
                },
            ],
        )
        .unwrap();

        // worker-a claims T1 -> status becomes Busy.
        assert!(matches!(
            store::claim_task_atomic(&db, team_id, &tasks[0].id, "worker-a").unwrap(),
            ClaimOutcome::Claimed { .. }
        ));
        assert_eq!(store::get_member(&db, "worker-a").unwrap().status, MemberStatus::Busy);

        // Pause team -> online active/idle members move to Paused.
        pause_team(&db, team_id, Some("manual pause")).unwrap();
        assert_eq!(store::get_member(&db, "worker-a").unwrap().status, MemberStatus::Paused);
        assert_eq!(store::get_member(&db, "worker-b").unwrap().status, MemberStatus::Paused);
        assert_eq!(store::get_member(&db, "lead").unwrap().status, MemberStatus::Paused);

        // Resume team -> worker-a MUST restore to Busy (still holds T1), worker-b to Idle, offline lead stays Paused!
        store::update_team_status(&db, team_id, TeamStatus::Active, None).unwrap();
        assert_eq!(
            store::get_member(&db, "worker-a").unwrap().status,
            MemberStatus::Busy,
            "member holding an active task must restore to busy, not idle"
        );
        assert_eq!(
            store::get_member(&db, "worker-b").unwrap().status,
            MemberStatus::Idle,
            "online member without active tasks must restore to idle"
        );
        assert_eq!(
            store::get_member(&db, "lead").unwrap().status,
            MemberStatus::Paused,
            "offline member with session_id = NULL must remain paused on resume"
        );

        // Auto-dispatch must NOT assign T2 to busy worker-a!
        let dispatched = scheduler::try_auto_dispatch_ready_tasks(&db, &transport, team_id).unwrap();
        assert!(dispatched.is_empty(), "busy worker-a must not receive a second concurrent task");

        // Now test team-level auto-wake circuit breaker reset on resume!
        // Create a fresh 0-task team with max_auto_rounds = 2 so team_loop_limit = 2.
        let mut cb_input = sample_team_input("/repo");
        cb_input.max_auto_rounds = Some(2);
        cb_input.members[0].id = Some("cb-lead".into());
        cb_input.members[1].id = Some("cb-a".into());
        cb_input.members[2].id = Some("cb-b".into());
        let cb_detail = store::create_team(&db, cb_input).unwrap();
        let cb_team_id = &cb_detail.team.id;
        store::bind_member_session(&db, cb_team_id, "cb-a", Some("cb-sa"), None, Some(MemberStatus::Idle), None).unwrap();
        store::bind_member_session(&db, cb_team_id, "cb-b", Some("cb-sb"), None, Some(MemberStatus::Idle), None).unwrap();

        // 2 messages succeed -> cumulative auto_wake_count = 2.
        for i in 0..2 {
            let res = scheduler::handle_send_message(
                &db,
                &transport,
                cb_team_id,
                Some("cb-a"),
                Some("cb-b"),
                None,
                MailboxKind::Direct,
                "ping",
                &format!("cycle1-{i}"),
            )
            .unwrap();
            assert!(!res.circuit_breaker_tripped);
        }
        // 3rd message trips circuit breaker -> WaitingHuman.
        let tripped = scheduler::handle_send_message(
            &db,
            &transport,
            cb_team_id,
            Some("cb-a"),
            Some("cb-b"),
            None,
            MailboxKind::Direct,
            "ping",
            "cycle1-trip",
        )
        .unwrap();
        assert!(tripped.circuit_breaker_tripped);
        assert_eq!(store::get_team(&db, cb_team_id).unwrap().status, TeamStatus::WaitingHuman);
        assert_eq!(store::get_team(&db, cb_team_id).unwrap().auto_wake_count, 2);

        // Human resumes team -> wakeCycleBase updates to 2 while cumulative auto_wake_count stays 2!
        let resumed = store::update_team_status(&db, cb_team_id, TeamStatus::Active, None).unwrap();
        assert_eq!(resumed.auto_wake_count, 2, "cumulative auto_wake_count must never reset");
        assert_eq!(resumed.wake_cycle_base(), 2, "wakeCycleBase must advance to current count");

        // Next 2 messages in the new cycle succeed cleanly!
        for i in 0..2 {
            let res = scheduler::handle_send_message(
                &db,
                &transport,
                cb_team_id,
                Some("cb-a"),
                Some("cb-b"),
                None,
                MailboxKind::Direct,
                "ping",
                &format!("cycle2-{i}"),
            )
            .unwrap();
            assert!(!res.circuit_breaker_tripped, "resumed team must allow a fresh bounded wake cycle");
        }
        assert_eq!(store::get_team(&db, cb_team_id).unwrap().auto_wake_count, 4);

        // 3rd message in new cycle trips again cleanly!
        let tripped_again = scheduler::handle_send_message(
            &db,
            &transport,
            cb_team_id,
            Some("cb-a"),
            Some("cb-b"),
            None,
            MailboxKind::Direct,
            "ping",
            "cycle2-trip",
        )
        .unwrap();
        assert!(tripped_again.circuit_breaker_tripped);
    }

    #[cfg(unix)]
    #[test]
    fn ipc_server_times_out_hanging_client_and_restarts_cleanly() {
        use std::io::{Read, Write};
        use std::os::unix::net::UnixStream;
        use std::time::{Duration, Instant};

        let (dir, db) = open_test_db();
        let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
        let tokens = Arc::new(TokenRegistry::new());
        let token = tokens.issue(&detail.team.id, "lead", Some("sess-lead")).unwrap();
        let handler = Arc::new(BrokerHandler {
            db: db.clone(),
            transport: Arc::new(MockWakeTransport::default()),
        });
        let sock_addr = dir.path().join("timeout-test.sock").to_string_lossy().into_owned();

        let server = TeamIpcServer::start_with_io_timeout(
            Some(sock_addr.clone()),
            tokens.clone(),
            handler.clone(),
            Duration::from_millis(150),
        )
        .unwrap();

        // Hanging client sends partial JSON with no newline and stalls.
        let started = Instant::now();
        let mut rogue = UnixStream::connect(&sock_addr).unwrap();
        rogue.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        rogue.write_all(b"{\"partial\":").unwrap();
        let mut reply = String::new();
        let _ = rogue.read_to_string(&mut reply);
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_secs(1),
            "hanging IPC client must be timed out quickly, took {elapsed:?}"
        );
        assert!(
            reply.contains(ipc::CODE_PROTOCOL),
            "expected protocol timeout response, got: {reply}"
        );

        // Normal call still succeeds after hanging client slot is released.
        let ok = ipc::call(Some(&sock_addr), &token, TeamIpcOperation::TeamStatus { offset: 0 }).unwrap();
        assert!(ok.ok);

        // Rapid stop and immediate rebind on the exact same address.
        let stop_start = Instant::now();
        server.stop();
        assert!(stop_start.elapsed() < Duration::from_secs(1));

        let restarted = TeamIpcServer::start_with_io_timeout(
            Some(sock_addr.clone()),
            tokens,
            handler,
            Duration::from_millis(150),
        )
        .unwrap();
        let ok2 = ipc::call(Some(&sock_addr), &token, TeamIpcOperation::TeamStatus { offset: 0 }).unwrap();
        assert!(ok2.ok);
        restarted.stop();
    }

    #[test]
    fn bind_member_session_writes_worktree_path_and_prevents_false_lease_conflict() {
        let _lock = RUNTIME_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        shutdown();
        let (_dir, db) = open_test_db();
        let mut input = sample_team_input("/repo");
        input.members[1].shared_directory = false;
        input.members[1].worktree_path = None;
        input.members[2].shared_directory = false;
        input.members[2].worktree_path = None;
        let detail = store::create_team(&db, input).unwrap();
        let team_id = &detail.team.id;

        // Bind both non-shared members with their newly created git worktree directories.
        let m_a = bind_member_session(
            &db,
            team_id,
            "worker-a",
            "sess-wt-a",
            Some(&prepare_member_launch(&db, team_id, "worker-a").unwrap().token),
            Some("/repo/.worktrees/member-a"),
        )
        .unwrap();
        let m_b = bind_member_session(
            &db,
            team_id,
            "worker-b",
            "sess-wt-b",
            Some(&prepare_member_launch(&db, team_id, "worker-b").unwrap().token),
            Some("/repo/.worktrees/member-b"),
        )
        .unwrap();
        assert_eq!(m_a.worktree_path.as_deref(), Some("/repo/.worktrees/member-a"));
        assert_eq!(m_b.worktree_path.as_deref(), Some("/repo/.worktrees/member-b"));

        // Shared-directory lead launched in workspace_dir keeps worktree_path = None;
        // if launched in a distinct worktree directory, it records the worktree path.
        let m_lead_same = bind_member_session(
            &db,
            team_id,
            "lead",
            "sess-lead-1",
            Some(&prepare_member_launch(&db, team_id, "lead").unwrap().token),
            Some("/repo"),
        )
        .unwrap();
        assert_eq!(m_lead_same.worktree_path, None);
        on_session_ended("sess-lead-1");
        let m_lead_wt = bind_member_session(
            &db,
            team_id,
            "lead",
            "sess-lead-2",
            Some(&prepare_member_launch(&db, team_id, "lead").unwrap().token),
            Some("/repo/.worktrees/lead"),
        )
        .unwrap();
        assert_eq!(m_lead_wt.worktree_path.as_deref(), Some("/repo/.worktrees/lead"));

        // Overlapping owned_paths across worker-a and worker-b must NOT trigger false
        // lease conflict because their persisted worktree_path values are distinct.
        let tasks = store::create_tasks_batch(
            &db,
            team_id,
            &[
                CreateTeamTaskInput {
                    title: "Edit app.ts in wt-a".into(),
                    owned_paths: vec!["src/app.ts".into()],
                    ..Default::default()
                },
                CreateTeamTaskInput {
                    title: "Edit app.ts in wt-b".into(),
                    owned_paths: vec!["src/app.ts".into()],
                    ..Default::default()
                },
            ],
        )
        .unwrap();
        assert!(matches!(
            store::claim_task_atomic(&db, team_id, &tasks[0].id, "worker-a").unwrap(),
            ClaimOutcome::Claimed { .. }
        ));
        assert!(matches!(
            store::claim_task_atomic(&db, team_id, &tasks[1].id, "worker-b").unwrap(),
            ClaimOutcome::Claimed { .. }
        ));
        shutdown();
    }

    #[test]
    fn abort_member_launch_revokes_token_and_stops_idle_ipc() {
        let _lock = RUNTIME_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        shutdown();
        let (_dir, db) = open_test_db();
        let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
        let team_id = &detail.team.id;

        // First member launch preparation starts IPC and issues a token.
        let ctx1 = prepare_member_launch(&db, team_id, "worker-a").unwrap();
        assert!(is_ipc_running());
        assert!(runtime().tokens.verify(&ctx1.token).is_some());

        // Simulating launch failure must revoke the token and shut down idle IPC.
        abort_member_launch(&ctx1.token);
        assert!(
            runtime().tokens.verify(&ctx1.token).is_none(),
            "aborted launch token must be revoked"
        );
        assert!(
            !is_ipc_running(),
            "IPC must stop when no active member sessions or tokens remain"
        );

        // When worker-a succeeds and binds an active session, aborting worker-b's
        // failed launch must revoke only worker-b's token while keeping IPC alive.
        let ctx_a = prepare_member_launch(&db, team_id, "worker-a").unwrap();
        bind_member_session(&db, team_id, "worker-a", "sess-a", Some(&ctx_a.token), None).unwrap();
        let ctx_b = prepare_member_launch(&db, team_id, "worker-b").unwrap();
        abort_member_launch(&ctx_b.token);

        assert!(runtime().tokens.verify(&ctx_b.token).is_none());
        assert!(runtime().tokens.verify(&ctx_a.token).is_some());
        assert!(is_ipc_running());

        shutdown();
    }

    #[test]
    fn update_team_task_input_double_option_json_distinguishes_omitted_null_and_value() {
        let (_dir, db) = open_test_db();
        let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
        let team_id = &detail.team.id;

        let created = store::create_tasks_batch(
            &db,
            team_id,
            &[CreateTeamTaskInput {
                title: "Task with assignee and gate".into(),
                assigned_member_id: Some("worker-a".into()),
                verification_gate: Some(VerificationGate::Reviewer {
                    reviewer_member_id: "worker-b".into(),
                    instructions: Some("Review carefully".into()),
                }),
                ..Default::default()
            }],
        )
        .unwrap();
        let task_id = &created[0].id;

        // 1. Omitted keys preserve existing assignee and gate.
        let patch_omit: UpdateTeamTaskInput =
            serde_json::from_str(r#"{"title":"Renamed only"}"#).unwrap();
        assert!(patch_omit.assigned_member_id.is_none());
        assert!(patch_omit.verification_gate.is_none());
        let after_omit = store::update_task(&db, team_id, task_id, patch_omit).unwrap();
        assert_eq!(after_omit.title, "Renamed only");
        assert_eq!(after_omit.assigned_member_id.as_deref(), Some("worker-a"));
        assert!(after_omit.verification_gate.is_some());

        // 2. Explicit JSON nulls deserialize as Some(None) and clear both fields in SQLite.
        let patch_null: UpdateTeamTaskInput =
            serde_json::from_str(r#"{"assignedMemberId":null,"verificationGate":null}"#).unwrap();
        assert_eq!(patch_null.assigned_member_id, Some(None));
        assert_eq!(patch_null.verification_gate, Some(None));
        let after_null = store::update_task(&db, team_id, task_id, patch_null).unwrap();
        assert_eq!(after_null.assigned_member_id, None);
        assert_eq!(after_null.verification_gate, None);

        // 3. Non-null JSON values deserialize as Some(Some(...)) and set both fields.
        let patch_set: UpdateTeamTaskInput = serde_json::from_str(
            r#"{"assignedMemberId":"worker-b","verificationGate":{"kind":"command","command":"cargo test"}}"#,
        )
        .unwrap();
        assert_eq!(patch_set.assigned_member_id, Some(Some("worker-b".into())));
        assert!(matches!(
            patch_set.verification_gate,
            Some(Some(VerificationGate::Command { .. }))
        ));
        let after_set = store::update_task(&db, team_id, task_id, patch_set).unwrap();
        assert_eq!(after_set.assigned_member_id.as_deref(), Some("worker-b"));
        assert!(matches!(
            after_set.verification_gate,
            Some(VerificationGate::Command { .. })
        ));
    }

    #[test]
    fn lead_kickoff_is_idempotent_and_task_prompt_includes_role_snippet() {
        let _lock = RUNTIME_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        shutdown();
        let (_dir, db) = open_test_db();
        let mut input = sample_team_input("/repo");
        input.goal = "Ship autonomous orchestration".into();
        input.members[0].role_prompt = "Plan minimal DAG edges and review carefully".into();
        input.members[1].role_prompt = "Focus on backend tests and zero regressions".into();
        let detail = store::create_team(&db, input).unwrap();
        let team_id = &detail.team.id;

        store::bind_member_session(
            &db,
            team_id,
            "lead",
            Some("sess-lead"),
            Some(TransportMode::Mcp),
            Some(MemberStatus::Idle),
            None,
        )
        .unwrap();

        let transport = MockWakeTransport::default();
        transport.set_idle("lead");
        let first = scheduler::dispatch_ready_or_kickoff(&db, &transport, team_id).unwrap();
        assert!(first.lead_kicked_off);
        assert!(first.dispatched_tasks.is_empty());

        // Second call must be a no-op (leadKickoffSent already claimed).
        let second = scheduler::dispatch_ready_or_kickoff(&db, &transport, team_id).unwrap();
        assert!(!second.lead_kicked_off);
        assert!(second.dispatched_tasks.is_empty());

        let delivered = transport.wakes.lock().unwrap().clone();
        assert_eq!(delivered.len(), 1);
        assert_eq!(delivered[0].0, "lead");
        assert!(delivered[0].1.contains("Ship autonomous orchestration"));
        assert!(delivered[0].1.contains("Plan minimal DAG edges"));
        assert!(delivered[0].1.contains("worker-a"));

        // Task contract prompt for worker-a carries compact role_prompt snippet.
        let worker = store::get_member(&db, "worker-a").unwrap();
        let created = store::create_tasks_batch(
            &db,
            team_id,
            &[CreateTeamTaskInput {
                title: "Implement handler".into(),
                goal: "Add handler logic".into(),
                owned_paths: vec!["src/handler.rs".into()],
                ..Default::default()
            }],
        )
        .unwrap();
        let prompt = scheduler::format_task_contract_prompt(&worker, &created[0].to_contract());
        assert!(prompt.contains("Focus on backend tests and zero regressions"));

        // Inactive runtime hooks must be instant O(1) no-ops when no team runtime is active.
        shutdown();
        on_session_idle("sess-unrelated");
        on_session_usage("sess-unrelated", UsageDelta {
            context_growth: 1234, cost_usd: 0.50, ..Default::default()
        });
        assert!(!is_ipc_running());
    }
}
