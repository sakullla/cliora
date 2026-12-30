use super::*;
use std::collections::HashMap;

#[test]
fn terminal_adapter_only_receives_public_entries_after_environment_resolution() {
    let registry = Registry::builtins();
    let env = ResolvedUserEnvironment {
        variables: vec![
            ("SAMPLE_STAGE".into(), "sandbox".into()),
            ("SAMPLE_REGION".into(), "never-on-argv".into()),
        ],
        secret_keys: ["SAMPLE_REGION".to_owned()].into_iter().collect(),
        ..ResolvedUserEnvironment::default()
    };
    let adapter = registry.get("codex").unwrap();
    let flags = env.terminal_args(adapter);
    assert_eq!(flags, adapter.terminal_environment_args(&[("SAMPLE_STAGE", "sandbox")]));
    assert!(!flags.is_empty());
    assert!(!flags.join(" ").contains("never-on-argv"));
    assert!(env.terminal_args(registry.get("grok").unwrap()).is_empty());
    assert!(ResolvedUserEnvironment::default().terminal_args(adapter).is_empty());
}

fn sample(terminal: TerminalId) -> LaunchPlan {
    LaunchPlan {
        resume_native_id: None,
        interaction: InteractionMode::Terminal,
        acp: None,
        initial_prompt: None,
        initial_attachments: Vec::new(),
        account_version: None,
        account_context: None,
        tool_id: "grok".into(),
        project_id: Some("project-1".into()),
        mode: LaunchMode::Normal,
        executable: PathBuf::from("C:/Program Files/工具's cli/grok.ps1"),
        cli_args: vec![
            "--resume".into(),
            "会话 '1'".into(),
            "-m".into(),
            "模型 A".into(),
        ],
        remote_spawn_cli_args: None,
        directory: PathBuf::from("C:/用户/我的 project [one]"),
        terminal,
        session_markers: &[],
        credential: None,
        remote_session_id: None,
        remote_end_args: None,
        environment: Vec::new(),
        user_environment: Vec::new(),
        user_environment_secret_keys: std::collections::BTreeSet::new(),
        env_summary: LaunchEnvSummary::default(),
        env_group_ids: Vec::new(),
        protocol: crate::acp::ProtocolPreference::V1Only,
        session_environment: crate::acp::SessionEnvironment::default(),
        remote_target: None,
    }
}

#[test]
fn terminal_plans_quote_unicode_spaces_and_shell_metacharacters_as_data() {
    let ps = terminal_command(&sample(TerminalId::PowerShell), None).unwrap();
    let command = ps.args.last().unwrap();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(command)
        .unwrap();
    let command = String::from_utf16(
        &bytes
            .as_chunks::<2>().0.iter()
            .map(|v| u16::from_le_bytes([v[0], v[1]]))
            .collect::<Vec<_>>(),
    )
    .unwrap();
    assert!(command.contains("Set-Location -LiteralPath 'C:/用户/我的 project [one]'"));
    assert!(command.contains("& 'C:/Program Files/工具''s cli/grok.ps1'"));
    assert!(command.contains("'会话 ''1'''"));
    assert!(command.contains("'模型 A'"));
    assert!(command.contains("Remove-Item Env:NO_COLOR"));
    assert!(command.contains("$env:TERM -eq 'dumb'"));
    assert!(!command.contains("CLAUDE_CODE_CHILD_SESSION"));
    let shell = terminal_command(&sample(TerminalId::GnomeTerminal), None).unwrap();
    let command = shell.args.last().unwrap();
    assert!(command.contains("unset NO_COLOR"));
    assert!(!command.contains("CLAUDE_CODE_CHILD_SESSION"));
    let registry = Registry::builtins();
    let markers = registry.get("claude_code").unwrap().session_env_markers();
    assert!(markers.contains(&"CLAUDE_CODE_CHILD_SESSION"));
    let mut claude = sample(TerminalId::PowerShell);
    claude.tool_id = "claude_code".into();
    claude.session_markers = markers;
    let claude_ps = terminal_command(&claude, None).unwrap();
    let bytes = base64::engine::general_purpose::STANDARD.decode(claude_ps.args.last().unwrap()).unwrap();
    let decoded = String::from_utf16(&bytes.as_chunks::<2>().0.iter().map(|value| u16::from_le_bytes([value[0], value[1]])).collect::<Vec<_>>()).unwrap();
    assert!(decoded.contains("'CLAUDE_CODE_CHILD_SESSION'"));
    assert!(decoded.contains("Remove-Item -LiteralPath \"Env:$name\""));
    assert_eq!(claude_ps.session_markers, markers);
    let mut claude_sh = sample(TerminalId::GnomeTerminal);
    claude_sh.session_markers = markers;
    let claude_shell = terminal_command(&claude_sh, None).unwrap();
    assert!(claude_shell.args.last().unwrap().contains("unset CLAUDECODE CLAUDE_CODE_CHILD_SESSION"));
    let maintenance = shell_terminal(TerminalId::PowerShell, Path::new("C:/Users/me"), "irm https://chatgpt.com/codex/install.ps1 | iex").unwrap();
    let encoded = maintenance.args.last().unwrap();
    let bytes = base64::engine::general_purpose::STANDARD.decode(encoded).unwrap();
    let decoded = String::from_utf16(&bytes.as_chunks::<2>().0.iter().map(|value| u16::from_le_bytes([value[0], value[1]])).collect::<Vec<_>>()).unwrap();
    assert_eq!(decoded, "irm https://chatgpt.com/codex/install.ps1 | iex");
    assert!(command.contains("cd -- 'C:/用户/我的 project [one]'"));
    assert!(command.contains("'C:/Program Files/工具'\"'\"'s cli/grok.ps1'"));
    assert!(command.contains("'会话 '\"'\"'1'\"'\"''"));
}

struct MemoryCredentialStore(HashMap<String, String>);
impl CredentialStore for MemoryCredentialStore {
    fn put(&self, _: &str, _: &str) -> Result<(), String> {
        unreachable!()
    }
    fn get(&self, id: &str) -> Result<String, String> {
        self.0.get(id).cloned().ok_or("missing".into())
    }
    fn delete(&self, _: &str) -> Result<(), String> {
        unreachable!()
    }
}

#[test]
fn credential_value_resolves_at_spawn_time_and_never_enters_the_plan() {
    let reference = "connection-00000000-0000-4000-8000-000000000012";
    let store =
        MemoryCredentialStore(HashMap::from([(reference.into(), "gemini-test-31".into())]));
    let mut plan = sample(TerminalId::PowerShell);
    assert_eq!(resolve_credential(&plan, &store).unwrap(), None);
    plan.credential = Some(LaunchCredential {
        env_name: "GEMINI_API_KEY".into(),
        secret_ref: reference.into(),
    });
    assert_eq!(
        resolve_credential(&plan, &store).unwrap(),
        Some(("GEMINI_API_KEY".into(), "gemini-test-31".into()))
    );
    // The plan carries only the adapter-owned name and store reference.
    assert!(!format!("{plan:?}").contains("gemini-test-31"));
    let missing = MemoryCredentialStore(HashMap::new());
    assert!(resolve_credential(&plan, &missing)
        .unwrap_err()
        .contains("重新保存"));
}

fn decode_encoded_command(encoded: &str) -> String {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .unwrap();
    String::from_utf16(
        &bytes
            .as_chunks::<2>().0.iter()
            .map(|value| u16::from_le_bytes([value[0], value[1]]))
            .collect::<Vec<_>>(),
    )
    .unwrap()
}

#[test]
fn terminal_scripts_carry_the_resolved_key_but_copyable_commands_do_not() {
    let credential = ("KIRO_API_KEY".to_owned(), "ksk-test-917".to_owned());
    let plan = sample(TerminalId::PowerShell);
    let ps = terminal_command(&plan, Some(&credential)).unwrap();
    let decoded = decode_encoded_command(ps.args.last().unwrap());
    assert!(decoded.contains("$env:KIRO_API_KEY = 'ksk-test-917'"));
    let shell = terminal_command(&sample(TerminalId::GnomeTerminal), Some(&credential)).unwrap();
    assert!(shell
        .args
        .last()
        .unwrap()
        .contains("export KIRO_API_KEY='ksk-test-917'"));
    // Without a planned credential the script is byte-identical to before.
    let plain = terminal_command(&plan, None).unwrap();
    assert!(!decode_encoded_command(plain.args.last().unwrap()).contains("ksk-test-917"));
    // The copyable resume command never embeds the stored key.
    let copy = native_command(&plan).unwrap();
    assert!(!copy.contains("ksk-test-917"));
}

#[cfg(windows)]
#[test]
fn windows_child_process_environment_receives_the_resolved_credential() {
    let temp = tempfile::tempdir().unwrap();
    let cli = temp.path().join("cli.ps1");
    std::fs::write(
        &cli,
        "[Console]::OutputEncoding = [Text.UTF8Encoding]::new(); Write-Output \"key=$env:CLIORA_TEST_LAUNCH_KEY\"\n",
    )
    .unwrap();
    let mut plan = sample(TerminalId::PowerShell);
    plan.executable = cli;
    plan.directory = temp.path().to_path_buf();
    plan.cli_args.clear();
    let credential = (
        "CLIORA_TEST_LAUNCH_KEY".to_owned(),
        "ksk-test-917".to_owned(),
    );
    let script = powershell_script(&plan, Some(&credential), true).unwrap();
    let output = crate::background_process::command(system_console_path(TerminalId::PowerShell).unwrap())
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", &encoded_powershell(&script)])
        .output()
        .unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    assert!(String::from_utf8_lossy(&output.stdout).contains("key=ksk-test-917"));
}

#[test]
fn workbench_session_accepts_input_resize_and_close_without_leaking_credentials() {
    let _guard = crate::session_host::lock_for_tests();
    crate::session_host::shutdown();
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("sessions.db")).unwrap();
    let (program, args) = crate::session_host::shell_executable().unwrap();
    let plan = LaunchPlan {
        resume_native_id: None,
        account_version: None,
        account_context: None,
        tool_id: "grok".into(),
        project_id: Some("project-1".into()),
        mode: LaunchMode::Yolo,
        executable: program,
        cli_args: args,
        remote_spawn_cli_args: None,
        directory: temp.path().to_path_buf(),
        terminal: TerminalId::Workbench,
        session_markers: &["CLIORA_TEST_SESSION"],
        credential: None,
        remote_session_id: None,
        remote_end_args: None,
        environment: Vec::new(),
        user_environment: Vec::new(),
        user_environment_secret_keys: std::collections::BTreeSet::new(),
        env_summary: LaunchEnvSummary::default(),
        env_group_ids: Vec::new(),
        protocol: crate::acp::ProtocolPreference::V1Only,
        session_environment: crate::acp::SessionEnvironment::default(),
        remote_target: None,
        interaction: crate::launch::InteractionMode::Terminal,
        acp: None,
        initial_prompt: None,
        initial_attachments: Vec::new(),
    };
    let started = spawn(&db, plan).unwrap();
    assert_eq!(started.status, "session_started");
    assert_eq!(started.terminal, TerminalId::Workbench);
    let id = started.session_id.expect("session id");
    let marker = "workbench-marker";
    let input = if cfg!(windows) { format!("echo {marker}\r\n") } else { format!("printf '%s\\n' {marker}\n") };
    crate::session_host::write(&id, &base64::engine::general_purpose::STANDARD.encode(input.as_bytes())).unwrap();
    crate::session_host::resize(&id, 100, 32).unwrap();
    crate::session_host::wait_for_replay(&id, marker).unwrap();
    let listed = crate::session_host::list();
    assert!(listed.iter().any(|session| session.id == id && session.tool_id == "grok" && session.mode == LaunchMode::Yolo));
    assert!(!format!("{listed:?}").contains("ksk-test-917"));
    crate::session_host::close(&id).unwrap();
    assert!(crate::session_host::list().iter().all(|session| session.id != id));

    let secret = "ksk-test-917";
    #[cfg(windows)]
    let (program, args) = (
        std::path::PathBuf::from(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"),
        vec!["-NoProfile".into(), "-Command".into(), "Write-Output $env:CLIORA_TEST_LAUNCH_KEY".into()],
    );
    #[cfg(not(windows))]
    let (program, args) = (
        std::path::PathBuf::from("/bin/sh"),
        vec!["-c".into(), "printf '%s\\n' \"$CLIORA_TEST_LAUNCH_KEY\"".into()],
    );
    let mut revealed = sample(TerminalId::Workbench);
    revealed.executable = program;
    revealed.cli_args = args;
    revealed.directory = temp.path().to_path_buf();
    let revealed = crate::session_host::start(revealed, Some(&("CLIORA_TEST_LAUNCH_KEY".into(), secret.into()))).unwrap();
    let secret_id = revealed.session_id.expect("secret session");
    crate::session_host::wait_for_replay(&secret_id, secret).unwrap();
    let visible = format!("{:?}", crate::session_host::list());
    assert!(!visible.contains(secret));
    crate::session_host::shutdown();
    assert!(crate::session_host::list().is_empty());
}

