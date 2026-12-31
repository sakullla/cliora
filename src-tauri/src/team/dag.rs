//! Pure DAG, task contract, and path-scope lease logic for Agent Teams.
//!
//! This module contains no SQLite, filesystem, or IPC I/O so every invariant
//! (cycle rejection, readiness transition, compact upstream summary, and
//! path-lease overlap detection) can be tested exhaustively in isolation.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

/// Maximum UTF-8 byte length of one Mailbox message body (matches SQLite CHECK).
pub const MAX_MAILBOX_BODY_BYTES: usize = 8192;
/// Maximum UTF-8 byte length of one compiled upstream summary attached to a task.
pub const MAX_UPSTREAM_SUMMARY_BYTES: usize = 4096;
/// Maximum number of `owned_paths` entries allowed on a single task.
pub const MAX_OWNED_PATHS: usize = 64;

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TeamStatus {
    #[default]
    Active,
    Paused,
    WaitingHuman,
    Completed,
    Failed,
    Disbanded,
}

impl TeamStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Paused => "paused",
            Self::WaitingHuman => "waiting_human",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Disbanded => "disbanded",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "active" => Ok(Self::Active),
            "paused" => Ok(Self::Paused),
            "waiting_human" => Ok(Self::WaitingHuman),
            "completed" => Ok(Self::Completed),
            "failed" => Ok(Self::Failed),
            "disbanded" => Ok(Self::Disbanded),
            other => Err(format!("未知的团队状态：{other}")),
        }
    }

    pub fn is_live(self) -> bool {
        matches!(self, Self::Active | Self::Paused | Self::WaitingHuman)
    }
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MemberLaunchMode {
    #[default]
    Acp,
    Terminal,
}

impl MemberLaunchMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Acp => "acp",
            Self::Terminal => "terminal",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "acp" => Ok(Self::Acp),
            "terminal" => Ok(Self::Terminal),
            other => Err(format!("未知的成员启动模式：{other}")),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MemberStatus {
    #[default]
    Idle,
    Busy,
    WaitingApproval,
    Paused,
    Stopped,
    Failed,
}

impl MemberStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Busy => "busy",
            Self::WaitingApproval => "waiting_approval",
            Self::Paused => "paused",
            Self::Stopped => "stopped",
            Self::Failed => "failed",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "idle" => Ok(Self::Idle),
            "busy" => Ok(Self::Busy),
            "waiting_approval" => Ok(Self::WaitingApproval),
            "paused" => Ok(Self::Paused),
            "stopped" => Ok(Self::Stopped),
            "failed" => Ok(Self::Failed),
            other => Err(format!("未知的成员状态：{other}")),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TransportMode {
    #[default]
    Mcp,
    CliFallback,
}

impl TransportMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Mcp => "mcp",
            Self::CliFallback => "cli_fallback",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "mcp" => Ok(Self::Mcp),
            "cli_fallback" => Ok(Self::CliFallback),
            other => Err(format!("未知的协作传输通道：{other}")),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TaskStatus {
    #[default]
    Pending,
    Blocked,
    Ready,
    InProgress,
    Verifying,
    WaitingHuman,
    Paused,
    Completed,
    Failed,
    Cancelled,
}

impl TaskStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Blocked => "blocked",
            Self::Ready => "ready",
            Self::InProgress => "in_progress",
            Self::Verifying => "verifying",
            Self::WaitingHuman => "waiting_human",
            Self::Paused => "paused",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "pending" => Ok(Self::Pending),
            "blocked" => Ok(Self::Blocked),
            "ready" => Ok(Self::Ready),
            "in_progress" => Ok(Self::InProgress),
            "verifying" => Ok(Self::Verifying),
            "waiting_human" => Ok(Self::WaitingHuman),
            "paused" => Ok(Self::Paused),
            "completed" => Ok(Self::Completed),
            "failed" => Ok(Self::Failed),
            "cancelled" => Ok(Self::Cancelled),
            other => Err(format!("未知的任务状态：{other}")),
        }
    }

    pub fn is_active_execution(self) -> bool {
        matches!(self, Self::InProgress | Self::Verifying)
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Failed | Self::Cancelled)
    }
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MailboxKind {
    #[default]
    Direct,
    Broadcast,
    System,
    GateFeedback,
    Handoff,
}

impl MailboxKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Direct => "direct",
            Self::Broadcast => "broadcast",
            Self::System => "system",
            Self::GateFeedback => "gate_feedback",
            Self::Handoff => "handoff",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "direct" => Ok(Self::Direct),
            "broadcast" => Ok(Self::Broadcast),
            "system" => Ok(Self::System),
            "gate_feedback" => Ok(Self::GateFeedback),
            "handoff" => Ok(Self::Handoff),
            other => Err(format!("未知的邮箱消息类型：{other}")),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryState {
    #[default]
    Pending,
    Delivered,
    Deferred,
    Read,
}

impl DeliveryState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Delivered => "delivered",
            Self::Deferred => "deferred",
            Self::Read => "read",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "pending" => Ok(Self::Pending),
            "delivered" => Ok(Self::Delivered),
            "deferred" => Ok(Self::Deferred),
            "read" => Ok(Self::Read),
            other => Err(format!("未知的消息投递状态：{other}")),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum LeaseAccessMode {
    Read,
    #[default]
    Write,
}

impl LeaseAccessMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Write => "write",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "read" => Ok(Self::Read),
            "write" => Ok(Self::Write),
            other => Err(format!("未知的租约访问模式：{other}")),
        }
    }
}

/// Optional deterministic verification gate evaluated before a task transitions
/// from `verifying` to `completed`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum VerificationGate {
    Command {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none", rename = "timeoutSecs")]
        timeout_secs: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
    },
    Reviewer {
        #[serde(rename = "reviewerMemberId")]
        reviewer_member_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        instructions: Option<String>,
    },
}

impl VerificationGate {
    pub fn validate(&self) -> Result<(), String> {
        match self {
            Self::Command { command, timeout_secs, .. } => {
                if command.trim().is_empty() {
                    return Err("验证门禁命令不能为空".into());
                }
                if let Some(secs) = timeout_secs {
                    if *secs == 0 || *secs > 600 {
                        return Err("验证门禁超时需在 1 至 600 秒之间".into());
                    }
                }
                Ok(())
            }
            Self::Reviewer { reviewer_member_id, .. } => {
                if reviewer_member_id.trim().is_empty() {
                    return Err("Reviewer 验证门禁必须指定复核成员 ID".into());
                }
                Ok(())
            }
        }
    }
}

/// Compact structured task contract delivered to a claiming/executing member.
/// Carries only goal, owned_paths, acceptance_criteria, gate, and concise
/// upstream summaries—never full upstream chat transcripts.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TaskContract {
    pub task_id: String,
    pub title: String,
    pub goal: String,
    pub owned_paths: Vec<String>,
    pub acceptance_criteria: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verification_gate: Option<VerificationGate>,
    pub upstream_summary: String,
}

/// Build a bounded structured upstream summary from completed dependency tasks.
pub fn build_upstream_summary(completed_deps: &[(&str, &str, &str)]) -> String {
    if completed_deps.is_empty() {
        return String::new();
    }
    let mut out = String::new();
    for (task_id, title, summary) in completed_deps {
        let clean_summary = summary.trim();
        let entry = if clean_summary.is_empty() {
            format!("- [{task_id}] {title}（已完成）\n")
        } else {
            format!("- [{task_id}] {title}: {clean_summary}\n")
        };
        if out.len().saturating_add(entry.len()) > MAX_UPSTREAM_SUMMARY_BYTES {
            let remaining = MAX_UPSTREAM_SUMMARY_BYTES.saturating_sub(out.len()).saturating_sub(16);
            if remaining > 0 {
                let truncated = truncate_utf8(&entry, remaining);
                out.push_str(truncated);
                out.push_str("…(truncated)\n");
            }
            break;
        }
        out.push_str(&entry);
    }
    out.trim_end().to_owned()
}

pub fn truncate_utf8(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// Validate that adding `proposed_edges` (`(task_id, depends_on_task_id)`) to
/// `existing_edges` over `valid_task_ids` produces a valid acyclic DAG.
pub fn validate_dag_edges(
    existing_edges: &[(String, String)],
    proposed_edges: &[(String, String)],
    valid_task_ids: &HashSet<String>,
) -> Result<(), String> {
    let mut adjacency: HashMap<&str, Vec<&str>> = HashMap::new();
    for id in valid_task_ids {
        adjacency.entry(id.as_str()).or_default();
    }

    for (task_id, dep_id) in existing_edges.iter().chain(proposed_edges.iter()) {
        if task_id == dep_id {
            return Err(format!("任务依赖不能形成自环：{task_id} -> {dep_id}"));
        }
        if !valid_task_ids.contains(task_id) {
            return Err(format!("依赖边引用了不存在的任务：{task_id}"));
        }
        if !valid_task_ids.contains(dep_id) {
            return Err(format!("前置依赖任务不存在或不属于当前团队：{dep_id}"));
        }
        let deps = adjacency.entry(task_id.as_str()).or_default();
        if !deps.contains(&dep_id.as_str()) {
            deps.push(dep_id.as_str());
        }
    }

    // 3-color DFS: 0 = unvisited, 1 = visiting (on stack), 2 = visited.
    let mut color: HashMap<&str, u8> = HashMap::with_capacity(valid_task_ids.len());
    let mut stack_path: Vec<&str> = Vec::new();
    let mut nodes: Vec<&str> = valid_task_ids.iter().map(String::as_str).collect();
    nodes.sort_unstable();

    for node in nodes {
        if color.get(node).copied().unwrap_or(0) != 0 {
            continue;
        }
        if let Some(cycle) = dfs_find_cycle(node, &adjacency, &mut color, &mut stack_path) {
            return Err(format!("检测到循环依赖，已拒绝写入：{}", cycle.join(" -> ")));
        }
    }
    Ok(())
}

fn dfs_find_cycle<'a>(
    node: &'a str,
    adjacency: &HashMap<&'a str, Vec<&'a str>>,
    color: &mut HashMap<&'a str, u8>,
    path: &mut Vec<&'a str>,
) -> Option<Vec<String>> {
    color.insert(node, 1);
    path.push(node);
    if let Some(neighbors) = adjacency.get(node) {
        let mut sorted = neighbors.clone();
        sorted.sort_unstable();
        for &next in &sorted {
            match color.get(next).copied().unwrap_or(0) {
                1 => {
                    let start = path.iter().position(|entry| *entry == next).unwrap_or(0);
                    let mut cycle: Vec<String> = path[start..].iter().map(|s| (*s).to_owned()).collect();
                    cycle.push(next.to_owned());
                    return Some(cycle);
                }
                0 => {
                    if let Some(cycle) = dfs_find_cycle(next, adjacency, color, path) {
                        return Some(cycle);
                    }
                }
                _ => {}
            }
        }
    }
    path.pop();
    color.insert(node, 2);
    None
}

/// Resolve whether a `Pending` or `Blocked` task should transition to `Ready` or `Blocked`
/// given the statuses of all its upstream dependencies.
pub fn resolve_task_readiness(current: TaskStatus, dep_statuses: &[TaskStatus]) -> TaskStatus {
    match current {
        TaskStatus::Pending | TaskStatus::Blocked => {
            if dep_statuses.is_empty() || dep_statuses.iter().all(|s| *s == TaskStatus::Completed) {
                TaskStatus::Ready
            } else {
                TaskStatus::Blocked
            }
        }
        other => other,
    }
}

/// Validate and normalize declared `owned_paths` entries for a task.
pub fn sanitize_owned_paths(raw_paths: &[String]) -> Result<Vec<String>, String> {
    if raw_paths.len() > MAX_OWNED_PATHS {
        return Err(format!("单个任务最多声明 {MAX_OWNED_PATHS} 条 ownedPaths"));
    }
    let mut normalized = Vec::new();
    for raw in raw_paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let clean = normalize_scope_path(trimmed)?;
        if !normalized.contains(&clean) {
            normalized.push(clean);
        }
    }
    Ok(normalized)
}

/// Normalize a relative path/glob pattern used in `owned_paths` and leases.
/// Rejects parent traversal (`..`) segments.
pub fn normalize_scope_path(raw: &str) -> Result<String, String> {
    let replaced = raw.trim().replace('\\', "/");
    let mut segments: Vec<&str> = Vec::new();
    for part in replaced.split('/') {
        let seg = part.trim();
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(format!("ownedPaths 不允许包含上级目录穿越：{raw}"));
        }
        segments.push(seg);
    }
    if segments.is_empty() {
        Ok(".".to_owned())
    } else {
        Ok(segments.join("/"))
    }
}

/// Normalize a worktree / workspace root for lease equivalence comparisons.
pub fn normalize_worktree_root(raw: &str) -> String {
    let trimmed = raw.trim().replace('\\', "/");
    let trimmed = trimmed.trim_end_matches('/');
    #[cfg(windows)]
    let normalized = trimmed.to_ascii_lowercase();
    #[cfg(not(windows))]
    let normalized = trimmed.to_owned();
    if normalized.is_empty() {
        "/".to_owned()
    } else {
        normalized
    }
}

/// Parsed representation of a normalized scope path / glob pattern.
#[derive(Clone, Debug, PartialEq, Eq)]
struct PathScope {
    /// Concrete directory/file prefix segments before the first wildcard.
    prefix: Vec<String>,
    /// Optional single-level filename glob directly under `prefix` (e.g. `*.rs`).
    leaf_glob: Option<String>,
    /// True when the scope covers the entire subtree under `prefix` (directory or `**`).
    recursive: bool,
}

fn parse_path_scope(normalized: &str) -> PathScope {
    if normalized.is_empty() || normalized == "." || normalized == "**" || normalized == "*" {
        return PathScope {
            prefix: Vec::new(),
            leaf_glob: None,
            recursive: true,
        };
    }
    let parts: Vec<&str> = normalized.split('/').filter(|s| !s.is_empty() && *s != ".").collect();
    let mut prefix = Vec::new();
    for (idx, part) in parts.iter().enumerate() {
        if *part == "**" {
            return PathScope {
                prefix,
                leaf_glob: None,
                recursive: true,
            };
        }
        if part.contains('*') || part.contains('?') || part.contains('[') {
            let is_last = idx + 1 == parts.len();
            if is_last {
                return PathScope {
                    prefix,
                    leaf_glob: Some((*part).to_owned()),
                    recursive: false,
                };
            }
            return PathScope {
                prefix,
                leaf_glob: None,
                recursive: true,
            };
        }
        prefix.push((*part).to_owned());
    }
    // A plain path without wildcards may refer to either a file or a directory;
    // treating plain segments as matching themselves and any descendant under
    // `<path>/...` catches both `src/auth` vs `src/auth/login.rs` and exact file matches.
    PathScope {
        prefix,
        leaf_glob: None,
        recursive: false,
    }
}

fn glob_segment_matches(pattern: &str, text: &str) -> bool {
    glob::Pattern::new(pattern).is_ok_and(|compiled| compiled.matches(text))
}

fn leaf_globs_may_overlap(a: &str, b: &str) -> bool {
    if a == b || a == "*" || b == "*" {
        return true;
    }
    // Check extension-only patterns like `*.rs` vs `*.ts`.
    if let (Some(ext_a), Some(ext_b)) = (a.strip_prefix("*."), b.strip_prefix("*.")) {
        if !ext_a.contains('*') && !ext_b.contains('*') && !ext_a.contains('?') && !ext_b.contains('?') {
            return ext_a == ext_b;
        }
    }
    // Conservative fallback for complex glob pairs in the same directory.
    true
}

/// Returns `true` when two normalized path scopes could write to the same file
/// or overlapping directory subtree.
pub fn paths_overlap(raw_a: &str, raw_b: &str) -> bool {
    let Ok(norm_a) = normalize_scope_path(raw_a) else {
        return true;
    };
    let Ok(norm_b) = normalize_scope_path(raw_b) else {
        return true;
    };
    let a = parse_path_scope(&norm_a);
    let b = parse_path_scope(&norm_b);

    // Whole-tree root scope overlaps everything.
    if (a.prefix.is_empty() && a.recursive) || (b.prefix.is_empty() && b.recursive) {
        return true;
    }

    // Compare common prefix segments up to min length.
    let min_len = a.prefix.len().min(b.prefix.len());
    for idx in 0..min_len {
        if a.prefix[idx] != b.prefix[idx] {
            return false;
        }
    }

    // One prefix is a strict prefix of the other (or equal).
    if a.prefix.len() == b.prefix.len() {
        return match (&a.leaf_glob, &b.leaf_glob) {
            (None, None) => true,
            (Some(ga), Some(gb)) => leaf_globs_may_overlap(ga, gb),
            // One is a directory/recursive scope at this prefix, the other is a leaf glob inside it.
            (Some(_), None) | (None, Some(_)) => true,
        };
    }

    let (shorter, longer) = if a.prefix.len() < b.prefix.len() {
        (&a, &b)
    } else {
        (&b, &a)
    };

    if let Some(leaf_glob) = &shorter.leaf_glob {
        // Single-directory glob `dir/*.rs` only matches immediate children (depth + 1),
        // never nested subdirectories like `dir/sub/file.rs`.
        if longer.prefix.len() == shorter.prefix.len() + 1 && longer.leaf_glob.is_none() && !longer.recursive {
            return glob_segment_matches(leaf_glob, &longer.prefix[shorter.prefix.len()]);
        }
        return false;
    }

    // Shorter is either a recursive scope (`dir/**`) or a directory path (`dir`),
    // and longer is strictly underneath it (`dir/sub/...`).
    true
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ActiveLease {
    pub id: String,
    pub task_id: String,
    pub member_id: String,
    pub worktree_root: String,
    pub path_pattern: String,
    pub access_mode: LeaseAccessMode,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LeaseConflict {
    pub existing_lease_id: String,
    pub existing_task_id: String,
    pub existing_member_id: String,
    pub worktree_root: String,
    pub existing_pattern: String,
    pub requested_pattern: String,
    pub suggestion: String,
}

/// Detect conflicting active leases in the same worktree/workspace directory.
/// Tasks running in distinct `git_worktree` directories do NOT conflict.
pub fn detect_lease_conflicts(
    worktree_root: &str,
    requested_paths: &[String],
    requested_mode: LeaseAccessMode,
    active_leases: &[ActiveLease],
    exclude_task_id: Option<&str>,
) -> Vec<LeaseConflict> {
    if requested_paths.is_empty() || active_leases.is_empty() {
        return Vec::new();
    }
    let target_root = normalize_worktree_root(worktree_root);
    let mut conflicts = Vec::new();
    for lease in active_leases {
        if exclude_task_id.is_some_and(|id| id == lease.task_id) {
            continue;
        }
        if normalize_worktree_root(&lease.worktree_root) != target_root {
            continue;
        }
        if requested_mode == LeaseAccessMode::Read && lease.access_mode == LeaseAccessMode::Read {
            continue;
        }
        for requested in requested_paths {
            if paths_overlap(&lease.path_pattern, requested) {
                conflicts.push(LeaseConflict {
                    existing_lease_id: lease.id.clone(),
                    existing_task_id: lease.task_id.clone(),
                    existing_member_id: lease.member_id.clone(),
                    worktree_root: lease.worktree_root.clone(),
                    existing_pattern: lease.path_pattern.clone(),
                    requested_pattern: requested.clone(),
                    suggestion: "同目录写路径存在重叠：请为并发成员分配独立 git_worktree，或为相关任务添加前置依赖边".into(),
                });
            }
        }
    }
    conflicts
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set(items: &[&str]) -> HashSet<String> {
        items.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn dag_rejects_self_loop_and_direct_or_indirect_cycles() {
        let ids = set(&["t1", "t2", "t3"]);
        // Valid chain: t2 depends on t1, t3 depends on t2.
        assert!(validate_dag_edges(
            &[("t2".into(), "t1".into())],
            &[("t3".into(), "t2".into())],
            &ids,
        )
        .is_ok());

        // Self-loop rejected.
        let err = validate_dag_edges(&[], &[("t1".into(), "t1".into())], &ids).unwrap_err();
        assert!(err.contains("自环"));

        // Direct 2-cycle: t1 -> t2 -> t1 rejected.
        let err = validate_dag_edges(
            &[("t2".into(), "t1".into())],
            &[("t1".into(), "t2".into())],
            &ids,
        )
        .unwrap_err();
        assert!(err.contains("循环依赖"));

        // Indirect 3-cycle: t3 -> t2 -> t1 -> t3 rejected.
        let err = validate_dag_edges(
            &[("t2".into(), "t1".into()), ("t3".into(), "t2".into())],
            &[("t1".into(), "t3".into())],
            &ids,
        )
        .unwrap_err();
        assert!(err.contains("循环依赖"));

        // Missing dependency rejected.
        let err = validate_dag_edges(&[], &[("t2".into(), "missing".into())], &ids).unwrap_err();
        assert!(err.contains("不存在"));
    }

    #[test]
    fn path_overlap_handles_directories_siblings_globs_and_worktree_isolation() {
        assert!(paths_overlap("src/auth", "src/auth/login.rs"));
        assert!(paths_overlap("src/auth/**", "src/auth/sub/token.rs"));
        assert!(paths_overlap("src/auth/*.rs", "src/auth/login.rs"));
        assert!(paths_overlap("./src/auth/login.rs", "src\\auth\\login.rs"));
        assert!(paths_overlap(".", "src/anything.rs"));

        // Siblings must NOT falsely conflict.
        assert!(!paths_overlap("src/auth", "src/auth2"));
        assert!(!paths_overlap("src/auth/login.rs", "src/auth/logout.rs"));
        assert!(!paths_overlap("src/auth/*.rs", "src/auth/*.ts"));
        assert!(!paths_overlap("src/auth/*.rs", "src/auth/nested/file.rs"));

        // Traversal rejected.
        assert!(normalize_scope_path("../outside.rs").is_err());

        // Lease conflict checks worktree isolation and read/write modes.
        let active = vec![ActiveLease {
            id: "l1".into(),
            task_id: "t1".into(),
            member_id: "m1".into(),
            worktree_root: "/repo".into(),
            path_pattern: "src/auth".into(),
            access_mode: LeaseAccessMode::Write,
        }];
        let same_dir = detect_lease_conflicts(
            "/repo",
            &["src/auth/login.rs".into()],
            LeaseAccessMode::Write,
            &active,
            None,
        );
        assert_eq!(same_dir.len(), 1);

        let separate_worktree = detect_lease_conflicts(
            "/repo-wt-2",
            &["src/auth/login.rs".into()],
            LeaseAccessMode::Write,
            &active,
            None,
        );
        assert!(separate_worktree.is_empty());

        let read_only_active = vec![ActiveLease {
            access_mode: LeaseAccessMode::Read,
            ..active[0].clone()
        }];
        let both_read = detect_lease_conflicts(
            "/repo",
            &["src/auth/login.rs".into()],
            LeaseAccessMode::Read,
            &read_only_active,
            None,
        );
        assert!(both_read.is_empty());
    }

    #[test]
    fn upstream_summary_is_compact_and_bounded() {
        let huge = "x".repeat(MAX_UPSTREAM_SUMMARY_BYTES * 2);
        let summary = build_upstream_summary(&[("t1", "Build API", &huge)]);
        assert!(summary.len() <= MAX_UPSTREAM_SUMMARY_BYTES);
        assert!(summary.contains("Build API"));
    }
}
