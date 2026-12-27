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
        environment: None,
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
        environment: None,
    };
    let claude = plan(&db, &Registry::builtins(), directory.path(), claude_request).unwrap();
    let command = claude.cli_args.last().unwrap();
    assert!(command.contains("claude"), "adapter command was not used: {command}");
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

