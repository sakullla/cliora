use super::*;

#[test]
fn native_skill_scan_keeps_the_applied_account_context() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    let registry = Registry::builtins();
    let home = temp.path().join("home");
    let root = home.join("claude-account");
    fs::create_dir_all(root.join("skills")).unwrap();
    let context = crate::accounts::NativeContext {
        id: "applied-account".into(),
        tool_id: "claude_code".into(),
        root: root.clone(),
        config_root: root.clone(),
        auth_files: vec![],
        history_roots: vec![root.join("projects")],
        resource_root: root.clone(),
        environment: Default::default(),
        remove_environment: vec![],
        cli_args: vec![],
    };
    let _guard = crate::accounts::selection::enter(Some(context));
    let entries = scan_native(&db, &registry, &home, "claude_code", Scope::Global, None).unwrap();
    assert!(entries.is_empty());
}

#[test]
fn native_inventory_reads_documents_without_packaging_attachments() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    let registry = Registry::builtins();
    let home = temp.path().join("home");
    let path = home.join(".claude/skills/large-skill");
    fs::create_dir_all(&path).unwrap();
    fs::write(path.join("SKILL.md"), "---\ndescription: Local document\n---\n").unwrap();
    // Sparse attachment exceeds the import budget. A listing must not read it
    // or classify the perfectly readable document as an unreadable package.
    fs::File::create(path.join("attachment.bin")).unwrap().set_len(MAX_BYTES as u64 + 1).unwrap();
    let entries = scan_native(&db, &registry, &home, "claude_code", Scope::Global, None).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].state, "external");
    assert_eq!(entries[0].detail, "Local document");
    assert!(entries[0].digest.is_none());
    assert!(preview_local(&db, path.to_str().unwrap()).is_err(), "imports still validate the complete package");

    let mut observed = Vec::new();
    scan_skill_children(&db, "claude_code", "global", path.parent().unwrap(), Some("Bundled"), false, None, registry.get("claude_code").unwrap(), &mut observed).unwrap();
    assert_eq!(observed[0].state, "read_only");
    assert_eq!(observed[0].detail, "Bundled · Local document");
    assert!(observed[0].digest.is_none());

    fs::write(path.join("SKILL.md"), [0xff, 0xfe]).unwrap();
    let entries = scan_native(&db, &registry, &home, "claude_code", Scope::Global, None).unwrap();
    assert_eq!(entries[0].state, "unreadable");
    assert!(entries[0].detail.contains("UTF-8"));
}

#[test]
fn native_inventory_still_detects_managed_attachment_changes() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    let registry = Registry::builtins();
    let source = temp.path().join("managed-skill");
    fs::create_dir_all(&source).unwrap();
    fs::write(source.join("SKILL.md"), "# Skill\n").unwrap();
    fs::write(source.join("attachment.txt"), "original").unwrap();
    let package = import_local(&db, source.to_str().unwrap(), None, None).unwrap();
    let home = temp.path().join("home");
    assert_eq!(install(&db, &registry, &home, &package.id, "claude_code", Scope::Global, None).status, "installed");
    let entries = scan_native(&db, &registry, &home, "claude_code", Scope::Global, None).unwrap();
    assert_eq!(entries[0].state, "managed");
    assert_eq!(entries[0].digest.as_deref(), Some(package.digest.as_str()));
    fs::write(Path::new(&entries[0].path).join("attachment.txt"), "modified").unwrap();
    let changed = scan_native(&db, &registry, &home, "claude_code", Scope::Global, None).unwrap();
    assert_eq!(changed[0].state, "external");
    assert_ne!(changed[0].digest, entries[0].digest);
    assert_eq!(remove(&db, &registry, &home, &package.id, "claude_code", Scope::Global, None).status, "failed");
}

#[test]
#[ignore = "read-only timing against an explicitly selected native home"]
fn native_skill_scan_timing() {
    let home = PathBuf::from(std::env::var_os("CLIORA_SKILL_BENCH_HOME").expect("set CLIORA_SKILL_BENCH_HOME"));
    let tool = std::env::var("CLIORA_SKILL_BENCH_TOOL").expect("set CLIORA_SKILL_BENCH_TOOL");
    let temp = tempfile::tempdir().unwrap();
    // Never use the user's database or its recovery journal for this measurement.
    let db = Database::open(&temp.path().join("bench.db")).unwrap();
    let registry = Registry::builtins();
    for run in 1..=3 {
        let start = std::time::Instant::now();
        let entries = scan_native(&db, &registry, &home, &tool, Scope::Global, None).unwrap();
        eprintln!("native skill scan run={run} entries={} elapsed_ms={:.2}", entries.len(), start.elapsed().as_secs_f64() * 1000.0);
    }
}

#[test]
fn a_linked_skill_directory_is_read_from_its_target() {
    let temp = tempfile::tempdir().unwrap();
    let real = temp.path().join("source").join("linkup-automation");
    fs::create_dir_all(&real).unwrap();
    fs::write(real.join("SKILL.md"), "---\nname: linkup-automation\ndescription: hello there\n---\n").unwrap();
    let link = temp.path().join("linkup-automation");
    #[cfg(windows)]
    let linked = std::os::windows::fs::symlink_dir(&real, &link);
    #[cfg(not(windows))]
    let linked = std::os::unix::fs::symlink(&real, &link);
    if linked.is_err() { return; }
    let (name, manifest, _, digest) = snapshot(&link).unwrap();
    assert_eq!(name, "linkup-automation");
    assert_eq!(manifest.description, "hello there");
    assert!(!digest.is_empty());
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    let registry = Registry::builtins();
    let package = import_local(&db, real.to_str().unwrap(), None, None).unwrap();
    let home = temp.path().join("home");
    let linked = home.join(".claude/skills");
    fs::create_dir_all(&linked).unwrap();
    let destination = linked.join("linkup-automation");
    #[cfg(windows)]
    let placed = std::os::windows::fs::symlink_dir(&real, &destination);
    #[cfg(not(windows))]
    let placed = std::os::unix::fs::symlink(&real, &destination);
    if placed.is_err() { return; }
    let preview = preview_target(&db, &registry, &home, &package.id, "claude_code", Scope::Global, None).unwrap();
    assert_eq!(preview.status, "ready");
    let result = install(&db, &registry, &home, &package.id, "claude_code", Scope::Global, None);
    assert_eq!(result.status, "already_current");
    assert!(destination.is_symlink());
}

#[test]
fn skill_switches_restore_each_native_policy_and_complete_archived_package() {
    use crate::credentials::CredentialStore;
    use std::collections::HashMap;
    use std::sync::Mutex;
    #[derive(Default)] struct Store(Mutex<HashMap<String,String>>);
    impl CredentialStore for Store {
        fn put(&self,key:&str,value:&str)->Result<(),String>{self.0.lock().unwrap().insert(key.into(),value.into());Ok(())}
        fn get(&self,key:&str)->Result<String,String>{self.0.lock().unwrap().get(key).cloned().ok_or("missing".into())}
        fn delete(&self,key:&str)->Result<(),String>{self.0.lock().unwrap().remove(key);Ok(())}
    }
    let temp=tempfile::tempdir().unwrap();
    let db=Database::open(&temp.path().join("app.db")).unwrap();
    let store=Store::default(); let registry=Registry::builtins().with_fixture_installation("open_code","1.18.33"); let home=temp.path().join("home");
    let mut packages=Vec::new();
    for name in ["alpha","beta"] {
        let source=temp.path().join(name); fs::create_dir_all(source.join("references")).unwrap();
        fs::write(source.join("SKILL.md"),format!("---\nname: {name}\ndescription: Test\n---\n")).unwrap();
        fs::write(source.join("references/原始.txt"),"原始完整资源").unwrap();
        let package=import_local(&db,source.to_str().unwrap(),None,None).unwrap();
        for tool in ["codex","claude_code","open_code","pi"] { let result=install(&db,&registry,&home,&package.id,tool,Scope::Global,None); assert_eq!(result.status,"installed","{tool}: {}",result.detail); }
        packages.push(package);
    }
    let codex=registry.get("codex").unwrap();
    let config=codex.skill_switch_location(Scope::Global,&home,None,"alpha").unwrap().path;
    fs::create_dir_all(config.parent().unwrap()).unwrap();
    let alpha=home.join(".agents/skills/alpha/SKILL.md").display().to_string();
    let initial=serde_json::json!({"skills":{"config":[{"path":alpha,"enabled":true,"extra":"preserve"},{"path":"not-a-real-other/SKILL.md","enabled":false}]}});
    fs::write(&config,toml::to_string(&initial).unwrap()).unwrap();
    for package in &packages { set_enabled(&db,&store,&registry,&home,&package.id,"codex",Scope::Global,None,false).unwrap(); }
    // Repeated disable keeps the first policy, and enabling A leaves B disabled.
    set_enabled(&db,&store,&registry,&home,&packages[0].id,"codex",Scope::Global,None,false).unwrap();
    set_enabled(&db,&store,&registry,&home,&packages[0].id,"codex",Scope::Global,None,true).unwrap();
    assert!(enabled(&db,&registry,&home,&packages[0].id,"codex",Scope::Global,None).unwrap());
    assert!(!enabled(&db,&registry,&home,&packages[1].id,"codex",Scope::Global,None).unwrap());
    set_enabled(&db,&store,&registry,&home,&packages[1].id,"codex",Scope::Global,None,true).unwrap();
    let restored=crate::native::format::parse(crate::native::format::FileKind::Toml,&fs::read_to_string(&config).unwrap()).unwrap();
    assert_eq!(restored,initial);
    let missing=temp.path().join("nonexistent-target");
    let unrelated=serde_json::json!([{"path":"another-missing/SKILL.md","enabled":false}]);
    assert!(codex.skill_switch_enabled(&unrelated,&missing),"failed canonicalization cannot match unrelated paths");
    assert_eq!(codex.skill_switch_value(&unrelated,false,&missing).as_array().unwrap().len(),2);
    for tool in ["claude_code","open_code","pi"] {
        let package=&packages[0];
        let path=target(&registry,&home,tool,Scope::Global,None,&package.name).unwrap().0;
        set_enabled(&db,&store,&registry,&home,&package.id,tool,Scope::Global,None,false).unwrap();
        assert!(!enabled(&db,&registry,&home,&package.id,tool,Scope::Global,None).unwrap());
        if tool=="pi" {assert!(!path.exists()); assert_eq!(installations(&db,&registry,&home,&package.id).unwrap().iter().find(|item|item.tool_id==tool).unwrap().state,"disabled");}
        else {assert_eq!(fs::read_to_string(path.join("references/原始.txt")).unwrap(),"原始完整资源");}
        set_enabled(&db,&store,&registry,&home,&package.id,tool,Scope::Global,None,true).unwrap();
        assert!(enabled(&db,&registry,&home,&package.id,tool,Scope::Global,None).unwrap());
        assert_eq!(fs::read_to_string(path.join("references/原始.txt")).unwrap(),"原始完整资源");
    }
}

#[test]
fn opencode_v2_skill_switch_writes_one_permissions_rule_and_keeps_other_rules() {
    use crate::credentials::CredentialStore;
    use std::collections::HashMap;
    use std::sync::Mutex;
    #[derive(Default)] struct Store(Mutex<HashMap<String,String>>);
    impl CredentialStore for Store {
        fn put(&self,key:&str,value:&str)->Result<(),String>{self.0.lock().unwrap().insert(key.into(),value.into());Ok(())}
        fn get(&self,key:&str)->Result<String,String>{self.0.lock().unwrap().get(key).cloned().ok_or("missing".into())}
        fn delete(&self,key:&str)->Result<(),String>{self.0.lock().unwrap().remove(key).map(|_|()).ok_or("missing".into())}
    }
    let temp=tempfile::tempdir().unwrap();
    let db=Database::open(&temp.path().join("app.db")).unwrap();
    let store=Store::default();
    // The skill switch follows the identified install line, so the probe must
    // resolve a 2.x installation instead of sniffing the host PATH.
    let registry=Registry::builtins().with_fixture_installation("open_code","2.1.0");
    let home=temp.path().join("home");
    let mut packages=Vec::new();
    for name in ["alpha","beta"] {
        let source=temp.path().join(name); fs::create_dir_all(source.join("references")).unwrap();
        fs::write(source.join("SKILL.md"),format!("---\nname: {name}\ndescription: Test\n---\n")).unwrap();
        let package=import_local(&db,source.to_str().unwrap(),None,None).unwrap();
        let result=install(&db,&registry,&home,&package.id,"open_code",Scope::Global,None);
        assert_eq!(result.status,"installed","{}",result.detail);
        packages.push(package);
    }
    let config=home.join(".config/opencode/opencode.json");
    fs::create_dir_all(config.parent().unwrap()).unwrap();
    let deny_beta=serde_json::json!({"action":"skill","resource":"beta","effect":"deny"});
    let ask_bash=serde_json::json!({"action":"bash","resource":"git push","effect":"ask"});
    fs::write(&config,serde_json::to_string(&serde_json::json!({
        "permissions":[deny_beta.clone(),ask_bash.clone()],
        "unknownTop":{"keep":true}
    })).unwrap()).unwrap();
    let read=| | serde_json::from_str::<serde_json::Value>(&fs::read_to_string(&config).unwrap()).unwrap();
    let rules=| doc:&serde_json::Value | doc.get("permissions").and_then(|v|v.as_array()).cloned().unwrap_or_default();
    let alpha_rules=| doc:&serde_json::Value | rules(doc).into_iter().filter(|rule| rule.get("resource").and_then(|v|v.as_str())==Some("alpha")).collect::<Vec<_>>();

    // Disable appends one deny rule after the untouched existing rules.
    set_enabled(&db,&store,&registry,&home,&packages[0].id,"open_code",Scope::Global,None,false).unwrap();
    let doc=read();
    assert_eq!(rules(&doc),vec![deny_beta.clone(),ask_bash.clone(),serde_json::json!({"action":"skill","resource":"alpha","effect":"deny"})]);
    assert_eq!(doc.get("unknownTop"),Some(&serde_json::json!({"keep":true})));
    assert!(!enabled(&db,&registry,&home,&packages[0].id,"open_code",Scope::Global,None).unwrap());
    assert!(!enabled(&db,&registry,&home,&packages[1].id,"open_code",Scope::Global,None).unwrap());

    // Repeated disable is a no-op without duplicate rules.
    set_enabled(&db,&store,&registry,&home,&packages[0].id,"open_code",Scope::Global,None,false).unwrap();
    assert_eq!(alpha_rules(&read()).len(),1);

    // Enable restores the pre-switch state: no alpha rule, other rules intact.
    set_enabled(&db,&store,&registry,&home,&packages[0].id,"open_code",Scope::Global,None,true).unwrap();
    let doc=read();
    assert!(alpha_rules(&doc).is_empty());
    assert_eq!(rules(&doc),vec![deny_beta.clone(),ask_bash.clone()]);
    assert_eq!(doc.get("unknownTop"),Some(&serde_json::json!({"keep":true})));
    assert!(enabled(&db,&registry,&home,&packages[0].id,"open_code",Scope::Global,None).unwrap());

    // A manually written deny is replaced by an explicit allow when the user
    // enables without a Cliora record (last match wins, so the fresh rule is
    // appended after removal and never duplicated).
    let doc=read();
    let mut manual=rules(&doc);
    manual.push(serde_json::json!({"action":"skill","resource":"alpha","effect":"deny"}));
    fs::write(&config,serde_json::to_string(&serde_json::json!({"permissions":manual,"unknownTop":{"keep":true}})).unwrap()).unwrap();
    assert!(!enabled(&db,&registry,&home,&packages[0].id,"open_code",Scope::Global,None).unwrap());
    set_enabled(&db,&store,&registry,&home,&packages[0].id,"open_code",Scope::Global,None,true).unwrap();
    let doc=read();
    assert_eq!(rules(&doc),vec![deny_beta.clone(),ask_bash.clone(),serde_json::json!({"action":"skill","resource":"alpha","effect":"allow"})]);
    assert!(enabled(&db,&registry,&home,&packages[0].id,"open_code",Scope::Global,None).unwrap());

    // Repeated disable/enable cycles keep exactly one rule for the skill and
    // restore the pre-switch rule (here the explicit allow) without touching
    // the other rules.
    for expected_enabled in [false,true,false,true] {
        set_enabled(&db,&store,&registry,&home,&packages[0].id,"open_code",Scope::Global,None,expected_enabled).unwrap();
        assert_eq!(enabled(&db,&registry,&home,&packages[0].id,"open_code",Scope::Global,None).unwrap(),expected_enabled);
        assert!(alpha_rules(&read()).len()<=1);
    }
    let doc=read();
    assert_eq!(rules(&doc),vec![deny_beta,ask_bash,serde_json::json!({"action":"skill","resource":"alpha","effect":"allow"})]);
    assert_eq!(doc.get("unknownTop"),Some(&serde_json::json!({"keep":true})));
}

#[test]
fn opencode_skill_switch_without_a_probed_version_follows_the_file_form() {
    let temp=tempfile::tempdir().unwrap();
    let registry=Registry::builtins();
    let adapter=registry.get("open_code").unwrap();
    let home=temp.path().join("home");
    let config=home.join(".config/opencode/opencode.json");
    fs::create_dir_all(config.parent().unwrap()).unwrap();
    // Without a verified version the location follows the file's own explicit
    // native form only: an existing v1 permission.skill subtree, or the v2
    // rule array. No form signal means no location, so the shared write path
    // refuses instead of guessing the v1 pointer. An unverified newer major
    // is refused, not guessed.
    fs::write(&config,"{\"permission\":{\"skill\":{\"alpha\":\"deny\"}}}").unwrap();
    let located=adapter.skill_switch_location_for_version(Scope::Global,&home,None,"alpha",None).unwrap();
    assert_eq!(located.field,vec!["permission".to_owned(),"skill".to_owned(),"alpha".to_owned()]);
    fs::write(&config,"{\"theme\":\"dark\"}").unwrap();
    assert!(adapter.skill_switch_location_for_version(Scope::Global,&home,None,"alpha",None).is_none());
    fs::write(&config,"{\"permissions\":{\"not\":\"an array\"}}").unwrap();
    assert!(adapter.skill_switch_location_for_version(Scope::Global,&home,None,"alpha",None).is_none());
    fs::write(&config,"{\"permissions\":[]}").unwrap();
    let located=adapter.skill_switch_location_for_version(Scope::Global,&home,None,"alpha",None).unwrap();
    assert_eq!(located.field,vec!["permissions".to_owned()]);
    assert!(adapter.skill_switch_location_for_version(Scope::Global,&home,None,"alpha",Some("3.0.0")).is_none());
    let v1=adapter.skill_switch_location_for_version(Scope::Global,&home,None,"alpha",Some("1.30.0")).unwrap();
    assert_eq!(v1.field,vec!["permission".to_owned(),"skill".to_owned(),"alpha".to_owned()]);
    let v2=adapter.skill_switch_location_for_version(Scope::Global,&home,None,"alpha",Some("v2.0.29")).unwrap();
    assert_eq!(v2.field,vec!["permissions".to_owned()]);
}

#[test]
fn opencode_skill_switch_unverified_version_writes_only_with_explicit_form_evidence() {
    use crate::credentials::CredentialStore;
    use std::collections::HashMap;
    use std::sync::Mutex;
    #[derive(Default)] struct Store(Mutex<HashMap<String,String>>);
    impl CredentialStore for Store {
        fn put(&self,key:&str,value:&str)->Result<(),String>{self.0.lock().unwrap().insert(key.into(),value.into());Ok(())}
        fn get(&self,key:&str)->Result<String,String>{self.0.lock().unwrap().get(&key.to_string()).cloned().ok_or("missing".into())}
        fn delete(&self,key:&str)->Result<(),String>{self.0.lock().unwrap().remove(key);Ok(())}
    }
    let temp=tempfile::tempdir().unwrap();
    let db=Database::open(&temp.path().join("app.db")).unwrap();
    let store=Store::default();
    // Install present but the version probe yielded nothing: writes may only
    // follow explicit native-form evidence in the settings file (R1).
    let registry=Registry::builtins().with_fixture_unverified_installation("open_code");
    let home=temp.path().join("home");
    let source=temp.path().join("alpha"); fs::create_dir_all(&source).unwrap();
    fs::write(source.join("SKILL.md"),"---\nname: alpha\ndescription: Test\n---\n").unwrap();
    let package=import_local(&db,source.to_str().unwrap(),None,None).unwrap();
    let result=install(&db,&registry,&home,&package.id,"open_code",Scope::Global,None);
    assert_eq!(result.status,"installed","{}",result.detail);
    let config=home.join(".config/opencode/opencode.json");
    fs::create_dir_all(config.parent().unwrap()).unwrap();

    // (a) No form signal: the write is refused with an unverified reason and
    // the file stays byte-identical; the read path stays available.
    let original="{\"theme\":\"dark\",\"unknownTop\":{\"keep\":true}}\n";
    fs::write(&config,original).unwrap();
    let message=set_enabled(&db,&store,&registry,&home,&package.id,"open_code",Scope::Global,None,false).unwrap_err();
    assert!(message.contains("未能核验"),"refusal reason: {message}");
    assert_eq!(fs::read_to_string(&config).unwrap(),original);
    assert!(enabled(&db,&registry,&home,&package.id,"open_code",Scope::Global,None).unwrap());

    // (b) Explicit v1 evidence (permission.skill subtree): the v1 pointer
    // write proceeds and preserves the unrelated sibling entry.
    fs::write(&config,serde_json::to_string(&serde_json::json!({"permission":{"skill":{"beta":"allow"}},"theme":"dark"})).unwrap()).unwrap();
    set_enabled(&db,&store,&registry,&home,&package.id,"open_code",Scope::Global,None,false).unwrap();
    let doc: serde_json::Value=serde_json::from_str(&fs::read_to_string(&config).unwrap()).unwrap();
    assert_eq!(doc.pointer("/permission/skill/alpha"),Some(&serde_json::json!("deny")));
    assert_eq!(doc.pointer("/permission/skill/beta"),Some(&serde_json::json!("allow")));
    assert!(!enabled(&db,&registry,&home,&package.id,"open_code",Scope::Global,None).unwrap());
    set_enabled(&db,&store,&registry,&home,&package.id,"open_code",Scope::Global,None,true).unwrap();
    let doc: serde_json::Value=serde_json::from_str(&fs::read_to_string(&config).unwrap()).unwrap();
    assert!(doc.pointer("/permission/skill/alpha").is_none());
    assert!(enabled(&db,&registry,&home,&package.id,"open_code",Scope::Global,None).unwrap());

    // (c) Explicit v2 evidence (permissions array): the v2 rule write
    // proceeds and keeps the other rules.
    let deny_beta=serde_json::json!({"action":"skill","resource":"beta","effect":"deny"});
    fs::write(&config,serde_json::to_string(&serde_json::json!({"permissions":[deny_beta.clone()]})).unwrap()).unwrap();
    set_enabled(&db,&store,&registry,&home,&package.id,"open_code",Scope::Global,None,false).unwrap();
    let doc: serde_json::Value=serde_json::from_str(&fs::read_to_string(&config).unwrap()).unwrap();
    assert_eq!(doc.get("permissions").and_then(|v|v.as_array()).unwrap(),&vec![deny_beta.clone(),serde_json::json!({"action":"skill","resource":"alpha","effect":"deny"})]);
    assert!(!enabled(&db,&registry,&home,&package.id,"open_code",Scope::Global,None).unwrap());
    set_enabled(&db,&store,&registry,&home,&package.id,"open_code",Scope::Global,None,true).unwrap();
    let doc: serde_json::Value=serde_json::from_str(&fs::read_to_string(&config).unwrap()).unwrap();
    assert_eq!(doc.get("permissions").and_then(|v|v.as_array()).unwrap(),&vec![deny_beta]);
    assert!(enabled(&db,&registry,&home,&package.id,"open_code",Scope::Global,None).unwrap());
}

#[test]
fn complete_package_install_update_and_external_conflict() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    let registry = Registry::builtins();
    let source = temp.path().join("my-skill");
    fs::create_dir_all(source.join("scripts")).unwrap();
    fs::write(
        source.join("SKILL.md"),
        "---\nname: my-skill\ndescription: Example\ncompatibility: Requires git\n---\n",
    )
    .unwrap();
    fs::write(source.join("scripts/helper.txt"), "v1").unwrap();
    let first = import_local(&db, source.to_str().unwrap(), None, None).unwrap();
    assert_eq!(first.file_count, 2);
    assert_eq!(first.compatibility.as_deref(), Some("Requires git"));
    let home = temp.path().join("home");
    let path = home.join(".claude/skills/my-skill");
    let installed = install(
        &db,
        &registry,
        &home,
        &first.id,
        "claude_code",
        Scope::Global,
        None,
    );
    assert_eq!(installed.status, "installed", "{}", installed.detail);
    assert_eq!(
        fs::read_to_string(path.join("scripts/helper.txt")).unwrap(),
        "v1"
    );
    fs::write(source.join("scripts/helper.txt"), "v2").unwrap();
    assert!(import_local(&db, source.to_str().unwrap(), None, None).is_err());
    assert_eq!(list(&db).unwrap()[0].digest, first.digest);
    let preview = preview_local(&db, source.to_str().unwrap()).unwrap();
    assert_eq!(preview.changed_files, vec!["scripts/helper.txt"]);
    assert_eq!(preview.changes[0].before.as_deref(), Some("v1"));
    assert_eq!(preview.changes[0].after.as_deref(), Some("v2"));
    let second = import_local(
        &db,
        source.to_str().unwrap(),
        Some(&preview.digest),
        preview.existing_digest.as_deref(),
    )
    .unwrap();
    assert_eq!(second.id, first.id);
    assert_eq!(
        installations(&db, &registry, &home, &first.id).unwrap()[0].state,
        "update_available"
    );
    assert_eq!(
        install(
            &db,
            &registry,
            &home,
            &first.id,
            "claude_code",
            Scope::Global,
            None
        )
        .status,
        "installed"
    );
    assert_eq!(
        fs::read_to_string(path.join("scripts/helper.txt")).unwrap(),
        "v2"
    );
    fs::write(path.join("scripts/helper.txt"), "external").unwrap();
    let failed = remove(
        &db,
        &registry,
        &home,
        &first.id,
        "claude_code",
        Scope::Global,
        None,
    );
    assert_eq!(failed.status, "failed");
    assert_eq!(
        fs::read_to_string(path.join("scripts/helper.txt")).unwrap(),
        "external"
    );
}

#[test]
fn native_scan_and_explicit_takeover_compare_files_and_reject_stale_preview() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    let registry = Registry::builtins();
    let source = temp.path().join("my-skill");
    fs::create_dir_all(&source).unwrap();
    fs::write(
        source.join("SKILL.md"),
        "---\nname: my-skill\ndescription: Package\n---\n",
    )
    .unwrap();
    fs::write(source.join("notes.txt"), "package text").unwrap();
    let package = import_local(&db, source.to_str().unwrap(), None, None).unwrap();
    let home = temp.path().join("home");
    let target = home.join(".claude/skills/my-skill");
    fs::create_dir_all(&target).unwrap();
    fs::write(
        target.join("SKILL.md"),
        "---\nname: my-skill\ndescription: Native\n---\n",
    )
    .unwrap();
    fs::write(target.join("notes.txt"), "native text").unwrap();
    let found = scan_native(&db, &registry, &home, "claude_code", Scope::Global, None).unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].state, "external");
    assert_eq!(found[0].package_id.as_deref(), Some(package.id.as_str()));
    let preview = preview_target(
        &db,
        &registry,
        &home,
        &package.id,
        "claude_code",
        Scope::Global,
        None,
    )
    .unwrap();
    assert_eq!(preview.status, "conflict");
    assert_eq!(
        preview
            .changes
            .iter()
            .find(|change| change.path == "notes.txt")
            .unwrap()
            .before
            .as_deref(),
        Some("native text")
    );
    assert_eq!(
        install(
            &db,
            &registry,
            &home,
            &package.id,
            "claude_code",
            Scope::Global,
            None
        )
        .status,
        "failed"
    );
    fs::write(target.join("notes.txt"), "changed again").unwrap();
    assert_eq!(
        install_confirmed(
            &db,
            &registry,
            &home,
            &package.id,
            "claude_code",
            Scope::Global,
            None,
            preview.preview_token.as_deref(),
            true
        )
        .status,
        "failed"
    );
    assert_eq!(
        fs::read_to_string(target.join("notes.txt")).unwrap(),
        "changed again"
    );
    let fresh = preview_target(
        &db,
        &registry,
        &home,
        &package.id,
        "claude_code",
        Scope::Global,
        None,
    )
    .unwrap();
    let result = install_confirmed(
        &db,
        &registry,
        &home,
        &package.id,
        "claude_code",
        Scope::Global,
        None,
        fresh.preview_token.as_deref(),
        true,
    );
    assert_eq!(result.status, "installed", "{}", result.detail);
    assert_eq!(
        fs::read_to_string(target.join("notes.txt")).unwrap(),
        "package text"
    );
    assert_eq!(
        scan_native(&db, &registry, &home, "claude_code", Scope::Global, None).unwrap()[0].state,
        "managed"
    );
}

#[test]
fn interrupted_skill_replacement_recovers_old_directory_and_committed_cleanup() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    let registry = Registry::builtins();
    let source = temp.path().join("my-skill");
    fs::create_dir_all(&source).unwrap();
    fs::write(
        source.join("SKILL.md"),
        "---\nname: my-skill\ndescription: Package\n---\n",
    )
    .unwrap();
    fs::write(source.join("notes.txt"), "new").unwrap();
    let package = import_local(&db, source.to_str().unwrap(), None, None).unwrap();
    let home = temp.path().join("home");
    let target = home.join(".claude/skills/my-skill");
    fs::create_dir_all(&target).unwrap();
    fs::write(
        target.join("SKILL.md"),
        "---\nname: my-skill\ndescription: Old\n---\n",
    )
    .unwrap();
    fs::write(target.join("notes.txt"), "old").unwrap();
    let old_digest = on_disk(&target).unwrap();
    let parent = target.parent().unwrap();
    let id = Uuid::new_v4().to_string();
    let stage = parent.join(format!(".cliora-stage-{id}"));
    let backup = parent.join(format!(".cliora-backup-{id}"));
    fs::create_dir(&stage).unwrap();
    fs::write(
        stage.join("SKILL.md"),
        fs::read(source.join("SKILL.md")).unwrap(),
    )
    .unwrap();
    fs::write(stage.join("notes.txt"), "new").unwrap();
    save_operation(
        &db,
        &SkillOperation {
            id: id.clone(),
            package_id: package.id.clone(),
            tool: "claude_code".into(),
            scope_key: "global".into(),
            target: target.clone(),
            stage: stage.clone(),
            backup: backup.clone(),
            old_digest,
            old_managed_digest: None,
            new_digest: Some(package.digest.clone()),
            removing: false,
            status: "prepared".into(),
        },
    )
    .unwrap();
    fs::rename(&target, &backup).unwrap();
    fs::rename(&stage, &target).unwrap();
    drop(db);
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    recover(&db).unwrap();
    assert_eq!(fs::read_to_string(target.join("notes.txt")).unwrap(), "old");
    assert!(!backup.exists());
    let preview = preview_target(
        &db,
        &registry,
        &home,
        &package.id,
        "claude_code",
        Scope::Global,
        None,
    )
    .unwrap();
    assert_eq!(
        install_confirmed(
            &db,
            &registry,
            &home,
            &package.id,
            "claude_code",
            Scope::Global,
            None,
            preview.preview_token.as_deref(),
            true
        )
        .status,
        "installed"
    );
    let second_id = Uuid::new_v4().to_string();
    let second_stage = parent.join(format!(".cliora-stage-{second_id}"));
    let second_backup = parent.join(format!(".cliora-backup-{second_id}"));
    fs::create_dir(&second_backup).unwrap();
    fs::write(
        second_backup.join("SKILL.md"),
        "---\nname: my-skill\ndescription: Old\n---\n",
    )
    .unwrap();
    fs::write(second_backup.join("notes.txt"), "old").unwrap();
    save_operation(
        &db,
        &SkillOperation {
            id: second_id,
            package_id: package.id.clone(),
            tool: "claude_code".into(),
            scope_key: "global".into(),
            target: target.clone(),
            stage: second_stage,
            backup: second_backup.clone(),
            old_digest: on_disk_as(&second_backup, "my-skill").unwrap(),
            old_managed_digest: None,
            new_digest: Some(package.digest.clone()),
            removing: false,
            status: "committed".into(),
        },
    )
    .unwrap();
    drop(db);
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    recover(&db).unwrap();
    assert!(!second_backup.exists());
    assert_eq!(fs::read_to_string(target.join("notes.txt")).unwrap(), "new");
    let third_id = Uuid::new_v4().to_string();
    let third_backup = parent.join(format!(".cliora-backup-{third_id}"));
    fs::create_dir(&third_backup).unwrap();
    fs::write(
        third_backup.join("SKILL.md"),
        "---\nname: my-skill\ndescription: Old\n---\n",
    )
    .unwrap();
    fs::write(third_backup.join("notes.txt"), "old").unwrap();
    save_operation(
        &db,
        &SkillOperation {
            id: third_id.clone(),
            package_id: package.id.clone(),
            tool: "claude_code".into(),
            scope_key: "global".into(),
            target: target.clone(),
            stage: parent.join(format!(".cliora-stage-{third_id}")),
            backup: third_backup.clone(),
            old_digest: on_disk_as(&third_backup, "my-skill").unwrap(),
            old_managed_digest: None,
            new_digest: Some(package.digest.clone()),
            removing: false,
            status: "committed".into(),
        },
    )
    .unwrap();
    fs::remove_dir_all(&target).unwrap();
    drop(db);
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    recover(&db).unwrap();
    assert_eq!(fs::read_to_string(target.join("notes.txt")).unwrap(), "old");
    assert!(!third_backup.exists());
    assert!(installations(&db, &registry, &home, &package.id)
        .unwrap()
        .is_empty());
}

#[test]
fn committed_skill_recovery_keeps_a_modified_backup_and_journal() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    let source = temp.path().join("my-skill");
    fs::create_dir_all(&source).unwrap();
    fs::write(
        source.join("SKILL.md"),
        "---\nname: my-skill\ndescription: Package\n---\n",
    )
    .unwrap();
    fs::write(source.join("notes.txt"), "new").unwrap();
    let package = import_local(&db, source.to_str().unwrap(), None, None).unwrap();
    let target = temp.path().join("home/.claude/skills/my-skill");
    fs::create_dir_all(&target).unwrap();
    fs::write(
        target.join("SKILL.md"),
        fs::read(source.join("SKILL.md")).unwrap(),
    )
    .unwrap();
    fs::write(target.join("notes.txt"), "new").unwrap();
    let id = Uuid::new_v4().to_string();
    let parent = target.parent().unwrap();
    let backup = parent.join(format!(".cliora-backup-{id}"));
    fs::create_dir(&backup).unwrap();
    fs::write(
        backup.join("SKILL.md"),
        "---\nname: my-skill\ndescription: Old\n---\n",
    )
    .unwrap();
    fs::write(backup.join("notes.txt"), "old").unwrap();
    let old_digest = on_disk_as(&backup, "my-skill").unwrap();
    save_operation(
        &db,
        &SkillOperation {
            id: id.clone(),
            package_id: package.id.clone(),
            tool: "claude_code".into(),
            scope_key: "global".into(),
            target: target.clone(),
            stage: parent.join(format!(".cliora-stage-{id}")),
            backup: backup.clone(),
            old_digest,
            old_managed_digest: None,
            new_digest: Some(package.digest.clone()),
            removing: false,
            status: "committed".into(),
        },
    )
    .unwrap();
    fs::write(backup.join("notes.txt"), "changed after commit").unwrap();
    let other_parent = temp.path().join("home/.codex/skills");
    fs::create_dir_all(&other_parent).unwrap();
    let other_stage = other_parent.join(".cliora-stage-other");
    fs::create_dir(&other_stage).unwrap();
    fs::write(
        other_stage.join("SKILL.md"),
        fs::read(source.join("SKILL.md")).unwrap(),
    )
    .unwrap();
    save_operation(
        &db,
        &SkillOperation {
            id: "other".into(),
            package_id: package.id.clone(),
            tool: "codex".into(),
            scope_key: "global".into(),
            target: other_parent.join("my-skill"),
            stage: other_stage.clone(),
            backup: other_parent.join(".cliora-backup-other"),
            old_digest: None,
            old_managed_digest: None,
            new_digest: Some(package.digest.clone()),
            removing: false,
            status: "prepared".into(),
        },
    )
    .unwrap();
    let issues = recover_report(&db).unwrap();
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0].tool_id, "claude_code");
    assert!(issues[0].affects("claude_code", "global"));
    assert!(!issues[0].affects("codex", "global"));
    assert!(
        !other_stage.exists(),
        "healthy later operation must still recover"
    );
    assert_eq!(list(&db).unwrap().len(), 1);
    assert!(scan_native(
        &db,
        &Registry::builtins(),
        &temp.path().join("home"),
        "codex",
        Scope::Global,
        None
    )
    .unwrap()
    .is_empty());
    let unrelated = install(
        &db,
        &Registry::builtins(),
        &temp.path().join("home"),
        &package.id,
        "codex",
        Scope::Global,
        None,
    );
    assert_eq!(unrelated.status, "installed", "{}", unrelated.detail);
    let error = recover(&db).unwrap_err();
    assert!(error.contains("备份"), "{error}");
    assert_eq!(
        fs::read_to_string(backup.join("notes.txt")).unwrap(),
        "changed after commit"
    );
    assert_eq!(fs::read_to_string(target.join("notes.txt")).unwrap(), "new");
    let pending: i64 = db
        .with_connection(|conn| {
            conn.query_row("SELECT COUNT(*) FROM skill_operations", [], |row| {
                row.get(0)
            })
            .map_err(|error| error.to_string())
        })
        .unwrap();
    assert_eq!(pending, 1);
}

#[test]
fn import_rejects_missing_skill_manifest() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    let source = temp.path().join("empty-skill");
    fs::create_dir_all(&source).unwrap();
    assert!(import_local(&db, source.to_str().unwrap(), None, None).is_err());
}

#[test]
fn zip_import_keeps_bundle_and_requires_explicit_subdirectory_when_ambiguous() {
    use std::io::{Cursor, Write};
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options = zip::write::SimpleFileOptions::default();
    writer
        .start_file("repo-main/skills/alpha/SKILL.md", options)
        .unwrap();
    writer
        .write_all(b"---\nname: alpha\ndescription: Alpha\n---\n")
        .unwrap();
    writer
        .start_file("repo-main/skills/alpha/scripts/run.txt", options)
        .unwrap();
    writer.write_all(b"whole resource").unwrap();
    writer
        .start_file("repo-main/skills/beta/SKILL.md", options)
        .unwrap();
    writer
        .write_all(b"---\nname: beta\ndescription: Beta\n---\n")
        .unwrap();
    let bytes = writer.finish().unwrap().into_inner();
    let local_zip = temp.path().join("archive.zip");
    fs::write(&local_zip, &bytes).unwrap();
    let local_source = local_zip.to_str().unwrap();
    let local_db = Database::open(&temp.path().join("local.db")).unwrap();
    assert_eq!(list_zip_entries(local_source, true).unwrap(), vec!["repo-main/skills/alpha", "repo-main/skills/beta"]);
    assert!(preview_local_zip(&local_db, local_source, None).is_err());
    let preview = preview_local_zip(&local_db, local_source, Some("repo-main/skills/beta")).unwrap();
    assert_eq!(preview.file_count, 1);
    assert!(import_local_zip(&local_db, local_source, Some("repo-main/skills/alpha"), Some(&preview.digest), preview.existing_digest.as_deref()).is_err());
    let local_package = import_local_zip(&local_db, local_source, Some("repo-main/skills/alpha"), None, None).unwrap();
    assert_eq!(local_package.file_count, 2);
    assert!(preview_local_zip(&db, local_source, Some("../../outside")).is_err());
    assert!(import_zip_bytes(&db, "https://example.com/archive.zip", None, bytes.clone()).is_err());
    let package = import_zip_bytes(
        &db,
        "https://example.com/archive.zip",
        Some("repo-main/skills/alpha"),
        bytes,
    )
    .unwrap();
    assert_eq!(package.name, "alpha");
    assert_eq!(package.file_count, 2);
    assert_eq!(
        package.source,
        "https://example.com/archive.zip#repo-main/skills/alpha"
    );
}

#[test]
fn zip_import_rejects_parent_path_before_any_package_is_saved() {
    use std::io::{Cursor, Write};
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
    writer
        .start_file(
            "../escape/SKILL.md",
            zip::write::SimpleFileOptions::default(),
        )
        .unwrap();
    writer
        .write_all(b"---\nname: escape\ndescription: Nope\n---\n")
        .unwrap();
    let bytes = writer.finish().unwrap().into_inner();
    assert!(import_zip_bytes(&db, "https://example.com/escape.zip", None, bytes).is_err());
    assert!(list(&db).unwrap().is_empty());
}

#[test]
fn loose_frontmatter_stays_readable_and_round_trips_skill_markdown() {
    use crate::credentials::CredentialStore;
    use std::collections::HashMap;
    use std::sync::Mutex;
    #[derive(Default)]
    struct Store(Mutex<HashMap<String, String>>);
    impl CredentialStore for Store {
        fn put(&self, key: &str, value: &str) -> Result<(), String> { self.0.lock().unwrap().insert(key.into(), value.into()); Ok(()) }
        fn get(&self, key: &str) -> Result<String, String> { self.0.lock().unwrap().get(key).cloned().ok_or_else(|| "missing".into()) }
        fn delete(&self, key: &str) -> Result<(), String> { self.0.lock().unwrap().remove(key); Ok(()) }
    }
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    let registry = Registry::builtins();
    let home = temp.path().join("home");
    let mismatched = home.join(".claude/skills/crud-page");
    fs::create_dir_all(&mismatched).unwrap();
    let original = "---\nname: other-name\ndescription:\n---\n# page\n";
    fs::write(mismatched.join("SKILL.md"), original).unwrap();
    let bare = home.join(".claude/skills/lark-apps");
    fs::create_dir_all(&bare).unwrap();
    fs::write(bare.join("SKILL.md"), "# just markdown\n").unwrap();
    let described = home.join(".claude/skills/named-elsewhere");
    fs::create_dir_all(&described).unwrap();
    fs::write(described.join("SKILL.md"), "---\nname: wrong\ndescription: still here\n---\n").unwrap();
    let fresh = home.join(".claude/skills/fresh-skill");
    fs::create_dir_all(&fresh).unwrap();

    let found = scan_native(&db, &registry, &home, "claude_code", Scope::Global, None).unwrap();
    assert!(found.iter().all(|entry| entry.state == "external"), "{found:?}");
    assert_eq!(found.iter().map(|entry| entry.name.as_str()).collect::<Vec<_>>(), ["crud-page", "fresh-skill", "lark-apps", "named-elsewhere"]);
    assert_eq!(found.iter().find(|entry| entry.name == "crud-page").unwrap().detail, "");
    assert_eq!(found.iter().find(|entry| entry.name == "named-elsewhere").unwrap().detail, "still here");
    let issues = |name: &str| found.iter().find(|entry| entry.name == name).unwrap().issues.clone();
    assert_eq!(issues("crud-page"), ["name_mismatch", "description_missing"]);
    assert_eq!(issues("lark-apps"), ["frontmatter_missing"]);
    assert_eq!(issues("named-elsewhere"), ["name_mismatch"]);
    assert!(issues("fresh-skill").is_empty(), "a directory without SKILL.md has no manifest to check");

    let crud = found.iter().find(|entry| entry.name == "crud-page").unwrap();
    let document = read_document(&db, &registry, &home, "claude_code", Scope::Global, None, &crud.path).unwrap();
    assert_eq!(document.name, "crud-page");
    assert_eq!(document.content, original);
    let edited = format!("{original}\nedited\n");
    let store = Store::default();
    save_document(&db, &store, &registry, &home, "claude_code", Scope::Global, None, &crud.path, &document.content, &edited).unwrap();
    assert_eq!(fs::read_to_string(mismatched.join("SKILL.md")).unwrap(), edited);
    let again = read_document(&db, &registry, &home, "claude_code", Scope::Global, None, &crud.path).unwrap();
    assert_eq!(again.content, edited);
    save_document(&db, &store, &registry, &home, "claude_code", Scope::Global, None, &crud.path, &again.content, &again.content).unwrap();
    let stale = save_document(&db, &store, &registry, &home, "claude_code", Scope::Global, None, &crud.path, &document.content, "nope");
    assert!(stale.is_err(), "{stale:?}");
    assert_eq!(fs::read_to_string(mismatched.join("SKILL.md")).unwrap(), edited);

    let created = read_document(&db, &registry, &home, "claude_code", Scope::Global, None, &fresh.display().to_string()).unwrap();
    assert_eq!(created.content, "");
    save_document(&db, &store, &registry, &home, "claude_code", Scope::Global, None, &created.path, "", "# hello\n").unwrap();
    assert_eq!(fs::read_to_string(fresh.join("SKILL.md")).unwrap(), "# hello\n");

    let outside = temp.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    assert!(read_document(&db, &registry, &home, "claude_code", Scope::Global, None, &outside.display().to_string()).is_err());

    let source = temp.path().join("loose-skill");
    fs::create_dir_all(&source).unwrap();
    fs::write(source.join("SKILL.md"), "---\nname: not-the-dir\n---\nbody\n").unwrap();
    let package = import_local(&db, source.to_str().unwrap(), None, None).unwrap();
    assert_eq!(package.name, "loose-skill");
    assert!(package.description.is_empty());
}

#[test]
fn package_display_comes_from_the_stored_manifest_and_issues_do_not_block_install() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    let registry = Registry::builtins();
    let source = temp.path().join("folded");
    let long = "c".repeat(501);
    write_skill(&source, &format!("---\nname: Other\ndescription: >\n  Folded\n  text\ncompatibility: {long}\nlicense: MIT\n---\nbody\n"));
    let preview = preview_local(&db, source.to_str().unwrap()).unwrap();
    assert_eq!(preview.manifest.description, "Folded text");
    assert_eq!(preview.manifest.license.as_deref(), Some("MIT"));
    assert_eq!(preview.compatibility.as_deref(), Some(long.as_str()));
    assert_eq!(preview.manifest.issue_codes(), ["name_invalid", "name_mismatch", "compatibility_too_long"]);

    let package = import_local(&db, source.to_str().unwrap(), None, None).unwrap();
    assert_eq!(package.description, "Folded text");
    assert_eq!(package.compatibility.as_deref(), Some(long.as_str()), "a long requirement still needs confirmation");
    assert_eq!(package.issues, ["name_invalid", "name_mismatch", "compatibility_too_long"]);

    // A description saved by the old line reader is corrected on listing.
    db.with_connection(|conn| conn.execute("UPDATE skill_packages SET description = '>' WHERE id = ?1", [&package.id]).map(|_| ()).map_err(|error| error.to_string())).unwrap();
    let listed = list(&db).unwrap();
    assert_eq!(listed[0].description, "Folded text");
    assert_eq!(listed[0].issues, package.issues);

    let home = temp.path().join("home");
    assert_eq!(install(&db, &registry, &home, &package.id, "claude_code", Scope::Global, None).status, "installed");
    let entries = scan_native(&db, &registry, &home, "claude_code", Scope::Global, None).unwrap();
    assert_eq!(entries[0].state, "managed");
    assert_eq!(entries[0].detail, "Folded text");
    assert_eq!(entries[0].issues, package.issues);
}

#[test]
fn attachments_list_by_metadata_and_preview_read_only() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    let registry = Registry::builtins();
    let home = temp.path().join("home");
    let skill = home.join(".claude/skills/pdf");
    write_skill(&skill, "---\nname: pdf\ndescription: d\n---\n");
    fs::create_dir_all(skill.join("scripts")).unwrap();
    fs::create_dir_all(skill.join("references")).unwrap();
    fs::create_dir_all(skill.join("assets")).unwrap();
    fs::write(skill.join("scripts/extract.py"), "print('hi')\n").unwrap();
    fs::write(skill.join("references/REFERENCE.md"), "# Reference\n").unwrap();
    fs::write(skill.join("assets/logo.png"), [0x89, b'P', b'N', b'G', 0, 1, 2]).unwrap();
    fs::write(skill.join("references/big.md"), "x".repeat(256 * 1024 + 1)).unwrap();
    let dir = skill.display().to_string();

    let listing = list_files(&db, &registry, &home, "claude_code", Scope::Global, None, &dir).unwrap();
    assert!(!listing.truncated);
    let summary: Vec<_> = listing.files.iter().map(|file| (file.path.as_str(), file.size, file.readable)).collect();
    assert_eq!(summary, [
        ("assets/logo.png", Some(7), true),
        ("references/REFERENCE.md", Some(12), true),
        ("references/big.md", Some(256 * 1024 + 1), true),
        ("scripts/extract.py", Some(12), true),
    ]);

    let script = read_file(&db, &registry, &home, "claude_code", Scope::Global, None, &dir, "scripts/extract.py").unwrap();
    assert_eq!(script.text.as_deref(), Some("print('hi')\n"));
    assert_eq!(script.size, 12);
    assert_eq!(script.digest.as_deref().map(str::len), Some(64));
    let image = read_file(&db, &registry, &home, "claude_code", Scope::Global, None, &dir, "assets/logo.png").unwrap();
    assert!(image.text.is_none() && image.digest.is_some());
    assert_eq!(image.size, 7);
    let big = read_file(&db, &registry, &home, "claude_code", Scope::Global, None, &dir, "references/big.md").unwrap();
    assert!(big.text.is_none() && big.digest.is_some(), "over 256 KiB shows size and digest only");

    for bad in ["../pdf/SKILL.md", "scripts/../../pdf/SKILL.md", "", "scripts", "/etc/passwd", "C:/Windows/win.ini", "scripts\\extract.py"] {
        assert!(read_file(&db, &registry, &home, "claude_code", Scope::Global, None, &dir, bad).is_err(), "{bad}");
    }
    let outside = temp.path().join("outside");
    write_skill(&outside, "# outside\n");
    assert!(list_files(&db, &registry, &home, "claude_code", Scope::Global, None, &outside.display().to_string()).is_err());

    let bare = home.join(".claude/skills/bare");
    write_skill(&bare, "# only the manifest\n");
    let empty = list_files(&db, &registry, &home, "claude_code", Scope::Global, None, &bare.display().to_string()).unwrap();
    assert!(empty.files.is_empty() && !empty.truncated);

    // A read-only compatibility root is listed the same way.
    let compat = home.join(".claude/skills/pdf");
    let cursor = list_files(&db, &registry, &home, "cursor", Scope::Global, None, &compat.display().to_string()).unwrap();
    assert_eq!(cursor.files.len(), 4);
}

#[test]
fn attachment_limits_and_links_mark_entries_without_failing_the_listing() {
    let temp = tempfile::tempdir().unwrap();
    let many = temp.path().join("many");
    write_skill(&many, "# many\n");
    for index in 0..=MAX_FILES {
        fs::write(many.join(format!("f{index:03}.txt")), "x").unwrap();
    }
    let listing = list_attachments(&many.canonicalize().unwrap());
    assert!(listing.truncated);
    assert_eq!(listing.files.len(), MAX_FILES);
    fs::remove_file(many.join("f000.txt")).unwrap();
    let exact = list_attachments(&many.canonicalize().unwrap());
    assert!(!exact.truncated, "exactly the limit is complete");
    assert_eq!(exact.files.len(), MAX_FILES);

    let linked = temp.path().join("linked");
    write_skill(&linked, "# linked\n");
    fs::write(linked.join("kept.txt"), "kept").unwrap();
    let secret = temp.path().join("secret.txt");
    fs::write(&secret, "secret").unwrap();
    let secret_dir = temp.path().join("secret-dir");
    fs::create_dir_all(&secret_dir).unwrap();
    fs::write(secret_dir.join("inner.txt"), "inner").unwrap();
    #[cfg(windows)]
    let made = std::os::windows::fs::symlink_file(&secret, linked.join("escape.txt")).and_then(|_| std::os::windows::fs::symlink_dir(&secret_dir, linked.join("escape-dir")));
    #[cfg(not(windows))]
    let made = std::os::unix::fs::symlink(&secret, linked.join("escape.txt")).and_then(|_| std::os::unix::fs::symlink(&secret_dir, linked.join("escape-dir")));
    if made.is_err() { return; }
    let root = linked.canonicalize().unwrap();
    let listing = list_attachments(&root);
    let summary: Vec<_> = listing.files.iter().map(|file| (file.path.as_str(), file.readable)).collect();
    assert_eq!(summary, [("escape-dir", false), ("escape.txt", false), ("kept.txt", true)]);
    assert!(listing.files.iter().filter(|file| !file.readable).all(|file| !file.detail.is_empty()));
    assert!(read_attachment(&root, "escape.txt").is_err());
    assert!(read_attachment(&root, "escape-dir/inner.txt").is_err(), "a linked parent cannot lead outside");
    assert_eq!(read_attachment(&root, "kept.txt").unwrap().text.as_deref(), Some("kept"));
}

#[test]
fn references_resolve_shared_and_plugin_files_and_stay_inside_the_reference_root() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    let registry = Registry::builtins();
    let home = temp.path().join("home");
    let plugin = cursor_plugin(&home, true, "flow-plugin", "Flow");
    let skill = plugin.join("skills/execute");
    write_skill(&skill, "---\nname: execute\ndescription: d\n---\n");
    fs::create_dir_all(skill.join("references")).unwrap();
    fs::write(skill.join("references/execution.md"), "# Execution\n").unwrap();
    fs::write(skill.join("references/direct worker.md"), "# Direct\n").unwrap();
    write_skill(&plugin.join("skills/_shared"), "# shared\n");
    fs::write(plugin.join("skills/_shared/workflow-core.md"), "# Core\n").unwrap();
    write_skill(&plugin.join("skills/plan"), "---\nname: plan\ndescription: d\n---\n");
    fs::create_dir_all(plugin.join("skills/plan/references")).unwrap();
    fs::write(plugin.join("skills/plan/references/planning.md"), "# Planning\n").unwrap();
    fs::write(plugin.join("skills/plan/references/execution.md"), "# Other execution\n").unwrap();
    fs::create_dir_all(plugin.join("agents")).unwrap();
    fs::write(plugin.join("agents/reviewer.md"), "# Reviewer\n").unwrap();
    fs::write(home.join("secret.txt"), "secret").unwrap();
    let dir = skill.display().to_string();
    let resolve = |from: &str, targets: &[&str]| {
        let targets: Vec<String> = targets.iter().map(|item| item.to_string()).collect();
        resolve_references(&db, &registry, &home, "cursor", Scope::Global, None, &dir, from, &targets).unwrap()
    };
    let some = |path: &str| Some(path.to_owned());

    assert_eq!(resolve("SKILL.md", &[
        "../_shared/workflow-core.md",
        "references/execution.md",
        "execution.md",
        "workflow-core.md",
        "planning.md",
        "<plugin_root>/agents/reviewer.md",
        "agents/reviewer.md",
        "references/direct%20worker.md",
        "../_shared/workflow-core.md#dispatch",
        "SKILL.md",
    ]), [
        some("../_shared/workflow-core.md"),
        some("references/execution.md"),
        some("references/execution.md"),
        some("../_shared/workflow-core.md"),
        some("../plan/references/planning.md"),
        some("../../agents/reviewer.md"),
        some("../../agents/reviewer.md"),
        some("references/direct worker.md"),
        some("../_shared/workflow-core.md"),
        some("SKILL.md"),
    ]);
    // Links inside a referenced file resolve from that file's own folder.
    assert_eq!(resolve("references/execution.md", &["../../_shared/workflow-core.md", "execution.md"]), [
        some("../_shared/workflow-core.md"),
        some("references/execution.md"),
    ]);
    assert_eq!(resolve("../_shared/workflow-core.md", &["../execute/references/execution.md"]), [some("references/execution.md")]);
    // Outside the plugin, missing, ambiguous only outside the skill, URLs and absolute paths stay unresolved.
    let escape = format!("{}/secret.txt", "../".repeat(8));
    assert!(resolve("SKILL.md", &[
        escape.as_str(),
        "../../../../secret.txt",
        "missing.md",
        "https://example.com/a.md",
        "/etc/passwd",
        "C:/Windows/win.ini",
        "references/",
        "",
    ]).iter().all(Option::is_none));

    let core = read_reference(&db, &registry, &home, "cursor", Scope::Global, None, &dir, "../_shared/workflow-core.md").unwrap();
    assert_eq!(core.text.as_deref(), Some("# Core\n"));
    assert_eq!(core.path, "../_shared/workflow-core.md");
    assert_eq!(read_reference(&db, &registry, &home, "cursor", Scope::Global, None, &dir, "references/execution.md").unwrap().text.as_deref(), Some("# Execution\n"));
    for bad in ["../../../../secret.txt", "../../..", "", "/etc/passwd", "C:/Windows/win.ini", "references\\execution.md", "./SKILL.md"] {
        assert!(read_reference(&db, &registry, &home, "cursor", Scope::Global, None, &dir, bad).is_err(), "{bad}");
    }
}

#[test]
fn references_of_a_plain_skill_reach_its_skills_directory_but_never_home() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    let registry = Registry::builtins();
    let home = temp.path().join("home");
    let skill = home.join(".claude/skills/review");
    write_skill(&skill, "# review\n");
    write_skill(&home.join(".claude/skills/_shared"), "# shared\n");
    fs::write(home.join(".claude/skills/_shared/core.md"), "# Core\n").unwrap();
    fs::write(home.join(".claude/settings.json"), "{}").unwrap();
    let dir = skill.display().to_string();
    let targets = ["../_shared/core.md".to_owned(), "core.md".to_owned(), "../../settings.json".to_owned()];
    assert_eq!(
        resolve_references(&db, &registry, &home, "claude_code", Scope::Global, None, &dir, "SKILL.md", &targets).unwrap(),
        [Some("../_shared/core.md".to_owned()), Some("../_shared/core.md".to_owned()), None],
    );
    assert!(read_reference(&db, &registry, &home, "claude_code", Scope::Global, None, &dir, "../../settings.json").is_err());

    // A container that holds home falls back to the skill directory itself.
    let root = temp.path().join("top");
    let lone = root.join("lone");
    write_skill(&lone, "# lone\n");
    fs::write(root.join("beside.md"), "beside").unwrap();
    let lone = lone.canonicalize().unwrap();
    let fake_home = root.join("me");
    fs::create_dir_all(&fake_home).unwrap();
    let located = SkillFile { name: "lone".into(), file: lone.join("SKILL.md"), writable: true, plugin: false, plugin_root: None };
    assert_eq!(reference_root(&located, &lone, &fake_home), lone);
    assert!(read_reference_in(&lone, &reference_root(&located, &lone, &fake_home), "../beside.md").is_err());
}

fn write_skill(dir: &Path, body: &str) {
    fs::create_dir_all(dir).unwrap();
    fs::write(dir.join("SKILL.md"), body).unwrap();
}

fn cursor_plugin(home: &Path, enabled: bool, folder: &str, display: &str) -> PathBuf {
    let root = if enabled {
        home.join(".cursor/plugins/local").join(folder)
    } else {
        home.join(".cursor/plugins/.cliora-disabled-plugins").join(folder)
    };
    fs::create_dir_all(root.join(".cursor-plugin")).unwrap();
    fs::write(
        root.join(".cursor-plugin/plugin.json"),
        format!(r#"{{"name":"{display}"}}"#),
    )
    .unwrap();
    root
}

#[test]
fn plugin_skills_join_the_same_scan_without_using_observations() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    let registry = Registry::builtins();
    let home = temp.path().join("home");
    write_skill(
        &home.join(".cursor/skills/local-write"),
        "---\ndescription: Writable document\n---\n",
    );
    write_skill(
        &home.join(".claude/skills/compat-read"),
        "---\ndescription: Compat document\n---\n",
    );
    let alpha = cursor_plugin(&home, true, "alpha-plugin", "Alpha Pack");
    write_skill(&alpha.join("skills/alpha-skill"), "---\ndescription: Alpha document\n---\n");
    write_skill(&alpha.join("skills/beta-skill"), "---\ndescription: Beta document\n---\n");
    fs::create_dir_all(alpha.join("skills/notes")).unwrap();
    fs::write(alpha.join("skills/notes/README.md"), "not a skill\n").unwrap();
    let gamma = cursor_plugin(&home, false, "gamma-plugin", "Gamma Pack");
    write_skill(&gamma.join("skills/gamma-skill"), "---\ndescription: Gamma document\n---\n");
    let outside = temp.path().join("outside-skill");
    write_skill(&outside, "---\ndescription: Outside\n---\n");
    let escaped = alpha.join("skills/escaped");
    #[cfg(windows)]
    let linked = std::os::windows::fs::symlink_dir(&outside, &escaped);
    #[cfg(not(windows))]
    let linked = std::os::unix::fs::symlink(&outside, &escaped);

    let entries = scan_native(&db, &registry, &home, "cursor", Scope::Global, None).unwrap();
    let by_name = |name: &str| entries.iter().find(|entry| entry.name == name).unwrap_or_else(|| panic!("missing {name}"));
    assert_eq!(by_name("local-write").source, "writable");
    assert_eq!(by_name("local-write").state, "external");
    assert!(by_name("local-write").plugin_name.is_none());
    assert_eq!(by_name("compat-read").source, "read_only");
    assert_eq!(by_name("compat-read").state, "read_only");
    assert!(by_name("compat-read").detail.contains("只读"));
    for name in ["alpha-skill", "beta-skill"] {
        let entry = by_name(name);
        assert_eq!(entry.source, "plugin");
        assert_eq!(entry.plugin_name.as_deref(), Some("Alpha Pack"));
        assert_eq!(entry.plugin_enabled, Some(true));
        assert_eq!(entry.state, "read_only");
        assert!(entry.package_id.is_none());
        assert!(entry.digest.is_none());
    }
    let gamma_entry = by_name("gamma-skill");
    assert_eq!(gamma_entry.source, "plugin");
    assert_eq!(gamma_entry.plugin_name.as_deref(), Some("Gamma Pack"));
    assert_eq!(gamma_entry.plugin_enabled, Some(false));
    assert!(entries.iter().all(|entry| entry.name != "notes" && entry.name != "escaped" && entry.name != "outside-skill"));
    if linked.is_ok() {
        assert!(escaped.exists() || escaped.symlink_metadata().is_ok());
    }

    fs::rename(&gamma, home.join(".cursor/plugins/local/gamma-plugin")).unwrap();
    let enabled = scan_native(&db, &registry, &home, "cursor", Scope::Global, None).unwrap();
    let gamma_entry = enabled.iter().find(|entry| entry.name == "gamma-skill").unwrap();
    assert_eq!(gamma_entry.plugin_enabled, Some(true));
    assert_eq!(gamma_entry.plugin_name.as_deref(), Some("Gamma Pack"));
}

#[test]
fn plugin_skill_files_expand_only_inside_the_plugin_root() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("plugin");
    let nested = root.join("skills").join("literature-review");
    write_skill(&nested, "---\ndescription: Review\n---\n");
    let direct = root.join("direct");
    write_skill(&direct, "---\ndescription: Direct\n---\n");
    let outside = temp.path().join("outside");
    write_skill(&outside, "---\ndescription: Outside\n---\n");
    let mut found = Vec::new();
    let mut seen = Vec::new();
    let root = root.canonicalize().unwrap();
    expand_plugin_skill_resource(&root, &root.join("skills"), "Pack", Some(true), &mut found, &mut seen).unwrap();
    expand_plugin_skill_resource(&root, &direct.join("SKILL.md"), "Pack", None, &mut found, &mut seen).unwrap();
    expand_plugin_skill_resource(&root, &outside, "Pack", Some(false), &mut found, &mut seen).unwrap();
    expand_plugin_skill_resource(&root, &root.join("skills"), "Pack", Some(true), &mut found, &mut seen).unwrap();
    let names: Vec<_> = found.iter().map(|item| item.name.as_str()).collect();
    assert_eq!(names, vec!["literature-review", "direct"]);
    assert_eq!(found[0].plugin_enabled, Some(true));
    assert_eq!(found[1].plugin_enabled, None);
    assert!(found.iter().all(|item| item.plugin_name == "Pack"));
}

#[test]
fn one_unreadable_plugin_skill_keeps_the_rest_of_the_table() {
    use crate::credentials::CredentialStore;
    use std::collections::HashMap;
    use std::sync::Mutex;
    #[derive(Default)]
    struct Store(Mutex<HashMap<String, String>>);
    impl CredentialStore for Store {
        fn put(&self, key: &str, value: &str) -> Result<(), String> { self.0.lock().unwrap().insert(key.into(), value.into()); Ok(()) }
        fn get(&self, key: &str) -> Result<String, String> { self.0.lock().unwrap().get(key).cloned().ok_or_else(|| "missing".into()) }
        fn delete(&self, key: &str) -> Result<(), String> { self.0.lock().unwrap().remove(key); Ok(()) }
    }
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    let registry = Registry::builtins();
    let home = temp.path().join("home");
    let store = Store::default();
    let alpha = cursor_plugin(&home, true, "alpha-plugin", "Alpha Pack");
    write_skill(&alpha.join("skills/alpha-skill"), "---\ndescription: Alpha document\n---\n");
    write_skill(&alpha.join("skills/bad-skill"), "placeholder");
    fs::write(alpha.join("skills/bad-skill/SKILL.md"), [0xff, 0xfe]).unwrap();
    let compat = home.join(".claude/skills/compat-read");
    write_skill(&compat, "---\ndescription: Compat document\n---\n");
    let before = fs::read(compat.join("SKILL.md")).unwrap();

    let entries = scan_native(&db, &registry, &home, "cursor", Scope::Global, None).unwrap();
    let bad = entries.iter().find(|entry| entry.name == "bad-skill").unwrap();
    assert_eq!(bad.state, "unreadable");
    assert_eq!(bad.source, "plugin");
    assert!(bad.detail.contains("UTF-8"));
    let good = entries.iter().find(|entry| entry.name == "alpha-skill").unwrap();
    let document = read_document(&db, &registry, &home, "cursor", Scope::Global, None, &good.path).unwrap();
    assert!(document.content.contains("Alpha document"));
    let rejected = save_document(&db, &store, &registry, &home, "cursor", Scope::Global, None, &good.path, &document.content, "changed\n");
    assert!(rejected.unwrap_err().contains("插件"));
    assert!(fs::read_to_string(alpha.join("skills/alpha-skill/SKILL.md")).unwrap().contains("Alpha document"));
    let compat_entry = entries.iter().find(|entry| entry.name == "compat-read").unwrap();
    let compat_doc = read_document(&db, &registry, &home, "cursor", Scope::Global, None, &compat_entry.path).unwrap();
    let message = save_document(&db, &store, &registry, &home, "cursor", Scope::Global, None, &compat_entry.path, &compat_doc.content, "changed\n").unwrap_err();
    assert!(message.contains("只读"), "{message}");
    assert!(!message.contains("插件"), "{message}");
    import_local(&db, &compat_entry.path, None, None).unwrap();
    assert_eq!(fs::read(compat.join("SKILL.md")).unwrap(), before);
}

#[test]
fn missing_plugin_support_and_unmanaged_scopes_do_not_fail_the_skill_table() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    let registry = Registry::builtins();
    let home = temp.path().join("home");
    write_skill(&home.join(".cline/skills/only-local"), "---\ndescription: Local\n---\n");
    write_skill(
        &home.join(".cline/plugins/managed/fake/skills/hidden-skill"),
        "---\ndescription: Hidden\n---\n",
    );
    let entries = scan_native(&db, &registry, &home, "cline", Scope::Global, None).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].name, "only-local");
    assert_eq!(entries[0].source, "writable");
    assert!(entries[0].plugin_name.is_none());

    let project = temp.path().join("work");
    write_skill(&project.join(".cursor/skills/review"), "---\ndescription: Review\n---\n");
    let plugin = cursor_plugin(&home, true, "alpha-plugin", "Alpha Pack");
    write_skill(&plugin.join("skills/alpha-skill"), "---\ndescription: Alpha\n---\n");
    let project_entries = scan_native(
        &db,
        &registry,
        &home,
        "cursor",
        Scope::Project,
        Some(&project.display().to_string()),
    )
    .unwrap();
    assert!(project_entries.iter().any(|entry| entry.name == "review" && entry.source == "writable"));
    assert!(project_entries.iter().all(|entry| entry.source != "plugin"));
    let missing = scan_native(&db, &registry, &home, "cursor", Scope::Project, None).unwrap_err();
    assert!(missing.contains("请选择项目"), "{missing}");
    assert!(!missing.contains("本地插件"), "{missing}");
}

#[test]
fn plugin_inventory_failure_and_the_combined_limit_fail_the_whole_table() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    let registry = Registry::builtins();
    let home = temp.path().join("home");
    write_skill(&home.join(".kimi-code/skills/still-there"), "---\ndescription: Still\n---\n");
    fs::create_dir_all(home.join(".kimi-code/plugins")).unwrap();
    fs::write(home.join(".kimi-code/plugins/installed.json"), "{").unwrap();
    let failed = scan_native(&db, &registry, &home, "kimi_code", Scope::Global, None).unwrap_err();
    assert!(failed.contains("插件安装记录"), "{failed}");

    let home = temp.path().join("limited");
    for index in 0..128 {
        write_skill(
            &home.join(format!(".cursor/skills/skill-{index}")),
            "---\ndescription: Counted\n---\n",
        );
    }
    let plugin = cursor_plugin(&home, true, "alpha-plugin", "Alpha Pack");
    write_skill(&plugin.join("skills/one-more"), "---\ndescription: Extra\n---\n");
    let limited = scan_native(&db, &registry, &home, "cursor", Scope::Global, None).unwrap_err();
    assert!(limited.contains("128"), "{limited}");
}

#[test]
fn readonly_or_plugin_skills_remain_when_the_writable_root_is_empty() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    let registry = Registry::builtins();
    let home = temp.path().join("home");
    write_skill(&home.join(".claude/skills/compat-read"), "---\ndescription: Compat\n---\n");
    let plugin = cursor_plugin(&home, true, "alpha-plugin", "Alpha Pack");
    write_skill(&plugin.join("skills/alpha-skill"), "---\ndescription: Alpha\n---\n");
    fs::create_dir_all(home.join(".kimi-code/plugins/managed/quiet")).unwrap();
    fs::write(
        home.join(".kimi-code/plugins/managed/quiet/kimi.plugin.json"),
        r#"{"name":"Quiet Pack"}"#,
    )
    .unwrap();
    write_skill(
        &home.join(".kimi-code/plugins/managed/quiet/skills/quiet-skill"),
        "---\ndescription: Quiet\n---\n",
    );
    let cursor = scan_native(&db, &registry, &home, "cursor", Scope::Global, None).unwrap();
    assert!(cursor.iter().any(|entry| entry.name == "compat-read" && entry.source == "read_only"));
    assert!(cursor.iter().any(|entry| entry.name == "alpha-skill" && entry.plugin_name.as_deref() == Some("Alpha Pack")));
    assert!(cursor.iter().all(|entry| entry.source != "writable"));
    let kimi = scan_native(&db, &registry, &home, "kimi_code", Scope::Global, None).unwrap();
    let quiet = kimi.iter().find(|entry| entry.name == "quiet-skill").unwrap();
    assert_eq!(quiet.source, "plugin");
    assert_eq!(quiet.plugin_name.as_deref(), Some("Quiet Pack"));
    assert_eq!(quiet.plugin_enabled, None);
    assert_eq!(quiet.state, "read_only");
}

#[test]
fn codebuddy_user_plugin_skills_stay_global_and_leave_the_project_list() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    let registry = Registry::builtins();
    let home = temp.path().join("home");
    let project = temp.path().join("work");
    fs::create_dir_all(&project).unwrap();
    let user_plugin = temp.path().join("user-plugin");
    let project_plugin = temp.path().join("project-plugin");
    write_skill(&user_plugin.join("skills/user-skill"), "---\ndescription: User plugin\n---\n");
    write_skill(&project_plugin.join("skills/project-skill"), "---\ndescription: Project plugin\n---\n");
    let project_path = project.display().to_string();
    let ledger = serde_json::json!({
        "version": 2,
        "plugins": {
            "user@market": [{
                "scope": "user",
                "installPath": user_plugin.display().to_string(),
                "version": "1.0.0"
            }],
            "project@market": [{
                "scope": "project",
                "projectPath": project_path,
                "installPath": project_plugin.display().to_string(),
                "version": "1.0.0"
            }]
        }
    });
    let root = home.join(".codebuddy");
    fs::create_dir_all(root.join("plugins")).unwrap();
    fs::write(root.join("plugins/installed_plugins.json"), ledger.to_string()).unwrap();

    let global = scan_native(&db, &registry, &home, "codebuddy", Scope::Global, None).unwrap();
    assert!(global.iter().any(|entry| entry.name == "user-skill" && entry.source == "plugin"));
    assert!(global.iter().all(|entry| entry.name != "project-skill"));

    let project_entries = scan_native(
        &db,
        &registry,
        &home,
        "codebuddy",
        Scope::Project,
        Some(&project_path),
    )
    .unwrap();
    assert!(project_entries.iter().all(|entry| entry.name != "user-skill"));
    assert!(project_entries.iter().any(|entry| entry.name == "project-skill" && entry.source == "plugin"));
}

#[test]
fn antigravity_global_scan_lists_the_159_read_only_discovery_roots() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    let registry = Registry::builtins();
    let home = temp.path().join("home");
    let gemini = home.join(".gemini");
    // Writable brand root: one valid skill and one directory without SKILL.md.
    write_skill(
        &gemini.join("antigravity-cli/skills/demo-skill"),
        "---\nname: demo-skill\ndescription: brand root copy\n---\nbody",
    );
    fs::create_dir_all(gemini.join("antigravity-cli/skills/no-manifest")).unwrap();
    // Shared root carries the same name; config and builtin roots carry more.
    write_skill(
        &gemini.join("skills/demo-skill"),
        "---\nname: demo-skill\ndescription: shared root copy\n---\nbody",
    );
    write_skill(
        &gemini.join("config/skills/config-skill"),
        "---\nname: config-skill\ndescription: config root copy\n---\nbody",
    );
    write_skill(
        &gemini.join("antigravity-cli/builtin/skills/builtin-skill"),
        "---\nname: builtin-skill\ndescription: builtin copy\n---\nbody",
    );
    let entries = scan_native(&db, &registry, &home, "antigravity", Scope::Global, None).unwrap();
    let by_name: std::collections::BTreeMap<&str, Vec<&NativeSkillEntry>> =
        entries.iter().fold(std::collections::BTreeMap::new(), |mut map, entry| {
            map.entry(entry.name.as_str()).or_default().push(entry);
            map
        });
    // Directory contract: no SKILL.md means it is not a skill for agy.
    assert!(!by_name.contains_key("no-manifest"));
    let demo = &by_name["demo-skill"];
    assert_eq!(demo.len(), 2);
    let brand = demo.iter().find(|entry| entry.source == "writable").unwrap();
    assert_eq!(brand.state, "external");
    let shared = demo.iter().find(|entry| entry.source == "read_only").unwrap();
    assert_eq!(shared.state, "read_only");
    assert!(shared.detail.starts_with("Shared 目录"), "{}", shared.detail);
    // Same-name sources are marked on every copy; the precedence itself is
    // the CLI's own and is not claimed.
    for entry in demo {
        assert!(entry.issues.iter().any(|code| code == "duplicate_name"), "{entry:?}");
    }
    for name in ["config-skill", "builtin-skill"] {
        let entry = &by_name[name][0];
        assert_eq!(entry.state, "read_only");
        assert!(!entry.issues.iter().any(|code| code == "duplicate_name"));
    }
}

#[test]
fn antigravity_project_scan_reads_skills_json_sources_and_keeps_them_read_only() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    let registry = Registry::builtins();
    let home = temp.path().join("home");
    let project_path = temp.path().join("project");
    fs::create_dir_all(project_path.join(".agents")).unwrap();
    fs::write(
        project_path.join(".agents").join("skills.json"),
        r#"{"entries":[{"path":"shared-skills","exclude":["experimental-.*"]}]}"#,
    )
    .unwrap();
    write_skill(
        &project_path.join(".agents/skills/workspace-skill"),
        "---\nname: workspace-skill\ndescription: standard root\n---\nbody",
    );
    write_skill(
        &project_path.join("shared-skills/declared-skill"),
        "---\nname: declared-skill\ndescription: declared source\n---\nbody",
    );
    // Excluded by the manifest's name filter: not part of the discovery.
    write_skill(
        &project_path.join("shared-skills/experimental-mock"),
        "---\nname: experimental-mock\ndescription: excluded\n---\nbody",
    );
    // Contract-breaking frontmatter stays on the list with its issues; the
    // state is the directory's actual status, never a claimed load.
    write_skill(
        &project_path.join("shared-skills/declared-broken"),
        "# no frontmatter\n",
    );
    let entries = scan_native(
        &db,
        &registry,
        &home,
        "antigravity",
        Scope::Project,
        Some(&project_path.display().to_string()),
    )
    .unwrap();
    let names: Vec<&str> = entries.iter().map(|entry| entry.name.as_str()).collect();
    assert!(names.contains(&"workspace-skill"), "{entries:?}");
    assert!(names.contains(&"declared-skill"), "{entries:?}");
    assert!(names.contains(&"declared-broken"), "{entries:?}");
    assert!(!names.contains(&"experimental-mock"), "{entries:?}");
    let declared = entries.iter().find(|entry| entry.name == "declared-skill").unwrap();
    assert_eq!(declared.state, "read_only");
    assert_eq!(declared.source, "read_only");
    assert!(declared.detail.starts_with("skills.json · shared-skills"), "{}", declared.detail);
    let broken = entries.iter().find(|entry| entry.name == "declared-broken").unwrap();
    assert_eq!(broken.state, "read_only");
    assert!(broken.issues.iter().any(|code| code == "frontmatter_missing"), "{broken:?}");
    // The declared document reads through the same locator, and writing it
    // stays refused: declared sources are discovery rows, not write targets.
    let document = read_document(
        &db,
        &registry,
        &home,
        "antigravity",
        Scope::Project,
        Some(&project_path.display().to_string()),
        &declared.path.clone(),
    )
    .unwrap();
    assert!(document.content.contains("declared source"));
    #[derive(Default)]
    struct SaveStore(Mutex<std::collections::HashMap<String, String>>);
    impl crate::credentials::CredentialStore for SaveStore {
        fn put(&self, key: &str, value: &str) -> Result<(), String> { self.0.lock().unwrap().insert(key.into(), value.into()); Ok(()) }
        fn get(&self, key: &str) -> Result<String, String> { self.0.lock().unwrap().get(key).cloned().ok_or("missing".into()) }
        fn delete(&self, key: &str) -> Result<(), String> { self.0.lock().unwrap().remove(key); Ok(()) }
    }
    let credentials = SaveStore::default();
    assert!(save_document(
        &db,
        &credentials,
        &registry,
        &home,
        "antigravity",
        Scope::Project,
        Some(&project_path.display().to_string()),
        &declared.path.clone(),
        &document.content,
        "edited",
    )
    .is_err());
    // The standard project root stays writable: editing SKILL.md there goes
    // through the shared transactional save and re-reads as the new content.
    let workspace = entries.iter().find(|entry| entry.name == "workspace-skill").unwrap();
    let original = read_document(
        &db,
        &registry,
        &home,
        "antigravity",
        Scope::Project,
        Some(&project_path.display().to_string()),
        &workspace.path.clone(),
    )
    .unwrap();
    let edited = original.content.replace("standard root", "standard root edited");
    save_document(
        &db,
        &credentials,
        &registry,
        &home,
        "antigravity",
        Scope::Project,
        Some(&project_path.display().to_string()),
        &workspace.path.clone(),
        &original.content,
        &edited,
    )
    .unwrap();
    let reread = read_document(
        &db,
        &registry,
        &home,
        "antigravity",
        Scope::Project,
        Some(&project_path.display().to_string()),
        &workspace.path.clone(),
    )
    .unwrap();
    assert!(reread.content.contains("standard root edited"));
    assert_eq!(
        reread.content,
        fs::read_to_string(project_path.join(".agents/skills/workspace-skill/SKILL.md")).unwrap()
    );
}

#[test]
fn antigravity_enable_refuses_contract_breaking_packages_while_others_stay_enabled() {
    #[derive(Default)]
    struct Store(Mutex<std::collections::HashMap<String, String>>);
    impl crate::credentials::CredentialStore for Store {
        fn put(&self, key: &str, value: &str) -> Result<(), String> { self.0.lock().unwrap().insert(key.into(), value.into()); Ok(()) }
        fn get(&self, key: &str) -> Result<String, String> { self.0.lock().unwrap().get(key).cloned().ok_or("missing".into()) }
        fn delete(&self, key: &str) -> Result<(), String> { self.0.lock().unwrap().remove(key); Ok(()) }
    }
    let credentials = Store::default();
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("cliora.db")).unwrap();
    let registry = Registry::builtins();
    let home = temp.path().join("home");
    let broken_source = temp.path().join("broken-skill");
    write_skill(&broken_source, "---\nname: broken-skill\ndescription: \n---\nbody");
    let broken = import_local(&db, broken_source.to_str().unwrap(), None, None).unwrap();
    assert!(broken.issues.iter().any(|code| code == "description_missing"), "{broken:?}");
    assert_eq!(
        install(&db, &registry, &home, &broken.id, "antigravity", Scope::Global, None).status,
        "installed"
    );
    // Disabling still works; re-enabling is refused with the verified
    // frontmatter contract instead of claiming agy will load it.
    set_enabled(&db, &credentials, &registry, &home, &broken.id, "antigravity", Scope::Global, None, false).unwrap();
    let error = set_enabled(&db, &credentials, &registry, &home, &broken.id, "antigravity", Scope::Global, None, true).unwrap_err();
    assert!(error.contains("frontmatter") && error.contains("description_missing"), "{error}");
    // The default adapters keep the shared behavior: the same broken package
    // still enables on a CLI without the verified contract.
    let claude_source = temp.path().join("claude-copy");
    write_skill(&claude_source, "---\nname: broken-skill\ndescription: \n---\nbody");
    let claude_package = import_local(&db, claude_source.to_str().unwrap(), None, None).unwrap();
    assert_eq!(
        install(&db, &registry, &home, &claude_package.id, "claude_code", Scope::Global, None).status,
        "installed"
    );
    set_enabled(&db, &credentials, &registry, &home, &claude_package.id, "claude_code", Scope::Global, None, false).unwrap();
    set_enabled(&db, &credentials, &registry, &home, &claude_package.id, "claude_code", Scope::Global, None, true).unwrap();
}


#[test]
fn streamed_inventory_matches_package_digest_and_list_metadata() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("streamed-skill");
    fs::create_dir_all(root.join("a")).unwrap();
    fs::write(root.join("SKILL.md"), "---\ndescription: Streamed package\ncompatibility: Any CLI\n---\n# Body\n").unwrap();
    // Ordering, JSON escaping, empty files and all base64 padding lengths.
    for (name, bytes) in [("a.txt", vec![0]), ("a/child", vec![0, 255]), ("empty", vec![]), (if cfg!(windows) { "quoted-file" } else { "quoted\"file" }, vec![1, 2, 3]), ("large.bin", vec![42; 1024 * 1024])] {
        fs::write(root.join(name), bytes).unwrap();
    }
    let (_, _, files, expected) = snapshot(&root).unwrap();
    assert_eq!(expected, crate::hex_lower(&Sha256::digest(serde_json::to_vec(&files).unwrap())));
    assert_eq!(inventory_digest(&root).unwrap(), expected);
    let db = Database::open(&temp.path().join("app.db")).unwrap();
    let imported = import_local(&db, root.to_str().unwrap(), None, None).unwrap();
    let listed = list(&db).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].file_count, files.len());
    assert_eq!(listed[0].description, imported.description);
    assert_eq!(listed[0].compatibility, imported.compatibility);
    assert_eq!(listed[0].issues, imported.issues);
    fs::write(root.join("large.bin"), [1, 2, 3]).unwrap();
    assert_ne!(inventory_digest(&root).unwrap(), expected);
    fs::File::create(root.join("oversized")).unwrap().set_len(MAX_BYTES as u64 + 1).unwrap();
    assert!(inventory_digest(&root).is_err());
}

#[test]
#[ignore = "synthetic before/after performance measurement"]
fn skill_inventory_memory_benchmark() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("bench-skill");
    fs::create_dir(&root).unwrap();
    fs::write(root.join("SKILL.md"), "---\ndescription: Benchmark\n---\n").unwrap();
    for index in 0..96 { fs::write(root.join(format!("attachment-{index:03}.bin")), vec![42; 96 * 1024]).unwrap(); }
    let baseline = std::env::var_os("CLIORA_BENCH_BASELINE").is_some();
    let started = std::time::Instant::now();
    for _ in 0..10 {
        if baseline {
            let mut files = BTreeMap::new();
            collect(&root, &root, &mut files, &mut 0).unwrap();
            std::hint::black_box(Sha256::digest(serde_json::to_vec(&files).unwrap()));
        } else { std::hint::black_box(inventory_digest(&root).unwrap()); }
    }
    eprintln!("baseline={baseline} files=97 attachment_bytes=9437184 iterations=10 elapsed_ms={:.2}", started.elapsed().as_secs_f64() * 1000.0);
}
