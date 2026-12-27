//! Registry-extension proof for the five default-off CLI additions (ADR-1/ADR-2
//! of docs/sakullla-workflow/2026-10-03-new-cli-adapters-default-off) and the
//! six 2026-10-07 additions (02-technical-solution ADR-2/ADR-6, delivered by
//! the impl-* tasks of docs/sakullla-workflow/2026-10-07-新增客户端完整支持与用量统计修复).
//! All ids register as non-enumerated stable strings, stay out of the default
//! enabled set, flow through the existing unknown-id management channel, and
//! declare exactly the evidence-gated dimensions the adapter tasks delivered:
//! no fabricated quota, accounts or login anywhere, and per-adapter gaps
//! (Qoder CN sessions, DeepSeek agents, action-limited plugin management;
//! Devin/Kiro token usage, Cline/Devin credentials, Kiro Skills, Agents for
//! four of the six, Plugins for five of the six) stay absent with recorded
//! reasons instead of silent holes. Devin's Agents/Plugins/Rules flipped to
//! delivered on 2026-10-24 (docs.devin.ai plugins/subagents/rules pages
//! fetched raw with curl that day plus local 3000.11.205 probes; the plugin
//! system shipped v2026.7.16 and custom subagent profiles v2026.3.20-2, both
//! predating the 3000.11.3 field check whose empty probe directories produced
//! the old absence verdict).

use std::path::Path;

use crate::adapters::Registry;

const PRODUCTION_IDS: [&str; 18] = [
    "codex",
    "claude_code",
    "grok",
    "pi",
    "open_code",
    "zcode",
    "qoder_cn",
    "kimi_code",
    "deepseek",
    "codebuddy",
    "mimo_code",
    "cline",
    "devin",
    "command_code",
    "antigravity",
    "kiro",
    "cursor",
    "minimax_code",
];

#[derive(Clone, Copy)]
enum MemoryFixtureKind {
    Project,
    GlobalReadOnly,
    SessionsOnly,
    Unverified,
    UnresolvedDirectory,
    MissingScope,
    MissingOperation,
    ReasonBlocksEntry,
}

struct MemoryFixture {
    kind: MemoryFixtureKind,
}

const PROJECT_OPS: &[crate::adapters::memory::MemoryOperation] = &[
    crate::adapters::memory::MemoryOperation::List,
    crate::adapters::memory::MemoryOperation::Open,
    crate::adapters::memory::MemoryOperation::Create,
    crate::adapters::memory::MemoryOperation::Edit,
    crate::adapters::memory::MemoryOperation::Delete,
    crate::adapters::memory::MemoryOperation::MasterSwitch,
    crate::adapters::memory::MemoryOperation::ItemEnable,
];
const READ_OPS: &[crate::adapters::memory::MemoryOperation] = &[
    crate::adapters::memory::MemoryOperation::List,
    crate::adapters::memory::MemoryOperation::Open,
];
const PROJECT_TARGETS: &[crate::adapters::memory::MemoryTargetDimension] =
    &[crate::adapters::memory::MemoryTargetDimension::Project];
const ACCOUNT_TARGETS: &[crate::adapters::memory::MemoryTargetDimension] =
    &[crate::adapters::memory::MemoryTargetDimension::Account];

impl MemoryFixture {
    fn declaration(&self) -> crate::adapters::memory::MemoryDeclaration {
        use crate::adapters::memory::{MemoryDeclaration, MemoryScope};
        match self.kind {
            MemoryFixtureKind::Project => MemoryDeclaration {
                scope: MemoryScope { global: false, project: true },
                targets: PROJECT_TARGETS,
                operations: PROJECT_OPS,
                unverified_reason: "",
                limitation: "",
                binds_account: false,
            },
            MemoryFixtureKind::GlobalReadOnly => MemoryDeclaration {
                scope: MemoryScope { global: true, project: false },
                targets: ACCOUNT_TARGETS,
                operations: READ_OPS,
                unverified_reason: "",
                limitation: "只读存储，不能新建、编辑、删除或启停",
                binds_account: true,
            },
            MemoryFixtureKind::SessionsOnly => MemoryDeclaration::unverified("只有会话存储，不是记忆"),
            MemoryFixtureKind::Unverified => MemoryDeclaration::unverified("尚未核实独立记忆存储"),
            MemoryFixtureKind::UnresolvedDirectory => MemoryDeclaration {
                scope: MemoryScope { global: false, project: true },
                targets: PROJECT_TARGETS,
                operations: READ_OPS,
                unverified_reason: "",
                limitation: "",
                binds_account: false,
            },
            MemoryFixtureKind::MissingScope => MemoryDeclaration {
                scope: MemoryScope { global: false, project: false },
                targets: &[],
                operations: READ_OPS,
                unverified_reason: "",
                limitation: "",
                binds_account: false,
            },
            MemoryFixtureKind::MissingOperation => MemoryDeclaration {
                scope: MemoryScope { global: true, project: false },
                targets: &[],
                operations: &[],
                unverified_reason: "",
                limitation: "",
                binds_account: false,
            },
            MemoryFixtureKind::ReasonBlocksEntry => MemoryDeclaration {
                scope: MemoryScope { global: true, project: false },
                targets: ACCOUNT_TARGETS,
                operations: READ_OPS,
                unverified_reason: "位置尚未核实",
                limitation: "",
                binds_account: true,
            },
        }
    }
}

impl crate::adapters::memory::MemoryAdapter for MemoryFixture {
    fn declaration(&self) -> crate::adapters::memory::MemoryDeclaration {
        MemoryFixture::declaration(self)
    }

    fn directory(
        &self,
        scope: crate::native::adapter::Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Result<std::path::PathBuf, String> {
        match self.kind {
            MemoryFixtureKind::UnresolvedDirectory => Err("记忆目录当前不可用".into()),
            _ => Ok(match scope {
                crate::native::adapter::Scope::Project => project.unwrap_or(home),
                crate::native::adapter::Scope::Global => home,
            }
            .join("fixture-memory")),
        }
    }
}

impl crate::adapters::CliAdapter for MemoryFixture {
    fn id(&self) -> &'static str {
        match self.kind {
            MemoryFixtureKind::Project => "fixture_project_memory",
            MemoryFixtureKind::GlobalReadOnly => "fixture_global_memory",
            MemoryFixtureKind::SessionsOnly => "fixture_sessions_only",
            MemoryFixtureKind::Unverified => "fixture_unverified_memory",
            MemoryFixtureKind::UnresolvedDirectory => "fixture_memory_unresolved",
            MemoryFixtureKind::MissingScope => "fixture_memory_no_scope",
            MemoryFixtureKind::MissingOperation => "fixture_memory_no_operation",
            MemoryFixtureKind::ReasonBlocksEntry => "fixture_memory_reason_blocks",
        }
    }
    fn name(&self) -> &'static str { self.id() }
    fn command(&self) -> &'static str { "fixture-memory" }
    fn npm_package(&self) -> &'static str { "" }
    fn version_identity(&self, _basename: &str, _output: &str) -> bool { false }
    fn native_files(
        &self,
        _scope: crate::native::adapter::Scope,
        _home: &Path,
        _project: Option<&Path>,
        _known: bool,
    ) -> Vec<crate::native::adapter::NativeFile> {
        Vec::new()
    }
    fn interface_formats(&self) -> &'static [&'static str] { &[] }
    fn file_kind(&self, _role: &str) -> Result<crate::native::format::FileKind, String> {
        Err("夹具不提供原生文件".into())
    }
    fn connection_documents(
        &self,
        _connection: &crate::native::profile::Connection,
        _scope: crate::native::adapter::Scope,
    ) -> Result<std::collections::BTreeMap<String, serde_json::Value>, String> {
        Ok(std::collections::BTreeMap::new())
    }
    fn write_connection_secret(
        &self,
        _profile: &crate::native::profile::RegisteredProfile,
        _scope: crate::native::adapter::Scope,
        _credentials: &dyn crate::credentials::CredentialStore,
        _secrets: &mut crate::native::apply::NativeSecrets,
    ) -> Result<(), String> {
        Ok(())
    }
    fn has_native_secret(&self, _role: &str, _root: &serde_json::Value) -> bool { false }
    fn inspect_values(
        &self,
        _settings: &serde_json::Value,
        _local_settings: &serde_json::Value,
        _models: &serde_json::Value,
    ) -> crate::adapters::InspectionFields {
        crate::adapters::InspectionFields::default()
    }
    fn launch_args(
        &self,
        _session: Option<&str>,
        _mode: crate::adapters::LaunchMode,
    ) -> Result<Vec<String>, String> {
        Ok(Vec::new())
    }
    fn install_guidance(&self) -> (&'static str, &'static str) { ("", "") }
    fn history_supported(&self) -> bool {
        matches!(self.kind, MemoryFixtureKind::SessionsOnly)
    }
    fn memory(&self) -> Option<&dyn crate::adapters::memory::MemoryAdapter> {
        match self.kind {
            MemoryFixtureKind::SessionsOnly => None,
            _ => Some(self),
        }
    }
}

#[test]
fn builtin_memory_declarations_follow_the_three_state_publication_contract() {
    use crate::adapters::memory::{MemoryOperation, MemoryScope, MemoryTargetDimension};

    let registry = Registry::builtins();
    for id in PRODUCTION_IDS {
        assert!(registry.get(id).is_some(), "{id} 应已注册");
    }
    // Every builtin implements the memory port and carries a recorded verdict
    // (2026-10-19 adapter-verdict-coverage). A complete declaration must
    // publish an entry whose scope, targets, and operations match the
    // declaration; a non-empty unverified reason must keep the verdict off
    // the descriptor and out of its serialized form.
    for adapter in registry.iter() {
        let port = adapter
            .memory()
            .unwrap_or_else(|| panic!("{} 应实现记忆端口并带结论声明", adapter.id()));
        let declaration = port.declaration();
        let descriptor = adapter.descriptor();
        if declaration.unverified_reason.trim().is_empty() {
            assert!(
                declaration.scope.declared(),
                "{} 完整声明必须声明记忆范围",
                adapter.id()
            );
            assert!(
                !declaration.operations.is_empty(),
                "{} 完整声明必须声明操作集",
                adapter.id()
            );
            let published = descriptor
                .management
                .memory
                .unwrap_or_else(|| panic!("{} 完整声明应发布记忆入口", adapter.id()));
            assert_eq!(
                descriptor.management.memory_reason, "",
                "{} 发布记忆入口时不应再记录不可用原因",
                adapter.id()
            );
            assert_eq!(published.scope, declaration.scope, "{}", adapter.id());
            assert_eq!(
                published.targets,
                declaration.targets.to_vec(),
                "{}",
                adapter.id()
            );
            assert_eq!(
                published.operations,
                declaration.operations.to_vec(),
                "{}",
                adapter.id()
            );
        } else {
            assert!(
                descriptor.management.memory.is_none(),
                "{} 原因非空不应发布记忆入口",
                adapter.id()
            );
            let json = serde_json::to_value(&descriptor).unwrap();
            assert!(
                json["management"].get("memory").is_none(),
                "{} 的描述符不应序列化记忆入口",
                adapter.id()
            );
        }
    }

    // Third publication state — unpublished with the recorded reason on the
    // descriptor: the antigravity absence verdict (1.3.1 finding confirmed by
    // the 1.5.9 evidence run) keeps the entry off the descriptor while
    // `memory_reason` carries the text, so the shared tab renders
    // unavailable-with-reason instead of hiding (the kiro tab already works
    // this way; antigravity joins it with a confirmed-absence verdict).
    let antigravity = registry.get("antigravity").unwrap();
    assert!(antigravity.memory().is_some());
    assert!(antigravity.published_memory().is_none());
    let agy_descriptor = antigravity.descriptor();
    assert!(agy_descriptor.management.memory.is_none());
    assert_eq!(
        agy_descriptor.management.memory_reason,
        crate::adapters::antigravity::memory::UNVERIFIED_REASON
    );
    let agy_json = serde_json::to_value(&agy_descriptor).unwrap();
    assert!(agy_json["management"].get("memory").is_none());
    assert_eq!(
        agy_json["management"]["memoryReason"],
        crate::adapters::antigravity::memory::UNVERIFIED_REASON
    );
    // The serialized reason keeps the truthful history: original finding,
    // confirmation line, and the not-memory boundary.
    let agy_reason = agy_json["management"]["memoryReason"].as_str().unwrap();
    assert!(agy_reason.contains("1.3.1") && agy_reason.contains("1.5.9"));
    assert!(agy_reason.contains("云端协议"));
    assert!(agy_reason.contains("会话产物"));

    static PROJECT: MemoryFixture = MemoryFixture { kind: MemoryFixtureKind::Project };
    static GLOBAL: MemoryFixture = MemoryFixture { kind: MemoryFixtureKind::GlobalReadOnly };
    static SESSIONS: MemoryFixture = MemoryFixture { kind: MemoryFixtureKind::SessionsOnly };
    static UNVERIFIED: MemoryFixture = MemoryFixture { kind: MemoryFixtureKind::Unverified };
    static UNRESOLVED: MemoryFixture = MemoryFixture { kind: MemoryFixtureKind::UnresolvedDirectory };
    static NO_SCOPE: MemoryFixture = MemoryFixture { kind: MemoryFixtureKind::MissingScope };
    static NO_OPERATION: MemoryFixture = MemoryFixture { kind: MemoryFixtureKind::MissingOperation };
    static REASON_BLOCKS: MemoryFixture = MemoryFixture { kind: MemoryFixtureKind::ReasonBlocksEntry };
    let fixtures = Registry::with_adapters(vec![
        &PROJECT,
        &GLOBAL,
        &SESSIONS,
        &UNVERIFIED,
        &UNRESOLVED,
        &NO_SCOPE,
        &NO_OPERATION,
        &REASON_BLOCKS,
    ])
    .unwrap();

    let project = fixtures.get("fixture_project_memory").unwrap().descriptor().management.memory.unwrap();
    let global = fixtures.get("fixture_global_memory").unwrap().descriptor().management.memory.unwrap();
    assert_eq!(project.scope, MemoryScope { global: false, project: true });
    assert_eq!(global.scope, MemoryScope { global: true, project: false });
    assert_eq!(project.targets, vec![MemoryTargetDimension::Project]);
    assert_eq!(global.targets, vec![MemoryTargetDimension::Account]);
    assert_eq!(project.operations, PROJECT_OPS);
    assert_eq!(global.operations, vec![MemoryOperation::List, MemoryOperation::Open]);
    assert_ne!(project.scope, global.scope);
    assert_ne!(project.targets, global.targets);
    assert_ne!(project.operations, global.operations);
    for operation in [
        MemoryOperation::Create,
        MemoryOperation::Edit,
        MemoryOperation::Delete,
        MemoryOperation::MasterSwitch,
        MemoryOperation::ItemEnable,
    ] {
        assert!(project.operations.contains(&operation), "可写夹具应声明 {operation:?}");
        assert!(!global.operations.contains(&operation), "只读夹具不应声明 {operation:?}");
    }
    assert!(global.limitation.contains("只读"));
    assert!(project.limitation.is_empty());
    let project_port = fixtures.get("fixture_project_memory").unwrap().memory().unwrap().declaration();
    let global_port = fixtures.get("fixture_global_memory").unwrap().memory().unwrap().declaration();
    assert!(!project_port.binds_account);
    assert!(global_port.binds_account);
    let home = Path::new("fixture-home");
    let project = Path::new("fixture-project");
    let resolved = fixtures
        .get("fixture_project_memory")
        .unwrap()
        .memory()
        .unwrap()
        .directory(crate::native::adapter::Scope::Project, home, Some(project))
        .unwrap();
    assert_eq!(resolved, project.join("fixture-memory"));
    let global_resolved = fixtures
        .get("fixture_global_memory")
        .unwrap()
        .memory()
        .unwrap()
        .directory(crate::native::adapter::Scope::Global, home, None)
        .unwrap();
    assert_eq!(global_resolved, home.join("fixture-memory"));

    let sessions = fixtures.get("fixture_sessions_only").unwrap();
    assert!(sessions.history_supported());
    assert_eq!(sessions.descriptor().history.state, "available");
    assert!(sessions.memory().is_none());
    assert!(sessions.descriptor().management.memory.is_none());

    let unverified = fixtures.get("fixture_unverified_memory").unwrap();
    let declaration = unverified.memory().unwrap().declaration();
    assert_eq!(declaration.unverified_reason, "尚未核实独立记忆存储");
    assert!(!declaration.scope.declared());
    assert!(declaration.operations.is_empty());
    assert!(unverified.descriptor().management.memory.is_none());
    let json = serde_json::to_value(unverified.descriptor()).unwrap();
    assert!(json["management"].get("memory").is_none());
    assert!(!json.to_string().contains("尚未核实"));

    // A complete declaration still publishes; an unresolvable directory is a
    // per-target runtime outcome reported by directory(), not a hidden entry.
    let unresolved = fixtures.get("fixture_memory_unresolved").unwrap();
    assert!(unresolved.memory().is_some(), "夹具仍有记忆端口");
    assert!(unresolved.descriptor().management.memory.is_some(), "完整声明仍发布记忆入口");
    assert_eq!(
        unresolved
            .memory()
            .unwrap()
            .directory(crate::native::adapter::Scope::Project, home, Some(project))
            .unwrap_err(),
        "记忆目录当前不可用"
    );

    for id in [
        "fixture_memory_no_scope",
        "fixture_memory_no_operation",
        "fixture_memory_reason_blocks",
    ] {
        let adapter = fixtures.get(id).unwrap();
        assert!(adapter.memory().is_some(), "{id} 仍有记忆端口");
        assert!(adapter.descriptor().management.memory.is_none(), "{id} 不应出现记忆入口");
    }
    assert_eq!(
        fixtures.get("fixture_memory_reason_blocks").unwrap().memory().unwrap().declaration().unverified_reason,
        "位置尚未核实"
    );
}

#[test]
fn published_management_matches_runtime_ports() {
    for adapter in Registry::builtins().iter() {
        let descriptor = crate::adapters::PublishedDescriptor::from_adapter(adapter);
        let accounts = adapter.accounts().map(|a| a.capability());
        let manual = adapter.native_quota().is_some();
        if manual {
            let native = adapter.accounts().expect("native quota requires a login observer");
            assert!(native.show_native_logins(), "{}", adapter.id());
            assert!(descriptor.descriptor.management.accounts);
        }
        if descriptor.descriptor.management.accounts {
            assert!(accounts.is_some(), "{} missing account port", adapter.id());
        }
        let acp = descriptor.descriptor.acp;
        if acp.state == "supported" {
            assert_eq!(acp.evidence, "interactive", "{}", adapter.id());
        }
        if std::env::var_os("CLIORA_PRINT_CAPABILITIES").is_some() {
            println!("CLIORA_PORTS {}", serde_json::json!({
                "id": adapter.id(),
                "descriptor": descriptor,
                "observer": adapter.accounts().is_some_and(|a| a.show_native_logins()),
                "managed": accounts.is_some_and(|a| a.managed_login),
                "nativeQuota": manual,
                "official": adapter.official_usage().is_some(),
                "remoteHistory": adapter.remote_history_layout().is_some()
            }));
        }
    }
}