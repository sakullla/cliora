//! Compact read-only projections for the team workspace. A list or a graph never carries
//! a task contract. The full record is read for the one task the user opens.

use super::board::{self, LeaseWarning, TaskReference};
use super::*;
use std::cmp::Reverse;
use std::collections::BTreeMap;

pub const OVERVIEW_LIMIT: usize = 200;
pub const GRAPH_LIMIT: usize = 500;
pub const ACTIVITY_LIMIT: usize = 40;
const DEPENDENT_LIMIT: usize = 50;
const REASON_BYTES: usize = 240;
const SUMMARY_BYTES: usize = 480;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamMemberSummary {
    pub id: String,
    pub name: String,
    pub is_lead: bool,
    pub tool_id: String,
    pub session_id: Option<String>,
    pub last_session_id: Option<String>,
    pub native_session_id: Option<String>,
    pub status: MemberStatus,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamListItem {
    #[serde(flatten)]
    pub team: TeamRecord,
    pub members: Vec<TeamMemberSummary>,
}

pub fn list(db: &Database) -> Result<Vec<TeamListItem>, String> {
    db.with_read_connection(|conn| {
        let teams = list_teams_conn(conn)?;
        let mut stmt = conn
            .prepare(
                "SELECT team_id, id, name, is_lead, tool_id, session_id, status, last_session_id, native_session_id
                 FROM agent_team_members ORDER BY team_id, is_lead DESC, created_at, rowid",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                let member = TeamMemberSummary {
                    id: r.get(1)?,
                    name: r.get(2)?,
                    is_lead: r.get(3)?,
                    tool_id: r.get(4)?,
                    session_id: r.get(5)?,
                    last_session_id: r.get(7)?,
                    native_session_id: r.get(8)?,
                    status: MemberStatus::Idle,
                };
                Ok((r.get::<_, String>(0)?, member, r.get::<_, String>(6)?))
            })
            .map_err(|e| e.to_string())?;
        let mut members: HashMap<String, Vec<TeamMemberSummary>> = HashMap::new();
        for row in rows {
            let (team_id, mut member, status) = row.map_err(|e| e.to_string())?;
            member.status = MemberStatus::parse(&status)?;
            members.entry(team_id).or_default().push(member);
        }
        Ok(teams
            .into_iter()
            .map(|team| TeamListItem {
                members: members.remove(&team.id).unwrap_or_default(),
                team,
            })
            .collect())
    })
}

/// The part of a task that decides its place in a list.
struct Candidate {
    id: String,
    title: String,
    status: TaskStatus,
    priority: i32,
    created_at: i64,
    updated_at: i64,
    assigned_member_id: Option<String>,
    claimed_by_member_id: Option<String>,
    reviewer_id: Option<String>,
    paths_json: String,
}

fn is_finished(status: TaskStatus) -> bool {
    matches!(status, TaskStatus::Completed | TaskStatus::Cancelled)
}

/// `with_paths` is only set while leases are active. Without one nothing can conflict.
fn candidates(
    conn: &Connection,
    team_id: &str,
    finished: bool,
    with_paths: bool,
) -> Result<Vec<Candidate>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, title, status, priority, created_at, updated_at, assigned_member_id,
                    claimed_by_member_id, CASE WHEN ?3 AND status = 'ready' THEN owned_paths_json ELSE '[]' END,
                    json_extract(verification_gate_json, '$.reviewerMemberId')
             FROM agent_team_tasks
             WHERE team_id = ?1 AND (?2 OR status NOT IN ('completed', 'cancelled'))",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![team_id, finished, with_paths], |r| {
            let status: String = r.get(2)?;
            Ok(TaskStatus::parse(&status).and_then(|status| {
                (|| {
                    Ok(Candidate {
                        id: r.get(0)?,
                        title: r.get(1)?,
                        status,
                        priority: r.get(3)?,
                        created_at: r.get(4)?,
                        updated_at: r.get(5)?,
                        assigned_member_id: r.get(6)?,
                        claimed_by_member_id: r.get(7)?,
                        paths_json: r.get(8)?,
                        reviewer_id: r.get(9)?,
                    })
                })()
                .map_err(|e: rusqlite::Error| e.to_string())
            }))
        })
        .map_err(|e| e.to_string())?;
    rows.map(|row| row.map_err(|e| e.to_string())?).collect()
}

/// What needs the user comes first, then running work, then what starts next.
fn rank(status: TaskStatus, conflicting: bool) -> u8 {
    match status {
        TaskStatus::WaitingHuman => 0,
        TaskStatus::Failed => 1,
        TaskStatus::Paused => 2,
        TaskStatus::Ready if conflicting => 3,
        TaskStatus::Verifying => 4,
        TaskStatus::InProgress => 5,
        TaskStatus::Ready => 6,
        TaskStatus::Blocked => 7,
        TaskStatus::Pending => 8,
        TaskStatus::Completed => 9,
        TaskStatus::Cancelled => 10,
    }
}

fn sort_candidates(tasks: &mut [Candidate], conflicts: &HashMap<String, LeaseWarning>) {
    tasks.sort_by(|a, b| {
        let key = |t: &Candidate| (rank(t.status, conflicts.contains_key(&t.id)), Reverse(t.priority), t.created_at);
        key(a).cmp(&key(b)).then_with(|| a.id.cmp(&b.id))
    });
}

/// The scheduler offers an unassigned task to every member but its reviewer, so it only
/// has to wait when all of their directories are taken.
fn conflict(
    team: &TeamRecord,
    members: &[TeamMemberRecord],
    leases: &LeaseIndex,
    task_id: &str,
    assigned: Option<&str>,
    reviewer: Option<&str>,
    paths: &[String],
) -> Option<LeaseWarning> {
    let mut found = None;
    for member in members {
        if assigned.map_or(reviewer == Some(member.id.as_str()), |id| id != member.id) {
            continue;
        }
        let (lease, requested) = leases.first(&effective_member_worktree(team, member), task_id, paths)?;
        found.get_or_insert_with(|| LeaseWarning {
            conflicting_task_id: lease.task_id.clone(),
            existing_pattern: lease.path_pattern.clone(),
            requested_pattern: requested.into(),
        });
    }
    found
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamTaskRow {
    pub id: String,
    pub title: String,
    pub status: TaskStatus,
    pub priority: i32,
    pub assigned_member_id: Option<String>,
    pub claimed_by_member_id: Option<String>,
    /// `command` or `reviewer`. Only a task with a gate can be released by the user.
    pub gate_kind: Option<String>,
    pub reviewer_member_id: Option<String>,
    pub status_reason: Option<String>,
    pub last_gate_diagnostic: Option<String>,
    pub gate_retries: u32,
    pub max_retries: u32,
    pub started_at: Option<i64>,
    pub updated_at: i64,
    pub open_dependencies: usize,
    /// Set when a ready task cannot start because a running task holds its paths.
    pub conflict: Option<LeaseWarning>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamOverview {
    pub team: TeamRecord,
    pub members: Vec<TeamMemberRecord>,
    pub metrics: TeamMetrics,
    /// Statuses without a task are absent.
    pub status_counts: BTreeMap<&'static str, usize>,
    pub tasks: Vec<TeamTaskRow>,
    pub offset: usize,
    /// Unfinished tasks after this page. Continue at `offset + tasks.len()`.
    pub remaining: usize,
    /// Advisory IDs of `in_progress` tasks exceeding `config.stalledTaskMinutes`.
    pub stalled_task_ids: Vec<String>,
}

pub fn overview(db: &Database, team_id: &str, offset: usize) -> Result<TeamOverview, String> {
    db.with_read_connection(|conn| {
        let team = load_team_conn(conn, team_id)?;
        let members = list_members_conn(conn, team_id)?;
        let total_tokens = members.iter().map(|m| m.tokens_used).sum();
        let interrupted_members = members
            .iter()
            .filter(|m| m.status == MemberStatus::Paused && m.session_id.is_none())
            .count();
        let (metrics, counts) = board::metrics(conn, &team, total_tokens, interrupted_members)?;
        let mut leases = LeaseIndex::default();
        if metrics.active_leases > 0 {
            leases.extend(list_active_leases_conn(conn, team_id)?);
        }
        let mut open = candidates(conn, team_id, false, !leases.is_empty())?;
        let stalled_task_ids = if let Some(minutes) = team.stalled_task_minutes() {
            let cutoff = now_ms().saturating_sub(i64::from(minutes) * 60_000);
            open.iter()
                .filter(|t| t.status == TaskStatus::InProgress && t.updated_at < cutoff)
                .map(|t| t.id.clone())
                .collect()
        } else {
            Vec::new()
        };
        let mut conflicts = HashMap::new();
        for task in &open {
            if task.paths_json == "[]" {
                continue;
            }
            let paths = decode_owned_paths(&task.paths_json)?;
            let (assigned, reviewer) = (task.assigned_member_id.as_deref(), task.reviewer_id.as_deref());
            if let Some(found) = conflict(&team, &members, &leases, &task.id, assigned, reviewer, &paths) {
                conflicts.insert(task.id.clone(), found);
            }
        }
        sort_candidates(&mut open, &conflicts);
        let total = open.len();
        let page: Vec<_> = open.into_iter().skip(offset).take(OVERVIEW_LIMIT).map(|t| t.id).collect();
        let tasks = rows(conn, &page, &mut conflicts)?;
        Ok(TeamOverview {
            team,
            members,
            metrics,
            status_counts: counts.into_iter().map(|(status, n)| (status.as_str(), n)).collect(),
            remaining: total.saturating_sub(offset.saturating_add(tasks.len())),
            tasks,
            offset,
            stalled_task_ids,
        })
    })
}

fn rows(
    conn: &Connection,
    ids: &[String],
    conflicts: &mut HashMap<String, LeaseWarning>,
) -> Result<Vec<TeamTaskRow>, String> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut stmt = conn
        .prepare(
            "SELECT t.id, t.title, t.status, t.priority, t.assigned_member_id, t.claimed_by_member_id,
                    json_extract(t.verification_gate_json, '$.kind'),
                    json_extract(t.verification_gate_json, '$.reviewerMemberId'),
                    t.status_reason, t.gate_retries, t.max_retries, t.started_at, t.updated_at,
                    (SELECT COUNT(*) FROM agent_team_task_deps d
                     JOIN agent_team_tasks u ON u.id = d.depends_on_task_id
                     WHERE d.task_id = t.id
                       AND NOT (u.status = 'completed' OR (u.status = 'cancelled' AND u.skip_unblocks_downstream = 1))),
                    t.last_gate_diagnostic
             FROM json_each(?1) page JOIN agent_team_tasks t ON t.id = page.value ORDER BY page.key",
        )
        .map_err(|e| e.to_string())?;
    let found = stmt
        .query_map([serde_json::json!(ids).to_string()], |r| {
            let id: String = r.get(0)?;
            let row = TeamTaskRow {
                conflict: conflicts.remove(&id),
                id,
                title: r.get(1)?,
                status: TaskStatus::Pending,
                priority: r.get(3)?,
                assigned_member_id: r.get(4)?,
                claimed_by_member_id: r.get(5)?,
                gate_kind: r.get(6)?,
                reviewer_member_id: r.get(7)?,
                status_reason: r.get::<_, Option<String>>(8)?.map(|text| clip(&text, REASON_BYTES)),
                last_gate_diagnostic: r.get::<_, Option<String>>(14)?.map(|text| clip(&text, REASON_BYTES)),
                gate_retries: r.get::<_, i64>(9)?.max(0) as u32,
                max_retries: r.get::<_, i64>(10)?.max(0) as u32,
                started_at: r.get(11)?,
                updated_at: r.get(12)?,
                open_dependencies: r.get::<_, i64>(13)?.max(0) as usize,
            };
            Ok((row, r.get::<_, String>(2)?))
        })
        .map_err(|e| e.to_string())?;
    found
        .map(|row| {
            let (mut row, status) = row.map_err(|e| e.to_string())?;
            row.status = TaskStatus::parse(&status)?;
            Ok(row)
        })
        .collect()
}

fn clip(text: &str, bytes: usize) -> String {
    let short = dag::truncate_utf8(text, bytes);
    if short.len() < text.len() {
        format!("{short}…")
    } else {
        text.to_owned()
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamGraphNode {
    pub id: String,
    pub title: String,
    pub status: TaskStatus,
    pub assigned_member_id: Option<String>,
    pub claimed_by_member_id: Option<String>,
    /// Direct prerequisites that did not fit into the graph.
    pub hidden_dependencies: usize,
}

/// `from` has to finish before `to` can start.
#[derive(Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct TeamGraphEdge {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamGraph {
    pub team_id: String,
    pub nodes: Vec<TeamGraphNode>,
    pub edges: Vec<TeamGraphEdge>,
    pub total_tasks: usize,
    pub hidden_tasks: usize,
}

pub fn graph(db: &Database, team_id: &str) -> Result<TeamGraph, String> {
    db.with_read_connection(|conn| {
        load_team_conn(conn, team_id)?;
        let tasks = candidates(conn, team_id, true, false)?;
        let mut deps = load_deps_map_conn(conn, team_id)?;
        let total_tasks = tasks.len();
        let (mut finished, mut nodes): (Vec<_>, Vec<_>) =
            tasks.into_iter().partition(|task| is_finished(task.status));
        sort_candidates(&mut nodes, &HashMap::new());
        // Finished work only explains the open part. Its direct prerequisites come first,
        // then the most recent results fill what is left.
        let direct: HashSet<&String> = nodes.iter().filter_map(|t| deps.get(&t.id)).flatten().collect();
        finished.sort_by(|a, b| {
            let key = |t: &Candidate| (!direct.contains(&t.id), Reverse(t.updated_at));
            key(a).cmp(&key(b)).then_with(|| a.id.cmp(&b.id))
        });
        nodes.extend(finished);
        nodes.truncate(GRAPH_LIMIT);

        let shown: HashSet<String> = nodes.iter().map(|t| t.id.clone()).collect();
        let mut edges = Vec::new();
        let nodes: Vec<_> = nodes
            .into_iter()
            .map(|task| {
                let mut hidden_dependencies = 0;
                for from in deps.remove(&task.id).unwrap_or_default() {
                    if shown.contains(&from) {
                        edges.push(TeamGraphEdge { from, to: task.id.clone() });
                    } else {
                        hidden_dependencies += 1;
                    }
                }
                TeamGraphNode {
                    id: task.id,
                    title: task.title,
                    status: task.status,
                    assigned_member_id: task.assigned_member_id,
                    claimed_by_member_id: task.claimed_by_member_id,
                    hidden_dependencies,
                }
            })
            .collect();
        edges.sort_unstable();
        Ok(TeamGraph {
            team_id: team_id.to_owned(),
            hidden_tasks: total_tasks - nodes.len(),
            nodes,
            edges,
            total_tasks,
        })
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamTaskView {
    pub task: TeamTaskRecord,
    pub dependencies: Vec<TaskReference>,
    pub dependents: Vec<TaskReference>,
    pub dependent_count: usize,
    pub active_leases: Vec<TeamLeaseRecord>,
    pub conflict: Option<LeaseWarning>,
}

pub fn task(db: &Database, team_id: &str, task_id: &str) -> Result<TeamTaskView, String> {
    db.with_read_connection(|conn| {
        let team = load_team_conn(conn, team_id)?;
        let task = load_task_conn(conn, task_id)?;
        if task.team_id != team_id {
            return Err("任务不属于当前团队".into());
        }
        let related = |from: &str, to: &str, limit: i64| {
            let mut stmt = conn
                .prepare(&format!(
                    "SELECT t.id, t.title, t.status FROM agent_team_task_deps d
                     JOIN agent_team_tasks t ON t.id = d.{to}
                     WHERE d.{from} = ?1 ORDER BY t.created_at, t.id LIMIT ?2"
                ))
                .map_err(|e| e.to_string())?;
            board::read_references(&mut stmt, params![task_id, limit])
        };
        let dependencies = related("task_id", "depends_on_task_id", -1)?;
        let dependents = related("depends_on_task_id", "task_id", DEPENDENT_LIMIT as i64)?;
        let dependent_count = conn
            .query_row(
                "SELECT COUNT(*) FROM agent_team_task_deps WHERE depends_on_task_id = ?1",
                [task_id],
                |r| r.get::<_, i64>(0).map(|n| n as usize),
            )
            .map_err(|e| e.to_string())?;
        let leases = list_active_leases_conn(conn, team_id)?;
        let active_leases = leases.iter().filter(|lease| lease.task_id == task.id).cloned().collect();
        let mut found = None;
        if !leases.is_empty()
            && matches!(task.status, TaskStatus::Ready | TaskStatus::Pending | TaskStatus::Blocked)
        {
            let members = list_members_conn(conn, team_id)?;
            let assigned = task.assigned_member_id.as_deref();
            let reviewer = match &task.verification_gate {
                Some(VerificationGate::Reviewer { reviewer_member_id, .. }) => Some(reviewer_member_id.as_str()),
                _ => None,
            };
            let mut index = LeaseIndex::default();
            index.extend(leases);
            found = conflict(&team, &members, &index, &task.id, assigned, reviewer, &task.owned_paths);
        }
        Ok(TeamTaskView { task, dependencies, dependents, dependent_count, active_leases, conflict: found })
    })
}

/// Later entries sort first when several share one millisecond.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActivityKind {
    TaskStarted,
    TaskCompleted,
    Message,
}

/// Points at the last entry of a page. New entries never move the next page.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ActivityCursor {
    pub at: i64,
    pub kind: ActivityKind,
    pub id: String,
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum TeamActivityItem {
    Message {
        at: i64,
        message: TeamMailboxRecord,
        task: Option<TaskReference>,
    },
    TaskStarted {
        at: i64,
        task: TaskReference,
        member_id: Option<String>,
    },
    TaskCompleted {
        at: i64,
        task: TaskReference,
        member_id: Option<String>,
        summary: String,
    },
}

impl TeamActivityItem {
    fn position(&self) -> ActivityCursor {
        let (at, kind, id) = match self {
            Self::Message { at, message, .. } => (*at, ActivityKind::Message, &message.id),
            Self::TaskStarted { at, task, .. } => (*at, ActivityKind::TaskStarted, &task.id),
            Self::TaskCompleted { at, task, .. } => (*at, ActivityKind::TaskCompleted, &task.id),
        };
        ActivityCursor { at, kind, id: id.clone() }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamActivity {
    pub items: Vec<TeamActivityItem>,
    pub next_cursor: Option<ActivityCursor>,
}

/// Messages and the latest start and completion of each task, newest first. A member sees
/// what they sent or received, broadcasts included, and the tasks they claimed.
pub fn activity(
    db: &Database,
    team_id: &str,
    member_id: Option<&str>,
    before: Option<&ActivityCursor>,
) -> Result<TeamActivity, String> {
    db.with_read_connection(|conn| {
        load_team_conn(conn, team_id)?;
        if let Some(member_id) = member_id {
            member_is_lead(conn, team_id, member_id)?;
        }
        // Each source returns one entry more than a page, so the merge below is exact.
        let limit = ACTIVITY_LIMIT as i64 + 1;
        let at = before.map_or(i64::MAX, |c| c.at);
        // At the cursor's own millisecond a kind continues in full, after its ID, or not at all.
        let tie = |kind: ActivityKind| match before {
            Some(c) if c.kind > kind => (true, ""),
            Some(c) if c.kind == kind => (false, c.id.as_str()),
            _ => (before.is_none(), ""),
        };
        let mut items = Vec::new();

        let (whole, id) = tie(ActivityKind::Message);
        let mut stmt = conn
            .prepare(&format!(
                "{} WHERE team_id = ?1 AND created_at <= ?2 AND (created_at < ?2 OR ?3 OR id < ?4)
                   AND (?5 IS NULL OR from_member_id = ?5 OR to_member_id = ?5 OR EXISTS (
                     SELECT 1 FROM agent_team_mailbox_receipts WHERE message_id = b.id AND member_id = ?5))
                 ORDER BY created_at DESC, id DESC LIMIT ?6",
                mailbox::SELECT_MESSAGE
            ))
            .map_err(|e| e.to_string())?;
        let messages = stmt
            .query_map(params![team_id, at, whole, id, member_id, limit], map_mailbox_row)
            .map_err(|e| e.to_string())?;
        for message in messages {
            let message = message.map_err(|e| e.to_string())??;
            items.push(TeamActivityItem::Message { at: message.created_at, message, task: None });
        }

        for (kind, column, status) in [
            (ActivityKind::TaskStarted, "started_at", ""),
            (ActivityKind::TaskCompleted, "completed_at", "AND status = 'completed'"),
        ] {
            let (whole, id) = tie(kind);
            let mut stmt = conn
                .prepare(&format!(
                    "SELECT id, title, status, {column}, claimed_by_member_id, result_summary
                     FROM agent_team_tasks
                     WHERE team_id = ?1 AND {column} <= ?2 AND ({column} < ?2 OR ?3 OR id < ?4)
                       AND (?5 IS NULL OR claimed_by_member_id = ?5) {status}
                     ORDER BY {column} DESC, id DESC LIMIT ?6"
                ))
                .map_err(|e| e.to_string())?;
            let tasks = stmt
                .query_map(params![team_id, at, whole, id, member_id, limit], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, i64>(3)?,
                        r.get::<_, Option<String>>(4)?,
                        r.get::<_, String>(5)?,
                    ))
                })
                .map_err(|e| e.to_string())?;
            for row in tasks {
                let (id, title, status, at, member_id, summary) = row.map_err(|e| e.to_string())?;
                let task = TaskReference { id, title, status: TaskStatus::parse(&status)? };
                items.push(if kind == ActivityKind::TaskStarted {
                    TeamActivityItem::TaskStarted { at, task, member_id }
                } else {
                    TeamActivityItem::TaskCompleted { at, task, member_id, summary: clip(&summary, SUMMARY_BYTES) }
                });
            }
        }

        items.sort_by_cached_key(|item| Reverse(item.position()));
        let more = items.len() > ACTIVITY_LIMIT;
        items.truncate(ACTIVITY_LIMIT);
        let next_cursor = items.last().filter(|_| more).map(TeamActivityItem::position);

        let ids: HashSet<String> = items
            .iter()
            .filter_map(|item| match item {
                TeamActivityItem::Message { message, .. } => message.task_id.clone(),
                _ => None,
            })
            .collect();
        let references: HashMap<_, _> =
            board::references(conn, team_id, &ids)?.into_iter().map(|task| (task.id.clone(), task)).collect();
        for item in &mut items {
            if let TeamActivityItem::Message { message, task, .. } = item {
                *task = message.task_id.as_ref().and_then(|id| references.get(id)).cloned();
            }
        }
        Ok(TeamActivity { items, next_cursor })
    })
}
