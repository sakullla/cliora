//! Antigravity (`agy`) ACP protocol dialect normalization and launch flags.
//!
//! Keeps all `agy`-private wire fields (`_meta.antigravity`, `update_steps`,
//! `invoke_subagent`, `manage_subagents`, `send_message`, `ask_question`,
//! `toolSummary`, `--stdio`/`--add-dir`/`--agent`/`--sandbox`) inside the
//! Antigravity adapter so shared `src-tauri/src/acp/` remains CLI-agnostic.

use serde_json::{json, Map, Value};

use crate::acp::capabilities::{
    merge_usage_meta, normalize_plan_priority, normalize_plan_status, parse_model_usage_list,
    AcpAgentDescriptor, AcpPlanEntry, AcpUsageMeta,
};
use crate::acp::protocol::{EnvironmentSupport, SystemPromptSupport};
use crate::acp::timeline::{cap, AcpToolLocation};
use crate::adapters::{
    AcpAdapterProjection, AcpLaunchContext, AcpSubagentProjection, AcpToolPatch,
};

const MAX_PLAN_ENTRIES: usize = 200;

/// Parse `rawInput` whether the upstream agent sent a JSON object or a JSON-encoded string.
fn raw_input_object(update: &Value) -> Option<Value> {
    let raw = update.get("rawInput").or_else(|| update.get("input")).or_else(|| update.get("args"))?;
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
        .and_then(|m| m.get("antigravity"))
        .and_then(|ag| str_any(ag, &["toolName", "name"]))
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

fn tool_status_to_subagent_state(status: Option<&str>) -> Option<String> {
    match status?.trim().to_ascii_lowercase().as_str() {
        "completed" | "done" | "idle" => Some("idle".into()),
        "failed" | "error" => Some("failed".into()),
        "cancelled" | "canceled" => Some("cancelled".into()),
        "in_progress" | "running" | "pending" => Some("running".into()),
        "requires_action" => Some("requires_action".into()),
        _ => None,
    }
}

fn extract_conversation_id(update: &Value, input: Option<&Value>, output: Option<&Value>) -> Option<String> {
    let keys = ["conversationId", "conversation_id", "sessionId", "session_id", "subagentSessionId", "subagentId"];
    if let Some(id) = output.and_then(|o| str_any(o, &keys)) {
        return Some(id.to_owned());
    }
    if let Some(id) = update
        .get("_meta")
        .and_then(|m| m.get("antigravity").or(Some(m)))
        .and_then(|o| str_any(o, &keys))
    {
        return Some(id.to_owned());
    }
    if let Some(id) = input.and_then(|i| str_any(i, &keys)) {
        return Some(id.to_owned());
    }
    // Also inspect `content` array for `{ "type": "session", "sessionId": ... }`.
    if let Some(items) = update.get("content").and_then(Value::as_array) {
        for item in items {
            if item.get("type").and_then(Value::as_str) == Some("session") {
                if let Some(id) = str_any(item, &keys) {
                    return Some(id.to_owned());
                }
            }
        }
    }
    None
}

fn extract_output_summary(update: &Value, output: Option<&Value>) -> Option<String> {
    if let Some(text) = output.and_then(|o| str_any(o, &["summary", "result", "response", "message", "text"])) {
        return Some(cap(text, 400).0);
    }
    if let Some(Value::String(raw)) = update.get("rawOutput") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && !trimmed.starts_with('{') {
            return Some(cap(trimmed, 400).0);
        }
    }
    if let Some(items) = update.get("content").and_then(Value::as_array) {
        for item in items {
            if let Some(text) = item
                .get("content")
                .and_then(|c| c.get("text"))
                .or_else(|| item.get("text"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|t| !t.is_empty())
            {
                return Some(cap(text, 400).0);
            }
        }
    }
    None
}

pub(crate) fn launch_args(ctx: &AcpLaunchContext) -> Vec<String> {
    // YOLO (`--dangerously-skip-permissions`) is declared once on `AcpEntry.yolo`
    // as `AcpYolo::Args` so `toggles_at_runtime()` accurately returns `false`
    // and `apply_acp_yolo` stays the single owner across local/remote launches.
    let mut args = vec!["--stdio".to_owned()];
    for dir in &ctx.additional_directories {
        let trimmed = dir.trim();
        if !trimmed.is_empty() {
            args.push("--add-dir".to_owned());
            args.push(trimmed.to_owned());
        }
    }
    if let Some(agent) = ctx.agent.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--agent".to_owned());
        args.push(agent.to_owned());
    }
    let sandbox = ctx
        .sandbox
        .as_deref()
        .or_else(|| ctx.session_options.get("sandbox").map(String::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(sandbox) = sandbox {
        args.push("--sandbox".to_owned());
        args.push(sandbox.to_owned());
    }
    args
}

pub(crate) fn augment_capabilities(
    init_result: &Value,
    descriptor: &mut AcpAgentDescriptor,
    env: &mut EnvironmentSupport,
) {
    let ag_meta = init_result
        .get("_meta")
        .and_then(|m| m.get("antigravity"))
        .or_else(|| {
            init_result
                .get("agentCapabilities")
                .and_then(|c| c.get("_meta"))
                .and_then(|m| m.get("antigravity"))
        });
    let Some(ag) = ag_meta.and_then(Value::as_object) else {
        return;
    };
    if let Some(sp) = ag.get("systemPrompt").and_then(Value::as_object) {
        let append = sp
            .get("append")
            .is_some_and(|v| !v.is_null() && v.as_bool() != Some(false));
        let override_mode = sp
            .get("override")
            .is_some_and(|v| !v.is_null() && v.as_bool() != Some(false));
        if append {
            descriptor.system_prompt.append = true;
            if env.system_prompt == SystemPromptSupport::None {
                env.system_prompt = SystemPromptSupport::AppendOnly;
            }
        }
        if override_mode {
            descriptor.system_prompt.override_mode = true;
            env.system_prompt = SystemPromptSupport::AppendAndOverride;
        }
    }
    let mut ext = Map::new();
    for key in ["tier", "autoReview", "turnUsage"] {
        if let Some(value) = ag.get(key).filter(|v| !v.is_null()) {
            ext.insert(key.to_owned(), value.clone());
        }
    }
    if !ext.is_empty() {
        descriptor.extensions = Some(json!({ "antigravity": Value::Object(ext) }));
    }
}

pub(crate) fn is_user_question(tool: &Value) -> bool {
    if let Some(name) = tool_name(tool) {
        if matches!(name.as_str(), "ask_question" | "ask_user_question" | "askuserquestion") {
            return true;
        }
    }
    if let Some(title) = str_any(tool, &["title"]) {
        let lower = title.to_ascii_lowercase();
        if lower == "ask_question"
            || lower == "run ask_question"
            || lower.starts_with("ask_question:")
            || lower.starts_with("ask_question ")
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

fn normalize_update_steps(input: &Value) -> Option<AcpAdapterProjection> {
    let steps = input
        .get("steps")
        .or_else(|| input.get("entries"))
        .and_then(Value::as_array)?;
    let entries: Vec<AcpPlanEntry> = steps
        .iter()
        .take(MAX_PLAN_ENTRIES)
        .filter_map(|step| {
            let content = str_any(step, &["title", "content", "step", "description"])?;
            let status = step
                .get("status")
                .and_then(Value::as_str)
                .map(normalize_plan_status)
                .unwrap_or("pending");
            let priority = normalize_plan_priority(step.get("priority").and_then(Value::as_str));
            Some(AcpPlanEntry {
                content: cap(content, 2_000).0,
                priority,
                status,
            })
        })
        .collect();
    if entries.is_empty() && !steps.is_empty() {
        // Schema drift: non-empty `steps` array with no recognizable fields.
        return None;
    }
    Some(AcpAdapterProjection::PlanSteps {
        plan_id: "steps".to_owned(),
        entries,
        markdown: None,
        suppress_tool: true,
    })
}

fn normalize_invoke_subagent(update: &Value, input: Option<&Value>, output: Option<&Value>) -> Option<AcpAdapterProjection> {
    let call_id = str_any(update, &["toolCallId"]).unwrap_or("");
    let conv_id = extract_conversation_id(update, input, output);
    let session_id = conv_id.clone().or_else(|| (!call_id.is_empty()).then(|| call_id.to_owned()))?;
    let role = input.and_then(|i| str_any(i, &["Role", "role"])).map(ToOwned::to_owned);
    let agent_type = input
        .and_then(|i| str_any(i, &["TypeName", "typeName", "agentType", "type"]))
        .map(ToOwned::to_owned);
    let model = input.and_then(|i| str_any(i, &["Model", "model"])).map(ToOwned::to_owned);
    let workspace = input
        .and_then(|i| str_any(i, &["Workspace", "workspace", "cwd"]))
        .map(ToOwned::to_owned);
    let prompt_text = input.and_then(|i| str_any(i, &["Prompt", "prompt", "Description", "description"]));
    let title = input
        .and_then(|i| str_any(i, &["Title", "title"]))
        .map(ToOwned::to_owned)
        .or_else(|| role.clone())
        .or_else(|| agent_type.clone());
    // Schema drift guard: if there is neither conversationId nor any subagent
    // metadata on a brand-new call, degrade to a readable raw tool card.
    if conv_id.is_none() && role.is_none() && agent_type.is_none() && prompt_text.is_none() && output.is_none() {
        return None;
    }
    let state = tool_status_to_subagent_state(update.get("status").and_then(Value::as_str));
    let summary = extract_output_summary(update, output);
    Some(AcpAdapterProjection::SubagentRef {
        subagent: AcpSubagentProjection {
            session_id,
            reference_session_id: conv_id,
            title,
            description: prompt_text.map(|t| cap(t, 1_000).0),
            role,
            agent_type,
            model,
            workspace,
            state,
            summary,
        },
        suppress_tool: true,
    })
}

fn normalize_manage_or_send(
    kind: &str,
    update: &Value,
    input: Option<&Value>,
    output: Option<&Value>,
) -> Option<AcpAdapterProjection> {
    let conv_id = extract_conversation_id(update, input, output)?;
    let action = input.and_then(|i| str_any(i, &["Action", "action", "Command", "command"]));
    let state = match action.map(str::to_ascii_lowercase).as_deref() {
        Some("cancel" | "stop" | "kill" | "terminate") => Some("cancelled".to_owned()),
        Some("resume" | "continue") => Some("running".to_owned()),
        _ => output
            .and_then(|o| str_any(o, &["state", "status"]))
            .and_then(|s| tool_status_to_subagent_state(Some(s)))
            .or_else(|| {
                if kind == "send_message" {
                    tool_status_to_subagent_state(update.get("status").and_then(Value::as_str))
                } else {
                    None
                }
            }),
    };
    let summary = extract_output_summary(update, output).or_else(|| {
        if kind == "send_message" {
            input
                .and_then(|i| str_any(i, &["Message", "message", "Content", "content", "Text", "text"]))
                .map(|m| cap(m, 400).0)
        } else {
            None
        }
    });
    Some(AcpAdapterProjection::SubagentPatch {
        subagent: AcpSubagentProjection {
            session_id: conv_id.clone(),
            reference_session_id: Some(conv_id),
            state,
            summary,
            ..AcpSubagentProjection::default()
        },
        suppress_tool: true,
    })
}

fn extract_tool_patch(update: &Value, input: Option<&Value>) -> Option<AcpAdapterProjection> {
    let summary = input
        .and_then(|i| str_any(i, &["toolSummary", "tool_summary"]))
        .or_else(|| update.get("_meta").and_then(|m| str_any(m, &["toolSummary", "tool_summary"])))
        .map(|s| cap(s, 300).0);
    let mut locations = Vec::new();
    let has_existing_locations = update
        .get("locations")
        .and_then(Value::as_array)
        .is_some_and(|items| !items.is_empty());
    if !has_existing_locations {
        if let Some(inp) = input {
            let path = str_any(
                inp,
                &[
                    "TargetFile",
                    "AbsolutePath",
                    "FilePath",
                    "filePath",
                    "file_path",
                    "path",
                    "DirectoryPath",
                    "SearchPath",
                    "target_file",
                ],
            );
            if let Some(path) = path {
                let line = ["StartLine", "start_line", "line", "Line"]
                    .iter()
                    .find_map(|key| inp.get(*key).and_then(Value::as_u64));
                locations.push(AcpToolLocation {
                    path: cap(path, 4_096).0,
                    line,
                });
            }
        }
    }
    if summary.is_none() && locations.is_empty() {
        return None;
    }
    Some(AcpAdapterProjection::ToolSummary {
        patch: AcpToolPatch {
            title: summary,
            tool_kind: None,
            locations,
        },
    })
}

pub(crate) fn normalize_tool_call(update: &Value) -> Option<AcpAdapterProjection> {
    let input = raw_input_object(update);
    let output = raw_output_object(update);
    if let Some(name) = tool_name(update) {
        match name.as_str() {
            "update_steps" => {
                if let Some(inp) = input.as_ref() {
                    return normalize_update_steps(inp);
                }
                return None;
            }
            "invoke_subagent" => {
                return normalize_invoke_subagent(update, input.as_ref(), output.as_ref());
            }
            "manage_subagents" => {
                return normalize_manage_or_send("manage_subagents", update, input.as_ref(), output.as_ref());
            }
            "send_message" => {
                return normalize_manage_or_send("send_message", update, input.as_ref(), output.as_ref());
            }
            _ => {}
        }
    }
    extract_tool_patch(update, input.as_ref())
}

pub(crate) fn extract_usage_meta(update: &Value) -> Option<AcpUsageMeta> {
    let ag = update.get("_meta").and_then(|m| m.get("antigravity"))?;
    let mut parsed = AcpUsageMeta::default();
    if let Some(tier) = str_any(ag, &["tier"]) {
        parsed.tier = Some(cap(tier, 100).0);
    }
    if let Some(turn) = ag.get("turnUsage").or_else(|| ag.get("turn_usage")) {
        parsed.turn_input_tokens = turn
            .get("inputTokens")
            .or_else(|| turn.get("input_tokens"))
            .and_then(Value::as_u64);
        parsed.turn_output_tokens = turn
            .get("outputTokens")
            .or_else(|| turn.get("output_tokens"))
            .and_then(Value::as_u64);
    }
    if let Some(mu) = ag.get("modelUsage").or_else(|| ag.get("model_usage")) {
        parsed.model_usage = parse_model_usage_list(mu);
    }
    merge_usage_meta(None, Some(parsed))
}
