//! Cline CLI (`cline`) adapter.
//!
//! Registered default-off through the non-enumerated stable id `cline`.
//! Delivered dimensions cite the official source at cline/cline@main
//! (2026-10-07) per 02-technical-solution ADR-2 ([src]); the CLI itself is
//! not installed locally, so shapes that the source summary did not pin are
//! treated conservatively (parsed read-only, unknown fields preserved,
//! never guessed).
//!
//! * **Paths**: config root `~/.cline` (`CLINE_DIR` may relocate it), data
//!   root `~/.cline/data` (`CLINE_DATA_DIR`). Managed editing stays
//!   user-level `global-settings.json`; the project `.cline` mirror is not
//!   verified and stays with the product.
//! * **Credentials** (`data/settings/providers.json`): the source confirms
//!   account keys are stored in PLAINTEXT there. The file never enters the
//!   managed surface, no credential port exists, and token/apiKey values
//!   must never reach any IPC, log or test output. Login state is owned by
//!   the product keychain + providers.json; Cliora neither adopts, copies
//!   nor echoes it.
//! * **Launch/resume**: `cline` interactive; `cline --id <session-id>`
//!   resumes a native session. No verified skip-permissions flag exists, so
//!   yolo stays unavailable.
//! * **MCP** ([src] pinned the top-level `mcpServers` object of
//!   `cline_mcp_settings.json` only): entries are parsed conservatively
//!   (stdio `command/args/env`, remote `url/headers`); unknown entry shapes
//!   and unknown fields of known entries are preserved read-only. No
//!   per-entry enabled/disabled key is verified, so disabling removes the
//!   native entry while the Cliora definition survives.
//! * **Skills**: brand root `~/.cline/skills` plus the open-standard
//!   project `.agents/skills` directory the CLI also reads.
//! * **History** (see `history`): `~/.cline/data/sessions/<id>/` with the
//!   zod-v1 manifest `<id>.json`, the array file `<id>.messages.json`
//!   (`StoredMessageWithMetadata[]`, per-message optional
//!   `metrics{inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens,
//!   cost}` where input EXCLUDES cache), `<id>.compaction.json`, and
//!   subagent/team stems `<agentId>__<teamTaskId>.*` in the same directory;
//!   the session index is the SQLite `~/.cline/data/db/sessions.db`
//!   (`sessions` table with `metadata_json` usage aggregates).
//! * **Agents/plugins/official quota**: no verified contract, absent by
//!   design.

mod acp;
pub mod history;
pub(crate) mod memory;

use std::env;
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::{
    file, AdapterDescriptor, CliAdapter, Facet, InspectionFields, LaunchMode, ManagementCapabilities,
    McpLocation, RuleSupport,
};
use crate::native::adapter::{NativeFile, Scope};
use crate::native::apply::NativeSecrets;
use crate::native::format::FileKind;
use crate::native::profile::{Connection, RegisteredProfile};
use crate::resources::mcp::{self, McpDefinition, McpTransport};

pub struct Cline;

/// Config root: `~/.cline`, relocated by `CLINE_DIR`. Only the real user home
/// honors the override so tests with an isolated home cannot redirect reads.
pub(crate) fn config_dir(home: &Path) -> PathBuf {
    crate::accounts::selection::config_root("cline", || {
        if dirs::home_dir().as_deref() == Some(home) {
            if let Some(root) = env::var_os("CLINE_DIR") {
                let path = PathBuf::from(root);
                if path.is_absolute() {
                    return path;
                }
            }
        }
        home.join(".cline")
    })
}

/// Data root: `~/.cline/data`, relocated by `CLINE_DATA_DIR` (same
/// real-home-only rule).
pub(crate) fn data_root(home: &Path) -> PathBuf {
    crate::accounts::selection::history_root("cline", || {
        if dirs::home_dir().as_deref() == Some(home) {
            if let Some(root) = env::var_os("CLINE_DATA_DIR") {
                let path = PathBuf::from(root);
                if path.is_absolute() {
                    return path;
                }
            }
        }
        home.join(".cline").join("data")
    })
}

/// The SQLite session index of the data root.
pub(crate) fn sessions_db(home: &Path) -> PathBuf {
    data_root(home).join("db").join("sessions.db")
}

impl CliAdapter for Cline {
    fn remote_resource_layout(&self) -> super::RemoteResourceLayout {
        super::RemoteResourceLayout { skill_root: Some(".cline/skills"), ..Default::default() }
    }
    fn memory(&self) -> Option<&dyn super::memory::MemoryAdapter> {
        Some(self)
    }
    fn id(&self) -> &'static str {
        "cline"
    }
    fn name(&self) -> &'static str {
        "Cline"
    }
    fn command(&self) -> &'static str {
        "cline"
    }
    /// ACP 入口：原生 `cline --acp`。
    fn acp(&self) -> super::AcpCapability {
        super::AcpCapability::unverified(
            "documented",
            "已核对 2026-11-26 ACP 注册表 cline@3.0.75 的 --acp 启动参数；本机未安装 CLI，握手与真实对话待验证",
            super::AcpEntry {
                executable: "cline",
                args: &["--acp"],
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
        "cline"
    }
    fn supports_mcp(&self) -> bool {
        true
    }
    fn supports_skills(&self) -> bool {
        true
    }
    /// No verified `--version` transcript exists yet; identity only accepts the
    /// documented command name with a self-named or bare semver response.
    fn version_identity(&self, basename: &str, output: &str) -> bool {
        (basename == "cline" || basename.starts_with("cline-"))
            && (output.contains("cline")
                || semver::Version::parse(output.trim().trim_start_matches('v')).is_ok())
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
        vec![file(
            "settings",
            config_dir(home).join("global-settings.json"),
            FileKind::Json,
            known,
            Some("Cline 全局设置；providers.json 含明文密钥，绝不进入管理面；项目 .cline 未核验不接管"),
            false,
        )]
    }
    fn interface_formats(&self) -> &'static [&'static str] {
        &[]
    }
    fn file_kind(&self, role: &str) -> Result<FileKind, String> {
        if role == "settings" {
            Ok(FileKind::Json)
        } else {
            Err("Cline 不支持此原生文件角色".into())
        }
    }
    fn mcp_location(
        &self,
        scope: Scope,
        home: &Path,
        _project: Option<&Path>,
    ) -> Option<McpLocation> {
        // [src] pins the global file and its top-level mcpServers key; a
        // project-level MCP file is not verified and stays undelivered.
        if scope != Scope::Global {
            return None;
        }
        Some(McpLocation {
            path: config_dir(home).join("cline_mcp_settings.json"),
            kind: FileKind::Json,
            root: "mcpServers",
            child: None,
        })
    }
    fn mcp_disabled_description(&self) -> Option<&'static str> {
        Some("停用会移除原生条目（条目内部停用键未取证），Cliora 中的定义仍保留")
    }
    fn mcp_document(
        &self,
        definition: &McpDefinition,
        enabled: bool,
        existing: Option<&Value>,
    ) -> Result<Option<Value>, String> {
        // Conservative shape: only the generic stdio command/args/env and
        // remote url/headers fields are written; unknown fields of an existing
        // entry (autoApprove/timeout/...) are preserved untouched. No enabled
        // or disabled key is invented, so disabling removes the entry.
        if !enabled {
            return Ok(None);
        }
        let map = match definition.transport {
            McpTransport::Stdio => mcp::stdio_doc(definition, existing),
            McpTransport::Http | McpTransport::Sse => mcp::http_doc(definition, existing, "headers"),
        };
        Ok(Some(Value::Object(map)))
    }
    fn skill_root(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Option<PathBuf> {
        Some(match scope {
            // Brand root plus the open-standard .agents/skills the CLI reads.
            Scope::Global => config_dir(home).join("skills"),
            Scope::Project => project?.join(".agents").join("skills"),
        })
    }
    /// Cline has no verified env-var credential channel; the default synthetic
    /// name would promise a variable the CLI ignores.
    fn auth_env_name(&self, _connection: &Connection) -> Option<String> {
        None
    }
    fn connection_policy(&self, _scope: Scope) -> crate::native::adapter::ConnectionPolicy {
        crate::native::adapter::ConnectionPolicy {
            api_key: crate::native::adapter::api_key_unsupported(
                "Cline 密钥存于系统 keychain 与明文 providers.json，Cliora 绝不写入",
            ),
            provider_address: crate::native::adapter::address_unsupported(
                "Cline 连接与凭据由产品登录态（keychain 与 providers.json）保管，Cliora 不接管",
            ),
            projection: "single_connection",
        }
    }
    fn connection_documents(
        &self,
        _connection: &Connection,
        _scope: Scope,
    ) -> Result<std::collections::BTreeMap<String, Value>, String> {
        Err("Cline 连接与凭据由产品登录态（keychain 与 providers.json）保管，Cliora 不接管".into())
    }
    fn write_connection_secret(
        &self,
        _profile: &RegisteredProfile,
        _scope: Scope,
        _credentials: &dyn crate::credentials::CredentialStore,
        _secrets: &mut NativeSecrets,
    ) -> Result<(), String> {
        Err("Cline 密钥存于系统 keychain 与明文 providers.json，Cliora 绝不写入".into())
    }
    fn has_native_secret(&self, _role: &str, _root: &Value) -> bool {
        false
    }
    fn inspect_values(
        &self,
        _settings: &Value,
        _local_settings: &Value,
        _models: &Value,
    ) -> InspectionFields {
        // The global-settings.json field inventory is not pinned by source
        // evidence; nothing is inferred from unknown shapes.
        InspectionFields::default()
    }
    fn launch_args(
        &self,
        session: Option<&str>,
        mode: LaunchMode,
    ) -> Result<Vec<String>, String> {
        if matches!(mode, LaunchMode::Yolo) {
            return Err("Cline 未验证跳过权限旗标，仅支持普通启动".into());
        }
        let mut args = Vec::new();
        if let Some(id) = session {
            args.extend(["--id".into(), id.into()]);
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
            reason: "可从父会话打开子代理 messages 正文；没有原生请求 id 的用量按该文件路径分开归属",
        })
    }
    fn history_resume_version_supported(&self, version: &str) -> bool {
        // Schema evidence covers 3.0.x; allow ordinary movement inside 3.
        version.trim().trim_start_matches('v').starts_with("3.")
    }
    fn minimum_node_version(&self) -> Option<(u32, u32, u32)> {
        Some((22, 0, 0))
    }
    fn node_dependency_detail(&self) -> &'static str {
        "官方 npm 包 cline 3.0.x 要求 Node.js 22+"
    }
    fn install_guidance(&self) -> (&'static str, &'static str) {
        (
            "https://github.com/cline/cline",
            "Cline CLI 通过官方 npm 包 cline 安装（Node.js 22+）；MCP 与 Skills 由原生路径提供，providers.json 密钥不接管。",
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
            configuration: None,
            name: self.name(),
            interface_formats: self.interface_formats(),
            project_model_override: false,
            yolo_available: false,
            launch_form: self.launch_form(),
            native_config: Facet {
                state: "available",
                reason: "可编辑用户级 ~/.cline/global-settings.json；providers.json 含明文密钥，绝不进入管理面",
            },
            launch: Facet {
                state: "available",
                reason: "以所选工作目录在外部终端启动 cline；未验证跳过权限旗标，仅普通模式",
            },
            resume: Facet {
                state: "available",
                reason: "可用原生会话 ID 以 cline --id 在外部终端恢复；索引来自 sessions.db 与 sessions/<id>/ 清单",
            },
            resources: Facet {
                state: "available",
                reason: "MCP（cline_mcp_settings.json 顶层 mcpServers，条目内部形状保守解析、未知字段保留）、Skills（~/.cline/skills 与项目 .agents/skills 开放标准）由原生路径提供；自定义子代理无契约",
            },
            history: Facet {
                state: "available",
                reason: "只读索引 sessions/<id>/（zod v1 清单+messages.json 逐条 metrics+compaction+子代理 __ 词干）与 sessions.db 会话表；input 不含 cache，缓存读写显式分列",
            },
            login: None,
            management: ManagementCapabilities {
                accounts: false,
                mcp: true,
                skills: true,
                agents: false,
                plugins: false,
                project_plugins: false,
                rules: RuleSupport::bare(false, false),
                memory: self.published_memory(),
                memory_reason: "",
            },
        }
    }
}

