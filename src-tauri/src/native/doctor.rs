//! Read-only cross-CLI environment diagnostics (Doctor) and fast first-run
//! installation scanner. Never writes native CLI files and never adopts or
//! copies read-only native login credentials.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use url::Url;

use crate::accounts::{self, AccountState};
use crate::adapters::{CliAdapter, LaunchForm, Registry};
use crate::database::Database;
use crate::native::adapter::{self as native_adapter, Scope};
use crate::native::{apply, format, transaction};
use crate::resources::mcp::{self, McpTargetRequest, McpTransport};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DoctorSeverity {
    Ok,
    Info,
    Warning,
    Error,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DoctorCategory {
    Environment,
    Installation,
    Configuration,
    Acp,
    Account,
    Mcp,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DoctorFixAction {
    /// Action kind for frontend dispatch:
    /// `open_install` | `open_config` | `open_recovery` | `open_accounts`
    /// | `open_acp_bridge` | `open_mcp` | `copy_command` | `open_url`
    pub kind: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

impl DoctorFixAction {
    fn open(kind: &str, label: &str, tool_id: Option<&str>) -> Self {
        Self {
            kind: kind.to_owned(),
            label: label.to_owned(),
            tool_id: tool_id.map(str::to_owned),
            command: None,
            url: None,
        }
    }

    fn copy_command(label: &str, command: String, tool_id: Option<&str>) -> Self {
        Self {
            kind: "copy_command".to_owned(),
            label: label.to_owned(),
            tool_id: tool_id.map(str::to_owned),
            command: Some(command),
            url: None,
        }
    }

    fn open_url(label: &str, url: &str, tool_id: Option<&str>) -> Self {
        Self {
            kind: "open_url".to_owned(),
            label: label.to_owned(),
            tool_id: tool_id.map(str::to_owned),
            command: None,
            url: Some(url.to_owned()),
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorCheckItem {
    pub id: String,
    pub category: DoctorCategory,
    pub severity: DoctorSeverity,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    pub title: String,
    pub detail: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub actions: Vec<DoctorFixAction>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorSummary {
    pub total: usize,
    pub ok: usize,
    pub info: usize,
    pub warnings: usize,
    pub errors: usize,
}

/// One native file of a CLI by role and path. Files that hold credentials are never listed.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DoctorNativeFile {
    pub role: String,
    pub path: String,
}

/// What the check of one CLI read in the account context it really uses.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DoctorToolFiles {
    pub tool_id: String,
    pub native_files: Vec<DoctorNativeFile>,
    /// `unknown` when the account context could not be entered: nothing was compared then.
    pub applied_file_state: apply::AppliedFileState,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorReport {
    pub checked_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_tool_id: Option<String>,
    pub summary: DoctorSummary,
    pub items: Vec<DoctorCheckItem>,
    /// Absent for a CLI whose installation could not be probed.
    pub tool_files: Vec<DoctorToolFiles>,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ToolCapabilityTags {
    pub acp: bool,
    pub accounts: bool,
    pub official_quota: bool,
    pub mcp: bool,
    pub skills: bool,
    pub memory: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledToolScanItem {
    pub tool_id: String,
    pub name: String,
    pub installed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub executable_path: Option<String>,
    pub launch_form: LaunchForm,
    pub managed: bool,
    pub capabilities: ToolCapabilityTags,
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn load_installation_choices(db: &Database) -> BTreeMap<String, PathBuf> {
    db.with_read_connection(|conn| {
        let mut stmt = conn
            .prepare("SELECT tool, path FROM installation_choices")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, PathBuf::from(row.get::<_, String>(1)?)))
            })
            .map_err(|e| e.to_string())?;
        let mut out = BTreeMap::new();
        for (tool, path) in rows.flatten() {
            out.insert(tool, path);
        }
        Ok(out)
    })
    .unwrap_or_default()
}

fn pending_transaction_count(db: &Database) -> usize {
    db.with_read_connection(|conn| {
        conn.query_row(
            "SELECT COUNT(*) FROM native_transactions WHERE status IN ('prepared', 'applying', 'recovery_needed')",
            [],
            |row| row.get::<_, i64>(0),
        )
        .optional()
        .map_err(|e| e.to_string())
        .map(|value| value.unwrap_or(0).max(0) as usize)
    })
    .unwrap_or(0)
}

fn has_windows_exec_extension(name: &str) -> bool {
    Path::new(name)
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            ext.eq_ignore_ascii_case("exe")
                || ext.eq_ignore_ascii_case("cmd")
                || ext.eq_ignore_ascii_case("bat")
                || ext.eq_ignore_ascii_case("com")
        })
}

fn resolve_command_in_dirs_for_platform(
    command: &str,
    dirs: &[PathBuf],
    windows: bool,
) -> Option<PathBuf> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return None;
    }
    let direct = Path::new(trimmed);
    if direct.components().count() > 1 || direct.is_absolute() {
        return direct.is_file().then(|| direct.to_path_buf());
    }
    let suffixes: &[&str] = if windows {
        if has_windows_exec_extension(trimmed) {
            &[""]
        } else {
            &[".exe", ".cmd", ".bat", ".com"]
        }
    } else {
        &[""]
    };
    for dir in dirs {
        for suffix in suffixes {
            let candidate = dir.join(format!("{trimmed}{suffix}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn resolve_command_in_dirs(command: &str, dirs: &[PathBuf]) -> Option<PathBuf> {
    resolve_command_in_dirs_for_platform(command, dirs, cfg!(windows))
}

fn sanitize_proxy_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let parsed = Url::parse(trimmed).map_err(|_| "代理地址不是合法 URL".to_owned())?;
    if !matches!(
        parsed.scheme(),
        "http" | "https" | "socks5" | "socks5h" | "socks4"
    ) || parsed.host_str().is_none()
    {
        return Err("代理协议不受支持或缺少主机名".to_owned());
    }
    let mut clean = parsed;
    if !clean.username().is_empty() || clean.password().is_some() {
        let _ = clean.set_username("");
        let _ = clean.set_password(None);
    }
    Ok(clean.to_string())
}

fn check_environment_with_env(
    dirs: &[PathBuf],
    env_lookup: &dyn Fn(&str) -> Option<String>,
) -> Vec<DoctorCheckItem> {
    let mut items = Vec::new();

    // 1. PATH sanity
    if dirs.is_empty() {
        items.push(DoctorCheckItem {
            id: "env:path".into(),
            category: DoctorCategory::Environment,
            severity: DoctorSeverity::Error,
            tool_id: None,
            tool_name: None,
            title: "PATH 环境变量为空".into(),
            detail: "未解析到有效的可执行文件搜索目录，CLI 与依赖命令可能无法定位。".into(),
            actions: Vec::new(),
        });
    } else {
        let missing_dirs = dirs.iter().filter(|dir| !dir.is_dir()).count();
        let detail = if missing_dirs > 0 {
            format!(
                "已解析 {} 个 PATH 目录（其中 {} 个目录当前不存在）。",
                dirs.len(),
                missing_dirs
            )
        } else {
            format!("已解析 {} 个有效 PATH 目录。", dirs.len())
        };
        items.push(DoctorCheckItem {
            id: "env:path".into(),
            category: DoctorCategory::Environment,
            severity: DoctorSeverity::Ok,
            tool_id: None,
            tool_name: None,
            title: "Shell PATH 搜索路径".into(),
            detail,
            actions: Vec::new(),
        });
    }

    // 2. Core toolchain binaries
    let toolchain = [
        ("git", "Git", true),
        ("node", "Node.js", true),
        ("npm", "npm", true),
        ("ssh", "OpenSSH", false),
        ("bun", "Bun", false),
    ];
    let mut found = Vec::new();
    let mut downloads: Vec<DoctorFixAction> = Vec::new();
    let mut missing_important = Vec::new();
    let mut missing_optional = Vec::new();
    for (bin, label, important) in toolchain {
        if resolve_command_in_dirs(bin, dirs).is_some() {
            found.push(label);
        } else if important {
            missing_important.push(label);
            // npm comes with Node.js, so both lead to one page.
            let (name, url) = if bin == "git" {
                ("Git 官网", "https://git-scm.com")
            } else {
                ("Node.js 官网", "https://nodejs.org")
            };
            let link = DoctorFixAction::open_url(name, url, None);
            if !downloads.contains(&link) {
                downloads.push(link);
            }
        } else {
            missing_optional.push(label);
        }
    }
    let (severity, detail) = if !missing_important.is_empty() {
        (
            DoctorSeverity::Warning,
            format!(
                "可用：{}；未在 PATH 中找到：{}。",
                if found.is_empty() {
                    "无".into()
                } else {
                    found.join("、")
                },
                missing_important.join("、")
            ),
        )
    } else if !missing_optional.is_empty() {
        (
            DoctorSeverity::Ok,
            format!(
                "基础工具链完整（{}）；可选工具未安装：{}。",
                found.join("、"),
                missing_optional.join("、")
            ),
        )
    } else {
        (
            DoctorSeverity::Ok,
            format!("基础工具链全部就绪（{}）。", found.join("、")),
        )
    };
    items.push(DoctorCheckItem {
        id: "env:toolchain".into(),
        category: DoctorCategory::Environment,
        severity,
        tool_id: None,
        tool_name: None,
        title: "基础工具链（Node / npm / Git / SSH / Bun）".into(),
        detail,
        actions: downloads,
    });

    // 3. Proxy variables check (never reveal proxy credentials)
    let proxy_vars = [
        ("HTTPS_PROXY", "https_proxy"),
        ("HTTP_PROXY", "http_proxy"),
        ("ALL_PROXY", "all_proxy"),
    ];
    let mut valid_proxies = Vec::new();
    let mut invalid_proxies = Vec::new();
    for (upper, lower) in proxy_vars {
        let value = env_lookup(upper)
            .filter(|v| !v.trim().is_empty())
            .or_else(|| env_lookup(lower).filter(|v| !v.trim().is_empty()));
        if let Some(raw) = value {
            match sanitize_proxy_url(&raw) {
                Ok(clean) => valid_proxies.push(format!("{upper}={clean}")),
                Err(reason) => invalid_proxies.push(format!("{upper}（{reason}）")),
            }
        }
    }
    let no_proxy = env_lookup("NO_PROXY")
        .filter(|v| !v.trim().is_empty())
        .or_else(|| env_lookup("no_proxy").filter(|v| !v.trim().is_empty()))
        .unwrap_or_default();

    if !invalid_proxies.is_empty() {
        items.push(DoctorCheckItem {
            id: "env:proxy".into(),
            category: DoctorCategory::Environment,
            severity: DoctorSeverity::Warning,
            tool_id: None,
            tool_name: None,
            title: "代理环境变量格式异常".into(),
            detail: format!(
                "检测到无法解析的代理配置：{}，可能导致供应商测速、Skill 拉取或 MCP 连接失败。",
                invalid_proxies.join("；")
            ),
            actions: Vec::new(),
        });
    } else if !valid_proxies.is_empty() {
        let lower_no_proxy = no_proxy.to_ascii_lowercase();
        let covers_localhost = lower_no_proxy
            .split(',')
            .map(str::trim)
            .any(|part| matches!(part, "localhost" | "127.0.0.1" | "::1" | "*"));
        if !covers_localhost {
            items.push(DoctorCheckItem {
                id: "env:proxy".into(),
                category: DoctorCategory::Environment,
                severity: DoctorSeverity::Warning,
                tool_id: None,
                tool_name: None,
                title: "代理已启用但 NO_PROXY 未排除本地回环".into(),
                detail: format!(
                    "已检测到代理（{}），但 NO_PROXY 未包含 localhost/127.0.0.1，可能干扰本地模型或本地 HTTP MCP 探测。",
                    valid_proxies.join("，")
                ),
                actions: Vec::new(),
            });
        } else {
            items.push(DoctorCheckItem {
                id: "env:proxy".into(),
                category: DoctorCategory::Environment,
                severity: DoctorSeverity::Ok,
                tool_id: None,
                tool_name: None,
                title: "网络代理配置正常".into(),
                detail: format!(
                    "已配置代理（{}），且 NO_PROXY 已排除本地回环地址。",
                    valid_proxies.join("，")
                ),
                actions: Vec::new(),
            });
        }
    }

    items
}

/// A slow CLI must not block unrelated checks. The caller participates, so a
/// single-tool report uses no extra thread. Publish results in registry order.
fn probe_in_order<T: Sync, R: Send + Sync>(
    targets: &[T],
    probe: impl Fn(&T) -> R + Sync,
) -> Vec<R> {
    if targets.len() <= 1 {
        return targets.iter().map(probe).collect();
    }
    let next = AtomicUsize::new(0);
    let results: Vec<_> = targets.iter().map(|_| OnceLock::new()).collect();
    let run = || loop {
        let index = next.fetch_add(1, Ordering::Relaxed);
        let Some(item) = targets.get(index) else { break };
        results[index].get_or_init(|| probe(item));
    };
    std::thread::scope(|scope| {
        for _ in 1..targets.len().min(4) {
            scope.spawn(run);
        }
        run();
    });
    results.into_iter().map(|slot| slot.into_inner().expect("probe completed")).collect()
}

struct ToolCheckContext<'a> {
    db: &'a Database,
    registry: &'a Registry,
    home: &'a Path,
    project: Option<&'a Path>,
    path_dirs: &'a [PathBuf],
    all_accounts: &'a [accounts::AuthAccount],
}

fn check_tool(
    ctx: &ToolCheckContext<'_>,
    adapter: &'static dyn CliAdapter,
    custom_path: Option<&Path>,
) -> (Vec<DoctorCheckItem>, Option<DoctorToolFiles>) {
    let db = ctx.db;
    let registry = ctx.registry;
    let home = ctx.home;
    let project = ctx.project;
    let path_dirs = ctx.path_dirs;
    let all_accounts = ctx.all_accounts;
    let mut items = Vec::new();
    let tool_id = adapter.id();
    let tool_name = adapter.name();
    let scope = if project.is_some() {
        Scope::Project
    } else {
        Scope::Global
    };

    // The files of the account this CLI is bound to, as on the tools page. The guard ends with this
    // CLI. Without that context only the installation is probed: the default directory belongs to
    // someone else, and comparing it would report a change nobody made.
    let (_context, context_error) =
        match accounts::selection::enter_bound(db, home, tool_id, scope, project) {
            Ok(context) => (Some(context), None),
            Err(error) => (None, Some(error)),
        };
    let context_id = accounts::selection::current(tool_id).map(|context| context.id);
    let bound_context = context_id.clone();

    // --- 1. Installation & version compatibility ---
    let probe = if context_error.is_some() {
        native_adapter::probe_registered_summary_cached
    } else {
        native_adapter::probe_registered_cached
    }(registry, tool_id, custom_path, home, project, scope, false);
    let mut probe = match probe {
        Ok(probe) => probe,
        Err(error) => {
            items.push(DoctorCheckItem {
                id: format!("install:{tool_id}"),
                category: DoctorCategory::Installation,
                severity: DoctorSeverity::Error,
                tool_id: Some(tool_id.into()),
                tool_name: Some(tool_name.into()),
                title: format!("{tool_name} 安装状态探测失败"),
                detail: error,
                actions: vec![DoctorFixAction::open("open_install", "打开安装面板", Some(tool_id))],
            });
            return (items, None);
        }
    };
    if context_error.is_some() {
        probe.native_files.clear();
    }

    let selected = probe
        .installations
        .iter()
        .find(|item| item.status == "available");

    match selected {
        None => {
            let mut actions = vec![DoctorFixAction::open("open_install", "安装 / 定位 CLI", Some(tool_id))];
            if let Some(cmd) = probe.install_command.clone() {
                actions.push(DoctorFixAction::copy_command("复制安装命令", cmd, Some(tool_id)));
            } else if !probe.install_url.is_empty() {
                actions.push(DoctorFixAction::open_url("查看安装文档", probe.install_url, Some(tool_id)));
            }
            let detail = probe
                .installations
                .first()
                .and_then(|item| item.detail.clone())
                .unwrap_or_else(|| format!("未在 PATH 或默认安装目录找到可运行的 {tool_name}。"));
            items.push(DoctorCheckItem {
                id: format!("install:{tool_id}"),
                category: DoctorCategory::Installation,
                severity: DoctorSeverity::Error,
                tool_id: Some(tool_id.into()),
                tool_name: Some(tool_name.into()),
                title: format!("{tool_name} 未安装或无法运行"),
                detail,
                actions,
            });
        }
        Some(installed) => {
            let mut exec_warning: Option<String> = None;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if let Ok(meta) = std::fs::metadata(&installed.path) {
                    if meta.is_file() && (meta.permissions().mode() & 0o111) == 0 {
                        exec_warning = Some(format!(
                            "二进制文件缺少可执行权限（chmod +x）：{}",
                            installed.path
                        ));
                    }
                }
            }
            if let Some(reason) = exec_warning {
                items.push(DoctorCheckItem {
                    id: format!("install:{tool_id}"),
                    category: DoctorCategory::Installation,
                    severity: DoctorSeverity::Error,
                    tool_id: Some(tool_id.into()),
                    tool_name: Some(tool_name.into()),
                    title: format!("{tool_name} 缺少可执行权限"),
                    detail: reason,
                    actions: vec![DoctorFixAction::open("open_install", "检查安装路径", Some(tool_id))],
                });
            } else if probe.native_writes.state == "unsupported" {
                let mut actions = vec![DoctorFixAction::open("open_install", "查看升级建议", Some(tool_id))];
                if let Some(cmd) = probe.upgrade_command.clone() {
                    actions.push(DoctorFixAction::copy_command("复制升级命令", cmd, Some(tool_id)));
                }
                items.push(DoctorCheckItem {
                    id: format!("install:{tool_id}"),
                    category: DoctorCategory::Installation,
                    severity: DoctorSeverity::Warning,
                    tool_id: Some(tool_id.into()),
                    tool_name: Some(tool_name.into()),
                    title: format!(
                        "{tool_name} 版本不兼容原生配置写入（{}）",
                        installed.version.as_deref().unwrap_or("未知版本")
                    ),
                    detail: probe.native_writes.reason.to_owned(),
                    actions,
                });
            } else {
                items.push(DoctorCheckItem {
                    id: format!("install:{tool_id}"),
                    category: DoctorCategory::Installation,
                    severity: DoctorSeverity::Ok,
                    tool_id: Some(tool_id.into()),
                    tool_name: Some(tool_name.into()),
                    title: format!(
                        "{tool_name} 已安装（{}）",
                        installed.version.as_deref().unwrap_or("版本已识别")
                    ),
                    detail: format!("路径：{}", installed.path),
                    actions: Vec::new(),
                });
            }
        }
    }

    for dep in &probe.dependencies {
        if dep.status != "found" {
            let mut actions = Vec::new();
            if !dep.help_url.is_empty() {
                actions.push(DoctorFixAction::open_url("查看依赖说明", dep.help_url, Some(tool_id)));
            }
            items.push(DoctorCheckItem {
                id: format!("dep:{tool_id}:{}", dep.name),
                category: DoctorCategory::Installation,
                severity: DoctorSeverity::Warning,
                tool_id: Some(tool_id.into()),
                tool_name: Some(tool_name.into()),
                title: format!("{tool_name} 运行依赖 {} 异常（{}）", dep.name, dep.status),
                detail: dep.detail.to_owned(),
                actions,
            });
        }
    }

    // --- 2. Native configuration syntax, conflicts, permissions (strictly read-only) ---
    let binding = apply::scope_key(scope, project)
        .ok()
        .and_then(|key| apply::get_registered_binding(db, tool_id, &key).ok().flatten());
    let file_state = if context_error.is_some() {
        apply::AppliedFileState::Unknown
    } else {
        apply::applied_file_state(adapter, binding.as_ref(), &probe.native_files)
    };
    if let Some(error) = &context_error {
        let mut actions = vec![DoctorFixAction::open("open_config", "打开配置页", Some(tool_id))];
        if adapter.descriptor().management.accounts {
            actions.push(DoctorFixAction::open("open_accounts", "打开账号管理", Some(tool_id)));
        }
        items.push(DoctorCheckItem {
            id: format!("config-context:{tool_id}"),
            category: DoctorCategory::Configuration,
            severity: DoctorSeverity::Error,
            tool_id: Some(tool_id.into()),
            tool_name: Some(tool_name.into()),
            title: format!("{tool_name} 无法确认正在使用的配置目录"),
            detail: format!("{error}。没有检查配置文件，也没有用默认目录代替。"),
            actions,
        });
    }
    if file_state == apply::AppliedFileState::Changed {
        items.push(DoctorCheckItem {
            id: format!("config-conflict:{tool_id}"),
            category: DoctorCategory::Configuration,
            severity: DoctorSeverity::Warning,
            tool_id: Some(tool_id.into()),
            tool_name: Some(tool_name.into()),
            title: format!("{tool_name} 原生配置存在外部改动冲突"),
            detail: "磁盘上的原生配置文件与栖点上次应用的配置不一致，请在配置页比较差异后手动确认，未自动覆盖。".into(),
            actions: vec![DoctorFixAction::open("open_config", "打开配置对比", Some(tool_id))],
        });
    }

    let mut syntax_errors = Vec::new();
    let mut permission_warnings = Vec::new();
    for file in &probe.native_files {
        if file.sensitive {
            continue;
        }
        let path = Path::new(&file.path);
        if path.exists() {
            let kind = match file.format {
                "toml" => Some(format::FileKind::Toml),
                "json" => Some(format::FileKind::Json),
                "jsonc" => Some(format::FileKind::Jsonc),
                "yaml" => Some(format::FileKind::Yaml),
                _ => None,
            };
            if let Some(kind) = kind {
                match transaction::read_native(path).and_then(|text| {
                    format::parse(kind, text.trim_start_matches('\u{feff}'))
                }) {
                    Ok(_) => {}
                    Err(error) => {
                        syntax_errors.push(format!("{}：{}", file.path, error));
                    }
                }
            }
            if let Ok(meta) = std::fs::metadata(path) {
                if meta.permissions().readonly() {
                    permission_warnings.push(format!("只读文件：{}", file.path));
                }
            }
        } else if let Some(parent) = path.parent() {
            if parent.exists() {
                if let Ok(meta) = std::fs::metadata(parent) {
                    if meta.permissions().readonly() {
                        permission_warnings.push(format!("配置目录只读：{}", parent.display()));
                    }
                }
            }
        }
    }
    if !syntax_errors.is_empty() {
        items.push(DoctorCheckItem {
            id: format!("config-syntax:{tool_id}"),
            category: DoctorCategory::Configuration,
            severity: DoctorSeverity::Error,
            tool_id: Some(tool_id.into()),
            tool_name: Some(tool_name.into()),
            title: format!("{tool_name} 原生配置文件语法无效"),
            detail: syntax_errors.join("；"),
            actions: vec![DoctorFixAction::open("open_config", "检查原生配置", Some(tool_id))],
        });
    } else if !permission_warnings.is_empty() {
        items.push(DoctorCheckItem {
            id: format!("config-perm:{tool_id}"),
            category: DoctorCategory::Configuration,
            severity: DoctorSeverity::Warning,
            tool_id: Some(tool_id.into()),
            tool_name: Some(tool_name.into()),
            title: format!("{tool_name} 原生配置目录或文件权限受限"),
            detail: permission_warnings.join("；"),
            actions: vec![DoctorFixAction::open("open_config", "打开配置页", Some(tool_id))],
        });
    } else if file_state != apply::AppliedFileState::Changed && !probe.native_files.is_empty() {
        items.push(DoctorCheckItem {
            id: format!("config-ok:{tool_id}"),
            category: DoctorCategory::Configuration,
            severity: DoctorSeverity::Ok,
            tool_id: Some(tool_id.into()),
            tool_name: Some(tool_name.into()),
            title: format!("{tool_name} 原生配置状态正常"),
            detail: "已检查非敏感原生文件语法与冲突状态，无异常。".into(),
            actions: Vec::new(),
        });
    }

    // --- 3. ACP bridge & dependency checks ---
    let acp_cap = adapter.acp();
    if acp_cap.state != "unsupported" {
        if let Some(entry) = acp_cap.entry {
            let search_dirs = adapter.acp_search_directories(home);
            let acp_probe = entry.probe_local(home, &search_dirs);
            match acp_probe.status {
                "installed" => {
                    items.push(DoctorCheckItem {
                        id: format!("acp:{tool_id}"),
                        category: DoctorCategory::Acp,
                        severity: DoctorSeverity::Ok,
                        tool_id: Some(tool_id.into()),
                        tool_name: Some(tool_name.into()),
                        title: format!("{tool_name} ACP 对话入口就绪"),
                        detail: format!(
                            "可执行程序：{}{}。",
                            acp_probe.executable,
                            acp_probe
                                .version
                                .as_deref()
                                .map(|v| format!("（v{v}）"))
                                .unwrap_or_default()
                        ),
                        actions: Vec::new(),
                    });
                }
                "obsolete" => {
                    let mut actions = vec![DoctorFixAction::open(
                        "open_acp_bridge",
                        "迁移 ACP 桥接包",
                        Some(tool_id),
                    )];
                    if let Some(cmd) = entry.dependency.and_then(|d| d.migrate_command(false)) {
                        actions.push(DoctorFixAction::copy_command(
                            "复制迁移命令",
                            cmd,
                            Some(tool_id),
                        ));
                    }
                    items.push(DoctorCheckItem {
                        id: format!("acp:{tool_id}"),
                        category: DoctorCategory::Acp,
                        severity: DoctorSeverity::Warning,
                        tool_id: Some(tool_id.into()),
                        tool_name: Some(tool_name.into()),
                        title: format!("{tool_name} 检测到已停用的旧版 ACP 桥接包"),
                        detail: acp_probe
                            .detail
                            .unwrap_or_else(|| "建议迁移至当前 ACP 桥接包。".into()),
                        actions,
                    });
                }
                "missing" | "manual" => {
                    let mut actions = vec![DoctorFixAction::open(
                        "open_acp_bridge",
                        "安装 ACP 桥接依赖",
                        Some(tool_id),
                    )];
                    if let Some(cmd) = entry.dependency.and_then(|d| d.install_command(false)) {
                        actions.push(DoctorFixAction::copy_command(
                            "复制安装命令",
                            cmd,
                            Some(tool_id),
                        ));
                    } else if let Some(url) =
                        entry.dependency.map(|d| d.help_url).filter(|u| !u.is_empty())
                    {
                        actions.push(DoctorFixAction::open_url("查看安装说明", url, Some(tool_id)));
                    }
                    items.push(DoctorCheckItem {
                        id: format!("acp:{tool_id}"),
                        category: DoctorCategory::Acp,
                        severity: DoctorSeverity::Warning,
                        tool_id: Some(tool_id.into()),
                        tool_name: Some(tool_name.into()),
                        title: format!("{tool_name} 缺少 ACP 桥接或入口命令（{}）", entry.executable),
                        detail: acp_probe.detail.unwrap_or_else(|| {
                            format!("未找到 {}，ACP 对话将不可用（仍可使用终端模式）。", entry.executable)
                        }),
                        actions,
                    });
                }
                _ => {}
            }
        }
    }

    // --- 4. Managed accounts & read-only native login observation ---
    let tool_accounts: Vec<&accounts::AuthAccount> = all_accounts
        .iter()
        .filter(|account| account.tool_id == tool_id)
        .collect();
    let expired_accounts: Vec<&str> = tool_accounts
        .iter()
        .filter(|account| matches!(account.state, AccountState::Expired | AccountState::Error))
        .map(|account| account.label.as_str())
        .collect();
    // A signed-out account only matters to the configuration in use. The context in force names it: an
    // account is found by the contexts it holds, never by comparing the id of a context with its own.
    let signed_out = tool_accounts.iter().find(|account| {
        account.state == AccountState::SignedOut
            && bound_context.as_deref().is_some_and(|id| {
                account.context.iter().chain(&account.retired_contexts).any(|context| context.id == id)
            })
    });
    if !expired_accounts.is_empty() || signed_out.is_some() {
        let mut detail = String::new();
        if !expired_accounts.is_empty() {
            detail.push_str(&format!("以下受管账号已过期或状态异常：{}。", expired_accounts.join("、")));
        }
        if let Some(account) = signed_out {
            detail.push_str(&format!("当前配置使用的受管账号已退出登录：{}。", account.label));
        }
        items.push(DoctorCheckItem {
            id: format!("account-managed:{tool_id}"),
            category: DoctorCategory::Account,
            severity: DoctorSeverity::Warning,
            tool_id: Some(tool_id.into()),
            tool_name: Some(tool_name.into()),
            title: format!("{tool_name} 受管账号需要重新登录"),
            detail,
            actions: vec![DoctorFixAction::open("open_accounts", "打开账号管理", Some(tool_id))],
        });
    } else if !tool_accounts.is_empty() {
        let signed_in = tool_accounts
            .iter()
            .filter(|account| account.state == AccountState::SignedIn)
            .count();
        items.push(DoctorCheckItem {
            id: format!("account-managed:{tool_id}"),
            category: DoctorCategory::Account,
            severity: DoctorSeverity::Ok,
            tool_id: Some(tool_id.into()),
            tool_name: Some(tool_name.into()),
            title: format!("{tool_name} 受管账号正常"),
            detail: format!(
                "共 {} 个受管账号（其中 {} 个已登录）。",
                tool_accounts.len(),
                signed_in
            ),
            actions: Vec::new(),
        });
    }

    // Read-only native login observation (never adopts or copies credentials).
    let descriptor = adapter.descriptor();
    if descriptor.login.is_some() || descriptor.management.accounts {
        // The CLI's own login lives in its default directory, whatever account is bound.
        let snapshot = {
            let _default = accounts::selection::enter(None);
            accounts::discovery::discover(db, home, tool_id)
        };
        if let Ok(snapshot) = snapshot {
            let native_expired = snapshot
                .logins
                .iter()
                .filter(|login| matches!(login.state, AccountState::Expired | AccountState::Error))
                .count();
            let native_signed_in = snapshot
                .logins
                .iter()
                .filter(|login| login.state == AccountState::SignedIn)
                .count();
            if native_expired > 0 {
                items.push(DoctorCheckItem {
                    id: format!("account-native:{tool_id}"),
                    category: DoctorCategory::Account,
                    severity: DoctorSeverity::Warning,
                    tool_id: Some(tool_id.into()),
                    tool_name: Some(tool_name.into()),
                    title: format!("{tool_name} 原生登录态异常（只读观察）"),
                    detail: format!(
                        "检测到 {} 个已过期或异常的原生登录态（未自动采纳凭据）。",
                        native_expired
                    ),
                    actions: vec![DoctorFixAction::open("open_accounts", "前往账号/登录", Some(tool_id))],
                });
            } else if native_signed_in > 0 && tool_accounts.is_empty() {
                items.push(DoctorCheckItem {
                    id: format!("account-native:{tool_id}"),
                    category: DoctorCategory::Account,
                    severity: DoctorSeverity::Info,
                    tool_id: Some(tool_id.into()),
                    tool_name: Some(tool_name.into()),
                    title: format!("{tool_name} 检测到原生登录（只读观察）"),
                    detail: format!(
                        "检测到 {} 个原生登录态；栖点保持只读展示，不会自动采纳或复制原生凭据。",
                        native_signed_in
                    ),
                    actions: Vec::new(),
                });
            }
        }
    }

    // --- 5. Enabled stdio MCP executable existence ---
    if descriptor.management.mcp {
        let mcp_request = McpTargetRequest {
            context_id,
            tool_id: tool_id.to_owned(),
            scope,
            project_path: project.map(|p| p.display().to_string()),
            enabled: true,
            baseline_hash: None,
            allow_replace: false,
            preview_token: None,
        };
        if let Ok(store) = mcp::list_native(db, registry, home, &mcp_request) {
            let mut missing_bins = Vec::new();
            let mut checked_stdio = 0usize;
            for entry in &store.entries {
                if !entry.enabled {
                    continue;
                }
                if entry.transport == McpTransport::Stdio {
                    checked_stdio += 1;
                    if resolve_command_in_dirs(&entry.command, path_dirs).is_none() {
                        missing_bins.push(format!("{}（命令：{}）", entry.name, entry.command));
                    }
                }
            }
            if !missing_bins.is_empty() {
                items.push(DoctorCheckItem {
                    id: format!("mcp-bin:{tool_id}"),
                    category: DoctorCategory::Mcp,
                    severity: DoctorSeverity::Warning,
                    tool_id: Some(tool_id.into()),
                    tool_name: Some(tool_name.into()),
                    title: format!("{tool_name} 已启用的 stdio MCP 可执行命令缺失"),
                    detail: format!(
                        "以下已启用 stdio MCP 未找到对应可执行程序：{}。",
                        missing_bins.join("、")
                    ),
                    actions: vec![DoctorFixAction::open("open_mcp", "检查 MCP 配置", Some(tool_id))],
                });
            } else if !store.issues.is_empty() {
                items.push(DoctorCheckItem {
                    id: format!("mcp-source:{tool_id}"),
                    category: DoctorCategory::Mcp,
                    severity: DoctorSeverity::Warning,
                    tool_id: Some(tool_id.into()),
                    tool_name: Some(tool_name.into()),
                    title: format!("{tool_name} MCP 配置文件存在解析告警"),
                    detail: store
                        .issues
                        .iter()
                        .map(|issue| format!("{}：{}", issue.source, issue.message))
                        .collect::<Vec<_>>()
                        .join("；"),
                    actions: vec![DoctorFixAction::open("open_mcp", "检查 MCP 配置", Some(tool_id))],
                });
            } else if checked_stdio > 0 {
                items.push(DoctorCheckItem {
                    id: format!("mcp-ok:{tool_id}"),
                    category: DoctorCategory::Mcp,
                    severity: DoctorSeverity::Ok,
                    tool_id: Some(tool_id.into()),
                    tool_name: Some(tool_name.into()),
                    title: format!("{tool_name} stdio MCP 可执行程序完整"),
                    detail: format!("已检查 {} 个启用的 stdio MCP，命令均可定位。", checked_stdio),
                    actions: Vec::new(),
                });
            }
        }
    }

    let files = DoctorToolFiles {
        tool_id: tool_id.into(),
        native_files: probe
            .native_files
            .iter()
            .filter(|file| !file.sensitive)
            .map(|file| DoctorNativeFile { role: file.role.into(), path: file.path.clone() })
            .collect(),
        applied_file_state: file_state,
    };
    (items, Some(files))
}

/// Runs read-only cross-CLI or single-CLI environment diagnostics.
/// Never writes native files or adopts native credentials.
pub fn run_doctor(
    db: &Database,
    registry: &Registry,
    home: &Path,
    tool_id: Option<&str>,
    project: Option<&Path>,
) -> Result<DoctorReport, String> {
    let path_dirs = crate::process_environment::directories();
    run_doctor_with_env(db, registry, home, tool_id, project, &path_dirs, &|key| {
        std::env::var(key).ok()
    })
}

pub(crate) fn run_doctor_with_env(
    db: &Database,
    registry: &Registry,
    home: &Path,
    tool_id: Option<&str>,
    project: Option<&Path>,
    path_dirs: &[PathBuf],
    env_lookup: &dyn Fn(&str) -> Option<String>,
) -> Result<DoctorReport, String> {
    let mut items = Vec::new();

    // Global environment & pending transaction checks
    items.extend(check_environment_with_env(path_dirs, env_lookup));

    let pending_tx = pending_transaction_count(db);
    if pending_tx > 0 {
        items.push(DoctorCheckItem {
            id: "config:pending-transactions".into(),
            category: DoctorCategory::Configuration,
            severity: DoctorSeverity::Error,
            tool_id: None,
            tool_name: None,
            title: format!("存在 {pending_tx} 条未完成的原生写入事务"),
            detail: "上次原生配置写入可能异常中断，请前往写入恢复页面完成恢复或回滚。".into(),
            actions: vec![DoctorFixAction::open("open_recovery", "前往写入恢复", None)],
        });
    }

    let target_ids: Vec<String> = match tool_id {
        Some(id) => {
            if registry.get(id).is_none() {
                return Err("指定的 CLI 适配器未注册".into());
            }
            vec![id.to_owned()]
        }
        None => {
            let prefs = db.preferences().map_err(|e| e.to_string())?;
            prefs
                .managed_tool_ids()
                .into_iter()
                .filter(|id| registry.get(id).is_some())
                .collect()
        }
    };

    let choices = load_installation_choices(db);
    let all_accounts = accounts::list_read_only(db).unwrap_or_default();

    let ctx = ToolCheckContext {
        db,
        registry,
        home,
        project,
        path_dirs,
        all_accounts: &all_accounts,
    };

    let reports = probe_in_order(&target_ids, |id| {
        let Some(adapter) = registry.get(id) else {
            return (Vec::new(), None);
        };
        let custom_path = choices.get(id).map(PathBuf::as_path);
        check_tool(&ctx, adapter, custom_path)
    });
    let mut tool_files = Vec::new();
    for (found, files) in reports {
        items.extend(found);
        tool_files.extend(files);
    }

    let mut summary = DoctorSummary {
        total: items.len(),
        ok: 0,
        info: 0,
        warnings: 0,
        errors: 0,
    };
    for item in &items {
        match item.severity {
            DoctorSeverity::Ok => summary.ok += 1,
            DoctorSeverity::Info => summary.info += 1,
            DoctorSeverity::Warning => summary.warnings += 1,
            DoctorSeverity::Error => summary.errors += 1,
        }
    }

    Ok(DoctorReport {
        checked_at: now_secs(),
        scope_tool_id: tool_id.map(str::to_owned),
        summary,
        items,
        tool_files,
    })
}

fn capability_tags_for(adapter: &dyn CliAdapter) -> ToolCapabilityTags {
    let descriptor = adapter.descriptor();
    ToolCapabilityTags {
        acp: descriptor.acp.state != "unsupported" && descriptor.acp.entry.is_some(),
        accounts: descriptor.login.is_some() || descriptor.management.accounts,
        official_quota: crate::adapters::official::get(adapter.id()).is_ok(),
        mcp: descriptor.management.mcp,
        skills: descriptor.management.skills,
        memory: descriptor.management.memory.is_some(),
    }
}

/// Fast non-intrusive scan of all registered CLI adapters for first-run
/// onboarding and Managed Tools settings. Uses `has_installation_fast` first so
/// uninstalled CLIs never spawn subprocesses; optionally runs bounded concurrent
/// version probes only on tools detected as present. Never reads or adopts
/// native login credentials.
pub fn scan_installed_tools_fast(
    db: &Database,
    registry: &Registry,
    home: &Path,
    probe_versions: bool,
) -> Result<Vec<InstalledToolScanItem>, String> {
    let preferences = db.preferences().map_err(|e| e.to_string())?;
    let managed: HashSet<String> = preferences.managed_tool_ids().into_iter().collect();
    let choices = load_installation_choices(db);

    let adapters: Vec<&'static dyn CliAdapter> = registry.iter().collect();
    let mut items: Vec<InstalledToolScanItem> = adapters
        .iter()
        .map(|adapter| {
            let id = adapter.id();
            let custom_path = choices.get(id).map(PathBuf::as_path);
            let installed = {
                #[cfg(test)]
                {
                    registry.fixture_installations.contains_key(id)
                        || native_adapter::has_installation_fast(registry, id, custom_path, home)
                }
                #[cfg(not(test))]
                {
                    native_adapter::has_installation_fast(registry, id, custom_path, home)
                }
            };
            InstalledToolScanItem {
                tool_id: id.to_owned(),
                name: adapter.name().to_owned(),
                installed,
                version: None,
                executable_path: None,
                launch_form: adapter.launch_form(),
                managed: managed.contains(id),
                capabilities: capability_tags_for(*adapter),
            }
        })
        .collect();

    if probe_versions {
        let installed_indices: Vec<usize> = items
            .iter()
            .enumerate()
            .filter_map(|(idx, item)| item.installed.then_some(idx))
            .collect();
        let probed = probe_in_order(&installed_indices, |&index| {
            let item = &items[index];
            let custom = choices.get(&item.tool_id).map(PathBuf::as_path);
            let probe = native_adapter::probe_registered_summary_cached(
                registry,
                &item.tool_id,
                custom,
                home,
                None,
                Scope::Global,
                false,
            ).ok()?;
            let selected = probe.installations.into_iter()
                .find(|installation| installation.status == "available")?;
            Some((selected.version, Some(selected.path)))
        });
        for (idx, identity) in installed_indices.into_iter().zip(probed) {
            if let Some((version, path)) = identity {
                items[idx].version = version;
                items[idx].executable_path = path;
            }
        }
    }

    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::Database;
    use tempfile::tempdir;

    #[test]
    fn slow_probes_are_bounded_and_results_stay_in_registry_order() {
        let active = AtomicUsize::new(0);
        let peak = AtomicUsize::new(0);
        let targets = (0..21).collect::<Vec<_>>();
        let barrier = std::sync::Barrier::new(4);
        let results = probe_in_order(&targets, |&id| {
            let count = active.fetch_add(1, Ordering::SeqCst) + 1;
            peak.fetch_max(count, Ordering::SeqCst);
            if id < 4 {
                barrier.wait();
            }
            active.fetch_sub(1, Ordering::SeqCst);
            id
        });
        assert_eq!(peak.load(Ordering::SeqCst), 4);
        assert_eq!(results, targets);
        assert_eq!(probe_in_order(&[0], |_| std::thread::current().id()), [std::thread::current().id()]);
    }

    #[test]
    fn proxy_check_redacts_credentials_and_flags_missing_no_proxy() {
        let dir = tempdir().unwrap();
        let items = check_environment_with_env(&[dir.path().to_path_buf()], &|key| match key {
            "HTTPS_PROXY" => Some("http://alice:super-secret@proxy.example.com:8080".into()),
            "NO_PROXY" => Some("example.org".into()),
            _ => None,
        });
        let proxy = items.iter().find(|item| item.id == "env:proxy").unwrap();
        assert_eq!(proxy.severity, DoctorSeverity::Warning);
        assert!(proxy.detail.contains("proxy.example.com:8080"));
        assert!(!proxy.detail.contains("super-secret"));
        assert!(!proxy.detail.contains("alice"));
    }

    #[test]
    fn proxy_check_flags_invalid_url() {
        let dir = tempdir().unwrap();
        let items = check_environment_with_env(&[dir.path().to_path_buf()], &|key| match key {
            "HTTP_PROXY" => Some("not a valid url".into()),
            _ => None,
        });
        let proxy = items.iter().find(|item| item.id == "env:proxy").unwrap();
        assert_eq!(proxy.severity, DoctorSeverity::Warning);
        assert!(proxy.title.contains("格式异常"));
    }

    #[test]
    fn only_transactions_that_recovery_handles_count_as_pending() {
        let db = Database::open(Path::new(":memory:")).unwrap();
        for (status, expected) in [
            ("committed", 0),
            ("rolled_back", 0),
            ("prepared", 1),
            ("applying", 2),
            ("recovery_needed", 3),
        ] {
            db.with_connection(|conn| {
                conn.execute(
                    "INSERT INTO native_transactions (id, status, data) VALUES (?1, ?1, '{}')",
                    [status],
                )
                .map(|_| ())
                .map_err(|e| e.to_string())
            })
            .unwrap();
            assert_eq!(pending_transaction_count(&db), expected, "{status}");
        }
    }

    #[test]
    fn doctor_reports_pending_transaction_invalid_syntax_and_missing_mcp_without_mutating_files() {
        let dir = tempdir().unwrap();
        let home = dir.path();
        let db = Database::open(Path::new(":memory:")).unwrap();

        // Insert a pending native transaction
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO native_transactions (id, status, data) VALUES ('tx-1', 'prepared', '{}')",
                [],
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
        })
        .unwrap();

        // Write a malformed codex config.toml (TOML syntax error)
        let codex_dir = home.join(".codex");
        std::fs::create_dir_all(&codex_dir).unwrap();
        let bad_toml = "model = [unterminated\n";
        let config_path = codex_dir.join("config.toml");
        std::fs::write(&config_path, bad_toml).unwrap();

        let registry = Registry::builtins().with_fixture_installation("codex", "0.105.0");
        let report = run_doctor_with_env(
            &db,
            &registry,
            home,
            Some("codex"),
            None,
            &[dir.path().to_path_buf()],
            &|_| None,
        )
        .unwrap();

        // Must detect pending transaction and syntax error
        assert!(report
            .items
            .iter()
            .any(|item| item.id == "config:pending-transactions"
                && item.severity == DoctorSeverity::Error
                && item.actions.iter().any(|a| a.kind == "open_recovery")));
        assert!(report
            .items
            .iter()
            .any(|item| item.id == "config-syntax:codex"
                && item.severity == DoctorSeverity::Error
                && item.actions.iter().any(|a| a.kind == "open_config")));
        assert!(report.summary.errors >= 2);

        // Strictly read-only: file on disk must be byte-for-byte unchanged
        assert_eq!(std::fs::read_to_string(&config_path).unwrap(), bad_toml);

        // Now write valid config.toml with an enabled stdio MCP referencing a nonexistent binary
        let valid_toml = "[mcp_servers.broken_tool]\ncommand = \"nonexistent-mcp-binary-xyz\"\nargs = []\n";
        std::fs::write(&config_path, valid_toml).unwrap();
        let report2 = run_doctor_with_env(
            &db,
            &registry,
            home,
            Some("codex"),
            None,
            &[dir.path().to_path_buf()],
            &|_| None,
        )
        .unwrap();
        assert!(report2
            .items
            .iter()
            .any(|item| item.id == "mcp-bin:codex"
                && item.severity == DoctorSeverity::Warning
                && item.detail.contains("nonexistent-mcp-binary-xyz")));
        assert_eq!(std::fs::read_to_string(&config_path).unwrap(), valid_toml);
    }

    #[test]
    fn scan_installed_tools_fast_exposes_registry_capabilities_and_fixture_versions() {
        let dir = tempdir().unwrap();
        let db = Database::open(Path::new(":memory:")).unwrap();
        let registry = Registry::builtins().with_fixture_installation("codex", "0.118.0");

        let scanned = scan_installed_tools_fast(&db, &registry, dir.path(), true).unwrap();
        assert_eq!(scanned.len(), registry.descriptors().len());

        let codex = scanned.iter().find(|item| item.tool_id == "codex").unwrap();
        assert!(codex.installed);
        assert_eq!(codex.version.as_deref(), Some("0.118.0"));
        assert!(codex.capabilities.acp);
        assert!(codex.capabilities.accounts);
        assert!(codex.capabilities.official_quota);
        assert!(codex.capabilities.mcp);
        assert!(codex.capabilities.skills);

        // Ensure scanning did not adopt any accounts into SQLite
        assert!(accounts::list(&db).unwrap().is_empty());
    }

    #[test]
    fn windows_command_resolution_skips_extensionless_unix_shim_for_cmd() {
        let dir = tempdir().unwrap();
        std::fs::write(dir.path().join("npx"), "#!/bin/sh\n").unwrap();
        std::fs::write(dir.path().join("npx.cmd"), "@echo off\r\n").unwrap();

        let resolved =
            resolve_command_in_dirs_for_platform("npx", &[dir.path().to_path_buf()], true)
                .expect("should resolve npx.cmd on windows");
        assert_eq!(resolved, dir.path().join("npx.cmd"));
    }

    #[cfg(unix)]
    #[test]
    fn project_scope_doctor_detects_conflict_through_symlinked_project_path() {
        let dir = tempdir().unwrap();
        let home = dir.path().join("home");
        let real_project = dir.path().join("real-project");
        let symlink_project = dir.path().join("link-project");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&real_project).unwrap();
        std::os::unix::fs::symlink(&real_project, &symlink_project).unwrap();

        let creds = crate::credentials::LocalCredentialStore::new(dir.path().join("creds"));
        let db = Database::open(Path::new(":memory:")).unwrap();
        let registry = Registry::builtins().with_fixture_installation("codex", "0.118.0");
        let saved: crate::native::profile::RegisteredProfile = serde_json::from_value(
            serde_json::json!({
                "id": "",
                "tool": "codex",
                "name": "Project Work",
                "version": 0,
                "inheritCommon": false,
                "files": { "settings": "model = \"gpt-5\"\n" },
                "connection": null,
                "nativeCredentials": {}
            }),
        )
        .unwrap();
        let saved =
            crate::native::profile::save_registered_profile(&db, &registry, saved, None).unwrap();

        apply::apply_registered_profile(
            &registry,
            &db,
            &creds,
            "codex",
            &saved.id,
            Scope::Project,
            &home,
            Some(&real_project),
            None,
            true,
        )
        .unwrap();

        // Externally modify the project-scope native file so AppliedFileState becomes Changed.
        let config_path = real_project.join(".codex").join("config.toml");
        std::fs::write(&config_path, "model = \"gpt-5-modified-externally\"\n").unwrap();

        let report = run_doctor_with_env(
            &db,
            &registry,
            &home,
            Some("codex"),
            Some(&symlink_project),
            &[dir.path().to_path_buf()],
            &|_| None,
        )
        .unwrap();

        assert!(
            report
                .items
                .iter()
                .any(|item| item.id == "config-conflict:codex"
                    && item.severity == DoctorSeverity::Warning),
            "expected project conflict via symlink path, got: {:?}",
            report.items.iter().map(|i| &i.id).collect::<Vec<_>>()
        );
    }

    /// One signed-in account per CLI, in a directory of its own, whose applied configuration set `model`.
    fn bind_account(db: &Database, base: &Path, tool: &str, managed: &str) -> accounts::NativeContext {
        let root = base.join(format!("account-{tool}"));
        std::fs::create_dir_all(&root).unwrap();
        let context =
            accounts::context::context_at(root, tool, format!("context-{tool}")).unwrap();
        std::fs::create_dir_all(&context.config_root).unwrap();
        let account = serde_json::json!({
            "id": format!("account-{tool}"), "toolId": tool, "provider": "test", "label": "Work", "version": 1,
            "state": "signed_in", "identity": null, "context": context, "retiredContexts": [],
            "pendingLogin": null, "checkedAt": null, "detail": null
        });
        let profile: crate::native::profile::RegisteredProfile = serde_json::from_value(serde_json::json!({
            "id": format!("profile-{tool}"), "tool": tool, "name": "Work", "version": 1, "revision": "r1",
            "inheritCommon": false, "files": {}, "connection": null, "nativeCredentials": {},
            "authentication": { "kind": "oauth", "accountId": format!("account-{tool}") }
        }))
        .unwrap();
        let snapshot = apply::AppliedProfileSnapshot {
            source_profile: profile.clone(),
            runtime_profile: profile,
            model_summary: None,
        };
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO auth_accounts(id,tool,version,data) VALUES(?1,?2,1,?3)",
                [format!("account-{tool}"), tool.to_owned(), account.to_string()],
            )
            .map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO applied_bindings(scope_key,tool,profile_id,profile_version,managed,context_id,applied_profile) VALUES('global',?1,?2,1,?3,?4,?5)",
                [tool.to_owned(), format!("profile-{tool}"), managed.to_owned(), context.id.clone(), serde_json::to_string(&snapshot).unwrap()],
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
        })
        .unwrap();
        context
    }

    fn doctor(db: &Database, home: &Path, registry: &Registry, tool: Option<&str>) -> DoctorReport {
        run_doctor_with_env(db, registry, home, tool, None, &[home.to_path_buf()], &|_| None).unwrap()
    }

    fn has(report: &DoctorReport, id: &str) -> bool {
        report.items.iter().any(|item| item.id == id)
    }

    const CODEX_MODEL: &str = r#"{"settings":{"/model":"gpt-account"}}"#;

    #[test]
    fn an_account_directory_is_checked_instead_of_the_default_one() {
        let dir = tempdir().unwrap();
        let home = dir.path();
        let db = Database::open(Path::new(":memory:")).unwrap();
        let registry = Registry::builtins().with_fixture_installation("codex", "0.118.0");
        let context = bind_account(&db, home, "codex", CODEX_MODEL);
        let default = home.join(".codex");
        std::fs::create_dir_all(&default).unwrap();
        std::fs::write(default.join("config.toml"), "model = \"someone-else\"\n").unwrap();
        let own = context.config_root.join("config.toml");
        std::fs::write(&own, "model = \"gpt-account\"\n").unwrap();

        let report = doctor(&db, home, &registry, Some("codex"));
        assert!(!has(&report, "config-conflict:codex"), "{:?}", report.items);
        assert!(has(&report, "config-ok:codex"));
        let files = &report.tool_files[0];
        assert_eq!(files.applied_file_state, apply::AppliedFileState::Unchanged);
        assert!(files.native_files.iter().any(|file| Path::new(&file.path) == own), "{files:?}");
        assert!(files.native_files.iter().all(|file| !Path::new(&file.path).starts_with(&default)));

        // Its MCP servers are those of the account as well.
        std::fs::write(&own, "model = \"gpt-account\"\n[mcp_servers.x]\ncommand = \"nowhere-xyz\"\n").unwrap();
        assert!(has(&doctor(&db, home, &registry, Some("codex")), "mcp-bin:codex"));

        std::fs::write(&own, "model = \"changed\"\n").unwrap();
        assert!(has(&doctor(&db, home, &registry, Some("codex")), "config-conflict:codex"));

        std::fs::write(&own, "model = [broken\n").unwrap();
        assert!(has(&doctor(&db, home, &registry, Some("codex")), "config-syntax:codex"));
    }

    #[test]
    fn a_context_that_cannot_be_entered_is_a_finding_and_not_a_conflict_of_the_default_directory() {
        let dir = tempdir().unwrap();
        let home = dir.path();
        let db = Database::open(Path::new(":memory:")).unwrap();
        let registry = Registry::builtins().with_fixture_installation("codex", "0.118.0");
        bind_account(&db, home, "codex", CODEX_MODEL);
        let default = home.join(".codex");
        std::fs::create_dir_all(&default).unwrap();
        std::fs::write(default.join("config.toml"), "model = \"someone-else\"\n").unwrap();
        db.with_connection(|conn| {
            conn.execute("DELETE FROM auth_accounts", []).map(|_| ()).map_err(|e| e.to_string())
        })
        .unwrap();

        let report = doctor(&db, home, &registry, Some("codex"));
        let item = report.items.iter().find(|item| item.id == "config-context:codex").unwrap();
        assert_eq!(item.severity, DoctorSeverity::Error);
        assert!(item.actions.iter().any(|action| action.kind == "open_config"));
        assert!(!has(&report, "config-conflict:codex"));
        assert!(!has(&report, "config-ok:codex"));
        assert!(has(&report, "install:codex"));
        assert!(report.tool_files[0].native_files.is_empty());
        assert_eq!(report.tool_files[0].applied_file_state, apply::AppliedFileState::Unknown);
    }

    #[test]
    fn the_context_of_one_cli_does_not_reach_the_next_one_or_the_caller() {
        let dir = tempdir().unwrap();
        let home = dir.path();
        let db = Database::open(Path::new(":memory:")).unwrap();
        let registry = Registry::builtins()
            .with_fixture_installation("codex", "0.118.0")
            .with_fixture_installation("claude_code", "2.1.0");
        let codex = bind_account(&db, home, "codex", CODEX_MODEL);
        std::fs::write(codex.config_root.join("config.toml"), "model = \"gpt-account\"\n").unwrap();

        // On one thread, in both orders: Claude Code has no account and keeps its default directory.
        for order in [["codex", "claude_code"], ["claude_code", "codex"]] {
            for tool in order {
                let report = doctor(&db, home, &registry, Some(tool));
                assert!(accounts::selection::current(tool).is_none());
                let files = &report.tool_files[0].native_files;
                assert!(!files.is_empty(), "{tool}");
                let inside = files.iter().any(|file| Path::new(&file.path).starts_with(&codex.root));
                assert_eq!(inside, tool == "codex", "{tool}: {files:?}");
            }
        }
        // Two accounts, each in its own directory.
        let claude = bind_account(&db, home, "claude_code", "{}");
        for (tool, root) in [("codex", &codex.root), ("claude_code", &claude.root)] {
            let files = doctor(&db, home, &registry, Some(tool)).tool_files.remove(0).native_files;
            assert!(files.iter().any(|file| Path::new(&file.path).starts_with(root)), "{tool}: {files:?}");
        }
    }

    #[test]
    fn files_that_hold_credentials_are_never_listed() {
        let dir = tempdir().unwrap();
        let home = dir.path();
        let db = Database::open(Path::new(":memory:")).unwrap();
        let mut hidden = 0;
        for adapter in Registry::builtins().iter() {
            let registry = Registry::builtins().with_fixture_installation(adapter.id(), "1.0.0");
            let probe = native_adapter::probe_registered(&registry, adapter.id(), None, home, None, Scope::Global).unwrap();
            let report = doctor(&db, home, &registry, Some(adapter.id()));
            let listed: Vec<_> = report.tool_files[0].native_files.iter().map(|file| file.path.as_str()).collect();
            for file in &probe.native_files {
                assert_eq!(listed.contains(&file.path.as_str()), !file.sensitive, "{}: {}", adapter.id(), file.path);
                hidden += usize::from(file.sensitive);
            }
        }
        assert!(hidden > 0, "no adapter declares a sensitive file, so this proves nothing");
    }

    #[test]
    fn a_missing_command_comes_with_the_page_of_that_command_only() {
        let dir = tempdir().unwrap();
        let suffix = if cfg!(windows) { ".exe" } else { "" };
        let links = || {
            let items = check_environment_with_env(&[dir.path().to_path_buf()], &|_| None);
            let item = items.into_iter().find(|item| item.id == "env:toolchain").unwrap();
            item.actions.into_iter().filter_map(|action| action.url).collect::<Vec<_>>()
        };
        assert_eq!(links(), ["https://git-scm.com", "https://nodejs.org"]);
        std::fs::write(dir.path().join(format!("git{suffix}")), "").unwrap();
        std::fs::write(dir.path().join(format!("node{suffix}")), "").unwrap();
        assert_eq!(links(), ["https://nodejs.org"]);
        std::fs::write(dir.path().join(format!("npm{suffix}")), "").unwrap();
        assert!(links().is_empty());
    }

    /// The stored record of the one account of `tool`.
    fn stored_account(db: &Database, tool: &str) -> String {
        db.with_connection(|conn| {
            conn.query_row("SELECT data FROM auth_accounts WHERE tool=?1 ORDER BY id LIMIT 1", [tool], |row| row.get(0))
                .map_err(|e| e.to_string())
        })
        .unwrap()
    }

    fn set_account_state(db: &Database, tool: &str, state: AccountState) {
        let mut account: accounts::AuthAccount = serde_json::from_str(&stored_account(db, tool)).unwrap();
        account.state = state;
        db.with_connection(|conn| {
            conn.execute(
                "UPDATE auth_accounts SET data=?1 WHERE id=?2",
                [serde_json::to_string(&account).unwrap(), account.id.clone()],
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
        })
        .unwrap();
    }

    fn managed_account(report: &DoctorReport) -> &DoctorCheckItem {
        report.items.iter().find(|item| item.id == "account-managed:codex").unwrap()
    }

    #[test]
    fn a_signed_out_account_is_a_finding_only_while_the_configuration_in_use_needs_it() {
        let dir = tempdir().unwrap();
        let home = dir.path();
        let db = Database::open(Path::new(":memory:")).unwrap();
        let registry = Registry::builtins().with_fixture_installation("codex", "0.118.0");
        let context = bind_account(&db, home, "codex", CODEX_MODEL);
        // Two different names, so a comparison of one with the other would never match.
        assert_ne!(context.id, "account-codex");
        assert_eq!(managed_account(&doctor(&db, home, &registry, Some("codex"))).severity, DoctorSeverity::Ok);

        set_account_state(&db, "codex", AccountState::SignedOut);
        let before = stored_account(&db, "codex");
        let report = doctor(&db, home, &registry, Some("codex"));
        let item = managed_account(&report);
        assert_eq!(item.severity, DoctorSeverity::Warning);
        assert!(item.detail.contains("已退出登录：Work"), "{}", item.detail);
        assert!(!item.detail.contains("已过期"), "{}", item.detail);
        assert!(item.actions.iter().any(|action| action.kind == "open_accounts"));
        // One cause is reported once, and the record is as it was.
        assert!(!has(&report, "config-context:codex"));
        assert_eq!(report.items.iter().filter(|item| item.category == DoctorCategory::Account && item.severity == DoctorSeverity::Warning).count(), 1);
        assert_eq!(stored_account(&db, "codex"), before);

        // Nothing uses it any more.
        db.with_connection(|conn| {
            conn.execute("DELETE FROM applied_bindings", []).map(|_| ()).map_err(|e| e.to_string())
        })
        .unwrap();
        let report = doctor(&db, home, &registry, Some("codex"));
        assert_eq!(managed_account(&report).severity, DoctorSeverity::Ok);
        assert_eq!(stored_account(&db, "codex"), before);
    }

    #[test]
    fn an_expired_account_is_reported_as_before_whether_or_not_it_is_in_use() {
        let dir = tempdir().unwrap();
        let home = dir.path();
        let db = Database::open(Path::new(":memory:")).unwrap();
        let registry = Registry::builtins().with_fixture_installation("codex", "0.118.0");
        bind_account(&db, home, "codex", CODEX_MODEL);
        for bound in [true, false] {
            if !bound {
                db.with_connection(|conn| {
                    conn.execute("DELETE FROM applied_bindings", []).map(|_| ()).map_err(|e| e.to_string())
                })
                .unwrap();
            }
            for state in [AccountState::Expired, AccountState::Error] {
                set_account_state(&db, "codex", state);
                let before = stored_account(&db, "codex");
                let report = doctor(&db, home, &registry, Some("codex"));
                let item = managed_account(&report);
                assert_eq!(item.severity, DoctorSeverity::Warning);
                assert_eq!(item.detail, "以下受管账号已过期或状态异常：Work。");
                assert_eq!(stored_account(&db, "codex"), before);
            }
        }
    }

    #[test]
    fn the_check_writes_nothing_about_a_login_that_ran_out() {
        let dir = tempdir().unwrap();
        let home = dir.path();
        let db = Database::open(Path::new(":memory:")).unwrap();
        let registry = Registry::builtins().with_fixture_installation("codex", "0.118.0");
        let context = bind_account(&db, home, "codex", CODEX_MODEL);
        let stored = || -> String {
            db.with_connection(|conn| {
                conn.query_row("SELECT data FROM auth_accounts", [], |row| row.get(0)).map_err(|e| e.to_string())
            })
            .unwrap()
        };
        let mut account: accounts::AuthAccount = serde_json::from_str(&stored()).unwrap();
        account.state = AccountState::Pending;
        account.pending_login = Some(accounts::PendingLogin {
            id: "attempt".into(),
            expires_at: 1,
            context,
            previous_state: AccountState::Expired,
            external_terminal: false,
            operation: "login".into(),
        });
        db.with_connection(|conn| {
            conn.execute("UPDATE auth_accounts SET data=?1", [serde_json::to_string(&account).unwrap()])
                .map(|_| ())
                .map_err(|e| e.to_string())
        })
        .unwrap();
        let before = stored();

        let report = doctor(&db, home, &registry, Some("codex"));
        // Judged as if it had been cancelled, and left as it was.
        let item = report.items.iter().find(|item| item.id == "account-managed:codex").unwrap();
        assert_eq!(item.severity, DoctorSeverity::Warning);
        assert_eq!(stored(), before);
    }
}
