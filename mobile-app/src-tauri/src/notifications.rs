//! Desensitized local OS notification dispatch hook for the mobile companion (R8, R10).
//!
//! All notification titles and bodies pass through `mobile_protocol::sanitize_notification_text`
//! so lock-screen alerts never display raw source code, diffs, prompts, or secret values.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use mobile_protocol::{
    sanitize_notification_text, AttentionItem, AttentionKind, RemoteEvent,
    SecretApprovalReadonlyNotice,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use tauri_plugin_notification::NotificationExt;

use crate::storage::unix_now_secs;

/// Event name emitted to the mobile WebView whenever a local notification is dispatched.
pub const LOCAL_NOTIFICATION_EVENT: &str = "cliora-mobile:local-notification";

/// Strictly desensitized payload passed to the native OS notification hook and WebView toast listener.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalNotificationPayload {
    pub id: String,
    pub host_id: String,
    pub host_name: String,
    pub kind: String,
    pub title: String,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub timestamp: u64,
}

/// Pluggable local notification sink (native Tauri plugin in production, recorder in tests).
pub trait LocalNotificationDispatcher: Send + Sync {
    /// Dispatch a desensitized local notification. Returns `true` when delivered or queued.
    fn dispatch(&self, payload: LocalNotificationPayload) -> bool;
}

/// No-op dispatcher used when local notifications are disabled.
#[derive(Default)]
pub struct NoopNotificationDispatcher;

impl LocalNotificationDispatcher for NoopNotificationDispatcher {
    fn dispatch(&self, _payload: LocalNotificationPayload) -> bool {
        false
    }
}

/// Thread-safe recording dispatcher for unit and live integration tests.
#[derive(Default)]
pub struct RecordingNotificationDispatcher {
    recorded: Mutex<Vec<LocalNotificationPayload>>,
}

impl RecordingNotificationDispatcher {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn take_all(&self) -> Vec<LocalNotificationPayload> {
        self.recorded
            .lock()
            .map(|mut list| std::mem::take(&mut *list))
            .unwrap_or_default()
    }

    pub fn snapshot(&self) -> Vec<LocalNotificationPayload> {
        self.recorded
            .lock()
            .map(|list| list.clone())
            .unwrap_or_default()
    }
}

impl LocalNotificationDispatcher for RecordingNotificationDispatcher {
    fn dispatch(&self, payload: LocalNotificationPayload) -> bool {
        if let Ok(mut list) = self.recorded.lock() {
            list.push(payload);
            true
        } else {
            false
        }
    }
}

/// Production Tauri 2 Mobile dispatcher invoking `tauri-plugin-notification` + WebView event fallback.
pub struct TauriNotificationDispatcher {
    app: AppHandle,
}

impl TauriNotificationDispatcher {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl LocalNotificationDispatcher for TauriNotificationDispatcher {
    fn dispatch(&self, payload: LocalNotificationPayload) -> bool {
        // Always emit to WebView for in-app banner / badge visibility.
        let _ = self.app.emit(LOCAL_NOTIFICATION_EVENT, &payload);

        // Best-effort native OS notification via `tauri-plugin-notification` (never blocks).
        self.app
            .notification()
            .builder()
            .title(&payload.title)
            .body(&payload.body)
            .show()
            .is_ok()
    }
}

/// Deduplicating, desensitizing notification router sitting between live E2EE events and the OS hook.
pub struct NotificationRouter {
    dispatcher: Arc<dyn LocalNotificationDispatcher>,
    seen: Mutex<HashMap<String, u64>>,
}

impl NotificationRouter {
    pub fn new(dispatcher: Arc<dyn LocalNotificationDispatcher>) -> Self {
        Self {
            dispatcher,
            seen: Mutex::new(HashMap::new()),
        }
    }

    /// Inspect a live `RemoteEvent` and dispatch desensitized local notifications for urgent items.
    pub fn handle_remote_event(&self, host_id: &str, host_name: &str, event: &RemoteEvent) {
        match event {
            RemoteEvent::SecretPendingReadonly(notice) => {
                self.dispatch_secret_notice(host_id, host_name, notice);
            }
            RemoteEvent::AttentionUpdated { items, .. } => {
                for item in items {
                    self.dispatch_attention_item(host_id, host_name, item);
                }
            }
            RemoteEvent::PtyExit {
                session_id,
                exit_code: Some(code),
                ..
            } if *code != 0 => {
                let dedup_key = format!("{host_id}:pty_exit:{session_id}");
                let now = unix_now_secs();
                if self.should_dispatch(&dedup_key, now) {
                    let safe_host = sanitize_notification_text(host_name, 48);
                    self.dispatcher.dispatch(LocalNotificationPayload {
                        id: dedup_key,
                        host_id: host_id.to_owned(),
                        host_name: safe_host.clone(),
                        kind: "failure".to_owned(),
                        title: format!("{safe_host} · Terminal exited ({code})"),
                        body: format!(
                            "Session {} exited with code {code}",
                            sanitize_notification_text(session_id, 32)
                        ),
                        session_id: Some(session_id.clone()),
                        timestamp: now,
                    });
                }
            }
            _ => {}
        }
    }

    /// Explicitly trigger a sanitized local notification from a frontend command.
    pub fn dispatch_manual(
        &self,
        host_id: &str,
        host_name: &str,
        kind: &str,
        title: &str,
        body: &str,
        session_id: Option<String>,
    ) -> bool {
        let now = unix_now_secs();
        let safe_host = sanitize_notification_text(host_name, 48);
        let safe_title = sanitize_notification_text(title, 80);
        let safe_body = sanitize_notification_text(body, 140);
        let safe_kind = sanitize_notification_text(kind, 32);
        self.dispatcher.dispatch(LocalNotificationPayload {
            id: format!("manual:{host_id}:{now}"),
            host_id: host_id.to_owned(),
            host_name: safe_host,
            kind: if safe_kind.is_empty() {
                "info".to_owned()
            } else {
                safe_kind
            },
            title: safe_title,
            body: safe_body,
            session_id,
            timestamp: now,
        })
    }

    fn dispatch_secret_notice(
        &self,
        host_id: &str,
        host_name: &str,
        notice: &SecretApprovalReadonlyNotice,
    ) {
        let aliases_joined = notice
            .aliases
            .iter()
            .map(|a| sanitize_notification_text(a, 32))
            .filter(|a| !a.is_empty())
            .collect::<Vec<_>>()
            .join(", ");
        let dedup_key = format!("{host_id}:secret:{}", notice.expires_at);
        if !self.should_dispatch(&dedup_key, notice.expires_at) {
            return;
        }
        let safe_host = sanitize_notification_text(host_name, 48);
        let body = if aliases_joined.is_empty() {
            "Return to your desktop host to approve Prompt Secrets.".to_owned()
        } else {
            format!(
                "Desktop-only secret approval needed ({aliases_joined}). Return to desktop."
            )
        };
        self.dispatcher.dispatch(LocalNotificationPayload {
            id: dedup_key,
            host_id: host_id.to_owned(),
            host_name: safe_host.clone(),
            kind: "secret_desktop_only".to_owned(),
            title: format!("{safe_host} · Desktop Secret Approval"),
            body: sanitize_notification_text(&body, 140),
            session_id: notice.session_id.clone(),
            timestamp: unix_now_secs(),
        });
    }

    fn dispatch_attention_item(&self, host_id: &str, host_name: &str, item: &AttentionItem) {
        let dedup_key = format!("{host_id}:attn:{}", item.item_id);
        if !self.should_dispatch(&dedup_key, item.updated_at.max(1)) {
            return;
        }
        let (kind_tag, heading) = match item.kind {
            AttentionKind::SecretDesktopOnly => ("secret_desktop_only", "Desktop Secret Approval"),
            AttentionKind::Approval => ("approval", "Approval Required"),
            AttentionKind::Answer => ("answer", "Input Required"),
            AttentionKind::Failure => ("failure", "Session Attention"),
        };
        let safe_host = sanitize_notification_text(host_name, 48);
        let safe_title = sanitize_notification_text(&item.title, 64);
        let safe_project = item
            .project_name
            .as_deref()
            .map(|p| sanitize_notification_text(p, 40))
            .unwrap_or_default();
        let body = if safe_project.is_empty() {
            format!("{safe_title} ({heading})")
        } else {
            format!("{safe_project} · {safe_title}")
        };

        self.dispatcher.dispatch(LocalNotificationPayload {
            id: dedup_key,
            host_id: host_id.to_owned(),
            host_name: safe_host.clone(),
            kind: kind_tag.to_owned(),
            title: format!("{safe_host} · {heading}"),
            body: sanitize_notification_text(&body, 140),
            session_id: item.session_id.clone(),
            timestamp: item.updated_at,
        });
    }

    fn should_dispatch(&self, key: &str, version: u64) -> bool {
        let Ok(mut map) = self.seen.lock() else {
            return true;
        };
        if map.get(key).copied() == Some(version) {
            return false;
        }
        if map.len() > 256 {
            map.clear();
        }
        map.insert(key.to_owned(), version);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mobile_protocol::SessionKind;

    #[test]
    fn deduplicates_and_desensitizes_local_notifications() {
        let recorder = Arc::new(RecordingNotificationDispatcher::new());
        let router = NotificationRouter::new(recorder.clone());

        let item = AttentionItem {
            item_id: "attn-1".to_owned(),
            kind: AttentionKind::Approval,
            session_id: Some("acp-1".to_owned()),
            session_kind: SessionKind::Acp,
            host_label: "local".to_owned(),
            target_id: None,
            title: "Run\nmulti-line\tcommand".to_owned(),
            project_name: Some("cliora".to_owned()),
            tool_id: Some("claude".to_owned()),
            summary: "sensitive diff line +API_KEY=xyz".to_owned(),
            pending_count: 1,
            expires_at: None,
            updated_at: 1_700_000_001,
            secret_aliases: vec![],
        };

        let ev = RemoteEvent::AttentionUpdated {
            items: vec![item.clone()],
            secret_notices: vec![],
        };
        router.handle_remote_event("host1", "MacBook", &ev);
        // Same item + updated_at is deduplicated.
        router.handle_remote_event("host1", "MacBook", &ev);

        let sent = recorder.take_all();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].kind, "approval");
        assert!(!sent[0].body.contains('\n'));
        // Never leaks summary/raw diff content into lock-screen body.
        assert!(!sent[0].body.contains("API_KEY"));

        // Secret notice omits secret values and flags desktop-only action.
        router.handle_remote_event(
            "host1",
            "MacBook",
            &RemoteEvent::SecretPendingReadonly(SecretApprovalReadonlyNotice {
                aliases: vec!["OPENAI_API_KEY".to_owned()],
                source: "mcp".to_owned(),
                expires_at: 1_700_000_500,
                session_id: Some("acp-1".to_owned()),
            }),
        );
        let secrets = recorder.take_all();
        assert_eq!(secrets.len(), 1);
        assert_eq!(secrets[0].kind, "secret_desktop_only");
        assert!(secrets[0].body.contains("OPENAI_API_KEY"));
    }
}
