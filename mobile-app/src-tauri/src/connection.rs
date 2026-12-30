//! Managed E2EE companion connection lifecycle, bounded multi-host concurrent connection pool,
//! RPC multiplexer, exponential-backoff reconnect, explicit three-state status
//! (`reconnecting` / `host_offline` / `session_ended`), per-host catch-up isolation,
//! and offline read-only overview cache fallback (R1–R3, R5, R6, R8–R10).

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::future::join_all;
use mobile_protocol::{
    ConnectionState, DevicePermission, EndpointCandidate, ErrorCode, OfflineOverviewCache,
    OverviewSnapshotPayload, RemoteEvent, RpcErrorPayload, RpcRequest, RpcResponse, RpcResult,
    SubscribeResult, TransportKind, WireMessage, FEATURE_REPLY_MARKER,
};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::sync::{broadcast, mpsc, oneshot, watch};
use tokio::task::JoinHandle;

use crate::notifications::{CompletionCheck, LocalNotificationDispatcher, NotificationRouter};
use crate::storage::{
    unix_now_secs, DeviceIdentitySummary, HostListResponse, HostProfileSummary,
    MobileStorageStatus, MobileStore, ProfileBackupExportResult, ProfileBackupImportResult,
    StoreError, StoredHostProfile,
};
use crate::sync::{HostSyncCursors, SessionEndedInfo, SyncRegistry};
use crate::transport::{
    connect_and_handshake_with_options, handshake_existing_transport, pair_with_uri,
    probe_direct_upgrade, ConnectOutcome, EstablishedSession, LogicalTransport,
    RouteAttemptSummary, TransportConfig, TransportError, TransportFrame,
};

const EVENT_BROADCAST_CAPACITY: usize = 512;
const RPC_CHANNEL_CAPACITY: usize = 128;
const FOREGROUND_LIVENESS_TIMEOUT: Duration = Duration::from_secs(2);
const RELAY_UPGRADE_CHECK_INTERVAL: Duration = Duration::from_secs(30);

/// Maximum number of desktop hosts kept concurrently connected in the connection pool (R6).
pub const MAX_CONCURRENT_HOSTS: usize = 6;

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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_response_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_at: Option<u64>,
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
            last_response_at: None,
            retry_at: None,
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
    transport_kind: TransportKind,
    rpc_tx: mpsc::Sender<PendingRpcCall>,
    probe_tx: mpsc::Sender<oneshot::Sender<bool>>,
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

struct HostConnectionSlot {
    host_id: String,
    status: Mutex<ConnectionStatus>,
    live: Mutex<Option<LiveSessionHandle>>,
    reconnect_task: Mutex<Option<JoinHandle<()>>>,
    sticky_endpoint: Mutex<Option<String>>,
    generation: AtomicU64,
    connect_gate: tokio::sync::Mutex<()>,
    revoked: AtomicBool,
    last_activity_at: AtomicU64,
}

impl HostConnectionSlot {
    fn from_profile(profile: &StoredHostProfile) -> Self {
        Self::from_summary(&profile.to_summary())
    }

    fn from_summary(summary: &HostProfileSummary) -> Self {
        Self {
            host_id: summary.host_id.clone(),
            status: Mutex::new(offline_status_for_summary(summary, None)),
            live: Mutex::new(None),
            reconnect_task: Mutex::new(None),
            sticky_endpoint: Mutex::new(None),
            generation: AtomicU64::new(0),
            connect_gate: tokio::sync::Mutex::new(()),
            revoked: AtomicBool::new(false),
            last_activity_at: AtomicU64::new(summary.last_connected_at.unwrap_or(summary.paired_at)),
        }
    }

    fn empty_for(host_id: String) -> Self {
        Self {
            host_id: host_id.clone(),
            status: Mutex::new(ConnectionStatus {
                host_id: Some(host_id),
                ..ConnectionStatus::default()
            }),
            live: Mutex::new(None),
            reconnect_task: Mutex::new(None),
            sticky_endpoint: Mutex::new(None),
            generation: AtomicU64::new(0),
            connect_gate: tokio::sync::Mutex::new(()),
            revoked: AtomicBool::new(false),
            last_activity_at: AtomicU64::new(0),
        }
    }

    fn sticky_url(&self) -> Option<String> {
        self.sticky_endpoint.lock().ok().and_then(|g| g.clone())
    }

    fn set_sticky_url(&self, url: String) {
        if let Ok(mut guard) = self.sticky_endpoint.lock() {
            *guard = Some(url);
        }
    }

    fn status(&self) -> ConnectionStatus {
        self.status
            .lock()
            .map(|s| s.clone())
            .unwrap_or_else(|_| ConnectionStatus {
                host_id: Some(self.host_id.clone()),
                ..ConnectionStatus::default()
            })
    }

    fn has_live_session(&self) -> bool {
        self.live.lock().map(|l| l.is_some()).unwrap_or(false)
    }

    fn stop_tasks(&self) {
        if let Ok(mut live) = self.live.lock() {
            if let Some(mut handle) = live.take() {
                handle.stop_nonblocking();
            }
        }
        if let Ok(mut rec) = self.reconnect_task.lock() {
            if let Some(task) = rec.take() {
                task.abort();
            }
        }
    }
}

fn offline_status_for_summary(
    host: &HostProfileSummary,
    reason: Option<String>,
) -> ConnectionStatus {
    ConnectionStatus {
        host_id: Some(host.host_id.clone()),
        host_name: Some(host.host_name.clone()),
        state: ConnectionState::HostOffline,
        permission: Some(host.permission),
        allow_persistent_rules: host.allow_persistent_rules,
        reason,
        last_connected_at: host.last_connected_at,
        ..ConnectionStatus::default()
    }
}

struct ManagerInner {
    store: Arc<MobileStore>,
    sync_registry: Mutex<SyncRegistry>,
    active_host_id: Mutex<Option<String>>,
    slots: Mutex<HashMap<String, Arc<HostConnectionSlot>>>,
    pool_gate: tokio::sync::Mutex<()>,
    event_tx: broadcast::Sender<CompanionEvent>,
    notifications: NotificationRouter,
    config: ConnectionConfig,
}

impl Drop for ManagerInner {
    fn drop(&mut self) {
        if let Ok(slots) = self.slots.lock() {
            for slot in slots.values() {
                slot.stop_tasks();
            }
        }
    }
}

/// Stateful Tauri 2 Mobile companion client engine managing bounded concurrent multi-host E2EE
/// connections, failover, per-host isolated catch-up state, offline overview caching, and local
/// notifications.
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
        let mut slots = HashMap::new();
        let active_host_id = match store.list_hosts() {
            Ok(list) => {
                for host in &list.hosts {
                    slots.insert(
                        host.host_id.clone(),
                        Arc::new(HostConnectionSlot::from_summary(host)),
                    );
                }
                list.active_host_id
            }
            Err(_) => None,
        };

        Self {
            inner: Arc::new(ManagerInner {
                store,
                sync_registry: Mutex::new(SyncRegistry::default()),
                active_host_id: Mutex::new(active_host_id),
                slots: Mutex::new(slots),
                pool_gate: tokio::sync::Mutex::new(()),
                event_tx,
                notifications: NotificationRouter::new(dispatcher),
                config,
            }),
        }
    }

    pub fn store(&self) -> &Arc<MobileStore> {
        &self.inner.store
    }

    pub fn subscribe_events(&self) -> broadcast::Receiver<CompanionEvent> {
        self.inner.event_tx.subscribe()
    }

    /// Return the connection status of the currently active host (or default offline if none).
    pub fn status(&self) -> ConnectionStatus {
        let active_id = self.current_active_host_id();
        match active_id {
            Some(id) => self.status_for_host(&id),
            None => ConnectionStatus::default(),
        }
    }

    /// Return the connection status of a specific paired host.
    pub fn status_for_host(&self, host_id: &str) -> ConnectionStatus {
        if let Some(slot) = self.get_existing_slot(host_id) {
            return slot.status();
        }
        if let Ok(Some(host)) = self.inner.store.get_host(host_id) {
            let slot = self.get_or_create_slot_for_profile(&host);
            return slot.status();
        }
        ConnectionStatus {
            host_id: Some(host_id.to_owned()),
            ..ConnectionStatus::default()
        }
    }

    /// Return connection statuses for every paired host keyed by `host_id` (R6).
    pub fn all_connection_statuses(&self) -> HashMap<String, ConnectionStatus> {
        let mut out = HashMap::new();
        if let Ok(list) = self.inner.store.list_hosts() {
            for host in list.hosts {
                let slot = self.get_or_create_slot_for_summary(&host);
                out.insert(host.host_id, slot.status());
            }
        }
        if let Ok(slots) = self.inner.slots.lock() {
            for (host_id, slot) in slots.iter() {
                out.entry(host_id.clone()).or_insert_with(|| slot.status());
            }
        }
        out
    }

    pub fn device_identity_summary(&self) -> Result<DeviceIdentitySummary, ClientError> {
        Ok(self.inner.store.device_identity_summary()?)
    }

    pub fn list_hosts(&self) -> Result<HostListResponse, ClientError> {
        Ok(self.inner.store.list_hosts()?)
    }

    pub fn storage_status(&self) -> Result<MobileStorageStatus, ClientError> {
        Ok(self.inner.store.storage_status()?)
    }

    pub fn export_profile_backup(
        &self,
        passphrase: &str,
    ) -> Result<ProfileBackupExportResult, ClientError> {
        Ok(self.inner.store.export_profile_backup(passphrase)?)
    }

    /// Decrypt and restore a `cliora-mobile-backup-v1` archive, cleanly disconnecting any
    /// pre-existing live sessions so connections re-establish under the restored identity.
    pub async fn import_profile_backup(
        &self,
        payload: &str,
        passphrase: &str,
    ) -> Result<ProfileBackupImportResult, ClientError> {
        // Validate & persist backup before tearing down existing live connections so an invalid
        // passphrase or corrupt archive never disrupts active sessions.
        let result = self
            .inner
            .store
            .import_profile_backup(payload, passphrase)?;

        let existing_slots: Vec<Arc<HostConnectionSlot>> = self
            .inner
            .slots
            .lock()
            .map(|mut map| map.drain().map(|(_, slot)| slot).collect())
            .unwrap_or_default();
        for slot in existing_slots {
            let _gate = slot.connect_gate.lock().await;
            slot.generation.fetch_add(1, Ordering::AcqRel);
            slot.stop_tasks();
        }

        if let Ok(mut reg) = self.inner.sync_registry.lock() {
            *reg = SyncRegistry::default();
        }
        self.inner.notifications.forget_all_hosts();

        if let Ok(mut map) = self.inner.slots.lock() {
            for host in &result.hosts.hosts {
                map.insert(
                    host.host_id.clone(),
                    Arc::new(HostConnectionSlot::from_summary(host)),
                );
            }
        }
        self.set_active_host_id(result.hosts.active_host_id.clone());

        if let Some(ref active_id) = result.hosts.active_host_id {
            let next_status = self.status_for_host(active_id);
            let _ = self
                .inner
                .event_tx
                .send(CompanionEvent::ConnectionStatusChanged(next_status));
            let _ = self.inner.event_tx.send(CompanionEvent::HostSwitched {
                host_id: active_id.clone(),
            });
        } else {
            let _ = self
                .inner
                .event_tx
                .send(CompanionEvent::ConnectionStatusChanged(ConnectionStatus {
                    reason: Some("no_paired_host".to_owned()),
                    ..ConnectionStatus::default()
                }));
        }

        Ok(result)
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
        let host_state = self.status_for_host(&target_id).state;
        let state = self
            .inner
            .sync_registry
            .lock()
            .expect("sync_registry poisoned")
            .session_connection_state(&target_id, session_id, host_state);
        Ok(state)
    }

    /// Pair with a desktop host using a scanned QR or pasted `cliora-pair://v2/...` URI,
    /// persisting the verified host profile and selecting it as active without disrupting
    /// other enabled hosts' concurrent connections.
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
        self.set_active_host_id(Some(host_summary.host_id.clone()));

        // Reset only the newly paired host's slot so re-pairing clears any prior revocation/session
        // without tearing down other enabled hosts.
        let slot = self.get_or_create_slot_for_summary(&host_summary);
        slot.revoked.store(false, Ordering::Release);
        disconnect_slot_inner(
            &self.inner,
            &slot,
            Some(&host_summary),
            Some("paired".to_owned()),
        )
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

    /// Switch the active desktop host WITHOUT disconnecting other enabled hosts in the pool.
    pub async fn select_host(
        &self,
        host_id: &str,
        auto_connect: bool,
    ) -> Result<ConnectionStatus, ClientError> {
        let host_summary = self.inner.store.set_active_host(host_id)?;
        self.set_active_host_id(Some(host_summary.host_id.clone()));
        let slot = self.get_or_create_slot_for_summary(&host_summary);
        slot.last_activity_at
            .store(unix_now_secs(), Ordering::Release);

        let _ = self.inner.event_tx.send(CompanionEvent::HostSwitched {
            host_id: host_summary.host_id.clone(),
        });

        if auto_connect && host_summary.enabled {
            let current = slot.status();
            if current.state == ConnectionState::Connected && slot.has_live_session() {
                return Ok(current);
            }
            match self.connect_host(Some(&host_summary.host_id)).await {
                Ok(status) => Ok(status),
                Err(ClientError::Transport(
                    TransportError::HostOffline { .. } | TransportError::Unreachable { .. },
                )) => Ok(self.status_for_host(&host_summary.host_id)),
                Err(err) => Err(err),
            }
        } else {
            Ok(slot.status())
        }
    }

    /// Remove a paired desktop host, disconnect its slot if active or background, and purge its
    /// isolated cursors & cache without affecting other paired hosts.
    pub async fn remove_host(&self, host_id: &str) -> Result<HostListResponse, ClientError> {
        let was_active = self.current_active_host_id().as_deref() == Some(host_id);
        if let Some(slot) = self.get_existing_slot(host_id) {
            disconnect_slot_inner(&self.inner, &slot, None, Some("host_removed".to_owned())).await;
        }
        if let Ok(mut slots) = self.inner.slots.lock() {
            slots.remove(host_id);
        }
        self.inner.store.remove_host(host_id)?;
        if let Ok(mut reg) = self.inner.sync_registry.lock() {
            reg.remove_host(host_id);
        }
        self.inner.notifications.forget_host(host_id);
        let hosts = self.inner.store.list_hosts()?;
        if was_active {
            self.set_active_host_id(hosts.active_host_id.clone());
            if let Some(next_id) = hosts.active_host_id.as_deref() {
                let next_status = self.status_for_host(next_id);
                let _ = self
                    .inner
                    .event_tx
                    .send(CompanionEvent::ConnectionStatusChanged(next_status));
                let _ = self.inner.event_tx.send(CompanionEvent::HostSwitched {
                    host_id: next_id.to_owned(),
                });
            } else {
                let _ = self
                    .inner
                    .event_tx
                    .send(CompanionEvent::ConnectionStatusChanged(
                        ConnectionStatus::default(),
                    ));
            }
        }
        Ok(hosts)
    }

    /// Validate, persist, and immediately trigger reconnection for updated host endpoints (R6).
    pub async fn update_host_endpoints(
        &self,
        host_id: &str,
        endpoints: Vec<EndpointCandidate>,
    ) -> Result<HostProfileSummary, ClientError> {
        let summary = self
            .inner
            .store
            .update_host_endpoints(host_id, endpoints)?;
        if summary.enabled {
            if let Some(host) = self.inner.store.get_host(host_id)? {
                let slot = self.get_or_create_slot_for_profile(&host);
                if !slot.revoked.load(Ordering::Acquire) {
                    let _ = self.connect_slot(&host).await;
                }
            }
        }
        Ok(summary)
    }

    /// Enable or disable a paired host, immediately disconnecting when disabled or connecting when enabled (R6).
    pub async fn set_host_enabled(
        &self,
        host_id: &str,
        enabled: bool,
    ) -> Result<HostProfileSummary, ClientError> {
        let summary = self.inner.store.set_host_enabled(host_id, enabled)?;
        if !enabled {
            let slot = self.get_or_create_slot_for_summary(&summary);
            disconnect_slot_inner(
                &self.inner,
                &slot,
                Some(&summary),
                Some("host_disabled".to_owned()),
            )
            .await;
        } else if let Some(host) = self.inner.store.get_host(host_id)? {
            let slot = self.get_or_create_slot_for_profile(&host);
            if !slot.has_live_session() && !slot.revoked.load(Ordering::Acquire) {
                let _ = self.connect_slot(&host).await;
            }
        }
        Ok(summary)
    }

    /// Concurrently connect up to `MAX_CONCURRENT_HOSTS` enabled hosts, prioritizing the active
    /// host first and isolating failures per host (R6).
    pub async fn connect_enabled_hosts(&self) -> Result<HashMap<String, ConnectionStatus>, ClientError> {
        let candidates = self.select_enabled_hosts_to_connect()?;
        let futs = candidates.into_iter().map(|host| async move {
            let slot = self.get_or_create_slot_for_profile(&host);
            if slot.has_live_session() || slot.revoked.load(Ordering::Acquire) {
                return;
            }
            let _ = self.connect_slot(&host).await;
        });
        let _ = join_all(futs).await;
        Ok(self.all_connection_statuses())
    }

    /// Connect to the specified (or active) desktop host with full route failover, E2EE handshake,
    /// and automatic `Subscribe` catch-up using that host's isolated cursors.
    ///
    /// Does not interrupt other concurrently connected hosts (unless the `MAX_CONCURRENT_HOSTS`
    /// pool limit requires evicting the least-recently-active background host).
    pub async fn connect_host(
        &self,
        host_id: Option<&str>,
    ) -> Result<ConnectionStatus, ClientError> {
        let host = self.resolve_stored_host(host_id)?;
        if self.current_active_host_id().is_none() {
            let _ = self.inner.store.set_active_host(&host.host_id)?;
            self.set_active_host_id(Some(host.host_id.clone()));
        }
        self.connect_slot(&host).await
    }

    async fn connect_slot(&self, host: &StoredHostProfile) -> Result<ConnectionStatus, ClientError> {
        let device_identity = self.inner.store.device_identity()?;
        let slot = self.get_or_create_slot_for_profile(host);
        let prev_last_response_at = slot.status().last_response_at;

        let generation = {
            let _gate = slot.connect_gate.lock().await;
            slot.stop_tasks();
            slot.revoked.store(false, Ordering::Release);
            slot.last_activity_at
                .store(unix_now_secs(), Ordering::Release);
            let generation = slot.generation.fetch_add(1, Ordering::AcqRel) + 1;

            set_slot_status_inner(
                &self.inner,
                &slot,
                ConnectionStatus {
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
                    last_response_at: prev_last_response_at,
                    retry_at: None,
                    route_attempts: Vec::new(),
                },
            );
            generation
        };

        // Perform network dialing & E2EE handshake without holding `slot.connect_gate` or
        // `pool_gate` so slow/offline hosts never block disconnects or evict healthy siblings.
        let sticky_url = slot.sticky_url();
        let allow_waiting = self.inner.config.auto_reconnect && host.enabled;
        match connect_and_handshake_with_options(
            host,
            &device_identity,
            unix_now_secs(),
            &self.inner.config.transport,
            sticky_url.as_deref(),
            allow_waiting,
        )
        .await
        {
            Ok(ConnectOutcome::Established(established)) => {
                if let Some(stale) = commit_established_session_inner(
                    &self.inner,
                    &slot,
                    host,
                    generation,
                    established,
                )
                .await
                {
                    stale.transport.close().await;
                    return Ok(slot.status());
                }
                if run_subscribe_catchup_inner(&self.inner, &slot, generation)
                    .await
                    .is_err()
                {
                    tokio::task::yield_now().await;
                    let _sync_gate = slot.connect_gate.lock().await;
                }
                Ok(slot.status())
            }
            Ok(ConnectOutcome::WaitingRoom {
                transport,
                reason,
                attempts,
            }) => {
                let _gate = slot.connect_gate.lock().await;
                if slot.generation.load(Ordering::Acquire) != generation {
                    transport.close().await;
                    return Ok(slot.status());
                }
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
                    last_response_at: prev_last_response_at,
                    retry_at: None,
                    route_attempts: attempts.clone(),
                };
                set_slot_status_inner(&self.inner, &slot, status);
                spawn_relay_waiting_room(
                    Arc::clone(&self.inner),
                    Arc::clone(&slot),
                    generation,
                    transport,
                    Some(reason.clone()),
                    false,
                );
                Err(ClientError::Transport(TransportError::HostOffline {
                    reason,
                    attempts,
                }))
            }
            Err(err) => {
                let _gate = slot.connect_gate.lock().await;
                if slot.generation.load(Ordering::Acquire) != generation {
                    return Ok(slot.status());
                }
                match err {
                    TransportError::HostOffline { reason, attempts } => {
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
                            last_response_at: prev_last_response_at,
                            retry_at: (self.inner.config.auto_reconnect && host.enabled).then(
                                || {
                                    unix_now_secs()
                                        + self.inner.config.reconnect_initial_backoff.as_secs()
                                },
                            ),
                            route_attempts: attempts.clone(),
                        };
                        set_slot_status_inner(&self.inner, &slot, status);
                        if self.inner.config.auto_reconnect && host.enabled {
                            spawn_reconnect_loop(
                                Arc::clone(&self.inner),
                                Arc::clone(&slot),
                                generation,
                                Some(reason.clone()),
                            );
                        }
                        Err(ClientError::Transport(TransportError::HostOffline {
                            reason,
                            attempts,
                        }))
                    }
                    TransportError::Unreachable { message, attempts } => {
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
                            last_response_at: prev_last_response_at,
                            retry_at: (self.inner.config.auto_reconnect && host.enabled).then(
                                || {
                                    unix_now_secs()
                                        + self.inner.config.reconnect_initial_backoff.as_secs()
                                },
                            ),
                            route_attempts: attempts.clone(),
                        };
                        set_slot_status_inner(&self.inner, &slot, status);
                        if self.inner.config.auto_reconnect && host.enabled {
                            spawn_reconnect_loop(
                                Arc::clone(&self.inner),
                                Arc::clone(&slot),
                                generation,
                                None,
                            );
                        }
                        Err(ClientError::Transport(TransportError::Unreachable {
                            message,
                            attempts,
                        }))
                    }
                    TransportError::ProtocolVersionMismatch(msg) => {
                        set_slot_status_inner(
                            &self.inner,
                            &slot,
                            ConnectionStatus {
                                host_id: Some(host.host_id.clone()),
                                host_name: Some(host.host_name.clone()),
                                state: ConnectionState::HostOffline,
                                permission: Some(host.permission),
                                allow_persistent_rules: host.allow_persistent_rules,
                                reason: Some(format!("protocol_version_mismatch: {msg}")),
                                last_connected_at: host.last_connected_at,
                                ..ConnectionStatus::default()
                            },
                        );
                        Err(ClientError::Transport(
                            TransportError::ProtocolVersionMismatch(msg),
                        ))
                    }
                    TransportError::DeviceRevoked(msg) => {
                        slot.revoked.store(true, Ordering::Release);
                        set_slot_status_inner(
                            &self.inner,
                            &slot,
                            ConnectionStatus {
                                host_id: Some(host.host_id.clone()),
                                host_name: Some(host.host_name.clone()),
                                state: ConnectionState::HostOffline,
                                permission: Some(host.permission),
                                allow_persistent_rules: false,
                                reason: Some(format!("device_revoked: {msg}")),
                                last_connected_at: host.last_connected_at,
                                ..ConnectionStatus::default()
                            },
                        );
                        Err(ClientError::Transport(TransportError::DeviceRevoked(msg)))
                    }
                    other => {
                        set_slot_status_inner(
                            &self.inner,
                            &slot,
                            ConnectionStatus {
                                host_id: Some(host.host_id.clone()),
                                host_name: Some(host.host_name.clone()),
                                state: ConnectionState::HostOffline,
                                permission: Some(host.permission),
                                allow_persistent_rules: host.allow_persistent_rules,
                                reason: Some(other.to_string()),
                                last_connected_at: host.last_connected_at,
                                ..ConnectionStatus::default()
                            },
                        );
                        Err(ClientError::Transport(other))
                    }
                }
            }
        }
    }

    /// Cleanly disconnect the active desktop session and stop its background reconnect loop.
    pub async fn disconnect(&self) -> ConnectionStatus {
        self.disconnect_host(None).await
    }

    /// Cleanly disconnect the specified (or active) host without interrupting other hosts.
    pub async fn disconnect_host(&self, host_id: Option<&str>) -> ConnectionStatus {
        let target_id = match self.resolve_host_id(host_id) {
            Ok(id) => id,
            Err(_) => return ConnectionStatus::default(),
        };
        let host_summary = self
            .inner
            .store
            .get_host(&target_id)
            .ok()
            .flatten()
            .map(|h| h.to_summary());
        let slot = match host_summary.as_ref() {
            Some(summary) => self.get_or_create_slot_for_summary(summary),
            None => self.get_or_create_empty_slot(&target_id),
        };
        disconnect_slot_inner(
            &self.inner,
            &slot,
            host_summary.as_ref(),
            Some("disconnected".to_owned()),
        )
        .await;
        slot.status()
    }

    /// Cleanly disconnect all hosts in the connection pool.
    pub async fn disconnect_all(&self) {
        let slots: Vec<Arc<HostConnectionSlot>> = self
            .inner
            .slots
            .lock()
            .map(|m| m.values().cloned().collect())
            .unwrap_or_default();
        let futs = slots.into_iter().map(|slot| async move {
            let summary = self
                .inner
                .store
                .get_host(&slot.host_id)
                .ok()
                .flatten()
                .map(|h| h.to_summary());
            disconnect_slot_inner(
                &self.inner,
                &slot,
                summary.as_ref(),
                Some("disconnected".to_owned()),
            )
            .await;
        });
        let _ = join_all(futs).await;
    }

    /// Trigger immediate foreground liveness check (2s Ping probe on live sessions) and
    /// Happy Eyeballs reconnection on dead or disconnected enabled hosts (R5).
    /// Also initiates a non-disruptive background Relay -> LAN upgrade when connected via Relay.
    pub async fn notify_foreground(&self) -> Result<ConnectionStatus, ClientError> {
        let candidates = self.select_enabled_hosts_to_connect()?;
        if candidates.is_empty() {
            return Ok(self.status());
        }
        let futs = candidates.into_iter().map(|host| async move {
            let slot = self.get_or_create_slot_for_profile(&host);
            if slot.revoked.load(Ordering::Acquire) {
                return;
            }
            let live_probe = slot
                .live
                .lock()
                .ok()
                .and_then(|g| g.as_ref().map(|h| (h.probe_tx.clone(), h.transport_kind, h.generation)));
            if let Some((probe_tx, transport_kind, live_gen)) = live_probe {
                let (reply_tx, reply_rx) = oneshot::channel();
                let alive = if probe_tx.send(reply_tx).await.is_ok() {
                    matches!(
                        tokio::time::timeout(FOREGROUND_LIVENESS_TIMEOUT, reply_rx).await,
                        Ok(Ok(true))
                    )
                } else {
                    false
                };
                if alive {
                    if transport_kind == TransportKind::Relay {
                        let up_inner = Arc::clone(&self.inner);
                        let up_slot = Arc::clone(&slot);
                        let up_host = host.clone();
                        tokio::spawn(async move {
                            try_upgrade_relay_to_direct(up_inner, up_slot, up_host, live_gen).await;
                        });
                    }
                    return;
                }
                // Zombie connection detected after foreground wake: immediately tear down and reconnect.
            }
            let _ = self.connect_slot(&host).await;
        });
        let _ = join_all(futs).await;
        Ok(self.status())
    }

    /// Send an encrypted typed `RpcRequest` to the active desktop host and await its response.
    pub async fn send_rpc(&self, request: RpcRequest) -> Result<RpcResponse, ClientError> {
        self.send_rpc_for_host(None, request).await
    }

    /// Send an encrypted typed `RpcRequest` to the specified (or active) desktop host and await its
    /// authenticated `RpcResponse` (updating local catch-up cursors & overview cache automatically).
    pub async fn send_rpc_for_host(
        &self,
        host_id: Option<&str>,
        request: RpcRequest,
    ) -> Result<RpcResponse, ClientError> {
        let target_id = self.resolve_host_id(host_id)?;
        let slot = self
            .get_existing_slot(&target_id)
            .ok_or(ClientError::NotConnected(ConnectionState::HostOffline))?;

        let rpc_tx = {
            let guard = slot.live.lock().expect("slot live mutex poisoned");
            let Some(handle) = guard.as_ref() else {
                return Err(ClientError::NotConnected(slot.status().state));
            };
            handle.rpc_tx.clone()
        };

        let target_session_id = extract_request_session_id(&request);
        let is_acp_close = matches!(&request, RpcRequest::AcpClose { .. });
        if let RpcRequest::SetFocusSession { ref session_id } = request {
            if let Ok(mut reg) = self.inner.sync_registry.lock() {
                reg.host_mut(&target_id)
                    .set_focused_session(session_id.clone());
            }
            self.inner.notifications.handle_focus_reported(&target_id);
        }
        let (reply_tx, reply_rx) = oneshot::channel();
        rpc_tx
            .send(PendingRpcCall { request, reply_tx })
            .await
            .map_err(|_| ClientError::NotConnected(slot.status().state))?;

        let rpc_result = tokio::time::timeout(self.inner.config.rpc_timeout, reply_rx)
            .await
            .map_err(|_| ClientError::RpcTimeout)?
            .map_err(|_| ClientError::NotConnected(slot.status().state))?;

        match rpc_result {
            Ok(response) => {
                apply_rpc_response_side_effects(&self.inner, &slot, &target_id, &response);
                if is_acp_close && matches!(&response, RpcResponse::ActionAck(_)) {
                    if let Some(session_id) = target_session_id {
                        let info = self
                            .inner
                            .sync_registry
                            .lock()
                            .expect("sync_registry poisoned")
                            .host_mut(&target_id)
                            .mark_session_ended(
                                &session_id,
                                "acp_closed".to_owned(),
                                None,
                                unix_now_secs(),
                            );
                        let _ = self.inner.event_tx.send(CompanionEvent::SessionEnded {
                            host_id: target_id,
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
                            .host_mut(&target_id)
                            .mark_session_ended(
                                &session_id,
                                error.message.clone(),
                                None,
                                unix_now_secs(),
                            );
                        let _ = self.inner.event_tx.send(CompanionEvent::SessionEnded {
                            host_id: target_id,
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
        let is_connected_to_target =
            self.status_for_host(&target_id).state == ConnectionState::Connected;

        if !prefer_cache && is_connected_to_target {
            if let Ok(RpcResponse::OverviewSnapshot(snapshot)) = self
                .send_rpc_for_host(Some(&target_id), RpcRequest::OverviewSnapshot)
                .await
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

    pub fn set_notification_context(&self, context: crate::notifications::LocalNotificationContext) {
        self.inner.notifications.set_context(context);
    }

    /// Dispatch a desensitized manual local notification through the registered hook.
    pub fn dispatch_local_notification(
        &self,
        title: &str,
        body: &str,
        kind: Option<&str>,
        session_id: Option<String>,
        session_kind: Option<&str>,
        host_id: Option<&str>,
    ) -> bool {
        let resolved_host_id = host_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| self.current_active_host_id())
            .unwrap_or_else(|| "local".to_owned());
        let host_name = self
            .get_existing_slot(&resolved_host_id)
            .and_then(|s| s.status().host_name)
            .or_else(|| {
                self.inner
                    .store
                    .get_host(&resolved_host_id)
                    .ok()
                    .flatten()
                    .map(|h| h.host_name)
            })
            .unwrap_or_else(|| "Cliora Desktop".to_owned());

        self.inner.notifications.dispatch_manual(
            &resolved_host_id,
            &host_name,
            kind.unwrap_or("info"),
            title,
            body,
            session_id,
            session_kind,
        )
    }

    fn current_active_host_id(&self) -> Option<String> {
        let cached = self
            .inner
            .active_host_id
            .lock()
            .ok()
            .and_then(|id| id.clone());
        if cached.is_some() {
            return cached;
        }
        let from_store = self.inner.store.active_host_id().ok().flatten();
        if let Some(ref id) = from_store {
            self.set_active_host_id(Some(id.clone()));
        }
        from_store
    }

    fn set_active_host_id(&self, next: Option<String>) {
        if let Ok(mut guard) = self.inner.active_host_id.lock() {
            *guard = next;
        }
    }

    fn get_existing_slot(&self, host_id: &str) -> Option<Arc<HostConnectionSlot>> {
        self.inner
            .slots
            .lock()
            .ok()
            .and_then(|slots| slots.get(host_id).cloned())
    }

    fn get_or_create_slot_for_profile(
        &self,
        profile: &StoredHostProfile,
    ) -> Arc<HostConnectionSlot> {
        let mut slots = self.inner.slots.lock().expect("slots mutex poisoned");
        slots
            .entry(profile.host_id.clone())
            .or_insert_with(|| Arc::new(HostConnectionSlot::from_profile(profile)))
            .clone()
    }

    fn get_or_create_slot_for_summary(
        &self,
        summary: &HostProfileSummary,
    ) -> Arc<HostConnectionSlot> {
        let mut slots = self.inner.slots.lock().expect("slots mutex poisoned");
        slots
            .entry(summary.host_id.clone())
            .or_insert_with(|| Arc::new(HostConnectionSlot::from_summary(summary)))
            .clone()
    }

    fn get_or_create_empty_slot(&self, host_id: &str) -> Arc<HostConnectionSlot> {
        let mut slots = self.inner.slots.lock().expect("slots mutex poisoned");
        slots
            .entry(host_id.to_owned())
            .or_insert_with(|| Arc::new(HostConnectionSlot::empty_for(host_id.to_owned())))
            .clone()
    }

    fn select_enabled_hosts_to_connect(&self) -> Result<Vec<StoredHostProfile>, ClientError> {
        let list = self.inner.store.list_hosts()?;
        let active_id = self.current_active_host_id().or(list.active_host_id);
        let mut enabled_summaries: Vec<HostProfileSummary> =
            list.hosts.into_iter().filter(|h| h.enabled).collect();
        enabled_summaries.sort_by(|a, b| {
            let a_active = active_id.as_deref() == Some(a.host_id.as_str());
            let b_active = active_id.as_deref() == Some(b.host_id.as_str());
            b_active
                .cmp(&a_active)
                .then_with(|| {
                    b.last_connected_at
                        .unwrap_or(b.paired_at)
                        .cmp(&a.last_connected_at.unwrap_or(a.paired_at))
                })
                .then_with(|| a.host_id.cmp(&b.host_id))
        });

        let mut profiles = Vec::new();
        for summary in enabled_summaries.into_iter().take(MAX_CONCURRENT_HOSTS) {
            if let Some(profile) = self.inner.store.get_host(&summary.host_id)? {
                profiles.push(profile);
            }
        }
        Ok(profiles)
    }

    fn resolve_host_id(&self, host_id: Option<&str>) -> Result<String, ClientError> {
        if let Some(id) = host_id.filter(|s| !s.trim().is_empty()) {
            return Ok(id.to_owned());
        }
        self.current_active_host_id()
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
}

fn set_slot_status_inner(
    inner: &Arc<ManagerInner>,
    slot: &HostConnectionSlot,
    status: ConnectionStatus,
) {
    if let Ok(mut guard) = slot.status.lock() {
        *guard = status.clone();
    }
    let _ = inner
        .event_tx
        .send(CompanionEvent::ConnectionStatusChanged(status));
}

async fn disconnect_slot_inner(
    inner: &Arc<ManagerInner>,
    slot: &Arc<HostConnectionSlot>,
    host_summary: Option<&HostProfileSummary>,
    reason: Option<String>,
) {
    let _gate = slot.connect_gate.lock().await;
    slot.generation.fetch_add(1, Ordering::AcqRel);
    slot.stop_tasks();

    let status = match host_summary {
        Some(host) => offline_status_for_summary(host, reason),
        None => ConnectionStatus {
            host_id: Some(slot.host_id.clone()),
            reason,
            ..ConnectionStatus::default()
        },
    };
    set_slot_status_inner(inner, slot, status);
}

async fn enforce_concurrent_host_limit_inner(inner: &Arc<ManagerInner>, protected_host_id: &str) {
    let active_host_id = inner.active_host_id.lock().ok().and_then(|g| g.clone());
    let mut other_live: Vec<(u64, bool, Arc<HostConnectionSlot>)> = {
        let Ok(slots) = inner.slots.lock() else {
            return;
        };
        slots
            .values()
            .filter(|slot| slot.host_id != protected_host_id && slot.has_live_session())
            .map(|slot| {
                let is_active = active_host_id.as_deref() == Some(slot.host_id.as_str());
                (
                    slot.last_activity_at.load(Ordering::Acquire),
                    is_active,
                    Arc::clone(slot),
                )
            })
            .collect()
    };

    if other_live.len() < MAX_CONCURRENT_HOSTS {
        return;
    }

    // Evict least-recently-active non-active background hosts first so total stays <= MAX_CONCURRENT_HOSTS.
    other_live.sort_by(|a, b| {
        a.1.cmp(&b.1)
            .then_with(|| a.0.cmp(&b.0))
            .then_with(|| a.2.host_id.cmp(&b.2.host_id))
    });
    let need_to_evict = other_live.len() + 1 - MAX_CONCURRENT_HOSTS;
    for (_, _, victim) in other_live.into_iter().take(need_to_evict) {
        let summary = inner
            .store
            .get_host(&victim.host_id)
            .ok()
            .flatten()
            .map(|h| h.to_summary());
        disconnect_slot_inner(
            inner,
            &victim,
            summary.as_ref(),
            Some("concurrency_limit_evicted".to_owned()),
        )
        .await;
    }
}

/// Atomically serialize generation validation, bounded pool eviction, and live session
/// installation under `pool_gate` -> `slot.connect_gate` so:
/// - dialing/enabling an offline host never evicts healthy siblings before handshake succeeds, and
/// - concurrent connects/reconnects can never exceed `MAX_CONCURRENT_HOSTS`.
///
/// Returns `Some(established)` if `slot` became stale or revoked while handshaking so the caller
/// can close the transport outside all locks.
async fn commit_established_session_inner(
    inner: &Arc<ManagerInner>,
    slot: &Arc<HostConnectionSlot>,
    host: &StoredHostProfile,
    generation: u64,
    established: EstablishedSession,
) -> Option<EstablishedSession> {
    let _pool_guard = inner.pool_gate.lock().await;
    let _slot_guard = slot.connect_gate.lock().await;
    if slot.generation.load(Ordering::Acquire) != generation
        || slot.revoked.load(Ordering::Acquire)
    {
        return Some(established);
    }
    enforce_concurrent_host_limit_inner(inner, &host.host_id).await;
    let _ = install_established_session_inner(inner, slot, host, generation, established);
    None
}

fn install_established_session_inner(
    inner: &Arc<ManagerInner>,
    slot: &Arc<HostConnectionSlot>,
    host: &StoredHostProfile,
    generation: u64,
    established: EstablishedSession,
) -> ConnectionStatus {
    let now = unix_now_secs();
    let active_transport = established.transport.kind();
    let active_endpoint = established.transport.endpoint_url().to_owned();
    let outcome = established.outcome.clone();

    slot.revoked.store(false, Ordering::Release);
    slot.last_activity_at.store(now, Ordering::Release);
    slot.set_sticky_url(active_endpoint.clone());

    let _ = inner
        .store
        .touch_host_connected(&host.host_id, active_transport, now);
    let _ = inner.store.update_host_policy(
        &host.host_id,
        outcome.permission,
        outcome.allow_persistent_rules,
    );

    let (rpc_tx, rpc_rx) = mpsc::channel::<PendingRpcCall>(RPC_CHANNEL_CAPACITY);
    let (probe_tx, probe_rx) = mpsc::channel::<oneshot::Sender<bool>>(8);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let task_inner = Arc::clone(inner);
    let task_slot = Arc::clone(slot);
    let task_host_id = host.host_id.clone();
    let task_host_name = host.host_name.clone();
    let task = tokio::spawn(async move {
        run_encrypted_session_loop(
            task_inner,
            task_slot,
            task_host_id,
            task_host_name,
            generation,
            established.transport,
            established.cipher,
            rpc_rx,
            probe_rx,
            shutdown_rx,
        )
        .await;
    });

    if let Ok(mut live) = slot.live.lock() {
        if let Some(mut prev) = live.take() {
            prev.stop_nonblocking();
        }
        *live = Some(LiveSessionHandle {
            generation,
            host_id: host.host_id.clone(),
            transport_kind: active_transport,
            rpc_tx,
            probe_tx,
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
        last_response_at: Some(now),
        retry_at: None,
        route_attempts: established.attempts,
    };
    set_slot_status_inner(inner, slot, status.clone());
    status
}

async fn run_subscribe_catchup_inner(
    inner: &Arc<ManagerInner>,
    slot: &Arc<HostConnectionSlot>,
    generation: u64,
) -> Result<(), ClientError> {
    let host_id = slot.host_id.as_str();
    let sub_req = inner
        .sync_registry
        .lock()
        .expect("sync_registry poisoned")
        .host_mut(host_id)
        .build_subscribe_request();

    let rpc_tx = {
        let guard = slot.live.lock().expect("slot live mutex poisoned");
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
            if inner.notifications.handle_subscribed(host_id) {
                check_completions(inner, host_id, CompletionCheck::Now);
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
    slot: Arc<HostConnectionSlot>,
    host_id: String,
    host_name: String,
    generation: u64,
    transport: LogicalTransport,
    cipher: mobile_protocol::SessionCipher,
    mut rpc_rx: mpsc::Receiver<PendingRpcCall>,
    mut probe_rx: mpsc::Receiver<oneshot::Sender<bool>>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let (transport_kind, endpoint_url, outbound_tx, mut inbound_rx, guard) = transport.split();
    let (mut send_cipher, mut recv_cipher) = cipher.split();

    let mut next_rpc_id: u64 = 1;
    let mut pending: HashMap<u64, oneshot::Sender<Result<RpcResponse, RpcErrorPayload>>> =
        HashMap::new();
    let mut pending_probes: Vec<oneshot::Sender<bool>> = Vec::new();

    let mut heartbeat = tokio::time::interval(inner.config.heartbeat_interval);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    heartbeat.tick().await; // consume immediate tick
    let mut lan_upgrade_timer = tokio::time::interval(RELAY_UPGRADE_CHECK_INTERVAL);
    lan_upgrade_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    lan_upgrade_timer.tick().await;
    // Match the web companion. Only authenticated desktop traffic counts,
    // since the relay can still be responding after the desktop goes silent.
    let mut unanswered_pings = 0u8;
    let mut last_response_at = unix_now_secs();
    let mut last_emitted_response_at = last_response_at;

    let mut host_offline_reason: Option<String> = None;
    let mut host_preempted = false;
    let mut relay_still_open_for_waiting = false;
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
            _ = lan_upgrade_timer.tick(), if transport_kind == TransportKind::Relay => {
                if let Ok(Some(host_profile)) = inner.store.get_host(&host_id) {
                    if host_profile.enabled {
                        let up_inner = Arc::clone(&inner);
                        let up_slot = Arc::clone(&slot);
                        tokio::spawn(async move {
                            try_upgrade_relay_to_direct(up_inner, up_slot, host_profile, generation)
                                .await;
                        });
                    }
                }
            }
            maybe_probe = probe_rx.recv() => {
                if let Some(reply_tx) = maybe_probe {
                    let wire = WireMessage::Ping { timestamp: unix_now_secs() };
                    match send_cipher.encrypt_json(&wire) {
                        Ok(frame) => {
                            if outbound_tx.send(frame).await.is_err() {
                                let _ = reply_tx.send(false);
                                close_reason = Some("foreground probe write failed".to_owned());
                                break;
                            }
                            pending_probes.push(reply_tx);
                        }
                        Err(err) => {
                            let _ = reply_tx.send(false);
                            close_reason = Some(err.to_string());
                            break;
                        }
                    }
                }
            }
            _ = heartbeat.tick() => {
                if unanswered_pings >= 2 {
                    close_reason = Some("heartbeat timeout".to_owned());
                    break;
                }
                let wire = WireMessage::Ping { timestamp: unix_now_secs() };
                match send_cipher.encrypt_json(&wire) {
                    Ok(frame) => {
                        if outbound_tx.send(frame).await.is_err() {
                            close_reason = Some("heartbeat write failed".to_owned());
                            break;
                        }
                        unanswered_pings += 1;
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
                        unanswered_pings = 0;
                        let now = unix_now_secs();
                        last_response_at = now;
                        slot.last_activity_at.store(now, Ordering::Release);
                        let should_emit = now.saturating_sub(last_emitted_response_at) >= 5;
                        if let Ok(mut status) = slot.status.lock() {
                            if status.state == ConnectionState::Connected {
                                status.last_response_at = Some(now);
                                status.retry_at = None;
                                if should_emit {
                                    last_emitted_response_at = now;
                                    let _ = inner.event_tx.send(
                                        CompanionEvent::ConnectionStatusChanged(status.clone()),
                                    );
                                }
                            }
                        }
                        for probe in pending_probes.drain(..) {
                            let _ = probe.send(true);
                        }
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
                                    &slot,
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
                        relay_still_open_for_waiting = transport_kind == TransportKind::Relay;
                        break;
                    }
                    TransportFrame::HostOnline => {
                        if transport_kind == TransportKind::Relay {
                            // Atomic host preemption (R5): mobile-relay replaced a stale host slot
                            // with a newer host epoch without sending `HostOffline`. Exit the
                            // superseded encrypted session while keeping the open relay socket so
                            // we immediately re-handshake on it.
                            host_preempted = true;
                            break;
                        }
                    }
                    TransportFrame::Closed(reason) => {
                        close_reason = reason;
                        break;
                    }
                }
            }
        }
    }

    for probe in pending_probes.drain(..) {
        let _ = probe.send(false);
    }

    // Drain any already-queued inbound frames (e.g. `HostShuttingDown` or relay `HostOffline`)
    // that arrived before an outbound write failed and broke out of the select loop.
    // Never drain under the old cipher when exiting for atomic host preemption (`HostOnline`).
    if !manual_shutdown && host_offline_reason.is_none() && !host_preempted {
        while let Ok(frame) = inbound_rx.try_recv() {
            match frame {
                TransportFrame::Payload(bytes) => {
                    let Ok(wire) = recv_cipher.decrypt_json::<WireMessage>(&bytes) else {
                        break;
                    };
                    match wire {
                        WireMessage::Event { seq, event } => {
                            handle_live_remote_event(
                                &inner, &slot, &host_id, &host_name, seq, &event,
                            );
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
    // `slot.connect_gate` so concurrent `send_rpc` / `Subscribe` calls never stall on teardown.
    rpc_rx.close();
    let fail_code = if device_revoked {
        ErrorCode::DeviceRevoked
    } else if host_offline_reason.is_some() || host_preempted {
        ErrorCode::HostOffline
    } else {
        ErrorCode::InternalError
    };
    let fail_msg = if host_preempted {
        "desktop host reconnected; re-handshaking session".to_owned()
    } else {
        host_offline_reason
            .clone()
            .or_else(|| close_reason.clone())
            .unwrap_or_else(|| "connection closed".to_owned())
    };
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
    // under per-host `slot.connect_gate` so a stale session can never race against `disconnect`
    // or another reconnect for THIS host, while never blocking other hosts.
    let _gate = slot.connect_gate.lock().await;

    // Remove this live handle ONLY if it still matches our generation.
    if let Ok(mut live) = slot.live.lock() {
        if live
            .as_ref()
            .is_some_and(|handle| handle.generation == generation)
        {
            *live = None;
        }
    }

    if manual_shutdown || slot.generation.load(Ordering::Acquire) != generation {
        return;
    }

    if device_revoked {
        slot.revoked.store(true, Ordering::Release);
    }

    let prev = slot.status();
    let host_enabled = inner
        .store
        .get_host(&host_id)
        .ok()
        .flatten()
        .is_some_and(|h| h.enabled);

    let retry_at = (inner.config.auto_reconnect
        && host_enabled
        && !device_revoked
        && !relay_still_open_for_waiting
        && !host_preempted)
        .then(|| unix_now_secs() + inner.config.reconnect_initial_backoff.as_secs());
    if host_preempted && !device_revoked {
        set_slot_status_inner(
            &inner,
            &slot,
            ConnectionStatus {
                host_id: Some(host_id.clone()),
                host_name: Some(host_name.clone()),
                state: ConnectionState::Reconnecting,
                active_transport: None,
                active_endpoint: None,
                permission: prev.permission,
                allow_persistent_rules: prev.allow_persistent_rules,
                session_binding_id: None,
                reason: Some("host_reconnected".to_owned()),
                attempt_count: 1,
                last_connected_at: prev.last_connected_at,
                last_response_at: Some(last_response_at),
                retry_at: None,
                route_attempts: Vec::new(),
            },
        );
        if host_enabled {
            let resume_transport = LogicalTransport::from_split(
                transport_kind,
                endpoint_url,
                outbound_tx,
                inbound_rx,
                guard,
            );
            spawn_relay_waiting_room(
                Arc::clone(&inner),
                Arc::clone(&slot),
                generation,
                resume_transport,
                None,
                true,
            );
        }
    } else if let Some(offline_reason) = host_offline_reason {
        set_slot_status_inner(
            &inner,
            &slot,
            ConnectionStatus {
                host_id: Some(host_id.clone()),
                host_name: Some(host_name.clone()),
                state: ConnectionState::HostOffline,
                active_transport: None,
                active_endpoint: None,
                permission: prev.permission,
                allow_persistent_rules: if device_revoked {
                    false
                } else {
                    prev.allow_persistent_rules
                },
                session_binding_id: None,
                reason: Some(offline_reason.clone()),
                attempt_count: 0,
                last_connected_at: prev.last_connected_at,
                last_response_at: Some(last_response_at),
                retry_at,
                route_attempts: Vec::new(),
            },
        );
        if inner.config.auto_reconnect && host_enabled && !device_revoked {
            if relay_still_open_for_waiting {
                let waiting_transport = LogicalTransport::from_split(
                    transport_kind,
                    endpoint_url,
                    outbound_tx,
                    inbound_rx,
                    guard,
                );
                spawn_relay_waiting_room(
                    Arc::clone(&inner),
                    Arc::clone(&slot),
                    generation,
                    waiting_transport,
                    Some(offline_reason),
                    false,
                );
            } else {
                spawn_reconnect_loop(
                    Arc::clone(&inner),
                    Arc::clone(&slot),
                    generation,
                    Some(offline_reason),
                );
            }
        }
    } else {
        set_slot_status_inner(
            &inner,
            &slot,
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
                last_response_at: Some(last_response_at),
                retry_at,
                route_attempts: Vec::new(),
            },
        );
        if inner.config.auto_reconnect && host_enabled {
            spawn_reconnect_loop(Arc::clone(&inner), Arc::clone(&slot), generation, None);
        }
    }
}

/// Background non-disruptive upgrade from Relay to direct LAN/Tailscale (R5).
async fn try_upgrade_relay_to_direct(
    inner: Arc<ManagerInner>,
    slot: Arc<HostConnectionSlot>,
    host: StoredHostProfile,
    expected_generation: u64,
) {
    if slot.generation.load(Ordering::Acquire) != expected_generation
        || slot.revoked.load(Ordering::Acquire)
    {
        return;
    }
    let Ok(device_identity) = inner.store.device_identity() else {
        return;
    };
    let Some(established) = probe_direct_upgrade(
        &host,
        &device_identity,
        unix_now_secs(),
        &inner.config.transport,
    )
    .await
    else {
        return;
    };

    // Atomically advance generation and swap to the newly established direct LAN session
    // only if the slot is still on the exact Relay generation we probed for.
    let next_gen = {
        let _pool_guard = inner.pool_gate.lock().await;
        let _slot_guard = slot.connect_gate.lock().await;
        if slot.generation.load(Ordering::Acquire) != expected_generation
            || slot.revoked.load(Ordering::Acquire)
        {
            drop(_slot_guard);
            drop(_pool_guard);
            established.transport.close().await;
            return;
        }
        let next_gen = slot.generation.fetch_add(1, Ordering::AcqRel) + 1;
        install_established_session_inner(&inner, &slot, &host, next_gen, established);
        next_gen
    };
    let _ = run_subscribe_catchup_inner(&inner, &slot, next_gen).await;
}

/// Stay registered in the stateless Relay waiting room on `host_offline` (or immediately
/// re-handshake on atomic host preemption when `immediate_host_online` is `true`) and perform an
/// instant E2EE handshake the moment `RelayFrame::HostOnline` arrives (zero polling storm, R5).
fn spawn_relay_waiting_room(
    inner: Arc<ManagerInner>,
    slot: Arc<HostConnectionSlot>,
    generation: u64,
    mut transport: LogicalTransport,
    mut offline_reason: Option<String>,
    mut immediate_host_online: bool,
) {
    let task_inner = Arc::clone(&inner);
    let task_slot = Arc::clone(&slot);
    let task = tokio::spawn(async move {
        loop {
            if task_slot.generation.load(Ordering::Acquire) != generation
                || task_slot.revoked.load(Ordering::Acquire)
            {
                transport.close().await;
                return;
            }
            let trigger_handshake = if immediate_host_online {
                immediate_host_online = false;
                true
            } else {
                let Some(frame) = transport.recv().await else {
                    break;
                };
                match frame {
                    TransportFrame::HostOnline => true,
                    TransportFrame::HostOffline(reason) => {
                        offline_reason = Some(reason);
                        false
                    }
                    TransportFrame::Payload(_) => {
                        // Ignore stale frames while waiting for HostOnline.
                        false
                    }
                    TransportFrame::Closed(_) => {
                        break;
                    }
                }
            };

            if !trigger_handshake {
                continue;
            }

            if task_slot.generation.load(Ordering::Acquire) != generation
                || task_slot.revoked.load(Ordering::Acquire)
            {
                transport.close().await;
                return;
            }
            let Ok(Some(host)) = task_inner.store.get_host(&task_slot.host_id) else {
                transport.close().await;
                return;
            };
            if !host.enabled {
                transport.close().await;
                return;
            }
            let Ok(device_identity) = task_inner.store.device_identity() else {
                transport.close().await;
                return;
            };
            let Ok(host_pub) = host.public_identity() else {
                transport.close().await;
                return;
            };
            match handshake_existing_transport(
                &mut transport,
                &device_identity,
                &host_pub,
                unix_now_secs(),
                task_inner.config.transport.handshake_timeout,
            )
            .await
            {
                Ok((cipher, outcome)) => {
                    let attempt = RouteAttemptSummary {
                        kind: transport.kind(),
                        url: transport.endpoint_url().to_owned(),
                        outcome: "connected".to_owned(),
                        detail: None,
                    };
                    let established = EstablishedSession {
                        transport,
                        cipher,
                        outcome,
                        attempts: vec![attempt],
                    };
                    if let Some(stale) = commit_established_session_inner(
                        &task_inner,
                        &task_slot,
                        &host,
                        generation,
                        established,
                    )
                    .await
                    {
                        stale.transport.close().await;
                        return;
                    }
                    let _ = run_subscribe_catchup_inner(&task_inner, &task_slot, generation).await;
                    return;
                }
                Err(TransportError::HostOffline { reason, .. }) => {
                    // Host bounced offline mid-handshake; update status and stay in waiting room
                    // when auto-reconnect is enabled.
                    offline_reason = Some(reason.clone());
                    {
                        let _gate = task_slot.connect_gate.lock().await;
                        if task_slot.generation.load(Ordering::Acquire) == generation
                            && !task_slot.revoked.load(Ordering::Acquire)
                        {
                            let prev = task_slot.status();
                            set_slot_status_inner(
                                &task_inner,
                                &task_slot,
                                ConnectionStatus {
                                    host_id: Some(host.host_id.clone()),
                                    host_name: Some(host.host_name.clone()),
                                    state: ConnectionState::HostOffline,
                                    permission: Some(host.permission),
                                    allow_persistent_rules: host.allow_persistent_rules,
                                    reason: Some(reason),
                                    last_connected_at: host.last_connected_at,
                                    last_response_at: prev.last_response_at,
                                    retry_at: None,
                                    ..ConnectionStatus::default()
                                },
                            );
                        }
                    }
                    if task_inner.config.auto_reconnect {
                        continue;
                    }
                    transport.close().await;
                    return;
                }
                Err(TransportError::DeviceRevoked(msg)) => {
                    task_slot.revoked.store(true, Ordering::Release);
                    transport.close().await;
                    let _gate = task_slot.connect_gate.lock().await;
                    if task_slot.generation.load(Ordering::Acquire) == generation {
                        set_slot_status_inner(
                            &task_inner,
                            &task_slot,
                            ConnectionStatus {
                                host_id: Some(host.host_id.clone()),
                                host_name: Some(host.host_name.clone()),
                                state: ConnectionState::HostOffline,
                                permission: Some(host.permission),
                                allow_persistent_rules: false,
                                reason: Some(format!("device_revoked: {msg}")),
                                last_connected_at: host.last_connected_at,
                                ..ConnectionStatus::default()
                            },
                        );
                    }
                    return;
                }
                Err(TransportError::ProtocolVersionMismatch(msg)) => {
                    transport.close().await;
                    let _gate = task_slot.connect_gate.lock().await;
                    if task_slot.generation.load(Ordering::Acquire) == generation {
                        set_slot_status_inner(
                            &task_inner,
                            &task_slot,
                            ConnectionStatus {
                                host_id: Some(host.host_id.clone()),
                                host_name: Some(host.host_name.clone()),
                                state: ConnectionState::HostOffline,
                                permission: Some(host.permission),
                                allow_persistent_rules: host.allow_persistent_rules,
                                reason: Some(format!("protocol_version_mismatch: {msg}")),
                                last_connected_at: host.last_connected_at,
                                ..ConnectionStatus::default()
                            },
                        );
                    }
                    return;
                }
                Err(_) => {
                    break;
                }
            }
        }

        transport.close().await;
        if task_slot.generation.load(Ordering::Acquire) == generation
            && !task_slot.revoked.load(Ordering::Acquire)
            && task_inner.config.auto_reconnect
        {
            let retry_at = Some(
                unix_now_secs() + task_inner.config.reconnect_initial_backoff.as_secs(),
            );
            let mut next_status = task_slot.status();
            next_status.retry_at = retry_at;
            set_slot_status_inner(&task_inner, &task_slot, next_status);
            spawn_reconnect_loop(task_inner, task_slot, generation, offline_reason);
        }
    });

    if let Ok(mut guard) = slot.reconnect_task.lock() {
        if let Some(prev) = guard.take() {
            prev.abort();
        }
        *guard = Some(task);
    }
}

fn spawn_reconnect_loop(
    inner: Arc<ManagerInner>,
    slot: Arc<HostConnectionSlot>,
    generation: u64,
    mut confirmed_offline_reason: Option<String>,
) {
    let task_inner = Arc::clone(&inner);
    let task_slot = Arc::clone(&slot);
    let task = tokio::spawn(async move {
        let mut backoff = task_inner.config.reconnect_initial_backoff;
        let mut attempt_count: u32 = 1;

        loop {
            tokio::time::sleep(backoff).await;
            if task_slot.generation.load(Ordering::Acquire) != generation
                || task_slot.revoked.load(Ordering::Acquire)
            {
                break;
            }
            let Ok(Some(host)) = task_inner.store.get_host(&task_slot.host_id) else {
                break;
            };
            if !host.enabled {
                break;
            }
            let Ok(device_identity) = task_inner.store.device_identity() else {
                break;
            };

            attempt_count = attempt_count.saturating_add(1);
            let sticky_url = task_slot.sticky_url();
            let outcome = connect_and_handshake_with_options(
                &host,
                &device_identity,
                unix_now_secs(),
                &task_inner.config.transport,
                sticky_url.as_deref(),
                true,
            )
            .await;

            backoff = (backoff * 2).min(task_inner.config.reconnect_max_backoff);
            let retry_at = Some(unix_now_secs() + backoff.as_secs());
            let last_response_at = task_slot.status().last_response_at;
            match outcome {
                Ok(ConnectOutcome::Established(established)) => {
                    if let Some(stale) = commit_established_session_inner(
                        &task_inner,
                        &task_slot,
                        &host,
                        generation,
                        established,
                    )
                    .await
                    {
                        stale.transport.close().await;
                        break;
                    }
                    let _ = run_subscribe_catchup_inner(&task_inner, &task_slot, generation).await;
                    break;
                }
                Ok(ConnectOutcome::WaitingRoom {
                    transport,
                    reason,
                    attempts,
                }) => {
                    let entered = {
                        let _gate = task_slot.connect_gate.lock().await;
                        if task_slot.generation.load(Ordering::Acquire) == generation
                            && !task_slot.revoked.load(Ordering::Acquire)
                        {
                            set_slot_status_inner(
                                &task_inner,
                                &task_slot,
                                ConnectionStatus {
                                    host_id: Some(host.host_id.clone()),
                                    host_name: Some(host.host_name.clone()),
                                    state: ConnectionState::HostOffline,
                                    active_transport: None,
                                    active_endpoint: None,
                                    permission: Some(host.permission),
                                    allow_persistent_rules: host.allow_persistent_rules,
                                    session_binding_id: None,
                                    reason: Some(reason.clone()),
                                    attempt_count,
                                    last_connected_at: host.last_connected_at,
                                    last_response_at,
                                    retry_at: None,
                                    route_attempts: attempts,
                                },
                            );
                            true
                        } else {
                            false
                        }
                    };
                    if entered {
                        spawn_relay_waiting_room(
                            Arc::clone(&task_inner),
                            Arc::clone(&task_slot),
                            generation,
                            transport,
                            Some(reason),
                            false,
                        );
                    } else {
                        transport.close().await;
                    }
                    break;
                }
                Err(err) => {
                    let mut should_break = false;
                    {
                        let _gate = task_slot.connect_gate.lock().await;
                        if task_slot.generation.load(Ordering::Acquire) != generation
                            || task_slot.revoked.load(Ordering::Acquire)
                        {
                            should_break = true;
                        } else {
                            match err {
                                TransportError::ProtocolVersionMismatch(msg) => {
                                    set_slot_status_inner(
                                        &task_inner,
                                        &task_slot,
                                        ConnectionStatus {
                                            host_id: Some(host.host_id.clone()),
                                            host_name: Some(host.host_name.clone()),
                                            state: ConnectionState::HostOffline,
                                            permission: Some(host.permission),
                                            allow_persistent_rules: host.allow_persistent_rules,
                                            reason: Some(format!("protocol_version_mismatch: {msg}")),
                                            attempt_count,
                                            last_connected_at: host.last_connected_at,
                                            ..ConnectionStatus::default()
                                        },
                                    );
                                    should_break = true;
                                }
                                TransportError::HostOffline { reason, attempts } => {
                                    confirmed_offline_reason = Some(reason.clone());
                                    set_slot_status_inner(
                                        &task_inner,
                                        &task_slot,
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
                                            last_response_at,
                                            retry_at,
                                            route_attempts: attempts,
                                        },
                                    );
                                }
                                TransportError::DeviceRevoked(msg) => {
                                    task_slot.revoked.store(true, Ordering::Release);
                                    set_slot_status_inner(
                                        &task_inner,
                                        &task_slot,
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
                                TransportError::HandshakeFailed(msg) => {
                                    set_slot_status_inner(
                                        &task_inner,
                                        &task_slot,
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
                                TransportError::HandshakeRejected(err) => {
                                    set_slot_status_inner(
                                        &task_inner,
                                        &task_slot,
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
                                TransportError::Unreachable { message, attempts } => {
                                    let (state, reason) = match confirmed_offline_reason.as_ref() {
                                        Some(offline_reason) => (
                                            ConnectionState::HostOffline,
                                            Some(offline_reason.clone()),
                                        ),
                                        None => (ConnectionState::Reconnecting, Some(message)),
                                    };
                                    set_slot_status_inner(
                                        &task_inner,
                                        &task_slot,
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
                                            last_response_at,
                                            retry_at,
                                            route_attempts: attempts,
                                        },
                                    );
                                }
                                other => {
                                    let (state, reason) = match confirmed_offline_reason.as_ref() {
                                        Some(offline_reason) => (
                                            ConnectionState::HostOffline,
                                            Some(offline_reason.clone()),
                                        ),
                                        None => {
                                            (ConnectionState::Reconnecting, Some(other.to_string()))
                                        }
                                    };
                                    set_slot_status_inner(
                                        &task_inner,
                                        &task_slot,
                                        ConnectionStatus {
                                            host_id: Some(host.host_id.clone()),
                                            host_name: Some(host.host_name.clone()),
                                            state,
                                            permission: Some(host.permission),
                                            allow_persistent_rules: host.allow_persistent_rules,
                                            reason,
                                            attempt_count,
                                            last_connected_at: host.last_connected_at,
                                            last_response_at,
                                            retry_at,
                                            ..ConnectionStatus::default()
                                        },
                                    );
                                }
                            }
                        }
                    }

                    if should_break {
                        break;
                    }
                }
            }
        }
    });

    if let Ok(mut guard) = slot.reconnect_task.lock() {
        if let Some(prev) = guard.take() {
            prev.abort();
        }
        *guard = Some(task);
    }
}

/// Read a summary for the completions alone. It moves no cursor and reaches no screen; a summary
/// that the app reads meanwhile does the same work.
fn check_completions(inner: &Arc<ManagerInner>, host_id: &str, check: CompletionCheck) {
    let Some(mut pause) = inner.notifications.plan_check(host_id, check) else {
        return;
    };
    let weak = Arc::downgrade(inner);
    let host_id = host_id.to_owned();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(pause).await;
            let Some(inner) = weak.upgrade() else {
                return;
            };
            inner.notifications.begin_check(&host_id);
            read_completions(&inner, &host_id).await;
            match inner.notifications.end_check(&host_id) {
                Some(next) => pause = next,
                None => return,
            }
        }
    });
}

async fn read_completions(inner: &Arc<ManagerInner>, host_id: &str) {
    let slot = inner.slots.lock().ok().and_then(|slots| slots.get(host_id).cloned());
    let Some(slot) = slot else {
        return;
    };
    let rpc_tx = slot.live.lock().ok().and_then(|live| live.as_ref().map(|h| h.rpc_tx.clone()));
    let Some(rpc_tx) = rpc_tx else {
        return;
    };
    let (reply_tx, reply_rx) = oneshot::channel();
    let request = RpcRequest::WorkbenchSummary;
    if rpc_tx.send(PendingRpcCall { request, reply_tx }).await.is_err() {
        return;
    }
    let Ok(Ok(answer)) = tokio::time::timeout(inner.config.rpc_timeout, reply_rx).await else {
        return;
    };
    let host_name = slot.status().host_name.unwrap_or_default();
    match answer {
        Ok(RpcResponse::WorkbenchSummary(summary)) => {
            inner.notifications.handle_summary(host_id, &host_name, &summary.acp_sessions);
        }
        // A desktop without summaries has no markers either.
        Err(error) if error.code == ErrorCode::InvalidRequest => {
            inner.notifications.handle_summary_unsupported(host_id, &host_name);
        }
        _ => {}
    }
}

fn handle_live_remote_event(
    inner: &Arc<ManagerInner>,
    slot: &HostConnectionSlot,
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
            if let Ok(mut st) = slot.status.lock() {
                st.permission = Some(*permission);
                st.allow_persistent_rules = *allow_persistent_rules;
                let updated = st.clone();
                drop(st);
                let _ = inner
                    .event_tx
                    .send(CompanionEvent::ConnectionStatusChanged(updated));
            }
        }
        _ => {}
    }

    if let Some(check) = inner
        .notifications
        .handle_remote_event(host_id, host_name, event)
    {
        check_completions(inner, host_id, check);
    }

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
    slot: &HostConnectionSlot,
    host_id: &str,
    response: &RpcResponse,
) {
    let now = unix_now_secs();
    match response {
        RpcResponse::HostStatus(st) => {
            let tells_markers = st.features.iter().any(|name| name == FEATURE_REPLY_MARKER);
            inner.notifications.handle_host_features(host_id, tells_markers);
            let _ = inner.store.update_host_name(host_id, &st.host_name);
            let _ = inner.store.update_host_policy(
                host_id,
                st.permission,
                st.allow_persistent_rules,
            );
            if let Ok(mut guard) = slot.status.lock() {
                guard.host_name = Some(st.host_name.clone());
                guard.permission = Some(st.permission);
                guard.allow_persistent_rules = st.allow_persistent_rules;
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
        RpcResponse::WorkbenchSummary(wb) => {
            let host_name = slot.status().host_name.unwrap_or_default();
            inner.notifications.handle_summary(host_id, &host_name, &wb.acp_sessions);
            if let Ok(mut reg) = inner.sync_registry.lock() {
                reg.host_mut(host_id).seed_from_workbench_summary(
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
        RpcResponse::AcpSnapshot { session, .. } => {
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
        RpcRequest::SetFocusSession { session_id } => session_id.clone(),
        RpcRequest::AcpGetSnapshot { session_id, .. }
        | RpcRequest::AcpCatchUp { session_id, .. }
        | RpcRequest::AcpGetMedia { session_id, .. }
        | RpcRequest::AcpGetWorktreeDiff { session_id }
        | RpcRequest::AcpGetWorktreeFileDiff { session_id, .. }
        | RpcRequest::AcpReviewFileDiff { session_id, .. }
        | RpcRequest::AcpListCheckpoints { session_id }
        | RpcRequest::AcpPreviewRewind { session_id, .. }
        | RpcRequest::AcpListFiles { session_id, .. }
        | RpcRequest::AcpSubagentHistory { session_id, .. }
        | RpcRequest::AcpSendPrompt { session_id, .. }
        | RpcRequest::AcpStopTurn { session_id }
        | RpcRequest::AcpForceStop { session_id, .. }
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
        | RpcRequest::AcpQueueReorder { session_id, .. }
        | RpcRequest::AcpRewindCheckpoint { session_id, .. }
        | RpcRequest::AcpUndoRewind { session_id, .. }
        | RpcRequest::AcpAddPermissionRule { session_id, .. }
        | RpcRequest::AcpSetAutoApprove { session_id, .. }
        | RpcRequest::GitDeliveryStatus { session_id }
        | RpcRequest::GitStage { session_id, .. }
        | RpcRequest::GitCommit { session_id, .. }
        | RpcRequest::GitPush { session_id, .. }
        | RpcRequest::GitMergeWorktree { session_id, .. }
        | RpcRequest::GitCreatePr { session_id, .. }
        | RpcRequest::WorkspaceListTree { session_id, .. }
        | RpcRequest::WorkspaceReadFile { session_id, .. }
        | RpcRequest::AcpCompact { session_id }
        | RpcRequest::AcpRenameSession { session_id, .. }
        | RpcRequest::AcpSetArchived { session_id, .. }
        | RpcRequest::AcpHistoryList { session_id, .. }
        | RpcRequest::AcpHistoryDelete { session_id, .. }
        | RpcRequest::AcpSetPermissionProfile { session_id, .. }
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
    use mobile_protocol::{
        RemoteAcpForkPrompt, RemoteGitMergeMode, RemotePermissionProfile, RpcRequest,
    };
    use serde_json::json;

    #[tokio::test]
    async fn a_conversation_that_is_not_open_completes_by_a_summary_read_for_it() {
        use super::*;
        use crate::notifications::RecordingNotificationDispatcher;

        let dir = tempfile::tempdir().unwrap();
        let recorder = Arc::new(RecordingNotificationDispatcher::new());
        let manager = MobileConnectionManager::new(
            Arc::new(MobileStore::open(dir.path().to_path_buf()).unwrap()),
            recorder.clone(),
            ConnectionConfig::default(),
        );
        let inner = &manager.inner;
        let slot = Arc::new(HostConnectionSlot::empty_for("h".to_owned()));
        inner.slots.lock().unwrap().insert("h".to_owned(), Arc::clone(&slot));
        let (rpc_tx, mut rpc_rx) = mpsc::channel::<PendingRpcCall>(4);
        *slot.live.lock().unwrap() = Some(LiveSessionHandle {
            generation: 1,
            host_id: "h".to_owned(),
            transport_kind: TransportKind::Lan,
            rpc_tx,
            probe_tx: mpsc::channel(1).0,
            shutdown_tx: watch::channel(false).0,
            task: None,
        });
        let summary = |turn: &str| -> RpcResponse {
            serde_json::from_value(json!({ "kind": "workbench_summary", "payload": {
                "host_id": "h", "host_name": "Mac", "generated_at": 1, "attention": [],
                "secret_notices": [], "pty_sessions": [], "pty_grids": [],
                "unattached_remote_sessions": [],
                "acp_sessions": [{
                    "id": "s", "tool_id": "claude", "directory": "/srv", "state": "ready",
                    "archived": false, "pending_count": 0, "timeline_count": 2, "seq": 9,
                    "updated_at": 1, "has_ssh_owner": false, "end_reason": "",
                    "permission_profile": "manual", "permission_profile_locked": false,
                    "reply_marker": { "message_id": "m", "length": 1, "outcome": "end_turn", "turn_id": turn },
                }],
            }}))
            .unwrap()
        };
        inner.notifications.handle_focus_reported("h");
        let moved = RemoteEvent::AttentionUpdated { items: vec![], secret_notices: vec![] };
        for turn in ["t1", "t2"] {
            handle_live_remote_event(inner, &slot, "h", "Mac", 1, &moved);
            let call = rpc_rx.recv().await.expect("a summary is asked for");
            assert!(matches!(call.request, RpcRequest::WorkbenchSummary));
            let _ = call.reply_tx.send(Ok(summary(turn)));
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let sent = recorder.take_all();
        assert_eq!(sent.len(), 1);
        assert_eq!((sent[0].kind.as_str(), sent[0].session_id.as_deref()), ("completed", Some("s")));
        let cursors = inner.sync_registry.lock().unwrap().host_mut("h").snapshot("h");
        assert!(cursors.acp_cursors.is_empty(), "the read moves no cursor");
    }

    #[test]
    fn extract_request_session_id_covers_m2_rpcs() {
        let m2_requests = vec![
            RpcRequest::GitDeliveryStatus {
                session_id: "acp-m2".into(),
            },
            serde_json::from_value(json!({
                "method": "git_stage",
                "params": { "session_id": "acp-m2", "paths": null, "unstage": false }
            }))
            .expect("legacy git_stage without expected_revision"),
            serde_json::from_value(json!({
                "method": "git_commit",
                "params": { "session_id": "acp-m2", "title": "t", "body": null, "stage_all": false }
            }))
            .expect("legacy git_commit without expected_revision"),
            RpcRequest::GitPush {
                session_id: "acp-m2".into(),
                remote: None,
                set_upstream: false,
            },
            RpcRequest::GitMergeWorktree {
                session_id: "acp-m2".into(),
                mode: RemoteGitMergeMode::Merge,
                target_branch: None,
                keep_conflicts: false,
                squash_message: None,
            },
            RpcRequest::GitCreatePr {
                session_id: "acp-m2".into(),
                title: "pr".into(),
                body: None,
                base_branch: None,
                draft: false,
            },
            RpcRequest::WorkspaceListTree {
                session_id: "acp-m2".into(),
                relative_path: None,
                show_hidden: false,
                query: None,
                limit: None,
            },
            RpcRequest::WorkspaceReadFile {
                session_id: "acp-m2".into(),
                relative_path: "Cargo.toml".into(),
                start_line: None,
                max_lines: None,
                max_bytes: None,
            },
            RpcRequest::AcpCompact {
                session_id: "acp-m2".into(),
            },
            RpcRequest::AcpRenameSession {
                session_id: "acp-m2".into(),
                title: "Renamed".into(),
            },
            RpcRequest::AcpSetArchived {
                session_id: "acp-m2".into(),
                archived: true,
            },
            RpcRequest::AcpHistoryList {
                session_id: "acp-m2".into(),
                cursor: None,
            },
            RpcRequest::AcpHistoryDelete {
                session_id: "acp-m2".into(),
                native_id: "n-1".into(),
            },
            RpcRequest::AcpSetPermissionProfile {
                session_id: "acp-m2".into(),
                profile: RemotePermissionProfile::Manual,
            },
        ];
        for req in m2_requests {
            assert_eq!(
                extract_request_session_id(&req).as_deref(),
                Some("acp-m2"),
                "missing session_id extraction for {}",
                req.method_name()
            );
        }
        assert_eq!(extract_request_session_id(&RpcRequest::WebPushStatus), None);
    }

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
                turn_id: Some("turn-4".to_owned()),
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
            RpcRequest::AcpSubagentHistory {
                session_id: "acp-11".to_owned(),
                child_session_id: "child-1".to_owned(),
                offset: Some(0),
                limit: Some(50),
            },
            RpcRequest::AcpForceStop {
                session_id: "acp-12".to_owned(),
                turn_id: None,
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
