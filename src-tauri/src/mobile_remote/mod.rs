//! Desktop Mobile Remote Control subsystem (`cliora-remote-v1`) (R1–R11).
//!
//! Coordinates:
//! - Persistent Ed25519 host identity (`CredentialStore`) and local-only SQLite v43 tables (`storage`)
//! - Single-use QR SVG + text URI pairing tickets (`qr`, `mobile_protocol::pairing`)
//! - Direct LAN/Tailscale/Tunnel WebSocket host (`server`) + outbound self-hosted relay bridge (`relay_client`)
//! - Non-blocking ACP/PTY/Prompt-Secrets event bus (`events`) and backend-authoritative Attention (`attention`)
//! - Layered authorization gate & audit log (`authz`)
//! - Desensitized Webhook/ntfy/Bark offline notifier (`notify`)
//! - Independent remote keep-awake hold (`power::set_remote_keep_awake`)

pub mod attention;
pub mod authz;
pub mod events;
pub mod network;
pub mod notify;
pub mod qr;
pub mod relay_client;
pub mod rpc_handler;
pub mod server;
pub mod session;
pub mod storage;

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex, OnceLock};

use mobile_protocol::{
    AttentionKind, AuditEventKind, AuditOutcome, DesensitizedNotification, DevicePermission,
    EndpointCandidate, NotifyEventType, PairingTicket, PairingTicketStore,
    SecretApprovalReadonlyNotice, DEFAULT_PAIRING_TTL_SECS,
};
use serde::Serialize;
use tauri::AppHandle;
use tokio::sync::mpsc;

use crate::credentials::{AppCredentialStore, CredentialStore};
use crate::database::Database;
use crate::mobile_remote::attention::{collect_live_attention_with_db, AttentionTracker};
use crate::mobile_remote::events::InternalSignal;
use crate::mobile_remote::network::{build_endpoint_candidates, normalize_ws_url};
use crate::mobile_remote::notify::{
    dispatch_offline_nonblocking, send_test_channel, NotificationThrottle, NotifyDeliveryResult,
};
use crate::mobile_remote::qr::render_qr_svg;
use crate::mobile_remote::relay_client::{
    start_relay_bridge, RelayBridgeHandle, RelayBridgeStatus,
};
use crate::mobile_remote::server::{start_direct_server, DirectServerHandle};
use crate::mobile_remote::session::{ActiveConnectionInfo, ActiveConnections, HostShared};
use crate::mobile_remote::storage::{
    delete_notify_channel, ensure_host_identity, list_audit, list_devices, list_notify_channels,
    load_config, load_relay_room_token, record_audit, revoke_device, save_config,
    save_notify_channel, set_device_permission, unix_now_secs, MobileRemoteConfig,
    MobileRemoteConfigUpdate, NotifyChannelDraft, NotifyChannelRecord, PairedDeviceRecord,
};
use crate::secrets::approval::{self, ReadonlyObservation};

/// Issued single-use pairing ticket payload returned to desktop Settings QR/text sub-view.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IssuedPairingTicket {
    pub ticket_id: String,
    pub uri: String,
    pub qr_svg: String,
    pub host_id: String,
    pub host_name: String,
    pub host_fingerprint: String,
    pub endpoints: Vec<EndpointCandidate>,
    pub issued_at: u64,
    pub expires_at: u64,
    pub ttl_seconds: u64,
}

/// Complete runtime status payload rendered by desktop Settings `mobile` category.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileRemoteStatus {
    pub config: MobileRemoteConfig,
    pub host_fingerprint: String,
    pub running: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub listen_addr: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub listen_error: Option<String>,
    pub endpoints: Vec<EndpointCandidate>,
    pub relay: RelayBridgeStatus,
    pub active_connections: Vec<ActiveConnectionInfo>,
    pub active_device_count: usize,
    pub paired_device_count: usize,
    pub pending_secret_approvals: usize,
}

struct RuntimeSlot {
    app: Option<AppHandle>,
    tickets: Arc<Mutex<PairingTicketStore>>,
    connections: Arc<ActiveConnections>,
    bound_port: Arc<Mutex<Option<u16>>>,
    throttle: Arc<NotificationThrottle>,
    direct_server: Option<DirectServerHandle>,
    relay_bridge: Option<RelayBridgeHandle>,
    listen_error: Option<String>,
}

impl Default for RuntimeSlot {
    fn default() -> Self {
        Self {
            app: None,
            tickets: Arc::new(Mutex::new(PairingTicketStore::new())),
            connections: Arc::new(ActiveConnections::default()),
            bound_port: Arc::new(Mutex::new(None)),
            throttle: Arc::new(NotificationThrottle::default()),
            direct_server: None,
            relay_bridge: None,
            listen_error: None,
        }
    }
}

static RUNTIME: OnceLock<Mutex<RuntimeSlot>> = OnceLock::new();
static APPLY_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();

fn runtime() -> &'static Mutex<RuntimeSlot> {
    RUNTIME.get_or_init(|| Mutex::new(RuntimeSlot::default()))
}

fn apply_lock() -> &'static tokio::sync::Mutex<()> {
    APPLY_LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// Initialize the Mobile Remote Control subsystem at desktop startup (R1, R3, R8, R10).
///
/// Always wires the Prompt Secrets read-only observer and backend-authoritative Attention worker
/// (even when remote control is disabled, so toggling it on later works seamlessly).
/// Only binds network sockets and acquires keep-awake when `config.enabled == true`.
pub fn install(app: AppHandle) {
    if let Ok(mut slot) = runtime().lock() {
        slot.app = Some(app.clone());
    }

    // Wire Prompt Secrets read-only metadata observer (structurally omits `approval_id`).
    approval::set_readonly_observer(Some(Arc::new(|event| match event {
        ReadonlyObservation::Opened(notice) => {
            events::publish_secret_pending(SecretApprovalReadonlyNotice {
                aliases: notice.aliases,
                source: notice.source,
                expires_at: notice.expires_at,
                session_id: None,
            });
        }
        ReadonlyObservation::Cleared { remaining } => {
            events::publish_secret_cleared(remaining);
        }
    })));

    // Start background Attention + Desensitized Offline Notification coordinator.
    let (signal_tx, mut signal_rx) = mpsc::unbounded_channel::<InternalSignal>();
    events::register_signal_sender(Some(signal_tx));

    let coordinator_app = app.clone();
    let connections = runtime()
        .lock()
        .map(|s| Arc::clone(&s.connections))
        .unwrap_or_else(|_| Arc::new(ActiveConnections::default()));
    let throttle = runtime()
        .lock()
        .map(|s| Arc::clone(&s.throttle))
        .unwrap_or_else(|_| Arc::new(NotificationThrottle::default()));

    tauri::async_runtime::spawn(async move {
        let mut tracker = AttentionTracker::default();
        while let Some(signal) = signal_rx.recv().await {
            handle_internal_signal(&coordinator_app, &connections, &throttle, &mut tracker, signal);
        }
    });

    // Apply persisted config (starts WS server, relay bridge, and keep-awake if enabled).
    let startup_app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(db) = crate::commands::app_database(&startup_app) {
            let _ = apply_runtime_state(db, Some(startup_app)).await;
        }
    });
}

/// Cleanly stop all remote listeners, relay bridge, active clients, and keep-awake hold on app exit.
pub fn shutdown() {
    approval::set_readonly_observer(None);
    events::register_signal_sender(None);
    crate::power::set_remote_keep_awake(false);

    if let Ok(mut slot) = runtime().lock() {
        slot.connections.disconnect_all("desktop_exiting");
        if let Some(mut direct) = slot.direct_server.take() {
            direct.stop_nonblocking();
        }
        if let Some(mut relay) = slot.relay_bridge.take() {
            relay.stop_nonblocking();
        }
        if let Ok(mut bp) = slot.bound_port.lock() {
            *bp = None;
        }
        slot.listen_error = None;
    }
}

/// Pure planner deciding which desensitized external offline notifications to dispatch (R1, R8).
///
/// Guarantees:
/// - Never emits external notifications while `cfg.enabled == false`.
/// - Always dispatches every newly-entered Attention item (`Approval`, `Answer`, `Failure`) even
///   when woken by `AcpTurnCompleted` or `SecretOpened` (zero dropped alerts).
/// - Avoids duplicate `SecretDesktopOnly` alerts when `signal` is `SecretOpened`.
pub(crate) fn plan_offline_notifications(
    cfg: &MobileRemoteConfig,
    active_connections: usize,
    tracker: &mut AttentionTracker,
    attn: &attention::BackendAttentionSnapshot,
    signal: &InternalSignal,
    completed_meta: Option<(Option<String>, Option<String>, Option<String>)>,
    now: u64,
) -> Vec<DesensitizedNotification> {
    let newly_entered = tracker.diff_new(&attn.items);
    if !cfg.enabled {
        return Vec::new();
    }
    let should_send_external = active_connections == 0 || cfg.notify_always_external;
    if !should_send_external {
        return Vec::new();
    }

    let mut out = Vec::new();
    let skip_secret_from_diff = matches!(signal, InternalSignal::SecretOpened(_));

    for item in newly_entered {
        let event_type = match item.kind {
            AttentionKind::SecretDesktopOnly => {
                if skip_secret_from_diff {
                    continue;
                }
                NotifyEventType::SecretDesktopOnly
            }
            AttentionKind::Approval => NotifyEventType::Approval,
            AttentionKind::Answer => NotifyEventType::Answer,
            AttentionKind::Failure => NotifyEventType::Failure,
        };
        out.push(DesensitizedNotification::new_sanitized(
            event_type,
            &cfg.host_id,
            &cfg.host_name,
            item.session_id.clone(),
            Some(&item.title),
            item.project_name.as_deref(),
            item.tool_id.as_deref(),
            now,
            &item.summary,
        ));
    }

    match signal {
        InternalSignal::AcpTurnCompleted { session_id } => {
            let (title, tool_id, project_name) = completed_meta.unwrap_or((None, None, None));
            out.push(DesensitizedNotification::new_sanitized(
                NotifyEventType::Completed,
                &cfg.host_id,
                &cfg.host_name,
                Some(session_id.clone()),
                title.as_deref(),
                project_name.as_deref(),
                tool_id.as_deref(),
                now,
                "Turn completed",
            ));
        }
        InternalSignal::SecretOpened(notice) => {
            let summary = if notice.aliases.is_empty() {
                "Return to desktop to approve secret read".to_owned()
            } else {
                format!(
                    "Return to desktop to approve secret(s): {}",
                    notice.aliases.join(", ")
                )
            };
            out.push(DesensitizedNotification::new_sanitized(
                NotifyEventType::SecretDesktopOnly,
                &cfg.host_id,
                &cfg.host_name,
                notice.session_id.clone(),
                Some(&notice.source),
                None,
                None,
                now,
                &summary,
            ));
        }
        InternalSignal::AttentionDirty | InternalSignal::SecretCleared { .. } => {}
    }

    out
}

fn handle_internal_signal(
    app: &AppHandle,
    connections: &Arc<ActiveConnections>,
    throttle: &Arc<NotificationThrottle>,
    tracker: &mut AttentionTracker,
    signal: InternalSignal,
) {
    let db = crate::commands::app_database(app);
    let attn = collect_live_attention_with_db(db.as_deref());
    events::publish_attention_updated(attn.items.clone(), attn.secret_notices.clone());
    crate::attention::sync_backend_badge(app, attn.items.len(), attn.running_count);

    let Some(db) = db else {
        return;
    };
    let Ok(cfg) = load_config(&db) else {
        return;
    };

    let completed_meta = match &signal {
        InternalSignal::AcpTurnCompleted { session_id } => {
            crate::acp::list_attention_summaries()
                .into_iter()
                .find(|s| s.id == *session_id)
                .map(|s| {
                    let project = std::path::Path::new(&s.directory)
                        .file_name()
                        .and_then(|n| n.to_str())
                        .map(str::to_owned);
                    let title = if s.title.trim().is_empty() {
                        s.tool_id.clone()
                    } else {
                        s.title
                    };
                    (Some(title), Some(s.tool_id), project)
                })
        }
        _ => None,
    };

    let notifications = plan_offline_notifications(
        &cfg,
        connections.count(),
        tracker,
        &attn,
        &signal,
        completed_meta,
        unix_now_secs(),
    );
    if notifications.is_empty() {
        return;
    }

    let creds: Arc<dyn CredentialStore + Send + Sync> = Arc::new(AppCredentialStore);
    for notification in notifications {
        dispatch_offline_nonblocking(
            Arc::clone(&db),
            Arc::clone(&creds),
            Arc::clone(throttle),
            notification,
        );
    }
}

/// Reconcile running listeners, relay bridge, and keep-awake hold with persisted SQLite config.
/// Serialized by `APPLY_LOCK` so overlapping config updates never interleave or leak sockets/tasks.
pub async fn apply_runtime_state(
    db: Arc<Database>,
    app: Option<AppHandle>,
) -> Result<MobileRemoteStatus, String> {
    let _apply_guard = apply_lock().lock().await;
    let creds = AppCredentialStore;
    let (host_identity, config) = ensure_host_identity(&db, &creds)?;
    let host_fingerprint = host_identity.public_identity().fingerprint();

    // Stop any previous handles cleanly before re-binding or disabling.
    let (old_direct, old_relay, shared) = {
        let mut slot = runtime()
            .lock()
            .map_err(|_| "远程控制运行态锁不可用".to_owned())?;
        if app.is_some() {
            slot.app = app.clone();
        }
        let old_direct = slot.direct_server.take();
        let old_relay = slot.relay_bridge.take();
        slot.listen_error = None;
        if !config.enabled {
            slot.connections.disconnect_all("service_disabled");
            if let Ok(mut store) = slot.tickets.lock() {
                *store = PairingTicketStore::new();
            }
        }
        let shared = HostShared {
            db: Arc::clone(&db),
            app: slot.app.clone(),
            host_identity: Arc::new(host_identity),
            tickets: Arc::clone(&slot.tickets),
            connections: Arc::clone(&slot.connections),
            bound_port: Arc::clone(&slot.bound_port),
        };
        (old_direct, old_relay, shared)
    };

    if let Some(direct) = old_direct {
        direct.shutdown().await;
    }
    if let Some(relay) = old_relay {
        relay.shutdown().await;
    }

    if !config.enabled {
        crate::power::set_remote_keep_awake(false);
        return build_status(&db, config, host_fingerprint);
    }

    crate::power::set_remote_keep_awake(config.keep_awake);

    let bind_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), config.bind_port);
    let direct_result = start_direct_server(bind_addr, shared.clone()).await;

    let relay_handle = if !config.relay_url.trim().is_empty()
        && !config.relay_room_id.trim().is_empty()
    {
        match (
            normalize_ws_url(&config.relay_url),
            load_relay_room_token(&creds).ok().flatten(),
        ) {
            (Some(ws_url), Some(token)) => Some(start_relay_bridge(
                ws_url,
                config.relay_room_id.clone(),
                token.bytes,
                shared.clone(),
            )),
            _ => None,
        }
    } else {
        None
    };

    {
        let mut slot = runtime()
            .lock()
            .map_err(|_| "远程控制运行态锁不可用".to_owned())?;
        match direct_result {
            Ok(handle) => {
                slot.direct_server = Some(handle);
                slot.listen_error = None;
            }
            Err(err) => {
                slot.listen_error = Some(err);
            }
        }
        slot.relay_bridge = relay_handle;
    }

    build_status(&db, config, host_fingerprint)
}

fn build_status(
    db: &Database,
    config: MobileRemoteConfig,
    host_fingerprint: String,
) -> Result<MobileRemoteStatus, String> {
    let paired_device_count = list_devices(db, false)?.len();
    let pending_secret_approvals = approval::list_pending_readonly().len();
    let slot = runtime()
        .lock()
        .map_err(|_| "远程控制运行态锁不可用".to_owned())?;
    let bound_port = slot.bound_port.lock().ok().and_then(|p| *p);
    let running = config.enabled && (slot.direct_server.is_some() || slot.relay_bridge.is_some());
    let listen_addr = slot
        .direct_server
        .as_ref()
        .map(|h| h.local_addr.to_string());
    let listen_error = slot.listen_error.clone();
    let relay = slot
        .relay_bridge
        .as_ref()
        .map(RelayBridgeHandle::status)
        .unwrap_or_default();
    let active_connections = slot.connections.list();
    let active_device_count = {
        let mut unique = std::collections::HashSet::new();
        for conn in &active_connections {
            unique.insert(conn.device_id.as_str());
        }
        unique.len()
    };
    let endpoints = build_endpoint_candidates(&config, bound_port);

    Ok(MobileRemoteStatus {
        config,
        host_fingerprint,
        running,
        listen_addr,
        listen_error,
        endpoints,
        relay,
        active_connections,
        active_device_count,
        paired_device_count,
        pending_secret_approvals,
    })
}

// --- Desktop Settings Command Handlers ---

pub fn get_status(db: &Database) -> Result<MobileRemoteStatus, String> {
    let (identity, config) = ensure_host_identity(db, &AppCredentialStore)?;
    let fingerprint = identity.public_identity().fingerprint();
    build_status(db, config, fingerprint)
}

pub(crate) fn config_update_requires_restart(
    prev: &MobileRemoteConfig,
    saved: &MobileRemoteConfig,
    relay_token_updated: bool,
) -> bool {
    prev.enabled != saved.enabled
        || prev.bind_port != saved.bind_port
        || prev.relay_url != saved.relay_url
        || prev.relay_room_id != saved.relay_room_id
        || prev.has_relay_token != saved.has_relay_token
        || relay_token_updated
}

pub async fn update_config(
    db: Arc<Database>,
    app: Option<AppHandle>,
    update: MobileRemoteConfigUpdate,
) -> Result<MobileRemoteStatus, String> {
    let relay_token_updated = update.relay_token.is_some();
    let prev = load_config(&db)?;
    let saved = save_config(&db, &AppCredentialStore, update)?;

    if config_update_requires_restart(&prev, &saved, relay_token_updated) {
        return apply_runtime_state(db, app).await;
    }

    if saved.enabled {
        crate::power::set_remote_keep_awake(saved.keep_awake);
    } else {
        crate::power::set_remote_keep_awake(false);
    }

    if prev.allow_persistent_rules != saved.allow_persistent_rules {
        if let Ok(slot) = runtime().lock() {
            slot.connections
                .notify_device_policy(None, None, saved.allow_persistent_rules, &db);
        }
    }

    get_status(&db)
}

pub fn issue_pairing_ticket(
    db: &Database,
    ttl_seconds: Option<u64>,
) -> Result<IssuedPairingTicket, String> {
    let creds = AppCredentialStore;
    let (identity, config) = ensure_host_identity(db, &creds)?;
    if !config.enabled {
        return Err("请先开启“手机远程控制”开关后再生成配对二维码".into());
    }

    let bound_port = runtime()
        .lock()
        .ok()
        .and_then(|s| s.bound_port.lock().ok().and_then(|p| *p));
    let endpoints = build_endpoint_candidates(&config, bound_port);
    let relay_room_id = (!config.relay_room_id.trim().is_empty())
        .then(|| config.relay_room_id.clone());
    let relay_room_token_b64 = if relay_room_id.is_some() {
        load_relay_room_token(&creds)?
            .map(|token| token.b64.as_str().to_owned())
    } else {
        None
    };

    let ttl = ttl_seconds
        .filter(|&s| (30..=1800).contains(&s))
        .unwrap_or(DEFAULT_PAIRING_TTL_SECS);
    let now = unix_now_secs();
    let ticket = PairingTicket::issue(
        &identity,
        config.host_name.clone(),
        endpoints.clone(),
        relay_room_id,
        relay_room_token_b64,
        now,
        ttl,
    )
    .map_err(|err| format!("生成配对票据失败：{err}"))?;

    let uri = ticket
        .encode_uri()
        .map_err(|err| format!("编码配对码失败：{err}"))?;
    let qr_svg = render_qr_svg(&uri)?;
    let issued = IssuedPairingTicket {
        ticket_id: ticket.ticket_id.clone(),
        uri,
        qr_svg,
        host_id: ticket.host_id.clone(),
        host_name: ticket.host_name.clone(),
        host_fingerprint: identity.public_identity().fingerprint(),
        endpoints,
        issued_at: ticket.issued_at,
        expires_at: ticket.expires_at,
        ttl_seconds: ttl,
    };

    if let Ok(slot) = runtime().lock() {
        if let Ok(mut store) = slot.tickets.lock() {
            store.prune_expired(now);
            store.insert(ticket);
        }
    }

    Ok(issued)
}

pub fn list_paired_devices(
    db: &Database,
    include_revoked: bool,
) -> Result<Vec<PairedDeviceRecord>, String> {
    list_devices(db, include_revoked)
}

pub fn update_device_permission(
    db: &Database,
    device_id: &str,
    permission: DevicePermission,
) -> Result<PairedDeviceRecord, String> {
    let updated = set_device_permission(db, device_id, permission)?;
    if permission == DevicePermission::Readonly {
        // Downgrading a device to read-only must immediately release any PTY width ownership it held (R6, R10).
        crate::session_host::release_mobile_width_owner(device_id);
    }
    let cfg = load_config(db)?;
    let _ = record_audit(
        db,
        AuditEventKind::PermissionChanged,
        AuditOutcome::Allowed,
        Some(&updated.device_id),
        Some(&updated.name),
        updated.last_transport,
        Some(match permission {
            DevicePermission::Readonly => "set_readonly",
            DevicePermission::Control => "set_control",
        }),
        None,
        None,
    );
    if let Ok(slot) = runtime().lock() {
        slot.connections.notify_device_policy(
            Some(device_id),
            Some(permission),
            cfg.allow_persistent_rules,
            db,
        );
    }
    Ok(updated)
}

pub fn revoke_paired_device(db: &Database, device_id: &str) -> Result<PairedDeviceRecord, String> {
    let now = unix_now_secs();
    let revoked = revoke_device(db, device_id, now)?;
    let _ = record_audit(
        db,
        AuditEventKind::Revoked,
        AuditOutcome::Allowed,
        Some(&revoked.device_id),
        Some(&revoked.name),
        revoked.last_transport,
        Some("revoke_device"),
        None,
        None,
    );
    if let Ok(slot) = runtime().lock() {
        slot.connections
            .disconnect_device(device_id, "device_revoked");
    }
    Ok(revoked)
}

pub fn get_notify_channels(db: &Database) -> Result<Vec<NotifyChannelRecord>, String> {
    list_notify_channels(db)
}

pub fn upsert_notify_channel(
    db: &Database,
    draft: NotifyChannelDraft,
) -> Result<NotifyChannelRecord, String> {
    save_notify_channel(db, &AppCredentialStore, draft)
}

pub fn remove_notify_channel(db: &Database, channel_id: &str) -> Result<(), String> {
    delete_notify_channel(db, &AppCredentialStore, channel_id)
}

pub async fn test_notify_channel(
    db: Arc<Database>,
    channel_id: String,
) -> Result<NotifyDeliveryResult, String> {
    let (_, cfg) = ensure_host_identity(&db, &AppCredentialStore)?;
    send_test_channel(&db, &AppCredentialStore, &channel_id, &cfg.host_id, &cfg.host_name).await
}

pub fn get_audit_log(db: &Database, limit: u32) -> Result<Vec<mobile_protocol::RemoteAuditEntry>, String> {
    list_audit(db, limit)
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::net::{IpAddr, Ipv4Addr, SocketAddr};
    use std::path::Path;
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    use base64::engine::general_purpose::STANDARD as B64_STD;
    use base64::Engine as _;
    use futures_util::{SinkExt, StreamExt};
    use mobile_protocol::{
        derive_room_token, AcpCatchUpPayload, AuditEventKind, AuditOutcome, ClientHandshake,
        DesensitizedNotification, DevicePermission, DevicePlatform, ErrorCode, HandshakeMessage,
        IdentityKeyPair, NotifyChannelKind, NotifyEventType, PairRequest, PairingTicket,
        PairingTicketStore, RelayFrame, RelayRegister, RelayRole, RpcRequest,
        RpcResponse, RpcResult, SessionCipher, TransportKind, WireMessage,
    };
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio_tungstenite::tungstenite::Message;
    use zeroize::Zeroizing;

    use crate::credentials::CredentialStore;
    use crate::database::Database;
    use crate::mobile_remote::notify::{
        dispatch_to_matching_channels, NotificationThrottle,
    };
    use crate::mobile_remote::relay_client::start_relay_bridge;
    use crate::mobile_remote::rpc_handler::{dispatch_rpc, RpcContext};
    use crate::mobile_remote::server::start_direct_server;
    use crate::mobile_remote::session::{ActiveConnections, HostShared};
    use crate::mobile_remote::storage::{
        ensure_host_identity, list_audit, list_notify_channels, revoke_device, save_config,
        save_notify_channel, set_device_permission, unix_now_secs, MobileRemoteConfigUpdate,
        NotifyChannelDraft,
    };

    #[derive(Default)]
    struct MemoryCredentials {
        items: Mutex<HashMap<String, String>>,
    }

    impl CredentialStore for MemoryCredentials {
        fn put(&self, id: &str, secret: &str) -> Result<(), String> {
            self.items.lock().unwrap().insert(id.to_owned(), secret.to_owned());
            Ok(())
        }
        fn get(&self, id: &str) -> Result<String, String> {
            self.items
                .lock()
                .unwrap()
                .get(id)
                .cloned()
                .ok_or_else(|| "missing".to_owned())
        }
        fn delete(&self, id: &str) -> Result<(), String> {
            self.items.lock().unwrap().remove(id);
            Ok(())
        }
    }

    fn test_host_shared() -> (Arc<Database>, MemoryCredentials, HostShared) {
        let db = Arc::new(Database::open(Path::new(":memory:")).expect("in-memory db"));
        let creds = MemoryCredentials::default();
        let (identity, _) = ensure_host_identity(&db, &creds).expect("host identity");
        save_config(
            &db,
            &creds,
            MobileRemoteConfigUpdate {
                enabled: Some(true),
                host_name: Some("TestDesktop".to_owned()),
                ..Default::default()
            },
        )
        .expect("enable remote");
        let shared = HostShared {
            db: Arc::clone(&db),
            app: None,
            host_identity: Arc::new(identity),
            tickets: Arc::new(Mutex::new(PairingTicketStore::new())),
            connections: Arc::new(ActiveConnections::default()),
            bound_port: Arc::new(Mutex::new(None)),
        };
        (db, creds, shared)
    }

    async fn ws_pair_and_handshake(
        url: &str,
        ticket: &PairingTicket,
        device_id_key: &IdentityKeyPair,
        device_name: &str,
    ) -> (
        tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
        SessionCipher,
    ) {
        let (mut ws, _) = tokio_tungstenite::connect_async(url).await.expect("connect ws");
        let req = PairRequest::build(
            ticket,
            device_id_key,
            &[7u8; 32],
            device_name,
            DevicePlatform::Ios,
        )
        .unwrap();
        let req_bytes = serde_json::to_vec(&HandshakeMessage::PairRequest(req)).unwrap();
        ws.send(Message::Binary(req_bytes.into())).await.unwrap();

        let resp_msg = ws.next().await.unwrap().unwrap();
        let Message::Binary(resp_bytes) = resp_msg else {
            panic!("expected binary pair response");
        };
        let HandshakeMessage::PairResponse(pair_resp) =
            serde_json::from_slice(&resp_bytes).unwrap()
        else {
            panic!("expected PairResponse");
        };
        let host_pub = ticket.host_public_identity().unwrap();
        pair_resp
            .verify(&host_pub, &device_id_key.public_identity(), &ticket.ticket_id)
            .unwrap();

        // Immediately perform mutual X25519+Ed25519 handshake on the same WS connection.
        let (client_hs, client_hello) =
            ClientHandshake::initiate(device_id_key.clone(), host_pub, unix_now_secs()).unwrap();
        ws.send(Message::Binary(
            serde_json::to_vec(&HandshakeMessage::ClientHello(client_hello))
                .unwrap()
                .into(),
        ))
        .await
        .unwrap();

        let Message::Binary(sh_bytes) = ws.next().await.unwrap().unwrap() else {
            panic!("expected binary ServerHello");
        };
        let HandshakeMessage::ServerHello(server_hello) =
            serde_json::from_slice(&sh_bytes).unwrap()
        else {
            panic!("expected ServerHello");
        };
        let (finish, cipher, _outcome) = client_hs.process_server_hello(&server_hello).unwrap();
        ws.send(Message::Binary(
            serde_json::to_vec(&HandshakeMessage::ClientFinish(finish))
                .unwrap()
                .into(),
        ))
        .await
        .unwrap();

        (ws, cipher)
    }

    async fn send_rpc_over_ws(
        ws: &mut tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
        cipher: &mut SessionCipher,
        id: u64,
        request: RpcRequest,
    ) -> RpcResult {
        let frame = cipher
            .encrypt_json(&WireMessage::Request { id, request })
            .unwrap();
        ws.send(Message::Binary(frame.into())).await.unwrap();
        loop {
            let Message::Binary(resp_frame) = ws.next().await.unwrap().unwrap() else {
                panic!("expected binary encrypted response");
            };
            let wire: WireMessage = cipher.decrypt_json(&resp_frame).unwrap();
            if let WireMessage::Response { id: resp_id, result } = wire {
                assert_eq!(resp_id, id);
                return result;
            }
        }
    }

    #[tokio::test]
    async fn direct_ws_e2ee_pairing_expiry_replay_authz_redline_and_revocation() {
        let (db, creds, shared) = test_host_shared();
        let bind_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0);
        let server = start_direct_server(bind_addr, shared.clone())
            .await
            .expect("start direct ws");
        let ws_url = server.ws_url();

        // 1. Expired pairing ticket is rejected and audited.
        let expired_ticket = PairingTicket::issue(
            &shared.host_identity,
            "TestDesktop",
            vec![],
            None,
            None,
            100,
            60, // expires at 160 << now
        )
        .unwrap();
        shared.tickets.lock().unwrap().insert(expired_ticket.clone());
        {
            let bad_dev = IdentityKeyPair::generate().unwrap();
            let (mut ws, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
            let req = PairRequest::build(
                &expired_ticket,
                &bad_dev,
                &[1u8; 32],
                "ExpiredPhone",
                DevicePlatform::Android,
            )
            .unwrap();
            ws.send(Message::Binary(
                serde_json::to_vec(&HandshakeMessage::PairRequest(req))
                    .unwrap()
                    .into(),
            ))
            .await
            .unwrap();
            let Message::Binary(bytes) = ws.next().await.unwrap().unwrap() else {
                panic!("expected Reject");
            };
            match serde_json::from_slice::<HandshakeMessage>(&bytes).unwrap() {
                HandshakeMessage::Reject { error } => {
                    assert_eq!(error.code, ErrorCode::PairingExpired);
                }
                other => panic!("expected Reject, got {other:?}"),
            }
        }

        // 2. Valid single-use ticket pairs once and rejects replay.
        let now = unix_now_secs();
        let ticket = PairingTicket::issue(
            &shared.host_identity,
            "TestDesktop",
            vec![],
            None,
            None,
            now,
            300,
        )
        .unwrap();
        shared.tickets.lock().unwrap().insert(ticket.clone());

        let device_key = IdentityKeyPair::generate().unwrap();
        let device_id = device_key.public_identity().device_id();
        let (mut ws, mut cipher) =
            ws_pair_and_handshake(&ws_url, &ticket, &device_key, "iPhone 16").await;

        // Replaying the same consumed ticket must fail with PairingReplayed.
        {
            let replay_dev = IdentityKeyPair::generate().unwrap();
            let (mut ws2, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
            let req = PairRequest::build(
                &ticket,
                &replay_dev,
                &[2u8; 32],
                "ReplayPhone",
                DevicePlatform::Ios,
            )
            .unwrap();
            ws2.send(Message::Binary(
                serde_json::to_vec(&HandshakeMessage::PairRequest(req))
                    .unwrap()
                    .into(),
            ))
            .await
            .unwrap();
            let Message::Binary(bytes) = ws2.next().await.unwrap().unwrap() else {
                panic!("expected Reject");
            };
            match serde_json::from_slice::<HandshakeMessage>(&bytes).unwrap() {
                HandshakeMessage::Reject { error } => {
                    assert_eq!(error.code, ErrorCode::PairingReplayed);
                }
                other => panic!("expected Reject, got {other:?}"),
            }
        }

        // 3. Authenticated HostStatus + OverviewSnapshot succeed over E2EE channel.
        let status = send_rpc_over_ws(&mut ws, &mut cipher, 1, RpcRequest::HostStatus).await;
        match status {
            RpcResult::Ok {
                data: RpcResponse::HostStatus(payload),
            } => {
                assert_eq!(payload.host_name, "TestDesktop");
                assert_eq!(payload.permission, DevicePermission::Control);
                assert!(!payload.allow_persistent_rules);
            }
            other => panic!("unexpected host status: {other:?}"),
        }

        let overview =
            send_rpc_over_ws(&mut ws, &mut cipher, 2, RpcRequest::OverviewSnapshot).await;
        match overview {
            RpcResult::Ok {
                data: RpcResponse::OverviewSnapshot(snap),
            } => {
                assert_eq!(snap.host_name, "TestDesktop");
                assert!(snap.adapter_catalog.get("registered").is_some());
            }
            other => panic!("unexpected overview: {other:?}"),
        }

        // 4. High-risk persistent rules / autoApprove locked by default (R10).
        let locked = send_rpc_over_ws(
            &mut ws,
            &mut cipher,
            3,
            RpcRequest::AcpSetAutoApprove {
                session_id: "s1".into(),
                enabled: true,
            },
        )
        .await;
        match locked {
            RpcResult::Err { error } => {
                assert_eq!(error.code, ErrorCode::ForbiddenHighRiskLocked);
            }
            other => panic!("expected ForbiddenHighRiskLocked, got {other:?}"),
        }

        // Unlock persistent rules on desktop -> gate now passes (reaches session lookup -> NotFound).
        save_config(
            &db,
            &creds,
            MobileRemoteConfigUpdate {
                allow_persistent_rules: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        let unlocked = send_rpc_over_ws(
            &mut ws,
            &mut cipher,
            4,
            RpcRequest::AcpSetAutoApprove {
                session_id: "missing-session".into(),
                enabled: true,
            },
        )
        .await;
        match unlocked {
            RpcResult::Err { error } => {
                assert_eq!(error.code, ErrorCode::NotFound);
            }
            other => panic!("expected NotFound after unlocking high-risk gate, got {other:?}"),
        }

        // 5. Prompt Secrets red-line rejection (crafted raw RPC method) + heavy-config rejection.
        let secret_probe = serde_json::json!({
            "type": "request",
            "id": 5,
            "request": {
                "method": "answer_prompt_secret_approval",
                "params": { "approval_id": "fake", "accepted": true }
            }
        });
        let frame = cipher.encrypt_json(&secret_probe).unwrap();
        ws.send(Message::Binary(frame.into())).await.unwrap();
        let Message::Binary(resp_frame) = ws.next().await.unwrap().unwrap() else {
            panic!("expected binary response");
        };
        let wire: WireMessage = cipher.decrypt_json(&resp_frame).unwrap();
        match wire {
            WireMessage::Response {
                id: 5,
                result: RpcResult::Err { error },
            } => {
                assert_eq!(error.code, ErrorCode::ForbiddenSecretRedline);
            }
            other => panic!("expected ForbiddenSecretRedline, got {other:?}"),
        }

        // 6. Switch device to Readonly -> writes immediately rejected by backend authz gate.
        set_device_permission(&db, &device_id, DevicePermission::Readonly).unwrap();
        let ro_reject = send_rpc_over_ws(
            &mut ws,
            &mut cipher,
            6,
            RpcRequest::AcpSendPrompt {
                session_id: "s1".into(),
                text: "hello".into(),
                attachments: vec![],
            },
        )
        .await;
        match ro_reject {
            RpcResult::Err { error } => {
                assert_eq!(error.code, ErrorCode::ForbiddenReadOnly);
            }
            other => panic!("expected ForbiddenReadOnly, got {other:?}"),
        }

        // 7. Revoke device -> immediately terminates live connection and blocks reconnect.
        revoke_device(&db, &device_id, unix_now_secs()).unwrap();
        shared
            .connections
            .disconnect_device(&device_id, "device_revoked");
        // Live socket should close promptly.
        let closed = tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(Ok(msg)) = ws.next().await {
                if matches!(msg, Message::Close(_)) {
                    break;
                }
            }
        })
        .await;
        assert!(closed.is_ok(), "revoked connection must close promptly");

        // Reconnect attempt with revoked credentials must be rejected with DeviceRevoked.
        {
            let host_pub = shared.host_identity.public_identity();
            let (_hs, hello) =
                ClientHandshake::initiate(device_key.clone(), host_pub, unix_now_secs()).unwrap();
            let (mut ws3, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
            ws3.send(Message::Binary(
                serde_json::to_vec(&HandshakeMessage::ClientHello(hello))
                    .unwrap()
                    .into(),
            ))
            .await
            .unwrap();
            let Message::Binary(bytes) = ws3.next().await.unwrap().unwrap() else {
                panic!("expected Reject");
            };
            match serde_json::from_slice::<HandshakeMessage>(&bytes).unwrap() {
                HandshakeMessage::Reject { error } => {
                    assert_eq!(error.code, ErrorCode::DeviceRevoked);
                }
                other => panic!("expected DeviceRevoked, got {other:?}"),
            }
        }

        // Verify audit trail captured PairRejected, Paired, ForbiddenRejected, Connected, etc.
        let audits = list_audit(&db, 50).unwrap();
        assert!(audits
            .iter()
            .any(|a| a.event_kind == AuditEventKind::PairRejected && a.outcome == AuditOutcome::Denied));
        assert!(audits
            .iter()
            .any(|a| a.event_kind == AuditEventKind::Paired && a.outcome == AuditOutcome::Allowed));
        assert!(audits.iter().any(|a| {
            a.event_kind == AuditEventKind::ForbiddenRejected
                && a.reason_code == Some(ErrorCode::ForbiddenSecretRedline)
        }));
        assert!(audits.iter().any(|a| {
            a.event_kind == AuditEventKind::ForbiddenRejected
                && a.reason_code == Some(ErrorCode::ForbiddenReadOnly)
        }));

        server.shutdown().await;
    }

    #[tokio::test]
    async fn outbound_relay_bridge_forwards_e2ee_pairing_and_rpc_through_real_relay() {
        let (_db, _creds, shared) = test_host_shared();

        // Start a real stateless `cliora-mobile-relay` instance on ephemeral localhost port.
        let server_secret = b"test-relay-master-secret-32bytes!".to_vec();
        let room_id = "room-desktop-1".to_owned();
        let room_token = derive_room_token(&server_secret, &room_id);

        let relay_config = cliora_mobile_relay::RelayConfig::with_server_secret(
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
            server_secret,
        );
        let relay = cliora_mobile_relay::RelayServer::bind(relay_config)
            .await
            .expect("bind real relay");

        // Start desktop outbound relay bridge.
        let bridge = start_relay_bridge(
            relay.ws_url(),
            room_id.clone(),
            Zeroizing::new(room_token.to_vec()),
            shared.clone(),
        );

        // Wait until host registers on relay.
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            if bridge.status().state == "connected" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(bridge.status().state, "connected");

        // Issue a pairing ticket on desktop.
        let ticket = PairingTicket::issue(
            &shared.host_identity,
            "TestDesktop",
            vec![],
            Some(room_id.clone()),
            Some(B64_STD.encode(room_token.as_slice())),
            unix_now_secs(),
            300,
        )
        .unwrap();
        shared.tickets.lock().unwrap().insert(ticket.clone());

        // Connect mobile client to relay, register as Client, and run Pair + Handshake + HostStatus RPC!
        let (mut client_ws, _) = tokio_tungstenite::connect_async(&relay.ws_url())
            .await
            .expect("client connect relay");
        let client_reg = RelayRegister::build(
            room_token.as_slice(),
            &room_id,
            RelayRole::Client,
            Some("mobile-conn-1".to_owned()),
            unix_now_secs(),
            B64_STD.encode([9u8; 16]),
        )
        .unwrap();
        client_ws
            .send(Message::Binary(
                RelayFrame::Register(client_reg).encode().unwrap().into(),
            ))
            .await
            .unwrap();
        let Message::Binary(reg_resp) = client_ws.next().await.unwrap().unwrap() else {
            panic!("expected relay registered");
        };
        let RelayFrame::Registered(reg_info) = RelayFrame::decode(&reg_resp).unwrap() else {
            panic!("expected Registered frame");
        };
        assert!(reg_info.host_online);
        let conn_id = reg_info.conn_id;

        // Pair via relay Forward.
        let device_key = IdentityKeyPair::generate().unwrap();
        let pair_req = PairRequest::build(
            &ticket,
            &device_key,
            &[3u8; 32],
            "RelayedPhone",
            DevicePlatform::Android,
        )
        .unwrap();
        let fwd_pair = RelayFrame::Forward {
            conn_id: conn_id.clone(),
            payload: serde_json::to_vec(&HandshakeMessage::PairRequest(pair_req)).unwrap(),
        };
        client_ws
            .send(Message::Binary(fwd_pair.encode().unwrap().into()))
            .await
            .unwrap();

        let pair_resp_payload = loop {
            let Message::Binary(raw) = client_ws.next().await.unwrap().unwrap() else {
                panic!("expected binary");
            };
            if let RelayFrame::Forward { payload, .. } = RelayFrame::decode(&raw).unwrap() {
                break payload;
            }
        };
        let HandshakeMessage::PairResponse(pair_resp) =
            serde_json::from_slice(&pair_resp_payload).unwrap()
        else {
            panic!("expected PairResponse over relay");
        };
        let host_pub = ticket.host_public_identity().unwrap();
        pair_resp
            .verify(&host_pub, &device_key.public_identity(), &ticket.ticket_id)
            .unwrap();

        // Mutual X25519+Ed25519 handshake over relay.
        let (client_hs, client_hello) =
            ClientHandshake::initiate(device_key.clone(), host_pub, unix_now_secs()).unwrap();
        client_ws
            .send(Message::Binary(
                RelayFrame::Forward {
                    conn_id: conn_id.clone(),
                    payload: serde_json::to_vec(&HandshakeMessage::ClientHello(client_hello))
                        .unwrap(),
                }
                .encode()
                .unwrap()
                .into(),
            ))
            .await
            .unwrap();
        let sh_payload = loop {
            let Message::Binary(raw) = client_ws.next().await.unwrap().unwrap() else {
                panic!("expected binary");
            };
            if let RelayFrame::Forward { payload, .. } = RelayFrame::decode(&raw).unwrap() {
                break payload;
            }
        };
        let HandshakeMessage::ServerHello(server_hello) =
            serde_json::from_slice(&sh_payload).unwrap()
        else {
            panic!("expected ServerHello");
        };
        let (finish, mut cipher, _) = client_hs.process_server_hello(&server_hello).unwrap();
        client_ws
            .send(Message::Binary(
                RelayFrame::Forward {
                    conn_id: conn_id.clone(),
                    payload: serde_json::to_vec(&HandshakeMessage::ClientFinish(finish)).unwrap(),
                }
                .encode()
                .unwrap()
                .into(),
            ))
            .await
            .unwrap();

        // Encrypted HostStatus RPC over relay!
        let enc_req = cipher
            .encrypt_json(&WireMessage::Request {
                id: 77,
                request: RpcRequest::HostStatus,
            })
            .unwrap();
        client_ws
            .send(Message::Binary(
                RelayFrame::Forward {
                    conn_id: conn_id.clone(),
                    payload: enc_req,
                }
                .encode()
                .unwrap()
                .into(),
            ))
            .await
            .unwrap();

        let enc_resp = loop {
            let Message::Binary(raw) = client_ws.next().await.unwrap().unwrap() else {
                panic!("expected binary");
            };
            if let RelayFrame::Forward { payload, .. } = RelayFrame::decode(&raw).unwrap() {
                break payload;
            }
        };
        let wire: WireMessage = cipher.decrypt_json(&enc_resp).unwrap();
        match wire {
            WireMessage::Response {
                id: 77,
                result: RpcResult::Ok {
                    data: RpcResponse::HostStatus(status),
                },
            } => {
                assert_eq!(status.transport, TransportKind::Relay);
                assert_eq!(status.host_name, "TestDesktop");
            }
            other => panic!("unexpected relayed RPC response: {other:?}"),
        }

        // Verify relayed revocation immediately pushes encrypted HostShuttingDown { reason: "device_revoked" }!
        let relayed_dev_id = device_key.public_identity().device_id();
        revoke_device(&shared.db, &relayed_dev_id, unix_now_secs()).unwrap();
        shared
            .connections
            .disconnect_device(&relayed_dev_id, "device_revoked");
        let revoke_frame = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let Message::Binary(raw) = client_ws.next().await.unwrap().unwrap() else {
                    panic!("expected binary");
                };
                if let RelayFrame::Forward { payload, .. } = RelayFrame::decode(&raw).unwrap() {
                    break payload;
                }
            }
        })
        .await
        .expect("relayed client receives immediate revocation frame");
        let revoke_wire: WireMessage = cipher.decrypt_json(&revoke_frame).unwrap();
        match revoke_wire {
            WireMessage::Event {
                event: mobile_protocol::RemoteEvent::HostShuttingDown { reason },
                ..
            } => {
                assert_eq!(reason, "device_revoked");
            }
            other => panic!("expected HostShuttingDown revocation event over relay, got {other:?}"),
        }

        bridge.shutdown().await;
        relay.shutdown().await;
    }

    #[tokio::test]
    async fn webhook_ntfy_bark_desensitized_payloads_throttle_and_nonblocking_failure() {
        let db = Arc::new(Database::open(Path::new(":memory:")).unwrap());
        let creds = MemoryCredentials::default();

        // Spin up a minimal local HTTP capture server for Webhook, ntfy, and Bark.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let captured = Arc::new(Mutex::new(Vec::<String>::new()));
        let cap_clone = Arc::clone(&captured);
        let server_task = tokio::spawn(async move {
            for _ in 0..3 {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = vec![0u8; 8192];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                cap_clone
                    .lock()
                    .unwrap()
                    .push(String::from_utf8_lossy(&buf[..n]).into_owned());
                let _ = socket
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                    .await;
            }
        });

        for (kind, path, name) in [
            (NotifyChannelKind::Webhook, "/webhook", "My Webhook"),
            (NotifyChannelKind::Ntfy, "/ntfy", "My ntfy"),
            (NotifyChannelKind::Bark, "/bark", "My Bark"),
        ] {
            save_notify_channel(
                &db,
                &creds,
                NotifyChannelDraft {
                    channel_id: None,
                    kind,
                    name: name.into(),
                    endpoint_url: format!("http://{addr}{path}"),
                    credential: Some("test-channel-token".into()),
                    enabled: true,
                    events: vec![NotifyEventType::Approval],
                },
            )
            .unwrap();
        }
        // Add one intentionally broken channel pointing to an unreachable port (non-blocking failure).
        let broken = save_notify_channel(
            &db,
            &creds,
            NotifyChannelDraft {
                channel_id: None,
                kind: NotifyChannelKind::Webhook,
                name: "Broken".into(),
                endpoint_url: "http://127.0.0.1:1/unreachable".into(),
                credential: None,
                enabled: true,
                events: vec![NotifyEventType::Approval],
            },
        )
        .unwrap();

        let notification = DesensitizedNotification::new_sanitized(
            NotifyEventType::Approval,
            "host-1",
            "DevMac",
            Some("sess-1".into()),
            Some("Fix bug with {{cliora-secret:prod_key}}\nsecret line"),
            Some("cliora"),
            Some("codex"),
            unix_now_secs(),
            "1 pending approval",
        );
        assert!(!notification.has_unsafe_content());

        let results = dispatch_to_matching_channels(&db, &creds, &notification).await;
        assert_eq!(results.len(), 4);
        assert_eq!(results.iter().filter(|r| r.ok).count(), 3);
        assert_eq!(results.iter().filter(|r| !r.ok).count(), 1);

        let _ = tokio::time::timeout(Duration::from_secs(2), server_task).await;
        let requests = captured.lock().unwrap().clone();
        assert_eq!(requests.len(), 3);
        for raw_req in &requests {
            assert!(!raw_req.contains("prod_key"));
            assert!(!raw_req.contains("{{cliora-secret:"));
            assert!(raw_req.contains("Authorization: Bearer test-channel-token") || raw_req.contains("authorization: Bearer test-channel-token"));
        }

        // Broken channel recorded readable failure without blocking the other 3 channels.
        let channels = list_notify_channels(&db).unwrap();
        let broken_row = channels
            .iter()
            .find(|c| c.channel_id == broken.channel_id)
            .unwrap();
        assert_eq!(broken_row.last_status.as_deref(), Some("failed"));
        assert!(broken_row.last_error.is_some());

        // Throttle suppresses rapid duplicate notifications for same (session, event_type).
        let throttle = NotificationThrottle::new(Duration::from_secs(15));
        let t0 = Instant::now();
        assert!(throttle.allow("sess-1", NotifyEventType::Approval, t0));
        assert!(!throttle.allow("sess-1", NotifyEventType::Approval, t0 + Duration::from_secs(5)));
        assert!(throttle.allow("sess-1", NotifyEventType::Failure, t0 + Duration::from_secs(5)));
        assert!(throttle.allow("sess-1", NotifyEventType::Approval, t0 + Duration::from_secs(16)));
    }

    #[cfg(unix)]
    #[test]
    fn pty_replay_offset_and_width_ownership_enforced() {
        use mobile_protocol::PtyWidthOwner;
        let _pty_guard = crate::session_host::lock_for_tests();
        let (db, _creds, _shared) = test_host_shared();
        let ctx = RpcContext {
            db: Arc::clone(&db),
            app: None,
            device_id: "dev-mobile-1".into(),
            device_name: "Phone1".into(),
            transport: TransportKind::Lan,
        };
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();

        let dir = tempfile::tempdir().unwrap();
        let plan = crate::launch::LaunchPlan {
            resume_native_id: None,
            interaction: crate::launch::InteractionMode::Terminal,
            acp: None,
            initial_prompt: None,
            account_version: None,
            account_context: None,
            tool_id: "codex".into(),
            project_id: None,
            directory: dir.path().to_path_buf(),
            mode: crate::adapters::LaunchMode::Normal,
            terminal: crate::launch::TerminalId::Workbench,
            executable: std::path::PathBuf::from("/bin/sh"),
            cli_args: vec!["-c".into(), "echo CLIORA_MOBILE_PTY_READY; sleep 3".into()],
            environment: vec![],
            session_markers: &[],
            credential: None,
            remote_session_id: None,
            remote_end_args: None,
            protocol: crate::acp::ProtocolPreference::Auto,
            session_environment: crate::acp::SessionEnvironment::default(),
            remote_target: None,
        };
        let started = crate::session_host::start(plan, None).expect("start test pty");
        let sid = started.session_id.expect("session id");
        crate::session_host::wait_for_replay(&sid, "CLIORA_MOBILE_PTY_READY")
            .expect("pty output captured");

        rt.block_on(async {
            // Initial full replay starts with Desktop ownership.
            let r1 = dispatch_rpc(
                ctx.clone(),
                RpcRequest::PtyReplay {
                    session_id: sid.clone(),
                    after_offset: None,
                },
            )
            .await;
            let end_offset = match r1 {
                RpcResult::Ok {
                    data: RpcResponse::PtyReplay(p),
                } => {
                    assert_eq!(p.owner, PtyWidthOwner::Desktop);
                    let decoded = B64_STD.decode(&p.data_base64).unwrap();
                    assert!(String::from_utf8_lossy(&decoded).contains("CLIORA_MOBILE_PTY_READY"));
                    p.end_offset
                }
                other => panic!("unexpected pty replay: {other:?}"),
            };

            // Delta replay from `end_offset` is non-truncated and empty.
            let r2 = dispatch_rpc(
                ctx.clone(),
                RpcRequest::PtyReplay {
                    session_id: sid.clone(),
                    after_offset: Some(end_offset),
                },
            )
            .await;
            match r2 {
                RpcResult::Ok {
                    data: RpcResponse::PtyReplay(p),
                } => {
                    assert!(!p.truncated);
                    assert_eq!(p.start_offset, end_offset);
                }
                other => panic!("unexpected delta replay: {other:?}"),
            }

            // Mobile resize while Desktop owns width MUST be rejected with Conflict (R6).
            let conflict = dispatch_rpc(
                ctx.clone(),
                RpcRequest::PtyResize {
                    session_id: sid.clone(),
                    cols: 42,
                    rows: 20,
                },
            )
            .await;
            match conflict {
                RpcResult::Err { error } => assert_eq!(error.code, ErrorCode::Conflict),
                other => panic!("expected Conflict while Desktop owns width, got {other:?}"),
            }

            // Mobile explicitly takes width ownership -> resize succeeds and broadcasts grid.
            let took = dispatch_rpc(
                ctx.clone(),
                RpcRequest::PtySetWidthMode {
                    session_id: sid.clone(),
                    take_control: true,
                    cols: Some(42),
                    rows: Some(20),
                },
            )
            .await;
            match took {
                RpcResult::Ok {
                    data: RpcResponse::PtyGrid(grid),
                } => {
                    assert_eq!(grid.cols, 42);
                    assert_eq!(grid.rows, 20);
                    assert_eq!(
                        grid.owner,
                        PtyWidthOwner::Mobile {
                            device_id: "dev-mobile-1".into()
                        }
                    );
                }
                other => panic!("expected PtyGrid after taking control, got {other:?}"),
            }

            // Subsequent mobile resize while owning width succeeds.
            let resized = dispatch_rpc(
                ctx.clone(),
                RpcRequest::PtyResize {
                    session_id: sid.clone(),
                    cols: 50,
                    rows: 22,
                },
            )
            .await;
            match resized {
                RpcResult::Ok {
                    data: RpcResponse::PtyGrid(grid),
                } => {
                    assert_eq!(grid.cols, 50);
                    assert_eq!(grid.rows, 22);
                }
                other => panic!("expected PtyGrid after resize, got {other:?}"),
            }

            // Desktop automatic `session_host::resize` MUST NOT overwrite mobile-owned width (R6).
            crate::session_host::resize(&sid, 120, 40).expect("desktop resize no-op while mobile owns");
            let unchanged = crate::session_host::grid_state(&sid).unwrap();
            assert_eq!((unchanged.cols, unchanged.rows), (50, 22));
            assert_eq!(
                unchanged.owner,
                PtyWidthOwner::Mobile {
                    device_id: "dev-mobile-1".into()
                }
            );
        });

        // Releasing mobile width owner (e.g. on disconnect or readonly downgrade) restores Desktop ownership.
        crate::session_host::release_mobile_width_owner("dev-mobile-1");
        let grid = crate::session_host::grid_state(&sid).unwrap();
        assert_eq!(grid.owner, PtyWidthOwner::Desktop);

        // Once Desktop owns width again, desktop resize takes effect normally.
        crate::session_host::resize(&sid, 100, 30).expect("desktop resize succeeds after release");
        let after_desktop = crate::session_host::grid_state(&sid).unwrap();
        assert_eq!((after_desktop.cols, after_desktop.rows), (100, 30));

        let _ = crate::session_host::close(&sid);
    }

    #[tokio::test]
    async fn concurrent_approval_idempotency_and_acp_catchup() {
        let (db, _creds, _shared) = test_host_shared();
        let ctx = RpcContext {
            db: Arc::clone(&db),
            app: None,
            device_id: "dev-mobile-1".into(),
            device_name: "Phone1".into(),
            transport: TransportKind::Lan,
        };

        // 1. Verify synthetic catch-up returns NotFound cleanly for absent ACP session.
        for seq in 1..=5u64 {
            crate::mobile_remote::events::record_acp_event_for_test(
                "synthetic-acp",
                seq,
                serde_json::json!({ "seq": seq, "kind": "status" }),
            );
        }
        let missing = dispatch_rpc(
            ctx.clone(),
            RpcRequest::AcpCatchUp {
                session_id: "synthetic-acp".into(),
                after_seq: 2,
            },
        )
        .await;
        assert!(matches!(
            missing,
            RpcResult::Err { error } if error.code == ErrorCode::NotFound
        ));
        crate::mobile_remote::events::forget_acp_session("synthetic-acp");

        // 2. Test live ACP session seq catch-up & concurrent approval idempotency.
        // We exercise `AcpCatchUpPayload` directly on an in-memory mock ACP agent pipe.
        {
            use crate::acp::{AcpIo, AcpStart, ProtocolPreference, SessionEnvironment};
            use crate::adapters::{AcpCommand, LaunchMode};
            use std::io::{BufRead, BufReader, Write};

            // Keep an active event subscriber so `publish_acp_event` populates the catch-up ring buffer.
            let _event_sub = crate::mobile_remote::events::subscribe();

            let (c2s_r, c2s_w) = os_pipe::pipe_pair();
            let (s2c_r, mut s2c_w) = os_pipe::pipe_pair();

            let agent_thread = std::thread::spawn(move || {
                let mut reader = BufReader::new(c2s_r);
                let mut line = String::new();
                while reader.read_line(&mut line).unwrap_or(0) > 0 {
                    let msg: serde_json::Value =
                        serde_json::from_str(&line).unwrap_or(serde_json::Value::Null);
                    line.clear();
                    let method = msg["method"].as_str().unwrap_or("");
                    let id = msg["id"].clone();
                    if method == "initialize" {
                        let reply = serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "protocolVersion": 1,
                                "agentCapabilities": {},
                                "agentInfo": { "name": "mock-agent", "version": "1.0" }
                            }
                        });
                        let _ = writeln!(s2c_w, "{reply}");
                        let _ = s2c_w.flush();
                    } else if method == "session/new" {
                        let reply = serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": { "sessionId": "native-1" }
                        });
                        let _ = writeln!(s2c_w, "{reply}");
                        let _ = s2c_w.flush();
                    } else if method == "session/prompt" {
                        // Emit a permission request during the active turn to test concurrent approval idempotency!
                        let perm = serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": 999,
                            "method": "session/request_permission",
                            "params": {
                                "sessionId": "native-1",
                                "toolCall": {
                                    "toolCallId": "tc-1",
                                    "title": "Run tests",
                                    "kind": "execute",
                                    "status": "pending"
                                },
                                "options": [
                                    { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" }
                                ]
                            }
                        });
                        let _ = writeln!(s2c_w, "{perm}");
                        let _ = s2c_w.flush();
                    } else if msg.get("id") == Some(&serde_json::json!(999)) {
                        // Permission answered -> finish the prompt cleanly.
                        let done = serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": 3,
                            "result": { "stopReason": "end_turn" }
                        });
                        let _ = writeln!(s2c_w, "{done}");
                        let _ = s2c_w.flush();
                    }
                }
            });

            let dir = tempfile::tempdir().unwrap();
            let spec = AcpStart {
                tool_id: "codex".into(),
                project_id: None,
                directory: dir.path().to_path_buf(),
                mode: LaunchMode::Normal,
                command: AcpCommand {
                    program: std::path::PathBuf::new(),
                    args: vec![],
                    environment: vec![],
                    remove_environment: vec![],
                    origin: "test",
                    yolo: None,
                    yolo_mode: None,
                },
                environment: vec![],
                remove_environment: vec![],
                credential: None,
                session_markers: &[],
                initial_prompt: None,
                resume_native_id: None,
                timeout: Duration::from_secs(5),
                yolo_mode: None,
                protocol: ProtocolPreference::V1Only,
                session_environment: SessionEnvironment::default(),
                endpoint: None,
                remote_target: None,
                ssh_owner: None,
            };
            let io = AcpIo {
                reader: Box::new(s2c_r),
                writer: Box::new(c2s_w),
                diagnostics: None,
                shutdown: Some(Box::new(|| {})),
            };
            let snap = crate::acp::open(spec, io).expect("open mock acp session");
            let sid = snap.id.clone();

            // Send a prompt via mobile RPC to start a turn (triggers mock agent's permission request).
            let sent = dispatch_rpc(
                ctx.clone(),
                RpcRequest::AcpSendPrompt {
                    session_id: sid.clone(),
                    text: "Run tests please".into(),
                    attachments: vec![],
                },
            )
            .await;
            assert!(matches!(
                sent,
                RpcResult::Ok {
                    data: RpcResponse::ActionAck(ack)
                } if ack.settled
            ));

            // Wait for the permission card to arrive in pending.
            let mut req_id = None;
            let deadline = Instant::now() + Duration::from_secs(3);
            while Instant::now() < deadline {
                if let Ok(cur) = crate::acp::snapshot(&sid) {
                    if let Some(first) = cur.pending.first() {
                        req_id = Some(first.clone());
                        break;
                    }
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            let req_id = req_id.expect("permission request arrived");

            // ACP seq catch-up returns Delta with recent events!
            let catchup = dispatch_rpc(
                ctx.clone(),
                RpcRequest::AcpCatchUp {
                    session_id: sid.clone(),
                    after_seq: snap.seq,
                },
            )
            .await;
            match catchup {
                RpcResult::Ok {
                    data: RpcResponse::AcpCatchUp(AcpCatchUpPayload::Delta { events, latest_seq, .. }),
                } => {
                    assert!(latest_seq >= snap.seq);
                    assert!(!events.is_empty());
                }
                other => panic!("expected AcpCatchUp Delta, got {other:?}"),
            }

            // Concurrent / duplicate approval submission: first settles, second returns `already_settled: true`!
            let first = dispatch_rpc(
                ctx.clone(),
                RpcRequest::AcpRespondPermission {
                    session_id: sid.clone(),
                    request_id: req_id.clone(),
                    option_id: Some("allow_once".into()),
                    cancelled: false,
                },
            )
            .await;
            match first {
                RpcResult::Ok {
                    data: RpcResponse::ActionAck(ack),
                } => {
                    assert!(ack.settled);
                    assert!(!ack.already_settled);
                }
                other => panic!("expected first approval settled, got {other:?}"),
            }

            let second = dispatch_rpc(
                ctx.clone(),
                RpcRequest::AcpRespondPermission {
                    session_id: sid.clone(),
                    request_id: req_id,
                    option_id: Some("allow_once".into()),
                    cancelled: false,
                },
            )
            .await;
            match second {
                RpcResult::Ok {
                    data: RpcResponse::ActionAck(ack),
                } => {
                    assert!(!ack.settled);
                    assert!(ack.already_settled);
                }
                other => panic!("expected second approval already_settled, got {other:?}"),
            }

            let _ = crate::acp::close(&sid);
            let _ = agent_thread.join();
        }
    }

    #[tokio::test]
    async fn review_regressions_launch_catalog_remote_envelopes_quota_capability_and_notifications() {
        use crate::mobile_remote::attention::{AttentionTracker, BackendAttentionSnapshot};
        use crate::mobile_remote::events::InternalSignal;
        use crate::mobile_remote::network::build_endpoint_candidates;
        use crate::mobile_remote::rpc_handler::{build_attach_remote_envelope, build_launch_envelope};
        use crate::mobile_remote::{config_update_requires_restart, plan_offline_notifications};
        use mobile_protocol::{
            AttentionItem, AttentionKind, RemoteLaunchInteraction, RemoteLaunchMode,
            RemoteLaunchRequest, SecretApprovalReadonlyNotice, SessionKind,
        };

        let (db, _creds, _shared) = test_host_shared();

        // 1. Seed a local Git project + SSH remote target + SSH remote project for LaunchCatalog & launch/attach tests.
        let repo_dir = tempfile::tempdir().unwrap();
        let status = std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(repo_dir.path())
            .status()
            .unwrap();
        assert!(status.success());
        std::fs::write(repo_dir.path().join("README.md"), "hello\n").unwrap();
        assert!(std::process::Command::new("git")
            .args(["-c", "user.email=t@t", "-c", "user.name=t", "add", "."])
            .current_dir(repo_dir.path())
            .status()
            .unwrap()
            .success());
        assert!(std::process::Command::new("git")
            .args(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"])
            .current_dir(repo_dir.path())
            .status()
            .unwrap()
            .success());

        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO projects (id, name, path, preferred_tool, last_opened)
                 VALUES ('local-p1', 'LocalRepo', ?1, NULL, 100)",
                rusqlite::params![repo_dir.path().to_string_lossy().to_string()],
            )
            .map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO remote_targets
                   (id, name, host, port, user_name, auth_method, identity_file, ssh_config, default_path, enabled, created_at, updated_at)
                 VALUES ('ssh-prod', 'ProdBox', 'prod.example.test', 22, 'dev', 'agent', NULL, NULL, '/srv/app', 1, 100, 100)",
                [],
            )
            .map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO remote_projects
                   (id, target_id, name, path, preferred_tool, updated_at)
                 VALUES ('rp-1', 'ssh-prod', 'ProdApp', '/srv/app', NULL, 100)",
                [],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
        .unwrap();

        let ctx = RpcContext {
            db: Arc::clone(&db),
            app: None,
            device_id: "dev-1".into(),
            device_name: "Phone".into(),
            transport: TransportKind::Lan,
        };

        // LaunchCatalog includes local Git worktrees AND remote SSH projects.
        let catalog_res = dispatch_rpc(ctx.clone(), RpcRequest::LaunchCatalog).await;
        match catalog_res {
            RpcResult::Ok {
                data: RpcResponse::LaunchCatalog(cat),
            } => {
                let local = cat
                    .projects
                    .iter()
                    .find(|p| p["id"] == "local-p1")
                    .expect("local project listed");
                assert!(local["worktrees"].as_array().is_some_and(|w| !w.is_empty()));
                let remote_proj = cat
                    .projects
                    .iter()
                    .find(|p| p["id"] == "rp-1" && p["isRemote"] == true)
                    .expect("remote project listed in catalog");
                assert_eq!(remote_proj["remoteProjectKey"], "remote:rp-1");
                let target = cat
                    .remote_targets
                    .iter()
                    .find(|t| t["id"] == "ssh-prod")
                    .expect("remote target listed");
                assert_eq!(target["projects"][0]["remoteProjectKey"], "remote:rp-1");
            }
            other => panic!("unexpected LaunchCatalog: {other:?}"),
        }

        // AttachRemoteSession envelope prefixes unprefixed projectId with `remote:`.
        let attach_env = build_attach_remote_envelope(
            &db,
            "ssh-prod",
            "cliora-rs-1",
            &serde_json::json!({
                "toolId": "codex",
                "projectId": "rp-1",
                "directory": "/srv/app",
                "mode": "normal",
                "interaction": "terminal"
            }),
        )
        .expect("attach envelope");
        assert_eq!(attach_env.request.project_id.as_deref(), Some("remote:rp-1"));
        assert_eq!(
            attach_env.request.remote_intent,
            Some(crate::launch::RemoteLaunchIntent::Reattach {
                remote_session_id: "cliora-rs-1".into()
            })
        );

        // Remote SSH Terminal history resume maps to `RemoteLaunchIntent::Conversation`, NOT `envelope.resume_native_id`.
        let remote_term_resume = build_launch_envelope(
            &db,
            RemoteLaunchRequest {
                tool_id: "codex".into(),
                interaction: RemoteLaunchInteraction::Terminal,
                project_id: None,
                workspace_id: None,
                repository_id: None,
                directory: Some("/srv/app".into()),
                worktree_path: None,
                target_id: Some("ssh-prod".into()),
                preset_id: None,
                mode: RemoteLaunchMode::Normal,
                initial_prompt: None,
                resume_native_id: Some("thread-123".into()),
            },
        )
        .expect("remote terminal resume envelope");
        assert_eq!(remote_term_resume.request.project_id.as_deref(), Some("remote:rp-1"));
        assert!(remote_term_resume.resume_native_id.is_none());
        assert_eq!(
            remote_term_resume.request.remote_intent,
            Some(crate::launch::RemoteLaunchIntent::Conversation {
                native_id: "thread-123".into()
            })
        );

        // Seed an indexed local `history_sessions` row where internal `id != native_id`.
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO history_sessions (
                    id, tool, source_key, source_path, source_fingerprint, native_id,
                    title, cwd, model, started_at, updated_at, messages_json, usage_json,
                    message_count, usage_count, partial, stale, favorite, project_id
                 ) VALUES (
                    'hashed-internal-row-id', 'codex', 'codex:/tmp/r.jsonl#native-thread-9',
                    '/tmp/r.jsonl', 'fp-1', 'native-thread-9', 'Indexed Chat', ?1, 'gpt-5',
                    100, 200, '[]', '[]', 0, 0, 0, 0, 0, 'local-p1'
                 )",
                rusqlite::params![repo_dir.path().to_string_lossy().to_string()],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
        .unwrap();
        assert_eq!(
            crate::history::unique_session_id(&db, "codex", "native-thread-9").unwrap(),
            Some("hashed-internal-row-id".into())
        );

        // Local Terminal history resume MUST preserve `native_id` in `request.session_id`
        // (not replace it with internal `history_sessions.id`), leaving `envelope.resume_native_id` None.
        let local_term_resume = build_launch_envelope(
            &db,
            RemoteLaunchRequest {
                tool_id: "codex".into(),
                interaction: RemoteLaunchInteraction::Terminal,
                project_id: Some("local-p1".into()),
                workspace_id: None,
                repository_id: None,
                directory: None,
                worktree_path: None,
                target_id: None,
                preset_id: None,
                mode: RemoteLaunchMode::Normal,
                initial_prompt: None,
                resume_native_id: Some("native-thread-9".into()),
            },
        )
        .expect("local terminal resume envelope");
        assert!(local_term_resume.resume_native_id.is_none());
        assert_eq!(
            local_term_resume.request.session_id.as_deref(),
            Some("native-thread-9")
        );

        // 2. Overview quota strictly classifies adapters by `official_usage()` (not local history association).
        let overview = dispatch_rpc(ctx, RpcRequest::OverviewSnapshot).await;
        match overview {
            RpcResult::Ok {
                data: RpcResponse::OverviewSnapshot(snap),
            } => {
                let find_quota = |tool: &str| {
                    snap.quota_items
                        .iter()
                        .find(|q| q["toolId"] == tool)
                        .unwrap_or_else(|| panic!("missing quota entry for {tool}"))
                };
                assert_eq!(find_quota("claude_code")["supported"], true);
                assert_eq!(find_quota("codex")["supported"], true);
                assert_eq!(find_quota("open_code")["supported"], false);
                assert_eq!(find_quota("open_code")["status"], "unsupported");
                assert_eq!(find_quota("cline")["supported"], false);
                assert_eq!(find_quota("cline")["status"], "unsupported");
                assert_eq!(find_quota("kiro")["supported"], false);
                assert_eq!(find_quota("cursor")["supported"], false);
                for adapter in crate::adapters::Registry::builtins().iter() {
                    let q = find_quota(adapter.id());
                    let expected_supported = adapter.official_usage().is_some();
                    assert_eq!(q["supported"], expected_supported, "adapter {}", adapter.id());
                }
            }
            other => panic!("unexpected OverviewSnapshot: {other:?}"),
        }

        // 3. Relay token rotation triggers restart even when `has_relay_token` stays true.
        let mut prev_cfg = crate::mobile_remote::storage::MobileRemoteConfig {
            enabled: true,
            relay_url: "wss://relay.example.test/ws".into(),
            relay_room_id: "room-1".into(),
            has_relay_token: true,
            ..Default::default()
        };
        let saved_cfg = prev_cfg.clone();
        assert!(!config_update_requires_restart(&prev_cfg, &saved_cfg, false));
        assert!(config_update_requires_restart(&prev_cfg, &saved_cfg, true));

        // 4. Relay endpoint candidate is NOT advertised when `has_relay_token == false`.
        prev_cfg.has_relay_token = false;
        let eps_without_token = build_endpoint_candidates(&prev_cfg, Some(37219));
        assert!(!eps_without_token.iter().any(|e| e.kind == TransportKind::Relay));
        prev_cfg.has_relay_token = true;
        let eps_with_token = build_endpoint_candidates(&prev_cfg, Some(37219));
        assert!(eps_with_token.iter().any(|e| e.kind == TransportKind::Relay));

        // 5. Offline notification planner respects `cfg.enabled` and never drops concurrent Attention items.
        let mut tracker = AttentionTracker::default();
        let attn = BackendAttentionSnapshot {
            items: vec![AttentionItem {
                item_id: "acp:s2:approval".into(),
                kind: AttentionKind::Approval,
                session_id: Some("s2".into()),
                session_kind: SessionKind::Acp,
                host_label: "local".into(),
                target_id: None,
                title: "Build".into(),
                project_name: Some("cliora".into()),
                tool_id: Some("codex".into()),
                summary: "1 pending approval".into(),
                pending_count: 1,
                expires_at: None,
                updated_at: 100,
                secret_aliases: vec![],
            }],
            secret_notices: vec![],
            running_count: 0,
        };

        let disabled_cfg = crate::mobile_remote::storage::MobileRemoteConfig {
            enabled: false,
            ..Default::default()
        };
        assert!(plan_offline_notifications(
            &disabled_cfg,
            0,
            &mut tracker,
            &attn,
            &InternalSignal::AttentionDirty,
            None,
            100,
        )
        .is_empty());

        // Reset tracker and test enabled + AcpTurnCompleted concurrent with new Approval: BOTH emitted!
        let mut tracker = AttentionTracker::default();
        let enabled_cfg = crate::mobile_remote::storage::MobileRemoteConfig {
            enabled: true,
            host_id: "h1".into(),
            host_name: "DevHost".into(),
            ..Default::default()
        };
        let planned = plan_offline_notifications(
            &enabled_cfg,
            0,
            &mut tracker,
            &attn,
            &InternalSignal::AcpTurnCompleted {
                session_id: "s1".into(),
            },
            Some((Some("Chat 1".into()), Some("codex".into()), Some("cliora".into()))),
            100,
        );
        assert_eq!(planned.len(), 2);
        assert!(planned.iter().any(|n| n.event_type == NotifyEventType::Approval));
        assert!(planned.iter().any(|n| n.event_type == NotifyEventType::Completed));

        // SecretOpened concurrent with a new Failure emits SecretDesktopOnly (once) + Failure.
        let attn2 = BackendAttentionSnapshot {
            items: vec![
                attn.items[0].clone(),
                AttentionItem {
                    item_id: "secret:src:200:0".into(),
                    kind: AttentionKind::SecretDesktopOnly,
                    session_id: None,
                    session_kind: SessionKind::SecretPrompt,
                    host_label: "local".into(),
                    target_id: None,
                    title: "Codex".into(),
                    project_name: None,
                    tool_id: None,
                    summary: "Desktop secret approval required".into(),
                    pending_count: 1,
                    expires_at: Some(200),
                    updated_at: 105,
                    secret_aliases: vec!["api-key".into()],
                },
                AttentionItem {
                    item_id: "acp:s3:failure".into(),
                    kind: AttentionKind::Failure,
                    session_id: Some("s3".into()),
                    session_kind: SessionKind::Acp,
                    host_label: "local".into(),
                    target_id: None,
                    title: "Failed".into(),
                    project_name: None,
                    tool_id: Some("codex".into()),
                    summary: "ACP session failed".into(),
                    pending_count: 1,
                    expires_at: None,
                    updated_at: 105,
                    secret_aliases: vec![],
                },
            ],
            secret_notices: vec![SecretApprovalReadonlyNotice {
                aliases: vec!["api-key".into()],
                source: "Codex".into(),
                expires_at: 200,
                session_id: None,
            }],
            running_count: 0,
        };
        let planned2 = plan_offline_notifications(
            &enabled_cfg,
            0,
            &mut tracker,
            &attn2,
            &InternalSignal::SecretOpened(SecretApprovalReadonlyNotice {
                aliases: vec!["api-key".into()],
                source: "Codex".into(),
                expires_at: 200,
                session_id: None,
            }),
            None,
            105,
        );
        assert_eq!(
            planned2
                .iter()
                .filter(|n| n.event_type == NotifyEventType::SecretDesktopOnly)
                .count(),
            1
        );
        assert_eq!(
            planned2
                .iter()
                .filter(|n| n.event_type == NotifyEventType::Failure)
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn persistent_permission_options_locked_for_single_and_batch_until_desktop_enables() {
        use std::io::{BufRead, BufReader, Write};
        use std::time::{Duration, Instant};

        use crate::acp::{AcpIo, AcpStart, ProtocolPreference, SessionEnvironment};
        use crate::adapters::{AcpCommand, LaunchMode};
        use crate::mobile_remote::rpc_handler::{dispatch_rpc, RpcContext};
        use crate::mobile_remote::storage::{
            list_audit, load_config, save_config, MobileRemoteConfigUpdate,
        };
        use mobile_protocol::{
            AuditEventKind, AuditOutcome, BatchPermissionDecision, ErrorCode, RpcRequest,
            RpcResponse, RpcResult, TransportKind,
        };

        let (db, creds, _shared) = test_host_shared();
        // Ensure allow_persistent_rules is false (default).
        let cfg = load_config(&db).unwrap();
        assert!(!cfg.allow_persistent_rules);

        let ctx = RpcContext {
            db: db.clone(),
            app: None,
            device_id: "dev-control-perm".into(),
            device_name: "Pixel".into(),
            transport: TransportKind::Lan,
        };

        let (c2s_r, c2s_w) = os_pipe::pipe_pair();
        let (s2c_r, mut s2c_w) = os_pipe::pipe_pair();

        let agent_thread = std::thread::spawn(move || {
            let mut reader = BufReader::new(c2s_r);
            let mut line = String::new();
            let mut answered = 0usize;
            while reader.read_line(&mut line).unwrap_or(0) > 0 {
                let raw = std::mem::take(&mut line);
                let Ok(msg) = serde_json::from_str::<serde_json::Value>(&raw) else {
                    continue;
                };
                let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");
                let id = msg.get("id").cloned();
                if method == "initialize" {
                    let reply = serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "protocolVersion": 1,
                            "agentCapabilities": {},
                            "agentInfo": { "name": "mock-perm-agent", "version": "1.0" }
                        }
                    });
                    let _ = writeln!(s2c_w, "{reply}");
                    let _ = s2c_w.flush();
                } else if method == "session/new" {
                    let reply = serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": { "sessionId": "native-perm-1" }
                    });
                    let _ = writeln!(s2c_w, "{reply}");
                    let _ = s2c_w.flush();
                } else if method == "session/prompt" {
                    // Emit two pending permission cards offering allow_once, allow_always, and reject_always
                    // using custom optionIds so backend must inspect `option.kind`.
                    for (perm_id, tc_id) in [(901, "tc-perm-1"), (902, "tc-perm-2")] {
                        let perm = serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": perm_id,
                            "method": "session/request_permission",
                            "params": {
                                "sessionId": "native-perm-1",
                                "toolCall": {
                                    "toolCallId": tc_id,
                                    "title": format!("Tool {tc_id}"),
                                    "kind": "execute",
                                    "status": "pending"
                                },
                                "options": [
                                    { "optionId": "opt-once", "name": "Allow once", "kind": "allow_once" },
                                    { "optionId": "opt-always", "name": "Allow always", "kind": "allow_always" },
                                    { "optionId": "opt-reject-always", "name": "Reject always", "kind": "reject_always" }
                                ]
                            }
                        });
                        let _ = writeln!(s2c_w, "{perm}");
                        let _ = s2c_w.flush();
                    }
                } else if matches!(id, Some(ref v) if v == &serde_json::json!(901) || v == &serde_json::json!(902)) {
                    answered += 1;
                    if answered >= 2 {
                        let done = serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": 3,
                            "result": { "stopReason": "end_turn" }
                        });
                        let _ = writeln!(s2c_w, "{done}");
                        let _ = s2c_w.flush();
                    }
                }
            }
        });

        let dir = tempfile::tempdir().unwrap();
        let spec = AcpStart {
            tool_id: "codex".into(),
            project_id: None,
            directory: dir.path().to_path_buf(),
            mode: LaunchMode::Normal,
            command: AcpCommand {
                program: std::path::PathBuf::new(),
                args: vec![],
                environment: vec![],
                remove_environment: vec![],
                origin: "test",
                yolo: None,
                yolo_mode: None,
            },
            environment: vec![],
            remove_environment: vec![],
            credential: None,
            session_markers: &[],
            initial_prompt: None,
            resume_native_id: None,
            timeout: Duration::from_secs(5),
            yolo_mode: None,
            protocol: ProtocolPreference::V1Only,
            session_environment: SessionEnvironment::default(),
            endpoint: None,
            remote_target: None,
            ssh_owner: None,
        };
        let io = AcpIo {
            reader: Box::new(s2c_r),
            writer: Box::new(c2s_w),
            diagnostics: None,
            shutdown: Some(Box::new(|| {})),
        };
        let snap = crate::acp::open(spec, io).expect("open mock acp session");
        let sid = snap.id.clone();

        let sent = dispatch_rpc(
            ctx.clone(),
            RpcRequest::AcpSendPrompt {
                session_id: sid.clone(),
                text: "Trigger two permissions".into(),
                attachments: vec![],
            },
        )
        .await;
        assert!(matches!(sent, RpcResult::Ok { .. }));

        // Wait until both permission cards arrive.
        let mut pending_ids = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            if let Ok(cur) = crate::acp::snapshot(&sid) {
                if cur.pending.len() >= 2 {
                    pending_ids = cur.pending.clone();
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(pending_ids.len(), 2, "both permission requests arrived");
        let req1 = pending_ids[0].clone();
        let req2 = pending_ids[1].clone();

        // 1. Single allow_always rejected when allow_persistent_rules = false.
        let denied_allow = dispatch_rpc(
            ctx.clone(),
            RpcRequest::AcpRespondPermission {
                session_id: sid.clone(),
                request_id: req1.clone(),
                option_id: Some("opt-always".into()),
                cancelled: false,
            },
        )
        .await;
        assert!(matches!(
            denied_allow,
            RpcResult::Err { ref error } if error.code == ErrorCode::ForbiddenHighRiskLocked
        ));

        // 2. Single reject_always also rejected when allow_persistent_rules = false.
        let denied_reject = dispatch_rpc(
            ctx.clone(),
            RpcRequest::AcpRespondPermission {
                session_id: sid.clone(),
                request_id: req1.clone(),
                option_id: Some("opt-reject-always".into()),
                cancelled: false,
            },
        )
        .await;
        assert!(matches!(
            denied_reject,
            RpcResult::Err { ref error } if error.code == ErrorCode::ForbiddenHighRiskLocked
        ));

        // 3. Batch containing [allow_once, allow_always] fails atomically WITHOUT settling req1!
        let denied_batch = dispatch_rpc(
            ctx.clone(),
            RpcRequest::AcpRespondBatchPermission {
                session_id: sid.clone(),
                decisions: vec![
                    BatchPermissionDecision {
                        request_id: req1.clone(),
                        option_id: Some("opt-once".into()),
                        cancelled: false,
                    },
                    BatchPermissionDecision {
                        request_id: req2.clone(),
                        option_id: Some("opt-always".into()),
                        cancelled: false,
                    },
                ],
            },
        )
        .await;
        assert!(matches!(
            denied_batch,
            RpcResult::Err { ref error } if error.code == ErrorCode::ForbiddenHighRiskLocked
        ));

        // Both cards must still be pending (atomic rejection did not partially settle req1).
        let after_denied = crate::acp::snapshot(&sid).unwrap();
        assert_eq!(after_denied.pending.len(), 2);

        // Verify ForbiddenRejected / ForbiddenHighRiskLocked audit entries were recorded.
        let audits = list_audit(&db, 20).unwrap();
        assert!(audits.iter().any(|entry| {
            entry.event_kind == AuditEventKind::ForbiddenRejected
                && entry.outcome == AuditOutcome::Denied
                && entry.reason_code == Some(ErrorCode::ForbiddenHighRiskLocked)
                && entry.action.as_deref() == Some("acp_respond_permission")
        }));
        assert!(audits.iter().any(|entry| {
            entry.event_kind == AuditEventKind::ForbiddenRejected
                && entry.outcome == AuditOutcome::Denied
                && entry.reason_code == Some(ErrorCode::ForbiddenHighRiskLocked)
                && entry.action.as_deref() == Some("acp_respond_batch_permission")
        }));

        // 4. allow_once on req1 succeeds even while allow_persistent_rules = false.
        let once_ok = dispatch_rpc(
            ctx.clone(),
            RpcRequest::AcpRespondPermission {
                session_id: sid.clone(),
                request_id: req1.clone(),
                option_id: Some("opt-once".into()),
                cancelled: false,
            },
        )
        .await;
        assert!(matches!(
            once_ok,
            RpcResult::Ok {
                data: RpcResponse::ActionAck(ack)
            } if ack.settled
        ));

        // 5. After desktop explicitly enables allow_persistent_rules, allow_always on req2 succeeds.
        save_config(
            &db,
            &creds,
            MobileRemoteConfigUpdate {
                allow_persistent_rules: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        let always_ok = dispatch_rpc(
            ctx.clone(),
            RpcRequest::AcpRespondPermission {
                session_id: sid.clone(),
                request_id: req2.clone(),
                option_id: Some("opt-always".into()),
                cancelled: false,
            },
        )
        .await;
        assert!(matches!(
            always_ok,
            RpcResult::Ok {
                data: RpcResponse::ActionAck(ack)
            } if ack.settled
        ));

        let _ = crate::acp::close(&sid);
        let _ = agent_thread.join();
    }

    #[test]
    fn relay_room_token_base64_threshold_matches_mobile_relay_16_byte_minimum() {
        use base64::engine::general_purpose::STANDARD as B64_STD;
        use base64::Engine as _;
        use crate::mobile_remote::storage::{load_relay_room_token, CRED_RELAY_TOKEN};
        use mobile_protocol::{
            compute_relay_register_mac, verify_relay_register_mac, RelayRegister, RelayRole,
            PROTOCOL_NAME,
        };

        let creds = MemoryCredentials::default();

        // 1. 16-char Base64-shaped passphrase ("cliorarelaytoken" decodes to 12 bytes < 16)
        // must stay raw UTF-8 bytes so it matches mobile-relay's MIN_DECODED_B64_TOKEN_LEN = 16.
        creds.put(CRED_RELAY_TOKEN, "cliorarelaytoken").unwrap();
        let loaded = load_relay_room_token(&creds).unwrap().unwrap();
        assert_eq!(loaded.bytes.as_slice(), b"cliorarelaytoken");
        assert_eq!(
            B64_STD.decode(loaded.b64.as_str()).unwrap(),
            b"cliorarelaytoken"
        );

        // Verify HMAC auth computed by desktop matches relay verifying with raw UTF-8 passphrase.
        let now = 1_700_000_000u64;
        let nonce_b64 = B64_STD.encode([7u8; 16]);
        let auth_mac = compute_relay_register_mac(
            loaded.bytes.as_slice(),
            "host-room-1",
            RelayRole::Host,
            None,
            now,
            &nonce_b64,
        )
        .unwrap();
        let register = RelayRegister {
            protocol: PROTOCOL_NAME.to_owned(),
            room_id: "host-room-1".to_owned(),
            role: RelayRole::Host,
            conn_id: None,
            timestamp: now,
            nonce_b64,
            auth_mac_b64: auth_mac,
        };
        assert!(verify_relay_register_mac(b"cliorarelaytoken", &register, now, 300).is_ok());

        // 2. 12-char Base64-shaped passphrase ("mysecret1234" decodes to 9 bytes < 16) stays raw UTF-8.
        creds.put(CRED_RELAY_TOKEN, "mysecret1234").unwrap();
        let loaded_12 = load_relay_room_token(&creds).unwrap().unwrap();
        assert_eq!(loaded_12.bytes.as_slice(), b"mysecret1234");

        // 3. 32-byte Base64 token (44 chars, decodes to 32 bytes >= 16) decodes to the 32 raw bytes.
        let raw_32 = [0xA5u8; 32];
        let b64_32 = B64_STD.encode(raw_32);
        creds.put(CRED_RELAY_TOKEN, &b64_32).unwrap();
        let loaded_32 = load_relay_room_token(&creds).unwrap().unwrap();
        assert_eq!(loaded_32.bytes.as_slice(), &raw_32);
        assert_eq!(loaded_32.b64.as_str(), b64_32);

        // 4. 16-byte Base64 token (24 chars, decodes to 16 bytes >= 16) decodes to the 16 raw bytes.
        let raw_16 = [0x3Cu8; 16];
        let b64_16 = B64_STD.encode(raw_16);
        creds.put(CRED_RELAY_TOKEN, &b64_16).unwrap();
        let loaded_16 = load_relay_room_token(&creds).unwrap().unwrap();
        assert_eq!(loaded_16.bytes.as_slice(), &raw_16);
    }

    mod os_pipe {
        use std::io::{self, Read, Write};
        use std::sync::mpsc;

        pub struct PipeReader {
            rx: mpsc::Receiver<Vec<u8>>,
            buf: Vec<u8>,
            pos: usize,
        }

        pub struct PipeWriter {
            tx: mpsc::Sender<Vec<u8>>,
        }

        pub fn pipe_pair() -> (PipeReader, PipeWriter) {
            let (tx, rx) = mpsc::channel();
            (
                PipeReader {
                    rx,
                    buf: Vec::new(),
                    pos: 0,
                },
                PipeWriter { tx },
            )
        }

        impl Read for PipeReader {
            fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
                if self.pos >= self.buf.len() {
                    match self.rx.recv() {
                        Ok(next) => {
                            self.buf = next;
                            self.pos = 0;
                        }
                        Err(_) => return Ok(0),
                    }
                }
                let avail = &self.buf[self.pos..];
                let take = avail.len().min(out.len());
                out[..take].copy_from_slice(&avail[..take]);
                self.pos += take;
                Ok(take)
            }
        }

        impl Write for PipeWriter {
            fn write(&mut self, data: &[u8]) -> io::Result<usize> {
                self.tx
                    .send(data.to_vec())
                    .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "closed"))?;
                Ok(data.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }
    }
}
