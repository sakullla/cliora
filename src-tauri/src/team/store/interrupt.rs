//! A stopped or failed automatic ACP turn cannot rely on a future idle event.
//! Preserve the live session for inspection and wait for a human decision.

use super::*;

pub(in crate::team) fn stop_turn(
    db: &Database,
    team_id: &str,
    member_id: &str,
    session_id: &str,
) -> Result<bool, String> {
    let now = now_ms();
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let team = load_team_conn(&tx, team_id)?;
        if !team.status.is_live() {
            return Ok(false);
        }
        let member = load_member_conn(&tx, member_id)?;
        if member.team_id != team_id || member.session_id.as_deref() != Some(session_id) {
            return Ok(false);
        }
        tx.execute(
            "UPDATE agent_team_members SET status = 'paused', updated_at = ?1 WHERE id = ?2",
            params![now, member_id],
        )
        .map_err(|e| e.to_string())?;
        release_interrupted_tasks(&tx, team_id, member_id, now, false)?;
        if member.is_lead && team.lead_kickoff_sent() {
            // Only an explicit resume can request a fresh kickoff.
            tx.execute(
                "UPDATE agent_teams SET config_json = json_remove(config_json, '$.leadKickoffSent')
                 WHERE id = ?1 AND NOT EXISTS(SELECT 1 FROM agent_team_tasks WHERE team_id = ?1)",
                [team_id],
            )
            .map_err(|e| e.to_string())?;
        }
        limits::pause_tx(&tx, team_id, "自动轮次已中断，请检查任务后再恢复调度", now)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(true)
    })
}

pub(super) fn release_interrupted_tasks(
    tx: &Connection,
    team_id: &str,
    member_id: &str,
    now: i64,
    disconnected: bool,
) -> Result<(), String> {
    // Losing the designated reviewer must not leave the implementer
    // busy forever or release downstream tasks without a verdict.
    let affected = {
        let mut stmt = tx.prepare_cached(
                "SELECT id, claimed_by_member_id FROM agent_team_tasks
                 WHERE team_id = ?1 AND status IN ('in_progress', 'verifying')
                   AND ((claimed_by_member_id = ?2 AND (?3 OR status = 'in_progress')) OR (status = 'verifying'
                     AND json_extract(verification_gate_json, '$.reviewerMemberId') = ?2))",
            ).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![team_id, member_id, disconnected], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    };
    for (task_id, owner) in affected {
        let (status, reason) = if owner.as_deref() == Some(member_id) {
            (
                "paused",
                if disconnected {
                    "成员会话已断开，等待重试或重新指派"
                } else {
                    "成员自动轮次已中断，等待重试或重新指派"
                },
            )
        } else {
            (
                "waiting_human",
                if disconnected {
                    "复核成员已断开，请人工复核或重新安排任务"
                } else {
                    "自动复核已中断，请人工复核或重新安排任务"
                },
            )
        };
        tx.execute(
                "UPDATE agent_team_tasks SET status = ?1, status_reason = ?2, updated_at = ?3 WHERE id = ?4",
                params![status, reason, now, task_id],
            ).map_err(|e| e.to_string())?;
        release_task_leases_tx(tx, &task_id, now)?;
        if let Some(owner) = owner.filter(|id| id != member_id) {
            refresh_member_idle_tx(tx, team_id, &owner, now)?;
        }
    }
    Ok(())
}
