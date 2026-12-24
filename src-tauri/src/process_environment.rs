use std::env;
use std::ffi::OsString;
use std::path::PathBuf;
use std::process::Command;

/// Filename suffixes one Windows installation publishes for the same command,
/// most specific first. An npm install ships `name`, `name.cmd` and `name.ps1`;
/// the extensionless file is a Unix shim and never a Win32 image.
#[cfg(windows)]
pub(crate) fn windows_program_suffixes() -> &'static [&'static str] {
    &[".exe", ".cmd", ".bat", ".ps1"]
}

/// Suffixes that can answer a direct child-process launch. A `.ps1` file is a
/// PowerShell script: an interactive shell can run it, `CreateProcess` cannot,
/// so a spawn-only caller must never resolve to one. `.cmd`/`.bat` are batch
/// files and need the command interpreter as their program image.
#[cfg(windows)]
pub(crate) fn windows_spawn_suffixes() -> &'static [&'static str] {
    &[".exe", ".cmd", ".bat"]
}

/// The native `.exe` image an npm Windows shim (`name.cmd`, `name.bat`,
/// `name.ps1`, or its extensionless sibling) resolves to inside the same
/// installation.
///
/// Supports both npm packaging shapes:
/// 1. Direct `.exe` shims (`"%dp0%\node_modules\pkg\bin\cli.exe" %*`), and
/// 2. JS wrapper shims (`"%_prog%" "%dp0%\node_modules\pkg\bin\cli.js" %*`)
///    whose package ships a native `<name>.exe` in a Windows platform
///    `optionalDependencies` / `dependencies` package (nested, hoisted, or
///    pnpm-sibling) or under its own `vendor/` or `bin/` directory.
///
/// A child process spawned without a shell (`execFile` / `spawn`) cannot run a
/// batch file on Windows (`EINVAL`), so any bridge binding the selected CLI
/// installation resolves through here first. Returns `None` for pure-JS CLIs
/// with no bundled `.exe`, paths escaping `node_modules`, or unreadable shims.
pub(crate) fn npm_shim_native_entry(shim: &std::path::Path) -> Option<PathBuf> {
    npm_shim_native_entry_for_arch(shim, std::env::consts::ARCH)
}

fn npm_shim_native_entry_for_arch(shim: &std::path::Path, arch: &str) -> Option<PathBuf> {
    use std::io::Read;
    use std::path::Component;
    let ext_lower = |path: &std::path::Path| {
        path.extension()
            .and_then(|ext| ext.to_str())
            .map(str::to_ascii_lowercase)
    };
    let script_path = match ext_lower(shim).as_deref() {
        Some("cmd" | "bat") => shim.to_path_buf(),
        None | Some("ps1") => ["cmd", "bat"]
            .iter()
            .map(|ext| shim.with_extension(ext))
            .find(|path| path.is_file())?,
        _ => return None,
    };
    let directory = script_path.parent()?;
    let stem = script_path.file_stem()?.to_str()?;
    if stem.is_empty() {
        return None;
    }
    let mut script = String::new();
    std::fs::File::open(&script_path)
        .ok()?
        .take(16_384)
        .read_to_string(&mut script)
        .ok()?;
    let script = script.replace('\\', "/");
    let invocation = script.trim_end().lines().last()?;
    let target = invocation
        .trim_end()
        .strip_suffix("%*")?
        .trim_end()
        .strip_suffix('"')?;
    let (launcher, relative) = target
        .rsplit_once("\"%dp0%/")
        .or_else(|| target.rsplit_once("\"%~dp0/"))
        .or_else(|| target.rsplit_once("\"%~dp0"))?;
    let relative_path = std::path::Path::new(relative);
    let mut parts = relative_path.components();
    if !matches!(parts.next(), Some(Component::Normal(first)) if first == "node_modules")
        || !relative_path
            .components()
            .all(|part| matches!(part, Component::Normal(_)))
    {
        return None;
    }
    let target_ext = ext_lower(relative_path);
    // Shape 1: direct `.exe` invocation without an interpreter launcher.
    if target_ext.as_deref() == Some("exe") {
        if !launcher.trim().trim_start_matches('@').trim().is_empty() {
            return None;
        }
        let entry = directory.join(relative_path);
        return entry.is_file().then_some(entry);
    }
    // Shape 2: Node JS wrapper (`*.js` / `*.mjs` / `*.cjs`) that launches a
    // platform `.exe` bundled in the same npm installation.
    if !matches!(target_ext.as_deref(), Some("js" | "mjs" | "cjs")) {
        return None;
    }
    let pkg_name = npm_package_name_from_relative(relative_path)?;
    let pkg_root = directory.join("node_modules").join(&pkg_name);
    if !pkg_root.is_dir() {
        return None;
    }
    let target_exe = format!("{stem}.exe");
    find_npm_package_windows_exe(directory, &pkg_root, &target_exe, arch)
}

fn npm_package_name_from_relative(relative: &std::path::Path) -> Option<PathBuf> {
    use std::path::Component;
    let mut parts = relative.components();
    if !matches!(parts.next(), Some(Component::Normal(first)) if first == "node_modules") {
        return None;
    }
    let first = match parts.next()? {
        Component::Normal(name) => name,
        _ => return None,
    };
    if first.to_string_lossy().starts_with('@') {
        let second = match parts.next()? {
            Component::Normal(name) => name,
            _ => return None,
        };
        Some(PathBuf::from(first).join(second))
    } else {
        Some(PathBuf::from(first))
    }
}

fn is_safe_npm_dep_name(name: &str) -> bool {
    let mut parts = name.split('/');
    let Some(first) = parts.next() else {
        return false;
    };
    let valid_part = |part: &str| {
        !part.is_empty()
            && part != "."
            && part != ".."
            && !part.contains('\\')
            && !part.chars().any(char::is_control)
    };
    if first.starts_with('@') {
        let Some(second) = parts.next() else {
            return false;
        };
        parts.next().is_none() && valid_part(first) && valid_part(second)
    } else {
        parts.next().is_none() && valid_part(first)
    }
}

fn matches_windows_arch_package(name: &str, arch: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let has_win = lower.contains("win32") || lower.contains("windows");
    if !has_win {
        return false;
    }
    match arch {
        "aarch64" => lower.contains("arm64") || lower.contains("aarch64"),
        _ => lower.contains("x64") || lower.contains("x86_64") || lower.contains("amd64"),
    }
}

fn find_npm_package_windows_exe(
    install_dir: &std::path::Path,
    pkg_root: &std::path::Path,
    target_exe: &str,
    arch: &str,
) -> Option<PathBuf> {
    use std::io::Read;
    let mut roots = Vec::new();
    let canonical_pkg = pkg_root.canonicalize().ok();
    let pnpm_node_modules = canonical_pkg.as_deref().and_then(|path| {
        let parent = path.parent()?;
        // Scoped package `@scope/name` has `node_modules` two levels up.
        if parent.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with('@')) {
            parent.parent().filter(|gp| gp.file_name().and_then(|n| n.to_str()) == Some("node_modules"))
        } else {
            Some(parent).filter(|p| p.file_name().and_then(|n| n.to_str()) == Some("node_modules"))
        }
    });

    if let Ok(file) = std::fs::File::open(pkg_root.join("package.json")) {
        let mut raw = String::new();
        if file.take(65_536).read_to_string(&mut raw).is_ok() {
            if let Ok(manifest) = serde_json::from_str::<serde_json::Value>(&raw) {
                for section in ["optionalDependencies", "dependencies"] {
                    if let Some(map) = manifest.get(section).and_then(serde_json::Value::as_object) {
                        for dep in map.keys() {
                            if !is_safe_npm_dep_name(dep) || !matches_windows_arch_package(dep, arch) {
                                continue;
                            }
                            for candidate in [
                                pkg_root.join("node_modules").join(dep),
                                install_dir.join("node_modules").join(dep),
                            ] {
                                if candidate.is_dir() && !roots.contains(&candidate) {
                                    roots.push(candidate);
                                }
                            }
                            if let Some(nm) = pnpm_node_modules {
                                let sibling = nm.join(dep);
                                if sibling.is_dir() && !roots.contains(&sibling) {
                                    roots.push(sibling);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    for local in [pkg_root.join("vendor"), pkg_root.join("bin")] {
        if local.is_dir() && !roots.contains(&local) {
            roots.push(local);
        }
    }

    let arch_hint = if arch == "aarch64" { "aarch64" } else { "x86_64" };
    let mut fallback: Option<PathBuf> = None;
    for root in roots {
        if let Some(found) = search_exe_bounded(&root, target_exe, arch_hint, 4, &mut 64) {
            let lower = found.to_string_lossy().to_ascii_lowercase();
            if lower.contains(arch_hint)
                || (arch == "aarch64" && lower.contains("arm64"))
                || (arch != "aarch64" && lower.contains("x64"))
                || !lower.contains("vendor")
            {
                return Some(found);
            }
            fallback.get_or_insert(found);
        }
    }
    fallback
}

fn search_exe_bounded(
    dir: &std::path::Path,
    target_exe: &str,
    arch_hint: &str,
    depth: usize,
    budget: &mut usize,
) -> Option<PathBuf> {
    if *budget == 0 {
        return None;
    }
    let mut entries: Vec<PathBuf> = std::fs::read_dir(dir)
        .ok()?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .collect();
    entries.sort();
    let mut subdirs = Vec::new();
    for path in entries {
        if *budget == 0 {
            break;
        }
        *budget -= 1;
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_file() {
            if path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.eq_ignore_ascii_case(target_exe))
            {
                return Some(path);
            }
        } else if meta.is_dir() && depth > 0 {
            if path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.eq_ignore_ascii_case("node_modules"))
            {
                continue;
            }
            subdirs.push(path);
        }
    }
    // Prefer subdirectories matching the target architecture first.
    subdirs.sort_by_key(|path| {
        let lower = path.to_string_lossy().to_ascii_lowercase();
        let matches = lower.contains(arch_hint)
            || (arch_hint == "aarch64" && lower.contains("arm64"))
            || (arch_hint == "x86_64" && lower.contains("x64"));
        !matches
    });
    for subdir in subdirs {
        if let Some(found) = search_exe_bounded(&subdir, target_exe, arch_hint, depth - 1, budget) {
            return Some(found);
        }
    }
    None
}

/// Finder-launched macOS apps do not inherit the user's terminal PATH. Keep the
/// recovered PATH on child commands rather than mutating the process environment.
pub(crate) fn path() -> Option<OsString> {
    #[cfg(target_os = "macos")]
    {
        static SHELL_PATH: std::sync::LazyLock<Option<OsString>> =
            std::sync::LazyLock::new(login_shell_path);
        merged_macos_path(
            SHELL_PATH.as_deref(),
            env::var_os("PATH").as_deref(),
            dirs::home_dir().as_deref(),
        )
    }
    #[cfg(not(target_os = "macos"))]
    env::var_os("PATH")
}

pub(crate) fn directories() -> Vec<PathBuf> {
    path()
        .map(|value| env::split_paths(&value).collect())
        .unwrap_or_default()
}

pub(crate) fn apply(command: &mut Command) {
    if let Some(path) = path() {
        command.env("PATH", path);
    }
}

#[cfg(any(target_os = "macos", all(test, unix)))]
fn merged_macos_path(
    shell: Option<&std::ffi::OsStr>,
    inherited: Option<&std::ffi::OsStr>,
    home: Option<&std::path::Path>,
) -> Option<OsString> {
    let mut directories = Vec::new();
    let mut add = |directory: PathBuf| {
        // Empty/relative PATH entries must not make a project-local file a CLI.
        if directory.is_absolute() && !directories.contains(&directory) {
            directories.push(directory);
        }
    };
    for value in [shell, inherited].into_iter().flatten() {
        for directory in env::split_paths(value) {
            add(directory);
        }
    }
    if let Some(home) = home {
        for directory in [
            ".local/bin",
            ".npm-global/bin",
            ".npm/bin",
            ".volta/bin",
            ".asdf/shims",
            ".local/share/mise/shims",
            ".bun/bin",
        ] {
            add(home.join(directory));
        }
    }
    for directory in [
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
    ] {
        add(PathBuf::from(directory));
    }
    env::join_paths(directories).ok()
}

#[cfg(any(target_os = "macos", test))]
fn parse_shell_path(bytes: &[u8]) -> Option<OsString> {
    let marker = b"\0CLIORA_PATH\0";
    let start = bytes
        .windows(marker.len())
        .rposition(|part| part == marker)?
        + marker.len();
    let end = bytes[start..].iter().position(|byte| *byte == 0)? + start;
    let value = std::str::from_utf8(&bytes[start..end]).ok()?;
    (!value.is_empty()).then(|| OsString::from(value))
}

#[cfg(target_os = "macos")]
fn login_shell_path() -> Option<OsString> {
    use std::io::Read;
    use std::process::Stdio;
    use std::time::{Duration, Instant};

    let shell = env::var_os("SHELL")
        .map(PathBuf::from)
        .filter(|shell| shell.is_absolute() && shell.is_file())
        .unwrap_or_else(|| PathBuf::from("/bin/zsh"));
    // printf is available in zsh, bash and fish. Fish stores PATH as a list.
    let script = if shell.file_name().is_some_and(|name| name == "fish") {
        "printf '\\0CLIORA_PATH\\0%s\\0' (string join : $PATH)"
    } else {
        "printf '\\0CLIORA_PATH\\0%s\\0' \"$PATH\""
    };
    let mut child = Command::new(shell)
        .args(["-ilc", script])
        .current_dir(dirs::home_dir().unwrap_or_else(|| PathBuf::from("/")))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let stdout = child.stdout.take()?;
    let (sender, receiver) = std::sync::mpsc::channel();
    // Drain startup output while waiting, so a noisy shell rc cannot fill the pipe.
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stdout.take(64 * 1024).read_to_end(&mut bytes);
        let _ = sender.send(bytes);
    });
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => {
                let bytes = receiver.recv_timeout(Duration::from_millis(100)).ok()?;
                return parse_shell_path(&bytes);
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn npm_shim_resolves_only_a_native_image_inside_its_installation() {
        let root = tempfile::tempdir().unwrap();
        let exe = root.path().join("node_modules/@anthropic-ai/claude-code/bin/claude.exe");
        std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
        std::fs::write(&exe, b"MZ").unwrap();
        let shim = root.path().join("claude.cmd");
        std::fs::write(&shim, "@ECHO off\r\nGOTO start\r\n:start\r\nSETLOCAL\r\n\"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe\"   %*\r\n").unwrap();
        assert_eq!(npm_shim_native_entry(&shim).as_deref(), Some(exe.as_path()));
        // The extensionless sibling resolves through the batch file next to it.
        assert_eq!(npm_shim_native_entry(&root.path().join("claude")).as_deref(), Some(exe.as_path()));

        let script = root.path().join("other.cmd");
        std::fs::write(&script, "SET \"_prog=node\"\r\n\"%_prog%\"  \"%dp0%\\node_modules\\x\\cli.js\" %*\r\n").unwrap();
        assert_eq!(npm_shim_native_entry(&script), None);
        let escape = root.path().join("escape.cmd");
        std::fs::write(&escape, "\"%dp0%\\..\\evil.exe\" %*\r\n").unwrap();
        assert_eq!(npm_shim_native_entry(&escape), None);
        assert_eq!(npm_shim_native_entry(&exe), None);

        // Generic JS wrapper shim + platform optionalDependencies (e.g. `@openai/codex`,
        // `@anthropic-ai/claude-code`, or any other npm-wrapped native CLI) resolves its
        // matching `<cmd>.exe` automatically for both x64 and arm64.
        let pkg = root.path().join("node_modules/@openai/codex");
        std::fs::create_dir_all(pkg.join("bin")).unwrap();
        std::fs::write(pkg.join("bin/codex.js"), "#!/usr/bin/env node\n").unwrap();
        std::fs::write(
            pkg.join("package.json"),
            r#"{"name":"@openai/codex","optionalDependencies":{"@openai/codex-win32-x64":"1.0.0","@openai/codex-win32-arm64":"1.0.0"}}"#,
        )
        .unwrap();
        let x64_exe = root
            .path()
            .join("node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe");
        std::fs::create_dir_all(x64_exe.parent().unwrap()).unwrap();
        std::fs::write(&x64_exe, b"MZ").unwrap();
        let arm_exe = pkg
            .join("node_modules/@openai/codex-win32-arm64/vendor/aarch64-pc-windows-msvc/bin/codex.exe");
        std::fs::create_dir_all(arm_exe.parent().unwrap()).unwrap();
        std::fs::write(&arm_exe, b"MZ").unwrap();
        let codex_shim = root.path().join("codex.cmd");
        std::fs::write(
            &codex_shim,
            "@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js\" %*\r\n",
        )
        .unwrap();
        assert_eq!(npm_shim_native_entry_for_arch(&codex_shim, "x86_64").as_deref(), Some(x64_exe.as_path()));
        assert_eq!(npm_shim_native_entry_for_arch(&root.path().join("codex.ps1"), "x86_64").as_deref(), Some(x64_exe.as_path()));
        assert_eq!(npm_shim_native_entry_for_arch(&codex_shim, "aarch64").as_deref(), Some(arm_exe.as_path()));

        // A JS wrapper that bundles its binary directly in `<pkg>/vendor` also resolves.
        let bundled = root.path().join("node_modules/tool-cli");
        std::fs::create_dir_all(bundled.join("vendor/x86_64-pc-windows-msvc")).unwrap();
        let bundled_exe = bundled.join("vendor/x86_64-pc-windows-msvc/tool.exe");
        std::fs::write(&bundled_exe, b"MZ").unwrap();
        let tool_shim = root.path().join("tool.cmd");
        std::fs::write(&tool_shim, "\"%_prog%\" \"%dp0%\\node_modules\\tool-cli\\cli.js\" %*\r\n").unwrap();
        assert_eq!(npm_shim_native_entry_for_arch(&tool_shim, "x86_64").as_deref(), Some(bundled_exe.as_path()));
    }

    #[test]
    #[cfg(unix)]
    fn finder_path_recovers_shell_tools_and_homebrew_without_duplicates() {
        let value = merged_macos_path(
            Some(std::ffi::OsStr::new(
                "/Users/test/.nvm/versions/node/v24/bin:/opt/homebrew/bin:/usr/bin",
            )),
            Some(std::ffi::OsStr::new("/usr/bin:/bin:.:")),
            Some(std::path::Path::new("/Users/test")),
        )
        .unwrap();
        let paths: Vec<_> = env::split_paths(&value).collect();
        assert_eq!(
            paths[0],
            PathBuf::from("/Users/test/.nvm/versions/node/v24/bin")
        );
        assert_eq!(
            paths
                .iter()
                .filter(|path| path.as_path() == std::path::Path::new("/usr/bin"))
                .count(),
            1
        );
        assert!(paths.contains(&PathBuf::from("/Users/test/.local/bin")));
        assert!(paths.contains(&PathBuf::from("/opt/homebrew/bin")));
        assert!(paths.iter().all(|path| path.is_absolute()));
    }

    #[test]
    #[cfg(unix)]
    fn failed_shell_still_has_native_and_system_locations() {
        let value =
            merged_macos_path(None, None, Some(std::path::Path::new("/Users/test"))).unwrap();
        let paths: Vec<_> = env::split_paths(&value).collect();
        assert!(paths.contains(&PathBuf::from("/Users/test/.local/bin")));
        assert!(paths.contains(&PathBuf::from("/usr/local/bin")));
        assert!(paths.contains(&PathBuf::from("/usr/bin")));
    }

    #[test]
    fn shell_startup_messages_are_not_interpreted_as_path() {
        assert_eq!(
            parse_shell_path(b"welcome\n\0CLIORA_PATH\0/a path/bin:/usr/bin\0goodbye\n"),
            Some(OsString::from("/a path/bin:/usr/bin"))
        );
        assert!(parse_shell_path(b"/unmarked/bin").is_none());
        assert!(parse_shell_path(b"\0CLIORA_PATH\0/truncated/bin").is_none());
        assert!(parse_shell_path(b"\0CLIORA_PATH\0\0").is_none());
    }
}
