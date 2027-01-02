//! SQLite persistence layer for Agent Teams (local-only tables).
//!
//! All team state lives in Cliora's local SQLite database (`agent_teams`,
//! `agent_team_members`, `agent_team_tasks`, `agent_team_task_deps`,
//! `agent_team_mailbox`, `agent_team_mailbox_receipts`, `agent_team_leases`). Nothing is ever written into the
//! user's Git repository or any CLI's global native configuration.

use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::database::Database;
use crate::team::dag::{
    self, ActiveLease, DeliveryState, LeaseAccessMode, LeaseConflict, MailboxKind,
    MemberLaunchMode, MemberStatus, SkipTaskMode, TaskContract, TaskStatus, TeamStatus,
    TransportMode, VerificationGate, MAX_MAILBOX_BODY_BYTES,
};

pub const DEFAULT_MAX_CONCURRENCY: u32 = 4;
pub const DEFAULT_MAX_AUTO_ROUNDS: u32 = 6;
pub const DEFAULT_MAX_GATE_RETRIES: u32 = 2;
pub const CONFIG_WAKE_CYCLE_BASE: &str = "wakeCycleBase";
pub const CONFIG_LEAD_KICKOFF_SENT: &str = "leadKickoffSent";

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamRecord {
    pub id: String,
    pub name: String,
    pub goal: String,
    pub status: TeamStatus,
    pub project_id: Option<String>,
    pub workspace_dir: String,
    pub max_concurrency: u32,
    pub max_auto_rounds: u32,
    pub max_gate_retries: u32,
    pub cost_budget_usd: Option<f64>,
    pub auto_wake_count: u64,
    pub mailbox_count: u64,
    pub retry_count: u64,
    pub estimated_cost_usd: f64,
    pub pause_reason: Option<String>,
    pub config: serde_json::Value,
    pub created_at: i64,
    pub updated_at: i64,
}

impl TeamRecord {
    /// Cumulative wake count at last task completion or human resume. Team-level circuit breaking measures wakes in the
    /// current active cycle (`auto_wake_count - wake_cycle_base()`) while keeping
    /// the observable `auto_wake_count` metric strictly monotonic.
    pub fn wake_cycle_base(&self) -> u64 {
        self.config
            .get(CONFIG_WAKE_CYCLE_BASE)
            .and_then(serde_json::Value::as_u64)
            .unwrap_or(0)
    }

    /// Whether the Lead member has already been woken once to decompose the
    /// initial DAG when the team was created without preset tasks.
    pub fn lead_kickoff_sent(&self) -> bool {
        self.config
            .get(CONFIG_LEAD_KICKOFF_SENT)
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false)
    }
}

fn lexical_normalize(path: &Path) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => return None,
            other => out.push(other.as_os_str()),
        }
    }
    Some(out)
}

fn path_starts_with_components(target: &Path, root: &Path) -> bool {
    #[cfg(windows)]
    {
        let t_comps: Vec<String> = target
            .components()
            .map(|c| c.as_os_str().to_string_lossy().to_ascii_lowercase())
            .collect();
        let r_comps: Vec<String> = root
            .components()
            .map(|c| c.as_os_str().to_string_lossy().to_ascii_lowercase())
            .collect();
        t_comps.len() >= r_comps.len() && t_comps[..r_comps.len()] == r_comps[..]
    }
    #[cfg(not(windows))]
    {
        target.starts_with(root)
    }
}

fn canonicalize_with_nonexistent_tail(path: &Path) -> Option<PathBuf> {
    if let Ok(canon) = std::fs::canonicalize(path) {
        return Some(canon);
    }
    let mut tail = Vec::new();
    let mut cursor = path;
    loop {
        let name = cursor.file_name()?.to_os_string();
        tail.push(name);
        cursor = cursor.parent()?;
        if let Ok(mut canon) = std::fs::canonicalize(cursor) {
            for seg in tail.into_iter().rev() {
                canon.push(seg);
            }
            return Some(canon);
        }
    }
}

fn is_path_within_root(target: &Path, root: &Path) -> bool {
    let Some(norm_target) = lexical_normalize(target) else {
        return false;
    };
    let Some(norm_root) = lexical_normalize(root) else {
        return false;
    };
    if let Ok(canon_root) = std::fs::canonicalize(&norm_root) {
        return canonicalize_with_nonexistent_tail(&norm_target)
            .is_some_and(|canon_target| path_starts_with_components(&canon_target, &canon_root));
    }
    path_starts_with_components(&norm_target, &norm_root)
}

/// Validate that a `VerificationGate::Command` working directory stays within
/// the team's `workspace_dir` or one of its member `worktree_path` directories.
/// Rejects parent traversal (`..`), absolute paths outside the team roots, and
/// symlinks resolving outside the team roots.
pub fn validate_command_gate_cwd(
    raw_cwd: &str,
    default_root: &str,
    allowed_roots: &[String],
) -> Result<PathBuf, String> {
    let trimmed = raw_cwd.trim();
    let mut roots: Vec<PathBuf> = Vec::new();
    let default_trimmed = default_root.trim();
    if !default_trimmed.is_empty() {
        roots.push(PathBuf::from(default_trimmed));
    }
    for root in allowed_roots {
        let r = root.trim();
        if !r.is_empty() {
            let pb = PathBuf::from(r);
            if !roots.contains(&pb) {
                roots.push(pb);
            }
        }
    }
    if roots.is_empty() {
        return Err("当前团队未配置有效工作目录，无法检查验证命令的工作目录".into());
    }
    if trimmed.is_empty() {
        return Ok(roots[0].clone());
    }
    let candidate = Path::new(trimmed);
    if candidate.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(format!("验证命令的工作目录不能包含上级目录（..）：{trimmed}"));
    }
    let resolved = if candidate.is_relative() {
        roots[0].join(candidate)
    } else {
        candidate.to_path_buf()
    };
    if roots.iter().any(|root| is_path_within_root(&resolved, root)) {
        Ok(resolved)
    } else {
        Err(format!(
            "验证命令的工作目录（{trimmed}）必须位于团队工作目录或成员工作树内"
        ))
    }
}

pub(super) fn gate_working_directory(
    db: &Database, task: &TeamTaskRecord, cwd: Option<&str>,
) -> Result<PathBuf, String> {
    db.with_connection(|conn| {
        let (workspace, roots) = team_allowed_roots_conn(conn, &task.team_id)?;
        let root = task.execution_root.as_deref().unwrap_or(&workspace);
        validate_command_gate_cwd(cwd.unwrap_or_default(), root, &roots)
    })
}

fn team_allowed_roots_conn(tx: &Connection, team_id: &str) -> Result<(String, Vec<String>), String> {
    let workspace_dir: String = tx
        .query_row(
            "SELECT workspace_dir FROM agent_teams WHERE id = ?1",
            [team_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "团队不存在".to_owned())?;
    let mut roots = Vec::new();
    let ws = workspace_dir.trim();
    if !ws.is_empty() {
        roots.push(ws.to_owned());
    }
    let mut stmt = tx
        .prepare("SELECT worktree_path FROM agent_team_members WHERE team_id = ?1 AND worktree_path IS NOT NULL")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([team_id], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    for row in rows {
        let wt = row.map_err(|e| e.to_string())?;
        let trimmed = wt.trim();
        if !trimmed.is_empty() && !roots.iter().any(|existing| existing == trimmed) {
            roots.push(trimmed.to_owned());
        }
    }
    Ok((ws.to_owned(), roots))
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamMemberRecord {
    pub id: String,
    pub team_id: String,
    pub name: String,
    pub role: String,
    pub role_prompt: String,
    pub is_lead: bool,
    pub tool_id: String,
    pub launch_mode: MemberLaunchMode,
    pub model: Option<String>,
    pub permission_profile: String,
    pub session_id: Option<String>,
    pub native_session_id: Option<String>,
    pub last_session_id: Option<String>,
    pub resume_account_id: Option<String>,
    pub resume_context_id: Option<String>,
    pub resume_protocol: Option<String>,
    pub cost_watermark_usd: f64,
    pub worktree_path: Option<String>,
    pub shared_directory: bool,
    pub status: MemberStatus,
    pub transport_mode: TransportMode,
    pub auto_wake_count: u64,
    /// Cumulative positive growth in ACP context occupancy, including re-growth after compaction.
    pub tokens_used: u64,
    pub reported_input_tokens: Option<u64>,
    pub reported_output_tokens: Option<u64>,
    pub reported_turns: u64,
    pub wake_prompt_bytes: u64,
    pub mailbox_wakes: u64,
    pub mailbox_deliveries: u64,
    pub messages_sent: u64,
    pub gate_failures: u64,
    pub estimated_cost_usd: f64,
    pub last_active_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TeamTaskRecord {
    pub id: String,
    pub team_id: String,
    pub title: String,
    pub goal: String,
    pub status: TaskStatus,
    pub priority: i32,
    pub assigned_member_id: Option<String>,
    pub claimed_by_member_id: Option<String>,
    pub execution_root: Option<String>,
    pub depends_on: Vec<String>,
    pub owned_paths: Vec<String>,
    pub acceptance_criteria: Vec<String>,
    pub verification_gate: Option<VerificationGate>,
    pub upstream_summary: String,
    pub result_summary: String,
    pub last_gate_diagnostic: Option<String>,
    pub status_reason: Option<String>,
    pub auto_rounds: u32,
    pub gate_retries: u32,
    pub max_retries: u32,
    pub skip_unblocks_downstream: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub started_at: Option<i64>,
    pub completed_at: Option<i64>,
}

impl TeamTaskRecord {
    pub fn to_contract(&self) -> TaskContract {
        TaskContract {
            task_id: self.id.clone(),
            title: self.title.clone(),
            goal: self.goal.clone(),
            owned_paths: self.owned_paths.clone(),
            acceptance_criteria: self.acceptance_criteria.clone(),
            verification_gate: self.verification_gate.clone(),
            upstream_summary: self.upstream_summary.clone(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TeamMailboxRecord {
    pub id: String,
    pub team_id: String,
    pub from_member_id: Option<String>,
    pub to_member_id: Option<String>,
    pub task_id: Option<String>,
    pub kind: MailboxKind,
    pub subject: String,
    pub body: String,
    pub delivery_state: DeliveryState,
    pub read_at: Option<i64>,
    pub created_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TeamLeaseRecord {
    pub id: String,
    pub team_id: String,
    pub task_id: String,
    pub member_id: String,
    pub worktree_root: String,
    pub path_pattern: String,
    pub access_mode: LeaseAccessMode,
    pub active: bool,
    pub acquired_at: i64,
    pub released_at: Option<i64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamMetrics {
    pub auto_wake_count: u64,
    pub mailbox_count: u64,
    pub retry_count: u64,
    pub total_tokens: u64,
    pub estimated_cost_usd: f64,
    pub total_tasks: usize,
    pub ready_tasks: usize,
    pub blocked_tasks: usize,
    pub active_tasks: usize,
    pub waiting_human_tasks: usize,
    pub paused_tasks: usize,
    pub completed_tasks: usize,
    pub failed_tasks: usize,
    pub cancelled_tasks: usize,
    pub active_leases: usize,
    pub all_tasks_completed: bool,
    pub interrupted_members: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamDetail {
    pub team: TeamRecord,
    pub members: Vec<TeamMemberRecord>,
    pub tasks: Vec<TeamTaskRecord>,
    pub active_leases: Vec<TeamLeaseRecord>,
    pub mailbox: Vec<TeamMailboxRecord>,
    pub metrics: TeamMetrics,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTeamMemberInput {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    #[serde(default = "default_worker_role")]
    pub role: String,
    #[serde(default)]
    pub role_prompt: String,
    #[serde(default)]
    pub is_lead: bool,
    pub tool_id: String,
    #[serde(default)]
    pub launch_mode: MemberLaunchMode,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default = "default_permission_profile")]
    pub permission_profile: String,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub shared_directory: bool,
}

fn default_worker_role() -> String {
    "worker".to_owned()
}

fn default_permission_profile() -> String {
    "manual".to_owned()
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTeamTaskInput {
    /// Optional symbolic key so a single batch can declare `dependsOn` between newly created tasks.
    #[serde(default)]
    pub client_key: Option<String>,
    pub title: String,
    #[serde(default)]
    pub goal: String,
    #[serde(default)]
    pub priority: i32,
    #[serde(default)]
    pub assigned_member_id: Option<String>,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub owned_paths: Vec<String>,
    #[serde(default)]
    pub acceptance_criteria: Vec<String>,
    #[serde(default)]
    pub verification_gate: Option<VerificationGate>,
    #[serde(default)]
    pub max_retries: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTeamInput {
    pub name: String,
    #[serde(default)]
    pub goal: String,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub workspace_dir: String,
    #[serde(default)]
    pub max_concurrency: Option<u32>,
    #[serde(default)]
    pub max_auto_rounds: Option<u32>,
    #[serde(default)]
    pub max_gate_retries: Option<u32>,
    #[serde(default)]
    pub cost_budget_usd: Option<f64>,
    #[serde(default)]
    pub config: Option<serde_json::Value>,
    #[serde(default)]
    pub base_ref: Option<String>,
    #[serde(default)]
    pub initial_attachments: Vec<crate::acp::AcpAttachment>,
    #[serde(default)]
    pub members: Vec<CreateTeamMemberInput>,
    #[serde(default)]
    pub tasks: Vec<CreateTeamTaskInput>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateTeamMemberInput {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub role_prompt: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub model: Option<Option<String>>,
    #[serde(default)]
    pub permission_profile: Option<String>,
    #[serde(default)]
    pub shared_directory: Option<bool>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub worktree_path: Option<Option<String>>,
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: serde::Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    serde::Deserialize::deserialize(deserializer).map(Some)
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateTeamTaskInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_updated_at: Option<i64>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub goal: Option<String>,
    #[serde(default)]
    pub priority: Option<i32>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub assigned_member_id: Option<Option<String>>,
    #[serde(default)]
    pub depends_on: Option<Vec<String>>,
    #[serde(default)]
    pub owned_paths: Option<Vec<String>>,
    #[serde(default)]
    pub acceptance_criteria: Option<Vec<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub verification_gate: Option<Option<VerificationGate>>,
    #[serde(default)]
    pub max_retries: Option<u32>,
}

/// The broker accepts a narrower contract than the desktop. Gate configuration
/// and retry limits never come from an agent editing a task.
#[derive(Clone, Debug, Serialize, Deserialize, rmcp::schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LeadTaskPatch {
    pub task_id: String,
    pub expected_updated_at: i64,
    pub title: Option<String>,
    pub goal: Option<String>,
    pub priority: Option<i32>,
    pub assigned_member_id: Option<String>,
    pub depends_on: Option<Vec<String>>,
    pub owned_paths: Option<Vec<String>>,
    pub acceptance_criteria: Option<Vec<String>>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum ClaimOutcome {
    Claimed {
        task: Box<TeamTaskRecord>,
        contract: Box<TaskContract>,
        leases: Vec<TeamLeaseRecord>,
    },
    AlreadyClaimed {
        reason: String,
    },
    ConcurrencyLimit {
        active: usize,
        limit: u32,
    },
    LeaseConflict {
        conflicts: Vec<LeaseConflict>,
    },
    CircuitBreaker {
        reason: String,
    },
    TeamNotActive {
        status: TeamStatus,
    },
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StartupRecoveryReport {
    pub paused_tasks: usize,
    pub released_leases: usize,
    pub paused_members: usize,
    #[serde(default)]
    pub paused_teams: usize,
    #[serde(skip)]
    pub affected_team_ids: Vec<String>,
}

mod contracts;

fn clean_text(raw: &str, max_bytes: usize) -> String {
    dag::truncate_utf8(&super::redact_team_text(raw.trim()), max_bytes).to_owned()
}

fn validate_assignee(gate: Option<&VerificationGate>, member_id: Option<&str>) -> Result<(), String> {
    if let (Some(gate), Some(member_id)) = (gate, member_id) {
        if gate.is_reviewer(member_id) {
            return Err("任务执行人与复核人必须是不同的团队成员".into());
        }
    }
    Ok(())
}

fn validate_team_limits(
    max_concurrency: u32,
    max_auto_rounds: u32,
    max_gate_retries: u32,
    cost_budget_usd: Option<f64>,
) -> Result<(), String> {
    if max_concurrency == 0 || max_concurrency > 32 {
        return Err("同时工作的成员数必须在 1 至 32 之间".into());
    }
    if max_auto_rounds == 0 || max_auto_rounds > 100 {
        return Err("自动轮次上限必须在 1 至 100 之间".into());
    }
    if max_gate_retries > 20 {
        return Err("验证重试次数不能超过 20".into());
    }
    if let Some(budget) = cost_budget_usd {
        if !budget.is_finite() || budget <= 0.0 {
            return Err("费用上限必须为正数".into());
        }
    }
    Ok(())
}

pub fn create_team(db: &Database, input: CreateTeamInput) -> Result<TeamDetail, String> {
    let name = clean_text(&input.name, 200);
    if name.is_empty() {
        return Err("团队名称不能为空".into());
    }
    crate::acp::validate_team_attachments(&input.initial_attachments)?;
    let goal = clean_text(&input.goal, 4096);
    let max_concurrency = input.max_concurrency.unwrap_or(DEFAULT_MAX_CONCURRENCY);
    let max_auto_rounds = input.max_auto_rounds.unwrap_or(DEFAULT_MAX_AUTO_ROUNDS);
    let max_gate_retries = input.max_gate_retries.unwrap_or(DEFAULT_MAX_GATE_RETRIES);
    validate_team_limits(max_concurrency, max_auto_rounds, max_gate_retries, input.cost_budget_usd)?;

    let mut config_val = input.config.unwrap_or_else(|| serde_json::json!({}));
    if let Some(base_ref) = input.base_ref.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if !config_val.is_object() {
            config_val = serde_json::json!({});
        }
        if let Some(config) = config_val.as_object_mut() {
            config.insert(
                limits::CONFIG_BASE_REF.to_owned(),
                serde_json::Value::String(base_ref.to_owned()),
            );
        }
    }
    limits::validate_config(&config_val)?;
    if let Some(config) = config_val.as_object_mut() {
        config.remove(CONFIG_WAKE_CYCLE_BASE);
        config.remove(CONFIG_LEAD_KICKOFF_SENT);
        config.remove(limits::CONFIG_PRE_RESTART_ACTIVE);
    }
    let config_json = serde_json::to_string(&config_val).map_err(|e| format!("无法序列化团队配置：{e}"))?;
    let team_id = Uuid::new_v4().to_string();
    let now = now_ms();

    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("无法开启创建团队事务：{e}"))?;
        crate::team::feature::require_conn(&tx)?;
        tx.execute(
            "INSERT INTO agent_teams(
                id, name, goal, status, project_id, workspace_dir,
                max_concurrency, max_auto_rounds, max_gate_retries, cost_budget_usd,
                config_json, created_at, updated_at
             ) VALUES (?1, ?2, ?3, 'active', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)",
            params![
                team_id,
                name,
                goal,
                input.project_id,
                input.workspace_dir.trim(),
                max_concurrency as i64,
                max_auto_rounds as i64,
                max_gate_retries as i64,
                input.cost_budget_usd,
                config_json,
                now,
            ],
        )
        .map_err(|e| format!("写入团队记录失败：{e}"))?;

        for member in &input.members {
            insert_member_tx(&tx, &team_id, member, now)?;
        }

        if !input.tasks.is_empty() {
            insert_tasks_batch_tx(&tx, &team_id, max_gate_retries, &input.tasks, now)?;
        }

        tx.commit().map_err(|e| format!("提交创建团队事务失败：{e}"))?;
        Ok(())
    })?;

    let detail = get_team_detail(db, &team_id)?;
    if !input.initial_attachments.is_empty() {
        if detail.tasks.is_empty() {
            super::stage_initial_attachments(&team_id, input.initial_attachments);
        } else if let Some(lead) = detail.members.iter().find(|m| m.is_lead) {
            let body = if goal.is_empty() {
                format!(
                    "建队时附带了 {} 项初始目标附件，请结合初始任务一起处理。",
                    input.initial_attachments.len()
                )
            } else {
                format!(
                    "建队初始目标：{}\n\n已附带 {} 项初始目标附件，请结合初始任务一起处理。",
                    dag::truncate_utf8(&goal, 1200),
                    input.initial_attachments.len()
                )
            };
            if let Ok(msg) = insert_mailbox(
                db,
                InsertMailboxParams {
                    team_id: &team_id,
                    from_member_id: None,
                    to_member_id: Some(&lead.id),
                    task_id: None,
                    kind: MailboxKind::Direct,
                    subject: "团队初始目标附件",
                    body: &body,
                    delivery_state: DeliveryState::Deferred,
                },
            ) {
                super::stage_message_attachments(&team_id, &msg.id, input.initial_attachments);
            }
        } else {
            super::stage_initial_attachments(&team_id, input.initial_attachments);
        }
    }

    get_team_detail(db, &team_id)
}

fn insert_member_tx(
    tx: &Connection,
    team_id: &str,
    member: &CreateTeamMemberInput,
    now: i64,
) -> Result<String, String> {
    let name = clean_text(&member.name, 120);
    if name.is_empty() {
        return Err("团队成员名称不能为空".into());
    }
    if member.is_lead && tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM agent_team_members WHERE team_id = ?1 AND is_lead = 1)",
        [team_id], |row| row.get::<_, bool>(0),
    ).map_err(|e| e.to_string())? {
        return Err("团队已有负责人，不能重复指定".into());
    }
    let tool_id = member.tool_id.trim();
    if tool_id.is_empty() {
        return Err(format!("成员「{name}」缺少目标 CLI 标识"));
    }
    let role = clean_text(&member.role, 64);
    let role = if role.is_empty() { "worker".to_owned() } else { role };
    let role_prompt = clean_text(&member.role_prompt, 4096);
    let permission_profile = {
        let p = member.permission_profile.trim();
        if p.is_empty() { "manual" } else { p }
    };
    let transport_mode = match member.launch_mode {
        MemberLaunchMode::Acp => TransportMode::Mcp,
        MemberLaunchMode::Terminal => TransportMode::CliFallback,
    };
    let id = member
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| Uuid::new_v4().to_string());

    tx.execute(
        "INSERT INTO agent_team_members(
            id, team_id, name, role, role_prompt, is_lead, tool_id, launch_mode,
            model, permission_profile, worktree_path, shared_directory,
            status, transport_mode, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 'idle', ?13, ?14, ?14)",
        params![
            id,
            team_id,
            name,
            role,
            role_prompt,
            if member.is_lead { 1 } else { 0 },
            tool_id,
            member.launch_mode.as_str(),
            member.model.as_deref().map(str::trim).filter(|s| !s.is_empty()),
            permission_profile,
            member.worktree_path.as_deref().map(str::trim).filter(|s| !s.is_empty()),
            if member.shared_directory { 1 } else { 0 },
            transport_mode.as_str(),
            now,
        ],
    )
    .map_err(|e| format!("写入团队成员「{name}」失败：{e}"))?;

    Ok(id)
}

pub fn add_member(
    db: &Database,
    team_id: &str,
    member: CreateTeamMemberInput,
) -> Result<TeamMemberRecord, String> {
    let now = now_ms();
    let member_id = db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("无法开启事务：{e}"))?;
        crate::team::feature::require_conn(&tx)?;
        load_live_team_conn(&tx, team_id)?;
        let id = insert_member_tx(&tx, team_id, &member, now)?;
        tx.execute("UPDATE agent_teams SET updated_at = ?1 WHERE id = ?2", params![now, team_id])
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(id)
    })?;
    get_member(db, &member_id)
}

pub fn update_member(
    db: &Database,
    team_id: &str,
    member_id: &str,
    patch: UpdateTeamMemberInput,
) -> Result<TeamMemberRecord, String> {
    let now = now_ms();
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("无法开启事务：{e}"))?;
        crate::team::feature::require_conn(&tx)?;
        load_live_team_conn(&tx, team_id)?;
        let existing = load_member_conn(&tx, member_id)?;
        if existing.team_id != team_id {
            return Err("成员不属于指定团队".into());
        }
        let next_name = match patch.name {
            Some(raw) => {
                let cleaned = clean_text(&raw, 120);
                if cleaned.is_empty() {
                    return Err("团队成员名称不能为空".into());
                }
                cleaned
            }
            None => existing.name.clone(),
        };
        let next_role = match patch.role {
            Some(raw) => {
                let cleaned = clean_text(&raw, 64);
                if cleaned.is_empty() { "worker".to_owned() } else { cleaned }
            }
            None => existing.role.clone(),
        };
        let next_role_prompt = match patch.role_prompt {
            Some(raw) => clean_text(&raw, 4096),
            None => existing.role_prompt.clone(),
        };
        let next_model = match patch.model {
            Some(opt) => opt.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(ToOwned::to_owned),
            None => existing.model.clone(),
        };
        let next_profile = match patch.permission_profile {
            Some(raw) => {
                let trimmed = raw.trim();
                crate::acp::AcpPermissionProfile::parse(trimmed).ok_or("成员权限档位无效")?;
                trimmed.to_owned()
            }
            None => existing.permission_profile.clone(),
        };
        let next_shared = patch.shared_directory.unwrap_or(existing.shared_directory);
        let next_worktree = match patch.worktree_path {
            Some(opt) => opt.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(ToOwned::to_owned),
            None => {
                if next_shared != existing.shared_directory {
                    None
                } else {
                    existing.worktree_path.clone()
                }
            }
        };
        tx.execute(
            "UPDATE agent_team_members
             SET name = ?1, role = ?2, role_prompt = ?3, model = ?4,
                 permission_profile = ?5, shared_directory = ?6, worktree_path = ?7,
                 updated_at = ?8
             WHERE id = ?9 AND team_id = ?10",
            params![
                next_name,
                next_role,
                next_role_prompt,
                next_model,
                next_profile,
                if next_shared { 1 } else { 0 },
                next_worktree,
                now,
                member_id,
                team_id,
            ],
        )
        .map_err(|e| format!("更新成员「{next_name}」失败：{e}"))?;
        tx.execute("UPDATE agent_teams SET updated_at = ?1 WHERE id = ?2", params![now, team_id])
            .map_err(|e| e.to_string())?;
        let updated = load_member_conn(&tx, member_id)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(updated)
    })
}

pub fn remove_member(db: &Database, team_id: &str, member_id: &str) -> Result<(), String> {
    let now = now_ms();
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("无法开启事务：{e}"))?;
        crate::team::feature::require_conn(&tx)?;
        load_live_team_conn(&tx, team_id)?;
        let member = load_member_conn(&tx, member_id)?;
        if member.team_id != team_id {
            return Err("成员不属于指定团队".into());
        }
        if member.is_lead {
            return Err("不能移除团队负责人".into());
        }
        if member.session_id.is_some() {
            return Err("请先停止该成员的会话再移除".into());
        }
        let has_active_task: bool = tx
            .query_row(
                "SELECT EXISTS(
                    SELECT 1 FROM agent_team_tasks
                    WHERE team_id = ?1
                      AND (
                        (status IN ('in_progress', 'verifying') AND claimed_by_member_id = ?2)
                        OR (status NOT IN ('completed', 'failed', 'cancelled')
                            AND json_extract(verification_gate_json, '$.reviewerMemberId') = ?2)
                      )
                )",
                params![team_id, member_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if has_active_task {
            return Err("该成员当前关联进行中任务或未完成任务的复核门禁，请先改派或调整复核人后再移除".into());
        }
        tx.execute(
            "DELETE FROM agent_team_members WHERE id = ?1 AND team_id = ?2",
            params![member_id, team_id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute("UPDATE agent_teams SET updated_at = ?1 WHERE id = ?2", params![now, team_id])
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    })
}

pub fn delete_team(db: &Database, team_id: &str) -> Result<(), String> {
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("无法开启事务：{e}"))?;
        let team = load_team_conn(&tx, team_id)?;
        if team.status.is_live() {
            return Err("仅可删除已完成、失败或已解散的历史团队；请先验收完成或解散团队".into());
        }
        tx.execute("DELETE FROM agent_teams WHERE id = ?1", [team_id])
            .map_err(|e| format!("删除历史团队失败：{e}"))?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    })?;
    super::clear_team_attachments(team_id);
    Ok(())
}

#[cfg(test)]
pub fn list_teams(db: &Database) -> Result<Vec<TeamRecord>, String> {
    db.with_read_connection(list_teams_conn)
}

fn list_teams_conn(conn: &Connection) -> Result<Vec<TeamRecord>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, name, goal, status, project_id, workspace_dir,
                    max_concurrency, max_auto_rounds, max_gate_retries, cost_budget_usd,
                    auto_wake_count, mailbox_count, retry_count, estimated_cost_usd,
                    pause_reason, config_json, created_at, updated_at
             FROM agent_teams
             ORDER BY updated_at DESC, created_at DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], map_team_row)
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| e.to_string())??);
    }
    Ok(out)
}

pub fn get_team(db: &Database, team_id: &str) -> Result<TeamRecord, String> {
    db.with_read_connection(|conn| load_team_conn(conn, team_id))
}

fn load_live_team_conn(conn: &Connection, team_id: &str) -> Result<TeamRecord, String> {
    let team = load_team_conn(conn, team_id)?;
    if !team.status.is_live() {
        return Err("团队已结束，无法继续操作".into());
    }
    Ok(team)
}

fn load_team_conn(conn: &Connection, team_id: &str) -> Result<TeamRecord, String> {
    conn.query_row(
        "SELECT id, name, goal, status, project_id, workspace_dir,
                max_concurrency, max_auto_rounds, max_gate_retries, cost_budget_usd,
                auto_wake_count, mailbox_count, retry_count, estimated_cost_usd,
                pause_reason, config_json, created_at, updated_at
         FROM agent_teams WHERE id = ?1",
        [team_id],
        map_team_row,
    )
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| "团队不存在".to_owned())?
}

fn map_team_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Result<TeamRecord, String>> {
    let status_raw: String = row.get(3)?;
    let config_raw: String = row.get(15)?;
    let record = (|| {
        let status = TeamStatus::parse(&status_raw)?;
        let config = serde_json::from_str(&config_raw).unwrap_or_else(|_| serde_json::json!({}));
        Ok(TeamRecord {
            id: row.get(0).map_err(|e| e.to_string())?,
            name: row.get(1).map_err(|e| e.to_string())?,
            goal: row.get(2).map_err(|e| e.to_string())?,
            status,
            project_id: row.get(4).map_err(|e| e.to_string())?,
            workspace_dir: row.get(5).map_err(|e| e.to_string())?,
            max_concurrency: row.get::<_, i64>(6).map_err(|e| e.to_string())?.max(1) as u32,
            max_auto_rounds: row.get::<_, i64>(7).map_err(|e| e.to_string())?.max(1) as u32,
            max_gate_retries: row.get::<_, i64>(8).map_err(|e| e.to_string())?.max(0) as u32,
            cost_budget_usd: row.get(9).map_err(|e| e.to_string())?,
            auto_wake_count: row.get::<_, i64>(10).map_err(|e| e.to_string())?.max(0) as u64,
            mailbox_count: row.get::<_, i64>(11).map_err(|e| e.to_string())?.max(0) as u64,
            retry_count: row.get::<_, i64>(12).map_err(|e| e.to_string())?.max(0) as u64,
            estimated_cost_usd: row.get::<_, f64>(13).map_err(|e| e.to_string())?.max(0.0),
            pause_reason: row.get(14).map_err(|e| e.to_string())?,
            config,
            created_at: row.get(16).map_err(|e| e.to_string())?,
            updated_at: row.get(17).map_err(|e| e.to_string())?,
        })
    })();
    Ok(record)
}

pub fn get_member(db: &Database, member_id: &str) -> Result<TeamMemberRecord, String> {
    db.with_read_connection(|conn| load_member_conn(conn, member_id))
}

// Coordination writes need current membership and authority, without
// deserializing the entire session, role prompt or accumulated usage.
fn member_is_lead(conn: &Connection, team_id: &str, member_id: &str) -> Result<bool, String> {
    conn.prepare_cached("SELECT is_lead FROM agent_team_members WHERE id = ?1 AND team_id = ?2")
        .and_then(|mut stmt| stmt.query_row(params![member_id, team_id], |row| row.get(0)))
        .optional().map_err(|e| e.to_string())?
        .ok_or_else(|| "成员不属于当前团队".to_owned())
}

const SELECT_MEMBER: &str = "SELECT id, team_id, name, role, role_prompt, is_lead, tool_id, launch_mode,
                model, permission_profile, session_id, worktree_path, shared_directory,
                status, transport_mode, auto_wake_count, tokens_used, estimated_cost_usd,
                last_active_at, created_at, updated_at,
                wake_prompt_bytes, mailbox_wakes, mailbox_deliveries, messages_sent, gate_failures,
                reported_input_tokens, reported_output_tokens, reported_turns,
                native_session_id, last_session_id, resume_account_id, resume_context_id,
                resume_protocol, cost_watermark_usd
         FROM agent_team_members";

fn load_member_conn(conn: &Connection, member_id: &str) -> Result<TeamMemberRecord, String> {
    conn.query_row(
        &format!("{SELECT_MEMBER} WHERE id = ?1"),
        [member_id],
        map_member_row,
    )
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| "团队成员不存在".to_owned())?
}

pub(super) fn list_members(db: &Database, team_id: &str) -> Result<Vec<TeamMemberRecord>, String> {
    db.with_connection(|conn| list_members_conn(conn, team_id))
}

pub(super) fn delivery_targets(
    db: &Database,
    team_id: &str,
    recipient: Option<&str>,
) -> Result<(u32, Vec<TeamMemberRecord>), String> {
    db.with_connection(|conn| {
        let limit = conn.prepare_cached("SELECT max_concurrency FROM agent_teams WHERE id = ?1")
            .map_err(|e| e.to_string())?
            .query_row([team_id], |row| row.get(0)).map_err(|e| e.to_string())?;
        let members = match recipient {
            Some(id) => vec![load_member_conn(conn, id)?],
            None => list_members_conn(conn, team_id)?,
        };
        Ok((limit, members))
    })
}

fn list_members_conn(conn: &Connection, team_id: &str) -> Result<Vec<TeamMemberRecord>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "{SELECT_MEMBER} WHERE team_id = ?1 ORDER BY is_lead DESC, created_at ASC"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([team_id], map_member_row)
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| e.to_string())??);
    }
    Ok(out)
}

fn map_member_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Result<TeamMemberRecord, String>> {
    let launch_raw: String = row.get(7)?;
    let status_raw: String = row.get(13)?;
    let transport_raw: String = row.get(14)?;
    let record = (|| {
        Ok(TeamMemberRecord {
            id: row.get(0).map_err(|e| e.to_string())?,
            team_id: row.get(1).map_err(|e| e.to_string())?,
            name: row.get(2).map_err(|e| e.to_string())?,
            role: row.get(3).map_err(|e| e.to_string())?,
            role_prompt: row.get(4).map_err(|e| e.to_string())?,
            is_lead: row.get::<_, i64>(5).map_err(|e| e.to_string())? != 0,
            tool_id: row.get(6).map_err(|e| e.to_string())?,
            launch_mode: MemberLaunchMode::parse(&launch_raw)?,
            model: row.get(8).map_err(|e| e.to_string())?,
            permission_profile: row.get(9).map_err(|e| e.to_string())?,
            session_id: row.get(10).map_err(|e| e.to_string())?,
            native_session_id: row.get(29).map_err(|e| e.to_string())?,
            last_session_id: row.get(30).map_err(|e| e.to_string())?,
            resume_account_id: row.get(31).map_err(|e| e.to_string())?,
            resume_context_id: row.get(32).map_err(|e| e.to_string())?,
            resume_protocol: row.get(33).map_err(|e| e.to_string())?,
            cost_watermark_usd: row.get::<_, f64>(34).map_err(|e| e.to_string())?.max(0.0),
            worktree_path: row.get(11).map_err(|e| e.to_string())?,
            shared_directory: row.get::<_, i64>(12).map_err(|e| e.to_string())? != 0,
            status: MemberStatus::parse(&status_raw)?,
            transport_mode: TransportMode::parse(&transport_raw)?,
            auto_wake_count: row.get::<_, i64>(15).map_err(|e| e.to_string())?.max(0) as u64,
            tokens_used: row.get::<_, i64>(16).map_err(|e| e.to_string())?.max(0) as u64,
            estimated_cost_usd: row.get::<_, f64>(17).map_err(|e| e.to_string())?.max(0.0),
            last_active_at: row.get(18).map_err(|e| e.to_string())?,
            created_at: row.get(19).map_err(|e| e.to_string())?,
            updated_at: row.get(20).map_err(|e| e.to_string())?,
            wake_prompt_bytes: row.get::<_, i64>(21).map_err(|e| e.to_string())?.max(0) as u64,
            mailbox_wakes: row.get::<_, i64>(22).map_err(|e| e.to_string())?.max(0) as u64,
            mailbox_deliveries: row.get::<_, i64>(23).map_err(|e| e.to_string())?.max(0) as u64,
            messages_sent: row.get::<_, i64>(24).map_err(|e| e.to_string())?.max(0) as u64,
            gate_failures: row.get::<_, i64>(25).map_err(|e| e.to_string())?.max(0) as u64,
            reported_input_tokens: row.get::<_, Option<i64>>(26).map_err(|e| e.to_string())?.map(|n| n.max(0) as u64),
            reported_output_tokens: row.get::<_, Option<i64>>(27).map_err(|e| e.to_string())?.map(|n| n.max(0) as u64),
            reported_turns: row.get::<_, i64>(28).map_err(|e| e.to_string())?.max(0) as u64,
        })
    })();
    Ok(record)
}

fn load_deps_map_conn(conn: &Connection, team_id: &str) -> Result<HashMap<String, Vec<String>>, String> {
    let mut stmt = conn
        .prepare("SELECT task_id, depends_on_task_id FROM agent_team_task_deps WHERE team_id = ?1")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([team_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(|e| e.to_string())?;
    let mut map: HashMap<String, Vec<String>> = HashMap::new();
    for row in rows {
        let (task_id, dep_id) = row.map_err(|e| e.to_string())?;
        map.entry(task_id).or_default().push(dep_id);
    }
    for deps in map.values_mut() {
        deps.sort();
    }
    Ok(map)
}

const SELECT_TASK: &str = "SELECT id, team_id, title, goal, status, priority, assigned_member_id,
                    claimed_by_member_id, owned_paths_json, acceptance_criteria_json,
                    verification_gate_json, upstream_summary, result_summary,
                    last_gate_diagnostic, status_reason, auto_rounds, gate_retries,
                    max_retries, created_at, updated_at, started_at, completed_at, execution_root,
                    skip_unblocks_downstream
             FROM agent_team_tasks";

fn load_task_conn(conn: &Connection, task_id: &str) -> Result<TeamTaskRecord, String> {
    let mut task = conn
        .prepare_cached(&format!("{SELECT_TASK} WHERE id = ?1"))
        .map_err(|e| e.to_string())?
        .query_row([task_id], map_task_row)
        .optional()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "任务不存在".to_owned())??;

    let mut stmt = conn
        .prepare_cached("SELECT depends_on_task_id FROM agent_team_task_deps WHERE task_id = ?1 ORDER BY depends_on_task_id")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([&task.id], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    for row in rows {
        task.depends_on.push(row.map_err(|e| e.to_string())?);
    }
    Ok(task)
}

fn list_tasks_conn(conn: &Connection, team_id: &str) -> Result<Vec<TeamTaskRecord>, String> {
    let deps_map = load_deps_map_conn(conn, team_id)?;
    let mut stmt = conn
        .prepare(&format!("{SELECT_TASK} WHERE team_id = ?1 ORDER BY priority DESC, created_at, id"))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([team_id], map_task_row)
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        let mut task = row.map_err(|e| e.to_string())??;
        if let Some(deps) = deps_map.get(&task.id) {
            task.depends_on = deps.clone();
        }
        out.push(task);
    }
    Ok(out)
}

// json_valid() alone also accepts scalars and objects. A malformed scope
// must never be presented as an unrestricted task or leak its raw contents.
pub(super) fn decode_owned_paths(raw: &str) -> Result<Vec<String>, &'static str> {
    serde_json::from_str(raw).map_err(|_| "任务负责路径数据无效")
}

fn map_task_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Result<TeamTaskRecord, String>> {
    let status_raw: String = row.get(4)?;
    let owned_raw: String = row.get(8)?;
    let criteria_raw: String = row.get(9)?;
    let gate_raw: Option<String> = row.get(10)?;
    let record = (|| {
        let owned_paths = decode_owned_paths(&owned_raw)?;
        let acceptance_criteria: Vec<String> = serde_json::from_str(&criteria_raw).map_err(|_| "任务验收标准数据无效")?;
        let mut verification_gate: Option<VerificationGate> = gate_raw
            .as_deref()
            .map(serde_json::from_str)
            .transpose()
            .map_err(|_| "任务验证数据无效")?;
        // Older records may predate redaction of reviewer instructions.
        if let Some(VerificationGate::Reviewer { instructions: Some(value), .. }) = &mut verification_gate {
            *value = super::redact_team_text(value);
        }
        Ok(TeamTaskRecord {
            id: row.get(0).map_err(|e| e.to_string())?,
            team_id: row.get(1).map_err(|e| e.to_string())?,
            title: row.get(2).map_err(|e| e.to_string())?,
            goal: row.get(3).map_err(|e| e.to_string())?,
            status: TaskStatus::parse(&status_raw)?,
            priority: row.get(5).map_err(|e| e.to_string())?,
            assigned_member_id: row.get(6).map_err(|e| e.to_string())?,
            claimed_by_member_id: row.get(7).map_err(|e| e.to_string())?,
            execution_root: row.get(22).map_err(|e| e.to_string())?,
            depends_on: Vec::new(),
            owned_paths,
            acceptance_criteria,
            verification_gate,
            upstream_summary: row.get(11).map_err(|e| e.to_string())?,
            result_summary: row.get(12).map_err(|e| e.to_string())?,
            last_gate_diagnostic: row.get(13).map_err(|e| e.to_string())?,
            status_reason: row.get(14).map_err(|e| e.to_string())?,
            auto_rounds: row.get::<_, i64>(15).map_err(|e| e.to_string())?.max(0) as u32,
            gate_retries: row.get::<_, i64>(16).map_err(|e| e.to_string())?.max(0) as u32,
            max_retries: row.get::<_, i64>(17).map_err(|e| e.to_string())?.max(0) as u32,
            skip_unblocks_downstream: row.get::<_, i64>(23).map_err(|e| e.to_string())? != 0,
            created_at: row.get(18).map_err(|e| e.to_string())?,
            updated_at: row.get(19).map_err(|e| e.to_string())?,
            started_at: row.get(20).map_err(|e| e.to_string())?,
            completed_at: row.get(21).map_err(|e| e.to_string())?,
        })
    })();
    Ok(record)
}

fn list_active_leases_conn(conn: &Connection, team_id: &str) -> Result<Vec<TeamLeaseRecord>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, team_id, task_id, member_id, worktree_root, path_pattern,
                    access_mode, active, acquired_at, released_at
             FROM agent_team_leases
             WHERE team_id = ?1 AND active = 1
             ORDER BY acquired_at ASC, id ASC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([team_id], map_lease_row)
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| e.to_string())??);
    }
    Ok(out)
}

fn map_lease_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Result<TeamLeaseRecord, String>> {
    let mode_raw: String = row.get(6)?;
    let record = (|| {
        Ok(TeamLeaseRecord {
            id: row.get(0).map_err(|e| e.to_string())?,
            team_id: row.get(1).map_err(|e| e.to_string())?,
            task_id: row.get(2).map_err(|e| e.to_string())?,
            member_id: row.get(3).map_err(|e| e.to_string())?,
            worktree_root: row.get(4).map_err(|e| e.to_string())?,
            path_pattern: row.get(5).map_err(|e| e.to_string())?,
            access_mode: LeaseAccessMode::parse(&mode_raw)?,
            active: row.get::<_, i64>(7).map_err(|e| e.to_string())? != 0,
            acquired_at: row.get(8).map_err(|e| e.to_string())?,
            released_at: row.get(9).map_err(|e| e.to_string())?,
        })
    })();
    Ok(record)
}

fn map_mailbox_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Result<TeamMailboxRecord, String>> {
    let kind_raw: String = row.get(5)?;
    let state_raw: String = row.get(8)?;
    let record = (|| {
        Ok(TeamMailboxRecord {
            id: row.get(0).map_err(|e| e.to_string())?,
            team_id: row.get(1).map_err(|e| e.to_string())?,
            from_member_id: row.get(2).map_err(|e| e.to_string())?,
            to_member_id: row.get(3).map_err(|e| e.to_string())?,
            task_id: row.get(4).map_err(|e| e.to_string())?,
            kind: MailboxKind::parse(&kind_raw)?,
            subject: row.get(6).map_err(|e| e.to_string())?,
            body: row.get(7).map_err(|e| e.to_string())?,
            delivery_state: DeliveryState::parse(&state_raw)?,
            read_at: row.get(9).map_err(|e| e.to_string())?,
            created_at: row.get(10).map_err(|e| e.to_string())?,
        })
    })();
    Ok(record)
}

pub fn list_mailbox(db: &Database, team_id: &str, limit: usize) -> Result<Vec<TeamMailboxRecord>, String> {
    db.with_read_connection(|conn| list_mailbox_conn(conn, team_id, limit, 0))
}

fn list_mailbox_conn(conn: &Connection, team_id: &str, limit: usize, offset: usize) -> Result<Vec<TeamMailboxRecord>, String> {
    let limit = limit.clamp(1, 500) as i64;
    let mut stmt = conn.prepare_cached(&format!(
        "{} WHERE team_id = ?1 ORDER BY created_at DESC, id DESC LIMIT ?2 OFFSET ?3",
        mailbox::SELECT_MESSAGE,
    )).map_err(|e| e.to_string())?;
    let rows = stmt.query_map(params![team_id, limit, offset as i64], map_mailbox_row).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| e.to_string())??);
    }
    out.reverse();
    Ok(out)
}

pub fn get_team_detail(db: &Database, team_id: &str) -> Result<TeamDetail, String> {
    db.with_read_connection(|conn| {
        let team = load_team_conn(conn, team_id)?;
        let members = list_members_conn(conn, team_id)?;
        let tasks = list_tasks_conn(conn, team_id)?;
        let active_leases = list_active_leases_conn(conn, team_id)?;
        let mailbox = list_mailbox_conn(conn, team_id, 200, 0)?;
        let total_tokens: u64 = members.iter().map(|m| m.tokens_used).sum();
        let completed_tasks = tasks.iter().filter(|t| t.status == TaskStatus::Completed).count();
        let cancelled_tasks = tasks.iter().filter(|t| t.status == TaskStatus::Cancelled).count();
        let interrupted_members = members
            .iter()
            .filter(|m| m.status == MemberStatus::Paused && m.session_id.is_none())
            .count();
        let metrics = TeamMetrics {
            auto_wake_count: team.auto_wake_count,
            mailbox_count: team.mailbox_count,
            retry_count: team.retry_count,
            total_tokens,
            estimated_cost_usd: team.estimated_cost_usd,
            total_tasks: tasks.len(),
            ready_tasks: tasks.iter().filter(|t| t.status == TaskStatus::Ready).count(),
            blocked_tasks: tasks.iter().filter(|t| t.status == TaskStatus::Blocked).count(),
            active_tasks: tasks.iter().filter(|t| t.status.is_active_execution()).count(),
            waiting_human_tasks: tasks.iter().filter(|t| t.status == TaskStatus::WaitingHuman).count(),
            paused_tasks: tasks.iter().filter(|t| t.status == TaskStatus::Paused).count(),
            completed_tasks,
            failed_tasks: tasks.iter().filter(|t| t.status == TaskStatus::Failed).count(),
            cancelled_tasks,
            active_leases: active_leases.len(),
            all_tasks_completed: !tasks.is_empty()
                && completed_tasks > 0
                && completed_tasks + cancelled_tasks == tasks.len(),
            interrupted_members,
        };

        Ok(TeamDetail {
            team,
            members,
            tasks,
            active_leases,
            mailbox,
            metrics,
        })
    })
}

pub fn update_team_status(
    db: &Database,
    team_id: &str,
    status: TeamStatus,
    pause_reason: Option<&str>,
) -> Result<TeamRecord, String> {
    let now = now_ms();
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let team = load_live_team_conn(&tx, team_id)?;
        if status == TeamStatus::Active {
            crate::team::feature::require_conn(&tx)?;
            if let Some(reason) = team.exhausted_budget() {
                return Err(reason);
            }
            if team.status == TeamStatus::Active {
                return Ok(());
            }
        }
        let changed = tx
            .execute(
                "UPDATE agent_teams SET status = ?1, pause_reason = ?2, updated_at = ?3 WHERE id = ?4",
                params![status.as_str(), pause_reason, now, team_id],
            )
            .map_err(|e| e.to_string())?;
        if changed == 0 {
            return Err("团队不存在".into());
        }
        if !status.is_live() {
            retire_active_handoffs_tx(&tx, Some(team_id))?;
            tx.execute(
                "UPDATE agent_team_leases SET active = 0, released_at = ?1 WHERE team_id = ?2 AND active = 1",
                params![now, team_id],
            )
            .map_err(|e| e.to_string())?;
            tx.execute(
                "UPDATE agent_team_members SET status = 'stopped', session_id = NULL, updated_at = ?1 WHERE team_id = ?2",
                params![now, team_id],
            )
            .map_err(|e| e.to_string())?;
            tx.execute(
                "UPDATE agent_team_tasks
                 SET status = 'cancelled', status_reason = '团队已结束', updated_at = ?1
                 WHERE team_id = ?2 AND status NOT IN ('completed', 'failed', 'cancelled')",
                params![now, team_id],
            )
            .map_err(|e| e.to_string())?;
        } else if status == TeamStatus::Paused {
            pause_members_tx(&tx, team_id, now)?;
        } else if status == TeamStatus::Active {
            // Reset the per-cycle auto-wake circuit-breaker baseline without
            // mutating the cumulative `auto_wake_count` observability metric.
            let (auto_wake_count, config_raw): (i64, String) = tx
                .query_row(
                    "SELECT auto_wake_count, config_json FROM agent_teams WHERE id = ?1",
                    [team_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .map_err(|e| e.to_string())?;
            let mut config_val =
                serde_json::from_str::<serde_json::Value>(&config_raw).unwrap_or_else(|_| serde_json::json!({}));
            if !config_val.is_object() {
                config_val = serde_json::json!({});
            }
            if let Some(obj) = config_val.as_object_mut() {
                obj.insert(
                    CONFIG_WAKE_CYCLE_BASE.to_owned(),
                    serde_json::json!(auto_wake_count.max(0) as u64),
                );
            }
            let updated_config =
                serde_json::to_string(&config_val).map_err(|e| format!("无法序列化团队配置：{e}"))?;
            tx.execute(
                "UPDATE agent_teams SET config_json = ?1, updated_at = ?2 WHERE id = ?3",
                params![updated_config, now, team_id],
            )
            .map_err(|e| e.to_string())?;

            // Restore online paused members holding active tasks back to `busy`,
            // and online paused members without active tasks back to `idle`.
            // Offline members (`session_id IS NULL`, e.g. after app restart) stay `paused`
            // until their session is relaunched and bound.
            tx.execute(
                "UPDATE agent_team_members
                 SET status = 'busy', updated_at = ?1
                 WHERE team_id = ?2
                   AND status = 'paused'
                   AND session_id IS NOT NULL
                   AND EXISTS (
                     SELECT 1 FROM agent_team_tasks t
                     WHERE t.team_id = agent_team_members.team_id
                       AND t.claimed_by_member_id = agent_team_members.id
                       AND t.status IN ('in_progress', 'verifying')
                   )",
                params![now, team_id],
            )
            .map_err(|e| e.to_string())?;
            tx.execute(
                "UPDATE agent_team_members
                 SET status = 'idle', updated_at = ?1
                 WHERE team_id = ?2
                   AND status = 'paused'
                   AND session_id IS NOT NULL
                   AND NOT EXISTS (
                     SELECT 1 FROM agent_team_tasks t
                     WHERE t.team_id = agent_team_members.team_id
                       AND t.claimed_by_member_id = agent_team_members.id
                       AND t.status IN ('in_progress', 'verifying')
                   )",
                params![now, team_id],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    })?;
    get_team(db, team_id)
}

fn pause_members_tx(tx: &Connection, team_id: &str, now: i64) -> Result<(), String> {
    tx.execute(
        "UPDATE agent_team_members SET status = 'paused', updated_at = ?1 WHERE team_id = ?2 AND status IN ('idle', 'busy')",
        params![now, team_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Pause every running team in the transaction that also saves the feature switch.
pub(super) fn pause_active_teams_tx(tx: &Connection, reason: &str) -> Result<Vec<String>, String> {
    let now = now_ms();
    let teams = tx
        .prepare("SELECT id FROM agent_teams WHERE status = 'active' ORDER BY id")
        .and_then(|mut stmt| stmt.query_map([], |row| row.get(0))?.collect::<Result<Vec<String>, _>>())
        .map_err(|e| e.to_string())?;
    for team_id in &teams {
        tx.execute(
            "UPDATE agent_teams SET status = 'paused', pause_reason = ?1, updated_at = ?2 WHERE id = ?3",
            params![reason, now, team_id],
        )
        .map_err(|e| format!("无法暂停团队：{e}"))?;
        pause_members_tx(tx, team_id, now)?;
    }
    Ok(teams)
}

fn paths_differ(a: &str, b: &str) -> bool {
    let pa = std::path::Path::new(a);
    let pb = std::path::Path::new(b);
    if pa == pb {
        return false;
    }
    match (std::fs::canonicalize(pa), std::fs::canonicalize(pb)) {
        (Ok(ca), Ok(cb)) => ca != cb,
        _ => true,
    }
}

pub fn bind_member_session(
    db: &Database,
    team_id: &str,
    member_id: &str,
    session_id: Option<&str>,
    transport_mode: Option<TransportMode>,
    status: Option<MemberStatus>,
    worktree_path: Option<&str>,
) -> Result<TeamMemberRecord, String> {
    let now = now_ms();
    db.with_connection(|conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let team = load_live_team_conn(&tx, team_id)?;
        let member = load_member_conn(&tx, member_id)?;
        if member.team_id != team_id {
            return Err("成员不属于指定团队".into());
        }
        if let Some(id) = session_id {
            crate::team::feature::require_conn(&tx)?;
            let occupied: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM agent_team_members WHERE session_id = ?1 AND id != ?2)",
                params![id, member_id], |row| row.get(0),
            ).map_err(|e| e.to_string())?;
            if id.trim().is_empty() || occupied || member.session_id.as_deref().is_some_and(|s| s != id) {
                return Err("会话或成员已经绑定，请先停止原会话".into());
            }
        }
        let next_transport = transport_mode.unwrap_or(member.transport_mode);
        let next_status = status.unwrap_or(member.status);
        let next_worktree = match worktree_path.map(str::trim).filter(|s| !s.is_empty()) {
            Some(dir) => {
                let workspace = team.workspace_dir.trim();
                let differs_from_workspace = !workspace.is_empty() && paths_differ(dir, workspace);
                if !member.shared_directory || differs_from_workspace {
                    Some(dir.to_owned())
                } else {
                    member.worktree_path.clone()
                }
            }
            None => member.worktree_path.clone(),
        };
        tx.execute(
            "UPDATE agent_team_members
             SET session_id = ?1,
                 last_session_id = COALESCE(?1, last_session_id),
                 transport_mode = ?2,
                 status = ?3,
                 worktree_path = ?4,
                 last_active_at = ?5,
                 updated_at = ?5
             WHERE id = ?6 AND team_id = ?7",
            params![
                session_id,
                next_transport.as_str(),
                next_status.as_str(),
                next_worktree.as_deref(),
                now,
                member_id,
                team_id
            ],
        )
        .map_err(|e| e.to_string())?;
        let member = load_member_conn(&tx, member_id)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(member)
    })
}

pub fn set_member_status(
    db: &Database,
    team_id: &str,
    member_id: &str,
    status: MemberStatus,
) -> Result<TeamMemberRecord, String> {
    let now = now_ms();
    db.with_connection(|conn| {
        let changed = conn
            .execute(
                "UPDATE agent_team_members SET status = ?1, last_active_at = ?2, updated_at = ?2 WHERE id = ?3 AND team_id = ?4",
                params![status.as_str(), now, member_id, team_id],
            )
            .map_err(|e| e.to_string())?;
        if changed == 0 {
            return Err("团队成员不存在".into());
        }
        Ok(())
    })?;
    get_member(db, member_id)
}

pub fn mark_session_disconnected(db: &Database, session_id: &str) -> Result<Option<(String, String)>, String> {
    let now = now_ms();
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let found: Option<(String, String, bool)> = tx
            .query_row(
                "SELECT team_id, id, is_lead FROM agent_team_members WHERE session_id = ?1",
                [session_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get::<_, i64>(2)? != 0)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let Some((team_id, member_id, is_lead)) = found else {
            return Ok(None);
        };
        tx.execute(
            "UPDATE agent_team_members
             SET status = 'stopped',
                 last_session_id = COALESCE(session_id, last_session_id),
                 session_id = NULL,
                 updated_at = ?1
             WHERE id = ?2",
            params![now, member_id],
        )
        .map_err(|e| e.to_string())?;
        interrupt::release_interrupted_tasks(&tx, &team_id, &member_id, now, true)?;
        if is_lead {
            tx.execute(
                "UPDATE agent_teams
                 SET config_json = json_remove(config_json, '$.leadKickoffSent'), updated_at = ?1
                 WHERE id = ?2
                   AND json_extract(config_json, '$.leadKickoffSent') IS NOT NULL
                   AND NOT EXISTS (SELECT 1 FROM agent_team_tasks WHERE team_id = ?2)",
                params![now, team_id],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(Some((team_id, member_id)))
    })
}

/// Persist durable session recovery anchors for a member currently bound to `session_id`.
/// Non-None fields overwrite existing anchors; `cost_watermark_usd` is updated monotonically.
pub fn update_member_recovery_anchor_by_session(
    db: &Database,
    session_id: &str,
    native_session_id: Option<&str>,
    account_id: Option<&str>,
    context_id: Option<&str>,
    protocol: Option<&str>,
    cost_watermark_usd: Option<f64>,
) -> Result<bool, String> {
    let now = now_ms();
    let watermark = cost_watermark_usd.filter(|v| v.is_finite() && *v >= 0.0);
    db.with_connection(|conn| {
        let changed = conn
            .execute(
                "UPDATE agent_team_members
                 SET last_session_id = COALESCE(session_id, last_session_id),
                     native_session_id = COALESCE(?2, native_session_id),
                     resume_account_id = COALESCE(?3, resume_account_id),
                     resume_context_id = COALESCE(?4, resume_context_id),
                     resume_protocol = COALESCE(?5, resume_protocol),
                     cost_watermark_usd = CASE
                         WHEN ?6 IS NULL THEN cost_watermark_usd
                         ELSE MAX(cost_watermark_usd, ?6)
                     END,
                     updated_at = ?7
                 WHERE session_id = ?1",
                params![
                    session_id,
                    native_session_id.map(str::trim).filter(|s| !s.is_empty()),
                    account_id.map(str::trim).filter(|s| !s.is_empty()),
                    context_id.map(str::trim).filter(|s| !s.is_empty()),
                    protocol.map(str::trim).filter(|s| !s.is_empty()),
                    watermark,
                    now,
                ],
            )
            .map_err(|e| e.to_string())?;
        Ok(changed > 0)
    })
}

/// Explicitly record or replace a member's recovery anchors after launch or recovery.
#[allow(clippy::too_many_arguments)]
pub fn set_member_recovery_anchor(
    db: &Database,
    team_id: &str,
    member_id: &str,
    last_session_id: Option<&str>,
    native_session_id: Option<&str>,
    account_id: Option<&str>,
    context_id: Option<&str>,
    protocol: Option<&str>,
    reset_cost_watermark: bool,
) -> Result<(), String> {
    let now = now_ms();
    db.with_connection(|conn| {
        conn.execute(
            "UPDATE agent_team_members
             SET last_session_id = COALESCE(?1, last_session_id),
                 native_session_id = CASE WHEN ?2 IS NOT NULL THEN ?2 ELSE native_session_id END,
                 resume_account_id = COALESCE(?3, resume_account_id),
                 resume_context_id = COALESCE(?4, resume_context_id),
                 resume_protocol = COALESCE(?5, resume_protocol),
                 cost_watermark_usd = CASE WHEN ?6 THEN 0.0 ELSE cost_watermark_usd END,
                 updated_at = ?7
             WHERE id = ?8 AND team_id = ?9",
            params![
                last_session_id.map(str::trim).filter(|s| !s.is_empty()),
                native_session_id.map(str::trim).filter(|s| !s.is_empty()),
                account_id.map(str::trim).filter(|s| !s.is_empty()),
                context_id.map(str::trim).filter(|s| !s.is_empty()),
                protocol.map(str::trim).filter(|s| !s.is_empty()),
                reset_cost_watermark,
                now,
                member_id,
                team_id,
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    })
}

/// List all live bound members (`session_id IS NOT NULL`) so exit checkpoint can flush
/// their latest native session IDs and cost watermarks before shutdown.
pub fn list_live_bound_members(db: &Database) -> Result<Vec<TeamMemberRecord>, String> {
    db.with_read_connection(|conn| {
        let mut stmt = conn
            .prepare(&format!("{SELECT_MEMBER} WHERE session_id IS NOT NULL"))
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], map_member_row)
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| e.to_string())??);
        }
        Ok(out)
    })
}

/// List live paused/waiting teams flagged by `recover_on_startup` as active before restart.
pub fn list_pre_restart_active_team_ids(db: &Database) -> Result<Vec<String>, String> {
    db.with_read_connection(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT id FROM agent_teams
                 WHERE status IN ('paused', 'waiting_human')
                   AND json_extract(config_json, '$.preRestartActive') = 1
                 ORDER BY updated_at DESC, created_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    })
}

/// Finalize team recovery after one or more interrupted members have been rebound:
/// clears `preRestartActive`, restores restart-paused tasks back into executable flow
/// (preferring their original worker unless that worker is the task's reviewer), and
/// transitions the team back to `active`.
pub fn finalize_team_recovery(
    db: &Database,
    team_id: &str,
    recovered_member_ids: &[String],
) -> Result<Vec<String>, String> {
    let now = now_ms();
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        crate::team::feature::require_conn(&tx)?;
        let team = load_live_team_conn(&tx, team_id)?;
        struct PausedTaskRow {
            id: String,
            assigned: Option<String>,
            claimed: Option<String>,
            reviewer: Option<String>,
        }
        let paused_task_ids: Vec<PausedTaskRow> = {
            let mut stmt = tx
                .prepare(
                    "SELECT id, assigned_member_id, claimed_by_member_id,
                            json_extract(verification_gate_json, '$.reviewerMemberId')
                     FROM agent_team_tasks
                     WHERE team_id = ?1 AND status = 'paused'
                       AND (status_reason LIKE '%应用重启%'
                            OR claimed_by_member_id IN (SELECT value FROM json_each(?2)))",
                )
                .map_err(|e| e.to_string())?;
            let ids_json = serde_json::to_string(recovered_member_ids).map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![team_id, ids_json], |r| {
                    Ok(PausedTaskRow {
                        id: r.get(0)?,
                        assigned: r.get(1)?,
                        claimed: r.get(2)?,
                        reviewer: r.get(3)?,
                    })
                })
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
        };
        let mut resumed_tasks = Vec::new();
        for PausedTaskRow { id: task_id, assigned, claimed, reviewer } in paused_task_ids {
            let (resolved, upstream_summary) = resolve_task_readiness_conn(&tx, &task_id)?;
            let preferred_assignee = assigned.or_else(|| {
                claimed.filter(|id| reviewer.as_deref() != Some(id.as_str()))
            });
            tx.execute(
                "UPDATE agent_team_tasks
                 SET status = ?1,
                     assigned_member_id = ?2,
                     claimed_by_member_id = NULL,
                     upstream_summary = ?3,
                     status_reason = NULL,
                     updated_at = MAX(updated_at + 1, ?4)
                 WHERE id = ?5 AND team_id = ?6",
                params![
                    resolved.as_str(),
                    preferred_assignee,
                    upstream_summary,
                    now,
                    task_id,
                    team_id,
                ],
            )
            .map_err(|e| e.to_string())?;
            resumed_tasks.push(task_id);
        }

        let mut config_val = team.config.clone();
        if !config_val.is_object() {
            config_val = serde_json::json!({});
        }
        if let Some(obj) = config_val.as_object_mut() {
            obj.remove(limits::CONFIG_PRE_RESTART_ACTIVE);
            obj.insert(
                CONFIG_WAKE_CYCLE_BASE.to_owned(),
                serde_json::json!(team.auto_wake_count),
            );
        }
        let config_json = serde_json::to_string(&config_val).map_err(|e| e.to_string())?;
        let next_status = if team.exhausted_budget().is_some() {
            team.status
        } else {
            TeamStatus::Active
        };
        let next_reason = if next_status == TeamStatus::Active {
            None
        } else {
            team.pause_reason.as_deref()
        };
        tx.execute(
            "UPDATE agent_teams
             SET status = ?1, pause_reason = ?2, config_json = ?3, updated_at = ?4
             WHERE id = ?5",
            params![next_status.as_str(), next_reason, config_json, now, team_id],
        )
        .map_err(|e| e.to_string())?;

        // Ensure online paused members become idle/busy appropriately.
        tx.execute(
            "UPDATE agent_team_members
             SET status = 'idle', updated_at = ?1
             WHERE team_id = ?2 AND status = 'paused' AND session_id IS NOT NULL",
            params![now, team_id],
        )
        .map_err(|e| e.to_string())?;

        tx.commit().map_err(|e| e.to_string())?;
        Ok(resumed_tasks)
    })
}

/// Look up the `(team_id, member_id)` currently bound to a live session ID.
pub fn find_member_by_session(
    db: &Database,
    session_id: &str,
) -> Result<Option<(String, String)>, String> {
    db.with_connection(|conn| {
        conn.query_row(
            "SELECT team_id, id FROM agent_team_members WHERE session_id = ?1",
            [session_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())
    })
}

/// If a member was previously marked `waiting_approval` and its session is now
/// idle with no pending approval, refresh its status to `busy` (if it still
/// holds an active task) or `idle` (otherwise). Returns `true` if updated.
pub(super) fn refresh_member_idle_if_waiting_approval(
    db: &Database,
    team_id: &str,
    member_id: &str,
    session_id: &str,
) -> Result<bool, String> {
    db.with_connection(|conn| {
        let waiting = conn.prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM agent_team_members
             WHERE id = ?1 AND team_id = ?2 AND session_id = ?3 AND status = 'waiting_approval')",
        ).map_err(|e| e.to_string())?
            .query_row(params![member_id, team_id, session_id], |row| row.get::<_, bool>(0))
            .map_err(|e| e.to_string())?;
        if !waiting {
            return Ok(false);
        }
        conn.execute(
            "UPDATE agent_team_members SET status = CASE
                WHEN EXISTS(SELECT 1 FROM agent_teams WHERE id = ?2 AND status = 'paused') THEN 'paused'
                WHEN EXISTS(SELECT 1 FROM agent_team_tasks WHERE team_id = ?2 AND claimed_by_member_id = ?1
                     AND status IN ('in_progress', 'verifying')) THEN 'busy'
                ELSE 'idle' END, last_active_at = ?4, updated_at = ?4
             WHERE id = ?1 AND team_id = ?2 AND session_id = ?3 AND status = 'waiting_approval'",
            params![member_id, team_id, session_id, now_ms()],
        ).map(|changed| changed == 1).map_err(|e| e.to_string())
    })
}

/// Atomically claim the one-shot Lead kickoff flag when the team is active,
/// within budget, has zero tasks, and has not already kicked off the Lead.
/// Returns `true` only once so concurrent binds or idle notifications never double-fire.
pub(super) fn try_claim_lead_kickoff(db: &Database, lead: &TeamMemberRecord) -> Result<bool, String> {
    let team_id = &lead.team_id;
    let now = now_ms();
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let mut team = load_team_conn(&tx, team_id)?;
        if team.status != TeamStatus::Active || team.lead_kickoff_sent() {
            return Ok(false);
        }
        let member = load_member_conn(&tx, &lead.id)?;
        if !member.is_lead || member.team_id != team.id || member.status != MemberStatus::Idle
            || member.session_id != lead.session_id || team.exhausted_budget().is_some()
        {
            return Ok(false);
        }
        let occupied: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM agent_team_tasks WHERE team_id = ?1)",
            [team_id], |row| row.get(0),
        ).map_err(|e| e.to_string())?;
        if occupied || !limits::reserve_tx(&tx, &team, &lead.id, None)? {
            return Ok(false);
        }
        if !team.config.is_object() {
            team.config = serde_json::json!({});
        }
        if let Some(obj) = team.config.as_object_mut() {
            obj.insert(CONFIG_LEAD_KICKOFF_SENT.to_owned(), serde_json::Value::Bool(true));
        }
        let config_json = serde_json::to_string(&team.config).map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE agent_teams SET config_json = ?1, updated_at = ?2 WHERE id = ?3",
            params![config_json, now, team_id],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(true)
    })
}

pub fn create_tasks_batch(
    db: &Database,
    team_id: &str,
    inputs: &[CreateTeamTaskInput],
) -> Result<Vec<TeamTaskRecord>, String> {
    create_tasks_once(db, team_id, inputs, None, None).map(|(tasks, _)| tasks)
}

pub(super) fn create_tasks_once(
    db: &Database,
    team_id: &str,
    inputs: &[CreateTeamTaskInput],
    actor: Option<&str>,
    request: Option<&Request<'_>>,
) -> Result<(Vec<TeamTaskRecord>, bool), String> {
    if inputs.is_empty() {
        return Err("请提供要创建的任务".into());
    }
    let now = now_ms();
    let (created_ids, replayed) = db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        crate::team::feature::require_conn(&tx)?;
        let team = load_live_team_conn(&tx, team_id)?;
        // Agent writes, including unnamed CLI requests, must pass the same
        // check before replay or insertion. Desktop writes have no actor.
        if let Some(member_id) = actor {
            let is_lead = member_is_lead(&tx, team_id, member_id)?;
            if team.lead_only_planning() && !is_lead {
                return Err("仅 Lead 可新建任务，请将建议发给 Lead".into());
            }
        }
        if let Some(request) = request {
            if let Some(ids) = request.existing(&tx, team_id, actor)? {
                return Ok((ids, true));
            }
        }
        if actor.is_some() && inputs.iter().any(|item| item.max_retries.is_some_and(|n| n > team.max_gate_retries)) {
            return Err(format!("成员新建任务的门禁重试次数不能超过团队上限 {} 次", team.max_gate_retries));
        }
        let ids = insert_tasks_batch_tx(&tx, team_id, team.max_gate_retries, inputs, now)?;
        if let Some(request) = request {
            request.record(&tx, &ids)?;
        }
        tx.execute("UPDATE agent_teams SET updated_at = ?1 WHERE id = ?2", params![now, team_id])
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok((ids, false))
    })?;

    db.with_read_connection(|conn| {
        let mut out = Vec::with_capacity(created_ids.len());
        for id in created_ids {
            out.push(load_task_conn(conn, &id)?);
        }
        Ok((out, replayed))
    })
}

const INSERT_DEPENDENCY: &str =
    "INSERT INTO agent_team_task_deps(team_id, task_id, depends_on_task_id) VALUES (?1, ?2, ?3)";

fn insert_tasks_batch_tx(
    tx: &Connection,
    team_id: &str,
    default_max_retries: u32,
    inputs: &[CreateTeamTaskInput],
    now: i64,
) -> Result<Vec<String>, String> {
    // Existing nodes cannot point to the fresh IDs in this batch. Check
    // the new subgraph and only load the older nodes it directly references.
    let mut existing_statuses: HashMap<String, (TaskStatus, bool)> = HashMap::new();
    let mut dependency = tx.prepare_cached(
        "SELECT status, skip_unblocks_downstream FROM agent_team_tasks WHERE team_id = ?1 AND id = ?2",
    ).map_err(|e| e.to_string())?;

    // Load valid member IDs for assignment validation.
    let mut valid_members: HashSet<String> = HashSet::new();
    {
        let mut stmt = tx
            .prepare("SELECT id FROM agent_team_members WHERE team_id = ?1")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([team_id], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        for row in rows {
            valid_members.insert(row.map_err(|e| e.to_string())?);
        }
    }

    // Pre-allocate IDs and map symbolic client_keys.
    let mut key_to_id: HashMap<String, String> = HashMap::new();
    let mut allocated: Vec<String> = Vec::with_capacity(inputs.len());
    let mut valid_task_ids = HashSet::new();
    for item in inputs {
        let id = Uuid::new_v4().to_string();
        if let Some(key) = item.client_key.as_deref().map(str::trim).filter(|k| !k.is_empty()) {
            if key_to_id.insert(key.to_owned(), id.clone()).is_some() {
                return Err(format!("任务批次内存在重复的任务标识：{key}"));
            }
        }
        valid_task_ids.insert(id.clone());
        allocated.push(id);
    }

    let (workspace_dir, allowed_roots) = team_allowed_roots_conn(tx, team_id)?;

    let mut proposed_edges: Vec<(String, String)> = Vec::new();
    let mut prepared = Vec::with_capacity(inputs.len());
    for (idx, item) in inputs.iter().enumerate() {
        let title = contracts::text(&item.title, "任务标题", 240)?;
        if title.is_empty() {
            return Err("任务标题不能为空".into());
        }
        let goal = contracts::text(&item.goal, "任务目标", 4096)?;
        let owned_paths = dag::sanitize_owned_paths(&item.owned_paths)?;
        let verification_gate = item.verification_gate.clone().map(contracts::gate).transpose()?;
        if let Some(gate) = &verification_gate {
            match gate {
                VerificationGate::Reviewer { reviewer_member_id, .. } => {
                    if !valid_members.contains(reviewer_member_id) {
                        return Err(format!("复核成员不存在于当前团队：{reviewer_member_id}"));
                    }
                }
                VerificationGate::Command { cwd: Some(raw_cwd), .. } => {
                    validate_command_gate_cwd(raw_cwd, &workspace_dir, &allowed_roots)?;
                }
                VerificationGate::Command { cwd: None, .. } => {}
            }
        }
        let assigned = item
            .assigned_member_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        if let Some(member_id) = &assigned {
            if !valid_members.contains(member_id) {
                return Err(format!("指派的成员不存在于当前团队：{member_id}"));
            }
        }
        validate_assignee(item.verification_gate.as_ref(), assigned.as_deref())?;

        let task_id = &allocated[idx];
        let mut resolved_deps = Vec::new();
        let mut seen = HashSet::new();
        for raw_dep in &item.depends_on {
            let trimmed = raw_dep.trim();
            let dep_id = key_to_id.get(trimmed).map(String::as_str).unwrap_or(trimmed);
            if dep_id.is_empty() || !seen.insert(dep_id) {
                continue;
            }
            if !valid_task_ids.contains(dep_id) {
                let (status, skip_unblocks): (String, i64) = dependency
                    .query_row(params![team_id, dep_id], |row| Ok((row.get(0)?, row.get(1)?)))
                    .optional().map_err(|e| e.to_string())?
                    .ok_or_else(|| format!("前置依赖任务不存在或不属于当前团队：{dep_id}"))?;
                existing_statuses.insert(dep_id.to_owned(), (TaskStatus::parse(&status)?, skip_unblocks != 0));
                valid_task_ids.insert(dep_id.to_owned());
            }
            proposed_edges.push((task_id.clone(), dep_id.to_owned()));
            resolved_deps.push(dep_id.to_owned());
        }

        let criteria = contracts::criteria(&item.acceptance_criteria)?;

        prepared.push((
            task_id.clone(),
            title,
            goal,
            item.priority,
            assigned,
            owned_paths,
            criteria,
            verification_gate,
            item.max_retries.unwrap_or(default_max_retries).min(20),
            resolved_deps,
        ));
    }

    dag::validate_dag_edges(&[], &proposed_edges, &valid_task_ids)?;

    // Insert tasks with initial readiness computed from dependency statuses.
    let mut insert_task = tx.prepare_cached(
        "INSERT INTO agent_team_tasks(
            id, team_id, title, goal, status, priority, assigned_member_id,
            owned_paths_json, acceptance_criteria_json, verification_gate_json,
            upstream_summary, max_retries, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13)",
    ).map_err(|e| e.to_string())?;
    for (task_id, title, goal, priority, assigned, owned_paths, criteria, gate, max_retries, deps) in
        &prepared
    {
        let dep_statuses: Vec<(TaskStatus, bool)> = deps
            .iter()
            .map(|dep_id| existing_statuses.get(dep_id).copied().unwrap_or((TaskStatus::Pending, false)))
            .collect();
        let initial_status = dag::resolve_task_readiness_with_skips(TaskStatus::Pending, &dep_statuses);
        let upstream_summary = if initial_status == TaskStatus::Ready && !deps.is_empty() {
            compile_upstream_summary_conn(tx, deps)?
        } else {
            String::new()
        };

        let owned_json = serde_json::to_string(owned_paths).map_err(|e| e.to_string())?;
        let criteria_json = serde_json::to_string(criteria).map_err(|e| e.to_string())?;
        let gate_json = gate
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|e| e.to_string())?;

        insert_task.execute(
            params![
                task_id,
                team_id,
                title,
                goal,
                initial_status.as_str(),
                priority,
                assigned,
                owned_json,
                criteria_json,
                gate_json,
                upstream_summary,
                *max_retries as i64,
                now,
            ],
        )
        .map_err(|e| format!("写入任务「{title}」失败：{e}"))?;
    }

    if !proposed_edges.is_empty() {
        let mut insert = tx.prepare_cached(INSERT_DEPENDENCY).map_err(|e| e.to_string())?;
        for (task_id, dep_id) in &proposed_edges {
            insert.execute(params![team_id, task_id, dep_id])
                .map_err(|e| format!("写入任务关系失败：{e}"))?;
        }
    }

    // A delayed kickoff is irrelevant once the board has real tasks.
    tx.execute(
        "UPDATE agent_team_mailbox_receipts SET state = 'superseded'
         WHERE read_at IS NULL AND message_id IN (
           SELECT id FROM agent_team_mailbox WHERE team_id = ?1
             AND kind = 'handoff' AND task_id IS NULL AND from_member_id IS NULL
         )",
        [team_id],
    ).map_err(|e| e.to_string())?;
    Ok(allocated)
}

// Seed all proposed parents at once. UNION visits a shared ancestor once
// even when dozens of branches join again at the edited task.
// Unary + leaves the TEXT team check in place, but excludes its low
// selectivity index. Seek by the global task ID on each recursive step.
pub(super) const DEPENDENCY_CYCLE: &str =
    "WITH RECURSIVE ancestors(id) AS (
        SELECT value FROM json_each(?1)
        UNION
        SELECT d.depends_on_task_id FROM agent_team_task_deps d
        JOIN ancestors a ON d.task_id = a.id WHERE +d.team_id = ?2
     )
     SELECT EXISTS(SELECT 1 FROM ancestors WHERE id = ?3)";

pub fn update_task(
    db: &Database,
    team_id: &str,
    task_id: &str,
    patch: UpdateTeamTaskInput,
) -> Result<TeamTaskRecord, String> {
    update_task_inner(db, team_id, task_id, patch, None)
}

pub(super) fn update_task_as_lead(
    db: &Database,
    team_id: &str,
    member_id: &str,
    patch: LeadTaskPatch,
) -> Result<TeamTaskRecord, String> {
    if patch.title.is_none() && patch.goal.is_none() && patch.priority.is_none()
        && patch.assigned_member_id.is_none() && patch.depends_on.is_none()
        && patch.owned_paths.is_none() && patch.acceptance_criteria.is_none()
    {
        return Err("请提供要修改的任务字段".into());
    }
    update_task_inner(db, team_id, &patch.task_id, UpdateTeamTaskInput {
        expected_updated_at: Some(patch.expected_updated_at),
        title: patch.title,
        goal: patch.goal,
        priority: patch.priority,
        assigned_member_id: patch.assigned_member_id.map(Some),
        depends_on: patch.depends_on,
        owned_paths: patch.owned_paths,
        acceptance_criteria: patch.acceptance_criteria,
        ..Default::default()
    }, Some(member_id))
}

fn update_task_inner(
    db: &Database,
    team_id: &str,
    task_id: &str,
    patch: UpdateTeamTaskInput,
    lead_id: Option<&str>,
) -> Result<TeamTaskRecord, String> {
    let now = now_ms();
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        if let Some(id) = lead_id {
            if !member_is_lead(&tx, team_id, id)? {
                return Err("只有当前团队的 Lead 可以修改任务".into());
            }
        }
        let existing = load_task_conn(&tx, task_id)?;
        if existing.team_id != team_id {
            return Err("任务不属于指定团队".into());
        }
        load_live_team_conn(&tx, team_id)?;
        if lead_id.is_some() && matches!(existing.verification_gate, Some(VerificationGate::Command { .. })) {
            return Err("带命令门禁的任务只能在桌面上修改".into());
        }
        if !matches!(existing.status, TaskStatus::Pending | TaskStatus::Blocked | TaskStatus::Ready) {
            return Err("只能编辑尚未开始的任务，请刷新任务列表".into());
        }
        if patch.expected_updated_at.is_some_and(|version| version != existing.updated_at) {
            return Err("任务已被修改，请重新打开再编辑".into());
        }
        let now = now.max(existing.updated_at.saturating_add(1));
        let next_title = patch
            .title
            .as_deref()
            .map(|t| contracts::text(t, "任务标题", 240))
            .transpose()?
            .unwrap_or_else(|| existing.title.clone());
        if next_title.is_empty() {
            return Err("任务标题不能为空".into());
        }
        let next_goal = patch
            .goal
            .as_deref()
            .map(|g| contracts::text(g, "任务目标", 4096))
            .transpose()?
            .unwrap_or_else(|| existing.goal.clone());
        let next_priority = patch.priority.unwrap_or(existing.priority);
        let next_assigned = match patch.assigned_member_id {
            Some(opt) => opt.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()),
            None => existing.assigned_member_id.clone(),
        };
        if let Some(member_id) = &next_assigned {
            let member_ok: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM agent_team_members WHERE id = ?1 AND team_id = ?2)",
                    params![member_id, team_id],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            if !member_ok {
                return Err(format!("指派成员不存在于当前团队：{member_id}"));
            }
        }
        let next_owned = match patch.owned_paths {
            Some(paths) => dag::sanitize_owned_paths(&paths)?,
            None => existing.owned_paths.clone(),
        };
        let next_criteria = match patch.acceptance_criteria {
            Some(list) => contracts::criteria(&list)?,
            None => existing.acceptance_criteria.clone(),
        };
        let next_gate = match patch.verification_gate {
            Some(gate) => {
                let gate = gate.map(contracts::gate).transpose()?;
                if let Some(g) = &gate {
                    match g {
                        VerificationGate::Reviewer { reviewer_member_id, .. } => {
                            let reviewer_ok: bool = tx
                                .query_row(
                                    "SELECT EXISTS(SELECT 1 FROM agent_team_members WHERE id = ?1 AND team_id = ?2)",
                                    params![reviewer_member_id, team_id],
                                    |r| r.get(0),
                                )
                                .map_err(|e| e.to_string())?;
                            if !reviewer_ok {
                                return Err(format!(
                                    "复核成员不存在于当前团队：{reviewer_member_id}"
                                ));
                            }
                        }
                        VerificationGate::Command { cwd: Some(raw_cwd), .. } => {
                            let (workspace_dir, allowed_roots) =
                                team_allowed_roots_conn(&tx, team_id)?;
                            validate_command_gate_cwd(raw_cwd, &workspace_dir, &allowed_roots)?;
                        }
                        VerificationGate::Command { cwd: None, .. } => {}
                    }
                }
                gate
            }
            None => existing.verification_gate.clone(),
        };
        validate_assignee(next_gate.as_ref(), next_assigned.as_deref())?;
        let next_max_retries = patch.max_retries.unwrap_or(existing.max_retries).min(20);

        let mut next_status = existing.status;
        let mut next_upstream = existing.upstream_summary.clone();

        if let Some(new_deps) = patch.depends_on {
            let mut check_dep = tx.prepare_cached(
                "SELECT status, skip_unblocks_downstream FROM agent_team_tasks WHERE team_id = ?1 AND id = ?2",
            ).map_err(|e| e.to_string())?;
            let mut seen = HashSet::new();
            let mut clean_deps = Vec::new();
            let mut dep_statuses = Vec::new();
            for id in new_deps.iter().map(|dep| dep.trim()) {
                if id.is_empty() || !seen.insert(id) {
                    continue;
                }
                let (status, skip_unblocks): (String, i64) = check_dep
                    .query_row(params![team_id, id], |row| Ok((row.get(0)?, row.get(1)?)))
                    .optional().map_err(|e| e.to_string())?
                    .ok_or_else(|| format!("前置依赖任务不存在或不属于当前团队：{id}"))?;
                dep_statuses.push((TaskStatus::parse(&status)?, skip_unblocks != 0));
                clean_deps.push(id.to_owned());
            }
            if !clean_deps.is_empty() {
                let parents = serde_json::to_string(&clean_deps).map_err(|e| e.to_string())?;
                let cycle: bool = tx.prepare_cached(DEPENDENCY_CYCLE).map_err(|e| e.to_string())?
                    .query_row(params![parents, team_id, task_id], |row| row.get(0))
                    .map_err(|e| e.to_string())?;
                if cycle {
                    return Err(format!("检测到循环依赖，无法更新任务 {task_id} 的前置依赖"));
                }
            }

            tx.execute(
                "DELETE FROM agent_team_task_deps WHERE team_id = ?1 AND task_id = ?2",
                params![team_id, task_id],
            )
            .map_err(|e| e.to_string())?;
            if !clean_deps.is_empty() {
                let mut insert = tx.prepare_cached(INSERT_DEPENDENCY).map_err(|e| e.to_string())?;
                for dep_id in &clean_deps {
                    insert.execute(params![team_id, task_id, dep_id]).map_err(|e| e.to_string())?;
                }
            }

            next_status = dag::resolve_task_readiness_with_skips(TaskStatus::Blocked, &dep_statuses);
            next_upstream = if next_status == TaskStatus::Ready {
                compile_upstream_summary_conn(&tx, &clean_deps)?
            } else {
                String::new()
            };
        }

        let owned_json = serde_json::to_string(&next_owned).map_err(|e| e.to_string())?;
        let criteria_json = serde_json::to_string(&next_criteria).map_err(|e| e.to_string())?;
        let gate_json = next_gate
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|e| e.to_string())?;

        tx.execute(
            "UPDATE agent_team_tasks
             SET title = ?1, goal = ?2, status = ?3, priority = ?4, assigned_member_id = ?5,
                 owned_paths_json = ?6, acceptance_criteria_json = ?7, verification_gate_json = ?8,
                 upstream_summary = ?9, max_retries = ?10, updated_at = ?11, status_reason = NULL
             WHERE id = ?12 AND team_id = ?13",
            params![
                next_title,
                next_goal,
                next_status.as_str(),
                next_priority,
                next_assigned,
                owned_json,
                criteria_json,
                gate_json,
                next_upstream,
                next_max_retries as i64,
                now,
                task_id,
                team_id,
            ],
        )
        .map_err(|e| e.to_string())?;
        let updated = load_task_conn(&tx, task_id)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(updated)
    })
}

fn compile_upstream_summary_conn(conn: &Connection, dep_ids: &[String]) -> Result<String, String> {
    if dep_ids.is_empty() {
        return Ok(String::new());
    }
    // Readiness has already been resolved. Fetch only the reports that
    // will fit, in dependency order. Full IDs stay on the task contract.
    let visible = &dep_ids[..dep_ids.len().min(dag::MAX_UPSTREAM_ITEMS)];
    let mut stmt = conn.prepare_cached(
        "SELECT t.id, t.title, t.status, t.result_summary, t.execution_root, t.status_reason
         FROM json_each(?1) d JOIN agent_team_tasks t ON t.id = d.value
         WHERE t.status = 'completed'
            OR (t.status = 'cancelled' AND t.skip_unblocks_downstream = 1)
         ORDER BY d.key",
    ).map_err(|e| e.to_string())?;
    let ids = serde_json::to_string(visible).map_err(|e| e.to_string())?;
    let rows = stmt.query_map([ids], |row| {
        let title: String = row.get(1)?;
        let status: String = row.get(2)?;
        let result_summary: String = row.get(3)?;
        let root: Option<String> = row.get(4)?;
        let status_reason: Option<String> = row.get(5)?;
        let label = match root {
            Some(path) => format!("{title} @ {path}"),
            None => title,
        };
        let summary = if status == "cancelled" {
            match status_reason.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(reason) => format!("上游任务已跳过（放行下游）：{reason}"),
                None => "上游任务已跳过（放行下游）".to_owned(),
            }
        } else {
            result_summary
        };
        Ok((row.get::<_, String>(0)?, label, summary))
    }).map_err(|e| e.to_string())?;
    let items = rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
    let refs: Vec<_> = items.iter()
        .map(|(id, title, summary)| (id.as_str(), title.as_str(), summary.as_str()))
        .collect();
    Ok(dag::build_upstream_summary(&refs, dep_ids.len()))
}

mod dispatch;
pub(super) use dispatch::{dispatch_candidates, dispatch_snapshot, DispatchSnapshot, DISPATCH_PAGE_SIZE};
#[cfg(test)]
pub(super) use dispatch::{DISPATCH_PEERS, DISPATCH_SELECT};

pub fn list_ready_tasks(db: &Database, team_id: &str) -> Result<Vec<TeamTaskRecord>, String> {
    db.with_read_connection(|conn| {
        let mut stmt = conn.prepare(
            "SELECT id FROM agent_team_tasks
             WHERE team_id = ?1 AND status = 'ready' AND claimed_by_member_id IS NULL
             ORDER BY priority DESC, created_at, id",
        ).map_err(|e| e.to_string())?;
        let ids = stmt.query_map([team_id], |row| row.get::<_, String>(0)).map_err(|e| e.to_string())?;
        ids.map(|id| load_task_conn(conn, &id.map_err(|e| e.to_string())?)).collect()
    })
}

pub fn get_task(db: &Database, task_id: &str) -> Result<TeamTaskRecord, String> {
    db.with_read_connection(|conn| load_task_conn(conn, task_id))
}

pub(super) fn effective_member_worktree(team: &TeamRecord, member: &TeamMemberRecord) -> String {
    member
        .worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| team.workspace_dir.trim())
        .to_owned()
}

pub fn check_lease_conflicts(
    db: &Database,
    team_id: &str,
    member_id: &str,
    task_id: &str,
) -> Result<Vec<LeaseConflict>, String> {
    db.with_read_connection(|conn| {
        let team = load_team_conn(conn, team_id)?;
        let member = load_member_conn(conn, member_id)?;
        let task = load_task_conn(conn, task_id)?;
        if member.team_id != team_id || task.team_id != team_id {
            return Err("任务或成员不属于当前团队".into());
        }
        let active_rows = list_active_leases_conn(conn, team_id)?;
        let active: Vec<ActiveLease> = active_rows
            .into_iter()
            .map(|l| ActiveLease {
                id: l.id,
                task_id: l.task_id,
                member_id: l.member_id,
                worktree_root: l.worktree_root,
                path_pattern: l.path_pattern,
                access_mode: l.access_mode,
            })
            .collect();
        let root = effective_member_worktree(&team, &member);
        Ok(dag::detect_lease_conflicts(
            &root,
            &task.owned_paths,
            LeaseAccessMode::Write,
            &active,
            Some(task_id),
        ))
    })
}

/// Atomically claim a `ready` task inside an IMMEDIATE SQLite transaction.
/// Enforces:
/// 1. Team must be `active` and within `cost_budget_usd`.
/// 2. Team `max_concurrency` limit.
/// 3. Same-directory `owned_paths` write-lease conflict detection.
/// 4. Conditional SQLite UPDATE (`status = 'ready' AND claimed_by_member_id IS NULL`) so
///    two idle members racing for the same task can never double-claim it.
pub fn claim_task_atomic(
    db: &Database,
    team_id: &str,
    task_id: &str,
    member_id: &str,
) -> Result<ClaimOutcome, String> {
    claim_task(db, team_id, task_id, member_id, None)
}

pub(super) fn claim_for_dispatch(
    db: &Database,
    task_id: &str,
    member: &TeamMemberRecord,
) -> Result<ClaimOutcome, String> {
    claim_task(db, &member.team_id, task_id, &member.id, Some(member))
}

fn claim_task(
    db: &Database, team_id: &str, task_id: &str, member_id: &str,
    dispatch: Option<&TeamMemberRecord>,
) -> Result<ClaimOutcome, String> {
    let now = now_ms();
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("无法开启原子认领事务：{e}"))?;
        crate::team::feature::require_conn(&tx)?;

        let team = load_team_conn(&tx, team_id)?;
        if team.status != TeamStatus::Active {
            return Ok(ClaimOutcome::TeamNotActive { status: team.status });
        }

        if let Some(reason) = team.exhausted_budget() {
            limits::pause_tx(&tx, team_id, &reason, now)?;
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(ClaimOutcome::CircuitBreaker { reason });
        }

        let member = load_member_conn(&tx, member_id)?;
        if member.team_id != team_id {
            return Err("成员不属于当前团队".into());
        }
        if member.status != MemberStatus::Idle || dispatch.is_some_and(|snapshot| snapshot.session_id != member.session_id) {
            return Ok(ClaimOutcome::AlreadyClaimed {
                reason: format!("成员当前状态（{}）不允许认领新任务", member.status.as_str()),
            });
        }

        let active_count: usize = tx
            .query_row(
                "SELECT COUNT(*) FROM agent_team_tasks WHERE team_id = ?1 AND status IN ('in_progress', 'verifying')",
                [team_id],
                |r| r.get::<_, i64>(0),
            )
            .map_err(|e| e.to_string())?
            .max(0) as usize;
        if active_count >= team.max_concurrency as usize {
            return Ok(ClaimOutcome::ConcurrencyLimit {
                active: active_count,
                limit: team.max_concurrency,
            });
        }

        let task = load_task_conn(&tx, task_id)?;
        if task.team_id != team_id {
            return Err("任务不属于当前团队".into());
        }
        if task.status != TaskStatus::Ready || task.claimed_by_member_id.is_some() {
            return Ok(ClaimOutcome::AlreadyClaimed {
                reason: format!("任务当前不可认领（状态：{}）", task.status.as_str()),
            });
        }
        if let Err(reason) = validate_assignee(task.verification_gate.as_ref(), Some(member_id)) {
            return Ok(ClaimOutcome::AlreadyClaimed { reason });
        }
        if let Some(assigned) = &task.assigned_member_id {
            if assigned != member_id {
                return Ok(ClaimOutcome::AlreadyClaimed {
                    reason: format!("任务已显式指派给成员 {assigned}"),
                });
            }
        }

        // Check path-scope write lease conflicts in the same worktree/workspace directory.
        let worktree_root = effective_member_worktree(&team, &member);
        let active_leases: Vec<ActiveLease> = list_active_leases_conn(&tx, team_id)?
            .into_iter()
            .map(|l| ActiveLease {
                id: l.id,
                task_id: l.task_id,
                member_id: l.member_id,
                worktree_root: l.worktree_root,
                path_pattern: l.path_pattern,
                access_mode: l.access_mode,
            })
            .collect();
        let conflicts = dag::detect_lease_conflicts(
            &worktree_root,
            &task.owned_paths,
            LeaseAccessMode::Write,
            &active_leases,
            Some(task_id),
        );
        if !conflicts.is_empty() {
            // A conflict is a projection of live leases, not an edit. Keep the
            // task version stable while a user is resolving it on the board.
            return Ok(ClaimOutcome::LeaseConflict { conflicts });
        }

        if dispatch.is_some() {
            if task.auto_rounds >= team.max_auto_rounds {
                let reason = "单任务自动唤醒轮次达到上限，已暂停自动派发".to_owned();
                limits::pause_tx(&tx, team_id, &reason, now)?;
                tx.commit().map_err(|e| e.to_string())?;
                return Ok(ClaimOutcome::CircuitBreaker { reason });
            }
            if !limits::reserve_tx(&tx, &team, member_id, Some(task_id))? {
                return Ok(ClaimOutcome::AlreadyClaimed { reason: "另一轮唤醒正在投递".into() });
            }
        }

        let upstream_summary = compile_upstream_summary_conn(&tx, &task.depends_on)?;

        // Conditional atomic update prevents any concurrent double-claim.
        let updated = tx
            .execute(
                "UPDATE agent_team_tasks
                 SET status = 'in_progress',
                     claimed_by_member_id = ?1,
                     upstream_summary = ?2,
                     status_reason = NULL,
                     started_at = MAX(COALESCE(started_at + 1, ?3), ?3),
                     execution_root = NULLIF(?6, ''),
                     result_summary = '',
                     last_gate_diagnostic = NULL,
                     updated_at = ?3
                 WHERE id = ?4
                   AND team_id = ?5
                   AND status = 'ready'
                   AND claimed_by_member_id IS NULL",
                params![member_id, upstream_summary, now, task_id, team_id, worktree_root],
            )
            .map_err(|e| e.to_string())?;
        if updated != 1 {
            return Ok(ClaimOutcome::AlreadyClaimed {
                reason: "任务已被其他成员认领".into(),
            });
        }

        // Acquire write leases for declared owned_paths.
        let mut acquired_leases = Vec::with_capacity(task.owned_paths.len());
        for path_pattern in &task.owned_paths {
            let lease_id = Uuid::new_v4().to_string();
            tx.execute(
                "INSERT INTO agent_team_leases(
                    id, team_id, task_id, member_id, worktree_root, path_pattern,
                    access_mode, active, acquired_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'write', 1, ?7)",
                params![lease_id, team_id, task_id, member_id, worktree_root, path_pattern, now],
            )
            .map_err(|e| e.to_string())?;
            acquired_leases.push(TeamLeaseRecord {
                id: lease_id,
                team_id: team_id.to_owned(),
                task_id: task_id.to_owned(),
                member_id: member_id.to_owned(),
                worktree_root: worktree_root.clone(),
                path_pattern: path_pattern.clone(),
                access_mode: LeaseAccessMode::Write,
                active: true,
                acquired_at: now,
                released_at: None,
            });
        }

        tx.execute(
            "UPDATE agent_team_members SET status = 'busy', last_active_at = ?1, updated_at = ?1 WHERE id = ?2",
            params![now, member_id],
        )
        .map_err(|e| e.to_string())?;

        let claimed_task = load_task_conn(&tx, task_id)?;
        let contract = claimed_task.to_contract();
        tx.commit().map_err(|e| e.to_string())?;

        Ok(ClaimOutcome::Claimed {
            task: Box::new(claimed_task),
            contract: Box::new(contract),
            leases: acquired_leases,
        })
    })
}

// Check the snapshot inside the same write transaction that applies the result.
// A gate can take minutes, during which a task can be stopped, retried and even
// claimed by the same member again. Each claim advances started_at, even within
// a millisecond. A repair within that claim advances gate_retries.
fn current_attempt(tx: &Connection, expected: &TeamTaskRecord) -> Result<TeamTaskRecord, String> {
    let task = load_task_conn(tx, &expected.id)?;
    if task.team_id != expected.team_id
        || task.status != expected.status
        || task.claimed_by_member_id != expected.claimed_by_member_id
        || task.started_at != expected.started_at
        || task.gate_retries != expected.gate_retries
    {
        return Err("任务状态或执行人已经改变，已忽略过期的验证结果".into());
    }
    Ok(task)
}

pub(super) fn mark_task_verifying(
    db: &Database,
    expected: &TeamTaskRecord,
    result_summary: &str,
) -> Result<TeamTaskRecord, String> {
    let now = now_ms();
    let summary = clean_text(result_summary, 4096);
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let task = current_attempt(&tx, expected)?;
        if task.status != TaskStatus::InProgress {
            return Err("仅进行中的任务可以进入验证".into());
        }
        tx.execute(
            "UPDATE agent_team_tasks
             SET status = 'verifying', result_summary = ?1, status_reason = NULL, updated_at = ?2
             WHERE id = ?3",
            params![summary, now, task.id],
        )
        .map_err(|e| e.to_string())?;
        retire_handoffs_tx(&tx, &task.id)?;
        let updated = load_task_conn(&tx, &task.id)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(updated)
    })
}

/// Complete a task, release all its active leases, update its claiming member to `idle`
/// (if they have no other active tasks), and unlock any downstream tasks whose
/// dependencies are now all `completed`.
pub(super) fn finalize_task_completed(
    db: &Database,
    expected: &TeamTaskRecord,
    result_summary: Option<&str>,
    status_reason: Option<&str>,
) -> Result<(TeamTaskRecord, Vec<TeamTaskRecord>), String> {
    let now = now_ms();
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let task = current_attempt(&tx, expected)?;
        let team_id = &task.team_id;
        let task_id = &task.id;
        if !matches!(
            (task.status, task.verification_gate.is_some()),
            (TaskStatus::InProgress, false)
                | (TaskStatus::Verifying | TaskStatus::WaitingHuman, true)
        ) || task.claimed_by_member_id.is_none()
        {
            return Err("当前任务尚未满足完成条件".into());
        }
        let summary = result_summary
            .map(|s| clean_text(s, 4096))
            .unwrap_or_else(|| task.result_summary.clone());

        tx.execute(
            "UPDATE agent_team_tasks
             SET status = 'completed',
                 result_summary = ?1,
                 status_reason = ?2,
                 completed_at = COALESCE(completed_at, ?3),
                 updated_at = ?3
             WHERE id = ?4 AND team_id = ?5",
            params![summary, status_reason, now, task_id, team_id],
        )
        .map_err(|e| e.to_string())?;

        release_task_leases_tx(&tx, task_id, now)?;
        if let Some(member_id) = &task.claimed_by_member_id {
            refresh_member_idle_tx(&tx, team_id, member_id, now)?;
        }

        let unlocked = unlock_downstream_tasks_tx(&tx, team_id, task_id, now)?;
        // Completed work resets the no-progress window. Historical tasks
        // must never grant extra communication rounds to a stalled team.
        tx.execute("UPDATE agent_teams SET updated_at = ?1,
                    config_json = json_set(config_json, '$.wakeCycleBase', auto_wake_count)
                    WHERE id = ?2", params![now, team_id])
            .map_err(|e| e.to_string())?;
        let completed = load_task_conn(&tx, task_id)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok((completed, unlocked))
    })
}

/// Handle verification gate failure: increments retry counters, either returning
/// the task to `in_progress` for bounded self-repair or escalating to `waiting_human`
/// (and releasing leases) when retries are exhausted.
pub(super) fn record_gate_failure(
    db: &Database,
    expected: &TeamTaskRecord,
    diagnostic: &str,
) -> Result<(TeamTaskRecord, bool), String> {
    let now = now_ms();
    let clean_diag = clean_text(diagnostic, 4096);
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let task = current_attempt(&tx, expected)?;
        let team_id = &task.team_id;
        let task_id = &task.id;
        let team = load_live_team_conn(&tx, team_id)?;
        if task.status != TaskStatus::Verifying {
            return Err("任务已不在验证中".into());
        }
        let next_gate_retries = task.gate_retries.saturating_add(1);
        let max_allowed = task.max_retries.min(team.max_gate_retries);
        let escalated =
            next_gate_retries > max_allowed || task.auto_rounds >= team.max_auto_rounds;

        let (next_status, reason) = if escalated {
            (
                TaskStatus::WaitingHuman,
                if task.auto_rounds >= team.max_auto_rounds {
                    "单任务自动修复轮次达到上限，已转人工处理"
                } else {
                    "验证重试超过上限，已转人工处理"
                },
            )
        } else {
            (TaskStatus::InProgress, "验证未通过，已回传失败原因等待成员修复")
        };

        tx.execute(
            "UPDATE agent_team_tasks
             SET status = ?1,
                 gate_retries = ?2,
                 last_gate_diagnostic = ?3,
                 status_reason = ?4,
                 updated_at = ?5
             WHERE id = ?6 AND team_id = ?7",
            params![
                next_status.as_str(),
                next_gate_retries as i64,
                clean_diag,
                reason,
                now,
                task_id,
                team_id,
            ],
        )
        .map_err(|e| e.to_string())?;

        tx.execute(
            "UPDATE agent_teams SET retry_count = retry_count + 1, updated_at = ?1 WHERE id = ?2",
            params![now, team_id],
        )
        .map_err(|e| e.to_string())?;

        tx.execute(
            "UPDATE agent_team_members SET gate_failures = gate_failures + 1, updated_at = ?1
             WHERE id = ?2 AND team_id = ?3",
            params![now, task.claimed_by_member_id, team_id],
        ).map_err(|e| e.to_string())?;

        if escalated {
            release_task_leases_tx(&tx, task_id, now)?;
            if let Some(member_id) = &task.claimed_by_member_id {
                refresh_member_idle_tx(&tx, team_id, member_id, now)?;
            }
        }

        if !escalated {
            retire_handoffs_tx(&tx, task_id)?;
        }
        let updated = load_task_conn(&tx, task_id)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok((updated, escalated))
    })
}

fn resolve_task_readiness_conn(
    tx: &Connection,
    task_id: &str,
) -> Result<(TaskStatus, String), String> {
    let mut dep_ids = Vec::new();
    let mut dep_statuses = Vec::new();
    {
        let mut stmt = tx
            .prepare(
                "SELECT d.depends_on_task_id, t.status, t.skip_unblocks_downstream
                 FROM agent_team_task_deps d
                 JOIN agent_team_tasks t ON t.id = d.depends_on_task_id
                 WHERE d.task_id = ?1
                 ORDER BY d.depends_on_task_id",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([task_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)? != 0))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (dep_id, status_raw, skip_unblocks) = row.map_err(|e| e.to_string())?;
            dep_ids.push(dep_id);
            dep_statuses.push((TaskStatus::parse(&status_raw)?, skip_unblocks));
        }
    }
    let resolved = dag::resolve_task_readiness_with_skips(TaskStatus::Blocked, &dep_statuses);
    let upstream_summary = if resolved == TaskStatus::Ready && !dep_ids.is_empty() {
        compile_upstream_summary_conn(tx, &dep_ids)?
    } else {
        String::new()
    };
    Ok((resolved, upstream_summary))
}

/// Skip a non-completed task with explicit downstream semantics:
/// - `SkipTaskMode::Bypass`: mark cancelled with `skip_unblocks_downstream = 1` and
///   unlock downstream tasks whose remaining dependencies are satisfied.
/// - `SkipTaskMode::CascadeCancel`: mark cancelled and atomically cancel all
///   transitively dependent non-terminal downstream tasks.
pub fn skip_task(
    db: &Database,
    team_id: &str,
    task_id: &str,
    reason: Option<&str>,
    mode: SkipTaskMode,
) -> Result<(TeamTaskRecord, Vec<TeamTaskRecord>), String> {
    let now = now_ms();
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let task = load_task_conn(&tx, task_id)?;
        if task.team_id != team_id {
            return Err("任务不属于当前团队".into());
        }
        load_live_team_conn(&tx, team_id)?;
        if task.status == TaskStatus::Completed {
            return Err("已完成的任务不可跳过".into());
        }

        let skip_unblocks = i64::from(mode == SkipTaskMode::Bypass);
        let default_reason = match mode {
            SkipTaskMode::Bypass => "人工跳过任务（已放行下游）",
            SkipTaskMode::CascadeCancel => "人工跳过任务（已级联取消下游）",
        };
        let effective_reason = reason
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(default_reason);

        tx.execute(
            "UPDATE agent_team_tasks
             SET status = 'cancelled',
                 skip_unblocks_downstream = ?1,
                 claimed_by_member_id = NULL,
                 status_reason = ?2,
                 updated_at = MAX(updated_at + 1, ?3)
             WHERE id = ?4 AND team_id = ?5",
            params![skip_unblocks, effective_reason, now, task_id, team_id],
        )
        .map_err(|e| e.to_string())?;
        release_task_leases_tx(&tx, task_id, now)?;
        if let Some(member_id) = &task.claimed_by_member_id {
            refresh_member_idle_tx(&tx, team_id, member_id, now)?;
        }

        let unlocked = match mode {
            SkipTaskMode::Bypass => unlock_downstream_tasks_tx(&tx, team_id, task_id, now)?,
            SkipTaskMode::CascadeCancel => {
                let downstream_ids: Vec<(String, Option<String>)> = {
                    let mut stmt = tx
                        .prepare(
                            "WITH RECURSIVE descendants(id) AS (
                                SELECT d.task_id FROM agent_team_task_deps d
                                WHERE +d.team_id = ?1 AND d.depends_on_task_id = ?2
                                UNION
                                SELECT d.task_id FROM agent_team_task_deps d
                                JOIN descendants p ON d.depends_on_task_id = p.id
                                WHERE +d.team_id = ?1
                             )
                             SELECT t.id, t.claimed_by_member_id
                             FROM descendants ds
                             JOIN agent_team_tasks t ON t.id = ds.id
                             WHERE t.team_id = ?1
                               AND t.status NOT IN ('completed', 'failed', 'cancelled')",
                        )
                        .map_err(|e| e.to_string())?;
                    let rows = stmt
                        .query_map(params![team_id, task_id], |r| {
                            Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
                        })
                        .map_err(|e| e.to_string())?;
                    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
                };
                for (down_id, claimed_by) in downstream_ids {
                    tx.execute(
                        "UPDATE agent_team_tasks
                         SET status = 'cancelled',
                             skip_unblocks_downstream = 0,
                             claimed_by_member_id = NULL,
                             status_reason = '上游任务已跳过并级联取消',
                             updated_at = MAX(updated_at + 1, ?1)
                         WHERE id = ?2 AND team_id = ?3",
                        params![now, down_id, team_id],
                    )
                    .map_err(|e| e.to_string())?;
                    release_task_leases_tx(&tx, &down_id, now)?;
                    if let Some(member_id) = claimed_by {
                        refresh_member_idle_tx(&tx, team_id, &member_id, now)?;
                    }
                }
                Vec::new()
            }
        };

        let updated = load_task_conn(&tx, task_id)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok((updated, unlocked))
    })
}

pub fn transition_task_status(
    db: &Database,
    team_id: &str,
    task_id: &str,
    new_status: TaskStatus,
    reason: Option<&str>,
    reassign_member_id: Option<Option<&str>>,
) -> Result<(TeamTaskRecord, Vec<TeamTaskRecord>), String> {
    let now = now_ms();
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let task = load_task_conn(&tx, task_id)?;
        if task.team_id != team_id {
            return Err("任务不属于当前团队".into());
        }
        load_live_team_conn(&tx, team_id)?;
        if task.status == TaskStatus::Completed {
            return Err("已完成的任务不可变更状态".into());
        }

        let next_assigned = match reassign_member_id {
            Some(opt) => opt.map(str::trim).filter(|s| !s.is_empty()).map(ToOwned::to_owned),
            None => task.assigned_member_id.clone(),
        };
        if new_status == TaskStatus::Ready {
            validate_assignee(task.verification_gate.as_ref(), next_assigned.as_deref())?;
        }
        if let Some(member_id) = &next_assigned {
            let exists: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM agent_team_members WHERE id = ?1 AND team_id = ?2)",
                    params![member_id, team_id],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            if !exists {
                return Err(format!("成员不存在于当前团队：{member_id}"));
            }
        }

        // Never allow transitioning to `Ready` while upstream DAG dependencies are incomplete.
        let (effective_status, next_upstream) = if new_status == TaskStatus::Ready {
            resolve_task_readiness_conn(&tx, task_id)?
        } else {
            (new_status, task.upstream_summary.clone())
        };

        let clear_claim = matches!(
            effective_status,
            TaskStatus::Ready | TaskStatus::Blocked | TaskStatus::Pending | TaskStatus::Cancelled
        );
        let next_claimed = if clear_claim { None } else { task.claimed_by_member_id.clone() };
        let reset_counters = new_status == TaskStatus::Ready;
        let next_gate_retries = if reset_counters { 0 } else { task.gate_retries };
        let next_auto_rounds = if reset_counters { 0 } else { task.auto_rounds };

        tx.execute(
            "UPDATE agent_team_tasks
             SET status = ?1,
                 assigned_member_id = ?2,
                 claimed_by_member_id = ?3,
                 upstream_summary = ?4,
                 status_reason = ?5,
                 gate_retries = ?6,
                 auto_rounds = ?7,
                 completed_at = CASE WHEN ?1 = 'completed' THEN COALESCE(completed_at, ?8) ELSE completed_at END,
                 updated_at = MAX(updated_at + 1, ?8)
             WHERE id = ?9 AND team_id = ?10",
            params![
                effective_status.as_str(),
                next_assigned,
                next_claimed,
                next_upstream,
                reason,
                next_gate_retries as i64,
                next_auto_rounds as i64,
                now,
                task_id,
                team_id,
            ],
        )
        .map_err(|e| e.to_string())?;

        if !effective_status.is_active_execution() {
            release_task_leases_tx(&tx, task_id, now)?;
            if let Some(member_id) = &task.claimed_by_member_id {
                refresh_member_idle_tx(&tx, team_id, member_id, now)?;
            }
        }

        let unlocked = if effective_status == TaskStatus::Completed {
            unlock_downstream_tasks_tx(&tx, team_id, task_id, now)?
        } else {
            Vec::new()
        };

        let updated = load_task_conn(&tx, task_id)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok((updated, unlocked))
    })
}

/// Reassign a task to another member (or clear assignment).
/// - For not-yet-started tasks (`pending`/`blocked`/`ready`), updates `assigned_member_id`
///   and preserves DAG dependency gating (`resolve_task_readiness`) without ever turning a
///   `blocked` task into `ready`.
/// - For interrupted/active/escalated tasks (`paused`/`failed`/`waiting_human`/`in_progress`/
///   `verifying`), releases active leases, clears the previous claim, resets bounded counters,
///   and computes readiness from upstream dependencies.
pub fn reassign_task(
    db: &Database,
    team_id: &str,
    task_id: &str,
    member_id: Option<&str>,
) -> Result<TeamTaskRecord, String> {
    let now = now_ms();
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let task = load_task_conn(&tx, task_id)?;
        if task.team_id != team_id {
            return Err("任务不属于当前团队".into());
        }
        load_live_team_conn(&tx, team_id)?;
        if matches!(task.status, TaskStatus::Completed | TaskStatus::Cancelled) {
            return Err("已完成或已取消的任务不可直接改派，请先重试或新建任务".into());
        }

        let next_assigned = member_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        validate_assignee(task.verification_gate.as_ref(), next_assigned.as_deref())?;
        if let Some(mid) = &next_assigned {
            let exists: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM agent_team_members WHERE id = ?1 AND team_id = ?2)",
                    params![mid, team_id],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            if !exists {
                return Err(format!("成员不存在于当前团队：{mid}"));
            }
        }

        let (resolved_status, next_upstream) = resolve_task_readiness_conn(&tx, task_id)?;

        if matches!(task.status, TaskStatus::Pending | TaskStatus::Blocked | TaskStatus::Ready) {
            tx.execute(
                "UPDATE agent_team_tasks
                 SET assigned_member_id = ?1,
                     status = ?2,
                     upstream_summary = ?3,
                     updated_at = MAX(updated_at + 1, ?4)
                 WHERE id = ?5 AND team_id = ?6",
                params![
                    next_assigned,
                    resolved_status.as_str(),
                    next_upstream,
                    now,
                    task_id,
                    team_id,
                ],
            )
            .map_err(|e| e.to_string())?;
        } else {
            tx.execute(
                "UPDATE agent_team_tasks
                 SET status = ?1,
                     assigned_member_id = ?2,
                     claimed_by_member_id = NULL,
                     upstream_summary = ?3,
                     status_reason = '人工改派任务成员',
                     gate_retries = 0,
                     auto_rounds = 0,
                     updated_at = MAX(updated_at + 1, ?4)
                 WHERE id = ?5 AND team_id = ?6",
                params![
                    resolved_status.as_str(),
                    next_assigned,
                    next_upstream,
                    now,
                    task_id,
                    team_id,
                ],
            )
            .map_err(|e| e.to_string())?;
            release_task_leases_tx(&tx, task_id, now)?;
            if let Some(prev_member) = &task.claimed_by_member_id {
                refresh_member_idle_tx(&tx, team_id, prev_member, now)?;
            }
        }

        let updated = load_task_conn(&tx, task_id)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(updated)
    })
}

/// Retire instructions from a previous execution stage in the same
/// transaction that moves the task. Ordinary mail and board history survive.
fn retire_handoffs_tx(tx: &Connection, task_id: &str) -> Result<(), String> {
    tx.execute(
        "UPDATE agent_team_mailbox_receipts SET state = 'superseded'
         WHERE read_at IS NULL AND state != 'superseded' AND message_id IN (
           SELECT id FROM agent_team_mailbox WHERE task_id = ?1 AND kind IN ('handoff','gate_feedback')
         )",
        [task_id],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

fn retire_in_progress_handoffs_tx(tx: &Connection) -> Result<(), String> {
    let mut stmt = tx.prepare_cached(
        "SELECT id FROM agent_team_tasks WHERE status = 'in_progress'",
    ).map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| r.get::<_, String>(0)).map_err(|e| e.to_string())?;
    for id in rows {
        retire_handoffs_tx(tx, &id.map_err(|e| e.to_string())?)?;
    }
    Ok(())
}

fn retire_active_handoffs_tx(tx: &Connection, team_id: Option<&str>) -> Result<(), String> {
    let mut stmt = tx.prepare_cached(
        "SELECT id FROM agent_team_tasks WHERE status IN ('in_progress','verifying')
         AND (?1 IS NULL OR team_id = ?1)",
    ).map_err(|e| e.to_string())?;
    let rows = stmt.query_map([team_id], |r| r.get::<_, String>(0)).map_err(|e| e.to_string())?;
    for id in rows {
        retire_handoffs_tx(tx, &id.map_err(|e| e.to_string())?)?;
    }
    Ok(())
}

fn release_task_leases_tx(tx: &Connection, task_id: &str, now: i64) -> Result<(), String> {
    retire_handoffs_tx(tx, task_id)?;
    tx.execute(
        "UPDATE agent_team_leases SET active = 0, released_at = ?1 WHERE task_id = ?2 AND active = 1",
        params![now, task_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn refresh_member_idle_tx(tx: &Connection, team_id: &str, member_id: &str, now: i64) -> Result<(), String> {
    let still_active: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM agent_team_tasks
             WHERE team_id = ?1 AND claimed_by_member_id = ?2 AND status IN ('in_progress', 'verifying')",
            params![team_id, member_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if still_active == 0 {
        tx.execute(
            "UPDATE agent_team_members SET status = 'idle', last_active_at = ?1, updated_at = ?1
             WHERE id = ?2 AND team_id = ?3 AND status = 'busy'",
            params![now, member_id, team_id],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn unlock_downstream_tasks_tx(
    tx: &Connection,
    team_id: &str,
    completed_task_id: &str,
    now: i64,
) -> Result<Vec<TeamTaskRecord>, String> {
    let mut candidate_ids: Vec<String> = Vec::new();
    {
        // Seek directly by the completed task instead of scanning the team's edges.
        let mut stmt = tx
            .prepare_cached(
                "SELECT d.task_id
                 FROM agent_team_task_deps d
                 JOIN agent_team_tasks t ON t.id = d.task_id
                 WHERE +d.team_id = ?1 AND d.depends_on_task_id = ?2
                   AND t.status IN ('pending', 'blocked')
                   AND NOT EXISTS (
                     SELECT 1 FROM agent_team_task_deps edge
                     JOIN agent_team_tasks upstream ON upstream.id = edge.depends_on_task_id
                     WHERE edge.task_id = d.task_id
                       AND NOT (upstream.status = 'completed'
                                OR (upstream.status = 'cancelled' AND upstream.skip_unblocks_downstream = 1))
                   )",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![team_id, completed_task_id], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        for row in rows {
            candidate_ids.push(row.map_err(|e| e.to_string())?);
        }
    }

    let mut unlocked = Vec::with_capacity(candidate_ids.len());
    for candidate_id in candidate_ids {
        // The transaction holds the write lock. The readiness query already
        // ruled out every incomplete dependency, so read the contract once.
        let mut task = load_task_conn(tx, &candidate_id)?;
        task.upstream_summary = compile_upstream_summary_conn(tx, &task.depends_on)?;
        task.updated_at = now.max(task.updated_at.saturating_add(1));
        task.status = TaskStatus::Ready;
        task.status_reason = None;
        tx.execute(
            "UPDATE agent_team_tasks
             SET status = 'ready', upstream_summary = ?1, status_reason = NULL, updated_at = ?2
             WHERE id = ?3 AND status IN ('pending', 'blocked')",
            params![task.upstream_summary, task.updated_at, candidate_id],
        ).map_err(|e| e.to_string())?;
        unlocked.push(task);
    }
    Ok(unlocked)
}

pub mod board;
pub mod views;
pub(super) mod context;
mod mailbox;
#[cfg(test)]
pub(super) use mailbox::{DEFERRED, DEFERRED_BY_ID, DEFERRED_HEAD};
mod requests;
pub(super) use requests::Request;
pub use mailbox::{insert_mailbox, read_inbox, InsertMailboxParams};
pub(super) use mailbox::{
    begin_delivery, delete_mailbox_message, finish_delivery, get_message, has_pending_acp_receipts,
    insert_mailbox_once, read_inbox_page, WakeReservation,
};

mod limits;
mod leases;
pub(super) mod interrupt;
pub(super) use leases::LeaseIndex;
pub use limits::{set_orchestration_mode, update_limits, TeamLimits};
pub(super) use limits::{finish_wake, may_start_wake};

fn record_auto_wake_tx(
    tx: &Connection,
    team_id: &str,
    member_id: &str,
    task_id: Option<&str>,
    prompt_bytes: usize,
    deliveries: usize,
    now: i64,
) -> Result<(), String> {
    tx.execute(
        "UPDATE agent_teams SET auto_wake_count = auto_wake_count + 1, updated_at = ?1 WHERE id = ?2",
        params![now, team_id],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE agent_team_members SET auto_wake_count = auto_wake_count + 1,
         wake_prompt_bytes = wake_prompt_bytes + ?4,
         mailbox_wakes = mailbox_wakes + (?5 > 0),
         mailbox_deliveries = mailbox_deliveries + ?5,
         last_active_at = ?1, updated_at = ?1 WHERE id = ?2 AND team_id = ?3",
        params![now, member_id, team_id, prompt_bytes as i64, deliveries as i64],
    )
    .map_err(|e| e.to_string())?;
    if let Some(tid) = task_id {
        tx.execute(
            "UPDATE agent_team_tasks SET auto_rounds = auto_rounds + 1, updated_at = ?1
             WHERE id = ?2 AND team_id = ?3 AND claimed_by_member_id = ?4",
            params![now, tid, team_id, member_id],
        ).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Record token and estimated cost usage for a member and check the optional team
/// `cost_budget_usd` soft cap. Returns `true` if the soft cap tripped and paused the team.
pub fn record_member_usage(
    db: &Database,
    team_id: &str,
    member_id: &str,
    delta_tokens: u64,
    delta_cost_usd: f64,
) -> Result<bool, String> {
    record_usage(db, team_id, member_id, UsageDelta {
        context_growth: delta_tokens, cost_usd: delta_cost_usd, ..Default::default()
    }).map(|(_, tripped)| tripped)
}

#[derive(Debug, Default, PartialEq)]
pub(crate) struct UsageDelta {
    pub context_growth: u64,
    pub cost_usd: f64,
    // At most one pair of final counters per completed or interrupted root turn.
    pub turn_input: Option<u64>,
    pub turn_output: Option<u64>,
    /// Cumulative session cost watermark (USD) persisted so restarting and resuming
    /// the same native ACP session never double-charges historical cost.
    pub cost_watermark_usd: Option<f64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct MemberUsage {
    member_id: String,
    tokens_used: u64,
    reported_input_tokens: Option<u64>,
    reported_output_tokens: Option<u64>,
    reported_turns: u64,
    estimated_cost_usd: f64,
    team_cost_usd: Option<f64>,
}

/// Return cumulative values so duplicate and out-of-order notifications never
/// double-charge the desktop counter. Tokens alone do not change team status.
pub(super) fn record_usage(
    db: &Database,
    team_id: &str,
    member_id: &str,
    delta: UsageDelta,
) -> Result<(MemberUsage, bool), String> {
    let delta_cost = if delta.cost_usd.is_finite() && delta.cost_usd > 0.0 {
        delta.cost_usd
    } else {
        0.0
    };
    let now = now_ms();
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let tokens = i64::try_from(delta.context_growth).map_err(|_| "用量超出有效范围")?;
        let input = delta.turn_input.and_then(|n| i64::try_from(n).ok());
        let output = delta.turn_output.and_then(|n| i64::try_from(n).ok());
        let watermark = delta.cost_watermark_usd.filter(|v| v.is_finite() && *v >= 0.0);
        let mut usage = tx.query_row(
            "UPDATE agent_team_members
             SET tokens_used = tokens_used + ?1, estimated_cost_usd = estimated_cost_usd + ?2,
                 last_active_at = ?3, updated_at = ?3,
                 reported_input_tokens = CASE WHEN ?6 IS NULL THEN reported_input_tokens
                     ELSE coalesce(reported_input_tokens, 0) + ?6 END,
                 reported_output_tokens = CASE WHEN ?7 IS NULL THEN reported_output_tokens
                     ELSE coalesce(reported_output_tokens, 0) + ?7 END,
                 reported_turns = reported_turns + (?6 IS NOT NULL OR ?7 IS NOT NULL),
                 cost_watermark_usd = CASE WHEN ?8 IS NULL THEN cost_watermark_usd
                     ELSE MAX(cost_watermark_usd, ?8) END
             WHERE id = ?4 AND team_id = ?5
             RETURNING tokens_used, estimated_cost_usd, reported_input_tokens, reported_output_tokens, reported_turns",
            params![tokens, delta_cost, now, member_id, team_id, input, output, watermark],
            |row| Ok(MemberUsage {
                member_id: member_id.into(),
                tokens_used: row.get::<_, i64>(0)? as u64,
                estimated_cost_usd: row.get(1)?,
                reported_input_tokens: row.get::<_, Option<i64>>(2)?.map(|n| n.max(0) as u64),
                reported_output_tokens: row.get::<_, Option<i64>>(3)?.map(|n| n.max(0) as u64),
                reported_turns: row.get::<_, i64>(4)?.max(0) as u64,
                team_cost_usd: None,
            }),
        ).optional().map_err(|e| e.to_string())?
         .ok_or_else(|| "无法记录用量，成员不属于当前团队".to_owned())?;
        let mut tripped = false;
        if delta_cost > 0.0 {
            tx.execute(
                "UPDATE agent_teams SET estimated_cost_usd = estimated_cost_usd + ?1, updated_at = ?2
                 WHERE id = ?3",
                params![delta_cost, now, team_id],
            ).map_err(|e| e.to_string())?;
            let team = load_team_conn(&tx, team_id)?;
            usage.team_cost_usd = Some(team.estimated_cost_usd);
            if team.status == TeamStatus::Active {
                if let Some(reason) = team.exhausted_budget() {
                    limits::pause_tx(&tx, team_id, &reason, now)?;
                    tripped = true;
                }
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok((usage, tripped))
    })
}

/// Startup recovery (R1):
/// - Active teams interrupted by process exit are transitioned to recoverable
///   `paused` (or `waiting_human` if an un-accounted wake reservation existed) with
///   `config.preRestartActive = true`.
/// - `in_progress` tasks become `paused` (retaining `claimed_by_member_id`) and
///   release stale active leases; `verifying` tasks and their valid reviewer
///   `handoff` receipts remain intact so human approval or recovered reviewer can
///   finish verification.
/// - Empty task boards reset `config.leadKickoffSent` to prevent post-restart deadlock.
/// - Unread `waking` or `delivered` mailbox receipts roll back to `deferred`.
/// - Interrupted members keep `last_session_id`, `native_session_id`, `worktree_path`,
///   and `cost_watermark_usd` while clearing `session_id = NULL` and setting `status = 'paused'`.
pub fn recover_on_startup(db: &Database) -> Result<StartupRecoveryReport, String> {
    let now = now_ms();
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("无法开启团队启动恢复事务：{e}"))?;

        let affected_team_ids: Vec<String> = {
            let mut stmt = tx
                .prepare(
                    "SELECT DISTINCT id FROM agent_teams
                     WHERE status IN ('active', 'paused', 'waiting_human')
                       AND (
                         id IN (SELECT team_id FROM agent_team_wake_reservations)
                         OR id IN (SELECT team_id FROM agent_team_members WHERE session_id IS NOT NULL OR status IN ('busy', 'waiting_approval'))
                         OR id IN (SELECT team_id FROM agent_team_tasks WHERE status IN ('in_progress', 'verifying'))
                         OR (json_extract(config_json, '$.leadKickoffSent') IS NOT NULL
                             AND NOT EXISTS (SELECT 1 FROM agent_team_tasks WHERE team_id = agent_teams.id))
                       )
                     ORDER BY id",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
        };

        // A process exit in the brief gap between delivery and accounting
        // leaves its outcome unknown. Ask before any further automatic turn.
        let waiting_teams = tx
            .execute(
                "UPDATE agent_teams
                 SET status = 'waiting_human',
                     pause_reason = '上次自动投递被中断，请检查任务与收件箱后继续',
                     config_json = json_set(config_json, '$.preRestartActive', json('true')),
                     updated_at = ?1
                 WHERE status = 'active'
                   AND id IN (SELECT team_id FROM agent_team_wake_reservations)",
                [now],
            )
            .map_err(|e| e.to_string())?;

        // Any other active team that had live sessions or active tasks is paused
        // cleanly with `preRestartActive = true` for one-click or optional auto recovery.
        let paused_active_teams = tx
            .execute(
                "UPDATE agent_teams
                 SET status = 'paused',
                     pause_reason = '上次应用退出时中断，可一键恢复',
                     config_json = json_set(config_json, '$.preRestartActive', json('true')),
                     updated_at = ?1
                 WHERE status = 'active'
                   AND (
                     id IN (SELECT team_id FROM agent_team_members WHERE session_id IS NOT NULL OR status IN ('busy', 'waiting_approval'))
                     OR id IN (SELECT team_id FROM agent_team_tasks WHERE status IN ('in_progress', 'verifying'))
                   )",
                [now],
            )
            .map_err(|e| e.to_string())?;

        tx.execute("DELETE FROM agent_team_wake_reservations", [])
            .map_err(|e| e.to_string())?;

        // Roll back unread `waking` AND unread `delivered` receipts so recovered
        // sessions receive any message they had not acknowledged before exit.
        // Strictly scoped to live (`active`/`paused`/`waiting_human`) teams so
        // historical terminal teams are never modified on startup.
        let rolled_back_receipts = tx
            .execute(
                "UPDATE agent_team_mailbox_receipts
                 SET state = 'deferred'
                 WHERE (state = 'waking' OR (state = 'delivered' AND read_at IS NULL))
                   AND message_id IN (
                     SELECT id FROM agent_team_mailbox
                     WHERE team_id IN (
                       SELECT id FROM agent_teams
                       WHERE status IN ('active', 'paused', 'waiting_human')
                     )
                   )",
                [],
            )
            .map_err(|e| e.to_string())?;
        if rolled_back_receipts > 0 {
            tx.execute(
                "UPDATE agent_team_mailbox
                 SET delivery_state = 'deferred'
                 WHERE delivery_state IN ('pending', 'delivered')
                   AND team_id IN (
                     SELECT id FROM agent_teams
                     WHERE status IN ('active', 'paused', 'waiting_human')
                   )
                   AND id IN (
                     SELECT DISTINCT message_id FROM agent_team_mailbox_receipts
                     WHERE state = 'deferred' AND read_at IS NULL
                   )",
                [],
            )
            .map_err(|e| e.to_string())?;
        }

        // Only retire handoffs for `in_progress` tasks; preserve valid reviewer
        // handoffs for `verifying` tasks across restart.
        retire_in_progress_handoffs_tx(&tx)?;
        let paused_tasks = tx
            .execute(
                "UPDATE agent_team_tasks
                 SET status = 'paused',
                     status_reason = '应用重启后自动暂停，等待恢复或重新指派',
                     updated_at = ?1
                 WHERE status = 'in_progress'",
                [now],
            )
            .map_err(|e| e.to_string())?;

        // Release stale active leases for tasks that are not waiting in `verifying`.
        let released_leases = tx
            .execute(
                "UPDATE agent_team_leases
                 SET active = 0, released_at = ?1
                 WHERE active = 1
                   AND task_id NOT IN (SELECT id FROM agent_team_tasks WHERE status = 'verifying')",
                [now],
            )
            .map_err(|e| e.to_string())?;

        // Reset `leadKickoffSent` when the board is still empty so a Lead restarted
        // before creating any task can decompose the goal cleanly after recovery.
        tx.execute(
            "UPDATE agent_teams
             SET config_json = json_remove(config_json, '$.leadKickoffSent'),
                 updated_at = ?1
             WHERE status IN ('active', 'paused', 'waiting_human')
               AND json_extract(config_json, '$.leadKickoffSent') IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM agent_team_tasks WHERE team_id = agent_teams.id)",
            [now],
        )
        .map_err(|e| e.to_string())?;

        let paused_members = tx
            .execute(
                "UPDATE agent_team_members
                 SET status = 'paused',
                     last_session_id = COALESCE(session_id, last_session_id),
                     session_id = NULL,
                     updated_at = ?1
                 WHERE team_id IN (
                     SELECT id FROM agent_teams
                     WHERE status IN ('active', 'paused', 'waiting_human')
                 )
                   AND (status IN ('busy', 'waiting_approval') OR session_id IS NOT NULL)",
                [now],
            )
            .map_err(|e| e.to_string())?;

        tx.commit().map_err(|e| e.to_string())?;
        Ok(StartupRecoveryReport {
            paused_tasks,
            released_leases,
            paused_members,
            paused_teams: waiting_teams + paused_active_teams,
            affected_team_ids,
        })
    })
}
