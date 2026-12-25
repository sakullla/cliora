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
pub mod diagnose;
pub mod events;
pub mod git_bridge;
pub mod network;
pub mod notify;
pub mod qr;
pub mod relay_client;
pub mod rpc_handler;
pub mod server;
pub mod session;
pub mod storage;
pub mod tunnel;
pub mod web_assets;
pub mod webpush;
pub mod workspace_bridge;

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use mobile_protocol::{
    AttentionKind, AuditEventKind, AuditOutcome, DesensitizedNotification, DevicePermission,
    EndpointCandidate, NotifyEventType, PairingTicket, PairingTicketStore,
    SecretApprovalReadonlyNotice, DEFAULT_PAIRING_TTL_SECS,
};
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde::Serialize;
use tauri::AppHandle;
use tokio::sync::mpsc;

use crate::credentials::{AppCredentialStore, CredentialStore};
use crate::database::Database;
use crate::mobile_remote::attention::{collect_live_attention_with_db, AttentionTracker};
use crate::mobile_remote::authz::AuthzCache;
use crate::mobile_remote::diagnose::{run_diagnosis, MobileRemoteDiagnosis};
use crate::mobile_remote::events::{
    emit_desktop_changed, InternalSignal, MobileRemoteChangedEvent,
};
use crate::mobile_remote::network::{
    build_endpoint_candidates_with_topology, detect_tailscale_info, discover_local_ipv4s,
    invalidate_tailscale_cache, normalize_ws_url, select_best_web_base_url,
    start_mdns_advertiser, MdnsAdvertiserHandle, MdnsStatus, TailscaleInfo,
};
use crate::mobile_remote::notify::{
    dispatch_offline_nonblocking, send_test_channel, NotificationThrottle, NotifyDeliveryResult,
};
use crate::mobile_remote::qr::render_qr_svg;
use crate::mobile_remote::relay_client::{
    start_relay_bridge, RelayBridgeHandle, RelayBridgeStatus,
};
use crate::mobile_remote::server::{start_direct_server, DirectServerHandle};
use crate::mobile_remote::session::{
    generate_short_code, ActiveConnectionInfo, ActiveConnections, HostShared, ShortCodeEntry,
    ShortCodeStore,
};
use crate::mobile_remote::storage::{
    delete_notify_channel, ensure_host_identity, list_audit, list_devices, list_notify_channels,
    load_config, load_relay_room_token, record_audit, revoke_device, save_config,
    save_notify_channel, set_device_permission, unix_now_secs, MobileRemoteConfig,
    MobileRemoteConfigUpdate, NotifyChannelDraft, NotifyChannelRecord, PairedDeviceRecord,
};
use crate::mobile_remote::tunnel::{
    idle_quick_tunnel_status, spawn_quick_tunnel, QuickTunnelHandle, QuickTunnelStatus,
};
use crate::mobile_remote::web_assets::has_embedded_web_bundle;
use crate::mobile_remote::webpush::{
    clear_all_subscriptions, desktop_web_push_summary, DesktopWebPushSummary,
};
use crate::secrets::approval::{self, ReadonlyObservation};

/// Issued single-use pairing ticket payload returned to desktop Settings & handoff QR views.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IssuedPairingTicket {
    pub ticket_id: String,
    pub uri: String,
    pub qr_svg: String,
    pub app_target: Option<String>,
    pub relay_web_url: Option<String>,
    pub relay_web_qr_svg: Option<String>,
    pub web_url: String,
    pub web_qr_svg: String,
    pub short_code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_session_kind: Option<String>,
    pub host_id: String,
    pub host_name: String,
    pub host_fingerprint: String,
    pub endpoints: Vec<EndpointCandidate>,
    pub issued_at: u64,
    pub expires_at: u64,
    pub ttl_seconds: u64,
}

/// Complete runtime status payload rendered by desktop Settings `mobile` category & status capsule.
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
    pub quick_tunnel: QuickTunnelStatus,
    pub tailscale: TailscaleInfo,
    pub mdns: MdnsStatus,
    pub web_push: DesktopWebPushSummary,
    pub web_bundle_embedded: bool,
    pub active_connections: Vec<ActiveConnectionInfo>,
    pub active_device_count: usize,
    pub paired_device_count: usize,
    pub pending_secret_approvals: usize,
}

struct RuntimeSlot {
    app: Option<AppHandle>,
    tickets: Arc<Mutex<PairingTicketStore>>,
    short_codes: Arc<Mutex<ShortCodeStore>>,
    connections: Arc<ActiveConnections>,
    authz_cache: Arc<AuthzCache>,
    bound_port: Arc<Mutex<Option<u16>>>,
    quick_tunnel_url: Arc<Mutex<Option<String>>>,
    quick_tunnel_gen: u64,
    throttle: Arc<NotificationThrottle>,
    direct_server: Option<DirectServerHandle>,
    relay_bridge: Option<RelayBridgeHandle>,
    quick_tunnel: Option<QuickTunnelHandle>,
    mdns_advertiser: Option<MdnsAdvertiserHandle>,
    listen_error: Option<String>,
}

impl Default for RuntimeSlot {
    fn default() -> Self {
        Self {
            app: None,
            tickets: Arc::new(Mutex::new(PairingTicketStore::new())),
            short_codes: Arc::new(Mutex::new(ShortCodeStore::new())),
            connections: Arc::new(ActiveConnections::default()),
            authz_cache: Arc::new(crate::mobile_remote::authz::AuthzCache::default()),
            bound_port: Arc::new(Mutex::new(None)),
            quick_tunnel_url: Arc::new(Mutex::new(None)),
            quick_tunnel_gen: 0,
            throttle: Arc::new(NotificationThrottle::default()),
            direct_server: None,
            relay_bridge: None,
            quick_tunnel: None,
            mdns_advertiser: None,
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
/// Runs database, credential store and subprocess work off the async workers. All remote
/// sockets and every IPC reply share those few threads.
async fn off_runtime<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|_| "后台操作意外中断，请重试".to_owned())?
}

async fn host_identity(db: &Arc<Database>) -> Result<(mobile_protocol::IdentityKeyPair, MobileRemoteConfig), String> {
    let db = Arc::clone(db);
    off_runtime(move || ensure_host_identity(&db, &AppCredentialStore)).await
}

async fn status_off_runtime(db: Arc<Database>) -> Result<MobileRemoteStatus, String> {
    off_runtime(move || get_status(&db)).await
}

/// `handle_internal_signal` on a blocking thread. The coordinator waits for it, so signals keep
/// their order.
async fn coordinate(
    app: &AppHandle,
    connections: &Arc<ActiveConnections>,
    throttle: &Arc<NotificationThrottle>,
    mut tracker: AttentionTracker,
    signal: InternalSignal,
) -> AttentionTracker {
    let (app, connections, throttle) = (app.clone(), Arc::clone(connections), Arc::clone(throttle));
    tokio::task::spawn_blocking(move || {
        handle_internal_signal(&app, &connections, &throttle, &mut tracker, signal);
        tracker
    })
    .await
    .unwrap_or_default()
}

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
        const ATTENTION_DEBOUNCE: Duration = Duration::from_millis(50);
        let mut pending_dirty = false;
        let debounce_sleep = tokio::time::sleep(Duration::from_secs(3600));
        tokio::pin!(debounce_sleep);

        loop {
            tokio::select! {
                maybe_signal = signal_rx.recv() => {
                    let Some(signal) = maybe_signal else {
                        break;
                    };
                    match signal {
                        InternalSignal::AttentionDirty => {
                            if !pending_dirty {
                                pending_dirty = true;
                                debounce_sleep
                                    .as_mut()
                                    .reset(tokio::time::Instant::now() + ATTENTION_DEBOUNCE);
                            }
                        }
                        urgent => {
                            pending_dirty = false;
                            tracker = coordinate(
                                &coordinator_app,
                                &connections,
                                &throttle,
                                std::mem::take(&mut tracker),
                                urgent,
                            )
                            .await;
                        }
                    }
                }
                _ = &mut debounce_sleep, if pending_dirty => {
                    pending_dirty = false;
                    tracker = coordinate(
                        &coordinator_app,
                        &connections,
                        &throttle,
                        std::mem::take(&mut tracker),
                        InternalSignal::AttentionDirty,
                    )
                    .await;
                }
            }
        }
    });

    // Lightweight OS sleep/wake & network interface watcher (R5, R6):
    // detects wall-clock wake jumps (>15s) or local IP changes to accelerate relay reconnection
    // and refresh mDNS advertisements automatically.
    let watcher_app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut last_wall = unix_now_secs();
        let mut last_mono = Instant::now();
        let mut last_ips = discover_local_ipv4s();
        let mut ticker = tokio::time::interval(Duration::from_secs(5));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        ticker.tick().await;

        loop {
            ticker.tick().await;
            let now_wall = unix_now_secs();
            let now_mono = Instant::now();
            let wall_delta = now_wall.saturating_sub(last_wall);
            let mono_delta = now_mono.saturating_duration_since(last_mono).as_secs();
            let wake_detected = wall_delta > mono_delta.saturating_add(15);
            last_wall = now_wall;
            last_mono = now_mono;

            let current_ips = discover_local_ipv4s();
            let ips_changed = current_ips != last_ips;
            if ips_changed {
                last_ips = current_ips.clone();
            }

            if !wake_detected && !ips_changed {
                continue;
            }

            invalidate_tailscale_cache();
            let current_lan_ip = current_ips
                .iter()
                .find(|(kind, _)| *kind == mobile_protocol::TransportKind::Lan)
                .map(|(_, ip)| ip.to_string());

            let should_emit = if let Ok(mut slot) = runtime().lock() {
                let mut active = false;
                if let Some(bridge) = slot.relay_bridge.as_ref() {
                    bridge.notify_network_or_wake();
                    active = true;
                }
                if ips_changed {
                    let advertised_ip = slot
                        .mdns_advertiser
                        .as_ref()
                        .and_then(|m| m.status().advertised_ip);
                    let bound_port = slot.bound_port.lock().ok().and_then(|p| *p);
                    if advertised_ip != current_lan_ip {
                        if let (Some(port), Some(db)) =
                            (bound_port, crate::commands::app_database(&watcher_app))
                        {
                            if let Ok(cfg) = load_config(&db) {
                                if cfg.enabled && cfg.mdns_enabled {
                                    if let Some(mut old_mdns) = slot.mdns_advertiser.take() {
                                        old_mdns.stop_nonblocking();
                                    }
                                    slot.mdns_advertiser = start_mdns_advertiser(
                                        &cfg.host_id,
                                        &cfg.host_name,
                                        port,
                                    );
                                    active = true;
                                }
                            }
                        }
                    }
                }
                active || slot.direct_server.is_some()
            } else {
                false
            };

            if should_emit {
                emit_desktop_changed(
                    Some(&watcher_app),
                    MobileRemoteChangedEvent::simple("status_changed"),
                );
            }
        }
    });

    // Apply persisted config (starts WS server, relay bridge, and keep-awake if enabled).
    let startup_app = app.clone();
    tauri::async_runtime::spawn(async move {
        // The first open migrates the database.
        let opener = startup_app.clone();
        let opened = tokio::task::spawn_blocking(move || crate::commands::app_database(&opener)).await;
        if let Ok(Some(db)) = opened {
            let _ = apply_runtime_state(db, Some(startup_app)).await;
        }
    });
}

fn shutdown_runtime_slot(slot: &mut RuntimeSlot) {
    slot.connections.disconnect_all("desktop_exiting");
    if let Some(mut direct) = slot.direct_server.take() {
        direct.stop_nonblocking();
    }
    if let Some(mut relay) = slot.relay_bridge.take() {
        relay.stop_nonblocking();
    }
    if let Some(mut tunnel) = slot.quick_tunnel.take() {
        slot.quick_tunnel_gen = slot.quick_tunnel_gen.wrapping_add(1);
        tunnel.stop_nonblocking();
    }
    if let Some(mut mdns) = slot.mdns_advertiser.take() {
        mdns.stop_nonblocking();
    }
    if let Ok(mut codes) = slot.short_codes.lock() {
        codes.clear();
    }
    if let Ok(mut qt_url) = slot.quick_tunnel_url.lock() {
        *qt_url = None;
    }
    if let Ok(mut bp) = slot.bound_port.lock() {
        *bp = None;
    }
    slot.listen_error = None;
}

/// Cleanly stop all remote listeners, relay bridge, quick tunnel, active clients, and keep-awake hold on app exit.
pub fn shutdown() {
    approval::set_readonly_observer(None);
    events::register_signal_sender(None);
    crate::power::set_remote_keep_awake(false);

    if let Ok(mut slot) = runtime().lock() {
        shutdown_runtime_slot(&mut slot);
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

    let entry_url = (!cfg.companion_entry_url.trim().is_empty())
        .then_some(cfg.companion_entry_url.as_str());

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
        out.push(
            DesensitizedNotification::new_sanitized(
                event_type,
                &cfg.host_id,
                &cfg.host_name,
                item.session_id.clone(),
                Some(&item.title),
                item.project_name.as_deref(),
                item.tool_id.as_deref(),
                now,
                &item.summary,
            )
            .with_companion_entry_url(entry_url),
        );
    }

    match signal {
        InternalSignal::AcpTurnCompleted { session_id } => {
            let (title, tool_id, project_name) = completed_meta.unwrap_or((None, None, None));
            out.push(
                DesensitizedNotification::new_sanitized(
                    NotifyEventType::Completed,
                    &cfg.host_id,
                    &cfg.host_name,
                    Some(session_id.clone()),
                    title.as_deref(),
                    project_name.as_deref(),
                    tool_id.as_deref(),
                    now,
                    "Turn completed",
                )
                .with_companion_entry_url(entry_url),
            );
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
            out.push(
                DesensitizedNotification::new_sanitized(
                    NotifyEventType::SecretDesktopOnly,
                    &cfg.host_id,
                    &cfg.host_name,
                    notice.session_id.clone(),
                    Some(&notice.source),
                    None,
                    None,
                    now,
                    &summary,
                )
                .with_companion_entry_url(entry_url),
            );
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
    let (host_identity, config) = host_identity(&db).await?;
    let host_fingerprint = host_identity.public_identity().fingerprint();

    // Stop any previous handles cleanly before re-binding or disabling.
    let (old_direct, old_relay, old_tunnel, shared, emit_app) = {
        let mut slot = runtime()
            .lock()
            .map_err(|_| "远程控制运行态锁不可用".to_owned())?;
        if app.is_some() {
            slot.app = app.clone();
        }
        let prev_port = slot.bound_port.lock().ok().and_then(|p| *p);
        let old_direct = slot.direct_server.take();
        let old_relay = slot.relay_bridge.take();
        if let Some(mut old_mdns) = slot.mdns_advertiser.take() {
            old_mdns.stop_nonblocking();
        }
        let should_stop_tunnel = !config.enabled || prev_port != Some(config.bind_port);
        let old_tunnel = if should_stop_tunnel {
            slot.quick_tunnel_gen = slot.quick_tunnel_gen.wrapping_add(1);
            if let Ok(mut qt_url) = slot.quick_tunnel_url.lock() {
                *qt_url = None;
            }
            slot.quick_tunnel.take()
        } else {
            None
        };
        slot.listen_error = None;
        if !config.enabled {
            slot.connections.disconnect_all("service_disabled");
            if let Ok(mut store) = slot.tickets.lock() {
                *store = PairingTicketStore::new();
            }
            if let Ok(mut codes) = slot.short_codes.lock() {
                codes.clear();
            }
        }
        let shared = HostShared {
            db: Arc::clone(&db),
            app: slot.app.clone(),
            host_identity: Arc::new(host_identity),
            tickets: Arc::clone(&slot.tickets),
            short_codes: Arc::clone(&slot.short_codes),
            connections: Arc::clone(&slot.connections),
            authz_cache: Arc::clone(&slot.authz_cache),
            bound_port: Arc::clone(&slot.bound_port),
            quick_tunnel_url: Arc::clone(&slot.quick_tunnel_url),
            web_root_override: None,
        };
        let emit_app = slot.app.clone();
        (old_direct, old_relay, old_tunnel, shared, emit_app)
    };

    if let Some(tunnel) = old_tunnel {
        tunnel.shutdown().await;
    }
    if let Some(direct) = old_direct {
        direct.shutdown().await;
    }
    if let Some(relay) = old_relay {
        relay.shutdown().await;
    }

    if !config.enabled {
        crate::power::set_remote_keep_awake(false);
        emit_desktop_changed(
            emit_app.as_ref(),
            MobileRemoteChangedEvent::simple("status_changed"),
        );
        return off_runtime(move || build_status(&db, config, host_fingerprint)).await;
    }

    crate::power::set_remote_keep_awake(config.keep_awake);

    let bind_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), config.bind_port);
    let direct_result = start_direct_server(bind_addr, shared.clone()).await;

    let relay_handle = if !config.relay_url.trim().is_empty()
        && !config.relay_room_id.trim().is_empty()
    {
        match (
            normalize_ws_url(&config.relay_url),
            off_runtime(|| load_relay_room_token(&AppCredentialStore)).await.ok().flatten(),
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

    let failed_direct_tunnel = {
        let mut slot = runtime()
            .lock()
            .map_err(|_| "远程控制运行态锁不可用".to_owned())?;
        let orphan_tunnel = apply_direct_server_result(&mut slot, direct_result);
        slot.relay_bridge = relay_handle;
        let bound_port = slot.bound_port.lock().ok().and_then(|p| *p);
        if config.mdns_enabled {
            if let Some(port) = bound_port {
                slot.mdns_advertiser =
                    start_mdns_advertiser(&config.host_id, &config.host_name, port);
            }
        }
        orphan_tunnel
    };

    if let Some(tunnel) = failed_direct_tunnel {
        tunnel.shutdown().await;
    }

    emit_desktop_changed(
        emit_app.as_ref(),
        MobileRemoteChangedEvent::simple("status_changed"),
    );

    off_runtime(move || build_status(&db, config, host_fingerprint)).await
}

/// Apply the outcome of `start_direct_server` to `RuntimeSlot`.
///
/// If binding the local listener failed, returns any still-running `QuickTunnelHandle` so the
/// caller shuts it down outside the lock instead of advertising a broken tunnel URL.
fn apply_direct_server_result(
    slot: &mut RuntimeSlot,
    direct_result: Result<DirectServerHandle, String>,
) -> Option<QuickTunnelHandle> {
    match direct_result {
        Ok(handle) => {
            slot.direct_server = Some(handle);
            slot.listen_error = None;
            None
        }
        Err(err) => {
            slot.listen_error = Some(err);
            slot.quick_tunnel_gen = slot.quick_tunnel_gen.wrapping_add(1);
            if let Ok(mut qt_url) = slot.quick_tunnel_url.lock() {
                *qt_url = None;
            }
            slot.quick_tunnel.take()
        }
    }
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
    let quick_tunnel = slot
        .quick_tunnel
        .as_ref()
        .map(QuickTunnelHandle::status)
        .unwrap_or_else(idle_quick_tunnel_status);
    let quick_tunnel_url = slot
        .quick_tunnel
        .as_ref()
        .and_then(QuickTunnelHandle::public_url);
    let active_connections = slot.connections.list();
    let active_device_count = {
        let mut unique = std::collections::HashSet::new();
        for conn in &active_connections {
            unique.insert(conn.device_id.as_str());
        }
        unique.len()
    };
    let mdns = slot
        .mdns_advertiser
        .as_ref()
        .map(MdnsAdvertiserHandle::status)
        .unwrap_or_default();
    let effective_port = bound_port.unwrap_or(config.bind_port);
    drop(slot);

    let tailscale = detect_tailscale_info(effective_port);
    let endpoints = build_endpoint_candidates_with_topology(
        &config,
        bound_port,
        quick_tunnel_url.as_deref(),
        Some(&tailscale),
    );
    let web_push = desktop_web_push_summary(db, &AppCredentialStore);

    Ok(MobileRemoteStatus {
        config,
        host_fingerprint,
        running,
        listen_addr,
        listen_error,
        endpoints,
        relay,
        quick_tunnel,
        tailscale,
        mdns,
        web_push,
        web_bundle_embedded: has_embedded_web_bundle(),
        active_connections,
        active_device_count,
        paired_device_count,
        pending_secret_approvals,
    })
}

pub fn clear_web_push_subscriptions(db: &Database) -> Result<usize, String> {
    clear_all_subscriptions(db, &AppCredentialStore)
}

// --- Desktop Settings Command Handlers ---

pub fn get_status(db: &Database) -> Result<MobileRemoteStatus, String> {
    let (identity, config) = ensure_host_identity(db, &AppCredentialStore)?;
    let fingerprint = identity.public_identity().fingerprint();
    build_status(db, config, fingerprint)
}

pub(crate) fn config_update_requires_full_restart(
    prev: &MobileRemoteConfig,
    saved: &MobileRemoteConfig,
) -> bool {
    prev.enabled != saved.enabled
        || prev.bind_port != saved.bind_port
        || prev.mdns_enabled != saved.mdns_enabled
        || prev.host_name != saved.host_name
}

pub(crate) fn config_update_requires_relay_only_restart(
    prev: &MobileRemoteConfig,
    saved: &MobileRemoteConfig,
    relay_token_updated: bool,
) -> bool {
    !config_update_requires_full_restart(prev, saved)
        && saved.enabled
        && (prev.relay_url != saved.relay_url
            || prev.relay_room_id != saved.relay_room_id
            || prev.has_relay_token != saved.has_relay_token
            || relay_token_updated)
}

#[cfg(test)]
pub(crate) fn config_update_requires_restart(
    prev: &MobileRemoteConfig,
    saved: &MobileRemoteConfig,
    relay_token_updated: bool,
) -> bool {
    config_update_requires_full_restart(prev, saved)
        || config_update_requires_relay_only_restart(prev, saved, relay_token_updated)
}

/// Smoothly rebuild ONLY the outbound relay bridge without restarting the local direct listener
/// or disconnecting active LAN/Tailscale/Tunnel devices (R5).
async fn restart_relay_bridge_only(
    db: Arc<Database>,
    app: Option<AppHandle>,
) -> Result<MobileRemoteStatus, String> {
    let _apply_guard = apply_lock().lock().await;
    let (host_identity, config) = host_identity(&db).await?;
    let host_fingerprint = host_identity.public_identity().fingerprint();

    let (old_relay, shared, emit_app) = {
        let mut slot = runtime()
            .lock()
            .map_err(|_| "远程控制运行态锁不可用".to_owned())?;
        if app.is_some() {
            slot.app = app.clone();
        }
        let old_relay = slot.relay_bridge.take();
        let shared = HostShared {
            db: Arc::clone(&db),
            app: slot.app.clone(),
            host_identity: Arc::new(host_identity),
            tickets: Arc::clone(&slot.tickets),
            short_codes: Arc::clone(&slot.short_codes),
            connections: Arc::clone(&slot.connections),
            authz_cache: Arc::clone(&slot.authz_cache),
            bound_port: Arc::clone(&slot.bound_port),
            quick_tunnel_url: Arc::clone(&slot.quick_tunnel_url),
            web_root_override: None,
        };
        let emit_app = slot.app.clone();
        (old_relay, shared, emit_app)
    };

    if let Some(relay) = old_relay {
        relay.shutdown().await;
    }

    let relay_handle = if config.enabled
        && !config.relay_url.trim().is_empty()
        && !config.relay_room_id.trim().is_empty()
    {
        match (
            normalize_ws_url(&config.relay_url),
            off_runtime(|| load_relay_room_token(&AppCredentialStore)).await.ok().flatten(),
        ) {
            (Some(ws_url), Some(token)) => Some(start_relay_bridge(
                ws_url,
                config.relay_room_id.clone(),
                token.bytes,
                shared,
            )),
            _ => None,
        }
    } else {
        None
    };

    if let Ok(mut slot) = runtime().lock() {
        slot.relay_bridge = relay_handle;
    }

    emit_desktop_changed(
        emit_app.as_ref(),
        MobileRemoteChangedEvent::simple("status_changed"),
    );

    off_runtime(move || build_status(&db, config, host_fingerprint)).await
}

pub async fn update_config(
    db: Arc<Database>,
    app: Option<AppHandle>,
    update: MobileRemoteConfigUpdate,
) -> Result<MobileRemoteStatus, String> {
    let relay_token_updated = update.relay_token.is_some();
    let (db, prev, saved) = off_runtime(move || {
        let prev = load_config(&db)?;
        let saved = save_config(&db, &AppCredentialStore, update)?;
        Ok((db, prev, saved))
    })
    .await?;

    if config_update_requires_full_restart(&prev, &saved) {
        return apply_runtime_state(db, app).await;
    }
    if config_update_requires_relay_only_restart(&prev, &saved, relay_token_updated) {
        if saved.enabled {
            crate::power::set_remote_keep_awake(saved.keep_awake);
        }
        if prev.allow_persistent_rules != saved.allow_persistent_rules {
            if let Ok(slot) = runtime().lock() {
                slot.connections
                    .notify_device_policy(None, None, saved.allow_persistent_rules, &db);
            }
        }
        return restart_relay_bridge_only(db, app).await;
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

    let emit_app = app.or_else(|| runtime().lock().ok().and_then(|s| s.app.clone()));
    emit_desktop_changed(
        emit_app.as_ref(),
        MobileRemoteChangedEvent::simple("status_changed"),
    );

    status_off_runtime(db).await
}

/// Start the optional isolated `cloudflared` quick tunnel forwarding to the active desktop port.
///
/// Registers the spawned `QuickTunnelHandle` (with `state: "starting"`) into `RuntimeSlot` BEFORE
/// awaiting stderr URL readiness and releases `APPLY_LOCK` during the wait so `stop_quick_tunnel`,
/// `update_config(enabled: false)`, and `mobile_remote::shutdown()` can cancel and reap the process
/// group immediately without blocking.
pub async fn start_quick_tunnel_service(
    db: Arc<Database>,
    app: Option<AppHandle>,
) -> Result<MobileRemoteStatus, String> {
    let (my_gen, ready) = {
        let _apply_guard = apply_lock().lock().await;
        let config_db = Arc::clone(&db);
        let cfg = off_runtime(move || load_config(&config_db)).await?;
        if !cfg.enabled {
            return Err("请先开启“手机远程控制”服务后再启动快捷隧道".to_owned());
        }

        let (old_tunnel, bound_port, shared_url, effective_app) = {
            let mut slot = runtime()
                .lock()
                .map_err(|_| "远程控制运行态锁不可用".to_owned())?;
            if app.is_some() {
                slot.app = app.clone();
            }
            let port = slot
                .bound_port
                .lock()
                .ok()
                .and_then(|p| *p)
                .ok_or_else(|| "本地远程监听服务尚未就绪，请先检查端口状态".to_owned())?;
            slot.quick_tunnel_gen = slot.quick_tunnel_gen.wrapping_add(1);
            let old = slot.quick_tunnel.take();
            if let Ok(mut url) = slot.quick_tunnel_url.lock() {
                *url = None;
            }
            (old, port, Arc::clone(&slot.quick_tunnel_url), slot.app.clone())
        };

        if let Some(old) = old_tunnel {
            old.shutdown().await;
        }

        let (handle, ready) = spawn_quick_tunnel(bound_port, effective_app, Some(shared_url))?;
        let my_gen = {
            let mut slot = runtime()
                .lock()
                .map_err(|_| "远程控制运行态锁不可用".to_owned())?;
            slot.quick_tunnel_gen = slot.quick_tunnel_gen.wrapping_add(1);
            let generation = slot.quick_tunnel_gen;
            slot.quick_tunnel = Some(handle);
            generation
        };
        (my_gen, ready)
    };

    // Wait for `https://*.trycloudflare.com` WITHOUT holding `APPLY_LOCK`.
    match ready.wait_ready().await {
        Ok(_url) => {
            let still_current = runtime()
                .lock()
                .map(|slot| slot.quick_tunnel_gen == my_gen && slot.quick_tunnel.is_some())
                .unwrap_or(false);
            if !still_current {
                return Err("快捷隧道在启动期间已被停止".to_owned());
            }
            status_off_runtime(db).await
        }
        Err(err) => {
            let stale_handle = runtime()
                .lock()
                .ok()
                .and_then(|mut slot| {
                    if slot.quick_tunnel_gen == my_gen {
                        slot.quick_tunnel_gen = slot.quick_tunnel_gen.wrapping_add(1);
                        if let Ok(mut url) = slot.quick_tunnel_url.lock() {
                            *url = None;
                        }
                        slot.quick_tunnel.take()
                    } else {
                        None
                    }
                });
            if let Some(handle) = stale_handle {
                handle.shutdown().await;
            }
            Err(err)
        }
    }
}

/// Stop the running (or currently starting) `cloudflared` quick tunnel and reap its isolated process tree.
pub async fn stop_quick_tunnel_service(
    db: Arc<Database>,
    app: Option<AppHandle>,
) -> Result<MobileRemoteStatus, String> {
    let _apply_guard = apply_lock().lock().await;
    let (old_tunnel, emit_app) = {
        let mut slot = runtime()
            .lock()
            .map_err(|_| "远程控制运行态锁不可用".to_owned())?;
        if app.is_some() {
            slot.app = app.clone();
        }
        slot.quick_tunnel_gen = slot.quick_tunnel_gen.wrapping_add(1);
        if let Ok(mut url) = slot.quick_tunnel_url.lock() {
            *url = None;
        }
        (slot.quick_tunnel.take(), slot.app.clone())
    };

    if let Some(tunnel) = old_tunnel {
        tunnel.shutdown().await;
    } else {
        let mut evt = MobileRemoteChangedEvent::simple("tunnel_changed");
        evt.state = Some("idle".to_owned());
        emit_desktop_changed(emit_app.as_ref(), evt);
    }

    status_off_runtime(db).await
}

/// Run real multi-path connectivity self-check across listener, LAN, Tailscale, tunnels, and relay.
pub async fn diagnose(
    db: Arc<Database>,
    stage: Option<diagnose::DiagnosticStage>,
    retry_relay: bool,
) -> Result<MobileRemoteDiagnosis, String> {
    let (_, config) = host_identity(&db).await?;
    let (bound_port, listen_error, quick_tunnel) = {
        let slot = runtime()
            .lock()
            .map_err(|_| "远程控制运行态锁不可用".to_owned())?;
        let port = slot.bound_port.lock().ok().and_then(|p| *p);
        let err = slot.listen_error.clone();
        let qt = slot
            .quick_tunnel
            .as_ref()
            .map(QuickTunnelHandle::status)
            .unwrap_or_else(idle_quick_tunnel_status);
        if retry_relay && config.enabled {
            if let Some(bridge) = &slot.relay_bridge {
                bridge.retry_now();
            }
        }
        if stage == Some(diagnose::DiagnosticStage::RelayDevice) {
            let online = slot
                .connections
                .list()
                .iter()
                .any(|connection| connection.transport == mobile_protocol::TransportKind::Relay);
            return Ok(MobileRemoteDiagnosis {
                checked_at: unix_now_secs(),
                service_enabled: config.enabled,
                checks: vec![if online {
                    diagnose::stage_check("relay_device", "ok", "relay_device_online")
                } else {
                    diagnose::stage_check("relay_device", "warn", "relay_device_waiting")
                }],
            });
        }
        (port, err, qt)
    };
    let relay_token = if matches!(stage, None | Some(diagnose::DiagnosticStage::RelayRoom | diagnose::DiagnosticStage::RelayHost)) {
        off_runtime(|| load_relay_room_token(&AppCredentialStore)).await.ok().flatten()
    } else {
        None
    };
    Ok(run_diagnosis(
        &config,
        bound_port,
        listen_error.as_deref(),
        &quick_tunnel,
        relay_token.as_ref().map(|t| t.bytes.as_slice()),
        stage,
    )
    .await)
}

pub fn issue_pairing_ticket(
    db: &Database,
    ttl_seconds: Option<u64>,
    target_session_id: Option<String>,
    target_session_kind: Option<String>,
) -> Result<IssuedPairingTicket, String> {
    issue_pairing_ticket_with_creds(
        db,
        &AppCredentialStore,
        ttl_seconds,
        target_session_id,
        target_session_kind,
    )
}

pub(crate) fn issue_pairing_ticket_with_creds(
    db: &Database,
    creds: &dyn CredentialStore,
    ttl_seconds: Option<u64>,
    target_session_id: Option<String>,
    target_session_kind: Option<String>,
) -> Result<IssuedPairingTicket, String> {
    let (identity, config) = ensure_host_identity(db, creds)?;
    if !config.enabled {
        return Err("请先开启“手机远程控制”开关后再生成配对二维码".into());
    }

    let clean_session_id = target_session_id
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let clean_session_kind = match target_session_kind
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
    {
        None => None,
        Some(kind) if matches!(kind.as_str(), "acp" | "pty") => Some(kind),
        Some(_) => return Err("不支持的目标会话类型，仅支持 acp 或 pty".to_owned()),
    };

    let (bound_port, quick_tunnel_url) = runtime()
        .lock()
        .ok()
        .map(|s| {
            let bp = s.bound_port.lock().ok().and_then(|p| *p);
            let qt = s
                .quick_tunnel
                .as_ref()
                .and_then(QuickTunnelHandle::public_url);
            (bp, qt)
        })
        .unwrap_or((None, None));
    let effective_port = bound_port.unwrap_or(config.bind_port);
    let tailscale = detect_tailscale_info(effective_port);
    let endpoints = build_endpoint_candidates_with_topology(
        &config,
        bound_port,
        quick_tunnel_url.as_deref(),
        Some(&tailscale),
    );
    let relay_room_id = (!config.relay_room_id.trim().is_empty())
        .then(|| config.relay_room_id.clone());
    let relay_room_token_b64 = if relay_room_id.is_some() {
        load_relay_room_token(creds)?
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
    let payload_b64 = ticket
        .encode_base64url()
        .map_err(|err| format!("编码网页配对载荷失败：{err}"))?;

    let web_base = select_best_web_base_url(
        &endpoints,
        bound_port.unwrap_or(config.bind_port),
        quick_tunnel_url.as_deref(),
    );
    let mut fragment = format!("pair={payload_b64}");
    if let Some(sid) = clean_session_id.as_deref() {
        let encoded_sid = utf8_percent_encode(sid, NON_ALPHANUMERIC).to_string();
        fragment.push_str(&format!("&session={encoded_sid}"));
    }
    if let Some(kind) = clean_session_kind.as_deref() {
        fragment.push_str(&format!("&kind={kind}"));
    }
    let web_url = format!("{web_base}/#{fragment}");
    let web_qr_svg = render_qr_svg(&web_url)?;
    // The companion accepts a standalone fragment. Preserve the original URI for legacy paste.
    let app_target = clean_session_id.as_ref().map(|_| format!("#{fragment}"));
    let qr_svg = render_qr_svg(app_target.as_deref().unwrap_or(&uri))?;
    let relay_web_url = endpoints
        .iter()
        .find(|ep| ep.kind == mobile_protocol::TransportKind::Relay)
        .and_then(|ep| network::ws_url_to_http_base(&ep.url))
        .filter(|base| base != &web_base)
        .map(|base| format!("{base}/#{fragment}"));
    let relay_web_qr_svg = relay_web_url
        .as_deref()
        .and_then(|url| render_qr_svg(url).ok());
    let short_code = generate_short_code();

    let issued = IssuedPairingTicket {
        ticket_id: ticket.ticket_id.clone(),
        uri: uri.clone(),
        qr_svg,
        app_target,
        relay_web_url,
        relay_web_qr_svg,
        web_url,
        web_qr_svg,
        short_code: short_code.clone(),
        target_session_id: clean_session_id.clone(),
        target_session_kind: clean_session_kind.clone(),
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
            store.insert(ticket.clone());
        }
        if let Ok(mut codes) = slot.short_codes.lock() {
            codes.prune_expired(now);
            codes.insert(
                &short_code,
                ShortCodeEntry {
                    ticket_id: ticket.ticket_id,
                    uri,
                    expires_at: ticket.expires_at,
                    target_session_id: clean_session_id,
                    target_session_kind: clean_session_kind,
                },
            );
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
        emit_desktop_changed(
            slot.app.as_ref(),
            MobileRemoteChangedEvent {
                kind: "status_changed".to_owned(),
                device_id: Some(updated.device_id.clone()),
                device_name: Some(updated.name.clone()),
                platform: Some(updated.platform),
                transport: updated.last_transport,
                state: None,
                error: None,
                timestamp: unix_now_secs(),
            },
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
        emit_desktop_changed(
            slot.app.as_ref(),
            MobileRemoteChangedEvent {
                kind: "device_revoked".to_owned(),
                device_id: Some(revoked.device_id.clone()),
                device_name: Some(revoked.name.clone()),
                platform: Some(revoked.platform),
                transport: revoked.last_transport,
                state: None,
                error: None,
                timestamp: now,
            },
        );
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
    let (_, cfg) = host_identity(&db).await?;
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
    use crate::mobile_remote::diagnose;
    use crate::mobile_remote::issue_pairing_ticket_with_creds;
    use crate::mobile_remote::notify::{
        dispatch_to_matching_channels, NotificationThrottle,
    };
    use crate::mobile_remote::relay_client::start_relay_bridge;
    use crate::mobile_remote::rpc_handler::{dispatch_rpc, RpcContext};
    use crate::mobile_remote::server::start_direct_server;
    use crate::mobile_remote::session::{
        generate_short_code, ActiveConnections, HostShared, ShortCodeEntry, ShortCodeStore,
    };
    use crate::mobile_remote::storage::{
        ensure_host_identity, list_audit, list_devices, list_notify_channels, revoke_device,
        save_config, save_notify_channel, set_device_permission, unix_now_secs,
        MobileRemoteConfig, MobileRemoteConfigUpdate, NotifyChannelDraft,
    };
    use crate::mobile_remote::tunnel::QuickTunnelStatus;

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
            short_codes: Arc::new(Mutex::new(ShortCodeStore::new())),
            connections: Arc::new(ActiveConnections::default()),
            authz_cache: Arc::new(crate::mobile_remote::authz::AuthzCache::default()),
            bound_port: Arc::new(Mutex::new(None)),
            quick_tunnel_url: Arc::new(Mutex::new(None)),
            web_root_override: None,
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
    async fn bridge_survives_a_late_error_for_one_of_two_phones_and_stops_on_request() {
        let (_db, _creds, shared) = test_host_shared();
        let relay = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let room = "synthetic-room";
        let bridge = start_relay_bridge(
            format!("ws://{}/ws", relay.local_addr().unwrap()),
            room.into(),
            Zeroizing::new(vec![42; 32]),
            shared,
        );
        tokio::time::timeout(Duration::from_secs(5), async {
            let (socket, _) = relay.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(socket).await.unwrap();
            let Message::Binary(register) = ws.next().await.unwrap().unwrap() else {
                panic!("expected a registration");
            };
            assert!(matches!(RelayFrame::decode(&register), Ok(RelayFrame::Register(_))));
            for frame in [
                RelayFrame::Registered(mobile_protocol::RelayRegistered {
                    room_id: room.into(), role: RelayRole::Host, conn_id: "test-host".into(), host_online: true,
                }),
                RelayFrame::ClientConnected { room_id: room.into(), conn_id: "first".into() },
                RelayFrame::ClientConnected { room_id: room.into(), conn_id: "second".into() },
                RelayFrame::ClientDisconnected {
                    room_id: room.into(), conn_id: "first".into(), reason: "gone".into(),
                },
                RelayFrame::Error {
                    code: mobile_protocol::RelayErrorCode::ClientNotFound, message: "first".into(),
                },
                RelayFrame::Ping { timestamp: 23 },
            ] {
                ws.send(Message::Binary(frame.encode().unwrap().into())).await.unwrap();
            }
            let Message::Binary(pong) = ws.next().await.unwrap().unwrap() else {
                panic!("the host closed the bridge on a per-client error");
            };
            assert_eq!(RelayFrame::decode(&pong).unwrap(), RelayFrame::Pong { timestamp: 23 });
            assert_eq!(bridge.status().state, "connected");
            assert!(bridge.status().last_response_at.is_some());
            assert!(bridge.status().next_retry_at.is_none());
            bridge.shutdown().await;
            assert!(matches!(ws.next().await, None | Some(Ok(Message::Close(_)))));
        }).await.expect("relay did not respond or failed to shut down");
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
            0,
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
            initial_attachments: Vec::new(),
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
                worktree_mode: None,
                worktree_base: None,
                worktree_branch: None,
                target_id: Some("ssh-prod".into()),
                preset_id: None,
                mode: RemoteLaunchMode::Normal,
                initial_prompt: None,
                initial_attachments: Vec::new(),
                acp_initial_settings: Vec::new(),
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
                worktree_mode: None,
                worktree_base: None,
                worktree_branch: None,
                target_id: None,
                preset_id: None,
                mode: RemoteLaunchMode::Normal,
                initial_prompt: None,
                initial_attachments: Vec::new(),
                acp_initial_settings: Vec::new(),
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
            0,
            now,
            &nonce_b64,
        )
        .unwrap();
        let register = RelayRegister {
            protocol: PROTOCOL_NAME.to_owned(),
            room_id: "host-room-1".to_owned(),
            role: RelayRole::Host,
            conn_id: None,
            session_epoch: 0,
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

    #[tokio::test]
    async fn single_port_serves_pwa_assets_short_code_and_web_e2ee_ws() {
        let (db, _creds, mut shared) = test_host_shared();
        let dist_dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dist_dir.path().join("assets")).unwrap();
        std::fs::write(dist_dir.path().join("index.html"), b"<html>cliora-web-pwa</html>").unwrap();
        std::fs::write(
            dist_dir.path().join("manifest.webmanifest"),
            b"{\"name\":\"Cliora\"}",
        )
        .unwrap();
        std::fs::write(
            dist_dir.path().join("assets/main.js"),
            b"console.log('cliora');",
        )
        .unwrap();
        shared.web_root_override = Some(dist_dir.path().to_path_buf());

        let server = start_direct_server(
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
            shared.clone(),
        )
        .await
        .expect("start single-port server");
        let base_http = server.http_url();
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();

        // 1. Root & SPA route serve index.html with security headers.
        let root_resp = http.get(format!("{base_http}/")).send().await.unwrap();
        assert_eq!(root_resp.status(), reqwest::StatusCode::OK);
        assert_eq!(
            root_resp.headers().get("x-content-type-options").unwrap(),
            "nosniff"
        );
        assert_eq!(root_resp.text().await.unwrap(), "<html>cliora-web-pwa</html>");

        let spa_resp = http
            .get(format!("{base_http}/workbench/acp-9"))
            .send()
            .await
            .unwrap();
        assert_eq!(spa_resp.status(), reqwest::StatusCode::OK);
        assert_eq!(spa_resp.text().await.unwrap(), "<html>cliora-web-pwa</html>");

        // 2. Static assets serve with correct Content-Type and immutable cache.
        let js_resp = http
            .get(format!("{base_http}/assets/main.js"))
            .send()
            .await
            .unwrap();
        assert_eq!(js_resp.status(), reqwest::StatusCode::OK);
        assert!(js_resp
            .headers()
            .get("cache-control")
            .unwrap()
            .to_str()
            .unwrap()
            .contains("immutable"));
        assert_eq!(js_resp.text().await.unwrap(), "console.log('cliora');");

        // 3. Path traversal is strictly rejected with 404.
        let mut raw_stream = tokio::net::TcpStream::connect(server.local_addr)
            .await
            .unwrap();
        raw_stream
            .write_all(b"GET /../etc/passwd HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .await
            .unwrap();
        let mut raw_resp = Vec::new();
        raw_stream.read_to_end(&mut raw_resp).await.unwrap();
        let raw_text = String::from_utf8_lossy(&raw_resp);
        assert!(
            raw_text.starts_with("HTTP/1.1 404 Not Found"),
            "traversal must 404, got: {raw_text}"
        );

        // 4. `/healthz` returns JSON liveness, `/ws` without upgrade returns 426.
        let health = http.get(format!("{base_http}/healthz")).send().await.unwrap();
        assert_eq!(health.status(), reqwest::StatusCode::OK);
        let health_json: serde_json::Value = health.json().await.unwrap();
        assert_eq!(health_json["ok"], true);

        let no_upgrade = http.get(format!("{base_http}/ws")).send().await.unwrap();
        assert_eq!(no_upgrade.status(), reqwest::StatusCode::UPGRADE_REQUIRED);

        // 5. Issue a ticket + short code, redeem once via `POST /api/pair-code`, reject replay.
        let now = unix_now_secs();
        let ticket = PairingTicket::issue(
            &shared.host_identity,
            "TestDesktop",
            vec![mobile_protocol::EndpointCandidate::new(
                TransportKind::Lan,
                server.ws_url(),
            )],
            None,
            None,
            now,
            300,
        )
        .unwrap();
        let ticket_uri = ticket.encode_uri().unwrap();
        let short_code = generate_short_code();
        shared.tickets.lock().unwrap().insert(ticket.clone());
        shared.short_codes.lock().unwrap().insert(
            &short_code,
            ShortCodeEntry {
                ticket_id: ticket.ticket_id.clone(),
                uri: ticket_uri.clone(),
                expires_at: ticket.expires_at,
                target_session_id: Some("acp-42".to_owned()),
                target_session_kind: Some("acp".to_owned()),
            },
        );

        let redeem = http
            .post(format!("{base_http}/api/pair-code"))
            .json(&serde_json::json!({ "code": short_code }))
            .send()
            .await
            .unwrap();
        assert_eq!(redeem.status(), reqwest::StatusCode::OK);
        let redeemed_json: serde_json::Value = redeem.json().await.unwrap();
        assert_eq!(redeemed_json["uri"], ticket_uri);
        assert_eq!(redeemed_json["targetSessionId"], "acp-42");
        assert_eq!(redeemed_json["targetSessionKind"], "acp");

        // Second redemption of the same short code must fail with 404.
        let replay_redeem = http
            .post(format!("{base_http}/api/pair-code"))
            .json(&serde_json::json!({ "code": short_code }))
            .send()
            .await
            .unwrap();
        assert_eq!(replay_redeem.status(), reqwest::StatusCode::NOT_FOUND);

        // 6. On the EXACT SAME port, pair and authenticate a `DevicePlatform::Web` client over binary `/ws`.
        let web_device_kp = IdentityKeyPair::generate().unwrap();
        let (mut ws, _) = tokio_tungstenite::connect_async(server.ws_url())
            .await
            .expect("connect /ws on same port");
        let pair_req = PairRequest::build(
            &ticket,
            &web_device_kp,
            &[19u8; 32],
            "Mobile Safari",
            DevicePlatform::Web,
        )
        .unwrap();
        ws.send(Message::Binary(
            serde_json::to_vec(&HandshakeMessage::PairRequest(pair_req))
                .unwrap()
                .into(),
        ))
        .await
        .unwrap();
        let pair_reply = ws.next().await.unwrap().unwrap();
        let Message::Binary(pair_bytes) = pair_reply else {
            panic!("expected binary pair response");
        };
        let HandshakeMessage::PairResponse(pair_resp) =
            serde_json::from_slice(&pair_bytes).unwrap()
        else {
            panic!("expected PairResponse");
        };
        pair_resp
            .verify(
                &shared.host_identity.public_identity(),
                &web_device_kp.public_identity(),
                &ticket.ticket_id,
            )
            .expect("valid pair response");

        // Verify device persisted with `DevicePlatform::Web`.
        let devices = list_devices(&db, false).unwrap();
        let web_dev = devices
            .iter()
            .find(|d| d.device_id == web_device_kp.public_identity().device_id())
            .expect("web device persisted");
        assert_eq!(web_dev.platform, DevicePlatform::Web);
        assert_eq!(web_dev.permission, DevicePermission::Control);

        // Mutual E2EE handshake on same socket + verify Prompt Secrets redline & readonly enforcement.
        let (client_hs, hello) = ClientHandshake::initiate(
            web_device_kp.clone(),
            shared.host_identity.public_identity(),
            unix_now_secs(),
        )
        .unwrap();
        ws.send(Message::Binary(
            serde_json::to_vec(&HandshakeMessage::ClientHello(hello))
                .unwrap()
                .into(),
        ))
        .await
        .unwrap();
        let Message::Binary(sh_bytes) = ws.next().await.unwrap().unwrap() else {
            panic!("expected ServerHello");
        };
        let HandshakeMessage::ServerHello(sh) = serde_json::from_slice(&sh_bytes).unwrap() else {
            panic!("expected ServerHello variant");
        };
        let (finish, cipher, _) = client_hs.process_server_hello(&sh).unwrap();
        ws.send(Message::Binary(
            serde_json::to_vec(&HandshakeMessage::ClientFinish(finish))
                .unwrap()
                .into(),
        ))
        .await
        .unwrap();

        let (mut send_cipher, mut recv_cipher) = cipher.split();
        // Send a forbidden secret read attempt -> must be rejected with `ForbiddenSecretRedline`.
        let forbidden_raw = serde_json::json!({
            "type": "request",
            "id": 101u64,
            "method": "secret_approve_raw_read",
            "params": {}
        });
        let frame = send_cipher.encrypt_json(&forbidden_raw).unwrap();
        ws.send(Message::Binary(frame.into())).await.unwrap();
        let Message::Binary(resp_frame) = ws.next().await.unwrap().unwrap() else {
            panic!("expected encrypted response");
        };
        let resp_msg: WireMessage = recv_cipher.decrypt_json(&resp_frame).unwrap();
        match resp_msg {
            WireMessage::Response {
                id,
                result: RpcResult::Err { error },
            } => {
                assert_eq!(id, 101);
                assert_eq!(error.code, ErrorCode::ForbiddenSecretRedline);
            }
            other => panic!("expected ForbiddenSecretRedline, got {other:?}"),
        }

        // Downgrade Web device to readonly -> write must fail with `ForbiddenReadOnly`.
        set_device_permission(
            &db,
            &web_device_kp.public_identity().device_id(),
            DevicePermission::Readonly,
        )
        .unwrap();
        let write_req = WireMessage::Request {
            id: 102,
            request: RpcRequest::PtyResize {
                session_id: "pty-1".to_owned(),
                cols: 100,
                rows: 30,
            },
        };
        ws.send(Message::Binary(
            send_cipher.encrypt_json(&write_req).unwrap().into(),
        ))
        .await
        .unwrap();
        let Message::Binary(resp_frame) = ws.next().await.unwrap().unwrap() else {
            panic!("expected encrypted readonly rejection");
        };
        let resp_msg: WireMessage = recv_cipher.decrypt_json(&resp_frame).unwrap();
        match resp_msg {
            WireMessage::Response {
                id,
                result: RpcResult::Err { error },
            } => {
                assert_eq!(id, 102);
                assert_eq!(error.code, ErrorCode::ForbiddenReadOnly);
            }
            other => panic!("expected ForbiddenReadOnly, got {other:?}"),
        }

        // Revoke Web device -> active connection receives `HostShuttingDown("device_revoked")` and closes.
        revoke_device(&db, &web_device_kp.public_identity().device_id(), unix_now_secs()).unwrap();
        shared
            .connections
            .disconnect_device(&web_device_kp.public_identity().device_id(), "device_revoked");
        let Message::Binary(shutdown_frame) = ws.next().await.unwrap().unwrap() else {
            panic!("expected HostShuttingDown event");
        };
        let shutdown_msg: WireMessage = recv_cipher.decrypt_json(&shutdown_frame).unwrap();
        assert!(matches!(
            shutdown_msg,
            WireMessage::Event {
                event: mobile_protocol::RemoteEvent::HostShuttingDown { ref reason },
                ..
            } if reason == "device_revoked"
        ));

        let _ = ws.close(None).await;
        server.shutdown().await;
    }

    #[test]
    fn issue_pairing_ticket_generates_web_url_session_target_and_short_code() {
        let db = Arc::new(Database::open(Path::new(":memory:")).expect("in-memory db"));
        let creds = MemoryCredentials::default();
        let _ = ensure_host_identity(&db, &creds).unwrap();
        save_config(
            &db,
            &creds,
            MobileRemoteConfigUpdate {
                enabled: Some(true),
                host_name: Some("Studio-Mac".to_owned()),
                tunnel_url: Some("https://demo-custom.example.com".to_owned()),
                ..Default::default()
            },
        )
        .unwrap();

        let issued = issue_pairing_ticket_with_creds(
            &db,
            &creds,
            Some(180),
            Some("acp-session/1".to_owned()),
            Some("ACP".to_owned()),
        )
        .expect("issue ticket");

        assert!(issued.uri.starts_with(mobile_protocol::PAIRING_URI_PREFIX));
        assert!(issued.qr_svg.contains("<svg"));
        assert!(issued
            .web_url
            .starts_with("https://demo-custom.example.com/#pair="));
        assert!(issued.web_url.contains("&session=acp%2Dsession%2F1"));
        assert!(issued.web_url.contains("&kind=acp"));
        let target = issued.app_target.as_ref().unwrap();
        assert!(target.starts_with("#pair="));
        assert!(target.ends_with("&session=acp%2Dsession%2F1&kind=acp"));
        assert!(issued.web_url.ends_with(target));
        assert_eq!(issued.qr_svg, super::render_qr_svg(target).unwrap());
        assert!(issued.web_qr_svg.contains("<svg"));
        assert_eq!(issued.short_code.len(), 9);
        assert_eq!(issued.short_code.as_bytes()[4], b'-');
        assert_eq!(issued.target_session_id.as_deref(), Some("acp-session/1"));
        assert_eq!(issued.target_session_kind.as_deref(), Some("acp"));

        // Both `uri` and `web_url` decode to the exact same cryptographically verified `PairingTicket`.
        let now = unix_now_secs();
        let from_uri = PairingTicket::decode_any(&issued.uri, now).unwrap();
        let from_web = PairingTicket::decode_any(&issued.web_url, now).unwrap();
        assert_eq!(from_uri, from_web);

        // Invalid session kind is rejected.
        let err = issue_pairing_ticket_with_creds(
            &db,
            &creds,
            None,
            Some("s1".to_owned()),
            Some("invalid".to_owned()),
        )
        .unwrap_err();
        assert!(err.contains("acp"));
    }

    #[tokio::test]
    async fn diagnose_probes_listener_tunnel_and_real_relay_auth() {
        let (_db, _creds, shared) = test_host_shared();
        let direct = start_direct_server(
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
            shared.clone(),
        )
        .await
        .expect("start direct server");

        // Start a real in-process `cliora-mobile-relay` configured with a test room secret.
        let relay_secret = b"diagnose-test-secret-0123456789!".to_vec();
        let room_id = "diag-room";
        let valid_token = derive_room_token(&relay_secret, room_id);
        let relay_cfg = cliora_mobile_relay::RelayConfig::with_server_secret(
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
            relay_secret,
        );
        let relay_server = cliora_mobile_relay::RelayServer::bind(relay_cfg)
            .await
            .expect("start relay");

        let mut cfg = MobileRemoteConfig {
            enabled: true,
            bind_port: direct.local_addr.port(),
            tunnel_url: "ftp://invalid-scheme".to_owned(),
            relay_url: relay_server.ws_url(),
            relay_room_id: room_id.to_owned(),
            has_relay_token: true,
            ..Default::default()
        };
        let idle_qt = QuickTunnelStatus {
            available: false,
            binary_path: None,
            state: "idle".to_owned(),
            public_url: None,
            error: None,
            started_at: None,
        };

        // 1. Valid relay token + live listener + invalid tunnel URL.
        let report = diagnose::run_diagnosis(
            &cfg,
            Some(direct.local_addr.port()),
            None,
            &idle_qt,
            Some(valid_token.as_slice()),
            None,
        )
        .await;
        let find = |path: &str| report.checks.iter().find(|c| c.path == path).unwrap();
        assert_eq!(find("listener").status, "ok");
        assert_eq!(find("listener").code, "listener_ok");
        assert_eq!(find("quick_tunnel").code, "quick_tunnel_not_installed");
        assert_eq!(find("custom_tunnel").status, "error");
        assert_eq!(find("custom_tunnel").code, "tunnel_invalid_url");
        assert_eq!(find("relay").status, "warn");
        assert_eq!(find("relay").code, "relay_host_offline");
        for (stage, expected) in [
            (diagnose::DiagnosticStage::RelayHealth, "relay_health_ok"),
            (diagnose::DiagnosticStage::RelayRoom, "relay_room_ok"),
            (diagnose::DiagnosticStage::RelayWeb, "web_absent"),
        ] {
            let scoped = diagnose::run_diagnosis(
                &cfg, None, None, &idle_qt, Some(valid_token.as_slice()), Some(stage),
            ).await;
            assert_eq!(scoped.checks.len(), 1);
            assert_eq!(scoped.checks[0].code, expected);
        }

        // 2. Wrong relay token must be classified as `relay_auth_failed`.
        let wrong_token = [0x11u8; 32];
        cfg.tunnel_url.clear();
        let bad_report = diagnose::run_diagnosis(
            &cfg,
            Some(direct.local_addr.port()),
            None,
            &idle_qt,
            Some(&wrong_token),
            None,
        )
        .await;
        let bad_relay = bad_report
            .checks
            .iter()
            .find(|c| c.path == "relay")
            .unwrap();
        assert_eq!(bad_relay.status, "error");
        assert_eq!(bad_relay.code, "relay_auth_failed");

        relay_server.shutdown().await;
        direct.shutdown().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shutdown_reaps_in_flight_quick_tunnel_and_direct_bind_error_clears_tunnel() {
        use std::os::unix::fs::PermissionsExt;
        use std::process::Stdio;
        use crate::mobile_remote::{
            apply_direct_server_result, shutdown_runtime_slot,
            tunnel::{spawn_quick_tunnel_with_binary, start_quick_tunnel_with_binary},
            RuntimeSlot,
        };

        let dir = tempfile::tempdir().unwrap();
        let hang_pid_file = dir.path().join("hang_descendant.pid");
        let hang_script = dir.path().join("mock-hang");
        std::fs::write(
            &hang_script,
            format!(
                "#!/bin/sh\n\
                 sleep 30 &\n\
                 echo $! > '{}'\n\
                 echo 'INF waiting...' >&2\n\
                 wait\n",
                hang_pid_file.display()
            ),
        )
        .unwrap();
        let mut perms = std::fs::metadata(&hang_script).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&hang_script, perms).unwrap();

        // 1. Register an in-flight starting tunnel in an isolated `RuntimeSlot`, then run `shutdown_runtime_slot`.
        let (handle, ready) = spawn_quick_tunnel_with_binary(
            hang_script,
            37219,
            None,
            None,
            Duration::from_secs(20),
        )
        .expect("spawn in-flight mock tunnel");
        assert_eq!(handle.status().state, "starting");
        let mut shutdown_slot = RuntimeSlot::default();
        shutdown_slot.quick_tunnel_gen = shutdown_slot.quick_tunnel_gen.wrapping_add(1);
        shutdown_slot.quick_tunnel = Some(handle);

        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while !hang_pid_file.exists() && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let hang_pid: i32 = std::fs::read_to_string(&hang_pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();

        // Calling `shutdown_runtime_slot` (invoked by `mobile_remote::shutdown()`) during startup
        // must immediately reap the process group and unblock readiness.
        let started = tokio::time::Instant::now();
        shutdown_runtime_slot(&mut shutdown_slot);
        assert!(shutdown_slot.quick_tunnel.is_none());
        assert!(ready.wait_ready().await.is_err());
        assert!(started.elapsed() < Duration::from_secs(2));
        tokio::time::sleep(Duration::from_millis(120)).await;

        let alive = std::process::Command::new("/bin/kill")
            .args(["-0", &hang_pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        assert!(
            !alive,
            "shutdown() must reap in-flight quick tunnel process group descendant {hang_pid}"
        );

        // 2. When `start_direct_server` returns `Err`, `apply_direct_server_result` extracts & clears any active tunnel.
        let ok_script = dir.path().join("mock-ok");
        std::fs::write(
            &ok_script,
            "#!/bin/sh\n\
             echo 'INF | https://rebind-check.trycloudflare.com |' >&2\n\
             sleep 30\n",
        )
        .unwrap();
        let mut perms = std::fs::metadata(&ok_script).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&ok_script, perms).unwrap();

        let mut local_slot = RuntimeSlot::default();
        let shared_url = Arc::clone(&local_slot.quick_tunnel_url);
        let running_tunnel = start_quick_tunnel_with_binary(
            ok_script,
            37219,
            None,
            Some(shared_url),
            Duration::from_secs(5),
        )
        .await
        .expect("start running mock tunnel");
        assert_eq!(
            local_slot.quick_tunnel_url.lock().unwrap().as_deref(),
            Some("https://rebind-check.trycloudflare.com")
        );
        local_slot.quick_tunnel = Some(running_tunnel);

        let orphan = apply_direct_server_result(&mut local_slot, Err("address in use".to_owned()));
        assert!(orphan.is_some(), "must return orphan tunnel for shutdown");
        assert!(local_slot.quick_tunnel.is_none());
        assert!(local_slot.quick_tunnel_url.lock().unwrap().is_none());
        assert_eq!(local_slot.listen_error.as_deref(), Some("address in use"));

        orphan.unwrap().shutdown().await;
    }

    #[test]
    fn relay_only_config_changes_do_not_require_full_lan_server_restart() {
        let prev = MobileRemoteConfig {
            enabled: true,
            bind_port: 37219,
            relay_url: "wss://old.relay.example/ws".into(),
            relay_room_id: "room-1".into(),
            ..Default::default()
        };

        let mut next = prev.clone();
        next.relay_url = "wss://new.relay.example/ws".into();

        assert!(!super::config_update_requires_full_restart(&prev, &next));
        assert!(super::config_update_requires_relay_only_restart(
            &prev, &next, false
        ));

        // Token-only update also restarts only relay bridge.
        assert!(super::config_update_requires_relay_only_restart(
            &prev, &prev, true
        ));
        assert!(!super::config_update_requires_full_restart(&prev, &prev));

        // Port change requires full restart.
        let mut port_changed = prev.clone();
        port_changed.bind_port = 38000;
        assert!(super::config_update_requires_full_restart(
            &prev,
            &port_changed
        ));
    }

    #[tokio::test]
    async fn direct_http_server_supports_keep_alive_etag_304_and_gzip() {
        let dir = tempfile::tempdir().unwrap();
        let (_db, _creds, mut shared) = test_host_shared();

        let web_dir = dir.path().join("web");
        std::fs::create_dir_all(web_dir.join("assets")).unwrap();
        let big_js = format!("console.log('{}');", "cliora-gzip-test-".repeat(120));
        std::fs::write(web_dir.join("index.html"), "<!doctype html><html></html>").unwrap();
        std::fs::write(web_dir.join("assets/app.js"), &big_js).unwrap();

        shared.web_root_override = Some(web_dir);
        let server = start_direct_server(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)), shared)
            .await
            .unwrap();
        let port = server.local_addr.port();

        // Send TWO HTTP/1.1 requests over ONE keep-alive TCP connection:
        // 1. GET /assets/app.js with Accept-Encoding: gzip -> 200 + ETag + Content-Encoding: gzip
        // 2. GET /assets/app.js with If-None-Match: <etag> -> 304 Not Modified on the SAME socket!
        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        stream
            .write_all(
                b"GET /assets/app.js HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept-Encoding: gzip\r\nConnection: keep-alive\r\n\r\n",
            )
            .await
            .unwrap();

        let mut resp1 = Vec::new();
        let mut chunk = [0u8; 4096];
        let mut body_len = None;
        let mut header_end = None;
        loop {
            let n = stream.read(&mut chunk).await.unwrap();
            assert!(n > 0, "unexpected EOF on first keep-alive response");
            resp1.extend_from_slice(&chunk[..n]);
            if header_end.is_none() {
                if let Some(pos) = resp1.windows(4).position(|w| w == b"\r\n\r\n") {
                    header_end = Some(pos + 4);
                    let hdr = std::str::from_utf8(&resp1[..pos]).unwrap();
                    for line in hdr.lines() {
                        if let Some(val) = line.strip_prefix("Content-Length:") {
                            body_len = Some(val.trim().parse::<usize>().unwrap());
                        }
                    }
                }
            }
            if let (Some(hend), Some(blen)) = (header_end, body_len) {
                if resp1.len() >= hend + blen {
                    break;
                }
            }
        }
        let hend = header_end.unwrap();
        let hdr1 = std::str::from_utf8(&resp1[..hend]).unwrap();
        assert!(hdr1.starts_with("HTTP/1.1 200 OK"), "hdr1: {hdr1}");
        assert!(hdr1.contains("Content-Encoding: gzip"), "hdr1: {hdr1}");
        assert!(hdr1.contains("Connection: keep-alive"), "hdr1: {hdr1}");
        let etag = hdr1
            .lines()
            .find_map(|l| l.strip_prefix("ETag:").map(|v| v.trim().to_owned()))
            .expect("ETag header present");

        // Second request on the SAME TCP socket using If-None-Match -> 304 Not Modified!
        let req2 = format!(
            "GET /assets/app.js HTTP/1.1\r\nHost: 127.0.0.1\r\nIf-None-Match: {etag}\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(req2.as_bytes()).await.unwrap();
        let mut resp2 = Vec::new();
        stream.read_to_end(&mut resp2).await.unwrap();
        let resp2_str = std::str::from_utf8(&resp2).unwrap();
        assert!(
            resp2_str.starts_with("HTTP/1.1 304 Not Modified"),
            "expected 304 on reused keep-alive socket, got: {resp2_str}"
        );

        server.shutdown().await;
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
