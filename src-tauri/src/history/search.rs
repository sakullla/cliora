//! Full-text search (SQLite FTS5), incremental backfill, secret sanitization,
//! and search-result excerpts for local history sessions.
//!
//! Security boundary:
//! - Prompt Secrets raw values never live in `history_sessions`, and any
//!   credential-shaped plaintext or `{{cliora-secret:...}}` reference is
//!   stripped before indexing into `history_sessions_fts` or exporting.
//! - Excerpts never unfold injected instructions, environment snapshots, or
//!   raw tool output into conversation previews unless falling back to an FTS5
//!   tool/file-path match snippet.

use std::borrow::Cow;
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use super::{Database, HistoryMessageKind};
use crate::database::WRITE_SLICE;

const MAX_RESULTS: usize = 48;
const BEFORE: usize = 10;
const AFTER: usize = 48;
const MAX_FTS_BODY_BYTES: usize = 512 * 1024;
const MAX_FTS_TOOLS_BYTES: usize = 16 * 1024;
const MAX_FTS_PATHS_BYTES: usize = 32 * 1024;
const MAX_FTS_PATHS_COUNT: usize = 512;
const BACKFILL_READ_BATCH: usize = 64;
const SNIPPET_START_MARKER: &str = "\u{001e}";
const SNIPPET_END_MARKER: &str = "\u{001f}";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistorySearchPreview {
    pub session_id: String,
    pub message_id: String,
    pub before: String,
    pub hit: String,
    pub after: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FtsBackfillProgress {
    pub running: bool,
    pub cancelled: bool,
    pub completed: usize,
    pub total: usize,
    pub indexed_total: usize,
    pub session_total: usize,
    pub complete: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct FtsDocument {
    pub title: String,
    pub body: String,
    pub tools: String,
    pub file_paths: String,
}

// Message text is usually borrowed straight from the SQLite row. Escaped strings need decoding.
#[derive(Deserialize)]
struct Message<'a> {
    #[serde(borrow)]
    id: Cow<'a, str>,
    #[serde(borrow)]
    text: Cow<'a, str>,
    #[serde(borrow)]
    role: Cow<'a, str>,
    #[serde(default)]
    kind: HistoryMessageKind,
    #[serde(default, rename = "skillName")]
    skill_name: Option<Cow<'a, str>>,
}

static FTS_BACKFILL_RUNNING: AtomicBool = AtomicBool::new(false);
static FTS_BACKFILL_CANCEL: AtomicBool = AtomicBool::new(false);
static FTS_BACKFILL_STATE: OnceLock<Mutex<FtsBackfillProgress>> = OnceLock::new();

fn state_lock() -> &'static Mutex<FtsBackfillProgress> {
    FTS_BACKFILL_STATE.get_or_init(|| Mutex::new(FtsBackfillProgress::default()))
}

fn update_backfill_state(update: impl FnOnce(&mut FtsBackfillProgress)) {
    if let Ok(mut guard) = state_lock().lock() {
        update(&mut guard);
    }
}

/// Request cancellation of any active background FTS5 backfill.
pub fn cancel_fts_backfill() {
    FTS_BACKFILL_CANCEL.store(true, Ordering::Release);
    update_backfill_state(|state| {
        if state.running {
            state.cancelled = true;
        }
    });
}

/// Query current FTS5 backfill progress combined with live indexed/session counts.
pub fn fts_backfill_progress(db: &Database) -> Result<FtsBackfillProgress, String> {
    let (session_total, indexed_total) = db.with_read_connection(fts_counts)?;
    let mut snapshot = state_lock()
        .lock()
        .map(|guard| guard.clone())
        .unwrap_or_default();
    snapshot.session_total = session_total;
    snapshot.indexed_total = indexed_total.min(session_total);
    snapshot.complete = !snapshot.running && snapshot.indexed_total >= snapshot.session_total;
    Ok(snapshot)
}

fn fts_counts(conn: &Connection) -> Result<(usize, usize), String> {
    let session_total: i64 = conn
        .query_row("SELECT COUNT(*) FROM history_sessions", [], |row| row.get(0))
        .map_err(|error| error.to_string())?;
    let indexed_total: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM history_sessions s
             INNER JOIN history_sessions_fts f ON f.rowid = s.rowid",
            [],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    Ok((
        session_total.max(0) as usize,
        indexed_total.max(0) as usize,
    ))
}

pub(crate) fn has_unindexed_sessions(conn: &Connection) -> Result<bool, String> {
    conn.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM history_sessions s
            WHERE NOT EXISTS (SELECT 1 FROM history_sessions_fts f WHERE f.rowid = s.rowid)
        )",
        [],
        |row| row.get(0),
    )
    .map_err(|error| error.to_string())
}

/// Start an incremental FTS5 backfill on a background thread (deduplicated).
pub fn start_fts_backfill(db: Arc<Database>) -> Result<FtsBackfillProgress, String> {
    if FTS_BACKFILL_RUNNING
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return fts_backfill_progress(&db);
    }
    FTS_BACKFILL_CANCEL.store(false, Ordering::Release);
    let (session_total, indexed_total) = db.with_read_connection(fts_counts)?;
    let pending = session_total.saturating_sub(indexed_total);
    let initial = FtsBackfillProgress {
        running: pending > 0,
        cancelled: false,
        completed: 0,
        total: pending,
        indexed_total,
        session_total,
        complete: pending == 0,
        error: None,
    };
    if pending == 0 {
        FTS_BACKFILL_RUNNING.store(false, Ordering::Release);
        update_backfill_state(|state| *state = initial.clone());
        return Ok(initial);
    }
    update_backfill_state(|state| *state = initial.clone());

    std::thread::Builder::new()
        .name("cliora-history-fts-backfill".into())
        .spawn(move || {
            let _ = run_backfill_inner(&db, &|| false, true);
        })
        .map_err(|error| {
            FTS_BACKFILL_RUNNING.store(false, Ordering::Release);
            update_backfill_state(|state| {
                state.running = false;
                state.error = Some(error.to_string());
            });
            error.to_string()
        })?;
    Ok(initial)
}

/// Synchronously run incremental FTS5 backfill using the shared cancel flag.
pub fn backfill_fts(db: &Database) -> Result<FtsBackfillProgress, String> {
    backfill_fts_controlled(db, &|| false)
}

/// Synchronously run incremental FTS5 backfill with an explicit cancellation predicate.
pub fn backfill_fts_controlled(
    db: &Database,
    cancelled: &(dyn Fn() -> bool + Sync),
) -> Result<FtsBackfillProgress, String> {
    if FTS_BACKFILL_RUNNING
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return fts_backfill_progress(db);
    }
    FTS_BACKFILL_CANCEL.store(false, Ordering::Release);
    run_backfill_inner(db, cancelled, false)
}

fn run_backfill_inner(
    db: &Database,
    cancelled: &(dyn Fn() -> bool + Sync),
    already_initialized: bool,
) -> Result<FtsBackfillProgress, String> {
    struct Guard;
    impl Drop for Guard {
        fn drop(&mut self) {
            FTS_BACKFILL_RUNNING.store(false, Ordering::Release);
            update_backfill_state(|state| {
                state.running = false;
            });
        }
    }
    let _guard = Guard;

    let is_cancelled = || cancelled() || FTS_BACKFILL_CANCEL.load(Ordering::Acquire);

    // Clean up any orphaned FTS entries whose parent row no longer exists.
    let _ = db.with_background_connection(|conn| {
        conn.execute(
            "DELETE FROM history_sessions_fts
             WHERE rowid NOT IN (SELECT rowid FROM history_sessions)",
            [],
        )
        .map(|_| ())
        .map_err(|error| error.to_string())
    });

    let (session_total, initial_indexed) = db.with_read_connection(fts_counts)?;
    let total = session_total.saturating_sub(initial_indexed);
    if !already_initialized {
        update_backfill_state(|state| {
            *state = FtsBackfillProgress {
                running: true,
                cancelled: false,
                completed: 0,
                total,
                indexed_total: initial_indexed,
                session_total,
                complete: total == 0,
                error: None,
            };
        });
    }

    let mut completed = 0usize;
    let mut was_cancelled = false;

    loop {
        if is_cancelled() {
            was_cancelled = true;
            break;
        }
        let batch: Vec<(i64, String, String, String, Option<String>, String)> =
            db.with_read_connection(|conn| {
                let mut stmt = conn
                    .prepare(
                        "SELECT s.rowid, s.id, s.tool, s.title, s.cwd, s.messages_json
                         FROM history_sessions s
                         WHERE NOT EXISTS (
                             SELECT 1 FROM history_sessions_fts f WHERE f.rowid = s.rowid
                         )
                         ORDER BY s.updated_at DESC, s.rowid
                         LIMIT ?1",
                    )
                    .map_err(|error| error.to_string())?;
                let rows = stmt
                    .query_map([BACKFILL_READ_BATCH as i64], |row| {
                        Ok((
                            row.get(0)?,
                            row.get(1)?,
                            row.get(2)?,
                            row.get(3)?,
                            row.get(4)?,
                            row.get(5)?,
                        ))
                    })
                    .map_err(|error| error.to_string())?;
                rows.collect::<Result<Vec<_>, _>>()
                    .map_err(|error| error.to_string())
            })?;

        if batch.is_empty() {
            break;
        }

        // Extract and sanitize documents outside the SQLite write lock.
        let mut docs: Vec<(i64, String, FtsDocument)> = Vec::with_capacity(batch.len());
        for (rowid, id, tool, title, cwd, messages_json) in batch {
            if is_cancelled() {
                was_cancelled = true;
                break;
            }
            let doc = extract_fts_document(&tool, &title, cwd.as_deref(), &messages_json);
            docs.push((rowid, id, doc));
        }

        let mut rest = docs.as_slice();
        while !rest.is_empty() {
            if is_cancelled() {
                was_cancelled = true;
                break;
            }
            let taken = db.with_background_connection(|conn| {
                let started = std::time::Instant::now();
                let tx = conn.transaction().map_err(|error| error.to_string())?;
                let mut written = 0usize;
                for (rowid, id, doc) in rest {
                    if is_cancelled() {
                        break;
                    }
                    write_fts_row(&tx, *rowid, id, doc)?;
                    written += 1;
                    if started.elapsed() >= WRITE_SLICE {
                        break;
                    }
                }
                tx.commit().map_err(|error| error.to_string())?;
                Ok(written)
            });

            match taken {
                Ok(0) => {
                    was_cancelled = is_cancelled();
                    break;
                }
                Ok(written) => {
                    completed += written;
                    rest = &rest[written..];
                    update_backfill_state(|state| {
                        state.completed = completed;
                        state.indexed_total = (initial_indexed + completed).min(session_total);
                    });
                }
                Err(error) => {
                    update_backfill_state(|state| {
                        state.running = false;
                        state.error = Some(error.clone());
                    });
                    return Err(error);
                }
            }
        }
        if was_cancelled {
            break;
        }
    }

    let (final_sessions, final_indexed) = db.with_read_connection(fts_counts)?;
    let final_state = FtsBackfillProgress {
        running: false,
        cancelled: was_cancelled,
        completed,
        total,
        indexed_total: final_indexed.min(final_sessions),
        session_total: final_sessions,
        complete: !was_cancelled && final_indexed >= final_sessions,
        error: None,
    };
    update_backfill_state(|state| *state = final_state.clone());
    Ok(final_state)
}

// ---------------------------------------------------------------------------
// FTS5 Maintenance (Sync on Insert / Update / Delete)
// ---------------------------------------------------------------------------

/// Synchronously upsert the `history_sessions_fts` entry for a session inside an
/// active SQLite transaction or savepoint.
pub(crate) fn upsert_fts_entry(
    conn: &Connection,
    session_id: &str,
    tool: &str,
    title: &str,
    cwd: Option<&str>,
    messages_json: &str,
) -> Result<(), String> {
    let Some(rowid) = conn
        .query_row(
            "SELECT rowid FROM history_sessions WHERE id = ?1",
            [session_id],
            |row| row.get::<_, i64>(0),
        )
        .optional()
        .map_err(|error| error.to_string())?
    else {
        return Ok(());
    };
    let doc = extract_fts_document(tool, title, cwd, messages_json);
    write_fts_row(conn, rowid, session_id, &doc)
}

fn write_fts_row(
    conn: &Connection,
    rowid: i64,
    session_id: &str,
    doc: &FtsDocument,
) -> Result<(), String> {
    let mut delete_stmt = conn
        .prepare_cached("DELETE FROM history_sessions_fts WHERE rowid = ?1")
        .map_err(|error| error.to_string())?;
    delete_stmt
        .execute([rowid])
        .map_err(|error| error.to_string())?;
    let mut insert_stmt = conn
        .prepare_cached(
            "INSERT INTO history_sessions_fts (rowid, session_id, title, body, tools, file_paths)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        )
        .map_err(|error| error.to_string())?;
    insert_stmt
        .execute(params![
            rowid,
            session_id,
            doc.title,
            doc.body,
            doc.tools,
            doc.file_paths
        ])
        .map_err(|error| error.to_string())?;
    Ok(())
}

/// Delete all `history_sessions_fts` entries matching a `source_key` before its
/// rows are deleted from `history_sessions`.
pub(crate) fn delete_fts_for_source_key(conn: &Connection, source_key: &str) -> Result<(), String> {
    let mut lookup = conn
        .prepare_cached("SELECT rowid, id FROM history_sessions WHERE source_key = ?1")
        .map_err(|error| error.to_string())?;
    let targets: Vec<(i64, String)> = lookup
        .query_map([source_key], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(|error| error.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;
    let mut delete_by_rowid = conn
        .prepare_cached("DELETE FROM history_sessions_fts WHERE rowid = ?1")
        .map_err(|error| error.to_string())?;
    for (rowid, _id) in targets {
        delete_by_rowid
            .execute([rowid])
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Document Extraction & Secret Sanitization
// ---------------------------------------------------------------------------

/// Redacts credential-shaped plaintext values while preserving normal prose,
/// file paths, and `{{cliora-secret:<uuid>}}` references (for exports).
pub(crate) fn sanitize_export_text(input: &str) -> String {
    sanitize_secrets_inner(input, false)
}

/// Redacts both credential-shaped plaintext values AND `{{cliora-secret:<uuid>}}`
/// references (for FTS5 index documents).
pub(crate) fn sanitize_fts_text(input: &str) -> String {
    sanitize_secrets_inner(input, true)
}

fn sanitize_secrets_inner(input: &str, strip_secret_refs: bool) -> String {
    if input.is_empty() {
        return String::new();
    }
    // Step 1: Strip PEM private key blocks.
    let pem_cleaned = redact_pem_blocks(input);
    // Step 2: Optionally strip `{{cliora-secret:...}}` references for FTS5.
    let ref_cleaned = if strip_secret_refs {
        strip_cliora_secret_refs(&pem_cleaned)
    } else {
        pem_cleaned
    };
    // Step 3: Line-by-line & token-level credential redaction.
    let mut out = String::with_capacity(ref_cleaned.len());
    for (idx, line) in ref_cleaned.split('\n').enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        out.push_str(&redact_line_credentials(line));
    }
    out
}

fn redact_pem_blocks(input: &str) -> String {
    if !input.contains("PRIVATE KEY-----") {
        return input.to_owned();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(begin) = rest.find("-----BEGIN ") {
        let after_begin = &rest[begin..];
        let Some(header_end) = after_begin.find("-----") else {
            break;
        };
        let header_line_end = after_begin[header_end + 5..]
            .find("-----")
            .map(|rel| header_end + 5 + rel + 5);
        let Some(header_close) = header_line_end else {
            out.push_str(&rest[..begin + 11]);
            rest = &rest[begin + 11..];
            continue;
        };
        let header = &after_begin[..header_close];
        if header.contains("PRIVATE KEY") {
            out.push_str(&rest[..begin]);
            out.push_str("[REDACTED_PRIVATE_KEY]");
            if let Some(end_marker) = after_begin[header_close..].find("-----END ") {
                let tail = &after_begin[header_close + end_marker..];
                if let Some(end_close) = tail[9..].find("-----") {
                    rest = &tail[9 + end_close + 5..];
                    continue;
                }
            }
            rest = "";
            break;
        } else {
            out.push_str(&rest[..begin + header_close]);
            rest = &rest[begin + header_close..];
        }
    }
    out.push_str(rest);
    out
}

fn strip_cliora_secret_refs(input: &str) -> String {
    if !input.contains("{{cliora-secret:") {
        return input.to_owned();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("{{cliora-secret:") {
        out.push_str(&rest[..start]);
        match rest[start..].find("}}") {
            Some(end) => {
                rest = &rest[start + end + 2..];
            }
            None => {
                rest = "";
                break;
            }
        }
    }
    out.push_str(rest);
    out
}

fn redact_line_credentials(line: &str) -> String {
    // Handle `Authorization: Bearer <tok>` / `Authorization: Basic <tok>` and `Bearer <tok>`.
    let mut working = redact_auth_headers(line);
    // Handle `scheme://user:password@host` URL userinfo credentials.
    working = redact_url_userinfo(&working);
    // Handle `SENSITIVE_KEY = value` / `"api_key": "value"` assignments.
    working = redact_sensitive_assignments(&working);
    // Handle standalone and delimited well-known token prefixes (sk-..., ghp_..., AKIA..., xoxb-..., glpat-..., AIza..., JWTs).
    redact_known_token_prefixes(&working)
}

fn redact_url_userinfo(line: &str) -> String {
    if !line.contains("://") || !line.contains('@') {
        return line.to_owned();
    }
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(scheme_sep) = rest.find("://") {
        let authority_start = scheme_sep + 3;
        let after_scheme = &rest[authority_start..];
        let authority_end = after_scheme
            .find(|c: char| {
                c.is_whitespace()
                    || matches!(
                        c,
                        '/' | '?' | '#' | '"' | '\'' | ')' | ']' | '}' | '>' | ',' | ';'
                    )
            })
            .unwrap_or(after_scheme.len());
        let authority = &after_scheme[..authority_end];
        if let Some(at_pos) = authority.rfind('@') {
            let userinfo = &authority[..at_pos];
            if let Some(colon_pos) = userinfo.find(':') {
                let secret = &userinfo[colon_pos + 1..];
                let is_placeholder = secret.len() < 4
                    || secret.starts_with("{{cliora-secret:")
                    || secret.starts_with('$')
                    || secret.starts_with('<')
                    || secret.starts_with("[REDACTED")
                    || secret.eq_ignore_ascii_case("redacted")
                    || secret.eq_ignore_ascii_case("password")
                    || secret.eq_ignore_ascii_case("pass")
                    || secret.chars().all(|c| c == '*' || c == 'x' || c == 'X' || c == '.');
                if !is_placeholder {
                    out.push_str(&rest[..authority_start + colon_pos + 1]);
                    out.push_str("[REDACTED]");
                    out.push_str(&authority[at_pos..]);
                    rest = &after_scheme[authority_end..];
                    continue;
                }
            } else if is_known_secret_token(userinfo) {
                out.push_str(&rest[..authority_start]);
                out.push_str("[REDACTED]");
                out.push_str(&authority[at_pos..]);
                rest = &after_scheme[authority_end..];
                continue;
            }
        }
        out.push_str(&rest[..authority_start + authority_end]);
        rest = &after_scheme[authority_end..];
    }
    out.push_str(rest);
    out
}

fn redact_auth_headers(line: &str) -> String {
    let lower = line.to_ascii_lowercase();
    if !lower.contains("bearer ") && !lower.contains("authorization") {
        return line.to_owned();
    }
    let bytes = line.as_bytes();
    let lower_bytes = lower.as_bytes();
    let mut out = String::with_capacity(line.len());
    let mut i = 0usize;
    while i < bytes.len() {
        let matched_scheme = if lower_bytes[i..].starts_with(b"bearer ") {
            Some(7usize)
        } else if lower_bytes[i..].starts_with(b"basic ")
            && i > 0
            && lower[..i].contains("authorization")
        {
            Some(6usize)
        } else {
            None
        };
        if let Some(scheme_len) = matched_scheme {
            // Ensure boundary before scheme.
            let boundary_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
            if boundary_ok {
                let token_start = i + scheme_len;
                let mut token_end = token_start;
                while token_end < bytes.len()
                    && !bytes[token_end].is_ascii_whitespace()
                    && !matches!(bytes[token_end], b'"' | b'\'' | b',' | b';' | b')' | b']' | b'}')
                {
                    token_end += 1;
                }
                let token = &line[token_start..token_end];
                if token.len() >= 12
                    && !token.starts_with("{{cliora-secret:")
                    && !token.starts_with('$')
                    && !token.starts_with('<')
                    && !token.eq_ignore_ascii_case("[redacted]")
                {
                    out.push_str(&line[i..token_start]);
                    out.push_str("[REDACTED]");
                    i = token_end;
                    continue;
                }
            }
        }
        let ch = line[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn is_sensitive_key_name(key: &str) -> bool {
    let lower = key
        .trim()
        .trim_matches(|c| c == '"' || c == '\'')
        .to_ascii_lowercase();
    if lower.len() < 4 || lower.len() > 64 {
        return false;
    }
    // Avoid matching descriptive prose, normal non-secret identifiers, or Cliora's own secret reference syntax.
    if lower.contains(' ') || lower.contains('/') || lower == "cliora-secret" {
        return false;
    }
    matches!(
        lower.as_str(),
        "token"
            | "secret"
            | "api_key"
            | "api-key"
            | "apikey"
            | "secret_key"
            | "secret-key"
            | "secretkey"
            | "access_token"
            | "access-token"
            | "accesstoken"
            | "refresh_token"
            | "refresh-token"
            | "refreshtoken"
            | "auth_token"
            | "auth-token"
            | "authtoken"
            | "client_secret"
            | "client-secret"
            | "clientsecret"
            | "private_key"
            | "private-key"
            | "privatekey"
            | "password"
            | "passwd"
            | "db_password"
            | "database_password"
            | "openai_api_key"
            | "anthropic_api_key"
            | "gemini_api_key"
            | "github_token"
            | "gh_token"
            | "aws_access_key_id"
            | "aws_secret_access_key"
            | "aws_session_token"
            | "x-api-key"
            | "x-auth-token"
            | "x-access-token"
    ) || lower.ends_with("_token")
        || lower.ends_with("-token")
        || lower.ends_with("_secret")
        || lower.ends_with("-secret")
        || lower.ends_with("_api_key")
        || lower.ends_with("-api-key")
        || lower.ends_with("_apikey")
        || lower.ends_with("_secret_key")
        || lower.ends_with("-secret-key")
        || lower.ends_with("_private_key")
        || lower.ends_with("-private-key")
        || lower.ends_with("_password")
        || lower.ends_with("-password")
        || lower.ends_with("_passwd")
        || lower.ends_with("_access_key_id")
        || lower.ends_with("_secret_access_key")
}

fn looks_like_placeholder_value(val: &str) -> bool {
    let trimmed = val.trim().trim_matches(|c| c == '"' || c == '\'');
    trimmed.len() < 8
        || trimmed.starts_with("{{cliora-secret:")
        || trimmed.starts_with('$')
        || trimmed.starts_with('<')
        || trimmed.starts_with("[REDACTED")
        || trimmed.eq_ignore_ascii_case("redacted")
        || trimmed.eq_ignore_ascii_case("your_api_key")
        || trimmed.eq_ignore_ascii_case("changeme")
        || trimmed.eq_ignore_ascii_case("placeholder")
        || trimmed.chars().all(|c| c == '*' || c == 'x' || c == 'X' || c == '.')
}

fn redact_sensitive_assignments(line: &str) -> String {
    if !line.contains('=') && !line.contains(':') {
        return line.to_owned();
    }
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(sep_idx) = rest.find(['=', ':']) {
        let sep_char = rest.as_bytes()[sep_idx] as char;
        // Find key token immediately preceding separator.
        let before_sep = &rest[..sep_idx];
        let trimmed_before = before_sep.trim_end();
        let key_start = trimmed_before
            .rfind(|c: char| {
                !(c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '"' | '\''))
            })
            .map_or(0, |idx| {
                idx + trimmed_before[idx..]
                    .chars()
                    .next()
                    .map_or(1, char::len_utf8)
            });
        let candidate_key = &trimmed_before[key_start..];
        if !is_sensitive_key_name(candidate_key) {
            out.push_str(&rest[..sep_idx + 1]);
            rest = &rest[sep_idx + 1..];
            continue;
        }

        let after_sep = &rest[sep_idx + 1..];
        let ws_len = after_sep.len() - after_sep.trim_start().len();
        let val_slice = &after_sep[ws_len..];

        // Avoid matching URLs like `https://...` if separator was `:`.
        if sep_char == ':' && val_slice.starts_with("//") {
            out.push_str(&rest[..sep_idx + 1]);
            rest = &rest[sep_idx + 1..];
            continue;
        }

        let (val_end, quoted) = if let Some(quote) = val_slice.chars().next().filter(|&c| c == '"' || c == '\'') {
            match val_slice[1..].find(quote) {
                Some(close) => (1 + close + 1, Some(quote)),
                None => (val_slice.len(), Some(quote)),
            }
        } else {
            let end = val_slice
                .find(|c: char| {
                    c.is_whitespace() || matches!(c, ',' | ';' | ')' | ']' | '}' | '&' | '"' | '\'')
                })
                .unwrap_or(val_slice.len());
            (end, None)
        };

        let raw_value = &val_slice[..val_end];
        if looks_like_placeholder_value(raw_value) {
            out.push_str(&rest[..sep_idx + 1 + ws_len + val_end]);
            rest = &rest[sep_idx + 1 + ws_len + val_end..];
            continue;
        }

        out.push_str(&rest[..sep_idx + 1 + ws_len]);
        if let Some(q) = quoted {
            out.push(q);
            out.push_str("[REDACTED]");
            out.push(q);
        } else {
            out.push_str("[REDACTED]");
        }
        rest = &rest[sep_idx + 1 + ws_len + val_end..];
    }
    out.push_str(rest);
    out
}

fn is_known_secret_token(token: &str) -> bool {
    let trimmed = token.trim_matches(|c: char| {
        matches!(c, '"' | '\'' | ',' | ';' | ')' | '(' | ']' | '[' | '}' | '{' | '`' | '.')
    });
    if trimmed.len() < 16 {
        return false;
    }
    // Never treat file paths as tokens.
    if trimmed.contains('/') || trimmed.contains('\\') {
        return false;
    }
    if (trimmed.starts_with("sk-") || trimmed.starts_with("sk_live_") || trimmed.starts_with("sk_test_"))
        && trimmed.len() >= 20
        && trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return true;
    }
    if (trimmed.starts_with("ghp_")
        || trimmed.starts_with("gho_")
        || trimmed.starts_with("ghu_")
        || trimmed.starts_with("ghs_")
        || trimmed.starts_with("ghr_")
        || trimmed.starts_with("github_pat_")
        || trimmed.starts_with("glpat-")
        || trimmed.starts_with("xoxb-")
        || trimmed.starts_with("xoxp-")
        || trimmed.starts_with("xoxa-")
        || trimmed.starts_with("xoxs-"))
        && trimmed.len() >= 20
        && trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return true;
    }
    if (trimmed.starts_with("AKIA") || trimmed.starts_with("ASIA"))
        && trimmed.len() == 20
        && trimmed.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
    {
        return true;
    }
    if trimmed.starts_with("AIza")
        && trimmed.len() >= 32
        && trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return true;
    }
    // JWT: three base64url segments starting with `eyJ`.
    if trimmed.starts_with("eyJ") {
        let mut parts = trimmed.split('.');
        if let (Some(h), Some(p), Some(s), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        {
            if h.len() >= 10
                && p.len() >= 10
                && s.len() >= 10
                && [h, p, s].iter().all(|seg| {
                    seg.chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
                })
            {
                return true;
            }
        }
    }
    false
}

fn is_token_delimiter(c: char) -> bool {
    !c.is_ascii()
        || c.is_ascii_whitespace()
        || matches!(
            c,
            '=' | ':'
                | '@'
                | '"'
                | '\''
                | '('
                | ')'
                | '['
                | ']'
                | '{'
                | '}'
                | ','
                | ';'
                | '`'
                | '<'
                | '>'
                | '?'
                | '&'
        )
}

fn redact_known_token_prefixes(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut seg_start: Option<usize> = None;

    let flush_segment = |out: &mut String, segment: &str| {
        if is_known_secret_token(segment) {
            let prefix_len = segment.find(|c: char| c != '.').unwrap_or(0);
            let suffix_start = segment
                .rfind(|c: char| c != '.')
                .map_or(segment.len(), |idx| {
                    idx + segment[idx..].chars().next().map_or(1, char::len_utf8)
                });
            if prefix_len < suffix_start {
                out.push_str(&segment[..prefix_len]);
                out.push_str("[REDACTED]");
                out.push_str(&segment[suffix_start..]);
            } else {
                out.push_str("[REDACTED]");
            }
        } else {
            out.push_str(segment);
        }
    };

    for (idx, ch) in line.char_indices() {
        if is_token_delimiter(ch) {
            if let Some(start) = seg_start.take() {
                flush_segment(&mut out, &line[start..idx]);
            }
            out.push(ch);
        } else if seg_start.is_none() {
            seg_start = Some(idx);
        }
    }
    if let Some(start) = seg_start {
        flush_segment(&mut out, &line[start..]);
    }
    out
}

/// Extract sanitized `title`, `body`, `tools`, and `file_paths` from a session's stored columns.
pub(crate) fn extract_fts_document(
    tool: &str,
    title: &str,
    cwd: Option<&str>,
    messages_json: &str,
) -> FtsDocument {
    let clean_title = sanitize_fts_text(title);
    let mut body = String::new();
    let mut tool_names: Vec<String> = Vec::new();
    let mut tool_seen: HashSet<String> = HashSet::new();
    let mut paths: Vec<String> = Vec::new();
    let mut path_seen: HashSet<String> = HashSet::new();

    push_unique_bounded(
        &mut tool_names,
        &mut tool_seen,
        tool.trim(),
        MAX_FTS_TOOLS_BYTES,
    );

    if let Some(dir) = cwd.map(str::trim).filter(|value| !value.is_empty()) {
        let sanitized_cwd = sanitize_fts_text(dir);
        record_file_path(&mut paths, &mut path_seen, &sanitized_cwd);
    }

    if let Ok(messages) = serde_json::from_str::<Vec<Message<'_>>>(messages_json) {
        for message in messages {
            if let Some(skill) = message
                .skill_name
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                let clean_skill = sanitize_fts_text(skill);
                push_unique_bounded(
                    &mut tool_names,
                    &mut tool_seen,
                    &clean_skill,
                    MAX_FTS_TOOLS_BYTES,
                );
            }

            let sanitized_text = sanitize_fts_text(message.text.as_ref());
            extract_tool_names(&message.role, &sanitized_text, &mut tool_names, &mut tool_seen);
            extract_file_paths(&sanitized_text, &mut paths, &mut path_seen);

            if message.kind == HistoryMessageKind::Conversation
                && matches!(message.role.as_ref(), "user" | "assistant")
                && body.len() < MAX_FTS_BODY_BYTES
            {
                if !body.is_empty() {
                    body.push('\n');
                }
                let remaining = MAX_FTS_BODY_BYTES.saturating_sub(body.len());
                if sanitized_text.len() <= remaining {
                    body.push_str(&sanitized_text);
                } else {
                    let mut cut = remaining;
                    while cut > 0 && !sanitized_text.is_char_boundary(cut) {
                        cut -= 1;
                    }
                    body.push_str(&sanitized_text[..cut]);
                }
            }
        }
    }

    // Also scan title for file paths (e.g. "Fix src/auth/login.rs panic").
    extract_file_paths(&clean_title, &mut paths, &mut path_seen);

    FtsDocument {
        title: clean_title,
        body,
        tools: tool_names.join(" "),
        file_paths: paths.join("\n"),
    }
}

fn push_unique_bounded(
    list: &mut Vec<String>,
    seen: &mut HashSet<String>,
    value: &str,
    max_total_bytes: usize,
) {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.len() > 256 {
        return;
    }
    let current_bytes: usize = list.iter().map(|s| s.len() + 1).sum();
    if current_bytes + trimmed.len() > max_total_bytes {
        return;
    }
    let key = trimmed.to_ascii_lowercase();
    if seen.insert(key) {
        list.push(trimmed.to_owned());
    }
}

fn extract_tool_names(
    role: &str,
    text: &str,
    out: &mut Vec<String>,
    seen: &mut HashSet<String>,
) {
    // Capture explicit tool role or common structured tool markers inside messages.
    if role == "tool" {
        if let Some(first_line) = text.lines().find(|line| !line.trim().is_empty()) {
            let trimmed = first_line.trim();
            if let Some(name) = trimmed
                .strip_prefix("Tool:")
                .or_else(|| trimmed.strip_prefix("tool:"))
                .or_else(|| trimmed.strip_prefix("Using tool "))
                .and_then(|rest| rest.split_whitespace().next())
            {
                let clean = name.trim_matches(|c: char| !c.is_ascii_alphanumeric() && !matches!(c, '_' | '-' | '.' | ':'));
                if valid_tool_token(clean) {
                    push_unique_bounded(out, seen, clean, MAX_FTS_TOOLS_BYTES);
                }
            }
        }
    }

    for line in text.lines() {
        let trimmed = line.trim();
        for prefix in [
            "Tool:",
            "tool:",
            "Tool call:",
            "tool_call:",
            "[tool:",
            "Using tool ",
            "Called tool ",
        ] {
            if let Some(rest) = trimmed.strip_prefix(prefix) {
                if let Some(token) = rest.trim_start().split(|c: char| {
                    c.is_whitespace() || matches!(c, '(' | ')' | '[' | ']' | '{' | '}' | ',' | ';')
                }).next() {
                    let clean = token.trim_matches(|c: char| matches!(c, '`' | '"' | '\'' | ':'));
                    if valid_tool_token(clean) {
                        push_unique_bounded(out, seen, clean, MAX_FTS_TOOLS_BYTES);
                    }
                }
            }
        }
        // Capture MCP tool identifiers (`mcp__server__tool`).
        if trimmed.contains("mcp__") {
            for word in trimmed.split(|c: char| {
                !(c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
            }) {
                if word.starts_with("mcp__") && word.len() > 6 && valid_tool_token(word) {
                    push_unique_bounded(out, seen, word, MAX_FTS_TOOLS_BYTES);
                }
            }
        }
    }
}

fn valid_tool_token(token: &str) -> bool {
    !token.is_empty()
        && token.len() <= 96
        && token
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | ':'))
        && token.chars().any(|c| c.is_ascii_alphabetic())
}

fn record_file_path(out: &mut Vec<String>, seen: &mut HashSet<String>, raw: &str) {
    if out.len() >= MAX_FTS_PATHS_COUNT {
        return;
    }
    let cleaned = raw
        .trim()
        .trim_matches(|c: char| matches!(c, '`' | '"' | '\'' | '(' | ')' | '[' | ']' | '<' | '>' | ',' | ';' | ':'));
    if cleaned.len() < 3 || cleaned.len() > 512 || cleaned == "/dev/null" {
        return;
    }
    if cleaned.starts_with("http://") || cleaned.starts_with("https://") || cleaned.contains("://") {
        return;
    }
    let normalized = cleaned.replace('\\', "/");
    push_unique_bounded(out, seen, &normalized, MAX_FTS_PATHS_BYTES);
    if normalized != cleaned {
        push_unique_bounded(out, seen, cleaned, MAX_FTS_PATHS_BYTES);
    }
}

fn extract_file_paths(text: &str, out: &mut Vec<String>, seen: &mut HashSet<String>) {
    if out.len() >= MAX_FTS_PATHS_COUNT {
        return;
    }
    for line in text.lines() {
        if out.len() >= MAX_FTS_PATHS_COUNT {
            break;
        }
        let trimmed = line.trim();

        // `diff --git a/<path> b/<path>` header.
        if let Some(rest) = trimmed.strip_prefix("diff --git ") {
            let mut matched_any = false;
            for part in rest.split_whitespace() {
                if let Some(candidate) = part.strip_prefix("a/").or_else(|| part.strip_prefix("b/")) {
                    if looks_like_file_path_ex(candidate, true) {
                        record_file_path(out, seen, candidate);
                        matched_any = true;
                    }
                }
            }
            if matched_any {
                continue;
            }
        }

        // Patch / unified diff headers.
        let mut handled_header = false;
        for (prefix, strict_header) in [
            ("+++ b/", true),
            ("--- a/", true),
            ("+++ ", false),
            ("--- ", false),
            ("*** Update File: ", true),
            ("*** Add File: ", true),
            ("*** Delete File: ", true),
            ("*** Move to: ", true),
        ] {
            if let Some(rest) = trimmed.strip_prefix(prefix) {
                let candidate = rest.split_whitespace().next().unwrap_or("");
                if candidate == "/dev/null" {
                    handled_header = true;
                } else if looks_like_file_path_ex(candidate, true) {
                    record_file_path(out, seen, candidate);
                    handled_header = true;
                } else if strict_header {
                    handled_header = true;
                }
                break;
            }
        }
        if handled_header {
            continue;
        }

        // Scan whitespace/punctuation-delimited tokens for file paths.
        for token in trimmed.split(|c: char| {
            c.is_whitespace() || matches!(c, '(' | ')' | '[' | ']' | '<' | '>' | '"' | '\'' | '`' | ',' | ';')
        }) {
            if out.len() >= MAX_FTS_PATHS_COUNT {
                break;
            }
            let candidate = strip_line_col_suffix(token.trim_end_matches(['.', ':']));
            if looks_like_file_path_ex(candidate, false) {
                record_file_path(out, seen, candidate);
            }
        }
    }
}

fn strip_line_col_suffix(token: &str) -> &str {
    // Strip trailing `:123` or `:123:45` line/column numbers without touching Windows `C:\...`.
    let bytes = token.as_bytes();
    let mut end = token.len();
    for _ in 0..2 {
        let slice = &token[..end];
        let Some(colon) = slice.rfind(':') else {
            break;
        };
        if colon <= 1 {
            break;
        }
        let tail = &slice[colon + 1..];
        if !tail.is_empty() && tail.bytes().all(|b| b.is_ascii_digit()) {
            end = colon;
        } else {
            break;
        }
    }
    let _ = bytes;
    &token[..end]
}

fn is_known_root_basename(name: &str) -> bool {
    matches!(
        name,
        "Dockerfile"
            | "Makefile"
            | "Cargo.toml"
            | "Cargo.lock"
            | "package.json"
            | "package-lock.json"
            | "tsconfig.json"
            | "SKILL.md"
            | "README.md"
            | "README"
            | "LICENSE"
            | "AGENTS.md"
    )
}

fn looks_like_file_path_ex(token: &str, allow_bare_filename: bool) -> bool {
    if token.len() < 3 || token.len() > 512 {
        return false;
    }
    if token == "/dev/null"
        || token.contains("://")
        || token.starts_with("http:")
        || token.starts_with("https:")
    {
        return false;
    }
    if !token
        .chars()
        .all(|c| !c.is_control() && !matches!(c, '*' | '?' | '|'))
    {
        return false;
    }
    let has_slash = token.contains('/') || token.contains('\\');
    if !has_slash {
        if is_known_root_basename(token) {
            return true;
        }
        if !allow_bare_filename {
            return false;
        }
        // In explicit diff/patch headers, allow bare root-level filenames with a valid extension
        // or dotfiles (e.g. `.gitignore`, `custom_root.py`).
        if let Some((stem, ext)) = token.rsplit_once('.') {
            return (!stem.is_empty() || !ext.is_empty())
                && !ext.is_empty()
                && ext.len() <= 16
                && ext.chars().all(|c| c.is_ascii_alphanumeric())
                && token.chars().any(|c| c.is_ascii_alphabetic());
        }
        return false;
    }
    // Reject obvious non-paths like `a/b` ratios, dates `2026/12/31`, or `foo/bar` with no extension unless rooted.
    if token.chars().all(|c| c.is_ascii_digit() || c == '/' || c == '-') {
        return false;
    }
    let is_windows_drive = token.len() >= 4
        && token.as_bytes()[0].is_ascii_alphabetic()
        && token.as_bytes()[1] == b':'
        && matches!(token.as_bytes()[2], b'\\' | b'/');
    let is_rooted = token.starts_with('/')
        || token.starts_with("./")
        || token.starts_with("../")
        || token.starts_with("~/")
        || is_windows_drive;

    let last_segment = token.rsplit(['/', '\\']).next().unwrap_or("");
    if last_segment.is_empty() || last_segment == "." || last_segment == ".." {
        return is_rooted && token.len() >= 4;
    }
    let has_extension = last_segment
        .rsplit_once('.')
        .is_some_and(|(stem, ext)| {
            !stem.is_empty()
                && !ext.is_empty()
                && ext.len() <= 16
                && ext.chars().all(|c| c.is_ascii_alphanumeric())
        });

    if has_extension || is_known_root_basename(last_segment) {
        return true;
    }
    // Allow multi-segment rooted paths like `/Users/alice/project` or `C:\repo\app`.
    is_rooted && token.matches(['/', '\\']).count() >= 2
}

// ---------------------------------------------------------------------------
// FTS5 Query Construction
// ---------------------------------------------------------------------------

/// Build a safe FTS5 `MATCH` query from free-form user input.
/// Splits on whitespace into prefix-matched quoted terms combined with `AND`.
pub(crate) fn build_fts_query(raw: &str) -> Option<String> {
    let tokens = tokenize_search_terms(raw);
    if tokens.is_empty() {
        return None;
    }
    let parts: Vec<String> = tokens
        .into_iter()
        .map(|term| format!("\"{}\"*", escape_fts_phrase(&term)))
        .collect();
    Some(parts.join(" AND "))
}

/// Build an FTS5 `MATCH` clause restricted to the `file_paths` column.
pub(crate) fn build_file_path_fts_query(raw_path: &str) -> Option<String> {
    let normalized = normalize_path_for_search(raw_path);
    let tokens: Vec<&str> = normalized
        .split(|c: char| !c.is_alphanumeric() && c != '_')
        .filter(|part| !part.is_empty())
        .take(12)
        .collect();
    if tokens.is_empty() {
        return None;
    }
    let parts: Vec<String> = tokens
        .into_iter()
        .map(|part| format!("file_paths : \"{}\"*", escape_fts_phrase(part)))
        .collect();
    Some(parts.join(" AND "))
}

pub(crate) fn normalize_path_for_search(path: &str) -> String {
    path.trim().replace('\\', "/").to_ascii_lowercase()
}

/// Combine optional full-text query and optional file-path query into a single
/// FTS5 `MATCH` expression.
pub(crate) fn build_combined_fts_query(
    search: Option<&str>,
    file_path: Option<&str>,
) -> Option<String> {
    let q = search.and_then(build_fts_query);
    let p = file_path.and_then(build_file_path_fts_query);
    match (q, p) {
        (Some(q), Some(p)) => Some(format!("({q}) AND ({p})")),
        (Some(q), None) => Some(q),
        (None, Some(p)) => Some(p),
        (None, None) => None,
    }
}

fn tokenize_search_terms(raw: &str) -> Vec<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let mut terms = Vec::new();
    for part in trimmed.split_whitespace().take(16) {
        // Keep only non-empty terms that contain at least one unicode61 token character
        // (alphanumeric or underscore). Pure-punctuation tokens cause FTS5 syntax errors.
        if part.chars().any(|c| c.is_alphanumeric() || c == '_') {
            terms.push(part.to_owned());
        }
    }
    terms
}

fn escape_fts_phrase(term: &str) -> String {
    term.replace('"', "\"\"")
}

// ---------------------------------------------------------------------------
// Search Previews & Excerpts
// ---------------------------------------------------------------------------

fn find_excerpt_in_text(text: &str, needle_lower: &str, fold_ascii: bool) -> Option<(usize, usize)> {
    let at = if fold_ascii {
        text.to_ascii_lowercase().find(needle_lower)?
    } else {
        text.find(needle_lower)?
    };
    let end = at + needle_lower.len();
    if text.is_char_boundary(at) && text.is_char_boundary(end) {
        Some((at, end))
    } else {
        None
    }
}

fn build_excerpt(session_id: &str, message_id: &str, text: &str, at: usize, end: usize) -> HistorySearchPreview {
    let start = text[..at]
        .char_indices()
        .rev()
        .nth(BEFORE - 1)
        .map_or(0, |(offset, _)| offset);
    let stop = text[end..]
        .char_indices()
        .nth(AFTER)
        .map_or(text.len(), |(offset, _)| end + offset);
    HistorySearchPreview {
        session_id: session_id.to_owned(),
        message_id: message_id.to_owned(),
        before: format!("{}{}", if start > 0 { "…" } else { "" }, &text[start..at]),
        hit: text[at..end].to_owned(),
        after: format!(
            "{}{}",
            &text[end..stop],
            if stop < text.len() { "…" } else { "" }
        ),
    }
}

fn preview(id: &str, json: &[u8], needle: &str) -> Option<HistorySearchPreview> {
    let messages: Vec<Message<'_>> = serde_json::from_slice(json).ok()?;
    let fold_ascii = needle.bytes().any(|byte| byte.is_ascii_alphabetic());

    // Pass 1: exact full-query match in visible conversation turns.
    for message in &messages {
        if message.kind != HistoryMessageKind::Conversation
            || !matches!(message.role.as_ref(), "assistant" | "user")
        {
            continue;
        }
        let text = message.text.as_ref();
        if let Some((at, end)) = find_excerpt_in_text(text, needle, fold_ascii) {
            return Some(build_excerpt(id, message.id.as_ref(), text, at, end));
        }
    }

    // Pass 2: multi-word query — match any individual search term in visible conversation turns.
    let terms: Vec<&str> = needle.split_whitespace().filter(|t| !t.is_empty()).collect();
    if terms.len() > 1 {
        for message in &messages {
            if message.kind != HistoryMessageKind::Conversation
                || !matches!(message.role.as_ref(), "assistant" | "user")
            {
                continue;
            }
            let text = message.text.as_ref();
            for term in &terms {
                let term_fold = term.bytes().any(|byte| byte.is_ascii_alphabetic());
                if let Some((at, end)) = find_excerpt_in_text(text, term, term_fold) {
                    return Some(build_excerpt(id, message.id.as_ref(), text, at, end));
                }
            }
        }
    }

    None
}

fn fts_snippet_preview(
    conn: &Connection,
    session_id: &str,
    fts_query: &str,
) -> Option<HistorySearchPreview> {
    // Column -1 tells SQLite FTS5 to choose the best matching column (body, title, tools, file_paths).
    let snippet: Option<String> = conn
        .query_row(
            "SELECT snippet(history_sessions_fts, -1, ?1, ?2, '…', 14)
             FROM history_sessions_fts
             WHERE session_id = ?3 AND history_sessions_fts MATCH ?4
             LIMIT 1",
            params![SNIPPET_START_MARKER, SNIPPET_END_MARKER, session_id, fts_query],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten();
    let snippet = snippet?;
    let start = snippet.find(SNIPPET_START_MARKER)?;
    let after_start = start + SNIPPET_START_MARKER.len();
    let end_rel = snippet[after_start..].find(SNIPPET_END_MARKER)?;
    let hit_end = after_start + end_rel;
    let after = snippet[hit_end + SNIPPET_END_MARKER.len()..]
        .replace(SNIPPET_START_MARKER, "")
        .replace(SNIPPET_END_MARKER, "");
    Some(HistorySearchPreview {
        session_id: session_id.to_owned(),
        message_id: String::new(),
        before: snippet[..start].to_owned(),
        hit: snippet[after_start..hit_end].to_owned(),
        after,
    })
}

pub fn search_previews(
    db: &Database,
    ids: &[String],
    query: &str,
) -> Result<Vec<HistorySearchPreview>, String> {
    let needle = query.trim().to_ascii_lowercase();
    if needle.is_empty() || needle.chars().count() > 160 || ids.is_empty() {
        return Ok(Vec::new());
    }
    let fts_query = build_fts_query(query);
    db.with_read_connection(|connection| {
        let mut read = connection
            .prepare_cached("SELECT messages_json FROM history_sessions WHERE id = ?1")
            .map_err(|error| error.to_string())?;
        let mut results = Vec::new();
        let mut seen = HashSet::new();
        for id in ids.iter().take(MAX_RESULTS) {
            if !seen.insert(id) {
                continue;
            }
            let result = read
                .query_row([id], |row| {
                    let body = row.get_ref(0)?;
                    Ok(body
                        .as_bytes()
                        .ok()
                        .and_then(|json| preview(id, json, &needle)))
                })
                .optional()
                .map_err(|error| error.to_string())?;
            if let Some(Some(hit)) = result {
                results.push(hit);
            } else if let Some(ref fts) = fts_query {
                if let Some(snippet_hit) = fts_snippet_preview(connection, id, fts) {
                    results.push(snippet_hit);
                }
            }
        }
        Ok(results)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn excerpts_decode_the_text_and_leave_context_and_tool_output_folded() {
        let messages = serde_json::json!([
            {"id":"a", "role":"user", "kind":"environment_context", "text":"hidden: deploy"},
            {"id":"b", "role":"tool", "text":"internal deploy"},
            {"id":"c", "role":"assistant", "text":"意外🚀这是很长的一段文字\n在这里 DePloY 已完成 🏁"},
        ]);
        let data = serde_json::to_vec(&messages).unwrap();
        let result = preview("s", &data, "deploy").unwrap();
        assert_eq!(result.session_id, "s");
        assert_eq!(result.message_id, "c");
        assert_eq!(result.hit, "DePloY");
        assert!(result.before.starts_with('…'));
        assert_eq!(result.before.chars().count(), BEFORE + 1);
        assert_eq!(result.after, " 已完成 🏁");
        assert!(preview("s", &data, "hidden").is_none());
        assert!(preview("s", &data, "internal").is_none());
        assert!(preview("s", b"damaged", "damaged").is_none());
    }

    #[test]
    fn literal_matches_keep_both_ends_on_character_boundaries() {
        let text = format!("{}{}{}", "🟢".repeat(20), "导出%_\\文件", "中".repeat(120));
        let data =
            serde_json::to_vec(&serde_json::json!([{"id":"0","role":"user","text":text}])).unwrap();
        let hit = preview("s", &data, "导出%_\\文件").unwrap();
        assert_eq!(hit.before, format!("…{}", "🟢".repeat(BEFORE)));
        assert_eq!(hit.hit, "导出%_\\文件");
        assert_eq!(hit.after, format!("{}…", "中".repeat(AFTER)));
    }

    #[test]
    fn multi_word_preview_matches_individual_terms_when_not_contiguous() {
        let messages = serde_json::json!([
            {"id":"m1", "role":"assistant", "text":"Implemented OAuth refresh handler in auth module."}
        ]);
        let data = serde_json::to_vec(&messages).unwrap();
        let hit = preview("s", &data, "oauth module").unwrap();
        assert_eq!(hit.message_id, "m1");
        assert_eq!(hit.hit, "OAuth");
    }

    #[test]
    fn sanitize_strips_secrets_while_preserving_file_paths() {
        let sample = "\
Modified src-tauri/src/history/search.rs and /Users/dev/project/Cargo.toml
Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U
OPENAI_API_KEY=sk-proj-1234567890abcdef1234567890abcdef
github_pat_11AAABBBCCC111222333444555666
Use {{cliora-secret:11111111-1111-4111-8111-111111111111}} here
-----BEGIN RSA PRIVATE KEY-----
MIIEowIBAAKCAQEAsecretkeymaterial
-----END RSA PRIVATE KEY-----";

        let for_fts = sanitize_fts_text(sample);
        assert!(for_fts.contains("src-tauri/src/history/search.rs"));
        assert!(for_fts.contains("/Users/dev/project/Cargo.toml"));
        assert!(!for_fts.contains("sk-proj-1234567890"));
        assert!(!for_fts.contains("github_pat_11AAABBB"));
        assert!(!for_fts.contains("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"));
        assert!(!for_fts.contains("secretkeymaterial"));
        assert!(!for_fts.contains("11111111-1111-4111-8111-111111111111"));

        let for_export = sanitize_export_text(sample);
        assert!(for_export.contains("src-tauri/src/history/search.rs"));
        assert!(!for_export.contains("sk-proj-1234567890"));
        assert!(!for_export.contains("github_pat_11AAABBB"));
        assert!(!for_export.contains("secretkeymaterial"));
        // Export preserves placeholder reference without resolving raw secret.
        assert!(for_export.contains("{{cliora-secret:11111111-1111-4111-8111-111111111111}}"));
    }

    #[test]
    fn extract_fts_document_captures_tools_and_paths_without_secrets() {
        let messages = serde_json::json!([
            {"id":"1", "role":"user", "text":"Check src/auth/oauth.ts with sk-ant-api03-secretvalue1234567890"},
            {"id":"2", "role":"tool", "text":"Tool: apply_patch\n*** Update File: src-tauri/src/history/mod.rs\nCalled mcp__github__list_issues"},
            {"id":"3", "role":"assistant", "text":"Updated src-tauri/src/history/mod.rs:42 successfully", "skillName": "rust-refactor"}
        ])
        .to_string();
        let doc = extract_fts_document("codex", "Fix oauth flow", Some("/repo/cliora"), &messages);
        assert_eq!(doc.title, "Fix oauth flow");
        assert!(doc.body.contains("src/auth/oauth.ts"));
        assert!(!doc.body.contains("sk-ant-api03-secretvalue"));
        assert!(doc.tools.contains("codex"));
        assert!(doc.tools.contains("apply_patch"));
        assert!(doc.tools.contains("mcp__github__list_issues"));
        assert!(doc.tools.contains("rust-refactor"));
        assert!(doc.file_paths.contains("/repo/cliora"));
        assert!(doc.file_paths.contains("src/auth/oauth.ts"));
        assert!(doc.file_paths.contains("src-tauri/src/history/mod.rs"));
    }

    #[test]
    fn sanitize_handles_multibyte_utf8_and_emoji_before_separators() {
        let sample = "工具: codex\n说明: 检查登录\n配置=1\n🚀: deploy\n中文API_KEY=sk-proj-1234567890abcdef1234567890\n密钥：sk-proj-abcdef1234567890abcdef123456";
        let fts = sanitize_fts_text(sample);
        assert!(fts.contains("工具: codex"));
        assert!(fts.contains("说明: 检查登录"));
        assert!(fts.contains("配置=1"));
        assert!(fts.contains("🚀: deploy"));
        assert!(!fts.contains("sk-proj-1234567890"));
        assert!(!fts.contains("sk-proj-abcdef1234567890"));

        let exp = sanitize_export_text(sample);
        assert!(exp.contains("工具: codex"));
        assert!(exp.contains("配置=1"));
        assert!(!exp.contains("sk-proj-1234567890"));
        assert!(!exp.contains("sk-proj-abcdef1234567890"));
    }

    #[test]
    fn sanitize_redacts_non_whitespace_delimited_tokens_and_generic_secret_keys() {
        let jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
        let aws_key = concat!("AKIA", "IOSFODNN7EXAMPLE");
        let sample = format!(
            "\
TOKEN=sk-proj-1234567890abcdef1234567890
AWS_ACCESS_KEY_ID={aws_key}
{{\"token\":\"ghp_1234567890abcdefghij123456\"}}
https://oauth2:ghp_1234567890abcdefghij123456@github.com/org/repo.git
CUSTOM_TOKEN=supersecretvalue9999
MY_APP_SECRET=verysecretappvalue123
{{\"val\":\"ghp_abcdef12345678901234567890\"}}
FOO=sk-proj-9999999999abcdef1234567890
{{\"jwt\":\"{jwt}\"}}
postgres://admin:mySecretPass1234@db.internal:5432/app
https://api.example.com/v1?key=AIzaSyA1234567890abcdef1234567890abcd&page=1
Safe path /Users/dev/docs/sk-proj-1234567890abcdef1234567890.md and https://github.com/org/repo.git
total_tokens: 123456789
token: $MY_TOKEN
ref: {{{{cliora-secret:11111111-1111-4111-8111-111111111111}}}}"
        );

        for (label, cleaned) in [
            ("fts", sanitize_fts_text(&sample)),
            ("export", sanitize_export_text(&sample)),
        ] {
            assert!(!cleaned.contains("sk-proj-1234567890abcdef1234567890\n"), "{label}: {cleaned}");
            assert!(!cleaned.contains(aws_key), "{label}: {cleaned}");
            assert!(!cleaned.contains("ghp_1234567890abcdefghij123456"), "{label}: {cleaned}");
            assert!(!cleaned.contains("supersecretvalue9999"), "{label}: {cleaned}");
            assert!(!cleaned.contains("verysecretappvalue123"), "{label}: {cleaned}");
            assert!(!cleaned.contains("ghp_abcdef12345678901234567890"), "{label}: {cleaned}");
            assert!(!cleaned.contains("sk-proj-9999999999abcdef1234567890"), "{label}: {cleaned}");
            assert!(!cleaned.contains(jwt), "{label}: {cleaned}");
            assert!(!cleaned.contains("mySecretPass1234"), "{label}: {cleaned}");
            assert!(!cleaned.contains("AIzaSyA1234567890abcdef1234567890abcd"), "{label}: {cleaned}");

            assert!(cleaned.contains("/Users/dev/docs/sk-proj-1234567890abcdef1234567890.md"), "{label}: {cleaned}");
            assert!(cleaned.contains("https://github.com/org/repo.git"), "{label}: {cleaned}");
            assert!(cleaned.contains("total_tokens: 123456789"), "{label}: {cleaned}");
            assert!(cleaned.contains("token: $MY_TOKEN"), "{label}: {cleaned}");
            assert!(cleaned.contains("&page=1"), "{label}: {cleaned}");
        }
        assert!(sanitize_export_text(&sample)
            .contains("{{cliora-secret:11111111-1111-4111-8111-111111111111}}"));
        assert!(!sanitize_fts_text(&sample).contains("11111111-1111-4111-8111-111111111111"));
    }

    #[test]
    fn extract_fts_document_indexes_root_level_files_from_diffs_and_patches() {
        let messages = serde_json::json!([
            {
                "id": "1",
                "role": "assistant",
                "text": "diff --git a/Cargo.lock b/Cargo.lock\n--- a/Makefile\n+++ b/Cargo.toml\n*** Update File: package.json\n*** Add File: Dockerfile\n*** Delete File: custom_root.py\n*** Move to: SKILL.md\n+++ /dev/null\nAlso see example.com and v1.2"
            }
        ])
        .to_string();
        let doc = extract_fts_document("codex", "Root file updates", None, &messages);
        let paths: Vec<&str> = doc.file_paths.lines().collect();
        for expected in [
            "Cargo.lock",
            "Makefile",
            "Cargo.toml",
            "package.json",
            "Dockerfile",
            "custom_root.py",
            "SKILL.md",
        ] {
            assert!(
                paths.contains(&expected),
                "expected {expected:?} in file_paths: {paths:?}"
            );
        }
        assert!(!paths.contains(&"/dev/null"));
        assert!(!paths.contains(&"example.com"));
        assert!(!paths.contains(&"v1.2"));
    }

    #[test]
    fn redact_url_userinfo_strips_single_token_pat_but_preserves_plain_username() {
        let pat = concat!("ghp_", "1234567890abcdefghij123456");
        let sample = format!(
            "git clone https://{pat}@github.com/org/repo.git\n\
             git clone ssh://alice@git.example.com/org/repo.git"
        );
        for (label, cleaned) in [
            ("fts", sanitize_fts_text(&sample)),
            ("export", sanitize_export_text(&sample)),
        ] {
            assert!(!cleaned.contains(pat), "{label}: {cleaned}");
            assert!(
                cleaned.contains("https://[REDACTED]@github.com/org/repo.git"),
                "{label}: {cleaned}"
            );
            assert!(
                cleaned.contains("ssh://alice@git.example.com/org/repo.git"),
                "{label}: {cleaned}"
            );
        }
    }
}
