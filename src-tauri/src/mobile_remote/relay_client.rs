//! Outbound WebSocket bridge to the self-hosted stateless E2EE relay (`cliora-mobile-relay`) (R2, ADR-3).
//!
//! Desktop initiates ONLY an outbound connection to the relay (zero public inbound ports required).
//! Authenticates via HMAC-SHA256 `RelayRegister` (`RelayRole::Host`) and multiplexes 1-host-to-N-clients
//! opaque E2EE streams through the exact same `session::run_peer_session` state machine as direct WS.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as B64_STD;
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use mobile_protocol::{
    RelayFrame, RelayRegister, RelayRole, TransportKind, DEFAULT_RELAY_HEARTBEAT_SECS,
    MAX_FRAME_BYTES,
};
use rand::Rng;
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;
use zeroize::Zeroizing;

use crate::mobile_remote::events::{emit_desktop_changed, MobileRemoteChangedEvent};
use crate::mobile_remote::session::{run_peer_session, HostShared};
use crate::mobile_remote::storage::unix_now_secs;

const PEER_QUEUE_CAPACITY: usize = 256;
const INITIAL_BACKOFF: Duration = Duration::from_secs(1);
const MAX_BACKOFF: Duration = Duration::from_secs(30);

/// Observable outbound relay bridge status surfaced to desktop Settings UI.
#[derive(Clone, Debug, Eq, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayBridgeStatus {
    /// `disabled` | `connecting` | `connected` | `error`
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room_id: Option<String>,
}

impl Default for RelayBridgeStatus {
    fn default() -> Self {
        Self {
            state: "disabled".to_owned(),
            error: None,
            url: None,
            room_id: None,
        }
    }
}

/// Handle to a running outbound relay bridge task.
pub struct RelayBridgeHandle {
    shutdown_tx: watch::Sender<bool>,
    status: Arc<Mutex<RelayBridgeStatus>>,
    task: Option<JoinHandle<()>>,
}

impl RelayBridgeHandle {
    pub fn status(&self) -> RelayBridgeStatus {
        self.status
            .lock()
            .map(|s| s.clone())
            .unwrap_or_default()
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

/// Spawn the persistent outbound relay bridge with exponential backoff reconnect.
pub fn start_relay_bridge(
    relay_ws_url: String,
    room_id: String,
    room_token: Zeroizing<Vec<u8>>,
    shared: HostShared,
) -> RelayBridgeHandle {
    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
    let status = Arc::new(Mutex::new(RelayBridgeStatus {
        state: "connecting".to_owned(),
        error: None,
        url: Some(relay_ws_url.clone()),
        room_id: Some(room_id.clone()),
    }));
    let task_status = Arc::clone(&status);

    let task = tokio::spawn(async move {
        let mut backoff = INITIAL_BACKOFF;
        loop {
            if *shutdown_rx.borrow() {
                break;
            }
            set_status(&task_status, shared.app.as_ref(), "connecting", None);
            match run_relay_connection(
                &relay_ws_url,
                &room_id,
                room_token.as_slice(),
                &shared,
                &task_status,
                &mut shutdown_rx,
            )
            .await
            {
                Ok(()) => {
                    // Clean shutdown requested.
                    break;
                }
                Err(err) => {
                    set_status(&task_status, shared.app.as_ref(), "error", Some(err));
                }
            }

            if *shutdown_rx.borrow() {
                break;
            }
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                }
                _ = tokio::time::sleep(backoff) => {}
            }
            backoff = (backoff * 2).min(MAX_BACKOFF);
        }
        set_status(&task_status, shared.app.as_ref(), "disabled", None);
    });

    RelayBridgeHandle {
        shutdown_tx,
        status,
        task: Some(task),
    }
}

fn set_status(
    status: &Arc<Mutex<RelayBridgeStatus>>,
    app: Option<&tauri::AppHandle>,
    state: &str,
    error: Option<String>,
) {
    let changed = if let Ok(mut guard) = status.lock() {
        let diff = guard.state != state || guard.error != error;
        guard.state = state.to_owned();
        guard.error = error.clone();
        diff
    } else {
        false
    };
    if changed {
        let mut evt = MobileRemoteChangedEvent::simple("relay_changed");
        evt.state = Some(state.to_owned());
        evt.error = error;
        emit_desktop_changed(app, evt);
    }
}

async fn run_relay_connection(
    relay_ws_url: &str,
    room_id: &str,
    room_token: &[u8],
    shared: &HostShared,
    status: &Arc<Mutex<RelayBridgeStatus>>,
    shutdown_rx: &mut watch::Receiver<bool>,
) -> Result<(), String> {
    let mut ws_config = WebSocketConfig::default();
    ws_config.max_message_size = Some(MAX_FRAME_BYTES);
    ws_config.max_frame_size = Some(MAX_FRAME_BYTES);

    let (ws_stream, _) = tokio_tungstenite::connect_async_with_config(
        relay_ws_url,
        Some(ws_config),
        true,
    )
    .await
    .map_err(|err| format!("无法连接自托管中继：{err}"))?;

    let (mut ws_sink, mut ws_source) = ws_stream.split();

    // Authenticate into the relay room as Host using HMAC-SHA256 room token.
    let mut nonce = [0u8; 16];
    rand::rng().fill_bytes(&mut nonce);
    let nonce_b64 = B64_STD.encode(nonce);
    let register = RelayRegister::build(
        room_token,
        room_id,
        RelayRole::Host,
        None,
        unix_now_secs(),
        nonce_b64,
    )
    .map_err(|err| format!("构造中继认证帧失败：{err}"))?;
    let register_bytes = RelayFrame::Register(register)
        .encode()
        .map_err(|err| format!("编码中继认证帧失败：{err}"))?;
    ws_sink
        .send(Message::Binary(register_bytes.into()))
        .await
        .map_err(|err| format!("发送中继认证帧失败：{err}"))?;

    // Wait for `RelayFrame::Registered`.
    let registered_msg = tokio::select! {
        _ = shutdown_rx.changed() => return Ok(()),
        msg = tokio::time::timeout(Duration::from_secs(10), ws_source.next()) => {
            msg.map_err(|_| "中继注册响应超时".to_owned())?
        }
    };
    let Some(Ok(Message::Binary(reg_bytes))) = registered_msg else {
        return Err("中继未返回有效注册响应".to_owned());
    };
    match RelayFrame::decode(&reg_bytes).map_err(|err| err.to_string())? {
        RelayFrame::Registered(_) => {
            set_status(status, shared.app.as_ref(), "connected", None);
        }
        RelayFrame::Error { code, message } => {
            return Err(format!("中继拒绝注册 ({code:?})：{message}"));
        }
        _ => {
            return Err("中继返回了意外的首帧".to_owned());
        }
    }

    // Multiplexed per-client E2EE session channels: `conn_id -> inbound_tx`.
    let mut clients: HashMap<String, mpsc::Sender<Vec<u8>>> = HashMap::new();
    let (relay_out_tx, mut relay_out_rx) = mpsc::channel::<RelayFrame>(PEER_QUEUE_CAPACITY * 2);
    let mut heartbeat = tokio::time::interval(Duration::from_secs(DEFAULT_RELAY_HEARTBEAT_SECS));
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    heartbeat.tick().await; // consume immediate first tick

    let result = loop {
        tokio::select! {
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    let _ = ws_sink.send(Message::Close(None)).await;
                    break Ok(());
                }
            }
            _ = heartbeat.tick() => {
                let ping = RelayFrame::Ping { timestamp: unix_now_secs() };
                if let Ok(bytes) = ping.encode() {
                    if ws_sink.send(Message::Binary(bytes.into())).await.is_err() {
                        break Err("中继心跳发送失败".to_owned());
                    }
                }
            }
            maybe_out = relay_out_rx.recv() => {
                let Some(frame) = maybe_out else {
                    break Ok(());
                };
                if let Ok(bytes) = frame.encode() {
                    if ws_sink.send(Message::Binary(bytes.into())).await.is_err() {
                        break Err("中继转发写入失败".to_owned());
                    }
                }
            }
            maybe_in = ws_source.next() => {
                match maybe_in {
                    Some(Ok(Message::Binary(data))) => {
                        let Ok(frame) = RelayFrame::decode(&data) else {
                            continue;
                        };
                        match frame {
                            RelayFrame::Forward { conn_id, payload } => {
                                let tx = clients.entry(conn_id.clone()).or_insert_with(|| {
                                    spawn_relayed_peer(shared.clone(), conn_id.clone(), relay_out_tx.clone())
                                }).clone();
                                if tx.send(payload).await.is_err() {
                                    // Session task exited; recreate on next forward or remove stale entry.
                                    clients.remove(&conn_id);
                                }
                            }
                            RelayFrame::ClientConnected { conn_id, .. } => {
                                clients.entry(conn_id.clone()).or_insert_with(|| {
                                    spawn_relayed_peer(shared.clone(), conn_id, relay_out_tx.clone())
                                });
                            }
                            RelayFrame::ClientDisconnected { conn_id, .. } => {
                                clients.remove(&conn_id);
                            }
                            RelayFrame::Ping { timestamp } => {
                                let _ = relay_out_tx.try_send(RelayFrame::Pong { timestamp });
                            }
                            RelayFrame::Pong { .. } | RelayFrame::HostOnline { .. } | RelayFrame::HostOffline { .. } => {}
                            RelayFrame::Error { code, message } => {
                                break Err(format!("中继错误 ({code:?})：{message}"));
                            }
                            RelayFrame::Register(_) | RelayFrame::Registered(_) => {}
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        let _ = ws_sink.send(Message::Pong(payload)).await;
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(Message::Close(_))) | None => {
                        break Err("中继连接已关闭".to_owned());
                    }
                    Some(Err(err)) => {
                        break Err(format!("中继连接中断：{err}"));
                    }
                    Some(Ok(_)) => {}
                }
            }
        }
    };

    // Dropping all client senders cleanly terminates their `run_peer_session` tasks.
    clients.clear();
    result
}

fn spawn_relayed_peer(
    shared: HostShared,
    conn_id: String,
    relay_out_tx: mpsc::Sender<RelayFrame>,
) -> mpsc::Sender<Vec<u8>> {
    let (inbound_tx, inbound_rx) = mpsc::channel::<Vec<u8>>(PEER_QUEUE_CAPACITY);
    let (peer_out_tx, mut peer_out_rx) = mpsc::channel::<Vec<u8>>(PEER_QUEUE_CAPACITY);

    tokio::spawn(async move {
        while let Some(payload) = peer_out_rx.recv().await {
            if relay_out_tx
                .send(RelayFrame::Forward {
                    conn_id: conn_id.clone(),
                    payload,
                })
                .await
                .is_err()
            {
                break;
            }
        }
    });

    tokio::spawn(run_peer_session(
        shared,
        TransportKind::Relay,
        inbound_rx,
        peer_out_tx,
    ));

    inbound_tx
}
