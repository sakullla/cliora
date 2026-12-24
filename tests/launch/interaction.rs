//! Launch interaction routing: how a local new session decides between the
//! terminal and an ACP conversation, and what it refuses before a worktree or a
//! process exists.
use super::*;
use crate::adapters::{AcpOrigin, CliAdapter, LaunchForm};
use crate::native::adapter::Installation;

fn fixture_installation(home: &Path, name: &str) -> (Installation, PathBuf) {
    let directory = home.join("bin");
    std::fs::create_dir_all(&directory).unwrap();
    let suffix = if cfg!(windows) { ".exe" } else { "" };
    let program = directory.join(format!("{name}{suffix}"));
    std::fs::write(&program, b"fixture").unwrap();
    (
        Installation {
            path: program.display().to_string(),
            version: Some("2.7.0".into()),
            source: "test_fixture",
            status: "available",
            detail: None,
        },
        program,
    )
}

fn request(tool: &str) -> LaunchRequest {
    LaunchRequest {
        tool_id: tool.into(),
        project_id: None,
        session_id: None,
        directory: None,
        initial_prompt: None,
        mode: LaunchMode::Normal,
        resume_latest: false,
        remote_intent: None,
        agent: None,
        session_options: None,
        interaction: None,
    }
}

#[test]
fn copilot_and_goose_use_the_selected_native_acp_program_and_login_flow() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("app.db")).unwrap();
    // Login plans need an external terminal even on headless Linux.
    // The plan is inspected only, so no process is launched.
    set_custom_terminal(
        &db,
        std::env::current_exe().unwrap().display().to_string(),
        vec!["{script}".into()],
    )
    .unwrap();
    set_interaction(&db, "acp").unwrap();
    for (id, version, args, login) in [
        ("copilot", "1.0.129", vec!["--acp", "--stdio"], "login"),
        ("goose", "1.64.0", vec!["acp"], "configure"),
    ] {
        let (mut installation, program) = fixture_installation(temp.path(), id);
        installation.version = Some(version.into());
        let registry = Registry::builtins().with_fixture_installation_at(id, version, installation.path.clone());
        let adapter = registry.get(id).unwrap();
        let (mode, command) = resolve_interaction(
            &db, &request(id), LaunchForm::Terminal, adapter, temp.path(), &installation, Some(version),
        ).unwrap();
        assert_eq!(mode, InteractionMode::Acp);
        let command = command.unwrap();
        assert_eq!(command.program, program);
        assert_eq!(command.args, args);
        assert_eq!(command.origin, AcpOrigin::Native.as_str());
        let plan = login_plan(&db, &registry, temp.path(), id, None).unwrap();
        assert_eq!(plan.terminal, TerminalId::Custom);
        assert_eq!(plan.executable, program);
        assert_eq!(plan.cli_args, [login]);
        assert_eq!(plan.interaction, InteractionMode::Terminal);
    }
}

#[test]
fn kimi_uses_its_declared_device_login_in_the_workbench() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("app.db")).unwrap();
    let registry = Registry::builtins().with_fixture_installation("kimi_code", "2.7.2");
    let mut login = LaunchEnvelope::from(request("kimi_code"));
    login.request.interaction = Some(InteractionMode::Terminal);
    login.request.directory = Some(temp.path().display().to_string());
    login.acp_terminal_login = true;
    let plan = plan_envelope(&db, &registry, temp.path(), login).unwrap();
    assert_eq!(plan.terminal, TerminalId::Workbench);
    assert_eq!(plan.cli_args, ["acp", "--login"]);
}

/// The login confirmation reads the same plan the launch runs: the program comes
/// from the selected installation, the arguments stay one array, and the
/// directory and host are the ones confirmed.
#[test]
fn the_terminal_login_preview_names_the_program_arguments_directory_and_target() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("app.db")).unwrap();
    let (installation, program) = fixture_installation(temp.path(), "kimi");
    let mut registry = Registry::builtins();
    registry.fixture_installations.insert("kimi_code".into(), vec![installation]);
    let directory = temp.path().join("work/demo");
    std::fs::create_dir_all(&directory).unwrap();
    let mut login = LaunchEnvelope::from(request("kimi_code"));
    login.request.interaction = Some(InteractionMode::Terminal);
    login.request.directory = Some(directory.display().to_string());
    login.worktree_intent = WorktreeIntent::Given;
    login.acp_terminal_login = true;
    let plan = plan_envelope(&db, &registry, temp.path(), login).unwrap();
    let preview = plan.preview(true);
    assert_eq!(preview.program, program.display().to_string(), "程序来自所选安装");
    assert_eq!(preview.args, ["acp", "--login"], "参数保持数组，不拼成 shell 命令");
    assert_eq!(preview.directory, std::fs::canonicalize(&directory).unwrap().display().to_string(), "目录就是确认并启动的目录");
    assert_eq!(preview.host, "local");
    assert!(preview.login);
    assert_eq!(preview.interaction, InteractionMode::Terminal);
    assert_eq!(preview.terminal, TerminalId::Workbench);
}

/// A preview reads what would run; it never creates a worktree, so the one
/// intent that would is refused before anything is planned or written.
#[test]
fn a_preview_refuses_the_intent_that_would_create_a_worktree() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("app.db")).unwrap();
    let registry = Registry::builtins().with_fixture_installation("kimi_code", "2.7.2");
    let mut login = LaunchEnvelope::from(request("kimi_code"));
    login.request.interaction = Some(InteractionMode::Terminal);
    login.request.directory = Some(temp.path().display().to_string());
    login.acp_terminal_login = true;
    let plan = plan_envelope(&db, &registry, temp.path(), login).unwrap();
    assert!(preview_only(&plan, true, WorktreeIntent::Given).is_ok());
    for intent in [WorktreeIntent::Explicit, WorktreeIntent::Preference, WorktreeIntent::PrepareRetry] {
        let refused = preview_only(&plan, true, intent).unwrap_err();
        assert!(refused.contains("worktree"), "{refused}");
    }
    // The arguments the confirmation shows stay one array, so a value with a
    // space is not read as two arguments.
    let preview = preview_only(&plan, true, WorktreeIntent::Given).unwrap();
    assert!(preview.args.iter().all(|argument| !argument.is_empty()));
    assert_eq!(serde_json::to_string(&preview.args).unwrap(), r#"["acp","--login"]"#);
}

#[test]
fn a_stored_interaction_reads_as_terminal_until_it_is_changed() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("app.db")).unwrap();
    // An installation from before this field existed keeps the terminal.
    assert_eq!(interaction_preference(&db).unwrap(), (InteractionMode::Terminal, None));
    assert_eq!(settings(&db).unwrap().interaction, InteractionMode::Terminal);
    assert!(settings(&db).unwrap().interaction_error.is_none());

    let saved = set_interaction(&db, "acp").unwrap();
    assert_eq!(saved.interaction, InteractionMode::Acp);
    assert_eq!(interaction_preference(&db).unwrap().0, InteractionMode::Acp);
    assert_eq!(set_interaction(&db, "terminal").unwrap().interaction, InteractionMode::Terminal);

    // An unknown value is refused before writing, so the row keeps its value.
    assert!(set_interaction(&db, "chat").is_err());
    assert_eq!(interaction_preference(&db).unwrap().0, InteractionMode::Terminal);

    // A row written by something else reads as the terminal and says so.
    write_setting(&db, INTERACTION_KEY, "\"chat\"").unwrap();
    let (mode, error) = interaction_preference(&db).unwrap();
    assert_eq!(mode, InteractionMode::Terminal);
    assert_eq!(error.as_deref(), Some(INTERACTION_FORMAT));
    assert_eq!(settings(&db).unwrap().interaction_error.as_deref(), Some(INTERACTION_FORMAT));
}

#[test]
fn a_conversation_is_chosen_only_for_a_local_new_session() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("app.db")).unwrap();
    let home = temp.path();
    let (installation, program) = fixture_installation(home, "opencode");
    let adapter: &dyn CliAdapter = &crate::adapters::OPENCODE;
    set_interaction(&db, "acp").unwrap();

    // The stored preference decides a plain new session.
    let (mode, command) = resolve_interaction(
        &db, &request("open_code"), LaunchForm::Terminal, adapter, home, &installation, Some("2.7.0"),
    )
    .unwrap();
    assert_eq!(mode, InteractionMode::Acp);
    let command = command.expect("ACP 启动必须解析出入口");
    assert_eq!(command.program, program, "必须使用所选安装里的入口");
    assert_eq!(command.args, ["acp"]);
    assert_eq!(command.origin, AcpOrigin::Native.as_str());

    // An explicit terminal is how a failed ACP start retries in the same
    // directory without changing the setting.
    let mut retry = request("open_code");
    retry.interaction = Some(InteractionMode::Terminal);
    let (mode, command) = resolve_interaction(
        &db, &retry, LaunchForm::Terminal, adapter, home, &installation, Some("2.7.0"),
    )
    .unwrap();
    assert_eq!(mode, InteractionMode::Terminal);
    assert!(command.is_none());

    // A resumed record and a latest-session resume belong to the terminal
    // launch: they continue an existing CLI conversation, so the stored
    // preference falls back instead of refusing to open the record at all.
    let mut resumed = request("open_code");
    resumed.session_id = Some("native-1".into());
    let (mode, command) = resolve_interaction(
        &db, &resumed, LaunchForm::Terminal, adapter, home, &installation, Some("2.7.0"),
    )
    .unwrap();
    assert_eq!(mode, InteractionMode::Terminal);
    assert!(command.is_none());

    let mut latest = request("open_code");
    latest.resume_latest = true;
    let (mode, command) = resolve_interaction(
        &db, &latest, LaunchForm::Terminal, adapter, home, &installation, Some("2.7.0"),
    )
    .unwrap();
    assert_eq!(mode, InteractionMode::Terminal);
    assert!(command.is_none());

    // A YOLO conversation follows the entry's own declaration: OpenCode
    // declares the client form, so Cliora approves and the entry's arguments
    // stay exactly the declared ones.
    let mut yolo = request("open_code");
    yolo.mode = LaunchMode::Yolo;
    let (mode, command) = resolve_interaction(
        &db, &yolo, LaunchForm::Terminal, adapter, home, &installation, Some("2.7.0"),
    )
    .unwrap();
    assert_eq!(mode, InteractionMode::Acp);
    let command = command.expect("YOLO 的 ACP 启动必须解析出入口");
    assert_eq!(command.args, ["acp"]);
    assert_eq!(command.yolo, Some(crate::adapters::AcpYolo::Client));
    assert!(command.yolo_mode.is_none());
    // A YOLO terminal launch is unaffected by the stored preference.
    yolo.interaction = Some(InteractionMode::Terminal);
    assert_eq!(
        resolve_interaction(&db, &yolo, LaunchForm::Terminal, adapter, home, &installation, Some("2.7.0"))
            .unwrap()
            .0,
        InteractionMode::Terminal
    );

    let mut agent = request("open_code");
    agent.agent = Some("reviewer".into());
    let failure = resolve_interaction(
        &db, &agent, LaunchForm::Terminal, adapter, home, &installation, Some("2.7.0"),
    )
    .unwrap_err();
    assert!(failure.message.contains("Agent"), "{}", failure.message);

    let mut options = request("open_code");
    options.session_options = Some([("model".to_string(), "a".to_string())].into_iter().collect());
    assert!(resolve_interaction(
        &db, &options, LaunchForm::Terminal, adapter, home, &installation, Some("2.7.0"),
    )
    .is_err());

    // A desktop application keeps its own path, and asking for a conversation
    // is an explicit refusal rather than a silent terminal launch.
    let mut desktop = request("open_code");
    desktop.interaction = Some(InteractionMode::Acp);
    let failure = resolve_interaction(
        &db, &desktop, LaunchForm::Desktop, adapter, home, &installation, Some("2.7.0"),
    )
    .unwrap_err();
    assert!(failure.message.contains("桌面应用"), "{}", failure.message);
    assert_eq!(
        resolve_interaction(
            &db, &request("open_code"), LaunchForm::Desktop, adapter, home, &installation, Some("2.7.0"),
        )
        .unwrap().0,
        InteractionMode::Terminal
    );
}

/// The stored preference decides a *new* session only. An existing record and a
/// history resume are terminal conversations, so they must keep planning a
/// terminal launch while the preference says ACP, or every old tab would be
/// unopenable.
#[test]
fn a_stored_conversation_preference_still_plans_existing_records_as_terminals() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("app.db")).unwrap();
    let home = temp.path();
    let (installation, _program) = fixture_installation(home, "opencode");
    let mut registry = Registry::builtins();
    registry.fixture_installations.insert("open_code".into(), vec![installation.clone()]);
    set_interaction(&db, "acp").unwrap();

    // A saved terminal tab: the restore worker plans it with its own
    // interaction, which is the terminal.
    let mut saved = request("open_code");
    saved.session_id = Some("native-1".into());
    saved.interaction = Some(InteractionMode::Terminal);
    let plan = plan_history_context(&db, &registry, home, saved, home, None)
        .expect("既有终端记录必须仍能规划");
    assert_eq!(plan.interaction, InteractionMode::Terminal);
    assert!(plan.acp.is_none(), "终端恢复不得解析 ACP 入口");
    assert_eq!(plan.resume_native_id.as_deref(), Some("native-1"));

    // A history resume plans the same way; the preference never leaks into it.
    let mut history = request("open_code");
    history.session_id = Some("native-2".into());
    let plan = plan_history_context(&db, &registry, home, history, home, None)
        .expect("历史续聊必须仍能规划");
    assert_eq!(plan.interaction, InteractionMode::Terminal);
    assert!(plan.acp.is_none());

    // A new session still follows the preference: the fallback above is about
    // records, not about the setting.
    let plan = plan_history_context(&db, &registry, home, request("open_code"), home, None).unwrap();
    assert_eq!(plan.interaction, InteractionMode::Acp);
    assert!(plan.acp.is_some());
}

#[test]
fn the_selected_installation_wins_over_another_copy() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("app.db")).unwrap();
    let home = temp.path();
    // Two installations of the same executable: an older one on the adapter's
    // own directory and the one the user selected elsewhere.
    let (older, older_program) = fixture_installation(home, "kimi");
    let selected_directory = home.join("selected");
    std::fs::create_dir_all(&selected_directory).unwrap();
    let suffix = if cfg!(windows) { ".exe" } else { "" };
    let selected_program = selected_directory.join(format!("kimi{suffix}"));
    std::fs::write(&selected_program, b"fixture").unwrap();
    std::fs::write(&older_program, b"fixture").unwrap();
    let selected = Installation { path: selected_program.display().to_string(), ..older };

    let adapter: &dyn CliAdapter = &crate::adapters::KIMI_CODE;
    let mut wanted = request("kimi_code");
    wanted.interaction = Some(InteractionMode::Acp);
    let (mode, command) = resolve_interaction(
        &db, &wanted, LaunchForm::Terminal, adapter, home, &selected, Some("2.7.0"),
    )
    .unwrap();
    assert_eq!(mode, InteractionMode::Acp);
    assert_eq!(
        command.unwrap().program,
        selected_program,
        "命中程序必须来自所选安装，而不是搜索到的另一份"
    );
}

#[test]
fn a_version_outside_the_line_is_refused_with_the_shared_wording() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("app.db")).unwrap();
    let home = temp.path();
    let (installation, _program) = fixture_installation(home, "kimi");
    let adapter: &dyn CliAdapter = &crate::adapters::KIMI_CODE;
    let mut wanted = request("kimi_code");
    wanted.interaction = Some(InteractionMode::Acp);

    let failure = resolve_interaction(
        &db, &wanted, LaunchForm::Terminal, adapter, home, &installation, Some("1.52.0"),
    )
    .unwrap_err();
    assert_eq!(failure.stage, LaunchStage::Tool);
    assert!(failure.message.contains("无法以 ACP 对话启动"), "{}", failure.message);
    assert!(failure.message.contains("旧版 Kimi CLI"), "{}", failure.message);
    assert!(
        failure.message.contains(crate::adapters::ACP_VERSION_OUT_OF_RANGE),
        "越界文案必须来自共享常量：{}",
        failure.message
    );

    // An unverified version never satisfies a declared line either.
    let failure = resolve_interaction(
        &db, &wanted, LaunchForm::Terminal, adapter, home, &installation, None,
    )
    .unwrap_err();
    assert!(failure.message.contains(crate::adapters::ACP_VERSION_OUT_OF_RANGE));
}

#[test]
fn every_registered_acp_entry_declares_the_client_yolo_form() {
    // YOLO over ACP is the client form for every agent except Antigravity,
    // which declares its verified native `--dangerously-skip-permissions`
    // launch argument as `AcpYolo::Args` so `toggles_at_runtime()` stays false
    // and `apply_acp_yolo` remains the single owner of the flag.
    let registry = Registry::builtins();
    let entries: Vec<(&str, crate::adapters::AcpEntry)> = registry
        .iter()
        .filter_map(|adapter| adapter.acp().entry.map(|entry| (adapter.id(), entry)))
        .collect();
    assert_eq!(entries.len(), registry.iter().count(), "{:?}", entries.iter().map(|(id, _)| *id).collect::<Vec<_>>());
    let mut client_count = 0usize;
    for (id, entry) in &entries {
        if *id == "antigravity" {
            assert_eq!(
                entry.yolo,
                Some(crate::adapters::AcpYolo::Args { args: &["--dangerously-skip-permissions"] }),
                "antigravity 必须通过 AcpYolo::Args 声明原生 --dangerously-skip-permissions"
            );
        } else {
            assert_eq!(entry.yolo, Some(crate::adapters::AcpYolo::Client), "{id} 必须声明 Client 型 YOLO");
            client_count += 1;
        }
    }
    assert_eq!(client_count, entries.len() - 1);
    // The registry publishes the declaration, so the UI reads it instead of a CLI id.
    let descriptors = serde_json::to_value(registry.descriptors()).unwrap();
    let published = descriptors
        .as_array()
        .unwrap()
        .iter()
        .filter(|descriptor| descriptor["acp"]["entry"].is_object())
        .inspect(|descriptor| {
            let expected = if descriptor["id"].as_str() == Some("antigravity") {
                serde_json::json!({ "kind": "args", "args": ["--dangerously-skip-permissions"] })
            } else {
                serde_json::json!({ "kind": "client" })
            };
            assert_eq!(descriptor["acp"]["entry"]["yolo"], expected);
        })
        .count();
    assert_eq!(published, entries.len());
}

#[test]
fn a_yolo_conversation_applies_the_entry_declaration_or_states_why_not() {
    let base = AcpCommand {
        program: PathBuf::from("agent"),
        args: vec!["acp".into()],
        environment: Vec::new(),
        remove_environment: Vec::new(),
        origin: "native",
        yolo: None,
        yolo_mode: None,
    };
    // A normal launch never consults the declaration.
    assert!(apply_acp_yolo(base.clone(), LaunchMode::Normal).is_ok());
    // No declaration: the reason is stated, nothing starts.
    let failure = apply_acp_yolo(base.clone(), LaunchMode::Yolo).unwrap_err();
    assert_eq!(failure.stage, LaunchStage::Tool);
    assert_eq!(failure.message, crate::adapters::ACP_YOLO_UNDECLARED);
    // Arguments extend the entry's own.
    let with_args = AcpCommand { yolo: Some(crate::adapters::AcpYolo::Args { args: &["--yolo"] }), ..base.clone() };
    assert_eq!(apply_acp_yolo(with_args, LaunchMode::Yolo).unwrap().args, ["acp", "--yolo"]);
    // A mode is carried to the host, which switches once the session exists.
    let with_mode = AcpCommand { yolo: Some(crate::adapters::AcpYolo::Mode { mode_id: "bypass" }), ..base.clone() };
    let planned = apply_acp_yolo(with_mode, LaunchMode::Yolo).unwrap();
    assert_eq!(planned.args, ["acp"]);
    assert_eq!(planned.yolo_mode.as_deref(), Some("bypass"));
}
