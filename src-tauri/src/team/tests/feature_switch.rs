//! The opt-in switch. No model, account, network or terminal is involved.

use super::*;
use crate::team::feature::{self, DISABLED, MEMBER_PAUSED};

fn enabled(db: &Database) -> bool {
    db.preferences().unwrap().agent_teams_enabled
}

fn set(db: &Database, on: bool) {
    db.update_preferences(|p| p.agent_teams_enabled = on).unwrap();
}

fn statuses(db: &Database) -> Vec<TeamStatus> {
    let mut teams = store::list_teams(db).unwrap();
    teams.sort_by(|a, b| a.name.cmp(&b.name));
    teams.iter().map(|team| team.status).collect()
}

/// Member IDs are global, so every further team needs its own.
fn team(db: &Database, name: &str) -> TeamDetail {
    let mut input = sample_team_input("/repo");
    input.name = name.into();
    for member in &mut input.members {
        member.id = Some(format!("{name}-{}", member.id.take().unwrap()));
    }
    input.tasks = vec![CreateTeamTaskInput { title: "First".into(), ..Default::default() }];
    store::create_team(db, input).unwrap()
}

fn fail_on(db: &Database, trigger: &str) {
    db.with_connection(|conn| conn.execute_batch(trigger).map_err(|e| e.to_string())).unwrap();
}

#[test]
fn turning_off_pauses_running_teams_and_turning_on_resumes_none() {
    let _guard = RUNTIME_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    shutdown();
    let (_dir, db) = open_test_db();
    let a = team(&db, "a");
    let b = team(&db, "b");
    let c = team(&db, "c");
    store::update_team_status(&db, &b.team.id, TeamStatus::WaitingHuman, Some("limit")).unwrap();
    store::update_team_status(&db, &c.team.id, TeamStatus::Completed, None).unwrap();
    store::bind_member_session(&db, &a.team.id, "a-lead", Some("live"), None, None, None).unwrap();

    assert!(!feature::set_enabled(&db, false).unwrap().agent_teams_enabled);
    assert_eq!(statuses(&db), [TeamStatus::Paused, TeamStatus::WaitingHuman, TeamStatus::Completed]);
    let lead = store::get_member(&db, "a-lead").unwrap();
    assert_eq!((lead.session_id.as_deref(), lead.status), (Some("live"), MemberStatus::Paused));
    assert_eq!(store::get_team(&db, &b.team.id).unwrap().pause_reason.as_deref(), Some("limit"));

    assert!(feature::set_enabled(&db, true).unwrap().agent_teams_enabled);
    assert_eq!(statuses(&db)[0], TeamStatus::Paused);
    assert!(!is_ipc_running());
    // Saving the same value again must not stop a team the user resumed.
    resume_team(&db, &a.team.id).unwrap();
    feature::set_enabled(&db, true).unwrap();
    assert_eq!(statuses(&db)[0], TeamStatus::Active);
    shutdown();
}

#[test]
fn a_failed_step_keeps_the_switch_and_the_teams() {
    let _guard = RUNTIME_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    shutdown();
    let (_dir, db) = open_test_db();
    let a = team(&db, "a");
    team(&db, "b");
    prepare_member_launch(&db, &a.team.id, "a-lead").unwrap();
    let untouched = |step: &str| {
        assert!(enabled(&db), "{step}");
        assert_eq!(statuses(&db), [TeamStatus::Active; 2], "{step}");
        assert_eq!(store::get_member(&db, "a-lead").unwrap().status, MemberStatus::Idle, "{step}");
        assert!(is_ipc_running(), "{step}");
    };

    // The second team cannot be paused.
    fail_on(&db, "CREATE TRIGGER fail_pause BEFORE UPDATE ON agent_teams WHEN old.name = 'b'
                  BEGIN SELECT RAISE(ABORT, 'pause failed'); END");
    assert!(feature::set_enabled(&db, false).unwrap_err().contains("pause failed"));
    untouched("pause");
    fail_on(&db, "DROP TRIGGER fail_pause;
                  CREATE TRIGGER fail_save BEFORE UPDATE ON app_settings
                  BEGIN SELECT RAISE(ABORT, 'save failed'); END");
    assert_eq!(feature::set_enabled(&db, false).unwrap_err(), "无法保存本机设置");
    untouched("save");
    fail_on(&db, "DROP TRIGGER fail_save");
    // The listener is gone when the step fails. Running members get it back.
    let stop = || {
        if let Some(server) = runtime().server.lock().unwrap().take() {
            server.stop();
        }
        Err("stop failed".to_owned())
    };
    assert_eq!(feature::set_enabled_with(&db, false, stop).unwrap_err(), "stop failed");
    untouched("stop");

    feature::set_enabled(&db, false).unwrap();
    assert!(!is_ipc_running());
    shutdown();
}

#[test]
fn everything_that_starts_work_is_rejected_while_off() {
    let _guard = RUNTIME_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    shutdown();
    let (_dir, db) = open_test_db();
    let detail = team(&db, "a");
    let (id, task) = (detail.team.id.as_str(), detail.tasks[0].id.as_str());
    let transport = MockWakeTransport::default();
    transport.set_idle("a-worker-a");
    let rejects = |what: &str, result: Result<(), String>| assert_eq!(result.unwrap_err(), DISABLED, "{what}");
    let new_task = || CreateTeamTaskInput { title: "More".into(), ..Default::default() };
    let new_member = || CreateTeamMemberInput { id: None, is_lead: false, ..sample_team_input("/repo").members.remove(1) };

    // The preference alone is off here. An active team of an older version looks the same.
    set(&db, false);
    assert_eq!(statuses(&db), [TeamStatus::Active]);
    rejects("create", create_team(&db, sample_team_input("/repo")).map(drop));
    rejects("add member", add_member(&db, id, new_member()).map(drop));
    rejects("prepare", prepare_member_launch(&db, id, "a-lead").map(drop));
    rejects("listener", ensure_ipc_running(&db).map(drop));
    rejects("bind", store::bind_member_session(&db, id, "a-lead", Some("s"), None, None, None).map(drop));
    rejects("tasks", create_tasks(&db, id, &[new_task()]).map(drop));
    rejects("claim", claim_task(&db, id, task, "a-worker-a").map(drop));
    rejects("retry", retry_task(&db, id, task, None).map(drop));
    rejects("reassign", reassign_task(&db, id, task, None).map(drop));
    rejects("message", send_message(&db, id, None, None, None, MailboxKind::Broadcast, "", "Hi").map(drop));
    let cycle = scheduler::dispatch_ready_or_kickoff(&db, &transport, id).unwrap();
    assert_eq!(cycle, Default::default());
    assert!(transport.wake_log().is_empty());
    let lead = store::get_member(&db, "a-lead").unwrap();
    assert!(!store::try_claim_lead_kickoff(&db, &lead).unwrap());

    pause_team(&db, id, None).unwrap();
    rejects("resume", resume_team(&db, id).map(drop));
    assert!(!is_ipc_running());
    assert_eq!(list_teams(&db).unwrap()[0].members.len(), 3);
    assert_eq!(get_team_detail(&db, id).unwrap().tasks.len(), 1);
    assert_eq!(store::views::overview(&db, id, 0).unwrap().tasks.len(), 1);
    recover_on_startup(&db).unwrap();
    disband_team(&db, id).unwrap();

    // Settings nobody can read never count as permission.
    db.with_connection(|conn| {
        conn.execute("UPDATE app_settings SET value = 'broken' WHERE key = 'preferences'", [])
            .map_err(|e| e.to_string())
    })
    .unwrap();
    assert!(create_team(&db, sample_team_input("/repo")).is_err());
    shutdown();
}

#[test]
fn startup_cleanup_still_runs_while_off() {
    let (_dir, db) = open_test_db();
    let detail = team(&db, "a");
    let (id, task) = (detail.team.id.as_str(), detail.tasks[0].id.as_str());
    store::bind_member_session(&db, id, "a-worker-a", Some("old"), None, None, None).unwrap();
    store::claim_task_atomic(&db, id, task, "a-worker-a").unwrap();
    set(&db, false);
    let report = store::recover_on_startup(&db).unwrap();
    assert_eq!((report.paused_tasks, report.paused_members), (1, 1));
    assert_eq!(store::get_member(&db, "a-worker-a").unwrap().session_id, None);
}

#[test]
fn helpers_of_a_running_member_hear_that_the_team_is_paused() {
    let _guard = RUNTIME_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    shutdown();
    let (_dir, db) = open_test_db();
    let detail = team(&db, "a");
    let id = detail.team.id.as_str();
    let context = prepare_member_launch(&db, id, "a-worker-b").unwrap();
    bind_member_session(&db, id, "a-worker-b", "terminal", Some(&context.token), None).unwrap();
    let ask = || {
        ipc::call(Some(&context.socket_address), &context.token, TeamIpcOperation::TeamStatus { offset: 0 })
    };
    assert!(ask().unwrap().ok);

    // A request that reaches the broker before the listener stops.
    set(&db, false);
    let reply = ask().unwrap();
    assert_eq!((reply.ok, reply.message.as_str()), (false, MEMBER_PAUSED));
    set(&db, true);

    feature::set_enabled(&db, false).unwrap();
    assert!(ask().unwrap_err().contains("团队已暂停"));
    assert_eq!(store::get_member(&db, "a-worker-b").unwrap().session_id.as_deref(), Some("terminal"));

    // The same session works again with its own token, and only the user resumes the team.
    feature::set_enabled(&db, true).unwrap();
    let reply = ask().unwrap();
    assert_eq!(reply.data.unwrap()["team"]["status"], "paused");
    resume_team(&db, id).unwrap();
    assert!(ask().unwrap().ok);
    on_session_ended("terminal");
    assert!(!is_ipc_running());
    shutdown();
}

#[test]
fn a_stop_between_the_reservation_and_the_turn_starts_nothing() {
    // Each trigger lands in the transaction that reserves the work, after its own checks.
    for stop in [
        "UPDATE agent_teams SET status = 'paused' WHERE id = new.team_id",
        "UPDATE app_settings SET value = json_set(value, '$.agent_teams_enabled', json('false')) WHERE key = 'preferences'",
    ] {
        for path in ["task", "kickoff", "mail"] {
            let (_dir, db) = open_test_db();
            let mut input = sample_team_input("/repo");
            if path == "task" {
                input.tasks = vec![CreateTeamTaskInput { title: "First".into(), ..Default::default() }];
            }
            let detail = store::create_team(&db, input).unwrap();
            let id = detail.team.id.as_str();
            let transport = MockWakeTransport::default();
            transport.set_idle(if path == "kickoff" { "lead" } else { "worker-a" });
            fail_on(&db, &format!(
                "CREATE TRIGGER stop_now AFTER INSERT ON agent_team_wake_reservations BEGIN {stop}; END"
            ));
            if path == "mail" {
                scheduler::handle_send_message(
                    &db, &transport, id, Some("lead"), Some("worker-a"), None, MailboxKind::Direct, "Hi", "Body",
                )
                .unwrap();
            } else {
                scheduler::dispatch_ready_or_kickoff(&db, &transport, id).unwrap();
            }
            let count = |sql: &str| {
                db.with_connection(|conn| conn.query_row(sql, [], |r| r.get::<_, i64>(0)).map_err(|e| e.to_string()))
                    .unwrap()
            };
            assert!(transport.wake_log().is_empty(), "{path}: {stop}");
            assert_eq!(store::get_team(&db, id).unwrap().auto_wake_count, 0, "{path}: {stop}");
            assert_eq!(count("SELECT COUNT(*) FROM agent_team_wake_reservations"), 0, "{path}: {stop}");
            assert_eq!(count("SELECT COUNT(*) FROM agent_team_mailbox_receipts WHERE state = 'deferred'"), 1, "{path}: {stop}");

            // The work was kept. It starts once the user continues.
            fail_on(&db, "DROP TRIGGER stop_now");
            set(&db, true);
            if store::get_team(&db, id).unwrap().status != TeamStatus::Active {
                store::update_team_status(&db, id, TeamStatus::Active, None).unwrap();
            }
            scheduler::dispatch_ready_or_kickoff(&db, &transport, id).unwrap();
            assert_eq!(transport.wake_log().len(), 1, "{path}: {stop}");
        }
    }
}
