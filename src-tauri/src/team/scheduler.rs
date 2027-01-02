//! Autonomous Agent Team scheduler: verification gates, safe auto-wake,
//! circuit breakers, and auto-dispatch of unlocked DAG tasks.
//!
//! Safety invariants:
//! - Never bypasses ACP permission approvals, elicitations, or Prompt Secrets
//!   desktop confirmations.
//! - Terminal members pull through the session CLI. A quiet PTY can be
//!   waiting for approval or holding unsent user input.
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
use super::{turns::Unavailable, TurnPermit};
use crate::team::dag::{
    self, DeliveryState, MailboxKind, MemberLaunchMode, MemberStatus, OrchestrationMode,
    TaskContract, TaskStatus, TeamStatus, VerificationGate,
};
use crate::team::store::{
    self, ClaimOutcome, InsertMailboxParams, TeamMailboxRecord, TeamMemberRecord, TeamRecord,
    TeamTaskRecord,
};

const DEFAULT_GATE_TIMEOUT_SECS: u64 = 60;
pub(super) const MAX_GATE_TIMEOUT_SECS: u64 = 300;
const MAX_GATE_CAPTURE_BYTES: usize = 64 * 1024;
const MAX_GATE_DIAGNOSTIC_BYTES: usize = 3_072;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum WakeDelivery {
    /// Delivered directly to an idle ACP session.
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
        permit: TurnPermit,
    ) -> WakeDelivery;

    fn deliver_wake_with_attachments(
        &self,
        member: &TeamMemberRecord,
        wake_prompt: &str,
        attachments: &[crate::acp::AcpAttachment],
        permit: TurnPermit,
    ) -> WakeDelivery {
        let _ = attachments;
        self.deliver_wake(member, wake_prompt, permit)
    }

    fn is_member_waiting_approval(&self, member: &TeamMemberRecord) -> bool;

    // Live ACP waits behind user input, then batches messages on the existing
    // queue's idle event instead of submitting one model turn per send.
    fn can_receive_mail(&self, _member: &TeamMemberRecord) -> bool {
        true
    }

    fn is_member_idle_for_dispatch(&self, member: &TeamMemberRecord) -> bool;
}

/// Live desktop runtime transport backed by `crate::acp`.
pub struct LiveWakeTransport;

impl WakeTransport for LiveWakeTransport {
    fn deliver_wake(
        &self,
        member: &TeamMemberRecord,
        wake_prompt: &str,
        permit: TurnPermit,
    ) -> WakeDelivery {
        self.deliver_wake_with_attachments(member, wake_prompt, &[], permit)
    }

    fn deliver_wake_with_attachments(
        &self,
        member: &TeamMemberRecord,
        wake_prompt: &str,
        attachments: &[crate::acp::AcpAttachment],
        permit: TurnPermit,
    ) -> WakeDelivery {
        let Some(session_id) = member.session_id.as_deref() else {
            return WakeDelivery::Deferred {
                reason: "成员尚未绑定活跃会话，消息已暂存收件箱".into(),
            };
        };
        match member.launch_mode {
            MemberLaunchMode::Acp => match crate::acp::team_enqueue_wake(
                session_id,
                wake_prompt,
                attachments,
                permit,
            ) {
                Ok(crate::acp::AcpWakeOutcome::Sent) => WakeDelivery::Delivered,
                Ok(crate::acp::AcpWakeOutcome::Deferred(reason)) => WakeDelivery::Deferred { reason },
                Err(reason) => WakeDelivery::Deferred { reason },
            },
            MemberLaunchMode::Terminal => WakeDelivery::Deferred {
                reason: "终端成员请通过团队 CLI 拉取任务与收件箱".into(),
            },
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

    fn can_receive_mail(&self, member: &TeamMemberRecord) -> bool {
        member.launch_mode == MemberLaunchMode::Acp && member.session_id.as_deref()
            .and_then(crate::acp::team_session_activity)
            .is_some_and(|a| a.state == "ready" && !a.has_pending_approval && !a.has_queued_input)
    }

    fn is_member_idle_for_dispatch(&self, member: &TeamMemberRecord) -> bool {
        member.status == MemberStatus::Idle && self.can_receive_mail(member)
    }
}

mod prompts;
use prompts::{format_mailbox_batch, review_handoff};
pub use prompts::{
    format_lead_kickoff_prompt, format_mailbox_wake_prompt, format_recovery_breakpoint_summary,
    format_task_contract_prompt,
};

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
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW | CREATE_SUSPENDED. Assign the job before the
        // verifier can start any children.
        cmd.creation_flags(0x0800_0004);
    }

    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(error) => {
            return GateRunOutcome {
                passed: false,
                exit_code: None,
                timed_out: false,
                diagnostic: redact_gate_output(
                    &format!("无法启动验证命令 `{command}`：{error}"),
                    extra_redactions,
                ),
            };
        }
    };

    #[cfg(windows)]
    let job = match cliora_core::process_tree::Job::resume_child(&mut child) {
        Ok(job) => job,
        Err(message) => {
            return GateRunOutcome {
                passed: false,
                exit_code: None,
                timed_out: false,
                diagnostic: message.into(),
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

    // A command may exit successfully while a background child still holds
    // stdout/stderr. Stop the remaining group before waiting on the readers.
    #[cfg(unix)]
    if exit_status.is_some() {
        let _ = crate::background_process::kill_process_group(child.id());
    }
    #[cfg(windows)]
    drop(job);
    let stdout_text = stdout_thread.join().unwrap_or_default();
    let stderr_text = stderr_thread.join().unwrap_or_default();
    let exit_code = exit_status.and_then(|s| s.code());
    let passed = !timed_out && exit_status.is_some_and(|s| s.success());

    let mut raw_diag = String::new();
    if timed_out {
        raw_diag.push_str(&format!("验证命令超时（>{}s），已终止进程组。\n", timeout.as_secs()));
    } else if !passed {
        raw_diag.push_str(&format!(
            "验证命令退出码：{}\n",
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
        if !secret.is_empty() {
            out = out.replace(secret, "[REDACTED]");
        }
    }
    out = super::redact_team_text(&out);
    // Also mask loose bearer/API key prefixes embedded in command output.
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
    extra_redactions: &[String],
) -> Result<CompleteTaskResult, String> {
    let task = store::get_task(db, task_id)?;
    if task.team_id != team_id {
        return Err("任务不存在于当前团队".into());
    }

    // Case 1: Reviewer (or human) submitting verdict on a `verifying` task.
    if task.status == TaskStatus::Verifying {
        let decision = reviewer_decision
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "任务处于 verifying 状态，需要提供 reviewerDecision（approve 或 reject）".to_owned())?;
        if let Some(actor) = actor_member_id {
            match &task.verification_gate {
                Some(VerificationGate::Reviewer { reviewer_member_id, .. })
                    if reviewer_member_id == actor && task.claimed_by_member_id.as_deref() != Some(actor) => {}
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
                    &task,
                    None,
                    Some("复核已通过"),
                )?;
                let dispatched =
                    try_auto_dispatch_ready_tasks(db, transport, team_id)?;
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
                    .unwrap_or("复核未通过，请按验收标准修复");
                handle_gate_rejection(db, transport, team_id, &task, diag)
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
                let run_path = store::gate_working_directory(db, &task, cwd.as_deref())?;
                let verifying_task =
                    store::mark_task_verifying(db, &task, result_summary)?;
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
                        &verifying_task,
                        Some(result_summary),
                        Some("验证命令已通过"),
                    )?;
                    let dispatched =
                        try_auto_dispatch_ready_tasks(db, transport, team_id)?;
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
                )?;
                rejected.gate_outcome = Some(outcome);
                return Ok(rejected);
            }
            VerificationGate::Reviewer {
                reviewer_member_id,
                instructions,
            } => {
                let reviewer = store::get_member(db, reviewer_member_id)?;
                if reviewer.team_id != team_id {
                    return Err(format!(
                        "复核成员不存在于当前团队：{reviewer_member_id}"
                    ));
                }
                let verifying_task =
                    store::mark_task_verifying(db, &task, result_summary)?;
                let body = review_handoff(&verifying_task, &reviewer, instructions.as_deref());
                let handoff = handle_send_message(
                    db,
                    transport,
                    team_id,
                    actor_member_id,
                    Some(reviewer_member_id.as_str()),
                    Some(task_id),
                    MailboxKind::Handoff,
                    &format!("请复核任务：{}", verifying_task.title),
                    &body,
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
        store::finalize_task_completed(db, &task, Some(result_summary), None)?;
    let dispatched = try_auto_dispatch_ready_tasks(db, transport, team_id)?;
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
) -> Result<CompleteTaskResult, String> {
    let (updated_task, escalated) = store::record_gate_failure(db, task, diagnostic)?;
    if !escalated {
        if let Some(worker_id) = updated_task.claimed_by_member_id.as_deref() {
            let feedback = format!(
                "任务「{}」验证门禁未通过（第 {} 次重试，上限 {} 次）。请根据诊断修复并重新提交结果。\n{}",
                updated_task.title,
                updated_task.gate_retries,
                updated_task.max_retries,
                diagnostic
            );
            let bounded = dag::truncate_utf8(&feedback, dag::MAX_MAILBOX_BODY_BYTES).to_owned();
            handle_send_message(
                db, transport, team_id, None, Some(worker_id), Some(&updated_task.id),
                MailboxKind::GateFeedback, &format!("验证门禁未通过：{}", updated_task.title),
                &bounded,
            )?;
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

/// Identify the exact result the user saw before opening the confirmation.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GateAttempt {
    pub started_at: i64,
    pub gate_retries: u32,
    pub status: TaskStatus,
}

/// Human approval/override of a `verifying` or `waiting_human` task gate.
pub fn approve_task_gate_human(
    db: &Database,
    transport: &dyn WakeTransport,
    team_id: &str,
    task_id: &str,
    note: Option<&str>,
    expected: GateAttempt,
) -> Result<CompleteTaskResult, String> {
    let reason = note.unwrap_or("人工放行验证");
    let task = store::get_task(db, task_id)?;
    if task.started_at != Some(expected.started_at) || task.gate_retries != expected.gate_retries
        || task.status != expected.status
    {
        return Err("待验证的结果已变化，请重新检查再放行".into());
    }
    if task.team_id != team_id
        || !matches!(task.status, TaskStatus::Verifying | TaskStatus::WaitingHuman)
        || task.verification_gate.is_none()
    {
        return Err("只能放行本团队中等待验证的任务".into());
    }
    let (completed, unlocked) =
        store::finalize_task_completed(db, &task, None, Some(reason))?;
    let dispatched = try_auto_dispatch_ready_tasks(db, transport, team_id)?;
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
) -> Result<SendMessageResult, String> {
    let kind = if to_member_id.is_none() && kind == MailboxKind::Direct {
        MailboxKind::Broadcast
    } else {
        kind
    };
    // Persist first. The same reservation path handles a live send, resume
    // after pause, an idle session and restart recovery.
    let message = store::insert_mailbox(
        db, InsertMailboxParams {
            team_id, from_member_id, to_member_id, task_id, kind, subject, body,
            delivery_state: DeliveryState::Deferred,
        },
    )?;
    deliver_message(db, transport, message)
}

pub(super) fn deliver_message(
    db: &Database,
    transport: &dyn WakeTransport,
    message: TeamMailboxRecord,
) -> Result<SendMessageResult, String> {
    if message.delivery_state == DeliveryState::InboxOnly {
        return Ok(SendMessageResult { message, deliveries: Vec::new(), circuit_breaker_tripped: false });
    }
    let team = store::get_team(db, &message.team_id)?;
    let is_human_or_system = message.from_member_id.is_none()
        && matches!(
            message.kind,
            MailboxKind::Direct | MailboxKind::Broadcast | MailboxKind::System
        );
    if !is_human_or_system && team.orchestration_mode() != OrchestrationMode::Auto {
        return Ok(SendMessageResult {
            message,
            deliveries: Vec::new(),
            circuit_breaker_tripped: false,
        });
    }
    let (limit, recipients) = store::delivery_targets(db, &message.team_id, message.to_member_id.as_deref())?;
    let mut deliveries = Vec::new();
    let mut circuit_breaker_tripped = false;
    for member in recipients {
        if Some(member.id.as_str()) == message.from_member_id.as_deref() {
            continue;
        }
        let (delivery, tripped) = deliver_mail(
            db, transport, &member, Some(&message.id), limit,
        )?;
        deliveries.push((member.id, delivery));
        circuit_breaker_tripped |= tripped;
    }
    Ok(SendMessageResult {
        message: store::get_message(db, &message.id)?,
        deliveries,
        circuit_breaker_tripped,
    })
}

/// A pause or the feature switch can land after the work was reserved. Read both again
/// before a paid turn starts. The caller then keeps the work as deferred mail. No lock is
/// held during the delivery, so an agent that stopped reading cannot block a pause.
fn start_wake(
    db: &Database,
    transport: &dyn WakeTransport,
    member: &TeamMemberRecord,
    prompt: &str,
    permit: TurnPermit,
) -> WakeDelivery {
    start_wake_with_attachments(db, transport, member, prompt, &[], permit)
}

fn start_wake_with_attachments(
    db: &Database,
    transport: &dyn WakeTransport,
    member: &TeamMemberRecord,
    prompt: &str,
    attachments: &[crate::acp::AcpAttachment],
    permit: TurnPermit,
) -> WakeDelivery {
    match store::may_start_wake(db, &member.team_id) {
        Ok(true) => transport.deliver_wake_with_attachments(member, prompt, attachments, permit),
        Ok(false) => WakeDelivery::Deferred { reason: "团队已暂停，消息已保留在收件箱".into() },
        Err(reason) => WakeDelivery::Deferred { reason },
    }
}

fn deliver_mail(
    db: &Database,
    transport: &dyn WakeTransport,
    member: &TeamMemberRecord,
    immediate: Option<&str>,
    max_concurrency: u32,
) -> Result<(WakeDelivery, bool), String> {
    let deferred = |reason: &str| WakeDelivery::Deferred { reason: reason.to_owned() };
    if !matches!(member.status, MemberStatus::Idle | MemberStatus::Busy) {
        return Ok((deferred("成员暂不可用，消息已保留在收件箱"), false));
    }
    if transport.is_member_waiting_approval(member) {
        store::set_member_status(db, &member.team_id, &member.id, MemberStatus::WaitingApproval)?;
        return Ok((deferred("等待人工审批，消息已保留在收件箱"), false));
    }
    if !transport.can_receive_mail(member) {
        return Ok((deferred("会话尚未就绪，消息已保留在收件箱"), false));
    }
    let Ok(permit) = TurnPermit::acquire(&member.team_id, &member.id, max_concurrency) else {
        return Ok((deferred("已达自动唤醒并发上限，消息已保留在收件箱"), false));
    };
    let batch = match store::begin_delivery(db, member, immediate)? {
        store::WakeReservation::Empty => return Ok((deferred("当前无可自动投递的消息"), false)),
        store::WakeReservation::Tripped => return Ok((deferred("已达到团队开销上限"), true)),
        store::WakeReservation::Reserved(batch) => batch,
    };
    let prompt = format_mailbox_batch(member, &batch);
    let attachments = super::collect_message_attachments(&batch);
    let outcome = start_wake_with_attachments(db, transport, member, &prompt, &attachments, permit);
    let delivered = matches!(outcome, WakeDelivery::Delivered | WakeDelivery::Queued);
    let tripped = store::finish_delivery(db, member, &batch, delivered.then_some(prompt.len()))?;
    if delivered && !attachments.is_empty() {
        for msg in &batch {
            if !store::has_pending_acp_receipts(db, &msg.id).unwrap_or(true) {
                super::clear_message_attachments(&msg.id);
            }
        }
    }
    Ok((outcome, tripped))
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DispatchCycleResult {
    pub dispatched_tasks: Vec<String>,
    pub lead_kicked_off: bool,
    pub mailbox_wakes: usize,
    pub budget_tripped: bool,
}

/// If the team is active, has zero tasks, and has not yet kicked off its Lead,
/// wake an idle bound Lead member once with a compact kickoff prompt carrying
/// `team.goal` and `lead.role_prompt`. Tracked idempotently in SQLite so
/// concurrent binds or subsequent idle events never double-fire.
fn try_kickoff_lead_if_empty(
    db: &Database,
    transport: &dyn WakeTransport,
    detail: &store::DispatchSnapshot,
) -> Result<bool, String> {
    let team_id = &detail.team.id;
    if detail.team.goal.trim().is_empty() {
        return Ok(false);
    }
    let Some(lead) = detail.members.iter().find(|m| {
        m.is_lead
            && !transport.is_member_waiting_approval(m)
            && transport.is_member_idle_for_dispatch(m)
    }) else {
        return Ok(false);
    };
    let Ok(permit) = TurnPermit::acquire(team_id, &lead.id, detail.team.max_concurrency) else {
        return Ok(false);
    };
    if !store::try_claim_lead_kickoff(db, lead)? {
        return Ok(false);
    }
    let prompt = format_lead_kickoff_prompt(&detail.team, lead, &detail.members);
    let initial_attachments = super::peek_initial_attachments(team_id);
    let delivery =
        start_wake_with_attachments(db, transport, lead, &prompt, &initial_attachments, permit);
    let delivered = matches!(delivery, WakeDelivery::Delivered | WakeDelivery::Queued);
    store::finish_wake(db, lead, None, delivered.then_some(prompt.len()))?;
    if delivered {
        let _ = super::take_initial_attachments(team_id);
    } else {
        let bounded = dag::truncate_utf8(&prompt, dag::MAX_MAILBOX_BODY_BYTES).to_owned();
        let fallback = store::insert_mailbox(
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
        )?;
        let staged = super::take_initial_attachments(team_id);
        if !staged.is_empty() {
            super::stage_message_attachments(team_id, &fallback.id, staged);
        }
    }
    Ok(true)
}

/// Mail first. A member who receives a batch does not also get a new task
/// in the same dispatch cycle. The next idle event resumes the DAG.
pub fn dispatch_ready_or_kickoff(
    db: &Database,
    transport: &dyn WakeTransport,
    team_id: &str,
) -> Result<DispatchCycleResult, String> {
    dispatch_cycle(db, transport, team_id, true, false, None)
}

pub fn try_auto_dispatch_ready_tasks(
    db: &Database,
    transport: &dyn WakeTransport,
    team_id: &str,
) -> Result<Vec<String>, String> {
    Ok(dispatch_cycle(db, transport, team_id, false, false, None)?.dispatched_tasks)
}

/// Explicitly dispatch one or all `ready` tasks when requested by the user
/// (e.g. confirming dispatch in `semi_auto` or manually dispatching in `manual`).
pub fn dispatch_ready_explicit(
    db: &Database,
    transport: &dyn WakeTransport,
    team_id: &str,
    only_task_id: Option<&str>,
) -> Result<Vec<String>, String> {
    Ok(dispatch_cycle(db, transport, team_id, false, true, only_task_id)?.dispatched_tasks)
}

fn dispatch_cycle(
    db: &Database,
    transport: &dyn WakeTransport,
    team_id: &str,
    on_idle: bool,
    explicit: bool,
    only_task_id: Option<&str>,
) -> Result<DispatchCycleResult, String> {
    let mut cycle = DispatchCycleResult::default();
    let detail = store::dispatch_snapshot(db, team_id, on_idle)?;
    if detail.team.status != TeamStatus::Active {
        return Ok(cycle);
    }
    let is_auto = detail.team.orchestration_mode() == OrchestrationMode::Auto;
    // In semi_auto/manual modes, keep automatic task dispatch and Lead kickoff
    // disabled, while still allowing deferred human commands and recovery
    // summaries (`from_member_id IS NULL`) to drain on idle/recovery.
    if !is_auto && !explicit && !(on_idle && !detail.deferred.is_empty()) {
        return Ok(cycle);
    }
    if let Some(reason) = detail.team.exhausted_budget() {
        store::update_team_status(db, team_id, TeamStatus::WaitingHuman, Some(&reason))?;
        cycle.budget_tripped = true;
        return Ok(cycle);
    }
    let mut used_members = std::collections::HashSet::new();
    if on_idle {
        for member in &detail.members {
            if !detail.deferred.contains(&member.id) {
                continue;
            }
            let (delivery, tripped) = deliver_mail(db, transport, member, None, detail.team.max_concurrency)?;
            if matches!(delivery, WakeDelivery::Delivered | WakeDelivery::Queued) {
                cycle.mailbox_wakes += 1;
                used_members.insert(member.id.clone());
            }
            if tripped {
                cycle.budget_tripped = true;
                return Ok(cycle);
            }
        }
        if is_auto
            && detail.board_empty
            && !detail.members.iter().any(|m| m.is_lead && used_members.contains(&m.id))
        {
            cycle.lead_kicked_off = try_kickoff_lead_if_empty(db, transport, &detail)?;
        }
    }
    if (!is_auto && !explicit) || !detail.has_ready {
        return Ok(cycle);
    }

    // Try other idle members when an unassigned task collides with a lease
    // in the first member's worktree. Keep the Lead as the last resort.
    let mut members: Vec<_> = detail.members.iter()
        .filter(|m| !used_members.contains(&m.id) && !transport.is_member_waiting_approval(m)
            && transport.is_member_idle_for_dispatch(m))
        .collect();
    members.sort_by_key(|member| member.is_lead);
    if members.is_empty() {
        return Ok(cycle);
    }
    let mut leases = store::LeaseIndex::load(db, team_id)?;
    let mut after = None;
    while !members.is_empty() {
        let idle = members.iter().map(|member| member.id.as_str()).collect::<Vec<_>>();
        let mut page = store::dispatch_candidates(db, team_id, &idle, after.as_ref())?;
        'tasks: for task in &page {
            if only_task_id.is_some_and(|wanted| wanted != task.id) {
                continue;
            }
            let paths = if leases.is_empty() || task.paths_json == "[]" {
                Vec::new()
            } else {
                store::decode_owned_paths(&task.paths_json)?
            };
            for index in 0..members.len() {
                let member = members[index];
                if task.assigned_member_id.as_ref().is_some_and(|id| id != &member.id)
                    || task.reviewer_id.as_ref() == Some(&member.id) {
                    continue;
                }
                if !paths.is_empty() && leases.first(
                    &store::effective_member_worktree(&detail.team, member), &task.id, &paths,
                ).is_some() {
                    continue;
                }
                let permit = match TurnPermit::acquire(team_id, &member.id, detail.team.max_concurrency) {
                    Ok(permit) => permit,
                    Err(Unavailable::Full) => return Ok(cycle),
                    Err(Unavailable::MemberBusy) => continue,
                };
                match store::claim_for_dispatch(db, &task.id, member)? {
                    ClaimOutcome::Claimed { contract, leases: acquired, .. } => {
                        leases.extend(acquired);
                        let prompt = format_task_contract_prompt(member, &contract);
                        let delivery = start_wake(db, transport, member, &prompt, permit);
                        let delivered = matches!(delivery, WakeDelivery::Delivered | WakeDelivery::Queued);
                        cycle.budget_tripped = store::finish_wake(db, member, Some(&task.id), delivered.then_some(prompt.len()))?;
                        if !delivered {
                            // Persist as deferred handoff message so the member/user can see it in inbox.
                            let bounded = dag::truncate_utf8(&prompt, dag::MAX_MAILBOX_BODY_BYTES).to_owned();
                            store::insert_mailbox(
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
                            )?;
                        }
                        members.remove(index);
                        cycle.dispatched_tasks.push(task.id.clone());
                        if cycle.budget_tripped || members.is_empty() {
                            return Ok(cycle);
                        }
                        continue 'tasks;
                    }
                    ClaimOutcome::CircuitBreaker { .. } => {
                        cycle.budget_tripped = true;
                        return Ok(cycle);
                    }
                    ClaimOutcome::ConcurrencyLimit { .. }
                    | ClaimOutcome::TeamNotActive { .. } => return Ok(cycle),
                    ClaimOutcome::LeaseConflict { .. } | ClaimOutcome::AlreadyClaimed { .. } => continue,
                }
            }
        }

        if page.len() < store::DISPATCH_PAGE_SIZE {
            break;
        }
        after = page.pop();
    }
    Ok(cycle)
}
