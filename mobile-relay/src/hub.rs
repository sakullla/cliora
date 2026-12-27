//! Stateless in-memory room hub for 1-host-to-N-client opaque ciphertext forwarding (`cliora-remote-v2`).
//!
//! Security & performance invariants:
//! - Never inspects, logs, decrypts, or persists `RelayFrame::Forward` payload bytes.
//! - Rooms exist strictly in volatile memory while at least one authenticated peer is connected.
//! - Every client-to-host forward frame is stamped with the client's authenticated `conn_id`
//!   (zero-copy when already matching; single re-frame copy only on spoofing/mismatch).
//! - Host-to-client forward frames are routed zero-copy using reference-counted `Bytes`.
//! - Room map and per-room state use read/write locks so concurrent forward routing across and
//!   within rooms runs under shared read locks without blocking across `.await` points.
//! - Newly authenticated hosts with a newer `session_epoch` (or equal epoch + newer timestamp)
//!   atomically preempt stale host sockets (`RelayErrorCode::HostReplaced`) while preserving
//!   all connected clients.

use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap};
use std::net::IpAddr;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use mobile_protocol::{
    encode_forward_frame, verify_relay_register_mac, ProtocolError, RelayErrorCode, RelayFrame,
    RelayRegister, RelayRegistered, RelayRole, MAX_RELAY_CONN_ID_LEN,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::Bytes;

use crate::config::{validate_room_id, RelayConfig, MAX_RELAY_NONCE_LEN};

/// Maximum entries tracked in the volatile registration nonce anti-replay cache.
const MAX_NONCE_CACHE_ENTRIES: usize = 65_536;

/// Maximum distinct IP addresses tracked in the volatile pre-auth rate limiter.
const MAX_RATE_LIMIT_IPS: usize = 16_384;

/// Idle duration after which a full IP token bucket may be pruned.
const RATE_LIMIT_IDLE_SECS: u64 = 120;

/// Outbound command delivered to a peer's dedicated WebSocket writer task.
#[derive(Debug)]
pub(crate) enum OutboundItem {
    /// Raw binary `RelayFrame` bytes to write as a WebSocket Binary message.
    Binary(Bytes),
    /// Raw binary `RelayFrame::Error` bytes followed by a WebSocket Close frame.
    CloseWithError {
        frame: Bytes,
        close_code: CloseCode,
        reason: &'static str,
    },
    /// Clean WebSocket Close frame (used after draining preceding outbound frames on host-directed disconnect).
    Close {
        close_code: CloseCode,
        reason: &'static str,
    },
}

/// Cancellation reason signaled from hub/writer to a connection's reader loop.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum CancelSignal {
    None,
    /// Immediate teardown (slow consumer, write error, or stalled evicted socket).
    ForceClose,
    /// Evicted by a newer host session; drain queued `HostReplaced` error frame before closing.
    ReplacedFlush,
    /// Disconnected by room host (`RelayFrame::ClientDisconnected`); drain queued close frames before closing.
    ClientKickedFlush,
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

/// Aggregate operational metrics exposed via OpenMetrics `/metrics` (zero room/client PII or secrets).
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct RelayMetricsSnapshot {
    pub uptime_secs: u64,
    pub active_rooms: usize,
    pub active_connections: usize,
    pub unauthenticated_connections: usize,
    pub auth_ok_total: u64,
    pub auth_failed_total: u64,
    pub nonce_replayed_total: u64,
    pub rate_limited_total: u64,
    pub host_preemptions_total: u64,
    pub slow_consumer_disconnects_total: u64,
    pub forwarded_frames_total: u64,
    pub forwarded_bytes_total: u64,
    pub webpush_ok_total: u64,
    pub webpush_failed_total: u64,
    pub webpush_gone_total: u64,
}

#[derive(Default)]
struct RelayMetrics {
    auth_ok_total: AtomicU64,
    auth_failed_total: AtomicU64,
    nonce_replayed_total: AtomicU64,
    rate_limited_total: AtomicU64,
    host_preemptions_total: AtomicU64,
    slow_consumer_disconnects_total: AtomicU64,
    forwarded_frames_total: AtomicU64,
    forwarded_bytes_total: AtomicU64,
    webpush_ok_total: AtomicU64,
    webpush_failed_total: AtomicU64,
    webpush_gone_total: AtomicU64,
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

/// RAII permit enforcing `RelayConfig::max_unauthenticated_connections` during WS handshake/auth.
pub(crate) struct UnauthPermit {
    hub: Arc<RelayHub>,
}

impl Drop for UnauthPermit {
    fn drop(&mut self) {
        self.hub
            .unauthenticated_connections
            .fetch_sub(1, Ordering::AcqRel);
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
    cancel: watch::Sender<CancelSignal>,
}

impl PeerHandle {
    /// Enqueue a binary frame; returns `true` if this call newly triggered a slow-consumer disconnect.
    fn send_binary(&self, encoded: Bytes) -> bool {
        match self.tx.try_send(OutboundItem::Binary(encoded)) {
            Ok(()) => false,
            Err(mpsc::error::TrySendError::Full(_)) => {
                // Disconnect hopelessly stalled peers rather than silently dropping a
                // ciphertext frame (which would desync monotonic AEAD nonces) or blocking
                // other healthy peers in the room.
                self.cancel.send_if_modified(|state| {
                    if *state == CancelSignal::None {
                        *state = CancelSignal::ForceClose;
                        true
                    } else {
                        false
                    }
                })
            }
            Err(mpsc::error::TrySendError::Closed(_)) => false,
        }
    }

    fn disconnect_by_host(&self) {
        match self.tx.try_send(OutboundItem::Close {
            close_code: CloseCode::Policy,
            reason: "disconnected_by_host",
        }) {
            Ok(()) => {
                let _ = self.cancel.send(CancelSignal::ClientKickedFlush);
            }
            Err(_) => {
                let _ = self.cancel.send(CancelSignal::ForceClose);
            }
        }
    }

    fn evict_replaced(&self) {
        let frame = encode_frame_unchecked(&RelayFrame::Error {
            code: RelayErrorCode::HostReplaced,
            message: "host connection replaced by a newer host session".to_owned(),
        });
        match self.tx.try_send(OutboundItem::CloseWithError {
            frame,
            close_code: CloseCode::Policy,
            reason: "host_replaced",
        }) {
            Ok(()) => {
                let _ = self.cancel.send(CancelSignal::ReplacedFlush);
            }
            Err(_) => {
                // Evicted socket is already stalled/full or closed; force immediate teardown.
                let _ = self.cancel.send(CancelSignal::ForceClose);
            }
        }
    }
}

struct HostSlot {
    handle: PeerHandle,
    session_epoch: u64,
    register_timestamp: u64,
}

#[derive(Default)]
struct Room {
    host: Option<HostSlot>,
    clients: HashMap<String, PeerHandle>,
}

impl Room {
    fn is_empty(&self) -> bool {
        self.host.is_none() && self.clients.is_empty()
    }
}

/// Registration nonce anti-replay cache with min-heap expiry queue (eliminates O(N) eviction scans).
#[derive(Default)]
struct NonceCache {
    /// Fixed-size 32-byte SHA-256 digest of length-prefixed `(room_id, nonce_b64)` -> expiry unix secs.
    entries: HashMap<[u8; 32], u64>,
    /// Min-heap ordered by earliest `expires_at` for amortized O(1)/O(log N) expiry & capacity eviction.
    expiry_heap: BinaryHeap<Reverse<(u64, [u8; 32])>>,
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

    fn purge_expired(&mut self, now: u64) {
        while let Some(&Reverse((exp, key))) = self.expiry_heap.peek() {
            if exp > now {
                break;
            }
            self.expiry_heap.pop();
            if self.entries.get(&key) == Some(&exp) {
                self.entries.remove(&key);
            }
        }
    }

    fn check_and_insert(
        &mut self,
        room_id: &str,
        nonce_b64: &str,
        now: u64,
        expires_at: u64,
    ) -> bool {
        self.purge_expired(now);

        let key = Self::digest_key(room_id, nonce_b64);
        if let Some(&existing_expiry) = self.entries.get(&key) {
            if existing_expiry > now {
                return false;
            }
        }

        while self.entries.len() >= MAX_NONCE_CACHE_ENTRIES {
            let Some(Reverse((exp, oldest_key))) = self.expiry_heap.pop() else {
                self.entries.clear();
                break;
            };
            if self.entries.get(&oldest_key) == Some(&exp) {
                self.entries.remove(&oldest_key);
            }
        }

        // Prevent stale duplicate heap entries from growing unboundedly if keys are repeatedly reused
        // after expiry.
        if self.expiry_heap.len() > MAX_NONCE_CACHE_ENTRIES.saturating_mul(2) {
            self.expiry_heap = self
                .entries
                .iter()
                .map(|(&k, &exp)| Reverse((exp, k)))
                .collect();
        }

        self.entries.insert(key, expires_at);
        self.expiry_heap.push(Reverse((expires_at, key)));
        true
    }
}

/// Bounded per-IP token-bucket rate limiter protecting pre-auth HTTP and WebSocket endpoints.
struct IpTokenBucket {
    tokens: f64,
    last_refill: Instant,
}

struct IpRateLimiter {
    burst: f64,
    refill_per_sec: f64,
    buckets: HashMap<IpAddr, IpTokenBucket>,
}

impl IpRateLimiter {
    fn new(burst: usize, refill_per_sec: u32) -> Self {
        Self {
            burst: burst as f64,
            refill_per_sec: f64::from(refill_per_sec),
            buckets: HashMap::new(),
        }
    }

    fn is_enabled(&self) -> bool {
        self.burst > 0.0 && self.refill_per_sec > 0.0
    }

    fn allow(&mut self, ip: IpAddr, now: Instant) -> bool {
        if !self.is_enabled() {
            return true;
        }

        if self.buckets.len() >= MAX_RATE_LIMIT_IPS && !self.buckets.contains_key(&ip) {
            let idle_cutoff = std::time::Duration::from_secs(RATE_LIMIT_IDLE_SECS);
            self.buckets
                .retain(|_, b| now.saturating_duration_since(b.last_refill) < idle_cutoff);
            if self.buckets.len() >= MAX_RATE_LIMIT_IPS {
                // Evict one oldest-refilled bucket to stay strictly bounded in memory.
                if let Some(oldest_ip) = self
                    .buckets
                    .iter()
                    .min_by_key(|(_, b)| b.last_refill)
                    .map(|(&addr, _)| addr)
                {
                    self.buckets.remove(&oldest_ip);
                }
            }
        }

        let bucket = self.buckets.entry(ip).or_insert_with(|| IpTokenBucket {
            tokens: self.burst,
            last_refill: now,
        });
        let elapsed = now.saturating_duration_since(bucket.last_refill).as_secs_f64();
        if elapsed > 0.0 {
            bucket.tokens = (bucket.tokens + elapsed * self.refill_per_sec).min(self.burst);
            bucket.last_refill = now;
        }
        if bucket.tokens >= 1.0 {
            bucket.tokens -= 1.0;
            true
        } else {
            false
        }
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

/// Shared volatile hub coordinating rooms, auth checks, pre-auth rate limiting, and opaque routing.
pub(crate) struct RelayHub {
    config: RelayConfig,
    started_at: Instant,
    active_connections: AtomicUsize,
    unauthenticated_connections: AtomicUsize,
    next_conn_seq: AtomicU64,
    rooms: RwLock<HashMap<String, Arc<RwLock<Room>>>>,
    seen_nonces: Mutex<NonceCache>,
    rate_limiter: Mutex<IpRateLimiter>,
    metrics: RelayMetrics,
}

impl RelayHub {
    pub(crate) fn new(config: RelayConfig) -> Self {
        let rate_limiter = IpRateLimiter::new(
            config.per_ip_rate_limit_burst,
            config.per_ip_rate_limit_per_sec,
        );
        Self {
            config,
            started_at: Instant::now(),
            active_connections: AtomicUsize::new(0),
            unauthenticated_connections: AtomicUsize::new(0),
            next_conn_seq: AtomicU64::new(0),
            rooms: RwLock::new(HashMap::new()),
            seen_nonces: Mutex::new(NonceCache::default()),
            rate_limiter: Mutex::new(rate_limiter),
            metrics: RelayMetrics::default(),
        }
    }

    pub(crate) fn config(&self) -> &RelayConfig {
        &self.config
    }

    pub(crate) fn stats(&self) -> RelayStats {
        let active_rooms = self.rooms.read().map(|r| r.len()).unwrap_or(0);
        RelayStats {
            uptime_secs: self.started_at.elapsed().as_secs(),
            active_rooms,
            active_connections: self.active_connections.load(Ordering::Acquire),
            max_connections: self.config.max_connections,
            max_frame_bytes: self.config.max_frame_bytes,
        }
    }

    pub(crate) fn metrics_snapshot(&self) -> RelayMetricsSnapshot {
        let active_rooms = self.rooms.read().map(|r| r.len()).unwrap_or(0);
        RelayMetricsSnapshot {
            uptime_secs: self.started_at.elapsed().as_secs(),
            active_rooms,
            active_connections: self.active_connections.load(Ordering::Acquire),
            unauthenticated_connections: self.unauthenticated_connections.load(Ordering::Acquire),
            auth_ok_total: self.metrics.auth_ok_total.load(Ordering::Relaxed),
            auth_failed_total: self.metrics.auth_failed_total.load(Ordering::Relaxed),
            nonce_replayed_total: self.metrics.nonce_replayed_total.load(Ordering::Relaxed),
            rate_limited_total: self.metrics.rate_limited_total.load(Ordering::Relaxed),
            host_preemptions_total: self.metrics.host_preemptions_total.load(Ordering::Relaxed),
            slow_consumer_disconnects_total: self
                .metrics
                .slow_consumer_disconnects_total
                .load(Ordering::Relaxed),
            forwarded_frames_total: self.metrics.forwarded_frames_total.load(Ordering::Relaxed),
            forwarded_bytes_total: self.metrics.forwarded_bytes_total.load(Ordering::Relaxed),
            webpush_ok_total: self.metrics.webpush_ok_total.load(Ordering::Relaxed),
            webpush_failed_total: self.metrics.webpush_failed_total.load(Ordering::Relaxed),
            webpush_gone_total: self.metrics.webpush_gone_total.load(Ordering::Relaxed),
        }
    }

    /// Render aggregate metrics in OpenMetrics/Prometheus text exposition format (`0.0.4`).
    /// Never includes `room_id`, `conn_id`, client IPs, or secrets.
    pub(crate) fn render_openmetrics(&self) -> String {
        let m = self.metrics_snapshot();
        format!(
            "# HELP cliora_relay_uptime_seconds Relay process uptime in seconds.\n\
             # TYPE cliora_relay_uptime_seconds gauge\n\
             cliora_relay_uptime_seconds {}\n\
             # HELP cliora_relay_active_rooms Current number of active volatile relay rooms.\n\
             # TYPE cliora_relay_active_rooms gauge\n\
             cliora_relay_active_rooms {}\n\
             # HELP cliora_relay_active_connections Current number of active WebSocket connections.\n\
             # TYPE cliora_relay_active_connections gauge\n\
             cliora_relay_active_connections {}\n\
             # HELP cliora_relay_unauthenticated_connections Current number of pre-auth WebSocket connections.\n\
             # TYPE cliora_relay_unauthenticated_connections gauge\n\
             cliora_relay_unauthenticated_connections {}\n\
             # HELP cliora_relay_auth_ok_total Total successful room registrations.\n\
             # TYPE cliora_relay_auth_ok_total counter\n\
             cliora_relay_auth_ok_total {}\n\
             # HELP cliora_relay_auth_failed_total Total failed authentication attempts.\n\
             # TYPE cliora_relay_auth_failed_total counter\n\
             cliora_relay_auth_failed_total {}\n\
             # HELP cliora_relay_nonce_replayed_total Total rejected replayed authentication nonces.\n\
             # TYPE cliora_relay_nonce_replayed_total counter\n\
             cliora_relay_nonce_replayed_total {}\n\
             # HELP cliora_relay_rate_limited_total Total requests rejected by rate or pre-auth limits.\n\
             # TYPE cliora_relay_rate_limited_total counter\n\
             cliora_relay_rate_limited_total {}\n\
             # HELP cliora_relay_host_preemptions_total Total atomic stale-host preemptions.\n\
             # TYPE cliora_relay_host_preemptions_total counter\n\
             cliora_relay_host_preemptions_total {}\n\
             # HELP cliora_relay_slow_consumer_disconnects_total Total peers disconnected due to full outbound queues.\n\
             # TYPE cliora_relay_slow_consumer_disconnects_total counter\n\
             cliora_relay_slow_consumer_disconnects_total {}\n\
             # HELP cliora_relay_forwarded_frames_total Total opaque E2EE forward frames routed.\n\
             # TYPE cliora_relay_forwarded_frames_total counter\n\
             cliora_relay_forwarded_frames_total {}\n\
             # HELP cliora_relay_forwarded_bytes_total Total opaque E2EE forward payload bytes routed.\n\
             # TYPE cliora_relay_forwarded_bytes_total counter\n\
             cliora_relay_forwarded_bytes_total {}\n\
             # HELP cliora_relay_webpush_ok_total Total successful upstream Web Push deliveries.\n\
             # TYPE cliora_relay_webpush_ok_total counter\n\
             cliora_relay_webpush_ok_total {}\n\
             # HELP cliora_relay_webpush_failed_total Total failed upstream Web Push deliveries.\n\
             # TYPE cliora_relay_webpush_failed_total counter\n\
             cliora_relay_webpush_failed_total {}\n\
             # HELP cliora_relay_webpush_gone_total Total upstream Web Push deliveries returning 404/410 Gone.\n\
             # TYPE cliora_relay_webpush_gone_total counter\n\
             cliora_relay_webpush_gone_total {}\n",
            m.uptime_secs,
            m.active_rooms,
            m.active_connections,
            m.unauthenticated_connections,
            m.auth_ok_total,
            m.auth_failed_total,
            m.nonce_replayed_total,
            m.rate_limited_total,
            m.host_preemptions_total,
            m.slow_consumer_disconnects_total,
            m.forwarded_frames_total,
            m.forwarded_bytes_total,
            m.webpush_ok_total,
            m.webpush_failed_total,
            m.webpush_gone_total,
        )
    }

    pub(crate) fn record_auth_failed(&self) {
        self.metrics.auth_failed_total.fetch_add(1, Ordering::Relaxed);
    }

    pub(crate) fn record_nonce_replayed(&self) {
        self.metrics
            .nonce_replayed_total
            .fetch_add(1, Ordering::Relaxed);
    }

    pub(crate) fn record_rate_limited(&self) {
        self.metrics
            .rate_limited_total
            .fetch_add(1, Ordering::Relaxed);
    }

    pub(crate) fn record_slow_consumer_disconnect(&self) {
        self.metrics
            .slow_consumer_disconnects_total
            .fetch_add(1, Ordering::Relaxed);
    }

    pub(crate) fn record_webpush_ok(&self) {
        self.metrics
            .webpush_ok_total
            .fetch_add(1, Ordering::Relaxed);
    }

    pub(crate) fn record_webpush_failed(&self) {
        self.metrics
            .webpush_failed_total
            .fetch_add(1, Ordering::Relaxed);
    }

    pub(crate) fn record_webpush_gone(&self) {
        self.metrics
            .webpush_gone_total
            .fetch_add(1, Ordering::Relaxed);
    }

    /// Check per-IP pre-auth rate limit token bucket.
    pub(crate) fn check_ip_rate_limit(&self, ip: IpAddr) -> bool {
        self.rate_limiter
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .allow(ip, Instant::now())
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
                Ok(_) => {
                    return Some(ConnectionPermit {
                        hub: Arc::clone(self),
                    })
                }
                Err(observed) => current = observed,
            }
        }
    }

    /// Attempt to reserve a bounded pre-auth WebSocket handshake/registration slot.
    pub(crate) fn try_acquire_unauthenticated(self: &Arc<Self>) -> Option<UnauthPermit> {
        let limit = self
            .config
            .max_unauthenticated_connections
            .min(self.config.max_connections);
        let mut current = self.unauthenticated_connections.load(Ordering::Acquire);
        loop {
            if current >= limit {
                return None;
            }
            match self.unauthenticated_connections.compare_exchange_weak(
                current,
                current + 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => {
                    return Some(UnauthPermit {
                        hub: Arc::clone(self),
                    })
                }
                Err(observed) => current = observed,
            }
        }
    }

    /// Authenticate and register a host or mobile client inside a stateless room.
    ///
    /// On success, the peer's `RelayFrame::Registered` confirmation (and any initial
    /// `ClientConnected` signals for a host joining/preempting waiting clients) are already queued
    /// into `tx` ahead of any subsequent peer traffic.
    pub(crate) fn register(
        &self,
        register: RelayRegister,
        tx: mpsc::Sender<OutboundItem>,
        cancel: watch::Sender<CancelSignal>,
    ) -> Result<PeerRegistration, (RelayErrorCode, String)> {
        if let Err(msg) = validate_room_id(&register.room_id) {
            self.record_auth_failed();
            return Err((RelayErrorCode::AuthFailed, msg.to_owned()));
        }

        if register.nonce_b64.is_empty()
            || register.nonce_b64.len() > MAX_RELAY_NONCE_LEN
            || register.nonce_b64.chars().any(char::is_control)
        {
            self.record_auth_failed();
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
            self.record_auth_failed();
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
                    self.record_auth_failed();
                    return Err((
                        RelayErrorCode::ProtocolVersionMismatch,
                        format!(
                            "protocol version mismatch: relay requires {expected}, peer sent {actual}; upgrade desktop, mobile companion, and relay together"
                        ),
                    ));
                }
                Err(_) => {}
            }
        }
        if !verified {
            self.record_auth_failed();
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
            self.record_nonce_replayed();
            self.record_auth_failed();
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
        let session_epoch = register.session_epoch;
        let register_timestamp = register.timestamp;

        let handle = PeerHandle {
            generation,
            tx: tx.clone(),
            cancel,
        };

        let mut notify_clients_host_online: Vec<PeerHandle> = Vec::new();
        let mut notify_host_client_connected: Option<PeerHandle> = None;
        let mut evicted_host: Option<PeerHandle> = None;

        {
            let mut rooms = self.rooms.write().expect("rooms rwlock poisoned");
            if !rooms.contains_key(&room_id) && rooms.len() >= self.config.max_rooms {
                return Err((
                    RelayErrorCode::RoomFull,
                    "relay active room limit reached".to_owned(),
                ));
            }

            let room_arc = rooms
                .entry(room_id.clone())
                .or_insert_with(|| Arc::new(RwLock::new(Room::default())))
                .clone();
            let mut room = room_arc.write().expect("room rwlock poisoned");

            match role {
                RelayRole::Host => {
                    if let Some(ref existing) = room.host {
                        let can_preempt = session_epoch > existing.session_epoch
                            || (session_epoch == existing.session_epoch
                                && register_timestamp > existing.register_timestamp);
                        if !can_preempt {
                            drop(room);
                            if room_arc.read().expect("room rwlock poisoned").is_empty() {
                                rooms.remove(&room_id);
                            }
                            return Err((
                                RelayErrorCode::HostAlreadyConnected,
                                "a host with an equal or newer session epoch is already connected to this room".to_owned(),
                            ));
                        }
                    }

                    let registered_bytes =
                        encode_frame_unchecked(&RelayFrame::Registered(RelayRegistered {
                            room_id: room_id.clone(),
                            role,
                            conn_id: conn_id.clone(),
                            host_online: true,
                        }));
                    let _ = tx.try_send(OutboundItem::Binary(registered_bytes));

                    // Inform the newly joined/preempting host about all clients already connected
                    // in the room, and collect those clients to receive `HostOnline` after releasing locks.
                    let mut existing_client_ids: Vec<String> =
                        room.clients.keys().cloned().collect();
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

                    if let Some(old_slot) = room.host.replace(HostSlot {
                        handle,
                        session_epoch,
                        register_timestamp,
                    }) {
                        evicted_host = Some(old_slot.handle);
                    }
                }
                RelayRole::Client => {
                    if room.clients.len() >= self.config.max_clients_per_room {
                        let empty = room.is_empty();
                        drop(room);
                        if empty {
                            rooms.remove(&room_id);
                        }
                        return Err((
                            RelayErrorCode::RoomFull,
                            "room client limit reached".to_owned(),
                        ));
                    }
                    if room.clients.contains_key(&conn_id) {
                        let empty = room.is_empty();
                        drop(room);
                        if empty {
                            rooms.remove(&room_id);
                        }
                        return Err((
                            RelayErrorCode::ProtocolError,
                            "conn_id is already active in this room".to_owned(),
                        ));
                    }

                    let host_online = room.host.is_some();
                    let registered_bytes =
                        encode_frame_unchecked(&RelayFrame::Registered(RelayRegistered {
                            room_id: room_id.clone(),
                            role,
                            conn_id: conn_id.clone(),
                            host_online,
                        }));
                    let _ = tx.try_send(OutboundItem::Binary(registered_bytes));

                    room.clients.insert(conn_id.clone(), handle);
                    notify_host_client_connected = room.host.as_ref().map(|slot| slot.handle.clone());
                }
            }
        }

        // Evict stale host and send cross-peer notifications strictly outside all room locks.
        self.metrics.auth_ok_total.fetch_add(1, Ordering::Relaxed);
        if let Some(old_host) = evicted_host {
            self.metrics
                .host_preemptions_total
                .fetch_add(1, Ordering::Relaxed);
            old_host.evict_replaced();
        }

        if !notify_clients_host_online.is_empty() {
            let host_online_bytes = encode_frame_unchecked(&RelayFrame::HostOnline {
                room_id: room_id.clone(),
            });
            for client in notify_clients_host_online {
                if client.send_binary(host_online_bytes.clone()) {
                    self.record_slow_consumer_disconnect();
                }
            }
        }

        if let Some(host) = notify_host_client_connected {
            let connected_bytes = encode_frame_unchecked(&RelayFrame::ClientConnected {
                room_id: room_id.clone(),
                conn_id: conn_id.clone(),
            });
            if host.send_binary(connected_bytes) {
                self.record_slow_consumer_disconnect();
            }
        }

        Ok(PeerRegistration {
            room_id,
            role,
            conn_id,
            generation,
        })
    }

    /// Host-directed disconnect of a single mobile client inside the host's own room.
    ///
    /// Leaves the host connection and all other mobile clients untouched. Returns `Ok(true)` if
    /// the target client was active and signaled to close, `Ok(false)` if it was already gone,
    /// or `Err(HostReplaced)` if the calling host has been preempted.
    pub(crate) fn disconnect_client_by_host(
        &self,
        host: &PeerRegistration,
        target_conn_id: &str,
    ) -> Result<bool, (RelayErrorCode, String)> {
        let room_arc = {
            let rooms = self.rooms.read().expect("rooms rwlock poisoned");
            rooms.get(&host.room_id).cloned()
        };
        let Some(room_arc) = room_arc else {
            return Err((
                RelayErrorCode::HostReplaced,
                "host connection replaced by a newer host session".to_owned(),
            ));
        };

        let kicked_client = {
            let mut room = room_arc.write().expect("room rwlock poisoned");
            if !room
                .host
                .as_ref()
                .is_some_and(|slot| slot.handle.generation == host.generation)
            {
                return Err((
                    RelayErrorCode::HostReplaced,
                    "host connection replaced by a newer host session".to_owned(),
                ));
            }
            room.clients.remove(target_conn_id)
        };

        if let Some(client_handle) = kicked_client {
            client_handle.disconnect_by_host();
            Ok(true)
        } else {
            Ok(false)
        }
    }

    /// Route an already-validated opaque `Forward` binary WebSocket frame between host and client.
    ///
    /// Zero-copy when the incoming frame already carries the canonical `conn_id` (always true
    /// for Host -> Client and for honest Client -> Host frames). Only allocates when a client
    /// sent a mismatched/spoofed `conn_id` that must be overwritten with `sender.conn_id`.
    /// Never inspects, logs, or persists `payload`.
    pub(crate) fn route_forward_bytes(
        &self,
        sender: &PeerRegistration,
        raw_frame: Bytes,
        target_conn_id: &str,
        payload: &[u8],
    ) -> Result<(), (RelayErrorCode, String)> {
        let room_arc = {
            let rooms = self.rooms.read().expect("rooms rwlock poisoned");
            rooms.get(&sender.room_id).cloned()
        };
        let Some(room_arc) = room_arc else {
            return match sender.role {
                RelayRole::Client => Err((RelayErrorCode::HostOffline, "host is offline".to_owned())),
                RelayRole::Host => Err((
                    RelayErrorCode::HostReplaced,
                    "host connection replaced by a newer host session".to_owned(),
                )),
            };
        };

        match sender.role {
            RelayRole::Client => {
                // Always stamp the authenticated client's own `conn_id` so one client can never
                // spoof traffic as another client in the same room.
                let encoded = if target_conn_id == sender.conn_id {
                    if raw_frame.len() > self.config.max_frame_bytes {
                        return Err((
                            RelayErrorCode::FrameTooLarge,
                            format!(
                                "frame size {} exceeds configured limit {}",
                                raw_frame.len(),
                                self.config.max_frame_bytes
                            ),
                        ));
                    }
                    raw_frame
                } else {
                    self.encode_bounded_forward_slice(&sender.conn_id, payload)?
                };

                let host = {
                    let room = room_arc.read().expect("room rwlock poisoned");
                    if !room
                        .clients
                        .get(&sender.conn_id)
                        .is_some_and(|c| c.generation == sender.generation)
                    {
                        return Err((
                            RelayErrorCode::ClientNotFound,
                            "client connection is no longer active in this room".to_owned(),
                        ));
                    }
                    room.host.as_ref().map(|slot| slot.handle.clone())
                };

                match host {
                    Some(host_handle) => {
                        self.metrics
                            .forwarded_frames_total
                            .fetch_add(1, Ordering::Relaxed);
                        self.metrics
                            .forwarded_bytes_total
                            .fetch_add(payload.len() as u64, Ordering::Relaxed);
                        if host_handle.send_binary(encoded) {
                            self.record_slow_consumer_disconnect();
                        }
                        Ok(())
                    }
                    None => Err((RelayErrorCode::HostOffline, "host is offline".to_owned())),
                }
            }
            RelayRole::Host => {
                if raw_frame.len() > self.config.max_frame_bytes {
                    return Err((
                        RelayErrorCode::FrameTooLarge,
                        format!(
                            "frame size {} exceeds configured limit {}",
                            raw_frame.len(),
                            self.config.max_frame_bytes
                        ),
                    ));
                }

                let client = {
                    let room = room_arc.read().expect("room rwlock poisoned");
                    if !room
                        .host
                        .as_ref()
                        .is_some_and(|slot| slot.handle.generation == sender.generation)
                    {
                        return Err((
                            RelayErrorCode::HostReplaced,
                            "host connection replaced by a newer host session".to_owned(),
                        ));
                    }
                    room.clients.get(target_conn_id).cloned()
                };

                match client {
                    Some(client_handle) => {
                        self.metrics
                            .forwarded_frames_total
                            .fetch_add(1, Ordering::Relaxed);
                        self.metrics
                            .forwarded_bytes_total
                            .fetch_add(payload.len() as u64, Ordering::Relaxed);
                        if client_handle.send_binary(raw_frame) {
                            self.record_slow_consumer_disconnect();
                        }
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
    ///
    /// If a host was already atomically preempted by a newer `generation`, this is a no-op so
    /// connected clients never receive a spurious `HostOffline`.
    pub(crate) fn unregister(&self, peer: &PeerRegistration, reason: &str) {
        let mut notify_clients_host_offline: Vec<PeerHandle> = Vec::new();
        let mut notify_host_client_disconnected: Option<PeerHandle> = None;

        {
            let mut rooms = self.rooms.write().expect("rooms rwlock poisoned");
            let mut remove_room = false;
            if let Some(room_arc) = rooms.get(&peer.room_id) {
                let mut room = room_arc.write().expect("room rwlock poisoned");
                match peer.role {
                    RelayRole::Host => {
                        if room
                            .host
                            .as_ref()
                            .is_some_and(|slot| slot.handle.generation == peer.generation)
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
                            notify_host_client_disconnected =
                                room.host.as_ref().map(|slot| slot.handle.clone());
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
                if client.send_binary(offline_bytes.clone()) {
                    self.record_slow_consumer_disconnect();
                }
            }
        }

        if let Some(host) = notify_host_client_disconnected {
            let disconnected_bytes = encode_frame_unchecked(&RelayFrame::ClientDisconnected {
                room_id: peer.room_id.clone(),
                conn_id: peer.conn_id.clone(),
                reason: reason.to_owned(),
            });
            if host.send_binary(disconnected_bytes) {
                self.record_slow_consumer_disconnect();
            }
        }
    }

    fn encode_bounded_forward_slice(
        &self,
        conn_id: &str,
        payload: &[u8],
    ) -> Result<Bytes, (RelayErrorCode, String)> {
        let encoded = encode_forward_frame(conn_id, payload).map_err(|err| match err {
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
        Ok(Bytes::from(encoded))
    }
}

pub(crate) fn encode_frame_unchecked(frame: &RelayFrame) -> Bytes {
    Bytes::from(
        frame
            .encode()
            .expect("relay control frames always fit within MAX_FRAME_BYTES"),
    )
}

pub(crate) fn unix_timestamp_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[cfg(test)]
mod tests {
    use std::net::Ipv4Addr;
    use std::time::Duration;

    use super::{nonce_expiry_secs, IpRateLimiter, NonceCache, MAX_NONCE_CACHE_ENTRIES};

    #[test]
    fn nonce_cache_blocks_future_skewed_replay_for_entire_validity_window() {
        let mut cache = NonceCache::default();
        let now = 10_000u64;
        let skew = 300u64;
        let peer_ts = now + skew;
        let expires_at = nonce_expiry_secs(peer_ts, now, skew);
        assert_eq!(expires_at, peer_ts + skew + 1);

        assert!(cache.check_and_insert("room-a", "nonce-1", now, expires_at));
        assert!(!cache.check_and_insert("room-a", "nonce-1", now + skew + 1, expires_at));
        assert!(!cache.check_and_insert("room-a", "nonce-1", peer_ts + skew, expires_at));
        assert!(cache.check_and_insert("room-a", "nonce-1", peer_ts + skew + 1, expires_at + 10));
    }

    #[test]
    fn nonce_cache_keys_are_room_scoped_without_boundary_ambiguity() {
        let mut cache = NonceCache::default();
        assert!(cache.check_and_insert("room\0a", "b", 100, 500));
        assert!(cache.check_and_insert("room", "a\0b", 100, 500));
    }

    #[test]
    fn nonce_cache_evicts_oldest_in_bounded_memory_without_linear_scan() {
        let mut cache = NonceCache::default();
        let base_now = 10_000u64;
        let total = MAX_NONCE_CACHE_ENTRIES + 512;
        for i in 0..total {
            let nonce = format!("n-{i}");
            let exp = base_now + 1000 + (i as u64 % 500);
            assert!(cache.check_and_insert("room-bench", &nonce, base_now, exp));
        }
        assert_eq!(cache.entries.len(), MAX_NONCE_CACHE_ENTRIES);
        assert!(cache.expiry_heap.len() <= MAX_NONCE_CACHE_ENTRIES * 2);

        // Once time advances past all expiries, one insert purges the entire table immediately.
        assert!(cache.check_and_insert("room-bench", "fresh", base_now + 2000, base_now + 3000));
        assert_eq!(cache.entries.len(), 1);
    }

    #[test]
    fn ip_rate_limiter_enforces_burst_and_refills() {
        let mut limiter = IpRateLimiter::new(2, 10);
        let ip = std::net::IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1));
        let t0 = std::time::Instant::now();
        assert!(limiter.allow(ip, t0));
        assert!(limiter.allow(ip, t0));
        assert!(!limiter.allow(ip, t0));
        // After 200ms at 10/s -> +2 tokens refilled.
        let t1 = t0 + Duration::from_millis(200);
        assert!(limiter.allow(ip, t1));
        assert!(limiter.allow(ip, t1));
        assert!(!limiter.allow(ip, t1));
    }

    #[test]
    fn evicted_host_route_forward_is_rejected_and_cannot_reach_clients() {
        use std::net::SocketAddr;

        use mobile_protocol::{
            encode_forward_frame, RelayErrorCode, RelayFrame, RelayRegister, RelayRole,
        };
        use tokio::sync::{mpsc, watch};
        use tokio_tungstenite::tungstenite::Bytes;

        use super::{unix_timestamp_secs, CancelSignal, OutboundItem, RelayHub};
        use crate::config::RelayConfig;

        let token = b"unit-preempt-token".to_vec();
        let cfg = RelayConfig::with_static_token(
            SocketAddr::from((Ipv4Addr::LOCALHOST, 0)),
            token.clone(),
        );
        let hub = RelayHub::new(cfg);
        let now = unix_timestamp_secs();

        let (h1_tx, _h1_rx) = mpsc::channel::<OutboundItem>(16);
        let (h1_cancel_tx, _h1_cancel_rx) = watch::channel(CancelSignal::None);
        let h1_reg = RelayRegister::build(
            &token,
            "room-preempt-unit",
            RelayRole::Host,
            Some("host-1".to_owned()),
            1,
            now,
            "n-h1",
        )
        .unwrap();
        let h1_peer = hub.register(h1_reg, h1_tx, h1_cancel_tx).unwrap();

        let (c1_tx, mut c1_rx) = mpsc::channel::<OutboundItem>(16);
        let (c1_cancel_tx, _c1_cancel_rx) = watch::channel(CancelSignal::None);
        let c1_reg = RelayRegister::build(
            &token,
            "room-preempt-unit",
            RelayRole::Client,
            Some("client-1".to_owned()),
            0,
            now,
            "n-c1",
        )
        .unwrap();
        let _c1_peer = hub.register(c1_reg, c1_tx, c1_cancel_tx).unwrap();
        // Drain client Registered frame.
        assert!(c1_rx.try_recv().is_ok());

        // Host 2 preempts Host 1 with a newer epoch.
        let (h2_tx, _h2_rx) = mpsc::channel::<OutboundItem>(16);
        let (h2_cancel_tx, _h2_cancel_rx) = watch::channel(CancelSignal::None);
        let h2_reg = RelayRegister::build(
            &token,
            "room-preempt-unit",
            RelayRole::Host,
            Some("host-2".to_owned()),
            2,
            now,
            "n-h2",
        )
        .unwrap();
        let h2_peer = hub.register(h2_reg, h2_tx, h2_cancel_tx).unwrap();
        // Drain client HostOnline frame.
        match c1_rx.try_recv().expect("expected HostOnline") {
            OutboundItem::Binary(bytes) => {
                assert_eq!(
                    RelayFrame::decode(&bytes).unwrap(),
                    RelayFrame::HostOnline {
                        room_id: "room-preempt-unit".to_owned(),
                    }
                );
            }
            other => panic!("unexpected outbound item: {other:?}"),
        }

        // Evicted Host 1 attempting to route a buffered Forward frame MUST be rejected with HostReplaced.
        let stale_payload = b"stale-from-host-1";
        let stale_raw = Bytes::from(encode_forward_frame("client-1", stale_payload).unwrap());
        let err = hub
            .route_forward_bytes(&h1_peer, stale_raw, "client-1", stale_payload)
            .expect_err("evicted host must not be allowed to forward");
        assert_eq!(err.0, RelayErrorCode::HostReplaced);
        assert!(
            c1_rx.try_recv().is_err(),
            "client queue must not receive stale frame from evicted host"
        );

        // Replacement Host 2 routes normally to the preserved client.
        let fresh_payload = b"fresh-from-host-2";
        let fresh_raw = Bytes::from(encode_forward_frame("client-1", fresh_payload).unwrap());
        hub.route_forward_bytes(&h2_peer, fresh_raw, "client-1", fresh_payload)
            .expect("replacement host forward must succeed");
        match c1_rx.try_recv().expect("expected fresh forward") {
            OutboundItem::Binary(bytes) => {
                assert_eq!(
                    RelayFrame::decode(&bytes).unwrap(),
                    RelayFrame::Forward {
                        conn_id: "client-1".to_owned(),
                        payload: fresh_payload.to_vec(),
                    }
                );
            }
            other => panic!("unexpected outbound item: {other:?}"),
        }
    }
}
