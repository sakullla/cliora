//! The v2 Preview wire.
//!
//! Baseline this file implements: initialize with a required `info` and unified
//! `capabilities` whose support markers are the presence of an object;
//! `session/new`, `session/list`, `session/resume` (+ `replayFrom`),
//! `session/close`, `session/prompt`, `session/cancel` and `session/update` once
//! `capabilities.session` is published; `session/delete` only when the agent
//! publishes it. `session/load` no longer exists — a restore resumes with
//! `replayFrom`. Configuration is addressed with `configId`, grouped by
//! `groupId` and discriminated by `type`. The client publishes no file-system
//! or terminal capability in v2, for any target.
//!
//! Only the stable v2 baseline is encoded here. Experimental methods from the
//! unstable schema are not opened by `protocolVersion: 2`.

use serde_json::{json, Value};

use super::{mcp_servers, system_prompt_instruction, EnvironmentSupport, SessionEnvironment, WireVersion};
use crate::acp::capabilities::{
    self, AcpAgentDescriptor, AcpAuthMethod, AcpAvailableCommand, AcpConfigOption, AcpImplementation, AcpPromptCapabilities,
    AcpSessionCapabilities, AcpSessionConfig,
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
        // v2 has no client file-system or terminal service, so neither is
        // published here — for a local or a remote target.
        "capabilities": {
            "elicitation": { "form": {} },
            "subagents": {},
        },
    })
}

fn environment(params: &mut Value, environment_spec: &SessionEnvironment) {
    let directories: Vec<&str> = environment_spec.additional_directories.iter().map(|path| path.trim()).filter(|path| !path.is_empty()).collect();
    if !directories.is_empty() {
        params["additionalDirectories"] = json!(directories);
    }
    if let Some(prompt) = &environment_spec.system_prompt {
        if let Some(instruction) = system_prompt_instruction(prompt, WireVersion::V2) {
            params["systemPrompt"] = instruction;
        }
    }
}

pub fn session_new(cwd: &str, environment_spec: &SessionEnvironment) -> Value {
    let mut params = json!({ "cwd": cwd, "mcpServers": mcp_servers(environment_spec, WireVersion::V2) });
    environment(&mut params, environment_spec);
    params
}

/// `session/resume`, optionally from a known position. Omitting `replayFrom`
/// asks for the whole replay, which is what an explicit restore wants.
pub fn session_resume(native: &str, cwd: &str, environment_spec: &SessionEnvironment, replay_from: Option<&str>) -> Value {
    let mut params = json!({ "sessionId": native, "cwd": cwd, "mcpServers": mcp_servers(environment_spec, WireVersion::V2) });
    environment(&mut params, environment_spec);
    if let Some(position) = replay_from.filter(|position| !position.trim().is_empty()) {
        params["replayFrom"] = Value::String(position.to_owned());
    }
    params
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

/// One configuration change: the id, its type and the new value.
pub fn set_config(native: &str, config_id: &str, kind: &str, value: &Value) -> Value {
    json!({ "sessionId": native, "configId": config_id, "type": kind, "value": value })
}

pub fn authenticate(method_id: &str) -> Value {
    json!({ "methodId": method_id })
}

/// The agent's `info` and `capabilities`, mapped onto the shared descriptor.
/// A marker the agent did not publish stays unavailable; nothing is inferred
/// from its name.
pub fn agent_descriptor(result: &Value) -> (AcpAgentDescriptor, EnvironmentSupport) {
    let capabilities = result.get("capabilities").cloned().unwrap_or(Value::Null);
    let info = result.get("info");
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
            image: marker(&capabilities, &["prompt", "image"]),
            audio: marker(&capabilities, &["prompt", "audio"]),
            embedded_context: marker(&capabilities, &["prompt", "embeddedContext"]),
        },
        session_capabilities: AcpSessionCapabilities {
            // `capabilities.session` publishes the whole session baseline:
            // new/list/resume/close/prompt/cancel/update. Delete and replayFrom
            // stay optional markers inside it.
            list: marker(&capabilities, &["session"]) || marker(&capabilities, &["session", "list"]),
            resume: marker(&capabilities, &["session"]) || marker(&capabilities, &["session", "resume"]),
            close: marker(&capabilities, &["session"]) || marker(&capabilities, &["session", "close"]),
            delete: marker(&capabilities, &["session", "delete"]),
            replay_from: marker(&capabilities, &["session", "replayFrom"]),
        },
        // v2 removed session/load: a restore is always resume + replayFrom.
        load_session: false,
        system_prompt: crate::acp::capabilities::AcpSystemPromptSupport {
            append: marker(&capabilities, &["systemPrompt", "append"]),
            override_mode: marker(&capabilities, &["systemPrompt", "override"]),
        },
        auth_methods: auth_methods(result, &capabilities),
    };
    let support = EnvironmentSupport {
        system_prompt_append: marker(&capabilities, &["systemPrompt", "append"]),
        system_prompt_override: marker(&capabilities, &["systemPrompt", "override"]),
    };
    (descriptor, support)
}

fn auth_methods(result: &Value, capabilities: &Value) -> Vec<AcpAuthMethod> {
    let methods = dig(capabilities, &["auth", "methods"])
        .or_else(|| result.get("authMethods"))
        .and_then(Value::as_array);
    methods
        .map(|methods| {
            methods
                .iter()
                .filter_map(|method| {
                    let id = label(method.get("id"))?;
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
/// versions share one parser. Returns `None` when the entry is not a selector
/// this host can set; the caller keeps the others and reports the type.
fn translate(item: &Value) -> Option<Value> {
    let id = item.get("configId")?;
    let kind = item.get("type")?.as_str()?;
    let mut translated = serde_json::Map::new();
    translated.insert("id".into(), id.clone());
    translated.insert("type".into(), Value::String(kind.to_owned()));
    if let Some(group) = item.get("groupId").filter(|value| !value.is_null()) {
        translated.insert("category".into(), group.clone());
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
    fn a_v2_initialize_answer_maps_info_and_object_markers() {
        let (agent, support) = agent_descriptor(&json!({
            "protocolVersion": 2,
            "info": { "name": "fixture", "title": "Fixture", "version": "3.0.0" },
            "capabilities": {
                "prompt": { "image": {}, "audio": null, "embeddedContext": {} },
                "session": { "list": {}, "resume": {}, "close": {}, "delete": {}, "replayFrom": {} },
                "systemPrompt": { "append": {}, "override": {} },
                "auth": { "methods": [{ "id": "login", "name": "登录" }] },
            },
        }));
        assert_eq!(agent.protocol_version, Some(2));
        assert_eq!(agent.agent_info.as_ref().unwrap().name, "fixture");
        assert!(agent.prompt_capabilities.image);
        assert!(!agent.prompt_capabilities.audio);
        assert!(agent.session_capabilities.replay_from);
        assert!(agent.session_capabilities.delete);
        assert!(!agent.load_session);
        assert_eq!(agent.auth_methods.len(), 1);
        assert!(support.system_prompt_append && support.system_prompt_override);
    }

    #[test]
    fn a_published_session_marker_covers_the_baseline_and_delete_stays_optional() {
        let (agent, _) = agent_descriptor(&json!({ "protocolVersion": 2, "capabilities": { "session": {} } }));
        assert!(agent.session_capabilities.list && agent.session_capabilities.resume && agent.session_capabilities.close);
        assert!(!agent.session_capabilities.delete);
        assert!(!agent.session_capabilities.replay_from);
    }

    #[test]
    fn an_unknown_configuration_type_keeps_the_others_and_reports_one_line() {
        let (options, diagnostics) = config_options(&json!([
            { "configId": "model", "groupId": "models", "type": "select", "name": "模型", "currentValue": "m1",
              "options": [{ "value": "m1", "name": "模型一" }] },
            { "configId": "slider", "type": "range", "name": "温度", "currentValue": 1 },
        ]));
        assert_eq!(options.len(), 1);
        assert_eq!(options[0].id, "model");
        assert_eq!(options[0].category.as_deref(), Some("models"));
        assert_eq!(options[0].kind, "select");
        assert_eq!(diagnostics.len(), 1);
        assert!(diagnostics[0].contains("slider") && diagnostics[0].contains("range"), "{diagnostics:?}");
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

    #[test]
    fn the_wire_states_the_transport_and_the_additional_directories() {
        let mut environment = SessionEnvironment::default();
        environment.additional_directories = vec!["/work/docs".into()];
        environment.system_prompt = Some(super::super::SystemPromptSpec { text: "只用中文".into(), mode: super::super::SystemPromptMode::Append });
        environment.mcp_servers = vec![super::super::McpServerSpec {
            name: "files".into(),
            transport: super::super::McpTransportKind::Stdio,
            command: "mcp-files".into(),
            args: vec!["--root".into(), "/work".into()],
            environment: Default::default(),
            url: String::new(),
            headers: Default::default(),
        }];
        let params = session_new("/work", &environment);
        assert_eq!(params["additionalDirectories"], json!(["/work/docs"]));
        assert_eq!(params["systemPrompt"]["mode"], "append");
        assert_eq!(params["mcpServers"][0]["type"], "stdio");
        let resumed = session_resume("session-1", "/work", &environment, None);
        assert!(resumed.get("replayFrom").is_none());
        let resumed = session_resume("session-1", "/work", &environment, Some("42"));
        assert_eq!(resumed["replayFrom"], "42");
    }
}
