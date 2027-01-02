//! Short handoffs for idle members. Full contracts and messages stay in the
//! coordinator, where a member can request a particular item by its ID.

use super::*;
use crate::team::dag::TransportMode;

const MAIL_CONTEXT_BYTES: usize = 4096;
const TASK_CONTEXT_BYTES: usize = 8192;
const ROLE_BYTES: usize = 400;

#[cfg(windows)]
const HELPER: &str = r#"& "$env:CLIORA_TEAM_HELPER" --cliora-internal-team-cli-v1"#;
#[cfg(not(windows))]
const HELPER: &str = r#""$CLIORA_TEAM_HELPER" --cliora-internal-team-cli-v1"#;

fn uses_cli(member: &TeamMemberRecord) -> bool {
    member.transport_mode == TransportMode::CliFallback
        || member.launch_mode == MemberLaunchMode::Terminal
}

fn role(out: &mut String, member: &TeamMemberRecord) {
    let line = member
        .role_prompt
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    field(out, "角色说明", &line, ROLE_BYTES);
    if line.len() > ROLE_BYTES {
        let status = if uses_cli(member) { format!("{HELPER} status") } else { "team_status".into() };
        out.push_str(&format!("完整职责见 {status} 的 myInstructions。\n"));
    }
}

fn field(out: &mut String, label: &str, text: &str, limit: usize) {
    let text = text.trim();
    if text.is_empty() {
        return;
    }
    out.push_str(label);
    out.push('：');
    out.push_str(dag::truncate_utf8(text, limit));
    if text.len() > limit {
        out.push('…');
    }
    out.push('\n');
}

fn context_tool(member: &TeamMemberRecord, id: &str) -> String {
    if uses_cli(member) {
        format!("{HELPER} context --task {id}")
    } else {
        format!("task_context(taskId={id})")
    }
}

pub(super) fn review_handoff(
    task: &TeamTaskRecord,
    reviewer: &TeamMemberRecord,
    instructions: Option<&str>,
) -> String {
    let decision = if uses_cli(reviewer) {
        format!(
            "{HELPER} complete --task {} --summary <摘要> --review-decision approve|reject",
            task.id
        )
    } else {
        "complete_task 提交 reviewerDecision=approve|reject".to_owned()
    };
    let mut body = format!(
        "复核任务 [{}]「{}」，请用 {decision}。\n完整契约与产物见 {}。\n",
        task.id,
        task.title,
        context_tool(reviewer, &task.id)
    );
    let paths = task.owned_paths.join(", ");
    let criteria = task.acceptance_criteria.join(" / ");
    for (label, text, limit) in [
        (
            "产物目录",
            task.execution_root.as_deref().unwrap_or_default(),
            480,
        ),
        ("目标", task.goal.as_str(), 300),
        ("负责路径", &paths, 450),
        ("验收标准", &criteria, 660),
        ("复核重点", instructions.unwrap_or_default(), 340),
        ("产物摘要", task.result_summary.as_str(), 700),
    ] {
        field(&mut body, label, text, limit);
    }
    body
}

fn inbox_hint(member: &TeamMemberRecord) -> String {
    if uses_cli(member) {
        format!("{HELPER} inbox --id <消息ID>")
    } else {
        "read_inbox(messageId=消息ID)".into()
    }
}

pub(super) fn format_mailbox_batch(
    member: &TeamMemberRecord,
    messages: &[TeamMailboxRecord],
) -> String {
    if let [message] = messages {
        let prompt = format_mailbox_wake_prompt(member, message);
        if prompt.len() <= MAIL_CONTEXT_BYTES {
            return prompt;
        }
    }
    let mut out = format!(
        "[Cliora Team Mailbox] {} 条消息，请在同一轮处理。\n",
        messages.len()
    );
    let footer = format!(
        "全文按需调用 {}。合并处理，仅回复必要结果或阻塞项。知会无需回执，无需轮询。",
        inbox_hint(member)
    );
    let per_message = MAIL_CONTEXT_BYTES.saturating_sub(out.len() + footer.len()) / messages.len().max(1);
    for msg in messages {
        let from = msg.from_member_id.as_deref().unwrap_or("system");
        let task = msg.task_id.as_deref().unwrap_or("-");
        let line = format!(
            "[id={} from={from} task={task}] {} {}",
            msg.id, msg.subject, msg.body
        );
        out.push_str(dag::truncate_utf8(&line, per_message.saturating_sub(8)));
        if line.len() > per_message.saturating_sub(8) {
            out.push('…');
        }
        out.push('\n');
    }
    out.push_str(&footer);
    debug_assert!(out.len() <= MAIL_CONTEXT_BYTES);
    out
}

pub fn format_mailbox_wake_prompt(member: &TeamMemberRecord, msg: &TeamMailboxRecord) -> String {
    let from = msg.from_member_id.as_deref().unwrap_or("system");
    let task = msg
        .task_id
        .as_deref()
        .map(|id| format!(" | taskId={id}"))
        .unwrap_or_default();
    let subject = if msg.subject.is_empty() {
        String::new()
    } else {
        format!(" [{}]", msg.subject)
    };
    let reply = if uses_cli(member) {
        format!("用 {HELPER} send 或 complete")
    } else {
        "用 complete_task 或 send_message".into()
    };
    format!(
        "[Cliora Team Mailbox from={from}{task} id={}]{subject}\n{}\n\n知会无需回执。仅在有结果或阻塞项时{reply}，不要重复广播。",
        msg.id, msg.body
    )
}

pub fn format_task_contract_prompt(member: &TeamMemberRecord, contract: &TaskContract) -> String {
    let id = &contract.task_id;
    let mut out = String::from("[Cliora Team Task Claimed]\n");
    role(&mut out, member);
    out.push_str(&format!("taskId={id}\n标题：{}\n", contract.title));
    let paths = contract.owned_paths.join(", ");
    let criteria = contract.acceptance_criteria.join("\n- ");
    let feedback = if uses_cli(member) {
        format!("{HELPER} complete --task {id} --summary <摘要>")
    } else {
        "complete_task".into()
    };
    let footer = format!("完成后用 {feedback} 提交结果、改动路径、验证和遗留问题。无需另发进度或轮询。");
    let fields = [
        ("目标", contract.goal.as_str()),
        ("负责路径范围（ownedPaths）", paths.as_str()),
        ("验收标准", criteria.as_str()),
        ("上游产物摘要", contract.upstream_summary.as_str()),
    ];
    let size: usize = fields
        .iter()
        .map(|(label, value)| label.len() + value.len() + 4)
        .sum();
    if out.len() + size + footer.len() <= TASK_CONTEXT_BYTES {
        for (label, value) in fields {
            field(&mut out, label, value, usize::MAX);
        }
    } else {
        // Never present partial path patterns as write authorization.
        out.push_str(&format!(
            "以下为摘要，动手前请用 {} 获取完整范围和验收标准。\n",
            context_tool(member, id)
        ));
        field(&mut out, "目标", &contract.goal, 1400);
        if paths.len() <= 1200 {
            field(&mut out, "负责路径范围（ownedPaths）", &paths, 1200);
        } else {
            out.push_str(&format!(
                "负责路径范围（ownedPaths）共 {} 项，请查看完整契约。\n",
                contract.owned_paths.len()
            ));
        }
        field(&mut out, "验收标准", &criteria, 1300);
        field(&mut out, "上游产物摘要", &contract.upstream_summary, 2500);
    }
    out.push_str(&footer);
    debug_assert!(out.len() <= TASK_CONTEXT_BYTES);
    out
}

pub fn format_lead_kickoff_prompt(
    team: &TeamRecord,
    lead: &TeamMemberRecord,
    members: &[TeamMemberRecord],
) -> String {
    let mut out = format!(
        "[Cliora Team Kickoff] team={} ({})\n团队目标：{}\n",
        team.name, team.id, team.goal
    );
    role(&mut out, lead);
    out.push_str("团队成员：\n");
    for member in members {
        let dir_mode = if member.shared_directory {
            "shared_dir"
        } else {
            "worktree"
        };
        let lead_tag = if member.is_lead { ", lead" } else { "" };
        let line = format!(
            "- {} (memberId={}, role={}, mode={}, {}{})\n",
            member.name,
            member.id,
            member.role,
            member.launch_mode.as_str(),
            dir_mode,
            lead_tag
        );
        if out.len() + line.len() > TASK_CONTEXT_BYTES - 800 {
            let roster = if uses_cli(lead) {
                format!("{HELPER} status")
            } else {
                "team_status".into()
            };
            out.push_str(&format!("完整成员表请调用 {roster}。\n"));
            break;
        }
        out.push_str(&line);
    }
    let create = if uses_cli(lead) {
        format!("{HELPER} create-task --json <任务数组> --request-id kickoff")
    } else {
        "create_tasks（requestId=kickoff）".into()
    };
    out.push_str(&format!(
        "任务板为空。按可独立验收的成果拆分 DAG，简单目标只建一个任务。调用 {create} 批量创建（clientKey、title、goal、dependsOn、ownedPaths、acceptanceCriteria，可选 assignedMemberId 或 reviewer 门禁）。最大并发 {}。独立任务并行，重叠写入用依赖串行。协调器负责派发，无需广播或轮询。", team.max_concurrency
    ));
    debug_assert!(out.len() <= TASK_CONTEXT_BYTES);
    out
}

/// Bounded (<= 4 KiB) zero-secret breakpoint summary delivered when a member's
/// native session cannot be resumed after restart and degrades to a fresh session
/// in the same worktree.
pub fn format_recovery_breakpoint_summary(
    team: &TeamRecord,
    member: &TeamMemberRecord,
    interrupted_tasks: &[TeamTaskRecord],
    unread_messages: &[TeamMailboxRecord],
) -> String {
    const LIMIT: usize = 4096;
    let mut out = format!(
        "[Cliora Team Recovery] 已在原工作目录重启会话（原会话未能原生续接）。\n团队：{}\n",
        super::super::redact_team_text(&team.name)
    );
    let goal = super::super::redact_team_text(&team.goal);
    field(&mut out, "团队目标", &goal, 600);
    let role_line = super::super::redact_team_text(&member.role_prompt)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    field(&mut out, "成员职责", &role_line, 360);
    if !interrupted_tasks.is_empty() {
        out.push_str("中断前相关任务：\n");
        for task in interrupted_tasks.iter().take(6) {
            let title = super::super::redact_team_text(&task.title);
            let reason = super::super::redact_team_text(task.status_reason.as_deref().unwrap_or(""));
            let line = format!(
                "- [{}] {} ({}){}\n",
                task.id,
                dag::truncate_utf8(&title, 160),
                task.status.as_str(),
                if reason.is_empty() {
                    String::new()
                } else {
                    format!("：{}", dag::truncate_utf8(&reason, 120))
                }
            );
            if out.len() + line.len() > LIMIT - 900 {
                break;
            }
            out.push_str(&line);
        }
    }
    if !unread_messages.is_empty() {
        out.push_str("未读消息概要：\n");
        for msg in unread_messages.iter().take(6) {
            let subject = super::super::redact_team_text(&msg.subject);
            let body = super::super::redact_team_text(&msg.body);
            let preview = if subject.is_empty() {
                dag::truncate_utf8(&body, 180).to_owned()
            } else {
                format!(
                    "{} — {}",
                    dag::truncate_utf8(&subject, 80),
                    dag::truncate_utf8(&body, 120)
                )
            };
            let line = format!("- [id={}] {}\n", msg.id, preview);
            if out.len() + line.len() > LIMIT - 240 {
                break;
            }
            out.push_str(&line);
        }
    }
    let next_hint = if uses_cli(member) {
        format!("请先调用 {HELPER} status 与 {HELPER} inbox 查看当前任务和最新消息再继续。")
    } else {
        "请先调用 team_status 与 read_inbox 查看当前任务和最新消息再继续。".to_owned()
    };
    if out.len() + next_hint.len() <= LIMIT {
        out.push_str(&next_hint);
    }
    let sanitized = super::super::redact_team_text(&out);
    dag::truncate_utf8(&sanitized, LIMIT).to_owned()
}
