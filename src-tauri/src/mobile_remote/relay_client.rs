//! Outbound WebSocket bridge to the self-hosted stateless E2EE relay (`cliora-mobile-relay`) (R2, ADR-3).
//!
//! Desktop initiates ONLY an outbound connection to the relay (zero public inbound ports required).
//! Authenticates via HMAC-SHA256 `RelayRegister` (`RelayRole::Host`) and multiplexes 1-host-to-N-clients
//! opaque E2EE streams through the exact same `session::run_peer_session` state machine as direct WS.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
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
use crate::mobile_remote::session::{run_peer_session_with_kick, HostShared};
use crate::mobile_remote::storage::unix_now_secs;

const PEER_QUEUE_CAPACITY: usize = 512;
const CTRL_QUEUE_CAPACITY: usize = 64;
const INITIAL_BACKOFF: Duration = Duration::from_secs(2);
const MAX_BACKOFF: Duration = Duration::from_secs(60);
const IO_TIMEOUT: Duration = Duration::from_secs(10);
const HEARTBEAT: Duration = Duration::from_secs(DEFAULT_RELAY_HEARTBEAT_SECS);
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(DEFAULT_RELAY_HEARTBEAT_SECS * 2);
const WAKE_PING_TIMEOUT: Duration = Duration::from_secs(3);
const WAKE_COOLDOWN: Duration = Duration::from_secs(10);
const MAX_TRANSIENT_RETRIES: u32 = 8;
const MAX_ENDPOINT_RETRIES: u32 = 2;
const MAX_AUTH_RETRIES: u32 = 1;

#[derive(Clone, Copy, Debug)]
struct RelayTiming {
    initial_backoff: Duration,
    max_backoff: Duration,
    io_timeout: Duration,
    heartbeat: Duration,
    response_timeout: Duration,
    wake_ping_timeout: Duration,
    wake_cooldown: Duration,
    max_transient_retries: u32,
    max_endpoint_retries: u32,
    max_auth_retries: u32,
}

impl Default for RelayTiming {
    fn default() -> Self {
        Self {
            initial_backoff: INITIAL_BACKOFF,
            max_backoff: MAX_BACKOFF,
            io_timeout: IO_TIMEOUT,
            heartbeat: HEARTBEAT,
            response_timeout: RESPONSE_TIMEOUT,
            wake_ping_timeout: WAKE_PING_TIMEOUT,
            wake_cooldown: WAKE_COOLDOWN,
            max_transient_retries: MAX_TRANSIENT_RETRIES,
            max_endpoint_retries: MAX_ENDPOINT_RETRIES,
            max_auth_retries: MAX_AUTH_RETRIES,
        }
    }
}

enum ConnectionExit {
    Shutdown,
    Reconnect,
}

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
/// automatic direct fallback when the proxy is bypassed, unreachable, or fails TLS/WS handshake (R5, R9).
pub(crate) async fn connect_ws_with_system_proxy(
    ws_url: &str,
    ws_config: WebSocketConfig,
    io_timeout: Duration,
) -> Result<WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>, &'static str> {
    let deadline = Instant::now() + io_timeout;
    let detect_budget = (io_timeout / 3)
        .max(Duration::from_millis(250))
        .min(Duration::from_secs(3))
        .min(io_timeout);
    let proxy_settings = timeout(
        detect_budget,
        tokio::task::spawn_blocking(crate::remote::proxy::detect),
    )
    .await
    .ok()
    .and_then(Result::ok)
    .flatten();
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err("relay_timeout");
    }
    connect_ws_with_proxy_settings(ws_url, ws_config, remaining, proxy_settings, false).await
}

/// Ensure rustls has a process-wide CryptoProvider installed before opening any `wss://` socket.
/// Necessary because `reqwest` (`aws-lc-rs`) and `tokio-tungstenite` (`ring`) unify both features
/// on `rustls`, which otherwise panics inside `ClientConfig::builder()` and stalls the bridge task.
pub(crate) fn ensure_rustls_crypto_provider() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
}

pub(crate) async fn connect_ws_with_proxy_settings(
    ws_url: &str,
    ws_config: WebSocketConfig,
    io_timeout: Duration,
    proxy_settings: Option<crate::remote::proxy::Settings>,
    allow_proxy_for_loopback: bool,
) -> Result<WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>, &'static str> {
    ensure_rustls_crypto_provider();
    let parsed = url::Url::parse(ws_url).map_err(|_| "relay_ws_failed")?;
    let host = parsed.host_str().unwrap_or_default().to_owned();
    let default_port = if parsed.scheme().eq_ignore_ascii_case("wss") {
        443
    } else {
        80
    };
    let port = parsed.port().unwrap_or(default_port);

    let proxy_endpoint = proxy_settings.and_then(|settings| {
        if host.is_empty() {
            return None;
        }
        if !allow_proxy_for_loopback && settings.bypassed(&host) {
            return None;
        }
        Some(settings.endpoint)
    });

    if let Some(endpoint) = proxy_endpoint {
        let host_clone = host.clone();
        connect_ws_via_proxy_with_fallback(
            ws_url,
            ws_config,
            io_timeout,
            Some(move || async move {
                let std_stream = tokio::task::spawn_blocking(move || {
                    crate::remote::proxy::connect_client_first(&endpoint, &host_clone, port)
                })
                .await
                .map_err(|_| "relay_disconnected")?
                .map_err(|_| "relay_disconnected")?;
                let _ = std_stream.set_nodelay(true);
                std_stream
                    .set_nonblocking(true)
                    .map_err(|_| "relay_disconnected")?;
                tokio::net::TcpStream::from_std(std_stream).map_err(|_| "relay_disconnected")
            }),
        )
        .await
    } else {
        connect_ws_via_proxy_with_fallback::<
            fn() -> std::future::Ready<Result<tokio::net::TcpStream, &'static str>>,
            _,
        >(ws_url, ws_config, io_timeout, None)
        .await
    }
}

async fn connect_ws_via_proxy_with_fallback<F, Fut>(
    ws_url: &str,
    ws_config: WebSocketConfig,
    io_timeout: Duration,
    proxy_connect: Option<F>,
) -> Result<WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>, &'static str>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<tokio::net::TcpStream, &'static str>>,
{
    let deadline = Instant::now() + io_timeout;

    if let Some(connect_fn) = proxy_connect {
        // Reserve at least half the timeout budget for direct fallback if the proxy hangs or fails.
        let proxy_budget = (io_timeout / 2)
            .max(Duration::from_millis(250))
            .min(io_timeout);
        let proxy_ws_config = ws_config;
        let proxy_attempt = timeout(proxy_budget, async move {
            let tokio_stream = connect_fn().await?;
            let (ws_stream, _) = tokio_tungstenite::client_async_tls_with_config(
                ws_url,
                tokio_stream,
                Some(proxy_ws_config),
                None,
            )
            .await
            .map_err(|err| super::diagnose::upgrade_error(&err))?;
            Ok::<_, &'static str>(ws_stream)
        })
        .await;

        if let Ok(Ok(ws_stream)) = proxy_attempt {
            return Ok(ws_stream);
        }
        // Proxy connect, TLS handshake, WS upgrade, or proxy timeout failed ->
        // automatically fall back to direct connection within the remaining timeout budget.
    }

    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err("relay_timeout");
    }

    let (ws_stream, _) = timeout(
        remaining,
        tokio_tungstenite::connect_async_with_config(ws_url, Some(ws_config), true),
    )
    .await
    .map_err(|_| "relay_timeout")?
    .map_err(|err| super::diagnose::upgrade_error(&err))?;
    Ok(ws_stream)
}

fn retry_delay(backoff: Duration, stable: bool, initial_backoff: Duration) -> Duration {
    if stable {
        initial_backoff
    } else {
        backoff
    }
}

/// Apply jitter to reconnect backoff (uniform in `[max(floor, base/2), base]`) to prevent
/// synchronized thundering-herd reconnect storms after relay restarts or outages (R5).
fn jittered_backoff(base: Duration, initial_backoff: Duration) -> Duration {
    let floor_ms = u64::try_from((initial_backoff / 2).as_millis())
        .unwrap_or(500)
        .clamp(1, 500);
    let base_ms = u64::try_from(base.as_millis())
        .unwrap_or(1_000)
        .max(floor_ms);
    let min_ms = (base_ms / 2).max(floor_ms);
    if min_ms >= base_ms {
        return Duration::from_millis(base_ms);
    }
    let chosen = rand::rng().random_range(min_ms..=base_ms);
    Duration::from_millis(chosen)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ErrorPolicy {
    /// Non-recoverable immediately (`protocol_mismatch`, `host_replaced`).
    PermanentImmediate,
    /// Auth failures allow one transient retry during server restarts, then park permanently.
    AuthLimited,
    /// Endpoint/TLS/incompatible errors get a short retry budget before parking.
    EndpointLimited,
    /// Transient disconnects/timeouts/restarts get a bounded exponential-backoff budget.
    Transient,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ParkKind {
    /// Requires explicit user action (`reconnect_now` or config change).
    Permanent,
    /// Bounded automatic retry budget exhausted; stays idle until manual reconnect or OS wake / IP change.
    BudgetExhausted,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct RetryDecision {
    park: Option<ParkKind>,
    retry_attempt: u32,
    max_retry_attempts: u32,
}

fn classify_error(err: &str) -> ErrorPolicy {
    match err {
        "relay_protocol_mismatch" | "relay_host_replaced" => ErrorPolicy::PermanentImmediate,
        "relay_auth_failed" => ErrorPolicy::AuthLimited,
        "relay_tls_failed" | "relay_incompatible" => ErrorPolicy::EndpointLimited,
        _ => ErrorPolicy::Transient,
    }
}

fn evaluate_retry_policy(
    err: &str,
    consecutive_failures: u32,
    consecutive_auth_failures: u32,
    timing: RelayTiming,
) -> RetryDecision {
    match classify_error(err) {
        ErrorPolicy::PermanentImmediate => RetryDecision {
            park: Some(ParkKind::Permanent),
            retry_attempt: 0,
            max_retry_attempts: 0,
        },
        ErrorPolicy::AuthLimited => {
            let max = timing.max_auth_retries;
            let attempt = consecutive_auth_failures.min(max);
            let park = if consecutive_auth_failures > max {
                Some(ParkKind::Permanent)
            } else if consecutive_failures > timing.max_transient_retries {
                Some(ParkKind::BudgetExhausted)
            } else {
                None
            };
            RetryDecision {
                park,
                retry_attempt: attempt,
                max_retry_attempts: max,
            }
        }
        ErrorPolicy::EndpointLimited => {
            let max = timing.max_endpoint_retries;
            let attempt = consecutive_failures.min(max);
            let park = (consecutive_failures > max).then_some(ParkKind::BudgetExhausted);
            RetryDecision {
                park,
                retry_attempt: attempt,
                max_retry_attempts: max,
            }
        }
        ErrorPolicy::Transient => {
            let max = timing.max_transient_retries;
            let attempt = consecutive_failures.min(max);
            let park = (consecutive_failures > max).then_some(ParkKind::BudgetExhausted);
            RetryDecision {
                park,
                retry_attempt: attempt,
                max_retry_attempts: max,
            }
        }
    }
}

fn rate_limited_floor(err: &str, backoff: Duration, timing: RelayTiming) -> Duration {
    if err == "relay_rate_limited" {
        backoff.max((timing.initial_backoff * 4).min(timing.max_backoff))
    } else {
        backoff
    }
}

#[derive(Default)]
struct BridgeControlState {
    park_kind: Option<ParkKind>,
    last_attempt_at: Option<Instant>,
    last_probe_at: Option<Instant>,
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
        RelayErrorCode::Timeout => Some("relay_timeout".into()),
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
    #[serde(default)]
    pub retry_attempt: u32,
    #[serde(default)]
    pub max_retry_attempts: u32,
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
            retry_attempt: 0,
            max_retry_attempts: 0,
        }
    }
}

/// Handle to a running outbound relay bridge task.
pub struct RelayBridgeHandle {
    shutdown_tx: watch::Sender<bool>,
    reconnect_tx: watch::Sender<u64>,
    wake_retry: Arc<Notify>,
    wake_network_reset: Arc<Notify>,
    wake_probe: Arc<Notify>,
    wake_cooldown: Duration,
    control: Arc<Mutex<BridgeControlState>>,
    status: Arc<Mutex<RelayBridgeStatus>>,
    task: Option<JoinHandle<()>>,
}

impl RelayBridgeHandle {
    pub fn status(&self) -> RelayBridgeStatus {
        let mut current = self.status.lock().map(|s| s.clone()).unwrap_or_default();
        if current.state == "connecting"
            && self.task.as_ref().is_some_and(JoinHandle::is_finished)
        {
            current.state = "error".to_owned();
            if current.error.is_none() {
                current.error = Some("relay_disconnected".to_owned());
            }
        }
        current
    }

    /// Immediately cancel any in-flight connect, active session, backoff wait, or parked error
    /// and reconnect fresh with reset retry budget and backoff.
    pub fn reconnect_now(&self) {
        self.reconnect_tx.send_modify(|gen| {
            *gen = gen.wrapping_add(1);
        });
    }

    /// Manually retry immediately, resetting backoff and retry budget in any state (R1, R5).
    pub fn retry_now(&self) {
        self.reconnect_now();
    }

    /// Accelerate a scheduled backoff retry when the user returns to the window, respecting
    /// `wake_cooldown` and never unparking stopped/permanent errors or disturbing live sockets.
    pub fn wake_if_retrying(&self) {
        let current = self.status();
        if current.state != "error" || current.next_retry_at.is_none() {
            return;
        }
        let allowed = self
            .control
            .lock()
            .map(|ctrl| {
                ctrl.park_kind.is_none()
                    && ctrl
                        .last_attempt_at
                        .is_none_or(|ts| ts.elapsed() >= self.wake_cooldown)
            })
            .unwrap_or(false);
        if allowed {
            self.wake_retry.notify_one();
        }
    }

    /// Trigger a state- and frequency-aware wake/network-change response (R5):
    /// - If currently connected, sends a throttled heartbeat ping with a short 3s deadline so
    ///   half-open post-sleep sockets are preempted quickly.
    /// - If waiting in backoff, accelerates the retry (subject to `wake_cooldown`).
    /// - If parked because the bounded retry budget was exhausted, grants one fresh bounded
    ///   retry cycle (subject to `wake_cooldown`).
    /// - If permanently parked (`auth_failed` repeated, `protocol_mismatch`, `host_replaced`),
    ///   does nothing and waits for explicit user action (`reconnect_now`).
    pub fn notify_network_or_wake(&self) {
        let current = self.status();
        if current.state == "connected" {
            let allowed = self
                .control
                .lock()
                .map(|mut ctrl| {
                    let ok = ctrl
                        .last_probe_at
                        .is_none_or(|ts| ts.elapsed() >= self.wake_cooldown);
                    if ok {
                        ctrl.last_probe_at = Some(Instant::now());
                    }
                    ok
                })
                .unwrap_or(false);
            if allowed {
                self.wake_probe.notify_one();
            }
            return;
        }
        if current.state != "error" {
            return;
        }
        let action = self.control.lock().ok().and_then(|ctrl| {
            let cooled = ctrl
                .last_attempt_at
                .is_none_or(|ts| ts.elapsed() >= self.wake_cooldown);
            if !cooled {
                return None;
            }
            match ctrl.park_kind {
                Some(ParkKind::Permanent) => None,
                Some(ParkKind::BudgetExhausted) => Some(true),
                None if current.next_retry_at.is_some() => Some(false),
                None => None,
            }
        });
        match action {
            Some(true) => self.wake_network_reset.notify_one(),
            Some(false) => self.wake_retry.notify_one(),
            None => {}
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

impl Drop for RelayBridgeHandle {
    fn drop(&mut self) {
        self.stop_nonblocking();
    }
}

/// Spawn the persistent outbound relay bridge with jittered exponential backoff reconnect.
pub fn start_relay_bridge(
    relay_ws_url: String,
    room_id: String,
    room_token: Zeroizing<Vec<u8>>,
    shared: HostShared,
) -> RelayBridgeHandle {
    start_relay_bridge_with_timing(
        relay_ws_url,
        room_id,
        room_token,
        shared,
        RelayTiming::default(),
    )
}

fn start_relay_bridge_with_timing(
    relay_ws_url: String,
    room_id: String,
    room_token: Zeroizing<Vec<u8>>,
    shared: HostShared,
    timing: RelayTiming,
) -> RelayBridgeHandle {
    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
    let (reconnect_tx, mut reconnect_rx) = watch::channel(0u64);
    let status = Arc::new(Mutex::new(RelayBridgeStatus {
        state: "connecting".to_owned(),
        error: None,
        url: Some(relay_ws_url.clone()),
        room_id: Some(room_id.clone()),
        ..Default::default()
    }));
    let task_status = Arc::clone(&status);
    let wake_retry = Arc::new(Notify::new());
    let wake_retry_signal = Arc::clone(&wake_retry);
    let wake_network_reset = Arc::new(Notify::new());
    let wake_network_reset_signal = Arc::clone(&wake_network_reset);
    let wake_probe = Arc::new(Notify::new());
    let wake_probe_signal = Arc::clone(&wake_probe);
    let control = Arc::new(Mutex::new(BridgeControlState::default()));
    let task_control = Arc::clone(&control);

    let task = tokio::spawn(async move {
        let mut backoff = timing.initial_backoff;
        let mut consecutive_failures: u32 = 0;
        let mut consecutive_auth_failures: u32 = 0;
        let mut active_retry_attempt: u32 = 0;
        let mut active_max_retries: u32 = 0;
        loop {
            if *shutdown_rx.borrow() {
                break;
            }
            let _ = reconnect_rx.borrow_and_update();
            if let Ok(mut ctrl) = task_control.lock() {
                ctrl.park_kind = None;
                ctrl.last_attempt_at = Some(Instant::now());
            }
            set_status_detail(
                &task_status,
                shared.app.as_ref(),
                "connecting",
                None,
                None,
                active_retry_attempt,
                active_max_retries,
            );
            let mut connected_once = false;
            let mut stable = false;
            match run_relay_connection(
                &relay_ws_url,
                &room_id,
                room_token.as_slice(),
                &shared,
                &task_status,
                &mut shutdown_rx,
                &mut reconnect_rx,
                &wake_probe_signal,
                timing,
                &mut connected_once,
                &mut stable,
            )
            .await
            {
                Ok(ConnectionExit::Shutdown) => {
                    break;
                }
                Ok(ConnectionExit::Reconnect) => {
                    backoff = timing.initial_backoff;
                    consecutive_failures = 0;
                    consecutive_auth_failures = 0;
                    active_retry_attempt = 0;
                    active_max_retries = 0;
                    continue;
                }
                Err(err) => {
                    if stable {
                        consecutive_failures = 0;
                    }
                    if connected_once {
                        consecutive_auth_failures = 0;
                    }
                    consecutive_failures = consecutive_failures.saturating_add(1);
                    if err == "relay_auth_failed" {
                        consecutive_auth_failures = consecutive_auth_failures.saturating_add(1);
                    } else {
                        consecutive_auth_failures = 0;
                    }

                    let decision = evaluate_retry_policy(
                        &err,
                        consecutive_failures,
                        consecutive_auth_failures,
                        timing,
                    );
                    active_retry_attempt = decision.retry_attempt;
                    active_max_retries = decision.max_retry_attempts;

                    backoff = retry_delay(backoff, stable, timing.initial_backoff);
                    backoff = rate_limited_floor(&err, backoff, timing);
                    let wait = if decision.park.is_some() {
                        None
                    } else {
                        Some(jittered_backoff(backoff, timing.initial_backoff))
                    };
                    if let Ok(mut ctrl) = task_control.lock() {
                        ctrl.park_kind = decision.park;
                    }
                    let next_retry_at =
                        wait.map(|d| unix_now_secs().saturating_add(d.as_secs().max(1)));
                    set_status_detail(
                        &task_status,
                        shared.app.as_ref(),
                        "error",
                        Some(err),
                        next_retry_at,
                        decision.retry_attempt,
                        decision.max_retry_attempts,
                    );

                    if *shutdown_rx.borrow() {
                        break;
                    }

                    let mut manual_retry = false;
                    let mut network_reset = false;

                    if let Some(sleep_dur) = wait {
                        tokio::select! {
                            res = shutdown_rx.changed() => {
                                if res.is_err() || *shutdown_rx.borrow() {
                                    break;
                                }
                            }
                            res = reconnect_rx.changed() => {
                                if res.is_err() {
                                    break;
                                }
                                manual_retry = true;
                            }
                            _ = wake_retry_signal.notified() => {}
                            _ = tokio::time::sleep(sleep_dur) => {}
                        }
                    } else if decision.park == Some(ParkKind::BudgetExhausted) {
                        // Retry budget exhausted: stop polling completely until manual reconnect
                        // or an OS wake / local network change grants one fresh bounded cycle.
                        tokio::select! {
                            res = shutdown_rx.changed() => {
                                if res.is_err() || *shutdown_rx.borrow() {
                                    break;
                                }
                            }
                            res = reconnect_rx.changed() => {
                                if res.is_err() {
                                    break;
                                }
                                manual_retry = true;
                            }
                            _ = wake_network_reset_signal.notified() => {
                                network_reset = true;
                            }
                        }
                    } else {
                        // Permanently parked on repeated AuthFailed / ProtocolVersionMismatch / HostReplaced:
                        // wait solely for shutdown or explicit user reconnect.
                        tokio::select! {
                            res = shutdown_rx.changed() => {
                                if res.is_err() || *shutdown_rx.borrow() {
                                    break;
                                }
                            }
                            res = reconnect_rx.changed() => {
                                if res.is_err() {
                                    break;
                                }
                                manual_retry = true;
                            }
                        }
                    }

                    if manual_retry || network_reset {
                        backoff = timing.initial_backoff;
                        consecutive_failures = 0;
                        consecutive_auth_failures = 0;
                        active_retry_attempt = 0;
                        active_max_retries = 0;
                    } else if decision.park.is_none() {
                        backoff = (backoff * 2).min(timing.max_backoff);
                    }
                }
            }
        }
        set_status_detail(
            &task_status,
            shared.app.as_ref(),
            "disabled",
            None,
            None,
            0,
            0,
        );
    });

    RelayBridgeHandle {
        shutdown_tx,
        reconnect_tx,
        wake_retry,
        wake_network_reset,
        wake_probe,
        wake_cooldown: timing.wake_cooldown,
        control,
        status,
        task: Some(task),
    }
}

fn set_status_detail(
    status: &Arc<Mutex<RelayBridgeStatus>>,
    app: Option<&tauri::AppHandle>,
    state: &str,
    error: Option<String>,
    next_retry_at: Option<u64>,
    retry_attempt: u32,
    max_retry_attempts: u32,
) {
    let changed = if let Ok(mut guard) = status.lock() {
        let effective_next_retry = if state == "error" { next_retry_at } else { None };
        let (effective_attempt, effective_max) = if state == "connected" || state == "disabled" {
            (0, 0)
        } else {
            (retry_attempt, max_retry_attempts)
        };
        let diff = guard.state != state
            || guard.error != error
            || guard.next_retry_at != effective_next_retry
            || guard.retry_attempt != effective_attempt
            || guard.max_retry_attempts != effective_max;
        guard.state = state.to_owned();
        guard.error = error.clone();
        guard.next_retry_at = effective_next_retry;
        guard.retry_attempt = effective_attempt;
        guard.max_retry_attempts = effective_max;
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
    reconnect_rx: &mut watch::Receiver<u64>,
    wake_probe: &Arc<Notify>,
    timing: RelayTiming,
    connected_once: &mut bool,
    stable: &mut bool,
) -> Result<ConnectionExit, String> {
    let mut ws_config = WebSocketConfig::default();
    ws_config.max_message_size = Some(MAX_FRAME_BYTES);
    ws_config.max_frame_size = Some(MAX_FRAME_BYTES);

    let ws_stream = tokio::select! {
        biased;
        res = shutdown_rx.changed() => {
            if res.is_err() || *shutdown_rx.borrow() {
                return Ok(ConnectionExit::Shutdown);
            }
            return Ok(ConnectionExit::Reconnect);
        }
        res = reconnect_rx.changed() => {
            if res.is_err() {
                return Ok(ConnectionExit::Shutdown);
            }
            return Ok(ConnectionExit::Reconnect);
        }
        result = connect_ws_with_system_proxy(relay_ws_url, ws_config, timing.io_timeout) => {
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
    .map_err(|_| "relay_ws_failed".to_owned())?;
    let register_bytes = RelayFrame::Register(register)
        .encode()
        .map_err(|_| "relay_ws_failed".to_owned())?;

    let send_res = tokio::select! {
        biased;
        res = shutdown_rx.changed() => {
            if res.is_err() || *shutdown_rx.borrow() {
                return Ok(ConnectionExit::Shutdown);
            }
            return Ok(ConnectionExit::Reconnect);
        }
        res = reconnect_rx.changed() => {
            if res.is_err() {
                return Ok(ConnectionExit::Shutdown);
            }
            return Ok(ConnectionExit::Reconnect);
        }
        res = timeout(timing.io_timeout, ws_sink.send(Message::Binary(register_bytes.into()))) => res,
    };
    send_res
        .map_err(|_| "relay_timeout".to_owned())?
        .map_err(|_| "relay_disconnected".to_owned())?;

    // Wait for `RelayFrame::Registered`, tolerating intervening WS Ping/Pong control frames
    // (e.g., emitted by reverse proxies or the relay prior to registration confirmation).
    let reg_deadline = Instant::now() + timing.io_timeout;
    let reg_frame = loop {
        let next_msg = tokio::select! {
            biased;
            res = shutdown_rx.changed() => {
                if res.is_err() || *shutdown_rx.borrow() {
                    return Ok(ConnectionExit::Shutdown);
                }
                return Ok(ConnectionExit::Reconnect);
            }
            res = reconnect_rx.changed() => {
                if res.is_err() {
                    return Ok(ConnectionExit::Shutdown);
                }
                return Ok(ConnectionExit::Reconnect);
            }
            msg = tokio::time::timeout_at(reg_deadline, ws_source.next()) => {
                msg.map_err(|_| "relay_timeout".to_owned())?
            }
        };
        match next_msg {
            Some(Ok(Message::Binary(reg_bytes))) => {
                break RelayFrame::decode(&reg_bytes)
                    .map_err(|_| "relay_incompatible".to_owned())?;
            }
            Some(Ok(Message::Ping(payload))) => {
                let _ = tokio::time::timeout_at(reg_deadline, ws_sink.send(Message::Pong(payload)))
                    .await;
            }
            Some(Ok(Message::Pong(_) | Message::Frame(_))) => {}
            Some(Ok(Message::Text(_))) => {
                return Err("relay_incompatible".to_owned());
            }
            Some(Ok(Message::Close(_))) | None | Some(Err(_)) => {
                return Err("relay_disconnected".to_owned());
            }
        }
    };

    match reg_frame {
        RelayFrame::Registered(ack) if ack.role == RelayRole::Host && ack.room_id == room_id => {
            *connected_once = true;
            if let Ok(mut current) = status.lock() {
                current.last_response_at = Some(unix_now_secs());
            }
            set_status_detail(status, shared.app.as_ref(), "connected", None, None, 0, 0);
        }
        RelayFrame::Error { code, .. } => {
            return Err(bridge_error(code).unwrap_or_else(|| "relay_ws_failed".into()));
        }
        _ => {
            return Err("relay_incompatible".to_owned());
        }
    }

    // Split reader/writer tasks with a dedicated high-priority control/Pong channel so heavy
    // Forward data bursts can never starve or drop relay heartbeats (R6).
    let (ctrl_out_tx, mut ctrl_out_rx) = mpsc::channel::<Message>(CTRL_QUEUE_CAPACITY);
    let (data_out_tx, mut data_out_rx) = mpsc::channel::<RelayFrame>(PEER_QUEUE_CAPACITY * 2);
    let (writer_err_tx, mut writer_err_rx) = oneshot::channel::<String>();
    let writer_io_timeout = timing.io_timeout;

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
            if !matches!(timeout(writer_io_timeout, sink.send(msg)).await, Ok(Ok(()))) {
                let _ = writer_err_tx.send("relay_disconnected".to_owned());
                break;
            }
            if is_close {
                break;
            }
        }
    });

    // Multiplexed per-client E2EE session channels: `conn_id -> RelayedPeerHandle`.
    let mut clients: HashMap<String, RelayedPeerHandle> = HashMap::new();
    let registered_at = Instant::now();
    let mut last_response = registered_at;
    let mut wake_deadline: Option<Instant> = None;
    let mut heartbeat = tokio::time::interval(timing.heartbeat);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    heartbeat.tick().await; // consume immediate first tick

    let result = loop {
        let idle_deadline = last_response + timing.response_timeout;
        let effective_deadline = match wake_deadline {
            Some(wd) => wd.min(idle_deadline),
            None => idle_deadline,
        };

        tokio::select! {
            biased;
            res = shutdown_rx.changed() => {
                if res.is_err() || *shutdown_rx.borrow() {
                    let _ = ctrl_out_tx.try_send(Message::Close(None));
                    break Ok(ConnectionExit::Shutdown);
                }
            }
            res = reconnect_rx.changed() => {
                let _ = ctrl_out_tx.try_send(Message::Close(None));
                if res.is_err() {
                    break Ok(ConnectionExit::Shutdown);
                }
                break Ok(ConnectionExit::Reconnect);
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
                    wake_deadline = Some(Instant::now() + timing.wake_ping_timeout);
                }
            }
            _ = tokio::time::sleep_until(effective_deadline) => {
                break Err("relay_timeout".into());
            }
            _ = heartbeat.tick() => {
                let ping = RelayFrame::Ping { timestamp: unix_now_secs() };
                if let Ok(bytes) = ping.encode() {
                    if ctrl_out_tx.try_send(Message::Binary(bytes.into())).is_err() {
                        break Err("relay_disconnected".into());
                    }
                }
            }
            maybe_in = ws_source.next() => {
                match maybe_in {
                    Some(Ok(Message::Binary(data))) => {
                        let Ok(frame) = RelayFrame::decode(&data) else {
                            break Err("relay_incompatible".into());
                        };
                        // Only valid application-layer RelayFrames refresh liveness so reverse-proxy
                        // WS Ping/Pong keepalives cannot mask a dead upstream relay.
                        last_response = Instant::now();
                        wake_deadline = None;
                        *stable = registered_at.elapsed() >= timing.heartbeat;
                        if let Ok(mut current) = status.lock() {
                            current.last_response_at = Some(unix_now_secs());
                        }
                        match frame {
                            RelayFrame::Forward { conn_id, payload } => {
                                forward_to_relayed_peer(
                                    &mut clients,
                                    shared,
                                    room_id,
                                    conn_id,
                                    payload,
                                    &data_out_tx,
                                    PEER_QUEUE_CAPACITY,
                                );
                            }
                            RelayFrame::ClientConnected { conn_id, .. } => {
                                clients.entry(conn_id.clone()).or_insert_with(|| {
                                    spawn_relayed_peer(
                                        shared.clone(),
                                        room_id.to_owned(),
                                        conn_id,
                                        data_out_tx.clone(),
                                    )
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
    match &result {
        Ok(ConnectionExit::Shutdown) => {
            let _ = timeout(Duration::from_secs(1), writer_task).await;
        }
        Ok(ConnectionExit::Reconnect) => {
            let _ = timeout(Duration::from_millis(200), writer_task).await;
        }
        Err(_) => {
            writer_task.abort();
        }
    }
    result
}

struct RelayedPeerHandle {
    inbound_tx: mpsc::Sender<Vec<u8>>,
    kick_tx: Option<oneshot::Sender<String>>,
    kicked_reason: Arc<Mutex<Option<String>>>,
}

impl RelayedPeerHandle {
    fn kick(mut self, reason: &str) {
        if let Ok(mut guard) = self.kicked_reason.lock() {
            *guard = Some(reason.to_owned());
        }
        if let Some(tx) = self.kick_tx.take() {
            let _ = tx.send(reason.to_owned());
        }
    }
}

fn forward_to_relayed_peer(
    clients: &mut HashMap<String, RelayedPeerHandle>,
    shared: &HostShared,
    room_id: &str,
    conn_id: String,
    payload: Vec<u8>,
    data_out_tx: &mpsc::Sender<RelayFrame>,
    queue_capacity: usize,
) {
    let tx = clients
        .entry(conn_id.clone())
        .or_insert_with(|| {
            spawn_relayed_peer_with_capacity(
                shared.clone(),
                room_id.to_owned(),
                conn_id.clone(),
                data_out_tx.clone(),
                queue_capacity,
            )
        })
        .inbound_tx
        .clone();
    match tx.try_send(payload) {
        Ok(()) => {}
        Err(mpsc::error::TrySendError::Full(_)) => {
            // Never block other devices on a stalled peer; flush an encrypted
            // HostShuttingDown signal + targeted relay ClientDisconnected notice
            // instead of silently dropping.
            if let Some(peer) = clients.remove(&conn_id) {
                peer.kick("inbound_queue_full");
            }
        }
        Err(mpsc::error::TrySendError::Closed(_)) => {
            clients.remove(&conn_id);
        }
    }
}

fn spawn_relayed_peer(
    shared: HostShared,
    room_id: String,
    conn_id: String,
    relay_out_tx: mpsc::Sender<RelayFrame>,
) -> RelayedPeerHandle {
    spawn_relayed_peer_with_capacity(shared, room_id, conn_id, relay_out_tx, PEER_QUEUE_CAPACITY)
}

fn spawn_relayed_peer_with_capacity(
    shared: HostShared,
    room_id: String,
    conn_id: String,
    relay_out_tx: mpsc::Sender<RelayFrame>,
    queue_capacity: usize,
) -> RelayedPeerHandle {
    let (inbound_tx, inbound_rx) = mpsc::channel::<Vec<u8>>(queue_capacity);
    let (peer_out_tx, mut peer_out_rx) = mpsc::channel::<Vec<u8>>(queue_capacity);
    let (kick_tx, kick_rx) = oneshot::channel::<String>();
    let kicked_reason = Arc::new(Mutex::new(None));
    let forwarder_kick_reason = Arc::clone(&kicked_reason);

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
                return;
            }
        }
        // Only emit targeted `ClientDisconnected` when the host initiated the kick (e.g.
        // inbound queue overflow); relay-initiated disconnects leave `kicked_reason` as `None`.
        let reason = forwarder_kick_reason
            .lock()
            .ok()
            .and_then(|mut guard| guard.take());
        if let Some(reason) = reason {
            let _ = relay_out_tx
                .send(RelayFrame::ClientDisconnected {
                    room_id,
                    conn_id,
                    reason,
                })
                .await;
        }
    });

    tokio::spawn(run_peer_session_with_kick(
        shared,
        TransportKind::Relay,
        inbound_rx,
        peer_out_tx,
        Some(kick_rx),
    ));

    RelayedPeerHandle {
        inbound_tx,
        kick_tx: Some(kick_tx),
        kicked_reason,
    }
}

#[cfg(test)]
mod tests {
    use std::net::{IpAddr, Ipv4Addr, SocketAddr};
    use std::path::Path;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use futures_util::{SinkExt, StreamExt};
    use mobile_protocol::{
        ClientHandshake, DevicePermission, DevicePlatform, HandshakeMessage, IdentityKeyPair,
        PairingTicketStore, RelayFrame, RemoteEvent, TransportKind, WireMessage,
    };
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::sync::mpsc;
    use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
    use tokio_tungstenite::tungstenite::Message;

    use super::*;
    use crate::credentials::CredentialStore;
    use crate::database::Database;
    use crate::mobile_remote::authz::AuthzCache;
    use crate::mobile_remote::session::{ActiveConnections, ShortCodeStore};
    use crate::mobile_remote::storage::{
        ensure_host_identity, save_config, upsert_paired_device, MobileRemoteConfigUpdate,
        PairedDeviceRecord,
    };

    #[derive(Default)]
    struct TestCreds(Mutex<HashMap<String, String>>);

    impl CredentialStore for TestCreds {
        fn put(&self, id: &str, secret: &str) -> Result<(), String> {
            self.0.lock().unwrap().insert(id.to_owned(), secret.to_owned());
            Ok(())
        }
        fn get(&self, id: &str) -> Result<String, String> {
            self.0
                .lock()
                .unwrap()
                .get(id)
                .cloned()
                .ok_or_else(|| "missing".to_owned())
        }
        fn delete(&self, id: &str) -> Result<(), String> {
            self.0.lock().unwrap().remove(id);
            Ok(())
        }
    }

    async fn spawn_echo_ws_server() -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0))
            .await
            .expect("bind ws server");
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            if let Ok((stream, _)) = listener.accept().await {
                if let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await {
                    if let Some(Ok(msg)) = ws.next().await {
                        let _ = ws.send(msg).await;
                    }
                }
            }
        });
        (format!("ws://{addr}/ws"), task)
    }

    #[test]
    fn peer_queue_capacity_aligned_to_512() {
        assert_eq!(PEER_QUEUE_CAPACITY, 512);
    }

    #[tokio::test]
    async fn proxy_connect_failure_and_timeout_fall_back_to_direct_within_timeout() {
        // 1. Injected proxy connect failure falls back to direct WS server.
        let (ws_url, server_task) = spawn_echo_ws_server().await;
        let proxy_attempts = Arc::new(AtomicUsize::new(0));
        let attempts_ref = Arc::clone(&proxy_attempts);
        let start = Instant::now();
        let mut ws = connect_ws_via_proxy_with_fallback(
            &ws_url,
            WebSocketConfig::default(),
            Duration::from_secs(3),
            Some(move || {
                let attempts = Arc::clone(&attempts_ref);
                async move {
                    attempts.fetch_add(1, Ordering::SeqCst);
                    Err("relay_disconnected")
                }
            }),
        )
        .await
        .expect("must fall back to direct WS when proxy fails");
        assert_eq!(proxy_attempts.load(Ordering::SeqCst), 1);
        assert!(start.elapsed() < Duration::from_secs(2));
        ws.send(Message::Binary(vec![1, 2, 3].into())).await.unwrap();
        let echoed = ws.next().await.unwrap().unwrap();
        assert_eq!(echoed, Message::Binary(vec![1, 2, 3].into()));
        let _ = server_task.await;

        // 2. Proxy handshake/TLS/WS failure (HTTP CONNECT 200 followed by garbage bytes) falls back to direct.
        let (ws_url2, server_task2) = spawn_echo_ws_server().await;
        let bad_proxy = TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0))
            .await
            .expect("bind bad proxy");
        let proxy_addr = bad_proxy.local_addr().unwrap();
        let proxy_hit = Arc::new(AtomicUsize::new(0));
        let proxy_hit_clone = Arc::clone(&proxy_hit);
        let proxy_task = tokio::spawn(async move {
            if let Ok((mut stream, _)) = bad_proxy.accept().await {
                proxy_hit_clone.fetch_add(1, Ordering::SeqCst);
                let mut req_buf = [0u8; 512];
                let _ = stream.read(&mut req_buf).await;
                let _ = stream
                    .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\nNOT_A_WS_OR_TLS_REPLY")
                    .await;
                let _ = stream.shutdown().await;
            }
        });
        let settings = crate::remote::proxy::Settings {
            endpoint: crate::remote::proxy::Endpoint {
                kind: crate::remote::proxy::Kind::Http,
                host: proxy_addr.ip().to_string(),
                port: proxy_addr.port(),
            },
            bypass: vec![],
            bypass_simple: false,
        };
        let mut ws2 = connect_ws_with_proxy_settings(
            &ws_url2,
            WebSocketConfig::default(),
            Duration::from_secs(3),
            Some(settings),
            true,
        )
        .await
        .expect("must fall back to direct when proxy returns invalid WS/TLS response");
        assert_eq!(proxy_hit.load(Ordering::SeqCst), 1);
        ws2.send(Message::Binary(vec![9, 8].into())).await.unwrap();
        assert_eq!(ws2.next().await.unwrap().unwrap(), Message::Binary(vec![9, 8].into()));
        let _ = proxy_task.await;
        let _ = server_task2.await;

        // 3. Stalled proxy exceeds half-budget and still falls back to direct within io_timeout.
        let (ws_url3, server_task3) = spawn_echo_ws_server().await;
        let start3 = Instant::now();
        let mut ws3 = connect_ws_via_proxy_with_fallback(
            &ws_url3,
            WebSocketConfig::default(),
            Duration::from_millis(800),
            Some(|| async {
                tokio::time::sleep(Duration::from_secs(10)).await;
                Err("relay_timeout")
            }),
        )
        .await
        .expect("stalled proxy must fall back to direct within io_timeout");
        assert!(start3.elapsed() < Duration::from_secs(2));
        ws3.send(Message::Binary(vec![4, 5].into())).await.unwrap();
        assert_eq!(ws3.next().await.unwrap().unwrap(), Message::Binary(vec![4, 5].into()));
        let _ = server_task3.await;

        // 4. Proxy port refusing TCP connection falls back to direct WS server within timeout.
        let (ws_url4, server_task4) = spawn_echo_ws_server().await;
        let closed_listener = TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0))
            .await
            .expect("bind ephemeral port");
        let closed_port = closed_listener.local_addr().unwrap().port();
        drop(closed_listener);
        let refused_settings = crate::remote::proxy::Settings {
            endpoint: crate::remote::proxy::Endpoint {
                kind: crate::remote::proxy::Kind::Http,
                host: "127.0.0.1".to_owned(),
                port: closed_port,
            },
            bypass: vec![],
            bypass_simple: false,
        };
        let mut ws4 = connect_ws_with_proxy_settings(
            &ws_url4,
            WebSocketConfig::default(),
            Duration::from_secs(3),
            Some(refused_settings),
            true,
        )
        .await
        .expect("refused proxy port must fall back to direct WS");
        ws4.send(Message::Binary(vec![7, 7].into())).await.unwrap();
        assert_eq!(ws4.next().await.unwrap().unwrap(), Message::Binary(vec![7, 7].into()));
        let _ = server_task4.await;
    }

    #[tokio::test]
    async fn relayed_peer_kick_flushes_encrypted_shutdown_then_targeted_client_disconnected() {
        let db = Arc::new(Database::open(Path::new(":memory:")).expect("in-memory db"));
        let creds = TestCreds::default();
        let (host_identity, _) = ensure_host_identity(&db, &creds).expect("host identity");
        save_config(
            &db,
            &creds,
            MobileRemoteConfigUpdate {
                enabled: Some(true),
                host_name: Some("RelayKickHost".to_owned()),
                ..Default::default()
            },
        )
        .expect("enable");

        let device_key = IdentityKeyPair::generate().unwrap();
        let device_pub = device_key.public_identity();
        upsert_paired_device(
            &db,
            &PairedDeviceRecord {
                device_id: device_pub.device_id(),
                name: "KickedPhone".to_owned(),
                platform: DevicePlatform::Ios,
                pubkey_b64: device_pub.to_b64(),
                permission: DevicePermission::Control,
                created_at: 100,
                last_seen_at: 100,
                last_transport: Some(TransportKind::Relay),
                revoked_at: None,
            },
        )
        .expect("insert paired device");

        let shared = HostShared {
            db: Arc::clone(&db),
            app: None,
            host_identity: Arc::new(host_identity.clone()),
            tickets: Arc::new(Mutex::new(PairingTicketStore::new())),
            short_codes: Arc::new(Mutex::new(ShortCodeStore::new())),
            connections: Arc::new(ActiveConnections::default()),
            authz_cache: Arc::new(AuthzCache::default()),
            bound_port: Arc::new(Mutex::new(None)),
            quick_tunnel_url: Arc::new(Mutex::new(None)),
            web_root_override: None,
        };

        let (relay_out_tx, mut relay_out_rx) = mpsc::channel::<RelayFrame>(32);
        let peer = spawn_relayed_peer_with_capacity(
            shared,
            "room-alpha".to_owned(),
            "conn-mobile-1".to_owned(),
            relay_out_tx,
            2,
        );

        // Complete mutual X25519+Ed25519 handshake over the relayed peer channel.
        let (client_hs, client_hello) = ClientHandshake::initiate(
            device_key,
            host_identity.public_identity(),
            unix_now_secs(),
        )
        .unwrap();
        peer.inbound_tx
            .send(serde_json::to_vec(&HandshakeMessage::ClientHello(client_hello)).unwrap())
            .await
            .unwrap();

        let RelayFrame::Forward {
            conn_id: sh_conn,
            payload: sh_bytes,
        } = tokio::time::timeout(Duration::from_secs(2), relay_out_rx.recv())
            .await
            .expect("server hello timeout")
            .expect("server hello frame")
        else {
            panic!("expected Forward(ServerHello)");
        };
        assert_eq!(sh_conn, "conn-mobile-1");
        let HandshakeMessage::ServerHello(server_hello) =
            serde_json::from_slice(&sh_bytes).unwrap()
        else {
            panic!("expected ServerHello");
        };
        let (finish, mut cipher, _) = client_hs.process_server_hello(&server_hello).unwrap();
        peer.inbound_tx
            .send(serde_json::to_vec(&HandshakeMessage::ClientFinish(finish)).unwrap())
            .await
            .unwrap();

        // Confirm session is active via an encrypted Ping/Pong.
        let ping_frame = cipher.encrypt_json(&WireMessage::Ping { timestamp: 42 }).unwrap();
        peer.inbound_tx.send(ping_frame).await.unwrap();
        let RelayFrame::Forward { payload: pong_bytes, .. } =
            tokio::time::timeout(Duration::from_secs(2), relay_out_rx.recv())
                .await
                .expect("pong timeout")
                .expect("pong frame")
        else {
            panic!("expected Forward(Pong)");
        };
        let pong: WireMessage = cipher.decrypt_json(&pong_bytes).unwrap();
        assert_eq!(pong, WireMessage::Pong { timestamp: 42 });

        // Trigger host-side kick (matching inbound queue overflow path).
        peer.kick("inbound_queue_full");

        // 1st frame MUST be encrypted HostShuttingDown forwarded to this conn_id.
        let first = tokio::time::timeout(Duration::from_secs(2), relay_out_rx.recv())
            .await
            .expect("shutdown forward timeout")
            .expect("shutdown forward frame");
        match first {
            RelayFrame::Forward { conn_id, payload } => {
                assert_eq!(conn_id, "conn-mobile-1");
                let wire: WireMessage = cipher.decrypt_json(&payload).unwrap();
                match wire {
                    WireMessage::Event {
                        event: RemoteEvent::HostShuttingDown { reason },
                        ..
                    } => assert_eq!(reason, "inbound_queue_full"),
                    other => panic!("expected HostShuttingDown event, got {other:?}"),
                }
            }
            other => panic!("expected Forward(HostShuttingDown) before ClientDisconnected, got {other:?}"),
        }

        // 2nd frame MUST be targeted RelayFrame::ClientDisconnected for the exact room_id + conn_id.
        let second = tokio::time::timeout(Duration::from_secs(2), relay_out_rx.recv())
            .await
            .expect("client disconnected timeout")
            .expect("client disconnected frame");
        assert_eq!(
            second,
            RelayFrame::ClientDisconnected {
                room_id: "room-alpha".to_owned(),
                conn_id: "conn-mobile-1".to_owned(),
                reason: "inbound_queue_full".to_owned(),
            }
        );

        // Verify `forward_to_relayed_peer` removes only the overflowing conn_id and emits
        // targeted ClientDisconnected on real TrySendError::Full without disturbing other peers.
        let mut clients: HashMap<String, RelayedPeerHandle> = HashMap::new();
        let (other_in_tx, _other_in_rx) = mpsc::channel::<Vec<u8>>(4);
        let (other_kick_tx, _other_kick_rx) = oneshot::channel::<String>();
        clients.insert(
            "conn-mobile-other".to_owned(),
            RelayedPeerHandle {
                inbound_tx: other_in_tx,
                kick_tx: Some(other_kick_tx),
                kicked_reason: Arc::new(Mutex::new(None)),
            },
        );
        let (full_in_tx, _full_in_rx) = mpsc::channel::<Vec<u8>>(1);
        full_in_tx.try_send(vec![1]).unwrap();
        let (full_kick_tx, full_kick_rx) = oneshot::channel::<String>();
        let full_reason = Arc::new(Mutex::new(None));
        clients.insert(
            "conn-mobile-full".to_owned(),
            RelayedPeerHandle {
                inbound_tx: full_in_tx,
                kick_tx: Some(full_kick_tx),
                kicked_reason: Arc::clone(&full_reason),
            },
        );
        let (dummy_out_tx, _dummy_out_rx) = mpsc::channel::<RelayFrame>(4);
        let shared_for_overflow = HostShared {
            db: Arc::clone(&db),
            app: None,
            host_identity: Arc::new(host_identity),
            tickets: Arc::new(Mutex::new(PairingTicketStore::new())),
            short_codes: Arc::new(Mutex::new(ShortCodeStore::new())),
            connections: Arc::new(ActiveConnections::default()),
            authz_cache: Arc::new(AuthzCache::default()),
            bound_port: Arc::new(Mutex::new(None)),
            quick_tunnel_url: Arc::new(Mutex::new(None)),
            web_root_override: None,
        };
        forward_to_relayed_peer(
            &mut clients,
            &shared_for_overflow,
            "room-alpha",
            "conn-mobile-full".to_owned(),
            vec![2],
            &dummy_out_tx,
            1,
        );
        assert!(!clients.contains_key("conn-mobile-full"));
        assert!(clients.contains_key("conn-mobile-other"));
        assert_eq!(full_kick_rx.await.unwrap(), "inbound_queue_full");
        assert_eq!(
            full_reason.lock().unwrap().as_deref(),
            Some("inbound_queue_full")
        );
    }

    #[tokio::test]
    async fn relayed_peer_normal_drop_does_not_panic_and_unregisters_active_connection() {
        let db = Arc::new(Database::open(Path::new(":memory:")).expect("in-memory db"));
        let creds = TestCreds::default();
        let (host_identity, _) = ensure_host_identity(&db, &creds).expect("host identity");
        save_config(
            &db,
            &creds,
            MobileRemoteConfigUpdate {
                enabled: Some(true),
                host_name: Some("RelayDropHost".to_owned()),
                ..Default::default()
            },
        )
        .expect("enable");

        let device_key = IdentityKeyPair::generate().unwrap();
        let device_pub = device_key.public_identity();
        upsert_paired_device(
            &db,
            &PairedDeviceRecord {
                device_id: device_pub.device_id(),
                name: "NormalDropPhone".to_owned(),
                platform: DevicePlatform::Android,
                pubkey_b64: device_pub.to_b64(),
                permission: DevicePermission::Control,
                created_at: 100,
                last_seen_at: 100,
                last_transport: Some(TransportKind::Relay),
                revoked_at: None,
            },
        )
        .expect("insert paired device");

        let connections = Arc::new(ActiveConnections::default());
        let shared = HostShared {
            db: Arc::clone(&db),
            app: None,
            host_identity: Arc::new(host_identity.clone()),
            tickets: Arc::new(Mutex::new(PairingTicketStore::new())),
            short_codes: Arc::new(Mutex::new(ShortCodeStore::new())),
            connections: Arc::clone(&connections),
            authz_cache: Arc::new(AuthzCache::default()),
            bound_port: Arc::new(Mutex::new(None)),
            quick_tunnel_url: Arc::new(Mutex::new(None)),
            web_root_override: None,
        };

        let (relay_out_tx, mut relay_out_rx) = mpsc::channel::<RelayFrame>(32);
        let mut peer = spawn_relayed_peer_with_capacity(
            shared,
            "room-beta".to_owned(),
            "conn-mobile-drop".to_owned(),
            relay_out_tx,
            8,
        );

        // Complete mutual handshake over the relayed peer channel.
        let (client_hs, client_hello) = ClientHandshake::initiate(
            device_key,
            host_identity.public_identity(),
            unix_now_secs(),
        )
        .unwrap();
        peer.inbound_tx
            .send(serde_json::to_vec(&HandshakeMessage::ClientHello(client_hello)).unwrap())
            .await
            .unwrap();

        let RelayFrame::Forward {
            payload: sh_bytes, ..
        } = tokio::time::timeout(Duration::from_secs(2), relay_out_rx.recv())
            .await
            .expect("server hello timeout")
            .expect("server hello frame")
        else {
            panic!("expected Forward(ServerHello)");
        };
        let HandshakeMessage::ServerHello(server_hello) =
            serde_json::from_slice(&sh_bytes).unwrap()
        else {
            panic!("expected ServerHello");
        };
        let (finish, mut cipher, _) = client_hs.process_server_hello(&server_hello).unwrap();
        peer.inbound_tx
            .send(serde_json::to_vec(&HandshakeMessage::ClientFinish(finish)).unwrap())
            .await
            .unwrap();

        // Confirm authenticated session is registered in `ActiveConnections`.
        let ping1 = cipher.encrypt_json(&WireMessage::Ping { timestamp: 101 }).unwrap();
        peer.inbound_tx.send(ping1).await.unwrap();
        let RelayFrame::Forward {
            payload: pong1_bytes,
            ..
        } = tokio::time::timeout(Duration::from_secs(2), relay_out_rx.recv())
            .await
            .expect("pong1 timeout")
            .expect("pong1 frame")
        else {
            panic!("expected Forward(Pong)");
        };
        assert_eq!(
            cipher.decrypt_json::<WireMessage>(&pong1_bytes).unwrap(),
            WireMessage::Pong { timestamp: 101 }
        );
        assert_eq!(connections.count(), 1);

        // Drop `kick_tx` WITHOUT sending a kick signal and keep sending encrypted Pings across
        // multiple loop iterations so both `try_take_kick_reason` (Closed) and `select!` (RecvError)
        // are exercised without ever double-polling the completed oneshot::Receiver.
        drop(peer.kick_tx.take());
        for ts in [102u64, 103u64] {
            let ping = cipher.encrypt_json(&WireMessage::Ping { timestamp: ts }).unwrap();
            peer.inbound_tx.send(ping).await.unwrap();
            let RelayFrame::Forward {
                payload: pong_bytes,
                ..
            } = tokio::time::timeout(Duration::from_secs(2), relay_out_rx.recv())
                .await
                .expect("pong after kick_tx drop timeout")
                .expect("pong after kick_tx drop frame")
            else {
                panic!("expected Forward(Pong)");
            };
            assert_eq!(
                cipher.decrypt_json::<WireMessage>(&pong_bytes).unwrap(),
                WireMessage::Pong { timestamp: ts }
            );
        }

        // Now perform a normal drop of the peer handle (simulating relay `ClientDisconnected` /
        // `clients.remove` or `clients.clear()`): the task must exit cleanly without panicking,
        // unregister from `ActiveConnections`, and emit NO spurious host-initiated `ClientDisconnected`.
        drop(peer);

        let unregistered = tokio::time::timeout(Duration::from_secs(2), async {
            while connections.count() > 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
        assert!(
            unregistered.is_ok(),
            "normal peer drop must cleanly unregister ActiveConnections"
        );
        assert_eq!(connections.count(), 0);
        // Channel closes cleanly with no spurious `ClientDisconnected` or `HostShuttingDown`.
        let trailing = tokio::time::timeout(Duration::from_secs(1), relay_out_rx.recv())
            .await
            .expect("forwarder task must exit promptly on normal drop");
        assert!(
            trailing.is_none(),
            "normal drop must not emit host-initiated frames, got {trailing:?}"
        );

        // Also verify Stage 1 (pre-handshake) handles dropped `kick_tx` without double-poll panic:
        // drop `kick_tx` before handshake, send ClientHello, verify ServerHello still arrives.
        let shared_stage1 = HostShared {
            db: Arc::clone(&db),
            app: None,
            host_identity: Arc::new(host_identity.clone()),
            tickets: Arc::new(Mutex::new(PairingTicketStore::new())),
            short_codes: Arc::new(Mutex::new(ShortCodeStore::new())),
            connections: Arc::clone(&connections),
            authz_cache: Arc::new(AuthzCache::default()),
            bound_port: Arc::new(Mutex::new(None)),
            quick_tunnel_url: Arc::new(Mutex::new(None)),
            web_root_override: None,
        };
        let (stage1_out_tx, mut stage1_out_rx) = mpsc::channel::<RelayFrame>(8);
        let mut stage1_peer = spawn_relayed_peer_with_capacity(
            shared_stage1,
            "room-beta".to_owned(),
            "conn-stage1-drop".to_owned(),
            stage1_out_tx,
            4,
        );
        drop(stage1_peer.kick_tx.take());
        tokio::task::yield_now().await;
        let device_key2 = IdentityKeyPair::generate().unwrap();
        let device_pub2 = device_key2.public_identity();
        upsert_paired_device(
            &db,
            &PairedDeviceRecord {
                device_id: device_pub2.device_id(),
                name: "Stage1Phone".to_owned(),
                platform: DevicePlatform::Ios,
                pubkey_b64: device_pub2.to_b64(),
                permission: DevicePermission::Control,
                created_at: 100,
                last_seen_at: 100,
                last_transport: Some(TransportKind::Relay),
                revoked_at: None,
            },
        )
        .expect("insert stage1 paired device");
        let (_hs2, hello2) = ClientHandshake::initiate(
            device_key2,
            host_identity.public_identity(),
            unix_now_secs(),
        )
        .unwrap();
        stage1_peer
            .inbound_tx
            .send(serde_json::to_vec(&HandshakeMessage::ClientHello(hello2)).unwrap())
            .await
            .unwrap();
        let stage1_reply = tokio::time::timeout(Duration::from_secs(2), stage1_out_rx.recv())
            .await
            .expect("stage1 server hello timeout")
            .expect("stage1 server hello frame");
        match stage1_reply {
            RelayFrame::Forward { payload, .. } => {
                assert!(matches!(
                    serde_json::from_slice::<HandshakeMessage>(&payload).unwrap(),
                    HandshakeMessage::ServerHello(_)
                ));
            }
            other => panic!("expected Forward(ServerHello), got {other:?}"),
        }
        drop(stage1_peer);
        let stage1_end = tokio::time::timeout(Duration::from_secs(1), stage1_out_rx.recv())
            .await
            .expect("stage1 task must exit cleanly on drop");
        assert!(stage1_end.is_none());
    }

    fn make_test_shared() -> HostShared {
        let db = Arc::new(Database::open(Path::new(":memory:")).expect("in-memory db"));
        let creds = TestCreds::default();
        let (host_identity, _) = ensure_host_identity(&db, &creds).expect("host identity");
        HostShared {
            db,
            app: None,
            host_identity: Arc::new(host_identity),
            tickets: Arc::new(Mutex::new(PairingTicketStore::new())),
            short_codes: Arc::new(Mutex::new(ShortCodeStore::new())),
            connections: Arc::new(ActiveConnections::default()),
            authz_cache: Arc::new(AuthzCache::default()),
            bound_port: Arc::new(Mutex::new(None)),
            quick_tunnel_url: Arc::new(Mutex::new(None)),
            web_root_override: None,
        }
    }

    async fn wait_for_status(
        handle: &RelayBridgeHandle,
        timeout_dur: Duration,
        predicate: impl Fn(&RelayBridgeStatus) -> bool,
    ) -> RelayBridgeStatus {
        let deadline = Instant::now() + timeout_dur;
        loop {
            let st = handle.status();
            if predicate(&st) {
                return st;
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for relay bridge status; last={st:?}"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    #[test]
    fn response_timeout_is_40s_and_retry_policy_bounds_every_error_category() {
        assert_eq!(RESPONSE_TIMEOUT, Duration::from_secs(40));
        let timing = RelayTiming::default();

        // Permanent immediate errors never auto-retry.
        for permanent in ["relay_protocol_mismatch", "relay_host_replaced"] {
            let decision = evaluate_retry_policy(permanent, 1, 0, timing);
            assert_eq!(decision.park, Some(ParkKind::Permanent), "{permanent}");
            assert_eq!(decision.max_retry_attempts, 0);
        }

        // Auth failure retries once, then permanently parks on the 2nd consecutive failure.
        let auth1 = evaluate_retry_policy("relay_auth_failed", 1, 1, timing);
        assert_eq!(auth1.park, None);
        assert_eq!((auth1.retry_attempt, auth1.max_retry_attempts), (1, MAX_AUTH_RETRIES));
        let auth2 = evaluate_retry_policy("relay_auth_failed", 2, 2, timing);
        assert_eq!(auth2.park, Some(ParkKind::Permanent));

        // Endpoint/TLS/incompatible errors use the short bounded budget (MAX_ENDPOINT_RETRIES).
        for endpoint_err in ["relay_tls_failed", "relay_incompatible"] {
            let within = evaluate_retry_policy(endpoint_err, MAX_ENDPOINT_RETRIES, 0, timing);
            assert_eq!(within.park, None, "{endpoint_err}");
            assert_eq!(
                (within.retry_attempt, within.max_retry_attempts),
                (MAX_ENDPOINT_RETRIES, MAX_ENDPOINT_RETRIES)
            );
            let exhausted =
                evaluate_retry_policy(endpoint_err, MAX_ENDPOINT_RETRIES + 1, 0, timing);
            assert_eq!(exhausted.park, Some(ParkKind::BudgetExhausted), "{endpoint_err}");
        }

        // Transient errors get a bounded budget and NEVER retry infinitely.
        for transient in [
            "relay_host_conflict",
            "relay_busy",
            "relay_ws_failed",
            "relay_timeout",
            "relay_disconnected",
            "relay_rate_limited",
            "relay_room_full",
        ] {
            let within = evaluate_retry_policy(transient, MAX_TRANSIENT_RETRIES, 0, timing);
            assert_eq!(within.park, None, "{transient} should still retry at max");
            let exhausted =
                evaluate_retry_policy(transient, MAX_TRANSIENT_RETRIES + 1, 0, timing);
            assert_eq!(
                exhausted.park,
                Some(ParkKind::BudgetExhausted),
                "{transient} must park once retry budget is exhausted"
            );
        }
    }

    #[tokio::test]
    async fn relay_bridge_skips_ws_ping_during_register_and_reconnects_across_all_states() {
        let listener = TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0))
            .await
            .expect("bind mock relay");
        let addr = listener.local_addr().unwrap();
        let ws_url = format!("ws://{addr}/ws");
        let room_id = "room-r1-all-states";
        let conn_count = Arc::new(AtomicUsize::new(0));
        let conn_count_srv = Arc::clone(&conn_count);
        let (conn1_ready_tx, conn1_ready_rx) = oneshot::channel::<()>();
        let (conn2_pong_tx, conn2_pong_rx) = oneshot::channel::<()>();
        let (conn3_ready_tx, conn3_ready_rx) = oneshot::channel::<()>();

        let server_task = tokio::spawn(async move {
            let mut conn1_ready_tx = Some(conn1_ready_tx);
            let mut conn2_pong_tx = Some(conn2_pong_tx);
            let mut conn3_ready_tx = Some(conn3_ready_tx);

            for expected_idx in 1..=4usize {
                let (stream, _) = listener.accept().await.expect("accept ws");
                let mut ws = tokio_tungstenite::accept_async(stream)
                    .await
                    .expect("accept ws handshake");
                conn_count_srv.store(expected_idx, Ordering::SeqCst);

                // Read client's Register frame.
                let Some(Ok(Message::Binary(reg_bytes))) = ws.next().await else {
                    panic!("expected Register frame on conn {expected_idx}");
                };
                assert!(matches!(
                    RelayFrame::decode(&reg_bytes).expect("decode Register"),
                    RelayFrame::Register(_)
                ));

                match expected_idx {
                    1 => {
                        // Hang in `connecting` state without sending Registered until cancelled.
                        if let Some(tx) = conn1_ready_tx.take() {
                            let _ = tx.send(());
                        }
                        let _ = tokio::time::timeout(Duration::from_secs(5), ws.next()).await;
                    }
                    2 => {
                        // Emit WS Ping and Pong control frames BEFORE Registered.
                        ws.send(Message::Ping(vec![1, 2, 3].into())).await.unwrap();
                        ws.send(Message::Pong(vec![4, 5].into())).await.unwrap();
                        let ack = RelayFrame::Registered(mobile_protocol::RelayRegistered {
                            room_id: room_id.to_owned(),
                            role: RelayRole::Host,
                            conn_id: "host-2".to_owned(),
                            host_online: true,
                        });
                        ws.send(Message::Binary(ack.encode().unwrap().into()))
                            .await
                            .unwrap();
                        // Verify the desktop replied with Pong before closing on reconnect.
                        let deadline = Instant::now() + Duration::from_secs(2);
                        while Instant::now() < deadline {
                            match tokio::time::timeout(Duration::from_millis(500), ws.next()).await
                            {
                                Ok(Some(Ok(Message::Pong(p)))) if p.as_ref() == [1, 2, 3] => {
                                    if let Some(tx) = conn2_pong_tx.take() {
                                        let _ = tx.send(());
                                    }
                                }
                                Ok(Some(Ok(Message::Close(_)))) | Ok(None) | Ok(Some(Err(_))) => {
                                    break;
                                }
                                _ => {}
                            }
                        }
                    }
                    3 => {
                        // Connect, then simulate relay graceful restart with GoingAway Close.
                        let ack = RelayFrame::Registered(mobile_protocol::RelayRegistered {
                            room_id: room_id.to_owned(),
                            role: RelayRole::Host,
                            conn_id: "host-3".to_owned(),
                            host_online: true,
                        });
                        ws.send(Message::Binary(ack.encode().unwrap().into()))
                            .await
                            .unwrap();
                        if let Some(tx) = conn3_ready_tx.take() {
                            let _ = tx.send(());
                        }
                        tokio::time::sleep(Duration::from_millis(20)).await;
                        let _ = ws
                            .send(Message::Close(Some(
                                tokio_tungstenite::tungstenite::protocol::CloseFrame {
                                    code: tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::Away,
                                    reason: "relay_shutting_down".into(),
                                },
                            )))
                            .await;
                    }
                    4 => {
                        // Auto-reconnected after GoingAway.
                        let ack = RelayFrame::Registered(mobile_protocol::RelayRegistered {
                            room_id: room_id.to_owned(),
                            role: RelayRole::Host,
                            conn_id: "host-4".to_owned(),
                            host_online: true,
                        });
                        ws.send(Message::Binary(ack.encode().unwrap().into()))
                            .await
                            .unwrap();
                        let _ = tokio::time::timeout(Duration::from_secs(3), ws.next()).await;
                    }
                    _ => unreachable!(),
                }
            }
        });

        let timing = RelayTiming {
            initial_backoff: Duration::from_millis(30),
            max_backoff: Duration::from_millis(120),
            io_timeout: Duration::from_secs(5),
            heartbeat: Duration::from_secs(2),
            response_timeout: Duration::from_secs(4),
            wake_ping_timeout: Duration::from_secs(1),
            ..RelayTiming::default()
        };
        let handle = start_relay_bridge_with_timing(
            ws_url,
            room_id.to_owned(),
            Zeroizing::new(b"secret-token-for-r1-test".to_vec()),
            make_test_shared(),
            timing,
        );

        // Conn 1 is hung in `connecting` (would otherwise block 5s io_timeout).
        tokio::time::timeout(Duration::from_secs(2), conn1_ready_rx)
            .await
            .expect("conn 1 should connect")
            .expect("conn 1 signal");
        assert_eq!(handle.status().state, "connecting");

        // Trigger reconnect_now() while `connecting`: must cancel immediately and complete Conn 2.
        let started = Instant::now();
        handle.reconnect_now();
        wait_for_status(&handle, Duration::from_secs(2), |s| s.state == "connected").await;
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "reconnect_now during connecting must cancel immediately"
        );
        tokio::time::timeout(Duration::from_secs(2), conn2_pong_rx)
            .await
            .expect("desktop must answer WS Ping during registration")
            .expect("pong signal");
        assert_eq!(conn_count.load(Ordering::SeqCst), 2);

        // Trigger reconnect_now() while `connected`: must move immediately to Conn 3.
        handle.reconnect_now();
        tokio::time::timeout(Duration::from_secs(2), conn3_ready_rx)
            .await
            .expect("conn 3 should connect immediately on reconnect_now during connected")
            .expect("conn 3 signal");

        // Conn 3 sends Close(GoingAway); bridge must auto-reconnect to Conn 4 without manual action.
        let deadline = Instant::now() + Duration::from_secs(2);
        while conn_count.load(Ordering::SeqCst) < 4 {
            assert!(Instant::now() < deadline, "bridge did not auto-reconnect to conn 4");
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        wait_for_status(&handle, Duration::from_secs(2), |s| s.state == "connected").await;

        handle.shutdown().await;
        let _ = tokio::time::timeout(Duration::from_secs(2), server_task).await;
    }

    #[tokio::test]
    async fn relay_bridge_auth_failed_retries_once_then_parks_and_recovers_on_reconnect() {
        let listener = TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0))
            .await
            .expect("bind mock relay");
        let addr = listener.local_addr().unwrap();
        let ws_url = format!("ws://{addr}/ws");
        let room_id = "room-r1-auth";
        let attempts = Arc::new(AtomicUsize::new(0));
        let attempts_srv = Arc::clone(&attempts);

        let server_task = tokio::spawn(async move {
            for idx in 1..=3usize {
                let (stream, _) = listener.accept().await.expect("accept");
                let mut ws = tokio_tungstenite::accept_async(stream).await.expect("ws");
                attempts_srv.store(idx, Ordering::SeqCst);
                let _ = ws.next().await; // consume Register
                if idx <= 2 {
                    let err = RelayFrame::Error {
                        code: RelayErrorCode::AuthFailed,
                        message: "bad token".to_owned(),
                    };
                    let _ = ws.send(Message::Binary(err.encode().unwrap().into())).await;
                } else {
                    let ack = RelayFrame::Registered(mobile_protocol::RelayRegistered {
                        room_id: room_id.to_owned(),
                        role: RelayRole::Host,
                        conn_id: "host-ok".to_owned(),
                        host_online: true,
                    });
                    let _ = ws.send(Message::Binary(ack.encode().unwrap().into())).await;
                    let _ = tokio::time::timeout(Duration::from_secs(2), ws.next()).await;
                }
            }
        });

        let timing = RelayTiming {
            initial_backoff: Duration::from_millis(30),
            max_backoff: Duration::from_millis(120),
            io_timeout: Duration::from_secs(2),
            heartbeat: Duration::from_secs(2),
            response_timeout: Duration::from_secs(4),
            wake_ping_timeout: Duration::from_secs(1),
            wake_cooldown: Duration::from_millis(10),
            ..RelayTiming::default()
        };
        let handle = start_relay_bridge_with_timing(
            ws_url,
            room_id.to_owned(),
            Zeroizing::new(b"secret-token-auth-test".to_vec()),
            make_test_shared(),
            timing,
        );

        // Must automatically retry once after 1st AuthFailed, then park after 2nd AuthFailed.
        let parked = wait_for_status(&handle, Duration::from_secs(2), |s| {
            s.state == "error"
                && s.error.as_deref() == Some("relay_auth_failed")
                && s.next_retry_at.is_none()
        })
        .await;
        assert_eq!(parked.error.as_deref(), Some("relay_auth_failed"));
        assert_eq!(attempts.load(Ordering::SeqCst), 2);

        // Wake probe while parked must NOT auto-retry.
        handle.notify_network_or_wake();
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert_eq!(attempts.load(Ordering::SeqCst), 2);

        // Manual reconnect_now() must unpark immediately and succeed on attempt 3.
        handle.reconnect_now();
        wait_for_status(&handle, Duration::from_secs(2), |s| s.state == "connected").await;
        assert_eq!(attempts.load(Ordering::SeqCst), 3);

        handle.shutdown().await;
        let _ = tokio::time::timeout(Duration::from_secs(2), server_task).await;
    }

    #[tokio::test]
    async fn relay_bridge_heartbeat_timeout_ignores_ws_control_pings_and_auto_reconnects() {
        let listener = TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0))
            .await
            .expect("bind mock relay");
        let addr = listener.local_addr().unwrap();
        let ws_url = format!("ws://{addr}/ws");
        let room_id = "room-r1-blackhole";
        let attempts = Arc::new(AtomicUsize::new(0));
        let attempts_srv = Arc::clone(&attempts);

        let server_task = tokio::spawn(async move {
            // Conn 1: register OK, then send ONLY WS-level Ping frames (no app-layer RelayFrame).
            let (stream1, _) = listener.accept().await.expect("accept 1");
            let mut ws1 = tokio_tungstenite::accept_async(stream1).await.expect("ws 1");
            attempts_srv.store(1, Ordering::SeqCst);
            let _ = ws1.next().await; // Register
            let ack1 = RelayFrame::Registered(mobile_protocol::RelayRegistered {
                room_id: room_id.to_owned(),
                role: RelayRole::Host,
                conn_id: "host-bh-1".to_owned(),
                host_online: true,
            });
            ws1.send(Message::Binary(ack1.encode().unwrap().into()))
                .await
                .unwrap();

            let mut ping_tick = tokio::time::interval(Duration::from_millis(25));
            let bh_deadline = Instant::now() + Duration::from_secs(2);
            while Instant::now() < bh_deadline {
                tokio::select! {
                    _ = ping_tick.tick() => {
                        if ws1.send(Message::Ping(vec![9].into())).await.is_err() {
                            break;
                        }
                    }
                    msg = ws1.next() => {
                        match msg {
                            Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                            _ => {}
                        }
                    }
                }
            }

            // Conn 2: healthy reconnect after timeout.
            let (stream2, _) = listener.accept().await.expect("accept 2");
            let mut ws2 = tokio_tungstenite::accept_async(stream2).await.expect("ws 2");
            attempts_srv.store(2, Ordering::SeqCst);
            let _ = ws2.next().await; // Register
            let ack2 = RelayFrame::Registered(mobile_protocol::RelayRegistered {
                room_id: room_id.to_owned(),
                role: RelayRole::Host,
                conn_id: "host-bh-2".to_owned(),
                host_online: true,
            });
            ws2.send(Message::Binary(ack2.encode().unwrap().into()))
                .await
                .unwrap();
            let _ = tokio::time::timeout(Duration::from_secs(2), ws2.next()).await;
        });

        let timing = RelayTiming {
            initial_backoff: Duration::from_millis(30),
            max_backoff: Duration::from_millis(120),
            io_timeout: Duration::from_secs(2),
            heartbeat: Duration::from_millis(50),
            response_timeout: Duration::from_millis(140),
            wake_ping_timeout: Duration::from_millis(60),
            ..RelayTiming::default()
        };
        let handle = start_relay_bridge_with_timing(
            ws_url,
            room_id.to_owned(),
            Zeroizing::new(b"secret-token-blackhole".to_vec()),
            make_test_shared(),
            timing,
        );

        // Must connect on Conn 1, time out despite WS Pings, and auto-reconnect on Conn 2.
        let deadline = Instant::now() + Duration::from_secs(3);
        while attempts.load(Ordering::SeqCst) < 2 {
            assert!(
                Instant::now() < deadline,
                "bridge stayed stuck on WS-Ping-only blackhole instead of timing out"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        wait_for_status(&handle, Duration::from_secs(2), |s| s.state == "connected").await;

        handle.shutdown().await;
        let _ = tokio::time::timeout(Duration::from_secs(2), server_task).await;
    }

    #[tokio::test]
    async fn closed_watch_channels_and_handle_drop_exit_cleanly_without_spinning() {
        let listener = TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0))
            .await
            .expect("bind mock relay");
        let addr = listener.local_addr().unwrap();
        let ws_url = format!("ws://{addr}/ws");
        let room_id = "room-r1-closed-watch";

        // 4 scenarios for `run_relay_connection`:
        // 1: drop shutdown_tx during register wait
        // 2: drop reconnect_tx during register wait
        // 3: drop shutdown_tx during active connected loop
        // 4: drop reconnect_tx during active connected loop
        // 5: drop RelayBridgeHandle directly without calling shutdown()
        let (active_ready_tx3, active_ready_rx3) = oneshot::channel::<()>();
        let (active_ready_tx4, active_ready_rx4) = oneshot::channel::<()>();
        let (drop_closed_tx5, drop_closed_rx5) = oneshot::channel::<()>();

        let server_task = tokio::spawn(async move {
            let mut active_ready_tx3 = Some(active_ready_tx3);
            let mut active_ready_tx4 = Some(active_ready_tx4);
            let mut drop_closed_tx5 = Some(drop_closed_tx5);

            for idx in 1..=5usize {
                let (stream, _) = listener.accept().await.expect("accept");
                let mut ws = tokio_tungstenite::accept_async(stream).await.expect("ws");
                let _ = ws.next().await; // consume Register
                if idx <= 2 {
                    // Hold in registration wait until client closes.
                    let _ = tokio::time::timeout(Duration::from_secs(2), ws.next()).await;
                } else {
                    let ack = RelayFrame::Registered(mobile_protocol::RelayRegistered {
                        room_id: room_id.to_owned(),
                        role: RelayRole::Host,
                        conn_id: format!("host-cw-{idx}"),
                        host_online: true,
                    });
                    ws.send(Message::Binary(ack.encode().unwrap().into()))
                        .await
                        .unwrap();
                    if idx == 3 {
                        if let Some(tx) = active_ready_tx3.take() {
                            let _ = tx.send(());
                        }
                    } else if idx == 4 {
                        if let Some(tx) = active_ready_tx4.take() {
                            let _ = tx.send(());
                        }
                    }
                    let _ = tokio::time::timeout(Duration::from_secs(2), ws.next()).await;
                    if idx == 5 {
                        if let Some(tx) = drop_closed_tx5.take() {
                            let _ = tx.send(());
                        }
                    }
                }
            }
        });

        let timing = RelayTiming {
            initial_backoff: Duration::from_millis(30),
            max_backoff: Duration::from_millis(120),
            io_timeout: Duration::from_secs(5),
            heartbeat: Duration::from_secs(5),
            response_timeout: Duration::from_secs(10),
            wake_ping_timeout: Duration::from_secs(1),
            ..RelayTiming::default()
        };
        let token = b"secret-token-closed-watch".to_vec();

        // Scenarios 1 & 2: drop shutdown_tx / reconnect_tx during register wait.
        for drop_shutdown in [true, false] {
            let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
            let (reconnect_tx, mut reconnect_rx) = watch::channel(0u64);
            let status = Arc::new(Mutex::new(RelayBridgeStatus::default()));
            let wake_probe = Arc::new(Notify::new());
            let shared = make_test_shared();
            let url_clone = ws_url.clone();
            let token_clone = token.clone();
            let conn_task = tokio::spawn(async move {
                let mut connected_once = false;
                let mut stable = false;
                run_relay_connection(
                    &url_clone,
                    room_id,
                    &token_clone,
                    &shared,
                    &status,
                    &mut shutdown_rx,
                    &mut reconnect_rx,
                    &wake_probe,
                    timing,
                    &mut connected_once,
                    &mut stable,
                )
                .await
            });
            tokio::time::sleep(Duration::from_millis(40)).await;
            if drop_shutdown {
                drop(shutdown_tx);
            } else {
                drop(reconnect_tx);
            }
            let exit = tokio::time::timeout(Duration::from_secs(2), conn_task)
                .await
                .expect("run_relay_connection must exit promptly on closed watch channel")
                .expect("task join ok")
                .expect("must return Ok(Shutdown)");
            assert!(matches!(exit, ConnectionExit::Shutdown));
        }

        // Scenarios 3 & 4: drop shutdown_tx / reconnect_tx during active connected loop.
        for (drop_shutdown, ready_rx) in [(true, active_ready_rx3), (false, active_ready_rx4)] {
            let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
            let (reconnect_tx, mut reconnect_rx) = watch::channel(0u64);
            let status = Arc::new(Mutex::new(RelayBridgeStatus::default()));
            let wake_probe = Arc::new(Notify::new());
            let shared = make_test_shared();
            let url_clone = ws_url.clone();
            let token_clone = token.clone();
            let conn_task = tokio::spawn(async move {
                let mut connected_once = false;
                let mut stable = false;
                run_relay_connection(
                    &url_clone,
                    room_id,
                    &token_clone,
                    &shared,
                    &status,
                    &mut shutdown_rx,
                    &mut reconnect_rx,
                    &wake_probe,
                    timing,
                    &mut connected_once,
                    &mut stable,
                )
                .await
            });
            tokio::time::timeout(Duration::from_secs(2), ready_rx)
                .await
                .expect("active connection ready")
                .expect("ready signal");
            tokio::time::sleep(Duration::from_millis(20)).await;
            if drop_shutdown {
                drop(shutdown_tx);
            } else {
                drop(reconnect_tx);
            }
            let exit = tokio::time::timeout(Duration::from_secs(2), conn_task)
                .await
                .expect("active relay loop must exit promptly on closed watch channel")
                .expect("task join ok")
                .expect("must return Ok(Shutdown)");
            assert!(matches!(exit, ConnectionExit::Shutdown));
        }

        // Scenario 5: dropping RelayBridgeHandle directly shuts down background task via Drop.
        let handle = start_relay_bridge_with_timing(
            ws_url,
            room_id.to_owned(),
            Zeroizing::new(token),
            make_test_shared(),
            timing,
        );
        wait_for_status(&handle, Duration::from_secs(2), |s| s.state == "connected").await;
        drop(handle);
        tokio::time::timeout(Duration::from_secs(2), drop_closed_rx5)
            .await
            .expect("dropping RelayBridgeHandle must abort/close background task promptly")
            .expect("close signal");

        let _ = tokio::time::timeout(Duration::from_secs(2), server_task).await;
    }

    #[tokio::test]
    async fn wss_connect_installs_rustls_provider_and_reaches_server_without_stalling() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind local tcp listener");
        let port = listener.local_addr().expect("local addr").port();
        let ws_url = format!("wss://127.0.0.1:{port}/ws");

        let (hit_tx, mut hit_rx) = mpsc::unbounded_channel::<()>();
        let accept_task = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let _ = hit_tx.send(());
                drop(stream);
            }
        });

        let timing = RelayTiming {
            initial_backoff: Duration::from_millis(60),
            max_backoff: Duration::from_millis(120),
            io_timeout: Duration::from_secs(2),
            heartbeat: Duration::from_secs(5),
            response_timeout: Duration::from_secs(10),
            wake_ping_timeout: Duration::from_secs(1),
            ..RelayTiming::default()
        };
        let handle = start_relay_bridge_with_timing(
            ws_url,
            "wss-regression-room".to_owned(),
            Zeroizing::new(b"wss-regression-room-token-32bytes".to_vec()),
            make_test_shared(),
            timing,
        );

        // First attempt must actually reach the TCP listener (no rustls CryptoProvider panic).
        tokio::time::timeout(Duration::from_secs(3), hit_rx.recv())
            .await
            .expect("wss relay attempt must reach tcp listener instead of panicking")
            .expect("hit signal");

        // Status transitions out of `connecting` into retryable `error` and auto-retries.
        let status = wait_for_status(&handle, Duration::from_secs(3), |s| s.state == "error").await;
        assert!(status.next_retry_at.is_some(), "transient wss error must schedule auto-retry: {status:?}");

        tokio::time::timeout(Duration::from_secs(3), hit_rx.recv())
            .await
            .expect("wss relay bridge must automatically retry after transient failure")
            .expect("second hit signal");

        handle.shutdown().await;
        accept_task.abort();
    }

    #[tokio::test]
    async fn relay_bridge_auto_reconnects_after_server_restart() {
        let room_id = "restart-room";
        let token = b"relay-server-restart-test-secret".to_vec();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind first server");
        let addr = listener.local_addr().expect("local addr");
        let ws_url = format!("ws://{addr}/ws");

        let accept_once = |listener: tokio::net::TcpListener,
                           expected_room: String,
                           hold_rx: oneshot::Receiver<()>| {
            tokio::spawn(async move {
                let (tcp, _) = listener.accept().await.expect("accept host");
                let mut ws = tokio_tungstenite::accept_async(tcp)
                    .await
                    .expect("ws accept");
                let first = ws.next().await.expect("register msg").expect("ws ok");
                let Message::Binary(bytes) = first else {
                    panic!("expected binary register");
                };
                let RelayFrame::Register(reg) = RelayFrame::decode(&bytes).expect("decode") else {
                    panic!("expected Register");
                };
                assert_eq!(reg.room_id, expected_room);
                let ack = RelayFrame::Registered(mobile_protocol::RelayRegistered {
                    room_id: expected_room,
                    role: RelayRole::Host,
                    conn_id: "host-1".to_owned(),
                    host_online: true,
                })
                .encode()
                .expect("encode ack");
                ws.send(Message::Binary(ack.into())).await.expect("send ack");
                let _ = hold_rx.await;
                let _ = ws
                    .send(Message::Close(Some(
                        tokio_tungstenite::tungstenite::protocol::CloseFrame {
                            code: tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::Away,
                            reason: "server_updating".into(),
                        },
                    )))
                    .await;
                drop(ws);
                drop(listener);
            })
        };

        let (stop1_tx, stop1_rx) = oneshot::channel::<()>();
        let server1 = accept_once(listener, room_id.to_owned(), stop1_rx);

        let timing = RelayTiming {
            initial_backoff: Duration::from_millis(80),
            max_backoff: Duration::from_millis(160),
            io_timeout: Duration::from_secs(2),
            heartbeat: Duration::from_secs(5),
            response_timeout: Duration::from_secs(10),
            wake_ping_timeout: Duration::from_secs(1),
            ..RelayTiming::default()
        };
        let handle = start_relay_bridge_with_timing(
            ws_url,
            room_id.to_owned(),
            Zeroizing::new(token),
            make_test_shared(),
            timing,
        );

        wait_for_status(&handle, Duration::from_secs(3), |s| s.state == "connected").await;

        // Simulate relay server shutdown for an update.
        let _ = stop1_tx.send(());
        server1.await.expect("server1 exit");
        wait_for_status(&handle, Duration::from_secs(3), |s| s.state != "connected").await;

        // Start a brand new server instance on the exact same address.
        let listener2 = tokio::net::TcpListener::bind(addr)
            .await
            .expect("rebind restarted server");
        let (stop2_tx, stop2_rx) = oneshot::channel::<()>();
        let server2 = accept_once(listener2, room_id.to_owned(), stop2_rx);

        // Desktop relay bridge must automatically reconnect without user intervention.
        wait_for_status(&handle, Duration::from_secs(4), |s| s.state == "connected").await;

        handle.shutdown().await;
        let _ = stop2_tx.send(());
        let _ = tokio::time::timeout(Duration::from_secs(2), server2).await;
    }

    #[tokio::test]
    async fn relay_bridge_stops_after_transient_budget_and_recovers_on_network_wake() {
        let listener = TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0))
            .await
            .expect("bind");
        let addr = listener.local_addr().unwrap();
        let ws_url = format!("ws://{addr}/ws");
        let room_id = "room-bounded-transient";
        let attempts = Arc::new(AtomicUsize::new(0));
        let attempts_srv = Arc::clone(&attempts);
        let allow_success = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let allow_success_srv = Arc::clone(&allow_success);

        let server_task = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                attempts_srv.fetch_add(1, Ordering::SeqCst);
                if !allow_success_srv.load(Ordering::SeqCst) {
                    // Drop TCP immediately -> transient disconnect.
                    drop(stream);
                    continue;
                }
                if let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await {
                    let _ = ws.next().await; // Register
                    let ack = RelayFrame::Registered(mobile_protocol::RelayRegistered {
                        room_id: room_id.to_owned(),
                        role: RelayRole::Host,
                        conn_id: "host-recovered".to_owned(),
                        host_online: true,
                    });
                    let _ = ws.send(Message::Binary(ack.encode().unwrap().into())).await;
                    let _ = tokio::time::timeout(Duration::from_secs(2), ws.next()).await;
                    break;
                }
            }
        });

        let timing = RelayTiming {
            initial_backoff: Duration::from_millis(20),
            max_backoff: Duration::from_millis(40),
            io_timeout: Duration::from_secs(2),
            heartbeat: Duration::from_secs(5),
            response_timeout: Duration::from_secs(10),
            wake_ping_timeout: Duration::from_secs(1),
            wake_cooldown: Duration::from_millis(50),
            max_transient_retries: 3,
            max_endpoint_retries: 2,
            max_auth_retries: 1,
        };
        let handle = start_relay_bridge_with_timing(
            ws_url,
            room_id.to_owned(),
            Zeroizing::new(b"bounded-transient-secret-token".to_vec()),
            make_test_shared(),
            timing,
        );

        // Must stop after 1 initial + 3 retries = 4 attempts, with next_retry_at == None.
        let parked = wait_for_status(&handle, Duration::from_secs(3), |s| {
            s.state == "error" && s.next_retry_at.is_none()
        })
        .await;
        assert_eq!(parked.retry_attempt, 3);
        assert_eq!(parked.max_retry_attempts, 3);
        assert_eq!(attempts.load(Ordering::SeqCst), 4);

        // Wait longer than max_backoff + focus window -> must NOT make any more requests!
        tokio::time::sleep(Duration::from_millis(120)).await;
        handle.wake_if_retrying();
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(
            attempts.load(Ordering::SeqCst),
            4,
            "parked bridge must never keep retrying or wake on window focus"
        );

        // Server recovers and OS wake / network IP change arrives -> grants a fresh bounded cycle.
        allow_success.store(true, Ordering::SeqCst);
        handle.notify_network_or_wake();
        let connected =
            wait_for_status(&handle, Duration::from_secs(3), |s| s.state == "connected").await;
        assert_eq!(connected.retry_attempt, 0);
        assert_eq!(connected.max_retry_attempts, 0);
        assert_eq!(attempts.load(Ordering::SeqCst), 5);

        handle.shutdown().await;
        server_task.abort();
    }

    #[tokio::test]
    async fn relay_bridge_flapping_short_connections_exhaust_budget_and_stop() {
        let listener = TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0))
            .await
            .expect("bind");
        let addr = listener.local_addr().unwrap();
        let ws_url = format!("ws://{addr}/ws");
        let room_id = "room-flapping";
        let attempts = Arc::new(AtomicUsize::new(0));
        let attempts_srv = Arc::clone(&attempts);

        let server_task = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                attempts_srv.fetch_add(1, Ordering::SeqCst);
                if let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await {
                    let _ = ws.next().await; // Register
                    let ack = RelayFrame::Registered(mobile_protocol::RelayRegistered {
                        room_id: room_id.to_owned(),
                        role: RelayRole::Host,
                        conn_id: "host-flap".to_owned(),
                        host_online: true,
                    });
                    let _ = ws.send(Message::Binary(ack.encode().unwrap().into())).await;
                    // Close immediately before `heartbeat` elapses (unstable flap).
                    let _ = ws.close(None).await;
                }
            }
        });

        let timing = RelayTiming {
            initial_backoff: Duration::from_millis(20),
            max_backoff: Duration::from_millis(40),
            io_timeout: Duration::from_secs(2),
            heartbeat: Duration::from_secs(5),
            response_timeout: Duration::from_secs(10),
            wake_ping_timeout: Duration::from_secs(1),
            wake_cooldown: Duration::from_millis(50),
            max_transient_retries: 2,
            max_endpoint_retries: 2,
            max_auth_retries: 1,
        };
        let handle = start_relay_bridge_with_timing(
            ws_url,
            room_id.to_owned(),
            Zeroizing::new(b"flapping-secret-token-32bytes".to_vec()),
            make_test_shared(),
            timing,
        );

        // Even though every connection briefly reached Registered, `stable == false` so the
        // retry budget is NOT reset and the bridge stops after 1 + 2 = 3 attempts.
        let parked = wait_for_status(&handle, Duration::from_secs(3), |s| {
            s.state == "error" && s.next_retry_at.is_none()
        })
        .await;
        assert_eq!(parked.retry_attempt, 2);
        assert_eq!(parked.max_retry_attempts, 2);
        assert_eq!(attempts.load(Ordering::SeqCst), 3);

        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(attempts.load(Ordering::SeqCst), 3);

        handle.shutdown().await;
        server_task.abort();
    }

    #[tokio::test]
    async fn relay_bridge_wake_cooldown_prevents_rapid_focus_spam() {
        let listener = TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0))
            .await
            .expect("bind");
        let addr = listener.local_addr().unwrap();
        let ws_url = format!("ws://{addr}/ws");
        let attempts = Arc::new(AtomicUsize::new(0));
        let attempts_srv = Arc::clone(&attempts);

        let server_task = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                attempts_srv.fetch_add(1, Ordering::SeqCst);
                drop(stream);
            }
        });

        let timing = RelayTiming {
            initial_backoff: Duration::from_secs(5),
            max_backoff: Duration::from_secs(10),
            io_timeout: Duration::from_secs(2),
            heartbeat: Duration::from_secs(5),
            response_timeout: Duration::from_secs(10),
            wake_ping_timeout: Duration::from_secs(1),
            wake_cooldown: Duration::from_millis(250),
            max_transient_retries: 4,
            max_endpoint_retries: 2,
            max_auth_retries: 1,
        };
        let handle = start_relay_bridge_with_timing(
            ws_url,
            "room-cooldown".to_owned(),
            Zeroizing::new(b"cooldown-secret-token-32bytes".to_vec()),
            make_test_shared(),
            timing,
        );

        wait_for_status(&handle, Duration::from_secs(2), |s| {
            s.state == "error" && s.next_retry_at.is_some()
        })
        .await;
        assert_eq!(attempts.load(Ordering::SeqCst), 1);

        // Rapid window focus events within `wake_cooldown` must be ignored.
        for _ in 0..5 {
            handle.wake_if_retrying();
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        assert_eq!(
            attempts.load(Ordering::SeqCst),
            1,
            "focus events inside wake_cooldown must not spam retries"
        );

        // Once `wake_cooldown` elapses, a focus event accelerates the long 5s backoff once.
        tokio::time::sleep(Duration::from_millis(220)).await;
        handle.wake_if_retrying();
        let deadline = Instant::now() + Duration::from_secs(2);
        while attempts.load(Ordering::SeqCst) < 2 {
            assert!(Instant::now() < deadline, "focus after cooldown should accelerate retry");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        handle.shutdown().await;
        server_task.abort();
    }
}

