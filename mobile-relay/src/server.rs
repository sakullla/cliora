//! Async TCP/HTTP/WebSocket server for `cliora-mobile-relay`.
//!
//! Serves `GET /healthz` (plain HTTP JSON health probe), `GET /ws` (WebSocket upgrade),
//! and optional read-only static Web/PWA companion assets (`--web-dir` / `CLIORA_RELAY_WEB_DIR`)
//! on a single TCP listener with bounded header parsing, bounded 8 MiB frames, and
//! deterministic heartbeat timeout + disconnect signaling.

use std::io;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use mobile_protocol::{
    ProtocolError, RelayErrorCode, RelayFrame, PROTOCOL_NAME,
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
    encode_frame_unchecked, unix_timestamp_secs, ConnectionPermit, OutboundItem, PeerRegistration,
    RelayHub, RelayStats,
};
use crate::web::{StaticAssetResult, StaticWebDir};
use crate::webpush::{WebPushForwarder, MAX_WEBPUSH_BODY_BYTES};

/// Maximum HTTP request header size accepted before rejecting with `431`.
const MAX_HTTP_HEADER_BYTES: usize = 8 * 1024;

/// Maximum time allowed for flushing a final error + close frame to a peer before dropping TCP.
const FINAL_FLUSH_TIMEOUT: Duration = Duration::from_secs(2);

/// Maximum time allowed for writing a plain HTTP response (headers + optional body) to a peer.
const HTTP_RESPONSE_WRITE_TIMEOUT: Duration = Duration::from_secs(15);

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
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    break;
                }
            }
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, _peer_addr)) => {
                        let _ = stream.set_nodelay(true);
                        let conn_hub = Arc::clone(&hub);
                        let conn_web = static_web.clone();
                        let conn_wp = Arc::clone(&web_push);
                        let conn_shutdown = shutdown_rx.clone();
                        tokio::spawn(async move {
                            handle_tcp_connection(stream, conn_hub, conn_web, conn_wp, conn_shutdown).await;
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
    Complete(Vec<u8>),
    Eof,
    TooLarge,
}

async fn read_http_header(stream: &mut TcpStream) -> io::Result<HeaderReadResult> {
    let mut buf = Vec::with_capacity(512);
    let mut chunk = [0u8; 1024];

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
        if buf.windows(4).any(|w| w == b"\r\n\r\n") {
            return Ok(HeaderReadResult::Complete(buf));
        }
        if buf.len() >= MAX_HTTP_HEADER_BYTES {
            return Ok(HeaderReadResult::TooLarge);
        }
    }
}

fn parse_request_line(header_bytes: &[u8]) -> Option<(&str, &str)> {
    let line_end = header_bytes
        .windows(2)
        .position(|w| w == b"\r\n")
        .unwrap_or(header_bytes.len());
    let first_line = std::str::from_utf8(&header_bytes[..line_end]).ok()?;
    let mut parts = first_line.split_whitespace();
    let method = parts.next()?;
    let target = parts.next()?;
    let version = parts.next()?;
    if !version.starts_with("HTTP/1.") {
        return None;
    }
    let path = target.split('?').next().unwrap_or(target);
    Some((method, path))
}

async fn write_http_response(
    stream: &mut TcpStream,
    status_line: &str,
    content_type: Option<&str>,
    extra_headers: &str,
    body: &[u8],
    send_body: bool,
) {
    write_http_response_with_cache(
        stream,
        status_line,
        content_type,
        "no-store",
        extra_headers,
        body.len() as u64,
        body,
        send_body,
    )
    .await;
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
) {
    let mut response = format!(
        "HTTP/1.1 {status_line}\r\nCache-Control: {cache_control}\r\nConnection: close\r\n"
    );
    if let Some(ct) = content_type {
        response.push_str(&format!("Content-Type: {ct}\r\n"));
    }
    if !extra_headers.is_empty() {
        response.push_str(extra_headers);
    }
    response.push_str(&format!("Content-Length: {content_length}\r\n\r\n"));

    let _ = tokio::time::timeout(HTTP_RESPONSE_WRITE_TIMEOUT, async {
        stream.write_all(response.as_bytes()).await?;
        if send_body && !body.is_empty() {
            stream.write_all(body).await?;
        }
        stream.flush().await?;
        stream.shutdown().await
    })
    .await;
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
    hub: Arc<RelayHub>,
    static_web: Option<StaticWebDir>,
    web_push: Arc<WebPushForwarder>,
    shutdown_rx: watch::Receiver<bool>,
) {
    let auth_timeout = hub.config().auth_timeout;
    let header_bytes = match tokio::time::timeout(auth_timeout, read_http_header(&mut stream)).await
    {
        Ok(Ok(HeaderReadResult::Complete(bytes))) => bytes,
        Ok(Ok(HeaderReadResult::TooLarge)) => {
            write_http_response(
                &mut stream,
                "431 Request Header Fields Too Large",
                Some("application/json"),
                "",
                br#"{"error":"header_too_large"}"#,
                true,
            )
            .await;
            return;
        }
        Ok(Ok(HeaderReadResult::Eof)) | Ok(Err(_)) | Err(_) => return,
    };

    let Some((method, path)) = parse_request_line(&header_bytes) else {
        write_http_response(
            &mut stream,
            "400 Bad Request",
            Some("application/json"),
            "",
            br#"{"error":"bad_request"}"#,
            true,
        )
        .await;
        return;
    };

    match path {
        "/healthz" => {
            if method == "GET" || method == "HEAD" {
                let payload =
                    HealthzPayload::from_stats(hub.stats(), hub.config().enable_web_push);
                let body = serde_json::to_vec(&payload).unwrap_or_else(|_| b"{}".to_vec());
                write_http_response(
                    &mut stream,
                    "200 OK",
                    Some("application/json"),
                    "",
                    &body,
                    method == "GET",
                )
                .await;
            } else {
                write_http_response(
                    &mut stream,
                    "405 Method Not Allowed",
                    Some("application/json"),
                    "Allow: GET, HEAD\r\n",
                    br#"{"error":"method_not_allowed"}"#,
                    true,
                )
                .await;
            }
        }
        "/webpush/deliver" => {
            if method != "POST" {
                write_http_response(
                    &mut stream,
                    "405 Method Not Allowed",
                    Some("application/json"),
                    "Allow: POST\r\n",
                    br#"{"error":"method_not_allowed"}"#,
                    true,
                )
                .await;
                return;
            }
            handle_web_push_http(&mut stream, &header_bytes, &hub, &web_push).await;
        }
        "/ws" => {
            if method != "GET" {
                write_http_response(
                    &mut stream,
                    "405 Method Not Allowed",
                    Some("application/json"),
                    "Allow: GET\r\n",
                    br#"{"error":"method_not_allowed"}"#,
                    true,
                )
                .await;
                return;
            }

            let Some(permit) = hub.try_acquire_connection() else {
                write_http_response(
                    &mut stream,
                    "503 Service Unavailable",
                    Some("application/json"),
                    "",
                    br#"{"error":"connection_limit_reached"}"#,
                    true,
                )
                .await;
                return;
            };

            let max_frame_bytes = hub.config().max_frame_bytes;
            let ws_config = WebSocketConfig::default()
                .max_message_size(Some(max_frame_bytes))
                .max_frame_size(Some(max_frame_bytes))
                .max_write_buffer_size(max_frame_bytes.saturating_mul(2).max(256 * 1024));

            let prefixed = PrefixedStream::new(header_bytes, stream);
            let ws_stream = match tokio::time::timeout(
                auth_timeout,
                tokio_tungstenite::accept_async_with_config(prefixed, Some(ws_config)),
            )
            .await
            {
                Ok(Ok(ws)) => ws,
                Ok(Err(_)) | Err(_) => return,
            };

            handle_ws_connection(ws_stream, hub, permit, shutdown_rx).await;
        }
        _ => {
            if let Some(ref web_dir) = static_web {
                if method != "GET" && method != "HEAD" {
                    write_http_response(
                        &mut stream,
                        "405 Method Not Allowed",
                        Some("application/json"),
                        "Allow: GET, HEAD\r\n",
                        br#"{"error":"method_not_allowed"}"#,
                        true,
                    )
                    .await;
                    return;
                }
                let include_body = method == "GET";
                match web_dir.resolve_and_read(path, include_body).await {
                    StaticAssetResult::Found {
                        content_type,
                        cache_control,
                        content_length,
                        body,
                    } => {
                        write_http_response_with_cache(
                            &mut stream,
                            "200 OK",
                            Some(content_type),
                            cache_control,
                            "X-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\n",
                            content_length,
                            &body,
                            include_body,
                        )
                        .await;
                    }
                    StaticAssetResult::TooLarge => {
                        write_http_response(
                            &mut stream,
                            "413 Payload Too Large",
                            Some("application/json"),
                            "X-Content-Type-Options: nosniff\r\n",
                            br#"{"error":"asset_too_large"}"#,
                            method == "GET",
                        )
                        .await;
                    }
                    StaticAssetResult::NotFound => {
                        write_http_response(
                            &mut stream,
                            "404 Not Found",
                            Some("application/json"),
                            "X-Content-Type-Options: nosniff\r\n",
                            br#"{"error":"not_found"}"#,
                            method == "GET",
                        )
                        .await;
                    }
                }
            } else {
                write_http_response(
                    &mut stream,
                    "404 Not Found",
                    Some("application/json"),
                    "",
                    br#"{"error":"not_found"}"#,
                    true,
                )
                .await;
            }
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
        let _ = ws.send(Message::Binary(encoded.into())).await;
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
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let config = hub.config().clone();

    // Phase 1: Wait for the initial authenticated `RelayFrame::Register`.
    let register = match tokio::time::timeout(config.auth_timeout, read_register_frame(&mut ws, config.max_frame_bytes)).await {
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
    let (cancel_tx, mut cancel_rx) = watch::channel(false);

    let peer = match hub.register(register, outbound_tx.clone(), cancel_tx.clone()) {
        Ok(peer) => peer,
        Err((code, msg)) => {
            let close_code = match code {
                RelayErrorCode::RoomFull | RelayErrorCode::HostAlreadyConnected => CloseCode::Again,
                _ => CloseCode::Policy,
            };
            send_error_and_close(&mut ws, code, msg, close_code, "register_rejected").await;
            return;
        }
    };

    // Unconditional RAII cleanup guarantees `HostOffline` / `ClientDisconnected` is always sent.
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
                    let send_res = tokio::time::timeout(
                        write_timeout,
                        ws_sink.send(Message::Binary(bytes.into())),
                    )
                    .await;
                    if !matches!(send_res, Ok(Ok(()))) {
                        let _ = writer_cancel.send(true);
                        break;
                    }
                }
                OutboundItem::CloseWithError {
                    frame,
                    close_code,
                    reason,
                } => {
                    let _ = tokio::time::timeout(FINAL_FLUSH_TIMEOUT, async {
                        let _ = ws_sink.send(Message::Binary(frame.into())).await;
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
        let idle_deadline = tokio::time::Instant::from_std(last_activity + config.heartbeat_timeout);

        tokio::select! {
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    guard.reason = "relay_shutting_down";
                    break;
                }
            }
            _ = cancel_rx.changed() => {
                if *cancel_rx.borrow() {
                    guard.reason = "slow_consumer_or_write_error";
                    break;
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

                        match RelayFrame::decode(&bytes) {
                            Ok(RelayFrame::Forward { conn_id, payload }) => {
                                if let Err((code, message)) =
                                    hub.route_forward(&peer, conn_id, payload)
                                {
                                    let encoded = encode_frame_unchecked(&RelayFrame::Error {
                                        code,
                                        message,
                                    });
                                    if outbound_tx.try_send(OutboundItem::Binary(encoded)).is_err() {
                                        guard.reason = "outbound_queue_full";
                                        break;
                                    }
                                }
                            }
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

type HeaderList = Vec<(String, String)>;

fn parse_http_headers_and_body_prefix(raw: &[u8]) -> Option<(HeaderList, &[u8])> {
    let sep = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
    let header_block = std::str::from_utf8(&raw[..sep]).ok()?;
    let mut headers = Vec::new();
    for line in header_block.split("\r\n").skip(1) {
        if let Some((name, val)) = line.split_once(':') {
            headers.push((name.trim().to_owned(), val.trim().to_owned()));
        }
    }
    Some((headers, &raw[sep + 4..]))
}

async fn handle_web_push_http(
    stream: &mut TcpStream,
    raw_head: &[u8],
    hub: &RelayHub,
    forwarder: &WebPushForwarder,
) {
    let Some((headers, body_prefix)) = parse_http_headers_and_body_prefix(raw_head) else {
        write_http_response(
            stream,
            "400 Bad Request",
            Some("application/json"),
            "",
            br#"{"ok":false,"error":"malformed_headers"}"#,
            true,
        )
        .await;
        return;
    };

    let content_length: usize = headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, v)| v.parse::<usize>().ok())
        .unwrap_or(body_prefix.len());

    if content_length > MAX_WEBPUSH_BODY_BYTES {
        write_http_response(
            stream,
            "413 Payload Too Large",
            Some("application/json"),
            "",
            br#"{"ok":false,"error":"payload_too_large"}"#,
            true,
        )
        .await;
        return;
    }

    let mut body = Vec::with_capacity(content_length.min(MAX_WEBPUSH_BODY_BYTES));
    body.extend_from_slice(&body_prefix[..body_prefix.len().min(content_length)]);
    let read_timeout = hub.config().auth_timeout;
    while body.len() < content_length {
        let mut chunk = [0u8; 2048];
        let want = (content_length - body.len()).min(chunk.len());
        match tokio::time::timeout(read_timeout, stream.read(&mut chunk[..want])).await {
            Ok(Ok(0)) | Ok(Err(_)) | Err(_) => {
                write_http_response(
                    stream,
                    "408 Request Timeout",
                    Some("application/json"),
                    "",
                    br#"{"ok":false,"error":"body_read_timeout"}"#,
                    true,
                )
                .await;
                return;
            }
            Ok(Ok(n)) => body.extend_from_slice(&chunk[..n]),
        }
    }

    let (status_code, resp) = forwarder
        .handle_deliver(hub.config(), &headers, &body)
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
    )
    .await;
}
