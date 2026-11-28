//! The v1 wire: the historical request shapes, kept exactly as they were so an
//! existing agent, launch and stored record behave the same.
//!
//! `initialize` carries `protocolVersion: 1`, `clientInfo` and
//! `clientCapabilities`; the client offers `fs`, `terminal`, form elicitation
//! and subagents locally, and only elicitation/subagents for a remote target.
//! Sessions are created with `session/new`, continued with `session/resume`
//! (no replay) or `session/load` (history replay). Configuration answers use
//! `id`/`category` and the legacy `models` list.

use serde_json::{json, Value};

use super::{mcp_servers, system_prompt_instruction, SessionEnvironment, WireVersion};
use crate::acp::capabilities::{self, AcpAvailableCommand, AcpConfigOption, AcpSessionConfig};

pub fn initialize(remote: bool) -> Value {
    json!({
        "protocolVersion": WireVersion::V1.number(),
        "clientInfo": capabilities::client_info(),
        "clientCapabilities": capabilities::client_capabilities(remote),
    })
}

/// The session environment exactly as v1 encodes it: the extra directories only
/// when there are any (an existing fixture sends none), the whole MCP set and
/// the system prompt when the agent declared a mode.
fn environment(params: &mut Value, environment: &SessionEnvironment) {
    let directories: Vec<&str> = environment.additional_directories.iter().map(|path| path.trim()).filter(|path| !path.is_empty()).collect();
    if !directories.is_empty() {
        params["additionalDirectories"] = json!(directories);
    }
    if let Some(prompt) = &environment.system_prompt {
        if let Some(instruction) = system_prompt_instruction(prompt, WireVersion::V1) {
            params["systemPrompt"] = instruction;
        }
    }
}

pub fn session_new(cwd: &str, environment_spec: &SessionEnvironment) -> Value {
    let mut params = json!({ "cwd": cwd, "mcpServers": mcp_servers(environment_spec, WireVersion::V1) });
    environment(&mut params, environment_spec);
    params
}

/// `session/resume`: continue without replaying history.
pub fn session_resume(native: &str, cwd: &str, environment_spec: &SessionEnvironment) -> Value {
    let mut params = json!({ "sessionId": native, "cwd": cwd, "mcpServers": mcp_servers(environment_spec, WireVersion::V1) });
    environment(&mut params, environment_spec);
    params
}

/// `session/load`: continue and replay the history the agent holds.
pub fn session_load(native: &str, cwd: &str, environment_spec: &SessionEnvironment) -> Value {
    session_resume(native, cwd, environment_spec)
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
