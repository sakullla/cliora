//! Non-blocking multi-subscriber event bus and bounded ACP reconnect catch-up ring buffer (ADR-3, ADR-4).
//!
//! CRITICAL LOCK ORDER INVARIANT:
//! Hooks invoked from `acp::emit`, `session_host::emit`, and `secrets::approval` MUST NEVER
//! block, perform network/DB I/O, or acquire any lock from `acp::SESSIONS` or `session_host::SESSIONS`.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex};

use mobile_protocol::{
    AcpCatchUpPayload, AttentionItem, DevicePlatform, PtyGridState, RemoteEvent,
    RemotePermissionProfile, SecretApprovalReadonlyNotice, TransportKind,
    ACP_EVENT_CATCHUP_CAPACITY,
};
use serde_json::Value;
use tauri::AppHandle;
use tokio::sync::{broadcast, mpsc};

use crate::acp::{AcpEvent, AcpStatus, AcpUpdate};
use crate::mobile_remote::storage::unix_now_secs;
use crate::session_host::SessionSnapshot;

const BROADCAST_CAPACITY: usize = 2048;

/// Desktop Tauri event emitted whenever mobile remote control state, pairing, connection,
/// relay bridge, or quick tunnel status changes (R1, R3, R4, ADR-3).
pub const MOBILE_REMOTE_CHANGED_EVENT: &str = "cliora:mobile-remote-changed";

/// Structured desktop event payload published on [`MOBILE_REMOTE_CHANGED_EVENT`].
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileRemoteChangedEvent {
    /// `status_changed` | `device_paired` | `device_connected` | `device_disconnected`
    /// | `device_revoked` | `relay_changed` | `tunnel_changed`
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform: Option<DevicePlatform>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transport: Option<TransportKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub timestamp: u64,
}

impl MobileRemoteChangedEvent {
    pub fn simple(kind: impl Into<String>) -> Self {
        Self {
            kind: kind.into(),
            device_id: None,
            device_name: None,
            platform: None,
            transport: None,
            state: None,
            error: None,
            timestamp: unix_now_secs(),
        }
    }
}

/// Emit a desktop `cliora:mobile-remote-changed` event if an `AppHandle` is attached.
pub fn emit_desktop_changed(app: Option<&AppHandle>, payload: MobileRemoteChangedEvent) {
    if let Some(handle) = app {
        use tauri::Emitter;
        let _ = handle.emit(MOBILE_REMOTE_CHANGED_EVENT, payload);
    }
}

/// Internal non-blocking trigger signals sent to the background Attention & Offline Notifier task.
#[derive(Clone, Debug)]
pub enum InternalSignal {
    AttentionDirty,
    AcpTurnCompleted {
        session_id: String,
    },
    SecretOpened(SecretApprovalReadonlyNotice),
    SecretCleared {
        remaining: u32,
    },
}

/// Bounded per-session ACP event ring buffer (2048 events per session, ADR-3)
/// plus last-observed ACP state for edge-triggered turn-completion detection.
#[derive(Default)]
pub struct AcpCatchUpBuffer {
    sessions: HashMap<String, VecDeque<(u64, Value)>>,
    last_states: HashMap<String, &'static str>,
}

impl AcpCatchUpBuffer {
    pub fn record(&mut self, session_id: &str, seq: u64, payload: Value) {
        let queue = self.sessions.entry(session_id.to_owned()).or_default();
        if queue.len() >= ACP_EVENT_CATCHUP_CAPACITY {
            queue.pop_front();
        }
        queue.push_back((seq, payload));
    }

    /// Record the latest ACP session state and return the previous state (if known).
    pub fn update_state(
        &mut self,
        session_id: &str,
        next_state: &'static str,
    ) -> Option<&'static str> {
        self.last_states.insert(session_id.to_owned(), next_state)
    }

    /// Return `Some((events, latest_seq))` when `after_seq` can be satisfied cleanly from the ring
    /// buffer without gaps, or `None` when older events have already been evicted (requiring a full snapshot).
    pub fn delta_since(&self, session_id: &str, after_seq: u64) -> Option<(Vec<Value>, u64)> {
        let queue = self.sessions.get(session_id)?;
        let (first_seq, _) = queue.front()?;
        let (last_seq, _) = queue.back()?;
        if after_seq >= *last_seq {
            return Some((Vec::new(), *last_seq));
        }
        // If the first retained event is strictly after `after_seq + 1`, we missed intermediate events.
        if *first_seq > after_seq.saturating_add(1) {
            return None;
        }
        let events: Vec<Value> = queue
            .iter()
            .filter(|(seq, _)| *seq > after_seq)
            .map(|(_, payload)| payload.clone())
            .collect();
        Some((events, *last_seq))
    }

    pub fn clear(&mut self) {
        self.sessions.clear();
        self.last_states.clear();
    }

    pub fn forget(&mut self, session_id: &str) {
        self.sessions.remove(session_id);
        self.last_states.remove(session_id);
    }
}

struct EventBus {
    tx: broadcast::Sender<RemoteEvent>,
    catchup: Mutex<AcpCatchUpBuffer>,
    signals: Mutex<Option<mpsc::UnboundedSender<InternalSignal>>>,
    signal_active: AtomicBool,
}

impl EventBus {
    fn new() -> Self {
        let (tx, _) = broadcast::channel(BROADCAST_CAPACITY);
        Self {
            tx,
            catchup: Mutex::new(AcpCatchUpBuffer::default()),
            signals: Mutex::new(None),
            signal_active: AtomicBool::new(false),
        }
    }
}

static BUS: LazyLock<EventBus> = LazyLock::new(EventBus::new);

/// Returns true when at least one authenticated mobile client is actively subscribed.
pub fn has_subscribers() -> bool {
    BUS.tx.receiver_count() > 0
}

/// Returns true when the mobile remote service or any live subscriber is active.
pub fn is_active() -> bool {
    BUS.signal_active.load(Ordering::Relaxed) || BUS.tx.receiver_count() > 0
}

/// Subscribe to live `RemoteEvent` pushes for an authenticated mobile connection.
pub fn subscribe() -> broadcast::Receiver<RemoteEvent> {
    BUS.tx.subscribe()
}

/// Register the background Attention & Offline Notifier signal channel.
pub fn register_signal_sender(sender: Option<mpsc::UnboundedSender<InternalSignal>>) {
    let active = sender.is_some();
    BUS.signal_active.store(active, Ordering::Relaxed);
    if let Ok(mut slot) = BUS.signals.lock() {
        *slot = sender;
    }
    if !active {
        if let Ok(mut buf) = BUS.catchup.lock() {
            buf.clear();
        }
    }
}

fn send_signal(signal: InternalSignal) {
    if !BUS.signal_active.load(Ordering::Relaxed) {
        return;
    }
    if let Ok(slot) = BUS.signals.lock() {
        if let Some(sender) = slot.as_ref() {
            let _ = sender.send(signal);
        }
    }
}

/// Broadcast a raw `RemoteEvent` to all live subscribers without blocking.
pub fn broadcast_event(event: RemoteEvent) {
    if BUS.tx.receiver_count() > 0 {
        let _ = BUS.tx.send(event);
    }
}

/// Whether this status ends a turn the user would call completed. A turn that was asked to stop
/// is not, even if the agent answers the stop with `end_turn`; a stop before the prompt was sent
/// leaves the reason of the turn before it, so `stopping` never leads to a completion either.
fn is_turn_completion(prev_state: Option<&str>, status: &AcpStatus) -> bool {
    matches!(prev_state, Some("running" | "waiting_permission"))
        && status.state == "ready"
        && status.last_turn_reason == "end_turn"
        && !status.last_turn_stopped
}

/// Removes what only the desktop may show from a conversation on its way to a phone: the
/// environment of a command that waits for approval can hold secrets.
pub(super) fn strip_desktop_only(value: &mut Value) {
    match value {
        Value::Array(items) => items.iter_mut().for_each(strip_desktop_only),
        Value::Object(fields) => {
            if fields.get("kind").and_then(Value::as_str) == Some("access") {
                fields.remove("environment");
            }
            fields.values_mut().for_each(strip_desktop_only);
        }
        _ => {}
    }
}

/// Non-blocking hook called from `acp::emit` (never acquires ACP locks or performs I/O).
pub fn publish_acp_event(event: &AcpEvent) {
    if !is_active() {
        return;
    }
    let Ok(mut payload) = serde_json::to_value(event) else {
        return;
    };
    strip_desktop_only(&mut payload);
    let prev_state = if let Ok(mut buf) = BUS.catchup.lock() {
        buf.record(&event.session_id, event.seq, payload.clone());
        match &event.update {
            AcpUpdate::Status { status } => buf.update_state(&event.session_id, status.state),
            AcpUpdate::Snapshot { snapshot } => buf.update_state(&event.session_id, snapshot.state),
            _ => None,
        }
    } else {
        None
    };
    if has_subscribers() {
        broadcast_event(RemoteEvent::AcpEvent {
            session_id: event.session_id.clone(),
            seq: event.seq,
            payload,
        });
    }

    match &event.update {
        AcpUpdate::Status { status } => {
            send_signal(InternalSignal::AttentionDirty);
            if is_turn_completion(prev_state, status) {
                send_signal(InternalSignal::AcpTurnCompleted {
                    session_id: event.session_id.clone(),
                });
            }
        }
        AcpUpdate::Snapshot { .. } | AcpUpdate::Pending { .. } => {
            send_signal(InternalSignal::AttentionDirty);
        }
        _ => {}
    }
}

/// Compute an `AcpCatchUpPayload` for `session_id` after `after_seq`:
/// returns incremental `Delta` when covered by the 2048-event ring buffer, or falls back to
/// `FullSnapshot { truncated }` when evicted or absent.
///
/// LOCK ORDER INVARIANT: `BUS.catchup` is strictly released BEFORE calling into `crate::acp::*`
/// so it can never form an AB-BA deadlock with `Session::order` (which calls `publish_acp_event`).
pub fn acp_catch_up(session_id: &str, after_seq: u64) -> Result<AcpCatchUpPayload, String> {
    let delta = BUS
        .catchup
        .lock()
        .ok()
        .and_then(|buf| buf.delta_since(session_id, after_seq));

    if let Some((events, latest_seq)) = delta {
        // Check session liveness without acquiring `Session::order` or nesting `BUS.catchup`.
        if crate::acp::list_ids().iter().any(|id| id == session_id) {
            return Ok(AcpCatchUpPayload::Delta {
                session_id: session_id.to_owned(),
                events,
                latest_seq,
            });
        }
    }
    let snapshot = crate::acp::snapshot(session_id)?;
    let latest_seq = snapshot.seq;
    let truncated = after_seq > 0 && after_seq < latest_seq;
    let mut value =
        serde_json::to_value(&snapshot).map_err(|err| format!("无法序列化 ACP 快照：{err}"))?;
    strip_desktop_only(&mut value);
    Ok(AcpCatchUpPayload::FullSnapshot {
        session_id: session_id.to_owned(),
        snapshot: value,
        latest_seq,
        truncated,
    })
}

/// Record a synthetic ACP event directly into the catch-up ring buffer (used by unit tests).
#[cfg(test)]
pub fn record_acp_event_for_test(session_id: &str, seq: u64, payload: Value) {
    if let Ok(mut buf) = BUS.catchup.lock() {
        buf.record(session_id, seq, payload);
    }
}

/// Remove catch-up history for a closed ACP session.
pub fn forget_acp_session(session_id: &str) {
    if let Ok(mut buf) = BUS.catchup.lock() {
        buf.forget(session_id);
    }
}

/// Non-blocking hook called after checkpoint/hunk revert or undo succeeds.
pub fn publish_acp_worktree_changed(session_id: &str, reason: &str) {
    broadcast_event(RemoteEvent::AcpWorktreeChanged {
        session_id: session_id.to_owned(),
        reason: reason.to_owned(),
    });
}

/// Non-blocking hook called when a new PTY session starts.
pub fn publish_pty_created(snapshot: &SessionSnapshot) {
    if let Ok(value) = serde_json::to_value(snapshot) {
        broadcast_event(RemoteEvent::PtyCreated { session: value });
    }
    send_signal(InternalSignal::AttentionDirty);
}

/// Non-blocking hook called when coalesced PTY output bytes flush.
pub fn publish_pty_output(session_id: &str, offset: u64, data_base64: String) {
    broadcast_event(RemoteEvent::PtyOutput {
        session_id: session_id.to_owned(),
        offset,
        data_base64,
    });
}

/// Non-blocking hook called when a PTY session's state changes.
pub fn publish_pty_state(snapshot: &SessionSnapshot) {
    if has_subscribers() {
        if let Ok(value) = serde_json::to_value(snapshot) {
            broadcast_event(RemoteEvent::PtyState {
                session_id: snapshot.id.clone(),
                session: value,
            });
        }
    }
    send_signal(InternalSignal::AttentionDirty);
}

/// Non-blocking hook called when a PTY session exits.
pub fn publish_pty_exit(session_id: &str, exit_code: Option<i32>, state_revision: u64) {
    broadcast_event(RemoteEvent::PtyExit {
        session_id: session_id.to_owned(),
        exit_code,
        state_revision: Some(state_revision),
    });
    send_signal(InternalSignal::AttentionDirty);
}

/// Non-blocking hook called when PTY grid size or width ownership changes.
pub fn publish_pty_grid(grid: PtyGridState) {
    broadcast_event(RemoteEvent::PtyGridChanged(grid));
}

/// Non-blocking hook called when a desktop Prompt Secrets approval opens (NO `approval_id`).
pub fn publish_secret_pending(notice: SecretApprovalReadonlyNotice) {
    broadcast_event(RemoteEvent::SecretPendingReadonly(notice.clone()));
    send_signal(InternalSignal::SecretOpened(notice));
}

/// Non-blocking hook called when a desktop Prompt Secrets approval clears.
pub fn publish_secret_cleared(remaining: u32) {
    broadcast_event(RemoteEvent::SecretPendingCleared { remaining });
    send_signal(InternalSignal::SecretCleared { remaining });
}

/// Broadcast updated backend-authoritative Attention list to all mobile subscribers.
pub fn publish_attention_updated(
    items: Vec<AttentionItem>,
    secret_notices: Vec<SecretApprovalReadonlyNotice>,
) {
    broadcast_event(RemoteEvent::AttentionUpdated {
        items,
        secret_notices,
    });
}

/// Broadcast updated R6 session metadata (`custom_title` / `archived`) to connected mobile clients.
pub fn publish_session_meta_updated(
    session_id: &str,
    custom_title: Option<String>,
    archived: bool,
) {
    broadcast_event(RemoteEvent::SessionMetaUpdated {
        session_id: session_id.to_owned(),
        custom_title,
        archived,
    });
}

/// Broadcast updated R14 tiered ACP permission profile to connected mobile clients.
pub fn publish_permission_profile_changed(
    session_id: &str,
    profile: RemotePermissionProfile,
    locked: bool,
) {
    broadcast_event(RemoteEvent::AcpPermissionProfileChanged {
        session_id: session_id.to_owned(),
        profile,
        locked,
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn what_only_the_desktop_shows_is_taken_out_wherever_it_stands() {
        let card = json!({ "kind": "access", "detail": "node run.js", "environment": [{ "name": "PATH", "value": "x" }] });
        let mut event = json!({ "update": { "item": card, "snapshot": { "timeline": [card] } }, "environment": "kept" });
        strip_desktop_only(&mut event);
        let bare = json!({ "kind": "access", "detail": "node run.js" });
        assert_eq!(event, json!({ "update": { "item": bare, "snapshot": { "timeline": [bare] } }, "environment": "kept" }));
    }

    #[test]
    fn catchup_buffer_retains_2048_events_and_evicts_beyond_capacity() {
        assert_eq!(ACP_EVENT_CATCHUP_CAPACITY, 2048);
        assert_eq!(BROADCAST_CAPACITY, 2048);

        let mut buf = AcpCatchUpBuffer::default();
        // Record 1500 events (strictly above the legacy 512 cap, well within 2048).
        for seq in 1..=1500u64 {
            buf.record("sess-1", seq, json!({ "seq": seq }));
        }
        let (delta, latest) = buf
            .delta_since("sess-1", 0)
            .expect("1500 events must fit in 2048 ring buffer");
        assert_eq!(delta.len(), 1500);
        assert_eq!(latest, 1500);

        let (tail_delta, tail_latest) = buf
            .delta_since("sess-1", 900)
            .expect("delta after seq 900 must succeed");
        assert_eq!(tail_delta.len(), 600);
        assert_eq!(tail_latest, 1500);

        // Push up to 2048 events — seq 1 is still retained.
        for seq in 1501..=2048u64 {
            buf.record("sess-1", seq, json!({ "seq": seq }));
        }
        let (full_ring, latest) = buf
            .delta_since("sess-1", 0)
            .expect("exactly 2048 events must fit without eviction");
        assert_eq!(full_ring.len(), 2048);
        assert_eq!(latest, 2048);

        // One more event evicts seq 1 -> requesting after_seq=0 must fall back to full snapshot (None).
        buf.record("sess-1", 2049, json!({ "seq": 2049 }));
        assert!(buf.delta_since("sess-1", 0).is_none());
        let (after_one, latest) = buf
            .delta_since("sess-1", 1)
            .expect("after_seq=1 starts at seq 2 which is still retained");
        assert_eq!(after_one.len(), 2048);
        assert_eq!(latest, 2049);
    }

    #[test]
    fn a_stopped_turn_is_not_a_completion() {
        let status = |state, reason, stopped| AcpStatus {
            state,
            foreground: Default::default(),
            background: Default::default(),
            pending: Vec::new(),
            last_turn_reason: reason,
            end_reason: "",
            last_turn_stopped: stopped,
            stopping_since: None,
        };
        let done = status("ready", "end_turn", false);
        assert!(is_turn_completion(Some("running"), &done));
        assert!(is_turn_completion(Some("waiting_permission"), &done));
        // Stopped before the prompt was sent: the reason is the previous turn's.
        assert!(!is_turn_completion(Some("stopping"), &done));
        assert!(!is_turn_completion(Some("ready"), &done));
        // The `stopping` state was never published, but the turn was asked to stop.
        assert!(!is_turn_completion(Some("running"), &status("ready", "end_turn", true)));
        assert!(!is_turn_completion(Some("running"), &status("ready", "cancelled", false)));
        assert!(!is_turn_completion(Some("running"), &status("running", "end_turn", false)));
    }
}
