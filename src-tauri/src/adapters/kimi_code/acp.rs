//! Kimi Code (`kimi acp`) ACP protocol dialect normalization.
//!
//! Normalizes Kimi Code-native `SetTodoList`/`todo_write` plans, `Task`/`subagent`
//! delegated agents, `ask_user` prompts, `context/compacted` notifications, and
//! `_meta.kimi` usage metadata strictly inside the Kimi Code adapter so shared
//! `src-tauri/src/acp/` remains CLI-agnostic.

use serde_json::Value;

use crate::acp::capabilities::{
    merge_usage_meta, normalize_plan_priority, normalize_plan_status, parse_model_usage_list,
    AcpPlanEntry, AcpUsageMeta,
};
use crate::acp::timeline::cap;
use crate::adapters::{AcpAdapterProjection, AcpSubagentProjection};

const MAX_PLAN_ENTRIES: usize = 200;

fn raw_input_object(update: &Value) -> Option<Value> {
    let raw = update
        .get("rawInput")
        .or_else(|| update.get("input"))
        .or_else(|| update.get("args"))?;
    match raw {
        Value::Object(_) => Some(raw.clone()),
        Value::String(text) => serde_json::from_str::<Value>(text)
            .ok()
            .filter(Value::is_object),
        _ => None,
    }
}

fn raw_output_object(update: &Value) -> Option<Value> {
    let raw = update.get("rawOutput").or_else(|| update.get("output"))?;
    match raw {
        Value::Object(_) => Some(raw.clone()),
        Value::String(text) => serde_json::from_str::<Value>(text)
            .ok()
            .filter(Value::is_object),
        _ => None,
    }
}

fn str_any<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|key| value.get(*key).and_then(Value::as_str))
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

fn kimi_meta(value: &Value) -> Option<&Value> {
    let meta = value.get("_meta")?;
    meta.get("kimi")
        .or_else(|| meta.get("kimiCode"))
        .or_else(|| meta.get("kimi_code"))
}

fn tool_name(update: &Value) -> Option<String> {
    let meta = update.get("_meta");
    let raw = kimi_meta(update)
        .and_then(|k| str_any(k, &["toolName", "tool", "name"]))
        .or_else(|| meta.and_then(|m| str_any(m, &["toolName", "name"])))
        .or_else(|| str_any(update, &["toolName", "name"]))
        .or_else(|| {
            let title = str_any(update, &["title"])?;
            let stripped = title
                .strip_prefix("Run ")
                .or_else(|| title.strip_prefix("run "))
                .unwrap_or(title);
            let head = stripped
                .split([':', '(', ' '])
                .next()
                .unwrap_or(stripped)
                .trim();
            (!head.is_empty()).then_some(head)
        })?;
    Some(raw.to_ascii_lowercase())
}

fn tool_status_to_subagent_state(status: Option<&str>) -> Option<String> {
    match status?.trim().to_ascii_lowercase().as_str() {
        "completed" | "done" | "idle" | "finished" => Some("idle".into()),
        "failed" | "error" | "errored" => Some("failed".into()),
        "cancelled" | "canceled" | "aborted" => Some("cancelled".into()),
        "in_progress" | "running" | "pending" | "active" => Some("running".into()),
        "requires_action" | "waiting" => Some("requires_action".into()),
        _ => None,
    }
}

pub(crate) fn is_user_question(tool: &Value) -> bool {
    if let Some(name) = tool_name(tool) {
        if matches!(
            name.as_str(),
            "ask_user" | "askuser" | "ask_user_question" | "ask_question" | "request_user_input"
        ) {
            return true;
        }
    }
    let kind = tool.get("kind").and_then(Value::as_str);
    if matches!(kind, None | Some("other")) {
        if let Some(input) = raw_input_object(tool) {
            if let Some(questions) = input.get("questions").and_then(Value::as_array) {
                if !questions.is_empty()
                    && questions.iter().all(|q| {
                        str_any(q, &["question", "prompt", "title"]).is_some()
                            && q.get("options").and_then(Value::as_array).is_some()
                    })
                {
                    return true;
                }
            }
        }
    }
    false
}

fn normalize_todo_list(input: &Value) -> Option<AcpAdapterProjection> {
    let list = input
        .get("todos")
        .or_else(|| input.get("items"))
        .or_else(|| input.get("plan"))
        .or_else(|| input.get("steps"))
        .and_then(Value::as_array)?;
    let entries: Vec<AcpPlanEntry> = list
        .iter()
        .take(MAX_PLAN_ENTRIES)
        .filter_map(|item| {
            let content = str_any(item, &["title", "content", "task", "step", "description"])?;
            let status = item
                .get("status")
                .and_then(Value::as_str)
                .map(normalize_plan_status)
                .unwrap_or("pending");
            let priority = normalize_plan_priority(item.get("priority").and_then(Value::as_str));
            Some(AcpPlanEntry {
                content: cap(content, 2_000).0,
                priority,
                status,
            })
        })
        .collect();
    if entries.is_empty() && !list.is_empty() {
        return None;
    }
    let markdown = str_any(input, &["summary", "markdown"]).map(|s| cap(s, 4_000).0);
    Some(AcpAdapterProjection::PlanSteps {
        plan_id: String::new(),
        entries,
        markdown,
        suppress_tool: true,
    })
}

fn normalize_subagent(
    update: &Value,
    input: Option<&Value>,
    output: Option<&Value>,
) -> Option<AcpAdapterProjection> {
    let meta_sub = kimi_meta(update).and_then(|k| k.get("subagent"));
    let call_id = str_any(update, &["toolCallId"]).unwrap_or("");
    let id_keys = [
        "sessionId",
        "session_id",
        "subagentId",
        "subagent_id",
        "agentId",
        "agent_id",
        "taskId",
        "task_id",
    ];
    let ref_id = output
        .and_then(|o| str_any(o, &id_keys))
        .or_else(|| meta_sub.and_then(|s| str_any(s, &id_keys)))
        .or_else(|| input.and_then(|i| str_any(i, &id_keys)))
        .map(ToOwned::to_owned);
    let session_id = ref_id
        .clone()
        .or_else(|| (!call_id.is_empty()).then(|| call_id.to_owned()))?;

    let agent_type = meta_sub
        .and_then(|s| str_any(s, &["agentType", "agent_type", "subagent_name", "subagent_type"]))
        .or_else(|| input.and_then(|i| str_any(i, &["subagent_name", "subagent_type", "agent", "agent_type"])))
        .map(ToOwned::to_owned);
    let description = meta_sub
        .and_then(|s| str_any(s, &["description", "prompt"]))
        .or_else(|| input.and_then(|i| str_any(i, &["prompt", "description", "task"])))
        .map(|s| cap(s, 1_000).0);
    let title = meta_sub
        .and_then(|s| str_any(s, &["title", "name"]))
        .or_else(|| input.and_then(|i| str_any(i, &["description", "title", "subagent_name"])))
        .or(agent_type.as_deref())
        .map(|s| cap(s, 300).0);

    if ref_id.is_none() && agent_type.is_none() && description.is_none() && output.is_none() && meta_sub.is_none() {
        return None;
    }

    let state = meta_sub
        .and_then(|s| str_any(s, &["state", "status"]))
        .and_then(|s| tool_status_to_subagent_state(Some(s)))
        .or_else(|| output.and_then(|o| str_any(o, &["state", "status"])).and_then(|s| tool_status_to_subagent_state(Some(s))))
        .or_else(|| tool_status_to_subagent_state(update.get("status").and_then(Value::as_str)));

    let summary = meta_sub
        .and_then(|s| str_any(s, &["summary", "result"]))
        .or_else(|| output.and_then(|o| str_any(o, &["summary", "result", "text", "output"])))
        .map(|s| cap(s, 400).0);

    Some(AcpAdapterProjection::SubagentRef {
        subagent: AcpSubagentProjection {
            session_id,
            reference_session_id: ref_id,
            title,
            description,
            role: meta_sub
                .and_then(|s| str_any(s, &["role"]))
                .or_else(|| input.and_then(|i| str_any(i, &["role", "subagent_name"])))
                .map(ToOwned::to_owned),
            agent_type,
            model: meta_sub
                .and_then(|s| str_any(s, &["model"]))
                .or_else(|| input.and_then(|i| str_any(i, &["model"])))
                .map(ToOwned::to_owned),
            workspace: meta_sub
                .and_then(|s| str_any(s, &["workspace", "cwd"]))
                .or_else(|| input.and_then(|i| str_any(i, &["workspace", "cwd"])))
                .map(ToOwned::to_owned),
            state,
            summary,
        },
        suppress_tool: true,
    })
}

pub(crate) fn normalize_tool_call(update: &Value) -> Option<AcpAdapterProjection> {
    let input = raw_input_object(update);
    let output = raw_output_object(update);
    let name = tool_name(update);
    if let Some(name) = name.as_deref() {
        match name {
            "settodolist" | "set_todo_list" | "todowrite" | "todo_write" | "update_plan" => {
                return input.as_ref().and_then(normalize_todo_list);
            }
            "task" | "subagent" | "run_subagent" | "delegate_task" => {
                return normalize_subagent(update, input.as_ref(), output.as_ref());
            }
            _ => {}
        }
    }
    if kimi_meta(update)
        .and_then(|k| k.get("subagent"))
        .is_some_and(Value::is_object)
    {
        return normalize_subagent(update, input.as_ref(), output.as_ref());
    }
    None
}

pub(crate) fn normalize_notification(method: &str, params: &Value) -> Option<AcpAdapterProjection> {
    match method {
        "context/compacted" | "session/compacted" | "kimi/compacted" => {
            let compaction_id = str_any(params, &["compactionId", "compaction_id", "sessionId", "session_id"])
                .map(ToOwned::to_owned);
            let summary = str_any(params, &["summary", "message", "text"]).map(|s| cap(s, 4_000).0);
            Some(AcpAdapterProjection::CompactionSettled {
                compaction_id,
                status: "completed",
                summary,
            })
        }
        _ => None,
    }
}

pub(crate) fn extract_usage_meta(update: &Value) -> Option<AcpUsageMeta> {
    let meta = update.get("_meta")?;
    let kimi = kimi_meta(update).or_else(|| meta.get("usage"))?;
    let mut parsed = AcpUsageMeta::default();
    if let Some(tier) = str_any(kimi, &["tier", "plan"]) {
        parsed.tier = Some(cap(tier, 100).0);
    }
    if let Some(turn) = kimi
        .get("turnUsage")
        .or_else(|| kimi.get("turn_usage"))
        .or_else(|| kimi.get("tokenUsage"))
        .or_else(|| kimi.get("token_usage"))
    {
        parsed.turn_input_tokens = turn
            .get("inputTokens")
            .or_else(|| turn.get("input_tokens"))
            .or_else(|| turn.get("prompt_tokens"))
            .and_then(Value::as_u64);
        parsed.turn_output_tokens = turn
            .get("outputTokens")
            .or_else(|| turn.get("output_tokens"))
            .or_else(|| turn.get("completion_tokens"))
            .and_then(Value::as_u64);
    }
    if let Some(mu) = kimi.get("modelUsage").or_else(|| kimi.get("model_usage")) {
        parsed.model_usage = parse_model_usage_list(mu);
    }
    parsed.subagent_tokens = kimi
        .get("subagentTokens")
        .or_else(|| kimi.get("subagent_tokens"))
        .and_then(Value::as_u64);
    merge_usage_meta(None, Some(parsed))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Value {
        serde_json::from_str(include_str!("../../../../tests/fixtures/acp/kimi-code-v1-v2.json"))
            .expect("valid kimi_code fixture")
    }

    #[test]
    fn projects_plan_subagent_question_usage_and_degrades_on_drift() {
        let fx = fixture();
        match normalize_tool_call(&fx["setTodoListToolCall"]) {
            Some(AcpAdapterProjection::PlanSteps { entries, suppress_tool, .. }) => {
                assert!(suppress_tool);
                assert_eq!(entries.len(), 3);
                assert_eq!(entries[0].status, "completed");
                assert_eq!(entries[1].status, "in_progress");
                assert_eq!(entries[2].status, "pending");
            }
            other => panic!("expected PlanSteps, got {other:?}"),
        }

        match normalize_tool_call(&fx["taskToolCall"]) {
            Some(AcpAdapterProjection::SubagentRef { subagent, suppress_tool }) => {
                assert!(suppress_tool);
                assert_eq!(subagent.session_id, "kimi-sub-88");
                assert_eq!(subagent.agent_type.as_deref(), Some("coder"));
                assert_eq!(subagent.model.as_deref(), Some("kimi-k2.5"));
                assert_eq!(subagent.state.as_deref(), Some("running"));
            }
            other => panic!("expected SubagentRef, got {other:?}"),
        }

        assert!(is_user_question(&fx["askUserTool"]));
        assert!(!is_user_question(&fx["taskToolCall"]));

        let usage = extract_usage_meta(&fx["usageUpdate"]).expect("usage meta");
        assert_eq!(usage.tier.as_deref(), Some("kimi-coding"));
        assert_eq!(usage.turn_input_tokens, Some(22000));
        assert_eq!(usage.turn_output_tokens, Some(4100));
        assert_eq!(usage.subagent_tokens, Some(5300));
        assert_eq!(usage.model_usage.len(), 1);

        assert!(normalize_tool_call(&fx["schemaDriftToolCall"]).is_none());
        assert!(normalize_notification("context/compacted", &fx["compactedNotification"]).is_some());
    }
}
