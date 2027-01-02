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

pub mod attachments;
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
    clear_all_subscriptions, desktop_web_push_summary, remove_device_subscriptions,
    DesktopWebPushSummary,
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

/// Accelerate a pending relay reconnect when the user returns to the desktop window
/// (e.g. shortly after a relay server update/restart), without disturbing active sockets.
pub fn notify_window_focused() {
    if let Ok(slot) = runtime().lock() {
        if let Some(bridge) = slot.relay_bridge.as_ref() {
            bridge.wake_if_retrying();
        }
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
            .with_session_kind(item.session_kind)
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
                .with_session_kind(mobile_protocol::SessionKind::Acp)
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

/// Add what each Web Push subscription decides by: the session's own name and the agent's id for
/// it. The name is what the user or the agent gave the session, never the project or the CLI.
fn with_push_identity(
    notification: DesensitizedNotification,
    sessions: &[crate::acp::AcpAttentionSummary],
    metas: &std::collections::BTreeMap<String, storage::RemoteSessionMeta>,
) -> DesensitizedNotification {
    let Some(id) = notification.session_id.clone() else {
        return notification;
    };
    let session = sessions.iter().find(|session| session.id == id);
    let name = metas
        .get(&id)
        .and_then(|meta| meta.custom_title.as_deref())
        .filter(|title| !title.trim().is_empty())
        .or_else(|| session.map(|session| session.title.as_str()));
    notification.with_session_identity(name, session.and_then(|session| session.native_id.clone()))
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
    let sessions = crate::acp::list_attention_summaries();
    let metas = storage::load_all_session_meta(&db);
    for notification in notifications {
        let notification = with_push_identity(notification, &sessions, &metas);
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

pub(crate) fn relay_config_is_complete(cfg: &MobileRemoteConfig) -> bool {
    cfg.enabled
        && !cfg.relay_url.trim().is_empty()
        && !cfg.relay_room_id.trim().is_empty()
        && cfg.has_relay_token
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

pub(crate) fn should_restart_relay_bridge_on_save(
    prev: &MobileRemoteConfig,
    saved: &MobileRemoteConfig,
    relay_token_updated: bool,
    relay_fields_submitted: bool,
    current_relay_state: Option<&str>,
) -> bool {
    if config_update_requires_full_restart(prev, saved) || !saved.enabled {
        return false;
    }
    if config_update_requires_relay_only_restart(prev, saved, relay_token_updated) {
        return true;
    }
    // Saving the relay form with a blank password field (keeping the stored token) still
    // rebuilds the relay bridge whenever it is missing or not in a healthy `connected` state.
    relay_fields_submitted
        && relay_config_is_complete(saved)
        && current_relay_state != Some("connected")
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

/// Immediately cancel and rebuild the outbound relay bridge using the already-stored relay
/// room token in the OS credential store, without requiring the user to re-enter the password.
pub async fn reconnect_relay(
    db: Arc<Database>,
    app: Option<AppHandle>,
) -> Result<MobileRemoteStatus, String> {
    let (_, config) = host_identity(&db).await?;
    if !config.enabled {
        return Err("请先开启“手机远程控制”服务后再重连中继".to_owned());
    }
    if config.relay_url.trim().is_empty()
        || config.relay_room_id.trim().is_empty()
        || !config.has_relay_token
    {
        return Err("请先完整配置中继地址、房间 ID 和密钥".to_owned());
    }
    if normalize_ws_url(&config.relay_url).is_none() {
        return Err("中继地址格式无效".to_owned());
    }
    let stored_token = off_runtime(|| load_relay_room_token(&AppCredentialStore)).await?;
    if stored_token.is_none() {
        return Err("未找到已保存的中继密钥，请重新保存中继密钥".to_owned());
    }
    restart_relay_bridge_only(db, app).await
}

pub async fn update_config(
    db: Arc<Database>,
    app: Option<AppHandle>,
    update: MobileRemoteConfigUpdate,
) -> Result<MobileRemoteStatus, String> {
    let relay_token_updated = update.relay_token.is_some();
    let relay_fields_submitted =
        update.relay_url.is_some() || update.relay_room_id.is_some() || relay_token_updated;
    let (db, prev, saved) = off_runtime(move || {
        let prev = load_config(&db)?;
        let saved = save_config(&db, &AppCredentialStore, update)?;
        Ok((db, prev, saved))
    })
    .await?;

    if config_update_requires_full_restart(&prev, &saved) {
        return apply_runtime_state(db, app).await;
    }
    let current_relay_state = runtime()
        .lock()
        .ok()
        .and_then(|slot| slot.relay_bridge.as_ref().map(|bridge| bridge.status().state));
    if should_restart_relay_bridge_on_save(
        &prev,
        &saved,
        relay_token_updated,
        relay_fields_submitted,
        current_relay_state.as_deref(),
    ) {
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
    let (bound_port, listen_error, quick_tunnel, need_rebuild_relay) = {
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
        let mut need_rebuild = false;
        if retry_relay && config.enabled {
            if let Some(bridge) = &slot.relay_bridge {
                bridge.reconnect_now();
            } else if relay_config_is_complete(&config) {
                need_rebuild = true;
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
        (port, err, qt, need_rebuild)
    };
    if need_rebuild_relay {
        let _ = restart_relay_bridge_only(Arc::clone(&db), None).await;
    }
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
    // If this fails, delivery still refuses the device and drops the subscription then.
    let _ = remove_device_subscriptions(db, &AppCredentialStore, device_id, None);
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
    use std::time::Duration;

    use futures_util::{SinkExt, StreamExt};
    use mobile_protocol::{
        AuditEventKind, AuditOutcome, ClientHandshake, DevicePermission, DevicePlatform, ErrorCode,
        HandshakeMessage, IdentityKeyPair, PairRequest, PairingTicket, PairingTicketStore,
        RpcRequest, RpcResponse, RpcResult, SessionCipher, WireMessage,
    };
    use tokio_tungstenite::tungstenite::Message;

    use crate::credentials::CredentialStore;
    use crate::database::Database;
    use crate::mobile_remote::server::start_direct_server;
    use crate::mobile_remote::session::{ActiveConnections, HostShared, ShortCodeStore};
    use crate::mobile_remote::storage::{
        ensure_host_identity, list_audit, revoke_device, save_config, set_device_permission,
        unix_now_secs, MobileRemoteConfigUpdate,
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

    #[test]
    fn passwordless_relay_save_triggers_bridge_restart_when_not_connected() {
        use crate::mobile_remote::storage::MobileRemoteConfig;
        use crate::mobile_remote::should_restart_relay_bridge_on_save;

        let base = MobileRemoteConfig {
            enabled: true,
            relay_url: "wss://relay.example.com/ws".to_owned(),
            relay_room_id: "room-42".to_owned(),
            has_relay_token: true,
            ..Default::default()
        };

        // Saving the relay form with blank password (relay_token_updated = false,
        // relay_fields_submitted = true) must rebuild whenever relay is not `connected`.
        for state in [None, Some("disabled"), Some("connecting"), Some("error")] {
            assert!(
                should_restart_relay_bridge_on_save(&base, &base, false, true, state),
                "expected relay rebuild for state {state:?}"
            );
        }

        // Healthy `connected` relay with unchanged config and no new password stays untouched.
        assert!(!should_restart_relay_bridge_on_save(
            &base,
            &base,
            false,
            true,
            Some("connected"),
        ));

        // Explicit new password still rebuilds even when `connected`.
        assert!(should_restart_relay_bridge_on_save(
            &base,
            &base,
            true,
            true,
            Some("connected"),
        ));

        // Unrelated setting save (e.g. toggling keep_awake, relay_fields_submitted = false)
        // does not tear down an in-progress `connecting` attempt.
        let mut keep_awake_toggled = base.clone();
        keep_awake_toggled.keep_awake = !base.keep_awake;
        assert!(!should_restart_relay_bridge_on_save(
            &base,
            &keep_awake_toggled,
            false,
            false,
            Some("connecting"),
        ));

        // Incomplete relay config (no saved token) does not trigger restart.
        let mut no_token = base.clone();
        no_token.has_relay_token = false;
        assert!(!should_restart_relay_bridge_on_save(
            &no_token,
            &no_token,
            false,
            true,
            Some("error"),
        ));
    }

    #[test]
    fn planned_pushes_know_the_session_kind_and_its_own_name() {
        use mobile_protocol::{NotifyEventType, SessionKind};
        let mut cfg = super::MobileRemoteConfig {
            enabled: true,
            companion_entry_url: "https://mac.tailnet.ts.net".to_owned(),
            ..Default::default()
        };
        cfg.host_id = "host-1".to_owned();
        let item = |id: &str, kind| mobile_protocol::AttentionItem {
            item_id: id.to_owned(),
            kind: mobile_protocol::AttentionKind::Failure,
            session_id: Some(id.to_owned()),
            session_kind: kind,
            host_label: "local".to_owned(),
            target_id: None,
            title: "project-folder".to_owned(),
            project_name: Some("project-folder".to_owned()),
            tool_id: None,
            summary: "failed".to_owned(),
            pending_count: 1,
            expires_at: None,
            updated_at: 1,
            secret_aliases: Vec::new(),
        };
        let planned = super::plan_offline_notifications(
            &cfg,
            0,
            &mut super::AttentionTracker::default(),
            &super::attention::BackendAttentionSnapshot {
                items: vec![item("term-1", SessionKind::Pty), item("acp-1", SessionKind::Acp)],
                ..Default::default()
            },
            &super::InternalSignal::AcpTurnCompleted { session_id: "acp-2".to_owned() },
            None,
            1,
        );
        let session = |id: &str, title: &str| crate::acp::AcpAttentionSummary {
            id: id.to_owned(),
            native_id: Some(format!("native-{id}")),
            tool_id: "claude".to_owned(),
            directory: "/work/project-folder".to_owned(),
            title: title.to_owned(),
            state: "ready",
            last_turn_reason: "",
            end_reason: "",
            auth_error: None,
            target_id: None,
            host_label: "local".to_owned(),
            pending_approvals: 0,
            pending_answers: 0,
            seq: 1,
        };
        let metas = [(
            "acp-2".to_owned(),
            super::storage::RemoteSessionMeta {
                custom_title: Some("改过的名字".to_owned()),
                archived: false,
                updated_at: 1,
            },
        )]
        .into();
        let sessions = [session("acp-1", ""), session("acp-2", "原名")];
        let seen: Vec<_> = planned
            .into_iter()
            .map(|notification| super::with_push_identity(notification, &sessions, &metas))
            .map(|n| (n.event_type, n.session_kind, n.session_name, n.native_session_id, n.click_url.unwrap()))
            .collect();
        let link = |rest: &str| format!("https://mac.tailnet.ts.net/?hostId=host-1&sessionId={rest}");
        assert_eq!(
            seen,
            [
                // Without a name of its own, nothing stands in for it.
                (NotifyEventType::Failure, Some(SessionKind::Pty), None, None, link("term-1&sessionKind=pty")),
                (NotifyEventType::Failure, Some(SessionKind::Acp), None, Some("native-acp-1".to_owned()), link("acp-1")),
                (
                    NotifyEventType::Completed,
                    Some(SessionKind::Acp),
                    Some("改过的名字".to_owned()),
                    Some("native-acp-2".to_owned()),
                    link("acp-2"),
                ),
            ]
        );
    }
}
