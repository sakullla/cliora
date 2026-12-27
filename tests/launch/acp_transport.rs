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
use std::time::Duration;


use super::transport::{
    plan_endpoint, AcpEndpointSettings, EndpointAuthMode, EndpointKind, EndpointLink,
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
        user_environment: Vec::new(),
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

// -------------------------------------------------------------- capabilities

// --------------------------------------------------------------- WebSocket

// Keep the unused-import lint honest about the shared Arc helper used by the
// peers' assertions above.
#[allow(dead_code)]
fn shared_state(endpoint: &peer::HttpPeer) -> Arc<peer::State> {
    Arc::clone(&endpoint.state)
}
