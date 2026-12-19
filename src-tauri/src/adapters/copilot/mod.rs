mod history;
mod settings;
#[cfg(test)]
mod tests;

use super::{
    file, AcpCapabilities, AcpCapability, AcpEntry, AcpEnvironmentPolicy, AcpOrigin, AcpYolo,
    CliAdapter, InspectionFields, LaunchMode, McpLocation, RemoteResourceLayout,
};
use crate::history::{HistorySource, ParsedSession};
use crate::native::{
    adapter::{self, NativeFile, Scope},
    apply::NativeSecrets,
    format::FileKind,
    profile::{Connection, RegisteredProfile},
};
use crate::resources::mcp::{self, McpDefinition, McpTransport};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

mod extensions;
pub struct Copilot;

impl super::memory::MemoryAdapter for Copilot {
    fn declaration(&self) -> super::memory::MemoryDeclaration {
        super::memory::MemoryDeclaration::unverified(
            "Copilot Memory 由 GitHub 托管，请在 Copilot 终端使用 /memory 查看和管理。",
        )
    }
    fn directory(&self, _: Scope, _: &Path, _: Option<&Path>) -> Result<PathBuf, String> {
        Err(self.declaration().unverified_reason.into())
    }
}

fn root(home: &Path) -> PathBuf {
    if dirs::home_dir().as_deref() == Some(home) {
        if let Some(path) = std::env::var_os("COPILOT_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
        {
            return path;
        }
    }
    home.join(".copilot")
}
fn scoped(scope: Scope, home: &Path, project: Option<&Path>) -> Option<PathBuf> {
    Some(match scope {
        Scope::Global => root(home),
        Scope::Project => project?.join(".github"),
    })
}

impl CliAdapter for Copilot {
    fn id(&self) -> &'static str {
        "copilot"
    }
    fn name(&self) -> &'static str {
        "GitHub Copilot CLI"
    }
    fn command(&self) -> &'static str {
        "copilot"
    }
    fn npm_package(&self) -> &'static str {
        "@github/copilot"
    }
    fn install_guidance(&self) -> (&'static str, &'static str) {
        (
            "https://docs.github.com/en/copilot/how-tos/copilot-cli/install-copilot-cli",
            "可通过 npm 或官方安装包安装。Windows 自带的占位启动器需要先在终端中完成安装。",
        )
    }
    fn upgrade_command(&self, source: &str) -> Option<String> {
        if source == "npm_shim" {
            self.npm_install_command()
        } else {
            Some("copilot update".into())
        }
    }
    // The Windows placeholder prints a branded installer hint, even for --version.
    fn version_identity(&self, basename: &str, output: &str) -> bool {
        basename == "copilot"
            && output.trim_start().starts_with("github copilot cli ")
            && semver::Version::parse(self.version_text(output)).is_ok()
    }
    fn version_text<'a>(&self, output: &'a str) -> &'a str {
        output
            .trim_start()
            .lines()
            .next()
            .unwrap_or_default()
            .trim()
            .get("GitHub Copilot CLI ".len()..)
            .unwrap_or_default()
            .trim_end_matches('.')
            .trim_start_matches('v')
    }
    fn acp(&self) -> AcpCapability {
        AcpCapability::unverified(
            "handshake",
            "Windows x64 1.0.129 已核验 ACP v1 initialize，会话、流式输出、授权、中断及恢复待真实登录验证",
            AcpEntry {
                executable: self.command(),
                args: &["--acp", "--stdio"],
                origin: AcpOrigin::Native,
                dependency: None,
                environment: AcpEnvironmentPolicy::NONE,
                version_range: Some(("1.0", "2.0")),
                version_range_reason: "Copilot CLI ACP 入口仅核验 1.x",
                capabilities: AcpCapabilities { session: true, authorization: true, cancel: true, resume: true },
                rejects_system_program: false,
                yolo: Some(AcpYolo::Client),
            },
        )
    }
    fn login_args(&self) -> Option<Vec<String>> {
        Some(vec!["login".into()])
    }
    fn login_hint(&self) -> &'static str {
        "在 Copilot 终端中登录 GitHub，使用 /user 切换账号。凭据由 Copilot 管理。"
    }
    fn launch_args(&self, session: Option<&str>, mode: LaunchMode) -> Result<Vec<String>, String> {
        let mut args = Vec::new();
        if let Some(id) = session {
            args.push(format!("--resume={id}"));
        }
        if matches!(mode, LaunchMode::Yolo) {
            args.push("--allow-all".into());
        }
        Ok(args)
    }
    fn resume_latest_args(&self, mode: LaunchMode) -> Result<Vec<String>, String> {
        let mut args = self.launch_args(None, mode)?;
        args.push("--continue".into());
        Ok(args)
    }
    fn initial_prompt_args(&self, prompt: &str) -> Vec<String> {
        vec![format!("--interactive={prompt}")]
    }
    fn agents(&self) -> Option<&dyn super::agents::AgentAdapter> {
        Some(self)
    }
    fn memory(&self) -> Option<&dyn super::memory::MemoryAdapter> {
        Some(self)
    }
    fn plugins(&self) -> Option<&dyn super::plugins::PluginAdapter> {
        Some(self)
    }
    fn launch_agent_args(&self, agent: Option<&str>) -> Result<Vec<String>, String> {
        Ok(agent
            .map(|agent| format!("--agent={agent}"))
            .into_iter()
            .collect())
    }
    fn native_files(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
        known: bool,
    ) -> Vec<NativeFile> {
        let Some(path) = scoped(scope, home, project) else {
            return vec![];
        };
        let path = if scope == Scope::Project {
            path.join("copilot")
        } else {
            path
        };
        vec![file(
            "settings",
            path.join("settings.json"),
            FileKind::Jsonc,
            known,
            Some("Copilot 设置，不涉及登录状态文件 config.json"),
            false,
        )]
    }
    fn file_kind(&self, role: &str) -> Result<FileKind, String> {
        match role {
            "settings" => Ok(FileKind::Jsonc),
            _ => Err("未知 Copilot 文件".into()),
        }
    }
    fn has_native_secret(&self, _: &str, root: &Value) -> bool {
        super::native_settings::contains_secret(root)
    }
    fn validate_draft(&self, _: &str, root: &Value) -> Result<(), String> {
        super::native_settings::validate_draft(root)
    }
    fn inspect_values(&self, settings: &Value, _: &Value, _: &Value) -> InspectionFields {
        InspectionFields {
            model: settings["model"].as_str().map(str::to_owned),
            ..Default::default()
        }
    }
    fn remote_resource_layout(&self) -> RemoteResourceLayout {
        RemoteResourceLayout {
            skill_root: Some(".copilot/skills"),
            agent_root: Some(".copilot/agents"),
            agent_extension: Some("md"),
            ..Default::default()
        }
    }
    fn remote_native_documents(&self) -> &'static [super::RemoteNativeDocument] {
        &[
            super::RemoteNativeDocument {
                role: "settings",
                scope: "global",
                relative: ".copilot/settings.json",
                format: "jsonc",
            },
            super::RemoteNativeDocument {
                role: "settings",
                scope: "project",
                relative: ".github/copilot/settings.json",
                format: "jsonc",
            },
        ]
    }
    fn remote_history_layout(&self) -> Option<super::RemoteHistoryLayout> {
        Some(super::RemoteHistoryLayout {
            relative: ".copilot/session-state",
            fallbacks: &[],
            pinned: &[],
            sessions: &["events.jsonl"],
            companion: None,
            order: super::RemoteHistoryOrder::MtimeDesc,
            sqlite: None,
            catalogs: &[],
        })
    }
    fn mcp_redacts_secrets(&self) -> bool {
        true
    }
    fn mcp_supports_sse(&self) -> bool {
        true
    }
    fn rule_path(&self, scope: Scope, home: &Path, project: Option<&Path>) -> Option<PathBuf> {
        Some(scoped(scope, home, project)?.join("copilot-instructions.md"))
    }
    fn skill_root(&self, scope: Scope, home: &Path, project: Option<&Path>) -> Option<PathBuf> {
        Some(scoped(scope, home, project)?.join("skills"))
    }
    fn mcp_location(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Option<McpLocation> {
        Some(McpLocation {
            path: scoped(scope, home, project)?.join(if scope == Scope::Project {
                "mcp.json"
            } else {
                "mcp-config.json"
            }),
            kind: FileKind::Json,
            root: "mcpServers",
            child: None,
        })
    }
    fn mcp_disabled_description(&self) -> Option<&'static str> {
        Some("停用时移除原生条目，保留 Cliora 定义")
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
        let mut map = match definition.transport {
            McpTransport::Stdio => mcp::stdio_doc(definition, existing),
            _ => mcp::http_doc(definition, existing, "headers"),
        };
        map.insert(
            "type".into(),
            json!(match definition.transport {
                McpTransport::Stdio => "local",
                McpTransport::Http => "http",
                McpTransport::Sse => "sse",
            }),
        );
        map.entry("tools").or_insert(json!(["*"]));
        Ok(Some(Value::Object(map)))
    }
    fn configuration(&self) -> Option<&dyn super::configuration::ConfigurationAdapter> {
        Some(&settings::SETTINGS)
    }
    fn accounts(&self) -> Option<&dyn super::accounts::AccountAdapter> {
        Some(self)
    }
    fn supports_skills(&self) -> bool {
        true
    }
    fn supports_mcp(&self) -> bool {
        true
    }
    fn supports_project_model_override(&self) -> bool {
        true
    }
    fn project_model_override_range(&self) -> Option<(&'static str, &'static str)> {
        Some(("1.0", "2.0"))
    }
    fn project_model_args(&self, model: Option<&str>) -> Result<Vec<String>, String> {
        Ok(model
            .map(|model| format!("--model={model}"))
            .into_iter()
            .collect())
    }
    fn interface_formats(&self) -> &'static [&'static str] {
        &[]
    }
    fn auth_env_name(&self, _: &Connection) -> Option<String> {
        None
    }
    fn connection_policy(&self, _: Scope) -> adapter::ConnectionPolicy {
        adapter::ConnectionPolicy {
            api_key: adapter::api_key_unsupported(self.login_hint()),
            provider_address: adapter::address_unsupported(self.login_hint()),
            projection: "single_connection",
        }
    }
    fn connection_documents(
        &self,
        _: &Connection,
        _: Scope,
    ) -> Result<std::collections::BTreeMap<String, Value>, String> {
        Err(self.login_hint().into())
    }
    fn write_connection_secret(
        &self,
        _: &RegisteredProfile,
        _: Scope,
        _: &dyn crate::credentials::CredentialStore,
        _: &mut NativeSecrets,
    ) -> Result<(), String> {
        Err(self.login_hint().into())
    }
    fn history_sources(&self, home: &Path) -> Result<Vec<HistorySource>, String> {
        self.history_sources_controlled(home, &|| false)
    }
    fn parse_history(&self, source: &HistorySource) -> Result<ParsedSession, String> {
        self.parse_history_controlled(source, &|| false)
    }
    fn history_sources_controlled(
        &self,
        home: &Path,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Vec<HistorySource>, String> {
        history::sources(home, cancelled)
    }
    fn parse_history_controlled(
        &self,
        source: &HistorySource,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<ParsedSession, String> {
        history::parse(source, cancelled)
    }
    fn history_supported(&self) -> bool {
        true
    }
    fn history_resume_version_supported(&self, version: &str) -> bool {
        semver::Version::parse(version.trim().trim_start_matches('v')).is_ok_and(|v| v.major == 1)
    }
}
