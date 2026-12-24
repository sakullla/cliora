//! Desensitized external offline notification dispatcher for Webhook, ntfy, and Bark (R8, R10, ADR-5).
//!
//! Guarantees:
//! - Payloads are constructed exclusively via `DesensitizedNotification::new_sanitized` and verified
//!   free of code snippets, diffs, terminal output, prompt bodies, `approval_id`, and secret markers.
//! - Built-in 15-second per-`(session_id, event_type)` throttle prevents notification storms.
//! - Strict 5-second HTTP timeout and asynchronous dispatch ensure failures NEVER block sessions.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use mobile_protocol::{DesensitizedNotification, NotifyChannelKind, NotifyEventType};

use crate::credentials::CredentialStore;
use crate::database::Database;
use crate::mobile_remote::storage::{
    list_notify_channels, load_notify_channel_credential, record_notify_result, unix_now_secs,
    NotifyChannelRecord,
};

pub const DEFAULT_THROTTLE_WINDOW: Duration = Duration::from_secs(15);
pub const HTTP_TIMEOUT: Duration = Duration::from_secs(5);

/// Per-`(session_id, event_type)` dedup/throttle gate to avoid notification floods (R8, ADR-5).
pub struct NotificationThrottle {
    window: Duration,
    last_sent: Mutex<HashMap<(String, NotifyEventType), Instant>>,
}

impl Default for NotificationThrottle {
    fn default() -> Self {
        Self::new(DEFAULT_THROTTLE_WINDOW)
    }
}

impl NotificationThrottle {
    pub fn new(window: Duration) -> Self {
        Self {
            window,
            last_sent: Mutex::new(HashMap::new()),
        }
    }

    /// Returns `true` if the event should be sent now, or `false` if suppressed by the throttle window.
    pub fn allow(&self, session_key: &str, event_type: NotifyEventType, now: Instant) -> bool {
        if event_type == NotifyEventType::Test {
            return true;
        }
        let Ok(mut map) = self.last_sent.lock() else {
            return true;
        };
        let key = (session_key.to_owned(), event_type);
        if let Some(prev) = map.get(&key) {
            if now.saturating_duration_since(*prev) < self.window {
                return false;
            }
        }
        map.insert(key, now);
        // Bound map growth.
        if map.len() > 256 {
            let cutoff = self.window * 2;
            map.retain(|_, ts| now.saturating_duration_since(*ts) < cutoff);
        }
        true
    }
}

/// Outcome of sending one notification to one configured external channel.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotifyDeliveryResult {
    pub channel_id: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_code: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub sent_at: u64,
}

/// Redact credentials, path tokens (e.g. Bark device key / webhook token), and query secrets from
/// a notification endpoint URL before surfacing it in any error message or persistence record.
pub(crate) fn redact_url_for_error(raw_url: &str) -> String {
    let Ok(parsed) = url::Url::parse(raw_url.trim()) else {
        return "<invalid-url>".to_owned();
    };
    let scheme = parsed.scheme();
    if !matches!(scheme, "http" | "https") {
        return "<unsupported-scheme>".to_owned();
    }
    let Some(host) = parsed.host_str() else {
        return "<invalid-url>".to_owned();
    };
    let host_port = match parsed.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    };
    let has_path = !parsed.path().is_empty() && parsed.path() != "/";
    let has_query = parsed.query().is_some();
    match (has_path, has_query) {
        (true, true) => format!("{scheme}://{host_port}/<redacted>?<redacted>"),
        (true, false) => format!("{scheme}://{host_port}/<redacted>"),
        (false, true) => format!("{scheme}://{host_port}?<redacted>"),
        (false, false) => format!("{scheme}://{host_port}"),
    }
}

/// Classify a `reqwest::Error` into a human-readable message without ever embedding the raw URL
/// or credential query/path segments.
pub(crate) fn classify_reqwest_error(err: &reqwest::Error, endpoint_url: &str) -> String {
    let safe_target = redact_url_for_error(endpoint_url);
    if err.is_timeout() {
        return format!("请求超时（5 秒内未响应）：{safe_target}");
    }
    if err.is_builder() {
        return format!("通知地址格式无效：{safe_target}");
    }
    if err.is_redirect() {
        return format!("重定向次数过多：{safe_target}");
    }
    // Inspect lowercase error chain text only to distinguish TLS / DNS / connect refused without
    // echoing the raw error string back to callers.
    let mut chain = String::new();
    let mut source: Option<&(dyn std::error::Error + 'static)> = std::error::Error::source(err);
    while let Some(inner) = source {
        chain.push_str(&inner.to_string().to_ascii_lowercase());
        chain.push(' ');
        source = inner.source();
    }
    if chain.contains("certificate") || chain.contains("tls") || chain.contains("ssl") || chain.contains("handshake") {
        return format!("TLS 证书校验失败：{safe_target}");
    }
    if chain.contains("dns") || chain.contains("failed to lookup") || chain.contains("resolve") || chain.contains("nodename nor servname") {
        return format!("域名解析失败，请检查通知地址或网络：{safe_target}");
    }
    if err.is_connect() || chain.contains("connection refused") || chain.contains("connect") {
        return format!("无法连接到通知服务器（地址不可达或连接被拒）：{safe_target}");
    }
    format!("通知网络请求失败：{safe_target}")
}

/// Classify a non-2xx HTTP status code into an actionable, URL-redacted message.
pub(crate) fn classify_http_status(status: reqwest::StatusCode, endpoint_url: &str) -> String {
    let code = status.as_u16();
    let safe_target = redact_url_for_error(endpoint_url);
    match code {
        401 | 403 => format!("鉴权失败（HTTP {code}），请检查通知密钥或凭据：{safe_target}"),
        404 => format!("通知接口路径不存在（HTTP 404），请检查地址：{safe_target}"),
        429 => format!("触发远端限流（HTTP 429），请稍后重试：{safe_target}"),
        400..=499 => format!("通知请求被远端拒绝（HTTP {code}）：{safe_target}"),
        500..=599 => format!("通知服务端内部异常（HTTP {code}）：{safe_target}"),
        _ => format!("远端返回 HTTP {code}：{safe_target}"),
    }
}

/// Send one strictly desensitized notification to one channel using a 5-second timeout.
pub async fn deliver_to_channel(
    client: &reqwest::Client,
    channel: &NotifyChannelRecord,
    credential: Option<&str>,
    notification: &DesensitizedNotification,
) -> Result<(), String> {
    deliver_to_channel_with_status(client, channel, credential, notification)
        .await
        .map(|_| ())
        .map_err(|(_, err)| err)
}

/// Same as [`deliver_to_channel`], additionally returning the HTTP status code when the remote
/// endpoint responded.
async fn deliver_to_channel_with_status(
    client: &reqwest::Client,
    channel: &NotifyChannelRecord,
    credential: Option<&str>,
    notification: &DesensitizedNotification,
) -> Result<u16, (Option<u16>, String)> {
    if notification.has_unsafe_content() {
        return Err((None, "通知载荷未通过脱敏安全检查，已中止发送".into()));
    }

    let endpoint = channel.endpoint_url.trim();
    match url::Url::parse(endpoint) {
        Ok(parsed) if matches!(parsed.scheme(), "http" | "https") && parsed.host_str().is_some() => {}
        _ => {
            return Err((
                None,
                format!(
                    "通知地址格式无效（仅支持 http/https）：{}",
                    redact_url_for_error(endpoint)
                ),
            ));
        }
    }

    let mut req = client.post(endpoint).timeout(HTTP_TIMEOUT);

    if let Some(secret) = credential.map(str::trim).filter(|s| !s.is_empty()) {
        if secret.contains(':') && !secret.to_ascii_lowercase().starts_with("bearer ") {
            // Allow `Header-Name: value` custom auth header syntax if supplied.
            if let Some((name, val)) = secret.split_once(':') {
                let name = name.trim();
                let val = val.trim();
                if !name.is_empty() && !val.is_empty() {
                    req = req.header(name, val);
                }
            }
        } else if secret.to_ascii_lowercase().starts_with("bearer ")
            || secret.to_ascii_lowercase().starts_with("basic ")
        {
            req = req.header(reqwest::header::AUTHORIZATION, secret);
        } else {
            req = req.header(reqwest::header::AUTHORIZATION, format!("Bearer {secret}"));
        }
    }

    let req = match channel.kind {
        NotifyChannelKind::Webhook => req.json(&notification.to_webhook_json()),
        NotifyChannelKind::Ntfy => {
            use base64::Engine as _;
            let payload = notification.to_ntfy_payload();
            // reqwest 0.13 / http 1.x strictly requires visible ASCII in header values;
            // encode non-ASCII titles (e.g., `·` or CJK host names) using RFC 2047 UTF-8 Base64,
            // which ntfy decodes natively.
            let header_title = if payload.title.is_ascii() {
                payload.title
            } else {
                format!(
                    "=?UTF-8?B?{}?=",
                    base64::engine::general_purpose::STANDARD.encode(payload.title.as_bytes())
                )
            };
            let mut ntfy_req = req
                .header("X-Title", header_title)
                .header("X-Priority", payload.priority.to_string())
                .header("X-Tags", payload.tags.join(","));
            if let Some(click) = payload.click.as_deref().filter(|s| s.is_ascii()) {
                ntfy_req = ntfy_req.header("X-Click", click);
            }
            ntfy_req.body(payload.message)
        }
        NotifyChannelKind::Bark => req.json(&notification.to_bark_payload()),
    };

    let response = req
        .send()
        .await
        .map_err(|err| (None, classify_reqwest_error(&err, endpoint)))?;
    let status = response.status();
    let code = status.as_u16();
    if !status.is_success() {
        return Err((Some(code), classify_http_status(status, endpoint)));
    }
    Ok(code)
}

/// Dispatch a desensitized notification across all enabled matching channels without ever blocking caller.
pub fn dispatch_offline_nonblocking(
    db: Arc<Database>,
    creds: Arc<dyn CredentialStore + Send + Sync>,
    throttle: Arc<NotificationThrottle>,
    notification: DesensitizedNotification,
) {
    let session_key = notification
        .session_id
        .as_deref()
        .unwrap_or("global")
        .to_owned();
    if !throttle.allow(&session_key, notification.event_type, Instant::now()) {
        return;
    }

    tokio::spawn(async move {
        let _ = dispatch_to_matching_channels(&db, creds.as_ref(), &notification).await;
        let _ = crate::mobile_remote::webpush::deliver_web_push_to_all(
            &db,
            creds.as_ref(),
            &notification,
        )
        .await;
    });
}

/// Synchronously await delivery to all matching enabled channels (used by background task & tests).
pub async fn dispatch_to_matching_channels(
    db: &Database,
    creds: &(dyn CredentialStore + Sync),
    notification: &DesensitizedNotification,
) -> Vec<NotifyDeliveryResult> {
    let channels = match list_notify_channels(db) {
        Ok(list) => list,
        Err(_) => return Vec::new(),
    };
    let client = match reqwest::Client::builder().timeout(HTTP_TIMEOUT).build() {
        Ok(c) => c,
        Err(_) => return Vec::new(),
    };
    let mut results = Vec::new();
    for channel in channels {
        if !channel.enabled {
            continue;
        }
        if notification.event_type != NotifyEventType::Test
            && !channel.events.contains(&notification.event_type)
        {
            continue;
        }
        let secret = load_notify_channel_credential(db, creds, &channel.channel_id)
            .ok()
            .flatten();
        let sent_at = unix_now_secs();
        let res = deliver_to_channel_with_status(
            &client,
            &channel,
            secret.as_ref().map(|s| s.as_str()),
            notification,
        )
        .await;
        match res {
            Ok(code) => {
                let _ = record_notify_result(db, &channel.channel_id, "ok", None, sent_at);
                results.push(NotifyDeliveryResult {
                    channel_id: channel.channel_id,
                    ok: true,
                    status_code: Some(code),
                    error: None,
                    sent_at,
                });
            }
            Err((status_code, err)) => {
                let _ = record_notify_result(db, &channel.channel_id, "failed", Some(&err), sent_at);
                results.push(NotifyDeliveryResult {
                    channel_id: channel.channel_id,
                    ok: false,
                    status_code,
                    error: Some(err),
                    sent_at,
                });
            }
        }
    }
    results
}

/// Send an explicit test notification to one specific channel and record its delivery receipt.
pub async fn send_test_channel(
    db: &Database,
    creds: &(dyn CredentialStore + Sync),
    channel_id: &str,
    host_id: &str,
    host_name: &str,
) -> Result<NotifyDeliveryResult, String> {
    let Some((channel, _)) = crate::mobile_remote::storage::get_notify_channel(db, channel_id)? else {
        return Err("通知通道不存在".into());
    };
    let secret = load_notify_channel_credential(db, creds, channel_id)?;
    let cfg = crate::mobile_remote::storage::load_config(db).unwrap_or_default();
    let entry_url = (!cfg.companion_entry_url.trim().is_empty())
        .then_some(cfg.companion_entry_url.as_str());
    let notification = DesensitizedNotification::new_sanitized(
        NotifyEventType::Test,
        host_id,
        host_name,
        None,
        Some("Cliora Settings Test"),
        None,
        None,
        unix_now_secs(),
        "Cliora desktop remote control test notification",
    )
    .with_companion_entry_url(entry_url);
    let client = reqwest::Client::builder()
        .timeout(HTTP_TIMEOUT)
        .build()
        .map_err(|err| format!("无法初始化 HTTP 客户端：{err}"))?;
    let sent_at = unix_now_secs();
    match deliver_to_channel_with_status(
        &client,
        &channel,
        secret.as_ref().map(|s| s.as_str()),
        &notification,
    )
    .await
    {
        Ok(code) => {
            let _ = record_notify_result(db, channel_id, "ok", None, sent_at);
            Ok(NotifyDeliveryResult {
                channel_id: channel_id.to_owned(),
                ok: true,
                status_code: Some(code),
                error: None,
                sent_at,
            })
        }
        Err((status_code, err)) => {
            let _ = record_notify_result(db, channel_id, "failed", Some(&err), sent_at);
            Ok(NotifyDeliveryResult {
                channel_id: channel_id.to_owned(),
                ok: false,
                status_code,
                error: Some(err),
                sent_at,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_bark_keys_webhook_tokens_userinfo_and_queries() {
        assert_eq!(
            redact_url_for_error("https://api.day.app/MySuperSecretBarkKey999"),
            "https://api.day.app/<redacted>"
        );
        assert_eq!(
            redact_url_for_error("https://user:s3cr3t@ntfy.sh/private-topic?auth=tok123"),
            "https://ntfy.sh/<redacted>?<redacted>"
        );
        assert_eq!(
            redact_url_for_error("http://127.0.0.1:8080/hooks/abc/secret-token"),
            "http://127.0.0.1:8080/<redacted>"
        );
        assert_eq!(
            redact_url_for_error("https://hooks.example.com"),
            "https://hooks.example.com"
        );
        assert_eq!(redact_url_for_error("not-a-url-secret"), "<invalid-url>");
    }

    #[test]
    fn classifies_http_status_without_leaking_secrets() {
        let bark_url = "https://api.day.app/BarkSecretKeyXYZ";
        let err_401 = classify_http_status(reqwest::StatusCode::UNAUTHORIZED, bark_url);
        assert!(err_401.contains("鉴权失败"));
        assert!(err_401.contains("401"));
        assert!(!err_401.contains("BarkSecretKeyXYZ"));
        assert!(err_401.contains("https://api.day.app/<redacted>"));

        let err_404 = classify_http_status(reqwest::StatusCode::NOT_FOUND, bark_url);
        assert!(err_404.contains("404"));
        assert!(!err_404.contains("BarkSecretKeyXYZ"));

        let err_500 = classify_http_status(reqwest::StatusCode::INTERNAL_SERVER_ERROR, bark_url);
        assert!(err_500.contains("500"));
        assert!(!err_500.contains("BarkSecretKeyXYZ"));
    }

    #[tokio::test]
    async fn deliver_to_channel_connect_failure_never_leaks_bark_key() {
        // Bind then immediately drop a local port so connect fails deterministically with ECONNREFUSED.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_port = listener.local_addr().unwrap().port();
        drop(listener);

        let secret_key = "SUPER_SECRET_BARK_KEY_DO_NOT_LEAK";
        let channel = NotifyChannelRecord {
            channel_id: "ch-1".to_owned(),
            kind: NotifyChannelKind::Bark,
            name: "Bark".to_owned(),
            endpoint_url: format!("http://127.0.0.1:{closed_port}/{secret_key}?token=TOPSECRET"),
            has_credential: false,
            enabled: true,
            events: vec![NotifyEventType::Approval],
            last_status: None,
            last_error: None,
            last_sent_at: None,
            created_at: 0,
        };
        let notification = DesensitizedNotification::new_sanitized(
            NotifyEventType::Test,
            "host-1",
            "Mac",
            None,
            Some("Test"),
            None,
            None,
            100,
            "Test notification",
        );
        let client = reqwest::Client::builder().timeout(HTTP_TIMEOUT).build().unwrap();
        let err = deliver_to_channel(&client, &channel, None, &notification)
            .await
            .expect_err("closed port must fail");
        assert!(
            !err.contains(secret_key),
            "error leaked Bark key: {err}"
        );
        assert!(
            !err.contains("TOPSECRET"),
            "error leaked query token: {err}"
        );
        assert!(err.contains("<redacted>"), "error should show redacted URL: {err}");
    }
}
