use super::*;
use crate::adapters::{
    configuration::{ConfigurationAction, EditingState},
    Registry,
};
use crate::native::adapter::version_from_output;
use std::fs;

#[test]
fn native_binary_resume_and_prompt_use_the_verified_subcommands() {
    assert_eq!(
        version_from_output(&Goose, Path::new("goose.exe"), " 1.64.0\n").as_deref(),
        Some("1.64.0")
    );
    assert!(version_from_output(&Goose, Path::new("other.exe"), "1.64.0").is_none());
    assert!(!Goose.node_required_when_missing());
    assert!(Goose.npm_install_command().is_none());
    assert_eq!(Goose.login_args().unwrap(), ["configure"]);
    let mut args = Goose
        .launch_args(Some("session"), LaunchMode::Normal)
        .unwrap();
    assert_eq!(args, ["session", "--resume", "--session-id", "session"]);
    Goose.append_initial_prompt(&mut args, "--literal");
    assert_eq!(
        args,
        [
            "run",
            "--resume",
            "--session-id",
            "session",
            "--interactive",
            "--text=--literal"
        ]
    );
    let acp = Registry::builtins().get("goose").unwrap().acp();
    assert_eq!((acp.state, acp.evidence), ("unverified", "handshake"));
    assert!(Goose.history_resume_version_supported("1.65.2"));
    assert!(!Goose.history_resume_version_supported("2.0.0"));
}
#[test]
fn provider_observation_does_not_adopt_or_report_valid_credentials() {
    let home = tempfile::tempdir().unwrap();
    let port = Goose.accounts().unwrap();
    assert!(Goose.descriptor().management.accounts);
    let context = port
        .native_context(home.path(), &Default::default())
        .unwrap()
        .unwrap();
    assert_eq!(
        port.discover(None, &context).unwrap()[0].state,
        crate::accounts::AccountState::SignedOut
    );
    fs::create_dir_all(&context.root).unwrap();
    fs::write(&context.auth_files[0], "active_provider: a\nproviders:\n  a:\n    configured: false\n    key: CANARY\n  b:\n    model: other\n    configured: true\n").unwrap();
    let rows = port.discover(None, &context).unwrap();
    assert_eq!(rows.len(), 2);
    assert!(rows
        .iter()
        .all(|v| v.identity.is_none() && v.managed_account_id.is_none()));
    assert!(!serde_json::to_string(&rows).unwrap().contains("CANARY"));
    assert!(rows[0].detail.as_deref().unwrap().contains("尚未配置"));
}
#[test]
fn model_targets_only_active_provider_and_legacy_settings_remain_legacy() {
    let port = Goose.configuration().unwrap();
    let mut state = EditingState::default();
    let mut docs = std::collections::BTreeMap::from([(
        "settings".into(),
        json!({"active_provider":"a","providers":{"a":{"configured":true},"b":{"model":"other"}},"GOOSE_MODEL":"legacy"}),
    )]);
    let mut action = ConfigurationAction {
        version: 1,
        target: json!("settings"),
        operation: "set".into(),
        field: Some("model".into()),
        value: Some(json!("new")),
    };
    assert!(settings::model(&docs["settings"]).is_none());
    port.edit(&mut docs, &mut state, &action).unwrap();
    assert_eq!(settings::model(&docs["settings"]), Some("new"));
    assert_eq!(docs["settings"]["providers"]["b"]["model"], "other");
    assert_eq!(docs["settings"]["GOOSE_MODEL"], "legacy");
    docs.insert(
        "settings".into(),
        json!({"GOOSE_PROVIDER":"old","GOOSE_MODEL":"previous"}),
    );
    port.edit(&mut docs, &mut state, &action).unwrap();
    assert_eq!(
        docs["settings"],
        json!({"GOOSE_PROVIDER":"old","GOOSE_MODEL":"new"})
    );
    docs.insert("settings".into(), json!({}));
    assert!(port.edit(&mut docs, &mut state, &action).is_err());
    action.field = Some("provider".into());
    assert!(port.edit(&mut docs, &mut state, &action).is_err());
}
#[test]
fn history_respects_visibility_and_ledger_replaces_aggregate() {
    let home = tempfile::tempdir().unwrap();
    let path = root(home.path(), true).join("sessions/sessions.db");
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let db = rusqlite::Connection::open(&path).unwrap();
    db.execute_batch(include_str!(
        "../../../../tests/fixtures/goose/sessions.sql"
    ))
    .unwrap();
    let sources = Goose.history_sources(home.path()).unwrap();
    assert_eq!(sources.len(), 1);
    let parsed = Goose.parse_history(&sources[0]).unwrap();
    assert_eq!(parsed.messages.len(), 2);
    assert_eq!(parsed.messages[1].text, "Done");
    assert_eq!(parsed.model.as_deref(), Some("model-a"));
    assert_eq!(parsed.usage.len(), 1);
    assert_eq!(parsed.usage[0].request_count, Some(1));
    assert_eq!(parsed.usage[0].native_cost_usd, Some(0.2));
    assert!(Goose
        .parse_history_controlled(&sources[0], &|| true)
        .is_err());
    db.execute_batch("DROP TABLE usage_ledger;").unwrap();
    let fallback = Goose.parse_history(&sources[0]).unwrap();
    assert_eq!(fallback.usage.len(), 1);
    assert_eq!(fallback.usage[0].request_count, None);
}
#[test]
fn builtin_extensions_are_invisible_and_cannot_be_replaced() {
    let mcp = Goose
        .mcp_location(Scope::Global, Path::new("/isolated"), None)
        .unwrap();
    let data =
        json!({"extensions":{"core":{"type":"builtin"},"custom":{"type":"stdio","cmd":"test"}}});
    let entries = Goose.mcp_entries(&data, &mcp).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(Goose.mcp_entry_view(&entries["custom"])["command"], "test");
    assert!(Goose.mcp_change(&data, &mcp, "core", None).is_err());
}

#[test]
fn extensions_mask_envs_and_keep_native_secrets_through_disable_and_enable() {
    let raw = json!({"extensions":{"test":{"envs":{"SAMPLE_API_KEY":"CANARY"}}}});
    assert!(Goose.validate_draft("settings", &raw).is_err());
    assert!(Goose
        .validate_draft("settings", &json!({"SAMPLE_API_KEY":"${SAMPLE_API_KEY}"}))
        .is_ok());
    let definition: McpDefinition = serde_json::from_value(json!({
        "id":"sample","name":"example","transport":"stdio","command":"test","args":[],"url":"","env":{},"headers":{},"version":1
    }))
    .unwrap();
    let old = json!({"type":"stdio","cmd":"demo","envs":{"API_KEY":"CANARY"},"custom":true});
    let disabled = Goose
        .mcp_document(&definition, false, Some(&old))
        .unwrap()
        .unwrap();
    assert_eq!(disabled["enabled"], false);
    assert_eq!(disabled["envs"]["API_KEY"], "CANARY");
    assert_eq!(disabled["custom"], true);
    assert!(!mcp::redact_mcp_value(&disabled)
        .to_string()
        .contains("CANARY"));
    let enabled = Goose
        .mcp_document(&definition, true, Some(&disabled))
        .unwrap()
        .unwrap();
    assert_eq!(enabled["envs"]["API_KEY"], "CANARY");
    let retained = json!({"env":{"API_KEY":"CANARY"}});
    let restored = Goose
        .mcp_document(&definition, true, Some(&retained))
        .unwrap()
        .unwrap();
    assert_eq!(restored["envs"]["API_KEY"], "CANARY");
}

#[test]
fn memory_and_plugins_expose_only_verified_storage_and_commands() {
    let home = tempfile::tempdir().unwrap();
    let memory = Goose.memory().unwrap();
    let dir = memory
        .directory(Scope::Project, home.path(), Some(home.path()))
        .unwrap();
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("sample.txt"), "# test\nExample\n\n").unwrap();
    fs::write(dir.join("other.md"), "ignored").unwrap();
    let layout = memory.layout().unwrap();
    assert_eq!(layout.entries(&dir).unwrap().len(), 1);
    assert!(layout.entry_path(&dir, "../bad").is_err());
    let plugins = Goose.plugins().unwrap();
    let root = agents_home(home.path()).join("plugins/test");
    fs::create_dir_all(&root).unwrap();
    fs::write(
        root.join("plugin.json"),
        r#"{"name":"test","version":"1.0.0"}"#,
    )
    .unwrap();
    let target = crate::resources::plugins::PluginTarget {
        tool_id: "goose".into(),
        scope: Scope::Global,
        project_path: None,
        context_id: None,
    };
    assert!(plugins.discover(home.path(), &target, &root).unwrap()[0].read_only);
    fs::write(root.join(".goose-plugin-install.json"), "{}").unwrap();
    assert!(!plugins.discover(home.path(), &target, &root).unwrap()[0].read_only);
    assert!(plugins
        .command_args("install", "https://example.org/example.git", false)
        .is_ok());
    assert!(plugins
        .command_args("install", "https://secret@example.org/example.git", false)
        .is_err());
    assert!(plugins.command_args("update", "--verbose", false).is_err());
    assert_eq!(
        Goose.remote_native_anchor_for(crate::adapters::RemoteOs::Windows),
        crate::adapters::RemotePathAnchor::AppData
    );
    assert_eq!(
        Goose.remote_resource_layout().skill_root,
        Some(".agents/skills")
    );
}
