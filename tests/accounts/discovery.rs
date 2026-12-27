use super::*;
use crate::adapters::accounts::AccountAdapter;
use serde_json::json;
use std::collections::BTreeMap;

fn fixture() -> (tempfile::TempDir, Database) {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("test.db")).unwrap();
    (temp, db)
}

#[test]
fn native_discovery_finds_oauth_without_identity_and_api_keys_without_adopting_or_leaking_secrets()
{
    let (temp, db) = fixture();
    let root = temp.path().join(".local/share/opencode");
    std::fs::create_dir_all(&root).unwrap();
    let auth = json!({"openai":{"type":"oauth","access":"secret-access","refresh":"secret-refresh","expires":(now()+3600)*1000},"anthropic":{"type":"api","key":"secret-key"},"expired":{"type":"oauth","access":"secret-expired","refresh":"secret-refresh","expires":1},"incomplete":{"type":"oauth","access":"secret-access"}}).to_string();
    std::fs::write(root.join("auth.json"), &auth).unwrap();
    let snapshot = discovery::discover_with(
        &db,
        temp.path(),
        "open_code",
        &crate::adapters::OPENCODE,
        &BTreeMap::new(),
    )
    .unwrap();
    let oauth = snapshot
        .logins
        .iter()
        .find(|login| login.provider == "openai")
        .unwrap();
    assert_eq!(oauth.state, AccountState::SignedIn);
    assert!(oauth.identity.is_none());
    assert_eq!(
        snapshot
            .logins
            .iter()
            .find(|login| login.provider == "anthropic")
            .unwrap()
            .auth_kind,
        "api_key"
    );
    assert_eq!(
        snapshot
            .logins
            .iter()
            .find(|login| login.provider == "expired")
            .unwrap()
            .state,
        AccountState::Expired
    );
    assert_eq!(
        snapshot
            .logins
            .iter()
            .find(|login| login.provider == "incomplete")
            .unwrap()
            .state,
        AccountState::Unknown
    );
    let output = serde_json::to_string(&snapshot).unwrap();
    for secret in [
        "secret-access",
        "secret-refresh",
        "secret-key",
        "secret-expired",
        "auth.json",
    ] {
        assert!(!output.contains(secret));
    }
    assert!(list(&db).unwrap().is_empty());
    assert_eq!(
        std::fs::read_to_string(root.join("auth.json")).unwrap(),
        auth
    );
}

/// Builds the verified 2.x credential shape (real @opencode/cli 2.0.29 store)
/// with synthetic material for regression only.
fn synthetic_v2_store(path: &Path, rows: &[(&str, &str, &str)]) {
    use rusqlite::Connection;
    for suffix in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{suffix}", path.to_string_lossy()));
    }
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let connection = Connection::open(path).unwrap();
    connection
        .execute_batch(
            "CREATE TABLE credential (
                id TEXT PRIMARY KEY,
                integration_id TEXT NOT NULL,
                label TEXT NOT NULL,
                value TEXT NOT NULL,
                connector_id TEXT,
                method_id TEXT,
                active INTEGER,
                time_created INTEGER NOT NULL,
                time_updated INTEGER NOT NULL
            );",
        )
        .unwrap();
    for (id, integration_id, value) in rows {
        connection
            .execute(
                "INSERT INTO credential (id, integration_id, label, value, connector_id, method_id, active, time_created, time_updated)
                 VALUES (?1, ?2, 'OAuth', ?3, NULL, NULL, 1, 0, 0)",
                rusqlite::params![id, integration_id, value],
            )
            .unwrap();
    }
}

#[test]
fn opencode_v2_observation_verifies_identity_expiry_and_never_fabricates() {
    let (temp, _) = fixture();
    let adapter = &crate::adapters::OPENCODE;
    let empty = BTreeMap::new();
    let context = adapter
        .native_context(temp.path(), &empty)
        .unwrap()
        .unwrap();
    let db_path = context.auth_files[1].clone();
    let observe = |version: Option<&str>| {
        adapter.observe_for_version(Path::new(""), &context, version)
    };
    // No storage at all: both lines report signed out.
    assert_eq!(observe(Some("2.0.29")).unwrap().state, AccountState::SignedOut);
    // Complete 2.x credential with a native account id.
    synthetic_v2_store(
        &db_path,
        &[(
            "v2-openai",
            "openai",
            &json!({
                "type": "oauth",
                "methodID": "chatgpt-browser",
                "access": "secret-v2-access",
                "refresh": "secret-v2-refresh",
                "expires": (now() + 3600) * 1000,
                "metadata": {"accountID": "native-v2-subject"}
            })
            .to_string(),
        )],
    );
    let observation = observe(Some("2.0.29")).unwrap();
    assert_eq!(observation.state, AccountState::SignedIn);
    assert_eq!(
        observation.identity.as_ref().unwrap().subject,
        "native-v2-subject"
    );
    assert!(!format!("{observation:?}").contains("secret-v2"));
    // Unknown version prefers the verified 2.x store over a stale 1.x file.
    std::fs::write(
        &context.auth_files[0],
        json!({"openai":{"type":"oauth","access":"stale-access","refresh":"stale-refresh","expires":(now()+3600)*1000,"accountId":"stale-v1-subject"}})
            .to_string(),
    )
    .unwrap();
    assert_eq!(
        observe(None).unwrap().identity.unwrap().subject,
        "native-v2-subject"
    );
    // The 1.x line keeps reading auth.json even with the 2.x store present.
    assert_eq!(
        observe(Some("1.18.34")).unwrap().identity.unwrap().subject,
        "stale-v1-subject"
    );
    // Without a native account id the identity stays unverified, never guessed.
    synthetic_v2_store(
        &db_path,
        &[(
            "v2-openai",
            "openai",
            &json!({
                "type": "oauth",
                "access": "secret-v2-access",
                "refresh": "secret-v2-refresh",
                "expires": (now() + 3600) * 1000
            })
            .to_string(),
        )],
    );
    let observation = observe(Some("2.0.29")).unwrap();
    assert_eq!(observation.state, AccountState::Unknown);
    assert!(observation.identity.is_none());
    assert!(observation.detail.unwrap().contains("不能猜测身份"));
    // Expired and non-OAuth records keep the 1.x semantics.
    synthetic_v2_store(
        &db_path,
        &[(
            "v2-openai",
            "openai",
            &json!({
                "type": "oauth",
                "access": "a",
                "refresh": "r",
                "expires": 1000,
                "metadata": {"accountID": "native-v2-subject"}
            })
            .to_string(),
        )],
    );
    assert_eq!(observe(Some("2.0.29")).unwrap().state, AccountState::Expired);
    synthetic_v2_store(
        &db_path,
        &[(
            "v2-openai",
            "openai",
            &json!({"type": "api", "key": "secret-key"}).to_string(),
        )],
    );
    let observation = observe(Some("2.0.29")).unwrap();
    assert_eq!(observation.state, AccountState::Unknown);
    assert!(observation.identity.is_none());
    // Multiple saved accounts cannot be resolved without fabrication.
    synthetic_v2_store(
        &db_path,
        &[
            (
                "v2-openai-a",
                "openai",
                &json!({
                    "type": "oauth",
                    "access": "a",
                    "refresh": "r",
                    "expires": (now() + 3600) * 1000,
                    "metadata": {"accountID": "subject-a"}
                })
                .to_string(),
            ),
            (
                "v2-openai-b",
                "openai",
                &json!({
                    "type": "oauth",
                    "access": "b",
                    "refresh": "r",
                    "expires": (now() + 3600) * 1000,
                    "metadata": {"accountID": "subject-b"}
                })
                .to_string(),
            ),
        ],
    );
    let observation = observe(Some("2.0.29")).unwrap();
    assert_eq!(observation.state, AccountState::Unknown);
    assert!(observation.identity.is_none());
    assert!(observation.detail.unwrap().contains("多个原生凭据"));
}

