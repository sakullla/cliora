//! Single-port HTTP/PWA static companion + Binary `/ws` E2EE WebSocket server for desktop Mobile Remote Control (R1, R2, ADR-1).
//!
//! Only binds and accepts connections while desktop remote control is enabled.
//! Multiplexes on a single `bind_port`:
//! - `GET /ws` (with `Upgrade: websocket`): replays raw HTTP header bytes via `PrefixedStream`
//!   into `tokio_tungstenite` and enforces binary-only 8 MiB `cliora-remote-v1` E2EE sessions.
//! - `GET /healthz`: lightweight JSON liveness endpoint for diagnostics and tunnel probes.
//! - `POST /api/pair-code`: single-use 8-char short-code redemption with rate limiting.
//! - `GET /*` / `HEAD /*`: read-only static Web/PWA companion assets (`web_assets.rs`) with strict
//!   path traversal protection and placeholder fallback.

use std::io;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use mobile_protocol::{TransportKind, MAX_FRAME_BYTES, PROTOCOL_NAME};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;

use crate::mobile_remote::network::classify_ipv4;
use crate::mobile_remote::session::{run_peer_session, HostShared, ShortCodeRedeemError};
use crate::mobile_remote::storage::unix_now_secs;
use crate::mobile_remote::web_assets::resolve_http_asset;

const PEER_QUEUE_CAPACITY: usize = 256;
const MAX_HTTP_HEADER_BYTES: usize = 8 * 1024;
const MAX_API_BODY_BYTES: usize = 2 * 1024;
const HTTP_HEADER_TIMEOUT: Duration = Duration::from_secs(10);

/// Handle to a running direct HTTP + WebSocket listener.
pub struct DirectServerHandle {
    pub local_addr: SocketAddr,
    shutdown_tx: watch::Sender<bool>,
    task: Option<JoinHandle<()>>,
}

impl DirectServerHandle {
    pub fn ws_url(&self) -> String {
        format!("ws://{}/ws", self.local_addr)
    }

    pub fn http_url(&self) -> String {
        format!("http://{}", self.local_addr)
    }

    pub async fn shutdown(mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }

    pub fn stop_nonblocking(&mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

/// Bind the single-port direct HTTP/PWA + WebSocket listener on `bind_addr`
/// (e.g. `0.0.0.0:37219` or `127.0.0.1:0` in tests).
pub async fn start_direct_server(
    bind_addr: SocketAddr,
    shared: HostShared,
) -> Result<DirectServerHandle, String> {
    let listener = TcpListener::bind(bind_addr)
        .await
        .map_err(|err| format!("无法绑定远程控制端口 {bind_addr}：{err}"))?;
    let local_addr = listener
        .local_addr()
        .map_err(|err| format!("无法获取远程控制监听地址：{err}"))?;
    if let Ok(mut slot) = shared.bound_port.lock() {
        *slot = Some(local_addr.port());
    }

    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
    let task_shared = shared.clone();
    let task = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                }
                accepted = listener.accept() => {
                    let Ok((stream, peer_addr)) = accepted else {
                        break;
                    };
                    let conn_shared = task_shared.clone();
                    let mut conn_shutdown = shutdown_rx.clone();
                    tokio::spawn(async move {
                        handle_direct_socket(stream, peer_addr, conn_shared, &mut conn_shutdown).await;
                    });
                }
            }
        }
        if let Ok(mut slot) = task_shared.bound_port.lock() {
            *slot = None;
        }
    });

    Ok(DirectServerHandle {
        local_addr,
        shutdown_tx,
        task: Some(task),
    })
}

enum HeaderReadResult {
    Complete {
        raw: Vec<u8>,
        header_end: usize,
    },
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
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            return Ok(HeaderReadResult::Complete {
                raw: buf,
                header_end: pos + 4,
            });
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
    Some((method, target))
}

fn find_header_value<'a>(header_bytes: &'a [u8], target_name: &str) -> Option<&'a str> {
    let text = std::str::from_utf8(header_bytes).ok()?;
    for line in text.split("\r\n").skip(1) {
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case(target_name) {
                return Some(value.trim());
            }
        }
    }
    None
}

fn is_websocket_upgrade(header_bytes: &[u8]) -> bool {
    find_header_value(header_bytes, "Upgrade")
        .is_some_and(|v| v.eq_ignore_ascii_case("websocket"))
}

fn has_tunnel_proxy_headers(header_bytes: &[u8]) -> bool {
    find_header_value(header_bytes, "CF-Connecting-IP").is_some()
        || find_header_value(header_bytes, "X-Forwarded-For").is_some()
        || find_header_value(header_bytes, "X-Forwarded-Host").is_some()
}

async fn write_http_response(
    stream: &mut TcpStream,
    status_line: &str,
    content_type: &str,
    cache_control: &str,
    extra_headers: &str,
    body: &[u8],
    send_body: bool,
) {
    let mut response = format!(
        "HTTP/1.1 {status_line}\r\n\
         Content-Type: {content_type}\r\n\
         Cache-Control: {cache_control}\r\n\
         X-Content-Type-Options: nosniff\r\n\
         Referrer-Policy: no-referrer\r\n\
         X-Frame-Options: DENY\r\n\
         Connection: close\r\n"
    );
    if !extra_headers.is_empty() {
        response.push_str(extra_headers);
    }
    response.push_str(&format!("Content-Length: {}\r\n\r\n", body.len()));

    let _ = stream.write_all(response.as_bytes()).await;
    if send_body && !body.is_empty() {
        let _ = stream.write_all(body).await;
    }
    let _ = stream.flush().await;
    let _ = stream.shutdown().await;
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

async fn handle_direct_socket(
    mut stream: TcpStream,
    peer_addr: SocketAddr,
    shared: HostShared,
    shutdown_rx: &mut watch::Receiver<bool>,
) {
    let _ = stream.set_nodelay(true);

    let (raw_bytes, header_end) =
        match tokio::time::timeout(HTTP_HEADER_TIMEOUT, read_http_header(&mut stream)).await {
            Ok(Ok(HeaderReadResult::Complete { raw, header_end })) => (raw, header_end),
            Ok(Ok(HeaderReadResult::TooLarge)) => {
                write_http_response(
                    &mut stream,
                    "431 Request Header Fields Too Large",
                    "application/json; charset=utf-8",
                    "no-store",
                    "",
                    br#"{"error":"header_too_large"}"#,
                    true,
                )
                .await;
                return;
            }
            Ok(Ok(HeaderReadResult::Eof)) | Ok(Err(_)) | Err(_) => return,
        };

    let header_slice = &raw_bytes[..header_end];
    let Some((method, raw_target)) = parse_request_line(header_slice) else {
        write_http_response(
            &mut stream,
            "400 Bad Request",
            "application/json; charset=utf-8",
            "no-store",
            "",
            br#"{"error":"bad_request"}"#,
            true,
        )
        .await;
        return;
    };

    let path = raw_target.split('?').next().unwrap_or(raw_target);
    let wants_ws = is_websocket_upgrade(header_slice);
    let proxied_tunnel = has_tunnel_proxy_headers(header_slice);

    // 1. WebSocket E2EE session route (`/ws`, or legacy `/` with `Upgrade: websocket`).
    if path == "/ws" || (path == "/" && wants_ws) {
        if method != "GET" {
            write_http_response(
                &mut stream,
                "405 Method Not Allowed",
                "application/json; charset=utf-8",
                "no-store",
                "Allow: GET\r\n",
                br#"{"error":"method_not_allowed"}"#,
                true,
            )
            .await;
            return;
        }
        if !wants_ws {
            write_http_response(
                &mut stream,
                "426 Upgrade Required",
                "application/json; charset=utf-8",
                "no-store",
                "Upgrade: websocket\r\n",
                br#"{"error":"websocket_upgrade_required"}"#,
                true,
            )
            .await;
            return;
        }
        handle_ws_upgrade(stream, raw_bytes, peer_addr, proxied_tunnel, shared, shutdown_rx).await;
        return;
    }

    // 2. Liveness check endpoint for desktop diagnostics and tunnel verification.
    if path == "/healthz" {
        if method == "GET" || method == "HEAD" {
            let body = serde_json::json!({
                "ok": true,
                "protocol": PROTOCOL_NAME,
            })
            .to_string();
            write_http_response(
                &mut stream,
                "200 OK",
                "application/json; charset=utf-8",
                "no-store",
                "",
                body.as_bytes(),
                method == "GET",
            )
            .await;
        } else {
            write_http_response(
                &mut stream,
                "405 Method Not Allowed",
                "application/json; charset=utf-8",
                "no-store",
                "Allow: GET, HEAD\r\n",
                br#"{"error":"method_not_allowed"}"#,
                true,
            )
            .await;
        }
        return;
    }

    // 3. Single-use 8-char short-code redemption API (`POST /api/pair-code`).
    if path == "/api/pair-code" {
        handle_short_code_api(&mut stream, method, &raw_bytes, header_end, &shared).await;
        return;
    }

    // 4. Static Web/PWA companion asset hosting (GET / HEAD only).
    if method != "GET" && method != "HEAD" {
        write_http_response(
            &mut stream,
            "405 Method Not Allowed",
            "application/json; charset=utf-8",
            "no-store",
            "Allow: GET, HEAD\r\n",
            br#"{"error":"method_not_allowed"}"#,
            true,
        )
        .await;
        return;
    }

    let asset = resolve_http_asset(raw_target, shared.web_root_override.as_deref());
    write_http_response(
        &mut stream,
        asset.status_line,
        asset.content_type,
        asset.cache_control,
        "",
        asset.body.as_ref(),
        method == "GET",
    )
    .await;
}

#[derive(serde::Deserialize)]
struct ShortCodeRequest {
    code: String,
}

async fn handle_short_code_api(
    stream: &mut TcpStream,
    method: &str,
    raw_bytes: &[u8],
    header_end: usize,
    shared: &HostShared,
) {
    if method != "POST" {
        write_http_response(
            stream,
            "405 Method Not Allowed",
            "application/json; charset=utf-8",
            "no-store",
            "Allow: POST\r\n",
            br#"{"error":"method_not_allowed"}"#,
            true,
        )
        .await;
        return;
    }

    let content_length = find_header_value(&raw_bytes[..header_end], "Content-Length")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(0);
    if content_length == 0 || content_length > MAX_API_BODY_BYTES {
        write_http_response(
            stream,
            "400 Bad Request",
            "application/json; charset=utf-8",
            "no-store",
            "",
            br#"{"error":"invalid_body_length"}"#,
            true,
        )
        .await;
        return;
    }

    let mut body = raw_bytes[header_end..].to_vec();
    if body.len() > content_length {
        body.truncate(content_length);
    }
    while body.len() < content_length {
        let mut chunk = vec![0u8; (content_length - body.len()).min(1024)];
        match tokio::time::timeout(Duration::from_secs(5), stream.read(&mut chunk)).await {
            Ok(Ok(0)) | Ok(Err(_)) | Err(_) => {
                write_http_response(
                    stream,
                    "400 Bad Request",
                    "application/json; charset=utf-8",
                    "no-store",
                    "",
                    br#"{"error":"incomplete_body"}"#,
                    true,
                )
                .await;
                return;
            }
            Ok(Ok(n)) => body.extend_from_slice(&chunk[..n]),
        }
    }

    let Ok(req) = serde_json::from_slice::<ShortCodeRequest>(&body) else {
        write_http_response(
            stream,
            "400 Bad Request",
            "application/json; charset=utf-8",
            "no-store",
            "",
            br#"{"error":"invalid_json"}"#,
            true,
        )
        .await;
        return;
    };

    let now = unix_now_secs();
    let redeemed = shared
        .short_codes
        .lock()
        .map_err(|_| ShortCodeRedeemError::InvalidOrExpired)
        .and_then(|mut store| store.redeem(&req.code, now));

    match redeemed {
        Ok(entry) => {
            let payload = serde_json::json!({
                "uri": entry.uri,
                "ticketId": entry.ticket_id,
                "expiresAt": entry.expires_at,
                "targetSessionId": entry.target_session_id,
                "targetSessionKind": entry.target_session_kind,
            })
            .to_string();
            write_http_response(
                stream,
                "200 OK",
                "application/json; charset=utf-8",
                "no-store",
                "",
                payload.as_bytes(),
                true,
            )
            .await;
        }
        Err(ShortCodeRedeemError::RateLimited) => {
            write_http_response(
                stream,
                "429 Too Many Requests",
                "application/json; charset=utf-8",
                "no-store",
                "",
                br#"{"error":"rate_limited"}"#,
                true,
            )
            .await;
        }
        Err(ShortCodeRedeemError::InvalidOrExpired) => {
            write_http_response(
                stream,
                "404 Not Found",
                "application/json; charset=utf-8",
                "no-store",
                "",
                br#"{"error":"invalid_or_expired_code"}"#,
                true,
            )
            .await;
        }
    }
}

async fn handle_ws_upgrade(
    stream: TcpStream,
    raw_header_bytes: Vec<u8>,
    peer_addr: SocketAddr,
    proxied_tunnel: bool,
    shared: HostShared,
    shutdown_rx: &mut watch::Receiver<bool>,
) {
    let mut ws_config = WebSocketConfig::default();
    ws_config.max_message_size = Some(MAX_FRAME_BYTES);
    ws_config.max_frame_size = Some(MAX_FRAME_BYTES);

    let prefixed = PrefixedStream::new(raw_header_bytes, stream);
    let Ok(ws_stream) =
        tokio_tungstenite::accept_async_with_config(prefixed, Some(ws_config)).await
    else {
        return;
    };

    let transport = infer_transport(peer_addr.ip(), proxied_tunnel);
    let (mut ws_sink, mut ws_source) = ws_stream.split();
    let (inbound_tx, inbound_rx) = mpsc::channel::<Vec<u8>>(PEER_QUEUE_CAPACITY);
    let (outbound_tx, mut outbound_rx) = mpsc::channel::<Vec<u8>>(PEER_QUEUE_CAPACITY);

    let session_task = tokio::spawn(run_peer_session(shared, transport, inbound_rx, outbound_tx));

    loop {
        tokio::select! {
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    let _ = ws_sink.send(Message::Close(None)).await;
                    break;
                }
            }
            maybe_out = outbound_rx.recv() => {
                let Some(bytes) = maybe_out else {
                    let _ = ws_sink.send(Message::Close(None)).await;
                    break;
                };
                if ws_sink.send(Message::Binary(bytes.into())).await.is_err() {
                    break;
                }
            }
            maybe_in = ws_source.next() => {
                match maybe_in {
                    Some(Ok(Message::Binary(data))) => {
                        if data.len() > MAX_FRAME_BYTES {
                            break;
                        }
                        if inbound_tx.send(data.to_vec()).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Text(_))) => {
                        // Strictly binary-only wire framing; reject unexpected text frames (no plaintext downgrade).
                        break;
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        if ws_sink.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    Some(Ok(_)) => {}
                }
            }
        }
    }

    drop(inbound_tx);
    let _ = session_task.await;
}

fn infer_transport(ip: IpAddr, proxied_tunnel: bool) -> TransportKind {
    if proxied_tunnel && ip.is_loopback() {
        return TransportKind::Tunnel;
    }
    match ip {
        IpAddr::V4(v4) => classify_ipv4(v4).unwrap_or(TransportKind::Lan),
        IpAddr::V6(_) => TransportKind::Lan,
    }
}
