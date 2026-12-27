//! The Windows SSH stand-in needs one filesystem for Rust, sh and Git.
//! Git for Windows supplies the POSIX tools without a separate WSL /tmp.
use super::*;
use crate::remote::agent_protocol::{read_frame, write_frame, Frame, FrameKind};
use std::sync::OnceLock;

pub(super) fn shell() -> Command {
    static GIT: OnceLock<PathBuf> = OnceLock::new();
    let root = GIT.get_or_init(|| {
        let output = Command::new("git").arg("--exec-path").output().unwrap();
        assert!(output.status.success());
        let path = PathBuf::from(String::from_utf8(output.stdout).unwrap().trim());
        path.ancestors()
            .find(|p| p.join("usr/bin/sh.exe").is_file())
            .expect("ACP Windows fixtures require Git for Windows with POSIX tools")
            .to_owned()
    });
    let mut command = Command::new(root.join("usr/bin/sh.exe"));
    command.env_clear().env(
        "PATH",
        std::env::join_paths([root.join("usr/bin"), root.join("cmd")]).unwrap(),
    );
    command
}

// Use the real Windows agent for session.write_text. A fixture must not
// fall through to production SSH or write outside its own temporary home.
pub(in crate::remote) fn write_text(
    target: &RemoteTarget,
    path: &str,
    content: &[u8],
) -> Option<Result<(), RemoteError>> {
    let home = local_homes()
        .lock()
        .unwrap()
        .get(&operations::target_identity(target))
        .cloned()?;
    let converted = shell()
        .args(["-c", "cygpath -w -- \"$1\"", "sh", path])
        .output()
        .unwrap();
    assert!(converted.status.success());
    let file = PathBuf::from(String::from_utf8(converted.stdout).unwrap().trim_end());
    let root = std::fs::canonicalize(&home).unwrap();
    // Resolve existing ancestors, leaving the actual missing-parent refusal
    // to the agent under test.
    if !crate::safe_fs::canonical_target(&file).is_ok_and(|p| p.starts_with(root)) {
        return Some(Err(RemoteError::InvalidPath));
    }
    let mut child = Command::new(real_agent_binary())
        .env("USERPROFILE", &home)
        .env("HOME", &home)
        .arg("--stdio")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    let mut output = child.stdout.take().unwrap();
    write_frame(&mut input, &Frame::hello(1, "fixture").unwrap()).unwrap();
    assert_eq!(
        read_frame(&mut output).unwrap().unwrap().kind,
        FrameKind::Welcome
    );
    let request = Frame::rpc_req(
        2,
        "session.write_text",
        &serde_json::json!({"path":file}),
        content,
    )
    .unwrap();
    write_frame(&mut input, &request).unwrap();
    let reply = read_frame(&mut output).unwrap().unwrap();
    drop(input);
    assert!(child.wait().unwrap().success());
    assert_eq!(reply.req_id, 2);
    Some(match reply.kind {
        FrameKind::Res => Ok(()),
        FrameKind::Err => Err(RemoteError::Storage(
            String::from_utf8_lossy(&reply.payload).into_owned(),
        )),
        other => panic!("unexpected response {other:?}"),
    })
}
