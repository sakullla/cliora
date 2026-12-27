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
    addr: std::net::SocketAddr,
    endpoint: String,
    state: Arc<Mutex<ServerState>>,
    stop: Arc<AtomicBool>,
    thread: Option<thread::JoinHandle<()>>,
}

impl Server {
    fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let endpoint = format!("http://127.0.0.1:{}/dav/", addr.port());
        let state = Arc::new(Mutex::new(ServerState::default()));
        let stop = Arc::new(AtomicBool::new(false));
        let state_copy = state.clone();
        let stop_copy = stop.clone();
        let thread = thread::spawn(move || {
            while let Ok((stream, _)) = listener.accept() {
                if stop_copy.load(Ordering::Acquire) {
                    break;
                }
                let state = state_copy.clone();
                thread::spawn(move || serve(stream, &state));
            }
        });
        Self {
            addr,
            endpoint,
            state,
            stop,
            thread: Some(thread),
        }
    }
}
impl Drop for Server {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        let _ = TcpStream::connect(self.addr);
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
fn accounts_and_active_bindings_stay_on_their_device() {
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

    // A device that once received a binding still holds its write failure and pending write.
    fresh
        .with_connection(|conn| {
            let blocker = serde_json::json!([{ "key": key, "label": "codex 活动配置", "action": "retry", "detail": "账号已发生变化，请重新读取" },
                { "key": "account:legacy", "label": "账号", "action": "retry", "detail": "账号已发生变化，请重新读取" }]);
            conn.execute("INSERT INTO app_settings(key,value) VALUES ('sync_blockers',?1)", [blocker.to_string()]).unwrap();
            conn.execute("INSERT INTO app_settings(key,value) VALUES ('sync_pending_native_v1',?1)", [serde_json::json!([key]).to_string()]).unwrap();
            Ok(())
        })
        .unwrap();
    configure(&fresh, &credentials, setup(&server)).unwrap();
    let received = run(&fresh, &credentials, &registry, false).unwrap();
    // The profile arrives; which configuration this device uses does not.
    let (profiles, bindings): (i64, i64) = fresh
        .with_connection(|conn| Ok(conn.query_row(
            "SELECT (SELECT COUNT(*) FROM native_profiles WHERE id='profile-write'), (SELECT COUNT(*) FROM applied_bindings)",
            [], |row| Ok((row.get(0)?, row.get(1)?))).unwrap()))
        .unwrap();
    assert_eq!((profiles, bindings), (1, 0));
    assert!(received.blockers.is_empty(), "{:?}", received.blockers);
    let pending: String = fresh
        .with_connection(|conn| Ok(conn.query_row("SELECT value FROM app_settings WHERE key='sync_pending_native_v1'", [], |row| row.get(0)).unwrap()))
        .unwrap();
    assert_eq!(pending, "[]");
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
