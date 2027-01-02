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

#[derive(Default)]
struct CapturingAttachmentsTransport {
    idle: Mutex<std::collections::HashSet<String>>,
    can_mail: Mutex<std::collections::HashSet<String>>,
    defer_all: std::sync::atomic::AtomicBool,
    wakes: Mutex<Vec<(String, String, Vec<crate::acp::AcpAttachment>)>>,
}

impl CapturingAttachmentsTransport {
    fn set_ready(&self, member_id: &str) {
        self.idle.lock().unwrap().insert(member_id.to_owned());
        self.can_mail.lock().unwrap().insert(member_id.to_owned());
    }

    fn set_busy(&self, member_id: &str) {
        self.idle.lock().unwrap().remove(member_id);
        self.can_mail.lock().unwrap().remove(member_id);
    }

    fn take_wakes(&self) -> Vec<(String, String, Vec<crate::acp::AcpAttachment>)> {
        std::mem::take(&mut *self.wakes.lock().unwrap())
    }
}

impl WakeTransport for CapturingAttachmentsTransport {
    fn deliver_wake(
        &self,
        member: &TeamMemberRecord,
        wake_prompt: &str,
        permit: TurnPermit,
    ) -> WakeDelivery {
        self.deliver_wake_with_attachments(member, wake_prompt, &[], permit)
    }

    fn deliver_wake_with_attachments(
        &self,
        member: &TeamMemberRecord,
        wake_prompt: &str,
        attachments: &[crate::acp::AcpAttachment],
        _permit: TurnPermit,
    ) -> WakeDelivery {
        if self.defer_all.load(std::sync::atomic::Ordering::Acquire) {
            return WakeDelivery::Deferred {
                reason: "simulated busy".into(),
            };
        }
        self.wakes.lock().unwrap().push((
            member.id.clone(),
            wake_prompt.to_owned(),
            attachments.to_vec(),
        ));
        WakeDelivery::Delivered
    }

    fn is_member_waiting_approval(&self, _member: &TeamMemberRecord) -> bool {
        false
    }

    fn can_receive_mail(&self, member: &TeamMemberRecord) -> bool {
        self.can_mail.lock().unwrap().contains(&member.id)
    }

    fn is_member_idle_for_dispatch(&self, member: &TeamMemberRecord) -> bool {
        member.status == MemberStatus::Idle && self.idle.lock().unwrap().contains(&member.id)
    }
}

#[test]
fn r1_shutdown_before_transport_close_preserves_pty_members_and_verifying_tasks() {
    let _guard = RUNTIME_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    shutdown();
    let (_dir, db) = open_test_db();
    let mut input = sample_team_input("/repo");
    input.members[1].launch_mode = MemberLaunchMode::Terminal;
    let detail = store::create_team(&db, input).unwrap();
    let team_id = &detail.team.id;

    let tasks = store::create_tasks_batch(
        &db,
        team_id,
        &[
            CreateTeamTaskInput {
                title: "PTY active task".into(),
                owned_paths: vec!["src/pty.rs".into()],
                ..Default::default()
            },
            CreateTeamTaskInput {
                title: "Verifying task".into(),
                owned_paths: vec!["src/verify.rs".into()],
                verification_gate: Some(VerificationGate::Reviewer {
                    reviewer_member_id: "worker-b".into(),
                    instructions: Some("Review carefully".into()),
                }),
                ..Default::default()
            },
        ],
    )
    .unwrap();

    // Bind live ACP + PTY sessions through the real runtime token/binding path.
    let lead_ctx = prepare_member_launch(&db, team_id, "lead").unwrap();
    bind_member_session(&db, team_id, "lead", "sess-lead", Some(&lead_ctx.token), Some("/repo")).unwrap();
    let pty_ctx = prepare_member_launch(&db, team_id, "worker-a").unwrap();
    bind_member_session(&db, team_id, "worker-a", "sess-pty", Some(&pty_ctx.token), Some("/repo")).unwrap();
    let rev_ctx = prepare_member_launch(&db, team_id, "worker-b").unwrap();
    bind_member_session(&db, team_id, "worker-b", "sess-rev", Some(&rev_ctx.token), Some("/repo")).unwrap();

    store::claim_task_atomic(&db, team_id, &tasks[0].id, "worker-a").unwrap();
    store::claim_task_atomic(&db, team_id, &tasks[1].id, "lead").unwrap();
    let transport = MockWakeTransport::default();
    transport.set_idle("worker-b");
    scheduler::handle_complete_task(
        &db,
        &transport,
        team_id,
        Some("lead"),
        &tasks[1].id,
        "Implemented",
        None,
        None,
        &[],
    )
    .unwrap();
    assert_eq!(store::get_task(&db, &tasks[1].id).unwrap().status, TaskStatus::Verifying);

    // Application exit sequence: team::shutdown() runs BEFORE acp/session_host close.
    shutdown();
    on_session_ended("sess-pty");
    on_session_ended("sess-lead");
    on_session_ended("sess-rev");

    // Child exit callbacks must be no-ops: PTY member is NOT marked stopped and
    // verifying task is NOT downgraded before the next startup recovery runs.
    let pty_before_restart = store::get_member(&db, "worker-a").unwrap();
    assert_eq!(pty_before_restart.session_id.as_deref(), Some("sess-pty"));
    assert_ne!(pty_before_restart.status, MemberStatus::Stopped);
    assert_eq!(store::get_task(&db, &tasks[1].id).unwrap().status, TaskStatus::Verifying);

    // Next startup: recover_on_startup marks team preRestartActive=true, pauses
    // all live members (including PTY) as recoverable, and keeps verifying intact.
    let report = store::recover_on_startup(&db).unwrap();
    assert_eq!(report.paused_teams, 1);
    assert_eq!(report.paused_members, 3);
    let team_after = store::get_team(&db, team_id).unwrap();
    assert_eq!(team_after.status, TeamStatus::Paused);
    assert!(team_after.pre_restart_active());
    let pty_after = store::get_member(&db, "worker-a").unwrap();
    assert_eq!(pty_after.status, MemberStatus::Paused);
    assert_eq!(pty_after.last_session_id.as_deref(), Some("sess-pty"));
    assert_eq!(store::get_task(&db, &tasks[1].id).unwrap().status, TaskStatus::Verifying);
}

#[test]
fn r1_semi_auto_and_manual_deliver_breakpoint_summary_before_bind_and_deferred_human_mail() {
    let _guard = RUNTIME_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    shutdown();
    let (dir, db) = open_test_db();
    let wt = dir.path().join("wt-semi");
    std::fs::create_dir_all(&wt).unwrap();

    let mut input = sample_team_input(dir.path().to_str().unwrap());
    input.config = Some(json!({ "orchestrationMode": "semi_auto" }));
    input.members[1].worktree_path = Some(wt.to_str().unwrap().into());
    input.members[1].shared_directory = false;
    let detail = store::create_team(&db, input).unwrap();
    let team_id = &detail.team.id;

    let tasks = store::create_tasks_batch(
        &db,
        team_id,
        &[CreateTeamTaskInput {
            title: "Semi-auto task".into(),
            assigned_member_id: Some("worker-a".into()),
            ..Default::default()
        }],
    )
    .unwrap();

    store::bind_member_session(&db, team_id, "worker-a", Some("old-wa"), None, None, None).unwrap();
    store::update_member_recovery_anchor_by_session(
        &db,
        "old-wa",
        Some("expired-native-id"),
        None,
        None,
        Some("auto"),
        Some(0.5),
    )
    .unwrap();
    store::claim_task_atomic(&db, team_id, &tasks[0].id, "worker-a").unwrap();
    store::recover_on_startup(&db).unwrap();

    // Custom launcher asserting that for a degraded member, "断点恢复摘要" is
    // already persisted in SQLite BEFORE `bind_member` runs (preventing race with idle::dispatch).
    struct AssertSummaryBeforeBindLauncher {
        inner: MockRecoveryLauncher,
        saw_summary_before_bind: std::sync::atomic::AtomicBool,
    }
    impl MemberRecoveryLauncher for AssertSummaryBeforeBindLauncher {
        fn launch_member(
            &self,
            spec: &RecoveryLaunchSpec,
            attempt_native_resume: bool,
        ) -> Result<RecoveryLaunchOutcome, String> {
            self.inner.launch_member(spec, attempt_native_resume)
        }
        fn bind_member(
            &self,
            db: &Arc<Database>,
            spec: &RecoveryLaunchSpec,
            outcome: &RecoveryLaunchOutcome,
        ) -> Result<TeamMemberRecord, String> {
            let inbox = store::read_inbox(db, &spec.team.id, &spec.member.id, false, false).unwrap();
            let has_summary = inbox.iter().any(|m| m.subject == "断点恢复摘要");
            self.saw_summary_before_bind
                .store(has_summary, std::sync::atomic::Ordering::Release);
            self.inner.bind_member(db, spec, outcome)
        }
    }

    let launcher = AssertSummaryBeforeBindLauncher {
        inner: MockRecoveryLauncher::new(&["worker-a"]),
        saw_summary_before_bind: std::sync::atomic::AtomicBool::new(false),
    };
    let transport = CapturingAttachmentsTransport::default();
    transport.set_ready("worker-a");

    let report = recover_team_with_launcher(
        &db,
        team_id,
        Some(&["worker-a".to_owned()]),
        &launcher,
        &transport,
    )
    .unwrap();
    assert!(
        launcher
            .saw_summary_before_bind
            .load(std::sync::atomic::Ordering::Acquire),
        "breakpoint summary must be persisted BEFORE bind_member triggers background idle dispatch"
    );
    assert_eq!(report.degraded_to_fresh.len(), 1);
    assert!(
        report.dispatched_tasks.is_empty(),
        "semi_auto must NOT auto-dispatch ready tasks during recovery"
    );
    let wakes = transport.take_wakes();
    assert_eq!(wakes.len(), 1, "semi_auto must still deliver breakpoint summary on recovery");
    assert_eq!(wakes[0].0, "worker-a");
    assert!(wakes[0].1.contains("断点恢复摘要"));

    // Switch to manual mode: human command sent while busy is deferred, peer message is also deferred.
    set_orchestration_mode(&db, team_id, OrchestrationMode::Manual).unwrap();
    transport.set_busy("worker-a");
    let human_res = scheduler::handle_send_message(
        &db,
        &transport,
        team_id,
        None,
        Some("worker-a"),
        None,
        MailboxKind::Direct,
        "人工纠偏",
        "请优先检查边界条件",
    )
    .unwrap();
    assert_eq!(human_res.message.delivery_state, DeliveryState::Deferred);
    let peer_res = scheduler::handle_send_message(
        &db,
        &transport,
        team_id,
        Some("lead"),
        Some("worker-a"),
        None,
        MailboxKind::Direct,
        "成员间消息",
        "不要在 manual 下自动唤醒",
    )
    .unwrap();
    assert_eq!(peer_res.message.delivery_state, DeliveryState::Deferred);
    assert!(transport.take_wakes().is_empty());

    // Member becomes idle -> manual mode drains ONLY the deferred human command, NOT peer mail or ready tasks.
    transport.set_ready("worker-a");
    let cycle = scheduler::dispatch_ready_or_kickoff(&db, &transport, team_id).unwrap();
    assert_eq!(cycle.mailbox_wakes, 1);
    assert!(cycle.dispatched_tasks.is_empty());
    assert!(!cycle.lead_kicked_off);
    let wakes = transport.take_wakes();
    assert_eq!(wakes.len(), 1);
    assert!(wakes[0].1.contains("请优先检查边界条件"));
    assert!(!wakes[0].1.contains("不要在 manual 下自动唤醒"));

    // Subsequent idle with only peer deferred mail remaining must NOT wake in manual mode.
    let cycle2 = scheduler::dispatch_ready_or_kickoff(&db, &transport, team_id).unwrap();
    assert_eq!(cycle2.mailbox_wakes, 0);
    assert!(transport.take_wakes().is_empty());
    shutdown();
}

#[test]
fn r5_initial_attachments_and_message_attachments_validate_deliver_and_cleanup() {
    let _guard = RUNTIME_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    shutdown();
    let (_dir, db) = open_test_db();

    // Invalid mime type is rejected on create_team.
    let mut bad = sample_team_input("/repo");
    bad.initial_attachments = vec![crate::acp::AcpAttachment::Image {
        mime_type: "image/bmp".into(),
        data_base64: "AQID".into(),
    }];
    assert!(store::create_team(&db, bad).is_err());

    // Empty file path is rejected on create_team.
    let mut bad_file = sample_team_input("/repo");
    bad_file.initial_attachments = vec![crate::acp::AcpAttachment::File {
        path: "   ".into(),
        upload: None,
    }];
    assert!(store::create_team(&db, bad_file).is_err());

    // Valid initial attachments (image + file) are staged and delivered on Lead kickoff, then cleared.
    let sample_attachments = vec![
        crate::acp::AcpAttachment::Image {
            mime_type: "image/png".into(),
            data_base64: "iVBORw0KGgo=".into(),
        },
        crate::acp::AcpAttachment::File {
            path: "README.md".into(),
            upload: None,
        },
    ];
    let mut input = sample_team_input("/repo");
    input.initial_attachments = sample_attachments.clone();
    let detail = store::create_team(&db, input).unwrap();
    let team_id = &detail.team.id;
    assert_eq!(peek_initial_attachments(team_id), sample_attachments);

    store::bind_member_session(&db, team_id, "lead", Some("sess-lead"), None, Some(MemberStatus::Idle), None).unwrap();
    let transport = CapturingAttachmentsTransport::default();
    transport.set_ready("lead");

    let cycle = scheduler::dispatch_ready_or_kickoff(&db, &transport, team_id).unwrap();
    assert!(cycle.lead_kicked_off);
    let wakes = transport.take_wakes();
    assert_eq!(wakes.len(), 1);
    assert_eq!(wakes[0].0, "lead");
    assert_eq!(wakes[0].2, sample_attachments);
    assert!(
        peek_initial_attachments(team_id).is_empty(),
        "initial attachments must be cleared after Lead kickoff consumes them"
    );

    // Disbanding a team before kickoff cleans up staged initial attachments.
    let mut input2 = sample_team_input("/repo");
    for m in &mut input2.members {
        m.id = None;
    }
    input2.initial_attachments = sample_attachments.clone();
    let detail2 = store::create_team(&db, input2).unwrap();
    assert_eq!(peek_initial_attachments(&detail2.team.id).len(), 2);
    disband_team(&db, &detail2.team.id).unwrap();
    assert!(peek_initial_attachments(&detail2.team.id).is_empty());

    // Deferred Lead kickoff transfers initial attachments to the fallback mailbox message.
    let mut input3 = sample_team_input("/repo");
    input3.members[0].id = Some("lead-3".into());
    input3.members[1].id = Some("worker-a-3".into());
    input3.members[2].id = Some("worker-b-3".into());
    input3.initial_attachments = sample_attachments.clone();
    let detail3 = store::create_team(&db, input3).unwrap();
    store::bind_member_session(&db, &detail3.team.id, "lead-3", Some("sess-lead-3"), None, Some(MemberStatus::Idle), None).unwrap();
    transport.set_ready("lead-3");
    transport.defer_all.store(true, std::sync::atomic::Ordering::Release);
    let deferred_kickoff = scheduler::dispatch_ready_or_kickoff(&db, &transport, &detail3.team.id).unwrap();
    assert!(deferred_kickoff.lead_kicked_off);
    assert!(peek_initial_attachments(&detail3.team.id).is_empty());
    // Now allow delivery on next idle -> fallback mailbox message carries the initial attachments!
    transport.defer_all.store(false, std::sync::atomic::Ordering::Release);
    let retry_kickoff = scheduler::dispatch_ready_or_kickoff(&db, &transport, &detail3.team.id).unwrap();
    assert_eq!(retry_kickoff.mailbox_wakes, 1);
    let fallback_wakes = transport.take_wakes();
    assert_eq!(fallback_wakes.len(), 1);
    assert_eq!(fallback_wakes[0].0, "lead-3");
    assert_eq!(fallback_wakes[0].2, sample_attachments);

    // Human message with attachments while member is busy -> deferred -> delivered on idle -> cleared.
    store::bind_member_session(&db, team_id, "worker-a", Some("sess-wa"), None, Some(MemberStatus::Idle), None).unwrap();
    transport.set_busy("worker-a");
    let msg = store::insert_mailbox(
        &db,
        store::InsertMailboxParams {
            team_id,
            from_member_id: None,
            to_member_id: Some("worker-a"),
            task_id: None,
            kind: MailboxKind::Direct,
            subject: "附带截图",
            body: "请参考截图修复对齐",
            delivery_state: DeliveryState::Deferred,
        },
    )
    .unwrap();
    stage_message_attachments(team_id, &msg.id, sample_attachments.clone());
    let deferred = scheduler::deliver_message(&db, &transport, msg.clone()).unwrap();
    assert!(deferred.deliveries.iter().all(|(_, d)| matches!(d, WakeDelivery::Deferred { .. })));
    assert_eq!(collect_message_attachments(std::slice::from_ref(&msg)), sample_attachments);

    transport.set_ready("worker-a");
    let idle_cycle = scheduler::dispatch_ready_or_kickoff(&db, &transport, team_id).unwrap();
    assert_eq!(idle_cycle.mailbox_wakes, 1);
    let wakes = transport.take_wakes();
    assert_eq!(wakes.len(), 1);
    assert_eq!(wakes[0].0, "worker-a");
    assert_eq!(wakes[0].2, sample_attachments);
    assert!(
        collect_message_attachments(&[msg]).is_empty(),
        "message attachments must be released after all ACP recipients receive them"
    );

    // Invalid attachment on post_message_with_attachments fails before touching mailbox.
    let bad_send = post_message_with_attachments(
        &db,
        store::InsertMailboxParams {
            team_id,
            from_member_id: None,
            to_member_id: Some("worker-a"),
            task_id: None,
            kind: MailboxKind::Direct,
            subject: "",
            body: "test",
            delivery_state: DeliveryState::Deferred,
        },
        vec![crate::acp::AcpAttachment::Image {
            mime_type: "image/tiff".into(),
            data_base64: "AQID".into(),
        }],
    );
    assert!(bad_send.is_err());
    shutdown();
}

#[test]
fn r5_remove_member_blocks_any_non_terminal_reviewer_and_allows_after_terminal() {
    let (_dir, db) = open_test_db();
    let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
    let team_id = &detail.team.id;

    let tasks = store::create_tasks_batch(
        &db,
        team_id,
        &[
            CreateTeamTaskInput {
                client_key: Some("upstream".into()),
                title: "Upstream".into(),
                ..Default::default()
            },
            CreateTeamTaskInput {
                client_key: Some("downstream".into()),
                title: "Downstream blocked review".into(),
                depends_on: vec!["upstream".into()],
                verification_gate: Some(VerificationGate::Reviewer {
                    reviewer_member_id: "worker-b".into(),
                    instructions: Some("Check contract".into()),
                }),
                ..Default::default()
            },
        ],
    )
    .unwrap();
    assert_eq!(tasks[1].status, TaskStatus::Blocked);

    // Even while the task is `blocked` (not yet in_progress/verifying), removing
    // its configured reviewer must be rejected to prevent dangling reviewerMemberId.
    assert!(remove_member(&db, team_id, "worker-b").is_err());

    // Once the task is terminal (cancelled), removing the offline reviewer succeeds.
    skip_task(&db, team_id, &tasks[1].id, Some("取消"), SkipTaskMode::Bypass).unwrap();
    remove_member(&db, team_id, "worker-b").unwrap();
    assert!(store::get_member(&db, "worker-b").is_err());
}

#[test]
fn r6_terminal_nudge_summary_strips_control_chars_and_collapses_newlines() {
    let dirty_title = "Fix\r\nlogin\tbug\x1b[31m\x03\x07  now";
    let summary = format_terminal_nudge_summary("Team\nName\x1b", Some((dirty_title, "task-1")));
    assert!(!summary.chars().any(char::is_control));
    assert!(summary.contains("Fix login bug[31m now"));

    let fallback = format_terminal_nudge_summary("My\r\nTeam\x07\tAlpha", None);
    assert!(!fallback.chars().any(char::is_control));
    assert!(fallback.contains("My Team Alpha"));
}

#[test]
fn r1_startup_recovery_leaves_historical_terminal_team_mailbox_untouched() {
    let (_dir, db) = open_test_db();
    let hist = store::create_team(&db, sample_team_input("/repo")).unwrap();
    let mut active_input = sample_team_input("/repo");
    active_input.members[0].id = Some("active-lead".into());
    active_input.members[1].id = Some("active-worker-a".into());
    active_input.members[2].id = Some("active-worker-b".into());
    let active = store::create_team(&db, active_input).unwrap();

    // Deliver a message in historical team, leave unread, then complete the team.
    let transport = MockWakeTransport::default();
    transport.set_idle("worker-a");
    transport.set_idle("active-worker-a");
    store::bind_member_session(&db, &hist.team.id, "worker-a", Some("hist-wa"), None, Some(MemberStatus::Idle), None).unwrap();
    let hist_msg = scheduler::handle_send_message(
        &db,
        &transport,
        &hist.team.id,
        None,
        Some("worker-a"),
        None,
        MailboxKind::Direct,
        "Historical note",
        "Keep delivered",
    )
    .unwrap();
    assert_eq!(hist_msg.message.delivery_state, DeliveryState::Delivered);
    complete_team(&db, &hist.team.id).unwrap();

    // Deliver a message in active team and leave unread across restart.
    store::bind_member_session(&db, &active.team.id, "active-worker-a", Some("active-wa"), None, Some(MemberStatus::Idle), None).unwrap();
    let active_msg = scheduler::handle_send_message(
        &db,
        &transport,
        &active.team.id,
        None,
        Some("active-worker-a"),
        None,
        MailboxKind::Direct,
        "Active note",
        "Must roll back",
    )
    .unwrap();
    assert_eq!(active_msg.message.delivery_state, DeliveryState::Delivered);

    store::recover_on_startup(&db).unwrap();

    // Historical completed team's unread delivered message must stay `delivered`.
    let hist_reloaded = store::list_mailbox(&db, &hist.team.id, 10).unwrap();
    assert_eq!(hist_reloaded[0].delivery_state, DeliveryState::Delivered);
    let hist_receipt_state: String = db
        .with_read_connection(|conn| {
            conn.query_row(
                "SELECT state FROM agent_team_mailbox_receipts WHERE message_id = ?1 AND member_id = 'worker-a'",
                [&hist_msg.message.id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())
        })
        .unwrap();
    assert_eq!(hist_receipt_state, "delivered");

    // Active team's unread delivered message must be rolled back to `deferred`.
    let active_reloaded = store::list_mailbox(&db, &active.team.id, 10).unwrap();
    assert_eq!(active_reloaded[0].delivery_state, DeliveryState::Deferred);
}
