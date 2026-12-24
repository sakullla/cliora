use super::*;
#[cfg(unix)]
use super::super::tests::{with_local_transport, with_local_transport_and_spawns};

#[cfg(unix)]
fn upload_target_with(host: &str) -> RemoteTarget {
    RemoteTarget {
        id: host.into(),
        name: host.into(),
        host: host.into(),
        port: 22,
        user: "root".into(),
        auth_method: "key".into(),
        identity_file: None,
        ssh_config: None,
        default_path: None,
        enabled: true,
        created_at: 0,
        updated_at: 0,
    }
}

#[cfg(unix)]
fn upload_database(
    target: &RemoteTarget,
    project_path: &str,
) -> (crate::database::Database, RemoteTarget) {
    let database = crate::database::Database::open(Path::new(":memory:")).unwrap();
    database
        .update_preferences(|preferences| preferences.remote_ssh_enabled = true)
        .unwrap();
    let saved = crate::remote::save_target(&database, target.clone()).unwrap();
    crate::remote::save_project(
        &database,
        crate::remote::RemoteProject {
            id: "fixture-project".into(),
            target_id: saved.id.clone(),
            name: "fixture".into(),
            path: project_path.into(),
            preferred_tool: None,
            updated_at: 0,
        },
    )
    .unwrap();
    (database, saved)
}

#[test]
fn upload_directory_accepts_posix_and_windows_paths_and_rejects_invalid() {
    assert_eq!(
        upload_directory("/srv/demo").unwrap(),
        "/srv/demo/.cliora/uploads"
    );
    assert_eq!(
        upload_directory("/srv/demo/").unwrap(),
        "/srv/demo/.cliora/uploads"
    );
    assert_eq!(
        upload_directory("/srv/my project").unwrap(),
        "/srv/my project/.cliora/uploads"
    );
    assert_eq!(
        upload_directory("C:\\Users\\Alice\\My App").unwrap(),
        "C:\\Users\\Alice\\My App\\.cliora\\uploads"
    );
    assert_eq!(
        upload_directory("C:\\Users\\Alice\\My App\\").unwrap(),
        "C:\\Users\\Alice\\My App\\.cliora\\uploads"
    );
    assert!(upload_directory("~/demo").is_err());
    assert!(upload_directory("$HOME/demo").is_err());
    assert!(upload_directory("/srv/demo\nhidden").is_err());
    assert!(upload_directory("\\\\server\\share\\demo").is_err());
    assert!(upload_directory("").is_err());
}

#[test]
fn local_input_precheck_rejects_directories_and_unreadable_files() {
    let fixture = tempfile::tempdir().unwrap();
    let file = fixture.path().join("readable.txt");
    std::fs::write(&file, "body").unwrap();
    let (name, size) = precheck_local_file(&file.to_string_lossy()).unwrap();
    assert_eq!(name, "readable.txt");
    assert_eq!(size, 4);

    let directory = fixture.path().join("folder");
    std::fs::create_dir(&directory).unwrap();
    let error = precheck_local_file(&directory.to_string_lossy())
        .unwrap_err()
        .to_string();
    assert!(error.contains("目录"), "{error}");

    let missing = fixture.path().join("absent.txt");
    let error = precheck_local_file(&missing.to_string_lossy())
        .unwrap_err()
        .to_string();
    assert!(error.contains("不存在"), "{error}");

    let error = precheck_local_file("control\ncharacter.txt")
        .unwrap_err()
        .to_string();
    assert!(error.contains("无效"), "{error}");

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let secret = fixture.path().join("secret.txt");
        std::fs::write(&secret, "body").unwrap();
        std::fs::set_permissions(&secret, std::fs::Permissions::from_mode(0o000)).unwrap();
        let error = precheck_local_file(&secret.to_string_lossy())
            .unwrap_err()
            .to_string();
        assert!(error.contains("不可读"), "{error}");
        std::fs::set_permissions(&secret, std::fs::Permissions::from_mode(0o644)).unwrap();
    }
}

#[test]
fn recycle_path_validation_supports_posix_and_windows_and_rejects_root_or_traversal() {
    assert!(validate_recorded_path("/srv/demo/.cliora/uploads/report.pdf").is_ok());
    assert!(validate_recorded_path("/srv/my project/.cliora/uploads/it's (1).txt").is_ok());
    assert!(validate_recorded_path("C:\\Users\\Alice\\proj\\.cliora\\uploads\\report.pdf").is_ok());
    for invalid in [
        "srv/relative.txt",
        "~/uploads/a.txt",
        "$HOME/uploads/a.txt",
        "/srv/demo/.cliora/uploads/new\nline.txt",
        "",
        "/root-level.txt",
        "C:\\root-level.txt",
        "/srv/demo/../escape.txt",
        "\\\\server\\share\\file.txt",
    ] {
        assert!(
            validate_recorded_path(invalid).is_err(),
            "invalid recorded path must be rejected: {invalid}"
        );
    }
}

#[cfg(unix)]
#[test]
fn upload_session_files_lands_via_single_persistent_agent_channel_and_never_overwrites() {
    let fixture = tempfile::tempdir().unwrap();
    let local_one = fixture.path().join("session notes.txt");
    std::fs::write(&local_one, "notes body").unwrap();
    let local_two = fixture.path().join("image.png");
    std::fs::write(&local_two, b"\x89PNG\r\n\x1a\nbody").unwrap();
    let project_root = fixture.path().join("project");
    std::fs::create_dir(&project_root).unwrap();
    let project_path = project_root.to_string_lossy().into_owned();
    let target = upload_target_with(&format!("upload-reuse-{}.invalid", Uuid::new_v4()));
    let (database, target) = upload_database(&target, &project_path);
    let prefix = format!("{}/.cliora/uploads/", project_path.trim_end_matches('/'));

    with_local_transport_and_spawns(&target, |_, spawns| {
        let paths = crate::commands::upload_session_files_core(
            &database,
            "fixture-session",
            "remote:fixture-project",
            &[
                local_one.to_string_lossy().into_owned(),
                local_two.to_string_lossy().into_owned(),
            ],
            &[],
        )
        .unwrap();
        assert_eq!(
            paths,
            [
                format!("{prefix}session notes.txt"),
                format!("{prefix}image.png")
            ]
        );
        assert_eq!(
            std::fs::read(project_root.join(".cliora/uploads/image.png")).unwrap(),
            b"\x89PNG\r\n\x1a\nbody"
        );

        // Uploading the same names again must never overwrite; claims grow -1 suffix.
        let second = crate::commands::upload_session_files_core(
            &database,
            "fixture-session",
            "remote:fixture-project",
            &[
                local_one.to_string_lossy().into_owned(),
                local_two.to_string_lossy().into_owned(),
            ],
            &[],
        )
        .unwrap();
        assert_eq!(
            second,
            [
                format!("{prefix}session notes-1.txt"),
                format!("{prefix}image-1.png")
            ]
        );
        assert_eq!(spawns(), 1, "repeated batch uploads reuse one persistent agent channel");

        let records = crate::remote::upload_records::list_for_session(
            &database,
            &target.id,
            "fixture-session",
        )
        .unwrap();
        assert_eq!(records.len(), 4);

        // A non-remote project key is rejected before anything is touched.
        let error = crate::commands::upload_session_files_core(
            &database,
            "fixture-session",
            "local-project",
            &[local_one.to_string_lossy().into_owned()],
            &[],
        )
        .unwrap_err();
        assert!(error.message.contains("仅远程项目"), "{}", error.message);
    });
}

#[cfg(unix)]
#[test]
fn upload_session_files_failure_records_the_landed_residue_of_the_attempt() {
    let fixture = tempfile::tempdir().unwrap();
    let local_one = fixture.path().join("ok.txt");
    std::fs::write(&local_one, "first body").unwrap();
    let local_two = fixture.path().join("taken.txt");
    std::fs::write(&local_two, "second body").unwrap();
    let project_root = fixture.path().join("project");
    let uploads_directory = project_root.join(".cliora").join("uploads");
    std::fs::create_dir_all(&uploads_directory).unwrap();
    // Pre-fill all 64 claim candidates for taken.txt so the second file exhausts claims
    // AFTER the first file has already been claimed.
    std::fs::write(uploads_directory.join("taken.txt"), "existing").unwrap();
    for i in 1..64 {
        std::fs::write(uploads_directory.join(format!("taken-{i}.txt")), "existing").unwrap();
    }

    let project_path = project_root.to_string_lossy().into_owned();
    let target = upload_target_with(&format!("upload-residue-{}.invalid", Uuid::new_v4()));
    let (database, target) = upload_database(&target, &project_path);

    with_local_transport(&target, |_| {
        let error = crate::commands::upload_session_files_core(
            &database,
            "fixture-session",
            "remote:fixture-project",
            &[
                local_one.to_string_lossy().into_owned(),
                local_two.to_string_lossy().into_owned(),
            ],
            &[],
        )
        .unwrap_err();
        assert!(error.remote.is_some(), "{}", error.message);

        // Both the claimed first file and the unclaimed temp file for the second
        // file must be recorded so session-end cleanup removes every residue.
        let records = crate::remote::upload_records::list_for_session(
            &database,
            &target.id,
            "fixture-session",
        )
        .unwrap();
        assert_eq!(records.len(), 2, "{records:?}");
        assert!(records.iter().any(|r| r.remote_path.ends_with("/ok.txt")));
        assert!(records
            .iter()
            .any(|r| r.remote_path.contains("/.cliora/uploads/.cliora-upload-")));
    });
}

#[cfg(unix)]
#[test]
fn chunked_upload_streams_and_claims_files_cleanly() {
    let fixture = tempfile::tempdir().unwrap();
    let local_one = fixture.path().join("chunked.bin");
    std::fs::write(&local_one, b"hello chunked upload payload").unwrap();
    let project_root = fixture.path().join("project");
    std::fs::create_dir(&project_root).unwrap();
    let project_path = project_root.to_string_lossy().into_owned();
    let target = upload_target_with(&format!("chunked-{}.invalid", Uuid::new_v4()));

    with_local_transport(&target, |_| {
        let landed = upload_chunked_batch(
            &target,
            &project_path,
            &[(
                local_one.to_string_lossy().into_owned(),
                "chunked.bin".into(),
                28,
            )],
        )
        .unwrap();
        assert_eq!(landed.len(), 1);
        assert!(landed[0].remote_path.ends_with("/.cliora/uploads/chunked.bin"));
        assert_eq!(
            std::fs::read(project_root.join(".cliora/uploads/chunked.bin")).unwrap(),
            b"hello chunked upload payload"
        );
    });
}

#[cfg(unix)]
#[test]
fn recovery_after_confirmed_end_removes_only_recorded_paths_and_rows() {
    let fixture = tempfile::tempdir().unwrap();
    let session_a_one = fixture.path().join("a-notes.txt");
    std::fs::write(&session_a_one, "session a body").unwrap();
    let session_b_one = fixture.path().join("b-data.bin");
    std::fs::write(&session_b_one, b"session b body").unwrap();
    let project_root = fixture.path().join("project");
    std::fs::create_dir(&project_root).unwrap();
    let project_path = project_root.to_string_lossy().into_owned();
    let target = upload_target_with(&format!("recovery-{}.invalid", Uuid::new_v4()));
    let (database, target) = upload_database(&target, &project_path);
    let native_uploads = project_root.join(".cliora").join("uploads");
    let uploads_prefix = format!("{}/.cliora/uploads/", project_path.trim_end_matches('/'));

    with_local_transport(&target, |_| {
        let a_paths = crate::commands::upload_session_files_core(
            &database,
            "session-a",
            "remote:fixture-project",
            &[session_a_one.to_string_lossy().into_owned()],
            &[],
        )
        .unwrap();
        let b_paths = crate::commands::upload_session_files_core(
            &database,
            "session-b",
            "remote:fixture-project",
            &[session_b_one.to_string_lossy().into_owned()],
            &[],
        )
        .unwrap();
        assert!(a_paths[0].starts_with(&uploads_prefix) && b_paths[0].starts_with(&uploads_prefix));
        std::fs::write(native_uploads.join("stranger.txt"), "not ours").unwrap();

        crate::commands::recover_session_uploads(&database, &target.id, "session-a").unwrap();
        assert!(!native_uploads.join("a-notes.txt").exists());
        assert!(native_uploads.join("b-data.bin").exists());
        assert!(native_uploads.join("stranger.txt").exists());
        assert!(native_uploads.exists());
        assert!(crate::remote::upload_records::list_for_session(
            &database,
            &target.id,
            "session-a"
        )
        .unwrap()
        .is_empty());
        assert_eq!(
            crate::remote::upload_records::list_for_session(&database, &target.id, "session-b")
                .unwrap()
                .len(),
            1
        );

        crate::commands::recover_session_uploads(&database, &target.id, "unknown-session")
            .unwrap();

        std::fs::remove_file(native_uploads.join("stranger.txt")).unwrap();
        crate::commands::recover_session_uploads(&database, &target.id, "session-b").unwrap();
        assert!(!native_uploads.join("b-data.bin").exists());
        assert!(!native_uploads.exists());
    });
}

#[cfg(unix)]
#[test]
fn pending_upload_sweep_recovers_only_confirmed_absent_sessions() {
    use crate::commands::RemoteSessionPresence;

    let fixture = tempfile::tempdir().unwrap();
    let first = fixture.path().join("first.txt");
    std::fs::write(&first, "first").unwrap();
    let second = fixture.path().join("second.txt");
    std::fs::write(&second, "second").unwrap();
    let project_root = fixture.path().join("project");
    std::fs::create_dir(&project_root).unwrap();
    let project_path = project_root.to_string_lossy().into_owned();
    let target = upload_target_with(&format!("sweep-{}.invalid", Uuid::new_v4()));
    let (database, target) = upload_database(&target, &project_path);
    let native_uploads = project_root.join(".cliora").join("uploads");

    with_local_transport(&target, |_| {
        for (session, file) in [("absent-session", &first), ("live-session", &second)] {
            crate::commands::upload_session_files_core(
                &database,
                session,
                "remote:fixture-project",
                &[file.to_string_lossy().into_owned()],
                &[],
            )
            .unwrap();
        }
        let rows = |session: &str| {
            crate::remote::upload_records::list_for_session(&database, &target.id, session)
                .unwrap()
                .len()
        };
        assert_eq!(rows("absent-session"), 1);
        assert_eq!(rows("live-session"), 1);

        crate::commands::sweep_pending_upload_records(&database, &target, |_, _| {
            RemoteSessionPresence::Unknown
        });
        assert_eq!(rows("absent-session"), 1);
        assert_eq!(rows("live-session"), 1);
        assert!(native_uploads.join("first.txt").exists());

        crate::commands::sweep_pending_upload_records(&database, &target, |_, session| {
            if session == "absent-session" {
                RemoteSessionPresence::Absent
            } else {
                RemoteSessionPresence::Present
            }
        });
        assert_eq!(rows("absent-session"), 0);
        assert!(!native_uploads.join("first.txt").exists());
        assert_eq!(rows("live-session"), 1);
        assert!(native_uploads.join("second.txt").exists());
    });
}

#[cfg(unix)]
#[test]
fn upload_failure_report_never_drops_a_record_error() {
    let fixture = tempfile::tempdir().unwrap();
    let one = fixture.path().join("one.txt");
    std::fs::write(&one, "one").unwrap();
    let two = fixture.path().join("taken.txt");
    std::fs::write(&two, "two").unwrap();
    let project_root = fixture.path().join("project");
    let uploads_directory = project_root.join(".cliora").join("uploads");
    std::fs::create_dir_all(&uploads_directory).unwrap();
    std::fs::write(uploads_directory.join("taken.txt"), "existing").unwrap();
    for i in 1..64 {
        std::fs::write(uploads_directory.join(format!("taken-{i}.txt")), "existing").unwrap();
    }
    let project_path = project_root.to_string_lossy().into_owned();
    let target = upload_target_with(&format!("record-error-{}.invalid", Uuid::new_v4()));
    let (database, target) = upload_database(&target, &project_path);
    let invalid_session = "s".repeat(300);

    with_local_transport(&target, |_| {
        let error = crate::commands::upload_session_files_core(
            &database,
            &invalid_session,
            "remote:fixture-project",
            &[
                one.to_string_lossy().into_owned(),
                two.to_string_lossy().into_owned(),
            ],
            &[],
        )
        .unwrap_err();
        assert!(error.remote.is_some(), "{}", error.message);
        assert!(
            error.message.contains("登记失败残留时出错"),
            "recording failure is not dropped: {}",
            error.message
        );
        assert!(
            crate::remote::upload_records::list_for_target(&database, &target.id)
                .unwrap()
                .is_empty()
        );
    });
}
