//! Windows install evidence for the Cursor desktop editor.
//!
//! The uninstall table is the install record. A matching DisplayName is
//! `Cursor` or `Cursor (User)`. The quoted uninstaller lives in the install
//! root, next to `Cursor.exe`. `agent` is a different product and is never
//! accepted. No default directory is guessed when the table has no row.

#[cfg(any(windows, test))]
use std::path::PathBuf;

use crate::native::adapter::Installation;

#[cfg(any(windows, test))]
pub(crate) fn matches_editor(display_name: &str) -> bool {
    let lower = display_name.trim().to_ascii_lowercase();
    if lower.is_empty() || lower.contains("agent") {
        return false;
    }
    lower == "cursor" || lower.starts_with("cursor ") || lower.starts_with("cursor(")
}

/// Parent of a quoted `unins*.exe` command. Windows separators are parsed
/// explicitly so the fixture does not depend on the host's path style.
#[cfg(any(windows, test))]
pub(crate) fn install_root_from_uninstall(command: &str) -> Option<PathBuf> {
    let quoted = command
        .split('"')
        .nth(1)
        .filter(|text| !text.trim().is_empty())?;
    let file = quoted.rsplit(['\\', '/']).next()?;
    if !file.to_ascii_lowercase().starts_with("unins") {
        return None;
    }
    let end = quoted.rfind(['\\', '/'])?;
    if end == 0 {
        return None;
    }
    Some(PathBuf::from(&quoted[..end]))
}

pub(crate) fn installations() -> Vec<Installation> {
    #[cfg(windows)]
    {
        let Some(record) = crate::windows_registry::application(matches_editor) else {
            return Vec::new();
        };
        let Some(command) = record.uninstall.as_deref() else {
            return Vec::new();
        };
        let Some(root) = install_root_from_uninstall(command) else {
            return Vec::new();
        };
        let path = root.join("Cursor.exe");
        if !path.is_file() {
            return Vec::new();
        }
        vec![Installation {
            path: path.display().to_string(),
            version: record.version,
            source: "native",
            status: "available",
            detail: None,
        }]
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

