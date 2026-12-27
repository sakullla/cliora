//! Shared safe file primitives, against real temporary directories.
use super::*;
use std::fs;

fn root() -> (tempfile::TempDir, PathBuf) {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("project");
    fs::create_dir_all(root.join("src")).unwrap();
    (temp, root)
}

#[test]
fn safe_fs_containment_traversal_links_and_protected_roots() {
    let (temp, root) = root();
    fs::write(root.join("src/a.ts"), "a").unwrap();
    assert!(resolve_within_protected(&root, &root.join("src/a.ts"), &[]).unwrap().inside());
    assert!(resolve_within_protected(&root, &root.join("src/new/b.ts"), &[]).unwrap().inside());
    assert!(resolve_within_protected(&root, &root, &[]).unwrap().inside());
    assert!(!display(&fs::canonicalize(&root).unwrap()).starts_with(r"\\?\"));

    fs::write(temp.path().join("secret.txt"), "s").unwrap();
    assert!(!resolve_within_protected(&root, &root.join("..").join("secret.txt"), &[]).unwrap().inside());
    fs::create_dir_all(temp.path().join("project-other")).unwrap();
    assert!(!resolve_within_protected(&root, &temp.path().join("project-other").join("x"), &[]).unwrap().inside());
    let folded = resolve_within_protected(&root, &root.join("missing").join("..").join("x"), &[]);
    if cfg!(windows) {
        assert_eq!(folded.unwrap(), Resolved::Inside(fs::canonicalize(&root).unwrap().join("x")));
    } else {
        assert!(folded.is_err());
    }

    let outside = temp.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("key.txt"), "k").unwrap();
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
        assert!(!resolve_within_protected(&root, &root.join("link").join("key.txt"), &[]).unwrap().inside());
        assert!(!resolve_within_protected(&root, &root.join("link").join("new.txt"), &[]).unwrap().inside());
    }
    #[cfg(windows)]
    {
        let link = root.join("link");
        let status = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(&link).arg(&outside).stdout(std::process::Stdio::null()).status().unwrap();
        assert!(status.success(), "无法创建联接点");
        assert!(!resolve_within_protected(&root, &link.join("key.txt"), &[]).unwrap().inside());
        let created = resolve_within_protected(&root, &link.join("new.txt"), &[]).unwrap();
        assert!(!created.inside() && within(created.path(), &fs::canonicalize(&outside).unwrap()));
    }

    let data = temp.path().join("cliora-data");
    fs::create_dir_all(&data).unwrap();
    fs::write(data.join("cliora.db"), "db").unwrap();
    let protected = vec![data.clone()];
    assert_eq!(resolve_within_protected(&root, &data.join("cliora.db"), &protected).unwrap_err(), PROTECTED_MESSAGE);
    let nested = root.join("app-data");
    fs::create_dir_all(&nested).unwrap();
    assert!(resolve_within_protected(&root, &nested.join("x"), std::slice::from_ref(&nested)).is_err());
    assert_eq!(resolve_within_protected(&root, &root.join("..").join("cliora-data").join("cliora.db"), &protected).unwrap_err(), PROTECTED_MESSAGE);
    protect(&data);
    assert_eq!(resolve_target(&root, &data.join("cliora.db"), Expect::File).unwrap_err(), PROTECTED_MESSAGE);
    assert!(is_protected(&fs::canonicalize(&data).unwrap(), &protected_roots()));
}

#[test]
fn safe_fs_refuses_relative_devices_streams_and_wrong_kinds() {
    let (temp, root) = root();
    fs::write(root.join("src/a.ts"), "a").unwrap();
    fs::write(temp.path().join("outside.txt"), "o").unwrap();
    fs::create_dir_all(temp.path().join("outside-dir")).unwrap();

    assert!(resolve_within_protected(&root, Path::new("src/a.ts"), &[]).is_err());
    assert!(resolve_within_protected(&root, Path::new(""), &[]).is_err());
    #[cfg(windows)]
    {
        for path in [r"\\.\COM1", r"\\.\PhysicalDrive0", r"\\?\C:\Windows\win.ini", r"\\server\share\x.txt", r"C:relative.txt"] {
            assert!(resolve_within_protected(&root, Path::new(path), &[]).is_err(), "{path}");
        }
        assert!(resolve_within_protected(&root, &root.join("src").join("a.ts:hidden"), &[]).is_err());
        for name in ["NUL", "con.txt", "COM1", "lpt9.log"] {
            assert!(resolve_within_protected(&root, &root.join(name), &[]).is_err(), "{name}");
        }
    }
    #[cfg(unix)]
    {
        for expect in [Expect::File, Expect::FileOrNew, Expect::Directory] {
            assert!(resolve_target_protected(&root, Path::new("/dev/null"), expect, &[]).is_err());
        }
        let fifo = root.join("inside.fifo");
        assert!(std::process::Command::new("mkfifo").arg(&fifo).status().unwrap().success());
        assert!(resolve_target_protected(&root, &fifo, Expect::File, &[]).is_err());
    }

    assert!(resolve_target_protected(&root, &root.join("src/a.ts"), Expect::File, &[]).unwrap().inside());
    assert!(resolve_target_protected(&root, &temp.path().join("outside-dir"), Expect::File, &[]).unwrap_err().contains("普通文件"));
    assert!(resolve_target_protected(&root, &temp.path().join("outside.txt"), Expect::Directory, &[]).unwrap_err().contains("目录"));
    assert!(resolve_target_protected(&root, &temp.path().join("missing.txt"), Expect::File, &[]).unwrap_err().contains("不存在"));
    assert!(resolve_target_protected(&root, &temp.path().join("outside.txt").join("x"), Expect::FileOrNew, &[]).is_err());
}

#[test]
fn safe_fs_bounded_text_read_and_atomic_write() {
    let (_temp, root) = root();
    let file = root.join("src").join("lines.txt");
    fs::write(&file, "one\ntwo\r\nthree\nfour").unwrap();
    assert_eq!(read_text(&file, Some(2), Some(2), MAX_READ_BYTES).unwrap(), "two\r\nthree\n");
    assert!(read_text(&file, None, None, 4).is_err());
    assert!(read_text(&root.join("src"), None, None, MAX_READ_BYTES).unwrap_err().contains("普通文件"));
    let binary = root.join("bin.dat");
    fs::write(&binary, [0xff, 0xfe, 0x00]).unwrap();
    assert!(read_text(&binary, None, None, MAX_READ_BYTES).unwrap_err().contains("UTF-8"));

    let target = root.join("src").join("a.ts");
    fs::write(&target, "old\n").unwrap();
    assert_eq!(write_text_atomic(&target, "new\n").unwrap(), WriteOutcome { old: Some("old\n".into()), existed: true, old_omitted: false });
    assert_eq!(fs::read_to_string(&target).unwrap(), "new\n");
    let created = root.join("src").join("deep").join("b.ts");
    assert_eq!(write_text_atomic(&created, "b").unwrap(), WriteOutcome { old: None, existed: false, old_omitted: false });
    assert_eq!(write_text_atomic(&binary, "t").unwrap(), WriteOutcome { old: None, existed: true, old_omitted: true });
    assert!(write_text_atomic(&root.join("src"), "x").is_err());

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let run = root.join("run.sh");
        fs::write(&run, "#!/bin/sh\n").unwrap();
        fs::set_permissions(&run, fs::Permissions::from_mode(0o750)).unwrap();
        write_text_atomic(&run, "#!/bin/sh\necho hi\n").unwrap();
        assert_eq!(fs::metadata(&run).unwrap().permissions().mode() & 0o777, 0o750);
    }
}
