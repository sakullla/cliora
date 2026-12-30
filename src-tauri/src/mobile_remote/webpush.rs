//! Self-hosted VAPID Web Push (RFC 8292) & RFC 8291 (`aes128gcm`) payload encryption (R9, R18, R19).
//!
//! Security & privacy invariants:
//! - Persistent P-256 VAPID private key (PKCS#8) lives exclusively in `CredentialStore` (`CRED_VAPID_KEY`).
//! - Per-subscription `{ endpoint, p256dh, auth }` capability secrets live exclusively in `CredentialStore`
//!   (`remote-ctrl-webpush-<sub_id>`), never in SQLite or WebDAV sync.
//! - Each subscription carries its device's preferences; the payload is built and encrypted for each
//!   one by them, and a revoked device is never pushed to.
//! - Payloads are constructed solely from `DesensitizedNotification::to_web_push_payload()` after
//!   `!notification.has_unsafe_content()` verification — NEVER source code, command text, or Prompt Secrets.
//! - Expired subscriptions returning HTTP `404` or `410` are automatically pruned from both
//!   local metadata and `CredentialStore`.
//! - Optional relay forwarding sends ONLY the already RFC 8291 encrypted ciphertext + VAPID auth header,
//!   preserving zero plaintext inspection on `mobile-relay` and zero APNs/FCM proprietary certs.

use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::{STANDARD as B64_STD, URL_SAFE_NO_PAD as B64_URL};
use base64::Engine as _;
use futures_util::future::join_all;
use mobile_protocol::{
    compute_relay_register_mac, DesensitizedNotification, NotifyEventType, RelayRole,
    WebPushPreferences, WebPushStatusPayload,
};
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_128_GCM};
use ring::agreement::{self, EphemeralPrivateKey, UnparsedPublicKey, ECDH_P256};
use ring::hkdf::{KeyType, Salt, HKDF_SHA256};
use ring::rand::{SecureRandom, SystemRandom};
use ring::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::credentials::CredentialStore;
use crate::database::Database;
use crate::mobile_remote::network::ws_url_to_http_base;
use crate::mobile_remote::notify::{redact_url_for_error, HTTP_TIMEOUT};
use crate::mobile_remote::storage::{
    get_device, load_config, load_relay_room_token, unix_now_secs,
};

pub const CRED_VAPID_KEY: &str = "remote-ctrl-vapid-key";
const WEB_PUSH_SUBS_KEY: &str = "remote_mobile_web_push_subs_v1";
const MAX_SUBSCRIPTIONS: usize = 32;
const DEFAULT_PUSH_TTL_SECS: u32 = 300;
const RECORD_SIZE: u32 = 4096;
const VAPID_JWT_LIFETIME_SECS: u64 = 12 * 60 * 60;
pub const DEFAULT_VAPID_SUBJECT: &str = "https://github.com/sakullla/cliora";
const MAX_PUSH_RETRIES: usize = 2;
const RELAY_PUSH_CAP_TTL: Duration = Duration::from_secs(60);
const RELAY_PUSH_PROBE_TIMEOUT: Duration = Duration::from_secs(2);

static SHARED_PUSH_CLIENT: OnceLock<Option<reqwest::Client>> = OnceLock::new();
static RELAY_PUSH_CAP_CACHE: LazyLock<Mutex<HashMap<String, (Instant, bool)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn shared_push_client() -> Option<&'static reqwest::Client> {
    SHARED_PUSH_CLIENT
        .get_or_init(|| reqwest::Client::builder().timeout(HTTP_TIMEOUT).build().ok())
        .as_ref()
}

/// Record the observed `web_push_relay_enabled` flag from a relay `/healthz` response (R6).
pub fn record_relay_push_capability(http_base: &str, enabled: bool) {
    let key = http_base.trim().trim_end_matches('/').to_owned();
    if key.is_empty() {
        return;
    }
    if let Ok(mut guard) = RELAY_PUSH_CAP_CACHE.lock() {
        if guard.len() > 16 {
            guard.clear();
        }
        guard.insert(key, (Instant::now(), enabled));
    }
}

fn build_relay_push_probe_client_with_settings(
    is_loopback: bool,
    proxy_settings: Option<crate::remote::proxy::Settings>,
) -> Option<reqwest::blocking::Client> {
    let mut builder = reqwest::blocking::Client::builder()
        .timeout(RELAY_PUSH_PROBE_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none());
    if is_loopback {
        builder = builder.no_proxy();
    } else if let Some(settings) = proxy_settings {
        let scheme = match settings.endpoint.kind {
            crate::remote::proxy::Kind::Http => "http",
            crate::remote::proxy::Kind::Socks5 => "socks5h",
        };
        let proxy_url = format!(
            "{scheme}://{}:{}",
            settings.endpoint.host, settings.endpoint.port
        );
        builder = builder.no_proxy().proxy(reqwest::Proxy::custom(move |url| {
            let host = url.host_str()?;
            if settings.bypassed(host) {
                None
            } else {
                Some(proxy_url.clone())
            }
        }));
    }
    builder.build().ok()
}

fn check_relay_push_available(relay_url: &str) -> bool {
    check_relay_push_available_with_settings(relay_url, crate::remote::proxy::detect())
}

fn check_relay_push_available_with_settings(
    relay_url: &str,
    proxy_settings: Option<crate::remote::proxy::Settings>,
) -> bool {
    let Some(base) = ws_url_to_http_base(relay_url) else {
        return false;
    };
    let key = base.trim_end_matches('/').to_owned();
    if let Ok(guard) = RELAY_PUSH_CAP_CACHE.lock() {
        if let Some((at, enabled)) = guard.get(&key) {
            if at.elapsed() < RELAY_PUSH_CAP_TTL {
                return *enabled;
            }
        }
    }
    // Cold cache: perform a bounded 2s `/healthz` capability check using blocking reqwest
    // (safe on `spawn_blocking` threads and unit tests), honoring system proxy settings on
    // non-loopback URLs to stay consistent with `diagnose.rs` and `relay_client.rs`.
    let health_url = format!("{key}/healthz");
    let is_loopback = url::Url::parse(&health_url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_owned))
        .is_some_and(|h| matches!(h.as_str(), "127.0.0.1" | "localhost" | "::1" | "[::1]"));
    let enabled = build_relay_push_probe_client_with_settings(is_loopback, proxy_settings)
        .and_then(|c| c.get(&health_url).send().ok())
        .filter(|resp| resp.status().is_success())
        .and_then(|resp| resp.json::<serde_json::Value>().ok())
        .and_then(|val| val.get("web_push_relay_enabled").and_then(serde_json::Value::as_bool))
        .unwrap_or(false);
    record_relay_push_capability(&key, enabled);
    enabled
}

fn is_retryable_push_error(err: &(Option<u16>, String)) -> bool {
    match err.0 {
        None => true,
        Some(429) => true,
        Some(code) if code >= 500 => true,
        Some(_) => false,
    }
}

struct ArbitraryLen(usize);

impl KeyType for ArbitraryLen {
    fn len(&self) -> usize {
        self.0
    }
}

/// Non-secret metadata stored locally in SQLite `app_settings` (`remote_mobile_web_push_subs_v1`).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebPushSubscriptionMeta {
    pub id: String,
    pub device_id: String,
    pub endpoint_hash: String,
    pub redacted_target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub created_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_sent_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    /// What the device wants pushed. Records written before it existed read as the default.
    #[serde(default)]
    pub preferences: WebPushPreferences,
}

/// Sensitive browser PushManager capability URL and encryption keys stored ONLY in `CredentialStore`.
#[derive(Clone, Debug, Serialize, Deserialize)]
struct WebPushSubscriptionSecret {
    endpoint: String,
    p256dh: String,
    auth: String,
}

/// Summary surfaced to desktop Remote Control Settings UI (`MobileRemoteStatus.webPush`).
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopWebPushSummary {
    pub enabled: bool,
    pub vapid_ready: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vapid_public_key: Option<String>,
    pub subscription_count: usize,
    pub subscriptions: Vec<WebPushSubscriptionMeta>,
}

/// Outcome of delivering one Web Push notification to one subscription.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebPushDeliveryResult {
    pub subscription_id: String,
    pub ok: bool,
    pub pruned: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_code: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Loaded P-256 VAPID signing identity.
pub struct VapidKeyPair {
    keypair: EcdsaKeyPair,
    public_key_b64u: String,
}

impl VapidKeyPair {
    /// Load the persistent VAPID keypair from `CredentialStore`, generating one if absent.
    pub fn ensure(creds: &dyn CredentialStore) -> Result<Self, String> {
        let rng = SystemRandom::new();
        let pkcs8_der: Zeroizing<Vec<u8>> = match creds.lookup(CRED_VAPID_KEY)? {
            Some(existing_b64) if !existing_b64.trim().is_empty() => {
                let decoded = B64_STD
                    .decode(existing_b64.trim())
                    .map_err(|err| format!("VAPID 密钥格式损坏：{err}"))?;
                Zeroizing::new(decoded)
            }
            _ => {
                let doc = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng)
                    .map_err(|_| "无法生成 P-256 VAPID 密钥对".to_owned())?;
                let bytes = Zeroizing::new(doc.as_ref().to_vec());
                let encoded = Zeroizing::new(B64_STD.encode(bytes.as_slice()));
                creds.put(CRED_VAPID_KEY, encoded.as_str())?;
                bytes
            }
        };

        let keypair = EcdsaKeyPair::from_pkcs8(
            &ECDSA_P256_SHA256_FIXED_SIGNING,
            pkcs8_der.as_slice(),
            &rng,
        )
        .map_err(|_| "无法解析持久化 VAPID PKCS#8 密钥".to_owned())?;
        let pub_bytes = keypair.public_key().as_ref();
        if pub_bytes.len() != 65 || pub_bytes[0] != 0x04 {
            return Err("VAPID 公钥格式异常（预期 65 字节未压缩 P-256 点）".to_owned());
        }
        let public_key_b64u = B64_URL.encode(pub_bytes);
        Ok(Self {
            keypair,
            public_key_b64u,
        })
    }

    /// URL-safe base64 (no padding) 65-byte uncompressed P-256 public key (`applicationServerKey`).
    pub fn public_key_b64u(&self) -> &str {
        &self.public_key_b64u
    }

    /// Sign an RFC 8292 `Authorization: vapid t=<jwt>, k=<pub>` header for `endpoint_url`
    /// using the default compliant `DEFAULT_VAPID_SUBJECT`.
    pub fn build_authorization_header(
        &self,
        endpoint_url: &str,
        now_secs: u64,
    ) -> Result<String, String> {
        self.build_authorization_header_with_subject(endpoint_url, DEFAULT_VAPID_SUBJECT, now_secs)
    }

    /// Sign an RFC 8292 `Authorization: vapid t=<jwt>, k=<pub>` header for `endpoint_url`
    /// with a validated RFC 8292 `sub` URI (`https://...` or non-localhost `mailto:...`).
    pub fn build_authorization_header_with_subject(
        &self,
        endpoint_url: &str,
        subject: &str,
        now_secs: u64,
    ) -> Result<String, String> {
        let audience = extract_origin(endpoint_url)?;
        let validated_sub = normalize_and_validate_vapid_subject(subject)?;
        let header_json = r#"{"typ":"JWT","alg":"ES256"}"#;
        let exp = now_secs.saturating_add(VAPID_JWT_LIFETIME_SECS);
        let claims = serde_json::json!({
            "aud": audience,
            "exp": exp,
            "sub": validated_sub,
        });
        let claims_json = serde_json::to_string(&claims)
            .map_err(|err| format!("序列化 VAPID JWT 失败：{err}"))?;

        let header_b64 = B64_URL.encode(header_json.as_bytes());
        let claims_b64 = B64_URL.encode(claims_json.as_bytes());
        let signing_input = format!("{header_b64}.{claims_b64}");

        let rng = SystemRandom::new();
        let sig = self
            .keypair
            .sign(&rng, signing_input.as_bytes())
            .map_err(|_| "VAPID ES256 签名失败".to_owned())?;
        let sig_b64 = B64_URL.encode(sig.as_ref());
        let jwt = format!("{signing_input}.{sig_b64}");
        Ok(format!("vapid t={jwt}, k={}", self.public_key_b64u))
    }
}

/// Validate and normalize a user-configured RFC 8292 VAPID `sub` contact URI (R8).
///
/// - Empty / whitespace-only input normalizes to [`DEFAULT_VAPID_SUBJECT`].
/// - Accepts public `https://` URLs and non-localhost `mailto:user@domain.tld` addresses.
/// - Rejects `http://`, `localhost`, `.localhost`, `.local`, `.internal`, and loopback/private IPs
///   so strict push services (including Apple Web Push) never reject VAPID JWTs.
pub fn normalize_and_validate_vapid_subject(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(DEFAULT_VAPID_SUBJECT.to_owned());
    }
    if trimmed.len() > 256 || trimmed.chars().any(|ch| ch.is_control() || ch.is_whitespace()) {
        return Err("VAPID 联系标识格式无效（不得包含空白或控制字符）".to_owned());
    }

    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("mailto:") {
        let addr = &trimmed[7..];
        let mut parts = addr.split('@');
        let Some(local) = parts.next() else {
            return Err("VAPID mailto 联系标识格式无效".to_owned());
        };
        let Some(domain) = parts.next() else {
            return Err("VAPID mailto 联系标识缺少域名".to_owned());
        };
        if parts.next().is_some() || local.is_empty() || domain.is_empty() {
            return Err("VAPID mailto 联系标识格式无效".to_owned());
        }
        let domain_lower = domain.to_ascii_lowercase();
        if domain_lower == "localhost"
            || domain_lower.ends_with(".localhost")
            || domain_lower.ends_with(".local")
            || domain_lower.ends_with(".internal")
            || domain_lower.starts_with('[')
            || domain_lower.ends_with(']')
            || domain_lower.starts_with('.')
            || domain_lower.ends_with('.')
            || domain_lower.contains("..")
            || !domain_lower.contains('.')
        {
            return Err("VAPID 联系标识禁止使用 localhost 或本地域名，请填写公开域名邮箱或 https:// 网址".to_owned());
        }
        if domain_lower.parse::<std::net::IpAddr>().is_ok() {
            return Err("VAPID mailto 联系标识必须使用公开域名".to_owned());
        }
        return Ok(format!("mailto:{local}@{domain}"));
    }

    let parsed = url::Url::parse(trimmed)
        .map_err(|_| "VAPID 联系标识必须为公开 https:// 网址或非 localhost 的 mailto: 邮箱".to_owned())?;
    if parsed.scheme() != "https" {
        return Err("VAPID 联系标识仅支持 https:// 网址或 mailto: 邮箱".to_owned());
    }
    let host = parsed
        .host()
        .ok_or_else(|| "VAPID 联系标识缺少主机名".to_owned())?;
    match host {
        url::Host::Domain(domain) => {
            let domain_lower = domain.trim_end_matches('.').to_ascii_lowercase();
            if domain_lower.is_empty()
                || domain_lower == "localhost"
                || domain_lower.ends_with(".localhost")
                || domain_lower.ends_with(".local")
                || domain_lower.ends_with(".internal")
                || domain_lower.starts_with('.')
                || domain_lower.contains("..")
                || !domain_lower.contains('.')
            {
                return Err("VAPID 联系标识禁止使用 localhost 或本地域名".to_owned());
            }
        }
        url::Host::Ipv4(v4) => {
            if is_forbidden_push_ip(std::net::IpAddr::V4(v4)) {
                return Err("VAPID 联系标识禁止使用回环或私网 IPv4 地址".to_owned());
            }
        }
        url::Host::Ipv6(v6) => {
            if is_forbidden_push_ip(std::net::IpAddr::V6(v6)) {
                return Err("VAPID 联系标识禁止使用回环或私网 IPv6 地址".to_owned());
            }
        }
    }
    Ok(trimmed.to_owned())
}

fn extract_origin(endpoint_url: &str) -> Result<String, String> {
    let parsed = url::Url::parse(endpoint_url.trim())
        .map_err(|_| "Web Push 端点 URL 无效".to_owned())?;
    let scheme = parsed.scheme();
    if !matches!(scheme, "https" | "http") {
        return Err("Web Push 端点仅支持 https 协议".to_owned());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "Web Push 端点缺少主机名".to_owned())?;
    Ok(match parsed.port() {
        Some(port) => format!("{scheme}://{host}:{port}"),
        None => format!("{scheme}://{host}"),
    })
}

fn decode_b64_flexible(raw: &str) -> Result<Vec<u8>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Base64 字段不能为空".to_owned());
    }
    B64_URL
        .decode(trimmed)
        .or_else(|_| B64_STD.decode(trimmed))
        .or_else(|_| {
            // Handle standard/url-safe strings with padding stripped or mixed.
            let unpadded = trimmed.trim_end_matches('=');
            let normalized = unpadded.replace('+', "-").replace('/', "_");
            B64_URL.decode(normalized)
        })
        .map_err(|err| format!("Base64 解码失败：{err}"))
}

fn is_forbidden_push_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => {
            v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || v4.is_multicast()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || (v4.octets()[0] == 100 && (64..=127).contains(&v4.octets()[1]))
        }
        std::net::IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_forbidden_push_ip(std::net::IpAddr::V4(mapped));
            }
            if let Some(compat) = v6.to_ipv4() {
                if !v6.is_loopback() && !v6.is_unspecified() {
                    return is_forbidden_push_ip(std::net::IpAddr::V4(compat));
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

/// Validate a browser PushManager subscription (`endpoint`, `p256dh`, `auth`), enforcing
/// HTTPS and SSRF protection against loopback/private/link-local IPv4 & IPv6 targets.
pub fn validate_subscription_inputs(
    endpoint: &str,
    p256dh: &str,
    auth: &str,
    allow_loopback_http: bool,
) -> Result<([u8; 65], [u8; 16]), String> {
    let trimmed = endpoint.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 || trimmed.chars().any(char::is_control) {
        return Err("推送端点不是合法 URL".to_owned());
    }
    let parsed = url::Url::parse(trimmed).map_err(|_| "推送端点不是合法 URL".to_owned())?;
    let host = parsed
        .host()
        .ok_or_else(|| "推送端点缺少主机名".to_owned())?;

    let is_loopback_host = match &host {
        url::Host::Domain(d) => d.eq_ignore_ascii_case("localhost"),
        url::Host::Ipv4(v4) => v4.is_loopback(),
        url::Host::Ipv6(v6) => v6.is_loopback(),
    };

    if allow_loopback_http && is_loopback_host {
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err("Web Push 订阅端点仅支持 http/https".to_owned());
        }
    } else {
        if parsed.scheme() != "https" {
            return Err("Web Push 订阅端点必须使用 HTTPS".to_owned());
        }
        match host {
            url::Host::Domain(domain) => {
                let lower = domain.to_ascii_lowercase();
                if lower == "localhost"
                    || lower.ends_with(".localhost")
                    || lower.ends_with(".local")
                    || lower.ends_with(".internal")
                {
                    return Err("禁止将本地或内网地址注册为 Web Push 端点".to_owned());
                }
            }
            url::Host::Ipv4(v4) => {
                if is_forbidden_push_ip(std::net::IpAddr::V4(v4)) {
                    return Err("禁止将私网或回环 IPv4 地址注册为 Web Push 端点".to_owned());
                }
            }
            url::Host::Ipv6(v6) => {
                if is_forbidden_push_ip(std::net::IpAddr::V6(v6)) {
                    return Err("禁止将私网或回环 IPv6 地址注册为 Web Push 端点".to_owned());
                }
            }
        }
    }

    let p256_bytes = decode_b64_flexible(p256dh)?;
    if p256_bytes.len() != 65 || p256_bytes[0] != 0x04 {
        return Err("订阅公钥 p256dh 无效（必须为 65 字节未压缩 P-256 点）".to_owned());
    }
    let auth_bytes = decode_b64_flexible(auth)?;
    if auth_bytes.len() != 16 {
        return Err("订阅认证密钥 auth 无效（必须为 16 字节）".to_owned());
    }

    let mut p256_arr = [0u8; 65];
    p256_arr.copy_from_slice(&p256_bytes);
    let mut auth_arr = [0u8; 16];
    auth_arr.copy_from_slice(&auth_bytes);
    Ok((p256_arr, auth_arr))
}

/// Encrypt a UTF-8 Web Push payload using RFC 8291 (`aes128gcm`) content encoding.
pub fn encrypt_web_push_payload(
    p256dh_b64: &str,
    auth_b64: &str,
    plaintext: &[u8],
) -> Result<Vec<u8>, String> {
    let p256_bytes = decode_b64_flexible(p256dh_b64)?;
    if p256_bytes.len() != 65 || p256_bytes[0] != 0x04 {
        return Err("p256dh 公钥长度或前缀无效".to_owned());
    }
    let auth_bytes = decode_b64_flexible(auth_b64)?;
    if auth_bytes.len() != 16 {
        return Err("auth 密钥长度无效".to_owned());
    }
    if plaintext.len() > 3800 {
        return Err("Web Push 脱敏载荷超出安全体积上限".to_owned());
    }

    let rng = SystemRandom::new();
    let as_private = EphemeralPrivateKey::generate(&ECDH_P256, &rng)
        .map_err(|_| "无法生成临时 ECDH 密钥".to_owned())?;
    let as_public = as_private
        .compute_public_key()
        .map_err(|_| "无法计算临时 ECDH 公钥".to_owned())?;
    let as_public_bytes = as_public.as_ref();
    if as_public_bytes.len() != 65 {
        return Err("临时 P-256 公钥长度异常".to_owned());
    }

    let mut salt = [0u8; 16];
    rng.fill(&mut salt)
        .map_err(|_| "无法生成 Web Push 加密随机盐".to_owned())?;

    let ua_public = UnparsedPublicKey::new(&ECDH_P256, &p256_bytes);
    let shared_secret: Zeroizing<Vec<u8>> = agreement::agree_ephemeral(
        as_private,
        &ua_public,
        |shared| Ok::<_, ()>(Zeroizing::new(shared.to_vec())),
    )
    .map_err(|_| "Web Push ECDH 密钥协商失败".to_owned())?
    .map_err(|_| "Web Push ECDH 密钥协商失败".to_owned())?;

    encrypt_with_ecdh_and_salt(
        shared_secret.as_slice(),
        &p256_bytes,
        as_public_bytes,
        &auth_bytes,
        &salt,
        plaintext,
    )
}

/// Deterministic RFC 8291 §3.3 + RFC 8188 `aes128gcm` encryption core (testable against Appendix A).
fn encrypt_with_ecdh_and_salt(
    ecdh_secret: &[u8],
    ua_public: &[u8],
    as_public: &[u8],
    auth_secret: &[u8],
    salt: &[u8; 16],
    plaintext: &[u8],
) -> Result<Vec<u8>, String> {
    let (cek, nonce_bytes) = derive_rfc8291_keys(ecdh_secret, ua_public, as_public, auth_secret, salt)?;

    // RFC 8188 single final record: plaintext || 0x02 delimiter
    let mut in_out = Vec::with_capacity(plaintext.len() + 1 + AES_128_GCM.tag_len());
    in_out.extend_from_slice(plaintext);
    in_out.push(0x02);

    let unbound = UnboundKey::new(&AES_128_GCM, &cek)
        .map_err(|_| "初始化 AES-128-GCM 密钥失败".to_owned())?;
    let key = LessSafeKey::new(unbound);
    let nonce = Nonce::assume_unique_for_key(nonce_bytes);
    key.seal_in_place_append_tag(nonce, Aad::empty(), &mut in_out)
        .map_err(|_| "AES-128-GCM 加密失败".to_owned())?;

    // RFC 8188 header: salt (16) || rs (4, big-endian) || idlen (1 = 65) || keyid (65)
    let mut body = Vec::with_capacity(16 + 4 + 1 + as_public.len() + in_out.len());
    body.extend_from_slice(salt);
    body.extend_from_slice(&RECORD_SIZE.to_be_bytes());
    body.push(as_public.len() as u8);
    body.extend_from_slice(as_public);
    body.extend_from_slice(&in_out);
    Ok(body)
}

fn derive_rfc8291_keys(
    ecdh_secret: &[u8],
    ua_public: &[u8],
    as_public: &[u8],
    auth_secret: &[u8],
    salt: &[u8; 16],
) -> Result<([u8; 16], [u8; 12]), String> {
    // 1. IKM = HKDF-Expand(HKDF-Extract(auth_secret, ecdh_secret), "WebPush: info\0" || ua_pub || as_pub, 32)
    let prk_key = Salt::new(HKDF_SHA256, auth_secret).extract(ecdh_secret);
    let info_slices: [&[u8]; 3] = [b"WebPush: info\0", ua_public, as_public];
    let mut ikm = Zeroizing::new([0u8; 32]);
    prk_key
        .expand(&info_slices, ArbitraryLen(32))
        .map_err(|_| "HKDF expand IKM 失败".to_owned())?
        .fill(ikm.as_mut())
        .map_err(|_| "HKDF fill IKM 失败".to_owned())?;

    // 2. PRK = HKDF-Extract(salt, IKM)
    let prk = Salt::new(HKDF_SHA256, salt).extract(ikm.as_ref());

    // 3. CEK = HKDF-Expand(PRK, "Content-Encoding: aes128gcm\0", 16)
    let mut cek = [0u8; 16];
    prk.expand(&[b"Content-Encoding: aes128gcm\0"], ArbitraryLen(16))
        .map_err(|_| "HKDF expand CEK 失败".to_owned())?
        .fill(&mut cek)
        .map_err(|_| "HKDF fill CEK 失败".to_owned())?;

    // 4. NONCE = HKDF-Expand(PRK, "Content-Encoding: nonce\0", 12)
    let mut nonce = [0u8; 12];
    prk.expand(&[b"Content-Encoding: nonce\0"], ArbitraryLen(12))
        .map_err(|_| "HKDF expand NONCE 失败".to_owned())?
        .fill(&mut nonce)
        .map_err(|_| "HKDF fill NONCE 失败".to_owned())?;

    Ok((cek, nonce))
}

fn sub_credential_id(sub_id: &str) -> String {
    let clean: String = sub_id
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_'))
        .take(64)
        .collect();
    format!("remote-ctrl-webpush-{clean}")
}

fn hash_endpoint(endpoint: &str) -> String {
    let digest = Sha256::digest(endpoint.trim().as_bytes());
    hex_lower(&digest[..16])
}

fn derive_device_scoped_sub_id(device_id: &str, endpoint: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(device_id.as_bytes());
    hasher.update([0u8]);
    hasher.update(endpoint.trim().as_bytes());
    let digest = hasher.finalize();
    format!("wp-{}", hex_lower(&digest[..16]))
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(out, "{b:02x}");
    }
    out
}

fn read_subscription_metas(
    conn: &rusqlite::Connection,
) -> Result<Vec<WebPushSubscriptionMeta>, String> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM app_settings WHERE key = ?1",
            [WEB_PUSH_SUBS_KEY],
            |row| row.get(0),
        )
        .optional()
        .map_err(|err| format!("读取 Web Push 订阅列表失败：{err}"))?;
    Ok(raw
        .and_then(|text| serde_json::from_str::<Vec<WebPushSubscriptionMeta>>(&text).ok())
        .unwrap_or_default())
}

pub fn list_subscription_metas(db: &Database) -> Result<Vec<WebPushSubscriptionMeta>, String> {
    db.with_read_connection(read_subscription_metas)
}

/// The only way the subscription list is written: read, change and save under the writer lock, so
/// a delivery that ends late, a preference change and a revocation never undo one another.
/// `change` must not use `db`.
fn update_subscription_metas<T>(
    db: &Database,
    change: impl FnOnce(&mut Vec<WebPushSubscriptionMeta>) -> T,
) -> Result<T, String> {
    db.with_connection(|conn| {
        let before = read_subscription_metas(conn)?;
        let mut metas = before.clone();
        let result = change(&mut metas);
        if metas != before {
            let text = serde_json::to_string(&metas)
                .map_err(|err| format!("序列化 Web Push 订阅列表失败：{err}"))?;
            conn.execute(
                "INSERT INTO app_settings(key, value) VALUES(?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![WEB_PUSH_SUBS_KEY, text],
            )
            .map_err(|err| format!("保存 Web Push 订阅列表失败：{err}"))?;
        }
        Ok(result)
    })
}

/// Replace the preferences of every subscription of `device_id` and return what is now in effect,
/// or `None` when the device has no subscription to keep them with.
pub fn set_device_preferences(
    db: &Database,
    device_id: &str,
    preferences: WebPushPreferences,
) -> Result<Option<WebPushPreferences>, String> {
    let preferences = preferences.normalized();
    update_subscription_metas(db, |metas| {
        let mut found = false;
        for meta in metas.iter_mut().filter(|meta| meta.device_id == device_id) {
            meta.preferences = preferences.clone();
            found = true;
        }
        found.then_some(preferences)
    })
}

/// Whether a subscription with these preferences receives this notification.
fn is_wanted(preferences: &WebPushPreferences, notification: &DesensitizedNotification) -> bool {
    let muted = || {
        [&notification.native_session_id, &notification.session_id]
            .into_iter()
            .flatten()
            .any(|id| preferences.muted_sessions.contains(id))
    };
    match notification.event_type {
        NotifyEventType::Approval | NotifyEventType::SecretDesktopOnly => preferences.approval,
        NotifyEventType::Answer => preferences.answer,
        NotifyEventType::Completed => preferences.completed && !muted(),
        NotifyEventType::Failure => preferences.failure && !muted(),
        NotifyEventType::Test => true,
    }
}

/// Register or update a browser PushManager subscription for `device_id`.
#[allow(clippy::too_many_arguments)]
pub fn upsert_subscription(
    db: &Database,
    creds: &dyn CredentialStore,
    device_id: &str,
    endpoint: &str,
    p256dh: &str,
    auth: &str,
    label: Option<&str>,
    allow_loopback_http: bool,
) -> Result<WebPushSubscriptionMeta, String> {
    validate_subscription_inputs(endpoint, p256dh, auth, allow_loopback_http)?;
    let trimmed_endpoint = endpoint.trim().to_owned();
    let endpoint_hash = hash_endpoint(&trimmed_endpoint);
    let redacted_target = redact_url_for_error(&trimmed_endpoint);
    let clean_label = label
        .map(|s| mobile_protocol::sanitize_notification_text(s, 64))
        .filter(|s| !s.is_empty());

    let now = unix_now_secs();
    let sub_id = if let Some(existing) = list_subscription_metas(db)?
        .iter()
        .find(|m| m.device_id == device_id && m.endpoint_hash == endpoint_hash)
    {
        existing.id.clone()
    } else {
        derive_device_scoped_sub_id(device_id, &trimmed_endpoint)
    };

    let secret = WebPushSubscriptionSecret {
        endpoint: trimmed_endpoint,
        p256dh: p256dh.trim().to_owned(),
        auth: auth.trim().to_owned(),
    };
    let secret_json = Zeroizing::new(
        serde_json::to_string(&secret)
            .map_err(|err| format!("序列化 Web Push 订阅凭据失败：{err}"))?,
    );
    creds.put(&sub_credential_id(&sub_id), secret_json.as_str())?;

    let mut meta = WebPushSubscriptionMeta {
        id: sub_id.clone(),
        device_id: device_id.to_owned(),
        endpoint_hash,
        redacted_target,
        label: clean_label,
        created_at: now,
        last_sent_at: None,
        last_status: None,
        last_error: None,
        preferences: WebPushPreferences::default(),
    };

    let (meta, evicted) = update_subscription_metas(db, |metas| {
        // The browser may hand out a new endpoint at any time; what the device chose stays.
        if let Some(known) = metas
            .iter()
            .find(|m| m.id == sub_id)
            .or_else(|| metas.iter().rev().find(|m| m.device_id == device_id))
        {
            meta.preferences = known.preferences.clone();
        }
        if let Some(slot) = metas.iter_mut().find(|m| m.id == sub_id) {
            *slot = meta.clone();
        } else {
            metas.push(meta.clone());
        }
        // Bound subscription table size, evicting oldest entries & their credentials.
        let excess = metas.len().saturating_sub(MAX_SUBSCRIPTIONS);
        (meta, metas.drain(..excess).map(|m| m.id).collect::<Vec<_>>())
    })?;
    for id in evicted {
        let _ = creds.delete(&sub_credential_id(&id));
    }
    Ok(meta)
}

/// Remove one (by endpoint) or all Web Push subscriptions belonging to `device_id`.
pub fn remove_device_subscriptions(
    db: &Database,
    creds: &dyn CredentialStore,
    device_id: &str,
    endpoint: Option<&str>,
) -> Result<usize, String> {
    let target_hash = endpoint
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(hash_endpoint);
    let removed_ids = update_subscription_metas(db, |metas| {
        let mut removed_ids = Vec::new();
        metas.retain(|m| {
            let matches_device = m.device_id == device_id;
            let matches_endpoint = target_hash
                .as_deref()
                .is_none_or(|h| m.endpoint_hash == h);
            if matches_device && matches_endpoint {
                removed_ids.push(m.id.clone());
                false
            } else {
                true
            }
        });
        removed_ids
    })?;
    for id in &removed_ids {
        let _ = creds.delete(&sub_credential_id(id));
    }
    Ok(removed_ids.len())
}

/// Remove all Web Push subscriptions across all devices (desktop Settings reset).
pub fn clear_all_subscriptions(
    db: &Database,
    creds: &dyn CredentialStore,
) -> Result<usize, String> {
    let removed = update_subscription_metas(db, std::mem::take)?;
    for m in &removed {
        let _ = creds.delete(&sub_credential_id(&m.id));
    }
    Ok(removed.len())
}

fn load_subscription_secret(
    creds: &dyn CredentialStore,
    sub_id: &str,
) -> Result<Option<WebPushSubscriptionSecret>, String> {
    let Some(raw) = creds.lookup(&sub_credential_id(sub_id))? else {
        return Ok(None);
    };
    let parsed = serde_json::from_str::<WebPushSubscriptionSecret>(raw.trim()).ok();
    Ok(parsed)
}

/// Build the desktop Settings summary of Web Push VAPID readiness and active subscriptions.
pub fn desktop_web_push_summary(
    db: &Database,
    creds: &dyn CredentialStore,
) -> DesktopWebPushSummary {
    let cfg = load_config(db).unwrap_or_default();
    let subscriptions = list_subscription_metas(db).unwrap_or_default();
    let vapid_public_key = if cfg.web_push_enabled || !subscriptions.is_empty() {
        VapidKeyPair::ensure(creds)
            .ok()
            .map(|kp| kp.public_key_b64u().to_owned())
    } else {
        creds
            .lookup(CRED_VAPID_KEY)
            .ok()
            .flatten()
            .filter(|s| !s.trim().is_empty())
            .and_then(|_| {
                VapidKeyPair::ensure(creds)
                    .ok()
                    .map(|kp| kp.public_key_b64u().to_owned())
            })
    };
    DesktopWebPushSummary {
        enabled: cfg.web_push_enabled,
        vapid_ready: vapid_public_key.is_some(),
        vapid_public_key,
        subscription_count: subscriptions.len(),
        subscriptions,
    }
}

/// Build the typed `WebPushStatusPayload` returned to a paired mobile/PWA client (R9).
pub fn mobile_web_push_status(
    db: &Database,
    creds: &dyn CredentialStore,
    device_id: &str,
) -> Result<WebPushStatusPayload, String> {
    let cfg = load_config(db)?;
    let metas = list_subscription_metas(db)?;
    let vapid_public_key = if cfg.web_push_enabled {
        Some(VapidKeyPair::ensure(creds)?.public_key_b64u().to_owned())
    } else {
        None
    };
    let subscribed = metas.iter().any(|m| m.device_id == device_id);
    let companion_entry_url = (!cfg.companion_entry_url.trim().is_empty())
        .then(|| cfg.companion_entry_url.clone());
    let relay_push_available = if cfg.has_relay_token && !cfg.relay_room_id.trim().is_empty() {
        check_relay_push_available(&cfg.relay_url)
    } else {
        false
    };

    Ok(WebPushStatusPayload {
        enabled: cfg.web_push_enabled,
        supported: true,
        vapid_public_key,
        subscribed,
        subscription_count: metas.len(),
        companion_entry_url,
        relay_push_available,
    })
}

fn urgency_for_event(event: NotifyEventType) -> &'static str {
    match event {
        NotifyEventType::Approval
        | NotifyEventType::Answer
        | NotifyEventType::SecretDesktopOnly
        | NotifyEventType::Failure => "high",
        NotifyEventType::Completed | NotifyEventType::Test => "normal",
    }
}

/// Deliver a strictly desensitized notification to every Web Push subscription that wants it,
/// each with a payload built by its own preferences. Subscriptions of a revoked or unknown device
/// are dropped instead.
///
/// Automatically prunes subscriptions returning HTTP `404` or `410` (Gone).
/// If direct delivery fails with a transport error and a self-hosted `mobile-relay` is
/// configured, attempts authenticated ciphertext forwarding through `/webpush/deliver`
/// (relay sees ONLY the encrypted `aes128gcm` bytes and VAPID auth header, never plaintext).
pub async fn deliver_web_push_to_all(
    db: &Database,
    creds: &(dyn CredentialStore + Sync),
    notification: &DesensitizedNotification,
) -> Vec<WebPushDeliveryResult> {
    let cfg = match load_config(db) {
        Ok(c) if c.web_push_enabled => c,
        _ => return Vec::new(),
    };
    if notification.has_unsafe_content() {
        return Vec::new();
    }
    let mut metas = Vec::new();
    for meta in list_subscription_metas(db).unwrap_or_default() {
        match get_device(db, &meta.device_id) {
            Ok(Some(device)) if device.revoked_at.is_none() => {
                if is_wanted(&meta.preferences, notification) {
                    metas.push(meta);
                }
            }
            Ok(_) => {
                let _ = remove_device_subscriptions(db, creds, &meta.device_id, None);
            }
            // Unknown whether it may still be reached: send nothing, keep the subscription.
            Err(_) => {}
        }
    }
    if metas.is_empty() {
        return Vec::new();
    }
    let vapid = match VapidKeyPair::ensure(creds) {
        Ok(kp) => kp,
        Err(_) => return Vec::new(),
    };
    let payload_for = |meta: &WebPushSubscriptionMeta| {
        serde_json::to_vec(&notification.to_web_push_payload(meta.preferences.show_session_name))
            .map_err(|err| format!("序列化 Web Push 载荷失败：{err}"))
    };
    let Some(client) = shared_push_client() else {
        return Vec::new();
    };

    let urgency = urgency_for_event(notification.event_type);
    let now = unix_now_secs();
    let relay_http_base = (cfg.has_relay_token && !cfg.relay_room_id.trim().is_empty())
        .then(|| ws_url_to_http_base(&cfg.relay_url))
        .flatten();
    let relay_token = if relay_http_base.is_some() {
        load_relay_room_token(creds).ok().flatten()
    } else {
        None
    };

    enum PreparedDelivery {
        Ready {
            index: usize,
            sub_id: String,
            endpoint: String,
            auth_header: String,
            ciphertext: Vec<u8>,
        },
        MissingSecret {
            index: usize,
            sub_id: String,
        },
        PrepFailed {
            index: usize,
            sub_id: String,
            error: String,
        },
    }

    let mut prepared = Vec::with_capacity(metas.len());
    for (index, meta) in metas.iter().enumerate() {
        let Some(secret) = load_subscription_secret(creds, &meta.id).ok().flatten() else {
            prepared.push(PreparedDelivery::MissingSecret {
                index,
                sub_id: meta.id.clone(),
            });
            continue;
        };
        let ciphertext = match payload_for(meta)
            .and_then(|payload| encrypt_web_push_payload(&secret.p256dh, &secret.auth, &payload))
        {
            Ok(ct) => ct,
            Err(err) => {
                prepared.push(PreparedDelivery::PrepFailed {
                    index,
                    sub_id: meta.id.clone(),
                    error: err,
                });
                continue;
            }
        };
        let auth_header = match vapid.build_authorization_header_with_subject(
            &secret.endpoint,
            &cfg.vapid_subject,
            now,
        ) {
            Ok(h) => h,
            Err(err) => {
                prepared.push(PreparedDelivery::PrepFailed {
                    index,
                    sub_id: meta.id.clone(),
                    error: err,
                });
                continue;
            }
        };
        prepared.push(PreparedDelivery::Ready {
            index,
            sub_id: meta.id.clone(),
            endpoint: secret.endpoint,
            auth_header,
            ciphertext,
        });
    }

    let relay_room_id = cfg.relay_room_id.as_str();
    let relay_base_ref = relay_http_base.as_deref();
    let relay_tok_ref = relay_token.as_ref().map(|t| t.bytes.as_slice());

    let outcomes = join_all(prepared.into_iter().map(|item| async move {
        match item {
            PreparedDelivery::MissingSecret { index, sub_id } => (
                index,
                sub_id,
                Err((None, "订阅凭据缺失，已自动清理".to_owned())),
                true,
            ),
            PreparedDelivery::PrepFailed {
                index,
                sub_id,
                error,
            } => (index, sub_id, Err((None, error)), false),
            PreparedDelivery::Ready {
                index,
                sub_id,
                endpoint,
                auth_header,
                ciphertext,
            } => {
                let outcome = deliver_single_with_retry(
                    client,
                    &endpoint,
                    &auth_header,
                    urgency,
                    &ciphertext,
                    relay_base_ref,
                    relay_room_id,
                    relay_tok_ref,
                    now,
                )
                .await;
                (index, sub_id, outcome, false)
            }
        }
    }))
    .await;

    let mut results = Vec::with_capacity(outcomes.len());
    let mut pruned_ids: HashSet<String> = HashSet::new();

    for (index, sub_id, outcome, force_prune) in outcomes {
        let meta = &mut metas[index];
        if force_prune {
            pruned_ids.insert(sub_id.clone());
            results.push(WebPushDeliveryResult {
                subscription_id: sub_id,
                ok: false,
                pruned: true,
                status_code: None,
                error: outcome.err().map(|(_, e)| e),
            });
            continue;
        }
        match outcome {
            Ok(code) => {
                meta.last_sent_at = Some(now);
                meta.last_status = Some("ok".to_owned());
                meta.last_error = None;
                results.push(WebPushDeliveryResult {
                    subscription_id: sub_id,
                    ok: true,
                    pruned: false,
                    status_code: Some(code),
                    error: None,
                });
            }
            Err((Some(code @ (404 | 410)), err)) => {
                // RFC 8030 §5.2: 404/410 means the subscription is permanently invalid — prune it.
                pruned_ids.insert(sub_id.clone());
                results.push(WebPushDeliveryResult {
                    subscription_id: sub_id,
                    ok: false,
                    pruned: true,
                    status_code: Some(code),
                    error: Some(err),
                });
            }
            Err((status_code, err)) => {
                meta.last_sent_at = Some(now);
                meta.last_status = Some("failed".to_owned());
                meta.last_error = Some(err.clone());
                results.push(WebPushDeliveryResult {
                    subscription_id: sub_id,
                    ok: false,
                    pruned: false,
                    status_code,
                    error: Some(err),
                });
            }
        }
    }

    // Only the outcome is written, and only to records that are still there and were not registered
    // again meanwhile: anything else may have changed while the requests ran.
    let removed = update_subscription_metas(db, |current| {
        let mut removed = Vec::new();
        current.retain_mut(|stored| {
            let Some(sent) = metas
                .iter()
                .find(|m| m.id == stored.id && m.created_at == stored.created_at)
            else {
                return true;
            };
            if pruned_ids.contains(&stored.id) {
                removed.push(stored.id.clone());
                return false;
            }
            stored.last_sent_at = sent.last_sent_at;
            stored.last_status = sent.last_status.clone();
            stored.last_error = sent.last_error.clone();
            true
        });
        removed
    });
    for id in removed.unwrap_or_default() {
        let _ = creds.delete(&sub_credential_id(&id));
    }
    results
}

#[allow(clippy::too_many_arguments)]
async fn deliver_single_with_retry(
    client: &reqwest::Client,
    endpoint: &str,
    auth_header: &str,
    urgency: &str,
    ciphertext: &[u8],
    relay_http_base: Option<&str>,
    relay_room_id: &str,
    relay_token: Option<&[u8]>,
    now: u64,
) -> Result<u16, (Option<u16>, String)> {
    let mut attempt = 0usize;
    loop {
        let direct = send_encrypted_direct(
            client,
            endpoint,
            auth_header,
            urgency,
            ciphertext.to_vec(),
        )
        .await;

        let outcome = match direct {
            Ok(code) => Ok(code),
            Err((None, direct_err)) => {
                // Direct network failure: fall back to self-hosted relay ciphertext forwarding if configured.
                if let (Some(base), Some(tok)) = (relay_http_base, relay_token) {
                    match send_encrypted_via_relay(
                        client,
                        base,
                        relay_room_id,
                        tok,
                        endpoint,
                        auth_header,
                        urgency,
                        ciphertext,
                        now,
                    )
                    .await
                    {
                        Ok(code) => Ok(code),
                        Err((Some(code @ (404 | 410)), relay_err)) => Err((Some(code), relay_err)),
                        Err((Some(code), relay_err))
                            if !is_retryable_push_error(&(Some(code), relay_err.clone())) =>
                        {
                            Err((Some(code), relay_err))
                        }
                        Err(_) => Err((None, direct_err)),
                    }
                } else {
                    Err((None, direct_err))
                }
            }
            Err(other) => Err(other),
        };

        match outcome {
            Ok(code) => return Ok(code),
            Err(err) if attempt < MAX_PUSH_RETRIES && is_retryable_push_error(&err) => {
                attempt += 1;
                let delay_ms = 250u64.saturating_mul(1u64 << (attempt - 1));
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            }
            Err(err) => return Err(err),
        }
    }
}

async fn send_encrypted_direct(
    client: &reqwest::Client,
    endpoint: &str,
    auth_header: &str,
    urgency: &str,
    ciphertext: Vec<u8>,
) -> Result<u16, (Option<u16>, String)> {
    let resp = client
        .post(endpoint)
        .timeout(HTTP_TIMEOUT)
        .header(reqwest::header::AUTHORIZATION, auth_header)
        .header(reqwest::header::CONTENT_ENCODING, "aes128gcm")
        .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
        .header("TTL", DEFAULT_PUSH_TTL_SECS.to_string())
        .header("Urgency", urgency)
        .body(ciphertext)
        .send()
        .await
        .map_err(|err| {
            (
                None,
                crate::mobile_remote::notify::classify_reqwest_error(&err, endpoint),
            )
        })?;
    let status = resp.status();
    let code = status.as_u16();
    if status.is_success() {
        Ok(code)
    } else {
        Err((
            Some(code),
            crate::mobile_remote::notify::classify_http_status(status, endpoint),
        ))
    }
}

#[allow(clippy::too_many_arguments)]
async fn send_encrypted_via_relay(
    client: &reqwest::Client,
    relay_http_base: &str,
    room_id: &str,
    room_token: &[u8],
    endpoint: &str,
    auth_header: &str,
    urgency: &str,
    ciphertext: &[u8],
    now_secs: u64,
) -> Result<u16, (Option<u16>, String)> {
    let nonce = format!("wp-{now_secs}-{}", uuid::Uuid::new_v4().simple());
    let mac = compute_relay_register_mac(
        room_token,
        room_id,
        RelayRole::Host,
        Some("webpush"),
        0,
        now_secs,
        &nonce,
    )
    .map_err(|_| (None, "无法计算中继 Web Push 鉴权签名".to_owned()))?;
    let url = format!("{}/webpush/deliver", relay_http_base.trim_end_matches('/'));
    let body = serde_json::json!({
        "endpoint": endpoint,
        "authorization": auth_header,
        "ciphertext_b64": B64_STD.encode(ciphertext),
        "ttl_secs": DEFAULT_PUSH_TTL_SECS,
        "urgency": urgency,
    });
    let resp = client
        .post(&url)
        .timeout(HTTP_TIMEOUT)
        .header("X-Cliora-Room-Id", room_id)
        .header("X-Cliora-Timestamp", now_secs.to_string())
        .header("X-Cliora-Nonce", nonce)
        .header("X-Cliora-Mac", mac)
        .json(&body)
        .send()
        .await
        .map_err(|err| {
            (
                None,
                crate::mobile_remote::notify::classify_reqwest_error(&err, &url),
            )
        })?;
    let status = resp.status();
    if !status.is_success() {
        // Relay-level non-2xx (e.g. HTTP 404 when `CLIORA_RELAY_ENABLE_WEB_PUSH` is disabled,
        // or HTTP 401 auth failure) is NOT an upstream push-service 404/410 subscription-gone
        // status; return `None` status so callers never falsely prune a valid subscription.
        return Err((
            None,
            crate::mobile_remote::notify::classify_http_status(status, &url),
        ));
    }
    let parsed: serde_json::Value = resp
        .json()
        .await
        .map_err(|_| (None, "中继 Web Push 响应格式异常".to_owned()))?;
    let ok = parsed.get("ok").and_then(serde_json::Value::as_bool).unwrap_or(false);
    let gone = parsed.get("gone").and_then(serde_json::Value::as_bool).unwrap_or(false);
    let upstream_code = parsed
        .get("status_code")
        .and_then(serde_json::Value::as_u64)
        .and_then(|v| u16::try_from(v).ok())
        .or(if gone { Some(410) } else { None });
    if ok {
        Ok(upstream_code.unwrap_or(201))
    } else {
        Err((
            upstream_code,
            parsed
                .get("error")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("中继转发 Web Push 失败")
                .to_owned(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::path::Path;
    use std::sync::Mutex;

    use super::*;
    use crate::mobile_remote::storage::{save_config, MobileRemoteConfigUpdate};

    #[derive(Default)]
    struct MemoryCreds(Mutex<HashMap<String, String>>);

    impl CredentialStore for MemoryCreds {
        fn put(&self, id: &str, secret: &str) -> Result<(), String> {
            self.0.lock().unwrap().insert(id.to_owned(), secret.to_owned());
            Ok(())
        }
        fn get(&self, id: &str) -> Result<String, String> {
            self.0
                .lock()
                .unwrap()
                .get(id)
                .cloned()
                .ok_or_else(|| "missing".to_owned())
        }
        fn delete(&self, id: &str) -> Result<(), String> {
            self.0.lock().unwrap().remove(id);
            Ok(())
        }
    }

    fn decode_jwt_claims(auth_header: &str) -> serde_json::Value {
        let token = auth_header
            .strip_prefix("vapid t=")
            .and_then(|rest| rest.split(',').next())
            .expect("vapid header token");
        let claims_b64 = token.split('.').nth(1).expect("jwt claims segment");
        let bytes = B64_URL.decode(claims_b64).expect("decode jwt claims");
        serde_json::from_slice(&bytes).expect("parse jwt claims json")
    }

    #[test]
    fn vapid_subject_defaults_non_localhost_and_validates_inputs() {
        assert_eq!(DEFAULT_VAPID_SUBJECT, "https://github.com/sakullla/cliora");
        assert!(!DEFAULT_VAPID_SUBJECT.contains("@localhost"));

        assert_eq!(
            normalize_and_validate_vapid_subject("").unwrap(),
            DEFAULT_VAPID_SUBJECT
        );
        assert_eq!(
            normalize_and_validate_vapid_subject("   ").unwrap(),
            DEFAULT_VAPID_SUBJECT
        );
        assert_eq!(
            normalize_and_validate_vapid_subject("https://ops.example.com/contact").unwrap(),
            "https://ops.example.com/contact"
        );
        assert_eq!(
            normalize_and_validate_vapid_subject("MAILTO:ops@example.com").unwrap(),
            "mailto:ops@example.com"
        );

        for rejected in [
            "mailto:cliora@localhost",
            "mailto:ops@sub.localhost",
            "mailto:ops@printer.local",
            "mailto:ops@internal",
            "mailto:invalid-email",
            "http://example.com",
            "https://localhost/contact",
            "https://localhost./contact",
            "https://sub.localhost/contact",
            "https://sub.localhost./contact",
            "https://printer.local./contact",
            "https://127.0.0.1/contact",
            "https://192.168.1.1/contact",
            "ftp://example.com",
        ] {
            assert!(
                normalize_and_validate_vapid_subject(rejected).is_err(),
                "expected '{rejected}' to be rejected"
            );
        }
    }

    #[test]
    fn vapid_jwt_uses_compliant_default_and_custom_subject_and_persists_in_ext_config() {
        let creds = MemoryCreds::default();
        let kp = VapidKeyPair::ensure(&creds).expect("ensure vapid keypair");

        let default_header = kp
            .build_authorization_header("https://web.push.apple.com/QHS...", 1_765_600_000)
            .expect("sign default vapid jwt");
        let default_claims = decode_jwt_claims(&default_header);
        assert_eq!(
            default_claims["sub"].as_str(),
            Some("https://github.com/sakullla/cliora")
        );
        assert!(!default_claims["sub"].as_str().unwrap().contains("@localhost"));

        let custom_header = kp
            .build_authorization_header_with_subject(
                "https://web.push.apple.com/QHS...",
                "mailto:push@example.org",
                1_765_600_000,
            )
            .expect("sign custom vapid jwt");
        let custom_claims = decode_jwt_claims(&custom_header);
        assert_eq!(custom_claims["sub"].as_str(), Some("mailto:push@example.org"));

        assert!(kp
            .build_authorization_header_with_subject(
                "https://web.push.apple.com/QHS...",
                "mailto:cliora@localhost",
                1_765_600_000,
            )
            .is_err());

        // Persist via SQLite ExtendedRemoteConfig and verify rejection of @localhost.
        let db = Database::open(Path::new(":memory:")).expect("in-memory db");
        assert_eq!(load_config(&db).unwrap().vapid_subject, DEFAULT_VAPID_SUBJECT);

        assert!(save_config(
            &db,
            &creds,
            MobileRemoteConfigUpdate {
                vapid_subject: Some("mailto:cliora@localhost".to_owned()),
                ..Default::default()
            }
        )
        .is_err());

        let saved = save_config(
            &db,
            &creds,
            MobileRemoteConfigUpdate {
                vapid_subject: Some("mailto:alerts@example.com".to_owned()),
                ..Default::default()
            },
        )
        .expect("save custom vapid subject");
        assert_eq!(saved.vapid_subject, "mailto:alerts@example.com");
        assert_eq!(load_config(&db).unwrap().vapid_subject, "mailto:alerts@example.com");

        // Clearing resets to compliant default.
        let reset = save_config(
            &db,
            &creds,
            MobileRemoteConfigUpdate {
                vapid_subject: Some("   ".to_owned()),
                ..Default::default()
            },
        )
        .expect("reset vapid subject");
        assert_eq!(reset.vapid_subject, DEFAULT_VAPID_SUBJECT);
    }

    fn device(db: &Database, id: &str) {
        crate::mobile_remote::storage::upsert_paired_device(
            db,
            &crate::mobile_remote::storage::PairedDeviceRecord {
                device_id: id.to_owned(),
                name: id.to_owned(),
                platform: mobile_protocol::DevicePlatform::Web,
                pubkey_b64: id.to_owned(),
                permission: mobile_protocol::DevicePermission::Control,
                created_at: 1,
                last_seen_at: 1,
                last_transport: None,
                revoked_at: None,
            },
        )
        .expect("save device");
    }

    fn push_db(creds: &MemoryCreds) -> Database {
        let db = Database::open(Path::new(":memory:")).expect("in-memory db");
        save_config(
            &db,
            creds,
            MobileRemoteConfigUpdate { web_push_enabled: Some(true), ..Default::default() },
        )
        .expect("enable web push");
        db
    }

    /// A browser's push subscription. It can open one message.
    struct Browser {
        private: EphemeralPrivateKey,
        public: Vec<u8>,
    }

    impl Browser {
        fn subscribe(db: &Database, creds: &MemoryCreds, device_id: &str, endpoint: &str) -> Self {
            let private = EphemeralPrivateKey::generate(&ECDH_P256, &SystemRandom::new()).unwrap();
            let public = private.compute_public_key().unwrap().as_ref().to_vec();
            upsert_subscription(
                db,
                creds,
                device_id,
                endpoint,
                &B64_URL.encode(&public),
                &B64_URL.encode([7u8; 16]),
                None,
                true,
            )
            .expect("subscribe");
            Self { private, public }
        }

        fn open(self, body: &[u8]) -> serde_json::Value {
            let salt: [u8; 16] = body[..16].try_into().unwrap();
            let sender = &body[21..86];
            let secret = agreement::agree_ephemeral(
                self.private,
                &UnparsedPublicKey::new(&ECDH_P256, sender),
                |shared| shared.to_vec(),
            )
            .unwrap();
            let (cek, nonce) =
                derive_rfc8291_keys(&secret, &self.public, sender, &[7u8; 16], &salt).unwrap();
            let mut text = body[86..].to_vec();
            let plain = LessSafeKey::new(UnboundKey::new(&AES_128_GCM, &cek).unwrap())
                .open_in_place(Nonce::assume_unique_for_key(nonce), Aad::empty(), &mut text)
                .expect("decrypt");
            serde_json::from_slice(&plain[..plain.len() - 1]).unwrap()
        }
    }

    /// Accepts pushes on loopback. `before_reply` runs while the sender still waits.
    async fn push_service(
        before_reply: impl Fn(&str) + Send + 'static,
    ) -> (String, std::sync::Arc<Mutex<HashMap<String, Vec<u8>>>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let received = std::sync::Arc::new(Mutex::new(HashMap::new()));
        let seen = std::sync::Arc::clone(&received);
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut data = Vec::new();
                let (path, body) = loop {
                    let mut chunk = [0u8; 4096];
                    let read = stream.read(&mut chunk).await.unwrap();
                    assert!(read > 0, "request ended early");
                    data.extend_from_slice(&chunk[..read]);
                    let Some(end) = data.windows(4).position(|part| part == b"\r\n\r\n") else {
                        continue;
                    };
                    let head = String::from_utf8_lossy(&data[..end]).to_ascii_lowercase();
                    let length: usize = head
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length:"))
                        .and_then(|value| value.trim().parse().ok())
                        .unwrap();
                    if data.len() >= end + 4 + length {
                        let path = head.split(' ').nth(1).unwrap().to_owned();
                        break (path, data[end + 4..].to_vec());
                    }
                };
                before_reply(&path);
                seen.lock().unwrap().insert(path, body);
                stream
                    .write_all(b"HTTP/1.1 201 Created\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
                    .await
                    .unwrap();
            }
        });
        (base, received)
    }

    fn notification(event: NotifyEventType) -> DesensitizedNotification {
        DesensitizedNotification::new_sanitized(
            event,
            "host-1",
            "Work Mac",
            Some("acp-1".to_owned()),
            Some("secret-project"),
            Some("secret-project"),
            Some("claude"),
            1_700_000_000,
            "rm -rf /Users/me/secret-project",
        )
        .with_session_kind(mobile_protocol::SessionKind::Acp)
        .with_session_identity(Some("登录改造"), Some("native-1".to_owned()))
    }

    fn sent_ids(results: &[WebPushDeliveryResult]) -> usize {
        results.iter().filter(|result| result.ok).count()
    }

    #[test]
    fn preferences_decide_by_kind_and_mute() {
        use NotifyEventType::{Answer, Approval, Completed, Failure, SecretDesktopOnly};
        let kinds = [Approval, SecretDesktopOnly, Answer, Completed, Failure];
        let wanted = |preferences: &WebPushPreferences| {
            kinds
                .into_iter()
                .filter(|kind| is_wanted(preferences, &notification(*kind)))
                .collect::<Vec<_>>()
        };
        let all = WebPushPreferences::default();
        assert_eq!(wanted(&all), kinds);
        let off = WebPushPreferences {
            approval: false,
            answer: false,
            completed: false,
            failure: false,
            ..all.clone()
        };
        assert!(wanted(&off).is_empty());
        assert_eq!(
            wanted(&WebPushPreferences { approval: true, ..off.clone() }),
            [Approval, SecretDesktopOnly]
        );
        assert_eq!(wanted(&WebPushPreferences { answer: true, ..off.clone() }), [Answer]);
        assert_eq!(wanted(&WebPushPreferences { completed: true, ..off.clone() }), [Completed]);
        assert_eq!(wanted(&WebPushPreferences { failure: true, ..off }), [Failure]);
        // By the agent's id, or by the session's own where there is none.
        for id in ["native-1", "acp-1"] {
            let muted = WebPushPreferences { muted_sessions: vec![id.to_owned()], ..all.clone() };
            assert_eq!(wanted(&muted), [Approval, SecretDesktopOnly, Answer]);
        }
        let other = WebPushPreferences { muted_sessions: vec!["native-2".to_owned()], ..all };
        assert_eq!(wanted(&other), kinds);
    }

    #[test]
    fn preferences_read_old_records_and_survive_a_new_endpoint() {
        let creds = MemoryCreds::default();
        let db = push_db(&creds);
        assert_eq!(set_device_preferences(&db, "phone", WebPushPreferences::default()).unwrap(), None);

        Browser::subscribe(&db, &creds, "phone", "http://127.0.0.1:9/a");
        Browser::subscribe(&db, &creds, "tablet", "http://127.0.0.1:9/t");
        // A record as an older desktop wrote it.
        db.with_connection(|conn| {
            let text: String = conn
                .query_row("SELECT value FROM app_settings WHERE key = ?1", [WEB_PUSH_SUBS_KEY], |row| row.get(0))
                .unwrap();
            let mut list: Vec<serde_json::Value> = serde_json::from_str(&text).unwrap();
            for item in &mut list {
                assert!(item.as_object_mut().unwrap().remove("preferences").is_some());
            }
            conn.execute(
                "UPDATE app_settings SET value = ?2 WHERE key = ?1",
                params![WEB_PUSH_SUBS_KEY, serde_json::to_string(&list).unwrap()],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();
        let metas = list_subscription_metas(&db).unwrap();
        assert_eq!(metas.len(), 2);
        assert!(metas.iter().all(|meta| meta.preferences == WebPushPreferences::default()));

        let chosen = WebPushPreferences {
            completed: false,
            show_session_name: true,
            muted_sessions: vec![" native-1 ".to_owned(), "native-1".to_owned()],
            ..Default::default()
        };
        let effective = set_device_preferences(&db, "phone", chosen).unwrap().unwrap();
        assert_eq!(effective.muted_sessions, ["native-1"]);
        // The same endpoint again, then one the browser replaced it with.
        Browser::subscribe(&db, &creds, "phone", "http://127.0.0.1:9/a");
        Browser::subscribe(&db, &creds, "phone", "http://127.0.0.1:9/b");
        for meta in list_subscription_metas(&db).unwrap() {
            let expected = if meta.device_id == "phone" { effective.clone() } else { Default::default() };
            assert_eq!(meta.preferences, expected);
        }
        assert_eq!(list_subscription_metas(&db).unwrap().len(), 3);
    }

    #[tokio::test]
    async fn every_subscription_gets_its_own_payload() {
        let creds = MemoryCreds::default();
        let db = push_db(&creds);
        for id in ["plain", "named", "quiet"] {
            device(&db, id);
        }
        let (base, received) = push_service(|_| ()).await;
        let plain = Browser::subscribe(&db, &creds, "plain", &format!("{base}/plain"));
        let named = Browser::subscribe(&db, &creds, "named", &format!("{base}/named"));
        Browser::subscribe(&db, &creds, "quiet", &format!("{base}/quiet"));
        let set = |id: &str, preferences| set_device_preferences(&db, id, preferences).unwrap().unwrap();
        set("named", WebPushPreferences { show_session_name: true, ..Default::default() });
        set("quiet", WebPushPreferences { completed: false, ..Default::default() });

        let results = deliver_web_push_to_all(&db, &creds, &notification(NotifyEventType::Completed)).await;
        assert_eq!(sent_ids(&results), 2, "{results:?}");
        let received = std::mem::take(&mut *received.lock().unwrap());
        assert!(!received.contains_key("/quiet"));
        let plain = plain.open(&received["/plain"]);
        let named = named.open(&received["/named"]);
        assert_eq!(plain["session_kind"], "acp");
        assert_eq!(plain["event_kind"], "completed");
        assert!(!plain.to_string().contains("登录改造"));
        assert_eq!(named["session_title"], "登录改造");
        for payload in [plain, named] {
            let text = payload.to_string();
            for hidden in ["secret-project", "rm -rf", "claude", "native-1"] {
                assert!(!text.contains(hidden), "{hidden} leaked into {text}");
            }
        }
    }

    #[tokio::test]
    async fn a_delivery_does_not_undo_what_changed_meanwhile() {
        let creds = MemoryCreds::default();
        let db = std::sync::Arc::new(push_db(&creds));
        for id in ["phone", "leaving"] {
            device(&db, id);
        }
        let chosen = WebPushPreferences {
            failure: false,
            muted_sessions: vec!["native-9".to_owned()],
            ..Default::default()
        };
        let (during, preferences) = (std::sync::Arc::clone(&db), chosen.clone());
        let (base, _) = push_service(move |path| {
            if path == "/phone" {
                set_device_preferences(&during, "phone", preferences.clone()).unwrap().unwrap();
            } else {
                remove_device_subscriptions(&during, &MemoryCreds::default(), "leaving", None).unwrap();
            }
        })
        .await;
        Browser::subscribe(&db, &creds, "phone", &format!("{base}/phone"));
        Browser::subscribe(&db, &creds, "leaving", &format!("{base}/leaving"));

        let results = deliver_web_push_to_all(&db, &creds, &notification(NotifyEventType::Failure)).await;
        assert_eq!(sent_ids(&results), 2, "{results:?}");
        let metas = list_subscription_metas(&db).unwrap();
        assert_eq!(metas.len(), 1, "the removed subscription stays removed");
        assert_eq!(metas[0].preferences, chosen);
        assert_eq!(metas[0].last_status.as_deref(), Some("ok"));

        let results = deliver_web_push_to_all(&db, &creds, &notification(NotifyEventType::Failure)).await;
        assert!(results.is_empty(), "the new preference applies: {results:?}");
    }

    #[tokio::test]
    async fn a_revoked_device_is_not_pushed_to() {
        let creds = MemoryCreds::default();
        let db = push_db(&creds);
        for id in ["kept", "revoked"] {
            device(&db, id);
        }
        let (base, received) = push_service(|_| ()).await;
        Browser::subscribe(&db, &creds, "kept", &format!("{base}/kept"));
        Browser::subscribe(&db, &creds, "revoked", &format!("{base}/revoked"));
        // Only the device record says so, as if removing the subscription had failed.
        crate::mobile_remote::storage::revoke_device(&db, "revoked", 2).unwrap();

        let results = deliver_web_push_to_all(&db, &creds, &notification(NotifyEventType::Approval)).await;
        assert_eq!(sent_ids(&results), 1, "{results:?}");
        assert!(!received.lock().unwrap().contains_key("/revoked"));
        let metas = list_subscription_metas(&db).unwrap();
        assert_eq!(metas.iter().map(|m| m.device_id.as_str()).collect::<Vec<_>>(), ["kept"]);
        let secrets = creds.0.lock().unwrap();
        assert_eq!(secrets.keys().filter(|key| key.starts_with("remote-ctrl-webpush-")).count(), 1);
    }
}
