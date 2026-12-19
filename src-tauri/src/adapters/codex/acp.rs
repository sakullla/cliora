//! Codex (`codex-acp`) ACP protocol dialect normalization.
//!
//! Handles `request_user_input` user-question detection, `update_plan` -> 5-state
//! Plan projection, `_meta.codex.subagent` / `collabAgentToolCall` /
//! `subAgentActivity` -> Subagent projection, `thread/compacted` compaction
//! settlement, and `_meta.quota.model_usage` attribution without any Codex ID
//! branch in shared `src-tauri/src/acp/`.

use serde_json::Value;

use crate::acp::capabilities::{
    merge_usage_meta, normalize_plan_priority, normalize_plan_status, parse_model_usage_list,
    AcpPlanEntry, AcpUsageMeta,
};
use crate::acp::timeline::cap;
use crate::adapters::{AcpAdapterProjection, AcpSubagentProjection};

const MAX_PLAN_ENTRIES: usize = 200;

fn raw_input_object(update: &Value) -> Option<Value> {
    let raw = update.get("rawInput").or_else(|| update.get("input"))?;
    match raw {
        Value::Object(_) => Some(raw.clone()),
        Value::String(text) => serde_json::from_str::<Value>(text).ok().filter(Value::is_object),
        _ => None,
    }
}

fn raw_output_object(update: &Value) -> Option<Value> {
    let raw = update.get("rawOutput").or_else(|| update.get("output"))?;
    match raw {
        Value::Object(_) => Some(raw.clone()),
        Value::String(text) => serde_json::from_str::<Value>(text).ok().filter(Value::is_object),
        _ => None,
    }
}

fn str_any<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|key| value.get(*key).and_then(Value::as_str))
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

fn tool_name(update: &Value) -> Option<String> {
    let meta = update.get("_meta");
    let raw = meta
        .and_then(|m| m.get("codex"))
        .and_then(|c| str_any(c, &["toolName", "name"]))
        .or_else(|| meta.and_then(|m| str_any(m, &["toolName", "name"])))
        .or_else(|| str_any(update, &["toolName", "name"]))
        .or_else(|| {
            let title = str_any(update, &["title"])?;
            let stripped = title.strip_prefix("Run ").or_else(|| title.strip_prefix("run ")).unwrap_or(title);
            let head = stripped.split([':', '(', ' ']).next().unwrap_or(stripped).trim();
            (!head.is_empty()).then_some(head)
        })?;
    Some(raw.to_ascii_lowercase())
}

fn map_subagent_state(raw: Option<&str>) -> Option<String> {
    match raw?.trim().to_ascii_lowercase().as_str() {
        "completed" | "done" | "idle" | "finished" | "shutdown" => Some("idle".into()),
        "failed" | "error" | "errored" => Some("failed".into()),
        "cancelled" | "canceled" | "aborted" | "interrupted" => Some("cancelled".into()),
        "in_progress" | "inprogress" | "running" | "pending" | "pendinginit" | "pending_init" | "active" => {
            Some("running".into())
        }
        "requires_action" | "requiresaction" | "waiting" => Some("requires_action".into()),
        _ => None,
    }
}

pub(crate) fn is_user_question(tool: &Value) -> bool {
    if let Some(name) = tool_name(tool) {
        if matches!(
            name.as_str(),
            "request_user_input" | "requestuserinput" | "ask_user_question" | "ask_question"
        ) {
            return true;
        }
    }
    if let Some(title) = str_any(tool, &["title"]) {
        let lower = title.to_ascii_lowercase();
        if lower == "request_user_input"
            || lower.starts_with("request_user_input:")
            || lower.starts_with("request_user_input ")
        {
            return true;
        }
    }
    let kind = tool.get("kind").and_then(Value::as_str);
    if matches!(kind, None | Some("other")) {
        if let Some(input) = raw_input_object(tool) {
            if let Some(questions) = input.get("questions").and_then(Value::as_array) {
                if !questions.is_empty()
                    && questions.iter().all(|q| {
                        q.get("question").and_then(Value::as_str).is_some()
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

fn normalize_update_plan(input: &Value) -> Option<AcpAdapterProjection> {
    let list = input
        .get("plan")
        .or_else(|| input.get("entries"))
        .or_else(|| input.get("steps"))
        .and_then(Value::as_array)?;
    let entries: Vec<AcpPlanEntry> = list
        .iter()
        .take(MAX_PLAN_ENTRIES)
        .filter_map(|item| {
            let content = str_any(item, &["step", "content", "title", "description"])?;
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
    let markdown = str_any(input, &["explanation", "markdown"]).map(|s| cap(s, 4_000).0);
    Some(AcpAdapterProjection::PlanSteps {
        plan_id: String::new(),
        entries,
        markdown,
        suppress_tool: true,
    })
}

fn normalize_codex_subagent_meta(update: &Value, is_launcher_tool: bool) -> Option<AcpAdapterProjection> {
    let sub = update
        .get("_meta")
        .and_then(|m| m.get("codex"))
        .and_then(|c| c.get("subagent"))?;
    if !sub.is_object() {
        return None;
    }
    let id_keys = ["sessionId", "session_id", "threadId", "thread_id", "agentId", "id"];
    let ref_id = str_any(sub, &id_keys).map(ToOwned::to_owned);
    let session_id = ref_id
        .clone()
        .or_else(|| str_any(update, &["toolCallId"]).map(ToOwned::to_owned))?;
    let state = str_any(sub, &["state", "status"])
        .and_then(|s| map_subagent_state(Some(s)))
        .or_else(|| map_subagent_state(update.get("status").and_then(Value::as_str)));
    let projection = AcpSubagentProjection {
        session_id,
        reference_session_id: ref_id,
        title: str_any(sub, &["title", "name"]).map(|s| cap(s, 300).0),
        description: str_any(sub, &["description", "prompt"]).map(|s| cap(s, 1_000).0),
        role: str_any(sub, &["role"]).map(ToOwned::to_owned),
        agent_type: str_any(sub, &["agentType", "agent_type", "type"]).map(ToOwned::to_owned),
        model: str_any(sub, &["model"]).map(ToOwned::to_owned),
        workspace: str_any(sub, &["workspace", "cwd"]).map(ToOwned::to_owned),
        state,
        summary: str_any(sub, &["summary", "result"]).map(|s| cap(s, 400).0),
    };
    Some(AcpAdapterProjection::SubagentRef {
        subagent: projection,
        suppress_tool: is_launcher_tool,
    })
}

fn session_ids_from_content(update: &Value) -> Vec<String> {
    let Some(items) = update.get("content").and_then(Value::as_array) else {
        return Vec::new();
    };
    items
        .iter()
        .filter(|item| item.get("type").and_then(Value::as_str) == Some("session"))
        .filter_map(|item| str_any(item, &["sessionId", "session_id"]).map(ToOwned::to_owned))
        .collect()
}

fn push_unique_id(list: &mut Vec<String>, candidate: &str) {
    let trimmed = candidate.trim();
    if !trimmed.is_empty() && !list.iter().any(|existing| existing == trimmed) {
        list.push(trimmed.to_owned());
    }
}

fn agent_path_title(path: &str) -> Option<String> {
    let trimmed = path.trim().trim_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let label = trimmed.rsplit('/').next().unwrap_or(trimmed).trim();
    (!label.is_empty()).then(|| cap(label, 300).0)
}

fn normalize_codex_subagent_activity(
    update: &Value,
    input: Option<&Value>,
    output: Option<&Value>,
    name: Option<&str>,
) -> Option<AcpAdapterProjection> {
    let is_named = matches!(name, Some("subagentactivity" | "sub_agent_activity"))
        || input
            .and_then(|v| str_any(v, &["type", "kind"]))
            .is_some_and(|t| matches!(t.to_ascii_lowercase().as_str(), "subagentactivity" | "sub_agent_activity"));
    let has_activity_fields = input.is_some_and(|v| {
        str_any(v, &["agentThreadId", "agent_thread_id"]).is_some()
            || (str_any(v, &["agentPath", "agent_path"]).is_some()
                && str_any(v, &["threadId", "thread_id", "sessionId", "session_id"]).is_some())
    });
    if !is_named && !has_activity_fields {
        return None;
    }
    let id_keys = ["agentThreadId", "agent_thread_id", "threadId", "thread_id", "sessionId", "session_id"];
    let ref_id = input
        .and_then(|v| str_any(v, &id_keys).map(ToOwned::to_owned))
        .or_else(|| output.and_then(|v| str_any(v, &id_keys).map(ToOwned::to_owned)))
        .or_else(|| session_ids_from_content(update).into_iter().next());
    let session_id = ref_id
        .clone()
        .or_else(|| str_any(update, &["toolCallId"]).map(ToOwned::to_owned))?;
    let title = input
        .and_then(|v| str_any(v, &["title", "nickname", "agentName", "agent_name", "name"]))
        .map(|s| cap(s, 300).0)
        .or_else(|| input.and_then(|v| str_any(v, &["agentPath", "agent_path"])).and_then(agent_path_title))
        .or_else(|| {
            str_any(update, &["title"])
                .filter(|t| !matches!(t.to_ascii_lowercase().as_str(), "subagentactivity" | "sub_agent_activity"))
                .map(|s| cap(s, 300).0)
        });
    let state = input
        .and_then(|v| str_any(v, &["state", "status"]))
        .and_then(|s| map_subagent_state(Some(s)))
        .or_else(|| output.and_then(|v| str_any(v, &["state", "status"])).and_then(|s| map_subagent_state(Some(s))))
        .or_else(|| {
            // An activity tool call completing only means the activity step ended,
            // never that the subagent itself became idle.
            map_subagent_state(update.get("status").and_then(Value::as_str)).filter(|s| s != "idle")
        });
    let summary = input
        .and_then(|v| str_any(v, &["summary", "activity", "message", "lastMessage", "last_message"]))
        .or_else(|| output.and_then(|v| str_any(v, &["summary", "message", "result"])))
        .map(|s| cap(s, 400).0);
    let projection = AcpSubagentProjection {
        session_id,
        reference_session_id: ref_id,
        title,
        description: input
            .and_then(|v| str_any(v, &["description", "prompt", "task"]))
            .map(|s| cap(s, 1_000).0),
        role: input.and_then(|v| str_any(v, &["role"])).map(ToOwned::to_owned),
        agent_type: input
            .and_then(|v| str_any(v, &["agentType", "agent_type", "subagentType", "subagent_type"]))
            .map(ToOwned::to_owned),
        model: input.and_then(|v| str_any(v, &["model"])).map(ToOwned::to_owned),
        workspace: input.and_then(|v| str_any(v, &["workspace", "cwd"])).map(ToOwned::to_owned),
        state,
        summary,
    };
    Some(AcpAdapterProjection::SubagentPatch {
        subagent: projection,
        suppress_tool: true,
    })
}

fn normalize_codex_collab_tool(
    update: &Value,
    input: Option<&Value>,
    output: Option<&Value>,
    name: Option<&str>,
) -> Option<AcpAdapterProjection> {
    let collab_tool = input
        .and_then(|v| str_any(v, &["tool", "action"]))
        .map(str::to_ascii_lowercase)
        .or_else(|| name.map(ToOwned::to_owned));
    let is_collab_named = matches!(
        name,
        Some(
            "collabagenttoolcall"
                | "collab_agent_tool_call"
                | "spawnagent"
                | "spawn_agent"
                | "sendinput"
                | "send_input"
                | "closeagent"
                | "close_agent"
                | "resumeagent"
                | "resume_agent"
                | "waitagent"
                | "wait_agent"
                | "wait"
        )
    ) || matches!(
        collab_tool.as_deref(),
        Some(
            "spawnagent"
                | "spawn_agent"
                | "sendinput"
                | "send_input"
                | "closeagent"
                | "close_agent"
                | "resumeagent"
                | "resume_agent"
                | "waitagent"
                | "wait_agent"
                | "wait"
        )
    ) || input
        .and_then(|v| str_any(v, &["type"]))
        .is_some_and(|t| matches!(t.to_ascii_lowercase().as_str(), "collabagenttoolcall" | "collab_agent_tool_call"));
    let has_collab_fields = [input, output].into_iter().flatten().any(|v| {
        v.get("receiverThreadIds").is_some()
            || v.get("receiver_thread_ids").is_some()
            || v.get("receiverThreadId").is_some()
            || v.get("receiver_thread_id").is_some()
            || v.get("agentsStates").is_some()
            || v.get("agents_states").is_some()
    });
    if !is_collab_named && !has_collab_fields {
        return None;
    }

    let mut thread_ids: Vec<String> = Vec::new();
    for source in [input, output].into_iter().flatten() {
        for key in ["receiverThreadIds", "receiver_thread_ids", "ids", "agentIds", "agent_ids"] {
            if let Some(items) = source.get(key).and_then(Value::as_array) {
                for item in items {
                    if let Some(id) = item.as_str() {
                        push_unique_id(&mut thread_ids, id);
                    }
                }
            }
        }
        for key in [
            "receiverThreadId",
            "receiver_thread_id",
            "agentThreadId",
            "agent_thread_id",
            "threadId",
            "thread_id",
            "sessionId",
            "session_id",
        ] {
            if let Some(id) = source.get(key).and_then(Value::as_str) {
                push_unique_id(&mut thread_ids, id);
            }
        }
        for key in ["agentsStates", "agents_states"] {
            if let Some(map) = source.get(key).and_then(Value::as_object) {
                for tid in map.keys() {
                    push_unique_id(&mut thread_ids, tid);
                }
            }
        }
    }
    for sid in session_ids_from_content(update) {
        push_unique_id(&mut thread_ids, &sid);
    }

    let ref_id = thread_ids.first().cloned();
    let session_id = ref_id
        .clone()
        .or_else(|| str_any(update, &["toolCallId"]).map(ToOwned::to_owned))?;

    let state_entry = ref_id.as_deref().and_then(|tid| {
        [output, input].into_iter().flatten().find_map(|source| {
            source
                .get("agentsStates")
                .or_else(|| source.get("agents_states"))
                .and_then(Value::as_object)
                .and_then(|map| map.get(tid))
        })
    });
    let (entry_state, entry_summary) = match state_entry {
        Some(Value::String(s)) => (map_subagent_state(Some(s)), None),
        Some(Value::Object(_)) => {
            let entry = state_entry.unwrap();
            (
                str_any(entry, &["status", "state"]).and_then(|s| map_subagent_state(Some(s))),
                str_any(entry, &["message", "summary", "result"]).map(|s| cap(s, 400).0),
            )
        }
        _ => (None, None),
    };

    let is_spawn = matches!(
        collab_tool.as_deref(),
        Some("spawnagent" | "spawn_agent" | "subagent" | "run_subagent")
    );
    let is_continue = matches!(
        collab_tool.as_deref(),
        Some("sendinput" | "send_input" | "resumeagent" | "resume_agent")
    );
    let is_close = matches!(collab_tool.as_deref(), Some("closeagent" | "close_agent"));
    let tool_status = update.get("status").and_then(Value::as_str);
    let state = entry_state.or_else(|| {
        if is_close && tool_status == Some("completed") {
            Some("idle".into())
        } else if (is_spawn || is_continue)
            && matches!(tool_status, Some("completed" | "in_progress" | "pending") | None)
        {
            Some("running".into())
        } else {
            // Never map a generic collabAgentToolCall / wait completion without
            // explicit agentsStates or closeAgent to subagent `idle`.
            map_subagent_state(tool_status).filter(|s| matches!(s.as_str(), "failed" | "cancelled"))
        }
    });

    let title = input
        .and_then(|v| str_any(v, &["title", "nickname", "agentName", "agent_name", "name"]))
        .map(|s| cap(s, 300).0)
        .or_else(|| input.and_then(|v| str_any(v, &["agentPath", "agent_path"])).and_then(agent_path_title))
        .or_else(|| {
            str_any(update, &["title"])
                .filter(|t| {
                    !matches!(
                        t.to_ascii_lowercase().as_str(),
                        "collabagenttoolcall"
                            | "collab_agent_tool_call"
                            | "spawnagent"
                            | "spawn_agent"
                            | "sendinput"
                            | "send_input"
                            | "closeagent"
                            | "close_agent"
                            | "resumeagent"
                            | "resume_agent"
                            | "waitagent"
                            | "wait_agent"
                            | "wait"
                    )
                })
                .map(|s| cap(s, 300).0)
        });
    let description = input
        .and_then(|v| str_any(v, &["prompt", "description", "instructions", "message", "task"]))
        .map(|s| cap(s, 1_000).0);
    let summary = entry_summary.or_else(|| {
        output
            .and_then(|v| str_any(v, &["summary", "message", "result"]))
            .map(|s| cap(s, 400).0)
    });
    let projection = AcpSubagentProjection {
        session_id,
        reference_session_id: ref_id,
        title,
        description,
        role: input.and_then(|v| str_any(v, &["role"])).map(ToOwned::to_owned),
        agent_type: input
            .and_then(|v| str_any(v, &["agentType", "agent_type", "subagentType", "subagent_type"]))
            .map(ToOwned::to_owned),
        model: input.and_then(|v| str_any(v, &["model"])).map(ToOwned::to_owned),
        workspace: input.and_then(|v| str_any(v, &["workspace", "cwd"])).map(ToOwned::to_owned),
        state,
        summary,
    };
    let suppress_tool = is_spawn || thread_ids.len() <= 1;
    if is_spawn {
        Some(AcpAdapterProjection::SubagentRef {
            subagent: projection,
            suppress_tool,
        })
    } else {
        Some(AcpAdapterProjection::SubagentPatch {
            subagent: projection,
            suppress_tool,
        })
    }
}

pub(crate) fn normalize_tool_call(update: &Value) -> Option<AcpAdapterProjection> {
    let input = raw_input_object(update);
    let output = raw_output_object(update);
    let name = tool_name(update);
    if matches!(name.as_deref(), Some("update_plan")) {
        if let Some(inp) = input.as_ref() {
            return normalize_update_plan(inp);
        }
        return None;
    }
    let is_launcher = matches!(name.as_deref(), Some("spawn_agent" | "spawnagent" | "subagent" | "run_subagent"));
    if let Some(sub_proj) = normalize_codex_subagent_meta(update, is_launcher) {
        return Some(sub_proj);
    }
    if let Some(activity_proj) = normalize_codex_subagent_activity(update, input.as_ref(), output.as_ref(), name.as_deref()) {
        return Some(activity_proj);
    }
    if let Some(collab_proj) = normalize_codex_collab_tool(update, input.as_ref(), output.as_ref(), name.as_deref()) {
        return Some(collab_proj);
    }
    None
}

pub(crate) fn normalize_notification(method: &str, params: &Value) -> Option<AcpAdapterProjection> {
    match method {
        "thread/compacted" | "thread_compacted" => {
            let compaction_id = str_any(params, &["compactionId", "compaction_id", "threadId", "thread_id"])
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
    let quota = meta
        .get("quota")
        .or_else(|| meta.get("codex").and_then(|c| c.get("quota")))?;
    let mut parsed = AcpUsageMeta::default();
    if let Some(tier) = str_any(quota, &["tier", "plan"]) {
        parsed.tier = Some(cap(tier, 100).0);
    }
    if let Some(mu) = quota.get("model_usage").or_else(|| quota.get("modelUsage")) {
        parsed.model_usage = parse_model_usage_list(mu);
    }
    parsed.subagent_tokens = quota
        .get("subagentTokens")
        .or_else(|| quota.get("subagent_tokens"))
        .and_then(Value::as_u64);
    merge_usage_meta(None, Some(parsed))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn collab_agent_spawn_and_wait_project_subagent_with_receiver_thread_and_states() {
        let spawn = json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "collab-1",
            "title": "collabAgentToolCall",
            "kind": "other",
            "status": "completed",
            "_meta": { "codex": { "toolName": "collabAgentToolCall" } },
            "rawInput": {
                "tool": "spawnAgent",
                "prompt": "Investigate failing cargo test",
                "agentType": "explorer",
                "receiverThreadIds": ["thread-sub-101"],
                "agentsStates": {
                    "thread-sub-101": { "status": "running", "message": "Scanning tests" }
                }
            }
        });
        match normalize_tool_call(&spawn) {
            Some(AcpAdapterProjection::SubagentRef { subagent, suppress_tool }) => {
                assert!(suppress_tool);
                assert_eq!(subagent.session_id, "thread-sub-101");
                assert_eq!(subagent.reference_session_id.as_deref(), Some("thread-sub-101"));
                assert_eq!(subagent.agent_type.as_deref(), Some("explorer"));
                assert_eq!(subagent.description.as_deref(), Some("Investigate failing cargo test"));
                assert_eq!(subagent.state.as_deref(), Some("running"));
                assert_eq!(subagent.summary.as_deref(), Some("Scanning tests"));
            }
            other => panic!("expected SubagentRef, got {other:?}"),
        }

        let wait_done = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "collab-2",
            "title": "collabAgentToolCall",
            "status": "completed",
            "rawInput": {
                "tool": "wait",
                "receiverThreadIds": ["thread-sub-101"],
                "agentsStates": {
                    "thread-sub-101": { "status": "completed", "message": "Found root cause" }
                }
            }
        });
        match normalize_tool_call(&wait_done) {
            Some(AcpAdapterProjection::SubagentPatch { subagent, suppress_tool }) => {
                assert!(suppress_tool);
                assert_eq!(subagent.session_id, "thread-sub-101");
                assert_eq!(subagent.state.as_deref(), Some("idle"));
                assert_eq!(subagent.summary.as_deref(), Some("Found root cause"));
            }
            other => panic!("expected SubagentPatch, got {other:?}"),
        }
    }

    #[test]
    fn subagent_activity_projects_thread_id_and_agent_path() {
        let activity = json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "act-1",
            "title": "subAgentActivity",
            "status": "in_progress",
            "rawInput": {
                "agentThreadId": "thread-act-9",
                "agentPath": "/root/code-reviewer",
                "status": "running",
                "summary": "Reviewing PR diff"
            }
        });
        match normalize_tool_call(&activity) {
            Some(AcpAdapterProjection::SubagentPatch { subagent, suppress_tool }) => {
                assert!(suppress_tool);
                assert_eq!(subagent.session_id, "thread-act-9");
                assert_eq!(subagent.reference_session_id.as_deref(), Some("thread-act-9"));
                assert_eq!(subagent.title.as_deref(), Some("code-reviewer"));
                assert_eq!(subagent.state.as_deref(), Some("running"));
                assert_eq!(subagent.summary.as_deref(), Some("Reviewing PR diff"));
            }
            other => panic!("expected SubagentPatch, got {other:?}"),
        }

        // Completed activity update without explicit subagent state must NOT mark subagent idle.
        let activity_done = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "act-1",
            "title": "subAgentActivity",
            "status": "completed",
            "rawInput": {
                "agentThreadId": "thread-act-9",
                "summary": "Finished single grep step"
            }
        });
        match normalize_tool_call(&activity_done) {
            Some(AcpAdapterProjection::SubagentPatch { subagent, .. }) => {
                assert_eq!(subagent.state, None, "activity completion must not transition subagent to idle");
            }
            other => panic!("expected SubagentPatch, got {other:?}"),
        }
    }

    #[test]
    fn collab_sparse_completion_and_continue_calls_never_mark_active_subagent_idle() {
        // Sparse completion update for a generic collabAgentToolCall (e.g. after spawnAgent):
        let sparse_done = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "collab-spawn-1",
            "title": "collabAgentToolCall",
            "status": "completed",
            "_meta": { "codex": { "toolName": "collabAgentToolCall" } }
        });
        match normalize_tool_call(&sparse_done) {
            Some(AcpAdapterProjection::SubagentPatch { subagent, suppress_tool }) => {
                assert!(suppress_tool);
                assert_eq!(subagent.state, None, "sparse collab completion must not emit idle");
            }
            other => panic!("expected SubagentPatch, got {other:?}"),
        }

        // sendInput / resumeAgent completing without agentsStates keeps subagent running:
        for action in ["sendInput", "resumeAgent"] {
            let msg = json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": format!("collab-{action}"),
                "title": "collabAgentToolCall",
                "status": "completed",
                "rawInput": {
                    "tool": action,
                    "receiverThreadIds": ["thread-sub-202"]
                }
            });
            match normalize_tool_call(&msg) {
                Some(AcpAdapterProjection::SubagentPatch { subagent, .. }) => {
                    assert_eq!(subagent.state.as_deref(), Some("running"), "{action} completion must keep running");
                }
                other => panic!("expected SubagentPatch for {action}, got {other:?}"),
            }
        }

        // wait completing without agentsStates leaves state untouched (None):
        let wait_no_states = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "collab-wait-1",
            "title": "collabAgentToolCall",
            "status": "completed",
            "rawInput": {
                "tool": "wait",
                "receiverThreadIds": ["thread-sub-202"]
            }
        });
        match normalize_tool_call(&wait_no_states) {
            Some(AcpAdapterProjection::SubagentPatch { subagent, .. }) => {
                assert_eq!(subagent.state, None, "wait without agentsStates must not emit idle");
            }
            other => panic!("expected SubagentPatch, got {other:?}"),
        }

        // closeAgent completing explicitly transitions to idle:
        let close_done = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "collab-close-1",
            "title": "collabAgentToolCall",
            "status": "completed",
            "rawInput": {
                "tool": "closeAgent",
                "receiverThreadIds": ["thread-sub-202"]
            }
        });
        match normalize_tool_call(&close_done) {
            Some(AcpAdapterProjection::SubagentPatch { subagent, .. }) => {
                assert_eq!(subagent.state.as_deref(), Some("idle"));
            }
            other => panic!("expected SubagentPatch, got {other:?}"),
        }
    }

    #[test]
    fn bare_wait_tool_name_projects_subagent_patch_without_overwriting_title_or_state() {
        let bare_wait_sparse = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "wait-call-1",
            "title": "wait",
            "status": "completed",
            "_meta": { "codex": { "toolName": "wait" } },
            "rawInput": {
                "ids": ["thread-sub-303"],
                "timeout_ms": 30000
            }
        });
        match normalize_tool_call(&bare_wait_sparse) {
            Some(AcpAdapterProjection::SubagentPatch { subagent, suppress_tool }) => {
                assert!(suppress_tool);
                assert_eq!(subagent.session_id, "thread-sub-303");
                assert_eq!(subagent.title, None, "bare wait tool name must not overwrite subagent title");
                assert_eq!(subagent.state, None, "bare wait without agentsStates must not emit idle");
            }
            other => panic!("expected SubagentPatch for bare wait, got {other:?}"),
        }

        let bare_wait_settled = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "wait-call-2",
            "title": "wait",
            "status": "completed",
            "_meta": { "codex": { "toolName": "wait" } },
            "rawInput": { "tool": "wait", "ids": ["thread-sub-303"] },
            "rawOutput": {
                "agentsStates": {
                    "thread-sub-303": { "status": "completed", "message": "Finished audit" }
                }
            }
        });
        match normalize_tool_call(&bare_wait_settled) {
            Some(AcpAdapterProjection::SubagentPatch { subagent, .. }) => {
                assert_eq!(subagent.session_id, "thread-sub-303");
                assert_eq!(subagent.state.as_deref(), Some("idle"));
                assert_eq!(subagent.summary.as_deref(), Some("Finished audit"));
            }
            other => panic!("expected SubagentPatch, got {other:?}"),
        }
    }
}
