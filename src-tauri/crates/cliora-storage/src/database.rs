use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, MutexGuard, TryLockError};
use std::time::{Duration, Instant};

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};

use cliora_core::domain::Preferences;

#[derive(Debug, thiserror::Error)]
pub enum OpenError {
    #[error("database version {0} is newer than this application supports")]
    UnsupportedVersion(u32),
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
}

/// Single owner for local application data. Future modules add tables through numbered migrations.
pub struct Database {
    connection: Mutex<Connection>,
    /// Threads blocked on `connection`. Long background work lets them go first.
    waiting: AtomicUsize,
    read_path: Option<std::path::PathBuf>,
}

/// How long background work holds the writer connection before it commits and lets others in.
pub const WRITE_SLICE: Duration = Duration::from_millis(50);
/// Background work goes on after this long even when requests keep arriving.
const YIELD_LIMIT: Duration = Duration::from_millis(250);

pub const LATEST_VERSION: u32 = 49;

impl Database {
    /// Independent consumers can read a configured desktop without creating or migrating its DB.
    pub fn open_read_only(path: &Path) -> Result<Self, OpenError> {
        let connection = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        connection.execute_batch("PRAGMA busy_timeout = 5000;")?;
        let version: u32 = connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        if version > LATEST_VERSION {
            return Err(OpenError::UnsupportedVersion(version));
        }
        Ok(Self { connection: Mutex::new(connection), waiting: AtomicUsize::new(0), read_path: Some(path.to_owned()) })
    }

    pub fn open(path: &Path) -> Result<Self, OpenError> {
        #[cfg(test)]
        if let Some(db) = Self::try_open_from_test_template(path)? {
            return Ok(db);
        }
        Self::open_uncached(path)
    }

    #[cfg(test)]
    fn try_open_from_test_template(path: &Path) -> Result<Option<Self>, OpenError> {
        if path == Path::new(":memory:") {
            let mut connection = Connection::open(path)?;
            connection.execute_batch(
            "PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY;",
        )?;
            let tx = connection.transaction()?;
            tx.execute_batch(&test_template().schema_sql)?;
            tx.commit()?;
            return Ok(Some(Self {
                connection: Mutex::new(connection),
                waiting: AtomicUsize::new(0),
                read_path: None,
            }));
        }
        if path.as_os_str().is_empty() {
            return Ok(None);
        }
        let is_fresh = match std::fs::symlink_metadata(path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
            Ok(meta) => meta.is_file() && meta.len() == 0,
            _ => false,
        };
        if !is_fresh {
            return Ok(None);
        }
        if std::fs::write(path, &test_template().file_bytes).is_err() {
            return Ok(None);
        }
        let connection = Connection::open(path)?;
        connection.execute_batch(
            "PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;",
        )?;
        Ok(Some(Self {
            connection: Mutex::new(connection),
            waiting: AtomicUsize::new(0),
            read_path: Some(path.to_owned()),
        }))
    }

    fn open_uncached(path: &Path) -> Result<Self, OpenError> {
        let mut connection = Connection::open(path)?;
        let version: u32 = connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        if version > LATEST_VERSION {
            return Err(OpenError::UnsupportedVersion(version));
        }
        connection.execute_batch(
            "PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY;",
        )?;
        if version == 0 {
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS app_settings (
                   key TEXT PRIMARY KEY NOT NULL,
                   value TEXT NOT NULL
                 );
                 PRAGMA user_version = 1;",
            )?;
            tx.commit()?;
        }
        if version < 2 {
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS native_profiles (
                   id TEXT PRIMARY KEY NOT NULL,
                   tool TEXT NOT NULL,
                   version INTEGER NOT NULL,
                   data TEXT NOT NULL
                 );
                 CREATE INDEX IF NOT EXISTS idx_native_profiles_tool ON native_profiles(tool);
                 CREATE TABLE IF NOT EXISTS common_configs (
                   tool TEXT PRIMARY KEY NOT NULL,
                   version INTEGER NOT NULL,
                   data TEXT NOT NULL
                 );
                 CREATE TABLE IF NOT EXISTS installation_choices (
                   tool TEXT PRIMARY KEY NOT NULL,
                   path TEXT NOT NULL
                 );
                 CREATE TABLE IF NOT EXISTS applied_bindings (
                   scope_key TEXT NOT NULL,
                   tool TEXT NOT NULL,
                   profile_id TEXT NOT NULL,
                   profile_version INTEGER NOT NULL,
                   managed TEXT NOT NULL,
                   PRIMARY KEY(scope_key, tool)
                 );
                 CREATE TABLE IF NOT EXISTS model_cache (
                   cache_key TEXT PRIMARY KEY NOT NULL,
                   fetched_at INTEGER NOT NULL,
                   data TEXT NOT NULL
                 );
                 CREATE TABLE IF NOT EXISTS native_transactions (
                   id TEXT PRIMARY KEY NOT NULL,
                   status TEXT NOT NULL,
                   data TEXT NOT NULL
                 );
                 PRAGMA user_version = 2;",
            )?;
            tx.commit()?;
        }
        if version < 3 {
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS projects (
                   id TEXT PRIMARY KEY NOT NULL,
                   name TEXT NOT NULL,
                   path TEXT UNIQUE,
                   preferred_tool TEXT,
                   last_opened INTEGER NOT NULL DEFAULT 0
                 );
                 CREATE TABLE IF NOT EXISTS project_tool_models (
                   project_id TEXT NOT NULL,
                   tool TEXT NOT NULL,
                   model TEXT NOT NULL,
                   PRIMARY KEY(project_id, tool),
                   FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
                 );
                 PRAGMA user_version = 3;",
            )?;
            tx.commit()?;
        }
        if version < 4 {
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS project_tool_selections (
                   project_id TEXT NOT NULL,
                   tool TEXT NOT NULL,
                   profile_id TEXT NOT NULL,
                   PRIMARY KEY(project_id, tool),
                   FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
                 );
                 PRAGMA user_version = 4;",
            )?;
            tx.commit()?;
        }
        if version < 5 {
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS library_items (
                   id TEXT PRIMARY KEY NOT NULL,
                   kind TEXT NOT NULL CHECK(kind IN ('prompt', 'rule')),
                   title TEXT NOT NULL,
                   body TEXT NOT NULL,
                   category TEXT NOT NULL DEFAULT '',
                   project_id TEXT,
                   version INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL,
                   FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE SET NULL
                 );
                 CREATE INDEX IF NOT EXISTS idx_library_kind_project ON library_items(kind, project_id);
                 CREATE TABLE IF NOT EXISTS skill_packages (
                   id TEXT PRIMARY KEY NOT NULL,
                   name TEXT NOT NULL UNIQUE,
                   description TEXT NOT NULL,
                   source TEXT NOT NULL,
                   digest TEXT NOT NULL,
                   files_json TEXT NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 CREATE TABLE IF NOT EXISTS skill_installations (
                   package_id TEXT NOT NULL,
                   tool TEXT NOT NULL,
                   scope_key TEXT NOT NULL,
                   target_path TEXT NOT NULL,
                   digest TEXT NOT NULL,
                   PRIMARY KEY(package_id, tool, scope_key),
                   FOREIGN KEY(package_id) REFERENCES skill_packages(id) ON DELETE CASCADE
                 );
                 CREATE TABLE IF NOT EXISTS mcp_definitions (
                   id TEXT PRIMARY KEY NOT NULL,
                   name TEXT NOT NULL,
                   transport TEXT NOT NULL,
                   data_json TEXT NOT NULL,
                   version INTEGER NOT NULL,
                   UNIQUE(name)
                 );
                 CREATE TABLE IF NOT EXISTS mcp_targets (
                   definition_id TEXT NOT NULL,
                   tool TEXT NOT NULL,
                   scope_key TEXT NOT NULL,
                   enabled INTEGER NOT NULL,
                   managed_hash TEXT NOT NULL,
                   PRIMARY KEY(definition_id, tool, scope_key),
                   FOREIGN KEY(definition_id) REFERENCES mcp_definitions(id) ON DELETE CASCADE
                 );
                 PRAGMA user_version = 5;",
            )?;
            tx.commit()?;
        }
        if version < 6 {
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS skill_operations (
                   id TEXT PRIMARY KEY NOT NULL,
                   package_id TEXT NOT NULL,
                   tool TEXT NOT NULL,
                   scope_key TEXT NOT NULL,
                   target_path TEXT NOT NULL,
                   stage_path TEXT NOT NULL,
                   backup_path TEXT NOT NULL,
                   old_digest TEXT,
                   old_managed_digest TEXT,
                   new_digest TEXT,
                   removing INTEGER NOT NULL,
                   status TEXT NOT NULL
                 );
                 PRAGMA user_version = 6;",
            )?;
            tx.commit()?;
        }
        if version < 7 {
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS history_sessions (
                   id TEXT PRIMARY KEY NOT NULL,
                   tool TEXT NOT NULL,
                   source_key TEXT NOT NULL UNIQUE,
                   source_path TEXT NOT NULL,
                   source_fingerprint TEXT NOT NULL,
                   native_id TEXT,
                   title TEXT NOT NULL,
                   cwd TEXT,
                   model TEXT,
                   started_at INTEGER,
                   updated_at INTEGER,
                   messages_json TEXT NOT NULL,
                   usage_json TEXT NOT NULL,
                   message_count INTEGER NOT NULL,
                   usage_count INTEGER NOT NULL,
                   partial INTEGER NOT NULL,
                   stale INTEGER NOT NULL DEFAULT 0,
                   favorite INTEGER NOT NULL DEFAULT 0,
                   project_id TEXT
                 );
                 CREATE INDEX IF NOT EXISTS idx_history_tool_time ON history_sessions(tool, updated_at);
                 CREATE TABLE IF NOT EXISTS history_prices (
                   tool TEXT NOT NULL,
                   model TEXT NOT NULL,
                   currency TEXT NOT NULL,
                   input_per_million REAL NOT NULL,
                   output_per_million REAL NOT NULL,
                   cache_read_per_million REAL NOT NULL,
                   cache_write_per_million REAL NOT NULL,
                   source TEXT NOT NULL,
                   updated_at INTEGER NOT NULL,
                   PRIMARY KEY(tool, model)
                 );
                 CREATE TABLE IF NOT EXISTS history_scan_state (
                   tool TEXT PRIMARY KEY NOT NULL,
                   scanned_at INTEGER NOT NULL,
                   source_count INTEGER NOT NULL,
                   failed_count INTEGER NOT NULL,
                   incomplete INTEGER NOT NULL,
                   detail TEXT NOT NULL
                 );
                 PRAGMA user_version = 7;",
            )?;
            tx.commit()?;
        }
        if version < 8 {
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS sync_config (
                   id INTEGER PRIMARY KEY CHECK(id = 1),
                   endpoint TEXT NOT NULL,
                   username TEXT NOT NULL,
                   auth_secret_id TEXT NOT NULL,
                   space_secret_id TEXT NOT NULL,
                   space_id TEXT NOT NULL,
                   epoch INTEGER NOT NULL,
                   enabled INTEGER NOT NULL,
                   last_success INTEGER,
                   last_error TEXT,
                   retry_after INTEGER NOT NULL DEFAULT 0,
                   failure_count INTEGER NOT NULL DEFAULT 0
                 );
                 CREATE TABLE IF NOT EXISTS sync_entity_state (
                   entity_key TEXT PRIMARY KEY NOT NULL,
                   local_digest TEXT NOT NULL,
                   heads_json TEXT NOT NULL,
                   deleted INTEGER NOT NULL DEFAULT 0
                 );
                 CREATE TABLE IF NOT EXISTS sync_outbox (
                   id TEXT PRIMARY KEY NOT NULL,
                   entity_key TEXT NOT NULL,
                   object_json TEXT NOT NULL,
                   created_at INTEGER NOT NULL
                 );
                 CREATE TABLE IF NOT EXISTS sync_seen (
                   id TEXT PRIMARY KEY NOT NULL
                 );
                 PRAGMA user_version = 8;",
            )?;
            tx.commit()?;
        }
        if version < 9 {
            let tx = connection.transaction()?;
            for (table, prefix, id_column) in [
                ("native_profiles", "profile", "id"),
                ("common_configs", "common", "tool"),
                ("projects", "project", "id"),
                ("project_tool_models", "project", "project_id"),
                ("library_items", "library", "id"),
                ("mcp_definitions", "mcp", "id"),
                ("skill_packages", "skill", "id"),
            ] {
                for (event, row) in [("INSERT", "NEW"), ("UPDATE", "NEW"), ("DELETE", "OLD")] {
                    let trigger = format!("CREATE TRIGGER IF NOT EXISTS sync_{table}_{event} AFTER {event} ON {table} BEGIN
                        INSERT INTO sync_outbox (id,entity_key,object_json,created_at)
                        VALUES ('{prefix}:' || {row}.{id_column},'{prefix}:' || {row}.{id_column},hex(randomblob(16)),strftime('%s','now'))
                        ON CONFLICT(id) DO UPDATE SET object_json=excluded.object_json,created_at=excluded.created_at; END;");
                    tx.execute_batch(&trigger)?;
                }
            }
            for (event, row) in [("INSERT", "NEW"), ("UPDATE", "NEW"), ("DELETE", "OLD")] {
                let trigger = format!("CREATE TRIGGER IF NOT EXISTS sync_preferences_{event} AFTER {event} ON app_settings
                    WHEN {row}.key='preferences' BEGIN
                    INSERT INTO sync_outbox (id,entity_key,object_json,created_at)
                    VALUES ('preferences:managed','preferences:managed',hex(randomblob(16)),strftime('%s','now'))
                    ON CONFLICT(id) DO UPDATE SET object_json=excluded.object_json,created_at=excluded.created_at; END;");
                tx.execute_batch(&trigger)?;
            }
            tx.execute_batch("PRAGMA user_version = 9;")?;
            tx.commit()?;
        }
        if version < 10 {
            let tx = connection.transaction()?;
            tx.execute_batch(
                "ALTER TABLE skill_packages ADD COLUMN in_library INTEGER NOT NULL DEFAULT 1;
                 PRAGMA user_version = 10;",
            )?;
            tx.commit()?;
        }
        if version < 11 {
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS rule_placements (
                   rule_id TEXT NOT NULL,
                   tool TEXT NOT NULL,
                   scope_key TEXT NOT NULL,
                   position INTEGER NOT NULL,
                   PRIMARY KEY(rule_id, tool, scope_key),
                   FOREIGN KEY(rule_id) REFERENCES library_items(id) ON DELETE CASCADE
                 );
                 CREATE TABLE IF NOT EXISTS rule_files (
                   tool TEXT NOT NULL,
                   scope_key TEXT NOT NULL,
                   managed_hash TEXT NOT NULL,
                   PRIMARY KEY(tool, scope_key)
                 );
                 PRAGMA user_version = 11;",
            )?;
            tx.commit()?;
        }
        if version < 12 {
            // Usage moves into one row per model call so date ranges and groupings are
            // indexed queries. Existing caches are copied over, then every source is
            // re-read once because older scans stopped at 30k rows / 16 MiB.
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS history_usage (
                   session_id TEXT NOT NULL REFERENCES history_sessions(id) ON DELETE CASCADE,
                   event_id TEXT NOT NULL,
                   tool TEXT NOT NULL,
                   model TEXT,
                   timestamp INTEGER,
                   input INTEGER,
                   output INTEGER,
                   cache_read INTEGER,
                   cache_write INTEGER,
                   input_includes_cache INTEGER NOT NULL,
                   PRIMARY KEY(session_id, event_id)
                 );
                 CREATE INDEX IF NOT EXISTS idx_history_usage_time ON history_usage(timestamp);
                 CREATE INDEX IF NOT EXISTS idx_history_usage_tool_model ON history_usage(tool, model);
                 INSERT OR IGNORE INTO history_usage (session_id,event_id,tool,model,timestamp,input,output,cache_read,cache_write,input_includes_cache)
                   SELECT s.id, json_extract(e.value,'$.id'), s.tool, COALESCE(json_extract(e.value,'$.model'), s.model),
                     json_extract(e.value,'$.timestamp'), json_extract(e.value,'$.input'), json_extract(e.value,'$.output'),
                     json_extract(e.value,'$.cacheRead'), json_extract(e.value,'$.cacheWrite'),
                     COALESCE(json_extract(e.value,'$.inputIncludesCache'), 0)
                   FROM history_sessions s, json_each(s.usage_json) e
                   WHERE json_valid(s.usage_json) AND json_extract(e.value,'$.id') IS NOT NULL
                     AND COALESCE(json_extract(e.value,'$.model'), s.model, '') <> '<synthetic>';
                 UPDATE history_sessions SET source_fingerprint = '';
                 PRAGMA user_version = 12;",
            )?;
            tx.commit()?;
        }
        if version < 13 {
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE INDEX IF NOT EXISTS idx_history_list ON history_sessions
                   (favorite DESC, updated_at DESC, id, tool, native_id, title, cwd, model, project_id, started_at, partial, stale, message_count, usage_count);
                 CREATE INDEX IF NOT EXISTS idx_history_fingerprints ON history_sessions
                   (tool, source_key, source_fingerprint, stale);
                 PRAGMA user_version = 13;",
            )?;
            tx.commit()?;
        }
        if version < 14 {
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE TABLE usage_queries (
                   id TEXT PRIMARY KEY NOT NULL,
                   version INTEGER NOT NULL CHECK(version > 0),
                   generation INTEGER NOT NULL CHECK(generation > 0),
                   data TEXT NOT NULL
                 );
                 CREATE TABLE usage_credential_gc (
                   secret_ref TEXT PRIMARY KEY NOT NULL
                 );
                 PRAGMA user_version = 14;",
            )?;
            tx.commit()?;
        }
        if version < 15 {
            let tx = connection.transaction()?;
            tx.execute_batch("CREATE TABLE usage_cache (query_id TEXT PRIMARY KEY NOT NULL REFERENCES usage_queries(id) ON DELETE CASCADE, generation INTEGER NOT NULL, data TEXT NOT NULL); PRAGMA user_version = 15;")?;
            tx.commit()?;
        }
        if version < 16 {
            let tx = connection.transaction()?;
            tx.execute_batch("CREATE TABLE auth_accounts (id TEXT PRIMARY KEY NOT NULL, tool TEXT NOT NULL, version INTEGER NOT NULL, data TEXT NOT NULL); CREATE INDEX idx_auth_accounts_tool ON auth_accounts(tool); CREATE UNIQUE INDEX idx_auth_accounts_context ON auth_accounts(json_extract(data, '$.context.id')) WHERE json_extract(data, '$.context.id') IS NOT NULL; PRAGMA user_version = 16;")?;
            tx.commit()?;
        }
        if version < 17 {
            let tx = connection.transaction()?;
            tx.execute_batch("ALTER TABLE applied_bindings ADD COLUMN context_id TEXT; PRAGMA user_version = 17;")?;
            tx.commit()?;
        }

        if version < 18 {
            let tx = connection.transaction()?;
            // Legacy aggregates have no proven call count. Reparse unchanged sources
            // on their next scan without dropping favorites or project associations.
            tx.execute_batch(
                "ALTER TABLE history_usage ADD COLUMN request_count INTEGER;
                UPDATE history_sessions SET source_fingerprint = '';
                PRAGMA user_version = 18;",
            )?;
            tx.commit()?;
        }

        if version < 19 {
            let tx = connection.transaction()?;
            // Native profile JSON now carries versioned editing intents. Legacy
            // values normalize at adapter-aware editing/import boundaries only.
            tx.execute_batch("PRAGMA user_version = 19;")?;
            tx.commit()?;
        }

        if version < 20 {
            let tx = connection.transaction()?;
            let columns = {
                let mut statement = tx.prepare("PRAGMA table_info(applied_bindings)")?;
                let rows = statement.query_map([], |row| row.get::<_, String>(1))?;
                rows.collect::<Result<Vec<_>, _>>()?
            };
            for (name, kind) in [
                ("common_version", "INTEGER"),
                ("common_revision", "TEXT"),
                ("applied_profile", "TEXT"),
            ] {
                if !columns.iter().any(|column| column == name) {
                    tx.execute_batch(&format!(
                        "ALTER TABLE applied_bindings ADD COLUMN {name} {kind};"
                    ))?;
                }
            }
            tx.execute_batch("PRAGMA user_version = 20;")?;
            tx.commit()?;
        }

        if version < 21 {
            let tx = connection.transaction()?;
            // Automatic-refresh quota readings stay local: no sync triggers register
            // this table as an entity, and deleting a query drops its samples.
            tx.execute_batch("CREATE TABLE IF NOT EXISTS usage_samples (query_id TEXT NOT NULL REFERENCES usage_queries(id) ON DELETE CASCADE, measured_at INTEGER NOT NULL, payload TEXT NOT NULL); CREATE INDEX IF NOT EXISTS idx_usage_samples_query_time ON usage_samples(query_id, measured_at); PRAGMA user_version = 21;")?;
            tx.commit()?;
        }

        if version < 22 {
            let tx = connection.transaction()?;
            // MCP 列表按最近更新排序；存量行保持 NULL，由名称排序兜底。
            let columns = {
                let mut statement = tx.prepare("PRAGMA table_info(mcp_definitions)")?;
                let rows = statement.query_map([], |row| row.get::<_, String>(1))?;
                rows.collect::<Result<Vec<_>, _>>()?
            };
            if !columns.iter().any(|column| column == "updated_at") {
                tx.execute_batch("ALTER TABLE mcp_definitions ADD COLUMN updated_at INTEGER;")?;
            }
            tx.execute_batch("PRAGMA user_version = 22;")?;
            tx.commit()?;
        }
        if version < 23 {
            let tx = connection.transaction()?;
            // Additive migration: old token-only records retain NULL native usage.
            let columns = {
                let mut statement = tx.prepare("PRAGMA table_info(history_usage)")?;
                let rows = statement.query_map([], |row| row.get::<_, String>(1))?;
                rows.collect::<Result<Vec<_>, _>>()?
            };
            if !columns.iter().any(|column| column == "native_usage_json") {
                tx.execute_batch("ALTER TABLE history_usage ADD COLUMN native_usage_json TEXT;")?;
            }
            tx.execute_batch("PRAGMA user_version = 23;")?;
            tx.commit()?;
        }
        if version < 24 {
            let tx = connection.transaction()?;
            // Child bodies stay out of messages_json. Old rows get an empty list and are not backfilled.
            let columns = {
                let mut statement = tx.prepare("PRAGMA table_info(history_sessions)")?;
                let rows = statement.query_map([], |row| row.get::<_, String>(1))?;
                rows.collect::<Result<Vec<_>, _>>()?
            };
            if !columns.iter().any(|column| column == "children_json") {
                tx.execute_batch("ALTER TABLE history_sessions ADD COLUMN children_json TEXT NOT NULL DEFAULT '[]';")?;
            }
            tx.execute_batch("PRAGMA user_version = 24;")?;
            tx.commit()?;
        }
        if version < 25 {
            let tx = connection.transaction()?;
            // Session/date and model filters use correlated EXISTS clauses. This
            // index keeps those reads on the session key instead of scanning the
            // complete usage table for every history row.
            tx.execute_batch("CREATE INDEX IF NOT EXISTS idx_history_usage_session_time_model ON history_usage(session_id, timestamp, model); PRAGMA user_version = 25;")?;
            tx.commit()?;
        }
        if version < 26 {
            let tx = connection.transaction()?;
            // Remote targets and projects are intentionally separate from local
            // projects. Removing a target removes only its remote project links.
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS remote_targets (
                   id TEXT PRIMARY KEY NOT NULL,
                   name TEXT NOT NULL,
                   host TEXT NOT NULL,
                   port INTEGER NOT NULL,
                   user_name TEXT NOT NULL,
                   ssh_config TEXT,
                   default_path TEXT,
                   enabled INTEGER NOT NULL DEFAULT 1,
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 CREATE UNIQUE INDEX IF NOT EXISTS idx_remote_targets_endpoint
                   ON remote_targets(host, port, user_name);
                 CREATE TABLE IF NOT EXISTS remote_projects (
                   id TEXT PRIMARY KEY NOT NULL,
                   target_id TEXT NOT NULL,
                   name TEXT NOT NULL,
                   path TEXT NOT NULL,
                   preferred_tool TEXT,
                   updated_at INTEGER NOT NULL,
                   FOREIGN KEY(target_id) REFERENCES remote_targets(id) ON DELETE CASCADE
                 );
                 CREATE INDEX IF NOT EXISTS idx_remote_projects_target
                   ON remote_projects(target_id, updated_at DESC);
                 PRAGMA user_version = 26;",
            )?;
            tx.commit()?;
        }
        if version < 27 {
            let tx = connection.transaction()?;
            let mut columns = std::collections::HashSet::new();
            let mut statement = tx.prepare("PRAGMA table_info(remote_targets)")?;
            let rows = statement.query_map([], |row| row.get::<_, String>(1))?;
            for row in rows { columns.insert(row?); }
            drop(statement);
            if !columns.contains("auth_method") { tx.execute("ALTER TABLE remote_targets ADD COLUMN auth_method TEXT NOT NULL DEFAULT 'key'", [])?; }
            if !columns.contains("identity_file") { tx.execute("ALTER TABLE remote_targets ADD COLUMN identity_file TEXT", [])?; }
            tx.execute_batch("PRAGMA user_version = 27;")?;
            tx.commit()?;
        }
        if version < 28 {
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE TABLE remote_session_index (
                   target_id TEXT NOT NULL,
                   remote_session_id TEXT NOT NULL,
                   data TEXT NOT NULL,
                   revision INTEGER NOT NULL DEFAULT 1,
                   PRIMARY KEY(target_id, remote_session_id)
                 );",
            )?;
            let legacy: Option<String> = tx.query_row(
                "SELECT value FROM app_settings WHERE key = 'remote_session_index_v1'",
                [], |row| row.get(0),
            ).optional()?;
            // Keep the legacy value as a recovery source, including malformed rows.
            // Only identical remote identities are deduplicated, never directories.
            if let Some(entries) = legacy.as_deref().and_then(|value| serde_json::from_str::<Vec<serde_json::Value>>(value).ok()) {
                let mut valid = entries.into_iter().filter_map(|value| {
                    serde_json::from_value::<LegacyRemoteSessionIndexEntry>(value).ok()
                }).collect::<Vec<_>>();
                valid.sort_by_key(|entry| entry.last_seen_at);
                for entry in valid {
                    let data = serde_json::to_string(&entry).expect("remote session metadata serializes");
                    tx.execute(
                        "INSERT INTO remote_session_index (target_id, remote_session_id, data)
                         VALUES (?1, ?2, ?3) ON CONFLICT(target_id, remote_session_id)
                         DO UPDATE SET data = excluded.data, revision = remote_session_index.revision + 1",
                        params![entry.target_id, entry.remote_session_id, data],
                    )?;
                }
            }
            tx.execute_batch("PRAGMA user_version = 28;")?;
            tx.commit()?;
        }
        if version < 29 {
            let tx = connection.transaction()?;
            // Keep faults even when the corresponding target is edited/deleted.
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS remote_directory_receipts (
                   id TEXT PRIMARY KEY NOT NULL,
                   data TEXT NOT NULL
                 );
                 PRAGMA user_version = 29;",
            )?;
            tx.commit()?;
        }
        if version < 30 {
            let tx = connection.transaction()?;
            // One row per remote name this application landed in a project's
            // `.cliora/uploads/` — claimed final names and failure leftovers
            // alike — so session-end recovery deletes exactly recorded paths.
            // Rows are session-scoped and intentionally survive restarts and
            // target edits until their session is confirmed ended.
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS remote_session_uploads (
                   target_id TEXT NOT NULL,
                   remote_session_id TEXT NOT NULL,
                   remote_path TEXT NOT NULL,
                   local_name TEXT NOT NULL,
                   created_at INTEGER NOT NULL,
                   PRIMARY KEY(target_id, remote_session_id, remote_path)
                 );
                 PRAGMA user_version = 30;",
            )?;
            tx.commit()?;
        }
        if version < 31 {
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS workbench_baselines (
                   session_key TEXT PRIMARY KEY NOT NULL REFERENCES app_settings(key) ON DELETE CASCADE,
                   data TEXT NOT NULL
                 );
                 PRAGMA user_version = 31;",
            )?;
            tx.commit()?;
        }
        if version < 32 {
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE TABLE workspace_projects (
                   id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
                   manifest_path TEXT, manifest_revision INTEGER, manifest_digest TEXT,
                   manifest_json TEXT, last_error TEXT
                 );
                 CREATE TABLE workspace_repositories (
                   id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL
                 );
                 CREATE TABLE workspace_members (
                   workspace_id TEXT NOT NULL REFERENCES workspace_projects(id) ON DELETE CASCADE,
                   repository_id TEXT NOT NULL REFERENCES workspace_repositories(id),
                   favorite INTEGER NOT NULL DEFAULT 0,
                   PRIMARY KEY(workspace_id, repository_id)
                 );
                 CREATE TABLE workspace_locations (
                   id TEXT PRIMARY KEY NOT NULL,
                   repository_id TEXT NOT NULL REFERENCES workspace_repositories(id),
                   host_id TEXT NOT NULL, path TEXT, native_project_id TEXT, target_id TEXT,
                   kind TEXT NOT NULL DEFAULT 'legacy',
                   UNIQUE(host_id, path)
                 );
                 CREATE TABLE workspace_member_locations (
                   workspace_id TEXT NOT NULL REFERENCES workspace_projects(id) ON DELETE CASCADE,
                   repository_id TEXT NOT NULL REFERENCES workspace_repositories(id),
                   location_id TEXT NOT NULL REFERENCES workspace_locations(id),
                   PRIMARY KEY(workspace_id, repository_id, location_id)
                 );
                 CREATE TABLE workspace_legacy_map (
                   project_id TEXT PRIMARY KEY NOT NULL, workspace_id TEXT NOT NULL,
                   repository_id TEXT NOT NULL
                 );
                 CREATE TABLE workspace_sessions (
                   session_id TEXT PRIMARY KEY NOT NULL, workspace_id TEXT NOT NULL,
                   repository_id TEXT NOT NULL, host_id TEXT NOT NULL, directory TEXT NOT NULL
                 );
                 PRAGMA user_version = 32;",
            )?;
            tx.commit()?;
        }
        if version < 33 {
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE TABLE prompt_metadata (
                   library_id TEXT PRIMARY KEY NOT NULL REFERENCES library_items(id) ON DELETE CASCADE,
                   scope_json TEXT NOT NULL CHECK(json_valid(scope_json)),
                   tags_json TEXT CHECK(tags_json IS NULL OR json_valid(tags_json))
                 );
                 INSERT INTO prompt_metadata(library_id,scope_json,tags_json)
                   SELECT id,CASE WHEN project_id IS NULL THEN json_object('kind','global')
                     ELSE json_object('kind','unresolved','legacyProjectId',project_id) END,NULL
                   FROM library_items WHERE kind='prompt';
                 CREATE TABLE prompt_usage (
                   host_id TEXT NOT NULL, prompt_id TEXT NOT NULL, favorite INTEGER NOT NULL DEFAULT 0,
                   last_used INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(host_id,prompt_id)
                 );
                 CREATE TABLE prompt_batch_items (
                   operation_id TEXT NOT NULL, item_id TEXT NOT NULL, input_digest TEXT NOT NULL,
                   result_json TEXT NOT NULL, PRIMARY KEY(operation_id,item_id)
                 );
                 PRAGMA user_version=33;",
            )?;
            tx.commit()?;
        }
        if version < 34 {
            // Prompt secrets keep only opaque metadata: the value lives behind the
            // native credential boundary keyed by `credential_id`. No sync trigger
            // registers this table, so secret metadata never enters WebDAV or a
            // portable bundle; prompt bodies keep the reference text itself.
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS prompt_secrets (
                   id TEXT PRIMARY KEY NOT NULL,
                   alias TEXT NOT NULL UNIQUE,
                   credential_id TEXT NOT NULL UNIQUE,
                   version INTEGER NOT NULL CHECK(version > 0),
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 PRAGMA user_version = 34;",
            )?;
            tx.commit()?;
        }
        if version < 35 {
            // The secret broker keeps only opaque identifiers, fixed executor
            // definitions and decisions. Values stay in the credential store, and
            // no sync trigger registers these tables, so none of it enters WebDAV,
            // a portable bundle or the remote library.
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS secret_executors (
                   id TEXT PRIMARY KEY NOT NULL,
                   label TEXT NOT NULL UNIQUE,
                   description TEXT NOT NULL DEFAULT '',
                   executable TEXT NOT NULL,
                   args_json TEXT NOT NULL CHECK(json_valid(args_json)),
                   cwd TEXT,
                   channel TEXT NOT NULL CHECK(channel IN ('env','stdin')),
                   env_name TEXT,
                   digest TEXT NOT NULL,
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 CREATE TABLE IF NOT EXISTS secret_installations (
                   id TEXT PRIMARY KEY NOT NULL,
                   label TEXT NOT NULL,
                   kind TEXT NOT NULL CHECK(kind IN ('cli','mcp')),
                   target_id TEXT,
                   revoked INTEGER NOT NULL DEFAULT 0,
                   created_at INTEGER NOT NULL,
                   revoked_at INTEGER
                 );
                 CREATE TABLE IF NOT EXISTS secret_grants (
                   installation_id TEXT NOT NULL REFERENCES secret_installations(id) ON DELETE CASCADE,
                   secret_id TEXT NOT NULL REFERENCES prompt_secrets(id) ON DELETE CASCADE,
                   executor_id TEXT NOT NULL REFERENCES secret_executors(id) ON DELETE CASCADE,
                   created_at INTEGER NOT NULL,
                   PRIMARY KEY(installation_id, secret_id, executor_id)
                 );
                 CREATE TABLE IF NOT EXISTS secret_audit (
                   id INTEGER PRIMARY KEY AUTOINCREMENT,
                   at INTEGER NOT NULL,
                   operation TEXT NOT NULL,
                   decision TEXT NOT NULL,
                   result_code TEXT NOT NULL,
                   secret_id TEXT,
                   installation_id TEXT,
                   executor_id TEXT
                 );
                 CREATE INDEX IF NOT EXISTS secret_audit_time ON secret_audit(at DESC, id DESC);
                 PRAGMA user_version = 35;",
            )?;
            tx.commit()?;
        }
        if version < 36 {
            let tx = connection.transaction()?;
            // Cross-application host identity for host-sync v1. It lives in its own
            // table so linking a host never rewrites a target row or its revision,
            // and a shared id can only point at one local record.
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS remote_host_links (
                   target_id TEXT PRIMARY KEY NOT NULL,
                   shared_host_id TEXT NOT NULL,
                   updated_at INTEGER NOT NULL,
                   FOREIGN KEY(target_id) REFERENCES remote_targets(id) ON DELETE CASCADE
                 );
                 CREATE UNIQUE INDEX IF NOT EXISTS idx_remote_host_links_shared
                   ON remote_host_links(shared_host_id);
                 PRAGMA user_version = 36;",
            )?;
            tx.commit()?;
        }
        if version < 37 {
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS twiglane_remote_review_results (
                   review_id TEXT NOT NULL,
                   session_id TEXT NOT NULL,
                   result_revision INTEGER NOT NULL,
                   target_id TEXT NOT NULL REFERENCES remote_targets(id) ON DELETE CASCADE,
                   outcome TEXT NOT NULL,
                   head_oid TEXT,
                   worktree_state TEXT NOT NULL,
                   PRIMARY KEY (review_id, session_id, result_revision)
                 );
                 PRAGMA user_version = 37;",
            )?;
            tx.commit()?;
        }
        if version < 38 {
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS twiglane_remote_review_sources (
                   position INTEGER PRIMARY KEY,
                   review_id TEXT NOT NULL UNIQUE,
                   session_id TEXT NOT NULL,
                   target_id TEXT NOT NULL REFERENCES remote_targets(id) ON DELETE CASCADE,
                   remote_session_id TEXT NOT NULL,
                   state TEXT NOT NULL
                 );
                 CREATE INDEX IF NOT EXISTS idx_twiglane_remote_review_latest
                   ON twiglane_remote_review_sources(target_id, remote_session_id, position DESC);
                 CREATE INDEX IF NOT EXISTS idx_twiglane_remote_review_session
                   ON twiglane_remote_review_sources(session_id, position DESC);
                 PRAGMA user_version = 38;",
            )?;
            tx.commit()?;
        }
        if version < 39 {
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS secret_direct_reads (
                   secret_id TEXT PRIMARY KEY REFERENCES prompt_secrets(id) ON DELETE CASCADE,
                   installation_id TEXT NOT NULL REFERENCES secret_installations(id) ON DELETE CASCADE
                 );
                 PRAGMA user_version = 39;",
            )?;
            tx.commit()?;
        }
        if version < 40 {
            let tx = connection.transaction()?;
            tx.execute_batch("ALTER TABLE history_usage ADD COLUMN native_cost_usd REAL CHECK (native_cost_usd >= 0);
                              PRAGMA user_version = 40;")?;
            tx.commit()?;
        }
        if version < 41 {
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS acp_launch_presets (
                   id TEXT PRIMARY KEY NOT NULL,
                   name TEXT NOT NULL,
                   protocol TEXT NOT NULL CHECK(protocol IN ('v1', 'auto')),
                   data_json TEXT NOT NULL CHECK(json_valid(data_json)),
                   updated_at INTEGER NOT NULL
                 );
                 CREATE INDEX IF NOT EXISTS idx_acp_launch_presets_updated
                   ON acp_launch_presets(updated_at DESC, name ASC, id ASC);",
            )?;
            for (event, row) in [("INSERT", "NEW"), ("UPDATE", "NEW"), ("DELETE", "OLD")] {
                let trigger = format!(
                    "CREATE TRIGGER IF NOT EXISTS sync_acp_launch_presets_{event} AFTER {event} ON acp_launch_presets BEGIN
                       INSERT INTO sync_outbox (id,entity_key,object_json,created_at)
                       VALUES ('acp_preset:' || {row}.id,'acp_preset:' || {row}.id,hex(randomblob(16)),strftime('%s','now'))
                       ON CONFLICT(id) DO UPDATE SET object_json=excluded.object_json,created_at=excluded.created_at;
                     END;"
                );
                tx.execute_batch(&trigger)?;
            }
            tx.execute_batch("PRAGMA user_version = 41;")?;
            tx.commit()?;
        }
        if version < 42 {
            // "Always allow" rules for an agent's permission requests (ADR-9).
            // Local only: nothing queues them for sync, so they never leave this machine.
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS acp_permission_rules (
                   id TEXT PRIMARY KEY NOT NULL,
                   project_key TEXT NOT NULL,
                   tool_id TEXT NOT NULL,
                   tool_kind TEXT NOT NULL,
                   command_prefix TEXT,
                   label TEXT NOT NULL,
                   created_at INTEGER NOT NULL
                 );
                 CREATE INDEX IF NOT EXISTS idx_acp_permission_rules_scope
                   ON acp_permission_rules(project_key, tool_id, tool_kind);
                 PRAGMA user_version = 42;",
            )?;
            tx.commit()?;
        }
        if version < 43 {
            // Mobile remote control configuration, paired devices, offline notification channels,
            // and bounded audit trail (ADR-6). Strictly local-only: no sync_outbox triggers so
            // device keys, relay settings, notification channels, and audit records never enter sync.
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS remote_mobile_config (
                   singleton INTEGER PRIMARY KEY NOT NULL CHECK(singleton = 1),
                   enabled INTEGER NOT NULL DEFAULT 0,
                   bind_port INTEGER NOT NULL DEFAULT 37219,
                   keep_awake INTEGER NOT NULL DEFAULT 0,
                   allow_persistent_rules INTEGER NOT NULL DEFAULT 0,
                   host_name TEXT NOT NULL DEFAULT '',
                   host_id TEXT NOT NULL DEFAULT '',
                   host_pubkey_b64 TEXT NOT NULL DEFAULT '',
                   tunnel_url TEXT NOT NULL DEFAULT '',
                   relay_url TEXT NOT NULL DEFAULT '',
                   relay_room_id TEXT NOT NULL DEFAULT '',
                   relay_token_credential_id TEXT NOT NULL DEFAULT '',
                   notify_always_external INTEGER NOT NULL DEFAULT 0,
                   updated_at INTEGER NOT NULL DEFAULT 0
                 );
                 CREATE TABLE IF NOT EXISTS remote_mobile_devices (
                   device_id TEXT PRIMARY KEY NOT NULL,
                   name TEXT NOT NULL,
                   platform TEXT NOT NULL,
                   pubkey_b64 TEXT NOT NULL,
                   permission_level TEXT NOT NULL CHECK(permission_level IN ('readonly', 'control')),
                   created_at INTEGER NOT NULL,
                   last_seen_at INTEGER NOT NULL,
                   last_transport TEXT,
                   revoked_at INTEGER
                 );
                 CREATE INDEX IF NOT EXISTS idx_remote_mobile_devices_active
                   ON remote_mobile_devices(revoked_at, last_seen_at DESC);
                 CREATE TABLE IF NOT EXISTS remote_notify_channels (
                   channel_id TEXT PRIMARY KEY NOT NULL,
                   kind TEXT NOT NULL CHECK(kind IN ('webhook', 'ntfy', 'bark')),
                   name TEXT NOT NULL,
                   endpoint_url TEXT NOT NULL,
                   credential_id TEXT,
                   enabled INTEGER NOT NULL DEFAULT 1,
                   events_json TEXT NOT NULL CHECK(json_valid(events_json)),
                   last_status TEXT,
                   last_error TEXT,
                   last_sent_at INTEGER,
                   created_at INTEGER NOT NULL
                 );
                 CREATE TABLE IF NOT EXISTS remote_mobile_audit (
                   id TEXT PRIMARY KEY NOT NULL,
                   timestamp INTEGER NOT NULL,
                   event_kind TEXT NOT NULL,
                   outcome TEXT NOT NULL,
                   device_id TEXT,
                   device_name TEXT,
                   transport TEXT,
                   action TEXT,
                   session_id TEXT,
                   reason_code TEXT
                 );
                 CREATE INDEX IF NOT EXISTS idx_remote_mobile_audit_ts
                   ON remote_mobile_audit(timestamp DESC, id DESC);
                 PRAGMA user_version = 43;",
            )?;
            tx.commit()?;
        }
        if version < 44 {
            // Local-only persisted ACP turn checkpoints (R3). Strictly local-only:
            // Git tree OIDs and local repository paths must never enter sync_outbox.
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS acp_turn_checkpoints (
                   id INTEGER PRIMARY KEY AUTOINCREMENT,
                   session_id TEXT NOT NULL,
                   native_session_id TEXT,
                   directory TEXT NOT NULL,
                   turn_id TEXT NOT NULL,
                   prompt_preview TEXT NOT NULL DEFAULT '',
                   before_tree_oid TEXT NOT NULL,
                   after_tree_oid TEXT,
                   changed_paths_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(changed_paths_json)),
                   external_before_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(external_before_json)),
                   created_at INTEGER NOT NULL
                 );
                 CREATE UNIQUE INDEX IF NOT EXISTS idx_acp_turn_checkpoints_session_turn
                   ON acp_turn_checkpoints(session_id, turn_id);
                 CREATE INDEX IF NOT EXISTS idx_acp_turn_checkpoints_native_dir
                   ON acp_turn_checkpoints(native_session_id, directory, created_at ASC, id ASC);
                 CREATE INDEX IF NOT EXISTS idx_acp_turn_checkpoints_dir
                   ON acp_turn_checkpoints(directory, created_at DESC, id DESC);
                 PRAGMA user_version = 44;",
            )?;
            tx.commit()?;
        }
        if version < 45 {
            // Library environment variable groups (R3). Plain values live in SQLite
            // while secret-flagged entries store only opaque credentialRef IDs; actual
            // secret values live strictly in CredentialStore.
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS env_groups (
                   id TEXT PRIMARY KEY NOT NULL,
                   name TEXT NOT NULL,
                   description TEXT NOT NULL DEFAULT '',
                   scope_json TEXT NOT NULL CHECK(json_valid(scope_json)),
                   tags_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(tags_json)),
                   entries_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(entries_json)),
                   version INTEGER NOT NULL DEFAULT 1,
                   updated_at INTEGER NOT NULL
                 );
                 CREATE INDEX IF NOT EXISTS idx_env_groups_updated
                   ON env_groups(updated_at DESC, name COLLATE NOCASE, id);
                 CREATE TABLE IF NOT EXISTS env_group_usage (
                   host_id TEXT NOT NULL,
                   group_id TEXT NOT NULL,
                   favorite INTEGER NOT NULL DEFAULT 0,
                   last_used INTEGER NOT NULL DEFAULT 0,
                   PRIMARY KEY(host_id, group_id)
                 );",
            )?;
            for (event, row) in [("INSERT", "NEW"), ("UPDATE", "NEW"), ("DELETE", "OLD")] {
                let trigger = format!(
                    "CREATE TRIGGER IF NOT EXISTS sync_env_groups_{event} AFTER {event} ON env_groups BEGIN
                       INSERT INTO sync_outbox (id,entity_key,object_json,created_at)
                       VALUES ('env_group:' || {row}.id,'env_group:' || {row}.id,hex(randomblob(16)),strftime('%s','now'))
                       ON CONFLICT(id) DO UPDATE SET object_json=excluded.object_json,created_at=excluded.created_at;
                     END;"
                );
                tx.execute_batch(&trigger)?;
            }
            tx.execute_batch("PRAGMA user_version = 45;")?;
            tx.commit()?;
        }
        if version < 46 {
            // Allow environment variable groups to be marked as default-attached for new sessions.
            let tx = connection.transaction()?;
            let has_column: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM pragma_table_info('env_groups') WHERE name = 'auto_attach')",
                    [],
                    |row| row.get(0),
                )?;
            if !has_column {
                tx.execute_batch(
                    "ALTER TABLE env_groups ADD COLUMN auto_attach INTEGER NOT NULL DEFAULT 0;",
                )?;
            }
            tx.execute_batch("PRAGMA user_version = 46;")?;
            tx.commit()?;
        }
        if version < 47 {
            // Strictly local-only v47 evolution: Agent Team state machine tables,
            // workbench compare/session metadata, FTS5 full-text index for local
            // history sessions, and additive upstream tracking columns on
            // skill_packages. No sync_outbox triggers are attached to any new table.
            let tx = connection.transaction()?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS agent_teams (
                   id TEXT PRIMARY KEY NOT NULL,
                   name TEXT NOT NULL,
                   goal TEXT NOT NULL DEFAULT '',
                   status TEXT NOT NULL DEFAULT 'active'
                     CHECK(status IN ('active', 'paused', 'waiting_human', 'completed', 'failed', 'disbanded')),
                   project_id TEXT,
                   workspace_dir TEXT NOT NULL DEFAULT '',
                   max_concurrency INTEGER NOT NULL DEFAULT 4 CHECK(max_concurrency >= 1),
                   max_auto_rounds INTEGER NOT NULL DEFAULT 6 CHECK(max_auto_rounds >= 1),
                   max_gate_retries INTEGER NOT NULL DEFAULT 2 CHECK(max_gate_retries >= 0),
                   cost_budget_usd REAL CHECK(cost_budget_usd IS NULL OR cost_budget_usd >= 0),
                   auto_wake_count INTEGER NOT NULL DEFAULT 0,
                   mailbox_count INTEGER NOT NULL DEFAULT 0,
                   retry_count INTEGER NOT NULL DEFAULT 0,
                   estimated_cost_usd REAL NOT NULL DEFAULT 0.0,
                   pause_reason TEXT,
                   config_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(config_json)),
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 CREATE INDEX IF NOT EXISTS idx_agent_teams_status_updated
                   ON agent_teams(status, updated_at DESC);

                 CREATE TABLE IF NOT EXISTS agent_team_members (
                   id TEXT PRIMARY KEY NOT NULL,
                   team_id TEXT NOT NULL REFERENCES agent_teams(id) ON DELETE CASCADE,
                   name TEXT NOT NULL,
                   role TEXT NOT NULL DEFAULT 'worker',
                   role_prompt TEXT NOT NULL DEFAULT '',
                   is_lead INTEGER NOT NULL DEFAULT 0,
                   tool_id TEXT NOT NULL,
                   launch_mode TEXT NOT NULL DEFAULT 'acp'
                     CHECK(launch_mode IN ('acp', 'terminal')),
                   model TEXT,
                   permission_profile TEXT NOT NULL DEFAULT 'manual',
                   session_id TEXT,
                   worktree_path TEXT,
                   shared_directory INTEGER NOT NULL DEFAULT 0,
                   status TEXT NOT NULL DEFAULT 'idle'
                     CHECK(status IN ('idle', 'busy', 'waiting_approval', 'paused', 'stopped', 'failed')),
                   transport_mode TEXT NOT NULL DEFAULT 'mcp'
                     CHECK(transport_mode IN ('mcp', 'cli_fallback')),
                   auto_wake_count INTEGER NOT NULL DEFAULT 0,
                   tokens_used INTEGER NOT NULL DEFAULT 0,
                   estimated_cost_usd REAL NOT NULL DEFAULT 0.0,
                   last_active_at INTEGER,
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 CREATE INDEX IF NOT EXISTS idx_agent_team_members_team
                   ON agent_team_members(team_id, is_lead DESC, created_at ASC);
                 CREATE INDEX IF NOT EXISTS idx_agent_team_members_session
                   ON agent_team_members(session_id) WHERE session_id IS NOT NULL;

                 CREATE TABLE IF NOT EXISTS agent_team_tasks (
                   id TEXT PRIMARY KEY NOT NULL,
                   team_id TEXT NOT NULL REFERENCES agent_teams(id) ON DELETE CASCADE,
                   title TEXT NOT NULL,
                   goal TEXT NOT NULL DEFAULT '',
                   status TEXT NOT NULL DEFAULT 'pending'
                     CHECK(status IN (
                       'pending', 'blocked', 'ready', 'in_progress', 'verifying',
                       'waiting_human', 'paused', 'completed', 'failed', 'cancelled'
                     )),
                   priority INTEGER NOT NULL DEFAULT 0,
                   assigned_member_id TEXT REFERENCES agent_team_members(id) ON DELETE SET NULL,
                   claimed_by_member_id TEXT REFERENCES agent_team_members(id) ON DELETE SET NULL,
                   owned_paths_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(owned_paths_json)),
                   acceptance_criteria_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(acceptance_criteria_json)),
                   verification_gate_json TEXT CHECK(verification_gate_json IS NULL OR json_valid(verification_gate_json)),
                   upstream_summary TEXT NOT NULL DEFAULT '',
                   result_summary TEXT NOT NULL DEFAULT '',
                   last_gate_diagnostic TEXT,
                   status_reason TEXT,
                   auto_rounds INTEGER NOT NULL DEFAULT 0,
                   gate_retries INTEGER NOT NULL DEFAULT 0,
                   max_retries INTEGER NOT NULL DEFAULT 2,
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL,
                   started_at INTEGER,
                   completed_at INTEGER
                 );
                 CREATE INDEX IF NOT EXISTS idx_agent_team_tasks_team_status
                   ON agent_team_tasks(team_id, status, priority DESC, created_at ASC);

                 CREATE TABLE IF NOT EXISTS agent_team_task_deps (
                   team_id TEXT NOT NULL REFERENCES agent_teams(id) ON DELETE CASCADE,
                   task_id TEXT NOT NULL REFERENCES agent_team_tasks(id) ON DELETE CASCADE,
                   depends_on_task_id TEXT NOT NULL REFERENCES agent_team_tasks(id) ON DELETE CASCADE,
                   PRIMARY KEY(task_id, depends_on_task_id),
                   CHECK(task_id <> depends_on_task_id)
                 );
                 CREATE INDEX IF NOT EXISTS idx_agent_team_task_deps_upstream
                   ON agent_team_task_deps(depends_on_task_id);
                 CREATE INDEX IF NOT EXISTS idx_agent_team_task_deps_team
                   ON agent_team_task_deps(team_id);

                 CREATE TABLE IF NOT EXISTS agent_team_mailbox (
                   id TEXT PRIMARY KEY NOT NULL,
                   team_id TEXT NOT NULL REFERENCES agent_teams(id) ON DELETE CASCADE,
                   from_member_id TEXT REFERENCES agent_team_members(id) ON DELETE SET NULL,
                   to_member_id TEXT REFERENCES agent_team_members(id) ON DELETE SET NULL,
                   task_id TEXT REFERENCES agent_team_tasks(id) ON DELETE SET NULL,
                   kind TEXT NOT NULL DEFAULT 'direct'
                     CHECK(kind IN ('direct', 'broadcast', 'system', 'gate_feedback', 'handoff')),
                   subject TEXT NOT NULL DEFAULT '',
                   body TEXT NOT NULL CHECK(length(CAST(body AS BLOB)) <= 8192),
                   delivery_state TEXT NOT NULL DEFAULT 'pending'
                     CHECK(delivery_state IN ('pending', 'delivered', 'deferred', 'read')),
                   read_at INTEGER,
                   created_at INTEGER NOT NULL
                 );
                 CREATE INDEX IF NOT EXISTS idx_agent_team_mailbox_team_time
                   ON agent_team_mailbox(team_id, created_at ASC, id ASC);
                 CREATE INDEX IF NOT EXISTS idx_agent_team_mailbox_recipient
                   ON agent_team_mailbox(team_id, to_member_id, delivery_state, created_at ASC);

                 CREATE TABLE IF NOT EXISTS agent_team_leases (
                   id TEXT PRIMARY KEY NOT NULL,
                   team_id TEXT NOT NULL REFERENCES agent_teams(id) ON DELETE CASCADE,
                   task_id TEXT NOT NULL REFERENCES agent_team_tasks(id) ON DELETE CASCADE,
                   member_id TEXT NOT NULL REFERENCES agent_team_members(id) ON DELETE CASCADE,
                   worktree_root TEXT NOT NULL,
                   path_pattern TEXT NOT NULL,
                   access_mode TEXT NOT NULL DEFAULT 'write'
                     CHECK(access_mode IN ('read', 'write')),
                   active INTEGER NOT NULL DEFAULT 1,
                   acquired_at INTEGER NOT NULL,
                   released_at INTEGER
                 );
                 CREATE INDEX IF NOT EXISTS idx_agent_team_leases_active
                   ON agent_team_leases(team_id, worktree_root, active);
                 CREATE INDEX IF NOT EXISTS idx_agent_team_leases_task
                   ON agent_team_leases(task_id, active);

                 CREATE TABLE IF NOT EXISTS workbench_compare_groups (
                   id TEXT PRIMARY KEY NOT NULL,
                   title TEXT NOT NULL DEFAULT '',
                   repository_root TEXT NOT NULL DEFAULT '',
                   adopted_candidate_id TEXT,
                   data_json TEXT NOT NULL CHECK(json_valid(data_json)),
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 CREATE INDEX IF NOT EXISTS idx_workbench_compare_groups_updated
                   ON workbench_compare_groups(updated_at DESC, created_at DESC, id);

                 CREATE TABLE IF NOT EXISTS workbench_session_meta (
                   session_id TEXT PRIMARY KEY NOT NULL,
                   starred INTEGER NOT NULL DEFAULT 0,
                   pinned INTEGER NOT NULL DEFAULT 0,
                   sort_order INTEGER,
                   archived INTEGER NOT NULL DEFAULT 0,
                   custom_name TEXT,
                   parent_session_id TEXT,
                   fork_anchor_id TEXT,
                   handoff_source_id TEXT,
                   meta_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(meta_json)),
                   updated_at INTEGER NOT NULL DEFAULT 0
                 );
                 CREATE INDEX IF NOT EXISTS idx_workbench_session_meta_parent
                   ON workbench_session_meta(parent_session_id) WHERE parent_session_id IS NOT NULL;
                 CREATE INDEX IF NOT EXISTS idx_workbench_session_meta_handoff
                   ON workbench_session_meta(handoff_source_id) WHERE handoff_source_id IS NOT NULL;
                 CREATE INDEX IF NOT EXISTS idx_workbench_session_meta_org
                   ON workbench_session_meta(archived, pinned DESC, sort_order ASC, updated_at DESC);

                 CREATE VIRTUAL TABLE IF NOT EXISTS history_sessions_fts USING fts5(
                   session_id UNINDEXED,
                   title,
                   body,
                   tools,
                   file_paths,
                   tokenize = 'unicode61'
                 );",
            )?;
            let existing_skill_cols = {
                let mut statement = tx.prepare("PRAGMA table_info(skill_packages)")?;
                let rows = statement.query_map([], |row| row.get::<_, String>(1))?;
                rows.collect::<Result<std::collections::HashSet<_>, _>>()?
            };
            for (name, definition) in [
                ("source_kind", "TEXT NOT NULL DEFAULT 'local'"),
                ("upstream_repo", "TEXT"),
                ("upstream_ref", "TEXT"),
                ("upstream_subpath", "TEXT"),
                ("upstream_etag", "TEXT"),
                ("last_checked_at", "INTEGER"),
            ] {
                if !existing_skill_cols.contains(name) {
                    tx.execute_batch(&format!(
                        "ALTER TABLE skill_packages ADD COLUMN {name} {definition};"
                    ))?;
                }
            }
            // Existing databases upgrading from v1..v46 without a saved preferences row
            // should still treat onboarding as completed so existing users are not
            // interrupted. Because key != 'preferences', this never queues sync_outbox.
            if version > 0 {
                tx.execute(
                    "INSERT OR IGNORE INTO app_settings (key, value)
                     VALUES ('onboarding_upgraded_from_legacy', '1')",
                    [],
                )?;
            }
            tx.execute_batch("PRAGMA user_version = 47;")?;
            tx.commit()?;
        }
        if version < 48 {
            // A broadcast has one immutable payload but an independent delivery
            // and read state for each recipient. Never queue these local rows for sync.
            let tx = connection.transaction()?;
            // Only the derived index changes. Rebuilding full transcripts here
            // would block startup, so queue IDs in browse order and populate the
            // sanitized columns in cancellable batches in the records service.
            // A new ticket invalidates an older batch even if a rowid is reused.
            tx.execute_batch(
                "DROP TABLE IF EXISTS history_sessions_fts;
                 CREATE VIRTUAL TABLE history_sessions_fts USING fts5(
                   session_id UNINDEXED, title, body, tools, file_paths, native_id, cjk,
                   tokenize = 'unicode61'
                 );
                 CREATE TABLE history_fts_pending (
                   ticket INTEGER PRIMARY KEY AUTOINCREMENT,
                   session_id TEXT NOT NULL UNIQUE REFERENCES history_sessions(id) ON DELETE CASCADE
                 );
                 INSERT INTO history_fts_pending(session_id)
                   SELECT id FROM history_sessions INDEXED BY idx_history_list
                   ORDER BY favorite DESC, updated_at DESC, id;
                 CREATE TRIGGER history_fts_enqueue_insert AFTER INSERT ON history_sessions BEGIN
                   INSERT INTO history_fts_pending(session_id) VALUES(NEW.id);
                 END;
                 CREATE TRIGGER history_fts_enqueue_update
                   AFTER UPDATE OF messages_json, title, tool, cwd, native_id ON history_sessions BEGIN
                   DELETE FROM history_fts_pending WHERE session_id = OLD.id;
                   INSERT INTO history_fts_pending(session_id) VALUES(NEW.id);
                 END;",
            )?;
            // Snapshot the actual worktree of an attempt. A later member
            // relaunch must not move the product of a completed task.
            tx.execute_batch(
                "ALTER TABLE agent_team_members ADD COLUMN wake_prompt_bytes INTEGER NOT NULL DEFAULT 0;
                 ALTER TABLE agent_team_members ADD COLUMN mailbox_wakes INTEGER NOT NULL DEFAULT 0;
                 ALTER TABLE agent_team_members ADD COLUMN mailbox_deliveries INTEGER NOT NULL DEFAULT 0;
                 ALTER TABLE agent_team_members ADD COLUMN messages_sent INTEGER NOT NULL DEFAULT 0;
                 ALTER TABLE agent_team_members ADD COLUMN gate_failures INTEGER NOT NULL DEFAULT 0;
                 ALTER TABLE agent_team_members ADD COLUMN reported_input_tokens INTEGER;
                 ALTER TABLE agent_team_members ADD COLUMN reported_output_tokens INTEGER;
                 ALTER TABLE agent_team_members ADD COLUMN reported_turns INTEGER NOT NULL DEFAULT 0;
                 CREATE INDEX IF NOT EXISTS idx_agent_team_mailbox_sender
                   ON agent_team_mailbox(from_member_id) WHERE from_member_id IS NOT NULL;
                 UPDATE agent_team_members SET messages_sent = (
                     SELECT count(*) FROM agent_team_mailbox WHERE from_member_id = agent_team_members.id
                 );
                 ALTER TABLE agent_team_tasks ADD COLUMN execution_root TEXT;
                 UPDATE agent_team_tasks SET execution_root = (
                     SELECT worktree_root FROM agent_team_leases
                     WHERE task_id = agent_team_tasks.id ORDER BY acquired_at DESC LIMIT 1
                 ) WHERE started_at IS NOT NULL;",
            )?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS agent_team_requests (
                   member_id TEXT NOT NULL REFERENCES agent_team_members(id) ON DELETE CASCADE,
                   request_hash BLOB NOT NULL,
                   payload_hash BLOB NOT NULL,
                   result_ids TEXT NOT NULL,
                   PRIMARY KEY(member_id, request_hash)
                 ) WITHOUT ROWID;
                 CREATE TABLE IF NOT EXISTS agent_team_mailbox_receipts (
                   message_id TEXT NOT NULL REFERENCES agent_team_mailbox(id) ON DELETE CASCADE,
                   member_id TEXT NOT NULL REFERENCES agent_team_members(id) ON DELETE CASCADE,
                   state TEXT NOT NULL CHECK(state IN ('pending', 'waking', 'deferred', 'delivered', 'superseded', 'inbox_only')),
                   read_at INTEGER,
                   PRIMARY KEY(message_id, member_id)
                 );
                 CREATE INDEX IF NOT EXISTS idx_agent_team_receipts_member
                   ON agent_team_mailbox_receipts(member_id, read_at, state);
                 CREATE INDEX IF NOT EXISTS idx_agent_team_receipts_recent
                   ON agent_team_mailbox_receipts(member_id) WHERE state != 'superseded';
                 CREATE INDEX IF NOT EXISTS idx_agent_team_receipts_unread
                   ON agent_team_mailbox_receipts(member_id) WHERE read_at IS NULL AND state != 'superseded';
                 CREATE INDEX IF NOT EXISTS idx_agent_team_receipts_waking
                   ON agent_team_mailbox_receipts(member_id, message_id) WHERE state = 'waking';
                 CREATE TABLE IF NOT EXISTS agent_team_wake_reservations (
                   member_id TEXT PRIMARY KEY NOT NULL REFERENCES agent_team_members(id) ON DELETE CASCADE,
                   team_id TEXT NOT NULL REFERENCES agent_teams(id) ON DELETE CASCADE,
                   task_id TEXT REFERENCES agent_team_tasks(id) ON DELETE CASCADE
                 );
                 CREATE INDEX IF NOT EXISTS idx_agent_team_reserved_wakes
                   ON agent_team_wake_reservations(team_id, task_id);
                 CREATE INDEX IF NOT EXISTS idx_agent_team_live_leases
                   ON agent_team_leases(team_id, acquired_at, id) WHERE active = 1;
                 CREATE INDEX IF NOT EXISTS idx_agent_team_mailbox_task
                   ON agent_team_mailbox(task_id) WHERE task_id IS NOT NULL;
                 CREATE INDEX IF NOT EXISTS idx_agent_team_kickoff
                   ON agent_team_mailbox(team_id) WHERE kind = 'handoff' AND task_id IS NULL;
                 CREATE INDEX IF NOT EXISTS idx_agent_team_ready
                   ON agent_team_tasks(team_id, priority DESC, created_at, id)
                   WHERE status = 'ready' AND claimed_by_member_id IS NULL;
                 INSERT OR IGNORE INTO agent_team_mailbox_receipts(message_id, member_id, state, read_at)
                 SELECT b.id, m.id,
                        CASE WHEN b.delivery_state IN ('delivered', 'read') THEN 'delivered' ELSE 'deferred' END,
                        b.read_at
                 FROM agent_team_mailbox b
                 JOIN agent_team_members m ON b.team_id = m.team_id
                 WHERE b.to_member_id = m.id
                    OR (b.to_member_id IS NULL AND b.kind = 'broadcast'
                        AND m.id IS NOT b.from_member_id AND m.created_at <= b.created_at)
                 ORDER BY b.created_at, b.rowid;
                 PRAGMA user_version = 48;",
            )?;
            tx.commit()?;
        }
        if version < 49 {
            // Strictly local-only v49 evolution: Agent Team restart-recovery anchors
            // on agent_team_members and skip-bypass flag on agent_team_tasks.
            // Zero sync_outbox triggers are attached to any agent_team* table.
            let tx = connection.transaction()?;
            let existing_member_cols = {
                let mut statement = tx.prepare("PRAGMA table_info(agent_team_members)")?;
                let rows = statement.query_map([], |row| row.get::<_, String>(1))?;
                rows.collect::<Result<std::collections::HashSet<_>, _>>()?
            };
            for (name, definition) in [
                ("native_session_id", "TEXT"),
                ("last_session_id", "TEXT"),
                ("resume_account_id", "TEXT"),
                ("resume_context_id", "TEXT"),
                ("resume_protocol", "TEXT"),
                ("cost_watermark_usd", "REAL NOT NULL DEFAULT 0.0"),
            ] {
                if !existing_member_cols.contains(name) {
                    tx.execute_batch(&format!(
                        "ALTER TABLE agent_team_members ADD COLUMN {name} {definition};"
                    ))?;
                }
            }
            let existing_task_cols = {
                let mut statement = tx.prepare("PRAGMA table_info(agent_team_tasks)")?;
                let rows = statement.query_map([], |row| row.get::<_, String>(1))?;
                rows.collect::<Result<std::collections::HashSet<_>, _>>()?
            };
            if !existing_task_cols.contains("skip_unblocks_downstream") {
                tx.execute_batch(
                    "ALTER TABLE agent_team_tasks ADD COLUMN skip_unblocks_downstream INTEGER NOT NULL DEFAULT 0;",
                )?;
            }
            tx.execute_batch("PRAGMA user_version = 49;")?;
            tx.commit()?;
        }
        let now = timestamp_secs();
        prune_secret_audit(&connection, now)?;
        prune_mobile_remote_audit(&connection, i64::try_from(now).unwrap_or(0))?;
        Ok(Self {
            connection: Mutex::new(connection),
            waiting: AtomicUsize::new(0),
            read_path: (path != Path::new(":memory:") && !path.as_os_str().is_empty())
                .then(|| path.to_owned()),
        })
    }

    pub fn path(&self) -> Option<&Path> {
        self.read_path.as_deref()
    }

    /// An independent WAL snapshot lets history reports and session browsing
    /// run while the scanner commits batches on the shared writer connection.
    pub fn with_read_connection<T>(
        &self,
        action: impl FnOnce(&Connection) -> Result<T, String>,
    ) -> Result<T, String> {
        let Some(path) = &self.read_path else {
            return self.with_connection(|conn| action(conn));
        };
        let mut conn =
            Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
                .map_err(|error| error.to_string())?;
        let snapshot = conn.transaction().map_err(|error| error.to_string())?;
        action(&snapshot)
    }

    pub fn with_connection<T>(
        &self,
        action: impl FnOnce(&mut Connection) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut connection = self.writer()?;
        action(&mut connection)
    }

    fn writer(&self) -> Result<MutexGuard<'_, Connection>, String> {
        match self.connection.try_lock() {
            Ok(connection) => return Ok(connection),
            Err(TryLockError::Poisoned(_)) => return Err("数据库暂时不可用".into()),
            Err(TryLockError::WouldBlock) => {}
        }
        self.waiting.fetch_add(1, Ordering::SeqCst);
        let connection = self.connection.lock();
        self.waiting.fetch_sub(1, Ordering::SeqCst);
        connection.map_err(|_| "数据库暂时不可用".into())
    }

    /// The writer connection for one slice of long background work. A mutex is not fair: a
    /// thread that unlocks and locks again at once usually wins over the threads it woke, so
    /// this waits until they had their turn. The action should end after about `WRITE_SLICE`.
    pub fn with_background_connection<T>(
        &self,
        action: impl FnOnce(&mut Connection) -> Result<T, String>,
    ) -> Result<T, String> {
        let limit = Instant::now() + YIELD_LIMIT;
        while self.waiting.load(Ordering::SeqCst) > 0 && Instant::now() < limit {
            std::thread::sleep(Duration::from_millis(1));
        }
        self.with_connection(action)
    }

    /// Reads committed settings without waiting for a writer.
    pub fn preferences(&self) -> Result<Preferences, String> {
        self.with_read_connection(Self::read_preferences)
    }

    fn read_preferences(conn: &Connection) -> Result<Preferences, String> {
        let value: Option<String> = conn
            .query_row(
                "SELECT value FROM app_settings WHERE key = 'preferences'",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|_| "无法读取本机设置")?;
        match value {
            Some(json) => {
                let preferences: Preferences =
                    serde_json::from_str(&json).map_err(|_| "本机设置格式无法识别")?;
                if preferences.schema_version != 1 {
                    return Err("本机设置版本暂不支持".to_string());
                }
                Ok(preferences)
            }
            None => {
                let mut preferences = Preferences::default();
                let upgraded_legacy: bool = conn
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM app_settings WHERE key = 'onboarding_upgraded_from_legacy')",
                        [],
                        |row| row.get(0),
                    )
                    .unwrap_or(false);
                if upgraded_legacy {
                    preferences.onboarding_completed = true;
                }
                Ok(preferences)
            }
        }
    }

    pub fn update_preferences(
        &self,
        update: impl FnOnce(&mut Preferences),
    ) -> Result<Preferences, String> {
        self.change_preferences(
            |_, preferences| {
                update(preferences);
                Ok(())
            },
            |()| Ok(()),
        )
        .map(|(preferences, ())| preferences)
    }

    /// Save settings together with the rows that depend on them. `before_commit` runs once
    /// everything is written. An error from either step leaves the database unchanged.
    pub fn change_preferences<T>(
        &self,
        change: impl FnOnce(&Connection, &mut Preferences) -> Result<T, String>,
        before_commit: impl FnOnce(&T) -> Result<(), String>,
    ) -> Result<(Preferences, T), String> {
        let mut conn = self.writer()?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| "无法保存本机设置")?;
        let mut preferences = Self::read_preferences(&tx)?;
        let outcome = change(&tx, &mut preferences)?;
        let json = serde_json::to_string(&preferences).map_err(|_| "无法整理设置")?;
        tx.execute(
            "INSERT INTO app_settings (key, value) VALUES ('preferences', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![json],
        )
        .map_err(|_| "无法保存本机设置")?;
        before_commit(&outcome)?;
        tx.commit().map_err(|_| "无法完成本机设置保存")?;
        Ok((preferences, outcome))
    }

    /// Read the opt-in on the caller's connection, so a team write checks it inside its own
    /// transaction. Settings that cannot be read count as an error, never as permission.
    pub fn agent_teams_enabled(conn: &Connection) -> Result<bool, String> {
        conn.prepare_cached(
            "SELECT COALESCE(json_extract(value, '$.agent_teams_enabled'), 0)
             FROM app_settings WHERE key = 'preferences'",
        )
        .and_then(|mut stmt| stmt.query_row([], |row| row.get(0)).optional())
        .map(|enabled| enabled.unwrap_or(false))
        .map_err(|_| "无法读取本机设置".into())
    }

    pub fn agent_teams_auto_resume(conn: &Connection) -> Result<bool, String> {
        conn.prepare_cached(
            "SELECT COALESCE(json_extract(value, '$.agent_teams_auto_resume'), 0)
             FROM app_settings WHERE key = 'preferences'",
        )
        .and_then(|mut stmt| stmt.query_row([], |row| row.get(0)).optional())
        .map(|enabled| enabled.unwrap_or(false))
        .map_err(|_| "无法读取本机设置".into())
    }
}

#[cfg(test)]
struct TestTemplate {
    file_bytes: Vec<u8>,
    schema_sql: String,
}

#[cfg(test)]
fn test_template() -> &'static TestTemplate {
    static TEMPLATE: std::sync::OnceLock<TestTemplate> = std::sync::OnceLock::new();
    TEMPLATE.get_or_init(|| {
        let dir = tempfile::tempdir().expect("create database template tempdir");
        let path = dir.path().join("template.db");
        let db = Database::open_uncached(&path).expect("migrate template database");
        let schema_sql = db
            .with_connection(|conn| {
                let mut stmt = conn
                    .prepare(
                        "SELECT sql FROM sqlite_master
                         WHERE sql IS NOT NULL
                           AND name NOT LIKE 'sqlite_%'
                           AND name NOT LIKE 'history_sessions_fts_%'
                         ORDER BY CASE type
                           WHEN 'table' THEN 0
                           WHEN 'index' THEN 1
                           WHEN 'trigger' THEN 2
                           ELSE 3
                         END, rowid",
                    )
                    .map_err(|error| error.to_string())?;
                let rows = stmt
                    .query_map([], |row| row.get::<_, String>(0))
                    .map_err(|error| error.to_string())?;
                let mut sql = String::new();
                for statement in rows {
                    sql.push_str(&statement.map_err(|error| error.to_string())?);
                    sql.push_str(";\n");
                }
                sql.push_str(&format!("PRAGMA user_version = {LATEST_VERSION};\n"));
                conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;")
                    .map_err(|error| error.to_string())?;
                Ok(sql)
            })
            .expect("export template schema");
        drop(db);
        let file_bytes = std::fs::read(&path).expect("read template database bytes");
        TestTemplate {
            file_bytes,
            schema_sql,
        }
    })
}

const SECRET_AUDIT_MAX_ACCESSES: u32 = 100;
const SECRET_AUDIT_RETENTION_SECONDS: u64 = 30 * 24 * 60 * 60;
const MOBILE_AUDIT_MAX_ENTRIES: i64 = 500;
const MOBILE_AUDIT_RETENTION_SECS: i64 = 30 * 24 * 60 * 60;

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
enum LegacyLaunchMode {
    #[default]
    Normal,
    Yolo,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyRemoteSessionIndexEntry {
    remote_session_id: String,
    project_id: String,
    target_id: String,
    tool_id: String,
    directory: String,
    mode: LegacyLaunchMode,
    started_at: u64,
    last_seen_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    native_id: Option<String>,
}

fn timestamp_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|t| t.as_secs())
        .unwrap_or(0)
}

pub fn prune_secret_audit(conn: &Connection, now: u64) -> rusqlite::Result<()> {
    // Earlier releases stored a separate confirmation before each read result.
    conn.execute(
        "DELETE FROM secret_audit WHERE id NOT IN (
           SELECT id FROM secret_audit WHERE at >= ?1 AND operation NOT IN ('approve','decline')
           ORDER BY at DESC, id DESC LIMIT ?2
         )",
        params![now.saturating_sub(SECRET_AUDIT_RETENTION_SECONDS) as i64, SECRET_AUDIT_MAX_ACCESSES],
    )?;
    Ok(())
}

pub fn prune_mobile_remote_audit(conn: &Connection, now: i64) -> rusqlite::Result<()> {
    let cutoff = now.saturating_sub(MOBILE_AUDIT_RETENTION_SECS);
    conn.execute(
        "DELETE FROM remote_mobile_audit WHERE timestamp < ?1",
        params![cutoff],
    )?;
    conn.execute(
        "DELETE FROM remote_mobile_audit
         WHERE id NOT IN (
             SELECT id FROM remote_mobile_audit
             ORDER BY timestamp DESC, id DESC
             LIMIT ?1
         )",
        params![MOBILE_AUDIT_MAX_ENTRIES],
    )?;
    Ok(())
}

pub fn remove_later_fixture_tables(conn: &Connection, target_version: u32) -> rusqlite::Result<()> {
    if (47..49).contains(&target_version) {
        conn.execute_batch(
            "ALTER TABLE agent_team_tasks DROP COLUMN skip_unblocks_downstream;
             ALTER TABLE agent_team_members DROP COLUMN native_session_id;
             ALTER TABLE agent_team_members DROP COLUMN last_session_id;
             ALTER TABLE agent_team_members DROP COLUMN resume_account_id;
             ALTER TABLE agent_team_members DROP COLUMN resume_context_id;
             ALTER TABLE agent_team_members DROP COLUMN resume_protocol;
             ALTER TABLE agent_team_members DROP COLUMN cost_watermark_usd;",
        )?;
    }
    if target_version < 48 {
        conn.execute_batch(
            "DROP TRIGGER IF EXISTS history_fts_enqueue_insert;
             DROP TRIGGER IF EXISTS history_fts_enqueue_update;
             DROP TABLE IF EXISTS history_fts_pending;
             DROP INDEX IF EXISTS idx_agent_team_live_leases;
             DROP TABLE IF EXISTS agent_team_requests;
             DROP TABLE IF EXISTS agent_team_wake_reservations;
             DROP TABLE IF EXISTS agent_team_mailbox_receipts;",
        )?;
        if target_version == 47 {
            conn.execute_batch(
                "ALTER TABLE agent_team_tasks DROP COLUMN execution_root;
                 ALTER TABLE agent_team_members DROP COLUMN wake_prompt_bytes;
                 ALTER TABLE agent_team_members DROP COLUMN mailbox_wakes;
                 ALTER TABLE agent_team_members DROP COLUMN mailbox_deliveries;
                 ALTER TABLE agent_team_members DROP COLUMN messages_sent;
                 ALTER TABLE agent_team_members DROP COLUMN gate_failures;
                 ALTER TABLE agent_team_members DROP COLUMN reported_input_tokens;
                 ALTER TABLE agent_team_members DROP COLUMN reported_output_tokens;
                 ALTER TABLE agent_team_members DROP COLUMN reported_turns;",
            )?;
        }
    }
    if target_version < 47 {
        for table in [
            "history_sessions_fts",
            "workbench_session_meta",
            "workbench_compare_groups",
            "agent_team_leases",
            "agent_team_mailbox",
            "agent_team_task_deps",
            "agent_team_tasks",
            "agent_team_members",
            "agent_teams",
        ] {
            conn.execute_batch(&format!("DROP TABLE IF EXISTS {table};"))?;
        }
        let skill_cols = {
            let mut stmt = conn.prepare("PRAGMA table_info(skill_packages)")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
            rows.collect::<Result<std::collections::HashSet<_>, _>>()?
        };
        for col in [
            "last_checked_at",
            "upstream_etag",
            "upstream_subpath",
            "upstream_ref",
            "upstream_repo",
            "source_kind",
        ] {
            if skill_cols.contains(col) {
                conn.execute_batch(&format!("ALTER TABLE skill_packages DROP COLUMN {col};"))?;
            }
        }
        conn.execute(
            "DELETE FROM app_settings WHERE key = 'onboarding_upgraded_from_legacy'",
            [],
        )?;
    }
    if target_version == 45 {
        let has_column: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('env_groups') WHERE name = 'auto_attach')",
            [],
            |row| row.get(0),
        )?;
        if has_column {
            conn.execute_batch("ALTER TABLE env_groups DROP COLUMN auto_attach;")?;
        }
    }
    if target_version < 45 {
        conn.execute_batch("DROP TABLE IF EXISTS env_group_usage; DROP TABLE IF EXISTS env_groups;")?;
    }
    if target_version < 44 {
        conn.execute_batch("DROP TABLE IF EXISTS acp_turn_checkpoints;")?;
    }
    if target_version < 43 {
        for table in [
            "remote_mobile_audit",
            "remote_notify_channels",
            "remote_mobile_devices",
            "remote_mobile_config",
        ] {
            conn.execute_batch(&format!("DROP TABLE IF EXISTS {table};"))?;
        }
    }
    if target_version < 42 {
        conn.execute_batch("DROP TABLE IF EXISTS acp_permission_rules;")?;
    }
    if target_version < 41 {
        conn.execute_batch("DROP TABLE IF EXISTS acp_launch_presets;")?;
    }
    if target_version < 40 {
        conn.execute_batch("ALTER TABLE history_usage DROP COLUMN native_cost_usd;")?;
    }
    if target_version < 39 {
        conn.execute_batch("DROP TABLE IF EXISTS secret_direct_reads;")?;
    }
    if target_version < 36 {
        conn.execute_batch("DROP TABLE IF EXISTS remote_host_links;")?;
    }
    if target_version < 35 {
        for table in ["secret_audit", "secret_grants", "secret_installations", "secret_executors"] {
            conn.execute_batch(&format!("DROP TABLE IF EXISTS {table};"))?;
        }
    }
    if target_version < 34 {
        conn.execute_batch("DROP TABLE IF EXISTS prompt_secrets;")?;
    }
    if target_version < 33 {
        for table in ["prompt_batch_items", "prompt_usage", "prompt_metadata"] {
            conn.execute_batch(&format!("DROP TABLE IF EXISTS {table};"))?;
        }
    }
    if target_version < 32 {
        // Children before parents while foreign-key enforcement remains enabled.
        for table in ["workspace_sessions", "workspace_legacy_map", "workspace_member_locations", "workspace_members", "workspace_locations", "workspace_projects", "workspace_repositories"] {
            conn.execute_batch(&format!("DROP TABLE IF EXISTS {table};"))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::time::Duration;

    /// A mutex lets the thread that just unlocked it lock it again ahead of the ones it woke.
    #[test]
    fn background_slices_let_every_waiting_request_go_first() {
        let temp = tempfile::tempdir().unwrap();
        let db = super::Database::open(&temp.path().join("fair.db")).unwrap();
        let (slices, stop) = (AtomicUsize::new(0), AtomicBool::new(false));
        std::thread::scope(|scope| {
            scope.spawn(|| {
                while !stop.load(Ordering::SeqCst) {
                    db.with_background_connection(|_| {
                        slices.fetch_add(1, Ordering::SeqCst);
                        std::thread::sleep(Duration::from_millis(15));
                        Ok(())
                    })
                    .unwrap();
                }
            });
            let mut passed = Vec::new();
            for _ in 0..12 {
                std::thread::sleep(Duration::from_millis(5));
                let before = slices.load(Ordering::SeqCst);
                let at = db.with_connection(|_| Ok(slices.load(Ordering::SeqCst))).unwrap();
                passed.push(at - before);
            }
            stop.store(true, Ordering::SeqCst);
            // The slice already running is not counted; one or two can start before the request
            // is registered as waiting.
            assert!(passed.iter().all(|count| *count <= 2), "slices that went ahead: {passed:?}");
        });
    }

    #[test]
    fn history_snapshot_does_not_block_writer_and_remains_consistent() {
        let temp = tempfile::tempdir().unwrap();
        let db = super::Database::open(&temp.path().join("snapshot.db")).unwrap();
        db.with_read_connection(|reader| {
            let count: i64 = reader
                .query_row("SELECT COUNT(*) FROM app_settings", [], |row| row.get(0))
                .unwrap();
            db.with_connection(|writer| {
                writer
                    .execute(
                        "INSERT INTO app_settings VALUES ('snapshot-test', 'new')",
                        [],
                    )
                    .unwrap();
                Ok(())
            })?;
            let unchanged: i64 = reader
                .query_row("SELECT COUNT(*) FROM app_settings", [], |row| row.get(0))
                .unwrap();
            assert_eq!(count, unchanged);
            assert!(reader.execute("DELETE FROM app_settings", []).is_err());
            Ok(())
        })
        .unwrap();
        db.with_read_connection(|reader| {
            assert_eq!(
                reader
                    .query_row(
                        "SELECT value FROM app_settings WHERE key='snapshot-test'",
                        [],
                        |row| row.get::<_, String>(0)
                    )
                    .unwrap(),
                "new"
            );
            Ok(())
        })
        .unwrap();
    }
    use super::*;
    use cliora_core::domain::{CliId, Theme};

    #[test]
    fn agent_teams_stay_off_in_new_and_existing_databases() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("teams.db");
        let read = |db: &Database| {
            let direct = db.with_connection(|conn| Database::agent_teams_enabled(conn)).unwrap();
            assert_eq!(direct, db.preferences().unwrap().agent_teams_enabled);
            direct
        };
        let version = |db: &Database| {
            db.with_connection(|conn| {
                conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                    .map_err(|error| error.to_string())
            })
            .unwrap()
        };
        let db = Database::open(&path).unwrap();
        assert!(!read(&db));
        // A database of the previous release: a running team and settings without the field.
        db.with_connection(|conn| {
            conn.execute_batch(
                r#"INSERT INTO app_settings (key, value) VALUES
                     ('preferences', '{"schema_version":1,"managed_tools":["codex"],"theme":"dark"}');
                   INSERT INTO agent_teams (id, name, created_at, updated_at) VALUES ('t', 'Team', 1, 1);"#,
            )
            .map_err(|error| error.to_string())
        })
        .unwrap();
        let before = version(&db);
        drop(db);
        let db = Database::open(&path).unwrap();
        assert!(!read(&db));
        assert!(!db.preferences().unwrap().agent_teams_auto_resume);
        assert_eq!((version(&db), before), (LATEST_VERSION as i64, LATEST_VERSION as i64));
        db.update_preferences(|p| p.agent_teams_enabled = true).unwrap();
        assert!(read(&db));
        // Neither a failed change nor a failed last step may save anything.
        let off = |_: &Connection, p: &mut Preferences| {
            p.agent_teams_enabled = false;
            Ok(())
        };
        assert!(db.change_preferences(off, |()| Err("stop".into())).is_err());
        assert!(read(&db));
        drop(db);
        assert!(read(&Database::open(&path).unwrap()));
    }

    #[test]
    fn migration_v48_to_v49_is_idempotent_and_local_only() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("v48_to_v49.db");
        let db = Database::open_uncached(&path).unwrap();
        db.with_connection(|conn| {
            remove_later_fixture_tables(conn, 48).map_err(|e| e.to_string())?;
            conn.execute_batch("PRAGMA user_version = 48;").map_err(|e| e.to_string())?;
            conn.execute_batch(
                "INSERT INTO agent_teams(id, name, created_at, updated_at) VALUES ('t1', 'Team', 1, 1);
                 INSERT INTO agent_team_members(id, team_id, name, tool_id, created_at, updated_at)
                   VALUES ('m1', 't1', 'Lead', 'codex', 1, 1);
                 INSERT INTO agent_team_tasks(id, team_id, title, created_at, updated_at)
                   VALUES ('k1', 't1', 'Task', 1, 1);",
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
        .unwrap();
        drop(db);

        let migrated = Database::open_uncached(&path).unwrap();
        migrated
            .with_connection(|conn| {
                let ver: u32 = conn
                    .query_row("PRAGMA user_version", [], |r| r.get(0))
                    .map_err(|e| e.to_string())?;
                assert_eq!(ver, LATEST_VERSION);
                type MemberAnchorRow = (
                    Option<String>,
                    Option<String>,
                    Option<String>,
                    Option<String>,
                    Option<String>,
                    f64,
                );
                let (native_id, last_id, acc_id, ctx_id, proto, watermark): MemberAnchorRow = conn
                    .query_row(
                        "SELECT native_session_id, last_session_id, resume_account_id,
                                resume_context_id, resume_protocol, cost_watermark_usd
                         FROM agent_team_members WHERE id = 'm1'",
                        [],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
                    )
                    .map_err(|e| e.to_string())?;
                assert_eq!((native_id, last_id, acc_id, ctx_id, proto), (None, None, None, None, None));
                assert_eq!(watermark, 0.0);
                let skip_unblocks: i64 = conn
                    .query_row(
                        "SELECT skip_unblocks_downstream FROM agent_team_tasks WHERE id = 'k1'",
                        [],
                        |r| r.get(0),
                    )
                    .map_err(|e| e.to_string())?;
                assert_eq!(skip_unblocks, 0);
                let sync_triggers: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM sqlite_master
                         WHERE type = 'trigger' AND tbl_name LIKE 'agent_team%' AND sql LIKE '%sync_outbox%'",
                        [],
                        |r| r.get(0),
                    )
                    .map_err(|e| e.to_string())?;
                assert_eq!(sync_triggers, 0, "all agent_team* tables must remain local-only");
                Ok(())
            })
            .unwrap();

        // Re-running v49 migration against already-added columns must be idempotent.
        migrated
            .with_connection(|conn| {
                conn.execute_batch("PRAGMA user_version = 48;").map_err(|e| e.to_string())
            })
            .unwrap();
        drop(migrated);
        let reopened = Database::open_uncached(&path).unwrap();
        let ver: u32 = reopened
            .with_connection(|conn| {
                conn.query_row("PRAGMA user_version", [], |r| r.get(0))
                    .map_err(|e| e.to_string())
            })
            .unwrap();
        assert_eq!(ver, LATEST_VERSION);
    }

    #[test]
    fn portable_tool_icons_survive_restart_theme_management_and_reset() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("icons.db");
        let image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aR2kAAAAASUVORK5CYII=";
        let db = Database::open(&path).unwrap();
        assert!(db.preferences().unwrap().tool_icons.is_empty());
        db.update_preferences(|p| {
            p.tool_icons.insert("future_cli".into(), image.into());
        })
        .unwrap();
        db.update_preferences(|p| p.theme = Theme::Dark).unwrap();
        db.update_preferences(|p| p.set_managed(&[CliId::Pi]))
            .unwrap();
        drop(db);
        let db = Database::open(&path).unwrap();
        let saved = db.preferences().unwrap();
        assert_eq!(saved.tool_icons["future_cli"], image);
        assert_eq!(saved.theme, Theme::Dark);
        assert_eq!(saved.managed_tools, [CliId::Pi]);
        db.update_preferences(|p| {
            p.tool_icons.remove("future_cli");
        })
        .unwrap();
        assert!(db.preferences().unwrap().tool_icons.is_empty());
        assert_eq!(db.preferences().unwrap().theme, Theme::Dark);
    }

    #[test]
    fn unknown_managed_id_survives_bootstrap_and_settings_update() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("prefs.db")).unwrap();
        db.with_connection(|conn| {
            conn.execute("INSERT INTO app_settings (key, value) VALUES ('preferences', ?1)",
                [r#"{"schema_version":1,"managed_tools":["codex","future_cli"],"theme":"system"}"#])
                .map_err(|error| error.to_string())?;
            conn.execute("INSERT INTO native_profiles (id, tool, version, data) VALUES ('future-profile', 'future_cli', 1, ?1)",
                [r#"{"id":"future-profile","tool":"future_cli","name":"Future","version":1}"#])
                .map_err(|error| error.to_string())?;
            Ok(())
        }).unwrap();
        let saved = db
            .update_preferences(|preferences| preferences.theme = Theme::Dark)
            .unwrap();
        assert_eq!(saved.managed_tools, vec![CliId::Codex]);
        assert_eq!(saved.unknown_managed_tools(), &["future_cli"]);
        let updated = db
            .update_preferences(|preferences| preferences.set_managed(&[CliId::Pi]))
            .unwrap();
        assert_eq!(updated.managed_tools, vec![CliId::Pi]);
        assert_eq!(updated.unknown_managed_tools(), &["future_cli"]);
        let raw: String = db
            .with_connection(|conn| {
                conn.query_row(
                    "SELECT value FROM app_settings WHERE key = 'preferences'",
                    [],
                    |row| row.get(0),
                )
                .map_err(|error| error.to_string())
            })
            .unwrap();
        assert!(raw.contains("future_cli"));
        let bootstrap = cliora_core::domain::Bootstrap::new(db.preferences().unwrap());
        let ipc = serde_json::to_string(&bootstrap).unwrap();
        assert!(!ipc.contains("future_cli"));
        let profile_count: i64 = db
            .with_connection(|conn| {
                conn.query_row(
                    "SELECT COUNT(*) FROM native_profiles WHERE tool = 'future_cli'",
                    [],
                    |row| row.get(0),
                )
                .map_err(|error| error.to_string())
            })
            .unwrap();
        assert_eq!(profile_count, 1);
    }

    #[test]
    fn settings_survive_reopening_database_including_empty_selection() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("cliora.db");
        {
            let db = Database::open(&path).unwrap();
            let mut preferences = db.preferences().unwrap();
            assert_eq!(preferences.managed_tools.len(), 5);
            preferences.set_managed(&[]);
            preferences.theme = Theme::Dark;
            db.update_preferences(|p| *p = preferences).unwrap();
        }
        let db = Database::open(&path).unwrap();
        let preferences = db.preferences().unwrap();
        assert_eq!(preferences.theme, Theme::Dark);
        assert!(preferences.managed_tools.is_empty());
        let mut restored = preferences;
        restored.set_managed(&[CliId::Pi, CliId::Codex]);
        db.update_preferences(|p| *p = restored).unwrap();
        assert_eq!(
            db.preferences().unwrap().managed_tools,
            vec![CliId::Codex, CliId::Pi]
        );
    }

    #[test]
    fn future_database_version_is_not_rewritten() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("cliora.db");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch("PRAGMA user_version = 99;").unwrap();
        drop(conn);
        let original = std::fs::read(&path).unwrap();
        assert!(matches!(
            Database::open(&path),
            Err(OpenError::UnsupportedVersion(99))
        ));
        assert_eq!(std::fs::read(&path).unwrap(), original);
        let conn = Connection::open(path).unwrap();
        let version: u32 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, 99);
    }

    #[test]
    fn existing_v1_database_gains_profile_tables_without_losing_preferences() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("cliora.db");
        let connection = Connection::open(&path).unwrap();
        connection.execute_batch("CREATE TABLE app_settings (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL); PRAGMA user_version = 1;").unwrap();
        connection
            .execute(
                "INSERT INTO app_settings (key, value) VALUES ('preferences', ?1)",
                [serde_json::to_string(&Preferences::default()).unwrap()],
            )
            .unwrap();
        drop(connection);
        let db = Database::open(&path).unwrap();
        assert_eq!(db.preferences().unwrap(), Preferences::default());
        db.with_connection(|conn| {
            let version: u32 = conn
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .map_err(|e| e.to_string())?;
            assert_eq!(version, LATEST_VERSION);
            let count: i64 = conn
                .query_row("SELECT COUNT(*) FROM native_profiles", [], |row| row.get(0))
                .map_err(|e| e.to_string())?;
            assert_eq!(count, 0);
            let history_count: i64 = conn
                .query_row("SELECT COUNT(*) FROM history_sessions", [], |row| {
                    row.get(0)
                })
                .map_err(|e| e.to_string())?;
            assert_eq!(history_count, 0);
            let sync_count: i64 = conn
                .query_row("SELECT COUNT(*) FROM sync_outbox", [], |row| row.get(0))
                .map_err(|error| error.to_string())?;
            assert_eq!(sync_count, 0);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn v34_database_gains_broker_tables_without_losing_secret_metadata() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("cliora.db");
        {
            let db = Database::open(&path).unwrap();
            db.with_connection(|conn| {
                conn.execute(
                    "INSERT INTO prompt_secrets(id,alias,credential_id,version,created_at,updated_at)
                     VALUES('11111111-2222-4333-8444-555555555555','kept alias',
                       'prompt-secret-11111111-2222-4333-8444-555555555555',1,1,1)",
                    [],
                )
                .map_err(|error| error.to_string())?;
                super::remove_later_fixture_tables(conn, 34).map_err(|error| error.to_string())?;
                conn.execute_batch("PRAGMA user_version = 34;").map_err(|error| error.to_string())?;
                Ok(())
            })
            .unwrap();
        }
        let db = Database::open(&path).unwrap();
        db.with_connection(|conn| {
            let version: u32 = conn
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .map_err(|error| error.to_string())?;
            assert_eq!(version, LATEST_VERSION);
            // Pre-existing secret metadata survives; grants start empty because a
            // database from v34 never recorded one.
            let (alias, grants): (String, i64) = (
                conn.query_row("SELECT alias FROM prompt_secrets", [], |row| row.get(0))
                    .map_err(|error| error.to_string())?,
                conn.query_row("SELECT COUNT(*) FROM secret_grants", [], |row| row.get(0))
                    .map_err(|error| error.to_string())?,
            );
            assert_eq!(alias, "kept alias");
            assert_eq!(grants, 0);
            for table in ["secret_executors", "secret_installations", "secret_audit", "secret_direct_reads"] {
                let count: i64 = conn
                    .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row.get(0))
                    .map_err(|error| error.to_string())?;
                assert_eq!(count, 0);
            }
            Ok(())
        })
        .unwrap();
        // Reopening an already-migrated database is a no-op.
        let db = Database::open(&path).unwrap();
        db.with_connection(|conn| {
            let version: u32 = conn
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .map_err(|error| error.to_string())?;
            assert_eq!(version, LATEST_VERSION);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn v35_database_gains_the_host_link_table_without_touching_targets() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("cliora.db");
        {
            let db = Database::open(&path).unwrap();
            db.with_connection(|conn| {
                conn.execute(
                    "INSERT INTO remote_targets
                       (id,name,host,port,user_name,auth_method,identity_file,ssh_config,default_path,enabled,created_at,updated_at)
                     VALUES ('host-a','prod','example.test',22,'deploy','password',NULL,NULL,'/srv/app',1,10,10)",
                    [],
                )
                .map_err(|error| error.to_string())?;
                super::remove_later_fixture_tables(conn, 35)
                    .map_err(|error| error.to_string())?;
                conn.execute_batch("PRAGMA user_version = 35;")
                    .map_err(|error| error.to_string())?;
                Ok(())
            })
            .unwrap();
        }
        let db = Database::open(&path).unwrap();
        db.with_connection(|conn| {
            let version: u32 = conn
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .map_err(|error| error.to_string())?;
            assert_eq!(version, LATEST_VERSION);
            // 迁移只建关联表：不自动关联已有主机，也不改写目标行或其修订。
            let links: i64 = conn
                .query_row("SELECT COUNT(*) FROM remote_host_links", [], |row| row.get(0))
                .map_err(|error| error.to_string())?;
            assert_eq!(links, 0);
            let (name, updated_at): (String, i64) = conn
                .query_row(
                    "SELECT name, updated_at FROM remote_targets WHERE id='host-a'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .map_err(|error| error.to_string())?;
            assert_eq!(name, "prod");
            assert_eq!(updated_at, 10);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn uncached_fresh_disk_migration_matches_test_template() {
        let directory = tempfile::tempdir().unwrap();
        let uncached = Database::open_uncached(&directory.path().join("uncached.db")).unwrap();
        let templated_disk = Database::open(&directory.path().join("templated.db")).unwrap();
        let templated_mem = Database::open(Path::new(":memory:")).unwrap();

        let schema = |db: &Database| -> (u32, Vec<(String, String, String)>) {
            db.with_connection(|conn| {
                let version: u32 = conn
                    .query_row("PRAGMA user_version", [], |row| row.get(0))
                    .map_err(|error| error.to_string())?;
                let mut stmt = conn
                    .prepare(
                        "SELECT type, name, sql FROM sqlite_master
                         WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
                         ORDER BY type, name",
                    )
                    .map_err(|error| error.to_string())?;
                let rows = stmt
                    .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
                    .map_err(|error| error.to_string())?;
                let mut items = Vec::new();
                for row in rows {
                    items.push(row.map_err(|error| error.to_string())?);
                }
                Ok((version, items))
            })
            .unwrap()
        };

        let expected = schema(&uncached);
        assert_eq!(expected.0, LATEST_VERSION);
        assert_eq!(schema(&templated_disk), expected);
        assert_eq!(schema(&templated_mem), expected);
    }

    #[test]
    fn v42_database_migrates_to_v43_with_local_only_mobile_remote_tables() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("cliora-v42.db");
        {
            let db = Database::open(&path).unwrap();
            db.with_connection(|conn| {
                conn.execute(
                    "INSERT INTO acp_permission_rules
                       (id, project_key, tool_id, tool_kind, command_prefix, label, created_at)
                     VALUES ('rule-1', '/repo', 'codex', 'bash', 'cargo test', 'Allow tests', 100)",
                    [],
                )
                .map_err(|error| error.to_string())?;
                super::remove_later_fixture_tables(conn, 42)
                    .map_err(|error| error.to_string())?;
                conn.execute_batch("PRAGMA user_version = 42;")
                    .map_err(|error| error.to_string())?;
                Ok(())
            })
            .unwrap();
        }

        let db = Database::open(&path).unwrap();
        db.with_connection(|conn| {
            let version: u32 = conn
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .map_err(|error| error.to_string())?;
            assert_eq!(version, LATEST_VERSION);

            // Existing v42 data survives untouched.
            let rule_label: String = conn
                .query_row(
                    "SELECT label FROM acp_permission_rules WHERE id = 'rule-1'",
                    [],
                    |row| row.get(0),
                )
                .map_err(|error| error.to_string())?;
            assert_eq!(rule_label, "Allow tests");

            // All 4 v43 tables exist and have zero sync_outbox triggers (strictly local-only).
            for table in [
                "remote_mobile_config",
                "remote_mobile_devices",
                "remote_notify_channels",
                "remote_mobile_audit",
            ] {
                let count: i64 = conn
                    .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row.get(0))
                    .map_err(|error| error.to_string())?;
                assert_eq!(count, 0);

                let triggers: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?1",
                        params![table],
                        |row| row.get(0),
                    )
                    .map_err(|error| error.to_string())?;
                assert_eq!(triggers, 0, "table {table} must remain local-only without sync triggers");
            }
            Ok(())
        })
        .unwrap();

        // Higher user_version must fail closed.
        let future_version = LATEST_VERSION + 1;
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(&format!("PRAGMA user_version = {future_version};"))
                .unwrap();
        }
        assert!(matches!(
            Database::open(&path),
            Err(OpenError::UnsupportedVersion(v)) if v == future_version
        ));
    }

    #[test]
    fn v43_database_migrates_to_v44_with_local_only_acp_turn_checkpoints() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("cliora-v43.db");
        {
            let db = Database::open(&path).unwrap();
            db.with_connection(|conn| {
                conn.execute(
                    "INSERT INTO remote_mobile_config (singleton, enabled, host_name)
                     VALUES (1, 1, 'desk-host')",
                    [],
                )
                .map_err(|error| error.to_string())?;
                super::remove_later_fixture_tables(conn, 43)
                    .map_err(|error| error.to_string())?;
                conn.execute_batch("PRAGMA user_version = 43;")
                    .map_err(|error| error.to_string())?;
                Ok(())
            })
            .unwrap();
        }

        let db = Database::open(&path).unwrap();
        db.with_connection(|conn| {
            let version: u32 = conn
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .map_err(|error| error.to_string())?;
            assert_eq!(version, LATEST_VERSION);

            // Existing v43 data survives untouched.
            let host_name: String = conn
                .query_row(
                    "SELECT host_name FROM remote_mobile_config WHERE singleton = 1",
                    [],
                    |row| row.get(0),
                )
                .map_err(|error| error.to_string())?;
            assert_eq!(host_name, "desk-host");

            // acp_turn_checkpoints exists and has zero sync_outbox triggers (strictly local-only).
            let count: i64 = conn
                .query_row("SELECT COUNT(*) FROM acp_turn_checkpoints", [], |row| row.get(0))
                .map_err(|error| error.to_string())?;
            assert_eq!(count, 0);

            let triggers: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'acp_turn_checkpoints'",
                    [],
                    |row| row.get(0),
                )
                .map_err(|error| error.to_string())?;
            assert_eq!(triggers, 0, "acp_turn_checkpoints must remain local-only without sync triggers");
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn v44_database_migrates_to_v45_with_env_groups_and_sync_outbox_triggers() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("cliora-v44.db");
        {
            let db = Database::open(&path).unwrap();
            db.with_connection(|conn| {
                conn.execute(
                    "INSERT INTO acp_turn_checkpoints
                       (session_id, directory, turn_id, before_tree_oid, created_at)
                     VALUES ('sess-1', '/repo', 'turn-1', 'abc123', 100)",
                    [],
                )
                .map_err(|error| error.to_string())?;
                super::remove_later_fixture_tables(conn, 44)
                    .map_err(|error| error.to_string())?;
                conn.execute_batch("PRAGMA user_version = 44;")
                    .map_err(|error| error.to_string())?;
                Ok(())
            })
            .unwrap();
        }

        let db = Database::open(&path).unwrap();
        db.with_connection(|conn| {
            let version: u32 = conn
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .map_err(|error| error.to_string())?;
            assert_eq!(version, LATEST_VERSION);

            let kept: String = conn
                .query_row(
                    "SELECT before_tree_oid FROM acp_turn_checkpoints WHERE session_id = 'sess-1'",
                    [],
                    |row| row.get(0),
                )
                .map_err(|error| error.to_string())?;
            assert_eq!(kept, "abc123");

            let triggers: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'env_groups'",
                    [],
                    |row| row.get(0),
                )
                .map_err(|error| error.to_string())?;
            assert_eq!(triggers, 3, "env_groups must have INSERT/UPDATE/DELETE sync_outbox triggers");

            conn.execute(
                "INSERT INTO env_groups (id, name, description, scope_json, tags_json, entries_json, version, updated_at)
                 VALUES ('grp-1', 'Dev', '', '{\"kind\":\"global\"}', '[]', '[]', 1, 10)",
                [],
            )
            .map_err(|error| error.to_string())?;
            let queued: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sync_outbox WHERE entity_key = 'env_group:grp-1'",
                    [],
                    |row| row.get(0),
                )
                .map_err(|error| error.to_string())?;
            assert_eq!(queued, 1);

            let usage_count: i64 = conn
                .query_row("SELECT COUNT(*) FROM env_group_usage", [], |row| row.get(0))
                .map_err(|error| error.to_string())?;
            assert_eq!(usage_count, 0);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn v45_database_migrates_to_v46_with_env_group_auto_attach() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("cliora-v45.db");
        {
            let db = Database::open(&path).unwrap();
            db.with_connection(|conn| {
                super::remove_later_fixture_tables(conn, 45)
                    .map_err(|error| error.to_string())?;
                conn.execute(
                    "INSERT INTO env_groups (id, name, description, scope_json, tags_json, entries_json, version, updated_at)
                     VALUES ('grp-v45', 'Legacy Group', '', '{\"kind\":\"global\"}', '[]', '[]', 1, 10)",
                    [],
                )
                .map_err(|error| error.to_string())?;
                conn.execute_batch("PRAGMA user_version = 45;")
                    .map_err(|error| error.to_string())?;
                Ok(())
            })
            .unwrap();
        }

        let db = Database::open(&path).unwrap();
        db.with_connection(|conn| {
            let version: u32 = conn
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .map_err(|error| error.to_string())?;
            assert_eq!(version, LATEST_VERSION);
            let auto_attach: i64 = conn
                .query_row(
                    "SELECT auto_attach FROM env_groups WHERE id = 'grp-v45'",
                    [],
                    |row| row.get(0),
                )
                .map_err(|error| error.to_string())?;
            assert_eq!(auto_attach, 0);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn v47_mailbox_migration_preserves_direct_reads_and_separates_broadcast_recipients() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("mailbox.db");
        drop(Database::open(&path).unwrap());
        let conn = Connection::open(&path).unwrap();
        remove_later_fixture_tables(&conn, 47).unwrap();
        conn.execute_batch(
            "PRAGMA user_version = 47;
             INSERT INTO agent_teams (id, name, created_at, updated_at) VALUES ('t', 'Team', 1, 1);
             INSERT INTO agent_team_members (id, team_id, name, tool_id, created_at, updated_at) VALUES
               ('a', 't', 'A', 'cli', 1, 1), ('b', 't', 'B', 'cli', 1, 1),
               ('c', 't', 'C', 'cli', 1, 1), ('d', 't', 'Later', 'cli', 5, 5);
             INSERT INTO agent_team_mailbox
               (id, team_id, from_member_id, to_member_id, kind, body, delivery_state, read_at, created_at) VALUES
               ('1', 't', 'a', 'b', 'direct', 'Read', 'read', 4, 2),
               ('2', 't', 'a', NULL, 'broadcast', 'All', 'delivered', NULL, 3);
             DELETE FROM sync_outbox;",
        ).unwrap();
        drop(conn);
        for _ in 0..2 {
            drop(Database::open(&path).unwrap());
            let conn = Connection::open(&path).unwrap();
            let mut stmt = conn.prepare(
                "SELECT message_id || member_id, state, read_at FROM agent_team_mailbox_receipts ORDER BY 1",
            ).unwrap();
            let rows: Vec<(String, String, Option<i64>)> = stmt
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
                .unwrap().collect::<Result<_, _>>().unwrap();
            assert_eq!(rows, vec![
                ("1b".into(), "delivered".into(), Some(4)),
                ("2b".into(), "delivered".into(), None),
                ("2c".into(), "delivered".into(), None),
            ]);
            assert_eq!(conn.query_row("SELECT count(*) FROM sync_outbox", [], |row| row.get::<_, i64>(0)).unwrap(), 0);
        }
    }

    #[test]
    fn v46_database_migrates_to_v47_with_local_only_tables_fts5_skill_columns_and_onboarding_compat() {
        let directory = tempfile::tempdir().unwrap();
        let fresh_path = directory.path().join("fresh-v47.db");
        let fresh_db = Database::open(&fresh_path).unwrap();
        assert!(
            !fresh_db.preferences().unwrap().onboarding_completed,
            "brand-new database must default onboarding_completed to false"
        );

        let path = directory.path().join("cliora-v46.db");
        {
            let db = Database::open(&path).unwrap();
            db.with_connection(|conn| {
                super::remove_later_fixture_tables(conn, 46)
                    .map_err(|error| error.to_string())?;
                conn.execute(
                    "INSERT INTO skill_packages (id, name, description, source, digest, files_json, updated_at, in_library)
                     VALUES ('skill-v46', 'legacy-skill', 'Legacy skill', '/tmp/legacy', 'sha256:abc', '[]', 100, 1)",
                    [],
                )
                .map_err(|error| error.to_string())?;
                // Clear sync_outbox triggered by the fixture insert above so we can verify
                // v46 -> v47 migration itself queues nothing.
                conn.execute("DELETE FROM sync_outbox", [])
                    .map_err(|error| error.to_string())?;
                conn.execute_batch("PRAGMA user_version = 46;")
                    .map_err(|error| error.to_string())?;
                Ok(())
            })
            .unwrap();
        }

        let db = Database::open(&path).unwrap();
        assert!(
            db.preferences().unwrap().onboarding_completed,
            "upgraded v46 database without saved preferences must default onboarding_completed to true"
        );
        db.with_connection(|conn| {
            let version: u32 = conn
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .map_err(|error| error.to_string())?;
            assert_eq!(version, LATEST_VERSION);

            // Migration must not queue any sync_outbox rows.
            let queued: i64 = conn
                .query_row("SELECT COUNT(*) FROM sync_outbox", [], |row| row.get(0))
                .map_err(|error| error.to_string())?;
            assert_eq!(queued, 0, "v46 -> v47 migration must not trigger sync_outbox");

            // Existing skill_packages row survives with default source_kind and NULL upstream columns.
            type SkillUpstreamRow = (
                String,
                Option<String>,
                Option<String>,
                Option<String>,
                Option<String>,
                Option<i64>,
            );
            let (source_kind, upstream_repo, upstream_ref, upstream_subpath, upstream_etag, last_checked_at): SkillUpstreamRow = conn
                .query_row(
                    "SELECT source_kind, upstream_repo, upstream_ref, upstream_subpath, upstream_etag, last_checked_at
                     FROM skill_packages WHERE id = 'skill-v46'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?)),
                )
                .map_err(|error| error.to_string())?;
            assert_eq!(source_kind, "local");
            assert_eq!(upstream_repo, None);
            assert_eq!(upstream_ref, None);
            assert_eq!(upstream_subpath, None);
            assert_eq!(upstream_etag, None);
            assert_eq!(last_checked_at, None);

            // All new tables exist and have zero sync_outbox triggers (strictly local-only).
            for table in [
                "agent_teams",
                "agent_team_members",
                "agent_team_tasks",
                "agent_team_task_deps",
                "agent_team_mailbox",
                "agent_team_mailbox_receipts",
                "agent_team_wake_reservations",
                "agent_team_leases",
                "workbench_compare_groups",
                "workbench_session_meta",
                "history_sessions_fts",
            ] {
                let count: i64 = conn
                    .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row.get(0))
                    .map_err(|error| error.to_string())?;
                assert_eq!(count, 0);

                let triggers: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?1",
                        params![table],
                        |row| row.get(0),
                    )
                    .map_err(|error| error.to_string())?;
                assert_eq!(triggers, 0, "table {table} must remain local-only without sync triggers");
            }

            // FTS5 unicode61 virtual table supports MATCH, bm25, and snippet.
            conn.execute(
                "INSERT INTO history_sessions_fts (session_id, title, body, tools, file_paths)
                 VALUES ('hist-1', 'Fix Auth Token', 'Updated refresh logic for oauth', 'bash edit', 'src/auth/token.rs')",
                [],
            )
            .map_err(|error| error.to_string())?;
            let (matched_id, snippet, score): (String, String, f64) = conn
                .query_row(
                    "SELECT session_id, snippet(history_sessions_fts, 2, '[', ']', '...', 8), bm25(history_sessions_fts)
                     FROM history_sessions_fts WHERE history_sessions_fts MATCH 'oauth'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .map_err(|error| error.to_string())?;
            assert_eq!(matched_id, "hist-1");
            assert!(snippet.contains("[oauth]"), "unexpected snippet: {snippet}");
            assert!(score.is_finite());

            // Mailbox body size guard rejects payloads > 8 KiB.
            conn.execute(
                "INSERT INTO agent_teams (id, name, created_at, updated_at) VALUES ('t1', 'Team 1', 1, 1)",
                [],
            )
            .map_err(|error| error.to_string())?;
            let oversized = "x".repeat(8193);
            assert!(
                conn.execute(
                    "INSERT INTO agent_team_mailbox (id, team_id, body, created_at) VALUES ('m1', 't1', ?1, 1)",
                    params![oversized],
                )
                .is_err(),
                "mailbox body > 8 KiB must be rejected"
            );
            Ok(())
        })
        .unwrap();

        // Reopening an already-migrated v47 database is a no-op.
        drop(db);
        let db = Database::open(&path).unwrap();
        db.with_connection(|conn| {
            let version: u32 = conn
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .map_err(|error| error.to_string())?;
            assert_eq!(version, LATEST_VERSION);
            Ok(())
        })
        .unwrap();
        drop(db);

        // Version downgrade protection: opening a newer DB fails closed without rewriting it.
        let future_version = LATEST_VERSION + 1;
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(&format!("PRAGMA user_version = {future_version};"))
                .unwrap();
        }
        let snapshot_bytes = std::fs::read(&path).unwrap();
        assert!(matches!(
            Database::open(&path),
            Err(OpenError::UnsupportedVersion(v)) if v == future_version
        ));
        assert!(matches!(
            Database::open_read_only(&path),
            Err(OpenError::UnsupportedVersion(v)) if v == future_version
        ));
        assert_eq!(std::fs::read(&path).unwrap(), snapshot_bytes);
    }
}
