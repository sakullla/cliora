//! T5 transport tests: the shared ordered JSON-RPC boundary over a controllable
//! loopback Streamable HTTP/2 peer and WebSocket peer.
//!
//! These are synthetic peers on this machine — no public service, no SSH host,
//! no certificate, no model and no cost. They prove the protocol shape (200
//! initialize, 202 + SSE correlation, cookie, session stream, ordering,
//! duplicates, disconnect and reconnect without replay) and the capability
//! isolation of an endpoint (no local file system, no terminal, no `@` list, no
//! broker token). A real HTTPS endpoint stays unverified: the entry points are
//! recorded in the T5 result, not claimed here.

use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::json;

use super::transport::{
    plan_endpoint, AcpEndpointSettings, EndpointAuthMode, EndpointCredential, EndpointKind, EndpointLink,
};
use super::{AcpStart, ProtocolPreference, SessionEnvironment};

#[path = "../fixtures/acp-transport/peer.rs"]
mod peer;

use crate::adapters::{AcpCommand, LaunchMode};

/// The live-connection count is process-wide, so the tests that open an HTTP
/// connection take this lock: a test asserting "no connection thread is left"
/// must not see another test's connection.
fn http_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    LOCK.lock().unwrap_or_else(|error| error.into_inner())
}

fn settings(url: &str, kind: EndpointKind, auth: EndpointAuthMode) -> AcpEndpointSettings {    AcpEndpointSettings {
        id: "endpoint-1".into(),
        name: "本机受控端点".into(),
        kind,
        url: url.into(),
        auth,
        credential_reference: (auth == EndpointAuthMode::Bearer).then(|| "{{cliora-secret:0b6c0d0e-1111-4222-8333-444455556666}}".into()),
        // A loopback peer in a test speaks h2c; a real endpoint negotiates
        // HTTP/2 over TLS.
        http2_prior_knowledge: url.starts_with("http://"),
    }
}

fn plan(url: &str, kind: EndpointKind, auth: EndpointAuthMode) -> super::transport::EndpointPlan {
    plan_endpoint(&settings(url, kind, auth)).expect("端点设置应当有效")
}

fn spec(protocol: ProtocolPreference) -> AcpStart {
    AcpStart {
        tool_id: "fixture-endpoint".into(),
        project_id: None,
        directory: std::env::temp_dir(),
        mode: LaunchMode::Normal,
        command: AcpCommand {
            program: std::path::PathBuf::from("unused-endpoint-entry"),
            args: Vec::new(),
            environment: Vec::new(),
            remove_environment: Vec::new(),
            origin: "bridge",
            yolo: None,
            yolo_mode: None,
        },
        environment: Vec::new(),
        remove_environment: Vec::new(),
        credential: None,
        session_markers: &["CLIORA_TEST_SESSION"],
        initial_prompt: None,
        resume_native_id: None,
        timeout: Duration::from_secs(10),
        yolo_mode: None,
        protocol,
        session_environment: SessionEnvironment::default(),
        endpoint: None,
        remote_target: None,
        ssh_owner: None,
    }
}

fn wait_for<T>(mut probe: impl FnMut() -> Option<T>, what: &str) -> T {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(value) = probe() {
            return value;
        }
        assert!(Instant::now() < deadline, "等待{what}超时");
        std::thread::sleep(Duration::from_millis(10));
    }
}

// ---------------------------------------------------------------- settings

#[test]
fn a_plaintext_or_credentialed_address_is_refused_instead_of_downgraded() {
    // A non-loopback endpoint must be https/wss: no cleartext, no silent
    // downgrade.
    let error = plan_endpoint(&settings("http://agent.example.com/acp", EndpointKind::Http, EndpointAuthMode::None))
        .expect_err("非本机明文端点必须被拒绝");
    assert!(error.contains("https"), "{error}");
    let error = plan_endpoint(&settings("ws://agent.example.com/acp", EndpointKind::Websocket, EndpointAuthMode::None))
        .expect_err("非本机 ws 端点必须被拒绝");
    assert!(error.contains("wss"), "{error}");
    // A URL carrying credentials is refused: the credential is a reference.
    let error = plan_endpoint(&settings("https://user:pass@agent.example.com/acp", EndpointKind::Http, EndpointAuthMode::None))
        .expect_err("URL 不能带用户名密码");
    assert!(error.contains("凭据引用"), "{error}");
    // The endpoint is one path, not an arbitrary one.
    let error = plan_endpoint(&settings("https://agent.example.com/v1/rpc", EndpointKind::Http, EndpointAuthMode::None))
        .expect_err("端点必须使用 /acp");
    assert!(error.contains("/acp"), "{error}");
    // Only a loopback cleartext peer may skip HTTP/2 negotiation.
    let mut loopback = settings("https://agent.example.com/acp", EndpointKind::Http, EndpointAuthMode::None);
    loopback.http2_prior_knowledge = true;
    assert!(plan_endpoint(&loopback).is_err());
    // A bearer endpoint without a credential reference names what is missing.
    let mut missing = settings("https://agent.example.com/acp", EndpointKind::Http, EndpointAuthMode::Bearer);
    missing.credential_reference = None;
    let error = plan_endpoint(&missing).expect_err("凭据引用缺失必须被拒绝");
    assert!(error.contains("凭据引用"), "{error}");
    // A valid https endpoint keeps the facts the settings row shows.
    let valid = plan("https://agent.example.com/acp", EndpointKind::Http, EndpointAuthMode::Bearer);
    assert_eq!((valid.host.as_str(), valid.scheme, valid.secure), ("agent.example.com", "wss", true));
    assert!(valid.credential_reference.is_some());
    // A certificate failure is classified, never treated as "retry insecurely".
    assert_eq!(super::transport::tls_failure("invalid peer certificate: UnknownIssuer"), Some("untrusted"));
    assert_eq!(super::transport::tls_failure("InvalidCertificate(NotValidForName)"), Some("hostname"));
    assert_eq!(super::transport::tls_failure("connection refused"), None);
}

// ------------------------------------------------------------ HTTP transport

#[test]
fn http_initialize_answers_json_and_later_posts_answer_202() {
    let _http = http_lock();
    let endpoint = peer::HttpPeer::start(peer::Script::default());
    let plan = plan(&endpoint.settings(), EndpointKind::Http, EndpointAuthMode::Bearer);
    let link = EndpointLink::new(plan, Some(EndpointCredential(peer::ENDPOINT_CREDENTIAL.into())));
    let snapshot = super::start_endpoint(spec(ProtocolPreference::V1Only), link, None).expect("端点会话应当建立");
    assert_eq!(snapshot.state, "ready");
    assert_eq!(snapshot.transport.kind, "http");
    assert_eq!(snapshot.transport.target, "endpoint");
    assert_eq!(snapshot.transport.auth, "bearer");
    assert_eq!(snapshot.connection.transport, "http");
    assert_eq!(snapshot.connection.target, "endpoint");
    assert!(snapshot.transport.host.as_deref().is_some_and(|host| host.starts_with("127.0.0.1:")), "{:?}", snapshot.transport.host);

    let requests = wait_for(
        || {
            let methods = endpoint.state.methods();
            (methods.len() >= 2).then(|| endpoint.state.requests())
        },
        "initialize 与 session/new 两个请求",
    );
    assert_eq!(requests[0].method, "initialize");
    assert_eq!(requests[1].method, "session/new");
    // The endpoint returned the connection id; every later request names it.
    assert!(!requests[0].headers.contains_key(peer::HEADER_CONNECTION), "首个请求还没有连接编号");
    assert_eq!(requests[1].headers.get(peer::HEADER_CONNECTION).map(String::as_str), Some("conn-1"));
    // The session stream is named by the protocol session the endpoint named.
    assert_eq!(requests[1].headers.get(peer::HEADER_SESSION).map(String::as_str), None, "session/new 时尚无会话编号");
    // The cookie the endpoint set on initialize travels with the next request.
    assert!(
        requests[1].headers.get("cookie").is_some_and(|cookie| cookie.contains("cliora_session=abc123")),
        "连接期 cookie 未随请求发送：{:?}",
        requests[1].headers
    );
    // The endpoint's own credential is the only authorization sent.
    assert_eq!(requests[1].headers.get("authorization").map(String::as_str), Some(format!("Bearer {}", peer::ENDPOINT_CREDENTIAL).as_str()));
    peer::assert_no_local_secret(&requests);
    // The connection-level and session-level streams both exist.
    assert_eq!(endpoint.state.connection_streams(), 1);
    assert_eq!(endpoint.state.session_streams(), 1);

    super::close(&snapshot.id).unwrap();
}

#[test]
fn http_runs_a_turn_over_the_session_stream_in_order() {
    let _http = http_lock();
    let script = peer::Script { prompt_chunks: vec!["第一段".into(), "第二段".into()], ..peer::Script::default() };
    let endpoint = peer::HttpPeer::start(script);
    let plan = plan(&endpoint.settings(), EndpointKind::Http, EndpointAuthMode::None);
    let link = EndpointLink::new(plan, None);
    let snapshot = super::start_endpoint(spec(ProtocolPreference::V1Only), link, None).expect("端点会话应当建立");
    let id = snapshot.id.clone();
    super::prompt(&id, "你好").expect("提示应当发送");
    super::wait_until_idle(&id, Duration::from_secs(10)).expect("轮次应当结束");
    let snapshot = super::snapshot(&id).unwrap();
    let text: String = snapshot
        .timeline
        .iter()
        .filter_map(|item| match item {
            crate::acp::AcpTimelineItem::Message(message) if message.role == "agent" => Some(message.text.clone()),
            _ => None,
        })
        .collect();
    // Both chunks arrived, in the order they were streamed.
    assert!(text.contains("第一段第二段"), "流式内容顺序不对：{text:?}");
    // The prompt was one POST; its response came on the stream, not a body.
    let prompts = endpoint.state.of_method("session/prompt");
    assert_eq!(prompts.len(), 1, "一次提示只应有一个 POST");
    super::close(&id).unwrap();
}

#[test]
fn a_duplicate_response_resolves_once_and_does_not_hang() {
    let _http = http_lock();
    let script = peer::Script { duplicate_response: true, ..peer::Script::default() };
    let endpoint = peer::HttpPeer::start(script);
    let plan = plan(&endpoint.settings(), EndpointKind::Http, EndpointAuthMode::None);
    let link = EndpointLink::new(plan, None);
    let snapshot = super::start_endpoint(spec(ProtocolPreference::V1Only), link, None).expect("重复应答不影响握手");
    let id = snapshot.id.clone();
    super::prompt(&id, "你好").expect("提示应当发送");
    super::wait_until_idle(&id, Duration::from_secs(10)).expect("轮次应当结束");
    assert_eq!(super::snapshot(&id).unwrap().state, "ready");
    super::close(&id).unwrap();
}

#[test]
fn a_disconnect_keeps_the_result_unknown_and_a_reconnect_does_not_replay() {
    let _http = http_lock();
    let endpoint = peer::HttpPeer::start(peer::Script::default());
    let plan = plan(&endpoint.settings(), EndpointKind::Http, EndpointAuthMode::None);
    let link = EndpointLink::new(plan, None);
    let snapshot = super::start_endpoint(spec(ProtocolPreference::V1Only), link, None).expect("端点会话应当建立");
    let id = snapshot.id.clone();
    super::prompt(&id, "第一次").expect("提示应当发送");
    super::wait_until_idle(&id, Duration::from_secs(10)).expect("轮次应当结束");
    let before = endpoint.state.of_method("session/prompt").len();
    // The endpoint disappears: both streams end. The session settles as a
    // disconnect (never as a finished turn), with the reason recorded.
    endpoint.state.drop_streams();
    let closed = wait_for(
        || {
            let snapshot = super::snapshot(&id).ok()?;
            (snapshot.state == "closed").then_some(snapshot)
        },
        "断线后的断开状态",
    );
    assert_eq!(closed.transport.phase, "failed", "断线必须记录具体原因");
    assert_eq!(closed.transport.error.as_ref().map(|error| error.code), Some("streamClosed"));
    assert_eq!(closed.transport.generation, 1);
    // The last turn still ended normally: a connection ending is not a turn
    // outcome, and the view must not rewrite the turn it already reported.
    assert_eq!(closed.last_turn_reason, "end_turn");
    // A late frame of the retired generation has no stream to travel on. It is sent
    // before the reconnect: afterwards the new generation's own stream would
    // legitimately carry it.
    let diagnostics_before = super::snapshot(&id).unwrap().diagnostics.len();
    assert!(!endpoint.state.push_session(&json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": { "sessionId": "native-1", "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "迟到" } } },
    })
    .to_string()), "旧世代的流不应再接受帧");
    // A reconnect is a new generation, and nothing is resent.
    let reconnected = super::reconnect(&id).expect("端点会话应当可以重新连接");
    assert_eq!(reconnected.state, "ready");
    assert_eq!(reconnected.transport.generation, 2);
    assert_eq!(reconnected.transport.phase, "ready");
    assert_eq!(reconnected.connection.generation, 2);
    assert_eq!(endpoint.state.of_method("session/prompt").len(), before, "重连不得自动重放未确认的写入");
    // A new connection is a new protocol connection: exactly one more
    // initialize, and no session/new (the session is only continued on request).
    assert_eq!(endpoint.state.of_method("initialize").len(), 2, "重连只在新连接上重新初始化一次");
    assert_eq!(endpoint.state.of_method("session/new").len(), 1, "重连不得自动新建会话");
    // The retired generation's late frame was not applied, not even after the reconnect.
    let after = super::snapshot(&id).unwrap();
    let text: String = after
        .timeline
        .iter()
        .filter_map(|item| match item {
            crate::acp::AcpTimelineItem::Message(message) => Some(message.text.clone()),
            _ => None,
        })
        .collect();
    assert!(!text.contains("迟到"), "迟到帧不得写入会话");
    assert!(after.diagnostics.len() >= diagnostics_before);

    // Continuing the conversation is an explicit action on the new connection:
    // the agent resumes the session and replays it, and nothing this client wrote
    // before is resent.
    let resumed = super::resume_after_reconnect(&id).expect("新连接上应当可以恢复历史");
    assert_eq!(resumed.state, "ready");
    assert_eq!(resumed.transport.generation, 2);
    assert_eq!(resumed.resume, "loaded");
    assert_eq!(endpoint.state.of_method("session/load").len(), 1, "恢复历史只发送一次 session/load");
    assert_eq!(endpoint.state.of_method("session/prompt").len(), before, "恢复历史不得重发写入");
    // The resume travelled on the new generation's connection.
    let resumed_request = endpoint.state.of_method("session/load").remove(0);
    assert_eq!(resumed_request.headers.get(peer::HEADER_CONNECTION).map(String::as_str), Some("conn-1"));
    super::close(&id).unwrap();
}

#[test]
fn a_local_or_ssh_session_has_no_generation_to_rebuild() {
    // A stdio or SSH connection *is* its process: there is no generation to
    // rebuild, and the transport status says so before a reconnect is offered.
    let local = super::transport::TransportStatus::stdio(false, 1);
    assert_eq!((local.kind, local.target, local.phase, local.auth), ("stdio", "local", "ready", "none"));
    let ssh = super::transport::TransportStatus::stdio(true, 1);
    assert_eq!((ssh.kind, ssh.target), ("sshStdio", "remote"));
    // A reconnect of a conversation that does not exist is refused, never
    // created.
    assert!(super::reconnect("missing-session").is_err());
}

// -------------------------------------------------------------- capabilities

#[test]
fn an_endpoint_session_publishes_no_client_services_and_refuses_the_agent() {
    let _http = http_lock();
    let endpoint = peer::HttpPeer::start(peer::Script::default());
    let plan = plan(&endpoint.settings(), EndpointKind::Http, EndpointAuthMode::None);
    let link = EndpointLink::new(plan, None);
    let snapshot = super::start_endpoint(spec(ProtocolPreference::V1Only), link, None).expect("端点会话应当建立");
    let id = snapshot.id.clone();
    // Nothing is published and the capability list states none of it.
    assert_eq!(snapshot.services.kind, "endpoint");
    assert!(!snapshot.services.fs && !snapshot.services.terminal && !snapshot.services.files);
    assert_eq!(snapshot.services.reason, Some("endpointTransportNoTargetAccess"));
    assert!(snapshot.connection.limits.contains(&"endpointNoClientServices"));
    // The initialize frame offered no fs and no terminal.
    let initialize = &endpoint.state.of_method("initialize")[0];
    let frame: serde_json::Value = serde_json::from_str(&initialize.body).unwrap();
    assert!(frame["params"]["clientCapabilities"].get("fs").is_none(), "端点不得发布 fs 能力");
    assert!(frame["params"]["clientCapabilities"].get("terminal").is_none(), "端点不得发布终端能力");
    // The `@` list answers with the fact, not with a local index.
    let error = super::list_files(&id, "", 20).expect_err("端点没有 @ 列表");
    assert!(error.contains("端点"), "{error}");
    // An agent asking for a client file gets an explicit refusal.
    assert!(endpoint.state.push_session(&json!({
        "jsonrpc": "2.0",
        "id": 9001,
        "method": "fs/read_text_file",
        "params": { "sessionId": "native-1", "path": "/etc/passwd" },
    })
    .to_string()));
    let refusal = wait_for(
        || {
            endpoint
                .state
                .requests()
                .into_iter()
                .find(|request| request.body.contains("\"error\"") && request.body.contains("-32601"))
        },
        "客户端能力拒绝",
    );
    assert!(refusal.body.contains("端点"), "拒绝必须说明原因：{}", refusal.body);
    super::close(&id).unwrap();
}

// --------------------------------------------------------------- WebSocket

#[test]
fn websocket_negotiates_and_runs_a_turn_on_the_same_endpoint() {
    let script = peer::Script { prompt_chunks: vec!["来自 WS".into()], ..peer::Script::default() };
    let endpoint = peer::WsPeer::start(script);
    let url = endpoint.url.clone();
    let plan = super::transport::plan_endpoint(&AcpEndpointSettings {
        id: "ws-1".into(),
        name: "本机 WS 端点".into(),
        kind: EndpointKind::Websocket,
        url,
        auth: EndpointAuthMode::Bearer,
        credential_reference: Some("{{cliora-secret:0b6c0d0e-1111-4222-8333-444455556666}}".into()),
        http2_prior_knowledge: false,
    })
    .expect("WS 端点设置应当有效");
    let link = EndpointLink::new(plan, Some(EndpointCredential(peer::ENDPOINT_CREDENTIAL.into())));
    let snapshot = super::start_endpoint(spec(ProtocolPreference::V1Only), link, None).expect("WS 会话应当建立");
    assert_eq!(snapshot.transport.kind, "websocket");
    assert_eq!(snapshot.transport.auth, "bearer");
    let id = snapshot.id.clone();
    super::prompt(&id, "你好").expect("提示应当发送");
    super::wait_until_idle(&id, Duration::from_secs(10)).expect("轮次应当结束");
    let after = super::snapshot(&id).unwrap();
    let text: String = after
        .timeline
        .iter()
        .filter_map(|item| match item {
            crate::acp::AcpTimelineItem::Message(message) => Some(message.text.clone()),
            _ => None,
        })
        .collect();
    assert!(text.contains("来自 WS"), "{text:?}");
    assert_eq!(endpoint.state.of_method("initialize").len(), 1);
    assert_eq!(endpoint.state.of_method("session/prompt").len(), 1);
    // Every frame the peer saw came over one socket, and no local secret was
    // among them.
    peer::assert_no_local_secret(&endpoint.state.requests());
    super::close(&id).unwrap();
}

#[test]
fn a_closed_endpoint_session_stops_accepting_frames() {
    let _http = http_lock();
    let endpoint = peer::HttpPeer::start(peer::Script::default());
    let plan = plan(&endpoint.settings(), EndpointKind::Http, EndpointAuthMode::None);
    let link = EndpointLink::new(plan, None);
    let snapshot = super::start_endpoint(spec(ProtocolPreference::V1Only), link, None).expect("端点会话应当建立");
    let id = snapshot.id.clone();
    // The peer keeps both streams open: a session waiting for the next event must
    // still be able to end, and its connection thread must not linger.
    assert!(crate::acp::transport::http::live_connections() >= 1);
    super::close(&id).unwrap();
    assert!(super::snapshot(&id).is_err(), "关闭后的会话不应还能读到快照");
    assert!(super::prompt(&id, "迟到").is_err());
    // The endpoint's later frames have no live session to reach.
    let _ = endpoint.state.push_session(&json!({"jsonrpc": "2.0", "method": "session/update", "params": {}}).to_string());
    // Closing ends the connection thread even though the endpoint never closed
    // the event stream: no request executor is left behind.
    let deadline = Instant::now() + Duration::from_secs(5);
    while crate::acp::transport::http::live_connections() > 0 {
        assert!(Instant::now() < deadline, "关闭会话后仍残留端点连接线程");
        std::thread::sleep(Duration::from_millis(10));
    }
}

// Keep the unused-import lint honest about the shared Arc helper used by the
// peers' assertions above.
#[allow(dead_code)]
fn shared_state(endpoint: &peer::HttpPeer) -> Arc<peer::State> {
    Arc::clone(&endpoint.state)
}
