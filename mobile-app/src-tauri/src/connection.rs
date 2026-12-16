//! Managed E2EE companion connection lifecycle, RPC multiplexer, exponential-backoff reconnect,
//! explicit three-state status (`reconnecting` / `host_offline` / `session_ended`), per-host
//! catch-up isolation, and offline read-only overview cache fallback (R1–R3, R8–R10).

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mobile_protocol::{
    ConnectionState, DevicePermission, ErrorCode, OfflineOverviewCache, OverviewSnapshotPayload,
    RemoteEvent, RpcErrorPayload, RpcRequest, RpcResponse, RpcResult, SubscribeResult,
    TransportKind, WireMessage,
};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::sync::{broadcast, mpsc, oneshot, watch};
use tokio::task::JoinHandle;

use crate::notifications::{LocalNotificationDispatcher, NotificationRouter};
use crate::storage::{
    unix_now_secs, DeviceIdentitySummary, HostListResponse, HostProfileSummary, MobileStore,
    StoreError, StoredHostProfile,
};
use crate::sync::{HostSyncCursors, SessionEndedInfo, SyncRegistry};
use crate::transport::{
    connect_and_handshake, pair_with_uri, EstablishedSession, RouteAttemptSummary, TransportConfig,
    TransportError, TransportFrame,
};

const EVENT_BROADCAST_CAPACITY: usize = 512;
const RPC_CHANNEL_CAPACITY: usize = 128;

/// Tunable connection, RPC, heartbeat, and reconnect parameters.
#[derive(Clone, Debug)]
pub struct ConnectionConfig {
    pub transport: TransportConfig,
    pub rpc_timeout: Duration,
    pub heartbeat_interval: Duration,
    pub reconnect_initial_backoff: Duration,
    pub reconnect_max_backoff: Duration,
    pub auto_reconnect: bool,
}

impl Default for ConnectionConfig {
    fn default() -> Self {
        Self {
            transport: TransportConfig::default(),
            rpc_timeout: Duration::from_secs(15),
            heartbeat_interval: Duration::from_secs(25),
            reconnect_initial_backoff: Duration::from_secs(1),
            reconnect_max_backoff: Duration::from_secs(30),
            auto_reconnect: true,
        }
    }
}

/// Observable connection state snapshot rendered in the mobile header banner (R2, ADR-3).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionStatus {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_name: Option<String>,
    pub state: ConnectionState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_transport: Option<TransportKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_endpoint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission: Option<DevicePermission>,
    pub allow_persistent_rules: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_binding_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub attempt_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_connected_at: Option<u64>,
    #[serde(default)]
    pub route_attempts: Vec<RouteAttemptSummary>,
}

impl Default for ConnectionStatus {
    fn default() -> Self {
        Self {
            host_id: None,
            host_name: None,
            state: ConnectionState::HostOffline,
            active_transport: None,
            active_endpoint: None,
            permission: None,
            allow_persistent_rules: false,
            session_binding_id: None,
            reason: None,
            attempt_count: 0,
            last_connected_at: None,
            route_attempts: Vec::new(),
        }
    }
}

/// Result returned after pairing with a desktop host via QR/text ticket URI.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairOutcome {
    pub host: HostProfileSummary,
    pub transport: TransportKind,
    pub attempts: Vec<RouteAttemptSummary>,
}

/// Result returned when fetching read-only overview data with automatic offline cache fallback (R9).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverviewFetchResult {
    pub host_id: String,
    pub host_name: String,
    pub from_cache: bool,
    pub cached_at: u64,
    pub snapshot: OverviewSnapshotPayload,
}

/// Events emitted by [`MobileConnectionManager`] to the mobile frontend and integration tests.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "payload", rename_all = "snake_case")]
pub enum CompanionEvent {
    ConnectionStatusChanged(ConnectionStatus),
    Subscribed {
        host_id: String,
        result: SubscribeResult,
    },
    RemoteEvent {
        host_id: String,
        seq: u64,
        event: RemoteEvent,
    },
    SessionEnded {
        host_id: String,
        info: SessionEndedInfo,
    },
    HostSwitched {
        host_id: String,
    },
    OverviewCached {
        host_id: String,
        cached_at: u64,
    },
}

/// Errors returned by [`MobileConnectionManager`] operations.
#[derive(Debug, Error)]
pub enum ClientError {
    #[error("storage error: {0}")]
    Store(#[from] StoreError),

    #[error("transport error: {0}")]
    Transport(#[from] TransportError),

    #[error("remote RPC error ({:?}): {}", .0.code, .0.message)]
    Rpc(RpcErrorPayload),

    #[error("no paired desktop host selected")]
    NoActiveHost,

    #[error("not connected to desktop host (state={0:?})")]
    NotConnected(ConnectionState),

    #[error("remote RPC timed out")]
    RpcTimeout,

    #[error("no cached offline overview available for host '{0}'")]
    NoCachedOverview(String),
}

struct PendingRpcCall {
    request: RpcRequest,
    reply_tx: oneshot::Sender<Result<RpcResponse, RpcErrorPayload>>,
}

struct LiveSessionHandle {
    generation: u64,
    host_id: String,
    rpc_tx: mpsc::Sender<PendingRpcCall>,
    shutdown_tx: watch::Sender<bool>,
    task: Option<JoinHandle<()>>,
}

impl LiveSessionHandle {
    fn stop_nonblocking(&mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

struct ManagerInner {
    store: Arc<MobileStore>,
    sync_registry: Mutex<SyncRegistry>,
    status: Mutex<ConnectionStatus>,
    live: Mutex<Option<LiveSessionHandle>>,
    reconnect_task: Mutex<Option<JoinHandle<()>>>,
    generation: AtomicU64,
    event_tx: broadcast::Sender<CompanionEvent>,
    notifications: NotificationRouter,
    config: ConnectionConfig,
    connect_gate: tokio::sync::Mutex<()>,
}

/// Stateful Tauri 2 Mobile companion client engine managing E2EE connections, failover,
/// per-host isolated catch-up state, offline overview caching, and local notifications.
#[derive(Clone)]
pub struct MobileConnectionManager {
    inner: Arc<ManagerInner>,
}

impl MobileConnectionManager {
    pub fn new(
        store: Arc<MobileStore>,
        dispatcher: Arc<dyn LocalNotificationDispatcher>,
        config: ConnectionConfig,
    ) -> Self {
        let (event_tx, _) = broadcast::channel(EVENT_BROADCAST_CAPACITY);
        let initial_status = match store.get_active_host() {
            Ok(Some(host)) => ConnectionStatus {
                host_id: Some(host.host_id),
                host_name: Some(host.host_name),
                state: ConnectionState::HostOffline,
                permission: Some(host.permission),
                allow_persistent_rules: host.allow_persistent_rules,
                last_connected_at: host.last_connected_at,
                ..ConnectionStatus::default()
            },
            _ => ConnectionStatus::default(),
        };

        Self {
            inner: Arc::new(ManagerInner {
                store,
                sync_registry: Mutex::new(SyncRegistry::default()),
                status: Mutex::new(initial_status),
                live: Mutex::new(None),
                reconnect_task: Mutex::new(None),
                generation: AtomicU64::new(0),
                event_tx,
                notifications: NotificationRouter::new(dispatcher),
                config,
                connect_gate: tokio::sync::Mutex::new(()),
            }),
        }
    }

    pub fn store(&self) -> &Arc<MobileStore> {
        &self.inner.store
    }

    pub fn subscribe_events(&self) -> broadcast::Receiver<CompanionEvent> {
        self.inner.event_tx.subscribe()
    }

    pub fn status(&self) -> ConnectionStatus {
        self.inner
            .status
            .lock()
            .map(|s| s.clone())
            .unwrap_or_default()
    }

    pub fn device_identity_summary(&self) -> Result<DeviceIdentitySummary, ClientError> {
        Ok(self.inner.store.device_identity_summary()?)
    }

    pub fn list_hosts(&self) -> Result<HostListResponse, ClientError> {
        Ok(self.inner.store.list_hosts()?)
    }

    pub fn sync_cursors(&self, host_id: Option<&str>) -> Result<HostSyncCursors, ClientError> {
        let target_id = self.resolve_host_id(host_id)?;
        let snapshot = self
            .inner
            .sync_registry
            .lock()
            .expect("sync_registry poisoned")
            .snapshot(&target_id);
        Ok(snapshot)
    }

    /// Evaluate the explicit three-state status (`Connected` / `Reconnecting` / `HostOffline` /
    /// `SessionEnded`) for a specific session on the active (or specified) host.
    pub fn session_connection_state(
        &self,
        session_id: &str,
        host_id: Option<&str>,
    ) -> Result<ConnectionState, ClientError> {
        let target_id = self.resolve_host_id(host_id)?;
        let status = self.status();
        let host_state = if status.host_id.as_deref() == Some(target_id.as_str()) {
            status.state
        } else {
            ConnectionState::HostOffline
        };
        let state = self
            .inner
            .sync_registry
            .lock()
            .expect("sync_registry poisoned")
            .session_connection_state(&target_id, session_id, host_state);
        Ok(state)
    }

    /// Pair with a desktop host using a scanned QR or pasted `cliora-pair://v1/...` URI,
    /// persisting the verified host profile and selecting it as active.
    pub async fn pair_with_uri(
        &self,
        uri: &str,
        device_name_override: Option<&str>,
    ) -> Result<PairOutcome, ClientError> {
        let summary = if let Some(name) = device_name_override.filter(|s| !s.trim().is_empty()) {
            self.inner.store.set_device_name(name)?
        } else {
            self.inner.store.device_identity_summary()?
        };
        let device_identity = self.inner.store.device_identity()?;
        let (profile, transport, attempts) = pair_with_uri(
            uri,
            &device_identity,
            &summary.device_name,
            summary.platform,
            unix_now_secs(),
            &self.inner.config.transport,
        )
        .await?;

        let host_summary = self.inner.store.upsert_host(profile, true)?;
        // Immediately tear down any active session or reconnect loop bound to a previous host
        // before publishing `HostSwitched` so RPCs and live events can never leak across hosts.
        self.disconnect_internal(Some(&host_summary), Some("paired".to_owned()))
            .await;
        let _ = self.inner.event_tx.send(CompanionEvent::HostSwitched {
            host_id: host_summary.host_id.clone(),
        });

        Ok(PairOutcome {
            host: host_summary,
            transport,
            attempts,
        })
    }

    /// Switch the active desktop host, isolating live connections, sync cursors, and overview caches.
    pub async fn select_host(
        &self,
        host_id: &str,
        auto_connect: bool,
    ) -> Result<ConnectionStatus, ClientError> {
        let host_summary = self.inner.store.set_active_host(host_id)?;
        self.disconnect_internal(Some(&host_summary), None).await;
        let _ = self.inner.event_tx.send(CompanionEvent::HostSwitched {
            host_id: host_summary.host_id.clone(),
        });

        if auto_connect {
            match self.connect_host(Some(&host_summary.host_id)).await {
                Ok(status) => Ok(status),
                Err(ClientError::Transport(
                    TransportError::HostOffline { .. } | TransportError::Unreachable { .. },
                )) => Ok(self.status()),
                Err(err) => Err(err),
            }
        } else {
            Ok(self.status())
        }
    }

    /// Remove a paired desktop host, disconnect if active, and purge its isolated cursors & cache.
    pub async fn remove_host(&self, host_id: &str) -> Result<HostListResponse, ClientError> {
        let is_active = self.status().host_id.as_deref() == Some(host_id);
        if is_active {
            self.disconnect_internal(None, Some("host_removed".to_owned()))
                .await;
        }
        self.inner.store.remove_host(host_id)?;
        if let Ok(mut reg) = self.inner.sync_registry.lock() {
            reg.remove_host(host_id);
        }
        let hosts = self.inner.store.list_hosts()?;
        if is_active {
            if let Some(next_id) = hosts.active_host_id.as_deref() {
                if let Ok(Some(next_host)) = self.inner.store.get_host(next_id) {
                    let summary = next_host.to_summary();
                    self.disconnect_internal(Some(&summary), None).await;
                }
            }
        }
        Ok(hosts)
    }

    /// Connect to the specified (or active) desktop host with full route failover, E2EE handshake,
    /// and automatic `Subscribe` catch-up using that host's isolated cursors.
    pub async fn connect_host(
        &self,
        host_id: Option<&str>,
    ) -> Result<ConnectionStatus, ClientError> {
        let _gate = self.inner.connect_gate.lock().await;
        let host = self.resolve_stored_host(host_id)?;
        let _ = self.inner.store.set_active_host(&host.host_id)?;

        // Cancel any previous session or reconnect loop and bump generation.
        self.stop_active_tasks_locked();
        let generation = self.inner.generation.fetch_add(1, Ordering::AcqRel) + 1;

        self.set_status(ConnectionStatus {
            host_id: Some(host.host_id.clone()),
            host_name: Some(host.host_name.clone()),
            state: ConnectionState::Reconnecting,
            active_transport: None,
            active_endpoint: None,
            permission: Some(host.permission),
            allow_persistent_rules: host.allow_persistent_rules,
            session_binding_id: None,
            reason: Some("connecting".to_owned()),
            attempt_count: 1,
            last_connected_at: host.last_connected_at,
            route_attempts: Vec::new(),
        });

        let device_identity = self.inner.store.device_identity()?;
        match connect_and_handshake(
            &host,
            &device_identity,
            unix_now_secs(),
            &self.inner.config.transport,
        )
        .await
        {
            Ok(established) => {
                let _ = self.install_established_session(&host, generation, established);
                // Release `connect_gate` BEFORE awaiting `Subscribe` so immediate session teardown
                // (e.g. peer closing, rejecting `ClientFinish`, or sending `HostShuttingDown`)
                // can acquire `connect_gate` immediately instead of stalling until `rpc_timeout`.
                drop(_gate);
                if self
                    .run_subscribe_catchup(&host.host_id, generation)
                    .await
                    .is_err()
                {
                    tokio::task::yield_now().await;
                    let _sync_gate = self.inner.connect_gate.lock().await;
                }
                Ok(self.status())
            }
            Err(TransportError::HostOffline { reason, attempts }) => {
                let status = ConnectionStatus {
                    host_id: Some(host.host_id.clone()),
                    host_name: Some(host.host_name.clone()),
                    state: ConnectionState::HostOffline,
                    active_transport: None,
                    active_endpoint: None,
                    permission: Some(host.permission),
                    allow_persistent_rules: host.allow_persistent_rules,
                    session_binding_id: None,
                    reason: Some(reason.clone()),
                    attempt_count: 1,
                    last_connected_at: host.last_connected_at,
                    route_attempts: attempts.clone(),
                };
                self.set_status(status);
                if self.inner.config.auto_reconnect {
                    spawn_reconnect_loop(
                        Arc::clone(&self.inner),
                        host.host_id.clone(),
                        generation,
                        Some(reason.clone()),
                    );
                }
                Err(ClientError::Transport(TransportError::HostOffline {
                    reason,
                    attempts,
                }))
            }
            Err(TransportError::Unreachable { message, attempts }) => {
                let status = ConnectionStatus {
                    host_id: Some(host.host_id.clone()),
                    host_name: Some(host.host_name.clone()),
                    state: ConnectionState::Reconnecting,
                    active_transport: None,
                    active_endpoint: None,
                    permission: Some(host.permission),
                    allow_persistent_rules: host.allow_persistent_rules,
                    session_binding_id: None,
                    reason: Some(message.clone()),
                    attempt_count: 1,
                    last_connected_at: host.last_connected_at,
                    route_attempts: attempts.clone(),
                };
                self.set_status(status);
                if self.inner.config.auto_reconnect {
                    spawn_reconnect_loop(
                        Arc::clone(&self.inner),
                        host.host_id.clone(),
                        generation,
                        None,
                    );
                }
                Err(ClientError::Transport(TransportError::Unreachable {
                    message,
                    attempts,
                }))
            }
            Err(TransportError::DeviceRevoked(msg)) => {
                self.set_status(ConnectionStatus {
                    host_id: Some(host.host_id.clone()),
                    host_name: Some(host.host_name.clone()),
                    state: ConnectionState::HostOffline,
                    permission: Some(host.permission),
                    allow_persistent_rules: false,
                    reason: Some(format!("device_revoked: {msg}")),
                    last_connected_at: host.last_connected_at,
                    ..ConnectionStatus::default()
                });
                Err(ClientError::Transport(TransportError::DeviceRevoked(msg)))
            }
            Err(other) => {
                self.set_status(ConnectionStatus {
                    host_id: Some(host.host_id.clone()),
                    host_name: Some(host.host_name.clone()),
                    state: ConnectionState::HostOffline,
                    permission: Some(host.permission),
                    allow_persistent_rules: host.allow_persistent_rules,
                    reason: Some(other.to_string()),
                    last_connected_at: host.last_connected_at,
                    ..ConnectionStatus::default()
                });
                Err(ClientError::Transport(other))
            }
        }
    }

    /// Cleanly disconnect the active desktop session and stop any background reconnect loop.
    pub async fn disconnect(&self) -> ConnectionStatus {
        let active_summary = self
            .inner
            .store
            .get_active_host()
            .ok()
            .flatten()
            .map(|h| h.to_summary());
        self.disconnect_internal(active_summary.as_ref(), Some("disconnected".to_owned()))
            .await;
        self.status()
    }

    /// Trigger immediate reconnection when the mobile app resumes foreground or network changes.
    pub async fn notify_foreground(&self) -> Result<ConnectionStatus, ClientError> {
        let current = self.status();
        if current.state == ConnectionState::Connected {
            return Ok(current);
        }
        let Some(host_id) = current
            .host_id
            .clone()
            .or_else(|| self.inner.store.active_host_id().ok().flatten())
        else {
            return Ok(current);
        };
        match self.connect_host(Some(&host_id)).await {
            Ok(status) => Ok(status),
            Err(ClientError::Transport(
                TransportError::HostOffline { .. } | TransportError::Unreachable { .. },
            )) => Ok(self.status()),
            Err(err) => Err(err),
        }
    }

    /// Send an encrypted typed `RpcRequest` to the currently connected desktop host and await its
    /// authenticated `RpcResponse` (updating local catch-up cursors & overview cache automatically).
    pub async fn send_rpc(&self, request: RpcRequest) -> Result<RpcResponse, ClientError> {
        let (host_id, rpc_tx) = {
            let guard = self.inner.live.lock().expect("live mutex poisoned");
            let Some(handle) = guard.as_ref() else {
                return Err(ClientError::NotConnected(self.status().state));
            };
            (handle.host_id.clone(), handle.rpc_tx.clone())
        };

        let target_session_id = extract_request_session_id(&request);
        let is_acp_close = matches!(&request, RpcRequest::AcpClose { .. });
        let (reply_tx, reply_rx) = oneshot::channel();
        rpc_tx
            .send(PendingRpcCall { request, reply_tx })
            .await
            .map_err(|_| ClientError::NotConnected(self.status().state))?;

        let rpc_result = tokio::time::timeout(self.inner.config.rpc_timeout, reply_rx)
            .await
            .map_err(|_| ClientError::RpcTimeout)?
            .map_err(|_| ClientError::NotConnected(self.status().state))?;

        match rpc_result {
            Ok(response) => {
                apply_rpc_response_side_effects(&self.inner, &host_id, &response);
                if is_acp_close && matches!(&response, RpcResponse::ActionAck(_)) {
                    if let Some(session_id) = target_session_id {
                        let info = self
                            .inner
                            .sync_registry
                            .lock()
                            .expect("sync_registry poisoned")
                            .host_mut(&host_id)
                            .mark_session_ended(
                                &session_id,
                                "acp_closed".to_owned(),
                                None,
                                unix_now_secs(),
                            );
                        let _ = self.inner.event_tx.send(CompanionEvent::SessionEnded {
                            host_id,
                            info,
                        });
                    }
                }
                Ok(response)
            }
            Err(error) => {
                if error.code == ErrorCode::SessionEnded {
                    if let Some(session_id) = target_session_id {
                        let info = self
                            .inner
                            .sync_registry
                            .lock()
                            .expect("sync_registry poisoned")
                            .host_mut(&host_id)
                            .mark_session_ended(
                                &session_id,
                                error.message.clone(),
                                None,
                                unix_now_secs(),
                            );
                        let _ = self.inner.event_tx.send(CompanionEvent::SessionEnded {
                            host_id,
                            info,
                        });
                    }
                }
                Err(ClientError::Rpc(error))
            }
        }
    }

    /// Fetch the read-only overview snapshot for `host_id` (or active host), caching live results
    /// with timestamps and seamlessly falling back to the isolated per-host offline cache when offline (R9).
    pub async fn get_overview_with_cache(
        &self,
        host_id: Option<&str>,
        prefer_cache: bool,
    ) -> Result<OverviewFetchResult, ClientError> {
        let target_id = self.resolve_host_id(host_id)?;
        let is_connected_to_target = {
            let status = self.status();
            status.state == ConnectionState::Connected
                && status.host_id.as_deref() == Some(target_id.as_str())
        };

        if !prefer_cache && is_connected_to_target {
            if let Ok(RpcResponse::OverviewSnapshot(snapshot)) =
                self.send_rpc(RpcRequest::OverviewSnapshot).await
            {
                let cached_at = unix_now_secs();
                if snapshot.host_id == target_id {
                    let _ = self.inner.store.save_overview_cache(
                        &target_id,
                        snapshot.clone(),
                        cached_at,
                    );
                }
                return Ok(OverviewFetchResult {
                    host_id: snapshot.host_id.clone(),
                    host_name: snapshot.host_name.clone(),
                    from_cache: false,
                    cached_at,
                    snapshot,
                });
            }
        }

        if let Some(cache) = self.inner.store.load_overview_cache(&target_id)? {
            return Ok(OverviewFetchResult {
                host_id: cache.host_id,
                host_name: cache.host_name,
                from_cache: true,
                cached_at: cache.cached_at,
                snapshot: cache.snapshot,
            });
        }

        Err(ClientError::NoCachedOverview(target_id))
    }

    /// Read the persisted per-host offline overview cache directly without network I/O.
    pub fn get_cached_overview(
        &self,
        host_id: Option<&str>,
    ) -> Result<Option<OfflineOverviewCache>, ClientError> {
        let target_id = self.resolve_host_id(host_id)?;
        Ok(self.inner.store.load_overview_cache(&target_id)?)
    }

    /// Dispatch a desensitized manual local notification through the registered hook.
    pub fn dispatch_local_notification(
        &self,
        title: &str,
        body: &str,
        kind: Option<&str>,
        session_id: Option<String>,
        session_kind: Option<&str>,
    ) -> bool {
        let status = self.status();
        let host_id = status.host_id.unwrap_or_else(|| "local".to_owned());
        let host_name = status
            .host_name
            .unwrap_or_else(|| "Cliora Desktop".to_owned());
        self.inner.notifications.dispatch_manual(
            &host_id,
            &host_name,
            kind.unwrap_or("info"),
            title,
            body,
            session_id,
            session_kind,
        )
    }

    async fn disconnect_internal(
        &self,
        host_summary: Option<&HostProfileSummary>,
        reason: Option<String>,
    ) {
        let _gate = self.inner.connect_gate.lock().await;
        self.inner.generation.fetch_add(1, Ordering::AcqRel);
        self.stop_active_tasks_locked();

        let status = match host_summary {
            Some(host) => ConnectionStatus {
                host_id: Some(host.host_id.clone()),
                host_name: Some(host.host_name.clone()),
                state: ConnectionState::HostOffline,
                permission: Some(host.permission),
                allow_persistent_rules: host.allow_persistent_rules,
                reason,
                last_connected_at: host.last_connected_at,
                ..ConnectionStatus::default()
            },
            None => ConnectionStatus {
                reason,
                ..ConnectionStatus::default()
            },
        };
        self.set_status(status);
    }

    fn stop_active_tasks_locked(&self) {
        if let Ok(mut live) = self.inner.live.lock() {
            if let Some(mut handle) = live.take() {
                handle.stop_nonblocking();
            }
        }
        if let Ok(mut rec) = self.inner.reconnect_task.lock() {
            if let Some(task) = rec.take() {
                task.abort();
            }
        }
    }

    fn resolve_host_id(&self, host_id: Option<&str>) -> Result<String, ClientError> {
        if let Some(id) = host_id.filter(|s| !s.trim().is_empty()) {
            return Ok(id.to_owned());
        }
        self.inner
            .store
            .active_host_id()?
            .ok_or(ClientError::NoActiveHost)
    }

    fn resolve_stored_host(
        &self,
        host_id: Option<&str>,
    ) -> Result<StoredHostProfile, ClientError> {
        let target_id = self.resolve_host_id(host_id)?;
        self.inner
            .store
            .get_host(&target_id)?
            .ok_or(ClientError::Store(StoreError::HostNotFound(target_id)))
    }

    fn set_status(&self, status: ConnectionStatus) {
        set_status_inner(&self.inner, status);
    }

    fn install_established_session(
        &self,
        host: &StoredHostProfile,
        generation: u64,
        established: EstablishedSession,
    ) -> ConnectionStatus {
        install_established_session_inner(&self.inner, host, generation, established)
    }

    async fn run_subscribe_catchup(&self, host_id: &str, generation: u64) -> Result<(), ClientError> {
        run_subscribe_catchup_inner(&self.inner, host_id, generation).await
    }
}

fn set_status_inner(inner: &Arc<ManagerInner>, status: ConnectionStatus) {
    if let Ok(mut slot) = inner.status.lock() {
        *slot = status.clone();
    }
    let _ = inner
        .event_tx
        .send(CompanionEvent::ConnectionStatusChanged(status));
}

fn install_established_session_inner(
    inner: &Arc<ManagerInner>,
    host: &StoredHostProfile,
    generation: u64,
    established: EstablishedSession,
) -> ConnectionStatus {
    let now = unix_now_secs();
    let active_transport = established.transport.kind();
    let active_endpoint = established.transport.endpoint_url().to_owned();
    let outcome = established.outcome.clone();

    let _ = inner
        .store
        .touch_host_connected(&host.host_id, active_transport, now);
    let _ = inner.store.update_host_policy(
        &host.host_id,
        outcome.permission,
        outcome.allow_persistent_rules,
    );

    let (rpc_tx, rpc_rx) = mpsc::channel::<PendingRpcCall>(RPC_CHANNEL_CAPACITY);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let task_inner = Arc::clone(inner);
    let task_host_id = host.host_id.clone();
    let task_host_name = host.host_name.clone();
    let task = tokio::spawn(async move {
        run_encrypted_session_loop(
            task_inner,
            task_host_id,
            task_host_name,
            generation,
            established.transport,
            established.cipher,
            rpc_rx,
            shutdown_rx,
        )
        .await;
    });

    if let Ok(mut live) = inner.live.lock() {
        if let Some(mut prev) = live.take() {
            prev.stop_nonblocking();
        }
        *live = Some(LiveSessionHandle {
            generation,
            host_id: host.host_id.clone(),
            rpc_tx,
            shutdown_tx,
            task: Some(task),
        });
    }

    let status = ConnectionStatus {
        host_id: Some(host.host_id.clone()),
        host_name: Some(host.host_name.clone()),
        state: ConnectionState::Connected,
        active_transport: Some(active_transport),
        active_endpoint: Some(active_endpoint),
        permission: Some(outcome.permission),
        allow_persistent_rules: outcome.allow_persistent_rules,
        session_binding_id: Some(outcome.session_binding_id_hex),
        reason: None,
        attempt_count: 0,
        last_connected_at: Some(now),
        route_attempts: established.attempts,
    };
    set_status_inner(inner, status.clone());
    status
}

async fn run_subscribe_catchup_inner(
    inner: &Arc<ManagerInner>,
    host_id: &str,
    generation: u64,
) -> Result<(), ClientError> {
    let sub_req = inner
        .sync_registry
        .lock()
        .expect("sync_registry poisoned")
        .host_mut(host_id)
        .build_subscribe_request();

    let rpc_tx = {
        let guard = inner.live.lock().expect("live mutex poisoned");
        let Some(handle) = guard.as_ref() else {
            return Err(ClientError::NotConnected(ConnectionState::Reconnecting));
        };
        if handle.generation != generation || handle.host_id != host_id {
            return Err(ClientError::NotConnected(ConnectionState::Reconnecting));
        }
        handle.rpc_tx.clone()
    };

    let (reply_tx, reply_rx) = oneshot::channel();
    if rpc_tx
        .send(PendingRpcCall {
            request: sub_req,
            reply_tx,
        })
        .await
        .is_err()
    {
        return Err(ClientError::NotConnected(ConnectionState::Reconnecting));
    }

    match tokio::time::timeout(inner.config.rpc_timeout, reply_rx).await {
        Ok(Ok(Ok(RpcResponse::Subscribed(result)))) => {
            let now = unix_now_secs();
            if let Ok(mut reg) = inner.sync_registry.lock() {
                let host_sync = reg.host_mut(host_id);
                for acp in &result.acp_catchups {
                    host_sync.apply_acp_catchup(acp, now);
                }
                for pty in &result.pty_replays {
                    host_sync.apply_pty_replay(pty);
                }
            }
            let _ = inner.event_tx.send(CompanionEvent::Subscribed {
                host_id: host_id.to_owned(),
                result,
            });
            Ok(())
        }
        Ok(Ok(Ok(_))) => Ok(()),
        Ok(Ok(Err(rpc_err))) => Err(ClientError::Rpc(rpc_err)),
        Ok(Err(_)) => Err(ClientError::NotConnected(ConnectionState::Reconnecting)),
        Err(_) => Err(ClientError::RpcTimeout),
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_encrypted_session_loop(
    inner: Arc<ManagerInner>,
    host_id: String,
    host_name: String,
    generation: u64,
    transport: crate::transport::LogicalTransport,
    cipher: mobile_protocol::SessionCipher,
    mut rpc_rx: mpsc::Receiver<PendingRpcCall>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let (_kind, _endpoint, outbound_tx, mut inbound_rx, _guard) = transport.split();
    let (mut send_cipher, mut recv_cipher) = cipher.split();

    let mut next_rpc_id: u64 = 1;
    let mut pending: HashMap<u64, oneshot::Sender<Result<RpcResponse, RpcErrorPayload>>> =
        HashMap::new();

    let mut heartbeat = tokio::time::interval(inner.config.heartbeat_interval);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    heartbeat.tick().await; // consume immediate tick

    let mut host_offline_reason: Option<String> = None;
    let mut close_reason: Option<String> = None;
    let mut device_revoked = false;
    let mut manual_shutdown = false;

    loop {
        tokio::select! {
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    manual_shutdown = true;
                    break;
                }
            }
            _ = heartbeat.tick() => {
                let wire = WireMessage::Ping { timestamp: unix_now_secs() };
                match send_cipher.encrypt_json(&wire) {
                    Ok(frame) => {
                        if outbound_tx.send(frame).await.is_err() {
                            close_reason = Some("heartbeat write failed".to_owned());
                            break;
                        }
                    }
                    Err(err) => {
                        close_reason = Some(err.to_string());
                        break;
                    }
                }
            }
            maybe_call = rpc_rx.recv() => {
                let Some(call) = maybe_call else {
                    manual_shutdown = true;
                    break;
                };
                let id = next_rpc_id;
                next_rpc_id = next_rpc_id.saturating_add(1);
                let wire = WireMessage::Request {
                    id,
                    request: call.request,
                };
                match send_cipher.encrypt_json(&wire) {
                    Ok(frame) => {
                        pending.insert(id, call.reply_tx);
                        if outbound_tx.send(frame).await.is_err() {
                            if let Some(tx) = pending.remove(&id) {
                                let _ = tx.send(Err(RpcErrorPayload::new(
                                    ErrorCode::HostOffline,
                                    "connection closed while sending RPC",
                                ).with_retryable(true)));
                            }
                            close_reason = Some("outbound channel closed".to_owned());
                            break;
                        }
                    }
                    Err(err) => {
                        let _ = call.reply_tx.send(Err(RpcErrorPayload::new(
                            ErrorCode::InternalError,
                            format!("failed to encrypt RPC: {err}"),
                        )));
                    }
                }
            }
            maybe_frame = inbound_rx.recv() => {
                let Some(frame) = maybe_frame else {
                    break;
                };
                match frame {
                    TransportFrame::Payload(bytes) => {
                        let wire: WireMessage = match recv_cipher.decrypt_json(&bytes) {
                            Ok(w) => w,
                            Err(err) => {
                                close_reason = Some(format!("E2EE frame verification failed: {err}"));
                                break;
                            }
                        };
                        match wire {
                            WireMessage::Response { id, result } => {
                                if let Some(tx) = pending.remove(&id) {
                                    match result {
                                        RpcResult::Ok { data } => {
                                            let _ = tx.send(Ok(data));
                                        }
                                        RpcResult::Err { error } => {
                                            if error.code == ErrorCode::DeviceRevoked {
                                                device_revoked = true;
                                                host_offline_reason = Some(error.message.clone());
                                            } else if error.code == ErrorCode::ServiceDisabled {
                                                host_offline_reason = Some(error.message.clone());
                                            }
                                            let _ = tx.send(Err(error));
                                        }
                                    }
                                }
                                if device_revoked || host_offline_reason.is_some() {
                                    break;
                                }
                            }
                            WireMessage::Event { seq, event } => {
                                handle_live_remote_event(
                                    &inner,
                                    &host_id,
                                    &host_name,
                                    seq,
                                    &event,
                                );
                                if let RemoteEvent::HostShuttingDown { reason } = event {
                                    if reason.contains("revoked") {
                                        device_revoked = true;
                                    }
                                    host_offline_reason = Some(reason);
                                    break;
                                }
                            }
                            WireMessage::Ping { timestamp } => {
                                if let Ok(pong) = send_cipher.encrypt_json(&WireMessage::Pong { timestamp }) {
                                    if outbound_tx.send(pong).await.is_err() {
                                        close_reason = Some("pong write failed".to_owned());
                                        break;
                                    }
                                }
                            }
                            WireMessage::Pong { .. } => {}
                            WireMessage::Request { .. } => {}
                        }
                    }
                    TransportFrame::HostOffline(reason) => {
                        host_offline_reason = Some(reason);
                        break;
                    }
                    TransportFrame::HostOnline => {}
                    TransportFrame::Closed(reason) => {
                        close_reason = reason;
                        break;
                    }
                }
            }
        }
    }

    // Drain any already-queued inbound frames (e.g. `HostShuttingDown` or relay `HostOffline`)
    // that arrived before an outbound write failed and broke out of the select loop.
    if !manual_shutdown && host_offline_reason.is_none() {
        while let Ok(frame) = inbound_rx.try_recv() {
            match frame {
                TransportFrame::Payload(bytes) => {
                    let Ok(wire) = recv_cipher.decrypt_json::<WireMessage>(&bytes) else {
                        break;
                    };
                    match wire {
                        WireMessage::Event { seq, event } => {
                            handle_live_remote_event(&inner, &host_id, &host_name, seq, &event);
                            if let RemoteEvent::HostShuttingDown { reason } = event {
                                if reason.contains("revoked") {
                                    device_revoked = true;
                                }
                                host_offline_reason = Some(reason);
                                break;
                            }
                        }
                        WireMessage::Response { id, result } => {
                            if let Some(tx) = pending.remove(&id) {
                                match result {
                                    RpcResult::Ok { data } => {
                                        let _ = tx.send(Ok(data));
                                    }
                                    RpcResult::Err { error } => {
                                        if error.code == ErrorCode::DeviceRevoked {
                                            device_revoked = true;
                                            host_offline_reason = Some(error.message.clone());
                                        } else if error.code == ErrorCode::ServiceDisabled {
                                            host_offline_reason = Some(error.message.clone());
                                        }
                                        let _ = tx.send(Err(error));
                                    }
                                }
                            }
                            if device_revoked || host_offline_reason.is_some() {
                                break;
                            }
                        }
                        _ => {}
                    }
                }
                TransportFrame::HostOffline(reason) => {
                    host_offline_reason = Some(reason);
                    break;
                }
                TransportFrame::HostOnline | TransportFrame::Closed(_) => {}
            }
        }
    }

    // Close `rpc_rx` and fail every in-flight AND queued RPC caller immediately BEFORE awaiting
    // `connect_gate` so concurrent `send_rpc` / `Subscribe` calls never stall on teardown.
    rpc_rx.close();
    let fail_code = if device_revoked {
        ErrorCode::DeviceRevoked
    } else if host_offline_reason.is_some() {
        ErrorCode::HostOffline
    } else {
        ErrorCode::InternalError
    };
    let fail_msg = host_offline_reason
        .clone()
        .or_else(|| close_reason.clone())
        .unwrap_or_else(|| "connection closed".to_owned());
    for (_, tx) in pending.drain() {
        let _ = tx.send(Err(
            RpcErrorPayload::new(fail_code, fail_msg.clone()).with_retryable(!device_revoked)
        ));
    }
    while let Ok(call) = rpc_rx.try_recv() {
        let _ = call.reply_tx.send(Err(
            RpcErrorPayload::new(fail_code, fail_msg.clone()).with_retryable(!device_revoked)
        ));
    }
    drop(rpc_rx);

    // Serialize generation check, live-handle teardown, status transition, and reconnect spawn
    // under `connect_gate` so a stale session can never race against `disconnect` or `select_host`.
    let _gate = inner.connect_gate.lock().await;

    // Remove this live handle ONLY if it still matches our generation.
    if let Ok(mut live) = inner.live.lock() {
        if live
            .as_ref()
            .is_some_and(|handle| handle.generation == generation)
        {
            *live = None;
        }
    }

    if manual_shutdown || inner.generation.load(Ordering::Acquire) != generation {
        return;
    }

    let prev = inner
        .status
        .lock()
        .map(|s| s.clone())
        .unwrap_or_default();

    if let Some(offline_reason) = host_offline_reason {
        set_status_inner(
            &inner,
            ConnectionStatus {
                host_id: Some(host_id.clone()),
                host_name: Some(host_name.clone()),
                state: ConnectionState::HostOffline,
                active_transport: None,
                active_endpoint: None,
                permission: prev.permission,
                allow_persistent_rules: prev.allow_persistent_rules,
                session_binding_id: None,
                reason: Some(offline_reason.clone()),
                attempt_count: 0,
                last_connected_at: prev.last_connected_at,
                route_attempts: Vec::new(),
            },
        );
        if inner.config.auto_reconnect && !device_revoked {
            spawn_reconnect_loop(
                Arc::clone(&inner),
                host_id,
                generation,
                Some(offline_reason),
            );
        }
    } else {
        set_status_inner(
            &inner,
            ConnectionStatus {
                host_id: Some(host_id.clone()),
                host_name: Some(host_name.clone()),
                state: ConnectionState::Reconnecting,
                active_transport: None,
                active_endpoint: None,
                permission: prev.permission,
                allow_persistent_rules: prev.allow_persistent_rules,
                session_binding_id: None,
                reason: close_reason.or_else(|| Some("connection_lost".to_owned())),
                attempt_count: 1,
                last_connected_at: prev.last_connected_at,
                route_attempts: Vec::new(),
            },
        );
        if inner.config.auto_reconnect {
            spawn_reconnect_loop(Arc::clone(&inner), host_id, generation, None);
        }
    }
}

fn spawn_reconnect_loop(
    inner: Arc<ManagerInner>,
    host_id: String,
    generation: u64,
    mut confirmed_offline_reason: Option<String>,
) {
    let task_inner = Arc::clone(&inner);
    let task = tokio::spawn(async move {
        let mut backoff = task_inner.config.reconnect_initial_backoff;
        let mut attempt_count: u32 = 1;

        loop {
            tokio::time::sleep(backoff).await;
            if task_inner.generation.load(Ordering::Acquire) != generation {
                break;
            }
            let Ok(Some(host)) = task_inner.store.get_host(&host_id) else {
                break;
            };
            let Ok(device_identity) = task_inner.store.device_identity() else {
                break;
            };

            attempt_count = attempt_count.saturating_add(1);
            let outcome = connect_and_handshake(
                &host,
                &device_identity,
                unix_now_secs(),
                &task_inner.config.transport,
            )
            .await;

            // Serialize generation validation + session/status commit under `connect_gate` so
            // a stale background retry can never install a zombie session after `disconnect`/`select_host`.
            let mut stale_session: Option<EstablishedSession> = None;
            let mut connected_now = false;
            let mut should_break = false;
            {
                let _gate = task_inner.connect_gate.lock().await;
                if task_inner.generation.load(Ordering::Acquire) != generation {
                    if let Ok(established) = outcome {
                        stale_session = Some(established);
                    }
                    should_break = true;
                } else {
                    match outcome {
                        Ok(established) => {
                            let _ = install_established_session_inner(
                                &task_inner,
                                &host,
                                generation,
                                established,
                            );
                            connected_now = true;
                            should_break = true;
                        }
                        Err(TransportError::HostOffline { reason, attempts }) => {
                            confirmed_offline_reason = Some(reason.clone());
                            set_status_inner(
                                &task_inner,
                                ConnectionStatus {
                                    host_id: Some(host.host_id.clone()),
                                    host_name: Some(host.host_name.clone()),
                                    state: ConnectionState::HostOffline,
                                    active_transport: None,
                                    active_endpoint: None,
                                    permission: Some(host.permission),
                                    allow_persistent_rules: host.allow_persistent_rules,
                                    session_binding_id: None,
                                    reason: Some(reason),
                                    attempt_count,
                                    last_connected_at: host.last_connected_at,
                                    route_attempts: attempts,
                                },
                            );
                        }
                        Err(TransportError::DeviceRevoked(msg)) => {
                            set_status_inner(
                                &task_inner,
                                ConnectionStatus {
                                    host_id: Some(host.host_id.clone()),
                                    host_name: Some(host.host_name.clone()),
                                    state: ConnectionState::HostOffline,
                                    permission: Some(host.permission),
                                    allow_persistent_rules: false,
                                    reason: Some(format!("device_revoked: {msg}")),
                                    attempt_count,
                                    last_connected_at: host.last_connected_at,
                                    ..ConnectionStatus::default()
                                },
                            );
                            should_break = true;
                        }
                        Err(TransportError::HandshakeFailed(msg)) => {
                            set_status_inner(
                                &task_inner,
                                ConnectionStatus {
                                    host_id: Some(host.host_id.clone()),
                                    host_name: Some(host.host_name.clone()),
                                    state: ConnectionState::HostOffline,
                                    permission: Some(host.permission),
                                    allow_persistent_rules: host.allow_persistent_rules,
                                    reason: Some(format!("handshake_failed: {msg}")),
                                    attempt_count,
                                    last_connected_at: host.last_connected_at,
                                    ..ConnectionStatus::default()
                                },
                            );
                            should_break = true;
                        }
                        Err(TransportError::HandshakeRejected(err)) => {
                            set_status_inner(
                                &task_inner,
                                ConnectionStatus {
                                    host_id: Some(host.host_id.clone()),
                                    host_name: Some(host.host_name.clone()),
                                    state: ConnectionState::HostOffline,
                                    permission: Some(host.permission),
                                    allow_persistent_rules: host.allow_persistent_rules,
                                    reason: Some(err.message),
                                    attempt_count,
                                    last_connected_at: host.last_connected_at,
                                    ..ConnectionStatus::default()
                                },
                            );
                            should_break = true;
                        }
                        Err(TransportError::Unreachable { message, attempts }) => {
                            // Preserve a confirmed `HostOffline` state (e.g. desktop stopped remote
                            // service or exited on LAN/Tailscale/Tunnel) instead of flipping back
                            // to `Reconnecting` while waiting for desktop to come back online.
                            let (state, reason) = match confirmed_offline_reason.as_ref() {
                                Some(offline_reason) => {
                                    (ConnectionState::HostOffline, Some(offline_reason.clone()))
                                }
                                None => (ConnectionState::Reconnecting, Some(message)),
                            };
                            set_status_inner(
                                &task_inner,
                                ConnectionStatus {
                                    host_id: Some(host.host_id.clone()),
                                    host_name: Some(host.host_name.clone()),
                                    state,
                                    active_transport: None,
                                    active_endpoint: None,
                                    permission: Some(host.permission),
                                    allow_persistent_rules: host.allow_persistent_rules,
                                    session_binding_id: None,
                                    reason,
                                    attempt_count,
                                    last_connected_at: host.last_connected_at,
                                    route_attempts: attempts,
                                },
                            );
                        }
                        Err(other) => {
                            let (state, reason) = match confirmed_offline_reason.as_ref() {
                                Some(offline_reason) => {
                                    (ConnectionState::HostOffline, Some(offline_reason.clone()))
                                }
                                None => (ConnectionState::Reconnecting, Some(other.to_string())),
                            };
                            set_status_inner(
                                &task_inner,
                                ConnectionStatus {
                                    host_id: Some(host.host_id.clone()),
                                    host_name: Some(host.host_name.clone()),
                                    state,
                                    permission: Some(host.permission),
                                    allow_persistent_rules: host.allow_persistent_rules,
                                    reason,
                                    attempt_count,
                                    last_connected_at: host.last_connected_at,
                                    ..ConnectionStatus::default()
                                },
                            );
                        }
                    }
                }
            }

            if let Some(established) = stale_session {
                established.transport.close().await;
            }
            if connected_now {
                let _ = run_subscribe_catchup_inner(&task_inner, &host_id, generation).await;
            }
            if should_break {
                break;
            }

            backoff = (backoff * 2).min(task_inner.config.reconnect_max_backoff);
        }
    });

    if let Ok(mut slot) = inner.reconnect_task.lock() {
        if let Some(prev) = slot.take() {
            prev.abort();
        }
        *slot = Some(task);
    }
}

fn handle_live_remote_event(
    inner: &Arc<ManagerInner>,
    host_id: &str,
    host_name: &str,
    seq: u64,
    event: &RemoteEvent,
) {
    let now = unix_now_secs();
    let mut ended_info: Option<SessionEndedInfo> = None;

    match event {
        RemoteEvent::AcpEvent {
            session_id,
            seq: acp_seq,
            payload,
        } => {
            if let Ok(mut reg) = inner.sync_registry.lock() {
                ended_info = reg
                    .host_mut(host_id)
                    .record_acp_event(session_id, *acp_seq, payload, now);
            }
        }
        RemoteEvent::PtyOutput {
            session_id,
            offset,
            data_base64,
        } => {
            if let Ok(mut reg) = inner.sync_registry.lock() {
                reg.host_mut(host_id)
                    .record_pty_output(session_id, *offset, data_base64);
            }
        }
        RemoteEvent::PtyGridChanged(grid) => {
            if let Ok(mut reg) = inner.sync_registry.lock() {
                reg.host_mut(host_id).record_pty_grid(grid.clone());
            }
        }
        RemoteEvent::PtyState { session, .. } => {
            if let Ok(mut reg) = inner.sync_registry.lock() {
                ended_info = reg.host_mut(host_id).record_pty_snapshot(session, now);
            }
        }
        RemoteEvent::PtyExit {
            session_id,
            exit_code,
            ..
        } => {
            if let Ok(mut reg) = inner.sync_registry.lock() {
                let reason = match exit_code {
                    Some(code) => format!("pty_exited_{code}"),
                    None => "pty_exited".to_owned(),
                };
                ended_info = Some(reg.host_mut(host_id).mark_session_ended(
                    session_id,
                    reason,
                    *exit_code,
                    now,
                ));
            }
        }
        RemoteEvent::DevicePolicyChanged {
            permission,
            allow_persistent_rules,
        } => {
            let _ = inner
                .store
                .update_host_policy(host_id, *permission, *allow_persistent_rules);
            if let Ok(mut slot) = inner.status.lock() {
                if slot.host_id.as_deref() == Some(host_id) {
                    slot.permission = Some(*permission);
                    slot.allow_persistent_rules = *allow_persistent_rules;
                    let updated = slot.clone();
                    drop(slot);
                    let _ = inner
                        .event_tx
                        .send(CompanionEvent::ConnectionStatusChanged(updated));
                }
            }
        }
        _ => {}
    }

    inner
        .notifications
        .handle_remote_event(host_id, host_name, event);

    let _ = inner.event_tx.send(CompanionEvent::RemoteEvent {
        host_id: host_id.to_owned(),
        seq,
        event: event.clone(),
    });

    if let Some(info) = ended_info {
        let _ = inner.event_tx.send(CompanionEvent::SessionEnded {
            host_id: host_id.to_owned(),
            info,
        });
    }
}

fn apply_rpc_response_side_effects(
    inner: &Arc<ManagerInner>,
    host_id: &str,
    response: &RpcResponse,
) {
    let now = unix_now_secs();
    match response {
        RpcResponse::HostStatus(st) => {
            let _ = inner.store.update_host_name(host_id, &st.host_name);
            let _ = inner.store.update_host_policy(
                host_id,
                st.permission,
                st.allow_persistent_rules,
            );
            if let Ok(mut slot) = inner.status.lock() {
                if slot.host_id.as_deref() == Some(host_id) {
                    slot.host_name = Some(st.host_name.clone());
                    slot.permission = Some(st.permission);
                    slot.allow_persistent_rules = st.allow_persistent_rules;
                }
            }
        }
        RpcResponse::Subscribed(sub) => {
            if let Ok(mut reg) = inner.sync_registry.lock() {
                let host_sync = reg.host_mut(host_id);
                for acp in &sub.acp_catchups {
                    host_sync.apply_acp_catchup(acp, now);
                }
                for pty in &sub.pty_replays {
                    host_sync.apply_pty_replay(pty);
                }
            }
        }
        RpcResponse::WorkbenchSnapshot(wb) => {
            if let Ok(mut reg) = inner.sync_registry.lock() {
                reg.host_mut(host_id).seed_from_workbench(
                    &wb.acp_sessions,
                    &wb.pty_sessions,
                    &wb.pty_grids,
                    now,
                );
            }
        }
        RpcResponse::AcpSessions { sessions } => {
            if let Ok(mut reg) = inner.sync_registry.lock() {
                let host_sync = reg.host_mut(host_id);
                for session in sessions {
                    host_sync.record_acp_snapshot(session, now);
                }
            }
        }
        RpcResponse::AcpSnapshot { session } => {
            let ended_info = inner
                .sync_registry
                .lock()
                .ok()
                .and_then(|mut reg| reg.host_mut(host_id).record_acp_snapshot(session, now));
            if let Some(info) = ended_info {
                let _ = inner.event_tx.send(CompanionEvent::SessionEnded {
                    host_id: host_id.to_owned(),
                    info,
                });
            }
        }
        RpcResponse::PtySessions { sessions } => {
            if let Ok(mut reg) = inner.sync_registry.lock() {
                let host_sync = reg.host_mut(host_id);
                for session in sessions {
                    host_sync.record_pty_snapshot(session, now);
                }
            }
        }
        RpcResponse::AcpCatchUp(payload) => {
            if let Ok(mut reg) = inner.sync_registry.lock() {
                reg.host_mut(host_id).apply_acp_catchup(payload, now);
            }
        }
        RpcResponse::PtyReplay(payload) => {
            if let Ok(mut reg) = inner.sync_registry.lock() {
                reg.host_mut(host_id).apply_pty_replay(payload);
            }
        }
        RpcResponse::PtyGrid(grid) => {
            if let Ok(mut reg) = inner.sync_registry.lock() {
                reg.host_mut(host_id).record_pty_grid(grid.clone());
            }
        }
        RpcResponse::OverviewSnapshot(snapshot)
            if snapshot.host_id == host_id
                && inner
                    .store
                    .save_overview_cache(host_id, snapshot.clone(), now)
                    .is_ok() =>
        {
            let _ = inner.event_tx.send(CompanionEvent::OverviewCached {
                host_id: host_id.to_owned(),
                cached_at: now,
            });
        }
        _ => {}
    }
}

fn extract_request_session_id(request: &RpcRequest) -> Option<String> {
    match request {
        RpcRequest::AcpGetSnapshot { session_id }
        | RpcRequest::AcpCatchUp { session_id, .. }
        | RpcRequest::AcpGetMedia { session_id, .. }
        | RpcRequest::AcpGetWorktreeDiff { session_id }
        | RpcRequest::AcpGetWorktreeFileDiff { session_id, .. }
        | RpcRequest::AcpReviewFileDiff { session_id, .. }
        | RpcRequest::AcpListCheckpoints { session_id }
        | RpcRequest::AcpPreviewRewind { session_id, .. }
        | RpcRequest::AcpListFiles { session_id, .. }
        | RpcRequest::AcpSendPrompt { session_id, .. }
        | RpcRequest::AcpStopTurn { session_id }
        | RpcRequest::AcpForceStop { session_id }
        | RpcRequest::AcpSetMode { session_id, .. }
        | RpcRequest::AcpSetConfig { session_id, .. }
        | RpcRequest::AcpCancelWorkItem { session_id, .. }
        | RpcRequest::AcpKillTerminal { session_id, .. }
        | RpcRequest::AcpReconnect { session_id }
        | RpcRequest::AcpResumeSession { session_id }
        | RpcRequest::AcpClose { session_id }
        | RpcRequest::AcpForkSession { session_id, .. }
        | RpcRequest::AcpRespondPermission { session_id, .. }
        | RpcRequest::AcpRespondBatchPermission { session_id, .. }
        | RpcRequest::AcpRespondAccess { session_id, .. }
        | RpcRequest::AcpRespondElicitation { session_id, .. }
        | RpcRequest::AcpQueueAdd { session_id, .. }
        | RpcRequest::AcpQueueUpdate { session_id, .. }
        | RpcRequest::AcpQueueRemove { session_id, .. }
        | RpcRequest::AcpQueueSetPaused { session_id, .. }
        | RpcRequest::AcpQueueSendNow { session_id, .. }
        | RpcRequest::AcpRewindCheckpoint { session_id, .. }
        | RpcRequest::AcpUndoRewind { session_id, .. }
        | RpcRequest::AcpAddPermissionRule { session_id, .. }
        | RpcRequest::AcpSetAutoApprove { session_id, .. }
        | RpcRequest::PtyReplay { session_id, .. }
        | RpcRequest::PtyWriteInput { session_id, .. }
        | RpcRequest::PtySetWidthMode { session_id, .. }
        | RpcRequest::PtyResize { session_id, .. }
        | RpcRequest::PtyClose { session_id } => Some(session_id.clone()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::extract_request_session_id;
    use mobile_protocol::{RemoteAcpForkPrompt, RpcRequest};
    use serde_json::json;

    #[test]
    fn extract_request_session_id_covers_new_acp_rpcs() {
        let requests = vec![
            RpcRequest::AcpListFiles {
                session_id: "acp-1".to_owned(),
                query: Some("src".to_owned()),
                limit: Some(10),
            },
            RpcRequest::AcpSetMode {
                session_id: "acp-2".to_owned(),
                mode_id: "architect".to_owned(),
            },
            RpcRequest::AcpSetConfig {
                session_id: "acp-3".to_owned(),
                config_id: "_model".to_owned(),
                value: json!("sonnet"),
            },
            RpcRequest::AcpForceStop {
                session_id: "acp-4".to_owned(),
            },
            RpcRequest::AcpCancelWorkItem {
                session_id: "acp-5".to_owned(),
                kind: "tool".to_owned(),
                target: "call-1".to_owned(),
                subagent: None,
            },
            RpcRequest::AcpKillTerminal {
                session_id: "acp-6".to_owned(),
                terminal_id: "term-1".to_owned(),
            },
            RpcRequest::AcpReconnect {
                session_id: "acp-7".to_owned(),
            },
            RpcRequest::AcpResumeSession {
                session_id: "acp-8".to_owned(),
            },
            RpcRequest::AcpClose {
                session_id: "acp-9".to_owned(),
            },
            RpcRequest::AcpForkSession {
                session_id: "acp-10".to_owned(),
                source_native_id: None,
                message_id: None,
                initial_prompt: Some(RemoteAcpForkPrompt {
                    text: "retry".to_owned(),
                    attachments: Vec::new(),
                }),
            },
        ];

        for (idx, req) in requests.into_iter().enumerate() {
            assert_eq!(
                extract_request_session_id(&req),
                Some(format!("acp-{}", idx + 1))
            );
        }
    }
}
