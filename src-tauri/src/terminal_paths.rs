//! Terminal path activation. No filesystem work is performed for output or hover.
use std::collections::VecDeque;
use std::path::{Component, Path, PathBuf};

const MAX_FALLBACK_ENTRIES: usize = 20_000;
const MAX_FALLBACK_CANDIDATES: usize = 4;
const SKIPPED_SEARCH_DIRS: &[&str] = &[".git", "node_modules", "target", "dist"];

fn without_location(value: &str) -> &str {
    let number = |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit());
    if let Some(value_without_close) = value.strip_suffix(')') {
        if let Some((path, location)) = value_without_close.rsplit_once('(') {
            let valid = match location.split_once(',') {
                Some((line, column)) => number(line) && number(column.trim_start()),
                None => number(location),
            };
            if valid { return path; }
        }
    }
    if let Some((path, column)) = value.rsplit_once(':') {
        if number(column) {
            return match path.rsplit_once(':') {
                Some((path, line)) if number(line) => path,
                _ => path,
            };
        }
    }
    value
}

/// Some CLIs print Windows paths in URL form, `/C:/work/a.ts`. On Windows that is the drive path.
fn url_style_drive_path(value: &str) -> &str {
    let bytes = value.as_bytes();
    let url_form = cfg!(windows) && bytes.len() > 3 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b':' && matches!(bytes[3], b'/' | b'\\');
    if url_form { &value[1..] } else { value }
}

fn expand(value: &str, directory: &Path, home: &Path) -> Result<PathBuf, String> {
    let path = if value.to_ascii_lowercase().starts_with("file://") {
        let url = url::Url::parse(value).map_err(|_| "文件链接格式无效")?;
        if !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some() {
            return Err("文件链接格式无效".into());
        }
        url.to_file_path().map_err(|_| "文件链接不是此系统支持的路径")?
    } else if let Some(relative) = value.strip_prefix("~/").or_else(|| value.strip_prefix("~\\")) {
        home.join(relative)
    } else {
        if value.contains("://") { return Err("仅支持本机文件路径".into()); }
        PathBuf::from(url_style_drive_path(value))
    };
    if path.to_string_lossy().chars().any(char::is_control) {
        return Err("文件路径包含无效字符".into());
    }
    #[cfg(windows)]
    {
        use std::path::Prefix;
        for component in path.components() {
            match component {
                Component::Prefix(prefix) if matches!(prefix.kind(), Prefix::DeviceNS(_)) => return Err("不支持设备路径".into()),
                Component::Normal(name) if name.to_string_lossy().contains(':') => return Err("不支持文件数据流路径".into()),
                _ => {}
            }
        }
        if matches!(path.components().next(), Some(Component::Prefix(_))) && !path.is_absolute() {
            return Err("请使用完整的盘符路径".into());
        }
    }
    #[cfg(not(windows))]
    {
        let value = path.to_string_lossy();
        if value.starts_with("\\\\") || value.as_bytes().get(1) == Some(&b':') {
            return Err("Windows 路径无法在此系统打开".into());
        }
    }
    // On Windows, joining a rooted, drive-less path keeps only the session's
    // drive/share prefix (D:\work + /Users/x => D:\Users\x). The desktop
    // process's working drive is unrelated to the terminal that printed it.
    Ok(if path.is_absolute() { path } else { directory.join(path) })
}

/// Whether `value` is a plain relative path (`foo.sql` or `sub/foo.sql`) eligible for
/// bounded in-workspace lookup when direct `directory.join(value)` does not exist.
/// Absolute paths, `file://`, `~/`, `./`, `../`, and drive-prefixed paths stay exact.
fn plain_relative_components(value: &str) -> Option<Vec<String>> {
    if value.is_empty()
        || value.starts_with(['/', '\\', '~', '.'])
        || value.contains("://")
        || value.as_bytes().get(1) == Some(&b':')
    {
        return None;
    }
    let normalized = value.replace('\\', "/");
    let path = Path::new(&normalized);
    let mut parts = Vec::new();
    for component in path.components() {
        match component {
            Component::Normal(part) => parts.push(part.to_string_lossy().into_owned()),
            _ => return None,
        }
    }
    (!parts.is_empty()).then_some(parts)
}

fn path_ends_with_components(path: &Path, wanted: &[String], ignore_case: bool) -> bool {
    let actual: Vec<String> = path
        .components()
        .filter_map(|component| match component {
            Component::Normal(part) => Some(part.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    if actual.len() < wanted.len() {
        return false;
    }
    let tail = &actual[actual.len() - wanted.len()..];
    tail.iter().zip(wanted.iter()).all(|(a, b)| {
        if ignore_case {
            a.eq_ignore_ascii_case(b)
        } else {
            a == b
        }
    })
}

fn validate_regular_or_dir(path: PathBuf) -> Result<PathBuf, String> {
    let metadata = path.metadata().map_err(|_| format!("无法读取文件路径：{}", path.display()))?;
    if !metadata.is_file() && !metadata.is_dir() {
        return Err(format!("仅支持普通文件和文件夹：{}", path.display()));
    }
    Ok(path)
}

/// Bounded breadth-first search inside `root` for entries matching `wanted` as a trailing
/// component suffix. Never follows symlinks or junctions and skips heavy build/VCS folders.
fn find_in_directory(root: &Path, wanted: &[String]) -> Vec<PathBuf> {
    let mut exact = Vec::new();
    let mut fold_case = Vec::new();
    let mut visited = 0usize;
    let mut queue: VecDeque<PathBuf> = VecDeque::from([PathBuf::new()]);
    let want_last = match wanted.last() {
        Some(last) => last,
        None => return Vec::new(),
    };
    while let Some(relative) = queue.pop_front() {
        let Ok(entries) = std::fs::read_dir(root.join(&relative)) else { continue };
        let mut children: Vec<_> = entries.flatten().collect();
        children.sort_by_key(|entry| entry.file_name());
        for entry in children {
            visited += 1;
            if visited > MAX_FALLBACK_ENTRIES {
                return if !exact.is_empty() { exact } else { fold_case };
            }
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_symlink() {
                continue;
            }
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else { continue };
            let rel_path = relative.join(name_str);
            if kind.is_dir() {
                if !SKIPPED_SEARCH_DIRS.contains(&name_str) {
                    queue.push_back(rel_path);
                }
                continue;
            }
            if !kind.is_file() {
                continue;
            }
            if name_str == want_last && path_ends_with_components(&rel_path, wanted, false) {
                exact.push(root.join(&rel_path));
                if exact.len() >= MAX_FALLBACK_CANDIDATES {
                    return exact;
                }
            } else if cfg!(any(windows, target_os = "macos"))
                && exact.is_empty()
                && name_str.eq_ignore_ascii_case(want_last)
                && path_ends_with_components(&rel_path, wanted, true)
                && fold_case.len() < MAX_FALLBACK_CANDIDATES
            {
                fold_case.push(root.join(&rel_path));
            }
        }
    }
    if !exact.is_empty() { exact } else { fold_case }
}

fn resolve_with_hints(
    directory: &Path,
    home: &Path,
    value: &str,
    additional_directories: &[PathBuf],
    referenced_paths: &[String],
    allow_outside: bool,
) -> Result<PathBuf, String> {
    if value.is_empty() || value.len() > 8192 || value.chars().any(char::is_control) {
        return Err("文件路径格式无效".into());
    }
    let location = without_location(value);
    let mut last_error = String::new();
    for candidate in [value, location] {
        let path = match expand(candidate, directory, home) {
            Ok(path) => path,
            Err(error) => { last_error = error; continue; }
        };
        match path.canonicalize() {
            Ok(path) => return validate_regular_or_dir(path),
            // Report the actual resolved target so users can tell "not on this machine" from a form-parsing issue.
            Err(error) => last_error = format!("文件或文件夹不存在，或无法访问：{}（系统错误：{error}）", path.display()),
        }
        if location == value { break; }
    }

    // Bare filenames or partial relative paths (e.g. `foo.sql` when the real file sits at
    // `sql/foo.sql` or in a session-referenced location) fall back to session hints and a
    // bounded walk inside the session directory.
    let canonical_root = if !allow_outside {
        crate::safe_fs::canonical_root(directory).ok()
    } else {
        None
    };
    let within_boundary = |path: &Path| -> bool {
        match &canonical_root {
            Some(root) => crate::safe_fs::is_protected(path, std::slice::from_ref(root)),
            None => true,
        }
    };

    for candidate in [value, location] {
        if let Some(wanted) = plain_relative_components(candidate) {
            // 1. Prefer paths already referenced by tool calls in this session (most recent first).
            for ignore_case in if cfg!(any(windows, target_os = "macos")) { &[false, true][..] } else { &[false][..] } {
                for raw in referenced_paths {
                    let raw_clean = without_location(raw.trim());
                    let Ok(expanded) = expand(raw_clean, directory, home) else { continue };
                    if !path_ends_with_components(&expanded, &wanted, *ignore_case) {
                        continue;
                    }
                    if let Ok(canonical) = expanded.canonicalize() {
                        if within_boundary(&canonical) {
                            if let Ok(valid) = validate_regular_or_dir(canonical) {
                                return Ok(valid);
                            }
                        }
                    }
                }
            }

            // 2. Direct hit inside configured additional directories (when allowed).
            if allow_outside {
                for extra in additional_directories {
                    if let Ok(expanded) = expand(candidate, extra, home) {
                        if let Ok(canonical) = expanded.canonicalize() {
                            if let Ok(valid) = validate_regular_or_dir(canonical) {
                                return Ok(valid);
                            }
                        }
                    }
                }
            }

            // 3. Bounded search inside the session directory, then additional directories.
            let mut search_roots: Vec<&Path> = vec![directory];
            if allow_outside {
                search_roots.extend(additional_directories.iter().map(PathBuf::as_path));
            }
            for root in search_roots {
                let matches = find_in_directory(root, &wanted);
                if matches.len() == 1 {
                    if let Ok(canonical) = matches[0].canonicalize() {
                        if within_boundary(&canonical) {
                            return validate_regular_or_dir(canonical);
                        }
                    }
                } else if matches.len() > 1 {
                    let preview: Vec<String> = matches
                        .iter()
                        .take(3)
                        .map(|item| {
                            item.strip_prefix(root)
                                .unwrap_or(item)
                                .to_string_lossy()
                                .replace('\\', "/")
                        })
                        .collect();
                    return Err(format!(
                        "在工作目录中找到多个同名文件（{}），请使用更完整的路径打开",
                        preview.join("、")
                    ));
                }
            }
        }
        if location == value { break; }
    }
    Err(last_error)
}

/// Resolve against the host's current session cwd, not a browser-supplied base.
/// Try the literal filename first so POSIX filenames ending in ':12' still work.
pub(crate) fn resolve(directory: Option<&Path>, home: &Path, value: &str) -> Result<PathBuf, String> {
    let directory = directory.ok_or("远程终端路径不能作为本机文件打开")?;
    resolve_with_hints(directory, home, value, &[], &[], true)
}

fn reveal_only(path: &Path) -> bool {
    if path.is_dir() { return false; }
    // Opening executable associations would run terminal output as a program.
    // Such targets are selected in the file manager instead.
    let extension = path.extension().and_then(|ext| ext.to_str()).unwrap_or("").to_ascii_lowercase();
    if matches!(extension.as_str(), "exe" | "com" | "bat" | "cmd" | "ps1" | "msi" | "msp" | "scr" | "lnk" | "url" | "desktop" | "app" | "hta" | "vbs" | "vbe" | "jse" | "wsf" | "wsh" | "cpl" | "reg" | "inf" | "application" | "appref-ms") { return true; }
    #[cfg(windows)]
    if matches!(extension.as_str(), "js" | "py" | "pyw" | "rb" | "pl" | "sh") { return true; }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if path.metadata().is_ok_and(|meta| meta.permissions().mode() & 0o111 != 0) { return true; }
    }
    false
}

pub(crate) fn resolve_for_session_with(session_id: &str, home: &Path, value: &str, allow_outside: bool) -> Result<PathBuf, String> {
    match crate::session_host::local_directory(session_id) {
        Ok(directory) => resolve(directory.as_deref(), home, value),
        Err(error) => match crate::acp::local_path_context(session_id) {
            Ok(Some(context)) if allow_outside => resolve_with_hints(
                &context.directory,
                home,
                value,
                &context.additional_directories,
                &context.referenced_paths,
                true,
            ),
            Ok(Some(context)) => resolve_inside_with_hints(&context.directory, home, value, &context.referenced_paths),
            Ok(None) => Err("远程 ACP 路径不能在本机打开".into()),
            _ => Err(error),
        },
    }
}

fn resolve_inside_with_hints(
    directory: &Path,
    home: &Path,
    value: &str,
    referenced_paths: &[String],
) -> Result<PathBuf, String> {
    let path = resolve_with_hints(directory, home, value, &[], referenced_paths, false)?;
    let root = crate::safe_fs::canonical_root(directory)?;
    if crate::safe_fs::is_protected(&path, &[root]) {
        Ok(path)
    } else {
        Err(format!("该路径不在对话目录内（可能经符号链接或联接点指向别处），不能从对话中打开：{}", path.display()))
    }
}

pub(crate) fn open(app: &tauri::AppHandle, session_id: &str, home: &Path, value: &str, allow_outside: bool) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let path = resolve_for_session_with(session_id, home, value, allow_outside)?;
    if reveal_only(&path) {
        app.opener().reveal_item_in_dir(&path).map_err(|_| "无法在文件管理器中显示此文件".into())
    } else {
        let path = crate::launch::terminal_path(&path)?;
        app.opener().open_path(path, None::<&str>).map_err(|_| "无法使用默认应用打开，请检查文件关联".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_paths_enforce_containment_reveal_only_and_uri_safety() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("workspace");
        let outside = temp.path().join("outside");
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let inside_file = root.join("src/a.ts");
        let plain_file = root.join("file.txt");
        let outside_file = outside.join("key.txt");
        std::fs::write(&inside_file, "a").unwrap();
        std::fs::write(&plain_file, "test").unwrap();
        std::fs::write(&outside_file, "k").unwrap();

        // Symlink / Windows junction pointing outside the conversation directory.
        let link = root.join("link");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        #[cfg(windows)]
        {
            let status = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(&link)
                .arg(&outside)
                .stdout(std::process::Stdio::null())
                .status()
                .unwrap();
            assert!(status.success(), "无法创建联接点");
        }

        // resolve_inside_with_hints allows valid inside paths (relative with location, dir, hinted).
        assert_eq!(
            resolve_inside_with_hints(&root, temp.path(), "src/a.ts:3", &[]).unwrap(),
            inside_file.canonicalize().unwrap()
        );
        assert!(resolve_inside_with_hints(&root, temp.path(), &root.join("src").display().to_string(), &[]).is_ok());

        // Plain resolve follows the link, while resolve_inside_with_hints refuses escape targets.
        assert!(resolve(Some(&root), temp.path(), "link/key.txt").is_ok());
        let escape_err = resolve_inside_with_hints(&root, temp.path(), "link/key.txt", &[]).unwrap_err();
        assert!(escape_err.contains("不在对话目录内"), "{escape_err}");
        assert!(resolve_inside_with_hints(&root, temp.path(), &link.join("key.txt").display().to_string(), &[]).is_err());
        assert!(resolve_inside_with_hints(&root, temp.path(), "link", &[]).is_err());
        assert!(resolve_inside_with_hints(&root, temp.path(), "../outside/key.txt", &[]).is_err());
        assert!(resolve_inside_with_hints(&root, temp.path(), &outside_file.display().to_string(), &[]).is_err());
        assert!(resolve_inside_with_hints(
            &root,
            temp.path(),
            "key.txt",
            &[outside_file.display().to_string()],
        )
        .is_err());

        // reveal_only protects executables and scripts from direct launch while allowing plain files/dirs.
        for exe in ["run.cmd", "run.exe", "run.bat", "run.ps1"] {
            assert!(reveal_only(Path::new(exe)), "{exe} should be reveal_only");
        }
        #[cfg(windows)]
        for script in ["run.js", "run.py", "run.sh"] {
            assert!(reveal_only(Path::new(script)), "{script} should be reveal_only on Windows");
        }
        assert!(!reveal_only(&plain_file));
        assert!(!reveal_only(&root.join("src")));

        // resolve rejects remote (None) directory, NUL/control/non-file URIs, missing, and oversized paths.
        assert!(resolve(None, temp.path(), &plain_file.display().to_string()).is_err());
        for bad in [
            "",
            "missing.txt",
            "file.txt\n",
            "file:///tmp/%00",
            "https://example.com/file.txt",
            "javascript:alert(1)",
        ] {
            assert!(resolve(Some(&root), temp.path(), bad).is_err(), "{bad}");
        }
        assert!(resolve(Some(&root), temp.path(), &"a".repeat(8193)).is_err());
    }
}

