//! Cross-platform external IDE and system tool detection and safe launch.
//!
//! Launches external tools strictly via argument arrays (`Command::new(...).args(...)`)
//! without shell interpolation so directory names containing spaces, quotes, or shell
//! metacharacters can never execute unintended commands.

#![allow(dead_code)] // Wired into Tauri IPC commands in T3.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde::Serialize;

pub const IDE_VSCODE: &str = "vscode";
pub const IDE_CURSOR: &str = "cursor";
pub const IDE_ZED: &str = "zed";
pub const IDE_SYSTEM_TERMINAL: &str = "system_terminal";
pub const IDE_FILE_MANAGER: &str = "file_manager";

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalIde {
    /// Stable identifier: `vscode`, `cursor`, `zed`, `system_terminal`, or `file_manager`.
    pub id: String,
    /// User-facing label.
    pub label: String,
    /// Category: `ide`, `terminal`, or `file_manager`.
    pub kind: &'static str,
    /// Resolved executable or application path.
    pub path: String,
    pub available: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct LaunchCommandSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    #[cfg_attr(not(windows), allow(dead_code))]
    pub needs_console: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Platform {
    MacOs,
    Windows,
    Linux,
}

impl Platform {
    const fn current() -> Self {
        if cfg!(target_os = "macos") {
            Self::MacOs
        } else if cfg!(windows) {
            Self::Windows
        } else {
            Self::Linux
        }
    }
}

struct ProbeEnv {
    platform: Platform,
    path_dirs: Vec<PathBuf>,
    home_dir: Option<PathBuf>,
    local_app_data: Option<PathBuf>,
    program_files: Vec<PathBuf>,
    comspec: Option<PathBuf>,
}

impl ProbeEnv {
    fn current() -> Self {
        let mut program_files = Vec::new();
        for key in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"] {
            if let Some(dir) = std::env::var_os(key) {
                program_files.push(PathBuf::from(dir));
            }
        }
        Self {
            platform: Platform::current(),
            path_dirs: crate::process_environment::directories(),
            home_dir: dirs::home_dir(),
            local_app_data: std::env::var_os("LOCALAPPDATA").map(PathBuf::from),
            program_files,
            comspec: std::env::var_os("ComSpec").map(PathBuf::from),
        }
    }

    fn find_on_path(&self, names: &[&str]) -> Option<PathBuf> {
        for dir in &self.path_dirs {
            for name in names {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        None
    }

    fn find_mac_bundle(&self, bundle_name: &str) -> Option<PathBuf> {
        let mut roots = vec![PathBuf::from("/Applications").join(bundle_name)];
        if let Some(home) = &self.home_dir {
            roots.push(home.join("Applications").join(bundle_name));
        }
        roots
            .into_iter()
            .find(|bundle| bundle.is_dir() && bundle.join("Contents/Info.plist").is_file())
    }
}

/// Detect available local IDEs, system terminal, and file manager on this host.
pub fn detect_external_ides() -> Vec<ExternalIde> {
    detect_with_env(&ProbeEnv::current())
}

fn detect_with_env(env: &ProbeEnv) -> Vec<ExternalIde> {
    let mut out = Vec::new();
    for id in [
        IDE_VSCODE,
        IDE_CURSOR,
        IDE_ZED,
        IDE_SYSTEM_TERMINAL,
        IDE_FILE_MANAGER,
    ] {
        if let Some(resolved) = resolve_tool(env, id) {
            out.push(ExternalIde {
                id: id.to_owned(),
                label: resolved.label,
                kind: resolved.kind,
                path: resolved.display_path,
                available: true,
            });
        }
    }
    out
}

/// Open a validated local directory in the requested external IDE or system tool.
/// Never invokes a shell; passes the directory as a discrete argument element.
pub fn open_directory_in_ide(directory: &Path, ide_id: &str) -> Result<(), String> {
    let spec = build_launch_spec(directory, ide_id, &ProbeEnv::current())?;
    spawn_spec(&spec)
}

pub(crate) fn validate_local_directory(directory: &Path) -> Result<(PathBuf, String), String> {
    let raw = directory.to_string_lossy();
    if raw.trim().is_empty() || raw.contains('\0') {
        return Err("目标目录路径无效，无法在外部工具中打开。".into());
    }
    crate::safe_fs::check_syntax(directory)?;
    let canonical = directory
        .canonicalize()
        .map_err(|_| "目标目录不存在或无法访问，无法在外部工具中打开。".to_string())?;
    if !canonical.is_dir() {
        return Err("目标路径不是有效目录，无法在外部工具中打开。".into());
    }
    let display = crate::launch::terminal_path(&canonical)?;
    Ok((canonical, display))
}

fn build_launch_spec(
    directory: &Path,
    ide_id: &str,
    env: &ProbeEnv,
) -> Result<LaunchCommandSpec, String> {
    let (canonical, dir_text) = validate_local_directory(directory)?;
    let id = ide_id.trim();
    if !matches!(
        id,
        IDE_VSCODE | IDE_CURSOR | IDE_ZED | IDE_SYSTEM_TERMINAL | IDE_FILE_MANAGER
    ) {
        return Err(format!("不支持的外部工具标识：{id}"));
    }
    let resolved = resolve_tool(env, id).ok_or_else(|| {
        format!(
            "未检测到 {}，请确认已安装或改用系统终端/文件管理器打开。",
            tool_display_name(env.platform, id)
        )
    })?;
    let mut args = resolved.prefix_args;
    if resolved.append_directory {
        args.push(dir_text);
    }
    Ok(LaunchCommandSpec {
        program: resolved.program,
        args,
        cwd: canonical,
        needs_console: resolved.needs_console,
    })
}

fn spawn_spec(spec: &LaunchCommandSpec) -> Result<(), String> {
    let mut command = Command::new(&spec.program);
    crate::process_environment::apply(&mut command);
    command
        .args(&spec.args)
        .current_dir(&spec.cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NEW_PROCESS_GROUP | (CREATE_NEW_CONSOLE for console shells)
        let flags = if spec.needs_console {
            0x0000_0010 | 0x0000_0200
        } else {
            0x0000_0200
        };
        command.creation_flags(flags);
    }
    command
        .spawn()
        .map_err(|error| format!("无法拉起外部工具（{}）：{error}", spec.program.display()))?;
    Ok(())
}

struct ResolvedTool {
    label: String,
    kind: &'static str,
    display_path: String,
    program: PathBuf,
    prefix_args: Vec<String>,
    append_directory: bool,
    needs_console: bool,
}

fn tool_display_name(platform: Platform, id: &str) -> &'static str {
    match id {
        IDE_VSCODE => "VS Code",
        IDE_CURSOR => "Cursor",
        IDE_ZED => "Zed",
        IDE_SYSTEM_TERMINAL => match platform {
            Platform::MacOs => "Terminal",
            Platform::Windows => "Windows Terminal",
            Platform::Linux => "System Terminal",
        },
        IDE_FILE_MANAGER => match platform {
            Platform::MacOs => "Finder",
            Platform::Windows => "Explorer",
            Platform::Linux => "Files",
        },
        _ => "External Tool",
    }
}

fn resolve_tool(env: &ProbeEnv, id: &str) -> Option<ResolvedTool> {
    match id {
        IDE_VSCODE => resolve_vscode(env),
        IDE_CURSOR => resolve_cursor(env),
        IDE_ZED => resolve_zed(env),
        IDE_SYSTEM_TERMINAL => resolve_system_terminal(env),
        IDE_FILE_MANAGER => resolve_file_manager(env),
        _ => None,
    }
}

fn resolve_vscode(env: &ProbeEnv) -> Option<ResolvedTool> {
    match env.platform {
        Platform::MacOs => {
            if let Some(bin) = env.find_on_path(&["code"]) {
                return Some(ResolvedTool {
                    label: "VS Code".into(),
                    kind: "ide",
                    display_path: bin.to_string_lossy().into_owned(),
                    program: bin,
                    prefix_args: Vec::new(),
                    append_directory: true,
                    needs_console: false,
                });
            }
            let bundle = env.find_mac_bundle("Visual Studio Code.app")?;
            let cli = bundle.join("Contents/Resources/app/bin/code");
            if cli.is_file() {
                return Some(ResolvedTool {
                    label: "VS Code".into(),
                    kind: "ide",
                    display_path: cli.to_string_lossy().into_owned(),
                    program: cli,
                    prefix_args: Vec::new(),
                    append_directory: true,
                    needs_console: false,
                });
            }
            Some(ResolvedTool {
                label: "VS Code".into(),
                kind: "ide",
                display_path: bundle.to_string_lossy().into_owned(),
                program: PathBuf::from("/usr/bin/open"),
                prefix_args: vec!["-a".into(), bundle.to_string_lossy().into_owned()],
                append_directory: true,
                needs_console: false,
            })
        }
        Platform::Windows => {
            // Prefer real `.exe` directly to avoid shell/cmd.exe shim interpolation.
            if let Some(exe) = env.find_on_path(&["Code.exe", "code.exe"]) {
                return Some(win_ide("VS Code", exe));
            }
            if let Some(shim) = env.find_on_path(&["code.cmd"]) {
                if let Some(exe) = shim.parent().and_then(Path::parent).map(|p| p.join("Code.exe")) {
                    if exe.is_file() {
                        return Some(win_ide("VS Code", exe));
                    }
                }
            }
            let mut candidates = Vec::new();
            if let Some(local) = &env.local_app_data {
                candidates.push(local.join(r"Programs\Microsoft VS Code\Code.exe"));
            }
            for pf in &env.program_files {
                candidates.push(pf.join(r"Microsoft VS Code\Code.exe"));
            }
            candidates
                .into_iter()
                .find(|path| path.is_file())
                .map(|exe| win_ide("VS Code", exe))
        }
        Platform::Linux => {
            let bin = env.find_on_path(&["code"]).or_else(|| {
                ["/usr/bin/code", "/snap/bin/code"]
                    .into_iter()
                    .map(PathBuf::from)
                    .find(|p| p.is_file())
            })?;
            Some(ResolvedTool {
                label: "VS Code".into(),
                kind: "ide",
                display_path: bin.to_string_lossy().into_owned(),
                program: bin,
                prefix_args: Vec::new(),
                append_directory: true,
                needs_console: false,
            })
        }
    }
}

fn resolve_cursor(env: &ProbeEnv) -> Option<ResolvedTool> {
    match env.platform {
        Platform::MacOs => {
            if let Some(bin) = env.find_on_path(&["cursor"]) {
                return Some(ResolvedTool {
                    label: "Cursor".into(),
                    kind: "ide",
                    display_path: bin.to_string_lossy().into_owned(),
                    program: bin,
                    prefix_args: Vec::new(),
                    append_directory: true,
                    needs_console: false,
                });
            }
            let bundle = env.find_mac_bundle("Cursor.app")?;
            let cli = bundle.join("Contents/Resources/app/bin/cursor");
            if cli.is_file() {
                return Some(ResolvedTool {
                    label: "Cursor".into(),
                    kind: "ide",
                    display_path: cli.to_string_lossy().into_owned(),
                    program: cli,
                    prefix_args: Vec::new(),
                    append_directory: true,
                    needs_console: false,
                });
            }
            Some(ResolvedTool {
                label: "Cursor".into(),
                kind: "ide",
                display_path: bundle.to_string_lossy().into_owned(),
                program: PathBuf::from("/usr/bin/open"),
                prefix_args: vec!["-a".into(), bundle.to_string_lossy().into_owned()],
                append_directory: true,
                needs_console: false,
            })
        }
        Platform::Windows => {
            if let Some(exe) = env.find_on_path(&["Cursor.exe", "cursor.exe"]) {
                return Some(win_ide("Cursor", exe));
            }
            if let Some(shim) = env.find_on_path(&["cursor.cmd"]) {
                if let Some(exe) = shim.parent().and_then(Path::parent).map(|p| p.join("Cursor.exe")) {
                    if exe.is_file() {
                        return Some(win_ide("Cursor", exe));
                    }
                }
            }
            let mut candidates = Vec::new();
            if let Some(local) = &env.local_app_data {
                candidates.push(local.join(r"Programs\cursor\Cursor.exe"));
            }
            for pf in &env.program_files {
                candidates.push(pf.join(r"Cursor\Cursor.exe"));
            }
            candidates
                .into_iter()
                .find(|path| path.is_file())
                .map(|exe| win_ide("Cursor", exe))
        }
        Platform::Linux => {
            let bin = env.find_on_path(&["cursor"])?;
            Some(ResolvedTool {
                label: "Cursor".into(),
                kind: "ide",
                display_path: bin.to_string_lossy().into_owned(),
                program: bin,
                prefix_args: Vec::new(),
                append_directory: true,
                needs_console: false,
            })
        }
    }
}

fn resolve_zed(env: &ProbeEnv) -> Option<ResolvedTool> {
    match env.platform {
        Platform::MacOs => {
            if let Some(bin) = env.find_on_path(&["zed"]) {
                return Some(ResolvedTool {
                    label: "Zed".into(),
                    kind: "ide",
                    display_path: bin.to_string_lossy().into_owned(),
                    program: bin,
                    prefix_args: Vec::new(),
                    append_directory: true,
                    needs_console: false,
                });
            }
            let bundle = env.find_mac_bundle("Zed.app")?;
            let cli = bundle.join("Contents/MacOS/cli");
            if cli.is_file() {
                return Some(ResolvedTool {
                    label: "Zed".into(),
                    kind: "ide",
                    display_path: cli.to_string_lossy().into_owned(),
                    program: cli,
                    prefix_args: Vec::new(),
                    append_directory: true,
                    needs_console: false,
                });
            }
            Some(ResolvedTool {
                label: "Zed".into(),
                kind: "ide",
                display_path: bundle.to_string_lossy().into_owned(),
                program: PathBuf::from("/usr/bin/open"),
                prefix_args: vec!["-a".into(), bundle.to_string_lossy().into_owned()],
                append_directory: true,
                needs_console: false,
            })
        }
        Platform::Windows => {
            if let Some(exe) = env.find_on_path(&["zed.exe", "Zed.exe"]) {
                return Some(win_ide("Zed", exe));
            }
            let mut candidates = Vec::new();
            if let Some(local) = &env.local_app_data {
                candidates.push(local.join(r"Programs\Zed\Zed.exe"));
                candidates.push(local.join(r"Zed\Zed.exe"));
            }
            candidates
                .into_iter()
                .find(|path| path.is_file())
                .map(|exe| win_ide("Zed", exe))
        }
        Platform::Linux => {
            let bin = env.find_on_path(&["zed", "zeditor"])?;
            Some(ResolvedTool {
                label: "Zed".into(),
                kind: "ide",
                display_path: bin.to_string_lossy().into_owned(),
                program: bin,
                prefix_args: Vec::new(),
                append_directory: true,
                needs_console: false,
            })
        }
    }
}

fn resolve_system_terminal(env: &ProbeEnv) -> Option<ResolvedTool> {
    match env.platform {
        Platform::MacOs => {
            let open = PathBuf::from("/usr/bin/open");
            if !open.is_file() {
                return None;
            }
            Some(ResolvedTool {
                label: "Terminal".into(),
                kind: "terminal",
                display_path: "/System/Applications/Utilities/Terminal.app".into(),
                program: open,
                prefix_args: vec!["-a".into(), "Terminal".into()],
                append_directory: true,
                needs_console: false,
            })
        }
        Platform::Windows => {
            if let Some(wt) = env.find_on_path(&["wt.exe"]) {
                return Some(ResolvedTool {
                    label: "Windows Terminal".into(),
                    kind: "terminal",
                    display_path: wt.to_string_lossy().into_owned(),
                    program: wt,
                    prefix_args: vec!["-d".into()],
                    append_directory: true,
                    needs_console: false,
                });
            }
            if let Some(pwsh) = env.find_on_path(&["pwsh.exe"]) {
                return Some(ResolvedTool {
                    label: "PowerShell 7".into(),
                    kind: "terminal",
                    display_path: pwsh.to_string_lossy().into_owned(),
                    program: pwsh,
                    prefix_args: vec!["-NoExit".into()],
                    append_directory: false,
                    needs_console: true,
                });
            }
            if let Some(ps) = env.find_on_path(&["powershell.exe"]) {
                return Some(ResolvedTool {
                    label: "Windows PowerShell".into(),
                    kind: "terminal",
                    display_path: ps.to_string_lossy().into_owned(),
                    program: ps,
                    prefix_args: vec!["-NoExit".into()],
                    append_directory: false,
                    needs_console: true,
                });
            }
            let comspec = env
                .comspec
                .clone()
                .unwrap_or_else(|| PathBuf::from(r"C:\Windows\System32\cmd.exe"));
            if comspec.is_file() {
                return Some(ResolvedTool {
                    label: "Command Prompt".into(),
                    kind: "terminal",
                    display_path: comspec.to_string_lossy().into_owned(),
                    program: comspec,
                    prefix_args: Vec::new(),
                    append_directory: false,
                    needs_console: true,
                });
            }
            None
        }
        Platform::Linux => {
            let candidates: &[(&str, &str, &[&str], bool)] = &[
                ("gnome-terminal", "GNOME Terminal", &["--working-directory"], true),
                ("konsole", "Konsole", &["--workdir"], true),
                ("xfce4-terminal", "XFCE Terminal", &["--working-directory"], true),
                ("alacritty", "Alacritty", &["--working-directory"], true),
                ("kitty", "Kitty", &["--directory"], true),
                ("wezterm", "WezTerm", &["start", "--cwd"], true),
                ("x-terminal-emulator", "System Terminal", &[], false),
            ];
            for &(exe, label, prefix, append_dir) in candidates {
                if let Some(bin) = env.find_on_path(&[exe]) {
                    return Some(ResolvedTool {
                        label: label.into(),
                        kind: "terminal",
                        display_path: bin.to_string_lossy().into_owned(),
                        program: bin,
                        prefix_args: prefix.iter().map(|s| (*s).to_owned()).collect(),
                        append_directory: append_dir,
                        needs_console: false,
                    });
                }
            }
            None
        }
    }
}

fn resolve_file_manager(env: &ProbeEnv) -> Option<ResolvedTool> {
    match env.platform {
        Platform::MacOs => {
            let open = PathBuf::from("/usr/bin/open");
            if !open.is_file() {
                return None;
            }
            Some(ResolvedTool {
                label: "Finder".into(),
                kind: "file_manager",
                display_path: open.to_string_lossy().into_owned(),
                program: open,
                prefix_args: Vec::new(),
                append_directory: true,
                needs_console: false,
            })
        }
        Platform::Windows => {
            let explorer = env
                .find_on_path(&["explorer.exe"])
                .unwrap_or_else(|| PathBuf::from(r"C:\Windows\explorer.exe"));
            if !explorer.is_file() {
                return None;
            }
            Some(ResolvedTool {
                label: "Explorer".into(),
                kind: "file_manager",
                display_path: explorer.to_string_lossy().into_owned(),
                program: explorer,
                prefix_args: Vec::new(),
                append_directory: true,
                needs_console: false,
            })
        }
        Platform::Linux => {
            let xdg = env.find_on_path(&["xdg-open"])?;
            Some(ResolvedTool {
                label: "Files".into(),
                kind: "file_manager",
                display_path: xdg.to_string_lossy().into_owned(),
                program: xdg,
                prefix_args: Vec::new(),
                append_directory: true,
                needs_console: false,
            })
        }
    }
}

fn win_ide(label: &str, exe: PathBuf) -> ResolvedTool {
    ResolvedTool {
        label: label.into(),
        kind: "ide",
        display_path: exe.to_string_lossy().into_owned(),
        program: exe,
        prefix_args: Vec::new(),
        append_directory: true,
        needs_console: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn touch(path: &Path) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, b"").unwrap();
    }

    #[test]
    fn detects_ides_and_builds_shell_free_arg_array_with_special_characters() {
        let temp = tempfile::tempdir().unwrap();
        let bin_dir = temp.path().join("bin");
        let work_dir = temp.path().join("project; $(touch pwn) 'quoted' & dir");
        std::fs::create_dir_all(&work_dir).unwrap();

        touch(&bin_dir.join("code"));
        touch(&bin_dir.join("cursor"));
        touch(&bin_dir.join("zed"));
        touch(&bin_dir.join("gnome-terminal"));
        touch(&bin_dir.join("xdg-open"));

        let env = ProbeEnv {
            platform: Platform::Linux,
            path_dirs: vec![bin_dir.clone()],
            home_dir: Some(temp.path().to_path_buf()),
            local_app_data: None,
            program_files: Vec::new(),
            comspec: None,
        };

        let detected = detect_with_env(&env);
        let ids: Vec<&str> = detected.iter().map(|item| item.id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                IDE_VSCODE,
                IDE_CURSOR,
                IDE_ZED,
                IDE_SYSTEM_TERMINAL,
                IDE_FILE_MANAGER
            ]
        );
        assert!(detected.iter().all(|item| item.available));

        let spec = build_launch_spec(&work_dir, IDE_VSCODE, &env).unwrap();
        assert_eq!(spec.program, bin_dir.join("code"));
        assert_eq!(spec.args.len(), 1);
        assert!(spec.args[0].contains("project; $(touch pwn) 'quoted' & dir"));
        assert!(!spec.program.to_string_lossy().ends_with("sh"));
        assert!(!spec.program.to_string_lossy().ends_with("cmd.exe"));

        let term_spec = build_launch_spec(&work_dir, IDE_SYSTEM_TERMINAL, &env).unwrap();
        assert_eq!(term_spec.program, bin_dir.join("gnome-terminal"));
        assert_eq!(term_spec.args.len(), 2);
        assert_eq!(term_spec.args[0], "--working-directory");
        assert!(term_spec.args[1].contains("project; $(touch pwn) 'quoted' & dir"));
    }

    #[test]
    fn windows_detection_prefers_real_exe_over_cmd_shims() {
        let temp = tempfile::tempdir().unwrap();
        let vscode_root = temp.path().join("Programs/Microsoft VS Code");
        let shim = vscode_root.join("bin/code.cmd");
        let exe = vscode_root.join("Code.exe");
        let wt = temp.path().join("wt/wt.exe");
        let explorer = temp.path().join("win/explorer.exe");
        touch(&shim);
        touch(&exe);
        touch(&wt);
        touch(&explorer);

        let env = ProbeEnv {
            platform: Platform::Windows,
            path_dirs: vec![
                vscode_root.join("bin"),
                temp.path().join("wt"),
                temp.path().join("win"),
            ],
            home_dir: Some(temp.path().to_path_buf()),
            local_app_data: Some(temp.path().to_path_buf()),
            program_files: Vec::new(),
            comspec: None,
        };

        let work_dir = temp.path().join("repo");
        std::fs::create_dir_all(&work_dir).unwrap();
        let spec = build_launch_spec(&work_dir, IDE_VSCODE, &env).unwrap();
        assert_eq!(spec.program, exe);
        assert!(!spec.program.to_string_lossy().ends_with(".cmd"));

        let term = build_launch_spec(&work_dir, IDE_SYSTEM_TERMINAL, &env).unwrap();
        assert_eq!(term.program, wt);
        assert_eq!(term.args[0], "-d");
    }

    #[test]
    fn macos_bundle_fallback_detects_apps_from_home_applications() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let bundle = home.join("Applications/Cursor.app");
        let cli = bundle.join("Contents/Resources/app/bin/cursor");
        touch(&bundle.join("Contents/Info.plist"));
        touch(&cli);

        let env = ProbeEnv {
            platform: Platform::MacOs,
            path_dirs: Vec::new(),
            home_dir: Some(home),
            local_app_data: None,
            program_files: Vec::new(),
            comspec: None,
        };

        let work_dir = temp.path().join("workspace");
        std::fs::create_dir_all(&work_dir).unwrap();
        let resolved = resolve_cursor(&env).expect("cursor detected from ~/Applications");
        assert_eq!(resolved.program, cli);
        let spec = build_launch_spec(&work_dir, IDE_CURSOR, &env).unwrap();
        assert_eq!(spec.program, cli);
        assert_eq!(spec.args.len(), 1);
    }

    #[test]
    fn rejects_missing_directory_file_target_and_unknown_or_missing_ide() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("not-a-dir.txt");
        std::fs::write(&file, "hi").unwrap();

        let empty_env = ProbeEnv {
            platform: Platform::Linux,
            path_dirs: Vec::new(),
            home_dir: Some(temp.path().to_path_buf()),
            local_app_data: None,
            program_files: Vec::new(),
            comspec: None,
        };

        assert!(build_launch_spec(&temp.path().join("missing"), IDE_VSCODE, &empty_env).is_err());
        assert!(build_launch_spec(&file, IDE_VSCODE, &empty_env).is_err());
        assert!(build_launch_spec(temp.path(), "unknown_ide", &empty_env).is_err());
        assert!(build_launch_spec(temp.path(), IDE_VSCODE, &empty_env).is_err());
    }
}
