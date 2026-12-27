//! Cache expensive read-only database discovery only while both DB and WAL
//! revisions match. Change-time catches same-size edits with restored mtime.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use super::{check_cancelled, source_fingerprint_controlled};

pub fn optional_stamp(path: &Path, cancelled: &dyn Fn() -> bool) -> Result<String, String> {
    check_cancelled(cancelled)?;
    match std::fs::symlink_metadata(path) {
        Ok(_) => source_fingerprint_controlled(path, cancelled),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok("missing".into()),
        Err(error) => Err(error.to_string()),
    }
}

pub fn database_stamp(path: &Path, cancelled: &dyn Fn() -> bool) -> Result<String, String> {
    let mut wal = path.as_os_str().to_os_string();
    wal.push("-wal");
    Ok(format!("{}|{}", source_fingerprint_controlled(path, cancelled)?, optional_stamp(Path::new(&wal), cancelled)?))
}

pub struct RevisionCache<T> { entries: Mutex<HashMap<PathBuf, (String, T)>> }
impl<T: Clone> RevisionCache<T> {
    pub fn new() -> Self { Self { entries: Mutex::new(HashMap::new()) } }
    pub fn read(&self, path: &Path, cancelled: &dyn Fn() -> bool, load: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        let before = database_stamp(path, cancelled)?;
        if let Some((stamp, value)) = self.entries.lock().unwrap_or_else(|e| e.into_inner()).get(path) {
            if stamp == &before { return Ok(value.clone()); }
        }
        let value = load()?;
        check_cancelled(cancelled)?;
        if database_stamp(path, cancelled)? == before {
            let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            if entries.len() >= 32 { entries.clear(); }
            entries.insert(path.to_owned(), (before, value.clone()));
        }
        Ok(value)
    }
}

