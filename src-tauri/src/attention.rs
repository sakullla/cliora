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

use chrono::{Local, Timelike};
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

pub struct AttentionState {
    snapshot: Mutex<Vec<AttentionSession>>,
    seen: Mutex<HashSet<String>>,
    primed: AtomicBool,
    last_opened: Mutex<Option<String>>,
    completed: Mutex<HashSet<String>>,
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

fn language(app: &AppHandle) -> String {
    commands::app_database(app)
        .and_then(|database| database.preferences().ok())
        .and_then(|preferences| preferences.language)
        .unwrap_or_else(|| "zh".to_owned())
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

fn notification_title(session: &AttentionSession, language: &str) -> String {
    let tool = if session.tool_name.is_empty() {
        session.tool_id.clone()
    } else {
        session.tool_name.clone()
    };
    if language == "en" {
        format!("{tool} needs you")
    } else {
        format!("{tool} · 需要你")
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
    let tool = if session.tool_name.is_empty() {
        session.tool_id.clone()
    } else {
        session.tool_name.clone()
    };
    if language == "en" {
        format!("{tool} finished a turn")
    } else {
        format!("{tool} · 一轮已完成")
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
    let language = language(app);
    let key = dedup_key(session);
    show_notification(
        app,
        notification_id(&key),
        &notification_title(session, &language),
        &notification_body(session, &language),
        &session.session_id,
        session.target_id.as_deref(),
        preferences.sound,
    );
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
        let extra = active.extra();
        let session_id = extra
            .get("sessionId")
            .and_then(|value| value.as_str())
            .map(str::to_owned);
        let target_id = extra
            .get("targetId")
            .and_then(|value| value.as_str())
            .map(str::to_owned);
        match session_id {
            Some(session_id) => open_session(&handle, &session_id, target_id),
            None => crate::tray::show_main(&handle),
        }
    }) {
        if let Some(state) = app.try_state::<AttentionState>() {
            state.set_error(Some(error.to_string()));
        }
    }
    crate::tray::update_tooltip(app, "栖点 · Cliora");
}

pub fn sync(app: &AppHandle, snapshot: AttentionSnapshot) {
    let mut sessions: Vec<AttentionSession> = snapshot
        .sessions
        .into_iter()
        .filter_map(sanitize)
        .take(MAX_SESSIONS)
        .collect();
    sessions = ordered(sessions);

    let attention: Vec<AttentionSession> = sessions
        .iter()
        .filter(|session| session.reason.is_some())
        .cloned()
        .collect();
    let saved = preferences(app);
    let is_focused = focused(app);

    if let Some(state) = app.try_state::<AttentionState>() {
        let current_keys: HashSet<String> = attention.iter().map(dedup_key).collect();
        let mut seen = match state.seen.lock() {
            Ok(seen) => seen,
            Err(_) => return,
        };
        let first = !state.primed.swap(true, Ordering::SeqCst);
        seen.retain(|key| current_keys.contains(key));
        for session in &attention {
            let key = dedup_key(session);
            if seen.insert(key) && !first {
                notify_if_needed(app, &saved, session, is_focused);
            }
        }
        drop(seen);
        let last_known = state
            .last_opened
            .lock()
            .map(|last| {
                last.as_ref()
                    .is_none_or(|id| sessions.iter().any(|session| &session.session_id == id))
            })
            .unwrap_or(true);
        state.replace(sessions);
        if !last_known {
            if let Ok(mut last) = state.last_opened.lock() {
                *last = None;
            }
        }
        update_badge(app, attention.len());
    }

    let _ = crate::tray::refresh(app);
}

pub fn notify_completed(
    app: &AppHandle,
    session_id: &str,
    target_id: Option<&str>,
    tool_name: &str,
    place: &str,
    completed_at_ms: u64,
) -> Result<(), String> {
    let saved = preferences(app);
    if !saved.enabled || !saved.completed {
        return Ok(());
    }
    if focused(app) || within_dnd(&saved, Local::now().time()) {
        return Ok(());
    }
    let key = format!("complete:{session_id}:{completed_at_ms}");
    if let Some(state) = app.try_state::<AttentionState>() {
        let mut seen = state
            .completed
            .lock()
            .map_err(|_| "注意力状态暂不可用".to_owned())?;
        if !seen.insert(key.clone()) {
            return Ok(());
        }
        if seen.len() > 512 {
            seen.clear();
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
    let language = language(app);
    let body = if place.trim().is_empty() {
        if language == "en" { "Turn completed".to_owned() } else { "一轮已完成".to_owned() }
    } else {
        format!("{place} · {}", if language == "en" { "Turn completed" } else { "一轮已完成" })
    };
    show_notification(
        app,
        notification_id(&key),
        &completion_title(&session, &language),
        &body,
        session_id,
        target_id,
        saved.sound,
    );
    Ok(())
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
    update_badge(app, attention_sessions(app).len());
    let _ = crate::tray::refresh(app);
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
            .map(|state| state.status().available)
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

fn update_badge(app: &AppHandle, count: usize) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let value = if count == 0 { None } else { Some(count as i64) };
    let _ = window.set_badge_count(value);
    #[cfg(target_os = "windows")]
    {
        let icon = (count > 0).then(overlay_icon);
        let _ = window.set_overlay_icon(icon);
    }
    if let Some(state) = app.try_state::<AttentionState>() {
        let running = state
            .sessions()
            .into_iter()
            .filter(|session| session.running && session.reason.is_none())
            .count();
        let tooltip = if count > 0 {
            format!("{count} 个会话需要你 · {running} 个在运行")
        } else if running > 0 {
            format!("{running} 个会话在运行")
        } else {
            "栖点 · Cliora".to_owned()
        };
        crate::tray::update_tooltip(app, &tooltip);
    }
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

    fn prefs() -> NotificationPreferences {
        NotificationPreferences {
            dnd_enabled: true,
            dnd_start: "22:00".into(),
            dnd_end: "08:00".into(),
            ..NotificationPreferences::default()
        }
    }

    #[test]
    fn attention_rows_come_before_running_and_oldest_first() {
        let rows = ordered(vec![
            session("running", None, 1),
            session("new", Some(AttentionReason::Approval), 20),
            session("old", Some(AttentionReason::Failure), 10),
        ]);
        assert_eq!(rows[0].session_id, "old");
        assert_eq!(rows[1].session_id, "new");
        assert_eq!(rows[2].session_id, "running");
    }

    #[test]
    fn dnd_window_handles_cross_midnight_and_equal_bounds() {
        let time = |hour, minute| chrono::NaiveTime::from_hms_opt(hour, minute, 0).unwrap();
        assert!(within_dnd(&prefs(), time(23, 0)));
        assert!(within_dnd(&prefs(), time(7, 59)));
        assert!(!within_dnd(&prefs(), time(8, 0)));
        assert!(!within_dnd(&prefs(), time(12, 0)));
        let mut equal = prefs();
        equal.dnd_start = "08:00".into();
        equal.dnd_end = "08:00".into();
        assert!(!within_dnd(&equal, time(8, 0)));
    }

    #[test]
    fn sanitize_drops_empty_ids_and_control_characters() {
        assert!(sanitize(session("", None, 1)).is_none());
        let cleaned = sanitize(session("a\nb", None, 1)).unwrap();
        assert_eq!(cleaned.session_id, "ab");
    }

    #[test]
    fn dedup_key_changes_with_reason_and_start() {
        let first = session("a", Some(AttentionReason::Approval), 1);
        let second = session("a", Some(AttentionReason::Failure), 2);
        assert_ne!(dedup_key(&first), dedup_key(&second));
        assert_eq!(dedup_key(&first), dedup_key(&first));
    }

    #[test]
    fn default_accelerator_parses() {
        assert!(
            "CmdOrCtrl+Shift+U"
                .parse::<tauri_plugin_global_shortcut::Shortcut>()
                .is_ok()
        );
    }

    #[test]
    fn menu_label_names_the_reason_and_never_exceeds_its_bound() {
        let mut waiting = session("a", Some(AttentionReason::Failure), 0);
        waiting.title = "x".repeat(300);
        let label = menu_label(&waiting);
        assert!(label.contains("运行失败"));
        assert!(label.chars().count() <= MAX_LABEL);
        let running = session("b", None, 0);
        assert!(menu_label(&running).ends_with("运行中"));
    }

    #[test]
    fn notification_id_is_stable_and_non_zero() {
        assert_eq!(notification_id("a:1"), notification_id("a:1"));
        assert_ne!(notification_id("a:1"), 0);
    }
}
