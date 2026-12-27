//! OMP lifecycle: identity, installation channels, version policy, native
//! launch/resume arguments and maintenance declarations.
//!
//! Evidence read on 2026-11-15: `packages/coding-agent/package.json` declares
//! `bin.omp`, `@oh-my-pi/pi-coding-agent` 18.20.2 and Bun >=1.4.4; the session
//! operations document declares `--resume [value]` and `--continue`. Update
//! commands are declared per identified channel only (Bun, the Windows
//! precompiled image, and an existing npm global install); a channel without a
//! verified command reports none, and an installation channel is never silently
//! switched.
//!
//! npm evidence (2026-11-17, Windows): `npm install -g @oh-my-pi/pi-coding-agent`
//! publishes `%APPDATA%\npm\omp.cmd`, a cmd-shim that runs Bun on
//! `node_modules\@oh-my-pi\pi-coding-agent\dist\cli.js`. Such an install is
//! updated through npm; Cliora never offers npm as a fresh install channel.

use std::env;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use super::LaunchMode;
use crate::adapters::version::VersionPolicy;
use crate::native::adapter::Dependency;

pub(crate) const PACKAGE: &str = "@oh-my-pi/pi-coding-agent";
/// First verified native baseline. Shown as information only: ordinary releases
/// at or beyond it are accepted without a version-per-version review, and no
/// upper bound is declared. Only a recorded breaking release or a failed
/// identity check rejects an installation.
pub(crate) const BASELINE: &str = "18.20.2";
/// Releases with a verified incompatibility. Empty today: no breaking OMP
/// release has been proven in this repository, so nothing is guessed.
pub(crate) const KNOWN_BROKEN: &[&str] = &[];
pub(crate) const BASELINE_NOTE: &str =
    "18.20.2 仅作为已验证基线展示；更新的普通版本默认接受并可用于启动与维护，未逐版验证";
pub(crate) const REPOSITORY: &str = "https://github.com/can1357/oh-my-pi";
/// `packages/coding-agent/package.json` engines require Bun 1.4.4 or newer.
pub(crate) const MINIMUM_BUN: (u32, u32, u32) = (1, 4, 4);

pub(crate) const YOLO_REASON: &str = "OMP 尚无已验证的自动批准（YOLO）启动参数";
pub(crate) const LAUNCH_REASON: &str =
    "可在外部终端启动已安装的 omp；18.20.2 只是已验证基线，更新的普通版本默认可用（未逐版验证）";
pub(crate) const RESUME_REASON: &str =
    "使用 OMP 的 --resume [value] 恢复指定会话、--continue 恢复最近会话；本机尚未用真实 omp 验收";
pub(crate) const BUN_INSTALL_COMMAND: &str = "bun add -g @oh-my-pi/pi-coding-agent";
/// `--latest` ignores the caret range Bun wrote on install (`^18.22.2`); without
/// it a new major such as 19.0.0 reports "nothing to update" and exits 0
/// (observed with Bun 1.4.4 on 2026-11-19).
pub(crate) const BUN_UPDATE_COMMAND: &str = "bun update -g --latest @oh-my-pi/pi-coding-agent";
pub(crate) const BUN_UNINSTALL_COMMAND: &str = "bun remove -g @oh-my-pi/pi-coding-agent";
/// Package path fragment inside an npm global `node_modules` tree.
const NPM_PACKAGE_FRAGMENT: &str = "node_modules/@oh-my-pi/pi-coding-agent/";
pub(crate) const NPM_HELP_URL: &str = "https://nodejs.org/en/download";
/// Verified by the official Windows installer: precompiled omp 18.20.2 in an
/// isolated LOCALAPPDATA, `omp --version` and `omp update` both exit 0.
pub(crate) const NATIVE_UPDATE_COMMAND: &str = "omp update";
pub(crate) const NATIVE_INSTALL_COMMAND: &str = "irm https://omp.sh/install.ps1 | iex";
pub(crate) const BUN_HELP_URL: &str = "https://bun.sh/docs/installation";
pub(crate) const MISSING_BUN_REASON: &str =
    "未找到 Bun 可执行文件；OMP 由 Bun 运行（官方要求 Bun 1.4.4 或更新），缺少 Bun 时不会改用其他安装来源";
pub(crate) const COMMAND_UNVERIFIED_REASON: &str =
    "官方安装脚本地址与升级命令尚未核实；Cliora 不执行猜测的命令，也不会在预编译二进制与 Bun 安装之间切换来源";

/// Wide compatibility policy: no upper bound and no exact match. Every parseable
/// ordinary release is accepted; prereleases stay unverified, and only a
/// recorded breaking release (none today) is excluded.
pub(crate) fn version_policy() -> VersionPolicy {
    policy_with_exclusions(KNOWN_BROKEN)
}

/// The same wide policy with an explicit exclusion list. Kept as a separate
/// function so recorded breakage can be added without changing the shape, and
/// so the exclusion mechanism can be tested without inventing a real version.
pub(crate) fn policy_with_exclusions(excluded: &'static [&'static str]) -> VersionPolicy {
    VersionPolicy {
        requirements: vec![">=0.0.0".into()],
        excluded,
    }
}

pub(crate) fn launch_facet() -> crate::adapters::Facet {
    crate::adapters::Facet {
        state: "available",
        reason: LAUNCH_REASON,
    }
}

pub(crate) fn resume_facet() -> crate::adapters::Facet {
    crate::adapters::Facet {
        state: "available",
        reason: RESUME_REASON,
    }
}

pub(crate) fn install_guidance() -> (&'static str, &'static str) {
    (
        REPOSITORY,
        "OMP 由官方安装脚本、Bun 或预编译二进制安装。Cliora 只识别已安装的 omp，并按检测到的来源保留状态；尚未核实的安装或升级命令不会被执行，也不会在来源之间切换。版本不受精确锁定，更新版本默认可用但未逐版验证。",
    )
}

/// Which officially described channel an `omp` executable belongs to.
///
/// Classification uses only observable layout facts, never an assumed OMP
/// directory: a Bun global bin directory, a package payload under
/// `node_modules`, a standalone `omp`/`omp.exe` image, or an unclassified path.
#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Channel {
    /// Found inside Bun's global binary directory (`BUN_INSTALL/bin`).
    Bun,
    /// A package payload under `node_modules` (Bun resolves its global bin here).
    Package,
    /// A standalone executable outside any package manager layout.
    Standalone,
    /// Neither an identified OMP image nor a recognised package manager layout.
    Unknown,
}

/// Bun's global root. `BUN_INSTALL` is Bun's documented relocation variable.
pub(crate) fn bun_install_root(home: &Path, configured: Option<&Path>) -> PathBuf {
    configured
        .map(Path::to_path_buf)
        .unwrap_or_else(|| home.join(".bun"))
}

pub(crate) fn bun_bin_directories(home: &Path, configured: Option<&Path>) -> Vec<PathBuf> {
    vec![bun_install_root(home, configured).join("bin")]
}

fn configured_bun_root() -> Option<PathBuf> {
    env::var_os("BUN_INSTALL")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// Extra discovery directories. Bun's global bin directory is a documented
/// installation location and is not always on PATH; no OMP-owned directory is
/// guessed. The Windows precompiled installer's verified target is added too.
pub(crate) fn binary_directories(home: &Path) -> Vec<PathBuf> {
    let mut directories = bun_bin_directories(home, configured_bun_root().as_deref());
    directories.extend(precompiled_directories(
        env::var_os("LOCALAPPDATA").filter(|value| !value.is_empty()).map(PathBuf::from).as_deref(),
    ));
    directories
}

/// Official Windows precompiled target (`%LOCALAPPDATA%\omp`, verified with the
/// official installer). Other platforms have no verified target.
pub(crate) fn precompiled_directories(local_app_data: Option<&Path>) -> Vec<PathBuf> {
    if !cfg!(windows) {
        return Vec::new();
    }
    local_app_data
        .map(|root| vec![root.join("omp")])
        .unwrap_or_default()
}

fn components(path: &Path) -> Vec<String> {
    path.components()
        .map(|component| component.as_os_str().to_string_lossy().to_ascii_lowercase())
        .collect()
}

fn inside(path: &Path, directory: &Path) -> bool {
    if cfg!(windows) {
        let child = components(path);
        let parent = components(directory);
        child.len() >= parent.len() && child[..parent.len()] == parent
    } else {
        path.starts_with(directory)
    }
}

/// Classify one candidate path for a home and an optional explicit Bun root.
pub(crate) fn channel_at(home: &Path, bun_root: Option<&Path>, path: &Path) -> Channel {
    for directory in bun_bin_directories(home, bun_root) {
        if inside(path, &directory) {
            return Channel::Bun;
        }
    }
    // A probe may point at another home or an isolated root. Bun's global bin
    // layout is the same on every platform, so it is named without trusting a
    // caller-supplied home.
    let parts = components(path);
    if parts.len() >= 3 && parts[parts.len() - 2] == "bin" && parts[parts.len() - 3] == ".bun" {
        return Channel::Bun;
    }
    let lowered = path.to_string_lossy().to_ascii_lowercase();
    if components(path).iter().any(|part| part == "node_modules")
        && (lowered.contains(&PACKAGE.to_ascii_lowercase())
            || lowered.contains("pi-coding-agent"))
    {
        return Channel::Package;
    }
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if matches!(name.as_str(), "omp" | "omp.exe") {
        return Channel::Standalone;
    }
    Channel::Unknown
}

/// Classification for the current process environment.
pub(crate) fn channel(path: &Path) -> Channel {
    let Some(home) = dirs::home_dir() else {
        return Channel::Unknown;
    };
    channel_at(&home, configured_bun_root().as_deref(), path)
}

/// The shared probe asks this before the npm/package check. Only a standalone
/// image is "native"; a Bun or package shim stays in the package channel so a
/// native upgrade never replaces it.
pub(crate) fn is_standalone_binary(path: &Path) -> bool {
    // A Unix npm global link is named `omp` too; it belongs to npm, not to the
    // precompiled channel, so `omp update` is never offered for it.
    channel(path) == Channel::Standalone && !is_npm_shim(path)
}

/// Whether `path` is an npm global entry for the OMP package.
///
/// Windows npm writes `omp.cmd`/`omp.ps1` shims that name the package payload;
/// Unix npm links `omp` into `node_modules`. Bun's global tree (`.bun/...`) uses
/// the same `node_modules` layout and is explicitly excluded so a Bun install is
/// never updated through npm.
pub(crate) fn is_npm_shim(path: &Path) -> bool {
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if matches!(extension.as_str(), "cmd" | "ps1") {
        let Ok(file) = std::fs::File::open(path) else {
            return false;
        };
        let mut bytes = Vec::new();
        if file.take(16_384).read_to_end(&mut bytes).is_err() {
            return false;
        }
        return npm_shim_text(&String::from_utf8_lossy(&bytes));
    }
    if cfg!(windows) {
        return false;
    }
    path.canonicalize()
        .map(|real| npm_shim_text(&real.to_string_lossy()))
        .unwrap_or(false)
}

fn npm_shim_text(text: &str) -> bool {
    let normalized = text.replace('\\', "/").to_ascii_lowercase();
    normalized.contains(NPM_PACKAGE_FRAGMENT) && !normalized.contains("/.bun/")
}

fn find_bun(directories: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    let names: &[&str] = if cfg!(windows) {
        &["bun.exe", "bun.cmd"]
    } else {
        &["bun"]
    };
    find_named(directories, names)
}

fn find_npm(directories: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    let names: &[&str] = if cfg!(windows) { &["npm.cmd"] } else { &["npm"] };
    find_named(directories, names)
}

fn find_named(directories: impl IntoIterator<Item = PathBuf>, names: &[&str]) -> Option<PathBuf> {
    for directory in directories {
        for name in names {
            let candidate = directory.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

pub(crate) fn bun_executable(home: &Path) -> Option<PathBuf> {
    let mut directories = crate::process_environment::directories();
    directories.extend(binary_directories(home));
    find_bun(directories)
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BunStatus {
    pub path: Option<String>,
    /// Empty when Bun is present. Never empty when Bun is missing, so a missing
    /// dependency is always observable and never silently substituted.
    pub reason: &'static str,
}

pub(crate) fn bun_status(home: &Path) -> BunStatus {
    match bun_executable(home) {
        Some(path) => BunStatus {
            path: Some(path.display().to_string()),
            reason: "",
        },
        None => BunStatus {
            path: None,
            reason: MISSING_BUN_REASON,
        },
    }
}

pub(crate) fn launch_args(session: Option<&str>, mode: LaunchMode) -> Result<Vec<String>, String> {
    if matches!(mode, LaunchMode::Yolo) {
        return Err(YOLO_REASON.into());
    }
    Ok(session
        .map(|id| vec!["--resume".to_owned(), id.to_owned()])
        .unwrap_or_default())
}

pub(crate) fn resume_latest_args(mode: LaunchMode) -> Result<Vec<String>, String> {
    if matches!(mode, LaunchMode::Yolo) {
        return Err(YOLO_REASON.into());
    }
    Ok(vec!["--continue".to_owned()])
}

/// Adapter-owned verified source label. Bun's global bin is named first, then an
/// npm global entry; standalone images keep the shared `native` channel and an
/// unrecognised path still falls back to `unknown`.
pub(crate) fn source_label(path: &Path) -> Option<&'static str> {
    if channel(path) == Channel::Bun {
        return Some("bun");
    }
    is_npm_shim(path).then_some("npm_shim")
}

fn bun_version_tuple(text: &str) -> Option<(u32, u32, u32)> {
    let mut parts = text.trim().trim_start_matches('v').split('.');
    Some((
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
    ))
}

fn bun_version(path: &Path) -> Option<(u32, u32, u32)> {
    let mut child = crate::background_process::command(path)
        .arg("--version")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let mut output = String::new();
                if let Some(mut stream) = child.stdout.take() {
                    let _ = stream.read_to_string(&mut output);
                }
                if !status.success() {
                    return None;
                }
                return bun_version_tuple(&output);
            }
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(25));
            }
            _ => {
                crate::background_process::terminate(&mut child);
                return None;
            }
        }
    }
}

/// Bun runtime dependency for the shared install panel. A standalone (native)
/// installation does not claim a Bun requirement it has not verified.
pub(crate) fn runtime_dependencies(source: &str, installed: bool, home: &Path) -> Vec<Dependency> {
    let mut directories = crate::process_environment::directories();
    directories.extend(binary_directories(home));
    runtime_dependencies_at(directories, source, installed)
}

fn runtime_dependencies_at(
    directories: impl IntoIterator<Item = PathBuf>,
    source: &str,
    installed: bool,
) -> Vec<Dependency> {
    // Only a confirmed Bun or npm installation, or a missing installation,
    // claims a Bun runtime (the npm shim runs Bun too). A standalone/custom path
    // does not invent a requirement it has not verified.
    if installed && source != "bun" && source != "npm_shim" {
        return Vec::new();
    }
    let directories: Vec<PathBuf> = directories.into_iter().collect();
    let status = match find_bun(directories.clone()) {
        None => "missing",
        Some(path) => match bun_version(&path) {
            Some(version) if version >= MINIMUM_BUN => "found",
            // An old Bun, or one that did not answer: report the hard
            // requirement instead of silently claiming it is usable.
            _ => "outdated",
        },
    };
    let mut dependencies = vec![Dependency {
        name: "Bun",
        status,
        detail: "OMP 由 Bun 运行；需要 Bun 1.4.4 或更新版本",
        help_url: BUN_HELP_URL,
    }];
    if installed && source == "npm_shim" {
        dependencies.push(Dependency {
            name: "npm",
            status: if find_npm(directories).is_some() { "found" } else { "missing" },
            detail: "更新 npm 安装的 OMP 需要 npm",
            help_url: NPM_HELP_URL,
        });
    }
    dependencies
}

pub(crate) fn install_command() -> Option<String> {
    // Bun is the verified install channel. The precompiled downloader stays
    // undeclared because no official URL has been verified.
    Some(BUN_INSTALL_COMMAND.to_owned())
}

pub(crate) fn source_install_command(source: Option<&str>) -> Option<String> {
    match source {
        None | Some("bun") => Some(BUN_INSTALL_COMMAND.to_owned()),
        Some("native") => native_install_command(),
        _ => None,
    }
}

pub(crate) fn source_upgrade_command(source: &str, _version: Option<&str>) -> Option<String> {
    match source {
        "bun" => Some(BUN_UPDATE_COMMAND.to_owned()),
        "native" => Some(NATIVE_UPDATE_COMMAND.to_owned()),
        // Only an identified npm install is updated through npm; npm is never
        // offered as a fresh install channel.
        "npm_shim" => crate::adapters::contract::npm_install_command_for(PACKAGE, &[]),
        _ => None,
    }
}

pub(crate) fn source_uninstall_command(source: &str, _version: Option<&str>) -> Option<String> {
    match source {
        "bun" => Some(BUN_UNINSTALL_COMMAND.to_owned()),
        "npm_shim" => crate::adapters::contract::npm_uninstall_command_for(PACKAGE),
        _ => None,
    }
}

pub(crate) fn native_install_command_for(os: crate::adapters::RemoteOs) -> Option<String> {
    // Verified on Windows with the official installer in an isolated
    // LOCALAPPDATA. The script is the documented official entry; no download
    // URL or command is guessed for other platforms.
    os.is_windows().then(|| NATIVE_INSTALL_COMMAND.to_owned())
}

pub(crate) fn native_install_command() -> Option<String> {
    native_install_command_for(crate::adapters::RemoteOs::current())
}

pub(crate) fn npm_install_command() -> Option<String> {
    // No verified npm channel exists; Bun installs must not be reported as npm.
    None
}

pub(crate) fn upgrade_command(_source: &str) -> Option<String> {
    // Source-aware updates go through source_upgrade_command.
    None
}

pub(crate) fn uninstall_command() -> Option<String> {
    None
}

pub(crate) fn npm_uninstall_command() -> Option<String> {
    None
}

