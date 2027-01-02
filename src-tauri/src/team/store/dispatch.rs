//! Read only the work eligible for this dispatch event. Task claims and
//! wake reservations recheck current state in their own write transactions.

use super::*;
use std::sync::LazyLock;

pub(in crate::team) struct DispatchCandidate {
    pub id: String,
    pub priority: i32,
    pub created_at: i64,
    pub assigned_member_id: Option<String>,
    pub reviewer_id: Option<String>,
    pub paths_json: String,
}

pub(in crate::team) struct DispatchSnapshot {
    pub team: TeamRecord,
    pub members: Vec<TeamMemberRecord>,
    pub board_empty: bool,
    pub deferred: HashSet<String>,
    pub has_ready: bool,
}

/// One short read on the cached connection per dispatch event. Historical
/// contracts, dependency edges, leases and message bodies stay in SQLite.
pub(in crate::team) fn dispatch_snapshot(
    db: &Database,
    team_id: &str,
    on_idle: bool,
) -> Result<DispatchSnapshot, String> {
    db.with_connection(|conn| {
        let team = load_team_conn(conn, team_id)?;
        let mut snapshot = DispatchSnapshot {
            team, members: Vec::new(), board_empty: false, deferred: HashSet::new(), has_ready: false,
        };
        // An active team from an older version stays idle until the user opts in.
        if snapshot.team.status != TeamStatus::Active || !Database::agent_teams_enabled(conn)? {
            return Ok(snapshot);
        }
        // Task changes only dispatch ready work. The idle path also handles
        // kickoff and mail. Keep those reads out of the task-only path.
        if on_idle {
            let auto_mode = snapshot.team.orchestration_mode() == crate::team::dag::OrchestrationMode::Auto;
            snapshot.board_empty = auto_mode && !snapshot.team.lead_kickoff_sent() && conn.query_row(
                "SELECT NOT EXISTS(SELECT 1 FROM agent_team_tasks WHERE team_id = ?1)",
                [team_id], |row| row.get::<_, bool>(0),
            ).map_err(|e| e.to_string())?;
            let pending_sql = if auto_mode {
                "SELECT m.id FROM agent_team_members m
                 WHERE m.team_id = ?1 AND m.status IN ('idle', 'busy')
                   AND EXISTS (SELECT 1 FROM agent_team_mailbox_receipts r
                               WHERE r.member_id = m.id AND r.state = 'deferred' AND r.read_at IS NULL)"
            } else {
                "SELECT m.id FROM agent_team_members m
                 WHERE m.team_id = ?1 AND m.status IN ('idle', 'busy')
                   AND EXISTS (SELECT 1 FROM agent_team_mailbox_receipts r
                               JOIN agent_team_mailbox b ON b.id = r.message_id
                               WHERE r.member_id = m.id AND r.state = 'deferred' AND r.read_at IS NULL
                                 AND b.from_member_id IS NULL)"
            };
            let mut pending = conn.prepare_cached(pending_sql).map_err(|e| e.to_string())?;
            let recipients = pending.query_map([team_id], |r| r.get::<_, String>(0)).map_err(|e| e.to_string())?;
            for id in recipients {
                snapshot.deferred.insert(id.map_err(|e| e.to_string())?);
            }
        }
        snapshot.has_ready = !snapshot.board_empty && conn.prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM agent_team_tasks WHERE team_id = ?1
             AND status = 'ready' AND claimed_by_member_id IS NULL)",
        ).map_err(|e| e.to_string())?.query_row([team_id], |r| r.get(0)).map_err(|e| e.to_string())?;
        if snapshot.board_empty || snapshot.has_ready || snapshot.deferred.len() > 1 {
            snapshot.members = list_members_conn(conn, team_id)?;
        } else if let Some(id) = snapshot.deferred.iter().next() {
            // A single deferred recipient only needs that member's transport.
            snapshot.members.push(load_member_conn(conn, id)?);
        }
        Ok(snapshot)
    })
}

pub(in crate::team) const DISPATCH_PAGE_SIZE: usize = 32;

pub(in crate::team) const DISPATCH_SELECT: &str =
    "SELECT id, assigned_member_id, json_extract(verification_gate_json, '$.reviewerMemberId'),
            priority, created_at, owned_paths_json
     FROM agent_team_tasks
     WHERE team_id = ?1 AND status = 'ready' AND claimed_by_member_id IS NULL
       AND (assigned_member_id IS NULL OR assigned_member_id IN (SELECT value FROM json_each(?2)))";

// The ready index mixes descending priority and ascending (created_at, id).
// An OR across those two ranges scans all earlier rows at the same priority
// for every subsequent page. Seek inside the tie first, then start the next
// range only if there is still room. Completed claims may disappear between pages.
pub(in crate::team) static DISPATCH_PEERS: LazyLock<String> = LazyLock::new(|| {
    format!(
        "{DISPATCH_SELECT} AND priority = ?3 AND (created_at, id) > (?4, ?5)
     ORDER BY priority DESC, created_at, id LIMIT ?6"
    )
});
static DISPATCH_LOWER: LazyLock<String> = LazyLock::new(|| {
    format!("{DISPATCH_SELECT} AND priority < ?3 ORDER BY priority DESC, created_at, id LIMIT ?4")
});

fn append_candidates(
    conn: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
    page: &mut Vec<DispatchCandidate>,
) -> Result<(), String> {
    let mut stmt = conn.prepare_cached(sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params, |r| {
            Ok(DispatchCandidate {
                id: r.get(0)?,
                assigned_member_id: r.get(1)?,
                reviewer_id: r.get(2)?,
                priority: r.get(3)?,
                created_at: r.get(4)?,
                paths_json: r.get(5)?,
            })
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        page.push(row.map_err(|e| e.to_string())?);
    }
    Ok(())
}

pub(in crate::team) fn dispatch_candidates(
    db: &Database,
    team_id: &str,
    idle_members: &[&str],
    after: Option<&DispatchCandidate>,
) -> Result<Vec<DispatchCandidate>, String> {
    if idle_members.is_empty() {
        return Ok(Vec::new());
    }
    let ids = serde_json::to_string(idle_members).map_err(|e| e.to_string())?;
    db.with_connection(|conn| {
        let mut page = Vec::with_capacity(DISPATCH_PAGE_SIZE);
        let upper = if let Some(last) = after {
            append_candidates(
                conn,
                &DISPATCH_PEERS,
                params![
                    team_id,
                    ids,
                    last.priority,
                    last.created_at,
                    last.id,
                    DISPATCH_PAGE_SIZE as i64,
                ],
                &mut page,
            )?;
            i64::from(last.priority)
        } else {
            i64::from(i32::MAX) + 1
        };
        let remaining = DISPATCH_PAGE_SIZE - page.len();
        if remaining > 0 {
            append_candidates(
                conn,
                &DISPATCH_LOWER,
                params![team_id, ids, upper, remaining as i64,],
                &mut page,
            )?;
        }
        Ok(page)
    })
}
