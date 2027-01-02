//! Comprehensive R1/R4/R5/R6 backend tests:
//! - R1: workbench_restore team isolation, startup recovery state machine,
//!   one-click team_recover (native resume, graceful degradation + <=4KiB
//!   zero-secret summary, missing worktree error, cost_watermark_usd dedup),
//!   and optional auto-resume switch.
//! - R4: offline Twiglane directory review UUID allocation & validation.
//! - R5: member update/remove, terminal-only team delete, and member.model injection.
//! - R6: auto/semi_auto/manual orchestration modes, skip_task bypass & cascade_cancel,
//!   TeamMetrics.allTasksCompleted & TeamOverview.stalledTaskIds.

use super::*;
use crate::launch::InteractionMode;
use crate::team::dag::{OrchestrationMode, SkipTaskMode};
use crate::team::launching::{MemberRecoveryLauncher, RecoveryLaunchOutcome, RecoveryLaunchSpec};

struct MockRecoveryLauncher {
    fail_native_for: std::collections::HashSet<String>,
    calls: Mutex<Vec<(String, bool, f64, String)>>,
    counter: std::sync::atomic::AtomicUsize,
}

impl MockRecoveryLauncher {
    fn new(fail_native_for: &[&str]) -> Self {
        Self {
            fail_native_for: fail_native_for.iter().map(|s| (*s).to_owned()).collect(),
            calls: Mutex::new(Vec::new()),
            counter: std::sync::atomic::AtomicUsize::new(1),
        }
    }
}

impl MemberRecoveryLauncher for MockRecoveryLauncher {
    fn launch_member(
        &self,
        spec: &RecoveryLaunchSpec,
        attempt_native_resume: bool,
    ) -> Result<RecoveryLaunchOutcome, String> {
        self.calls.lock().unwrap().push((
            spec.member.id.clone(),
            attempt_native_resume,
            spec.context.initial_cost_watermark_usd,
            spec.directory.clone(),
        ));
        if attempt_native_resume && self.fail_native_for.contains(&spec.member.id) {
            return Err("native session history expired".into());
        }
        let seq = self.counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let interaction = match spec.member.launch_mode {
            MemberLaunchMode::Acp => InteractionMode::Acp,
            MemberLaunchMode::Terminal => InteractionMode::Terminal,
        };
        Ok(RecoveryLaunchOutcome {
            session_id: format!("recovered-sess-{}-{seq}", spec.member.id),
            native_session_id: if attempt_native_resume {
                spec.native_session_id.clone()
            } else {
                Some(format!("fresh-native-{}-{seq}", spec.member.id))
            },
            directory: spec.directory.clone(),
            interaction,
            resumed_native: attempt_native_resume,
            detail: None,
        })
    }

    fn bind_member(
        &self,
        db: &Arc<Database>,
        spec: &RecoveryLaunchSpec,
        outcome: &RecoveryLaunchOutcome,
    ) -> Result<TeamMemberRecord, String> {
        bind_member_session(
            db,
            &spec.context.team_id,
            &spec.context.member_id,
            &outcome.session_id,
            Some(&spec.context.token),
            Some(&outcome.directory),
        )
    }
}

#[test]
fn r1_workbench_restore_isolates_team_sessions_and_migrates_queue() {
    let dir = tempdir().unwrap();
    let db = Database::open(&dir.path().join("restore-team-isolation.db")).unwrap();

    let ctx = MemberLaunchContext {
        team_id: "team-r1".into(),
        member_id: "member-r1".into(),
        is_lead: true,
        lead_only_planning: false,
        socket_address: "/tmp/team-r1.sock".into(),
        token: "secret-one-shot-token-123".into(),
        helper_executable: "/usr/local/bin/cliora".into(),
        model: Some("claude-sonnet".into()),
        initial_cost_watermark_usd: 0.0,
    };

    let mut team_plan = crate::launch::LaunchPlan {
        resume_native_id: Some("nat-team-1".into()),
        interaction: InteractionMode::Acp,
        acp: None,
        initial_prompt: None,
        initial_attachments: Vec::new(),
        account_version: None,
        account_context: None,
        tool_id: "codex".into(),
        project_id: None,
        mode: crate::adapters::LaunchMode::Normal,
        executable: std::path::PathBuf::from("codex"),
        cli_args: Vec::new(),
        remote_spawn_cli_args: None,
        directory: dir.path().to_path_buf(),
        terminal: crate::launch::TerminalId::Workbench,
        session_markers: &[],
        credential: None,
        remote_session_id: None,
        remote_end_args: None,
        environment: Vec::new(),
        user_environment: Vec::new(),
        user_environment_secret_keys: std::collections::BTreeSet::new(),
        env_summary: crate::launch::LaunchEnvSummary::default(),
        env_group_ids: Vec::new(),
        protocol: crate::acp::ProtocolPreference::Auto,
        session_environment: crate::acp::SessionEnvironment::default(),
        remote_target: None,
    };
    crate::launch::inject_team_member_context(&mut team_plan, &ctx);

    let mut saved_team = crate::workbench_restore::from_plan(&team_plan).unwrap();
    saved_team.id = "old-team-sess".into();
    assert_eq!(saved_team.team_id.as_deref(), Some("team-r1"));
    assert_eq!(saved_team.team_member_id.as_deref(), Some("member-r1"));
    assert!(saved_team.mcp_servers.is_empty(), "ephemeral team MCP must never be persisted");
    crate::workbench_restore::save(&db, &saved_team).unwrap();

    // Save a pending prompt queue on the old team session.
    let queue: crate::acp::queue::QueueState = serde_json::from_value(json!({
        "items": [{ "id": "q-team-1", "text": "Follow up after restart", "attachments": [] }]
    }))
    .unwrap();
    crate::workbench_restore::save_queue(&db, "old-team-sess", &queue).unwrap();

    // Save a regular (non-team) session alongside it.
    let mut saved_regular = saved_team.clone();
    saved_regular.id = "regular-sess".into();
    saved_regular.team_id = None;
    saved_regular.team_member_id = None;
    crate::workbench_restore::save(&db, &saved_regular).unwrap();

    // `list_non_team` excludes the team session so startup UI never creates orphaned restore rows.
    let non_team = crate::workbench_restore::list_non_team(&db).unwrap();
    assert_eq!(non_team.len(), 1);
    assert_eq!(non_team[0].id, "regular-sess");

    // Regular `workbench_restore::restore` skips team sessions completely.
    crate::workbench_restore::forget(&db, "regular-sess").unwrap();
    let report = crate::workbench_restore::restore(
        &db,
        &crate::adapters::Registry::builtins(),
        dir.path(),
    )
    .unwrap();
    assert!(report.restored.is_empty());
    assert!(report.failures.is_empty(), "team session must be skipped, not failed");

    // Migrate state to a newly saved recovered session record.
    let mut saved_new = saved_team.clone();
    saved_new.id = "new-team-sess".into();
    crate::workbench_restore::save(&db, &saved_new).unwrap();
    crate::workbench_restore::migrate_team_session_state(
        &db,
        "old-team-sess",
        "new-team-sess",
        "codex",
        Some("nat-team-1"),
    )
    .unwrap();

    assert!(crate::workbench_restore::get(&db, "old-team-sess").unwrap().is_none());
    assert_eq!(
        crate::workbench_restore::load_queue(&db, "new-team-sess").unwrap(),
        Some(queue)
    );
}

#[test]
fn r1_startup_recovery_keeps_verifying_handoff_resets_empty_kickoff_and_rolls_back_unread() {
    let (_dir, db) = open_test_db();
    let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
    let team_id = &detail.team.id;

    let tasks = store::create_tasks_batch(
        &db,
        team_id,
        &[
            CreateTeamTaskInput {
                title: "In-progress work".into(),
                owned_paths: vec!["src/a.rs".into()],
                ..Default::default()
            },
            CreateTeamTaskInput {
                title: "Verifying work".into(),
                owned_paths: vec!["src/b.rs".into()],
                verification_gate: Some(VerificationGate::Reviewer {
                    reviewer_member_id: "worker-b".into(),
                    instructions: Some("Check edge cases".into()),
                }),
                ..Default::default()
            },
        ],
    )
    .unwrap();

    store::bind_member_session(&db, team_id, "lead", Some("sess-lead"), None, None, None).unwrap();
    store::bind_member_session(&db, team_id, "worker-a", Some("sess-wa"), None, None, None).unwrap();
    store::bind_member_session(&db, team_id, "worker-b", Some("sess-wb"), None, None, None).unwrap();
    store::update_member_recovery_anchor_by_session(
        &db,
        "sess-wa",
        Some("native-wa-1"),
        Some("acc-1"),
        Some("ctx-1"),
        Some("auto"),
        Some(1.25),
    )
    .unwrap();

    store::claim_task_atomic(&db, team_id, &tasks[0].id, "worker-a").unwrap();
    store::claim_task_atomic(&db, team_id, &tasks[1].id, "lead").unwrap();

    let transport = MockWakeTransport::default();
    transport.set_idle("worker-b");
    let complete_res = scheduler::handle_complete_task(
        &db,
        &transport,
        team_id,
        Some("lead"),
        &tasks[1].id,
        "Ready for review",
        None,
        None,
        &[],
    )
    .unwrap();
    assert_eq!(complete_res.task.status, TaskStatus::Verifying);

    // Send a direct message to worker-a that is delivered but NOT read before crash.
    transport.set_idle("worker-a");
    let msg = scheduler::handle_send_message(
        &db,
        &transport,
        team_id,
        Some("lead"),
        Some("worker-a"),
        Some(&tasks[0].id),
        MailboxKind::Direct,
        "Context update",
        "Keep token check strict",
    )
    .unwrap();
    assert_eq!(msg.message.delivery_state, DeliveryState::Delivered);

    // Team 2: empty board where Lead already got kickoff before crash.
    let mut empty_input = sample_team_input("/repo");
    empty_input.members.truncate(1);
    empty_input.members[0].id = Some("lead-empty".into());
    let empty_team = store::create_team(&db, empty_input).unwrap();
    store::bind_member_session(
        &db,
        &empty_team.team.id,
        "lead-empty",
        Some("sess-empty-lead"),
        None,
        Some(MemberStatus::Idle),
        None,
    )
    .unwrap();
    let empty_lead = store::get_member(&db, "lead-empty").unwrap();
    assert!(store::try_claim_lead_kickoff(&db, &empty_lead).unwrap());
    assert!(store::get_team(&db, &empty_team.team.id).unwrap().lead_kickoff_sent());

    // Simulate app restart.
    let report = store::recover_on_startup(&db).unwrap();
    assert_eq!(report.paused_tasks, 1);
    assert_eq!(report.released_leases, 1);
    assert!(report.affected_team_ids.contains(team_id));
    assert!(report.affected_team_ids.contains(&empty_team.team.id));

    let after = store::get_team_detail(&db, team_id).unwrap();
    assert_eq!(after.team.status, TeamStatus::Paused);
    assert!(after.team.pre_restart_active());

    let t0 = after.tasks.iter().find(|t| t.id == tasks[0].id).unwrap();
    assert_eq!(t0.status, TaskStatus::Paused);
    assert_eq!(t0.claimed_by_member_id.as_deref(), Some("worker-a"));

    let t1 = after.tasks.iter().find(|t| t.id == tasks[1].id).unwrap();
    assert_eq!(t1.status, TaskStatus::Verifying, "verifying task must survive restart");

    // Verifying task's reviewer handoff receipt must still be unread & not superseded.
    let reviewer_inbox = store::read_inbox(&db, team_id, "worker-b", false, false).unwrap();
    assert!(
        reviewer_inbox.iter().any(|m| m.task_id.as_deref() == Some(tasks[1].id.as_str()) && m.kind == MailboxKind::Handoff),
        "reviewer handoff must remain valid after restart"
    );

    // Human can approve verifying task directly after restart!
    let expected = scheduler::GateAttempt {
        started_at: t1.started_at.unwrap(),
        gate_retries: t1.gate_retries,
        status: t1.status,
    };
    let approved = approve_task_gate(&db, team_id, &t1.id, Some("Manual post-restart release"), expected).unwrap();
    assert_eq!(approved.task.status, TaskStatus::Completed);

    // Unread delivered direct message rolled back to deferred so recovered worker receives it.
    let reloaded_msg = store::get_message(&db, &msg.message.id).unwrap();
    assert_eq!(reloaded_msg.delivery_state, DeliveryState::Deferred);

    // Member anchors preserved cleanly.
    let wa = after.members.iter().find(|m| m.id == "worker-a").unwrap();
    assert_eq!(wa.status, MemberStatus::Paused);
    assert_eq!(wa.session_id, None);
    assert_eq!(wa.last_session_id.as_deref(), Some("sess-wa"));
    assert_eq!(wa.native_session_id.as_deref(), Some("native-wa-1"));
    assert_eq!(wa.resume_account_id.as_deref(), Some("acc-1"));
    assert_eq!(wa.resume_context_id.as_deref(), Some("ctx-1"));
    assert_eq!(wa.resume_protocol.as_deref(), Some("auto"));
    assert!((wa.cost_watermark_usd - 1.25).abs() < 1e-9);

    // Empty board team reset `leadKickoffSent` so Lead can decompose after recovery.
    let empty_after = store::get_team(&db, &empty_team.team.id).unwrap();
    assert!(!empty_after.lead_kickoff_sent());
}

#[test]
fn r1_team_recover_handles_native_resume_degradation_missing_worktree_and_watermark() {
    let _guard = RUNTIME_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    shutdown();

    let (dir, db) = open_test_db();
    let workspace = dir.path().join("ws");
    let wt_existing = dir.path().join("wt-worker-a");
    let wt_missing = dir.path().join("wt-deleted-on-disk");
    std::fs::create_dir_all(&workspace).unwrap();
    std::fs::create_dir_all(&wt_existing).unwrap();

    let mut input = sample_team_input(&workspace.to_string_lossy());
    input.goal = "Fix auth with key sk-proj-supersecret1234567890".into();
    input.members[1].shared_directory = false;
    input.members[1].worktree_path = Some(wt_existing.to_string_lossy().into_owned());
    input.members[2].shared_directory = false;
    input.members[2].worktree_path = Some(wt_missing.to_string_lossy().into_owned());

    let detail = store::create_team(&db, input).unwrap();
    let team_id = &detail.team.id;
    let tasks = store::create_tasks_batch(
        &db,
        team_id,
        &[CreateTeamTaskInput {
            title: "Resume target task".into(),
            goal: "Finish billing fix".into(),
            assigned_member_id: Some("worker-a".into()),
            ..Default::default()
        }],
    )
    .unwrap();

    // Simulate active sessions with native anchors and cost watermarks before restart.
    store::bind_member_session(&db, team_id, "lead", Some("old-lead"), None, None, None).unwrap();
    store::bind_member_session(&db, team_id, "worker-a", Some("old-wa"), None, None, None).unwrap();
    store::bind_member_session(&db, team_id, "worker-b", Some("old-wb"), None, None, None).unwrap();

    store::update_member_recovery_anchor_by_session(
        &db, "old-lead", Some("nat-lead"), None, None, Some("auto"), Some(1.50),
    )
    .unwrap();
    store::update_member_recovery_anchor_by_session(
        &db, "old-wa", Some("nat-wa-expired"), None, None, Some("v1"), Some(0.80),
    )
    .unwrap();
    store::update_member_recovery_anchor_by_session(
        &db, "old-wb", Some("nat-wb"), None, None, Some("terminal"), None,
    )
    .unwrap();

    store::claim_task_atomic(&db, team_id, &tasks[0].id, "worker-a").unwrap();
    store::recover_on_startup(&db).unwrap();

    // Recover: lead succeeds natively, worker-a fails native resume -> degrades to fresh,
    // worker-b fails cleanly with `worktree_missing`.
    let launcher = MockRecoveryLauncher::new(&["worker-a"]);
    let transport = MockWakeTransport::default();
    transport.set_idle("lead");
    transport.set_idle("worker-a");

    let report = recover_team_with_launcher(&db, team_id, None, &launcher, &transport).unwrap();
    assert_eq!(report.recovered.len(), 1);
    assert_eq!(report.recovered[0].member_id, "lead");
    assert!(report.recovered[0].resumed_native);

    assert_eq!(report.degraded_to_fresh.len(), 1);
    assert_eq!(report.degraded_to_fresh[0].member_id, "worker-a");
    assert!(!report.degraded_to_fresh[0].resumed_native);
    assert_eq!(
        report.degraded_to_fresh[0].worktree_path,
        wt_existing.to_string_lossy()
    );

    assert_eq!(report.failed.len(), 1);
    assert_eq!(report.failed[0].member_id, "worker-b");
    assert_eq!(report.failed[0].code, "worktree_missing");
    assert!(report.resumed_tasks.contains(&tasks[0].id));

    // Verify watermark was passed for native resume of lead (1.50), and reset to 0.0 on fresh degradation for worker-a.
    let calls = launcher.calls.lock().unwrap().clone();
    assert!(calls.iter().any(|(id, native, wm, _)| id == "lead" && *native && (*wm - 1.50).abs() < 1e-9));
    assert!(calls.iter().any(|(id, native, wm, _)| id == "worker-a" && !*native && wm.abs() < 1e-9));

    let after_lead = store::get_member(&db, "lead").unwrap();
    assert!((after_lead.cost_watermark_usd - 1.50).abs() < 1e-9);
    let after_wa = store::get_member(&db, "worker-a").unwrap();
    assert_eq!(after_wa.cost_watermark_usd, 0.0, "fresh degraded session must reset watermark to 0");

    // Verify degraded member received bounded (<=4 KiB) zero-secret recovery summary.
    let wa_inbox = store::read_inbox(&db, team_id, "worker-a", true, false).unwrap();
    let summary_msg = wa_inbox
        .iter()
        .find(|m| m.subject == "断点恢复摘要")
        .expect("degraded member must receive breakpoint recovery summary");
    assert!(summary_msg.body.len() <= 4096);
    assert!(!summary_msg.body.contains("sk-proj-supersecret1234567890"));

    // Team is back to active and preRestartActive is cleared.
    let team_after = store::get_team(&db, team_id).unwrap();
    assert_eq!(team_after.status, TeamStatus::Active);
    assert!(!team_after.pre_restart_active());

    shutdown();
}

#[test]
fn r1_auto_resume_pending_only_recovers_pre_restart_active_when_enabled() {
    let _guard = RUNTIME_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    shutdown();

    let (dir, db) = open_test_db();
    let workspace = dir.path().join("ws");
    std::fs::create_dir_all(&workspace).unwrap();

    // Team A: active before restart.
    let mut input_a = sample_team_input(&workspace.to_string_lossy());
    input_a.name = "Active Before Restart".into();
    input_a.members.truncate(1);
    input_a.members[0].id = Some("lead-a".into());
    let team_a = store::create_team(&db, input_a).unwrap().team.id;
    store::bind_member_session(&db, &team_a, "lead-a", Some("sess-a"), None, None, None).unwrap();

    // Team B: manually paused before restart.
    let mut input_b = sample_team_input(&workspace.to_string_lossy());
    input_b.name = "Manually Paused".into();
    input_b.members.truncate(1);
    input_b.members[0].id = Some("lead-b".into());
    let team_b = store::create_team(&db, input_b).unwrap().team.id;
    store::bind_member_session(&db, &team_b, "lead-b", Some("sess-b"), None, None, None).unwrap();
    pause_team(&db, &team_b, Some("User paused")).unwrap();

    store::recover_on_startup(&db).unwrap();
    assert!(store::get_team(&db, &team_a).unwrap().pre_restart_active());
    assert!(!store::get_team(&db, &team_b).unwrap().pre_restart_active());

    let launcher = MockRecoveryLauncher::new(&[]);
    let transport = MockWakeTransport::default();

    // Default: agent_teams_auto_resume is false -> does nothing.
    let reports_off = auto_resume_pending_with_launcher(&db, &launcher, &transport).unwrap();
    assert!(reports_off.is_empty());
    assert_eq!(store::get_team(&db, &team_a).unwrap().status, TeamStatus::Paused);

    // Enable auto_resume -> recovers ONLY Team A, leaves manually paused Team B untouched.
    db.update_preferences(|p| p.agent_teams_auto_resume = true).unwrap();
    let reports_on = auto_resume_pending_with_launcher(&db, &launcher, &transport).unwrap();
    assert_eq!(reports_on.len(), 1);
    assert_eq!(reports_on[0].team_id, team_a);
    assert_eq!(store::get_team(&db, &team_a).unwrap().status, TeamStatus::Active);
    assert_eq!(store::get_team(&db, &team_b).unwrap().status, TeamStatus::Paused);

    shutdown();
}

#[test]
fn r5_member_update_remove_and_terminal_only_team_delete() {
    let (_dir, db) = open_test_db();
    let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
    let team_id = &detail.team.id;

    // Update member model, role, and switch to isolated worktree.
    let updated = update_member(
        &db,
        team_id,
        "worker-a",
        UpdateTeamMemberInput {
            name: Some("Backend Specialist".into()),
            role: Some("backend".into()),
            role_prompt: Some("Own SQLite migrations".into()),
            model: Some(Some("gpt-5".into())),
            permission_profile: Some("manual".into()),
            shared_directory: Some(false),
            worktree_path: None,
        },
    )
    .unwrap();
    assert_eq!(updated.name, "Backend Specialist");
    assert_eq!(updated.model.as_deref(), Some("gpt-5"));
    assert!(!updated.shared_directory);
    assert_eq!(updated.permission_profile, "manual");

    // Cannot remove Lead.
    assert!(remove_member(&db, team_id, "lead").is_err());

    // Cannot remove online member.
    store::bind_member_session(&db, team_id, "worker-a", Some("live-wa"), None, None, None).unwrap();
    assert!(remove_member(&db, team_id, "worker-a").is_err());

    // Stop member -> remove succeeds.
    store::mark_session_disconnected(&db, "live-wa").unwrap();
    remove_member(&db, team_id, "worker-a").unwrap();
    assert_eq!(store::get_team_detail(&db, team_id).unwrap().members.len(), 2);

    // Cannot delete live team.
    assert!(delete_team(&db, team_id).is_err());

    // Complete team -> delete succeeds.
    complete_team(&db, team_id).unwrap();
    delete_team(&db, team_id).unwrap();
    assert!(store::get_team(&db, team_id).is_err());
}

#[test]
fn r6_orchestration_modes_skip_semantics_metrics_and_stalled_detection() {
    let (_dir, db) = open_test_db();
    let mut input = sample_team_input("/repo");
    input.config = Some(json!({
        "orchestrationMode": "manual",
        "stalledTaskMinutes": 5
    }));
    let detail = store::create_team(&db, input).unwrap();
    let team_id = &detail.team.id;

    let transport = MockWakeTransport::default();
    transport.set_idle("worker-a");
    store::bind_member_session(&db, team_id, "worker-a", Some("sess-wa"), None, Some(MemberStatus::Idle), None).unwrap();

    // Manual mode: creating ready tasks does NOT auto-dispatch.
    let tasks = store::create_tasks_batch(
        &db,
        team_id,
        &[
            CreateTeamTaskInput {
                client_key: Some("t1".into()),
                title: "Upstream".into(),
                ..Default::default()
            },
            CreateTeamTaskInput {
                client_key: Some("t2".into()),
                title: "Downstream".into(),
                depends_on: vec!["t1".into()],
                ..Default::default()
            },
        ],
    )
    .unwrap();
    let auto_dispatched = scheduler::try_auto_dispatch_ready_tasks(&db, &transport, team_id).unwrap();
    assert!(auto_dispatched.is_empty(), "manual mode must not auto-dispatch");

    // Semi-auto mode: still does not auto-dispatch, but explicit dispatch works.
    set_orchestration_mode(&db, team_id, OrchestrationMode::SemiAuto).unwrap();
    assert!(scheduler::try_auto_dispatch_ready_tasks(&db, &transport, team_id).unwrap().is_empty());
    let explicit = scheduler::dispatch_ready_explicit(&db, &transport, team_id, Some(&tasks[0].id)).unwrap();
    assert_eq!(explicit, vec![tasks[0].id.clone()]);

    // Verify stalled_task_ids flags in_progress task older than stalledTaskMinutes (5 min).
    let stale_ts = store::now_ms() - 10 * 60_000;
    db.with_connection(|conn| {
        conn.execute(
            "UPDATE agent_team_tasks SET updated_at = ?1 WHERE id = ?2",
            rusqlite::params![stale_ts, tasks[0].id],
        )
        .map_err(|e| e.to_string())
    })
    .unwrap();
    let overview = store::views::overview(&db, team_id, 0).unwrap();
    assert_eq!(overview.stalled_task_ids, vec![tasks[0].id.clone()]);

    // Skip T1 with Bypass -> T2 unlocks to Ready with skipped note in upstream_summary & 0 open deps!
    let skipped = skip_task(&db, team_id, &tasks[0].id, Some("不再需要"), SkipTaskMode::Bypass).unwrap();
    assert_eq!(skipped.status, TaskStatus::Cancelled);
    assert!(skipped.skip_unblocks_downstream);
    let t2 = store::get_task(&db, &tasks[1].id).unwrap();
    assert_eq!(t2.status, TaskStatus::Ready);
    assert!(t2.upstream_summary.contains("已跳过"));
    let overview_after_skip = store::views::overview(&db, team_id, 0).unwrap();
    let t2_row = overview_after_skip.tasks.iter().find(|r| r.id == tasks[1].id).unwrap();
    assert_eq!(t2_row.open_dependencies, 0);

    // Complete T2 -> all_tasks_completed becomes true!
    store::claim_task_atomic(&db, team_id, &tasks[1].id, "worker-a").unwrap();
    scheduler::handle_complete_task(&db, &transport, team_id, Some("worker-a"), &tasks[1].id, "Done", None, None, &[]).unwrap();
    let metrics = store::get_team_detail(&db, team_id).unwrap().metrics;
    assert!(metrics.all_tasks_completed);
    assert_eq!(metrics.completed_tasks, 1);
    assert_eq!(metrics.cancelled_tasks, 1);

    // Skip with CascadeCancel on a fresh chain A -> B -> C cancels all three.
    let chain = store::create_tasks_batch(
        &db,
        team_id,
        &[
            CreateTeamTaskInput { client_key: Some("a".into()), title: "A".into(), ..Default::default() },
            CreateTeamTaskInput { client_key: Some("b".into()), title: "B".into(), depends_on: vec!["a".into()], ..Default::default() },
            CreateTeamTaskInput { client_key: Some("c".into()), title: "C".into(), depends_on: vec!["b".into()], ..Default::default() },
        ],
    )
    .unwrap();
    skip_task(&db, team_id, &chain[0].id, Some("取消整条链路"), SkipTaskMode::CascadeCancel).unwrap();
    for task in &chain {
        let reloaded = store::get_task(&db, &task.id).unwrap();
        assert_eq!(reloaded.status, TaskStatus::Cancelled);
        assert!(!reloaded.skip_unblocks_downstream);
    }
}

#[test]
fn r4_twiglane_directory_review_allocates_stable_valid_uuid() {
    let registry = crate::twiglane::ReviewRegistry::default();
    let id1 = registry.session_id_for_directory("/tmp/worktree-a");
    let id2 = registry.session_id_for_directory("/tmp/worktree-a");
    let id3 = registry.session_id_for_directory("/tmp/worktree-b");
    assert_eq!(id1, id2, "same canonical worktree reuses stable UUID");
    assert_ne!(id1, id3);
    assert!(uuid::Uuid::parse_str(&id1).is_ok());

    let review = crate::twiglane::new_review(&id1, "/tmp/worktree-a", None);
    let url = crate::twiglane::source_review_url(&review).unwrap();
    assert!(url.contains(&format!("sessionId={id1}")));

    // Inbound accepted event using the allocated UUID must parse cleanly.
    let event_url = format!(
        "cliora://review?v=3&event=accepted&reviewId={}&sessionId={}",
        review.review_id, id1
    );
    assert!(crate::twiglane::parse_event_url(&event_url).is_ok());
}
