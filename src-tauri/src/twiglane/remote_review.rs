use super::{CodeStatus, LinkEvent, LinkOutcome, ReviewRegistry, ReviewState};
use crate::database::Database;
use crate::launch::RemoteSessionIndexEntry;
use crate::remote::twiglane_review::Binding;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

const LIMIT: usize = 8192;
const REASONS: &[&str] = &[
    "open_failed",
    "target_changed",
    "invalid_path",
    "not_a_worktree",
    "cancelled",
    "busy",
    "invalid_baseline",
];
pub(crate) fn id(value: &str) -> bool {
    uuid::Uuid::parse_str(value).is_ok_and(|id| id.hyphenated().to_string() == value)
}
fn hex(value: &str) -> bool {
    value
        .bytes()
        .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}
fn oid(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && hex(value)
}
pub(crate) fn receipt_revision(value: &str) -> Option<u64> {
    let revision = value.parse::<u64>().ok()?;
    (revision > 0 && revision <= 9_007_199_254_740_991 && value == revision.to_string())
        .then_some(revision)
}

pub(crate) fn windows_path(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'/' | b'\\')
}

pub(crate) fn path(value: &str) -> bool {
    if value.chars().any(char::is_control) {
        return false;
    }
    let suffix = if let Some(suffix) = value.strip_prefix('/') {
        suffix
    } else if windows_path(value) {
        &value[3..]
    } else {
        return false;
    };
    let windows = windows_path(value);
    suffix.is_empty()
        || suffix.split(|c| c == '/' || (windows && c == '\\')).all(|part| {
            !matches!(part, "" | "." | "..")
                && (!windows || !part.contains([':', '<', '>', '"', '|', '?', '*']))
        })
}

fn store_result(conn: &Connection, state: &ReviewState) -> Result<(), String> {
    let binding = state.remote_binding.as_ref().ok_or("missing review binding")?;
    let outcome = state.outcome.as_deref().ok_or("missing review outcome")?;
    let worktree = state.worktree_state.as_deref().ok_or("missing worktree state")?;
    let revision = i64::try_from(state.result_revision).map_err(|err| err.to_string())?;
    conn.execute(
        "INSERT INTO twiglane_remote_review_results
         (review_id, session_id, result_revision, target_id, outcome, head_oid, worktree_state)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(review_id, session_id, result_revision) DO NOTHING",
        params![state.review_id, state.session_id, revision, binding.target_id, outcome, state.head_oid, worktree],
    ).map_err(|err| err.to_string())?;
    Ok(())
}

pub(crate) fn stored_result(
    db: &Database,
    review_id: &str,
    session_id: &str,
    revision: u64,
) -> Result<bool, String> {
    db.with_read_connection(|conn| has_result(conn, review_id, session_id, revision))
}

fn has_result(conn: &Connection, review_id: &str, session_id: &str, revision: u64) -> Result<bool, String> {
    let revision = i64::try_from(revision).map_err(|err| err.to_string())?;
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM twiglane_remote_review_results
         WHERE review_id = ?1 AND session_id = ?2 AND result_revision = ?3)",
        params![review_id, session_id, revision],
        |row| row.get(0),
    ).map_err(|err| err.to_string())
}

#[derive(Serialize, Deserialize)]
struct StoredSource {
    state: ReviewState,
    binding: Binding,
    verified_head: Option<String>,
}

fn save_source(state: &ReviewState) -> Result<String, String> {
    let binding = state.remote_binding.as_ref().ok_or("missing review binding")?;
    serde_json::to_string(&StoredSource {
        state: state.clone(),
        binding: binding.clone(),
        verified_head: state.verified_head.clone(),
    }).map_err(|err| err.to_string())
}

fn read_source(value: String) -> Result<ReviewState, String> {
    let StoredSource { mut state, binding, verified_head } =
        serde_json::from_str(&value).map_err(|err| err.to_string())?;
    state.remote_binding = Some(binding);
    state.verified_head = verified_head;
    Ok(state)
}

pub(crate) fn publish(
    db: &Database,
    state: ReviewState,
    open: impl FnOnce() -> Result<(), ()>,
) -> Result<ReviewState, String> {
    let binding = state.remote_binding.as_ref().ok_or("missing review binding")?;
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO twiglane_remote_review_sources
             (review_id, session_id, target_id, remote_session_id, state)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![state.review_id, state.session_id, binding.target_id, binding.remote_session, save_source(&state)?],
        ).map_err(|err| err.to_string())?;
        Ok(())
    })?;
    if open().is_err() {
        let removed = db.with_connection(|conn| {
            conn.execute(
                "DELETE FROM twiglane_remote_review_sources WHERE review_id = ?1 AND json_extract(state, '$.state.status') = 'opening'",
                [&state.review_id],
            ).map_err(|err| err.to_string())
        })?;
        if removed > 0 { return Err("open_failed".into()); }
    }
    db.with_read_connection(|conn| latest_source(conn, &binding.target_id, &binding.remote_session))?
        .ok_or_else(|| "open_failed".into())
}

fn latest_source(conn: &Connection, target_id: &str, remote_session: &str) -> Result<Option<ReviewState>, String> {
    conn.query_row(
        "SELECT state FROM twiglane_remote_review_sources
         WHERE target_id = ?1 AND remote_session_id = ?2 ORDER BY position DESC LIMIT 1",
        params![target_id, remote_session],
        |row| row.get::<_, String>(0),
    ).optional().map_err(|err| err.to_string())?.map(read_source).transpose()
}

pub(crate) fn source_for_origin(db: &Database, origin: &RemoteSessionIndexEntry) -> Result<Option<ReviewState>, String> {
    let latest = db.with_read_connection(|conn| latest_source(conn, &origin.target_id, &origin.remote_session_id))?;
    Ok(latest.filter(|state| state.remote_binding.as_ref().is_some_and(|binding| binding.matches_origin(origin))))
}

pub(crate) fn source_for_session(db: &Database, session_id: &str) -> Result<Option<ReviewState>, String> {
    db.with_read_connection(|conn| {
        conn.query_row(
            "SELECT r.state FROM twiglane_remote_review_sources r
             WHERE r.session_id = ?1 AND r.position = (
               SELECT MAX(latest.position) FROM twiglane_remote_review_sources latest
               WHERE latest.target_id = r.target_id AND latest.remote_session_id = r.remote_session_id
             ) ORDER BY r.position DESC LIMIT 1",
            [session_id],
            |row| row.get::<_, String>(0),
        ).optional().map_err(|err| err.to_string())?.map(read_source).transpose()
    })
}

fn current_source(
    conn: &Connection,
    review_id: &str,
    session_id: &str,
) -> Result<Result<ReviewState, &'static str>, String> {
    let row = conn.query_row(
        "SELECT r.state, NOT EXISTS(
           SELECT 1 FROM twiglane_remote_review_sources newer
           WHERE newer.target_id = r.target_id AND newer.remote_session_id = r.remote_session_id AND newer.position > r.position
         ) FROM twiglane_remote_review_sources r WHERE r.review_id = ?1 AND r.session_id = ?2",
        params![review_id, session_id],
        |row| Ok((row.get::<_, String>(0)?, row.get::<_, bool>(1)?)),
    ).optional().map_err(|err| err.to_string())?;
    match row {
        Some((value, true)) => read_source(value).map(Ok),
        Some((_, false)) => Ok(Err("superseded_review")),
        None => Ok(Err("unknown_review")),
    }
}

fn update_source(conn: &Connection, state: &ReviewState) -> Result<(), String> {
    conn.execute(
        "UPDATE twiglane_remote_review_sources SET state = ?1 WHERE review_id = ?2",
        params![save_source(state)?, state.review_id],
    ).map_err(|err| err.to_string())?;
    Ok(())
}

pub(crate) fn apply_event(db: &Database, event: LinkEvent) -> Result<(LinkOutcome, Option<ReviewState>), String> {
    let (review_id, session_id) = match &event {
        LinkEvent::Remote { event, .. } => match event.as_ref() {
            LinkEvent::Opening { review_id, session_id }
            | LinkEvent::Accepted { review_id, session_id }
            | LinkEvent::Rejected { review_id, session_id, .. }
            | LinkEvent::Returned { review_id, session_id, .. } => (review_id, session_id),
            _ => return Ok((LinkOutcome::ignored("malformed_request"), None)),
        },
        _ => return Ok((LinkOutcome::ignored("malformed_request"), None)),
    };
    db.with_connection(|conn| {
        let tx = conn.transaction().map_err(|err| err.to_string())?;
        let current = match current_source(&tx, review_id, session_id)? {
            Ok(current) => current,
            Err(reason) => return Ok((LinkOutcome::ignored(reason), None)),
        };
        let registry = ReviewRegistry::default();
        registry.begin(current);
        let mut outcome = registry.apply(event.clone());
        let mut pending = None;
        if outcome.kind != "ignored" {
            let updated = registry.latest_for_session(session_id).ok_or("missing review source")?;
            update_source(&tx, &updated)?;
            if outcome.kind == "returned" { pending = Some(updated); }
        } else if outcome.reason.as_deref() == Some("duplicate_result") {
            if let Some(source) = registry.remote_return_retry(&event) {
                if !has_result(&tx, review_id, session_id, source.result_revision)? {
                    outcome = LinkOutcome {
                        remote_target_id: source.remote_binding.as_ref().map(|binding| binding.target_id.clone()),
                        kind: "returned".into(),
                        session_id: Some(source.session_id.clone()),
                        review_id: Some(source.review_id.clone()),
                        outcome: source.outcome.clone(),
                        head_oid: source.head_oid.clone(),
                        worktree_state: source.worktree_state.clone(),
                        reason: None,
                    };
                    pending = Some(source);
                }
            }
        }
        tx.commit().map_err(|err| err.to_string())?;
        Ok((outcome, pending))
    })
}

pub(crate) fn verify_return(db: &Database, source: &ReviewState, status: CodeStatus) -> Result<bool, String> {
    db.with_connection(|conn| {
        let tx = conn.transaction().map_err(|err| err.to_string())?;
        let Ok(current) = current_source(&tx, &source.review_id, &source.session_id)? else {
            return Ok(false);
        };
        let registry = ReviewRegistry::default();
        registry.begin(current);
        if !registry.checked_remote_return(source, status, |entry| store_result(&tx, entry))? {
            return Ok(false);
        }
        let checked = registry.latest_for_session(&source.session_id).ok_or("missing review source")?;
        update_source(&tx, &checked)?;
        tx.commit().map_err(|err| err.to_string())?;
        Ok(true)
    })
}
pub(super) fn request(state: &ReviewState) -> Result<String, &'static str> {
    let source = state.remote_binding.as_ref().ok_or("target_changed")?;
    if !id(&state.review_id)
        || !id(&state.session_id)
        || !path(&state.worktree_path)
        || source.target_id.is_empty()
        || source.target_id.chars().any(char::is_control)
        || [
            &source.target_revision,
            &source.peer_revision,
            &source.peer_identity,
            &source.worktree_identity,
        ]
        .iter()
        .any(|v| v.len() != 64 || !hex(v))
        || state.baseline.as_ref().is_some_and(|v| !oid(v))
    {
        return Err("invalid_path");
    }
    let mut url = url::Url::parse("twiglane://remote-review").expect("static URL");
    {
        let mut q = url.query_pairs_mut();
        for (key, value) in [
            ("v", "1"),
            ("reviewId", &state.review_id),
            ("sessionId", &state.session_id),
            ("targetId", &source.target_id),
            ("targetRevision", &source.target_revision),
            ("peerRevision", &source.peer_revision),
            ("peerIdentity", &source.peer_identity),
            ("worktreePath", &state.worktree_path),
            ("worktreeIdentity", &source.worktree_identity),
        ] {
            q.append_pair(key, value);
        }
        if let Some(base) = &state.baseline {
            q.append_pair("baseline", base);
        }
    }
    if url.as_str().len() > LIMIT {
        return Err("path_too_long");
    }
    Ok(url.into())
}

pub(super) fn is_event_url(raw: &str) -> bool {
    raw.starts_with("cliora://remote-review?") || raw.starts_with("cliora://remote-review/?")
}

pub(super) fn event(raw: &str) -> Result<LinkEvent, &'static str> {
    const BAD: &str = "malformed_request";
    if raw.len() > LIMIT
        || !is_event_url(raw)
        || raw.contains('#')
        || raw.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(BAD);
    }
    let url = url::Url::parse(raw).map_err(|_| BAD)?;
    let mut q = BTreeMap::new();
    for (k, v) in url.query_pairs() {
        if q.insert(k.into_owned(), v.into_owned()).is_some() {
            return Err(BAD);
        }
    }
    let version = q.remove("v");
    if version.as_deref() != Some("1") {
        return Err("unsupported_version");
    }
    let kind = q.remove("event").ok_or(BAD)?;
    let review_id = q.remove("reviewId").filter(|v| id(v)).ok_or(BAD)?;
    let session_id = q.remove("sessionId").filter(|v| id(v)).ok_or(BAD)?;
    let mut revision = None;
    let event = match kind.as_str() {
        "opening" => LinkEvent::Opening {
            review_id,
            session_id,
        },
        "accepted" => LinkEvent::Accepted {
            review_id,
            session_id,
        },
        "rejected" => LinkEvent::Rejected {
            review_id,
            session_id,
            reason: q
                .remove("reason")
                .filter(|s| REASONS.contains(&s.as_str()))
                .ok_or(BAD)?,
        },
        "returned" => {
            let seq = q.remove("resultRevision").ok_or(BAD)?;
            let seqnum = receipt_revision(&seq).ok_or(BAD)?;
            revision = Some(seqnum);
            let outcome = q
                .remove("outcome")
                .filter(|s| matches!(s.as_str(), "reviewed" | "committed" | "merged"))
                .ok_or(BAD)?;
            let head_oid = q.remove("headOid");
            if head_oid.as_deref().is_some_and(|s| !oid(s))
                || (matches!(outcome.as_str(), "committed" | "merged") && head_oid.is_none())
            {
                return Err(BAD);
            }
            let worktree_state = q
                .remove("worktreeState")
                .filter(|s| matches!(s.as_str(), "clean" | "dirty" | "unknown"))
                .ok_or(BAD)?;
            LinkEvent::Returned {
                review_id,
                session_id,
                outcome,
                head_oid,
                worktree_state,
                meta: BTreeMap::new(),
            }
        }
        _ => return Err(BAD),
    };
    if !q.is_empty() {
        return Err(BAD);
    }
    Ok(LinkEvent::Remote {
        event: Box::new(event),
        result_revision: revision,
    })
}

