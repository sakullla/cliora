//! Pure core primitives shared across the Cliora workspace.
//!
//! Zero dependency on `tauri`, `rusqlite`, `reqwest`, or CLI adapters.

pub mod background_process;
pub mod credentials;
pub mod domain;
pub mod native_format;
pub mod portable_crypto;
pub mod process_environment;
#[cfg(windows)]
pub mod process_tree;
pub mod safe_fs;
pub mod secret_primitives;
pub mod skill_manifest;
pub mod terminal_replay;
pub mod windows_registry;
pub mod workspace_files;

pub fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub mod path_policy {
    use std::fs;
    use std::path::{Component, Path};

    /// macOS publishes `/var`, `/tmp`, and `/etc` as symlinks into `/private`.
    /// Those three root aliases are operating-system directories, so ancestor
    /// checks may cross them. A symlink anywhere else stays rejected.
    pub fn is_platform_directory_alias(path: &Path) -> bool {
        if path.parent() != Some(Path::new("/")) {
            return false;
        }
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            return false;
        };
        if !matches!(name, "var" | "tmp" | "etc") {
            return false;
        }
        let Ok(metadata) = fs::symlink_metadata(path) else {
            return false;
        };
        if !metadata.file_type().is_symlink() {
            return false;
        }
        let Ok(target) = fs::read_link(path) else {
            return false;
        };
        let parts: Vec<String> = target
            .components()
            .filter_map(|component| match component {
                Component::RootDir | Component::CurDir => None,
                Component::Normal(part) => part.to_str().map(str::to_owned),
                _ => Some(String::new()),
            })
            .collect();
        parts == ["private".to_owned(), name.to_owned()]
    }

    #[cfg(test)]
    mod tests {
        #[cfg(target_os = "macos")]
        use super::*;

        #[cfg(target_os = "macos")]
        #[test]
        fn macos_root_aliases_point_at_private_directories() {
            for path in ["/var", "/tmp", "/etc"] {
                assert!(
                    is_platform_directory_alias(Path::new(path)),
                    "{path} -> {:?}",
                    fs::read_link(path)
                );
            }
        }
    }
}
