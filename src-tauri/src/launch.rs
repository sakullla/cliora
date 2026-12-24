use std::env;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::database::Database;
use crate::native::adapter::{self, Scope};
use crate::adapters::{self, AcpCommand, CliAdapter, LaunchForm, LaunchMode, Registry};
use crate::credentials::{CredentialStore, AppCredentialStore};
use crate::projects;
use crate::resources::skills;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TerminalId {
    Auto,
    /// In-app session host. Selectable on the existing terminal control.
    Workbench,
    WindowsTerminal,
    /// Standalone PowerShell 7 (`pwsh.exe`), installed separately from Windows PowerShell 5.
    Pwsh,
    PowerShell,
    Cmd,
    MacTerminal,
    Custom,
    GnomeTerminal,
    Konsole,
    Xterm,
    /// A desktop-form launch starts the installed application directly. This
    /// is a spawn-channel marker carried by the plan, never a selectable
    /// terminal preference.
    Desktop,
}

impl TerminalId {
    fn label(self) -> &'static str {
        match self {
            Self::Auto => "系统默认",
            Self::Workbench => "工作台",
            Self::WindowsTerminal => "Windows Terminal",
            Self::Pwsh => "PowerShell 7",
            Self::PowerShell => "Windows PowerShell",
            Self::Cmd => "CMD（命令提示符）",
            Self::MacTerminal => "Terminal",
            Self::Custom => "自定义",
            Self::GnomeTerminal => "GNOME Terminal",
            Self::Konsole => "Konsole",
            Self::Xterm => "XTerm",
            Self::Desktop => "桌面应用",
        }
    }

    fn binary(self) -> Option<&'static str> {
        match self {
            Self::Auto | Self::Workbench => None,
            Self::WindowsTerminal => Some("wt.exe"),
            Self::Pwsh => Some("pwsh.exe"),
            Self::PowerShell => Some("powershell.exe"),
            Self::Cmd => Some("cmd.exe"),
            Self::MacTerminal => Some("/usr/bin/open"),
            Self::Custom => None,
            Self::GnomeTerminal => Some("gnome-terminal"),
            Self::Konsole => Some("konsole"),
            Self::Xterm => Some("xterm"),
            Self::Desktop => None,
        }
    }

    fn platform(self) -> bool {
        match self {
            Self::Auto | Self::Workbench => true,
            Self::WindowsTerminal | Self::Pwsh | Self::PowerShell | Self::Cmd => cfg!(windows),
            Self::MacTerminal => cfg!(target_os = "macos"),
            Self::Custom => true,
            Self::GnomeTerminal | Self::Konsole | Self::Xterm => cfg!(target_os = "linux"),
            // Desktop launches bypass terminal selection entirely.
            Self::Desktop => false,
        }
    }
}

/// How a local new session talks to its CLI: an interactive terminal or an
/// ACP conversation in the workbench. It is independent of the terminal type,
/// of normal/YOLO and of the worktree preference, and never applies to a
/// remote project, a native login, a desktop application or a resumed record.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum InteractionMode {
    /// The historical launch: an interactive terminal.
    #[default]
    Terminal,
    /// ACP over the agent's standard input and output, inside the workbench.
    Acp,
}

impl InteractionMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Terminal => "terminal",
            Self::Acp => "acp",
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOption {
    pub id: TerminalId,
    pub label: &'static str,
    pub available: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchSettings {
    pub selected: TerminalId,
    pub terminals: Vec<TerminalOption>,
    pub presets: Vec<TerminalPreset>,
    pub custom: Option<CustomTerminal>,
    pub cli_mode: LaunchMode,
    pub project_mode: LaunchMode,
    /// How a local new session starts. A missing or unrecognized value reads as
    /// the terminal, so an installation from before this field keeps working.
    pub interaction: InteractionMode,
    /// Set when the stored interaction value cannot be recognized; the row is
    /// left unchanged and the setting shows the value actually read.
    pub interaction_error: Option<String>,
    /// `None` when the stored value cannot be recognized. The row is left unchanged.
    pub worktree_launch: Option<WorktreeLaunchMode>,
    pub worktree_launch_error: Option<String>,
}

/// A saved launch command. `{script}` is replaced with the script file; arguments are not passed through a shell.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomTerminal {
    pub program: String,
    pub args: Vec<String>,
}

/// An installed terminal whose launch command is already known. Choosing one only fills `CustomTerminal`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalPreset {
    pub id: String,
    pub label: String,
    pub program: String,
    pub args: Vec<String>,
}

struct KnownTerminal {
    id: &'static str,
    label: &'static str,
    args: &'static [&'static str],
    find: fn() -> Option<PathBuf>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
struct DefaultLaunchModes {
    #[serde(default)]
    cli: LaunchMode,
    #[serde(default)]
    project: LaunchMode,
}

/// Remote terminal intent is separate from native CLI conversation resume.
#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RemoteLaunchIntent {
    New,
    Reattach { #[serde(rename = "remoteSessionId")] remote_session_id: String },
    Resume { #[serde(rename = "remoteSessionId")] remote_session_id: String },
    /// Continue the CLI's own conversation where a remote history record ran:
    /// a new remote terminal in the record's directory, like a local history
    /// resume. Never with another session identity or a first prompt.
    Conversation { #[serde(rename = "nativeId")] native_id: String },
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchRequest {
    pub tool_id: String,
    pub project_id: Option<String>,
    pub session_id: Option<String>,
    #[serde(default)]
    pub directory: Option<String>,
    #[serde(default)]
    pub initial_prompt: Option<String>,
    pub mode: LaunchMode,
    /// Continue the latest session in the selected directory. Never combined
    /// with `session_id`. Absent requests stay a normal launch.
    #[serde(default)]
    pub resume_latest: bool,
    /// Native agent to start the new session with (`--agent`-style roster
    /// selection). Only a new session may carry one; the adapter maps it to
    /// verified native arguments. Absent keeps the historical launch.
    #[serde(default)]
    pub agent: Option<String>,
    /// Session-only parameters (`id` -> value) validated against the
    /// adapter's published options for the resolved installation. Absent or
    /// empty adds no arguments; an unknown id or unverified value fails the
    /// launch instead of silently falling back.
    #[serde(default)]
    pub session_options: Option<std::collections::BTreeMap<String, String>>,
    #[serde(default)]
    pub remote_intent: Option<RemoteLaunchIntent>,
    /// Explicit interaction for this launch only. Absent follows the stored
    /// preference; an explicit terminal is how a failed ACP launch retries in
    /// the same directory without changing the setting.
    #[serde(default)]
    pub interaction: Option<InteractionMode>,
}

/// Whether this launch may create a worktree. Absent and unknown values stay
/// on the directory the caller already chose.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum WorktreeIntent {
    #[default]
    Given,
    /// The stored launch preference decides, keeping its historical behaviour.
    Preference,
    /// The user explicitly asked for a new worktree: a plain directory or an
    /// unusable repository is an error, never a silent direct launch.
    Explicit,
    /// Retry the environment step of an already created worktree.
    PrepareRetry,
}

/// Options only an explicit creation or a prepare retry carries. Every field is
/// optional, so existing callers keep their exact request shape.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WorktreeLaunchOptions {
    /// What the parsed preview confirmed. Absent keeps the repository default.
    pub base: Option<crate::git_worktree::WorktreeBase>,
    /// An explicit branch name; a taken name is an error, never renamed.
    pub branch: Option<String>,
    /// Correlates the progress events of one explicit creation.
    pub operation_id: Option<String>,
    /// The directory an earlier attempt created, for a prepare retry.
    pub retry_directory: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchEnvelope {
    #[serde(flatten)]
    pub request: LaunchRequest,
    #[serde(default)]
    pub worktree_intent: WorktreeIntent,
    #[serde(default)]
    pub task_text: Option<String>,
    #[serde(default)]
    pub worktree: WorktreeLaunchOptions,
    /// Run the adapter's interactive authentication command in the conversation directory.
    #[serde(default)]
    pub acp_terminal_login: bool,
    /// The agent's own session to continue in a new ACP conversation (an
    /// entry of `acp_native_sessions`). The host prefers `session/resume`,
    /// then `session/load`; a resume that cannot happen starts a new session
    /// and says so, without sending the first prompt. Absent keeps a plain
    /// launch.
    #[serde(default)]
    pub resume_native_id: Option<String>,
    /// Source specification when this ACP launch forks directly inside the new
    /// child process (`session/fork`), avoiding cross-process session lock races.
    #[serde(skip)]
    pub fork_source: Option<crate::acp::AcpForkSource>,
    /// Protocol preference of this launch. Absent — and every launch and record
    /// written before this field — is v1 only, so an existing agent and an old
    /// record keep their exact handshake.
    #[serde(default)]
    pub protocol: Option<crate::acp::ProtocolPreference>,
    /// Additional working directories of this ACP session, absolute on the
    /// target host. A remote target is never checked against this machine.
    #[serde(default)]
    pub additional_directories: Vec<String>,
    /// The system prompt the session starts with, before the first user
    /// message. Only a mode the agent declared is sent; the rest is kept and
    /// reported by field.
    #[serde(default)]
    pub system_prompt: Option<crate::acp::SystemPromptSpec>,
    /// The MCP servers this session offers. The whole current set is resent on
    /// every new or resumed session, so a removed entry disappears.
    #[serde(default)]
    pub mcp_servers: Vec<crate::acp::McpServerSpec>,
    /// The mode, model and thought level this ACP launch chose before the
    /// session existed. Applied once the session is ready and before the first
    /// prompt; a value the agent did not declare keeps its default. Only an
    /// ACP launch may carry them.
    #[serde(default)]
    pub acp_initial_settings: Vec<crate::acp::AcpInitialSetting>,
    /// Attachments submitted with the first ACP turn alongside `initial_prompt`.
    /// Refused on non-ACP launches so attachments are never silently dropped.
    #[serde(default)]
    pub initial_attachments: Vec<crate::acp::AcpAttachment>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorktreeLaunchMode {
    Direct,
    Worktree,
}

struct WorktreeLaunch {
    intent: WorktreeIntent,
    task_text: Option<String>,
    options: WorktreeLaunchOptions,
}

impl WorktreeLaunch {
    fn given() -> Self {
        Self { intent: WorktreeIntent::Given, task_text: None, options: WorktreeLaunchOptions::default() }
    }

    /// An explicit creation is the only intent that reports progress stages.
    fn explicit(&self) -> bool {
        matches!(self.intent, WorktreeIntent::Explicit | WorktreeIntent::PrepareRetry)
    }
}

/// The worktree and ACP-directory part of one plan: what the launch asked for and where its
/// progress goes. Bundled so the planner keeps a readable argument list.
struct WorktreePlan<'a> {
    launch: WorktreeLaunch,
    additional_directories: &'a [String],
    progress: &'a mut dyn FnMut(crate::git_worktree::WorktreeProgress),
}

impl From<LaunchRequest> for LaunchEnvelope {
    fn from(request: LaunchRequest) -> Self {
        Self {
            request,
            worktree_intent: WorktreeIntent::Given,
            task_text: None,
            worktree: WorktreeLaunchOptions::default(),
            acp_terminal_login: false,
            resume_native_id: None,
            fork_source: None,
            protocol: None,
            additional_directories: Vec::new(),
            system_prompt: None,
            mcp_servers: Vec::new(),
            acp_initial_settings: Vec::new(),
            initial_attachments: Vec::new(),
        }
    }
}

/// The native session a conversation launch continues, after checking the
/// request can carry it: a conversation (an explicit terminal is refused, an
/// absent interaction becomes a conversation), never with a CLI session id, a
/// latest-session resume or a new worktree.
fn conversation_resume(envelope: &mut LaunchEnvelope) -> Result<Option<String>, LaunchPlanError> {
    let Some(native) = envelope.resume_native_id.as_deref().map(str::trim) else { return Ok(None) };
    let refuse = |message: &str| Err(LaunchPlanError::new(LaunchStage::Tool, message.into()));
    if native.is_empty() || native.chars().count() > 500 || native.chars().any(char::is_control) {
        return refuse("要恢复的原生会话编号无效");
    }
    if envelope.request.session_id.is_some() || envelope.request.resume_latest {
        return refuse("恢复 ACP 原生会话不能同时指定终端会话或恢复最近会话");
    }
    if envelope.worktree_intent != WorktreeIntent::Given {
        return refuse("恢复 ACP 原生会话不能新建工作树");
    }
    match envelope.request.interaction {
        Some(InteractionMode::Terminal) => return refuse("恢复 ACP 原生会话只能以 ACP 对话启动"),
        Some(InteractionMode::Acp) => {}
        None => envelope.request.interaction = Some(InteractionMode::Acp),
    }
    Ok(Some(native.to_owned()))
}

fn conversation_fork(envelope: &mut LaunchEnvelope) -> Result<Option<crate::acp::AcpForkSource>, LaunchPlanError> {
    let Some(mut fork) = envelope.fork_source.clone() else {
        return Ok(None);
    };
    let refuse = |message: &str| Err(LaunchPlanError::new(LaunchStage::Tool, message.into()));
    let source = fork.source_native_id.trim().to_owned();
    if source.is_empty() || source.chars().count() > 500 || source.chars().any(char::is_control) {
        return refuse("要分叉的原生会话编号无效");
    }
    fork.source_native_id = source;
    if envelope.resume_native_id.is_some() {
        return refuse("分叉 ACP 会话不能同时指定恢复原生会话编号");
    }
    if envelope.request.session_id.is_some() || envelope.request.resume_latest {
        return refuse("分叉 ACP 会话不能同时指定终端会话或恢复最近会话");
    }
    if envelope.worktree_intent != WorktreeIntent::Given {
        return refuse("分叉 ACP 会话不能新建工作树");
    }
    match envelope.request.interaction {
        Some(InteractionMode::Terminal) => return refuse("分叉 ACP 会话只能以 ACP 对话启动"),
        Some(InteractionMode::Acp) => {}
        None => envelope.request.interaction = Some(InteractionMode::Acp),
    }
    Ok(Some(fork))
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchResult {
    pub tool_id: String,
    pub project_id: Option<String>,
    pub mode: LaunchMode,
    pub terminal: TerminalId,
    /// terminal or acp: which host actually owns the session.
    pub interaction: InteractionMode,
    pub status: &'static str,
    pub session_id: Option<String>,
    pub remote_session_id: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

/// A managed connection key the CLI reads only from the OS environment
/// (adapter-declared via `connection_secret_via_launch_env`). The plan carries
/// the adapter-owned environment name and the credential-store reference; the
/// value is resolved from the system credential store at spawn time and never
/// serialized, logged, or returned through IPC.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LaunchCredential {
    pub env_name: String,
    pub secret_ref: String,
}

/// What a plan will run, without starting it. A confirmation dialog shows this
/// so the program, the target, the directory and the way it logs in are all
/// visible before anything opens. It carries no credential and no environment
/// value: those are resolved at spawn time only.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LaunchPreview {
    pub tool_id: String,
    pub interaction: InteractionMode,
    pub terminal: TerminalId,
    /// The program the plan runs, exactly as resolved.
    pub program: String,
    /// The argument vector, in order, never joined into a shell line.
    pub args: Vec<String>,
    pub directory: String,
    /// local, or the remote target label the plan talks to.
    pub host: String,
    /// Whether this plan runs the agent's interactive login.
    pub login: bool,
    /// The account label the plan carries, when the launch is bound to one.
    pub account: Option<String>,
}

impl LaunchPlan {
    pub fn preview(&self, login: bool) -> LaunchPreview {
        LaunchPreview {
            tool_id: self.tool_id.clone(),
            interaction: self.interaction,
            terminal: self.terminal,
            program: self.executable.display().to_string(),
            args: self.cli_args.clone(),
            directory: self.directory.display().to_string(),
            host: self
                .remote_session_id
                .as_deref()
                .or(self.project_id.as_deref())
                .filter(|value| value.starts_with("remote:"))
                .map(|value| value.trim_start_matches("remote:").to_owned())
                .unwrap_or_else(|| "local".to_owned()),
            login,
            account: self.account_context.as_ref().map(|(label, _)| label.clone()),
        }
    }
}

/// The preview a plan may be shown as. A preview only reads what the launch would
/// run: an intent that would create or prepare a worktree is refused, because
/// opening a confirmation dialog must not change the disk.
pub fn preview_only(plan: &LaunchPlan, login: bool, intent: WorktreeIntent) -> Result<LaunchPreview, String> {
    if intent != WorktreeIntent::Given {
        return Err("预览不会创建或改动 worktree，请先确认目录".into());
    }
    Ok(plan.preview(login))
}

#[derive(Clone, Debug)]
pub struct LaunchPlan {
    /// Native conversation this launch resumes, or the id assigned to a new
    /// workbench conversation through `assigned_session_args`.
    pub resume_native_id: Option<String>,
    /// How this launch talks to the CLI.
    pub interaction: InteractionMode,
    /// The resolved ACP entry, present only for an ACP launch. It carries the
    /// program, arguments and environment the shared host applies.
    pub acp: Option<AcpCommand>,
    /// The first prompt, kept apart from `cli_args`: an ACP launch submits it
    /// through the protocol instead of the command line.
    pub initial_prompt: Option<String>,
    /// Attachments submitted with the first ACP turn alongside `initial_prompt`.
    pub initial_attachments: Vec<crate::acp::AcpAttachment>,
    pub account_version: Option<u32>,
    pub account_context: Option<(String, crate::accounts::NativeContext)>,
    pub tool_id: String,
    pub project_id: Option<String>,
    pub mode: LaunchMode,
    pub executable: PathBuf,
    pub cli_args: Vec<String>,
    pub directory: PathBuf,
    pub terminal: TerminalId,
    pub session_markers: &'static [&'static str],
    pub credential: Option<LaunchCredential>,
    pub remote_session_id: Option<String>,
    pub remote_end_args: Option<Vec<String>>,
    /// Non-secret variables for the spawned process (remote askpass wiring).
    pub environment: Vec<(String, String)>,
    /// Which protocol versions this launch may negotiate. Only an ACP launch
    /// reads it; a plan built from an older request or record stays v1 only.
    pub protocol: crate::acp::ProtocolPreference,
    /// The extra working directories, system prompt and MCP collection of this
    /// ACP session. Every new or resumed session sends the whole set, so a
    /// removed entry disappears instead of lingering.
    pub session_environment: crate::acp::SessionEnvironment,
    /// The SSH target a remote conversation runs on, as a read-only copy. A
    /// target row holds no credential, so nothing secret is copied here; the
    /// ACP host uses it to open the conversation's target channel.
    pub remote_target: Option<crate::remote::RemoteTarget>,
}

/// Durable metadata for remote sessions.  The SSH attachment is ephemeral,
/// while this index survives app restarts so the workbench can discover and
/// reattach every remote agent independently.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSessionIndexEntry {
    pub remote_session_id: String,
    pub project_id: String,
    pub target_id: String,
    pub tool_id: String,
    pub directory: String,
    pub mode: LaunchMode,
    pub started_at: u64,
    pub last_seen_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_id: Option<String>,
}

const REMOTE_REATTACH_PREFIX: &str = "__remote_reattach__:";

fn read_remote_session_index(db: &Database) -> Result<Vec<RemoteSessionIndexEntry>, String> {
    db.with_read_connection(|conn| {
        let mut statement = conn.prepare("SELECT data FROM remote_session_index")
            .map_err(|error| error.to_string())?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0))
            .map_err(|error| error.to_string())?;
        let mut entries = Vec::new();
        for row in rows {
            let raw = row.map_err(|error| error.to_string())?;
            entries.push(serde_json::from_str::<RemoteSessionIndexEntry>(&raw)
                .map_err(|error| format!("远程会话索引无法读取：{error}"))?);
        }
        entries.sort_by(|a, b| b.last_seen_at.cmp(&a.last_seen_at)
            .then_with(|| a.remote_session_id.cmp(&b.remote_session_id)));
        Ok(entries)
    })
}

/// Listing is a local snapshot. Liveness checks belong to a selected connection,
/// never to the critical path of a new launch or to a destructive index rewrite.
pub fn list_remote_sessions(db: &Database) -> Result<Vec<RemoteSessionIndexEntry>, String> {
    read_remote_session_index(db)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredSession {
    #[serde(flatten)]
    entry: RemoteSessionIndexEntry,
    interaction: InteractionMode,
    controlled: bool,
}

pub fn discover_remote_sessions(
    db: &Database,
    target_id: Option<&str>,
) -> Result<Vec<DiscoveredSession>, String> {
    let mut rows: Vec<_> = read_remote_session_index(db)?
        .into_iter()
        .filter(|row| {
            row.remote_session_id.starts_with("cliora-")
                && target_id.is_none_or(|id| row.target_id == id)
        })
        .map(|entry| DiscoveredSession {
            entry,
            interaction: InteractionMode::Terminal,
            controlled: false,
        })
        .collect();
    let Some(id) = target_id else {
        return Ok(rows);
    };
    let target = crate::remote::list_targets(db)
        .map_err(|err| err.to_string())?
        .into_iter()
        .find(|target| target.id == id && target.enabled)
        .ok_or("远端目标不可用")?;
    let projects = crate::remote::list_projects(db, Some(id)).map_err(|err| err.to_string())?;
    let saved_owners: std::collections::HashSet<_> = crate::workbench_restore::list(db)?
        .into_iter()
        .filter_map(|entry| entry.ssh_owner)
        .collect();
    let catalog = crate::remote::session_kernel::list(&target)?;
    // Older terminal sessions predate the kernel catalog. A saved row can
    // be restored automatically once the host confirms its process still exists.
    let known: std::collections::HashSet<_> = catalog.iter().map(|item| item.id.as_str()).collect();
    let legacy: Vec<_> = rows.iter().map(|row| &row.entry.remote_session_id)
        .filter(|id| !known.contains(id.as_str())).cloned().collect();
    let active_legacy = crate::remote::active_session_ids(&target, &legacy).map_err(|err| err.to_string())?;
    rows.retain(|row| known.contains(row.entry.remote_session_id.as_str()) || active_legacy.contains(&row.entry.remote_session_id));
    for item in catalog {
        let directory = remote_path_key(&item.directory);
        let project = projects
            .iter()
            .filter(|project| {
                let root = remote_path_key(&project.path);
                let root = root.trim_end_matches('/');
                directory == root
                    || directory
                        .strip_prefix(root)
                        .is_some_and(|tail| tail.starts_with('/'))
            })
            .max_by_key(|project| project.path.len());
        let project_id = match project {
            Some(project) => project.id.clone(),
            None => {
                if let Some(existing) = rows
                    .iter()
                    .find(|row| row.entry.remote_session_id == item.id)
                {
                    existing.entry.project_id.clone()
                } else if crate::remote::valid_remote_project_path(&item.directory) {
                    format!("{id}{REMOTE_TARGET_DIR_SUFFIX}")
                } else {
                    continue;
                }
            }
        };
        let entry = RemoteSessionIndexEntry {
            remote_session_id: item.id,
            project_id,
            target_id: id.to_owned(),
            tool_id: item.tool_id,
            directory: item.directory,
            mode: item.mode,
            started_at: item.started_at,
            last_seen_at: item.started_at,
            native_id: item.native_id,
        };
        if item.kind == InteractionMode::Terminal
            && !rows
                .iter()
                .any(|row| row.entry.remote_session_id == entry.remote_session_id)
        {
            let data = serde_json::to_string(&entry).map_err(|err| err.to_string())?;
            db.with_connection(|conn| conn.execute(
                "INSERT OR IGNORE INTO remote_session_index(target_id, remote_session_id, data) VALUES (?1, ?2, ?3)",
                rusqlite::params![id, entry.remote_session_id, data],
            ).map(|_| ()).map_err(|err| err.to_string()))?;
        }
        let controlled = item.controlled || saved_owners.contains(&entry.remote_session_id);
        rows.retain(|row| row.entry.remote_session_id != entry.remote_session_id);
        rows.push(DiscoveredSession {
            entry,
            interaction: item.kind,
            controlled,
        });
    }
    Ok(rows)
}

pub fn list_remote_history(db: &Database) -> Result<Vec<RemoteSessionIndexEntry>, String> {
    read_remote_session_index(db)
}

pub fn forget_remote_session(db: &Database, target_id: &str, remote_session_id: &str) -> Result<(), String> {
    db.with_connection(|conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        tx.execute("DELETE FROM remote_session_index WHERE target_id = ?1 AND remote_session_id = ?2",
            rusqlite::params![target_id, remote_session_id]).map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())
    })
}

pub fn remember_remote_session(
    db: &Database,
    project_id: &str,
    tool_id: &str,
    mode: LaunchMode,
    remote_session_id: &str,
) -> Result<(), String> {
    record_remote_session(db, project_id, tool_id, mode, remote_session_id, None, None)
}

pub(crate) fn record_remote_session(
    db: &Database,
    project_id: &str,
    tool_id: &str,
    mode: LaunchMode,
    remote_session_id: &str,
    directory: Option<&Path>,
    native_id: Option<&str>,
) -> Result<(), String> {
    let resolved = resolve_remote_project_ref(db, project_id, true)?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis() as u64)
        .unwrap_or_default();
    let explicit_directory = directory
        .map(|path| path.to_string_lossy().into_owned())
        .map(|path| path.trim().to_owned())
        .filter(|path| !path.is_empty());
    db.with_connection(|conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        let current: Option<String> = tx
            .query_row(
                "SELECT data FROM remote_session_index WHERE target_id = ?1 AND remote_session_id = ?2",
                rusqlite::params![resolved.target.id, remote_session_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        let mut entry = if let Some(value) = current {
            let mut entry: RemoteSessionIndexEntry =
                serde_json::from_str(&value).map_err(|error| error.to_string())?;
            if entry.project_id != resolved.project_key || entry.tool_id != tool_id {
                return Err("远程会话身份与所选项目或工具不匹配".into());
            }
            if entry.directory.trim().is_empty() {
                if let Some(dir) = explicit_directory
                    .or_else(|| resolved.saved_project.as_ref().map(|p| p.path.clone()))
                {
                    entry.directory = dir;
                }
            }
            if entry.native_id.is_none() {
                entry.native_id = native_id.map(str::to_owned);
            }
            entry
        } else {
            let entry_directory = explicit_directory
                .or_else(|| resolved.saved_project.as_ref().map(|p| p.path.clone()))
                .ok_or_else(|| "远程路径无效".to_owned())?;
            RemoteSessionIndexEntry {
                remote_session_id: remote_session_id.to_owned(),
                project_id: resolved.project_key,
                target_id: resolved.target.id,
                tool_id: tool_id.to_owned(),
                directory: entry_directory,
                mode,
                started_at: now,
                last_seen_at: now,
                native_id: native_id.map(str::to_owned),
            }
        };
        entry.last_seen_at = now;
        let value = serde_json::to_string(&entry).map_err(|error| error.to_string())?;
        tx.execute(
            "INSERT INTO remote_session_index (target_id, remote_session_id, data) VALUES (?1, ?2, ?3)
             ON CONFLICT(target_id, remote_session_id) DO UPDATE SET data = excluded.data, revision = remote_session_index.revision + 1",
            rusqlite::params![entry.target_id, entry.remote_session_id, value],
        )
        .map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())
    })
}

/// Resolved remote target and optional saved `RemoteProject` for a `remote:<key>` id.
pub(crate) struct ResolvedRemoteProject {
    pub project_key: String,
    pub target: crate::remote::RemoteTarget,
    pub saved_project: Option<crate::remote::RemoteProject>,
}

/// Resolve a `remote:<key>` (or bare `<key>`) project id by checking saved `remote_projects`
/// first, then falling back to `<target_id>:dir` against `remote_targets`.
pub(crate) fn resolve_remote_project_ref(
    db: &Database,
    project_id: &str,
    require_enabled: bool,
) -> Result<ResolvedRemoteProject, String> {
    let project_key = project_id.strip_prefix("remote:").unwrap_or(project_id);
    let saved_project = crate::remote::list_projects(db, None)
        .map_err(|error| error.to_string())?
        .into_iter()
        .find(|item| item.id == project_key);
    let targets = crate::remote::list_targets(db).map_err(|error| error.to_string())?;
    if let Some(project) = saved_project {
        let target = targets
            .into_iter()
            .find(|item| item.id == project.target_id && (!require_enabled || item.enabled))
            .ok_or_else(|| "远程目标不可用".to_owned())?;
        return Ok(ResolvedRemoteProject {
            project_key: project.id.clone(),
            target,
            saved_project: Some(project),
        });
    }
    if let Some(target_id) = project_key.strip_suffix(REMOTE_TARGET_DIR_SUFFIX) {
        let target = targets
            .into_iter()
            .find(|item| item.id == target_id && (!require_enabled || item.enabled))
            .ok_or_else(|| "远程目标不可用".to_owned())?;
        return Ok(ResolvedRemoteProject {
            project_key: project_key.to_owned(),
            target,
            saved_project: None,
        });
    }
    Err("远程项目不存在".to_owned())
}

fn remote_project_key(project_id: Option<&str>) -> Option<&str> {
    project_id.and_then(|value| value.strip_prefix("remote:"))
}

fn remote_shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn remote_session_name(project_id: &str, suffix: Option<&str>) -> String {
    let mut name = String::from("cliora-");
    for ch in project_id.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_') {
            name.push(ch);
        }
    }
    name.truncate(48);
    if name == "cliora-" { name.push_str("session"); }
    if let Some(suffix) = suffix.filter(|value| !value.is_empty()) {
        name.push('-');
        name.push_str(suffix);
    }
    name
}

fn remote_env_assignment(key: &str, value: &str) -> Option<String> {
    let name_ok = key.starts_with(|ch: char| ch.is_ascii_alphabetic() || ch == '_')
        && key.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_');
    let value_ok = !value.is_empty() && value.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_');
    (name_ok && value_ok).then(|| format!("export {key}={value}"))
}

/// Renders adapter-owned remote environment. Root-only variables stay behind
/// `id -u` so a normal account does not receive them.
fn remote_launch_environment_shell(environment: crate::adapters::RemoteLaunchEnvironment) -> String {
    let mut shell = String::new();
    for (key, value) in environment.environment {
        if let Some(assignment) = remote_env_assignment(key, value) {
            shell.push_str(&assignment);
            shell.push_str("; ");
        }
    }
    let root: Vec<String> = environment.when_root.iter().filter_map(|(key, value)| remote_env_assignment(key, value)).collect();
    if !root.is_empty() {
        shell.push_str("if [ \"$(id -u)\" -eq 0 ]; then ");
        for assignment in root {
            shell.push_str(&assignment);
            shell.push_str("; ");
        }
        shell.push_str("fi; ");
    }
    shell
}

fn remote_cli_command(path: &str, executable: &str, args: &[String], session: &str, environment: crate::adapters::RemoteLaunchEnvironment) -> String {
    let mut cli = format!("exec {}", remote_shell_quote(executable));
    for arg in args { cli.push(' '); cli.push_str(&remote_shell_quote(arg)); }
    let prefix = remote_launch_environment_shell(environment);
    format!("{prefix}{}; if ! command -v {} >/dev/null 2>&1; then echo {}; exit 127; fi; cd -- {} && {{ {}; {cli}; }}", crate::remote::REMOTE_USER_PATH, remote_shell_quote(executable), remote_shell_quote(&format!("Cliora: remote CLI '{}' is not installed or not on PATH", executable)), remote_shell_quote(path), crate::remote::twiglane_review::record_command(session))
}

#[cfg(test)]
fn remote_persistent_command(path: &str, executable: &str, args: &[String], session: &str, environment: crate::adapters::RemoteLaunchEnvironment) -> String {
    session_mux::create(path, session, &remote_cli_command(path, executable, args, session, environment))
}

#[cfg(test)]
#[path = "../../remote-agent/src/session_mux.rs"]
mod session_mux;
#[cfg(test)]
use session_mux::{REMOTE_TMUX_STARTUP_GATE, REMOTE_TMUX_TITLE_FORMAT};

pub(crate) fn remote_reattach_command(id: &str) -> String {
    crate::remote::session_kernel::command("terminal", "attach", id, &[])
}

pub(crate) fn remote_takeover_reattach_command(id: &str) -> String {
    crate::remote::session_kernel::command("terminal", "attach", id, &["--takeover"])
}

pub(crate) fn remote_end_command(id: &str) -> String {
    crate::remote::session_kernel::command("terminal", "end", id, &[])
}

#[derive(Clone, Debug)]
pub struct TerminalCommand {
    pub program: String,
    pub args: Vec<String>,
    pub directory: PathBuf,
    pub session_markers: &'static [&'static str],
    /// macOS runs this from a file. Terminal's `do script` types into the tty,
    /// and the canonical input limit drops everything after 1024 bytes.
    pub mac_script: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LaunchStage {
    ProjectDirectory,
    Configuration,
    Skills,
    Tool,
    Terminal,
}

#[derive(Debug)]
pub struct LaunchPlanError {
    pub stage: LaunchStage,
    pub message: String,
}

impl LaunchPlanError {
    fn new(stage: LaunchStage, message: String) -> Self {
        Self { stage, message }
    }
}

fn remote_resume_identity(
    origin: &RemoteSessionIndexEntry,
    index: &[RemoteSessionIndexEntry],
    history: &[crate::history::HistorySession],
    now: u64,
) -> Result<String, String> {
    let same_context = |entry: &&RemoteSessionIndexEntry| {
        entry.target_id == origin.target_id && entry.tool_id == origin.tool_id
            && entry.directory.trim_end_matches('/') == origin.directory.trim_end_matches('/')
            && entry.remote_session_id != origin.remote_session_id
    };
    let peers: Vec<_> = index.iter().filter(same_context).collect();
    let earliest = origin.started_at.saturating_sub(2000);
    let until = peers.iter().filter(|entry| entry.started_at > origin.started_at)
        .map(|entry| entry.started_at.saturating_sub(2001)).min().unwrap_or(now).min(now);
    if origin.native_id.is_none() && peers.iter().any(|entry| {
        entry.native_id.is_none() && entry.started_at.abs_diff(origin.started_at) <= 2000
    }) {
        return Err("同一目录同时启动了多个远程会话，无法确认原对话；请在 CLI 的历史中选择".into());
    }
    let mut matches = history.iter().filter_map(|row| {
        let id = row.native_id.as_deref().filter(|id| crate::history::valid_native_id(id))?;
        if row.tool_id != origin.tool_id || row.cwd.as_deref()?.trim_end_matches('/') != origin.directory.trim_end_matches('/') {
            return None;
        }
        if let Some(known) = origin.native_id.as_deref() {
            return (known == id).then_some(id);
        }
        if peers.iter().any(|entry| entry.native_id.as_deref() == Some(id)) { return None; }
        let at = u64::try_from(row.started_at?).ok()?;
        (earliest <= at && at <= until).then_some(id)
    });
    match (matches.next(), matches.next()) {
        (Some(id), None) => Ok(id.to_owned()),
        (None, _) => Err("远程工具尚未找到此终端的原生会话记录，可重试或在 CLI 的历史中查找".into()),
        _ => Err("找到多条可能的远程会话，请在 CLI 的历史中选择原对话".into()),
    }
}

fn resolve_remote_resume(
    adapter: &dyn crate::adapters::CliAdapter,
    target: &crate::remote::RemoteTarget,
    origin: &RemoteSessionIndexEntry,
    index: &[RemoteSessionIndexEntry],
) -> Result<String, String> {
    if crate::twiglane::remote_review::windows_path(&origin.directory) || adapter.remote_history_layout().is_none() {
        return Err("此远程环境没有可用的原生会话读取方式".into());
    }
    let states=crate::remote::session_presence(target,std::slice::from_ref(&origin.remote_session_id)).map_err(|err|err.to_string())?;
    match states.get(&origin.remote_session_id).map(String::as_str) {
        Some("present") => return Err("原远程进程仍在运行，请重新连接".into()),
        Some("absent") => {}
        _ => return Err("无法确认原远程进程已经结束，请检查连接后重试".into()),
    }
    let history = crate::history::remote_native::resume_sessions(adapter, target)?;
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|value| value.as_millis() as u64).unwrap_or_default();
    remote_resume_identity(origin, index, &history, now)
}

/// Suffix on a `remote:<target_id>:dir` synthetic project key for launching
/// directly in a validated custom directory on an enabled SSH target without
/// requiring a pre-saved `remote_projects` entry.
pub(crate) const REMOTE_TARGET_DIR_SUFFIX: &str = ":dir";

fn remote_launch_plan(
    db: &Database,
    registry: &Registry,
    request: &LaunchRequest,
    login: Option<Vec<String>>,
    additional_directories: &[String],
) -> Result<Option<LaunchPlan>, LaunchPlanError> {
    let Some(project_key) = remote_project_key(request.project_id.as_deref()) else {
        return Ok(None);
    };
    crate::remote::ensure_enabled(db)
        .map_err(|error| LaunchPlanError::new(LaunchStage::ProjectDirectory, error.to_string()))?;
    let resolved = resolve_remote_project_ref(db, project_key, true)
        .map_err(|error| LaunchPlanError::new(LaunchStage::ProjectDirectory, error))?;
    let project = if let Some(project) = resolved.saved_project {
        project
    } else {
        let directory = request
            .directory
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                LaunchPlanError::new(LaunchStage::ProjectDirectory, "远程路径无效".into())
            })?;
        if !crate::remote::valid_remote_project_path(directory) {
            return Err(LaunchPlanError::new(
                LaunchStage::ProjectDirectory,
                "远程路径无效".into(),
            ));
        }
        let segments = directory.replace('\\', "/");
        let name = segments
            .rsplit('/')
            .find(|segment| !segment.is_empty())
            .unwrap_or(directory);
        crate::remote::RemoteProject {
            id: resolved.project_key,
            target_id: resolved.target.id.clone(),
            name: name.chars().take(120).collect(),
            path: directory.to_owned(),
            preferred_tool: None,
            updated_at: 0,
        }
    };
    remote_terminal_plan(
        db,
        registry,
        request,
        login,
        project,
        resolved.target,
        additional_directories,
    )
    .map(Some)
}

/// One remote launch on a resolved project and host. A history resume plans
/// here against the project it creates before it is saved, so the command the
/// record previews is the one its launch runs.
fn remote_terminal_plan(
    db: &Database,
    registry: &Registry,
    request: &LaunchRequest,
    login: Option<Vec<String>>,
    project: crate::remote::RemoteProject,
    target: crate::remote::RemoteTarget,
    additional_directories: &[String],
) -> Result<LaunchPlan, LaunchPlanError> {
    let project_key = project.id.as_str();
    if let Some(context) = crate::remote::operations::current() {
        context.bind(&target).map_err(|error| LaunchPlanError::new(LaunchStage::ProjectDirectory, error.to_string()))?;
        context.check().map_err(|error| LaunchPlanError::new(LaunchStage::ProjectDirectory, error.to_string()))?;
    }
    if request.resume_latest {
        return Err(LaunchPlanError::new(LaunchStage::Tool, "远程终端新建与 CLI 历史恢复必须分开执行".into()));
    }
    let adapter = registry
        .get(&request.tool_id)
        .ok_or_else(|| LaunchPlanError::new(LaunchStage::Tool, "未注册的 CLI 不能启动".into()))?;
    // A history record names the conversation to continue itself.
    let conversation = match &request.remote_intent {
        Some(RemoteLaunchIntent::Conversation { native_id }) => Some(native_id.as_str()),
        _ => None,
    };
    if let Some(native_id) = conversation {
        if request.session_id.is_some()
            || request.initial_prompt.as_deref().is_some_and(|value| !value.trim().is_empty())
            || request.agent.is_some()
            || request.session_options.is_some()
        {
            return Err(LaunchPlanError::new(LaunchStage::Tool, "恢复原会话不能混用其它启动参数".into()));
        }
        if !crate::history::valid_native_id(native_id) {
            return Err(LaunchPlanError::new(LaunchStage::Tool, "原会话编号无效，无法恢复".into()));
        }
        if request.interaction == Some(InteractionMode::Acp) {
            let directory = request
                .directory
                .as_deref()
                .map(str::trim)
                .filter(|path| !path.is_empty())
                .ok_or_else(|| LaunchPlanError::new(LaunchStage::ProjectDirectory, "原会话的远端目录无效".into()))?;
            if !directory.starts_with('/') || directory.chars().any(char::is_control) {
                return Err(LaunchPlanError::new(LaunchStage::ProjectDirectory, "原会话的远端目录无效".into()));
            }
            let capability = adapter.acp();
            let entry = capability
                .entry
                .filter(|_| capability.state != "unsupported")
                .ok_or_else(|| LaunchPlanError::new(LaunchStage::Tool, capability.reason.into()))?;
            if !entry.capabilities.resume {
                return Err(LaunchPlanError::new(
                    LaunchStage::Tool,
                    "该工具的 ACP 对话不支持恢复历史会话，请改用终端继续".into(),
                ));
            }
            let mut plan = remote_acp_plan_with_dirs(adapter, &target, directory, request, additional_directories)?;
            plan.resume_native_id = Some(native_id.to_owned());
            return Ok(plan);
        }
    }
    let resume = matches!(request.remote_intent, Some(RemoteLaunchIntent::Resume { .. }));
    let recover = request.session_id.is_some() || matches!(request.remote_intent, Some(RemoteLaunchIntent::Reattach { .. } | RemoteLaunchIntent::Resume { .. }));
    if let Some(RemoteLaunchIntent::Reattach {remote_session_id}) = &request.remote_intent {
        if request.interaction == Some(InteractionMode::Acp) {
            let entry = discover_remote_sessions(db,Some(&target.id)).map_err(|e|LaunchPlanError::new(LaunchStage::Tool,e))?
                .into_iter().find(|row|row.entry.remote_session_id == *remote_session_id && row.entry.project_id == project_key
                    && row.entry.tool_id == request.tool_id && row.interaction == InteractionMode::Acp)
                .ok_or_else(||LaunchPlanError::new(LaunchStage::Tool,"远端对话已结束或不属于当前项目".into()))?.entry;
            let mut plan = remote_acp_plan_with_dirs(adapter,&target,&entry.directory,request, additional_directories)?;
            plan.remote_session_id = Some(entry.remote_session_id);
            plan.resume_native_id = Some(entry.native_id.ok_or_else(|| LaunchPlanError::new(LaunchStage::Tool,"远端对话缺少原生编号".into()))?);
            plan.mode = entry.mode;
            return Ok(plan);
        }
    }
    let interaction = if recover || conversation.is_some() { InteractionMode::Terminal } else if let Some(mode) = request.interaction {
        mode
    } else {
        interaction_preference(db).map_err(|e| LaunchPlanError::new(LaunchStage::Tool, e))?.0
    };
    if interaction == InteractionMode::Acp {
        let acp_directory = match request
            .directory
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            Some(override_dir) => {
                if !crate::remote::valid_remote_project_path(override_dir) {
                    return Err(LaunchPlanError::new(
                        LaunchStage::ProjectDirectory,
                        "远程路径无效".into(),
                    ));
                }
                override_dir
            }
            None => project.path.as_str(),
        };
        return remote_acp_plan_with_dirs(
            adapter,
            &target,
            acp_directory,
            request,
            additional_directories,
        );
    }
    let mut agent_args = Vec::new();
    // An agent selection only applies to a brand-new remote session; the
    // remote host runs the verified native line directly, so the selection
    // uses the adapter's flag without a local version probe.
    if let Some(agent) = request.agent.as_deref() {
        if agent.trim().is_empty() || agent.len() > 200 || agent.chars().any(char::is_control) {
            return Err(LaunchPlanError::new(LaunchStage::Tool, "Agent 名称无效".into()));
        }
        if recover {
            return Err(LaunchPlanError::new(
                LaunchStage::Tool,
                "恢复远程会话不能同时选择 Agent".into(),
            ));
        }
        agent_args.extend(
            adapter
                .launch_agent_args(Some(agent))
                .map_err(|error| LaunchPlanError::new(LaunchStage::Tool, error))?,
        );
    }
    let path = project.path.trim();
    if path.is_empty() || path.chars().any(|ch| ch.is_control()) {
        return Err(LaunchPlanError::new(LaunchStage::ProjectDirectory, "远程路径无效".into()));
    }
    let executable = std::env::var_os("CLIORA_SSH_BINARY")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("ssh"));
    // Keep OpenSSH informational shutdown lines out of the interactive PTY;
    // the workbench already reports connection state in its status bar.
    let mut args = vec!["-tt".into(), "-o".into(), "LogLevel=ERROR".into()];
    args.extend(crate::remote::workbench_connection_args(&target));
    let legacy_session = match request.session_id.as_deref() {
        Some(value) => Some(value.strip_prefix(REMOTE_REATTACH_PREFIX)
            .filter(|id| !id.is_empty())
            .ok_or_else(|| LaunchPlanError::new(LaunchStage::Tool, "恢复远程会话必须指定有效的会话身份".into()))?),
        None => None,
    };
    let requested_session = match (&request.remote_intent, legacy_session) {
        (Some(RemoteLaunchIntent::New), Some(_)) => return Err(LaunchPlanError::new(LaunchStage::Tool, "新建不能同时恢复远程会话".into())),
        (Some(RemoteLaunchIntent::Reattach { remote_session_id } | RemoteLaunchIntent::Resume { remote_session_id }), legacy) => {
            if legacy.is_some_and(|id| id != remote_session_id) || request.resume_latest || request.initial_prompt.as_deref().is_some_and(|value| !value.trim().is_empty()) {
                return Err(LaunchPlanError::new(LaunchStage::Tool, "恢复会话不能混用其它启动参数".into()));
            }
            if resume && (legacy.is_some() || login.is_some() || request.session_options.is_some() || request.interaction == Some(InteractionMode::Acp)) {
                return Err(LaunchPlanError::new(LaunchStage::Tool, "恢复原生会话不能混用其它启动参数".into()));
            }
            Some(remote_session_id.as_str())
        }
        (_, legacy) => legacy,
    };
    let new_session = || remote_session_name(project_key, Some(&uuid::Uuid::new_v4().simple().to_string()));
    let (session, session_directory, session_mode, native_id) = if let Some(id) = requested_session {
        if !id.starts_with("cliora-") || id.len() > 200 || !id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')) {
            return Err(LaunchPlanError::new(LaunchStage::Tool, "远程会话身份无效".into()));
        }
        let index = read_remote_session_index(db)
            .map_err(|error| LaunchPlanError::new(LaunchStage::Tool, error))?;
        let indexed = index.iter().find(|item| item.target_id == target.id && item.remote_session_id == id
                && item.project_id == project_key && item.tool_id == request.tool_id)
            .ok_or_else(|| LaunchPlanError::new(LaunchStage::Tool, "所选远程会话不存在或不属于当前主机、项目和工具".into()))?;
        let native_id = if resume {
            Some(resolve_remote_resume(adapter, &target, indexed, &index)
                .map_err(|error| LaunchPlanError::new(LaunchStage::Tool, error))?)
        } else { None };
        // Repeated recovery attempts for one origin contend for the same mux
        // name. The mux creates it atomically, so two calls cannot spawn twins.
        let session = if resume {
            let digest = crate::hex_lower(&Sha256::digest(id));
            remote_session_name(project_key, Some(&digest[..32]))
        } else { indexed.remote_session_id.clone() };
        (session, indexed.directory.clone(), indexed.mode, native_id)
    } else if let Some(native_id) = conversation {
        // The record's own directory: a project holds several, and one
        // outside every saved project is the project this resume creates.
        let directory = request.directory.as_deref().map(str::trim).filter(|value| !value.is_empty()).unwrap_or(path);
        if crate::remote::valid_remote_project_path(directory) {
            (new_session(), directory.to_owned(), request.mode, Some(native_id.to_owned()))
        } else {
            return Err(LaunchPlanError::new(LaunchStage::ProjectDirectory, "原会话的远端目录无效".into()));
        }
    } else {
        let directory = match request
            .directory
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            Some(override_dir) => {
                if !crate::remote::valid_remote_project_path(override_dir) {
                    return Err(LaunchPlanError::new(
                        LaunchStage::ProjectDirectory,
                        "远程路径无效".into(),
                    ));
                }
                override_dir
            }
            None => path,
        };
        (new_session(), directory.to_owned(), request.mode, None)
    };
    let mut launch_args = if recover && !resume {
        Vec::new()
    } else if let Some(args) = login {
        args
    } else {
        adapter.launch_args(native_id.as_deref(), session_mode).map_err(|e| LaunchPlanError::new(LaunchStage::Tool, e))?
    };
    launch_args.extend(agent_args);
    if let Some(prompt) = request.initial_prompt.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        adapter.append_initial_prompt(&mut launch_args, prompt);
    }
    let windows = crate::twiglane::remote_review::windows_path(&session_directory);
    let remote_command = if windows {
        if recover && !resume {
            crate::remote::session_kernel::windows("attach",&session,&[])
        } else {
            let payload = crate::remote::twiglane_review::windows_launch_request(&session_directory,adapter.remote_command(crate::adapters::RemoteOs::Windows),&launch_args,&session,adapter.remote_launch_environment(session_mode))
                .map_err(|error|LaunchPlanError::new(LaunchStage::Tool,error.into()))?;
            let mode = if session_mode == LaunchMode::Yolo {"yolo"} else {"normal"};
            crate::remote::session_kernel::windows("create",&session,&[&request.tool_id,&session_directory,mode,&payload])
        }.map_err(|err|LaunchPlanError::new(LaunchStage::Tool,err))?
    } else if recover && !resume {
        remote_reattach_command(&session)
    } else {
        let line = remote_cli_command(&session_directory, adapter.remote_command(crate::adapters::RemoteOs::Linux), &launch_args, &session, adapter.remote_launch_environment(session_mode));
        crate::remote::session_kernel::create("terminal", &session, &request.tool_id, &session_directory, session_mode, &line)
    };
    let mut remote_end_args = args.clone();
    remote_end_args[0] = "-T".into();
    remote_end_args.push(if windows {crate::remote::session_kernel::windows("end",&session,&[]).map_err(|e|LaunchPlanError::new(LaunchStage::Tool,e))?} else {remote_end_command(&session)});
    args.push(remote_command);
    let terminal = if recover { TerminalId::Workbench } else {
        session_terminal(db).map_err(|error| LaunchPlanError::new(LaunchStage::Terminal, error))?
    };
    Ok(LaunchPlan {
        resume_native_id: native_id,
        interaction: InteractionMode::Terminal,
        acp: None,
        initial_prompt: None,
        initial_attachments: Vec::new(),
        account_version: None,
        account_context: None,
        tool_id: request.tool_id.clone(),
        project_id: request.project_id.clone(),
        mode: session_mode,
        executable,
        cli_args: args,
        directory: PathBuf::from(session_directory),
        terminal,
        session_markers: &[],
        credential: None,
        remote_session_id: Some(session),
        remote_end_args: Some(remote_end_args),
        environment: crate::remote::password::askpass_environment(&target),
        protocol: crate::acp::ProtocolPreference::V1Only,
        session_environment: crate::acp::SessionEnvironment::default(),
        remote_target: Some(target),
    })
}

/// One remote path as a key for containment. A Windows host folds case and
/// separators; a POSIX host compares exactly.
fn remote_path_key(path: &str) -> String {
    if crate::twiglane::remote_review::windows_path(path) {
        path.replace('\\', "/").to_ascii_lowercase()
    } else {
        path.to_owned()
    }
}

/// The remote project a history record's directory belongs to: the deepest
/// saved project of that host which contains it. A directory outside every
/// project gets the project its resume creates for it; the second value says
/// so, and that project is not saved yet.
pub(crate) fn remote_history_project(
    db: &Database,
    target: &crate::remote::RemoteTarget,
    tool_id: &str,
    directory: &str,
) -> Result<(crate::remote::RemoteProject, bool), String> {
    if !crate::remote::valid_remote_project_path(directory) {
        return Err("原会话的远端目录无效".into());
    }
    let root = remote_path_key(directory);
    let root = root.trim_end_matches('/');
    let containing = crate::remote::list_projects(db, Some(&target.id))
        .map_err(|error| error.to_string())?
        .into_iter()
        .filter(|project| {
            let path = remote_path_key(&project.path);
            let path = path.trim_end_matches('/');
            root == path || root.strip_prefix(path).is_some_and(|tail| tail.starts_with('/'))
        })
        .max_by_key(|project| project.path.len());
    if let Some(project) = containing {
        return Ok((project, false));
    }
    let segments = directory.replace('\\', "/");
    let name = segments
        .rsplit('/')
        .find(|segment| !segment.is_empty())
        .unwrap_or(directory);
    Ok((
        crate::remote::RemoteProject {
            id: uuid::Uuid::new_v4().to_string(),
            target_id: target.id.clone(),
            name: name.chars().take(120).collect(),
            path: directory.to_owned(),
            preferred_tool: Some(tool_id.to_owned()),
            updated_at: 0,
        },
        true,
    ))
}

/// The launch that continues a remote history record where it ran: its own
/// tool and conversation, in its own directory, with the requested interaction.
pub(crate) fn remote_history_resume_request_with_interaction(
    project: &crate::remote::RemoteProject,
    tool_id: &str,
    native_id: &str,
    directory: &str,
    mode: LaunchMode,
    interaction: InteractionMode,
) -> LaunchRequest {
    LaunchRequest {
        tool_id: tool_id.to_owned(),
        project_id: Some(format!("remote:{}", project.id)),
        session_id: None,
        directory: Some(directory.to_owned()),
        initial_prompt: None,
        mode,
        resume_latest: false,
        remote_intent: Some(RemoteLaunchIntent::Conversation { native_id: native_id.to_owned() }),
        agent: None,
        session_options: None,
        interaction: Some(interaction),
    }
}

/// The launch that continues a remote history record where it ran: its own
/// tool and conversation, in its own directory, as a terminal.
#[cfg(test)]
pub(crate) fn remote_history_resume_request(
    project: &crate::remote::RemoteProject,
    tool_id: &str,
    native_id: &str,
    directory: &str,
    mode: LaunchMode,
) -> LaunchRequest {
    remote_history_resume_request_with_interaction(
        project,
        tool_id,
        native_id,
        directory,
        mode,
        InteractionMode::Terminal,
    )
}

/// Whether a remote history record can resume directly as a remote ACP
/// conversation when the user's workbench interaction preference is `Acp`.
pub(crate) fn can_resume_remote_history_as_acp(
    registry: &Registry,
    tool_id: &str,
    directory: &str,
    mode: LaunchMode,
) -> bool {
    if !directory.starts_with('/') || directory.chars().any(char::is_control) {
        return false;
    }
    let Some(adapter) = registry.get(tool_id) else {
        return false;
    };
    if adapter.descriptor().launch_form == crate::adapters::LaunchForm::Desktop {
        return false;
    }
    let capability = adapter.acp();
    let Some(entry) = capability.entry.filter(|_| capability.state != "unsupported") else {
        return false;
    };
    if !entry.capabilities.resume || adapter.acp_remote_refusal().is_some() {
        return false;
    }
    if mode == LaunchMode::Yolo && entry.yolo.is_none() {
        return false;
    }
    true
}

/// Plans a remote history resume on a resolved host. The project may be the
/// one the resume creates and has not saved yet.
pub(crate) fn plan_remote_history(
    db: &Database,
    registry: &Registry,
    request: LaunchRequest,
    project: crate::remote::RemoteProject,
    target: crate::remote::RemoteTarget,
) -> Result<LaunchPlan, LaunchPlanError> {
    crate::remote::ensure_enabled(db)
        .map_err(|error| LaunchPlanError::new(LaunchStage::ProjectDirectory, error.to_string()))?;
    remote_terminal_plan(db, registry, &request, None, project, target, &[])
}

/// ACP frames travel on SSH stdin/stdout. The agent runs in the project and
/// authenticates with that host's own CLI installation.
#[cfg_attr(not(test), allow(dead_code))]
fn remote_acp_plan(
    adapter: &dyn CliAdapter,
    target: &crate::remote::RemoteTarget,
    directory: &str,
    request: &LaunchRequest,
) -> Result<LaunchPlan, LaunchPlanError> {
    remote_acp_plan_with_dirs(adapter, target, directory, request, &[])
}

const MAX_ADDITIONAL_DIRECTORIES: usize = 16;
const MAX_ADDITIONAL_DIRECTORY_BYTES: usize = 32 * 1024;

fn validate_acp_additional_directories(
    directories: &[String],
    remote: bool,
) -> Result<Vec<String>, LaunchPlanError> {
    if directories.len() > MAX_ADDITIONAL_DIRECTORIES {
        return Err(LaunchPlanError::new(
            LaunchStage::Tool,
            format!("additionalDirectories：附加目录最多 {MAX_ADDITIONAL_DIRECTORIES} 个"),
        ));
    }
    let mut clean = Vec::with_capacity(directories.len());
    for (index, raw) in directories.iter().enumerate() {
        if raw.chars().any(char::is_control) {
            return Err(LaunchPlanError::new(
                LaunchStage::Tool,
                format!("additionalDirectories[{index}]：路径包含无效字符"),
            ));
        }
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(LaunchPlanError::new(
                LaunchStage::Tool,
                format!("additionalDirectories[{index}]：附加目录不能为空"),
            ));
        }
        if trimmed.starts_with('-') {
            return Err(LaunchPlanError::new(
                LaunchStage::Tool,
                format!("additionalDirectories[{index}]：附加目录不能以 '-' 开头"),
            ));
        }
        if remote {
            if trimmed.len() > MAX_ADDITIONAL_DIRECTORY_BYTES {
                return Err(LaunchPlanError::new(
                    LaunchStage::Tool,
                    format!("additionalDirectories[{index}]：路径过长"),
                ));
            }
            if !trimmed.starts_with('/') {
                return Err(LaunchPlanError::new(
                    LaunchStage::Tool,
                    format!("additionalDirectories[{index}]：远程附加目录必须是 POSIX 绝对路径"),
                ));
            }
        } else {
            crate::safe_fs::check_syntax(Path::new(trimmed)).map_err(|message| {
                LaunchPlanError::new(
                    LaunchStage::Tool,
                    format!("additionalDirectories[{index}]：{message}"),
                )
            })?;
        }
        clean.push(trimmed.to_owned());
    }
    Ok(clean)
}

fn validate_acp_session_options(
    adapter: &dyn CliAdapter,
    version: Option<&str>,
    options: &std::collections::BTreeMap<String, String>,
) -> Result<(), LaunchPlanError> {
    let published = adapter.launch_session_options(version);
    for (id, value) in options {
        let key = id.trim();
        let val = value.trim();
        if key.is_empty()
            || key.len() > 100
            || key.chars().any(char::is_control)
            || val.is_empty()
            || val.len() > 200
            || val.chars().any(char::is_control)
        {
            return Err(LaunchPlanError::new(
                LaunchStage::Tool,
                format!("会话参数 {id} 的取值无效：{value}"),
            ));
        }
        if let Some(option) = published.iter().find(|option| option.id == key) {
            if !option.choices.contains(&val) {
                return Err(LaunchPlanError::new(
                    LaunchStage::Tool,
                    format!("会话参数 {id} 的取值无效：{value}"),
                ));
            }
        }
    }
    Ok(())
}

fn remote_acp_plan_with_dirs(
    adapter: &dyn CliAdapter,
    target: &crate::remote::RemoteTarget,
    directory: &str,
    request: &LaunchRequest,
    additional_directories: &[String],
) -> Result<LaunchPlan, LaunchPlanError> {
    let issue = |message: String| LaunchPlanError::new(LaunchStage::Tool, message);
    if !directory.starts_with('/') || directory.chars().any(char::is_control) {
        return Err(issue("远程 ACP 需要 POSIX 主机上的绝对工作目录".into()));
    }
    let validated_directories = validate_acp_additional_directories(additional_directories, true)?;
    if request.agent.is_some() && !adapter.acp_accepts_agent() {
        return Err(issue("ACP 对话不接受终端启动参数".into()));
    }
    if request.session_options.as_ref().is_some_and(|options| !options.is_empty())
        && !adapter.acp_accepts_session_options()
    {
        return Err(issue("ACP 对话不接受终端启动参数".into()));
    }
    if let Some(agent) = request.agent.as_deref() {
        if agent.trim().is_empty() || agent.len() > 200 || agent.chars().any(char::is_control) {
            return Err(issue("Agent 名称无效".into()));
        }
    }
    let capability = adapter.acp();
    let entry = capability.entry.filter(|_| capability.state != "unsupported").ok_or_else(|| issue(capability.reason.into()))?;
    // An adapter whose ACP route is a locally patched bridge has nothing
    // verified on the remote host. Refuse instead of starting the remote
    // installation, which would silently drop the fix this entry is built on.
    if let Some(refusal) = adapter.acp_remote_refusal() {
        return Err(issue(refusal.into()));
    }
    let mut detected_version: Option<String> = None;
    if entry.version_range.is_some() {
        let remote_os = crate::adapters::RemoteOs::Linux;
        let executable = adapter.remote_command(remote_os);
        let result = crate::remote::exec_owned_program(target, executable, &["--version"])
            .map_err(|error| issue(error.to_string()))?;
        let version = crate::adapters::remote_version_from_output(
            adapter,
            remote_os,
            executable,
            &result.stdout,
        );
        let checked = adapter.acp_for_version(version.as_deref());
        if checked.state == "unsupported" { return Err(issue(checked.reason.into())); }
        detected_version = version;
    }
    if let Some(options) = request.session_options.as_ref().filter(|options| !options.is_empty()) {
        validate_acp_session_options(adapter, detected_version.as_deref(), options)?;
    }
    let ssh = std::env::var_os("CLIORA_SSH_BINARY").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("ssh"));
    let mut entry_args: Vec<String> = entry.args.iter().map(|arg| arg.to_string()).collect();
    let launch_ctx = crate::adapters::AcpLaunchContext {
        mode: request.mode,
        agent: request.agent.clone(),
        additional_directories: validated_directories,
        sandbox: request
            .session_options
            .as_ref()
            .and_then(|opts| opts.get("sandbox"))
            .cloned(),
        session_options: request.session_options.clone().unwrap_or_default(),
        version: detected_version,
    };
    entry_args.extend(adapter.acp_launch_args(&launch_ctx));
    let mut command = apply_acp_yolo(AcpCommand {
        program: ssh.clone(), args: entry_args,
        origin: entry.origin.as_str(), environment: Vec::new(), remove_environment: Vec::new(),
        yolo: entry.yolo, yolo_mode: None,
    }, request.mode)?;
    let remote = entry.remote_stdio(adapter, directory, &command.args);
    command.args = vec!["-T".into(), "-o".into(), "ForwardAgent=no".into(), "-o".into(), "ClearAllForwardings=yes".into()];
    command.args.extend(crate::remote::workbench_connection_args(target));
    command.args.push(remote);
    Ok(LaunchPlan {
        tool_id: request.tool_id.clone(), project_id: request.project_id.clone(), mode: request.mode,
        directory: PathBuf::from(directory), terminal: TerminalId::Workbench, interaction: InteractionMode::Acp,
        acp: Some(command), initial_prompt: request.initial_prompt.clone(), initial_attachments: Vec::new(), resume_native_id: None,
        executable: ssh, cli_args: Vec::new(), environment: crate::remote::password::askpass_environment(target),
        account_context: None, account_version: None, credential: None, session_markers: &[],
        remote_session_id: Some(uuid::Uuid::new_v4().to_string()), remote_end_args: None,
        protocol: capability.default_protocol,
        session_environment: crate::acp::SessionEnvironment::default(),
        remote_target: Some(target.clone()),
    })
}

fn on_path(name: &str) -> bool {
    crate::process_environment::directories()
        .into_iter()
        .any(|directory| directory.join(name).is_file())
}

fn app_binary(bundle: &Path) -> Option<PathBuf> {
    let plist = bundle.join("Contents/Info.plist");
    let output = Command::new("/usr/bin/defaults")
        .args(["read", &plist.to_string_lossy(), "CFBundleExecutable"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let name = String::from_utf8(output.stdout).ok()?;
    let binary = bundle.join("Contents/MacOS").join(name.trim());
    binary.is_file().then_some(binary)
}

fn find_bundle_binary(name: &str) -> Option<PathBuf> {
    let mut bundles = vec![PathBuf::from("/Applications").join(name)];
    if let Some(home) = dirs::home_dir() {
        bundles.push(home.join("Applications").join(name));
    }
    bundles.into_iter().find(|path| path.is_dir()).and_then(|path| app_binary(&path))
}

fn find_tabby() -> Option<PathBuf> {
    find_bundle_binary("Tabby.app")
}

fn find_ghostty() -> Option<PathBuf> {
    find_bundle_binary("Ghostty.app").map(|_| PathBuf::from("/usr/bin/open"))
}

/// Launch recipes verified from the terminal's own CLI, not one enum variant per product.
/// Tabby runs `run <command> <args…>` (`tabby-local` CLI). Ghostty accepts
/// `open -na Ghostty.app --args --wait-after-command=true -e <command>` (VS Code's external terminal).
fn known_terminals() -> &'static [KnownTerminal] {
    &[
        KnownTerminal { id: "tabby", label: "Tabby", args: &["run", "/bin/sh", "{script}"], find: find_tabby },
        KnownTerminal {
            id: "ghostty",
            label: "Ghostty",
            args: &["-na", "Ghostty.app", "--args", "--wait-after-command=true", "-e", "/bin/sh", "{script}"],
            find: find_ghostty,
        },
    ]
}

pub fn terminal_presets() -> Vec<TerminalPreset> {
    known_terminals()
        .iter()
        .filter_map(|preset| {
            let program = (preset.find)()?;
            Some(TerminalPreset {
                id: preset.id.to_owned(),
                label: preset.label.to_owned(),
                program: program.display().to_string(),
                args: preset.args.iter().map(|arg| (*arg).to_owned()).collect(),
            })
        })
        .collect()
}

/// PowerShell 7 is usually on PATH, but its installer can skip that; fall back to the default install root.
fn pwsh_path() -> Option<PathBuf> {
    if !cfg!(windows) {
        return None;
    }
    let on_path = crate::process_environment::directories().into_iter().map(|directory| directory.join("pwsh.exe"));
    let installed = ["ProgramFiles", "ProgramW6432"]
        .into_iter()
        .filter_map(env::var_os)
        .map(|root| PathBuf::from(root).join(r"PowerShell\7\pwsh.exe"));
    on_path.chain(installed).find(|path| path.is_absolute() && path.is_file())
}

/// Windows Terminal runs the command we give it, not its default profile, so prefer PowerShell 7 when present.
fn windows_terminal_shell() -> Result<String, String> {
    match pwsh_path() {
        Some(path) => terminal_path(&path),
        None => Ok("powershell.exe".into()),
    }
}

fn terminal_available(id: TerminalId) -> bool {
    match id {
        TerminalId::Workbench | TerminalId::Custom => true,
        TerminalId::Pwsh => pwsh_path().is_some(),
        #[cfg(windows)]
        TerminalId::Cmd => system_console_path(TerminalId::Cmd).is_ok() && system_console_path(TerminalId::PowerShell).is_ok(),
        other => other.binary().is_some_and(on_path),
    }
}

fn supported_terminals() -> &'static [TerminalId] {
    if cfg!(windows) {
        &[TerminalId::WindowsTerminal, TerminalId::Pwsh, TerminalId::PowerShell, TerminalId::Cmd]
    } else if cfg!(target_os = "macos") {
        &[TerminalId::MacTerminal]
    } else {
        &[
            TerminalId::GnomeTerminal,
            TerminalId::Konsole,
            TerminalId::Xterm,
        ]
    }
}

pub fn terminal_options() -> Vec<TerminalOption> {
    let mut options = Vec::new();
    options.push(TerminalOption {
        id: TerminalId::Workbench,
        label: TerminalId::Workbench.label(),
        available: true,
    });
    let available = supported_terminals().iter().any(|terminal| terminal_available(*terminal));
    options.push(TerminalOption {
        id: TerminalId::Auto,
        label: TerminalId::Auto.label(),
        available,
    });
    for id in supported_terminals() {
        options.push(TerminalOption {
            id: *id,
            label: id.label(),
            available: terminal_available(*id),
        });
    }
    options.push(TerminalOption {
        id: TerminalId::Custom,
        label: TerminalId::Custom.label(),
        available: true,
    });
    options
}

fn read_setting(db: &Database, key: &str) -> Result<Option<String>, String> {
    db.with_connection(|conn| {
        conn.query_row(
            "SELECT value FROM app_settings WHERE key = ?1",
            [key],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| error.to_string())
    })
}

fn write_setting(db: &Database, key: &str, value: &str) -> Result<(), String> {
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO app_settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )
        .map_err(|error| error.to_string())?;
        Ok(())
    })
}

pub fn terminal_preference(db: &Database) -> Result<TerminalId, String> {
    adopt_workbench_default(db)?;
    let Some(text) = read_setting(db, "preferred_terminal")? else {
        return Ok(TerminalId::Workbench);
    };
    let name: String = serde_json::from_str(&text).map_err(|_| "终端设置格式无法识别".to_string())?;
    // Older builds stored a product name. Keep that choice as a command template.
    if name == "tabby" {
        return migrate_removed_terminal(db, "tabby");
    }
    serde_json::from_str(&text).map_err(|_| "终端设置格式无法识别".into())
}

fn adopt_workbench_default(db: &Database) -> Result<(), String> {
    if read_setting(db, "terminal_default_epoch")?.is_some() {
        return Ok(());
    }
    if let Some(text) = read_setting(db, "preferred_terminal")? {
        if serde_json::from_str::<TerminalId>(&text).ok() == Some(TerminalId::Auto) {
            let value = serde_json::to_string(&TerminalId::Workbench).map_err(|error| error.to_string())?;
            write_setting(db, "preferred_terminal", &value)?;
        }
    }
    write_setting(db, "terminal_default_epoch", "1")
}

fn migrate_removed_terminal(db: &Database, id: &str) -> Result<TerminalId, String> {
    if let Some(preset) = terminal_presets().into_iter().find(|preset| preset.id == id) {
        store_custom(db, &CustomTerminal { program: preset.program, args: preset.args })?;
        write_setting(db, "preferred_terminal", &serde_json::to_string(&TerminalId::Custom).map_err(|error| error.to_string())?)?;
        return Ok(TerminalId::Custom);
    }
    write_setting(db, "preferred_terminal", &serde_json::to_string(&TerminalId::Auto).map_err(|error| error.to_string())?)?;
    Ok(TerminalId::Auto)
}

fn stored_custom(db: &Database) -> Result<Option<CustomTerminal>, String> {
    let Some(text) = read_setting(db, "custom_terminal")? else {
        return Ok(None);
    };
    serde_json::from_str(&text).map(Some).map_err(|_| "自定义终端格式无法识别".into())
}

fn store_custom(db: &Database, custom: &CustomTerminal) -> Result<(), String> {
    let value = serde_json::to_string(custom).map_err(|error| error.to_string())?;
    write_setting(db, "custom_terminal", &value)
}

fn normalize_custom(program: &str, args: &[String]) -> Result<CustomTerminal, String> {
    let trimmed = program.trim();
    if trimmed.is_empty() {
        return Err("请填写终端程序".into());
    }
    let mut program_path = PathBuf::from(trimmed);
    if program_path.extension().and_then(|ext| ext.to_str()) == Some("app") {
        program_path = app_binary(&program_path).ok_or("无法从这个应用包找到可执行文件")?;
    }
    if !program_path.is_file() {
        return Err("终端程序不存在".into());
    }
    let mut args: Vec<String> = args.iter().map(|arg| arg.trim().to_owned()).filter(|arg| !arg.is_empty()).collect();
    if args.is_empty() {
        args.push("{script}".into());
    }
    let matches: Vec<_> = terminal_presets().into_iter().filter(|preset| preset.program == program_path.display().to_string()).collect();
    if matches.len() == 1 && args == ["{script}"] {
        args = matches[0].args.clone();
    }
    if args.iter().filter(|arg| arg.as_str() == "{script}").count() != 1 {
        return Err("参数里要有且只有一个 {script}，它会换成要运行的脚本".into());
    }
    if args.iter().any(|arg| arg.contains('\0') || arg.contains('\n') || arg.contains('\r')) {
        return Err("参数不能包含换行或空字符".into());
    }
    Ok(CustomTerminal { program: program_path.display().to_string(), args })
}

pub fn set_custom_terminal(db: &Database, program: String, args: Vec<String>) -> Result<LaunchSettings, String> {
    let custom = normalize_custom(&program, &args)?;
    store_custom(db, &custom)?;
    set_terminal(db, TerminalId::Custom)
}

pub(crate) fn saved_launch_modes(db: &Database) -> Result<(LaunchMode, LaunchMode), String> {
    let stored: Option<String> = db.with_connection(|conn| {
        conn.query_row(
            "SELECT value FROM app_settings WHERE key = 'default_launch_modes'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| error.to_string())
    })?;
    let modes = match stored {
        None => DefaultLaunchModes { cli: LaunchMode::Normal, project: LaunchMode::Normal },
        Some(text) => serde_json::from_str(&text).map_err(|_| "默认启动模式格式无法识别")?,
    };
    Ok((modes.cli, modes.project))
}

const WORKTREE_LAUNCH_KEY: &str = "worktree_launch";
const WORKTREE_LAUNCH_FORMAT: &str = "启动偏好格式无法识别";

enum StoredWorktreeLaunch {
    Direct,
    Worktree,
    Unrecognized,
}

fn stored_worktree_launch(db: &Database) -> Result<StoredWorktreeLaunch, String> {
    match read_setting(db, WORKTREE_LAUNCH_KEY)? {
        None => Ok(StoredWorktreeLaunch::Direct),
        Some(text) => match serde_json::from_str::<WorktreeLaunchMode>(&text) {
            Ok(WorktreeLaunchMode::Direct) => Ok(StoredWorktreeLaunch::Direct),
            Ok(WorktreeLaunchMode::Worktree) => Ok(StoredWorktreeLaunch::Worktree),
            Err(_) => Ok(StoredWorktreeLaunch::Unrecognized),
        },
    }
}

fn worktree_launch_fields(db: &Database) -> Result<(Option<WorktreeLaunchMode>, Option<String>), String> {
    match stored_worktree_launch(db)? {
        StoredWorktreeLaunch::Direct => Ok((Some(WorktreeLaunchMode::Direct), None)),
        StoredWorktreeLaunch::Worktree => Ok((Some(WorktreeLaunchMode::Worktree), None)),
        StoredWorktreeLaunch::Unrecognized => Ok((None, Some(WORKTREE_LAUNCH_FORMAT.to_owned()))),
    }
}

pub fn settings(db: &Database) -> Result<LaunchSettings, String> {
    let (cli_mode, project_mode) = saved_launch_modes(db)?;
    let (worktree_launch, worktree_launch_error) = worktree_launch_fields(db)?;
    let (interaction, interaction_error) = interaction_preference(db)?;
    Ok(LaunchSettings {
        selected: terminal_preference(db)?,
        terminals: terminal_options(),
        presets: terminal_presets(),
        custom: stored_custom(db)?,
        cli_mode,
        project_mode,
        interaction,
        interaction_error,
        worktree_launch,
        worktree_launch_error,
    })
}

const INTERACTION_KEY: &str = "launch_interaction";
const INTERACTION_FORMAT: &str = "启动方式无法识别，已按终端启动";

/// The stored interaction preference. A missing row is the historical terminal
/// launch, so an installation from before this field keeps its behaviour. An
/// unrecognized row reads as terminal and reports itself instead of silently
/// starting a terminal the user did not choose.
pub fn interaction_preference(db: &Database) -> Result<(InteractionMode, Option<String>), String> {
    match read_setting(db, INTERACTION_KEY)? {
        None => Ok((InteractionMode::Terminal, None)),
        Some(text) => match serde_json::from_str::<InteractionMode>(&text) {
            Ok(mode) => Ok((mode, None)),
            Err(_) => Ok((InteractionMode::Terminal, Some(INTERACTION_FORMAT.to_owned()))),
        },
    }
}

/// Rejects an unknown mode before writing, so a failed save keeps the stored
/// row and the page can show the value actually read.
pub fn set_interaction(db: &Database, mode: &str) -> Result<LaunchSettings, String> {
    let parsed = match mode {
        "terminal" => InteractionMode::Terminal,
        "acp" => InteractionMode::Acp,
        _ => return Err("启动方式无效".into()),
    };
    let value = serde_json::to_string(&parsed).map_err(|error| error.to_string())?;
    write_setting(db, INTERACTION_KEY, &value)?;
    settings(db)
}

/// Rejects an unknown mode before writing, so a failed save keeps the stored row.
pub fn set_worktree_launch(db: &Database, mode: &str) -> Result<LaunchSettings, String> {
    let parsed = match mode {
        "direct" => WorktreeLaunchMode::Direct,
        "worktree" => WorktreeLaunchMode::Worktree,
        _ => return Err("启动偏好无效".into()),
    };
    let value = serde_json::to_string(&parsed).map_err(|error| error.to_string())?;
    write_setting(db, WORKTREE_LAUNCH_KEY, &value)?;
    settings(db)
}

/// Directory the session process should use.
///
/// A missing, unreadable or unrecognized preference stays on `directory` and
/// does not rewrite the row. An explicit creation never falls back to the given
/// directory: outside a repository or without a usable base it is an error.
fn session_directory_for_launch(
    db: &Database,
    directory: &Path,
    worktree: &WorktreeLaunch,
    task_text: Option<&str>,
    progress: &mut dyn FnMut(crate::git_worktree::WorktreeProgress),
) -> Result<PathBuf, String> {
    match worktree.intent {
        WorktreeIntent::Given => Ok(directory.to_path_buf()),
        WorktreeIntent::Preference => match stored_worktree_launch(db) {
            Err(_) | Ok(StoredWorktreeLaunch::Direct | StoredWorktreeLaunch::Unrecognized) => {
                Ok(directory.to_path_buf())
            }
            Ok(StoredWorktreeLaunch::Worktree) => {
                // The stored preference keeps its historical base and its
                // tolerance for a directory that is not a repository.
                match crate::git_worktree::prepare_worktree(db, directory, task_text)? {
                    Some(created) => {
                        crate::git_worktree::finish_prepare(db, &created)?;
                        Ok(created.directory)
                    }
                    None => Ok(directory.to_path_buf()),
                }
            }
        },
        WorktreeIntent::Explicit => {
            let options = crate::git_worktree::PrepareOptions {
                base: worktree.options.base.clone().unwrap_or_default(),
                branch: worktree.options.branch.as_deref(),
                require_repository: true,
            };
            let created = crate::git_worktree::prepare_worktree_with(db, directory, task_text, &options, progress)?
                .ok_or_else(|| "这个目录不是 Git 仓库，不能新建工作树。".to_string())?;
            finish_prepare_reported(db, &created, progress)?;
            Ok(created.directory)
        }
        WorktreeIntent::PrepareRetry => {
            let retry = worktree
                .options
                .retry_directory
                .as_deref()
                .filter(|path| !path.trim().is_empty())
                .ok_or_else(|| "准备重试缺少已创建的工作树目录。".to_string())?;
            let created = crate::git_worktree::retry_prepare(db, Path::new(retry))?;
            progress(crate::git_worktree::WorktreeProgress::Preparing {
                directory: created.directory.clone(),
                branch: created.branch.clone(),
            });
            finish_prepare_reported(db, &created, progress)?;
            Ok(created.directory)
        }
    }
}

/// Run the saved environment command, reporting the failure before returning it
/// so the frontend can offer a retry in the very same directory.
fn finish_prepare_reported(
    db: &Database,
    created: &crate::git_worktree::PreparedWorktree,
    progress: &mut dyn FnMut(crate::git_worktree::WorktreeProgress),
) -> Result<(), String> {
    match crate::git_worktree::finish_prepare_with_progress(db, created, progress) {
        Ok(()) => Ok(()),
        Err(error) => {
            progress(crate::git_worktree::WorktreeProgress::PrepareFailed {
                directory: created.directory.clone(),
                branch: created.branch.clone(),
                error: error.clone(),
            });
            Err(error)
        }
    }
}

pub fn set_default_mode(db: &Database, target: &str, mode: LaunchMode) -> Result<LaunchSettings, String> {
    if target != "cli" && target != "project" {
        return Err("启动默认范围无效".into());
    }
    let (cli, project) = saved_launch_modes(db)?;
    let modes = match target {
        "cli" => DefaultLaunchModes { cli: mode, project },
        "project" => DefaultLaunchModes { cli, project: mode },
        _ => unreachable!(),
    };
    let value = serde_json::to_string(&modes).map_err(|error| error.to_string())?;
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO app_settings (key, value) VALUES ('default_launch_modes', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![value],
        )
        .map_err(|error| error.to_string())?;
        Ok(())
    })?;
    settings(db)
}

pub fn set_terminal(db: &Database, terminal: TerminalId) -> Result<LaunchSettings, String> {
    if !terminal.platform() {
        return Err("当前系统不支持所选终端".into());
    }
    if terminal == TerminalId::Custom && stored_custom(db)?.is_none() {
        return Err("请先填写自定义终端命令".into());
    }
    if !terminal_options()
        .iter()
        .any(|option| option.id == terminal && option.available)
    {
        return Err("所选终端不可用，请在设置中选择可用终端".into());
    }
    let value = serde_json::to_string(&terminal).map_err(|error| error.to_string())?;
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO app_settings (key, value) VALUES ('preferred_terminal', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![value],
        )
        .map_err(|error| error.to_string())?;
        Ok(())
    })?;
    settings(db)
}

fn session_terminal(db: &Database) -> Result<TerminalId, String> {
    if terminal_preference(db)? == TerminalId::Workbench {
        Ok(TerminalId::Workbench)
    } else {
        selected_terminal(db)
    }
}

fn selected_terminal(db: &Database) -> Result<TerminalId, String> {
    let mut preferred = terminal_preference(db)?;
    if preferred == TerminalId::Workbench {
        preferred = TerminalId::Auto;
    }
    let options = terminal_options();
    if preferred == TerminalId::Auto {
        return options
            .into_iter()
            .find(|option| {
                !matches!(option.id, TerminalId::Auto | TerminalId::Workbench | TerminalId::Custom) && option.available
            })
            .map(|option| option.id)
            .ok_or_else(|| "未找到可用的外部终端，请安装终端后重试".into());
    }
    if preferred == TerminalId::Custom {
        let custom = stored_custom(db)?.ok_or("请先在设置里填写自定义终端命令")?;
        if !Path::new(&custom.program).is_file() {
            return Err("自定义终端程序不存在，请在设置里重新选择".into());
        }
        return Ok(TerminalId::Custom);
    }
    if options
        .iter()
        .any(|option| option.id == preferred && option.available)
    {
        Ok(preferred)
    } else {
        Err("所选终端当前不可用，请在设置中更换终端".into())
    }
}

fn custom_cli_path(db: &Database, tool: &str) -> Result<Option<PathBuf>, String> {
    db.with_connection(|conn| {
        let path: Option<String> = conn
            .query_row(
                "SELECT path FROM installation_choices WHERE tool = ?1",
                [tool],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        Ok(path.map(PathBuf::from))
    })
}

pub fn plan(
    db: &Database,
    registry: &Registry,
    home: &Path,
    request: LaunchRequest,
) -> Result<LaunchPlan, String> {
    plan_with_stage(db, registry, home, request).map_err(|error| error.message)
}

/// Resolve the launch credential for adapters whose managed connection key is
/// delivered only through the child environment. File-channel adapters (the
/// legacy enum five included) and tools without a managed env key stay
/// unchanged; only the environment name and store reference are planned —
/// the stored value is read at spawn time.
fn launch_credential_binding(
    db: &Database,
    adapter: &dyn CliAdapter,
    tool_id: &str,
    scope: Scope,
    directory: &Path,
) -> Result<Option<LaunchCredential>, String> {
    if !adapter.connection_secret_via_launch_env() {
        return Ok(None);
    }
    // Env-channel keys are global by adapter policy; a project-scoped launch
    // still receives the globally applied connection when its own scope has
    // no key binding. Lookup keys mirror apply's scope_key canonicalization.
    let mut keys = Vec::new();
    if scope == Scope::Project {
        let canonical = directory
            .canonicalize()
            .unwrap_or_else(|_| directory.to_path_buf());
        keys.push(format!("project:{}", canonical.display()));
    }
    keys.push("global".into());
    for key in keys {
        let Some(binding) = crate::native::apply::get_registered_binding(db, tool_id, &key)? else {
            continue;
        };
        let Some(connection) = binding
            .applied_profile
            .as_ref()
            .and_then(|snapshot| snapshot.runtime_profile.connection.as_ref())
        else {
            continue;
        };
        let Some(secret_ref) = connection
            .secret_ref
            .as_deref()
            .filter(|id| !id.is_empty())
        else {
            continue;
        };
        let env_name = adapter
            .auth_env_name(connection)
            .ok_or("无法确定 CLI 认证环境变量")?;
        if !crate::native::profile::valid_env_name(&env_name) {
            return Err("CLI 认证环境变量名称无效".into());
        }
        return Ok(Some(LaunchCredential {
            env_name,
            secret_ref: secret_ref.to_owned(),
        }));
    }
    Ok(None)
}

/// Read the planned credential value from the system credential store at
/// injection time. The returned pair exists only to reach the child process
/// environment; it is never placed in the plan, a log line, or an IPC payload.
fn resolve_credential(
    plan: &LaunchPlan,
    credentials: &dyn CredentialStore,
) -> Result<Option<(String, String)>, String> {
    let Some(spec) = &plan.credential else {
        return Ok(None);
    };
    let value = crate::native::auth::stored_launch_credential(&spec.secret_ref, credentials)
        .map_err(|message| format!("无法注入托管连接密钥：{message}"))?;
    Ok(Some((spec.env_name.clone(), value)))
}

pub fn plan_with_stage(
    db: &Database,
    registry: &Registry,
    home: &Path,
    request: LaunchRequest,
) -> Result<LaunchPlan, LaunchPlanError> {
    plan_with_stage_for(db, registry, home, request, WorktreeLaunch::given(), &[], &mut |_| {})
}

pub fn plan_envelope(
    db: &Database,
    registry: &Registry,
    home: &Path,
    envelope: LaunchEnvelope,
) -> Result<LaunchPlan, LaunchPlanError> {
    plan_envelope_with_progress(db, registry, home, envelope, &mut |_| {})
}

/// For a local history resume carrying an explicit working directory, ignore a
/// linked local project when that project no longer exists, its directory is
/// missing, or its directory differs from the explicit resume directory.
pub(crate) fn resolve_launch_project(
    db: &Database,
    project_id: Option<&str>,
    explicit_directory: Option<&str>,
    is_history_resume: bool,
) -> Result<Option<crate::projects::Project>, String> {
    let Some(id) = project_id.filter(|id| !id.starts_with("remote:")) else {
        return Ok(None);
    };
    let explicit_dir = explicit_directory
        .map(str::trim)
        .filter(|dir| !dir.is_empty());
    let project = match projects::get(db, id) {
        Ok(project) => project,
        Err(_) if is_history_resume && explicit_dir.is_some() => return Ok(None),
        Err(error) => return Err(error),
    };
    if let Some(explicit_dir) = explicit_dir.filter(|_| is_history_resume) {
        let matches_explicit = project
            .path
            .as_deref()
            .and_then(|project_path| projects::checked_directory(project_path).ok())
            .zip(projects::checked_directory(explicit_dir).ok())
            .is_some_and(|(project_dir, target_dir)| {
                std::fs::canonicalize(&project_dir).unwrap_or(project_dir)
                    == std::fs::canonicalize(&target_dir).unwrap_or(target_dir)
            });
        if !matches_explicit {
            return Ok(None);
        }
    }
    Ok(Some(project))
}

/// Same plan as `plan_envelope`, but an explicit worktree creation reports its
/// real stages while it runs. A plain or remote launch never calls `progress`.
pub fn plan_envelope_with_progress(
    db: &Database,
    registry: &Registry,
    home: &Path,
    envelope: LaunchEnvelope,
    progress: &mut dyn FnMut(crate::git_worktree::WorktreeProgress),
) -> Result<LaunchPlan, LaunchPlanError> {
    let mut envelope = envelope;
    // This launch's ACP session options are read before the request is moved:
    // the plan keeps them for the host and for the restore record.
    let requested_protocol = envelope.protocol;
    let initial_attachments = std::mem::take(&mut envelope.initial_attachments);
    let initial_settings = crate::acp::sanitize_initial_settings(&envelope.acp_initial_settings)
        .map_err(|message| LaunchPlanError::new(LaunchStage::Tool, message))?;
    let session_environment = crate::acp::SessionEnvironment {
        additional_directories: envelope.additional_directories.clone(),
        system_prompt: envelope.system_prompt.clone(),
        mcp_servers: envelope.mcp_servers.clone(),
        initial_settings,
    };
    let resume = conversation_resume(&mut envelope)?;
    let fork = conversation_fork(&mut envelope)?;
    let is_history_resume = resume.is_some() || fork.is_some() || envelope.request.session_id.is_some();
    if is_history_resume
        && envelope
            .request
            .project_id
            .as_deref()
            .is_some_and(|id| !id.starts_with("remote:"))
        && resolve_launch_project(
            db,
            envelope.request.project_id.as_deref(),
            envelope.request.directory.as_deref(),
            true,
        )
        .map_err(|message| LaunchPlanError::new(LaunchStage::ProjectDirectory, message))?
        .is_none()
    {
        envelope.request.project_id = None;
    }
    let is_remote_resume_or_reattach = matches!(
        envelope.request.remote_intent,
        Some(
            RemoteLaunchIntent::Reattach { .. }
                | RemoteLaunchIntent::Resume { .. }
                | RemoteLaunchIntent::Conversation { .. }
        )
    );
    let login = if envelope.acp_terminal_login {
        let request = &envelope.request;
        if request.interaction != Some(InteractionMode::Terminal) || request.mode != LaunchMode::Normal
            || request.session_id.is_some() || request.resume_latest || request.agent.is_some()
            || request.session_options.is_some() || request.initial_prompt.is_some() || !initial_attachments.is_empty() || resume.is_some() || fork.is_some()
            || envelope.worktree_intent != WorktreeIntent::Given
            || matches!(request.remote_intent, Some(RemoteLaunchIntent::Reattach { .. } | RemoteLaunchIntent::Resume { .. } | RemoteLaunchIntent::Conversation { .. })) {
            return Err(LaunchPlanError::new(LaunchStage::Tool, "登录需要在原目录新开普通终端".into()));
        }
        let adapter = registry.get(&request.tool_id).ok_or_else(|| LaunchPlanError::new(LaunchStage::Tool, "未注册的 CLI".into()))?;
        let args = adapter.acp_terminal_login_args();
        if let Some(mut plan) = remote_launch_plan(db, registry, request, args.clone(), &[])? {
            plan.terminal = TerminalId::Workbench;
            return Ok(plan);
        }
        args
    } else { None };
    if !initial_attachments.is_empty() && is_remote_resume_or_reattach {
        return Err(LaunchPlanError::new(
            LaunchStage::Tool,
            "initialAttachments：恢复或重连既有会话不能同时发送初始附件".into(),
        ));
    }
    let worktree = WorktreeLaunch {
        intent: envelope.worktree_intent,
        task_text: envelope.task_text,
        options: envelope.worktree,
    };
    let mut plan = plan_with_stage_for(
        db,
        registry,
        home,
        envelope.request,
        worktree,
        &session_environment.additional_directories,
        progress,
    )?;
    if envelope.acp_terminal_login {
        plan.terminal = TerminalId::Workbench;
        if let Some(args) = login {
            plan.cli_args = plan.account_context.as_ref().map(|(_, c)| c.cli_args.clone()).unwrap_or_default();
            plan.cli_args.extend(args);
        }
    }
    if let Some(native) = resume {
        // The planner fell back to a terminal (a desktop app, for instance):
        // a protocol session id means nothing there.
        if plan.interaction != InteractionMode::Acp {
            return Err(LaunchPlanError::new(LaunchStage::Tool, "此启动不是 ACP 对话，不能恢复原生会话".into()));
        }
        if !initial_attachments.is_empty() {
            return Err(LaunchPlanError::new(LaunchStage::Tool, "initialAttachments：恢复既有会话不能同时发送初始附件".into()));
        }
        plan.resume_native_id = Some(native);
    }
    if fork.is_some() && plan.interaction != InteractionMode::Acp {
        return Err(LaunchPlanError::new(LaunchStage::Tool, "此启动不是 ACP 对话，不能分叉原生会话".into()));
    }
    // A protocol preference or a session environment only means something to a
    // conversation. A terminal launch refuses them by field instead of
    // silently dropping what the user typed.
    if plan.interaction != InteractionMode::Acp {
        if !initial_attachments.is_empty() {
            return Err(LaunchPlanError::new(
                LaunchStage::Tool,
                "initialAttachments：只有 ACP 对话可以携带初始附件".into(),
            ));
        }
        if matches!(requested_protocol, Some(value) if value != crate::acp::ProtocolPreference::V1Only) {
            return Err(LaunchPlanError::new(LaunchStage::Tool, "protocol：只有 ACP 对话可以选择协议版本".into()));
        }
        if !session_environment.is_empty() {
            return Err(LaunchPlanError::new(
                LaunchStage::Tool,
                "additionalDirectories / systemPrompt / mcpServers：只有 ACP 对话可以使用会话环境".into(),
            ));
        }
        if !session_environment.initial_settings.is_empty() {
            return Err(LaunchPlanError::new(
                LaunchStage::Tool,
                "acpInitialSettings：只有 ACP 对话可以预选模式、模型或思考强度".into(),
            ));
        }
        plan.protocol = crate::acp::ProtocolPreference::V1Only;
    } else if let Some(protocol) = requested_protocol {
        plan.protocol = protocol;
    }
    if !initial_attachments.is_empty()
        && (plan.resume_native_id.is_some() || is_remote_resume_or_reattach)
    {
        return Err(LaunchPlanError::new(
            LaunchStage::Tool,
            "initialAttachments：恢复或重连既有会话不能同时发送初始附件".into(),
        ));
    }
    plan.session_environment = session_environment;
    plan.initial_attachments = initial_attachments;
    Ok(plan)
}

fn plan_with_stage_for(
    db: &Database,
    registry: &Registry,
    home: &Path,
    request: LaunchRequest,
    worktree: WorktreeLaunch,
    additional_directories: &[String],
    progress: &mut dyn FnMut(crate::git_worktree::WorktreeProgress),
) -> Result<LaunchPlan, LaunchPlanError> {
    if request.resume_latest && request.session_id.is_some() {
        return Err(LaunchPlanError::new(
            LaunchStage::Tool,
            "恢复最近会话不能同时指定会话编号".into(),
        ));
    }
    if matches!(request.remote_intent, Some(RemoteLaunchIntent::Conversation { .. })) {
        // A remote history record names its own conversation and directory;
        // the local index has no say in where it continues.
        return plan_with_stage_at(
            db,
            registry,
            home,
            request,
            None,
            None,
            WorktreePlan { launch: worktree, additional_directories, progress },
        );
    }
    if let Some(native_id) = &request.session_id {
        if let Some(id) = crate::history::unique_session_id(db, &request.tool_id, native_id)
            .map_err(|message| LaunchPlanError::new(LaunchStage::Configuration, message))?
        {
            return crate::history::resume_plan_with_options(
                db,
                registry,
                home,
                &id,
                request.mode,
                request.directory.as_deref(),
                request.initial_prompt.as_deref(),
            )
            .map_err(|message| LaunchPlanError::new(LaunchStage::Configuration, message));
        }
    }
    let original = request
        .session_id
        .as_deref()
        .map(|id| {
            crate::history::native_session_directory(db, &request.tool_id, id)
                .map_err(|message| LaunchPlanError::new(LaunchStage::ProjectDirectory, message))
        })
        .transpose()?
        .flatten();
    if request.session_id.is_some()
        && original.is_none()
        && request.directory.is_none()
        && request.project_id.is_none()
    {
        return Err(LaunchPlanError::new(
            LaunchStage::ProjectDirectory,
            "未找到此会话的原工作目录，请刷新会话索引，或明确选择工作目录。".into(),
        ));
    }
    let directory = original.or_else(|| request.directory.as_ref().map(PathBuf::from));
    plan_with_stage_at(
        db,
        registry,
        home,
        request,
        directory.as_deref(),
        None,
        WorktreePlan { launch: worktree, additional_directories, progress },
    )
}

pub fn plan_history(
    db: &Database,
    registry: &Registry,
    home: &Path,
    request: LaunchRequest,
    cwd: &Path,
) -> Result<LaunchPlan, LaunchPlanError> {
    plan_with_stage_at(
        db,
        registry,
        home,
        request,
        Some(cwd),
        None,
        WorktreePlan { launch: WorktreeLaunch::given(), additional_directories: &[], progress: &mut |_| {} },
    )
}

pub fn plan_history_context(db: &Database, registry: &Registry, home: &Path, request: LaunchRequest, cwd: &Path, context: Option<(String, crate::accounts::NativeContext)>) -> Result<LaunchPlan, LaunchPlanError> {
    plan_with_stage_at(
        db,
        registry,
        home,
        request,
        Some(cwd),
        Some(context),
        WorktreePlan { launch: WorktreeLaunch::given(), additional_directories: &[], progress: &mut |_| {} },
    )
}

/// Directory of the desktop executable. A direct launch, or a selected
/// directory whose adapter returns no desktop arguments, starts here instead
/// of the user home or the project path.
fn executable_directory(executable: &Path) -> PathBuf {
    executable
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."))
}

/// Which host owns this local launch, and the ACP entry when it is a
/// conversation. Everything that must be known before a worktree exists is
/// decided here: a missing bridge, an incompatible version line, an
/// installation that does not match, a request carrying CLI-only switches, or
/// a permission mode the entry cannot express. Only a local *new* session can
/// become a conversation; an existing record and a history resume stay
/// terminals whatever the stored preference says.
#[cfg_attr(not(test), allow(dead_code))]
fn resolve_interaction(
    db: &Database,
    request: &LaunchRequest,
    launch_form: LaunchForm,
    adapter: &dyn CliAdapter,
    home: &Path,
    installation: &crate::native::adapter::Installation,
    version: Option<&str>,
) -> Result<(InteractionMode, Option<AcpCommand>), LaunchPlanError> {
    resolve_interaction_with_dirs(db, request, launch_form, adapter, home, (installation, version), &[])
}

fn resolve_interaction_with_dirs(
    db: &Database,
    request: &LaunchRequest,
    launch_form: LaunchForm,
    adapter: &dyn CliAdapter,
    home: &Path,
    resolved: (&crate::native::adapter::Installation, Option<&str>),
    additional_directories: &[String],
) -> Result<(InteractionMode, Option<AcpCommand>), LaunchPlanError> {
    let (installation, version) = resolved;
    let stored = || {
        interaction_preference(db)
            .map(|(mode, _)| mode)
            .map_err(|message| LaunchPlanError::new(LaunchStage::Tool, message))
    };
    let wants = match (request.interaction, launch_form) {
        (Some(InteractionMode::Acp), LaunchForm::Desktop) => {
            return Err(LaunchPlanError::new(
                LaunchStage::Tool,
                "此 CLI 以桌面应用启动，不能使用 ACP 对话".into(),
            ))
        }
        (Some(mode), LaunchForm::Terminal) => mode == InteractionMode::Acp,
        (_, LaunchForm::Desktop) => false,
        (None, LaunchForm::Terminal) => stored()? == InteractionMode::Acp,
    };
    if !wants {
        return Ok((InteractionMode::Terminal, None));
    }
    // A request that already carries a session identity, or that resumes the
    // latest one, is a terminal resume: it continues an existing CLI
    // conversation, which is a terminal concept. The stored preference must
    // never turn an old record or a history resume into a conversation, so it
    // falls back instead of refusing to recover at all.
    if request.session_id.is_some() || request.resume_latest {
        return Ok((InteractionMode::Terminal, None));
    }
    if request.agent.is_some() && !adapter.acp_accepts_agent() {
        return Err(LaunchPlanError::new(
            LaunchStage::Tool,
            "ACP 对话不接受 Agent 或会话参数，请在设置中改用终端启动".into(),
        ));
    }
    if request.session_options.as_ref().is_some_and(|options| !options.is_empty())
        && !adapter.acp_accepts_session_options()
    {
        return Err(LaunchPlanError::new(
            LaunchStage::Tool,
            "ACP 对话不接受 Agent 或会话参数，请在设置中改用终端启动".into(),
        ));
    }
    let validated_directories = validate_acp_additional_directories(additional_directories, false)?;
    let mut command = adapter
        .acp_command(home, Some(Path::new(&installation.path)), version)
        .map_err(|issue| {
            let reason = if issue.help.is_empty() {
                issue.reason
            } else {
                format!("{}（{}）", issue.reason, issue.help)
            };
            LaunchPlanError::new(LaunchStage::Tool, format!("无法以 ACP 对话启动：{reason}"))
        })?;
    let launch_ctx = crate::adapters::AcpLaunchContext {
        mode: request.mode,
        agent: request.agent.clone(),
        additional_directories: validated_directories,
        sandbox: request
            .session_options
            .as_ref()
            .and_then(|opts| opts.get("sandbox"))
            .cloned(),
        session_options: request.session_options.clone().unwrap_or_default(),
        version: version.map(str::to_owned),
    };
    command.args.extend(adapter.acp_launch_args(&launch_ctx));
    let command = apply_acp_yolo(command, request.mode)?;
    Ok((InteractionMode::Acp, Some(command)))
}

/// Apply the entry's own YOLO declaration to a conversation launch. A client
/// form needs nothing extra (the host approves); arguments extend the entry's;
/// a mode is switched to once the session exists. An entry that declares no
/// form refuses YOLO with a reason instead of silently starting a conversation
/// that asks for every approval.
fn apply_acp_yolo(mut command: AcpCommand, mode: LaunchMode) -> Result<AcpCommand, LaunchPlanError> {
    if mode != LaunchMode::Yolo {
        return Ok(command);
    }
    match command.yolo {
        None => Err(LaunchPlanError::new(LaunchStage::Tool, adapters::ACP_YOLO_UNDECLARED.into())),
        Some(adapters::AcpYolo::Client) => Ok(command),
        Some(adapters::AcpYolo::Args { args }) => {
            command.args.extend(args.iter().map(|arg| (*arg).to_owned()));
            Ok(command)
        }
        Some(adapters::AcpYolo::Mode { mode_id }) => {
            command.yolo_mode = Some(mode_id.to_owned());
            Ok(command)
        }
    }
}

/// The longest first prompt a launch carries. On the command line it is an
/// argument; a conversation sends it over the protocol after the session is
/// ready, like any later turn, so it is held to the conversation's limit (an
/// edited or regenerated prompt forks with the message it came from).
fn initial_prompt_limit(interaction: InteractionMode) -> usize {
    match interaction {
        InteractionMode::Acp => crate::acp::MAX_PROMPT_CHARS,
        InteractionMode::Terminal => 20_000,
    }
}

fn plan_with_stage_at(
    db: &Database,
    registry: &Registry,
    home: &Path,
    request: LaunchRequest,
    directory_override: Option<&Path>,
    resume_context: Option<Option<(String, crate::accounts::NativeContext)>>,
    worktree: WorktreePlan<'_>,
) -> Result<LaunchPlan, LaunchPlanError> {
    let WorktreePlan { launch: worktree, additional_directories, progress } = worktree;
    if let Some(plan) = remote_launch_plan(db, registry, &request, None, additional_directories)? {
        return Ok(plan);
    }
    if request.remote_intent.is_some() {
        return Err(LaunchPlanError::new(LaunchStage::Tool, "远程会话意图只能用于远程项目".into()));
    }
    let skill_issues = skills::recover_report(db).map_err(|message| {
        LaunchPlanError::new(
            LaunchStage::Skills,
            format!("Skills 安装恢复失败：{message}"),
        )
    })?;
    let adapter = registry
        .get(&request.tool_id)
        .ok_or_else(|| LaunchPlanError::new(LaunchStage::Tool, "未注册的 CLI 不能启动".into()))?;
    let launch_form = adapter.launch_form();
    if request.resume_latest && request.session_id.is_some() {
        return Err(LaunchPlanError::new(
            LaunchStage::Tool,
            "恢复最近会话不能同时指定会话编号".into(),
        ));
    }
    if request.resume_latest && launch_form != LaunchForm::Terminal {
        return Err(LaunchPlanError::new(
            LaunchStage::Tool,
            "桌面应用没有已核对的恢复最近会话参数".into(),
        ));
    }
    let project = request
        .project_id
        .as_deref()
        .map(|id| projects::get(db, id))
        .transpose()
        .map_err(|message| LaunchPlanError::new(LaunchStage::ProjectDirectory, message))?;
    let directory = match (directory_override, project.as_ref()) {
        (Some(path), _) => projects::checked_directory(path.to_str().ok_or_else(|| {
            LaunchPlanError::new(
                LaunchStage::ProjectDirectory,
                "工作目录文字编码无法识别".into(),
            )
        })?)
        .map_err(|message| LaunchPlanError::new(LaunchStage::ProjectDirectory, message))?,
        (None, Some(project)) => {
            let path = project.path.as_deref().ok_or_else(|| {
                LaunchPlanError::new(LaunchStage::ProjectDirectory, "项目尚未关联本机目录".into())
            })?;
            projects::checked_directory(path)
                .map_err(|message| LaunchPlanError::new(LaunchStage::ProjectDirectory, message))?
        }
        (None, None) => {
            let path = directory_override.unwrap_or(home).to_str().ok_or_else(|| {
                LaunchPlanError::new(LaunchStage::ProjectDirectory, "用户目录不可识别".into())
            })?;
            projects::checked_directory(path)
                .map_err(|message| LaunchPlanError::new(LaunchStage::ProjectDirectory, message))?
        }
    };
    let scope = if project.is_some() || directory_override.is_some() {
        Scope::Project
    } else {
        Scope::Global
    };
    let account_context = match resume_context {
        Some(context) => context,
        None => crate::accounts::selection::bound(db, home, &request.tool_id, scope, (scope==Scope::Project).then_some(directory.as_path()), true)
            .map_err(|message|LaunchPlanError::new(LaunchStage::Configuration,message))?,
    };
    let _context = crate::accounts::selection::enter(account_context.as_ref().map(|(_,ctx)|ctx.clone()));
    let scope_key = if scope == Scope::Global {
        "global".to_owned()
    } else {
        format!("project:{}", directory.display())
    };
    // One credential source per launch: a bound native account context keeps
    // its own environment and never mixes with a stored connection key.
    let credential = if account_context.is_some() {
        None
    } else {
        launch_credential_binding(db, adapter, &request.tool_id, scope, &directory)
            .map_err(|message| LaunchPlanError::new(LaunchStage::Configuration, message))?
    };
    if let Some(issue) = skill_issues
        .iter()
        .find(|issue| issue.affects(&request.tool_id, &scope_key))
    {
        return Err(LaunchPlanError::new(
            LaunchStage::Skills,
            format!(
                "Skills 安装需修复：{}；异常备份：{}。请在工具页 Skills 查看并重新检查。",
                issue.detail, issue.backup_path
            ),
        ));
    }
    let installation = adapter::probe_registered_launch(
        registry,
        &request.tool_id,
        custom_cli_path(db, &request.tool_id)
            .map_err(|message| LaunchPlanError::new(LaunchStage::Tool, message))?
            .as_deref(),
        home,
    )
    .map_err(|message| LaunchPlanError::new(LaunchStage::Tool, message))?;
    crate::accounts::selection::validate_oauth_files(registry,&request.tool_id,home,(scope==Scope::Project).then_some(directory.as_path())).map_err(|message|LaunchPlanError::new(LaunchStage::Configuration,message))?;
    let installation = installation.ok_or_else(|| {
        LaunchPlanError::new(
            LaunchStage::Tool,
            "CLI 未确认安装，请在工具页检查安装路径".into(),
        )
    })?;
    let selected_path = installation.path.as_str();
    let installation_version = installation.version.as_deref();
    // Desktop install markers are authoritative without a readable version;
    // terminal launches keep requiring a confirmed version.
    if launch_form == LaunchForm::Terminal && installation_version.is_none() {
        return Err(LaunchPlanError::new(
            LaunchStage::Tool,
            "CLI 版本未确认，请在工具页重新检测".into(),
        ));
    }
    if installation_version.is_some_and(|value| adapter.explicitly_incompatible_launch_version(value))
    {
        return Err(LaunchPlanError::new(
            LaunchStage::Tool,
            "此 CLI 版本不支持所请求的启动参数".into(),
        ));
    }
    let version = installation_version.unwrap_or("");
    // The interaction is fixed before any worktree exists, and only a local new
    // session on the workbench can become a conversation. A remote project, a
    // native login, a desktop application and a resumed record keep their own
    // path.
    let (interaction, acp) = resolve_interaction_with_dirs(
        db,
        &request,
        launch_form,
        adapter,
        home,
        (&installation, installation_version),
        additional_directories,
    )?;
    if let (InteractionMode::Acp, Some(project)) = (interaction, project.as_ref()) {
        // A project model override travels as a CLI argument; the ACP entry has
        // no such channel, so the launch would silently ignore it.
        if project.model_overrides.contains_key(&request.tool_id) {
            return Err(LaunchPlanError::new(
                LaunchStage::Tool,
                "项目为此 CLI 设定了模型覆盖，ACP 对话尚不能应用该覆盖；请在设置中改用终端启动".into(),
            ));
        }
    }
    // Desktop apps have no resume command. A session id only names a directory
    // that was already selected, so the terminal resume-version gate does not apply.
    if launch_form == LaunchForm::Terminal
        && request.session_id.is_some()
        && !adapter.history_resume_version_supported(version)
    {
        return Err(LaunchPlanError::new(
            LaunchStage::Tool,
            "此 CLI 版本的精确会话恢复命令尚未验证".into(),
        ));
    }
    // Reject a prompt the launch cannot carry before creating a worktree, so a
    // known failure does not leave a directory behind.
    if let Some(prompt) = request.initial_prompt.as_deref().map(str::trim).filter(|text| !text.is_empty()) {
        if launch_form == LaunchForm::Desktop {
            return Err(LaunchPlanError::new(
                LaunchStage::Tool,
                "桌面应用启动尚无已验证的初始提示词契约".into(),
            ));
        }
        if prompt.chars().count() > initial_prompt_limit(interaction) {
            return Err(LaunchPlanError::new(LaunchStage::Tool, "提示词过长，请先缩短后再启动。".into()));
        }
    }
    // An agent selection is only verified for a brand-new session, and only
    // the shape of the name is checked here: an unknown agent surfaces the
    // CLI's own roster error instead of being guessed in Cliora.
    if let Some(agent) = request.agent.as_deref() {
        if agent.trim().is_empty() || agent.len() > 200 || agent.chars().any(char::is_control) {
            return Err(LaunchPlanError::new(LaunchStage::Tool, "Agent 名称无效".into()));
        }
        if request.session_id.is_some() || request.resume_latest {
            return Err(LaunchPlanError::new(
                LaunchStage::Tool,
                "恢复既有会话不能同时选择 Agent".into(),
            ));
        }
    }
    // Session-only parameters are validated against the adapter's published
    // options for this installation before a worktree or process exists. An
    // unknown id or value is an error, never a silent fallback to no flag.
    let session_options = request
        .session_options
        .as_ref()
        .filter(|options| !options.is_empty());
    if let Some(options) = session_options {
        if launch_form == LaunchForm::Desktop {
            return Err(LaunchPlanError::new(
                LaunchStage::Tool,
                "桌面应用启动不接受会话参数".into(),
            ));
        }
        if interaction == InteractionMode::Acp {
            validate_acp_session_options(adapter, Some(version), options)?;
        } else {
            let published = adapter.launch_session_options(Some(version));
            for (id, value) in options {
                let Some(option) = published.iter().find(|option| option.id == id) else {
                    return Err(LaunchPlanError::new(
                        LaunchStage::Tool,
                        format!("此 CLI 或安装版本未发布会话参数：{id}"),
                    ));
                };
                if value.is_empty() || !option.choices.contains(&value.as_str()) {
                    return Err(LaunchPlanError::new(
                        LaunchStage::Tool,
                        format!("会话参数 {id} 的取值无效：{value}"),
                    ));
                }
            }
        }
    }
    // The terminal is fixed before any worktree is created. Only a local new
    // session or another session (no session id, not resume) on the workbench
    // may follow the stored preference. External, desktop, resume, an existing
    // session, and every non-preference launch keep the selected directory.
    // Account and skill checks stay on that checkout.
    let terminal = match (launch_form, interaction) {
        // A conversation always lives in the workbench: it is the only host
        // that can render it, and the only one that may create a worktree.
        (_, InteractionMode::Acp) => TerminalId::Workbench,
        (LaunchForm::Terminal, InteractionMode::Terminal) => session_terminal(db)
            .map_err(|message| LaunchPlanError::new(LaunchStage::Terminal, message))?,
        (LaunchForm::Desktop, InteractionMode::Terminal) => TerminalId::Desktop,
    };
    let executable = match &acp {
        Some(command) => command.program.clone(),
        None => PathBuf::from(selected_path),
    };
    // Only a terminal launch carries the prompt on the command line, so only it
    // needs the batch-shim pre-resolution.
    #[cfg(windows)]
    let (executable, entry_arg) = if interaction == InteractionMode::Terminal
        && request.initial_prompt.as_deref().is_some_and(|text| text.trim().contains(['\r', '\n']))
    {
        multiline_prompt_entry(&executable, adapter, version)
            .map_err(|message| LaunchPlanError::new(LaunchStage::Tool, message))?
    } else {
        (executable, None)
    };
    let task_text = worktree.task_text.as_deref().filter(|text| !text.trim().is_empty()).or(request.initial_prompt.as_deref());
    // Only a new local workbench session creates a worktree. An explicit request
    // that cannot satisfy this is an error, never a direct launch elsewhere.
    let may_create_worktree = terminal == TerminalId::Workbench
        && request.session_id.is_none()
        && !request.resume_latest;
    if worktree.explicit() && !may_create_worktree {
        return Err(LaunchPlanError::new(
            LaunchStage::ProjectDirectory,
            "新建工作树只能在本地工作台的新会话中使用。".into(),
        ));
    }
    let launch_directory = if may_create_worktree {
        session_directory_for_launch(db, &directory, &worktree, task_text, progress)
            .map_err(|message| LaunchPlanError::new(LaunchStage::ProjectDirectory, message))?
    } else {
        directory.clone()
    };
    // A desktop direct launch has neither a request/session directory nor a
    // project. Home stays the global scope root and is not a launch argument.
    // launch_args stays session-less; only a non-empty desktop_launch_args
    // attaches the selected directory.
    let selected_directory = directory_override.is_some() || project.is_some();
    let mut attached_desktop_directory = false;
    let mut cli_args = match (&acp, launch_form) {
        // The ACP entry owns its arguments; the CLI launch arguments would be
        // protocol-incompatible switches.
        (Some(command), _) => command.args.clone(),
        (None, LaunchForm::Terminal) => adapters::plan_launch(
            registry,
            &request.tool_id,
            version,
            request.session_id.as_deref(),
            request.resume_latest,
            request.mode,
        )
        .map_err(|message| LaunchPlanError::new(LaunchStage::Tool, message))?,
        (None, LaunchForm::Desktop) => {
            let mut args = adapter
                .launch_args(None, request.mode)
                .map_err(|message| LaunchPlanError::new(LaunchStage::Tool, message))?;
            if selected_directory {
                let desktop_args = adapter
                    .desktop_launch_args(&launch_directory)
                    .map_err(|message| LaunchPlanError::new(LaunchStage::Tool, message))?;
                attached_desktop_directory = !desktop_args.is_empty();
                args.extend(desktop_args);
            }
            args
        }
    };
    // Workbench tabs are restored after a restart. Naming a new conversation
    // up front keeps tabs opened in the same directory from becoming
    // indistinguishable in history; CLIs without a verified flag keep matching.
    let mut native_id = request.session_id.clone();
    if terminal == TerminalId::Workbench
        && interaction == InteractionMode::Terminal
        && native_id.is_none()
        && !request.resume_latest
    {
        let id = uuid::Uuid::new_v4().to_string();
        if let Some(args) = adapter.assigned_session_args(version, &id) {
            cli_args.extend(args);
            native_id = Some(id);
        }
    }
    // An ACP entry declares its own arguments; account flags meant for the
    // interactive CLI would be unread switches. The account environment still
    // reaches the agent through the plan.
    if interaction == InteractionMode::Terminal {
        if let Some((_, context)) = &account_context { cli_args.splice(0..0, context.cli_args.clone()); }
    }
    if let Some(project) = &project {
        let model = project
            .model_overrides
            .get(&request.tool_id)
            .map(String::as_str);
        cli_args.extend(
            adapter
                .project_model_args_for_version(Some(version), model)
                .map_err(|message| LaunchPlanError::new(LaunchStage::Tool, message))?,
        );
    }
    if interaction == InteractionMode::Terminal {
        if let Some(options) = session_options {
            cli_args.extend(
                adapter
                    .launch_session_args(Some(version), options)
                    .map_err(|message| LaunchPlanError::new(LaunchStage::Tool, message))?,
            );
        }
        if request.agent.is_some() {
            cli_args.extend(
                adapter
                    .launch_agent_args_for_version(version, request.agent.as_deref())
                    .map_err(|message| LaunchPlanError::new(LaunchStage::Tool, message))?,
            );
        }
    }
    let mut plan_prompt: Option<String> = None;
    if let Some(prompt) = request.initial_prompt.as_deref().map(str::trim).filter(|text| !text.is_empty()) {
        if launch_form == LaunchForm::Desktop {
            return Err(LaunchPlanError::new(
                LaunchStage::Tool,
                "桌面应用启动尚无已验证的初始提示词契约".into(),
            ));
        }
        if prompt.chars().count() > initial_prompt_limit(interaction) {
            return Err(LaunchPlanError::new(LaunchStage::Tool, "提示词过长，请先缩短后再启动。".into()));
        }
        if interaction == InteractionMode::Acp {
            // A conversation submits the first turn over the protocol; on the
            // command line it would be read as an argument.
            plan_prompt = Some(prompt.to_owned());
        } else {
            adapter.append_initial_prompt(&mut cli_args, prompt);
        }
    }
    #[cfg(windows)]
    if let Some(entry) = entry_arg {
        cli_args.insert(0, entry);
    }
    let process_directory = if launch_form == LaunchForm::Desktop && !attached_desktop_directory {
        executable_directory(Path::new(selected_path))
    } else {
        launch_directory
    };
    Ok(LaunchPlan {
        resume_native_id: native_id,
        interaction,
        acp,
        initial_prompt: plan_prompt,
        initial_attachments: Vec::new(),
        account_version: account_context.as_ref().map(|(id,_)|crate::accounts::get(db,id).map(|account|account.version)).transpose().map_err(|message|LaunchPlanError::new(LaunchStage::Configuration,message))?,
        account_context,
        tool_id: request.tool_id,
        project_id: request.project_id,
        mode: request.mode,
        executable,
        cli_args,
        directory: process_directory,
        session_markers: if launch_form == LaunchForm::Desktop {
            // Session markers scope nested terminal sessions; a desktop app
            // never inherits a terminal environment.
            &[]
        } else {
            adapter.session_env_markers()
        },
        credential,
        terminal,
        remote_session_id: None,
        remote_end_args: None,
        environment: Vec::new(),
        protocol: if interaction == InteractionMode::Acp {
            adapter.acp().default_protocol
        } else {
            crate::acp::ProtocolPreference::V1Only
        },
        session_environment: crate::acp::SessionEnvironment::default(),
        remote_target: None,
    })
}

/// Native login does not apply named profiles or modify the original OAuth files.
pub fn login_plan(db: &Database, registry: &Registry, home: &Path, tool: &str, custom: Option<&Path>) -> Result<LaunchPlan, String> {
    let adapter = registry.get(tool).ok_or("此 CLI 尚无注册适配器")?;
    let cli_args = adapter.login_args().ok_or("此 CLI 没有原生交互登录入口，请配置 API 连接")?;
    let probe = adapter::probe_registered(registry, tool, custom, home, None, Scope::Global)?;
    let selected = probe.selected_path.ok_or("未找到可验证的 CLI，先安装或重新检测")?;
    Ok(LaunchPlan {resume_native_id:None,interaction:InteractionMode::Terminal,acp:None,initial_prompt:None,initial_attachments:Vec::new(),account_version:None,account_context:None,tool_id:tool.into(),project_id:None,mode:LaunchMode::Normal,executable:PathBuf::from(selected),cli_args,
        directory:projects::checked_directory(&home.display().to_string())?,session_markers:adapter.session_env_markers(),terminal:selected_terminal(db)?,credential:None,remote_session_id:None,remote_end_args:None,environment:Vec::new(),protocol:crate::acp::ProtocolPreference::V1Only,session_environment:crate::acp::SessionEnvironment::default(),remote_target:None})
}

fn quote_powershell(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

fn quote_shell(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

// Extended-length paths remain useful for file IO; shells and terminal brokers expect DOS/UNC paths.
pub(crate) fn terminal_path(path: &Path) -> Result<String, String> {
    let text = path.to_str().ok_or("路径文字编码无法识别")?;
    #[cfg(windows)]
    {
        if let Some(rest) = text.strip_prefix("\\\\?\\UNC\\") {
            return Ok(format!("\\\\{rest}"));
        }
        if let Some(rest) = text.strip_prefix("\\\\?\\") {
            return Ok(rest.to_owned());
        }
    }
    Ok(text.to_owned())
}

fn encoded_powershell(script: &str) -> String {
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// A copyable resume command runs outside Cliora's credential injection, so
/// it never embeds a stored connection key; only a real spawn does.
pub fn native_command(plan: &LaunchPlan) -> Result<String, String> {
    native_script(plan, None)
}

fn native_script(
    plan: &LaunchPlan,
    credential: Option<&(String, String)>,
) -> Result<String, String> {
    #[cfg(windows)]
    if plan.terminal == TerminalId::Cmd {
        let args = cmd_arguments(&powershell_script(plan, credential)?)?;
        return Ok(format!("\"{}\" {}", terminal_path(&system_console_path(TerminalId::PowerShell)?)?, args[4..].join(" ")));
    }
    if cfg!(windows) {
        powershell_script(plan, credential)
    } else {
        shell_script(plan, credential)
    }
}

fn context_script(
    plan: &LaunchPlan,
    windows: bool,
    credential: Option<&(String, String)>,
) -> String {
    let mut parts = Vec::new();
    for (key, value) in &plan.environment { parts.push(if windows {format!("$env:{key} = {}",quote_powershell(value))} else {format!("export {key}={}",quote_shell(value))}); }
    if let Some((_,context))=&plan.account_context {
        for key in &context.remove_environment { parts.push(if windows {format!("Remove-Item -LiteralPath 'Env:{key}' -ErrorAction SilentlyContinue")} else {format!("unset {key}")}); }
        for (key,value) in &context.environment { parts.push(if windows {format!("$env:{key} = {}",quote_powershell(value))} else {format!("export {key}={}",quote_shell(value))}); }
    }
    if let Some((name, value)) = credential {
        // The managed connection key for env-channel CLIs; same quoting rules
        // as an account context environment entry.
        parts.push(if windows {format!("$env:{name} = {}",quote_powershell(value))} else {format!("export {name}={}",quote_shell(value))});
    }
    if parts.is_empty() { String::new() } else { format!("{}; ",parts.join("; ")) }
}

fn powershell_script(
    plan: &LaunchPlan,
    credential: Option<&(String, String)>,
) -> Result<String, String> {
    if plan.project_id.as_deref().is_some_and(|id| id.starts_with("remote:")) {
        let mut parts = vec![format!("& {}", quote_powershell(&terminal_path(&plan.executable)?))];
        parts.extend(plan.cli_args.iter().map(|arg| quote_powershell(arg)));
        return Ok(format!("{}{}", context_script(plan, true, credential), parts.join(" ")));
    }
    let directory = terminal_path(&plan.directory)?;
    #[cfg(windows)]
    let executable = terminal_path(&windows_cli_path(&plan.executable))?;
    #[cfg(not(windows))]
    let executable = terminal_path(&plan.executable)?;
    let mut parts = vec![format!("& {}", quote_powershell(&executable))];
    parts.extend(plan.cli_args.iter().map(|arg| quote_powershell(arg)));
    Ok(format!(
        "{}Set-Location -LiteralPath {}; {}",
        context_script(plan,true,credential),
        quote_powershell(&directory),
        parts.join(" ")
    ))
}

#[cfg(windows)]
fn multiline_prompt_entry(path: &Path, adapter: &dyn CliAdapter, version: &str) -> Result<(PathBuf, Option<String>), String> {
    use std::io::Read;

    let shim = windows_cli_path(path);
    if !shim.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat")) {
        return Ok((shim, None));
    }

    // cmd.exe truncates multiline arguments at the first newline when the npm
    // shim forwards %*. Resolve the actual entry in this installation before
    // creating a worktree. Never send the prompt through the batch parser.
    let unsupported = "此批处理入口无法完整传递多行提示词。请在工具页选择原生可执行文件，或在会话启动后粘贴全文。";
    let directory = shim.parent().ok_or(unsupported)?;
    let package = adapter.install_line_for_version(Some(version))
        .filter(|line| !line.npm_package.is_empty()).ok_or(unsupported)?.npm_package;
    let mut script = String::new();
    std::fs::File::open(&shim).and_then(|file| file.take(16_384).read_to_string(&mut script))
        .map_err(|_| unsupported)?;
    let script = script.replace('\\', "/");
    let invocation = script.trim_end().lines().last().ok_or(unsupported)?;
    let (launcher, relative) = invocation.strip_suffix("%*")
        .and_then(|line| line.trim_end().strip_suffix('"'))
        .and_then(|line| line.rsplit_once("\"%dp0%/"))
        .ok_or(unsupported)?;
    if !relative.starts_with(&format!("node_modules/{package}/"))
        || !Path::new(relative).components().all(|part| matches!(part, std::path::Component::Normal(_))) {
        return Err(unsupported.into());
    }
    let entry = directory.join(relative);
    if !entry.is_file() {
        return Err(unsupported.into());
    }
    if launcher.trim().is_empty() && entry.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("exe")) {
        return Ok((entry, None));
    }
    if !launcher.trim_end().ends_with("\"%_prog%\"") || !script.lines().any(|line| line.trim().eq_ignore_ascii_case("SET \"_prog=node\"")) {
        return Err(unsupported.into());
    }
    let node = std::iter::once(directory.to_path_buf()).chain(crate::process_environment::directories())
        .filter(|dir| dir.is_absolute()).map(|dir| dir.join("node.exe")).find(|node| node.is_file())
        .ok_or("多行提示词启动需要此 npm 安装使用的 Node.js")?;
    Ok((node, Some(terminal_path(&entry)?)))
}

#[cfg(windows)]
fn windows_cli_path(path: &Path) -> PathBuf {
    // npm's extensionless sibling is a Unix shell script, not a Win32 entry.
    // Resolve only siblings of that exact installation, never another PATH hit.
    if path.extension().is_none() {
        // One shared list: the ACP host's direct-spawn policy reads the same
        // table minus the PowerShell script it can never start.
        for suffix in crate::process_environment::windows_program_suffixes() {
            let candidate = path.with_extension(suffix.trim_start_matches('.'));
            if candidate.is_file() { return candidate; }
        }
    }
    path.to_path_buf()
}

#[cfg(windows)]
fn cmd_helper_script(script: &str, directories: &[PathBuf]) -> String {
    // The helper uses PowerShell syntax, but package manager commands should
    // resolve to their Windows batch entrypoints just as they do at a CMD prompt.
    let mut prelude = String::new();
    for name in ["npm", "npx"] {
        if let Some(path) = directories.iter().map(|directory| directory.join(format!("{name}.cmd"))).find(|path| path.is_file()) {
            prelude.push_str(&format!("function {name} {{ & {} @args }}; ", quote_powershell(&path.to_string_lossy())));
        }
    }
    format!("{prelude}{script}")
}

fn shell_script(
    plan: &LaunchPlan,
    credential: Option<&(String, String)>,
) -> Result<String, String> {
    if plan.project_id.as_deref().is_some_and(|id| id.starts_with("remote:")) {
        let executable = plan.executable.to_str().ok_or("SSH 路径文字编码无法识别")?;
        let mut parts = vec![quote_shell(executable)];
        parts.extend(plan.cli_args.iter().map(|arg| quote_shell(arg)));
        return Ok(format!("{}exec {}", context_script(plan, false, credential), parts.join(" ")));
    }
    let directory = plan.directory.to_str().ok_or("项目目录文字编码无法识别")?;
    let executable = plan.executable.to_str().ok_or("CLI 路径文字编码无法识别")?;
    let mut parts = vec![quote_shell(executable)];
    parts.extend(plan.cli_args.iter().map(|arg| quote_shell(arg)));
    Ok(format!(
        "{}cd -- {} && exec {}",
        context_script(plan,false,credential),
        quote_shell(directory),
        parts.join(" ")
    ))
}

fn interactive_powershell_script(
    plan: &LaunchPlan,
    credential: Option<&(String, String)>,
) -> Result<String, String> {
    let cleanup = if plan.session_markers.is_empty() {
        String::new()
    } else {
        let markers = plan.session_markers.iter().map(|name| format!("'{name}'")).collect::<Vec<_>>().join(",");
        format!("foreach ($name in {markers}) {{ Remove-Item -LiteralPath \"Env:$name\" -ErrorAction SilentlyContinue }}; ")
    };
    Ok(format!(
        "if ($null -ne $env:NO_COLOR) {{ Remove-Item Env:NO_COLOR -ErrorAction SilentlyContinue }}; if ($env:TERM -eq 'dumb') {{ Remove-Item Env:TERM -ErrorAction SilentlyContinue }}; if ($env:FORCE_COLOR -in '0','false') {{ Remove-Item Env:FORCE_COLOR -ErrorAction SilentlyContinue }}; {cleanup}{}",
        powershell_script(plan, credential)?
    ))
}
fn interactive_shell_script(
    plan: &LaunchPlan,
    credential: Option<&(String, String)>,
) -> Result<String, String> {
    let cleanup = if plan.session_markers.is_empty() { String::new() } else { format!("unset {}; ", plan.session_markers.join(" ")) };
    Ok(format!(
        "unset NO_COLOR; if [ \"${{TERM-}}\" = dumb ]; then unset TERM; fi; if [ \"${{FORCE_COLOR-}}\" = 0 ] || [ \"${{FORCE_COLOR-}}\" = false ]; then unset FORCE_COLOR; fi; {cleanup}{}",
        shell_script(plan, credential)?
    ))
}

fn mac_terminal_shell_body(directory: &str, script: &str) -> String {
    // Terminal may reuse an already running shell with a different PATH. Pass the
    // same environment used by version probes, including Node for npm entrypoints.
    let path = crate::process_environment::path()
        .and_then(|value| value.into_string().ok())
        .map(|value| format!("export PATH={}:\"$PATH\"; ", quote_shell(&value)))
        .unwrap_or_default();
    format!("{path}cd -- {} && {script}", quote_shell(directory))
}

// CMD hosts the CLI in its own interactive console. Passing only an encoded
// PowerShell payload through cmd avoids an additional expansion of paths,
// prompts, %, !, & and other command-shell metacharacters. The helper exits
// with the CLI; /K then leaves the user at a normal CMD prompt.
fn cmd_arguments(script: &str) -> Result<Vec<String>, String> {
    #[cfg(windows)]
    let script = cmd_helper_script(script, &crate::process_environment::directories());
    #[cfg(windows)]
    let script = script.as_str();
    let encoded = encoded_powershell(script);
    if encoded.len() > 7600 {
        return Err("启动命令超过 CMD 长度限制，请在设置中选择 PowerShell 或 Windows Terminal".into());
    }
    Ok(vec!["/D".into(), "/V:OFF".into(), "/K".into(), "powershell.exe".into(), "-NoProfile".into(), "-ExecutionPolicy".into(), "Bypass".into(), "-EncodedCommand".into(), encoded])
}

pub fn terminal_command(
    plan: &LaunchPlan,
    credential: Option<&(String, String)>,
) -> Result<TerminalCommand, String> {
    let remote = plan.project_id.as_deref().is_some_and(|id| id.starts_with("remote:"));
    let directory = if remote {
        std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."))
    } else {
        PathBuf::from(terminal_path(&plan.directory)?)
    };
    let directory = directory.to_string_lossy().into_owned();
    let powershell = || interactive_powershell_script(plan, credential).map(|script| encoded_powershell(&script));
    let mac_script = if matches!(plan.terminal, TerminalId::MacTerminal | TerminalId::Custom) {
        Some(mac_terminal_shell_body(&directory, &interactive_shell_script(plan, credential)?))
    } else {
        None
    };
    let (program, args): (&str, Vec<String>) = match plan.terminal {
        TerminalId::WindowsTerminal => ("wt.exe", windows_terminal_arguments(powershell()?)?),
        TerminalId::Pwsh => return powershell_console(TerminalId::Pwsh, powershell()?, directory, plan.session_markers),
        TerminalId::PowerShell => ("powershell.exe", powershell_arguments(powershell()?)),
        TerminalId::Cmd => ("cmd.exe", cmd_arguments(&interactive_powershell_script(plan, credential)?)?),
        TerminalId::MacTerminal => ("/usr/bin/open", vec!["-a".into(), "Terminal".into()]),
        TerminalId::Custom => ("", Vec::new()),
        TerminalId::GnomeTerminal => (
            "gnome-terminal",
            vec![
                format!("--working-directory={directory}"),
                "--".into(),
                "sh".into(),
                "-lc".into(),
                interactive_shell_script(plan, credential)?,
            ],
        ),
        TerminalId::Konsole => (
            "konsole",
            vec![
                "--workdir".into(),
                directory.clone(),
                "-e".into(),
                "sh".into(),
                "-lc".into(),
                interactive_shell_script(plan, credential)?,
            ],
        ),
        TerminalId::Xterm => (
            "xterm",
            vec!["-e".into(), "sh".into(), "-lc".into(), interactive_shell_script(plan, credential)?],
        ),
        TerminalId::Desktop => return Err("桌面应用启动不经过终端".into()),
        TerminalId::Workbench => return Err("工作台不经过外部终端".into()),
        TerminalId::Auto => return Err("请先选择可用的终端".into()),
    };
    Ok(TerminalCommand {
        program: program.into(),
        args,
        directory: PathBuf::from(directory),
        session_markers: plan.session_markers,
        mac_script,
    })
}

fn powershell_arguments(encoded: String) -> Vec<String> {
    vec!["-NoProfile".into(), "-NoExit".into(), "-ExecutionPolicy".into(), "Bypass".into(), "-EncodedCommand".into(), encoded]
}

fn windows_terminal_arguments(encoded: String) -> Result<Vec<String>, String> {
    let mut args = vec![windows_terminal_shell()?];
    args.extend(powershell_arguments(encoded));
    Ok(args)
}

/// PowerShell 7 runs from its resolved install path in its own console window.
fn powershell_console(terminal: TerminalId, encoded: String, directory: String, session_markers: &'static [&'static str]) -> Result<TerminalCommand, String> {
    let program = match terminal {
        TerminalId::Pwsh => terminal_path(&pwsh_path().ok_or("未找到 PowerShell 7（pwsh.exe），请安装后重试或在设置中更换终端")?)?,
        _ => return Err("所选终端不是 PowerShell".into()),
    };
    Ok(TerminalCommand { program, args: powershell_arguments(encoded), directory: PathBuf::from(directory), session_markers, mac_script: None })
}

#[cfg(windows)]
fn system_console_path(terminal: TerminalId) -> Result<PathBuf, String> {
    let relative = match terminal {
        TerminalId::PowerShell => r"System32\WindowsPowerShell\v1.0\powershell.exe",
        TerminalId::Cmd => r"System32\cmd.exe",
        _ => return Err("所选终端不是系统控制台".into()),
    };
    let executable = env::var_os("SystemRoot").map(PathBuf::from).ok_or("找不到 Windows 系统目录")?.join(relative);
    if !executable.is_absolute() || !executable.is_file() { return Err(format!("找不到系统 {}", terminal.label())); }
    Ok(executable)
}

#[cfg(windows)]
fn console_command_line(terminal: &TerminalCommand) -> Result<(PathBuf, String), String> {
    let pwsh = pwsh_path().filter(|path| terminal_path(path).ok().as_deref() == Some(terminal.program.as_str()));
    let id = match terminal.program.as_str() {
        "powershell.exe" => TerminalId::PowerShell,
        "cmd.exe" => TerminalId::Cmd,
        _ if pwsh.is_some() => TerminalId::Pwsh,
        _ => return Err("系统控制台命令无效".into()),
    };
    let executable = match pwsh {
        Some(path) => path,
        None => system_console_path(id)?,
    };
    // Fixed flags and the base64 payload never contain shell-sensitive text.
    if terminal.args.iter().any(|arg| arg.chars().any(|ch| ch.is_whitespace() || ch == '"' || ch == '\0')) { return Err("系统控制台启动参数无效".into()); }
    let application = terminal_path(&executable)?;
    let line = if id == TerminalId::Cmd {
        if terminal.args.len() != 9 || terminal.args[..8] != ["/D", "/V:OFF", "/K", "powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand"] { return Err("CMD 启动参数无效".into()); }
        let helper = terminal_path(&system_console_path(TerminalId::PowerShell)?)?;
        format!("\"{application}\" /D /V:OFF /S /K \"\"{helper}\" {}\"", terminal.args[4..].join(" "))
    } else {
        format!("\"{application}\" {}", terminal.args.join(" "))
    };
    if id == TerminalId::Cmd && line.encode_utf16().count() > 8191 {
        return Err("启动命令超过 CMD 长度限制，请在设置中选择 PowerShell 或 Windows Terminal".into());
    }
    Ok((executable, line))
}

#[cfg(windows)]
fn spawn_console(terminal: &TerminalCommand) -> Result<(), String> {
    use windows_sys::Win32::{Foundation::CloseHandle, System::Threading::{CreateProcessW, PROCESS_INFORMATION, STARTUPINFOW, CREATE_NEW_CONSOLE}};
    let (executable, line) = console_command_line(terminal)?;
    let wide = |text: &str| text.encode_utf16().chain(std::iter::once(0)).collect::<Vec<_>>();
    let application = wide(&terminal_path(&executable)?);
    let mut line = wide(&line);
    let directory = wide(&terminal_path(&terminal.directory)?);
    let mut startup: STARTUPINFOW = unsafe { std::mem::zeroed() }; startup.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
    let mut process: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
    // Windows supplies real console I/O handles; don't inherit the GUI's null handles.
    let created = unsafe { CreateProcessW(application.as_ptr(), line.as_mut_ptr(), std::ptr::null(), std::ptr::null(), 0, CREATE_NEW_CONSOLE, std::ptr::null(), directory.as_ptr(), &startup, &mut process) };
    if created == 0 { return Err(format!("无法打开系统终端：{}", std::io::Error::last_os_error())); }
    unsafe { CloseHandle(process.hThread); CloseHandle(process.hProcess); }
    Ok(())
}

fn shell_terminal(terminal: TerminalId, directory: &Path, script: &str) -> Result<TerminalCommand, String> {
    if script.is_empty() || script.contains('\0') || script.contains('\n') || script.contains('\r') {
        return Err("安装命令无效".into());
    }
    let directory_text = terminal_path(directory)?;
    let mac_script = if matches!(terminal, TerminalId::MacTerminal | TerminalId::Custom) {
        Some(mac_terminal_shell_body(&directory_text, script))
    } else {
        None
    };
    let (program, args): (&str, Vec<String>) = match terminal {
        TerminalId::WindowsTerminal => ("wt.exe", windows_terminal_arguments(encoded_powershell(script))?),
        TerminalId::Pwsh => return powershell_console(TerminalId::Pwsh, encoded_powershell(script), directory_text, &[]),
        TerminalId::PowerShell => ("powershell.exe", powershell_arguments(encoded_powershell(script))),
        TerminalId::Cmd => ("cmd.exe", cmd_arguments(script)?),
        TerminalId::MacTerminal => ("/usr/bin/open", vec!["-a".into(), "Terminal".into()]),
        TerminalId::Custom => ("", Vec::new()),
        TerminalId::GnomeTerminal => (
            "gnome-terminal",
            vec![format!("--working-directory={directory_text}"), "--".into(), "sh".into(), "-lc".into(), script.to_owned()],
        ),
        TerminalId::Konsole => (
            "konsole",
            vec!["--workdir".into(), directory_text.clone(), "-e".into(), "sh".into(), "-lc".into(), script.to_owned()],
        ),
        TerminalId::Xterm => ("xterm", vec!["-e".into(), "sh".into(), "-lc".into(), script.to_owned()]),
        TerminalId::Desktop => return Err("桌面应用启动不经过终端".into()),
        TerminalId::Workbench => return Err("工作台不经过外部终端".into()),
        TerminalId::Auto => return Err("请先选择可用的终端".into()),
    };
    Ok(TerminalCommand { program: program.into(), args, directory: PathBuf::from(directory_text), session_markers: &[], mac_script })
}

fn spawn_terminal(db: &Database, terminal_id: TerminalId, terminal: TerminalCommand) -> Result<(), String> {
    #[cfg(windows)]
    // Console shells need real console handles; the generic path below hands them NUL, and an
    // interactive shell reading NUL exits at once.
    if matches!(terminal_id, TerminalId::Pwsh | TerminalId::PowerShell | TerminalId::Cmd) {
        return spawn_console(&terminal);
    }
    if terminal_id == TerminalId::MacTerminal {
        let script = terminal.mac_script.as_deref().ok_or("终端命令无效")?;
        #[cfg(target_os = "macos")]
        {
            return open_mac_terminal(script);
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = script;
            return Err("Terminal 仅在 macOS 上可用".into());
        }
    }
    if terminal_id == TerminalId::Custom {
        let script = terminal.mac_script.as_deref().ok_or("终端命令无效")?;
        return spawn_custom(db, script);
    }
    let mut command = Command::new(&terminal.program);
    crate::process_environment::apply(&mut command);
    command.args(&terminal.args).current_dir(&terminal.directory).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0000_0010 | 0x0000_0200);
    }
    command.env_remove("NO_COLOR");
    if env::var("TERM").as_deref() == Ok("dumb") { command.env_remove("TERM"); }
    if matches!(env::var("FORCE_COLOR").as_deref(), Ok("0") | Ok("false")) { command.env_remove("FORCE_COLOR"); }
    for name in terminal.session_markers { command.env_remove(name); }
    command.spawn().map_err(|error| format!("无法打开所选终端，请在设置中更换后重试：{error}"))?;
    Ok(())
}

fn write_launch_script(script: &str) -> Result<PathBuf, String> {
    use std::io::Write;

    if script.is_empty() || script.contains('\0') {
        return Err("终端命令无效".into());
    }
    let path = env::temp_dir().join(format!("cliora-launch-{}.command", uuid::Uuid::new_v4()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o700);
    }
    let mut file = options.open(&path).map_err(|error| format!("无法准备终端启动脚本：{error}"))?;
    // The shell unlinks the script after it has the file open, so a long command
    // is not left behind and is never typed into a terminal's input buffer.
    if let Err(error) = writeln!(file, "#!/bin/sh\nrm -f \"$0\"\n{script}") {
        let _ = std::fs::remove_file(&path);
        return Err(format!("无法准备终端启动脚本：{error}"));
    }
    Ok(path)
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn open_mac_terminal(script: &str) -> Result<(), String> {
    let path = write_launch_script(script)?;
    let output = Command::new("/usr/bin/open")
        .args(["-a", "Terminal"])
        .arg(&path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|error| {
            let _ = std::fs::remove_file(&path);
            format!("无法打开 Terminal：{error}")
        })?;
    if !output.status.success() {
        let _ = std::fs::remove_file(&path);
    }
    mac_terminal_result(output.status.success(), &String::from_utf8_lossy(&output.stderr))
}

fn spawn_custom(db: &Database, script: &str) -> Result<(), String> {
    let custom = stored_custom(db)?.ok_or("请先在设置里填写自定义终端命令")?;
    if !Path::new(&custom.program).is_file() {
        return Err("自定义终端程序不存在，请在设置里重新选择".into());
    }
    let path = write_launch_script(script)?;
    let args: Vec<String> = custom.args.into_iter().map(|arg| if arg == "{script}" { path.display().to_string() } else { arg }).collect();
    // Spawn and return. Some terminals, including Tabby, keep this process alive
    // or only show their own confirmation after the CLI has already returned.
    Command::new(&custom.program)
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| {
            let _ = std::fs::remove_file(&path);
            format!("无法打开自定义终端：{error}")
        })?;
    Ok(())
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn mac_terminal_result(success: bool, stderr: &str) -> Result<(), String> {
    if success {
        Ok(())
    } else if stderr.contains("-1743") {
        Err("macOS 未允许控制 Terminal，请在系统设置 → 隐私与安全性 → 自动化中允许 Cliora 控制 Terminal 后重试".into())
    } else {
        // osascript errors can echo the entire command, including user prompts.
        Err("无法向 Terminal 发送启动命令，请确认 Terminal 可用后重试".into())
    }
}

/// Account authentication is an explicitly requested interactive terminal.
/// Environment changes are scoped to this shell, never the desktop process.
pub fn spawn_account_terminal(db: &Database, executable: &Path, args: &[String], context: &crate::accounts::NativeContext, hint: &str, completion: Option<&Path>) -> Result<(), String> {
    crate::accounts::context::check_path(&context.root)?;
    let quote = if cfg!(windows) { quote_powershell } else { quote_shell };
    let mut parts = Vec::new();
    if cfg!(windows) {
        parts.push(format!("Set-Location -LiteralPath {}", quote(&terminal_path(&context.root)?)));
        for key in &context.remove_environment { parts.push(format!("Remove-Item -LiteralPath 'Env:{key}' -ErrorAction SilentlyContinue")); }
        for (key, value) in &context.environment { parts.push(format!("$env:{key} = {}", quote(value))); }
        parts.push(format!("Write-Host {}", quote(hint)));
    } else {
        parts.push(format!("cd {} || exit 1", quote(&terminal_path(&context.root)?)));
        for key in &context.remove_environment { parts.push(format!("unset {key}")); }
        for (key, value) in &context.environment { parts.push(format!("export {key}={}", quote(value))); }
        parts.push(format!("printf '%s\\n' {}", quote(hint)));
    }
    let mut invocation = vec![quote(&terminal_path(executable)?)];
    invocation.extend(context.cli_args.iter().chain(args).map(|value| quote(value)));
    let mut invocation = format!("{}{}", if cfg!(windows) { "& " } else { "" }, invocation.join(" "));
    if cfg!(windows) && completion.is_some() {
        if let Some(endpoint) = crate::adapters::accounts::get(&context.tool_id)?.browser_login_endpoint() {
            invocation = browser_login_invocation(&invocation, endpoint, &context.root.join(".cliora-auth-url"))?;
        }
    }
    if let Some(path) = completion {
        if path.parent() != Some(context.root.as_path()) { return Err("登录结果文件不属于当前上下文".into()); }
        if cfg!(windows) {
            parts.push(format!("$clioraAuthExit = 1; try {{ $ErrorActionPreference = 'Stop'; {invocation}; $clioraAuthExit = $LASTEXITCODE }} catch {{ $clioraAuthExit = 1 }}; Set-Content -LiteralPath {} -Value $clioraAuthExit -Encoding Ascii", quote(&terminal_path(path)?)));
        } else {
            parts.push(format!("{invocation}; cliora_auth_exit=$?; printf '%s' \"$cliora_auth_exit\" > {}", quote(&terminal_path(path)?)));
        }
    } else { parts.push(invocation); }
    open_shell(db, &parts.join("; "))
}

pub fn open_shell(db: &Database, script: &str) -> Result<(), String> {
    let terminal = selected_terminal(db)?;
    let home = env::var_os("USERPROFILE").or_else(|| env::var_os("HOME")).map(PathBuf::from).filter(|path| path.is_dir()).ok_or("找不到用户目录")?;
    spawn_terminal(db, terminal, shell_terminal(terminal, &home, script)?)
}

/// Preserve visible native output, capture only the allowlisted URL, and open it
/// through ShellExecute once. No full auth output or tokens are logged.
fn browser_login_invocation(invocation: &str, endpoint: &str, receipt: &Path) -> Result<String, String> {
    let endpoint = quote_powershell(endpoint);
    let receipt = quote_powershell(&terminal_path(receipt)?);
    Ok(format!(r#"{invocation} | ForEach-Object {{ Write-Host $_; if (-not (Test-Path -LiteralPath {receipt}) -and ([string]$_ -match '(https://[^\s\x1b]+)')) {{ $clioraAuthUrl = $Matches[1]; $clioraAuthUri = $null; if ([Uri]::TryCreate($clioraAuthUrl, [UriKind]::Absolute, [ref]$clioraAuthUri) -and $clioraAuthUri.GetLeftPart([UriPartial]::Path) -ceq {endpoint} -and -not $clioraAuthUri.UserInfo -and -not $clioraAuthUri.Fragment) {{ Set-Content -LiteralPath {receipt} -Value $clioraAuthUrl -Encoding UTF8; try {{ Start-Process -FilePath $clioraAuthUrl -ErrorAction Stop }} catch {{ Write-Host '浏览器未打开，请在 Cliora 点击“打开授权页面”，或复制上方 Go to 链接。' }} }} }} }}"#))
}

pub fn spawn(db: &Database, plan: LaunchPlan) -> Result<LaunchResult, String> {
    spawn_with_baseline(db, plan, None)
}

pub(crate) fn spawn_with_baseline(
    db: &Database,
    plan: LaunchPlan,
    restored: Option<Option<crate::session_baseline::SessionBaseline>>,
) -> Result<LaunchResult, String> {
    spawn_with_baseline_and_fork(db, plan, restored, None)
}

pub(crate) fn spawn_with_baseline_and_fork(
    db: &Database,
    plan: LaunchPlan,
    restored: Option<Option<crate::session_baseline::SessionBaseline>>,
    fork_source: Option<crate::acp::AcpForkSource>,
) -> Result<LaunchResult, String> {
    if let Some((id,context))=&plan.account_context { if Some(crate::accounts::get(db,id)?.version)!=plan.account_version {return Err("账号在计划后发生变化，请重新启动".into());} crate::accounts::validate_selected_context(db,id,&context.id)?; crate::accounts::context::check_path(&context.root)?; }
    // The stored connection key is read here, at injection time, and only
    // travels into the child process environment.
    if let Some(target) = &plan.remote_target {
        crate::remote::session_kernel::ensure(target)?;
    }
    let credential = resolve_credential(&plan, &AppCredentialStore)?;
    if plan.terminal == TerminalId::Desktop {
        return spawn_desktop(&plan, credential.as_ref());
    }
    // A conversation is owned by the shared ACP host. It starts the agent,
    // negotiates the session and keeps the snapshot; only a terminal launch
    // goes through the PTY host.
    if plan.interaction == InteractionMode::Acp {
        let saved = crate::workbench_restore::from_plan(&plan);
        let mut spec = crate::acp::AcpStart::from_plan(&plan, None)?;
        if plan.remote_target.is_some() {
            let key = plan.remote_session_id.as_deref().ok_or("缺少远端进程编号")?;
            spec.ssh_owner = Some((uuid::Uuid::parse_str(key).map_err(|_| "远端进程编号无效")?, restored.is_some()));
        }
        let reattaching = spec.ssh_owner.is_some_and(|(_, attaching)| attaching);
        let snapshot = if plan.initial_attachments.is_empty() && fork_source.is_none() {
            crate::acp::start(spec, credential, restored)?
        } else {
            crate::acp::start_with_options(spec, plan.initial_attachments.clone(), fork_source, credential, restored)?
        };
        if let Some(mut saved) = saved {
            saved.id = snapshot.id.clone();
            saved.native_id = snapshot.native_session_id.clone();
            if let Err(error) = crate::workbench_restore::save(db, &saved).and_then(|()| crate::acp::retain_ssh_owner(&snapshot.id)) {
                if reattaching { crate::acp::detach(&snapshot.id); }
                else { let _ = crate::acp::close(&snapshot.id); }
                return Err(format!("无法保存会话恢复记录：{error}"));
            }
        }
        return Ok(LaunchResult {
            tool_id: plan.tool_id,
            project_id: plan.project_id,
            mode: plan.mode,
            terminal: plan.terminal,
            interaction: InteractionMode::Acp,
            status: "acp_started",
            session_id: Some(snapshot.id),
            remote_session_id: None,
            warnings: Vec::new(),
        });
    }
    if plan.terminal == TerminalId::Workbench {
        let saved = crate::workbench_restore::from_plan(&plan);
        let mut result = match restored {
            Some(baseline) => crate::session_host::start_with_baseline(plan, credential.as_ref(), Some(baseline))?,
            None => crate::session_host::start(plan, credential.as_ref())?,
        };
        if let (Some(mut saved), Some(id)) = (saved, result.session_id.as_ref()) {
            saved.id = id.clone();
            if let Err(error) = crate::workbench_restore::save(db, &saved) {
                let _ = crate::session_host::close(id);
                return Err(format!("无法保存会话恢复记录：{error}"));
            }
            if let Err(error) = crate::session_host::enable_program_resume_checkpoint(db, id) {
                result.warnings.push(format!("终端已启动，但更新原生会话身份失败：{error}"));
            }
        }
        return Ok(result);
    }
    let terminal_id = plan.terminal;
    let terminal = terminal_command(&plan, credential.as_ref())?;
    spawn_terminal(db, terminal_id, terminal)?;
    Ok(LaunchResult {
        tool_id: plan.tool_id,
        project_id: plan.project_id,
        mode: plan.mode,
        terminal: plan.terminal,
        interaction: InteractionMode::Terminal,
        status: "terminal_requested",
        session_id: None,
        remote_session_id: plan.remote_session_id,
        warnings: Vec::new(),
    })
}

/// Desktop launches start the installed application directly: detached from
/// any terminal, owning its own windows and lifetime. The status only reports
/// that the start was requested, never that the application came up.
/// `plan.directory` is the executable directory unless the plan attached a
/// non-empty desktop directory argument, in which case it is that directory.
fn spawn_desktop(plan: &LaunchPlan, credential: Option<&(String, String)>) -> Result<LaunchResult, String> {
    if !plan.executable.is_file() {
        return Err("桌面应用可执行文件不存在，请在工具页重新检测".into());
    }
    let mut command = Command::new(&plan.executable);
    crate::process_environment::apply(&mut command);
    command
        .args(&plan.cli_args)
        .current_dir(&plan.directory)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        command.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }
    if let Some((_, context)) = &plan.account_context {
        for key in &context.remove_environment {
            command.env_remove(key);
        }
        for (key, value) in &context.environment {
            command.env(key, value);
        }
    }
    if let Some((name, value)) = credential {
        command.env(name, value);
    }
    command
        .spawn()
        .map_err(|error| format!("无法启动桌面应用：{error}"))?;
    Ok(LaunchResult {
        tool_id: plan.tool_id.clone(),
        project_id: plan.project_id.clone(),
        mode: plan.mode,
        terminal: TerminalId::Desktop,
        interaction: InteractionMode::Terminal,
        status: "desktop_requested",
        session_id: None,
        remote_session_id: plan.remote_session_id.clone(),
        warnings: Vec::new(),
    })
}

#[cfg(test)]
mod desktop_launch {
    use std::collections::BTreeMap;
    use std::path::Path;

    use serde_json::Value;

    use super::*;
    use crate::adapters::{CliAdapter, InspectionFields, LaunchForm};
    use crate::credentials::CredentialStore;
    use crate::native::adapter::{Installation, NativeFile, Scope};
    use crate::native::apply::NativeSecrets;
    use crate::native::format::FileKind;
    use crate::native::profile::{Connection, RegisteredProfile};

    /// A desktop-form fixture adapter: bare launch plus a workspace flag that
    /// mirrors how a desktop application receives the resolved directory.
    struct DesktopApp;
    static DESKTOP_APP: DesktopApp = DesktopApp;

    impl CliAdapter for DesktopApp {
        fn id(&self) -> &'static str {
            "desktop_fixture"
        }
        fn name(&self) -> &'static str {
            "Desktop fixture"
        }
        fn command(&self) -> &'static str {
            "desktop-fixture"
        }
        fn npm_package(&self) -> &'static str {
            ""
        }
        fn version_identity(&self, _basename: &str, _output: &str) -> bool {
            false
        }
        fn native_files(
            &self,
            _scope: Scope,
            _home: &Path,
            _project: Option<&Path>,
            _known: bool,
        ) -> Vec<NativeFile> {
            Vec::new()
        }
        fn interface_formats(&self) -> &'static [&'static str] {
            &[]
        }
        fn file_kind(&self, _role: &str) -> Result<FileKind, String> {
            Err("fixture has no native config".into())
        }
        fn connection_documents(
            &self,
            _connection: &Connection,
            _scope: Scope,
        ) -> Result<BTreeMap<String, Value>, String> {
            Ok(BTreeMap::new())
        }
        fn write_connection_secret(
            &self,
            _profile: &RegisteredProfile,
            _scope: Scope,
            _credentials: &dyn CredentialStore,
            _secrets: &mut NativeSecrets,
        ) -> Result<(), String> {
            Ok(())
        }
        fn has_native_secret(&self, _role: &str, _root: &Value) -> bool {
            false
        }
        fn inspect_values(
            &self,
            _settings: &Value,
            _local_settings: &Value,
            _models: &Value,
        ) -> InspectionFields {
            InspectionFields::default()
        }
        fn launch_args(
            &self,
            _session: Option<&str>,
            mode: LaunchMode,
        ) -> Result<Vec<String>, String> {
            if mode == LaunchMode::Yolo {
                return Err("桌面应用没有已验证的跳审批启动参数".into());
            }
            Ok(Vec::new())
        }
        fn install_guidance(&self) -> (&'static str, &'static str) {
            ("https://example.invalid/desktop", "fixture only")
        }
        fn launch_form(&self) -> LaunchForm {
            LaunchForm::Desktop
        }
        fn desktop_launch_args(&self, directory: &Path) -> Result<Vec<String>, String> {
            Ok(vec![format!("--open-workspace={}", directory.display())])
        }
    }

    fn desktop_registry() -> Registry {
        Registry::with_adapters(vec![&DESKTOP_APP]).unwrap()
    }

    fn request(directory: Option<String>, session_id: Option<String>, mode: LaunchMode) -> LaunchRequest {
        LaunchRequest {
            tool_id: "desktop_fixture".into(),
            project_id: None,
            session_id,
            directory,
            initial_prompt: None,
            mode,
            resume_latest: false, remote_intent: None, agent: None,
            session_options: None,
            interaction: None,
        }
    }

    #[test]
    fn descriptor_declares_the_launch_form_in_both_contracts() {
        let descriptor = desktop_registry().get("desktop_fixture").unwrap().descriptor();
        assert_eq!(descriptor.launch_form, LaunchForm::Desktop);
        let value = serde_json::to_value(&descriptor).unwrap();
        assert_eq!(value["launchForm"], "desktop");
        let builtin = Registry::builtins().get("grok").unwrap().descriptor();
        assert_eq!(builtin.launch_form, LaunchForm::Terminal);
        assert_eq!(serde_json::to_value(&builtin).unwrap()["launchForm"], "terminal");
    }

    #[test]
    fn desktop_plan_resolves_the_installed_executable_without_terminal_artifacts() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        let registry = desktop_registry().with_fixture_installation("desktop_fixture", "1.2.3");
        // A terminal preference that would fail selection must not affect a
        // desktop plan: terminal choice does not apply to the desktop form.
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO app_settings (key, value) VALUES ('preferred_terminal', '\"mac_terminal\"')",
                [],
            )
            .map(|_| ())
            .map_err(|error| error.to_string())
        })
        .unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir(&workspace).unwrap();
        let plan = plan(
            &db,
            &registry,
            temp.path(),
            request(Some(workspace.display().to_string()), None, LaunchMode::Normal),
        )
        .unwrap();
        assert_eq!(plan.executable, PathBuf::from("fixture-cli/desktop_fixture"));
        assert_eq!(plan.terminal, TerminalId::Desktop);
        assert!(plan.session_markers.is_empty());
        assert_eq!(
            plan.cli_args,
            [format!("--open-workspace={}", plan.directory.display())]
        );
        assert!(terminal_command(&plan, None).is_err());
    }

    #[test]
    fn desktop_plan_accepts_an_install_marker_without_a_version() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        let mut registry = desktop_registry();
        registry.fixture_installations.insert(
            "desktop_fixture".into(),
            vec![Installation {
                path: "fixture-cli/desktop_fixture".into(),
                version: None,
                source: "test_fixture",
                status: "available",
                detail: None,
            }],
        );
        let plan = plan(
            &db,
            &registry,
            temp.path(),
            request(Some(temp.path().display().to_string()), None, LaunchMode::Normal),
        )
        .unwrap();
        assert_eq!(plan.executable, PathBuf::from("fixture-cli/desktop_fixture"));
    }

    #[test]
    fn desktop_plans_reject_resume_yolo_and_initial_prompts() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        let registry = desktop_registry().with_fixture_installation("desktop_fixture", "1.2.3");
        let workspace = temp.path().join("session-workspace");
        std::fs::create_dir(&workspace).unwrap();
        let selected = plan_with_stage(
            &db,
            &registry,
            temp.path(),
            request(
                Some(workspace.display().to_string()),
                Some("session 1".into()),
                LaunchMode::Normal,
            ),
        )
        .unwrap();
        let canonical = workspace.canonicalize().unwrap();
        assert_eq!(selected.directory, canonical);
        assert_eq!(
            selected.cli_args,
            vec![format!("--open-workspace={}", canonical.display())]
        );
        assert!(selected.cli_args.iter().all(|arg| arg != "session 1"));
        let home = temp.path().display().to_string();
        let yolo = plan_with_stage(
            &db,
            &registry,
            temp.path(),
            request(Some(home.clone()), None, LaunchMode::Yolo),
        )
        .unwrap_err();
        assert_eq!(yolo.stage, LaunchStage::Tool);
        assert!(yolo.message.contains("跳审批"));
        let mut prompt_request = request(Some(home), None, LaunchMode::Normal);
        prompt_request.initial_prompt = Some("hello".into());
        let prompt = plan_with_stage(&db, &registry, temp.path(), prompt_request).unwrap_err();
        assert_eq!(prompt.stage, LaunchStage::Tool);
        assert!(prompt.message.contains("提示词"));
    }

    fn benign_desktop_plan(executable: PathBuf, args: Vec<String>) -> LaunchPlan {
        LaunchPlan {
            resume_native_id: None,
            account_version: None,
            account_context: None,
            tool_id: "desktop_fixture".into(),
            project_id: None,
            mode: LaunchMode::Normal,
            executable,
            cli_args: args,
            directory: std::env::temp_dir(),
            terminal: TerminalId::Desktop,
            session_markers: &[],
            credential: None,
            remote_session_id: None,
            remote_end_args: None,
            environment: Vec::new(),
            interaction: InteractionMode::Terminal,
            acp: None,
            initial_prompt: None,
            initial_attachments: Vec::new(),
            protocol: crate::acp::ProtocolPreference::V1Only,
            session_environment: crate::acp::SessionEnvironment::default(),
            remote_target: None,
        }
    }

    #[cfg(windows)]
    #[test]
    fn desktop_spawn_runs_a_detached_process_and_only_reports_requested() {
        let temp = tempfile::tempdir().unwrap();
        let marker = temp.path().join("desktop-launched.txt");
        let shell = std::env::var_os("ComSpec")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("C:/Windows/System32/cmd.exe"));
        let plan = benign_desktop_plan(
            shell,
            vec!["/c".into(), format!("type nul > {}", marker.display())],
        );
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        let result = spawn(&db, plan).unwrap();
        assert_eq!(result.status, "desktop_requested");
        assert_eq!(result.terminal, TerminalId::Desktop);
        assert!(result.session_id.is_none());
        assert_eq!(result.tool_id, "desktop_fixture");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !marker.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert!(marker.exists(), "detached desktop process did not run");
    }

    #[cfg(unix)]
    #[test]
    fn desktop_spawn_runs_a_detached_process_and_only_reports_requested() {
        let temp = tempfile::tempdir().unwrap();
        let marker = temp.path().join("desktop-launched.txt");
        let plan = benign_desktop_plan(
            PathBuf::from("/bin/sh"),
            vec!["-c".into(), format!("touch '{}'", marker.display())],
        );
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        let result = spawn(&db, plan).unwrap();
        assert_eq!(result.status, "desktop_requested");
        assert_eq!(result.terminal, TerminalId::Desktop);
        assert!(result.session_id.is_none());
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !marker.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert!(marker.exists(), "detached desktop process did not run");
    }

    #[test]
    fn desktop_direct_launch_keeps_home_out_of_the_arguments() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        let registry = desktop_registry().with_fixture_installation("desktop_fixture", "1.2.3");
        let home = temp.path().canonicalize().unwrap();
        let plan = plan(
            &db,
            &registry,
            temp.path(),
            request(None, None, LaunchMode::Normal),
        )
        .unwrap();
        assert!(plan.cli_args.is_empty());
        assert_eq!(plan.directory, PathBuf::from("fixture-cli"));
        assert_ne!(plan.directory, home);
        let home_text = home.display().to_string();
        assert!(plan.cli_args.iter().all(|arg| !arg.contains(&home_text)));
    }
}

#[cfg(test)]
mod installed_desktop_launch {
    use std::path::PathBuf;

    use super::*;

    fn fresh() -> (tempfile::TempDir, Database, Registry) {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        let registry = Registry::builtins()
            .with_fixture_installation("zcode", "1.0.0")
            .with_fixture_installation("deepseek", "1.0.0")
            .with_fixture_installation("cursor", "1.0.0");
        (temp, db, registry)
    }

    fn direct(tool: &str) -> LaunchRequest {
        LaunchRequest {
            tool_id: tool.into(),
            project_id: None,
            session_id: None,
            directory: None,
            initial_prompt: None,
            mode: LaunchMode::Normal,
            resume_latest: false, remote_intent: None, agent: None,
            session_options: None,
            interaction: None,
        }
    }

    #[test]
    fn workbench_launch_names_a_new_claude_conversation_for_restore() {
        let (temp, db, _) = fresh();
        let registry = Registry::builtins().with_fixture_installation("claude_code", "2.1.0").with_fixture_installation("codex", "0.165.0");
        let fresh_plan = plan(&db, &registry, temp.path(), direct("claude_code")).unwrap();
        assert_eq!(fresh_plan.terminal, TerminalId::Workbench);
        let id = fresh_plan.resume_native_id.clone().expect("assigned native id");
        assert!(uuid::Uuid::parse_str(&id).is_ok());
        let flag = fresh_plan.cli_args.iter().position(|arg| arg == "--session-id").unwrap();
        assert_eq!(fresh_plan.cli_args[flag + 1], id);
        let other = plan(&db, &registry, temp.path(), direct("claude_code")).unwrap();
        assert_ne!(other.resume_native_id, fresh_plan.resume_native_id);
        // Resuming keeps the requested conversation and never adds a new name.
        index_session(&db, "claude_code", &id, temp.path());
        let resumed = plan(&db, &registry, temp.path(), LaunchRequest { session_id: Some(id.clone()), ..direct("claude_code") }).unwrap();
        assert_eq!(resumed.resume_native_id.as_deref(), Some(id.as_str()));
        assert!(resumed.cli_args.iter().all(|arg| arg != "--session-id"));
        // CLIs without a verified flag keep history matching.
        let codex = plan(&db, &registry, temp.path(), direct("codex")).unwrap();
        assert!(codex.resume_native_id.is_none());
    }

    #[test]
    fn a_terminal_first_prompt_takes_the_form_its_adapter_names() {
        let (temp, db, _) = fresh();
        let registry = Registry::builtins()
            .with_fixture_installation("antigravity", "1.5.27")
            .with_fixture_installation("codex", "0.165.0");
        let prompt = "-x 拉取下 https://github.com/sakullla/shellune.git 的代码";
        let with_prompt = |tool: &str| LaunchRequest { initial_prompt: Some(prompt.into()), ..direct(tool) };
        // agy rejects a positional prompt (exit 2); it reads the first turn
        // only from its interactive-prompt flag, attached so a leading `-`
        // stays part of the prompt.
        let agy = plan(&db, &registry, temp.path(), with_prompt("antigravity")).unwrap();
        assert_eq!(agy.cli_args.last().map(String::as_str), Some(format!("--prompt-interactive={prompt}").as_str()));
        assert!(agy.cli_args.iter().all(|arg| arg != prompt), "no positional prompt");
        // CLIs that read a trailing positional prompt keep that form.
        let codex = plan(&db, &registry, temp.path(), with_prompt("codex")).unwrap();
        assert_eq!(codex.cli_args.last().map(String::as_str), Some(prompt));
    }

    #[test]
    fn direct_launch_has_no_directory_argument_and_uses_the_executable_directory() {
        let (temp, db, registry) = fresh();
        let home = temp.path().canonicalize().unwrap().display().to_string();
        for tool in ["zcode", "deepseek", "cursor"] {
            let plan = plan(&db, &registry, temp.path(), direct(tool)).unwrap();
            assert!(plan.cli_args.is_empty(), "{tool}");
            assert_eq!(plan.directory, PathBuf::from("fixture-cli"), "{tool}");
            assert!(plan.cli_args.iter().all(|arg| !arg.contains(&home)), "{tool}");
            assert_eq!(plan.terminal, TerminalId::Desktop, "{tool}");
            let mut session = direct(tool);
            session.session_id = Some("missing-session".into());
            let missing = plan_with_stage(&db, &registry, temp.path(), session).unwrap_err();
            assert_eq!(missing.stage, LaunchStage::ProjectDirectory, "{tool}");
            assert!(missing.message.contains("原工作目录"), "{tool}");
            let mut prompt = direct(tool);
            prompt.initial_prompt = Some("hello".into());
            assert!(plan_with_stage(&db, &registry, temp.path(), prompt).is_err(), "{tool}");
        }
    }

    #[test]
    fn selected_project_directory_follows_each_desktop_contract() {
        let (temp, db, registry) = fresh();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir(&workspace).unwrap();
        let project = crate::projects::add(
            &db,
            &registry,
            workspace.to_str().unwrap(),
            Some("demo"),
            Some("zcode"),
        )
        .unwrap();
        let canonical = workspace.canonicalize().unwrap();
        let request = |tool: &str| LaunchRequest {
            tool_id: tool.into(),
            project_id: Some(project.id.clone()),
            session_id: None,
            directory: None,
            initial_prompt: None,
            mode: LaunchMode::Normal,
            resume_latest: false, remote_intent: None, agent: None,
            session_options: None,
            interaction: None,
        };
        let zcode = plan(&db, &registry, temp.path(), request("zcode")).unwrap();
        assert_eq!(zcode.directory, canonical);
        assert_eq!(
            zcode.cli_args,
            vec![format!("--open-workspace={}", canonical.display())]
        );

        let deepseek = plan(&db, &registry, temp.path(), request("deepseek")).unwrap();
        assert!(deepseek.cli_args.is_empty());
        assert_eq!(deepseek.directory, PathBuf::from("fixture-cli"));
        assert_ne!(deepseek.directory, canonical);
        let project_text = canonical.display().to_string();
        assert!(deepseek.cli_args.iter().all(|arg| !arg.contains(&project_text)));

        let cursor = plan(&db, &registry, temp.path(), request("cursor")).unwrap();
        assert_eq!(cursor.directory, canonical);
        assert_eq!(cursor.cli_args, vec![canonical.display().to_string()]);
        assert_eq!(cursor.cli_args.len(), 1);
        assert!(!cursor.cli_args[0].starts_with('-'));
        assert!(!cursor.cli_args[0].to_ascii_lowercase().contains("agent"));
    }

    fn index_session(db: &Database, tool: &str, native_id: &str, cwd: &std::path::Path) -> String {
        let id = format!("hist-{tool}");
        let source_key = format!("source-{tool}");
        let cwd_text = cwd.to_str().unwrap().to_owned();
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO history_sessions (id, tool, source_key, source_path, source_fingerprint, native_id, title, cwd, model, started_at, updated_at, messages_json, usage_json, message_count, usage_count, partial, stale, favorite, project_id)
                 VALUES (?1, ?2, ?3, ?4, '', ?5, 'demo', ?6, NULL, 1, 1, '[]', '[]', 0, 0, 0, 0, 0, NULL)",
                rusqlite::params![id, tool, source_key, cwd_text, native_id, cwd_text],
            )
            .map(|_| ())
            .map_err(|error| error.to_string())
        })
        .unwrap();
        id
    }

    #[test]
    fn indexed_session_directory_follows_each_desktop_contract() {
        let (temp, db, registry) = fresh();
        let workspace = temp.path().join("session-workspace");
        std::fs::create_dir(&workspace).unwrap();
        let canonical = workspace.canonicalize().unwrap();
        let project_text = canonical.display().to_string();
        for tool in ["zcode", "deepseek", "cursor"] {
            let native_id = format!("native-{tool}");
            let row_id = index_session(&db, tool, &native_id, &workspace);
            let resumed = crate::history::resume_plan(
                &db,
                &registry,
                temp.path(),
                &row_id,
                LaunchMode::Normal,
            )
            .unwrap_or_else(|error| panic!("{tool}: {error}"));
            let via_native = plan(
                &db,
                &registry,
                temp.path(),
                LaunchRequest {
                    tool_id: tool.into(),
                    project_id: None,
                    session_id: Some(native_id.clone()),
                    directory: None,
                    initial_prompt: None,
                    mode: LaunchMode::Normal,
                    resume_latest: false, remote_intent: None, agent: None,
                    session_options: None,
                    interaction: None,
                },
            )
            .unwrap_or_else(|error| panic!("{tool}: {error}"));
            assert_eq!(resumed.cli_args, via_native.cli_args, "{tool}");
            assert_eq!(resumed.directory, via_native.directory, "{tool}");
            assert!(
                resumed.cli_args.iter().all(|arg| arg != &native_id),
                "{tool}"
            );
            let command = crate::history::copy_resume_command(
                &db,
                &registry,
                temp.path(),
                &row_id,
                LaunchMode::Normal,
            )
            .unwrap_or_else(|error| panic!("{tool}: {error}"));
            assert!(!command.contains(&native_id), "{tool}");
            assert!(crate::history::resume_plan(
                &db,
                &registry,
                temp.path(),
                &row_id,
                LaunchMode::Yolo,
            )
            .is_err(), "{tool}");
            match tool {
                "zcode" => {
                    assert_eq!(resumed.directory, canonical);
                    assert_eq!(
                        resumed.cli_args,
                        vec![format!("--open-workspace={}", canonical.display())]
                    );
                    assert!(command.contains("--open-workspace="));
                }
                "deepseek" => {
                    assert!(resumed.cli_args.is_empty());
                    assert_eq!(resumed.directory, PathBuf::from("fixture-cli"));
                    assert_ne!(resumed.directory, canonical);
                    assert!(resumed.cli_args.iter().all(|arg| !arg.contains(&project_text)));
                    assert!(!command.contains(&project_text));
                }
                "cursor" => {
                    assert_eq!(resumed.directory, canonical);
                    assert_eq!(resumed.cli_args, vec![canonical.display().to_string()]);
                    assert_eq!(resumed.cli_args.len(), 1);
                    assert!(!resumed.cli_args[0].starts_with('-'));
                    assert!(!resumed.cli_args[0].to_ascii_lowercase().contains("agent"));
                    assert!(!command.to_ascii_lowercase().contains("agent"));
                }
                _ => unreachable!(),
            }
        }
    }

    #[test]
    fn worktree_preference_intent_moves_only_a_git_plan_and_resume_keeps_the_directory() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        set_worktree_launch(&db, "worktree").unwrap();
        let registry = Registry::builtins().with_fixture_installation("codex", "0.165.0");
        let main = temp.path().join("shop");
        std::fs::create_dir_all(&main).unwrap();
        let git_bin = crate::process_environment::directories().into_iter().find_map(|directory| {
            let path = directory.join(if cfg!(windows) { "git.exe" } else { "git" });
            path.is_file().then_some(path)
        });
        let Some(git_bin) = git_bin else {
            eprintln!("git unavailable; skipping plan worktree test");
            return;
        };
        let git = |args: &[&str]| {
            std::process::Command::new(&git_bin).args(args).current_dir(&main)
                .env("GIT_TERMINAL_PROMPT", "0")
                .env("GIT_CONFIG_GLOBAL", if cfg!(windows) { "NUL" } else { "/dev/null" })
                .env("GIT_CONFIG_SYSTEM", if cfg!(windows) { "NUL" } else { "/dev/null" })
                .status().ok().filter(|status| status.success()).is_some()
        };
        if !git(&["init", "-q", "-b", "main"]) {
            eprintln!("git unavailable; skipping plan worktree test");
            return;
        }
        assert!(git(&["config", "user.email", "t@example.com"]));
        assert!(git(&["config", "user.name", "Test"]));
        assert!(git(&["commit", "-q", "--allow-empty", "-m", "root"]));
        std::fs::write(main.join("dirty.txt"), "keep").unwrap();
        let canonical = main.canonicalize().unwrap();
        let base = |resume_latest: bool| LaunchEnvelope {
            request: LaunchRequest {
                tool_id: "codex".into(),
                project_id: None,
                session_id: None,
                directory: Some(canonical.display().to_string()),
                initial_prompt: Some("feat: hello?\nmore".into()),
                mode: LaunchMode::Normal,
                resume_latest,
                remote_intent: None,
                agent: None,
                session_options: None,
                interaction: None,
            },
            worktree_intent: WorktreeIntent::Preference,
            task_text: None,
            worktree: WorktreeLaunchOptions::default(),
            acp_terminal_login: false,
            resume_native_id: None,
            fork_source: None,
            protocol: None,
            additional_directories: Vec::new(),
            system_prompt: None,
            mcp_servers: Vec::new(),
            acp_initial_settings: Vec::new(),
            initial_attachments: Vec::new(),
        };
        let isolated = plan_envelope(&db, &registry, temp.path(), base(false)).unwrap();
        assert_ne!(isolated.directory, canonical);
        assert!(isolated.directory.starts_with(canonical.parent().unwrap()));
        assert!(isolated.directory.file_name().unwrap().to_string_lossy().contains("feat-hello"));
        assert_eq!(std::fs::read(main.join("dirty.txt")).unwrap(), b"keep");
        let kept = plan_envelope(&db, &registry, temp.path(), LaunchEnvelope {
            worktree_intent: WorktreeIntent::Given,
            ..base(false)
        }).unwrap();
        assert_eq!(kept.directory, canonical);
        let resume_registry = Registry::builtins().with_fixture_installation("minimax_code", "0.6.8");
        let resumed = plan_envelope(&db, &resume_registry, temp.path(), LaunchEnvelope {
            request: LaunchRequest {
                tool_id: "minimax_code".into(),
                resume_latest: true,
                initial_prompt: None,
                ..base(false).request
            },
            worktree_intent: WorktreeIntent::Preference,
            task_text: Some("feat: hello?".into()),
            worktree: WorktreeLaunchOptions::default(),
            acp_terminal_login: false,
            resume_native_id: None,
            fork_source: None,
            protocol: None,
            additional_directories: Vec::new(),
            system_prompt: None,
            mcp_servers: Vec::new(),
            acp_initial_settings: Vec::new(),
            initial_attachments: Vec::new(),
        }).unwrap();
        assert_eq!(resumed.directory, canonical);
        assert!(resumed.cli_args.iter().any(|arg| arg == "--continue"));
        set_worktree_launch(&db, "direct").unwrap();
        let direct = plan_envelope(&db, &registry, temp.path(), base(false)).unwrap();
        assert_eq!(direct.directory, canonical);
        assert!(isolated.directory.is_dir());
        let parent = canonical.parent().unwrap();
        let siblings = || std::fs::read_dir(parent).unwrap().count();
        let before = siblings();
        set_custom_terminal(&db, std::env::current_exe().unwrap().display().to_string(), vec!["{script}".into()]).unwrap();
        set_worktree_launch(&db, "worktree").unwrap();
        let external = plan_envelope(&db, &registry, temp.path(), base(false)).unwrap();
        assert_eq!(external.terminal, TerminalId::Custom);
        assert_eq!(external.directory, canonical);
        assert_eq!(siblings(), before);
        assert!(isolated.directory.is_dir());
    }

    #[test]
    fn prepare_command_runs_only_after_a_created_worktree_and_failure_is_not_ready() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        set_worktree_launch(&db, "worktree").unwrap();
        let registry = Registry::builtins().with_fixture_installation("codex", "0.165.0");
        let main = temp.path().join("shop");
        std::fs::create_dir_all(&main).unwrap();
        let git_bin = crate::process_environment::directories().into_iter().find_map(|directory| {
            let path = directory.join(if cfg!(windows) { "git.exe" } else { "git" });
            path.is_file().then_some(path)
        });
        let Some(git_bin) = git_bin else {
            eprintln!("git unavailable; skipping prepare launch test");
            return;
        };
        let git = |cwd: &Path, args: &[&str]| {
            std::process::Command::new(&git_bin).arg("-C").arg(cwd).args(args)
                .env("GIT_TERMINAL_PROMPT", "0")
                .env("GIT_CONFIG_GLOBAL", if cfg!(windows) { "NUL" } else { "/dev/null" })
                .env("GIT_CONFIG_SYSTEM", if cfg!(windows) { "NUL" } else { "/dev/null" })
                .status().ok().filter(|status| status.success()).is_some()
        };
        if !git(&main, &["init", "-q", "-b", "main"]) {
            eprintln!("git unavailable; skipping prepare launch test");
            return;
        }
        assert!(git(&main, &["config", "user.email", "t@example.com"]));
        assert!(git(&main, &["config", "user.name", "Test"]));
        assert!(git(&main, &["commit", "-q", "--allow-empty", "-m", "root"]));
        std::fs::create_dir_all(main.join("node_modules")).unwrap();
        std::fs::write(main.join("node_modules/keep.json"), "{}\n").unwrap();
        std::fs::write(main.join(".env"), "SECRET=1\n").unwrap();
        std::fs::write(main.join("dirty.txt"), "keep").unwrap();
        let canonical = main.canonicalize().unwrap();
        let envelope = |intent: WorktreeIntent, resume: bool| LaunchEnvelope {
            request: LaunchRequest {
                tool_id: "codex".into(),
                project_id: None,
                session_id: None,
                directory: Some(canonical.display().to_string()),
                initial_prompt: Some("feat: hello?".into()),
                mode: LaunchMode::Normal,
                resume_latest: resume,
                remote_intent: None,
                agent: None,
                session_options: None,
                interaction: None,
            },
            worktree_intent: intent,
            task_text: Some("feat: hello?".into()),
            worktree: WorktreeLaunchOptions::default(),
            acp_terminal_login: false,
            resume_native_id: None,
            fork_source: None,
            protocol: None,
            additional_directories: Vec::new(),
            system_prompt: None,
            mcp_servers: Vec::new(),
            acp_initial_settings: Vec::new(),
            initial_attachments: Vec::new(),
        };
        let bare = plan_envelope(&db, &registry, temp.path(), envelope(WorktreeIntent::Preference, false)).unwrap();
        assert_ne!(bare.directory, canonical);
        assert!(!bare.directory.join("node_modules").exists());
        assert!(!bare.directory.join(".env").exists());
        assert_eq!(std::fs::read(main.join(".env")).unwrap(), b"SECRET=1\n");
        assert_eq!(std::fs::read(main.join("dirty.txt")).unwrap(), b"keep");
        let row = crate::git_worktree::recorded_worktrees(&db).unwrap().into_iter().find(|row| row.worktree_path == bare.directory.display().to_string()).unwrap();
        assert_eq!(row.environment, "unprepared");
        let fail = if cfg!(windows) { "echo nope>&2& exit /b 9" } else { "echo nope >&2; exit 9" };
        crate::git_worktree::write_prepare_command(&db, &canonical, fail).unwrap();
        let failed = plan_envelope(&db, &registry, temp.path(), envelope(WorktreeIntent::Preference, false)).unwrap_err();
        assert!(failed.message.contains("环境准备失败"), "{}", failed.message);
        assert!(failed.message.contains("nope"), "{}", failed.message);
        assert_eq!(failed.stage, LaunchStage::ProjectDirectory);
        let kept = crate::git_worktree::recorded_worktrees(&db).unwrap();
        assert!(kept.len() >= 2);
        assert!(kept.iter().any(|row| Path::new(&row.worktree_path).is_dir() && row.environment == "unprepared" && row.worktree_path != bare.directory.display().to_string()));
        assert_eq!(std::fs::read(main.join("dirty.txt")).unwrap(), b"keep");
        assert!(!main.join("ready.txt").exists());
        let marker = if cfg!(windows) { "echo ready> ready.txt" } else { "printf ready > ready.txt" };
        crate::git_worktree::write_prepare_command(&db, &canonical, marker).unwrap();
        let ready = plan_envelope(&db, &registry, temp.path(), envelope(WorktreeIntent::Preference, false)).unwrap();
        assert!(ready.directory.join("ready.txt").is_file());
        assert!(!main.join("ready.txt").exists());
        assert_eq!(
            crate::git_worktree::recorded_worktrees(&db).unwrap().iter().find(|row| row.worktree_path == ready.directory.display().to_string()).unwrap().environment,
            "prepared",
        );
        let before = std::fs::read_dir(canonical.parent().unwrap()).unwrap().count();
        let given = plan_envelope(&db, &registry, temp.path(), envelope(WorktreeIntent::Given, false)).unwrap();
        assert_eq!(given.directory, canonical);
        assert!(!main.join("ready.txt").exists());
        set_worktree_launch(&db, "direct").unwrap();
        let direct = plan_envelope(&db, &registry, temp.path(), envelope(WorktreeIntent::Preference, false)).unwrap();
        assert_eq!(direct.directory, canonical);
        assert!(!main.join("ready.txt").exists());
        set_worktree_launch(&db, "worktree").unwrap();
        let resume_registry = Registry::builtins().with_fixture_installation("minimax_code", "0.6.8");
        let resumed = plan_envelope(&db, &resume_registry, temp.path(), LaunchEnvelope {
            request: LaunchRequest {
                tool_id: "minimax_code".into(),
                resume_latest: true,
                initial_prompt: None,
                ..envelope(WorktreeIntent::Preference, false).request
            },
            worktree_intent: WorktreeIntent::Preference,
            task_text: Some("feat: hello?".into()),
            worktree: WorktreeLaunchOptions::default(),
            acp_terminal_login: false,
            resume_native_id: None,
            fork_source: None,
            protocol: None,
            additional_directories: Vec::new(),
            system_prompt: None,
            mcp_servers: Vec::new(),
            acp_initial_settings: Vec::new(),
            initial_attachments: Vec::new(),
        }).unwrap();
        assert_eq!(resumed.directory, canonical);
        assert!(resumed.cli_args.iter().any(|arg| arg == "--continue"));
        assert!(!main.join("ready.txt").exists());
        assert_eq!(std::fs::read_dir(canonical.parent().unwrap()).unwrap().count(), before);
        assert!(ready.directory.is_dir());
    }

    #[test]
    fn worktree_preference_stays_out_of_preferences_and_a_bad_value_is_kept() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        let registry = Registry::builtins().with_fixture_installation("codex", "0.165.0");
        let plain = temp.path().join("notes");
        std::fs::create_dir(&plain).unwrap();
        let canonical = plain.canonicalize().unwrap();
        let read_key = |key: &str| -> Option<String> {
            db.with_connection(|conn| {
                conn.query_row("SELECT value FROM app_settings WHERE key = ?1", [key], |row| row.get(0))
                    .optional()
                    .map_err(|error| error.to_string())
            })
            .unwrap()
        };
        let missing = settings(&db).unwrap();
        assert_eq!(missing.worktree_launch, Some(WorktreeLaunchMode::Direct));
        assert!(missing.worktree_launch_error.is_none());
        assert!(read_key("preferences").is_none());
        assert!(read_key("worktree_launch").is_none());
        set_worktree_launch(&db, "worktree").unwrap();
        assert!(read_key("preferences").is_none());
        assert_eq!(read_key("worktree_launch").as_deref(), Some("\"worktree\""));
        let envelope = LaunchEnvelope {
            request: LaunchRequest {
                tool_id: "codex".into(),
                project_id: None,
                session_id: None,
                directory: Some(canonical.display().to_string()),
                initial_prompt: Some("feat: hello?".into()),
                mode: LaunchMode::Normal,
                resume_latest: false,
                remote_intent: None,
                agent: None,
                session_options: None,
                interaction: None,
            },
            worktree_intent: WorktreeIntent::Preference,
            task_text: None,
            worktree: WorktreeLaunchOptions::default(),
            acp_terminal_login: false,
            resume_native_id: None,
            fork_source: None,
            protocol: None,
            additional_directories: Vec::new(),
            system_prompt: None,
            mcp_servers: Vec::new(),
            acp_initial_settings: Vec::new(),
            initial_attachments: Vec::new(),
        };
        let stayed = plan_envelope(&db, &registry, temp.path(), envelope.clone()).unwrap();
        assert_eq!(stayed.directory, canonical);
        assert!(!temp.path().join("notes-feat-hello").exists());
        let tables: i64 = db.with_connection(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'worktree_ledger'",
                [],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())
        }).unwrap();
        assert_eq!(tables, 0);
        let invalid = set_worktree_launch(&db, "nope").unwrap_err();
        assert!(invalid.contains("启动偏好无效"), "{invalid}");
        assert_eq!(read_key("worktree_launch").as_deref(), Some("\"worktree\""));
        db.with_connection(|conn| {
            conn.execute("UPDATE app_settings SET value = '\"sideways\"' WHERE key = 'worktree_launch'", [])
                .map(|_| ())
                .map_err(|error| error.to_string())
        }).unwrap();
        let broken = settings(&db).unwrap();
        assert!(broken.worktree_launch.is_none());
        assert_eq!(broken.worktree_launch_error.as_deref(), Some("启动偏好格式无法识别"));
        let kept_broken = plan_envelope(&db, &registry, temp.path(), envelope).unwrap();
        assert_eq!(kept_broken.directory, canonical);
        assert_eq!(read_key("worktree_launch").as_deref(), Some("\"sideways\""));
        assert!(!temp.path().join("notes-feat-hello").exists());
        db.with_connection(|conn| {
            conn.execute("UPDATE app_settings SET value = '\"worktree\"' WHERE key = 'worktree_launch'", [])
                .map(|_| ())
                .map_err(|error| error.to_string())
        }).unwrap();
        let saved = db.update_preferences(|prefs| prefs.theme = crate::domain::Theme::Dark).unwrap();
        assert_eq!(saved.theme, crate::domain::Theme::Dark);
        assert_eq!(read_key("worktree_launch").as_deref(), Some("\"worktree\""));
        assert!(read_key("preferences").unwrap().contains("dark"));
        set_worktree_launch(&db, "direct").unwrap();
        assert_eq!(read_key("worktree_launch").as_deref(), Some("\"direct\""));
        assert!(read_key("preferences").unwrap().contains("dark"));
    }

    #[test]
    fn the_launch_envelope_accepts_the_explicit_worktree_contract() {
        let explicit: LaunchEnvelope = serde_json::from_value(serde_json::json!({
            "toolId": "codex",
            "mode": "normal",
            "directory": "C:/w/shop",
            "worktreeIntent": "explicit",
            "taskText": "feat: hello",
            "worktree": {
                "base": {"kind": "reference", "reference": "origin/main"},
                "branch": "feat-hello",
                "operationId": "op-1"
            }
        }))
        .expect("explicit envelope");
        assert_eq!(explicit.worktree_intent, WorktreeIntent::Explicit);
        assert_eq!(explicit.task_text.as_deref(), Some("feat: hello"));
        assert_eq!(explicit.worktree.branch.as_deref(), Some("feat-hello"));
        assert_eq!(explicit.worktree.operation_id.as_deref(), Some("op-1"));
        assert_eq!(
            explicit.worktree.base,
            Some(crate::git_worktree::WorktreeBase::Reference { reference: "origin/main".into() })
        );

        // Existing callers keep their exact shape: nothing new is required.
        let legacy: LaunchEnvelope = serde_json::from_value(serde_json::json!({
            "toolId": "codex",
            "mode": "normal",
            "directory": "C:/w/shop"
        }))
        .expect("legacy envelope");
        assert_eq!(legacy.worktree_intent, WorktreeIntent::Given);
        assert!(legacy.worktree.base.is_none());
        assert!(legacy.worktree.operation_id.is_none());

        let retry: LaunchEnvelope = serde_json::from_value(serde_json::json!({
            "toolId": "codex",
            "mode": "normal",
            "worktreeIntent": "prepareRetry",
            "worktree": {"retryDirectory": "C:/w/shop-task"}
        }))
        .expect("retry envelope");
        assert_eq!(retry.worktree_intent, WorktreeIntent::PrepareRetry);
        assert_eq!(retry.worktree.retry_directory.as_deref(), Some("C:/w/shop-task"));
    }

    fn git_binary() -> Option<PathBuf> {
        crate::process_environment::directories().into_iter().find_map(|directory| {
            let path = directory.join(if cfg!(windows) { "git.exe" } else { "git" });
            path.is_file().then_some(path)
        })
    }

    fn git_run(cwd: &std::path::Path, args: &[&str]) -> bool {
        let Some(git_bin) = git_binary() else { return false };
        std::process::Command::new(git_bin)
            .arg("-C")
            .arg(cwd)
            .args(args)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_CONFIG_GLOBAL", if cfg!(windows) { "NUL" } else { "/dev/null" })
            .env("GIT_CONFIG_SYSTEM", if cfg!(windows) { "NUL" } else { "/dev/null" })
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }

    fn git_text(cwd: &std::path::Path, args: &[&str]) -> String {
        let Some(git_bin) = git_binary() else { return String::new() };
        std::process::Command::new(git_bin)
            .arg("-C")
            .arg(cwd)
            .args(args)
            .env("GIT_CONFIG_GLOBAL", if cfg!(windows) { "NUL" } else { "/dev/null" })
            .env("GIT_CONFIG_SYSTEM", if cfg!(windows) { "NUL" } else { "/dev/null" })
            .output()
            .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned())
            .unwrap_or_default()
    }

    fn shop_repository(temp: &std::path::Path) -> Option<PathBuf> {
        let main = temp.join("shop");
        std::fs::create_dir_all(&main).unwrap();
        if !git_run(&main, &["init", "-q", "-b", "main"]) {
            return None;
        }
        assert!(git_run(&main, &["config", "user.email", "t@example.com"]));
        assert!(git_run(&main, &["config", "user.name", "Test"]));
        std::fs::write(main.join("tracked.txt"), "root\n").unwrap();
        assert!(git_run(&main, &["add", "tracked.txt"]));
        assert!(git_run(&main, &["commit", "-q", "-m", "root"]));
        Some(main)
    }

    fn explicit_envelope(directory: &std::path::Path, options: WorktreeLaunchOptions) -> LaunchEnvelope {
        LaunchEnvelope {
            request: LaunchRequest {
                tool_id: "codex".into(),
                project_id: None,
                session_id: None,
                directory: Some(directory.display().to_string()),
                initial_prompt: Some("feat: hello?".into()),
                mode: LaunchMode::Normal,
                resume_latest: false,
                remote_intent: None,
                agent: None,
                session_options: None,
                interaction: None,
            },
            worktree_intent: WorktreeIntent::Explicit,
            task_text: Some("feat: hello?".into()),
            worktree: options,
            acp_terminal_login: false,
            resume_native_id: None,
            fork_source: None,
            protocol: None,
            additional_directories: Vec::new(),
            system_prompt: None,
            mcp_servers: Vec::new(),
            acp_initial_settings: Vec::new(),
            initial_attachments: Vec::new(),
        }
    }

    #[test]
    fn an_explicit_worktree_launch_uses_the_resolved_base_and_reports_the_preparing_stage() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        // The stored preference is direct: an explicit request must ignore it.
        set_worktree_launch(&db, "direct").unwrap();
        let registry = Registry::builtins().with_fixture_installation("codex", "0.165.0");
        let Some(main) = shop_repository(temp.path()) else {
            eprintln!("git unavailable; skipping explicit worktree plan test");
            return;
        };
        let bare = temp.path().join("origin.git");
        std::fs::create_dir_all(&bare).unwrap();
        assert!(git_run(&bare, &["init", "-q", "--bare", "-b", "main"]));
        assert!(git_run(&main, &["remote", "add", "origin", bare.to_str().unwrap()]));
        assert!(git_run(&main, &["push", "-q", "origin", "main"]));
        assert!(git_run(&main, &["fetch", "-q", "origin"]));
        assert!(git_run(&main, &["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]));
        assert!(git_run(&main, &["checkout", "-q", "-b", "feature/orders"]));
        std::fs::write(main.join("feature.txt"), "feature\n").unwrap();
        assert!(git_run(&main, &["add", "feature.txt"]));
        assert!(git_run(&main, &["commit", "-q", "-m", "feature"]));
        let canonical = main.canonicalize().unwrap();
        let trunk = git_text(&canonical, &["rev-parse", "origin/main"]);
        let head = git_text(&canonical, &["rev-parse", "HEAD"]);
        assert_ne!(trunk, head, "功能分支必须领先于主干");

        let preview = crate::git_worktree::base_preview(&canonical, None).unwrap();
        assert_eq!(preview.reference.as_deref(), Some("origin/main"));
        assert_eq!(preview.short_commit.as_deref(), Some(&trunk[..7]));

        let options = WorktreeLaunchOptions { operation_id: Some("op-1".into()), ..Default::default() };
        let mut stages = Vec::new();
        let plan = plan_envelope_with_progress(
            &db,
            &registry,
            temp.path(),
            explicit_envelope(&canonical, options),
            &mut |event| stages.push(event),
        )
        .unwrap();
        assert_ne!(plan.directory, canonical);
        assert_eq!(git_text(&plan.directory, &["rev-parse", "HEAD"]), trunk, "创建使用预览确认的主干提交");
        assert!(!plan.directory.join("feature.txt").exists());
        assert_eq!(git_text(&canonical, &["rev-parse", "HEAD"]), head, "主检出保持原分支与原提交");
        assert_eq!(stages.len(), 1, "{stages:?}");
        match &stages[0] {
            crate::git_worktree::WorktreeProgress::Preparing { directory, branch } => {
                assert_eq!(directory, &plan.directory);
                assert_eq!(branch, "feat-hello");
            }
            other => panic!("unexpected stage {other:?}"),
        }
        assert_eq!(crate::git_worktree::recorded_worktrees(&db).unwrap().len(), 1);
    }

    #[test]
    fn a_prepare_failure_keeps_the_created_directory_and_the_retry_reuses_it() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        let registry = Registry::builtins().with_fixture_installation("codex", "0.165.0");
        let Some(main) = shop_repository(temp.path()) else {
            eprintln!("git unavailable; skipping prepare retry plan test");
            return;
        };
        let canonical = main.canonicalize().unwrap();
        let fail = if cfg!(windows) { "echo nope>&2& exit /b 9" } else { "echo nope >&2; exit 9" };
        crate::git_worktree::write_prepare_command(&db, &canonical, fail).unwrap();
        let options = WorktreeLaunchOptions { operation_id: Some("op-2".into()), ..Default::default() };
        let mut stages = Vec::new();
        let failure = plan_envelope_with_progress(
            &db,
            &registry,
            temp.path(),
            explicit_envelope(&canonical, options),
            &mut |event| stages.push(event),
        )
        .unwrap_err();
        assert_eq!(failure.stage, LaunchStage::ProjectDirectory);
        assert!(failure.message.contains("环境准备失败"), "{}", failure.message);
        let created = stages
            .iter()
            .find_map(|stage| match stage {
                crate::git_worktree::WorktreeProgress::Preparing { directory, .. } => Some(directory.clone()),
                _ => None,
            })
            .expect("准备开始前必须报告真实目录");
        let (failed_directory, failed_error) = stages
            .iter()
            .find_map(|stage| match stage {
                crate::git_worktree::WorktreeProgress::PrepareFailed { directory, error, .. } => {
                    Some((directory.clone(), error.clone()))
                }
                _ => None,
            })
            .expect("准备失败必须报告事件");
        assert_eq!(failed_directory, created);
        assert!(failed_error.contains("nope"), "{failed_error}");
        assert!(created.is_dir(), "准备失败保留已创建的工作树");
        assert_eq!(crate::git_worktree::recorded_worktrees(&db).unwrap().len(), 1);

        let siblings = std::fs::read_dir(temp.path()).unwrap().count();
        let marker = if cfg!(windows) { "echo ready> ready.txt" } else { "printf ready > ready.txt" };
        crate::git_worktree::write_prepare_command(&db, &canonical, marker).unwrap();
        let retry = LaunchEnvelope {
            worktree_intent: WorktreeIntent::PrepareRetry,
            worktree: WorktreeLaunchOptions {
                operation_id: Some("op-2".into()),
                retry_directory: Some(created.display().to_string()),
                ..Default::default()
            },
            ..explicit_envelope(&canonical, WorktreeLaunchOptions::default())
        };
        let plan = plan_envelope_with_progress(&db, &registry, temp.path(), retry, &mut |_| {}).unwrap();
        assert_eq!(plan.directory, created, "重试沿用原目录");
        assert!(created.join("ready.txt").is_file());
        assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), siblings, "重试不新建目录");
        let rows = crate::git_worktree::recorded_worktrees(&db).unwrap();
        assert_eq!(rows.len(), 1, "重试不重复分配分支");
        assert_eq!(rows[0].environment, "prepared");
    }
}

#[cfg(test)]
#[path = "../../tests/launch/interaction.rs"]
mod interaction_tests;

#[cfg(test)]
#[path = "../../tests/launch/launch.rs"]
mod tests;

#[cfg(test)]
#[path = "../../tests/launch/remote.rs"]
mod remote_tests;

#[cfg(test)]
mod conversation_resume_tests {
    use super::*;

    fn envelope() -> LaunchEnvelope {
        LaunchEnvelope {
            request: LaunchRequest {
                tool_id: "open_code".into(),
                project_id: None,
                session_id: None,
                directory: None,
                initial_prompt: None,
                mode: LaunchMode::Normal,
                resume_latest: false,
                remote_intent: None,
                agent: None,
                session_options: None,
                interaction: None,
            },
            worktree_intent: WorktreeIntent::Given,
            task_text: None,
            worktree: WorktreeLaunchOptions::default(),
            acp_terminal_login: false,
            resume_native_id: None,
            fork_source: None,
            protocol: None,
            additional_directories: Vec::new(),
            system_prompt: None,
            mcp_servers: Vec::new(),
            acp_initial_settings: Vec::new(),
            initial_attachments: Vec::new(),
        }
    }

    #[test]
    fn a_native_resume_is_a_conversation_launch_only() {
        // Absent: nothing changes.
        let mut plain = envelope();
        assert_eq!(conversation_resume(&mut plain).unwrap(), None);
        assert_eq!(plain.request.interaction, None);

        // Present: an absent interaction becomes a conversation.
        let mut resumed = envelope();
        resumed.resume_native_id = Some(" native-7 ".into());
        assert_eq!(conversation_resume(&mut resumed).unwrap().as_deref(), Some("native-7"));
        assert_eq!(resumed.request.interaction, Some(InteractionMode::Acp));

        // It arrives on the IPC request beside the ordinary fields.
        let parsed: LaunchEnvelope = serde_json::from_value(serde_json::json!({
            "toolId": "open_code", "projectId": null, "sessionId": null, "mode": "normal",
            "interaction": "acp", "resumeNativeId": "native-8",
        }))
        .unwrap();
        assert_eq!(parsed.resume_native_id.as_deref(), Some("native-8"));

        for refuse in [
            |envelope: &mut LaunchEnvelope| envelope.request.interaction = Some(InteractionMode::Terminal),
            |envelope: &mut LaunchEnvelope| envelope.request.session_id = Some("cli-1".into()),
            |envelope: &mut LaunchEnvelope| envelope.request.resume_latest = true,
            |envelope: &mut LaunchEnvelope| envelope.worktree_intent = WorktreeIntent::Explicit,
            |envelope: &mut LaunchEnvelope| envelope.resume_native_id = Some("  ".into()),
            |envelope: &mut LaunchEnvelope| envelope.resume_native_id = Some("a
b".into()),
        ] {
            let mut request = envelope();
            request.resume_native_id = Some("native-9".into());
            refuse(&mut request);
            assert!(conversation_resume(&mut request).is_err());
        }
    }

    #[test]
    fn codex_and_claude_code_default_to_acp_v2_negotiation_via_adapter_metadata() {
        let registry = Registry::builtins();
        assert_eq!(
            registry.get("codex").unwrap().acp().default_protocol,
            crate::acp::ProtocolPreference::Auto
        );
        assert_eq!(
            registry.get("claude_code").unwrap().acp().default_protocol,
            crate::acp::ProtocolPreference::Auto
        );
        assert_eq!(
            registry.get("open_code").unwrap().acp().default_protocol,
            crate::acp::ProtocolPreference::V1Only
        );

        let target = crate::remote::RemoteTarget {
            id: "t1".into(),
            name: "host".into(),
            host: "example.invalid".into(),
            port: 22,
            user: "dev".into(),
            auth_method: "key".into(),
            identity_file: None,
            ssh_config: None,
            default_path: None,
            enabled: true,
            created_at: 0,
            updated_at: 0,
        };
        let remote_req = |tool_id: &str| LaunchRequest {
            tool_id: tool_id.into(),
            project_id: Some("remote:p1".into()),
            session_id: None,
            directory: None,
            initial_prompt: None,
            mode: LaunchMode::Normal,
            resume_latest: false,
            remote_intent: Some(RemoteLaunchIntent::New),
            agent: None,
            session_options: None,
            interaction: Some(InteractionMode::Acp),
        };
        let codex_remote = remote_acp_plan(registry.get("codex").unwrap(), &target, "/srv/work", &remote_req("codex")).unwrap();
        assert_eq!(codex_remote.protocol, crate::acp::ProtocolPreference::Auto);
        let claude_remote = remote_acp_plan(registry.get("claude_code").unwrap(), &target, "/srv/work", &remote_req("claude_code")).unwrap();
        assert_eq!(claude_remote.protocol, crate::acp::ProtocolPreference::Auto);
        let opencode_remote = remote_acp_plan(registry.get("open_code").unwrap(), &target, "/srv/work", &remote_req("open_code")).unwrap();
        assert_eq!(opencode_remote.protocol, crate::acp::ProtocolPreference::V1Only);

        // Local terminal launch on an Auto-default adapter must still succeed when protocol is omitted,
        // and refuse only an explicit Auto preference.
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        // The bridge runs the bound installation without a shell. Windows
        // refuses an extension-less entry as a script, so the fixture there is
        // the native image an install publishes.
        let local_registry = Registry::builtins().with_fixture_installation_at(
            "codex",
            "0.165.0",
            format!("fixture-cli/codex{}", std::env::consts::EXE_SUFFIX),
        );
        let work = temp.path().join("work");
        std::fs::create_dir(&work).unwrap();
        let mut terminal_env = envelope();
        terminal_env.request.tool_id = "codex".into();
        terminal_env.request.directory = Some(work.display().to_string());
        terminal_env.request.interaction = Some(InteractionMode::Terminal);
        let terminal_plan = plan_envelope(&db, &local_registry, temp.path(), terminal_env.clone()).unwrap();
        assert_eq!(terminal_plan.interaction, InteractionMode::Terminal);
        assert_eq!(terminal_plan.protocol, crate::acp::ProtocolPreference::V1Only);

        terminal_env.protocol = Some(crate::acp::ProtocolPreference::Auto);
        assert!(plan_envelope(&db, &local_registry, temp.path(), terminal_env).is_err());

        // Local ACP launch with omitted protocol uses adapter default_protocol,
        // while an explicit v1 override is respected.
        let acp_prefix = temp.path().join(".cliora").join("acp");
        let bin = if cfg!(windows) { acp_prefix } else { acp_prefix.join("bin") };
        std::fs::create_dir_all(&bin).unwrap();
        let bridge = bin.join(if cfg!(windows) { "codex-acp.exe" } else { "codex-acp" });
        std::fs::write(&bridge, "#!/bin/sh\n").unwrap();
        let mut acp_env = envelope();
        acp_env.request.tool_id = "codex".into();
        acp_env.request.directory = Some(work.display().to_string());
        acp_env.request.interaction = Some(InteractionMode::Acp);
        let default_acp = plan_envelope(&db, &local_registry, temp.path(), acp_env.clone()).unwrap();
        assert_eq!(default_acp.interaction, InteractionMode::Acp);
        assert_eq!(default_acp.protocol, crate::acp::ProtocolPreference::Auto);

        acp_env.protocol = Some(crate::acp::ProtocolPreference::V1Only);
        let explicit_v1 = plan_envelope(&db, &local_registry, temp.path(), acp_env).unwrap();
        assert_eq!(explicit_v1.protocol, crate::acp::ProtocolPreference::V1Only);
    }

    #[test]
    fn initial_settings_travel_only_with_a_conversation_and_are_checked_by_field() {
        use crate::acp::{AcpInitialSetting, InitialSettingSelector};
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        // OpenCode's ACP entry is the CLI itself, so a fixture installation plus a
        // temp-home binary plans a conversation without relying on host PATH.
        let opencode_bin = temp.path().join(".opencode").join("bin");
        std::fs::create_dir_all(&opencode_bin).unwrap();
        std::fs::write(
            opencode_bin.join(if cfg!(windows) { "opencode.exe" } else { "opencode" }),
            "#!/bin/sh\n",
        )
        .unwrap();
        let registry = Registry::builtins().with_fixture_installation("open_code", "1.18.33");
        let work = temp.path().join("work");
        std::fs::create_dir(&work).unwrap();
        let setting = |selector, config_id: Option<&str>, value: &str| AcpInitialSetting {
            selector,
            config_id: config_id.map(Into::into),
            value: value.into(),
        };

        // The IPC field is camelCase beside the other envelope fields; absent is empty.
        let parsed: LaunchEnvelope = serde_json::from_value(serde_json::json!({
            "toolId": "open_code", "projectId": null, "sessionId": null, "mode": "normal", "interaction": "acp",
            "acpInitialSettings": [
                { "selector": "model", "configId": "model", "value": "m2" },
                { "selector": "thought_level", "value": "high" },
            ],
        }))
        .unwrap();
        assert_eq!(parsed.acp_initial_settings.len(), 2);
        assert_eq!(parsed.acp_initial_settings[1].selector, InitialSettingSelector::ThoughtLevel);
        let plain: LaunchEnvelope = serde_json::from_value(serde_json::json!({
            "toolId": "open_code", "projectId": null, "sessionId": null, "mode": "normal",
        }))
        .unwrap();
        assert!(plain.acp_initial_settings.is_empty());

        let mut conversation = envelope();
        conversation.request.tool_id = "open_code".into();
        conversation.request.directory = Some(work.display().to_string());
        conversation.request.interaction = Some(InteractionMode::Acp);
        conversation.acp_initial_settings = vec![
            setting(InitialSettingSelector::Mode, None, " plan "),
            setting(InitialSettingSelector::Model, Some("model"), "m2"),
        ];
        let plan = plan_envelope(&db, &registry, temp.path(), conversation.clone()).unwrap();
        assert_eq!(plan.interaction, InteractionMode::Acp);
        let carried = &plan.session_environment.initial_settings;
        assert_eq!(carried.len(), 2);
        assert_eq!(carried[0].value, "plan", "values are trimmed");
        assert_eq!(carried[1].config_id.as_deref(), Some("model"));
        let start = crate::acp::AcpStart::from_plan(&plan, None).unwrap();
        assert_eq!(&start.session_environment.initial_settings, carried, "the host receives them");

        // A terminal launch refuses them by field instead of dropping them.
        let mut terminal = conversation.clone();
        terminal.request.interaction = Some(InteractionMode::Terminal);
        let error = plan_envelope(&db, &registry, temp.path(), terminal).unwrap_err();
        assert!(error.message.contains("acpInitialSettings"), "{}", error.message);

        // One value per selector, each a non-empty single line.
        for invalid in [
            vec![setting(InitialSettingSelector::Model, None, "a"), setting(InitialSettingSelector::Model, None, "b")],
            vec![setting(InitialSettingSelector::Mode, None, "  ")],
            vec![setting(InitialSettingSelector::Mode, None, "a\nb")],
            vec![setting(InitialSettingSelector::Model, Some("bad\u{7}"), "a")],
        ] {
            let mut request = conversation.clone();
            request.acp_initial_settings = invalid;
            let error = plan_envelope(&db, &registry, temp.path(), request).unwrap_err();
            assert!(error.message.contains("acpInitialSettings"), "{}", error.message);
        }
    }

    #[test]
    fn a_conversation_first_prompt_is_held_to_the_conversation_limit_not_the_argument_limit() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        let opencode_bin = temp.path().join(".opencode").join("bin");
        std::fs::create_dir_all(&opencode_bin).unwrap();
        std::fs::write(
            opencode_bin.join(if cfg!(windows) { "opencode.exe" } else { "opencode" }),
            "#!/bin/sh\n",
        )
        .unwrap();
        let registry = Registry::builtins().with_fixture_installation("open_code", "1.18.33");
        let work = temp.path().join("work");
        std::fs::create_dir(&work).unwrap();
        let long = "长".repeat(20_001);
        // A fork that sends an edited long prompt once it is resumed.
        let mut fork = envelope();
        fork.request.tool_id = "open_code".into();
        fork.request.directory = Some(work.display().to_string());
        fork.request.interaction = Some(InteractionMode::Acp);
        fork.request.initial_prompt = Some(long.clone());
        fork.resume_native_id = Some("forked-1".into());
        fork.worktree_intent = WorktreeIntent::Given;
        let plan = plan_envelope(&db, &registry, temp.path(), fork.clone()).unwrap();
        assert_eq!(plan.interaction, InteractionMode::Acp);
        assert_eq!(plan.initial_prompt.as_deref(), Some(long.as_str()), "the prompt travels whole");
        let at_limit = "x".repeat(crate::acp::MAX_PROMPT_CHARS);
        let mut largest = fork.clone();
        largest.request.initial_prompt = Some(at_limit.clone());
        assert_eq!(plan_envelope(&db, &registry, temp.path(), largest).unwrap().initial_prompt, Some(at_limit));
        let mut beyond = fork.clone();
        beyond.request.initial_prompt = Some("x".repeat(crate::acp::MAX_PROMPT_CHARS + 1));
        assert!(plan_envelope(&db, &registry, temp.path(), beyond).is_err(), "beyond the conversation limit");
        // A command-line argument keeps the argument limit.
        let mut terminal = fork;
        terminal.resume_native_id = None;
        terminal.request.interaction = Some(InteractionMode::Terminal);
        let error = plan_envelope(&db, &registry, temp.path(), terminal).unwrap_err();
        assert!(error.message.contains("提示词过长"), "{}", error.message);
    }

    #[test]
    fn history_resume_with_explicit_directory_ignores_stale_or_mismatched_project() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        let opencode_bin = temp.path().join(".opencode").join("bin");
        std::fs::create_dir_all(&opencode_bin).unwrap();
        std::fs::write(
            opencode_bin.join(if cfg!(windows) { "opencode.exe" } else { "opencode" }),
            "#!/bin/sh\n",
        )
        .unwrap();
        let registry = Registry::builtins().with_fixture_installation("open_code", "1.18.33");

        let stale_dir = temp.path().join("stale-project");
        let replacement_dir = temp.path().join("replacement-dir");
        std::fs::create_dir(&stale_dir).unwrap();
        std::fs::create_dir(&replacement_dir).unwrap();
        let project = crate::projects::add(
            &db,
            &registry,
            stale_dir.to_str().unwrap(),
            Some("stale"),
            Some("open_code"),
        )
        .unwrap();
        // Set a model override on the linked project and delete its directory to cover both failure modes.
        let _ = crate::projects::set_model_override(
            &db,
            &registry,
            &project.id,
            "open_code",
            Some("custom-model"),
        );
        std::fs::remove_dir_all(&stale_dir).unwrap();

        // Missing linked project directory + explicit replacement directory succeeds for ACP history resume.
        assert!(resolve_launch_project(
            &db,
            Some(&project.id),
            Some(replacement_dir.to_str().unwrap()),
            true,
        )
        .unwrap()
        .is_none());

        let mut req = envelope();
        req.request.tool_id = "open_code".into();
        req.request.project_id = Some(project.id.clone());
        req.request.directory = Some(replacement_dir.display().to_string());
        req.request.interaction = Some(InteractionMode::Acp);
        req.resume_native_id = Some("hist-native-1".into());
        req.worktree_intent = WorktreeIntent::Given;
        let plan = plan_envelope(&db, &registry, temp.path(), req).unwrap();
        assert_eq!(plan.interaction, InteractionMode::Acp);
        assert_eq!(
            std::fs::canonicalize(&plan.directory).unwrap(),
            std::fs::canonicalize(&replacement_dir).unwrap()
        );
        assert_eq!(plan.resume_native_id.as_deref(), Some("hist-native-1"));

        // Recreated directory matching the linked project still resolves the project, while a different existing dir ignores it.
        std::fs::create_dir(&stale_dir).unwrap();
        assert!(resolve_launch_project(
            &db,
            Some(&project.id),
            Some(stale_dir.to_str().unwrap()),
            true,
        )
        .unwrap()
        .is_some());
        assert!(resolve_launch_project(
            &db,
            Some(&project.id),
            Some(replacement_dir.to_str().unwrap()),
            true,
        )
        .unwrap()
        .is_none());

        // Normal non-resume launches still return the project (and keep project validation intact).
        assert!(resolve_launch_project(
            &db,
            Some(&project.id),
            Some(replacement_dir.to_str().unwrap()),
            false,
        )
        .unwrap()
        .is_some());
    }

    #[test]
    fn initial_attachments_propagate_for_acp_and_refuse_terminal_or_resume() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        let opencode_bin = temp.path().join(".opencode").join("bin");
        std::fs::create_dir_all(&opencode_bin).unwrap();
        std::fs::write(
            opencode_bin.join(if cfg!(windows) { "opencode.exe" } else { "opencode" }),
            "#!/bin/sh\n",
        )
        .unwrap();
        let registry = Registry::builtins().with_fixture_installation("open_code", "1.18.33");
        let work = temp.path().join("work");
        std::fs::create_dir(&work).unwrap();

        let parsed: LaunchEnvelope = serde_json::from_value(serde_json::json!({
            "toolId": "open_code",
            "projectId": null,
            "sessionId": null,
            "mode": "normal",
            "interaction": "acp",
            "initialAttachments": [
                { "type": "file", "path": "src/main.rs" }
            ],
        }))
        .unwrap();
        assert_eq!(parsed.initial_attachments.len(), 1);

        let mut req = envelope();
        req.request.tool_id = "open_code".into();
        req.request.directory = Some(work.display().to_string());
        req.request.interaction = Some(InteractionMode::Acp);
        req.initial_attachments = vec![crate::acp::AcpAttachment::File { path: "src/main.rs".into() }];
        let plan = plan_envelope(&db, &registry, temp.path(), req.clone()).unwrap();
        assert_eq!(plan.initial_attachments.len(), 1);

        // Terminal launches refuse initial_attachments instead of silently dropping them.
        let mut terminal = req.clone();
        terminal.request.interaction = Some(InteractionMode::Terminal);
        let err = plan_envelope(&db, &registry, temp.path(), terminal).unwrap_err();
        assert!(err.message.contains("initialAttachments"), "{}", err.message);

        // Resuming an existing native session also refuses initial_attachments.
        let mut resumed = req;
        resumed.resume_native_id = Some("native-1".into());
        let err = plan_envelope(&db, &registry, temp.path(), resumed).unwrap_err();
        assert!(err.message.contains("initialAttachments"), "{}", err.message);
    }

    #[test]
    fn adapter_declared_acp_launch_options_and_args_honor_adapter_capability() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        let work = temp.path().join("work");
        let extra = temp.path().join("extra");
        std::fs::create_dir(&work).unwrap();
        std::fs::create_dir(&extra).unwrap();

        // Install a fake `agy` binary in the adapter's search path.
        let agy_dir = temp.path().join(".local").join("bin");
        std::fs::create_dir_all(&agy_dir).unwrap();
        let agy_bin = agy_dir.join(format!("agy{}", std::env::consts::EXE_SUFFIX));
        std::fs::write(&agy_bin, "#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&agy_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let registry = Registry::builtins()
            .with_fixture_installation_at(
                "antigravity",
                "1.5.31",
                agy_bin.display().to_string(),
            )
            .with_fixture_installation("open_code", "1.18.33");

        let mut req = envelope();
        req.request.tool_id = "antigravity".into();
        req.request.directory = Some(work.display().to_string());
        req.request.interaction = Some(InteractionMode::Acp);
        req.request.agent = Some("reviewer".into());
        req.request.session_options = Some(std::collections::BTreeMap::from([
            ("sandbox".to_owned(), "workspace-write".to_owned()),
        ]));
        req.additional_directories = vec![extra.display().to_string()];

        let plan = plan_envelope(&db, &registry, temp.path(), req).unwrap();
        assert_eq!(plan.interaction, InteractionMode::Acp);
        let args = &plan.acp.as_ref().unwrap().args;
        assert!(args.contains(&"acp".to_owned()), "{args:?}");
        assert!(args.contains(&"--stdio".to_owned()), "{args:?}");
        assert!(args.contains(&"--agent".to_owned()) && args.contains(&"reviewer".to_owned()), "{args:?}");
        assert!(args.contains(&"--sandbox".to_owned()) && args.contains(&"workspace-write".to_owned()), "{args:?}");
        assert!(args.contains(&"--add-dir".to_owned()) && args.contains(&extra.display().to_string()), "{args:?}");

        // Adapters that do not declare `acp_accepts_agent` / `acp_accepts_session_options` still refuse them.
        let opencode_bin = temp.path().join(".opencode").join("bin");
        std::fs::create_dir_all(&opencode_bin).unwrap();
        std::fs::write(
            opencode_bin.join(if cfg!(windows) { "opencode.exe" } else { "opencode" }),
            "#!/bin/sh\n",
        )
        .unwrap();
        let mut refused = envelope();
        refused.request.tool_id = "open_code".into();
        refused.request.directory = Some(work.display().to_string());
        refused.request.interaction = Some(InteractionMode::Acp);
        refused.request.agent = Some("reviewer".into());
        assert!(plan_envelope(&db, &registry, temp.path(), refused).is_err());
    }

    #[test]
    fn additional_directories_are_validated_before_adapter_acp_launch_args() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        let work = temp.path().join("work");
        std::fs::create_dir(&work).unwrap();

        let agy_dir = temp.path().join(".local").join("bin");
        std::fs::create_dir_all(&agy_dir).unwrap();
        let agy_bin = agy_dir.join(format!("agy{}", std::env::consts::EXE_SUFFIX));
        std::fs::write(&agy_bin, "#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&agy_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let registry = Registry::builtins().with_fixture_installation_at(
            "antigravity",
            "1.5.31",
            agy_bin.display().to_string(),
        );

        let local_case = |dirs: Vec<String>| {
            let mut req = envelope();
            req.request.tool_id = "antigravity".into();
            req.request.directory = Some(work.display().to_string());
            req.request.interaction = Some(InteractionMode::Acp);
            req.additional_directories = dirs;
            plan_envelope(&db, &registry, temp.path(), req)
        };

        for bad in [
            vec!["".into()],
            vec!["   ".into()],
            vec!["relative/docs".into()],
            vec!["--dangerously-skip-permissions".into()],
            vec!["-x".into()],
            vec![format!("{}\n--evil", work.display())],
            vec![format!("{}\0tail", work.display())],
        ] {
            let err = local_case(bad.clone()).unwrap_err();
            assert!(
                err.message.contains("additionalDirectories"),
                "expected additionalDirectories error for {bad:?}, got {}",
                err.message
            );
        }

        let too_many: Vec<String> = (0..=MAX_ADDITIONAL_DIRECTORIES)
            .map(|i| temp.path().join(format!("extra-{i}")).display().to_string())
            .collect();
        let err = local_case(too_many).unwrap_err();
        assert!(err.message.contains("最多"), "{}", err.message);

        // Remote ACP enforces POSIX absolute paths, control chars, flags, and count cap too.
        let target = crate::remote::RemoteTarget {
            id: "t-dirs".into(),
            name: "host".into(),
            host: "example.invalid".into(),
            port: 22,
            user: "dev".into(),
            auth_method: "key".into(),
            identity_file: None,
            ssh_config: None,
            default_path: None,
            enabled: true,
            created_at: 0,
            updated_at: 0,
        };
        let remote_req = LaunchRequest {
            tool_id: "antigravity".into(),
            project_id: Some("remote:p1".into()),
            session_id: None,
            directory: None,
            initial_prompt: None,
            mode: LaunchMode::Normal,
            resume_latest: false,
            remote_intent: Some(RemoteLaunchIntent::New),
            agent: None,
            session_options: None,
            interaction: Some(InteractionMode::Acp),
        };
        let agy = registry.get("antigravity").unwrap();
        for bad in [
            vec!["".into()],
            vec!["docs".into()],
            vec!["C:\\work".into()],
            vec!["--add-dir".into()],
            vec!["/srv/a\nb".into()],
        ] {
            let err = remote_acp_plan_with_dirs(agy, &target, "/srv/work", &remote_req, &bad)
                .unwrap_err();
            assert!(
                err.message.contains("additionalDirectories"),
                "expected remote additionalDirectories error for {bad:?}, got {}",
                err.message
            );
        }
        let remote_too_many: Vec<String> = (0..=MAX_ADDITIONAL_DIRECTORIES)
            .map(|i| format!("/srv/extra-{i}"))
            .collect();
        assert!(
            remote_acp_plan_with_dirs(agy, &target, "/srv/work", &remote_req, &remote_too_many)
                .is_err()
        );
        // Valid POSIX remote additional directories pass validation and are trimmed.
        assert_eq!(
            validate_acp_additional_directories(&[" /srv/shared ".into()], true).unwrap(),
            vec!["/srv/shared".to_owned()]
        );
        let mut opencode_remote = remote_req;
        opencode_remote.tool_id = "open_code".into();
        let ok = remote_acp_plan_with_dirs(
            registry.get("open_code").unwrap(),
            &target,
            "/srv/work",
            &opencode_remote,
            &[" /srv/shared ".into()],
        )
        .unwrap();
        assert_eq!(ok.interaction, InteractionMode::Acp);
    }

    #[test]
    fn remote_acp_conversation_reattach_and_resume_reject_initial_attachments() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        db.update_preferences(|prefs| prefs.remote_ssh_enabled = true)
            .unwrap();
        let target = crate::remote::save_target(
            &db,
            crate::remote::RemoteTarget {
                id: "t-att".into(),
                name: "host".into(),
                host: "example.invalid".into(),
                port: 22,
                user: "dev".into(),
                auth_method: "key".into(),
                identity_file: None,
                ssh_config: None,
                default_path: None,
                enabled: true,
                created_at: 0,
                updated_at: 0,
            },
        )
        .unwrap();
        let project = crate::remote::save_project(
            &db,
            crate::remote::RemoteProject {
                id: "p-att".into(),
                target_id: target.id.clone(),
                name: "repo".into(),
                path: "/srv/repo".into(),
                preferred_tool: None,
                updated_at: 0,
            },
        )
        .unwrap();
        let registry = Registry::builtins();
        let attachment = crate::acp::AcpAttachment::File {
            path: "src/main.rs".into(),
        };

        let make_remote_env = |intent: Option<RemoteLaunchIntent>| {
            let mut req = envelope();
            req.request.tool_id = "open_code".into();
            req.request.project_id = Some(format!("remote:{}", project.id));
            req.request.directory = Some("/srv/repo".into());
            req.request.interaction = Some(InteractionMode::Acp);
            req.request.remote_intent = intent;
            req.initial_attachments = vec![attachment.clone()];
            req
        };

        // Brand-new remote ACP launch preserves initial_attachments.
        let fresh = plan_envelope(&db, &registry, temp.path(), make_remote_env(Some(RemoteLaunchIntent::New)))
            .unwrap();
        assert_eq!(fresh.interaction, InteractionMode::Acp);
        assert_eq!(fresh.initial_attachments.len(), 1);

        // Remote ACP Conversation resume, Reattach, and Resume all refuse initial_attachments
        // instead of silently dropping them or bypassing remote resume guards.
        for intent in [
            RemoteLaunchIntent::Conversation {
                native_id: "native-1".into(),
            },
            RemoteLaunchIntent::Reattach {
                remote_session_id: "rs-1".into(),
            },
            RemoteLaunchIntent::Resume {
                remote_session_id: "rs-1".into(),
            },
        ] {
            let err = plan_envelope(&db, &registry, temp.path(), make_remote_env(Some(intent.clone())))
                .unwrap_err();
            assert!(
                err.message.contains("initialAttachments"),
                "expected initialAttachments rejection for {intent:?}, got {}",
                err.message
            );
        }
    }

    #[test]
    fn record_and_remember_remote_session_persist_actual_directory_for_custom_and_subdir_launches() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        db.update_preferences(|prefs| prefs.remote_ssh_enabled = true)
            .unwrap();

        let bare_target = crate::remote::save_target(
            &db,
            crate::remote::RemoteTarget {
                id: "t-bare".into(),
                name: "Bare".into(),
                host: "10.0.0.40".into(),
                port: 22,
                user: "dev".into(),
                auth_method: "key".into(),
                identity_file: None,
                ssh_config: None,
                default_path: Some("/opt".into()),
                enabled: true,
                created_at: 0,
                updated_at: 0,
            },
        )
        .unwrap();
        let proj_target = crate::remote::save_target(
            &db,
            crate::remote::RemoteTarget {
                id: "t-proj".into(),
                name: "Proj".into(),
                host: "10.0.0.41".into(),
                port: 22,
                user: "dev".into(),
                auth_method: "key".into(),
                identity_file: None,
                ssh_config: None,
                default_path: Some("/srv".into()),
                enabled: true,
                created_at: 0,
                updated_at: 0,
            },
        )
        .unwrap();
        let disabled_target = crate::remote::save_target(
            &db,
            crate::remote::RemoteTarget {
                id: "t-off".into(),
                name: "Off".into(),
                host: "10.0.0.42".into(),
                port: 22,
                user: "dev".into(),
                auth_method: "key".into(),
                identity_file: None,
                ssh_config: None,
                default_path: None,
                enabled: false,
                created_at: 0,
                updated_at: 0,
            },
        )
        .unwrap();
        let saved_proj = crate::remote::save_project(
            &db,
            crate::remote::RemoteProject {
                id: "rp-root".into(),
                target_id: proj_target.id.clone(),
                name: "RootRepo".into(),
                path: "/srv/app".into(),
                preferred_tool: None,
                updated_at: 0,
            },
        )
        .unwrap();

        let registry = Registry::builtins();

        // 1. Bare target custom-directory Terminal launch (`remote:t-bare:dir`):
        //    plan_envelope -> record_remote_session -> remember_remote_session -> list_remote_sessions.
        let mut custom_env = envelope();
        custom_env.request.tool_id = "codex".into();
        custom_env.request.project_id =
            Some(format!("remote:{}{}", bare_target.id, REMOTE_TARGET_DIR_SUFFIX));
        custom_env.request.directory = Some("/opt/custom-term".into());
        custom_env.request.interaction = Some(InteractionMode::Terminal);
        custom_env.request.remote_intent = Some(RemoteLaunchIntent::New);

        let custom_plan = plan_envelope(&db, &registry, temp.path(), custom_env).unwrap();
        assert_eq!(custom_plan.directory, Path::new("/opt/custom-term"));
        let custom_sid = custom_plan
            .remote_session_id
            .as_deref()
            .expect("remote_session_id");
        let custom_pid = custom_plan.project_id.as_deref().expect("project_id");

        record_remote_session(
            &db,
            custom_pid,
            "codex",
            custom_plan.mode,
            custom_sid,
            Some(custom_plan.directory.as_path()),
            custom_plan.resume_native_id.as_deref(),
        )
        .expect("record custom remote dir session");
        remember_remote_session(&db, custom_pid, "codex", custom_plan.mode, custom_sid)
            .expect("remember custom remote dir session preserves directory");

        // 2. Saved project subdirectory override (`remote:rp-root` + `/srv/app/services/billing`):
        //    record_remote_session persists `/srv/app/services/billing` (not `/srv/app`),
        //    and remember_remote_session preserves it.
        let mut sub_env = envelope();
        sub_env.request.tool_id = "claude_code".into();
        sub_env.request.project_id = Some(format!("remote:{}", saved_proj.id));
        sub_env.request.directory = Some("/srv/app/services/billing".into());
        sub_env.request.interaction = Some(InteractionMode::Terminal);
        sub_env.request.remote_intent = Some(RemoteLaunchIntent::New);

        let sub_plan = plan_envelope(&db, &registry, temp.path(), sub_env).unwrap();
        assert_eq!(sub_plan.directory, Path::new("/srv/app/services/billing"));
        let sub_sid = sub_plan
            .remote_session_id
            .as_deref()
            .expect("sub remote_session_id");
        let sub_pid = sub_plan.project_id.as_deref().expect("sub project_id");

        record_remote_session(
            &db,
            sub_pid,
            "claude_code",
            sub_plan.mode,
            sub_sid,
            Some(sub_plan.directory.as_path()),
            sub_plan.resume_native_id.as_deref(),
        )
        .expect("record saved project subdir session");
        remember_remote_session(&db, sub_pid, "claude_code", sub_plan.mode, sub_sid)
            .expect("remember saved project subdir session preserves subdir");

        // Verify list_remote_sessions exposes both entries with exact launched directories.
        let listed = list_remote_sessions(&db).expect("list_remote_sessions");
        let custom_row = listed
            .iter()
            .find(|row| row.remote_session_id == custom_sid)
            .expect("custom dir session listed");
        assert_eq!(custom_row.target_id, bare_target.id);
        assert_eq!(
            custom_row.project_id,
            format!("{}{}", bare_target.id, REMOTE_TARGET_DIR_SUFFIX)
        );
        assert_eq!(custom_row.directory, "/opt/custom-term");

        let sub_row = listed
            .iter()
            .find(|row| row.remote_session_id == sub_sid)
            .expect("subdir session listed");
        assert_eq!(sub_row.target_id, proj_target.id);
        assert_eq!(sub_row.project_id, saved_proj.id);
        assert_eq!(sub_row.directory, "/srv/app/services/billing");

        // 3. Disabled target and unknown non-`:dir` project keys are rejected cleanly.
        let disabled_err = record_remote_session(
            &db,
            &format!("remote:{}{}", disabled_target.id, REMOTE_TARGET_DIR_SUFFIX),
            "codex",
            LaunchMode::Normal,
            "cliora-off-1",
            Some(Path::new("/opt/off")),
            None,
        )
        .expect_err("disabled target must be rejected");
        assert!(disabled_err.contains("不可用"), "got: {disabled_err}");

        let missing_err = record_remote_session(
            &db,
            "remote:missing-project",
            "codex",
            LaunchMode::Normal,
            "cliora-miss-1",
            Some(Path::new("/opt/miss")),
            None,
        )
        .expect_err("unknown project key must fail");
        assert!(missing_err.contains("远程项目不存在"), "got: {missing_err}");

        // Cleanup via forget_remote_session removes the ad-hoc session row.
        forget_remote_session(&db, &bare_target.id, custom_sid).unwrap();
        let after_forget = list_remote_sessions(&db).unwrap();
        assert!(after_forget
            .iter()
            .all(|row| row.remote_session_id != custom_sid));
    }
}
