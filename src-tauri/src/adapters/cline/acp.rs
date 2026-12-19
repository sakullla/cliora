//! Cline (`cline --acp`) ACP protocol dialect normalization.
//!
//! Normalizes Cline-native `plan_mode_respond`/`focus_chain`/`task_progress`
//! checklists, `new_task`/`use_subagent` child tasks, `ask_followup_question`
//! user questions, `cline/condense_completed` compaction notices, and
//! `_meta.cline` usage attribution strictly inside the Cline adapter so shared
//! `src-tauri/src/acp/` stays CLI-agnostic.

use serde_json::Value;

use crate::acp::capabilities::{
    merge_usage_meta, normalize_plan_priority, normalize_plan_status, parse_model_usage_list,
    AcpCost, AcpModelUsage, AcpPlanEntry, AcpUsageMeta,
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

fn cline_meta(value: &Value) -> Option<&Value> {
    value.get("_meta").and_then(|m| m.get("cline"))
}

fn tool_name(update: &Value) -> Option<String> {
    let meta = update.get("_meta");
    let raw = cline_meta(update)
        .and_then(|c| str_any(c, &["toolName", "tool", "name"]))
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
            "ask_followup_question"
                | "askfollowupquestion"
                | "ask_followup"
                | "ask_user_question"
                | "ask_question"
                | "request_user_input"
        ) {
            return true;
        }
    }
    let kind = tool.get("kind").and_then(Value::as_str);
    if matches!(kind, None | Some("other")) {
        if let Some(input) = raw_input_object(tool) {
            if str_any(&input, &["question"]).is_some()
                && input
                    .get("options")
                    .is_some_and(|v| v.is_array() || v.is_string())
            {
                return true;
            }
            if let Some(questions) = input.get("questions").and_then(Value::as_array) {
                if !questions.is_empty()
                    && questions.iter().all(|q| {
                        str_any(q, &["question", "prompt"]).is_some()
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

fn parse_markdown_checklist(text: &str) -> Vec<AcpPlanEntry> {
    let mut entries = Vec::new();
    for line in text.lines() {
        if entries.len() >= MAX_PLAN_ENTRIES {
            break;
        }
        let trimmed = line.trim();
        let rest = trimmed
            .strip_prefix("- ")
            .or_else(|| trimmed.strip_prefix("* "))
            .unwrap_or("");
        let (status, content) = if let Some(c) = rest.strip_prefix("[x] ").or_else(|| rest.strip_prefix("[X] ")) {
            ("completed", c)
        } else if let Some(c) = rest.strip_prefix("[ ] ") {
            ("pending", c)
        } else if let Some(c) = rest.strip_prefix("[-] ").or_else(|| rest.strip_prefix("[~] ")) {
            ("in_progress", c)
        } else {
            continue;
        };
        let content = content.trim();
        if !content.is_empty() {
            entries.push(AcpPlanEntry {
                content: cap(content, 2_000).0,
                priority: "medium",
                status,
            });
        }
    }
    entries
}

fn normalize_plan(input: &Value) -> Option<AcpAdapterProjection> {
    if let Some(list) = input
        .get("checklist")
        .or_else(|| input.get("plan"))
        .or_else(|| input.get("steps"))
        .or_else(|| input.get("todos"))
        .and_then(Value::as_array)
    {
        let entries: Vec<AcpPlanEntry> = list
            .iter()
            .take(MAX_PLAN_ENTRIES)
            .filter_map(|item| {
                let content = str_any(item, &["content", "title", "step", "task", "description"])?;
                let status = item
                    .get("status")
                    .and_then(Value::as_str)
                    .map(normalize_plan_status)
                    .unwrap_or_else(|| {
                        if item.get("completed").and_then(Value::as_bool) == Some(true) {
                            "completed"
                        } else {
                            "pending"
                        }
                    });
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
        let markdown = str_any(input, &["response", "markdown"]).map(|s| cap(s, 4_000).0);
        return Some(AcpAdapterProjection::PlanSteps {
            plan_id: "focus_chain".to_owned(),
            entries,
            markdown,
            suppress_tool: true,
        });
    }

    if let Some(checklist_text) = str_any(input, &["task_progress", "taskProgress", "focus_chain", "checklist"]) {
        let entries = parse_markdown_checklist(checklist_text);
        if !entries.is_empty() {
            let markdown = str_any(input, &["response", "markdown"]).map(|s| cap(s, 4_000).0);
            return Some(AcpAdapterProjection::PlanSteps {
                plan_id: "focus_chain".to_owned(),
                entries,
                markdown,
                suppress_tool: true,
            });
        }
    }
    None
}

fn normalize_subagent(
    update: &Value,
    input: Option<&Value>,
    output: Option<&Value>,
) -> Option<AcpAdapterProjection> {
    let meta_sub = cline_meta(update).and_then(|c| c.get("subagent"));
    let call_id = str_any(update, &["toolCallId"]).unwrap_or("");
    let id_keys = [
        "taskId",
        "task_id",
        "sessionId",
        "session_id",
        "subagentId",
        "subagent_id",
        "id",
    ];
    let ref_id = output
        .and_then(|o| str_any(o, &id_keys))
        .or_else(|| meta_sub.and_then(|s| str_any(s, &id_keys)))
        .or_else(|| input.and_then(|i| str_any(i, &id_keys)))
        .map(ToOwned::to_owned);
    let session_id = ref_id
        .clone()
        .or_else(|| (!call_id.is_empty()).then(|| call_id.to_owned()))?;

    let description = meta_sub
        .and_then(|s| str_any(s, &["description", "context", "prompt"]))
        .or_else(|| input.and_then(|i| str_any(i, &["context", "prompt", "description", "task"])))
        .map(|s| cap(s, 1_000).0);
    let agent_type = meta_sub
        .and_then(|s| str_any(s, &["agentType", "agent_type", "mode", "type"]))
        .or_else(|| input.and_then(|i| str_any(i, &["agent_type", "agentType", "mode", "type"])))
        .map(ToOwned::to_owned);
    let title = meta_sub
        .and_then(|s| str_any(s, &["title", "name"]))
        .or_else(|| input.and_then(|i| str_any(i, &["title", "name", "description"])))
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
                .or_else(|| input.and_then(|i| str_any(i, &["role"])))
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
            "plan_mode_respond" | "focus_chain" | "update_task_progress" | "update_plan" | "todowrite" => {
                return input.as_ref().and_then(normalize_plan);
            }
            "new_task" | "use_subagent" | "subagent" | "delegate" => {
                return normalize_subagent(update, input.as_ref(), output.as_ref());
            }
            _ => {}
        }
    }
    if cline_meta(update)
        .and_then(|c| c.get("subagent"))
        .is_some_and(Value::is_object)
    {
        return normalize_subagent(update, input.as_ref(), output.as_ref());
    }
    None
}

pub(crate) fn normalize_notification(method: &str, params: &Value) -> Option<AcpAdapterProjection> {
    match method {
        "cline/condense_completed" | "context/compacted" | "session/compacted" => {
            let compaction_id = str_any(params, &["compactionId", "compaction_id", "taskId", "task_id"])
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
    let cline = cline_meta(update).or_else(|| meta.get("usage"))?;
    let mut parsed = AcpUsageMeta::default();
    if let Some(tier) = str_any(cline, &["tier", "provider", "plan"]) {
        parsed.tier = Some(cap(tier, 100).0);
    }
    if let Some(mu) = cline.get("modelUsage").or_else(|| cline.get("model_usage")) {
        parsed.model_usage = parse_model_usage_list(mu);
    }
    let tokens_in = cline
        .get("tokensIn")
        .or_else(|| cline.get("tokens_in"))
        .and_then(Value::as_u64);
    let tokens_out = cline
        .get("tokensOut")
        .or_else(|| cline.get("tokens_out"))
        .and_then(Value::as_u64);
    let cache_reads = cline
        .get("cacheReads")
        .or_else(|| cline.get("cache_reads"))
        .and_then(Value::as_u64);
    let total_cost = cline
        .get("totalCost")
        .or_else(|| cline.get("total_cost"))
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v >= 0.0);
    if tokens_in.is_some() || tokens_out.is_some() {
        parsed.turn_input_tokens = tokens_in;
        parsed.turn_output_tokens = tokens_out;
        if parsed.model_usage.is_empty() {
            if let Some(model) = str_any(cline, &["model", "modelId", "model_id"]) {
                parsed.model_usage.push(AcpModelUsage {
                    model: cap(model, 200).0,
                    input_tokens: tokens_in,
                    output_tokens: tokens_out,
                    cached_tokens: cache_reads,
                    total_tokens: match (tokens_in, tokens_out) {
                        (Some(i), Some(o)) => Some(i.saturating_add(o)),
                        _ => None,
                    },
                    cost: total_cost.map(|amount| AcpCost {
                        amount,
                        currency: "USD".into(),
                    }),
                });
            }
        }
    }
    parsed.subagent_tokens = cline
        .get("subagentTokens")
        .or_else(|| cline.get("subagent_tokens"))
        .and_then(Value::as_u64);
    merge_usage_meta(None, Some(parsed))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Value {
        serde_json::from_str(include_str!("../../../../tests/fixtures/acp/cline-v1-v2.json"))
            .expect("valid cline fixture")
    }

    #[test]
    fn projects_focus_chain_subagent_followup_usage_and_degrades_on_drift() {
        let fx = fixture();
        match normalize_tool_call(&fx["focusChainToolCall"]) {
            Some(AcpAdapterProjection::PlanSteps { plan_id, entries, suppress_tool, .. }) => {
                assert!(suppress_tool);
                assert_eq!(plan_id, "focus_chain");
                assert_eq!(entries.len(), 3);
                assert_eq!(entries[0].status, "completed");
                assert_eq!(entries[1].status, "in_progress");
                assert_eq!(entries[2].status, "pending");
            }
            other => panic!("expected PlanSteps, got {other:?}"),
        }

        match normalize_tool_call(&fx["newTaskToolCall"]) {
            Some(AcpAdapterProjection::SubagentRef { subagent, suppress_tool }) => {
                assert!(suppress_tool);
                assert_eq!(subagent.session_id, "cline-task-77");
                assert_eq!(subagent.reference_session_id.as_deref(), Some("cline-task-77"));
                assert_eq!(subagent.state.as_deref(), Some("idle"));
                assert_eq!(subagent.summary.as_deref(), Some("Generated migration SQL"));
            }
            other => panic!("expected SubagentRef, got {other:?}"),
        }

        assert!(is_user_question(&fx["askFollowupTool"]));
        assert!(!is_user_question(&fx["newTaskToolCall"]));

        let usage = extract_usage_meta(&fx["usageUpdate"]).expect("usage meta");
        assert_eq!(usage.tier.as_deref(), Some("openrouter"));
        assert_eq!(usage.turn_input_tokens, Some(15400));
        assert_eq!(usage.turn_output_tokens, Some(2900));
        assert_eq!(usage.model_usage.len(), 1);
        assert_eq!(usage.model_usage[0].model, "anthropic/claude-sonnet-4");
        assert_eq!(usage.model_usage[0].cached_tokens, Some(4200));

        assert!(normalize_tool_call(&fx["schemaDriftToolCall"]).is_none());
        assert!(normalize_notification("cline/condense_completed", &fx["condenseNotification"]).is_some());
    }
}
