use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::Mutex;

use serde_json::{json, Value};

use super::*;
use crate::adapters::{CliAdapter,InstallLine,Registry};
use crate::native::adapter;

struct Sixth;
static SIXTH: Sixth = Sixth;

impl CliAdapter for Sixth {
    fn configuration(&self) -> Option<&dyn crate::adapters::configuration::ConfigurationAdapter> { Some(self) }
    fn portable_root_fields(&self, role: &str) -> &'static [&'static str] {
        if role == "settings" { &["model", "models", "temperature", "provider", "baseUrl", "interfaceFormat", "unknown"] } else { &[] }
    }
    fn accounts(&self)->Option<&dyn crate::adapters::accounts::AccountAdapter> {Some(self)}
    fn plugins(&self)->Option<&dyn crate::adapters::plugins::PluginAdapter> {Some(self)}
    fn agents(&self)->Option<&dyn crate::adapters::agents::AgentAdapter> {Some(self)}

    fn id(&self) -> &'static str {
        "sixth_fixture"
    }
    fn name(&self) -> &'static str {
        "Sixth fixture"
    }
    fn command(&self) -> &'static str {
        "sixth_fixture"
    }
    fn npm_package(&self) -> &'static str {
        "@fixture/sixth"
    }
    fn npm_script_dependencies(&self) -> &'static [&'static str] { &["@fixture/native"] }
    fn install_lines(&self) -> Vec<InstallLine> {
        vec![
            InstallLine { major: 1, npm_package: "@fixture/sixth-one", npm_entry: Some("node_modules/@fixture/sixth-one/bin/cli") },
            InstallLine { major: 2, npm_package: "@fixture/sixth-two", npm_entry: Some("node_modules/@fixture/sixth-two/bin/cli") },
        ]
    }
    fn version_probe_environment(&self) -> &'static [(&'static str, &'static str)] { &[("CLIORA_FIXTURE_PROBE", "yes")] }
    fn latest_version_url(&self) -> Option<String> { Some("https://example.invalid/sixth/releases".into()) }
    fn parse_latest_version(&self, text: &str) -> Option<String> { text.strip_prefix("release=").map(str::to_owned) }
    fn version_identity(&self, _: &str, output: &str) -> bool {
        output.contains("sixth_fixture")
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
            home.join(".sixth/settings.json"),
            FileKind::Json,
            known,
            None,
            false,
        )]
    }
    fn interface_formats(&self) -> &'static [&'static str] {
        &["openai_responses"]
    }
    fn file_kind(&self, role: &str) -> Result<FileKind, String> {
        if role == "settings" {
            Ok(FileKind::Json)
        } else {
            Err("unsupported role".into())
        }
    }
    fn empty_entry_collections(&self, role: &str) -> &'static [&'static str] {
        if role == "settings" { &["connections", "models"] } else { &[] }
    }
    fn connection_documents(
        &self,
        connection: &Connection,
        _: Scope,
    ) -> Result<BTreeMap<String, Value>, String> {
        Ok(BTreeMap::from([(
            "settings".into(),
            json!({"model": connection.model}),
        )]))
    }
    fn connection_documents_for_existing(&self, connection: &Connection, scope: Scope, existing: &BTreeMap<String, Value>) -> Result<BTreeMap<String, Value>, String> {
        let mut overlay = self.connection_documents(connection, scope)?;
        if !connection.model_records.is_empty() {
            let mut models = existing.get("settings").and_then(|root| root.get("models")).cloned().unwrap_or_else(|| json!({}));
            for record in &connection.model_records {
                if let Some(model) = models.get_mut(&record.id) { crate::adapters::assign_existing_fields(model, &record.fields); }
            }
            overlay.get_mut("settings").unwrap()["models"] = models;
        }
        Ok(overlay)
    }
    fn write_connection_secret(
        &self,
        _: &RegisteredProfile,
        _: Scope,
        _: &dyn CredentialStore,
        _: &mut NativeSecrets,
    ) -> Result<(), String> {
        Ok(())
    }
    fn has_native_secret(&self, _: &str, _: &Value) -> bool {
        false
    }
    fn inspect_values(&self, settings: &Value, _: &Value, _: &Value) -> InspectionFields {
        InspectionFields {
            model: settings
                .get("model")
                .and_then(Value::as_str)
                .map(str::to_owned),
            ..InspectionFields::default()
        }
    }
    fn launch_args(&self, session: Option<&str>, mode: LaunchMode) -> Result<Vec<String>, String> {
        if mode == LaunchMode::Yolo {
            return Err("sixth fixture does not support YOLO".into());
        }
        Ok(session
            .map(|id| vec!["--resume".into(), id.into()])
            .unwrap_or_default())
    }
    fn install_guidance(&self) -> (&'static str, &'static str) {
        ("https://example.invalid/sixth", "fixture only")
    }
}

#[derive(Default)]
struct MemoryCredentials(Mutex<HashMap<String, String>>);

impl CredentialStore for MemoryCredentials {
    fn put(&self, id: &str, secret: &str) -> Result<(), String> {
        self.0.lock().unwrap().insert(id.into(), secret.into());
        Ok(())
    }
    fn get(&self, id: &str) -> Result<String, String> {
        self.0
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or("missing".into())
    }
    fn delete(&self, id: &str) -> Result<(), String> {
        self.0.lock().unwrap().remove(id);
        Ok(())
    }
}

#[test]
fn sixth_adapter_uses_the_same_probe_native_transaction_and_launch_orchestration() {
    let registry =
        Registry::with_adapters(vec![&CODEX, &CLAUDE, &GROK, &PI, &OPENCODE, &SIXTH]).unwrap();
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    let executable = if cfg!(windows) {
        home.join("sixth_fixture.ps1")
    } else {
        home.join("sixth_fixture")
    };
    if cfg!(windows) {
        std::fs::write(&executable, "if ($env:CLIORA_FIXTURE_PROBE -ne 'yes') { exit 1 }; Write-Output 'sixth_fixture 1.0.0'\n").unwrap();
    } else {
        std::fs::write(&executable, "#!/bin/sh\n[ \"$CLIORA_FIXTURE_PROBE\" = yes ] || exit 1\necho 'sixth_fixture 1.0.0'\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
    }
    let probe = adapter::probe_registered(
        &registry,
        "sixth_fixture",
        Some(&executable),
        home,
        None,
        Scope::Global,
    )
    .unwrap();
    assert_eq!(probe.native_writes.state, "supported");
    assert_eq!(probe.installations[0].version.as_deref(), Some("1.0.0"));
    let native = registered_file(
        &registry,
        "sixth_fixture",
        "settings",
        Scope::Global,
        home,
        None,
        true,
    )
    .unwrap();
    let path = Path::new(&native.path);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, r#"{"untouched":true,"model":"old","connections":{"stale":{},"keep":{"url":"https://example.test"}},"unrelated":{}}"#).unwrap();
    let baseline = read_registered_file(
        &registry,
        "sixth_fixture",
        "settings",
        Scope::Global,
        home,
        None,
        true,
    )
    .unwrap();
    let db = Database::open(&home.join("test.db")).unwrap();
    let credentials = MemoryCredentials::default();
    let outcome = apply_registered_fields(
        &registry,
        "sixth_fixture",
        "settings",
        Scope::Global,
        home,
        None,
        "1.0.0",
        &db,
        &credentials,
        baseline,
        vec![FieldChange {
            path: vec!["model".into()],
            value: Some(json!("new")),
        }],
        |_| Ok(()),
    )
    .unwrap();
    assert_eq!(outcome.status, "written_for_next_session");
    let text = read_registered_file(
        &registry,
        "sixth_fixture",
        "settings",
        Scope::Global,
        home,
        None,
        true,
    )
    .unwrap();
    let value: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(value["model"], "new");
    assert_eq!(value["untouched"], true);
    let common = crate::native::profile::save_registered_common(
        &db,
        &registry,
        crate::native::profile::RegisteredCommon {
            revision: String::new(),
            tool: "sixth_fixture".into(),
            version: 0,
            files: BTreeMap::from([("settings".into(), "{\"inherited\":true}".into())]),
        },
        None,
    )
    .unwrap();
    assert_eq!(common.version, 1);
    let imported = crate::native::intake::prepare_registered_import(
        &registry,
        "sixth_fixture",
        BTreeMap::from([("settings".into(), text.clone())]),
        &credentials,
    )
    .unwrap();
    assert_eq!(imported.inspection.model.as_deref(), Some("new"));
    let named = crate::native::profile::save_registered_profile(
        &db,
        &registry,
        RegisteredProfile {
            editing: None,
            revision: String::new(),
            id: String::new(),
            tool: "sixth_fixture".into(),
            name: "fixture profile".into(),
            version: 0,
            inherit_common: true,
            files: BTreeMap::from([("settings".into(), "{\"model\":\"named\"}".into())]),
            suppressed: BTreeMap::new(),
            connection: Some(Connection {
                provider_id: "fixture".into(),
                interface_format: "openai_responses".into(),
                base_url: "https://fixture.invalid/v1".into(),
                model: "named-from-connection".into(),
                secret_ref: None,
                auth_env_var: None,
                model_records: Vec::new(),
            }),
            authentication: crate::native::profile::ProfileAuthentication::Native,
            native_credentials: BTreeMap::new(),
        },
        None,
    )
    .unwrap();
    assert_eq!(named.version, 1);
    assert_eq!(
        crate::native::profile::get_registered_profile(&db, &named.id)
            .unwrap()
            .tool,
        "sixth_fixture"
    );
    assert_eq!(
        crate::native::profile::list_registered_profiles(&db, "sixth_fixture")
            .unwrap()
            .len(),
        1
    );
    let applied = crate::native::apply::apply_registered_profile(
        &registry,
        &db,
        &credentials,
        "sixth_fixture",
        &named.id,
        Scope::Global,
        home,
        None,
        Some(&executable),
        true,
    )
    .unwrap();
    assert_eq!(applied.status, "written_for_next_session");
    let applied_text = read_registered_file(
        &registry,
        "sixth_fixture",
        "settings",
        Scope::Global,
        home,
        None,
        true,
    )
    .unwrap();
    let applied_value: Value = serde_json::from_str(&applied_text).unwrap();
    assert_eq!(applied_value["model"], "named-from-connection");
    assert_eq!(applied_value["inherited"], true);
    assert_eq!(applied_value["untouched"], true);
    assert!(applied_value["connections"].get("stale").is_none());
    assert_eq!(applied_value["connections"]["keep"]["url"], "https://example.test");
    assert_eq!(applied_value["unrelated"], json!({}));
    let binding = crate::native::apply::get_registered_binding(&db, "sixth_fixture", "global")
        .unwrap()
        .unwrap();
    assert_eq!(binding.profile_id, named.id);
    assert_eq!(binding.tool, "sixth_fixture");
    assert_eq!(binding.applied_summary.as_ref().unwrap().model.as_deref(), Some("named-from-connection"));
    assert_eq!(binding.applied_profile.as_ref().unwrap().model_summary.as_ref().unwrap().model, "named-from-connection");
    let incompatible = Connection {
        provider_id: "fixture".into(),
        interface_format: "anthropic_messages".into(),
        base_url: "https://fixture.invalid/v1".into(),
        model: "m".into(),
        secret_ref: None,
        auth_env_var: None,
        model_records: Vec::new(),
    };
    let check = crate::native::models::test_registered_connection(
        &registry,
        "sixth_fixture",
        &incompatible,
        &credentials,
        false,
    );
    assert_eq!(check.format.state, "failed");
    assert_eq!(check.model_request.state, "skipped");
    assert_eq!(
        plan_launch(
            &registry,
            "sixth_fixture",
            "1.0.0",
            Some("session 01"),
            false,
            LaunchMode::Normal
        )
        .unwrap(),
        ["--resume", "session 01"]
    );
    assert!(plan_launch(&registry, "sixth_fixture", "1.0.0", None, false, LaunchMode::Yolo).is_err());
    assert!(plan_launch(
        &registry,
        "sixth_fixture",
        "1.1.0",
        None,
        false,
        LaunchMode::Normal
    )
    .is_ok());
    assert!(plan_launch(&registry, "sixth_fixture", "", None, false, LaunchMode::Normal).is_err());
    assert!(
        adapter::probe_registered(&registry, "unregistered", None, home, None, Scope::Global)
            .is_err()
    );
    assert!(plan_launch(&registry, "unregistered", "1.0.0", None, false, LaunchMode::Normal).is_err());
    assert!(apply_registered_fields(
        &registry,
        "unregistered",
        "settings",
        Scope::Global,
        home,
        None,
        "1.0.0",
        &db,
        &credentials,
        text,
        vec![],
        |_| Ok(())
    )
    .is_err());
    assert!(crate::native::profile::save_registered_profile(
        &db,
        &registry,
        RegisteredProfile {
            editing: None,
            revision: String::new(),
            id: String::new(),
            tool: "unregistered".into(),
            name: "blocked".into(),
            version: 0,
            inherit_common: false,
            files: BTreeMap::new(),
            suppressed: BTreeMap::new(),
            connection: None,
            authentication: crate::native::profile::ProfileAuthentication::Native,
            native_credentials: BTreeMap::new(),
        },
        None
    )
    .is_err());
    // Direct file editing also uses the open adapter contract, complete native
    // text, and the transaction boundary without creating a profile.
    let target = home.join(".sixth/settings.json");
    let original = "{\n  \"model\": \"old\",\n  \"untouched\": true\n}\n";
    let external = original.replace("true", "false");
    std::fs::write(&target, &external).unwrap();
    let edited = original.replace("old", "direct");
    save_registered_text(&registry, "sixth_fixture", "settings", Scope::Global, home, None, "1.0.0", &db, &credentials, original, &edited).unwrap();
    let actual = std::fs::read_to_string(&target).unwrap();
    assert!(actual.contains("direct") && actual.contains("false"));
    assert!(crate::native::apply::get_registered_binding(&db, "sixth_fixture", "global").unwrap().is_none());
    assert_eq!(crate::native::profile::list_registered_profiles(&db, "sixth_fixture").unwrap().len(), 1);
    assert!(save_registered_text(&registry, "sixth_fixture", "settings", Scope::Global, home, None, "1.0.0", &db, &credentials, original, &original.replace("old", "conflict")).is_err());
    assert!(save_registered_text(&registry, "sixth_fixture", "settings", Scope::Global, home, None, "1.0.0", &db, &credentials, &actual, "invalid json").is_err());
    assert!(save_registered_text(&registry, "sixth_fixture", "settings", Scope::Global, home, None, "", &db, &credentials, &actual, &actual).is_err());
    assert_eq!(std::fs::read_to_string(&target).unwrap(), actual);
}

impl crate::adapters::accounts::AccountAdapter for Sixth {
    fn remove_environment(&self)-> &'static [&'static str] {&["SIXTH_API_KEY"]}
    fn capability(&self)->crate::accounts::AccountCapability {crate::accounts::AccountCapability {
        browser_link: false,
        tool_id:"sixth_fixture",provider:"fixture",version:"1.2.3",managed_login:true,import_native:false,methods:vec!["browser"],reason:"fixture",identity_source:"fixture",identity_required:true,refresh_owner:"native_cli",acceptance:"synthetic",
    }}
    fn context(&self,root:std::path::PathBuf,id:String)->Result<crate::accounts::NativeContext,String> {
        Ok(crate::accounts::NativeContext{id,tool_id:"sixth_fixture".into(),config_root:root.clone(),resource_root:root.clone(),auth_files:vec![root.join("fixture-auth.json")],history_roots:vec![],environment:BTreeMap::new(),remove_environment:vec![],cli_args:vec![],root})
    }
}
impl crate::adapters::plugins::PluginAdapter for Sixth {
    fn capability(&self)->crate::adapters::plugins::PluginCapability {crate::adapters::plugins::PluginCapability {version:"1.2.3",sources:"fixture",actions:vec!["install"],project:false,detail:"fixture"}}
    fn command_args(&self,action:&str,source:&str,_project:bool)->Result<Vec<String>,String> {Ok(vec![action.into(),source.into()])}
    fn list_rows<'a>(&self,value:&'a Value)->Option<&'a Vec<Value>> {value.get("fixturePlugins").and_then(Value::as_array)}
}
impl crate::adapters::agents::AgentAdapter for Sixth {
    fn capability(&self)->crate::adapters::agents::AgentCapability {crate::adapters::agents::AgentCapability{version:"1.2.3",supported:true,format:"json",detail:"fixture",template:"{}"}}
    fn root(&self,_scope:Scope,home:&Path,_project:Option<&Path>)->Result<std::path::PathBuf,String> {Ok(home.join(".sixth"))}
    fn validate_fields(&self,value:&Value)->Result<(),String> {if value["fixtureField"]==true {Ok(())} else {Err("missing fixture field".into())}}
}
#[test]
fn sixth_cli_account_plugin_and_agent_capabilities_reach_shared_consumers() {
    let registry=Registry::with_adapters(vec![&SIXTH]).unwrap();let temp=tempfile::tempdir().unwrap();
    let catalog=crate::adapters::accounts::capabilities_registered(&registry);
    assert_eq!(catalog.len(),1);assert_eq!(catalog[0].provider,"fixture");
    let ctx=crate::accounts::context::context_at_registered(&registry,temp.path().join("context"),"sixth_fixture","fixture-context".into()).unwrap();
    assert_eq!(ctx.auth_files,[ctx.root.join("fixture-auth.json")]);
    assert!(ctx.remove_environment.contains(&"SIXTH_API_KEY".into()));
    let target=crate::resources::plugins::PluginTarget{tool_id:"sixth_fixture".into(),scope:Scope::Global,project_path:None,context_id:None};
    let plugins=crate::resources::plugins::parse_list_registered(&registry,"sixth_fixture",&json!({"fixturePlugins":[{"id":"sixth-package","enabled":true}]}),&target).unwrap();
    assert_eq!(plugins[0].id,"sixth-package");
    let source=r#"{"name":"reviewer","description":"fixture","fixtureField":true}"#;
    let agent=crate::adapters::agents::validate_registered(&registry,"sixth_fixture","json",source,"reviewer").unwrap();
    assert_eq!(agent.0,"reviewer");
    assert!(crate::adapters::agents::validate_registered(&registry,"sixth_fixture","json",r#"{"name":"reviewer","description":"fixture"}"#,"reviewer").is_err());
    assert!(registry.get("sixth_fixture").unwrap().official_usage().is_none());
}

#[test]
fn secret_mcp_support_requires_a_complete_acceptance_record() {
    use crate::adapters::secret_access::{self, SecretMcpAcceptance};
    use crate::adapters::{SecretMcpCapability, SECRET_MCP_UNSUPPORTED_REASON, SECRET_MCP_UNVERIFIED_REASON};

    let record = SecretMcpAcceptance {
        tool_id: "fixture_target",
        mapping: "fixture.json#mcpServers",
        recorded_at: "2026-11-21",
        platform: "macos-arm64",
        cli_version: "1.2.3",
        protocol: "initialize + tools/list",
        model_use: "use_secret with the referenced ids",
        cli_fallback: "use --secret <id> --executor <id>",
        evidence: "docs/verification/secret-access.md#fixture-target",
    };
    let unverified = SecretMcpCapability::unverified(SECRET_MCP_UNVERIFIED_REASON);
    // A configuration mapping alone never publishes support, and a record for a CLI
    // without a mapping cannot publish it either.
    assert_eq!(secret_access::published(&[], true, Some(record.mapping), record.tool_id), unverified);
    assert_eq!(secret_access::published(&[record], false, Some(record.mapping), record.tool_id), SecretMcpCapability::unsupported(SECRET_MCP_UNSUPPORTED_REASON));
    // A complete record for the same mapping is the only route to `supported`.
    assert!(secret_access::published(&[record], true, Some(record.mapping), record.tool_id).is_supported());
    // A changed or undeclared mapping, or a record for another target, does not carry over.
    assert_eq!(secret_access::published(&[record], true, None, record.tool_id), unverified);
    assert_eq!(secret_access::published(&[record], true, Some("another.json#mcpServers"), record.tool_id), unverified);
    assert_eq!(secret_access::published(&[record], true, Some(record.mapping), "another_target"), unverified);

    // Each placeholder below is an unobserved fact, so none may publish support.
    let placeholders: [SecretMcpAcceptance; 9] = [
        SecretMcpAcceptance { recorded_at: "", ..record },
        SecretMcpAcceptance { recorded_at: "2026-13-45", ..record },
        SecretMcpAcceptance { recorded_at: "2026-11-32", ..record },
        SecretMcpAcceptance { recorded_at: "2026-02-30", ..record },
        SecretMcpAcceptance { recorded_at: "1999-12-31", ..record },
        SecretMcpAcceptance { protocol: "", ..record },
        SecretMcpAcceptance { model_use: "  ", ..record },
        SecretMcpAcceptance { cli_fallback: "", ..record },
        SecretMcpAcceptance { evidence: "tests/fixtures/secret-access/synthetic-metadata.json", ..record },
    ];
    for placeholder in placeholders {
        assert_eq!(secret_access::published(&[placeholder], true, Some(record.mapping), record.tool_id), unverified, "{placeholder:?}");
    }

    // Every shipped record has to name a registered adapter, a mapping label and an
    // evidence anchor. The verification document is checked against the same labels
    // by `scripts/verify-secret-access.mjs`, so a changed mapping without a new
    // record fails the offline verification instead of inheriting this one.
    let registry = crate::adapters::Registry::builtins();
    for recorded in secret_access::ACCEPTANCES {
        let adapter = registry.get(recorded.tool_id).unwrap_or_else(|| panic!("{}: acceptance names an unregistered target", recorded.tool_id));
        assert!(adapter.supports_mcp(), "{}: acceptance names a CLI without an MCP mapping", recorded.tool_id);
        assert!(!recorded.mapping.trim().is_empty(), "{}: acceptance needs the mapping it covered", recorded.tool_id);
        assert_eq!(adapter.secret_mcp_mapping(), Some(recorded.mapping), "{}: the adapter must declare the recorded mapping", recorded.tool_id);
        assert!(recorded.evidence.starts_with("docs/verification/") && recorded.evidence.contains('#'), "{}: evidence must be an anchor under docs/verification", recorded.tool_id);
    }
    // Every shipped adapter either has a complete record and publishes support, or
    // keeps the CLI fallback.
    for adapter in registry.iter() {
        let recorded = secret_access::ACCEPTANCES.iter().any(|record| record.tool_id == adapter.id());
        assert_eq!(adapter.secret_mcp_capability().is_supported(), recorded, "{}", adapter.id());
    }
}

#[test]
fn the_verification_document_lists_exactly_the_targets_that_declare_a_mapping() {
    // The recorded facts live in `docs/verification/secret-access.md`. A target
    // that gains or loses a mapping has to move in that table, otherwise the
    // document would claim coverage the registry does not have.
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../docs/verification/secret-access.md");
    let text = std::fs::read_to_string(&path).unwrap();
    let mut documented: Vec<(String, String, String)> = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with('|') { continue; }
        let cells: Vec<&str> = trimmed.split('|').map(str::trim).filter(|cell| !cell.is_empty()).collect();
        // Only per-target rows start with an adapter id.
        if cells.len() < 3 || !cells[0].chars().all(|value| value.is_ascii_lowercase() || value.is_ascii_digit() || value == '_') { continue; }
        let tool = cells[0].to_owned();
        let mapping = cells[1].trim_matches('`').to_owned();
        let status = cells[cells.len() - 1].to_owned();
        assert!(!mapping.is_empty() && mapping != "—", "{tool}: 配置映射列不能为空");
        assert!(
            matches!(status.as_str(), "verified" | "unverified" | "not-installed" | "unsupported" | "not-run"),
            "{tool}: 状态不在约定取值内：{status}"
        );
        documented.push((tool, mapping, status));
    }
    assert!(!documented.is_empty(), "验收文档缺少逐目标矩阵");
    let registry = crate::adapters::Registry::builtins();
    let mut declared: Vec<String> = registry.iter().filter(|adapter| adapter.supports_mcp()).map(|adapter| adapter.id().to_owned()).collect();
    declared.sort();
    let mut listed: Vec<String> = documented.iter().map(|(tool, _, _)| tool.clone()).collect();
    listed.sort();
    assert_eq!(listed, declared, "验收文档的目标集合必须与声明 MCP 映射的适配器一致");
    // A `verified` row needs a record that names the same mapping, and a record
    // needs a `verified` row. Nothing else may claim a live pass.
    for (tool, mapping, status) in &documented {
        let record = crate::adapters::secret_access::ACCEPTANCES.iter().find(|record| record.tool_id == *tool);
        if status == "verified" {
            let record = record.unwrap_or_else(|| panic!("{tool}: verified without an acceptance record"));
            assert_eq!(&record.mapping, mapping, "{tool}: 文档映射与验收记录不一致");
        } else {
            assert!(record.is_none(), "{tool}: recorded acceptance must be verified in the document");
        }
    }
    assert!(documented.iter().any(|(tool, _, status)| tool == "codex" && status == "verified"));
}

impl crate::adapters::configuration::ConfigurationAdapter for Sixth {
    fn portable_field_kind(&self, path: &[String]) -> crate::adapters::configuration::PortableFieldKind {
        if path.last().is_some_and(|field| field == "maxTokens") { crate::adapters::configuration::PortableFieldKind::Parameter } else { Default::default() }
    }
    fn suppression_changes(&self, action: &crate::adapters::configuration::ConfigurationAction, _state: &crate::adapters::configuration::EditingState) -> Result<Vec<crate::adapters::configuration::SuppressionChange>, String> {
        if action.operation != "reset" { return Ok(vec![]); }
        let id = action.target.as_str().ok_or("invalid target")?;
        let field = crate::adapters::pointer_token(action.field.as_deref().ok_or("missing field")?);
        let path = if id == "configuration" { format!("/{field}") } else { format!("/models/{}/{field}",crate::adapters::pointer_token(id)) };
        Ok(vec![crate::adapters::configuration::SuppressionChange {role:"settings".into(),path,suppressed:false}])
    }
    fn reconcile_text(&self, _previous: Option<&crate::adapters::configuration::Documents>, next: &crate::adapters::configuration::Documents, _effective: &crate::adapters::configuration::Documents, state: &mut crate::adapters::configuration::EditingState) -> Result<(), String> {
        let root = next.get("settings").cloned().unwrap_or_else(|| json!({}));
        state.intents.retain_mut(|action| {
            let Some(id)=action.target.as_str() else {return false;};
            let entity = root.get("models").and_then(|models|models.get(id));
            match action.operation.as_str() {
                "delete" => entity.is_none(),
                "rename" => entity.is_none() && action.value.as_ref().and_then(Value::as_str).is_some_and(|new_id|root.get("models").and_then(|models|models.get(new_id)).is_some()),
                "reset" => { let target=if id=="configuration" {Some(&root)} else {entity}; target.and_then(|target|action.field.as_deref().and_then(|field|target.get(field))).is_none() },
                "create" => if let Some(entity)=entity {action.value=Some(entity.clone());true} else {false},
                "default" => root.get("model").and_then(Value::as_str)==Some(id),
                "set" => false,
                _ => false,
            }
        });
        Ok(())
    }

    fn describe(&self, _: Scope) -> crate::adapters::configuration::ConfigurationDescriptor {
        use crate::adapters::configuration::*;
        ConfigurationDescriptor { version: 1, operations: vec!["set", "reset", "create", "rename", "delete", "default"].into_iter().map(str::to_owned).collect(), fields: vec![ConfigurationField {
            id: "window".into(), label: "Context window".into(), kind: "integer".into(), required: true, advanced: false, choices: vec![], minimum: Some(1.0), default_source: None, unavailable_reason: None, origin: None,
        }] }
    }
    fn read(&self, documents: &crate::adapters::configuration::Documents, _: &crate::adapters::configuration::EditingState) -> Result<Value, String> {
        Ok(documents.get("settings").cloned().unwrap_or_else(|| json!({})))
    }
    fn edit(&self, documents: &mut crate::adapters::configuration::Documents, _: &mut crate::adapters::configuration::EditingState, action: &crate::adapters::configuration::ConfigurationAction) -> Result<(), String> {
        let root = documents.entry("settings".into()).or_insert_with(|| json!({}));
        let id = action.target.as_str().ok_or("fixture target must be a logical ID")?;
        match action.operation.as_str() {
            "create" => {
                if root.get("models").and_then(|models| models.get(id)).is_some() { return Err("duplicate model".into()); }
                if root.get("models").is_none() { root["models"] = json!({}); }
                root["models"][id] = action.value.clone().ok_or("missing model")?;
            }
            "delete" => {
                root["models"].as_object_mut().ok_or("missing models")?.remove(id);
                if root["model"].as_str() == Some(id) { root.as_object_mut().unwrap().remove("model"); }
            }
            "rename" => {
                let next = action.value.as_ref().and_then(Value::as_str).ok_or("missing new identity")?;
                let models = root["models"].as_object_mut().ok_or("missing models")?;
                if models.contains_key(next) { return Err("duplicate model".into()); }
                let model = models.remove(id).ok_or("missing model")?;
                models.insert(next.into(), model);
                if root["model"].as_str() == Some(id) { root["model"] = json!(next); }
            }
            "default" => { if root["models"].get(id).is_none() { return Err("missing model".into()); } root["model"] = json!(id); }
            "set" | "reset" => {
                let field = action.field.as_deref().ok_or("missing field")?;
                let target = if id == "configuration" { root } else { root["models"].get_mut(id).ok_or("missing model")? };
                let map = target.as_object_mut().ok_or("invalid target")?;
                if action.operation == "reset" { map.remove(field); } else { map.insert(field.into(), action.value.clone().unwrap_or(Value::Null)); }
            }
            _ => return Err("unsupported operation".into()),
        }
        Ok(())
    }
    fn validate(&self, documents: &crate::adapters::configuration::Documents, _: &crate::adapters::configuration::EditingState, _: Scope) -> Vec<crate::adapters::configuration::ConfigurationIssue> {
        let mut issues = vec![];
        if let Some(models) = documents.get("settings").and_then(|root| root.get("models")).and_then(Value::as_object) {
            for (id, model) in models {
                if !model.get("window").and_then(Value::as_u64).is_some_and(|value| value > 0) {
                    issues.push(crate::adapters::configuration::ConfigurationIssue { target: json!(id), field: Some("window".into()), code: "positive_integer".into(), message: "window is required and must be positive".into() });
                }
            }
            if let Some(default) = documents["settings"].get("model").and_then(Value::as_str) {
                if !models.contains_key(default) { issues.push(crate::adapters::configuration::ConfigurationIssue { target: json!("configuration"), field: Some("model".into()), code: "invalid_reference".into(), message: "default model is missing".into() }); }
            }
        }
        issues
    }
    fn connection(&self, documents: &crate::adapters::configuration::Documents, _: &crate::adapters::configuration::EditingState) -> Result<Option<Connection>, String> {
        let root = documents.get("settings").cloned().unwrap_or_else(|| json!({}));
        Ok(match (root["provider"].as_str(), root["baseUrl"].as_str(), root["model"].as_str()) {
            (Some(provider), Some(base), Some(model)) => Some(Connection { provider_id: provider.into(), base_url: base.into(), model: model.into(), interface_format: "openai_responses".into(), secret_ref: None, auth_env_var: None, model_records: vec![] }),
            _ => None,
        })
    }
    fn managed_fields(&self, _: &str, current: &Value, desired: &Value, profile: &RegisteredProfile) -> Result<crate::adapters::configuration::ManagedConfiguration, String> {
        let mut fields = BTreeMap::new();
        crate::native::apply::flatten(desired, &mut Vec::new(), &mut fields);
        let mut managed = crate::adapters::configuration::ManagedConfiguration { fields: fields.into_iter().map(|(path,value)| (path,Some(value))).collect(), released: vec![] };
        for action in &profile.editing.as_ref().unwrap().intents {
            let id = action.target.as_str().unwrap();
            if action.operation == "delete" || action.operation == "rename" {
                let path = format!("/models/{}", crate::adapters::pointer_token(id));
                if let Some(model) = current.get("models").and_then(|models| models.get(id)) {
                    let mut removed = BTreeMap::new();
                    crate::native::apply::flatten(model, &mut vec!["models".into(), id.into()], &mut removed);
                    for pointer in removed.keys() { managed.fields.insert(pointer.clone(), None); }
                    if removed.is_empty() { managed.fields.insert(path, None); }
                }
            } else if action.operation == "reset" {
                let field = crate::adapters::pointer_token(action.field.as_deref().unwrap());
                managed.released.push(if id == "configuration" { format!("/{field}") } else { format!("/models/{}/{field}", crate::adapters::pointer_token(id)) });
            }
        }
        Ok(managed)
    }
}

#[test]
fn sixth_configuration_projection_never_reuses_credentials_for_changed_connection_identity() {
    let registry = Registry::with_adapters(vec![&SIXTH]).unwrap();
    let mut profile: RegisteredProfile = serde_json::from_value(json!({"id":"","tool":"sixth_fixture","name":"credentials","version":0,"inheritCommon":false,"files":{"settings":json!({"provider":"one","baseUrl":"https://one.test/v1","model":"a"}).to_string()},"connection":{"providerId":"one","baseUrl":"https://one.test/v1","model":"a","interfaceFormat":"openai_responses","secretRef":"connection:test","authEnvVar":"FIRST_KEY"},"nativeCredentials":{}})).unwrap();
    // Simulate an already upgraded profile; the legacy adapter overlays only model.
    profile.editing = Some(Default::default());
    let parsed = crate::native::configuration::documents(&registry, &profile).unwrap();
    crate::native::configuration::derive_connection(&registry, &mut profile, &parsed).unwrap();
    assert_eq!(profile.connection.as_ref().unwrap().secret_ref.as_deref(), Some("connection:test"));
    for field in ["provider", "baseUrl"] {
        let mut changed = parsed.clone();
        changed.get_mut("settings").unwrap()[field] = if field == "provider" { json!("two") } else { json!("https://two.test/v1") };
        let mut next = profile.clone();
        crate::native::configuration::derive_connection(&registry, &mut next, &changed).unwrap();
        assert!(next.connection.as_ref().unwrap().secret_ref.is_none());
        assert!(next.connection.as_ref().unwrap().auth_env_var.is_none());
    }
}

