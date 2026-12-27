//! Optional stateless self-hosted VAPID Web Push ciphertext forwarder (R9, R19).
//!
//! Security invariants:
//! - Disabled by default (`--enable-web-push` / `CLIORA_RELAY_ENABLE_WEB_PUSH=true`).
//! - Authenticates every `POST /webpush/deliver` request using the same room-token HMAC-SHA256
//!   authentication, timestamp skew bound, and replay cache as WebSocket `Register` frames.
//! - Zero plaintext inspection: forwards ONLY pre-encrypted RFC 8291 (`aes128gcm`) ciphertext
//!   and caller-supplied RFC 8292 `Authorization: vapid ...` header to the browser push endpoint.
//! - Zero cloud account, zero APNs/FCM proprietary certs, zero subscription database.
//! - SSRF protection: enforces HTTPS-only endpoints (outside test-only loopback opt-in), rejects
//!   private/loopback/link-local literal IPs, disables HTTP redirects, and caps body size at 16 KiB.

use std::collections::{HashMap, HashSet, VecDeque};
use std::net::{IpAddr, SocketAddr};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD as B64_STD;
use base64::Engine as _;
use mobile_protocol::{
    verify_relay_register_mac, RelayRegister, RelayRole, PROTOCOL_NAME,
};
use serde::{Deserialize, Serialize};

use crate::config::{validate_room_id, RelayConfig, MAX_RELAY_NONCE_LEN};
use crate::hub::unix_timestamp_secs;

/// Maximum JSON request body accepted on `POST /webpush/deliver`.
pub const MAX_WEBPUSH_BODY_BYTES: usize = 16 * 1024;
const MAX_CIPHERTEXT_BYTES: usize = 8 * 1024;
const MIN_CIPHERTEXT_BYTES: usize = 22;
const PUSH_FORWARD_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_REPLAY_NONCES: usize = 2048;
const PINNED_CLIENT_TTL: Duration = Duration::from_secs(60);
const MAX_PINNED_CLIENTS: usize = 64;

/// Classification of a `POST /webpush/deliver` outcome for relay metrics without leaking PII.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum WebPushMetricOutcome {
    Disabled,
    AuthFailed,
    NonceReplayed,
    BadRequest,
    DeliveredOk,
    DeliveredGone,
    DeliveredFailed,
}

#[derive(Clone)]
struct PinnedClientEntry {
    client: reqwest::Client,
    created_at: Instant,
    last_used: Instant,
}

/// Bounded TTL LRU cache of DNS-pinned `reqwest::Client` instances keyed by `(domain, verified_addrs)`.
///
/// Reuses TLS/HTTP connection pools across repeated Web Push deliveries while keeping per-request
/// DNS resolution & private-IP SSRF checks intact before any lookup.
struct PinnedClientPool {
    entries: HashMap<(String, Vec<SocketAddr>), PinnedClientEntry>,
    max_entries: usize,
    ttl: Duration,
}

impl PinnedClientPool {
    fn new(max_entries: usize, ttl: Duration) -> Self {
        Self {
            entries: HashMap::new(),
            max_entries: max_entries.max(1),
            ttl,
        }
    }

    fn normalize_key(domain: &str, mut addrs: Vec<SocketAddr>) -> (String, Vec<SocketAddr>) {
        addrs.sort_unstable();
        addrs.dedup();
        (domain.to_ascii_lowercase(), addrs)
    }

    fn purge_expired(&mut self, now: Instant) {
        let ttl = self.ttl;
        self.entries
            .retain(|_, entry| now.saturating_duration_since(entry.created_at) < ttl);
    }

    fn get(&mut self, key: &(String, Vec<SocketAddr>), now: Instant) -> Option<reqwest::Client> {
        self.purge_expired(now);
        if let Some(entry) = self.entries.get_mut(key) {
            entry.last_used = now;
            return Some(entry.client.clone());
        }
        None
    }

    fn insert(&mut self, key: (String, Vec<SocketAddr>), client: reqwest::Client, now: Instant) {
        self.purge_expired(now);
        if self.entries.len() >= self.max_entries && !self.entries.contains_key(&key) {
            if let Some(oldest_key) = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(k, _)| k.clone())
            {
                self.entries.remove(&oldest_key);
            }
        }
        self.entries.insert(
            key,
            PinnedClientEntry {
                client,
                created_at: now,
                last_used: now,
            },
        );
    }
}

fn build_pinned_client(domain: &str, addrs: &[SocketAddr]) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(PUSH_FORWARD_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .resolve_to_addrs(domain, addrs)
        .build()
        .map_err(|_| "failed to pin resolved push endpoint address".to_owned())
}

#[derive(Clone, Debug, Deserialize)]
pub struct RelayWebPushRequest {
    pub endpoint: String,
    pub authorization: String,
    pub ciphertext_b64: String,
    #[serde(default = "default_ttl")]
    pub ttl_secs: u32,
    #[serde(default = "default_urgency")]
    pub urgency: String,
}

fn default_ttl() -> u32 {
    300
}

fn default_urgency() -> String {
    "normal".to_owned()
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct RelayWebPushResponse {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_code: Option<u16>,
    #[serde(default)]
    pub gone: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

type NonceCache = (VecDeque<(String, u64)>, HashSet<String>);

/// Bounded in-memory nonce replay filter and DNS-pinned HTTP client pool for `POST /webpush/deliver`.
pub struct WebPushForwarder {
    client: reqwest::Client,
    pinned_pool: Mutex<PinnedClientPool>,
    nonces: Mutex<NonceCache>,
}

impl Default for WebPushForwarder {
    fn default() -> Self {
        Self::new()
    }
}

impl WebPushForwarder {
    pub fn new() -> Self {
        let client = reqwest::Client::builder()
            .timeout(PUSH_FORWARD_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("build relay reqwest client");
        Self {
            client,
            pinned_pool: Mutex::new(PinnedClientPool::new(MAX_PINNED_CLIENTS, PINNED_CLIENT_TTL)),
            nonces: Mutex::new((VecDeque::new(), HashSet::new())),
        }
    }

    fn get_or_build_pinned_client(
        &self,
        domain: &str,
        verified_addrs: Vec<SocketAddr>,
    ) -> Result<reqwest::Client, String> {
        let now = Instant::now();
        let key = PinnedClientPool::normalize_key(domain, verified_addrs);
        if let Some(cached) = self
            .pinned_pool
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key, now)
        {
            return Ok(cached);
        }
        let built = build_pinned_client(&key.0, &key.1)?;
        self.pinned_pool
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(key, built.clone(), now);
        Ok(built)
    }

    fn check_and_record_nonce(&self, room_id: &str, nonce: &str, now: u64, skew: u64) -> bool {
        let key = format!("{room_id}:{nonce}");
        let mut guard = self.nonces.lock().unwrap_or_else(|e| e.into_inner());
        let cutoff = now.saturating_sub(skew.saturating_mul(2).max(60));
        while let Some((_, ts)) = guard.0.front() {
            if *ts < cutoff {
                if let Some((old, _)) = guard.0.pop_front() {
                    guard.1.remove(&old);
                }
            } else {
                break;
            }
        }
        if guard.1.contains(&key) {
            return false;
        }
        if guard.0.len() >= MAX_REPLAY_NONCES {
            if let Some((old, _)) = guard.0.pop_front() {
                guard.1.remove(&old);
            }
        }
        guard.0.push_back((key.clone(), now));
        guard.1.insert(key);
        true
    }

    /// Authenticate headers, validate request bounds & SSRF rules, and forward opaque `aes128gcm`
    /// ciphertext to the browser push endpoint.
    pub async fn handle_deliver(
        &self,
        config: &RelayConfig,
        headers: &[(String, String)],
        body: &[u8],
    ) -> (u16, RelayWebPushResponse) {
        let (status, resp, _) = self.handle_deliver_with_outcome(config, headers, body).await;
        (status, resp)
    }

    pub(crate) async fn handle_deliver_with_outcome(
        &self,
        config: &RelayConfig,
        headers: &[(String, String)],
        body: &[u8],
    ) -> (u16, RelayWebPushResponse, WebPushMetricOutcome) {
        if !config.enable_web_push {
            return (
                404,
                RelayWebPushResponse {
                    ok: false,
                    status_code: None,
                    gone: false,
                    error: Some("web_push_relay_disabled".to_owned()),
                },
                WebPushMetricOutcome::Disabled,
            );
        }

        let Some(room_id) = find_header(headers, "x-cliora-room-id") else {
            let (s, r) = auth_err("missing X-Cliora-Room-Id");
            return (s, r, WebPushMetricOutcome::AuthFailed);
        };
        if validate_room_id(room_id).is_err() {
            let (s, r) = auth_err("invalid room_id");
            return (s, r, WebPushMetricOutcome::AuthFailed);
        }
        let Some(ts_raw) = find_header(headers, "x-cliora-timestamp") else {
            let (s, r) = auth_err("missing X-Cliora-Timestamp");
            return (s, r, WebPushMetricOutcome::AuthFailed);
        };
        let Ok(timestamp) = ts_raw.parse::<u64>() else {
            let (s, r) = auth_err("invalid timestamp");
            return (s, r, WebPushMetricOutcome::AuthFailed);
        };
        let Some(nonce) = find_header(headers, "x-cliora-nonce") else {
            let (s, r) = auth_err("missing X-Cliora-Nonce");
            return (s, r, WebPushMetricOutcome::AuthFailed);
        };
        if nonce.is_empty() || nonce.len() > MAX_RELAY_NONCE_LEN {
            let (s, r) = auth_err("invalid nonce");
            return (s, r, WebPushMetricOutcome::AuthFailed);
        }
        let Some(mac_b64) = find_header(headers, "x-cliora-mac") else {
            let (s, r) = auth_err("missing X-Cliora-Mac");
            return (s, r, WebPushMetricOutcome::AuthFailed);
        };

        let now = unix_timestamp_secs();
        if now.abs_diff(timestamp) > config.auth_clock_skew_secs {
            let (s, r) = auth_err("timestamp outside allowed clock skew");
            return (s, r, WebPushMetricOutcome::AuthFailed);
        }

        let register_view = RelayRegister {
            protocol: PROTOCOL_NAME.to_owned(),
            room_id: room_id.to_owned(),
            role: RelayRole::Host,
            conn_id: Some("webpush".to_owned()),
            session_epoch: 0,
            timestamp,
            nonce_b64: nonce.to_owned(),
            auth_mac_b64: mac_b64.to_owned(),
        };
        let candidates = config.auth.resolve_room_tokens(room_id);
        let mac_valid = candidates.iter().any(|token| {
            verify_relay_register_mac(
                token.as_slice(),
                &register_view,
                now,
                config.auth_clock_skew_secs,
            )
            .is_ok()
        });
        if !mac_valid {
            let (s, r) = auth_err("invalid HMAC authentication");
            return (s, r, WebPushMetricOutcome::AuthFailed);
        }
        if !self.check_and_record_nonce(room_id, nonce, now, config.auth_clock_skew_secs) {
            let (s, r) = auth_err("replayed nonce");
            return (s, r, WebPushMetricOutcome::NonceReplayed);
        }

        let req: RelayWebPushRequest = match serde_json::from_slice(body) {
            Ok(parsed) => parsed,
            Err(_) => {
                let (s, r) = bad_req("invalid JSON payload");
                return (s, r, WebPushMetricOutcome::BadRequest);
            }
        };

        if let Err(msg) = validate_push_endpoint(&req.endpoint, config.allow_loopback_web_push) {
            let (s, r) = bad_req(&msg);
            return (s, r, WebPushMetricOutcome::BadRequest);
        }
        let pinned_client = if !config.allow_loopback_web_push {
            match resolve_and_verify_push_host(&req.endpoint).await {
                Ok(Some((domain, verified_addrs))) => {
                    match self.get_or_build_pinned_client(&domain, verified_addrs) {
                        Ok(client) => Some(client),
                        Err(msg) => {
                            let (s, r) = bad_req(&msg);
                            return (s, r, WebPushMetricOutcome::BadRequest);
                        }
                    }
                }
                Ok(None) => None,
                Err(msg) => {
                    let (s, r) = bad_req(&msg);
                    return (s, r, WebPushMetricOutcome::BadRequest);
                }
            }
        } else {
            None
        };
        let auth_trimmed = req.authorization.trim();
        if !auth_trimmed.to_ascii_lowercase().starts_with("vapid ")
            || auth_trimmed.len() > 2048
            || auth_trimmed.chars().any(char::is_control)
        {
            let (s, r) = bad_req("invalid VAPID authorization header");
            return (s, r, WebPushMetricOutcome::BadRequest);
        }
        let urgency = req.urgency.trim().to_ascii_lowercase();
        if !matches!(urgency.as_str(), "very-low" | "low" | "normal" | "high") {
            let (s, r) = bad_req("invalid urgency value");
            return (s, r, WebPushMetricOutcome::BadRequest);
        }
        let ciphertext = match B64_STD.decode(req.ciphertext_b64.trim()) {
            Ok(bytes) if (MIN_CIPHERTEXT_BYTES..=MAX_CIPHERTEXT_BYTES).contains(&bytes.len()) => {
                bytes
            }
            _ => {
                let (s, r) = bad_req("invalid aes128gcm ciphertext length or base64");
                return (s, r, WebPushMetricOutcome::BadRequest);
            }
        };
        let ttl = req.ttl_secs.clamp(1, 86_400);

        let http_client = pinned_client.as_ref().unwrap_or(&self.client);
        match http_client
            .post(req.endpoint.trim())
            .header(reqwest::header::AUTHORIZATION, auth_trimmed)
            .header(reqwest::header::CONTENT_ENCODING, "aes128gcm")
            .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
            .header("TTL", ttl.to_string())
            .header("Urgency", urgency)
            .body(ciphertext)
            .send()
            .await
        {
            Ok(resp) => {
                let status = resp.status();
                let code = status.as_u16();
                let gone = matches!(code, 404 | 410);
                let outcome = if status.is_success() {
                    WebPushMetricOutcome::DeliveredOk
                } else if gone {
                    WebPushMetricOutcome::DeliveredGone
                } else {
                    WebPushMetricOutcome::DeliveredFailed
                };
                (
                    200,
                    RelayWebPushResponse {
                        ok: status.is_success(),
                        status_code: Some(code),
                        gone,
                        error: if status.is_success() {
                            None
                        } else {
                            Some(format!("upstream push service returned HTTP {code}"))
                        },
                    },
                    outcome,
                )
            }
            Err(_) => (
                200,
                RelayWebPushResponse {
                    ok: false,
                    status_code: None,
                    gone: false,
                    error: Some("failed to reach upstream push endpoint".to_owned()),
                },
                WebPushMetricOutcome::DeliveredFailed,
            ),
        }
    }
}

fn find_header<'a>(headers: &'a [(String, String)], name_lower: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name_lower))
        .map(|(_, v)| v.trim())
}

fn auth_err(msg: &str) -> (u16, RelayWebPushResponse) {
    (
        401,
        RelayWebPushResponse {
            ok: false,
            status_code: None,
            gone: false,
            error: Some(msg.to_owned()),
        },
    )
}

fn bad_req(msg: &str) -> (u16, RelayWebPushResponse) {
    (
        400,
        RelayWebPushResponse {
            ok: false,
            status_code: None,
            gone: false,
            error: Some(msg.to_owned()),
        },
    )
}

/// Validate that `endpoint` is a safe browser push target and not an internal/SSRF target.
pub fn validate_push_endpoint(endpoint: &str, allow_loopback: bool) -> Result<(), String> {
    let trimmed = endpoint.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 || trimmed.chars().any(char::is_control) {
        return Err("invalid push endpoint URL".to_owned());
    }
    let parsed = url::Url::parse(trimmed).map_err(|_| "invalid push endpoint URL".to_owned())?;
    let host = parsed
        .host()
        .ok_or_else(|| "push endpoint missing host".to_owned())?;

    if allow_loopback {
        let is_loopback_host = match &host {
            url::Host::Domain(d) => d.eq_ignore_ascii_case("localhost"),
            url::Host::Ipv4(v4) => v4.is_loopback(),
            url::Host::Ipv6(v6) => v6.is_loopback(),
        };
        if is_loopback_host {
            if matches!(parsed.scheme(), "http" | "https") {
                return Ok(());
            }
            return Err("unsupported scheme".to_owned());
        }
    }

    if parsed.scheme() != "https" {
        return Err("push endpoint must use https".to_owned());
    }

    match host {
        url::Host::Domain(domain) => {
            let lower = domain.to_ascii_lowercase();
            if lower == "localhost"
                || lower.ends_with(".localhost")
                || lower.ends_with(".local")
                || lower.ends_with(".internal")
            {
                return Err("local push endpoint is forbidden".to_owned());
            }
        }
        url::Host::Ipv4(v4) => {
            if is_forbidden_ip(IpAddr::V4(v4)) {
                return Err("private or loopback IPv4 push endpoint is forbidden".to_owned());
            }
        }
        url::Host::Ipv6(v6) => {
            if is_forbidden_ip(IpAddr::V6(v6)) {
                return Err("private or loopback IPv6 push endpoint is forbidden".to_owned());
            }
        }
    }
    Ok(())
}

async fn resolve_and_verify_push_host(
    endpoint: &str,
) -> Result<Option<(String, Vec<SocketAddr>)>, String> {
    let parsed =
        url::Url::parse(endpoint.trim()).map_err(|_| "invalid push endpoint URL".to_owned())?;
    let host = parsed
        .host()
        .ok_or_else(|| "push endpoint missing host".to_owned())?;
    let domain = match host {
        url::Host::Domain(d) => d.to_owned(),
        url::Host::Ipv4(_) | url::Host::Ipv6(_) => {
            // Literal IP already validated by `validate_push_endpoint`; no DNS lookup occurs.
            return Ok(None);
        }
    };
    let port = parsed.port_or_known_default().unwrap_or(443);
    let addrs = tokio::net::lookup_host((domain.as_str(), port))
        .await
        .map_err(|_| "failed to resolve push endpoint host".to_owned())?;
    let mut verified = Vec::new();
    for addr in addrs {
        if is_forbidden_ip(addr.ip()) {
            return Err("push endpoint resolved to a private or loopback IP".to_owned());
        }
        verified.push(addr);
    }
    if verified.is_empty() {
        return Err("push endpoint resolved to no addresses".to_owned());
    }
    Ok(Some((domain, verified)))
}

pub(crate) fn is_forbidden_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || v4.is_multicast()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || (v4.octets()[0] == 100 && (64..=127).contains(&v4.octets()[1]))
        }
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_forbidden_ip(IpAddr::V4(mapped));
            }
            if let Some(compat) = v6.to_ipv4() {
                if !v6.is_loopback() && !v6.is_unspecified() {
                    return is_forbidden_ip(IpAddr::V4(compat));
                }
            }
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (v6.segments()[0] & 0xfe00) == 0xfc00
                || (v6.segments()[0] & 0xffc0) == 0xfe80
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_ipv6_ipv4_mapped_and_private_ssrf_targets() {
        for bad in [
            "https://[::1]/push",
            "https://[fc00::1]/push",
            "https://[fd12:3456::1]/push",
            "https://[fe80::1]/push",
            "https://[::ffff:127.0.0.1]/push",
            "https://[::ffff:169.254.169.254]/latest",
            "https://[::ffff:10.0.0.1]/push",
            "https://127.0.0.1/push",
            "https://169.254.169.254/latest/meta-data",
            "https://192.168.1.10/push",
            "https://100.64.0.1/push",
            "https://localhost/push",
            "https://foo.local/push",
            "http://fcm.googleapis.com/fcm/send/abc",
        ] {
            assert!(
                validate_push_endpoint(bad, false).is_err(),
                "must reject SSRF/insecure push endpoint: {bad}"
            );
        }

        assert!(validate_push_endpoint("https://fcm.googleapis.com/fcm/send/abc", false).is_ok());
        assert!(validate_push_endpoint("http://[::1]:8080/push", true).is_ok());
        assert!(validate_push_endpoint("http://127.0.0.1:8080/push", true).is_ok());
    }

    #[test]
    fn pinned_client_pool_reuses_same_addrs_isolates_changes_and_enforces_ttl_and_lru() {
        let mut pool = PinnedClientPool::new(2, Duration::from_secs(60));
        let t0 = Instant::now();
        let addr_a: SocketAddr = "93.184.216.34:443".parse().unwrap();
        let addr_b: SocketAddr = "93.184.216.35:443".parse().unwrap();
        let addr_c: SocketAddr = "198.51.100.10:443".parse().unwrap();

        let key1 = PinnedClientPool::normalize_key("FCM.GoogleAPIs.com", vec![addr_b, addr_a, addr_a]);
        let key1_reordered = PinnedClientPool::normalize_key("fcm.googleapis.com", vec![addr_a, addr_b]);
        assert_eq!(key1, key1_reordered);

        let c1 = build_pinned_client(&key1.0, &key1.1).expect("build c1");
        pool.insert(key1.clone(), c1, t0);
        assert!(pool.get(&key1_reordered, t0 + Duration::from_secs(10)).is_some());

        // Different resolved IP set for the same domain MUST NOT hit the old pinned entry.
        let key1_changed = PinnedClientPool::normalize_key("fcm.googleapis.com", vec![addr_c]);
        assert!(pool.get(&key1_changed, t0 + Duration::from_secs(11)).is_none());

        // Fill capacity (2) and verify LRU eviction removes the least-recently-used entry.
        let key2 = PinnedClientPool::normalize_key("web.push.apple.com", vec![addr_b]);
        let c2 = build_pinned_client(&key2.0, &key2.1).expect("build c2");
        pool.insert(key2.clone(), c2, t0 + Duration::from_secs(12));
        // Touch key1 so key2 becomes LRU.
        assert!(pool.get(&key1, t0 + Duration::from_secs(15)).is_some());
        let key3 = PinnedClientPool::normalize_key("updates.push.services.mozilla.com", vec![addr_c]);
        let c3 = build_pinned_client(&key3.0, &key3.1).expect("build c3");
        pool.insert(key3.clone(), c3, t0 + Duration::from_secs(16));
        assert_eq!(pool.entries.len(), 2);
        assert!(pool.get(&key1, t0 + Duration::from_secs(17)).is_some());
        assert!(pool.get(&key2, t0 + Duration::from_secs(17)).is_none());
        assert!(pool.get(&key3, t0 + Duration::from_secs(17)).is_some());

        // After TTL expires, cached clients are purged so fresh DNS-pinned clients are rebuilt.
        assert!(pool.get(&key1, t0 + Duration::from_secs(61)).is_none());
    }
}
