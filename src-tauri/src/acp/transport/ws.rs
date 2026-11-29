//! WebSocket endpoint transport (RFD): a GET upgrade on the same `/acp`
//! endpoint, then one bidirectional stream of JSON-RPC text frames.
//!
//! One I/O thread owns the socket: it sends the frames the session wrote, in
//! order, and reads frames continuously. The blocking host gains no async
//! runtime for this; the socket's own read timeout is the only scheduling
//! mechanism, so a queued write leaves within one poll interval and a closed
//! session stops the thread promptly.
//!
//! A reconnect opens a new socket (a new generation): no unconfirmed write is
//! replayed and the old generation's frames are dropped by the session's
//! generation check, never applied to the new connection.

use std::io::Write;
use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tungstenite::client::IntoClientRequest;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Message, WebSocket};

use super::{
    frame_queue, tls_failure, EndpointCredential, EndpointPlan, EndpointTransport, FrameQueue, TransportError,
    TransportStatus, HEADER_CONNECTION,
};
use crate::acp::AcpIo;
use crate::acp::redact;

/// How long one read may wait before the thread looks at its outbound queue.
const POLL: Duration = Duration::from_millis(10);

struct Shared {
    queue: Arc<FrameQueue>,
    status: Arc<Mutex<TransportStatus>>,
    closed: Arc<AtomicBool>,
    outbound: Mutex<Option<Sender<String>>>,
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
}

pub(super) fn open(plan: &EndpointPlan, credential: Option<&EndpointCredential>, generation: u64) -> Result<EndpointTransport, String> {
    let mut request = plan
        .url
        .as_str()
        .into_client_request()
        .map_err(|error| format!("无法准备 WebSocket 请求：{}", redact(&error.to_string())))?;
    // The client names the connection when the upgrade alone cannot: the same
    // header the HTTP side uses, so one endpoint can name its generations.
    let connection = uuid::Uuid::new_v4().to_string();
    if let Ok(value) = tungstenite::http::HeaderValue::from_str(&connection) {
        request.headers_mut().insert(HEADER_CONNECTION, value);
    }
    if let Some(credential) = credential {
        let value = tungstenite::http::HeaderValue::from_str(&credential.authorization())
            .map_err(|_| "端点凭据无法作为请求头".to_string())?;
        request.headers_mut().insert(tungstenite::http::header::AUTHORIZATION, value);
    }
    // No redirect following: the endpoint's identity is exactly what the user
    // configured, and TLS is verified against the system trust store.
    let (socket, _) = tungstenite::client::connect_with_config(request, None, 0).map_err(|error| handshake_failure(&error))?;
    tune(&socket);
    let (queue, reader) = frame_queue();
    let status = Arc::new(Mutex::new(TransportStatus::endpoint(plan, generation)));
    let (outbound, receiver) = channel::<String>();
    let shared = Arc::new(Shared {
        queue: Arc::clone(&queue),
        status: Arc::clone(&status),
        closed: Arc::new(AtomicBool::new(false)),
        outbound: Mutex::new(Some(outbound)),
    });
    if let Ok(mut status) = status.lock() {
        status.phase = "ready";
    }
    {
        let shared = Arc::clone(&shared);
        std::thread::spawn(move || pump(socket, receiver, shared));
    }
    let closer = Arc::clone(&shared);
    let writer = WsWriter { shared: Arc::clone(&shared), buffer: Vec::new() };
    let io = AcpIo {
        reader: Box::new(reader) as Box<dyn std::io::Read + Send>,
        writer: Box::new(writer) as Box<dyn Write + Send>,
        diagnostics: None,
        shutdown: Some(Box::new(move || closer.finish())),
    };
    // One socket carries every session of this connection: there is no second
    // stream to bind, so the hook has nothing to do.
    Ok(EndpointTransport { io, status, bind: Arc::new(|_| {}) })
}

/// The socket's read timeout is what lets one thread both send and receive.
fn tune(socket: &WebSocket<MaybeTlsStream<TcpStream>>) {
    let target: Option<&TcpStream> = match socket.get_ref() {
        MaybeTlsStream::Plain(stream) => Some(stream),
        MaybeTlsStream::Rustls(stream) => Some(stream.get_ref()),
        _ => None,
    };
    if let Some(stream) = target {
        let _ = stream.set_read_timeout(Some(POLL));
    }
}

fn pump(mut socket: WebSocket<MaybeTlsStream<TcpStream>>, outbound: Receiver<String>, shared: Arc<Shared>) {
    loop {
        if shared.closed.load(Ordering::SeqCst) {
            let _ = socket.close(None);
            return;
        }
        // Everything the session wrote since the last pass, in order.
        loop {
            match outbound.try_recv() {
                Ok(frame) => {
                    if let Err(error) = socket.send(Message::Text(frame.into())) {
                        shared.fail(TransportError::new("streamClosed", redact(&format!("WebSocket 写入失败：{error}"))));
                        return;
                    }
                }
                Err(std::sync::mpsc::TryRecvError::Empty) => break,
                Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                    let _ = socket.close(None);
                    shared.finish();
                    return;
                }
            }
        }
        match socket.read() {
            Ok(Message::Text(text)) => {
                if !shared.queue.push(&text) {
                    shared.fail(TransportError::new("frameRejected", "端点发送了不接受的消息（本连接不使用 JSON-RPC batch）"));
                    return;
                }
            }
            Ok(Message::Binary(_)) => {
                shared.fail(TransportError::new("endpointProtocol", "端点发送了二进制帧，JSON-RPC 只走文本帧"));
                return;
            }
            Ok(Message::Close(_)) => {
                shared.fail(TransportError::new("streamClosed", "端点关闭了 WebSocket 连接"));
                return;
            }
            Ok(_) => {}
            Err(tungstenite::Error::Io(error))
                if matches!(error.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) =>
            {
                // No frame within one poll interval: keep serving writes.
                let _ = socket.flush();
            }
            Err(error) => {
                if shared.closed.load(Ordering::SeqCst) {
                    return;
                }
                shared.fail(TransportError::new("streamClosed", redact(&format!("WebSocket 连接中断：{error}"))));
                return;
            }
        }
    }
}

/// One frame per WebSocket text message, in the order the kernel wrote it.
pub(crate) struct WsWriter {
    shared: Arc<Shared>,
    buffer: Vec<u8>,
}

impl Write for WsWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.buffer.extend_from_slice(buf);
        while let Some(position) = self.buffer.iter().position(|byte| *byte == b'\n') {
            let line: Vec<u8> = self.buffer.drain(..=position).collect();
            let frame = std::str::from_utf8(&line[..line.len() - 1])
                .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidData, "协议帧不是有效 UTF-8"))?;
            if frame.trim().is_empty() {
                continue;
            }
            if self.shared.closed.load(Ordering::SeqCst) {
                return Err(std::io::Error::other("端点连接已结束，无法继续对话"));
            }
            let sender = self.shared.outbound.lock().unwrap_or_else(|error| error.into_inner()).clone();
            match sender {
                Some(sender) => {
                    if sender.send(frame.to_owned()).is_err() {
                        return Err(std::io::Error::other("端点连接已结束，无法继续对话"));
                    }
                }
                None => return Err(std::io::Error::other("端点连接已结束，无法继续对话")),
            }
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// A handshake failure stated in terms of the endpoint: identity, trust, or
/// reachability. Never "retry without verification".
fn handshake_failure(error: &tungstenite::Error) -> String {
    let text = redact(&error.to_string());
    match tls_failure(&text) {
        Some("hostname") => format!("端点证书与主机名不匹配，连接已中止：{text}"),
        Some("untrusted") => format!("端点证书不受系统信任，连接已中止：{text}"),
        Some(_) => format!("端点 TLS 握手失败，连接已中止：{text}"),
        None => format!("无法建立 WebSocket 连接：{text}"),
    }
}
