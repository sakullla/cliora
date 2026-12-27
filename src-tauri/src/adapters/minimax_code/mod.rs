//! MiniMax Code CLI (`mcode`). Stable id `minimax_code`.
//!
//! Not the `minimax` quota provider, not `mimo_code`, and not the desktop or
//! `mmx` products. Version evidence is a bare `mcode --version` semver such as
//! `0.6.8`. Cancelling the preference does not delete local MiniMax files.

mod accounts;
pub(crate) mod memory;
mod agents;
mod configuration;
mod history;
mod plugins;
mod usage;

use std::path::{Component, Path, PathBuf};

use serde_json::{json, Value};

use super::{
    AdapterDescriptor, CliAdapter, Facet, InspectionFields, LaunchForm, LaunchMode,
    ManagementCapabilities, SkillObservation,
};
use crate::credentials::CredentialStore;
use crate::native::adapter::{NativeFile, Scope};
use crate::native::apply::NativeSecrets;
use crate::native::format::FileKind;
use crate::native::profile::{Connection, RegisteredProfile};
use crate::native::registered::file;

pub struct MiniMaxCode;

pub(crate) const DEFAULT_SECRET_ENV: &str = "MCODE_PROVIDER_API_KEY";
pub(crate) const TOKEN_PLAN_PROFILE_URL: &str = "https://agent.minimax.io/token-plan";
const GUIDANCE_URL: &str = "https://agent.minimax.io/docs/cli/quick-start";

/// Resolved data directory. `Unavailable` means an explicit env value was not a
/// safe absolute path, so neither the other variable nor `~/.minimax` is read.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum DataDir {
    Directory(PathBuf),
    Unavailable,
}

/// `MINIMAX_DATA_DIR`, else `MAVIS_DATA_DIR`, else `home/.minimax`.
/// A set variable that is relative or contains `..` does not fall through.
pub(crate) fn resolve_data_dir(home: &Path, minimax: Option<&str>, mavis: Option<&str>) -> DataDir {
    if let Some(raw) = nonempty(minimax) {
        return match safe_absolute(raw) {
            Some(path) => DataDir::Directory(path),
            None => DataDir::Unavailable,
        };
    }
    if let Some(raw) = nonempty(mavis) {
        return match safe_absolute(raw) {
            Some(path) => DataDir::Directory(path),
            None => DataDir::Unavailable,
        };
    }
    DataDir::Directory(home.join(".minimax"))
}

/// Process environment applies only for the real user home. Isolated tests pass
/// a stand-in home and keep `home/.minimax`, so a developer-set variable cannot
/// redirect them. Version probes do not call this.
pub(crate) fn data_dir(home: &Path) -> DataDir {
    if dirs::home_dir().as_deref() == Some(home) {
        let minimax = std::env::var("MINIMAX_DATA_DIR").ok();
        let mavis = std::env::var("MAVIS_DATA_DIR").ok();
        resolve_data_dir(home, minimax.as_deref(), mavis.as_deref())
    } else {
        DataDir::Directory(home.join(".minimax"))
    }
}

fn nonempty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

fn safe_absolute(raw: &str) -> Option<PathBuf> {
    let path = PathBuf::from(raw.trim());
    if !path.is_absolute() || path.components().any(|part| matches!(part, Component::ParentDir)) {
        return None;
    }
    Some(path)
}

pub(crate) fn existing_data_dir(home: &Path) -> Option<PathBuf> {
    match data_dir(home) {
        DataDir::Directory(path) if path.is_dir() => Some(path),
        _ => None,
    }
}

impl CliAdapter for MiniMaxCode {
    fn remote_resource_layout(&self) -> super::RemoteResourceLayout {
        super::RemoteResourceLayout { mcp: Some(super::RemoteMcpLayout { relative: ".minimax-code/mcp.json", format: "json", table: "mcpServers", nested: false }), skill_root: Some(".minimax/skills"), agent_root: Some(".minimax/agents"), agent_extension: Some("md") }
    }

    /// MiniMax spells the transport in `type` (`stdio`, `sse`, `streamable-http`),
    /// the same mapping as the local document.
    fn render_remote_mcp(&self, text: &str, value: &Value) -> Result<Vec<u8>, String> {
        super::remote_resources::render_json_mcp_styled(text, value, "mcpServers", false, true)
    }

    fn memory(&self) -> Option<&dyn super::memory::MemoryAdapter> {
        Some(self)
    }
    fn id(&self) -> &'static str {
        "minimax_code"
    }
    fn name(&self) -> &'static str {
        "MiniMax Code"
    }
    fn command(&self) -> &'static str {
        "mcode"
    }
    /// ACP 入口：原生 `mcode acp`。注册表另有独立分发的
    /// `@minimax-ai/code-acp`，本机 mcode 直接提供入口时优先本地 CLI。
    fn acp(&self) -> super::AcpCapability {
        super::AcpCapability::unverified(
            "handshake",
            "2026-11-26 在 Windows 以 mcode 0.6.13 完成 initialize 握手（agentInfo minimax-code、loadSession、无 authMethods）；真实对话待验证",
            super::AcpEntry {
                executable: "mcode",
                args: &["acp"],
                origin: super::AcpOrigin::Native,
                dependency: None,
                environment: super::AcpEnvironmentPolicy::NONE,
                version_range: None,
                version_range_reason: "",
                capabilities: super::AcpCapabilities { session: true, authorization: true, cancel: true, resume: true },
                rejects_system_program: false,
                yolo: Some(super::AcpYolo::Client),
            },
        )
    }

    fn npm_package(&self) -> &'static str {
        "@minimax-ai/code"
    }
    fn version_identity(&self, basename: &str, output: &str) -> bool {
        command_name(basename) == "mcode" && semver::Version::parse(output.trim().trim_start_matches('v')).is_ok()
    }
    fn native_files(
        &self,
        scope: Scope,
        home: &Path,
        _project: Option<&Path>,
        known: bool,
    ) -> Vec<NativeFile> {
        if scope != Scope::Global {
            return Vec::new();
        }
        let Some(dir) = existing_data_dir(home) else {
            return Vec::new();
        };
        vec![
            file("config", dir.join("config.yaml"), FileKind::Yaml, known, None, false),
            file("mcp", dir.join("mcp.json"), FileKind::Json, known, None, false),
        ]
    }
    fn interface_formats(&self) -> &'static [&'static str] {
        &[
            "anthropic_messages",
            "openai_completions",
            "openai_responses",
        ]
    }
    fn file_kind(&self, role: &str) -> Result<FileKind, String> {
        match role {
            "config" => Ok(FileKind::Yaml),
            "mcp" => Ok(FileKind::Json),
            _ => Err("MiniMax Code 没有此原生文件角色".into()),
        }
    }
    fn portable_root_fields(&self, role: &str) -> &'static [&'static str] {
        if role == "config" {
            &[
                "defaultModel",
                "defaultModelVariant",
                "minimaxModelSource",
                "permissionMode",
                "minimax_api",
                "custom_provider",
            ]
        } else {
            &[]
        }
    }
    fn exports_connection_secret(&self) -> bool {
        false
    }
    fn configuration(&self) -> Option<&dyn super::configuration::ConfigurationAdapter> {
        Some(self)
    }
    fn supports_mcp(&self) -> bool {
        true
    }
    fn mcp_location(
        &self,
        scope: Scope,
        home: &Path,
        _project: Option<&Path>,
    ) -> Option<super::McpLocation> {
        if scope != Scope::Global {
            return None;
        }
        let dir = existing_data_dir(home)?;
        Some(super::McpLocation {
            path: dir.join("mcp.json"),
            kind: FileKind::Json,
            root: "mcpServers",
            child: None,
        })
    }
    fn mcp_document(
        &self,
        definition: &crate::resources::mcp::McpDefinition,
        enabled: bool,
        existing: Option<&Value>,
    ) -> Result<Option<Value>, String> {
        use crate::resources::mcp::{self, McpTransport};
        let mut map = match definition.transport {
            McpTransport::Stdio => {
                let mut map = mcp::stdio_doc(definition, existing);
                map.insert("type".into(), json!("stdio"));
                map
            }
            McpTransport::Http | McpTransport::Sse => {
                let mut map = mcp::http_doc(definition, existing, "headers");
                // Streamable HTTP keeps a native http spelling already on disk;
                // legacy SSE is written as sse and never as Streamable HTTP.
                let remote = if definition.transport == McpTransport::Sse {
                    "sse"
                } else {
                    existing
                        .and_then(|value| value.get("type"))
                        .and_then(Value::as_str)
                        .filter(|kind| matches!(*kind, "http" | "streamable-http"))
                        .unwrap_or("streamable-http")
                };
                map.insert("type".into(), json!(remote));
                map
            }
        };
        map.insert("enabled".into(), json!(enabled));
        Ok(Some(Value::Object(map)))
    }
    fn mcp_disabled_description(&self) -> Option<&'static str> {
        Some("停用会写入 enabled: false，原生条目保留")
    }
    fn mcp_supports_sse(&self) -> bool {
        true
    }
    fn remote_skill_directories(&self) -> Vec<super::RemoteSkillDirectory> {
        vec![
            super::RemoteSkillDirectory { relative: ".minimax/skills", read_only: false, detail: "远程主机目录" },
            super::RemoteSkillDirectory { relative: ".minimax/.builtin-skills", read_only: true, detail: "MiniMax Code 内置 Skill，只读" },
        ]
    }
    fn supports_skills(&self) -> bool {
        true
    }
    fn skill_requires_manifest(&self) -> bool {
        true
    }
    fn skill_root(&self, scope: Scope, home: &Path, _project: Option<&Path>) -> Option<PathBuf> {
        if scope != Scope::Global {
            return None;
        }
        let DataDir::Directory(dir) = data_dir(home) else {
            return None;
        };
        // The CLI joins `<data-dir>/skills` even when that folder is absent.
        // The data directory itself must already exist; a missing one is not a
        // place to create a parallel root.
        dir.is_dir().then(|| dir.join("skills"))
    }
    fn skill_observations(
        &self,
        scope: Scope,
        home: &Path,
        _project: Option<&Path>,
    ) -> Vec<SkillObservation> {
        if scope != Scope::Global {
            return Vec::new();
        }
        let DataDir::Directory(dir) = data_dir(home) else {
            return Vec::new();
        };
        let root = dir.join(".builtin-skills");
        if !root.is_dir() {
            return Vec::new();
        }
        vec![SkillObservation {
            root,
            detail: "MiniMax Code 内置 Skill，只读",
        }]
    }
    fn rule_path(&self, scope: Scope, _home: &Path, project: Option<&Path>) -> Option<PathBuf> {
        match scope {
            Scope::Project => Some(project?.join("AGENTS.md")),
            Scope::Global => None,
        }
    }
    fn plugins(&self) -> Option<&dyn super::plugins::PluginAdapter> {
        Some(self)
    }
    fn agents(&self) -> Option<&dyn super::agents::AgentAdapter> {
        Some(self)
    }
    fn accounts(&self) -> Option<&dyn super::accounts::AccountAdapter> {
        Some(self)
    }
    fn official_usage(&self) -> Option<&dyn super::official::OfficialUsageAdapter> {
        Some(self)
    }
    fn auth_env_name(&self, connection: &Connection) -> Option<String> {
        if connection.provider_id == "token_plan" {
            return None;
        }
        if let Some(name) = connection.auth_env_var.as_deref() {
            return crate::native::profile::valid_env_name(name).then(|| name.to_owned());
        }
        connection.secret_ref.as_ref()?;
        Some(DEFAULT_SECRET_ENV.to_owned())
    }
    fn connection_secret_via_launch_env(&self) -> bool {
        true
    }
    fn connection_policy(&self, scope: Scope) -> crate::native::adapter::ConnectionPolicy {
        crate::native::adapter::ConnectionPolicy {
            api_key: if scope == Scope::Project {
                crate::native::adapter::api_key_scope_denied(
                    "MiniMax Code 连接只写入用户数据目录的 config.yaml",
                )
            } else {
                crate::native::adapter::api_key_writable()
            },
            provider_address: crate::native::adapter::address_configurable(),
            projection: "single_connection",
        }
    }
    fn connection_roles(&self) -> &'static [&'static str] {
        &["config"]
    }
    fn connection_documents(
        &self,
        connection: &Connection,
        scope: Scope,
    ) -> Result<std::collections::BTreeMap<String, Value>, String> {
        if scope != Scope::Global {
            return Err("MiniMax Code 连接只写入用户数据目录的 config.yaml".into());
        }
        Ok(std::collections::BTreeMap::from([(
            "config".into(),
            configuration::overlay(connection)?,
        )]))
    }
    fn write_connection_secret(
        &self,
        _profile: &RegisteredProfile,
        _scope: Scope,
        _credentials: &dyn CredentialStore,
        _secrets: &mut NativeSecrets,
    ) -> Result<(), String> {
        Ok(())
    }
    fn has_native_secret(&self, role: &str, root: &Value) -> bool {
        role == "config" && configuration::contains_plaintext_secret(root)
    }
    fn accepts_native_credential(&self, role: &str, name: &str) -> bool {
        role == "config" && crate::native::profile::valid_env_name(name)
    }
    fn inspect_values(
        &self,
        settings: &Value,
        _local_settings: &Value,
        _models: &Value,
    ) -> InspectionFields {
        configuration::inspect(settings)
    }
    fn import_literal_secrets(
        &self,
        files: &mut std::collections::BTreeMap<String, String>,
        found: &mut crate::native::intake::NativeInspection,
        pending: &mut super::PendingSecrets,
        native_refs: &mut super::NativeCredentialRefs,
    ) -> Result<(), String> {
        configuration::import_literal_secrets(files, found, pending, native_refs)
    }
    fn validate_draft(&self, role: &str, parsed: &Value) -> Result<(), String> {
        if role == "config" {
            configuration::reject_config(parsed)?;
        }
        Ok(())
    }
    fn validate_documents(
        &self,
        _scope: Scope,
        documents: &std::collections::BTreeMap<String, Value>,
    ) -> Result<(), String> {
        if let Some(config) = documents.get("config") {
            configuration::reject_config(config)?;
        }
        Ok(())
    }
    fn login_args(&self) -> Option<Vec<String>> {
        Some(vec!["login".into()])
    }
    fn login_hint(&self) -> &'static str {
        "在终端执行 mcode login。默认中国区；国际区追加 --region global。取消后不关闭已打开的终端。"
    }
    fn launch_form(&self) -> LaunchForm {
        LaunchForm::Terminal
    }
    fn launch_args(&self, session: Option<&str>, mode: LaunchMode) -> Result<Vec<String>, String> {
        if matches!(mode, LaunchMode::Yolo) {
            return Err("MiniMax Code 没有已核对的交互式全权限参数".into());
        }
        if let Some(id) = session {
            if id.starts_with('-') || id.chars().any(char::is_whitespace) {
                return Err("会话 ID 无效".into());
            }
            // Numbered resume is only `--session`. `--continue` is a separate
            // request and is never added here.
            return Ok(vec!["--session".into(), id.into()]);
        }
        Ok(Vec::new())
    }
    fn resume_latest_args(&self, mode: LaunchMode) -> Result<Vec<String>, String> {
        if matches!(mode, LaunchMode::Yolo) {
            return Err("MiniMax Code 没有已核对的交互式全权限参数".into());
        }
        Ok(vec!["--continue".into()])
    }
    fn history_sources(&self, home: &Path) -> Result<Vec<crate::history::HistorySource>, String> {
        history::sources(home)
    }
    fn parse_history(
        &self,
        source: &crate::history::HistorySource,
    ) -> Result<crate::history::ParsedSession, String> {
        history::parse(source)
    }
    fn history_sources_controlled(
        &self,
        home: &Path,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Vec<crate::history::HistorySource>, String> {
        history::sources_controlled(home, cancelled)
    }
    fn parse_history_controlled(
        &self,
        source: &crate::history::HistorySource,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<crate::history::ParsedSession, String> {
        history::parse_controlled(source, cancelled)
    }
    fn history_supported(&self) -> bool {
        true
    }
    fn history_association(&self) -> Option<Facet> {
        Some(Facet {
            state: "available",
            reason: "身份库可读时 parent_session_id 直接子目录挂到父会话；身份库不可读时不编造父链接",
        })
    }
    fn node_required_when_missing(&self) -> bool {
        false
    }
    fn minimum_node_version(&self) -> Option<(u32, u32, u32)> {
        Some((22, 19, 0))
    }
    fn node_dependency_detail(&self) -> &'static str {
        "npm 安装的 @minimax-ai/code 需要 Node.js 22.19+ 或 24–26；Node.js 23 没有对应的 SQLite 运行时。官方安装器会自行准备运行时"
    }
    fn npm_script_dependencies(&self) -> &'static [&'static str] {
        // postinstall runs verify-native-install.mjs, which loads this optional native module.
        &["better-sqlite3"]
    }
    fn native_binary_directories(&self, home: &Path) -> Vec<PathBuf> {
        // Windows launchers sit in ~/.minimax-code; Unix launchers sit in bin/.
        vec![home.join(".minimax-code"), home.join(".minimax-code").join("bin")]
    }
    fn recognizes_native_install_path(&self, path: &Path) -> bool {
        path.ancestors().any(|ancestor| {
            ancestor.file_name().and_then(|name| name.to_str()) == Some(".minimax-code")
        })
    }
    fn install_command(&self) -> Option<String> {
        self.native_install_command()
    }
    fn remote_extra_path_dirs(&self, os: super::RemoteOs) -> Vec<String> {
        if os.is_windows() {
            vec!["$HOME/.minimax-code".into()]
        } else {
            vec!["$HOME/.minimax-code/bin".into()]
        }
    }
    fn remote_native_install_command_for(&self, os: super::RemoteOs) -> Option<String> {
        Some(
            if os.is_windows() {
                "irm https://filecdn.minimax.chat/public/install.ps1 | iex"
            } else {
                "curl -fsSL https://filecdn.minimax.chat/public/install.sh | bash"
            }
            .into(),
        )
    }
    fn native_install_command(&self) -> Option<String> {
        self.remote_native_install_command_for(super::RemoteOs::current())
    }
    fn upgrade_command(&self, source: &str) -> Option<String> {
        match source {
            "npm_shim" => self.npm_install_command(),
            "native" => Some("mcode update".into()),
            _ => None,
        }
    }
    fn install_guidance(&self) -> (&'static str, &'static str) {
        (
            GUIDANCE_URL,
            "MiniMax Code CLI 的命令是 mcode，不是桌面端或 mmx。Windows：irm https://filecdn.minimax.chat/public/install.ps1 | iex；macOS/Linux 使用 install.sh，目录 ~/.minimax-code。npm 需要 Node.js 22.19+ 或 24–26。官方目录更新用 mcode update，npm 安装用 npm 更新。",
        )
    }
    fn descriptor(&self) -> AdapterDescriptor {
        AdapterDescriptor {
            remote: self.remote_capabilities(),
            secret_mcp: self.secret_mcp_capability(),
            acp: self.acp(),
            id: self.id(),
            configuration: self.configuration().map(|port| port.describe(Scope::Global)),
            management: ManagementCapabilities {
                accounts: self.accounts().is_some_and(|adapter| {
                    let capability = adapter.capability();
                    capability.managed_login || capability.import_native
                }),
                mcp: self.supports_mcp(),
                skills: self.supports_skills(),
                agents: self.agents().is_some_and(|adapter| adapter.capability().supported),
                plugins: self
                    .plugins()
                    .is_some_and(|adapter| !adapter.capability().actions.is_empty()),
                project_plugins: self.plugins().is_some_and(|adapter| adapter.capability().project),
                rules: self.rule_support(),
                memory: self.published_memory(),
                memory_reason: "",
            },
            login: self.login_args().map(|_| super::LoginCapability {
                hint: self.login_hint(),
            }),
            name: self.name(),
            interface_formats: self.interface_formats(),
            project_model_override: false,
            yolo_available: self.launch_args(None, LaunchMode::Yolo).is_ok(),
            launch_form: self.launch_form(),
            native_config: Facet {
                state: "available",
                reason: "可编辑用户数据目录的 config.yaml；显式应用才写回，不改写已保存的 permissionMode",
            },
            launch: Facet {
                state: "available",
                reason: "可在外部终端于所选项目目录启动 mcode；启动不改写已保存的 permissionMode",
            },
            resume: Facet {
                state: "available",
                reason: "恢复最近会话使用 --continue；按编号恢复使用 --session。两者不同时使用",
            },
            resources: Facet {
                state: "available",
                reason: "项目 AGENTS.md、数据目录 agents、skills 与 mcp.json，以及已安装插件按已核对契约管理",
            },
            history: Facet {
                state: "available",
                reason: "可只读索引本机 mcode 会话。记录没有标题、目录或 token 时，这些项保持未知，不显示 0",
            },
        }
    }
}

fn command_name(basename: &str) -> &str {
    let name = basename
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(basename);
    name.strip_suffix(".exe")
        .or_else(|| name.strip_suffix(".cmd"))
        .or_else(|| name.strip_suffix(".ps1"))
        .unwrap_or(name)
}

pub(crate) fn env_reference(name: &str) -> String {
    format!("${{{name}}}")
}

pub(crate) fn referenced_env(value: &str) -> Option<&str> {
    let name = value.strip_prefix("${")?.strip_suffix('}')?;
    crate::native::profile::valid_env_name(name).then_some(name)
}

pub(crate) fn custom_secret_env(provider: &str) -> String {
    let mut name = String::from("MCODE_CUSTOM_");
    for character in provider.chars() {
        if character.is_ascii_alphanumeric() {
            name.push(character.to_ascii_uppercase());
        } else {
            name.push('_');
        }
    }
    name.push_str("_API_KEY");
    name
}

