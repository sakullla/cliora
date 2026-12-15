//! The shared ordered JSON-RPC transport boundary (ADR-7).
//!
//! Every transport — a local child process, a POSIX SSH stdio child, a
//! Streamable HTTP endpoint or a WebSocket endpoint — hands the session layer
//! the same thing: one ordered stream of newline-delimited JSON-RPC frames in,
//! one ordered sink out, diagnostics that never carry a credential, and a
//! shutdown that stops it. Request correlation, version negotiation, ordering
//! guarantees and turn state stay in the shared connection kernel
//! ([`super`]): a transport never inspects a frame.
//!
//! An endpoint transport is a *configuration*, not a capability grant. Its URL
//! gives the conversation no file system and no terminal, locally or on a
//! target host (see [`super::services`]). Credentials for an endpoint are read
//! from the shared credential store at connect time and live only in memory for
//! the life of the connection: they never reach a snapshot, a diagnostic, a log
//! or an export, and no local secret-broker token is ever sent to an endpoint.

pub(crate) mod http;
pub(crate) mod ws;

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use url::{Host, Url};

/// The one path a Streamable HTTP or WebSocket endpoint answers on (RFD).
pub(crate) const ENDPOINT_PATH: &str = "/acp";
/// The connection a POST/GET/upgrade belongs to.
pub(crate) const HEADER_CONNECTION: &str = "acp-connection-id";
/// The protocol session a request, a response or a stream belongs to.
pub(crate) const HEADER_SESSION: &str = "acp-session-id";

const MAX_NAME_CHARS: usize = 120;
const MAX_URL_CHARS: usize = 2_048;

/// Which endpoint protocol a stored endpoint speaks.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum EndpointKind {
    /// Streamable HTTP: POST for writes, 202 plus SSE streams for responses.
    Http,
    /// One bidirectional frame stream over a GET upgrade on the same path.
    Websocket,
}

impl EndpointKind {
    pub fn key(self) -> &'static str {
        match self {
            Self::Http => "http",
            Self::Websocket => "websocket",
        }
    }
}

/// How an endpoint authenticates this client. The stored settings keep a
/// credential *reference*; the value is resolved per connection.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum EndpointAuthMode {
    #[default]
    None,
    /// `Authorization: Bearer <value>` from the shared credential store.
    Bearer,
}

impl EndpointAuthMode {
    pub fn key(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Bearer => "bearer",
        }
    }
}

/// What the settings screen stores for one endpoint. No credential value is
/// ever part of it.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpEndpointSettings {
    pub id: String,
    pub name: String,
    pub kind: EndpointKind,
    pub url: String,
    #[serde(default)]
    pub auth: EndpointAuthMode,
    /// The shared credential-store reference the Authorization header is built
    /// from. A reference, never a value.
    #[serde(default)]
    pub credential_reference: Option<String>,
    /// Loopback development peers may speak HTTP/2 without TLS. Non-loopback
    /// endpoints always negotiate HTTP/2 over TLS.
    #[serde(default)]
    pub http2_prior_knowledge: bool,
}

/// One validated endpoint, ready to connect. It carries the display facts the
/// settings screen and the diagnostics view show, and the credential reference
/// (not the credential).
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EndpointPlan {
    pub id: String,
    pub name: String,
    pub kind: EndpointKind,
    pub url: String,
    pub host: String,
    pub scheme: &'static str,
    pub secure: bool,
    pub loopback: bool,
    pub auth: EndpointAuthMode,
    pub credential_reference: Option<String>,
    pub http2_prior_knowledge: bool,
}

/// What the endpoint row shows without connecting.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EndpointSummary {
    pub id: String,
    pub name: String,
    pub kind: EndpointKind,
    pub url: String,
    pub host: String,
    pub scheme: &'static str,
    pub secure: bool,
    pub loopback: bool,
    pub auth: EndpointAuthMode,
    pub credential_reference: Option<String>,
    pub http2_prior_knowledge: bool,
}

impl From<&EndpointPlan> for EndpointSummary {
    fn from(plan: &EndpointPlan) -> Self {
        Self {
            id: plan.id.clone(),
            name: plan.name.clone(),
            kind: plan.kind,
            url: plan.url.clone(),
            host: plan.host.clone(),
            scheme: plan.scheme,
            secure: plan.secure,
            loopback: plan.loopback,
            auth: plan.auth,
            credential_reference: plan.credential_reference.clone(),
            http2_prior_knowledge: plan.http2_prior_knowledge,
        }
    }
}

fn is_loopback(url: &Url) -> bool {
    match url.host() {
        Some(Host::Ipv4(address)) => address.is_loopback(),
        Some(Host::Ipv6(address)) => address.is_loopback(),
        Some(Host::Domain(name)) => name.eq_ignore_ascii_case("localhost") || name.ends_with(".localhost"),
        None => false,
    }
}

/// Validate one stored endpoint. Every refusal names what to change; nothing is
/// corrected silently, and nothing downgrades transport security.
pub fn plan_endpoint(settings: &AcpEndpointSettings) -> Result<EndpointPlan, String> {
    let name = settings.name.trim();
    if name.is_empty() {
        return Err("端点名称不能为空".into());
    }
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(format!("端点名称最多 {MAX_NAME_CHARS} 个字符"));
    }
    let raw = settings.url.trim();
    if raw.is_empty() {
        return Err("端点地址不能为空".into());
    }
    if raw.chars().count() > MAX_URL_CHARS {
        return Err("端点地址过长".into());
    }
    let url = Url::parse(raw).map_err(|_| "端点地址不是有效的 URL，请填写 https://主机/acp".to_string())?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err("端点地址不能包含用户名或密码，请改用凭据引用".into());
    }
    if url.query().is_some() {
        return Err("端点地址不能带查询参数".into());
    }
    if url.fragment().is_some() {
        return Err("端点地址不能带片段".into());
    }
    if url.path() != ENDPOINT_PATH {
        return Err(format!("端点必须使用同一 {ENDPOINT_PATH} 路径"));
    }
    let secure = match url.scheme() {
        "https" => true,
        "http" => false,
        "wss" => true,
        "ws" => false,
        other => return Err(format!("不支持的端点协议：{other}，请使用 https 或 wss")),
    };
    let loopback = is_loopback(&url);
    if !loopback && !secure {
        return Err("非本机端点必须使用 https 或 wss，不接受明文连接".into());
    }
    match settings.kind {
        EndpointKind::Http => {
            if !url.scheme().starts_with("http") {
                return Err("HTTP 端点必须使用 https:// 地址（本机可用 http://）".into());
            }
        }
        EndpointKind::Websocket => {
            if url.scheme() != "wss" && (url.scheme() != "ws" || !loopback) {
                return Err("WebSocket 端点必须使用 wss:// 地址（本机可用 ws://）".into());
            }
        }
    }
    if settings.http2_prior_knowledge && (secure || !loopback) {
        return Err("只有本机明文端点可以跳过 HTTP/2 协商".into());
    }
    let reference = match settings.auth {
        EndpointAuthMode::None => None,
        EndpointAuthMode::Bearer => {
            let reference = settings.credential_reference.as_deref().map(str::trim).unwrap_or_default();
            if reference.is_empty() {
                return Err("选择凭据认证时必须指定凭据引用".into());
            }
            Some(reference.to_owned())
        }
    };
    let host = match url.host() {
        Some(Host::Ipv6(address)) => format!("[{address}]"),
        Some(host) => host.to_string(),
        None => return Err("端点地址缺少主机".into()),
    };
    let host = match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host,
    };
    let scheme = match url.scheme() {
        "https" | "wss" => "wss",
        _ => "ws",
    };
    Ok(EndpointPlan {
        id: settings.id.clone(),
        name: name.to_owned(),
        kind: settings.kind,
        url: url.to_string(),
        host,
        scheme,
        secure,
        loopback,
        auth: settings.auth,
        credential_reference: reference,
        http2_prior_knowledge: settings.http2_prior_knowledge,
    })
}

/// One connection-level problem, with stable identifiers the view translates.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TransportError {
    /// A stable code: endpointUnreachable, endpointCertificate,
    /// endpointHostname, endpointTls, endpointUnauthorized, endpointStatus,
    /// endpointProtocol, endpointNoCredential, streamClosed, frameRejected.
    pub code: &'static str,
    /// What happened, already redacted. Never a header or a credential.
    pub message: String,
    /// A certificate or host-identity problem never falls back to "ignore":
    /// the view says which one it was.
    pub certificate: Option<&'static str>,
}

impl TransportError {
    pub(crate) fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), certificate: None }
    }

    fn certificate(code: &'static str, message: impl Into<String>, state: &'static str) -> Self {
        Self { code, message: message.into(), certificate: Some(state) }
    }
}

/// The transport half of a connection, as the diagnostics view shows it: how
/// the session is carried, to which host, with which authentication, at which
/// generation, and the one error that broke it.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TransportStatus {
    /// stdio, sshStdio, http or websocket.
    pub kind: &'static str,
    /// local, remote or endpoint.
    pub target: &'static str,
    /// Stored endpoint id when `target == "endpoint"`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoint_id: Option<String>,
    pub name: Option<String>,
    pub host: Option<String>,
    pub scheme: Option<&'static str>,
    pub secure: Option<bool>,
    /// none or bearer.
    pub auth: &'static str,
    pub generation: u64,
    /// connecting, ready, reconnecting, closed or failed.
    pub phase: &'static str,
    pub error: Option<TransportError>,
}

impl TransportStatus {
    pub(crate) fn stdio(remote: bool, generation: u64) -> Self {
        Self {
            kind: if remote { "sshStdio" } else { "stdio" },
            target: if remote { "remote" } else { "local" },
            endpoint_id: None,
            name: None,
            host: None,
            scheme: None,
            secure: None,
            auth: "none",
            generation,
            phase: "ready",
            error: None,
        }
    }

    pub(crate) fn endpoint(plan: &EndpointPlan, generation: u64) -> Self {
        Self {
            kind: plan.kind.key(),
            target: "endpoint",
            endpoint_id: Some(plan.id.clone()),
            name: Some(plan.name.clone()),
            host: Some(plan.host.clone()),
            scheme: Some(plan.scheme),
            secure: Some(plan.secure),
            auth: plan.auth.key(),
            generation,
            phase: "connecting",
            error: None,
        }
    }
}

/// One frame source: an ordered queue the transport pushes complete frames
/// into and the session reads as a byte stream. A closed queue ends the
/// session's reader exactly like a closed child pipe.
pub(crate) struct FrameQueue {
    /// Dropped when the queue closes, so a session reader blocked on the queue
    /// wakes up exactly like one blocked on a closed child pipe.
    sender: Mutex<Option<Sender<Vec<u8>>>>,
    closed: AtomicBool,
}

pub(crate) struct QueueReader {
    receiver: Receiver<Vec<u8>>,
    pending: Vec<u8>,
}

pub(crate) fn frame_queue() -> (Arc<FrameQueue>, QueueReader) {
    let (sender, receiver) = channel();
    (
        Arc::new(FrameQueue { sender: Mutex::new(Some(sender)), closed: AtomicBool::new(false) }),
        QueueReader { receiver, pending: Vec::new() },
    )
}

impl FrameQueue {
    /// One frame, in arrival order. A batch is refused: the shared kernel only
    /// ever reads single JSON-RPC messages.
    pub(crate) fn push(&self, frame: &str) -> bool {
        if self.closed.load(Ordering::SeqCst) {
            return false;
        }
        let trimmed = frame.trim();
        if trimmed.is_empty() {
            return true;
        }
        if trimmed.starts_with('[') {
            // JSON-RPC batches are not used by this host in either direction.
            return false;
        }
        let sender = self.sender.lock().unwrap_or_else(|error| error.into_inner());
        match sender.as_ref() {
            Some(sender) => sender.send(trimmed.as_bytes().to_vec()).is_ok(),
            None => false,
        }
    }

    /// No further frames. The reader ends and the session settles like a
    /// closed transport; a late frame after this is dropped.
    pub(crate) fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        drop(self.sender.lock().unwrap_or_else(|error| error.into_inner()).take());
    }
}

impl std::io::Read for QueueReader {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        if !self.pending.is_empty() {
            let take = self.pending.len().min(out.len());
            out[..take].copy_from_slice(&self.pending[..take]);
            self.pending.drain(..take);
            return Ok(take);
        }
        match self.receiver.recv() {
            Ok(mut frame) => {
                frame.push(b'\n');
                let take = frame.len().min(out.len());
                out[..take].copy_from_slice(&frame[..take]);
                if take < frame.len() {
                    self.pending = frame[take..].to_vec();
                }
                Ok(take)
            }
            // The transport closed: the reader sees end of stream.
            Err(_) => Ok(0),
        }
    }
}

/// What one endpoint connection attempt produced: its ordered frames, its
/// writer, its shutdown and the live status the session publishes.
pub(crate) struct EndpointTransport {
    pub io: super::AcpIo,
    pub status: Arc<Mutex<TransportStatus>>,
    /// Binds the protocol session this connection now speaks, so that session's
    /// responses travel on its own stream. The transport reads no frame to learn
    /// it: the connection kernel says which session it established.
    pub bind: Arc<dyn Fn(Option<String>) + Send + Sync>,
}

/// Binds the protocol session a connection speaks, so its responses travel on
/// that session's own stream. The connection kernel supplies the id.
pub(crate) type EndpointBind = Arc<dyn Fn(Option<String>) + Send + Sync>;

/// The credential of one endpoint connection: read from the shared store at
/// connect time and dropped with the connection.
pub(crate) struct EndpointCredential(pub String);

impl EndpointCredential {
    /// The Authorization value. Never printed, never logged.
    pub(crate) fn authorization(&self) -> String {
        format!("Bearer {}", self.0)
    }
}

impl std::fmt::Debug for EndpointCredential {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("EndpointCredential(<已隐藏>)")
    }
}

/// What the layers above keep about an endpoint connection so a reconnect can
/// open a *new* generation: the validated plan and the credential, in memory.
#[derive(Clone)]
pub(crate) struct EndpointLink {
    pub plan: EndpointPlan,
    credential: Option<Arc<EndpointCredential>>,
}

impl EndpointLink {
    pub(crate) fn new(plan: EndpointPlan, credential: Option<EndpointCredential>) -> Self {
        Self { plan, credential: credential.map(Arc::new) }
    }

    pub(crate) fn credential(&self) -> Option<&EndpointCredential> {
        self.credential.as_deref()
    }
}

/// Open one endpoint connection of `generation`. A reconnect calls this again
/// with a higher generation: the previous generation's queue, streams and
/// writer are gone, so no unconfirmed write is replayed and no late frame of
/// the old connection reaches the new one.
pub(crate) fn open_endpoint(link: &EndpointLink, generation: u64) -> Result<EndpointTransport, String> {
    let plan = &link.plan;
    if plan.auth == EndpointAuthMode::Bearer && link.credential().is_none() {
        return Err("端点需要凭据认证，但共享凭据库没有提供该引用".into());
    }
    match plan.kind {
        EndpointKind::Http => http::open(plan, link.credential(), generation),
        EndpointKind::Websocket => ws::open(plan, link.credential(), generation),
    }
}

/// Classify a TLS/identity failure without ever retrying insecurely. The
/// stderr-free wording comes from the error chain, so the view can say what is
/// wrong with the certificate instead of "connection failed".
pub(crate) fn tls_failure(text: &str) -> Option<&'static str> {
    let lower = text.to_ascii_lowercase();
    if lower.contains("notvalidforname") || lower.contains("hostname") || lower.contains("dns name") {
        return Some("hostname");
    }
    if lower.contains("unknownissuer")
        || lower.contains("unknown issuer")
        || lower.contains("invalid peer certificate")
        || lower.contains("certificate")
    {
        return Some("untrusted");
    }
    if lower.contains("handshake") || lower.contains("tls") || lower.contains("ssl") {
        return Some("handshake");
    }
    None
}

/// The stable identity of one connection generation: every frame this
/// generation pushes is tagged, and a frame tagged with a generation the
/// session no longer runs is dropped instead of applied.
pub(crate) struct Generation(AtomicU64);

impl Generation {
    pub(crate) fn new(value: u64) -> Self {
        Self(AtomicU64::new(value))
    }

    pub(crate) fn current(&self) -> u64 {
        self.0.load(Ordering::SeqCst)
    }

    pub(crate) fn advance(&self) -> u64 {
        self.0.fetch_add(1, Ordering::SeqCst) + 1
    }
}

/// The SSE/form frame streams one connection started, so a second session id
/// adds one stream and never re-opens the connection stream.
#[derive(Default)]
pub(crate) struct Streams {
    pub connection: Mutex<bool>,
    pub sessions: Mutex<HashSet<String>>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transport_status_carries_endpoint_id_only_for_endpoints() {
        let stdio = TransportStatus::stdio(false, 1);
        assert_eq!(stdio.endpoint_id, None);

        let plan = plan_endpoint(&AcpEndpointSettings {
            id: "ep-alpha".into(),
            name: "Alpha".into(),
            kind: EndpointKind::Http,
            url: "https://agent.example.com/acp".into(),
            auth: EndpointAuthMode::None,
            credential_reference: None,
            http2_prior_knowledge: false,
        })
        .expect("endpoint plan");
        let status = TransportStatus::endpoint(&plan, 2);
        assert_eq!(status.endpoint_id.as_deref(), Some("ep-alpha"));
        assert_eq!(status.target, "endpoint");
    }
}
