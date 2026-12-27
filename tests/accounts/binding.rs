use crate::adapters::Registry;
use super::*;
use crate::credentials::CredentialStore;
use crate::native::profile::{self, ProfileAuthentication, RegisteredProfile};
use std::{
    collections::{BTreeMap, HashMap},
    path::PathBuf,
    sync::Mutex,
};
#[derive(Default)]
struct Secrets(Mutex<HashMap<String, String>>);
impl CredentialStore for Secrets {
    fn put(&self, id: &str, value: &str) -> Result<(), String> {
        self.0.lock().unwrap().insert(id.into(), value.into());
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
fn account(db: &Database, base: &Path, label: &str) -> AuthAccount {
    let mut a = create(db, "codex", label).unwrap();
    let root = base.join(label);
    std::fs::create_dir_all(&root).unwrap();
    a.context = Some(context::context_at(root, "codex", format!("context-{label}")).unwrap());
    a.state = AccountState::SignedIn;
    a.identity = Some(AccountIdentity {
        subject: label.into(),
        email: None,
        plan: None,
        source: "synthetic".into(),
    });
    store::replace(db, &mut a).unwrap();
    a
}
fn profile(db: &Database, a: &AuthAccount) -> RegisteredProfile {
    profile::save_registered_profile(
        db,
        &Registry::builtins(),
        RegisteredProfile {
            editing: None,
            id: String::new(),
            tool: "codex".into(),
            name: a.label.clone(),
            version: 0,
            revision: String::new(),
            inherit_common: false,
            files: BTreeMap::from([("settings".into(), r#"model = "gpt-test""#.to_owned())]),
            suppressed: BTreeMap::new(),
            connection: None,
            native_credentials: BTreeMap::new(),
            authentication: ProfileAuthentication::OAuth {
                account_id: a.id.clone(),
            },
        },
        None,
    )
    .unwrap()
}
#[test]
fn portable_account_binding_keeps_oauth_without_machine_paths() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("app.db")).unwrap();
    let a = account(&db, temp.path(), "a");
    profile(&db, &a);
    let context = a.context.as_ref().unwrap();
    std::fs::write(context.root.join("auth.json"), r#"{"token":"kept-login"}"#).unwrap();
    let snapshot =
        crate::portable::collect_snapshot(&db, &Secrets::default(), &Registry::builtins()).unwrap();
    let text = serde_json::to_string(&snapshot).unwrap();
    let marker = temp.path().file_name().unwrap().to_string_lossy().into_owned();
    assert!(!text.contains("rebind_required"), "{text}");
    assert!(!text.contains(&marker), "{text}");
    assert!(!text.contains("kept-login"), "{text}");
    assert!(text.contains(&a.id));
    let account_entity = snapshot
        .entities
        .iter()
        .find(|entity| entity.key() == format!("account:{}", a.id))
        .unwrap();
    let crate::portable::PortablePayload::Account(exported) = &account_entity.payload else {
        panic!("account");
    };
    let exported_context = exported.account.context.as_ref().unwrap();
    assert!(exported_context.root.as_os_str().is_empty());
    assert!(exported_context.config_root.as_os_str().is_empty());
    assert!(exported_context.resource_root.as_os_str().is_empty());
    assert!(exported_context.history_roots.is_empty());
    assert!(exported_context.environment.is_empty());
    assert_eq!(exported.auth_files.len(), 1);
    assert_eq!(exported.auth_files[0].name, "auth.json");
    use base64::Engine;
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(&exported.auth_files[0].contents)
        .unwrap();
    assert_eq!(decoded, br#"{"token":"kept-login"}"#);
    let profile_entity = snapshot
        .entities
        .iter()
        .find(|entity| matches!(entity.payload, crate::portable::PortablePayload::Profile(_)))
        .unwrap();
    let crate::portable::PortablePayload::Profile(portable) = &profile_entity.payload else {
        unreachable!();
    };
    assert!(matches!(
        &portable.profile.authentication,
        ProfileAuthentication::OAuth { account_id } if account_id == &a.id
    ));
}
#[test]
fn spawn_rejects_logout_or_reauthentication_since_plan_before_terminal_side_effect() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("app.db")).unwrap();
    let mut a = account(&db, temp.path(), "a");
    let plan = crate::launch::LaunchPlan {
        resume_native_id: None,
        account_context: Some((a.id.clone(), a.context.clone().unwrap())),
        account_version: Some(a.version),
        tool_id: "codex".into(),
        project_id: None,
        mode: crate::adapters::LaunchMode::Normal,
        executable: PathBuf::from("never-launched"),
        cli_args: vec![],
        remote_spawn_cli_args: None,
        directory: temp.path().to_owned(),
        terminal: crate::launch::TerminalId::Auto,
        session_markers: &[],
        credential: None,
        remote_session_id: None,
        remote_end_args: None,
        environment: Vec::new(),
        user_environment: Vec::new(),
        user_environment_secret_keys: std::collections::BTreeSet::new(),
        env_summary: crate::launch::LaunchEnvSummary::default(),
        env_group_ids: Vec::new(),
        protocol: crate::acp::ProtocolPreference::V1Only,
        session_environment: crate::acp::SessionEnvironment::default(),
        remote_target: None,
        interaction: crate::launch::InteractionMode::Terminal,
        acp: None,
        initial_prompt: None,
        initial_attachments: Vec::new(),
    };
    let command = crate::launch::native_command(&plan).unwrap();
    assert!(command.contains("CODEX_HOME"));
    assert!(command.contains("OPENAI_API_KEY"));
    assert!(!command.contains("export HOME="));
    assert!(!command.contains("$env:HOME ="));
    a.state = AccountState::SignedOut;
    store::replace(&db, &mut a).unwrap();
    assert!(crate::launch::spawn(&db, plan)
        .unwrap_err()
        .contains("账号"));
}

