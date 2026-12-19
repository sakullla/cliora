use super::*;
use crate::adapters::{
    configuration::{ConfigurationAction, EditingState},
    remote_version_from_output, Registry, RemoteOs,
};
use crate::native::adapter::version_from_output;
use std::fs;

#[test]
fn rejects_windows_placeholder_and_preserves_native_banner_version() {
    let path = Path::new("copilot.exe");
    let stub = "GitHub Copilot CLI was not found. Run copilot in a terminal to install it, or see https://github.com/github/copilot-cli 1.0.129";
    assert!(version_from_output(&Copilot, path, stub).is_none());
    let banner = "GitHub Copilot CLI 1.0.129.\nRun 'copilot update' to check for updates.";
    assert_eq!(
        version_from_output(&Copilot, path, banner).as_deref(),
        Some("1.0.129")
    );
    assert_eq!(
        remote_version_from_output(&Copilot, RemoteOs::Windows, "C:/bin/copilot.exe", banner)
            .as_deref(),
        Some("1.0.129")
    );
    assert!(version_from_output(&Copilot, Path::new("other.exe"), banner).is_none());
    assert_eq!(Copilot.login_args().unwrap(), ["login"]);
    assert_eq!(
        Copilot
            .launch_args(Some("abc"), LaunchMode::Normal)
            .unwrap(),
        ["--resume=abc"]
    );
    assert_eq!(
        Copilot.initial_prompt_args("--example"),
        ["--interactive=--example"]
    );
    let acp = Registry::builtins().get("copilot").unwrap().acp();
    assert_eq!((acp.state, acp.evidence), ("unverified", "handshake"));
    assert!(Copilot
        .project_model_args_for_version(Some("1.1.0"), Some("model"))
        .is_ok());
    assert!(Copilot
        .project_model_args_for_version(Some("2.0.0"), Some("model"))
        .is_err());
}
#[test]
fn native_accounts_are_distinct_read_only_and_never_include_credentials() {
    let home = tempfile::tempdir().unwrap();
    let port = Copilot.accounts().unwrap();
    assert!(Copilot.descriptor().management.accounts);
    let context = port
        .native_context(home.path(), &Default::default())
        .unwrap()
        .unwrap();
    assert!(port.discover(None, &context).unwrap().is_empty());
    fs::create_dir_all(&context.root).unwrap();
    let state = r#"// auto managed
{"lastLoggedInUser":{"host":"github.com","login":"first"},"loggedInUsers":[{"host":"github.com","login":"first"},{"host":"github.com","login":"second"},{"host":"github.com","login":"not valid"}],"token":"CANARY"}"#;
    fs::write(&context.auth_files[0], state).unwrap();
    let rows = port.discover(None, &context).unwrap();
    assert_eq!(rows.len(), 2);
    assert!(!serde_json::to_string(&rows).unwrap().contains("CANARY"));
    assert!(rows.iter().all(|v| v.managed_account_id.is_none()));
    assert!(!port.capability().import_native && !port.capability().managed_login);
    let files = Copilot.native_files(Scope::Global, home.path(), None, true);
    assert_eq!(files.len(), 1);
    assert!(files[0].path.ends_with("settings.json"));
    assert_eq!(fs::read_to_string(&context.auth_files[0]).unwrap(), state);
}
#[test]
fn typed_settings_preserve_unknown_fields_and_reject_credential_writes() {
    let port = Copilot.configuration().unwrap();
    let mut state = EditingState::default();
    let mut docs = std::collections::BTreeMap::from([("settings".into(), json!({"other":42}))]);
    let mut action = ConfigurationAction {
        version: 1,
        target: json!("settings"),
        operation: "set".into(),
        field: Some("notifications".into()),
        value: Some(json!(true)),
    };
    port.edit(&mut docs, &mut state, &action).unwrap();
    assert_eq!(docs["settings"], json!({"notifications":true,"other":42}));
    action.field = Some("apiKey".into());
    assert!(port.edit(&mut docs, &mut state, &action).is_err());
}
#[test]
fn history_indexes_only_conversation_and_reported_usage() {
    let home = tempfile::tempdir().unwrap();
    let dir = root(home.path()).join("session-state/fixture-copilot");
    fs::create_dir_all(&dir).unwrap();
    fs::write(
        dir.join("events.jsonl"),
        include_str!("../../../../tests/fixtures/copilot/events.jsonl"),
    )
    .unwrap();
    let sources = Copilot.history_sources(home.path()).unwrap();
    assert_eq!(sources.len(), 1);
    let parsed = Copilot.parse_history(&sources[0]).unwrap();
    assert_eq!(parsed.messages.len(), 2);
    assert_eq!(parsed.messages[1].text, "Done");
    assert_eq!(parsed.model.as_deref(), Some("model-b"));
    assert_eq!(parsed.usage.len(), 1);
    assert_eq!(parsed.usage[0].input, Some(100));
    assert!(Copilot
        .parse_history_controlled(&sources[0], &|| true)
        .is_err());
}

#[test]
fn copilot_plugins_agents_skills_and_remote_history_have_independent_sources() {
    let target = crate::resources::plugins::PluginTarget {
        tool_id: "copilot".into(),
        scope: Scope::Global,
        project_path: None,
        context_id: None,
    };
    let plugins = Copilot.plugins().unwrap();
    let entries = plugins.parse_list(&json!([{"name":"core","enabled":true,"source":"builtin"},{"name":"example","source":"marketplace","enabled":true}]), &target).unwrap();
    assert!(entries[0].read_only);
    assert!(!entries[1].read_only);
    assert_eq!(
        plugins.command_args("update", "example", false).unwrap(),
        ["plugin", "update", "example"]
    );
    assert!(plugins.command_args("install", "--option", false).is_err());
    assert_eq!(
        Copilot.remote_resource_layout().skill_root,
        Some(".copilot/skills")
    );
    assert_eq!(
        Copilot.remote_history_layout().unwrap().sessions,
        &["events.jsonl"]
    );
    assert!(Copilot
        .agents()
        .unwrap()
        .writable_definition(Path::new("/fixture"), "agent")
        .unwrap()
        .ends_with("agents/agent.agent.md"));
}
