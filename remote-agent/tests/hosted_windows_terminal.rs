#[cfg(windows)]
#[test]
fn windows_terminal_survives_client_exit_and_replays_output() {
    let script = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../tests/launch/hosted_windows_terminal.py");
    let status = std::process::Command::new("python")
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .arg(script)
        .arg(env!("CARGO_BIN_EXE_cliora-remote-agent"))
        .status()
        .unwrap();
    assert!(status.success());
}
