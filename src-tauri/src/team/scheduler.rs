//! Autonomous Agent Team scheduler: verification gates, safe auto-wake,
//! circuit breakers, and auto-dispatch of unlocked DAG tasks.
//!
//! Safety invariants:
//! - Never bypasses ACP permission approvals, elicitations, or Prompt Secrets
//!   desktop confirmations.
//! - Never blindly injects input into a busy PTY; waits for confirmed idle
//!   silence on both `last_input_ms` and `last_output_ms` or defers to inbox.
//! - Command verification gates run in an isolated process group with a hard
//!   timeout and redact sensitive tokens from diagnostics.
//! - Enforces `max_concurrency`, `max_auto_rounds`, `max_gate_retries`, 8 KiB
//!   Mailbox limit, and optional `cost_budget_usd` soft cap.

use std::io::Read;
use std::path::Path;
use std::process::Stdio;
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::database::Database;
use crate::team::dag::{
    self, DeliveryState, MailboxKind, MemberLaunchMode, MemberStatus, TaskContract, TaskStatus,
    TeamStatus, VerificationGate,
};
use crate::team::store::{
    self, ClaimOutcome, InsertMailboxParams, TeamMailboxRecord, TeamMemberRecord, TeamRecord,
    TeamTaskRecord,
};

pub const DEFAULT_PTY_IDLE_QUIET_MS: u64 = 2_500;
const DEFAULT_GATE_TIMEOUT_SECS: u64 = 60;
const MAX_GATE_TIMEOUT_SECS: u64 = 300;
const MAX_GATE_CAPTURE_BYTES: usize = 64 * 1024;
const MAX_GATE_DIAGNOSTIC_BYTES: usize = 3_072;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum WakeDelivery {
    /// Delivered directly to an idle ACP session or quiet PTY.
    Delivered,
    /// Appended to an active ACP session's non-steer prompt queue.
    Queued,
    /// Member is busy (PTY outputting/typing), waiting on approval, or offline;
    /// message stays safely persisted in Mailbox for pull or user attention.
    Deferred { reason: String },
}

/// Runtime wake/activity abstraction so unit & integration tests can test
/// ACP/PTY wake, approval preservation, and busy-PTY deferral deterministically.
pub trait WakeTransport: Send + Sync {
    fn deliver_wake(
        &self,
        member: &TeamMemberRecord,
        wake_prompt: &str,
        pty_quiet_ms: u64,
    ) -> WakeDelivery;

    fn is_member_waiting_approval(&self, member: &TeamMemberRecord) -> bool;

    fn is_member_idle_for_dispatch(&self, member: &TeamMemberRecord, pty_quiet_ms: u64) -> bool;
}

/// Live desktop runtime transport backed by `crate::acp` and `crate::session_host`.
pub struct LiveWakeTransport;

impl WakeTransport for LiveWakeTransport {
    fn deliver_wake(
        &self,
        member: &TeamMemberRecord,
        wake_prompt: &str,
        pty_quiet_ms: u64,
    ) -> WakeDelivery {
        let Some(session_id) = member.session_id.as_deref() else {
            return WakeDelivery::Deferred {
                reason: "成员尚未绑定活跃会话，消息已暂存收件箱".into(),
            };
        };
        match member.launch_mode {
            MemberLaunchMode::Acp => match crate::acp::team_enqueue_wake(session_id, wake_prompt.to_owned()) {
                Ok(crate::acp::AcpWakeOutcome::Sent) => WakeDelivery::Delivered,
                Ok(crate::acp::AcpWakeOutcome::Queued) => WakeDelivery::Queued,
                Ok(crate::acp::AcpWakeOutcome::Deferred(reason)) => WakeDelivery::Deferred { reason },
                Err(reason) => WakeDelivery::Deferred { reason },
            },
            MemberLaunchMode::Terminal => {
                let Some(activity) = crate::session_host::activity_state(session_id) else {
                    return WakeDelivery::Deferred {
                        reason: "终端会话不存在或已关闭，消息已暂存收件箱".into(),
                    };
                };
                if !activity.running {
                    return WakeDelivery::Deferred {
                        reason: "终端会话未运行，消息已暂存收件箱".into(),
                    };
                }
                let now = store::now_ms().max(0) as u64;
                if !is_pty_quiet(&activity, now, pty_quiet_ms) {
                    return WakeDelivery::Deferred {
                        reason: "终端正在输出或输入，已避免盲注并暂存待投递收件箱".into(),
                    };
                }
                // Inject a single clean sanitized line without control sequences.
                let line = sanitize_pty_wake_line(wake_prompt);
                let payload = format!("{line}\r");
                match crate::session_host::write_bytes(session_id, payload.as_bytes()) {
                    Ok(()) => WakeDelivery::Delivered,
                    Err(reason) => WakeDelivery::Deferred { reason },
                }
            }
        }
    }

    fn is_member_waiting_approval(&self, member: &TeamMemberRecord) -> bool {
        if member.status == MemberStatus::WaitingApproval {
            return true;
        }
        if member.launch_mode == MemberLaunchMode::Acp {
            if let Some(session_id) = member.session_id.as_deref() {
                if let Some(activity) = crate::acp::team_session_activity(session_id) {
                    return activity.has_pending_approval
                        || matches!(activity.state, "waiting_permission" | "auth_required");
                }
            }
        }
        false
    }

    fn is_member_idle_for_dispatch(&self, member: &TeamMemberRecord, pty_quiet_ms: u64) -> bool {
        if member.status != MemberStatus::Idle {
            return false;
        }
        let Some(session_id) = member.session_id.as_deref() else {
            return false;
        };
        match member.launch_mode {
            MemberLaunchMode::Acp => crate::acp::team_session_activity(session_id).is_some_and(|a| {
                a.state == "ready" && !a.has_pending_approval
            }),
            MemberLaunchMode::Terminal => {
                let now = store::now_ms().max(0) as u64;
                crate::session_host::activity_state(session_id)
                    .is_some_and(|a| a.running && is_pty_quiet(&a, now, pty_quiet_ms))
            }
        }
    }
}

pub(crate) fn is_pty_quiet(
    activity: &crate::session_host::SessionActivity,
    now_ms: u64,
    quiet_threshold_ms: u64,
) -> bool {
    if !activity.running {
        return false;
    }
    let last_in = activity.last_input_ms.max(activity.started_at_ms);
    let last_out = activity.last_output_ms.max(activity.started_at_ms);
    now_ms.saturating_sub(last_in) >= quiet_threshold_ms
        && now_ms.saturating_sub(last_out) >= quiet_threshold_ms
}

/// Sanitize text before writing to a quiet PTY so control characters or multi-line
/// escapes can never corrupt the interactive terminal state.
pub fn sanitize_pty_wake_line(prompt: &str) -> String {
    let single_line: String = prompt
        .chars()
        .map(|ch| match ch {
            '\r' | '\n' | '\t' => ' ',
            c if c.is_control() => ' ',
            c => c,
        })
        .collect();
    let collapsed = single_line.split_whitespace().collect::<Vec<_>>().join(" ");
    dag::truncate_utf8(&collapsed, 512).to_owned()
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GateRunOutcome {
    pub passed: bool,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub diagnostic: String,
}

/// Execute a deterministic `VerificationGate::Command` in an isolated process group
/// with a hard timeout and redacted/truncated diagnostics.
pub fn run_command_gate(
    command: &str,
    args: &[String],
    cwd: &Path,
    timeout_secs: Option<u64>,
    extra_redactions: &[String],
) -> GateRunOutcome {
    let timeout = Duration::from_secs(
        timeout_secs
            .unwrap_or(DEFAULT_GATE_TIMEOUT_SECS)
            .clamp(1, MAX_GATE_TIMEOUT_SECS),
    );
    let mut cmd = crate::background_process::command(command);
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        // Strip team token so a verification command cannot impersonate a member.
        .env_remove(crate::team::ENV_TEAM_TOKEN);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(error) => {
            return GateRunOutcome {
                passed: false,
                exit_code: None,
                timed_out: false,
                diagnostic: redact_gate_output(
                    &format!("无法启动验证门禁命令 `{command}`：{error}"),
                    extra_redactions,
                ),
            };
        }
    };

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout_thread = thread::spawn(move || read_bounded(stdout_pipe, MAX_GATE_CAPTURE_BYTES));
    let stderr_thread = thread::spawn(move || read_bounded(stderr_pipe, MAX_GATE_CAPTURE_BYTES));

    let deadline = Instant::now() + timeout;
    let mut timed_out = false;
    let mut exit_status = None;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                exit_status = Some(status);
                break;
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    timed_out = true;
                    crate::background_process::terminate(&mut child);
                    break;
                }
                thread::sleep(Duration::from_millis(25));
            }
            Err(_) => {
                crate::background_process::terminate(&mut child);
                break;
            }
        }
    }

    let stdout_text = stdout_thread.join().unwrap_or_default();
    let stderr_text = stderr_thread.join().unwrap_or_default();
    let exit_code = exit_status.and_then(|s| s.code());
    let passed = !timed_out && exit_status.is_some_and(|s| s.success());

    let mut raw_diag = String::new();
    if timed_out {
        raw_diag.push_str(&format!("验证门禁命令超时（>{}s），已终止进程组。\n", timeout.as_secs()));
    } else if !passed {
        raw_diag.push_str(&format!(
            "验证门禁命令退出码：{}\n",
            exit_code
                .map(|c| c.to_string())
                .unwrap_or_else(|| "terminated".to_owned())
        ));
    }
    if !stderr_text.trim().is_empty() {
        raw_diag.push_str("stderr:\n");
        raw_diag.push_str(stderr_text.trim());
        raw_diag.push('\n');
    }
    if !stdout_text.trim().is_empty() && !passed {
        raw_diag.push_str("stdout:\n");
        raw_diag.push_str(stdout_text.trim());
    }
    let redacted = redact_gate_output(raw_diag.trim(), extra_redactions);
    let diagnostic = dag::truncate_utf8(&redacted, MAX_GATE_DIAGNOSTIC_BYTES).to_owned();

    GateRunOutcome {
        passed,
        exit_code,
        timed_out,
        diagnostic,
    }
}

fn read_bounded(pipe: Option<impl Read>, limit: usize) -> String {
    let Some(mut pipe) = pipe else {
        return String::new();
    };
    let mut out = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        match pipe.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                let remaining = limit.saturating_sub(out.len());
                if remaining > 0 {
                    out.extend_from_slice(&chunk[..n.min(remaining)]);
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Redact potential secret patterns and explicit tokens from gate diagnostics.
pub fn redact_gate_output(text: &str, extra_redactions: &[String]) -> String {
    let mut out = text.to_owned();
    for secret in extra_redactions {
        if secret.len() >= 8 {
            out = out.replace(secret, "[REDACTED]");
        }
    }
    // Redact common bearer/API key prefixes if printed by a failing command.
    for prefix in ["sk-ant-", "sk-proj-", "sk-", "ghp_", "gho_", "github_pat_", "Bearer "] {
        let mut cursor = 0;
        let mut rebuilt = String::with_capacity(out.len());
        while let Some(pos) = out[cursor..].find(prefix) {
            let abs = cursor + pos;
            rebuilt.push_str(&out[cursor..abs]);
            let value_start = abs + prefix.len();
            let value_len = out[value_start..]
                .bytes()
                .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
                .count();
            if value_len >= 12 {
                rebuilt.push_str(prefix);
                rebuilt.push_str("[REDACTED]");
                cursor = value_start + value_len;
            } else {
                rebuilt.push_str(prefix);
                cursor = value_start;
            }
        }
        rebuilt.push_str(&out[cursor..]);
        out = rebuilt;
    }
    out
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompleteTaskResult {
    pub task: TeamTaskRecord,
    pub gate_outcome: Option<GateRunOutcome>,
    pub unlocked_tasks: Vec<TeamTaskRecord>,
    pub auto_dispatched: Vec<String>,
    pub escalated_to_human: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendMessageResult {
    pub message: TeamMailboxRecord,
    pub deliveries: Vec<(String, WakeDelivery)>,
    pub circuit_breaker_tripped: bool,
}

/// Complete a task (or record a Reviewer gate decision), run verification gates,
/// unlock downstream DAG tasks on pass, and safely auto-dispatch/wake idle members.
#[allow(clippy::too_many_arguments)]
pub fn handle_complete_task(
    db: &Database,
    transport: &dyn WakeTransport,
    team_id: &str,
    actor_member_id: Option<&str>,
    task_id: &str,
    result_summary: &str,
    reviewer_decision: Option<&str>,
    reviewer_notes: Option<&str>,
    pty_quiet_ms: u64,
    extra_redactions: &[String],
) -> Result<CompleteTaskResult, String> {
    let detail = store::get_team_detail(db, team_id)?;
    let task = detail
        .tasks
        .iter()
        .find(|t| t.id == task_id)
        .cloned()
        .ok_or_else(|| "任务不存在于当前团队".to_owned())?;

    // Case 1: Reviewer (or human) submitting verdict on a `verifying` task.
    if task.status == TaskStatus::Verifying {
        let decision = reviewer_decision
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "任务处于 verifying 状态，需要提供 reviewerDecision（approve 或 reject）".to_owned())?;
        if let Some(actor) = actor_member_id {
            match &task.verification_gate {
                Some(VerificationGate::Reviewer { reviewer_member_id, .. })
                    if reviewer_member_id == actor => {}
                Some(VerificationGate::Reviewer { reviewer_member_id, .. }) => {
                    return Err(format!(
                        "仅指定 Reviewer（{reviewer_member_id}）或人工可提交复核结论"
                    ));
                }
                _ => {
                    return Err(
                        "当前任务的验证门禁非 Reviewer 类型，成员不可自行提交验证裁决".into(),
                    );
                }
            }
        }
        return match decision.to_ascii_lowercase().as_str() {
            "approve" | "approved" | "pass" | "passed" => {
                let (completed, unlocked) = store::finalize_task_completed(
                    db,
                    team_id,
                    task_id,
                    None,
                    Some("Reviewer 验证门禁已通过"),
                )?;
                let dispatched =
                    try_auto_dispatch_ready_tasks(db, transport, team_id, pty_quiet_ms)?;
                Ok(CompleteTaskResult {
                    task: completed,
                    gate_outcome: Some(GateRunOutcome {
                        passed: true,
                        exit_code: Some(0),
                        timed_out: false,
                        diagnostic: reviewer_notes.unwrap_or("Reviewer approved").to_owned(),
                    }),
                    unlocked_tasks: unlocked,
                    auto_dispatched: dispatched,
                    escalated_to_human: false,
                })
            }
            "reject" | "rejected" | "fail" | "failed" => {
                let diag = reviewer_notes
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("Reviewer 未通过验证，请按验收标准修复");
                handle_gate_rejection(db, transport, team_id, &task, diag, pty_quiet_ms)
            }
            other => Err(format!("无效的 reviewerDecision：{other}（仅支持 approve 或 reject）")),
        };
    }

    if task.status != TaskStatus::InProgress {
        return Err(format!(
            "任务当前状态为 {}，无法提交完成",
            task.status.as_str()
        ));
    }
    if let (Some(actor), Some(claimer)) = (actor_member_id, task.claimed_by_member_id.as_deref()) {
        if actor != claimer {
            return Err("只有认领该任务的成员或人工可提交完成".into());
        }
    }

    // Case 2: Task has a configured verification gate.
    if let Some(gate) = &task.verification_gate {
        match gate {
            VerificationGate::Command {
                command,
                args,
                timeout_secs,
                cwd,
            } => {
                let member = task
                    .claimed_by_member_id
                    .as_deref()
                    .and_then(|mid| detail.members.iter().find(|m| m.id == mid));
                let default_root = member
                    .and_then(|m| m.worktree_path.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| detail.team.workspace_dir.trim());
                let mut allowed_roots: Vec<String> = Vec::new();
                if !detail.team.workspace_dir.trim().is_empty() {
                    allowed_roots.push(detail.team.workspace_dir.trim().to_owned());
                }
                for m in &detail.members {
                    if let Some(wt) = m.worktree_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                        if !allowed_roots.iter().any(|existing| existing == wt) {
                            allowed_roots.push(wt.to_owned());
                        }
                    }
                }
                let run_path = store::validate_command_gate_cwd(
                    cwd.as_deref().unwrap_or(""),
                    default_root,
                    &allowed_roots,
                )?;
                let verifying_task =
                    store::mark_task_verifying(db, team_id, task_id, result_summary)?;
                let outcome = run_command_gate(
                    command,
                    args,
                    &run_path,
                    *timeout_secs,
                    extra_redactions,
                );
                if outcome.passed {
                    let (completed, unlocked) = store::finalize_task_completed(
                        db,
                        team_id,
                        task_id,
                        Some(result_summary),
                        Some("命令验证门禁已通过"),
                    )?;
                    let dispatched =
                        try_auto_dispatch_ready_tasks(db, transport, team_id, pty_quiet_ms)?;
                    return Ok(CompleteTaskResult {
                        task: completed,
                        gate_outcome: Some(outcome),
                        unlocked_tasks: unlocked,
                        auto_dispatched: dispatched,
                        escalated_to_human: false,
                    });
                }
                let mut rejected = handle_gate_rejection(
                    db,
                    transport,
                    team_id,
                    &verifying_task,
                    &outcome.diagnostic,
                    pty_quiet_ms,
                )?;
                rejected.gate_outcome = Some(outcome);
                return Ok(rejected);
            }
            VerificationGate::Reviewer {
                reviewer_member_id,
                instructions,
            } => {
                if !detail.members.iter().any(|m| m.id == *reviewer_member_id) {
                    return Err(format!(
                        "Reviewer 成员不存在于当前团队：{reviewer_member_id}"
                    ));
                }
                let verifying_task =
                    store::mark_task_verifying(db, team_id, task_id, result_summary)?;
                let mut body = format!(
                    "任务 [{}]「{}」已提交完成，请按验收标准复核并通过 complete_task 提交 reviewerDecision=approve|reject。\n产物摘要：{}",
                    verifying_task.id,
                    verifying_task.title,
                    verifying_task.result_summary
                );
                if let Some(instr) = instructions.as_deref().filter(|s| !s.trim().is_empty()) {
                    body.push_str("\n复核重点：");
                    body.push_str(instr.trim());
                }
                let bounded_body = dag::truncate_utf8(&body, dag::MAX_MAILBOX_BODY_BYTES).to_owned();
                let handoff = handle_send_message(
                    db,
                    transport,
                    team_id,
                    actor_member_id,
                    Some(reviewer_member_id.as_str()),
                    Some(task_id),
                    MailboxKind::Handoff,
                    &format!("请复核任务：{}", verifying_task.title),
                    &bounded_body,
                    pty_quiet_ms,
                )?;
                let refreshed = store::get_task(db, task_id)?;
                return Ok(CompleteTaskResult {
                    task: refreshed,
                    gate_outcome: None,
                    unlocked_tasks: Vec::new(),
                    auto_dispatched: Vec::new(),
                    escalated_to_human: handoff.circuit_breaker_tripped,
                });
            }
        }
    }

    // Case 3: No verification gate -> complete directly and unlock downstream tasks.
    let (completed, unlocked) =
        store::finalize_task_completed(db, team_id, task_id, Some(result_summary), None)?;
    let dispatched = try_auto_dispatch_ready_tasks(db, transport, team_id, pty_quiet_ms)?;
    Ok(CompleteTaskResult {
        task: completed,
        gate_outcome: None,
        unlocked_tasks: unlocked,
        auto_dispatched: dispatched,
        escalated_to_human: false,
    })
}

fn handle_gate_rejection(
    db: &Database,
    transport: &dyn WakeTransport,
    team_id: &str,
    task: &TeamTaskRecord,
    diagnostic: &str,
    pty_quiet_ms: u64,
) -> Result<CompleteTaskResult, String> {
    let (updated_task, escalated) = store::record_gate_failure(db, team_id, &task.id, diagnostic)?;
    if !escalated {
        if let Some(worker_id) = updated_task.claimed_by_member_id.as_deref() {
            let feedback = format!(
                "任务「{}」验证门禁未通过（第 {} 次重试，上限 {} 次）。请基于以下精简诊断修复后重新提交 complete_task：\n{}",
                updated_task.title,
                updated_task.gate_retries,
                updated_task.max_retries,
                diagnostic
            );
            let bounded = dag::truncate_utf8(&feedback, dag::MAX_MAILBOX_BODY_BYTES).to_owned();
            let msg = store::insert_mailbox(
                db,
                InsertMailboxParams {
                    team_id,
                    from_member_id: None,
                    to_member_id: Some(worker_id),
                    task_id: Some(&updated_task.id),
                    kind: MailboxKind::GateFeedback,
                    subject: &format!("验证门禁未通过：{}", updated_task.title),
                    body: &bounded,
                    delivery_state: DeliveryState::Pending,
                },
            )?;
            let member = store::get_member(db, worker_id)?;
            let delivery = wake_member_for_message(db, transport, team_id, &member, &msg, pty_quiet_ms)?;
            let next_state = match delivery {
                WakeDelivery::Delivered | WakeDelivery::Queued => DeliveryState::Delivered,
                WakeDelivery::Deferred { .. } => DeliveryState::Deferred,
            };
            store::update_mailbox_delivery(db, &msg.id, next_state)?;
        }
    }
    Ok(CompleteTaskResult {
        task: updated_task,
        gate_outcome: None,
        unlocked_tasks: Vec::new(),
        auto_dispatched: Vec::new(),
        escalated_to_human: escalated,
    })
}

/// Human approval/override of a `verifying` or `waiting_human` task gate.
pub fn approve_task_gate_human(
    db: &Database,
    transport: &dyn WakeTransport,
    team_id: &str,
    task_id: &str,
    note: Option<&str>,
    pty_quiet_ms: u64,
) -> Result<CompleteTaskResult, String> {
    let reason = note.unwrap_or("人工放行验证门禁");
    let (completed, unlocked) =
        store::finalize_task_completed(db, team_id, task_id, None, Some(reason))?;
    let dispatched = try_auto_dispatch_ready_tasks(db, transport, team_id, pty_quiet_ms)?;
    Ok(CompleteTaskResult {
        task: completed,
        gate_outcome: None,
        unlocked_tasks: unlocked,
        auto_dispatched: dispatched,
        escalated_to_human: false,
    })
}

/// Send a Mailbox message (direct or broadcast), enforce 8 KiB cap and circuit
/// breakers (`max_auto_rounds` & `cost_budget_usd`), and safely auto-wake targets.
#[allow(clippy::too_many_arguments)]
pub fn handle_send_message(
    db: &Database,
    transport: &dyn WakeTransport,
    team_id: &str,
    from_member_id: Option<&str>,
    to_member_id: Option<&str>,
    task_id: Option<&str>,
    kind: MailboxKind,
    subject: &str,
    body: &str,
    pty_quiet_ms: u64,
) -> Result<SendMessageResult, String> {
    let detail = store::get_team_detail(db, team_id)?;
    if let Some(target_id) = to_member_id {
        if !detail.members.iter().any(|m| m.id == target_id) {
            return Err(format!("目标成员不存在于当前团队：{target_id}"));
        }
    }
    let effective_kind = if to_member_id.is_none() && kind == MailboxKind::Direct {
        MailboxKind::Broadcast
    } else {
        kind
    };

    let message = store::insert_mailbox(
        db,
        InsertMailboxParams {
            team_id,
            from_member_id,
            to_member_id,
            task_id,
            kind: effective_kind,
            subject,
            body,
            delivery_state: DeliveryState::Pending,
        },
    )?;

    // Do not auto-wake if team is not active (e.g. paused or waiting_human).
    if detail.team.status != TeamStatus::Active {
        store::update_mailbox_delivery(db, &message.id, DeliveryState::Deferred)?;
        let mut msg = message;
        msg.delivery_state = DeliveryState::Deferred;
        return Ok(SendMessageResult {
            message: msg,
            deliveries: Vec::new(),
            circuit_breaker_tripped: false,
        });
    }

    // Check optional cost budget soft cap.
    if let Some(budget) = detail.team.cost_budget_usd {
        if detail.team.estimated_cost_usd >= budget {
            let reason = format!(
                "团队估算费用（${:.2}）已达软上限（${:.2}），已停止自动唤醒并等待人工处理",
                detail.team.estimated_cost_usd, budget
            );
            store::update_team_status(db, team_id, TeamStatus::WaitingHuman, Some(&reason))?;
            store::update_mailbox_delivery(db, &message.id, DeliveryState::Deferred)?;
            let mut msg = message;
            msg.delivery_state = DeliveryState::Deferred;
            return Ok(SendMessageResult {
                message: msg,
                deliveries: Vec::new(),
                circuit_breaker_tripped: true,
            });
        }
    }

    // Circuit breaker: cap automated ping-pong wake rounds per task and per team cycle.
    let task_round_exceeded = task_id.is_some_and(|tid| {
        detail
            .tasks
            .iter()
            .find(|t| t.id == tid)
            .is_some_and(|t| t.auto_rounds >= detail.team.max_auto_rounds)
    });
    let team_loop_limit = u64::from(detail.team.max_auto_rounds)
        .saturating_mul((detail.tasks.len().max(1)) as u64);
    let cycle_wakes = detail
        .team
        .auto_wake_count
        .saturating_sub(detail.team.wake_cycle_base());
    let team_round_exceeded = from_member_id.is_some() && cycle_wakes >= team_loop_limit;

    if task_round_exceeded || team_round_exceeded {
        let reason = format!(
            "自动通信/唤醒轮次达到上限（maxAutoRounds={}），已熔断暂停自动派发等待人工介入",
            detail.team.max_auto_rounds
        );
        if let Some(tid) = task_id {
            let _ = store::transition_task_status(
                db,
                team_id,
                tid,
                TaskStatus::WaitingHuman,
                Some(&reason),
                None,
            );
        }
        store::update_team_status(db, team_id, TeamStatus::WaitingHuman, Some(&reason))?;
        store::update_mailbox_delivery(db, &message.id, DeliveryState::Deferred)?;
        let mut msg = message;
        msg.delivery_state = DeliveryState::Deferred;
        return Ok(SendMessageResult {
            message: msg,
            deliveries: Vec::new(),
            circuit_breaker_tripped: true,
        });
    }

    // Determine recipients to wake (never wake sender itself).
    let recipients: Vec<&TeamMemberRecord> = match to_member_id {
        Some(target_id) => detail
            .members
            .iter()
            .filter(|m| m.id == target_id && Some(m.id.as_str()) != from_member_id)
            .collect(),
        None => detail
            .members
            .iter()
            .filter(|m| Some(m.id.as_str()) != from_member_id)
            .collect(),
    };

    let mut deliveries = Vec::new();
    let mut any_delivered = false;
    for recipient in recipients {
        let outcome = wake_member_for_message(db, transport, team_id, recipient, &message, pty_quiet_ms)?;
        if matches!(outcome, WakeDelivery::Delivered | WakeDelivery::Queued) {
            any_delivered = true;
        }
        deliveries.push((recipient.id.clone(), outcome));
    }

    let final_state = if any_delivered {
        DeliveryState::Delivered
    } else {
        DeliveryState::Deferred
    };
    store::update_mailbox_delivery(db, &message.id, final_state)?;
    let mut msg = message;
    msg.delivery_state = final_state;

    Ok(SendMessageResult {
        message: msg,
        deliveries,
        circuit_breaker_tripped: false,
    })
}

fn wake_member_for_message(
    db: &Database,
    transport: &dyn WakeTransport,
    team_id: &str,
    member: &TeamMemberRecord,
    msg: &TeamMailboxRecord,
    pty_quiet_ms: u64,
) -> Result<WakeDelivery, String> {
    if matches!(
        member.status,
        MemberStatus::Stopped | MemberStatus::Failed | MemberStatus::Paused
    ) {
        return Ok(WakeDelivery::Deferred {
            reason: format!("成员状态为 {}，消息已暂存收件箱", member.status.as_str()),
        });
    }
    if transport.is_member_waiting_approval(member) {
        let _ = store::set_member_status(db, team_id, &member.id, MemberStatus::WaitingApproval);
        return Ok(WakeDelivery::Deferred {
            reason: "成员正在等待人工审批或秘密确认，严禁绕过；消息已暂存收件箱".into(),
        });
    }
    let wake_text = format_mailbox_wake_prompt(member, msg);
    let outcome = transport.deliver_wake(member, &wake_text, pty_quiet_ms);
    if matches!(outcome, WakeDelivery::Delivered | WakeDelivery::Queued) {
        let _ = store::record_auto_wake(db, team_id, &member.id, msg.task_id.as_deref());
    }
    Ok(outcome)
}

/// Format a concise wake prompt for an ACP or Terminal member receiving a Mailbox message.
pub fn format_mailbox_wake_prompt(member: &TeamMemberRecord, msg: &TeamMailboxRecord) -> String {
    match member.launch_mode {
        MemberLaunchMode::Acp => {
            let from = msg.from_member_id.as_deref().unwrap_or("system");
            let task_ref = msg
                .task_id
                .as_deref()
                .map(|id| format!(" | taskId={id}"))
                .unwrap_or_default();
            let subj = if msg.subject.is_empty() {
                String::new()
            } else {
                format!(" [{}]", msg.subject)
            };
            format!(
                "[Cliora Team Mailbox from={from}{task_ref}]{subj}\n{}\n\n请处理后通过团队协作工具（read_inbox / complete_task / send_message）回报结果。",
                msg.body
            )
        }
        MemberLaunchMode::Terminal => {
            format!(
                "# [Cliora Team] 新消息 ({}): 请运行 \"$CLIORA_TEAM_HELPER\" --cliora-internal-team-cli-v1 inbox 查看并处理",
                msg.id
            )
        }
    }
}

const MAX_ROLE_SNIPPET_BYTES: usize = 400;

/// Produce a compact, bounded single-paragraph role snippet from `member.role_prompt`
/// so task contracts and kickoff wakes carry role guidance without bloating context.
pub fn compact_role_snippet(role_prompt: &str) -> String {
    let collapsed = role_prompt.split_whitespace().collect::<Vec<_>>().join(" ");
    dag::truncate_utf8(&collapsed, MAX_ROLE_SNIPPET_BYTES).to_owned()
}

/// Format a concise structured task assignment prompt containing ONLY the
/// TaskContract (goal, owned_paths, acceptance_criteria, upstream_summary) plus
/// a compact role instruction snippet when configured on the member.
pub fn format_task_contract_prompt(member: &TeamMemberRecord, contract: &TaskContract) -> String {
    match member.launch_mode {
        MemberLaunchMode::Acp => {
            let mut out = format!(
                "[Cliora Team Task Claimed] taskId={}\n标题：{}\n目标：{}\n",
                contract.task_id, contract.title, contract.goal
            );
            let role_snippet = compact_role_snippet(&member.role_prompt);
            if !role_snippet.is_empty() {
                out.push_str(&format!("角色说明：{role_snippet}\n"));
            }
            if !contract.owned_paths.is_empty() {
                out.push_str(&format!("负责路径范围（ownedPaths）：{}\n", contract.owned_paths.join(", ")));
            }
            if !contract.acceptance_criteria.is_empty() {
                out.push_str("验收标准：\n");
                for item in &contract.acceptance_criteria {
                    out.push_str(&format!("- {item}\n"));
                }
            }
            if !contract.upstream_summary.is_empty() {
                out.push_str(&format!("上游产物摘要：\n{}\n", contract.upstream_summary));
            }
            out.push_str("完成后请调用 complete_task 提交精简结构化产物摘要。");
            out
        }
        MemberLaunchMode::Terminal => {
            format!(
                "# [Cliora Team] 已分配任务 {} ({}): 运行 \"$CLIORA_TEAM_HELPER\" --cliora-internal-team-cli-v1 status 查看契约，完成后运行 complete",
                contract.task_id, contract.title
            )
        }
    }
}

/// Format a compact one-shot kickoff prompt for the Lead member when a team is
/// launched with no preset tasks, carrying `team.goal`, `lead.role_prompt`, and
/// the member roster so the Lead can decompose the initial task DAG.
pub fn format_lead_kickoff_prompt(
    team: &TeamRecord,
    lead: &TeamMemberRecord,
    members: &[TeamMemberRecord],
) -> String {
    match lead.launch_mode {
        MemberLaunchMode::Acp => {
            let mut out = format!(
                "[Cliora Team Kickoff] team={} ({})\n团队目标：{}\n",
                team.name, team.id, team.goal
            );
            let role_snippet = compact_role_snippet(&lead.role_prompt);
            if !role_snippet.is_empty() {
                out.push_str(&format!("角色说明：{role_snippet}\n"));
            }
            if !members.is_empty() {
                out.push_str("团队成员：\n");
                for member in members {
                    let dir_mode = if member.shared_directory {
                        "shared_dir"
                    } else {
                        "worktree"
                    };
                    let lead_tag = if member.is_lead { ", lead" } else { "" };
                    out.push_str(&format!(
                        "- {} (memberId={}, role={}, mode={}, {}{})\n",
                        member.name,
                        member.id,
                        member.role,
                        member.launch_mode.as_str(),
                        dir_mode,
                        lead_tag
                    ));
                }
            }
            out.push_str(&format!(
                "当前任务板为空。请先将团队目标拆解为结构化任务 DAG 并调用 create_tasks 创建任务（包含 title、goal、dependsOn、ownedPaths、acceptanceCriteria，可选 assignedMemberId 或 reviewer 门禁），遵守最大并发 {} 且避免共享目录下并发任务 ownedPaths 重叠。",
                team.max_concurrency
            ));
            out
        }
        MemberLaunchMode::Terminal => {
            let goal_short = dag::truncate_utf8(&team.goal, 180);
            sanitize_pty_wake_line(&format!(
                "# [Cliora Team Kickoff] 目标：{goal_short} — 请运行 \"$CLIORA_TEAM_HELPER\" --cliora-internal-team-cli-v1 status 并使用 create-task 拆解任务 DAG"
            ))
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DispatchCycleResult {
    pub dispatched_tasks: Vec<String>,
    pub lead_kicked_off: bool,
    pub budget_tripped: bool,
}

/// If the team is active, has zero tasks, and has not yet kicked off its Lead,
/// wake an idle bound Lead member once with a compact kickoff prompt carrying
/// `team.goal` and `lead.role_prompt`. Tracked idempotently in SQLite so
/// concurrent binds or subsequent idle events never double-fire.
pub fn try_kickoff_lead_if_empty(
    db: &Database,
    transport: &dyn WakeTransport,
    team_id: &str,
    pty_quiet_ms: u64,
) -> Result<(bool, bool), String> {
    let detail = store::get_team_detail(db, team_id)?;
    if detail.team.status != TeamStatus::Active
        || !detail.tasks.is_empty()
        || detail.team.lead_kickoff_sent()
    {
        return Ok((false, false));
    }
    if let Some(budget) = detail.team.cost_budget_usd {
        if detail.team.estimated_cost_usd >= budget {
            let reason = format!(
                "团队估算费用（${:.2}）已达软上限（${:.2}），已暂停自动派发",
                detail.team.estimated_cost_usd, budget
            );
            store::update_team_status(db, team_id, TeamStatus::WaitingHuman, Some(&reason))?;
            return Ok((false, true));
        }
    }
    let Some(lead) = detail.members.iter().find(|m| {
        m.is_lead
            && !transport.is_member_waiting_approval(m)
            && transport.is_member_idle_for_dispatch(m, pty_quiet_ms)
    }) else {
        return Ok((false, false));
    };
    if !store::try_claim_lead_kickoff(db, team_id)? {
        return Ok((false, false));
    }
    let prompt = format_lead_kickoff_prompt(&detail.team, lead, &detail.members);
    let delivery = transport.deliver_wake(lead, &prompt, pty_quiet_ms);
    if matches!(delivery, WakeDelivery::Delivered | WakeDelivery::Queued) {
        let _ = store::record_auto_wake(db, team_id, &lead.id, None);
    } else {
        let bounded = dag::truncate_utf8(&prompt, dag::MAX_MAILBOX_BODY_BYTES).to_owned();
        let _ = store::insert_mailbox(
            db,
            InsertMailboxParams {
                team_id,
                from_member_id: None,
                to_member_id: Some(&lead.id),
                task_id: None,
                kind: MailboxKind::Handoff,
                subject: &format!("Lead 任务拆解启动：{}", detail.team.name),
                body: &bounded,
                delivery_state: DeliveryState::Deferred,
            },
        );
    }
    Ok((true, false))
}

/// Run a full dispatch cycle: first dispatch any ready tasks to idle members;
/// if the task board is empty, trigger the one-shot Lead kickoff when the Lead
/// is bound and idle.
pub fn dispatch_ready_or_kickoff(
    db: &Database,
    transport: &dyn WakeTransport,
    team_id: &str,
    pty_quiet_ms: u64,
) -> Result<DispatchCycleResult, String> {
    let detail_before = store::get_team_detail(db, team_id)?;
    let was_active = detail_before.team.status == TeamStatus::Active;
    let dispatched_tasks = try_auto_dispatch_ready_tasks(db, transport, team_id, pty_quiet_ms)?;
    if !dispatched_tasks.is_empty() {
        return Ok(DispatchCycleResult {
            dispatched_tasks,
            lead_kicked_off: false,
            budget_tripped: false,
        });
    }
    let (lead_kicked_off, budget_from_kickoff) =
        try_kickoff_lead_if_empty(db, transport, team_id, pty_quiet_ms)?;
    let budget_tripped = budget_from_kickoff
        || (was_active
            && store::get_team_detail(db, team_id)
                .is_ok_and(|after| after.team.status == TeamStatus::WaitingHuman));
    Ok(DispatchCycleResult {
        dispatched_tasks,
        lead_kicked_off,
        budget_tripped,
    })
}

/// Attempt to auto-claim and wake idle members for any currently `ready` tasks
/// while respecting `max_concurrency`, `cost_budget_usd`, `owned_paths` leases,
/// and approval redlines. Returns IDs of dispatched tasks.
pub fn try_auto_dispatch_ready_tasks(
    db: &Database,
    transport: &dyn WakeTransport,
    team_id: &str,
    pty_quiet_ms: u64,
) -> Result<Vec<String>, String> {
    let detail = store::get_team_detail(db, team_id)?;
    if detail.team.status != TeamStatus::Active {
        return Ok(Vec::new());
    }
    if let Some(budget) = detail.team.cost_budget_usd {
        if detail.team.estimated_cost_usd >= budget {
            let reason = format!(
                "团队估算费用（${:.2}）已达软上限（${:.2}），已暂停自动派发",
                detail.team.estimated_cost_usd, budget
            );
            store::update_team_status(db, team_id, TeamStatus::WaitingHuman, Some(&reason))?;
            return Ok(Vec::new());
        }
    }

    let mut dispatched = Vec::new();
    let ready_tasks: Vec<TeamTaskRecord> = detail
        .tasks
        .into_iter()
        .filter(|t| t.status == TaskStatus::Ready && t.claimed_by_member_id.is_none())
        .collect();
    if ready_tasks.is_empty() {
        return Ok(dispatched);
    }

    let mut used_members = std::collections::HashSet::new();

    for task in ready_tasks {
        let candidate = if let Some(assigned_id) = task.assigned_member_id.as_deref() {
            detail
                .members
                .iter()
                .find(|m| {
                    m.id == assigned_id
                        && !used_members.contains(&m.id)
                        && !transport.is_member_waiting_approval(m)
                        && transport.is_member_idle_for_dispatch(m, pty_quiet_ms)
                })
        } else {
            detail
                .members
                .iter()
                .find(|m| {
                    !m.is_lead
                        && !used_members.contains(&m.id)
                        && !transport.is_member_waiting_approval(m)
                        && transport.is_member_idle_for_dispatch(m, pty_quiet_ms)
                })
                .or_else(|| {
                    detail.members.iter().find(|m| {
                        !used_members.contains(&m.id)
                            && !transport.is_member_waiting_approval(m)
                            && transport.is_member_idle_for_dispatch(m, pty_quiet_ms)
                    })
                })
        };

        let Some(member) = candidate else {
            continue;
        };

        match store::claim_task_atomic(db, team_id, &task.id, &member.id)? {
            ClaimOutcome::Claimed { contract, .. } => {
                let prompt = format_task_contract_prompt(member, &contract);
                let delivery = transport.deliver_wake(member, &prompt, pty_quiet_ms);
                if matches!(delivery, WakeDelivery::Delivered | WakeDelivery::Queued) {
                    let _ = store::record_auto_wake(db, team_id, &member.id, Some(&task.id));
                } else {
                    // Persist as deferred handoff message so the member/user can see it in inbox.
                    let bounded = dag::truncate_utf8(&prompt, dag::MAX_MAILBOX_BODY_BYTES).to_owned();
                    let _ = store::insert_mailbox(
                        db,
                        InsertMailboxParams {
                            team_id,
                            from_member_id: None,
                            to_member_id: Some(&member.id),
                            task_id: Some(&task.id),
                            kind: MailboxKind::Handoff,
                            subject: &format!("待执行任务：{}", contract.title),
                            body: &bounded,
                            delivery_state: DeliveryState::Deferred,
                        },
                    );
                }
                used_members.insert(member.id.clone());
                dispatched.push(task.id);
            }
            ClaimOutcome::ConcurrencyLimit { .. }
            | ClaimOutcome::CircuitBreaker { .. }
            | ClaimOutcome::TeamNotActive { .. } => break,
            ClaimOutcome::LeaseConflict { .. } | ClaimOutcome::AlreadyClaimed { .. } => continue,
        }
    }

    Ok(dispatched)
}
