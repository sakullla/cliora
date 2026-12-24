//! The pictures and files waiting in a conversation's input (ADR-6).
//!
//! The draft's text lives in the view's own storage; what it carries besides
//! text (image bytes, file paths) is kept here, in one local `app_settings`
//! row per draft, so a restart or a restored conversation shows it again. The
//! rows are local only: the portable export and WebDAV sync read named
//! `app_settings` keys, never this prefix, and no trigger puts them in the sync
//! outbox. A row is written whole and is refused whole when it would exceed the
//! queue's own 24 MiB bound, leaving any earlier row intact while the view
//! warns the reader that the current attachments are not saved.

use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};

use super::prompt::{MAX_FILES, MAX_IMAGES, MAX_IMAGE_BYTES};
use crate::database::Database;

/// The `app_settings` key prefix of a draft's attachments.
pub const KEY_PREFIX: &str = "acp_draft_attachments_v1:";
/// The largest stored row, the same bound as a queued prompt.
pub const MAX_BYTES: usize = 24 * 1024 * 1024;
/// The longest draft key (a session id).
const MAX_KEY_CHARS: usize = 200;
/// The longest name or path kept for one attachment.
const MAX_TEXT_CHARS: usize = 4_096;
/// Image formats the composer accepts.
const IMAGE_TYPES: &[&str] = &["image/png", "image/jpeg", "image/gif", "image/webp"];

/// One attachment waiting in a draft, as the view holds it.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AcpDraftAttachment {
    /// A pasted or dropped picture with its bytes; `index` is its `[图片 N]`
    /// number in the draft, `source` the dropped file it was read from.
    Image {
        name: String,
        mime_type: String,
        data_base64: String,
        size: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        index: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source: Option<String>,
    },
    /// A file attached by path. `index` is its `[文件 N]` number in the draft;
    /// `missing` is reported on reading when an absolute path no longer exists
    /// and is never stored.
    File {
        name: String,
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        index: Option<u32>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        from_mention: bool,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        missing: bool,
    },
}

fn storage_key(draft_key: &str) -> Result<String, String> {
    let key = draft_key.trim();
    if key.is_empty() || key.chars().count() > MAX_KEY_CHARS || key.chars().any(char::is_control) {
        return Err("草稿编号无效".into());
    }
    Ok(format!("{KEY_PREFIX}{key}"))
}

fn bounded(text: &str) -> bool {
    text.chars().count() <= MAX_TEXT_CHARS && !text.contains('\0')
}

fn validate(items: &[AcpDraftAttachment]) -> Result<(), String> {
    let mut images = 0;
    let mut files = 0;
    for item in items {
        match item {
            AcpDraftAttachment::Image { name, mime_type, data_base64, size, source, .. } => {
                images += 1;
                if !IMAGE_TYPES.contains(&mime_type.as_str()) {
                    return Err("草稿图片格式不受支持".into());
                }
                // Base64 is a third larger than the bytes it carries.
                if data_base64.trim().is_empty() || *size as usize > MAX_IMAGE_BYTES || data_base64.len() / 4 * 3 > MAX_IMAGE_BYTES + 3 {
                    return Err(format!("草稿图片超过 {} MiB 上限", MAX_IMAGE_BYTES / (1024 * 1024)));
                }
                if !bounded(name) || source.as_deref().is_some_and(|path| !bounded(path)) {
                    return Err("草稿图片名称无效".into());
                }
            }
            AcpDraftAttachment::File { name, path, .. } => {
                files += 1;
                if path.trim().is_empty() || !bounded(path) || !bounded(name) {
                    return Err("草稿文件路径无效".into());
                }
            }
        }
    }
    if images > MAX_IMAGES {
        return Err(format!("一次最多附带 {MAX_IMAGES} 张图片"));
    }
    if files > MAX_FILES {
        return Err(format!("一次最多附带 {MAX_FILES} 个文件"));
    }
    Ok(())
}

/// Whether an attached file is gone. Only an absolute path can be checked
/// here; a path relative to the session directory is checked when sent.
fn missing(path: &str) -> bool {
    let path = std::path::Path::new(path);
    path.is_absolute() && std::fs::symlink_metadata(path).is_err()
}

/// The attachments a draft keeps, with each file that no longer exists marked
/// `missing`. A row that cannot be read is dropped: it holds nothing usable.
pub fn get(db: &Database, draft_key: &str) -> Result<Vec<AcpDraftAttachment>, String> {
    let key = storage_key(draft_key)?;
    let value: Option<String> = db.with_connection(|conn| {
        conn.query_row("SELECT value FROM app_settings WHERE key = ?1", [&key], |row| row.get(0))
            .optional()
            .map_err(|error| error.to_string())
    })?;
    let Some(value) = value else { return Ok(Vec::new()) };
    let Ok(mut items) = serde_json::from_str::<Vec<AcpDraftAttachment>>(&value) else {
        delete(db, draft_key)?;
        return Ok(Vec::new());
    };
    for item in &mut items {
        if let AcpDraftAttachment::File { path, missing: flag, .. } = item {
            *flag = missing(path);
        }
    }
    Ok(items)
}

/// Keep a draft's attachments, replacing what it kept before. Nothing to keep
/// deletes the row; a row beyond the bound is refused and the old one stays.
pub fn set(db: &Database, draft_key: &str, items: Vec<AcpDraftAttachment>) -> Result<(), String> {
    let key = storage_key(draft_key)?;
    if items.is_empty() {
        return delete(db, draft_key);
    }
    validate(&items)?;
    let stored: Vec<AcpDraftAttachment> = items
        .into_iter()
        .map(|item| match item {
            AcpDraftAttachment::File { name, path, index, from_mention, .. } => {
                AcpDraftAttachment::File { name, path, index, from_mention, missing: false }
            }
            image => image,
        })
        .collect();
    let value = serde_json::to_string(&stored).map_err(|error| error.to_string())?;
    if value.len() > MAX_BYTES {
        return Err(format!("草稿附件超过 {} MiB 上限，未保存", MAX_BYTES / (1024 * 1024)));
    }
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO app_settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [&key, &value],
        )
        .map(|_| ())
        .map_err(|error| error.to_string())
    })
}

/// Copy one draft's kept attachments to a restored session id when the target
/// has none yet, so forgetting the old record does not drop them.
pub fn copy_if_absent(db: &Database, from_key: &str, to_key: &str) -> Result<(), String> {
    let from = storage_key(from_key)?;
    let to = storage_key(to_key)?;
    if from == to {
        return Ok(());
    }
    db.with_connection(|conn| {
        conn.execute(
            "INSERT OR IGNORE INTO app_settings (key, value) SELECT ?1, value FROM app_settings WHERE key = ?2",
            [&to, &from],
        )
        .map(|_| ())
        .map_err(|error| error.to_string())
    })
}

/// Forget a draft's attachments (sent, cleared, or its conversation forgotten).
pub fn delete(db: &Database, draft_key: &str) -> Result<(), String> {
    let key = storage_key(draft_key)?;
    db.with_connection(|conn| {
        conn.execute("DELETE FROM app_settings WHERE key = ?1", [&key])
            .map(|_| ())
            .map_err(|error| error.to_string())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::sync::Mutex;

    #[derive(Default)]
    struct MemoryCredentials(Mutex<BTreeMap<String, String>>);

    impl crate::credentials::CredentialStore for MemoryCredentials {
        fn put(&self, id: &str, secret: &str) -> Result<(), String> {
            self.0.lock().unwrap().insert(id.into(), secret.into());
            Ok(())
        }
        fn get(&self, id: &str) -> Result<String, String> {
            self.0.lock().unwrap().get(id).cloned().ok_or_else(|| "missing".into())
        }
        fn delete(&self, id: &str) -> Result<(), String> {
            self.0.lock().unwrap().remove(id);
            Ok(())
        }
    }

    fn database(dir: &std::path::Path) -> Database {
        Database::open(&dir.join("app.db")).unwrap()
    }

    fn image(data: &str, index: u32) -> AcpDraftAttachment {
        AcpDraftAttachment::Image {
            name: format!("图片 {index}"),
            mime_type: "image/png".into(),
            data_base64: data.into(),
            size: (data.len() / 4 * 3) as u64,
            index: Some(index),
            source: None,
        }
    }

    fn file(path: &str) -> AcpDraftAttachment {
        AcpDraftAttachment::File { name: "notes.md".into(), path: path.into(), index: Some(1), from_mention: false, missing: false }
    }

    fn rows(db: &Database) -> Vec<String> {
        db.with_connection(|conn| {
            let mut statement = conn.prepare("SELECT key FROM app_settings WHERE key LIKE 'acp_draft_attachments_v1:%'").unwrap();
            let keys = statement.query_map([], |row| row.get::<_, String>(0)).unwrap().map(Result::unwrap).collect();
            Ok(keys)
        })
        .unwrap()
    }

    #[test]
    fn a_draft_keeps_its_attachments_until_deleted_and_marks_a_vanished_file() {
        let dir = tempfile::tempdir().unwrap();
        let db = database(dir.path());
        assert!(get(&db, "s-1").unwrap().is_empty(), "nothing kept yet");
        let kept = dir.path().join("notes.md");
        std::fs::write(&kept, "hello").unwrap();
        let gone = dir.path().join("gone.md");
        let items = vec![
            image("iVBORw0KGgo=", 1),
            file(&kept.display().to_string()),
            file(&gone.display().to_string()),
            file("src/relative.rs"),
        ];
        set(&db, "s-1", items.clone()).unwrap();
        let read = get(&db, "s-1").unwrap();
        assert_eq!(read[0], items[0], "picture bytes and number come back");
        assert!(matches!(&read[1], AcpDraftAttachment::File { missing: false, .. }), "{read:?}");
        assert!(matches!(&read[2], AcpDraftAttachment::File { missing: true, .. }), "a vanished file is marked: {read:?}");
        assert!(matches!(&read[3], AcpDraftAttachment::File { missing: false, .. }), "a relative path is checked when sent");
        // The flag is reported, never stored.
        let stored: String = db
            .with_connection(|conn| conn.query_row("SELECT value FROM app_settings WHERE key = 'acp_draft_attachments_v1:s-1'", [], |row| row.get(0)).map_err(|e| e.to_string()))
            .unwrap();
        assert!(!stored.contains("missing"), "{stored}");
        // Another draft is separate; the serialized shape is camelCase.
        assert!(get(&db, "s-2").unwrap().is_empty());
        let json = serde_json::to_value(&read[0]).unwrap();
        assert_eq!(json["type"], "image");
        assert_eq!(json["mimeType"], "image/png");
        assert_eq!(json["dataBase64"], "iVBORw0KGgo=");
        let file_json = serde_json::to_value(&read[1]).unwrap();
        assert_eq!(file_json["type"], "file");
        assert_eq!(file_json["index"], 1);
        // Legacy stored file rows without `index` still deserialize cleanly.
        let legacy: AcpDraftAttachment = serde_json::from_str(r#"{"type":"file","name":"old.md","path":"old.md"}"#).unwrap();
        assert!(matches!(legacy, AcpDraftAttachment::File { index: None, missing: false, .. }));

        // Replacing with nothing deletes; delete is idempotent.
        set(&db, "s-1", vec![file(&kept.display().to_string())]).unwrap();
        assert_eq!(get(&db, "s-1").unwrap().len(), 1);
        set(&db, "s-1", Vec::new()).unwrap();
        assert!(rows(&db).is_empty());
        set(&db, "s-1", items).unwrap();
        delete(&db, "s-1").unwrap();
        delete(&db, "s-1").unwrap();
        assert!(get(&db, "s-1").unwrap().is_empty());
        assert!(rows(&db).is_empty());

        // A row that cannot be read is dropped instead of failing every read.
        db.with_connection(|conn| conn.execute("INSERT INTO app_settings (key, value) VALUES ('acp_draft_attachments_v1:bad', 'not json')", []).map_err(|e| e.to_string())).unwrap();
        assert!(get(&db, "bad").unwrap().is_empty());
        assert!(rows(&db).is_empty());
        // A key is a single bounded line.
        for key in ["", "  ", "a\nb", &"k".repeat(MAX_KEY_CHARS + 1)] {
            assert!(set(&db, key, vec![file("a")]).is_err(), "{key:?}");
        }
    }

    #[test]
    fn a_row_beyond_24_mib_is_refused_and_the_previous_one_stays() {
        let dir = tempfile::tempdir().unwrap();
        let db = database(dir.path());
        set(&db, "s-1", vec![image("iVBORw0KGgo=", 1)]).unwrap();
        // Five pictures at the 5 MiB bound each pass alone, not together.
        let large = "A".repeat(MAX_IMAGE_BYTES / 3 * 4);
        let many: Vec<_> = (1..=5).map(|index| image(&large, index)).collect();
        let error = set(&db, "s-1", many).unwrap_err();
        assert!(error.contains("24 MiB"), "{error}");
        assert_eq!(get(&db, "s-1").unwrap(), vec![image("iVBORw0KGgo=", 1)], "the old row is untouched");
        // One picture beyond its own bound, a type the composer does not take, or too many.
        let oversized = "A".repeat(MAX_IMAGE_BYTES / 3 * 4 + 8);
        assert!(set(&db, "s-1", vec![image(&oversized, 1)]).is_err());
        let mut bitmap = image("Qk0=", 1);
        if let AcpDraftAttachment::Image { mime_type, .. } = &mut bitmap {
            *mime_type = "image/bmp".into();
        }
        assert!(set(&db, "s-1", vec![bitmap]).is_err());
        let nine: Vec<_> = (1..=9).map(|index| image("iVBORw0KGgo=", index)).collect();
        assert!(set(&db, "s-1", nine).is_err());
        assert_eq!(get(&db, "s-1").unwrap().len(), 1);
    }

    #[test]
    fn draft_attachments_never_reach_the_portable_export_or_the_sync() {
        let dir = tempfile::tempdir().unwrap();
        let db = database(dir.path());
        let canary = "Y2xpb3JhLWRyYWZ0LWNhbmFyeQ==";
        set(&db, "s-export", vec![image(canary, 1), file("/tmp/draft-canary-path.md")]).unwrap();
        // No trigger turns the row into a sync change.
        let outbox: i64 = db
            .with_connection(|conn| conn.query_row("SELECT COUNT(*) FROM sync_outbox", [], |row| row.get(0)).map_err(|e| e.to_string()))
            .unwrap();
        assert_eq!(outbox, 0, "a draft row is never queued for sync");
        // The snapshot both the export bundle and the WebDAV sync are built from.
        let snapshot = crate::portable::collect_snapshot(&db, &MemoryCredentials::default(), &crate::adapters::Registry::builtins()).unwrap();
        let serialized = serde_json::to_string(&snapshot).unwrap();
        for leaked in [KEY_PREFIX, canary, "draft-canary-path"] {
            assert!(!serialized.contains(leaked), "{leaked} leaked into the portable snapshot");
        }
        // Every app_settings read of the export and the sync names its key; none
        // scans by prefix or reads the whole table.
        let sources = [
            include_str!("../portable/mod.rs"),
            include_str!("../portable/sync.rs"),
            include_str!("../portable/resources.rs"),
            include_str!("../portable/resource_names.rs"),
        ];
        for source in sources {
            assert!(!source.contains("acp_draft_attachments"), "the portable code names the draft rows");
            for (at, _) in source.match_indices("FROM app_settings") {
                let rest = &source[at..source.len().min(at + 120)];
                let named = rest.contains("WHERE key") || rest.contains("WHERE s.key") || rest.contains("WHERE key IN");
                assert!(named, "an app_settings read without a named key: {rest}");
                assert!(!rest.contains("LIKE"), "an app_settings read by pattern: {rest}");
            }
        }
    }
}
