//! Cursor desktop editor, registered default-off.
//!
//! The stable id is `cursor` and the command is the editor `cursor`. This
//! adapter does not detect or fall back to `agent`. A selected project or
//! session directory is one positional path. A direct launch passes none.
//! Cancelling the preference does not delete local Cursor files.

mod acp;
mod agents;
pub(crate) mod memory;
mod history;
mod install;
mod plugins;
mod rules;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::{
    AdapterDescriptor, CliAdapter, Facet, InspectionFields, LaunchForm, LaunchMode,
    ManagementCapabilities, McpLocation, RuleFileSpec, RuleSupport, SkillObservation,
};
use crate::credentials::CredentialStore;
use crate::native::adapter::{NativeFile, Scope};
use crate::native::apply::NativeSecrets;
use crate::native::format::FileKind;
use crate::native::profile::{Connection, RegisteredProfile};
use crate::resources::mcp::{self, McpDefinition, McpTransport};

pub struct Cursor;

const CONNECTION_DENIED: &str = "Cursor 不提供供应商、请求地址、登录或模型连接";

impl CliAdapter for Cursor {
    fn remote_resource_layout(&self) -> super::RemoteResourceLayout {
        super::RemoteResourceLayout { mcp: Some(super::RemoteMcpLayout { relative: ".cursor/mcp.json", format: "json", table: "mcpServers", nested: false }), skill_root: Some(".cursor/skills"), agent_root: Some(".cursor/agents"), agent_extension: Some("md") }
    }

    fn memory(&self) -> Option<&dyn super::memory::MemoryAdapter> {
        Some(self)
    }
    fn id(&self) -> &'static str {
        "cursor"
    }
    fn name(&self) -> &'static str {
        "Cursor"
    }
    fn command(&self) -> &'static str {
        "cursor"
    }
    /// ACP 入口：Cursor CLI 的 `cursor-agent acp`。与本适配器的 `cursor`
    /// （桌面编辑器）不是同一个程序，探测时也不回退到 `agent`。
    fn acp(&self) -> super::AcpCapability {
        super::AcpCapability::unverified(
            "documented",
            "已核对 2026-11-26 ACP 注册表 cursor 2026.11.22 的平台分发（cursor-agent acp；Windows 为 cursor-agent.cmd）；本机未安装 CLI，握手与真实对话待验证",
            super::AcpEntry {
                executable: "cursor-agent",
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

    fn acp_user_question(&self, tool: &Value) -> bool {
        acp::is_user_question(tool)
    }

    fn acp_normalize_tool_call(&self, update: &Value) -> Option<super::AcpAdapterProjection> {
        acp::normalize_tool_call(update)
    }

    fn acp_extract_usage_meta(&self, update: &Value) -> Option<crate::acp::AcpUsageMeta> {
        acp::extract_usage_meta(update)
    }

    fn npm_package(&self) -> &'static str {
        ""
    }
    /// No verified `--version` contract. A desktop probe must use install
    /// evidence, and `agent` is a different product.
    fn version_identity(&self, _basename: &str, _output: &str) -> bool {
        false
    }
    fn native_installations(&self, _home: &Path) -> Vec<crate::native::adapter::Installation> {
        install::installations()
    }
    fn recognizes_native_install_path(&self, path: &Path) -> bool {
        path.file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case("Cursor.exe"))
            && install::installations()
                .iter()
                .any(|item| Path::new(&item.path) == path)
    }
    fn native_binary_directories(&self, _home: &Path) -> Vec<PathBuf> {
        install::installations()
            .into_iter()
            .filter_map(|item| PathBuf::from(item.path).parent().map(Path::to_path_buf))
            .collect()
    }
    fn supports_mcp(&self) -> bool {
        true
    }
    fn mcp_redacts_secrets(&self) -> bool {
        true
    }
    fn mcp_location(&self, scope: Scope, home: &Path, project: Option<&Path>) -> Option<McpLocation> {
        let path = match scope {
            Scope::Global => home.join(".cursor").join("mcp.json"),
            Scope::Project => project?.join(".cursor").join("mcp.json"),
        };
        Some(McpLocation {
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
        if !enabled {
            return Ok(None);
        }
        let document = match definition.transport {
            McpTransport::Stdio => mcp::stdio_doc(definition, existing),
            McpTransport::Http | McpTransport::Sse => mcp::http_doc(definition, existing, "headers"),
        };
        Ok(Some(Value::Object(document)))
    }
    fn mcp_disabled_description(&self) -> Option<&'static str> {
        Some("停用会从当前范围的 mcp.json 移除该条目；受保护的环境变量和请求头留在本机凭据库，再次启用时写回，不进入页面或资料库")
    }
    fn remote_skill_directories(&self) -> Vec<super::RemoteSkillDirectory> {
        vec![
            super::RemoteSkillDirectory { relative: ".cursor/skills", read_only: false, detail: "远程主机目录" },
            super::RemoteSkillDirectory { relative: ".cursor/skills-cursor", read_only: true, detail: "Cursor 内置 Skill，只读" },
            super::RemoteSkillDirectory { relative: ".claude/skills", read_only: true, detail: "兼容目录，只读" },
            super::RemoteSkillDirectory { relative: ".codex/skills", read_only: true, detail: "兼容目录，只读" },
            super::RemoteSkillDirectory { relative: ".agents/skills", read_only: true, detail: "兼容目录，只读" },
        ]
    }
    fn supports_skills(&self) -> bool {
        true
    }
    fn skill_root(&self, scope: Scope, home: &Path, project: Option<&Path>) -> Option<PathBuf> {
        match scope {
            Scope::Global => Some(home.join(".cursor").join("skills")),
            Scope::Project => Some(project?.join(".cursor").join("skills")),
        }
    }
    fn skill_requires_manifest(&self) -> bool {
        true
    }
    fn skill_observations(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Vec<SkillObservation> {
        let mut roots = Vec::new();
        match scope {
            Scope::Global => {
                roots.push(SkillObservation {
                    root: home.join(".cursor").join("skills-cursor"),
                    detail: "Cursor 内置 Skill，只读",
                });
                roots.push(SkillObservation {
                    root: home.join(".claude").join("skills"),
                    detail: "兼容目录，只读",
                });
                roots.push(SkillObservation {
                    root: home.join(".codex").join("skills"),
                    detail: "兼容目录，只读",
                });
                roots.push(SkillObservation {
                    root: home.join(".agents").join("skills"),
                    detail: "兼容目录，只读",
                });
            }
            Scope::Project => {
                let Some(project) = project else {
                    return roots;
                };
                for (relative, detail) in [
                    (".agents/skills", "兼容目录，只读"),
                    (".claude/skills", "兼容目录，只读"),
                    (".codex/skills", "兼容目录，只读"),
                ] {
                    roots.push(SkillObservation {
                        root: project.join(relative),
                        detail,
                    });
                }
            }
        }
        roots
    }
    fn agents(&self) -> Option<&dyn super::agents::AgentAdapter> {
        Some(self)
    }
    fn plugins(&self) -> Option<&dyn super::plugins::PluginAdapter> {
        Some(self)
    }
    fn uses_rule_catalog(&self, scope: Scope) -> bool {
        scope == Scope::Project
    }
    fn rule_file_specs(
        &self,
        scope: Scope,
        _home: &Path,
        project: Option<&Path>,
    ) -> Result<Vec<RuleFileSpec>, String> {
        if scope != Scope::Project {
            return Err(rules::GLOBAL_REASON.into());
        }
        rules::list_specs(project.ok_or("请选择项目目录")?)
    }
    fn rule_create_path(&self, project: &Path, name: &str) -> Result<PathBuf, String> {
        rules::create_path(project, name)
    }
    fn rule_relocate(&self, project: &Path, path: &Path, enabled: bool) -> Result<PathBuf, String> {
        rules::relocate(project, path, enabled)
    }
    fn rule_unavailable_reason(&self, scope: Scope) -> Option<&'static str> {
        match scope {
            Scope::Global => Some(rules::GLOBAL_REASON),
            Scope::Project => Some(rules::COMPOSE_REASON),
        }
    }
    fn rule_support(&self) -> RuleSupport {
        RuleSupport {
            global: false,
            project: true,
            global_reason: rules::GLOBAL_REASON,
            project_reason: "",
            catalog: true,
            catalog_global: false,
        }
    }
    fn native_files(
        &self,
        _scope: Scope,
        _home: &Path,
        _project: Option<&Path>,
        _known: bool,
    ) -> Vec<NativeFile> {
        Vec::new()
    }
    fn interface_formats(&self) -> &'static [&'static str] {
        &[]
    }
    fn file_kind(&self, _role: &str) -> Result<FileKind, String> {
        Err("Cursor 没有已交付的原生配置文件角色".into())
    }
    fn connection_policy(&self, _scope: Scope) -> crate::native::adapter::ConnectionPolicy {
        crate::native::adapter::ConnectionPolicy {
            api_key: crate::native::adapter::api_key_unsupported(CONNECTION_DENIED),
            provider_address: crate::native::adapter::address_unsupported(CONNECTION_DENIED),
            projection: "single_connection",
        }
    }
    fn connection_documents(
        &self,
        _connection: &Connection,
        _scope: Scope,
    ) -> Result<BTreeMap<String, Value>, String> {
        Err(CONNECTION_DENIED.into())
    }
    fn write_connection_secret(
        &self,
        _profile: &RegisteredProfile,
        _scope: Scope,
        _credentials: &dyn CredentialStore,
        _secrets: &mut NativeSecrets,
    ) -> Result<(), String> {
        Err(CONNECTION_DENIED.into())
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
        InspectionFields::default()
    }
    fn launch_form(&self) -> LaunchForm {
        LaunchForm::Desktop
    }
    fn launch_args(&self, session: Option<&str>, mode: LaunchMode) -> Result<Vec<String>, String> {
        if session.is_some() {
            return Err("Cursor 桌面端没有已核对的会话恢复启动契约".into());
        }
        if matches!(mode, LaunchMode::Yolo) {
            return Err("Cursor 桌面端没有已核对的跳过审批启动参数".into());
        }
        Ok(Vec::new())
    }
    /// Official editor command: `cursor path/to/folder/`. One positional path,
    /// and only when the launcher already has a selected directory.
    fn desktop_launch_args(&self, directory: &Path) -> Result<Vec<String>, String> {
        Ok(vec![directory.display().to_string()])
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
            reason: "可从父会话打开与父 transcript 同形状的 subagents JSONL 正文；这些文件不产生用量",
        })
    }
    fn node_required_when_missing(&self) -> bool {
        false
    }
    fn install_command(&self) -> Option<String> {
        None
    }
    fn install_guidance(&self) -> (&'static str, &'static str) {
        (
            "https://cursor.com/docs/configuration/shell",
            "Cursor 桌面编辑器请从官网安装后启动。不探测、不回退到 agent，也不提供猜测的安装命令。",
        )
    }
    fn descriptor(&self) -> AdapterDescriptor {
        AdapterDescriptor {
            remote: self.remote_capabilities(),
            secret_mcp: self.secret_mcp_capability(),
            acp: self.acp(),
            id: self.id(),
            name: self.name(),
            interface_formats: self.interface_formats(),
            project_model_override: false,
            yolo_available: self.launch_args(None, LaunchMode::Yolo).is_ok(),
            launch_form: self.launch_form(),
            native_config: Facet {
                state: "planned",
                reason: "Cursor 本机配置编辑尚未交付；取消勾选只改变启用偏好，不删除已有文件",
            },
            launch: Facet {
                state: "available",
                reason: "可直接启动已安装的 Cursor 桌面编辑器，不使用 agent 命令",
            },
            resume: Facet {
                state: "unsupported",
                reason: "Cursor 没有已核对的稳定会话恢复契约",
            },
            resources: Facet {
                state: "available",
                reason: "可管理项目规则、Skills、两级 MCP、子 Agent 和用户本地插件",
            },
            history: Facet {
                state: "available",
                reason: "可只读索引本机 Agent 记录。记录没有模型和 token 时，这两项保持未知，不显示 0",
            },
            login: None,
            management: ManagementCapabilities {
                accounts: false,
                mcp: self.supports_mcp(),
                skills: self.supports_skills(),
                agents: self.agents().is_some_and(|adapter| adapter.capability().supported),
                plugins: self
                    .plugins()
                    .is_some_and(|adapter| !adapter.capability().actions.is_empty()),
                project_plugins: false,
                rules: self.rule_support(),
                memory: self.published_memory(),
                memory_reason: "",
            },
            configuration: None,
        }
    }
}

