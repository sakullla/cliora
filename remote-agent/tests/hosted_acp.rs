#[cfg(unix)]
#[test]
fn two_desktops_share_the_remote_owner() {
    let script =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/launch/ssh_owner.py");
    let status = std::process::Command::new("python3")
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .arg(script)
        .arg(env!("CARGO_BIN_EXE_cliora-remote-agent"))
        .status()
        .unwrap();
    assert!(status.success());
}

#[cfg(unix)]
#[test]
fn the_remote_owner_sends_queued_prompts_while_detached() {
    let script =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/launch/ssh_owner_queue.py");
    let status = std::process::Command::new("python3")
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .arg(script)
        .arg(env!("CARGO_BIN_EXE_cliora-remote-agent"))
        .status()
        .unwrap();
    assert!(status.success());
}

#[cfg(unix)]
#[test]
fn a_slow_desktop_receives_the_full_acp_burst() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let status = std::process::Command::new("python3")
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .arg(root.join("../tests/launch/ssh_owner_backpressure.py"))
        .arg(root.join("src/acp_owner.py"))
        .status()
        .unwrap();
    assert!(status.success());
}

#[cfg(unix)]
#[test]
fn an_attaching_desktop_gets_the_commands_its_replay_dropped() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let status = std::process::Command::new("python3")
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .arg(root.join("../tests/launch/acp_owner_commands.py"))
        .arg(root.join("src/acp_owner.py"))
        .status()
        .unwrap();
    assert!(status.success());
}

#[cfg(unix)]
#[test]
fn terminal_survives_client_exit_on_tmux_hosts() {
    let script = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../tests/launch/hosted_posix_terminal.py");
    let status = std::process::Command::new("python3")
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .arg(script)
        .arg(env!("CARGO_BIN_EXE_cliora-remote-agent"))
        .status()
        .unwrap();
    assert!(status.success());
}
