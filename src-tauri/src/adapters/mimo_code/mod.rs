//! MiMo Code (Xiaomi, `mimo`) adapter.
//!
//! Registered default-off through the non-enumerated stable id `mimo_code`.
//! The CLI is an OpenCode fork (`@mimo-ai/cli` 0.1.15, MIT); every delivered
//! dimension cites the official source at XiaomiMiMo/MiMo-Code ([src] per
//! 02-technical-solution ADR-2):
//!
//! * **Paths** (`packages/shared/src/global.ts`, `xdg-basedir` 5.1.0 has no
//!   Windows special-casing): config `~/.config/mimocode` (XDG_CONFIG_HOME or
//!   `MIMOCODE_HOME/config`), data `~/.local/share/mimocode` (XDG_DATA_HOME or
//!   `MIMOCODE_HOME/data`). Project config lives in `.mimocode/`.
//! * **Configuration**: `mimocode.jsonc` (JSONC; `model`/`small_model` in
//!   `provider/model` form, `provider` record with `npm` +
//!   `options.baseURL`/`options.apiKey`, `agent` record, `skills.paths`) and
//!   `tui.json`. Editing surface is user-level only; project `.mimocode` stays
//!   with the product except for resource locations.
//! * **Launch/resume** (`cli/cmd/tui/thread.ts` `$0` command, identical flag
//!   contract to headless `cli/cmd/run.ts`): `mimo` interactive;
//!   `--session/-s <id>` resumes a native session, `-c/--continue` the last
//!   one, `--fork` forks before continuing; `--yolo` aliases
//!   `--dangerously-skip-permissions`.
//! * **MCP** (`config/mcp.ts`): the `mcp` key of the same config file, Local
//!   `{type:"local",command[],environment,enabled,timeout}` and Remote
//!   `{type:"remote",url,headers,oauth,enabled,timeout}` shapes.
//! * **Skills** (`skill/index.ts`): project `.mimocode/skills`, personal
//!   `~/.config/mimocode/skills` (`{skill,skills}/**/SKILL.md`), plus the
//!   open-standard `~/.agents/skills` which the CLI also reads; only the two
//!   brand roots are managed here.
//! * **Agents** (`config/agent.ts`): config `agent` key
//!   `Record<string, AgentConfig>` plus `{agent,agents}/**/*.md` files (see
//!   `agents`).
//! * **Plugins** (`config/plugin.ts`, `plugin/install.ts`, `plugin/loader.ts`):
//!   config `plugin` array of string or `[string, options]` specs plus
//!   auto-discovered `{plugin,plugins}/*.{ts,js}`; npm dependencies resolve
//!   into the config directory `node_modules` and install on demand at load
//!   (see `plugins`).
//! * **History** (`storage/schema.ts`, `session/*.sql.ts`, `message-v2.ts`,
//!   `session.ts getUsage`, `processor.ts`): the data-root SQLite
//!   `mimocode.db` (session/message/part) is indexed read-only with per-message
//!   token splits and `agent_id`/`parent_id` subagent attribution (see
//!   `history`).
//! * **Credentials**: custom-provider `apiKey` lives in the native config only
//!   as a literal (no `{env:}` reference syntax exists in this fork); the
//!   managed value stays in the system credential store until apply writes it
//!   (kimi_code api_key precedent) and literal imports migrate into the store.
//! * **auth.json** (`mimo auth login`, OAuth or metered key) stays with the
//!   product: read-only discovery is not delivered, the accounts port is
//!   absent by design and no credential file appears in `native_files`.
//! * **Official quota**: none (Token Plan usage is console-web only; `mimo
//!   stats` is a local session aggregate, an audit baseline at best).

pub(crate) mod agents;
pub(crate) mod memory;
pub(crate) mod configuration;
pub mod history;
pub(crate) mod plugins;

use std::collections::BTreeMap;
use std::env;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::{
    file, project_root, AdapterDescriptor, CliAdapter, Facet, InspectionFields, LaunchMode,
    ManagementCapabilities, McpLocation, NativeCredentialRefs, PendingSecrets, RuleSupport,
};
use crate::credentials::CredentialStore;
use crate::native::adapter::{NativeFile, Scope};
use crate::native::apply::{read_secret, set_json, NativeSecrets};
use crate::native::format::{self, FileKind};
use crate::native::intake::NativeInspection;
use crate::native::profile::{Connection, RegisteredProfile};
use crate::resources::mcp::{self, McpDefinition, McpTransport};

pub struct MiMoCode;

/// Config root: `~/.config/mimocode`, relocated by `MIMOCODE_HOME`
/// (`<root>/config`) or `XDG_CONFIG_HOME`. Only the real user home honors the
/// overrides so tests with an isolated home cannot redirect writes.
pub(crate) fn config_dir(home: &Path) -> PathBuf {
    crate::accounts::selection::config_root("mimo_code", || {
        if dirs::home_dir().as_deref() == Some(home) {
            if let Some(root) = env::var_os("MIMOCODE_HOME") {
                let path = PathBuf::from(root);
                if path.is_absolute() {
                    return path.join("config");
                }
            }
            if let Some(xdg) = env::var_os("XDG_CONFIG_HOME") {
                let path = PathBuf::from(xdg);
                if path.is_absolute() {
                    return path.join("mimocode");
                }
            }
        }
        home.join(".config").join("mimocode")
    })
}

/// Data root: `~/.local/share/mimocode`, relocated by `MIMOCODE_HOME`
/// (`<root>/data`) or `XDG_DATA_HOME` (shared/global.ts resolveMimocodeHome
/// over xdg-basedir 5.1.0).
pub(crate) fn data_root(home: &Path) -> PathBuf {
    crate::accounts::selection::history_root("mimo_code", || {
        if dirs::home_dir().as_deref() == Some(home) {
            if let Some(root) = env::var_os("MIMOCODE_HOME") {
                let path = PathBuf::from(root);
                if path.is_absolute() {
                    return path.join("data");
                }
            }
            if let Some(xdg) = env::var_os("XDG_DATA_HOME") {
                let path = PathBuf::from(xdg);
                if path.is_absolute() {
                    return path.join("mimocode");
                }
            }
        }
        home.join(".local").join("share").join("mimocode")
    })
}

/// Native loads `mimocode.jsonc` with `mimocode.json` as the alternate name
/// (config/paths.ts fileInDirectory); prefer the JSONC spelling when neither
/// exists.
fn settings_file(dir: &Path) -> (PathBuf, FileKind) {
    let jsonc = dir.join("mimocode.jsonc");
    if jsonc.exists() || !dir.join("mimocode.json").exists() {
        (jsonc, FileKind::Jsonc)
    } else {
        (dir.join("mimocode.json"), FileKind::Json)
    }
}

/// Exported by the CLI entry into its subprocesses (index.ts middleware); a
/// fresh terminal launch must not inherit them.
const SESSION_ENV_MARKERS: &[&str] = &["MIMOCODE", "MIMOCODE_PID", "AGENT"];

/// MiMo starts local MCP servers with `child_process.spawn(..., shell:false)`
/// (`packages/cli/src/mcp/stdio-transport.ts`), which cannot execute Windows
/// `.cmd`/`.bat` shims — the native session reports
/// `ENOENT ... uv_spawn 'npx'` for a bare `npx` and the server stays failed.
/// Wrap those commands in `cmd /c`, the same shape Claude Code's own
/// `~/.claude.json` entries use (verified connected under MiMo 0.1.15).
#[cfg(windows)]
fn windows_batch_command(command: Vec<String>) -> Vec<String> {
    wrap_batch_command(command, &crate::process_environment::directories())
}

#[cfg(any(windows, test))]
fn wrap_batch_command(command: Vec<String>, directories: &[PathBuf]) -> Vec<String> {
    let Some(program) = command.first().cloned() else {
        return command;
    };
    if program.eq_ignore_ascii_case("cmd") || program.eq_ignore_ascii_case("cmd.exe") {
        return command;
    }
    let path = Path::new(&program);
    let batch = if let Some(extension) = path.extension() {
        extension.eq_ignore_ascii_case("cmd") || extension.eq_ignore_ascii_case("bat")
    } else {
        // A bare name only wraps with PATH evidence, so `node` and friends
        // stay untouched.
        !program.contains(['/', '\\'])
            && directories.iter().any(|dir| {
                dir.is_absolute()
                    && (dir.join(format!("{program}.cmd")).is_file()
                        || dir.join(format!("{program}.bat")).is_file())
            })
    };
    if !batch {
        return command;
    }
    let mut wrapped = Vec::with_capacity(command.len() + 2);
    wrapped.push("cmd".into());
    wrapped.push("/c".into());
    wrapped.extend(command);
    wrapped
}

impl CliAdapter for MiMoCode {
    fn remote_resource_layout(&self) -> super::RemoteResourceLayout {
        super::RemoteResourceLayout { mcp: None, skill_root: Some(".config/mimocode/skills"), agent_root: Some(".mimo/agents"), agent_extension: Some("md") }
    }

    fn configuration(&self) -> Option<&dyn crate::adapters::configuration::ConfigurationAdapter> {
        Some(self)
    }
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
        "mimo_code"
    }
    fn name(&self) -> &'static str {
        "MiMo Code"
    }
    fn command(&self) -> &'static str {
        "mimo"
    }
    /// ACP 入口：原生 `mimo acp`。0.1.15 的 initialize 报出 `OpenCode` 身份与
    /// `opencode-login` 授权方式（OpenCode 派生），选模型前要核对实际选用的型号，
    /// 避免按默认模型产生意外计费。
    fn acp(&self) -> super::AcpCapability {
        super::AcpCapability::unverified(
            "handshake",
            "2026-11-26 在 Windows 以 mimo 0.1.15 完成 initialize 握手（loadSession、resume/list/fork）；agentInfo 自报 OpenCode，默认模型选择待实测",
            super::AcpEntry {
                executable: "mimo",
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
        "@mimo-ai/cli"
    }
    /// No verified `--version` transcript exists yet; identity only accepts the
    /// documented command name with a self-named or bare semver response.
    fn version_identity(&self, basename: &str, output: &str) -> bool {
        (basename == "mimo" || basename.starts_with("mimo-"))
            && (output.contains("mimo")
                || semver::Version::parse(output.trim().trim_start_matches('v')).is_ok())
    }
    fn native_files(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
        known: bool,
    ) -> Vec<NativeFile> {
        // Managed editing stays user-level; the project `.mimocode` config is
        // only a resource location (MCP/agents), never a managed file here.
        let Some(root) = project_root(scope, project) else {
            return vec![];
        };
        match root {
            Some(_) => Vec::new(),
            None => {
                let dir = config_dir(home);
                let (settings, kind) = settings_file(&dir);
                vec![
                    file(
                        "settings",
                        settings,
                        kind,
                        known,
                        None,
                        false,
                    ),
                    file(
                        "tui",
                        dir.join("tui.json"),
                        FileKind::Json,
                        known,
                        Some("MiMo Code 终端界面配置"),
                        false,
                    ),
                ]
            }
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
        match role {
            "settings" => Ok(FileKind::Jsonc),
            "tui" => Ok(FileKind::Json),
            _ => Err("MiMo Code 不支持此原生文件角色".into()),
        }
    }
    fn portable_root_fields(&self, role: &str) -> &'static [&'static str] {
        if role == "settings" {
            &["model", "small_model", "default_agent", "provider", "agent", "mcp", "skills"]
        } else {
            &[]
        }
    }
    fn mcp_location(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Option<McpLocation> {
        let (path, kind) = match scope {
            Scope::Global => settings_file(&config_dir(home)),
            Scope::Project => (
                project?.join(".mimocode").join("mimocode.jsonc"),
                FileKind::Jsonc,
            ),
        };
        Some(McpLocation {
            path,
            kind,
            root: "mcp",
            child: None,
        })
    }
    fn mcp_document(
        &self,
        definition: &McpDefinition,
        enabled: bool,
        existing: Option<&Value>,
    ) -> Result<Option<Value>, String> {
        // Shapes pinned by config/mcp.ts: Local{type:"local",command[],
        // environment,enabled,timeout} / Remote{type:"remote",url,headers,
        // oauth,enabled,timeout}.
        let mut map = match definition.transport {
            McpTransport::Stdio => {
                let (command, args) = mcp::stdio_command(&definition.command, &definition.args);
                let mut map = mcp::stdio_doc_with_env(definition, existing, "environment");
                map.remove("args");
                let command: Vec<String> =
                    std::iter::once(command).chain(args).collect::<Vec<_>>();
                #[cfg(windows)]
                let command = windows_batch_command(command);
                map.insert("command".into(), json!(command));
                map.insert("type".into(), json!("local"));
                map
            }
            McpTransport::Http | McpTransport::Sse => {
                let mut map = mcp::http_doc(definition, existing, "headers");
                map.insert("type".into(), json!("remote"));
                map
            }
        };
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
            Scope::Project => project?.join(".mimocode").join("skills"),
        })
    }
    fn connection_policy(&self, scope: Scope) -> crate::native::adapter::ConnectionPolicy {
        crate::native::adapter::ConnectionPolicy {
            api_key: if scope == Scope::Project {
                crate::native::adapter::api_key_scope_denied(
                    "MiMo Code 项目共享配置不能写入明文密钥；请使用用户级配置",
                )
            } else {
                crate::native::adapter::api_key_writable()
            },
            provider_address: crate::native::adapter::address_configurable(),
            projection: "provider_models",
        }
    }
    fn connection_documents(
        &self,
        connection: &Connection,
        scope: Scope,
    ) -> Result<BTreeMap<String, Value>, String> {
        if scope == Scope::Project {
            return Err("MiMo Code 连接只在用户级 mimocode.jsonc 管理".into());
        }
        let npm = match connection.interface_format.as_str() {
            "openai_completions" => "@ai-sdk/openai-compatible",
            "openai_responses" => "@ai-sdk/openai",
            "anthropic_messages" => "@ai-sdk/anthropic",
            _ => return Err("MiMo Code 不支持所选接口格式".into()),
        };
        let provider = connection.provider_id.as_str();
        let model = connection.model.as_str();
        let mut settings = json!({});
        set_json(&mut settings, &["model"], json!(format!("{provider}/{model}")));
        set_json(&mut settings, &["provider", provider, "npm"], json!(npm));
        set_json(&mut settings, &["provider", provider, "name"], json!(provider));
        set_json(
            &mut settings,
            &["provider", provider, "options", "baseURL"],
            json!(connection.base_url),
        );
        set_json(
            &mut settings,
            &["provider", provider, "models", model, "name"],
            json!(model),
        );
        // apiKey never enters the draft: the secret channel writes the literal
        // at apply time (the fork has no {env:NAME} reference syntax).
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
            return Err("MiMo Code 项目共享配置不能写入明文密钥；请使用用户级配置".into());
        }
        secrets.put(
            "settings",
            &[
                "provider",
                &connection.provider_id,
                "options",
                "apiKey",
            ],
            read_secret(id, credentials)?,
        );
        Ok(())
    }
    fn has_native_secret(&self, role: &str, root: &Value) -> bool {
        role == "settings"
            && root
                .get("provider")
                .and_then(Value::as_object)
                .is_some_and(|providers| {
                    providers.values().any(|item| {
                        item.get("options")
                            .and_then(|options| options.get("apiKey"))
                            .and_then(Value::as_str)
                            .is_some_and(|key| !key.is_empty())
                    })
                })
    }
    fn inspect_values(
        &self,
        settings: &Value,
        _: &Value,
        _: &Value,
    ) -> InspectionFields {
        let mut provider = None;
        let mut model = None;
        if let Some(full) = settings.get("model").and_then(Value::as_str) {
            if let Some((id, name)) = full.split_once('/') {
                provider = Some(id.into());
                model = Some(name.into());
            }
        }
        if provider.is_none() {
            provider = settings
                .get("provider")
                .and_then(Value::as_object)
                .and_then(|items| items.keys().next())
                .cloned();
        }
        let entry = provider
            .as_ref()
            .and_then(|id| settings.get("provider").and_then(|value| value.get(id)));
        let base = entry
            .and_then(|value| value.get("options"))
            .and_then(|value| value.get("baseURL"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let wire = entry
            .and_then(|value| value.get("npm"))
            .and_then(Value::as_str)
            .and_then(crate::native::intake::api_format);
        if model.is_none() {
            model = entry
                .and_then(|value| value.get("models"))
                .and_then(Value::as_object)
                .and_then(|items| items.keys().next())
                .cloned();
        }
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
        let parsed = format::parse(FileKind::Jsonc, &text)?;
        // The active provider is the one the `model` reference points at.
        let active = parsed
            .get("model")
            .and_then(Value::as_str)
            .and_then(|value| value.split_once('/').map(|(head, _)| head.to_owned()));
        if let Some(providers) = parsed.get("provider").and_then(Value::as_object) {
            for (name, entry) in providers {
                let Some(key) = entry
                    .get("options")
                    .and_then(|options| options.get("apiKey"))
                    .and_then(Value::as_str)
                    .filter(|key| !key.is_empty())
                else {
                    continue;
                };
                if active.as_deref() != Some(name.as_str()) || found.connection.is_none() {
                    return Err(format!(
                        "provider.{name}.options.apiKey 含字面密钥，但不是当前默认连接；请先选定该供应商与模型，原文件未更改"
                    ));
                }
                if key.len() > 16_384 {
                    return Err("原生 API 密钥为空或过长；原文件未更改".into());
                }
                let id = format!("connection-{}", uuid::Uuid::new_v4());
                // The fork has no {env:NAME} syntax, so the literal is removed
                // from the file and re-applied from the credential store.
                let replaced = format::set_path(
                    FileKind::Jsonc,
                    &text,
                    &[
                        "provider".into(),
                        name.clone(),
                        "options".into(),
                        "apiKey".into(),
                    ],
                    None,
                )?;
                files.insert("settings".into(), replaced);
                found.connection.as_mut().unwrap().secret_ref = Some(id.clone());
                pending.push((id, key.to_owned()));
            }
        }
        Ok(())
    }
    /// The fork reads provider keys from the config file (or native
    /// provider-specific env lists / auth store), never from a synthetic
    /// CLIORA_* variable; the default name would promise a channel it ignores.
    fn auth_env_name(&self, connection: &Connection) -> Option<String> {
        connection
            .auth_env_var
            .clone()
            .filter(|name| crate::native::profile::valid_env_name(name))
    }
    fn session_env_markers(&self) -> &'static [&'static str] {
        SESSION_ENV_MARKERS
    }
    fn launch_args(
        &self,
        session: Option<&str>,
        mode: LaunchMode,
    ) -> Result<Vec<String>, String> {
        let mut args = Vec::new();
        if let Some(id) = session {
            args.extend(["--session".into(), id.into()]);
        }
        if matches!(mode, LaunchMode::Yolo) {
            args.push("--yolo".into());
        }
        Ok(args)
    }
    fn history_sources(
        &self,
        home: &Path,
    ) -> Result<Vec<crate::history::HistorySource>, String> {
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
            reason: "会话内 agent_id 只记归属不跳转；parent_id 直接子会话可打开，用量并入父会话且只计一次",
        })
    }
    fn history_resume_version_supported(&self, version: &str) -> bool {
        // Schema evidence covers 0.1.x; allow ordinary minor movement inside 0.
        semver::Version::parse(version.trim().trim_start_matches('v'))
            .is_ok_and(|version| version.major == 0)
    }
    fn install_guidance(&self) -> (&'static str, &'static str) {
        (
            "https://www.npmjs.com/package/@mimo-ai/cli",
            "MiMo Code 通过官方 npm 包 @mimo-ai/cli 或官方脚本安装；密钥型自定义供应商经用户级 mimocode.jsonc 接入。",
        )
    }
    fn install_command(&self) -> Option<String> {
        self.npm_install_command()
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
                reason: "已确认 CLI 身份，可编辑用户级 mimocode.jsonc（JSONC）与 tui.json",
            },
            launch: Facet {
                state: "available",
                reason: "以所选工作目录在外部终端启动 mimo；--yolo 即 --dangerously-skip-permissions",
            },
            resume: Facet {
                state: "available",
                reason: "可用原生会话 ID 以 --session 在外部终端恢复；与 headless mimo run -c/--session/--fork 同一契约",
            },
            resources: Facet {
                state: "available",
                reason: "MCP（mimocode.jsonc mcp 键 Local/Remote 形状）、Skills（项目 .mimocode/skills 与个人 ~/.config/mimocode/skills）、Agents（config agent 键与 {agent,agents}/**/*.md）、Plugins（config plugin 键与 {plugin,plugins}/*.ts|js 自动发现）由原生路径提供",
            },
            history: Facet {
                state: "available",
                reason: "只读索引数据根 mimocode.db（session/message/part），逐消息 tokens 分项与 agent_id/parent_id 子代理归属",
            },
            login: None,
            management: ManagementCapabilities {
                accounts: false,
                mcp: true,
                skills: true,
                agents: true,
                plugins: true,
                project_plugins: true,
                rules: RuleSupport::bare(false, false),
                memory: self.published_memory(),
                memory_reason: "",
            },
        }
    }
}

