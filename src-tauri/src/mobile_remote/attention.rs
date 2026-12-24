//! Backend-authoritative Attention aggregator (R3, ADR-4).
//!
//! Aggregates all active local and attached SSH sessions directly from `acp::SESSIONS`,
//! `session_host::SESSIONS`, and `secrets::approval::list_pending_readonly()`, independent of
//! whether the desktop main window is open, hidden in tray, or rendered.
//!
//! Priority ordering: `secret_desktop_only` > `approval` > `answer` > `failure`.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use mobile_protocol::{
    sort_attention_items, AttentionItem, AttentionKind, SecretApprovalReadonlyNotice, SessionKind,
};

use crate::acp::AcpAttentionSummary;
use crate::database::Database;
use crate::mobile_remote::storage::unix_now_secs;
use crate::secrets::approval::ReadonlyPendingNotice;
use crate::session_host::SessionSnapshot;

/// Mapping from `remote_project.id` -> `(target.id, target_display_label)`.
pub(crate) type RemoteProjectHostMap = HashMap<String, (String, String)>;

/// Build a lookup map from remote project ID to `(target_id, host_label)` using the DB.
pub(crate) fn build_remote_project_host_map(db: &Database) -> RemoteProjectHostMap {
    let targets: HashMap<String, String> = crate::remote::list_targets(db)
        .unwrap_or_default()
        .into_iter()
        .map(|target| {
            let label = if target.name.trim().is_empty() {
                target.host
            } else {
                target.name
            };
            (target.id, label)
        })
        .collect();
    let mut map = HashMap::new();
    for project in crate::remote::list_projects(db, None).unwrap_or_default() {
        let label = targets
            .get(&project.target_id)
            .cloned()
            .unwrap_or_else(|| format!("ssh:{}", project.target_id));
        map.insert(project.id, (project.target_id, label));
    }
    map
}

/// Resolve a PTY `project_id` (`remote:<remote_project_id>`) into `(target_id, host_label)`.
pub(crate) fn resolve_pty_remote_host(
    project_id: Option<&str>,
    remote_hosts: Option<&RemoteProjectHostMap>,
) -> (Option<String>, String) {
    let Some(rest) = project_id.and_then(|id| id.strip_prefix("remote:")) else {
        return (None, "local".to_owned());
    };
    if let Some(map) = remote_hosts {
        if let Some((target_id, host_label)) = map.get(rest) {
            return (Some(target_id.clone()), host_label.clone());
        }
    }
    let tid = rest.split(':').next().unwrap_or(rest).to_owned();
    (Some(tid.clone()), format!("ssh:{tid}"))
}

/// Result of aggregating backend-authoritative attention state.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct BackendAttentionSnapshot {
    pub items: Vec<AttentionItem>,
    pub secret_notices: Vec<SecretApprovalReadonlyNotice>,
    pub running_count: usize,
}

/// Whether a backend attention item represents a live blocking prompt that
/// warrants a desktop Dock badge while the window is unfocused.
/// Read/historical failures and normal completions are excluded; desktop-tracked
/// unread failures are accounted for separately in `crate::attention`.
pub(crate) fn is_desktop_blocking_item(item: &AttentionItem) -> bool {
    matches!(
        item.kind,
        AttentionKind::SecretDesktopOnly | AttentionKind::Approval | AttentionKind::Answer
    )
}

/// Pure projection from backend attention snapshot to unfocused desktop Dock
/// badge state: `(blocking_count, blocking_session_ids, running_count)`.
pub(crate) fn desktop_blocking_badge_state(
    snap: &BackendAttentionSnapshot,
) -> (usize, HashSet<String>, usize) {
    let mut blocking_count = 0usize;
    let mut session_ids = HashSet::new();
    for item in &snap.items {
        if is_desktop_blocking_item(item) {
            blocking_count += 1;
            if let Some(id) = &item.session_id {
                session_ids.insert(id.clone());
            }
        }
    }
    (blocking_count, session_ids, snap.running_count)
}

/// Collect live blocking attention count/IDs and running count directly from
/// backend registries for unfocused desktop Dock badge syncing.
pub(crate) fn collect_desktop_blocking_badge_state() -> (usize, HashSet<String>, usize) {
    let acp = crate::acp::list_attention_summaries();
    let pty = crate::session_host::list();
    let secrets = crate::secrets::approval::list_pending_readonly();
    let snap = aggregate_attention_with_hosts(&acp, &pty, &secrets, None, unix_now_secs());
    desktop_blocking_badge_state(&snap)
}

/// Collect live authoritative Attention directly from backend session registries.
#[allow(dead_code)]
pub fn collect_live_attention() -> BackendAttentionSnapshot {
    collect_live_attention_with_db(None)
}

/// Collect live authoritative Attention, resolving remote PTY project IDs to SSH targets when `db` is available.
pub fn collect_live_attention_with_db(db: Option<&Database>) -> BackendAttentionSnapshot {
    let acp = crate::acp::list_attention_summaries();
    let pty = crate::session_host::list();
    let secrets = crate::secrets::approval::list_pending_readonly();
    let remote_hosts = db.map(build_remote_project_host_map);
    aggregate_attention_with_hosts(&acp, &pty, &secrets, remote_hosts.as_ref(), unix_now_secs())
}

/// Pure aggregation function (unit-testable headless without Tauri window or spawned processes).
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn aggregate_attention(
    acp_sessions: &[AcpAttentionSummary],
    pty_sessions: &[SessionSnapshot],
    pending_secrets: &[ReadonlyPendingNotice],
    now: u64,
) -> BackendAttentionSnapshot {
    aggregate_attention_with_hosts(acp_sessions, pty_sessions, pending_secrets, None, now)
}

/// Pure aggregation function with optional remote project -> SSH target mapping.
pub(crate) fn aggregate_attention_with_hosts(
    acp_sessions: &[AcpAttentionSummary],
    pty_sessions: &[SessionSnapshot],
    pending_secrets: &[ReadonlyPendingNotice],
    remote_hosts: Option<&RemoteProjectHostMap>,
    now: u64,
) -> BackendAttentionSnapshot {
    let mut items = Vec::new();
    let mut secret_notices = Vec::with_capacity(pending_secrets.len());
    let mut running_count = 0usize;

    // 1. Prompt Secrets desktop-only approvals (highest priority; NEVER carries `approval_id`).
    for (idx, notice) in pending_secrets.iter().enumerate() {
        let proto_notice = SecretApprovalReadonlyNotice {
            aliases: notice.aliases.clone(),
            source: notice.source.clone(),
            expires_at: notice.expires_at,
            session_id: None,
        };
        let alias_summary = if notice.aliases.is_empty() {
            "Secret approval required on desktop".to_owned()
        } else {
            format!(
                "Desktop secret approval required: {}",
                notice.aliases.join(", ")
            )
        };
        items.push(AttentionItem {
            item_id: format!("secret:{}:{}:{idx}", notice.source, notice.expires_at),
            kind: AttentionKind::SecretDesktopOnly,
            session_id: None,
            session_kind: SessionKind::SecretPrompt,
            host_label: "local".to_owned(),
            target_id: None,
            title: notice.source.clone(),
            project_name: None,
            tool_id: None,
            summary: alias_summary,
            pending_count: u32::try_from(notice.aliases.len().max(1)).unwrap_or(1),
            expires_at: Some(notice.expires_at),
            updated_at: now,
            secret_aliases: notice.aliases.clone(),
        });
        secret_notices.push(proto_notice);
    }

    // 2. ACP sessions (local + attached SSH + endpoint).
    for session in acp_sessions {
        let project_name = derive_project_name(&session.directory);
        let title = if !session.title.trim().is_empty() {
            session.title.clone()
        } else {
            project_name
                .clone()
                .unwrap_or_else(|| session.tool_id.clone())
        };

        if matches!(session.state, "running" | "stopping" | "starting")
            && session.pending_approvals == 0
            && session.pending_answers == 0
        {
            running_count += 1;
        }

        if session.pending_approvals > 0 {
            items.push(AttentionItem {
                item_id: format!("acp:{}:approval", session.id),
                kind: AttentionKind::Approval,
                session_id: Some(session.id.clone()),
                session_kind: SessionKind::Acp,
                host_label: session.host_label.clone(),
                target_id: session.target_id.clone(),
                title: title.clone(),
                project_name: project_name.clone(),
                tool_id: Some(session.tool_id.clone()),
                summary: format!(
                    "{} pending permission approval(s)",
                    session.pending_approvals
                ),
                pending_count: session.pending_approvals,
                expires_at: None,
                updated_at: now.saturating_add(session.seq.min(1)),
                secret_aliases: Vec::new(),
            });
        } else if session.pending_answers > 0 || session.state == "auth_required" {
            let summary = if session.state == "auth_required" {
                session
                    .auth_error
                    .clone()
                    .unwrap_or_else(|| "Authentication required".to_owned())
            } else {
                format!("{} pending elicitation response(s)", session.pending_answers)
            };
            items.push(AttentionItem {
                item_id: format!("acp:{}:answer", session.id),
                kind: AttentionKind::Answer,
                session_id: Some(session.id.clone()),
                session_kind: SessionKind::Acp,
                host_label: session.host_label.clone(),
                target_id: session.target_id.clone(),
                title: title.clone(),
                project_name: project_name.clone(),
                tool_id: Some(session.tool_id.clone()),
                summary,
                pending_count: session.pending_answers.max(1),
                expires_at: None,
                updated_at: now,
                secret_aliases: Vec::new(),
            });
        } else if session.state == "failed"
            || session.end_reason == "failed"
            || session.last_turn_reason == "failed"
            || session.last_turn_reason == "refusal"
            || session.last_turn_reason == "disconnected"
        {
            let summary = if session.state == "failed" || session.end_reason == "failed" {
                "ACP session failed".to_owned()
            } else {
                format!("Turn ended with status: {}", session.last_turn_reason)
            };
            items.push(AttentionItem {
                item_id: format!("acp:{}:failure", session.id),
                kind: AttentionKind::Failure,
                session_id: Some(session.id.clone()),
                session_kind: SessionKind::Acp,
                host_label: session.host_label.clone(),
                target_id: session.target_id.clone(),
                title,
                project_name,
                tool_id: Some(session.tool_id.clone()),
                summary,
                pending_count: 1,
                expires_at: None,
                updated_at: now,
                secret_aliases: Vec::new(),
            });
        }
    }

    // 3. PTY terminal sessions (local + attached SSH).
    for session in pty_sessions {
        let project_name = derive_project_name(&session.directory);
        let title = project_name
            .clone()
            .unwrap_or_else(|| session.tool_id.clone());
        let (target_id, host_label) =
            resolve_pty_remote_host(session.project_id.as_deref(), remote_hosts);

        if session.running {
            running_count += 1;
            continue;
        }

        let is_failure = session.connection_state == "disconnected"
            || session.exit_reason == "connection_lost"
            || session.exit_code.is_some_and(|code| code != 0);
        if is_failure {
            let summary = if session.connection_state == "disconnected"
                || session.exit_reason == "connection_lost"
            {
                "Remote SSH terminal disconnected".to_owned()
            } else {
                format!(
                    "Terminal exited with code {}",
                    session.exit_code.unwrap_or(-1)
                )
            };
            items.push(AttentionItem {
                item_id: format!("pty:{}:failure", session.id),
                kind: AttentionKind::Failure,
                session_id: Some(session.id.clone()),
                session_kind: SessionKind::Pty,
                host_label,
                target_id,
                title,
                project_name,
                tool_id: Some(session.tool_id.clone()),
                summary,
                pending_count: 1,
                expires_at: None,
                updated_at: now,
                secret_aliases: Vec::new(),
            });
        }
    }

    sort_attention_items(&mut items);

    BackendAttentionSnapshot {
        items,
        secret_notices,
        running_count,
    }
}

/// Tracks previously observed attention item keys so only newly-entered items trigger notifications.
#[derive(Default)]
pub struct AttentionTracker {
    seen_keys: HashSet<String>,
}

impl AttentionTracker {
    /// Update seen state and return newly entered `AttentionItem`s that should be notified.
    pub fn diff_new<'a>(&mut self, items: &'a [AttentionItem]) -> Vec<&'a AttentionItem> {
        let current: HashSet<String> = items.iter().map(|i| i.item_id.clone()).collect();
        let mut newly_entered = Vec::new();
        for item in items {
            if !self.seen_keys.contains(&item.item_id) {
                newly_entered.push(item);
            }
        }
        self.seen_keys = current;
        newly_entered
    }
}

fn derive_project_name(directory: &str) -> Option<String> {
    let trimmed = directory.trim();
    if trimmed.is_empty() {
        return None;
    }
    Path::new(trimmed)
        .file_name()
        .and_then(|name| name.to_str())
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapters::LaunchMode;

    fn sample_acp(
        id: &str,
        state: &'static str,
        approvals: u32,
        answers: u32,
        end_reason: &'static str,
    ) -> AcpAttentionSummary {
        AcpAttentionSummary {
            id: id.to_owned(),
            tool_id: "codex".to_owned(),
            directory: "/srv/project/cliora".to_owned(),
            title: format!("Session {id}"),
            state,
            last_turn_reason: "",
            end_reason,
            auth_error: None,
            target_id: None,
            host_label: "local".to_owned(),
            pending_approvals: approvals,
            pending_answers: answers,
            seq: 1,
        }
    }

    fn sample_pty(id: &str, running: bool, exit_code: Option<i32>, conn: &'static str) -> SessionSnapshot {
        SessionSnapshot {
            id: id.to_owned(),
            tool_id: "claude".to_owned(),
            project_id: Some("remote:prod:p1".to_owned()),
            directory: "/srv/app".to_owned(),
            mode: LaunchMode::Normal,
            running,
            exit_code,
            started_at: 100,
            connection_state: conn,
            exit_reason: if conn == "disconnected" { "connection_lost" } else { "process_exit" },
            reattachable: conn == "disconnected",
            remote_session_id: Some("rs-1".to_owned()),
            remote_end_result: None,
            state_revision: 1,
        }
    }

    #[test]
    fn backend_attention_aggregates_headless_with_strict_priority_order() {
        let acp = vec![
            sample_acp("s-fail", "failed", 0, 0, "failed"),
            sample_acp("s-ans", "ready", 0, 1, ""),
            sample_acp("s-app", "waiting_permission", 2, 0, ""),
            sample_acp("s-run", "running", 0, 0, ""),
        ];
        let pty = vec![sample_pty("p-disc", false, Some(255), "disconnected")];
        let secrets = vec![ReadonlyPendingNotice {
            aliases: vec!["openai-prod".to_owned()],
            source: "Codex · Local".to_owned(),
            expires_at: 2000,
        }];

        let snap = aggregate_attention(&acp, &pty, &secrets, 1000);
        assert_eq!(snap.running_count, 1);
        assert_eq!(snap.secret_notices.len(), 1);
        let kinds: Vec<AttentionKind> = snap.items.iter().map(|i| i.kind).collect();
        assert_eq!(
            kinds,
            vec![
                AttentionKind::SecretDesktopOnly,
                AttentionKind::Approval,
                AttentionKind::Answer,
                AttentionKind::Failure,
                AttentionKind::Failure,
            ]
        );
        // Secret notice card preserves aliases and carries no approval_id anywhere.
        assert_eq!(snap.items[0].secret_aliases, vec!["openai-prod"]);
        let pty_item = snap
            .items
            .iter()
            .find(|i| i.session_id.as_deref() == Some("p-disc"))
            .unwrap();
        assert_eq!(pty_item.target_id.as_deref(), Some("prod"));

        let mut tracker = AttentionTracker::default();
        assert_eq!(tracker.diff_new(&snap.items).len(), 5);
        assert!(tracker.diff_new(&snap.items).is_empty());
    }

    #[test]
    fn pty_attention_resolves_remote_project_id_to_ssh_target_id_and_name() {
        let mut pty_session = sample_pty("p-ssh", false, Some(1), "disconnected");
        pty_session.project_id = Some("remote:rp-web-1".to_owned());

        let mut remote_hosts = RemoteProjectHostMap::new();
        remote_hosts.insert(
            "rp-web-1".to_owned(),
            ("target-prod-eu".to_owned(), "Prod EU".to_owned()),
        );

        let snap = aggregate_attention_with_hosts(&[], &[pty_session], &[], Some(&remote_hosts), 1000);
        assert_eq!(snap.items.len(), 1);
        let item = &snap.items[0];
        assert_eq!(item.target_id.as_deref(), Some("target-prod-eu"));
        assert_eq!(item.host_label, "Prod EU");

        // Verify DB-backed map resolution as well.
        let tmp = tempfile::tempdir().unwrap();
        let db = Database::open(&tmp.path().join("attn.db")).unwrap();
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO remote_targets (id, name, host, port, user_name, auth_method, enabled, created_at, updated_at)
                 VALUES ('t-staging', 'Staging Box', '10.0.0.8', 22, 'ops', 'agent', 1, 100, 100)",
                [],
            )
            .map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO remote_projects (id, target_id, name, path, preferred_tool, updated_at)
                 VALUES ('rp-api', 't-staging', 'API', '/srv/api', NULL, 100)",
                [],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
        .unwrap();

        let db_map = build_remote_project_host_map(&db);
        let (tid, label) = resolve_pty_remote_host(Some("remote:rp-api"), Some(&db_map));
        assert_eq!(tid.as_deref(), Some("t-staging"));
        assert_eq!(label, "Staging Box");

        // Unknown remote project falls back gracefully.
        let (fallback_tid, fallback_label) =
            resolve_pty_remote_host(Some("remote:unknown-rp"), Some(&db_map));
        assert_eq!(fallback_tid.as_deref(), Some("unknown-rp"));
        assert_eq!(fallback_label, "ssh:unknown-rp");
    }

    #[test]
    fn desktop_blocking_badge_state_counts_only_live_blocking_items() {
        let mut disconnected_acp = sample_acp("s-disc", "closed", 0, 0, "exited");
        disconnected_acp.last_turn_reason = "disconnected";
        let acp = vec![
            sample_acp("s-fail", "failed", 0, 0, "failed"),
            disconnected_acp,
            sample_acp("s-ans", "ready", 0, 1, ""),
            sample_acp("s-auth", "auth_required", 0, 0, ""),
            sample_acp("s-app", "waiting_permission", 2, 0, ""),
            sample_acp("s-run", "running", 0, 0, ""),
        ];
        let pty = vec![
            sample_pty("p-disc", false, Some(255), "disconnected"),
            sample_pty("p-fail", false, Some(1), "connected"),
            sample_pty("p-live", true, None, "connected"),
        ];
        let secrets = vec![ReadonlyPendingNotice {
            aliases: vec!["openai-prod".to_owned()],
            source: "Codex · Local".to_owned(),
            expires_at: 2000,
        }];

        let snap = aggregate_attention(&acp, &pty, &secrets, 1000);
        let (blocking_count, session_ids, running_count) = desktop_blocking_badge_state(&snap);

        // Only secret prompt + approval + answer + auth_required count for desktop Dock badge.
        assert_eq!(blocking_count, 4);
        assert_eq!(running_count, 2);
        assert!(session_ids.contains("s-app"));
        assert!(session_ids.contains("s-ans"));
        assert!(session_ids.contains("s-auth"));
        assert!(!session_ids.contains("s-fail"));
        assert!(!session_ids.contains("s-disc"));
        assert!(!session_ids.contains("p-disc"));
        assert!(!session_ids.contains("p-fail"));

        // When only historical failures / disconnected sessions remain, desktop badge count is 0.
        let failures_only = aggregate_attention(
            &[sample_acp("s-fail-2", "failed", 0, 0, "failed")],
            &[sample_pty("p-old-fail", false, Some(1), "connected")],
            &[],
            1000,
        );
        let (zero_blocking, zero_ids, zero_running) = desktop_blocking_badge_state(&failures_only);
        assert_eq!(zero_blocking, 0);
        assert!(zero_ids.is_empty());
        assert_eq!(zero_running, 0);
    }
}
