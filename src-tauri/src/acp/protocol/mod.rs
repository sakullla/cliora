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
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, Eq, PartialEq, Hash)]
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
    /// What this version cannot do here, as stable identifiers the view
    /// translates (never a sentence in one language).
    pub limits: Vec<&'static str>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpDowngradeReason {
    pub code: Option<i64>,
    pub requested: u64,
    pub supported: Vec<u64>,
    pub message: String,
}

/// Stable identifiers of what a negotiated version cannot do on this target.
/// The view translates them; the host never ships a UI sentence through the
/// snapshot, so an English window keeps English.
pub const LIMIT_V1_CLIENT_SERVICES: &str = "v1ClientServices";
pub const LIMIT_V2_NO_CLIENT_SERVICES: &str = "v2NoClientServices";
pub const LIMIT_V2_NO_MODES: &str = "v2NoModes";
pub const LIMIT_V2_REPLAY_NEEDS_RESUME: &str = "v2ReplayNeedsResume";
pub const LIMIT_REMOTE_NO_CLIENT_SERVICES: &str = "remoteNoClientServices";
/// An endpoint URL names an agent; it grants no local or target file system,
/// terminal or `@` listing.
pub const LIMIT_ENDPOINT_NO_CLIENT_SERVICES: &str = "endpointNoClientServices";

impl AcpConnectionDescriptor {
    pub fn new(
        preference: ProtocolPreference,
        version: WireVersion,
        generation: u64,
        transport: &'static str,
        target: &'static str,
        downgrade: Option<AcpDowngradeReason>,
    ) -> Self {
        let mut limits: Vec<&'static str> = Vec::new();
        match version {
            WireVersion::V1 => limits.push(LIMIT_V1_CLIENT_SERVICES),
            WireVersion::V2 => {
                limits.push(LIMIT_V2_NO_CLIENT_SERVICES);
                limits.push(LIMIT_V2_NO_MODES);
                limits.push(LIMIT_V2_REPLAY_NEEDS_RESUME);
            }
        }
        match target {
            "remote" => limits.push(LIMIT_REMOTE_NO_CLIENT_SERVICES),
            "endpoint" => limits.push(LIMIT_ENDPOINT_NO_CLIENT_SERVICES),
            _ => {}
        }
        Self {
            preference,
            requested: WireVersion::requested(preference).number(),
            version: version.number(),
            generation,
            transport,
            target,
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

/// A system prompt with its mode. `append` adds to the agent's own
/// instructions, `override` replaces them; only a declared mode may be sent.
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

#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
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
    /// The historical SSE transport. v2 has no SSE: it is left out and named.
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

/// One MCP server a session offers the agent. `environment` and `headers` are
/// the values this attempt sends; they are never persisted or returned in a
/// snapshot — a restore record keeps only the server's identity and transport.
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

impl McpServerSpec {
    /// Whether this server carries a value the host must not persist.
    pub fn has_credentials(&self) -> bool {
        !self.environment.is_empty() || !self.headers.is_empty()
    }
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
    /// The mode, model and thought level the launch chose before the session
    /// existed. Applied once, after the session is ready and before the first
    /// prompt; a restore or a fork never carries them.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub initial_settings: Vec<AcpInitialSetting>,
}

impl SessionEnvironment {
    /// Whether the protocol-level environment (directories, system prompt and
    /// MCP collection) is empty. The initial settings are checked apart.
    pub fn is_empty(&self) -> bool {
        self.additional_directories.is_empty() && self.system_prompt.is_none() && self.mcp_servers.is_empty()
    }
}

/// Which primary selector an initial setting addresses: the protocol's
/// `mode`, `model` and `thought_level` categories.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, Eq, PartialEq, Ord, PartialOrd)]
#[serde(rename_all = "snake_case")]
pub enum InitialSettingSelector {
    Mode,
    Model,
    ThoughtLevel,
}

impl InitialSettingSelector {
    /// The protocol category name a configuration option declares.
    pub fn category(self) -> &'static str {
        match self {
            Self::Mode => "mode",
            Self::Model => "model",
            Self::ThoughtLevel => "thought_level",
        }
    }

    /// The name a merged notice uses.
    pub fn label(self) -> &'static str {
        match self {
            Self::Mode => "模式",
            Self::Model => "模型",
            Self::ThoughtLevel => "思考强度",
        }
    }
}

/// One value chosen before launch. `config_id` names the configuration option
/// the agent declared last time (or the legacy model selector); absent under a
/// v1 mode, which is switched through `session/set_mode`.
#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcpInitialSetting {
    pub selector: InitialSettingSelector,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_id: Option<String>,
    pub value: String,
}

const MAX_INITIAL_SETTING_CHARS: usize = 512;

/// Check a launch's or a preset's initial settings: at most one per selector,
/// each value a short single-line string. Returns the trimmed list.
pub fn sanitize_initial_settings(settings: &[AcpInitialSetting]) -> Result<Vec<AcpInitialSetting>, String> {
    let mut clean: Vec<AcpInitialSetting> = Vec::with_capacity(settings.len());
    let valid = |text: &str| !text.is_empty() && text.chars().count() <= MAX_INITIAL_SETTING_CHARS && !text.chars().any(char::is_control);
    for setting in settings {
        let value = setting.value.trim();
        if !valid(value) {
            return Err("acpInitialSettings：取值为空、过长或包含控制字符".into());
        }
        let config_id = match setting.config_id.as_deref().map(str::trim) {
            None | Some("") => None,
            Some(id) if valid(id) => Some(id.to_owned()),
            Some(_) => return Err("acpInitialSettings：配置项编号无效".into()),
        };
        if clean.iter().any(|item| item.selector == setting.selector) {
            return Err("acpInitialSettings：同一类设置只能选择一次".into());
        }
        clean.push(AcpInitialSetting { selector: setting.selector, config_id, value: value.to_owned() });
    }
    Ok(clean)
}

/// Which system prompt modes the agent published.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum SystemPromptSupport {
    #[default]
    None,
    /// `capabilities.session.systemPrompt` is `{}`: append only.
    AppendOnly,
    /// `capabilities.session.systemPrompt.mode.override` is published too.
    AppendAndOverride,
}

impl SystemPromptSupport {
    fn append(self) -> bool {
        !matches!(self, Self::None)
    }

    fn override_mode(self) -> bool {
        matches!(self, Self::AppendAndOverride)
    }
}

/// What the agent declared about the parts of the session environment. A part
/// that is not declared is never sent; the input is kept and reported by field.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct EnvironmentSupport {
    pub system_prompt: SystemPromptSupport,
    pub additional_directories: bool,
    pub mcp_stdio: bool,
    pub mcp_http: bool,
    /// v1 only: the historical SSE transport.
    pub mcp_sse: bool,
}

impl EnvironmentSupport {
    /// v1 sends the historical session/new fields: additional directories and
    /// every MCP transport it knows. v1 has no standard system prompt channel,
    /// so one is never invented.
    pub fn v1() -> Self {
        Self {
            system_prompt: SystemPromptSupport::None,
            additional_directories: true,
            mcp_stdio: true,
            mcp_http: true,
            mcp_sse: true,
        }
    }

    fn transport(self, transport: McpTransportKind) -> bool {
        match transport {
            McpTransportKind::Stdio => self.mcp_stdio,
            McpTransportKind::Http => self.mcp_http,
            McpTransportKind::Sse => self.mcp_sse,
        }
    }

    fn mode(self, mode: SystemPromptMode) -> bool {
        match mode {
            SystemPromptMode::Append => self.system_prompt.append(),
            SystemPromptMode::Override => self.system_prompt.override_mode(),
        }
    }
}

fn is_windows_absolute(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/')
}

fn absolute(path: &str, root: &Path) -> bool {
    let path = path.trim();
    if root.to_string_lossy().starts_with('/') {
        path.starts_with('/')
    } else {
        Path::new(path).is_absolute() || is_windows_absolute(path)
    }
}

/// What may go on the wire for one attempt, already in the version's own shape.
#[derive(Clone, Debug, Default)]
pub struct WireEnvironment {
    pub additional_directories: Vec<String>,
    pub system_prompt: Option<Value>,
    pub mcp_servers: Vec<Value>,
}

/// What one attempt may send, what stops it, and what it leaves out.
#[derive(Clone, Debug, Default)]
pub struct EnvironmentPlan {
    pub wire: WireEnvironment,
    /// Values that cannot be sent as asked (relative path, duplicate name, empty
    /// command, bad URL …). A non-empty list stops the launch.
    pub blocking: Vec<EnvironmentIssue>,
    /// Valid values the agent did not declare a capability for. They are not
    /// sent; the user's input stays and each field says why it was not applied.
    pub skipped: Vec<EnvironmentIssue>,
}

impl EnvironmentPlan {
    pub fn failed(&self) -> bool {
        !self.blocking.is_empty()
    }

    /// One line per field that was not applied, for the timeline notice.
    pub fn skipped_text(&self) -> Option<String> {
        (!self.skipped.is_empty()).then(|| self.skipped.iter().map(EnvironmentIssue::text).collect::<Vec<_>>().join("；"))
    }
}

/// Check one session environment against the target, the negotiated version and
/// the agent's declaration, and return exactly what may be sent. A value the
/// agent did not declare is skipped by field; an invalid value blocks the
/// launch before a session exists.
pub fn plan_environment(
    environment: &SessionEnvironment,
    version: WireVersion,
    root: &Path,
    support: EnvironmentSupport,
) -> EnvironmentPlan {
    plan_environment_with_resolver(environment, version, root, support, None)
}

/// Local-host resolver turning a bare or relative stdio MCP command into an
/// absolute path.
pub type CommandResolver = dyn Fn(&str, &Path) -> Option<String>;

/// Like [`plan_environment`], with an optional local-host command resolver for
/// stdio MCP servers. Local targets pass a resolver so bare commands such as
/// `npx` become the absolute paths ACP v2 requires; remote and endpoint targets
/// pass `None` so the local filesystem is never consulted for another machine.
pub fn plan_environment_with_resolver(
    environment: &SessionEnvironment,
    version: WireVersion,
    root: &Path,
    support: EnvironmentSupport,
    resolve_command: Option<&CommandResolver>,
) -> EnvironmentPlan {
    let mut plan = EnvironmentPlan::default();
    let mut seen: Vec<String> = Vec::new();
    for (index, directory) in environment.additional_directories.iter().enumerate() {
        let field = format!("additionalDirectories[{index}]");
        if !absolute(directory, root) {
            // A remote target still needs an absolute path on that host; the
            // local filesystem is never consulted for it.
            plan.blocking.push(EnvironmentIssue::new(field, "附加目录必须是绝对路径"));
            continue;
        }
        let trimmed = directory.trim();
        if same_path(trimmed, &root.display().to_string()) {
            plan.blocking.push(EnvironmentIssue::new(field, "附加目录不能与主目录相同"));
            continue;
        }
        if seen.iter().any(|seen| same_path(seen, trimmed)) {
            plan.blocking.push(EnvironmentIssue::new(field, "附加目录重复"));
            continue;
        }
        seen.push(trimmed.to_owned());
    }
    if environment.additional_directories.len() > MAX_ADDITIONAL_DIRECTORIES {
        plan.blocking.push(EnvironmentIssue::new(
            "additionalDirectories",
            format!("附加目录最多 {MAX_ADDITIONAL_DIRECTORIES} 个"),
        ));
    }
    if !plan.failed() && !environment.additional_directories.is_empty() {
        if support.additional_directories {
            plan.wire.additional_directories = seen.clone();
        } else {
            plan.skipped.push(EnvironmentIssue::new(
                "additionalDirectories",
                match version {
                    WireVersion::V1 => "该 agent 未声明附加目录能力，这些目录没有发送",
                    WireVersion::V2 => "该 agent 未声明附加目录能力（capabilities.session.additionalDirectories），这些目录没有发送",
                },
            ));
        }
    }
    if let Some(prompt) = &environment.system_prompt {
        let text = prompt.text.trim();
        if text.is_empty() {
            plan.blocking.push(EnvironmentIssue::new("systemPrompt", "系统提示不能为空；不需要时请删除该项"));
        } else if prompt.text.chars().count() > MAX_SYSTEM_PROMPT_CHARS {
            plan.blocking.push(EnvironmentIssue::new("systemPrompt", "系统提示过长，请先缩短"));
        } else if !support.mode(prompt.mode) {
            plan.skipped.push(EnvironmentIssue::new(
                "systemPrompt.mode",
                match (version, support.system_prompt) {
                    (WireVersion::V1, SystemPromptSupport::None) => "v1 没有标准系统提示通道，这项配置没有发送",
                    (_, SystemPromptSupport::None) => "该 agent 未声明系统提示支持（capabilities.session.systemPrompt），这项配置没有发送",
                    _ => "该 agent 只声明了追加模式，覆盖模式没有发送",
                },
            ));
        } else if support.mode(prompt.mode) {
            plan.wire.system_prompt = Some(system_prompt_value(prompt));
        }
    }
    if environment.mcp_servers.len() > MAX_MCP_SERVERS {
        plan.blocking.push(EnvironmentIssue::new("mcpServers", format!("MCP 服务最多 {MAX_MCP_SERVERS} 个")));
    }
    let mut names: Vec<String> = Vec::new();
    for (index, server) in environment.mcp_servers.iter().enumerate() {
        let field = format!("mcpServers[{index}]");
        let name = server.name.trim();
        if name.is_empty() {
            plan.blocking.push(EnvironmentIssue::new(format!("{field}.name"), "MCP 服务需要名称"));
            continue;
        }
        if name.chars().count() > MAX_NAME_CHARS {
            plan.blocking.push(EnvironmentIssue::new(format!("{field}.name"), "MCP 服务名称过长"));
            continue;
        }
        if names.iter().any(|known| known == name) {
            plan.blocking.push(EnvironmentIssue::new(format!("{field}.name"), "MCP 服务重名"));
            continue;
        }
        names.push(name.to_owned());
        let mut valid = true;
        match server.transport {
            McpTransportKind::Stdio => {
                if server.command.trim().is_empty() {
                    plan.blocking.push(EnvironmentIssue::new(format!("{field}.command"), "stdio 服务需要可执行程序"));
                    valid = false;
                }
            }
            McpTransportKind::Http | McpTransportKind::Sse => {
                if !web_url(&server.url) {
                    let kind = if server.transport == McpTransportKind::Http { "HTTP" } else { "SSE" };
                    plan.blocking.push(EnvironmentIssue::new(format!("{field}.url"), format!("{kind} 服务需要 http 或 https 地址")));
                    valid = false;
                }
            }
        }
        for key in server.environment.keys().chain(server.headers.keys()) {
            if key.trim().is_empty() {
                plan.blocking.push(EnvironmentIssue::new(field.clone(), "环境变量或请求头的名称不能为空"));
                valid = false;
                break;
            }
        }
        if !valid {
            continue;
        }
        // A version that has no such transport never sends it, whatever the
        // agent declares.
        let supported = match (version, server.transport) {
            (WireVersion::V2, McpTransportKind::Sse) => false,
            _ => support.transport(server.transport),
        };
        if !supported {
            plan.skipped.push(EnvironmentIssue::new(
                field,
                match (version, server.transport) {
                    (WireVersion::V2, McpTransportKind::Sse) => {
                        format!("v2 没有 SSE 传输，服务「{name}」没有发送")
                    }
                    (WireVersion::V2, McpTransportKind::Stdio) => {
                        format!("该 agent 未声明 stdio MCP（capabilities.session.mcp.stdio），服务「{name}」没有发送")
                    }
                    (WireVersion::V2, McpTransportKind::Http) => {
                        format!("该 agent 未声明 HTTP MCP（capabilities.session.mcp.http），服务「{name}」没有发送")
                    }
                    _ => format!("该 agent 未声明 {} MCP，服务「{name}」没有发送", server.transport.key()),
                },
            ));
            continue;
        }
        let command = if server.transport == McpTransportKind::Stdio {
            let raw = server.command.trim();
            if absolute(raw, root) {
                raw.to_owned()
            } else if let Some(resolved) = resolve_command.and_then(|resolve| resolve(raw, root)) {
                resolved
            } else if version == WireVersion::V2 {
                let message = if resolve_command.is_some() {
                    format!("v2 协议要求 stdio 服务的可执行程序为绝对路径，且未在本机 PATH 中找到「{raw}」；请填写完整路径")
                } else {
                    format!("v2 协议要求 stdio 服务的可执行程序为目标主机上的绝对路径，不能仅填「{raw}」")
                };
                plan.blocking.push(EnvironmentIssue::new(format!("{field}.command"), message));
                continue;
            } else {
                raw.to_owned()
            }
        } else {
            String::new()
        };
        plan.wire.mcp_servers.push(mcp_server_value(server, &command, version));
    }
    if plan.failed() {
        plan.wire.mcp_servers.clear();
    }
    plan
}

/// The official v2 system prompt: `{ mode, content: [{ type: "text", text }] }`.
/// The content array is never empty.
pub fn system_prompt_value(prompt: &SystemPromptSpec) -> Value {
    serde_json::json!({
        "mode": prompt.mode.key(),
        "content": [{ "type": "text", "text": prompt.text.trim() }],
    })
}

/// Encode one MCP server into its ACP wire shape. Both v1 and v2 schemas define
/// `env` as `EnvVariable[]` (`{ name, value }[]`) and `headers` as
/// `HttpHeader[]` (`{ name, value }[]`), not JSON maps.
fn mcp_server_value(server: &McpServerSpec, command: &str, version: WireVersion) -> Value {
    let environment: Vec<Value> = server
        .environment
        .iter()
        .map(|(name, value)| serde_json::json!({ "name": name, "value": value }))
        .collect();
    let headers: Vec<Value> = server
        .headers
        .iter()
        .map(|(name, value)| serde_json::json!({ "name": name, "value": value }))
        .collect();
    match server.transport {
        McpTransportKind::Stdio => match version {
            // v1's stdio entry carries no explicit type.
            WireVersion::V1 => serde_json::json!({
                "name": server.name.trim(),
                "command": command,
                "args": server.args,
                "env": environment,
            }),
            WireVersion::V2 => serde_json::json!({
                "name": server.name.trim(),
                "type": "stdio",
                "command": command,
                "args": server.args,
                "env": environment,
            }),
        },
        McpTransportKind::Http => serde_json::json!({
            "name": server.name.trim(),
            "type": "http",
            "url": server.url.trim(),
            "headers": headers,
        }),
        McpTransportKind::Sse => serde_json::json!({
            "name": server.name.trim(),
            "type": "sse",
            "url": server.url.trim(),
            "headers": headers,
        }),
    }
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

    fn support(append: bool, override_mode: bool, extra: bool) -> EnvironmentSupport {
        EnvironmentSupport {
            system_prompt: match (append, override_mode) {
                (false, _) => SystemPromptSupport::None,
                (true, false) => SystemPromptSupport::AppendOnly,
                (true, true) => SystemPromptSupport::AppendAndOverride,
            },
            additional_directories: extra,
            mcp_stdio: extra,
            mcp_http: extra,
            mcp_sse: false,
        }
    }

    fn env() -> SessionEnvironment {
        SessionEnvironment { additional_directories: Vec::new(), system_prompt: None, mcp_servers: Vec::new(), initial_settings: Vec::new() }
    }

    fn stdio(name: &str) -> McpServerSpec {
        McpServerSpec {
            name: name.into(),
            transport: McpTransportKind::Stdio,
            command: "mcp-fixture".into(),
            args: Vec::new(),
            environment: BTreeMap::new(),
            url: String::new(),
            headers: BTreeMap::new(),
        }
    }

    #[test]
    fn a_relative_additional_directory_and_a_duplicate_block_the_launch() {
        let root = Path::new("/work/root");
        let mut environment = env();
        environment.additional_directories = vec!["docs".into(), "/work/docs".into(), "/work/docs/".into()];
        let plan = plan_environment(&environment, WireVersion::V1, root, EnvironmentSupport::v1());
        assert!(plan.failed());
        assert_eq!(plan.blocking[0].field, "additionalDirectories[0]");
        assert_eq!(plan.blocking[1].field, "additionalDirectories[2]");
        assert!(plan.wire.additional_directories.is_empty(), "无效输入不进入 wire");
    }

    #[test]
    fn a_remote_target_still_requires_absolute_paths_without_touching_the_local_filesystem() {
        let root = Path::new("/home/agent/work");
        let mut environment = env();
        environment.additional_directories = vec!["/definitely/not/local/path".into()];
        let plan = plan_environment(&environment, WireVersion::V1, root, EnvironmentSupport::v1());
        assert!(!plan.failed(), "{:?}", plan.blocking);
        assert_eq!(plan.wire.additional_directories, vec!["/definitely/not/local/path".to_owned()]);
    }

    #[test]
    fn v2_skips_an_undeclared_directory_and_transport_by_field_and_names_the_server() {
        let root = Path::new("/work");
        let mut environment = env();
        environment.additional_directories = vec!["/work/docs".into()];
        environment.mcp_servers = vec![stdio("files")];
        // Only HTTP MCP is published here, and no additional directories.
        let support = EnvironmentSupport { mcp_http: true, ..EnvironmentSupport::default() };
        let plan = plan_environment(&environment, WireVersion::V2, root, support);
        assert!(!plan.failed());
        assert!(plan.wire.additional_directories.is_empty());
        assert!(plan.wire.mcp_servers.is_empty(), "未声明的 stdio 不得发送");
        let fields: Vec<&str> = plan.skipped.iter().map(|issue| issue.field.as_str()).collect();
        assert!(fields.contains(&"additionalDirectories"), "{fields:?}");
        assert!(fields.contains(&"mcpServers[0]"), "{fields:?}");
        assert!(plan.skipped.iter().any(|issue| issue.message.contains("files")), "{:?}", plan.skipped);
        let text = plan.skipped_text().unwrap();
        assert!(text.contains("capabilities.session.mcp.stdio"), "{text}");
    }

    #[test]
    fn v2_has_no_sse_transport_and_skips_it_by_server() {
        let root = Path::new("/work");
        let mut environment = env();
        environment.mcp_servers = vec![McpServerSpec {
            name: "lark".into(),
            transport: McpTransportKind::Sse,
            command: String::new(),
            args: Vec::new(),
            environment: BTreeMap::new(),
            url: "https://example.test/sse".into(),
            headers: BTreeMap::new(),
        }];
        let support = EnvironmentSupport { mcp_http: true, mcp_sse: true, ..EnvironmentSupport::default() };
        let plan = plan_environment(&environment, WireVersion::V2, root, support);
        assert!(!plan.failed());
        assert!(plan.wire.mcp_servers.is_empty());
        assert!(plan.skipped[0].message.contains("lark"), "{}", plan.skipped[0].message);
        // The v1 encoding still carries the SSE server.
        let v1 = plan_environment(&environment, WireVersion::V1, root, EnvironmentSupport::v1());
        assert_eq!(v1.wire.mcp_servers.len(), 1);
        assert_eq!(v1.wire.mcp_servers[0]["type"], "sse");
        assert_eq!(v1.wire.mcp_servers[0]["headers"], serde_json::json!([]));
    }

    #[test]
    fn mcp_env_and_headers_encode_as_name_value_arrays_in_both_versions() {
        let root = Path::new("/work");
        let mut environment = env();
        environment.mcp_servers = vec![
            McpServerSpec {
                name: "toolbox".into(),
                transport: McpTransportKind::Stdio,
                command: "/usr/local/bin/npx".into(),
                args: vec!["--registry=https://registry.example".into()],
                environment: [("A_KEY".into(), "1".into()), ("B_KEY".into(), "two".into())].into_iter().collect(),
                url: String::new(),
                headers: BTreeMap::new(),
            },
            McpServerSpec {
                name: "docs".into(),
                transport: McpTransportKind::Http,
                command: String::new(),
                args: Vec::new(),
                environment: BTreeMap::new(),
                url: "https://example.test/mcp".into(),
                headers: [("Authorization".into(), "Bearer tok".into())].into_iter().collect(),
            },
        ];
        let expected_env = serde_json::json!([
            { "name": "A_KEY", "value": "1" },
            { "name": "B_KEY", "value": "two" },
        ]);
        let expected_headers = serde_json::json!([
            { "name": "Authorization", "value": "Bearer tok" },
        ]);

        let v2 = plan_environment(&environment, WireVersion::V2, root, support(false, false, true));
        assert!(!v2.failed(), "{:?}", v2.blocking);
        assert_eq!(v2.wire.mcp_servers[0]["type"], "stdio");
        assert_eq!(v2.wire.mcp_servers[0]["env"], expected_env);
        assert_eq!(v2.wire.mcp_servers[1]["headers"], expected_headers);

        let v1 = plan_environment(&environment, WireVersion::V1, root, EnvironmentSupport::v1());
        assert!(!v1.failed(), "{:?}", v1.blocking);
        assert!(v1.wire.mcp_servers[0].get("type").is_none(), "v1 stdio 不带 type");
        assert_eq!(v1.wire.mcp_servers[0]["env"], expected_env);
        assert_eq!(v1.wire.mcp_servers[1]["headers"], expected_headers);
    }

    #[test]
    fn v2_resolves_bare_stdio_command_locally_and_blocks_unresolved_relative_commands() {
        let root = Path::new("/work");
        let mut environment = env();
        environment.mcp_servers = vec![McpServerSpec {
            name: "toolbox".into(),
            transport: McpTransportKind::Stdio,
            command: "npx".into(),
            args: vec!["-y".into(), "pkg".into()],
            environment: BTreeMap::new(),
            url: String::new(),
            headers: BTreeMap::new(),
        }];

        // Local resolver succeeds -> sends the resolved absolute path on v2.
        let resolved_fn = |cmd: &str, _: &Path| (cmd == "npx").then(|| "/opt/node/bin/npx".to_owned());
        let resolved = plan_environment_with_resolver(
            &environment,
            WireVersion::V2,
            root,
            support(false, false, true),
            Some(&resolved_fn),
        );
        assert!(!resolved.failed(), "{:?}", resolved.blocking);
        assert_eq!(resolved.wire.mcp_servers[0]["command"], "/opt/node/bin/npx");
        assert_eq!(resolved.wire.mcp_servers[0]["env"], serde_json::json!([]));

        // Local resolver misses -> blocks on v2 with a clear PATH hint and sends nothing.
        let missing_fn = |_: &str, _: &Path| None;
        let missing = plan_environment_with_resolver(
            &environment,
            WireVersion::V2,
            root,
            support(false, false, true),
            Some(&missing_fn),
        );
        assert!(missing.failed());
        assert_eq!(missing.blocking[0].field, "mcpServers[0].command");
        assert!(missing.blocking[0].message.contains("PATH") && missing.blocking[0].message.contains("npx"), "{}", missing.blocking[0].message);
        assert!(missing.wire.mcp_servers.is_empty());

        // Remote/endpoint target (no local resolver) -> blocks relative command on v2 without touching local fs.
        let remote = plan_environment(&environment, WireVersion::V2, root, support(false, false, true));
        assert!(remote.failed());
        assert_eq!(remote.blocking[0].field, "mcpServers[0].command");
        assert!(remote.blocking[0].message.contains("目标主机") && remote.blocking[0].message.contains("npx"), "{}", remote.blocking[0].message);
        assert!(remote.wire.mcp_servers.is_empty());

        // v1 still permits a bare command when not resolved locally.
        let v1 = plan_environment(&environment, WireVersion::V1, root, EnvironmentSupport::v1());
        assert!(!v1.failed(), "{:?}", v1.blocking);
        assert_eq!(v1.wire.mcp_servers[0]["command"], "npx");
    }

    #[test]
    fn an_undeclared_system_prompt_is_kept_and_never_sent() {
        let root = Path::new("/work");
        let mut environment = env();
        environment.system_prompt = Some(SystemPromptSpec { text: "只用中文回答".into(), mode: SystemPromptMode::Override });
        // Append only: an override is not sent.
        let plan = plan_environment(&environment, WireVersion::V2, root, support(true, false, true));
        assert!(!plan.failed());
        assert!(plan.wire.system_prompt.is_none());
        assert_eq!(plan.skipped[0].field, "systemPrompt.mode");
        // Nothing declared: the whole prompt is kept, not sent.
        let plan = plan_environment(&environment, WireVersion::V2, root, support(false, false, true));
        assert!(plan.wire.system_prompt.is_none());
        assert!(plan.skipped[0].message.contains("capabilities.session.systemPrompt"), "{:?}", plan.skipped);
        // v1 has no standard channel at all.
        let plan = plan_environment(&environment, WireVersion::V1, root, EnvironmentSupport::v1());
        assert!(plan.wire.system_prompt.is_none());
        assert!(plan.skipped[0].message.contains("v1"), "{:?}", plan.skipped);

        let plan = plan_environment(&environment, WireVersion::V2, root, support(true, true, true));
        assert!(plan.skipped.is_empty());
        assert_eq!(
            plan.wire.system_prompt,
            Some(serde_json::json!({
                "mode": "override",
                "content": [{ "type": "text", "text": "只用中文回答" }],
            })),
            "官方 v2 帧：mode + 非空 content"
        );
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
    fn the_connection_descriptor_carries_translatable_limit_codes() {
        let descriptor = AcpConnectionDescriptor::new(ProtocolPreference::Auto, WireVersion::V2, 2, "stdio", "local", None);
        assert_eq!((descriptor.requested, descriptor.version, descriptor.generation), (2, 2, 2));
        assert_eq!((descriptor.transport, descriptor.target), ("stdio", "local"));
        assert_eq!(
            descriptor.limits,
            vec![LIMIT_V2_NO_CLIENT_SERVICES, LIMIT_V2_NO_MODES, LIMIT_V2_REPLAY_NEEDS_RESUME]
        );
        let v1 = AcpConnectionDescriptor::new(ProtocolPreference::Auto, WireVersion::V1, 2, "sshStdio", "remote", None);
        assert_eq!((v1.transport, v1.target), ("sshStdio", "remote"));
        assert_eq!(v1.limits, vec![LIMIT_V1_CLIENT_SERVICES, LIMIT_REMOTE_NO_CLIENT_SERVICES]);
        // An endpoint names the transport it negotiated and grants nothing.
        let endpoint = AcpConnectionDescriptor::new(ProtocolPreference::Auto, WireVersion::V1, 3, "http", "endpoint", None);
        assert_eq!((endpoint.transport, endpoint.target, endpoint.generation), ("http", "endpoint", 3));
        assert_eq!(endpoint.limits, vec![LIMIT_V1_CLIENT_SERVICES, LIMIT_ENDPOINT_NO_CLIENT_SERVICES]);
        // No descriptor value is a UI sentence.
        for limit in descriptor.limits.iter().chain(v1.limits.iter()).chain(endpoint.limits.iter()) {
            assert!(limit.chars().all(|character| character.is_ascii_alphanumeric()), "{limit}");
        }
    }
}
