//! SQLite persistence layer for Agent Teams (schema v47 local-only tables).
//!
//! All team state lives in Cliora's local SQLite database (`agent_teams`,
//! `agent_team_members`, `agent_team_tasks`, `agent_team_task_deps`,
//! `agent_team_mailbox`, `agent_team_leases`). Nothing is ever written into the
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
    MemberLaunchMode, MemberStatus, TaskContract, TaskStatus, TeamStatus, TransportMode,
    VerificationGate, MAX_MAILBOX_BODY_BYTES,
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
    /// Cumulative `auto_wake_count` snapshot recorded when the team was last
    /// resumed by a human. Team-level circuit breaking measures wakes in the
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
        return Err("当前团队未配置有效工作目录，无法校验命令验证门禁工作目录边界".into());
    }
    if trimmed.is_empty() {
        return Ok(roots[0].clone());
    }
    let candidate = Path::new(trimmed);
    if candidate.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(format!("命令验证门禁工作目录不允许包含上级目录穿越（..）：{trimmed}"));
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
            "命令验证门禁工作目录（{trimmed}）必须位于团队工作目录或成员工作树内"
        ))
    }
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
    pub worktree_path: Option<String>,
    pub shared_directory: bool,
    pub status: MemberStatus,
    pub transport_mode: TransportMode,
    pub auto_wake_count: u64,
    pub tokens_used: u64,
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
    pub completed_tasks: usize,
    pub failed_tasks: usize,
    pub active_leases: usize,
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
    pub members: Vec<CreateTeamMemberInput>,
    #[serde(default)]
    pub tasks: Vec<CreateTeamTaskInput>,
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
}

fn clean_text(raw: &str, max_bytes: usize) -> String {
    dag::truncate_utf8(raw.trim(), max_bytes).to_owned()
}

fn validate_team_limits(
    max_concurrency: u32,
    max_auto_rounds: u32,
    max_gate_retries: u32,
    cost_budget_usd: Option<f64>,
) -> Result<(), String> {
    if max_concurrency == 0 || max_concurrency > 32 {
        return Err("maxConcurrency 必须在 1 至 32 之间".into());
    }
    if max_auto_rounds == 0 || max_auto_rounds > 100 {
        return Err("maxAutoRounds 必须在 1 至 100 之间".into());
    }
    if max_gate_retries > 20 {
        return Err("maxGateRetries 不能超过 20".into());
    }
    if let Some(budget) = cost_budget_usd {
        if !budget.is_finite() || budget < 0.0 {
            return Err("costBudgetUsd 必须为非负有限数值".into());
        }
    }
    Ok(())
}

pub fn create_team(db: &Database, input: CreateTeamInput) -> Result<TeamDetail, String> {
    let name = clean_text(&input.name, 200);
    if name.is_empty() {
        return Err("团队名称不能为空".into());
    }
    let goal = clean_text(&input.goal, 4096);
    let max_concurrency = input.max_concurrency.unwrap_or(DEFAULT_MAX_CONCURRENCY);
    let max_auto_rounds = input.max_auto_rounds.unwrap_or(DEFAULT_MAX_AUTO_ROUNDS);
    let max_gate_retries = input.max_gate_retries.unwrap_or(DEFAULT_MAX_GATE_RETRIES);
    validate_team_limits(max_concurrency, max_auto_rounds, max_gate_retries, input.cost_budget_usd)?;

    let config_val = input.config.unwrap_or_else(|| serde_json::json!({}));
    let config_json = serde_json::to_string(&config_val).map_err(|e| format!("无法序列化团队配置：{e}"))?;
    let team_id = Uuid::new_v4().to_string();
    let now = now_ms();

    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("无法开启创建团队事务：{e}"))?;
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

        let mut member_ids = HashSet::new();
        for member in &input.members {
            let member_id = insert_member_tx(&tx, &team_id, member, now)?;
            member_ids.insert(member_id);
        }

        if !input.tasks.is_empty() {
            insert_tasks_batch_tx(&tx, &team_id, max_gate_retries, &input.tasks, now)?;
        }

        tx.commit().map_err(|e| format!("提交创建团队事务失败：{e}"))?;
        Ok(())
    })?;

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
        let exists: bool = tx
            .query_row("SELECT EXISTS(SELECT 1 FROM agent_teams WHERE id = ?1)", [team_id], |r| {
                r.get(0)
            })
            .map_err(|e| e.to_string())?;
        if !exists {
            return Err("团队不存在".into());
        }
        let id = insert_member_tx(&tx, team_id, &member, now)?;
        tx.execute("UPDATE agent_teams SET updated_at = ?1 WHERE id = ?2", params![now, team_id])
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(id)
    })?;
    get_member(db, &member_id)
}

pub fn list_teams(db: &Database) -> Result<Vec<TeamRecord>, String> {
    db.with_read_connection(|conn| {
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
    })
}

pub fn has_live_teams(db: &Database) -> Result<bool, String> {
    db.with_read_connection(|conn| {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM agent_teams WHERE status IN ('active', 'paused', 'waiting_human'))",
            [],
            |r| r.get::<_, bool>(0),
        )
        .map_err(|e| e.to_string())
    })
}

pub fn has_active_member_sessions(db: &Database) -> Result<bool, String> {
    db.with_read_connection(|conn| {
        conn.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM agent_team_members m
                JOIN agent_teams t ON t.id = m.team_id
                WHERE t.status IN ('active', 'paused', 'waiting_human')
                  AND m.session_id IS NOT NULL
                  AND TRIM(m.session_id) != ''
                  AND m.status IN ('idle', 'busy', 'waiting_approval')
            )",
            [],
            |r| r.get::<_, bool>(0),
        )
        .map_err(|e| e.to_string())
    })
}

pub fn get_team(db: &Database, team_id: &str) -> Result<TeamRecord, String> {
    db.with_read_connection(|conn| load_team_conn(conn, team_id))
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

fn load_member_conn(conn: &Connection, member_id: &str) -> Result<TeamMemberRecord, String> {
    conn.query_row(
        "SELECT id, team_id, name, role, role_prompt, is_lead, tool_id, launch_mode,
                model, permission_profile, session_id, worktree_path, shared_directory,
                status, transport_mode, auto_wake_count, tokens_used, estimated_cost_usd,
                last_active_at, created_at, updated_at
         FROM agent_team_members WHERE id = ?1",
        [member_id],
        map_member_row,
    )
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| "团队成员不存在".to_owned())?
}

fn list_members_conn(conn: &Connection, team_id: &str) -> Result<Vec<TeamMemberRecord>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, team_id, name, role, role_prompt, is_lead, tool_id, launch_mode,
                    model, permission_profile, session_id, worktree_path, shared_directory,
                    status, transport_mode, auto_wake_count, tokens_used, estimated_cost_usd,
                    last_active_at, created_at, updated_at
             FROM agent_team_members
             WHERE team_id = ?1
             ORDER BY is_lead DESC, created_at ASC",
        )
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

fn load_task_conn(conn: &Connection, task_id: &str) -> Result<TeamTaskRecord, String> {
    let mut task = conn
        .query_row(
            "SELECT id, team_id, title, goal, status, priority, assigned_member_id,
                    claimed_by_member_id, owned_paths_json, acceptance_criteria_json,
                    verification_gate_json, upstream_summary, result_summary,
                    last_gate_diagnostic, status_reason, auto_rounds, gate_retries,
                    max_retries, created_at, updated_at, started_at, completed_at
             FROM agent_team_tasks WHERE id = ?1",
            [task_id],
            map_task_row,
        )
        .optional()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "任务不存在".to_owned())??;

    let mut stmt = conn
        .prepare("SELECT depends_on_task_id FROM agent_team_task_deps WHERE task_id = ?1 ORDER BY depends_on_task_id")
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
        .prepare(
            "SELECT id, team_id, title, goal, status, priority, assigned_member_id,
                    claimed_by_member_id, owned_paths_json, acceptance_criteria_json,
                    verification_gate_json, upstream_summary, result_summary,
                    last_gate_diagnostic, status_reason, auto_rounds, gate_retries,
                    max_retries, created_at, updated_at, started_at, completed_at
             FROM agent_team_tasks
             WHERE team_id = ?1
             ORDER BY priority DESC, created_at ASC, id ASC",
        )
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

fn map_task_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Result<TeamTaskRecord, String>> {
    let status_raw: String = row.get(4)?;
    let owned_raw: String = row.get(8)?;
    let criteria_raw: String = row.get(9)?;
    let gate_raw: Option<String> = row.get(10)?;
    let record = (|| {
        let owned_paths: Vec<String> = serde_json::from_str(&owned_raw).unwrap_or_default();
        let acceptance_criteria: Vec<String> = serde_json::from_str(&criteria_raw).unwrap_or_default();
        let verification_gate: Option<VerificationGate> = gate_raw
            .as_deref()
            .map(serde_json::from_str)
            .transpose()
            .map_err(|e| format!("任务验证门禁数据无效：{e}"))?;
        Ok(TeamTaskRecord {
            id: row.get(0).map_err(|e| e.to_string())?,
            team_id: row.get(1).map_err(|e| e.to_string())?,
            title: row.get(2).map_err(|e| e.to_string())?,
            goal: row.get(3).map_err(|e| e.to_string())?,
            status: TaskStatus::parse(&status_raw)?,
            priority: row.get(5).map_err(|e| e.to_string())?,
            assigned_member_id: row.get(6).map_err(|e| e.to_string())?,
            claimed_by_member_id: row.get(7).map_err(|e| e.to_string())?,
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
    let limit = limit.clamp(1, 500) as i64;
    db.with_read_connection(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT id, team_id, from_member_id, to_member_id, task_id, kind,
                        subject, body, delivery_state, read_at, created_at
                 FROM (
                   SELECT id, team_id, from_member_id, to_member_id, task_id, kind,
                          subject, body, delivery_state, read_at, created_at
                   FROM agent_team_mailbox
                   WHERE team_id = ?1
                   ORDER BY created_at DESC, id DESC
                   LIMIT ?2
                 )
                 ORDER BY created_at ASC, id ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![team_id, limit], map_mailbox_row)
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| e.to_string())??);
        }
        Ok(out)
    })
}

pub fn get_team_detail(db: &Database, team_id: &str) -> Result<TeamDetail, String> {
    db.with_read_connection(|conn| {
        let team = load_team_conn(conn, team_id)?;
        let members = list_members_conn(conn, team_id)?;
        let tasks = list_tasks_conn(conn, team_id)?;
        let active_leases = list_active_leases_conn(conn, team_id)?;
        let mut stmt = conn
            .prepare(
                "SELECT id, team_id, from_member_id, to_member_id, task_id, kind,
                        subject, body, delivery_state, read_at, created_at
                 FROM (
                   SELECT id, team_id, from_member_id, to_member_id, task_id, kind,
                          subject, body, delivery_state, read_at, created_at
                   FROM agent_team_mailbox
                   WHERE team_id = ?1
                   ORDER BY created_at DESC, id DESC
                   LIMIT 200
                 )
                 ORDER BY created_at ASC, id ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([team_id], map_mailbox_row)
            .map_err(|e| e.to_string())?;
        let mut mailbox = Vec::new();
        for row in rows {
            mailbox.push(row.map_err(|e| e.to_string())??);
        }

        let total_tokens: u64 = members.iter().map(|m| m.tokens_used).sum();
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
            completed_tasks: tasks.iter().filter(|t| t.status == TaskStatus::Completed).count(),
            failed_tasks: tasks.iter().filter(|t| t.status == TaskStatus::Failed).count(),
            active_leases: active_leases.len(),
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
        let changed = tx
            .execute(
                "UPDATE agent_teams SET status = ?1, pause_reason = ?2, updated_at = ?3 WHERE id = ?4",
                params![status.as_str(), pause_reason, now, team_id],
            )
            .map_err(|e| e.to_string())?;
        if changed == 0 {
            return Err("团队不存在".into());
        }
        if matches!(status, TeamStatus::Disbanded | TeamStatus::Failed) {
            tx.execute(
                "UPDATE agent_team_leases SET active = 0, released_at = ?1 WHERE team_id = ?2 AND active = 1",
                params![now, team_id],
            )
            .map_err(|e| e.to_string())?;
            tx.execute(
                "UPDATE agent_team_members SET status = 'stopped', updated_at = ?1 WHERE team_id = ?2 AND status <> 'stopped'",
                params![now, team_id],
            )
            .map_err(|e| e.to_string())?;
        } else if status == TeamStatus::Paused {
            tx.execute(
                "UPDATE agent_team_members SET status = 'paused', updated_at = ?1 WHERE team_id = ?2 AND status IN ('idle', 'busy')",
                params![now, team_id],
            )
            .map_err(|e| e.to_string())?;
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
        let team = load_team_conn(conn, team_id)?;
        let member = load_member_conn(conn, member_id)?;
        if member.team_id != team_id {
            return Err("成员不属于指定团队".into());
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
        conn.execute(
            "UPDATE agent_team_members
             SET session_id = ?1, transport_mode = ?2, status = ?3, worktree_path = ?4, last_active_at = ?5, updated_at = ?5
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
        Ok(())
    })?;
    get_member(db, member_id)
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
        let found: Option<(String, String)> = tx
            .query_row(
                "SELECT team_id, id FROM agent_team_members WHERE session_id = ?1",
                [session_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let Some((team_id, member_id)) = found else {
            return Ok(None);
        };
        tx.execute(
            "UPDATE agent_team_members SET status = 'stopped', session_id = NULL, updated_at = ?1 WHERE id = ?2",
            params![now, member_id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE agent_team_tasks
             SET status = 'paused', status_reason = '成员会话已断开，等待重试或重新指派', updated_at = ?1
             WHERE team_id = ?2 AND claimed_by_member_id = ?3 AND status IN ('in_progress', 'verifying')",
            params![now, team_id, member_id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE agent_team_leases SET active = 0, released_at = ?1 WHERE team_id = ?2 AND member_id = ?3 AND active = 1",
            params![now, team_id, member_id],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(Some((team_id, member_id)))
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
pub fn refresh_member_idle_if_waiting_approval(
    db: &Database,
    team_id: &str,
    member_id: &str,
) -> Result<bool, String> {
    let now = now_ms();
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let status: Option<String> = tx
            .query_row(
                "SELECT status FROM agent_team_members WHERE id = ?1 AND team_id = ?2",
                params![member_id, team_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if status.as_deref() != Some(MemberStatus::WaitingApproval.as_str()) {
            return Ok(false);
        }
        let active_tasks: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM agent_team_tasks
                 WHERE team_id = ?1 AND claimed_by_member_id = ?2 AND status IN ('in_progress', 'verifying')",
                params![team_id, member_id],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        let next_status = if active_tasks > 0 {
            MemberStatus::Busy
        } else {
            MemberStatus::Idle
        };
        tx.execute(
            "UPDATE agent_team_members SET status = ?1, last_active_at = ?2, updated_at = ?2 WHERE id = ?3 AND team_id = ?4",
            params![next_status.as_str(), now, member_id, team_id],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(true)
    })
}

/// Atomically claim the one-shot Lead kickoff flag when the team is active,
/// within budget, has zero tasks, and has not already kicked off the Lead.
/// Returns `true` only once so concurrent binds or idle notifications never double-fire.
pub fn try_claim_lead_kickoff(db: &Database, team_id: &str) -> Result<bool, String> {
    let now = now_ms();
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let mut team = load_team_conn(&tx, team_id)?;
        if team.status != TeamStatus::Active || team.lead_kickoff_sent() {
            return Ok(false);
        }
        if let Some(budget) = team.cost_budget_usd {
            if team.estimated_cost_usd >= budget {
                return Ok(false);
            }
        }
        let task_count: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM agent_team_tasks WHERE team_id = ?1",
                [team_id],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if task_count > 0 {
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
    if inputs.is_empty() {
        return Ok(Vec::new());
    }
    let now = now_ms();
    let created_ids = db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let team = load_team_conn(&tx, team_id)?;
        let ids = insert_tasks_batch_tx(&tx, team_id, team.max_gate_retries, inputs, now)?;
        tx.execute("UPDATE agent_teams SET updated_at = ?1 WHERE id = ?2", params![now, team_id])
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(ids)
    })?;

    db.with_read_connection(|conn| {
        let mut out = Vec::with_capacity(created_ids.len());
        for id in created_ids {
            out.push(load_task_conn(conn, &id)?);
        }
        Ok(out)
    })
}

fn insert_tasks_batch_tx(
    tx: &Connection,
    team_id: &str,
    default_max_retries: u32,
    inputs: &[CreateTeamTaskInput],
    now: i64,
) -> Result<Vec<String>, String> {
    // Load existing task IDs, statuses, and edges for this team.
    let mut existing_statuses: HashMap<String, TaskStatus> = HashMap::new();
    {
        let mut stmt = tx
            .prepare("SELECT id, status FROM agent_team_tasks WHERE team_id = ?1")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([team_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (id, raw) = row.map_err(|e| e.to_string())?;
            existing_statuses.insert(id, TaskStatus::parse(&raw)?);
        }
    }

    let mut existing_edges: Vec<(String, String)> = Vec::new();
    {
        let mut stmt = tx
            .prepare("SELECT task_id, depends_on_task_id FROM agent_team_task_deps WHERE team_id = ?1")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([team_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?;
        for row in rows {
            existing_edges.push(row.map_err(|e| e.to_string())?);
        }
    }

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
    let mut valid_task_ids: HashSet<String> = existing_statuses.keys().cloned().collect();
    for item in inputs {
        let id = Uuid::new_v4().to_string();
        if let Some(key) = item.client_key.as_deref().map(str::trim).filter(|k| !k.is_empty()) {
            if key_to_id.insert(key.to_owned(), id.clone()).is_some() {
                return Err(format!("任务批次内存在重复的 clientKey：{key}"));
            }
        }
        valid_task_ids.insert(id.clone());
        allocated.push(id);
    }

    let (workspace_dir, allowed_roots) = team_allowed_roots_conn(tx, team_id)?;

    let mut proposed_edges: Vec<(String, String)> = Vec::new();
    let mut prepared = Vec::with_capacity(inputs.len());
    for (idx, item) in inputs.iter().enumerate() {
        let title = clean_text(&item.title, 240);
        if title.is_empty() {
            return Err("任务标题不能为空".into());
        }
        let goal = clean_text(&item.goal, 4096);
        let owned_paths = dag::sanitize_owned_paths(&item.owned_paths)?;
        if let Some(gate) = &item.verification_gate {
            gate.validate()?;
            match gate {
                VerificationGate::Reviewer { reviewer_member_id, .. } => {
                    if !valid_members.contains(reviewer_member_id) {
                        return Err(format!("Reviewer 成员不存在于当前团队：{reviewer_member_id}"));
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

        let task_id = &allocated[idx];
        let mut resolved_deps = Vec::new();
        for raw_dep in &item.depends_on {
            let trimmed = raw_dep.trim();
            if trimmed.is_empty() {
                continue;
            }
            let dep_id = key_to_id.get(trimmed).cloned().unwrap_or_else(|| trimmed.to_owned());
            if !resolved_deps.contains(&dep_id) {
                proposed_edges.push((task_id.clone(), dep_id.clone()));
                resolved_deps.push(dep_id);
            }
        }

        let criteria: Vec<String> = item
            .acceptance_criteria
            .iter()
            .map(|c| clean_text(c, 512))
            .filter(|c| !c.is_empty())
            .take(32)
            .collect();

        prepared.push((
            task_id.clone(),
            title,
            goal,
            item.priority,
            assigned,
            owned_paths,
            criteria,
            item.verification_gate.clone(),
            item.max_retries.unwrap_or(default_max_retries).min(20),
            resolved_deps,
        ));
    }

    // Validate acyclicity across existing + newly proposed edges BEFORE any write.
    dag::validate_dag_edges(&existing_edges, &proposed_edges, &valid_task_ids)?;

    // Insert tasks with initial readiness computed from dependency statuses.
    for (task_id, title, goal, priority, assigned, owned_paths, criteria, gate, max_retries, deps) in
        &prepared
    {
        let dep_statuses: Vec<TaskStatus> = deps
            .iter()
            .map(|dep_id| existing_statuses.get(dep_id).copied().unwrap_or(TaskStatus::Pending))
            .collect();
        let initial_status = dag::resolve_task_readiness(TaskStatus::Pending, &dep_statuses);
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

        tx.execute(
            "INSERT INTO agent_team_tasks(
                id, team_id, title, goal, status, priority, assigned_member_id,
                owned_paths_json, acceptance_criteria_json, verification_gate_json,
                upstream_summary, max_retries, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13)",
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

    for (task_id, dep_id) in &proposed_edges {
        tx.execute(
            "INSERT OR IGNORE INTO agent_team_task_deps(team_id, task_id, depends_on_task_id) VALUES (?1, ?2, ?3)",
            params![team_id, task_id, dep_id],
        )
        .map_err(|e| format!("写入任务依赖边失败：{e}"))?;
    }

    Ok(allocated)
}

pub fn update_task(
    db: &Database,
    team_id: &str,
    task_id: &str,
    patch: UpdateTeamTaskInput,
) -> Result<TeamTaskRecord, String> {
    let now = now_ms();
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let existing = load_task_conn(&tx, task_id)?;
        if existing.team_id != team_id {
            return Err("任务不属于指定团队".into());
        }
        let next_title = patch
            .title
            .as_deref()
            .map(|t| clean_text(t, 240))
            .unwrap_or_else(|| existing.title.clone());
        if next_title.is_empty() {
            return Err("任务标题不能为空".into());
        }
        let next_goal = patch
            .goal
            .as_deref()
            .map(|g| clean_text(g, 4096))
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
            Some(list) => list
                .into_iter()
                .map(|c| clean_text(&c, 512))
                .filter(|c| !c.is_empty())
                .take(32)
                .collect(),
            None => existing.acceptance_criteria.clone(),
        };
        let next_gate = match patch.verification_gate {
            Some(gate) => {
                if let Some(g) = &gate {
                    g.validate()?;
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
                                    "Reviewer 成员不存在于当前团队：{reviewer_member_id}"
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
        let next_max_retries = patch.max_retries.unwrap_or(existing.max_retries).min(20);

        let mut next_status = existing.status;
        let mut next_upstream = existing.upstream_summary.clone();

        if let Some(new_deps) = patch.depends_on {
            // Re-validate DAG with all OTHER edges + this task's updated edges.
            let mut valid_task_ids: HashSet<String> = HashSet::new();
            let mut statuses: HashMap<String, TaskStatus> = HashMap::new();
            {
                let mut stmt = tx
                    .prepare("SELECT id, status FROM agent_team_tasks WHERE team_id = ?1")
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map([team_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                    .map_err(|e| e.to_string())?;
                for row in rows {
                    let (id, s) = row.map_err(|e| e.to_string())?;
                    valid_task_ids.insert(id.clone());
                    statuses.insert(id, TaskStatus::parse(&s)?);
                }
            }
            let mut other_edges: Vec<(String, String)> = Vec::new();
            {
                let mut stmt = tx
                    .prepare(
                        "SELECT task_id, depends_on_task_id FROM agent_team_task_deps
                         WHERE team_id = ?1 AND task_id <> ?2",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map(params![team_id, task_id], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                    })
                    .map_err(|e| e.to_string())?;
                for row in rows {
                    other_edges.push(row.map_err(|e| e.to_string())?);
                }
            }
            let mut clean_deps = Vec::new();
            let mut proposed = Vec::new();
            for dep in new_deps {
                let d = dep.trim().to_owned();
                if !d.is_empty() && !clean_deps.contains(&d) {
                    proposed.push((task_id.to_owned(), d.clone()));
                    clean_deps.push(d);
                }
            }
            dag::validate_dag_edges(&other_edges, &proposed, &valid_task_ids)?;

            tx.execute(
                "DELETE FROM agent_team_task_deps WHERE team_id = ?1 AND task_id = ?2",
                params![team_id, task_id],
            )
            .map_err(|e| e.to_string())?;
            for dep_id in &clean_deps {
                tx.execute(
                    "INSERT INTO agent_team_task_deps(team_id, task_id, depends_on_task_id) VALUES (?1, ?2, ?3)",
                    params![team_id, task_id, dep_id],
                )
                .map_err(|e| e.to_string())?;
            }

            if matches!(existing.status, TaskStatus::Pending | TaskStatus::Blocked | TaskStatus::Ready) {
                let dep_statuses: Vec<TaskStatus> = clean_deps
                    .iter()
                    .map(|id| statuses.get(id).copied().unwrap_or(TaskStatus::Pending))
                    .collect();
                next_status = dag::resolve_task_readiness(TaskStatus::Blocked, &dep_statuses);
                if next_status == TaskStatus::Ready {
                    next_upstream = compile_upstream_summary_conn(&tx, &clean_deps)?;
                }
            }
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
                 upstream_summary = ?9, max_retries = ?10, updated_at = ?11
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
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    })?;
    db.with_read_connection(|conn| load_task_conn(conn, task_id))
}

fn compile_upstream_summary_conn(conn: &Connection, dep_ids: &[String]) -> Result<String, String> {
    if dep_ids.is_empty() {
        return Ok(String::new());
    }
    let mut items: Vec<(String, String, String)> = Vec::new();
    for dep_id in dep_ids {
        if let Some(row) = conn
            .query_row(
                "SELECT id, title, result_summary FROM agent_team_tasks WHERE id = ?1 AND status = 'completed'",
                [dep_id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?
        {
            items.push(row);
        }
    }
    let refs: Vec<(&str, &str, &str)> = items
        .iter()
        .map(|(id, title, summary)| (id.as_str(), title.as_str(), summary.as_str()))
        .collect();
    Ok(dag::build_upstream_summary(&refs))
}

pub fn list_ready_tasks(db: &Database, team_id: &str) -> Result<Vec<TeamTaskRecord>, String> {
    let tasks = db.with_read_connection(|conn| list_tasks_conn(conn, team_id))?;
    Ok(tasks
        .into_iter()
        .filter(|task| task.status == TaskStatus::Ready && task.claimed_by_member_id.is_none())
        .collect())
}

pub fn get_task(db: &Database, task_id: &str) -> Result<TeamTaskRecord, String> {
    db.with_read_connection(|conn| load_task_conn(conn, task_id))
}

fn effective_member_worktree(team: &TeamRecord, member: &TeamMemberRecord) -> String {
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
    let now = now_ms();
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("无法开启原子认领事务：{e}"))?;

        let team = load_team_conn(&tx, team_id)?;
        if team.status != TeamStatus::Active {
            return Ok(ClaimOutcome::TeamNotActive { status: team.status });
        }

        if let Some(budget) = team.cost_budget_usd {
            if team.estimated_cost_usd >= budget {
                let reason = format!(
                    "团队估算费用（${:.2}）已达软上限（${:.2}），已暂停自动派发等待人工确认",
                    team.estimated_cost_usd, budget
                );
                tx.execute(
                    "UPDATE agent_teams SET status = 'waiting_human', pause_reason = ?1, updated_at = ?2 WHERE id = ?3",
                    params![reason, now, team_id],
                )
                .map_err(|e| e.to_string())?;
                tx.commit().map_err(|e| e.to_string())?;
                return Ok(ClaimOutcome::CircuitBreaker { reason });
            }
        }

        let member = load_member_conn(&tx, member_id)?;
        if member.team_id != team_id {
            return Err("成员不属于当前团队".into());
        }
        if matches!(
            member.status,
            MemberStatus::Stopped | MemberStatus::Failed | MemberStatus::WaitingApproval | MemberStatus::Paused
        ) {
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
            let reason = format!(
                "路径租约冲突（{} 与任务 {} 的 {} 重叠）；请拆分为独立 worktree 或添加依赖边",
                conflicts[0].requested_pattern,
                conflicts[0].existing_task_id,
                conflicts[0].existing_pattern
            );
            tx.execute(
                "UPDATE agent_team_tasks SET status_reason = ?1, updated_at = ?2 WHERE id = ?3",
                params![reason, now, task_id],
            )
            .map_err(|e| e.to_string())?;
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(ClaimOutcome::LeaseConflict { conflicts });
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
                     started_at = COALESCE(started_at, ?3),
                     updated_at = ?3
                 WHERE id = ?4
                   AND team_id = ?5
                   AND status = 'ready'
                   AND claimed_by_member_id IS NULL",
                params![member_id, upstream_summary, now, task_id, team_id],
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

/// Transition a task to `verifying` before executing its command or Reviewer gate.
pub fn mark_task_verifying(
    db: &Database,
    team_id: &str,
    task_id: &str,
    result_summary: &str,
) -> Result<TeamTaskRecord, String> {
    let now = now_ms();
    let summary = clean_text(result_summary, 4096);
    db.with_connection(|conn| {
        let changed = conn
            .execute(
                "UPDATE agent_team_tasks
                 SET status = 'verifying', result_summary = ?1, status_reason = NULL, updated_at = ?2
                 WHERE id = ?3 AND team_id = ?4 AND status = 'in_progress'",
                params![summary, now, task_id, team_id],
            )
            .map_err(|e| e.to_string())?;
        if changed == 0 {
            return Err("仅进行中的任务可以进入验证门禁".into());
        }
        Ok(())
    })?;
    get_task(db, task_id)
}

/// Complete a task, release all its active leases, update its claiming member to `idle`
/// (if they have no other active tasks), and unlock any downstream tasks whose
/// dependencies are now all `completed`.
pub fn finalize_task_completed(
    db: &Database,
    team_id: &str,
    task_id: &str,
    result_summary: Option<&str>,
    status_reason: Option<&str>,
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
        tx.execute("UPDATE agent_teams SET updated_at = ?1 WHERE id = ?2", params![now, team_id])
            .map_err(|e| e.to_string())?;
        let completed = load_task_conn(&tx, task_id)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok((completed, unlocked))
    })
}

/// Handle verification gate failure: increments retry counters, either returning
/// the task to `in_progress` for bounded self-repair or escalating to `waiting_human`
/// (and releasing leases) when retries are exhausted.
pub fn record_gate_failure(
    db: &Database,
    team_id: &str,
    task_id: &str,
    diagnostic: &str,
) -> Result<(TeamTaskRecord, bool), String> {
    let now = now_ms();
    let clean_diag = clean_text(diagnostic, 4096);
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let team = load_team_conn(&tx, team_id)?;
        let task = load_task_conn(&tx, task_id)?;
        if task.team_id != team_id {
            return Err("任务不属于当前团队".into());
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
                    "验证门禁重试超过上限，已转人工处理"
                },
            )
        } else {
            (TaskStatus::InProgress, "验证门禁未通过，已回传失败诊断等待自修复")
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

        if escalated {
            release_task_leases_tx(&tx, task_id, now)?;
            if let Some(member_id) = &task.claimed_by_member_id {
                refresh_member_idle_tx(&tx, team_id, member_id, now)?;
            }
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
                "SELECT d.depends_on_task_id, t.status
                 FROM agent_team_task_deps d
                 JOIN agent_team_tasks t ON t.id = d.depends_on_task_id
                 WHERE d.task_id = ?1
                 ORDER BY d.depends_on_task_id",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([task_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (dep_id, status_raw) = row.map_err(|e| e.to_string())?;
            dep_ids.push(dep_id);
            dep_statuses.push(TaskStatus::parse(&status_raw)?);
        }
    }
    let resolved = dag::resolve_task_readiness(TaskStatus::Blocked, &dep_statuses);
    let upstream_summary = if resolved == TaskStatus::Ready && !dep_ids.is_empty() {
        compile_upstream_summary_conn(tx, &dep_ids)?
    } else {
        String::new()
    };
    Ok((resolved, upstream_summary))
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

        let next_assigned = match reassign_member_id {
            Some(opt) => opt.map(str::trim).filter(|s| !s.is_empty()).map(ToOwned::to_owned),
            None => task.assigned_member_id.clone(),
        };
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
                 updated_at = ?8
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
        if matches!(task.status, TaskStatus::Completed | TaskStatus::Cancelled) {
            return Err("已完成或已取消的任务不可直接改派，请先重试或新建任务".into());
        }

        let next_assigned = member_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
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
                     updated_at = ?4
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
                     updated_at = ?4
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

fn release_task_leases_tx(tx: &Connection, task_id: &str, now: i64) -> Result<(), String> {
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
        let mut stmt = tx
            .prepare(
                "SELECT d.task_id
                 FROM agent_team_task_deps d
                 JOIN agent_team_tasks t ON t.id = d.task_id
                 WHERE d.team_id = ?1 AND d.depends_on_task_id = ?2
                   AND t.status IN ('pending', 'blocked')",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![team_id, completed_task_id], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        for row in rows {
            candidate_ids.push(row.map_err(|e| e.to_string())?);
        }
    }

    let mut unlocked = Vec::new();
    for candidate_id in candidate_ids {
        let mut dep_ids = Vec::new();
        let mut dep_statuses = Vec::new();
        {
            let mut stmt = tx
                .prepare(
                    "SELECT d.depends_on_task_id, t.status
                     FROM agent_team_task_deps d
                     JOIN agent_team_tasks t ON t.id = d.depends_on_task_id
                     WHERE d.task_id = ?1
                     ORDER BY d.depends_on_task_id",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([&candidate_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .map_err(|e| e.to_string())?;
            for row in rows {
                let (dep_id, status_raw) = row.map_err(|e| e.to_string())?;
                dep_ids.push(dep_id);
                dep_statuses.push(TaskStatus::parse(&status_raw)?);
            }
        }
        if dag::resolve_task_readiness(TaskStatus::Blocked, &dep_statuses) == TaskStatus::Ready {
            let upstream_summary = compile_upstream_summary_conn(tx, &dep_ids)?;
            tx.execute(
                "UPDATE agent_team_tasks
                 SET status = 'ready', upstream_summary = ?1, status_reason = NULL, updated_at = ?2
                 WHERE id = ?3 AND status IN ('pending', 'blocked')",
                params![upstream_summary, now, candidate_id],
            )
            .map_err(|e| e.to_string())?;
            unlocked.push(load_task_conn(tx, &candidate_id)?);
        }
    }
    Ok(unlocked)
}

pub struct InsertMailboxParams<'a> {
    pub team_id: &'a str,
    pub from_member_id: Option<&'a str>,
    pub to_member_id: Option<&'a str>,
    pub task_id: Option<&'a str>,
    pub kind: MailboxKind,
    pub subject: &'a str,
    pub body: &'a str,
    pub delivery_state: DeliveryState,
}

pub fn insert_mailbox(db: &Database, p: InsertMailboxParams<'_>) -> Result<TeamMailboxRecord, String> {
    if p.body.len() > MAX_MAILBOX_BODY_BYTES {
        return Err(format!(
            "单条 Mailbox 消息体不能超过 {MAX_MAILBOX_BODY_BYTES} 字节（当前 {} 字节）",
            p.body.len()
        ));
    }
    if p.body.trim().is_empty() {
        return Err("Mailbox 消息正文不能为空".into());
    }
    let subject = clean_text(p.subject, 240);
    let id = Uuid::new_v4().to_string();
    let now = now_ms();

    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO agent_team_mailbox(
                id, team_id, from_member_id, to_member_id, task_id, kind,
                subject, body, delivery_state, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                id,
                p.team_id,
                p.from_member_id,
                p.to_member_id,
                p.task_id,
                p.kind.as_str(),
                subject,
                p.body,
                p.delivery_state.as_str(),
                now,
            ],
        )
        .map_err(|e| format!("写入 Mailbox 消息失败：{e}"))?;
        tx.execute(
            "UPDATE agent_teams SET mailbox_count = mailbox_count + 1, updated_at = ?1 WHERE id = ?2",
            params![now, p.team_id],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    })?;

    Ok(TeamMailboxRecord {
        id,
        team_id: p.team_id.to_owned(),
        from_member_id: p.from_member_id.map(ToOwned::to_owned),
        to_member_id: p.to_member_id.map(ToOwned::to_owned),
        task_id: p.task_id.map(ToOwned::to_owned),
        kind: p.kind,
        subject,
        body: p.body.to_owned(),
        delivery_state: p.delivery_state,
        read_at: None,
        created_at: now,
    })
}

pub fn update_mailbox_delivery(
    db: &Database,
    message_id: &str,
    state: DeliveryState,
) -> Result<(), String> {
    db.with_connection(|conn| {
        conn.execute(
            "UPDATE agent_team_mailbox SET delivery_state = ?1 WHERE id = ?2",
            params![state.as_str(), message_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    })
}

pub fn read_inbox(
    db: &Database,
    team_id: &str,
    member_id: &str,
    include_read: bool,
    mark_read: bool,
) -> Result<Vec<TeamMailboxRecord>, String> {
    let now = now_ms();
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let sql = if include_read {
            "SELECT id, team_id, from_member_id, to_member_id, task_id, kind,
                    subject, body, delivery_state, read_at, created_at
             FROM agent_team_mailbox
             WHERE team_id = ?1
               AND (to_member_id = ?2 OR (to_member_id IS NULL AND kind = 'broadcast' AND COALESCE(from_member_id, '') <> ?2))
             ORDER BY created_at ASC, id ASC
             LIMIT 100"
        } else {
            "SELECT id, team_id, from_member_id, to_member_id, task_id, kind,
                    subject, body, delivery_state, read_at, created_at
             FROM agent_team_mailbox
             WHERE team_id = ?1
               AND delivery_state <> 'read'
               AND (to_member_id = ?2 OR (to_member_id IS NULL AND kind = 'broadcast' AND COALESCE(from_member_id, '') <> ?2))
             ORDER BY created_at ASC, id ASC
             LIMIT 100"
        };
        let mut messages = Vec::new();
        {
            let mut stmt = tx.prepare(sql).map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![team_id, member_id], map_mailbox_row)
                .map_err(|e| e.to_string())?;
            for row in rows {
                messages.push(row.map_err(|e| e.to_string())??);
            }
        }
        if mark_read {
            for msg in &mut messages {
                if msg.to_member_id.as_deref() == Some(member_id) && msg.delivery_state != DeliveryState::Read {
                    tx.execute(
                        "UPDATE agent_team_mailbox SET delivery_state = 'read', read_at = ?1 WHERE id = ?2",
                        params![now, msg.id],
                    )
                    .map_err(|e| e.to_string())?;
                    msg.delivery_state = DeliveryState::Read;
                    msg.read_at = Some(now);
                }
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(messages)
    })
}

pub fn record_auto_wake(
    db: &Database,
    team_id: &str,
    member_id: &str,
    task_id: Option<&str>,
) -> Result<(u64, Option<u32>), String> {
    let now = now_ms();
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE agent_teams SET auto_wake_count = auto_wake_count + 1, updated_at = ?1 WHERE id = ?2",
            params![now, team_id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE agent_team_members SET auto_wake_count = auto_wake_count + 1, last_active_at = ?1, updated_at = ?1 WHERE id = ?2 AND team_id = ?3",
            params![now, member_id, team_id],
        )
        .map_err(|e| e.to_string())?;
        let task_rounds = if let Some(tid) = task_id {
            tx.execute(
                "UPDATE agent_team_tasks SET auto_rounds = auto_rounds + 1, updated_at = ?1 WHERE id = ?2 AND team_id = ?3",
                params![now, tid, team_id],
            )
            .map_err(|e| e.to_string())?;
            tx.query_row(
                "SELECT auto_rounds FROM agent_team_tasks WHERE id = ?1 AND team_id = ?2",
                params![tid, team_id],
                |r| r.get::<_, i64>(0).map(|v| v.max(0) as u32),
            )
            .optional()
            .map_err(|e| e.to_string())?
        } else {
            None
        };
        let team_wakes: u64 = tx
            .query_row(
                "SELECT auto_wake_count FROM agent_teams WHERE id = ?1",
                [team_id],
                |r| r.get::<_, i64>(0).map(|v| v.max(0) as u64),
            )
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok((team_wakes, task_rounds))
    })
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
    let delta_cost = if delta_cost_usd.is_finite() && delta_cost_usd > 0.0 {
        delta_cost_usd
    } else {
        0.0
    };
    let now = now_ms();
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE agent_team_members
             SET tokens_used = tokens_used + ?1,
                 estimated_cost_usd = estimated_cost_usd + ?2,
                 last_active_at = ?3,
                 updated_at = ?3
             WHERE id = ?4 AND team_id = ?5",
            params![delta_tokens as i64, delta_cost, now, member_id, team_id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE agent_teams
             SET estimated_cost_usd = estimated_cost_usd + ?1, updated_at = ?2
             WHERE id = ?3",
            params![delta_cost, now, team_id],
        )
        .map_err(|e| e.to_string())?;
        let team = load_team_conn(&tx, team_id)?;
        let tripped = if team.status == TeamStatus::Active {
            if let Some(budget) = team.cost_budget_usd {
                if team.estimated_cost_usd >= budget {
                    let reason = format!(
                        "团队估算费用（${:.2}）达到软上限（${:.2}），已暂停自动派发",
                        team.estimated_cost_usd, budget
                    );
                    tx.execute(
                        "UPDATE agent_teams SET status = 'waiting_human', pause_reason = ?1, updated_at = ?2 WHERE id = ?3",
                        params![reason, now, team_id],
                    )
                    .map_err(|e| e.to_string())?;
                    true
                } else {
                    false
                }
            } else {
                false
            }
        } else {
            false
        };
        tx.commit().map_err(|e| e.to_string())?;
        Ok(tripped)
    })
}

/// Startup recovery: convert any leftover `in_progress` or `verifying` tasks from
/// a previous process run into `paused`, release all stale active leases, and
/// mark leftover `busy` / `waiting_approval` members as `paused` with cleared
/// session handles. Teams, DAG tasks, and Mailbox history remain fully intact.
pub fn recover_on_startup(db: &Database) -> Result<StartupRecoveryReport, String> {
    let now = now_ms();
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("无法开启团队启动恢复事务：{e}"))?;
        let paused_tasks = tx
            .execute(
                "UPDATE agent_team_tasks
                 SET status = 'paused',
                     status_reason = '应用重启后自动暂停，等待恢复或重新指派',
                     updated_at = ?1
                 WHERE status IN ('in_progress', 'verifying')",
                [now],
            )
            .map_err(|e| e.to_string())?;

        let released_leases = tx
            .execute(
                "UPDATE agent_team_leases
                 SET active = 0, released_at = ?1
                 WHERE active = 1",
                [now],
            )
            .map_err(|e| e.to_string())?;

        let paused_members = tx
            .execute(
                "UPDATE agent_team_members
                 SET status = 'paused',
                     session_id = NULL,
                     updated_at = ?1
                 WHERE status IN ('busy', 'waiting_approval') OR session_id IS NOT NULL",
                [now],
            )
            .map_err(|e| e.to_string())?;

        tx.commit().map_err(|e| e.to_string())?;
        Ok(StartupRecoveryReport {
            paused_tasks,
            released_leases,
            paused_members,
        })
    })
}
