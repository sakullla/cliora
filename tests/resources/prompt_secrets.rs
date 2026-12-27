//! Prompt secret contracts: the value stays behind the credential boundary while
//! prompt text, DTOs, search previews, portable collection and WebDAV collection
//! keep only the canonical reference.
use super::*;
use std::collections::BTreeMap;
use std::sync::Mutex;

const CANARY: &str = "canary-synthetic-9f3a1b";

#[derive(Default)]
struct MemoryCredentials {
    values: Mutex<BTreeMap<String, String>>,
    fail_put: Mutex<bool>,
    fail_read: Mutex<bool>,
    reads: std::sync::atomic::AtomicUsize,
}

impl MemoryCredentials {
    fn put_text(&self, id: &str, value: &str) {
        self.values.lock().unwrap().insert(id.into(), value.into());
    }
    fn stash(&self) -> BTreeMap<String, String> {
        self.values.lock().unwrap().clone()
    }
}

impl CredentialStore for MemoryCredentials {
    fn put(&self, id: &str, secret: &str) -> Result<(), String> {
        if *self.fail_put.lock().unwrap() {
            return Err("synthetic write failure".into());
        }
        self.put_text(id, secret);
        Ok(())
    }
    fn get(&self, id: &str) -> Result<String, String> {
        self.reads.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        if *self.fail_read.lock().unwrap() {
            return Err("synthetic read failure".into());
        }
        self.values
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| "missing".into())
    }
    fn delete(&self, id: &str) -> Result<(), String> {
        self.values.lock().unwrap().remove(id);
        Ok(())
    }
}

fn db() -> Database {
    Database::open(std::path::Path::new(":memory:")).unwrap()
}

fn secret(database: &Database, store: &MemoryCredentials, alias: &str, value: &str) -> PromptSecret {
    create(database, store, alias, value).unwrap()
}

fn prompt(database: &Database, title: &str, body: &str) -> crate::prompts::PromptDocument {
    crate::prompts::save(
        database,
        &crate::prompts::PromptDraft {
            id: None,
            title: title.into(),
            body: body.into(),
            scope: crate::prompts::PromptScope::Global,
            tags: vec![],
            expected_version: None,
        },
    )
    .unwrap()
}

#[test]
fn references_only_match_the_canonical_form() {
    let id = uuid::Uuid::new_v4();
    let body = format!(
        "before {{{{cliora-secret:{id}}}}} middle {{{{cliora-secret:{}}}}} after",
        id.to_string().to_uppercase()
    );
    assert_eq!(reference::references(&body), vec![id.to_string()]);
    assert_eq!(
        reference::format(&id.to_string()),
        format!("{{{{cliora-secret:{id}}}}}")
    );
    for text in [
        "{{cliora-secret:not-a-uuid}}",
        "{{ cliora-secret:550e8400-e29b-41d4-a716-446655440000 }}",
        "${cliora-secret:550e8400-e29b-41d4-a716-446655440000}",
        "{{cliora-secret:550e8400-e29b-41d4-a716-446655440000",
        "{{secret:550e8400-e29b-41d4-a716-446655440000}}",
        "cliora-secret:550e8400-e29b-41d4-a716-446655440000",
    ] {
        assert!(reference::references(text).is_empty(), "must stay plain text: {text}");
    }
    // A truncated trailing token does not hide the complete one before it.
    let complete = uuid::Uuid::new_v4();
    let mixed = format!("{{{{cliora-secret:{complete}}}}} {{{{cliora-secret:broken");
    assert_eq!(reference::references(&mixed), vec![complete.to_string()]);
    // Repeated references resolve once, in body order.
    let second = uuid::Uuid::new_v4();
    let repeated = format!(
        "{{{{cliora-secret:{complete}}}}}{{{{cliora-secret:{second}}}}}{{{{cliora-secret:{complete}}}}}"
    );
    assert_eq!(
        reference::references(&repeated),
        vec![complete.to_string(), second.to_string()]
    );
    assert!(reference::credential_id(&complete.to_string()).unwrap().starts_with("prompt-secret-"));
    assert!(reference::credential_id("not-a-uuid").is_err());
}

#[test]
fn create_keeps_the_value_out_of_sqlite_and_prompt_consumers() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("cliora.db");
    let database = Database::open(&path).unwrap();
    let store = MemoryCredentials::default();
    let created = secret(&database, &store, "生产密码", CANARY);
    assert_eq!(created.status, SecretStatus::Available);
    assert_eq!(created.reference, format!("{{{{cliora-secret:{}}}}}", created.id));
    assert_eq!(store.stash().len(), 1);
    assert_eq!(
        store.get(&format!("prompt-secret-{}", created.id)).unwrap(),
        CANARY
    );

    let document = prompt(
        &database,
        "部署步骤",
        &format!("使用 {} 登录部署机", created.reference),
    );
    assert!(document.body.contains(&created.reference));
    assert!(!document.body.contains(CANARY));

    // Detail, page preview, search and the full collection portable/WebDAV uses.
    let detail = crate::prompts::get(&database, &document.id, None).unwrap();
    assert!(!serde_json::to_string(&detail).unwrap().contains(CANARY));
    let by_canary = crate::prompts::query(
        &database,
        &crate::prompts::PromptQuery { search: CANARY.into(), include_other_scopes: true, ..Default::default() },
    )
    .unwrap();
    assert_eq!(by_canary.total, 0, "the value is not prompt search content");
    let by_reference = crate::prompts::query(
        &database,
        &crate::prompts::PromptQuery { search: created.id.clone(), include_other_scopes: true, ..Default::default() },
    )
    .unwrap();
    assert_eq!(by_reference.total, 1);
    assert!(!by_reference.items[0].preview.contains(CANARY));
    let collected = crate::prompts::all_documents(&database).unwrap();
    let bytes = serde_json::to_string(&collected).unwrap();
    assert!(bytes.contains(&created.reference));
    assert!(!bytes.contains(CANARY));

    // The serialized metadata DTO exposes the alias and reference, never the value.
    let listed = list(&database, &store).unwrap();
    let json = serde_json::to_string(&listed).unwrap();
    assert!(json.contains("生产密码") && json.contains(&created.reference));
    assert!(!json.contains(CANARY));
    let resolved = resolve(&database, &store, &document.body).unwrap();
    assert_eq!(resolved[0].status, SecretStatus::Available);
    assert!(!serde_json::to_string(&resolved).unwrap().contains(CANARY));

    // Neither the database file nor its WAL may hold the value.
    database
        .with_connection(|conn| {
            conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
                .map_err(|error| error.to_string())
        })
        .unwrap();
    for candidate in [path.clone(), path.with_extension("db-wal")] {
        if let Ok(bytes) = std::fs::read(&candidate) {
            assert!(
                !bytes.windows(CANARY.len()).any(|window| window == CANARY.as_bytes()),
                "{} must not contain the secret value",
                candidate.display()
            );
        }
    }
}

#[test]
fn a_failed_secret_save_never_looks_available() {
    let database = db();
    let store = MemoryCredentials::default();
    *store.fail_put.lock().unwrap() = true;
    assert!(create(&database, &store, "保存失败", CANARY).is_err());
    assert!(list(&database, &store).unwrap().is_empty());
    assert!(store.stash().is_empty());

    *store.fail_put.lock().unwrap() = false;
    let created = secret(&database, &store, "先成功", CANARY);
    // A credential that cannot be read is reported as unreadable, not as absence or
    // as a different usable secret.
    *store.fail_read.lock().unwrap() = true;
    let listed = list(&database, &store).unwrap();
    assert_eq!(listed[0].status, SecretStatus::Unreadable);
    let resolved = resolve(&database, &store, &reference::format(&created.id)).unwrap();
    assert_eq!(resolved[0].status, SecretStatus::Unreadable);
    *store.fail_read.lock().unwrap() = false;
    assert_eq!(list(&database, &store).unwrap()[0].status, SecretStatus::Available);
}

#[test]
fn deleting_a_secret_invalidates_old_references_even_after_same_alias_recreation() {
    let database = db();
    let store = MemoryCredentials::default();
    let created = secret(&database, &store, "数据库口令", CANARY);
    let document = prompt(&database, "运维", &format!("连接 {}", created.reference));

    delete(&database, &store, &created.id, created.version).unwrap();
    assert!(store.stash().is_empty(), "the credential is removed with the metadata");
    assert!(list(&database, &store).unwrap().is_empty());
    let resolved = resolve(&database, &store, &document.body).unwrap();
    assert_eq!(resolved[0].status, SecretStatus::Unknown);
    assert_eq!(resolved[0].alias, None);
    // The prompt keeps its body and reference so it stays editable.
    assert_eq!(crate::prompts::get(&database, &document.id, None).unwrap().body, document.body);
    // Deleting again with the old version fails instead of claiming success.
    assert!(delete(&database, &store, &created.id, created.version).is_err());

    let recreated = secret(&database, &store, "数据库口令", "replacement-value");
    assert_ne!(recreated.id, created.id);
    assert_ne!(recreated.reference, created.reference);
    let still_unknown = resolve(&database, &store, &document.body).unwrap();
    assert_eq!(still_unknown[0].status, SecretStatus::Unknown);
    assert_eq!(still_unknown[0].alias, None);
    // Only the new reference resolves, and only to the new value.
    let fresh = resolve(&database, &store, &format!("二次 {}", recreated.reference)).unwrap();
    assert_eq!(fresh[0].status, SecretStatus::Available);
    assert_eq!(fresh[0].alias.as_deref(), Some("数据库口令"));
    assert_eq!(
        store.get(&format!("prompt-secret-{}", recreated.id)).unwrap(),
        "replacement-value"
    );
}

