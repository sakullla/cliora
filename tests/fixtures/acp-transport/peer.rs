//! Controllable ACP peers for the transport tests: one Streamable HTTP/2 peer
//! and one WebSocket peer. Both speak the same small scripted agent, so a test
//! exercises the real transport and the real connection kernel without a CLI, a
//! network service, a certificate or a model.
//!
//! The peer records every request it received (method, headers, body) so a test
//! can assert what actually went on the wire: the connection id, the session
//! id, the cookie, the endpoint credential, and — most importantly — that no
//! local broker token or managed credential was ever sent.

#![allow(dead_code)]

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

pub const HEADER_CONNECTION: &str = "acp-connection-id";
pub const HEADER_SESSION: &str = "acp-session-id";

/// What the scripted agent does with one connection.
#[derive(Clone)]
pub struct Script {
    /// The connection id the endpoint returns; `None` means the server does not
    /// name the connection and the client must.
    pub connection_id: Option<String>,
    /// The cookie set on the initialize answer.
    pub cookie: Option<String>,
    /// Refuse any later POST that does not carry the cookie (HTTP only).
    pub require_cookie: bool,
    /// The protocol session id the endpoint names on `session/new`.
    pub session_id: String,
    /// Streamed text notifications before a prompt response.
    pub prompt_chunks: Vec<String>,
    /// Answer the same request id twice (a duplicate frame).
    pub duplicate_response: bool,
    /// Leave `Acp-Session-Id` out of the `session/new` answer.
    pub ignore_session_header: bool,
}

impl Default for Script {
    fn default() -> Self {
        Self {
            connection_id: Some("conn-1".into()),
            cookie: Some("cliora_session=abc123".into()),
            require_cookie: true,
            session_id: "native-1".into(),
            prompt_chunks: vec!["你好".into()],
            duplicate_response: false,
            ignore_session_header: false,
        }
    }
}

/// One request the peer received.
#[derive(Clone, Debug)]
pub struct Recorded {
    pub method: String,
    /// Header name (lowercase) to value, for the assertions about identity and
    /// credentials.
    pub headers: BTreeMap<String, String>,
    pub body: String,
}

#[derive(Default)]
pub struct State {
    pub requests: Mutex<Vec<Recorded>>,
    pub connection_streams: Mutex<usize>,
    pub session_streams: Mutex<usize>,
    /// Push one frame onto the connection-level stream.
    connection_push: Mutex<Option<tokio::sync::mpsc::UnboundedSender<Vec<u8>>>>,
    /// Push one frame onto the session-level stream.
    session_push: Mutex<Option<tokio::sync::mpsc::UnboundedSender<Vec<u8>>>>,
    /// Frames the endpoint produced before the session stream was opened.
    session_buffer: Mutex<Vec<Vec<u8>>>,
    /// Set when the streams were dropped: a later frame has nowhere to go and is
    /// not buffered for a connection that no longer exists.
    streams_gone: AtomicBool,
    closed: AtomicBool,
}

impl State {
    pub fn record(&self, request: Recorded) {
        self.requests.lock().unwrap().push(request);
    }

    pub fn requests(&self) -> Vec<Recorded> {
        self.requests.lock().unwrap().clone()
    }

    pub fn methods(&self) -> Vec<String> {
        self.requests().into_iter().map(|request| request.method).collect()
    }

    /// The requests of one method, in arrival order.
    pub fn of_method(&self, method: &str) -> Vec<Recorded> {
        self.requests().into_iter().filter(|request| request.method == method).collect()
    }

    /// Send one frame to the connection-level stream. `false` when no stream is
    /// open (a test asserting a dropped connection sends nothing).
    pub fn push_connection(&self, frame: &str) -> bool {
        let guard: std::sync::MutexGuard<'_, Option<tokio::sync::mpsc::UnboundedSender<Vec<u8>>>> = self.connection_push.lock().unwrap();
        guard.as_ref().map(|sender| sender.send(sse_event(frame)).is_ok()).unwrap_or(false)
    }

    pub fn push_session(&self, frame: &str) -> bool {
        let guard = self.session_push.lock().unwrap();
        match guard.as_ref() {
            Some(sender) => sender.send(sse_event(frame)).is_ok(),
            None => {
                // The endpoint answers a session request on the session stream,
                // which the client opens once it learns the session id from the
                // 202. Buffer until then — that is what the endpoint does — but
                // drop everything after the streams were closed.
                if !self.streams_gone.load(Ordering::SeqCst) {
                    self.session_buffer.lock().unwrap().push(sse_event(frame));
                }
                false
            }
        }
    }

    pub fn connection_streams(&self) -> usize {
        *self.connection_streams.lock().unwrap()
    }

    pub fn session_streams(&self) -> usize {
        *self.session_streams.lock().unwrap()
    }

    /// Close both streams as the endpoint disappearing would: the transport
    /// sees the event streams end.
    pub fn drop_streams(&self) {
        self.streams_gone.store(true, Ordering::SeqCst);
        self.session_buffer.lock().unwrap().clear();
        drop(self.connection_push.lock().unwrap().take());
        drop(self.session_push.lock().unwrap().take());
    }

    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.drop_streams();
    }
}

fn sse_event(frame: &str) -> Vec<u8> {
    format!("event: message\ndata: {frame}\n\n").into_bytes()
}

fn scripted_result(method: &str, value: &Value, script: &Script) -> Value {
    match method {
        "session/new" => json!({
            "sessionId": script.session_id,
            "modes": { "currentModeId": "default", "availableModes": [{ "id": "default", "name": "Default" }] },
        }),
        "session/prompt" => json!({ "stopReason": "end_turn" }),
        "session/load" | "session/resume" => json!({ "sessionId": script.session_id }),
        "session/list" => json!({ "sessions": [] }),
        "session/cancel" => json!({}),
        "authenticate" => json!({}),
        "logout" => json!({}),
        _ => json!({}),
    }
    .tap_id(value)
}

/// Keep the numeric id the request carried, so a response looks like a
/// response.
trait TapId {
    fn tap_id(self, request: &Value) -> Value;
}

impl TapId for Value {
    fn tap_id(mut self, request: &Value) -> Value {
        let mut frame = json!({ "jsonrpc": "2.0", "id": request.get("id").cloned().unwrap_or(Value::Null) });
        frame["result"] = self.take();
        frame
    }
}

fn initialize_result() -> Value {
    json!({
        "protocolVersion": 1,
        "agentCapabilities": {
            "loadSession": true,
            "promptCapabilities": { "image": true },
            "sessionCapabilities": { "list": {}, "resume": {}, "close": {} },
        },
        "authMethods": [],
    })
}

fn headers_of(headers: &http::HeaderMap) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for (name, value) in headers.iter() {
        map.insert(name.as_str().to_ascii_lowercase(), value.to_str().unwrap_or_default().to_owned());
    }
    map
}

fn cookie_present(headers: &http::HeaderMap, cookie: &str) -> bool {
    let expected = cookie.split(';').next().unwrap_or_default();
    headers
        .get("cookie")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.split(';').any(|part| part.trim() == expected.trim()))
}

/// One Streamable HTTP/2 peer on loopback.
pub struct HttpPeer {
    pub url: String,
    pub state: Arc<State>,
    stop: Arc<AtomicBool>,
}

impl HttpPeer {
    pub fn start(script: Script) -> Self {
        let state = Arc::new(State::default());
        let stop = Arc::new(AtomicBool::new(false));
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let address: SocketAddr = listener.local_addr().unwrap();
        let server_state = Arc::clone(&state);
        let server_stop = Arc::clone(&stop);
        let server_script = script.clone();
        std::thread::spawn(move || serve_http(listener, server_state, server_script, server_stop));
        Self { url: format!("http://{address}/acp"), state, stop }
    }

    /// The endpoint settings a session would be started with, pointing at this
    /// peer. `http2PriorKnowledge` lets a plaintext loopback peer speak h2c.
    pub fn settings(&self) -> String {
        self.url.clone()
    }
}

impl Drop for HttpPeer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        self.state.close();
    }
}

fn serve_http(listener: TcpListener, state: Arc<State>, script: Script, stop: Arc<AtomicBool>) {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    runtime.block_on(async move {
        let listener = tokio::net::TcpListener::from_std(listener).unwrap();
        loop {
            if stop.load(Ordering::SeqCst) {
                return;
            }
            let (socket, _) = match listener.accept().await {
                Ok(pair) => pair,
                Err(_) => return,
            };
            let state = Arc::clone(&state);
            let script = script.clone();
            tokio::spawn(async move {
                let mut connection = match h2::server::handshake(socket).await {
                    Ok(connection) => connection,
                    Err(_) => return,
                };
                while let Some(accepted) = connection.accept().await {
                    let (request, respond) = match accepted {
                        Ok(pair) => pair,
                        Err(_) => return,
                    };
                    let state = Arc::clone(&state);
                    let script = script.clone();
                    tokio::spawn(async move { handle_http(request, respond, state, script).await });
                }
            });
        }
    });
}

async fn handle_http(
    request: http::Request<h2::RecvStream>,
    respond: h2::server::SendResponse<bytes::Bytes>,
    state: Arc<State>,
    script: Script,
) {
    let method = request.method().clone();
    let headers = request.headers().clone();
    let mut respond = respond;
    if method == http::Method::GET {
        let accepts_stream = headers
            .get("accept")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.contains("text/event-stream"));
        if !accepts_stream {
            let _ = respond.send_response(http::Response::builder().status(400).body(()).unwrap(), true);
            return;
        }
        let mut send = match respond.send_response(
            http::Response::builder()
                .status(200)
                .header("content-type", "text/event-stream")
                .header("cache-control", "no-store")
                .body(())
                .unwrap(),
            false,
        ) {
            Ok(send) => send,
            Err(_) => return,
        };
        let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel::<Vec<u8>>();
        // A stream opening after a drop belongs to a new connection generation: its
        // session answers are buffered again until the session stream exists.
        state.streams_gone.store(false, Ordering::SeqCst);
        let session_stream = headers.contains_key(HEADER_SESSION);
        if session_stream {
            *state.session_streams.lock().unwrap() += 1;
            *state.session_push.lock().unwrap() = Some(sender);
            // Everything the endpoint answered before the stream existed.
            let buffered: Vec<Vec<u8>> = std::mem::take(&mut *state.session_buffer.lock().unwrap());
            let sender_ref = state.session_push.lock().unwrap();
            if let Some(sender) = sender_ref.as_ref() {
                for frame in buffered {
                    let _ = sender.send(frame);
                }
            }
        } else {
            *state.connection_streams.lock().unwrap() += 1;
            *state.connection_push.lock().unwrap() = Some(sender);
        }
        while let Some(chunk) = receiver.recv().await {
            if send.send_data(bytes::Bytes::from(chunk), false).is_err() {
                return;
            }
        }
        let _ = send.send_data(bytes::Bytes::new(), true);
        return;
    }
    let mut body = request.into_body();
    let mut collected: Vec<u8> = Vec::new();
    while let Some(chunk) = body.data().await {
        let Ok(chunk) = chunk else { break };
        let _ = body.flow_control().release_capacity(chunk.len());
        collected.extend_from_slice(&chunk);
    }
    let value: Value = serde_json::from_slice(&collected).unwrap_or(Value::Null);
    let name = value.get("method").and_then(Value::as_str).unwrap_or_default().to_owned();
    state.record(Recorded { method: name.clone(), headers: headers_of(&headers), body: String::from_utf8_lossy(&collected).into_owned() });
    if name == "initialize" {
        let mut builder = http::Response::builder().status(200).header("content-type", "application/json");
        if let Some(connection) = &script.connection_id {
            builder = builder.header(HEADER_CONNECTION, connection);
        }
        if let Some(cookie) = &script.cookie {
            builder = builder.header("set-cookie", format!("{cookie}; Path=/"));
        }
        let response = json!({ "jsonrpc": "2.0", "id": value.get("id").cloned().unwrap_or(Value::Null), "result": initialize_result() });
        let mut send = match respond.send_response(builder.body(()).unwrap(), false) {
            Ok(send) => send,
            Err(_) => return,
        };
        let _ = send.send_data(bytes::Bytes::from(response.to_string()), true);
        return;
    }
    if script.require_cookie {
        if let Some(cookie) = &script.cookie {
            if !cookie_present(&headers, cookie) {
                let _ = respond.send_response(http::Response::builder().status(401).body(()).unwrap(), true);
                return;
            }
        }
    }
    // Everything else answers 202 at once; the answer (and any notification)
    // travels on the session stream, correlated by JSON-RPC id.
    let mut builder = http::Response::builder().status(202);
    if name == "session/new" && !script.ignore_session_header {
        builder = builder.header(HEADER_SESSION, script.session_id.clone());
    }
    let _ = respond.send_response(builder.body(()).unwrap(), true);
    if name == "session/prompt" {
        for chunk in &script.prompt_chunks {
            let notification = json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": { "sessionId": script.session_id, "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": chunk } } },
            });
            let _ = state.push_session(&notification.to_string());
        }
    }
    let answer = scripted_result(&name, &value, &script);
    let _ = state.push_session(&answer.to_string());
    if script.duplicate_response {
        let _ = state.push_session(&answer.to_string());
    }
}

/// One WebSocket peer on loopback: the same scripted agent over frames.
pub struct WsPeer {
    pub url: String,
    pub state: Arc<State>,
    stop: Arc<AtomicBool>,
}

impl WsPeer {
    pub fn start(script: Script) -> Self {
        let state = Arc::new(State::default());
        let stop = Arc::new(AtomicBool::new(false));
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let address = listener.local_addr().unwrap();
        let server_state = Arc::clone(&state);
        let server_stop = Arc::clone(&stop);
        let server_script = script.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                if server_stop.load(Ordering::SeqCst) {
                    return;
                }
                let Ok(stream) = stream else { return };
                let state = Arc::clone(&server_state);
                let script = server_script.clone();
                let stop = Arc::clone(&server_stop);
                std::thread::spawn(move || serve_ws(stream, state, script, stop));
            }
        });
        Self { url: format!("ws://{address}/acp"), state, stop }
    }
}

impl Drop for WsPeer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        self.state.close();
    }
}

fn serve_ws(stream: TcpStream, state: Arc<State>, script: Script, stop: Arc<AtomicBool>) {
    let mut socket = match tungstenite::accept(stream) {
        Ok(socket) => socket,
        Err(_) => return,
    };
    let _ = socket.get_ref().set_read_timeout(Some(std::time::Duration::from_millis(20)));
    loop {
        if stop.load(Ordering::SeqCst) {
            return;
        }
        match socket.read() {
            Ok(tungstenite::Message::Text(text)) => {
                let value: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                let name = value.get("method").and_then(Value::as_str).unwrap_or_default().to_owned();
                state.record(Recorded { method: name.clone(), headers: BTreeMap::new(), body: text.to_string() });
                for chunk in &script.prompt_chunks {
                    if name != "session/prompt" {
                        break;
                    }
                    let notification = json!({
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": { "sessionId": script.session_id, "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": chunk } } },
                    });
                    let _ = socket.send(tungstenite::Message::Text(notification.to_string().into()));
                }
                let answer = if name == "initialize" {
                    json!({ "jsonrpc": "2.0", "id": value.get("id").cloned().unwrap_or(Value::Null), "result": initialize_result() })
                } else {
                    scripted_result(&name, &value, &script)
                };
                let _ = socket.send(tungstenite::Message::Text(answer.to_string().into()));
                if script.duplicate_response {
                    let _ = socket.send(tungstenite::Message::Text(answer.to_string().into()));
                }
            }
            Ok(tungstenite::Message::Close(_)) => return,
            Ok(_) => {}
            Err(tungstenite::Error::Io(error))
                if matches!(error.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {}
            Err(_) => return,
        }
    }
}

/// A local secret-broker token and a managed credential value, so a test can
/// prove neither crossed the wire.
pub const LOCAL_BROKER_TOKEN: &str = "local-broker-token-must-not-travel";
pub const ENDPOINT_CREDENTIAL: &str = "endpoint-token-1";

pub fn assert_no_local_secret(requests: &[Recorded]) {
    for request in requests {
        assert!(!request.body.contains(LOCAL_BROKER_TOKEN), "请求体带上了本机 broker token：{}", request.method);
        for (name, value) in &request.headers {
            assert!(!value.contains(LOCAL_BROKER_TOKEN), "请求头 {name} 带上了本机 broker token");
        }
    }
}

pub fn write_all(writer: &mut impl Write, text: &str) {
    let _ = writer.write_all(text.as_bytes());
}

pub fn read_some(reader: &mut impl Read, out: &mut [u8]) -> usize {
    reader.read(out).unwrap_or(0)
}
