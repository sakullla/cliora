//! Thin CLI helper for Agent Team coordination (Terminal PTY & non-MCP fallback).
//!
//! Invoked early before Tauri starts:
//! `cliora --cliora-internal-team-cli-v1 <subcommand> [options]`
//!
//! Reads per-session `CLIORA_TEAM_SOCKET` and `CLIORA_TEAM_TOKEN` from the
//! process environment (or `--socket` / `--token`), never opens SQLite or
//! `CredentialStore`, and prints one JSON document to stdout.

use serde_json::{json, Value};

use crate::team::ipc::{self, TeamIpcOperation, TeamIpcResponse};
use crate::team::store::CreateTeamTaskInput;
use crate::team::{ENV_TEAM_SOCKET, ENV_TEAM_TOKEN};

pub const CLI_ARGUMENT: &str = "--cliora-internal-team-cli-v1";
pub const CODE_USAGE: &str = "usage_invalid";

const USAGE: &str = "\
用法：cliora --cliora-internal-team-cli-v1 [--socket <path>] [--token <token>] <命令> [参数]

命令：
  status [--offset <偏移量>]                     查看团队状态，分页读取成员、任务与租约
  list-ready [--offset <偏移量>]                 分页列出可认领的任务摘要
  context --task <任务ID>                         查看任务契约、前置依赖及产物
  create-task --title <标题> [--goal <目标>] [--owned-path <路径>...] [--depends-on <任务ID>...] [--criteria <验收>...] [--assign <成员ID>]
  create-task --json <JSON数组>                   批量创建带依赖的 DAG 任务
  update-task --task <任务ID> --json <JSON对象>   Lead 修改未开始任务，需提供 expectedUpdatedAt
  claim --task <任务ID>                           原子认领就绪任务并获取路径租约
  complete --task <任务ID> --summary <摘要> [--review-decision approve|reject] [--review-notes <说明>]
  send [--inbox-only] [--to <成员ID>] [--task <任务ID>] [--subject <主题>] --body <正文>
  inbox [--include-read] [--id <消息ID> | --before <消息ID>]          拉取当前成员的收件箱或单条原文
  知会消息可用 --inbox-only 仅入箱，不唤醒成员。
  create-task 和 send 可带 --request-id <唯一ID>，仅在重试相同操作时复用。";

#[derive(Clone, Debug)]
pub struct CliInvocation {
    pub socket: Option<String>,
    pub token: String,
    pub operation: TeamIpcOperation,
}

pub fn parse(args: &[String]) -> Result<CliInvocation, String> {
    if args.is_empty() || args.iter().any(|a| a == "--help" || a == "-h") {
        return Err(String::new());
    }
    let mut socket = std::env::var(ENV_TEAM_SOCKET)
        .ok()
        .filter(|s| !s.trim().is_empty());
    let mut token = std::env::var(ENV_TEAM_TOKEN)
        .ok()
        .filter(|s| !s.trim().is_empty());

    let mut idx = 0;
    while idx < args.len() {
        match args[idx].as_str() {
            "--socket" => {
                idx += 1;
                socket = Some(args.get(idx).cloned().ok_or("--socket 缺少取值")?);
                idx += 1;
            }
            "--token" => {
                idx += 1;
                token = Some(args.get(idx).cloned().ok_or("--token 缺少取值")?);
                idx += 1;
            }
            _ => break,
        }
    }

    let subcommand = args
        .get(idx)
        .map(String::as_str)
        .ok_or_else(|| "缺少子命令".to_owned())?;
    let sub_args = &args[idx + 1..];

    let operation = match subcommand {
        "status" | "list-ready" => {
            let offset = match sub_args {
                [] => 0,
                [flag, value] if flag == "--offset" => value.parse().map_err(|_| "偏移量必须是非负整数")?,
                _ => return Err(format!("{subcommand} 只接受 --offset <偏移量>")),
            };
            if subcommand == "status" {
                TeamIpcOperation::TeamStatus { offset }
            } else {
                TeamIpcOperation::ListReadyTasks { offset }
            }
        }
        "context" => {
            let [flag, id] = sub_args else {
                return Err("context 需要 --task <任务ID>".into());
            };
            if flag != "--task" || id.trim().is_empty() {
                return Err("context 需要 --task <任务ID>".into());
            }
            TeamIpcOperation::TaskContext { task_id: id.clone() }
        }
        "create-task" => parse_create_task(sub_args)?,
        "update-task" => parse_update_task(sub_args)?,
        "claim" => parse_claim(sub_args)?,
        "complete" => parse_complete(sub_args)?,
        "send" => parse_send(sub_args)?,
        "inbox" => parse_inbox(sub_args)?,
        other => return Err(format!("未知子命令：{other}")),
    };

    let token = token.ok_or_else(|| format!("缺少 {ENV_TEAM_TOKEN} 环境变量或 --token 参数"))?;
    Ok(CliInvocation {
        socket,
        token,
        operation,
    })
}

fn take<'a>(iter: &mut std::slice::Iter<'a, String>, flag: &str) -> Result<String, String> {
    iter.next()
        .cloned()
        .ok_or_else(|| format!("{flag} 缺少取值"))
}

fn parse_update_task(args: &[String]) -> Result<TeamIpcOperation, String> {
    let usage = "update-task 需要 --task <任务ID> --json <含 expectedUpdatedAt 的 JSON 对象>";
    let [task_flag, id, json_flag, body] = args else {
        return Err(usage.into());
    };
    if task_flag != "--task" || id.trim().is_empty() || json_flag != "--json" {
        return Err(usage.into());
    }
    let mut patch: serde_json::Map<String, serde_json::Value> =
        serde_json::from_str(body).map_err(|_| usage)?;
    if patch.insert("taskId".into(), id.clone().into()).is_some() {
        return Err("请仅通过 --task 指定任务".into());
    }
    let patch = serde_json::from_value(patch.into())
        .map_err(|_| "修改字段无效，请检查 expectedUpdatedAt、任务字段及权限")?;
    Ok(TeamIpcOperation::UpdateTask { patch })
}

fn parse_create_task(args: &[String]) -> Result<TeamIpcOperation, String> {
    let mut request_id = None;
    let mut json_raw: Option<String> = None;
    let mut title: Option<String> = None;
    let mut goal = String::new();
    let mut priority = 0i32;
    let mut assigned: Option<String> = None;
    let mut depends_on = Vec::new();
    let mut owned_paths = Vec::new();
    let mut criteria = Vec::new();

    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--request-id" => request_id = Some(take(&mut iter, "--request-id")?),
            "--json" => json_raw = Some(take(&mut iter, "--json")?),
            "--title" => title = Some(take(&mut iter, "--title")?),
            "--goal" => goal = take(&mut iter, "--goal")?,
            "--priority" => {
                let raw = take(&mut iter, "--priority")?;
                priority = raw.parse::<i32>().map_err(|_| "--priority 必须为整数")?;
            }
            "--assign" => assigned = Some(take(&mut iter, "--assign")?),
            "--depends-on" => depends_on.push(take(&mut iter, "--depends-on")?),
            "--owned-path" => owned_paths.push(take(&mut iter, "--owned-path")?),
            "--criteria" => criteria.push(take(&mut iter, "--criteria")?),
            other => return Err(format!("create-task 未知参数：{other}")),
        }
    }

    if let Some(raw) = json_raw {
        let tasks: Vec<CreateTeamTaskInput> =
            serde_json::from_str(&raw).map_err(|e| format!("--json 解析失败：{e}"))?;
        return Ok(TeamIpcOperation::CreateTasks { tasks, request_id });
    }
    let title = title.ok_or("create-task 需要 --title 或 --json")?;
    Ok(TeamIpcOperation::CreateTasks {
        request_id,
        tasks: vec![CreateTeamTaskInput {
            client_key: None,
            title,
            goal,
            priority,
            assigned_member_id: assigned,
            depends_on,
            owned_paths,
            acceptance_criteria: criteria,
            verification_gate: None,
            max_retries: None,
        }],
    })
}

fn parse_claim(args: &[String]) -> Result<TeamIpcOperation, String> {
    let mut task_id: Option<String> = None;
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--task" => task_id = Some(take(&mut iter, "--task")?),
            other => return Err(format!("claim 未知参数：{other}")),
        }
    }
    Ok(TeamIpcOperation::ClaimTask {
        task_id: task_id.ok_or("claim 需要 --task <任务ID>")?,
    })
}

fn parse_complete(args: &[String]) -> Result<TeamIpcOperation, String> {
    let mut task_id: Option<String> = None;
    let mut summary = String::new();
    let mut reviewer_decision: Option<String> = None;
    let mut reviewer_notes: Option<String> = None;
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--task" => task_id = Some(take(&mut iter, "--task")?),
            "--summary" => summary = take(&mut iter, "--summary")?,
            "--review-decision" => reviewer_decision = Some(take(&mut iter, "--review-decision")?),
            "--review-notes" => reviewer_notes = Some(take(&mut iter, "--review-notes")?),
            other => return Err(format!("complete 未知参数：{other}")),
        }
    }
    Ok(TeamIpcOperation::CompleteTask {
        task_id: task_id.ok_or("complete 需要 --task <任务ID>")?,
        result_summary: summary,
        reviewer_decision,
        reviewer_notes,
    })
}

fn parse_send(args: &[String]) -> Result<TeamIpcOperation, String> {
    let mut request_id = None;
    let mut inbox_only = false;
    let mut to_member_id: Option<String> = None;
    let mut task_id: Option<String> = None;
    let mut subject: Option<String> = None;
    let mut body: Option<String> = None;
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--inbox-only" => inbox_only = true,
            "--request-id" => request_id = Some(take(&mut iter, "--request-id")?),
            "--to" => to_member_id = Some(take(&mut iter, "--to")?),
            "--task" => task_id = Some(take(&mut iter, "--task")?),
            "--subject" => subject = Some(take(&mut iter, "--subject")?),
            "--body" => body = Some(take(&mut iter, "--body")?),
            other => return Err(format!("send 未知参数：{other}")),
        }
    }
    Ok(TeamIpcOperation::SendMessage {
        inbox_only,
        request_id,
        to_member_id,
        task_id,
        subject,
        body: body.ok_or("send 需要 --body <正文>")?,
    })
}

fn parse_inbox(args: &[String]) -> Result<TeamIpcOperation, String> {
    let mut include_read = false;
    let mut message_id = None;
    let mut before_message_id = None;
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--include-read" => include_read = true,
            "--before" => before_message_id = Some(take(&mut iter, "--before")?),
            "--id" => message_id = Some(take(&mut iter, "--id")?),
            other => return Err(format!("inbox 未知参数：{other}")),
        }
    }
    if message_id.is_some() && before_message_id.is_some() {
        return Err("inbox 不能同时使用 --id 和 --before".into());
    }
    Ok(TeamIpcOperation::ReadInbox { include_read, message_id, before_message_id })
}

pub fn response_document(response: &TeamIpcResponse) -> Value {
    if response.ok {
        json!({ "ok": true, "code": response.code, "data": response.data })
    } else {
        json!({ "ok": false, "code": response.code, "message": response.message })
    }
}

pub fn execute(invocation: &CliInvocation) -> i32 {
    let response = ipc::call(
        invocation.socket.as_deref(),
        &invocation.token,
        invocation.operation.clone(),
    )
    .unwrap_or_else(|message| TeamIpcResponse::failure(ipc::CODE_OFFLINE, message));
    let ok = response.ok;
    let doc = response_document(&response);
    println!(
        "{}",
        serde_json::to_string(&doc).unwrap_or_else(|_| "{\"ok\":false}".to_owned())
    );
    if ok { 0 } else { 1 }
}

/// Early entry point called from `main.rs` before Tauri starts.
/// Returns `false` for normal application launch.
pub fn helper_entry() -> bool {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) != Some(CLI_ARGUMENT) {
        return false;
    }
    let code = match parse(&args[1..]) {
        Ok(invocation) => execute(&invocation),
        Err(message) => {
            if message.is_empty() {
                eprintln!("{USAGE}");
                0
            } else {
                eprintln!("{message}\n\n{USAGE}");
                let doc = json!({ "ok": false, "code": CODE_USAGE, "message": message });
                println!("{}", serde_json::to_string(&doc).unwrap_or_default());
                2
            }
        }
    };
    std::process::exit(code);
}
