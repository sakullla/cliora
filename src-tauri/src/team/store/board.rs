//! Desktop projections. A single WAL snapshot supplies team-wide counters and
//! just one page of the selected tab. The task picker never needs contracts.

use super::*;

const PAGE_SIZE: usize = 24;

#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BoardView {
    #[default]
    Tasks,
    Members,
    Mailbox,
    Approvals,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct BoardQuery {
    pub view: BoardView,
    pub page: u32,
    pub status: Option<TaskStatus>,
    pub member_id: Option<String>,
    pub depends_on: Option<String>,
    pub search: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamBoard {
    #[serde(flatten)]
    pub detail: TeamDetail,
    pub page: usize,
    pub page_size: usize,
    pub matching: usize,
    pub references: Vec<TaskReference>,
    pub lease_warnings: HashMap<String, LeaseWarning>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaseWarning {
    pub conflicting_task_id: String,
    pub existing_pattern: String,
    pub requested_pattern: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskReference {
    pub id: String,
    pub title: String,
    pub status: TaskStatus,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskChoices {
    pub tasks: Vec<TaskReference>,
    pub has_more: bool,
}

pub(super) type Counts = Vec<(TaskStatus, usize)>;

fn read_counts(
    stmt: &mut rusqlite::Statement<'_>,
    params: impl rusqlite::Params,
) -> Result<Counts, String> {
    let rows = stmt
        .query_map(params, |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? as usize))
        })
        .map_err(|e| e.to_string())?;
    rows.map(|r| {
        let (status, n) = r.map_err(|e| e.to_string())?;
        Ok((TaskStatus::parse(&status)?, n))
    })
    .collect()
}

pub(super) fn metrics(
    conn: &Connection,
    team: &TeamRecord,
    total_tokens: u64,
    interrupted_members: usize,
) -> Result<(TeamMetrics, Counts), String> {
    let active_leases = conn
        .query_row(
            "SELECT COUNT(*) FROM agent_team_leases WHERE team_id = ?1 AND active = 1",
            [&team.id],
            |row| row.get::<_, i64>(0).map(|n| n as usize),
        )
        .map_err(|e| e.to_string())?;
    let mut metrics = TeamMetrics {
        auto_wake_count: team.auto_wake_count,
        mailbox_count: team.mailbox_count,
        retry_count: team.retry_count,
        estimated_cost_usd: team.estimated_cost_usd,
        total_tokens,
        active_leases,
        interrupted_members,
        ..TeamMetrics::default()
    };
    let mut stmt = conn
        .prepare("SELECT status, COUNT(*) FROM agent_team_tasks WHERE team_id = ?1 GROUP BY status")
        .map_err(|e| e.to_string())?;
    let counts = read_counts(&mut stmt, [&team.id])?;
    for &(status, n) in &counts {
        metrics.total_tasks += n;
        match status {
            TaskStatus::Ready => metrics.ready_tasks = n,
            TaskStatus::Blocked => metrics.blocked_tasks = n,
            TaskStatus::InProgress | TaskStatus::Verifying => metrics.active_tasks += n,
            TaskStatus::WaitingHuman => metrics.waiting_human_tasks = n,
            TaskStatus::Paused => metrics.paused_tasks = n,
            TaskStatus::Completed => metrics.completed_tasks = n,
            TaskStatus::Failed => metrics.failed_tasks = n,
            TaskStatus::Cancelled => metrics.cancelled_tasks = n,
            _ => {}
        }
    }
    metrics.all_tasks_completed = metrics.total_tasks > 0
        && metrics.completed_tasks > 0
        && (metrics.completed_tasks + metrics.cancelled_tasks == metrics.total_tasks);
    Ok((metrics, counts))
}

pub(super) fn read_references(
    stmt: &mut rusqlite::Statement<'_>,
    params: impl rusqlite::Params,
) -> Result<Vec<TaskReference>, String> {
    let rows = stmt
        .query_map(params, |r| {
            Ok((r.get(0)?, r.get(1)?, r.get::<_, String>(2)?))
        })
        .map_err(|e| e.to_string())?;
    rows.map(|r| {
        let (id, title, status) = r.map_err(|e| e.to_string())?;
        Ok(TaskReference {
            id,
            title,
            status: TaskStatus::parse(&status)?,
        })
    })
    .collect()
}

pub fn task_choices(
    db: &Database,
    team_id: &str,
    search: &str,
    page: u32,
) -> Result<TaskChoices, String> {
    db.with_read_connection(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT id, title, status FROM agent_team_tasks WHERE team_id = ?1
             AND (?2 = '' OR instr(lower(title), lower(?2)) OR instr(id, ?2))
             ORDER BY created_at DESC, id DESC LIMIT ?3 OFFSET ?4",
            )
            .map_err(|e| e.to_string())?;
        let mut tasks = read_references(
            &mut stmt,
            params![
                team_id,
                search.trim(),
                PAGE_SIZE as i64 + 1,
                i64::from(page) * PAGE_SIZE as i64
            ],
        )?;
        let has_more = tasks.len() > PAGE_SIZE;
        tasks.truncate(PAGE_SIZE);
        Ok(TaskChoices { tasks, has_more })
    })
}

fn last_page(requested: u32, matching: usize) -> usize {
    (requested as usize).min(matching.saturating_sub(1) / PAGE_SIZE)
}

// The default path uses the existing (team_id, status, priority, created_at)
// index. Skip entire status groups before loading any task body or dependency.
const TASK_FILTERS: &str = "team_id = ?1
    AND (?2 IS NULL OR assigned_member_id = ?2 OR claimed_by_member_id = ?2)
    AND (?3 IS NULL OR EXISTS (SELECT 1 FROM agent_team_task_deps d
        WHERE d.task_id = agent_team_tasks.id AND d.depends_on_task_id = ?3))
    AND (?4 = '' OR instr(lower(title), lower(?4)) OR instr(lower(goal), lower(?4))
        OR instr(lower(owned_paths_json), lower(?4)) OR instr(id, ?4))";

fn task_page(
    conn: &Connection,
    team_id: &str,
    query: &BoardQuery,
    mut counts: Counts,
    board: &mut TeamBoard,
) -> Result<(), String> {
    let search = query.search.trim();
    if query.member_id.is_some() || query.depends_on.is_some() || !search.is_empty() {
        let mut stmt = conn
            .prepare(&format!(
            "SELECT status, COUNT(*) FROM agent_team_tasks WHERE {TASK_FILTERS} GROUP BY status"
        ))
            .map_err(|e| e.to_string())?;
        counts = read_counts(
            &mut stmt,
            params![team_id, query.member_id, query.depends_on, search],
        )?;
    }
    counts.retain(|&(status, _)| query.status.is_none_or(|s| status == s));
    counts.sort_by_key(|(s, _)| match s {
        TaskStatus::WaitingHuman => 0,
        TaskStatus::Verifying => 1,
        TaskStatus::InProgress => 2,
        TaskStatus::Ready => 3,
        TaskStatus::Blocked => 4,
        TaskStatus::Pending => 5,
        TaskStatus::Paused => 6,
        TaskStatus::Failed => 7,
        TaskStatus::Completed => 8,
        TaskStatus::Cancelled => 9,
    });
    board.matching = counts.iter().map(|(_, n)| n).sum();
    board.page = last_page(query.page, board.matching);
    let mut offset = board.page * PAGE_SIZE;
    let tasks = &mut board.detail.tasks;
    let mut stmt = conn.prepare(&format!(
        "{SELECT_TASK} WHERE {TASK_FILTERS} AND status = ?5 ORDER BY priority DESC, created_at, id LIMIT ?6 OFFSET ?7"
    )).map_err(|e| e.to_string())?;
    for (status, n) in counts {
        if offset >= n {
            offset -= n;
            continue;
        }
        let rows = stmt
            .query_map(
                params![
                    team_id,
                    query.member_id,
                    query.depends_on,
                    search,
                    status.as_str(),
                    (PAGE_SIZE - tasks.len()) as i64,
                    offset as i64
                ],
                map_task_row,
            )
            .map_err(|e| e.to_string())?;
        for row in rows {
            tasks.push(row.map_err(|e| e.to_string())??);
        }
        offset = 0;
        if tasks.len() == PAGE_SIZE {
            break;
        }
    }
    if tasks.is_empty() {
        return Ok(());
    }
    let mut deps = conn
        .prepare(
            "SELECT task_id, depends_on_task_id FROM agent_team_task_deps
         WHERE task_id IN (SELECT value FROM json_each(?1)) ORDER BY task_id, depends_on_task_id",
        )
        .map_err(|e| e.to_string())?;
    let ids: Vec<_> = tasks.iter().map(|t| &t.id).collect();
    let rows = deps
        .query_map([serde_json::json!(ids).to_string()], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .map_err(|e| e.to_string())?;
    let mut refs = HashSet::new();
    for row in rows {
        let (task_id, dep) = row.map_err(|e| e.to_string())?;
        if let Some(task) = tasks.iter_mut().find(|t| t.id == task_id) {
            refs.insert(dep.clone());
            task.depends_on.push(dep);
        }
    }
    board.references = references(conn, team_id, &refs)?;
    Ok(())
}

pub(super) fn references(
    conn: &Connection,
    team_id: &str,
    ids: &HashSet<String>,
) -> Result<Vec<TaskReference>, String> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut stmt = conn
        .prepare(
            "SELECT id, title, status FROM agent_team_tasks
         WHERE team_id = ?1 AND id IN (SELECT value FROM json_each(?2)) ORDER BY id",
        )
        .map_err(|e| e.to_string())?;
    read_references(
        &mut stmt,
        params![team_id, serde_json::json!(ids).to_string()],
    )
}

fn project_leases(board: &mut TeamBoard, active: Vec<TeamLeaseRecord>) {
    if active.is_empty() || board.detail.tasks.is_empty() {
        return;
    }
    let detail = &mut board.detail;
    let visible: HashSet<_> = detail.tasks.iter().map(|task| &task.id).collect();
    detail.active_leases = active
        .iter()
        .filter(|lease| visible.contains(&lease.task_id))
        .cloned()
        .collect();
    let mut leases = LeaseIndex::default();
    leases.extend(active);
    for task in &detail.tasks {
        if !matches!(
            task.status,
            TaskStatus::Ready | TaskStatus::Pending | TaskStatus::Blocked
        ) {
            continue;
        }
        let root = task
            .assigned_member_id
            .as_ref()
            .and_then(|id| detail.members.iter().find(|m| &m.id == id))
            .and_then(|member| member.worktree_path.as_deref())
            .unwrap_or(&detail.team.workspace_dir);
        if let Some((lease, requested)) = leases.first(root, &task.id, &task.owned_paths) {
            board.lease_warnings.insert(
                task.id.clone(),
                LeaseWarning {
                    conflicting_task_id: lease.task_id.clone(),
                    existing_pattern: lease.path_pattern.clone(),
                    requested_pattern: requested.into(),
                },
            );
        }
    }
}

pub fn get_board(db: &Database, team_id: &str, query: &BoardQuery) -> Result<TeamBoard, String> {
    db.with_read_connection(|conn| {
        let team = load_team_conn(conn, team_id)?;
        let members = list_members_conn(conn, team_id)?;
        let total_tokens = members.iter().map(|m| m.tokens_used).sum();
        let interrupted_members = members
            .iter()
            .filter(|m| m.status == MemberStatus::Paused && m.session_id.is_none())
            .count();
        let (metrics, counts) = metrics(conn, &team, total_tokens, interrupted_members)?;
        let mut board = TeamBoard {
            detail: TeamDetail {
                team,
                members,
                active_leases: vec![],
                metrics,
                tasks: vec![],
                mailbox: vec![],
            },
            page: 0,
            page_size: PAGE_SIZE,
            matching: 0,
            references: vec![],
            lease_warnings: HashMap::new(),
        };
        match query.view {
            BoardView::Tasks => {
                task_page(conn, team_id, query, counts, &mut board)?;
                if board.detail.metrics.active_leases > 0 && !board.detail.tasks.is_empty() {
                    project_leases(&mut board, list_active_leases_conn(conn, team_id)?);
                }
            }
            BoardView::Mailbox => {
                board.matching = conn
                    .query_row(
                        "SELECT COUNT(*) FROM agent_team_mailbox WHERE team_id = ?1",
                        [team_id],
                        |r| r.get::<_, i64>(0).map(|n| n as usize),
                    )
                    .map_err(|e| e.to_string())?;
                board.page = last_page(query.page, board.matching);
                board.detail.mailbox =
                    list_mailbox_conn(conn, team_id, PAGE_SIZE, board.page * PAGE_SIZE)?;
                let ids = board
                    .detail
                    .mailbox
                    .iter()
                    .filter_map(|m| m.task_id.clone())
                    .collect();
                board.references = references(conn, team_id, &ids)?;
            }
            BoardView::Members | BoardView::Approvals => {}
        }
        Ok(board)
    })
}
