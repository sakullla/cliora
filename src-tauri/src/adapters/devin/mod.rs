//! Devin CLI (Cognition, `devin`) adapter.
//!
//! Registered default-off through the non-enumerated stable id `devin`.
//! Delivered dimensions and their evidence (local install 3000.11.3, official
//! docs + `--help` transcripts + structure-only inspection of the real config
//! layout and transcripts on this machine):
//!
//! * **Paths**: config root `%APPDATA%\devin` (`dirs::config_dir()`; the CLI
//!   resolves the known-folder path and ignores `APPDATA` env overrides, so no
//!   env override is honored here either). Project config lives in
//!   `.devin/config.json`.
//! * **Configuration**: global `config.json` is JSONC-content under a `.json`
//!   name (verified keys: `version`, `devin{org_id}`, `shell`, `theme_mode`,
//!   `agent{model,preferred_family_models}`; `permissions`/`sandbox`/`proxy`/
//!   `subagents_enabled` are documented keys absent from the inspected file).
//!   The project `.devin/config.json` plays the secondary role only.
//! * **Launch/resume** (`devin --help`): interactive `devin`; `-c/--continue`
//!   the most recent conversation, `-r/--resume <SESSION_ID>` a specific one;
//!   `--permission-mode dangerous` auto-approves all tools and is mapped to
//!   the shared Yolo launch mode.
//! * **MCP** (`devin mcp add --scope user …` probe, isolated native state
//!   restored afterwards): `%APPDATA%\devin\mcp_config.json` with a top-level
//!   `mcpServers` map since v3000.3 (migrated out of config.json). Stdio
//!   entries are `{command, args[], env{}, transport:"stdio"}`, HTTP entries
//!   `{url, headers{}, transport:"http"|"sse"}`; `devin mcp disable` writes
//!   `"disabled": true` in place. Project scope mirrors
//!   `.devin/mcp_config.json` (plus a gitignored `.local` variant that stays
//!   with the product).
//! * **History**: read-only index of the ATIF-v1.7 transcripts under
//!   `cli/transcripts/<slug>.json` (see `history`); the slug is the session id
//!   `--resume` accepts. The transcript has no cwd; `cli/sessions.db`
//!   `sessions.working_directory` supplies it (those two columns only).
//! * **Usage**: delivered (devin-usage 2026-10-08). Each agent step's
//!   `metrics{prompt_tokens, completion_tokens, cached_tokens}` becomes one
//!   inclusive-bucket usage event — `prompt_tokens` is the full step context
//!   and includes `cached_tokens` (verified against all 8 real local
//!   transcripts: step N+1's cached equals step N's prompt and Σ per session
//!   matches `final_metrics` exactly); `metrics.extra
//!   .cache_creation_input_tokens` (3/8 files) maps to `cache_write`.
//! * **Skills** (docs.devin.ai CLI skills overview): global
//!   `%APPDATA%\devin\skills/<name>/SKILL.md` (`~/.config/devin/skills` off
//!   Windows) and project `.devin/skills/<name>/SKILL.md`. The CLI also reads
//!   `.agents/skills`, `.windsurf/skills`, `~/.agents/skills`, and
//!   `~/.codeium/<channel>/skills`; those stay with the product. Only the two
//!   brand roots are managed here.
//! * **Credentials**: `credentials.toml` is the product-owned credential store
//!   and is NEVER read or written; no managed credential port, no accounts
//!   port, and no credential file appears in `native_files`.
//! * **Agents/Plugins/Rules** (delivered 2026-10-24, see `agents` and
//!   `plugins`): official docs fetched raw with curl on 2026-10-24
//!   (`cli/extensibility/plugins/overview.md`, `cli/subagents.md`,
//!   `cli/extensibility/rules.md`) plus local 3000.11.205 probes — the plugin
//!   system shipped in v2026.7.16 (changelog) and custom subagent profiles in
//!   v2026.3.20-2, both predating the 3000.11.3 field check whose empty probe
//!   directories led to the old "no plugin system / no directory contract"
//!   verdict. Agents: `%APPDATA%\devin\agents` + `.devin\agents` Markdown
//!   profiles (`devin doctor` loaded a probe profile locally). Plugins:
//!   user-level only, ledger `%APPDATA%\devin\cli\plugins\lock.json` +
//!   `devin plugins install/update/remove` commands. Rules: only `AGENTS.md`
//!   is managed (one file per scope, loaded alongside project rules and
//!   treated identically to the other four documented file names); the
//!   `.devin/rules/*.md` triggered-rule catalog, `global_rules.md`, home-level
//!   `~/.devin` files and external-tool rule imports stay with the product.

pub(crate) mod agents;
pub(crate) mod history;
pub(crate) mod memory;
pub(crate) mod plugins;

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::{
    file, project_root, AdapterDescriptor, CliAdapter, Facet, InspectionFields, LaunchMode,
    ManagementCapabilities,
};
use crate::credentials::CredentialStore;
use crate::native::adapter::{NativeFile, Scope};
use crate::native::apply::NativeSecrets;
use crate::native::format::FileKind;
use crate::native::profile::{Connection, RegisteredProfile};
use crate::resources::mcp::{self, McpDefinition, McpTransport};

pub struct Devin;

/// Devin keeps its config under the OS config directory (`%APPDATA%\devin` on
/// Windows); tests with a synthetic home fall back to the conventional layout.
/// The native binary resolves the known-folder path itself and ignores
/// `APPDATA` overrides, so no env override is honored for the real home.
pub(crate) fn config_root(home: &Path) -> PathBuf {
    if dirs::home_dir().as_deref() == Some(home) {
        if let Some(dir) = dirs::config_dir() {
            return dir.join("devin");
        }
    }
    home.join(if cfg!(windows) {
        "AppData/Roaming/devin"
    } else {
        ".config/devin"
    })
}

impl CliAdapter for Devin {
    fn remote_resource_layout(&self) -> super::RemoteResourceLayout {
        super::RemoteResourceLayout { mcp: Some(super::RemoteMcpLayout { relative: ".devin/mcp_config.json", format: "json", table: "mcpServers", nested: false }), skill_root: Some(".config/devin/skills"), agent_root: Some(".devin/agents"), agent_extension: Some("md") }
    }
    fn remote_resource_anchor_for(&self, os: super::RemoteOs) -> super::RemotePathAnchor {
        if os.is_windows() {
            super::RemotePathAnchor::AppData
        } else {
            super::RemotePathAnchor::Home
        }
    }
    fn remote_resource_layout_for(&self, os: super::RemoteOs) -> super::RemoteResourceLayout {
        match os {
            super::RemoteOs::Windows => super::RemoteResourceLayout {
                mcp: Some(super::RemoteMcpLayout {
                    relative: "devin/mcp_config.json",
                    format: "json",
                    table: "mcpServers",
                    nested: false,
                }),
                skill_root: Some("devin/skills"),
                agent_root: Some("devin/agents"),
                agent_extension: Some("md"),
            },
            super::RemoteOs::MacOs => super::RemoteResourceLayout {
                mcp: Some(super::RemoteMcpLayout {
                    relative: "Library/Application Support/devin/mcp_config.json",
                    format: "json",
                    table: "mcpServers",
                    nested: false,
                }),
                skill_root: Some("Library/Application Support/devin/skills"),
                agent_root: Some("Library/Application Support/devin/agents"),
                agent_extension: Some("md"),
            },
            super::RemoteOs::Linux => self.remote_resource_layout(),
        }
    }
    fn remote_extra_path_dirs(&self, os: super::RemoteOs) -> Vec<String> {
        if os.is_windows() {
            vec!["$LOCALAPPDATA/devin/cli/bin".into()]
        } else {
            Vec::new()
        }
    }

    fn memory(&self) -> Option<&dyn super::memory::MemoryAdapter> {
        Some(self)
    }
    fn agents(&self) -> Option<&dyn super::agents::AgentAdapter> {
        Some(self)
    }
    fn plugins(&self) -> Option<&dyn super::plugins::PluginAdapter> {
        Some(self)
    }
    fn id(&self) -> &'static str {
        "devin"
    }
    fn name(&self) -> &'static str {
        "Devin"
    }
    fn command(&self) -> &'static str {
        "devin"
    }
    /// ACP 入口：原生 `devin acp`。`devin acp --cloud` 是把同一协议中继到
    /// Devin 云端的另一种形态，需要账号，默认不使用。
    fn acp(&self) -> super::AcpCapability {
        super::AcpCapability::unverified(
            "handshake",
            "2026-11-26 在 Windows 以 devin 3000.12.57 完成 initialize 握手（agentInfo Devin Agent、loadSession、auth devin-browser）；真实对话待验证",
            super::AcpEntry {
                executable: "devin",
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
        ""
    }
    fn latest_version_url(&self) -> Option<String> {
        // Official setup.sh / setup.ps1 use this promoted public channel.
        Some("https://static.devin.ai/cli/current/manifest.json".into())
    }
    /// No verified `--version` transcript exists yet; identity only accepts the
    /// documented command name with a self-named or bare semver response.
    fn version_identity(&self, basename: &str, output: &str) -> bool {
        (basename == "devin" || basename.starts_with("devin-"))
            && (output.contains("devin")
                || semver::Version::parse(output.trim().trim_start_matches('v')).is_ok())
    }
    /// Self-updating standalone installer; no npm shim resolves this CLI.
    fn extra_binary_candidates(&self, home: &Path) -> Vec<PathBuf> {
        if cfg!(windows) {
            vec![home.join("AppData/Local/devin/cli/bin/devin.exe")]
        } else {
            Vec::new()
        }
    }
    fn native_binary_directories(&self, home: &Path) -> Vec<PathBuf> {
        if cfg!(windows) {
            vec![home.join("AppData/Local/devin/cli/bin")]
        } else {
            vec![home.join(".local/bin")]
        }
    }
    fn recognizes_native_install_path(&self, path: &Path) -> bool {
        let name = path.file_name().and_then(|name| name.to_str()).unwrap_or("");
        let devin = name.eq_ignore_ascii_case("devin") || name.eq_ignore_ascii_case("devin.exe");
        devin && path.parent().is_some_and(|parent| parent.ends_with("devin/cli/bin") || parent.ends_with(".local/bin"))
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
        match root {
            // Secondary role only: the project file keeps workspace-local
            // preferences; MCP has its own project file via mcp_location.
            Some(root) => vec![file(
                "settings",
                root.join(".devin").join("config.json"),
                FileKind::Jsonc,
                known,
                Some("Devin 项目级配置（JSONC，次要角色）；credentials.toml 为产品凭据存储，绝不读写"),
                false,
            )],
            None => vec![file(
                "settings",
                config_root(home).join("config.json"),
                FileKind::Jsonc,
                known,
                Some("Devin CLI 全局配置（JSONC 内容，.json 名）；credentials.toml 为产品凭据存储，绝不读写"),
                false,
            )],
        }
    }
    fn interface_formats(&self) -> &'static [&'static str] {
        &[]
    }
    fn file_kind(&self, role: &str) -> Result<FileKind, String> {
        if role == "settings" {
            Ok(FileKind::Jsonc)
        } else {
            Err("Devin 不支持此原生配置文件角色".into())
        }
    }
    fn portable_root_fields(&self, role: &str) -> &'static [&'static str] {
        // `devin{org_id}` is account-scoped and `version` is a schema marker;
        // both stay out of portable data.
        if role == "settings" {
            &["agent", "permissions", "sandbox", "proxy", "subagents_enabled"]
        } else {
            &[]
        }
    }
    fn connection_policy(&self, _scope: Scope) -> crate::native::adapter::ConnectionPolicy {
        crate::native::adapter::ConnectionPolicy {
            api_key: crate::native::adapter::api_key_unsupported(
                "Devin 无托管连接通道：登录凭据由 credentials.toml 保管，Cliora 绝不读写",
            ),
            provider_address: crate::native::adapter::address_unsupported(
                "Devin 固定走官方服务，config.json 无文档化的供应商连接字段",
            ),
            projection: "single_connection",
        }
    }
    fn connection_documents(
        &self,
        _connection: &Connection,
        _scope: Scope,
    ) -> Result<std::collections::BTreeMap<String, Value>, String> {
        Err("Devin 无托管连接通道：登录凭据由 credentials.toml 保管，Cliora 绝不读写".into())
    }
    fn write_connection_secret(
        &self,
        _profile: &RegisteredProfile,
        _scope: Scope,
        _credentials: &dyn CredentialStore,
        _secrets: &mut NativeSecrets,
    ) -> Result<(), String> {
        Err("Devin 凭据由 credentials.toml 保管，Cliora 绝不读写".into())
    }
    fn has_native_secret(&self, _role: &str, _root: &Value) -> bool {
        false
    }
    fn inspect_values(
        &self,
        settings: &Value,
        _local_settings: &Value,
        _models: &Value,
    ) -> InspectionFields {
        // Verified shape: agent.model names the selected model family variant.
        InspectionFields {
            model: settings
                .get("agent")
                .and_then(|agent| agent.get("model"))
                .and_then(Value::as_str)
                .filter(|model| !model.is_empty())
                .map(str::to_owned),
            ..InspectionFields::default()
        }
    }
    fn launch_args(
        &self,
        session: Option<&str>,
        mode: LaunchMode,
    ) -> Result<Vec<String>, String> {
        let mut args = Vec::new();
        if let Some(id) = session {
            args.extend(["--resume".into(), id.into()]);
        }
        if matches!(mode, LaunchMode::Yolo) {
            // `--permission-mode dangerous` auto-approves all tools
            // (devin --help, five documented modes).
            args.push("--permission-mode".into());
            args.push("dangerous".into());
        }
        Ok(args)
    }
    fn node_required_when_missing(&self) -> bool {
        // The official installer ships a standalone self-updating binary.
        false
    }
    fn supports_mcp(&self) -> bool {
        true
    }
    fn mcp_location(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Option<super::McpLocation> {
        let path = match scope {
            Scope::Global => config_root(home).join("mcp_config.json"),
            // Project scope; the gitignored `.local` variant stays with the
            // product (`devin mcp add --scope local`).
            Scope::Project => project?.join(".devin").join("mcp_config.json"),
        };
        Some(super::McpLocation {
            path,
            kind: FileKind::Json,
            root: "mcpServers",
            child: None,
        })
    }
    fn mcp_document(
        &self,
        definition: &McpDefinition,
        enabled: bool,
        existing: Option<&Value>,
    ) -> Result<Option<Value>, String> {
        // Shapes pinned by `devin mcp add/disable` output on 3000.11.3:
        // stdio {command, args[], env{}, transport:"stdio"},
        // remote {url, headers{}, transport:"http"}, disabled in place via
        // `"disabled": true` (devin mcp enable removes the flag again).
        let mut map = match definition.transport {
            McpTransport::Stdio => {
                let mut map = mcp::stdio_doc(definition, existing);
                map.insert("transport".into(), json!("stdio"));
                map
            }
            McpTransport::Http | McpTransport::Sse => {
                let mut map = mcp::http_doc(definition, existing, "headers");
                map.insert("transport".into(), json!("http"));
                map
            }
        };
        if enabled {
            map.remove("disabled");
        } else {
            map.insert("disabled".into(), json!(true));
        }
        Ok(Some(Value::Object(map)))
    }
    fn mcp_disabled_description(&self) -> Option<&'static str> {
        Some("停用会按 devin mcp disable 写入 disabled 标记，Cliora 中的定义仍保留")
    }
    fn supports_skills(&self) -> bool {
        true
    }
    fn skill_root(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Option<PathBuf> {
        Some(match scope {
            // Official global root: %APPDATA%\devin\skills, or
            // ~/.config/devin/skills when the home is not the real profile.
            Scope::Global => config_root(home).join("skills"),
            Scope::Project => project?.join(".devin").join("skills"),
        })
    }
    /// Thin rules delivery: only the recommended `AGENTS.md` single file per
    /// scope (rules.md Supported File Names, lines 102-111: AGENTS.md
    /// Recommended, AGENTS.local.md, AGENT.md, .windsurfrules, CLAUDE.md —
    /// "All of these are treated identically", line 111). Global rules work
    /// alongside project rules ("both are loaded and active at the same
    /// time", line 67), so editing AGENTS.md always applies; the `.devin/`
    /// preferred-directory triggered-rule catalog (`.devin/rules/*.md`,
    /// `.devin/global_rules.md`, lines 127-134 — precedence over `.windsurf/`
    /// covers only those two trees), home-level `~/.devin` rules (line 134)
    /// and external-tool rule imports (line 167; `read_config_from` has only
    /// the four keys agents_standard/cursor/windsurf/claude, lines 200-209)
    /// stay with the CLI and are not managed here.
    fn rule_path(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Option<PathBuf> {
        Some(match scope {
            Scope::Global => config_root(home).join("AGENTS.md"),
            Scope::Project => project?.join("AGENTS.md"),
        })
    }
    fn remote_rule_relative(&self, scope: Scope) -> Option<String> {
        // Default POSIX remote layout.
        crate::adapters::remote_rule_file(Some(".config/devin/AGENTS.md"), Some("AGENTS.md"), scope)
    }
    fn remote_rule_relative_for(&self, scope: Scope, os: super::RemoteOs) -> Option<String> {
        match (scope, os) {
            (Scope::Global, super::RemoteOs::Windows) => Some("devin/AGENTS.md".into()),
            (Scope::Global, super::RemoteOs::MacOs) => Some("Library/Application Support/devin/AGENTS.md".into()),
            _ => self.remote_rule_relative(scope),
        }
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
    // source=agent is an assistant step, not a child session. parentId,
    // delegationDepth and agentPreset are not links either.
    fn history_association(&self) -> Option<Facet> {
        Some(Facet {
            state: "unavailable",
            reason: crate::adapters::HISTORY_ASSOCIATION_UNAVAILABLE_REASON,
        })
    }
    fn history_resume_version_supported(&self, version: &str) -> bool {
        // Transcript/CLI evidence covers 3000.x; allow ordinary movement inside
        // the 3000 major line only.
        semver::Version::parse(version.trim().trim_start_matches('v'))
            .is_ok_and(|version| version.major == 3000)
    }
    fn install_guidance(&self) -> (&'static str, &'static str) {
        (
            "https://devin.ai",
            "Windows：irm https://cli.devin.ai/install.ps1 | iex，安装到 %LOCALAPPDATA%\\devin\\cli\\bin。macOS/Linux 使用 https://cli.devin.ai/install.sh，命令放在 ~/.local/bin。已安装后重新执行同一安装命令。登录由 devin auth login 原生完成，Cliora 不接管凭据。",
        )
    }
    fn install_command(&self) -> Option<String> {
        self.native_install_command()
    }
    fn remote_native_install_command_for(&self, os: super::RemoteOs) -> Option<String> {
        Some(
            if os.is_windows() {
                "irm https://cli.devin.ai/install.ps1 | iex"
            } else {
                "curl -fsSL https://cli.devin.ai/install.sh | bash"
            }
            .into(),
        )
    }
    fn native_install_command(&self) -> Option<String> {
        self.remote_native_install_command_for(super::RemoteOs::current())
    }
    fn upgrade_command(&self, source: &str) -> Option<String> {
        (source == "native").then(|| self.native_install_command()).flatten()
    }
    fn descriptor(&self) -> AdapterDescriptor {
        AdapterDescriptor {
            remote: self.remote_capabilities(),
            secret_mcp: self.secret_mcp_capability(),
            acp: self.acp(),
            id: self.id(),
            configuration: None,
            name: self.name(),
            interface_formats: self.interface_formats(),
            project_model_override: false,
            yolo_available: true,
            launch_form: self.launch_form(),
            native_config: Facet {
                state: "available",
                reason: "已确认 CLI 身份，可编辑用户级 config.json（JSONC 内容）；项目 .devin/config.json 为次要角色",
            },
            launch: Facet {
                state: "available",
                reason: "以所选工作目录在外部终端启动 devin；Yolo 即 --permission-mode dangerous（自动批准全部工具）",
            },
            resume: Facet {
                state: "available",
                reason: "可用原生会话 slug 以 --resume <id> 恢复（-c 继续最近会话）；工作目录来自 cli/sessions.db 的 working_directory",
            },
            resources: Facet {
                state: "available",
                reason: "MCP 由 %APPDATA%/devin/mcp_config.json（mcpServers，stdio/http + disabled 标记）提供；Skills 写入 %APPDATA%/devin/skills 与项目 .devin/skills（SKILL.md）；Agents 交付 .devin/agents 与 %APPDATA%/devin/agents 的 Markdown subagent profile（config.json 为 JSONC 内容且无内联定义，不参与解析）；插件交付 %APPDATA%/devin/cli/plugins 账本 + devin plugins 命令族（仅用户级）。.agents/skills、.windsurf/skills、~/.agents/skills 与 ~/.codeium/<channel>/skills 由 CLI 另读，不在此代管",
            },
            history: Facet {
                state: "available",
                reason: "只读索引 cli/transcripts ATIF-v1.7 transcript（会话身份/模型/消息/时间）；工作目录只读 sessions.working_directory，消息与凭据不读；用量已交付：逐 agent step metrics{prompt_tokens(含 cached_tokens),completion_tokens,cached_tokens} 按含缓存口径入账，extra.cache_creation_input_tokens 计 cache_write，8 个本机真实 transcript 与 final_metrics 总计逐一对账一致",
            },
            login: None,
            management: ManagementCapabilities {
                accounts: false,
                mcp: true,
                skills: true,
                agents: true,
                plugins: true,
                // devin plugins install only writes the user-level personal
                // manifest (overview.md 148-151); no project plugin surface.
                project_plugins: false,
                rules: self.rule_support(),
                memory: self.published_memory(),
                memory_reason: "",
            },
        }
    }
}

