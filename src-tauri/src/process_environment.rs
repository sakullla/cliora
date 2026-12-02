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

/// The native program an npm batch shim (`name.cmd`, or its extensionless
/// sibling) starts, when that program is an `.exe` inside the same installation.
/// A child process spawned without a shell cannot run a batch file (Node rejects
/// it with `EINVAL`), so a variable that names "the CLI to execute" must name
/// the image the shim forwards to. Returns `None` when the shim runs a script
/// through an interpreter, points outside its `node_modules`, or is unreadable.
pub(crate) fn npm_shim_native_entry(shim: &std::path::Path) -> Option<PathBuf> {
    use std::io::Read;
    use std::path::Component;
    let is_batch = |path: &std::path::Path| {
        path.extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"))
    };
    let script_path = if is_batch(shim) {
        shim.to_path_buf()
    } else if shim.extension().is_none() {
        ["cmd", "bat"].iter().map(|ext| shim.with_extension(ext)).find(|path| path.is_file())?
    } else {
        return None;
    };
    let directory = script_path.parent()?;
    let mut script = String::new();
    std::fs::File::open(&script_path).ok()?.take(16_384).read_to_string(&mut script).ok()?;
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
    // A launcher before the target (`"%_prog%"`) means an interpreter runs a
    // script; only a shim that starts the image itself is accepted.
    if !launcher.trim().trim_start_matches('@').trim().is_empty() {
        return None;
    }
    let relative = std::path::Path::new(relative);
    let mut parts = relative.components();
    if !matches!(parts.next(), Some(Component::Normal(first)) if first == "node_modules")
        || !relative.components().all(|part| matches!(part, Component::Normal(_)))
        || !relative.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
    {
        return None;
    }
    let entry = directory.join(relative);
    entry.is_file().then_some(entry)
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
