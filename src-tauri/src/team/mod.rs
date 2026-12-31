//! Autonomous Cross-CLI Agent Team backend orchestration engine (R1/R2).
//!
//! Design principles:
//! - Zero intrusion into user Git repositories or global CLI native configs.
//! - All state (teams, members, DAG tasks, dependencies, path leases, Mailbox)
//!   persists in Cliora's local-only SQLite v47 tables.
//! - Lazy per-user local IPC (`ipc.rs`, physically isolated from `secrets/ipc.rs`)
//!   starts only when an active team needs it and stops cleanly when idle.
//! - Dual-channel member integration:
//!   1. ACP members receive an ephemeral `cliora-team` stdio MCP server via
//!      `SessionEnvironment.mcp_servers` plus session-scoped env fallback.
//!   2. Terminal (PTY) members and non-MCP ACP bridges use session-scoped
//!      environment variables + the early-dispatched thin CLI helper.

pub mod cli;
pub mod dag;
pub mod ipc;
pub mod mcp;
pub mod scheduler;
pub mod store;

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use crate::database::Database;
use crate::team::dag::{
    DeliveryState, LeaseConflict, MailboxKind, MemberLaunchMode, MemberStatus, TaskStatus,
    TeamStatus, TransportMode,
};
use crate::team::ipc::{
    MemberTokenGrant, TeamIpcHandler, TeamIpcOperation, TeamIpcResponse, TeamIpcServer,
    TokenRegistry,
};
use crate::team::scheduler::{
    CompleteTaskResult, LiveWakeTransport, SendMessageResult, WakeTransport,
    DEFAULT_PTY_IDLE_QUIET_MS,
};
use crate::team::store::{
    ClaimOutcome, CreateTeamInput, CreateTeamMemberInput, CreateTeamTaskInput,
    StartupRecoveryReport, TeamDetail, TeamMailboxRecord, TeamMemberRecord, TeamRecord,
    TeamTaskRecord, UpdateTeamTaskInput,
};

pub const TEAM_MCP_SERVER_NAME: &str = "cliora-team";
pub const ENV_TEAM_SOCKET: &str = "CLIORA_TEAM_SOCKET";
pub const ENV_TEAM_TOKEN: &str = "CLIORA_TEAM_TOKEN";
pub const ENV_TEAM_ID: &str = "CLIORA_TEAM_ID";
pub const ENV_TEAM_MEMBER_ID: &str = "CLIORA_TEAM_MEMBER_ID";
pub const ENV_TEAM_HELPER: &str = "CLIORA_TEAM_HELPER";
pub const TEAM_UPDATED_EVENT: &str = "cliora:team-updated";
pub const TEAM_MAILBOX_EVENT: &str = "cliora:team-mailbox";

/// Ephemeral session-scoped launch context injected into a member's `LaunchPlan`.
/// Never written to SQLite or `workbench_restore`.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberLaunchContext {
    pub team_id: String,
    pub member_id: String,
    pub socket_address: String,
    pub token: String,
    pub helper_executable: String,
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
}

struct RuntimeState {
    app: Mutex<Option<AppHandle>>,
    db: Mutex<Option<Arc<Database>>>,
    tokens: Arc<TokenRegistry>,
    server: Mutex<Option<TeamIpcServer>>,
}

impl RuntimeState {
    fn new() -> Self {
        Self {
            app: Mutex::new(None),
            db: Mutex::new(None),
            tokens: Arc::new(TokenRegistry::new()),
            server: Mutex::new(None),
        }
    }
}

static RUNTIME: OnceLock<RuntimeState> = OnceLock::new();

fn runtime() -> &'static RuntimeState {
    RUNTIME.get_or_init(RuntimeState::new)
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

fn emit_mailbox_event(msg: &TeamMailboxRecord) {
    let app = runtime().app.lock().unwrap_or_else(|e| e.into_inner()).clone();
    if let Some(app) = app {
        let _ = app.emit(TEAM_MAILBOX_EVENT, msg);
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
    *runtime().db.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::clone(db));
    let mut guard = runtime().server.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(existing) = guard.as_ref() {
        return Ok(existing.address().to_owned());
    }
    let handler = Arc::new(BrokerHandler {
        db: Arc::clone(db),
        transport: Arc::new(LiveWakeTransport),
        pty_quiet_ms: DEFAULT_PTY_IDLE_QUIET_MS,
    });
    let server = TeamIpcServer::start(None, runtime().tokens.clone(), handler)?;
    let address = server.address().to_owned();
    *guard = Some(server);
    Ok(address)
}

/// Stop the local Team IPC server when no live teams remain in SQLite.
pub fn stop_ipc_if_idle(db: &Database) {
    let live = store::has_live_teams(db).unwrap_or(false);
    if !live {
        let mut guard = runtime().server.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(server) = guard.take() {
            server.stop();
        }
        runtime().tokens.clear();
    }
}

/// Startup recovery: moves leftover `in_progress`/`verifying` tasks to `paused`,
/// releases stale active leases, and pauses leftover busy members. Never starts
/// the IPC listener eagerly.
pub fn recover_on_startup(db: &Arc<Database>) -> Result<StartupRecoveryReport, String> {
    *runtime().db.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::clone(db));
    store::recover_on_startup(db)
}

/// Clean shutdown called on application exit. Revokes all tokens and removes socket.
pub fn shutdown() {
    runtime().tokens.clear();
    let mut guard = runtime().server.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(server) = guard.take() {
        server.stop();
    }
}

/// Called by `session_host` and `acp` when a session closes or exits.
/// Instant O(1) no-op when no Agent Team is active.
pub fn on_session_ended(session_id: &str) {
    if runtime().tokens.is_empty() && !is_ipc_running() {
        return;
    }
    let revoked = runtime().tokens.revoke_session(session_id);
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
        }
    }
}

pub fn create_team(db: &Arc<Database>, input: CreateTeamInput) -> Result<TeamDetail, String> {
    let detail = store::create_team(db, input)?;
    let _ = ensure_ipc_running(db)?;
    emit_team_updated(&detail.team.id);
    Ok(detail)
}

pub fn list_teams(db: &Database) -> Result<Vec<TeamRecord>, String> {
    store::list_teams(db)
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

/// Prepare ephemeral session-scoped IPC credentials for launching one team member.
/// Starts the per-user Team IPC listener lazily on demand.
pub fn prepare_member_launch(
    db: &Arc<Database>,
    team_id: &str,
    member_id: &str,
) -> Result<MemberLaunchContext, String> {
    let member = store::get_member(db, member_id)?;
    if member.team_id != team_id {
        return Err("成员不属于指定团队".into());
    }
    let socket_address = ensure_ipc_running(db)?;
    let token = runtime().tokens.issue(team_id, member_id, None);
    let helper_executable = std::env::current_exe()
        .map_err(|e| format!("无法定位 Cliora 可执行文件路径：{e}"))?
        .to_string_lossy()
        .into_owned();
    Ok(MemberLaunchContext {
        team_id: team_id.to_owned(),
        member_id: member_id.to_owned(),
        socket_address,
        token,
        helper_executable,
    })
}

/// Bind a newly started ACP or PTY `session_id` to a team member and update its
/// effective `transport_mode` (`mcp` vs `cli_fallback` when an ACP bridge does not
/// declare `mcp.stdio`).
pub fn bind_member_session(
    db: &Database,
    team_id: &str,
    member_id: &str,
    session_id: &str,
    token: Option<&str>,
) -> Result<TeamMemberRecord, String> {
    let member = store::get_member(db, member_id)?;
    if member.team_id != team_id {
        return Err("成员不属于指定团队".into());
    }
    if let Some(tok) = token {
        runtime().tokens.bind_session(tok, session_id);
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
    )?;
    emit_team_updated(team_id);
    Ok(updated)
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
    if let Some(session_id) = member.session_id.as_deref() {
        let _ = store::mark_session_disconnected(db, session_id);
        match member.launch_mode {
            MemberLaunchMode::Acp => {
                let _ = crate::acp::close(session_id);
            }
            MemberLaunchMode::Terminal => {
                let _ = crate::session_host::close(session_id);
            }
        }
    }
    let updated = store::set_member_status(db, team_id, member_id, MemberStatus::Stopped)?;
    emit_team_updated(team_id);
    Ok(updated)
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
    let _ = ensure_ipc_running(db)?;
    let updated = store::update_team_status(db, team_id, TeamStatus::Active, None)?;
    let dispatched = scheduler::try_auto_dispatch_ready_tasks(
        db,
        &LiveWakeTransport,
        team_id,
        DEFAULT_PTY_IDLE_QUIET_MS,
    )?;
    emit_team_updated(team_id);
    Ok((updated, dispatched))
}

pub fn disband_team(db: &Database, team_id: &str) -> Result<TeamRecord, String> {
    runtime().tokens.revoke_team(team_id);
    let detail = store::get_team_detail(db, team_id)?;
    for member in &detail.members {
        if let Some(session_id) = member.session_id.as_deref() {
            match member.launch_mode {
                MemberLaunchMode::Acp => {
                    let _ = crate::acp::close(session_id);
                }
                MemberLaunchMode::Terminal => {
                    let _ = crate::session_host::close(session_id);
                }
            }
        }
    }
    let updated = store::update_team_status(
        db,
        team_id,
        TeamStatus::Disbanded,
        Some("团队已解散"),
    )?;
    stop_ipc_if_idle(db);
    emit_team_updated(team_id);
    Ok(updated)
}

pub fn complete_team(db: &Database, team_id: &str) -> Result<TeamRecord, String> {
    runtime().tokens.revoke_team(team_id);
    let updated = store::update_team_status(db, team_id, TeamStatus::Completed, None)?;
    stop_ipc_if_idle(db);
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
        DEFAULT_PTY_IDLE_QUIET_MS,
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
    let updated = store::update_task(db, team_id, task_id, patch)?;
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
    let result = scheduler::handle_complete_task(
        db,
        &LiveWakeTransport,
        team_id,
        actor_member_id,
        task_id,
        result_summary,
        reviewer_decision,
        reviewer_notes,
        DEFAULT_PTY_IDLE_QUIET_MS,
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
) -> Result<CompleteTaskResult, String> {
    let result = scheduler::approve_task_gate_human(
        db,
        &LiveWakeTransport,
        team_id,
        task_id,
        note,
        DEFAULT_PTY_IDLE_QUIET_MS,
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
    let (task, _) = store::transition_task_status(
        db,
        team_id,
        task_id,
        TaskStatus::Ready,
        Some("人工触发任务重试"),
        reassign_member_id,
    )?;
    let dispatched = scheduler::try_auto_dispatch_ready_tasks(
        db,
        &LiveWakeTransport,
        team_id,
        DEFAULT_PTY_IDLE_QUIET_MS,
    )?;
    emit_team_updated(team_id);
    Ok((task, dispatched))
}

pub fn reassign_task(
    db: &Database,
    team_id: &str,
    task_id: &str,
    member_id: Option<&str>,
) -> Result<(TeamTaskRecord, Vec<String>), String> {
    retry_task(db, team_id, task_id, Some(member_id))
}

pub fn skip_task(
    db: &Database,
    team_id: &str,
    task_id: &str,
    reason: Option<&str>,
) -> Result<TeamTaskRecord, String> {
    let (task, _) = store::transition_task_status(
        db,
        team_id,
        task_id,
        TaskStatus::Cancelled,
        reason.or(Some("人工跳过任务")),
        None,
    )?;
    emit_team_updated(team_id);
    Ok(task)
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
    let result = scheduler::handle_send_message(
        db,
        &LiveWakeTransport,
        team_id,
        from_member_id,
        to_member_id,
        task_id,
        kind,
        subject,
        body,
        DEFAULT_PTY_IDLE_QUIET_MS,
    )?;
    emit_mailbox_event(&result.message);
    emit_team_updated(team_id);
    Ok(result)
}

pub fn read_inbox(
    db: &Database,
    team_id: &str,
    member_id: &str,
    include_read: bool,
    mark_read: bool,
) -> Result<Vec<TeamMailboxRecord>, String> {
    store::read_inbox(db, team_id, member_id, include_read, mark_read)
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
    pub pty_quiet_ms: u64,
}

impl TeamIpcHandler for BrokerHandler {
    fn handle(&self, grant: MemberTokenGrant, operation: TeamIpcOperation) -> TeamIpcResponse {
        match self.dispatch(grant, operation) {
            Ok(data) => TeamIpcResponse::success(data),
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
        let team_id = &grant.team_id;
        let member_id = &grant.member_id;
        match operation {
            TeamIpcOperation::TeamStatus => {
                let detail = store::get_team_detail(&self.db, team_id)?;
                Ok(json!({
                    "team": detail.team,
                    "selfMemberId": member_id,
                    "members": detail.members,
                    "metrics": detail.metrics,
                    "activeLeases": detail.active_leases,
                }))
            }
            TeamIpcOperation::ListReadyTasks => {
                let tasks = store::list_ready_tasks(&self.db, team_id)?;
                let contracts: Vec<Value> = tasks
                    .iter()
                    .map(|task| {
                        json!({
                            "taskId": task.id,
                            "title": task.title,
                            "priority": task.priority,
                            "assignedMemberId": task.assigned_member_id,
                            "contract": task.to_contract(),
                        })
                    })
                    .collect();
                Ok(json!({ "tasks": contracts }))
            }
            TeamIpcOperation::CreateTasks { tasks } => {
                let created = store::create_tasks_batch(&self.db, team_id, &tasks)?;
                let dispatched = scheduler::try_auto_dispatch_ready_tasks(
                    &self.db,
                    self.transport.as_ref(),
                    team_id,
                    self.pty_quiet_ms,
                )?;
                emit_team_updated(team_id);
                Ok(json!({
                    "tasks": created,
                    "autoDispatched": dispatched,
                }))
            }
            TeamIpcOperation::ClaimTask { task_id } => {
                let outcome = store::claim_task_atomic(&self.db, team_id, &task_id, member_id)?;
                emit_team_updated(team_id);
                serde_json::to_value(outcome).map_err(|e| e.to_string())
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
                    self.pty_quiet_ms,
                    &[],
                )?;
                emit_team_updated(team_id);
                serde_json::to_value(result).map_err(|e| e.to_string())
            }
            TeamIpcOperation::SendMessage {
                to_member_id,
                task_id,
                subject,
                body,
            } => {
                let kind = if to_member_id.is_some() {
                    MailboxKind::Direct
                } else {
                    MailboxKind::Broadcast
                };
                let result = scheduler::handle_send_message(
                    &self.db,
                    self.transport.as_ref(),
                    team_id,
                    Some(member_id),
                    to_member_id.as_deref(),
                    task_id.as_deref(),
                    kind,
                    subject.as_deref().unwrap_or(""),
                    &body,
                    self.pty_quiet_ms,
                )?;
                emit_mailbox_event(&result.message);
                emit_team_updated(team_id);
                serde_json::to_value(result).map_err(|e| e.to_string())
            }
            TeamIpcOperation::ReadInbox { include_read } => {
                let messages =
                    store::read_inbox(&self.db, team_id, member_id, include_read, true)?;
                Ok(json!({ "messages": messages }))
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
    use super::*;
    use std::collections::HashMap;
    use std::sync::{Arc, Barrier, Mutex};
    use tempfile::tempdir;

    use crate::team::dag::{VerificationGate, MAX_MAILBOX_BODY_BYTES};
    use crate::team::scheduler::WakeDelivery;

    #[derive(Default)]
    struct MockWakeTransport {
        wakes: Mutex<Vec<(String, String)>>,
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
            _pty_quiet_ms: u64,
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
            _pty_quiet_ms: u64,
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
            0,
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
            0,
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
            0,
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
            0,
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
            0,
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
            0,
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
            0,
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
                0,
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
    fn startup_recovery_pauses_in_progress_and_verifying_tasks_and_releases_leases() {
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
        store::bind_member_session(&db, team_id, "worker-a", Some("sess-a"), None, None).unwrap();
        store::claim_task_atomic(&db, team_id, &tasks[0].id, "worker-a").unwrap();
        store::claim_task_atomic(&db, team_id, &tasks[1].id, "worker-b").unwrap();
        store::mark_task_verifying(&db, team_id, &tasks[1].id, "done").unwrap();

        let report = store::recover_on_startup(&db).unwrap();
        assert_eq!(report.paused_tasks, 2);
        assert_eq!(report.released_leases, 2);
        assert!(report.paused_members >= 2);

        let after = store::get_team_detail(&db, team_id).unwrap();
        assert!(after.active_leases.is_empty());
        assert!(after.tasks.iter().all(|t| t.status == TaskStatus::Paused));
        assert!(after.members.iter().all(|m| m.session_id.is_none()));
    }

    #[test]
    fn ipc_roundtrip_enforces_per_member_token_and_cleans_up_socket() {
        let (dir, db) = open_test_db();
        let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
        let team_id = &detail.team.id;
        let tokens = Arc::new(TokenRegistry::new());
        let lead_token = tokens.issue(team_id, "lead", Some("sess-lead"));
        let worker_token = tokens.issue(team_id, "worker-a", Some("sess-worker"));

        let transport = Arc::new(MockWakeTransport::default());
        let handler = Arc::new(BrokerHandler {
            db: db.clone(),
            transport,
            pty_quiet_ms: 0,
        });

        #[cfg(unix)]
        let sock_addr = dir.path().join("team-ipc-test.sock").to_string_lossy().into_owned();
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
        let unauth = ipc::call(Some(&sock_addr), "invalid-token", TeamIpcOperation::TeamStatus).unwrap();
        assert!(!unauth.ok);
        assert_eq!(unauth.code, ipc::CODE_UNAUTHORIZED);

        // Lead creates DAG task via IPC.
        let created = ipc::call(
            Some(&sock_addr),
            &lead_token,
            TeamIpcOperation::CreateTasks {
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

        // Worker lists ready tasks, claims, sends mailbox, and completes via IPC.
        let ready = ipc::call(Some(&sock_addr), &worker_token, TeamIpcOperation::ListReadyTasks).unwrap();
        assert!(ready.ok);
        assert_eq!(ready.data.as_ref().unwrap()["tasks"].as_array().unwrap().len(), 1);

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
            TeamIpcOperation::ReadInbox { include_read: false },
        )
        .unwrap();
        assert!(inbox.ok);
        assert_eq!(inbox.data.as_ref().unwrap()["messages"].as_array().unwrap().len(), 1);

        // Revoking worker token immediately blocks subsequent calls.
        tokens.revoke_session("sess-worker");
        let after_revoke = ipc::call(Some(&sock_addr), &worker_token, TeamIpcOperation::TeamStatus).unwrap();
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
            socket_address: "/tmp/team.sock".into(),
            token: "secret-tok".into(),
            helper_executable: "/usr/local/bin/cliora".into(),
        };
        let spec = ctx.mcp_server_spec();
        assert!(is_ephemeral_team_mcp(&spec));
        assert_eq!(spec.name, TEAM_MCP_SERVER_NAME);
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
            0,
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
            0,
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
            0,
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
            0,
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
            0,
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
            socket_address: "/tmp/cliora-team.sock".into(),
            token: "ephemeral-secret-session-token".into(),
            helper_executable: "/usr/local/bin/cliora".into(),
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
    fn pty_quiet_check_blocks_busy_input_or_output() {
        let active = crate::session_host::SessionActivity {
            running: true,
            started_at_ms: 1_000,
            last_input_ms: 5_000,
            last_output_ms: 8_000,
        };
        // Output happened 500ms ago -> NOT quiet!
        assert!(!scheduler::is_pty_quiet(&active, 8_500, 2_500));
        // Input happened 1000ms ago -> NOT quiet!
        let recent_input = crate::session_host::SessionActivity {
            last_input_ms: 9_000,
            ..active
        };
        assert!(!scheduler::is_pty_quiet(&recent_input, 10_000, 2_500));
        // Both input and output silent >= 2500ms -> quiet!
        assert!(scheduler::is_pty_quiet(&active, 11_000, 2_500));
        // Stopped session -> never quiet/injectable.
        let stopped = crate::session_host::SessionActivity {
            running: false,
            ..active
        };
        assert!(!scheduler::is_pty_quiet(&stopped, 20_000, 2_500));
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
        let (_dir, db) = open_test_db();
        shutdown();
        assert!(!is_ipc_running(), "IPC must not listen before any team is created");

        // Startup recovery on empty DB must NOT start IPC.
        let report = recover_on_startup(&db).unwrap();
        assert_eq!(report.paused_tasks, 0);
        assert!(!is_ipc_running(), "recover_on_startup must keep IPC idle");

        // Creating an active team starts IPC lazily.
        let detail = create_team(&db, sample_team_input("/repo")).unwrap();
        assert!(is_ipc_running(), "active team must start IPC lazily");

        // Disbanding the last live team stops IPC and revokes tokens.
        disband_team(&db, &detail.team.id).unwrap();
        assert!(!is_ipc_running(), "disbanding last live team must stop IPC");
    }
}
