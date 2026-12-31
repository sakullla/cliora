use super::*;

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::accounts::{AccountState, AuthAccount, NativeContext};
use crate::adapters::memory::{
    MemoryDeclaration, MemoryOperation, MemoryScope, MemoryTargetDimension,
};
use crate::adapters::{CliAdapter, Registry};
use crate::credentials::CredentialStore;
use crate::database::Database;
use crate::native::adapter::Scope;

const FULL: &[MemoryOperation] = &[
    MemoryOperation::List,
    MemoryOperation::Open,
    MemoryOperation::Create,
    MemoryOperation::Edit,
    MemoryOperation::Delete,
    MemoryOperation::MasterSwitch,
    MemoryOperation::ItemEnable,
];
const READ: &[MemoryOperation] = &[MemoryOperation::List, MemoryOperation::Open];
const ACCOUNT: &[MemoryTargetDimension] = &[MemoryTargetDimension::Account];
const PROJECT_DIM: &[MemoryTargetDimension] = &[MemoryTargetDimension::Project];
const NO_TARGET: &[MemoryTargetDimension] = &[];

struct MemoryCli {
    id: &'static str,
    location: &'static str,
    read_only: bool,
    binds_account: bool,
    global: bool,
    project: bool,
    /// Read-only store scan fixtures: (label, scope, directory name under home).
    stores: &'static [(&'static str, Scope, &'static str)],
}

const WRITABLE: MemoryCli = MemoryCli {
    id: "fixture_memory_write",
    location: "cliora-memory",
    read_only: false,
    binds_account: true,
    global: true,
    project: false,
    stores: &[],
};
const OTHER: MemoryCli = MemoryCli {
    id: "fixture_memory_other",
    location: "cliora-memory-other",
    read_only: false,
    binds_account: true,
    global: true,
    project: false,
    stores: &[],
};
const READ_ONLY: MemoryCli = MemoryCli {
    id: "fixture_memory_readonly",
    location: "cliora-memory-readonly",
    read_only: true,
    binds_account: false,
    global: true,
    project: false,
    stores: &[],
};
const SHARED: MemoryCli = MemoryCli {
    id: "fixture_memory_shared",
    location: "cliora-memory-shared",
    read_only: false,
    binds_account: false,
    global: true,
    project: false,
    stores: &[],
};
const PROJECT: MemoryCli = MemoryCli {
    id: "fixture_memory_project",
    location: "cliora-memory",
    read_only: false,
    binds_account: false,
    global: false,
    project: true,
    stores: &[],
};
const PROMPTS: MemoryCli = MemoryCli {
    id: "fixture_memory_prompts",
    location: "declared/prompts",
    read_only: false,
    binds_account: false,
    global: true,
    project: false,
    stores: &[],
};

impl MemoryCli {
    fn base<'a>(&self, scope: Scope, home: &'a Path, project: Option<&'a Path>) -> &'a Path {
        match scope {
            Scope::Project => project.unwrap_or(home),
            Scope::Global => home,
        }
    }

    fn declared(&self) -> MemoryDeclaration {
        MemoryDeclaration {
            scope: MemoryScope {
                global: self.global,
                project: self.project,
            },
            targets: if self.binds_account {
                ACCOUNT
            } else if self.project && !self.global {
                PROJECT_DIM
            } else {
                NO_TARGET
            },
            operations: if self.read_only { READ } else { FULL },
            unverified_reason: "",
            limitation: if self.read_only {
                "只读存储，不能新建、编辑、删除或启停"
            } else {
                ""
            },
            binds_account: self.binds_account,
        }
    }
}

impl crate::adapters::memory::MemoryAdapter for MemoryCli {
    fn declaration(&self) -> MemoryDeclaration {
        self.declared()
    }

    fn directory(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Result<PathBuf, String> {
        Ok(self.base(scope, home, project).join(self.location))
    }

    fn existing_stores(&self, home: &Path) -> Vec<crate::adapters::memory::MemoryStoreRef> {
        if self.id == "fixture_memory_performance" {
            MEMORY_ENUM_COUNT.with(|count| count.set(count.get() + 1));
        }
        self.stores
            .iter()
            .filter_map(|(label, scope, name)| {
                let directory = self.base(*scope, home, None).join(name);
                crate::adapters::memory::store_present(&directory).then(|| {
                    crate::adapters::memory::MemoryStoreRef {
                        scope: *scope,
                        project_path: None,
                        label: (*label).to_owned(),
                        directory,
                    }
                })
            })
            .collect()
    }
}

impl crate::adapters::plugins::PluginAdapter for MemoryCli {
    fn capability(&self) -> crate::adapters::plugins::PluginCapability {
        crate::adapters::plugins::PluginCapability {
            version: "fixture",
            sources: "none",
            actions: Vec::new(),
            project: self.project,
            detail: "fixture",
        }
    }

    fn command_args(
        &self,
        _action: &str,
        _source: &str,
        _project: bool,
    ) -> Result<Vec<String>, String> {
        Err("夹具不执行插件命令".into())
    }

    fn snapshot_files(
        &self,
        home: &Path,
        _target: &crate::resources::plugins::PluginTarget,
    ) -> Vec<PathBuf> {
        vec![home.join("declared").join("prompts")]
    }
}

impl crate::adapters::agents::AgentAdapter for MemoryCli {
    fn capability(&self) -> crate::adapters::agents::AgentCapability {
        crate::adapters::agents::AgentCapability {
            version: "fixture",
            supported: true,
            format: "md",
            detail: "fixture",
            template: "",
        }
    }

    fn root(&self, scope: Scope, home: &Path, project: Option<&Path>) -> Result<PathBuf, String> {
        Ok(self
            .base(scope, home, project)
            .join("declared")
            .join("agents"))
    }
}

impl CliAdapter for MemoryCli {
    fn id(&self) -> &'static str {
        self.id
    }
    fn name(&self) -> &'static str {
        self.id
    }
    fn command(&self) -> &'static str {
        "fixture-memory"
    }
    fn npm_package(&self) -> &'static str {
        ""
    }
    fn version_identity(&self, _basename: &str, _output: &str) -> bool {
        false
    }
    fn native_files(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
        _known: bool,
    ) -> Vec<crate::native::adapter::NativeFile> {
        let base = self.base(scope, home, project);
        vec![
            crate::native::adapter::NativeFile {
                role: "settings",
                path: base
                    .join("declared")
                    .join("config.json")
                    .display()
                    .to_string(),
                format: "json",
                writable: true,
                reason: None,
                sensitive: false,
            },
            crate::native::adapter::NativeFile {
                role: "auth",
                path: base
                    .join("declared")
                    .join("auth.json")
                    .display()
                    .to_string(),
                format: "json",
                writable: true,
                reason: None,
                sensitive: true,
            },
        ]
    }
    fn interface_formats(&self) -> &'static [&'static str] {
        &[]
    }
    fn file_kind(&self, _role: &str) -> Result<crate::native::format::FileKind, String> {
        Err("夹具不提供原生文件".into())
    }
    fn connection_documents(
        &self,
        _connection: &crate::native::profile::Connection,
        _scope: Scope,
    ) -> Result<BTreeMap<String, serde_json::Value>, String> {
        Ok(BTreeMap::new())
    }
    fn write_connection_secret(
        &self,
        _profile: &crate::native::profile::RegisteredProfile,
        _scope: Scope,
        _credentials: &dyn CredentialStore,
        _secrets: &mut crate::native::apply::NativeSecrets,
    ) -> Result<(), String> {
        Ok(())
    }
    fn has_native_secret(&self, _role: &str, _root: &serde_json::Value) -> bool {
        false
    }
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
    fn install_guidance(&self) -> (&'static str, &'static str) {
        ("", "")
    }
    fn memory(&self) -> Option<&dyn crate::adapters::memory::MemoryAdapter> {
        Some(self)
    }
    fn plugins(&self) -> Option<&dyn crate::adapters::plugins::PluginAdapter> {
        Some(self)
    }
    fn agents(&self) -> Option<&dyn crate::adapters::agents::AgentAdapter> {
        Some(self)
    }
    fn rule_path(&self, scope: Scope, home: &Path, project: Option<&Path>) -> Option<PathBuf> {
        Some(
            self.base(scope, home, project)
                .join("declared")
                .join("RULE.md"),
        )
    }
    fn uses_rule_catalog(&self, _scope: Scope) -> bool {
        true
    }
    fn rule_file_specs(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Result<Vec<crate::adapters::RuleFileSpec>, String> {
        Ok(vec![crate::adapters::RuleFileSpec {
            id: "declared-rule".into(),
            path: self
                .base(scope, home, project)
                .join(self.location)
                .join("RULE.md"),
            name: "RULE.md".into(),
            kind: "mdc",
            enabled: true,
            writable: true,
            detail: "",
        }])
    }
    fn skill_root(&self, scope: Scope, home: &Path, project: Option<&Path>) -> Option<PathBuf> {
        Some(
            self.base(scope, home, project)
                .join("declared")
                .join("skills"),
        )
    }
    fn mcp_location(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Option<crate::adapters::McpLocation> {
        Some(crate::adapters::McpLocation {
            path: self
                .base(scope, home, project)
                .join("declared")
                .join("mcp.json"),
            kind: crate::native::format::FileKind::Json,
            root: "mcpServers",
            child: None,
        })
    }
    fn history_sources(&self, home: &Path) -> Result<Vec<crate::history::HistorySource>, String> {
        if self.id == "fixture_memory_performance" {
            HISTORY_SOURCE_COUNT.with(|count| count.set(count.get() + 1));
        }
        Ok(vec![crate::history::HistorySource {
            native_title: None,
            path: home.join("declared").join("sessions").join("log.jsonl"),
            native_id: None,
            fingerprint: String::new(),
            fingerprint_error: None,
        }])
    }
}

struct Store(Mutex<HashMap<String, String>>);

impl CredentialStore for Store {
    fn put(&self, key: &str, value: &str) -> Result<(), String> {
        self.0.lock().unwrap().insert(key.into(), value.into());
        Ok(())
    }
    fn get(&self, key: &str) -> Result<String, String> {
        self.0
            .lock()
            .unwrap()
            .get(key)
            .cloned()
            .ok_or_else(|| "missing".into())
    }
    fn delete(&self, key: &str) -> Result<(), String> {
        self.0.lock().unwrap().remove(key);
        Ok(())
    }
}

struct Harness {
    #[allow(dead_code)]
    temp: tempfile::TempDir,
    db: Database,
    store: Store,
    registry: Registry,
    home: PathBuf,
}

fn harness() -> Harness {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    let home = temp.path().join("home");
    fs::create_dir_all(&home).unwrap();
    Harness {
        temp,
        db,
        store: Store(Mutex::new(HashMap::new())),
        registry: Registry::with_adapters(vec![
            &WRITABLE, &OTHER, &READ_ONLY, &SHARED, &PROJECT, &PROMPTS,
        ])
        .unwrap(),
        home,
    }
}

fn memory_target(
    tool: &str,
    scope: Scope,
    project: Option<&Path>,
    context: Option<&str>,
) -> MemoryTarget {
    MemoryTarget {
        tool_id: tool.into(),
        scope,
        project_path: project.map(|path| path.display().to_string()),
        context_id: context.map(str::to_owned),
        store_directory: None,
    }
}

fn save(
    harness: &Harness,
    target: MemoryTarget,
    id: &str,
    text: &str,
    baseline: &str,
    confirm: bool,
) -> Result<MemoryDocument, String> {
    save_memory(
        &harness.db,
        &harness.store,
        &harness.registry,
        &harness.home,
        &MemorySave {
            target,
            id: id.into(),
            text: text.into(),
            baseline: baseline.into(),
            expected_exists: Some(confirm || !baseline.is_empty()),
            copy_source: None,
            confirm_external: confirm,
        },
    )
}

fn write_declared(
    adapter: &dyn CliAdapter,
    home: &Path,
    scope: Scope,
    project: Option<&Path>,
) -> Vec<(PathBuf, String)> {
    let prompts = adapter.plugins().unwrap().snapshot_files(
        home,
        &crate::resources::plugins::PluginTarget {
            tool_id: adapter.id().into(),
            scope,
            project_path: project.map(|path| path.display().to_string()),
            context_id: None,
        },
    );
    let mut files = vec![
        (
            adapter.rule_path(scope, home, project).unwrap(),
            "rule-sentinel\n".into(),
        ),
        (
            adapter.rule_file_specs(scope, home, project).unwrap()[0]
                .path
                .clone(),
            "catalog-rule-sentinel\n".into(),
        ),
        (
            adapter
                .skill_root(scope, home, project)
                .unwrap()
                .join("SKILL.md"),
            "skill-sentinel\n".into(),
        ),
        (
            adapter.mcp_location(scope, home, project).unwrap().path,
            "mcp-sentinel\n".into(),
        ),
        (
            adapter
                .agents()
                .unwrap()
                .root(scope, home, project)
                .unwrap()
                .join("agent.md"),
            "agent-sentinel\n".into(),
        ),
        (
            adapter
                .history_sources(home)
                .unwrap()
                .into_iter()
                .next()
                .unwrap()
                .path,
            "history-sentinel\n".into(),
        ),
        (prompts[0].join("note.md"), "prompt-sentinel\n".into()),
    ];
    for native in adapter.native_files(scope, home, project, true) {
        files.push((
            PathBuf::from(native.path),
            format!("{}-sentinel\n", native.role),
        ));
    }
    for (path, text) in &files {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, text).unwrap();
    }
    files
}

fn assert_unchanged(files: &[(PathBuf, String)]) {
    for (path, text) in files {
        assert_eq!(
            fs::read_to_string(path).unwrap(),
            *text,
            "{}",
            path.display()
        );
    }
}

fn count(db: &Database, table: &str) -> i64 {
    db.with_connection(|conn| {
        conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
            row.get(0)
        })
        .map_err(|error| error.to_string())
    })
    .unwrap()
}

fn counts(db: &Database) -> (i64, i64, i64, i64) {
    (
        count(db, "library_items"),
        count(db, "auth_accounts"),
        count(db, "skill_packages"),
        count(db, "mcp_definitions"),
    )
}

fn insert_account(db: &Database, tool: &str, context_id: &str, home: &Path) {
    let context = NativeContext {
        id: context_id.into(),
        tool_id: tool.into(),
        root: home.join("accounts").join(context_id),
        config_root: home.join("declared").join("config-root"),
        auth_files: vec![home.join("declared").join("auth.json")],
        history_roots: vec![home.join("declared").join("sessions")],
        resource_root: home.join("declared").join("resources"),
        environment: BTreeMap::new(),
        remove_environment: Vec::new(),
        cli_args: Vec::new(),
    };
    let account = AuthAccount {
        id: format!("account-{context_id}"),
        tool_id: tool.into(),
        provider: "fixture".into(),
        label: "fixture".into(),
        version: 1,
        state: AccountState::SignedIn,
        identity: None,
        context: Some(context),
        retired_contexts: Vec::new(),
        pending_login: None,
        checked_at: None,
        detail: None,
    };
    let data = serde_json::to_string(&account).unwrap();
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO auth_accounts(id,tool,version,data) VALUES(?1,?2,?3,?4)",
            rusqlite::params![account.id, account.tool_id, account.version, data],
        )
        .map_err(|error| error.to_string())?;
        Ok(())
    })
    .unwrap();
}

fn account_json(db: &Database, id: &str) -> String {
    db.with_connection(|conn| {
        conn.query_row("SELECT data FROM auth_accounts WHERE id=?1", [id], |row| {
            row.get(0)
        })
        .map_err(|error| error.to_string())
    })
    .unwrap()
}

#[test]
fn copying_a_memory_validates_both_adapter_paths_and_never_edits_the_source() {
    let harness = harness();
    let source = memory_target(WRITABLE.id, Scope::Global, None, None);
    let target = memory_target(OTHER.id, Scope::Global, None, None);
    let original = save(&harness, source.clone(), "note", "original", "", false).unwrap();
    let mut request = MemorySave {
        target,
        id: "note".into(),
        text: "edited copy".into(),
        baseline: String::new(),
        expected_exists: Some(false),
        copy_source: Some(MemoryReadRequest { target: source.clone(), id: "note".into() }),
        confirm_external: false,
    };
    let copy = |request: &MemorySave| {
        save_memory(&harness.db, &harness.store, &harness.registry, &harness.home, request)
    };
    let saved = copy(&request).unwrap();
    assert_ne!(original.path, saved.path);
    assert_eq!(fs::read_to_string(saved.path).unwrap(), "edited copy");
    request.target = source;
    request.expected_exists = Some(true);
    request.baseline = "original".into();
    request.confirm_external = true;
    assert!(copy(&request).is_err());
    assert_eq!(fs::read_to_string(original.path).unwrap(), "original");
}

#[test]
fn confirmed_memory_write_is_bound_to_the_preview_even_after_delete_or_recreation() {
    let harness = harness();
    let target = memory_target(WRITABLE.id, Scope::Global, None, None);
    let inspect = |id| read_memory_if_present(
        &harness.db, &harness.registry, &harness.home, &target, id,
    );
    assert!(inspect("note").unwrap().is_none());
    assert!(inspect("../invalid").is_err());
    let saved = save(&harness, target.clone(), "note", "", "", false).unwrap();
    assert_eq!(inspect("note").unwrap().unwrap().text, "");
    assert!(save(&harness, target.clone(), "note", "new", "", false).is_err());
    fs::write(&saved.path, "unseen update").unwrap();
    assert!(save(&harness, target.clone(), "note", "new", "", true).is_err());
    assert_eq!(fs::read_to_string(&saved.path).unwrap(), "unseen update");
    save(&harness, target.clone(), "note", "new", "unseen update", true).unwrap();
    fs::remove_file(&saved.path).unwrap();
    assert!(save(&harness, target.clone(), "note", "redo", "new", true).is_err());
    assert!(!Path::new(&saved.path).exists());
    fs::write(&saved.path, [0xff]).unwrap();
    assert!(inspect("note").is_err());
}

#[test]
fn create_reread_stays_on_that_account_and_cli() {
    let harness = harness();
    let adapter = harness.registry.get(WRITABLE.id).unwrap();
    let declared = write_declared(adapter, &harness.home, Scope::Global, None);
    insert_account(&harness.db, WRITABLE.id, "acct-a", &harness.home);
    let before_account = account_json(&harness.db, "account-acct-a");
    let before_counts = counts(&harness.db);
    let missing = memory_target(WRITABLE.id, Scope::Global, None, Some("missing"));
    assert!(save(&harness, missing, "note", "alpha memory", "", false).is_err());
    assert!(!harness
        .home
        .join(WRITABLE.location)
        .join("missing")
        .exists());

    let bound = memory_target(WRITABLE.id, Scope::Global, None, Some("acct-a"));
    let saved = save(&harness, bound.clone(), "note", "alpha memory", "", false).unwrap();
    let opened = read_memory(
        &harness.db,
        &harness.registry,
        &harness.home,
        &bound,
        "note",
    )
    .unwrap();
    assert_eq!(opened.text, "alpha memory");
    assert_eq!(saved.text, opened.text);
    assert_eq!(fs::read_to_string(&saved.path).unwrap(), "alpha memory");
    assert!(saved.path.contains("acct-a"));
    assert!(!saved.path.contains("_unbound"));
    assert!(!Path::new(&saved.path).starts_with(harness.home.join("declared")));
    let listed = list_memories(&harness.db, &harness.registry, &harness.home, &bound).unwrap();
    assert!(listed.operations.contains(&MemoryOperation::Create));
    assert_eq!(listed.entries.len(), 1);

    let other = memory_target(OTHER.id, Scope::Global, None, None);
    assert!(
        list_memories(&harness.db, &harness.registry, &harness.home, &other)
            .unwrap()
            .entries
            .is_empty()
    );
    assert!(read_memory(
        &harness.db,
        &harness.registry,
        &harness.home,
        &other,
        "note"
    )
    .is_err());
    let other_bound = memory_target(OTHER.id, Scope::Global, None, Some("acct-a"));
    assert!(read_memory(
        &harness.db,
        &harness.registry,
        &harness.home,
        &other_bound,
        "note"
    )
    .is_err());
    assert!(!harness
        .home
        .join(OTHER.location)
        .join("_unbound")
        .join("note.md")
        .exists());
    assert!(!harness
        .home
        .join(OTHER.location)
        .join("acct-a")
        .join("note.md")
        .exists());

    let unbound = memory_target(WRITABLE.id, Scope::Global, None, None);
    assert!(
        list_memories(&harness.db, &harness.registry, &harness.home, &unbound)
            .unwrap()
            .entries
            .is_empty()
    );
    save(&harness, unbound.clone(), "note", "beta memory", "", false).unwrap();
    assert_eq!(
        read_memory(
            &harness.db,
            &harness.registry,
            &harness.home,
            &bound,
            "note"
        )
        .unwrap()
        .text,
        "alpha memory"
    );
    assert_eq!(
        read_memory(
            &harness.db,
            &harness.registry,
            &harness.home,
            &unbound,
            "note"
        )
        .unwrap()
        .text,
        "beta memory"
    );
    assert_eq!(fs::read_to_string(&saved.path).unwrap(), "alpha memory");
    assert_unchanged(&declared);
    assert_eq!(account_json(&harness.db, "account-acct-a"), before_account);
    assert!(!before_account.contains("alpha memory"));
    assert_eq!(counts(&harness.db), before_counts);
}

thread_local! {
    static MEMORY_ENUM_COUNT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static HISTORY_SOURCE_COUNT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

