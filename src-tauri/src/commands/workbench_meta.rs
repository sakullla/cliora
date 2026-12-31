//! Ordered workbench edits. A drag, restore, or batch archive is one writer
//! transaction. Keep the individual entry points for earlier desktop clients.
use super::*;
use rusqlite::Connection;
use std::collections::BTreeMap;

pub(super) fn list_workbench_compare_groups(
    conn: &Connection,
) -> Result<Vec<WorkbenchCompareGroupRecord>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, title, repository_root, adopted_candidate_id, data_json, created_at, updated_at
             FROM workbench_compare_groups
             ORDER BY updated_at DESC, created_at DESC, id
             LIMIT 50",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            let data_json: String = row.get(4)?;
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
                data_json,
                row.get::<_, i64>(5)?,
                row.get::<_, i64>(6)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        let (id, title, repository_root, adopted_candidate_id, data_json, created_at, updated_at) =
            row.map_err(|e| e.to_string())?;
        let data = serde_json::from_str(&data_json).unwrap_or_else(|_| default_json_object());
        out.push(WorkbenchCompareGroupRecord {
            id,
            title,
            repository_root,
            adopted_candidate_id,
            data,
            created_at,
            updated_at,
        });
    }
    Ok(out)
}

pub(super) fn list_workbench_session_meta(
    conn: &Connection,
) -> Result<Vec<WorkbenchSessionMetaRecord>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT session_id, starred, pinned, sort_order, archived, custom_name,
                    parent_session_id, fork_anchor_id, handoff_source_id, meta_json, updated_at
             FROM workbench_session_meta
             ORDER BY archived ASC, pinned DESC, sort_order ASC, updated_at DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            let meta_json: String = row.get(9)?;
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)? != 0,
                row.get::<_, i64>(2)? != 0,
                row.get::<_, Option<i64>>(3)?,
                row.get::<_, i64>(4)? != 0,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, Option<String>>(6)?,
                row.get::<_, Option<String>>(7)?,
                row.get::<_, Option<String>>(8)?,
                meta_json,
                row.get::<_, i64>(10)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        let (
            session_id,
            starred,
            pinned,
            sort_order,
            archived,
            custom_name,
            parent_session_id,
            fork_anchor_id,
            handoff_source_id,
            meta_json,
            updated_at,
        ) = row.map_err(|e| e.to_string())?;
        let meta = serde_json::from_str(&meta_json).unwrap_or_else(|_| default_json_object());
        out.push(WorkbenchSessionMetaRecord {
            session_id,
            starred,
            pinned,
            sort_order,
            archived,
            custom_name,
            parent_session_id,
            fork_anchor_id,
            handoff_source_id,
            meta,
            updated_at,
        });
    }
    Ok(out)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkbenchMetaSnapshot {
    compare_groups: Vec<WorkbenchCompareGroupRecord>,
    session_meta: Vec<WorkbenchSessionMetaRecord>,
    legacy_migrated: bool,
}

fn snapshot(db: &Database) -> Result<WorkbenchMetaSnapshot, String> {
    db.with_read_connection(|conn| {
        let legacy_migrated = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM app_settings WHERE key = ?1)",
                [WORKBENCH_LEGACY_MIGRATED_KEY],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        Ok(WorkbenchMetaSnapshot {
            compare_groups: list_workbench_compare_groups(conn)?,
            session_meta: list_workbench_session_meta(conn)?,
            legacy_migrated,
        })
    })
}

#[tauri::command]
pub(crate) async fn read_workbench_meta(app: AppHandle) -> Result<WorkbenchMetaSnapshot, ApiError> {
    database_blocking(&app, |db| snapshot(db).map_err(native_error)).await
}

pub(super) fn save_workbench_compare_group(
    conn: &Connection,
    mut group: WorkbenchCompareGroupRecord,
) -> Result<WorkbenchCompareGroupRecord, String> {
    let id = group.id.trim().to_owned();
    if id.is_empty() || id.len() > 128 {
        return Err("对比分组 ID 无效".into());
    }
    group.id = id;
    let now = crate::team::store::now_ms();
    if group.created_at <= 0 {
        group.created_at = now;
    }
    group.updated_at = now;
    let data_json = serde_json::to_string(&group.data).map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO workbench_compare_groups
           (id, title, repository_root, adopted_candidate_id, data_json, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           repository_root = excluded.repository_root,
           adopted_candidate_id = excluded.adopted_candidate_id,
           data_json = excluded.data_json,
           updated_at = excluded.updated_at",
        rusqlite::params![
            group.id,
            group.title,
            group.repository_root,
            group.adopted_candidate_id,
            data_json,
            group.created_at,
            group.updated_at,
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(group)
}

pub(super) fn upsert_workbench_session_meta(
    conn: &Connection,
    patch: WorkbenchSessionMetaPatch,
) -> Result<WorkbenchSessionMetaRecord, String> {
    use rusqlite::OptionalExtension;
    let session_id = patch.session_id.trim().to_owned();
    if session_id.is_empty() || session_id.len() > 256 {
        return Err("会话元数据 ID 无效".into());
    }
    let now = crate::team::store::now_ms();
    let existing: Option<WorkbenchSessionMetaRecord> = conn
        .query_row(
            "SELECT session_id, starred, pinned, sort_order, archived, custom_name,
                    parent_session_id, fork_anchor_id, handoff_source_id, meta_json, updated_at
             FROM workbench_session_meta WHERE session_id = ?1",
            [&session_id],
            |row| {
                let meta_json: String = row.get(9)?;
                Ok(WorkbenchSessionMetaRecord {
                    session_id: row.get(0)?,
                    starred: row.get::<_, i64>(1)? != 0,
                    pinned: row.get::<_, i64>(2)? != 0,
                    sort_order: row.get(3)?,
                    archived: row.get::<_, i64>(4)? != 0,
                    custom_name: row.get(5)?,
                    parent_session_id: row.get(6)?,
                    fork_anchor_id: row.get(7)?,
                    handoff_source_id: row.get(8)?,
                    meta: serde_json::from_str(&meta_json)
                        .unwrap_or_else(|_| default_json_object()),
                    updated_at: row.get(10)?,
                })
            },
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let mut next = existing.unwrap_or(WorkbenchSessionMetaRecord {
        session_id: session_id.clone(),
        starred: false,
        pinned: false,
        sort_order: None,
        archived: false,
        custom_name: None,
        parent_session_id: None,
        fork_anchor_id: None,
        handoff_source_id: None,
        meta: default_json_object(),
        updated_at: now,
    });
    if let Some(v) = patch.starred {
        next.starred = v;
    }
    if let Some(v) = patch.pinned {
        next.pinned = v;
    }
    if let Some(v) = patch.sort_order {
        next.sort_order = v;
    }
    if let Some(v) = patch.archived {
        next.archived = v;
    }
    if let Some(v) = patch.custom_name {
        next.custom_name = v.and_then(|s| {
            let t = s.trim();
            (!t.is_empty()).then(|| t.to_owned())
        });
    }
    if let Some(v) = patch.parent_session_id {
        next.parent_session_id = v.and_then(|s| {
            let t = s.trim();
            (!t.is_empty()).then(|| t.to_owned())
        });
    }
    if let Some(v) = patch.fork_anchor_id {
        next.fork_anchor_id = v.and_then(|s| {
            let t = s.trim();
            (!t.is_empty()).then(|| t.to_owned())
        });
    }
    if let Some(v) = patch.handoff_source_id {
        next.handoff_source_id = v.and_then(|s| {
            let t = s.trim();
            (!t.is_empty()).then(|| t.to_owned())
        });
    }
    if let Some(v) = patch.meta {
        next.meta = if v.is_object() {
            v
        } else {
            default_json_object()
        };
    }
    next.updated_at = now;
    let meta_json = serde_json::to_string(&next.meta).map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO workbench_session_meta
           (session_id, starred, pinned, sort_order, archived, custom_name,
            parent_session_id, fork_anchor_id, handoff_source_id, meta_json, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(session_id) DO UPDATE SET
           starred = excluded.starred,
           pinned = excluded.pinned,
           sort_order = excluded.sort_order,
           archived = excluded.archived,
           custom_name = excluded.custom_name,
           parent_session_id = excluded.parent_session_id,
           fork_anchor_id = excluded.fork_anchor_id,
           handoff_source_id = excluded.handoff_source_id,
           meta_json = excluded.meta_json,
           updated_at = excluded.updated_at",
        rusqlite::params![
            next.session_id,
            i64::from(next.starred),
            i64::from(next.pinned),
            next.sort_order,
            i64::from(next.archived),
            next.custom_name,
            next.parent_session_id,
            next.fork_anchor_id,
            next.handoff_source_id,
            meta_json,
            next.updated_at,
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(next)
}

#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum WorkbenchEdit {
    Patch { meta: WorkbenchSessionMetaPatch },
    Restore { restored: BTreeMap<String, String> },
    SaveGroup { group: WorkbenchCompareGroupRecord },
    DeleteGroup { id: String },
}

fn restore(conn: &Connection, restored: BTreeMap<String, String>) -> Result<(), String> {
    // The streaming restore event and its final report may describe the same
    // move. The old row disappears on the first pass. A later click on the
    // replacement session must survive the duplicate report.
    let mut move_row = conn
        .prepare_cached(
            "INSERT INTO workbench_session_meta
           (session_id, starred, pinned, sort_order, archived, custom_name,
            parent_session_id, fork_anchor_id, handoff_source_id, meta_json, updated_at)
         SELECT ?2, starred, pinned, sort_order, archived, custom_name,
                parent_session_id, fork_anchor_id, handoff_source_id, meta_json, updated_at
           FROM workbench_session_meta WHERE session_id = ?1
         ON CONFLICT(session_id) DO UPDATE SET
            starred = MAX(starred, excluded.starred),
            pinned = MAX(pinned, excluded.pinned),
            archived = MAX(archived, excluded.archived),
            sort_order = COALESCE(sort_order, excluded.sort_order),
            custom_name = COALESCE(custom_name, excluded.custom_name),
            parent_session_id = COALESCE(parent_session_id, excluded.parent_session_id),
            fork_anchor_id = COALESCE(fork_anchor_id, excluded.fork_anchor_id),
            handoff_source_id = COALESCE(handoff_source_id, excluded.handoff_source_id),
            meta_json = json_patch(excluded.meta_json, meta_json),
            updated_at = MAX(updated_at, excluded.updated_at)",
        )
        .map_err(|e| e.to_string())?;
    for (old, new) in &restored {
        if old == new {
            continue;
        }
        if [old, new]
            .iter()
            .any(|id| id.trim().is_empty() || id.len() > 256)
            || restored.get(new).is_some_and(|id| id != new)
        {
            return Err("会话恢复映射无效".into());
        }
        if move_row.execute([old, new]).map_err(|e| e.to_string())? > 0 {
            conn.execute(
                "DELETE FROM workbench_session_meta WHERE session_id = ?1",
                [old],
            )
            .map_err(|e| e.to_string())?;
        }
        // A source with no marks may have no row of its own.
        for sql in [
            "UPDATE workbench_session_meta SET parent_session_id = ?2 WHERE parent_session_id = ?1",
            "UPDATE workbench_session_meta SET handoff_source_id = ?2 WHERE handoff_source_id = ?1",
        ] {
            conn.execute(sql, [old, new]).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn apply(db: &Database, edits: Vec<WorkbenchEdit>) -> Result<(), String> {
    if edits.is_empty() {
        return Ok(());
    }
    db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        for edit in edits {
            match edit {
                WorkbenchEdit::Patch { meta } => {
                    upsert_workbench_session_meta(&tx, meta)?;
                }
                WorkbenchEdit::Restore { restored } => restore(&tx, restored)?,
                WorkbenchEdit::SaveGroup { group } => {
                    save_workbench_compare_group(&tx, group)?;
                }
                WorkbenchEdit::DeleteGroup { id } => {
                    tx.execute("DELETE FROM workbench_compare_groups WHERE id=?1", [id])
                        .map_err(|e| e.to_string())?;
                }
            }
        }
        tx.commit().map_err(|e| e.to_string())
    })
}

#[tauri::command]
pub(crate) async fn apply_workbench_edits(
    app: AppHandle,
    edits: Vec<WorkbenchEdit>,
) -> Result<(), ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| apply(db, edits).map_err(native_error))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn edits(value: Value) -> Vec<WorkbenchEdit> {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn a_partial_database_imports_every_missing_mark_once() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("workbench.db")).unwrap();
        apply(
            &db,
            edits(json!([
                {"kind":"patch","meta":{"sessionId":"s-0","customName":"database"}}
            ])),
        )
        .unwrap();
        assert!(!snapshot(&db).unwrap().legacy_migrated);
        let session_meta = (0..1200)
            .map(|i| {
                serde_json::from_value(json!({
                    "sessionId":format!("s-{i}"), "customName":"legacy", "starred":true
                }))
                .unwrap()
            })
            .collect();
        let payload = WorkbenchLegacyMetaMigration {
            session_meta,
            ..Default::default()
        };
        let first = migrate_workbench_meta_from_legacy_in_db(&db, payload.clone()).unwrap();
        assert_eq!(first.imported_session_meta, 1199);
        let saved = snapshot(&db).unwrap();
        assert!(saved.legacy_migrated && saved.session_meta.len() == 1200);
        let current = saved
            .session_meta
            .iter()
            .find(|m| m.session_id == "s-0")
            .unwrap();
        assert_eq!(current.custom_name.as_deref(), Some("database"));
        delete_workbench_session_meta_in_db(&db, "s-10").unwrap();
        assert!(
            migrate_workbench_meta_from_legacy_in_db(&db, payload)
                .unwrap()
                .already_migrated
        );
        assert_eq!(snapshot(&db).unwrap().session_meta.len(), 1199);
    }

    #[test]
    fn restore_moves_marks_and_inbound_links_once_even_if_the_target_exists() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("workbench.db")).unwrap();
        apply(&db, edits(json!([
            {"kind":"patch","meta":{"sessionId":"source","pinned":true,"starred":true,"sortOrder":7,"customName":"old","meta":{"starHostId":"ssh"}}},
            {"kind":"patch","meta":{"sessionId":"next","customName":"new","meta":{"extra":1}}},
            {"kind":"patch","meta":{"sessionId":"child","parentSessionId":"source","forkAnchorId":"turn1","handoffSourceId":"no-row"}},
            {"kind":"restore","restored":{"source":"next","child":"fork","no-row":"new-source"}}
        ]))).unwrap();
        let rows = list_workbench_session_meta_in_db(&db).unwrap();
        assert_eq!(rows.len(), 2);
        let row = rows.iter().find(|m| m.session_id == "next").unwrap();
        assert!(row.pinned && row.starred);
        assert_eq!(row.custom_name.as_deref(), Some("new"));
        assert_eq!(row.meta, json!({"extra":1,"starHostId":"ssh"}));
        assert_eq!(row.sort_order, Some(7));
        let child = rows.iter().find(|m| m.session_id == "fork").unwrap();
        assert_eq!(child.parent_session_id.as_deref(), Some("next"));
        assert_eq!(child.handoff_source_id.as_deref(), Some("new-source"));
        assert_eq!(child.fork_anchor_id.as_deref(), Some("turn1"));
        apply(
            &db,
            edits(json!([
                {"kind":"patch","meta":{"sessionId":"next","starred":false,"customName":null}},
                {"kind":"restore","restored":{"source":"next","child":"fork"}}
            ])),
        )
        .unwrap();
        let rows = list_workbench_session_meta_in_db(&db).unwrap();
        let row = rows.iter().find(|m| m.session_id == "next").unwrap();
        assert!(row.pinned && !row.starred && row.custom_name.is_none());
    }

    #[test]
    fn invalid_batch_is_rolled_back_across_groups_and_marks() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("workbench.db")).unwrap();
        let result = apply(
            &db,
            edits(json!([
                {"kind":"patch","meta":{"sessionId":"a","archived":true}},
                {"kind":"saveGroup","group":{"id":"group","data":{"candidates":[]}}},
                {"kind":"restore","restored":{"a":"b","b":"a"}}
            ])),
        );
        assert!(result.is_err());
        assert!(list_workbench_compare_groups_in_db(&db).unwrap().is_empty());
        assert!(list_workbench_session_meta_in_db(&db).unwrap().is_empty());
    }
}
