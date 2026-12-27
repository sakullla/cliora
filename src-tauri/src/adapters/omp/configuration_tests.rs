//! OMP configuration regressions. Native semantics are asserted through the
//! same registry and adapter the application uses; real CLI evidence lives in
//! `docs/verification/omp-configuration.md` and the shared native verifier.

use super::*;
use crate::adapters::configuration::{ConfigurationAdapter, Documents, EditingState};
use crate::native::profile::Connection;
use serde_json::json;
use std::collections::BTreeMap;

const CONFIG: &str = include_str!("../../../../tests/fixtures/native/omp-18.20.2-config.yml");
const MODELS: &str = include_str!("../../../../tests/fixtures/native/omp-18.20.2-models.yml");

fn documents() -> Documents {
    BTreeMap::from([
        (
            SETTINGS_ROLE.into(),
            format::parse(FileKind::Yaml, CONFIG).unwrap(),
        ),
        (
            MODELS_ROLE.into(),
            format::parse(FileKind::Yaml, MODELS).unwrap(),
        ),
    ])
}

#[test]
fn literal_keys_are_rejected_and_imported_as_environment_references() {
    let text = MODELS.replace("${OMP_ALPHA_API_KEY}", "sk-literal");
    let parsed = format::parse(FileKind::Yaml, &text).unwrap();
    assert!(validate_draft(MODELS_ROLE, &parsed).is_err());

    let mut files = BTreeMap::from([(MODELS_ROLE.into(), text)]);
    let mut found = NativeInspection {
        provider_id: Some("alpha".into()),
        model: Some("one".into()),
        connection: Some(Connection {
            provider_id: "alpha".into(),
            interface_format: "openai_responses".into(),
            base_url: "https://alpha.example.test/v1".into(),
            model: "one".into(),
            secret_ref: None,
            auth_env_var: None,
            model_records: Vec::new(),
        }),
        reasoning_effort: None,
        projected_models: None,
    };
    let mut pending = Vec::new();
    let mut native_refs = NativeCredentialRefs::new();
    import_literal_secrets(&mut files, &mut found, &mut pending, &mut native_refs).unwrap();
    assert!(files[MODELS_ROLE].contains("${OMP_ALPHA_API_KEY}"));
    assert!(!files[MODELS_ROLE].contains("sk-literal"));
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].1, "sk-literal");
    // Like Pi, the selected connection owns the imported key; apply writes it back literally.
    assert!(native_refs.is_empty());
    assert_eq!(
        found.connection.as_ref().unwrap().secret_ref.as_deref(),
        Some(pending[0].0.as_str())
    );
    assert_eq!(
        found.connection.unwrap().auth_env_var.as_deref(),
        Some("OMP_ALPHA_API_KEY")
    );
}

#[test]
fn project_scope_rejects_managed_secrets_and_plaintext_but_allows_references() {
    let reference = Connection {
        provider_id: "alpha".into(),
        interface_format: "openai_completions".into(),
        base_url: "https://alpha.example.test/v1".into(),
        model: "one".into(),
        secret_ref: Some("connection-00000000-0000-4000-8000-000000000001".into()),
        auth_env_var: None,
        model_records: Vec::new(),
    };
    assert!(connection_documents(&reference, Scope::Project).is_err());
    let project = BTreeMap::from([(
        SETTINGS_ROLE.into(),
        json!({"modelRoles":{"default":"alpha/one"},"retry":{"maxRetries":3}}),
    )]);
    let issues = CONFIGURATION.validate(&project, &EditingState::default(), Scope::Project);
    assert!(issues.is_empty(), "{issues:?}");
    let all = documents();
    assert!(CONFIGURATION
        .validate(&all, &EditingState::default(), Scope::Project)
        .iter()
        .any(|issue| issue.code == "invalid_native_value"));
    let mut literal = documents();
    literal
        .get_mut(MODELS_ROLE)
        .unwrap()["providers"]["alpha"]["apiKey"] = json!("sk-private");
    assert!(validate_draft(
        MODELS_ROLE,
        &literal[MODELS_ROLE]
    )
    .is_err());
    assert!(CONFIGURATION
        .validate(&literal, &EditingState::default(), Scope::Project)
        .iter()
        .any(|issue| issue.code == "invalid_native_value"));
    assert_eq!(
        connection_policy(Scope::Project).api_key.state,
        "scope_denied"
    );
    assert_eq!(
        connection_policy(Scope::Project).provider_address.state,
        "unsupported"
    );
}

