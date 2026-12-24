//! Outbound WebSocket bridge to the self-hosted stateless E2EE relay (`cliora-mobile-relay`) (R2, ADR-3).
//!
//! Desktop initiates ONLY an outbound connection to the relay (zero public inbound ports required).
//! Authenticates via HMAC-SHA256 `RelayRegister` (`RelayRole::Host`) and multiplexes 1-host-to-N-clients
//! opaque E2EE streams through the exact same `session::run_peer_session` state machine as direct WS.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::STANDARD as B64_STD;
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use mobile_protocol::{
    RelayErrorCode, RelayFrame, RelayRegister, RelayRole, TransportKind,
    DEFAULT_RELAY_HEARTBEAT_SECS, MAX_FRAME_BYTES,
};
use rand::{Rng, RngExt};
use tokio::sync::{mpsc, oneshot, watch, Notify};
use tokio::task::JoinHandle;
use tokio::time::{timeout, Instant};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
use zeroize::Zeroizing;

use crate::mobile_remote::events::{emit_desktop_changed, MobileRemoteChangedEvent};
use crate::mobile_remote::session::{run_peer_session, HostShared};
use crate::mobile_remote::storage::unix_now_secs;

const PEER_QUEUE_CAPACITY: usize = 256;
const CTRL_QUEUE_CAPACITY: usize = 64;
const INITIAL_BACKOFF: Duration = Duration::from_secs(1);
const MAX_BACKOFF: Duration = Duration::from_secs(30);
const IO_TIMEOUT: Duration = Duration::from_secs(10);
const HEARTBEAT: Duration = Duration::from_secs(DEFAULT_RELAY_HEARTBEAT_SECS);
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(DEFAULT_RELAY_HEARTBEAT_SECS * 3);
const WAKE_PING_TIMEOUT: Duration = Duration::from_secs(3);

static SESSION_EPOCH: AtomicU64 = AtomicU64::new(0);

/// Generate a strictly monotonic `session_epoch` seeded from wall-clock milliseconds so
/// reconnects and desktop restarts always carry a higher epoch for atomic relay preemption (R5).
pub(crate) fn next_session_epoch() -> u64 {
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(1);
    let mut prev = SESSION_EPOCH.load(Ordering::Acquire);
    loop {
        let next = prev.saturating_add(1).max(now_ms);
        match SESSION_EPOCH.compare_exchange_weak(
            prev,
            next,
            Ordering::AcqRel,
            Ordering::Acquire,
        ) {
            Ok(_) => return next,
            Err(observed) => prev = observed,
        }
    }
}

/// Connect a WebSocket honoring Cliora's detected system proxy (`crate::remote::proxy`) with
/// automatic direct fallback when the proxy is bypassed or unreachable (R5).
pub(crate) async fn connect_ws_with_system_proxy(
    ws_url: &str,
    ws_config: WebSocketConfig,
    io_timeout: Duration,
) -> Result<WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>, &'static str> {
    let parsed = url::Url::parse(ws_url).map_err(|_| "relay_ws_failed")?;
    let host = parsed.host_str().unwrap_or_default().to_owned();
    let default_port = if parsed.scheme().eq_ignore_ascii_case("wss") {
        443
    } else {
        80
    };
    let port = parsed.port().unwrap_or(default_port);

    if let Some(proxy_settings) = crate::remote::proxy::detect() {
        if !host.is_empty() && !proxy_settings.bypassed(&host) {
            let endpoint = proxy_settings.endpoint.clone();
            let host_clone = host.clone();
            let tcp_res = timeout(
                io_timeout,
                tokio::task::spawn_blocking(move || {
                    crate::remote::proxy::connect_with_memory(&endpoint, &host_clone, port)
                }),
            )
            .await
            .map_err(|_| "relay_timeout")?
            .map_err(|_| "relay_disconnected")?;

            let (std_stream, _greeting) = tcp_res.map_err(|_| "relay_disconnected")?;
            let _ = std_stream.set_nodelay(true);
            std_stream
                .set_nonblocking(true)
                .map_err(|_| "relay_disconnected")?;
            let tokio_stream =
                tokio::net::TcpStream::from_std(std_stream).map_err(|_| "relay_disconnected")?;
            let (ws_stream, _) = timeout(
                io_timeout,
                tokio_tungstenite::client_async_tls_with_config(
                    ws_url,
                    tokio_stream,
                    Some(ws_config),
                    None,
                ),
            )
            .await
            .map_err(|_| "relay_timeout")?
            .map_err(|err| super::diagnose::upgrade_error(&err))?;
            return Ok(ws_stream);
        }
    }

    let (ws_stream, _) = timeout(
        io_timeout,
        tokio_tungstenite::connect_async_with_config(ws_url, Some(ws_config), true),
    )
    .await
    .map_err(|_| "relay_timeout")?
    .map_err(|err| super::diagnose::upgrade_error(&err))?;
    Ok(ws_stream)
}

fn retry_delay(backoff: Duration, stable: bool) -> Duration {
    if stable {
        INITIAL_BACKOFF
    } else {
        backoff
    }
}

/// Apply jitter to reconnect backoff (uniform in `[max(500ms, base/2), base]`) to prevent
/// synchronized thundering-herd reconnect storms after relay restarts or outages (R5).
fn jittered_backoff(base: Duration) -> Duration {
    let base_ms = u64::try_from(base.as_millis()).unwrap_or(1_000).max(500);
    let min_ms = (base_ms / 2).max(500);
    if min_ms >= base_ms {
        return Duration::from_millis(base_ms);
    }
    let chosen = rand::rng().random_range(min_ms..=base_ms);
    Duration::from_millis(chosen)
}

fn is_parked_error(err: &str) -> bool {
    matches!(
        err,
        "relay_auth_failed" | "relay_protocol_mismatch" | "relay_host_replaced"
    )
}

fn bridge_error(code: RelayErrorCode) -> Option<String> {
    // The relay keeps the host socket open when a frame races a client disconnect.
    // Its free-form message is untrusted and must not reach the desktop UI.
    match code {
        RelayErrorCode::ClientNotFound => None,
        RelayErrorCode::ProtocolVersionMismatch => Some("relay_protocol_mismatch".into()),
        RelayErrorCode::HostReplaced => Some("relay_host_replaced".into()),
        RelayErrorCode::HostAlreadyConnected => Some("relay_host_conflict".into()),
        RelayErrorCode::RateLimited => Some("relay_rate_limited".into()),
        RelayErrorCode::RoomFull => Some("relay_room_full".into()),
        RelayErrorCode::AuthFailed => Some("relay_auth_failed".into()),
        _ => Some("relay_disconnected".into()),
    }
}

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
    pub last_response_at: Option<u64>,
    pub next_retry_at: Option<u64>,
}

impl Default for RelayBridgeStatus {
    fn default() -> Self {
        Self {
            state: "disabled".to_owned(),
            error: None,
            url: None,
            room_id: None,
            last_response_at: None,
            next_retry_at: None,
        }
    }
}

/// Handle to a running outbound relay bridge task.
pub struct RelayBridgeHandle {
    shutdown_tx: watch::Sender<bool>,
    retry: Arc<Notify>,
    wake_probe: Arc<Notify>,
    reset_backoff: Arc<AtomicBool>,
    status: Arc<Mutex<RelayBridgeStatus>>,
    task: Option<JoinHandle<()>>,
}

impl RelayBridgeHandle {
    pub fn status(&self) -> RelayBridgeStatus {
        self.status.lock().map(|s| s.clone()).unwrap_or_default()
    }

    /// Manually retry immediately, resetting backoff to `INITIAL_BACKOFF` even if parked (R5).
    pub fn retry_now(&self) {
        self.reset_backoff.store(true, Ordering::Release);
        if self.status().state == "error" {
            self.retry.notify_one();
        }
    }

    /// Trigger an accelerated wake/network-change probe (R5):
    /// - If currently parked in transient error backoff, retries immediately with reset backoff.
    /// - If currently connected, sends an immediate relay heartbeat ping with a short 3s deadline
    ///   so half-open post-sleep sockets are preempted within seconds instead of waiting 60s.
    pub fn notify_network_or_wake(&self) {
        let current = self.status();
        if current.state == "error" {
            // Do not auto-retry parked auth/version/conflict errors on wake.
            if !current.error.as_deref().is_some_and(is_parked_error) {
                self.reset_backoff.store(true, Ordering::Release);
                self.retry.notify_one();
            }
        } else if current.state == "connected" {
            self.wake_probe.notify_one();
        }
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

/// Spawn the persistent outbound relay bridge with jittered exponential backoff reconnect.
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
        ..Default::default()
    }));
    let task_status = Arc::clone(&status);
    let retry = Arc::new(Notify::new());
    let retry_signal = Arc::clone(&retry);
    let wake_probe = Arc::new(Notify::new());
    let wake_probe_signal = Arc::clone(&wake_probe);
    let reset_backoff = Arc::new(AtomicBool::new(false));
    let reset_backoff_flag = Arc::clone(&reset_backoff);

    let task = tokio::spawn(async move {
        let mut backoff = INITIAL_BACKOFF;
        loop {
            if *shutdown_rx.borrow() {
                break;
            }
            set_status(&task_status, shared.app.as_ref(), "connecting", None);
            let mut stable = false;
            match run_relay_connection(
                &relay_ws_url,
                &room_id,
                room_token.as_slice(),
                &shared,
                &task_status,
                &mut shutdown_rx,
                &wake_probe_signal,
                &mut stable,
            )
            .await
            {
                Ok(()) => {
                    // Clean shutdown requested.
                    break;
                }
                Err(err) => {
                    let parked = is_parked_error(&err);
                    backoff = retry_delay(backoff, stable);
                    let wait = if parked {
                        None
                    } else {
                        Some(jittered_backoff(backoff))
                    };
                    if let Ok(mut current) = task_status.lock() {
                        current.next_retry_at =
                            wait.map(|d| unix_now_secs().saturating_add(d.as_secs().max(1)));
                    }
                    set_status(&task_status, shared.app.as_ref(), "error", Some(err));

                    if *shutdown_rx.borrow() {
                        break;
                    }

                    let manual_retry = if let Some(sleep_dur) = wait {
                        tokio::select! {
                            _ = shutdown_rx.changed() => {
                                if *shutdown_rx.borrow() {
                                    break;
                                }
                                false
                            }
                            _ = retry_signal.notified() => true,
                            _ = tokio::time::sleep(sleep_dur) => false,
                        }
                    } else {
                        // Parked on AuthFailed / ProtocolVersionMismatch / HostReplaced:
                        // wait solely for shutdown or explicit user retry.
                        tokio::select! {
                            _ = shutdown_rx.changed() => {
                                if *shutdown_rx.borrow() {
                                    break;
                                }
                                false
                            }
                            _ = retry_signal.notified() => true,
                        }
                    };

                    if manual_retry || reset_backoff_flag.swap(false, Ordering::AcqRel) {
                        backoff = INITIAL_BACKOFF;
                    } else if !parked {
                        backoff = (backoff * 2).min(MAX_BACKOFF);
                    }
                }
            }
        }
        set_status(&task_status, shared.app.as_ref(), "disabled", None);
    });

    RelayBridgeHandle {
        shutdown_tx,
        retry,
        wake_probe,
        reset_backoff,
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
        if state != "error" {
            guard.next_retry_at = None;
        }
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

#[allow(clippy::too_many_arguments)]
async fn run_relay_connection(
    relay_ws_url: &str,
    room_id: &str,
    room_token: &[u8],
    shared: &HostShared,
    status: &Arc<Mutex<RelayBridgeStatus>>,
    shutdown_rx: &mut watch::Receiver<bool>,
    wake_probe: &Arc<Notify>,
    stable: &mut bool,
) -> Result<(), String> {
    let mut ws_config = WebSocketConfig::default();
    ws_config.max_message_size = Some(MAX_FRAME_BYTES);
    ws_config.max_frame_size = Some(MAX_FRAME_BYTES);

    let ws_stream = tokio::select! {
        _ = shutdown_rx.changed() => return Ok(()),
        result = connect_ws_with_system_proxy(relay_ws_url, ws_config, IO_TIMEOUT) => {
            result.map_err(str::to_owned)?
        }
    };

    let (mut ws_sink, mut ws_source) = ws_stream.split();

    // Authenticate into the relay room as Host using HMAC-SHA256 room token + monotonic session_epoch.
    let mut nonce = [0u8; 16];
    rand::rng().fill_bytes(&mut nonce);
    let nonce_b64 = B64_STD.encode(nonce);
    let session_epoch = next_session_epoch();
    let register = RelayRegister::build(
        room_token,
        room_id,
        RelayRole::Host,
        None,
        session_epoch,
        unix_now_secs(),
        nonce_b64,
    )
    .map_err(|err| format!("构造中继认证帧失败：{err}"))?;
    let register_bytes = RelayFrame::Register(register)
        .encode()
        .map_err(|err| format!("编码中继认证帧失败：{err}"))?;
    timeout(
        IO_TIMEOUT,
        ws_sink.send(Message::Binary(register_bytes.into())),
    )
    .await
    .map_err(|_| "relay_timeout")?
    .map_err(|_| "relay_disconnected")?;

    // Wait for `RelayFrame::Registered`.
    let registered_msg = tokio::select! {
        _ = shutdown_rx.changed() => return Ok(()),
        msg = tokio::time::timeout(Duration::from_secs(10), ws_source.next()) => {
            msg.map_err(|_| "relay_timeout".to_owned())?
        }
    };
    let Some(Ok(Message::Binary(reg_bytes))) = registered_msg else {
        return Err("中继未返回有效注册响应".to_owned());
    };
    match RelayFrame::decode(&reg_bytes).map_err(|_| "relay_incompatible")? {
        RelayFrame::Registered(ack) if ack.role == RelayRole::Host && ack.room_id == room_id => {
            if let Ok(mut current) = status.lock() {
                current.last_response_at = Some(unix_now_secs());
            }
            set_status(status, shared.app.as_ref(), "connected", None);
        }
        RelayFrame::Error { code, .. } => {
            return Err(bridge_error(code).unwrap_or_else(|| "relay_ws_failed".into()));
        }
        _ => {
            return Err("中继返回了意外的首帧".to_owned());
        }
    }

    // Split reader/writer tasks with a dedicated high-priority control/Pong channel so heavy
    // Forward data bursts can never starve or drop relay heartbeats (R6).
    let (ctrl_out_tx, mut ctrl_out_rx) = mpsc::channel::<Message>(CTRL_QUEUE_CAPACITY);
    let (data_out_tx, mut data_out_rx) = mpsc::channel::<RelayFrame>(PEER_QUEUE_CAPACITY * 2);
    let (writer_err_tx, mut writer_err_rx) = oneshot::channel::<String>();

    let writer_task = tokio::spawn(async move {
        let mut sink = ws_sink;
        loop {
            let next_msg = tokio::select! {
                biased;
                maybe_ctrl = ctrl_out_rx.recv() => maybe_ctrl,
                maybe_data = data_out_rx.recv() => {
                    match maybe_data {
                        Some(frame) => match frame.encode() {
                            Ok(bytes) => Some(Message::Binary(bytes.into())),
                            Err(_) => continue,
                        },
                        None => None,
                    }
                }
            };
            let Some(msg) = next_msg else {
                break;
            };
            let is_close = matches!(msg, Message::Close(_));
            if !matches!(timeout(IO_TIMEOUT, sink.send(msg)).await, Ok(Ok(()))) {
                let _ = writer_err_tx.send("relay_disconnected".to_owned());
                break;
            }
            if is_close {
                break;
            }
        }
    });

    // Multiplexed per-client E2EE session channels: `conn_id -> inbound_tx`.
    let mut clients: HashMap<String, mpsc::Sender<Vec<u8>>> = HashMap::new();
    let registered_at = Instant::now();
    let mut last_response = registered_at;
    let mut wake_deadline: Option<Instant> = None;
    let mut heartbeat = tokio::time::interval(HEARTBEAT);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    heartbeat.tick().await; // consume immediate first tick

    let result = loop {
        let idle_deadline = last_response + RESPONSE_TIMEOUT;
        let effective_deadline = match wake_deadline {
            Some(wd) => wd.min(idle_deadline),
            None => idle_deadline,
        };

        tokio::select! {
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    let _ = ctrl_out_tx.try_send(Message::Close(None));
                    break Ok(());
                }
            }
            err_res = &mut writer_err_rx => {
                break Err(err_res.unwrap_or_else(|_| "relay_disconnected".to_owned()));
            }
            _ = wake_probe.notified() => {
                let ping = RelayFrame::Ping { timestamp: unix_now_secs() };
                if let Ok(bytes) = ping.encode() {
                    if ctrl_out_tx.try_send(Message::Binary(bytes.into())).is_err() {
                        break Err("relay_disconnected".into());
                    }
                    wake_deadline = Some(Instant::now() + WAKE_PING_TIMEOUT);
                }
            }
            _ = tokio::time::sleep_until(effective_deadline) => {
                break Err("relay_timeout".into());
            }
            _ = heartbeat.tick() => {
                let ping = RelayFrame::Ping { timestamp: unix_now_secs() };
                if let Ok(bytes) = ping.encode() {
                    if ctrl_out_tx.try_send(Message::Binary(bytes.into())).is_err() {
                        break Err("中继心跳发送失败".to_owned());
                    }
                }
            }
            maybe_in = ws_source.next() => {
                if matches!(maybe_in, Some(Ok(Message::Binary(_) | Message::Pong(_) | Message::Ping(_)))) {
                    last_response = Instant::now();
                    wake_deadline = None;
                    *stable = registered_at.elapsed() >= HEARTBEAT;
                    if let Ok(mut current) = status.lock() {
                        current.last_response_at = Some(unix_now_secs());
                    }
                }
                match maybe_in {
                    Some(Ok(Message::Binary(data))) => {
                        let Ok(frame) = RelayFrame::decode(&data) else {
                            break Err("relay_incompatible".into());
                        };
                        match frame {
                            RelayFrame::Forward { conn_id, payload } => {
                                let tx = clients.entry(conn_id.clone()).or_insert_with(|| {
                                    spawn_relayed_peer(shared.clone(), conn_id.clone(), data_out_tx.clone())
                                }).clone();
                                if tx.try_send(payload).is_err() {
                                    // Never block other devices on a stalled peer.
                                    clients.remove(&conn_id);
                                }
                            }
                            RelayFrame::ClientConnected { conn_id, .. } => {
                                clients.entry(conn_id.clone()).or_insert_with(|| {
                                    spawn_relayed_peer(shared.clone(), conn_id, data_out_tx.clone())
                                });
                            }
                            RelayFrame::ClientDisconnected { conn_id, .. } => {
                                clients.remove(&conn_id);
                            }
                            RelayFrame::Ping { timestamp } => {
                                if let Ok(bytes) = (RelayFrame::Pong { timestamp }).encode() {
                                    let _ = ctrl_out_tx.try_send(Message::Binary(bytes.into()));
                                }
                            }
                            RelayFrame::Pong { .. } | RelayFrame::HostOnline { .. } | RelayFrame::HostOffline { .. } => {}
                            RelayFrame::Error { code, .. } => {
                                if let Some(reason) = bridge_error(code) {
                                    break Err(reason);
                                }
                            }
                            RelayFrame::Register(_) | RelayFrame::Registered(_) => {}
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        let _ = ctrl_out_tx.try_send(Message::Pong(payload));
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(Message::Close(_))) | None => {
                        break Err("relay_disconnected".into());
                    }
                    Some(Err(_)) => {
                        break Err("relay_disconnected".into());
                    }
                    Some(Ok(_)) => {}
                }
            }
        }
    };

    // Dropping all client senders cleanly terminates their `run_peer_session` tasks.
    clients.clear();
    drop(ctrl_out_tx);
    drop(data_out_tx);
    if result.is_ok() {
        let _ = timeout(Duration::from_secs(1), writer_task).await;
    } else {
        writer_task.abort();
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn late_client_frames_do_not_end_the_host_bridge() {
        assert_eq!(bridge_error(RelayErrorCode::ClientNotFound), None);
        assert!(bridge_error(RelayErrorCode::ProtocolError).is_some());
        assert!(bridge_error(RelayErrorCode::AuthFailed).is_some());
    }

    #[test]
    fn stable_bridge_resets_the_next_retry_window() {
        assert_eq!(retry_delay(MAX_BACKOFF, false), MAX_BACKOFF);
        assert_eq!(retry_delay(MAX_BACKOFF, true), INITIAL_BACKOFF);
    }

    #[test]
    fn session_epoch_is_strictly_monotonic_and_v2_errors_map_and_park_correctly() {
        let e1 = next_session_epoch();
        let e2 = next_session_epoch();
        let e3 = next_session_epoch();
        assert!(e2 > e1 && e3 > e2, "session_epoch must strictly increase");

        assert_eq!(
            bridge_error(RelayErrorCode::ProtocolVersionMismatch),
            Some("relay_protocol_mismatch".into())
        );
        assert_eq!(
            bridge_error(RelayErrorCode::HostReplaced),
            Some("relay_host_replaced".into())
        );
        assert_eq!(
            bridge_error(RelayErrorCode::HostAlreadyConnected),
            Some("relay_host_conflict".into())
        );
        assert_eq!(
            bridge_error(RelayErrorCode::RateLimited),
            Some("relay_rate_limited".into())
        );

        assert!(is_parked_error("relay_auth_failed"));
        assert!(is_parked_error("relay_protocol_mismatch"));
        assert!(is_parked_error("relay_host_replaced"));
        assert!(!is_parked_error("relay_disconnected"));
        assert!(!is_parked_error("relay_timeout"));

        for _ in 0..16 {
            let jittered = jittered_backoff(Duration::from_secs(10));
            assert!(
                jittered >= Duration::from_millis(500) && jittered <= Duration::from_secs(10),
                "jittered backoff out of bounds: {jittered:?}"
            );
        }
    }
}
