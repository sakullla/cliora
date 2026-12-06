use super::*;
use std::io::Write as _;
use std::net::{TcpListener, TcpStream};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::thread;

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

#[derive(Default)]
struct ServerState {
    files: BTreeMap<String, (Vec<u8>, u32)>,
    fail_manifest_write: bool,
    truncate_manifest_write: bool,
    fail_space_write: bool,
    fail_space_finalization: bool,
    fail_auth: bool,
}

struct Server {
    endpoint: String,
    state: Arc<Mutex<ServerState>>,
    stop: Arc<AtomicBool>,
    thread: Option<thread::JoinHandle<()>>,
}

impl Server {
    fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let endpoint = format!(
            "http://127.0.0.1:{}/dav/",
            listener.local_addr().unwrap().port()
        );
        let state = Arc::new(Mutex::new(ServerState::default()));
        let stop = Arc::new(AtomicBool::new(false));
        let state_copy = state.clone();
        let stop_copy = stop.clone();
        let thread = thread::spawn(move || {
            while !stop_copy.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let state = state_copy.clone();
                        thread::spawn(move || serve(stream, &state));
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5))
                    }
                    Err(_) => break,
                }
            }
        });
        Self {
            endpoint,
            state,
            stop,
            thread: Some(thread),
        }
    }
}
impl Drop for Server {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(thread) = self.thread.take() {
            thread.join().unwrap();
        }
    }
}

fn serve(mut stream: TcpStream, shared: &Arc<Mutex<ServerState>>) {
    stream.set_nonblocking(false).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        let count = match stream.read(&mut chunk) {
            Ok(count) if count > 0 => count,
            _ => return,
        };
        bytes.extend_from_slice(&chunk[..count]);
        if let Some(index) = bytes.windows(4).position(|part| part == b"\r\n\r\n") {
            break index + 4;
        }
        if bytes.len() > 64_000 {
            return;
        }
    };
    let header = String::from_utf8_lossy(&bytes[..header_end]);
    let mut lines = header.lines();
    let first = lines.next().unwrap_or("");
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("");
    let mut headers = BTreeMap::new();
    for line in lines {
        if let Some((key, value)) = line.split_once(':') {
            headers.insert(key.trim().to_ascii_lowercase(), value.trim().to_owned());
        }
    }
    let length = headers
        .get("content-length")
        .and_then(|text| text.parse::<usize>().ok())
        .unwrap_or(0);
    let mut body = bytes[header_end..].to_vec();
    while body.len() < length {
        let count = match stream.read(&mut chunk) {
            Ok(count) if count > 0 => count,
            _ => return,
        };
        body.extend_from_slice(&chunk[..count]);
    }
    let mut state = shared.lock().unwrap();
    let (status, response, etag) = if state.fail_auth {
        (401, Vec::new(), None)
    } else if method == "MKCOL" {
        (201, Vec::new(), None)
    } else if method == "PROPFIND" {
        (207, b"<multistatus/>".to_vec(), None)
    } else if method == "GET" {
        state
            .files
            .get(path)
            .map(|(bytes, version)| (200, bytes.clone(), Some(format!("\"{version}\""))))
            .unwrap_or((404, Vec::new(), None))
    } else if method == "PUT" {
        if state.fail_manifest_write && path.ends_with("manifest.cliora")
            || state.fail_space_write
                && path.ends_with("space.cliora")
                && headers.contains_key("if-match")
            || state.fail_space_finalization
                && path.ends_with("space.cliora")
                && headers.contains_key("if-match")
                && serde_json::from_slice::<serde_json::Value>(&body)
                    .ok()
                    .is_some_and(|space| space["previous"].as_array().is_some_and(Vec::is_empty))
        {
            (503, Vec::new(), None)
        } else {
            let existing = state.files.get(path).map(|(_, version)| *version);
            let if_match = headers.get("if-match");
            let if_none = headers.get("if-none-match");
            if if_none.is_some_and(|value| value == "*") && existing.is_some()
                || if_match.is_some_and(|value| {
                    existing.map(|version| format!("\"{version}\"")).as_ref() != Some(value)
                })
            {
                (412, Vec::new(), None)
            } else {
                let version = existing.unwrap_or(0) + 1;
                let length = if state.truncate_manifest_write && path.ends_with("/manifest.cliora") {
                    0
                } else {
                    length
                };
                state
                    .files
                    .insert(path.into(), (body[..length].to_vec(), version));
                (201, Vec::new(), Some(format!("\"{version}\"")))
            }
        }
    } else if method == "DELETE" {
        let existing = state.files.get(path).map(|(_, version)| *version);
        if existing.is_none() {
            (404, Vec::new(), None)
        } else if headers.get("if-match")
            != existing.map(|version| format!("\"{version}\"")).as_ref()
        {
            (412, Vec::new(), None)
        } else {
            state.files.remove(path);
            (204, Vec::new(), None)
        }
    } else {
        (405, Vec::new(), None)
    };
    drop(state);
    let text = format!(
        "HTTP/1.1 {status} Test\r\nContent-Length: {}\r\nConnection: close\r\n{}\r\n",
        response.len(),
        etag.map(|value| format!("ETag: {value}\r\n"))
            .unwrap_or_default()
    );
    let _ = stream.write_all(text.as_bytes());
    let _ = stream.write_all(&response);
}

fn database(path: &std::path::Path) -> Database {
    std::fs::create_dir_all(path).unwrap();
    Database::open(&path.join("cliora.db")).unwrap()
}
fn put_library(db: &Database, body: &str) {
    db.with_connection(|conn| {
        conn.execute("INSERT INTO library_items (id,kind,title,body,category,project_id,version,updated_at) VALUES ('library-1','prompt','Example',?1,'',NULL,1,1)
            ON CONFLICT(id) DO UPDATE SET body=excluded.body,version=version+1,updated_at=updated_at+1",[body]).unwrap();
        Ok(())
    }).unwrap();
}
fn body(db: &Database) -> Option<String> {
    db.with_connection(|conn| {
        conn.query_row(
            "SELECT body FROM library_items WHERE id='library-1'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| error.to_string())
    })
    .unwrap()
}

#[test]
fn webdav_projects_and_project_configuration_stay_local_with_legacy_heads() {
    let server = Server::new();
    let temp = tempfile::tempdir().unwrap();
    let db = database(&temp.path().join("existing"));
    let fresh = database(&temp.path().join("fresh"));
    let store = MemoryCredentials::default();
    let registry = Registry::builtins();
    db.with_connection(|conn| {
        for id in ["same", "deleted"] {
            conn.execute("INSERT INTO projects(id,name,path,preferred_tool,last_opened) VALUES (?1,'Local',?2,NULL,0)", params![id, format!(r"C:\work\{id}")]).unwrap();
        }
        Ok(())
    }).unwrap();
    configure(&db, &store, setup(&server)).unwrap();
    let config = read_config(&db).unwrap().unwrap();
    let dav = Dav::new(endpoint(&config.endpoint).unwrap(), &config.username, &store.get(&config.auth_secret_id).unwrap()).unwrap();
    let (space, key) = read_space(&dav, "secret-passphrase").unwrap().unwrap();
    let (mut manifest, etag) = read_manifest(&dav, &space, &key).unwrap().unwrap();
    dav.mkdir_versions().unwrap();
    let binding = super::super::PortableBinding {
        scope_key: format!("project:/Users/other/{}", "long-path/".repeat(30)), tool: "codex".into(), profile_id: "missing-profile".into(), context_id: None,
    };
    let deployment = super::super::resources::PortableDeployment {
        resource_kind: "mcp".into(), resource_id: "missing-mcp".into(), tool: "codex".into(), scope_key: "project:/Users/other/project".into(), enabled: true,
    };
    let deployment_key = format!("deployment:{}", deployment.id());
    let mut legacy = vec![
        PortableEntity { id: "legacy-rule".into(), payload: PortablePayload::Library(crate::library::LibraryItem {
            id: "legacy-rule".into(), kind: crate::library::LibraryKind::Rule, title: "Remote project rule".into(),
            project_id: Some("foreign".into()), body: "private".into(), category: String::new(), version: 1, updated_at: 0,
        }) },
        PortableEntity { id: "legacy-preset".into(), payload: PortablePayload::AcpPreset(serde_json::from_value(
            serde_json::json!({"id":"legacy-preset", "name":"Remote preset", "protocol":"auto", "additionalDirectories":["/device/other"]})
        ).unwrap()) },
        PortableEntity { id: super::super::binding_id(&binding.tool, &binding.scope_key), payload: PortablePayload::Binding(binding) },
        PortableEntity { id: deployment.id(), payload: PortablePayload::Deployment(deployment) },
    ];
    for id in ["same", "foreign"] {
        legacy.push(PortableEntity { id: id.into(), payload: PortablePayload::Project(super::super::PortableProject {
            id: id.into(), name: "Remote".into(), path: Some("/Users/other/project".into()), model_overrides: BTreeMap::new(),
        }) });
    }
    let mut ignored = BTreeSet::new();
    for entity in legacy {
        let entity_key = entity.key();
        ignored.insert(entity_key.clone());
        let head = Version { id: Uuid::new_v4().to_string(), parents: vec![], digest: entity.digest().unwrap(), deleted: false, at: now() };
        write_version(&dav, &key, &space, &entity_key, &head, Some(entity)).unwrap();
        manifest.heads.insert(entity_key, vec![head]);
    }
    let deleted = Version { id: Uuid::new_v4().to_string(), parents: vec![], digest: "0".repeat(64), deleted: true, at: now() };
    write_version(&dav, &key, &space, "project:deleted", &deleted, None).unwrap();
    manifest.heads.insert("project:deleted".into(), vec![deleted]);
    ignored.insert("project:deleted".into());
    assert!(save_manifest(&dav, &manifest, &key, Some(&etag)).unwrap());
    let remote_before = server.state.lock().unwrap().files["/dav/manifest.cliora"].0.clone();
    for entity_key in &ignored {
        save_state(&db, entity_key, "old-digest", &["previous-head".into()], false).unwrap();
        db.with_connection(|conn| super::super::remember_outbox(conn, entity_key)).unwrap();
    }
    let conflicts: Vec<_> = ignored.iter().map(|entity_key| SyncConflict {
        key: entity_key.clone(), local_key: None, label: "Legacy".into(), local_present: true, local_digest: "old-digest".into(),
        remote_versions: 1, remote_deleted: false, versions: vec![],
    }).collect();
    db.with_connection(|conn| {
        conn.execute("INSERT INTO app_settings(key,value) VALUES ('sync_conflicts',?1)", [serde_json::to_string(&conflicts).unwrap()]).unwrap();
        Ok(())
    }).unwrap();
    let result = run(&db, &store, &registry, false).unwrap();
    assert_eq!((result.uploaded, result.downloaded, result.pending_changes), (0, 0, 0));
    assert!(result.conflicts.is_empty());
    for id in ["same", "deleted"] {
        assert_eq!(crate::projects::get(&db, id).unwrap().path.as_deref(), Some(format!(r"C:\work\{id}").as_str()));
    }
    assert!(crate::projects::get(&db, "foreign").is_err());
    configure(&fresh, &store, setup(&server)).unwrap();
    let received = run(&fresh, &store, &registry, false).unwrap();
    assert_eq!((received.uploaded, received.downloaded), (0, 0));
    assert!(crate::projects::get(&fresh, "same").is_err());
    assert!(crate::library::get(&fresh, "legacy-rule").is_err());
    assert!(crate::acp_presets::get(&fresh, "legacy-preset").unwrap().is_none());
    assert!(received.blockers.is_empty());
    assert!(resolve(&db, &store, &registry, "project:same", None).is_err());
    assert!(resolve(&db, &store, &registry, &deployment_key, None).is_err());
    // Removing local projects never publishes tombstones for old remote heads.
    db.with_connection(|conn| { conn.execute("DELETE FROM projects", []).unwrap(); Ok(()) }).unwrap();
    let again = run(&db, &store, &registry, false).unwrap();
    assert_eq!((again.uploaded, again.downloaded, again.pending_changes), (0, 0, 0));
    assert_eq!(server.state.lock().unwrap().files["/dav/manifest.cliora"].0, remote_before);
}

#[test]
fn project_deployment_outbox_is_local_even_after_removal() {
    let temp = tempfile::tempdir().unwrap();
    let db = database(temp.path());
    let entity = super::super::resources::PortableDeployment {
        resource_kind: "mcp".into(), resource_id: "mcp-local".into(), tool: "codex".into(), scope_key: "project:/work/local".into(), enabled: true,
    };
    let key = format!("deployment:{}", entity.id());
    db.with_connection(|conn| {
        conn.execute("INSERT INTO mcp_definitions(id,name,transport,data_json,version) VALUES ('mcp-local','Local','stdio','{}',1)", []).unwrap();
        conn.execute("INSERT INTO mcp_targets(definition_id,tool,scope_key,enabled,managed_hash) VALUES ('mcp-local','codex','project:/work/local',1,'')", []).unwrap();
        super::super::remember_outbox(conn, &key)
    }).unwrap();
    assert_eq!(status(&db).unwrap().pending_changes, 1); // The MCP definition still syncs globally.
    assert!(!outbox_tokens(&db).unwrap().contains_key(&key));
    db.with_connection(|conn| {
        conn.execute("DELETE FROM mcp_targets", []).unwrap();
        super::super::remember_outbox(conn, &key)
    }).unwrap();
    assert_eq!(status(&db).unwrap().pending_changes, 1); // The MCP definition still syncs globally.
    assert!(!outbox_tokens(&db).unwrap().contains_key(&key));
}
fn setup(server: &Server) -> SyncSetup {
    SyncSetup {
        endpoint: server.endpoint.clone(),
        username: "user".into(),
        auth_password: "secret-passphrase".into(),
        encryption_password: String::new(),
        previous_encryption_password: String::new(),
        confirmed_space_id: None,
        enabled: true,
    }
}

#[test]
fn replaced_space_needs_confirmation_and_compares_again_without_old_history() {
    let server = Server::new();
    let temp = tempfile::tempdir().unwrap();
    let db = database(&temp.path().join("local"));
    let peer = database(&temp.path().join("peer"));
    let store = MemoryCredentials::default();
    let registry = Registry::builtins();
    configure(&db, &store, setup(&server)).unwrap();
    put_library(&db, "previously published");
    run(&db, &store, &registry, false).unwrap();
    put_library(&db, "local edit");
    let old = read_config(&db).unwrap().unwrap();
    server.state.lock().unwrap().files.clear();
    configure(&peer, &store, setup(&server)).unwrap();
    put_library(&peer, "other space");
    run(&peer, &store, &registry, false).unwrap();
    let before = server.state.lock().unwrap().files.clone();
    assert!(run(&db, &store, &registry, true).unwrap_err().contains("同步空间已更换"));
    let ConfigureResult::Replacement { replacement_space_id } = configure(&db, &store, setup(&server)).unwrap() else {
        panic!("expected a confirmation for the newly verified space");
    };
    let mut request = setup(&server);
    request.confirmed_space_id = Some(old.space_id);
    assert!(configure(&db, &store, request.clone()).is_err());
    assert_eq!(read_config(&db).unwrap().unwrap().auth_secret_id, old.auth_secret_id);
    assert_eq!(server.state.lock().unwrap().files, before);
    assert_eq!(body(&db).as_deref(), Some("local edit"));
    request.confirmed_space_id = Some(replacement_space_id);
    let ConfigureResult::Connected(status) = configure(&db, &store, request).unwrap() else {
        panic!("verified space was not adopted");
    };
    assert!(status.last_error.is_none() && status.receipt.is_none() && status.last_success.is_none());
    assert_eq!(status.pending_changes, 1);
    let result = run(&db, &store, &registry, false).unwrap();
    assert_eq!(result.conflicts.len(), 1);
    assert_eq!(result.conflicts[0].key, "library:library-1");
    assert_eq!(body(&db).as_deref(), Some("local edit"));
}

#[test]
fn local_rule_and_path_bound_preset_do_not_upload_or_publish_deletions() {
    let server = Server::new();
    let temp = tempfile::tempdir().unwrap();
    let db = database(temp.path());
    let store = MemoryCredentials::default();
    let registry = Registry::builtins();
    configure(&db, &store, setup(&server)).unwrap();
    let rule = |project_id, expected_version| crate::library::LibraryDraft {
        id: Some("rule".into()), kind: crate::library::LibraryKind::Rule, title: "Rule".into(),
        category: String::new(), body: "content".into(), project_id, expected_version,
    };
    let preset = |dirs: Vec<&str>| serde_json::from_value(serde_json::json!({
        "id": "preset", "name": "Preset", "additionalDirectories": dirs
    })).unwrap();
    let global = crate::library::save(&db, rule(None, None)).unwrap();
    crate::acp_presets::save(&db, preset(vec!["cliora-home:/portable"])).unwrap();
    assert_eq!(run(&db, &store, &registry, false).unwrap().uploaded, 2);
    let before = server.state.lock().unwrap().files.clone();
    db.with_connection(|conn| {
        conn.execute("INSERT INTO projects(id,name,path,last_opened) VALUES('p','Local','/device/work',0)", []).unwrap();
        Ok(())
    }).unwrap();
    crate::library::save(&db, rule(Some("p".into()), Some(global.version))).unwrap();
    crate::acp_presets::save(&db, preset(vec![r"Z:\device\work"])).unwrap();
    let result = run(&db, &store, &registry, false).unwrap();
    assert_eq!((result.uploaded, result.downloaded, result.pending_changes), (0, 0, 0));
    assert!(result.local_only.iter().any(|item| item.key == "library:rule"));
    assert!(result.local_only.iter().any(|item| item.key == "acp_preset:preset"));
    crate::projects::remove(&db, "p").unwrap();
    crate::acp_presets::delete(&db, "preset").unwrap();
    run(&db, &store, &registry, false).unwrap();
    assert_eq!(server.state.lock().unwrap().files, before);
}

fn seed_named_mcp(db: &Database, id: &str, command: &str) {
    let definition = crate::resources::mcp::McpDefinition {
        id: id.into(), name: "shared-server".into(), cwd: String::new(), transport: crate::resources::mcp::McpTransport::Stdio,
        command: command.into(), args: vec!["synthetic-package".into()], url: String::new(),
        env: Default::default(), headers: Default::default(), in_library: true, version: 1, updated_at: None,
    };
    db.with_connection(|conn| {
        conn.execute("INSERT INTO mcp_definitions(id,name,transport,data_json,version) VALUES (?1,?2,'stdio',?3,1)",
            rusqlite::params![id, definition.name, serde_json::to_string(&definition).unwrap()]).unwrap();
        Ok(())
    }).unwrap();
}

#[test]
fn equal_named_mcp_ids_merge_without_losing_targets_or_syncing_forever() {
    for (source_id, target_id) in [("a-resource", "z-resource"), ("z-resource", "a-resource")] {
    let server = Server::new();
    let root = tempfile::tempdir().unwrap();
    let a = database(&root.path().join("a"));
    let b = database(&root.path().join("b"));
    let store = MemoryCredentials::default();
    let registry = Registry::builtins();
    seed_named_mcp(&a, source_id, "npx");
    seed_named_mcp(&b, target_id, "npx");
    b.with_connection(|conn| {
        conn.execute("INSERT INTO mcp_targets(definition_id,tool,scope_key,enabled,managed_hash) VALUES (?1,'codex','global',1,'preserved-hash')", [target_id]).unwrap();
        Ok(())
    }).unwrap();
    configure(&a, &store, setup(&server)).unwrap();
    configure(&b, &store, setup(&server)).unwrap();
    run(&a, &store, &registry, false).unwrap();
    // Model both IDs already having been uploaded by older clients.
    let config = read_config(&a).unwrap().unwrap();
    let dav = Dav::new(endpoint(&config.endpoint).unwrap(), &config.username, &store.get(&config.auth_secret_id).unwrap()).unwrap();
    let (_, key) = read_space(&dav, &store.get(&config.space_secret_id).unwrap()).unwrap().unwrap();
    let (mut manifest, etag) = read_manifest(&dav, &config.space_id, &key).unwrap().unwrap();
    let entity = collect_snapshot(&b, &store, &registry).unwrap().entities.into_iter().find(|item| item.kind() == "mcp").unwrap();
    let version = Version { id: Uuid::new_v4().to_string(), parents: vec![], digest: entity.digest().unwrap(), deleted: false, at: now() };
    write_version(&dav, &key, &config.space_id, &entity.key(), &version, Some(entity.clone())).unwrap();
    manifest.heads.insert(entity.key(), vec![version.clone()]);
    assert!(save_manifest(&dav, &manifest, &key, Some(&etag)).unwrap());
    save_state(&b, &entity.key(), &version.digest, &[version.id], false).unwrap();
    let result = run(&b, &store, &registry, false).unwrap();
    assert!(result.conflicts.is_empty());
    let rows = crate::resources::mcp::list_definitions(&b).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, "a-resource");
    b.with_connection(|conn| {
        let target: (String, String) = conn.query_row("SELECT definition_id,managed_hash FROM mcp_targets", [], |row| Ok((row.get(0)?,row.get(1)?))).unwrap();
        assert_eq!(target, ("a-resource".into(), "preserved-hash".into()));
        Ok(())
    }).unwrap();
    for _ in 0..3 {
        assert!(run(&a, &store, &registry, false).unwrap().conflicts.is_empty());
        assert!(run(&b, &store, &registry, false).unwrap().conflicts.is_empty());
    }
    let quiet = run(&b, &store, &registry, false).unwrap();
    assert_eq!((quiet.uploaded, quiet.downloaded), (0, 0));
    }
}

#[test]
fn different_named_mcp_is_a_resolvable_conflict_and_other_items_keep_syncing() {
    for keep_local in [false, true] {
    let server = Server::new();
    let root = tempfile::tempdir().unwrap();
    let a = database(&root.path().join("a"));
    let b = database(&root.path().join("b"));
    let store = MemoryCredentials::default();
    let registry = Registry::builtins();
    seed_named_mcp(&a, "a-resource", "npx");
    seed_named_mcp(&b, "z-resource", "uvx");
    put_library(&a, "unrelated-data");
    configure(&a, &store, setup(&server)).unwrap();
    configure(&b, &store, setup(&server)).unwrap();
    run(&a, &store, &registry, false).unwrap();
    let result = run(&b, &store, &registry, false).unwrap();
    assert_eq!(body(&b).as_deref(), Some("unrelated-data"));
    assert_eq!(crate::resources::mcp::get_definition(&b, "z-resource").unwrap().command, "uvx");
    let conflict = result.conflicts.iter().find(|item| item.key == "mcp:a-resource").unwrap();
    assert!(conflict.local_present);
    let preview = preview_conflict(&b, &store, &registry, &conflict.key).unwrap();
    assert!(preview.local_summary.contains("shared-server"));
    resolve(&b, &store, &registry, &conflict.key, if keep_local { None } else { Some(&conflict.versions[0].id) }).unwrap();
    let rows = crate::resources::mcp::list_definitions(&b).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].command, if keep_local { "uvx" } else { "npx" });
    for _ in 0..3 {
        assert!(run(&b, &store, &registry, false).unwrap().conflicts.is_empty());
        assert!(run(&a, &store, &registry, false).unwrap().conflicts.is_empty());
    }
    }
}

#[test]
fn remote_mcp_conflict_shows_transport_cwd_and_hides_literal_env_and_headers() {
    let server = Server::new();
    let root = tempfile::tempdir().unwrap();
    let a = database(&root.path().join("a"));
    let b = database(&root.path().join("b"));
    let store = MemoryCredentials::default();
    let registry = Registry::builtins();
    let seed = |db: &Database, id: &str, definition: crate::resources::mcp::McpDefinition| {
        db.with_connection(|conn| {
            conn.execute("INSERT INTO mcp_definitions(id,name,transport,data_json,version) VALUES (?1,?2,'x',?3,1)",
                rusqlite::params![id, definition.name, serde_json::to_string(&definition).unwrap()]).unwrap();
            Ok(())
        }).unwrap();
    };
    let mut remote = crate::resources::mcp::McpDefinition {
        id: "a-resource".into(), name: "shared-server".into(), cwd: String::new(), transport: crate::resources::mcp::McpTransport::Sse,
        command: String::new(), args: vec![], url: "https://mcp.example.test/sse".into(),
        env: Default::default(), headers: Default::default(), in_library: true, version: 1, updated_at: None,
    };
    remote.headers.insert("Authorization".into(), "Bearer literal-header-secret".into());
    seed(&a, "a-resource", remote);
    let mut local = crate::resources::mcp::McpDefinition {
        id: "z-resource".into(), name: "shared-server".into(), cwd: "workdir".into(), transport: crate::resources::mcp::McpTransport::Stdio,
        command: "npx".into(), args: vec![], url: String::new(),
        env: Default::default(), headers: Default::default(), in_library: true, version: 1, updated_at: None,
    };
    local.env.insert("API_TOKEN".into(), "literal-env-secret".into());
    local.env.insert("REFERENCED".into(), "${REFERENCED_TOKEN}".into());
    seed(&b, "z-resource", local);
    configure(&a, &store, setup(&server)).unwrap();
    configure(&b, &store, setup(&server)).unwrap();
    run(&a, &store, &registry, false).unwrap();
    let result = run(&b, &store, &registry, false).unwrap();
    let conflict = result.conflicts.iter().find(|item| item.key == "mcp:a-resource").unwrap();
    let preview = preview_conflict(&b, &store, &registry, &conflict.key).unwrap();
    assert!(preview.local_summary.contains("stdio"), "{}", preview.local_summary);
    assert!(preview.local_content.contains("workdir"), "{}", preview.local_content);
    assert!(preview.local_content.contains("${REFERENCED_TOKEN}"));
    let incoming = &preview.versions[0];
    assert!(incoming.summary.contains("SSE"), "{}", incoming.summary);
    assert!(!incoming.summary.contains("Streamable"));
    let public = format!("{} {} {}", preview.local_content, incoming.content, incoming.summary);
    assert!(!public.contains("literal-env-secret") && !public.contains("literal-header-secret"), "{public}");
}

#[test]
fn synced_cwd_outside_home_waits_for_linking_and_old_snapshots_stay_readable() {
    let server = Server::new();
    let root = tempfile::tempdir().unwrap();
    let a = database(&root.path().join("a"));
    let b = database(&root.path().join("b"));
    let store = MemoryCredentials::default();
    let registry = Registry::builtins();
    // Outside every home: only the sender can resolve it. Windows builds use a
    // drive path that is absolute there; other platforms use a POSIX root.
    let local_dir = if cfg!(windows) { r"Z:\elsewhere\work".to_owned() } else { "/opt/elsewhere/work".to_owned() };
    let definition = crate::resources::mcp::McpDefinition {
        id: "cwd-resource".into(), name: "with-cwd".into(), cwd: local_dir.clone(), transport: crate::resources::mcp::McpTransport::Stdio,
        command: "npx".into(), args: vec![], url: String::new(),
        env: Default::default(), headers: Default::default(), in_library: true, version: 1, updated_at: None,
    };
    a.with_connection(|conn| {
        conn.execute("INSERT INTO mcp_definitions(id,name,transport,data_json,version) VALUES ('cwd-resource','with-cwd','stdio',?1,1)",
            [serde_json::to_string(&definition).unwrap()]).unwrap();
        // A definition saved before cwd existed has no such key at all.
        conn.execute("INSERT INTO mcp_definitions(id,name,transport,data_json,version) VALUES ('old-resource','old-shape','stdio',?1,1)",
            [r#"{"id":"old-resource","name":"old-shape","transport":"stdio","command":"npx","args":[],"url":"","env":{},"headers":{},"inLibrary":true,"version":1}"#]).unwrap();
        Ok(())
    }).unwrap();
    configure(&a, &store, setup(&server)).unwrap();
    configure(&b, &store, setup(&server)).unwrap();
    run(&a, &store, &registry, false).unwrap();
    run(&b, &store, &registry, false).unwrap();
    assert_eq!(crate::resources::mcp::get_definition(&a, "cwd-resource").unwrap().cwd, local_dir);
    let received = crate::resources::mcp::get_definition(&b, "cwd-resource").unwrap();
    assert!(!received.cwd.contains("elsewhere"), "an absolute source path must not be carried to the receiver: {}", received.cwd);
    assert!(!received.cwd.is_empty());
    assert_eq!(crate::resources::mcp::get_definition(&b, "old-resource").unwrap().cwd, "");
}

#[test]
fn reconnect_with_valid_password_does_not_need_the_locked_old_credential() {
    let server = Server::new();
    let root = tempfile::tempdir().unwrap();
    let db = database(root.path());
    let store = MemoryCredentials::default();
    configure(&db, &store, setup(&server)).unwrap();
    let old = read_config(&db).unwrap().unwrap();
    store.delete(&old.auth_secret_id).unwrap();
    store.delete(&old.space_secret_id).unwrap();
    configure(&db, &store, setup(&server)).unwrap();
    let result = run(&db, &store, &Registry::builtins(), false).unwrap();
    assert!(result.last_error.is_none());
    assert!(result.last_success.is_some());
}

#[test]
fn merged_mcp_remains_managed_in_the_existing_native_file() {
    use crate::resources::mcp;
    struct Guard;
    impl Drop for Guard { fn drop(&mut self) { super::super::set_restore_roots_for_test(None); } }
    let _guard = Guard;
    let server = Server::new();
    let root = tempfile::tempdir().unwrap();
    let a = database(&root.path().join("a"));
    let b = database(&root.path().join("b"));
    let home = root.path().join("home"); std::fs::create_dir(&home).unwrap();
    let store = MemoryCredentials::default();
    let registry = Registry::builtins().with_fixture_installation("codex", "0.160.0");
    seed_named_mcp(&a, "a-resource", "npx"); seed_named_mcp(&b, "z-resource", "npx");
    let mut target = mcp::McpTargetRequest { context_id: None, tool_id: "codex".into(), scope: crate::native::adapter::Scope::Global,
        project_path: None, enabled: true, baseline_hash: None, allow_replace: false, preview_token: None };
    let preview = mcp::preview_targets(&b, &registry, &home, "z-resource", vec![target.clone()]).remove(0);
    target.baseline_hash = preview.baseline_hash; target.preview_token = preview.preview_token;
    let written = mcp::distribute(&b, &store, &registry, &home, "z-resource", vec![target.clone()]).remove(0);
    assert_eq!(written.status, "written", "{}", written.detail);
    let path = home.join(".codex/config.toml");
    let before = std::fs::read(&path).unwrap();
    configure(&a, &store, setup(&server)).unwrap(); configure(&b, &store, setup(&server)).unwrap();
    run(&a, &store, &registry, false).unwrap();
    super::super::set_restore_roots_for_test(Some((home.clone(), root.path().join("b"))));
    let result = run(&b, &store, &registry, false).unwrap();
    assert!(result.blockers.is_empty(), "{:?}", result.blockers);
    assert!(result.conflicts.is_empty());
    assert_eq!(std::fs::read(path).unwrap(), before);
    let preview = mcp::preview_targets(&b, &registry, &home, "a-resource", vec![target]).remove(0);
    assert_eq!(preview.status, "ready", "{}", preview.detail);
}

#[test]
fn receiver_without_cwd_support_gets_a_blocker_while_other_mcp_items_continue() {
    use crate::resources::mcp;
    struct Guard;
    impl Drop for Guard { fn drop(&mut self) { super::super::set_restore_roots_for_test(None); } }
    let _guard = Guard;
    let server = Server::new();
    let root = tempfile::tempdir().unwrap();
    let source = database(&root.path().join("source"));
    let target = database(&root.path().join("target"));
    let (old_store, new_store) = (MemoryCredentials::default(), MemoryCredentials::default());
    let registry = Registry::builtins().with_fixture_installation("codex", "0.160.0");
    assert!(!registry.get("codex").unwrap().mcp_supports_cwd());
    let home = root.path().join("home");
    std::fs::create_dir_all(&home).unwrap();
    let make = |id: &str, cwd: &str| mcp::McpDefinition { id: id.into(), name: id.into(), cwd: cwd.into(), transport: mcp::McpTransport::Stdio,
        command: "npx".into(), args: vec!["-y".into(), "pkg".into()], url: String::new(), env: Default::default(), headers: Default::default(),
        in_library: true, version: 1, updated_at: None };
    source.with_connection(|conn| {
        for definition in [make("a-plain", ""), make("b-with-cwd", "workdir"), make("c-plain", "")] {
            conn.execute("INSERT INTO mcp_definitions(id,name,transport,data_json,version) VALUES (?1,?1,'stdio',?2,1)", rusqlite::params![definition.id, serde_json::to_string(&definition).unwrap()]).unwrap();
            conn.execute("INSERT INTO mcp_targets(definition_id,tool,scope_key,enabled,managed_hash) VALUES (?1,'codex','global',1,'synthetic')", [&definition.id]).unwrap();
        }
        Ok(())
    }).unwrap();
    let roots = |name: &str| super::super::set_restore_roots_for_test(Some((home.clone(), root.path().join(name))));
    roots("source");
    configure(&source, &old_store, setup(&server)).unwrap();
    run(&source, &old_store, &registry, false).unwrap();
    roots("target");
    configure(&target, &new_store, setup(&server)).unwrap();
    let received = run(&target, &new_store, &registry, false).unwrap();
    let blocker = received.blockers.iter().find(|item| item.detail.contains("cwd")).unwrap_or_else(|| panic!("{:?}", received.blockers));
    assert_eq!(received.blockers.len(), 1, "{:?}", received.blockers);
    assert!(blocker.key.starts_with("deployment:"), "{blocker:?}");
    let native = std::fs::read_to_string(home.join(".codex/config.toml")).unwrap();
    assert!(native.contains("mcp_servers.a-plain") && native.contains("mcp_servers.c-plain"), "{native}");
    assert!(!native.contains("b-with-cwd") && !native.contains("workdir"), "{native}");
    assert!(!mcp::get_definition(&target, "b-with-cwd").unwrap().cwd.is_empty(), "the definition itself still syncs");
}
#[test]
fn one_sync_restores_windows_home_credentials_profile_mcp_and_skill_on_receiver() {
    use crate::native::profile::{RegisteredProfile, Connection, ProfileAuthentication};
    use crate::resources::{mcp, skills};
    use crate::native::adapter::Scope;
    struct Guard;
    impl Drop for Guard { fn drop(&mut self) { super::super::set_restore_roots_for_test(None); } }
    let _guard = Guard;
    let server = Server::new();
    let root = tempfile::tempdir().unwrap();
    let source = database(&root.path().join("source"));
    let target = database(&root.path().join("target"));
    let old_store = MemoryCredentials::default();
    let new_store = MemoryCredentials::default();
    let registry = Registry::builtins().with_fixture_installation("codex", "0.160.0");
    let source_home = std::path::PathBuf::from(r"C:\Users\Alice");
    let target_home = root.path().join("mac-home");
    std::fs::create_dir_all(target_home.join("projects/demo")).unwrap();
    old_store.put("connection-source", "synthetic-api-key").unwrap();
    let profile = RegisteredProfile { editing: None, authentication: ProfileAuthentication::Native,
        id: "synced-profile".into(), tool: "codex".into(), name: "Work".into(), version: 1, revision: String::new(),
        inherit_common: false, files: BTreeMap::new(), suppressed: BTreeMap::new(), native_credentials: BTreeMap::new(),
        connection: Some(Connection { provider_id: "example".into(), interface_format: "openai_responses".into(),
            base_url: "https://example.test/v1".into(), model: "gpt-6".into(), secret_ref: Some("connection-source".into()), auth_env_var: None, model_records: vec![] }),
    };
    let definition = mcp::McpDefinition { id: "runner".into(), name: "runner".into(), cwd: String::new(), transport: mcp::McpTransport::Stdio,
        command: r"C:\Program Files\nodejs\npx.cmd".into(), args: vec!["-y".into(), "synthetic-mcp-package".into(), r"C:\Users\Alice\projects\demo".into()],
        url: String::new(), env: Default::default(), headers: Default::default(), in_library: true, version: 1, updated_at: None,
    };
    let skill_dir = root.path().join("synthetic-skill");
    std::fs::create_dir(&skill_dir).unwrap();
    std::fs::write(skill_dir.join("SKILL.md"), "---\nname: synthetic-skill\ndescription: Synthetic test\n---\n# Test\n").unwrap();
    let skill = skills::import_local(&source, skill_dir.to_str().unwrap(), None, None).unwrap();
    source.with_connection(|conn| {
        conn.execute("INSERT INTO native_profiles(id,tool,version,data) VALUES ('synced-profile','codex',1,?1)", [serde_json::to_string(&profile).unwrap()]).unwrap();
        conn.execute("INSERT INTO applied_bindings(scope_key,tool,profile_id,profile_version,managed) VALUES ('global','codex','synced-profile',1,'{}')", []).unwrap();
        conn.execute("INSERT INTO projects(id,name,path,preferred_tool,last_opened) VALUES ('demo','Demo',?1,'codex',0)", [r"C:\Users\Alice\projects\demo"]).unwrap();
        conn.execute("INSERT INTO mcp_definitions(id,name,transport,data_json,version) VALUES ('runner','runner','stdio',?1,1)", [serde_json::to_string(&definition).unwrap()]).unwrap();
        conn.execute("INSERT INTO mcp_targets(definition_id,tool,scope_key,enabled,managed_hash) VALUES ('runner','codex','global',1,'synthetic')", []).unwrap();
        conn.execute("INSERT INTO skill_installations(package_id,tool,scope_key,target_path,digest) VALUES (?1,'codex','global',?2,?3)", rusqlite::params![skill.id, r"C:\Users\Alice\.agents\skills\synthetic-skill", skill.digest]).unwrap();
        Ok(())
    }).unwrap();
    let source_roots = || super::super::set_restore_roots_for_test(Some((source_home.clone(), root.path().join("source"))));
    let target_roots = || super::super::set_restore_roots_for_test(Some((target_home.clone(), root.path().join("target"))));
    source_roots();
    configure(&source, &old_store, setup(&server)).unwrap();
    run(&source, &old_store, &registry, false).unwrap();
    target_roots();
    configure(&target, &new_store, setup(&server)).unwrap();
    let received = run(&target, &new_store, &registry, false).unwrap();
    assert!(received.blockers.is_empty(), "{:?}", received.blockers);
    assert!(received.conflicts.is_empty());
    let local = crate::native::profile::get_registered_profile(&target, "synced-profile").unwrap();
    assert_eq!(new_store.get(local.connection.unwrap().secret_ref.as_deref().unwrap()).unwrap(), "synthetic-api-key");
    assert!(crate::projects::get(&target, "demo").is_err());
    let native = std::fs::read_to_string(target_home.join(".codex/config.toml")).unwrap();
    assert!(native.contains("mcp_servers.runner"), "{native}");
    assert!(native.contains("npx"));
    assert!(!native.contains("Alice"));
    assert!(!native.contains("Program Files"));
    let installations = skills::installations(&target, &registry, &target_home, &skill.id).unwrap();
    assert_eq!(installations.len(), 1);
    assert!(std::path::Path::new(&installations[0].target_path).join("SKILL.md").is_file());
    let repeated = run(&target, &new_store, &registry, false).unwrap();
    assert_eq!((repeated.uploaded, repeated.downloaded), (0, 0));
    // Disable travels with the resource, rather than making the user install
    // and toggle it again after the next synchronization.
    source.with_connection(|conn| {
        conn.execute("UPDATE mcp_targets SET enabled=0", []).unwrap();
        conn.execute("INSERT INTO app_settings(key,value) VALUES (?1,'{}')", [format!("native_skill_switch:codex:global:{}", skill.id)]).unwrap();
        Ok(())
    }).unwrap();
    source_roots(); run(&source, &old_store, &registry, false).unwrap();
    target_roots();
    let disabled = run(&target, &new_store, &registry, false).unwrap();
    assert!(disabled.blockers.is_empty(), "{:?}", disabled.blockers);
    assert!(!skills::enabled(&target, &registry, &target_home, &skill.id, "codex", Scope::Global, None).unwrap());
    source.with_connection(|conn| {
        conn.execute("DELETE FROM mcp_definitions WHERE id='runner'", []).unwrap();
        conn.execute("DELETE FROM skill_packages WHERE id=?1", [&skill.id]).unwrap();
        Ok(())
    }).unwrap();
    source_roots(); run(&source, &old_store, &registry, false).unwrap();
    target_roots();
    let deleted = run(&target, &new_store, &registry, false).unwrap();
    assert!(deleted.blockers.is_empty(), "{:?}", deleted.blockers);
    assert!(deleted.conflicts.is_empty(), "{:?}", deleted.conflicts);
    assert!(!std::path::Path::new(&installations[0].target_path).exists());
    assert!(!std::fs::read_to_string(target_home.join(".codex/config.toml")).unwrap().contains("mcp_servers.runner"));
}



#[test]
fn fresh_device_receives_non_default_preferences_and_common_changes_without_sync_churn() {
    use crate::native::profile::{self, RegisteredCommon, RegisteredProfile};
    let server = Server::new();
    let temp = tempfile::tempdir().unwrap();
    let a = database(&temp.path().join("a"));
    let b = database(&temp.path().join("b"));
    let credentials = MemoryCredentials::default();
    let registry = Registry::builtins();
    a.update_preferences(|value| { value.theme = crate::domain::Theme::Dark; value.set_managed(&[crate::domain::CliId::Pi]); }).unwrap();
    let common = profile::save_registered_common(&a, &registry, RegisteredCommon {
        tool: "codex".into(), version: 0, revision: String::new(), files: BTreeMap::from([("settings".into(), "model_reasoning_effort = \"low\"".into())]),
    }, None).unwrap();
    let named = profile::save_registered_profile(&a, &registry, RegisteredProfile { editing: None, authentication: crate::native::profile::ProfileAuthentication::Native,
        id: String::new(), tool: "codex".into(), name: "Work".into(), version: 0, revision: String::new(),
        inherit_common: true, files: BTreeMap::new(), suppressed: BTreeMap::new(), connection: None, native_credentials: BTreeMap::new(),
    }, None).unwrap();
    configure(&a, &credentials, setup(&server)).unwrap();
    run(&a, &credentials, &registry, false).unwrap();
    configure(&b, &credentials, setup(&server)).unwrap();
    let received = run(&b, &credentials, &registry, false).unwrap();
    assert!(received.conflicts.is_empty());
    assert!(received.last_success.is_some());
    assert_eq!(b.preferences().unwrap().theme, crate::domain::Theme::Dark);
    assert_eq!(b.preferences().unwrap().managed_tools, vec![crate::domain::CliId::Pi]);
    let stale_common = profile::get_registered_common(&b, "codex").unwrap().unwrap();
    b.with_connection(|conn| {
        conn.execute("INSERT INTO applied_bindings (scope_key,tool,profile_id,profile_version,managed) VALUES ('global','codex',?1,1,'{}')", [&named.id]).unwrap();
        Ok(())
    }).unwrap();
    // Active bindings are portable. Publish this one before checking that a later
    // profile_version invalidation does not upload another manifest revision.
    run(&b, &credentials, &registry, false).unwrap();
    run(&a, &credentials, &registry, false).unwrap();
    let mut updated = common.clone();
    updated.files.insert("settings".into(), "model_reasoning_effort = \"high\"".into());
    profile::save_registered_common(&a, &registry, updated, Some(common.version)).unwrap();
    run(&a, &credentials, &registry, false).unwrap();
    run(&b, &credentials, &registry, false).unwrap();
    assert_eq!(crate::native::apply::get_registered_binding(&b, "codex", "global").unwrap().unwrap().profile_version, 0);
    assert!(profile::save_registered_common(&b, &registry, stale_common.clone(), Some(stale_common.version)).is_err());
    let remote_before = server.state.lock().unwrap().files["/dav/manifest.cliora"].clone();
    run(&b, &credentials, &registry, false).unwrap();
    run(&a, &credentials, &registry, false).unwrap();
    assert_eq!(server.state.lock().unwrap().files["/dav/manifest.cliora"], remote_before);
    a.with_connection(|conn| { conn.execute("DELETE FROM common_configs WHERE tool='codex'", []).unwrap(); Ok(()) }).unwrap();
    b.with_connection(|conn| { conn.execute("UPDATE applied_bindings SET profile_version=1", []).unwrap(); Ok(()) }).unwrap();
    run(&a, &credentials, &registry, false).unwrap();
    assert!(run(&b, &credentials, &registry, false).unwrap().conflicts.is_empty());
    assert!(profile::get_registered_common(&b, "codex").unwrap().is_none());
    assert_eq!(crate::native::apply::get_registered_binding(&b, "codex", "global").unwrap().unwrap().profile_version, 0);
    assert!(profile::save_registered_common(&b, &registry, stale_common.clone(), Some(stale_common.version)).is_err());
}

#[test]
fn sync_only_acknowledges_the_change_it_observed() {
    let temp = tempfile::tempdir().unwrap();
    let db = database(temp.path());
    let lock = fixture_sync_lock(&db).unwrap();
    let guard = lock.lock().unwrap();
    assert!(run(&db, &MemoryCredentials::default(), &Registry::builtins(), false).unwrap_err().contains("同步正在进行"));
    let other = database(&temp.path().join("independent-device"));
    assert!(!run(&other, &MemoryCredentials::default(), &Registry::builtins(), false).unwrap_err().contains("同步正在进行"));
    drop(guard);
    put_library(&db, "first");
    let observed = outbox_tokens(&db).unwrap();
    put_library(&db, "second");
    let newer = outbox_tokens(&db).unwrap();
    assert_ne!(observed, newer);
    let key = BTreeSet::from(["library:library-1".to_owned()]);
    clear_outbox(&db, &key, &observed).unwrap();
    assert_eq!(status(&db).unwrap().pending_changes, 1);
    clear_outbox(&db, &key, &newer).unwrap();
    assert_eq!(status(&db).unwrap().pending_changes, 0);
}

#[test]
fn deleted_item_that_was_never_synced_is_not_left_pending() {
    let temp = tempfile::tempdir().unwrap();
    let db = database(temp.path());
    put_library(&db, "still-here");
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO sync_outbox (id,entity_key,object_json,created_at) VALUES ('library:gone','library:gone','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO sync_entity_state (entity_key,local_digest,heads_json,deleted) VALUES ('library:removed','abc','[]',1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO sync_outbox (id,entity_key,object_json,created_at) VALUES ('library:removed','library:removed','bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',1)",
            [],
        )
        .unwrap();
        Ok(())
    })
    .unwrap();
    let pending = status(&db).unwrap();
    assert_eq!(pending.pending_changes, 2);
    let ids: Vec<String> = db
        .with_connection(|conn| {
            let mut statement = conn.prepare("SELECT id FROM sync_outbox ORDER BY id").unwrap();
            let rows = statement.query_map([], |row| row.get(0)).unwrap();
            Ok(rows.collect::<Result<Vec<_>, _>>().unwrap())
        })
        .unwrap();
    assert_eq!(ids, vec!["library:library-1".to_owned(), "library:removed".to_owned()]);
}

#[test]
fn offline_device_receives_multiple_consecutive_remote_versions() {
    let server = Server::new();
    let temp = tempfile::tempdir().unwrap();
    let a = database(&temp.path().join("a"));
    let b = database(&temp.path().join("b"));
    let credentials = MemoryCredentials::default();
    let registry = Registry::builtins();
    put_library(&a, "v1");
    configure(&a, &credentials, setup(&server)).unwrap();
    run(&a, &credentials, &registry, false).unwrap();
    configure(&b, &credentials, setup(&server)).unwrap();
    run(&b, &credentials, &registry, false).unwrap();
    assert_eq!(body(&b).as_deref(), Some("v1"));
    put_library(&a, "v2");
    run(&a, &credentials, &registry, false).unwrap();
    put_library(&a, "v3");
    run(&a, &credentials, &registry, false).unwrap();
    let status = run(&b, &credentials, &registry, false).unwrap();
    assert!(status.conflicts.is_empty());
    assert_eq!(body(&b).as_deref(), Some("v3"));
}

#[test]
fn connection_password_rotation_rewraps_space_for_a_fresh_device() {
    let server = Server::new();
    let temp = tempfile::tempdir().unwrap();
    let a = database(&temp.path().join("a"));
    let b = database(&temp.path().join("b"));
    let credentials = MemoryCredentials::default();
    let registry = Registry::builtins();
    put_library(&a, "before-rotation");
    configure(&a, &credentials, setup(&server)).unwrap();
    run(&a, &credentials, &registry, false).unwrap();
    let mut rotated = setup(&server);
    rotated.auth_password = "new-connection-password".into();
    configure(&a, &credentials, rotated.clone()).unwrap();
    let bytes = server.state.lock().unwrap().files["/dav/space.cliora"]
        .0
        .clone();
    assert!(crypto::open_sync_space("secret-passphrase", &bytes).is_err());
    assert!(crypto::open_sync_space("new-connection-password", &bytes).is_ok());
    configure(&b, &credentials, rotated.clone()).unwrap();
    run(&b, &credentials, &registry, false).unwrap();
    assert_eq!(body(&b).as_deref(), Some("before-rotation"));
    server.state.lock().unwrap().fail_space_write = true;
    let before_failed_rotation = server.state.lock().unwrap().files["/dav/space.cliora"]
        .0
        .clone();
    let mut failed = rotated.clone();
    failed.auth_password = "another-connection-password".into();
    assert!(configure(&a, &credentials, failed.clone()).is_err());
    assert_eq!(
        server.state.lock().unwrap().files["/dav/space.cliora"].0,
        before_failed_rotation
    );
    server.state.lock().unwrap().fail_space_write = false;
    server.state.lock().unwrap().fail_auth = true;
    assert!(configure(&a, &credentials, failed).is_err());
    assert_eq!(
        read_config(&a).unwrap().unwrap().space_id,
        read_config(&b).unwrap().unwrap().space_id
    );
    server.state.lock().unwrap().fail_auth = false;
    assert!(run(&a, &credentials, &registry, false).is_ok());
}

#[test]
fn interrupted_password_rotation_keeps_the_old_device_usable() {
    let server = Server::new();
    let temp = tempfile::tempdir().unwrap();
    let db = database(temp.path());
    let credentials = MemoryCredentials::default();
    let registry = Registry::builtins();
    put_library(&db, "saved");
    configure(&db, &credentials, setup(&server)).unwrap();
    run(&db, &credentials, &registry, false).unwrap();
    db.with_connection(|conn| {
        conn.execute_batch("CREATE TABLE rotation_commit_parent (id INTEGER PRIMARY KEY);
            CREATE TABLE rotation_commit_guard (parent_id INTEGER REFERENCES rotation_commit_parent(id) DEFERRABLE INITIALLY DEFERRED);
            CREATE TRIGGER block_rotation AFTER UPDATE ON sync_config BEGIN INSERT INTO rotation_commit_guard VALUES (1); END;")
            .map_err(|error| error.to_string())
    }).unwrap();
    let mut changed = setup(&server);
    changed.auth_password = "rotated-password-123".into();
    let before = read_config(&db).unwrap().unwrap();
    let secrets_before = credentials.0.lock().unwrap().clone();
    assert!(configure(&db, &credentials, changed.clone())
        .unwrap_err()
        .contains("FOREIGN KEY constraint failed"));
    let after = read_config(&db).unwrap().unwrap();
    assert_eq!(after.auth_secret_id, before.auth_secret_id);
    assert_eq!(after.space_secret_id, before.space_secret_id);
    assert_eq!(*credentials.0.lock().unwrap(), secrets_before);
    db.with_connection(|conn| {
        let count: i64 = conn
            .query_row("SELECT count(*) FROM rotation_commit_guard", [], |row| {
                row.get(0)
            })
            .map_err(|error| error.to_string())?;
        assert_eq!(count, 0);
        Ok(())
    })
    .unwrap();
    let staged = server.state.lock().unwrap().files["/dav/space.cliora"]
        .0
        .clone();
    assert!(crypto::open_sync_space("secret-passphrase", &staged).is_ok());
    assert!(crypto::open_sync_space("rotated-password-123", &staged).is_ok());
    db.with_connection(|conn| {
        conn.execute_batch("DROP TRIGGER block_rotation;")
            .map_err(|error| error.to_string())
    })
    .unwrap();
    assert!(run(&db, &credentials, &registry, false).is_ok());
    configure(&db, &credentials, changed).unwrap();
    let final_bytes = server.state.lock().unwrap().files["/dav/space.cliora"]
        .0
        .clone();
    assert!(crypto::open_sync_space("secret-passphrase", &final_bytes).is_err());
    assert!(crypto::open_sync_space("rotated-password-123", &final_bytes).is_ok());
}

#[test]
fn rotation_finalize_failure_keeps_current_credentials_and_allows_safe_retry() {
    let server = Server::new();
    let temp = tempfile::tempdir().unwrap();
    let db = database(temp.path());
    let credentials = MemoryCredentials::default();
    let registry = Registry::builtins();
    put_library(&db, "preserved");
    configure(&db, &credentials, setup(&server)).unwrap();
    run(&db, &credentials, &registry, false).unwrap();
    server.state.lock().unwrap().fail_space_finalization = true;
    let mut changed = setup(&server);
    changed.auth_password = "rotated-password-123".into();
    let failure = configure(&db, &credentials, changed.clone()).unwrap_err();
    assert!(failure.starts_with("口令轮换待完成"), "{failure}");
    assert_eq!(
        status(&db).unwrap().last_error.as_deref(),
        Some(failure.as_str())
    );
    let current = read_config(&db).unwrap().unwrap();
    assert_eq!(
        credentials.get(&current.space_secret_id).unwrap(),
        changed.auth_password
    );
    assert_eq!(credentials.0.lock().unwrap().len(), 2);
    let staged = server.state.lock().unwrap().files["/dav/space.cliora"]
        .0
        .clone();
    assert!(crypto::open_sync_space("secret-passphrase", &staged).is_ok());
    assert!(crypto::open_sync_space("rotated-password-123", &staged).is_ok());
    let synced = run(&db, &credentials, &registry, false).unwrap();
    assert_eq!(synced.last_error.as_deref(), Some(failure.as_str()));
    assert_eq!(body(&db).as_deref(), Some("preserved"));
    assert_eq!(
        status(&db).unwrap().last_error.as_deref(),
        Some(failure.as_str())
    );
    server.state.lock().unwrap().fail_space_finalization = false;
    // Retrying with the old wrapper must not strip the only wrapper this device can use.
    configure(&db, &credentials, setup(&server)).unwrap();
    assert!(status(&db).unwrap().last_error.is_none());
    let recovered = server.state.lock().unwrap().files["/dav/space.cliora"]
        .0
        .clone();
    assert!(crypto::open_sync_space("secret-passphrase", &recovered).is_ok());
    assert!(crypto::open_sync_space("rotated-password-123", &recovered).is_err());
    configure(&db, &credentials, changed).unwrap();
    assert!(run(&db, &credentials, &registry, false).is_ok());
    assert_eq!(body(&db).as_deref(), Some("preserved"));
}

#[test]
fn inbound_snapshot_cannot_replace_an_edit_made_while_remote_was_read() {
    let temp = tempfile::tempdir().unwrap();
    let db = database(temp.path());
    let credentials = MemoryCredentials::default();
    let registry = Registry::builtins();
    put_library(&db, "before-network-read");
    let mut remote = collect_snapshot(&db, &credentials, &registry)
        .unwrap()
        .entities
        .into_iter()
        .find(|entity| entity.key() == "library:library-1")
        .unwrap();
    let expected = remote.digest().unwrap();
    let PortablePayload::Prompt(prompt) = &mut remote.payload else { panic!("versioned prompt expected") };
    prompt.item.body = "remote".into();
    put_library(&db, "edited-during-network-read");
    assert!(apply_entity(
        &db,
        &credentials,
        &registry,
        "library:library-1",
        Some(remote),
        &expected,
        false
    )
    .unwrap_err()
    .contains("本机资料已变化"));
    assert_eq!(body(&db).as_deref(), Some("edited-during-network-read"));
}

#[test]
fn two_devices_merge_independent_changes_preserve_conflicts_and_fail_closed() {
    let server = Server::new();
    let temp = tempfile::tempdir().unwrap();
    let a = database(&temp.path().join("a"));
    let b = database(&temp.path().join("b"));
    let store = MemoryCredentials::default();
    let registry = Registry::builtins();
    put_library(&a, "original");
    assert_eq!(status(&a).unwrap().pending_changes, 1);
    configure(&a, &store, setup(&server)).unwrap();
    let uploaded = run(&a, &store, &registry, false).unwrap();
    assert!(uploaded.uploaded >= 1);
    assert!(uploaded.transfers.iter().any(|item| item.direction == "upload" && item.label == "Example"));
    let stored = status(&a).unwrap();
    assert_eq!(stored.pending_changes, 0);
    assert!(stored.receipt.as_ref().is_some_and(|receipt| {
        receipt.uploaded >= 1
            && receipt.transfers.iter().any(|item| item.direction == "upload" && item.label == "Example")
    }));
    configure(&b, &store, setup(&server)).unwrap();
    let downloaded = run(&b, &store, &registry, false).unwrap();
    assert!(downloaded.downloaded >= 1);
    assert!(downloaded.transfers.iter().any(|item| item.direction == "download" && item.label == "Example"));
    assert_eq!(body(&b).as_deref(), Some("original"));
    b.with_connection(|conn| { conn.execute("INSERT INTO projects (id,name,path,preferred_tool,last_opened) VALUES ('project-2','Second',NULL,NULL,0)",[]).unwrap(); Ok(()) }).unwrap();
    run(&b, &store, &registry, false).unwrap();
    run(&a, &store, &registry, false).unwrap();
    let projects: i64 = a
        .with_connection(|conn| {
            conn.query_row(
                "SELECT count(*) FROM projects WHERE id='project-2'",
                [],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())
        })
        .unwrap();
    assert_eq!(projects, 0);

    put_library(&a, "from-a");
    put_library(&b, "from-b");
    run(&a, &store, &registry, false).unwrap();
    let conflicts = run(&b, &store, &registry, false).unwrap().conflicts;
    assert!(conflicts
        .iter()
        .any(|item| item.key == "library:library-1" && item.remote_versions == 2));
    assert_eq!(body(&b).as_deref(), Some("from-b"));
    resolve(&b, &store, &registry, "library:library-1", None).unwrap();
    run(&a, &store, &registry, false).unwrap();
    assert_eq!(body(&a).as_deref(), Some("from-b"));

    a.with_connection(|conn| {
        conn.execute("DELETE FROM library_items WHERE id='library-1'", [])
            .unwrap();
        Ok(())
    })
    .unwrap();
    put_library(&b, "changed-while-deleted");
    run(&a, &store, &registry, false).unwrap();
    let deletion_conflicts = run(&b, &store, &registry, false).unwrap().conflicts;
    assert!(deletion_conflicts
        .iter()
        .any(|item| item.key == "library:library-1" && item.remote_deleted));
    assert_eq!(body(&b).as_deref(), Some("changed-while-deleted"));
    resolve(&b, &store, &registry, "library:library-1", None).unwrap();
    run(&a, &store, &registry, false).unwrap();
    assert_eq!(body(&a).as_deref(), Some("changed-while-deleted"));

    server.state.lock().unwrap().fail_manifest_write = true;
    put_library(&a, "offline-change");
    assert!(run(&a, &store, &registry, false).is_err());
    assert_eq!(body(&a).as_deref(), Some("offline-change"));
    assert_eq!(status(&a).unwrap().pending_changes, 1);
    server.state.lock().unwrap().fail_manifest_write = false;
    run(&a, &store, &registry, false).unwrap();
    assert_eq!(status(&a).unwrap().pending_changes, 0);

    let before = read_config(&a).unwrap().unwrap();
    server.state.lock().unwrap().fail_auth = true;
    let mut rotated = setup(&server);
    rotated.auth_password = "rotated-secret-2026".into();
    assert!(configure(&a, &store, rotated).is_err());
    let after = read_config(&a).unwrap().unwrap();
    assert_eq!(after.auth_secret_id, before.auth_secret_id);
    assert_eq!(
        store.get(&before.auth_secret_id).unwrap(),
        "secret-passphrase"
    );
    assert_eq!(body(&a).as_deref(), Some("offline-change"));
    server.state.lock().unwrap().fail_auth = false;

    let c = database(&temp.path().join("c"));
    let mut bad_password = setup(&server);
    bad_password.auth_password = "new-account-password".into();
    assert!(configure(&c, &store, bad_password.clone()).is_err());
    assert!(!status(&c).unwrap().configured);
    bad_password.encryption_password = "secret-passphrase".into();
    configure(&c, &store, bad_password).unwrap();
    run(&c, &store, &registry, false).unwrap();
    assert_eq!(body(&c).as_deref(), Some("offline-change"));

    let config = read_config(&a).unwrap().unwrap();
    let space_bytes = server.state.lock().unwrap().files["/dav/space.cliora"]
        .0
        .clone();
    let (_, key) = crypto::open_sync_space("secret-passphrase", &space_bytes).unwrap();
    let manifest_bytes = server.state.lock().unwrap().files["/dav/manifest.cliora"]
        .0
        .clone();
    let manifest: Manifest = serde_json::from_slice(
        &crypto::open_sync(&key, &config.space_id, &manifest_bytes).unwrap(),
    )
    .unwrap();
    let library_head = &manifest.heads["library:library-1"][0];
    let d = database(&temp.path().join("d"));
    let mut setup_d = setup(&server);
    setup_d.encryption_password = "secret-passphrase".into();
    configure(&d, &store, setup_d).unwrap();
    server
        .state
        .lock()
        .unwrap()
        .files
        .remove(&format!("/dav/versions/{}.cliora", library_head.id));
    assert!(run(&d, &store, &registry, false)
        .unwrap_err()
        .contains("远端版本文件缺失"));
    assert!(body(&d).is_none());
    let truncated = Manifest {
        schema_version: 1,
        space_id: config.space_id.clone(),
        heads: BTreeMap::new(),
        history: BTreeMap::new(),
    };
    let bytes = crypto::seal_sync(
        &key,
        &config.space_id,
        &serde_json::to_vec(&truncated).unwrap(),
    )
    .unwrap();
    let mut remote = server.state.lock().unwrap();
    let manifest = remote.files.get_mut("/dav/manifest.cliora").unwrap();
    manifest.0 = bytes;
    manifest.1 += 1;
    drop(remote);
    assert!(run(&a, &store, &registry, false)
        .unwrap_err()
        .contains("缺少已知版本"));
    assert_eq!(body(&a).as_deref(), Some("offline-change"));
    let old_secret = read_config(&c).unwrap().unwrap().space_secret_id;
    server
        .state
        .lock()
        .unwrap()
        .files
        .remove("/dav/space.cliora");
    assert!(configure(&c, &store, setup(&server))
        .unwrap_err()
        .contains("空间密钥文件缺失"));
    assert_eq!(
        read_config(&c).unwrap().unwrap().space_secret_id,
        old_secret
    );
}

#[test]
fn merge_keeps_concurrent_heads_and_replaces_only_known_parent() {
    let first = Version {
        id: Uuid::new_v4().to_string(),
        parents: vec![],
        digest: "a".repeat(64),
        deleted: false,
        at: 1,
    };
    let other = Version {
        id: Uuid::new_v4().to_string(),
        parents: vec![],
        digest: "b".repeat(64),
        deleted: false,
        at: 2,
    };
    let next = Version {
        id: Uuid::new_v4().to_string(),
        parents: vec![first.id.clone()],
        digest: "c".repeat(64),
        deleted: false,
        at: 3,
    };
    let mut heads = vec![first, other.clone()];
    merge_head(&mut heads, next).unwrap();
    assert_eq!(heads.len(), 2);
    assert!(heads.iter().any(|head| head.id == other.id));
}

#[test]
fn sync_space_and_object_authentication_reject_wrong_password_and_tampering() {
    let (space_id, key, space_bytes) = crypto::make_sync_space("correct-password").unwrap();
    assert!(crypto::open_sync_space("wrong-password", &space_bytes).is_err());
    assert_eq!(
        crypto::open_sync_space("correct-password", &space_bytes)
            .unwrap()
            .1,
        key
    );
    let bytes = crypto::seal_sync(&key, &space_id, b"private profile key").unwrap();
    assert!(!String::from_utf8_lossy(&bytes).contains("private profile key"));
    assert_eq!(
        crypto::open_sync(&key, &space_id, &bytes).unwrap(),
        b"private profile key"
    );
    let mut envelope: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    envelope["spaceId"] = serde_json::json!(Uuid::new_v4().to_string());
    assert!(crypto::open_sync(&key, &space_id, &serde_json::to_vec(&envelope).unwrap()).is_err());
    let mut envelope: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    envelope["wrappedKey"] = serde_json::json!("corrupted");
    assert!(crypto::open_sync(&key, &space_id, &serde_json::to_vec(&envelope).unwrap()).is_err());
}

#[test]
fn versioned_editing_intents_survive_webdav_roundtrip_without_native_application() {
    let server = Server::new();
    let temp = tempfile::tempdir().unwrap();
    let a = database(&temp.path().join("editing-a"));
    let b = database(&temp.path().join("editing-b"));
    let credentials = MemoryCredentials::default();
    let registry = Registry::builtins();
    // Transport must preserve versioned metadata even while a receiving adapter
    // has no editor installed. Applying that profile is a separate capability check.
    let source: crate::native::profile::RegisteredProfile = serde_json::from_value(serde_json::json!({
        "id":"editing-profile", "tool":"codex", "name":"Editing transport", "version":1,
        "revision":"source", "inheritCommon":false, "files":{"settings":"model = \"manual\""},
        "connection":null, "nativeCredentials":{},
        "editing":{"version":1,"selectedProvider":null,"intents":[{"version":1,"target":{"configuration":true},"operation":"reset","field":"model_reasoning_effort","value":null}]}
    })).unwrap();
    a.with_connection(|conn| {
        conn.execute("INSERT INTO native_profiles(id,tool,version,data) VALUES (?1,?2,?3,?4)", rusqlite::params![source.id, source.tool, source.version as i64, serde_json::to_string(&source).unwrap()]).unwrap();
        Ok(())
    }).unwrap();
    configure(&a, &credentials, setup(&server)).unwrap();
    run(&a, &credentials, &registry, false).unwrap();
    configure(&b, &credentials, setup(&server)).unwrap();
    run(&b, &credentials, &registry, false).unwrap();
    let incoming = crate::native::profile::get_registered_profile(&b, &source.id).unwrap();
    assert_eq!(incoming.editing, source.editing);
    assert_eq!(crate::native::format::parse(crate::native::format::FileKind::Toml, &incoming.files["settings"]).unwrap(), crate::native::format::parse(crate::native::format::FileKind::Toml, &source.files["settings"]).unwrap());
    assert!(crate::native::apply::get_registered_binding(&b, &source.tool, "global").unwrap().is_none());
    let before = server.state.lock().unwrap().files["/dav/manifest.cliora"].clone();
    run(&b, &credentials, &registry, false).unwrap();
    assert_eq!(server.state.lock().unwrap().files["/dav/manifest.cliora"], before);
}

#[test]
fn model_token_limits_and_editing_values_survive_webdav_semantic_scrubbing() {
    let server=Server::new();
    let temp=tempfile::tempdir().unwrap();
    let a=database(&temp.path().join("model-limit-a"));
    let b=database(&temp.path().join("model-limit-b"));
    let credentials=MemoryCredentials::default();
    let registry=Registry::builtins();
    let model=serde_json::json!({"id":"a","contextWindow":100,"maxTokens":32,"unknown":true,"cachePath":"/device/only","customAuthToken":"must-not-sync"});
    let source:crate::native::profile::RegisteredProfile=serde_json::from_value(serde_json::json!({
        "id":"model-limit-profile","tool":"pi","name":"Model limits","version":1,"revision":"source","inheritCommon":false,
        "files":{"settings":serde_json::json!({"defaultProvider":"mine","defaultModel":"a"}).to_string(),"models":serde_json::json!({"providers":{"mine":{"models":[model.clone()]}}}).to_string()},
        "connection":null,"nativeCredentials":{},"editing":{"version":1,"selectedProvider":"mine","intents":[{"version":1,"target":{"provider":"mine","model":"a"},"operation":"create","field":null,"value":model}]}
    })).unwrap();
    a.with_connection(|conn|{conn.execute("INSERT INTO native_profiles(id,tool,version,data) VALUES(?1,?2,?3,?4)",rusqlite::params![source.id,source.tool,source.version as i64,serde_json::to_string(&source).unwrap()]).unwrap();Ok(())}).unwrap();
    configure(&a,&credentials,setup(&server)).unwrap();run(&a,&credentials,&registry,false).unwrap();
    configure(&b,&credentials,setup(&server)).unwrap();run(&b,&credentials,&registry,false).unwrap();
    let incoming=crate::native::profile::get_registered_profile(&b,&source.id).unwrap();
    let document:serde_json::Value=serde_json::from_str(&incoming.files["models"]).unwrap();
    assert_eq!(document["providers"]["mine"]["models"][0]["maxTokens"],32);
    assert_eq!(document["providers"]["mine"]["models"][0]["unknown"],true);
    assert_eq!(incoming.editing.as_ref().unwrap().intents[0].value.as_ref().unwrap()["maxTokens"],32);
    let transported=serde_json::to_string(&incoming).unwrap();
    assert!(!transported.contains("must-not-sync"));assert!(!transported.contains("/device/only"));
}

#[test]
fn empty_manifest_keeps_changes_pending_until_the_server_copy_is_restored() {
    let server = Server::new();
    let temp = tempfile::tempdir().unwrap();
    let db = database(temp.path());
    let store = MemoryCredentials::default();
    let registry = Registry::builtins();
    configure(&db, &store, setup(&server)).unwrap();
    put_library(&db, "synced");
    run(&db, &store, &registry, false).unwrap();
    let path = "/dav/manifest.cliora";
    let backup = server.state.lock().unwrap().files[path].0.clone();
    put_library(&db, "pending");
    server.state.lock().unwrap().truncate_manifest_write = true;

    // The server acknowledges the PUT but saves an empty manifest. The first
    // run must detect this before it advances local heads or clears the outbox.
    for _ in 0..2 {
        assert_eq!(run(&db, &store, &registry, false).unwrap_err(), EMPTY_MANIFEST_ERROR);
        assert_eq!(body(&db).as_deref(), Some("pending"));
        assert_eq!(status(&db).unwrap().pending_changes, 1);
        assert!(server.state.lock().unwrap().files[path].0.is_empty());
    }
    {
        let mut remote = server.state.lock().unwrap();
        remote.truncate_manifest_write = false;
        let (bytes, revision) = remote.files.get_mut(path).unwrap();
        *bytes = backup;
        *revision += 1;
    }
    let recovered = run(&db, &store, &registry, false).unwrap();
    assert_eq!(recovered.uploaded, 1);
    assert_eq!(recovered.pending_changes, 0);
}

#[test]
fn empty_remote_uploads_and_connection_failure_keeps_local_data() {
    let server = Server::new();
    let temp = tempfile::tempdir().unwrap();
    let db = database(temp.path());
    let store = MemoryCredentials::default();
    let registry = Registry::builtins();
    put_library(&db, "local-only");
    configure(&db, &store, setup(&server)).unwrap();
    let status = run(&db, &store, &registry, false).unwrap();
    assert!(status.uploaded >= 1);
    assert_eq!(body(&db).as_deref(), Some("local-only"));
    server.state.lock().unwrap().fail_auth = true;
    assert!(run(&db, &store, &registry, false).is_err());
    assert_eq!(body(&db).as_deref(), Some("local-only"));
}

#[test]
fn remote_delete_of_unchanged_items_applies_and_a_later_local_edit_waits() {
    let server = Server::new();
    let temp = tempfile::tempdir().unwrap();
    let a = database(&temp.path().join("a"));
    let b = database(&temp.path().join("b"));
    let store = MemoryCredentials::default();
    let registry = Registry::builtins();
    let dir = temp.path().join("project-disk");
    std::fs::create_dir(&dir).unwrap();
    std::fs::write(dir.join("keep.txt"), "disk-stays").unwrap();
    let profile = crate::native::profile::RegisteredProfile {
        editing: None,
        authentication: crate::native::profile::ProfileAuthentication::Native,
        revision: String::new(),
        id: "profile-del".into(),
        tool: "codex".into(),
        name: "Original".into(),
        version: 1,
        inherit_common: false,
        files: BTreeMap::new(),
        suppressed: BTreeMap::new(),
        connection: None,
        native_credentials: BTreeMap::new(),
    };
    a.with_connection(|conn| {
        conn.execute("INSERT INTO native_profiles (id,tool,version,data) VALUES ('profile-del','codex',1,?1)", [serde_json::to_string(&profile).unwrap()]).unwrap();
        conn.execute("INSERT INTO applied_bindings (scope_key,tool,profile_id,profile_version,managed) VALUES ('global','codex','profile-del',1,'{}')", []).unwrap();
        conn.execute("INSERT INTO projects (id,name,path,preferred_tool,last_opened) VALUES ('project-disk','Disk',?1,NULL,0)", [dir.to_str().unwrap()]).unwrap();
        Ok(())
    }).unwrap();
    put_library(&a, "stable");
    configure(&a, &store, setup(&server)).unwrap();
    run(&a, &store, &registry, false).unwrap();
    configure(&b, &store, setup(&server)).unwrap();
    run(&b, &store, &registry, false).unwrap();
    assert!(crate::native::profile::get_registered_profile(&b, "profile-del").is_ok());
    a.with_connection(|conn| {
        conn.execute("DELETE FROM applied_bindings WHERE profile_id='profile-del'", []).unwrap();
        conn.execute("DELETE FROM native_profiles WHERE id='profile-del'", []).unwrap();
        Ok(())
    }).unwrap();
    run(&a, &store, &registry, false).unwrap();
    let received = run(&b, &store, &registry, false).unwrap();
    assert!(received.conflicts.is_empty());
    assert!(crate::native::profile::get_registered_profile(&b, "profile-del").is_err());
    let bindings: i64 = b.with_connection(|conn| conn.query_row("SELECT count(*) FROM applied_bindings", [], |row| row.get(0)).map_err(|error| error.to_string())).unwrap();
    assert_eq!(bindings, 0);
    assert_eq!(body(&b).as_deref(), Some("stable"));
    assert_eq!(std::fs::read_to_string(dir.join("keep.txt")).unwrap(), "disk-stays");
    a.with_connection(|conn| {
        conn.execute("DELETE FROM projects WHERE id='project-disk'", []).unwrap();
        Ok(())
    }).unwrap();
    run(&a, &store, &registry, false).unwrap();
    assert!(run(&b, &store, &registry, false).unwrap().conflicts.is_empty());
    let projects: i64 = b.with_connection(|conn| conn.query_row("SELECT count(*) FROM projects WHERE id='project-disk'", [], |row| row.get(0)).map_err(|error| error.to_string())).unwrap();
    assert_eq!(projects, 0);
    assert_eq!(std::fs::read_to_string(dir.join("keep.txt")).unwrap(), "disk-stays");
    let mut edited = profile.clone();
    edited.id = "profile-edit".into();
    edited.name = "Synced".into();
    a.with_connection(|conn| {
        conn.execute("INSERT INTO native_profiles (id,tool,version,data) VALUES ('profile-edit','codex',1,?1)", [serde_json::to_string(&edited).unwrap()]).unwrap();
        Ok(())
    }).unwrap();
    run(&a, &store, &registry, false).unwrap();
    run(&b, &store, &registry, false).unwrap();
    edited.name = "local-edit".into();
    b.with_connection(|conn| {
        conn.execute("UPDATE native_profiles SET data=?1 WHERE id='profile-edit'", [serde_json::to_string(&edited).unwrap()]).unwrap();
        Ok(())
    }).unwrap();
    a.with_connection(|conn| {
        conn.execute("DELETE FROM native_profiles WHERE id='profile-edit'", []).unwrap();
        conn.execute("DELETE FROM library_items WHERE id='library-1'", []).unwrap();
        Ok(())
    }).unwrap();
    run(&a, &store, &registry, false).unwrap();
    let conflicts = run(&b, &store, &registry, false).unwrap().conflicts;
    assert!(conflicts.iter().any(|item| item.key == "profile:profile-edit" && item.remote_deleted));
    assert_eq!(crate::native::profile::get_registered_profile(&b, "profile-edit").unwrap().name, "local-edit");
    assert!(body(&b).is_none());
}

#[test]
fn bundle_conflict_survives_webdav_run_and_can_still_be_applied() {
    let server = Server::new();
    let temp = tempfile::tempdir().unwrap();
    let db = database(temp.path());
    let credentials = MemoryCredentials::default();
    let registry = Registry::builtins();
    credentials.put("local-secret", "sk-local-plain").unwrap();
    let profile = crate::native::profile::RegisteredProfile {
        editing: None,
        authentication: crate::native::profile::ProfileAuthentication::Native,
        revision: String::new(),
        id: "profile-1".into(),
        tool: "codex".into(),
        name: "Local".into(),
        version: 1,
        inherit_common: false,
        files: BTreeMap::new(),
        suppressed: BTreeMap::new(),
        connection: Some(crate::native::profile::Connection {
            provider_id: "openai".into(),
            interface_format: "openai_responses".into(),
            base_url: "https://api.example.test/v1".into(),
            model: "gpt-6".into(),
            secret_ref: Some("local-secret".into()),
            auth_env_var: None,
            model_records: Vec::new(),
        }),
        native_credentials: BTreeMap::new(),
    };
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO native_profiles (id,tool,version,data) VALUES ('profile-1','codex',1,?1)",
            [serde_json::to_string(&profile).unwrap()],
        )
        .unwrap();
        Ok(())
    })
    .unwrap();
    let mut snapshot = collect_snapshot(&db, &credentials, &registry).unwrap();
    let entity = snapshot.entities.iter_mut().find(|entity| entity.key() == "profile:profile-1").unwrap();
    let PortablePayload::Profile(value) = &mut entity.payload else { panic!("profile") };
    value.profile.name = "Remote".into();
    value.connection_secret = Some("sk-remote-plain".into());
    let draft = preview_import(&db, &credentials, &registry, snapshot).unwrap();
    super::super::restore_preview(&db, &credentials, &registry, &draft).unwrap();
    let version_id = status(&db)
        .unwrap()
        .conflicts
        .iter()
        .find(|item| item.key == "profile:profile-1")
        .unwrap()
        .versions[0]
        .id
        .clone();
    assert!(version_id.starts_with("bundle:"));
    configure(&db, &credentials, setup(&server)).unwrap();
    let synced = run(&db, &credentials, &registry, false).unwrap();
    assert!(synced.conflicts.iter().any(|item| {
        item.key == "profile:profile-1" && item.versions.iter().any(|version| version.id == version_id)
    }));
    let during: String = db
        .with_connection(|conn| {
            conn.query_row("SELECT data FROM native_profiles WHERE id='profile-1'", [], |row| row.get(0))
                .map_err(|error| error.to_string())
        })
        .unwrap();
    assert!(during.contains("Local") && !during.contains("Remote"), "{during}");
    resolve(&db, &credentials, &registry, "profile:profile-1", Some(&version_id)).unwrap();
    let saved = collect_snapshot(&db, &credentials, &registry).unwrap();
    let PortablePayload::Profile(applied) = &saved.entities.iter().find(|entity| entity.key() == "profile:profile-1").unwrap().payload else {
        panic!("profile")
    };
    assert_eq!(applied.profile.name, "Remote");
    assert_eq!(applied.connection_secret.as_deref(), Some("sk-remote-plain"));
}

#[test]
fn configured_webdav_can_keep_local_bundle_hold_without_sync_conflicts() {
    let server = Server::new();
    let temp = tempfile::tempdir().unwrap();
    let db = database(temp.path());
    let credentials = MemoryCredentials::default();
    let registry = Registry::builtins();
    credentials.put("keep-secret", "sk-keep-plain").unwrap();
    credentials.put("take-secret", "sk-take-plain").unwrap();
    let insert = |id: &str, name: &str, secret: &str| {
        let profile = crate::native::profile::RegisteredProfile {
            editing: None,
            authentication: crate::native::profile::ProfileAuthentication::Native,
            revision: String::new(),
            id: id.into(),
            tool: "codex".into(),
            name: name.into(),
            version: 1,
            inherit_common: false,
            files: BTreeMap::new(),
            suppressed: BTreeMap::new(),
            connection: Some(crate::native::profile::Connection {
                provider_id: "openai".into(),
                interface_format: "openai_responses".into(),
                base_url: "https://api.example.test/v1".into(),
                model: "gpt-6".into(),
                secret_ref: Some(secret.into()),
                auth_env_var: None,
                model_records: Vec::new(),
            }),
            native_credentials: BTreeMap::new(),
        };
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO native_profiles (id,tool,version,data) VALUES (?1,'codex',1,?2)",
                rusqlite::params![id, serde_json::to_string(&profile).unwrap()],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();
    };
    insert("profile-keep", "Local Keep", "keep-secret");
    insert("profile-take", "Local Take", "take-secret");
    let mut snapshot = collect_snapshot(&db, &credentials, &registry).unwrap();
    for entity in &mut snapshot.entities {
        let PortablePayload::Profile(value) = &mut entity.payload else { continue };
        value.profile.name = if entity.id == "profile-keep" { "Remote Keep" } else { "Remote Take" }.into();
    }
    let draft = preview_import(&db, &credentials, &registry, snapshot).unwrap();
    assert!(draft.items.iter().any(|item| item.key == "profile:profile-keep" && item.status == "conflict"));
    assert!(draft.items.iter().any(|item| item.key == "profile:profile-take" && item.status == "conflict"));
    super::super::restore_preview(&db, &credentials, &registry, &draft).unwrap();
    configure(&db, &credentials, setup(&server)).unwrap();
    let synced = run(&db, &credentials, &registry, false).unwrap();
    assert!(synced.conflicts.iter().any(|item| item.key == "profile:profile-keep"));
    let recorded = read_conflicts(&db).unwrap();
    assert!(recorded.iter().all(|item| item.key != "profile:profile-keep" && item.key != "profile:profile-take"));
    let kept = resolve(&db, &credentials, &registry, "profile:profile-keep", None);
    assert!(kept.as_ref().map(|status| status.conflicts.iter().all(|item| item.key != "profile:profile-keep")).unwrap_or(false), "{kept:?}");
    let keep_row: String = db.with_connection(|conn| {
        conn.query_row("SELECT data FROM native_profiles WHERE id='profile-keep'", [], |row| row.get(0))
            .map_err(|error| error.to_string())
    }).unwrap();
    assert!(keep_row.contains("Local Keep") && !keep_row.contains("Remote Keep"), "{keep_row}");
    let holds: Vec<BundleHold> = read_bundle_holds(&db).unwrap();
    assert!(holds.iter().all(|item| item.key != "profile:profile-keep"));
    assert!(holds.iter().any(|item| item.key == "profile:profile-take"));
    let version_id = holds.iter().find(|item| item.key == "profile:profile-take").unwrap().version_id.clone();
    assert!(version_id.starts_with("bundle:"));
    resolve(&db, &credentials, &registry, "profile:profile-take", Some(&version_id)).unwrap();
    let saved = collect_snapshot(&db, &credentials, &registry).unwrap();
    let PortablePayload::Profile(applied) = &saved.entities.iter().find(|entity| entity.key() == "profile:profile-take").unwrap().payload else {
        panic!("profile")
    };
    assert_eq!(applied.profile.name, "Remote Take");
    let keep_after: String = db.with_connection(|conn| {
        conn.query_row("SELECT data FROM native_profiles WHERE id='profile-keep'", [], |row| row.get(0))
            .map_err(|error| error.to_string())
    }).unwrap();
    assert!(keep_after.contains("Local Keep"), "{keep_after}");
    assert!(read_bundle_holds(&db).unwrap().iter().all(|item| item.key != "profile:profile-take"));
}

#[test]
fn unreadable_auth_file_does_not_block_webdav_sync() {
    let server = Server::new();
    let temp = tempfile::tempdir().unwrap();
    let db = database(temp.path());
    let credentials = MemoryCredentials::default();
    let registry = Registry::builtins();
    put_library(&db, "kept-body");
    let root = temp.path().join("missing-auth");
    std::fs::create_dir_all(&root).unwrap();
    let account = crate::accounts::AuthAccount {
        id: "acct".into(),
        tool_id: "codex".into(),
        provider: "test".into(),
        label: "Work".into(),
        version: 1,
        state: crate::accounts::AccountState::SignedIn,
        identity: None,
        context: Some(crate::accounts::NativeContext {
            id: "ctx".into(),
            tool_id: "codex".into(),
            root: root.clone(),
            config_root: root.clone(),
            auth_files: vec![root.join("missing.json")],
            history_roots: vec![root.clone()],
            resource_root: root,
            environment: BTreeMap::new(),
            remove_environment: Vec::new(),
            cli_args: Vec::new(),
        }),
        retired_contexts: Vec::new(),
        pending_login: None,
        checked_at: None,
        detail: None,
    };
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO auth_accounts (id,tool,version,data) VALUES ('acct','codex',1,?1)",
            [serde_json::to_string(&account).unwrap()],
        )
        .unwrap();
        Ok(())
    })
    .unwrap();
    configure(&db, &credentials, setup(&server)).unwrap();
    let synced = run(&db, &credentials, &registry, false).unwrap();
    assert!(synced.last_error.is_none(), "{synced:?}");
    assert_eq!(body(&db).as_deref(), Some("kept-body"));
    let still_there: bool = db
        .with_connection(|conn| {
            conn.query_row("SELECT EXISTS(SELECT 1 FROM auth_accounts WHERE id='acct')", [], |row| row.get(0))
                .map_err(|error| error.to_string())
        })
        .unwrap();
    assert!(still_there);
    assert!(synced.blockers.iter().any(|item| item.key == "account:acct" && item.detail.contains("无法读取")));
}

#[test]
fn omp_shared_agent_database_is_held_with_a_blocker_and_never_uploaded() {
    let server = Server::new();
    let temp = tempfile::tempdir().unwrap();
    let db = database(temp.path());
    let credentials = MemoryCredentials::default();
    let registry = Registry::builtins();
    put_library(&db, "kept-body");
    let root = temp.path().join("omp-agent");
    std::fs::create_dir_all(&root).unwrap();
    let agent_db = root.join("agent.db");
    let marker = "unrelated-omp-session-state";
    std::fs::write(&agent_db, format!("SQLite format 3\0{marker}")).unwrap();
    let account = crate::accounts::AuthAccount {
        id: "omp-acct".into(),
        tool_id: "omp".into(),
        provider: "openai-codex".into(),
        label: "OMP account".into(),
        version: 1,
        state: crate::accounts::AccountState::SignedIn,
        identity: None,
        context: Some(crate::accounts::NativeContext {
            id: "omp-ctx".into(),
            tool_id: "omp".into(),
            root: root.clone(),
            config_root: root.clone(),
            auth_files: vec![agent_db],
            history_roots: vec![root.join("sessions")],
            resource_root: root,
            environment: BTreeMap::new(),
            remove_environment: Vec::new(),
            cli_args: Vec::new(),
        }),
        retired_contexts: Vec::new(),
        pending_login: None,
        checked_at: None,
        detail: None,
    };
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO auth_accounts (id,tool,version,data) VALUES ('omp-acct','omp',1,?1)",
            [serde_json::to_string(&account).unwrap()],
        )
        .unwrap();
        Ok(())
    })
    .unwrap();
    configure(&db, &credentials, setup(&server)).unwrap();
    let synced = run(&db, &credentials, &registry, false).unwrap();
    assert!(synced.last_error.is_none(), "{synced:?}");
    assert_eq!(body(&db).as_deref(), Some("kept-body"));
    let still_there: bool = db
        .with_connection(|conn| {
            conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM auth_accounts WHERE id='omp-acct')",
                [],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())
        })
        .unwrap();
    assert!(still_there);
    assert!(synced.blockers.iter().any(|item| {
        item.key == "account:omp-acct"
            && item.detail.contains("混存数据库")
            && !item.detail.contains(marker)
    }), "{:?}", synced.blockers);
}

#[test]
fn unchanged_digest_still_finishes_a_pending_native_write() {
    struct Guard;
    impl Drop for Guard {
        fn drop(&mut self) {
            super::super::set_restore_roots_for_test(None);
        }
    }
    let _guard = Guard;
    let server = Server::new();
    let temp = tempfile::tempdir().unwrap();
    let source = database(&temp.path().join("source"));
    let fresh = database(&temp.path().join("fresh"));
    let credentials = MemoryCredentials::default();
    let registry = Registry::builtins().with_fixture_installation("codex", "0.160.0");
    let scope = "global".to_owned();
    let key = format!("binding:{}", super::super::binding_id("codex", &scope));
    let profile = crate::native::profile::RegisteredProfile {
        editing: None,
        authentication: crate::native::profile::ProfileAuthentication::Native,
        revision: String::new(),
        id: "profile-write".into(),
        tool: "codex".into(),
        name: "Synced".into(),
        version: 1,
        inherit_common: false,
        files: BTreeMap::from([("settings".into(), "model = \"gpt-6\"\n".into())]),
        suppressed: BTreeMap::new(),
        connection: None,
        native_credentials: BTreeMap::new(),
    };
    source
        .with_connection(|conn| {
            conn.execute(
                "INSERT INTO native_profiles (id,tool,version,data) VALUES ('profile-write','codex',1,?1)",
                [serde_json::to_string(&profile).unwrap()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO applied_bindings (scope_key,tool,profile_id,profile_version,managed) VALUES (?1,'codex','profile-write',-1,'{}')",
                [&scope],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();
    configure(&source, &credentials, setup(&server)).unwrap();
    run(&source, &credentials, &registry, false).unwrap();
    let home = temp.path().join("home");
    std::fs::create_dir(&home).unwrap();
    super::super::set_restore_roots_for_test(Some((home.clone(), temp.path().to_path_buf())));
    let config = home.join(".codex/config.toml");
    std::fs::create_dir_all(config.parent().unwrap()).unwrap();
    std::fs::write(&config, "model = \"old\"\n").unwrap();
    let mut blocked = std::fs::metadata(&config).unwrap().permissions();
    blocked.set_readonly(true);
    std::fs::set_permissions(&config, blocked).unwrap();
    configure(&fresh, &credentials, setup(&server)).unwrap();
    let received = run(&fresh, &credentials, &registry, false).unwrap();
    let failed = received
        .blockers
        .iter()
        .find(|item| item.key == key)
        .unwrap_or_else(|| panic!("{:?}", received.blockers));
    assert!(failed.action == "retry" || failed.action == "install", "{failed:?}");
    assert!(!failed.detail.contains("写入已选目录"), "{}", failed.detail);
    let before = super::super::collect_snapshot(&fresh, &credentials, &registry).unwrap();
    let before_digest = before.entities.iter().find(|entity| entity.key() == key).unwrap().digest().unwrap();
    let saved: String = fresh
        .with_connection(|conn| {
            conn.query_row(
                "SELECT local_digest FROM sync_entity_state WHERE entity_key=?1",
                [&key],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())
        })
        .unwrap();
    assert_eq!(saved, before_digest);
    crate::test_support::make_writable(&config).unwrap();
    let again = run(&fresh, &credentials, &registry, false).unwrap();
    assert!(again.blockers.iter().all(|item| item.key != key), "{:?}", again.blockers);
    let written = std::fs::read_to_string(&config).unwrap();
    assert!(written.contains("gpt-6"), "{written}");
    let after = super::super::collect_snapshot(&fresh, &credentials, &registry).unwrap();
    let after_digest = after.entities.iter().find(|entity| entity.key() == key).unwrap().digest().unwrap();
    assert_eq!(after_digest, before_digest);
}

#[test]
fn unchanged_digest_applies_a_restored_binding_ahead_of_a_pending_release() {
    struct Guard;
    impl Drop for Guard {
        fn drop(&mut self) {
            super::super::set_restore_roots_for_test(None);
        }
    }
    let _guard = Guard;
    let server = Server::new();
    let temp = tempfile::tempdir().unwrap();
    let source = database(&temp.path().join("source"));
    let fresh = database(&temp.path().join("fresh"));
    let credentials = MemoryCredentials::default();
    let registry = Registry::builtins().with_fixture_installation("codex", "0.160.0");
    put_library(&source, "kept-body");
    let scope = "global".to_owned();
    let key = format!("binding:{}", super::super::binding_id("codex", &scope));
    let profile = crate::native::profile::RegisteredProfile {
        editing: None,
        authentication: crate::native::profile::ProfileAuthentication::Native,
        revision: String::new(),
        id: "profile-write".into(),
        tool: "codex".into(),
        name: "Synced".into(),
        version: 1,
        inherit_common: false,
        files: BTreeMap::from([("settings".into(), "model = \"gpt-6\"\n".into())]),
        suppressed: BTreeMap::new(),
        connection: None,
        native_credentials: BTreeMap::new(),
    };
    source
        .with_connection(|conn| {
            conn.execute(
                "INSERT INTO native_profiles (id,tool,version,data) VALUES ('profile-write','codex',1,?1)",
                [serde_json::to_string(&profile).unwrap()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO applied_bindings (scope_key,tool,profile_id,profile_version,managed) VALUES (?1,'codex','profile-write',-1,'{}')",
                [&scope],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();
    configure(&source, &credentials, setup(&server)).unwrap();
    run(&source, &credentials, &registry, false).unwrap();
    let home = temp.path().join("home");
    std::fs::create_dir(&home).unwrap();
    super::super::set_restore_roots_for_test(Some((home.clone(), temp.path().to_path_buf())));
    configure(&fresh, &credentials, setup(&server)).unwrap();
    let received = run(&fresh, &credentials, &registry, false).unwrap();
    assert!(received.blockers.iter().all(|item| item.key != key), "{:?}", received.blockers);
    let config = home.join(".codex/config.toml");
    std::fs::write(&config, ":::not toml").unwrap();
    fresh
        .with_connection(|conn| {
            conn.execute("DELETE FROM applied_bindings WHERE tool='codex'", [])
                .unwrap();
            Ok(())
        })
        .unwrap();
    let release_managed = r#"{"settings":{"/model":"gpt-6","/sandbox_mode":"workspace-write"}}"#;
    let error = super::super::note_failed_release(&fresh, &registry, &key, "codex", &scope, release_managed).unwrap_err();
    assert!(!error.contains("请先配置 WebDAV"), "{error}");
    fresh
        .with_connection(|conn| {
            conn.execute(
                "INSERT INTO applied_bindings (scope_key,tool,profile_id,profile_version,managed) VALUES (?1,'codex','profile-write',-1,?2)",
                rusqlite::params![scope, r#"{"settings":{"/model":"gpt-6"}}"#],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();
    std::fs::write(
        &config,
        "model = \"external\"\nsandbox_mode = \"workspace-write\"\nkeep = \"yes\"\n",
    )
    .unwrap();
    let before = super::super::collect_snapshot(&fresh, &credentials, &registry).unwrap();
    let before_digest = before.entities.iter().find(|entity| entity.key() == key).unwrap().digest().unwrap();
    let saved: String = fresh
        .with_connection(|conn| {
            conn.query_row(
                "SELECT local_digest FROM sync_entity_state WHERE entity_key=?1",
                [&key],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())
        })
        .unwrap();
    assert_eq!(saved, before_digest);
    let failed = run(&fresh, &credentials, &registry, false).unwrap();
    let blocker = failed
        .blockers
        .iter()
        .find(|item| item.key == key)
        .unwrap_or_else(|| panic!("{:?}", failed.blockers));
    assert_eq!(blocker.action, "retry", "{blocker:?}");
    assert!(
        blocker.detail.contains("外部修改") || blocker.detail.contains("上次管理的字段"),
        "{blocker:?}"
    );
    let during = std::fs::read_to_string(&config).unwrap();
    assert!(during.contains("external"), "{during}");
    assert!(during.contains("sandbox_mode"), "{during}");
    assert!(during.contains("keep"), "{during}");
    assert!(
        super::super::load_pending_releases(&fresh).unwrap().iter().any(|item| item.key == key),
        "a failed write must keep the old release"
    );
    assert_eq!(body(&fresh).as_deref(), Some("kept-body"));
    let deleted_during: i64 = fresh
        .with_connection(|conn| {
            conn.query_row("SELECT count(*) FROM sync_entity_state WHERE deleted!=0", [], |row| row.get(0))
                .map_err(|error| error.to_string())
        })
        .unwrap();
    assert_eq!(deleted_during, 0);
    fresh
        .with_connection(|conn| {
            conn.execute("UPDATE applied_bindings SET managed='{}' WHERE tool='codex'", [])
                .unwrap();
            Ok(())
        })
        .unwrap();
    let again = run(&fresh, &credentials, &registry, false).unwrap();
    assert!(again.blockers.iter().all(|item| item.key != key), "{:?}", again.blockers);
    let written = std::fs::read_to_string(&config).unwrap();
    assert!(written.contains("gpt-6"), "{written}");
    assert!(written.contains("sandbox_mode"), "{written}");
    assert!(written.contains("keep"), "{written}");
    assert!(!written.contains("external"), "{written}");
    assert!(
        super::super::load_pending_releases(&fresh).unwrap().iter().all(|item| item.key != key),
        "{:?}",
        super::super::load_pending_releases(&fresh).unwrap()
    );
    assert_eq!(body(&fresh).as_deref(), Some("kept-body"));
    let after = super::super::collect_snapshot(&fresh, &credentials, &registry).unwrap();
    let after_digest = after.entities.iter().find(|entity| entity.key() == key).unwrap().digest().unwrap();
    assert_eq!(after_digest, before_digest);
    let deleted_after: i64 = fresh
        .with_connection(|conn| {
            conn.query_row("SELECT count(*) FROM sync_entity_state WHERE deleted!=0", [], |row| row.get(0))
                .map_err(|error| error.to_string())
        })
        .unwrap();
    assert_eq!(deleted_after, 0);
}

#[test]
fn unchanged_digest_delete_does_not_keep_a_finished_write_blocker() {
    struct Guard;
    impl Drop for Guard {
        fn drop(&mut self) {
            super::super::set_restore_roots_for_test(None);
        }
    }
    let _guard = Guard;
    let server = Server::new();
    let temp = tempfile::tempdir().unwrap();
    let source = database(&temp.path().join("source"));
    let fresh = database(&temp.path().join("fresh"));
    let credentials = MemoryCredentials::default();
    let registry = Registry::builtins().with_fixture_installation("codex", "0.160.0");
    put_library(&source, "kept-body");
    let scope = "global".to_owned();
    let key = format!("binding:{}", super::super::binding_id("codex", &scope));
    let profile = crate::native::profile::RegisteredProfile {
        editing: None,
        authentication: crate::native::profile::ProfileAuthentication::Native,
        revision: String::new(),
        id: "profile-write".into(),
        tool: "codex".into(),
        name: "Synced".into(),
        version: 1,
        inherit_common: false,
        files: BTreeMap::from([("settings".into(), "model = \"gpt-6\"\n".into())]),
        suppressed: BTreeMap::new(),
        connection: None,
        native_credentials: BTreeMap::new(),
    };
    source
        .with_connection(|conn| {
            conn.execute(
                "INSERT INTO native_profiles (id,tool,version,data) VALUES ('profile-write','codex',1,?1)",
                [serde_json::to_string(&profile).unwrap()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO applied_bindings (scope_key,tool,profile_id,profile_version,managed) VALUES (?1,'codex','profile-write',-1,'{}')",
                [&scope],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();
    configure(&source, &credentials, setup(&server)).unwrap();
    run(&source, &credentials, &registry, false).unwrap();
    let home = temp.path().join("home");
    std::fs::create_dir(&home).unwrap();
    super::super::set_restore_roots_for_test(Some((home.clone(), temp.path().to_path_buf())));
    let config = home.join(".codex/config.toml");
    std::fs::create_dir_all(config.parent().unwrap()).unwrap();
    std::fs::write(&config, "model = \"old\"\nkeep = \"yes\"\n").unwrap();
    let mut blocked = std::fs::metadata(&config).unwrap().permissions();
    blocked.set_readonly(true);
    std::fs::set_permissions(&config, blocked).unwrap();
    configure(&fresh, &credentials, setup(&server)).unwrap();
    let received = run(&fresh, &credentials, &registry, false).unwrap();
    let failed = received
        .blockers
        .iter()
        .find(|item| item.key == key)
        .unwrap_or_else(|| panic!("{:?}", received.blockers));
    assert!(failed.action == "retry" || failed.action == "install", "{failed:?}");
    let before = super::super::collect_snapshot(&fresh, &credentials, &registry).unwrap();
    let before_digest = before.entities.iter().find(|entity| entity.key() == key).unwrap().digest().unwrap();
    let saved: String = fresh
        .with_connection(|conn| {
            conn.query_row(
                "SELECT local_digest FROM sync_entity_state WHERE entity_key=?1",
                [&key],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())
        })
        .unwrap();
    assert_eq!(saved, before_digest);
    let managed = r#"{"settings":{"/model":"old"}}"#;
    fresh
        .with_connection(|conn| {
            conn.execute("UPDATE applied_bindings SET managed=?1 WHERE tool='codex'", [managed])
                .unwrap();
            Ok(())
        })
        .unwrap();
    crate::test_support::make_writable(&config).unwrap();
    source
        .with_connection(|conn| {
            conn.execute("DELETE FROM applied_bindings WHERE tool='codex'", [])
                .unwrap();
            Ok(())
        })
        .unwrap();
    run(&source, &credentials, &registry, false).unwrap();
    let deleted = run(&fresh, &credentials, &registry, false).unwrap();
    assert!(deleted.blockers.iter().all(|item| item.key != key), "{:?}", deleted.blockers);
    assert!(
        super::super::load_pending_releases(&fresh).unwrap().iter().all(|item| item.key != key),
        "{:?}",
        super::super::load_pending_releases(&fresh).unwrap()
    );
    let released = std::fs::read_to_string(&config).unwrap();
    assert!(!released.contains("old"), "{released}");
    assert!(released.contains("keep"), "{released}");
    let bindings: i64 = fresh
        .with_connection(|conn| {
            conn.query_row("SELECT count(*) FROM applied_bindings WHERE tool='codex'", [], |row| row.get(0))
                .map_err(|error| error.to_string())
        })
        .unwrap();
    assert_eq!(bindings, 0);
    assert_eq!(body(&fresh).as_deref(), Some("kept-body"));
    super::super::retry_native_blocker(&fresh, &credentials, &registry, &key).unwrap();
    let again = run(&fresh, &credentials, &registry, false).unwrap();
    assert!(again.blockers.iter().all(|item| item.key != key), "{:?}", again.blockers);
    assert_eq!(body(&fresh).as_deref(), Some("kept-body"));
    let profile_kept = crate::native::profile::get_registered_profile(&fresh, "profile-write");
    assert!(profile_kept.is_ok(), "{profile_kept:?}");
}

#[test]
fn multi_repository_legacy_prompt_without_metadata_is_local_only() {
    let temp = tempfile::tempdir().unwrap();
    let db = database(temp.path());
    db.with_connection(|conn| {
        conn.execute("INSERT INTO projects(id,name,path,preferred_tool,last_opened) VALUES ('legacy','Old directory','/missing/project',NULL,0)", []).unwrap();
        conn.execute("INSERT INTO library_items(id,kind,title,body,category,project_id,version,updated_at) VALUES ('legacy-prompt','prompt','Local scope','body','tag','legacy',1,1)", []).unwrap();
        Ok(())
    }).unwrap();
    let excluded = local_only_keys(&db, &BTreeSet::new()).unwrap();
    assert!(excluded.contains("library:legacy-prompt"), "effective legacy scope must not depend on physical metadata initialization");
    let status = serde_json::to_value(status(&db).unwrap()).unwrap();
    assert!(status["localOnly"].as_array().is_some_and(|items| items.iter().any(|item| item["key"] == "library:legacy-prompt")));
}

#[test]
fn multi_repository_sync_records_success_for_eligible_items_and_lists_local_organization() {
    let server = Server::new();
    let temp = tempfile::tempdir().unwrap();
    let db = database(temp.path());
    let store = MemoryCredentials::default();
    let registry = Registry::builtins();
    db.with_connection(|conn| { conn.execute("INSERT INTO workspace_projects(id,name) VALUES ('business','Business')", []).unwrap(); Ok(()) }).unwrap();
    configure(&db, &store, setup(&server)).unwrap();
    let result = run(&db, &store, &registry, false).unwrap();
    assert!(result.last_success.is_some());
    assert_eq!(result.pending_changes, 0);
    let status = serde_json::to_value(result).unwrap();
    assert!(status["localOnly"].as_array().is_some_and(|items| items.iter().any(|item| item["key"] == "workspace:business")));
}

#[test]
fn multi_repository_legacy_write_and_delete_do_not_publish_scoped_deletion() {
    let server=Server::new();
    let temp=tempfile::tempdir().unwrap();
    let db=database(&temp.path().join("a"));
    let peer=database(&temp.path().join("b"));
    let store=MemoryCredentials::default(); let registry=Registry::builtins();
    put_library(&db,"original global");
    configure(&db,&store,setup(&server)).unwrap(); run(&db,&store,&registry,false).unwrap();
    configure(&peer,&store,setup(&server)).unwrap(); run(&peer,&store,&registry,false).unwrap();
    db.with_connection(|conn|{
        conn.execute("INSERT INTO projects(id,name,path,preferred_tool,last_opened) VALUES('legacy','Legacy','/missing/legacy',NULL,0)",[]).unwrap();
        conn.execute("DELETE FROM prompt_metadata WHERE library_id='library-1'",[]).unwrap();
        Ok(())
    }).unwrap();
    let item=crate::library::get(&db,"library-1").unwrap();
    let scoped=crate::library::save(&db,crate::library::LibraryDraft{id:Some(item.id.clone()),kind:crate::library::LibraryKind::Prompt,title:item.title,body:"private body".into(),category:"legacy-tag".into(),project_id:Some("legacy".into()),expected_version:Some(item.version)}).unwrap();
    // No ensure_metadata, status read or sync occurs between the old writer and delete.
    crate::library::delete(&db,&scoped.id,scoped.version).unwrap();
    let result=run(&db,&store,&registry,false).unwrap();
    assert!(result.local_only.iter().any(|item|item.key=="library:library-1"));
    assert!(!result.transfers.iter().any(|item|item.key=="library:library-1"));
    run(&peer,&store,&registry,false).unwrap();
    assert_eq!(body(&peer).as_deref(),Some("original global"));
    assert_eq!(body(&db),None);
}

#[test]
fn multi_repository_delete_legacy_row_without_metadata_preserves_history_barrier() {
    let temp=tempfile::tempdir().unwrap(); let db=database(temp.path());
    db.with_connection(|conn|{
        conn.execute("INSERT INTO projects(id,name,path,preferred_tool,last_opened) VALUES('legacy','Legacy','/missing/legacy',NULL,0)",[]).unwrap();
        conn.execute("INSERT INTO library_items(id,kind,title,body,category,project_id,version,updated_at) VALUES('legacy-only','prompt','Legacy only','private','tag','legacy',1,1)",[]).unwrap();
        conn.execute("INSERT INTO sync_entity_state(entity_key,local_digest,heads_json,deleted) VALUES('library:legacy-only','old-digest','[]',0)",[]).unwrap();
        Ok(())
    }).unwrap();
    crate::library::delete(&db,"legacy-only",1).unwrap();
    let keys=local_only_keys(&db,&BTreeSet::new()).unwrap();
    assert!(keys.contains("library:legacy-only"));
    assert!(status(&db).unwrap().local_only.iter().any(|item|item.key=="library:legacy-only"&&item.label=="Legacy only"));
}

#[test]
fn webdav_publication_keeps_prompt_secret_references_without_secret_metadata() {
    const CANARY: &str = "canary-webdav-62b4e8";
    let temp = tempfile::tempdir().unwrap();
    let db = database(&temp.path().join("db"));
    let store = MemoryCredentials::default();
    let registry = Registry::builtins();
    let secret = crate::secrets::create(&db, &store, "云端口令", CANARY).unwrap();
    db.with_connection(|conn| {
        conn.execute("INSERT INTO workspace_projects(id,name) VALUES('workspace-1','Work')", []).unwrap();
        Ok(())
    })
    .unwrap();
    let save = |scope: crate::prompts::PromptScope| {
        crate::prompts::save(
            &db,
            &crate::prompts::PromptDraft {
                id: None,
                title: "同步提示词".into(),
                body: format!("使用 {} 连接", secret.reference),
                scope,
                tags: vec![],
                expected_version: None,
            },
        )
        .unwrap()
    };
    let global = save(crate::prompts::PromptScope::Global);
    let scoped = save(crate::prompts::PromptScope::Workspace { workspace_id: "workspace-1".into() });
    // The secret metadata exists locally, so the snapshot assertions below are meaningful.
    db.with_connection(|conn| {
        let count: i64 = conn
            .query_row("SELECT count(*) FROM prompt_secrets", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 1);
        Ok(())
    })
    .unwrap();

    let snapshot = collect_snapshot(&db, &store, &registry).unwrap();
    let text = serde_json::to_string(&snapshot).unwrap();
    assert!(text.contains(&secret.reference), "the prompt body keeps the reference text");
    for absent in [CANARY, "云端口令", "prompt-secret-"] {
        assert!(!text.contains(absent), "sync payload must not carry {absent}");
    }
    // Prompt scope alone decides publication; the reference never widens it.
    let published: Vec<&PortableEntity> =
        snapshot.entities.iter().filter(|entity| webdav_entity(entity)).collect();
    let bodies: Vec<&str> = published
        .iter()
        .filter_map(|entity| match &entity.payload {
            PortablePayload::Prompt(value) => Some(value.item.body.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(bodies, vec![format!("使用 {} 连接", secret.reference).as_str()]);
    assert!(published
        .iter()
        .any(|entity| matches!(&entity.payload, PortablePayload::Prompt(value) if value.item.id == global.id)));
    assert!(published.iter().all(|entity| match &entity.payload {
        PortablePayload::Prompt(value) => value.item.id != scoped.id,
        _ => true,
    }));

    let server = Server::new();
    let receiver = database(&temp.path().join("receiver"));
    let receiver_store = MemoryCredentials::default();
    configure(&db, &store, setup(&server)).unwrap();
    run(&db, &store, &registry, false).unwrap();
    configure(&receiver, &receiver_store, setup(&server)).unwrap();
    run(&receiver, &receiver_store, &registry, false).unwrap();
    let received = crate::prompts::get(&receiver, &global.id, None).unwrap();
    assert_eq!(received.body, global.body);
    assert!(crate::secrets::list(&receiver, &receiver_store).unwrap().is_empty());
    let before = server.state.lock().unwrap().files["/dav/manifest.cliora"].clone();
    crate::secrets::store::create_local(&receiver, &receiver_store, "接收设备", "device-only", Some(&secret.id)).unwrap();
    run(&receiver, &receiver_store, &registry, false).unwrap();
    assert_eq!(server.state.lock().unwrap().files["/dav/manifest.cliora"], before);

}
