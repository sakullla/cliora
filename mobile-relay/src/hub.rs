//! Stateless in-memory room hub for 1-host-to-N-client opaque ciphertext forwarding.
//!
//! Security invariants:
//! - Never inspects, logs, decrypts, or persists `RelayFrame::Forward` payload bytes.
//! - Rooms exist strictly in volatile memory while at least one authenticated peer is connected.
//! - Every client-to-host forward frame is stamped with the client's authenticated `conn_id`.
//! - Room mutex is never held across `.await` points.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use mobile_protocol::{
    verify_relay_register_mac, ProtocolError, RelayErrorCode, RelayFrame, RelayRegister,
    RelayRegistered, RelayRole, MAX_RELAY_CONN_ID_LEN,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::{mpsc, watch};

use crate::config::{validate_room_id, RelayConfig, MAX_RELAY_NONCE_LEN};

/// Maximum entries tracked in the volatile registration nonce anti-replay cache.
const MAX_NONCE_CACHE_ENTRIES: usize = 65_536;

/// Outbound command delivered to a peer's dedicated WebSocket writer task.
#[derive(Debug)]
pub(crate) enum OutboundItem {
    /// Raw binary `RelayFrame` bytes to write as a WebSocket Binary message.
    Binary(Vec<u8>),
    /// Raw binary `RelayFrame::Error` bytes followed by a WebSocket Close frame.
    CloseWithError {
        frame: Vec<u8>,
        close_code: tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode,
        reason: &'static str,
    },
}

/// Public snapshot of non-sensitive relay health and capacity metrics (returned by `GET /healthz`).
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct RelayStats {
    pub uptime_secs: u64,
    pub active_rooms: usize,
    pub active_connections: usize,
    pub max_connections: usize,
    pub max_frame_bytes: usize,
}

/// RAII permit enforcing `RelayConfig::max_connections`.
pub(crate) struct ConnectionPermit {
    hub: Arc<RelayHub>,
}

impl Drop for ConnectionPermit {
    fn drop(&mut self) {
        self.hub.active_connections.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Active registration metadata owned by a connected peer task.
#[derive(Clone, Debug)]
pub(crate) struct PeerRegistration {
    pub room_id: String,
    pub role: RelayRole,
    pub conn_id: String,
    pub generation: u64,
}

#[derive(Clone)]
struct PeerHandle {
    generation: u64,
    tx: mpsc::Sender<OutboundItem>,
    cancel: watch::Sender<bool>,
}

impl PeerHandle {
    fn send_binary(&self, encoded: Vec<u8>) {
        match self.tx.try_send(OutboundItem::Binary(encoded)) {
            Ok(()) => {}
            Err(mpsc::error::TrySendError::Full(_)) => {
                // Disconnect hopelessly stalled peers rather than silently dropping a
                // ciphertext frame (which would desync monotonic AEAD nonces) or blocking
                // other healthy peers in the room.
                let _ = self.cancel.send(true);
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {}
        }
    }
}

#[derive(Default)]
struct Room {
    host: Option<PeerHandle>,
    clients: HashMap<String, PeerHandle>,
}

impl Room {
    fn is_empty(&self) -> bool {
        self.host.is_none() && self.clients.is_empty()
    }
}

#[derive(Default)]
struct NonceCache {
    /// Fixed-size 32-byte SHA-256 digest of length-prefixed `(room_id, nonce_b64)` -> expiry unix secs.
    entries: HashMap<[u8; 32], u64>,
}

impl NonceCache {
    fn digest_key(room_id: &str, nonce_b64: &str) -> [u8; 32] {
        let mut hasher = Sha256::new();
        hasher.update(b"cliora-relay-nonce-key-v1:");
        hasher.update((room_id.len() as u32).to_be_bytes());
        hasher.update(room_id.as_bytes());
        hasher.update((nonce_b64.len() as u32).to_be_bytes());
        hasher.update(nonce_b64.as_bytes());
        hasher.finalize().into()
    }

    fn check_and_insert(
        &mut self,
        room_id: &str,
        nonce_b64: &str,
        now: u64,
        expires_at: u64,
    ) -> bool {
        let key = Self::digest_key(room_id, nonce_b64);
        if let Some(&existing_expiry) = self.entries.get(&key) {
            if existing_expiry > now {
                return false;
            }
        }

        if self.entries.len() >= MAX_NONCE_CACHE_ENTRIES {
            self.entries.retain(|_, &mut exp| exp > now);
        }
        if self.entries.len() >= MAX_NONCE_CACHE_ENTRIES {
            if let Some(oldest_key) = self
                .entries
                .iter()
                .min_by_key(|(_, &exp)| exp)
                .map(|(&k, _)| k)
            {
                self.entries.remove(&oldest_key);
            }
        }

        self.entries.insert(key, expires_at);
        true
    }
}

/// Compute the nonce anti-replay expiry timestamp so a valid future-skewed `RelayRegister`
/// cannot be replayed at any point while `verify_relay_register_mac` would still accept it.
fn nonce_expiry_secs(register_timestamp: u64, now: u64, max_skew_secs: u64) -> u64 {
    register_timestamp
        .saturating_add(max_skew_secs)
        .saturating_add(1)
        .max(now.saturating_add(1))
}

/// Shared volatile hub coordinating rooms, auth checks, and opaque ciphertext routing.
pub(crate) struct RelayHub {
    config: RelayConfig,
    started_at: Instant,
    active_connections: AtomicUsize,
    next_conn_seq: AtomicU64,
    rooms: Mutex<HashMap<String, Room>>,
    seen_nonces: Mutex<NonceCache>,
}

impl RelayHub {
    pub(crate) fn new(config: RelayConfig) -> Self {
        Self {
            config,
            started_at: Instant::now(),
            active_connections: AtomicUsize::new(0),
            next_conn_seq: AtomicU64::new(0),
            rooms: Mutex::new(HashMap::new()),
            seen_nonces: Mutex::new(NonceCache::default()),
        }
    }

    pub(crate) fn config(&self) -> &RelayConfig {
        &self.config
    }

    pub(crate) fn stats(&self) -> RelayStats {
        let active_rooms = self.rooms.lock().map(|r| r.len()).unwrap_or(0);
        RelayStats {
            uptime_secs: self.started_at.elapsed().as_secs(),
            active_rooms,
            active_connections: self.active_connections.load(Ordering::Acquire),
            max_connections: self.config.max_connections,
            max_frame_bytes: self.config.max_frame_bytes,
        }
    }

    /// Attempt to reserve a global WebSocket connection slot.
    pub(crate) fn try_acquire_connection(self: &Arc<Self>) -> Option<ConnectionPermit> {
        let mut current = self.active_connections.load(Ordering::Acquire);
        loop {
            if current >= self.config.max_connections {
                return None;
            }
            match self.active_connections.compare_exchange_weak(
                current,
                current + 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return Some(ConnectionPermit { hub: Arc::clone(self) }),
                Err(observed) => current = observed,
            }
        }
    }

    /// Authenticate and register a host or mobile client inside a stateless room.
    ///
    /// On success, the peer's `RelayFrame::Registered` confirmation (and any initial
    /// `ClientConnected` signals for a host joining waiting clients) are already queued
    /// into `tx` ahead of any subsequent peer traffic.
    pub(crate) fn register(
        &self,
        register: RelayRegister,
        tx: mpsc::Sender<OutboundItem>,
        cancel: watch::Sender<bool>,
    ) -> Result<PeerRegistration, (RelayErrorCode, String)> {
        validate_room_id(&register.room_id)
            .map_err(|msg| (RelayErrorCode::AuthFailed, msg.to_owned()))?;

        if register.nonce_b64.is_empty()
            || register.nonce_b64.len() > MAX_RELAY_NONCE_LEN
            || register.nonce_b64.chars().any(char::is_control)
        {
            return Err((
                RelayErrorCode::AuthFailed,
                "invalid registration nonce".to_owned(),
            ));
        }

        if let Some(ref conn_id) = register.conn_id {
            if conn_id.is_empty()
                || conn_id.len() > MAX_RELAY_CONN_ID_LEN
                || conn_id.chars().any(char::is_control)
            {
                return Err((
                    RelayErrorCode::ProtocolError,
                    "invalid conn_id in register frame".to_owned(),
                ));
            }
        }

        let candidate_tokens = self.config.auth.resolve_room_tokens(&register.room_id);
        if candidate_tokens.is_empty() {
            return Err((
                RelayErrorCode::AuthFailed,
                "room authentication failed".to_owned(),
            ));
        }

        let now = unix_timestamp_secs();
        let mut verified = false;
        for token in &candidate_tokens {
            match verify_relay_register_mac(
                token.as_slice(),
                &register,
                now,
                self.config.auth_clock_skew_secs,
            ) {
                Ok(()) => {
                    verified = true;
                    break;
                }
                Err(ProtocolError::ProtocolVersionMismatch { expected, actual }) => {
                    return Err((
                        RelayErrorCode::ProtocolError,
                        format!("protocol mismatch: expected {expected}, got {actual}"),
                    ));
                }
                Err(_) => {}
            }
        }
        if !verified {
            return Err((
                RelayErrorCode::AuthFailed,
                "room authentication failed".to_owned(),
            ));
        }

        // Record nonce only AFTER HMAC verification succeeds so unauthenticated peers cannot
        // fill the nonce cache, and retain it until `register.timestamp + skew` has passed.
        let expires_at =
            nonce_expiry_secs(register.timestamp, now, self.config.auth_clock_skew_secs);
        let fresh_nonce = self
            .seen_nonces
            .lock()
            .expect("nonce cache mutex poisoned")
            .check_and_insert(&register.room_id, &register.nonce_b64, now, expires_at);
        if !fresh_nonce {
            return Err((
                RelayErrorCode::AuthFailed,
                "replayed registration nonce".to_owned(),
            ));
        }

        let generation = self.next_conn_seq.fetch_add(1, Ordering::Relaxed) + 1;
        let conn_id = match register.conn_id {
            Some(id) => id,
            None => match register.role {
                RelayRole::Host => format!("host-{generation}"),
                RelayRole::Client => format!("client-{generation}"),
            },
        };
        let room_id = register.room_id;
        let role = register.role;

        let handle = PeerHandle {
            generation,
            tx: tx.clone(),
            cancel,
        };

        let mut notify_clients_host_online: Vec<PeerHandle> = Vec::new();
        let mut notify_host_client_connected: Option<PeerHandle> = None;

        {
            let mut rooms = self.rooms.lock().expect("rooms mutex poisoned");
            if !rooms.contains_key(&room_id) && rooms.len() >= self.config.max_rooms {
                return Err((
                    RelayErrorCode::RoomFull,
                    "relay active room limit reached".to_owned(),
                ));
            }

            let room = rooms.entry(room_id.clone()).or_default();
            match role {
                RelayRole::Host => {
                    if room.host.is_some() {
                        if room.is_empty() {
                            rooms.remove(&room_id);
                        }
                        return Err((
                            RelayErrorCode::HostAlreadyConnected,
                            "a host is already connected to this room".to_owned(),
                        ));
                    }

                    let registered_bytes = encode_frame_unchecked(&RelayFrame::Registered(
                        RelayRegistered {
                            room_id: room_id.clone(),
                            role,
                            conn_id: conn_id.clone(),
                            host_online: true,
                        },
                    ));
                    let _ = tx.try_send(OutboundItem::Binary(registered_bytes));

                    // Inform the newly joined host about any clients already waiting in the room,
                    // and collect those clients to receive `HostOnline` after releasing the lock.
                    let mut existing_client_ids: Vec<String> = room.clients.keys().cloned().collect();
                    existing_client_ids.sort();
                    for client_id in existing_client_ids {
                        let notice = encode_frame_unchecked(&RelayFrame::ClientConnected {
                            room_id: room_id.clone(),
                            conn_id: client_id.clone(),
                        });
                        let _ = tx.try_send(OutboundItem::Binary(notice));
                        if let Some(client_handle) = room.clients.get(&client_id) {
                            notify_clients_host_online.push(client_handle.clone());
                        }
                    }

                    room.host = Some(handle);
                }
                RelayRole::Client => {
                    if room.clients.len() >= self.config.max_clients_per_room {
                        if room.is_empty() {
                            rooms.remove(&room_id);
                        }
                        return Err((
                            RelayErrorCode::RoomFull,
                            "room client limit reached".to_owned(),
                        ));
                    }
                    if room.clients.contains_key(&conn_id) {
                        if room.is_empty() {
                            rooms.remove(&room_id);
                        }
                        return Err((
                            RelayErrorCode::ProtocolError,
                            "conn_id is already active in this room".to_owned(),
                        ));
                    }

                    let host_online = room.host.is_some();
                    let registered_bytes = encode_frame_unchecked(&RelayFrame::Registered(
                        RelayRegistered {
                            room_id: room_id.clone(),
                            role,
                            conn_id: conn_id.clone(),
                            host_online,
                        },
                    ));
                    let _ = tx.try_send(OutboundItem::Binary(registered_bytes));

                    room.clients.insert(conn_id.clone(), handle);
                    notify_host_client_connected = room.host.clone();
                }
            }
        }

        // Send cross-peer notifications strictly outside the room mutex.
        if !notify_clients_host_online.is_empty() {
            let host_online_bytes = encode_frame_unchecked(&RelayFrame::HostOnline {
                room_id: room_id.clone(),
            });
            for client in notify_clients_host_online {
                client.send_binary(host_online_bytes.clone());
            }
        }

        if let Some(host) = notify_host_client_connected {
            let connected_bytes = encode_frame_unchecked(&RelayFrame::ClientConnected {
                room_id: room_id.clone(),
                conn_id: conn_id.clone(),
            });
            host.send_binary(connected_bytes);
        }

        Ok(PeerRegistration {
            room_id,
            role,
            conn_id,
            generation,
        })
    }

    /// Route an opaque encrypted `Forward` payload between the host and a client in the same room.
    ///
    /// Never inspects, logs, or persists `payload`.
    pub(crate) fn route_forward(
        &self,
        sender: &PeerRegistration,
        target_conn_id: String,
        payload: Vec<u8>,
    ) -> Result<(), (RelayErrorCode, String)> {
        match sender.role {
            RelayRole::Client => {
                // Always stamp the authenticated client's own `conn_id` so one client can never
                // spoof traffic as another client in the same room.
                let forward = RelayFrame::Forward {
                    conn_id: sender.conn_id.clone(),
                    payload,
                };
                let encoded = self.encode_bounded_forward(&forward)?;

                let host = {
                    let rooms = self.rooms.lock().expect("rooms mutex poisoned");
                    rooms
                        .get(&sender.room_id)
                        .and_then(|room| room.host.clone())
                };

                match host {
                    Some(host_handle) => {
                        host_handle.send_binary(encoded);
                        Ok(())
                    }
                    None => Err((RelayErrorCode::HostOffline, "host is offline".to_owned())),
                }
            }
            RelayRole::Host => {
                let forward = RelayFrame::Forward {
                    conn_id: target_conn_id.clone(),
                    payload,
                };
                let encoded = self.encode_bounded_forward(&forward)?;

                let client = {
                    let rooms = self.rooms.lock().expect("rooms mutex poisoned");
                    rooms
                        .get(&sender.room_id)
                        .and_then(|room| room.clients.get(&target_conn_id).cloned())
                };

                match client {
                    Some(client_handle) => {
                        client_handle.send_binary(encoded);
                        Ok(())
                    }
                    None => Err((
                        RelayErrorCode::ClientNotFound,
                        format!("client '{target_conn_id}' is not connected"),
                    )),
                }
            }
        }
    }

    /// Remove a disconnected peer from its room and emit explicit `HostOffline` / `ClientDisconnected`
    /// notifications to remaining peers.
    pub(crate) fn unregister(&self, peer: &PeerRegistration, reason: &str) {
        let mut notify_clients_host_offline: Vec<PeerHandle> = Vec::new();
        let mut notify_host_client_disconnected: Option<PeerHandle> = None;

        {
            let mut rooms = self.rooms.lock().expect("rooms mutex poisoned");
            let mut remove_room = false;
            if let Some(room) = rooms.get_mut(&peer.room_id) {
                match peer.role {
                    RelayRole::Host => {
                        if room
                            .host
                            .as_ref()
                            .is_some_and(|h| h.generation == peer.generation)
                        {
                            room.host = None;
                            notify_clients_host_offline = room.clients.values().cloned().collect();
                        }
                    }
                    RelayRole::Client => {
                        let matches = room
                            .clients
                            .get(&peer.conn_id)
                            .is_some_and(|c| c.generation == peer.generation);
                        if matches {
                            room.clients.remove(&peer.conn_id);
                            notify_host_client_disconnected = room.host.clone();
                        }
                    }
                }
                remove_room = room.is_empty();
            }
            if remove_room {
                rooms.remove(&peer.room_id);
            }
        }

        if !notify_clients_host_offline.is_empty() {
            let offline_bytes = encode_frame_unchecked(&RelayFrame::HostOffline {
                room_id: peer.room_id.clone(),
                reason: reason.to_owned(),
            });
            for client in notify_clients_host_offline {
                client.send_binary(offline_bytes.clone());
            }
        }

        if let Some(host) = notify_host_client_disconnected {
            let disconnected_bytes = encode_frame_unchecked(&RelayFrame::ClientDisconnected {
                room_id: peer.room_id.clone(),
                conn_id: peer.conn_id.clone(),
                reason: reason.to_owned(),
            });
            host.send_binary(disconnected_bytes);
        }
    }

    fn encode_bounded_forward(
        &self,
        frame: &RelayFrame,
    ) -> Result<Vec<u8>, (RelayErrorCode, String)> {
        let encoded = frame.encode().map_err(|err| match err {
            ProtocolError::FrameTooLarge { len, max } => (
                RelayErrorCode::FrameTooLarge,
                format!("frame size {len} exceeds limit {max}"),
            ),
            other => (RelayErrorCode::ProtocolError, other.to_string()),
        })?;
        if encoded.len() > self.config.max_frame_bytes {
            return Err((
                RelayErrorCode::FrameTooLarge,
                format!(
                    "frame size {} exceeds configured limit {}",
                    encoded.len(),
                    self.config.max_frame_bytes
                ),
            ));
        }
        Ok(encoded)
    }
}

pub(crate) fn encode_frame_unchecked(frame: &RelayFrame) -> Vec<u8> {
    frame
        .encode()
        .expect("relay control frames always fit within MAX_FRAME_BYTES")
}

pub(crate) fn unix_timestamp_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[cfg(test)]
mod tests {
    use super::{nonce_expiry_secs, NonceCache};

    #[test]
    fn nonce_cache_blocks_future_skewed_replay_for_entire_validity_window() {
        let mut cache = NonceCache::default();
        let now = 10_000u64;
        let skew = 300u64;
        // Peer clock is ahead by the maximum allowed skew (+300s).
        let peer_ts = now + skew;
        let expires_at = nonce_expiry_secs(peer_ts, now, skew);
        assert_eq!(expires_at, peer_ts + skew + 1);

        assert!(cache.check_and_insert("room-a", "nonce-1", now, expires_at));
        // Previously expired at `now + skew + 1` (10_301), leaving 10_301..=10_600 replayable!
        // Now still rejected throughout the entire window where `peer_ts` passes skew checks.
        assert!(!cache.check_and_insert("room-a", "nonce-1", now + skew + 1, expires_at));
        assert!(!cache.check_and_insert("room-a", "nonce-1", peer_ts + skew, expires_at));
        // Only once `peer_ts` itself would be rejected by skew check (`now >= peer_ts + skew + 1`)
        // may the entry expire.
        assert!(cache.check_and_insert("room-a", "nonce-1", peer_ts + skew + 1, expires_at + 10));
    }

    #[test]
    fn nonce_cache_keys_are_room_scoped_without_boundary_ambiguity() {
        let mut cache = NonceCache::default();
        assert!(cache.check_and_insert("room\0a", "b", 100, 500));
        assert!(cache.check_and_insert("room", "a\0b", 100, 500));
    }
}
