//! Read Goose's native SQLite database without running migrations or writing
//! session state. A per-call ledger supersedes the aggregate for that session.
use super::*;
use crate::adapters::{
    RemoteHistoryLayout, RemoteHistoryOrder, RemoteHistorySqlite, RemoteHistoryTable, RemoteOs,
};
use crate::history::{
    check_cancelled, check_source_path, timestamp, valid_native_id, UsageEvent, MAX_MESSAGES,
    MAX_SOURCES,
};
use rusqlite::{Connection as Db, OpenFlags, Row};

pub fn layout(os: RemoteOs) -> RemoteHistoryLayout {
    RemoteHistoryLayout {
        relative: if os == RemoteOs::Windows { "Block/goose/data/sessions" } else { ".local/share/goose/sessions" },
        fallbacks: &[],
        pinned: &[],
        sessions: &["sessions.db"],
        companion: None,
        order: RemoteHistoryOrder::MtimeDesc,
        catalogs: &[],
        sqlite: Some(RemoteHistorySqlite {
            index: "sessions.db",
            files: &[],
            file_tables: &[],
            tables: &[
                RemoteHistoryTable {
                    name: "sessions",
                    query: "SELECT id, name, session_type, working_dir, created_at, updated_at, model_config_json, accumulated_input_tokens, accumulated_output_tokens, accumulated_cache_read_tokens, accumulated_cache_write_tokens, accumulated_cost FROM sessions WHERE session_type IN ('user','acp') ORDER BY updated_at DESC LIMIT :limit",
                    required_columns: &["id", "session_type", "updated_at"],
                    id: Some("id"),
                    link: None,
                },
                RemoteHistoryTable {
                    name: "messages",
                    query: "role IN ('user','assistant') AND COALESCE(json_extract(metadata_json,'$.userVisible'),1) != 0",
                    required_columns: &["session_id", "role", "metadata_json"],
                    id: None,
                    link: Some("session_id"),
                },
                RemoteHistoryTable {
                    name: "usage_ledger",
                    query: "",
                    required_columns: &["session_id"],
                    id: None,
                    link: Some("session_id"),
                },
            ],
        }),
    }
}

fn open(path: &Path) -> Result<Db, String> {
    check_source_path(path)?;
    let db = Db::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|_| "无法只读打开 Goose 会话库")?;
    db.busy_timeout(std::time::Duration::from_millis(250))
        .map_err(|_| "无法设置 Goose 会话读取超时")?;
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;")
        .map_err(|_| "无法保护 Goose 会话读取")?;
    Ok(db)
}
fn invalid(_: rusqlite::Error) -> String {
    "Goose 会话库不可读或结构不兼容，请检查 CLI 版本".into()
}
pub fn sources(home: &Path, cancelled: &dyn Fn() -> bool) -> Result<Vec<HistorySource>, String> {
    check_cancelled(cancelled)?;
    let mut path = root(home, true).join("sessions/sessions.db");
    // SSH extraction uses the remote OS anchor as its temporary home.
    if dirs::home_dir().as_deref() != Some(home) && !path.exists() {
        for os in [RemoteOs::Linux, RemoteOs::Windows] {
            let candidate = home.join(layout(os).relative).join("sessions.db");
            if candidate.exists() {
                path = candidate;
                break;
            }
        }
    }
    if !path.try_exists().map_err(|_| "无法检查 Goose 会话库")? {
        return Ok(vec![]);
    }
    let db = open(&path)?;
    let mut stmt = db.prepare("SELECT id, updated_at FROM sessions WHERE session_type IN ('user','acp') ORDER BY updated_at DESC LIMIT ?").map_err(invalid)?;
    let mut rows = stmt.query([MAX_SOURCES as i64 + 1]).map_err(invalid)?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(invalid)? {
        check_cancelled(cancelled)?;
        if out.len() == MAX_SOURCES {
            return Err("Goose 会话数量超过索引限制".into());
        }
        let id: String = row.get(0).map_err(invalid)?;
        if !valid_native_id(&id) {
            continue;
        }
        let updated: Option<String> = row.get(1).map_err(invalid)?;
        out.push(HistorySource {
            native_title: None,
            path: path.clone(),
            native_id: Some(id),
            fingerprint: updated.unwrap_or_else(|| "0".into()),
            fingerprint_error: None,
        });
    }
    Ok(out)
}
fn usage(
    row: &Row<'_>,
    id: String,
    model: Option<String>,
    time: Option<i64>,
    call: bool,
) -> rusqlite::Result<Option<UsageEvent>> {
    let count = |column: usize| {
        row.get::<_, Option<i64>>(column)
            .map(|value| value.and_then(|n| u64::try_from(n).ok()))
    };
    let input = count(0)?;
    let output = count(1)?;
    let cache_read = count(2)?;
    let cache_write = count(3)?;
    let native_cost_usd = row
        .get::<_, Option<f64>>(4)?
        .filter(|v| v.is_finite() && *v >= 0.0);
    if [input, output, cache_read, cache_write]
        .iter()
        .all(Option::is_none)
        && native_cost_usd.is_none()
    {
        return Ok(None);
    }
    Ok(Some(UsageEvent {
        id,
        model,
        timestamp: time,
        input,
        output,
        cache_read,
        cache_write,
        input_includes_cache: false,
        native_cost_usd,
        native_usage: None,
        request_count: call.then_some(1),
        attributions: vec![],
    }))
}
fn milliseconds(value: i64) -> Option<i64> {
    (value >= 0).then(|| timestamp(&json!(value))).flatten()
}
pub fn parse(
    source: &HistorySource,
    cancelled: &dyn Fn() -> bool,
) -> Result<ParsedSession, String> {
    check_cancelled(cancelled)?;
    let sid = source
        .native_id
        .as_deref()
        .filter(|v| valid_native_id(v))
        .ok_or("缺少 Goose 会话 ID")?;
    let mut connection = open(&source.path)?;
    let db = connection.transaction().map_err(invalid)?;
    let mut session = ParsedSession::new();
    let aggregate = db
        .query_row(
            "SELECT accumulated_input_tokens, accumulated_output_tokens,
        accumulated_cache_read_tokens, accumulated_cache_write_tokens, accumulated_cost,
        name, working_dir, unixepoch(created_at), unixepoch(updated_at), model_config_json
        FROM sessions WHERE id=? AND session_type IN ('user','acp')",
            [sid],
            |row| {
                session.title = row.get(5)?;
                session.cwd = row.get(6)?;
                session.started_at = row.get::<_, Option<i64>>(7)?.and_then(milliseconds);
                session.updated_at = row.get::<_, Option<i64>>(8)?.and_then(milliseconds);
                session.model = row
                    .get::<_, Option<String>>(9)?
                    .and_then(|v| serde_json::from_str::<Value>(&v).ok())
                    .and_then(|v| {
                        v["model_name"]
                            .as_str()
                            .or_else(|| v["model"].as_str())
                            .map(str::to_owned)
                    });
                usage(
                    row,
                    format!("{sid}:aggregate"),
                    session.model.clone(),
                    session.updated_at,
                    false,
                )
            },
        )
        .map_err(invalid)?;
    let mut stmt = db
        .prepare(
            "SELECT id, role, CASE WHEN length(CAST(content_json AS BLOB))<=4194304 THEN content_json END, created_timestamp FROM messages
        WHERE session_id=? AND role IN ('user','assistant') AND COALESCE(json_extract(metadata_json,'$.userVisible'),1) != 0 ORDER BY created_timestamp,id LIMIT ?",
        )
        .map_err(invalid)?;
    let mut rows = stmt
        .query(rusqlite::params![sid, MAX_MESSAGES as i64 + 1])
        .map_err(invalid)?;
    let mut count = 0;
    while let Some(row) = rows.next().map_err(invalid)? {
        check_cancelled(cancelled)?;
        count += 1;
        if count > MAX_MESSAGES {
            session.partial = true;
            break;
        }
        let raw: Option<String> = row.get(2).map_err(invalid)?;
        let Some(segments) = raw.and_then(|s| serde_json::from_str::<Vec<Value>>(&s).ok()) else {
            session.partial = true;
            continue;
        };
        let text = segments
            .iter()
            .filter(|v| v["type"] == "text")
            .filter_map(|v| v["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n");
        if !text.trim().is_empty() {
            session.add_message(
                row.get::<_, i64>(0).map_err(invalid)?.to_string(),
                &row.get::<_, String>(1).map_err(invalid)?,
                text,
                milliseconds(row.get(3).map_err(invalid)?),
            );
        }
    }
    let ledger: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_ledger')",
            [],
            |r| r.get(0),
        )
        .map_err(invalid)?;
    if ledger {
        let mut stmt = db
            .prepare(
                "SELECT input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
            CASE WHEN cost_source='provider_reported' THEN cost END, id, model, created_timestamp
            FROM usage_ledger WHERE session_id=? ORDER BY id LIMIT 50001",
            )
            .map_err(invalid)?;
        let mut rows = stmt.query([sid]).map_err(invalid)?;
        while let Some(row) = rows.next().map_err(invalid)? {
            check_cancelled(cancelled)?;
            if session.usage.len() == 50000 {
                session.partial = true;
                break;
            }
            let id: i64 = row.get(5).map_err(invalid)?;
            let model = row.get(6).map_err(invalid)?;
            let time = milliseconds(row.get(7).map_err(invalid)?);
            if let Some(event) =
                usage(row, format!("{sid}:{id}"), model, time, true).map_err(invalid)?
            {
                session.usage.push(event)
            }
        }
    }
    if session.usage.is_empty() {
        session.usage.extend(aggregate);
    }
    session.finish(source)
}
