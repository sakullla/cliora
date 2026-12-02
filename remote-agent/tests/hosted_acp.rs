#[cfg(unix)]
#[test]
fn two_desktops_share_the_remote_owner() {
    let script =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/launch/ssh_owner.py");
    let status = std::process::Command::new("python3")
        .arg(script)
        .arg(env!("CARGO_BIN_EXE_cliora-remote-agent"))
        .status()
        .unwrap();
    assert!(status.success());
}
