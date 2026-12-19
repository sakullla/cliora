//! Handshake and session-level state: what this client publishes, what the
//! agent declared, and the session settings an agent reports (modes, config
//! options, the legacy model list, the plan, slash commands, title and usage).
//!
//! Every parser here is tolerant: a field the agent omits keeps its protocol
//! default, a malformed entry is skipped instead of failing the session, and
//! every retained string is bounded.

use serde::Serialize;
use serde_json::{json, Value};

/// The configuration id under which the legacy `models` selector is addressed.
/// It cannot collide with an agent's own option id because the agent's options
/// are matched first and this id is only honoured when legacy models exist.
pub const LEGACY_MODEL_CONFIG_ID: &str = "_model";

const MAX_LABEL_CHARS: usize = 300;
const MAX_DESCRIPTION_CHARS: usize = 2_000;
const MAX_ENTRIES: usize = 200;

fn bounded(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_owned();
    }
    let kept: String = text.chars().take(limit).collect();
    format!("{kept}…")
}

fn label(value: Option<&Value>) -> Option<String> {
    value.and_then(Value::as_str).map(|text| bounded(text, MAX_LABEL_CHARS))
}

fn description(value: Option<&Value>) -> Option<String> {
    value.and_then(Value::as_str).map(|text| bounded(text, MAX_DESCRIPTION_CHARS))
}

/// The client identity sent with initialize.
pub fn client_info() -> Value {
    json!({ "name": "Cliora", "title": "Cliora", "version": env!("CARGO_PKG_VERSION") })
}

/// The client capabilities this host can honour today. A capability is only
/// published once the host serves it. File reads and writes go through
/// `client_fs` (shared `safe_fs`, approvals outside the session directory),
/// terminals through `terminal` (no shell, process trees ended with the
/// session). Elicitation is served in both modes: a form card in the timeline
/// answered once, and a url request whose address is validated before the
/// desktop browser opens it and whose completion is matched by
/// `elicitationId`. Subagents are served: a child session is registered, its
/// updates and requests are attributed to it, and nothing is ever sent for a
/// child.
pub fn client_capabilities(services: &crate::acp::AcpClientServices) -> Value {
    if !services.fs && !services.terminal {
        return json!({"elicitation": {"form": {}, "url": {}}, "subagents": {}});
    }
    json!({
        "fs": { "readTextFile": services.fs, "writeTextFile": services.fs },
        "terminal": services.terminal,
        "elicitation": { "form": {}, "url": {} },
        "subagents": {},
    })
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpImplementation {
    pub name: String,
    pub title: Option<String>,
    pub version: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpPromptCapabilities {
    pub image: bool,
    pub audio: bool,
    pub embedded_context: bool,
}

/// The session lifecycle methods the agent declared. Each one is present only
/// when the agent advertised it; nothing is inferred from the agent's name.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpSessionCapabilities {
    pub list: bool,
    pub resume: bool,
    pub delete: bool,
    pub close: bool,
    pub fork: bool,
    pub compact: bool,
    pub steer: bool,
}

/// The system prompt modes the agent declared. v2 publishes them under
/// `capabilities.session.systemPrompt`; v1 has no standard channel, so both stay
/// false there and an undeclared mode is kept in the input, never sent.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpSystemPromptSupport {
    pub append: bool,
    #[serde(rename = "override")]
    pub override_mode: bool,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpAuthMethod {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    /// agent (answered through authenticate) or terminal (an interactive run).
    #[serde(rename = "type")]
    pub kind: String,
}

/// What the agent declared in its initialize answer.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpAgentDescriptor {
    pub protocol_version: Option<u64>,
    pub agent_info: Option<AcpImplementation>,
    pub prompt_capabilities: AcpPromptCapabilities,
    pub session_capabilities: AcpSessionCapabilities,
    pub load_session: bool,
    pub auth_methods: Vec<AcpAuthMethod>,
    pub system_prompt: AcpSystemPromptSupport,
    /// Whether the agent declared a sign-out method. Without it no logout is
    /// offered: this host never claims an agent can be signed out because its
    /// name suggests it.
    pub logout: bool,
    /// Optional adapter-parsed vendor extension flags from `initialize._meta`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extensions: Option<Value>,
}

fn present(value: Option<&Value>) -> bool {
    value.is_some_and(|value| !value.is_null() && value.as_bool() != Some(false))
}

/// Which JSON-RPC logout method a v1 initialize answer declared: nested
/// `agentCapabilities.auth.logout` uses `auth/logout`; top-level
/// `agentCapabilities.logout` uses legacy `logout`.
pub fn v1_logout_method(result: &Value) -> Option<&'static str> {
    let capabilities = result.get("agentCapabilities")?;
    if present(capabilities.get("auth").and_then(|auth| auth.get("logout"))) {
        Some("auth/logout")
    } else if present(capabilities.get("logout")) {
        Some("logout")
    } else {
        None
    }
}

pub fn agent_descriptor(result: &Value) -> AcpAgentDescriptor {
    let capabilities = result.get("agentCapabilities").cloned().unwrap_or(Value::Null);
    let prompt = capabilities.get("promptCapabilities").cloned().unwrap_or(Value::Null);
    let session = capabilities.get("sessionCapabilities").cloned().unwrap_or(Value::Null);
    let flag = |value: &Value, name: &str| value.get(name).and_then(Value::as_bool).unwrap_or(false);
    AcpAgentDescriptor {
        protocol_version: result.get("protocolVersion").and_then(Value::as_u64),
        agent_info: result.get("agentInfo").and_then(|info| {
            Some(AcpImplementation {
                name: label(info.get("name"))?,
                title: label(info.get("title")),
                version: label(info.get("version")),
            })
        }),
        prompt_capabilities: AcpPromptCapabilities {
            image: flag(&prompt, "image"),
            audio: flag(&prompt, "audio"),
            embedded_context: flag(&prompt, "embeddedContext"),
        },
        session_capabilities: AcpSessionCapabilities {
            list: present(session.get("list")),
            resume: present(session.get("resume")),
            delete: present(session.get("delete")),
            close: present(session.get("close")),
            fork: present(session.get("fork")),
            compact: present(session.get("compact")) || present(capabilities.get("compact")),
            steer: present(session.get("steer")) || present(capabilities.get("steer")),
        },
        load_session: flag(&capabilities, "loadSession"),
        // v1 has no standard system prompt channel: never advertise one unless
        // an adapter explicitly augments it from vendor `_meta`.
        system_prompt: AcpSystemPromptSupport::default(),
        // v1 publishes sign-out either as top-level `logout` or nested `auth.logout`.
        logout: v1_logout_method(result).is_some(),
        extensions: None,
        auth_methods: result
            .get("authMethods")
            .and_then(Value::as_array)
            .map(|methods| {
                methods
                    .iter()
                    .take(MAX_ENTRIES)
                    .filter_map(|method| {
                        let id = label(method.get("id"))?;
                        Some(AcpAuthMethod {
                            name: label(method.get("name")).unwrap_or_else(|| id.clone()),
                            id,
                            description: description(method.get("description")),
                            kind: label(method.get("type")).unwrap_or_else(|| "agent".to_owned()),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default(),
    }
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpMode {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpModes {
    pub current_mode_id: String,
    pub available_modes: Vec<AcpMode>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpConfigChoice {
    pub value: String,
    pub name: String,
    pub description: Option<String>,
    /// The group header a grouped selector files this value under.
    pub group: Option<String>,
}

/// One session configuration selector. A select carries a string value and its
/// choices; a boolean carries true or false and no choices.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpConfigOption {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub category: Option<String>,
    /// select or boolean.
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub current_value: Value,
    pub options: Vec<AcpConfigChoice>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpModel {
    pub model_id: String,
    pub name: String,
    pub description: Option<String>,
}

/// The legacy model selector some agents still report beside configOptions.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpModels {
    pub current_model_id: String,
    pub available_models: Vec<AcpModel>,
}

/// Session settings the agent reported, each kept exactly as declared.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpSessionConfig {
    pub modes: Option<AcpModes>,
    pub options: Vec<AcpConfigOption>,
    pub models: Option<AcpModels>,
}

pub fn parse_modes(value: &Value) -> Option<AcpModes> {
    let current = label(value.get("currentModeId"))?;
    let available = value
        .get("availableModes")
        .and_then(Value::as_array)?
        .iter()
        .take(MAX_ENTRIES)
        .filter_map(|mode| {
            let id = label(mode.get("id"))?;
            Some(AcpMode {
                name: label(mode.get("name")).unwrap_or_else(|| id.clone()),
                id,
                description: description(mode.get("description")),
            })
        })
        .collect();
    Some(AcpModes { current_mode_id: current, available_modes: available })
}

fn parse_choice(item: &Value, group: Option<&str>) -> Option<AcpConfigChoice> {
    let value = label(item.get("value"))?;
    Some(AcpConfigChoice {
        name: label(item.get("name")).unwrap_or_else(|| value.clone()),
        value,
        description: description(item.get("description")),
        group: group.map(ToOwned::to_owned),
    })
}

pub fn parse_config_option(item: &Value) -> Option<AcpConfigOption> {
    let id = label(item.get("id"))?;
    let name = label(item.get("name")).unwrap_or_else(|| id.clone());
    let (kind, current_value, options) = match item.get("type").and_then(Value::as_str) {
        Some("boolean") => ("boolean", Value::Bool(item.get("currentValue")?.as_bool()?), Vec::new()),
        Some("select") => {
            let current = item.get("currentValue")?.as_str()?.to_owned();
            let mut choices = Vec::new();
            for entry in item.get("options").and_then(Value::as_array).into_iter().flatten() {
                if choices.len() >= MAX_ENTRIES {
                    break;
                }
                if let Some(grouped) = entry.get("options").and_then(Value::as_array) {
                    let header = label(entry.get("name")).or_else(|| label(entry.get("group")));
                    // A group's choices count against the same bound as
                    // top-level ones: one group cannot hold an unbounded list.
                    for nested in grouped {
                        if choices.len() >= MAX_ENTRIES {
                            break;
                        }
                        if let Some(choice) = parse_choice(nested, header.as_deref()) {
                            choices.push(choice);
                        }
                    }
                } else if let Some(choice) = parse_choice(entry, None) {
                    choices.push(choice);
                }
            }
            ("select", Value::String(current), choices)
        }
        // A selector type this host does not know is not shown as something it
        // cannot set.
        _ => return None,
    };
    Some(AcpConfigOption {
        id,
        name,
        description: description(item.get("description")),
        category: label(item.get("category")),
        kind,
        current_value,
        options,
    })
}

pub fn parse_config_options(value: &Value) -> Vec<AcpConfigOption> {
    value
        .as_array()
        .map(|items| items.iter().take(MAX_ENTRIES).filter_map(parse_config_option).collect())
        .unwrap_or_default()
}

pub fn parse_models(value: &Value) -> Option<AcpModels> {
    let current = label(value.get("currentModelId"))?;
    let available = value
        .get("availableModels")
        .and_then(Value::as_array)?
        .iter()
        .take(MAX_ENTRIES)
        .filter_map(|model| {
            let id = label(model.get("modelId"))?;
            Some(AcpModel {
                name: label(model.get("name")).unwrap_or_else(|| id.clone()),
                model_id: id,
                description: description(model.get("description")),
            })
        })
        .collect();
    Some(AcpModels { current_model_id: current, available_models: available })
}

/// The settings a session/new, session/load or session/resume answer carries.
/// A field the answer omits keeps what the session already had.
pub fn apply_session_setup(config: &mut AcpSessionConfig, result: &Value) {
    if let Some(modes) = result.get("modes").filter(|value| !value.is_null()) {
        config.modes = parse_modes(modes);
    }
    if let Some(options) = result.get("configOptions").filter(|value| !value.is_null()) {
        config.options = parse_config_options(options);
    }
    if let Some(models) = result.get("models").filter(|value| !value.is_null()) {
        config.models = parse_models(models);
    }
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpPlanEntry {
    pub content: String,
    /// high, medium or low.
    pub priority: &'static str,
    /// pending, in_progress, completed, skipped or failed.
    pub status: &'static str,
}

/// Normalize upstream plan/step statuses onto the closed 5-state set:
/// `pending`, `in_progress`, `completed`, `skipped`, `failed`.
pub fn normalize_plan_status(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "in_progress" | "in-progress" | "running" | "active" => "in_progress",
        "completed" | "complete" | "done" => "completed",
        "skipped" | "skip" | "cancelled" | "canceled" => "skipped",
        "failed" | "fail" | "error" => "failed",
        _ => "pending",
    }
}

pub fn normalize_plan_priority(raw: Option<&str>) -> &'static str {
    match raw.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
        Some("high") => "high",
        Some("low") => "low",
        _ => "medium",
    }
}

pub fn parse_plan(update: &Value) -> Vec<AcpPlanEntry> {
    update
        .get("entries")
        .and_then(Value::as_array)
        .map(|entries| {
            entries
                .iter()
                .take(MAX_ENTRIES)
                .filter_map(|entry| {
                    let content = description(
                        entry
                            .get("content")
                            .or_else(|| entry.get("title"))
                            .or_else(|| entry.get("step")),
                    )?;
                    Some(AcpPlanEntry {
                        content,
                        priority: normalize_plan_priority(entry.get("priority").and_then(Value::as_str)),
                        status: entry
                            .get("status")
                            .and_then(Value::as_str)
                            .map(normalize_plan_status)
                            .unwrap_or("pending"),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpAvailableCommand {
    pub name: String,
    pub description: String,
    /// The hint shown while the command's input is still empty.
    pub hint: Option<String>,
}

pub fn parse_commands(update: &Value) -> Vec<AcpAvailableCommand> {
    update
        .get("availableCommands")
        .and_then(Value::as_array)
        .map(|commands| {
            commands
                .iter()
                .take(MAX_ENTRIES)
                .filter_map(|command| {
                    Some(AcpAvailableCommand {
                        name: label(command.get("name"))?,
                        description: description(command.get("description")).unwrap_or_default(),
                        hint: command.get("input").and_then(|input| label(input.get("hint"))),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpCost {
    pub amount: f64,
    pub currency: String,
}

/// Per-model token/cost attribution reported inside `usage_update._meta`.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpModelUsage {
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cached_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost: Option<AcpCost>,
}

/// Optional extended quota / turn / subagent usage metadata attached to `AcpUsage`.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpUsageMeta {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tier: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub model_usage: Vec<AcpModelUsage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_output_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subagent_tokens: Option<u64>,
}

impl AcpUsageMeta {
    pub fn is_empty(&self) -> bool {
        self.tier.is_none()
            && self.model_usage.is_empty()
            && self.turn_input_tokens.is_none()
            && self.turn_output_tokens.is_none()
            && self.subagent_tokens.is_none()
    }
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpUsage {
    pub used: u64,
    pub size: u64,
    pub cost: Option<AcpCost>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meta: Option<AcpUsageMeta>,
}

/// Title and usage. Usage stays empty until the agent actually reports it.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpSessionInfo {
    pub title: Option<String>,
    pub updated_at: Option<String>,
    pub usage: Option<AcpUsage>,
}

/// Patch title and timestamp: an omitted field is unchanged, null clears it.
pub fn apply_session_info(info: &mut AcpSessionInfo, update: &Value) {
    if let Some(title) = update.get("title") {
        info.title = label(Some(title));
    }
    if let Some(updated) = update.get("updatedAt") {
        info.updated_at = label(Some(updated));
    }
}

fn parse_cost(value: Option<&Value>) -> Option<AcpCost> {
    let cost = value?;
    Some(AcpCost {
        amount: cost.get("amount")?.as_f64()?,
        currency: label(cost.get("currency"))?,
    })
}

fn u64_any(obj: &Value, keys: &[&str]) -> Option<u64> {
    keys.iter().find_map(|key| obj.get(*key).and_then(Value::as_u64))
}

/// Parse a `model_usage` map (`{ "<model>": { ... } }`) or array (`[{ "model": ... }]`).
pub fn parse_model_usage_list(value: &Value) -> Vec<AcpModelUsage> {
    let mut out = Vec::new();
    match value {
        Value::Object(map) => {
            for (model, entry) in map.iter().take(MAX_ENTRIES) {
                if model.trim().is_empty() || !entry.is_object() {
                    continue;
                }
                let input_tokens = u64_any(entry, &["inputTokens", "input_tokens", "promptTokens", "prompt_tokens"]);
                let output_tokens = u64_any(entry, &["outputTokens", "output_tokens", "completionTokens", "completion_tokens"]);
                let cached_tokens = u64_any(entry, &["cachedTokens", "cached_tokens", "cacheReadInputTokens", "cache_read_input_tokens"]);
                let total_tokens = u64_any(entry, &["totalTokens", "total_tokens", "used"])
                    .or_else(|| match (input_tokens, output_tokens) {
                        (Some(i), Some(o)) => Some(i.saturating_add(o)),
                        _ => None,
                    });
                out.push(AcpModelUsage {
                    model: bounded(model.trim(), MAX_LABEL_CHARS),
                    input_tokens,
                    output_tokens,
                    cached_tokens,
                    total_tokens,
                    cost: parse_cost(entry.get("cost")),
                });
            }
        }
        Value::Array(items) => {
            for entry in items.iter().take(MAX_ENTRIES) {
                let Some(model) = entry
                    .get("model")
                    .or_else(|| entry.get("modelId"))
                    .or_else(|| entry.get("name"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|m| !m.is_empty())
                else {
                    continue;
                };
                let input_tokens = u64_any(entry, &["inputTokens", "input_tokens", "promptTokens", "prompt_tokens"]);
                let output_tokens = u64_any(entry, &["outputTokens", "output_tokens", "completionTokens", "completion_tokens"]);
                let cached_tokens = u64_any(entry, &["cachedTokens", "cached_tokens", "cacheReadInputTokens", "cache_read_input_tokens"]);
                let total_tokens = u64_any(entry, &["totalTokens", "total_tokens", "used"])
                    .or_else(|| match (input_tokens, output_tokens) {
                        (Some(i), Some(o)) => Some(i.saturating_add(o)),
                        _ => None,
                    });
                out.push(AcpModelUsage {
                    model: bounded(model, MAX_LABEL_CHARS),
                    input_tokens,
                    output_tokens,
                    cached_tokens,
                    total_tokens,
                    cost: parse_cost(entry.get("cost")),
                });
            }
        }
        _ => {}
    }
    out
}

/// Extract generic `_meta.quota.model_usage` / `_meta.turnUsage` / `_meta.subagentTokens`
/// metadata from a `usage_update` frame.
pub fn parse_usage_meta(update: &Value) -> Option<AcpUsageMeta> {
    let meta_obj = update.get("_meta")?;
    let mut parsed = AcpUsageMeta::default();
    if let Some(quota) = meta_obj.get("quota") {
        if let Some(tier) = label(quota.get("tier")) {
            parsed.tier = Some(tier);
        }
        if let Some(model_usage) = quota.get("model_usage").or_else(|| quota.get("modelUsage")) {
            parsed.model_usage = parse_model_usage_list(model_usage);
        }
    }
    if parsed.model_usage.is_empty() {
        if let Some(model_usage) = meta_obj.get("model_usage").or_else(|| meta_obj.get("modelUsage")) {
            parsed.model_usage = parse_model_usage_list(model_usage);
        }
    }
    if let Some(turn_usage) = meta_obj.get("turnUsage").or_else(|| meta_obj.get("turn_usage")) {
        parsed.turn_input_tokens = u64_any(turn_usage, &["inputTokens", "input_tokens"]);
        parsed.turn_output_tokens = u64_any(turn_usage, &["outputTokens", "output_tokens"]);
    }
    parsed.subagent_tokens = u64_any(meta_obj, &["subagentTokens", "subagent_tokens"]);
    (!parsed.is_empty()).then_some(parsed)
}

/// Merge adapter-extracted usage metadata on top of shared `_meta` usage metadata.
pub fn merge_usage_meta(base: Option<AcpUsageMeta>, extra: Option<AcpUsageMeta>) -> Option<AcpUsageMeta> {
    match (base, extra) {
        (None, None) => None,
        (Some(a), None) => (!a.is_empty()).then_some(a),
        (None, Some(b)) => (!b.is_empty()).then_some(b),
        (Some(mut a), Some(b)) => {
            if b.tier.is_some() {
                a.tier = b.tier;
            }
            if !b.model_usage.is_empty() {
                a.model_usage = b.model_usage;
            }
            if b.turn_input_tokens.is_some() {
                a.turn_input_tokens = b.turn_input_tokens;
            }
            if b.turn_output_tokens.is_some() {
                a.turn_output_tokens = b.turn_output_tokens;
            }
            if b.subagent_tokens.is_some() {
                a.subagent_tokens = b.subagent_tokens;
            }
            (!a.is_empty()).then_some(a)
        }
    }
}

pub fn parse_usage(update: &Value) -> Option<AcpUsage> {
    Some(AcpUsage {
        used: update.get("used")?.as_u64()?,
        size: update.get("size")?.as_u64()?,
        cost: parse_cost(update.get("cost")),
        meta: parse_usage_meta(update),
    })
}

const MAX_SUGGESTIONS: usize = 8;
const MAX_SUGGESTION_CHARS: usize = 500;

/// One follow-up prompt suggestion reported by `prompt_suggestions_update`.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcpPromptSuggestion {
    pub label: String,
    pub prompt: String,
}

/// Tolerant, bounded parser for `prompt_suggestions_update`. Accepts either a
/// string list (`["Run tests"]`) or object items (`[{ "label", "prompt" }]`).
pub fn parse_prompt_suggestions(update: &Value) -> Vec<AcpPromptSuggestion> {
    let list = update
        .get("suggestions")
        .or_else(|| update.get("prompts"))
        .or_else(|| update.get("items"))
        .and_then(Value::as_array);
    let Some(items) = list else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| match item {
            Value::String(text) => {
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    return None;
                }
                Some(AcpPromptSuggestion {
                    label: bounded(trimmed, MAX_LABEL_CHARS),
                    prompt: bounded(trimmed, MAX_SUGGESTION_CHARS),
                })
            }
            Value::Object(_) => {
                let prompt_raw = item
                    .get("prompt")
                    .or_else(|| item.get("text"))
                    .or_else(|| item.get("message"))
                    .or_else(|| item.get("label"))
                    .or_else(|| item.get("title"))
                    .and_then(Value::as_str)?
                    .trim();
                if prompt_raw.is_empty() {
                    return None;
                }
                let label_raw = item
                    .get("label")
                    .or_else(|| item.get("title"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
                    .unwrap_or(prompt_raw);
                Some(AcpPromptSuggestion {
                    label: bounded(label_raw, MAX_LABEL_CHARS),
                    prompt: bounded(prompt_raw, MAX_SUGGESTION_CHARS),
                })
            }
            _ => None,
        })
        .take(MAX_SUGGESTIONS)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_prompt_suggestions_accepts_strings_objects_and_bounds_count_and_length() {
        let long_prompt = "x".repeat(600);
        let parsed = parse_prompt_suggestions(&json!({
            "suggestions": [
                "  Run tests  ",
                { "label": "Fix lint", "prompt": "Run clippy and fix warnings" },
                { "prompt": long_prompt },
                "",
                { "label": "   " },
                42,
                "s4", "s5", "s6", "s7", "s8", "s9", "s10"
            ]
        }));
        assert_eq!(parsed.len(), MAX_SUGGESTIONS);
        assert_eq!(parsed[0], AcpPromptSuggestion { label: "Run tests".into(), prompt: "Run tests".into() });
        assert_eq!(
            parsed[1],
            AcpPromptSuggestion { label: "Fix lint".into(), prompt: "Run clippy and fix warnings".into() }
        );
        assert_eq!(parsed[2].prompt.chars().count(), MAX_SUGGESTION_CHARS + 1);
        assert!(parsed[2].prompt.ends_with('…'));
    }

    #[test]
    fn agent_descriptor_parses_v1_session_fork_capability() {
        let with_fork = agent_descriptor(&json!({
            "protocolVersion": 1,
            "agentCapabilities": {
                "sessionCapabilities": { "list": {}, "fork": {} }
            }
        }));
        assert!(with_fork.session_capabilities.list);
        assert!(with_fork.session_capabilities.fork);

        let without_fork = agent_descriptor(&json!({
            "protocolVersion": 1,
            "agentCapabilities": {
                "sessionCapabilities": { "list": {}, "fork": null }
            }
        }));
        assert!(!without_fork.session_capabilities.fork);
    }
}
