//! Pure-Rust + `rusqlite` read-only history presence & bounded export RPCs:
//! `history.presence` and `history.export`.
//!
//! Preserves 1:1 invariants from Cliora's remote history export contract:
//! - Ordered fallback roots mirrored into `layout.relative`
//! - `lstat` / `symlink_metadata` traversal banning symlinks & reparse points
//! - Read-only SQLite (`mode=ro`, `PRAGMA query_only=ON`, `BEGIN` snapshot)
//! - Declared table/column projection with reconstructed indexes (no arbitrary schema SQL)
//! - `<db>-wal` included in SHA-256 fingerprint for live WAL change detection
//! - Unchanged fast-path returning metadata only (`status: "unchanged"`)
//! - Hard limits (`FILE_CAP = 12 MiB`, `ARCHIVE_CAP = 48 MiB`, `SESSION_CAP = 60`,
//!   `walked <= 100_000`, `files <= 4096`, `index rows <= 20_000`, `table rows <= 250_000`)
//! - Oversized `.jsonl` 256 KiB head + tail newline-aligned clipping with `partial` marker
//! - Optional catalog/companion errors recorded in `partial`/`unread` without hiding transcripts

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;
#[cfg(not(unix))]
use std::time::UNIX_EPOCH;

use flate2::{Compression, GzBuilder};
use rusqlite::limits::Limit;
use rusqlite::types::Value as SqlValue;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::paths::{is_symlink_or_reparse, HostEnv, PathAnchor};
use crate::protocol::{RpcError, RpcResponse, MAX_FRAME_PAYLOAD};
use crate::server::CancelToken;

pub const FILE_CAP: usize = 12 * 1024 * 1024;
pub const ARCHIVE_CAP: usize = 48 * 1024 * 1024;
pub const SESSION_CAP: usize = 60;
pub const MAX_WALKED: usize = 100_000;
pub const MAX_FILES: usize = 4096;
pub const MAX_INDEX_ROWS: usize = 20_000;
pub const MAX_TABLE_ROWS: usize = 250_000;
pub const JSONL_HEAD_CAP: usize = 256 * 1024;
const MAX_COMPRESSED_ARCHIVE: usize = MAX_FRAME_PAYLOAD - 512 * 1024;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPresenceParams {
    pub sources: Vec<HistoryPresenceSource>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPresenceSource {
    pub id: String,
    #[serde(default)]
    pub anchor: PathAnchor,
    pub alternatives: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPresenceResult {
    pub present: BTreeMap<String, bool>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HistoryOrder {
    PathDesc,
    MtimeDesc,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct HistoryLayoutSpec {
    #[serde(default)]
    pub anchor: PathAnchor,
    pub relative: String,
    #[serde(default)]
    pub fallbacks: Vec<String>,
    #[serde(default)]
    pub pinned: Vec<String>,
    #[serde(default)]
    pub sessions: Vec<String>,
    #[serde(default)]
    pub companion: Option<String>,
    pub order: HistoryOrder,
    #[serde(default)]
    pub sqlite: Option<HistorySqliteSpec>,
    #[serde(default)]
    pub catalogs: Vec<HistoryTableSpec>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct HistorySqliteSpec {
    pub index: String,
    pub tables: Vec<HistoryTableSpec>,
    #[serde(default)]
    pub files: Vec<String>,
    #[serde(default)]
    pub file_tables: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct HistoryTableSpec {
    pub name: String,
    #[serde(default)]
    pub query: String,
    #[serde(default)]
    pub required_columns: Vec<String>,
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub link: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryExportParams {
    pub layout: HistoryLayoutSpec,
    #[serde(default)]
    pub previous: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryExportResult {
    /// `"unchanged"` | `"exported"`
    pub status: String,
    pub fingerprint: String,
    pub partial: Vec<String>,
    pub unread: Vec<String>,
}

pub fn handle_presence(
    env: &HostEnv,
    params: serde_json::Value,
    cancel: &CancelToken,
) -> Result<RpcResponse, RpcError> {
    let params: HistoryPresenceParams = serde_json::from_value(params).map_err(|error| {
        RpcError::invalid_request(format!("invalid history.presence params: {error}"))
    })?;
    if params.sources.len() > 64 {
        return Err(RpcError::new(
            "limit_exceeded",
            "Too many sources in history.presence",
        ));
    }

    let mut present = BTreeMap::new();
    for source in params.sources {
        cancel.check()?;
        let base = match env.anchor_dir(source.anchor) {
            Ok(dir) => dir,
            Err(_) => {
                present.insert(source.id, false);
                continue;
            }
        };
        let mut found = false;
        for relative in &source.alternatives {
            if !valid_history_relative(relative) {
                return Err(RpcError::invalid_path("Invalid history relative path"));
            }
            let mut current = base.to_path_buf();
            let mut alt_present = true;
            for segment in relative.split('/') {
                current.push(segment);
                match fs::symlink_metadata(&current) {
                    Ok(meta) => {
                        if is_symlink_or_reparse(&meta) || !meta.is_dir() || fs::read_dir(&current).is_err() {
                            // Conservatively treat inaccessible/non-dir/symlink as present so
                            // `history.export` surfaces the exact error rather than hiding it.
                            break;
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        alt_present = false;
                        break;
                    }
                    Err(_) => break,
                }
            }
            if alt_present {
                found = true;
                break;
            }
        }
        present.insert(source.id, found);
    }

    RpcResponse::json(HistoryPresenceResult { present })
}

pub fn handle_export(
    env: &HostEnv,
    params: serde_json::Value,
    cancel: &CancelToken,
) -> Result<RpcResponse, RpcError> {
    let params: HistoryExportParams = serde_json::from_value(params).map_err(|error| {
        RpcError::invalid_request(format!("invalid history.export params: {error}"))
    })?;
    export_history(env, &params.layout, &params.previous, cancel)
}

#[derive(Clone, Debug)]
struct DiscoveredFile {
    path: PathBuf,
    database: bool,
    size: u64,
    modified: Option<std::time::SystemTime>,
}

#[derive(Clone, Debug)]
struct TableCol {
    name: String,
    pk: bool,
}

struct SelectedTable {
    spec: HistoryTableSpec,
    cols: Vec<TableCol>,
    rows: Option<Vec<Vec<SqlValue>>>,
}

pub fn export_history(
    env: &HostEnv,
    layout: &HistoryLayoutSpec,
    previous: &str,
    cancel: &CancelToken,
) -> Result<RpcResponse, RpcError> {
    export_with_budget(env, layout, previous, ARCHIVE_CAP, cancel)
}

fn export_with_budget(
    env: &HostEnv,
    layout: &HistoryLayoutSpec,
    previous: &str,
    mut budget: usize,
    cancel: &CancelToken,
) -> Result<RpcResponse, RpcError> {
    validate_layout(layout, previous)?;
    cancel.check()?;

    let anchor_base = env.anchor_dir(layout.anchor)?.to_path_buf();
    let mut root = join_relative(&anchor_base, &layout.relative);
    for relative in std::iter::once(&layout.relative).chain(layout.fallbacks.iter()) {
        let candidate = join_relative(&anchor_base, relative);
        let probe = match &layout.sqlite {
            Some(sqlite) => join_relative(&candidate, &sqlite.index),
            None => candidate.clone(),
        };
        if fs::symlink_metadata(&probe).is_ok() {
            root = candidate;
            break;
        }
    }

    let mut files: BTreeMap<String, DiscoveredFile> = BTreeMap::new();
    let mut revisions: BTreeMap<String, Option<[i64; 3]>> = BTreeMap::new();
    let mut partial: BTreeSet<String> = BTreeSet::new();
    let mut unread: BTreeSet<String> = BTreeSet::new();

    let mut source_db: Option<Connection> = None;
    let mut selection: Option<Vec<SelectedTable>> = None;
    let mut selected_ids: BTreeSet<String> = BTreeSet::new();

    let root_meta = checked_path(&anchor_base, &root, &root, true)?;
    if let Some(meta) = root_meta {
        if !meta.is_dir() {
            return Err(RpcError::new(
                "history_export_failed",
                "history root is not a directory",
            ));
        }
        if let Some(sqlite) = &layout.sqlite {
            let index_path = join_relative(&root, &sqlite.index);
            add_file(
                &anchor_base,
                &root,
                &layout.relative,
                &index_path,
                true,
                &mut files,
                &mut revisions,
            )?;
            if !files.is_empty() {
                let db = open_readonly_db(&anchor_base, &root, &index_path)?;
                let (ids, tables) = select_tables(&db, &sqlite.tables, cancel)?;
                for identity in &ids {
                    cancel.check()?;
                    for template in &sqlite.files {
                        let rendered = template.replace("{id}", identity);
                        let file_path = join_relative(&root, &rendered);
                        let is_db = file_path
                            .extension()
                            .and_then(|e| e.to_str())
                            .is_some_and(|e| e.eq_ignore_ascii_case("db"));
                        add_file(
                            &anchor_base,
                            &root,
                            &layout.relative,
                            &file_path,
                            is_db,
                            &mut files,
                            &mut revisions,
                        )?;
                    }
                }
                source_db = Some(db);
                selection = Some(tables);
                selected_ids = ids;
            }
        } else {
            let mut candidates: Vec<(CandidateRank, PathBuf)> = Vec::new();
            let mut walked = 0usize;
            walk_history_tree(
                &anchor_base,
                &root,
                &root,
                layout,
                &mut walked,
                &mut files,
                &mut revisions,
                &mut candidates,
                cancel,
            )?;
            candidates.sort_by(|a, b| b.0.cmp(&a.0));
            for (_, path) in candidates.into_iter().take(SESSION_CAP) {
                cancel.check()?;
                add_file(
                    &anchor_base,
                    &root,
                    &layout.relative,
                    &path,
                    false,
                    &mut files,
                    &mut revisions,
                )?;
                if let Some(companion_name) = &layout.companion {
                    if let (Some(parent), Some(stem)) = (path.parent(), path.file_stem()) {
                        let companion = parent.join(stem).join(companion_name);
                        if checked_path(&anchor_base, &root, &companion, true)?.is_some() {
                            if let Err(error) = walk_companion_dir(
                                &anchor_base,
                                &root,
                                &companion,
                                layout,
                                &mut files,
                                &mut revisions,
                                cancel,
                            ) {
                                if error.code == "cancelled" {
                                    return Err(error);
                                }
                                let rel = mirror_relative_key(&layout.relative, &root, &companion)?;
                                partial.insert(rel.clone());
                                unread.insert(rel);
                            }
                        }
                    }
                }
            }
            if files.len() > MAX_FILES {
                return Err(RpcError::new(
                    "limit_exceeded",
                    "history export exceeds file limit",
                ));
            }
        }
    }

    let fingerprint = compute_fingerprint(layout, &revisions)?;
    if !previous.is_empty() && fingerprint == previous && unread.is_empty() {
        drop(source_db);
        return RpcResponse::json(HistoryExportResult {
            status: "unchanged".to_owned(),
            fingerprint,
            partial: Vec::new(),
            unread: Vec::new(),
        });
    }
    if files.is_empty() && partial.is_empty() && unread.is_empty() {
        return RpcResponse::json(HistoryExportResult {
            status: "exported".to_owned(),
            fingerprint,
            partial: Vec::new(),
            unread: Vec::new(),
        });
    }

    // Only this private temporary directory is written. Source databases remain strictly read-only.
    let temporary = tempfile::Builder::new()
        .prefix("cliora-history-export-")
        .tempdir()
        .map_err(|error| {
            RpcError::new(
                "history_export_failed",
                format!("Failed creating temporary history export dir: {error}"),
            )
        })?;

    let mut exports: Vec<(String, PathBuf, usize)> = Vec::new();
    let sqlite_index_path = layout
        .sqlite
        .as_ref()
        .map(|sq| join_relative(&root, &sq.index));

    // The index is required to discover every SQLite-backed session. Reserve its
    // bytes before optional transcripts or usage snapshots consume the budget.
    let mut ordered: Vec<_> = files.iter().collect();
    if sqlite_index_path.is_some() {
        ordered.sort_by_key(|(_, entry)| (
            sqlite_index_path.as_ref() != Some(&entry.path),
            entry.database,
            std::cmp::Reverse(entry.modified),
        ));
    }
    for (number, (relative, entry)) in ordered.into_iter().enumerate() {
        cancel.check()?;
        let mut exported_path = entry.path.clone();
        let mut size = entry.size as usize;

        if entry.database {
            let dest = temporary.path().join(format!("{number}.db"));
            let is_primary_index = source_db.is_some()
                && sqlite_index_path.as_deref() == Some(entry.path.as_path());
            if is_primary_index {
                let db = source_db.as_ref().expect("checked is_some");
                snapshot_db(
                    db,
                    &dest,
                    selection.as_deref(),
                    &selected_ids,
                    layout,
                    cancel,
                )?;
            } else {
                let optional_result = (|| -> Result<(), RpcError> {
                    let conn = open_readonly_db(&anchor_base, &root, &entry.path)?;
                    if layout.sqlite.is_some() {
                        snapshot_db(&conn, &dest, None, &BTreeSet::new(), layout, cancel)?;
                    } else {
                        let (cat_ids, cat_tables) = select_tables(&conn, &layout.catalogs, cancel)?;
                        snapshot_db(&conn, &dest, Some(&cat_tables), &cat_ids, layout, cancel)?;
                    }
                    Ok(())
                })();
                match optional_result {
                    Ok(()) => {}
                    Err(error) if error.code == "cancelled" => return Err(error),
                    Err(_) => {
                        // Optional title/usage material never hides readable transcripts.
                        partial.insert(relative.clone());
                        unread.insert(relative.clone());
                        continue;
                    }
                }
            }
            size = fs::metadata(&dest)
                .map_err(|error| {
                    RpcError::new(
                        "history_export_failed",
                        format!("Failed reading snapshot metadata: {error}"),
                    )
                })?
                .len() as usize;
            exported_path = dest;
        }

        if size > FILE_CAP {
            let is_jsonl = entry
                .path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("jsonl"));
            if !is_jsonl {
                return Err(RpcError::new(
                    "limit_exceeded",
                    "history catalog exceeds byte limit",
                ));
            }
            let clipped = temporary.path().join(format!("{number}.jsonl"));
            clip_oversized_jsonl(&entry.path, &clipped, size as u64, cancel)?;
            size = fs::metadata(&clipped)
                .map_err(|error| {
                    RpcError::new(
                        "history_export_failed",
                        format!("Failed reading clipped jsonl metadata: {error}"),
                    )
                })?
                .len() as usize;
            exported_path = clipped;
            partial.insert(relative.clone());
        }

        if size > budget {
            partial.insert(relative.clone());
            continue;
        }
        budget -= size;
        exports.push((relative.clone(), exported_path, size));
    }

    drop(source_db);

    let compressed = build_gzip_archive(&exports, cancel)?;
    if compressed.len() > MAX_COMPRESSED_ARCHIVE {
        return Err(RpcError::new(
            "limit_exceeded",
            "Compressed history archive exceeds frame limit",
        ));
    }

    RpcResponse::with_binary(
        HistoryExportResult {
            status: "exported".to_owned(),
            fingerprint,
            partial: partial.into_iter().collect(),
            unread: unread.into_iter().collect(),
        },
        compressed,
    )
}

#[derive(Clone, Debug, Eq, PartialEq, Ord, PartialOrd)]
enum CandidateRank {
    Path(String),
    Mtime(i64, String),
}

fn validate_layout(layout: &HistoryLayoutSpec, previous: &str) -> Result<(), RpcError> {
    if !valid_history_relative(&layout.relative)
        || layout.fallbacks.len() > 4
        || layout.fallbacks.iter().any(|p| !valid_history_relative(p))
        || previous.len() > 64
        || !previous.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(RpcError::invalid_path("Invalid history layout specification"));
    }
    if let Some(companion) = &layout.companion {
        if !valid_segment(companion) {
            return Err(RpcError::invalid_path("Invalid history companion segment"));
        }
    }
    if let Some(sqlite) = &layout.sqlite {
        if !valid_history_relative(&sqlite.index) {
            return Err(RpcError::invalid_path("Invalid history SQLite index path"));
        }
    }
    Ok(())
}

fn valid_segment(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
}

pub fn valid_history_relative(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && !value.starts_with('/')
        && !value.contains('\\')
        && value.split('/').all(|segment| {
            !segment.is_empty()
                && segment != "."
                && segment != ".."
                && segment
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
        })
}

fn join_relative(base: &Path, relative: &str) -> PathBuf {
    let mut out = base.to_path_buf();
    for segment in relative.split('/').filter(|s| !s.is_empty()) {
        out.push(segment);
    }
    out
}

fn normalized_relative_str(base: &Path, path: &Path) -> Result<String, RpcError> {
    let rel = path
        .strip_prefix(base)
        .map_err(|_| RpcError::invalid_path("history path escaped root"))?;
    let mut parts = Vec::new();
    for component in rel.components() {
        let s = component.as_os_str().to_string_lossy();
        if s.is_empty() || s == "." || s == ".." {
            return Err(RpcError::invalid_path("invalid history path"));
        }
        parts.push(s.into_owned());
    }
    Ok(parts.join("/"))
}

fn mirror_relative_key(layout_relative: &str, root: &Path, path: &Path) -> Result<String, RpcError> {
    let rel = normalized_relative_str(root, path)?;
    if rel.is_empty() {
        Ok(layout_relative.to_owned())
    } else {
        Ok(format!("{layout_relative}/{rel}"))
    }
}

fn checked_path(
    anchor_base: &Path,
    root: &Path,
    path: &Path,
    optional: bool,
) -> Result<Option<fs::Metadata>, RpcError> {
    if path.strip_prefix(root).is_err() {
        return Err(RpcError::invalid_path("history path escaped declared root"));
    }
    let rel = path
        .strip_prefix(anchor_base)
        .map_err(|_| RpcError::invalid_path("history path escaped anchor"))?;

    let mut current = anchor_base.to_path_buf();
    let mut last_meta: Option<fs::Metadata> = None;
    for component in rel.components() {
        let part = component.as_os_str().to_string_lossy();
        if part.is_empty() || part == "." || part == ".." {
            return Err(RpcError::invalid_path("invalid history path"));
        }
        current.push(component.as_os_str());
        match fs::symlink_metadata(&current) {
            Ok(meta) => {
                if is_symlink_or_reparse(&meta) {
                    return Err(RpcError::new(
                        "history_export_failed",
                        "history source is a symbolic link",
                    ));
                }
                last_meta = Some(meta);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if optional {
                    return Ok(None);
                }
                return Err(RpcError::new(
                    "history_export_failed",
                    format!("history source missing: {error}"),
                ));
            }
            Err(error) => {
                return Err(RpcError::new(
                    "history_export_failed",
                    format!("cannot inspect history path: {error}"),
                ));
            }
        }
    }
    Ok(last_meta)
}

fn metadata_stamp(meta: &fs::Metadata) -> [i64; 3] {
    let size = meta.len() as i64;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let mtime_ns = meta.mtime().saturating_mul(1_000_000_000) + meta.mtime_nsec();
        let ctime_ns = meta.ctime().saturating_mul(1_000_000_000) + meta.ctime_nsec();
        [size, mtime_ns, ctime_ns]
    }
    #[cfg(not(unix))]
    {
        let mtime_ns = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos() as i64)
            .unwrap_or(0);
        let ctime_ns = meta
            .created()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos() as i64)
            .unwrap_or(mtime_ns);
        [size, mtime_ns, ctime_ns]
    }
}

fn metadata_mtime_ns(meta: &fs::Metadata) -> i64 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        meta.mtime().saturating_mul(1_000_000_000) + meta.mtime_nsec()
    }
    #[cfg(not(unix))]
    {
        meta.modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos() as i64)
            .unwrap_or(0)
    }
}

fn stamp_path(
    anchor_base: &Path,
    root: &Path,
    path: &Path,
    revisions: &mut BTreeMap<String, Option<[i64; 3]>>,
) -> Result<Option<fs::Metadata>, RpcError> {
    let meta = checked_path(anchor_base, root, path, true)?;
    let key = normalized_relative_str(anchor_base, path)?;
    revisions.insert(key, meta.as_ref().map(metadata_stamp));
    Ok(meta)
}

fn stamp_wal_path(
    anchor_base: &Path,
    root: &Path,
    path: &Path,
    revisions: &mut BTreeMap<String, Option<[i64; 3]>>,
) -> Result<Option<fs::Metadata>, RpcError> {
    let meta = checked_path(anchor_base, root, path, true)?;
    let key = normalized_relative_str(anchor_base, path)?;
    let stamp = meta.as_ref().map(|m| {
        let size = m.len() as i64;
        let mtime_ns = metadata_mtime_ns(m);
        // SQLite's WAL open can touch `-wal` ctime (e.g. fchown/fchmod when
        // running as root) without modifying data. Hash the 32-byte WAL header
        // alongside size and mtime_ns so live WAL writes/resets always bust
        // the fingerprint while read-only opens never invalidate it.
        let mut header = [0u8; 32];
        let header_sig = File::open(path)
            .and_then(|mut f| f.read(&mut header))
            .map(|n| {
                let digest = Sha256::digest(&header[..n]);
                i64::from_be_bytes([
                    digest[0], digest[1], digest[2], digest[3], digest[4], digest[5], digest[6],
                    digest[7],
                ])
            })
            .unwrap_or(0);
        [size, mtime_ns, header_sig]
    });
    revisions.insert(key, stamp);
    Ok(meta)
}

fn wal_path(db_path: &Path) -> PathBuf {
    let mut os = db_path.as_os_str().to_os_string();
    os.push("-wal");
    PathBuf::from(os)
}

fn add_file(
    anchor_base: &Path,
    root: &Path,
    layout_relative: &str,
    path: &Path,
    database: bool,
    files: &mut BTreeMap<String, DiscoveredFile>,
    revisions: &mut BTreeMap<String, Option<[i64; 3]>>,
) -> Result<(), RpcError> {
    let Some(meta) = stamp_path(anchor_base, root, path, revisions)? else {
        return Ok(());
    };
    if !meta.is_file() {
        return Err(RpcError::new(
            "history_export_failed",
            "history source is not a regular file",
        ));
    }
    let key = mirror_relative_key(layout_relative, root, path)?;
    files.insert(
        key,
        DiscoveredFile {
            path: path.to_path_buf(),
            database,
            size: meta.len(),
            modified: meta.modified().ok(),
        },
    );
    if database {
        let wal = wal_path(path);
        stamp_wal_path(anchor_base, root, &wal, revisions)?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn walk_history_tree(
    anchor_base: &Path,
    root: &Path,
    dir: &Path,
    layout: &HistoryLayoutSpec,
    walked: &mut usize,
    files: &mut BTreeMap<String, DiscoveredFile>,
    revisions: &mut BTreeMap<String, Option<[i64; 3]>>,
    candidates: &mut Vec<(CandidateRank, PathBuf)>,
    cancel: &CancelToken,
) -> Result<(), RpcError> {
    cancel.check()?;
    let read_dir = fs::read_dir(dir).map_err(|error| {
        RpcError::new(
            "history_export_failed",
            format!("Failed reading history directory {}: {error}", dir.display()),
        )
    })?;
    let mut subdirs: Vec<PathBuf> = Vec::new();
    let mut entries: Vec<(String, PathBuf)> = Vec::new();
    for entry in read_dir {
        let entry = entry.map_err(|error| {
            RpcError::new(
                "history_export_failed",
                format!("Failed reading history entry: {error}"),
            )
        })?;
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        let meta = match fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(_) => continue,
        };
        if is_symlink_or_reparse(&meta) {
            continue;
        }
        if meta.is_dir() {
            subdirs.push(path);
        } else {
            entries.push((name, path));
        }
    }
    subdirs.sort();
    entries.sort_by(|a, b| a.0.cmp(&b.0));

    for (name, path) in entries {
        cancel.check()?;
        *walked += 1;
        if *walked > MAX_WALKED {
            return Err(RpcError::new(
                "limit_exceeded",
                "history tree exceeds discovery limit",
            ));
        }
        if layout.pinned.iter().any(|pat| fnmatch_case(&name, pat)) {
            let is_db = path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("db") || e.eq_ignore_ascii_case("sqlite"));
            add_file(
                anchor_base,
                root,
                &layout.relative,
                &path,
                is_db,
                files,
                revisions,
            )?;
        } else if layout.sessions.iter().any(|pat| fnmatch_case(&name, pat)) {
            if let Some(companion) = &layout.companion {
                if let Ok(rel) = path.strip_prefix(root) {
                    if rel
                        .components()
                        .any(|part| part.as_os_str().to_string_lossy() == companion.as_str())
                    {
                        continue;
                    }
                }
            }
            let Some(meta) = checked_path(anchor_base, root, &path, false)? else {
                continue;
            };
            let path_key = normalized_relative_str(anchor_base, &path)?;
            let rank = match layout.order {
                HistoryOrder::PathDesc => CandidateRank::Path(path_key),
                HistoryOrder::MtimeDesc => CandidateRank::Mtime(metadata_mtime_ns(&meta), path_key),
            };
            candidates.push((rank, path));
        }
    }

    for subdir in subdirs {
        walk_history_tree(
            anchor_base,
            root,
            &subdir,
            layout,
            walked,
            files,
            revisions,
            candidates,
            cancel,
        )?;
    }
    Ok(())
}

fn walk_companion_dir(
    anchor_base: &Path,
    root: &Path,
    dir: &Path,
    layout: &HistoryLayoutSpec,
    files: &mut BTreeMap<String, DiscoveredFile>,
    revisions: &mut BTreeMap<String, Option<[i64; 3]>>,
    cancel: &CancelToken,
) -> Result<(), RpcError> {
    cancel.check()?;
    let read_dir = fs::read_dir(dir).map_err(|error| {
        RpcError::new(
            "history_export_failed",
            format!("Failed reading companion directory: {error}"),
        )
    })?;
    let mut subdirs = Vec::new();
    let mut entries = Vec::new();
    for entry in read_dir {
        let entry = entry.map_err(|error| {
            RpcError::new(
                "history_export_failed",
                format!("Failed reading companion entry: {error}"),
            )
        })?;
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        let meta = match fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(_) => continue,
        };
        if is_symlink_or_reparse(&meta) {
            continue;
        }
        if meta.is_dir() {
            subdirs.push(path);
        } else {
            entries.push((name, path));
        }
    }
    subdirs.sort();
    entries.sort_by(|a, b| a.0.cmp(&b.0));

    for (name, path) in entries {
        cancel.check()?;
        if layout.sessions.iter().any(|pat| fnmatch_case(&name, pat)) {
            add_file(
                anchor_base,
                root,
                &layout.relative,
                &path,
                false,
                files,
                revisions,
            )?;
        }
    }
    for subdir in subdirs {
        walk_companion_dir(anchor_base, root, &subdir, layout, files, revisions, cancel)?;
    }
    Ok(())
}

fn quote_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn sqlite_readonly_uri(path: &Path) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let raw = path.to_string_lossy().replace('\\', "/");
    let mut encoded = String::with_capacity(raw.len() + 16);
    if raw.starts_with('/') {
        encoded.push_str("file://");
    } else {
        encoded.push_str("file:///");
    }
    for &byte in raw.as_bytes() {
        match byte {
            b'?' | b'#' | b'%' | b' ' | 0x00..=0x1F | 0x7F..=0xFF => {
                encoded.push('%');
                encoded.push(HEX[(byte >> 4) as usize] as char);
                encoded.push(HEX[(byte & 0x0F) as usize] as char);
            }
            other => encoded.push(other as char),
        }
    }
    encoded.push_str("?mode=ro");
    encoded
}

fn open_readonly_db(anchor_base: &Path, root: &Path, path: &Path) -> Result<Connection, RpcError> {
    checked_path(anchor_base, root, path, false)?;
    checked_path(anchor_base, root, &wal_path(path), true)?;

    let uri = sqlite_readonly_uri(path);
    let flags =
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let db = Connection::open_with_flags(&uri, flags).map_err(|error| {
        RpcError::new(
            "history_export_failed",
            format!("Failed opening read-only history DB: {error}"),
        )
    })?;
    let _ = db.busy_timeout(Duration::from_millis(500));
    let _ = db.set_limit(Limit::SQLITE_LIMIT_LENGTH, FILE_CAP as i32);
    db.execute_batch("PRAGMA query_only=ON; BEGIN;")
        .map_err(|error| {
            RpcError::new(
                "history_export_failed",
                format!("Failed starting read-only history snapshot: {error}"),
            )
        })?;
    Ok(db)
}

fn table_columns(db: &Connection, table: &str) -> Result<Vec<TableCol>, RpcError> {
    let sql = format!("PRAGMA table_info({})", quote_ident(table));
    let mut stmt = db.prepare(&sql).map_err(|error| {
        RpcError::new("history_export_failed", format!("PRAGMA table_info failed: {error}"))
    })?;
    let rows = stmt
        .query_map([], |row| {
            let name: String = row.get(1)?;
            let pk: i64 = row.get(5)?;
            Ok(TableCol { name, pk: pk != 0 })
        })
        .map_err(|error| {
            RpcError::new("history_export_failed", format!("PRAGMA table_info query failed: {error}"))
        })?;
    let mut cols = Vec::new();
    for col in rows {
        cols.push(col.map_err(|error| {
            RpcError::new("history_export_failed", format!("PRAGMA table_info row failed: {error}"))
        })?);
    }
    Ok(cols)
}

fn select_tables(
    db: &Connection,
    declarations: &[HistoryTableSpec],
    cancel: &CancelToken,
) -> Result<(BTreeSet<String>, Vec<SelectedTable>), RpcError> {
    let mut ids = BTreeSet::new();
    let mut selected = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    for decl in declarations {
        cancel.check()?;
        let cols = table_columns(db, &decl.name)?;
        if seen.contains(&decl.name) || cols.is_empty() {
            continue;
        }
        let col_names: HashSet<&str> = cols.iter().map(|c| c.name.as_str()).collect();
        if !decl
            .required_columns
            .iter()
            .all(|req| col_names.contains(req.as_str()))
        {
            continue;
        }
        if decl.link.is_some() {
            selected.push(SelectedTable {
                spec: decl.clone(),
                cols,
                rows: None,
            });
        } else {
            let mut stmt = db.prepare(&decl.query).map_err(|error| {
                RpcError::new(
                    "history_export_failed",
                    format!("History index query prepare failed: {error}"),
                )
            })?;
            let projected_names: Vec<String> = stmt
                .column_names()
                .into_iter()
                .map(str::to_owned)
                .collect();
            let orig_pk: HashMap<&str, bool> =
                cols.iter().map(|c| (c.name.as_str(), c.pk)).collect();
            let projected_cols: Vec<TableCol> = projected_names
                .iter()
                .map(|name| TableCol {
                    name: name.clone(),
                    pk: orig_pk.get(name.as_str()).copied().unwrap_or(false),
                })
                .collect();
            let id_col_index = decl
                .id
                .as_deref()
                .and_then(|id_name| projected_names.iter().position(|n| n == id_name));
            let col_count = projected_names.len();
            let has_limit = stmt.parameter_index(":limit").ok().flatten().is_some();

            let mut rows_out = Vec::new();
            let mut rows_cursor = if has_limit {
                stmt.query(rusqlite::named_params! { ":limit": SESSION_CAP as i64 })
            } else {
                stmt.query([])
            }
            .map_err(|error| {
                RpcError::new(
                    "history_export_failed",
                    format!("History index query failed: {error}"),
                )
            })?;

            while let Some(row) = rows_cursor.next().map_err(|error| {
                RpcError::new(
                    "history_export_failed",
                    format!("History index row read failed: {error}"),
                )
            })? {
                if rows_out.len().is_multiple_of(128) {
                    cancel.check()?;
                }
                let mut values = Vec::with_capacity(col_count);
                for idx in 0..col_count {
                    values.push(row.get::<_, SqlValue>(idx).map_err(|error| {
                        RpcError::new(
                            "history_export_failed",
                            format!("History index value decode failed: {error}"),
                        )
                    })?);
                }
                if let Some(id_idx) = id_col_index {
                    if let SqlValue::Text(ref value) = values[id_idx] {
                        if valid_session_id(value) {
                            ids.insert(value.clone());
                        }
                    }
                }
                rows_out.push(values);
                if rows_out.len() > MAX_INDEX_ROWS {
                    return Err(RpcError::new(
                        "limit_exceeded",
                        "history index exceeds row limit",
                    ));
                }
            }

            selected.push(SelectedTable {
                spec: decl.clone(),
                cols: projected_cols,
                rows: Some(rows_out),
            });
        }
        seen.insert(decl.name.clone());
    }

    if !selected.iter().any(|t| t.spec.id.is_some()) {
        return Err(RpcError::new(
            "history_export_failed",
            "history database schema is not supported",
        ));
    }
    Ok((ids, selected))
}

fn valid_session_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && value != "."
        && value != ".."
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '.'))
}

fn sql_value_byte_len(value: &SqlValue) -> usize {
    match value {
        SqlValue::Text(s) => s.len(),
        SqlValue::Blob(b) => b.len(),
        SqlValue::Null | SqlValue::Integer(_) | SqlValue::Real(_) => 8,
    }
}

fn snapshot_db(
    source: &Connection,
    destination: &Path,
    selection: Option<&[SelectedTable]>,
    ids: &BTreeSet<String>,
    layout: &HistoryLayoutSpec,
    cancel: &CancelToken,
) -> Result<(), RpcError> {
    let output = Connection::open(destination).map_err(|error| {
        RpcError::new(
            "history_export_failed",
            format!("Failed creating snapshot DB: {error}"),
        )
    })?;
    output
        .execute_batch("PRAGMA page_size=4096; PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; BEGIN;")
        .map_err(|error| {
            RpcError::new(
                "history_export_failed",
                format!("Failed initializing snapshot DB: {error}"),
            )
        })?;

    if let Some(tables) = selection {
        for table in tables {
            copy_selected_table(source, &output, table, ids, cancel)?;
        }
    } else if let Some(sqlite) = &layout.sqlite {
        for table_name in &sqlite.file_tables {
            let cols = table_columns(source, table_name)?;
            if cols.is_empty() {
                continue;
            }
            copy_full_table(source, &output, table_name, &cols, cancel)?;
        }
    }

    output.execute_batch("COMMIT;").map_err(|error| {
        RpcError::new(
            "history_export_failed",
            format!("Failed committing snapshot DB: {error}"),
        )
    })?;
    drop(output);

    let final_size = fs::metadata(destination)
        .map_err(|error| {
            RpcError::new(
                "history_export_failed",
                format!("Failed inspecting snapshot DB size: {error}"),
            )
        })?
        .len() as usize;
    if final_size > FILE_CAP {
        return Err(RpcError::new(
            "limit_exceeded",
            "history database snapshot exceeds byte limit",
        ));
    }
    Ok(())
}

fn create_table_and_insert_sql(name: &str, cols: &[TableCol]) -> (String, String) {
    let quoted_cols: Vec<String> = cols.iter().map(|c| quote_ident(&c.name)).collect();
    let create = format!(
        "CREATE TABLE {} ({})",
        quote_ident(name),
        quoted_cols.join(",")
    );
    let placeholders = vec!["?"; cols.len()].join(",");
    let insert = format!(
        "INSERT INTO {} VALUES ({placeholders})",
        quote_ident(name)
    );
    (create, insert)
}

fn create_table_indexes(output: &Connection, spec: &HistoryTableSpec, cols: &[TableCol]) -> Result<(), RpcError> {
    let mut indexed: Vec<String> = Vec::new();
    for col in cols {
        if col.pk && !indexed.contains(&col.name) {
            indexed.push(col.name.clone());
        }
    }
    if let Some(id) = &spec.id {
        if !indexed.contains(id) {
            indexed.push(id.clone());
        }
    }
    if let Some(link) = &spec.link {
        if !indexed.contains(link) {
            indexed.push(link.clone());
        }
    }
    for (idx, col_name) in indexed.into_iter().enumerate() {
        let idx_name = format!("{}_history_{idx}", spec.name);
        let sql = format!(
            "CREATE INDEX {} ON {} ({})",
            quote_ident(&idx_name),
            quote_ident(&spec.name),
            quote_ident(&col_name)
        );
        output.execute(&sql, []).map_err(|error| {
            RpcError::new(
                "history_export_failed",
                format!("Failed creating index on snapshot DB: {error}"),
            )
        })?;
    }
    Ok(())
}

fn check_output_page_cap(output: &Connection) -> Result<(), RpcError> {
    let pages: i64 = output
        .query_row("PRAGMA page_count", [], |row| row.get(0))
        .map_err(|error| {
            RpcError::new(
                "history_export_failed",
                format!("PRAGMA page_count failed: {error}"),
            )
        })?;
    if (pages as usize).saturating_mul(4096) > FILE_CAP {
        return Err(RpcError::new(
            "limit_exceeded",
            "history database snapshot exceeds byte limit",
        ));
    }
    Ok(())
}

fn copy_selected_table(
    source: &Connection,
    output: &Connection,
    table: &SelectedTable,
    ids: &BTreeSet<String>,
    cancel: &CancelToken,
) -> Result<(), RpcError> {
    let (create_sql, insert_sql) = create_table_and_insert_sql(&table.spec.name, &table.cols);
    output.execute(&create_sql, []).map_err(|error| {
        RpcError::new(
            "history_export_failed",
            format!("Failed creating table {}: {error}", table.spec.name),
        )
    })?;

    let mut insert_stmt = output.prepare(&insert_sql).map_err(|error| {
        RpcError::new(
            "history_export_failed",
            format!("Failed preparing insert for {}: {error}", table.spec.name),
        )
    })?;

    let mut count = 0usize;
    let mut total_bytes = 0usize;
    let mut batch_bytes = 0usize;

    if let Some(preloaded) = &table.rows {
        for row in preloaded {
            let row_bytes: usize = row.iter().map(sql_value_byte_len).sum();
            total_bytes = total_bytes.saturating_add(row_bytes);
            batch_bytes = batch_bytes.saturating_add(row_bytes);
            if total_bytes > FILE_CAP {
                return Err(RpcError::new(
                    "limit_exceeded",
                    "history database snapshot exceeds byte limit",
                ));
            }
            count += 1;
            if count > MAX_TABLE_ROWS {
                return Err(RpcError::new(
                    "limit_exceeded",
                    "history database exceeds row limit",
                ));
            }
            insert_stmt
                .execute(rusqlite::params_from_iter(row.iter()))
                .map_err(|error| {
                    RpcError::new(
                        "history_export_failed",
                        format!("Failed inserting snapshot row: {error}"),
                    )
                })?;
            if count.is_multiple_of(128) || batch_bytes >= 1024 * 1024 {
                cancel.check()?;
                batch_bytes = 0;
                check_output_page_cap(output)?;
            }
        }
    } else {
        if ids.is_empty() {
            return Ok(());
        }
        let link_col = table.spec.link.as_deref().unwrap_or("");
        let placeholders = vec!["?"; ids.len()].join(",");
        let extra_where = if table.spec.query.is_empty() {
            String::new()
        } else {
            format!(" AND ({})", table.spec.query)
        };
        let query = format!(
            "SELECT * FROM {} WHERE {} IN ({placeholders}){extra_where} ORDER BY rowid",
            quote_ident(&table.spec.name),
            quote_ident(link_col)
        );
        let mut stmt = source.prepare(&query).map_err(|error| {
            RpcError::new(
                "history_export_failed",
                format!("Failed preparing linked table query: {error}"),
            )
        })?;
        let col_count = table.cols.len();
        let mut cursor = stmt
            .query(rusqlite::params_from_iter(ids.iter()))
            .map_err(|error| {
                RpcError::new(
                    "history_export_failed",
                    format!("Failed querying linked table: {error}"),
                )
            })?;

        while let Some(row) = cursor.next().map_err(|error| {
            RpcError::new(
                "history_export_failed",
                format!("Failed reading linked row: {error}"),
            )
        })? {
            let mut values = Vec::with_capacity(col_count);
            let mut row_bytes = 0usize;
            for idx in 0..col_count {
                let value = row.get::<_, SqlValue>(idx).map_err(|error| {
                    RpcError::new(
                        "history_export_failed",
                        format!("Failed decoding linked value: {error}"),
                    )
                })?;
                row_bytes = row_bytes.saturating_add(sql_value_byte_len(&value));
                values.push(value);
            }
            total_bytes = total_bytes.saturating_add(row_bytes);
            batch_bytes = batch_bytes.saturating_add(row_bytes);
            if total_bytes > FILE_CAP {
                return Err(RpcError::new(
                    "limit_exceeded",
                    "history database snapshot exceeds byte limit",
                ));
            }
            count += 1;
            if count > MAX_TABLE_ROWS {
                return Err(RpcError::new(
                    "limit_exceeded",
                    "history database exceeds row limit",
                ));
            }
            insert_stmt
                .execute(rusqlite::params_from_iter(values.iter()))
                .map_err(|error| {
                    RpcError::new(
                        "history_export_failed",
                        format!("Failed inserting linked row: {error}"),
                    )
                })?;
            if count.is_multiple_of(128) || batch_bytes >= 1024 * 1024 {
                cancel.check()?;
                batch_bytes = 0;
                check_output_page_cap(output)?;
            }
        }
    }

    drop(insert_stmt);
    create_table_indexes(output, &table.spec, &table.cols)?;
    Ok(())
}

fn copy_full_table(
    source: &Connection,
    output: &Connection,
    table_name: &str,
    cols: &[TableCol],
    cancel: &CancelToken,
) -> Result<(), RpcError> {
    let (create_sql, insert_sql) = create_table_and_insert_sql(table_name, cols);
    output.execute(&create_sql, []).map_err(|error| {
        RpcError::new(
            "history_export_failed",
            format!("Failed creating file table {table_name}: {error}"),
        )
    })?;
    let mut insert_stmt = output.prepare(&insert_sql).map_err(|error| {
        RpcError::new(
            "history_export_failed",
            format!("Failed preparing file table insert: {error}"),
        )
    })?;
    let query = format!("SELECT * FROM {} ORDER BY rowid", quote_ident(table_name));
    let mut stmt = source.prepare(&query).map_err(|error| {
        RpcError::new(
            "history_export_failed",
            format!("Failed preparing file table query: {error}"),
        )
    })?;
    let col_count = cols.len();
    let mut cursor = stmt.query([]).map_err(|error| {
        RpcError::new(
            "history_export_failed",
            format!("Failed querying file table: {error}"),
        )
    })?;

    let mut count = 0usize;
    let mut total_bytes = 0usize;
    let mut batch_bytes = 0usize;
    while let Some(row) = cursor.next().map_err(|error| {
        RpcError::new(
            "history_export_failed",
            format!("Failed reading file table row: {error}"),
        )
    })? {
        let mut values = Vec::with_capacity(col_count);
        let mut row_bytes = 0usize;
        for idx in 0..col_count {
            let value = row.get::<_, SqlValue>(idx).map_err(|error| {
                RpcError::new(
                    "history_export_failed",
                    format!("Failed decoding file table value: {error}"),
                )
            })?;
            row_bytes = row_bytes.saturating_add(sql_value_byte_len(&value));
            values.push(value);
        }
        total_bytes = total_bytes.saturating_add(row_bytes);
        batch_bytes = batch_bytes.saturating_add(row_bytes);
        if total_bytes > FILE_CAP {
            return Err(RpcError::new(
                "limit_exceeded",
                "history database snapshot exceeds byte limit",
            ));
        }
        count += 1;
        if count > MAX_TABLE_ROWS {
            return Err(RpcError::new(
                "limit_exceeded",
                "history database exceeds row limit",
            ));
        }
        insert_stmt
            .execute(rusqlite::params_from_iter(values.iter()))
            .map_err(|error| {
                RpcError::new(
                    "history_export_failed",
                    format!("Failed inserting file table row: {error}"),
                )
            })?;
        if count.is_multiple_of(128) || batch_bytes >= 1024 * 1024 {
            cancel.check()?;
            batch_bytes = 0;
            check_output_page_cap(output)?;
        }
    }
    drop(insert_stmt);
    let dummy_spec = HistoryTableSpec {
        name: table_name.to_owned(),
        query: String::new(),
        required_columns: Vec::new(),
        id: None,
        link: None,
    };
    create_table_indexes(output, &dummy_spec, cols)?;
    Ok(())
}

fn clip_oversized_jsonl(
    original_path: &Path,
    target_path: &Path,
    size: u64,
    cancel: &CancelToken,
) -> Result<(), RpcError> {
    let mut original = File::open(original_path).map_err(|error| {
        RpcError::new(
            "history_export_failed",
            format!("Failed opening oversized jsonl: {error}"),
        )
    })?;
    let mut target = File::create(target_path).map_err(|error| {
        RpcError::new(
            "history_export_failed",
            format!("Failed creating clipped jsonl: {error}"),
        )
    })?;

    let mut head_buf = vec![0u8; JSONL_HEAD_CAP.min(size as usize)];
    let head_read = original.read(&mut head_buf).map_err(|error| {
        RpcError::new(
            "history_export_failed",
            format!("Failed reading jsonl head: {error}"),
        )
    })?;
    head_buf.truncate(head_read);
    let head_end = head_buf
        .iter()
        .rposition(|b| *b == b'\n')
        .map(|pos| pos + 1)
        .unwrap_or(0);
    target.write_all(&head_buf[..head_end]).map_err(|error| {
        RpcError::new(
            "history_export_failed",
            format!("Failed writing jsonl head: {error}"),
        )
    })?;

    let tail_budget = (FILE_CAP - head_end) as u64;
    let seek_pos = (head_end as u64).max(size.saturating_sub(tail_budget));
    original.seek(SeekFrom::Start(seek_pos)).map_err(|error| {
        RpcError::new(
            "history_export_failed",
            format!("Failed seeking jsonl tail: {error}"),
        )
    })?;

    let mut reader = BufReader::new(original);
    let mut discard = Vec::new();
    let _ = reader.read_until(b'\n', &mut discard).map_err(|error| {
        RpcError::new(
            "history_export_failed",
            format!("Failed aligning jsonl tail line: {error}"),
        )
    })?;

    let pos_after = reader.stream_position().map_err(|error| {
        RpcError::new(
            "history_export_failed",
            format!("Failed reading jsonl position: {error}"),
        )
    })?;
    let mut remaining = size.saturating_sub(pos_after);
    let mut chunk = [0u8; 65_536];
    while remaining > 0 {
        cancel.check()?;
        let to_read = (remaining as usize).min(chunk.len());
        let n = reader.read(&mut chunk[..to_read]).map_err(|error| {
            RpcError::new(
                "history_export_failed",
                format!("Failed reading jsonl tail: {error}"),
            )
        })?;
        if n == 0 {
            return Err(RpcError::new(
                "history_export_failed",
                "history source changed during export",
            ));
        }
        target.write_all(&chunk[..n]).map_err(|error| {
            RpcError::new(
                "history_export_failed",
                format!("Failed writing jsonl tail: {error}"),
            )
        })?;
        remaining -= n as u64;
    }
    Ok(())
}

fn build_gzip_archive(
    exports: &[(String, PathBuf, usize)],
    cancel: &CancelToken,
) -> Result<Vec<u8>, RpcError> {
    let mut encoder = GzBuilder::new()
        .mtime(0)
        .write(Vec::new(), Compression::fast());
    let mut chunk = [0u8; 65_536];

    for (relative, path, size) in exports {
        cancel.check()?;
        let header = format!("F\n{relative}\n{size}\n");
        encoder.write_all(header.as_bytes()).map_err(|error| {
            RpcError::new(
                "history_export_failed",
                format!("Failed writing archive header: {error}"),
            )
        })?;
        let mut source = File::open(path).map_err(|error| {
            RpcError::new(
                "history_export_failed",
                format!("Failed opening exported file: {error}"),
            )
        })?;
        let mut remaining = *size;
        while remaining > 0 {
            cancel.check()?;
            let to_read = remaining.min(chunk.len());
            let n = source.read(&mut chunk[..to_read]).map_err(|error| {
                RpcError::new(
                    "history_export_failed",
                    format!("Failed reading exported file: {error}"),
                )
            })?;
            if n == 0 {
                return Err(RpcError::new(
                    "history_export_failed",
                    "history source changed during export",
                ));
            }
            encoder.write_all(&chunk[..n]).map_err(|error| {
                RpcError::new(
                    "history_export_failed",
                    format!("Failed compressing exported file: {error}"),
                )
            })?;
            remaining -= n;
        }
    }

    encoder.write_all(b"Z\n").map_err(|error| {
        RpcError::new(
            "history_export_failed",
            format!("Failed writing archive terminator: {error}"),
        )
    })?;
    encoder.finish().map_err(|error| {
        RpcError::new(
            "history_export_failed",
            format!("Failed finishing gzip archive: {error}"),
        )
    })
}

fn compute_fingerprint(
    layout: &HistoryLayoutSpec,
    revisions: &BTreeMap<String, Option<[i64; 3]>>,
) -> Result<String, RpcError> {
    let canonical = serde_json::to_vec(&(layout, revisions)).map_err(|error| {
        RpcError::new(
            "history_export_failed",
            format!("Failed computing history fingerprint: {error}"),
        )
    })?;
    Ok(format!("{:x}", Sha256::digest(&canonical)))
}

/// Case-sensitive glob matcher compatible with Python's `fnmatch.fnmatchcase`
/// supporting `*`, `?`, and `[...]` / `[!...]`.
pub fn fnmatch_case(text: &str, pattern: &str) -> bool {
    let t: Vec<char> = text.chars().collect();
    let p: Vec<char> = pattern.chars().collect();
    fnmatch_slice(&t, &p)
}

fn fnmatch_slice(text: &[char], pattern: &[char]) -> bool {
    let mut ti = 0usize;
    let mut pi = 0usize;
    let mut star_pi: Option<usize> = None;
    let mut star_ti: usize = 0;

    while ti < text.len() {
        if pi < pattern.len() && pattern[pi] == '*' {
            star_pi = Some(pi);
            pi += 1;
            star_ti = ti;
        } else if pi < pattern.len() && pattern[pi] == '?' {
            pi += 1;
            ti += 1;
        } else if pi < pattern.len() && pattern[pi] == '[' {
            if let Some((matched, next_pi)) = match_char_class(text[ti], &pattern[pi..]) {
                if matched {
                    ti += 1;
                    pi += next_pi;
                    continue;
                }
            } else if text[ti] == '[' {
                ti += 1;
                pi += 1;
                continue;
            }
            if let Some(sp) = star_pi {
                pi = sp + 1;
                star_ti += 1;
                ti = star_ti;
            } else {
                return false;
            }
        } else if pi < pattern.len() && pattern[pi] == text[ti] {
            pi += 1;
            ti += 1;
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }

    while pi < pattern.len() && pattern[pi] == '*' {
        pi += 1;
    }
    pi == pattern.len()
}

fn match_char_class(ch: char, pat: &[char]) -> Option<(bool, usize)> {
    // pat[0] == '['
    let mut i = 1usize;
    let negate = if i < pat.len() && (pat[i] == '!' || pat[i] == '^') {
        i += 1;
        true
    } else {
        false
    };
    let start = i;
    let mut matched = false;
    while i < pat.len() {
        if pat[i] == ']' && i > start {
            return Some((if negate { !matched } else { matched }, i + 1));
        }
        if i + 2 < pat.len() && pat[i + 1] == '-' && pat[i + 2] != ']' {
            if ch >= pat[i] && ch <= pat[i + 2] {
                matched = true;
            }
            i += 3;
        } else {
            if ch == pat[i] {
                matched = true;
            }
            i += 1;
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::read::GzDecoder;

    fn decode_gzip_entries(compressed: &[u8]) -> BTreeMap<String, Vec<u8>> {
        let mut raw = Vec::new();
        GzDecoder::new(compressed).read_to_end(&mut raw).unwrap();
        let mut out = BTreeMap::new();
        let mut rest = raw.as_slice();
        loop {
            if rest.is_empty() || rest.starts_with(b"Z\n") {
                break;
            }
            assert!(rest.starts_with(b"F\n"));
            rest = &rest[2..];
            let p_end = rest.iter().position(|b| *b == b'\n').unwrap();
            let path = std::str::from_utf8(&rest[..p_end]).unwrap().to_owned();
            rest = &rest[p_end + 1..];
            let s_end = rest.iter().position(|b| *b == b'\n').unwrap();
            let size: usize = std::str::from_utf8(&rest[..s_end]).unwrap().parse().unwrap();
            rest = &rest[s_end + 1..];
            out.insert(path, rest[..size].to_vec());
            rest = &rest[size..];
        }
        out
    }

    #[test]
    fn fnmatch_supports_wildcards_and_classes() {
        assert!(fnmatch_case("rollout-2026.jsonl", "rollout-*.jsonl"));
        assert!(!fnmatch_case("other.jsonl", "rollout-*.jsonl"));
        assert!(fnmatch_case("state_5.sqlite", "state_?.sqlite"));
        assert!(fnmatch_case("state_5.sqlite", "state_[0-9].sqlite"));
        assert!(!fnmatch_case("state_a.sqlite", "state_[0-9].sqlite"));
        assert!(fnmatch_case("state_a.sqlite", "state_[!0-9].sqlite"));
    }

    #[test]
    fn sqlite_wal_projection_reuses_unchanged_fingerprint_and_falls_back() {
        let home = tempfile::tempdir().unwrap();
        let env = HostEnv::with_home(home.path().to_path_buf());
        let root = home.path().join(".gemini/antigravity-cli");
        fs::create_dir_all(root.join("conversations")).unwrap();
        fs::create_dir_all(root.join("brain/fixture-id/.system_generated/logs")).unwrap();
        fs::write(root.join("antigravity-oauth-token"), "secret").unwrap();

        let db = Connection::open(root.join("conversation_summaries.db")).unwrap();
        db.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, unused_secret TEXT, last_modified_time TEXT);
             CREATE TABLE private_tokens (token TEXT);
             INSERT INTO conversation_summaries VALUES ('fixture-id', 'Initial WAL Title', 'secret', '2026-11-29 10:00:00+00:00');
             INSERT INTO private_tokens VALUES ('must never export');",
        )
        .unwrap();

        let conv_db = Connection::open(root.join("conversations/fixture-id.db")).unwrap();
        conv_db
            .execute_batch(
                "PRAGMA journal_mode=WAL;
                 CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
                 CREATE TABLE secret_table (v TEXT);
                 INSERT INTO gen_metadata VALUES (1, X'AABB');
                 INSERT INTO secret_table VALUES ('never');",
            )
            .unwrap();
        fs::write(
            root.join("brain/fixture-id/.system_generated/logs/transcript_full.jsonl"),
            "{\"type\":\"USER_INPUT\",\"content\":\"hello\"}\n",
        )
        .unwrap();

        let layout = HistoryLayoutSpec {
            anchor: PathAnchor::Home,
            relative: ".gemini/antigravity-cli".into(),
            fallbacks: vec![".gemini/antigravity".into()],
            pinned: vec![],
            sessions: vec![],
            companion: None,
            order: HistoryOrder::MtimeDesc,
            sqlite: Some(HistorySqliteSpec {
                index: "conversation_summaries.db".into(),
                tables: vec![HistoryTableSpec {
                    name: "conversation_summaries".into(),
                    query: "SELECT conversation_id, title, last_modified_time FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT :limit".into(),
                    required_columns: vec!["conversation_id".into(), "title".into()],
                    id: Some("conversation_id".into()),
                    link: None,
                }],
                files: vec![
                    "conversations/{id}.db".into(),
                    "brain/{id}/.system_generated/logs/transcript_full.jsonl".into(),
                ],
                file_tables: vec!["gen_metadata".into()],
            }),
            catalogs: vec![],
        };

        let cold = export_history(&env, &layout, "", &CancelToken::new()).unwrap();
        let cold_meta: HistoryExportResult = serde_json::from_value(cold.meta).unwrap();
        assert_eq!(cold_meta.status, "exported");
        assert!(cold_meta.unread.is_empty());
        assert!(cold_meta.partial.is_empty());

        let entries = decode_gzip_entries(&cold.binary);
        assert!(entries.contains_key(".gemini/antigravity-cli/conversation_summaries.db"));
        assert!(entries.contains_key(".gemini/antigravity-cli/conversations/fixture-id.db"));
        assert!(entries.contains_key(
            ".gemini/antigravity-cli/brain/fixture-id/.system_generated/logs/transcript_full.jsonl"
        ));
        assert!(!entries
            .keys()
            .any(|k| k.contains("antigravity-oauth-token")));

        // A transcript ahead of the index in lexical order used to consume the
        // last bytes and leave a valid archive with zero discoverable sessions.
        let index_name = ".gemini/antigravity-cli/conversation_summaries.db";
        let tight = export_with_budget(&env, &layout, "", entries[index_name].len(), &CancelToken::new()).unwrap();
        let limited = decode_gzip_entries(&tight.binary);
        assert_eq!(limited.len(), 1);
        assert!(limited.contains_key(index_name));
        assert!(!tight.meta["partial"].as_array().unwrap().is_empty());

        // Verify projected SQLite dropped private_tokens and unused_secret, and rebuilt index
        let verify_dir = tempfile::tempdir().unwrap();
        let copied_index = verify_dir.path().join("index.db");
        fs::write(
            &copied_index,
            &entries[".gemini/antigravity-cli/conversation_summaries.db"],
        )
        .unwrap();
        let copied = Connection::open(&copied_index).unwrap();
        assert_eq!(
            copied
                .query_row(
                    "SELECT title FROM conversation_summaries WHERE conversation_id='fixture-id'",
                    [],
                    |r| r.get::<_, String>(0)
                )
                .unwrap(),
            "Initial WAL Title"
        );
        assert!(copied
            .prepare("SELECT unused_secret FROM conversation_summaries")
            .is_err());
        assert_eq!(
            copied
                .query_row(
                    "SELECT count(*) FROM sqlite_master WHERE name='private_tokens'",
                    [],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap(),
            0
        );
        assert!(
            copied
                .query_row(
                    "SELECT count(*) FROM sqlite_master WHERE type='index'",
                    [],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap()
                >= 1
        );

        // Unchanged fingerprint fast-path
        let hot = export_history(&env, &layout, &cold_meta.fingerprint, &CancelToken::new()).unwrap();
        let hot_meta: HistoryExportResult = serde_json::from_value(hot.meta).unwrap();
        assert_eq!(hot_meta.status, "unchanged");
        assert!(hot.binary.is_empty());

        // Live WAL update changes fingerprint and is reflected immediately
        db.execute(
            "UPDATE conversation_summaries SET title='Updated in WAL'",
            [],
        )
        .unwrap();
        let changed =
            export_history(&env, &layout, &cold_meta.fingerprint, &CancelToken::new()).unwrap();
        let changed_meta: HistoryExportResult = serde_json::from_value(changed.meta).unwrap();
        assert_eq!(changed_meta.status, "exported");
        assert_ne!(changed_meta.fingerprint, cold_meta.fingerprint);

        // Close DBs and move to fallback root -> still mirrors into layout.relative
        drop(conv_db);
        drop(db);
        fs::rename(&root, home.path().join(".gemini/antigravity")).unwrap();
        let fallback_resp = export_history(&env, &layout, "", &CancelToken::new()).unwrap();
        let fallback_entries = decode_gzip_entries(&fallback_resp.binary);
        assert!(fallback_entries.contains_key(".gemini/antigravity-cli/conversation_summaries.db"));
    }

    #[test]
    fn oversized_jsonl_is_clipped_preserving_head_and_tail_with_partial_marker() {
        let home = tempfile::tempdir().unwrap();
        let env = HostEnv::with_home(home.path().to_path_buf());
        let root = home.path().join(".codex/sessions");
        fs::create_dir_all(&root).unwrap();
        let path = root.join("rollout-huge.jsonl");
        let mut f = File::create(&path).unwrap();
        f.write_all(b"{\"head\":true,\"id\":\"sess-1\"}\n").unwrap();
        let filler = vec![b'x'; 1024 * 1024];
        for _ in 0..13 {
            f.write_all(b"{\"pad\":\"").unwrap();
            f.write_all(&filler).unwrap();
            f.write_all(b"\"}\n").unwrap();
        }
        f.write_all(b"{\"tail\":true,\"done\":1}\n").unwrap();
        drop(f);

        let layout = HistoryLayoutSpec {
            anchor: PathAnchor::Home,
            relative: ".codex/sessions".into(),
            fallbacks: vec![],
            pinned: vec![],
            sessions: vec!["rollout-*.jsonl".into()],
            companion: None,
            order: HistoryOrder::PathDesc,
            sqlite: None,
            catalogs: vec![],
        };
        let resp = export_history(&env, &layout, "", &CancelToken::new()).unwrap();
        let meta: HistoryExportResult = serde_json::from_value(resp.meta).unwrap();
        assert_eq!(meta.status, "exported");
        assert_eq!(meta.partial, vec![".codex/sessions/rollout-huge.jsonl"]);
        let entries = decode_gzip_entries(&resp.binary);
        let body = &entries[".codex/sessions/rollout-huge.jsonl"];
        assert!(body.len() <= FILE_CAP);
        assert!(body.starts_with(b"{\"head\":true,\"id\":\"sess-1\"}\n"));
        assert!(body.ends_with(b"{\"tail\":true,\"done\":1}\n"));
    }

    #[test]
    fn unreadable_optional_catalog_keeps_transcripts_and_records_unread() {
        let home = tempfile::tempdir().unwrap();
        let env = HostEnv::with_home(home.path().to_path_buf());
        let root = home.path().join(".codex");
        fs::create_dir_all(root.join("sessions")).unwrap();
        fs::write(root.join("sessions/rollout-1.jsonl"), "{\"ok\":1}\n").unwrap();
        fs::write(root.join("state_5.sqlite"), "not a valid sqlite file").unwrap();

        let layout = HistoryLayoutSpec {
            anchor: PathAnchor::Home,
            relative: ".codex".into(),
            fallbacks: vec![],
            pinned: vec!["state_*.sqlite".into()],
            sessions: vec!["rollout-*.jsonl".into()],
            companion: None,
            order: HistoryOrder::MtimeDesc,
            sqlite: None,
            catalogs: vec![HistoryTableSpec {
                name: "threads".into(),
                query: "SELECT id, title FROM threads LIMIT :limit".into(),
                required_columns: vec!["id".into()],
                id: Some("id".into()),
                link: None,
            }],
        };

        let resp = export_history(&env, &layout, "", &CancelToken::new()).unwrap();
        let meta: HistoryExportResult = serde_json::from_value(resp.meta).unwrap();
        assert_eq!(meta.status, "exported");
        assert!(meta.unread.iter().any(|p| p.contains("state_5.sqlite")));
        let entries = decode_gzip_entries(&resp.binary);
        assert!(entries.contains_key(".codex/sessions/rollout-1.jsonl"));
    }

    #[cfg(unix)]
    #[test]
    fn symlink_in_history_root_is_rejected() {
        let home = tempfile::tempdir().unwrap();
        let env = HostEnv::with_home(home.path().to_path_buf());
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), home.path().join(".claude")).unwrap();

        let layout = HistoryLayoutSpec {
            anchor: PathAnchor::Home,
            relative: ".claude".into(),
            fallbacks: vec![],
            pinned: vec![],
            sessions: vec!["*.jsonl".into()],
            companion: None,
            order: HistoryOrder::MtimeDesc,
            sqlite: None,
            catalogs: vec![],
        };
        let err = export_history(&env, &layout, "", &CancelToken::new()).unwrap_err();
        assert!(err.message.contains("symbolic link"));
    }

    #[test]
    fn sqlite_readonly_uri_percent_encodes_non_ascii_utf8_and_exports_wal_db() {
        let uri = sqlite_readonly_uri(Path::new("/home/用户/测试 #1?%/opencode.db"));
        assert_eq!(
            uri,
            "file:///home/%E7%94%A8%E6%88%B7/%E6%B5%8B%E8%AF%95%20%231%3F%25/opencode.db?mode=ro"
        );
        let win_uri = sqlite_readonly_uri(Path::new("C:\\Users\\张三\\AppData\\opencode.db"));
        assert_eq!(
            win_uri,
            "file:///C:/Users/%E5%BC%A0%E4%B8%89/AppData/opencode.db?mode=ro"
        );

        let outer = tempfile::tempdir().unwrap();
        let home = outer.path().join("用户目录 #1");
        let root = home.join(".local/share/opencode");
        fs::create_dir_all(&root).unwrap();
        let db = Connection::open(root.join("opencode.db")).unwrap();
        db.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, time_updated INTEGER);
             INSERT INTO session_v2 VALUES ('s-utf8', '中文会话', 42);",
        )
        .unwrap();

        let env = HostEnv::with_home(home);
        let layout = HistoryLayoutSpec {
            anchor: PathAnchor::Home,
            relative: ".local/share/opencode".into(),
            fallbacks: vec![],
            pinned: vec![],
            sessions: vec!["opencode.db".into()],
            companion: None,
            order: HistoryOrder::MtimeDesc,
            sqlite: Some(HistorySqliteSpec {
                index: "opencode.db".into(),
                tables: vec![HistoryTableSpec {
                    name: "session_v2".into(),
                    query: "SELECT id, title, time_updated FROM session_v2 ORDER BY time_updated DESC LIMIT :limit".into(),
                    required_columns: vec!["id".into(), "title".into()],
                    id: Some("id".into()),
                    link: None,
                }],
                files: vec![],
                file_tables: vec![],
            }),
            catalogs: vec![],
        };
        let resp = export_history(&env, &layout, "", &CancelToken::new()).unwrap();
        let meta: HistoryExportResult = serde_json::from_value(resp.meta).unwrap();
        assert_eq!(meta.status, "exported");
        assert!(meta.unread.is_empty());
        let entries = decode_gzip_entries(&resp.binary);
        assert!(entries.contains_key(".local/share/opencode/opencode.db"));
    }
}
