//! Per-connection version negotiation and the versioned wire boundary.
//!
//! Every case runs offline: the "agent" is the same scripted in-memory peer the
//! other ACP tests use. What is proved here is the contract the plan calls T1:
//! v1/v2 selection on one connection, a v1 retry only after a proved version
//! rejection, the gated session environment (directories, system prompt, MCP),
//! the versioned list/resume/close/delete calls and the v2 configuration
//! mapping — all against the official v2 field shapes pinned in
//! `tests/fixtures/acp/v2-baseline.json`.
use crate::acp::protocol::{EnvironmentSupport, SystemPromptSupport};
use super::*;

// These launch probes use the local filesystem convention. The wire-only
// fixture below still uses its explicit POSIX root on every platform.

fn fixture_binary(name: &str) -> String {
    if cfg!(windows) { format!(r"C:\tools\{name}-bin.exe") } else { format!("/usr/local/bin/{name}-bin") }
}

fn server(name: &str, transport: McpTransportKind, url: &str) -> McpServerSpec {
    McpServerSpec {
        name: name.into(),
        transport,
        command: if transport == McpTransportKind::Stdio { fixture_binary(name) } else { String::new() },
        args: Vec::new(),
        environment: Default::default(),
        url: url.into(),
        headers: Default::default(),
    }
}

#[test]
fn a_restore_record_keeps_the_version_and_environment_but_never_mcp_values() {
    let secret_environment = SessionEnvironment {
        additional_directories: vec!["/work/docs".into()],
        system_prompt: Some(SystemPromptSpec { text: "只用中文".into(), mode: SystemPromptMode::Append }),
        mcp_servers: vec![McpServerSpec {
            name: "docs".into(),
            transport: McpTransportKind::Http,
            command: String::new(),
            args: Vec::new(),
            environment: Default::default(),
            url: "https://example.test/mcp".into(),
            headers: [("Authorization".to_string(), "Bearer super-secret-token".to_string())].into_iter().collect(),
        }],
        initial_settings: Vec::new(),
    };
    let planned = plan(InteractionMode::Acp, ProtocolPreference::Auto, secret_environment);
    let saved = crate::workbench_restore::from_plan(&planned).expect("工作台对话必须有恢复记录");
    assert_eq!(saved.protocol, ProtocolPreference::Auto);
    assert_eq!(saved.additional_directories, vec!["/work/docs".to_owned()]);
    assert_eq!(saved.mcp_servers.len(), 1);
    assert!(saved.mcp_servers[0].credentials_omitted, "带认证头的服务必须标记凭据未保存");
    let record = serde_json::to_string(&saved).unwrap();
    assert!(!record.contains("super-secret-token"), "MCP 认证头不得进入恢复记录：{record}");
    assert!(!record.contains("Authorization"), "键名也不保留：{record}");
    // The restored attempt gets the server back without any value.
    let spec = saved.mcp_servers[0].to_spec();
    assert!(spec.headers.is_empty() && spec.environment.is_empty());
    assert_eq!(spec.url, "https://example.test/mcp");

    // A record written before these fields reads as the historical launch.
    let legacy: crate::workbench_restore::SavedSession = serde_json::from_value(json!({
        "id": "old", "toolId": "fixture-agent", "projectId": null, "directory": "/work",
        "mode": "normal", "interaction": "acp", "startedAt": 1, "stoppedAt": null,
        "nativeId": "native-old", "accountId": null, "contextId": null,
    }))
    .unwrap();
    assert_eq!(legacy.protocol, ProtocolPreference::V1Only);
    assert!(legacy.additional_directories.is_empty() && legacy.system_prompt.is_none() && legacy.mcp_servers.is_empty());
}

#[test]
fn the_wire_matches_the_official_v2_baseline_fixture() {
    let fixture: Value = serde_json::from_str(include_str!("../fixtures/acp/v2-baseline.json"))
        .expect("v2 基线夹具必须是 JSON");
    // The package version travels with the client identity; the fixture keeps a
    // placeholder so a release bump is not a wire change.
    let mut initialize = fixture["initialize"].clone();
    initialize["info"]["version"] = json!(env!("CARGO_PKG_VERSION"));
    assert_eq!(protocol::v2::initialize(), initialize);

    // The official initialize answer maps onto the shared descriptor and support.
    let (agent, support) = protocol::v2::agent_descriptor(&fixture["initializeResult"]);
    assert_eq!(agent.agent_info.as_ref().unwrap().name, "fixture-v2");
    assert!(agent.prompt_capabilities.image && agent.prompt_capabilities.embedded_context && !agent.prompt_capabilities.audio);
    assert!(agent.session_capabilities.delete);
    assert_eq!(agent.auth_methods[0].id, "login", "v2 的 methodId 是回传的登录标识");
    assert!(support.additional_directories && support.mcp_stdio && support.mcp_http);
    assert_eq!(support.system_prompt, SystemPromptSupport::AppendAndOverride);

    // Every declared part is encoded exactly as the fixture says.
    let environment = SessionEnvironment {
        additional_directories: vec!["/work/docs".into()],
        system_prompt: Some(SystemPromptSpec { text: "只用中文回答".into(), mode: SystemPromptMode::Append }),
        mcp_servers: vec![
            McpServerSpec {
                name: "files".into(),
                transport: McpTransportKind::Stdio,
                command: "/usr/local/bin/mcp-files".into(),
                args: vec!["--root".into(), "/work".into()],
                environment: Default::default(),
                url: String::new(),
                headers: Default::default(),
            },
            McpServerSpec {
                name: "search".into(),
                transport: McpTransportKind::Http,
                command: String::new(),
                args: Vec::new(),
                environment: Default::default(),
                url: "https://example.test/mcp".into(),
                headers: Default::default(),
            },
        ],
        initial_settings: Vec::new(),
    };
    let plan = protocol::plan_environment(&environment, WireVersion::V2, std::path::Path::new("/work"), support);
    assert!(!plan.failed() && plan.skipped.is_empty(), "{:?} {:?}", plan.blocking, plan.skipped);
    assert_eq!(protocol::v2::session_new("/work", &plan.wire), fixture["sessionNew"]);

    let empty = protocol::WireEnvironment::default();
    assert_eq!(protocol::v2::session_resume("native-1", "/work", &empty, true), fixture["sessionResume"]);
    assert!(
        protocol::v2::session_resume("native-1", "/work", &empty, false).get("replayFrom").is_none(),
        "省略 replayFrom 表示不回放"
    );

    // v1 still encodes the SSE transport and no explicit stdio type.
    let legacy = SessionEnvironment {
        additional_directories: vec!["/work/docs".into()],
        system_prompt: None,
        mcp_servers: vec![server("legacy", McpTransportKind::Sse, "https://example.test/sse")],
        initial_settings: Vec::new(),
    };
    let plan = protocol::plan_environment(&legacy, WireVersion::V1, std::path::Path::new("/work"), EnvironmentSupport::v1());
    assert_eq!(protocol::v1::session_new("/work", &plan.wire), fixture["v1SessionNew"]);

    // A select configuration asks with type "id"; grouping lives inside options.
    assert_eq!(
        protocol::v2::set_config("native-1", "model", "select", &json!("m2")),
        fixture["setConfig"]
    );
    let (options, diagnostics) = protocol::v2::config_options(&json!([fixture["v2ConfigOption"].clone()]));
    assert!(diagnostics.is_empty());
    let groups: Vec<&str> = options[0].options.iter().filter_map(|choice| choice.group.as_deref()).collect();
    assert_eq!(groups, ["Anthropic", "OpenAI"]);
}

use crate::adapters::{AcpCommand, LaunchMode};
use crate::launch::{InteractionMode, LaunchPlan};
use std::path::PathBuf;

fn plan(interaction: InteractionMode, protocol: ProtocolPreference, environment: SessionEnvironment) -> LaunchPlan {
    LaunchPlan {
        resume_native_id: None,
        interaction,
        acp: Some(AcpCommand {
            program: PathBuf::from("fixture-agent"),
            args: vec!["serve".into()],
            environment: Vec::new(),
            remove_environment: Vec::new(),
            origin: "bridge",
            yolo: None,
            yolo_mode: None,
        }),
        initial_prompt: None,
        initial_attachments: Vec::new(),
        account_version: None,
        account_context: None,
        tool_id: "fixture-agent".into(),
        project_id: None,
        mode: LaunchMode::Normal,
        executable: PathBuf::from("fixture-agent"),
        cli_args: Vec::new(),
        remote_spawn_cli_args: None,
        directory: std::env::temp_dir(),
        terminal: crate::launch::TerminalId::Workbench,
        session_markers: &[],
        credential: None,
        remote_session_id: None,
        remote_end_args: None,
        environment: Vec::new(),
        user_environment: Vec::new(),
        user_environment_secret_keys: std::collections::BTreeSet::new(),
        env_summary: crate::launch::LaunchEnvSummary::default(),
        env_group_ids: Vec::new(),
        protocol,
        session_environment: environment,
        remote_target: None,
    }
}
