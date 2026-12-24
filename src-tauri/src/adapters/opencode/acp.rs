//! OpenCode (`opencode acp`) ACP protocol dialect normalization.
//!
//! Normalizes OpenCode-native `todowrite`/`update_plan` plans, `task`/`subagent`
//! delegated agents, `question` user-input requests, `session/compacted`
//! notices, and `_meta.opencode` / `_meta.tokens` usage attribution strictly
//! inside the OpenCode adapter so shared `src-tauri/src/acp/` stays CLI-agnostic.

use crate::adapters::event_fields::str_any;
use serde_json::Value;

use crate::acp::capabilities::{
    merge_usage_meta, normalize_plan_priority, normalize_plan_status, parse_model_usage_list,
    AcpModelUsage, AcpPlanEntry, AcpUsageMeta,
};
use crate::acp::timeline::cap;
use crate::adapters::{AcpAdapterProjection, AcpSubagentProjection};

const MAX_PLAN_ENTRIES: usize = 200;

fn raw_input_object(update: &Value) -> Option<Value> {
    let raw = update
        .get("rawInput").filter(|field| !field.is_null())
        .or_else(|| update.get("input").filter(|field| !field.is_null()))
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
    let raw = update.get("rawOutput").filter(|field| !field.is_null()).or_else(|| update.get("output"))?;
    match raw {
        Value::Object(_) => Some(raw.clone()),
        Value::String(text) => serde_json::from_str::<Value>(text)
            .ok()
            .filter(Value::is_object),
        _ => None,
    }
}

fn opencode_meta(value: &Value) -> Option<&Value> {
    let meta = value.get("_meta")?;
    meta.get("opencode").or_else(|| meta.get("openCode"))
}

fn tool_name(update: &Value) -> Option<String> {
    let meta = update.get("_meta");
    let raw = opencode_meta(update)
        .and_then(|oc| str_any(oc, &["toolName", "tool", "name"]))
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
            "question" | "ask_user" | "ask_user_question" | "ask_question" | "request_user_input"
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
                        str_any(q, &["question", "header", "prompt"]).is_some()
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

fn normalize_plan(input: &Value) -> Option<AcpAdapterProjection> {
    let list = input
        .get("todos")
        .or_else(|| input.get("plan"))
        .or_else(|| input.get("entries"))
        .or_else(|| input.get("steps"))
        .and_then(Value::as_array)?;
    let entries: Vec<AcpPlanEntry> = list
        .iter()
        .take(MAX_PLAN_ENTRIES)
        .filter_map(|item| {
            let content = str_any(item, &["content", "title", "step", "subject", "description"])?;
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
    let markdown = str_any(input, &["markdown", "explanation"]).map(|s| cap(s, 4_000).0);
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
    let meta_sub = opencode_meta(update).and_then(|oc| oc.get("subagent"));
    let call_id = str_any(update, &["toolCallId"]).unwrap_or("");
    let id_keys = [
        "sessionId",
        "session_id",
        "childSessionId",
        "child_session_id",
        "task_id",
        "agentId",
        "id",
    ];
    let ref_id = output
        .and_then(|o| str_any(o, &id_keys))
        .or_else(|| meta_sub.and_then(|s| str_any(s, &id_keys)))
        .or_else(|| opencode_meta(update).and_then(|oc| str_any(oc, &id_keys)))
        .or_else(|| input.and_then(|i| str_any(i, &id_keys)))
        .map(ToOwned::to_owned);
    let session_id = ref_id
        .clone()
        .or_else(|| (!call_id.is_empty()).then(|| call_id.to_owned()))?;

    let agent_type = meta_sub
        .and_then(|s| str_any(s, &["agentType", "agent_type", "subagent_type", "agent", "type"]))
        .or_else(|| input.and_then(|i| str_any(i, &["subagent_type", "subagentType", "agent", "agentType", "type"])))
        .map(ToOwned::to_owned);
    let description = meta_sub
        .and_then(|s| str_any(s, &["description", "prompt"]))
        .or_else(|| input.and_then(|i| str_any(i, &["prompt", "description", "task"])))
        .map(|s| cap(s, 1_000).0);
    let title = meta_sub
        .and_then(|s| str_any(s, &["title", "name"]))
        .or_else(|| input.and_then(|i| str_any(i, &["description", "title", "name"])))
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
        .or_else(|| output.and_then(|o| str_any(o, &["summary", "result", "output", "text"])))
        .map(|s| cap(s, 400).0);

    Some(AcpAdapterProjection::SubagentRef {
        subagent: AcpSubagentProjection {
            session_id,
            reference_session_id: ref_id,
            title,
            description,
            role: meta_sub
                .and_then(|s| str_any(s, &["role"]))
                .or_else(|| input.and_then(|i| str_any(i, &["role", "agent"])))
                .map(ToOwned::to_owned),
            agent_type,
            model: meta_sub
                .and_then(|s| str_any(s, &["model", "modelID"]))
                .or_else(|| input.and_then(|i| str_any(i, &["model", "modelID"])))
                .map(ToOwned::to_owned),
            workspace: meta_sub
                .and_then(|s| str_any(s, &["workspace", "cwd", "directory"]))
                .or_else(|| input.and_then(|i| str_any(i, &["workspace", "cwd", "directory"])))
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
            "todowrite" | "todo_write" | "update_plan" | "plan_enter" => {
                return input.as_ref().and_then(normalize_plan);
            }
            "task" | "subagent" | "spawn_subagent" | "run_subagent" => {
                return normalize_subagent(update, input.as_ref(), output.as_ref());
            }
            _ => {}
        }
    }
    if opencode_meta(update)
        .and_then(|oc| oc.get("subagent"))
        .is_some_and(Value::is_object)
    {
        return normalize_subagent(update, input.as_ref(), output.as_ref());
    }
    None
}

pub(crate) fn normalize_notification(method: &str, params: &Value) -> Option<AcpAdapterProjection> {
    match method {
        "session/compacted" | "opencode/compacted" | "session_compacted" => {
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
    let oc = opencode_meta(update).unwrap_or(meta);
    let mut parsed = AcpUsageMeta::default();
    if let Some(tier) = str_any(oc, &["tier", "plan", "providerID"]) {
        parsed.tier = Some(cap(tier, 100).0);
    }
    if let Some(mu) = oc.get("modelUsage").or_else(|| oc.get("model_usage")) {
        parsed.model_usage = parse_model_usage_list(mu);
    }
    if let Some(tokens) = oc.get("tokens").and_then(Value::as_object) {
        let input = tokens.get("input").and_then(Value::as_u64);
        let output = tokens.get("output").and_then(Value::as_u64);
        let reasoning = tokens.get("reasoning").and_then(Value::as_u64).unwrap_or(0);
        let total_output = output.map(|v| v.saturating_add(reasoning));
        let cached = tokens
            .get("cache")
            .and_then(Value::as_object)
            .and_then(|c| c.get("read").and_then(Value::as_u64));
        parsed.turn_input_tokens = input;
        parsed.turn_output_tokens = total_output;
        if parsed.model_usage.is_empty() {
            if let Some(model) = str_any(oc, &["modelID", "model", "model_id"]) {
                parsed.model_usage.push(AcpModelUsage {
                    model: cap(model, 200).0,
                    input_tokens: input,
                    output_tokens: total_output,
                    cached_tokens: cached,
                    total_tokens: match (input, total_output) {
                        (Some(i), Some(o)) => Some(i.saturating_add(o)),
                        _ => None,
                    },
                    cost: None,
                });
            }
        }
    }
    parsed.subagent_tokens = oc
        .get("subagentTokens")
        .or_else(|| oc.get("subagent_tokens"))
        .and_then(Value::as_u64);
    merge_usage_meta(None, Some(parsed))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Value {
        serde_json::from_str(include_str!("../../../../tests/fixtures/acp/opencode-v1-v2.json"))
            .expect("valid opencode fixture")
    }

    #[test]
    fn null_raw_input_and_empty_label_keep_the_plan_visible() {
        let update = serde_json::json!({
            "toolName": " ", "name": "todowrite", "rawInput": null,
            "input": null, "args": {"todos": [{"content":" ", "step":"Run checks"}]}
        });
        let Some(AcpAdapterProjection::PlanSteps { entries, .. }) = normalize_tool_call(&update) else {
            panic!("missing plan");
        };
        assert_eq!(entries[0].content, "Run checks");
    }

    #[test]
    fn projects_plan_subagent_question_usage_and_degrades_on_drift() {
        let fx = fixture();
        match normalize_tool_call(&fx["todoWriteToolCall"]) {
            Some(AcpAdapterProjection::PlanSteps { entries, suppress_tool, .. }) => {
                assert!(suppress_tool);
                assert_eq!(entries.len(), 3);
                assert_eq!(entries[0].status, "completed");
                assert_eq!(entries[1].status, "in_progress");
            }
            other => panic!("expected PlanSteps, got {other:?}"),
        }

        match normalize_tool_call(&fx["taskToolCall"]) {
            Some(AcpAdapterProjection::SubagentRef { subagent, suppress_tool }) => {
                assert!(suppress_tool);
                assert_eq!(subagent.session_id, "ses_oc_child_1");
                assert_eq!(subagent.reference_session_id.as_deref(), Some("ses_oc_child_1"));
                assert_eq!(subagent.agent_type.as_deref(), Some("explore"));
                assert_eq!(subagent.state.as_deref(), Some("idle"));
                assert_eq!(subagent.summary.as_deref(), Some("Located 4 config parsers"));
            }
            other => panic!("expected SubagentRef, got {other:?}"),
        }

        assert!(is_user_question(&fx["questionTool"]));
        assert!(!is_user_question(&fx["taskToolCall"]));

        let usage = extract_usage_meta(&fx["usageUpdate"]).expect("usage meta");
        assert_eq!(usage.turn_input_tokens, Some(18000));
        assert_eq!(usage.turn_output_tokens, Some(5200));
        assert_eq!(usage.subagent_tokens, Some(3400));
        assert_eq!(usage.model_usage.len(), 1);
        assert_eq!(usage.model_usage[0].model, "claude-sonnet-4-5");
        assert_eq!(usage.model_usage[0].cached_tokens, Some(6000));

        assert!(normalize_tool_call(&fx["schemaDriftToolCall"]).is_none());
        assert!(normalize_notification("session/compacted", &fx["compactedNotification"]).is_some());
    }
}
