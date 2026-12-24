//! T5 target-side service tests: what this host does *on an SSH target*.
//!
//! The target is the repository's controllable SSH stand-in (`remote::tests`):
//! a temporary home this machine serves locally, with the same fixed scripts the
//! real transport runs. So these tests exercise the real wrappers — target-side
//! path resolution, target-side refusal, bounded walks, base64 writes — without
//! an SSH server, without a public host and without a certificate.
//!
//! What they prove: a conversation on a target never reads, writes or lists a
//! file on this machine, a same-named local path is a different file, a path
//! outside the conversation's directories needs the user's approval, the target
//! environment carries no local session token, two conversations stay apart, and
//! a target command is started only through the fixed wrapper.

use std::process::Stdio;
use std::time::{Duration, Instant};

use super::TargetChannel;
use crate::remote::{self, RemoteTarget};

fn target(id: &str) -> RemoteTarget {
    RemoteTarget {
        id: id.into(),
        name: format!("fixture-{id}"),
        host: format!("fixture-{id}.invalid"),
        port: 22,
        user: "fixture".into(),
        auth_method: "key".into(),
        identity_file: None,
        ssh_config: None,
        default_path: None,
        enabled: true,
        created_at: 1,
        updated_at: 1,
    }
}

/// A local directory that is not the fixture target, used to prove a same-named
/// path here is never touched.
fn local_decoy(name: &str, content: &str) -> (tempfile::TempDir, std::path::PathBuf) {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join(name);
    std::fs::write(&path, content).unwrap();
    (directory, path)
}

fn write_target_file(home: &str, relative: &str, content: &str) {
    let path = std::path::Path::new(home).join(relative);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    std::fs::write(path, content).unwrap();
}

#[test]
fn a_target_read_is_the_targets_file_even_when_this_machine_has_the_same_name() {
    let fixture = target("read");
    let (decoy_dir, decoy) = local_decoy("notes.txt", "本机内容");
    remote::with_fixture_target(&fixture, |home| {
        let root = std::path::Path::new(home).join("project");
        std::fs::create_dir_all(&root).unwrap();
        write_target_file(home, "project/notes.txt", "远端内容");
        let channel = TargetChannel::open(fixture.clone(), &root.display().to_string(), &[]).expect("目标通道应当验证通过");
        // The root is resolved on the target: macOS reports /private/tmp for /tmp,
        // and the conversation is the resolved directory.
        assert!(channel.root().ends_with("/project"), "{}", channel.root());
        let resolved = channel.resolve("notes.txt").expect("目标路径应当解析");
        assert!(resolved.inside, "会话目录内的路径不需要审批");
        let (text, truncated) = channel.read_text(&resolved.path).expect("目标读取应当成功");
        assert_eq!(text, "远端内容");
        assert!(!truncated);
        // This machine's copy is untouched and was never the answer.
        assert_eq!(std::fs::read_to_string(&decoy).unwrap(), "本机内容");
    });
    drop(decoy_dir);
}

#[test]
fn a_path_outside_the_conversation_is_reported_as_outside_by_the_target() {
    let fixture = target("outside");
    remote::with_fixture_target(&fixture, |home| {
        let root = std::path::Path::new(home).join("project");
        let outside = std::path::Path::new(home).join("secret");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        write_target_file(home, "secret/keys.txt", "目标机密");
        let channel = TargetChannel::open(fixture.clone(), &root.display().to_string(), &[]).unwrap();
        let inside = channel.resolve("nested/deep.txt").unwrap();
        assert!(inside.inside, "会话目录下的新路径属于会话目录");
        assert!(inside.path.starts_with(channel.root()), "{} 不在 {} 之下", inside.path, channel.root());
        let escaped = channel.resolve("../secret/keys.txt").unwrap();
        assert!(!escaped.inside, "目录外的路径必须由审批决定，不能直接提供");
        assert!(escaped.path.ends_with("/secret/keys.txt"), "{}", escaped.path);
        // The additional directory of this attempt is part of what may be served.
        let channel = TargetChannel::open(
            fixture.clone(),
            &root.display().to_string(),
            &[outside.display().to_string()],
        )
        .unwrap();
        let shared = channel.resolve(outside.join("keys.txt").display().to_string().as_str()).unwrap();
        assert!(shared.inside, "additionalDirectories 在目标上解析并纳入会话范围");
        // A missing file is the target's refusal, with its own error.
        let missing = channel.resolve("project/absent.txt").unwrap();
        assert!(channel.read_text(&missing.path).is_err(), "目标拒绝读取不存在的文件");
    });
}

#[test]
fn a_target_write_replaces_the_targets_file_and_leaves_this_machine_alone() {
    let fixture = target("write");
    let (decoy_dir, decoy) = local_decoy("report.md", "本机原文");
    remote::with_fixture_target(&fixture, |home| {
        let root = std::path::Path::new(home).join("project");
        std::fs::create_dir_all(&root).unwrap();
        write_target_file(home, "project/report.md", "旧内容\n第二行");
        let channel = TargetChannel::open(fixture.clone(), &root.display().to_string(), &[]).unwrap();
        let resolved = channel.resolve("report.md").unwrap();
        channel.write_text(&resolved.path, "新内容\n替换后").expect("目标写入应当成功");
        // The target's copy changed; the same-named local file did not.
        assert_eq!(std::fs::read_to_string(root.join("report.md")).unwrap(), "新内容\n替换后");
        assert_eq!(std::fs::read_to_string(&decoy).unwrap(), "本机原文");
        let (text, _) = channel.read_text(&resolved.path).unwrap();
        assert_eq!(text, "新内容\n替换后");
        // A parent directory that does not exist is the target's refusal: the
        // write never invents one here either.
        let fresh = channel.resolve("new/added.txt").unwrap();
        assert!(channel.write_text(&fresh.path, "x").is_err());
        assert!(!root.join("new/added.txt").exists());
    });
    drop(decoy_dir);
}

#[test]
fn the_target_lists_its_own_files_for_the_mention_list() {
    let fixture = target("list");
    remote::with_fixture_target(&fixture, |home| {
        let root = std::path::Path::new(home).join("project");
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join("src/main.rs"), "fn main() {}").unwrap();
        std::fs::write(root.join("README.md"), "# project").unwrap();
        std::fs::write(root.join(".git/config"), "ignored").unwrap();
        let channel = TargetChannel::open(fixture.clone(), &root.display().to_string(), &[]).unwrap();
        let (files, truncated) = channel.list_files(50).unwrap();
        assert!(!truncated);
        assert!(files.contains(&"src/main.rs".to_owned()), "{files:?}");
        assert!(files.contains(&"README.md".to_owned()), "{files:?}");
        assert!(!files.iter().any(|file| file.starts_with(".git/")), "版本库元数据不在 @ 列表中：{files:?}");
        // The bound is the target's own: a smaller limit truncates there.
        let (few, truncated) = channel.list_files(1).unwrap();
        assert_eq!(few.len(), 1);
        assert!(truncated);
    });
}

#[test]
fn a_target_terminal_runs_through_the_fixed_wrapper_and_reports_its_exit() {
    let fixture = target("terminal");
    remote::with_fixture_target(&fixture, |home| {
        let root = std::path::Path::new(home).join("project");
        std::fs::create_dir_all(&root).unwrap();
        let channel = TargetChannel::open(fixture.clone(), &root.display().to_string(), &[]).unwrap();
        // A program with arguments: the wrapper runs it in the target directory.
        let mut command = channel.command(&root.display().to_string(), "sh", &["-c".into(), "pwd -P; echo done".into()], false);
        let output = command.stdout(Stdio::piped()).stderr(Stdio::piped()).output().unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(output.status.success());
        assert!(stdout.contains("done"), "{stdout}");
        #[cfg(not(windows))]
        assert!(stdout.contains(root.to_str().unwrap()), "命令应当在目标目录中运行：{stdout}");
        // Git for Windows reports the physical POSIX path, e.g. /c/Users/...
        #[cfg(windows)]
        assert_eq!(stdout.lines().next(), Some(channel.root()), "命令应当在目标目录中运行：{stdout}");
        // A shell line is the agent's own single string: it runs as one command.
        let mut shell = channel.command(&root.display().to_string(), "printf '%s' \"$((1 + 2))\"", &[], true);
        let output = shell.stdout(Stdio::piped()).stderr(Stdio::piped()).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&output.stdout), "3");
        // A non-zero exit is the command's own status, not a transport failure.
        let mut failing = channel.command(&root.display().to_string(), "sh", &["-c".into(), "exit 7".into()], false);
        let status = failing.stdout(Stdio::null()).stderr(Stdio::null()).status().unwrap();
        assert_eq!(status.code(), Some(7));
    });
}

#[test]
fn a_target_terminal_leaves_no_process_behind_and_sees_no_local_token() {
    let fixture = target("isolation");
    let (decoy_dir, _decoy) = local_decoy("env.txt", "本机");
    // A token this process holds must never reach what runs "there".
    std::env::set_var(crate::secrets::session::ENV, "local-broker-token-must-not-travel");
    remote::with_fixture_target(&fixture, |home| {
        let root = std::path::Path::new(home).join("project");
        std::fs::create_dir_all(&root).unwrap();
        let channel = TargetChannel::open(fixture.clone(), &root.display().to_string(), &[]).unwrap();
        let mut echo = channel.command(
            &root.display().to_string(),
            "sh",
            &["-c".into(), format!("printf '%s' \"${{{}}}\"", crate::secrets::session::ENV)],
            false,
        );
        let output = echo.stdout(Stdio::piped()).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&output.stdout), "", "目标进程不得看到本机会话 token");
        // A long-running command can be stopped and leaves nothing running.
        let mut sleeper = channel.command(&root.display().to_string(), "sleep", &["30".into()], false);
        let mut sleeper = sleeper.stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
        std::thread::sleep(Duration::from_millis(150));
        #[cfg(unix)]
        let pid = sleeper.id();
        let _ = sleeper.kill();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Ok(Some(_)) = sleeper.try_wait() {
                break;
            }
            assert!(Instant::now() < deadline, "终端进程未在终止后退出");
            std::thread::sleep(Duration::from_millis(20));
        }
        // Windows verifies the actual child handle above. A native PID is
        // not a Git Bash PID. Only POSIX can probe the exec'd process by PID.
        #[cfg(unix)]
        {
            let probe = std::process::Command::new("sh")
                .arg("-c")
                .arg(format!("! kill -0 {pid} 2>/dev/null"))
                .status()
                .unwrap();
            assert!(probe.success(), "终端进程结束之后不得残留：{pid}");
        }
    });
    std::env::remove_var(crate::secrets::session::ENV);
    drop(decoy_dir);
}

#[test]
fn two_target_conversations_stay_apart() {
    // Two conversations on the same target, each with its own directory: the
    // first only ever sees its own files, and the other directory needs the
    // user's approval.
    let shared = target("pair");
    remote::with_fixture_target(&shared, |home| {
        let root = std::path::Path::new(home).join("first");
        let other = std::path::Path::new(home).join("second");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        write_target_file(home, "first/a.txt", "A");
        write_target_file(home, "second/b.txt", "B");
        let channel = TargetChannel::open(shared.clone(), &root.display().to_string(), &[]).unwrap();
        let (files, _) = channel.list_files(10).unwrap();
        assert_eq!(files, vec!["a.txt".to_owned()], "第一个会话只列出自己的文件");
        let sibling = channel.resolve(&other.join("b.txt").display().to_string()).unwrap();
        assert!(!sibling.inside, "另一会话的目录在会话之外，需要审批");
        let other_channel = TargetChannel::open(shared.clone(), &other.display().to_string(), &[]).unwrap();
        let (other_files, _) = other_channel.list_files(10).unwrap();
        assert_eq!(other_files, vec!["b.txt".to_owned()], "第二个会话只列出自己的文件");
    });
}

#[test]
fn a_target_that_cannot_answer_is_not_a_channel() {
    // An unusable target row is refused before any command runs: no channel is
    // opened, so nothing is published for it and no local path can stand in.
    let mut missing = target("unreachable");
    missing.name = String::new();
    match TargetChannel::open(missing, "/srv/project", &[]) {
        Ok(_) => panic!("无法验证的目标不得成为通道"),
        Err(error) => assert!(!error.is_empty()),
    }
}
