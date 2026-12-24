//! Claude Code (`claude-agent-acp`) ACP protocol dialect normalization.
//!
//! Normalizes v1/replay `TodoWrite`, `TaskCreate`/`TaskUpdate`, and
//! `Agent`/`Task` tool calls into the shared 5-state Plan and reference-backed
//! Subagent domain items so they coexist seamlessly (without duplication) with
//! native v2 `plan_update` and `subagent_update` streams.

use crate::adapters::event_fields::str_any;
use serde_json::Value;

use crate::acp::capabilities::{
    merge_usage_meta, normalize_plan_priority, normalize_plan_status, parse_model_usage_list,
    AcpPlanEntry, AcpUsageMeta,
};
use crate::acp::timeline::cap;
use crate::adapters::{AcpAdapterProjection, AcpSubagentProjection};

const MAX_PLAN_ENTRIES: usize = 200;

fn raw_input_object(update: &Value) -> Option<Value> {
    let raw = update.get("rawInput").filter(|field| !field.is_null()).or_else(|| update.get("input"))?;
    match raw {
        Value::Object(_) => Some(raw.clone()),
        Value::String(text) => serde_json::from_str::<Value>(text).ok().filter(Value::is_object),
        _ => None,
    }
}

fn raw_output_object(update: &Value) -> Option<Value> {
    let raw = update.get("rawOutput").filter(|field| !field.is_null()).or_else(|| update.get("output"))?;
    match raw {
        Value::Object(_) => Some(raw.clone()),
        Value::String(text) => serde_json::from_str::<Value>(text).ok().filter(Value::is_object),
        _ => None,
    }
}

fn tool_name(update: &Value) -> Option<String> {
    let meta = update.get("_meta");
    let raw = meta
        .and_then(|m| m.get("claudeCode"))
        .and_then(|cc| str_any(cc, &["toolName", "name"]))
        .or_else(|| meta.and_then(|m| str_any(m, &["toolName", "name"])))
        .or_else(|| str_any(update, &["toolName", "name"]))
        .or_else(|| {
            let title = str_any(update, &["title"])?;
            let head = title.split([':', '(', ' ']).next().unwrap_or(title).trim();
            (!head.is_empty()).then_some(head)
        })?;
    Some(raw.to_ascii_lowercase())
}

fn tool_status_to_subagent_state(status: Option<&str>) -> Option<String> {
    match status?.trim().to_ascii_lowercase().as_str() {
        "completed" | "done" | "idle" => Some("idle".into()),
        "failed" | "error" => Some("failed".into()),
        "cancelled" | "canceled" => Some("cancelled".into()),
        "in_progress" | "running" | "pending" => Some("running".into()),
        _ => None,
    }
}

fn normalize_todo_write(input: &Value) -> Option<AcpAdapterProjection> {
    let todos = input.get("todos").and_then(Value::as_array)?;
    let entries: Vec<AcpPlanEntry> = todos
        .iter()
        .take(MAX_PLAN_ENTRIES)
        .filter_map(|todo| {
            let content = str_any(todo, &["content", "subject", "title", "activeForm"])?;
            let status = todo
                .get("status")
                .and_then(Value::as_str)
                .map(normalize_plan_status)
                .unwrap_or("pending");
            let priority = normalize_plan_priority(todo.get("priority").and_then(Value::as_str));
            Some(AcpPlanEntry {
                content: cap(content, 2_000).0,
                priority,
                status,
            })
        })
        .collect();
    if entries.is_empty() && !todos.is_empty() {
        return None;
    }
    Some(AcpAdapterProjection::PlanSteps {
        plan_id: String::new(),
        entries,
        markdown: None,
        suppress_tool: true,
    })
}

fn normalize_task_create_or_update(
    is_update: bool,
    update: &Value,
    input: &Value,
    output: Option<&Value>,
) -> Option<AcpAdapterProjection> {
    let task_id = str_any(input, &["taskId", "task_id", "id"])
        .or_else(|| output.and_then(|o| str_any(o, &["taskId", "task_id", "id"])))
        .or_else(|| (!is_update).then(|| str_any(update, &["toolCallId"])).flatten())?;
    let content = str_any(input, &["subject", "content", "title", "description"]).map(|s| cap(s, 2_000).0);
    let status = input
        .get("status")
        .and_then(Value::as_str)
        .map(normalize_plan_status)
        .or_else(|| (!is_update).then_some("pending"));
    let priority = input
        .get("priority")
        .and_then(Value::as_str)
        .map(|p| normalize_plan_priority(Some(p)));
    if is_update && content.is_none() && status.is_none() {
        return None;
    }
    if !is_update && content.is_none() {
        return None;
    }
    Some(AcpAdapterProjection::PlanTaskUpsert {
        plan_id: "tasks".to_owned(),
        task_id: task_id.to_owned(),
        content,
        status,
        priority,
        suppress_tool: true,
    })
}

fn is_async_background_launch(input: Option<&Value>, output: Option<&Value>) -> bool {
    let input_bg = input.is_some_and(|i| {
        i.get("run_in_background").and_then(Value::as_bool) == Some(true)
            || i.get("runInBackground").and_then(Value::as_bool) == Some(true)
    });
    let output_async = output.is_some_and(|o| {
        o.get("isAsync").and_then(Value::as_bool) == Some(true)
            || o.get("is_async").and_then(Value::as_bool) == Some(true)
            || str_any(o, &["status", "state"]).is_some_and(|s| {
                matches!(
                    s.trim().to_ascii_lowercase().as_str(),
                    "async_launched" | "running" | "in_progress" | "queued"
                )
            })
    });
    if !input_bg && !output_async {
        return false;
    }
    let explicit_terminal = output
        .and_then(|o| str_any(o, &["status", "state"]))
        .is_some_and(|s| {
            matches!(
                s.trim().to_ascii_lowercase().as_str(),
                "completed" | "done" | "idle" | "failed" | "error" | "cancelled" | "canceled"
            )
        });
    !explicit_terminal
}

fn normalize_agent_or_task(
    update: &Value,
    input: Option<&Value>,
    output: Option<&Value>,
) -> Option<AcpAdapterProjection> {
    let call_id = str_any(update, &["toolCallId"]).unwrap_or("");
    let id_keys = ["sessionId", "session_id", "agentId", "agent_id", "subagentSessionId", "resume"];
    let ref_id = output
        .and_then(|o| str_any(o, &id_keys))
        .or_else(|| {
            update
                .get("_meta")
                .and_then(|m| m.get("claudeCode").or(Some(m)))
                .and_then(|o| str_any(o, &id_keys))
        })
        .or_else(|| input.and_then(|i| str_any(i, &id_keys)))
        .map(ToOwned::to_owned);
    let session_id = ref_id
        .clone()
        .or_else(|| (!call_id.is_empty()).then(|| call_id.to_owned()))?;
    let agent_type = input
        .and_then(|i| str_any(i, &["subagent_type", "subagentType", "type"]))
        .map(ToOwned::to_owned);
    let model = input.and_then(|i| str_any(i, &["model"])).map(ToOwned::to_owned);
    let description = input
        .and_then(|i| str_any(i, &["description", "prompt"]))
        .map(|s| cap(s, 1_000).0);
    let title = input
        .and_then(|i| str_any(i, &["description", "name", "subagent_type"]))
        .map(|s| cap(s, 300).0);
    let role = input.and_then(|i| str_any(i, &["name", "role"])).map(ToOwned::to_owned);
    let async_launch = is_async_background_launch(input, output);
    if ref_id.is_none()
        && agent_type.is_none()
        && description.is_none()
        && output.is_none()
        && !async_launch
    {
        return None;
    }
    let tool_state = tool_status_to_subagent_state(update.get("status").and_then(Value::as_str));
    let state = if matches!(tool_state.as_deref(), Some("failed" | "cancelled")) {
        tool_state
    } else if async_launch && matches!(tool_state.as_deref(), Some("idle" | "running") | None) {
        Some("running".to_owned())
    } else {
        tool_state
    };
    let summary = if async_launch {
        output
            .and_then(|o| str_any(o, &["summary", "result"]))
            .map(|s| cap(s, 400).0)
    } else {
        output
            .and_then(|o| str_any(o, &["summary", "result", "content", "text"]))
            .map(|s| cap(s, 400).0)
            .or_else(|| {
                update.get("content").and_then(Value::as_array).and_then(|items| {
                    items.iter().find_map(|item| {
                        item.get("content")
                            .and_then(|c| c.get("text"))
                            .or_else(|| item.get("text"))
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|t| !t.is_empty())
                            .map(|t| cap(t, 400).0)
                    })
                })
            })
    };
    Some(AcpAdapterProjection::SubagentRef {
        subagent: AcpSubagentProjection {
            session_id,
            reference_session_id: ref_id,
            title,
            description,
            role,
            agent_type,
            model,
            workspace: input.and_then(|i| str_any(i, &["cwd", "workspace"])).map(ToOwned::to_owned),
            state,
            summary,
        },
        suppress_tool: true,
    })
}

pub(crate) fn normalize_tool_call(update: &Value) -> Option<AcpAdapterProjection> {
    let input = raw_input_object(update);
    let output = raw_output_object(update);
    let name = tool_name(update)?;
    match name.as_str() {
        "todowrite" | "todo_write" => input.as_ref().and_then(normalize_todo_write),
        "taskcreate" | "task_create" => {
            input
                .as_ref()
                .and_then(|inp| normalize_task_create_or_update(false, update, inp, output.as_ref()))
        }
        "taskupdate" | "task_update" => {
            input
                .as_ref()
                .and_then(|inp| normalize_task_create_or_update(true, update, inp, output.as_ref()))
        }
        "agent" | "task" => normalize_agent_or_task(update, input.as_ref(), output.as_ref()),
        _ => None,
    }
}

pub(crate) fn extract_usage_meta(update: &Value) -> Option<AcpUsageMeta> {
    let meta = update.get("_meta")?;
    let cc = meta.get("claudeCode").unwrap_or(meta);
    let mut parsed = AcpUsageMeta::default();
    if let Some(mu) = cc.get("modelUsage").or_else(|| cc.get("model_usage")) {
        parsed.model_usage = parse_model_usage_list(mu);
    }
    parsed.subagent_tokens = cc
        .get("subagentTokens")
        .or_else(|| cc.get("subagent_tokens"))
        .or_else(|| {
            cc.get("subagentUsage")
                .and_then(|u| u.get("totalTokens").or_else(|| u.get("total_tokens")))
        })
        .and_then(Value::as_u64);
    merge_usage_meta(None, Some(parsed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn agent_background_launch_keeps_running_on_tool_completion() {
        let by_input = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "cc-bg-1",
            "title": "Agent",
            "status": "completed",
            "_meta": { "claudeCode": { "toolName": "Agent" } },
            "rawInput": {
                "description": "Audit tests",
                "subagent_type": "Explore",
                "run_in_background": true
            },
            "rawOutput": { "agentId": "cc-sub-bg-1" }
        });
        match normalize_tool_call(&by_input) {
            Some(AcpAdapterProjection::SubagentRef { subagent, suppress_tool }) => {
                assert!(suppress_tool);
                assert_eq!(subagent.session_id, "cc-sub-bg-1");
                assert_eq!(subagent.state.as_deref(), Some("running"));
            }
            other => panic!("expected running SubagentRef for run_in_background, got {other:?}"),
        }

        let by_output_async = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "cc-bg-2",
            "title": "Agent",
            "status": "completed",
            "rawOutput": {
                "agentId": "cc-sub-bg-2",
                "isAsync": true,
                "status": "async_launched"
            }
        });
        match normalize_tool_call(&by_output_async) {
            Some(AcpAdapterProjection::SubagentRef { subagent, .. }) => {
                assert_eq!(subagent.session_id, "cc-sub-bg-2");
                assert_eq!(subagent.state.as_deref(), Some("running"));
            }
            other => panic!("expected running SubagentRef for isAsync/async_launched, got {other:?}"),
        }

        // Tool failure still reports failed even when run_in_background is true.
        let failed = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "cc-bg-3",
            "title": "Agent",
            "status": "failed",
            "rawInput": { "description": "Audit", "run_in_background": true }
        });
        match normalize_tool_call(&failed) {
            Some(AcpAdapterProjection::SubagentRef { subagent, .. }) => {
                assert_eq!(subagent.state.as_deref(), Some("failed"));
            }
            other => panic!("expected failed SubagentRef, got {other:?}"),
        }
    }

    #[test]
    fn agent_background_launch_handles_sparse_and_plain_text_completion() {
        // Enriched sparse completion carries only run_in_background in rawInput (no description/subagent_type/rawOutput).
        let sparse_completed = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "cc-bg-sparse-1",
            "title": "Agent",
            "status": "completed",
            "_meta": { "claudeCode": { "toolName": "Agent" } },
            "rawInput": { "run_in_background": true }
        });
        match normalize_tool_call(&sparse_completed) {
            Some(AcpAdapterProjection::SubagentRef { subagent, suppress_tool }) => {
                assert!(suppress_tool);
                assert_eq!(subagent.session_id, "cc-bg-sparse-1");
                assert_eq!(subagent.state.as_deref(), Some("running"));
                assert_eq!(subagent.summary, None);
            }
            other => panic!("expected running SubagentRef for sparse background completion, got {other:?}"),
        }

        // Plain-text (non-JSON) rawOutput on a background Agent completion must also remain running.
        let plain_text_completed = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "cc-bg-plain-1",
            "title": "Agent",
            "status": "completed",
            "_meta": { "claudeCode": { "toolName": "Agent" } },
            "rawInput": { "run_in_background": true },
            "rawOutput": "Background agent started."
        });
        match normalize_tool_call(&plain_text_completed) {
            Some(AcpAdapterProjection::SubagentRef { subagent, suppress_tool }) => {
                assert!(suppress_tool);
                assert_eq!(subagent.session_id, "cc-bg-plain-1");
                assert_eq!(subagent.state.as_deref(), Some("running"));
                assert_eq!(subagent.summary, None);
            }
            other => panic!("expected running SubagentRef for plain-text background completion, got {other:?}"),
        }
    }
}
