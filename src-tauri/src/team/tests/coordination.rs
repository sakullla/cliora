use super::*;

fn task(title: &str) -> CreateTeamTaskInput {
    CreateTeamTaskInput {
        title: title.into(),
        ..Default::default()
    }
}

fn reviewer(member: &str) -> VerificationGate {
    VerificationGate::Reviewer {
        reviewer_member_id: member.into(),
        instructions: None,
    }
}

#[test]
fn busy_member_cannot_take_another_task_in_a_racing_dispatch() {
    let (_dir, db) = open_test_db();
    let mut input = sample_team_input("/repo");
    input.tasks = vec![task("First"), task("Second")];
    let detail = store::create_team(&db, input).unwrap();
    let barrier = Arc::new(Barrier::new(2));
    let handles: Vec<_> = detail
        .tasks
        .into_iter()
        .map(|task| {
            let barrier = barrier.clone();
            let db = db.clone();
            std::thread::spawn(move || {
                barrier.wait();
                store::claim_task_atomic(&db, &task.team_id, &task.id, "worker-a").unwrap()
            })
        })
        .collect();
    let outcomes: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    assert_eq!(
        outcomes
            .iter()
            .filter(|o| matches!(o, ClaimOutcome::Claimed { .. }))
            .count(),
        1
    );
    assert_eq!(
        store::list_ready_tasks(&db, &detail.team.id).unwrap().len(),
        1
    );
}

#[test]
fn reviewer_cannot_be_the_implementer_even_if_only_reviewer_is_idle() {
    let (_dir, db) = open_test_db();
    let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
    let team = &detail.team.id;
    let mut input = task("Independent review");
    input.verification_gate = Some(reviewer("worker-a"));
    let task = &store::create_tasks_batch(&db, team, &[input.clone()]).unwrap()[0];
    let transport = MockWakeTransport::default();
    transport.set_idle("worker-a");
    assert!(
        scheduler::try_auto_dispatch_ready_tasks(&db, &transport, team)
            .unwrap()
            .is_empty()
    );
    assert!(!matches!(
        store::claim_task_atomic(&db, team, &task.id, "worker-a").unwrap(),
        ClaimOutcome::Claimed { .. }
    ));
    assert!(store::reassign_task(&db, team, &task.id, Some("worker-a")).is_err());
    input.assigned_member_id = Some("worker-a".into());
    assert!(store::create_tasks_batch(&db, team, &[input]).is_err());
    transport.set_idle("worker-b");
    assert_eq!(
        scheduler::try_auto_dispatch_ready_tasks(&db, &transport, team).unwrap(),
        vec![task.id.clone()]
    );
    assert_eq!(
        store::get_task(&db, &task.id)
            .unwrap()
            .claimed_by_member_id
            .as_deref(),
        Some("worker-b")
    );
}

#[test]
fn stale_approval_cannot_complete_a_blocked_or_reassigned_task() {
    let (_dir, db) = open_test_db();
    let mut first = task("First");
    first.client_key = Some("first".into());
    first.verification_gate = Some(reviewer("lead"));
    first.owned_paths = vec!["src".into()];
    let mut second = task("Second");
    second.depends_on = vec!["first".into()];
    let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
    let team = &detail.team.id;
    let tasks = store::create_tasks_batch(&db, team, &[first, second]).unwrap();
    let id = &tasks[0].id;
    let attempt = |task: &TeamTaskRecord| scheduler::GateAttempt {
        started_at: task.started_at.unwrap_or_default(),
        gate_retries: task.gate_retries,
        status: task.status,
    };
    assert!(approve_task_gate(&db, team, &tasks[1].id, None, attempt(&tasks[1])).is_err());
    store::claim_task_atomic(&db, team, id, "worker-a").unwrap();
    assert!(store::update_task(
        &db,
        team,
        id,
        UpdateTeamTaskInput {
            verification_gate: Some(None),
            ..Default::default()
        }
    )
    .is_err());
    let previous =
        store::mark_task_verifying(&db, &store::get_task(&db, id).unwrap(), "version one").unwrap();
    store::reassign_task(&db, team, id, Some("worker-b")).unwrap();
    store::claim_task_atomic(&db, team, id, "worker-b").unwrap();
    assert!(approve_task_gate(&db, team, id, None, attempt(&previous)).is_err());
    assert_eq!(
        store::get_task(&db, id).unwrap().status,
        TaskStatus::InProgress
    );
    assert_eq!(
        store::get_task(&db, &tasks[1].id).unwrap().status,
        TaskStatus::Blocked
    );
    assert_eq!(
        store::get_team_detail(&db, team).unwrap().active_leases[0].member_id,
        "worker-b"
    );
    let latest =
        store::mark_task_verifying(&db, &store::get_task(&db, id).unwrap(), "version two").unwrap();
    assert!(store::finalize_task_completed(&db, &previous, None, None).is_err());
    assert!(store::record_gate_failure(&db, &previous, "late").is_err());
    assert!(approve_task_gate(&db, team, id, None, attempt(&previous)).is_err());
    let result = approve_task_gate(&db, team, id, None, attempt(&latest)).unwrap();
    assert_eq!(result.task.result_summary, "version two");
    assert_eq!(result.unlocked_tasks.len(), 1);
    assert!(approve_task_gate(&db, team, id, None, attempt(&previous)).is_err());
}

#[test]
fn disband_retires_tasks_and_sessions_permanently() {
    let (_dir, db) = open_test_db();
    let mut input = sample_team_input("/repo");
    input.tasks = vec![task("Active"), task("Ready")];
    let detail = store::create_team(&db, input).unwrap();
    let team = &detail.team.id;
    store::bind_member_session(&db, team, "worker-a", Some("session-a"), None, None, None).unwrap();
    store::claim_task_atomic(&db, team, &detail.tasks[0].id, "worker-a").unwrap();
    store::update_team_status(&db, team, TeamStatus::Disbanded, None).unwrap();
    store::recover_on_startup(&db).unwrap();
    let ended = store::get_team_detail(&db, team).unwrap();
    assert!(ended
        .tasks
        .iter()
        .all(|t| t.status == TaskStatus::Cancelled));
    assert!(ended
        .members
        .iter()
        .all(|m| m.session_id.is_none() && m.status == MemberStatus::Stopped));
    assert!(store::update_team_status(&db, team, TeamStatus::Active, None).is_err());
    assert!(store::create_tasks_batch(&db, team, &[task("Late")]).is_err());
    assert!(
        store::bind_member_session(&db, team, "worker-a", Some("late"), None, None, None).is_err()
    );
}

#[test]
fn broadcast_read_receipts_are_per_recipient_and_durable() {
    let (dir, db) = open_test_db();
    let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
    let team = &detail.team.id;
    let transport = MockWakeTransport::default();
    let sent = scheduler::handle_send_message(
        &db,
        &transport,
        team,
        Some("lead"),
        None,
        None,
        MailboxKind::Broadcast,
        "News",
        "Read once",
    )
    .unwrap();
    assert_eq!(sent.deliveries.len(), 2);
    assert!(read_inbox(&db, team, "lead", false, true)
        .unwrap()
        .is_empty());
    let seen = read_inbox(&db, team, "worker-a", false, true).unwrap();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].delivery_state, DeliveryState::Read);
    drop(db);
    let reopened = Database::open(&dir.path().join("team-test.db")).unwrap();
    assert!(read_inbox(&reopened, team, "worker-a", false, true)
        .unwrap()
        .is_empty());
    assert_eq!(
        read_inbox(&reopened, team, "worker-a", true, false)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        read_inbox(&reopened, team, "worker-b", false, false)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        store::list_mailbox(&reopened, team, 10).unwrap()[0].delivery_state,
        DeliveryState::Delivered
    );
    assert_eq!(
        read_inbox(&reopened, team, "worker-b", false, true)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        store::list_mailbox(&reopened, team, 10).unwrap()[0].delivery_state,
        DeliveryState::Read
    );
}

#[test]
fn resumed_and_idle_dispatch_redelivers_unread_deferred_only_once() {
    let (_dir, db) = open_test_db();
    let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
    let team = &detail.team.id;
    store::bind_member_session(&db, team, "worker-a", Some("session-a"), None, None, None).unwrap();
    let transport = Arc::new(MockWakeTransport::default());
    transport.set_idle("worker-a");
    store::update_team_status(&db, team, TeamStatus::Paused, None).unwrap();
    for body in ["Already read", "After resume"] {
        scheduler::handle_send_message(
            &db,
            transport.as_ref(),
            team,
            Some("lead"),
            Some("worker-a"),
            None,
            MailboxKind::Direct,
            "",
            body,
        )
        .unwrap();
        if body == "Already read" {
            read_inbox(&db, team, "worker-a", false, true).unwrap();
        }
    }
    scheduler::dispatch_ready_or_kickoff(&db, transport.as_ref(), team).unwrap();
    assert!(transport.wake_log().is_empty());
    store::update_team_status(&db, team, TeamStatus::Active, None).unwrap();
    let task_only = store::dispatch_snapshot(&db, team, false).unwrap();
    assert!(
        task_only.deferred.is_empty() && task_only.members.is_empty() && !task_only.board_empty
    );
    assert!(store::dispatch_snapshot(&db, team, true)
        .unwrap()
        .deferred
        .contains("worker-a"));
    let barrier = Arc::new(Barrier::new(2));
    let handles: Vec<_> = (0..2)
        .map(|_| {
            let barrier = barrier.clone();
            let db = db.clone();
            let transport = transport.clone();
            let team = team.clone();
            std::thread::spawn(move || {
                barrier.wait();
                scheduler::dispatch_ready_or_kickoff(&db, transport.as_ref(), &team).unwrap()
            })
        })
        .collect();
    for handle in handles {
        handle.join().unwrap();
    }
    scheduler::dispatch_ready_or_kickoff(&db, transport.as_ref(), team).unwrap();
    assert_eq!(transport.wake_log().len(), 1);
    assert!(transport.wake_log()[0].1.contains("After resume"));
    assert_eq!(store::get_team(&db, team).unwrap().auto_wake_count, 1);
    assert_eq!(
        read_inbox(&db, team, "worker-a", false, false).unwrap()[0].delivery_state,
        DeliveryState::Delivered
    );
}

#[test]
fn one_broadcast_cannot_consume_more_wakes_than_the_limit() {
    let (_dir, db) = open_test_db();
    let mut input = sample_team_input("/repo");
    input.max_auto_rounds = Some(1);
    let detail = store::create_team(&db, input).unwrap();
    let team = &detail.team.id;
    let transport = MockWakeTransport::default();
    let sent = scheduler::handle_send_message(
        &db,
        &transport,
        team,
        Some("lead"),
        None,
        None,
        MailboxKind::Broadcast,
        "Budget",
        "Hello",
    )
    .unwrap();
    assert_eq!(transport.wake_log().len(), 1);
    assert!(sent.circuit_breaker_tripped);
    assert_eq!(
        store::get_team(&db, team).unwrap().status,
        TeamStatus::WaitingHuman
    );
    assert_eq!(store::get_team(&db, team).unwrap().auto_wake_count, 1);
    for recipient in ["worker-a", "worker-b"] {
        assert_eq!(
            read_inbox(&db, team, recipient, false, false)
                .unwrap()
                .len(),
            1
        );
    }
}

#[test]
fn message_and_gate_diagnostics_do_not_store_plain_credentials() {
    let (_dir, db) = open_test_db();
    let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
    let team = &detail.team.id;
    let transport = MockWakeTransport::default();
    let canary = "NOT_A_REAL_CREDENTIAL_1234567890";
    let body = format!("CLI_TOKEN={canary}\nAuthorization: Bearer {canary}");
    let sent = scheduler::handle_send_message(
        &db,
        &transport,
        team,
        Some("lead"),
        Some("worker-a"),
        None,
        MailboxKind::Direct,
        &body,
        &body,
    )
    .unwrap();
    assert!(!sent.message.body.contains(canary));
    assert!(!sent.message.subject.contains(canary));
    assert!(!transport.wake_log()[0].1.contains(canary));
    assert!(!store::list_mailbox(&db, team, 10).unwrap()[0]
        .body
        .contains(canary));
    assert!(!scheduler::redact_gate_output(&body, &[]).contains(canary));
    let mut review = task("Review");
    review.verification_gate = Some(VerificationGate::Reviewer {
        reviewer_member_id: "worker-b".into(),
        instructions: Some(body.clone()),
    });
    let created = store::create_tasks_batch(&db, team, &[review]).unwrap();
    let context = store::context::task_context(&db, team, &created[0].id).unwrap();
    assert!(!context.to_string().contains(canary));
    let mut command = task("Command");
    command.verification_gate = Some(VerificationGate::Command {
        command: "local-check".into(),
        args: vec!["--token".into(), canary.into()],
        cwd: None,
        timeout_secs: None,
    });
    let err = store::create_tasks_batch(&db, team, &[command]).unwrap_err();
    assert!(!err.contains(canary));
}

#[test]
fn invalid_scope_never_becomes_a_pathless_ready_task() {
    let (_dir, db) = open_test_db();
    let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
    let team = &detail.team.id;
    let tasks = store::create_tasks_batch(&db, team, &[task("Scoped")]).unwrap();
    let id = &tasks[0].id;
    for invalid in ["null", r#"{"invalid":"canary"}"#] {
        db.with_connection(|conn| {
            conn.execute(
                "UPDATE agent_team_tasks SET owned_paths_json = ?1 WHERE id = ?2",
                rusqlite::params![invalid, id],
            ).unwrap();
            Ok(())
        }).unwrap();
        let error = store::context::ready_page(&db, team, "worker-a", 0).unwrap_err();
        assert!(!error.contains("canary"));
        assert!(store::context::task_context(&db, team, id).is_err());
        assert!(store::claim_task_atomic(&db, team, id, "worker-a").is_err());
        db.with_connection(|conn| {
            let count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM agent_team_leases WHERE task_id = ?1", [id], |r| r.get(0),
            ).unwrap();
            assert_eq!(count, 0);
            Ok(())
        }).unwrap();
    }
}

#[test]
fn task_contract_limits_reject_lossy_writes_and_agent_retry_escalation() {
    let (_dir, db) = open_test_db();
    let mut input = sample_team_input("/repo");
    input.max_gate_retries = Some(0);
    let team = store::create_team(&db, input).unwrap().team.id;
    let handler = BrokerHandler {
        db: db.clone(),
        transport: Arc::new(MockWakeTransport::default()),
    };
    let grant = MemberTokenGrant {
        team_id: team.clone(),
        member_id: "lead".into(),
        session_id: None,
    };
    let mut item = task("Bounded");
    item.max_retries = Some(1);
    let create = |item| {
        handler.dispatch(
            grant.clone(),
            TeamIpcOperation::CreateTasks {
                request_id: Some("bounded".into()),
                tasks: vec![task("Batch"), item],
            },
        )
    };
    assert!(create(item.clone()).is_err());
    item.max_retries = Some(0);
    item.acceptance_criteria = vec!["one".into(); 33];
    assert!(create(item.clone()).is_err());
    item.acceptance_criteria = vec!["好".repeat(171)];
    assert!(create(item.clone()).is_err());
    // The redaction marker may expand a short secret past the contract limit.
    item.acceptance_criteria = vec![format!("{} --password canary", "a".repeat(494))];
    assert_eq!(item.acceptance_criteria[0].len(), 512);
    assert!(create(item.clone()).is_err());
    item.acceptance_criteria = vec!["ok".into()];
    item.goal = "x".repeat(4097);
    assert!(create(item.clone()).is_err());
    item.goal = "x".repeat(4096);
    item.verification_gate = Some(VerificationGate::Reviewer {
        reviewer_member_id: "worker-b".into(),
        instructions: Some("x".repeat(4097)),
    });
    assert!(create(item.clone()).is_err());
    assert!(store::get_team_detail(&db, &team).unwrap().tasks.is_empty());
    item.verification_gate = Some(reviewer("worker-b"));
    let receipt = create(item).unwrap();
    assert_eq!(receipt["replayed"], false);
    let id = receipt["tasks"][1]["id"].as_str().unwrap();
    let original = store::get_task(&db, id).unwrap();
    let patch = UpdateTeamTaskInput {
        acceptance_criteria: Some(vec!["bad".repeat(171)]),
        ..Default::default()
    };
    assert!(store::update_task(&db, &team, id, patch).is_err());
    assert_eq!(store::get_task(&db, id).unwrap(), original);
}

#[cfg(unix)]
#[test]
fn exited_gate_cleans_up_descendants_that_still_hold_the_output_pipe() {
    use std::time::{Duration, Instant};
    let dir = tempdir().unwrap();
    let start = Instant::now();
    let result = scheduler::run_command_gate(
        "/bin/sh",
        &["-c".into(), "sleep 4 & echo done; exit 0".into()],
        dir.path(),
        Some(1),
        &[],
    );
    assert!(result.passed);
    assert!(
        start.elapsed() < Duration::from_secs(3),
        "pipe reader outlived the gate timeout"
    );
}

fn populate_history(db: &Database, team_id: &str, tasks: usize, mail: usize) {
    db.with_connection(|conn| {
        let tx = conn.transaction().unwrap();
        for index in 0..tasks {
            tx.prepare_cached(
                "INSERT INTO agent_team_tasks(id,team_id,title,status,goal,owned_paths_json,
                 acceptance_criteria_json,result_summary,created_at,updated_at)
                 VALUES (?1,?2,'Completed','completed',?3,'[\"src/**\"]','[\"Check tests\"]',?4,?5,?5)",
            ).unwrap().execute(rusqlite::params![
                format!("done-{index}"), team_id, "Goal ".repeat(64), "Summary ".repeat(128), index as i64,
            ]).unwrap();
        }
        for index in 0..mail {
            let id = format!("old-{index}");
            tx.prepare_cached(
                "INSERT INTO agent_team_mailbox(id,team_id,from_member_id,to_member_id,body,delivery_state,read_at,created_at)
                 VALUES (?1,?2,'lead','worker-a',?3,'read',?4,?4)"
            ).unwrap().execute(rusqlite::params![id,team_id,"Old context ".repeat(250),index as i64]).unwrap();
            tx.prepare_cached(
                "INSERT INTO agent_team_mailbox_receipts(message_id,member_id,state,read_at)
                 VALUES (?1,'worker-a','delivered',?2)"
            ).unwrap().execute(rusqlite::params![id,index as i64]).unwrap();
        }
        tx.commit().unwrap();
        Ok(())
    }).unwrap();
}

#[test]
fn burst_is_batched_once_with_bounded_utf8_context_and_full_inbox() {
    let (_dir, db) = open_test_db();
    let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
    let team = &detail.team.id;
    let transport = MockWakeTransport::default();
    store::bind_member_session(&db, team, "worker-a", Some("session-a"), None, None, None).unwrap();
    store::update_team_status(&db, team, TeamStatus::Paused, None).unwrap();
    let mut original_bytes = 0;
    for i in 0..8 {
        let sent = scheduler::handle_send_message(
            &db,
            &transport,
            team,
            Some("lead"),
            Some("worker-a"),
            None,
            MailboxKind::Direct,
            &format!("Update {i}"),
            &"测试🙂".repeat(400),
        )
        .unwrap();
        original_bytes +=
            scheduler::format_mailbox_wake_prompt(&detail.members[1], &sent.message).len();
    }
    store::update_team_status(&db, team, TeamStatus::Active, None).unwrap();
    let cycle = scheduler::dispatch_ready_or_kickoff(&db, &transport, team).unwrap();
    assert_eq!(cycle.mailbox_wakes, 1);
    let log = transport.wake_log();
    assert_eq!(log.len(), 1);
    let prompt = &log[0].1;
    assert!(prompt.len() <= 4096);
    let member = store::get_member(&db, "worker-a").unwrap();
    assert_eq!(member.mailbox_wakes, 1);
    assert_eq!(member.mailbox_deliveries, 8);
    assert_eq!(member.wake_prompt_bytes, prompt.len() as u64);
    assert_eq!(store::get_member(&db, "lead").unwrap().messages_sent, 8);
    for i in 0..8 {
        assert!(prompt.contains(&format!("Update {i}")));
    }
    assert_eq!(store::get_team(&db, team).unwrap().auto_wake_count, 1);
    let inbox = read_inbox(&db, team, "worker-a", false, true).unwrap();
    assert_eq!(inbox.len(), 8);
    assert!(inbox.iter().all(|m| m.body == "测试🙂".repeat(400)));
    println!(
        "mailbox: separate=8/{original_bytes} bytes, batched=1/{} bytes",
        prompt.len()
    );
}

#[test]
fn idle_snapshot_skips_completed_contracts_old_mail_and_unrelated_members() {
    let (_dir, db) = open_test_db();
    let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
    let team = &detail.team.id;
    populate_history(&db, team, 100, 100);
    let snapshot = store::dispatch_snapshot(&db, team, true).unwrap();
    assert!(!snapshot.board_empty);
    assert!(!snapshot.has_ready && snapshot.deferred.is_empty() && snapshot.members.is_empty());
    assert!(store::list_ready_tasks(&db, team).unwrap().is_empty());
}

#[test]
#[ignore = "local comparison of idle scheduling on a long-lived board"]
fn measure_long_lived_team() {
    use std::hint::black_box;
    use std::time::Instant;

    fn sample(mut operation: impl FnMut()) -> (u128, u128) {
        operation();
        let mut results = (0..21)
            .map(|_| {
                let start = Instant::now();
                operation();
                start.elapsed().as_micros()
            })
            .collect::<Vec<_>>();
        results.sort_unstable();
        (results[10], results[19])
    }

    for n in [20, 2000] {
        let (_dir, db) = open_test_db();
        let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
        let team = &detail.team.id;
        populate_history(&db, team, n, n);
        let transport = MockWakeTransport::default();
        // d2bc9bb31 read the full detail before dispatch, while scanning ready
        // tasks, when checking kickoff, and again to detect a budget trip.
        let previous = sample(|| {
            for _ in 0..4 {
                black_box(store::get_team_detail(&db, team).unwrap());
            }
        });
        let current = sample(|| {
            black_box(scheduler::dispatch_ready_or_kickoff(&db, &transport, team).unwrap());
        });
        assert!(transport.wake_log().is_empty());
        let query = store::board::BoardQuery::default();
        let page = sample(|| {
            black_box(store::board::get_board(&db, team, &query).unwrap());
        });
        let full_bytes = serde_json::to_vec(&store::get_team_detail(&db, team).unwrap())
            .unwrap()
            .len();
        let page_bytes = serde_json::to_vec(&store::board::get_board(&db, team, &query).unwrap())
            .unwrap()
            .len();
        println!("board n={n}: full={full_bytes} bytes, page={page_bytes} bytes, page median/p95={page:?} us");
        println!("idle n={n} tasks + {n} read messages: 4 full snapshots median/p95={previous:?} us, dispatch median/p95={current:?} us");
    }
}

#[test]
fn edits_check_only_dependencies_without_allowing_cycles_or_other_teams() {
    let (_dir, db) = open_test_db();
    let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
    let team = &detail.team.id;
    let mut first = task("First");
    first.client_key = Some("a".into());
    let mut second = task("Second");
    second.client_key = Some("b".into());
    second.depends_on = vec!["a".into()];
    let mut third = task("Third");
    third.depends_on = vec!["b".into()];
    let tasks = store::create_tasks_batch(&db, team, &[first, second, third]).unwrap();
    let patch = |parent: &str| UpdateTeamTaskInput {
        depends_on: Some(vec![parent.to_string()]),
        ..Default::default()
    };
    for dep in [&tasks[0].id, &tasks[1].id, &tasks[2].id] {
        assert!(store::update_task(&db, team, &tasks[0].id, patch(dep)).is_err());
    }
    let mut other = sample_team_input("/other");
    for m in &mut other.members {
        m.id = None;
    }
    other.tasks.push(task("Other team"));
    let other = store::create_team(&db, other).unwrap();
    let foreign = &other.tasks[0].id;
    assert!(store::update_task(&db, team, &tasks[2].id, patch(foreign)).is_err());
    let mut appended = task("Next");
    appended.depends_on = vec![foreign.clone()];
    assert!(store::create_tasks_batch(&db, team, &[appended]).is_err());
    assert!(store::context::task_context(&db, team, foreign).is_err());
    assert!(send_message(
        &db,
        team,
        Some("lead"),
        Some("worker-a"),
        Some(foreign),
        MailboxKind::Direct,
        "",
        "wrong task"
    )
    .is_err());
    assert_eq!(
        store::get_task(&db, &tasks[2].id).unwrap().depends_on,
        vec![tasks[1].id.clone()]
    );
}

#[test]
fn shared_ancestors_and_duplicate_dependencies_are_checked_together() {
    let (_dir, db) = open_test_db();
    let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
    let team = &detail.team.id;
    let mut batch = vec![task("Root")];
    batch[0].client_key = Some("root".into());
    for i in 0..64 {
        let mut sibling = task(&format!("Branch {i}"));
        sibling.client_key = Some(format!("b{i}"));
        sibling.depends_on = vec![" root ".into(), "root".into()];
        batch.push(sibling);
    }
    batch.push(task("Sink"));
    let tasks = store::create_tasks_batch(&db, team, &batch).unwrap();
    let branches = &tasks[1..65];
    assert!(branches.iter().all(|t| t.depends_on == [tasks[0].id.clone()]));
    let mut parents: Vec<_> = branches.iter().map(|t| t.id.clone()).collect();
    parents.extend([String::new(), format!(" {} ", parents[0])]);
    let sink = tasks.last().unwrap();
    let patch = |deps| UpdateTeamTaskInput {
        depends_on: Some(deps),
        ..Default::default()
    };
    let updated = store::update_task(&db, team, &sink.id, patch(parents.clone())).unwrap();
    assert_eq!(updated.status, TaskStatus::Blocked);
    assert_eq!(updated.depends_on.len(), branches.len());
    // Only the last proposed edge leads back to the edited branch.
    parents.remove(0);
    parents.pop();
    parents.push(sink.id.clone());
    let error = store::update_task(&db, team, &branches[0].id, patch(parents)).unwrap_err();
    assert!(error.contains("循环依赖"));
    assert_eq!(store::get_task(&db, &branches[0].id).unwrap(), branches[0]);
}

#[test]
fn checking_many_parents_seeks_only_the_shared_ancestors() {
    use rusqlite::StatementStatus::VmStep;
    let (_dir, db) = open_test_db();
    let team = store::create_team(&db, sample_team_input("/repo")).unwrap().team.id;
    populate_history(&db, &team, 1200, 0);
    db.with_connection(|conn| {
        // Tasks 1000..1063 all depend on the same 1000-node chain.
        conn.execute(
            "WITH RECURSIVE items(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM items WHERE n < 1063)
             INSERT INTO agent_team_task_deps(team_id, task_id, depends_on_task_id)
             SELECT ?1, 'done-' || n, 'done-' || min(n - 1, 999) FROM items",
            [&team],
        ).unwrap();
        let parents: Vec<_> = (1000..1064).map(|i| format!("done-{i}")).collect();
        let parents = serde_json::to_string(&parents).unwrap();
        let mut statement = conn.prepare(store::DEPENDENCY_CYCLE).unwrap();
        for (task_id, expected) in [("done-1199", false), ("done-0", true)] {
            let cycle: bool = statement.query_row(
                rusqlite::params![parents, team, task_id], |r| r.get(0),
            ).unwrap();
            assert_eq!(cycle, expected);
            let steps = statement.reset_status(VmStep);
            println!("dependency check 64 parents with 1000 shared ancestors: cycle={cycle} steps={steps}");
            // A scan of all team edges per ancestor takes several million steps.
            assert!(steps < 100_000);
        }
        Ok(())
    }).unwrap();
}

#[test]
fn handoff_preserves_artifact_location_and_all_competing_dependencies() {
    let (_dir, db) = open_test_db();
    let mut input = sample_team_input("/repo");
    input.members[1].worktree_path = Some("/repo-worktree-a".into());
    input.members[1].shared_directory = false;
    let detail = store::create_team(&db, input).unwrap();
    let team = &detail.team.id;
    let mut source = task("Schema");
    source.verification_gate = Some(reviewer("lead"));
    source.owned_paths = vec!["src/schema.rs".into()];
    source.acceptance_criteria = vec!["Keep field types compatible".into()];
    let tasks = store::create_tasks_batch(&db, team, &[source, task("Client")]).unwrap();
    let transport = MockWakeTransport::default();
    let id = &tasks[0].id;
    store::claim_task_atomic(&db, team, id, "worker-a").unwrap();
    scheduler::handle_complete_task(
        &db,
        &transport,
        team,
        Some("worker-a"),
        id,
        &"长摘要".repeat(650),
        None,
        None,
        &[],
    )
    .unwrap();
    let prompt = &transport.wake_log()[0].1;
    for expected in [
        "src/schema.rs",
        "Keep field types compatible",
        "/repo-worktree-a",
        id,
    ] {
        assert!(prompt.contains(expected), "missing {expected}");
    }
    scheduler::handle_complete_task(
        &db,
        &transport,
        team,
        Some("lead"),
        id,
        "",
        Some("approve"),
        None,
        &[],
    )
    .unwrap();
    store::bind_member_session(
        &db,
        team,
        "worker-a",
        Some("later"),
        None,
        None,
        Some("/new-tree"),
    )
    .unwrap();
    store::claim_task_atomic(&db, team, &tasks[1].id, "worker-b").unwrap();
    scheduler::handle_complete_task(
        &db,
        &transport,
        team,
        Some("worker-b"),
        &tasks[1].id,
        "Client ready",
        None,
        None,
        &[],
    )
    .unwrap();
    let mut downstream = task("Use both results");
    downstream.depends_on = tasks.iter().map(|t| t.id.clone()).collect();
    let next = store::create_tasks_batch(&db, team, &[downstream])
        .unwrap()
        .remove(0);
    assert!(next.upstream_summary.len() <= dag::MAX_UPSTREAM_SUMMARY_BYTES);
    for part in [
        "/repo-worktree-a",
        "Client ready",
        &tasks[0].id,
        &tasks[1].id,
    ] {
        assert!(next.upstream_summary.contains(part), "missing {part}");
    }
    assert!(!next.upstream_summary.contains("/new-tree"));
    let context = store::context::task_context(&db, team, id).unwrap();
    assert_eq!(context["executionRoot"], "/repo-worktree-a");
    assert_eq!(context["resultSummary"].as_str().unwrap().len(), 4095);
}

#[test]
fn member_views_are_paged_and_keep_desktop_details_private() {
    let (_dir, db) = open_test_db();
    let mut input = sample_team_input("/repo");
    input.config = Some(json!({"internal":"hidden coordinator data"}));
    input.members[0].role_prompt = "private lead instructions".into();
    input.tasks = (0..11)
        .map(|index| {
            let mut item = task(&format!("Ready {index}"));
            item.priority = index;
            item.goal = "some longer content ".repeat(200);
            item.acceptance_criteria = vec!["Check a long list of requirements".repeat(15); 32];
            item.verification_gate = Some(VerificationGate::Command {
                command: "local-check".into(),
                args: vec!["private check details".into()],
                timeout_secs: None,
                cwd: None,
            });
            if index == 10 {
                item.assigned_member_id = Some("worker-b".into());
            }
            item
        })
        .collect();
    let detail = store::create_team(&db, input).unwrap();
    let team = &detail.team.id;
    let page = store::context::ready_page(&db, team, "worker-a", 0).unwrap();
    assert_eq!(page["nextOffset"], 8);
    assert_eq!(page["tasks"][0]["title"], "Ready 9");
    assert_eq!(page["tasks"].as_array().unwrap().len(), 8);
    let next = store::context::ready_page(&db, team, "worker-a", 8).unwrap();
    assert_eq!(next["tasks"].as_array().unwrap().len(), 2);
    assert!(next["nextOffset"].is_null());
    let id = page["tasks"][0]["taskId"].as_str().unwrap();
    let context = store::context::task_context(&db, team, id).unwrap();
    assert_eq!(
        context["contract"]["acceptanceCriteria"]
            .as_array()
            .unwrap()
            .len(),
        32
    );
    assert_eq!(context["contract"]["verificationGate"]["kind"], "command");
    assert!(!context.to_string().contains("private check details"));
    store::claim_task_atomic(&db, team, id, "worker-a").unwrap();
    let status = store::context::status(&db, team, "worker-a", 0).unwrap();
    assert_eq!(status["currentTasks"][0]["taskId"], id);
    assert_eq!(status["metrics"]["readyTasks"], 10);
    assert_eq!(status["metrics"]["activeTasks"], 1);
    assert!(!status.to_string().contains("private lead instructions"));
    assert!(!status.to_string().contains("hidden coordinator data"));
    let before = serde_json::to_vec(&detail.tasks.iter().map(|task| json!({
        "taskId": task.id, "title": task.title, "assignedMemberId": task.assigned_member_id,
        "priority": task.priority, "contract": task.to_contract(),
    })).collect::<Vec<_>>()).unwrap().len();
    let after = page.to_string().len() + next.to_string().len();
    assert!(after < 8 * 1024);
    println!("ready list: all contracts={before} bytes, two eligible summary pages={after} bytes");
}

#[test]
fn status_pages_bound_long_rosters_and_scope_without_repeating_instructions() {
    let (_dir, db) = open_test_db();
    let mut input = sample_team_input("/repo");
    for i in 0..16 {
        let mut member = input.members[1].clone();
        member.id = Some(format!("extra-{i}"));
        member.role_prompt = "Private instructions ".repeat(180);
        input.members.push(member);
    }
    let mut work = task("Large contract");
    work.owned_paths = (0..18)
        .map(|i| format!("src/{i}/{}.ts", "x".repeat(600)))
        .collect();
    input.tasks.push(work);
    let detail = store::create_team(&db, input).unwrap();
    let team = &detail.team.id;
    let id = &detail.tasks[0].id;
    assert!(matches!(
        store::claim_task_atomic(&db, team, id, "worker-a").unwrap(),
        ClaimOutcome::Claimed { .. }
    ));
    let mut ids = std::collections::HashSet::new();
    let mut leases = 0;
    let mut bytes = Vec::new();
    for (offset, next) in [(0, Some(8)), (8, Some(16)), (16, None)] {
        let page = store::context::status(&db, team, "extra-15", offset).unwrap();
        assert_eq!(page["nextOffset"], json!(next));
        assert_eq!(page.get("myInstructions").is_some(), offset == 0);
        assert_eq!(page.get("team").is_some(), offset == 0);
        assert_eq!(page.get("metrics").is_some(), offset == 0);
        if offset == 0 {
            assert_eq!(page["metrics"]["activeLeases"], 18);
            assert_eq!(page["members"][0]["id"], "lead");
        }
        let roster = page["members"].as_array().unwrap();
        assert!(roster.len() <= 8);
        for member in roster {
            assert!(ids.insert(member["id"].as_str().unwrap().to_owned()));
            assert!(member.get("rolePrompt").is_none());
        }
        for lease in page["activeLeases"].as_array().unwrap() {
            leases += 1;
            assert_eq!(lease["taskId"], *id);
            assert_eq!(lease["scopeInTaskContext"], true);
            assert!(lease.get("pathPattern").is_none());
        }
        bytes.push(page.to_string().len());
    }
    assert_eq!(ids.len(), 19);
    assert_eq!(leases, 18);
    let context = store::context::task_context(&db, team, id).unwrap();
    assert_eq!(
        context["contract"]["ownedPaths"],
        json!(detail.tasks[0].owned_paths)
    );
    assert!(store::context::status(&db, team, "unknown", 8).is_err());
    assert!(bytes[0] < 10 * 1024 && bytes[1] < 4 * 1024);
    println!("status: 19 members, 18 long leases, page bytes={bytes:?}");
    let legacy: TeamIpcOperation = serde_json::from_value(json!({"op": "team_status"})).unwrap();
    assert!(matches!(legacy, TeamIpcOperation::TeamStatus { offset: 0 }));
}

#[test]
fn task_wakes_keep_full_scope_recoverable_and_use_the_members_transport() {
    let (_dir, db) = open_test_db();
    let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
    let team = &detail.team.id;
    let mut long = task("Bounded multilingual handoff");
    long.goal = "目标🟢".repeat(400);
    long.owned_paths = (0..64)
        .map(|n| format!("src/{n}/{}", "very-long-path/".repeat(10)))
        .collect();
    long.acceptance_criteria = vec!["验收".repeat(85); 32];
    let created = store::create_tasks_batch(&db, team, &[long]).unwrap();
    let mut contract = created[0].to_contract();
    contract.upstream_summary = "摘要".repeat(666);
    let mut worker = store::get_member(&db, "worker-a").unwrap();
    let prompt = scheduler::format_task_contract_prompt(&worker, &contract);
    assert!(prompt.len() <= 8192);
    assert!(prompt.contains("task_context"));
    assert!(prompt.contains("64 项"));
    assert!(!prompt.contains("very-long-path"));
    let pulled = store::context::task_context(&db, team, &contract.task_id).unwrap();
    assert_eq!(
        pulled["contract"]["ownedPaths"].as_array().unwrap().len(),
        64
    );
    worker.transport_mode = TransportMode::CliFallback;
    let fallback = scheduler::format_task_contract_prompt(&worker, &contract);
    assert!(fallback.len() <= 8192);
    assert!(fallback.contains("CLIORA_TEAM_HELPER"));
    assert!(fallback.contains("context --task "));
    assert!(fallback.contains("complete --task "));
    assert!(!fallback.contains("complete_task"));
    let lead = scheduler::format_lead_kickoff_prompt(&detail.team, &worker, &detail.members);
    assert!(lead.contains("create-task --json"));
}

#[test]
fn inbox_pages_are_byte_bounded_and_can_pull_one_original_without_acknowledging_others() {
    let (_dir, db) = open_test_db();
    let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
    let team = &detail.team.id;
    let mut sent = vec![];
    for i in 0..5 {
        sent.push(
            store::insert_mailbox(
                &db,
                store::InsertMailboxParams {
                    team_id: team,
                    from_member_id: Some("lead"),
                    to_member_id: Some("worker-a"),
                    kind: MailboxKind::Direct,
                    task_id: None,
                    subject: &format!("item {i}"),
                    body: &"🟢".repeat(2048),
                    delivery_state: DeliveryState::Deferred,
                },
            )
            .unwrap(),
        );
    }
    let first = store::read_inbox_page(&db, team, "worker-a", false, None, None).unwrap();
    assert!(first.has_more && first.changed);
    assert_eq!(first.messages.len(), 1);
    assert_eq!(first.messages[0].id, sent[0].id);
    let wrong =
        store::read_inbox_page(&db, team, "worker-b", false, Some(&sent[3].id), None).unwrap();
    assert!(wrong.messages.is_empty() && !wrong.changed);
    let one =
        store::read_inbox_page(&db, team, "worker-a", false, Some(&sent[3].id), None).unwrap();
    assert_eq!(one.messages[0].body.len(), 8192);
    assert_eq!(one.messages[0].id, sent[3].id);
    assert!(!one.has_more && one.changed);
    let again =
        store::read_inbox_page(&db, team, "worker-a", false, Some(&sent[3].id), None).unwrap();
    assert!(!again.changed);
    assert_eq!(again.messages[0].id, sent[3].id);
    assert_eq!(
        store::context::status(&db, team, "worker-a", 0).unwrap()["unread"],
        3
    );
}

#[test]
fn obsolete_reviews_and_gate_feedback_stay_in_history_without_another_model_turn() {
    let (_dir, db) = open_test_db();
    let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
    let team = &detail.team.id;
    let transport = MockWakeTransport::default();
    let mut item = task("Retire an old review");
    item.verification_gate = Some(reviewer("lead"));
    let id = store::create_tasks_batch(&db, team, &[item])
        .unwrap()
        .remove(0)
        .id;
    store::claim_task_atomic(&db, team, &id, "worker-a").unwrap();
    store::update_team_status(&db, team, TeamStatus::Paused, None).unwrap();
    scheduler::handle_complete_task(
        &db,
        &transport,
        team,
        Some("worker-a"),
        &id,
        "v1",
        None,
        None,
        &[],
    )
    .unwrap();
    assert_eq!(
        store::read_inbox(&db, team, "lead", false, false)
            .unwrap()
            .len(),
        1
    );
    scheduler::handle_complete_task(
        &db,
        &transport,
        team,
        Some("lead"),
        &id,
        "",
        Some("reject"),
        Some("fix v1"),
        &[],
    )
    .unwrap();
    assert!(store::read_inbox(&db, team, "lead", false, false)
        .unwrap()
        .is_empty());
    store::reassign_task(&db, team, &id, Some("worker-b")).unwrap();
    store::update_team_status(&db, team, TeamStatus::Active, None).unwrap();
    scheduler::dispatch_ready_or_kickoff(&db, &transport, team).unwrap();
    let board = store::list_mailbox(&db, team, 20).unwrap();
    assert_eq!(board.len(), 2);
    assert!(board
        .iter()
        .all(|row| row.delivery_state == DeliveryState::Superseded));
    assert!(transport.wake_log().is_empty());
    assert_eq!(
        store::context::status(&db, team, "worker-a", 0).unwrap()["unread"],
        0
    );
}

fn limits(total: Option<u32>, usd: Option<f64>) -> store::TeamLimits {
    store::TeamLimits {
        max_concurrency: 2,
        max_auto_rounds: 3,
        max_total_wakes: total,
        cost_budget_usd: usd,
        orchestration_mode: None,
        stalled_task_minutes: None,
    }
}

#[test]
fn lifetime_budget_is_shared_by_kickoff_mail_and_dispatch_without_resetting_usage() {
    let (_dir, db) = open_test_db();
    let mut input = sample_team_input("/repo");
    input.config = Some(json!({"maxTotalWakes": 2}));
    input.cost_budget_usd = None;
    let detail = store::create_team(&db, input).unwrap();
    let team = &detail.team.id;
    let transport = MockWakeTransport::default();
    transport.set_idle("lead");
    transport.set_idle("worker-a");
    assert!(
        scheduler::dispatch_ready_or_kickoff(&db, &transport, team)
            .unwrap()
            .lead_kicked_off
    );
    let sent = scheduler::handle_send_message(
        &db,
        &transport,
        team,
        Some("lead"),
        Some("worker-a"),
        None,
        MailboxKind::Direct,
        "one",
        "last wake",
    )
    .unwrap();
    assert!(sent.circuit_breaker_tripped);
    let pending = store::create_tasks_batch(&db, team, &[task("First"), task("Second")]).unwrap();
    assert!(
        scheduler::try_auto_dispatch_ready_tasks(&db, &transport, team)
            .unwrap()
            .is_empty()
    );
    let budget = store::get_team(&db, team).unwrap();
    assert_eq!(budget.status, TeamStatus::WaitingHuman);
    assert_eq!(budget.auto_wake_count, 2);
    assert!(store::update_team_status(&db, team, TeamStatus::Active, None).is_err());
    let raised = store::update_limits(&db, team, limits(Some(3), None)).unwrap();
    assert!(raised.lead_kickoff_sent());
    assert_eq!(raised.status, TeamStatus::WaitingHuman);
    assert_eq!(raised.auto_wake_count, 2);
    store::update_team_status(&db, team, TeamStatus::Active, None).unwrap();
    let cycle = scheduler::dispatch_ready_or_kickoff(&db, &transport, team).unwrap();
    assert!(cycle.budget_tripped);
    assert_eq!(cycle.dispatched_tasks.len(), 1);
    assert_eq!(transport.wake_log().len(), 3);
    let done = store::get_team(&db, team).unwrap();
    assert_eq!(done.auto_wake_count, 3);
    assert_eq!(done.status, TeamStatus::WaitingHuman);
    assert_eq!(
        store::list_ready_tasks(&db, team).unwrap().len(),
        pending.len() - 1
    );
}

#[test]
fn last_wake_slot_cannot_be_spent_twice_and_is_released_on_deferral() {
    let (_dir, db) = open_test_db();
    let mut input = sample_team_input("/repo");
    input.config = Some(json!({"maxTotalWakes": 1}));
    input.tasks = vec![task("A"), task("B")];
    let detail = store::create_team(&db, input).unwrap();
    let team = &detail.team.id;
    let barrier = Arc::new(Barrier::new(2));
    let threads: Vec<_> = detail
        .tasks
        .iter()
        .zip(["worker-a", "worker-b"])
        .map(|(item, id)| {
            let member = store::get_member(&db, id).unwrap();
            let task_id = item.id.clone();
            let barrier = barrier.clone();
            let db = db.clone();
            std::thread::spawn(move || {
                barrier.wait();
                match store::claim_for_dispatch(&db, &task_id, &member).unwrap() {
                    ClaimOutcome::Claimed { .. } => Some((member, task_id)),
                    _ => None,
                }
            })
        })
        .collect();
    let mut claims: Vec<_> = threads
        .into_iter()
        .filter_map(|h| h.join().unwrap())
        .collect();
    assert_eq!(claims.len(), 1);
    let (winner, task_id) = claims.remove(0);
    let transport = MockWakeTransport::default();
    let msg = scheduler::handle_send_message(
        &db,
        &transport,
        team,
        None,
        Some("lead"),
        None,
        MailboxKind::Direct,
        "wait",
        "mail",
    )
    .unwrap();
    assert_eq!(msg.message.delivery_state, DeliveryState::Deferred);
    assert_eq!(store::get_team(&db, team).unwrap().auto_wake_count, 0);
    store::finish_wake(&db, &winner, Some(&task_id), None).unwrap();
    let cycle = scheduler::dispatch_ready_or_kickoff(&db, &transport, team).unwrap();
    assert_eq!(cycle.mailbox_wakes, 1);
    assert_eq!(store::get_team(&db, team).unwrap().auto_wake_count, 1);
    assert_eq!(
        store::get_team(&db, team).unwrap().status,
        TeamStatus::WaitingHuman
    );
}

#[test]
fn budget_edits_are_explicit_and_cannot_charge_an_unrelated_team() {
    let (_dir, db) = open_test_db();
    let mut invalid = sample_team_input("/repo");
    invalid.config = Some(json!({"maxTotalWakes": -1}));
    assert!(store::create_team(&db, invalid).is_err());
    let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
    let team = &detail.team.id;
    assert!(store::record_member_usage(&db, team, "unknown", 20, 100.0).is_err());
    assert!(store::record_member_usage(&db, team, "lead", 20, 5.0).unwrap());
    assert!(store::update_limits(&db, team, limits(Some(0), Some(10.0))).is_err());
    assert!(store::update_team_status(&db, team, TeamStatus::Active, None).is_err());
    let raised = store::update_limits(&db, team, limits(Some(10), Some(6.0))).unwrap();
    assert_eq!(raised.status, TeamStatus::WaitingHuman);
    assert_eq!(raised.estimated_cost_usd, 5.0);
    assert_eq!(store::get_member(&db, "lead").unwrap().tokens_used, 20);
    store::update_team_status(&db, team, TeamStatus::Active, None).unwrap();
    let lowered = store::update_limits(&db, team, limits(Some(10), Some(4.0))).unwrap();
    assert_eq!(lowered.status, TeamStatus::WaitingHuman);
    assert_eq!(lowered.estimated_cost_usd, 5.0);
    assert_eq!(lowered.auto_wake_count, 0);
}

#[test]
fn launch_reuses_the_recorded_worktree_and_cannot_change_cli_host_or_permissions() {
    use crate::launch::{LaunchEnvelope, WorktreeIntent};
    let (_dir, db) = open_test_db();
    let mut input = sample_team_input("/repo");
    input.members[1].shared_directory = false;
    input.members[1].worktree_path = Some("/existing-tree".into());
    let team = store::create_team(&db, input).unwrap().team.id;
    let mut envelope: LaunchEnvelope = serde_json::from_value(json!({
        "toolId":"codex", "projectId":"proj-1", "directory":"/existing-tree",
        "mode":"normal","interaction":"acp","worktreeIntent":"given"
    }))
    .unwrap();
    let validate = |e: &LaunchEnvelope| launching::validate_launch(&db, &team, "worker-a", e);
    assert_eq!(
        validate(&envelope).unwrap(),
        crate::acp::AcpPermissionProfile::WorkspaceSafe
    );
    envelope.request.mode = crate::adapters::LaunchMode::Yolo;
    assert!(validate(&envelope).is_err());
    envelope.request.mode = crate::adapters::LaunchMode::Normal;
    envelope.worktree_intent = WorktreeIntent::Explicit;
    assert!(validate(&envelope).is_err());
    envelope.worktree_intent = WorktreeIntent::Given;
    envelope.request.directory = Some("/other".into());
    assert!(validate(&envelope).is_err());
    envelope.request.directory = Some("/existing-tree".into());
    envelope.request.project_id = Some("remote:host".into());
    assert!(validate(&envelope).is_err());
    envelope.request.project_id = Some("proj-1".into());
    envelope.request.tool_id = "different".into();
    assert!(validate(&envelope).is_err());
}

#[test]
fn duplicate_launch_or_rebinding_never_revokes_an_earlier_session() {
    let _lock = RUNTIME_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    shutdown();
    let (_dir, db) = open_test_db();
    let team = create_team(&db, sample_team_input("/repo"))
        .unwrap()
        .team
        .id;
    let first = prepare_member_launch(&db, &team, "worker-a").unwrap();
    assert!(prepare_member_launch(&db, &team, "worker-a").is_err());
    assert!(
        !ipc::call(
            Some(&first.socket_address),
            &first.token,
            TeamIpcOperation::TeamStatus { offset: 0 }
        )
        .unwrap()
        .ok
    );
    assert!(bind_member_session(&db, &team, "worker-b", "unrelated", None, None).is_err());
    assert!(
        bind_member_session(&db, &team, "worker-b", "wrong", Some(&first.token), None).is_err()
    );
    bind_member_session(&db, &team, "worker-a", "live", Some(&first.token), None).unwrap();
    assert!(prepare_member_launch(&db, &team, "worker-a").is_err());
    let second = prepare_member_launch(&db, &team, "worker-b").unwrap();
    assert!(
        bind_member_session(&db, &team, "worker-b", "live", Some(&second.token), None).is_err()
    );
    abort_member_launch(&second.token);
    assert!(
        ipc::call(
            Some(&first.socket_address),
            &first.token,
            TeamIpcOperation::TeamStatus { offset: 0 }
        )
        .unwrap()
        .ok
    );
    assert_eq!(store::get_member(&db, "worker-b").unwrap().session_id, None);
    on_session_ended("live");
    assert!(!is_ipc_running());
    disband_team(&db, &team).unwrap();
    assert!(prepare_member_launch(&db, &team, "worker-a").is_err());
    assert!(!is_ipc_running());
    shutdown();
}

#[test]
fn lost_reviewer_moves_verification_to_human_and_releases_the_worker() {
    let (_dir, db) = open_test_db();
    let mut input = sample_team_input("/repo");
    let mut review = task("Review code");
    review.verification_gate = Some(reviewer("worker-b"));
    review.owned_paths = vec!["server/".into()];
    review.client_key = Some("review".into());
    let mut next = task("Downstream");
    next.depends_on = vec!["review".into()];
    input.tasks = vec![review, next];
    let detail = store::create_team(&db, input).unwrap();
    let team = &detail.team.id;
    let id = &detail
        .tasks
        .iter()
        .find(|task| task.status == TaskStatus::Ready)
        .unwrap()
        .id;
    let transport = MockWakeTransport::default();
    transport.set_busy_pty("worker-b", true);
    store::bind_member_session(&db, team, "worker-b", Some("reviewer"), None, None, None).unwrap();
    store::claim_task_atomic(&db, team, id, "worker-a").unwrap();
    scheduler::handle_complete_task(
        &db,
        &transport,
        team,
        Some("worker-a"),
        id,
        "work ready",
        None,
        None,
        &[],
    )
    .unwrap();
    store::mark_session_disconnected(&db, "reviewer").unwrap();
    let after = store::get_team_detail(&db, team).unwrap();
    assert_eq!(after.metrics.active_leases, 0);
    assert_eq!(after.metrics.waiting_human_tasks, 1);
    assert_eq!(after.metrics.blocked_tasks, 1);
    assert_eq!(after.mailbox[0].delivery_state, DeliveryState::Superseded);
    assert_eq!(
        store::get_member(&db, "worker-a").unwrap().status,
        MemberStatus::Idle
    );
    assert!(transport.wake_log().is_empty());
}

#[test]
fn late_dispatch_pages_seek_inside_equal_priority_and_timestamp_ties() {
    use rusqlite::StatementStatus::{FullscanStep, Sort, VmStep};
    let (_dir, db) = open_test_db();
    let team = store::create_team(&db, sample_team_input("/repo"))
        .unwrap()
        .team
        .id;
    db.with_connection(|conn| {
        conn.execute(
            "WITH RECURSIVE items(n) AS (VALUES(0) UNION ALL SELECT n + 1 FROM items WHERE n < 9999)
             INSERT INTO agent_team_tasks(id, team_id, title, status, priority, created_at, updated_at)
             SELECT printf('ready-%05d', n), ?1, 'Ready', 'ready',
                    CASE WHEN n < 9000 THEN ?2 ELSE ?3 END, 10, 10 FROM items",
            rusqlite::params![team, i32::MAX, i32::MIN],
        ).unwrap();
        let cost = |query: &str| {
            let mut stmt = conn.prepare(query).unwrap();
            let mut rows = stmt.query(rusqlite::params![
                team, r#"["worker-a"]"#, i32::MAX, 10, "ready-08500", store::DISPATCH_PAGE_SIZE as i64,
            ]).unwrap();
            let mut count = 0;
            while rows.next().unwrap().is_some() { count += 1; }
            drop(rows);
            assert_eq!(count, store::DISPATCH_PAGE_SIZE);
            (stmt.get_status(VmStep), stmt.get_status(Sort), stmt.get_status(FullscanStep))
        };
        let old = cost(&format!("{} AND (priority < ?3 OR (priority = ?3 AND (created_at, id) > (?4, ?5)))
             ORDER BY priority DESC, created_at, id LIMIT ?6", store::DISPATCH_SELECT));
        let new = cost(&store::DISPATCH_PEERS);
        println!("ready selection n=10000 (VM steps, sorts, scan steps): previous={old:?}, seek={new:?}");
        assert_eq!((new.1, new.2), (0, 0));
        assert!(new.0 < old.0 / 10);
        Ok(())
    }).unwrap();
    let first = store::dispatch_candidates(&db, &team, &["worker-a"], None).unwrap();
    assert_eq!(first[0].id, "ready-00000");
    let mut cursor = first.into_iter().next().unwrap();
    cursor.id = "ready-08991".into();
    let claimed = store::claim_task_atomic(&db, &team, &cursor.id, "worker-b").unwrap();
    assert!(matches!(claimed, ClaimOutcome::Claimed { .. }));
    let page = store::dispatch_candidates(&db, &team, &["worker-a"], Some(&cursor)).unwrap();
    assert_eq!(page.len(), store::DISPATCH_PAGE_SIZE);
    assert_eq!(page[0].id, "ready-08992");
    assert_eq!(page[7].priority, i32::MAX);
    assert_eq!(page[8].id, "ready-09000");
    assert_eq!(page[8].priority, i32::MIN);
    assert_eq!(page.last().unwrap().id, "ready-09023");
}

#[test]
fn ready_cursor_skips_offline_backlogs_and_still_finds_late_non_conflicting_work() {
    let (_dir, db) = open_test_db();
    let mut input = sample_team_input("/repo");
    for index in 0..200 {
        let mut item = task(&format!("Queued {index}"));
        item.priority = 10;
        if index < 140 {
            item.assigned_member_id = Some("worker-b".into());
        } else {
            item.verification_gate = Some(reviewer("worker-a"));
        }
        input.tasks.push(item);
    }
    input.tasks.push(task("Eligible"));
    let detail = store::create_team(&db, input).unwrap();
    let team = &detail.team.id;
    let target = detail
        .tasks
        .iter()
        .find(|task| task.title == "Eligible")
        .unwrap();
    let page = store::dispatch_candidates(&db, team, &["worker-a"], None).unwrap();
    assert_eq!(page.len(), store::DISPATCH_PAGE_SIZE);
    assert!(page.iter().all(|i| i.assigned_member_id.is_none()));
    let transport = MockWakeTransport::default();
    transport.set_idle("worker-a");
    let cycle = scheduler::dispatch_ready_or_kickoff(&db, &transport, team).unwrap();
    assert_eq!(cycle.dispatched_tasks, vec![target.id.clone()]);
    assert_eq!(transport.wake_log().len(), 1);
}

#[test]
fn desktop_board_pages_filters_and_resolves_edges_before_loading_contracts() {
    use store::board::{get_board, task_choices, BoardQuery, BoardView};
    let (_dir, db) = open_test_db();
    let team = store::create_team(&db, sample_team_input("/repo"))
        .unwrap()
        .team
        .id;
    populate_history(&db, &team, 65, 241);
    let mut parent = task("特殊 50%_");
    parent.assigned_member_id = Some("worker-a".into());
    parent.client_key = Some("parent".into());
    let mut child = task("Child");
    child.depends_on = vec!["parent".into(), "done-63".into()];
    child.owned_paths = vec!["src/child.ts".into()];
    let created = store::create_tasks_batch(&db, &team, &[parent, child]).unwrap();
    let get = |query: BoardQuery| get_board(&db, &team, &query).unwrap();
    let first = get(Default::default());
    assert_eq!(first.detail.metrics.total_tasks, 67);
    assert_eq!(first.detail.tasks.len(), 24);
    assert_eq!(first.detail.tasks[0].id, created[0].id);
    assert_eq!(first.detail.tasks[1].id, created[1].id);
    assert!(first.detail.mailbox.is_empty());
    assert_eq!(first.references.len(), 2);
    assert!(first
        .references
        .iter()
        .any(|t| t.id == "done-63" && t.status == TaskStatus::Completed));
    let mut ids: std::collections::HashSet<_> =
        first.detail.tasks.iter().map(|t| t.id.clone()).collect();
    for page in [1, 2] {
        let board = get(BoardQuery {
            page,
            ..Default::default()
        });
        assert_eq!(board.matching, 67);
        for task in board.detail.tasks {
            assert!(ids.insert(task.id));
        }
    }
    assert_eq!(ids.len(), 67);
    let selected = get(BoardQuery {
        page: u32::MAX,
        status: Some(TaskStatus::Blocked),
        depends_on: Some("done-63".into()),
        search: "CHILD.ts".into(),
        ..Default::default()
    });
    assert_eq!((selected.matching, selected.page), (1, 0));
    assert_eq!(selected.detail.tasks[0].id, created[1].id);
    assert_eq!(selected.detail.metrics, first.detail.metrics);
    let assigned = get(BoardQuery {
        member_id: Some("worker-a".into()),
        search: "50%_".into(),
        ..Default::default()
    });
    assert_eq!(assigned.matching, 1);
    let none = get(BoardQuery {
        member_id: Some("worker-b".into()),
        ..Default::default()
    });
    assert!(none.detail.tasks.is_empty());
    assert_eq!(none.matching, 0);
    let last = get(BoardQuery {
        view: BoardView::Mailbox,
        page: u32::MAX,
        ..Default::default()
    });
    assert_eq!(
        (last.matching, last.page, last.detail.mailbox.len()),
        (241, 10, 1)
    );
    assert!(last.detail.tasks.is_empty());
    assert_eq!(last.detail.mailbox[0].id, "old-0");
    for view in [BoardView::Members, BoardView::Approvals] {
        let board = get(BoardQuery {
            view,
            ..Default::default()
        });
        assert!(board.detail.tasks.is_empty() && board.detail.mailbox.is_empty());
    }
    let choices = task_choices(&db, &team, "特殊", 0).unwrap();
    assert_eq!(choices.tasks.len(), 1);
    assert_eq!(choices.tasks[0].id, created[0].id);
    assert!(!choices.has_more);
    assert!(task_choices(&db, &team, "", 0).unwrap().has_more);
    assert!(!task_choices(&db, &team, "", 2).unwrap().has_more);
    assert!(task_choices(&db, "other", "", 0).unwrap().tasks.is_empty());
}

#[test]
fn stale_board_edit_does_not_overwrite_a_concurrent_dependency_change() {
    let (_dir, db) = open_test_db();
    let mut input = sample_team_input("/repo");
    input.tasks = vec![task("First"), task("Second")];
    let detail = store::create_team(&db, input).unwrap();
    let first = &detail.tasks[0];
    let second = &detail.tasks[1];
    let patch = UpdateTeamTaskInput {
        expected_updated_at: Some(second.updated_at),
        depends_on: Some(vec![first.id.clone()]),
        ..Default::default()
    };
    let saved = store::update_task(&db, &second.team_id, &second.id, patch.clone()).unwrap();
    assert_eq!(saved.status, TaskStatus::Blocked);
    assert!(saved.updated_at > second.updated_at);
    assert!(store::update_task(
        &db,
        &second.team_id,
        &second.id,
        UpdateTeamTaskInput {
            depends_on: Some(vec![]),
            ..patch
        }
    )
    .is_err());
    assert_eq!(store::get_task(&db, &second.id).unwrap(), saved);
}

#[test]
fn one_concurrent_turn_shared_across_broadcast_kickoff_and_task_assignment() {
    let (_dir, db) = open_test_db();
    let mut input = sample_team_input("/repo");
    input.max_concurrency = Some(1);
    let detail = store::create_team(&db, input).unwrap();
    let team = &detail.team.id;
    let transport = MockWakeTransport::default();
    for member in &detail.members {
        transport.set_idle(&member.id);
    }
    *transport.active_turns.lock().unwrap() = Some(Vec::new());
    let settle = || {
        let mut active = transport.active_turns.lock().unwrap();
        let turns = active.as_mut().unwrap();
        assert_eq!(turns.len(), 1);
        turns.clear();
    };

    let cycle = scheduler::dispatch_ready_or_kickoff(&db, &transport, team).unwrap();
    assert!(cycle.lead_kicked_off);
    let sent = scheduler::handle_send_message(
        &db,
        &transport,
        team,
        Some("lead"),
        None,
        None,
        MailboxKind::Broadcast,
        "Read",
        "One shared slot",
    )
    .unwrap();
    assert!(sent
        .deliveries
        .iter()
        .all(|(_, d)| matches!(d, WakeDelivery::Deferred { .. })));
    settle();
    let cycle = scheduler::dispatch_ready_or_kickoff(&db, &transport, team).unwrap();
    assert_eq!(cycle.mailbox_wakes, 1);
    let ready = store::create_tasks_batch(&db, team, &[task("Job")]).unwrap();
    assert!(
        scheduler::try_auto_dispatch_ready_tasks(&db, &transport, team)
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        store::get_task(&db, &ready[0].id).unwrap().status,
        TaskStatus::Ready
    );
    settle();
    let cycle = scheduler::dispatch_ready_or_kickoff(&db, &transport, team).unwrap();
    assert_eq!(cycle.mailbox_wakes, 1);
    assert!(cycle.dispatched_tasks.is_empty());
    settle();
    let cycle = scheduler::dispatch_ready_or_kickoff(&db, &transport, team).unwrap();
    assert_eq!(cycle.dispatched_tasks, vec![ready[0].id.clone()]);
    settle();
    assert_eq!(store::get_team(&db, team).unwrap().auto_wake_count, 4);
}

#[test]
fn concurrent_slots_are_team_scoped_and_release_when_a_turn_drops() {
    let first = TurnPermit::acquire("team-slot-1", "first", 2).unwrap();
    assert!(TurnPermit::acquire("team-slot-1", "first", 2).is_err());
    let _other = TurnPermit::acquire("team-slot-2", "first", 1).unwrap();
    let _second = TurnPermit::acquire("team-slot-1", "second", 2).unwrap();
    assert!(TurnPermit::acquire("team-slot-1", "third", 2).is_err());
    drop(first);
    assert!(TurnPermit::acquire("team-slot-1", "third", 2).is_ok());
}

#[test]
fn team_tool_schema_cost_is_visible() {
    let tools = mcp::TeamMcp::new(None, "test-only").tools();
    let bytes = serde_json::to_vec(&tools).unwrap().len();
    println!("tool list: {} tools, {bytes} bytes", tools.len());
    for tool in &tools {
        println!(
            "{} {} bytes",
            tool.name,
            serde_json::to_vec(tool).unwrap().len()
        );
    }
    assert!(bytes < 4 * 1024);
    assert!(tools
        .iter()
        .all(|tool| tool.output_schema.is_none() && !tool.input_schema.contains_key("$schema")));
    let claim = tools.iter().find(|tool| tool.name == "claim_task").unwrap();
    assert_eq!(claim.input_schema["required"], json!(["taskId"]));
    assert_eq!(claim.input_schema["additionalProperties"], false);
    assert!(tools.iter().all(|t| t.name != "update_task"));
    let restricted = mcp::TeamMcp::for_role(None, "test-only", false, true).tools();
    assert_eq!(restricted.len() + 1, tools.len());
    assert!(restricted
        .iter()
        .all(|t| t.name != "create_tasks" && t.name != "update_task"));
    let restricted_bytes = serde_json::to_vec(&restricted).unwrap().len();
    println!(
        "Restricted tool list: {} tools, {restricted_bytes} bytes",
        restricted.len()
    );
    assert!(restricted_bytes < 3 * 1024 && restricted_bytes < bytes);
    let lead = mcp::TeamMcp::for_role(None, "test-only", true, true).tools();
    assert_eq!(lead.len(), tools.len() + 1);
    assert!(lead.iter().any(|t| t.name == "update_task"));
    let lead_bytes = serde_json::to_vec(&lead).unwrap().len();
    println!("Lead tool list: {} tools, {lead_bytes} bytes", lead.len());
    assert!(lead_bytes < 5 * 1024);
}

#[test]
fn only_a_lead_can_expand_a_restricted_board_even_through_the_cli() {
    let (_dir, db) = open_test_db();
    let mut input = sample_team_input("/repo");
    input.config = Some(json!({"leadOnlyPlanning": "true"}));
    assert!(store::create_team(&db, input.clone()).is_err());
    input.config = Some(json!({"leadOnlyPlanning": true}));
    let team = store::create_team(&db, input).unwrap().team.id;
    let handler = BrokerHandler {
        db: db.clone(),
        transport: Arc::new(MockWakeTransport::default()),
    };
    let actor = |id: &str| MemberTokenGrant {
        team_id: team.clone(),
        member_id: id.into(),
        session_id: None,
    };
    for (id, allowed) in [("worker-a", false), ("lead", true)] {
        let status = handler
            .dispatch(actor(id), TeamIpcOperation::TeamStatus { offset: 0 })
            .unwrap();
        assert_eq!(status["canCreateTasks"], allowed);
    }
    let args = [
        "--token",
        "test-only",
        "create-task",
        "--title",
        "Check",
        "--request-id",
        "one",
    ]
    .map(str::to_owned);
    for argv in [&args[..5], &args[..]] {
        let create = cli::parse(argv).unwrap().operation;
        assert!(handler
            .dispatch(actor("worker-a"), create)
            .unwrap_err()
            .contains("仅 Lead"));
    }
    let create = cli::parse(&args).unwrap().operation;
    for replayed in [false, true] {
        let result = handler.dispatch(actor("lead"), create.clone()).unwrap();
        assert_eq!(result["replayed"], replayed);
    }
    store::create_tasks_batch(&db, &team, &[task("Desktop")]).unwrap();
    assert_eq!(store::get_team_detail(&db, &team).unwrap().tasks.len(), 2);
}

#[test]
fn lead_edits_preserve_review_and_leave_desktop_command_gates_alone() {
    let (_dir, db) = open_test_db();
    let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
    let team = &detail.team.id;
    let mut first = task("Check");
    first.verification_gate = Some(VerificationGate::Command {
        command: "local-check".into(),
        args: vec![],
        cwd: None,
        timeout_secs: None,
    });
    let mut second = task("Review");
    second.verification_gate = Some(reviewer("worker-b"));
    second.assigned_member_id = Some("worker-a".into());
    let tasks = store::create_tasks_batch(&db, team, &[first, second]).unwrap();
    let patch = |index: usize| {
        json!({
            "taskId": tasks[index].id, "expectedUpdatedAt": tasks[index].updated_at,
            "assignedMemberId": "", "priority": 5,
        })
    };
    let apply = |value| {
        store::update_task_as_lead(&db, team, "lead", serde_json::from_value(value).unwrap())
    };
    for key in ["maxRetries", "verificationGate", "maxTotalWakes"] {
        let mut invalid = patch(1);
        invalid[key] = Value::Null;
        assert!(serde_json::from_value::<store::LeadTaskPatch>(invalid).is_err());
    }
    assert!(apply(patch(0)).is_err());
    let mut self_review = patch(1);
    self_review["assignedMemberId"] = json!("worker-b");
    assert!(apply(self_review).is_err());
    let mut valid = patch(1);
    valid["dependsOn"] = json!([tasks[0].id]);
    let edited = apply(valid).unwrap();
    assert_eq!(edited.verification_gate, tasks[1].verification_gate);
    assert_eq!(edited.assigned_member_id, None);
    assert_eq!(edited.status, TaskStatus::Blocked);
    assert_eq!(edited.priority, 5);
    assert_eq!(
        store::context::task_context(&db, team, &edited.id).unwrap()["updatedAt"],
        edited.updated_at,
    );
}

#[test]
fn duplicate_bind_cannot_replace_a_member_or_steal_another_session() {
    let (_dir, db) = open_test_db();
    let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
    let bind = |member, session| {
        store::bind_member_session(
            &db,
            &detail.team.id,
            member,
            Some(session),
            None,
            None,
            None,
        )
    };
    bind("worker-a", "original").unwrap();
    assert!(bind("worker-b", "original").is_err());
    assert!(bind("worker-a", "new").is_err());
    assert!(bind("worker-b", "").is_err());
    assert_eq!(
        store::get_member(&db, "worker-a")
            .unwrap()
            .session_id
            .as_deref(),
        Some("original")
    );
    assert_eq!(store::get_member(&db, "worker-b").unwrap().session_id, None);
}

#[test]
fn board_and_dispatch_share_glob_conflicts_without_rewriting_ready_tasks() {
    use store::board::{get_board, BoardQuery, BoardView};

    let (_dir, db) = open_test_db();
    let mut input = sample_team_input("/repo");
    input.members[2].worktree_path = Some("/wt/m2".into());
    input.members[2].shared_directory = false;
    let detail = store::create_team(&db, input).unwrap();
    let team = &detail.team.id;
    let mut first = task("Hold");
    first.owned_paths = vec!["src/auth/*.ts".into()];
    let first = store::create_tasks_batch(&db, team, &[first])
        .unwrap()
        .remove(0);
    store::claim_task_atomic(&db, team, &first.id, "lead").unwrap();

    let mut blocked = task("Conflict");
    blocked.owned_paths = vec!["src/auth/session.d.ts".into()];
    blocked.assigned_member_id = Some("worker-a".into());
    blocked.priority = 10;
    let mut separate = blocked.clone();
    separate.title = "Isolated".into();
    separate.assigned_member_id = Some("worker-b".into());
    let mut eligible = task("Eligible");
    eligible.owned_paths = vec!["src/authz/role.ts".into()];
    let mut queue = vec![separate, eligible];
    queue.extend(std::iter::repeat_n(blocked, 120));
    let queued = store::create_tasks_batch(&db, team, &queue).unwrap();
    let test_task = &queued[2];
    let read = |search: &str| {
        get_board(
            &db,
            team,
            &BoardQuery {
                search: search.into(),
                ..Default::default()
            },
        )
        .unwrap()
    };
    assert!(read("Isolated").lease_warnings.is_empty());
    let board = read(&test_task.id);
    assert_eq!(
        board.lease_warnings[&test_task.id].conflicting_task_id,
        first.id
    );
    assert!(board.detail.active_leases.is_empty());
    assert_eq!(board.detail.metrics.active_leases, 1);
    let members = get_board(
        &db,
        team,
        &BoardQuery {
            view: BoardView::Members,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(members.detail.metrics.active_leases, 1);
    assert!(members.detail.active_leases.is_empty());
    let changes = || db.with_connection(|c| Ok(c.total_changes())).unwrap();
    let before = changes();
    for _ in 0..2 {
        assert!(matches!(
            store::claim_task_atomic(&db, team, &test_task.id, "worker-a").unwrap(),
            ClaimOutcome::LeaseConflict { .. }
        ));
    }
    assert_eq!(changes(), before);
    let transport = MockWakeTransport::default();
    transport.set_idle("worker-a");
    let cycle = scheduler::dispatch_ready_or_kickoff(&db, &transport, team).unwrap();
    assert_eq!(cycle.dispatched_tasks, vec![queued[1].id.clone()]);
    assert!(changes() - before < 20);
    assert_eq!(
        store::get_task(&db, &test_task.id).unwrap().updated_at,
        test_task.updated_at
    );
}

#[test]
fn first_live_send_also_flushes_the_oldest_deferred_mail_in_one_turn() {
    let (_dir, db) = open_test_db();
    let team = store::create_team(&db, sample_team_input("/repo"))
        .unwrap()
        .team
        .id;
    let transport = MockWakeTransport::default();
    let send = |body| {
        scheduler::handle_send_message(
            &db,
            &transport,
            &team,
            Some("lead"),
            Some("worker-a"),
            None,
            MailboxKind::Direct,
            "",
            body,
        )
        .unwrap()
    };
    for n in 0..10 {
        store::insert_mailbox(
            &db,
            store::InsertMailboxParams {
                team_id: &team,
                from_member_id: Some("lead"),
                to_member_id: Some("worker-a"),
                task_id: None,
                kind: MailboxKind::Direct,
                subject: "",
                body: &format!("old-mail-{n}"),
                delivery_state: DeliveryState::Deferred,
            },
        )
        .unwrap();
    }
    let sent = send("live-message");
    assert_eq!(sent.message.delivery_state, DeliveryState::Delivered);
    let wakes = transport.wake_log();
    assert_eq!(wakes.len(), 1);
    assert!(wakes[0].1.contains("old-mail-0"));
    assert!(wakes[0].1.contains("old-mail-6"));
    assert!(!wakes[0].1.contains("old-mail-7"));
    assert!(wakes[0].1.contains("live-message"));
    let member = store::get_member(&db, "worker-a").unwrap();
    assert_eq!((member.mailbox_deliveries, member.mailbox_wakes), (8, 1));
    let cycle = scheduler::dispatch_ready_or_kickoff(&db, &transport, &team).unwrap();
    assert_eq!(cycle.mailbox_wakes, 1);
    let next = &transport.wake_log()[1].1;
    assert!(next.contains("old-mail-7") && next.contains("old-mail-9"));
    assert!(!next.contains("live-message"));
}

#[test]
fn cancelled_automatic_turn_releases_its_lease_without_losing_the_live_session() {
    let (_dir, db) = open_test_db();
    let mut work = task("Work");
    work.owned_paths = vec!["src".into()];
    let team = store::create_team(&db, sample_team_input("/repo"))
        .unwrap()
        .team
        .id;
    let assigned = store::create_tasks_batch(&db, &team, &[work])
        .unwrap()
        .remove(0);
    store::bind_member_session(&db, &team, "worker-a", Some("live"), None, None, None).unwrap();
    store::claim_task_atomic(&db, &team, &assigned.id, "worker-a").unwrap();
    let stop = |session| store::interrupt::stop_turn(&db, &team, "worker-a", session).unwrap();
    assert!(!stop("old"));
    assert_eq!(
        store::get_task(&db, &assigned.id).unwrap().status,
        TaskStatus::InProgress
    );
    assert!(stop("live"));
    let detail = store::get_team_detail(&db, &team).unwrap();
    assert_eq!(detail.team.status, TeamStatus::WaitingHuman);
    assert_eq!(detail.tasks[0].status, TaskStatus::Paused);
    assert!(detail.active_leases.is_empty());
    let member = store::get_member(&db, "worker-a").unwrap();
    assert_eq!(member.status, MemberStatus::Paused);
    assert_eq!(member.session_id.as_deref(), Some("live"));
    store::update_team_status(&db, &team, TeamStatus::Active, None).unwrap();
    assert_eq!(
        store::get_member(&db, "worker-a").unwrap().status,
        MemberStatus::Idle
    );
    assert_eq!(
        store::get_task(&db, &assigned.id).unwrap().status,
        TaskStatus::Paused
    );
}

#[test]
fn desktop_creation_requires_local_scope_one_lead_and_a_useful_goal_or_task() {
    let (dir, db) = open_test_db();
    let mut input = sample_team_input("");
    let validate = launching::validate_desktop_team;
    assert!(validate(&input).is_err());
    input.workspace_dir = dir.path().to_string_lossy().into_owned();
    validate(&input).unwrap();
    input.project_id = Some("remote:other".into());
    assert!(validate(&input).is_err());
    input.project_id = None;
    input.members[1].is_lead = true;
    assert!(validate(&input).is_err());
    assert!(store::create_team(&db, input.clone()).is_err());
    assert!(store::list_teams(&db).unwrap().is_empty());
    input.members[1].is_lead = false;
    input.goal.clear();
    assert!(validate(&input).is_err());
    input.tasks.push(task("Direct task"));
    validate(&input).unwrap();
    let team = store::create_team(&db, input.clone()).unwrap().team;
    let mut lead = input.members[0].clone();
    lead.id = Some("another-lead".into());
    assert!(store::add_member(&db, &team.id, lead).is_err());
    let info = store::context::status(&db, &team.id, "worker-b", 0).unwrap();
    assert_eq!(info["myInstructions"], "Verify in terminal");
    assert!(!info.to_string().contains("Implement backend"));
    assert!(store::context::status(&db, &team.id, "outside", 0).is_err());
}

#[test]
fn named_member_writes_commit_once_across_races_reconnect_and_lost_replies() {
    let (dir, db) = open_test_db();
    let team = store::create_team(&db, sample_team_input("/repo"))
        .unwrap()
        .team
        .id;
    store::bind_member_session(
        &db,
        &team,
        "worker-a",
        Some("a"),
        None,
        Some(MemberStatus::Idle),
        None,
    )
    .unwrap();
    let transport = Arc::new(MockWakeTransport::default());
    let handler = Arc::new(BrokerHandler {
        db: db.clone(),
        transport: transport.clone(),
    });
    let grant = MemberTokenGrant {
        team_id: team.clone(),
        member_id: "lead".into(),
        session_id: Some("original".into()),
    };
    let command = |args: &[&str]| {
        let mut argv = vec!["--token".into(), "synthetic".into()];
        argv.extend(args.iter().map(|arg| (*arg).to_string()));
        cli::parse(&argv).unwrap().operation
    };
    let create = command(&[
        "create-task",
        "--request-id",
        "batch-1",
        "--json",
        r#"[{"title":"First","clientKey":"a"},{"title":"Last","dependsOn":["a"]}]"#,
    ]);
    let join = Arc::new(Barrier::new(2));
    let run = || {
        let (handler, grant, create, join) =
            (handler.clone(), grant.clone(), create.clone(), join.clone());
        std::thread::spawn(move || {
            join.wait();
            handler.dispatch(grant, create).unwrap()
        })
    };
    let (first, second) = (run(), run());
    let (a, b) = (first.join().unwrap(), second.join().unwrap());
    assert_ne!(a["replayed"], b["replayed"]);
    assert_eq!(a["tasks"], b["tasks"]);
    assert_eq!(a["tasks"].as_array().unwrap().len(), 2);
    assert_eq!(store::get_team_detail(&db, &team).unwrap().tasks.len(), 2);
    let send = |key: &str, body: &str| {
        command(&[
            "send",
            "--to",
            "worker-a",
            "--request-id",
            key,
            "--body",
            body,
        ])
    };
    let sent = handler
        .dispatch(grant.clone(), send("msg-1", "Please check"))
        .unwrap();
    assert_eq!(sent["replayed"], false);
    assert_eq!(transport.wake_log().len(), 1);
    let mut other_session = grant.clone();
    other_session.session_id = Some("reconnected".into());
    let fresh = BrokerHandler {
        db: Arc::new(Database::open(&dir.path().join("team-test.db")).unwrap()),
        transport: transport.clone(),
    };
    let retry = fresh
        .dispatch(other_session, send("msg-1", "Please check"))
        .unwrap();
    assert_eq!(retry["replayed"], true);
    assert_eq!(sent["message"]["id"], retry["message"]["id"]);
    assert!(retry["deliveries"].as_array().unwrap().is_empty());
    assert_eq!(transport.wake_log().len(), 1);
    for key in ["msg-1", "batch-1", "", "bad id"] {
        assert!(handler
            .dispatch(grant.clone(), send(key, "Different body"))
            .is_err());
    }
    let mut peer = grant.clone();
    peer.member_id = "worker-b".into();
    assert_eq!(
        handler
            .dispatch(peer, send("msg-1", "Please check"))
            .unwrap()["replayed"],
        false
    );
    assert_eq!(
        handler
            .dispatch(grant, send("msg-2", "Please check"))
            .unwrap()["replayed"],
        false
    );
    let detail = store::get_team_detail(&db, &team).unwrap();
    assert_eq!(detail.team.mailbox_count, 3);
    assert_eq!(detail.team.auto_wake_count, 3);
    assert_eq!(
        detail
            .members
            .iter()
            .find(|m| m.id == "lead")
            .unwrap()
            .messages_sent,
        2
    );
}

#[test]
fn missing_turn_token_sides_survive_write_and_member_projection() {
    let (_dir, db) = open_test_db();
    let detail = store::create_team(&db, sample_team_input("/repo")).unwrap();
    let team = &detail.team.id;
    let apply = |input, output| {
        store::record_usage(
            &db,
            team,
            "lead",
            UsageDelta {
                turn_input: input,
                turn_output: output,
                ..Default::default()
            },
        )
        .unwrap();
        store::get_member(&db, "lead").unwrap()
    };
    let first = apply(None, Some(0));
    assert_eq!(
        (
            first.reported_input_tokens,
            first.reported_output_tokens,
            first.reported_turns
        ),
        (None, Some(0), 1)
    );
    let second = apply(Some(50), None);
    assert_eq!(
        (
            second.reported_input_tokens,
            second.reported_output_tokens,
            second.reported_turns
        ),
        (Some(50), Some(0), 2)
    );
    let third = apply(Some(10), Some(6));
    assert_eq!(
        (
            third.reported_input_tokens,
            third.reported_output_tokens,
            third.reported_turns
        ),
        (Some(60), Some(6), 3)
    );
}

#[test]
fn large_fan_in_unlocks_once_and_reads_only_a_bounded_set_of_reports() {
    let (_dir, db) = open_test_db();
    let team = store::create_team(&db, sample_team_input("/repo"))
        .unwrap()
        .team
        .id;
    let mut inputs = Vec::new();
    let mut join = task("Integrate");
    for i in 0..40 {
        let key = format!("stage-{i}");
        let mut part = task(&format!("{}-{i}", "长标题".repeat(24)));
        part.client_key = Some(key.clone());
        join.depends_on.push(key);
        inputs.push(part);
    }
    inputs.push(join);
    let records = store::create_tasks_batch(&db, &team, &inputs).unwrap();
    let dependent = records.last().unwrap();
    assert_eq!(dependent.status, TaskStatus::Blocked);
    db.with_connection(|conn| {
        conn.execute(
            "UPDATE agent_team_tasks SET result_summary = '关键结论', execution_root = ?1 WHERE team_id = ?2",
            rusqlite::params!["/long-folder".repeat(48), team],
        ).map_err(|e| e.to_string())?;
        Ok(())
    }).unwrap();
    for (i, part) in records[..40].iter().enumerate() {
        let (_, next) =
            store::transition_task_status(&db, &team, &part.id, TaskStatus::Completed, None, None)
                .unwrap();
        if i < 39 {
            assert!(next.is_empty());
            continue;
        }
        assert_eq!(next.len(), 1);
        let joined = &next[0];
        assert_eq!(joined.status, TaskStatus::Ready);
        assert_eq!(joined.depends_on.len(), 40);
        assert!(joined.updated_at > dependent.updated_at);
        assert!(joined.upstream_summary.len() <= dag::MAX_UPSTREAM_SUMMARY_BYTES);
        assert!(joined.upstream_summary.contains("另有 24 项"));
        assert_eq!(joined.upstream_summary.matches("关键结论").count(), 16);
        let context = store::context::task_context(&db, &team, &joined.id).unwrap();
        assert_eq!(context["dependsOn"].as_array().unwrap().len(), 40);
    }
}

#[test]
fn inbox_only_broadcast_is_readable_after_restart_without_spending_a_turn() {
    let (dir, db) = open_test_db();
    let team = store::create_team(&db, sample_team_input("/repo"))
        .unwrap()
        .team
        .id;
    for worker in ["worker-a", "worker-b"] {
        store::bind_member_session(
            &db,
            &team,
            worker,
            Some(worker),
            None,
            Some(MemberStatus::Idle),
            None,
        )
        .unwrap();
    }
    let transport = Arc::new(MockWakeTransport::default());
    let handler = BrokerHandler {
        db: db.clone(),
        transport: transport.clone(),
    };
    let grant = MemberTokenGrant {
        team_id: team.clone(),
        member_id: "lead".into(),
        session_id: None,
    };
    let args = [
        "--token",
        "test-only",
        "send",
        "--inbox-only",
        "--request-id",
        "note",
        "--body",
        "Reference only",
    ];
    let argv = args.map(str::to_owned);
    let send = cli::parse(&argv).unwrap().operation;
    let first = handler.dispatch(grant.clone(), send.clone()).unwrap();
    assert_eq!(first["message"]["deliveryState"], "inbox_only");
    assert_eq!(first["deliveries"], json!([]));
    assert_eq!(
        handler.dispatch(grant.clone(), send).unwrap()["replayed"],
        true
    );
    let different = cli::parse(
        &argv
            .into_iter()
            .filter(|arg| arg != "--inbox-only")
            .collect::<Vec<_>>(),
    )
    .unwrap()
    .operation;
    assert!(handler.dispatch(grant, different).is_err());
    assert!(transport.wake_log().is_empty());
    assert!(store::dispatch_snapshot(&db, &team, true)
        .unwrap()
        .deferred
        .is_empty());
    assert_eq!(
        store::context::status(&db, &team, "worker-a", 0).unwrap()["unread"],
        1
    );
    assert_eq!(
        read_inbox(&db, &team, "worker-a", false, true)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        store::list_mailbox(&db, &team, 1).unwrap()[0].delivery_state,
        DeliveryState::InboxOnly
    );
    drop(handler);
    drop(db);
    let reopened = Database::open(&dir.path().join("team-test.db")).unwrap();
    store::recover_on_startup(&reopened).unwrap();
    store::update_team_status(&reopened, &team, TeamStatus::Active, None).unwrap();
    let snapshot = store::dispatch_snapshot(&reopened, &team, true).unwrap();
    assert!(snapshot.deferred.is_empty());
    assert_eq!(snapshot.team.auto_wake_count, 0);
    assert_eq!(snapshot.team.mailbox_count, 1);
    let inbox = read_inbox(&reopened, &team, "worker-b", false, true).unwrap();
    assert_eq!(inbox[0].body, "Reference only");
    let notice = mailbox_notice(&inbox[0]);
    assert_eq!(notice["id"], inbox[0].id);
    assert_eq!(notice["teamId"], team);
    assert!(notice.get("body").is_none() && notice.get("subject").is_none());
    assert!(!notice.to_string().contains("Reference only"));
    assert_eq!(
        store::list_mailbox(&reopened, &team, 1).unwrap()[0].delivery_state,
        DeliveryState::Read
    );
}

#[test]
fn a_live_message_takes_one_slot_after_the_oldest_seven_even_with_thousands_queued() {
    let (_dir, db) = open_test_db();
    let team = store::create_team(&db, sample_team_input("/repo"))
        .unwrap()
        .team
        .id;
    store::bind_member_session(
        &db,
        &team,
        "worker-a",
        Some("active"),
        None,
        Some(MemberStatus::Idle),
        None,
    )
    .unwrap();
    let member = store::get_member(&db, "worker-a").unwrap();
    populate_history(&db, &team, 0, 2000);
    db.with_connection(|conn| {
        conn.execute(
            "UPDATE agent_team_mailbox_receipts SET read_at = NULL, state = 'deferred'",
            [],
        )
        .unwrap();
        // Check the plans used by begin_delivery. Wall time is too noisy to
        // distinguish a bounded queue read from sorting every pending body.
        use rusqlite::StatementStatus::{FullscanStep, Sort, VmStep};
        let cost = |sql: &str, slots: Option<i64>| {
            let mut stmt = conn.prepare(sql).unwrap();
            let mut count = 0;
            {
                let mut rows = match slots {
                    Some(n) => stmt.query(rusqlite::params![member.id, team, "old-1999", n]),
                    None => stmt.query(rusqlite::params![member.id, team, "old-1999"]),
                }.unwrap();
                while rows.next().unwrap().is_some() { count += 1; }
            }
            assert_eq!(count, slots.unwrap_or(1));
            (stmt.get_status(VmStep), stmt.get_status(Sort), stmt.get_status(FullscanStep))
        };
        let baseline = cost(&format!("{} ORDER BY (r.message_id = ?3) DESC, b.created_at, b.rowid LIMIT ?4", store::DEFERRED), Some(8));
        let point = cost(&store::DEFERRED_BY_ID, None);
        let queue = cost(&store::DEFERRED_HEAD, Some(7));
        println!("mail selection n=2000 (VM steps, sorts, scan steps): sorted={baseline:?}, point={point:?}, queue={queue:?}");
        assert_eq!((point.1, point.2, queue.1, queue.2), (0, 0, 0, 0));
        assert!(point.0 + queue.0 < baseline.0 / 10);
        Ok(())
    })
    .unwrap();
    let store::WakeReservation::Reserved(batch) =
        store::begin_delivery(&db, &member, Some("old-1999")).unwrap()
    else {
        panic!("expected delivery");
    };
    let ids = batch
        .iter()
        .map(|entry| entry.id.as_str())
        .collect::<Vec<_>>();
    assert_eq!(
        ids,
        ["old-0", "old-1", "old-2", "old-3", "old-4", "old-5", "old-6", "old-1999"]
    );
    store::finish_delivery(&db, &member, &batch, Some(4000)).unwrap();
    let store::WakeReservation::Reserved(more) = store::begin_delivery(&db, &member, None).unwrap()
    else {
        panic!("expected deferred delivery");
    };
    assert_eq!(more[0].id, "old-7");
    assert_eq!(more.len(), 8);
    assert_eq!(
        store::read_inbox_page(&db, &team, "worker-a", false, None, None)
            .unwrap()
            .messages[0]
            .id,
        "old-0"
    );
}

#[test]
fn inbox_history_cursor_uses_member_receipts_and_never_marks_other_pages_read() {
    let (_dir, db) = open_test_db();
    let team = store::create_team(&db, sample_team_input("/repo"))
        .unwrap()
        .team
        .id;
    populate_history(&db, &team, 0, 18);
    db.with_connection(|conn| {
        conn.execute("UPDATE agent_team_mailbox_receipts SET read_at = NULL", [])
            .unwrap();
        Ok(())
    })
    .unwrap();
    let first = store::read_inbox_page(&db, &team, "worker-a", true, None, None).unwrap();
    assert_eq!(first.next_before.as_deref(), Some("old-14"));
    assert_eq!(first.messages.last().unwrap().id, "old-17");
    let before = first.next_before.as_deref();
    let wrong = store::read_inbox_page(&db, &team, "worker-b", true, None, before).unwrap();
    assert!(wrong.messages.is_empty());
    assert!(store::read_inbox_page(&db, &team, "worker-a", true, Some("old-1"), before).is_err());
    let next = store::read_inbox_page(&db, &team, "worker-a", false, None, before).unwrap();
    assert_eq!(next.next_before.as_deref(), Some("old-10"));
    assert_eq!(next.messages.last().unwrap().id, "old-13");
    assert_eq!(
        read_inbox(&db, &team, "worker-a", false, false)
            .unwrap()
            .len(),
        10
    );
}
