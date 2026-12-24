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

use std::collections::{HashSet, VecDeque};
use std::net::{IpAddr, SocketAddr};
use std::sync::Mutex;
use std::time::Duration;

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

/// Bounded in-memory nonce replay filter for `POST /webpush/deliver`.
pub struct WebPushForwarder {
    client: reqwest::Client,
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
            nonces: Mutex::new((VecDeque::new(), HashSet::new())),
        }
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
        if !config.enable_web_push {
            return (
                404,
                RelayWebPushResponse {
                    ok: false,
                    status_code: None,
                    gone: false,
                    error: Some("web_push_relay_disabled".to_owned()),
                },
            );
        }

        let Some(room_id) = find_header(headers, "x-cliora-room-id") else {
            return auth_err("missing X-Cliora-Room-Id");
        };
        if validate_room_id(room_id).is_err() {
            return auth_err("invalid room_id");
        }
        let Some(ts_raw) = find_header(headers, "x-cliora-timestamp") else {
            return auth_err("missing X-Cliora-Timestamp");
        };
        let Ok(timestamp) = ts_raw.parse::<u64>() else {
            return auth_err("invalid timestamp");
        };
        let Some(nonce) = find_header(headers, "x-cliora-nonce") else {
            return auth_err("missing X-Cliora-Nonce");
        };
        if nonce.is_empty() || nonce.len() > MAX_RELAY_NONCE_LEN {
            return auth_err("invalid nonce");
        }
        let Some(mac_b64) = find_header(headers, "x-cliora-mac") else {
            return auth_err("missing X-Cliora-Mac");
        };

        let now = unix_timestamp_secs();
        if now.abs_diff(timestamp) > config.auth_clock_skew_secs {
            return auth_err("timestamp outside allowed clock skew");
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
            return auth_err("invalid HMAC authentication");
        }
        if !self.check_and_record_nonce(room_id, nonce, now, config.auth_clock_skew_secs) {
            return auth_err("replayed nonce");
        }

        let req: RelayWebPushRequest = match serde_json::from_slice(body) {
            Ok(parsed) => parsed,
            Err(_) => {
                return bad_req("invalid JSON payload");
            }
        };

        if let Err(msg) = validate_push_endpoint(&req.endpoint, config.allow_loopback_web_push) {
            return bad_req(&msg);
        }
        let pinned_client = if !config.allow_loopback_web_push {
            match resolve_and_verify_push_host(&req.endpoint).await {
                Ok(Some((domain, verified_addrs))) => {
                    match reqwest::Client::builder()
                        .timeout(PUSH_FORWARD_TIMEOUT)
                        .redirect(reqwest::redirect::Policy::none())
                        .resolve_to_addrs(&domain, &verified_addrs)
                        .build()
                    {
                        Ok(client) => Some(client),
                        Err(_) => return bad_req("failed to pin resolved push endpoint address"),
                    }
                }
                Ok(None) => None,
                Err(msg) => return bad_req(&msg),
            }
        } else {
            None
        };
        let auth_trimmed = req.authorization.trim();
        if !auth_trimmed.to_ascii_lowercase().starts_with("vapid ")
            || auth_trimmed.len() > 2048
            || auth_trimmed.chars().any(char::is_control)
        {
            return bad_req("invalid VAPID authorization header");
        }
        let urgency = req.urgency.trim().to_ascii_lowercase();
        if !matches!(urgency.as_str(), "very-low" | "low" | "normal" | "high") {
            return bad_req("invalid urgency value");
        }
        let ciphertext = match B64_STD.decode(req.ciphertext_b64.trim()) {
            Ok(bytes) if (MIN_CIPHERTEXT_BYTES..=MAX_CIPHERTEXT_BYTES).contains(&bytes.len()) => {
                bytes
            }
            _ => return bad_req("invalid aes128gcm ciphertext length or base64"),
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
}
