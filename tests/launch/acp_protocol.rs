//! Per-connection version negotiation and the versioned wire boundary.
//!
//! Every case runs offline: the "agent" is the same scripted in-memory peer the
//! other ACP tests use. What is proved here is the contract the plan calls T1:
//! v1/v2 selection on one connection, a v1 retry only after a proved version
//! rejection, the gated session environment (directories, system prompt, MCP),
//! the versioned list/resume/close/delete calls and the v2 configuration
//! mapping — all against the official v2 field shapes pinned in
//! `tests/fixtures/acp/v2-baseline.json`.
use super::tests::{messages, pair, published_snapshot_in, snapshot_of, spec, temp_dir, wait_for, Agent};
use crate::acp::protocol::{EnvironmentSupport, SystemPromptSupport};
use super::*;
use std::time::Duration;

fn reply(agent: &Agent, frame: &Value, result: Value) {
    agent.send(json!({ "jsonrpc": "2.0", "id": frame["id"], "result": result }));
}

fn refuse(agent: &Agent, frame: &Value, code: i64, message: &str, data: Value) {
    agent.send(json!({ "jsonrpc": "2.0", "id": frame["id"], "error": { "code": code, "message": message, "data": data } }));
}

/// One `session/update` notification for the given session.
fn update(agent: &Agent, session: &str, update: Value) {
    agent.send(json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": { "sessionId": session, "update": update },
    }));
}

/// Every v2 capability the session environment can be gated on.
fn full_v2_capabilities() -> Value {
    json!({
        "session": {
            "prompt": { "image": {} },
            "delete": {},
            "additionalDirectories": {},
            "mcp": { "stdio": {}, "http": {} },
            "systemPrompt": { "mode": { "override": {} } },
        },
    })
}

/// Answer initialize with the v2 shape.
fn initialize_v2(agent: &mut Agent, capabilities: Value) -> Value {
    let frame = agent.next_line();
    assert_eq!(frame["method"], "initialize");
    reply(
        agent,
        &frame,
        json!({
            "protocolVersion": 2,
            "info": { "name": "fixture-v2", "title": "Fixture v2", "version": "2.0.0" },
            "capabilities": capabilities,
        }),
    );
    frame
}

fn initialize_v1(agent: &mut Agent, capabilities: Value) -> Value {
    let frame = agent.next_line();
    assert_eq!(frame["method"], "initialize");
    reply(agent, &frame, json!({ "protocolVersion": 1, "agentCapabilities": capabilities }));
    frame
}

fn create(agent: &mut Agent, native: &str, result: Value) -> Value {
    let frame = agent.next_line();
    assert_eq!(frame["method"], "session/new", "{frame}");
    let mut result = result;
    result["sessionId"] = json!(native);
    reply(agent, &frame, result);
    frame
}

/// Every frame the host still writes until it closes the connection.
fn drain(agent: &mut Agent) -> Vec<Value> {
    while let Ok(chunk) = agent.inbox.recv() {
        agent.buffer.extend_from_slice(&chunk);
    }
    let text = String::from_utf8(std::mem::take(&mut agent.buffer)).unwrap();
    text.lines().filter(|line| !line.trim().is_empty()).map(|line| serde_json::from_str(line).unwrap()).collect()
}

// These launch probes use the local filesystem convention. The wire-only
// fixture below still uses its explicit POSIX root on every platform.
fn fixture_docs() -> &'static str {
    if cfg!(windows) { r"C:\work\docs" } else { "/work/docs" }
}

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

fn environment() -> SessionEnvironment {
    SessionEnvironment {
        additional_directories: vec![fixture_docs().into()],
        system_prompt: Some(SystemPromptSpec { text: "只用中文回答".into(), mode: SystemPromptMode::Append }),
        mcp_servers: vec![
            server("files", McpTransportKind::Stdio, ""),
            server("search", McpTransportKind::Http, "https://example.test/mcp"),
        ],
        initial_settings: Vec::new(),
    }
}

fn skipped_codes(snapshot: &AcpSessionSnapshot) -> Vec<&'static str> {
    snapshot
        .timeline
        .iter()
        .filter_map(|item| match item {
            AcpTimelineItem::Notice(notice) => Some(notice.code),
            _ => None,
        })
        .collect()
}

#[test]
fn an_auto_launch_speaks_v2_and_sends_only_declared_environment_parts() {
    let directory = temp_dir();
    let mut start = spec(directory.path());
    start.protocol = ProtocolPreference::Auto;
    start.session_environment = environment();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        let initialize = initialize_v2(&mut agent, full_v2_capabilities());
        let session = create(
            &mut agent,
            "v2-1",
            json!({
                "configOptions": [
                    { "configId": "model", "type": "select", "name": "模型",
                      "currentValue": "m1", "options": [{ "value": "m1", "name": "模型一" }] },
                    { "configId": "slider", "type": "range", "name": "温度", "currentValue": 1 },
                ],
                "availableCommands": [{ "name": "review", "description": "审查" }],
            }),
        );
        let prompt = agent.next_line();
        assert_eq!(prompt["method"], "session/prompt");
        // v2: the answer confirms insertion; the turn ends with the agent's own
        // idle state (R4).
        reply(&agent, &prompt, json!({ "messageId": "u-1" }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
        let prompt = agent.next_line();
        assert_eq!(prompt["method"], "session/prompt");
        let cancel = agent.next_line();
        assert_eq!(cancel["method"], "session/cancel");
        reply(&agent, &prompt, json!({ "messageId": "u-2" }));
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "cancelled", "stopReason": "cancelled" }));
        let close = agent.next_line();
        assert_eq!(close["method"], "session/close");
        agent.stay_connected();
        (initialize, session)
    });

    let snapshot = open(start, io).unwrap();
    assert_eq!((snapshot.connection.requested, snapshot.connection.version), (2, 2));
    assert!(snapshot.connection.downgrade.is_none());
    assert!(snapshot.agent.session_capabilities.delete);
    assert!(!snapshot.agent.load_session);
    assert_eq!(snapshot.config.options.len(), 1);
    assert_eq!(snapshot.config.options[0].id, "model");
    assert!(snapshot.diagnostics.iter().any(|line| line.contains("slider")), "{:?}", snapshot.diagnostics);
    assert!(!skipped_codes(&snapshot).contains(&"environment_not_applied"));

    prompt(&snapshot.id, "你好").unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    prompt(&snapshot.id, "再等等").unwrap();
    wait_for(|| (snapshot_of(&snapshot.id).state == "running").then_some(()), "运行中的轮次");
    cancel(&snapshot.id).unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    close(&snapshot.id).unwrap();
    let (initialize, session) = worker.join().unwrap();

    assert_eq!(initialize["params"]["protocolVersion"], 2);
    assert_eq!(initialize["params"]["info"]["name"], "Cliora");
    let declared = &initialize["params"]["capabilities"];
    assert_eq!(declared["elicitation"], json!({ "form": {}, "url": {} }));
    assert_eq!(declared["auth"], json!({ "terminal": {} }), "客户端声明可驱动终端登录");
    assert!(declared.get("subagents").is_none(), "v2 没有独立 subagents 能力");
    assert!(declared.get("fs").is_none(), "v2 不发布客户端文件能力：{declared}");
    assert!(declared.get("terminal").is_none(), "v2 不发布客户端终端能力：{declared}");

    let params = &session["params"];
    assert_eq!(params["additionalDirectories"], json!([fixture_docs()]));
    assert_eq!(
        params["systemPrompt"],
        json!({ "mode": "append", "content": [{ "type": "text", "text": "只用中文回答" }] }),
        "官方 v2 systemPrompt：mode + 非空 content"
    );
    assert_eq!(params["mcpServers"][0]["type"], "stdio");
    assert_eq!(params["mcpServers"][0]["command"], fixture_binary("files"));
    assert_eq!(params["mcpServers"][0]["env"], json!([]));
    assert_eq!(params["mcpServers"][1]["type"], "http");
    assert_eq!(params["mcpServers"][1]["headers"], json!([]));
    assert!(params.get("replayFrom").is_none(), "新会话不请求回放");
}

#[test]
fn an_agent_that_answers_v1_to_the_auto_attempt_keeps_the_same_connection() {
    let directory = temp_dir();
    let mut start = spec(directory.path());
    start.protocol = ProtocolPreference::Auto;
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        let initialize = agent.next_line();
        assert_eq!(initialize["params"]["protocolVersion"], 2);
        reply(&agent, &initialize, json!({ "protocolVersion": 1, "agentCapabilities": { "loadSession": false } }));
        let session = create(&mut agent, "v1-1", json!({}));
        agent.stay_connected();
        session
    });
    let snapshot = open(start, io).unwrap();
    assert_eq!(snapshot.connection.version, 1);
    assert!(snapshot.connection.downgrade.is_none(), "同一连接回到 v1 不是降级重连");
    close(&snapshot.id).unwrap();
    let session = worker.join().unwrap();
    assert!(session["params"].get("systemPrompt").is_none(), "v1 没有标准系统提示通道");
}

#[test]
fn a_proved_version_rejection_retries_v1_once_on_a_fresh_transport() {
    let directory = temp_dir();
    let mut start = spec(directory.path());
    start.protocol = ProtocolPreference::Auto;
    let (first, mut first_agent) = pair();
    let (second, mut second_agent) = pair();
    let first_worker = std::thread::spawn(move || {
        let initialize = first_agent.next_line();
        refuse(
            &first_agent,
            &initialize,
            protocol::VERSION_REJECTED_CODE,
            "unsupported protocol version",
            json!({ "requested": 2, "supported": [1] }),
        );
        drain(&mut first_agent)
    });
    let second_worker = std::thread::spawn(move || {
        let initialize = initialize_v1(&mut second_agent, json!({ "sessionCapabilities": { "close": {} } }));
        create(&mut second_agent, "v1-after-retry", json!({}));
        let close = second_agent.next_line();
        reply(&second_agent, &close, json!({}));
        second_agent.stay_connected();
        initialize
    });
    let mut transports: Vec<Option<AcpIo>> = vec![Some(first), Some(second)];
    let mut generations = Vec::new();
    let snapshot = open_negotiating_with(start, |generation| {
        generations.push(generation);
        transports.remove(0).ok_or_else(|| "没有第二个 transport".to_string())
    })
    .unwrap();
    assert_eq!(generations, vec![1, 2], "重试必须使用新的 transport");
    assert_eq!(snapshot.connection.version, 1);
    assert_eq!(snapshot.connection.generation, 2);
    let downgrade = snapshot.connection.downgrade.as_ref().expect("降级原因必须记录");
    assert_eq!(downgrade.code, Some(protocol::VERSION_REJECTED_CODE));
    assert_eq!(downgrade.supported, vec![1]);
    assert!(snapshot.diagnostics.iter().any(|line| line.contains("被拒绝") && line.contains("版本 1")));
    close(&snapshot.id).unwrap();
    let rejected = first_worker.join().unwrap();
    assert!(rejected.iter().all(|frame| frame["method"] != "session/new"), "被拒绝的连接不得创建会话：{rejected:?}");
    let initialize = second_worker.join().unwrap();
    assert_eq!(initialize["params"]["protocolVersion"], 1);
}

#[test]
fn authentication_and_business_errors_never_retry() {
    for (code, message) in [(-32000, "Authentication required"), (-32603, "internal error"), (-32602, "invalid prompt")] {
        let directory = temp_dir();
        let mut start = spec(directory.path());
        start.protocol = ProtocolPreference::Auto;
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            let initialize = agent.next_line();
            assert_eq!(initialize["method"], "initialize");
            agent.send(json!({ "jsonrpc": "2.0", "id": initialize["id"], "error": { "code": code, "message": message } }));
            drain(&mut agent)
        });
        let mut slot = Some(io);
        let mut generations = Vec::new();
        let error = open_negotiating_with(start, |generation| {
            generations.push(generation);
            slot.take().ok_or_else(|| "错误不得重连".to_string())
        })
        .expect_err("认证与业务错误不能建立会话");
        assert!(error.contains(message), "{error}");
        let frames = worker.join().unwrap();
        assert!(frames.iter().all(|frame| frame["method"] != "initialize"), "错误不得重发 initialize：{frames:?}");
        assert_eq!(generations.len(), 1, "只有版本拒绝才重试");
    }
}

#[test]
fn no_common_version_states_both_sides_and_creates_nothing() {
    let directory = temp_dir();
    let mut start = spec(directory.path());
    start.protocol = ProtocolPreference::Auto;
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        let initialize = agent.next_line();
        reply(&agent, &initialize, json!({ "protocolVersion": 3, "capabilities": {} }));
        drain(&mut agent)
    });
    let error = open(start, io).expect_err("没有共同版本时必须失败");
    assert!(error.contains("请求的版本 2") && error.contains("支持的版本 3"), "{error}");
    let frames = worker.join().unwrap();
    assert!(frames.iter().all(|frame| frame["method"] != "session/new"), "{frames:?}");
}

#[test]
fn a_v2_resume_asks_for_the_whole_replay_and_never_session_load() {
    let directory = temp_dir();
    let mut start = spec(directory.path());
    start.protocol = ProtocolPreference::Auto;
    start.resume_native_id = Some("native-v2".into());
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize_v2(&mut agent, full_v2_capabilities());
        let resume = agent.next_line();
        assert_eq!(resume["method"], "session/resume");
        reply(&agent, &resume, json!({}));
        let _close = agent.next_line();
        agent.stay_connected();
        resume
    });
    let snapshot = open(start, io).unwrap();
    assert_eq!(snapshot.resume, "resumed");
    assert_eq!(snapshot.native_session_id.as_deref(), Some("native-v2"));
    close(&snapshot.id).unwrap();
    let resume = worker.join().unwrap();
    assert_eq!(resume["params"]["sessionId"], "native-v2");
    assert_eq!(resume["params"]["replayFrom"], json!({ "type": "start" }), "显式恢复请求整段回放");
}

#[test]
fn an_occupied_v2_session_can_be_retried_without_publishing_a_failed_tab() {
    let directory = temp_dir();
    let mut start = spec(directory.path());
    start.protocol = ProtocolPreference::Auto;
    start.resume_native_id = Some("native-occupied".into());
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize_v2(&mut agent, full_v2_capabilities());
        let resume = agent.next_line();
        assert_eq!(resume["method"], "session/resume");
        refuse(&agent, &resume, -32602, "Invalid request: This Codex session is in use by another Codex client", Value::Null);
        drain(&mut agent)
    });
    let error = open(start.clone(), io).expect_err("恢复失败不能自动新建");
    assert!(error.contains("另一个客户端占用") && error.contains("重试恢复"), "{error}");
    let frames = worker.join().unwrap();
    assert!(frames.iter().all(|frame| frame["method"] != "session/new"), "{frames:?}");
    assert!(frames.iter().all(|frame| frame["method"] != "session/load"), "v2 不发送 session/load：{frames:?}");
    assert!(!published_snapshot_in(directory.path()), "未注册的失败尝试不能在工作台创建标签");

    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize_v2(&mut agent, full_v2_capabilities());
        let resume = agent.next_line();
        assert_eq!(resume["method"], "session/resume");
        assert_eq!(resume["params"]["sessionId"], "native-occupied");
        reply(&agent, &resume, json!({}));
        let close = agent.next_line();
        assert_eq!(close["method"], "session/close");
        reply(&agent, &close, json!({}));
    });
    let snapshot = open(start, io).unwrap();
    assert_eq!(snapshot.resume, "resumed");
    assert!(published_snapshot_in(directory.path()));
    close(&snapshot.id).unwrap();
    assert!(super::lookup(&snapshot.id).is_err());
    worker.join().unwrap();
}

#[test]
fn an_invalid_environment_stops_before_any_session() {
    let directory = temp_dir();
    let mut start = spec(directory.path());
    start.protocol = ProtocolPreference::Auto;
    start.session_environment = SessionEnvironment {
        additional_directories: vec!["docs".into()],
        system_prompt: None,
        mcp_servers: Vec::new(),
        initial_settings: Vec::new(),
    };
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize_v2(&mut agent, full_v2_capabilities());
        drain(&mut agent)
    });
    let error = open(start, io).expect_err("非法附加目录必须被拒绝");
    assert!(error.contains("additionalDirectories[0]"), "{error}");
    let frames = worker.join().unwrap();
    assert!(frames.iter().all(|frame| frame["method"] != "session/new"), "{frames:?}");
}

#[test]
fn a_local_v2_launch_resolves_relative_stdio_mcp_command_and_encodes_env_array() {
    let directory = temp_dir();
    let script_dir = directory.path().join("bin");
    std::fs::create_dir_all(&script_dir).unwrap();
    #[cfg(windows)]
    let (relative, executable) = (".\\bin\\mcp-tool.cmd", script_dir.join("mcp-tool.cmd"));
    #[cfg(not(windows))]
    let (relative, executable) = ("./bin/mcp-tool", script_dir.join("mcp-tool"));
    std::fs::write(&executable, "#!/bin/sh\nexit 0\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    let mut start = spec(directory.path());
    start.protocol = ProtocolPreference::Auto;
    start.session_environment = SessionEnvironment {
        additional_directories: Vec::new(),
        system_prompt: None,
        mcp_servers: vec![McpServerSpec {
            name: "local-tool".into(),
            transport: McpTransportKind::Stdio,
            command: relative.into(),
            args: vec!["--flag".into()],
            environment: [("TOKEN_NAME".into(), "demo".into())].into_iter().collect(),
            url: String::new(),
            headers: Default::default(),
        }],
        initial_settings: Vec::new(),
    };
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize_v2(&mut agent, full_v2_capabilities());
        let session = create(&mut agent, "v2-local-mcp", json!({}));
        let _close = agent.next_line();
        agent.stay_connected();
        session
    });
    let snapshot = open(start, io).unwrap();
    close(&snapshot.id).unwrap();
    let session = worker.join().unwrap();
    let expected = crate::launch::terminal_path(&executable).unwrap();
    assert_eq!(session["params"]["mcpServers"][0]["type"], "stdio");
    assert_eq!(session["params"]["mcpServers"][0]["command"], expected);
    assert_eq!(session["params"]["mcpServers"][0]["env"], json!([{ "name": "TOKEN_NAME", "value": "demo" }]));
}

#[test]
fn an_undeclared_environment_is_not_sent_and_each_field_says_why() {
    let directory = temp_dir();
    let mut start = spec(directory.path());
    start.protocol = ProtocolPreference::Auto;
    start.session_environment = SessionEnvironment {
        additional_directories: vec![fixture_docs().into()],
        system_prompt: Some(SystemPromptSpec { text: "覆盖".into(), mode: SystemPromptMode::Override }),
        mcp_servers: vec![server("legacy", McpTransportKind::Sse, "https://example.test/sse")],
        initial_settings: Vec::new(),
    };
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        // The agent publishes the session baseline and nothing about the
        // environment, so none of it may be sent.
        initialize_v2(&mut agent, json!({ "session": {} }));
        let session = create(&mut agent, "v2-1", json!({}));
        let _close = agent.next_line();
        agent.stay_connected();
        session
    });
    let snapshot = open(start, io).unwrap();
    assert_eq!(snapshot.state, "ready", "未声明能力不阻止会话建立");
    let codes = skipped_codes(&snapshot);
    assert!(codes.contains(&"environment_not_applied"), "{codes:?}");
    let notice = snapshot
        .timeline
        .iter()
        .find_map(|item| match item {
            AcpTimelineItem::Notice(notice) if notice.code == "environment_not_applied" => Some(notice.text.clone()),
            _ => None,
        })
        .unwrap();
    for field in ["additionalDirectories", "systemPrompt.mode", "mcpServers[0]"] {
        assert!(notice.contains(field), "{field} 缺失：{notice}");
    }
    assert!(notice.contains("legacy"), "必须指出具体服务：{notice}");
    close(&snapshot.id).unwrap();
    let session = worker.join().unwrap();
    let params = &session["params"];
    assert!(params.get("additionalDirectories").is_none(), "未声明能力不发送：{params}");
    assert!(params.get("systemPrompt").is_none(), "未声明能力不发送：{params}");
    assert_eq!(params["mcpServers"], json!([]), "未声明的服务不发送");
}

#[test]
fn a_v1_environment_keeps_sse_and_sends_no_system_prompt() {
    let directory = temp_dir();
    let mut start = spec(directory.path());
    start.session_environment = SessionEnvironment {
        additional_directories: vec![fixture_docs().into()],
        system_prompt: Some(SystemPromptSpec { text: "只用中文".into(), mode: SystemPromptMode::Append }),
        mcp_servers: vec![server("legacy", McpTransportKind::Sse, "https://example.test/sse")],
        initial_settings: Vec::new(),
    };
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize_v1(&mut agent, json!({ "sessionCapabilities": { "close": {} } }));
        let session = create(&mut agent, "v1-1", json!({}));
        let close = agent.next_line();
        assert_eq!(close["method"], "session/close");
        reply(&agent, &close, json!({}));
        agent.stay_connected();
        session
    });
    let snapshot = open(start, io).unwrap();
    assert_eq!(snapshot.connection.version, 1);
    // The prompt is kept and reported, never invented into a v1 field.
    assert!(skipped_codes(&snapshot).contains(&"environment_not_applied"));
    close(&snapshot.id).unwrap();
    let session = worker.join().unwrap();
    assert_eq!(session["params"]["additionalDirectories"], json!([fixture_docs()]));
    assert_eq!(session["params"]["mcpServers"][0]["type"], "sse", "v1 仍编码 SSE");
    assert!(session["params"].get("systemPrompt").is_none(), "v1 不发送自定义系统提示字段");
}

#[test]
fn a_v1_close_is_sent_only_when_declared() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize_v1(&mut agent, json!({}));
        create(&mut agent, "v1-2", json!({}));
        drain(&mut agent)
    });
    let session = open(spec(directory.path()), io).unwrap();
    close(&session.id).unwrap();
    let frames = worker.join().unwrap();
    assert!(frames.iter().all(|frame| frame["method"] != "session/close"), "{frames:?}");
    assert!(crate::acp::snapshot(&session.id).is_err(), "关闭后会话不再可读");
}

#[test]
fn v2_delete_and_list_are_only_used_when_the_agent_published_them() {
    let directory = temp_dir();
    let mut start = spec(directory.path());
    start.protocol = ProtocolPreference::Auto;
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize_v2(&mut agent, json!({ "session": { "delete": {} } }));
        create(&mut agent, "v2-1", json!({}));
        let list = agent.next_line();
        assert_eq!(list["method"], "session/list");
        reply(&agent, &list, json!({ "sessions": [{ "sessionId": "v2-1", "title": "当前" }, { "sessionId": "old", "title": "旧" }] }));
        let delete = agent.next_line();
        assert_eq!(delete["method"], "session/delete");
        assert_eq!(delete["params"]["sessionId"], "old");
        reply(&agent, &delete, json!({}));
        let _close = agent.next_line();
        agent.stay_connected();
    });
    let snapshot = open(start, io).unwrap();
    let page = native_sessions(&snapshot.id, None).unwrap();
    assert_eq!(page.sessions.len(), 2);
    delete_native_session(&snapshot.id, "old").unwrap();
    close(&snapshot.id).unwrap();
    worker.join().unwrap();

    let directory = temp_dir();
    let mut start = spec(directory.path());
    start.protocol = ProtocolPreference::Auto;
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize_v2(&mut agent, json!({ "session": {} }));
        create(&mut agent, "v2-2", json!({}));
        let _close = agent.next_line();
        agent.stay_connected();
    });
    let snapshot = open(start, io).unwrap();
    let error = delete_native_session(&snapshot.id, "old").unwrap_err();
    assert!(error.contains("没有声明删除会话能力"), "{error}");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_v2_configuration_change_sends_the_id_type_and_refuses_session_modes() {
    let directory = temp_dir();
    let mut start = spec(directory.path());
    start.protocol = ProtocolPreference::Auto;
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize_v2(&mut agent, json!({ "session": {} }));
        create(
            &mut agent,
            "v2-1",
            json!({ "configOptions": [
                { "configId": "model", "type": "select", "name": "模型", "currentValue": "m1",
                  "options": [{ "value": "m1", "name": "模型一" }, { "value": "m2", "name": "模型二" }] },
            ] }),
        );
        let set = agent.next_line();
        assert_eq!(set["method"], "session/set_config_option");
        assert_eq!(set["params"]["configId"], "model");
        assert_eq!(set["params"]["type"], "id", "select 配置的请求类型是 id");
        reply(&agent, &set, json!({ "configOptions": [
            { "configId": "model", "type": "select", "name": "模型", "currentValue": "m2",
              "options": [{ "value": "m1", "name": "模型一" }, { "value": "m2", "name": "模型二" }] },
            { "configId": "web", "type": "range", "name": "宽度", "currentValue": 3 },
        ] }));
        let _close = agent.next_line();
        agent.stay_connected();
    });
    let snapshot = open(start, io).unwrap();
    assert!(snapshot.config.modes.is_none(), "v2 没有会话模式");
    assert!(set_mode(&snapshot.id, "code").is_err());
    set_config(&snapshot.id, "model", &json!("m2")).unwrap();
    let current = snapshot_of(&snapshot.id);
    assert_eq!(current.config.options[0].current_value, json!("m2"));
    assert_eq!(current.config.options.len(), 1, "未知类型不进入控件");
    assert!(current.diagnostics.iter().any(|line| line.contains("web")), "{:?}", current.diagnostics);
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn an_unknown_extension_keeps_the_connection_and_an_unknown_capability_stays_unavailable() {
    let directory = temp_dir();
    let mut start = spec(directory.path());
    start.protocol = ProtocolPreference::Auto;
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize_v2(
            &mut agent,
            json!({
                "session": { "prompt": { "image": {}, "hologram": {} } },
                "futureCapability": { "streaming": {} },
            }),
        );
        create(&mut agent, "v2-1", json!({ "futureField": { "x": 1 } }));
        let prompt = agent.next_line();
        agent.send(json!({
            "jsonrpc": "2.0", "method": "session/update",
            "params": { "sessionId": "v2-1", "update": { "sessionUpdate": "hologram_update", "image": "x" } },
        }));
        agent.send(json!({
            "jsonrpc": "2.0", "method": "session/update",
            "params": { "sessionId": "v2-1", "update": {
                "sessionUpdate": "agent_message_chunk", "messageId": "m1",
                "content": { "type": "text", "text": "继续" },
            } },
        }));
        reply(&agent, &prompt, json!({ "messageId": "u-1" }));
        // The agent's own idle state settles the turn (R4): the answer alone does not.
        update(&agent, "v2-1", json!({ "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }));
        let _close = agent.next_line();
        agent.stay_connected();
    });
    let snapshot = open(start, io).unwrap();
    prompt(&snapshot.id, "开始").unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let current = snapshot_of(&snapshot.id);
    assert_eq!(current.state, "ready", "未知扩展不能让连接退出");
    assert!(current.diagnostics.iter().any(|line| line.contains("hologram_update")), "{:?}", current.diagnostics);
    assert!(current.agent.prompt_capabilities.image, "官方路径 capabilities.session.prompt.image");
    assert!(!current.agent.prompt_capabilities.audio);
    assert!(messages(&current).iter().any(|message| message.text == "继续"));
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_plan_carries_the_version_and_the_environment_into_the_start_specification() {
    let environment = SessionEnvironment {
        additional_directories: vec!["/work/docs".into()],
        system_prompt: Some(SystemPromptSpec { text: "只用中文".into(), mode: SystemPromptMode::Override }),
        mcp_servers: Vec::new(),
        initial_settings: Vec::new(),
    };
    let planned = plan(InteractionMode::Acp, ProtocolPreference::Auto, environment);
    let start = AcpStart::from_plan(&planned, None).unwrap();
    assert_eq!(start.protocol, ProtocolPreference::Auto);
    assert_eq!(start.session_environment.additional_directories, vec!["/work/docs".to_owned()]);
    assert_eq!(start.session_environment.system_prompt.as_ref().unwrap().mode, SystemPromptMode::Override);

    let terminal = plan(InteractionMode::Terminal, ProtocolPreference::V1Only, SessionEnvironment::default());
    let start = AcpStart::from_plan(&terminal, None).unwrap();
    assert_eq!(start.protocol, ProtocolPreference::V1Only);
    assert!(start.session_environment.is_empty());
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

#[test]
fn v2_fork_and_close_ack_wait_prevent_self_occupancy_while_preserving_real_external_lock_error() {
    use std::collections::HashSet;
    use std::sync::{Arc, Mutex};

    let locks: Arc<Mutex<HashSet<String>>> = Arc::new(Mutex::new(HashSet::new()));
    let dir1 = temp_dir();
    let (io1, mut agent1) = pair();
    let locks1 = Arc::clone(&locks);
    let worker1 = std::thread::spawn(move || {
        initialize_v2(&mut agent1, json!({ "session": { "fork": {}, "resume": {} } }));
        let created = agent1.next_line();
        assert_eq!(created["method"], "session/new");
        locks1.lock().unwrap().insert("v2-parent-lock".into());
        reply(&agent1, &created, json!({ "sessionId": "v2-parent-lock" }));

        // Under R14 Launch fork, Process 1 never receives session/fork or fork
        // session/close; its next request is tab close waiting (bounded) for
        // session/close ack before dropping writer.
        let close_parent = agent1.next_line();
        assert_eq!(close_parent["method"], "session/close");
        assert_eq!(close_parent["params"]["sessionId"], "v2-parent-lock");
        std::thread::sleep(Duration::from_millis(80));
        locks1.lock().unwrap().remove("v2-parent-lock");
        reply(&agent1, &close_parent, json!({}));
    });

    let mut start1 = spec(dir1.path());
    start1.protocol = ProtocolPreference::Auto;
    let p1 = open(start1, io1).unwrap();
    assert!(locks.lock().unwrap().contains("v2-parent-lock"));

    // Launch fork while Process 1 stays live returns AcpForkSource without
    // touching Process 1 or locking the forked session in Process 1.
    let envelope = match fork_session_prepare(&p1.id, None, None, None).unwrap() {
        ForkTarget::Launch(env) => env,
        ForkTarget::Endpoint(_) => panic!("expected launch target"),
    };
    assert_eq!(envelope.resume_native_id, None, "Launch 分叉由子进程直接执行 session/fork，不预先回填 resume_native_id");
    let fork_source = envelope.fork_source.clone().expect("Launch 分叉必须携带 fork_source");
    assert_eq!(fork_source.source_native_id, "v2-parent-lock");
    assert!(!locks.lock().unwrap().contains("v2-fork-lock"), "父进程不得提前持有分叉会话锁");
    assert!(locks.lock().unwrap().contains("v2-parent-lock"), "父会话锁必须保留");

    // Process 2 executes session/fork directly (and same-process replay) while Process 1 stays live.
    let dir2 = temp_dir();
    let (io2, mut agent2) = pair();
    let locks2 = Arc::clone(&locks);
    let worker2 = std::thread::spawn(move || {
        initialize_v2(&mut agent2, json!({ "session": { "fork": {}, "resume": {} } }));
        let fork = agent2.next_line();
        assert_eq!(fork["method"], "session/fork");
        assert_eq!(fork["params"]["sessionId"], "v2-parent-lock");
        assert!(
            locks2.lock().unwrap().insert("v2-fork-lock".into()),
            "分叉会话锁必须首次由子进程独占获取"
        );
        reply(&agent2, &fork, json!({ "sessionId": "v2-fork-lock" }));

        // Same-process history replay belongs to Process 2 itself (zero cross-client lock conflict).
        let replay = agent2.next_line();
        assert_eq!(replay["method"], "session/resume");
        assert_eq!(replay["params"]["sessionId"], "v2-fork-lock");
        assert!(locks2.lock().unwrap().contains("v2-fork-lock"));
        reply(&agent2, &replay, json!({}));
        update(&agent2, "v2-fork-lock", json!({ "sessionUpdate": "replay_complete" }));

        let close_req = agent2.next_line();
        assert_eq!(close_req["method"], "session/close");
        assert_eq!(close_req["params"]["sessionId"], "v2-fork-lock");
        locks2.lock().unwrap().remove("v2-fork-lock");
        reply(&agent2, &close_req, json!({}));
    });
    let mut start2 = spec(dir2.path());
    start2.protocol = ProtocolPreference::Auto;
    let p2 = open_fork(start2, fork_source, io2).expect("v2 进程 1 存活时，子进程直接执行 session/fork 必须成功");
    assert_eq!(p2.resume, "resumed");
    assert_eq!(p2.native_session_id.as_deref(), Some("v2-fork-lock"));
    close(&p2.id).unwrap();
    assert!(!locks.lock().unwrap().contains("v2-fork-lock"));
    worker2.join().unwrap();

    // Closing Process 1 waits for session/close ack, eliminating immediate-reopen lock race.
    close(&p1.id).unwrap();
    assert!(
        !locks.lock().unwrap().contains("v2-parent-lock"),
        "close() 返回前必须已完成 session/close 有界等待并释放锁"
    );
    worker1.join().unwrap();

    // Process 3 immediately reopens v2-parent-lock and succeeds.
    let dir3 = temp_dir();
    let (io3, mut agent3) = pair();
    let locks3 = Arc::clone(&locks);
    let worker3 = std::thread::spawn(move || {
        initialize_v2(&mut agent3, json!({ "session": { "resume": {} } }));
        let resume = agent3.next_line();
        assert_eq!(resume["method"], "session/resume");
        let target = resume["params"]["sessionId"].as_str().unwrap().to_owned();
        if !locks3.lock().unwrap().insert(target.clone()) {
            refuse(&agent3, &resume, -32602, "Invalid request: This Codex session is in use by another Codex client", Value::Null);
            return;
        }
        reply(&agent3, &resume, json!({}));
        let close_req = agent3.next_line();
        assert_eq!(close_req["method"], "session/close");
        locks3.lock().unwrap().remove(&target);
        reply(&agent3, &close_req, json!({}));
    });
    let mut start3 = spec(dir3.path());
    start3.protocol = ProtocolPreference::Auto;
    start3.resume_native_id = Some("v2-parent-lock".into());
    let p3 = open(start3, io3).expect("关闭标签后立刻恢复不应撞锁");
    assert_eq!(p3.resume, "resumed");

    // While Process 3 holds v2-parent-lock, a real competing client gets the exact occupancy error.
    let dir4 = temp_dir();
    let (io4, mut agent4) = pair();
    let locks4 = Arc::clone(&locks);
    let worker4 = std::thread::spawn(move || {
        initialize_v2(&mut agent4, json!({ "session": { "resume": {} } }));
        let resume = agent4.next_line();
        assert_eq!(resume["method"], "session/resume");
        let target = resume["params"]["sessionId"].as_str().unwrap().to_owned();
        assert!(locks4.lock().unwrap().contains(&target));
        refuse(&agent4, &resume, -32602, "Invalid request: This Codex session is in use by another Codex client", Value::Null);
        drain(&mut agent4);
    });
    let mut start4 = spec(dir4.path());
    start4.protocol = ProtocolPreference::Auto;
    start4.resume_native_id = Some("v2-parent-lock".into());
    let err = open(start4, io4).expect_err("真实外部占锁必须返回原占用错误");
    assert!(err.contains("原会话正被另一个客户端占用"), "{err}");
    worker4.join().unwrap();

    close(&p3.id).unwrap();
    worker3.join().unwrap();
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
        directory: std::env::temp_dir(),
        terminal: crate::launch::TerminalId::Workbench,
        session_markers: &[],
        credential: None,
        remote_session_id: None,
        remote_end_args: None,
        environment: Vec::new(),
        protocol,
        session_environment: environment,
        remote_target: None,
    }
}
