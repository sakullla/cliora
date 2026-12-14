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
    pub error: Option<String>,
    pub sent_at: u64,
}

/// Send one strictly desensitized notification to one channel using a 5-second timeout.
pub async fn deliver_to_channel(
    client: &reqwest::Client,
    channel: &NotifyChannelRecord,
    credential: Option<&str>,
    notification: &DesensitizedNotification,
) -> Result<(), String> {
    if notification.has_unsafe_content() {
        return Err("通知载荷未通过脱敏安全检查，已中止发送".into());
    }

    let mut req = client.post(&channel.endpoint_url).timeout(HTTP_TIMEOUT);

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
            req.header("X-Title", header_title)
                .header("X-Priority", payload.priority.to_string())
                .header("X-Tags", payload.tags.join(","))
                .body(payload.message)
        }
        NotifyChannelKind::Bark => req.json(&notification.to_bark_payload()),
    };

    let response = req
        .send()
        .await
        .map_err(|err| format!("发送失败：{err}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("远端返回 HTTP {}", status.as_u16()));
    }
    Ok(())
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
        let res = deliver_to_channel(
            &client,
            &channel,
            secret.as_ref().map(|s| s.as_str()),
            notification,
        )
        .await;
        match res {
            Ok(()) => {
                let _ = record_notify_result(db, &channel.channel_id, "ok", None, sent_at);
                results.push(NotifyDeliveryResult {
                    channel_id: channel.channel_id,
                    ok: true,
                    error: None,
                    sent_at,
                });
            }
            Err(err) => {
                let _ = record_notify_result(db, &channel.channel_id, "failed", Some(&err), sent_at);
                results.push(NotifyDeliveryResult {
                    channel_id: channel.channel_id,
                    ok: false,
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
    );
    let client = reqwest::Client::builder()
        .timeout(HTTP_TIMEOUT)
        .build()
        .map_err(|err| format!("无法初始化 HTTP 客户端：{err}"))?;
    let sent_at = unix_now_secs();
    match deliver_to_channel(
        &client,
        &channel,
        secret.as_ref().map(|s| s.as_str()),
        &notification,
    )
    .await
    {
        Ok(()) => {
            let _ = record_notify_result(db, channel_id, "ok", None, sent_at);
            Ok(NotifyDeliveryResult {
                channel_id: channel_id.to_owned(),
                ok: true,
                error: None,
                sent_at,
            })
        }
        Err(err) => {
            let _ = record_notify_result(db, channel_id, "failed", Some(&err), sent_at);
            Ok(NotifyDeliveryResult {
                channel_id: channel_id.to_owned(),
                ok: false,
                error: Some(err),
                sent_at,
            })
        }
    }
}
