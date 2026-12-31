//! Attention hub: one place that turns the workbench's shared task state into
//! tray rows, a badge, system notifications and a global "next attention" jump.
//!
//! The frontend owns the task state; this module never infers a CLI state. It
//! only stores the latest display snapshot, de-duplicates events, and applies the
//! saved notification policy. Nothing here persists to the database.

use std::collections::HashSet;
use std::hash::{Hash, Hasher};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use chrono::{DateTime, Local, Months, NaiveDate, TimeZone, Timelike, Utc};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::{NotificationExt, PermissionState};

use crate::commands;
use crate::domain::NotificationPreferences;

/// Display snapshots are bounded so a broken frontend cannot build an endless
/// tray menu or notification burst.
pub const MAX_SESSIONS: usize = 64;
const MAX_ID: usize = 200;
const MAX_TOOL: usize = 64;
const MAX_TITLE: usize = 120;
const MAX_PLACE: usize = 120;
const MAX_LABEL: usize = 80;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AttentionReason {
    Approval,
    Answer,
    Failure,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionSession {
    pub session_id: String,
    #[serde(default)]
    pub target_id: Option<String>,
    #[serde(default)]
    pub tool_id: String,
    #[serde(default)]
    pub tool_name: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub place: String,
    #[serde(default)]
    pub running: bool,
    #[serde(default)]
    pub reason: Option<AttentionReason>,
    #[serde(default)]
    pub since_ms: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionSnapshot {
    #[serde(default)]
    pub sessions: Vec<AttentionSession>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationStatus {
    /// `granted`, `denied` or `unknown`.
    pub permission: &'static str,
    /// `number`, `dot` or `menu`: what the platform can actually show.
    pub badge: &'static str,
    pub shortcut_registered: bool,
    pub shortcut_error: Option<String>,
    pub tray_available: bool,
    pub last_error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionOpenPayload {
    pub session_id: String,
    pub target_id: Option<String>,
}

/// Suppliers report the reset time of one window with a few seconds of difference between reads.
/// The same value as `PERIOD_DRIFT_MS` in `src/lib/quotaAlerts.ts`, which matches closed alerts.
const PERIOD_DRIFT_MS: i64 = 120_000;
const MAX_QUOTA_PERIODS: usize = 512;

/// An alert key without its period, and when that period ends in Unix milliseconds. A key whose
/// period cannot be read is its own id, which leaves an exact match.
#[derive(Debug, PartialEq)]
struct QuotaPeriod {
    id: String,
    end: Option<i64>,
}

impl QuotaPeriod {
    fn of(key: &str) -> Self {
        key.match_indices(':')
            .find_map(|(at, _)| {
                let end = period_end(&key[at + 1..], key.starts_with("budget:"))?;
                Some(Self { id: key[..at].to_owned(), end: Some(end) })
            })
            .unwrap_or_else(|| Self { id: key.to_owned(), end: None })
    }

    fn same(&self, other: &Self) -> bool {
        self.id == other.id
            && match (self.end, other.end) {
                (Some(a), Some(b)) => a.abs_diff(b) <= PERIOD_DRIFT_MS as u64,
                (a, b) => a == b,
            }
    }
}

/// A reset time, or the end of the day or month that `usage::scheduler` puts in a key: budgets
/// follow the local calendar, a quota without a reset time the UTC day.
fn period_end(text: &str, local: bool) -> Option<i64> {
    if let Ok(time) = DateTime::parse_from_rfc3339(text) {
        return Some(time.timestamp_millis());
    }
    let next = match text.len() {
        10 => NaiveDate::parse_from_str(text, "%Y-%m-%d").ok()?.succ_opt()?,
        7 => NaiveDate::parse_from_str(&format!("{text}-01"), "%Y-%m-%d").ok()?.checked_add_months(Months::new(1))?,
        _ => return None,
    }
    .and_hms_opt(0, 0, 0)?;
    let end = local.then(|| Local.from_local_datetime(&next).earliest()).flatten().map(|time| time.timestamp_millis());
    Some(end.unwrap_or_else(|| next.and_utc().timestamp_millis()))
}

pub struct AttentionState {
    snapshot: Mutex<Vec<AttentionSession>>,
    seen: Mutex<HashSet<String>>,
    primed: AtomicBool,
    last_opened: Mutex<Option<String>>,
    completed: Mutex<HashSet<String>>,
    quota_alert_seen: Mutex<Vec<QuotaPeriod>>,
    shortcut_registered: AtomicBool,
    shortcut_error: Mutex<Option<String>>,
    last_error: Mutex<Option<String>>,
}

impl Default for AttentionState {
    fn default() -> Self {
        Self {
            snapshot: Mutex::new(Vec::new()),
            seen: Mutex::new(HashSet::new()),
            primed: AtomicBool::new(false),
            last_opened: Mutex::new(None),
            completed: Mutex::new(HashSet::new()),
            quota_alert_seen: Mutex::new(Vec::new()),
            shortcut_registered: AtomicBool::new(false),
            shortcut_error: Mutex::new(None),
            last_error: Mutex::new(None),
        }
    }
}

impl AttentionState {
    pub fn sessions(&self) -> Vec<AttentionSession> {
        self.snapshot
            .lock()
            .map(|current| current.clone())
            .unwrap_or_default()
    }

    fn replace(&self, sessions: Vec<AttentionSession>) {
        if let Ok(mut current) = self.snapshot.lock() {
            *current = sessions;
        }
    }

    fn set_error(&self, message: Option<String>) {
        if let Ok(mut current) = self.last_error.lock() {
            *current = message;
        }
    }

    /// Applies a sanitized, ordered session snapshot to in-memory state,
    /// returning newly seen attention sessions plus `(attention_count, running_count)`.
    /// Never nests locks and performs no DB or notification I/O.
    pub(crate) fn apply_snapshot(
        &self,
        sessions: Vec<AttentionSession>,
    ) -> (Vec<AttentionSession>, usize, usize) {
        let attention: Vec<AttentionSession> = sessions
            .iter()
            .filter(|session| session.reason.is_some())
            .cloned()
            .collect();
        let attention_count = attention.len();
        let running_count = sessions
            .iter()
            .filter(|session| session.running && session.reason.is_none())
            .count();

        let current_keys: HashSet<String> = attention.iter().map(dedup_key).collect();
        let mut to_notify = Vec::new();
        if let Ok(mut seen) = self.seen.lock() {
            let first = !self.primed.swap(true, Ordering::SeqCst);
            seen.retain(|key| current_keys.contains(key));
            for session in &attention {
                let key = dedup_key(session);
                if seen.insert(key) && !first {
                    to_notify.push(session.clone());
                }
            }
        }

        if let Ok(mut last) = self.last_opened.lock() {
            let keep = last
                .as_ref()
                .is_none_or(|id| sessions.iter().any(|session| &session.session_id == id));
            if !keep {
                *last = None;
            }
        }

        self.replace(sessions);
        (to_notify, attention_count, running_count)
    }

    pub(crate) fn record_completed(&self, key: &str) -> Result<bool, String> {
        let mut seen = self
            .completed
            .lock()
            .map_err(|_| "注意力状态暂不可用".to_owned())?;
        if !seen.insert(key.to_owned()) {
            return Ok(false);
        }
        if seen.len() > 512 {
            seen.clear();
        }
        Ok(true)
    }

    /// Deduplicates quota & budget alerts within the same reset/day/month period.
    pub(crate) fn record_quota_alert(&self, key: &str) -> Result<bool, String> {
        self.record_quota_alert_at(key, Utc::now().timestamp_millis())
    }

    fn record_quota_alert_at(&self, key: &str, now: i64) -> Result<bool, String> {
        let mut seen = self
            .quota_alert_seen
            .lock()
            .map_err(|_| "注意力状态暂不可用".to_owned())?;
        let period = QuotaPeriod::of(key);
        // The first time stays the reference, so that small steps never add up to a new period.
        if seen.iter().any(|known| known.same(&period)) {
            return Ok(false);
        }
        if seen.len() >= MAX_QUOTA_PERIODS {
            seen.retain(|known| known.end.is_none_or(|end| end + PERIOD_DRIFT_MS >= now));
            let extra = (seen.len() + 1).saturating_sub(MAX_QUOTA_PERIODS);
            seen.drain(..extra);
        }
        seen.push(period);
        Ok(true)
    }
}

fn clean(text: &str, limit: usize) -> String {
    text.chars()
        .filter(|value| !value.is_control())
        .take(limit)
        .collect::<String>()
        .trim()
        .to_owned()
}

fn sanitize(mut session: AttentionSession) -> Option<AttentionSession> {
    session.session_id = clean(&session.session_id, MAX_ID);
    if session.session_id.is_empty() {
        return None;
    }
    session.target_id = session
        .target_id
        .map(|value| clean(&value, MAX_ID))
        .filter(|value| !value.is_empty());
    session.tool_id = clean(&session.tool_id, MAX_TOOL);
    session.tool_name = clean(&session.tool_name, MAX_TOOL);
    session.title = clean(&session.title, MAX_TITLE);
    session.place = clean(&session.place, MAX_PLACE);
    Some(session)
}

/// Keep the oldest attention items first; running rows follow in a stable order.
fn ordered(mut sessions: Vec<AttentionSession>) -> Vec<AttentionSession> {
    sessions.sort_by(|left, right| {
        let attention = right.reason.is_some().cmp(&left.reason.is_some());
        attention
            .then_with(|| left.since_ms.cmp(&right.since_ms))
            .then_with(|| left.session_id.cmp(&right.session_id))
    });
    sessions
}

fn dedup_key(session: &AttentionSession) -> String {
    format!(
        "{}:{:?}:{}",
        session.session_id,
        session.reason,
        session.since_ms
    )
}

fn event_allows(preferences: &NotificationPreferences, reason: AttentionReason) -> bool {
    match reason {
        AttentionReason::Failure => preferences.failure,
        AttentionReason::Approval | AttentionReason::Answer => preferences.needs_you,
    }
}

fn focused(app: &AppHandle) -> bool {
    app.get_webview_window("main")
        .and_then(|window| window.is_focused().ok())
        .unwrap_or(false)
}

fn notification_settings_and_language(app: &AppHandle) -> (NotificationPreferences, String) {
    commands::app_database(app)
        .and_then(|database| database.preferences().ok())
        .map(|saved| {
            let language = saved.language.unwrap_or_else(|| "zh".to_owned());
            (saved.notifications, language)
        })
        .unwrap_or_else(|| (NotificationPreferences::default(), "zh".to_owned()))
}

fn preferences(app: &AppHandle) -> NotificationPreferences {
    commands::app_database(app)
        .and_then(|database| database.preferences().ok())
        .map(|saved| saved.notifications)
        .unwrap_or_default()
}

fn parse_hm(value: &str) -> Option<(u32, u32)> {
    let (hour, minute) = value.split_once(':')?;
    if hour.len() != 2 || minute.len() != 2 {
        return None;
    }
    let hour: u32 = hour.parse().ok()?;
    let minute: u32 = minute.parse().ok()?;
    (hour < 24 && minute < 60).then_some((hour, minute))
}

/// A start equal to the end is treated as "not configured", never as all day.
pub fn within_dnd(preferences: &NotificationPreferences, now: chrono::NaiveTime) -> bool {
    if !preferences.dnd_enabled {
        return false;
    }
    let Some((start_hour, start_minute)) = parse_hm(&preferences.dnd_start) else {
        return false;
    };
    let Some((end_hour, end_minute)) = parse_hm(&preferences.dnd_end) else {
        return false;
    };
    if start_hour == end_hour && start_minute == end_minute {
        return false;
    }
    let now_minutes = now.hour() * 60 + now.minute();
    let start = start_hour * 60 + start_minute;
    let end = end_hour * 60 + end_minute;
    if start < end {
        now_minutes >= start && now_minutes < end
    } else {
        now_minutes >= start || now_minutes < end
    }
}

fn reason_title(reason: AttentionReason, language: &str) -> &'static str {
    match (reason, language) {
        (AttentionReason::Approval, "en") => "Waiting for approval",
        (AttentionReason::Approval, _) => "等待批准",
        (AttentionReason::Answer, "en") => "Waiting for your answer",
        (AttentionReason::Answer, _) => "等待回答",
        (AttentionReason::Failure, "en") => "Run failed",
        (AttentionReason::Failure, _) => "运行失败",
    }
}

/// The name the session list shows, so a notification and its row read alike.
fn display_name(session: &AttentionSession) -> &str {
    [&session.title, &session.tool_name, &session.tool_id]
        .into_iter()
        .find(|name| !name.is_empty())
        .map_or("", String::as_str)
}

fn notification_title(session: &AttentionSession, language: &str) -> String {
    let name = display_name(session);
    if language == "en" {
        format!("{name} needs you")
    } else {
        format!("{name} · 需要你")
    }
}

fn notification_body(session: &AttentionSession, language: &str) -> String {
    let reason = session
        .reason
        .map(|value| reason_title(value, language))
        .unwrap_or_default();
    if session.place.is_empty() {
        reason.to_owned()
    } else {
        format!("{} · {reason}", session.place)
    }
}

fn completion_title(session: &AttentionSession, language: &str) -> String {
    let name = display_name(session);
    if language == "en" {
        format!("{name} finished a turn")
    } else {
        format!("{name} · 一轮已完成")
    }
}

fn notification_id(key: &str) -> i32 {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    key.hash(&mut hasher);
    (hasher.finish() % i32::MAX as u64) as i32 + 1
}

fn show_notification(
    app: &AppHandle,
    id: i32,
    title: &str,
    body: &str,
    session_id: &str,
    target_id: Option<&str>,
    sound: bool,
) {
    let mut builder = app
        .notification()
        .builder()
        .id(id)
        .title(title)
        .body(body)
        .extra("sessionId", session_id);
    if let Some(target) = target_id {
        builder = builder.extra("targetId", target);
    }
    if sound {
        builder = builder.sound("default");
    }
    match builder.show() {
        Ok(()) => {
            if let Some(state) = app.try_state::<AttentionState>() {
                state.set_error(None);
            }
        }
        Err(error) => {
            if let Some(state) = app.try_state::<AttentionState>() {
                state.set_error(Some(error.to_string()));
            }
        }
    }
}

fn notify_if_needed(
    app: &AppHandle,
    preferences: &NotificationPreferences,
    language: &str,
    session: &AttentionSession,
    is_focused: bool,
) {
    let Some(reason) = session.reason else {
        return;
    };
    if !preferences.enabled || !event_allows(preferences, reason) {
        return;
    }
    if is_focused || within_dnd(preferences, Local::now().time()) {
        return;
    }
    let key = dedup_key(session);
    show_notification(
        app,
        notification_id(&key),
        &notification_title(session, language),
        &notification_body(session, language),
        &session.session_id,
        session.target_id.as_deref(),
        preferences.sound,
    );
}

/// Marks every quota and budget notification; its value is the view that explains it.
const QUOTA_VIEW: &str = "quotaView";

/// What a quota notification carries for its click. A budget has no CLI, and a third-party
/// quota may have none, so the view is always named.
fn quota_extras(alert: &crate::usage::QuotaAlert) -> Vec<(&'static str, String)> {
    // A budget is about spending, which the usage report shows; the quota view has no amounts of it.
    let view = if alert.kind.ends_with("_budget") { "usage" } else { "quota" };
    let mut extras = vec![(QUOTA_VIEW, view.to_owned())];
    if let Some(tool_id) = &alert.tool_id {
        extras.push(("quotaToolId", tool_id.clone()));
    }
    extras
}

#[derive(Debug, PartialEq)]
enum ClickTarget {
    Session { session_id: String, target_id: Option<String> },
    /// Payload of `cliora:tray-repair`.
    Quota(serde_json::Value),
    Main,
}

fn click_target(extra: &std::collections::HashMap<String, serde_json::Value>) -> ClickTarget {
    let text = |key: &str| extra.get(key).and_then(|value| value.as_str()).map(str::to_owned);
    if let Some(session_id) = text("sessionId") {
        return ClickTarget::Session { session_id, target_id: text("targetId") };
    }
    let tool_id = text("quotaToolId");
    // Notifications sent before the view was named carry the CLI alone, and all of them were quotas.
    match text(QUOTA_VIEW).or_else(|| tool_id.as_ref().map(|_| "quota".to_owned())) {
        Some(view) => ClickTarget::Quota(serde_json::json!({
            "page": "connections",
            "resourceView": view,
            "toolId": tool_id,
        })),
        None => ClickTarget::Main,
    }
}

pub fn install(app: &AppHandle) {
    let handle = app.clone();
    if let Err(error) = app.notification().on_action(move |action| {
        if action.action_id() != "tap" {
            return;
        }
        let Some(active) = action.notification() else {
            crate::tray::show_main(&handle);
            return;
        };
        match click_target(active.extra()) {
            ClickTarget::Session { session_id, target_id } => open_session(&handle, &session_id, target_id),
            ClickTarget::Quota(payload) => {
                crate::tray::show_main(&handle);
                let _ = handle.emit("cliora:tray-repair", payload);
            }
            ClickTarget::Main => crate::tray::show_main(&handle),
        }
    }) {
        if let Some(state) = app.try_state::<AttentionState>() {
            state.set_error(Some(error.to_string()));
        }
    }
}

pub fn sync(app: &AppHandle, snapshot: AttentionSnapshot) {
    let mut sessions: Vec<AttentionSession> = snapshot
        .sessions
        .into_iter()
        .filter_map(sanitize)
        .take(MAX_SESSIONS)
        .collect();
    sessions = ordered(sessions);

    if let Some(state) = app.try_state::<AttentionState>() {
        let (to_notify, attention_count, running_count) = state.apply_snapshot(sessions);

        // Perform DB reads, system notifications, badge updates, and tray refresh
        // strictly outside all AttentionState locks.
        if !to_notify.is_empty() {
            let (saved, lang) = notification_settings_and_language(app);
            let is_focused = focused(app);
            for session in &to_notify {
                notify_if_needed(app, &saved, &lang, session, is_focused);
            }
        }

        update_badge_with_counts(app, attention_count, running_count);
    }

    crate::tray::schedule_refresh(app);
}

/// Compute the unfocused desktop Dock badge count from live backend blocking
/// items plus desktop-tracked unread failures (deduplicated by session ID).
pub(crate) fn unfocused_badge_count(
    blocking_count: usize,
    blocking_session_ids: &HashSet<String>,
    desktop_sessions: &[AttentionSession],
) -> usize {
    let unread_failures = desktop_sessions
        .iter()
        .filter(|session| {
            session.reason == Some(AttentionReason::Failure)
                && !blocking_session_ids.contains(&session.session_id)
        })
        .count();
    blocking_count + unread_failures
}

/// Re-sync the desktop Dock badge and tray tooltip from desktop-authoritative
/// `AttentionState` (for example, immediately when the main window gains focus).
pub fn reconcile_badge(app: &AppHandle) {
    let (attention, running) = tray_rows(app);
    update_badge_with_counts(app, attention.len(), running.len());
    crate::tray::schedule_refresh(app);
}

/// Sync desktop tray badge counts from backend-authoritative blocking attention
/// when the desktop main window is hidden in tray or unfocused (R8).
pub(crate) fn sync_backend_badge(app: &AppHandle, _attention_count: usize, _running_count: usize) {
    if focused(app) {
        return;
    }
    let (blocking_count, blocking_session_ids, running_count) =
        crate::mobile_remote::attention::collect_desktop_blocking_badge_state();
    let desktop_sessions = app
        .try_state::<AttentionState>()
        .map(|state| state.sessions())
        .unwrap_or_default();
    let total_count =
        unfocused_badge_count(blocking_count, &blocking_session_ids, &desktop_sessions);
    update_badge_with_counts(app, total_count, running_count);
    crate::tray::schedule_refresh(app);
}

pub fn notify_completed(
    app: &AppHandle,
    session_id: &str,
    target_id: Option<&str>,
    tool_name: &str,
    place: &str,
    completed_at_ms: u64,
) -> Result<(), String> {
    let (saved, lang) = notification_settings_and_language(app);
    if !saved.enabled || !saved.completed {
        return Ok(());
    }
    if focused(app) || within_dnd(&saved, Local::now().time()) {
        return Ok(());
    }
    let key = format!("complete:{session_id}:{completed_at_ms}");
    if let Some(state) = app.try_state::<AttentionState>() {
        if !state.record_completed(&key)? {
            return Ok(());
        }
    }
    let session = AttentionSession {
        session_id: session_id.to_owned(),
        target_id: target_id.map(str::to_owned),
        tool_id: String::new(),
        tool_name: clean(tool_name, MAX_TOOL),
        title: String::new(),
        place: clean(place, MAX_PLACE),
        running: true,
        reason: None,
        since_ms: completed_at_ms,
    };
    let body = if place.trim().is_empty() {
        if lang == "en" { "Turn completed".to_owned() } else { "一轮已完成".to_owned() }
    } else {
        format!("{place} · {}", if lang == "en" { "Turn completed" } else { "一轮已完成" })
    };
    show_notification(
        app,
        notification_id(&key),
        &completion_title(&session, &lang),
        &body,
        session_id,
        target_id,
        saved.sound,
    );
    Ok(())
}

/// Emits a deduplicated in-app quota/budget alert event and (when not within
/// DND and window is unfocused) sends a desktop notification through the shared
/// attention notification channel. Returns `Ok(true)` if the alert was newly
/// dispatched in this period.
pub fn notify_quota_alert(
    app: &AppHandle,
    alert: &crate::usage::QuotaAlert,
) -> Result<bool, String> {
    let (saved, _lang) = notification_settings_and_language(app);
    if !saved.enabled || !saved.quota_alerts_enabled {
        return Ok(false);
    }
    if within_dnd(&saved, Local::now().time()) {
        return Ok(false);
    }
    if let Some(state) = app.try_state::<AttentionState>() {
        if !state.record_quota_alert(&alert.key)? {
            return Ok(false);
        }
    }
    let _ = app.emit("cliora:quota-alert", alert);
    if !focused(app) {
        let mut builder = app
            .notification()
            .builder()
            .id(notification_id(&alert.key))
            .title(&alert.title)
            .body(&alert.detail);
        for (key, value) in quota_extras(alert) {
            builder = builder.extra(key, value);
        }
        if saved.sound {
            builder = builder.sound("default");
        }
        match builder.show() {
            Ok(()) => {
                if let Some(state) = app.try_state::<AttentionState>() {
                    state.set_error(None);
                }
            }
            Err(error) => {
                if let Some(state) = app.try_state::<AttentionState>() {
                    state.set_error(Some(error.to_string()));
                }
            }
        }
    }
    Ok(true)
}

fn attention_sessions(app: &AppHandle) -> Vec<AttentionSession> {
    app.try_state::<AttentionState>()
        .map(|state| {
            state
                .sessions()
                .into_iter()
                .filter(|session| session.reason.is_some())
                .collect()
        })
        .unwrap_or_default()
}

fn known(app: &AppHandle, session_id: &str) -> bool {
    app.try_state::<AttentionState>()
        .map(|state| state.sessions().iter().any(|session| session.session_id == session_id))
        .unwrap_or(false)
}

pub fn open_session(app: &AppHandle, session_id: &str, target_id: Option<String>) {
    crate::tray::show_main(app);
    if !known(app, session_id) {
        let _ = app.emit(
            "cliora:attention-stale",
            AttentionOpenPayload {
                session_id: session_id.to_owned(),
                target_id,
            },
        );
        return;
    }
    if let Some(state) = app.try_state::<AttentionState>() {
        if let Ok(mut last) = state.last_opened.lock() {
            *last = Some(session_id.to_owned());
        }
    }
    let _ = app.emit(
        "cliora:attention-open",
        AttentionOpenPayload {
            session_id: session_id.to_owned(),
            target_id,
        },
    );
}

pub fn open_next(app: &AppHandle) {
    let list = attention_sessions(app);
    if list.is_empty() {
        crate::tray::show_main(app);
        return;
    }
    let last = app
        .try_state::<AttentionState>()
        .and_then(|state| state.last_opened.lock().ok().and_then(|value| value.clone()));
    let position = last.as_deref().and_then(|id| {
        list.iter()
            .position(|session| session.session_id == id)
    });
    let index = match position {
        Some(position) => (position + 1) % list.len(),
        None => 0,
    };
    let session = &list[index];
    open_session(app, &session.session_id, session.target_id.clone());
}

pub fn show_all(app: &AppHandle) {
    crate::tray::show_main(app);
    let _ = app.emit("cliora:attention-show", ());
}

pub fn apply_settings(app: &AppHandle) {
    let saved = preferences(app);
    let result = if saved.enabled && saved.shortcut_enabled {
        register_shortcut(app, &saved.shortcut)
    } else {
        unregister_shortcut(app);
        Ok(())
    };
    if let Some(state) = app.try_state::<AttentionState>() {
        match result {
            Ok(()) => {
                state.shortcut_registered.store(saved.enabled && saved.shortcut_enabled, Ordering::SeqCst);
                if let Ok(mut error) = state.shortcut_error.lock() {
                    *error = None;
                }
            }
            Err(error) => {
                state.shortcut_registered.store(false, Ordering::SeqCst);
                if let Ok(mut current) = state.shortcut_error.lock() {
                    *current = Some(error);
                }
            }
        }
    }
    reconcile_badge(app);
}

fn register_shortcut(app: &AppHandle, accelerator: &str) -> Result<(), String> {
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};
    if accelerator.trim().is_empty() {
        return Err("快捷键不能为空".to_owned());
    }
    let shortcut: Shortcut = accelerator
        .parse()
        .map_err(|_| "快捷键格式无法识别".to_owned())?;
    let manager = app.global_shortcut();
    let _ = manager.unregister_all();
    manager
        .register(shortcut)
        .map_err(|error| format!("快捷键注册失败：{error}"))
}

fn unregister_shortcut(app: &AppHandle) {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
    let _ = app.global_shortcut().unregister_all();
}

pub fn status(app: &AppHandle) -> NotificationStatus {
    let permission = app
        .notification()
        .permission_state()
        .map(|state| match state {
            PermissionState::Granted => "granted",
            PermissionState::Denied => "denied",
            PermissionState::Prompt | PermissionState::PromptWithRationale => "unknown",
        })
        .unwrap_or("unknown");
    let (shortcut_registered, shortcut_error) = app
        .try_state::<AttentionState>()
        .map(|state| {
            (
                state.shortcut_registered.load(Ordering::SeqCst),
                state.shortcut_error.lock().ok().and_then(|value| value.clone()),
            )
        })
        .unwrap_or((false, None));
    let last_error = app
        .try_state::<AttentionState>()
        .and_then(|state| state.last_error.lock().ok().and_then(|value| value.clone()));
    NotificationStatus {
        permission,
        badge: badge_kind(),
        shortcut_registered,
        shortcut_error,
        tray_available: app
            .try_state::<crate::tray::TrayState>()
            .map(|state| state.is_available())
            .unwrap_or(false),
        last_error,
    }
}

pub fn request_permission(app: &AppHandle) -> Result<&'static str, String> {
    app.notification()
        .request_permission()
        .map(|state| match state {
            PermissionState::Granted => "granted",
            PermissionState::Denied => "denied",
            PermissionState::Prompt | PermissionState::PromptWithRationale => "unknown",
        })
        .map_err(|error| error.to_string())
}

const fn badge_kind() -> &'static str {
    if cfg!(target_os = "windows") {
        "dot"
    } else if cfg!(target_os = "macos") {
        "number"
    } else {
        "menu"
    }
}

fn update_badge_with_counts(app: &AppHandle, count: usize, running: usize) {
    if let Some(window) = app.get_webview_window("main") {
        let value = if count == 0 { None } else { Some(count as i64) };
        let _ = window.set_badge_count(value);
        #[cfg(target_os = "windows")]
        {
            let icon = (count > 0).then(overlay_icon);
            let _ = window.set_overlay_icon(icon);
        }
    }
    let tooltip = crate::tray::tooltip_text(count, running);
    crate::tray::update_tooltip(app, &tooltip);
}

#[cfg(target_os = "windows")]
fn overlay_icon() -> tauri::image::Image<'static> {
    const SIZE: u32 = 16;
    let mut rgba = vec![0_u8; (SIZE * SIZE * 4) as usize];
    let center = (SIZE as f32 - 1.0) / 2.0;
    for y in 0..SIZE {
        for x in 0..SIZE {
            let dx = x as f32 - center;
            let dy = y as f32 - center;
            if dx * dx + dy * dy <= 25.0 {
                let index = ((y * SIZE + x) * 4) as usize;
                rgba[index] = 216;
                rgba[index + 1] = 68;
                rgba[index + 2] = 56;
                rgba[index + 3] = 255;
            }
        }
    }
    tauri::image::Image::new_owned(rgba, SIZE, SIZE)
}

pub fn tray_rows(app: &AppHandle) -> (Vec<AttentionSession>, Vec<AttentionSession>) {
    let sessions = app
        .try_state::<AttentionState>()
        .map(|state| state.sessions())
        .unwrap_or_default();
    let attention: Vec<AttentionSession> = sessions
        .iter()
        .filter(|session| session.reason.is_some())
        .cloned()
        .collect();
    let running: Vec<AttentionSession> = sessions
        .iter()
        .filter(|session| session.running && session.reason.is_none())
        .cloned()
        .collect();
    (attention, running)
}

pub fn menu_label(session: &AttentionSession) -> String {
    let tool = if session.tool_name.is_empty() {
        &session.tool_id
    } else {
        &session.tool_name
    };
    let title = if session.title.is_empty() {
        &session.place
    } else {
        &session.title
    };
    let mut suffix = String::new();
    match session.reason {
        Some(reason) => {
            suffix.push_str(" · ");
            suffix.push_str(reason_title(reason, "zh"));
            if session.since_ms > 0 {
                let now = Local::now().timestamp_millis().max(0) as u64;
                let minutes = now.saturating_sub(session.since_ms) / 60_000;
                if minutes >= 1 {
                    suffix.push_str(&format!(" · 等待 {minutes} 分"));
                }
            }
        }
        None => suffix.push_str(" · 运行中"),
    }
    let prefix = format!("{tool} · ");
    let budget = MAX_LABEL.saturating_sub(prefix.chars().count() + suffix.chars().count() + 1);
    let head: String = title.chars().take(budget).collect();
    let ellipsis = if title.chars().count() > budget { "…" } else { "" };
    format!("{prefix}{head}{ellipsis}{suffix}")
        .chars()
        .take(MAX_LABEL)
        .collect()
}

pub fn attention_count(app: &AppHandle) -> usize {
    attention_sessions(app).len()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(id: &str, reason: Option<AttentionReason>, since: u64) -> AttentionSession {
        AttentionSession {
            session_id: id.into(),
            target_id: None,
            tool_id: "codex".into(),
            tool_name: "Codex".into(),
            title: id.into(),
            place: "repo".into(),
            running: true,
            reason,
            since_ms: since,
        }
    }

    fn clicked(kind: &str, tool_id: Option<&str>) -> ClickTarget {
        let extras = quota_extras(&crate::usage::QuotaAlert {
            key: "key".into(),
            kind: kind.into(),
            severity: "warning".into(),
            query_id: None,
            tool_id: tool_id.map(str::to_owned),
            profile_id: None,
            title: String::new(),
            detail: String::new(),
            remaining_pct: None,
            created_at: 0,
        });
        click_target(&extras.into_iter().map(|(key, value)| (key.to_owned(), value.into())).collect())
    }

    const HOUR: i64 = 3_600_000;

    fn at(ms: i64) -> String {
        DateTime::<Utc>::from_timestamp_millis(ms).unwrap().to_rfc3339()
    }

    #[test]
    fn a_reset_that_drifts_by_seconds_is_the_same_period() {
        let state = AttentionState::default();
        let reset = 1_800_000_000_000;
        let record = |kind: &str, end: i64| state.record_quota_alert_at(&format!("quota:{kind}:q:m:{}", at(end)), 0).unwrap();
        assert!(record("low", reset));
        assert!(!record("low", reset + 3_000));
        assert!(!record("low", reset - PERIOD_DRIFT_MS));
        assert!(!record("low", reset + PERIOD_DRIFT_MS));
        // Measured from the first time, not from the last repeat.
        assert!(record("low", reset + PERIOD_DRIFT_MS + 1_000));
        // Low and running out are two alerts, and the next five-hour window is news again.
        assert!(record("depletion", reset));
        assert!(!record("depletion", reset + 1_000));
        assert!(record("low", reset + 5 * HOUR));
    }

    #[test]
    fn a_period_is_read_from_every_key_format() {
        let utc = |text: &str| Some(DateTime::parse_from_rfc3339(text).unwrap().timestamp_millis());
        let end = |key: &str| QuotaPeriod::of(key).end;
        assert_eq!(QuotaPeriod::of("quota:low:q:a:b:2027-01-01T08:00:00+08:00"), QuotaPeriod { id: "quota:low:q:a:b".into(), end: utc("2027-01-01T00:00:00Z") });
        assert_eq!(end("quota:low:q:m:2027-01-01T00:00:00.250Z"), utc("2027-01-01T00:00:00.250Z"));
        assert_eq!(end("quota:low:q:m:2027-01-01"), utc("2027-01-02T00:00:00Z"));
        let midnight = |month, day| Local.with_ymd_and_hms(2027, month, day, 0, 0, 0).earliest().map(|time| time.timestamp_millis());
        assert_eq!(end("budget:daily:2027-01-31"), midnight(2, 1));
        assert_eq!(end("budget:monthly:2027-01"), midnight(2, 1));

        let state = AttentionState::default();
        for key in ["budget:daily:2027-01-30", "budget:daily:2027-01-31", "budget:monthly:2027-01", "budget:monthly:2027-02"] {
            assert!(state.record_quota_alert_at(key, 0).unwrap(), "{key}");
            assert!(!state.record_quota_alert_at(key, 0).unwrap(), "{key}");
        }
    }

    #[test]
    fn a_key_without_a_readable_period_matches_exactly() {
        let state = AttentionState::default();
        for key in ["odd", "quota:low:q:m:soon", "quota:low:q:m:2027-13-01", "quota:low:q:m:2027-13-02", "quota:low:q:m:"] {
            assert_eq!(QuotaPeriod::of(key), QuotaPeriod { id: key.into(), end: None });
            assert!(state.record_quota_alert_at(key, 0).unwrap());
            assert!(!state.record_quota_alert_at(key, 0).unwrap());
        }
    }

    #[test]
    fn a_full_record_forgets_ended_periods_first_and_then_the_oldest() {
        let state = AttentionState::default();
        let now = 1_800_000_000_000;
        let key = |id: usize, end: i64| format!("quota:low:q{id}:m:{}", at(end));
        let current = key(0, now + HOUR);
        assert!(state.record_quota_alert_at(&current, now).unwrap());
        for id in 1..MAX_QUOTA_PERIODS {
            assert!(state.record_quota_alert_at(&key(id, now - HOUR), now).unwrap());
        }
        // The current period is the oldest entry, and it survives the ended ones.
        assert!(state.record_quota_alert_at(&key(1000, now + HOUR), now).unwrap());
        assert!(!state.record_quota_alert_at(&current, now).unwrap());
        assert_eq!(state.quota_alert_seen.lock().unwrap().len(), 2);

        for id in 2000..2000 + MAX_QUOTA_PERIODS - 1 {
            assert!(state.record_quota_alert_at(&key(id, now + HOUR), now).unwrap());
        }
        assert_eq!(state.quota_alert_seen.lock().unwrap().len(), MAX_QUOTA_PERIODS);
        assert!(!state.record_quota_alert_at(&key(1000, now + HOUR), now).unwrap());
        assert!(state.record_quota_alert_at(&current, now).unwrap(), "only the oldest gave way");
    }

    #[test]
    fn a_quota_notification_names_its_view_with_and_without_a_cli() {
        let payload = |view: &str, tool: Option<&str>| {
            ClickTarget::Quota(serde_json::json!({ "page": "connections", "resourceView": view, "toolId": tool }))
        };
        assert_eq!(clicked("low_remaining", Some("codex")), payload("quota", Some("codex")));
        assert_eq!(clicked("depletion_risk", None), payload("quota", None));
        assert_eq!(clicked("daily_budget", None), payload("usage", None));
        assert_eq!(clicked("monthly_budget", None), payload("usage", None));
    }

    #[test]
    fn a_quota_notification_from_before_the_view_was_named_opens_the_quota() {
        let extra = [("quotaToolId".to_owned(), "codex".into())].into();
        assert_eq!(click_target(&extra), ClickTarget::Quota(serde_json::json!({ "page": "connections", "resourceView": "quota", "toolId": "codex" })));
    }

    #[test]
    fn a_session_notification_still_opens_its_session() {
        let extra = [("sessionId".to_owned(), "s1".into()), ("targetId".to_owned(), "host".into())].into();
        assert_eq!(click_target(&extra), ClickTarget::Session { session_id: "s1".into(), target_id: Some("host".into()) });
        assert_eq!(click_target(&Default::default()), ClickTarget::Main);
    }

    #[test]
    fn concurrent_attention_sync_completed_and_tray_status_never_deadlock() {
        use std::sync::{mpsc, Arc};
        use std::time::Duration;

        let attention = Arc::new(AttentionState::default());
        let tray = Arc::new(crate::tray::TrayState::default());
        let (tx, rx) = mpsc::channel();
        let iterations = 200;
        let worker_count = 8;

        for worker in 0..3 {
            let attention = Arc::clone(&attention);
            let tray = Arc::clone(&tray);
            let tx = tx.clone();
            std::thread::spawn(move || {
                for step in 0..iterations {
                    let mut rows = vec![session(
                        &format!("s-{worker}-{}", step % 5),
                        (step % 2 == 0).then_some(AttentionReason::Approval),
                        step as u64,
                    )];
                    if step % 3 == 0 {
                        rows.push(session(&format!("run-{worker}"), None, step as u64));
                    }
                    let (to_notify, _, _) = attention.apply_snapshot(rows);
                    if !to_notify.is_empty() {
                        attention.set_error(None);
                    }
                    let _ = tray.status();
                }
                let _ = tx.send(());
            });
        }

        for worker in 0..2 {
            let attention = Arc::clone(&attention);
            let tx = tx.clone();
            std::thread::spawn(move || {
                for step in 0..iterations {
                    let key = format!("complete:w{worker}:{step}");
                    assert!(attention.record_completed(&key).unwrap());
                    // Duplicate within the same bucket is rejected (unless the
                    // >512 cap just cleared the set).
                    let _ = attention.sessions();
                }
                let _ = tx.send(());
            });
        }

        for _ in 0..3 {
            let attention = Arc::clone(&attention);
            let tray = Arc::clone(&tray);
            let tx = tx.clone();
            std::thread::spawn(move || {
                for step in 0..iterations {
                    let current = attention.sessions();
                    if let Some(first) = current.first() {
                        if let Ok(mut last) = attention.last_opened.lock() {
                            *last = Some(first.session_id.clone());
                        }
                    }
                    attention.set_error((step % 7 == 0).then(|| "err".into()));
                    let _ = tray.is_available();
                    let _ = attention.last_error.lock().unwrap().clone();
                }
                let _ = tx.send(());
            });
        }

        drop(tx);
        for completed in 0..worker_count {
            rx.recv_timeout(Duration::from_secs(5)).unwrap_or_else(|_| {
                panic!(
                    "concurrent attention stress test deadlocked ({completed}/{worker_count} completed)"
                )
            });
        }
    }

}
