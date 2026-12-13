//! Per-host isolated ACP `seq` catch-up, PTY replay offset tracking, and three-state session
//! lifecycle status (`reconnecting` / `host_offline` / `session_ended`) (R2, R6, ADR-3).

use std::collections::BTreeMap;

use base64::engine::general_purpose::STANDARD as B64_STD;
use base64::Engine as _;
use mobile_protocol::{
    AcpCatchUpPayload, ConnectionState, PtyGridState, PtyReplayPayload, RpcRequest,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Recorded terminal end state for an ACP or PTY session on one desktop host.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionEndedInfo {
    pub session_id: String,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    pub ended_at: u64,
}

/// Snapshot of one host's tracked reconnect cursors and terminal grid states.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostSyncCursors {
    pub host_id: String,
    pub acp_cursors: BTreeMap<String, u64>,
    pub pty_offsets: BTreeMap<String, u64>,
    pub pty_grids: BTreeMap<String, PtyGridState>,
    pub ended_sessions: BTreeMap<String, SessionEndedInfo>,
}

/// Strictly host-scoped reconnect state tracking ACP event sequences and PTY byte offsets.
#[derive(Clone, Debug, Default)]
pub struct HostSyncState {
    acp_cursors: BTreeMap<String, u64>,
    pty_offsets: BTreeMap<String, u64>,
    pty_grids: BTreeMap<String, PtyGridState>,
    ended_sessions: BTreeMap<String, SessionEndedInfo>,
}

impl HostSyncState {
    /// Record an incoming live `RemoteEvent::AcpEvent`, advancing `acp_cursors[session_id]`
    /// monotonically and detecting terminal session states (`ended`/`failed`/`closed`).
    pub fn record_acp_event(
        &mut self,
        session_id: &str,
        seq: u64,
        payload: &Value,
        now: u64,
    ) -> Option<SessionEndedInfo> {
        let entry = self.acp_cursors.entry(session_id.to_owned()).or_insert(0);
        if seq > *entry {
            *entry = seq;
        }

        if let Some(state_str) = extract_acp_state(payload) {
            match state_str {
                "ended" | "failed" | "closed" | "exited" => {
                    let info = SessionEndedInfo {
                        session_id: session_id.to_owned(),
                        reason: format!("acp_{state_str}"),
                        exit_code: None,
                        ended_at: now,
                    };
                    self.ended_sessions
                        .insert(session_id.to_owned(), info.clone());
                    return Some(info);
                }
                "running" | "ready" | "starting" | "waiting_permission" | "stopping" => {
                    self.ended_sessions.remove(session_id);
                }
                _ => {}
            }
        }
        None
    }

    /// Apply a catch-up response (`Delta` or `FullSnapshot`) and advance the ACP cursor.
    pub fn apply_acp_catchup(&mut self, payload: &AcpCatchUpPayload, now: u64) {
        match payload {
            AcpCatchUpPayload::Delta {
                session_id,
                events,
                latest_seq,
            } => {
                for ev in events {
                    let ev_seq = ev.get("seq").and_then(Value::as_u64).unwrap_or(*latest_seq);
                    self.record_acp_event(session_id, ev_seq, ev, now);
                }
                let entry = self.acp_cursors.entry(session_id.clone()).or_insert(0);
                if *latest_seq > *entry {
                    *entry = *latest_seq;
                }
            }
            AcpCatchUpPayload::FullSnapshot {
                session_id,
                snapshot,
                latest_seq,
                ..
            } => {
                let entry = self.acp_cursors.entry(session_id.clone()).or_insert(0);
                if *latest_seq > *entry {
                    *entry = *latest_seq;
                }
                if let Some(state_str) = snapshot.get("state").and_then(Value::as_str) {
                    if matches!(state_str, "ended" | "failed" | "closed" | "exited") {
                        self.ended_sessions.insert(
                            session_id.clone(),
                            SessionEndedInfo {
                                session_id: session_id.clone(),
                                reason: format!("acp_{state_str}"),
                                exit_code: None,
                                ended_at: now,
                            },
                        );
                    } else {
                        self.ended_sessions.remove(session_id);
                    }
                }
            }
        }
    }

    /// Record a live `RemoteEvent::PtyOutput` chunk.
    ///
    /// On the Cliora desktop host (`terminal_replay::ReplayBuffer::push`), `start_offset` is the
    /// stream offset of the chunk's first byte, so the next catch-up offset is
    /// `start_offset + decoded_bytes.len()`.
    pub fn record_pty_output(&mut self, session_id: &str, start_offset: u64, data_base64: &str) {
        let decoded_len = B64_STD
            .decode(data_base64)
            .map(|bytes| bytes.len() as u64)
            .unwrap_or(0);
        let end_offset = start_offset.saturating_add(decoded_len);
        let entry = self.pty_offsets.entry(session_id.to_owned()).or_insert(0);
        if end_offset > *entry {
            *entry = end_offset;
        }
    }

    /// Apply a `PtyReplayPayload` returned by `Subscribe` or `PtyReplay`, advancing offset & grid.
    pub fn apply_pty_replay(&mut self, payload: &PtyReplayPayload) {
        let entry = self
            .pty_offsets
            .entry(payload.session_id.clone())
            .or_insert(0);
        if payload.end_offset > *entry {
            *entry = payload.end_offset;
        }
        self.pty_grids.insert(
            payload.session_id.clone(),
            PtyGridState {
                session_id: payload.session_id.clone(),
                cols: payload.cols,
                rows: payload.rows,
                owner: payload.owner.clone(),
            },
        );
    }

    /// Record a live PTY grid dimension & width-ownership change (`cliora:session-grid`).
    pub fn record_pty_grid(&mut self, grid: PtyGridState) {
        self.pty_grids.insert(grid.session_id.clone(), grid);
    }

    /// Seed cursors from a fresh `WorkbenchSnapshot` so subsequent reconnects immediately
    /// catch up active sessions even before any live events arrive.
    pub fn seed_from_workbench(
        &mut self,
        acp_sessions: &[Value],
        pty_sessions: &[Value],
        pty_grids: &[PtyGridState],
    ) {
        for session in acp_sessions {
            let Some(id) = session
                .get("id")
                .or_else(|| session.get("sessionId"))
                .and_then(Value::as_str)
            else {
                continue;
            };
            let seq = session.get("seq").and_then(Value::as_u64).unwrap_or(0);
            let entry = self.acp_cursors.entry(id.to_owned()).or_insert(0);
            if seq > *entry {
                *entry = seq;
            }
        }
        for session in pty_sessions {
            let Some(id) = session
                .get("id")
                .or_else(|| session.get("sessionId"))
                .and_then(Value::as_str)
            else {
                continue;
            };
            self.pty_offsets.entry(id.to_owned()).or_insert(0);
        }
        for grid in pty_grids {
            self.record_pty_grid(grid.clone());
        }
    }

    /// Explicitly mark a session as ended (from `RemoteEvent::PtyExit` or `ErrorCode::SessionEnded`).
    pub fn mark_session_ended(
        &mut self,
        session_id: &str,
        reason: String,
        exit_code: Option<i32>,
        ended_at: u64,
    ) -> SessionEndedInfo {
        let info = SessionEndedInfo {
            session_id: session_id.to_owned(),
            reason,
            exit_code,
            ended_at,
        };
        self.ended_sessions
            .insert(session_id.to_owned(), info.clone());
        info
    }

    pub fn is_session_ended(&self, session_id: &str) -> bool {
        self.ended_sessions.contains_key(session_id)
    }

    pub fn acp_cursor(&self, session_id: &str) -> Option<u64> {
        self.acp_cursors.get(session_id).copied()
    }

    pub fn pty_offset(&self, session_id: &str) -> Option<u64> {
        self.pty_offsets.get(session_id).copied()
    }

    /// Build the `RpcRequest::Subscribe` catch-up request for this host ONLY.
    pub fn build_subscribe_request(&self) -> RpcRequest {
        RpcRequest::Subscribe {
            acp_cursors: self.acp_cursors.clone(),
            pty_offsets: self.pty_offsets.clone(),
        }
    }

    pub fn snapshot(&self, host_id: &str) -> HostSyncCursors {
        HostSyncCursors {
            host_id: host_id.to_owned(),
            acp_cursors: self.acp_cursors.clone(),
            pty_offsets: self.pty_offsets.clone(),
            pty_grids: self.pty_grids.clone(),
            ended_sessions: self.ended_sessions.clone(),
        }
    }
}

/// Multi-host cursor registry guaranteeing zero state leakage between desktop hosts.
#[derive(Clone, Debug, Default)]
pub struct SyncRegistry {
    hosts: BTreeMap<String, HostSyncState>,
}

impl SyncRegistry {
    pub fn host_mut(&mut self, host_id: &str) -> &mut HostSyncState {
        self.hosts.entry(host_id.to_owned()).or_default()
    }

    pub fn host(&self, host_id: &str) -> Option<&HostSyncState> {
        self.hosts.get(host_id)
    }

    pub fn remove_host(&mut self, host_id: &str) {
        self.hosts.remove(host_id);
    }

    pub fn snapshot(&self, host_id: &str) -> HostSyncCursors {
        self.hosts
            .get(host_id)
            .map(|state| state.snapshot(host_id))
            .unwrap_or_else(|| HostSyncCursors {
                host_id: host_id.to_owned(),
                ..HostSyncCursors::default()
            })
    }

    /// Compute the effective three-state status for a specific session on `host_id`:
    /// - If the target session ended/exited -> `ConnectionState::SessionEnded`
    /// - Otherwise -> the host's current connection state (`Connected`, `Reconnecting`, `HostOffline`).
    pub fn session_connection_state(
        &self,
        host_id: &str,
        session_id: &str,
        host_state: ConnectionState,
    ) -> ConnectionState {
        if self
            .hosts
            .get(host_id)
            .is_some_and(|state| state.is_session_ended(session_id))
        {
            ConnectionState::SessionEnded
        } else {
            host_state
        }
    }
}

fn extract_acp_state(payload: &Value) -> Option<&str> {
    if let Some(state) = payload
        .get("update")
        .and_then(|u| u.get("status"))
        .and_then(|s| s.get("state"))
        .and_then(Value::as_str)
    {
        return Some(state);
    }
    if let Some(state) = payload
        .get("update")
        .and_then(|u| u.get("snapshot"))
        .and_then(|s| s.get("state"))
        .and_then(Value::as_str)
    {
        return Some(state);
    }
    payload.get("state").and_then(Value::as_str)
}

#[cfg(test)]
mod tests {
    use super::*;
    use mobile_protocol::PtyWidthOwner;
    use serde_json::json;

    #[test]
    fn tracks_acp_seq_and_pty_byte_offsets_monotonically() {
        let mut state = HostSyncState::default();

        // ACP live events advance monotonically and ignore out-of-order regressions.
        assert!(state
            .record_acp_event("acp-1", 10, &json!({"update": {"status": {"state": "running"}}}), 100)
            .is_none());
        assert!(state
            .record_acp_event("acp-1", 7, &json!({}), 101)
            .is_none());
        assert_eq!(state.acp_cursor("acp-1"), Some(10));

        // Catch-up delta advances cursor further.
        state.apply_acp_catchup(
            &AcpCatchUpPayload::Delta {
                session_id: "acp-1".to_owned(),
                events: vec![json!({"seq": 11}), json!({"seq": 12})],
                latest_seq: 12,
            },
            102,
        );
        assert_eq!(state.acp_cursor("acp-1"), Some(12));

        // PTY output offset = start_offset + decoded byte length.
        let chunk = B64_STD.encode(b"hello world"); // 11 bytes
        state.record_pty_output("pty-1", 100, &chunk);
        assert_eq!(state.pty_offset("pty-1"), Some(111));

        // PTY replay advances to end_offset and stores grid state.
        state.apply_pty_replay(&PtyReplayPayload {
            session_id: "pty-1".to_owned(),
            data_base64: B64_STD.encode(b"more"),
            start_offset: 111,
            end_offset: 115,
            cols: 120,
            rows: 40,
            truncated: false,
            owner: PtyWidthOwner::Desktop,
        });
        assert_eq!(state.pty_offset("pty-1"), Some(115));

        let sub = state.build_subscribe_request();
        match sub {
            RpcRequest::Subscribe {
                acp_cursors,
                pty_offsets,
            } => {
                assert_eq!(acp_cursors.get("acp-1"), Some(&12));
                assert_eq!(pty_offsets.get("pty-1"), Some(&115));
            }
            other => panic!("expected Subscribe, got {other:?}"),
        }
    }

    #[test]
    fn isolates_cursors_and_session_ended_state_between_hosts() {
        let mut reg = SyncRegistry::default();
        reg.host_mut("host-a")
            .record_acp_event("s1", 42, &json!({"update": {"status": {"state": "ended"}}}), 500);
        reg.host_mut("host-b")
            .record_acp_event("s1", 3, &json!({"update": {"status": {"state": "running"}}}), 500);

        assert_eq!(
            reg.session_connection_state("host-a", "s1", ConnectionState::Connected),
            ConnectionState::SessionEnded
        );
        assert_eq!(
            reg.session_connection_state("host-b", "s1", ConnectionState::Connected),
            ConnectionState::Connected
        );
        assert_eq!(
            reg.session_connection_state("host-b", "s1", ConnectionState::HostOffline),
            ConnectionState::HostOffline
        );
        assert_eq!(reg.snapshot("host-a").acp_cursors.get("s1"), Some(&42));
        assert_eq!(reg.snapshot("host-b").acp_cursors.get("s1"), Some(&3));
    }
}
