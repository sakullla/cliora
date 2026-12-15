//! Unified E2EE peer connection state machine shared by direct WebSocket and outbound relay bridge (R1, R2, R10).
//!
//! Enforces:
//! - Single-use pairing ticket verification (`PairRequest` -> `PairResponse`) with expiry & replay rejection.
//! - Mutual X25519 + Ed25519 handshake (`ClientHello` -> `ServerHello` -> `ClientFinish`).
//! - Strict binary-only ChaCha20-Poly1305 encrypted framing with monotonic nonce anti-replay (no plaintext downgrade).
//! - Live active connection registry so revocation, permission updates, and host shutdown take effect immediately.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use mobile_protocol::{
    AuditEventKind, AuditOutcome, DevicePermission, DevicePlatform, ErrorCode, HandshakeMessage,
    IdentityKeyPair, PairResponse, PairingTicketStore, ProtocolError, PublicIdentity, RemoteEvent,
    RpcErrorPayload, RpcResult, ServerHandshake, TransportKind, WireMessage,
};
use rand::Rng;
use tauri::AppHandle;
use tokio::sync::{broadcast, mpsc};

use crate::database::Database;
use crate::mobile_remote::authz::{parse_and_authorize, AuthorizedWireMessage};
use crate::mobile_remote::events::{self, emit_desktop_changed, MobileRemoteChangedEvent};
use crate::mobile_remote::network::build_endpoint_candidates_with_tunnel;
use crate::mobile_remote::rpc_handler::{dispatch_rpc, RpcContext};
use crate::mobile_remote::storage::{
    get_device, load_config, record_audit, touch_device_seen, unix_now_secs, upsert_paired_device,
    PairedDeviceRecord,
};

/// Control messages pushed directly to one active authenticated mobile connection.
#[derive(Clone, Debug)]
pub enum ConnectionControl {
    PushEvent(RemoteEvent),
    Disconnect { reason: String },
}

/// Snapshot of one currently connected mobile client for desktop status UI.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveConnectionInfo {
    pub connection_id: String,
    pub device_id: String,
    pub device_name: String,
    pub transport: TransportKind,
    pub connected_at: u64,
}

/// Process-wide registry of authenticated live mobile connections.
#[derive(Default)]
pub struct ActiveConnections {
    entries: Mutex<HashMap<String, (ActiveConnectionInfo, mpsc::UnboundedSender<ConnectionControl>)>>,
}

impl ActiveConnections {
    pub fn register(
        &self,
        info: ActiveConnectionInfo,
        ctrl_tx: mpsc::UnboundedSender<ConnectionControl>,
    ) {
        if let Ok(mut map) = self.entries.lock() {
            map.insert(info.connection_id.clone(), (info, ctrl_tx));
        }
    }

    pub fn unregister(&self, connection_id: &str) {
        if let Ok(mut map) = self.entries.lock() {
            map.remove(connection_id);
        }
    }

    pub fn count(&self) -> usize {
        self.entries.lock().map(|map| map.len()).unwrap_or(0)
    }

    pub fn list(&self) -> Vec<ActiveConnectionInfo> {
        self.entries
            .lock()
            .map(|map| map.values().map(|(info, _)| info.clone()).collect())
            .unwrap_or_default()
    }

    /// Immediately terminate all active connections belonging to `device_id` (R1, R10 revocation).
    /// Pushes `HostShuttingDown` before `Disconnect` so relayed clients receive an explicit
    /// encrypted revocation signal before the host tears down the logical peer stream.
    pub fn disconnect_device(&self, device_id: &str, reason: &str) {
        let targets: Vec<mpsc::UnboundedSender<ConnectionControl>> = self
            .entries
            .lock()
            .map(|map| {
                map.values()
                    .filter(|(info, _)| info.device_id == device_id)
                    .map(|(_, tx)| tx.clone())
                    .collect()
            })
            .unwrap_or_default();
        for tx in targets {
            let _ = tx.send(ConnectionControl::PushEvent(
                RemoteEvent::HostShuttingDown {
                    reason: reason.to_owned(),
                },
            ));
            let _ = tx.send(ConnectionControl::Disconnect {
                reason: reason.to_owned(),
            });
        }
    }

    /// Notify active connections of a device whose permission or persistent-rule policy changed.
    pub fn notify_device_policy(
        &self,
        device_id: Option<&str>,
        permission: Option<DevicePermission>,
        allow_persistent_rules: bool,
        db: &Database,
    ) {
        let targets: Vec<(String, mpsc::UnboundedSender<ConnectionControl>)> = self
            .entries
            .lock()
            .map(|map| {
                map.values()
                    .filter(|(info, _)| {
                        device_id.is_none_or(|target| info.device_id == target)
                    })
                    .map(|(info, tx)| (info.device_id.clone(), tx.clone()))
                    .collect()
            })
            .unwrap_or_default();

        for (dev_id, tx) in targets {
            let eff_perm = permission.unwrap_or_else(|| {
                get_device(db, &dev_id)
                    .ok()
                    .flatten()
                    .map(|d| d.permission)
                    .unwrap_or(DevicePermission::Readonly)
            });
            let _ = tx.send(ConnectionControl::PushEvent(
                RemoteEvent::DevicePolicyChanged {
                    permission: eff_perm,
                    allow_persistent_rules,
                },
            ));
        }
    }

    /// Broadcast `HostShuttingDown` and disconnect every active mobile client.
    pub fn disconnect_all(&self, reason: &str) {
        let targets: Vec<mpsc::UnboundedSender<ConnectionControl>> = self
            .entries
            .lock()
            .map(|map| map.values().map(|(_, tx)| tx.clone()).collect())
            .unwrap_or_default();
        for tx in targets {
            let _ = tx.send(ConnectionControl::PushEvent(
                RemoteEvent::HostShuttingDown {
                    reason: reason.to_owned(),
                },
            ));
            let _ = tx.send(ConnectionControl::Disconnect {
                reason: reason.to_owned(),
            });
        }
    }
}

/// Single-use short-code binding associated with an issued `PairingTicket`.
#[derive(Clone, Debug)]
pub struct ShortCodeEntry {
    pub ticket_id: String,
    pub uri: String,
    pub expires_at: u64,
    pub target_session_id: Option<String>,
    pub target_session_kind: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ShortCodeRedeemError {
    InvalidOrExpired,
    RateLimited,
}

/// Unambiguous 32-char Crockford-style alphabet (omits 0/O/1/I/L) for 8-char pairing short codes.
const SHORT_CODE_ALPHABET: &[u8; 32] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/// Generate a cryptographically random 8-character human-readable pairing short code (`XXXX-XXXX`).
pub fn generate_short_code() -> String {
    let mut bytes = [0u8; 8];
    rand::rng().fill_bytes(&mut bytes);
    let mut out = String::with_capacity(9);
    for (idx, b) in bytes.iter().enumerate() {
        if idx == 4 {
            out.push('-');
        }
        out.push(SHORT_CODE_ALPHABET[(b & 0x1F) as usize] as char);
    }
    out
}

/// Normalize a user-entered short code by stripping dashes/spaces and uppercasing ASCII letters.
pub fn normalize_short_code(raw: &str) -> String {
    raw.chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .map(|ch| ch.to_ascii_uppercase())
        .collect()
}

/// In-memory single-use short-code store with per-window failed-attempt throttling.
#[derive(Default, Debug)]
pub struct ShortCodeStore {
    entries: HashMap<String, ShortCodeEntry>,
    failed_attempts: Vec<u64>,
}

impl ShortCodeStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn insert(&mut self, short_code: &str, entry: ShortCodeEntry) {
        let key = normalize_short_code(short_code);
        if !key.is_empty() {
            self.entries.insert(key, entry);
        }
    }

    pub fn prune_expired(&mut self, now: u64) {
        self.entries.retain(|_, entry| now <= entry.expires_at);
        self.failed_attempts
            .retain(|ts| now.saturating_sub(*ts) < 60);
    }

    pub fn remove_by_ticket_id(&mut self, ticket_id: &str) {
        self.entries.retain(|_, entry| entry.ticket_id != ticket_id);
    }

    pub fn clear(&mut self) {
        self.entries.clear();
        self.failed_attempts.clear();
    }

    /// Atomically redeem a single-use short code, returning its signed pairing URI and optional
    /// target session metadata. Enforces a 60-second failure throttle to prevent brute force.
    pub fn redeem(
        &mut self,
        raw_code: &str,
        now: u64,
    ) -> Result<ShortCodeEntry, ShortCodeRedeemError> {
        self.prune_expired(now);
        if self.failed_attempts.len() >= 8 {
            return Err(ShortCodeRedeemError::RateLimited);
        }
        let key = normalize_short_code(raw_code);
        if key.len() != 8 {
            self.failed_attempts.push(now);
            return Err(ShortCodeRedeemError::InvalidOrExpired);
        }
        match self.entries.remove(&key) {
            Some(entry) if now <= entry.expires_at => Ok(entry),
            _ => {
                self.failed_attempts.push(now);
                Err(ShortCodeRedeemError::InvalidOrExpired)
            }
        }
    }
}

/// Shared host runtime dependencies passed to every direct or relayed connection handler.
#[derive(Clone)]
pub struct HostShared {
    pub db: Arc<Database>,
    pub app: Option<AppHandle>,
    pub host_identity: Arc<IdentityKeyPair>,
    pub tickets: Arc<Mutex<PairingTicketStore>>,
    pub short_codes: Arc<Mutex<ShortCodeStore>>,
    pub connections: Arc<ActiveConnections>,
    pub bound_port: Arc<Mutex<Option<u16>>>,
    pub quick_tunnel_url: Arc<Mutex<Option<String>>>,
    pub web_root_override: Option<std::path::PathBuf>,
}

/// Drive a single logical peer channel (either a direct WebSocket or one `conn_id` over relay)
/// using binary byte frames (`inbound_rx` -> `outbound_tx`).
pub async fn run_peer_session(
    shared: HostShared,
    transport: TransportKind,
    mut inbound_rx: mpsc::Receiver<Vec<u8>>,
    outbound_tx: mpsc::Sender<Vec<u8>>,
) {
    // Stage 1: Handshake / Pairing negotiation (strictly before encrypted session begins).
    let (cipher, device_id, device_name, device_platform) = loop {
        let Some(raw) = inbound_rx.recv().await else {
            return;
        };
        let msg: HandshakeMessage = match serde_json::from_slice(&raw) {
            Ok(msg) => msg,
            Err(err) => {
                let _ = send_handshake(
                    &outbound_tx,
                    &HandshakeMessage::Reject {
                        error: RpcErrorPayload::new(
                            ErrorCode::InvalidRequest,
                            format!("Invalid handshake frame: {err}"),
                        ),
                    },
                )
                .await;
                return;
            }
        };

        match msg {
            HandshakeMessage::PairRequest(req) => {
                let response = handle_pair_request(&shared, transport, &req);
                match response {
                    Ok(pair_resp) => {
                        let _ = send_handshake(
                            &outbound_tx,
                            &HandshakeMessage::PairResponse(pair_resp),
                        )
                        .await;
                        // Allow the newly paired client to either close cleanly or proceed
                        // immediately into `ClientHello` on the same transport.
                        continue;
                    }
                    Err(error) => {
                        let _ = send_handshake(&outbound_tx, &HandshakeMessage::Reject { error })
                            .await;
                        return;
                    }
                }
            }
            HandshakeMessage::ClientHello(hello) => {
                match start_server_handshake(&shared, transport, &hello) {
                    Ok((server_hs, server_hello, dev_id, dev_name, dev_platform)) => {
                        if send_handshake(
                            &outbound_tx,
                            &HandshakeMessage::ServerHello(server_hello),
                        )
                        .await
                        .is_err()
                        {
                            return;
                        }
                        let Some(finish_raw) = inbound_rx.recv().await else {
                            return;
                        };
                        let finish = match serde_json::from_slice::<HandshakeMessage>(&finish_raw) {
                            Ok(HandshakeMessage::ClientFinish(finish)) => finish,
                            _ => {
                                let _ = send_handshake(
                                    &outbound_tx,
                                    &HandshakeMessage::Reject {
                                        error: RpcErrorPayload::new(
                                            ErrorCode::Unauthenticated,
                                            "Expected client_finish handshake frame",
                                        ),
                                    },
                                )
                                .await;
                                return;
                            }
                        };
                        match server_hs.verify_client_finish(&finish) {
                            Ok((cipher, _outcome)) => {
                                break (cipher, dev_id, dev_name, dev_platform)
                            }
                            Err(err) => {
                                let _ = record_audit(
                                    &shared.db,
                                    AuditEventKind::ForbiddenRejected,
                                    AuditOutcome::Denied,
                                    Some(&dev_id),
                                    Some(&dev_name),
                                    Some(transport),
                                    Some("handshake_verify_failed"),
                                    None,
                                    Some(ErrorCode::Unauthenticated),
                                );
                                let _ = send_handshake(
                                    &outbound_tx,
                                    &HandshakeMessage::Reject {
                                        error: RpcErrorPayload::new(
                                            ErrorCode::Unauthenticated,
                                            format!("Handshake authentication failed: {err}"),
                                        ),
                                    },
                                )
                                .await;
                                return;
                            }
                        }
                    }
                    Err(error) => {
                        let _ = send_handshake(&outbound_tx, &HandshakeMessage::Reject { error })
                            .await;
                        return;
                    }
                }
            }
            _ => {
                let _ = send_handshake(
                    &outbound_tx,
                    &HandshakeMessage::Reject {
                        error: RpcErrorPayload::new(
                            ErrorCode::Unauthenticated,
                            "Unauthenticated connection must start with pair_request or client_hello",
                        ),
                    },
                )
                .await;
                return;
            }
        }
    };

    // Stage 2: Authenticated E2EE session loop.
    let connection_id = uuid::Uuid::new_v4().to_string();
    let now = unix_now_secs();
    let _ = touch_device_seen(&shared.db, &device_id, transport, now);
    let _ = record_audit(
        &shared.db,
        AuditEventKind::Connected,
        AuditOutcome::Allowed,
        Some(&device_id),
        Some(&device_name),
        Some(transport),
        Some("session_connected"),
        None,
        None,
    );

    let (ctrl_tx, mut ctrl_rx) = mpsc::unbounded_channel();
    shared.connections.register(
        ActiveConnectionInfo {
            connection_id: connection_id.clone(),
            device_id: device_id.clone(),
            device_name: device_name.clone(),
            transport,
            connected_at: now,
        },
        ctrl_tx,
    );
    emit_desktop_changed(
        shared.app.as_ref(),
        MobileRemoteChangedEvent {
            kind: "device_connected".to_owned(),
            device_id: Some(device_id.clone()),
            device_name: Some(device_name.clone()),
            platform: Some(device_platform),
            transport: Some(transport),
            state: None,
            error: None,
            timestamp: now,
        },
    );

    let (mut send_cipher, mut recv_cipher) = cipher.split();
    let mut event_rx = events::subscribe();
    let mut event_seq = 0u64;
    let mut subscribed = false;

    let rpc_ctx = RpcContext {
        db: Arc::clone(&shared.db),
        app: shared.app.clone(),
        device_id: device_id.clone(),
        device_name: device_name.clone(),
        transport,
    };

    loop {
        tokio::select! {
            maybe_frame = inbound_rx.recv() => {
                let Some(frame) = maybe_frame else {
                    break;
                };
                let plaintext = match recv_cipher.decrypt(&frame) {
                    Ok(pt) => pt,
                    Err(_) => {
                        // AEAD failure or nonce replay -> immediately drop connection (R2).
                        let _ = record_audit(
                            &shared.db,
                            AuditEventKind::ForbiddenRejected,
                            AuditOutcome::Denied,
                            Some(&device_id),
                            Some(&device_name),
                            Some(transport),
                            Some("cipher_or_replay_rejected"),
                            None,
                            Some(ErrorCode::Unauthenticated),
                        );
                        break;
                    }
                };
                let _ = touch_device_seen(&shared.db, &device_id, transport, unix_now_secs());

                match parse_and_authorize(&shared.db, &device_id, transport, &plaintext) {
                    Ok(AuthorizedWireMessage::Ping { timestamp }) => {
                        if send_encrypted(&mut send_cipher, &outbound_tx, &WireMessage::Pong { timestamp }).await.is_err() {
                            break;
                        }
                    }
                    Ok(AuthorizedWireMessage::Pong { .. }) => {}
                    Ok(AuthorizedWireMessage::Request { id, request }) => {
                        if matches!(*request, mobile_protocol::RpcRequest::Subscribe { .. }) {
                            subscribed = true;
                        }
                        let result = dispatch_rpc(rpc_ctx.clone(), *request).await;
                        let wire = WireMessage::Response { id, result };
                        if send_encrypted(&mut send_cipher, &outbound_tx, &wire).await.is_err() {
                            break;
                        }
                    }
                    Err(rejection) => {
                        let wire = WireMessage::Response {
                            id: rejection.request_id,
                            result: RpcResult::Err { error: rejection.error },
                        };
                        let _ = send_encrypted(&mut send_cipher, &outbound_tx, &wire).await;
                        if rejection.disconnect {
                            break;
                        }
                    }
                }
            }
            maybe_ctrl = ctrl_rx.recv() => {
                let Some(ctrl) = maybe_ctrl else {
                    break;
                };
                match ctrl {
                    ConnectionControl::PushEvent(event) => {
                        event_seq = event_seq.saturating_add(1);
                        let wire = WireMessage::Event { seq: event_seq, event };
                        if send_encrypted(&mut send_cipher, &outbound_tx, &wire).await.is_err() {
                            break;
                        }
                    }
                    ConnectionControl::Disconnect { .. } => {
                        break;
                    }
                }
            }
            event_res = event_rx.recv(), if subscribed => {
                match event_res {
                    Ok(event) => {
                        event_seq = event_seq.saturating_add(1);
                        let wire = WireMessage::Event { seq: event_seq, event };
                        if send_encrypted(&mut send_cipher, &outbound_tx, &wire).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        // Subscriber lagged: push fresh Attention snapshot so UI never drifts.
                        let attn = crate::mobile_remote::attention::collect_live_attention_with_db(
                            Some(&shared.db),
                        );
                        event_seq = event_seq.saturating_add(1);
                        let wire = WireMessage::Event {
                            seq: event_seq,
                            event: RemoteEvent::AttentionUpdated {
                                items: attn.items,
                                secret_notices: attn.secret_notices,
                            },
                        };
                        if send_encrypted(&mut send_cipher, &outbound_tx, &wire).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    }

    shared.connections.unregister(&connection_id);
    // Release any PTY terminal width ownership held by this device if it has no other active connection.
    let still_connected = shared
        .connections
        .list()
        .iter()
        .any(|info| info.device_id == device_id);
    if !still_connected {
        crate::session_host::release_mobile_width_owner(&device_id);
    }
    let _ = record_audit(
        &shared.db,
        AuditEventKind::Disconnected,
        AuditOutcome::Allowed,
        Some(&device_id),
        Some(&device_name),
        Some(transport),
        Some("session_disconnected"),
        None,
        None,
    );
    emit_desktop_changed(
        shared.app.as_ref(),
        MobileRemoteChangedEvent {
            kind: "device_disconnected".to_owned(),
            device_id: Some(device_id),
            device_name: Some(device_name),
            platform: Some(device_platform),
            transport: Some(transport),
            state: None,
            error: None,
            timestamp: unix_now_secs(),
        },
    );
}

fn handle_pair_request(
    shared: &HostShared,
    transport: TransportKind,
    req: &mobile_protocol::PairRequest,
) -> Result<PairResponse, RpcErrorPayload> {
    let config = load_config(&shared.db)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
    if !config.enabled {
        return Err(RpcErrorPayload::service_disabled());
    }

    let now = unix_now_secs();
    let verified = {
        let mut store = shared.tickets.lock().map_err(|_| {
            RpcErrorPayload::new(ErrorCode::InternalError, "Pairing ticket store unavailable")
        })?;
        store.verify_and_consume(req, now)
    };

    let (ticket, device_pub) = match verified {
        Ok(pair) => pair,
        Err(err) => {
            let code = match err {
                ProtocolError::PairingTicketExpired { .. } => ErrorCode::PairingExpired,
                ProtocolError::PairingTicketReplayed => ErrorCode::PairingReplayed,
                _ => ErrorCode::PairingInvalid,
            };
            let _ = record_audit(
                &shared.db,
                AuditEventKind::PairRejected,
                AuditOutcome::Denied,
                None,
                Some(&req.device_name),
                Some(transport),
                Some("pair_request"),
                None,
                Some(code),
            );
            return Err(RpcErrorPayload::new(code, err.to_string()));
        }
    };

    if let Ok(mut codes) = shared.short_codes.lock() {
        codes.remove_by_ticket_id(&ticket.ticket_id);
    }

    let device_id = device_pub.device_id();
    let device_name = if req.device_name.trim().is_empty() {
        "Mobile Companion".to_owned()
    } else {
        req.device_name.trim().chars().take(64).collect()
    };
    let permission = DevicePermission::Control;

    upsert_paired_device(
        &shared.db,
        &PairedDeviceRecord {
            device_id: device_id.clone(),
            name: device_name.clone(),
            platform: req.platform,
            pubkey_b64: device_pub.to_b64(),
            permission,
            created_at: now,
            last_seen_at: now,
            last_transport: Some(transport),
            revoked_at: None,
        },
    )
    .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;

    let _ = record_audit(
        &shared.db,
        AuditEventKind::Paired,
        AuditOutcome::Allowed,
        Some(&device_id),
        Some(&device_name),
        Some(transport),
        Some("pair_device"),
        None,
        None,
    );

    emit_desktop_changed(
        shared.app.as_ref(),
        MobileRemoteChangedEvent {
            kind: "device_paired".to_owned(),
            device_id: Some(device_id.clone()),
            device_name: Some(device_name.clone()),
            platform: Some(req.platform),
            transport: Some(transport),
            state: None,
            error: None,
            timestamp: now,
        },
    );

    let bound_port = shared.bound_port.lock().ok().and_then(|p| *p);
    let quick_tunnel_url = shared.quick_tunnel_url.lock().ok().and_then(|u| u.clone());
    let endpoints =
        build_endpoint_candidates_with_tunnel(&config, bound_port, quick_tunnel_url.as_deref());
    let relay_room_id = (!config.relay_room_id.trim().is_empty())
        .then(|| config.relay_room_id.clone());

    Ok(PairResponse::sign(
        &shared.host_identity,
        ticket.ticket_id,
        config.host_name,
        &device_pub,
        permission,
        endpoints,
        relay_room_id,
        now,
    ))
}

fn start_server_handshake(
    shared: &HostShared,
    transport: TransportKind,
    hello: &mobile_protocol::ClientHello,
) -> Result<
    (
        ServerHandshake,
        mobile_protocol::ServerHello,
        String,
        String,
        DevicePlatform,
    ),
    RpcErrorPayload,
> {
    let config = load_config(&shared.db)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
    if !config.enabled {
        return Err(RpcErrorPayload::service_disabled());
    }

    let device = get_device(&shared.db, &hello.device_id)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
    let Some(device) = device else {
        let _ = record_audit(
            &shared.db,
            AuditEventKind::ForbiddenRejected,
            AuditOutcome::Denied,
            Some(&hello.device_id),
            None,
            Some(transport),
            Some("unknown_device_handshake"),
            None,
            Some(ErrorCode::Unauthenticated),
        );
        return Err(RpcErrorPayload::new(
            ErrorCode::Unauthenticated,
            "Device is not paired with this desktop host",
        ));
    };

    if device.revoked_at.is_some() {
        let _ = record_audit(
            &shared.db,
            AuditEventKind::ForbiddenRejected,
            AuditOutcome::Denied,
            Some(&device.device_id),
            Some(&device.name),
            Some(transport),
            Some("revoked_device_handshake"),
            None,
            Some(ErrorCode::DeviceRevoked),
        );
        return Err(RpcErrorPayload::device_revoked());
    }

    let device_pub = PublicIdentity::from_b64(&device.pubkey_b64).map_err(|_| {
        RpcErrorPayload::new(ErrorCode::InternalError, "Stored device public key is invalid")
    })?;

    let (hs, server_hello) = ServerHandshake::respond(
        &shared.host_identity,
        hello,
        device_pub,
        device.permission,
        config.allow_persistent_rules,
    )
    .map_err(|err| RpcErrorPayload::new(ErrorCode::Unauthenticated, err.to_string()))?;

    Ok((hs, server_hello, device.device_id, device.name, device.platform))
}

async fn send_handshake(
    tx: &mpsc::Sender<Vec<u8>>,
    msg: &HandshakeMessage,
) -> Result<(), ()> {
    let bytes = serde_json::to_vec(msg).map_err(|_| ())?;
    tx.send(bytes).await.map_err(|_| ())
}

async fn send_encrypted(
    cipher: &mut mobile_protocol::SendCipher,
    tx: &mpsc::Sender<Vec<u8>>,
    msg: &WireMessage,
) -> Result<(), ()> {
    let frame = cipher.encrypt_json(msg).map_err(|_| ())?;
    tx.send(frame).await.map_err(|_| ())
}
