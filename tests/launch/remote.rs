use super::*;

#[test]
fn remote_project_plan_uses_strict_ssh_and_remote_working_directory() {
    let directory = tempfile::tempdir().unwrap();
    let db = Database::open(&directory.path().join("remote-launch.db")).unwrap();
    db.update_preferences(|preferences| preferences.remote_ssh_enabled = true)
        .unwrap();
    let target = crate::remote::save_target(
        &db,
        crate::remote::RemoteTarget {
            id: String::new(),
            name: "fixture".into(),
            host: "example.test".into(),
            port: 2222,
            user: "root".into(),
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
            id: String::new(),
            target_id: target.id,
            name: "remote demo".into(),
            path: "/srv/project".into(),
            preferred_tool: Some("codex".into()),
            updated_at: 0,
        },
    )
    .unwrap();
    let request = LaunchRequest {
        tool_id: "codex".into(),
        project_id: Some(format!("remote:{}", project.id)),
        session_id: None,
        directory: None,
        initial_prompt: Some("hello remote".into()),
        mode: LaunchMode::Normal,
        resume_latest: false, remote_intent: None, agent: None,
        session_options: None,
        interaction: None,
    };
    let mut chat = request.clone();
    chat.interaction = Some(InteractionMode::Acp);
    let acp = plan(&db, &Registry::builtins(), directory.path(), chat).unwrap();
    let ssh = acp.acp.as_ref().unwrap();
    assert_eq!(acp.interaction, InteractionMode::Acp);
    let owner = acp.remote_session_id.as_deref().unwrap();
    assert!(uuid::Uuid::parse_str(owner).is_ok());
    let saved = crate::workbench_restore::from_plan(&acp).unwrap();
    assert_eq!(saved.ssh_owner.as_deref(), Some(owner));
    assert!(acp.account_context.is_none() && acp.credential.is_none());
    assert_eq!(acp.initial_prompt.as_deref(), Some("hello remote"));
    assert_eq!(ssh.args[0], "-T");
    assert!(ssh.args.contains(&"root@example.test".into()));
    let payload = ssh.args.last().unwrap();
    assert!(payload.contains("cd '/srv/project'"));
    assert!(payload.contains("codex-acp") && payload.contains("CODEX_PATH"));
    assert!(!payload.contains("hello remote"));
    let remote_plan = plan(&db, &Registry::builtins(), directory.path(), request).unwrap();
    assert_eq!(remote_plan.directory, PathBuf::from("/srv/project"));
    assert_eq!(remote_plan.executable, PathBuf::from("ssh"));
    assert_eq!(remote_plan.terminal, TerminalId::Workbench);
    assert!(remote_plan.cli_args.contains(&"-tt".to_string()));
    assert!(remote_plan.cli_args.iter().any(|value| value.contains("root@example.test")));
    assert!(remote_plan.cli_args.iter().any(|value| value.contains("/srv/project")));
    assert!(remote_plan.cli_args.iter().any(|value| value.contains("hello remote")));

    let claude_request = LaunchRequest {
        tool_id: "claude_code".into(),
        project_id: Some(format!("remote:{}", project.id)),
        session_id: None,
        directory: None,
        initial_prompt: None,
        mode: LaunchMode::Normal,
        resume_latest: false, remote_intent: None, agent: None,
        session_options: None,
        interaction: None,
    };
    let claude = plan(&db, &Registry::builtins(), directory.path(), claude_request).unwrap();
    let command = claude.cli_args.last().unwrap();
    assert!(command.contains("claude"), "adapter command was not used: {command}");
}

#[test]
fn remote_plan_uses_persistent_mux_and_refuses_plain_ssh_fallback() {
    let directory = tempfile::tempdir().unwrap();
    let db = Database::open(&directory.path().join("remote-mux.db")).unwrap();
    db.update_preferences(|preferences| preferences.remote_ssh_enabled = true).unwrap();
    let target = crate::remote::save_target(&db, crate::remote::RemoteTarget {
        id: String::new(), name: "fixture".into(), host: "example.test".into(), port: 22,
        user: "root".into(), auth_method: "key".into(), identity_file: None, ssh_config: None, default_path: None, enabled: true,
        created_at: 0, updated_at: 0,
    }).unwrap();
    let project = crate::remote::save_project(&db, crate::remote::RemoteProject {
        id: String::new(), target_id: target.id.clone(), name: "mux".into(), path: "/srv/mux".into(),
        preferred_tool: Some("codex".into()), updated_at: 0,
    }).unwrap();
    let plan = plan(&db, &Registry::builtins(), directory.path(), LaunchRequest {
        tool_id: "codex".into(), project_id: Some(format!("remote:{}", project.id)),
        session_id: None, directory: None, initial_prompt: None, mode: LaunchMode::Normal,
        resume_latest: false, remote_intent: None, agent: None,
        session_options: None,
        interaction: None,
    }).unwrap();
    let command = plan.cli_args.last().unwrap();
    assert!(command.contains("--session terminal create") && command.contains("/srv/mux"));
    assert!(plan.remote_session_id.as_deref().is_some_and(|id| id.starts_with("cliora-")));
    assert!(plan.remote_end_args.is_some());
    let end_args = plan.remote_end_args.as_ref().unwrap();
    assert_eq!(end_args[0], "-T");
    let pooled_args = crate::remote::connection_args(&target);
    let expected_path = pooled_args.iter().find(|arg| arg.starts_with("ControlPath=")).map(String::as_str).unwrap_or("ControlPath=none");
    for args in [&plan.cli_args, end_args] {
        for option in ["ControlMaster=no", expected_path, "ControlPersist=no"] {
            assert!(args.windows(2).any(|pair| pair[0] == "-o" && pair[1] == option));
        }
        assert!(!args.iter().any(|arg| arg == "ControlMaster=auto"));
    }
    assert!(end_args.last().unwrap().contains(plan.remote_session_id.as_deref().unwrap()));
    assert!(!end_args.last().unwrap().ends_with("|| true"));
    let reattach = crate::launch::remote_reattach_command(plan.remote_session_id.as_deref().unwrap());
    assert!(reattach.contains("--session terminal attach"));
    assert!(end_args.last().unwrap().contains("--session terminal end"));
}

/// Execute the production shell with function-only muxes. No SSH, tmux server,
/// user configuration, package manager, or persistent fixture files are used.
fn run_remote_mux_shell(command: &str, scenario: &str) -> std::process::Output {
    let shell = format!(r#"
scenario={scenario}
created=0
setup_attempted=0
tmux() {{
    [ "$1" = -u ] || return 90
    shift
    case "$1" in
        new-session) created=1; printf 'NEW\n' ;;
        list-sessions)
            if [ "$setup_attempted" = 1 ]; then
                case "$scenario" in
                    *setup_vanished) echo 'no server running on /tmp/tmux-fixture/default' >&2; return 1 ;;
                    *setup_session_ended) echo cliora-sibling; return 0 ;;
                    *setup_unknown) echo 'permission denied' >&2; return 1 ;;
                esac
            fi
            case "$scenario" in
                unknown) echo 'permission denied' >&2; return 1 ;;
                screen|absent) echo cliora-fixture-other ;;
                prefix) echo cliora-fixture-long ;;
                new*) [ "$created" = 1 ] && printf 'cliora-fixture\ncliora-sibling\n' ;;
                *) printf 'cliora-fixture\ncliora-sibling\n' ;;
            esac ;;
        set-option)
            shift
            # Existing unrelated setup is inert. A mouse change must be exact,
            # session-scoped, and must never touch the sibling/global setting.
            if [ "$1" = -g ]; then [ "$2" = status ] || return 91; return 0; fi
            # Server-wide escape-time may only be raised to Cliora's minimum.
            if [ "$1" = -s ]; then [ "$#" = 3 ] && [ "$2" = escape-time ] && [ "$3" = 150 ] || return 97; printf 'ESCAPE:150\n'; return 0; fi
            [ "$#" = 4 ] && [ "$1" = -t ] && [ "$2" = =cliora-fixture: ] || return 92
            case "$3" in
                mouse)
                    [ "$4" = on ] || return 92
                    printf 'MOUSE:=cliora-fixture:on\n'
                    setup_attempted=1
                    case "$scenario" in
                        *setup_failed|*setup_vanished|*setup_session_ended|*setup_unknown) return 1 ;;
                    esac ;;
                # Chrome options are session-scoped and best effort: a refusal never blocks attach.
                status) [ "$4" = off ] || return 92; printf 'STATUS:off\n'; [ "$scenario" != chrome_refused ] ;;
                destroy-unattached) [ "$4" = off ] || return 92; printf 'PERSIST:off\n' ;;
                set-titles) [ "$4" = on ] || return 92; printf 'TITLES:on\n'; [ "$scenario" != chrome_refused ] ;;
                set-titles-string) printf 'TITLE_FORMAT:%s\n' "$4"; [ "$scenario" != chrome_refused ] ;;
                *) return 92 ;;
            esac ;;
        attach-session)
            [ "$#" = 4 ] && [ "$2" = -d ] && [ "$3" = -t ] && [ "$4" = =cliora-fixture ] || return 93
            printf 'ATTACH:=cliora-fixture\n' ;;
        show-options)
            [ "$#" = 3 ] && [ "$2" = -sv ] && [ "$3" = escape-time ] || return 98
            case "$scenario" in
                *escape_high*) echo 500 ;;
                *escape_unreadable*) return 1 ;;
                *) echo 10 ;;
            esac ;;
        set-window-option|set-environment) return 0 ;;
        *) echo 'unexpected tmux command' >&2; return 94 ;;
    esac
}}
screen() {{
    case "$1" in
        -ls) if [ "$scenario" = screen ]; then printf '123.cliora-fixture (Detached)\n'; else echo 'No Sockets found'; return 1; fi ;;
        -U) [ "$scenario" = screen ] && [ "$2" = -d ] && [ "$3" = -r ] && [ "$4" = cliora-fixture ] || return 95; printf 'SCREEN_ATTACH\n' ;;
        *) return 96 ;;
    esac
}}
{command}
"#);
    run_posix_shell(&shell)
}

fn run_posix_shell(shell: &str) -> std::process::Output {
    use std::io::Write;
    use std::process::{Command, Stdio};
    #[cfg(windows)]
    let mut process = {
        let mut process = Command::new("wsl.exe");
        process.args(["--exec", "sh", "-s"]);
        // Development opt-in below must not open a console window.
        use std::os::windows::process::CommandExt;
        process.creation_flags(0x08000000);
        process
    };
    #[cfg(not(windows))]
    let mut process = {
        let mut process = Command::new("sh");
        process.arg("-s");
        process
    };
    let mut child = process.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    child.stdin.take().unwrap().write_all(shell.as_bytes()).unwrap();
    child.wait_with_output().unwrap()
}

/// Exercise the generated control command with deterministic read replies.
/// Probe counters use one temporary file because command substitutions have
/// separate shell state; fd 3 keeps test observations out of mux diagnostics.
fn run_remote_end_shell(scenario: &str) -> std::process::Output {
    let scenario = remote_shell_quote(scenario);
    let command = session_mux::remote_end_command("cliora-fixture");
    run_posix_shell(&format!(r#"
scenario={scenario}
task_root=$(mktemp -d /tmp/cliora-end-contract-XXXXXX) || exit 80
trap 'rm -- "$task_root/list-count"; rmdir -- "$task_root"' EXIT
printf '0\n' > "$task_root/list-count"
exec 3>&2
killed=0
tmux() {{
    [ "$1" = -u ] || return 90
    shift
    case "$1" in
        list-sessions)
            read -r count < "$task_root/list-count"
            count=$((count + 1))
            printf '%s\n' "$count" > "$task_root/list-count"
            printf 'READ:%s\n' "$count" >&3
            case "$scenario" in
                screen_*) printf 'cliora-sibling\n'; return 0 ;;
                loader) echo 'tmux: controlled shared library: No such file or directory' >&2; return 127 ;;
                misleading) echo 'permission denied: No such file or directory' >&2; return 1 ;;
                mixed_diagnostic) printf 'no server running on /tmp/controlled/default\npermission denied\n' >&2; return 1 ;;
                wrong_status) echo 'no server running on /tmp/controlled/default' >&2; return 127 ;;
                initial_unknown) echo 'controlled probe unavailable' >&2; return 1 ;;
                missing_socket) echo 'error connecting to /tmp/controlled/default (No such file or directory)' >&2; return 1 ;;
                no_server) echo 'no server running on /tmp/controlled/default' >&2; return 1 ;;
                no_sessions) echo 'no sessions' >&2; return 1 ;;
            esac
            if [ "$killed" = 0 ]; then printf 'cliora-fixture\n'; return 0; fi
            case "$scenario" in
                transient) if [ "$count" = 2 ]; then echo 'controlled probe unavailable' >&2; return 1; fi ;;
                post_loader) echo 'tmux: controlled shared library: No such file or directory' >&2; return 127 ;;
                unknown) echo 'controlled probe unavailable' >&2; return 1 ;;
                present) printf 'cliora-fixture\n'; return 0 ;;
            esac
            echo 'no server running on /tmp/controlled/default' >&2; return 1 ;;
        kill-session)
            [ "$#" = 3 ] && [ "$2" = -t ] && [ "$3" = =cliora-fixture ] || return 91
            killed=1; printf 'KILL:tmux\n' >&3; [ "$scenario" != kill_failed ] ;;
        *) return 92 ;;
    esac
}}
screen() {{
    case "$1" in
        -ls)
            case "$scenario" in
                native_screen_format|screen_empty_crlf) printf 'No Sockets found in /run/screen/S-fixture.\n\r\n'; return 1 ;;
                screen_padded_absent) printf '\n\r\nNo Sockets found in /run/screen/S-fixture.\r\n\r\n'; return 1 ;;
                screen_mixed_crlf) printf 'No Sockets found in /run/screen/S-fixture.\r\npermission denied\r\n'; return 1 ;;
                screen_embedded_cr) printf 'No Sock\rets found in /run/screen/S-fixture.\n'; return 1 ;;
                screen_wrong_status_crlf) printf 'No Sockets found in /run/screen/S-fixture.\n\r\n'; return 127 ;;
                screen_loader) echo 'No Sockets found in controlled dependency error' >&2; return 127 ;;
                screen_misleading) echo 'permission denied: No Sockets found' >&2; return 1 ;;
                screen_mixed_diagnostic) printf 'No Sockets found in /run/screen/S-fixture.\npermission denied\n' >&2; return 1 ;;
                screen_presence_error) printf '123.cliora-fixture (Detached)\n'; return 127 ;;
                screen_*)
                    if [ "$killed" = 0 ] || [ "$scenario" = screen_present ]; then printf '123.cliora-fixture (Detached)\n'; return 0; fi
                    read -r count < "$task_root/list-count"
                    if [ "$scenario" = screen_unknown ] || {{ [ "$scenario" = screen_transient ] && [ "$count" = 2 ]; }}; then echo 'controlled screen probe unavailable' >&2; return 1; fi ;;
            esac
            echo 'No Sockets found in /run/screen/S-fixture.'; return 1 ;;
        -S)
            [ "$#" = 4 ] && [ "$2" = cliora-fixture ] && [ "$3" = -X ] && [ "$4" = quit ] || return 93
            killed=1; printf 'KILL:screen\n' >&3 ;;
        *) return 94 ;;
    esac
}}
sleep() {{ [ "$1" = 1 ] || return 95; printf 'WAIT\n' >&3; }}
{command}
"#))
}

#[test]
#[cfg_attr(windows, ignore = "requires WSL POSIX shell; opt in with --include-ignored")]
fn remote_end_recovers_read_only_unknown_within_original_budget_without_repeating_kill() {
    for (scenario, exit, reads, waits, kills) in [
        ("native_screen_format", 0, 2, 0, 1),
        ("transient", 0, 3, 1, 1), ("screen_transient", 0, 3, 1, 1),
        ("unknown", 46, 6, 5, 1), ("screen_unknown", 46, 6, 5, 1),
        ("post_loader", 46, 6, 5, 1),
        ("present", 47, 6, 5, 1), ("screen_present", 47, 6, 5, 1),
        ("initial_unknown", 46, 1, 0, 0),
        ("kill_failed", 47, 1, 0, 1),
    ] {
        let output = run_remote_end_shell(scenario);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert_eq!(output.status.code(), Some(exit), "{scenario}: {stdout}: {stderr}");
        assert_eq!(stdout.contains("CLIORA_REMOTE_ABSENT:cliora-fixture"), exit == 0, "{scenario}: {stdout}");
        assert_eq!(stderr.matches("READ:").count(), reads, "{scenario}: {stderr}");
        assert_eq!(stderr.matches("WAIT").count(), waits, "{scenario}: {stderr}");
        assert_eq!(stderr.matches("KILL:").count(), kills, "{scenario}: {stderr}");
    }
}

#[test]
#[cfg_attr(windows, ignore = "requires WSL POSIX shell; opt in with --include-ignored")]
fn remote_end_requires_expected_status_and_specific_absence_diagnostics() {
    for (scenario, exit) in [
        ("loader", 46), ("misleading", 46), ("wrong_status", 46), ("mixed_diagnostic", 46),
        ("screen_loader", 46), ("screen_misleading", 46), ("screen_presence_error", 46), ("screen_mixed_diagnostic", 46),
        ("screen_empty_crlf", 0), ("screen_padded_absent", 0),
        ("screen_mixed_crlf", 46), ("screen_embedded_cr", 46), ("screen_wrong_status_crlf", 46),
        ("missing_socket", 0), ("no_server", 0), ("no_sessions", 0),
    ] {
        let output = run_remote_end_shell(scenario);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert_eq!(output.status.code(), Some(exit), "{scenario}: {stdout}: {stderr}");
        assert_eq!(stdout.contains("CLIORA_REMOTE_ABSENT:cliora-fixture"), exit == 0, "{scenario}: {stdout}");
        assert!(!stderr.contains("KILL:"), "{scenario}: must not kill on an initial absent/unknown reply: {stderr}");
    }
}

#[test]
#[cfg_attr(windows, ignore = "requires WSL POSIX shell; opt in with --include-ignored")]
fn remote_tmux_mouse_setup_is_exact_and_precedes_ready_on_new_and_reattach() {
    for new in [false, true] {
        let command = if new {
            remote_persistent_command("/srv/fixture", "fixture-cli", &[], "cliora-fixture", Default::default())
        } else {
            session_mux::remote_reattach_command("cliora-fixture")
        };
        let output = run_remote_mux_shell(&command, if new { "new" } else { "reattach" });
        let stdout = String::from_utf8(output.stdout).unwrap();
        assert!(output.status.success(), "{stdout}: {}", String::from_utf8_lossy(&output.stderr));
        let setup = stdout.find("MOUSE:=cliora-fixture:on").unwrap();
        let ready = stdout.find(";cliora-fixture;ready").unwrap();
        let attach = stdout.find("ATTACH:=cliora-fixture").unwrap();
        assert!(setup < ready && ready < attach, "{stdout}");
        assert_eq!(stdout.matches("MOUSE:").count(), 1, "{stdout}");
        // tmux 3.5's 10 ms escape-time splits Windows OpenSSH wheel bursts into a bare Escape.
        let escape = stdout.find("ESCAPE:150").unwrap();
        assert!(setup < escape && escape < ready, "{stdout}");
        assert_eq!(stdout.contains("NEW"), new, "{stdout}");
        assert!(stdout.contains(";cliora-fixture;disconnected"), "{stdout}");
    }
}

#[test]
#[cfg_attr(windows, ignore = "requires WSL POSIX shell; opt in with --include-ignored")]
fn remote_tmux_hides_its_status_line_and_forwards_the_cli_title_on_every_attach() {
    for (new, scenario) in [(true, "new"), (false, "reattach"), (false, "chrome_refused")] {
        let command = if new {
            remote_persistent_command("/srv/fixture", "fixture-cli", &[], "cliora-fixture", Default::default())
        } else {
            session_mux::remote_reattach_command("cliora-fixture")
        };
        let output = run_remote_mux_shell(&command, scenario);
        let stdout = String::from_utf8(output.stdout).unwrap();
        assert!(output.status.success(), "{scenario}: {stdout}: {}", String::from_utf8_lossy(&output.stderr));
        let ready = stdout.find(";cliora-fixture;ready").unwrap();
        for marker in ["STATUS:off", "TITLES:on", &format!("TITLE_FORMAT:{}", crate::launch::REMOTE_TMUX_TITLE_FORMAT)] {
            let at = stdout.find(marker).unwrap_or_else(|| panic!("{scenario}: missing {marker}: {stdout}"));
            assert!(at < ready, "{scenario}: {marker} must precede ready: {stdout}");
        }
        assert!(stdout.contains("ATTACH:=cliora-fixture"), "{scenario}: a refused chrome option never blocks attach: {stdout}");
    }
}

#[test]
#[cfg_attr(windows, ignore = "requires WSL POSIX shell; opt in with --include-ignored")]
fn remote_tmux_escape_time_is_only_raised_and_never_blocks_attach() {
    for scenario in ["reattach_escape_high", "reattach_escape_unreadable"] {
        let output = run_remote_mux_shell(&session_mux::remote_reattach_command("cliora-fixture"), scenario);
        let stdout = String::from_utf8(output.stdout).unwrap();
        assert!(output.status.success(), "{scenario}: {stdout}: {}", String::from_utf8_lossy(&output.stderr));
        assert!(!stdout.contains("ESCAPE:"), "a user's higher or unknown escape-time stays: {scenario}: {stdout}");
        assert!(stdout.contains("MOUSE:=cliora-fixture:on") && stdout.contains(";cliora-fixture;ready") && stdout.contains("ATTACH:=cliora-fixture"), "{scenario}: {stdout}");
    }
}

#[test]
#[cfg_attr(windows, ignore = "requires WSL POSIX shell; opt in with --include-ignored")]
fn remote_tmux_startup_waits_for_a_client_and_stops_on_probe_failure() {
    for failed in [false, true] {
        let failure = if failed { "return 1" } else { ":" };
        let gate = REMOTE_TMUX_STARTUP_GATE;
        let output = run_posix_shell(&format!(r#"
TMUX_PANE=%42
polls=0
tmux() {{
    [ "$*" = '-u display-message -p -t %42 #{{session_attached}}' ] || exit 90
    {failure}
    if [ "$polls" -lt 3 ]; then echo 0; else echo 1; fi
}}
sleep() {{ [ "$1" = 0.05 ] || exit 91; polls=$((polls + 1)); }}
{gate}
printf 'CLI_STARTED:%s\n' "$polls"
"#));
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert_eq!(output.status.code(), Some(if failed { 46 } else { 0 }), "{stdout}");
        assert_eq!(stdout.contains("CLI_STARTED:3"), !failed, "{stdout}");
    }
}

#[test]
#[ignore = "requires local POSIX shell and tmux; opt in with --include-ignored"]
fn remote_generated_commands_use_real_tmux_target_parsing_on_an_isolated_socket() {
    // Optional paths let Windows development use a locally extracted tmux in WSL.
    // No installation, default server, user tmux config, SSH or native app is used.
    let binary = remote_shell_quote(&std::env::var("CLIORA_TEST_TMUX").unwrap_or_else(|_| "tmux".into()));
    let libraries = remote_shell_quote(&std::env::var("CLIORA_TEST_TMUX_LIBRARY_PATH").unwrap_or_default());
    let reattach = session_mux::remote_reattach_command("cliora-fixture");
    let end = session_mux::remote_end_command("cliora-fixture");
    let legacy = reattach.replace("set-option -t '=cliora-fixture:'", "set-option -t '=cliora-fixture'");
    assert_ne!(legacy, reattach, "negative control must reproduce the original target");
    let new = remote_persistent_command("/tmp", "sleep", &["60".into()], "cliora-fixture", Default::default());
    let fast = remote_persistent_command("/tmp", "sh", &["-c".into(), "printf 'CLIORA_STARTUP_FAILURE\\n' >&2; exit 7".into()], "cliora-fast", Default::default());
    let shell = format!(r#"
set -eu
tmux_bin={binary}
export LD_LIBRARY_PATH={libraries}
unset TMUX TMUX_PANE
task_root=$(mktemp -d /tmp/cliora-launch-tmux-XXXXXX)
socket="$task_root/socket"
export HOME="$task_root/home"
mkdir "$HOME"
cleanup() {{
    command "$tmux_bin" -S "$socket" kill-server >/dev/null 2>&1 || :
    if [ -S "$socket" ]; then rm -- "$socket"; fi
    if [ -f "$task_root/failure.txt" ]; then rm -- "$task_root/failure.txt"; fi
    rmdir "$HOME" "$task_root"
}}
trap cleanup EXIT
mux() {{ command "$tmux_bin" -f /dev/null -S "$socket" "$@"; }}
tmux() {{
    if [ "$1" = -u ] && [ "$2" = attach-session ]; then
        if [ "$5" = '=cliora-fast' ]; then
            # Verify the failure stays visible, then acknowledge it as a user.
            # Bound the wait so a broken startup gate fails instead of hanging.
            (count=0; while [ "$count" -lt 100 ]; do
                mux capture-pane -p -t '=cliora-fast:' > "$task_root/failure.txt" 2>/dev/null || break
                if grep -Fq 'Press Enter to close this session.' "$task_root/failure.txt"; then
                    mux send-keys -t '=cliora-fast:' Enter; break
                fi
                count=$((count + 1)); sleep 0.05
            done; count=0; while mux has-session -t '=cliora-fast' 2>/dev/null && [ "$count" -lt 100 ]; do count=$((count + 1)); sleep 0.05; done) | mux -C "$@"
            return $?
        fi
        # Control mode exercises the real attach-session parser and attachment,
        # then detaches immediately without requiring a desktop PTY.
        printf 'detach-client\n' | mux -C "$@"
    else
        mux "$@"
    fi
}}
mux -V
mux new-session -d -s cliora-fixture-long -- sleep 60
mux set-option -g mouse off
mux set-option -s escape-time 10
mux new-session -d -s cliora-fixture -- sleep 60
if legacy_output=$( ( set +e; {legacy} ) ); then
    echo 'legacy target unexpectedly succeeded' >&2; exit 80
else
    [ "$?" = 46 ] || exit 81
fi
case "$legacy_output" in *';ready'*) exit 82 ;; esac
[ "$(mux show-options -Av -t '=cliora-fixture:' mouse)" = off ]
mux has-session -t '=cliora-fixture'
printf 'LEGACY_FAILED_BEFORE_READY\n'
mux kill-session -t '=cliora-fixture'
new_output=$( ( set +e; {new} ) )
printf 'NEW_RESULT:%s\n' "$new_output"
[ "$(mux show-options -Av -t '=cliora-fixture:' mouse)" = on ]
[ "$(mux show-options -Av -t '=cliora-fixture-long:' mouse)" = off ]
[ "$(mux show-options -gv mouse)" = off ]
[ "$(mux show-options -sv escape-time)" = 150 ]
mux set-option -s escape-time 600
mux set-option -t '=cliora-fixture:' mouse off
reattach_output=$( ( set +e; {reattach} ) )
printf 'REATTACH_RESULT:%s\n' "$reattach_output"
[ "$(mux show-options -sv escape-time)" = 600 ]
[ "$(mux show-options -Av -t '=cliora-fixture:' mouse)" = on ]
[ "$(mux show-options -Av -t '=cliora-fixture-long:' mouse)" = off ]
[ "$(mux show-options -gv mouse)" = off ]
end_output=$( ( set +e; {end} ) )
[ "$end_output" = 'CLIORA_REMOTE_ABSENT:cliora-fixture' ]
if missing_output=$( ( set +e; {reattach} ) ); then exit 83; else [ "$?" = 44 ] || exit 84; fi
case "$missing_output" in *';ready'*) exit 85 ;; esac
mux has-session -t '=cliora-fixture-long'
fast_output=$( ( set +e; {fast} ) )
printf 'FAST_RESULT:%s\n' "$fast_output"
grep -Fq CLIORA_STARTUP_FAILURE "$task_root/failure.txt" || exit 86
grep -Fq 'CLI exited with status 7.' "$task_root/failure.txt" || exit 88
cat "$task_root/failure.txt"
case "$fast_output" in *';cliora-fast;ended'*) ;; *) exit 87 ;; esac
printf 'ISOLATED_TMUX_OK\n'
"#);
    let output = run_posix_shell(&shell);
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(output.status.success(), "{stdout}: {}", String::from_utf8_lossy(&output.stderr));
    assert!(stdout.contains("LEGACY_FAILED_BEFORE_READY") && stdout.contains("ISOLATED_TMUX_OK"), "{stdout}");
    assert_eq!(stdout.matches(";cliora-fixture;ready").count(), 2, "{stdout}");
    assert_eq!(stdout.matches("%session-changed").count(), 3, "{stdout}");
    assert_eq!(stdout.matches(";cliora-fixture;disconnected").count(), 2, "{stdout}");
    assert!(stdout.contains("%output") && stdout.contains("CLIORA_STARTUP_FAILURE"), "{stdout}");
    assert!(stdout.contains(";cliora-fast;ended"), "{stdout}");
    assert!(!stdout.contains("%error"), "{stdout}");
}

#[test]
#[cfg_attr(windows, ignore = "requires WSL POSIX shell; opt in with --include-ignored")]
fn remote_tmux_exit_during_mouse_setup_rechecks_session_before_reporting_failure() {
    for new in [false, true] {
        for (scenario, exit) in [("setup_vanished", 44), ("setup_session_ended", 44), ("setup_unknown", 46), ("setup_failed", 46)] {
            let scenario = if new { format!("new_{scenario}") } else { scenario.to_owned() };
            let command = if new {
                remote_persistent_command("/srv/fixture", "fixture-cli", &[], "cliora-fixture", Default::default())
            } else {
                session_mux::remote_reattach_command("cliora-fixture")
            };
            let output = run_remote_mux_shell(&command, &scenario);
            let stdout = String::from_utf8_lossy(&output.stdout);
            let stderr = String::from_utf8_lossy(&output.stderr);
            assert_eq!(output.status.code(), Some(exit), "{scenario}: {stdout}: {stderr}");
            assert_eq!(stdout.contains(";cliora-fixture;ended"), exit == 44, "{scenario}: {stdout}");
            assert!(!stdout.contains(";ready") && !stdout.contains("ATTACH"), "{scenario}: {stdout}");
            assert_eq!(stderr.contains("could not enable remote session history scrolling"), exit == 46, "{scenario}: {stderr}");
        }
    }
}

#[test]
#[cfg_attr(windows, ignore = "requires WSL POSIX shell; opt in with --include-ignored")]
fn remote_tmux_mouse_setup_failure_and_probe_errors_never_attach_or_report_ready() {
    for (scenario, exit, mouse_attempted) in [("setup_failed", 46, true), ("new_setup_failed", 46, true), ("unknown", 46, false), ("absent", 44, false), ("prefix", 44, false)] {
        let new = scenario == "new_setup_failed";
        let command = if new {
            remote_persistent_command("/srv/fixture", "fixture-cli", &[], "cliora-fixture", Default::default())
        } else {
            session_mux::remote_reattach_command("cliora-fixture")
        };
        let output = run_remote_mux_shell(&command, scenario);
        let stdout = String::from_utf8(output.stdout).unwrap();
        assert_eq!(output.status.code(), Some(exit), "{scenario}: {stdout}");
        assert!(!stdout.contains("ATTACH") && !stdout.contains(";ready"), "{scenario}: {stdout}");
        assert_eq!(stdout.contains("NEW"), new, "{scenario}: {stdout}");
        assert_eq!(stdout.contains("MOUSE:"), mouse_attempted, "{scenario}: {stdout}");
        assert_eq!(stdout.contains(";ended"), exit == 44, "{scenario}: {stdout}");
        assert!(!String::from_utf8_lossy(&output.stderr).contains("unexpected tmux command"), "must not kill or replace the remote session");
    }
    // The screen fallback keeps its own behavior and receives no tmux options.
    let output = run_remote_mux_shell(&session_mux::remote_reattach_command("cliora-fixture"), "screen");
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert!(output.status.success(), "{stdout}: {}", String::from_utf8_lossy(&output.stderr));
    assert!(stdout.contains("SCREEN_ATTACH") && stdout.contains(";ready"), "{stdout}");
    assert!(!stdout.contains("MOUSE:"), "{stdout}");
}

#[test]
fn remote_claude_yolo_marks_root_as_sandbox_and_normal_does_not() {
    let directory = tempfile::tempdir().unwrap();
    let db = Database::open(&directory.path().join("remote-claude.db")).unwrap();
    db.update_preferences(|preferences| preferences.remote_ssh_enabled = true).unwrap();
    let target = crate::remote::save_target(&db, crate::remote::RemoteTarget {
        id: String::new(), name: "fixture".into(), host: "example.test".into(), port: 22,
        user: "root".into(), auth_method: "key".into(), identity_file: None, ssh_config: None, default_path: None, enabled: true,
        created_at: 0, updated_at: 0,
    }).unwrap();
    let project = crate::remote::save_project(&db, crate::remote::RemoteProject {
        id: String::new(), target_id: target.id, name: "claude".into(), path: "/src/project".into(),
        preferred_tool: Some("claude_code".into()), updated_at: 0,
    }).unwrap();
    let yolo = plan(&db, &Registry::builtins(), directory.path(), LaunchRequest {
        tool_id: "claude_code".into(), project_id: Some(format!("remote:{}", project.id)),
        session_id: None, directory: None, initial_prompt: None, mode: LaunchMode::Yolo,
        resume_latest: false, remote_intent: None, agent: None,
        session_options: None,
        interaction: None,
    }).unwrap();
    let yolo_command = yolo.cli_args.last().unwrap();
    assert!(yolo_command.contains("--dangerously-skip-permissions"));
    assert!(yolo_command.contains("export IS_SANDBOX=1"));
    assert!(yolo_command.contains("id -u"));
    let normal = plan(&db, &Registry::builtins(), directory.path(), LaunchRequest {
        tool_id: "claude_code".into(), project_id: Some(format!("remote:{}", project.id)),
        session_id: None, directory: None, initial_prompt: None, mode: LaunchMode::Normal,
        resume_latest: false, remote_intent: None, agent: None,
        session_options: None,
        interaction: None,
    }).unwrap();
    let normal_command = normal.cli_args.last().unwrap();
    assert!(!normal_command.contains("IS_SANDBOX"));
    assert!(!normal_command.contains("--dangerously-skip-permissions"));
}


fn independent_fixture() -> (tempfile::TempDir, Database, crate::remote::RemoteProject) {
    let directory = tempfile::tempdir().unwrap();
    let db = Database::open(&directory.path().join("independent.db")).unwrap();
    db.update_preferences(|preferences| preferences.remote_ssh_enabled = true).unwrap();
    let target = crate::remote::save_target(&db, crate::remote::RemoteTarget {
        id: String::new(), name: "offline fixture".into(), host: "fixture.invalid".into(), port: 22,
        user: "fixture".into(), auth_method: "key".into(), identity_file: None, ssh_config: None,
        default_path: None, enabled: true, created_at: 0, updated_at: 0,
    }).unwrap();
    let project = crate::remote::save_project(&db, crate::remote::RemoteProject {
        id: String::new(), target_id: target.id, name: "shared directory".into(), path: "/srv/shared".into(),
        preferred_tool: Some("codex".into()), updated_at: 0,
    }).unwrap();
    (directory, db, project)
}

fn independent_request(project: &crate::remote::RemoteProject) -> LaunchRequest {
    LaunchRequest {
        tool_id: "codex".into(), project_id: Some(format!("remote:{}", project.id)),
        session_id: None, directory: None, initial_prompt: None, mode: LaunchMode::Normal,
        resume_latest: false, remote_intent: Some(RemoteLaunchIntent::New), agent: None,
        session_options: None,
        interaction: None,
    }
}

#[test]
fn same_directory_new_launch_never_reuses_or_probes_indexed_sessions() {
    let (directory, db, project) = independent_fixture();
    remember_remote_session(&db, &project.id, "codex", LaunchMode::Normal, "cliora-existing-a").unwrap();
    let registry = Registry::builtins();
    let a = plan(&db, &registry, directory.path(), independent_request(&project)).unwrap();
    let b = plan(&db, &registry, directory.path(), independent_request(&project)).unwrap();
    assert_ne!(a.remote_session_id, b.remote_session_id);
    assert_ne!(a.remote_session_id.as_deref(), Some("cliora-existing-a"));
    for command in [a.cli_args.last().unwrap(), b.cli_args.last().unwrap()] {
        assert!(!command.contains("new-session -A"));
        assert!(!command.contains("cliora-existing-a"));
        assert!(command.contains("--session terminal create"));
    }
    // The fixture host is unreachable; listing remains local and lossless.
    assert_eq!(list_remote_sessions(&db).unwrap()[0].remote_session_id, "cliora-existing-a");
}

#[test]
fn remote_restore_requires_exact_indexed_identity_and_never_falls_back_to_new() {
    let (directory, db, project) = independent_fixture();
    remember_remote_session(&db, &project.id, "codex", LaunchMode::Normal, "cliora-existing-a").unwrap();
    let mut request = independent_request(&project);
    request.remote_intent = Some(RemoteLaunchIntent::Reattach { remote_session_id: "cliora-existing-a".into() });
    let restored = plan(&db, &Registry::builtins(), directory.path(), request.clone()).unwrap();
    assert_eq!(restored.remote_session_id.as_deref(), Some("cliora-existing-a"));
    assert!(restored.cli_args.last().unwrap().contains("--session terminal attach"));
    assert!(!restored.cli_args.last().unwrap().contains("new-session"));
    request.tool_id = "claude_code".into();
    assert!(plan(&db, &Registry::builtins(), directory.path(), request.clone()).is_err());
    request.tool_id = "codex".into();
    request.remote_intent = Some(RemoteLaunchIntent::Reattach { remote_session_id: "not-indexed".into() });
    assert!(plan(&db, &Registry::builtins(), directory.path(), request.clone()).is_err());
    request.remote_intent = None;
    request.session_id = Some("__remote_reattach__".into());
    assert!(plan(&db, &Registry::builtins(), directory.path(), request.clone()).is_err());
    request.session_id = Some("__remote_reattach__:cliora-existing-a".into());
    assert!(plan(&db, &Registry::builtins(), directory.path(), request).is_ok());
}

#[test]
fn remote_resume_history_matches_directory_and_launch_window_without_guessing() {
    let origin = RemoteSessionIndexEntry {
        remote_session_id: "cliora-origin".into(), project_id: "project".into(),
        target_id: "host".into(), tool_id: "antigravity".into(), directory: "/srv/project".into(),
        mode: LaunchMode::Normal, started_at: 20_000, last_seen_at: 20_000, native_id: None,
    };
    let sibling = RemoteSessionIndexEntry {
        remote_session_id: "cliora-sibling".into(), started_at: 40_000, ..origin.clone()
    };
    let record = |id: &str, cwd: &str, at| crate::history::HistorySession {
        id: id.into(), native_id: Some(id.into()), tool_id: origin.tool_id.clone(),
        cwd: Some(cwd.into()), title: String::new(), model: None, project_id: None,
        started_at: Some(at), updated_at: Some(at), favorite: false, partial: false,
        stale: false, message_count: 1, usage_count: 0,
    };
    let original = record("native-original", "/srv/project", 22_000);
    let mut history = vec![
        record("native-before", "/srv/project", 15_000),
        record("native-sibling", "/srv/project", 43_000),
        record("native-other-directory", "/srv/Project", 23_000),
        original.clone(),
    ];
    let index = [origin.clone(), sibling];
    assert_eq!(remote_resume_identity(&origin, &index, &history, 60_000).unwrap(), "native-original");
    history.push(record("native-same-window", "/srv/project", 23_000));
    assert!(remote_resume_identity(&origin, &index, &history, 60_000).is_err());
    let exact = RemoteSessionIndexEntry { native_id: original.native_id, ..origin };
    assert_eq!(remote_resume_identity(&exact, &index, &history, 60_000).unwrap(), "native-original");
}

#[test]
fn same_directory_index_survives_concurrent_updates_reopen_and_single_identity_delete() {
    let (directory, db, project) = independent_fixture();
    let db = std::sync::Arc::new(db);
    std::thread::scope(|scope| {
        for index in 0..12 {
            let db = std::sync::Arc::clone(&db);
            let project_id = project.id.clone();
            scope.spawn(move || remember_remote_session(&db, &project_id, "codex", LaunchMode::Normal, &format!("cliora-{index:02}")).unwrap());
        }
    });
    assert_eq!(list_remote_sessions(&db).unwrap().len(), 12);
    remember_remote_session(&db, &project.id, "codex", LaunchMode::Normal, "cliora-00").unwrap();
    assert_eq!(list_remote_history(&db).unwrap().len(), 12);
    drop(db);
    let reopened = Database::open(&directory.path().join("independent.db")).unwrap();
    assert_eq!(list_remote_sessions(&reopened).unwrap().len(), 12);
    forget_remote_session(&reopened, "another-target", "cliora-00").unwrap();
    assert_eq!(list_remote_sessions(&reopened).unwrap().len(), 12);
    forget_remote_session(&reopened, &project.target_id, "cliora-00").unwrap();
    let remaining = list_remote_sessions(&reopened).unwrap();
    assert_eq!(remaining.len(), 11);
    assert!(!remaining.iter().any(|entry| entry.remote_session_id == "cliora-00"));
}

#[test]
fn version_28_migration_preserves_same_directory_legacy_sessions_and_deduplicates_only_identity() {
    let (directory, db, project) = independent_fixture();
    let make = |id: &str, seen| RemoteSessionIndexEntry {
        remote_session_id: id.into(), project_id: project.id.clone(), target_id: project.target_id.clone(),
        tool_id: "codex".into(), directory: project.path.clone(), mode: LaunchMode::Normal,
        started_at: 1, last_seen_at: seen, native_id: None,
    };
    let legacy = serde_json::to_string(&vec![make("cliora-a", 10), make("cliora-b", 20), make("cliora-c", 30), make("cliora-a", 40)]).unwrap();
    db.with_connection(|conn| {
        conn.execute("INSERT INTO app_settings (key,value) VALUES ('remote_session_index_v1',?1)", [&legacy]).map_err(|error| error.to_string())?;
        crate::database::remove_later_fixture_tables(conn, 27).map_err(|error| error.to_string())?;
        conn.execute_batch("DROP TABLE remote_session_index; PRAGMA user_version = 27;").map_err(|error| error.to_string())
    }).unwrap();
    drop(db);
    let reopened = Database::open(&directory.path().join("independent.db")).unwrap();
    let entries = list_remote_sessions(&reopened).unwrap();
    assert_eq!(entries.len(), 3);
    assert_eq!(entries[0].remote_session_id, "cliora-a");
    assert_eq!(entries[0].last_seen_at, 40);
    assert_eq!(entries[0].started_at, 1);
    drop(reopened);
    assert_eq!(list_remote_sessions(&Database::open(&directory.path().join("independent.db")).unwrap()).unwrap().len(), 3);
}

#[cfg(windows)]
#[test]
fn independent_remote_plans_spawn_distinct_controlled_ssh_processes_and_keep_input_separate() {
    use base64::Engine;
    let _guard = crate::session_host::lock_for_tests();
    let (directory, db, project) = independent_fixture();
    let script = directory.path().join("controlled-ssh.ps1");
    std::fs::write(&script, r#"
[System.IO.File]::WriteAllText($env:CLIORA_TEST_SSH_LOG, [string]$args[-1])
[Console]::WriteLine('CONTROLLED_SSH_READY')
while ($null -ne ($line = [Console]::ReadLine())) { [Console]::WriteLine('PROCESS_REPLY:' + $line) }
"#).unwrap();
    struct Attachments(Vec<String>);
    impl Drop for Attachments {
        fn drop(&mut self) { for id in &self.0 { crate::session_host::detach_for_tests(id); } }
    }
    let mut attachments = Attachments(Vec::new());
    let mut names = Vec::new();
    let replay = |id: &str| {
        let encoded = crate::session_host::replay(id).unwrap();
        String::from_utf8_lossy(&base64::engine::general_purpose::STANDARD.decode(encoded).unwrap()).to_string()
    };
    for ordinal in 0..2 {
        let mut plan = plan(&db, &Registry::builtins(), directory.path(), independent_request(&project)).unwrap();
        names.push(plan.remote_session_id.clone().unwrap());
        let log = directory.path().join(format!("ssh-{ordinal}.log"));
        plan.executable = script.clone();
        plan.environment.push(("CLIORA_TEST_SSH_LOG".into(), log.display().to_string()));
        plan.remote_end_args = None; // This executable is a transport fixture, not a real SSH server.
        let started = crate::session_host::start(plan, None).unwrap();
        let id = started.session_id.unwrap();
        attachments.0.push(id.clone());
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        while !log.exists() || !replay(&id).contains("CONTROLLED_SSH_READY") {
            assert!(std::time::Instant::now() < deadline, "controlled SSH failed to start: {}", replay(&id));
            let _ = crate::session_host::write(&id, &base64::engine::general_purpose::STANDARD.encode(b"\x1b[1;1R"));
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        let invoked = std::fs::read_to_string(log).unwrap();
        assert!(invoked.contains(&names[ordinal]));
        assert!(!invoked.contains("new-session -A"));
    }
    assert_ne!(names[0], names[1]);
    crate::session_host::write(&attachments.0[0], &base64::engine::general_purpose::STANDARD.encode(b"only-process-a\r")).unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !replay(&attachments.0[0]).contains("PROCESS_REPLY:only-process-a") {
        assert!(std::time::Instant::now() < deadline, "input was not handled by A: {}", replay(&attachments.0[0]));
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    assert!(!replay(&attachments.0[1]).contains("only-process-a"));
}

#[test]
fn restoring_exact_session_preserves_its_original_directory_and_mode_after_project_changes() {
    let (directory, db, mut project) = independent_fixture();
    remember_remote_session(&db, &project.id, "codex", LaunchMode::Normal, "cliora-original").unwrap();
    project.path = "/srv/changed-project".into();
    crate::remote::save_project(&db, project.clone()).unwrap();
    let mut request = independent_request(&project);
    request.mode = LaunchMode::Yolo;
    request.remote_intent = Some(RemoteLaunchIntent::Reattach { remote_session_id: "cliora-original".into() });
    let restored = plan(&db, &Registry::builtins(), directory.path(), request).unwrap();
    assert_eq!(restored.directory, PathBuf::from("/srv/shared"));
    assert_eq!(restored.mode, LaunchMode::Normal);
}

#[test]
fn a_locally_patched_acp_bridge_refuses_the_remote_route_instead_of_running_the_remote_install() {
    let (directory, db, project) = independent_fixture();
    let mut request = independent_request(&project);
    request.tool_id = "pi".into();
    request.interaction = Some(InteractionMode::Acp);
    // Pi's ACP route is a private copy of locally verified `pi-acp@0.0.35`; the
    // remote host has no such copy, so the plan must name the reason and point
    // at the terminal rather than silently starting the unpatched bridge.
    let error = plan(&db, &Registry::builtins(), directory.path(), request).unwrap_err();
    assert!(error.contains("私有副本"), "{error}");
    assert!(error.contains("pi-acp@0.0.35"), "{error}");
    assert!(error.contains("终端"), "{error}");
}

#[test]
fn remote_history_conversation_resumes_in_its_own_directory_under_the_deepest_project() {
    let (directory, db, project) = independent_fixture();
    let target = crate::remote::list_targets(&db).unwrap().remove(0);
    let id = "01992e52-1ac0-7387-a5e4-41067718dd93";
    // A record inside a saved project belongs to it, below its root.
    let (inside, created) = remote_history_project(&db, &target, "codex", "/srv/shared/packages/api").unwrap();
    assert!(!created);
    assert_eq!(inside.id, project.id);
    // A sibling that only shares the prefix is outside it: the resume names the project it creates.
    let (outside, created) = remote_history_project(&db, &target, "codex", "/srv/shared-other").unwrap();
    assert!(created);
    assert_eq!((outside.path.as_str(), outside.name.as_str()), ("/srv/shared-other", "shared-other"));
    assert_eq!(outside.target_id, target.id);
    assert_eq!(outside.preferred_tool.as_deref(), Some("codex"));
    assert!(remote_history_project(&db, &target, "codex", "relative/path").is_err());

    let registry = Registry::builtins();
    let request = remote_history_resume_request(&inside, "codex", id, "/srv/shared/packages/api", LaunchMode::Normal);
    let resumed = plan(&db, &registry, directory.path(), request).unwrap();
    assert_eq!(resumed.directory, PathBuf::from("/srv/shared/packages/api"));
    assert_eq!(resumed.resume_native_id.as_deref(), Some(id));
    assert_eq!(resumed.project_id.as_deref(), Some(format!("remote:{}", project.id).as_str()));
    assert_eq!(resumed.interaction, InteractionMode::Terminal);
    let command = resumed.cli_args.last().unwrap();
    assert!(command.contains("/srv/shared/packages/api"), "{command}");
    assert!(command.contains(id), "{command}");
    assert!(resumed.remote_session_id.as_deref().is_some_and(|name| name.starts_with("cliora-")));

    // The project a resume creates plans before it is saved: what the record previews is what runs.
    let request = remote_history_resume_request(&outside, "codex", id, "/srv/shared-other", LaunchMode::Normal);
    let provisional = plan_remote_history(&db, &registry, request, outside.clone(), target).unwrap();
    assert_eq!(provisional.directory, PathBuf::from("/srv/shared-other"));
    assert_eq!(provisional.resume_native_id.as_deref(), Some(id));
    assert_eq!(provisional.project_id.as_deref(), Some(format!("remote:{}", outside.id).as_str()));
    // An unsaved project is not a launch target for the ordinary planner.
    let request = remote_history_resume_request(&outside, "codex", id, "/srv/shared-other", LaunchMode::Normal);
    assert!(plan(&db, &registry, directory.path(), request).unwrap_err().contains("远程项目不存在"));
}

#[test]
fn remote_history_conversation_refuses_other_launch_parameters_and_keeps_the_local_index_out() {
    let (directory, db, project) = independent_fixture();
    let registry = Registry::builtins();
    let id = "01992e52-1ac0-7387-a5e4-41067718dd93";
    let base = remote_history_resume_request(&project, "codex", id, "/srv/shared", LaunchMode::Normal);
    // A history record brings its own conversation: nothing else may ride along.
    for (field, request) in [
        ("initial_prompt", LaunchRequest { initial_prompt: Some("hello".into()), ..base.clone() }),
        ("session_id", LaunchRequest { session_id: Some(id.into()), ..base.clone() }),
        ("agent", LaunchRequest { agent: Some("worker".into()), ..base.clone() }),
        ("session_options", LaunchRequest { session_options: Some([("model".to_owned(), "x".to_owned())].into_iter().collect()), ..base.clone() }),
    ] {
        let error = plan(&db, &registry, directory.path(), request).unwrap_err();
        assert!(error.contains("恢复原会话不能混用其它启动参数"), "{field}: {error}");
    }
    // Remote history records with an ACP-capable adapter can resume directly as a remote ACP
    // conversation in their original subdirectory with `resume_native_id` preserved.
    let acp_request = remote_history_resume_request_with_interaction(
        &project,
        "codex",
        id,
        "/srv/shared/packages/api",
        LaunchMode::Normal,
        InteractionMode::Acp,
    );
    let acp_plan = plan(&db, &registry, directory.path(), acp_request).unwrap();
    assert_eq!(acp_plan.interaction, InteractionMode::Acp);
    assert_eq!(acp_plan.directory, PathBuf::from("/srv/shared/packages/api"));
    assert_eq!(acp_plan.resume_native_id.as_deref(), Some(id));
    assert_eq!(acp_plan.project_id.as_deref(), Some(format!("remote:{}", project.id).as_str()));
    assert!(acp_plan.acp.is_some());
    assert!(can_resume_remote_history_as_acp(&registry, "antigravity", "/srv/shared/packages/api", LaunchMode::Yolo));
    assert!(!can_resume_remote_history_as_acp(&registry, "pi", "/srv/shared/packages/api", LaunchMode::Normal));
    let pi_acp_request = remote_history_resume_request_with_interaction(
        &project,
        "pi",
        id,
        "/srv/shared/packages/api",
        LaunchMode::Normal,
        InteractionMode::Acp,
    );
    assert!(plan(&db, &registry, directory.path(), pi_acp_request).unwrap_err().contains("pi-acp"));
    assert!(plan(&db, &registry, directory.path(), LaunchRequest { resume_latest: true, ..base.clone() })
        .unwrap_err().contains("必须分开执行"));
    // The record's directory has to be a remote absolute path.
    let relative = remote_history_resume_request(&project, "codex", id, "shared", LaunchMode::Normal);
    assert!(plan(&db, &registry, directory.path(), relative).unwrap_err().contains("原会话的远端目录无效"));
    // A native id is one argument on the remote command line: anything else is refused.
    let forged = remote_history_resume_request(&project, "codex", "01992e52; rm -rf /", "/srv/shared", LaunchMode::Normal);
    assert!(plan(&db, &registry, directory.path(), forged).unwrap_err().contains("原会话编号无效"));
    // Only a remote project carries a conversation intent.
    let local = LaunchRequest { project_id: None, ..base.clone() };
    assert!(plan(&db, &registry, directory.path(), local).unwrap_err().contains("远程会话意图只能用于远程项目"));

    // The local index holds a record with the same tool and native id. It is
    // another machine's conversation and must not redirect the remote resume.
    db.with_connection(|conn| conn.execute(
        "INSERT INTO history_sessions (id,tool,source_key,source_path,source_fingerprint,native_id,title,cwd,
            started_at,updated_at,messages_json,usage_json,message_count,usage_count,partial,stale)
         VALUES ('local-copy','codex','local-copy','fixture','fixture',?1,'local copy',?2,1,1,'[]','[]',0,0,0,0)",
        params![id, directory.path().to_string_lossy().into_owned()],
    ).map_err(|error| error.to_string())).unwrap();
    let resumed = plan(&db, &registry, directory.path(), base).unwrap();
    assert_eq!(resumed.project_id.as_deref(), Some(format!("remote:{}", project.id).as_str()));
    assert_eq!(resumed.remote_target.as_ref().map(|target| target.id.as_str()), Some(project.target_id.as_str()));
}
