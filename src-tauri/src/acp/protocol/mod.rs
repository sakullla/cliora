//! Per-connection protocol negotiation and the versioned wire boundary.
//!
//! The shared connection kernel stays in the parent module: JSON-RPC request
//! ids, response correlation, ordering, timeouts, disconnects and connection
//! generations are the same for every revision. This module owns only what
//! differs between protocol revisions — the initialize shape, the session
//! methods, the configuration mapping and the capability markers — so no
//! version check leaks into commands, the UI or a CLI adapter.
//!
//! `protocol/v1.rs` keeps the historical wire exactly as it was. `protocol/v2.rs`
//! speaks the v2 Preview baseline: required `info`/`capabilities`, object
//! capability markers, session list/resume/close/prompt/cancel/update,
//! `session/resume` + `replayFrom` instead of `session/load`, and
//! `configId`/`groupId`/`type` configuration. Unknown fields, unknown enum
//! values and unknown configuration types never close a connection; they keep
//! what is understood and leave one bounded, readable diagnostic.

pub mod v1;
pub mod v2;

use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The protocol's "version not supported" error code.
pub const VERSION_REJECTED_CODE: i64 = -32022;
/// The most additional working directories one session may name.
const MAX_ADDITIONAL_DIRECTORIES: usize = 16;
/// The most MCP servers one session may name.
const MAX_MCP_SERVERS: usize = 32;
/// The longest system prompt this host sends.
const MAX_SYSTEM_PROMPT_CHARS: usize = 20_000;
const MAX_NAME_CHARS: usize = 200;
const MAX_URL_CHARS: usize = 4_096;

/// Which versions a launch may negotiate.
///
/// `V1Only` is the historical behaviour and the default for every launch and
/// every stored record written before this field existed. `Auto` asks for the
/// v2 Preview first and keeps v1 available on the same target.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, Eq, PartialEq)]
pub enum ProtocolPreference {
    #[default]
    #[serde(rename = "v1")]
    V1Only,
    #[serde(rename = "auto")]
    Auto,
}

/// One protocol revision this host can speak.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WireVersion {
    V1,
    V2,
}

impl WireVersion {
    pub fn number(self) -> u64 {
        match self {
            Self::V1 => 1,
            Self::V2 => 2,
        }
    }

    pub fn from_number(number: u64) -> Option<Self> {
        match number {
            1 => Some(Self::V1),
            2 => Some(Self::V2),
            _ => None,
        }
    }

    /// The first version an `Auto` launch asks for.
    pub fn requested(preference: ProtocolPreference) -> Self {
        match preference {
            ProtocolPreference::V1Only => Self::V1,
            ProtocolPreference::Auto => Self::V2,
        }
    }
}

/// What one connection negotiated, for the snapshot's connection descriptor.
/// It is the whole answer to "which version is this, why, and what is limited".
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpConnectionDescriptor {
    pub preference: ProtocolPreference,
    /// The version this attempt asked for.
    pub requested: u64,
    /// The version actually in use.
    pub version: u64,
    /// The connection generation; a retry is a new one.
    pub generation: u64,
    /// stdio, or ssh_stdio for a remote target.
    pub transport: &'static str,
    /// local or remote.
    pub target: &'static str,
    /// Why this connection fell back to v1, when it did.
    pub downgrade: Option<AcpDowngradeReason>,
    /// What this version cannot do here, in readable terms.
    pub limits: Vec<String>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpDowngradeReason {
    pub code: Option<i64>,
    pub requested: u64,
    pub supported: Vec<u64>,
    pub message: String,
}

impl AcpConnectionDescriptor {
    pub fn new(
        preference: ProtocolPreference,
        version: WireVersion,
        generation: u64,
        remote: bool,
        downgrade: Option<AcpDowngradeReason>,
    ) -> Self {
        let mut limits = Vec::new();
        match version {
            WireVersion::V1 => limits.push("v1：由客户端提供文件与终端能力，会话模式按 v1 语义".to_owned()),
            WireVersion::V2 => {
                limits.push("v2 Preview：不提供客户端文件、终端和会话模式".to_owned());
                limits.push("v2 Preview：会话恢复使用 resume + replayFrom，不再发送 session/load".to_owned());
            }
        }
        if remote {
            limits.push("远端目标：本机文件与终端能力不发布".to_owned());
        }
        Self {
            preference,
            requested: WireVersion::requested(preference).number(),
            version: version.number(),
            generation,
            transport: if remote { "ssh_stdio" } else { "stdio" },
            target: if remote { "remote" } else { "local" },
            downgrade,
            limits,
        }
    }
}

/// One field-level problem with the requested session environment. The launch
/// keeps the user's input and names the exact field; it never guesses.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EnvironmentIssue {
    /// A stable field path, e.g. `additionalDirectories[1]` or `mcpServers[0].url`.
    pub field: String,
    pub message: String,
}

impl EnvironmentIssue {
    fn new(field: impl Into<String>, message: impl Into<String>) -> Self {
        Self { field: field.into(), message: message.into() }
    }

    /// The one line a caller shows. Field first, so a long form points at the row.
    pub fn text(&self) -> String {
        format!("{}：{}", self.field, self.message)
    }
}

/// A system prompt with its mode. The agent must declare the mode: `append`
/// prepends to the agent's own instructions, `override` replaces them.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, Eq, PartialEq)]
pub enum SystemPromptMode {
    #[default]
    #[serde(rename = "append")]
    Append,
    #[serde(rename = "override")]
    Override,
}

impl SystemPromptMode {
    pub fn key(self) -> &'static str {
        match self {
            Self::Append => "append",
            Self::Override => "override",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemPromptSpec {
    pub text: String,
    #[serde(default)]
    pub mode: SystemPromptMode,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, Eq, PartialEq)]
pub enum McpTransportKind {
    #[default]
    #[serde(rename = "stdio")]
    Stdio,
    #[serde(rename = "http")]
    Http,
    /// The v1 SSE transport. v2 replaces it with explicit stdio or HTTP.
    #[serde(rename = "sse")]
    Sse,
}

impl McpTransportKind {
    pub fn key(self) -> &'static str {
        match self {
            Self::Stdio => "stdio",
            Self::Http => "http",
            Self::Sse => "sse",
        }
    }
}

/// One MCP server a session offers the agent. Only names, transports and
/// non-secret values are retained: an environment value is passed through, never
/// logged, and never enters a snapshot.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerSpec {
    pub name: String,
    #[serde(default)]
    pub transport: McpTransportKind,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub environment: BTreeMap<String, String>,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
}

/// The session environment a launch or a restore carries: the extra working
/// directories, the system prompt and the MCP collection of this attempt.
/// Each new or resumed session sends the whole current set, so a removed entry
/// disappears instead of lingering from an earlier attempt.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SessionEnvironment {
    pub additional_directories: Vec<String>,
    pub system_prompt: Option<SystemPromptSpec>,
    pub mcp_servers: Vec<McpServerSpec>,
}

impl SessionEnvironment {
    pub fn is_empty(&self) -> bool {
        self.additional_directories.is_empty() && self.system_prompt.is_none() && self.mcp_servers.is_empty()
    }
}

/// What the agent declared about the system prompt channel.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct EnvironmentSupport {
    pub system_prompt_append: bool,
    pub system_prompt_override: bool,
}

impl EnvironmentSupport {
    fn mode(self, mode: SystemPromptMode) -> bool {
        match mode {
            SystemPromptMode::Append => self.system_prompt_append,
            SystemPromptMode::Override => self.system_prompt_override,
        }
    }
}

fn absolute(path: &str) -> bool {
    !path.trim().is_empty() && Path::new(path.trim()).is_absolute()
}

/// Check one session environment against the target and the negotiated version.
/// An empty list means it may be sent as-is.
pub fn validate_environment(
    environment: &SessionEnvironment,
    version: WireVersion,
    root: &Path,
    remote: bool,
    support: EnvironmentSupport,
) -> Vec<EnvironmentIssue> {
    let mut issues = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for (index, directory) in environment.additional_directories.iter().enumerate() {
        let field = format!("additionalDirectories[{index}]");
        if !absolute(directory) {
            // A remote target still needs an absolute path on that host; the
            // local filesystem is never consulted for it.
            issues.push(EnvironmentIssue::new(field, "附加目录必须是绝对路径"));
            continue;
        }
        let trimmed = directory.trim();
        if same_path(trimmed, &root.display().to_string()) {
            issues.push(EnvironmentIssue::new(field, "附加目录不能与主目录相同"));
            continue;
        }
        if seen.iter().any(|seen| same_path(seen, trimmed)) {
            issues.push(EnvironmentIssue::new(field, "附加目录重复"));
            continue;
        }
        seen.push(trimmed.to_owned());
    }
    if environment.additional_directories.len() > MAX_ADDITIONAL_DIRECTORIES {
        issues.push(EnvironmentIssue::new(
            "additionalDirectories",
            format!("附加目录最多 {MAX_ADDITIONAL_DIRECTORIES} 个"),
        ));
    }
    if let Some(prompt) = &environment.system_prompt {
        let text = prompt.text.trim();
        if text.is_empty() {
            issues.push(EnvironmentIssue::new("systemPrompt", "系统提示不能为空；不需要时请删除该项"));
        } else if prompt.text.chars().count() > MAX_SYSTEM_PROMPT_CHARS {
            issues.push(EnvironmentIssue::new("systemPrompt", "系统提示过长，请先缩短"));
        }
        if !support.mode(prompt.mode) {
            let mode = match prompt.mode {
                SystemPromptMode::Append => "追加",
                SystemPromptMode::Override => "覆盖",
            };
            issues.push(EnvironmentIssue::new(
                "systemPrompt.mode",
                format!("该 agent 未声明系统提示的{mode}模式，这项配置没有发送"),
            ));
        }
    }
    if environment.mcp_servers.len() > MAX_MCP_SERVERS {
        issues.push(EnvironmentIssue::new("mcpServers", format!("MCP 服务最多 {MAX_MCP_SERVERS} 个")));
    }
    let mut names: Vec<String> = Vec::new();
    for (index, server) in environment.mcp_servers.iter().enumerate() {
        let field = format!("mcpServers[{index}]");
        let name = server.name.trim();
        if name.is_empty() {
            issues.push(EnvironmentIssue::new(format!("{field}.name"), "MCP 服务需要名称"));
        } else if name.chars().count() > MAX_NAME_CHARS {
            issues.push(EnvironmentIssue::new(format!("{field}.name"), "MCP 服务名称过长"));
        } else if names.iter().any(|known| known == name) {
            issues.push(EnvironmentIssue::new(format!("{field}.name"), "MCP 服务重名"));
        } else {
            names.push(name.to_owned());
        }
        match server.transport {
            McpTransportKind::Stdio => {
                if server.command.trim().is_empty() {
                    issues.push(EnvironmentIssue::new(format!("{field}.command"), "stdio 服务需要可执行程序"));
                }
            }
            McpTransportKind::Http => {
                if !web_url(&server.url) {
                    issues.push(EnvironmentIssue::new(format!("{field}.url"), "HTTP 服务需要 http 或 https 地址"));
                }
            }
            McpTransportKind::Sse => {
                if version == WireVersion::V2 {
                    // The v2 Preview has no SSE transport: name the exact server
                    // instead of silently dropping it.
                    issues.push(EnvironmentIssue::new(
                        format!("{field}.transport"),
                        format!("v2 Preview 只接受 stdio 或 HTTP，服务「{name}」使用的是 SSE，请改用其它传输"),
                    ));
                } else if !web_url(&server.url) {
                    issues.push(EnvironmentIssue::new(format!("{field}.url"), "SSE 服务需要 http 或 https 地址"));
                }
            }
        }
        for (key, _) in server.environment.iter().chain(server.headers.iter()) {
            if key.trim().is_empty() {
                issues.push(EnvironmentIssue::new(field.clone(), "环境变量或请求头的名称不能为空"));
                break;
            }
        }
    }
    let _ = remote;
    issues
}

fn web_url(url: &str) -> bool {
    let url = url.trim();
    url.chars().count() <= MAX_URL_CHARS
        && (url.starts_with("http://") || url.starts_with("https://"))
        && url.len() > "https://".len()
}

fn same_path(left: &str, right: &str) -> bool {
    let normalize = |value: &str| value.replace('\\', "/").trim_end_matches('/').to_owned();
    let left = normalize(left);
    let right = normalize(right);
    if cfg!(windows) {
        left.eq_ignore_ascii_case(&right)
    } else {
        left == right
    }
}

/// The MCP entries in the version's own shape. Callers validate first; an
/// incomplete entry is skipped here rather than sent half-formed.
pub fn mcp_servers(environment: &SessionEnvironment, version: WireVersion) -> Vec<Value> {
    let mut servers = Vec::new();
    for server in &environment.mcp_servers {
        let name = server.name.trim();
        if name.is_empty() {
            continue;
        }
        let environment: serde_json::Map<String, Value> = server
            .environment
            .iter()
            .map(|(key, value)| (key.clone(), Value::String(value.clone())))
            .collect();
        let headers: serde_json::Map<String, Value> =
            server.headers.iter().map(|(key, value)| (key.clone(), Value::String(value.clone()))).collect();
        let entry = match server.transport {
            McpTransportKind::Stdio => serde_json::json!({
                "name": name,
                "command": server.command.trim(),
                "args": server.args,
                "env": environment,
            }),
            McpTransportKind::Http => serde_json::json!({
                "name": name,
                "type": "http",
                "url": server.url.trim(),
                "headers": headers,
            }),
            McpTransportKind::Sse => {
                if version == WireVersion::V2 {
                    // Refused by validation; keep the connection consistent.
                    continue;
                }
                serde_json::json!({
                    "name": name,
                    "type": "sse",
                    "url": server.url.trim(),
                    "headers": headers,
                })
            }
        };
        servers.push(match version {
            WireVersion::V1 => entry,
            WireVersion::V2 => {
                // v2 states the transport explicitly, stdio included.
                let mut entry = entry;
                if entry.get("type").is_none() {
                    entry["type"] = Value::String("stdio".to_owned());
                }
                entry
            }
        });
    }
    servers
}

/// The system prompt, in the version's own shape. Only declared modes are
/// encoded; validation refuses the rest.
pub fn system_prompt_instruction(prompt: &SystemPromptSpec, version: WireVersion) -> Option<Value> {
    let text = prompt.text.trim();
    if text.is_empty() {
        return None;
    }
    Some(match version {
        WireVersion::V1 => serde_json::json!({ "text": text, "mode": prompt.mode.key() }),
        WireVersion::V2 => serde_json::json!({ "text": text, "mode": prompt.mode.key() }),
    })
}

/// What an initialize answer means for this attempt.
pub enum Negotiation {
    /// Both sides can speak this version on this connection.
    Accepted(WireVersion),
    /// The agent answered a version this host cannot speak. No session exists.
    NoCommonVersion { supported: Vec<u64>, message: String },
}

pub fn interpret_initialize(requested: WireVersion, result: &Value) -> Negotiation {
    match result.get("protocolVersion").and_then(Value::as_u64) {
        Some(number) if number == requested.number() => Negotiation::Accepted(requested),
        // A v2 request answered with v1 keeps the same connection and speaks v1
        // from here on (ADR-1 rule 1).
        Some(1) if requested == WireVersion::V2 => Negotiation::Accepted(WireVersion::V1),
        Some(other) => Negotiation::NoCommonVersion {
            supported: vec![other],
            message: no_common_version(requested, &[other]),
        },
        None => Negotiation::NoCommonVersion {
            supported: Vec::new(),
            message: format!(
                "agent 没有返回 ACP 协议版本，本次请求的版本 {} 无法协商，无法建立对话",
                requested.number()
            ),
        },
    }
}

fn no_common_version(requested: WireVersion, supported: &[u64]) -> String {
    let supported = if supported.is_empty() {
        "未声明".to_owned()
    } else {
        supported.iter().map(u64::to_string).collect::<Vec<_>>().join("、")
    };
    format!(
        "本次请求的版本 {} 与 agent 支持的版本 {} 没有共同版本，无法建立对话",
        requested.number(),
        supported
    )
}

/// The structured rejection of an initialize request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VersionRejection {
    pub code: Option<i64>,
    pub requested: u64,
    pub supported: Vec<u64>,
    pub message: String,
}

impl VersionRejection {
    pub fn reason(&self) -> AcpDowngradeReason {
        AcpDowngradeReason {
            code: self.code,
            requested: self.requested,
            supported: self.supported.clone(),
            message: self.message.clone(),
        }
    }
}

/// Whether an initialize failure means "this implementation cannot speak the
/// requested version", the only condition that allows a v1 retry before any
/// session exists.
///
/// The protocol's own `-32022` with `requested`/`supported` is the exact form.
/// A pre-v2 implementation has no such code, so a message that names the
/// protocol version and a missing/invalid/unsupported field is the controlled
/// evidence that its initialize could not read the v2 body. Authentication
/// (`-32000`), business errors and any error carrying another code with a
/// different message never qualify.
pub fn version_rejection(requested: WireVersion, code: Option<i64>, message: &str, data: Option<&Value>) -> Option<VersionRejection> {
    if code == Some(VERSION_REJECTED_CODE) {
        let supported = data.map(supported_versions).unwrap_or_default();
        let asked = data.and_then(|data| data.get("requested")).and_then(Value::as_u64).unwrap_or(requested.number());
        return Some(VersionRejection {
            code,
            requested: asked,
            supported,
            message: message.trim().to_owned(),
        });
    }
    let text = message.to_lowercase();
    // Controlled evidence that a pre-v2 initialize could not read the requested
    // version: it names the protocol version, or the v1 fields it expected, and
    // says the field is missing/invalid/unsupported.
    let names_version = text.contains("protocolversion")
        || text.contains("protocol version")
        || text.contains("协议版本")
        || text.contains("clientinfo")
        || text.contains("clientcapabilities");
    let refuses = ["unsupported", "not supported", "unknown", "invalid", "missing", "不支持", "未知", "缺少"]
        .iter()
        .any(|word| text.contains(word));
    if names_version && refuses {
        return Some(VersionRejection {
            code,
            requested: requested.number(),
            supported: Vec::new(),
            message: message.trim().to_owned(),
        });
    }
    None
}

fn supported_versions(data: &Value) -> Vec<u64> {
    match data.get("supported") {
        Some(Value::Array(items)) => items.iter().filter_map(Value::as_u64).collect(),
        Some(value) => value.as_u64().into_iter().collect(),
        None => Vec::new(),
    }
}

/// A patch field: an omitted field is unchanged, `null` clears and a value
/// replaces. `Option<T>` cannot tell "omitted" from "cleared", so a patch
/// reader uses this instead.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum Field<T> {
    #[default]
    Missing,
    Null,
    Value(T),
}

impl<T> Field<T> {
    pub fn read(value: Option<&Value>, parse: impl FnOnce(&Value) -> Option<T>) -> Self {
        match value {
            None => Self::Missing,
            Some(Value::Null) => Self::Null,
            Some(value) => parse(value).map(Self::Value).unwrap_or(Self::Missing),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn support(append: bool, override_mode: bool) -> EnvironmentSupport {
        EnvironmentSupport { system_prompt_append: append, system_prompt_override: override_mode }
    }

    fn env() -> SessionEnvironment {
        SessionEnvironment { additional_directories: Vec::new(), system_prompt: None, mcp_servers: Vec::new() }
    }

    #[test]
    fn a_relative_additional_directory_and_a_duplicate_are_named() {
        let root = Path::new("/work/root");
        let mut environment = env();
        environment.additional_directories = vec!["docs".into(), "/work/docs".into(), "/work/docs/".into()];
        let issues = validate_environment(&environment, WireVersion::V1, root, false, support(true, true));
        assert_eq!(issues[0].field, "additionalDirectories[0]");
        assert_eq!(issues[1].field, "additionalDirectories[2]");
    }

    #[test]
    fn a_remote_target_still_requires_absolute_paths_without_touching_the_local_filesystem() {
        let root = Path::new("/home/agent/work");
        let mut environment = env();
        environment.additional_directories = vec!["/definitely/not/local/path".into()];
        let issues = validate_environment(&environment, WireVersion::V1, root, true, support(true, true));
        assert!(issues.is_empty(), "{issues:?}");
    }

    #[test]
    fn v2_refuses_sse_and_names_the_server() {
        let root = Path::new("/work");
        let mut environment = env();
        environment.mcp_servers = vec![
            McpServerSpec {
                name: "lark".into(),
                transport: McpTransportKind::Sse,
                command: String::new(),
                args: Vec::new(),
                environment: BTreeMap::new(),
                url: "https://example.test/sse".into(),
                headers: BTreeMap::new(),
            },
            McpServerSpec {
                name: "lark".into(),
                transport: McpTransportKind::Http,
                command: String::new(),
                args: Vec::new(),
                environment: BTreeMap::new(),
                url: "https://example.test/mcp".into(),
                headers: BTreeMap::new(),
            },
        ];
        let issues = validate_environment(&environment, WireVersion::V2, root, false, support(true, true));
        assert_eq!(issues[0].field, "mcpServers[0].transport");
        assert!(issues[0].message.contains("lark"), "{}", issues[0].message);
        assert_eq!(issues[1].field, "mcpServers[1].name");
        // The v1 encoding still carries the SSE server.
        assert_eq!(mcp_servers(&environment, WireVersion::V1).len(), 2);
        assert_eq!(mcp_servers(&environment, WireVersion::V2).len(), 1);
    }

    #[test]
    fn an_undeclared_system_prompt_mode_is_a_field_error() {
        let root = Path::new("/work");
        let mut environment = env();
        environment.system_prompt = Some(SystemPromptSpec { text: "只用中文回答".into(), mode: SystemPromptMode::Override });
        assert!(validate_environment(&environment, WireVersion::V2, root, false, support(true, false)).iter().any(|issue| issue.field == "systemPrompt.mode"));
        assert!(validate_environment(&environment, WireVersion::V2, root, false, support(false, false)).iter().any(|issue| issue.field == "systemPrompt.mode"));
        assert!(validate_environment(&environment, WireVersion::V2, root, false, support(true, true)).is_empty());
    }

    #[test]
    fn a_version_rejection_is_only_the_exact_code_or_a_protocol_version_field_complaint() {
        let exact = version_rejection(WireVersion::V2, Some(VERSION_REJECTED_CODE), "unsupported", Some(&serde_json::json!({ "requested": 2, "supported": [1] })))
            .expect("32022 is a version rejection");
        assert_eq!(exact.supported, vec![1]);
        assert!(version_rejection(WireVersion::V2, Some(-32000), "Authentication required", None).is_none());
        assert!(version_rejection(WireVersion::V2, Some(-32603), "internal error", None).is_none());
        assert!(version_rejection(WireVersion::V2, Some(-32602), "missing field clientCapabilities", None).is_some());
        // A business error that merely names the word error is not a rejection.
        assert!(version_rejection(WireVersion::V2, Some(-32603), "invalid prompt", None).is_none());
    }

    #[test]
    fn an_initialize_answer_selects_the_version_this_connection_speaks() {
        assert!(matches!(interpret_initialize(WireVersion::V2, &serde_json::json!({ "protocolVersion": 2 })), Negotiation::Accepted(WireVersion::V2)));
        assert!(matches!(interpret_initialize(WireVersion::V2, &serde_json::json!({ "protocolVersion": 1 })), Negotiation::Accepted(WireVersion::V1)));
        match interpret_initialize(WireVersion::V1, &serde_json::json!({ "protocolVersion": 2 })) {
            Negotiation::NoCommonVersion { supported, message } => {
                assert_eq!(supported, vec![2]);
                assert!(message.contains("版本 1") && message.contains("版本 2"), "{message}");
            }
            _ => panic!("v1 must refuse a v2 answer"),
        }
        assert!(matches!(interpret_initialize(WireVersion::V2, &serde_json::json!({})), Negotiation::NoCommonVersion { .. }));
    }

    #[test]
    fn a_patch_field_keeps_omitted_and_cleared_apart() {
        let parse = |value: &Value| value.as_str().map(ToOwned::to_owned);
        assert_eq!(Field::read(None, parse), Field::<String>::Missing);
        assert_eq!(Field::read(Some(&Value::Null), parse), Field::<String>::Null);
        assert_eq!(Field::read(Some(&Value::String("x".into())), parse), Field::Value("x".to_owned()));
    }

    #[test]
    fn the_connection_descriptor_states_preference_version_and_limits() {
        let descriptor = AcpConnectionDescriptor::new(ProtocolPreference::Auto, WireVersion::V2, 2, false, None);
        assert_eq!((descriptor.requested, descriptor.version, descriptor.generation), (2, 2, 2));
        assert_eq!((descriptor.transport, descriptor.target), ("stdio", "local"));
        assert!(descriptor.limits.iter().any(|limit| limit.contains("replayFrom")));
        let v1 = AcpConnectionDescriptor::new(ProtocolPreference::Auto, WireVersion::V1, 2, true, None);
        assert_eq!((v1.transport, v1.target), ("ssh_stdio", "remote"));
    }
}
