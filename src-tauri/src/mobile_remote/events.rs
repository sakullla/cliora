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

use crate::acp::{AcpEvent, AcpUpdate};
use crate::mobile_remote::storage::unix_now_secs;
use crate::session_host::SessionSnapshot;

const BROADCAST_CAPACITY: usize = 1024;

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

/// Bounded per-session ACP event ring buffer (512 events per session, ADR-3)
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

/// Non-blocking hook called from `acp::emit` (never acquires ACP locks or performs I/O).
pub fn publish_acp_event(event: &AcpEvent) {
    if !is_active() {
        return;
    }
    let Ok(payload) = serde_json::to_value(event) else {
        return;
    };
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
            let transitioned_from_active = matches!(
                prev_state,
                Some("running" | "stopping" | "waiting_permission")
            );
            if transitioned_from_active
                && status.state == "ready"
                && status.last_turn_reason == "end_turn"
            {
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
/// returns incremental `Delta` when covered by the 512-event ring buffer, or falls back to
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
    let value =
        serde_json::to_value(&snapshot).map_err(|err| format!("无法序列化 ACP 快照：{err}"))?;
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

    #[test]
    fn acp_catchup_buffer_serves_deltas_within_window_and_detects_eviction() {
        let mut buf = AcpCatchUpBuffer::default();
        for seq in 1..=600u64 {
            buf.record("s1", seq, serde_json::json!({ "seq": seq }));
        }
        // Retained window is 89..=600 (512 items).
        let (delta, latest) = buf.delta_since("s1", 595).expect("within window");
        assert_eq!(latest, 600);
        assert_eq!(delta.len(), 5);
        assert_eq!(delta[0]["seq"], 596);
        assert_eq!(delta[4]["seq"], 600);

        // Already up to date -> empty delta.
        let (empty, latest) = buf.delta_since("s1", 600).expect("up to date");
        assert_eq!(latest, 600);
        assert!(empty.is_empty());

        // Exact boundary after_seq = 88 -> first retained is 89, still contiguous!
        let (full_window, _) = buf.delta_since("s1", 88).expect("exact boundary");
        assert_eq!(full_window.len(), ACP_EVENT_CATCHUP_CAPACITY);

        // Older than boundary (after_seq = 87) -> gap detected -> None (triggers full snapshot).
        assert!(buf.delta_since("s1", 87).is_none());
    }
}
