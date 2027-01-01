//! Shared admission for autonomous turns. A reservation is not a charge.
//! Claims, kickoff and mail reserve in the transaction selecting the work.
//! ACP calls always run outside the writer lock.

use super::*;

const TOTAL_WAKES: &str = "maxTotalWakes";
const LEAD_ONLY_PLANNING: &str = "leadOnlyPlanning";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamLimits {
    pub max_concurrency: u32,
    pub max_auto_rounds: u32,
    pub cost_budget_usd: Option<f64>,
    pub max_total_wakes: Option<u32>,
}

impl TeamRecord {
    pub(in crate::team) fn lead_only_planning(&self) -> bool {
        self.config
            .get(LEAD_ONLY_PLANNING)
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false)
    }

    pub fn max_total_wakes(&self) -> Option<u64> {
        self.config
            .get(TOTAL_WAKES)
            .and_then(serde_json::Value::as_u64)
    }

    pub(in crate::team) fn exhausted_budget(&self) -> Option<String> {
        if let Some(budget) = self.cost_budget_usd {
            if self.estimated_cost_usd >= budget {
                return Some(format!(
                    "团队估算费用（{:.4} USD）已达软上限（{budget:.4} USD），请调整预算后继续",
                    self.estimated_cost_usd
                ));
            }
        }
        if let Some(limit) = self.max_total_wakes() {
            if self.auto_wake_count >= limit {
                return Some(format!(
                    "已达到团队累计自动唤醒上限（{limit} 次），请调整上限后继续"
                ));
            }
        }
        None
    }
}

pub(super) fn validate_config(config: &serde_json::Value) -> Result<(), String> {
    if !config.is_object() {
        return Err("团队配置必须为对象".into());
    }
    if config
        .get(LEAD_ONLY_PLANNING)
        .is_some_and(|value| !value.is_boolean())
    {
        return Err("“仅负责人规划”设置必须为开或关".into());
    }
    if let Some(value) = config.get(TOTAL_WAKES).filter(|v| !v.is_null()) {
        if !matches!(value.as_u64(), Some(n) if n > 0 && n <= u64::from(u32::MAX)) {
            return Err("团队累计自动唤醒上限必须为正整数".into());
        }
    }
    Ok(())
}

// Only an explicit desktop action may change these values. Never reset usage,
// task retries or the per-cycle baseline, and never resume as a side effect.
pub fn update_limits(
    db: &Database,
    team_id: &str,
    limits: TeamLimits,
) -> Result<TeamRecord, String> {
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let mut team = load_live_team_conn(&tx, team_id)?;
        validate_team_limits(
            limits.max_concurrency,
            limits.max_auto_rounds,
            team.max_gate_retries,
            limits.cost_budget_usd,
        )?;
        if !team.config.is_object() {
            team.config = serde_json::json!({});
        }
        team.config[TOTAL_WAKES] = serde_json::json!(limits.max_total_wakes);
        validate_config(&team.config)?;
        team.max_concurrency = limits.max_concurrency;
        team.max_auto_rounds = limits.max_auto_rounds;
        team.cost_budget_usd = limits.cost_budget_usd;
        let now = now_ms();
        tx.execute(
            "UPDATE agent_teams SET max_concurrency = ?1, max_auto_rounds = ?2,
              cost_budget_usd = ?3, config_json = ?4, updated_at = ?5 WHERE id = ?6",
            params![
                team.max_concurrency,
                team.max_auto_rounds,
                team.cost_budget_usd,
                team.config.to_string(),
                now,
                team_id
            ],
        )
        .map_err(|e| e.to_string())?;
        if team.status == TeamStatus::Active {
            if let Some(reason) = team.exhausted_budget() {
                pause_tx(&tx, team_id, &reason, now)?;
            }
        }
        let updated = load_team_conn(&tx, team_id)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(updated)
    })
}

pub(super) fn pause_tx(
    tx: &Connection,
    team_id: &str,
    reason: &str,
    now: i64,
) -> Result<(), String> {
    tx.execute(
        "UPDATE agent_teams SET status = 'waiting_human', pause_reason = ?1, updated_at = ?2
         WHERE id = ?3 AND status = 'active'",
        params![reason, now, team_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub(super) fn pending_tx(tx: &Connection, team_id: &str) -> Result<u64, String> {
    tx.query_row(
        "SELECT COUNT(*) FROM agent_team_wake_reservations WHERE team_id = ?1",
        [team_id],
        |row| row.get::<_, i64>(0).map(|n| n as u64),
    )
    .map_err(|e| e.to_string())
}

/// Caller checked team status and exhausted_budget in this transaction.
/// A slot held by a competing delivery might still be returned, so do
/// not pause until that delivery succeeds.
pub(super) fn reserve_tx(
    tx: &Connection,
    team: &TeamRecord,
    member_id: &str,
    task_id: Option<&str>,
) -> Result<bool, String> {
    if !Database::agent_teams_enabled(tx)? {
        return Ok(false);
    }
    if let Some(limit) = team.max_total_wakes() {
        if team.auto_wake_count + pending_tx(tx, &team.id)? >= limit {
            return Ok(false);
        }
    }
    let inserted = tx
        .execute(
            "INSERT INTO agent_team_wake_reservations(member_id, team_id, task_id)
         VALUES (?1, ?2, ?3) ON CONFLICT(member_id) DO NOTHING",
            params![member_id, team.id, task_id],
        )
        .map_err(|e| e.to_string())?;
    Ok(inserted == 1)
}

pub(in crate::team) fn may_start_wake(db: &Database, team_id: &str) -> Result<bool, String> {
    db.with_connection(|conn| {
        Ok(Database::agent_teams_enabled(conn)? && load_team_conn(conn, team_id)?.status == TeamStatus::Active)
    })
}

pub(in crate::team) fn finish_wake(
    db: &Database,
    member: &TeamMemberRecord,
    task_id: Option<&str>,
    prompt_bytes: Option<usize>,
) -> Result<bool, String> {
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let tripped = finish_wake_tx(&tx, member, task_id, prompt_bytes, 0)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(tripped)
    })
}

pub(super) fn finish_wake_tx(
    tx: &Connection,
    member: &TeamMemberRecord,
    task_id: Option<&str>,
    prompt_bytes: Option<usize>,
    deliveries: usize,
) -> Result<bool, String> {
    let removed = tx.execute(
        "DELETE FROM agent_team_wake_reservations WHERE member_id = ?1 AND team_id = ?2 AND task_id IS ?3",
        params![member.id, member.team_id, task_id],
    ).map_err(|e| e.to_string())?;
    let Some(bytes) = prompt_bytes.filter(|_| removed != 0) else {
        return Ok(false);
    };
    let now = now_ms();
    record_auto_wake_tx(
        tx,
        &member.team_id,
        &member.id,
        task_id,
        bytes,
        deliveries,
        now,
    )?;
    let team = load_team_conn(tx, &member.team_id)?;
    if let Some(reason) = team.exhausted_budget() {
        pause_tx(tx, &team.id, &reason, now)?;
        return Ok(true);
    }
    Ok(false)
}
