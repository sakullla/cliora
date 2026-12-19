//! The v2 Preview wire (stable baseline, 2026-11-29).
//!
//! Baseline this file implements: initialize with a required `info` and unified
//! `capabilities` whose support markers are objects; `session/new`,
//! `session/list`, `session/resume` (+ `replayFrom`), `session/close`,
//! `session/prompt`, `session/cancel` and `session/update` once
//! `capabilities.session` is published; `session/delete` only when published.
//! `session/load` no longer exists — a restore resumes and asks for the replay
//! it can accept. Configuration is addressed with `configId` and discriminated
//! by `type`; grouping lives inside `options` as `{groupId, name, options}`.
//! The client publishes no file-system or terminal capability in v2, for any
//! target, and no capability the stable baseline does not define.
//!
//! Every optional part of the session environment is gated by its own marker:
//! `capabilities.session.systemPrompt` (`{}` = append, `mode.override` =
//! override), `capabilities.session.additionalDirectories`, and
//! `capabilities.session.mcp.stdio` / `.mcp.http`. `protocol/mod.rs` leaves out
//! what is not declared and reports the field.

use serde_json::{json, Value};

use super::{EnvironmentSupport, SystemPromptSupport, WireEnvironment, WireVersion};
use crate::acp::capabilities::{
    self, AcpAgentDescriptor, AcpAuthMethod, AcpAvailableCommand, AcpConfigOption, AcpImplementation, AcpPromptCapabilities,
    AcpSessionCapabilities, AcpSessionConfig, AcpSystemPromptSupport,
};

const MAX_LABEL_CHARS: usize = 300;

fn label(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?;
    if text.chars().count() <= MAX_LABEL_CHARS {
        return Some(text.to_owned());
    }
    Some(text.chars().take(MAX_LABEL_CHARS).collect::<String>() + "…")
}

fn dig<'a>(value: &'a Value, path: &[&str]) -> Option<&'a Value> {
    let mut current = value;
    for key in path {
        current = current.get(*key)?;
    }
    Some(current)
}

/// A capability marker: v2 publishes support as the presence of an object (or
/// a true flag for a scalar); null and false keep it unavailable.
fn marker(capabilities: &Value, path: &[&str]) -> bool {
    dig(capabilities, path).is_some_and(|value| !value.is_null() && value.as_bool() != Some(false))
}

pub fn initialize() -> Value {
    json!({
        "protocolVersion": WireVersion::V2.number(),
        "info": capabilities::client_info(),
        // v2 has no client file-system or terminal service and no subagents
        // capability of its own, so neither is published here — for a local or a
        // remote target. The client can drive the agent's terminal login and
        // serve both form and validated url elicitations.
        "capabilities": {
            "elicitation": { "form": {}, "url": {} },
            "auth": { "terminal": {} },
        },
    })
}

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

/// `session/resume`. `replay` asks the agent to replay from the very beginning
/// (`{ "type": "start" }`); without it the agent replays nothing, which is what
/// a plain resume means. There is no other position yet: a saved position would
/// be its own `type`.
pub fn session_resume(native: &str, cwd: &str, wire: &WireEnvironment, replay: bool) -> Value {
    let mut params = json!({ "sessionId": native, "cwd": cwd });
    environment(&mut params, wire);
    if replay {
        params["replayFrom"] = json!({ "type": "start" });
    }
    params
}

pub fn session_close(native: &str) -> Value {
    json!({ "sessionId": native })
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

/// `session/prompt`. The answer confirms the message was inserted; it does not
/// settle the turn (`state_update` does). `idempotencyKey` is sent only when the
/// user explicitly retried one submission: a reconnect never resends a prompt
/// on its own, and the key is not a promise that a server dedupes across a new
/// connection.
pub fn prompt(native: &str, blocks: &[Value], idempotency_key: Option<&str>) -> Value {
    let mut params = json!({ "sessionId": native, "prompt": blocks });
    if let Some(key) = idempotency_key.filter(|key| !key.is_empty()) {
        params["idempotencyKey"] = Value::String(key.to_owned());
    }
    params
}

/// `session/steer`: inject mid-turn steering guidance at the next step boundary
/// without cancelling the running turn (only when `capabilities.session.steer` is declared).
pub fn session_steer(native: &str, blocks: &[Value]) -> Value {
    json!({ "sessionId": native, "prompt": blocks })
}

pub fn cancel(native: &str) -> Value {
    json!({ "sessionId": native })
}

/// One configuration change: the declared type decides the request type. An
/// id-typed selector (the UI's `select`) is sent as `"id"`; only a boolean is
/// sent as `"boolean"`.
pub fn set_config(native: &str, config_id: &str, kind: &str, value: &Value) -> Value {
    let request_type = if kind == "boolean" { "boolean" } else { "id" };
    json!({ "sessionId": native, "configId": config_id, "type": request_type, "value": value })
}

pub fn authenticate(method_id: &str) -> Value {
    json!({ "methodId": method_id })
}

/// `auth/logout`. The declared method identifies what is signed out; without
/// one the agent signs out of whatever login it holds.
pub fn logout(method_id: Option<&str>) -> Value {
    match method_id.filter(|id| !id.is_empty()) {
        Some(id) => json!({ "methodId": id }),
        None => json!({}),
    }
}

/// `tool_call/cancel`: one tool call, named by the id it was reported under.
pub fn tool_cancel(native: &str, tool_call_id: &str) -> Value {
    json!({ "sessionId": native, "toolCallId": tool_call_id })
}

/// `terminal/cancel`: one agent-owned terminal.
pub fn terminal_cancel(native: &str, terminal_id: &str) -> Value {
    json!({ "sessionId": native, "terminalId": terminal_id })
}

/// The agent's `info` and `capabilities`, mapped onto the shared descriptor and
/// the environment support the host gates on. A marker the agent did not
/// publish stays unavailable; nothing is inferred from its name.
pub fn agent_descriptor(result: &Value) -> (AcpAgentDescriptor, EnvironmentSupport) {
    let capabilities = result.get("capabilities").cloned().unwrap_or(Value::Null);
    let info = result.get("info");
    let session = capabilities.get("session").cloned().unwrap_or(Value::Null);
    let prompt_marks = session.get("prompt").cloned().unwrap_or(Value::Null);
    let system_prompt = session.get("systemPrompt").cloned().unwrap_or(Value::Null);
    let append = marker(&system_prompt, &[]);
    let override_mode = marker(&system_prompt, &["mode", "override"]);
    let descriptor = AcpAgentDescriptor {
        protocol_version: result.get("protocolVersion").and_then(Value::as_u64),
        agent_info: info.and_then(|info| {
            Some(AcpImplementation {
                name: label(info.get("name"))?,
                title: label(info.get("title")),
                version: label(info.get("version")),
            })
        }),
        prompt_capabilities: AcpPromptCapabilities {
            // The prompt capabilities live under capabilities.session.prompt.
            image: marker(&prompt_marks, &["image"]),
            audio: marker(&prompt_marks, &["audio"]),
            embedded_context: marker(&prompt_marks, &["embeddedContext"]),
        },
        session_capabilities: AcpSessionCapabilities {
            // `capabilities.session` publishes the whole session baseline:
            // new/list/resume/close/prompt/cancel/update. Delete, fork, compact and steer stay optional.
            list: marker(&session, &[]) || marker(&session, &["list"]),
            resume: marker(&session, &[]) || marker(&session, &["resume"]),
            close: marker(&session, &[]) || marker(&session, &["close"]),
            delete: marker(&session, &["delete"]),
            fork: marker(&session, &["fork"]),
            compact: marker(&session, &["compact"]),
            steer: marker(&session, &["steer"]),
        },
        // v2 removed session/load: a restore is always resume + replayFrom.
        load_session: false,
        system_prompt: AcpSystemPromptSupport { append, override_mode },
        auth_methods: auth_methods(result, &capabilities),
        // The sign-out method is published under the authentication capability.
        logout: marker(&capabilities, &["auth", "logout"]),
        extensions: None,
    };
    let support = EnvironmentSupport {
        system_prompt: match (append, override_mode) {
            (false, _) => SystemPromptSupport::None,
            (true, false) => SystemPromptSupport::AppendOnly,
            (true, true) => SystemPromptSupport::AppendAndOverride,
        },
        additional_directories: marker(&session, &["additionalDirectories"]),
        mcp_stdio: marker(&session, &["mcp", "stdio"]),
        mcp_http: marker(&session, &["mcp", "http"]),
        // v2 has no SSE transport.
        mcp_sse: false,
    };
    (descriptor, support)
}

/// v2 names each authentication method with `methodId`; the shared descriptor
/// keeps it as the id the login request sends back.
fn auth_methods(result: &Value, capabilities: &Value) -> Vec<AcpAuthMethod> {
    let methods = dig(capabilities, &["auth", "methods"])
        .or_else(|| result.get("authMethods"))
        .and_then(Value::as_array);
    methods
        .map(|methods| {
            methods
                .iter()
                .filter_map(|method| {
                    let id = label(method.get("methodId")).or_else(|| label(method.get("id")))?;
                    Some(AcpAuthMethod {
                        name: label(method.get("name")).unwrap_or_else(|| id.clone()),
                        id,
                        description: label(method.get("description")),
                        kind: label(method.get("type")).unwrap_or_else(|| "agent".to_owned()),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Translate one v2 configuration entry into the shared v1-shaped keys so both
/// versions share one parser. Grouping is already inside `options` as
/// `{groupId, name, options}` and passes through unchanged.
fn translate(item: &Value) -> Option<Value> {
    let id = item.get("configId")?;
    let kind = item.get("type")?.as_str()?;
    let mut translated = serde_json::Map::new();
    translated.insert("id".into(), id.clone());
    translated.insert("type".into(), Value::String(kind.to_owned()));
    if let Some(category) = item.get("category").filter(|value| !value.is_null()) {
        translated.insert("category".into(), category.clone());
    }
    for key in ["name", "description", "currentValue", "options"] {
        if let Some(value) = item.get(key) {
            translated.insert(key.into(), value.clone());
        }
    }
    Some(Value::Object(translated))
}

/// The configuration options a v2 answer carries, and one diagnostic per entry
/// whose type this host does not know. The session and its other controls stay.
pub fn config_options(value: &Value) -> (Vec<AcpConfigOption>, Vec<String>) {
    let mut options = Vec::new();
    let mut unknown = Vec::new();
    for item in value.as_array().into_iter().flatten() {
        let Some(translated) = translate(item) else {
            continue;
        };
        match capabilities::parse_config_option(&translated) {
            Some(option) => options.push(option),
            None => {
                let kind = item.get("type").and_then(Value::as_str).unwrap_or("未知");
                let id = item.get("configId").and_then(Value::as_str).unwrap_or("未命名");
                unknown.push(format!("该 agent 的配置「{id}」使用未知类型「{kind}」，已保留其它配置"));
            }
        }
    }
    (options, unknown)
}

/// The settings a v2 session answer carries. v2 has no session modes, so only
/// the configuration options and the command list are read.
pub fn apply_session_setup(config: &mut AcpSessionConfig, commands: &mut Vec<AcpAvailableCommand>, result: &Value) -> Vec<String> {
    let mut diagnostics = Vec::new();
    if let Some(options) = result.get("configOptions").filter(|value| !value.is_null()) {
        let (parsed, unknown) = config_options(options);
        config.options = parsed;
        diagnostics.extend(unknown);
    }
    if let Some(list) = result.get("availableCommands").filter(|value| value.is_array()) {
        *commands = capabilities::parse_commands(&json!({ "availableCommands": list }));
    }
    diagnostics
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_initialize_publishes_only_standard_client_capabilities() {
        let frame = initialize();
        assert_eq!(frame["protocolVersion"], 2);
        assert_eq!(frame["info"]["name"], "Cliora");
        let capabilities = &frame["capabilities"];
        assert_eq!(capabilities["elicitation"], json!({ "form": {}, "url": {} }));
        assert_eq!(capabilities["auth"], json!({ "terminal": {} }));
        assert!(capabilities.get("subagents").is_none(), "v2 没有独立 subagents 能力");
        // v2 removed the client file-system and terminal services.
        assert!(capabilities.get("fs").is_none());
        assert!(capabilities.get("terminal").is_none());
    }

    #[test]
    fn a_v2_initialize_answer_maps_info_and_session_capabilities() {
        let (agent, support) = agent_descriptor(&json!({
            "protocolVersion": 2,
            "info": { "name": "fixture", "title": "Fixture", "version": "3.0.0" },
            "capabilities": {
                "session": {
                    "prompt": { "image": {}, "audio": null, "embeddedContext": {} },
                    "delete": {},
                    "fork": {},
                    "additionalDirectories": {},
                    "mcp": { "stdio": {}, "http": {} },
                    "systemPrompt": { "mode": { "override": {} } },
                },
                "auth": { "methods": [{ "methodId": "login", "name": "登录", "type": "terminal" }] },
            },
        }));
        assert_eq!(agent.protocol_version, Some(2));
        assert_eq!(agent.agent_info.as_ref().unwrap().name, "fixture");
        assert!(agent.prompt_capabilities.image);
        assert!(!agent.prompt_capabilities.audio);
        assert!(agent.prompt_capabilities.embedded_context);
        assert!(agent.session_capabilities.list && agent.session_capabilities.resume && agent.session_capabilities.close);
        assert!(agent.session_capabilities.delete);
        assert!(agent.session_capabilities.fork);
        assert!(!agent.load_session);
        assert!(agent.system_prompt.append && agent.system_prompt.override_mode);
        assert_eq!(agent.auth_methods.len(), 1);
        assert_eq!(agent.auth_methods[0].id, "login", "v2 使用 methodId");
        assert_eq!(agent.auth_methods[0].kind, "terminal");
        assert!(support.additional_directories && support.mcp_stdio && support.mcp_http);
        assert!(!support.mcp_sse);
        assert_eq!(support.system_prompt, SystemPromptSupport::AppendAndOverride);
    }

    #[test]
    fn an_empty_session_system_prompt_object_means_append_only() {
        let (agent, support) = agent_descriptor(&json!({
            "protocolVersion": 2,
            "capabilities": { "session": { "systemPrompt": {} } },
        }));
        assert!(agent.system_prompt.append);
        assert!(!agent.system_prompt.override_mode);
        assert_eq!(support.system_prompt, SystemPromptSupport::AppendOnly);
        let (agent, support) = agent_descriptor(&json!({ "protocolVersion": 2, "capabilities": {} }));
        assert!(!agent.system_prompt.append);
        assert_eq!(support.system_prompt, SystemPromptSupport::None);
    }

    #[test]
    fn an_unknown_configuration_type_keeps_the_others_and_reports_one_line() {
        let (options, diagnostics) = config_options(&json!([
            { "configId": "model", "type": "select", "name": "模型", "currentValue": "m1",
              "options": [{ "value": "m1", "name": "模型一" }] },
            { "configId": "slider", "type": "range", "name": "温度", "currentValue": 1 },
        ]));
        assert_eq!(options.len(), 1);
        assert_eq!(options[0].id, "model");
        assert_eq!(options[0].kind, "select");
        assert_eq!(diagnostics.len(), 1);
        assert!(diagnostics[0].contains("slider") && diagnostics[0].contains("range"), "{diagnostics:?}");
    }

    #[test]
    fn a_v2_configuration_group_lives_inside_options() {
        let (options, diagnostics) = config_options(&json!([{
            "configId": "model",
            "type": "select",
            "name": "模型",
            "currentValue": "m1",
            "options": [
                { "groupId": "anthropic", "name": "Anthropic", "options": [{ "value": "m1", "name": "模型一" }] },
                { "groupId": "openai", "name": "OpenAI", "options": [{ "value": "m2", "name": "模型二" }] },
            ],
        }]));
        assert!(diagnostics.is_empty());
        let groups: Vec<&str> = options[0].options.iter().filter_map(|choice| choice.group.as_deref()).collect();
        assert_eq!(groups, ["Anthropic", "OpenAI"], "分组来自 options 内的 name，不是顶层 groupId");
        assert!(options[0].category.is_none());
    }

    #[test]
    fn a_select_configuration_sends_the_id_type_and_a_boolean_sends_boolean() {
        assert_eq!(set_config("s", "model", "select", &json!("m2"))["type"], "id");
        assert_eq!(set_config("s", "fast", "boolean", &json!(true))["type"], "boolean");
    }

    #[test]
    fn the_session_setup_reads_commands_and_configuration_from_the_answer() {
        let mut config = AcpSessionConfig::default();
        let mut commands = Vec::new();
        let diagnostics = apply_session_setup(&mut config, &mut commands, &json!({
            "configOptions": [{ "configId": "fast", "type": "boolean", "name": "快速", "currentValue": false }],
            "availableCommands": [{ "name": "review", "description": "审查" }],
        }));
        assert!(diagnostics.is_empty());
        assert_eq!(config.options[0].kind, "boolean");
        assert_eq!(commands[0].name, "review");
    }
}
