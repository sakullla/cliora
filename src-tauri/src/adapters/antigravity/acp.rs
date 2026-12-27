//! Antigravity (`agy`) ACP protocol dialect normalization and launch flags.
//!
//! Keeps all `agy`-private wire fields (`_meta.antigravity`, `update_steps`,
//! `invoke_subagent`, `manage_subagents`, `send_message`, `ask_question`,
//! `toolSummary`, `--stdio`/`--add-dir`/`--agent`/`--sandbox`) inside the
//! Antigravity adapter so shared `src-tauri/src/acp/` remains CLI-agnostic.

use crate::adapters::event_fields::str_any;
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

const CONVERSATION_ID_KEYS: &[&str] = &[
    "conversationId",
    "conversation_id",
    "sessionId",
    "session_id",
    "subagentSessionId",
    "subagentId",
    "Recipient",
    "recipient",
    "targetConversationId",
    "target_conversation_id",
];

const CONVERSATION_ID_ARRAY_KEYS: &[&str] = &[
    "ConversationIds",
    "conversationIds",
    "conversation_ids",
    "sessionIds",
    "session_ids",
    "subagentIds",
];

const OUTPUT_WRAPPER_KEYS: &[&str] = &[
    "output",
    "text",
    "result",
    "response",
    "content",
    "value",
    "message",
    "data",
];

const MAX_OUTPUT_NESTING_DEPTH: usize = 6;

fn has_id_array(obj: &Value) -> bool {
    CONVERSATION_ID_ARRAY_KEYS
        .iter()
        .any(|key| obj.get(*key).and_then(Value::as_array).is_some_and(|a| !a.is_empty()))
}

fn has_launch_receipt_fields(obj: &Value) -> bool {
    obj.get("logAbsoluteUri").is_some()
        || obj.get("log_absolute_uri").is_some()
        || obj.get("workspaceUris").is_some()
        || obj.get("workspace_uris").is_some()
        || obj.get("logUri").is_some()
        || obj.get("isAsync").and_then(Value::as_bool) == Some(true)
        || obj.get("async").and_then(Value::as_bool) == Some(true)
        || obj.get("background").and_then(Value::as_bool) == Some(true)
        || str_any(obj, &["status"]).is_some_and(|s| s.eq_ignore_ascii_case("async_launched"))
}

fn has_conv_or_receipt(obj: &Value) -> bool {
    str_any(obj, CONVERSATION_ID_KEYS).is_some()
        || has_id_array(obj)
        || has_launch_receipt_fields(obj)
}

/// Extract a JSON object from raw text, even when wrapped in descriptive prose
/// (e.g. `"Created the following subagent:\n{ \"conversationId\": \"...\" }\n..."`).
fn parse_embedded_json_object(text: &str) -> Option<Value> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
        if val.is_object() {
            return Some(val);
        }
    }
    let mut fallback: Option<Value> = None;
    for (start, _) in text.match_indices('{').take(64) {
        let mut iter = serde_json::Deserializer::from_str(&text[start..]).into_iter::<Value>();
        if let Some(Ok(val)) = iter.next() {
            if val.is_object() {
                if has_conv_or_receipt(&val) {
                    return Some(val);
                }
                if fallback.is_none() {
                    fallback = Some(val);
                }
            }
        }
    }
    fallback
}

fn collect_value_texts(value: &Value, depth: usize, out: &mut Vec<String>) {
    if depth > MAX_OUTPUT_NESTING_DEPTH {
        return;
    }
    match value {
        Value::String(text) => {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                out.push(text.clone());
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_value_texts(item, depth + 1, out);
            }
        }
        Value::Object(map) => {
            for key in OUTPUT_WRAPPER_KEYS {
                if let Some(nested) = map.get(*key) {
                    collect_value_texts(nested, depth + 1, out);
                }
            }
            if let Some(resource_text) = map
                .get("resource")
                .and_then(|r| r.get("text"))
                .and_then(Value::as_str)
            {
                if !resource_text.trim().is_empty() {
                    out.push(resource_text.to_owned());
                }
            }
        }
        _ => {}
    }
}

/// Extract concatenated raw output text from `rawOutput`, `output`, or `content` blocks
/// (including nested wrapper keys such as `output`/`text`/`result`/`response`/`content`/`value`).
fn raw_output_text(update: &Value) -> Option<String> {
    let mut parts = Vec::new();
    for key in ["rawOutput", "output"] {
        if let Some(field) = update.get(key).filter(|v| !v.is_null()) {
            collect_value_texts(field, 0, &mut parts);
            if !parts.is_empty() {
                return Some(parts.join("\n"));
            }
        }
    }
    if let Some(content) = update.get("content").filter(|v| !v.is_null()) {
        collect_value_texts(content, 0, &mut parts);
        if !parts.is_empty() {
            return Some(parts.join("\n"));
        }
    }
    None
}

/// Parse `rawInput` whether the upstream agent sent a JSON object or a JSON-encoded string.
fn raw_input_object(update: &Value) -> Option<Value> {
    let raw = update
        .get("rawInput")
        .filter(|field| !field.is_null())
        .or_else(|| update.get("input").filter(|field| !field.is_null()))
        .or_else(|| update.get("args"))?;
    match raw {
        Value::Object(_) => Some(raw.clone()),
        Value::String(text) => serde_json::from_str::<Value>(text).ok().filter(Value::is_object),
        _ => None,
    }
}

fn inherit_parent_output_flags(parent: &Value, child: &mut Value) {
    let child_is_receipt = has_conv_or_receipt(child);
    let (Some(parent_map), Some(child_map)) = (parent.as_object(), child.as_object_mut()) else {
        return;
    };
    for key in ["isAsync", "async", "background"] {
        if !child_map.contains_key(key) {
            if let Some(val) = parent_map.get(key) {
                child_map.insert(key.to_owned(), val.clone());
            }
        }
    }
    for key in ["state", "status"] {
        if !child_map.contains_key(key) {
            if let Some(val) = parent_map.get(key) {
                let copy = if child_is_receipt {
                    // Never copy benign tool-wrapper completion statuses
                    // (`completed`/`done`/`idle`) onto a launch receipt; only
                    // inherit explicit async markers or abnormal/active states.
                    val.as_str().is_some_and(|raw| {
                        matches!(
                            raw.trim().to_ascii_lowercase().as_str(),
                            "async_launched"
                                | "failed"
                                | "error"
                                | "cancelled"
                                | "canceled"
                                | "running"
                                | "in_progress"
                                | "pending"
                                | "requires_action"
                        )
                    })
                } else {
                    true
                };
                if copy {
                    child_map.insert(key.to_owned(), val.clone());
                }
            }
        }
    }
}

fn find_nested_output_object(value: &Value, depth: usize) -> Option<Value> {
    if depth > MAX_OUTPUT_NESTING_DEPTH {
        return None;
    }
    match value {
        Value::String(text) => {
            let parsed = parse_embedded_json_object(text)?;
            if has_conv_or_receipt(&parsed) {
                return Some(parsed);
            }
            find_nested_output_object(&parsed, depth + 1).or(Some(parsed))
        }
        Value::Array(items) => {
            let mut fallback = None;
            for item in items {
                if let Some(found) = find_nested_output_object(item, depth + 1) {
                    if has_conv_or_receipt(&found) {
                        return Some(found);
                    }
                    if fallback.is_none() {
                        fallback = Some(found);
                    }
                }
            }
            fallback
        }
        Value::Object(map) => {
            if str_any(value, CONVERSATION_ID_KEYS).is_some() || has_id_array(value) {
                return Some(value.clone());
            }
            for key in OUTPUT_WRAPPER_KEYS {
                if let Some(nested) = map.get(*key) {
                    if let Some(mut found) = find_nested_output_object(nested, depth + 1) {
                        if has_conv_or_receipt(&found) {
                            inherit_parent_output_flags(value, &mut found);
                            return Some(found);
                        }
                    }
                }
            }
            if has_launch_receipt_fields(value) || depth == 0 {
                return Some(value.clone());
            }
            None
        }
        _ => None,
    }
}

fn raw_output_object(update: &Value) -> Option<Value> {
    let mut fallback: Option<Value> = None;
    for key in ["rawOutput", "output"] {
        if let Some(raw) = update.get(key).filter(|field| !field.is_null()) {
            if let Some(obj) = find_nested_output_object(raw, 0) {
                if has_conv_or_receipt(&obj) {
                    return Some(obj);
                }
                if fallback.is_none() {
                    fallback = Some(obj);
                }
            }
        }
    }
    if let Some(content) = update.get("content").filter(|field| !field.is_null()) {
        if let Some(mut obj) = find_nested_output_object(content, 0) {
            if has_conv_or_receipt(&obj) {
                if let Some(parent) = fallback.as_ref() {
                    inherit_parent_output_flags(parent, &mut obj);
                }
                return Some(obj);
            }
        }
    }
    fallback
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

fn extract_conversation_id_from_content(value: &Value, depth: usize) -> Option<String> {
    if depth > MAX_OUTPUT_NESTING_DEPTH {
        return None;
    }
    match value {
        Value::String(text) => parse_embedded_json_object(text)
            .and_then(|obj| str_any(&obj, CONVERSATION_ID_KEYS).map(ToOwned::to_owned)),
        Value::Array(items) => items
            .iter()
            .find_map(|item| extract_conversation_id_from_content(item, depth + 1)),
        Value::Object(map) => {
            if map.get("type").and_then(Value::as_str) == Some("session") {
                if let Some(id) = str_any(value, CONVERSATION_ID_KEYS) {
                    return Some(id.to_owned());
                }
            }
            for key in ["content", "text", "output", "result", "response", "value"] {
                if let Some(nested) = map.get(key) {
                    if let Some(id) = extract_conversation_id_from_content(nested, depth + 1) {
                        return Some(id);
                    }
                }
            }
            None
        }
        _ => None,
    }
}

fn extract_conversation_id(update: &Value, input: Option<&Value>, output: Option<&Value>) -> Option<String> {
    if let Some(id) = output.and_then(|o| str_any(o, CONVERSATION_ID_KEYS)) {
        return Some(id.to_owned());
    }
    if let Some(id) = update
        .get("_meta")
        .and_then(|m| m.get("antigravity").or(Some(m)))
        .and_then(|o| str_any(o, CONVERSATION_ID_KEYS))
    {
        return Some(id.to_owned());
    }
    if let Some(id) = input.and_then(|i| str_any(i, CONVERSATION_ID_KEYS)) {
        return Some(id.to_owned());
    }
    // Also inspect `content` (array, single block, or text) for `{ "type": "session", "sessionId": ... }`
    // or embedded JSON inside text blocks.
    if let Some(content) = update.get("content").filter(|v| !v.is_null()) {
        if let Some(id) = extract_conversation_id_from_content(content, 0) {
            return Some(id);
        }
    }
    None
}

fn collect_id_array(obj: &Value, out: &mut Vec<String>) {
    for key in CONVERSATION_ID_ARRAY_KEYS {
        if let Some(items) = obj.get(*key).and_then(Value::as_array) {
            for item in items {
                if let Some(id) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    if !out.iter().any(|existing| existing == id) {
                        out.push(id.to_owned());
                    }
                }
            }
        }
    }
}

fn extract_conversation_ids(update: &Value, input: Option<&Value>, output: Option<&Value>) -> Vec<String> {
    let mut ids = Vec::new();
    if let Some(inp) = input {
        collect_id_array(inp, &mut ids);
    }
    if let Some(out) = output {
        collect_id_array(out, &mut ids);
    }
    if let Some(meta) = update.get("_meta").and_then(|m| m.get("antigravity").or(Some(m))) {
        collect_id_array(meta, &mut ids);
    }
    if ids.is_empty() {
        if let Some(id) = extract_conversation_id(update, input, output) {
            ids.push(id);
        }
    }
    ids
}

fn is_async_creation_receipt_text(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("created the following subagent")
        || lower.contains("will send you a message")
        || lower.contains("will notify you when")
        || lower.contains("subagent created")
}

fn explicit_output_state(output: Option<&Value>) -> Option<String> {
    let raw = output.and_then(|o| str_any(o, &["state", "status"]))?;
    tool_status_to_subagent_state(Some(raw))
}

fn has_real_summary(output: Option<&Value>) -> bool {
    output
        .and_then(|o| str_any(o, &["summary", "result", "response"]))
        .map(str::trim)
        .is_some_and(|text| {
            !text.is_empty()
                && !text.starts_with('{')
                && !is_async_creation_receipt_text(text)
                && !parse_embedded_json_object(text).is_some_and(|obj| has_conv_or_receipt(&obj))
        })
}

fn input_requests_async(input: Option<&Value>) -> bool {
    let Some(inp) = input else {
        return false;
    };
    ["async", "Async", "isAsync", "background", "Background", "runInBackground", "run_in_background"]
        .iter()
        .any(|key| inp.get(*key).and_then(Value::as_bool) == Some(true))
}

fn output_is_benign_completion_wrapper_around_receipt(update: &Value, output: Option<&Value>) -> bool {
    let Some(o) = output else {
        return false;
    };
    !has_conv_or_receipt(o)
        && explicit_output_state(Some(o)).as_deref() == Some("idle")
        && !has_real_summary(Some(o))
        && raw_output_text(update).is_some_and(|text| is_async_creation_receipt_text(&text))
}

fn is_async_creation_receipt(
    update: &Value,
    input: Option<&Value>,
    output: Option<&Value>,
    conv_id: Option<&str>,
) -> bool {
    if explicit_output_state(output)
        .is_some_and(|s| matches!(s.as_str(), "idle" | "completed" | "failed" | "cancelled"))
        && !output_is_benign_completion_wrapper_around_receipt(update, output)
    {
        return false;
    }
    if has_real_summary(output) {
        return false;
    }
    if input_requests_async(input) {
        return true;
    }
    if let Some(raw_text) = raw_output_text(update) {
        if is_async_creation_receipt_text(&raw_text) {
            return true;
        }
    }
    if let Some(o) = output {
        let has_async_flag = o.get("isAsync").and_then(Value::as_bool) == Some(true)
            || o.get("async").and_then(Value::as_bool) == Some(true)
            || o.get("background").and_then(Value::as_bool) == Some(true)
            || str_any(o, &["status"]).is_some_and(|s| s.eq_ignore_ascii_case("async_launched"));
        if has_async_flag {
            return true;
        }
        let has_receipt_fields = o.get("logAbsoluteUri").is_some()
            || o.get("log_absolute_uri").is_some()
            || o.get("workspaceUris").is_some()
            || o.get("workspace_uris").is_some()
            || o.get("logUri").is_some();
        if conv_id.is_some() && has_receipt_fields {
            return true;
        }
    }
    false
}

fn is_usable_summary_text(text: &str) -> bool {
    let trimmed = text.trim();
    !trimmed.is_empty()
        && !trimmed.starts_with('{')
        && !is_async_creation_receipt_text(trimmed)
        && !parse_embedded_json_object(trimmed).is_some_and(|obj| has_conv_or_receipt(&obj))
}

fn extract_output_summary(update: &Value, output: Option<&Value>) -> Option<String> {
    if let Some(text) = output.and_then(|o| str_any(o, &["summary", "result", "response", "message", "text"])) {
        if is_usable_summary_text(text) {
            return Some(cap(text, 400).0);
        }
    }
    if let Some(Value::String(raw)) = update.get("rawOutput") {
        let trimmed = raw.trim();
        if is_usable_summary_text(trimmed) {
            return Some(cap(trimmed, 400).0);
        }
    }
    if let Some(content) = update.get("content").filter(|v| !v.is_null()) {
        let mut texts = Vec::new();
        collect_value_texts(content, 0, &mut texts);
        for text in texts {
            if is_usable_summary_text(&text) {
                return Some(cap(text.trim(), 400).0);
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
    let async_receipt = is_async_creation_receipt(update, input, output, conv_id.as_deref());
    let is_content_chunk = update.get("sessionUpdate").and_then(Value::as_str) == Some("tool_call_content_chunk");
    let summary = if async_receipt {
        None
    } else if is_content_chunk {
        output
            .and_then(|o| str_any(o, &["summary"]))
            .filter(|t| is_usable_summary_text(t))
            .map(|t| cap(t, 400).0)
    } else {
        extract_output_summary(update, output)
    };
    // Schema drift guard: if there is neither conversationId nor any subagent
    // metadata on a brand-new call, degrade to a readable raw tool card.
    if conv_id.is_none()
        && role.is_none()
        && agent_type.is_none()
        && prompt_text.is_none()
        && output.is_none()
        && summary.is_none()
        && !async_receipt
    {
        return None;
    }
    let tool_state = tool_status_to_subagent_state(update.get("status").and_then(Value::as_str));
    let out_state = explicit_output_state(output)
        .filter(|_| !output_is_benign_completion_wrapper_around_receipt(update, output));
    let state = if matches!(tool_state.as_deref(), Some("failed" | "cancelled")) {
        tool_state
    } else if let Some(out_state) = out_state {
        Some(out_state)
    } else if async_receipt && matches!(tool_state.as_deref(), Some("idle" | "running") | None) {
        Some("running".to_owned())
    } else {
        tool_state
    };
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
    let action = input.and_then(|i| str_any(i, &["Action", "action", "Command", "command"]));
    let action_lower = action.map(str::to_ascii_lowercase);
    if kind == "manage_subagents"
        && matches!(
            action_lower.as_deref(),
            Some("kill_all" | "cancel_all" | "stop_all" | "terminate_all" | "killall" | "stopall")
        )
    {
        return Some(AcpAdapterProjection::SettleActiveSubagents {
            state: "cancelled",
            suppress_tool: true,
        });
    }
    let ids = extract_conversation_ids(update, input, output);
    if ids.is_empty() {
        return None;
    }
    let state = if kind == "send_message" {
        explicit_output_state(output)
            .filter(|s| matches!(s.as_str(), "failed" | "cancelled" | "running" | "requires_action"))
            .or_else(|| {
                match update
                    .get("status")
                    .and_then(Value::as_str)
                    .map(|s| s.trim().to_ascii_lowercase())
                    .as_deref()
                {
                    Some("failed" | "error") => Some("failed".to_owned()),
                    Some("cancelled" | "canceled") => Some("cancelled".to_owned()),
                    Some("in_progress" | "running" | "pending") => Some("running".to_owned()),
                    Some("requires_action") => Some("requires_action".to_owned()),
                    // Sending a message completing (in tool status or rawOutput) only means
                    // the message was delivered, never that the subagent itself became
                    // idle/finished; preserve its existing state.
                    _ => None,
                }
            })
    } else {
        match action_lower.as_deref() {
            Some("cancel" | "stop" | "kill" | "terminate") => Some("cancelled".to_owned()),
            Some("resume" | "continue") => Some("running".to_owned()),
            _ => explicit_output_state(output),
        }
    };
    // Never copy the parent's outgoing `send_message` payload (`rawInput.Message`,
    // `Content`, `Text`) or delivery receipts into the target subagent's summary.
    let summary = if kind == "send_message" {
        None
    } else {
        extract_output_summary(update, output)
    };
    let mut patches: Vec<AcpAdapterProjection> = ids
        .into_iter()
        .map(|conv_id| AcpAdapterProjection::SubagentPatch {
            subagent: AcpSubagentProjection {
                session_id: conv_id.clone(),
                reference_session_id: Some(conv_id),
                state: state.clone(),
                summary: summary.clone(),
                ..AcpSubagentProjection::default()
            },
            suppress_tool: true,
        })
        .collect();
    if patches.len() == 1 {
        patches.pop()
    } else {
        Some(AcpAdapterProjection::Batch(patches))
    }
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

fn notification_text(params: &Value) -> Option<String> {
    if let Some(content) = params.get("content") {
        match content {
            Value::String(text) if !text.trim().is_empty() => return Some(text.clone()),
            Value::Object(_) => {
                if let Some(text) = content
                    .get("content")
                    .and_then(|c| c.get("text"))
                    .or_else(|| content.get("text"))
                    .and_then(Value::as_str)
                    .filter(|t| !t.trim().is_empty())
                {
                    return Some(text.to_owned());
                }
            }
            Value::Array(items) => {
                let joined: Vec<&str> = items
                    .iter()
                    .filter_map(|item| {
                        item.get("content")
                            .and_then(|c| c.get("text"))
                            .or_else(|| item.get("text"))
                            .and_then(Value::as_str)
                            .filter(|t| !t.trim().is_empty())
                    })
                    .collect();
                if !joined.is_empty() {
                    return Some(joined.join("\n"));
                }
            }
            _ => {}
        }
    }
    str_any(params, &["text", "message"]).map(ToOwned::to_owned)
}

fn is_force_cancel_text(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("all your subagents and background tasks have been stopped")
        || lower.contains("all subagents and background tasks have been stopped")
        || lower.contains("all your subagents have been stopped")
        || lower.contains("all subagents have been stopped")
        || lower.contains("all your subagents and background tasks have been cancelled")
        || lower.contains("all your subagents and background tasks have been canceled")
}

fn strip_code_fence(text: &str) -> &str {
    let trimmed = text.trim();
    let Some(after_open) = trimmed.strip_prefix("```") else {
        return trimmed;
    };
    let body = after_open
        .split_once('\n')
        .map(|(_, rest)| rest)
        .unwrap_or(after_open);
    body.trim_end().strip_suffix("```").unwrap_or(body).trim()
}

fn parse_return_message_content(raw: &str) -> (&'static str, Option<String>) {
    let cleaned = raw
        .split("</SYSTEM_MESSAGE>")
        .next()
        .unwrap_or(raw)
        .trim();
    if cleaned.is_empty() {
        return ("completed", None);
    }
    let candidate = strip_code_fence(cleaned);
    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(candidate) {
        let obj = Value::Object(map);
        let state = match str_any(&obj, &["status", "state"])
            .map(str::to_ascii_lowercase)
            .as_deref()
        {
            Some("failed" | "error") => "failed",
            Some("cancelled" | "canceled") => "cancelled",
            _ => "completed",
        };
        let summary = str_any(&obj, &["summary", "result", "message", "text"])
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(|t| cap(t, 400).0);
        return (state, summary);
    }
    if candidate.starts_with('{') {
        return ("completed", None);
    }
    ("completed", Some(cap(cleaned, 400).0))
}

fn extract_return_message_patches(text: &str) -> Vec<AcpAdapterProjection> {
    let has_system_envelope = text.contains("<SYSTEM_MESSAGE>");
    let starts: Vec<usize> = text.match_indices("[Message]").map(|(idx, _)| idx).collect();
    if starts.is_empty() {
        return Vec::new();
    }
    let mut ordered: Vec<(String, &'static str, Option<String>)> = Vec::new();
    for (idx, &start) in starts.iter().enumerate() {
        let end = starts.get(idx + 1).copied().unwrap_or(text.len());
        let segment = &text[start..end];
        let header_has_frame = has_system_envelope
            || segment.contains("timestamp=")
            || segment.contains("priority=")
            || segment.contains("content=");
        if !header_has_frame {
            continue;
        }
        let Some(after_sender) = segment.split_once("sender=").map(|(_, rest)| rest) else {
            continue;
        };
        let raw_sender = after_sender
            .split_whitespace()
            .next()
            .unwrap_or_default()
            .trim_matches(|ch: char| matches!(ch, ']' | ',' | ';' | '"' | '\'' | '<' | '>'));
        if raw_sender.is_empty()
            || raw_sender.len() > 200
            || raw_sender.chars().any(char::is_control)
            || matches!(raw_sender.to_ascii_lowercase().as_str(), "user" | "system" | "parent")
        {
            continue;
        }
        let (state, summary) = match segment.split_once("content=") {
            Some((_, body)) => parse_return_message_content(body),
            None => ("completed", None),
        };
        if let Some(existing) = ordered.iter_mut().find(|(id, _, _)| id == raw_sender) {
            existing.1 = state;
            if summary.is_some() {
                existing.2 = summary;
            }
        } else {
            ordered.push((raw_sender.to_owned(), state, summary));
        }
    }
    ordered
        .into_iter()
        .map(|(sender, state, summary)| AcpAdapterProjection::SubagentPatch {
            subagent: AcpSubagentProjection {
                session_id: sender.clone(),
                reference_session_id: Some(sender),
                state: Some(state.to_owned()),
                summary,
                ..AcpSubagentProjection::default()
            },
            suppress_tool: false,
        })
        .collect()
}

pub(crate) fn normalize_notification(_method: &str, params: &Value) -> Option<AcpAdapterProjection> {
    let text = notification_text(params)?;
    if is_force_cancel_text(&text) {
        return Some(AcpAdapterProjection::SettleActiveSubagents {
            state: "cancelled",
            suppress_tool: false,
        });
    }
    let mut patches = extract_return_message_patches(&text);
    if patches.is_empty() {
        return None;
    }
    if patches.len() == 1 {
        patches.pop()
    } else {
        Some(AcpAdapterProjection::Batch(patches))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invoke_subagent_async_receipt_keeps_running_and_extracts_embedded_conversation_id() {
        let update = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "agy-async-1",
            "title": "Run invoke_subagent",
            "status": "completed",
            "rawInput": {
                "Role": "Worker",
                "Prompt": "Inspect tokens"
            },
            "rawOutput": "Created the following subagent:\n{\"conversationId\":\"agy-bg-1\",\"logAbsoluteUri\":\"file:///tmp/agy-bg-1.log\",\"workspaceUris\":[\"file:///ws\"]}\nIt will send you a message when it finishes."
        });
        match normalize_tool_call(&update) {
            Some(AcpAdapterProjection::SubagentRef { subagent, suppress_tool }) => {
                assert!(suppress_tool);
                assert_eq!(subagent.session_id, "agy-bg-1");
                assert_eq!(subagent.reference_session_id.as_deref(), Some("agy-bg-1"));
                assert_eq!(subagent.state.as_deref(), Some("running"));
                assert_eq!(subagent.summary, None, "creation receipt must not become summary");
            }
            other => panic!("expected SubagentRef running, got {other:?}"),
        }
    }

    #[test]
    fn invoke_subagent_structural_receipt_without_prose_keeps_running() {
        let update = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "agy-async-2",
            "title": "Run invoke_subagent",
            "status": "completed",
            "rawOutput": {
                "conversationId": "agy-bg-2",
                "logAbsoluteUri": "file:///tmp/agy-bg-2.log",
                "workspaceUris": ["file:///ws"]
            }
        });
        match normalize_tool_call(&update) {
            Some(AcpAdapterProjection::SubagentRef { subagent, .. }) => {
                assert_eq!(subagent.session_id, "agy-bg-2");
                assert_eq!(subagent.state.as_deref(), Some("running"));
                assert_eq!(subagent.summary, None);
            }
            other => panic!("expected SubagentRef running, got {other:?}"),
        }
    }

    #[test]
    fn invoke_subagent_plain_text_async_receipt_without_json_keeps_running() {
        let update = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "agy-async-plain-1",
            "title": "Run invoke_subagent",
            "status": "completed",
            "rawOutput": "Created the following subagent. It will send you a message when it finishes."
        });
        match normalize_tool_call(&update) {
            Some(AcpAdapterProjection::SubagentRef { subagent, suppress_tool }) => {
                assert!(suppress_tool);
                assert_eq!(subagent.session_id, "agy-async-plain-1");
                assert_eq!(subagent.state.as_deref(), Some("running"));
                assert_eq!(subagent.summary, None);
            }
            other => panic!("expected SubagentRef running for plain-text receipt, got {other:?}"),
        }
    }

    #[test]
    fn send_message_completion_never_maps_to_idle() {
        let update = json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "agy-send-1",
            "title": "Run send_message",
            "status": "completed",
            "rawInput": {
                "Recipient": "agy-bg-1",
                "Message": "Please check dark theme contrast"
            }
        });
        match normalize_tool_call(&update) {
            Some(AcpAdapterProjection::SubagentPatch { subagent, suppress_tool }) => {
                assert!(suppress_tool);
                assert_eq!(subagent.session_id, "agy-bg-1");
                assert_ne!(subagent.state.as_deref(), Some("idle"));
                assert_eq!(subagent.state, None, "send_message completion must preserve existing state and never map to idle");
            }
            other => panic!("expected SubagentPatch preserving state, got {other:?}"),
        }

        // Even when rawOutput reports delivery status completed/done/idle, never map to idle.
        for raw_output in [
            json!({ "status": "completed" }),
            json!({ "status": "done" }),
            json!({ "state": "idle" }),
        ] {
            let delivered = json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "agy-send-2",
                "title": "Run send_message",
                "status": "completed",
                "rawInput": {
                    "Recipient": "agy-bg-1",
                    "Message": "Follow-up"
                },
                "rawOutput": raw_output
            });
            match normalize_tool_call(&delivered) {
                Some(AcpAdapterProjection::SubagentPatch { subagent, suppress_tool }) => {
                    assert!(suppress_tool);
                    assert_eq!(subagent.session_id, "agy-bg-1");
                    assert_eq!(
                        subagent.state, None,
                        "send_message rawOutput {raw_output} must preserve subagent state and never map to idle"
                    );
                }
                other => panic!("expected SubagentPatch preserving state for {raw_output}, got {other:?}"),
            }
        }

        // Explicit abnormal or active output states still pass through.
        for (raw_output, expected) in [
            (json!({ "status": "failed" }), "failed"),
            (json!({ "status": "cancelled" }), "cancelled"),
            (json!({ "state": "running" }), "running"),
            (json!({ "state": "requires_action" }), "requires_action"),
        ] {
            let update = json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "agy-send-3",
                "title": "Run send_message",
                "status": "completed",
                "rawInput": { "Recipient": "agy-bg-1", "Message": "Ping" },
                "rawOutput": raw_output
            });
            match normalize_tool_call(&update) {
                Some(AcpAdapterProjection::SubagentPatch { subagent, .. }) => {
                    assert_eq!(subagent.state.as_deref(), Some(expected));
                }
                other => panic!("expected SubagentPatch {expected} for {raw_output}, got {other:?}"),
            }
        }
    }

    #[test]
    fn manage_subagents_supports_kill_conversation_ids_and_kill_all() {
        let kill_many = json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "agy-kill-many",
            "title": "Run manage_subagents",
            "status": "completed",
            "rawInput": {
                "Action": "kill",
                "ConversationIds": ["agy-bg-1", "agy-bg-2"]
            }
        });
        match normalize_tool_call(&kill_many) {
            Some(AcpAdapterProjection::Batch(items)) => {
                assert_eq!(items.len(), 2);
                match &items[0] {
                    AcpAdapterProjection::SubagentPatch { subagent, suppress_tool } => {
                        assert!(*suppress_tool);
                        assert_eq!(subagent.session_id, "agy-bg-1");
                        assert_eq!(subagent.state.as_deref(), Some("cancelled"));
                    }
                    other => panic!("unexpected item 0: {other:?}"),
                }
                match &items[1] {
                    AcpAdapterProjection::SubagentPatch { subagent, .. } => {
                        assert_eq!(subagent.session_id, "agy-bg-2");
                        assert_eq!(subagent.state.as_deref(), Some("cancelled"));
                    }
                    other => panic!("unexpected item 1: {other:?}"),
                }
            }
            other => panic!("expected Batch of cancelled patches, got {other:?}"),
        }

        let kill_all = json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "agy-kill-all",
            "title": "Run manage_subagents",
            "status": "completed",
            "rawInput": { "Action": "kill_all" }
        });
        assert_eq!(
            normalize_tool_call(&kill_all),
            Some(AcpAdapterProjection::SettleActiveSubagents {
                state: "cancelled",
                suppress_tool: true,
            })
        );
    }

    #[test]
    fn normalize_notification_tracks_return_message_and_force_cancel() {
        let returned = json!({
            "sessionUpdate": "user_message",
            "content": [{
                "type": "text",
                "text": "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-20T04:30:00Z sender=agy-bg-1 priority=MESSAGE_PRIORITY_HIGH content=Finished UI audit\n</SYSTEM_MESSAGE>"
            }]
        });
        match normalize_notification("user_message", &returned) {
            Some(AcpAdapterProjection::SubagentPatch { subagent, suppress_tool }) => {
                assert!(!suppress_tool);
                assert_eq!(subagent.session_id, "agy-bg-1");
                assert_eq!(subagent.state.as_deref(), Some("completed"));
                assert_eq!(subagent.summary.as_deref(), Some("Finished UI audit"));
            }
            other => panic!("expected SubagentPatch completed, got {other:?}"),
        }

        let cancel = json!({
            "sessionUpdate": "notice",
            "text": "All your subagents and background tasks have been stopped."
        });
        assert_eq!(
            normalize_notification("notice", &cancel),
            Some(AcpAdapterProjection::SettleActiveSubagents {
                state: "cancelled",
                suppress_tool: false,
            })
        );
    }

    #[test]
    fn send_message_never_copies_input_message_or_delivery_ack_into_summary() {
        for (input_field, raw_output) in [
            ("Message", Value::Null),
            ("Content", json!("Message sent to agy-bg-1")),
            ("Text", json!({ "status": "completed", "message": "Message delivered" })),
        ] {
            let mut raw_input = Map::new();
            raw_input.insert("Recipient".into(), json!("agy-bg-1"));
            raw_input.insert(input_field.into(), json!("Please retry with stricter scope"));
            let mut update = json!({
                "sessionUpdate": "tool_call",
                "toolCallId": "agy-send-clean",
                "title": "Run send_message",
                "status": "completed",
                "rawInput": Value::Object(raw_input),
            });
            if !raw_output.is_null() {
                update["rawOutput"] = raw_output;
            }
            match normalize_tool_call(&update) {
                Some(AcpAdapterProjection::SubagentPatch { subagent, suppress_tool }) => {
                    assert!(suppress_tool);
                    assert_eq!(subagent.session_id, "agy-bg-1");
                    assert_eq!(subagent.state, None, "send_message must preserve existing state");
                    assert_eq!(
                        subagent.summary, None,
                        "send_message must never pollute subagent summary from {input_field} or delivery ack"
                    );
                }
                other => panic!("expected SubagentPatch for {input_field}, got {other:?}"),
            }
        }
    }

    #[test]
    fn invoke_subagent_extracts_conversation_id_from_nested_output_keys_and_content_blocks() {
        let cases: &[(&str, Value, &str)] = &[
            (
                "rawOutput.output string",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-n1",
                    "title": "Run invoke_subagent",
                    "status": "completed",
                    "rawOutput": {
                        "output": "Created the following subagent:\n{\"conversationId\":\"agy-k1\"}\nIt will send you a message when it finishes."
                    }
                }),
                "agy-k1",
            ),
            (
                "rawOutput.text json",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-n2",
                    "title": "Run invoke_subagent",
                    "status": "completed",
                    "rawOutput": {
                        "text": "{\"conversationId\":\"agy-k2\",\"logAbsoluteUri\":\"file:///tmp/k2.log\"}"
                    }
                }),
                "agy-k2",
            ),
            (
                "rawOutput.result nested object",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-n3",
                    "title": "Run invoke_subagent",
                    "status": "completed",
                    "rawOutput": {
                        "result": { "conversationId": "agy-k3", "workspaceUris": ["file:///ws"] }
                    }
                }),
                "agy-k3",
            ),
            (
                "rawOutput.response.value nested string",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-n4",
                    "title": "Run invoke_subagent",
                    "status": "completed",
                    "rawOutput": {
                        "response": {
                            "value": "Created the following subagent:\n{\"conversationId\":\"agy-k4\"}\nIt will send you a message when it finishes."
                        }
                    }
                }),
                "agy-k4",
            ),
            (
                "rawOutput.content array",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-n5",
                    "title": "Run invoke_subagent",
                    "status": "completed",
                    "rawOutput": {
                        "content": [{
                            "type": "text",
                            "text": "Created the following subagent:\n{\"conversationId\":\"agy-k5\"}"
                        }]
                    }
                }),
                "agy-k5",
            ),
            (
                "content array wrapped block",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-n6",
                    "title": "Run invoke_subagent",
                    "status": "completed",
                    "content": [{
                        "type": "content",
                        "content": {
                            "type": "text",
                            "text": "{\"conversationId\":\"agy-k6\",\"logAbsoluteUri\":\"file:///tmp/k6.log\"}"
                        }
                    }]
                }),
                "agy-k6",
            ),
            (
                "single content session object on chunk",
                json!({
                    "sessionUpdate": "tool_call_content_chunk",
                    "toolCallId": "agy-n7",
                    "title": "Run invoke_subagent",
                    "rawInput": { "Role": "Worker", "async": true },
                    "content": { "type": "session", "sessionId": "agy-k7" }
                }),
                "agy-k7",
            ),
        ];

        for (label, update, expected_id) in cases {
            match normalize_tool_call(update) {
                Some(AcpAdapterProjection::SubagentRef { subagent, suppress_tool }) => {
                    assert!(suppress_tool, "{label}");
                    assert_eq!(subagent.session_id, *expected_id, "{label}");
                    assert_eq!(subagent.reference_session_id.as_deref(), Some(*expected_id), "{label}");
                    assert_eq!(subagent.state.as_deref(), Some("running"), "{label}");
                    assert_eq!(subagent.summary, None, "{label}: receipt/JSON must not leak into summary");
                }
                other => panic!("{label}: expected running SubagentRef, got {other:?}"),
            }
        }
    }

    #[test]
    fn parse_return_message_handles_fenced_json_and_multi_sender_blocks() {
        let multi = json!({
            "sessionUpdate": "user_message",
            "content": [{
                "type": "text",
                "text": "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-27T03:00:00Z sender=agy-a priority=MESSAGE_PRIORITY_HIGH content=```json\n{\"status\":\"failed\",\"summary\":\"Build failed in acp\"}\n```\n[Message] timestamp=2026-12-27T03:00:01Z sender=agy-b priority=MESSAGE_PRIORITY_HIGH content={\"status\":\"completed\",\"summary\":\"Tests green\"}\n</SYSTEM_MESSAGE>"
            }]
        });
        match normalize_notification("user_message", &multi) {
            Some(AcpAdapterProjection::Batch(items)) => {
                assert_eq!(items.len(), 2);
                match &items[0] {
                    AcpAdapterProjection::SubagentPatch { subagent, suppress_tool } => {
                        assert!(!suppress_tool);
                        assert_eq!(subagent.session_id, "agy-a");
                        assert_eq!(subagent.state.as_deref(), Some("failed"));
                        assert_eq!(subagent.summary.as_deref(), Some("Build failed in acp"));
                    }
                    other => panic!("unexpected item 0: {other:?}"),
                }
                match &items[1] {
                    AcpAdapterProjection::SubagentPatch { subagent, suppress_tool } => {
                        assert!(!suppress_tool);
                        assert_eq!(subagent.session_id, "agy-b");
                        assert_eq!(subagent.state.as_deref(), Some("completed"));
                        assert_eq!(subagent.summary.as_deref(), Some("Tests green"));
                    }
                    other => panic!("unexpected item 1: {other:?}"),
                }
            }
            other => panic!("expected Batch of return patches, got {other:?}"),
        }
    }

    #[test]
    fn invoke_subagent_nested_completed_wrapper_and_empty_raw_output_with_content_receipt_keep_running() {
        let running_cases: &[(&str, Value, &str)] = &[
            (
                "completed wrapper around prose+json output",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-wrap-1",
                    "title": "Run invoke_subagent",
                    "status": "completed",
                    "rawOutput": {
                        "status": "completed",
                        "output": "Created the following subagent:\n{\"conversationId\":\"agy-w1\",\"logAbsoluteUri\":\"file:///tmp/w1.log\"}\nIt will send you a message when it finishes."
                    }
                }),
                "agy-w1",
            ),
            (
                "completed wrapper around result receipt object",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-wrap-2",
                    "title": "Run invoke_subagent",
                    "status": "completed",
                    "rawOutput": {
                        "status": "completed",
                        "result": {
                            "conversationId": "agy-w2",
                            "logAbsoluteUri": "file:///tmp/w2.log"
                        }
                    }
                }),
                "agy-w2",
            ),
            (
                "done/idle wrapper around nested response receipt",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-wrap-3",
                    "title": "Run invoke_subagent",
                    "status": "completed",
                    "rawOutput": {
                        "state": "idle",
                        "response": {
                            "status": "done",
                            "result": {
                                "conversationId": "agy-w3",
                                "workspaceUris": ["file:///ws"]
                            }
                        }
                    }
                }),
                "agy-w3",
            ),
            (
                "completed wrapper around plain-text async receipt without json",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-wrap-plain",
                    "title": "Run invoke_subagent",
                    "status": "completed",
                    "rawOutput": {
                        "status": "completed",
                        "output": "Created the following subagent. It will send you a message when it finishes."
                    }
                }),
                "agy-wrap-plain",
            ),
            (
                "async_launched wrapper inherited onto conversationId object",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-wrap-async",
                    "title": "Run invoke_subagent",
                    "status": "completed",
                    "rawOutput": {
                        "status": "async_launched",
                        "result": {
                            "conversationId": "agy-w4"
                        }
                    }
                }),
                "agy-w4",
            ),
            (
                "empty rawOutput {} alongside json receipt in content",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-empty-obj-1",
                    "title": "Run invoke_subagent",
                    "status": "completed",
                    "rawOutput": {},
                    "content": [{
                        "type": "text",
                        "text": "{\"conversationId\":\"agy-c1\",\"logAbsoluteUri\":\"file:///tmp/c1.log\"}"
                    }]
                }),
                "agy-c1",
            ),
            (
                "metadata-only rawOutput with status=completed alongside json receipt in content",
                json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "agy-meta-obj-1",
                    "title": "Run invoke_subagent",
                    "status": "completed",
                    "rawOutput": { "status": "completed", "durationMs": 14 },
                    "content": [{
                        "type": "content",
                        "content": {
                            "type": "text",
                            "text": "{\"conversationId\":\"agy-c2\",\"workspaceUris\":[\"file:///ws\"]}"
                        }
                    }]
                }),
                "agy-c2",
            ),
        ];

        for (label, update, expected_id) in running_cases {
            match normalize_tool_call(update) {
                Some(AcpAdapterProjection::SubagentRef { subagent, suppress_tool }) => {
                    assert!(suppress_tool, "{label}");
                    assert_eq!(subagent.session_id, *expected_id, "{label}");
                    assert_eq!(
                        subagent.state.as_deref(),
                        Some("running"),
                        "{label}: async receipt must stay running and never map to idle"
                    );
                    assert_eq!(subagent.summary, None, "{label}: receipt must not leak into summary");
                }
                other => panic!("{label}: expected running SubagentRef, got {other:?}"),
            }
        }

        // Abnormal wrapper statuses (`failed` / `cancelled`) still propagate onto the receipt.
        for (wrapper_status, expected_state) in [("failed", "failed"), ("cancelled", "cancelled")] {
            let failed_wrap = json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "agy-wrap-err",
                "title": "Run invoke_subagent",
                "status": "completed",
                "rawOutput": {
                    "status": wrapper_status,
                    "result": {
                        "conversationId": "agy-w-err",
                        "logAbsoluteUri": "file:///tmp/err.log"
                    }
                }
            });
            match normalize_tool_call(&failed_wrap) {
                Some(AcpAdapterProjection::SubagentRef { subagent, .. }) => {
                    assert_eq!(subagent.session_id, "agy-w-err");
                    assert_eq!(subagent.state.as_deref(), Some(expected_state));
                }
                other => panic!("expected {expected_state} SubagentRef, got {other:?}"),
            }
        }

        // Synchronous wrapped result with a real summary still settles to idle.
        let sync_wrap = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "agy-wrap-sync",
            "title": "Run invoke_subagent",
            "status": "completed",
            "rawOutput": {
                "status": "completed",
                "result": {
                    "conversationId": "agy-sync-1",
                    "summary": "Completed synchronous audit"
                }
            }
        });
        match normalize_tool_call(&sync_wrap) {
            Some(AcpAdapterProjection::SubagentRef { subagent, .. }) => {
                assert_eq!(subagent.session_id, "agy-sync-1");
                assert_eq!(subagent.state.as_deref(), Some("idle"));
                assert_eq!(subagent.summary.as_deref(), Some("Completed synchronous audit"));
            }
            other => panic!("expected idle SubagentRef for sync result, got {other:?}"),
        }
    }
}
