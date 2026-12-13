//! Direct LAN / Tailscale / Tunnel WebSocket server for desktop Mobile Remote Control (R1, R2, ADR-3).
//!
//! Only binds and accepts connections while desktop remote control is enabled.
//! Enforces bounded 8 MiB frames and delegates every connection to the E2EE `session::run_peer_session`.

use std::net::{IpAddr, SocketAddr};

use futures_util::{SinkExt, StreamExt};
use mobile_protocol::{TransportKind, MAX_FRAME_BYTES};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;

use crate::mobile_remote::network::classify_ipv4;
use crate::mobile_remote::session::{run_peer_session, HostShared};

const PEER_QUEUE_CAPACITY: usize = 256;

/// Handle to a running direct WebSocket listener.
pub struct DirectServerHandle {
    pub local_addr: SocketAddr,
    shutdown_tx: watch::Sender<bool>,
    task: Option<JoinHandle<()>>,
}

impl DirectServerHandle {
    pub fn ws_url(&self) -> String {
        format!("ws://{}/ws", self.local_addr)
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

/// Bind the direct WebSocket listener on `bind_addr` (e.g. `0.0.0.0:37219` or `127.0.0.1:0` in tests).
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

async fn handle_direct_socket(
    stream: TcpStream,
    peer_addr: SocketAddr,
    shared: HostShared,
    shutdown_rx: &mut watch::Receiver<bool>,
) {
    let _ = stream.set_nodelay(true);
    let mut ws_config = WebSocketConfig::default();
    ws_config.max_message_size = Some(MAX_FRAME_BYTES);
    ws_config.max_frame_size = Some(MAX_FRAME_BYTES);

    let Ok(ws_stream) =
        tokio_tungstenite::accept_async_with_config(stream, Some(ws_config)).await
    else {
        return;
    };

    let transport = infer_transport(peer_addr.ip());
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

fn infer_transport(ip: IpAddr) -> TransportKind {
    match ip {
        IpAddr::V4(v4) => classify_ipv4(v4).unwrap_or(TransportKind::Lan),
        IpAddr::V6(_) => TransportKind::Lan,
    }
}
