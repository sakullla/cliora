mod history;
mod memory;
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
mod plugins;
pub struct Goose;

fn env_root(home: &Path, key: &str) -> Option<PathBuf> {
    if dirs::home_dir().as_deref() != Some(home) {
        return None;
    }
    std::env::var_os(key)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
}
fn root(home: &Path, data: bool) -> PathBuf {
    let child = if data { "data" } else { "config" };
    if let Some(root) = env_root(home, "GOOSE_PATH_ROOT") {
        return root.join(child);
    }
    if cfg!(windows) {
        return env_root(home, "APPDATA")
            .unwrap_or_else(|| home.join("AppData/Roaming"))
            .join("Block/goose")
            .join(child);
    }
    let (var, default) = if data {
        ("XDG_DATA_HOME", ".local/share")
    } else {
        ("XDG_CONFIG_HOME", ".config")
    };
    env_root(home, var)
        .unwrap_or_else(|| home.join(default))
        .join("goose")
}
fn agents_home(home: &Path) -> PathBuf {
    env_root(home, "GOOSE_PATH_ROOT")
        .unwrap_or_else(|| home.to_owned())
        .join(".agents")
}

impl CliAdapter for Goose {
    fn id(&self) -> &'static str {
        "goose"
    }
    fn name(&self) -> &'static str {
        "Goose"
    }
    fn command(&self) -> &'static str {
        "goose"
    }
    fn npm_package(&self) -> &'static str {
        ""
    }
    fn latest_version_url(&self) -> Option<String> {
        Some("https://api.github.com/repos/aaif-goose/goose/releases/latest".into())
    }
    fn parse_latest_version(&self, text: &str) -> Option<String> {
        let release = serde_json::from_str::<Value>(text).ok()?;
        let tag = release["tag_name"].as_str()?.trim_start_matches('v');
        semver::Version::parse(tag).ok().map(|v| v.to_string())
    }
    fn node_required_when_missing(&self) -> bool {
        false
    }
    fn install_guidance(&self) -> (&'static str, &'static str) {
        (
            "https://goose-docs.ai/docs/getting-started/installation/",
            "安装官方 Goose CLI 并将 goose 加入 PATH。首次运行 goose configure 选择供应商和模型。",
        )
    }
    fn native_binary_directories(&self, home: &Path) -> Vec<PathBuf> {
        vec![home.join(".local/bin")]
    }
    fn upgrade_command(&self, _: &str) -> Option<String> {
        Some("goose update".into())
    }
    fn version_identity(&self, basename: &str, output: &str) -> bool {
        basename == "goose" && semver::Version::parse(output.trim().trim_start_matches('v')).is_ok()
    }
    fn acp(&self) -> AcpCapability {
        AcpCapability::unverified(
            "handshake",
            "Windows x64 1.64.0 已核验 ACP v1 initialize，会话、流式输出、授权、中断及恢复待真实登录验证",
            AcpEntry {
                executable: self.command(),
                args: &["acp"],
                origin: AcpOrigin::Native,
                dependency: None,
                environment: AcpEnvironmentPolicy::NONE,
                version_range: Some(("1.0", "2.0")),
                version_range_reason: "Goose ACP 入口仅核验 1.x",
                capabilities: AcpCapabilities { session: true, authorization: true, cancel: true, resume: true },
                rejects_system_program: false,
                yolo: Some(AcpYolo::Client),
            },
        )
    }
    fn login_args(&self) -> Option<Vec<String>> {
        Some(vec!["configure".into()])
    }
    fn login_hint(&self) -> &'static str {
        "使用 goose configure 配置供应商、模型与凭据。Cliora 仅读取配置状态，无法核实密钥是否有效。"
    }
    fn launch_args(&self, session: Option<&str>, mode: LaunchMode) -> Result<Vec<String>, String> {
        if matches!(mode, LaunchMode::Yolo) {
            return Err("Goose 权限由原生配置控制".into());
        }
        let mut args = vec!["session".into()];
        if let Some(id) = session {
            args.extend(["--resume".into(), "--session-id".into(), id.into()]);
        }
        Ok(args)
    }
    fn resume_latest_args(&self, mode: LaunchMode) -> Result<Vec<String>, String> {
        let mut args = self.launch_args(None, mode)?;
        args.push("--resume".into());
        Ok(args)
    }
    fn initial_prompt_args(&self, prompt: &str) -> Vec<String> {
        vec!["--interactive".into(), format!("--text={prompt}")]
    }
    fn append_initial_prompt(&self, args: &mut Vec<String>, prompt: &str) {
        if let Some(command) = args.iter_mut().find(|arg| arg.as_str() == "session") {
            *command = "run".into();
        }
        args.extend(self.initial_prompt_args(prompt));
    }
    fn native_files(
        &self,
        scope: Scope,
        home: &Path,
        _: Option<&Path>,
        known: bool,
    ) -> Vec<NativeFile> {
        if scope != Scope::Global {
            return vec![];
        }
        vec![file(
            "settings",
            root(home, false).join("config.yaml"),
            FileKind::Yaml,
            known,
            Some("Goose 全局设置，密钥由原生凭据库管理"),
            false,
        )]
    }
    fn file_kind(&self, role: &str) -> Result<FileKind, String> {
        match role {
            "settings" => Ok(FileKind::Yaml),
            _ => Err("未知 Goose 文件".into()),
        }
    }
    fn has_native_secret(&self, _: &str, root: &Value) -> bool {
        super::native_settings::contains_secret(root)
    }
    fn validate_draft(&self, _: &str, root: &Value) -> Result<(), String> {
        super::native_settings::validate_draft(root)
    }
    fn validate_role_scope(&self, _: &str, scope: Scope) -> Result<(), String> {
        if scope != Scope::Global {
            return Err("Goose 只支持全局配置".into());
        }
        Ok(())
    }
    fn inspect_values(&self, settings: &Value, _: &Value, _: &Value) -> InspectionFields {
        InspectionFields {
            provider: settings::provider(settings).map(str::to_owned),
            model: settings::model(settings).map(str::to_owned),
            ..Default::default()
        }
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
    fn remote_resource_layout(&self) -> RemoteResourceLayout {
        RemoteResourceLayout {
            skill_root: Some(".agents/skills"),
            agent_root: Some(".agents/agents"),
            agent_extension: Some("md"),
            ..Default::default()
        }
    }
    fn remote_native_documents(&self) -> &'static [super::RemoteNativeDocument] {
        &[super::RemoteNativeDocument {
            role: "settings",
            scope: "global",
            relative: ".config/goose/config.yaml",
            format: "yaml",
        }]
    }
    fn remote_native_documents_for(
        &self,
        os: super::RemoteOs,
    ) -> &'static [super::RemoteNativeDocument] {
        if os == super::RemoteOs::Windows {
            &[super::RemoteNativeDocument {
                role: "settings",
                scope: "global",
                relative: "Block/goose/config/config.yaml",
                format: "yaml",
            }]
        } else {
            self.remote_native_documents()
        }
    }
    fn remote_native_anchor_for(&self, os: super::RemoteOs) -> super::RemotePathAnchor {
        if os == super::RemoteOs::Windows {
            super::RemotePathAnchor::AppData
        } else {
            super::RemotePathAnchor::Home
        }
    }
    fn remote_history_layout(&self) -> Option<super::RemoteHistoryLayout> {
        Some(history::layout(super::RemoteOs::Linux))
    }
    fn remote_history_layout_for(&self, os: super::RemoteOs) -> Option<super::RemoteHistoryLayout> {
        Some(history::layout(os))
    }
    fn remote_history_anchor_for(&self, os: super::RemoteOs) -> super::RemotePathAnchor {
        self.remote_native_anchor_for(os)
    }
    fn mcp_redacts_secrets(&self) -> bool {
        true
    }
    fn rule_path(&self, scope: Scope, _: &Path, project: Option<&Path>) -> Option<PathBuf> {
        (scope == Scope::Project)
            .then(|| project.map(|p| p.join(".goosehints")))
            .flatten()
    }
    fn skill_root(&self, scope: Scope, home: &Path, project: Option<&Path>) -> Option<PathBuf> {
        Some(
            match scope {
                Scope::Global => agents_home(home),
                Scope::Project => project?.join(".agents"),
            }
            .join("skills"),
        )
    }
    fn mcp_location(&self, scope: Scope, home: &Path, _: Option<&Path>) -> Option<McpLocation> {
        (scope == Scope::Global).then(|| McpLocation {
            path: root(home, false).join("config.yaml"),
            kind: FileKind::Yaml,
            root: "extensions",
            child: None,
        })
    }
    fn mcp_supports_sse(&self) -> bool {
        false
    }
    fn mcp_entries(
        &self,
        parsed: &Value,
        location: &McpLocation,
    ) -> Result<serde_json::Map<String, Value>, String> {
        let Some(root) = parsed.get(location.root) else {
            return Ok(Default::default());
        };
        Ok(root
            .as_object()
            .ok_or("Goose 扩展格式未知")?
            .iter()
            .filter(|(_, v)| extensions::supported(v))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect())
    }
    fn mcp_entry_view(&self, entry: &Value) -> Value {
        extensions::view(entry)
    }
    fn mcp_change(
        &self,
        parsed: &Value,
        location: &McpLocation,
        name: &str,
        value: Option<Value>,
    ) -> Result<crate::native::transaction::FieldChange, String> {
        if parsed[location.root]
            .get(name)
            .is_some_and(|v| !extensions::supported(v))
        {
            return Err("此名称已被内置或未知类型扩展占用".into());
        }
        Ok(crate::native::transaction::FieldChange {
            path: vec![location.root.into(), name.into()],
            value,
        })
    }
    fn mcp_document(
        &self,
        definition: &McpDefinition,
        enabled: bool,
        existing: Option<&Value>,
    ) -> Result<Option<Value>, String> {
        extensions::document(definition, enabled, existing)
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
