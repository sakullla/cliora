//! Streamable HTTP endpoint transport (RFD): one `/acp` endpoint, POST for
//! writes, SSE GET streams for everything the agent sends.
//!
//! The shape of one connection:
//!
//! - the first POST carries `initialize`; the answer is a `200` with the
//!   JSON-RPC response in the body, and the connection is named by
//!   `Acp-Connection-Id` (accepted from the server, or generated here when the
//!   server does not name one);
//! - every later POST answers `202` immediately; its response, and every
//!   notification, arrives on an SSE stream and is correlated by JSON-RPC id
//!   (or by method, for notifications) in the shared kernel;
//! - one connection-level stream carries connection-wide frames; each protocol
//!   session gets its own stream named by `Acp-Session-Id`;
//! - cookies set during the connection travel with later requests through the
//!   client's own cookie store.
//!
//! Writes are serialised by the session's writer lock, so POSTs keep their
//! program order. A reconnect builds a brand-new client, connection id and
//! streams: nothing unconfirmed is replayed, and a frame of the previous
//! generation is dropped by the session's generation check.
//!
//! One thread owns one connection: it runs the (single-threaded) request
//! executor, so closing the session ends that thread — a stream that is waiting
//! for the endpoint's next event is cancelled rather than left behind. The
//! session sees only the shared ordered frame queue and the write sink, exactly
//! as it does for a child process.

use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::Sender as StdSender;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE};

use super::{
    frame_queue, tls_failure, EndpointCredential, EndpointPlan, EndpointTransport, FrameQueue, Streams,
    TransportError, TransportStatus, HEADER_CONNECTION, HEADER_SESSION,
};
use crate::acp::AcpIo;

const POST_TIMEOUT: Duration = Duration::from_secs(60);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

/// Connection threads that are still alive, so a test can prove a closed
/// session leaves none behind.
static LIVE: AtomicUsize = AtomicUsize::new(0);

#[cfg(test)]
pub(crate) fn live_connections() -> usize {
    LIVE.load(Ordering::SeqCst)
}

struct Shared {
    queue: Arc<FrameQueue>,
    status: Arc<Mutex<TransportStatus>>,
    closed: Arc<AtomicBool>,
    /// The connection id every request of this generation names.
    connection: Mutex<Option<String>>,
    /// The protocol session id most requests target.
    session: Mutex<Option<String>>,
    streams: Streams,
}

impl Shared {
    fn fail(&self, error: TransportError) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        {
            let mut status = self.status.lock().unwrap_or_else(|error| error.into_inner());
            status.phase = "failed";
            status.error = Some(error);
        }
        self.queue.close();
    }

    fn finish(&self) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        {
            let mut status = self.status.lock().unwrap_or_else(|error| error.into_inner());
            status.phase = "closed";
        }
        self.queue.close();
    }

    fn ready(&self) {
        let mut status = self.status.lock().unwrap_or_else(|error| error.into_inner());
        if status.phase == "connecting" || status.phase == "reconnecting" {
            status.phase = "ready";
        }
    }
}

/// One request the session wrote, and the answer the writer waits for: a write
/// is on the wire before the next frame is accepted.
enum Command {
    Post { frame: String, ack: StdSender<Result<(), String>> },
    Bind { session: String },
}

/// One HTTP endpoint connection: the writes go through `writer`, the frames
/// come from `reader`, and `shutdown` ends the connection thread.
pub(super) fn open(plan: &EndpointPlan, credential: Option<&EndpointCredential>, generation: u64) -> Result<EndpointTransport, String> {
    let client = build_client(plan)?;
    let (queue, reader) = frame_queue();
    let status = Arc::new(Mutex::new(TransportStatus::endpoint(plan, generation)));
    let shared = Arc::new(Shared {
        queue: Arc::clone(&queue),
        status: Arc::clone(&status),
        closed: Arc::new(AtomicBool::new(false)),
        connection: Mutex::new(None),
        session: Mutex::new(None),
        streams: Streams::default(),
    });
    let (commands, receiver) = tokio::sync::mpsc::unbounded_channel::<Command>();
    let worker = Worker {
        client,
        plan: plan.clone(),
        credential: credential.map(|credential| credential.authorization()),
        shared: Arc::clone(&shared),
    };
    std::thread::Builder::new()
        .name("acp-http-endpoint".into())
        .spawn(move || {
            LIVE.fetch_add(1, Ordering::SeqCst);
            let runtime = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
                Ok(runtime) => runtime,
                Err(error) => {
                    worker.shared.fail(TransportError::new("endpointProtocol", format!("无法建立端点请求运行时：{error}")));
                    LIVE.fetch_sub(1, Ordering::SeqCst);
                    return;
                }
            };
            // Dropping the runtime on the way out cancels every stream still
            // waiting for the endpoint, so the thread ends promptly.
            runtime.block_on(worker.run(receiver));
            drop(runtime);
            LIVE.fetch_sub(1, Ordering::SeqCst);
        })
        .map_err(|error| format!("无法启动端点连接线程：{error}"))?;
    let closer = Arc::clone(&shared);
    let commands = Arc::new(Mutex::new(Some(commands)));
    // Binding a session opens its own stream, named by `Acp-Session-Id`, so a
    // response to that session is carried by it — including a resumed session on
    // a connection that was opened after the original one. The binding travels
    // as a command: the stream lives on this connection's thread.
    let binder = {
        let commands = Arc::clone(&commands);
        Arc::new(move |session: Option<String>| {
            let Some(session) = session else { return };
            let sender = commands.lock().unwrap_or_else(|error| error.into_inner()).clone();
            if let Some(sender) = sender {
                let _ = sender.send(Command::Bind { session });
            }
        })
    };
    let io = AcpIo {
        reader: Box::new(reader) as Box<dyn Read + Send>,
        writer: Box::new(HttpWriter { commands: Arc::clone(&commands), buffer: Vec::new() }) as Box<dyn Write + Send>,
        diagnostics: None,
        shutdown: Some(Box::new(move || {
            closer.finish();
            // Closing the command channel ends the connection thread.
            drop(commands.lock().unwrap_or_else(|error| error.into_inner()).take());
        })),
    };
    Ok(EndpointTransport { io, status, bind: binder })
}

fn build_client(plan: &EndpointPlan) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        // A redirect would silently change the endpoint's identity; refuse it.
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(CONNECT_TIMEOUT)
        // The connection keeps the cookies the endpoint set for its lifetime.
        .cookie_store(true);
    if plan.http2_prior_knowledge {
        builder = builder.http2_prior_knowledge();
    }
    builder.build().map_err(|error| format!("无法准备端点连接：{}", crate::acp::redact(&error.to_string())))
}

/// The session's writer: one frame per POST, in the order the kernel wrote it.
pub(crate) struct HttpWriter {
    commands: Arc<Mutex<Option<tokio::sync::mpsc::UnboundedSender<Command>>>>,
    buffer: Vec<u8>,
}

impl HttpWriter {
    fn post(&self, frame: String) -> Result<(), String> {
        let sender = self
            .commands
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
            .ok_or_else(|| "端点连接已结束，无法继续对话".to_string())?;
        let (ack, wait) = std::sync::mpsc::channel();
        sender
            .send(Command::Post { frame, ack })
            .map_err(|_| "端点连接已结束，无法继续对话".to_string())?;
        wait.recv_timeout(POST_TIMEOUT + CONNECT_TIMEOUT).map_err(|_| "等待端点接受写入超时".to_string())?
    }
}

impl Write for HttpWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.buffer.extend_from_slice(buf);
        while let Some(position) = self.buffer.iter().position(|byte| *byte == b'\n') {
            let line: Vec<u8> = self.buffer.drain(..=position).collect();
            let frame = std::str::from_utf8(&line[..line.len() - 1])
                .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidData, "协议帧不是有效 UTF-8"))?
                .to_owned();
            if frame.trim().is_empty() {
                continue;
            }
            self.post(frame).map_err(std::io::Error::other)?;
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

struct Worker {
    client: reqwest::Client,
    plan: EndpointPlan,
    /// `Authorization` for this connection only; never logged, never stored.
    credential: Option<String>,
    shared: Arc<Shared>,
}

impl Worker {
    async fn run(self, mut receiver: tokio::sync::mpsc::UnboundedReceiver<Command>) {
        while let Some(command) = receiver.recv().await {
            match command {
                Command::Post { frame, ack } => {
                    let result = self.post(&frame).await;
                    if result.is_ok() {
                        self.shared.ready();
                    }
                    let _ = ack.send(result);
                }
                Command::Bind { session } => self.bind_session(session),
            }
            if self.shared.closed.load(Ordering::SeqCst) {
                break;
            }
        }
        self.shared.finish();
    }

    /// Open the stream of a protocol session this connection now speaks. Called
    /// on this connection's thread, so the task lives exactly as long as the
    /// connection does.
    fn bind_session(&self, session: String) {
        let fresh = {
            let mut held = self.shared.session.lock().unwrap_or_else(|error| error.into_inner());
            let fresh = held.as_deref() != Some(session.as_str());
            *held = Some(session.clone());
            fresh
        };
        if fresh {
            self.spawn_stream(session, false);
        }
    }

    async fn post(&self, frame: &str) -> Result<(), String> {        if self.shared.closed.load(Ordering::SeqCst) {
            return Err("端点连接已结束，无法继续对话".into());
        }
        let mut request = self
            .client
            .post(&self.plan.url)
            .header(CONTENT_TYPE, "application/json")
            .header(ACCEPT, "application/json, text/event-stream")
            .timeout(POST_TIMEOUT)
            .body(frame.to_owned());
        if let Some(id) = self.shared.connection.lock().unwrap_or_else(|error| error.into_inner()).clone() {
            request = request.header(HEADER_CONNECTION, id);
        }
        if let Some(id) = self.shared.session.lock().unwrap_or_else(|error| error.into_inner()).clone() {
            request = request.header(HEADER_SESSION, id);
        }
        if let Some(credential) = &self.credential {
            request = request.header(AUTHORIZATION, credential.clone());
        }
        let response = match request.send().await {
            Ok(response) => response,
            Err(error) => {
                let failure = classify(&error);
                let message = failure.message.clone();
                self.shared.fail(failure);
                return Err(message);
            }
        };
        let status = response.status();
        let named_connection = header(&response, HEADER_CONNECTION);
        let named_session = header(&response, HEADER_SESSION);
        let event_stream = is_event_stream(&response);
        // The connection id names every later request and the connection stream.
        // When the endpoint does not name one, this client does: the RFD allows
        // either side to choose it.
        {
            let mut held = self.shared.connection.lock().unwrap_or_else(|error| error.into_inner());
            match named_connection {
                Some(id) => *held = Some(id),
                None => {
                    if held.is_none() {
                        *held = Some(uuid::Uuid::new_v4().to_string());
                    }
                }
            }
        }
        if let Some(session) = named_session {
            let fresh = {
                let mut held = self.shared.session.lock().unwrap_or_else(|error| error.into_inner());
                let fresh = held.as_deref() != Some(session.as_str());
                *held = Some(session.clone());
                fresh
            };
            if fresh {
                self.spawn_stream(session, false);
            }
        }
        self.ensure_connection_stream();
        if status.is_success() {
            if event_stream {
                // A 200 that streams is read exactly like a GET stream.
                self.spawn_reader(response, "streamClosed");
                return Ok(());
            }
            let body = response.text().await.unwrap_or_default();
            let body = body.trim().to_owned();
            if body.is_empty() {
                // A 202 (or an empty 200) carries nothing: the response comes on
                // the stream, correlated by JSON-RPC id.
                return Ok(());
            }
            if body.starts_with("data:") || body.starts_with(':') {
                push_sse_text(&self.shared, &body);
                return Ok(());
            }
            if !self.shared.queue.push(&body) {
                return Err("端点应答了不接受的消息".into());
            }
            return Ok(());
        }
        let code = status.as_u16();
        let detail = response.text().await.ok().map(|body| rpc_error_message(&body)).unwrap_or_default();
        let error = match code {
            401 | 403 => TransportError::new(
                "endpointUnauthorized",
                if detail.is_empty() {
                    format!("端点拒绝了本次连接（HTTP {code}），请核对凭据引用")
                } else {
                    format!("端点拒绝了本次连接（HTTP {code}）：{detail}")
                },
            ),
            _ => TransportError::new("endpointStatus", format!("端点返回 HTTP {code}{}", if detail.is_empty() { String::new() } else { format!("：{detail}") })),
        };
        let message = error.message.clone();
        self.shared.fail(error);
        Err(message)
    }

    fn ensure_connection_stream(&self) {
        let mut started = self.shared.streams.connection.lock().unwrap_or_else(|error| error.into_inner());
        if *started {
            return;
        }
        *started = true;
        drop(started);
        self.spawn_stream(String::new(), true);
    }

    /// One SSE stream: the connection-level one (`session` empty) or the stream
    /// of one protocol session. The task lives on this connection's thread, so
    /// closing the connection cancels it.
    fn spawn_stream(&self, session: String, connection: bool) {
        if !connection {
            let mut streams = self.shared.streams.sessions.lock().unwrap_or_else(|error| error.into_inner());
            if !streams.insert(session.clone()) {
                return;
            }
        }
        if self.shared.closed.load(Ordering::SeqCst) {
            return;
        }
        let client = self.client.clone();
        let plan = self.plan.clone();
        let credential = self.credential.clone();
        let shared = Arc::clone(&self.shared);
        tokio::spawn(async move {
            let mut request = client
                .get(&plan.url)
                .header(ACCEPT, "text/event-stream")
                .header(CACHE_CONTROL, "no-store");
            if let Some(id) = shared.connection.lock().unwrap_or_else(|error| error.into_inner()).clone() {
                request = request.header(HEADER_CONNECTION, id);
            }
            if !session.is_empty() {
                request = request.header(HEADER_SESSION, session);
            }
            if let Some(credential) = &credential {
                request = request.header(AUTHORIZATION, credential.clone());
            }
            let response = match request.send().await {
                Ok(response) => response,
                Err(error) => {
                    shared.fail(classify(&error));
                    return;
                }
            };
            if !response.status().is_success() {
                let code = response.status();
                shared.fail(TransportError::new("endpointStatus", format!("端点事件流返回 HTTP {code}")));
                return;
            }
            if !is_event_stream(&response) {
                shared.fail(TransportError::new("endpointProtocol", "端点事件流不是 text/event-stream"));
                return;
            }
            read_sse(&shared, response).await;
        });
    }

    fn spawn_reader(&self, response: reqwest::Response, end_code: &'static str) {
        let shared = Arc::clone(&self.shared);
        tokio::spawn(async move {
            read_sse(&shared, response).await;
            if !shared.closed.load(Ordering::SeqCst) {
                shared.fail(TransportError::new(end_code, "端点事件流已结束"));
            }
        });
    }
}

/// Read one event stream until it ends or the connection closes. `id:` is
/// deliberately ignored: this host never resumes an event stream from a last
/// event id (no replay).
async fn read_sse(shared: &Shared, mut response: reqwest::Response) {
    let mut data = String::new();
    let mut buffer: Vec<u8> = Vec::new();
    loop {
        if shared.closed.load(Ordering::SeqCst) {
            return;
        }
        let chunk = match response.chunk().await {
            Ok(Some(chunk)) => chunk,
            Ok(None) => break,
            Err(error) => {
                if !shared.closed.load(Ordering::SeqCst) {
                    shared.fail(TransportError::new("streamClosed", crate::acp::redact(&format!("端点事件流中断：{error}"))));
                }
                return;
            }
        };
        buffer.extend_from_slice(&chunk);
        while let Some(position) = buffer.iter().position(|byte| *byte == b'\n') {
            let line: Vec<u8> = buffer.drain(..=position).collect();
            let text = String::from_utf8_lossy(&line).into_owned();
            let trimmed = text.trim_end_matches(['\r', '\n']);
            if trimmed.is_empty() {
                if !data.is_empty() {
                    if !shared.queue.push(&data) {
                        shared.fail(TransportError::new("frameRejected", "端点事件流包含了不接受的消息"));
                        return;
                    }
                    data.clear();
                }
                continue;
            }
            if let Some(rest) = trimmed.strip_prefix("data:") {
                if !data.is_empty() {
                    data.push('\n');
                }
                data.push_str(rest.strip_prefix(' ').unwrap_or(rest));
            }
        }
    }
    if !data.is_empty() {
        shared.queue.push(&data);
    }
    if !shared.closed.load(Ordering::SeqCst) {
        shared.fail(TransportError::new("streamClosed", "端点事件流已结束"));
    }
}

fn push_sse_text(shared: &Shared, body: &str) {
    let mut data = String::new();
    for line in body.lines() {
        let trimmed = line.trim_end_matches('\r');
        if trimmed.is_empty() {
            if !data.is_empty() {
                shared.queue.push(&data);
                data.clear();
            }
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("data:") {
            if !data.is_empty() {
                data.push('\n');
            }
            data.push_str(rest.strip_prefix(' ').unwrap_or(rest));
        }
    }
    if !data.is_empty() {
        shared.queue.push(&data);
    }
}

fn header(response: &reqwest::Response, name: &str) -> Option<String> {
    let headers: &HeaderMap = response.headers();
    headers
        .get(name)
        .and_then(|value: &HeaderValue| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

fn is_event_stream(response: &reqwest::Response) -> bool {
    response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.to_ascii_lowercase().contains("text/event-stream"))
}

/// The agent's own wording from a JSON-RPC error body, redacted and bounded.
fn rpc_error_message(body: &str) -> String {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(body) else {
        return String::new();
    };
    value
        .get("error")
        .and_then(|error| error.get("message"))
        .and_then(|message| message.as_str())
        .map(|message| crate::acp::redact(message.chars().take(300).collect::<String>().as_str()))
        .unwrap_or_default()
}

/// Turn a request failure into the statement the view shows. A certificate or
/// identity problem is named, and is never retried with verification off.
fn classify(error: &reqwest::Error) -> TransportError {
    let text = crate::acp::redact(&error.to_string());
    if let Some(state) = tls_failure(&text) {
        let (code, message) = match state {
            "hostname" => ("endpointHostname", "端点证书与主机名不匹配，连接已中止"),
            "untrusted" => ("endpointCertificate", "端点证书不受系统信任，连接已中止"),
            _ => ("endpointTls", "端点 TLS 握手失败，连接已中止"),
        };
        return TransportError::certificate(code, format!("{message}：{text}"), state);
    }
    if error.is_timeout() {
        return TransportError::new("endpointTimeout", format!("端点响应超时：{text}"));
    }
    if error.is_connect() {
        return TransportError::new("endpointUnreachable", format!("无法连接端点：{text}"));
    }
    TransportError::new("endpointProtocol", format!("端点请求失败：{text}"))
}
