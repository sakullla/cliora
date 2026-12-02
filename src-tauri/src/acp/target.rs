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
