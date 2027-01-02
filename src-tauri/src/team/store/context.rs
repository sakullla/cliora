//! Member-facing projections. The desktop owns the full board. A member
//! inspects a short index first, then pulls just the relevant task contract.

use super::*;
use serde_json::{json, Value};

const PAGE_SIZE: usize = 8;
const SCOPE_PREVIEW_BYTES: usize = 512;

fn page(
    conn: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
    map: impl FnMut(&rusqlite::Row<'_>) -> rusqlite::Result<Value>,
) -> Result<(Vec<Value>, bool), String> {
    let mut stmt = conn.prepare_cached(sql).map_err(|e| e.to_string())?;
    let rows = stmt.query_map(params, map).map_err(|e| e.to_string())?;
    let mut items = rows
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    let more = items.len() > PAGE_SIZE;
    items.truncate(PAGE_SIZE);
    Ok((items, more))
}

// A single offset advances the three lists together. The first page carries
// team-wide counters and instructions. Follow-up pages only carry new rows.
pub(in crate::team) fn status(
    db: &Database,
    team_id: &str,
    member_id: &str,
    offset: u32,
) -> Result<Value, String> {
    db.with_read_connection(|conn| {
        let (is_lead, instructions): (bool, Option<String>) = conn.query_row(
            "SELECT is_lead, CASE WHEN ?3 = 0 THEN role_prompt END
             FROM agent_team_members WHERE id = ?1 AND team_id = ?2",
            params![member_id, team_id, offset], |r| Ok((r.get(0)?, r.get(1)?)),
        ).optional().map_err(|e| e.to_string())?.ok_or("成员不属于当前团队")?;
        let limit = PAGE_SIZE as i64 + 1;
        let (roster, more_members) = page(conn,
            "SELECT id, name, role, is_lead, tool_id, launch_mode, status, worktree_path
             FROM agent_team_members WHERE team_id = ?1
             ORDER BY is_lead DESC, created_at, rowid LIMIT ?2 OFFSET ?3",
            params![team_id, limit, offset], |row| Ok(json!({
                "id": row.get::<_, String>(0)?, "name": row.get::<_, String>(1)?,
                "role": row.get::<_, String>(2)?, "isLead": row.get::<_, bool>(3)?,
                "toolId": row.get::<_, String>(4)?, "launchMode": row.get::<_, String>(5)?,
                "status": row.get::<_, String>(6)?, "worktreePath": row.get::<_, Option<String>>(7)?,
            })),
        )?;
        let (leases, more_leases) = page(conn,
            "SELECT member_id, task_id, path_pattern, worktree_root
             FROM agent_team_leases WHERE team_id = ?1 AND active = 1
             ORDER BY acquired_at, id LIMIT ?2 OFFSET ?3",
            params![team_id, limit, offset], |row| {
                let pattern: String = row.get(2)?;
                let root: String = row.get(3)?;
                let mut lease = json!({
                    "memberId": row.get::<_, String>(0)?, "taskId": row.get::<_, String>(1)?,
                });
                if pattern.len() + root.len() <= SCOPE_PREVIEW_BYTES {
                    lease["pathPattern"] = json!(pattern);
                    lease["worktreeRoot"] = json!(root);
                } else {
                    lease["scopeInTaskContext"] = json!(true);
                }
                Ok(lease)
            },
        )?;
        let (tasks, more_tasks) = page(conn,
            "SELECT id, title, status, claimed_by_member_id FROM agent_team_tasks
             WHERE team_id = ?1 AND status IN ('in_progress', 'verifying') AND
               (claimed_by_member_id = ?2 OR
                (status = 'verifying' AND json_extract(verification_gate_json, '$.reviewerMemberId') = ?2))
             ORDER BY priority DESC, created_at, id LIMIT ?3 OFFSET ?4",
            params![team_id, member_id, limit, offset], |row| Ok(json!({
                "taskId": row.get::<_, String>(0)?, "title": row.get::<_, String>(1)?,
                "status": row.get::<_, String>(2)?, "claimedByMemberId": row.get::<_, Option<String>>(3)?,
            })),
        )?;
        let more = more_members || more_tasks || more_leases;
        let mut result = json!({
            "selfMemberId": member_id, "members": roster, "currentTasks": tasks, "activeLeases": leases,
            "membersTruncated": more_members, "leasesTruncated": more_leases, "tasksTruncated": more_tasks,
            "nextOffset": more.then(|| offset.saturating_add(PAGE_SIZE as u32)),
        });
        if offset > 0 {
            return Ok(result);
        }
        let team = load_team_conn(conn, team_id)?;
        let (total_tokens, interrupted_members): (u64, usize) = conn.query_row(
            "SELECT COALESCE(SUM(tokens_used), 0),
                    COALESCE(SUM(CASE WHEN status = 'paused' AND session_id IS NULL THEN 1 ELSE 0 END), 0)
             FROM agent_team_members WHERE team_id = ?1",
            [team_id],
            |row| Ok((row.get::<_, i64>(0)?.max(0) as u64, row.get::<_, i64>(1)?.max(0) as usize)),
        ).map_err(|e| e.to_string())?;
        let (metrics, _) = board::metrics(conn, &team, total_tokens, interrupted_members)?;
        let unread: i64 = conn.query_row(
            "SELECT COUNT(*) FROM agent_team_mailbox_receipts WHERE member_id = ?1 AND read_at IS NULL AND state != 'superseded'",
            [member_id], |r| r.get(0),
        ).map_err(|e| e.to_string())?;
        result["team"] = json!({
            "id": team.id, "name": team.name, "goal": team.goal, "status": team.status,
            "workspaceDir": team.workspace_dir, "pauseReason": team.pause_reason,
            "maxConcurrency": team.max_concurrency, "maxAutoRounds": team.max_auto_rounds,
            "maxGateRetries": team.max_gate_retries, "costBudgetUsd": team.cost_budget_usd,
            "maxTotalWakes": team.max_total_wakes(),
        });
        result["metrics"] = json!(metrics);
        result["myInstructions"] = json!(instructions);
        result["canCreateTasks"] = json!(is_lead || !team.lead_only_planning());
        result["unread"] = json!(unread);
        Ok(result)
    })
}

pub(in crate::team) fn ready_page(
    db: &Database,
    team_id: &str,
    member_id: &str,
    offset: u32,
) -> Result<Value, String> {
    db.with_read_connection(|conn| {
        let is_lead = member_is_lead(conn, team_id, member_id)?;
        let (tasks, more) = page(conn,
            "SELECT id, title, priority, assigned_member_id, goal, owned_paths_json, updated_at
             FROM agent_team_tasks
             WHERE team_id = ?1 AND status = 'ready' AND claimed_by_member_id IS NULL
               AND (?2 OR ((assigned_member_id IS NULL OR assigned_member_id = ?3)
                           AND json_extract(verification_gate_json,'$.reviewerMemberId') IS NOT ?3))
             ORDER BY priority DESC, created_at, id LIMIT ?4 OFFSET ?5",
            params![team_id, is_lead, member_id, PAGE_SIZE as i64 + 1, offset], |row| {
            let goal: String = row.get(4)?;
            let paths: String = row.get(5)?;
            let paths = decode_owned_paths(&paths).map_err(|reason| {
                rusqlite::Error::FromSqlConversionFailure(5, rusqlite::types::Type::Text, reason.into())
            })?;
            let mut remaining = SCOPE_PREVIEW_BYTES;
            let shown = paths.iter().take(3).take_while(|path| {
                let Some(next) = remaining.checked_sub(path.len()) else { return false; };
                remaining = next;
                true
            }).count();
            let preview = dag::truncate_utf8(&goal, 256);
            Ok(json!({
                "taskId": row.get::<_, String>(0)?, "title": row.get::<_, String>(1)?,
                "priority": row.get::<_, i32>(2)?, "assignedMemberId": row.get::<_, Option<String>>(3)?,
                "goal": preview, "ownedPaths": &paths[..shown],
                "updatedAt": row.get::<_, i64>(6)?,
                "truncated": preview.len() < goal.len() || paths.len() > shown,
            }))
        })?;
        let next = more.then(|| offset.saturating_add(PAGE_SIZE as u32));
        Ok(json!({ "tasks": tasks, "nextOffset": next }))
    })
}

pub(in crate::team) fn task_context(
    db: &Database,
    team_id: &str,
    task_id: &str,
) -> Result<Value, String> {
    let task = get_task(db, task_id)?;
    if task.team_id != team_id {
        return Err("任务不属于当前团队".into());
    }
    Ok(json!({
        "contract": member_contract(&task.to_contract()),
        "status": task.status, "dependsOn": task.depends_on, "updatedAt": task.updated_at,
        "assignedMemberId": task.assigned_member_id, "claimedByMemberId": task.claimed_by_member_id,
        "executionRoot": task.execution_root, "resultSummary": task.result_summary,
        "lastGateDiagnostic": task.last_gate_diagnostic, "statusReason": task.status_reason,
    }))
}

pub(in crate::team) fn member_contract(contract: &TaskContract) -> Value {
    // Command arguments and host-specific invocation details stay on the desktop.
    let mut value = json!(contract);
    if matches!(
        &contract.verification_gate,
        Some(VerificationGate::Command { .. })
    ) {
        value["verificationGate"] = json!({ "kind": "command" });
    }
    value
}
