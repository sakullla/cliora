mod acp;
pub mod accounts;
pub(crate) mod memory;
pub(crate) mod agents;
pub mod history;
pub(crate) mod plugins;
pub(crate) mod settings;
mod configuration;
pub(crate) mod usage;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::env;
use std::path::{Path, PathBuf};

use super::{
    file, project_root, CliAdapter, InspectionFields, LaunchMode, McpLocation,
    NativeCredentialRefs, PendingSecrets, RemoteHistoryLayout, RemoteHistoryOrder, RemoteNativeDocument, SkillObservation,
};
use crate::credentials::CredentialStore;
use crate::native::adapter::{NativeFile, Scope};
use crate::native::apply::{read_secret, set_json, NativeSecrets};
use crate::native::format::FileKind;
use crate::native::intake::NativeInspection;
use crate::native::intake::{api_format, string_at};
use crate::native::profile::{self, Connection, RegisteredProfile};
use crate::resources::mcp::{self, McpDefinition, McpTransport};

pub struct Codex;

const REMOTE_NATIVE_DOCUMENTS: &[RemoteNativeDocument] = &[
    RemoteNativeDocument { role: "settings", relative: ".codex/config.toml", format: "toml", scope: "global" },
    RemoteNativeDocument { role: "settings", relative: ".codex/config.toml", format: "toml", scope: "project" },
];

const REMOTE_HISTORY: RemoteHistoryLayout = RemoteHistoryLayout {
    relative: ".codex",
    fallbacks: &[], pinned: &["session_index.jsonl", "state_*.sqlite"],
    sessions: &["rollout-*.jsonl"],
    companion: None,
    order: RemoteHistoryOrder::PathDesc,
    sqlite: None,
    catalogs: &[
        super::RemoteHistoryTable { name: "threads", query: "SELECT id,title,updated_at FROM threads ORDER BY updated_at DESC LIMIT :limit", required_columns: &["id", "title", "updated_at"], id: Some("id"), link: None },
        super::RemoteHistoryTable { name: "threads", query: "SELECT id,title FROM threads ORDER BY id DESC LIMIT :limit", required_columns: &["id", "title"], id: Some("id"), link: None },
    ],
};

const RESERVED_MODEL_PROVIDERS: &[&str] = &["openai", "ollama", "lmstudio"];

fn remote_account_read_command() -> String {
    let initialize = r#"{"id":1,"method":"initialize","params":{"clientInfo":{"name":"cliora","version":"1"}}}"#;
    let initialized = r#"{"method":"initialized"}"#;
    let account_read = r#"{"id":2,"method":"account/read","params":{"refreshToken":false}}"#;
    format!(
        "printf '%s\\n' {} {} {} | {} {}",
        crate::remote::quote_command_arg(initialize),
        crate::remote::quote_command_arg(initialized),
        crate::remote::quote_command_arg(account_read),
        crate::remote::quote_command_arg("codex"),
        crate::remote::quote_command_arg("app-server")
    )
}

fn remote_account_document(stdout: &str) -> Result<Value, String> {
    stdout.lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .find(|value| value["id"] == 2 && value["result"].get("account").is_some())
        .and_then(|mut value| value.as_object_mut()?.remove("result"))
        .ok_or_else(|| "Codex 远程账号响应缺少 result".into())
}

fn model_provider_id(id: &str) -> String {
    if RESERVED_MODEL_PROVIDERS.contains(&id) {
        format!("{id}-custom")
    } else {
        id.to_owned()
    }
}

fn skill_path_matches(item: &Value, skill_path: &Path) -> bool {
    let Some(raw) = item.get("path").and_then(Value::as_str) else {
        return false;
    };
    let expected = skill_path.join("SKILL.md");
    match (Path::new(raw).canonicalize(), expected.canonicalize()) {
        (Ok(actual), Ok(expected)) => actual == expected,
        _ => {
            let normalize = |path: &Path| {
                let raw = path.to_string_lossy().replace('\\', "/");
                let raw = raw
                    .strip_prefix("//?/UNC/")
                    .map(|p| format!("//{p}"))
                    .unwrap_or_else(|| raw.strip_prefix("//?/").unwrap_or(&raw).to_owned());
                if cfg!(windows) {
                    raw.to_lowercase()
                } else {
                    raw
                }
            };
            normalize(Path::new(raw)) == normalize(&expected)
        }
    }
}

/// `codex-acp` spawns `CODEX_PATH` through `cross-spawn` on Windows, so when
/// the generic npm native-`.exe` lookup finds no bundled binary (for example,
/// a custom `.cmd` wrapper), the `.cmd`/`.bat` shim itself remains usable.
fn codex_windows_batch_fallback(installation: &Path) -> Option<PathBuf> {
    let extension = installation
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase);
    match extension.as_deref() {
        Some("cmd" | "bat") => installation.is_file().then(|| installation.to_path_buf()),
        None | Some("ps1") => ["cmd", "bat"]
            .iter()
            .map(|ext| installation.with_extension(ext))
            .find(|path| path.is_file()),
        _ => None,
    }
}

impl CliAdapter for Codex {
    fn remote_resource_layout(&self) -> super::RemoteResourceLayout {
        super::RemoteResourceLayout { mcp: Some(super::RemoteMcpLayout { relative: ".codex/config.toml", format: "toml", table: "mcp_servers", nested: false }), skill_root: Some(".codex/skills"), agent_root: Some(".codex/agents"), agent_extension: Some("toml") }
    }

    fn configuration(&self) -> Option<&dyn super::configuration::ConfigurationAdapter> {
        Some(self)
    }
    fn supports_mcp(&self) -> bool { true }
    fn secret_mcp_mapping(&self) -> Option<&'static str> { Some(".codex/config.toml#mcp_servers") }
    fn supports_skills(&self) -> bool { true }
    fn official_usage(&self) -> Option<&dyn crate::adapters::official::OfficialUsageAdapter> {
        Some(self)
    }
    fn agents(&self) -> Option<&dyn crate::adapters::agents::AgentAdapter> {
        Some(self)
    }
    fn plugins(&self) -> Option<&dyn crate::adapters::plugins::PluginAdapter> {
        Some(self)
    }
    fn accounts(&self) -> Option<&dyn crate::adapters::accounts::AccountAdapter> {
        Some(self)
    }
    fn remote_accounts_declared(&self) -> bool {
        true
    }
    fn remote_accounts_command(&self, _args: &[&str]) -> Result<String, String> {
        self.remote_port_command(crate::adapters::RemoteCapability::Accounts, &[])
            .map(|_| remote_account_read_command())
    }
    fn parse_remote_accounts(&self, stdout: &str) -> Result<(), String> {
        let value = remote_account_document(stdout)?;
        let observation = accounts::parse_codex(&value);
        if observation.identity.is_none() {
            return Err("Codex 远程账号响应缺少可核验身份".into());
        }
        Ok(())
    }
    fn remote_native_logins(&self, target: &crate::remote::RemoteTarget) -> Result<Vec<crate::accounts::NativeLogin>, String> {
        let result = self.remote_accounts(target, &[])?;
        Ok(self.native_logins(&remote_account_document(&result.stdout)?))
    }
    fn memory(&self) -> Option<&dyn super::memory::MemoryAdapter> {
        Some(self)
    }
    fn id(&self) -> &'static str {
        "codex"
    }
    fn name(&self) -> &'static str {
        "Codex"
    }
    fn command(&self) -> &'static str {
        "codex"
    }
    /// ACP 入口：`codex-acp` 桥接，启动 Codex App Server 并翻译 ACP 请求。
    /// 桥接包内含一份 `@openai/codex`，`CODEX_PATH` 绑定用户选中的安装，
    /// 否则 ACP 会运行另一份 Codex，与终端启动的身份不一致。
    fn acp(&self) -> super::AcpCapability {
        super::AcpCapability::unverified(
            "documented",
            "已核对 2026-11-26 ACP 注册表 codex-acp@2.12.1 与桥接说明；本机未安装桥接，握手与真实对话待验证",
            super::AcpEntry {
                executable: "codex-acp",
                args: &[],
                origin: super::AcpOrigin::Bridge,
                dependency: Some(super::AcpDependency {
                    name: "@agentclientprotocol/codex-acp",
                    program: None,
                    installer: Some(super::AcpInstaller::Npm),
                    obsolete_package: Some("@zed-industries/codex-acp"),
                    install_hint: "npm install -g @agentclientprotocol/codex-acp",
                    help_url: "https://github.com/agentclientprotocol/codex-acp",
                }),
                environment: super::AcpEnvironmentPolicy {
                    set: &[],
                    bind_installation: &["CODEX_PATH"],
                    remove: &[],
                },
                version_range: None,
                version_range_reason: "",
                capabilities: super::AcpCapabilities { session: true, authorization: true, cancel: true, resume: true },
                rejects_system_program: false,
                yolo: Some(super::AcpYolo::Client),
            },
        )
        .with_default_protocol(crate::acp::ProtocolPreference::Auto)
    }

    fn acp_bound_installation(&self, installation: &Path) -> Option<PathBuf> {
        codex_windows_batch_fallback(installation)
    }

    fn acp_user_question(&self, tool: &Value) -> bool {
        acp::is_user_question(tool)
    }

    fn acp_normalize_tool_call(&self, update: &Value) -> Option<super::AcpAdapterProjection> {
        acp::normalize_tool_call(update)
    }

    fn acp_normalize_notification(&self, method: &str, params: &Value) -> Option<super::AcpAdapterProjection> {
        acp::normalize_notification(method, params)
    }

    fn acp_extract_usage_meta(&self, update: &Value) -> Option<crate::acp::AcpUsageMeta> {
        acp::extract_usage_meta(update)
    }

    fn npm_package(&self) -> &'static str {
        "@openai/codex"
    }
    fn version_identity(&self, _basename: &str, output: &str) -> bool {
        output.contains("codex")
    }
    fn remote_native_documents(&self) -> &'static [RemoteNativeDocument] {
        REMOTE_NATIVE_DOCUMENTS
    }
    fn native_files(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
        known: bool,
    ) -> Vec<NativeFile> {
        let Some(root) = project_root(scope, project) else {
            return vec![];
        };
        let path = match root {
            Some(root) => root.join(".codex/config.toml"),
            None => crate::accounts::selection::config_root("codex", || {
                env::var_os("CODEX_HOME")
                    .map(Into::into)
                    .unwrap_or_else(|| home.join(".codex"))
            })
            .join("config.toml"),
        };
        vec![file("settings", path, FileKind::Toml, known, None, false)]
    }
    fn interface_formats(&self) -> &'static [&'static str] {
        &["openai_responses"]
    }
    fn file_kind(&self, role: &str) -> Result<FileKind, String> {
        if role == "settings" {
            Ok(FileKind::Toml)
        } else {
            Err("Codex 不支持此原生文件角色".into())
        }
    }
    fn portable_root_fields(&self, role: &str) -> &'static [&'static str] {
        if role == "settings" {
            &[
                "model",
                "model_provider",
                "model_reasoning_effort",
                "model_context_window",
                "model_reasoning_summary",
                "model_verbosity",
                "service_tier",
                "features",
                "model_providers",
                "approval_policy",
                "sandbox_mode",
            ]
        } else {
            &[]
        }
    }
    fn skill_switch_location(
        &self,
        _: Scope,
        home: &Path,
        _: Option<&Path>,
        _: &str,
    ) -> Option<super::SkillSwitchLocation> {
        let file = self
            .native_files(Scope::Global, home, None, true)
            .into_iter()
            .find(|file| file.role == "settings")?;
        Some(super::SkillSwitchLocation {
            path: file.path.into(),
            kind: FileKind::Toml,
            field: vec!["skills".into(), "config".into()],
        })
    }
    fn skill_switch_value(&self, current: &Value, enabled: bool, skill_path: &Path) -> Value {
        let mut entries = current.as_array().cloned().unwrap_or_default();
        let path = skill_path.join("SKILL.md");
        if let Some(item) = entries
            .iter_mut()
            .find(|item| skill_path_matches(item, skill_path))
        {
            item["enabled"] = json!(enabled);
        } else {
            entries.push(json!({"path":path.display().to_string(),"enabled":enabled}));
        }
        json!(entries)
    }
    fn skill_switch_enabled(&self, current: &Value, skill_path: &Path) -> bool {
        !current.as_array().is_some_and(|items| {
            items.iter().any(|item| {
                skill_path_matches(item, skill_path) && item.get("enabled") == Some(&json!(false))
            })
        })
    }
    fn skill_switch_snapshot(&self, current: &Value, skill_path: &Path) -> Option<Value> {
        current
            .as_array()?
            .iter()
            .find(|item| skill_path_matches(item, skill_path))
            .cloned()
    }
    fn skill_switch_restore(
        &self,
        current: &Value,
        previous: Option<&Value>,
        skill_path: &Path,
    ) -> Option<Value> {
        let mut entries = current.as_array().cloned().unwrap_or_default();
        if let Some(index) = entries
            .iter()
            .position(|item| skill_path_matches(item, skill_path))
        {
            if let Some(previous) = previous {
                entries[index] = previous.clone();
            } else {
                entries.remove(index);
            }
        } else if let Some(previous) = previous {
            entries.push(previous.clone());
        }
        (!entries.is_empty()).then(|| json!(entries))
    }
    fn mcp_location(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Option<McpLocation> {
        let path = self
            .native_files(scope, home, project, true)
            .first()?
            .path
            .clone();
        Some(McpLocation {
            path: path.into(),
            kind: FileKind::Toml,
            root: "mcp_servers",
            child: None,
        })
    }
    fn mcp_document(
        &self,
        definition: &McpDefinition,
        enabled: bool,
        existing: Option<&Value>,
    ) -> Result<Option<Value>, String> {
        let mut map = match definition.transport {
            McpTransport::Stdio => mcp::stdio_doc(definition, existing),
            McpTransport::Http | McpTransport::Sse => mcp::http_doc(definition, existing, "http_headers"),
        };
        map.insert("enabled".into(), json!(enabled));
        Ok(Some(Value::Object(map)))
    }
    fn skill_root(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Option<std::path::PathBuf> {
        Some(match scope {
            Scope::Global => crate::accounts::selection::current("codex")
                .map(|ctx| ctx.resource_root.join("skills"))
                .unwrap_or_else(|| home.join(".agents/skills")),
            Scope::Project => project?.join(".agents/skills"),
        })
    }
    fn skill_observations(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Vec<SkillObservation> {
        // Codex ships bundled skills under `$CODEX_HOME/skills/.system/<name>/SKILL.md`
        // (marker `.codex-system-skills.marker`). The shared scan skips names
        // that start with '.', so this root is listed on its own and stays read-only.
        // Without a bound account the writable root is `~/.agents/skills`, which
        // does not contain that bundle.
        let mut roots = Vec::new();
        if let Some(root) = self.skill_root(scope, home, project) {
            roots.push(root.join(".system"));
        }
        if scope == Scope::Global {
            let codex_home = env::var_os("CODEX_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".codex"));
            let bundled = codex_home.join("skills").join(".system");
            if !roots.iter().any(|path| path == &bundled) {
                roots.push(bundled);
            }
        }
        roots
            .into_iter()
            .map(|root| SkillObservation {
                root,
                detail: "Codex 捆绑 Skill，只读",
            })
            .collect()
    }
    fn remote_skill_directories(&self) -> Vec<super::RemoteSkillDirectory> {
        use super::RemoteSkillDirectory;
        const BUNDLED: &str = "Codex 捆绑 Skill，只读";
        vec![
            RemoteSkillDirectory { relative: ".codex/skills", read_only: false, detail: "远程主机目录" },
            RemoteSkillDirectory { relative: ".codex/skills/.system", read_only: true, detail: BUNDLED },
            RemoteSkillDirectory { relative: ".agents/skills", read_only: false, detail: "远程主机目录" },
            RemoteSkillDirectory { relative: ".agents/skills/.system", read_only: true, detail: BUNDLED },
        ]
    }
    fn rule_path(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Option<std::path::PathBuf> {
        Some(match scope {
            Scope::Global => crate::accounts::selection::config_root("codex", || {
                env::var_os("CODEX_HOME")
                    .map(Into::into)
                    .unwrap_or_else(|| home.join(".codex"))
            })
            .join("AGENTS.md"),
            Scope::Project => project?.join("AGENTS.md"),
        })
    }
    fn remote_rule_relative(&self, scope: Scope) -> Option<String> {
        // Remote Codex reads `$HOME/.codex` and does not honor a local CODEX_HOME.
        crate::adapters::remote_rule_file(Some(".codex/AGENTS.md"), Some("AGENTS.md"), scope)
    }
    fn connection_policy(&self, scope: Scope) -> crate::native::adapter::ConnectionPolicy {
        crate::native::adapter::ConnectionPolicy {
            api_key: if scope == Scope::Project {
                crate::native::adapter::api_key_scope_denied(
                    "Codex 项目层不能写入供应商密钥；请使用全局配置",
                )
            } else {
                crate::native::adapter::api_key_writable()
            },
            provider_address: crate::native::adapter::address_configurable(),
            projection: "current_model",
        }
    }
    fn connection_documents(
        &self,
        connection: &Connection,
        scope: Scope,
    ) -> Result<BTreeMap<String, Value>, String> {
        if scope == Scope::Project {
            return Err("Codex 项目层不能安全写入供应商连接；请使用全局配置".into());
        }
        if connection.interface_format != "openai_responses" {
            return Err("Codex 此版本只支持 Responses 供应商接口".into());
        }
        let mut settings = json!({});
        let provider_id = model_provider_id(&connection.provider_id);
        let provider = provider_id.as_str();
        set_json(&mut settings, &["model"], json!(connection.model));
        set_json(&mut settings, &["model_provider"], json!(provider));
        set_json(
            &mut settings,
            &["model_providers", provider, "name"],
            json!(provider),
        );
        set_json(
            &mut settings,
            &["model_providers", provider, "base_url"],
            json!(connection.base_url),
        );
        set_json(
            &mut settings,
            &["model_providers", provider, "wire_api"],
            json!("responses"),
        );
        if let Some(env) = profile::auth_env_name(crate::domain::CliId::Codex, connection) {
            set_json(
                &mut settings,
                &["model_providers", provider, "env_key"],
                json!(env),
            );
        }
        Ok(BTreeMap::from([("settings".into(), settings)]))
    }
    fn write_connection_secret(
        &self,
        profile: &RegisteredProfile,
        scope: Scope,
        credentials: &dyn CredentialStore,
        secrets: &mut NativeSecrets,
    ) -> Result<(), String> {
        let Some(connection) = &profile.connection else {
            return Ok(());
        };
        let Some(id) = &connection.secret_ref else {
            return Ok(());
        };
        if scope == Scope::Project {
            return Err("Codex 项目层不能写入供应商密钥；请使用全局配置".into());
        }
        let provider_id = model_provider_id(&connection.provider_id);
        let provider = provider_id.as_str();
        secrets.put(
            "settings",
            &["model_providers", provider, "experimental_bearer_token"],
            read_secret(id, credentials)?,
        );
        secrets.remove("settings", &["model_providers", provider, "env_key"]);
        Ok(())
    }
    fn has_native_secret(&self, role: &str, root: &Value) -> bool {
        role == "settings"
            && root
                .get("model_providers")
                .and_then(Value::as_object)
                .is_some_and(|providers| {
                    providers
                        .values()
                        .any(|item| item.get("experimental_bearer_token").is_some())
                })
    }
    fn inspect_values(&self, settings: &Value, _: &Value, _: &Value) -> InspectionFields {
        let provider = string_at(settings, &["model_provider"]).map(str::to_owned);
        let model = string_at(settings, &["model"]).map(str::to_owned);
        let (base, wire, env) = provider
            .as_ref()
            .map(|id| {
                (
                    string_at(settings, &["model_providers", id, "base_url"]).map(str::to_owned),
                    string_at(settings, &["model_providers", id, "wire_api"]).and_then(api_format),
                    string_at(settings, &["model_providers", id, "env_key"]).map(str::to_owned),
                )
            })
            .unwrap_or((None, None, None));
        InspectionFields {
            provider,
            model,
            base,
            wire,
            env,
            reasoning_effort: string_at(settings, &["model_reasoning_effort"]).map(str::to_owned),
        }
    }
    fn import_literal_secrets(
        &self,
        files: &mut BTreeMap<String, String>,
        found: &mut NativeInspection,
        pending: &mut PendingSecrets,
        _: &mut NativeCredentialRefs,
    ) -> Result<(), String> {
        super::import_toml_key(
            "model_providers",
            "experimental_bearer_token",
            found.provider_id.as_deref().map(str::to_owned).as_deref(),
            files,
            found,
            pending,
        )
    }
    fn normalize_applied_document(&self, role: &str, document: &mut Value) {
        if role != "settings" {
            return;
        }
        let Some(root) = document.as_object_mut() else {
            return;
        };
        let renamed = {
            let Some(providers) = root
                .get_mut("model_providers")
                .and_then(Value::as_object_mut)
            else {
                return;
            };
            let mut renamed = Vec::new();
            for reserved in RESERVED_MODEL_PROVIDERS {
                if !providers.contains_key(*reserved) {
                    continue;
                }
                let custom = format!("{reserved}-custom");
                let entry = providers.remove(*reserved).unwrap();
                if !providers.contains_key(&custom) {
                    providers.insert(custom.clone(), entry);
                }
                renamed.push((*reserved, custom));
            }
            renamed
        };
        if let Some(current) = root
            .get("model_provider")
            .and_then(Value::as_str)
            .map(str::to_owned)
        {
            if let Some((_, custom)) = renamed.iter().find(|(reserved, _)| *reserved == current) {
                root.insert("model_provider".into(), json!(custom));
            }
        }
        if root
            .get("model_providers")
            .and_then(Value::as_object)
            .is_some_and(|providers| providers.is_empty())
        {
            root.remove("model_providers");
        }
    }
    fn validate_documents(
        &self,
        scope: Scope,
        documents: &BTreeMap<String, Value>,
    ) -> Result<(), String> {
        if scope == Scope::Project {
            let settings = documents.get("settings");
            if settings.and_then(|v| v.get("model_provider")).is_some()
                || settings.and_then(|v| v.get("model_providers")).is_some()
            {
                return Err("Codex 项目配置不能声明模型供应商".into());
            }
        }
        Ok(())
    }
    fn login_args(&self) -> Option<Vec<String>> {
        Some(vec!["login".into()])
    }
    fn login_hint(&self) -> &'static str {
        "在终端完成 Codex 原生登录。"
    }
    fn launch_args(&self, session: Option<&str>, mode: LaunchMode) -> Result<Vec<String>, String> {
        let mut args = Vec::new();
        if matches!(mode, LaunchMode::Yolo) {
            args.push("--yolo".into());
        }
        if let Some(id) = session {
            args.extend(["resume".into(), id.into()]);
        }
        Ok(args)
    }
    fn secret_shell_identity_environment(&self) -> Option<&'static str> {
        Some("CODEX_THREAD_ID")
    }
    fn secret_mcp_identity(&self, metadata: &Value) -> Option<uuid::Uuid> {
        let thread = metadata.get("threadId").or_else(|| {
            metadata.get("x-codex-turn-metadata")?.get("thread_id")
        })?;
        uuid::Uuid::parse_str(thread.as_str()?).ok()
    }
    fn history_sources(
        &self,
        home: &std::path::Path,
    ) -> Result<Vec<crate::history::HistorySource>, String> {
        history::sources(home)
    }
    fn history_exclusion_paths(&self, home: &std::path::Path) -> Result<Vec<std::path::PathBuf>, String> {
        history::exclusion_paths(home)
    }
    fn parse_history(
        &self,
        source: &crate::history::HistorySource,
    ) -> Result<crate::history::ParsedSession, String> {
        history::parse(source)
    }
    fn restore_identity(
        &self,
        source: &crate::history::HistorySource,
    ) -> Result<crate::history::SessionIdentity, String> {
        history::identity(source)
    }
    fn history_sources_controlled(
        &self,
        home: &std::path::Path,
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
    fn remote_history_layout(&self) -> Option<RemoteHistoryLayout> {
        Some(REMOTE_HISTORY)
    }
    // Checked rollouts have no parent/child evidence. parentId, delegationDepth,
    // agentPreset and source=agent are not links.
    fn history_association(&self) -> Option<crate::adapters::Facet> {
        Some(crate::adapters::Facet {
            state: "unavailable",
            reason: crate::adapters::HISTORY_ASSOCIATION_UNAVAILABLE_REASON,
        })
    }
    fn history_resume_version_supported(&self, version: &str) -> bool {
        version.starts_with("0.")
    }
    fn install_guidance(&self) -> (&'static str, &'static str) {
        (
            "https://developers.openai.com/codex/cli",
            "原生安装用官方安装脚本更新；npm 安装用 npm 更新。不要同时留两份。",
        )
    }
    fn recognizes_native_install_path(&self, path: &Path) -> bool {
        let value = path
            .to_string_lossy()
            .replace('\\', "/")
            .to_ascii_lowercase();
        value.contains("/programs/openai/codex/") || value.contains("/.local/bin/codex")
    }
    fn install_command(&self) -> Option<String> {
        self.native_install_command()
    }
    fn remote_native_install_command_for(&self, os: super::RemoteOs) -> Option<String> {
        Some(
            if os.is_windows() {
                "irm https://chatgpt.com/codex/install.ps1 | iex"
            } else {
                "curl -fsSL https://chatgpt.com/codex/install.sh | sh"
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
            "native" => self.native_install_command(),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundled_system_skills_are_listed_read_only() {
        let home = Path::new("/home/example");
        let project = Path::new("/work/demo");
        let global = Codex.skill_observations(Scope::Global, home, None);
        let bundled = env::var_os("CODEX_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".codex"))
            .join("skills")
            .join(".system");
        let agents = home.join(".agents/skills/.system");
        assert!(global.iter().any(|item| item.root == agents && item.detail.contains("只读")));
        assert!(global.iter().any(|item| item.root == bundled));
        assert_eq!(global.len(), if agents == bundled { 1 } else { 2 });
        let project_rows = Codex.skill_observations(Scope::Project, home, Some(project));
        assert_eq!(project_rows.len(), 1);
        assert_eq!(project_rows[0].root, project.join(".agents/skills/.system"));
        assert!(Codex.skill_observations(Scope::Project, home, None).is_empty());
        let remote = Codex.remote_skill_directories();
        assert!(remote.iter().any(|item| item.relative == ".codex/skills/.system" && item.read_only));
        assert!(remote.iter().any(|item| item.relative == ".agents/skills" && !item.read_only));
    }

    #[test]
    fn history_association_is_unavailable() {
        let facet = Codex.history_association().expect("关联由适配器声明");
        assert_eq!(facet.state, "unavailable");
        assert_eq!(facet.reason, crate::adapters::HISTORY_ASSOCIATION_UNAVAILABLE_REASON);
        let published = crate::adapters::PublishedDescriptor::from_adapter(&Codex);
        let published = published.association.expect("有使用记录就发布关联");
        assert_eq!(published.state, "unavailable");
        assert_eq!(published.reason, facet.reason);
        assert_eq!(Codex.descriptor().history.state, "available");
    }

    #[test]
    fn remote_account_protocol_is_fixed_and_requires_complete_identity() {
        let facet = Codex.remote_capabilities().accounts;
        assert_eq!(facet.state, "supported");
        let command = Codex
            .remote_accounts_command(&["caller", "controlled"])
            .unwrap();
        assert_eq!(command, remote_account_read_command());
        assert!(command.contains("account/read"));
        assert!(Codex
            .parse_remote_accounts(
                r#"{"id":2,"result":{"account":{"type":"chatgpt","email":"user@example.test"}}}"#,
            )
            .is_ok());
        assert!(Codex.parse_remote_accounts(r#"{"id":2,"result":{}}"#).is_err());
    }

    #[test]
    fn windows_codex_batch_fallback_accepts_cmd_and_sibling_shims() {
        let dir = tempfile::tempdir().unwrap();
        let shim = dir.path().join("codex.cmd");
        std::fs::write(&shim, "@ECHO off\r\n").unwrap();
        assert_eq!(codex_windows_batch_fallback(&shim).as_deref(), Some(shim.as_path()));
        assert_eq!(codex_windows_batch_fallback(&dir.path().join("codex")).as_deref(), Some(shim.as_path()));
        assert_eq!(codex_windows_batch_fallback(&dir.path().join("codex.ps1")).as_deref(), Some(shim.as_path()));
    }
}
