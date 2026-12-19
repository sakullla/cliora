//! The v1 wire: the historical request shapes, kept exactly as they were so an
//! existing agent, launch and stored record behave the same.
//!
//! `initialize` carries `protocolVersion: 1`, `clientInfo` and
//! `clientCapabilities`; the client offers `fs`, `terminal`, form elicitation
//! and subagents only on a target where it can serve them (see
//! `capabilities::client_capabilities` and `services`). Sessions are created
//! with `session/new`, continued with `session/resume` (no replay) or
//! `session/load` (history replay). Configuration answers use `id`/`category`
//! and the legacy `models` list. v1 has no standard system prompt channel, so
//! one is never invented here: the environment plan leaves it out and reports
//! the field.

use serde_json::{json, Value};

use super::{WireEnvironment, WireVersion};
use crate::acp::capabilities::{self, AcpAvailableCommand, AcpConfigOption, AcpSessionConfig};

pub fn initialize(services: &crate::acp::AcpClientServices) -> Value {
    json!({
        "protocolVersion": WireVersion::V1.number(),
        "clientInfo": capabilities::client_info(),
        "clientCapabilities": capabilities::client_capabilities(services),
    })
}

/// The session environment exactly as v1 encodes it: the extra directories only
/// when there are any (an existing fixture sends none), optional adapter-gated
/// systemPrompt, and the whole MCP set.
fn environment(params: &mut Value, wire: &WireEnvironment) {
    if !wire.additional_directories.is_empty() {
        params["additionalDirectories"] = json!(wire.additional_directories);
    }
    if let Some(prompt) = &wire.system_prompt {
        params["systemPrompt"] = prompt.clone();
    }
    params["mcpServers"] = json!(wire.mcp_servers);
}

pub fn session_new(cwd: &str, wire: &WireEnvironment) -> Value {
    let mut params = json!({ "cwd": cwd });
    environment(&mut params, wire);
    params
}

/// `session/resume`: continue without replaying history.
pub fn session_resume(native: &str, cwd: &str, wire: &WireEnvironment) -> Value {
    let mut params = json!({ "sessionId": native, "cwd": cwd });
    environment(&mut params, wire);
    params
}

/// `session/load`: continue and replay the history the agent holds.
pub fn session_load(native: &str, cwd: &str, wire: &WireEnvironment) -> Value {
    session_resume(native, cwd, wire)
}

/// `session/fork`: branch an existing session into a new native session id.
pub fn session_fork(
    native: &str,
    cwd: &str,
    wire: &WireEnvironment,
    message_id: Option<&str>,
    cursor: Option<&str>,
) -> Value {
    let mut params = json!({ "sessionId": native, "cwd": cwd });
    environment(&mut params, wire);
    if let Some(message_id) = message_id.map(str::trim).filter(|id| !id.is_empty()) {
        params["messageId"] = Value::String(message_id.to_owned());
    }
    if let Some(cursor) = cursor.map(str::trim).filter(|value| !value.is_empty()) {
        params["cursor"] = Value::String(cursor.to_owned());
    }
    params
}

/// `session/compact`: request native context compaction when declared.
pub fn session_compact(native: &str) -> Value {
    json!({ "sessionId": native })
}

pub fn session_close(native: &str) -> Value {
    json!({ "sessionId": native })
}

pub fn session_delete(native: &str) -> Value {
    json!({ "sessionId": native })
}

pub fn session_list(cwd: &str, cursor: Option<&str>) -> Value {
    let mut params = json!({ "cwd": cwd });
    if let Some(cursor) = cursor.filter(|cursor| !cursor.is_empty()) {
        params["cursor"] = Value::String(cursor.to_owned());
    }
    params
}

pub fn prompt(native: &str, blocks: &[Value]) -> Value {
    json!({ "sessionId": native, "prompt": blocks })
}

/// `session/steer`: inject mid-turn steering guidance at the next step boundary
/// without cancelling the running turn (only when the agent declared `steer`).
pub fn session_steer(native: &str, blocks: &[Value]) -> Value {
    json!({ "sessionId": native, "prompt": blocks })
}

pub fn cancel(native: &str) -> Value {
    json!({ "sessionId": native })
}

pub fn set_mode(native: &str, mode_id: &str) -> Value {
    json!({ "sessionId": native, "modeId": mode_id })
}

/// One configuration change. A boolean carries its type; a select carries the
/// chosen value.
pub fn set_config(native: &str, config_id: &str, kind: &str, value: &Value) -> Value {
    if kind == "boolean" {
        json!({ "sessionId": native, "configId": config_id, "type": "boolean", "value": value })
    } else {
        json!({ "sessionId": native, "configId": config_id, "value": value })
    }
}

pub fn legacy_set_model(native: &str, model_id: &str) -> Value {
    json!({ "sessionId": native, "modelId": model_id })
}

pub fn authenticate(method_id: &str) -> Value {
    json!({ "methodId": method_id })
}

/// `logout`: the declared method identifies the login to end, when the agent
/// asked for one.
pub fn logout(method_id: Option<&str>) -> Value {
    match method_id.filter(|id| !id.is_empty()) {
        Some(id) => json!({ "methodId": id }),
        None => json!({}),
    }
}

pub fn config_options(value: &Value) -> Vec<AcpConfigOption> {
    capabilities::parse_config_options(value)
}

/// The settings a session answer carries. A field the answer omits keeps what
/// the session already had.
pub fn apply_session_setup(config: &mut AcpSessionConfig, commands: &mut Vec<AcpAvailableCommand>, result: &Value) {
    capabilities::apply_session_setup(config, result);
    if let Some(list) = result.get("availableCommands").filter(|value| value.is_array()) {
        *commands = capabilities::parse_commands(&json!({ "availableCommands": list }));
    }
}
