//! Limits, order, paging and isolation of the workspace projections.

use super::*;
use crate::team::store::views::{self, ActivityCursor, ActivityKind, TeamActivityItem};
use rusqlite::params;

fn new_team(db: &Database, prefix: &str) -> String {
    let mut input = sample_team_input("/repo");
    for member in &mut input.members {
        member.id = Some(format!("{prefix}{}", member.id.take().unwrap()));
    }
    store::create_team(db, input).unwrap().team.id
}

fn sql(db: &Database, action: impl FnOnce(&rusqlite::Connection) -> rusqlite::Result<()>) {
    db.with_connection(|conn| {
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        action(&tx).map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())
    })
    .unwrap();
}

fn put(db: &Database, team: &str, id: &str, status: &str, priority: i32, at: i64) {
    sql(db, |conn| {
        conn.execute(
            "INSERT INTO agent_team_tasks (id, team_id, title, status, priority, created_at, updated_at)
             VALUES (?1, ?2, 'Task ' || ?1, ?3, ?4, ?5, ?5)",
            params![id, team, status, priority, at],
        )
        .map(drop)
    });
}

fn depend(db: &Database, team: &str, task: &str, on: &str) {
    sql(db, |conn| {
        conn.execute(
            "INSERT INTO agent_team_task_deps (team_id, task_id, depends_on_task_id) VALUES (?1, ?2, ?3)",
            [team, task, on],
        )
        .map(drop)
    });
}

#[test]
fn the_team_list_names_each_member_and_session_once() {
    let (_dir, db) = open_test_db();
    let first = new_team(&db, "");
    let second = new_team(&db, "x-");
    store::bind_member_session(&db, &first, "worker-a", Some("s1"), None, Some(MemberStatus::Busy), None).unwrap();
    let list = views::list(&db).unwrap();
    assert_eq!(list.len(), 2);
    let value = serde_json::to_value(list.iter().find(|t| t.team.id == first).unwrap()).unwrap();
    assert_eq!(value["goal"], "Ship feature with independent review");
    assert_eq!(
        value["members"][1],
        json!({
            "id": "worker-a",
            "name": "Worker A",
            "isLead": false,
            "toolId": "codex",
            "sessionId": "s1",
            "lastSessionId": "s1",
            "nativeSessionId": null,
            "status": "busy"
        })
    );
    assert_eq!(value["members"][0]["isLead"], true);
    let other = list.iter().find(|t| t.team.id == second).unwrap();
    assert!(other.members.iter().all(|m| m.id.starts_with("x-") && m.session_id.is_none()));
}

#[test]
fn the_overview_puts_what_needs_the_user_first_and_leaves_contracts_out() {
    let (_dir, db) = open_test_db();
    let team = new_team(&db, "");
    let other = new_team(&db, "x-");
    put(&db, &other, "foreign", "waiting_human", 9, 1);
    for (id, status, priority) in [
        ("pending", "pending", 9), ("blocked", "blocked", 9), ("ready-low", "ready", 0), ("ready-high", "ready", 5),
        ("clash", "ready", 0), ("running", "in_progress", 0), ("checking", "verifying", 0), ("stopped", "paused", 0),
        ("broken", "failed", 0), ("release", "waiting_human", 0), ("done", "completed", 9), ("dropped", "cancelled", 9),
    ] {
        put(&db, &team, id, status, priority, 10);
    }
    depend(&db, &team, "blocked", "running");
    depend(&db, &team, "blocked", "done");
    sql(&db, |conn| {
        conn.execute_batch(
            r#"UPDATE agent_team_tasks SET goal = 'secret contract', owned_paths_json = '["src/a.ts"]',
                 acceptance_criteria_json = '["criterion text"]';
               UPDATE agent_team_tasks SET owned_paths_json = '["docs"]' WHERE id LIKE 'ready-%';
               UPDATE agent_team_tasks SET started_at = 5, claimed_by_member_id = 'worker-a',
                 verification_gate_json = '{"kind":"reviewer","reviewerMemberId":"worker-b","instructions":"private note"}'
                 WHERE id = 'release';"#,
        )?;
        conn.execute(
            "UPDATE agent_team_tasks SET status_reason = ?1 WHERE id = 'broken'",
            ["原因".repeat(400)],
        )?;
        conn.execute(
            "INSERT INTO agent_team_leases (id, team_id, task_id, member_id, worktree_root, path_pattern, acquired_at)
             VALUES ('l', ?1, 'running', 'worker-a', '/repo', 'src', 1)",
            [&team],
        )
        .map(drop)
    });

    let view = views::overview(&db, &team, 0).unwrap();
    let ids: Vec<_> = view.tasks.iter().map(|t| t.id.as_str()).collect();
    assert_eq!(
        ids,
        ["release", "broken", "stopped", "clash", "checking", "running", "ready-high", "ready-low", "blocked", "pending"]
    );
    assert_eq!((view.offset, view.remaining, view.metrics.total_tasks), (0, 0, 12));
    assert_eq!((view.status_counts["ready"], view.status_counts["completed"]), (3, 1));
    let release = &view.tasks[0];
    assert_eq!((release.started_at, release.gate_kind.as_deref()), (Some(5), Some("reviewer")));
    assert_eq!(release.reviewer_member_id.as_deref(), Some("worker-b"));
    assert!(view.tasks[1].status_reason.as_ref().unwrap().len() < 260);
    let clash = view.tasks[3].conflict.as_ref().unwrap();
    assert_eq!((clash.conflicting_task_id.as_str(), clash.requested_pattern.as_str()), ("running", "src/a.ts"));
    // A blocked task waits for its prerequisite anyway, so an overlap is no problem yet.
    assert_eq!((view.tasks[8].open_dependencies, view.tasks[8].conflict.is_none()), (1, true));
    let json = serde_json::to_string(&view.tasks).unwrap();
    assert!(!json.contains("secret contract") && !json.contains("criterion") && !json.contains("private note"));
    assert!(views::overview(&db, "missing", 0).is_err());

    let detail = views::task(&db, &team, "blocked").unwrap();
    assert_eq!(detail.task.goal, "secret contract");
    assert_eq!(detail.task.depends_on, ["done", "running"]);
    assert_eq!(detail.dependencies.len(), 2);
    assert_eq!(detail.conflict.unwrap().conflicting_task_id, "running");
    let running = views::task(&db, &team, "running").unwrap();
    assert_eq!((running.dependents[0].id.as_str(), running.dependent_count), ("blocked", 1));
    assert_eq!(running.active_leases.len(), 1);
    assert_eq!(views::task(&db, &team, "foreign").unwrap_err(), "任务不属于当前团队");
}

#[test]
fn overview_pages_cover_every_open_task_once() {
    let (_dir, db) = open_test_db();
    let team = new_team(&db, "");
    for n in 0..201 {
        put(&db, &team, &format!("t{n:03}"), "ready", 0, 7);
    }
    let first = views::overview(&db, &team, 0).unwrap();
    assert_eq!((first.tasks.len(), first.remaining), (200, 1));
    let second = views::overview(&db, &team, 200).unwrap();
    assert_eq!((second.tasks.len(), second.remaining, second.offset), (1, 0, 200));
    assert_eq!(second.tasks[0].id, "t200");
    let past = views::overview(&db, &team, 900).unwrap();
    assert_eq!((past.tasks.len(), past.remaining), (0, 0));
    sql(&db, |conn| conn.execute("DELETE FROM agent_team_tasks WHERE id = 't200'", []).map(drop));
    assert_eq!(views::overview(&db, &team, 0).unwrap().remaining, 0);
}

#[test]
fn the_graph_keeps_open_work_and_its_prerequisites_when_it_is_cut() {
    let (_dir, db) = open_test_db();
    let team = new_team(&db, "");
    let other = new_team(&db, "x-");
    assert!(views::graph(&db, &team).unwrap().nodes.is_empty());
    put(&db, &other, "foreign", "ready", 0, 1);
    // The prerequisite is the oldest result, so only its relation can keep it.
    put(&db, &team, "base", "completed", 0, 1);
    put(&db, &team, "older", "completed", 0, 1);
    depend(&db, &team, "base", "older");
    for n in 0..498 {
        put(&db, &team, &format!("done{n:03}"), "completed", 0, 100 + n);
    }
    put(&db, &team, "open", "in_progress", 0, 50);
    depend(&db, &team, "open", "base");
    let graph = views::graph(&db, &team).unwrap();
    assert_eq!((graph.nodes.len(), graph.total_tasks, graph.hidden_tasks), (500, 501, 1));
    assert_eq!((graph.nodes[0].id.as_str(), graph.nodes[1].id.as_str()), ("open", "base"));
    assert_eq!(graph.nodes[2].id, "done497");
    assert!(!graph.nodes.iter().any(|n| n.id == "older" || n.id == "foreign"));
    assert_eq!(graph.nodes[1].hidden_dependencies, 1);
    let edges: Vec<_> = graph.edges.iter().map(|e| (e.from.as_str(), e.to.as_str())).collect();
    assert_eq!(edges, [("base", "open")]);

    sql(&db, |conn| conn.execute("DELETE FROM agent_team_tasks WHERE id = 'done000'", []).map(drop));
    let graph = views::graph(&db, &team).unwrap();
    assert_eq!((graph.nodes.len(), graph.hidden_tasks, graph.edges.len()), (500, 0, 2));
}

fn labels(page: &views::TeamActivity) -> Vec<String> {
    page.items
        .iter()
        .map(|item| match item {
            TeamActivityItem::Message { message, .. } => message.id.clone(),
            TeamActivityItem::TaskStarted { task, .. } => format!("start {}", task.id),
            TeamActivityItem::TaskCompleted { task, .. } => format!("done {}", task.id),
        })
        .collect()
}

#[test]
fn activity_merges_messages_and_tasks_and_filters_by_member() {
    let (_dir, db) = open_test_db();
    let team = new_team(&db, "");
    let other = new_team(&db, "x-");
    put(&db, &team, "one", "completed", 0, 1);
    put(&db, &team, "two", "in_progress", 0, 1);
    put(&db, &team, "idle", "ready", 0, 1);
    put(&db, &other, "foreign", "in_progress", 0, 1);
    sql(&db, |conn| {
        conn.execute_batch(
            "UPDATE agent_team_tasks SET started_at = 10, completed_at = 20, claimed_by_member_id = 'worker-a',
               result_summary = 'Shipped' WHERE id = 'one';
             UPDATE agent_team_tasks SET started_at = 20, claimed_by_member_id = 'worker-b' WHERE id = 'two';
             UPDATE agent_team_tasks SET started_at = 99 WHERE id = 'foreign';",
        )
    });
    let send = |from: Option<&str>, to: Option<&str>, id: &str, at: i64| {
        let message = store::insert_mailbox(&db, store::InsertMailboxParams {
            team_id: &team, from_member_id: from, to_member_id: to, task_id: Some("one"),
            kind: MailboxKind::Direct, subject: "S", body: "Full text", delivery_state: DeliveryState::InboxOnly,
        }).unwrap();
        sql(&db, |conn| {
            conn.execute_batch("PRAGMA defer_foreign_keys = ON")?;
            conn.execute("UPDATE agent_team_mailbox_receipts SET message_id = ?1 WHERE message_id = ?2", [id, &message.id])?;
            conn.execute("UPDATE agent_team_mailbox SET id = ?1, created_at = ?3 WHERE id = ?2", params![id, message.id, at]).map(drop)
        });
    };
    send(Some("lead"), Some("worker-a"), "direct", 15);
    send(Some("worker-a"), None, "broadcast", 20);
    send(Some("lead"), Some("lead"), "note", 21);

    let all = views::activity(&db, &team, None, None).unwrap();
    assert_eq!(labels(&all), ["note", "broadcast", "done one", "start two", "direct", "start one"]);
    assert!(all.next_cursor.is_none());
    let json = serde_json::to_value(&all).unwrap();
    assert_eq!(json["items"][1]["kind"], "message");
    assert_eq!(json["items"][1]["message"]["body"], "Full text");
    assert_eq!(json["items"][1]["task"]["title"], "Task one");
    assert_eq!(json["items"][2]["summary"], "Shipped");
    assert_eq!(json["items"][2]["memberId"], "worker-a");

    let member = |id: &str| labels(&views::activity(&db, &team, Some(id), None).unwrap());
    assert_eq!(member("worker-a"), ["broadcast", "done one", "direct", "start one"]);
    assert_eq!(member("worker-b"), ["broadcast", "start two"]);
    assert_eq!(member("lead"), ["note", "broadcast", "direct"]);
    assert!(views::activity(&db, &team, Some("x-lead"), None).is_err());
}

#[test]
fn activity_pages_are_exact_even_when_everything_shares_a_millisecond() {
    let (_dir, db) = open_test_db();
    let team = new_team(&db, "");
    sql(&db, |conn| {
        for n in 0..50 {
            let at = 100 + i64::from(n / 40);
            conn.execute(
                "INSERT INTO agent_team_tasks (id, team_id, title, status, created_at, updated_at, started_at, completed_at)
                 VALUES (?1, ?2, 'T', 'completed', 1, 1, ?3, ?3)",
                params![format!("t{n:02}"), team, at],
            )?;
            conn.execute(
                "INSERT INTO agent_team_mailbox (id, team_id, body, created_at) VALUES (?1, ?2, 'B', ?3)",
                params![format!("m{n:02}"), team, at],
            )?;
        }
        Ok(())
    });
    let mut cursor: Option<ActivityCursor> = None;
    let mut seen = Vec::new();
    let mut sizes = Vec::new();
    loop {
        let page = views::activity(&db, &team, None, cursor.as_ref()).unwrap();
        sizes.push(page.items.len());
        seen.extend(labels(&page));
        if seen.len() == 40 {
            // A new entry belongs to a fresh first page, never to the next one.
            put(&db, &team, "late", "in_progress", 0, 1);
            sql(&db, |conn| conn.execute("UPDATE agent_team_tasks SET started_at = 500 WHERE id = 'late'", []).map(drop));
        }
        cursor = page.next_cursor;
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(sizes, [40, 40, 40, 30]);
    assert_eq!(seen.iter().collect::<std::collections::HashSet<_>>().len(), 150);
    assert!(!seen.contains(&"start late".to_owned()));
    let wire = json!({"at": 100, "kind": "task_started", "id": "t00"});
    let parsed: ActivityCursor = serde_json::from_value(wire.clone()).unwrap();
    assert_eq!(parsed.kind, ActivityKind::TaskStarted);
    assert_eq!(serde_json::to_value(&parsed).unwrap(), wire);
}

/// Run with `--nocapture` to record sizes and times. Only the sizes are asserted.
#[test]
fn response_sizes_stay_bounded_with_long_contracts() {
    for total in [200usize, 2000] {
        let (_dir, db) = open_test_db();
        let team = new_team(&db, "");
        sql(&db, |conn| {
            let (goal, criteria) = ("G".repeat(1000), json!(vec!["C".repeat(100); 5]).to_string());
            for n in 0..total {
                let status = match n % 10 {
                    0 => "in_progress",
                    1 | 2 => "ready",
                    3 | 4 => "blocked",
                    _ => "completed",
                };
                conn.execute(
                    "INSERT INTO agent_team_tasks (id, team_id, title, goal, status, owned_paths_json,
                       acceptance_criteria_json, result_summary, created_at, updated_at, started_at, completed_at,
                       claimed_by_member_id)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?4, ?8, ?8, ?8,
                       CASE WHEN ?5 = 'completed' THEN ?8 END, 'worker-a')",
                    params![
                        format!("00000000-0000-4000-8000-{n:012}"), team, format!("Implement part {n} of the feature"),
                        goal, status, json!([format!("src/part{n}")]).to_string(), criteria, n as i64
                    ],
                )?;
                for back in [1, 7] {
                    if n >= back {
                        conn.execute(
                            "INSERT INTO agent_team_task_deps VALUES (?1, ?2, ?3)",
                            params![team, format!("00000000-0000-4000-8000-{n:012}"), format!("00000000-0000-4000-8000-{:012}", n - back)],
                        )?;
                    }
                }
                if n % 10 == 0 {
                    conn.execute(
                        "INSERT INTO agent_team_leases (id, team_id, task_id, member_id, worktree_root, path_pattern, acquired_at)
                         VALUES (?1, ?2, ?3, 'worker-a', '/repo', ?4, 1)",
                        params![format!("l{n}"), team, format!("00000000-0000-4000-8000-{n:012}"), format!("src/part{n}")],
                    )?;
                }
                conn.execute(
                    "INSERT INTO agent_team_mailbox (id, team_id, from_member_id, task_id, body, created_at)
                     VALUES (?1, ?2, 'worker-a', ?3, ?4, ?5)",
                    params![format!("m{n}"), team, format!("00000000-0000-4000-8000-{n:012}"), "B".repeat(500), n as i64],
                )?;
            }
            Ok(())
        });
        let measure = |name: &str, read: &dyn Fn() -> String| {
            let mut times: Vec<_> = (0..15)
                .map(|_| {
                    let start = std::time::Instant::now();
                    let size = read().len();
                    (start.elapsed(), size)
                })
                .collect();
            times.sort();
            println!("tasks={total} {name}: {} bytes, median {:?}, max {:?}", times[7].1, times[7].0, times[14].0);
            times[7].1
        };
        let json = |value: serde_json::Result<String>| value.unwrap();
        let last = format!("00000000-0000-4000-8000-{:012}", total - 1);
        measure("team_list", &|| json(serde_json::to_string(&views::list(&db).unwrap())));
        let overview = measure("team_get_overview", &|| json(serde_json::to_string(&views::overview(&db, &team, 0).unwrap())));
        let graph = measure("team_get_graph", &|| json(serde_json::to_string(&views::graph(&db, &team).unwrap())));
        let task = measure("team_get_task", &|| json(serde_json::to_string(&views::task(&db, &team, &last).unwrap())));
        let activity = measure("team_get_activity", &|| json(serde_json::to_string(&views::activity(&db, &team, None, None).unwrap())));
        measure("team_get_detail (existing)", &|| json(serde_json::to_string(&store::get_team_detail(&db, &team).unwrap())));
        assert!(overview < 128 * 1024 && graph < 256 * 1024 && task < 16 * 1024 && activity < 64 * 1024);
    }
}

#[test]
fn an_unassigned_task_only_conflicts_when_no_member_has_a_free_directory() {
    let (_dir, db) = open_test_db();
    let team = new_team(&db, "");
    put(&db, &team, "running", "in_progress", 0, 1);
    put(&db, &team, "open", "ready", 0, 2);
    sql(&db, |conn| {
        conn.execute_batch(
            r#"UPDATE agent_team_tasks SET owned_paths_json = '["src/a.ts"]';
               UPDATE agent_team_members SET worktree_path = '/tree-b' WHERE id = 'worker-b';"#,
        )?;
        conn.execute(
            "INSERT INTO agent_team_leases (id, team_id, task_id, member_id, worktree_root, path_pattern, acquired_at)
             VALUES ('l', ?1, 'running', 'worker-a', '/repo', 'src', 1)",
            [&team],
        )
        .map(drop)
    });
    let conflicts = || {
        let row = views::overview(&db, &team, 0).unwrap().tasks.into_iter().find(|t| t.id == "open").unwrap();
        (row.conflict.is_some(), views::task(&db, &team, "open").unwrap().conflict.is_some())
    };
    let change = |set: &str| {
        sql(&db, |conn| conn.execute(&format!("UPDATE agent_team_tasks SET {set} WHERE id = 'open'"), []).map(drop))
    };
    assert_eq!(conflicts(), (false, false));
    // A reviewer never gets the task, so the free directory does not help.
    change(r#"verification_gate_json = '{"kind":"reviewer","reviewerMemberId":"worker-b"}'"#);
    assert_eq!(conflicts(), (true, true));
    change("verification_gate_json = NULL, assigned_member_id = 'worker-a'");
    assert_eq!(conflicts(), (true, true));
    change("assigned_member_id = 'worker-b'");
    assert_eq!(conflicts(), (false, false));
}
