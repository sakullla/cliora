//! Windows install markers for the ZCode desktop app (ADR-4 of
//! docs/sakullla-workflow/2026-10-03-new-cli-adapters-default-off).
//!
//! The desktop binary has no `--version` contract (`ZCode.exe --version` opens
//! the app), so installation identity comes from the three official markers
//! verified against the machine and the upstream installer configuration:
//!
//! 1. the `zcode://` protocol registration
//!    (`HKCU\Software\Classes\zcode\shell\open\command`, registered by the app
//!    through `setAsDefaultProtocolClient("zcode")`),
//! 2. the per-user NSIS uninstall entry
//!    (`HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall`, written by
//!    electron-builder with `DisplayName`, `DisplayVersion`,
//!    `UninstallString`),
//! 3. the `.zcode-install-manifest` marker file in the install root
//!    (`WINDOWS_INSTALL_MANIFEST_NAME` of electron-builder.config.js), with the
//!    official `ZCODE_WINDOWS_APP_INSTALL_DIR` override honored.
//!
//! A version is reported only when the uninstall table carries
//! `DisplayVersion`; it is never fabricated (ADR-4).

use std::path::{Path, PathBuf};

/// Marker file the installer writes into the install root.
const MANIFEST_NAME: &str = ".zcode-install-manifest";
/// Product identity from the official desktop build (`productName: ZCode`);
/// electron-builder derives the executable name from it.
const EXE_NAME: &str = "ZCode.exe";
/// Install roots backed by official markers, deduplicated, each verified to
/// hold the desktop executable. Declared through the adapter's native-binary
/// directories and desktop installation evidence.
pub(crate) fn install_directories(home: &Path) -> Vec<PathBuf> {
    directories_with_uninstall(home, uninstall_entry().as_ref())
}

fn directories_with_uninstall(home: &Path, uninstall: Option<&(PathBuf, Option<String>)>) -> Vec<PathBuf> {
    if !cfg!(windows) {
        return Vec::new();
    }
    let mut directories: Vec<PathBuf> = Vec::new();
    let mut push = |directory: PathBuf| {
        if directory.join(EXE_NAME).is_file() && !directories.contains(&directory) {
            directories.push(directory);
        }
    };
    if let Some(exe) = protocol_executable() {
        if let Some(parent) = exe.parent() {
            push(parent.to_path_buf());
        }
    }
    if let Some((directory, _version)) = uninstall {
        push(directory.clone());
    }
    if let Some(root) = manifest_root(home) {
        push(root);
    }
    directories
}

/// Marker 1: the registered `zcode://` handler command, e.g.
/// `"C:\Users\me\AppData\Local\Programs\ZCode\ZCode.exe" "%1"`.
fn protocol_executable() -> Option<PathBuf> {
    let command = crate::windows_registry::user_value(r"Software\Classes\zcode\shell\open\command", "")?;
    parse_protocol_executable(&format!("REG_SZ {command}"))
}

// Registry output contains Windows paths even when sanitized fixtures are
// parsed on another platform. Do not use the host's separator semantics.
fn windows_parent(path: &str) -> Option<PathBuf> {
    let end = path.rfind(['\\', '/'])?;
    (end > 0).then(|| PathBuf::from(&path[..end]))
}

/// Marker 2: the per-user (or per-machine) uninstall entry. Returns the install
/// directory plus `DisplayVersion` when the table provides one.
fn uninstall_entry() -> Option<(PathBuf, Option<String>)> {
    let record = crate::windows_registry::application(|name| name.trim_start().starts_with("ZCode"))?;
    let command = record.uninstall?;
    let path = command.split('"').nth(1)?;
    Some((windows_parent(path)?, record.version))
}

pub(crate) fn installations(home: &Path) -> Vec<crate::native::adapter::Installation> {
    let uninstall = uninstall_entry();
    directories_with_uninstall(home, uninstall.as_ref()).into_iter().map(|root| {
        let version = uninstall.as_ref().filter(|(path, _)| path == &root || path.canonicalize().ok().zip(root.canonicalize().ok()).is_some_and(|(a, b)| a == b))
            .and_then(|(_, version)| version.clone());
        crate::native::adapter::Installation {
            path: root.join(EXE_NAME).display().to_string(),
            version, source: "native", status: "available", detail: None,
        }
    }).collect()
}

/// Marker 3: the install root confirmed by the manifest marker file, honoring
/// the official `ZCODE_WINDOWS_APP_INSTALL_DIR` override and the per-user
/// Programs layout relative to the profile home.
fn manifest_root(home: &Path) -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("ZCODE_WINDOWS_APP_INSTALL_DIR")
        .filter(|value| !value.is_empty())
    {
        return manifest_verified(&PathBuf::from(dir));
    }
    let base = std::env::var_os("LOCALAPPDATA")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join("AppData").join("Local"));
    manifest_verified(&base.join("Programs").join("ZCode"))
}

fn manifest_verified(root: &Path) -> Option<PathBuf> {
    (root.join(MANIFEST_NAME).is_file() && root.join(EXE_NAME).is_file())
        .then(|| root.to_path_buf())
}

/// Extracts the quoted executable path from a `reg query ... /ve` output line
/// such as `    (默认)    REG_SZ    "C:\...\ZCode.exe" "%1"` (any value-name
/// locale). Pure so tests can drive it with captured output.
pub(crate) fn parse_protocol_executable(output: &str) -> Option<PathBuf> {
    for line in output.lines() {
        let Some(position) = line.find("REG_SZ") else {
            continue;
        };
        let rest = &line[position + "REG_SZ".len()..];
        let Some(start) = rest.find('"') else {
            continue;
        };
        let after = &rest[start + 1..];
        let Some(end) = after.find('"') else {
            continue;
        };
        let candidate = Path::new(&after[..end]);
        if candidate
            .extension()
            .and_then(|value| value.to_str())
            .is_some_and(|value| value.eq_ignore_ascii_case("exe"))
        {
            return Some(candidate.to_path_buf());
        }
    }
    None
}
