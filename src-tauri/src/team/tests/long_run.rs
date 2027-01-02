//! Exercise a single-slot team through repeated task, message and restart
//! cycles. No model, real account, network or terminal is involved.

use super::*;

#[test]
fn task_mail_and_replay_across_restart() {
    run_cycles(4);
}

#[test]
#[ignore = "long local scheduling and receipt exercise"]
fn sustained_coordination() {
    run_cycles(256);
}

fn run_cycles(count: u64) {
    let (dir, mut db) = open_test_db();
    let mut input = sample_team_input("/repo");
    input.max_concurrency = Some(1);
    input.config = Some(json!({"maxTotalWakes": count * 2, "leadOnlyPlanning": true}));
    let team = store::create_team(&db, input).unwrap().team.id;
    let transport = Arc::new(MockWakeTransport::default());
    transport.set_idle("worker-a");
    *transport.active_turns.lock().unwrap() = Some(Vec::new());
    let settle = || {
        let mut active = transport.active_turns.lock().unwrap();
        let turns = active.as_mut().unwrap();
        assert_eq!(turns.len(), 1);
        turns.clear();
    };
    let mut previous = None;
    let mut last_request = None;
    for iteration in 0..count {
        if iteration == count / 2 {
            drop(db);
            db = Arc::new(Database::open(&dir.path().join("team-test.db")).unwrap());
            let recovery = store::recover_on_startup(&db).unwrap();
            assert_eq!((recovery.paused_tasks, recovery.released_leases), (0, 0));
            store::update_team_status(&db, &team, TeamStatus::Active, None).unwrap();
            assert_eq!(
                store::get_team(&db, &team).unwrap().auto_wake_count,
                iteration * 2
            );
        }
        let session = if iteration < count / 2 {
            "original"
        } else {
            "reopened"
        };
        if iteration == 0 || iteration == count / 2 {
            for member in ["lead", "worker-a"] {
                store::bind_member_session(
                    &db,
                    &team,
                    member,
                    Some(&format!("{member}-{session}")),
                    None,
                    Some(MemberStatus::Idle),
                    None,
                )
                .unwrap();
            }
        }
        let handler = BrokerHandler {
            db: db.clone(),
            transport: transport.clone(),
        };
        let grant = |member: &str| MemberTokenGrant {
            team_id: team.clone(),
            member_id: member.to_owned(),
            session_id: Some(format!("{member}-{session}")),
        };
        if let Some(request) = last_request.take() {
            let replay = handler.dispatch(grant("lead"), request).unwrap();
            assert_eq!(replay["replayed"], true);
            assert_eq!(replay["tasks"][0]["status"], "completed");
            assert_eq!(replay["autoDispatched"], json!([]));
        }
        let create = TeamIpcOperation::CreateTasks {
            request_id: Some(format!("batch-{iteration}")),
            tasks: vec![CreateTeamTaskInput {
                title: format!("Cycle {iteration}"),
                assigned_member_id: Some("worker-a".into()),
                owned_paths: vec!["src/shared.ts".into()],
                depends_on: previous.take().into_iter().collect(),
                ..Default::default()
            }],
        };
        let receipt = handler.dispatch(grant("lead"), create.clone()).unwrap();
        let id = receipt["tasks"][0]["id"].as_str().unwrap().to_owned();
        assert_eq!(receipt["autoDispatched"], json!([id]));
        last_request = Some(create);
        // A task owns the only slot. A burst must stay queued until it
        // finishes, even if the sender has to retry every request.
        for n in 0..8 {
            let send = TeamIpcOperation::SendMessage {
                request_id: Some(format!("mail-{iteration}-{n}")),
                task_id: Some(id.clone()),
                to_member_id: Some("worker-a".into()),
                subject: None,
                body: format!("Check {iteration}/{n}"),
                inbox_only: false,
            };
            let original = handler.dispatch(grant("lead"), send.clone()).unwrap();
            let replay = handler.dispatch(grant("lead"), send).unwrap();
            assert_eq!(original["message"], replay["message"]);
            assert_eq!(replay["replayed"], true);
        }
        let result = handler
            .dispatch(
                grant("worker-a"),
                TeamIpcOperation::CompleteTask {
                    task_id: id.clone(),
                    result_summary: format!("Checked cycle {iteration}"),
                    reviewer_decision: None,
                    reviewer_notes: None,
                },
            )
            .unwrap();
        assert_eq!(result["task"]["status"], "completed");
        previous = Some(id);
        settle();
        let cycle = scheduler::dispatch_ready_or_kickoff(&db, transport.as_ref(), &team).unwrap();
        assert_eq!(cycle.mailbox_wakes, 1);
        assert_eq!(cycle.budget_tripped, iteration + 1 == count);
        let inbox = store::read_inbox_page(&db, &team, "worker-a", false, None, None).unwrap();
        assert_eq!(inbox.messages.len(), 8);
        assert!(!inbox.has_more);
        assert_eq!(inbox.messages[7].body, format!("Check {iteration}/7"));
        settle();
    }
    let member = store::get_member(&db, "worker-a").unwrap();
    assert_eq!(member.auto_wake_count, count * 2);
    assert_eq!(
        (member.mailbox_wakes, member.mailbox_deliveries),
        (count, count * 8)
    );
    let snapshot = store::context::status(&db, &team, "worker-a", 0).unwrap();
    assert_eq!(snapshot["team"]["status"], "waiting_human");
    assert_eq!(snapshot["metrics"]["completedTasks"], count);
    assert_eq!(snapshot["metrics"]["mailboxCount"], 8 * count);
    assert_eq!(snapshot["metrics"]["activeLeases"], 0);
    assert_eq!(snapshot["unread"], 0);
    let pending: i64 = db
        .with_connection(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM agent_team_wake_reservations",
                [],
                |r| r.get(0),
            )
            .map_err(|err| err.to_string())
        })
        .unwrap();
    assert_eq!(pending, 0);
    let prompts = transport.wakes.lock().unwrap();
    let bytes: usize = prompts.iter().map(|(_, prompt)| prompt.len()).sum();
    assert_eq!(prompts.len() as u64, 2 * count);
    assert_eq!(member.wake_prompt_bytes, bytes as u64);
    println!(
        "cycles={count}, messages={}, wakes={}, prompt bytes={bytes}, status bytes={}",
        count * 8,
        prompts.len(),
        snapshot.to_string().len()
    );
}
