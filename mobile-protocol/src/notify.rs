//! Desensitized external offline notification schemas (R8, R10, ADR-5).
//!
//! External notifications sent via Webhook, ntfy, or Bark MUST NEVER carry code snippets,
//! diffs, terminal output, prompt bodies, environment variables, `approval_id`, or any
//! secret values or secret markers.

use serde::{Deserialize, Serialize};

use crate::rpc::SessionKind;

/// Supported external offline notification channel types (R8).
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NotifyChannelKind {
    Webhook,
    Ntfy,
    Bark,
}

/// Strictly desensitized high-level event kind shown on lock-screen Web Push notifications (R7).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PushEventKind {
    Approval,
    Answer,
    Failure,
    Completed,
    #[default]
    Attention,
}

impl From<NotifyEventType> for PushEventKind {
    fn from(event_type: NotifyEventType) -> Self {
        match event_type {
            NotifyEventType::Approval => Self::Approval,
            NotifyEventType::Answer => Self::Answer,
            NotifyEventType::Failure => Self::Failure,
            NotifyEventType::Completed => Self::Completed,
            NotifyEventType::SecretDesktopOnly | NotifyEventType::Test => Self::Attention,
        }
    }
}

/// Closed-set event types eligible for external offline notifications (R8, ADR-5).
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NotifyEventType {
    Approval,
    Answer,
    SecretDesktopOnly,
    Completed,
    Failure,
    Test,
}

impl NotifyEventType {
    pub const fn default_priority_label(self) -> &'static str {
        match self {
            Self::SecretDesktopOnly | Self::Approval | Self::Answer => "high",
            Self::Failure => "urgent",
            Self::Completed | Self::Test => "default",
        }
    }

    pub const fn ntfy_priority(self) -> u8 {
        match self {
            Self::Failure => 5,
            Self::SecretDesktopOnly | Self::Approval | Self::Answer => 4,
            Self::Completed | Self::Test => 3,
        }
    }

    pub const fn bark_level(self) -> &'static str {
        match self {
            Self::Failure | Self::SecretDesktopOnly | Self::Approval | Self::Answer => {
                "timeSensitive"
            }
            Self::Completed | Self::Test => "active",
        }
    }

    pub const fn default_tag(self) -> &'static str {
        match self {
            Self::Approval => "shield",
            Self::Answer => "speech_balloon",
            Self::SecretDesktopOnly => "key",
            Self::Completed => "white_check_mark",
            Self::Failure => "x",
            Self::Test => "bell",
        }
    }
}

const MAX_SHORT_FIELD_CHARS: usize = 80;
const MAX_SUMMARY_CHARS: usize = 160;
const SECRET_MARKER_PREFIX: &str = "{{cliora-secret:";

/// Strip newlines/control characters, redact any accidental `{{cliora-secret:...}}` references,
/// and clamp string length to prevent code/diff/terminal leakage into external notifications.
pub fn sanitize_notification_text(raw: &str, max_chars: usize) -> String {
    let mut cleaned = String::with_capacity(raw.len().min(max_chars));
    let mut rest = raw;

    while let Some(start) = rest.find(SECRET_MARKER_PREFIX) {
        append_sanitized_segment(&mut cleaned, &rest[..start], max_chars);
        if cleaned.chars().count() >= max_chars {
            break;
        }
        let after_prefix = &rest[start + SECRET_MARKER_PREFIX.len()..];
        if let Some(end) = after_prefix.find("}}") {
            append_sanitized_segment(&mut cleaned, "[redacted]", max_chars);
            rest = &after_prefix[end + 2..];
        } else {
            append_sanitized_segment(&mut cleaned, "[redacted]", max_chars);
            rest = "";
            break;
        }
    }

    if !rest.is_empty() && cleaned.chars().count() < max_chars {
        append_sanitized_segment(&mut cleaned, rest, max_chars);
    }

    cleaned.trim().to_owned()
}

fn append_sanitized_segment(out: &mut String, segment: &str, max_chars: usize) {
    let mut count = out.chars().count();
    let mut prev_space = out.ends_with(' ');
    for ch in segment.chars() {
        if count >= max_chars {
            break;
        }
        if ch.is_control() || ch == '\n' || ch == '\r' || ch == '\t' {
            if !prev_space && count > 0 {
                out.push(' ');
                count += 1;
                prev_space = true;
            }
            continue;
        }
        if ch.is_whitespace() {
            if !prev_space {
                out.push(' ');
                count += 1;
                prev_space = true;
            }
            continue;
        }
        out.push(ch);
        count += 1;
        prev_space = false;
    }
}

/// Strictly desensitized offline notification payload (R8, R9, R10, ADR-5).
///
/// Structurally excludes code snippets, diffs, terminal output, prompt bodies,
/// environment variables, `approval_id`, and any secret values.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct DesensitizedNotification {
    pub event_type: NotifyEventType,
    pub host_id: String,
    pub host_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_id: Option<String>,
    pub timestamp: u64,
    pub summary: String,
    /// Optional strictly desensitized companion deep-link (`?hostId=...&sessionId=...`) (R9).
    /// NEVER carries pairing tickets (`#pair=`), credentials, or secret values.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub click_url: Option<String>,
    /// Whether `session_id` is a conversation or a terminal, so a tap opens the right screen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_kind: Option<SessionKind>,
    /// The session's own name, sanitized. Unlike `session_title` it never falls back to the
    /// project. Only a Web Push subscription that asked for it receives it.
    #[serde(skip)]
    pub session_name: Option<String>,
    /// The agent's own session id, matched against muted sessions. Never leaves the host.
    #[serde(skip)]
    pub native_session_id: Option<String>,
}

/// Formatted payload for `ntfy` HTTP POST / JSON publish.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct NtfyPayload {
    pub title: String,
    pub message: String,
    pub priority: u8,
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub click: Option<String>,
}

/// Formatted payload for `Bark` push API JSON POST.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct BarkPayload {
    pub title: String,
    pub body: String,
    pub group: String,
    pub level: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

/// Strictly desensitized payload encrypted via RFC 8291 (`aes128gcm`) and sent to browser
/// PushManager endpoints over self-hosted VAPID Web Push (R7, R9).
///
/// Consumed by `mobile-app/public/sw.js` to display a desensitized OS notification
/// (`host_name` + `event_kind`) and deep-link straight into the target session's Layer-1
/// approval dock when tapped (never carries code, commands, or Prompt Secrets, and never
/// exposes lock-screen allow/deny actions).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct WebPushPayload {
    pub schema: String,
    pub event_type: NotifyEventType,
    #[serde(default)]
    pub event_kind: PushEventKind,
    pub host_id: String,
    pub host_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// `acp` or `pty`. Absent without a session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_kind: Option<SessionKind>,
    /// The sanitized session name, only for a subscription that asked for it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_title: Option<String>,
    pub title: String,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub click_url: Option<String>,
    pub timestamp: u64,
}

/// Build a strictly desensitized companion deep-link URL containing ONLY `hostId` and optional
/// `sessionId` query parameters (R9). Strips any fragment (e.g. `#pair=`) and rejects non-HTTP(S)
/// origins or control characters.
pub fn build_desensitized_deep_link(
    entry_url: &str,
    host_id: &str,
    session_id: Option<&str>,
) -> Option<String> {
    let trimmed = entry_url.trim();
    if trimmed.is_empty()
        || trimmed.chars().any(|ch| ch.is_control() || ch.is_whitespace())
        || trimmed.contains(SECRET_MARKER_PREFIX)
    {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://")) {
        return None;
    }
    // Strip any fragment (never carry `#pair=` or other fragments) and any existing query.
    let base = trimmed
        .split('#')
        .next()
        .unwrap_or(trimmed)
        .split('?')
        .next()
        .unwrap_or(trimmed)
        .trim_end_matches('/');
    // Must still have a host part after scheme://
    let after_scheme = base.split("://").nth(1)?;
    if after_scheme.is_empty() || after_scheme.starts_with('/') {
        return None;
    }

    let safe_host = sanitize_notification_text(host_id, 64);
    if safe_host.is_empty() {
        return None;
    }

    let mut out = format!("{base}/?hostId={}", percent_encode_query_value(&safe_host));
    if let Some(sid) = session_id
        .map(|s| sanitize_notification_text(s, 96))
        .filter(|s| !s.is_empty())
    {
        out.push_str("&sessionId=");
        out.push_str(&percent_encode_query_value(&sid));
    }
    Some(out)
}

fn percent_encode_query_value(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            use std::fmt::Write as _;
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

impl DesensitizedNotification {
    /// Construct a sanitized notification, clamping lengths, stripping newlines/control chars,
    /// and redacting any `{{cliora-secret:...}}` references.
    #[allow(clippy::too_many_arguments)]
    pub fn new_sanitized(
        event_type: NotifyEventType,
        host_id: impl Into<String>,
        host_name: &str,
        session_id: Option<String>,
        session_title: Option<&str>,
        project_name: Option<&str>,
        tool_id: Option<&str>,
        timestamp: u64,
        summary: &str,
    ) -> Self {
        let host_name = sanitize_notification_text(host_name, MAX_SHORT_FIELD_CHARS);
        let session_title = session_title
            .map(|s| sanitize_notification_text(s, MAX_SHORT_FIELD_CHARS))
            .filter(|s| !s.is_empty());
        let project_name = project_name
            .map(|s| sanitize_notification_text(s, MAX_SHORT_FIELD_CHARS))
            .filter(|s| !s.is_empty());
        let tool_id = tool_id
            .map(|s| sanitize_notification_text(s, 48))
            .filter(|s| !s.is_empty());
        let summary = sanitize_notification_text(summary, MAX_SUMMARY_CHARS);

        Self {
            event_type,
            host_id: sanitize_notification_text(&host_id.into(), 64),
            host_name,
            session_id: session_id
                .map(|s| sanitize_notification_text(&s, 96))
                .filter(|s| !s.is_empty()),
            session_title,
            project_name,
            tool_id,
            timestamp,
            summary,
            click_url: None,
            session_kind: None,
            session_name: None,
            native_session_id: None,
        }
    }

    /// Say what `session_id` refers to. Call before `with_companion_entry_url`, whose link opens a
    /// terminal only when it is known to be one.
    pub fn with_session_kind(mut self, kind: SessionKind) -> Self {
        self.session_kind = (self.session_id.is_some() && kind != SessionKind::SecretPrompt)
            .then_some(kind);
        self
    }

    /// Attach what a Web Push subscription's preferences need: the session's own name and the
    /// agent's session id.
    pub fn with_session_identity(mut self, name: Option<&str>, native_id: Option<String>) -> Self {
        self.session_name = name
            .map(|text| sanitize_notification_text(text, MAX_SHORT_FIELD_CHARS))
            .filter(|text| !text.is_empty());
        self.native_session_id = native_id;
        self
    }

    /// Attach a strictly desensitized companion deep-link (`?hostId=...&sessionId=...`, plus
    /// `&sessionKind=pty` for a terminal) when a valid companion entry URL is configured (R9).
    pub fn with_companion_entry_url(mut self, entry_url: Option<&str>) -> Self {
        self.click_url = entry_url.and_then(|url| {
            let mut link =
                build_desensitized_deep_link(url, &self.host_id, self.session_id.as_deref())?;
            if self.session_kind == Some(SessionKind::Pty) {
                link.push_str("&sessionKind=pty");
            }
            Some(link)
        });
        self
    }

    /// Returns `true` if any text field contains an unredacted Cliora prompt secret marker,
    /// pairing fragment, or newline.
    pub fn has_unsafe_content(&self) -> bool {
        if let Some(url) = self.click_url.as_deref() {
            if url.contains("#pair=")
                || url.contains(SECRET_MARKER_PREFIX)
                || url.contains('\n')
                || url.contains('\r')
            {
                return true;
            }
        }
        let fields = [
            Some(self.host_id.as_str()),
            Some(self.host_name.as_str()),
            self.session_id.as_deref(),
            self.session_title.as_deref(),
            self.session_name.as_deref(),
            self.project_name.as_deref(),
            self.tool_id.as_deref(),
            Some(self.summary.as_str()),
        ];
        fields.into_iter().flatten().any(|text| {
            text.contains(SECRET_MARKER_PREFIX) || text.contains('\n') || text.contains('\r')
        })
    }

    fn formatted_title(&self) -> String {
        let label = match self.event_type {
            NotifyEventType::Approval => "Approval Needed",
            NotifyEventType::Answer => "Input Needed",
            NotifyEventType::SecretDesktopOnly => "Desktop Secret Approval",
            NotifyEventType::Completed => "Task Completed",
            NotifyEventType::Failure => "Session Failed",
            NotifyEventType::Test => "Cliora Remote Test",
        };
        if self.host_name.is_empty() {
            format!("Cliora: {label}")
        } else {
            format!("Cliora ({}) · {label}", self.host_name)
        }
    }

    fn formatted_body(&self) -> String {
        let mut parts = Vec::new();
        if let Some(project) = &self.project_name {
            parts.push(project.as_str());
        }
        if let Some(title) = &self.session_title {
            parts.push(title.as_str());
        }
        if !self.summary.is_empty() {
            parts.push(self.summary.as_str());
        }
        if parts.is_empty() {
            "Attention required in Cliora".to_owned()
        } else {
            parts.join(" · ")
        }
    }

    /// Build the generic JSON webhook body.
    pub fn to_webhook_json(&self) -> serde_json::Value {
        let mut obj = serde_json::json!({
            "schema": "cliora-remote-notify-v2",
            "event_type": self.event_type,
            "event_kind": PushEventKind::from(self.event_type),
            "priority": self.event_type.default_priority_label(),
            "host_id": self.host_id,
            "host_name": self.host_name,
            "session_id": self.session_id,
            "session_title": self.session_title,
            "project_name": self.project_name,
            "tool_id": self.tool_id,
            "timestamp": self.timestamp,
            "summary": self.summary,
        });
        if let Some(url) = &self.click_url {
            if let Some(map) = obj.as_object_mut() {
                map.insert("click_url".to_owned(), serde_json::Value::String(url.clone()));
            }
        }
        obj
    }

    /// Build an `ntfy`-compatible payload.
    pub fn to_ntfy_payload(&self) -> NtfyPayload {
        NtfyPayload {
            title: self.formatted_title(),
            message: self.formatted_body(),
            priority: self.event_type.ntfy_priority(),
            tags: vec![self.event_type.default_tag().to_owned()],
            click: self.click_url.clone(),
        }
    }

    /// Build a `Bark`-compatible push payload.
    pub fn to_bark_payload(&self) -> BarkPayload {
        BarkPayload {
            title: self.formatted_title(),
            body: self.formatted_body(),
            group: "Cliora".to_owned(),
            level: self.event_type.bark_level().to_owned(),
            url: self.click_url.clone(),
        }
    }

    /// Build a strictly desensitized Web Push payload for RFC 8291 encryption (R7, R9).
    /// It carries the host, the kind of event and where a tap leads. The session name joins only
    /// with `show_session_name`; the project and the summary never do.
    pub fn to_web_push_payload(&self, show_session_name: bool) -> WebPushPayload {
        let session_name = self.session_name.clone().filter(|_| show_session_name);
        WebPushPayload {
            schema: "cliora-webpush-v2".to_owned(),
            event_type: self.event_type,
            event_kind: PushEventKind::from(self.event_type),
            host_id: self.host_id.clone(),
            host_name: self.host_name.clone(),
            session_id: self.session_id.clone(),
            session_kind: self.session_kind,
            title: self.formatted_title(),
            body: session_name
                .clone()
                .unwrap_or_else(|| "Attention required in Cliora".to_owned()),
            session_title: session_name,
            click_url: self.click_url.clone(),
            timestamp: self.timestamp,
        }
    }
}
