//! The SSH target a conversation runs on (ADR-7).
//!
//! Files and commands run on the target through its signed remote agent.
//! The desktop resolves approvals against the target's session and extra roots.
//! Streaming terminals use a separate SSH transport for their standard streams.

use std::process::Command;

use crate::remote::{self, RemoteTarget};

/// The most text one remote read returns before the answer is marked truncated.
const MAX_READ_BYTES: usize = 4 * 1024 * 1024;
/// The most entries one remote listing walks before it is marked truncated.
const MAX_LIST: usize = 2_000;

/// One resolved path on the target, and whether it is inside a directory this
/// conversation may serve without asking.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct RemotePath {
    pub path: String,
    pub inside: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum RemoteGitStatus {
    GitMissing,
    NotGitRepo,
    Ok {
        status_bytes: Vec<u8>,
        numstat_bytes: Vec<u8>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct RemoteGitFileDiff {
    pub old_bytes: Option<Vec<u8>>,
    pub new_bytes: Option<Vec<u8>>,
}

/// The verified channel to one SSH target.
pub(crate) struct TargetChannel {
    target: RemoteTarget,
    /// The session directory, resolved on the target.
    root: String,
    /// The additional directories of this attempt, resolved on the target.
    extra_roots: Vec<String>,
}

impl TargetChannel {
    /// Verify the channel and resolve the conversation's directories on the
    /// target. A target that cannot answer this is not a channel this host will
    /// publish file or terminal services for.
    pub(crate) fn open(target: RemoteTarget, directory: &str, additional: &[String]) -> Result<Self, String> {
        let mut line = String::from(
            "sh -c 'root=$1; shift; cd \"$root\" >/dev/null 2>&1 || exit 3; pwd -P; for dir in \"$@\"; do readlink -f \"$dir\" 2>/dev/null || exit 4; done' cliora",
        );
        line.push(' ');
        line.push_str(&remote::shell_quote(directory));
        for dir in additional {
            line.push(' ');
            line.push_str(&remote::shell_quote(dir));
        }
        let output = remote::run_command(&target, &line).map_err(|error| error.to_string())?;
        let mut lines = output.stdout.lines().map(str::trim).filter(|line| !line.is_empty());
        let root = lines.next().unwrap_or_default().to_owned();
        if root.is_empty() {
            return Err("SSH 目标的工作目录无法解析".into());
        }
        let extra_roots = lines.map(ToOwned::to_owned).collect();
        Ok(Self { target, root, extra_roots })
    }

    pub(crate) fn target(&self) -> &RemoteTarget {
        &self.target
    }

    pub(crate) fn root(&self) -> &str {
        &self.root
    }

    /// Resolve one requested path on the target and say whether it is inside a
    /// directory this conversation may serve without asking.
    pub(crate) fn resolve(&self, requested: &str) -> Result<RemotePath, String> {
        let mut line = String::from(
            "sh -c 'req=$1; root=$2; shift 2; cd \"$root\" >/dev/null 2>&1 || exit 3; p=$(readlink -f \"$req\" 2>/dev/null); if [ -z \"$p\" ]; then case \"$req\" in /*) p=$req;; *) p=$root/$req;; esac; fi; inside=0; for r in \"$root\" \"$@\"; do case \"$p\" in \"$r\"|\"$r\"/*) inside=1;; esac; done; printf \"%s\\n%s\\n\" \"$inside\" \"$p\"' cliora",
        );
        line.push(' ');
        line.push_str(&remote::shell_quote(requested));
        line.push(' ');
        line.push_str(&remote::shell_quote(&self.root));
        for dir in &self.extra_roots {
            line.push(' ');
            line.push_str(&remote::shell_quote(dir));
        }
        let output = remote::run_command(&self.target, &line).map_err(|error| error.to_string())?;
        let mut lines = output.stdout.lines().map(str::trim);
        let inside = lines.next() == Some("1");
        let path = lines.next().unwrap_or_default().to_owned();
        if path.is_empty() {
            return Err("无法在目标主机解析请求的路径".into());
        }
        Ok(RemotePath { path, inside })
    }

    /// Read a regular file's text on the target. A path that is not a regular
    /// file is refused there; a read past the bound is marked truncated.
    pub(crate) fn read_text(&self, path: &str) -> Result<(String, bool), String> {
        let line = format!(
            "sh -c 'p=$1; max=$2; test -f \"$p\" || exit 4; head -c \"$max\" \"$p\" | base64' cliora {} {}",
            remote::shell_quote(path),
            remote::shell_quote(&(MAX_READ_BYTES + 1).to_string()),
        );
        let bytes = remote::run_command(&self.target, &line).map_err(|error| error.to_string())?.stdout.into_bytes();
        let decoded = decode_base64(&bytes);
        let truncated = decoded.len() > MAX_READ_BYTES;
        let text = String::from_utf8_lossy(&decoded[..decoded.len().min(MAX_READ_BYTES)]).into_owned();
        Ok((text, truncated))
    }

    /// The kernel atomically replaces the approved target path with the supplied bytes.
    pub(crate) fn write_text(&self, path: &str, content: &str) -> Result<(), String> {
        remote::write_acp_text(&self.target, path, content.as_bytes()).map_err(|error| error.to_string())
    }

    /// The files under the session directory, as relative `/`-separated paths.
    /// The walk happens on the target, and it is bounded there.
    pub(crate) fn list_files(&self, limit: usize) -> Result<(Vec<String>, bool), String> {
        let limit = limit.clamp(1, MAX_LIST);
        let line = format!(
            "sh -c 'root=$1; limit=$2; cd \"$root\" || exit 3; find . -mindepth 1 -maxdepth 6 \\( -name .git -o -name node_modules -o -name target \\) -prune -o -type f -print 2>/dev/null | head -n \"$limit\"' cliora {} {}",
            remote::shell_quote(&self.root),
            remote::shell_quote(&(limit + 1).to_string()),
        );
        let output = remote::run_command(&self.target, &line).map_err(|error| error.to_string())?;
        let mut files: Vec<String> = output
            .stdout
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(|line| line.trim_start_matches("./").to_owned())
            .filter(|line| !line.is_empty())
            .collect();
        let truncated = files.len() > limit;
        files.truncate(limit);
        Ok((files, truncated))
    }

    /// Read-only Git status on the verified SSH target. Returns `Ok(None)` when
    /// the target directory is not inside a Git repository, or raw porcelain v2
    /// `-z` status + `HEAD` numstat bytes when it is.
    pub(crate) fn git_status(&self) -> Result<RemoteGitStatus, String> {
        let line = format!(
            "sh -c 'root=$1; cd \"$root\" >/dev/null 2>&1 || exit 3; command -v git >/dev/null 2>&1 || {{ printf \"MISSING\\n\"; exit 0; }}; top=$(GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 git rev-parse --show-toplevel 2>/dev/null) || {{ printf \"NOT_GIT\\n\"; exit 0; }}; cd \"$top\" || exit 3; printf \"OK\\n\"; GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 git status --porcelain=v2 -z --branch --no-ahead-behind --untracked-files=all 2>/dev/null | head -c 2097153 | base64 | tr -d \"\\r\\n\"; printf \"\\n\"; GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 git diff --numstat -z HEAD 2>/dev/null | head -c 2097153 | base64 | tr -d \"\\r\\n\"; printf \"\\n\"' cliora {}",
            remote::shell_quote(&self.root),
        );
        let output = remote::run_command(&self.target, &line).map_err(|error| error.to_string())?;
        let mut lines = output.stdout.lines();
        match lines.next().map(str::trim) {
            Some("MISSING") => Ok(RemoteGitStatus::GitMissing),
            Some("NOT_GIT") => Ok(RemoteGitStatus::NotGitRepo),
            Some("OK") => {
                let status_b64 = lines.next().unwrap_or_default();
                let numstat_b64 = lines.next().unwrap_or_default();
                Ok(RemoteGitStatus::Ok {
                    status_bytes: decode_base64(status_b64.as_bytes()),
                    numstat_bytes: decode_base64(numstat_b64.as_bytes()),
                })
            }
            _ => Err("无法读取远端 Git 状态".into()),
        }
    }

    /// Read-only `HEAD` blob and current worktree bytes for one relative path on
    /// the verified SSH target (each capped at `max_bytes + 1` bytes). Symbolic
    /// links — both leaf links and intermediate directory symlinks escaping the
    /// canonical repository root — are refused.
    pub(crate) fn git_file_diff(
        &self,
        rel_path: &str,
        head_path: &str,
        max_bytes: usize,
    ) -> Result<RemoteGitFileDiff, String> {
        let cap = max_bytes + 1;
        let line = format!(
            "sh -c 'root=$1; rel=$2; hpath=$3; cap=$4; cd \"$root\" >/dev/null 2>&1 || exit 3; top=$(GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 git rev-parse --show-toplevel 2>/dev/null) || exit 5; cd \"$top\" || exit 3; top_real=$(pwd -P); cur=\"$rel\"; while [ \"$cur\" != \".\" ] && [ \"$cur\" != \"/\" ] && [ -n \"$cur\" ]; do if [ -L \"$cur\" ]; then printf \"SYMLINK\\n\"; exit 0; fi; next=$(dirname \"$cur\"); [ \"$next\" = \"$cur\" ] && break; cur=\"$next\"; done; if [ -e \"$rel\" ]; then real=$(readlink -f \"$rel\" 2>/dev/null || true); case \"$real\" in \"$top_real\"/*) ;; *) printf \"SYMLINK\\n\"; exit 0;; esac; fi; printf \"OK\\n\"; if GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 git cat-file -e \"HEAD:$hpath\" 2>/dev/null; then printf \"1\\n\"; GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 git show \"HEAD:$hpath\" 2>/dev/null | head -c \"$cap\" | base64 | tr -d \"\\r\\n\"; printf \"\\n\"; else printf \"0\\n\\n\"; fi; if [ -f \"$rel\" ] && [ ! -L \"$rel\" ]; then printf \"1\\n\"; head -c \"$cap\" \"$rel\" | base64 | tr -d \"\\r\\n\"; printf \"\\n\"; else printf \"0\\n\\n\"; fi' cliora {} {} {} {}",
            remote::shell_quote(&self.root),
            remote::shell_quote(rel_path),
            remote::shell_quote(head_path),
            remote::shell_quote(&cap.to_string()),
        );
        let output = remote::run_command(&self.target, &line).map_err(|error| error.to_string())?;
        let mut lines = output.stdout.lines();
        match lines.next().map(str::trim) {
            Some("SYMLINK") => return Err("目标文件或上级目录为符号链接，已拒绝读取".into()),
            Some("OK") => {}
            _ => return Err("无法读取远端 Git 文件差异".into()),
        }
        let has_old = lines.next().map(str::trim) == Some("1");
        let old_b64 = lines.next().unwrap_or_default();
        let has_new = lines.next().map(str::trim) == Some("1");
        let new_b64 = lines.next().unwrap_or_default();
        Ok(RemoteGitFileDiff {
            old_bytes: has_old.then(|| decode_base64(old_b64.as_bytes())),
            new_bytes: has_new.then(|| decode_base64(new_b64.as_bytes())),
        })
    }

    /// The process that runs one terminal command *on the target*. This machine
    /// starts only the transport; the wrapper is fixed and every argument is
    /// quoted data.
    pub(crate) fn command(&self, cwd: &str, command: &str, args: &[String], shell_line: bool) -> Command {
        let mut values = vec![cwd];
        if shell_line {
            values.extend(["sh", "-c", command, "sh"]);
        } else {
            values.push(command);
        }
        values.extend(args.iter().map(String::as_str));
        let mut line = String::from(r#"exec "$HOME/.cliora/agent/cliora-remote-agent" --session-child"#);
        for value in values {
            line.push(' ');
            line.push_str(&remote::shell_quote(value));
        }
        #[cfg(test)]
        if let Some(local) = remote::local_terminal_command(&self.target, &line) {
            return local;
        }
        remote::terminal_command(&self.target, &line)
    }
}

fn decode_base64(bytes: &[u8]) -> Vec<u8> {
    use base64::Engine as _;
    let text: String = String::from_utf8_lossy(bytes).chars().filter(|character| !character.is_whitespace()).collect();
    base64::engine::general_purpose::STANDARD.decode(text.as_bytes()).unwrap_or_default()
}

#[cfg(test)]
#[path = "../../../tests/launch/acp_ssh_services.rs"]
mod tests;

#[cfg(test)]
mod git_diff_security_tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn git_file_diff_refuses_intermediate_directory_symlink_escaping_repo() {
        let fixture = RemoteTarget {
            id: "ssh-dir-symlink".into(),
            name: "fixture-ssh-dir-symlink".into(),
            host: "fixture-ssh-dir-symlink.invalid".into(),
            port: 22,
            user: "fixture".into(),
            auth_method: "key".into(),
            identity_file: None,
            ssh_config: None,
            default_path: None,
            enabled: true,
            created_at: 1,
            updated_at: 1,
        };
        remote::with_fixture_target(&fixture, |home| {
            let repo = std::path::Path::new(home).join("repo");
            let outside = std::path::Path::new(home).join("outside");
            std::fs::create_dir_all(&repo).unwrap();
            std::fs::create_dir_all(&outside).unwrap();
            std::fs::write(outside.join("secret.txt"), "top-secret\n").unwrap();

            assert!(Command::new("git")
                .arg("-C")
                .arg(&repo)
                .args(["init", "-b", "main"])
                .status()
                .unwrap()
                .success());
            std::fs::write(repo.join("normal.txt"), "ok\n").unwrap();
            assert!(Command::new("git")
                .arg("-C")
                .arg(&repo)
                .args(["add", "."])
                .status()
                .unwrap()
                .success());
            assert!(Command::new("git")
                .arg("-C")
                .arg(&repo)
                .args(["commit", "-m", "init"])
                .env("GIT_AUTHOR_NAME", "Test")
                .env("GIT_AUTHOR_EMAIL", "t@t")
                .env("GIT_COMMITTER_NAME", "Test")
                .env("GIT_COMMITTER_EMAIL", "t@t")
                .status()
                .unwrap()
                .success());

            // Create an intermediate directory symlink pointing outside the repo.
            std::os::unix::fs::symlink(&outside, repo.join("linkdir")).unwrap();
            let channel = TargetChannel::open(fixture.clone(), &repo.display().to_string(), &[]).unwrap();

            // Regular file inside the repo still succeeds.
            let ok_diff = channel.git_file_diff("normal.txt", "normal.txt", 4096).unwrap();
            assert_eq!(ok_diff.new_bytes.as_deref(), Some(b"ok\n".as_slice()));

            // File reached through an intermediate directory symlink must be rejected.
            let err = channel
                .git_file_diff("linkdir/secret.txt", "linkdir/secret.txt", 4096)
                .unwrap_err();
            assert!(err.contains("符号链接"), "目录符号链接穿越必须被拒绝：{err}");
        });
    }
}
