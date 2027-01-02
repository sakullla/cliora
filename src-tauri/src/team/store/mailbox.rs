//! Recipient state is separate from the team's single copy of each message.
//! All wake reservations are short SQLite transactions. No IPC while locked.

use super::*;
use std::sync::LazyLock;

pub struct InsertMailboxParams<'a> {
    pub team_id: &'a str,
    pub from_member_id: Option<&'a str>,
    pub to_member_id: Option<&'a str>,
    pub task_id: Option<&'a str>,
    pub kind: MailboxKind,
    pub subject: &'a str,
    pub body: &'a str,
    pub delivery_state: DeliveryState,
}

pub fn insert_mailbox(
    db: &Database,
    p: InsertMailboxParams<'_>,
) -> Result<TeamMailboxRecord, String> {
    insert_mailbox_once(db, p, None).map(|(message, _)| message)
}

pub(in crate::team) fn insert_mailbox_once(
    db: &Database,
    p: InsertMailboxParams<'_>,
    request: Option<&Request<'_>>,
) -> Result<(TeamMailboxRecord, bool), String> {
    if p.body.len() > MAX_MAILBOX_BODY_BYTES {
        return Err(format!(
            "单条消息不能超过 {MAX_MAILBOX_BODY_BYTES} 字节（当前 {} 字节）",
            p.body.len()
        ));
    }
    if p.body.trim().is_empty() {
        return Err("消息正文不能为空".into());
    }
    // A note to oneself is a reminder, never a request for another turn.
    let state = if p.from_member_id.is_some() && p.from_member_id == p.to_member_id {
        DeliveryState::InboxOnly
    } else {
        p.delivery_state
    };
    // The mailbox aggregate uses the existing "delivered" state for an
    // item already in the inbox. Receipts preserve the distribution policy.
    let aggregate = if state == DeliveryState::InboxOnly {
        DeliveryState::Delivered
    } else {
        state
    };
    let subject = clean_text(p.subject, 240);
    let body = clean_text(p.body, MAX_MAILBOX_BODY_BYTES);
    let id = Uuid::new_v4().to_string();
    let now = now_ms();

    let existing = db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        load_live_team_conn(&tx, p.team_id)?;
        if let Some(sender) = p.from_member_id {
            member_is_lead(&tx, p.team_id, sender)?;
        }
        if let Some(request) = request {
            if let Some(id) = request.existing::<String>(&tx, p.team_id, p.from_member_id)? {
                return Ok(Some(id));
            }
        }
        if let Some(to) = p.to_member_id.filter(|to| Some(*to) != p.from_member_id) {
            member_is_lead(&tx, p.team_id, to)?;
        }
        if let Some(task_id) = p.task_id {
            let belongs: bool = tx.prepare_cached(
                "SELECT EXISTS(SELECT 1 FROM agent_team_tasks WHERE id = ?1 AND team_id = ?2)",
            ).and_then(|mut stmt| stmt.query_row(params![task_id, p.team_id], |row| row.get(0)))
                .map_err(|e| e.to_string())?;
            if !belongs {
                return Err("消息关联的任务不属于当前团队".into());
            }
        }
        tx.execute(
            "INSERT INTO agent_team_mailbox(
                id, team_id, from_member_id, to_member_id, task_id, kind,
                subject, body, delivery_state, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                id,
                p.team_id,
                p.from_member_id,
                p.to_member_id,
                p.task_id,
                p.kind.as_str(),
                subject,
                body,
                aggregate.as_str(),
                now,
            ],
        )
        .map_err(|e| format!("写入消息失败：{e}"))?;
        let recipients = tx.execute(
            "INSERT INTO agent_team_mailbox_receipts (message_id, member_id, state)
             SELECT ?1, id, ?2 FROM agent_team_members
             WHERE team_id = ?3 AND (id = ?4 OR (?4 IS NULL AND id IS NOT ?5))",
            params![id, state.as_str(), p.team_id, p.to_member_id, p.from_member_id],
        ).map_err(|e| e.to_string())?;
        if recipients == 0 {
            return Err("没有可以接收消息的团队成员".into());
        }
        if let Some(sender) = p.from_member_id {
            tx.execute(
                "UPDATE agent_team_members SET messages_sent = messages_sent + 1, updated_at = ?1
                 WHERE id = ?2 AND team_id = ?3",
                params![now, sender, p.team_id],
            ).map_err(|e| e.to_string())?;
        }
        tx.execute(
            "UPDATE agent_teams SET mailbox_count = mailbox_count + 1, updated_at = ?1 WHERE id = ?2",
            params![now, p.team_id],
        )
        .map_err(|e| e.to_string())?;
        if let Some(request) = request {
            request.record(&tx, &id)?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(None)
    })?;

    if let Some(id) = existing {
        return get_message(db, &id).map(|message| (message, true));
    }
    let message = TeamMailboxRecord {
        id,
        team_id: p.team_id.to_owned(),
        from_member_id: p.from_member_id.map(ToOwned::to_owned),
        to_member_id: p.to_member_id.map(ToOwned::to_owned),
        task_id: p.task_id.map(ToOwned::to_owned),
        kind: p.kind,
        subject,
        body,
        delivery_state: state,
        read_at: None,
        created_at: now,
    };
    Ok((message, false))
}

/// The board shows one row per message. It is read only once all recipients
/// have read it, and deferred if even one recipient still needs delivery.
fn refresh_message(tx: &Connection, message_id: &str) -> Result<(), String> {
    tx.execute(
        "UPDATE agent_team_mailbox
         SET (delivery_state, read_at) = (
           SELECT CASE
                    WHEN COUNT(read_at) = COUNT(*) THEN 'read'
                    WHEN MAX(read_at IS NULL AND state = 'deferred') THEN 'deferred'
                    WHEN MAX(read_at IS NULL AND state IN ('pending','waking')) THEN 'pending'
                    ELSE 'delivered'
                  END,
                  CASE WHEN COUNT(read_at) = COUNT(*) THEN MAX(read_at) END
           FROM agent_team_mailbox_receipts WHERE message_id = ?1
         ) WHERE id = ?1",
        [message_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub(super) const SELECT_MESSAGE: &str =
    "SELECT id, team_id, from_member_id, to_member_id, task_id, kind, subject, body,
            CASE WHEN kind IN ('gate_feedback', 'handoff') AND EXISTS (
                SELECT 1 FROM agent_team_mailbox_receipts WHERE message_id = b.id AND state = 'superseded'
            ) THEN 'superseded'
            WHEN delivery_state = 'delivered' AND EXISTS (
                SELECT 1 FROM agent_team_mailbox_receipts WHERE message_id = b.id AND state = 'inbox_only'
            ) THEN 'inbox_only' ELSE delivery_state END,
            read_at, created_at
     FROM agent_team_mailbox b";

pub(in crate::team) fn get_message(db: &Database, id: &str) -> Result<TeamMailboxRecord, String> {
    db.with_connection(|conn| {
        conn.query_row(
            &format!("{SELECT_MESSAGE} WHERE id = ?1"),
            [id],
            map_mailbox_row,
        )
        .map_err(|e| e.to_string())?
    })
}

pub fn read_inbox(
    db: &Database,
    team_id: &str,
    member_id: &str,
    include_read: bool,
    mark_read: bool,
) -> Result<Vec<TeamMailboxRecord>, String> {
    let scope = if include_read {
        InboxScope::Recent(None)
    } else {
        InboxScope::Unread
    };
    Ok(read_messages(db, team_id, member_id, scope, mark_read, false)?.messages)
}

pub(in crate::team) struct InboxPage {
    pub messages: Vec<TeamMailboxRecord>,
    pub has_more: bool,
    pub next_before: Option<String>,
    pub changed: bool,
}

pub(in crate::team) fn read_inbox_page(
    db: &Database,
    team_id: &str,
    member_id: &str,
    include_read: bool,
    message_id: Option<&str>,
    before: Option<&str>,
) -> Result<InboxPage, String> {
    let scope = match (message_id, before) {
        (Some(_), Some(_)) => return Err("messageId 与 beforeMessageId 不能同时使用".into()),
        (Some(id), None) => InboxScope::One(id),
        (None, Some(before)) => InboxScope::Recent(Some(before)),
        (None, None) if include_read => InboxScope::Recent(None),
        _ => InboxScope::Unread,
    };
    read_messages(db, team_id, member_id, scope, true, true)
}

#[derive(Clone, Copy)]
enum InboxScope<'a> {
    Unread,
    One(&'a str),
    Recent(Option<&'a str>),
}

// The helper acknowledges exactly what was returned. Never cut an individual
// message in half. A single 8 KiB body always fits on a fresh page.
fn read_messages(
    db: &Database,
    team_id: &str,
    member_id: &str,
    scope: InboxScope<'_>,
    mark_read: bool,
    compact: bool,
) -> Result<InboxPage, String> {
    let now = now_ms();
    let limit: usize = if compact { 8 } else { 100 };
    let mut remaining = if compact { 12 * 1024 } else { usize::MAX };
    let mut has_more = false;
    let mut changed = false;
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let mut messages = Vec::new();
        {
            // Receipts are appended in commit order (legacy mail is migrated
            // in timestamp order). Page on the recipient index's rowid suffix.
            // No sort or read of unrelated bodies under the write lock.
            let (filter, anchor) = match scope {
                InboxScope::One(id) => ("AND r.message_id = ?4", Some(id)),
                InboxScope::Recent(None) => ("ORDER BY r.rowid DESC", None),
                InboxScope::Recent(Some(id)) => (
                    "AND r.rowid < (SELECT rowid FROM agent_team_mailbox_receipts
                                    WHERE message_id = ?4 AND member_id = ?1)
                     ORDER BY r.rowid DESC",
                    Some(id),
                ),
                InboxScope::Unread => ("AND r.read_at IS NULL ORDER BY r.rowid", None),
            };
            let query = format!(
                "SELECT b.id, b.team_id, b.from_member_id, b.to_member_id, b.task_id, b.kind,
                        b.subject, b.body,
                        CASE WHEN r.read_at IS NOT NULL THEN 'read'
                             WHEN r.state = 'waking' THEN 'pending' ELSE r.state END,
                        r.read_at, b.created_at
                 FROM agent_team_mailbox_receipts r
                 CROSS JOIN agent_team_mailbox b ON b.id = r.message_id
                 WHERE r.member_id = ?1 AND b.team_id = ?2 AND r.state != 'superseded'
                 {filter} LIMIT ?3"
            );
            let mut stmt = tx.prepare_cached(&query).map_err(|e| e.to_string())?;
            let mut args: Vec<&dyn rusqlite::ToSql> = vec![&member_id, &team_id];
            let fetch = (limit + 1) as i64;
            args.push(&fetch);
            if anchor.is_some() {
                args.push(&anchor);
            }
            let rows = stmt
                .query_map(args.as_slice(), map_mailbox_row)
                .map_err(|e| e.to_string())?;
            for row in rows {
                let message = row.map_err(|e| e.to_string())??;
                let bytes = message.body.len() + message.subject.len();
                if messages.len() >= limit || bytes > remaining {
                    has_more = true;
                    break;
                }
                remaining -= bytes;
                messages.push(message);
            }
        }
        let mut next_before = None;
        if matches!(scope, InboxScope::Recent(_)) {
            messages.reverse();
            if has_more {
                next_before = messages.first().map(|msg| msg.id.clone());
            }
        }
        if mark_read {
            for msg in &mut messages {
                if msg.read_at.is_none() {
                    tx.execute(
                        "UPDATE agent_team_mailbox_receipts SET read_at = ?1
                         WHERE message_id = ?2 AND member_id = ?3",
                        params![now, msg.id, member_id],
                    )
                    .map_err(|e| e.to_string())?;
                    changed = true;
                    refresh_message(&tx, &msg.id)?;
                    msg.delivery_state = DeliveryState::Read;
                    msg.read_at = Some(now);
                }
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(InboxPage {
            messages,
            next_before,
            has_more,
            changed,
        })
    })
}

pub(in crate::team) enum WakeReservation {
    Empty,
    Tripped,
    Reserved(Vec<TeamMailboxRecord>),
}

const MAX_WAKE_BATCH: i64 = 8;

pub(in crate::team) const DEFERRED: &str =
    "SELECT b.id, b.team_id, b.from_member_id, b.to_member_id, b.task_id, b.kind,
            b.subject, b.body, r.state, r.read_at, b.created_at
     FROM agent_team_mailbox_receipts r
     CROSS JOIN agent_team_mailbox b ON b.id = r.message_id
     WHERE r.member_id = ?1 AND r.state = 'deferred' AND r.read_at IS NULL
       AND b.team_id = ?2 AND b.from_member_id IS NOT ?1";

pub(in crate::team) static DEFERRED_BY_ID: LazyLock<String> =
    LazyLock::new(|| format!("{DEFERRED} AND r.message_id = ?3"));
pub(in crate::team) static DEFERRED_HEAD: LazyLock<String> =
    LazyLock::new(|| format!("{DEFERRED} AND r.message_id IS NOT ?3 ORDER BY r.rowid LIMIT ?4"));
pub(in crate::team) static DEFERRED_HEAD_SYSTEM_OR_HUMAN: LazyLock<String> = LazyLock::new(|| {
    format!(
        "{DEFERRED} AND b.from_member_id IS NULL AND r.message_id IS NOT ?3 ORDER BY r.rowid LIMIT ?4"
    )
});

// Reserve once per recipient. An idle callback racing resume or another
// notification must not consume a second turn for the same messages.
pub(in crate::team) fn begin_delivery(
    db: &Database,
    recipient: &TeamMemberRecord,
    immediate: Option<&str>,
) -> Result<WakeReservation, String> {
    let team_id = &recipient.team_id;
    let member_id = &recipient.id;
    db.with_connection(|conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let team = load_team_conn(&tx, team_id)?;
        if team.status != TeamStatus::Active {
            return Ok(WakeReservation::Empty);
        }
        let member = load_member_conn(&tx, member_id)?;
        if member.session_id != recipient.session_id || !matches!(member.status, MemberStatus::Busy | MemberStatus::Idle) {
            return Ok(WakeReservation::Empty);
        }
        if tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM agent_team_wake_reservations WHERE member_id = ?1)",
            [member_id], |row| row.get::<_, bool>(0),
        ).map_err(|e| e.to_string())? {
            return Ok(WakeReservation::Empty);
        }
        // Avoid ordering every pending body by a computed expression. A
        // live message gets a point lookup. Read only the remaining slots
        // from the front of this recipient's deferred queue.
        // In semi_auto/manual mode, only system/human mail (from_member_id IS NULL)
        // is eligible for automatic wake delivery; member-to-member mail waits in inbox.
        let auto_mode = team.orchestration_mode() == crate::team::dag::OrchestrationMode::Auto;
        let newest = if let Some(id) = immediate {
            let row = tx.prepare_cached(&DEFERRED_BY_ID)
                .map_err(|e| e.to_string())?
                .query_row(params![member_id, team_id, id], map_mailbox_row).optional()
                .map_err(|e| e.to_string())?.transpose()?;
            let Some(msg) = row else { return Ok(WakeReservation::Empty); };
            if !auto_mode && msg.from_member_id.is_some() {
                return Ok(WakeReservation::Empty);
            }
            Some(msg)
        } else { None };
        let mut batch = Vec::with_capacity(MAX_WAKE_BATCH as usize);
        {
            let sql = if auto_mode {
                &*DEFERRED_HEAD
            } else {
                &*DEFERRED_HEAD_SYSTEM_OR_HUMAN
            };
            let mut stmt = tx.prepare_cached(sql).map_err(|e| e.to_string())?;
            let slots = MAX_WAKE_BATCH - i64::from(newest.is_some());
            let rows = stmt.query_map(params![member_id, team_id, immediate, slots], map_mailbox_row)
                .map_err(|e| e.to_string())?;
            for row in rows { batch.push(row.map_err(|e| e.to_string())??); }
        }
        batch.extend(newest);
        if batch.is_empty() {
            return Ok(WakeReservation::Empty);
        }

        let now = now_ms();
        let pending_wakes = |task_id: &str| -> Result<u64, String> {
            tx.query_row(
                "SELECT (SELECT COUNT(*) FROM agent_team_wake_reservations WHERE team_id = ?1 AND task_id = ?2)
                       + COUNT(DISTINCT r.member_id) FROM agent_team_mailbox_receipts r
                 CROSS JOIN agent_team_mailbox b ON b.id = r.message_id
                 WHERE r.state = 'waking' AND b.team_id = ?1 AND b.task_id = ?2",
                params![team_id, task_id], |r| r.get::<_, i64>(0).map(|n| n as u64),
            ).map_err(|e| e.to_string())
        };
        if let Some(reason) = team.exhausted_budget() {
            limits::pause_tx(&tx, team_id, &reason, now)?;
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(WakeReservation::Tripped);
        }
        let mut reason = None;
        if batch.iter().any(|msg| msg.from_member_id.is_some()) {
            let wakes = team.auto_wake_count.saturating_sub(team.wake_cycle_base()) + limits::pending_tx(&tx, team_id)?;
            // Only count tasks when even the smallest possible cycle is exhausted.
            if wakes >= u64::from(team.max_auto_rounds) {
                let tasks: u64 = tx.query_row(
                    "SELECT COUNT(*) FROM agent_team_tasks WHERE team_id = ?1 AND status IN ('in_progress', 'verifying')", [team_id], |r| r.get::<_, i64>(0).map(|n| n as u64),
                ).map_err(|e| e.to_string())?;
                if wakes >= u64::from(team.max_auto_rounds).saturating_mul(tasks.max(1)) {
                    reason = Some("团队自动唤醒轮次达到上限，已暂停自动派发");
                }
            }
        }
        let tasks: HashSet<_> = batch.iter().filter_map(|msg| msg.task_id.as_deref()).collect();
        for id in tasks {
            let task = load_task_conn(&tx, id)?;
            if !task.status.is_active_execution() {
                continue;
            }
            if u64::from(task.auto_rounds) + pending_wakes(id)? >= u64::from(team.max_auto_rounds) {
                let message = "单任务自动唤醒轮次达到上限，已暂停自动派发";
                reason = Some(message);
                if task.status.is_active_execution() {
                    tx.execute(
                        "UPDATE agent_team_tasks SET status = 'waiting_human', status_reason = ?1, updated_at = ?2 WHERE id = ?3",
                        params![message, now, id],
                    ).map_err(|e| e.to_string())?;
                    release_task_leases_tx(&tx, id, now)?;
                    if let Some(claimer) = task.claimed_by_member_id {
                        refresh_member_idle_tx(&tx, team_id, &claimer, now)?;
                    }
                }
            }
        }
        if let Some(reason) = reason {
            limits::pause_tx(&tx, team_id, reason, now)?;
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(WakeReservation::Tripped);
        }
        if !limits::reserve_tx(&tx, &team, member_id, None)? {
            return Ok(WakeReservation::Empty);
        }
        for msg in &batch {
            tx.execute(
                "UPDATE agent_team_mailbox_receipts SET state = 'waking' WHERE message_id = ?1 AND member_id = ?2",
                params![msg.id, member_id],
            ).map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(WakeReservation::Reserved(batch))
    })
}

pub(in crate::team) fn finish_delivery(
    db: &Database,
    member: &TeamMemberRecord,
    batch: &[TeamMailboxRecord],
    prompt_bytes: Option<usize>,
) -> Result<bool, String> {
    let delivered = prompt_bytes.is_some();
    db.with_connection(|conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let mut tasks = HashSet::new();
        for msg in batch {
            tx.execute(
                "UPDATE agent_team_mailbox_receipts SET state = ?1
                 WHERE message_id = ?2 AND member_id = ?3 AND state = 'waking'",
                params![if delivered { "delivered" } else { "deferred" }, msg.id, member.id],
            ).map_err(|e| e.to_string())?;
            refresh_message(&tx, &msg.id)?;
            if let Some(id) = msg.task_id.as_deref() {
                tasks.insert(id);
            }
        }
        if delivered {
            let now = now_ms();
            for id in tasks {
                tx.execute(
                    "UPDATE agent_team_tasks SET auto_rounds = auto_rounds + 1, updated_at = ?1 WHERE id = ?2 AND team_id = ?3 AND status IN ('in_progress','verifying')",
                    params![now, id, member.team_id],
                ).map_err(|e| e.to_string())?;
            }
        }
        let tripped = limits::finish_wake_tx(&tx, member, None, prompt_bytes, batch.len())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(tripped)
    })
}

/// Remove a pre-inserted mailbox message (and its cascading receipts) when
/// a recovery bind fails before the member session becomes live.
pub(in crate::team) fn delete_mailbox_message(
    db: &Database,
    team_id: &str,
    message_id: &str,
) -> Result<(), String> {
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let deleted = tx
            .execute(
                "DELETE FROM agent_team_mailbox WHERE id = ?1 AND team_id = ?2",
                params![message_id, team_id],
            )
            .map_err(|e| e.to_string())?;
        if deleted > 0 {
            tx.execute(
                "UPDATE agent_teams
                 SET mailbox_count = CASE WHEN mailbox_count > 0 THEN mailbox_count - 1 ELSE 0 END
                 WHERE id = ?1",
                [team_id],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    })
}

/// Returns whether any ACP recipient still has a pending (`deferred`/`waking`)
/// unread receipt for `message_id`, used to release staged attachment payloads
/// as soon as all ACP recipients have received them.
pub(in crate::team) fn has_pending_acp_receipts(
    db: &Database,
    message_id: &str,
) -> Result<bool, String> {
    db.with_read_connection(|conn| {
        conn.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM agent_team_mailbox_receipts r
                JOIN agent_team_members m ON m.id = r.member_id
                WHERE r.message_id = ?1
                  AND r.state IN ('deferred', 'waking')
                  AND r.read_at IS NULL
                  AND m.launch_mode = 'acp'
            )",
            [message_id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())
    })
}
