use super::*;
use std::sync::atomic::{AtomicBool, Ordering};
#[derive(Default)]
struct Store {
    values: Mutex<BTreeMap<String, String>>,
    fail_put: AtomicBool,
}
impl CredentialStore for Store {
    fn put(&self, id: &str, secret: &str) -> Result<(), String> {
        if self.fail_put.load(Ordering::SeqCst) {
            return Err("synthetic store failure".into());
        }
        self.values.lock().unwrap().insert(id.into(), secret.into());
        Ok(())
    }
    fn get(&self, id: &str) -> Result<String, String> {
        self.values
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or("missing synthetic credential".into())
    }
    fn delete(&self, id: &str) -> Result<(), String> {
        self.values.lock().unwrap().remove(id);
        Ok(())
    }
}
fn fixture() -> RegisteredProfile {
    serde_json::from_value(json!({"id":"","tool":"open_code","name":"workspace","version":0,"inheritCommon":false,"files":{"settings":json!({"model":"alpha/safe","provider":{"alpha":{"npm":"@ai-sdk/openai-compatible","options":{"baseURL":"https://alpha.example/v1"},"models":{"safe":{"name":"safe","limit":{"context":64000,"output":1000}}}}}}).to_string()},"connection":null,"nativeCredentials":{}})).unwrap()
}
fn begin(
    sessions: &DraftSessions,
    registry: &Registry,
    db: &Database,
    profile: RegisteredProfile,
    id: &str,
) -> ConfigurationDraft {
    sessions
        .begin(
            registry,
            db,
            ConfigurationBeginRequest {
                tool_id: profile.tool.clone(),
                scope: Scope::Global,
                project_path: None,
                session_id: id.into(),
                subject: ConfigurationSubject::Profile,
                profile: Some(profile),
                remote_target_id: None,
                remote_common: None, remote_files: std::collections::BTreeMap::new(),
            },
            None,
            Vec::new(),
            None,
        )
        .unwrap()
}
fn api(
    sessions: &DraftSessions,
    registry: &Registry,
    db: &Database,
    draft: ConfigurationDraft,
) -> ConfigurationDraft {
    sessions
        .select_credential(
            registry,
            db,
            draft,
            ConfigurationCredential::ApiKey {
                secret_ref: None,
                remove: false,
            },
        )
        .unwrap()
}
fn action(value: Value) -> ConfigurationAction {
    ConfigurationAction {
        version: 1,
        target: json!({"kind":"model","provider":"alpha","id":"safe"}),
        operation: "set".into(),
        field: Some("limit.context".into()),
        value: Some(value),
    }
}
fn native(temp: &std::path::Path) -> Vec<NativeFile> {
    vec![crate::adapters::file(
        "settings",
        temp.join("opencode.jsonc"),
        format::FileKind::Jsonc,
        true,
        None,
        false,
    )]
}

#[test]
fn workspace_current_comparison_is_redacted_cas_bound_and_preserves_private_native_credentials() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("db")).unwrap();
    let registry = Registry::builtins();
    let sessions = DraftSessions::default();
    let store = Store::default();
    let files = native(temp.path());
    let mut value: Value = serde_json::from_str(&fixture().files["settings"]).unwrap();
    value["provider"]["alpha"]["options"]["apiKey"] = json!("synthetic-private-current-key");
    std::fs::write(&files[0].path, value.to_string()).unwrap();
    let request = ConfigurationBeginRequest {
        tool_id: "open_code".into(),
        scope: Scope::Global,
        project_path: None,
        session_id: "current".into(),
        subject: ConfigurationSubject::Current,
        profile: None,
        remote_target_id: None,
        remote_common: None, remote_files: std::collections::BTreeMap::new(),
    };
    let draft = sessions
        .begin(&registry, &db, request, None, files.clone(), None)
        .unwrap();
    assert!(!serde_json::to_string(&draft)
        .unwrap()
        .contains("synthetic-private-current-key"));
    assert!(store.values.lock().unwrap().is_empty());
    let draft = sessions
        .edit(&registry, draft, action(json!(128000)))
        .unwrap();
    value["provider"]["alpha"]["models"]["safe"]["limit"]["context"] = json!(32000);
    std::fs::write(&files[0].path, value.to_string()).unwrap();
    assert!(sessions
        .save_current(&registry, &db, &store, draft.clone(), &files)
        .is_err());
    let comparison = sessions.compare_current(&registry, draft.clone()).unwrap();
    assert!(!serde_json::to_string(&comparison)
        .unwrap()
        .contains("synthetic-private-current-key"));
    let mut changed = value.clone();
    changed["external"] = json!(true);
    std::fs::write(&files[0].path, changed.to_string()).unwrap();
    let chosen = comparison
        .files
        .iter()
        .map(|file| (file.role.clone(), file.edited.clone()))
        .collect();
    assert!(sessions
        .rebase_current(&registry, draft.clone(), comparison.comparison_id, chosen)
        .is_err());
    let comparison = sessions.compare_current(&registry, draft.clone()).unwrap();
    let chosen = comparison
        .files
        .iter()
        .map(|file| (file.role.clone(), file.edited.clone()))
        .collect();
    let draft = sessions
        .rebase_current(&registry, draft, comparison.comparison_id, chosen)
        .unwrap();
    let saved = sessions
        .save_current(&registry, &db, &store, draft, &files)
        .unwrap();
    let actual = format::parse(
        format::FileKind::Jsonc,
        &std::fs::read_to_string(&files[0].path).unwrap(),
    )
    .unwrap();
    assert_eq!(
        actual["provider"]["alpha"]["options"]["apiKey"],
        "synthetic-private-current-key"
    );
    assert_eq!(
        actual["provider"]["alpha"]["models"]["safe"]["limit"]["context"],
        128000
    );
    assert!(!serde_json::to_string(&saved.draft)
        .unwrap()
        .contains("synthetic-private-current-key"));
    assert!(profile::list_registered_profiles(&db, "open_code")
        .unwrap()
        .is_empty());
    let id = saved.application.unwrap().transaction_id;
    let preview = sessions
        .preview_backup(
            &registry,
            &db,
            &store,
            saved.draft.clone(),
            "settings".into(),
            id.clone(),
        )
        .unwrap();
    assert!(!serde_json::to_string(&preview)
        .unwrap()
        .contains("synthetic-private-current-key"));
    sessions
        .restore_backup(&registry, &db, &store, saved.draft, "settings".into(), id)
        .unwrap();
    let restored = format::parse(
        format::FileKind::Jsonc,
        &std::fs::read_to_string(&files[0].path).unwrap(),
    )
    .unwrap();
    assert_eq!(
        restored["provider"]["alpha"]["options"]["apiKey"],
        "synthetic-private-current-key"
    );
    assert_eq!(
        restored["provider"]["alpha"]["models"]["safe"]["limit"]["context"],
        32000
    );
}

#[test]
fn workspace_nonpaid_request_cancel_stops_pagination_and_secret_echo_never_enters_cache() {
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::sync::Arc;
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("db")).unwrap();
    let registry = Registry::builtins();
    let sessions = Arc::new(DraftSessions::default());
    let store = Store::default();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let mut p = fixture();
    let mut value: Value = serde_json::from_str(&p.files["settings"]).unwrap();
    value["provider"]["alpha"]["options"]["baseURL"] = json!(format!("http://{address}/v1"));
    p.files.insert("settings".into(), value.to_string());
    let d = api(
        &sessions,
        &registry,
        &db,
        begin(&sessions, &registry, &db, p, "http"),
    );
    let d = sessions
        .set_secret(&registry, d, "synthetic-request-secret".into())
        .unwrap();
    let server_sessions = sessions.clone();
    let server_draft = d.clone();
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut first = String::new();
        reader.read_line(&mut first).unwrap();
        assert!(first.starts_with("GET /v1/models"));
        let mut headers = String::new();
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            if line == "\r\n" {
                break;
            }
            headers.push_str(&line);
        }
        assert!(headers.contains("synthetic-request-secret"));
        let cancelled = server_sessions.cancel_requests(server_draft).unwrap();
        let body = r#"{"data":[{"id":"synthetic-request-secret"},{"id":"safe"}],"has_more":true,"last_id":"safe"}"#;
        write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",body.len(),body).unwrap();
        (cancelled, listener)
    });
    let (c, credential) = sessions.request(&d, &store).unwrap();
    let result = super::super::models::list_models_guarded(&db, &credential, &c, true, "", || {
        !sessions.is_current(&d)
    });
    assert!(result.is_err());
    let (cancelled, listener) = server.join().unwrap();
    listener.set_nonblocking(true).unwrap();
    assert_eq!(listener.accept().unwrap_err().kind(), std::io::ErrorKind::WouldBlock);
    assert_eq!(cancelled.revision, d.revision);
    assert_eq!(cancelled.request_generation, d.request_generation + 1);
    assert_eq!(cancelled.profile.files, d.profile.files);
    assert_eq!(cancelled.credential, d.credential);
    assert!(sessions.is_current(&cancelled));
    assert!(sessions.request(&cancelled, &store).is_ok());
    assert!(sessions.finish_request(&d).is_err());
    assert!(store.values.lock().unwrap().is_empty());
    db.with_connection(|conn| {
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM model_cache", [], |row| row.get(0))
            .map_err(|error| error.to_string())?;
        assert_eq!(count, 0);
        Ok(())
    })
    .unwrap();
}

#[test]
fn remote_codex_draft_lists_provider_models_with_the_unsaved_key() {
    use std::io::{BufRead, BufReader, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let seen = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
    let header = std::sync::Arc::clone(&seen);
    let server = std::thread::spawn(move || {
        listener.set_nonblocking(true).unwrap();
        let started = std::time::Instant::now();
        let mut stream = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    if started.elapsed() > std::time::Duration::from_secs(5) {
                        return;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
                Err(error) => panic!("{error}"),
            }
        };
        // Windows accepted sockets inherit the listener's nonblocking mode.
        stream.set_nonblocking(false).unwrap();
        stream
            .set_read_timeout(Some(std::time::Duration::from_secs(2)))
            .unwrap();
        stream
            .set_write_timeout(Some(std::time::Duration::from_secs(2)))
            .unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut first = String::new();
        reader.read_line(&mut first).unwrap();
        assert!(first.starts_with("GET /v1/models"), "{first}");
        let mut authorization = String::new();
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let done = line == "\r\n" || line.is_empty();
            if line.to_ascii_lowercase().starts_with("authorization:") {
                authorization = line;
            }
            if done {
                break;
            }
        }
        *header.lock().unwrap() = authorization;
        let body = r#"{"data":[{"id":"gpt-6-luna"},{"id":"gpt-6-astra"}],"has_more":false}"#;
        write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        )
        .unwrap();
    });
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("db")).unwrap();
    let registry = Registry::builtins();
    let sessions = DraftSessions::default();
    let store = Store::default();
    let settings = format!(
        "model_provider = \"openai-custom\"\n\n[model_providers.openai-custom]\nbase_url = \"http://{address}/v1\"\nname = \"openai-custom\"\nwire_api = \"responses\"\n"
    );
    let profile = serde_json::from_value(json!({
        "id": "",
        "tool": "codex",
        "name": "新配置",
        "version": 0,
        "inheritCommon": false,
        "files": {"settings": settings},
        "connection": null,
        "nativeCredentials": {}
    }))
    .unwrap();
    let opened = sessions
        .begin(
            &registry,
            &db,
            ConfigurationBeginRequest {
                tool_id: "codex".into(),
                scope: Scope::Global,
                project_path: None,
                session_id: "remote-catalog".into(),
                subject: ConfigurationSubject::Profile,
                profile: Some(profile),
                remote_target_id: Some("remote-host".into()),
                remote_common: None,
                remote_files: BTreeMap::new(),
            },
            None,
            Vec::new(),
            None,
        )
        .unwrap();
    assert!(opened.remote_target_id.is_some());
    assert!(
        opened.draft_connection.as_ref().is_some_and(|connection| connection.model.is_empty()),
        "{:?}",
        opened.issues
    );
    let selected = sessions
        .select_credential(
            &registry,
            &db,
            opened,
            ConfigurationCredential::ApiKey {
                secret_ref: None,
                remove: false,
            },
        )
        .unwrap();
    let draft = sessions
        .set_secret(&registry, selected, "synthetic-catalog-key".into())
        .unwrap();
    assert_eq!(draft.credential_status.as_deref(), Some("draft"));
    let directory = sessions
        .provider_directory(&db, &draft, &store, true, "")
        .unwrap();
    server.join().unwrap();
    assert_eq!(directory.models, vec!["gpt-6-astra", "gpt-6-luna"]);
    assert!(directory.error.is_none(), "{:?}", directory.error);
    let authorization = seen.lock().unwrap().clone();
    assert!(
        authorization.contains("Bearer synthetic-catalog-key"),
        "{authorization}"
    );
    assert!(!serde_json::to_string(&directory).unwrap().contains("synthetic-catalog-key"));
    assert!(store.values.lock().unwrap().is_empty());
}

#[test]
fn omp_current_file_with_a_literal_provider_key_opens_without_exposing_the_key() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("db")).unwrap();
    let registry = Registry::builtins();
    let sessions = DraftSessions::default();
    let models = temp.path().join("models.yml");
    let settings = temp.path().join("config.yml");
    std::fs::write(&models, "providers:\n  cpa:\n    baseUrl: https://cpa.example.test/v1\n    api: openai-completions\n    apiKey: sk-synthetic-literal\n    models:\n      - id: claude-opus\n").unwrap();
    std::fs::write(&settings, "modelRoles:\n  default: cpa/claude-opus\n").unwrap();
    let files = vec![
        crate::adapters::file("settings", settings, format::FileKind::Yaml, true, None, false),
        crate::adapters::file("models", models, format::FileKind::Yaml, true, None, false),
    ];
    let request = ConfigurationBeginRequest {
        tool_id: "omp".into(),
        scope: Scope::Global,
        project_path: None,
        session_id: "omp-current".into(),
        subject: ConfigurationSubject::Current,
        profile: None,
        remote_target_id: None,
        remote_common: None, remote_files: std::collections::BTreeMap::new(),
    };
    let draft = sessions.begin(&registry, &db, request.clone(), None, files.clone(), None).unwrap();
    assert!(draft.issues.is_empty(), "{:?}", draft.issues);
    assert!(draft.descriptor.is_some());
    assert!(!serde_json::to_string(&draft).unwrap().contains("sk-synthetic-literal"));
    // OMP reads a bare NAME in apiKey as an environment variable; the file still opens.
    std::fs::write(&files[1].path, "providers:\n  cpa:\n    baseUrl: https://cpa.example.test/v1\n    api: openai-completions\n    apiKey: CPA_API_KEY\n    models:\n      - id: claude-opus\n").unwrap();
    let draft = sessions.begin(&registry, &db, ConfigurationBeginRequest { session_id: "omp-current-env".into(), ..request }, None, files, None).unwrap();
    assert!(draft.issues.is_empty(), "{:?}", draft.issues);
    assert!(draft.descriptor.is_some());
}
