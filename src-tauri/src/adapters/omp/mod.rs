//! oh-my-pi (OMP) adapter composition root.
//!
//! OMP is an independent CLI, not a Pi variant: `omp`, package
//! `@oh-my-pi/pi-coding-agent`, YAML configuration, `agent.db` authentication
//! and `--resume`/`--continue` session arguments all differ from Pi. This module
//! only assembles identity, lifecycle and capability forwarding. Each capability
//! module owns its evidence and turns itself on (or keeps an explicit reason)
//! without editing this file again.
//!
//! Registered with a non-enumerated stable id, so OMP stays default-off through
//! the existing unknown-managed-tool channel and never enters `CliId::ALL`.

pub(crate) mod accounts;
pub(crate) mod agents;
pub(crate) mod configuration;
pub(crate) mod history;
pub(crate) mod lifecycle;
pub(crate) mod mcp;
pub(crate) mod memory;
pub(crate) mod plugins;
pub(crate) mod skills;
pub mod verify;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::{
    AdapterDescriptor, CliAdapter, Facet, InspectionFields, LaunchForm, LaunchMode, McpLocation,
    NativeCredentialRefs, NativeCredentialTarget, PendingSecrets, RuleFileSpec, RuleSupport,
    SkillObservation, SkillSwitchLocation,
};
use crate::adapters::accounts::AccountAdapter;
use crate::adapters::agents::AgentAdapter;
use crate::adapters::configuration::{ConfigurationAdapter, PortableFieldKind};
use crate::adapters::memory::MemoryAdapter;
use crate::adapters::plugins::PluginAdapter;
use crate::adapters::RemoteNativeDocument;
use crate::adapters::RemoteResourceLayout;
use crate::credentials::CredentialStore;
use crate::native::adapter::{ConnectionPolicy, NativeFile, Scope};
use crate::native::apply::NativeSecrets;
use crate::native::format::FileKind;
use crate::native::intake::NativeInspection;
use crate::native::profile::{Connection, RegisteredProfile};
use crate::resources::mcp::McpDefinition;

pub(crate) const ID: &str = "omp";
pub(crate) const NAME: &str = "oh-my-pi (OMP)";
pub(crate) const COMMAND: &str = "omp";

/// Resource facets are composed here from the owning modules only. A resource
/// task publishes an available facet in its own file and this composition
/// follows without editing the capability state.
pub(crate) fn resources_facet() -> Facet {
    let facets = [mcp::facet(), skills::facet(), agents::facet()];
    if facets.iter().any(|facet| facet.state == "available") {
        Facet {
            state: "available",
            reason: resources_reason(true),
        }
    } else {
        Facet {
            state: "planned",
            reason: resources_reason(false),
        }
    }
}

fn resources_reason(available: bool) -> &'static str {
    static AVAILABLE_REASON: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    static PLANNED_REASON: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    if available {
        AVAILABLE_REASON
            .get_or_init(|| "部分资源能力已由模块发布；未交付模块保留各自不可用原因".to_owned())
            .as_str()
    } else {
        PLANNED_REASON
            .get_or_init(|| {
                format!(
                    "MCP：{}；Skills 与规则：{}；Agents：{}",
                    mcp::UNAVAILABLE_REASON,
                    skills::UNAVAILABLE_REASON,
                    agents::UNAVAILABLE_REASON
                )
            })
            .as_str()
    }
}

pub struct Omp;

impl CliAdapter for Omp {
    fn id(&self) -> &'static str {
        ID
    }

    fn name(&self) -> &'static str {
        NAME
    }

    fn command(&self) -> &'static str {
        COMMAND
    }
    /// ACP 入口：原生 `omp acp`。oh-my-pi 独立于 Pi，不复用 `pi-acp` 桥接。
    fn acp(&self) -> super::AcpCapability {
        super::AcpCapability::unverified(
            "handshake",
            "2026-11-26 在 Windows 以 omp 19.2.1 完成 initialize 握手（agentInfo omp、loadSession、resume/list/fork/close、auth agent）；真实对话与交互式提问待验证",
            super::AcpEntry {
                executable: COMMAND,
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
        lifecycle::PACKAGE
    }

    fn version_identity(&self, basename: &str, output: &str) -> bool {
        let lowered = output.to_ascii_lowercase();
        let tokens = lowered
            .split(|character: char| {
                !(character.is_ascii_alphanumeric() || character == '-' || character == '_')
            })
            .filter(|token| !token.is_empty());
        let named = tokens
            .into_iter()
            .any(|token| matches!(token, "omp" | "oh-my-pi"));
        // A bare version is only OMP when the probed executable is `omp`; Pi's
        // `pi --version` therefore never passes this identity check.
        named
            || (basename.eq_ignore_ascii_case(COMMAND)
                && (lowered.starts_with('v')
                    || lowered
                        .chars()
                        .next()
                        .is_some_and(|character| character.is_ascii_digit())))
    }

    fn configuration(&self) -> Option<&dyn ConfigurationAdapter> {
        configuration::port()
    }

    fn portable_field_kind(&self, path: &[String]) -> PortableFieldKind {
        configuration::portable_field_kind(path)
    }

    fn native_files(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
        known: bool,
    ) -> Vec<NativeFile> {
        configuration::native_files(scope, home, project, known)
    }

    fn interface_formats(&self) -> &'static [&'static str] {
        configuration::interface_formats()
    }

    fn file_kind(&self, role: &str) -> Result<FileKind, String> {
        configuration::file_kind(role)
    }

    fn portable_root_fields(&self, role: &str) -> &'static [&'static str] {
        configuration::portable_root_fields(role)
    }

    fn connection_policy(&self, scope: Scope) -> ConnectionPolicy {
        configuration::connection_policy(scope)
    }

    fn connection_documents(
        &self,
        connection: &Connection,
        scope: Scope,
    ) -> Result<BTreeMap<String, Value>, String> {
        configuration::connection_documents(connection, scope)
    }

    fn connection_documents_for_existing(
        &self,
        connection: &Connection,
        scope: Scope,
        existing: &BTreeMap<String, Value>,
    ) -> Result<BTreeMap<String, Value>, String> {
        configuration::connection_documents_for_existing(connection, scope, existing)
    }

    fn preserve_native_fields(
        &self,
        role: &str,
        original: &Value,
        fields: &mut BTreeMap<String, Value>,
        profile: &RegisteredProfile,
    ) -> Result<(), String> {
        configuration::preserve_native_fields(role, original, fields, profile)
    }

    fn write_connection_secret(
        &self,
        profile: &RegisteredProfile,
        scope: Scope,
        credentials: &dyn CredentialStore,
        secrets: &mut NativeSecrets,
    ) -> Result<(), String> {
        configuration::write_connection_secret(profile, scope, credentials, secrets)
    }

    fn has_native_secret(&self, role: &str, root: &Value) -> bool {
        configuration::has_native_secret(role, root)
    }

    fn outdated_applied_secret(
        &self,
        connection: &Connection,
        role: &str,
        path: &[String],
        value: &Value,
    ) -> bool {
        configuration::outdated_applied_secret(connection, role, path, value)
    }

    fn inspect_values(
        &self,
        settings: &Value,
        local_settings: &Value,
        models: &Value,
    ) -> InspectionFields {
        configuration::inspect_values(settings, local_settings, models)
    }

    fn import_literal_secrets(
        &self,
        files: &mut BTreeMap<String, String>,
        found: &mut NativeInspection,
        pending: &mut PendingSecrets,
        native_refs: &mut NativeCredentialRefs,
    ) -> Result<(), String> {
        configuration::import_literal_secrets(files, found, pending, native_refs)
    }

    fn validate_draft(&self, role: &str, parsed: &Value) -> Result<(), String> {
        configuration::validate_draft(role, parsed)
    }

    fn connection_roles(&self) -> &'static [&'static str] {
        configuration::connection_roles()
    }

    fn empty_entry_collections(&self, role: &str) -> &'static [&'static str] {
        configuration::empty_entry_collections(role)
    }

    fn validate_role_scope(&self, role: &str, scope: Scope) -> Result<(), String> {
        configuration::validate_role_scope(role, scope)
    }

    fn native_credential_target(&self, scope: Scope) -> Option<NativeCredentialTarget> {
        accounts::native_credential_target(scope)
    }

    fn accounts(&self) -> Option<&dyn AccountAdapter> {
        accounts::port()
    }

    fn agents(&self) -> Option<&dyn AgentAdapter> {
        agents::port()
    }

    fn plugins(&self) -> Option<&dyn PluginAdapter> {
        plugins::port()
    }

    fn memory(&self) -> Option<&dyn MemoryAdapter> {
        memory::port()
    }

    fn supports_mcp(&self) -> bool {
        mcp::supported()
    }

    fn mcp_location(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Option<McpLocation> {
        mcp::location(scope, home, project)
    }

    fn mcp_entries(
        &self,
        parsed: &Value,
        location: &McpLocation,
    ) -> Result<serde_json::Map<String, Value>, String> {
        mcp::entries(parsed, location)
    }

    fn mcp_entry_view(&self, entry: &Value) -> Value {
        mcp::entry_view(entry)
    }

    fn mcp_observations(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Result<crate::adapters::McpObservations, String> {
        let _ = scope;
        let found = mcp::observations(home, project)?;
        Ok(crate::adapters::McpObservations {
            servers: found
                .observations
                .into_iter()
                .map(|observation| crate::adapters::McpObservation {
                    name: observation.name,
                    entry: observation.entry,
                    source: observation.source,
                    path: observation.path,
                    enabled: observation.source_enabled,
                    detail: "OMP 从其他工具发现的只读配置；启停只写 OMP 自有覆盖",
                })
                .collect(),
            issues: found
                .issues
                .into_iter()
                .map(|issue| crate::adapters::McpObservationIssue {
                    source: issue.source,
                    path: issue.path,
                    message: issue.message,
                })
                .collect(),
        })
    }

    fn mcp_external_switch(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Option<crate::adapters::McpExternalSwitch> {
        mcp::external_switch(scope, home, project)
    }

    fn mcp_external_changes(
        &self,
        parsed: &Value,
        name: &str,
        enabled: bool,
        source_enabled: bool,
    ) -> Option<Vec<crate::native::transaction::FieldChange>> {
        Some(mcp::external_changes(
            parsed,
            name,
            enabled,
            source_enabled,
        ))
    }

    fn mcp_project_scope_effective(&self, home: &Path) -> Result<bool, String> {
        mcp::project_scope_effective(home)
    }

    fn mcp_redacts_secrets(&self) -> bool {
        true
    }

    fn mcp_document(
        &self,
        definition: &McpDefinition,
        enabled: bool,
        existing: Option<&Value>,
    ) -> Result<Option<Value>, String> {
        mcp::document(definition, enabled, existing)
    }

    fn mcp_disabled_description(&self) -> Option<&'static str> {
        mcp::disabled_description()
    }

    fn mcp_supports_cwd(&self) -> bool {
        mcp::supports_cwd()
    }

    fn mcp_supports_sse(&self) -> bool {
        mcp::supports_sse()
    }

    fn supports_skills(&self) -> bool {
        skills::supported()
    }

    fn skill_root(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Option<PathBuf> {
        skills::root(scope, home, project)
    }

    fn skill_requires_manifest(&self) -> bool {
        skills::requires_manifest()
    }

    fn skill_observations(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Vec<SkillObservation> {
        skills::observations(scope, home, project)
    }

    fn remote_skill_directories(&self) -> Vec<crate::adapters::RemoteSkillDirectory> {
        skills::remote_directories()
    }

    fn skill_switch_location(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
        name: &str,
    ) -> Option<SkillSwitchLocation> {
        skills::switch_location(scope, home, project, name)
    }

    fn skill_switch_requires_version(&self) -> bool {
        skills::switch_requires_version()
    }

    fn skill_switch_value(&self, current: &Value, enabled: bool, skill_path: &Path) -> Value {
        skills::switch_value(current, enabled, skill_path)
    }

    fn skill_switch_enabled(&self, current: &Value, skill_path: &Path) -> bool {
        skills::switch_enabled(current, skill_path)
    }

    fn skill_switch_snapshot(&self, current: &Value, skill_path: &Path) -> Option<Value> {
        skills::switch_snapshot(current, skill_path)
    }

    fn skill_switch_restore(
        &self,
        current: &Value,
        previous: Option<&Value>,
        skill_path: &Path,
    ) -> Option<Value> {
        skills::switch_restore(current, previous, skill_path)
    }

    fn rule_path(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Option<PathBuf> {
        skills::rule_path(scope, home, project)
    }

    fn remote_rule_relative(&self, scope: Scope) -> Option<String> {
        crate::adapters::remote_rule_file(Some(".omp/agent/AGENTS.md"), Some(".omp/AGENTS.md"), scope)
    }

    fn rule_support(&self) -> RuleSupport {
        skills::rule_support()
    }

    fn uses_rule_catalog(&self, scope: Scope) -> bool {
        skills::uses_rule_catalog(scope)
    }

    fn rule_file_specs(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Result<Vec<RuleFileSpec>, String> {
        skills::rule_file_specs(scope, home, project)
    }

    fn rule_create_path(&self, project: &Path, name: &str) -> Result<PathBuf, String> {
        skills::rule_create_path(project, name)
    }

    fn rule_relocate(&self, project: &Path, path: &Path, enabled: bool) -> Result<PathBuf, String> {
        skills::rule_relocate(project, path, enabled)
    }

    fn rule_unavailable_reason(&self, scope: Scope) -> Option<&'static str> {
        skills::rule_unavailable_reason(scope)
    }

    fn remote_resource_layout(&self) -> RemoteResourceLayout {
        mcp::remote_layout()
    }

    fn remote_native_documents(&self) -> &'static [RemoteNativeDocument] {
        mcp::remote_native_documents()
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

    fn history_supported(&self) -> bool {
        history::supported()
    }

    fn history_resume_version_supported(&self, version: &str) -> bool {
        lifecycle::version_policy().accepts(version)
    }

    fn launch_args(&self, session: Option<&str>, mode: LaunchMode) -> Result<Vec<String>, String> {
        lifecycle::launch_args(session, mode)
    }

    fn resume_latest_args(&self, mode: LaunchMode) -> Result<Vec<String>, String> {
        lifecycle::resume_latest_args(mode)
    }

    fn explicitly_incompatible_launch_version(&self, version: &str) -> bool {
        !lifecycle::version_policy().accepts(version)
    }

    fn install_guidance(&self) -> (&'static str, &'static str) {
        lifecycle::install_guidance()
    }

    fn node_required_when_missing(&self) -> bool {
        // OMP runs on Bun; the shared Node/npm dependency panel must not claim a
        // Node requirement it has not verified.
        false
    }

    fn minimum_node_version(&self) -> Option<(u32, u32, u32)> {
        None
    }

    fn requires_windows_bash(&self) -> bool {
        false
    }

    fn native_binary_directories(&self, home: &Path) -> Vec<PathBuf> {
        lifecycle::binary_directories(home)
    }

    fn recognizes_native_install_path(&self, path: &Path) -> bool {
        lifecycle::is_standalone_binary(path)
    }

    fn installation_source(&self, path: &Path) -> Option<&'static str> {
        lifecycle::source_label(path)
    }

    fn npm_packages(&self) -> Vec<&'static str> {
        // No verified npm channel: naming the package here would let a Bun
        // symlink be reported as npm before the adapter-owned Bun label.
        Vec::new()
    }

    fn runtime_dependencies(&self, source: &str, installed: bool, home: &Path) -> Vec<crate::native::adapter::Dependency> {
        lifecycle::runtime_dependencies(source, installed, home)
    }

    fn source_install_command(&self, source: Option<&str>) -> Option<String> {
        lifecycle::source_install_command(source)
    }

    fn source_upgrade_command(&self, source: &str, version: Option<&str>) -> Option<String> {
        lifecycle::source_upgrade_command(source, version)
    }

    fn source_uninstall_command(&self, source: &str, version: Option<&str>) -> Option<String> {
        lifecycle::source_uninstall_command(source, version)
    }

    fn install_command(&self) -> Option<String> {
        lifecycle::install_command()
    }

    fn remote_extra_path_dirs(&self, os: crate::adapters::RemoteOs) -> Vec<String> {
        if os.is_windows() {
            vec!["$LOCALAPPDATA/omp".into()]
        } else {
            Vec::new()
        }
    }

    fn remote_native_install_command_for(&self, os: crate::adapters::RemoteOs) -> Option<String> {
        lifecycle::native_install_command_for(os)
    }

    fn remote_install_command_for(&self, _os: crate::adapters::RemoteOs) -> Option<String> {
        lifecycle::install_command()
    }

    fn native_install_command(&self) -> Option<String> {
        lifecycle::native_install_command()
    }

    fn npm_install_command(&self) -> Option<String> {
        lifecycle::npm_install_command()
    }

    fn upgrade_command(&self, source: &str) -> Option<String> {
        lifecycle::upgrade_command(source)
    }

    fn uninstall_command(&self) -> Option<String> {
        lifecycle::uninstall_command()
    }

    fn npm_uninstall_command(&self) -> Option<String> {
        lifecycle::npm_uninstall_command()
    }

    fn login_args(&self) -> Option<Vec<String>> {
        accounts::login_args()
    }

    fn login_hint(&self) -> &'static str {
        accounts::login_hint()
    }

    fn descriptor(&self) -> AdapterDescriptor {
        let plugins = self.plugins();
        AdapterDescriptor {
            remote: self.remote_capabilities(),
            secret_mcp: self.secret_mcp_capability(),
            acp: self.acp(),
            id: ID,
            name: NAME,
            interface_formats: self.interface_formats(),
            project_model_override: configuration::project_model_override(),
            yolo_available: self.launch_args(None, LaunchMode::Yolo).is_ok(),
            launch_form: LaunchForm::Terminal,
            native_config: configuration::facet(),
            launch: lifecycle::launch_facet(),
            resume: lifecycle::resume_facet(),
            resources: resources_facet(),
            history: history::facet(),
            login: accounts::login_capability(),
            management: super::ManagementCapabilities {
                accounts: accounts::management_visible(self.accounts()),
                mcp: self.supports_mcp(),
                skills: self.supports_skills(),
                agents: agents::management_visible(self.agents()),
                plugins: plugins::management_visible(plugins),
                project_plugins: plugins::project_visible(plugins),
                rules: self.rule_support(),
                memory: self.published_memory(),
                memory_reason: memory::management_reason(),
            },
            configuration: self.configuration().map(|port| port.describe(Scope::Global)),
        }
    }
}

