//! Kimi Code (Moonshot AI) terminal CLI adapter.
//!
//! Evidence base for the delivered capabilities is the locally verified 0.31.1
//! install (`kimi --version` prints a bare semver line; `kimi --help` documents
//! `-S/--session`, `-c`, `--yolo` and the absence of a `--cwd` flag) plus its
//! real data root: `config.toml` providers/models tables, `mcp.json`, session
//! `state.json` + `agents/*/wire.jsonl` and `plugins/managed/<id>` manifests.
//! The embedded bundle confirms the provider types `anthropic`, `openai`,
//! `openai_responses`, `kimi`, `google-genai` and `vertexai`, and that provider
//! credentials resolve from `api_key` inside config.toml (no shell env). See
//! docs/sakullla-workflow/2026-10-03-new-cli-adapters-default-off for sources.

mod acp;
pub(crate) mod configuration;
pub(crate) mod memory;
pub(crate) mod agents;
pub mod history;
mod mcp_command;
pub(crate) mod plugins;

use std::collections::BTreeMap;
use std::env;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::{
    file, project_root, AdapterDescriptor, CliAdapter, Facet, InspectionFields, LaunchMode,
    ManagementCapabilities, McpLocation, NativeCredentialRefs, PendingSecrets,
};
use crate::credentials::CredentialStore;
use crate::native::adapter::{NativeFile, Scope};
use crate::native::apply::{read_secret, set_json, NativeSecrets};
use crate::native::format::{self, FileKind};
use crate::native::intake::{NativeInspection, string_at};
use crate::native::profile::{Connection, RegisteredProfile};
use crate::resources::mcp::{self, McpDefinition, McpTransport};

pub struct KimiCode;

/// Every Kimi Code artifact lives under one data root that `KIMI_CODE_HOME`
/// can relocate. Only the real user home honors the override, so tests with an
/// isolated home cannot be redirected into the runner's configuration.
pub(crate) fn config_dir(home: &Path) -> PathBuf {
    if dirs::home_dir().as_deref() == Some(home) {
        if let Some(root) = env::var_os("KIMI_CODE_HOME") {
            let path = PathBuf::from(root);
            if path.is_absolute() {
                return path;
            }
        }
    }
    home.join(".kimi-code")
}

/// Provider `type` values verified in the 0.31.1 bundle's provider switch.
fn provider_type(interface: &str) -> Result<&'static str, String> {
    match interface {
        "openai_completions" => Ok("openai"),
        "openai_responses" => Ok("openai_responses"),
        "anthropic_messages" => Ok("anthropic"),
        _ => Err("Kimi Code 不支持所选接口格式".into()),
    }
}

fn wire_format(value: &str) -> Option<&'static str> {
    match value {
        "openai" => Some("openai_completions"),
        "openai_responses" => Some("openai_responses"),
        "anthropic" => Some("anthropic_messages"),
        _ => None,
    }
}

fn model_alias(provider: &str, model: &str) -> String {
    format!("{provider}/{model}")
}

impl CliAdapter for KimiCode {
    fn remote_resource_layout(&self) -> super::RemoteResourceLayout {
        super::RemoteResourceLayout { mcp: None, skill_root: Some(".kimi-code/skills"), agent_root: Some(".kimi-code/agents"), agent_extension: Some("md") }
    }

    fn configuration(&self) -> Option<&dyn crate::adapters::configuration::ConfigurationAdapter> { Some(self) }
    fn supports_mcp(&self) -> bool {
        true
    }
    fn supports_skills(&self) -> bool {
        true
    }
    fn agents(&self) -> Option<&dyn crate::adapters::agents::AgentAdapter> {
        Some(self)
    }
    fn plugins(&self) -> Option<&dyn crate::adapters::plugins::PluginAdapter> {
        Some(self)
    }
    fn memory(&self) -> Option<&dyn super::memory::MemoryAdapter> {
        Some(self)
    }
    fn id(&self) -> &'static str {
        "kimi_code"
    }
    fn name(&self) -> &'static str {
        "Kimi Code"
    }
    fn command(&self) -> &'static str {
        "kimi"
    }
    /// ACP 入口：原生 `kimi acp`（`@moonshot-ai/kimi-code`）。可执行名与已归档的
    /// 旧版 Kimi CLI 相同，1.x 的会话和配置根都不同，因此用 2.x 兼容线把它排除，
    /// 而不是静默把旧版当成 Kimi Code。
    fn acp(&self) -> super::AcpCapability {
        super::AcpCapability::unverified(
            "handshake",
            "2026-11-26 在 Windows 以 kimi 2.7.0 完成 initialize 握手（agentInfo Kimi Code CLI、loadSession、终端登录授权）；真实对话待验证",
            super::AcpEntry {
                executable: "kimi",
                args: &["acp"],
                origin: super::AcpOrigin::Native,
                dependency: None,
                environment: super::AcpEnvironmentPolicy::NONE,
                version_range: Some(("2.0.0", "3.0.0")),
                version_range_reason: "1.x 是已归档的旧版 Kimi CLI（1.52.0），ACP 会话与配置根与 Kimi Code 不同，不能互相替代；3.x 尚未核对",
                capabilities: super::AcpCapabilities { session: true, authorization: true, cancel: true, resume: true },
                rejects_system_program: false,
                yolo: Some(super::AcpYolo::Client),
            },
        )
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
        "@moonshot-ai/kimi-code"
    }
    fn npm_script_dependencies(&self) -> &'static [&'static str] { &["node-pty"] }
    /// `kimi --version` on 0.31.1 prints only the bare semver line ("0.31.1").
    fn version_identity(&self, basename: &str, output: &str) -> bool {
        basename == "kimi"
            && output
                .trim()
                .trim_start_matches('v')
                .starts_with(|character: char| character.is_ascii_digit())
    }
    fn native_files(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
        known: bool,
    ) -> Vec<NativeFile> {
        // The managed editing surface is the user-level config.toml only;
        // project-level `.kimi-code/local.toml` stays with the product.
        let Some(root) = project_root(scope, project) else {
            return vec![];
        };
        match root {
            Some(_) => Vec::new(),
            None => vec![file(
                "settings",
                config_dir(home).join("config.toml"),
                FileKind::Toml,
                known,
                None,
                false,
            ), file("tui", config_dir(home).join("tui.toml"), FileKind::Toml, known, Some("Kimi Code 终端界面配置；新终端会话读取"), false)],
        }
    }
    fn interface_formats(&self) -> &'static [&'static str] {
        &[
            "openai_completions",
            "openai_responses",
            "anthropic_messages",
        ]
    }
    fn file_kind(&self, role: &str) -> Result<FileKind, String> {
        if matches!(role, "settings" | "tui") {
            Ok(FileKind::Toml)
        } else {
            Err("Kimi Code 不支持此原生文件角色".into())
        }
    }
    /// `providers` stays behind the managed boundary because it carries
    /// `api_key`; portable data never contains the credential.
    fn portable_root_fields(&self, role: &str) -> &'static [&'static str] {
        if role == "settings" {
            &["default_model", "models", "providers", "thinking"]
        } else {
            &[]
        }
    }
    fn normalize_applied_document(&self, role: &str, document: &mut Value) {
        if role != "settings" { return; }
        if let Some(control) = document.get_mut("loop_control").and_then(Value::as_object_mut) {
            if let Some(value) = control.remove("max_retries_per_step") {
                control.entry("max_attempts_per_step").or_insert(value);
            }
        }
    }
    fn mcp_location(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Option<McpLocation> {
        let path = match scope {
            Scope::Global => config_dir(home).join("mcp.json"),
            Scope::Project => project?.join(".kimi-code/mcp.json"),
        };
        Some(McpLocation {
            path,
            kind: FileKind::Json,
            root: "mcpServers",
            child: None,
        })
    }
    fn rule_path(&self, scope: Scope, home: &Path, project: Option<&Path>) -> Option<PathBuf> {
        Some(match scope {
            Scope::Global => config_dir(home).join("AGENTS.md"),
            Scope::Project => {
                let root = project?;
                [root.join(".kimi-code/AGENTS.md"), root.join("AGENTS.md"), root.join("agents.md")]
                    .into_iter().find(|path| path.is_file()).unwrap_or_else(|| root.join("AGENTS.md"))
            }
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
            McpTransport::Http | McpTransport::Sse => mcp::http_doc(definition, existing, "headers"),
        };
        if definition.transport == McpTransport::Stdio { mcp_command::normalize(&mut map)?; }
        map.insert("enabled".into(), json!(enabled));
        Ok(Some(Value::Object(map)))
    }
    fn skill_root(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Option<PathBuf> {
        Some(match scope {
            Scope::Global => config_dir(home).join("skills"),
            Scope::Project => project?.join(".kimi-code/skills"),
        })
    }
    fn connection_policy(&self, scope: Scope) -> crate::native::adapter::ConnectionPolicy {
        crate::native::adapter::ConnectionPolicy {
            api_key: if scope == Scope::Project {
                crate::native::adapter::api_key_scope_denied(
                    "Kimi Code 密钥只在用户级 config.toml 管理",
                )
            } else {
                crate::native::adapter::api_key_writable()
            },
            provider_address: crate::native::adapter::address_configurable(),
            projection: "single_connection",
        }
    }
    fn connection_documents(
        &self,
        connection: &Connection,
        scope: Scope,
    ) -> Result<BTreeMap<String, Value>, String> {
        if scope == Scope::Project {
            return Err("Kimi Code 连接只在用户级 config.toml 管理；项目层请使用原生 local.toml".into());
        }
        let kind = provider_type(&connection.interface_format)?;
        let alias = model_alias(&connection.provider_id, &connection.model);
        let mut settings = json!({});
        set_json(&mut settings, &["default_model"], json!(alias));
        set_json(
            &mut settings,
            &["models", &alias, "provider"],
            json!(connection.provider_id),
        );
        set_json(
            &mut settings,
            &["models", &alias, "model"],
            json!(connection.model),
        );
        set_json(
            &mut settings,
            &["providers", &connection.provider_id, "type"],
            json!(kind),
        );
        set_json(
            &mut settings,
            &["providers", &connection.provider_id, "base_url"],
            json!(connection.base_url),
        );
        Ok(BTreeMap::from([("settings".into(), settings)]))
    }
    fn connection_documents_for_existing(
        &self,
        connection: &Connection,
        scope: Scope,
        existing: &BTreeMap<String, Value>,
    ) -> Result<BTreeMap<String, Value>, String> {
        let mut documents = self.connection_documents(connection, scope)?;
        let Some(current) = existing.get("settings") else {
            return Ok(documents);
        };
        // Reuse the native alias already pointing at this provider+model and
        // keep unrelated provider fields (oauth tables, display_name) intact.
        let alias = current
            .get("models")
            .and_then(Value::as_object)
            .and_then(|models| {
                models.iter().find(|(_, entry)| {
                    entry.get("provider").and_then(Value::as_str)
                        == Some(connection.provider_id.as_str())
                        && entry.get("model").and_then(Value::as_str)
                            == Some(connection.model.as_str())
                })
            })
            .map(|(alias, _)| alias.clone());
        let Some(alias) = alias else {
            return Ok(documents);
        };
        let generated = model_alias(&connection.provider_id, &connection.model);
        let root = documents.get_mut("settings").unwrap();
        let entry = root
            .get_mut("models")
            .and_then(Value::as_object_mut)
            .and_then(|models| models.remove(&generated))
            .unwrap_or_else(|| json!({"provider": connection.provider_id, "model": connection.model}));
        root["models"][alias.as_str()] = entry;
        root["default_model"] = json!(alias);
        if let (Some(old), Some(new)) = (
            current
                .get("providers")
                .and_then(|providers| providers.get(&connection.provider_id)),
            root.get_mut("providers")
                .and_then(Value::as_object_mut)
                .and_then(|providers| providers.get_mut(&connection.provider_id)),
        ) {
            if let (Some(old), Some(new)) = (old.as_object(), new.as_object_mut()) {
                let mut merged = old.clone();
                merged.extend(new.clone());
                *new = merged;
            }
        }
        Ok(documents)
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
            return Err("Kimi Code 密钥只在用户级 config.toml 管理".into());
        }
        // config.toml api_key is the only channel Kimi Code reads for provider
        // credentials; the OS credential store owns the value until apply.
        secrets.put(
            "settings",
            &["providers", &connection.provider_id, "api_key"],
            read_secret(id, credentials)?,
        );
        // An explicit managed key must not fall back to the old environment source.
        secrets.remove("settings", &["providers", &connection.provider_id, "api_key_env"]);
        Ok(())
    }
    fn has_native_secret(&self, role: &str, root: &Value) -> bool {
        role == "settings"
            && root
                .get("providers")
                .and_then(Value::as_object)
                .is_some_and(|providers| {
                    providers.values().any(|item| {
                        item.get("api_key")
                            .and_then(Value::as_str)
                            .is_some_and(|key| !key.is_empty())
                    })
                })
    }
    fn inspect_values(&self, settings: &Value, _: &Value, _: &Value) -> InspectionFields {
        let alias = string_at(settings, &["default_model"]).map(str::to_owned);
        let entry = alias.as_deref().and_then(|id| {
            settings.get("models").and_then(|models| models.get(id))
        });
        let provider = entry
            .and_then(|value| value.get("provider"))
            .and_then(Value::as_str)
            .map(str::to_owned)
            .or_else(|| {
                alias
                    .as_deref()
                    .and_then(|id| id.split_once('/').map(|(head, _)| head.to_owned()))
            });
        let model = entry
            .and_then(|value| value.get("model"))
            .and_then(Value::as_str)
            .map(str::to_owned)
            .or_else(|| {
                alias
                    .as_deref()
                    .and_then(|id| id.rsplit_once('/').map(|(_, tail)| tail.to_owned()))
            });
        let provider_entry = provider
            .as_deref()
            .and_then(|id| settings.get("providers").and_then(|value| value.get(id)));
        let base = provider_entry
            .and_then(|value| value.get("base_url"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let wire = provider_entry
            .and_then(|value| value.get("type"))
            .and_then(Value::as_str)
            .and_then(wire_format);
        InspectionFields {
            provider,
            model,
            base,
            wire,
            env: None,
            ..InspectionFields::default()
        }
    }
    fn import_literal_secrets(
        &self,
        files: &mut BTreeMap<String, String>,
        found: &mut NativeInspection,
        pending: &mut PendingSecrets,
        _: &mut NativeCredentialRefs,
    ) -> Result<(), String> {
        let text = files.get("settings").cloned().unwrap_or_default();
        let parsed = format::parse(FileKind::Toml, &text)?;
        // The active provider is the one behind default_model's alias.
        let active = string_at(&parsed, &["default_model"])
            .and_then(|alias| {
                parsed
                    .get("models")
                    .and_then(|models| models.get(alias))
                    .and_then(|entry| entry.get("provider"))
                    .and_then(Value::as_str)
            })
            .map(str::to_owned);
        if let Some(providers) = parsed.get("providers").and_then(Value::as_object) {
            for (name, entry) in providers {
                // An empty api_key is the OAuth-managed placeholder (verified
                // on the managed:kimi-code provider) and carries no secret.
                let Some(key) = entry
                    .get("api_key")
                    .and_then(Value::as_str)
                    .filter(|key| !key.is_empty())
                else {
                    continue;
                };
                if active.as_deref() != Some(name.as_str()) || found.connection.is_none() {
                    return Err(format!(
                        "providers.{name}.api_key 含字面密钥，但不是当前默认连接；请先在 CLI 中选定该供应商与模型，原文件未更改"
                    ));
                }
                if key.len() > 16_384 {
                    return Err("原生 API 密钥为空或过长；原文件未更改".into());
                }
                let id = format!("connection-{}", uuid::Uuid::new_v4());
                let replaced = format::set_path(
                    FileKind::Toml,
                    &text,
                    &["providers".into(), name.clone(), "api_key".into()],
                    None,
                )?;
                files.insert("settings".into(), replaced);
                found.connection.as_mut().unwrap().secret_ref = Some(id.clone());
                pending.push((id, key.to_owned()));
            }
        }
        Ok(())
    }
    /// Kimi Code does not read provider keys from a shell environment; the
    /// default synthetic name would promise a channel the CLI ignores.
    fn auth_env_name(&self, connection: &Connection) -> Option<String> {
        connection.auth_env_var.clone().filter(|name| {
            crate::native::profile::valid_env_name(name)
        })
    }
    fn acp_terminal_login_args(&self) -> Option<Vec<String>> {
        Some(vec!["acp".into(), "--login".into()])
    }
    fn launch_args(&self, session: Option<&str>, mode: LaunchMode) -> Result<Vec<String>, String> {
        let mut args = Vec::new();
        if let Some(id) = session {
            args.extend(["-S".into(), id.into()]);
        }
        if matches!(mode, LaunchMode::Yolo) {
            args.push("--yolo".into());
        }
        Ok(args)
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
            reason: "可从父会话打开 agents 下非 main 的 wire.jsonl 正文；没有原生请求 id 的用量按该路径分开归属",
        })
    }
    fn history_resume_version_supported(&self, version: &str) -> bool {
        // Both the original 0.x CLI and the locally verified 2.1.1 use -S.
        semver::Version::parse(version.trim().trim_start_matches('v'))
            .is_ok_and(|version| version.major <= 2)
    }
    fn install_guidance(&self) -> (&'static str, &'static str) {
        (
            "https://kimi.com/code/docs",
            "Windows 原生安装：irm https://code.kimi.com/kimi-code/install.ps1 | iex（macOS/Linux 使用 install.sh）；npm 安装需要 Node.js 22.19+。更新可用 kimi upgrade。",
        )
    }
    fn node_required_when_missing(&self) -> bool {
        false
    }
    fn minimum_node_version(&self) -> Option<(u32, u32, u32)> {
        Some((22, 19, 0))
    }
    fn node_dependency_detail(&self) -> &'static str {
        "npm 安装的 @moonshot-ai/kimi-code 要求 Node.js 22.19+；原生可执行文件不要求 Node.js"
    }
    fn native_binary_directories(&self, home: &Path) -> Vec<PathBuf> {
        vec![config_dir(home).join("bin")]
    }
    fn recognizes_native_install_path(&self, path: &Path) -> bool {
        path.parent()
            .is_some_and(|parent| parent.ends_with(".kimi-code/bin"))
    }
    fn install_command(&self) -> Option<String> {
        self.native_install_command()
    }
    fn remote_extra_path_dirs(&self, _os: super::RemoteOs) -> Vec<String> {
        vec!["$HOME/.kimi-code/bin".into()]
    }
    fn remote_native_install_command_for(&self, os: super::RemoteOs) -> Option<String> {
        Some(
            if os.is_windows() {
                "irm https://code.kimi.com/kimi-code/install.ps1 | iex"
            } else {
                "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash"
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
            "native" => Some("kimi upgrade".into()),
            _ => None,
        }
    }
    fn descriptor(&self) -> AdapterDescriptor {
        AdapterDescriptor {
            remote: self.remote_capabilities(),
            secret_mcp: self.secret_mcp_capability(),
            acp: self.acp(),
            id: self.id(),
            configuration: self.configuration().map(|port| port.describe(Scope::Global)),
            name: self.name(),
            interface_formats: self.interface_formats(),
            project_model_override: false,
            yolo_available: true,
            launch_form: self.launch_form(),
            native_config: Facet {
                state: "available",
                reason: "已确认 CLI 身份，可编辑用户级 config.toml（TOML）",
            },
            launch: Facet {
                state: "available",
                reason: "以所选工作目录启动外部终端；--yolo 为 Ask When Needed：常规操作自动执行、高危操作仍会询问",
            },
            resume: Facet {
                state: "available",
                reason: "可用原生会话 ID 以 -S 参数在外部终端恢复",
            },
            resources: Facet {
                state: "available",
                reason: "MCP（mcp.json）、Skills、Agents 由原生路径提供；插件只读列举托管目录",
            },
            history: Facet {
                state: "available",
                reason: "可只读索引 sessions 下的 state.json 与 wire.jsonl 并统计 token 用量",
            },
            login: None,
            management: ManagementCapabilities {
                accounts: false,
                mcp: true,
                skills: true,
                agents: true,
                // Read-only listing only ("list" is the sole capability verb);
                // every management verb stays inside the session UI (/plugins)
                // and the shared surface hides all operation buttons.
                plugins: true,
                project_plugins: false,
                rules: self.rule_support(),
                memory: self.published_memory(),
                memory_reason: "",
            },
        }
    }
}

