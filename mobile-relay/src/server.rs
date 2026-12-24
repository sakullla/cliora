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
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use mobile_protocol::{
    parse_forward_frame, ProtocolError, RelayErrorCode, RelayFrame, PROTOCOL_NAME,
};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::error::Error as WsError;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, WebSocketConfig};
use tokio_tungstenite::tungstenite::Message;

use crate::config::{RelayConfig, RelayError};
use crate::hub::{
    encode_frame_unchecked, unix_timestamp_secs, CancelSignal, ConnectionPermit, OutboundItem,
    PeerRegistration, RelayHub, RelayStats, UnauthPermit,
};
use crate::web::{accepts_gzip, StaticAssetResult, StaticWebDir};
use crate::webpush::{WebPushForwarder, MAX_WEBPUSH_BODY_BYTES};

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
        let hub = Arc::new(RelayHub::new(config));
        let web_push = Arc::new(WebPushForwarder::new());
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let loop_hub = Arc::clone(&hub);
        let task = tokio::spawn(async move {
            accept_loop(listener, loop_hub, static_web, web_push, shutdown_rx).await;
        });

        Ok(RelayHandle {
            local_addr,
            hub,
            shutdown_tx,
            task: Some(task),
        })
    }
}

/// Handle to a running `cliora-mobile-relay` instance.
pub struct RelayHandle {
    local_addr: SocketAddr,
    hub: Arc<RelayHub>,
    shutdown_tx: watch::Sender<bool>,
    task: Option<JoinHandle<()>>,
}

impl RelayHandle {
    /// Local socket address the relay is listening on.
    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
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

    /// Signal graceful shutdown and wait for the accept loop to stop.
    pub async fn shutdown(mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }
}

impl Drop for RelayHandle {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

async fn accept_loop(
    listener: TcpListener,
    hub: Arc<RelayHub>,
    static_web: Option<StaticWebDir>,
    web_push: Arc<WebPushForwarder>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    loop {
        tokio::select! {
            biased;

            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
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
                        let conn_shutdown = shutdown_rx.clone();
                        tokio::spawn(async move {
                            handle_tcp_connection(
                                stream,
                                peer_addr.ip(),
                                conn_hub,
                                conn_web,
                                conn_wp,
                                conn_shutdown,
                            )
                            .await;
                        });
                    }
                    Err(err) => {
                        // Brief backoff on transient OS errors (e.g., EMFILE) to avoid tight CPU spin.
                        eprintln!("cliora-mobile-relay accept error: {err}");
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
            }
        }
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
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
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
        if req.path != "/healthz" && !hub.check_ip_rate_limit(peer_ip) {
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
                                let mut extra = String::with_capacity(160);
                                extra.push_str(
                                    "X-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\n",
                                );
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
                                let mut extra = String::with_capacity(128);
                                extra.push_str(
                                    "X-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\n",
                                );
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

async fn handle_ws_connection(
    mut ws: RelayWsStream,
    hub: Arc<RelayHub>,
    _permit: ConnectionPermit,
    unauth_permit: UnauthPermit,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let config = hub.config().clone();

    // Phase 1: Wait for the initial authenticated `RelayFrame::Register`.
    let register = match tokio::time::timeout(
        config.auth_timeout,
        read_register_frame(&mut ws, config.max_frame_bytes),
    )
    .await
    {
        Ok(Ok(reg)) => reg,
        Ok(Err((code, msg, close_code, reason))) => {
            send_error_and_close(&mut ws, code, msg, close_code, reason).await;
            return;
        }
        Err(_) => {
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
        Ok(peer) => peer,
        Err((code, msg)) => {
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
        let idle_deadline =
            tokio::time::Instant::from_std(last_activity + config.heartbeat_timeout);

        tokio::select! {
            biased;

            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    guard.reason = "relay_shutting_down";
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
                if outbound_tx.try_send(OutboundItem::Binary(ping)).is_err() {
                    guard.reason = "heartbeat_send_failed";
                    break;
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
                                if outbound_tx.try_send(OutboundItem::Binary(pong)).is_err() {
                                    guard.reason = "outbound_queue_full";
                                    break;
                                }
                            }
                            Ok(RelayFrame::Pong { .. }) => {
                                // `last_activity` already refreshed above.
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
    drop(guard);
    drop(outbound_tx);
    if flush_final {
        writer_guard.finish_or_abort(FINAL_FLUSH_TIMEOUT).await;
    } else {
        writer_guard.abort_and_wait().await;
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

    let (status_code, resp) = forwarder
        .handle_deliver(hub.config(), headers, &body)
        .await;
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
