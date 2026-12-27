use super::*;
use std::sync::Mutex;

#[derive(Default)]
struct MemoryCredentials(Mutex<BTreeMap<String, String>>);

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
            .ok_or("missing secret".into())
    }
    fn delete(&self, id: &str) -> Result<(), String> {
        self.0.lock().unwrap().remove(id);
        Ok(())
    }
}

fn database(directory: &Path) -> Database {
    fs::create_dir_all(directory).unwrap();
    Database::open(&directory.join("cliora.db")).unwrap()
}

#[test]
fn encrypted_bundle_restores_on_fresh_device_without_identity_or_paths_and_is_idempotent() {
    let temp = tempfile::tempdir().unwrap();
    let source = database(&temp.path().join("old"));
    let old_credentials = MemoryCredentials::default();
    old_credentials
        .put("connection-original", "private-api-key")
        .unwrap();
    let profile = RegisteredProfile {
        editing: None,
        authentication: crate::native::profile::ProfileAuthentication::Native,
        revision: String::new(),
        id: "profile-1".into(),
        tool: "codex".into(),
        name: "Work".into(),
        version: 1,
        inherit_common: true,
        files: BTreeMap::from([(
            "settings".into(),
            "model = \"gpt-6\"\nnotify = [\"C:/old/device/notify.exe\"]\n".into(),
        )]),
        suppressed: BTreeMap::new(),
        connection: Some(crate::native::profile::Connection {
            provider_id: "provider".into(),
            interface_format: "openai_responses".into(),
            base_url: "https://api.example.test/v1".into(),
            model: "gpt-6".into(),
            secret_ref: Some("connection-original".into()),
            auth_env_var: None,
            model_records: Vec::new(),
        }),
        native_credentials: BTreeMap::new(),
    };
    source.with_connection(|conn| {
        conn.execute("INSERT INTO native_profiles (id,tool,version,data) VALUES (?1,'codex',1,?2)",
            rusqlite::params![profile.id, serde_json::to_string(&profile).unwrap()]).unwrap();
        conn.execute("INSERT INTO projects (id,name,path,preferred_tool,last_opened) VALUES ('project-1','Work','C:/old/device/work','codex',9)", []).unwrap();
        conn.execute("INSERT INTO applied_bindings (scope_key,tool,profile_id,profile_version,managed) VALUES ('global','codex','profile-1',1,'{}')", []).unwrap();
        Ok(())
    }).unwrap();
    let registry = Registry::builtins();
    let bundle = temp.path().join("config.cliora");
    export_bundle(
        &source,
        &old_credentials,
        &registry,
        "correct-password",
        None,
        &bundle,
    )
    .unwrap();
    let raw = fs::read(&bundle).unwrap();
    let raw_text = String::from_utf8_lossy(&raw);
    for value in ["private-api-key", "C:/old/device", "profile-1"] {
        assert!(!raw_text.contains(value));
    }
    // Verify full uncached 64 MiB / 3-pass Argon2id derivation and wrong-passphrase rejection.
    assert!(crypto::open_uncached("correct-password", "offline", &raw).is_ok());
    assert!(crypto::open_uncached("incorrect", "offline", &raw).is_err());
    assert!(unlock_bundle(&bundle, "incorrect").is_err());
    let mut corrupt = raw;
    let last = corrupt
        .iter_mut()
        .rev()
        .find(|byte| **byte == b'A')
        .unwrap();
    *last = b'B';
    fs::write(temp.path().join("bad.cliora"), corrupt).unwrap();
    assert!(unlock_bundle(&temp.path().join("bad.cliora"), "correct-password").is_err());

    let fresh = database(&temp.path().join("new"));
    let new_credentials = MemoryCredentials::default();
    let draft = preview_import(
        &fresh,
        &new_credentials,
        &registry,
        unlock_bundle(&bundle, "correct-password").unwrap(),
    )
    .unwrap();
    assert!(
        draft
            .items
            .iter()
            .any(|item| item.kind == "project"
                && item.pending_fields.contains(&"项目本机目录".into()))
    );
    assert!(draft.items.iter().any(|item| item.kind == "profile"
        && item
            .pending_fields
            .iter()
            .any(|field| field.contains("notify"))));
    let keys: BTreeSet<String> = draft.items.iter().map(|item| item.key.clone()).collect();
    assert_eq!(
        apply_import(&fresh, &new_credentials, &registry, &draft, &keys).unwrap(),
        draft
            .items
            .iter()
            .filter(|item| item.status != "same")
            .count()
    );
    fresh
        .with_connection(|conn| {
            let path: Option<String> = conn
                .query_row(
                    "SELECT path FROM projects WHERE id='project-1'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(path.as_deref(), Some("C:/old/device/work"));
            let bindings: i64 = conn
                .query_row("SELECT count(*) FROM applied_bindings", [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(bindings, 1);
            Ok(())
        })
        .unwrap();
    let restored = collect_snapshot(&fresh, &new_credentials, &registry).unwrap();
    let restored_profile = restored
        .entities
        .iter()
        .find(|item| item.kind() == "profile")
        .unwrap();
    let PortablePayload::Profile(portable) = &restored_profile.payload else {
        unreachable!()
    };
    assert_eq!(
        portable.connection_secret.as_deref(),
        Some("private-api-key")
    );
    assert!(!portable.profile.files["settings"].contains("C:/old/device"));
    let again = preview_import(
        &fresh,
        &new_credentials,
        &registry,
        unlock_bundle(&bundle, "correct-password").unwrap(),
    )
    .unwrap();
    assert!(again.items.iter().all(|item| item.status == "same"));
    assert_eq!(
        apply_import(&fresh, &new_credentials, &registry, &again, &keys).unwrap(),
        0
    );
}

#[test]
fn portable_migration_keeps_prompt_secret_references_without_secret_metadata() {
    const CANARY: &str = "canary-portable-5e17c2";
    let root = tempfile::tempdir().unwrap();
    let source = database(&root.path().join("source"));
    let source_store = MemoryCredentials::default();
    let registry = Registry::builtins();
    let secret = crate::secrets::create(&source, &source_store, "迁移口令", CANARY).unwrap();
    let document = crate::prompts::save(
        &source,
        &crate::prompts::PromptDraft {
            id: None,
            title: "部署步骤".into(),
            body: format!("使用 {} 登录部署机", secret.reference),
            scope: crate::prompts::PromptScope::Global,
            tags: vec![],
            expected_version: None,
        },
    )
    .unwrap();
    let bundle = root.path().join("migration.cliora");
    export_bundle(
        &source,
        &source_store,
        &registry,
        "correct-password",
        None,
        &bundle,
    )
    .unwrap();
    // Neither the sealed bundle nor its plaintext carries the value or the alias.
    let sealed = fs::read(&bundle).unwrap();
    assert!(!sealed
        .windows(CANARY.len())
        .any(|window| window == CANARY.as_bytes()));
    let text = serde_json::to_string(&unlock_bundle(&bundle, "correct-password").unwrap()).unwrap();
    assert!(text.contains(&secret.reference), "the body keeps the reference text");
    for absent in [CANARY, "迁移口令", "prompt-secret-"] {
        assert!(!text.contains(absent), "portable payload must not carry {absent}");
    }
    let prompt_entity = unlock_bundle(&bundle, "correct-password")
        .unwrap()
        .entities
        .into_iter()
        .find(|entity| matches!(entity.payload, PortablePayload::Prompt(_)))
        .unwrap();
    let PortablePayload::Prompt(portable) = &prompt_entity.payload else {
        unreachable!()
    };
    assert_eq!(portable.item.body, document.body);

    // A device without the secret keeps the reference text and stays unresolved; the
    // import never mints a local secret to bind the old reference to.
    let fresh = database(&root.path().join("fresh"));
    let fresh_store = MemoryCredentials::default();
    let draft = preview_import(
        &fresh,
        &fresh_store,
        &registry,
        unlock_bundle(&bundle, "correct-password").unwrap(),
    )
    .unwrap();
    let keys: BTreeSet<String> = draft.items.iter().map(|item| item.key.clone()).collect();
    assert!(keys.contains(&format!("library:{}", document.id)));
    apply_import(&fresh, &fresh_store, &registry, &draft, &keys).unwrap();
    assert!(
        fresh_store.0.lock().unwrap().is_empty(),
        "importing prompts must not create credential entries"
    );
    let restored = crate::prompts::get(&fresh, &document.id, None).unwrap();
    assert_eq!(restored.body, document.body);
    let resolved = crate::secrets::resolve(&fresh, &fresh_store, &restored.body).unwrap();
    assert_eq!(resolved.len(), 1);
    assert_eq!(resolved[0].status, crate::secrets::SecretStatus::Unknown);
    assert_eq!(resolved[0].alias, None, "no alias travels with the reference");
    fresh
        .with_connection(|conn| {
            let count: i64 = conn
                .query_row("SELECT count(*) FROM prompt_secrets", [], |row| row.get(0))
                .unwrap();
            assert_eq!(count, 0);
            Ok(())
        })
        .unwrap();
    // Re-importing the same bundle stays a no-op rather than duplicating metadata.
    let again = preview_import(
        &fresh,
        &fresh_store,
        &registry,
        unlock_bundle(&bundle, "correct-password").unwrap(),
    )
    .unwrap();
    assert!(again.items.iter().all(|item| item.status == "same"));
}

#[test]
fn adapter_native_whitelist_keeps_model_settings_but_drops_device_login_and_inline_key() {
    let registry = Registry::builtins();
    let (codex, pending) = portable_files(
        &registry,
        "codex",
        &BTreeMap::from([(
            "settings".into(),
            "model = \"gpt-6\"\nnotify = [\"C:/old/notify.exe\"]\n".into(),
        )]),
    )
    .unwrap();
    assert!(codex["settings"].contains("gpt-6"));
    assert!(!codex["settings"].contains("notify"));
    assert!(pending.iter().any(|field| field.contains("notify")));
    let (pi, pending) = portable_files(&registry,"pi",&BTreeMap::from([("models".into(),
        r#"{"providers":{"custom":{"baseUrl":"https://api.example.test","apiKey":"never-inline"}}}"#.into())])).unwrap();
    assert!(pi["models"].contains("baseUrl"));
    assert!(!pi["models"].contains("never-inline"));
    assert!(pending.iter().any(|field| field.contains("apiKey")));
}

#[test]
fn omp_agent_database_is_held_as_a_blocker_and_never_exported_whole() {
    let temp = tempfile::tempdir().unwrap();
    let source = database(&temp.path().join("source"));
    let credentials = MemoryCredentials::default();
    let registry = Registry::builtins();
    let agent_root = temp.path().join("omp-agent");
    fs::create_dir_all(&agent_root).unwrap();
    let agent_db = agent_root.join("agent.db");
    let marker = "unrelated-omp-session-and-usage-state";
    fs::write(&agent_db, format!("SQLite format 3\0{marker}")).unwrap();
    let account = crate::accounts::AuthAccount {
        id: "omp-acct".into(),
        tool_id: "omp".into(),
        provider: "openai-codex".into(),
        label: "OMP account".into(),
        version: 1,
        state: crate::accounts::AccountState::SignedIn,
        identity: Some(crate::accounts::AccountIdentity {
            subject: "acct".into(),
            email: Some("ops@example.test".into()),
            plan: None,
            source: "test".into(),
        }),
        context: Some(crate::accounts::NativeContext {
            id: "omp-ctx".into(),
            tool_id: "omp".into(),
            root: agent_root.clone(),
            config_root: agent_root.clone(),
            auth_files: vec![agent_db.clone()],
            history_roots: vec![agent_root.join("sessions")],
            resource_root: agent_root,
            environment: BTreeMap::new(),
            remove_environment: Vec::new(),
            cli_args: Vec::new(),
        }),
        retired_contexts: Vec::new(),
        pending_login: None,
        checked_at: None,
        detail: None,
    };
    source
        .with_connection(|conn| {
            conn.execute(
                "INSERT INTO auth_accounts (id,tool,version,data) VALUES (?1,?2,1,?3)",
                rusqlite::params![
                    account.id,
                    account.tool_id,
                    serde_json::to_string(&account).unwrap()
                ],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();
    let bundle = temp.path().join("omp.cliora");
    export_bundle(
        &source,
        &credentials,
        &registry,
        "correct-password",
        None,
        &bundle,
    )
    .unwrap();
    let snapshot = unlock_bundle(&bundle, "correct-password").unwrap();
    let rendered = serde_json::to_string(&snapshot).unwrap();
    assert!(!rendered.contains(marker));
    assert!(!snapshot
        .entities
        .iter()
        .any(|entity| entity.key() == "account:omp-acct"));
    refresh_auth_read_blockers(&source).unwrap();
    let blockers = load_blockers(&source).unwrap();
    let blocker = blockers
        .iter()
        .find(|item| item.key == "account:omp-acct")
        .unwrap_or_else(|| panic!("{blockers:?}"));
    assert!(blocker.detail.contains("混存数据库"));
    assert!(blocker.detail.contains("不能当作已导出"));
    assert!(!blocker.detail.contains(marker));
}

fn multi_repository_fixture(db:&Database,path:&Path) {
    db.with_connection(|conn|{
        conn.execute("INSERT INTO projects(id,name,path,preferred_tool,last_opened) VALUES('old-directory','Legacy',?1,NULL,0)",[path.to_string_lossy().as_ref()]).unwrap();
        conn.execute("INSERT INTO workspace_projects(id,name,revision) VALUES('business-a','Same business name',7),('business-b','Same business name',2)",[]).unwrap();
        conn.execute("INSERT INTO workspace_repositories(id,name) VALUES('repo-a','service'),('orphan-repo','retained repository')",[]).unwrap();
        conn.execute("INSERT INTO workspace_members(workspace_id,repository_id,favorite) VALUES('business-a','repo-a',1),('business-b','repo-a',0)",[]).unwrap();
        conn.execute("INSERT INTO workspace_locations(id,repository_id,host_id,path,native_project_id,target_id,kind) VALUES('checkout-a','repo-a','22222222-2222-4222-8222-222222222222',?1,'old-directory',NULL,'repository')",[path.to_string_lossy().as_ref()]).unwrap();
        conn.execute("INSERT INTO workspace_member_locations(workspace_id,repository_id,location_id) VALUES('business-a','repo-a','checkout-a'),('business-b','repo-a','checkout-a')",[]).unwrap();
        conn.execute("INSERT INTO workspace_legacy_map(project_id,workspace_id,repository_id) VALUES('old-directory','business-a','repo-a')",[]).unwrap();
        for(id,scope)in [("scoped-a",crate::prompts::PromptScope::Workspace{workspace_id:"business-a".into()}),("repository-prompt",crate::prompts::PromptScope::Repository{repository_id:"orphan-repo".into()}),("orphan-prompt",crate::prompts::PromptScope::Workspace{workspace_id:"absent-business".into()})]{
            conn.execute("INSERT INTO library_items(id,kind,title,body,category,project_id,version,updated_at) VALUES(?1,'prompt','Same title','long body kept in full','legacy-tags',NULL,1,1)",[id]).unwrap();
            crate::prompts::restore_metadata(conn,id,&crate::prompts::PromptMetadata{scope,tags:vec!["tag-one".into(),"tag-two".into()]})?;
        }
        Ok(())
    }).unwrap();
}

#[test]
fn multi_repository_bundle_roundtrip_restores_dependencies_and_retains_orphans() {
    let temp=tempfile::tempdir().unwrap(); let source=database(&temp.path().join("source")); let target=database(&temp.path().join("target"));
    let store=MemoryCredentials::default(); let registry=Registry::builtins();
    let location=temp.path().join("missing-checkout"); multi_repository_fixture(&source,&location);
    let bundle=temp.path().join("organization.cliora");
    export_bundle(&source,&store,&registry,"synthetic-password",None,&bundle).unwrap();
    let snapshot=unlock_bundle(&bundle,"synthetic-password").unwrap(); assert_eq!(snapshot.schema_version,SNAPSHOT_VERSION);
    let raw=serde_json::to_string(&snapshot).unwrap();
    assert!(!raw.contains("prompt_usage")); assert!(!raw.contains("batch_receipt")); assert!(!raw.contains("manifestPath"));
    let draft=preview_import(&target,&store,&registry,snapshot.clone()).unwrap();
    assert!(draft.items.iter().find(|item|item.key=="library:orphan-prompt").unwrap().pending_fields.iter().any(|field|field.contains("不会变成通用")));
    restore_preview(&target,&store,&registry,&draft).unwrap();
    let metadata=crate::prompts::export_metadata(&target).unwrap();
    assert_eq!(metadata["scoped-a"].scope,crate::prompts::PromptScope::Workspace{workspace_id:"business-a".into()});
    assert_eq!(metadata["orphan-prompt"].scope,crate::prompts::PromptScope::Workspace{workspace_id:"absent-business".into()});
    assert_eq!(metadata["repository-prompt"].tags,vec!["tag-one","tag-two"]);
    target.with_connection(|conn|{
        assert_eq!(conn.query_row("SELECT count(*) FROM workspace_projects",[],|r|r.get::<_,i64>(0)).unwrap(),2);
        assert_eq!(conn.query_row("SELECT count(*) FROM workspace_repositories",[],|r|r.get::<_,i64>(0)).unwrap(),2);
        assert_eq!(conn.query_row("SELECT count(*) FROM workspace_member_locations",[],|r|r.get::<_,i64>(0)).unwrap(),2);
        assert_eq!(conn.query_row("SELECT workspace_id FROM workspace_legacy_map WHERE project_id='old-directory'",[],|r|r.get::<_,String>(0)).unwrap(),"business-a");
        assert!(conn.query_row("SELECT manifest_path FROM workspace_projects WHERE id='business-a'",[],|r|r.get::<_,Option<String>>(0)).unwrap().is_none());
        assert_eq!(conn.query_row("SELECT kind FROM workspace_locations WHERE id='checkout-a'",[],|r|r.get::<_,String>(0)).unwrap(),"hint");
        assert!(!conn.prepare("PRAGMA foreign_key_check").unwrap().exists([]).unwrap()); Ok(())
    }).unwrap();
    let again=preview_import(&target,&store,&registry,snapshot).unwrap();
    assert!(again.items.iter().all(|item|item.status=="same"));
    assert_eq!(restore_preview(&target,&store,&registry,&again).unwrap(),0);
}

#[test]
fn multi_repository_snapshot_versions_and_unknown_fields_reject_before_restore() {
    let old=serde_json::json!({"schemaVersion":4,"entities":[{"id":"x","payload":{"kind":"library","value":{"id":"x","kind":"prompt","title":"X","body":"body","category":"","projectId":null,"version":1,"updatedAt":1,"scope":{"kind":"workspace","workspaceId":"must-not-drop"}}}}]});
    assert!(serde_json::from_value::<PortableSnapshot>(old).is_err());
    let future=PortableSnapshot{schema_version:SNAPSHOT_VERSION + 1,entities:vec![]}; assert!(validate_snapshot(&future).is_err());
    let value=PortableEntity{id:"scope".into(),payload:PortablePayload::Prompt(PortablePrompt{item:LibraryItem{id:"scope".into(),kind:crate::library::LibraryKind::Prompt,title:"X".into(),body:"body".into(),category:"".into(),project_id:None,version:1,updated_at:1},metadata:crate::prompts::PromptMetadata{scope:crate::prompts::PromptScope::Global,tags:vec![]}})};
    assert!(validate_snapshot(&PortableSnapshot{schema_version:4,entities:vec![value]}).is_err());
}

