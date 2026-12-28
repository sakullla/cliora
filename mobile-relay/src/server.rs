//! Async TCP/HTTP/WebSocket server for `cliora-mobile-relay` (`cliora-remote-v2`).
//!
//! Serves `GET /healthz` (plain HTTP JSON health probe), `GET /ws` (WebSocket upgrade),
//! `POST /webpush/deliver` (optional HMAC-authenticated opaque Web Push forwarder with
//! `Content-Length` and `Transfer-Encoding: chunked` support), and optional read-only
//! static Web/PWA companion assets (`--web-dir` / `CLIORA_RELAY_WEB_DIR`) on a single
//! TCP listener with HTTP/1.1 keep-alive, `ETag`/`304`, `gzip` compression, per-IP
//! pre-auth rate limiting, bounded 8 MiB frames, and deterministic heartbeat timeouts.

use std::io;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use mobile_protocol::{
    parse_forward_frame, ProtocolError, RelayErrorCode, RelayFrame, RelayRole,
    MAX_RELAY_CONN_ID_LEN, PROTOCOL_NAME,
};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch, Notify};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::error::Error as WsError;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, WebSocketConfig};
use tokio_tungstenite::tungstenite::Message;

use crate::config::{emit_log, LogLevel, RelayConfig, RelayError, TrustedProxySet};
use crate::hub::{
    encode_frame_unchecked, unix_timestamp_secs, CancelSignal, ConnectionPermit, OutboundItem,
    PeerRegistration, RelayHub, RelayMetricsSnapshot, RelayStats, UnauthPermit,
};
use crate::web::{accepts_gzip, StaticAssetResult, StaticWebDir};
use crate::webpush::{WebPushForwarder, WebPushMetricOutcome, MAX_WEBPUSH_BODY_BYTES};

/// Maximum HTTP request header size accepted before rejecting with `431`.
const MAX_HTTP_HEADER_BYTES: usize = 8 * 1024;

/// Maximum time allowed for flushing a final error + close frame to a peer before dropping TCP.
const FINAL_FLUSH_TIMEOUT: Duration = Duration::from_secs(2);

/// Maximum time allowed for writing a plain HTTP response (headers + optional body) to a peer.
const HTTP_RESPONSE_WRITE_TIMEOUT: Duration = Duration::from_secs(15);

/// Idle timeout between consecutive HTTP/1.1 keep-alive requests on one TCP socket.
const KEEP_ALIVE_IDLE_TIMEOUT: Duration = Duration::from_secs(30);

/// Maximum number of HTTP requests served on a single keep-alive TCP connection.
const MAX_KEEP_ALIVE_REQUESTS: usize = 100;

/// Security headers applied to all static Web/PWA companion responses (200 and 304).
const STATIC_SECURITY_HEADERS: &str = "\
X-Content-Type-Options: nosniff\r\n\
Referrer-Policy: no-referrer\r\n\
X-Frame-Options: DENY\r\n\
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss: http: https:; worker-src 'self'; frame-ancestors 'none'; base-uri 'self'\r\n";

/// OpenMetrics / Prometheus text exposition content type.
const OPENMETRICS_CONTENT_TYPE: &str = "text/plain; version=0.0.4; charset=utf-8";

/// JSON payload returned by `GET /healthz` (contains zero room IDs, client IDs, or payload data).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct HealthzPayload {
    pub status: String,
    pub protocol: String,
    pub uptime_secs: u64,
    pub active_rooms: usize,
    pub active_connections: usize,
    pub max_connections: usize,
    pub max_frame_bytes: usize,
    #[serde(default)]
    pub web_push_relay_enabled: bool,
}

impl HealthzPayload {
    fn from_stats(stats: RelayStats, web_push_relay_enabled: bool) -> Self {
        Self {
            status: "ok".to_owned(),
            protocol: PROTOCOL_NAME.to_owned(),
            uptime_secs: stats.uptime_secs,
            active_rooms: stats.active_rooms,
            active_connections: stats.active_connections,
            max_connections: stats.max_connections,
            max_frame_bytes: stats.max_frame_bytes,
            web_push_relay_enabled,
        }
    }
}

/// Entrypoint for binding and running `cliora-mobile-relay`.
pub struct RelayServer;

impl RelayServer {
    /// Validate `config`, bind the TCP listener, and spawn the background accept loop.
    ///
    /// Pass `127.0.0.1:0` in integration tests to bind an ephemeral local port and inspect
    /// the assigned address via [`RelayHandle::local_addr`] or [`RelayHandle::ws_url`].
    pub async fn bind(config: RelayConfig) -> Result<RelayHandle, RelayError> {
        config.validate()?;
        let static_web = config
            .web_dir
            .as_deref()
            .map(StaticWebDir::open)
            .transpose()?;
        let listener = TcpListener::bind(config.bind_addr).await?;
        let local_addr = listener.local_addr()?;
        let metrics_listener = match config.metrics_bind_addr {
            Some(addr) => Some(TcpListener::bind(addr).await?),
            None => None,
        };
        let metrics_addr = metrics_listener
            .as_ref()
            .map(TcpListener::local_addr)
            .transpose()?;
        let hub = Arc::new(RelayHub::new(config));
        let web_push = Arc::new(WebPushForwarder::new());
        let active_ws = ActiveWsTracker::default();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let loop_hub = Arc::clone(&hub);
        let loop_active_ws = active_ws.clone();
        let loop_shutdown = shutdown_rx.clone();
        let task = tokio::spawn(async move {
            accept_loop(
                listener,
                loop_hub,
                static_web,
                web_push,
                loop_active_ws,
                loop_shutdown,
            )
            .await;
        });

        let metrics_task = metrics_listener.map(|m_listener| {
            let m_hub = Arc::clone(&hub);
            let m_shutdown = shutdown_rx.clone();
            tokio::spawn(async move {
                metrics_accept_loop(m_listener, m_hub, m_shutdown).await;
            })
        });

        Ok(RelayHandle {
            local_addr,
            metrics_addr,
            hub,
            active_ws,
            shutdown_tx,
            task: Some(task),
            metrics_task,
        })
    }
}

/// Tracks active WebSocket connection tasks so graceful shutdown can flush `CloseCode::Away`
/// (`GoingAway`) frames before the relay process exits.
#[derive(Clone, Default)]
struct ActiveWsTracker {
    count: Arc<AtomicUsize>,
    zero_notify: Arc<Notify>,
}

impl ActiveWsTracker {
    fn enter(&self) -> ActiveWsGuard {
        self.count.fetch_add(1, Ordering::AcqRel);
        ActiveWsGuard {
            tracker: self.clone(),
        }
    }

    async fn wait_until_zero(&self) {
        loop {
            let notified = self.zero_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.count.load(Ordering::Acquire) == 0 {
                return;
            }
            notified.await;
        }
    }
}

struct ActiveWsGuard {
    tracker: ActiveWsTracker,
}

impl Drop for ActiveWsGuard {
    fn drop(&mut self) {
        if self.tracker.count.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.tracker.zero_notify.notify_waiters();
        }
    }
}

/// Handle to a running `cliora-mobile-relay` instance.
pub struct RelayHandle {
    local_addr: SocketAddr,
    metrics_addr: Option<SocketAddr>,
    hub: Arc<RelayHub>,
    active_ws: ActiveWsTracker,
    shutdown_tx: watch::Sender<bool>,
    task: Option<JoinHandle<()>>,
    metrics_task: Option<JoinHandle<()>>,
}

impl RelayHandle {
    /// Local socket address the relay is listening on.
    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    /// Local socket address the optional OpenMetrics `/metrics` listener is bound to.
    pub fn metrics_addr(&self) -> Option<SocketAddr> {
        self.metrics_addr
    }

    /// Plain HTTP URL (`http://<metrics_addr>/metrics`) when `--metrics-bind` is configured.
    pub fn metrics_url(&self) -> Option<String> {
        self.metrics_addr
            .map(|addr| format!("http://{addr}/metrics"))
    }

    /// WebSocket URL (`ws://<addr>/ws`) for connecting desktop hosts and mobile clients.
    pub fn ws_url(&self) -> String {
        format!("ws://{}/ws", self.local_addr)
    }

    /// Plain HTTP URL (`http://<addr>/healthz`) for health checks.
    pub fn healthz_url(&self) -> String {
        format!("http://{}/healthz", self.local_addr)
    }

    /// Current non-sensitive health and capacity counters.
    pub fn stats(&self) -> RelayStats {
        self.hub.stats()
    }

    /// Current aggregate operational metrics snapshot (zero PII or secrets).
    pub fn metrics(&self) -> RelayMetricsSnapshot {
        self.hub.metrics_snapshot()
    }

    /// Signal graceful shutdown, wait for accept loops to stop, and allow active WebSocket
    /// peers a bounded window to flush `CloseCode::Away` (`GoingAway`) close frames.
    pub async fn shutdown(mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
        if let Some(metrics_task) = self.metrics_task.take() {
            let _ = metrics_task.await;
        }
        let _ = tokio::time::timeout(
            FINAL_FLUSH_TIMEOUT + Duration::from_millis(500),
            self.active_ws.wait_until_zero(),
        )
        .await;
    }
}

impl Drop for RelayHandle {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(task) = self.task.take() {
            task.abort();
        }
        if let Some(metrics_task) = self.metrics_task.take() {
            metrics_task.abort();
        }
    }
}

async fn accept_loop(
    listener: TcpListener,
    hub: Arc<RelayHub>,
    static_web: Option<StaticWebDir>,
    web_push: Arc<WebPushForwarder>,
    active_ws: ActiveWsTracker,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    loop {
        tokio::select! {
            biased;

            res = shutdown_rx.changed() => {
                if res.is_err() || *shutdown_rx.borrow() {
                    break;
                }
            }
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, peer_addr)) => {
                        let _ = stream.set_nodelay(true);
                        let conn_hub = Arc::clone(&hub);
                        let conn_web = static_web.clone();
                        let conn_wp = Arc::clone(&web_push);
                        let conn_active_ws = active_ws.clone();
                        let conn_shutdown = shutdown_rx.clone();
                        tokio::spawn(async move {
                            handle_tcp_connection(
                                stream,
                                peer_addr.ip(),
                                conn_hub,
                                conn_web,
                                conn_wp,
                                conn_active_ws,
                                conn_shutdown,
                            )
                            .await;
                        });
                    }
                    Err(err) => {
                        // Brief backoff on transient OS errors (e.g., EMFILE) to avoid tight CPU spin.
                        let cfg = hub.config();
                        emit_log(
                            cfg.log_format,
                            cfg.log_level,
                            LogLevel::Error,
                            "accept_error",
                            &[("err", &err.to_string())],
                        );
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
            }
        }
    }
}

async fn metrics_accept_loop(
    listener: TcpListener,
    hub: Arc<RelayHub>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    loop {
        tokio::select! {
            biased;

            res = shutdown_rx.changed() => {
                if res.is_err() || *shutdown_rx.borrow() {
                    break;
                }
            }
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, _peer_addr)) => {
                        let _ = stream.set_nodelay(true);
                        let conn_hub = Arc::clone(&hub);
                        let conn_shutdown = shutdown_rx.clone();
                        tokio::spawn(async move {
                            handle_metrics_connection(stream, conn_hub, conn_shutdown).await;
                        });
                    }
                    Err(err) => {
                        let cfg = hub.config();
                        emit_log(
                            cfg.log_format,
                            cfg.log_level,
                            LogLevel::Error,
                            "metrics_accept_error",
                            &[("err", &err.to_string())],
                        );
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
            }
        }
    }
}

async fn handle_metrics_connection(
    mut stream: TcpStream,
    hub: Arc<RelayHub>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let mut read_buf = Vec::with_capacity(512);
    let read_timeout = hub.config().auth_timeout;

    let sep = tokio::select! {
        _ = shutdown_rx.changed() => {
            if *shutdown_rx.borrow() {
                return;
            }
            return;
        }
        res = tokio::time::timeout(read_timeout, read_http_header_buffered(&mut stream, &mut read_buf)) => {
            match res {
                Ok(Ok(HeaderReadResult::Complete(sep))) => sep,
                Ok(Ok(HeaderReadResult::TooLarge)) => {
                    let _ = write_http_response(
                        &mut stream,
                        "431 Request Header Fields Too Large",
                        Some("text/plain; charset=utf-8"),
                        "",
                        b"header too large\n",
                        true,
                        false,
                    )
                    .await;
                    return;
                }
                Ok(Ok(HeaderReadResult::Eof)) | Ok(Err(_)) | Err(_) => return,
            }
        }
    };

    let Some(req) = parse_request_head(&read_buf[..sep]) else {
        let _ = write_http_response(
            &mut stream,
            "400 Bad Request",
            Some("text/plain; charset=utf-8"),
            "",
            b"bad request\n",
            true,
            false,
        )
        .await;
        return;
    };

    if req.path == "/metrics" {
        if req.method == "GET" || req.method == "HEAD" {
            let body = hub.render_openmetrics();
            let _ = write_http_response(
                &mut stream,
                "200 OK",
                Some(OPENMETRICS_CONTENT_TYPE),
                "X-Content-Type-Options: nosniff\r\n",
                body.as_bytes(),
                req.method == "GET",
                false,
            )
            .await;
        } else {
            let _ = write_http_response(
                &mut stream,
                "405 Method Not Allowed",
                Some("text/plain; charset=utf-8"),
                "Allow: GET, HEAD\r\n",
                b"method not allowed\n",
                true,
                false,
            )
            .await;
        }
    } else {
        let _ = write_http_response(
            &mut stream,
            "404 Not Found",
            Some("text/plain; charset=utf-8"),
            "",
            b"not found\n",
            req.method != "HEAD",
            false,
        )
        .await;
    }
}

enum HeaderReadResult {
    /// Index of the `\r\n\r\n` delimiter in `buf` (header bytes are `&buf[..sep]`).
    Complete(usize),
    Eof,
    TooLarge,
}

async fn read_http_header_buffered(
    stream: &mut TcpStream,
    buf: &mut Vec<u8>,
) -> io::Result<HeaderReadResult> {
    if let Some(sep) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
        return Ok(HeaderReadResult::Complete(sep));
    }
    if buf.len() >= MAX_HTTP_HEADER_BYTES {
        return Ok(HeaderReadResult::TooLarge);
    }

    let mut chunk = [0u8; 2048];
    loop {
        let remaining = MAX_HTTP_HEADER_BYTES.saturating_sub(buf.len());
        if remaining == 0 {
            return Ok(HeaderReadResult::TooLarge);
        }
        let read_len = chunk.len().min(remaining);
        let n = stream.read(&mut chunk[..read_len]).await?;
        if n == 0 {
            return Ok(HeaderReadResult::Eof);
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(sep) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            return Ok(HeaderReadResult::Complete(sep));
        }
        if buf.len() >= MAX_HTTP_HEADER_BYTES {
            return Ok(HeaderReadResult::TooLarge);
        }
    }
}

type HeaderList = Vec<(String, String)>;

struct ParsedRequestHead {
    method: String,
    path: String,
    http_version: String,
    headers: HeaderList,
}

fn parse_request_head(header_block: &[u8]) -> Option<ParsedRequestHead> {
    let text = std::str::from_utf8(header_block).ok()?;
    let mut lines = text.split("\r\n");
    let first_line = lines.next()?;
    let mut parts = first_line.split_whitespace();
    let method = parts.next()?.to_owned();
    let target = parts.next()?;
    let http_version = parts.next()?.to_owned();
    if !http_version.starts_with("HTTP/1.") {
        return None;
    }
    let path = target.split('?').next().unwrap_or(target).to_owned();
    let mut headers = Vec::new();
    for line in lines {
        if let Some((name, val)) = line.split_once(':') {
            headers.push((name.trim().to_owned(), val.trim().to_owned()));
        }
    }
    Some(ParsedRequestHead {
        method,
        path,
        http_version,
        headers,
    })
}

fn find_header<'a>(headers: &'a [(String, String)], name_lower: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name_lower))
        .map(|(_, v)| v.trim())
}

/// Extract the effective client IP for per-IP rate limiting.
///
/// Only when `peer_ip` matches `trusted_proxies` are all `X-Forwarded-For` header lines merged
/// and traversed right-to-left, skipping trusted proxy hops until the first untrusted IP is found.
/// Untrusted peers, missing/malformed headers, or all-trusted chains always fall back to the
/// canonicalized TCP `peer_ip` so forged headers cannot bypass rate limits.
pub(crate) fn extract_client_ip(
    peer_ip: IpAddr,
    headers: &[(String, String)],
    trusted_proxies: &TrustedProxySet,
) -> IpAddr {
    let canonical_peer = TrustedProxySet::canonical_ip(peer_ip);
    if trusted_proxies.is_empty() || !trusted_proxies.contains(peer_ip) {
        return canonical_peer;
    }

    let mut hops: Vec<&str> = Vec::new();
    for (name, value) in headers {
        if name.eq_ignore_ascii_case("x-forwarded-for") {
            for part in value.split(',') {
                hops.push(part.trim());
            }
        }
    }

    for hop in hops.into_iter().rev() {
        let normalized = hop
            .strip_prefix('[')
            .and_then(|s| s.strip_suffix(']'))
            .unwrap_or(hop);
        let Ok(parsed_ip) = normalized.parse::<IpAddr>() else {
            return canonical_peer;
        };
        let canonical_hop = TrustedProxySet::canonical_ip(parsed_ip);
        if trusted_proxies.contains(canonical_hop) {
            continue;
        }
        return canonical_hop;
    }

    canonical_peer
}

fn parse_strict_content_length(val: &str) -> Option<usize> {
    if val.is_empty() || !val.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    val.parse::<usize>().ok()
}

/// Returns `true` if the HTTP request headers indicate any possibility of an unconsumed body
/// (any `Transfer-Encoding`, multiple/invalid `Content-Length`, or non-zero `Content-Length`).
fn request_may_carry_body(headers: &[(String, String)]) -> bool {
    if headers
        .iter()
        .any(|(k, _)| k.eq_ignore_ascii_case("transfer-encoding"))
    {
        return true;
    }
    let mut content_lengths = headers
        .iter()
        .filter(|(k, _)| k.eq_ignore_ascii_case("content-length"))
        .map(|(_, v)| v.trim());
    if let Some(first) = content_lengths.next() {
        if content_lengths.next().is_some() {
            return true;
        }
        if parse_strict_content_length(first) != Some(0) {
            return true;
        }
    }
    false
}

fn wants_keep_alive(req: &ParsedRequestHead, remaining_requests: usize) -> bool {
    if remaining_requests == 0 {
        return false;
    }
    let mut has_close = false;
    let mut has_keep_alive = false;
    for (k, v) in &req.headers {
        if k.eq_ignore_ascii_case("connection") {
            for tok in v.split(',') {
                let trimmed = tok.trim();
                if trimmed.eq_ignore_ascii_case("close") {
                    has_close = true;
                } else if trimmed.eq_ignore_ascii_case("keep-alive") {
                    has_keep_alive = true;
                }
            }
        }
    }
    if req.http_version == "HTTP/1.1" {
        !has_close
    } else {
        has_keep_alive && !has_close
    }
}

async fn write_http_response(
    stream: &mut TcpStream,
    status_line: &str,
    content_type: Option<&str>,
    extra_headers: &str,
    body: &[u8],
    send_body: bool,
    keep_alive: bool,
) -> bool {
    write_http_response_with_cache(
        stream,
        status_line,
        content_type,
        "no-store",
        extra_headers,
        body.len() as u64,
        body,
        send_body,
        keep_alive,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn write_http_response_with_cache(
    stream: &mut TcpStream,
    status_line: &str,
    content_type: Option<&str>,
    cache_control: &str,
    extra_headers: &str,
    content_length: u64,
    body: &[u8],
    send_body: bool,
    keep_alive: bool,
) -> bool {
    let conn_header = if keep_alive {
        "Connection: keep-alive\r\nKeep-Alive: timeout=30, max=100\r\n"
    } else {
        "Connection: close\r\n"
    };
    let mut response = format!(
        "HTTP/1.1 {status_line}\r\nCache-Control: {cache_control}\r\n{conn_header}"
    );
    if let Some(ct) = content_type {
        response.push_str(&format!("Content-Type: {ct}\r\n"));
    }
    if !extra_headers.is_empty() {
        response.push_str(extra_headers);
    }
    if !status_line.starts_with("304 ") {
        response.push_str(&format!("Content-Length: {content_length}\r\n"));
    }
    response.push_str("\r\n");

    let write_ok = tokio::time::timeout(HTTP_RESPONSE_WRITE_TIMEOUT, async {
        stream.write_all(response.as_bytes()).await?;
        if send_body && !body.is_empty() {
            stream.write_all(body).await?;
        }
        stream.flush().await?;
        if !keep_alive {
            let _ = stream.shutdown().await;
        }
        Ok::<(), io::Error>(())
    })
    .await
    .is_ok_and(|res| res.is_ok());

    write_ok && keep_alive
}

/// Async stream wrapper that replays already-read HTTP upgrade bytes before reading from `inner`.
struct PrefixedStream<S> {
    prefix: Vec<u8>,
    pos: usize,
    inner: S,
}

impl<S> PrefixedStream<S> {
    fn new(prefix: Vec<u8>, inner: S) -> Self {
        Self {
            prefix,
            pos: 0,
            inner,
        }
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for PrefixedStream<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if self.pos < self.prefix.len() {
            let remaining = &self.prefix[self.pos..];
            let to_copy = remaining.len().min(buf.remaining());
            buf.put_slice(&remaining[..to_copy]);
            self.pos += to_copy;
            if self.pos >= self.prefix.len() {
                self.prefix = Vec::new();
                self.pos = 0;
            }
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for PrefixedStream<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

async fn handle_tcp_connection(
    mut stream: TcpStream,
    peer_ip: IpAddr,
    hub: Arc<RelayHub>,
    static_web: Option<StaticWebDir>,
    web_push: Arc<WebPushForwarder>,
    active_ws: ActiveWsTracker,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let auth_timeout = hub.config().auth_timeout;
    let mut read_buf = Vec::with_capacity(1024);

    for request_idx in 0..MAX_KEEP_ALIVE_REQUESTS {
        let read_timeout = if request_idx == 0 {
            auth_timeout
        } else {
            KEEP_ALIVE_IDLE_TIMEOUT
        };

        let sep = tokio::select! {
            res = shutdown_rx.changed() => {
                if res.is_err() || *shutdown_rx.borrow() {
                    return;
                }
                continue;
            }
            res = tokio::time::timeout(read_timeout, read_http_header_buffered(&mut stream, &mut read_buf)) => {
                match res {
                    Ok(Ok(HeaderReadResult::Complete(sep))) => sep,
                    Ok(Ok(HeaderReadResult::TooLarge)) => {
                        let _ = write_http_response(
                            &mut stream,
                            "431 Request Header Fields Too Large",
                            Some("application/json"),
                            "",
                            br#"{"error":"header_too_large"}"#,
                            true,
                            false,
                        )
                        .await;
                        return;
                    }
                    Ok(Ok(HeaderReadResult::Eof)) | Ok(Err(_)) | Err(_) => return,
                }
            }
        };

        let Some(req) = parse_request_head(&read_buf[..sep]) else {
            let _ = write_http_response(
                &mut stream,
                "400 Bad Request",
                Some("application/json"),
                "",
                br#"{"error":"bad_request"}"#,
                true,
                false,
            )
            .await;
            return;
        };

        // Pre-auth per-IP rate limiting applies to `/ws`, `/webpush/deliver`, and HTTP requests
        // (leaving `/healthz` probes exempt so load-balancer health checks never flap).
        let client_ip = extract_client_ip(peer_ip, &req.headers, &hub.config().trusted_proxies);
        if req.path != "/healthz" && !hub.check_ip_rate_limit(client_ip) {
            hub.record_rate_limited();
            let cfg = hub.config();
            emit_log(
                cfg.log_format,
                cfg.log_level,
                LogLevel::Warn,
                "rate_limited",
                &[("reason", "ip_bucket")],
            );
            let _ = write_http_response(
                &mut stream,
                "429 Too Many Requests",
                Some("application/json"),
                "Retry-After: 1\r\n",
                br#"{"error":"rate_limited"}"#,
                req.method != "HEAD",
                false,
            )
            .await;
            return;
        }

        let remaining = MAX_KEEP_ALIVE_REQUESTS.saturating_sub(request_idx + 1);
        let keep_alive = wants_keep_alive(&req, remaining);

        if req.path == "/ws" {
            if req.method != "GET" {
                let _ = write_http_response(
                    &mut stream,
                    "405 Method Not Allowed",
                    Some("application/json"),
                    "Allow: GET\r\n",
                    br#"{"error":"method_not_allowed"}"#,
                    true,
                    false,
                )
                .await;
                return;
            }

            let Some(permit) = hub.try_acquire_connection() else {
                let _ = write_http_response(
                    &mut stream,
                    "503 Service Unavailable",
                    Some("application/json"),
                    "",
                    br#"{"error":"connection_limit_reached"}"#,
                    true,
                    false,
                )
                .await;
                return;
            };

            let Some(unauth_permit) = hub.try_acquire_unauthenticated() else {
                hub.record_rate_limited();
                let cfg = hub.config();
                emit_log(
                    cfg.log_format,
                    cfg.log_level,
                    LogLevel::Warn,
                    "rate_limited",
                    &[("reason", "unauthenticated_limit")],
                );
                let _ = write_http_response(
                    &mut stream,
                    "429 Too Many Requests",
                    Some("application/json"),
                    "Retry-After: 1\r\n",
                    br#"{"error":"unauthenticated_limit_reached"}"#,
                    true,
                    false,
                )
                .await;
                return;
            };

            let max_frame_bytes = hub.config().max_frame_bytes;
            let ws_config = WebSocketConfig::default()
                .max_message_size(Some(max_frame_bytes))
                .max_frame_size(Some(max_frame_bytes))
                .max_write_buffer_size(max_frame_bytes.saturating_mul(2).max(256 * 1024));

            let _ws_guard = active_ws.enter();
            let prefixed = PrefixedStream::new(read_buf, stream);
            let ws_stream = match tokio::time::timeout(
                auth_timeout,
                tokio_tungstenite::accept_async_with_config(prefixed, Some(ws_config)),
            )
            .await
            {
                Ok(Ok(ws)) => ws,
                Ok(Err(_)) | Err(_) => return,
            };

            handle_ws_connection(ws_stream, hub, permit, unauth_permit, shutdown_rx).await;
            return;
        }

        // Consume header block from `read_buf`, leaving any body/next-request bytes intact.
        read_buf.drain(..sep + 4);

        let continue_conn = match req.path.as_str() {
            "/healthz" => {
                if req.method == "GET" || req.method == "HEAD" {
                    let route_keep_alive = keep_alive && !request_may_carry_body(&req.headers);
                    let payload =
                        HealthzPayload::from_stats(hub.stats(), hub.config().enable_web_push);
                    let body = serde_json::to_vec(&payload).unwrap_or_else(|_| b"{}".to_vec());
                    write_http_response(
                        &mut stream,
                        "200 OK",
                        Some("application/json"),
                        "",
                        &body,
                        req.method == "GET",
                        route_keep_alive,
                    )
                    .await
                } else {
                    write_http_response(
                        &mut stream,
                        "405 Method Not Allowed",
                        Some("application/json"),
                        "Allow: GET, HEAD\r\n",
                        br#"{"error":"method_not_allowed"}"#,
                        true,
                        false,
                    )
                    .await
                }
            }
            "/webpush/deliver" => {
                if req.method != "POST" {
                    write_http_response(
                        &mut stream,
                        "405 Method Not Allowed",
                        Some("application/json"),
                        "Allow: POST\r\n",
                        br#"{"error":"method_not_allowed"}"#,
                        true,
                        false,
                    )
                    .await
                } else {
                    handle_web_push_http(
                        &mut stream,
                        &req.headers,
                        &mut read_buf,
                        &hub,
                        &web_push,
                        keep_alive,
                    )
                    .await
                }
            }
            _ => {
                if let Some(ref web_dir) = static_web {
                    if req.method != "GET" && req.method != "HEAD" {
                        write_http_response(
                            &mut stream,
                            "405 Method Not Allowed",
                            Some("application/json"),
                            "Allow: GET, HEAD\r\n",
                            br#"{"error":"method_not_allowed"}"#,
                            true,
                            false,
                        )
                        .await
                    } else {
                        let route_keep_alive =
                            keep_alive && !request_may_carry_body(&req.headers);
                        let include_body = req.method == "GET";
                        let accept_gzip =
                            accepts_gzip(find_header(&req.headers, "accept-encoding"));
                        let if_none_match =
                            find_header(&req.headers, "if-none-match").map(str::to_owned);
                        match web_dir
                            .resolve_and_read(&req.path, include_body, accept_gzip, if_none_match)
                            .await
                        {
                            StaticAssetResult::Found {
                                content_type,
                                cache_control,
                                etag,
                                content_encoding,
                                vary_accept_encoding,
                                content_length,
                                body,
                            } => {
                                let mut extra = String::with_capacity(STATIC_SECURITY_HEADERS.len() + 96);
                                extra.push_str(STATIC_SECURITY_HEADERS);
                                extra.push_str(&format!("ETag: {etag}\r\n"));
                                if let Some(enc) = content_encoding {
                                    extra.push_str(&format!("Content-Encoding: {enc}\r\n"));
                                }
                                if vary_accept_encoding {
                                    extra.push_str("Vary: Accept-Encoding\r\n");
                                }
                                write_http_response_with_cache(
                                    &mut stream,
                                    "200 OK",
                                    Some(content_type),
                                    cache_control,
                                    &extra,
                                    content_length,
                                    &body,
                                    include_body,
                                    route_keep_alive,
                                )
                                .await
                            }
                            StaticAssetResult::NotModified {
                                cache_control,
                                etag,
                                vary_accept_encoding,
                            } => {
                                let mut extra = String::with_capacity(STATIC_SECURITY_HEADERS.len() + 64);
                                extra.push_str(STATIC_SECURITY_HEADERS);
                                extra.push_str(&format!("ETag: {etag}\r\n"));
                                if vary_accept_encoding {
                                    extra.push_str("Vary: Accept-Encoding\r\n");
                                }
                                write_http_response_with_cache(
                                    &mut stream,
                                    "304 Not Modified",
                                    None,
                                    cache_control,
                                    &extra,
                                    0,
                                    &[],
                                    false,
                                    route_keep_alive,
                                )
                                .await
                            }
                            StaticAssetResult::TooLarge => {
                                write_http_response(
                                    &mut stream,
                                    "413 Payload Too Large",
                                    Some("application/json"),
                                    "X-Content-Type-Options: nosniff\r\n",
                                    br#"{"error":"asset_too_large"}"#,
                                    include_body,
                                    false,
                                )
                                .await
                            }
                            StaticAssetResult::NotFound => {
                                write_http_response(
                                    &mut stream,
                                    "404 Not Found",
                                    Some("application/json"),
                                    "X-Content-Type-Options: nosniff\r\n",
                                    br#"{"error":"not_found"}"#,
                                    include_body,
                                    route_keep_alive,
                                )
                                .await
                            }
                        }
                    }
                } else {
                    let route_keep_alive = keep_alive
                        && (req.method == "GET" || req.method == "HEAD")
                        && !request_may_carry_body(&req.headers);
                    write_http_response(
                        &mut stream,
                        "404 Not Found",
                        Some("application/json"),
                        "",
                        br#"{"error":"not_found"}"#,
                        req.method != "HEAD",
                        route_keep_alive,
                    )
                    .await
                }
            }
        };

        if !continue_conn {
            return;
        }
    }
}

struct RegistrationGuard {
    hub: Arc<RelayHub>,
    peer: PeerRegistration,
    reason: &'static str,
}

impl Drop for RegistrationGuard {
    fn drop(&mut self) {
        self.hub.unregister(&self.peer, self.reason);
    }
}

/// Ensures the per-connection writer task can never outlive `handle_ws_connection` or leak
/// sockets/buffers after `ConnectionPermit` is released.
struct AbortOnDrop(Option<JoinHandle<()>>);

impl AbortOnDrop {
    fn new(handle: JoinHandle<()>) -> Self {
        Self(Some(handle))
    }

    async fn abort_and_wait(mut self) {
        if let Some(handle) = self.0.take() {
            handle.abort();
            let _ = handle.await;
        }
    }

    async fn finish_or_abort(mut self, timeout: Duration) {
        if let Some(mut handle) = self.0.take() {
            if tokio::time::timeout(timeout, &mut handle).await.is_err() {
                handle.abort();
                let _ = handle.await;
            }
        }
    }
}

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        if let Some(handle) = self.0.take() {
            handle.abort();
        }
    }
}

type RelayWsStream = tokio_tungstenite::WebSocketStream<PrefixedStream<TcpStream>>;

async fn send_error_and_close(
    ws: &mut RelayWsStream,
    code: RelayErrorCode,
    message: impl Into<String>,
    close_code: CloseCode,
    close_reason: &'static str,
) {
    let encoded = encode_frame_unchecked(&RelayFrame::Error {
        code,
        message: message.into(),
    });
    let _ = tokio::time::timeout(FINAL_FLUSH_TIMEOUT, async {
        let _ = ws.send(Message::Binary(encoded)).await;
        let _ = ws
            .send(Message::Close(Some(CloseFrame {
                code: close_code,
                reason: close_reason.into(),
            })))
            .await;
        let _ = ws.flush().await;
    })
    .await;
}

async fn send_close_only(
    ws: &mut RelayWsStream,
    close_code: CloseCode,
    close_reason: &'static str,
) {
    let _ = tokio::time::timeout(FINAL_FLUSH_TIMEOUT, async {
        let _ = ws
            .send(Message::Close(Some(CloseFrame {
                code: close_code,
                reason: close_reason.into(),
            })))
            .await;
        let _ = ws.flush().await;
    })
    .await;
}

async fn handle_ws_connection(
    mut ws: RelayWsStream,
    hub: Arc<RelayHub>,
    _permit: ConnectionPermit,
    unauth_permit: UnauthPermit,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let config = hub.config().clone();
    if *shutdown_rx.borrow() {
        send_close_only(&mut ws, CloseCode::Away, "relay_shutting_down").await;
        return;
    }

    // Phase 1: Wait for the initial authenticated `RelayFrame::Register`.
    let register_result = tokio::select! {
        biased;
        res = shutdown_rx.changed() => {
            if res.is_err() || *shutdown_rx.borrow() {
                send_close_only(&mut ws, CloseCode::Away, "relay_shutting_down").await;
                return;
            }
            tokio::time::timeout(
                config.auth_timeout,
                read_register_frame(&mut ws, config.max_frame_bytes),
            )
            .await
        }
        res = tokio::time::timeout(
            config.auth_timeout,
            read_register_frame(&mut ws, config.max_frame_bytes),
        ) => res,
    };

    let register = match register_result {
        Ok(Ok(reg)) => reg,
        Ok(Err((code, msg, close_code, reason))) => {
            hub.record_auth_failed();
            emit_log(
                config.log_format,
                config.log_level,
                LogLevel::Warn,
                "auth_failed",
                &[("reason", reason)],
            );
            send_error_and_close(&mut ws, code, msg, close_code, reason).await;
            return;
        }
        Err(_) => {
            hub.record_auth_failed();
            emit_log(
                config.log_format,
                config.log_level,
                LogLevel::Warn,
                "auth_failed",
                &[("reason", "registration_timeout")],
            );
            send_error_and_close(
                &mut ws,
                RelayErrorCode::Timeout,
                "registration timed out",
                CloseCode::Policy,
                "registration_timeout",
            )
            .await;
            return;
        }
    };

    let queue_cap = config
        .outbound_queue_capacity
        .max(config.max_clients_per_room.saturating_add(1));
    let (outbound_tx, mut outbound_rx) = mpsc::channel::<OutboundItem>(queue_cap);
    let (cancel_tx, mut cancel_rx) = watch::channel(CancelSignal::None);

    let peer = match hub.register(register, outbound_tx.clone(), cancel_tx.clone()) {
        Ok(peer) => {
            emit_log(
                config.log_format,
                config.log_level,
                LogLevel::Debug,
                "auth_ok",
                &[(
                    "role",
                    match peer.role {
                        RelayRole::Host => "host",
                        RelayRole::Client => "client",
                    },
                )],
            );
            peer
        }
        Err((code, msg)) => {
            emit_log(
                config.log_format,
                config.log_level,
                LogLevel::Warn,
                "register_rejected",
                &[("code", relay_error_code_label(code))],
            );
            let close_code = match code {
                RelayErrorCode::RoomFull
                | RelayErrorCode::HostAlreadyConnected
                | RelayErrorCode::RateLimited => CloseCode::Again,
                RelayErrorCode::ProtocolVersionMismatch => CloseCode::Protocol,
                _ => CloseCode::Policy,
            };
            send_error_and_close(&mut ws, code, msg, close_code, "register_rejected").await;
            return;
        }
    };

    // Registration succeeded: release the pre-auth handshake slot immediately!
    drop(unauth_permit);

    // Unconditional RAII cleanup guarantees `HostOffline` / `ClientDisconnected` is always sent
    // (unless this host was already atomically preempted by a newer generation).
    let mut guard = RegistrationGuard {
        hub: Arc::clone(&hub),
        peer: peer.clone(),
        reason: "disconnected",
    };

    let (mut ws_sink, mut ws_rx) = ws.split();
    let writer_cancel = cancel_tx.clone();
    let write_timeout = config.heartbeat_timeout;

    let writer_guard = AbortOnDrop::new(tokio::spawn(async move {
        while let Some(item) = outbound_rx.recv().await {
            match item {
                OutboundItem::Binary(bytes) => {
                    let send_res =
                        tokio::time::timeout(write_timeout, ws_sink.send(Message::Binary(bytes)))
                            .await;
                    if !matches!(send_res, Ok(Ok(()))) {
                        let _ = writer_cancel.send(CancelSignal::ForceClose);
                        break;
                    }
                }
                OutboundItem::CloseWithError {
                    frame,
                    close_code,
                    reason,
                } => {
                    let _ = tokio::time::timeout(FINAL_FLUSH_TIMEOUT, async {
                        let _ = ws_sink.send(Message::Binary(frame)).await;
                        let _ = ws_sink
                            .send(Message::Close(Some(CloseFrame {
                                code: close_code,
                                reason: reason.into(),
                            })))
                            .await;
                        let _ = ws_sink.flush().await;
                    })
                    .await;
                    break;
                }
                OutboundItem::Close { close_code, reason } => {
                    let _ = tokio::time::timeout(FINAL_FLUSH_TIMEOUT, async {
                        let _ = ws_sink
                            .send(Message::Close(Some(CloseFrame {
                                code: close_code,
                                reason: reason.into(),
                            })))
                            .await;
                        let _ = ws_sink.flush().await;
                    })
                    .await;
                    break;
                }
            }
        }
        let _ = tokio::time::timeout(FINAL_FLUSH_TIMEOUT, ws_sink.close()).await;
    }));

    // Phase 2: Active opaque ciphertext routing + heartbeat liveness loop.
    let mut last_activity = Instant::now();
    let mut heartbeat_tick = tokio::time::interval_at(
        tokio::time::Instant::now() + config.heartbeat_interval,
        config.heartbeat_interval,
    );
    heartbeat_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut flush_final = false;

    loop {
        if *shutdown_rx.borrow() {
            guard.reason = "relay_shutting_down";
            flush_final = tokio::time::timeout(
                Duration::from_millis(200),
                outbound_tx.send(OutboundItem::Close {
                    close_code: CloseCode::Away,
                    reason: "relay_shutting_down",
                }),
            )
            .await
            .is_ok();
            break;
        }
        let idle_deadline =
            tokio::time::Instant::from_std(last_activity + config.heartbeat_timeout);

        tokio::select! {
            biased;

            res = shutdown_rx.changed() => {
                if res.is_err() || *shutdown_rx.borrow() {
                    guard.reason = "relay_shutting_down";
                    flush_final = tokio::time::timeout(
                        Duration::from_millis(200),
                        outbound_tx.send(OutboundItem::Close {
                            close_code: CloseCode::Away,
                            reason: "relay_shutting_down",
                        }),
                    )
                    .await
                    .is_ok();
                    break;
                }
            }
            _ = cancel_rx.changed() => {
                match *cancel_rx.borrow() {
                    CancelSignal::None => {}
                    CancelSignal::ForceClose => {
                        guard.reason = "slow_consumer_or_write_error";
                        break;
                    }
                    CancelSignal::ReplacedFlush => {
                        guard.reason = "host_replaced";
                        flush_final = true;
                        break;
                    }
                    CancelSignal::ClientKickedFlush => {
                        guard.reason = "disconnected_by_host";
                        flush_final = true;
                        break;
                    }
                }
            }
            _ = tokio::time::sleep_until(idle_deadline) => {
                guard.reason = "heartbeat_timeout";
                let err_frame = encode_frame_unchecked(&RelayFrame::Error {
                    code: RelayErrorCode::Timeout,
                    message: "heartbeat idle timeout".to_owned(),
                });
                flush_final = outbound_tx
                    .try_send(OutboundItem::CloseWithError {
                        frame: err_frame,
                        close_code: CloseCode::Policy,
                        reason: "heartbeat_timeout",
                    })
                    .is_ok();
                break;
            }
            _ = heartbeat_tick.tick() => {
                let ping = encode_frame_unchecked(&RelayFrame::Ping {
                    timestamp: unix_timestamp_secs(),
                });
                match outbound_tx.try_send(OutboundItem::Binary(ping)) {
                    Ok(()) => {}
                    Err(mpsc::error::TrySendError::Full(_)) => {
                        hub.record_slow_consumer_disconnect();
                        guard.reason = "heartbeat_send_failed";
                        break;
                    }
                    Err(mpsc::error::TrySendError::Closed(_)) => {
                        guard.reason = "heartbeat_send_failed";
                        break;
                    }
                }
            }
            next_msg = ws_rx.next() => {
                match next_msg {
                    Some(Ok(Message::Binary(bytes))) => {
                        last_activity = Instant::now();
                        if bytes.len() > config.max_frame_bytes {
                            guard.reason = "frame_too_large";
                            let err_frame = encode_frame_unchecked(&RelayFrame::Error {
                                code: RelayErrorCode::FrameTooLarge,
                                message: format!(
                                    "frame size {} exceeds limit {}",
                                    bytes.len(),
                                    config.max_frame_bytes
                                ),
                            });
                            flush_final = outbound_tx
                                .try_send(OutboundItem::CloseWithError {
                                    frame: err_frame,
                                    close_code: CloseCode::Size,
                                    reason: "frame_too_large",
                                })
                                .is_ok();
                            break;
                        }

                        // Zero-copy fast path for `RelayFrame::Forward` (avoids copying up to 8 MiB payloads).
                        match parse_forward_frame(&bytes) {
                            Ok(Some((conn_id, payload))) => {
                                let route_res =
                                    hub.route_forward_bytes(&peer, bytes.clone(), conn_id, payload);
                                if let Err((code, message)) = route_res {
                                    if code == RelayErrorCode::HostReplaced {
                                        guard.reason = "host_replaced";
                                        let err_frame = encode_frame_unchecked(&RelayFrame::Error {
                                            code,
                                            message,
                                        });
                                        let queued = outbound_tx
                                            .try_send(OutboundItem::CloseWithError {
                                                frame: err_frame,
                                                close_code: CloseCode::Policy,
                                                reason: "host_replaced",
                                            })
                                            .is_ok();
                                        flush_final = queued
                                            || *cancel_rx.borrow() == CancelSignal::ReplacedFlush;
                                        break;
                                    }
                                    let encoded = encode_frame_unchecked(&RelayFrame::Error {
                                        code,
                                        message,
                                    });
                                    if outbound_tx.try_send(OutboundItem::Binary(encoded)).is_err() {
                                        guard.reason = "outbound_queue_full";
                                        break;
                                    }
                                }
                                continue;
                            }
                            Ok(None) => {}
                            Err(ProtocolError::FrameTooLarge { len, max }) => {
                                guard.reason = "frame_too_large";
                                let err_frame = encode_frame_unchecked(&RelayFrame::Error {
                                    code: RelayErrorCode::FrameTooLarge,
                                    message: format!("frame size {len} exceeds limit {max}"),
                                });
                                flush_final = outbound_tx
                                    .try_send(OutboundItem::CloseWithError {
                                        frame: err_frame,
                                        close_code: CloseCode::Size,
                                        reason: "frame_too_large",
                                    })
                                    .is_ok();
                                break;
                            }
                            Err(err) => {
                                guard.reason = "protocol_error";
                                let err_frame = encode_frame_unchecked(&RelayFrame::Error {
                                    code: RelayErrorCode::ProtocolError,
                                    message: err.to_string(),
                                });
                                flush_final = outbound_tx
                                    .try_send(OutboundItem::CloseWithError {
                                        frame: err_frame,
                                        close_code: CloseCode::Protocol,
                                        reason: "invalid_frame",
                                    })
                                    .is_ok();
                                break;
                            }
                        }

                        match RelayFrame::decode(&bytes) {
                            Ok(RelayFrame::Ping { timestamp }) => {
                                let pong = encode_frame_unchecked(&RelayFrame::Pong { timestamp });
                                match outbound_tx.try_send(OutboundItem::Binary(pong)) {
                                    Ok(()) => {}
                                    Err(mpsc::error::TrySendError::Full(_)) => {
                                        hub.record_slow_consumer_disconnect();
                                        guard.reason = "outbound_queue_full";
                                        break;
                                    }
                                    Err(mpsc::error::TrySendError::Closed(_)) => {
                                        guard.reason = "outbound_queue_full";
                                        break;
                                    }
                                }
                            }
                            Ok(RelayFrame::Pong { .. }) => {
                                // `last_activity` already refreshed above.
                            }
                            Ok(RelayFrame::ClientDisconnected {
                                room_id, conn_id, ..
                            }) if peer.role == RelayRole::Host => {
                                if room_id != peer.room_id
                                    || conn_id.is_empty()
                                    || conn_id.len() > MAX_RELAY_CONN_ID_LEN
                                    || conn_id.chars().any(char::is_control)
                                {
                                    guard.reason = "protocol_error";
                                    let err_frame = encode_frame_unchecked(&RelayFrame::Error {
                                        code: RelayErrorCode::ProtocolError,
                                        message: "invalid client_disconnected control frame"
                                            .to_owned(),
                                    });
                                    flush_final = outbound_tx
                                        .try_send(OutboundItem::CloseWithError {
                                            frame: err_frame,
                                            close_code: CloseCode::Protocol,
                                            reason: "protocol_error",
                                        })
                                        .is_ok();
                                    break;
                                }
                                match hub.disconnect_client_by_host(&peer, &conn_id) {
                                    Ok(disconnected) => {
                                        emit_log(
                                            config.log_format,
                                            config.log_level,
                                            LogLevel::Debug,
                                            "host_directed_client_disconnect",
                                            &[(
                                                "disconnected",
                                                if disconnected { "true" } else { "false" },
                                            )],
                                        );
                                    }
                                    Err((code, message)) => {
                                        if code == RelayErrorCode::HostReplaced {
                                            guard.reason = "host_replaced";
                                            let err_frame =
                                                encode_frame_unchecked(&RelayFrame::Error {
                                                    code,
                                                    message,
                                                });
                                            let queued = outbound_tx
                                                .try_send(OutboundItem::CloseWithError {
                                                    frame: err_frame,
                                                    close_code: CloseCode::Policy,
                                                    reason: "host_replaced",
                                                })
                                                .is_ok();
                                            flush_final = queued
                                                || *cancel_rx.borrow()
                                                    == CancelSignal::ReplacedFlush;
                                            break;
                                        }
                                        let encoded =
                                            encode_frame_unchecked(&RelayFrame::Error {
                                                code,
                                                message,
                                            });
                                        if outbound_tx
                                            .try_send(OutboundItem::Binary(encoded))
                                            .is_err()
                                        {
                                            guard.reason = "outbound_queue_full";
                                            break;
                                        }
                                    }
                                }
                            }
                            Ok(_) => {
                                guard.reason = "protocol_error";
                                let err_frame = encode_frame_unchecked(&RelayFrame::Error {
                                    code: RelayErrorCode::ProtocolError,
                                    message: "unexpected control frame after registration".to_owned(),
                                });
                                flush_final = outbound_tx
                                    .try_send(OutboundItem::CloseWithError {
                                        frame: err_frame,
                                        close_code: CloseCode::Protocol,
                                        reason: "protocol_error",
                                    })
                                    .is_ok();
                                break;
                            }
                            Err(ProtocolError::FrameTooLarge { len, max }) => {
                                guard.reason = "frame_too_large";
                                let err_frame = encode_frame_unchecked(&RelayFrame::Error {
                                    code: RelayErrorCode::FrameTooLarge,
                                    message: format!("frame size {len} exceeds limit {max}"),
                                });
                                flush_final = outbound_tx
                                    .try_send(OutboundItem::CloseWithError {
                                        frame: err_frame,
                                        close_code: CloseCode::Size,
                                        reason: "frame_too_large",
                                    })
                                    .is_ok();
                                break;
                            }
                            Err(err) => {
                                guard.reason = "protocol_error";
                                let err_frame = encode_frame_unchecked(&RelayFrame::Error {
                                    code: RelayErrorCode::ProtocolError,
                                    message: err.to_string(),
                                });
                                flush_final = outbound_tx
                                    .try_send(OutboundItem::CloseWithError {
                                        frame: err_frame,
                                        close_code: CloseCode::Protocol,
                                        reason: "invalid_frame",
                                    })
                                    .is_ok();
                                break;
                            }
                        }
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => {
                        last_activity = Instant::now();
                    }
                    Some(Ok(Message::Close(_))) => {
                        guard.reason = "peer_closed";
                        flush_final = true;
                        break;
                    }
                    Some(Ok(Message::Text(_))) => {
                        guard.reason = "protocol_error";
                        let err_frame = encode_frame_unchecked(&RelayFrame::Error {
                            code: RelayErrorCode::ProtocolError,
                            message: "text WebSocket frames are not supported; use binary RelayFrame".to_owned(),
                        });
                        flush_final = outbound_tx
                            .try_send(OutboundItem::CloseWithError {
                                frame: err_frame,
                                close_code: CloseCode::Unsupported,
                                reason: "binary_required",
                            })
                            .is_ok();
                        break;
                    }
                    Some(Ok(Message::Frame(_))) => {}
                    Some(Err(WsError::Capacity(_))) => {
                        guard.reason = "frame_too_large";
                        let err_frame = encode_frame_unchecked(&RelayFrame::Error {
                            code: RelayErrorCode::FrameTooLarge,
                            message: format!(
                                "WebSocket frame exceeded maximum size ({} bytes)",
                                config.max_frame_bytes
                            ),
                        });
                        flush_final = outbound_tx
                            .try_send(OutboundItem::CloseWithError {
                                frame: err_frame,
                                close_code: CloseCode::Size,
                                reason: "frame_too_large",
                            })
                            .is_ok();
                        break;
                    }
                    Some(Err(_)) => {
                        guard.reason = "transport_error";
                        break;
                    }
                    None => {
                        guard.reason = "eof";
                        break;
                    }
                }
            }
        }
    }

    // Unregister immediately so peers learn of `HostOffline` / `ClientDisconnected` without
    // waiting for final TCP close flushing, then deterministically terminate `writer_guard`
    // BEFORE returning and dropping `_permit` (`ConnectionPermit`).
    let exit_reason = guard.reason;
    drop(guard);
    drop(outbound_tx);
    if flush_final {
        writer_guard.finish_or_abort(FINAL_FLUSH_TIMEOUT).await;
        // Briefly drain any in-flight peer frames after sending our Close frame + TCP FIN so the
        // OS TCP stack does not emit a TCP RST (which on Windows discards unread error/goodbye
        // frames like `HostReplaced` still sitting in the peer's receive buffer).
        if matches!(
            exit_reason,
            "host_replaced" | "disconnected_by_host" | "relay_shutting_down"
        ) {
            let _ = tokio::time::timeout(Duration::from_millis(250), async {
                while let Some(item) = ws_rx.next().await {
                    if matches!(item, Ok(Message::Close(_)) | Err(_)) {
                        break;
                    }
                }
            })
            .await;
        }
    } else {
        writer_guard.abort_and_wait().await;
    }
    drop(ws_rx);

    match exit_reason {
        "slow_consumer_or_write_error" | "outbound_queue_full" | "heartbeat_send_failed" => {
            emit_log(
                config.log_format,
                config.log_level,
                LogLevel::Warn,
                "peer_force_closed",
                &[("reason", exit_reason)],
            );
        }
        "host_replaced" => {
            emit_log(
                config.log_format,
                config.log_level,
                LogLevel::Warn,
                "host_preempted",
                &[("reason", exit_reason)],
            );
        }
        "disconnected_by_host" => {
            emit_log(
                config.log_format,
                config.log_level,
                LogLevel::Debug,
                "client_disconnected_by_host",
                &[("reason", exit_reason)],
            );
        }
        _ => {}
    }
}

async fn read_register_frame(
    ws: &mut RelayWsStream,
    max_frame_bytes: usize,
) -> Result<mobile_protocol::RelayRegister, (RelayErrorCode, String, CloseCode, &'static str)> {
    while let Some(item) = ws.next().await {
        match item {
            Ok(Message::Binary(bytes)) => {
                if bytes.len() > max_frame_bytes {
                    return Err((
                        RelayErrorCode::FrameTooLarge,
                        format!(
                            "register frame size {} exceeds limit {max_frame_bytes}",
                            bytes.len()
                        ),
                        CloseCode::Size,
                        "frame_too_large",
                    ));
                }
                match RelayFrame::decode(&bytes) {
                    Ok(RelayFrame::Register(reg)) => return Ok(reg),
                    Ok(_) => {
                        return Err((
                            RelayErrorCode::ProtocolError,
                            "first frame must be RelayFrame::Register".to_owned(),
                            CloseCode::Protocol,
                            "register_required",
                        ));
                    }
                    Err(ProtocolError::FrameTooLarge { len, max }) => {
                        return Err((
                            RelayErrorCode::FrameTooLarge,
                            format!("frame size {len} exceeds limit {max}"),
                            CloseCode::Size,
                            "frame_too_large",
                        ));
                    }
                    Err(err) => {
                        return Err((
                            RelayErrorCode::ProtocolError,
                            format!("invalid register frame: {err}"),
                            CloseCode::Protocol,
                            "invalid_frame",
                        ));
                    }
                }
            }
            Ok(Message::Ping(payload)) => {
                let _ = ws.send(Message::Pong(payload)).await;
            }
            Ok(Message::Pong(_) | Message::Frame(_)) => {}
            Ok(Message::Text(_)) => {
                return Err((
                    RelayErrorCode::ProtocolError,
                    "first frame must be binary RelayFrame::Register".to_owned(),
                    CloseCode::Unsupported,
                    "binary_required",
                ));
            }
            Ok(Message::Close(_)) => {
                return Err((
                    RelayErrorCode::ProtocolError,
                    "connection closed before registration".to_owned(),
                    CloseCode::Normal,
                    "closed",
                ));
            }
            Err(WsError::Capacity(_)) => {
                return Err((
                    RelayErrorCode::FrameTooLarge,
                    format!("register frame exceeded maximum size ({max_frame_bytes} bytes)"),
                    CloseCode::Size,
                    "frame_too_large",
                ));
            }
            Err(err) => {
                return Err((
                    RelayErrorCode::ProtocolError,
                    format!("WebSocket error before registration: {err}"),
                    CloseCode::Protocol,
                    "ws_error",
                ));
            }
        }
    }

    Err((
        RelayErrorCode::ProtocolError,
        "EOF before registration".to_owned(),
        CloseCode::Normal,
        "eof",
    ))
}

enum BodyReadError {
    BadRequest(&'static str),
    TooLarge,
    Timeout,
}

async fn read_crlf_line(
    stream: &mut TcpStream,
    buf: &mut Vec<u8>,
    deadline: tokio::time::Instant,
    max_line_len: usize,
) -> Result<Vec<u8>, BodyReadError> {
    loop {
        if let Some(pos) = buf.windows(2).position(|w| w == b"\r\n") {
            if pos > max_line_len {
                return Err(BodyReadError::BadRequest("malformed_chunked_encoding"));
            }
            let line = buf[..pos].to_vec();
            buf.drain(..pos + 2);
            return Ok(line);
        }
        if buf.len() > max_line_len + 1
            || (buf.len() == max_line_len + 1 && buf[max_line_len] != b'\r')
        {
            return Err(BodyReadError::BadRequest("malformed_chunked_encoding"));
        }
        let mut tmp = [0u8; 1024];
        match tokio::time::timeout_at(deadline, stream.read(&mut tmp)).await {
            Ok(Ok(0)) | Ok(Err(_)) | Err(_) => return Err(BodyReadError::Timeout),
            Ok(Ok(n)) => buf.extend_from_slice(&tmp[..n]),
        }
    }
}

async fn read_exact_buffered(
    stream: &mut TcpStream,
    buf: &mut Vec<u8>,
    len: usize,
    deadline: tokio::time::Instant,
) -> Result<Vec<u8>, BodyReadError> {
    while buf.len() < len {
        let mut tmp = [0u8; 2048];
        let want = (len - buf.len()).min(tmp.len());
        match tokio::time::timeout_at(deadline, stream.read(&mut tmp[..want])).await {
            Ok(Ok(0)) | Ok(Err(_)) | Err(_) => return Err(BodyReadError::Timeout),
            Ok(Ok(n)) => buf.extend_from_slice(&tmp[..n]),
        }
    }
    let out = buf[..len].to_vec();
    buf.drain(..len);
    Ok(out)
}

async fn read_chunked_body(
    stream: &mut TcpStream,
    buf: &mut Vec<u8>,
    max_bytes: usize,
    timeout: Duration,
) -> Result<Vec<u8>, BodyReadError> {
    let deadline = tokio::time::Instant::now() + timeout;
    let mut body = Vec::new();
    let mut trailer_bytes = 0usize;

    loop {
        let size_line_bytes = read_crlf_line(stream, buf, deadline, 256).await?;
        let size_line = std::str::from_utf8(&size_line_bytes)
            .map_err(|_| BodyReadError::BadRequest("malformed_chunked_encoding"))?;
        let hex_part = size_line.split(';').next().unwrap_or("").trim();
        if hex_part.is_empty()
            || hex_part.len() > 16
            || !hex_part.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(BodyReadError::BadRequest("malformed_chunked_encoding"));
        }
        let chunk_size = usize::from_str_radix(hex_part, 16)
            .map_err(|_| BodyReadError::BadRequest("malformed_chunked_encoding"))?;

        if chunk_size == 0 {
            // Drain optional trailer lines until the terminating empty line `\r\n`.
            loop {
                let trailer = read_crlf_line(stream, buf, deadline, 1024).await?;
                if trailer.is_empty() {
                    return Ok(body);
                }
                trailer_bytes = trailer_bytes.saturating_add(trailer.len() + 2);
                if trailer_bytes > MAX_HTTP_HEADER_BYTES {
                    return Err(BodyReadError::BadRequest("malformed_chunked_encoding"));
                }
            }
        }

        if body.len().saturating_add(chunk_size) > max_bytes {
            return Err(BodyReadError::TooLarge);
        }

        let chunk_data = read_exact_buffered(stream, buf, chunk_size, deadline).await?;
        body.extend_from_slice(&chunk_data);

        let crlf = read_exact_buffered(stream, buf, 2, deadline).await?;
        if crlf != b"\r\n" {
            return Err(BodyReadError::BadRequest("malformed_chunked_encoding"));
        }
    }
}

async fn handle_web_push_http(
    stream: &mut TcpStream,
    headers: &[(String, String)],
    read_buf: &mut Vec<u8>,
    hub: &RelayHub,
    forwarder: &WebPushForwarder,
    keep_alive: bool,
) -> bool {
    let transfer_encodings: Vec<&str> = headers
        .iter()
        .filter(|(k, _)| k.eq_ignore_ascii_case("transfer-encoding"))
        .map(|(_, v)| v.trim())
        .collect();
    let content_lengths: Vec<&str> = headers
        .iter()
        .filter(|(k, _)| k.eq_ignore_ascii_case("content-length"))
        .map(|(_, v)| v.trim())
        .collect();

    // RFC 9112 request-smuggling defense: reject conflicting Transfer-Encoding + Content-Length.
    if !transfer_encodings.is_empty() && !content_lengths.is_empty() {
        return write_http_response(
            stream,
            "400 Bad Request",
            Some("application/json"),
            "",
            br#"{"ok":false,"error":"conflicting_framing_headers"}"#,
            true,
            false,
        )
        .await;
    }

    // RFC 9112 §6.3: reject multiple Content-Length headers outright.
    if content_lengths.len() > 1 {
        return write_http_response(
            stream,
            "400 Bad Request",
            Some("application/json"),
            "",
            br#"{"ok":false,"error":"duplicate_content_length"}"#,
            true,
            false,
        )
        .await;
    }

    let is_chunked = if transfer_encodings.is_empty() {
        false
    } else if transfer_encodings.len() == 1
        && transfer_encodings[0].eq_ignore_ascii_case("chunked")
    {
        true
    } else {
        return write_http_response(
            stream,
            "400 Bad Request",
            Some("application/json"),
            "",
            br#"{"ok":false,"error":"unsupported_transfer_encoding"}"#,
            true,
            false,
        )
        .await;
    };

    let read_timeout = hub.config().auth_timeout;
    let body = if is_chunked {
        match read_chunked_body(stream, read_buf, MAX_WEBPUSH_BODY_BYTES, read_timeout).await {
            Ok(bytes) => bytes,
            Err(BodyReadError::TooLarge) => {
                return write_http_response(
                    stream,
                    "413 Payload Too Large",
                    Some("application/json"),
                    "",
                    br#"{"ok":false,"error":"payload_too_large"}"#,
                    true,
                    false,
                )
                .await;
            }
            Err(BodyReadError::BadRequest(code)) => {
                let err_body = format!("{{\"ok\":false,\"error\":\"{code}\"}}");
                return write_http_response(
                    stream,
                    "400 Bad Request",
                    Some("application/json"),
                    "",
                    err_body.as_bytes(),
                    true,
                    false,
                )
                .await;
            }
            Err(BodyReadError::Timeout) => {
                return write_http_response(
                    stream,
                    "408 Request Timeout",
                    Some("application/json"),
                    "",
                    br#"{"ok":false,"error":"body_read_timeout"}"#,
                    true,
                    false,
                )
                .await;
            }
        }
    } else {
        let content_length: usize = match content_lengths.first().copied() {
            Some(v) => match parse_strict_content_length(v) {
                Some(n) => n,
                None => {
                    return write_http_response(
                        stream,
                        "400 Bad Request",
                        Some("application/json"),
                        "",
                        br#"{"ok":false,"error":"invalid_content_length"}"#,
                        true,
                        false,
                    )
                    .await;
                }
            },
            None => 0,
        };

        if content_length > MAX_WEBPUSH_BODY_BYTES {
            return write_http_response(
                stream,
                "413 Payload Too Large",
                Some("application/json"),
                "",
                br#"{"ok":false,"error":"payload_too_large"}"#,
                true,
                false,
            )
            .await;
        }

        let deadline = tokio::time::Instant::now() + read_timeout;
        match read_exact_buffered(stream, read_buf, content_length, deadline).await {
            Ok(bytes) => bytes,
            Err(_) => {
                return write_http_response(
                    stream,
                    "408 Request Timeout",
                    Some("application/json"),
                    "",
                    br#"{"ok":false,"error":"body_read_timeout"}"#,
                    true,
                    false,
                )
                .await;
            }
        }
    };

    let (status_code, resp, outcome) = forwarder
        .handle_deliver_with_outcome(hub.config(), headers, &body)
        .await;
    let cfg = hub.config();
    match outcome {
        WebPushMetricOutcome::AuthFailed => {
            hub.record_auth_failed();
            emit_log(
                cfg.log_format,
                cfg.log_level,
                LogLevel::Warn,
                "webpush_auth_failed",
                &[("status", "401")],
            );
        }
        WebPushMetricOutcome::NonceReplayed => {
            hub.record_nonce_replayed();
            hub.record_auth_failed();
            emit_log(
                cfg.log_format,
                cfg.log_level,
                LogLevel::Warn,
                "webpush_nonce_replayed",
                &[("status", "401")],
            );
        }
        WebPushMetricOutcome::DeliveredOk => {
            hub.record_webpush_ok();
            emit_log(
                cfg.log_format,
                cfg.log_level,
                LogLevel::Debug,
                "webpush_delivered",
                &[("outcome", "ok")],
            );
        }
        WebPushMetricOutcome::DeliveredGone => {
            hub.record_webpush_gone();
            emit_log(
                cfg.log_format,
                cfg.log_level,
                LogLevel::Debug,
                "webpush_delivered",
                &[("outcome", "gone")],
            );
        }
        WebPushMetricOutcome::DeliveredFailed => {
            hub.record_webpush_failed();
            emit_log(
                cfg.log_format,
                cfg.log_level,
                LogLevel::Warn,
                "webpush_delivery_failed",
                &[("outcome", "failed")],
            );
        }
        WebPushMetricOutcome::Disabled | WebPushMetricOutcome::BadRequest => {}
    }
    let status_line = match status_code {
        200 => "200 OK",
        400 => "400 Bad Request",
        401 => "401 Unauthorized",
        404 => "404 Not Found",
        _ => "500 Internal Server Error",
    };
    let encoded = serde_json::to_vec(&resp).unwrap_or_else(|_| b"{}".to_vec());
    write_http_response(
        stream,
        status_line,
        Some("application/json"),
        "X-Content-Type-Options: nosniff\r\n",
        &encoded,
        true,
        keep_alive,
    )
    .await
}

fn relay_error_code_label(code: RelayErrorCode) -> &'static str {
    match code {
        RelayErrorCode::ProtocolVersionMismatch => "protocol_version_mismatch",
        RelayErrorCode::AuthFailed => "auth_failed",
        RelayErrorCode::RoomFull => "room_full",
        RelayErrorCode::HostAlreadyConnected => "host_already_connected",
        RelayErrorCode::HostReplaced => "host_replaced",
        RelayErrorCode::HostOffline => "host_offline",
        RelayErrorCode::ClientNotFound => "client_not_found",
        RelayErrorCode::FrameTooLarge => "frame_too_large",
        RelayErrorCode::RateLimited => "rate_limited",
        RelayErrorCode::ProtocolError => "protocol_error",
        RelayErrorCode::Timeout => "timeout",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_client_ip_honors_trusted_proxies_right_to_left_and_ignores_spoofing() {
        let trusted = TrustedProxySet::parse_list("127.0.0.1/32, 10.0.0.0/8, ::1/128, fc00::/7")
            .expect("parse trusted proxies");
        let empty = TrustedProxySet::default();

        // Untrusted peer (or empty trusted set) ALWAYS ignores forged XFF headers.
        let spoofed = vec![("X-Forwarded-For".to_owned(), "203.0.113.9".to_owned())];
        assert_eq!(
            extract_client_ip("127.0.0.1".parse().unwrap(), &spoofed, &empty),
            "127.0.0.1".parse::<IpAddr>().unwrap()
        );
        assert_eq!(
            extract_client_ip("198.51.100.77".parse().unwrap(), &spoofed, &trusted),
            "198.51.100.77".parse::<IpAddr>().unwrap()
        );

        // Multi-line X-Forwarded-For is merged in order and walked right-to-left, skipping
        // trusted proxy hops and ignoring client-spoofed prefix values.
        let multi = vec![
            (
                "X-Forwarded-For".to_owned(),
                "garbage, 198.51.100.1, 203.0.113.42".to_owned(),
            ),
            ("x-forwarded-for".to_owned(), "10.0.0.5, 127.0.0.1".to_owned()),
        ];
        assert_eq!(
            extract_client_ip("127.0.0.1".parse().unwrap(), &multi, &trusted),
            "203.0.113.42".parse::<IpAddr>().unwrap()
        );

        // IPv4-mapped IPv6 peer matches IPv4 trusted proxy CIDR and extracts real client IP.
        assert_eq!(
            extract_client_ip("::ffff:127.0.0.1".parse().unwrap(), &multi, &trusted),
            "203.0.113.42".parse::<IpAddr>().unwrap()
        );

        // IPv6 trusted proxy chain extracts real IPv6 client IP.
        let ipv6_xff = vec![(
            "X-Forwarded-For".to_owned(),
            "2001:db8::99, fd00::10".to_owned(),
        )];
        assert_eq!(
            extract_client_ip("::1".parse().unwrap(), &ipv6_xff, &trusted),
            "2001:db8::99".parse::<IpAddr>().unwrap()
        );

        // Malformed rightmost XFF hop falls back safely to peer IP.
        let malformed = vec![("X-Forwarded-For".to_owned(), "not-an-ip".to_owned())];
        assert_eq!(
            extract_client_ip("127.0.0.1".parse().unwrap(), &malformed, &trusted),
            "127.0.0.1".parse::<IpAddr>().unwrap()
        );

        // All-trusted XFF chain falls back to canonical peer IP.
        let all_trusted = vec![("X-Forwarded-For".to_owned(), "10.1.2.3, 127.0.0.1".to_owned())];
        assert_eq!(
            extract_client_ip("127.0.0.1".parse().unwrap(), &all_trusted, &trusted),
            "127.0.0.1".parse::<IpAddr>().unwrap()
        );
    }

    #[tokio::test]
    async fn graceful_shutdown_flushes_going_away_close_frame_to_active_peers() {
        let room_id = "shutdown-room";
        let token = b"relay-shutdown-test-secret-32-bytes";
        let config = RelayConfig::with_static_token("127.0.0.1:0".parse().unwrap(), token.to_vec());
        let server = RelayServer::bind(config).await.expect("bind relay server");
        let addr = server.local_addr();
        let ws_url = server.ws_url();

        async fn connect_and_register(
            addr: SocketAddr,
            ws_url: &str,
            room_id: &str,
            token: &[u8],
            role: RelayRole,
            nonce: &str,
        ) -> tokio_tungstenite::WebSocketStream<TcpStream> {
            let tcp = TcpStream::connect(addr).await.expect("connect tcp");
            let (mut ws, _) = tokio_tungstenite::client_async(ws_url, tcp)
                .await
                .expect("connect ws");
            let reg = mobile_protocol::RelayRegister::build(
                token,
                room_id,
                role,
                None,
                if role == RelayRole::Host { 1 } else { 0 },
                unix_timestamp_secs(),
                nonce.to_owned(),
            )
            .expect("build register");
            ws.send(Message::Binary(
                RelayFrame::Register(reg)
                    .encode()
                    .expect("encode register")
                    .into(),
            ))
            .await
            .expect("send register");
            let msg = tokio::time::timeout(Duration::from_secs(2), ws.next())
                .await
                .expect("register ack timeout")
                .expect("register ack item")
                .expect("register ack ws ok");
            let Message::Binary(bytes) = msg else {
                panic!("expected binary Registered frame, got {msg:?}");
            };
            assert!(matches!(
                RelayFrame::decode(&bytes).expect("decode registered"),
                RelayFrame::Registered(_)
            ));
            ws
        }

        let mut host_ws =
            connect_and_register(addr, &ws_url, room_id, token, RelayRole::Host, "nonce-host-1")
                .await;
        let mut client_ws = connect_and_register(
            addr,
            &ws_url,
            room_id,
            token,
            RelayRole::Client,
            "nonce-client-1",
        )
        .await;

        // Trigger graceful shutdown while both host and client sockets are active.
        let shutdown_task = tokio::spawn(async move {
            server.shutdown().await;
        });

        async fn expect_going_away(ws: &mut tokio_tungstenite::WebSocketStream<TcpStream>) {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
            loop {
                let item = tokio::time::timeout_at(deadline, ws.next())
                    .await
                    .expect("timed out waiting for GoingAway close frame");
                match item {
                    Some(Ok(Message::Close(Some(frame)))) => {
                        assert_eq!(frame.code, CloseCode::Away);
                        assert_eq!(frame.reason.as_str(), "relay_shutting_down");
                        return;
                    }
                    Some(Ok(Message::Binary(_))) => {
                        // A HostOffline / ClientDisconnected control frame may precede Close.
                        continue;
                    }
                    other => panic!("expected Close(GoingAway), got {other:?}"),
                }
            }
        }

        expect_going_away(&mut host_ws).await;
        expect_going_away(&mut client_ws).await;
        tokio::time::timeout(Duration::from_secs(3), shutdown_task)
            .await
            .expect("server shutdown timed out")
            .expect("server shutdown task panicked");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn active_ws_tracker_wait_until_zero_does_not_lose_wakeup() {
        let tracker = ActiveWsTracker::default();
        // Immediate return when count is already 0.
        tokio::time::timeout(Duration::from_millis(100), tracker.wait_until_zero())
            .await
            .expect("wait_until_zero should resolve immediately when already zero");

        // Stress-test concurrent drop vs wait_until_zero across tight iterations so any
        // lost-wakeup race between `notified()` and `count.load()` would stall.
        for _ in 0..200 {
            let guard = tracker.enter();
            let waiter = tracker.clone();
            let wait_task = tokio::spawn(async move {
                waiter.wait_until_zero().await;
            });
            drop(guard);
            tokio::time::timeout(Duration::from_millis(500), wait_task)
                .await
                .expect("wait_until_zero lost a wakeup")
                .expect("wait_task panicked");
        }
    }
}
