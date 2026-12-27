use super::*;
use serde_json::json;

fn observed(subject: &str) -> Observation {
    Observation {
        state: AccountState::SignedIn,
        identity: Some(AccountIdentity {
            subject: subject.into(),
            email: None,
            plan: None,
            source: "synthetic_native".into(),
        }),
        detail: None,
    }
}

#[test]
fn a_native_directory_cannot_be_adopted_by_a_second_account_with_a_new_context_id() {
    let (temp, db) = fixture();
    let account = create(&db, "codex", "Original").unwrap();
    let owner = login(&db, temp.path(), &account.id, account.version, "same-user");
    let mut duplicate = owner.clone();
    duplicate.id = uuid::Uuid::new_v4().to_string();
    duplicate.context.as_mut().unwrap().id = "adopted-other-id".into();
    assert!(store::insert(&db, &duplicate).is_err());
    assert_eq!(list(&db).unwrap().len(), 1);
    assert_eq!(
        serde_json::to_value(get(&db, &owner.id).unwrap()).unwrap(),
        serde_json::to_value(owner).unwrap()
    );
}

fn fixture() -> (tempfile::TempDir, Database) {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("test.db")).unwrap();
    (temp, db)
}
fn login(db: &Database, base: &Path, id: &str, version: u32, subject: &str) -> AuthAccount {
    let account = prepare_login(db, base, id, version).unwrap();
    complete(
        db,
        id,
        &account.pending_login.unwrap().id,
        observed(subject),
        now(),
    )
    .unwrap()
}

#[test]
fn accounts_a_and_b_persist_distinct_native_contexts_without_secrets() {
    let (temp, db) = fixture();
    let a = create(&db, "codex", "Work").unwrap();
    let b = create(&db, "codex", "Personal").unwrap();
    let a = login(&db, temp.path(), &a.id, a.version, "user-a");
    let b = login(&db, temp.path(), &b.id, b.version, "user-b");
    assert_ne!(
        a.context.as_ref().unwrap().root,
        b.context.as_ref().unwrap().root
    );
    assert_ne!(
        a.context.as_ref().unwrap().environment["CODEX_HOME"],
        b.context.as_ref().unwrap().environment["CODEX_HOME"]
    );
    drop(db);
    let db = Database::open(&temp.path().join("test.db")).unwrap();
    assert_eq!(get(&db, &a.id).unwrap().identity.unwrap().subject, "user-a");
    assert_eq!(get(&db, &b.id).unwrap().identity.unwrap().subject, "user-b");
}

#[test]
fn native_observations_never_infer_identity_from_readiness_or_copy_tokens() {
    assert_eq!(
        crate::adapters::codex::accounts::parse_codex(&json!({})).state,
        AccountState::Unknown
    );
    assert_eq!(
        crate::adapters::codex::accounts::parse_codex(&json!({"account":null})).state,
        AccountState::SignedOut
    );
    assert_eq!(
        crate::adapters::codex::accounts::parse_codex(&json!({"account":{"type":"apiKey"}})).state,
        AccountState::Unknown
    );
    let codex = crate::adapters::codex::accounts::parse_codex(
        &json!({"account":{"type":"chatgpt","email":"a@example.test","planType":"plus","access_token":"test-secret"}}),
    );
    assert_eq!(codex.state, AccountState::SignedIn);
    assert!(!serde_json::to_string(&codex.identity)
        .unwrap()
        .contains("test-secret"));
    assert_eq!(
        crate::adapters::claude::accounts::parse_claude(
            &json!({"loggedIn":true,"authMethod":"claude.ai"})
        )
        .state,
        AccountState::Unknown
    );
    assert_eq!(
        crate::adapters::claude::accounts::parse_claude(
            &json!({"loggedIn":true,"authMethod":"claude.ai","email":"a@example.test"})
        )
        .state,
        AccountState::SignedIn
    );
    let record = json!({"openai":{"type":"oauth","access":"test-secret","refresh":"test-refresh","expires":2000000,"accountId":"account-a"}});
    let parsed = crate::adapters::accounts::parse_oauth_record(&record, "openai", 1000);
    assert_eq!(parsed.state, AccountState::SignedIn);
    assert!(!serde_json::to_string(&parsed.identity)
        .unwrap()
        .contains("test-secret"));
    assert_eq!(
        crate::adapters::accounts::parse_oauth_record(&record, "openai", 2000).state,
        AccountState::Expired
    );
    assert_eq!(
        crate::adapters::accounts::parse_oauth_record(&record, "other", 1000).state,
        AccountState::SignedOut
    );
}

#[test]
fn every_auth_family_contributes_conflicting_environment_removal() {
    let temp = tempfile::tempdir().unwrap();
    let context =
        context::context_at(temp.path().join("isolated"), "codex", "fixture".into()).unwrap();
    for variable in [
        "OPENAI_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "CLAUDE_CONFIG_DIR",
        "PI_CODING_AGENT_DIR",
        "OPENCODE_AUTH_CONTENT",
        "OPENCODE_DB",
        "XAI_API_KEY",
        "GROK_HOME",
    ] {
        assert!(
            context.remove_environment.iter().any(|v| v == variable),
            "{variable}"
        );
    }
    let mut variables = context.remove_environment.clone();
    variables.sort();
    variables.dedup();
    assert_eq!(variables.len(), context.remove_environment.len());
}
