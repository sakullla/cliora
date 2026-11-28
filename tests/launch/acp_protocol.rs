//! Per-connection version negotiation and the versioned wire boundary.
//!
//! Every case runs offline: the "agent" is the same scripted in-memory peer the
//! other ACP tests use. What is proved here is the contract the plan calls T1:
//! v1/v2 selection on one connection, a v1 retry only after a proved version
//! rejection, the session environment (directories, system prompt, MCP), the
//! versioned list/resume/close/delete calls and the v2 configuration mapping.
use super::tests::{messages, pair, snapshot_of, spec, temp_dir, wait_for, Agent};
use super::*;
use std::time::Duration;

fn reply(agent: &Agent, frame: &Value, result: Value) {
    agent.send(json!({ "jsonrpc": "2.0", "id": frame["id"], "result": result }));
}

fn refuse(agent: &Agent, frame: &Value, code: i64, message: &str, data: Value) {
    agent.send(json!({ "jsonrpc": "2.0", "id": frame["id"], "error": { "code": code, "message": message, "data": data } }));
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

fn environment() -> SessionEnvironment {
    SessionEnvironment {
        additional_directories: vec!["/work/docs".into()],
        system_prompt: Some(SystemPromptSpec { text: "只用中文回答".into(), mode: SystemPromptMode::Append }),
        mcp_servers: vec![
            McpServerSpec {
                name: "files".into(),
                transport: McpTransportKind::Stdio,
                command: "mcp-files".into(),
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
    }
}

#[test]
fn an_auto_launch_speaks_v2_and_sends_the_whole_session_environment() {
    let directory = temp_dir();
    let mut start = spec(directory.path());
    start.protocol = ProtocolPreference::Auto;
    start.session_environment = environment();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        let initialize = initialize_v2(
            &mut agent,
            json!({
                "prompt": { "image": {} },
                "session": { "replayFrom": {}, "delete": {} },
                "systemPrompt": { "append": {}, "override": {} },
            }),
        );
        let session = create(
            &mut agent,
            "v2-1",
            json!({
                "configOptions": [
                    { "configId": "model", "groupId": "models", "type": "select", "name": "模型",
                      "currentValue": "m1", "options": [{ "value": "m1", "name": "模型一" }] },
                    { "configId": "slider", "type": "range", "name": "温度", "currentValue": 1 },
                ],
                "availableCommands": [{ "name": "review", "description": "审查" }],
            }),
        );
        let prompt = agent.next_line();
        assert_eq!(prompt["method"], "session/prompt");
        reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        // A stop is a cancel on the same version.
        let prompt = agent.next_line();
        assert_eq!(prompt["method"], "session/prompt");
        let cancel = agent.next_line();
        assert_eq!(cancel["method"], "session/cancel");
        assert_eq!(cancel["params"]["sessionId"], "v2-1");
        reply(&agent, &prompt, json!({ "stopReason": "cancelled" }));
        // Closing the conversation closes the protocol session.
        let close = agent.next_line();
        assert_eq!(close["method"], "session/close");
        assert_eq!(close["params"]["sessionId"], "v2-1");
        reply(&agent, &close, json!({}));
        agent.stay_connected();
        (initialize, session)
    });

    let snapshot = open(start, io).unwrap();
    assert_eq!(snapshot.connection.preference, ProtocolPreference::Auto);
    assert_eq!((snapshot.connection.requested, snapshot.connection.version), (2, 2));
    assert_eq!(snapshot.connection.generation, 1);
    assert!(snapshot.connection.downgrade.is_none());
    assert_eq!(snapshot.connection.transport, "stdio");
    assert!(snapshot.agent.session_capabilities.replay_from);
    // The unknown configuration type keeps the other controls and says so.
    assert_eq!(snapshot.config.options.len(), 1);
    assert_eq!(snapshot.config.options[0].id, "model");
    assert_eq!(snapshot.config.options[0].category.as_deref(), Some("models"));
    assert_eq!(snapshot.commands.len(), 1);
    assert!(
        snapshot.diagnostics.iter().any(|line| line.contains("slider") && line.contains("range")),
        "{:?}",
        snapshot.diagnostics
    );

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
    assert_eq!(declared["elicitation"], json!({ "form": {} }));
    assert!(declared.get("fs").is_none(), "v2 不发布客户端文件能力：{declared}");
    assert!(declared.get("terminal").is_none(), "v2 不发布客户端终端能力：{declared}");

    let params = &session["params"];
    assert_eq!(params["additionalDirectories"], json!(["/work/docs"]));
    assert_eq!(params["systemPrompt"], json!({ "text": "只用中文回答", "mode": "append" }));
    assert_eq!(params["mcpServers"][0]["type"], "stdio");
    assert_eq!(params["mcpServers"][0]["command"], "mcp-files");
    assert_eq!(params["mcpServers"][1]["type"], "http");
    assert_eq!(params["mcpServers"][1]["url"], "https://example.test/mcp");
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
        // The same connection answers with v1 and everything else is v1 from
        // here on: no second initialize and no second process.
        reply(&agent, &initialize, json!({ "protocolVersion": 1, "agentCapabilities": { "loadSession": false } }));
        let session = create(&mut agent, "v1-1", json!({}));
        agent.stay_connected();
        session
    });
    let snapshot = open(start, io).unwrap();
    assert_eq!(snapshot.connection.version, 1);
    assert!(snapshot.connection.downgrade.is_none(), "同一连接回到 v1 不是降级重连");
    assert_eq!(snapshot.resume, "none");
    close(&snapshot.id).unwrap();
    let session = worker.join().unwrap();
    assert!(session["params"].get("systemPrompt").is_none());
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
        let initialize = initialize_v1(&mut second_agent, json!({}));
        // Nothing was created on the rejected connection and the retry creates
        // exactly one session, after its own initialize.
        create(&mut second_agent, "v1-after-retry", json!({}));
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
    assert!(error.contains("没有共同版本"), "{error}");
    let frames = worker.join().unwrap();
    assert!(frames.iter().all(|frame| frame["method"] != "session/new"), "{frames:?}");
}

#[test]
fn a_v2_resume_uses_resume_and_replay_from_and_never_session_load() {
    let directory = temp_dir();
    let mut start = spec(directory.path());
    start.protocol = ProtocolPreference::Auto;
    start.resume_native_id = Some("native-v2".into());
    start.session_environment = environment();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize_v2(&mut agent, json!({ "session": {}, "systemPrompt": { "append": {} } }));
        let resume = agent.next_line();
        assert_eq!(resume["method"], "session/resume");
        reply(&agent, &resume, json!({}));
        let close = agent.next_line();
        assert_eq!(close["method"], "session/close");
        reply(&agent, &close, json!({}));
        agent.stay_connected();
        resume
    });
    let snapshot = open(start, io).unwrap();
    assert_eq!(snapshot.resume, "resumed");
    assert_eq!(snapshot.native_session_id.as_deref(), Some("native-v2"));
    close(&snapshot.id).unwrap();
    let resume = worker.join().unwrap();
    assert_eq!(resume["params"]["sessionId"], "native-v2");
    assert!(resume["params"].get("replayFrom").is_none(), "未指定位置时请求整段回放");
    assert_eq!(resume["params"]["additionalDirectories"], json!(["/work/docs"]));
    assert_eq!(resume["params"]["mcpServers"].as_array().unwrap().len(), 2);
}

#[test]
fn a_v2_resume_honours_a_known_replay_position() {
    let directory = temp_dir();
    let mut start = spec(directory.path());
    start.protocol = ProtocolPreference::Auto;
    start.resume_native_id = Some("native-v2".into());
    start.replay_from = Some("event-42".into());
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize_v2(&mut agent, json!({ "session": {} }));
        let resume = agent.next_line();
        reply(&agent, &resume, json!({}));
        let close = agent.next_line();
        reply(&agent, &close, json!({}));
        agent.stay_connected();
        resume
    });
    let snapshot = open(start, io).unwrap();
    close(&snapshot.id).unwrap();
    let resume = worker.join().unwrap();
    assert_eq!(resume["params"]["replayFrom"], "event-42");
}

#[test]
fn a_v2_resume_that_fails_keeps_the_record_and_creates_nothing() {
    let directory = temp_dir();
    let mut start = spec(directory.path());
    start.protocol = ProtocolPreference::Auto;
    start.resume_native_id = Some("native-gone".into());
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize_v2(&mut agent, json!({ "session": {} }));
        let resume = agent.next_line();
        assert_eq!(resume["method"], "session/resume");
        refuse(&agent, &resume, -32002, "unknown session", Value::Null);
        drain(&mut agent)
    });
    let error = open(start, io).expect_err("恢复失败不能自动新建");
    assert!(error.contains("unknown session") && error.contains("原记录与环境已保留"), "{error}");
    let frames = worker.join().unwrap();
    assert!(frames.iter().all(|frame| frame["method"] != "session/new"), "{frames:?}");
    assert!(frames.iter().all(|frame| frame["method"] != "session/load"), "v2 不发送 session/load：{frames:?}");
}

#[test]
fn a_rejected_session_environment_names_the_field_and_sends_no_session() {
    let directory = temp_dir();
    let mut start = spec(directory.path());
    start.protocol = ProtocolPreference::Auto;
    start.session_environment = SessionEnvironment {
        additional_directories: vec!["docs".into(), "/work/docs".into(), "/work/docs/".into()],
        system_prompt: Some(SystemPromptSpec { text: "覆盖".into(), mode: SystemPromptMode::Override }),
        mcp_servers: vec![McpServerSpec {
            name: "legacy".into(),
            transport: McpTransportKind::Sse,
            command: String::new(),
            args: Vec::new(),
            environment: Default::default(),
            url: "https://example.test/sse".into(),
            headers: Default::default(),
        }],
    };
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        // Only append is declared, so the override mode and the SSE server are
        // both refused before anything is created.
        initialize_v2(&mut agent, json!({ "session": {}, "systemPrompt": { "append": {} } }));
        drain(&mut agent)
    });
    let error = open(start, io).expect_err("未声明的会话环境必须被拒绝");
    for field in ["additionalDirectories[0]", "additionalDirectories[2]", "systemPrompt.mode", "mcpServers[0].transport"] {
        assert!(error.contains(field), "{field} 缺失：{error}");
    }
    assert!(error.contains("legacy"), "必须指出具体服务：{error}");
    let frames = worker.join().unwrap();
    assert!(frames.iter().all(|frame| frame["method"] != "session/new"), "{frames:?}");
}

#[test]
fn a_v1_environment_keeps_sse_and_close_follows_the_declared_capability() {
    let directory = temp_dir();
    let mut start = spec(directory.path());
    start.session_environment = SessionEnvironment {
        additional_directories: vec!["/work/docs".into()],
        system_prompt: None,
        mcp_servers: vec![McpServerSpec {
            name: "legacy".into(),
            transport: McpTransportKind::Sse,
            command: String::new(),
            args: Vec::new(),
            environment: Default::default(),
            url: "https://example.test/sse".into(),
            headers: Default::default(),
        }],
    };
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize_v1(&mut agent, json!({ "sessionCapabilities": { "close": {} } }));
        let session = create(
            &mut agent,
            "v1-1",
            json!({ "availableCommands": [{ "name": "review", "description": "审查" }] }),
        );
        let close = agent.next_line();
        assert_eq!(close["method"], "session/close");
        reply(&agent, &close, json!({}));
        agent.stay_connected();
        session
    });
    let snapshot = open(start, io).unwrap();
    assert_eq!(snapshot.connection.version, 1);
    // The session answer's command list replaces what the session had.
    assert_eq!(snapshot.commands.len(), 1);
    assert_eq!(snapshot.commands[0].name, "review");
    close(&snapshot.id).unwrap();
    let session = worker.join().unwrap();
    assert_eq!(session["params"]["additionalDirectories"], json!(["/work/docs"]));
    assert_eq!(session["params"]["mcpServers"][0]["type"], "sse", "v1 仍编码 SSE");
    assert!(session["params"]["mcpServers"][0].get("env").is_none());

    // A v1 agent that declared no close capability gets no close request.
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize_v1(&mut agent, json!({}));
        create(&mut agent, "v1-2", json!({}));
        drain(&mut agent)
    });
    let closed = open(spec(directory.path()), io).unwrap();
    close(&closed.id).unwrap();
    let frames = worker.join().unwrap();
    assert!(frames.iter().all(|frame| frame["method"] != "session/close"), "{frames:?}");
    assert!(super::snapshot(&closed.id).is_err(), "关闭后会话不再可读");
}

#[test]
fn v2_delete_and_list_are_only_used_when_the_agent_published_them() {
    let directory = temp_dir();
    let mut start = spec(directory.path());
    start.protocol = ProtocolPreference::Auto;
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize_v2(&mut agent, json!({ "session": { "list": {}, "delete": {} } }));
        create(&mut agent, "v2-1", json!({}));
        let list = agent.next_line();
        assert_eq!(list["method"], "session/list");
        reply(&agent, &list, json!({ "sessions": [{ "sessionId": "v2-1", "title": "当前" }, { "sessionId": "old", "title": "旧" }] }));
        let delete = agent.next_line();
        assert_eq!(delete["method"], "session/delete");
        assert_eq!(delete["params"]["sessionId"], "old");
        reply(&agent, &delete, json!({}));
        let close = agent.next_line();
        reply(&agent, &close, json!({}));
        agent.stay_connected();
    });
    let snapshot = open(start, io).unwrap();
    let page = native_sessions(&snapshot.id, None).unwrap();
    assert_eq!(page.sessions.len(), 2);
    assert!(page.sessions[0].current);
    delete_native_session(&snapshot.id, "old").unwrap();
    close(&snapshot.id).unwrap();
    worker.join().unwrap();

    // Without the delete marker the operation is refused before any frame.
    let directory = temp_dir();
    let mut start = spec(directory.path());
    start.protocol = ProtocolPreference::Auto;
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize_v2(&mut agent, json!({ "session": {} }));
        create(&mut agent, "v2-2", json!({}));
        let close = agent.next_line();
        reply(&agent, &close, json!({}));
        agent.stay_connected();
    });
    let snapshot = open(start, io).unwrap();
    let error = delete_native_session(&snapshot.id, "old").unwrap_err();
    assert!(error.contains("没有声明删除会话能力"), "{error}");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_v2_connection_refuses_session_modes_and_offers_configuration_instead() {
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
                { "configId": "mode", "type": "select", "name": "模式", "currentValue": "ask",
                  "options": [{ "value": "ask", "name": "询问" }, { "value": "code", "name": "编码" }] },
            ] }),
        );
        let set = agent.next_line();
        assert_eq!(set["method"], "session/set_config_option");
        assert_eq!(set["params"]["configId"], "mode");
        assert_eq!(set["params"]["type"], "select");
        reply(&agent, &set, json!({ "configOptions": [
            { "configId": "mode", "type": "select", "name": "模式", "currentValue": "code",
              "options": [{ "value": "ask", "name": "询问" }, { "value": "code", "name": "编码" }] },
            { "configId": "web", "type": "range", "name": "宽度", "currentValue": 3 },
        ] }));
        let close = agent.next_line();
        reply(&agent, &close, json!({}));
        agent.stay_connected();
    });
    let snapshot = open(start, io).unwrap();
    assert!(snapshot.config.modes.is_none(), "v2 没有会话模式");
    assert!(set_mode(&snapshot.id, "code").is_err());
    set_config(&snapshot.id, "mode", &json!("code")).unwrap();
    let current = snapshot_of(&snapshot.id);
    assert_eq!(current.config.options[0].current_value, json!("code"));
    assert_eq!(current.config.options.len(), 1, "未知类型不进入控件");
    assert!(current.diagnostics.iter().any(|line| line.contains("web")), "{:?}", current.diagnostics);
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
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
    }
}

#[test]
fn a_plan_carries_the_version_and_the_environment_into_the_start_specification() {
    let environment = SessionEnvironment {
        additional_directories: vec!["/work/docs".into()],
        system_prompt: Some(SystemPromptSpec { text: "只用中文".into(), mode: SystemPromptMode::Override }),
        mcp_servers: Vec::new(),
    };
    let planned = plan(InteractionMode::Acp, ProtocolPreference::Auto, environment.clone());
    let start = AcpStart::from_plan(&planned, None).unwrap();
    assert_eq!(start.protocol, ProtocolPreference::Auto);
    assert_eq!(start.session_environment.additional_directories, vec!["/work/docs".to_owned()]);
    assert_eq!(start.session_environment.system_prompt.as_ref().unwrap().mode, SystemPromptMode::Override);
    assert!(start.replay_from.is_none(), "新启动没有回放位置");

    // A terminal plan keeps the historical defaults; nothing of a conversation
    // leaks into it.
    let terminal = plan(InteractionMode::Terminal, ProtocolPreference::V1Only, SessionEnvironment::default());
    let start = AcpStart::from_plan(&terminal, None).unwrap();
    assert_eq!(start.protocol, ProtocolPreference::V1Only);
    assert!(start.session_environment.is_empty());
}

#[test]
fn a_restore_record_keeps_the_version_and_environment_of_its_conversation() {
    let environment = SessionEnvironment {
        additional_directories: vec!["/work/docs".into()],
        system_prompt: Some(SystemPromptSpec { text: "只用中文".into(), mode: SystemPromptMode::Append }),
        mcp_servers: Vec::new(),
    };
    let planned = plan(InteractionMode::Acp, ProtocolPreference::Auto, environment);
    let saved = crate::workbench_restore::from_plan(&planned).expect("工作台对话必须有恢复记录");
    assert_eq!(saved.protocol, ProtocolPreference::Auto);
    assert_eq!(saved.additional_directories, vec!["/work/docs".to_owned()]);
    assert_eq!(saved.system_prompt.as_ref().unwrap().mode, SystemPromptMode::Append);

    // A record written before these fields existed reads as the historical
    // launch: v1 only, one directory, no prompt, no MCP server.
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
fn an_unknown_extension_keeps_the_connection_and_an_unknown_capability_stays_unavailable() {
    let directory = temp_dir();
    let mut start = spec(directory.path());
    start.protocol = ProtocolPreference::Auto;
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        // Objects the host does not know, beside the baseline it does know.
        initialize_v2(
            &mut agent,
            json!({
                "session": {},
                "futureCapability": { "streaming": {} },
                "prompt": { "image": {}, "hologram": {} },
            }),
        );
        create(&mut agent, "v2-1", json!({ "futureField": { "x": 1 } }));
        let prompt = agent.next_line();
        assert_eq!(prompt["method"], "session/prompt");
        // An update kind this host does not know is recorded, not fatal.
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
        reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        let close = agent.next_line();
        reply(&agent, &close, json!({}));
        agent.stay_connected();
    });
    let snapshot = open(start, io).unwrap();
    prompt(&snapshot.id, "开始").unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let current = snapshot_of(&snapshot.id);
    assert_eq!(current.state, "ready", "未知扩展不能让连接退出");
    assert!(current.diagnostics.iter().any(|line| line.contains("hologram_update")), "{:?}", current.diagnostics);
    // A marker the agent published is available; ones it did not are not.
    assert!(current.agent.prompt_capabilities.image);
    assert!(!current.agent.prompt_capabilities.audio);
    assert!(!current.agent.session_capabilities.delete);
    assert!(messages(&current).iter().any(|message| message.text == "继续"));
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

/// The v2 baseline the host encodes, pinned as an exact fixture: a wire change
/// has to update `tests/fixtures/acp/v2-baseline.json` on purpose.
#[test]
fn the_v2_wire_matches_the_pinned_baseline_fixture() {
    let fixture: Value = serde_json::from_str(include_str!("../fixtures/acp/v2-baseline.json"))
        .expect("v2 基线夹具必须是 JSON");
    // The package version travels with the client identity; the fixture keeps a
    // placeholder so a release bump is not a wire change.
    let mut initialize = fixture["initialize"].clone();
    initialize["info"]["version"] = json!(env!("CARGO_PKG_VERSION"));
    assert_eq!(protocol::v2::initialize(), initialize);

    let environment = SessionEnvironment {
        additional_directories: vec!["/work/docs".into()],
        system_prompt: Some(SystemPromptSpec { text: "只用中文回答".into(), mode: SystemPromptMode::Append }),
        mcp_servers: vec![
            McpServerSpec {
                name: "files".into(),
                transport: McpTransportKind::Stdio,
                command: "mcp-files".into(),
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
    };
    assert_eq!(protocol::v2::session_new("/work", &environment), fixture["sessionNew"]);

    let empty = SessionEnvironment {
        additional_directories: Vec::new(),
        system_prompt: None,
        mcp_servers: Vec::new(),
    };
    assert_eq!(
        protocol::v2::session_resume("native-1", "/work", &empty, Some("event-42")),
        fixture["sessionResume"]
    );

    // v1 still encodes the SSE transport and no explicit stdio type.
    let legacy = SessionEnvironment {
        additional_directories: vec!["/work/docs".into()],
        system_prompt: None,
        mcp_servers: vec![McpServerSpec {
            name: "legacy".into(),
            transport: McpTransportKind::Sse,
            command: String::new(),
            args: Vec::new(),
            environment: Default::default(),
            url: "https://example.test/sse".into(),
            headers: Default::default(),
        }],
    };
    assert_eq!(protocol::v1::session_new("/work", &legacy), fixture["v1SessionNew"]);

    // The v2 configuration entry maps onto the shared option model the UI reads.
    let (options, diagnostics) = protocol::v2::config_options(&json!([fixture["v2ConfigOption"].clone()]));
    assert!(diagnostics.is_empty());
    assert_eq!(options.len(), 1);
    assert_eq!(
        (options[0].id.as_str(), options[0].category.as_deref(), options[0].kind, options[0].current_value.clone()),
        ("model", Some("models"), "select", json!("m1"))
    );
}
