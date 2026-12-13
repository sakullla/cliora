//! Desensitized external offline notification schemas (R8, R10, ADR-5).
//!
//! External notifications sent via Webhook, ntfy, or Bark MUST NEVER carry code snippets,
//! diffs, terminal output, prompt bodies, environment variables, `approval_id`, or any
//! secret values or secret markers.

use serde::{Deserialize, Serialize};

/// Supported external offline notification channel types (R8).
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NotifyChannelKind {
    Webhook,
    Ntfy,
    Bark,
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

/// Strictly desensitized offline notification payload (R8, R10, ADR-5).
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
}

/// Formatted payload for `ntfy` HTTP POST / JSON publish.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct NtfyPayload {
    pub title: String,
    pub message: String,
    pub priority: u8,
    pub tags: Vec<String>,
}

/// Formatted payload for `Bark` push API JSON POST.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct BarkPayload {
    pub title: String,
    pub body: String,
    pub group: String,
    pub level: String,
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
        }
    }

    /// Returns `true` if any text field contains an unredacted Cliora prompt secret marker or newline.
    pub fn has_unsafe_content(&self) -> bool {
        let fields = [
            Some(self.host_id.as_str()),
            Some(self.host_name.as_str()),
            self.session_id.as_deref(),
            self.session_title.as_deref(),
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
        serde_json::json!({
            "schema": "cliora-remote-notify-v1",
            "event_type": self.event_type,
            "priority": self.event_type.default_priority_label(),
            "host_id": self.host_id,
            "host_name": self.host_name,
            "session_id": self.session_id,
            "session_title": self.session_title,
            "project_name": self.project_name,
            "tool_id": self.tool_id,
            "timestamp": self.timestamp,
            "summary": self.summary,
        })
    }

    /// Build an `ntfy`-compatible payload.
    pub fn to_ntfy_payload(&self) -> NtfyPayload {
        NtfyPayload {
            title: self.formatted_title(),
            message: self.formatted_body(),
            priority: self.event_type.ntfy_priority(),
            tags: vec![self.event_type.default_tag().to_owned()],
        }
    }

    /// Build a `Bark`-compatible push payload.
    pub fn to_bark_payload(&self) -> BarkPayload {
        BarkPayload {
            title: self.formatted_title(),
            body: self.formatted_body(),
            group: "Cliora".to_owned(),
            level: self.event_type.bark_level().to_owned(),
        }
    }
}
