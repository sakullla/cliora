//! Desensitized local OS notification dispatch hook for the mobile companion (R8, R10).
//!
//! All notification titles and bodies pass through `mobile_protocol::sanitize_notification_text`
//! so lock-screen alerts never display raw source code, diffs, prompts, or secret values.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use mobile_protocol::{
    sanitize_notification_text, AcpReplyMarker, AcpSessionSummary, AttentionItem, AttentionKind,
    RemoteEvent, SecretApprovalReadonlyNotice, SessionKind,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter};
use tauri_plugin_notification::NotificationExt;

use crate::storage::unix_now_secs;
use crate::sync::extract_acp_state;

/// Event name emitted to the mobile WebView whenever a local notification is dispatched.
pub const LOCAL_NOTIFICATION_EVENT: &str = "cliora-mobile:local-notification";

/// Event name emitted to the mobile WebView when the user taps a native OS notification.
pub const LOCAL_NOTIFICATION_ACTION_EVENT: &str = "cliora-mobile:local-notification-action";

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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_kind: Option<String>,
    /// The cleaned name, only while the person chose to see session names.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locale: Option<String>,
    pub timestamp: u64,
}

/// Normalize optional locale tags (`"zh"`, `"zh-CN"`, `"en"`, `"en-US"`) into `"zh"` or `"en"`.
pub fn normalize_notification_locale(raw: Option<&str>) -> Option<&'static str> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("zh") {
        Some("zh")
    } else if lower.starts_with("en") {
        Some("en")
    } else {
        None
    }
}

/// The same cleaning for the name of a computer and of a session.
fn sanitize_os_name(raw: &str) -> String {
    // Strip any `{{cliora-secret:...}}` markers completely (case-insensitive) and control chars.
    let mut stripped = String::with_capacity(raw.len().min(64));
    let mut rest = raw;
    while let Some(idx) = rest.to_ascii_lowercase().find("{{cliora-secret:") {
        stripped.push_str(&rest[..idx]);
        let after = &rest[idx + "{{cliora-secret:".len()..];
        if let Some(end) = after.find("}}") {
            rest = &after[end + 2..];
        } else {
            rest = "";
            break;
        }
    }
    stripped.push_str(rest);
    sanitize_notification_text(&stripped, 48)
}

fn normalize_os_event_kind(raw_kind: &str) -> &'static str {
    match raw_kind.trim().to_ascii_lowercase().as_str() {
        "secret_desktop_only" => "secret_desktop_only",
        "approval" | "permission_required" | "access_required" => "approval",
        "answer" | "elicitation_required" => "answer",
        "failure" | "task_failed" | "error" => "failure",
        "completed" | "task_completed" => "completed",
        _ => "attention",
    }
}

/// Build strictly desensitized lock-screen OS notification `(title, body)` aligned 1:1 with
/// `mobile-app/public/sw.js` (`DESENSITIZED_PUSH_LABELS`).
///
/// Never echoes source code, diffs, file paths, prompt content, or `{{cliora-secret:...}}`.
/// `session_name` is given only where the person chose to see it.
pub fn build_desensitized_os_notification(
    host_name: Option<&str>,
    kind: &str,
    locale: Option<&str>,
    session_name: Option<&str>,
) -> (String, String) {
    let safe_host = host_name.map(sanitize_os_name).unwrap_or_default();
    let title = if safe_host.is_empty() {
        "Cliora".to_owned()
    } else {
        format!("Cliora · {safe_host}")
    };
    let is_zh = normalize_notification_locale(locale) == Some("zh");
    let normalized_kind = normalize_os_event_kind(kind);
    let body = match (is_zh, normalized_kind) {
        (true, "approval") => "等待权限审批",
        (true, "answer") => "等待表单 / 回答",
        (true, "failure") => "任务执行失败",
        (true, "completed") => "任务已完成",
        (true, "secret_desktop_only") => "需回桌面端审批密钥",
        (true, _) => "有待处理动态，请打开查看",
        (false, "approval") => "Waiting for approval",
        (false, "answer") => "Waiting for your answer",
        (false, "failure") => "Task failed",
        (false, "completed") => "Task completed",
        (false, "secret_desktop_only") => "Desktop secret approval required",
        (false, _) => "Open Cliora to review activity.",
    };
    let body = match session_name.map(sanitize_os_name).filter(|name| !name.is_empty()) {
        Some(name) => format!("{body} · {name}"),
        None => body.to_owned(),
    };
    (title, body)
}

/// Maximum number of recent native OS notification ID -> route entries retained in memory.
pub const MAX_NOTIFICATION_ROUTE_ENTRIES: usize = 128;

/// Strictly desensitized navigation target extracted from a native OS notification tap.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalNotificationRoute {
    pub host_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_kind: Option<String>,
    pub kind: String,
}

impl LocalNotificationRoute {
    /// Construct a strictly desensitized navigation route from a dispatched notification payload.
    pub fn from_payload(payload: &LocalNotificationPayload) -> Option<Self> {
        let host_id = payload.host_id.trim();
        if host_id.is_empty() {
            return None;
        }
        let session_id = payload
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let session_kind = normalize_session_kind(payload.session_kind.as_deref());
        let kind = sanitize_notification_text(&payload.kind, 32);
        Some(Self {
            host_id: host_id.to_owned(),
            session_id,
            session_kind,
            kind: if kind.is_empty() {
                "info".to_owned()
            } else {
                kind
            },
        })
    }
}

struct NotificationRouteState {
    next_id: i32,
    order: VecDeque<i32>,
    routes: HashMap<i32, LocalNotificationRoute>,
}

/// Bounded in-memory fallback registry mapping native OS notification IDs to desensitized routes.
///
/// Required on platforms such as iOS (`tauri-plugin-notification` 2.8.1) where `ActiveNotification`
/// delivered to `on_action` omits `extra` and only exposes the numeric notification `id`.
pub struct NotificationRouteRegistry {
    max_entries: usize,
    state: Mutex<NotificationRouteState>,
}

impl Default for NotificationRouteRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl NotificationRouteRegistry {
    pub fn new() -> Self {
        Self::with_capacity(MAX_NOTIFICATION_ROUTE_ENTRIES)
    }

    pub fn with_capacity(max_entries: usize) -> Self {
        Self {
            max_entries,
            state: Mutex::new(NotificationRouteState {
                next_id: 1,
                order: VecDeque::with_capacity(max_entries.min(MAX_NOTIFICATION_ROUTE_ENTRIES)),
                routes: HashMap::with_capacity(max_entries.min(MAX_NOTIFICATION_ROUTE_ENTRIES)),
            }),
        }
    }

    fn allocate_id_locked(state: &mut NotificationRouteState) -> i32 {
        let id = state.next_id;
        state.next_id = if state.next_id == i32::MAX {
            1
        } else {
            state.next_id + 1
        };
        id
    }

    /// Allocate a monotonic positive `i32` notification ID and store `id -> route` with FIFO eviction.
    pub fn register(&self, route: LocalNotificationRoute) -> i32 {
        let mut state = self.state.lock().unwrap_or_else(|err| err.into_inner());
        let id = Self::allocate_id_locked(&mut state);
        if self.max_entries > 0 {
            if state.routes.contains_key(&id) {
                state.order.retain(|existing| *existing != id);
            } else {
                while state.routes.len() >= self.max_entries {
                    if let Some(evicted) = state.order.pop_front() {
                        state.routes.remove(&evicted);
                    } else {
                        state.routes.clear();
                        break;
                    }
                }
            }
            state.order.push_back(id);
            state.routes.insert(id, route);
        }
        id
    }

    /// Allocate a monotonic positive `i32` notification ID and record the payload's route when valid.
    pub fn register_payload(&self, payload: &LocalNotificationPayload) -> i32 {
        if let Some(route) = LocalNotificationRoute::from_payload(payload) {
            self.register(route)
        } else {
            let mut state = self.state.lock().unwrap_or_else(|err| err.into_inner());
            Self::allocate_id_locked(&mut state)
        }
    }

    /// Look up the desensitized route previously recorded for `notification_id`.
    pub fn lookup(&self, notification_id: i32) -> Option<LocalNotificationRoute> {
        if notification_id <= 0 {
            return None;
        }
        let state = self.state.lock().unwrap_or_else(|err| err.into_inner());
        state.routes.get(&notification_id).cloned()
    }

    pub fn len(&self) -> usize {
        let state = self.state.lock().unwrap_or_else(|err| err.into_inner());
        state.routes.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// Resolve the click-to-navigate route for a native OS notification action.
///
/// Prefers routing extras attached to the OS notification when present (Android / desktop) and
/// falls back to the in-memory [`NotificationRouteRegistry`] by numeric notification ID (iOS).
pub fn resolve_action_route(
    extra: &HashMap<String, Value>,
    notification_id: i32,
    registry: &NotificationRouteRegistry,
) -> Option<LocalNotificationRoute> {
    route_from_action_extras(extra).or_else(|| registry.lookup(notification_id))
}

fn session_kind_str(kind: SessionKind) -> &'static str {
    match kind {
        SessionKind::Acp => "acp",
        SessionKind::Pty => "pty",
        SessionKind::SecretPrompt => "secret_prompt",
    }
}

fn normalize_session_kind(raw: Option<&str>) -> Option<String> {
    match raw.map(str::trim) {
        Some("acp") => Some("acp".to_owned()),
        Some("pty") => Some("pty".to_owned()),
        Some("secret_prompt") => Some("secret_prompt".to_owned()),
        _ => None,
    }
}

/// Build strictly desensitized routing metadata pairs attached to native OS notifications.
pub fn notification_routing_extras(payload: &LocalNotificationPayload) -> Vec<(&'static str, String)> {
    let mut extras = vec![
        ("hostId", payload.host_id.clone()),
        ("category", payload.kind.clone()),
        ("kind", payload.kind.clone()),
    ];
    if let Some(ref session_id) = payload.session_id {
        if !session_id.is_empty() {
            extras.push(("sessionId", session_id.clone()));
        }
    }
    if let Some(ref session_kind) = payload.session_kind {
        if let Some(normalized) = normalize_session_kind(Some(session_kind)) {
            extras.push(("sessionKind", normalized));
        }
    }
    let mut deep_link = format!("cliora-mobile://open?hostId={}", payload.host_id);
    if let Some(ref sid) = payload.session_id {
        if !sid.is_empty() {
            deep_link.push_str("&sessionId=");
            deep_link.push_str(sid);
        }
    }
    extras.push(("deepLink", deep_link));
    extras
}

/// Extract a strictly desensitized navigation route from a companion deep-link URL
/// (supports `https://.../?hostId=...&sessionId=...` or `cliora-mobile://open?hostId=...&sessionId=...`).
///
/// Ignores fragments (`#pair=`) and never extracts secrets or credentials (R9, R18).
pub fn route_from_deep_link_url(raw_url: &str) -> Option<LocalNotificationRoute> {
    let parsed = url::Url::parse(raw_url.trim()).ok()?;
    let mut host_id: Option<String> = None;
    let mut session_id: Option<String> = None;
    let mut session_kind: Option<String> = None;
    let mut kind: Option<String> = None;

    for (k, v) in parsed.query_pairs() {
        let val = v.trim();
        if val.is_empty() {
            continue;
        }
        match k.as_ref() {
            "hostId" | "host_id" => {
                let clean = sanitize_notification_text(val, 64);
                if !clean.is_empty() {
                    host_id = Some(clean);
                }
            }
            "sessionId" | "session_id" => {
                let clean = sanitize_notification_text(val, 96);
                if !clean.is_empty() {
                    session_id = Some(clean);
                }
            }
            "sessionKind" | "session_kind" => {
                session_kind = normalize_session_kind(Some(val));
            }
            "kind" | "eventType" => {
                let clean = sanitize_notification_text(val, 32);
                if !clean.is_empty() {
                    kind = Some(clean);
                }
            }
            _ => {}
        }
    }

    let host_id = host_id?;
    Some(LocalNotificationRoute {
        host_id,
        session_id,
        session_kind,
        kind: kind.unwrap_or_else(|| "deep_link".to_owned()),
    })
}

/// Extract a desensitized navigation route from `tauri-plugin-notification` action extras.
pub fn route_from_action_extras(extra: &HashMap<String, Value>) -> Option<LocalNotificationRoute> {
    let host_id = extra
        .get("hostId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_owned();
    let session_id = extra
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let session_kind = normalize_session_kind(extra.get("sessionKind").and_then(Value::as_str));
    let kind = extra
        .get("category")
        .or_else(|| extra.get("kind"))
        .and_then(Value::as_str)
        .map(|s| sanitize_notification_text(s, 32))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "info".to_owned());

    Some(LocalNotificationRoute {
        host_id,
        session_id,
        session_kind,
        kind,
    })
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
    route_registry: Arc<NotificationRouteRegistry>,
}

impl TauriNotificationDispatcher {
    pub fn new(app: AppHandle, route_registry: Arc<NotificationRouteRegistry>) -> Self {
        Self {
            app,
            route_registry,
        }
    }

    pub fn route_registry(&self) -> &Arc<NotificationRouteRegistry> {
        &self.route_registry
    }
}

impl LocalNotificationDispatcher for TauriNotificationDispatcher {
    fn dispatch(&self, payload: LocalNotificationPayload) -> bool {
        // Always emit to WebView for in-app banner / badge visibility.
        let _ = self.app.emit(LOCAL_NOTIFICATION_EVENT, &payload);

        // Allocate an explicit monotonic positive i32 notification ID and record its desensitized
        // route so iOS `on_action` taps (where `ActiveNotification` omits `extra`) still route.
        let notif_id = self.route_registry.register_payload(&payload);

        // Best-effort native OS notification via `tauri-plugin-notification` (never blocks).
        // Attach strictly desensitized routing metadata for click-to-navigate handling.
        // Never mirror project names, aliases, code snippets, or free-form text on a lock screen.
        let (os_title, os_body) = build_desensitized_os_notification(
            Some(&payload.host_name),
            &payload.kind,
            payload.locale.as_deref(),
            payload.session_name.as_deref(),
        );
        let mut builder = self
            .app
            .notification()
            .builder()
            .id(notif_id)
            .title(&os_title)
            .body(&os_body)
            .auto_cancel();
        for (key, value) in notification_routing_extras(&payload) {
            builder = builder.extra(key, value);
        }
        builder.show().is_ok()
    }
}

/// Rebuilt from the shared UI preferences at startup, on changes and on visibility transitions.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalNotificationContext {
    #[serde(default)]
    muted_by_host: HashMap<String, Vec<String>>,
    /// Session ids and native ids whose completion and failure stay silent.
    #[serde(default)]
    muted_sessions_by_host: HashMap<String, HashSet<String>>,
    #[serde(default)]
    show_session_names: bool,
    #[serde(default)]
    focused_host_id: Option<String>,
    #[serde(default)]
    focused_session_id: Option<String>,
    #[serde(default)]
    locale: Option<String>,
}

#[derive(Default)]
struct SessionFacts {
    native_id: Option<String>,
    name: String,
}

/// What the summaries of one host tell about its conversations, above all which turns ended
/// normally. Mirrors `mobile-app/src/lib/webEngine/completions.ts`.
#[derive(Default)]
struct HostSessions {
    markers: HashMap<String, AcpReplyMarker>,
    /// Turns whose events say `end_turn`, until a summary confirms that nobody stopped them.
    reported: HashSet<String>,
    facts: HashMap<String, SessionFacts>,
    /// Whether the desktop sends markers. `None` until it has shown a session or its features.
    tells_markers: Option<bool>,
    /// The desktop leaves out the events of every conversation that is not open.
    open_session_only: bool,
    last_summary: Option<Instant>,
    reading: Reading,
    /// Something moved while a summary was on its way.
    again: bool,
}

#[derive(Default)]
enum Reading {
    #[default]
    Idle,
    Waiting,
    Asked,
}

/// Summaries that are read for completions are at least so far apart.
const COMPLETION_PAUSE: Duration = Duration::from_secs(4);

fn ended_normally(known: Option<&AcpReplyMarker>, next: &AcpReplyMarker, reported: bool) -> bool {
    if next.outcome != "end_turn" {
        return false;
    }
    // Seen for the first time: it may have ended long ago, unless its end was just reported.
    let Some(known) = known else {
        return reported;
    };
    if next.turn_id.is_some() || known.turn_id.is_some() {
        return next.turn_id.is_some() && next.turn_id != known.turn_id;
    }
    known.outcome != next.outcome || known.message_id != next.message_id
}

impl HostSessions {
    fn pause(&self, check: CompletionCheck) -> Duration {
        match (check, self.last_summary) {
            (CompletionCheck::Soon, Some(last)) => COMPLETION_PAUSE.saturating_sub(last.elapsed()),
            _ => Duration::ZERO,
        }
    }

    /// Take in a summary and name the conversations with a turn that ended normally since the last.
    fn observe(&mut self, sessions: &[AcpSessionSummary]) -> Vec<String> {
        if !sessions.is_empty() {
            self.tells_markers = Some(sessions.iter().any(|s| s.reply_marker.is_some()));
        }
        let mut completed = Vec::new();
        for session in sessions {
            let name = [&session.custom_title, &session.title]
                .into_iter()
                .flatten()
                .find(|name| !name.is_empty());
            self.note(&session.id, session.native_id.as_deref(), name.map(String::as_str));
            let reported = self.reported.remove(&session.id);
            let done = match &session.reply_marker {
                Some(marker) => {
                    let done = ended_normally(self.markers.get(&session.id), marker, reported);
                    self.markers.insert(session.id.clone(), marker.clone());
                    done
                }
                None => reported,
            };
            if done {
                completed.push(session.id.clone());
            }
        }
        let listed: HashSet<&str> = sessions.iter().map(|s| s.id.as_str()).collect();
        self.markers.retain(|id, _| listed.contains(id.as_str()));
        self.facts.retain(|id, _| listed.contains(id.as_str()));
        completed
    }

    fn note(&mut self, session_id: &str, native_id: Option<&str>, name: Option<&str>) {
        let facts = self.facts.entry(session_id.to_owned()).or_default();
        if let Some(native_id) = native_id.filter(|id| !id.is_empty()) {
            facts.native_id = Some(native_id.to_owned());
        }
        if let Some(name) = name.filter(|name| !name.is_empty()) {
            facts.name = name.to_owned();
        }
    }
}

/// When a summary is to be read because a conversation may have completed.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CompletionCheck {
    /// A turn has just ended, and only the summary tells whether the user stopped it.
    Now,
    /// Something moved in a conversation whose events the desktop leaves out.
    Soon,
}

/// Deduplicating, desensitizing notification router sitting between live E2EE events and the OS hook.
pub struct NotificationRouter {
    context: Mutex<LocalNotificationContext>,
    dispatcher: Arc<dyn LocalNotificationDispatcher>,
    seen: Mutex<HashMap<String, u64>>,
    last_acp_states: Mutex<HashMap<String, (u64, String)>>,
    sessions: Mutex<HashMap<String, HostSessions>>,
}

impl NotificationRouter {
    pub fn new(dispatcher: Arc<dyn LocalNotificationDispatcher>) -> Self {
        Self {
            context: Mutex::default(),
            dispatcher,
            seen: Mutex::new(HashMap::new()),
            last_acp_states: Mutex::new(HashMap::new()),
            sessions: Mutex::new(HashMap::new()),
        }
    }

    pub fn set_context(&self, context: LocalNotificationContext) {
        if let Ok(mut current) = self.context.lock() {
            *current = context;
        }
    }

    fn dispatch(&self, mut payload: LocalNotificationPayload) -> bool {
        let Ok(context) = self.context.lock() else {
            return false;
        };
        if context
            .muted_by_host
            .get(&payload.host_id)
            .is_some_and(|kinds| kinds.contains(&payload.kind))
            || self.is_session_muted(&context, &payload)
            || (context.focused_host_id.as_ref() == Some(&payload.host_id)
                && payload.session_id.is_some()
                && context.focused_session_id == payload.session_id)
        {
            return false;
        }
        if payload.locale.is_none() {
            payload.locale =
                normalize_notification_locale(context.locale.as_deref()).map(str::to_owned);
        }
        // The caller may bring a name that no summary has told yet.
        let hint = payload.session_name.take();
        if let Some(session_id) = payload.session_id.as_deref().filter(|_| context.show_session_names) {
            payload.session_name = self
                .with_host(&payload.host_id, |host| {
                    host.facts.get(session_id).map(|facts| facts.name.clone())
                })
                .filter(|name| !name.is_empty())
                .or(hint)
                .map(|name| sanitize_os_name(&name))
                .filter(|name| !name.is_empty());
        }
        drop(context);
        self.dispatcher.dispatch(payload)
    }

    fn with_host<T>(
        &self,
        host_id: &str,
        read: impl FnOnce(&mut HostSessions) -> Option<T>,
    ) -> Option<T> {
        let mut hosts = self.sessions.lock().ok()?;
        read(hosts.entry(host_id.to_owned()).or_default())
    }

    /// Only completions and failures are muted: approvals and questions still come.
    fn is_session_muted(
        &self,
        context: &LocalNotificationContext,
        payload: &LocalNotificationPayload,
    ) -> bool {
        if !matches!(payload.kind.as_str(), "completed" | "failure") {
            return false;
        }
        let (Some(muted), Some(session_id)) = (
            context.muted_sessions_by_host.get(&payload.host_id),
            payload.session_id.as_deref(),
        ) else {
            return false;
        };
        muted.contains(session_id)
            || self
                .with_host(&payload.host_id, |host| {
                    host.facts.get(session_id)?.native_id.clone()
                })
                .is_some_and(|native_id| muted.contains(&native_id))
    }

    /// A new connection: the first summary is the start, because what ended meanwhile was pushed
    /// or shows as unread. True when that summary is needed for more than the home list.
    pub fn handle_subscribed(&self, host_id: &str) -> bool {
        let open_session_only = self.with_host(host_id, |host| {
            host.markers.clear();
            host.reported.clear();
            Some(host.open_session_only)
        });
        open_session_only == Some(true)
            || self.context.lock().is_ok_and(|context| {
                context.muted_sessions_by_host.get(host_id).is_some_and(|ids| !ids.is_empty())
            })
    }

    /// From now on the desktop sends the events of the open conversation only.
    pub fn handle_focus_reported(&self, host_id: &str) {
        self.with_host(host_id, |host| {
            host.open_session_only = true;
            Some(())
        });
    }

    /// How long to wait before the summary is read. `None` while another read does this work.
    pub fn plan_check(&self, host_id: &str, check: CompletionCheck) -> Option<Duration> {
        self.with_host(host_id, |host| match host.reading {
            Reading::Waiting => None,
            Reading::Asked => {
                host.again = true;
                None
            }
            Reading::Idle => {
                host.reading = Reading::Waiting;
                Some(host.pause(check))
            }
        })
    }

    pub fn begin_check(&self, host_id: &str) {
        self.with_host(host_id, |host| {
            host.reading = Reading::Asked;
            host.again = false;
            Some(())
        });
    }

    /// The pause before the next read, if something moved during the last one.
    pub fn end_check(&self, host_id: &str) -> Option<Duration> {
        self.with_host(host_id, |host| {
            host.last_summary = Some(Instant::now());
            host.reading = if host.again { Reading::Waiting } else { Reading::Idle };
            let check =
                if host.reported.is_empty() { CompletionCheck::Soon } else { CompletionCheck::Now };
            host.again.then(|| host.pause(check))
        })
    }

    pub fn handle_host_features(&self, host_id: &str, tells_markers: bool) {
        self.with_host(host_id, |host| {
            host.tells_markers = Some(tells_markers);
            Some(())
        });
    }

    pub fn forget_host(&self, host_id: &str) {
        if let Ok(mut hosts) = self.sessions.lock() {
            hosts.remove(host_id);
        }
    }

    pub fn forget_all_hosts(&self) {
        if let Ok(mut hosts) = self.sessions.lock() {
            hosts.clear();
        }
    }

    /// Learn from a summary, whoever asked for it, and remind of the turns that ended normally.
    pub fn handle_summary(&self, host_id: &str, host_name: &str, sessions: &[AcpSessionSummary]) {
        let completed = self.with_host(host_id, |host| {
            host.last_summary = Some(Instant::now());
            Some(host.observe(sessions))
        });
        self.remind_of_completed(host_id, host_name, completed.unwrap_or_default());
    }

    /// The desktop knows no summary: its events are all there is.
    pub fn handle_summary_unsupported(&self, host_id: &str, host_name: &str) {
        let reported = self.with_host(host_id, |host| {
            host.tells_markers = Some(false);
            Some(host.reported.drain().collect())
        });
        self.remind_of_completed(host_id, host_name, reported.unwrap_or_default());
    }

    fn remind_of_completed(&self, host_id: &str, host_name: &str, sessions: Vec<String>) {
        let safe_host = sanitize_notification_text(host_name, 48);
        let now = unix_now_secs();
        for session_id in sessions {
            self.dispatch(LocalNotificationPayload {
                id: format!("{host_id}:completed:{session_id}:{now}"),
                host_id: host_id.to_owned(),
                host_name: safe_host.clone(),
                kind: "completed".to_owned(),
                title: format!("{safe_host} · Task Completed"),
                body: format!(
                    "ACP session {} finished its turn.",
                    sanitize_notification_text(&session_id, 32)
                ),
                session_id: Some(session_id),
                session_kind: Some("acp".to_owned()),
                session_name: None,
                locale: None,
                timestamp: now,
            });
        }
    }

    /// Whether `attention_updated` may stand for a completion that no event tells.
    fn wants_check(&self, host_id: &str) -> bool {
        let chosen = self.context.lock().is_ok_and(|context| {
            !context
                .muted_by_host
                .get(host_id)
                .is_some_and(|kinds| kinds.iter().any(|kind| kind == "completed"))
        });
        chosen
            && self
                .with_host(host_id, |host| {
                    Some(host.open_session_only && host.tells_markers != Some(false))
                })
                .unwrap_or_default()
    }

    /// Inspect a live `RemoteEvent` and dispatch desensitized local notifications for urgent items.
    /// The answer says whether a summary has to be read for a completion.
    pub fn handle_remote_event(
        &self,
        host_id: &str,
        host_name: &str,
        event: &RemoteEvent,
    ) -> Option<CompletionCheck> {
        match event {
            RemoteEvent::SecretPendingReadonly(notice) => {
                self.dispatch_secret_notice(host_id, host_name, notice);
            }
            RemoteEvent::AttentionUpdated { items, .. } => {
                for item in items {
                    self.dispatch_attention_item(host_id, host_name, item);
                }
                if self.wants_check(host_id) {
                    return Some(CompletionCheck::Soon);
                }
            }
            RemoteEvent::SessionMetaUpdated { session_id, custom_title, .. } => {
                self.with_host(host_id, |host| {
                    host.note(session_id, None, custom_title.as_deref());
                    Some(())
                });
            }
            RemoteEvent::AcpEvent {
                session_id,
                seq,
                payload,
            } => {
                return self.handle_acp_state_transition(host_id, host_name, session_id, *seq, payload);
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
                    self.dispatch(LocalNotificationPayload {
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
                        session_kind: Some("pty".to_owned()),
                        session_name: None,
                        locale: None,
                        timestamp: now,
                    });
                }
            }
            _ => {}
        }
        None
    }

    /// Explicitly trigger a sanitized local notification from a frontend command.
    #[allow(clippy::too_many_arguments)]
    pub fn dispatch_manual(
        &self,
        host_id: &str,
        host_name: &str,
        kind: &str,
        title: &str,
        body: &str,
        session_id: Option<String>,
        session_kind: Option<&str>,
    ) -> bool {
        let now = unix_now_secs();
        let safe_host = sanitize_notification_text(host_name, 48);
        let safe_title = sanitize_notification_text(title, 80);
        let safe_body = sanitize_notification_text(body, 140);
        let safe_kind = sanitize_notification_text(kind, 32);
        self.dispatch(LocalNotificationPayload {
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
            session_kind: normalize_session_kind(session_kind),
            session_name: None,
            locale: None,
            timestamp: now,
        })
    }

    /// The edge `running|waiting_permission` -> `ready` with `lastTurnReason == "end_turn"`. A turn
    /// that was `stopping` never completes, and one that the user stopped can still report
    /// `end_turn`, so a desktop with reply markers is asked before anyone is reminded.
    fn handle_acp_state_transition(
        &self,
        host_id: &str,
        host_name: &str,
        session_id: &str,
        seq: u64,
        payload: &Value,
    ) -> Option<CompletionCheck> {
        let next_state = extract_acp_state(payload)?;
        let state_key = format!("{host_id}:{session_id}");
        let prev_state = {
            let mut map = self.last_acp_states.lock().ok()?;
            if map.len() > 256 {
                map.clear();
            }
            if map.get(&state_key).is_some_and(|(last, _)| seq <= *last) {
                return None;
            }
            map.insert(state_key, (seq, next_state.to_owned()))
                .map(|(_, state)| state)
        };
        let was_active = matches!(prev_state.as_deref(), Some("running" | "waiting_permission"));
        let last_turn_reason = payload
            .get("status")
            .and_then(|s| s.get("lastTurnReason").or_else(|| s.get("last_turn_reason")))
            .and_then(Value::as_str);
        if !was_active || next_state != "ready" || last_turn_reason != Some("end_turn") {
            return None;
        }
        let ask = self.with_host(host_id, |host| {
            let ask = host.tells_markers != Some(false);
            if ask {
                host.reported.insert(session_id.to_owned());
            }
            Some(ask)
        });
        if ask == Some(true) {
            return Some(CompletionCheck::Now);
        }
        self.remind_of_completed(host_id, host_name, vec![session_id.to_owned()]);
        None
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
        // Canonical dedup key shared with `AttentionKind::SecretDesktopOnly` items.
        let dedup_key = format!("{host_id}:secret:{}", notice.expires_at);
        if !self.should_dispatch(&dedup_key, notice.expires_at.max(1)) {
            return;
        }
        let safe_host = sanitize_notification_text(host_name, 48);
        let body = if aliases_joined.is_empty() {
            "Return to your desktop host to approve Prompt Secrets.".to_owned()
        } else {
            format!("Desktop-only secret approval needed ({aliases_joined}). Return to desktop.")
        };
        self.dispatch(LocalNotificationPayload {
            id: dedup_key,
            host_id: host_id.to_owned(),
            host_name: safe_host.clone(),
            kind: "secret_desktop_only".to_owned(),
            title: format!("{safe_host} · Desktop Secret Approval"),
            body: sanitize_notification_text(&body, 140),
            session_id: notice.session_id.clone(),
            session_kind: Some("secret_prompt".to_owned()),
            session_name: None,
            locale: None,
            timestamp: unix_now_secs(),
        });
    }

    fn dispatch_attention_item(&self, host_id: &str, host_name: &str, item: &AttentionItem) {
        let (dedup_key, version) = match item.kind {
            // Share the canonical secret dedup key with `SecretPendingReadonly` so desktop's
            // paired broadcast (`SecretPendingReadonly` + `AttentionUpdated`) fires only once.
            AttentionKind::SecretDesktopOnly => match item.expires_at {
                Some(exp) => (format!("{host_id}:secret:{exp}"), exp.max(1)),
                None => (
                    format!("{host_id}:secret:{}", item.item_id),
                    item.updated_at.max(1),
                ),
            },
            _ => (
                format!("{host_id}:attn:{}", item.item_id),
                item.updated_at.max(1),
            ),
        };
        if !self.should_dispatch(&dedup_key, version) {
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
        let body = if item.kind == AttentionKind::SecretDesktopOnly && !item.secret_aliases.is_empty()
        {
            let aliases = item
                .secret_aliases
                .iter()
                .map(|a| sanitize_notification_text(a, 32))
                .filter(|a| !a.is_empty())
                .collect::<Vec<_>>()
                .join(", ");
            format!("Desktop-only secret approval needed ({aliases}). Return to desktop.")
        } else if safe_project.is_empty() {
            format!("{safe_title} ({heading})")
        } else {
            format!("{safe_project} · {safe_title}")
        };

        self.dispatch(LocalNotificationPayload {
            id: dedup_key,
            host_id: host_id.to_owned(),
            host_name: safe_host.clone(),
            kind: kind_tag.to_owned(),
            title: format!("{safe_host} · {heading}"),
            body: sanitize_notification_text(&body, 140),
            session_id: item.session_id.clone(),
            session_kind: Some(session_kind_str(item.session_kind).to_owned()),
            // Without a name of its own the desktop puts the project or the CLI into the title.
            session_name: (item.session_kind == SessionKind::Acp
                && Some(&item.title) != item.project_name.as_ref()
                && Some(&item.title) != item.tool_id.as_ref())
            .then(|| item.title.clone()),
            locale: None,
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
    use serde_json::json;

    #[test]
    fn applies_webview_preferences_before_os_delivery_and_only_for_the_focused_host() {
        let recorder = Arc::new(RecordingNotificationDispatcher::new());
        let router = NotificationRouter::new(recorder.clone());
        router.set_context(
            serde_json::from_value(json!({
                "mutedByHost": { "a": ["approval"] },
                "focusedHostId": "b",
                "focusedSessionId": "chat"
            }))
            .unwrap(),
        );
        let emit = |host: &str, kind: &str, session: &str| {
            router.dispatch_manual(host, "Desktop", kind, "", "", Some(session.into()), Some("acp"))
        };
        assert!(!emit("a", "approval", "other"));
        assert!(emit("a", "failure", "chat"));
        assert!(!emit("b", "failure", "chat"));
        assert!(emit("b", "approval", "other"));
        router.set_context(LocalNotificationContext::default());
        assert!(emit("b", "failure", "chat"));
        assert!(emit("a", "approval", "other"));
        assert_eq!(recorder.take_all().len(), 4);
    }

    #[test]
    fn deduplicates_secret_pair_and_notifies_on_acp_turn_completion() {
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
        router.handle_remote_event("host1", "MacBook", &ev);

        let sent = recorder.take_all();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].kind, "approval");
        assert_eq!(sent[0].session_kind.as_deref(), Some("acp"));
        assert!(!sent[0].body.contains('\n'));
        assert!(!sent[0].body.contains("API_KEY"));

        // SecretPendingReadonly + AttentionUpdated(SecretDesktopOnly) for the same prompt deduplicate to 1 alert.
        let secret_expires = 1_700_000_500;
        router.handle_remote_event(
            "host1",
            "MacBook",
            &RemoteEvent::SecretPendingReadonly(SecretApprovalReadonlyNotice {
                aliases: vec!["OPENAI_API_KEY".to_owned()],
                source: "mcp".to_owned(),
                expires_at: secret_expires,
                session_id: Some("acp-1".to_owned()),
            }),
        );
        router.handle_remote_event(
            "host1",
            "MacBook",
            &RemoteEvent::AttentionUpdated {
                items: vec![AttentionItem {
                    item_id: "secret-item-1".to_owned(),
                    kind: AttentionKind::SecretDesktopOnly,
                    session_id: Some("acp-1".to_owned()),
                    session_kind: SessionKind::SecretPrompt,
                    host_label: "local".to_owned(),
                    target_id: None,
                    title: "Prompt Secrets".to_owned(),
                    project_name: None,
                    tool_id: None,
                    summary: "Return to desktop".to_owned(),
                    pending_count: 1,
                    expires_at: Some(secret_expires),
                    updated_at: 1_700_000_400,
                    secret_aliases: vec!["OPENAI_API_KEY".to_owned()],
                }],
                secret_notices: vec![],
            },
        );
        let secrets = recorder.take_all();
        assert_eq!(secrets.len(), 1);
        assert_eq!(secrets[0].kind, "secret_desktop_only");
        assert_eq!(secrets[0].session_kind.as_deref(), Some("secret_prompt"));
        assert!(secrets[0].body.contains("OPENAI_API_KEY"));

        // ACP running -> ready (end_turn) triggers desensitized task-completed notification. An
        // older desktop has no marker that could tell more.
        router.handle_host_features("host1", false);
        router.handle_remote_event(
            "host1",
            "MacBook",
            &RemoteEvent::AcpEvent {
                session_id: "acp-9".to_owned(),
                seq: 1,
                payload: json!({"sessionId": "acp-9", "seq": 1, "kind": "status", "status": {"state": "running"}}),
            },
        );
        router.handle_remote_event(
            "host1",
            "MacBook",
            &RemoteEvent::AcpEvent {
                session_id: "acp-9".to_owned(),
                seq: 2,
                payload: json!({
                    "sessionId": "acp-9",
                    "seq": 2,
                    "kind": "status",
                    "status": {"state": "ready", "lastTurnReason": "end_turn"}
                }),
            },
        );
        let completed = recorder.take_all();
        assert_eq!(completed.len(), 1);
        assert_eq!(completed[0].kind, "completed");
        assert_eq!(completed[0].session_id.as_deref(), Some("acp-9"));
        assert_eq!(completed[0].session_kind.as_deref(), Some("acp"));
    }

    fn listed(id: &str, native_id: &str, turn: Option<&str>, outcome: &str) -> AcpSessionSummary {
        serde_json::from_value(json!({
            "id": id, "tool_id": "claude", "directory": "/srv/private-folder", "state": "ready",
            "title": "Nightly {{cliora-secret:KEY}}\nbuild", "archived": false, "pending_count": 0,
            "timeline_count": 2, "seq": 1, "updated_at": 1, "has_ssh_owner": false, "end_reason": "",
            "permission_profile": "manual", "permission_profile_locked": false, "native_id": native_id,
            "reply_marker": { "message_id": "m", "length": 1, "outcome": outcome, "turn_id": turn },
        }))
        .unwrap()
    }

    fn status(session_id: &str, seq: u64, state: &str) -> RemoteEvent {
        RemoteEvent::AcpEvent {
            session_id: session_id.to_owned(),
            seq,
            payload: json!({ "status": { "state": state, "lastTurnReason": "end_turn" } }),
        }
    }

    #[test]
    fn completions_follow_the_marker_once_and_never_a_stopped_turn() {
        let recorder = Arc::new(RecordingNotificationDispatcher::new());
        let router = NotificationRouter::new(recorder.clone());
        let summary = |turn, outcome| router.handle_summary("h", "Mac", &[listed("s", "n", turn, outcome)]);
        let sent = || recorder.take_all().into_iter().map(|item| item.kind).collect::<Vec<_>>();

        let moved = RemoteEvent::AttentionUpdated { items: vec![], secret_notices: vec![] };
        assert_eq!(router.handle_remote_event("h", "Mac", &moved), None, "every event arrives");
        router.handle_focus_reported("h");
        assert_eq!(router.handle_remote_event("h", "Mac", &moved), Some(CompletionCheck::Soon));

        summary(Some("t1"), "end_turn");
        assert!(sent().is_empty(), "what had ended before is no news");
        summary(Some("t2"), "end_turn");
        summary(Some("t2"), "end_turn");
        assert_eq!(sent(), ["completed"]);

        // The events call a stopped turn a normal end; the marker does not.
        router.handle_remote_event("h", "Mac", &status("s", 1, "running"));
        assert_eq!(router.handle_remote_event("h", "Mac", &status("s", 2, "ready")), Some(CompletionCheck::Now));
        summary(Some("t3"), "cancelled");
        router.handle_remote_event("h", "Mac", &status("s", 3, "running"));
        router.handle_remote_event("h", "Mac", &status("s", 4, "stopping"));
        assert_eq!(router.handle_remote_event("h", "Mac", &status("s", 5, "ready")), None);
        assert!(sent().is_empty());

        // The event and the summary tell of the same turn.
        router.handle_remote_event("h", "Mac", &status("s", 6, "running"));
        router.handle_remote_event("h", "Mac", &status("s", 7, "ready"));
        summary(Some("t4"), "end_turn");
        summary(Some("t4"), "end_turn");
        assert_eq!(sent(), ["completed"]);

        // What ended while the phone was away was pushed.
        assert!(router.handle_subscribed("h"));
        summary(Some("t5"), "end_turn");
        assert!(sent().is_empty());
    }

    #[test]
    fn one_summary_is_read_at_a_time_and_again_when_something_moved_meanwhile() {
        let router = NotificationRouter::new(Arc::new(NoopNotificationDispatcher));
        assert_eq!(router.plan_check("h", CompletionCheck::Soon), Some(Duration::ZERO));
        assert_eq!(router.plan_check("h", CompletionCheck::Now), None);
        router.begin_check("h");
        assert_eq!(router.plan_check("h", CompletionCheck::Soon), None);
        let again = router.end_check("h").expect("something moved");
        assert!(again > Duration::from_secs(3) && again <= COMPLETION_PAUSE);
        router.begin_check("h");
        assert_eq!(router.end_check("h"), None);
    }

    #[test]
    fn a_muted_session_keeps_its_requests_and_names_show_only_when_chosen() {
        let recorder = Arc::new(RecordingNotificationDispatcher::new());
        let router = NotificationRouter::new(recorder.clone());
        router.handle_summary("h", "Mac", &[listed("restored", "native", None, "")]);
        let sent = |context: Value| {
            router.set_context(serde_json::from_value(context).unwrap());
            for kind in ["approval", "answer", "completed", "failure"] {
                router.dispatch_manual("h", "Mac", kind, "", "", Some("restored".into()), Some("acp"));
            }
            recorder.take_all()
        };
        let muted = sent(json!({ "mutedByHost": {}, "mutedSessionsByHost": { "h": ["native"] } }));
        assert_eq!(muted.iter().map(|item| item.kind.as_str()).collect::<Vec<_>>(), ["approval", "answer"]);
        assert!(!serde_json::to_string(&muted).unwrap().contains("Nightly"));

        // A terminal has no native id: its own is what the phone keeps.
        router.set_context(
            serde_json::from_value(json!({ "mutedSessionsByHost": { "h": ["pty-1"] } })).unwrap(),
        );
        for session_id in ["pty-1", "pty-2"] {
            let exit = RemoteEvent::PtyExit { session_id: session_id.into(), exit_code: Some(2), state_revision: None };
            router.handle_remote_event("h", "Mac", &exit);
        }
        let exits = recorder.take_all();
        assert_eq!(exits.iter().map(|item| item.session_id.as_deref()).collect::<Vec<_>>(), [Some("pty-2")]);

        let named = sent(json!({ "mutedByHost": {}, "showSessionNames": true, "locale": "en" }));
        assert_eq!(named.len(), 4);
        let item = &named[2];
        let (title, body) = build_desensitized_os_notification(
            Some(&item.host_name),
            &item.kind,
            item.locale.as_deref(),
            item.session_name.as_deref(),
        );
        assert_eq!((title.as_str(), body.as_str()), ("Cliora · Mac", "Task completed · Nightly build"));
        assert!(!serde_json::to_string(&named).unwrap().contains("private-folder"));
    }

    #[test]
    fn populates_session_kind_camel_case_json_and_desensitized_routing_extras() {
        let recorder = Arc::new(RecordingNotificationDispatcher::new());
        let router = NotificationRouter::new(recorder.clone());

        // 1. PTY Attention failure maps SessionKind::Pty -> "pty".
        router.handle_remote_event(
            "host-pty",
            "Build Box",
            &RemoteEvent::AttentionUpdated {
                items: vec![AttentionItem {
                    item_id: "pty-attn-1".to_owned(),
                    kind: AttentionKind::Failure,
                    session_id: Some("pty-42".to_owned()),
                    session_kind: SessionKind::Pty,
                    host_label: "local".to_owned(),
                    target_id: None,
                    title: "cargo test failed".to_owned(),
                    project_name: Some("cliora".to_owned()),
                    tool_id: None,
                    summary: "SECRET_TOKEN=leaked".to_owned(),
                    pending_count: 1,
                    expires_at: None,
                    updated_at: 1_700_000_010,
                    secret_aliases: vec![],
                }],
                secret_notices: vec![],
            },
        );
        // 2. Non-zero PtyExit also sets session_kind = "pty".
        router.handle_remote_event(
            "host-pty",
            "Build Box",
            &RemoteEvent::PtyExit {
                session_id: "pty-99".to_owned(),
                exit_code: Some(137),
                state_revision: Some(4),
            },
        );
        // 3. AttentionItem with SessionKind::SecretPrompt sets session_kind = "secret_prompt".
        router.handle_remote_event(
            "host-sec",
            "Studio Mac",
            &RemoteEvent::AttentionUpdated {
                items: vec![AttentionItem {
                    item_id: "secret-attn-2".to_owned(),
                    kind: AttentionKind::SecretDesktopOnly,
                    session_id: Some("acp-sec".to_owned()),
                    session_kind: SessionKind::SecretPrompt,
                    host_label: "local".to_owned(),
                    target_id: None,
                    title: "Prompt Secrets".to_owned(),
                    project_name: None,
                    tool_id: None,
                    summary: "raw_secret=never_shown".to_owned(),
                    pending_count: 1,
                    expires_at: Some(1_700_000_999),
                    updated_at: 1_700_000_020,
                    secret_aliases: vec!["STRIPE_KEY".to_owned()],
                }],
                secret_notices: vec![],
            },
        );

        let sent = recorder.take_all();
        assert_eq!(sent.len(), 3);

        // Verify PTY Attention item payload + camelCase serialization + extras roundtrip.
        assert_eq!(sent[0].kind, "failure");
        assert_eq!(sent[0].session_id.as_deref(), Some("pty-42"));
        assert_eq!(sent[0].session_kind.as_deref(), Some("pty"));
        let serialized = serde_json::to_value(&sent[0]).expect("serialize payload");
        assert_eq!(serialized["hostId"], "host-pty");
        assert_eq!(serialized["sessionId"], "pty-42");
        assert_eq!(serialized["sessionKind"], "pty");
        assert_eq!(serialized["kind"], "failure");
        assert!(!serialized.to_string().contains("SECRET_TOKEN"));

        let extras_map: HashMap<String, Value> = notification_routing_extras(&sent[0])
            .into_iter()
            .map(|(k, v)| (k.to_owned(), Value::String(v)))
            .collect();
        assert_eq!(
            extras_map.get("hostId").and_then(Value::as_str),
            Some("host-pty")
        );
        assert_eq!(
            extras_map.get("sessionId").and_then(Value::as_str),
            Some("pty-42")
        );
        assert_eq!(
            extras_map.get("sessionKind").and_then(Value::as_str),
            Some("pty")
        );
        assert_eq!(
            extras_map.get("category").and_then(Value::as_str),
            Some("failure")
        );
        // Extras only contain routing metadata, never free-form body text.
        assert!(!extras_map.contains_key("body"));
        assert!(!extras_map.contains_key("title"));

        let route = route_from_action_extras(&extras_map).expect("extract route");
        assert_eq!(
            route,
            LocalNotificationRoute {
                host_id: "host-pty".to_owned(),
                session_id: Some("pty-42".to_owned()),
                session_kind: Some("pty".to_owned()),
                kind: "failure".to_owned(),
            }
        );

        // Verify PtyExit payload.
        assert_eq!(sent[1].kind, "failure");
        assert_eq!(sent[1].session_id.as_deref(), Some("pty-99"));
        assert_eq!(sent[1].session_kind.as_deref(), Some("pty"));

        // Verify SecretDesktopOnly AttentionItem payload.
        assert_eq!(sent[2].kind, "secret_desktop_only");
        assert_eq!(sent[2].session_id.as_deref(), Some("acp-sec"));
        assert_eq!(sent[2].session_kind.as_deref(), Some("secret_prompt"));
        assert!(!sent[2].body.contains("raw_secret"));

        // Manual dispatch sanitizes session_kind (accepts allowlisted values, drops unknown).
        assert!(router.dispatch_manual(
            "host-1",
            "Mac",
            "approval",
            "Title",
            "Body",
            Some("acp-3".to_owned()),
            Some("acp"),
        ));
        assert!(router.dispatch_manual(
            "host-1",
            "Mac",
            "info",
            "Title",
            "Body",
            None,
            Some("unexpected_kind"),
        ));
        let manual = recorder.take_all();
        assert_eq!(manual.len(), 2);
        assert_eq!(manual[0].session_kind.as_deref(), Some("acp"));
        assert_eq!(manual[1].session_kind, None);
        let manual_none_json = serde_json::to_value(&manual[1]).expect("serialize manual");
        assert!(manual_none_json.get("sessionKind").is_none());
    }

    fn sample_payload(host_id: &str, session_id: Option<&str>, session_kind: Option<&str>, kind: &str) -> LocalNotificationPayload {
        LocalNotificationPayload {
            id: format!("notif:{host_id}:{}", session_id.unwrap_or("none")),
            host_id: host_id.to_owned(),
            host_name: "Studio Mac".to_owned(),
            kind: kind.to_owned(),
            title: "Approval Required".to_owned(),
            body: "Desensitized body".to_owned(),
            session_id: session_id.map(str::to_owned),
            session_kind: session_kind.map(str::to_owned),
            session_name: None,
            locale: None,
            timestamp: 1_700_001_000,
        }
    }

    #[test]
    fn route_registry_resolves_ios_empty_extra_fallback_and_wraps_positive_ids() {
        let registry = NotificationRouteRegistry::new();
        assert!(registry.is_empty());

        let first_payload = sample_payload("host-ios", Some("acp-7"), Some("acp"), "approval");
        let second_payload =
            sample_payload("host-ios-2", Some("pty-3"), Some("pty"), "failure");

        let id1 = registry.register_payload(&first_payload);
        let id2 = registry.register_payload(&second_payload);
        assert_eq!(id1, 1);
        assert_eq!(id2, 2);
        assert_eq!(registry.len(), 2);

        // iOS ActiveNotification omits `extra`; resolve_action_route falls back to registry by ID.
        let empty_extras = HashMap::new();
        assert_eq!(
            resolve_action_route(&empty_extras, id1, &registry),
            Some(LocalNotificationRoute {
                host_id: "host-ios".to_owned(),
                session_id: Some("acp-7".to_owned()),
                session_kind: Some("acp".to_owned()),
                kind: "approval".to_owned(),
            })
        );
        assert_eq!(
            resolve_action_route(&empty_extras, id2, &registry),
            Some(LocalNotificationRoute {
                host_id: "host-ios-2".to_owned(),
                session_id: Some("pty-3".to_owned()),
                session_kind: Some("pty".to_owned()),
                kind: "failure".to_owned(),
            })
        );

        // Non-positive sentinel IDs (e.g. iOS `-1`) and unknown IDs resolve to None.
        assert_eq!(resolve_action_route(&empty_extras, -1, &registry), None);
        assert_eq!(resolve_action_route(&empty_extras, 0, &registry), None);
        assert_eq!(resolve_action_route(&empty_extras, 999, &registry), None);

        // Verify safe wrap-around from i32::MAX back to 1 (never negative or zero).
        {
            let mut state = registry.state.lock().expect("lock state");
            state.next_id = i32::MAX;
        }
        let max_id = registry.register_payload(&sample_payload(
            "host-wrap-max",
            Some("acp-max"),
            Some("acp"),
            "completed",
        ));
        let wrapped_id = registry.register_payload(&sample_payload(
            "host-wrap-one",
            Some("acp-one"),
            Some("acp"),
            "completed",
        ));
        assert_eq!(max_id, i32::MAX);
        assert_eq!(wrapped_id, 1);
        assert_eq!(
            registry.lookup(max_id).map(|r| r.host_id),
            Some("host-wrap-max".to_owned())
        );
        assert_eq!(
            registry.lookup(wrapped_id).map(|r| r.host_id),
            Some("host-wrap-one".to_owned())
        );
    }

    #[test]
    fn route_registry_evicts_oldest_entries_fifo_at_128_cap() {
        let registry = NotificationRouteRegistry::new();
        let total = MAX_NOTIFICATION_ROUTE_ENTRIES + 7;

        for idx in 1..=total {
            let payload = sample_payload(
                &format!("host-{idx}"),
                Some(&format!("acp-{idx}")),
                Some("acp"),
                "approval",
            );
            let allocated = registry.register_payload(&payload);
            assert_eq!(allocated, idx as i32);
        }

        assert_eq!(registry.len(), MAX_NOTIFICATION_ROUTE_ENTRIES);

        // First 7 entries must have been evicted in FIFO order.
        for evicted_id in 1..=7 {
            assert_eq!(registry.lookup(evicted_id), None);
        }

        // Remaining 128 entries (8..=135) must remain resolvable.
        for kept_id in 8..=(total as i32) {
            let route = registry
                .lookup(kept_id)
                .expect("kept entry within 128-entry cap");
            assert_eq!(route.host_id, format!("host-{kept_id}"));
            assert_eq!(route.session_id.as_deref(), Some(format!("acp-{kept_id}").as_str()));
        }
    }

    #[test]
    fn resolve_action_route_prefers_extras_over_registry_fallback() {
        let registry = NotificationRouteRegistry::new();
        let notif_id = registry.register_payload(&sample_payload(
            "host-fallback",
            Some("acp-fallback"),
            Some("acp"),
            "approval",
        ));

        let mut extras = HashMap::new();
        extras.insert("hostId".to_owned(), Value::String("host-from-extra".to_owned()));
        extras.insert("sessionId".to_owned(), Value::String("pty-extra".to_owned()));
        extras.insert("sessionKind".to_owned(), Value::String("pty".to_owned()));
        extras.insert("category".to_owned(), Value::String("failure".to_owned()));

        assert_eq!(
            resolve_action_route(&extras, notif_id, &registry),
            Some(LocalNotificationRoute {
                host_id: "host-from-extra".to_owned(),
                session_id: Some("pty-extra".to_owned()),
                session_kind: Some("pty".to_owned()),
                kind: "failure".to_owned(),
            })
        );

        // If extras lacks a valid hostId, fall back cleanly to the registered route.
        let mut incomplete_extras = HashMap::new();
        incomplete_extras.insert("hostId".to_owned(), Value::String("   ".to_owned()));
        assert_eq!(
            resolve_action_route(&incomplete_extras, notif_id, &registry),
            Some(LocalNotificationRoute {
                host_id: "host-fallback".to_owned(),
                session_id: Some("acp-fallback".to_owned()),
                session_kind: Some("acp".to_owned()),
                kind: "approval".to_owned(),
            })
        );
    }

    #[test]
    fn parses_desensitized_deep_link_urls_and_ignores_fragments() {
        let route = route_from_deep_link_url(
            "https://mac.tailnet.ts.net/?hostId=host-123&sessionId=acp-9&sessionKind=acp&kind=approval#pair=SECRET",
        )
        .expect("parse deep link");
        assert_eq!(route.host_id, "host-123");
        assert_eq!(route.session_id.as_deref(), Some("acp-9"));
        assert_eq!(route.session_kind.as_deref(), Some("acp"));
        assert_eq!(route.kind, "approval");

        let native_route =
            route_from_deep_link_url("cliora-mobile://open?hostId=host-456&sessionId=pty-2")
                .expect("parse native deep link");
        assert_eq!(native_route.host_id, "host-456");
        assert_eq!(native_route.session_id.as_deref(), Some("pty-2"));
        assert_eq!(native_route.kind, "deep_link");

        assert!(route_from_deep_link_url("https://mac.tailnet.ts.net/#pair=ONLY_PAIR").is_none());
    }

    #[test]
    fn localized_os_notifications_cover_all_five_event_kinds_without_plaintext_leakage() {
        let cases_zh = [
            ("approval", "等待权限审批"),
            ("answer", "等待表单 / 回答"),
            ("failure", "任务执行失败"),
            ("completed", "任务已完成"),
            ("secret_desktop_only", "需回桌面端审批密钥"),
            ("unknown_kind", "有待处理动态，请打开查看"),
        ];
        for (kind, expected_body) in cases_zh {
            let (title, body) = build_desensitized_os_notification(
                Some("Work Mac {{cliora-secret:abc-123}}"),
                kind,
                Some("zh"),
                None,
            );
            assert_eq!(title, "Cliora · Work Mac");
            assert_eq!(body, expected_body);
            assert!(!title.contains("cliora-secret"));
            assert!(!body.contains("cliora-secret"));
        }

        let cases_en = [
            ("approval", "Waiting for approval"),
            ("answer", "Waiting for your answer"),
            ("failure", "Task failed"),
            ("completed", "Task completed"),
            ("secret_desktop_only", "Desktop secret approval required"),
            ("info", "Open Cliora to review activity."),
        ];
        for (kind, expected_body) in cases_en {
            let (title, body) = build_desensitized_os_notification(
                Some("Studio\nBox"),
                kind,
                Some("en-US"),
                None,
            );
            assert_eq!(title, "Cliora · Studio Box");
            assert_eq!(body, expected_body);
            assert!(!title.contains('\n'));
        }

        // Empty host name falls back cleanly to "Cliora".
        let (title, body) = build_desensitized_os_notification(Some("  "), "approval", Some("zh-CN"), None);
        assert_eq!(title, "Cliora");
        assert_eq!(body, "等待权限审批");

        // Context locale propagates onto dispatched LocalNotificationPayload.
        let recorder = Arc::new(RecordingNotificationDispatcher::new());
        let router = NotificationRouter::new(recorder.clone());
        router.set_context(
            serde_json::from_value(json!({
                "mutedByHost": {},
                "focusedHostId": null,
                "focusedSessionId": null,
                "locale": "zh"
            }))
            .unwrap(),
        );
        assert!(router.dispatch_manual(
            "host-1",
            "MacBook",
            "approval",
            "Run rm -rf / {{cliora-secret:xyz}}",
            "code diff +SECRET=123",
            Some("acp-1".to_owned()),
            Some("acp"),
        ));
        let sent = recorder.take_all();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].locale.as_deref(), Some("zh"));
        let (os_title, os_body) = build_desensitized_os_notification(
            Some(&sent[0].host_name),
            &sent[0].kind,
            sent[0].locale.as_deref(),
            sent[0].session_name.as_deref(),
        );
        assert_eq!(os_title, "Cliora · MacBook");
        assert_eq!(os_body, "等待权限审批");
        assert!(!os_body.contains("SECRET=123"));
        assert!(!os_title.contains("rm -rf"));
    }
}
