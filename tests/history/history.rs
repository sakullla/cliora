use crate::adapters::{codex::history as codex,claude::history as claude,grok::history as grok,pi::history as pi,opencode::history as opencode};
use super::*;
use crate::adapters::CODEX;

fn fixtures() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/history")
}

fn file(name: &str) -> HistorySource {
    HistorySource { native_title: None,
        path: fixtures().join(name),
        native_id: None,
        fingerprint: "fixture".into(),
        fingerprint_error: None,
    }
}

fn indexed_id(db: &Database, source: &Path) -> String {
    let canonical = source.canonicalize().unwrap();
    db.with_connection(|conn| {
        let mut statement = conn
            .prepare("SELECT id, source_path FROM history_sessions")
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?
            .into_iter()
            .find(|(_, path)| Path::new(path).canonicalize().ok().as_ref() == Some(&canonical))
            .map(|(id, _)| id)
            .ok_or_else(|| "源尚未建立索引".into())
    })
    .unwrap()
}

#[test]
fn codex_agent_notifications_are_reclassified_once_and_keep_user_links() {
    let temp = tempfile::tempdir().unwrap();
    let fixture = fs::read_to_string(fixtures().join("codex-subagent-notification.jsonl")).unwrap();
    let root = temp.path().join(".codex/sessions");
    fs::create_dir_all(&root).unwrap();
    let path = root.join("rollout-notification.jsonl");
    fs::write(&path, &fixture).unwrap();
    let claude_root = temp.path().join(".claude/projects/fixture");
    fs::create_dir_all(&claude_root).unwrap();
    let claude_path = claude_root.join("22222222-2222-4222-8222-222222222222.jsonl");
    fs::copy(fixtures().join("claude-2.1.jsonl"), &claude_path).unwrap();
    let db = Database::open(&temp.path().join("index.db")).unwrap();
    let registry = Registry::with_adapters(vec![&CODEX, &crate::adapters::CLAUDE]).unwrap();
    refresh(&db, &registry, temp.path()).unwrap();
    let (id, claude_id) = (indexed_id(&db, &path), indexed_id(&db, &claude_path));
    let expected = [
        HistoryMessageKind::AgentNotification,
        HistoryMessageKind::Conversation,
        HistoryMessageKind::Conversation,
        HistoryMessageKind::Conversation,
        HistoryMessageKind::Conversation,
        HistoryMessageKind::Conversation,
    ];
    let kinds = |detail: &HistoryDetail| detail.messages.iter().map(|item| item.kind).collect::<Vec<_>>();
    let first = detail(&db, &id).unwrap();
    assert_eq!(kinds(&first), expected);
    assert_eq!(first.session.title, "请核对示例模块");
    let originals: Vec<String> = fixture.lines().skip(1)
        .map(|line| text_content(&serde_json::from_str::<Value>(line).unwrap()["payload"]["content"])).collect();
    assert_eq!(first.messages.iter().map(|item| item.text.clone()).collect::<Vec<_>>(), originals, "text is stored verbatim");
    assert_eq!(serde_json::to_value(HistoryMessageKind::AgentNotification).unwrap(), "agent_notification");

    // An index written by the previous parser, with the user's own links.
    db.with_connection(|conn| {
        conn.execute_batch("INSERT INTO projects(id,name,path) VALUES ('linked-project','Linked','/fixture/elsewhere');
            UPDATE history_sessions SET project_id='linked-project', favorite=1, title='indexed before';
            UPDATE history_sessions SET source_fingerprint=replace(source_fingerprint,'codex-context-v4|','codex-context-v3|'),
                messages_json=replace(messages_json,'agent_notification','conversation') WHERE tool='codex';")
            .map_err(|error| error.to_string())
    }).unwrap();
    refresh(&db, &registry, temp.path()).unwrap();
    let reread = detail(&db, &id).unwrap();
    assert_eq!(kinds(&reread), expected);
    assert_eq!(reread.session.title, "请核对示例模块");
    assert!(reread.session.favorite);
    assert_eq!(reread.session.project_id.as_deref(), Some("linked-project"));
    assert_eq!(detail(&db, &claude_id).unwrap().session.title, "indexed before", "other adapters keep their index");

    // The new fingerprint is settled: the next scan leaves the row alone.
    db.with_connection(|conn| conn.execute("UPDATE history_sessions SET title='not reread'", [])
        .map(|_| ()).map_err(|error| error.to_string())).unwrap();
    refresh(&db, &registry, temp.path()).unwrap();
    assert_eq!(detail(&db, &id).unwrap().session.title, "not reread");
}

#[test]
fn five_versioned_sources_extract_visible_messages_and_distinct_usage() {
    let codex = codex::parse(&file("codex-0.158.jsonl")).unwrap();
    assert_eq!(
        codex.native_id.as_deref(),
        Some("11111111-1111-4111-8111-111111111111")
    );
    assert_eq!(codex.messages.len(), 2);
    assert!(
        codex.partial,
        "a damaged line must not hide readable messages"
    );
    assert_eq!(
        codex
            .usage
            .iter()
            .map(|item| item.input.unwrap())
            .sum::<u64>(),
        150
    );
    assert_eq!(
        codex
            .usage
            .iter()
            .map(|item| item.cache_read.unwrap())
            .sum::<u64>(),
        60
    );
    assert!(codex.usage.iter().all(|item| item.input_includes_cache));

    let claude = claude::parse(&file("claude-2.1.jsonl")).unwrap();
    assert_eq!(
        claude.usage.len(),
        1,
        "streamed snapshots share one request ID"
    );
    assert_eq!(claude.usage[0].output, Some(12));
    assert_eq!(claude.usage[0].cache_read, Some(20));
    assert!(!claude.usage[0].input_includes_cache);

    let pi = pi::parse(&file("pi-0.87-v3.jsonl")).unwrap();
    assert_eq!(
        pi.native_id.as_deref(),
        Some("33333333-3333-4333-8333-333333333333")
    );
    assert_eq!(
        pi.usage.len(),
        2,
        "standalone usage entries contribute once"
    );
    assert_eq!(
        pi.usage
            .iter()
            .map(|item| item.cache_read.unwrap())
            .sum::<u64>(),
        28
    );

    let grok = grok::parse(&HistorySource { native_title: None,
        path: fixtures().join("grok-1.0"),
        native_id: Some("44444444-4444-4444-8444-444444444444".into()),
        fingerprint: "fixture".into(),
        fingerprint_error: None,
    })
    .unwrap();
    assert_eq!(grok.messages.len(), 2);
    assert_eq!(grok.messages[0].timestamp, None);
    assert_eq!(grok.messages[1].timestamp, None);
    assert!(grok.started_at.is_some());
    assert_eq!(
        grok.usage.len(),
        1,
        "model usage replaces, rather than adds to, session total"
    );
    assert_eq!(grok.usage[0].input, Some(18));
    assert!(!grok.usage[0].input_includes_cache);
    assert_eq!(grok.usage[0].request_count, Some(7));

    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join(".local/share/opencode");
    fs::create_dir_all(&root).unwrap();
    let db = rusqlite::Connection::open(root.join("opencode.db")).unwrap();
    db.execute_batch("CREATE TABLE session (id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, version TEXT, model TEXT);
        CREATE TABLE message (id TEXT, session_id TEXT, data TEXT, time_created INTEGER);
        CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, data TEXT, time_created INTEGER);
        INSERT INTO session VALUES ('ses_fixture','OpenCode fixture','/fixture/project',1790668800000,1790668860000,'1.18.33',NULL);").unwrap();
    db.execute(
        "INSERT INTO message VALUES (?1,?2,?3,?4)",
        params![
            "msg_user",
            "ses_fixture",
            r#"{"role":"user"}"#,
            1790668800000_i64
        ],
    )
    .unwrap();
    db.execute("INSERT INTO message VALUES (?1,?2,?3,?4)",params!["msg_assistant","ses_fixture",r#"{"role":"assistant","modelID":"gpt-5","tokens":{"input":12,"output":8,"reasoning":4,"cache":{"read":3,"write":1}}}"#,1790668801000_i64]).unwrap();
    db.execute(
        "INSERT INTO part VALUES (?1,?2,?3,?4,?5)",
        params![
            "part_user",
            "msg_user",
            "ses_fixture",
            r#"{"type":"text","text":"Hello"}"#,
            1790668800000_i64
        ],
    )
    .unwrap();
    db.execute(
        "INSERT INTO part VALUES (?1,?2,?3,?4,?5)",
        params![
            "part_assistant",
            "msg_assistant",
            "ses_fixture",
            r#"{"type":"text","text":"Welcome"}"#,
            1790668801000_i64
        ],
    )
    .unwrap();
    db.execute(
        "INSERT INTO part VALUES (?1,?2,?3,?4,?5)",
        params![
            "part_step",
            "msg_assistant",
            "ses_fixture",
            r#"{"type":"step-finish","tokens":{"input":12,"output":8,"reasoning":4,"cache":{"read":3,"write":1}}}"#,
            1790668801000_i64
        ],
    )
    .unwrap();
    drop(db);
    let source = opencode::sources(temp.path()).unwrap().pop().unwrap();
    let open = opencode::parse(&source).unwrap();
    assert_eq!(open.native_id.as_deref(), Some("ses_fixture"));
    assert_eq!(open.messages.len(), 2);
    assert_eq!(open.usage.len(), 1);
    assert_eq!(open.usage[0].input, Some(12));
    assert_eq!(open.usage[0].output, Some(12));
    let db = rusqlite::Connection::open(root.join("opencode.db")).unwrap();
    db.execute(
        "UPDATE session SET version = NULL WHERE id = 'ses_fixture'",
        [],
    )
    .unwrap();
    assert!(opencode::parse(&source).unwrap_err().contains("版本"));
}

#[test]
fn claude_counts_subagent_calls_without_replaying_snapshots() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("project");
    let id = "22222222-2222-4222-8222-222222222222";
    fs::create_dir_all(root.join(id).join("subagents")).unwrap();
    fs::write(
        root.join(format!("{id}.jsonl")),
        "\
{\"type\":\"assistant\",\"uuid\":\"a1\",\"requestId\":\"req-main\",\"sessionId\":\"22222222-2222-4222-8222-222222222222\",\"timestamp\":\"2026-09-29T08:00:01Z\",\"message\":{\"id\":\"msg-main\",\"model\":\"claude-opus\",\"usage\":{\"input_tokens\":5,\"output_tokens\":1,\"cache_read_input_tokens\":20,\"cache_creation_input_tokens\":10}}}
{\"type\":\"assistant\",\"uuid\":\"a2\",\"requestId\":\"req-main\",\"timestamp\":\"2026-09-29T08:00:02Z\",\"message\":{\"id\":\"msg-main\",\"model\":\"claude-opus\",\"usage\":{\"input_tokens\":5,\"output_tokens\":12,\"cache_read_input_tokens\":20,\"cache_creation_input_tokens\":10,\"iterations\":[{\"type\":\"message\",\"input_tokens\":5,\"output_tokens\":12,\"cache_read_input_tokens\":20,\"cache_creation_input_tokens\":10},{\"type\":\"advisor_message\",\"model\":\"claude-haiku\",\"input_tokens\":6,\"output_tokens\":2,\"cache_read_input_tokens\":0,\"cache_creation_input_tokens\":0}]}}}
{\"type\":\"assistant\",\"uuid\":\"a3\",\"timestamp\":\"2026-09-29T08:00:03Z\",\"message\":{\"id\":\"msg-skip\",\"model\":\"<synthetic>\",\"usage\":{\"input_tokens\":999,\"output_tokens\":999}}}
",
    )
    .unwrap();
    fs::write(
        root.join(id).join("subagents").join("agent-1.jsonl"),
        "\
{\"type\":\"assistant\",\"uuid\":\"s1\",\"requestId\":\"req-sub\",\"timestamp\":\"2026-09-29T08:00:04Z\",\"message\":{\"id\":\"msg-sub\",\"model\":\"claude-sonnet\",\"usage\":{\"input_tokens\":3,\"output_tokens\":1,\"cache_read_input_tokens\":100,\"cache_creation_input_tokens\":0}}}
{\"type\":\"assistant\",\"uuid\":\"s2\",\"requestId\":\"req-sub\",\"timestamp\":\"2026-09-29T08:00:05Z\",\"message\":{\"id\":\"msg-sub\",\"model\":\"claude-sonnet\",\"usage\":{\"input_tokens\":3,\"output_tokens\":7,\"cache_read_input_tokens\":100,\"cache_creation_input_tokens\":0}}}
",
    )
    .unwrap();
    let session = claude::parse(&HistorySource { native_title: None,
        path: root.join(format!("{id}.jsonl")),
        native_id: None,
        fingerprint: "fixture".into(),
        fingerprint_error: None,
    })
    .unwrap();
    assert_eq!(session.usage.len(), 3);
    assert_eq!(
        session.usage.iter().map(|item| item.input.unwrap()).sum::<u64>(),
        14
    );
    assert_eq!(
        session.usage.iter().map(|item| item.output.unwrap()).sum::<u64>(),
        21
    );
    assert_eq!(
        session
            .usage
            .iter()
            .map(|item| item.cache_read.unwrap())
            .sum::<u64>(),
        120
    );
    assert!(session.usage.iter().any(|item| {
        item.model.as_deref() == Some("claude-haiku") && item.id.contains("advisor")
    }));
    assert!(session.usage.iter().all(|item| !item.input_includes_cache));
    assert!(session.usage.iter().all(|item| item.input != Some(999)));
}


#[test]
fn history_search_previews_match_the_decoded_body_without_reading_unrequested_records() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join(".codex/sessions");
    fs::create_dir_all(&root).unwrap();
    let path = root.join("rollout-search.jsonl");
    fs::copy(fixtures().join("codex-subagent-notification.jsonl"), &path).unwrap();
    let db = Database::open(&temp.path().join("index.db")).unwrap();
    let registry = Registry::with_adapters(vec![&CODEX]).unwrap();
    refresh(&db, &registry, temp.path()).unwrap();
    let id = indexed_id(&db, &path);
    let query = r#"C:\example\测试_50% "demo""#;
    let body = serde_json::json!([
        {"role":"user","text":query,"kind":"project_context","id":"injected"},
        {"role":"user","text":format!("Find {query} now"),"id":"request"}
    ]);
    db.with_connection(|conn| {
        conn.execute("UPDATE history_sessions SET messages_json = ?1 WHERE id = ?2", params![body.to_string(), id])
            .map(|_| ()).map_err(|error| error.to_string())
    }).unwrap();
    let filter = HistoryFilter { search: Some(query.into()), tools: Some(vec!["codex".into(), "other".into()]), limit: Some(1), ..HistoryFilter::default() };
    let listed = list(&db, &filter).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, id);
    assert!(!serde_json::to_string(&listed).unwrap().contains("example"));
    let results = search_previews(&db, &["missing".into(), id.clone(), id.clone()], query).unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].message_id, "request");
    assert_eq!(results[0].hit, query);
    assert_eq!(results[0].before, "Find ");
    assert!(search_previews(&db, &[id], " ").unwrap().is_empty());
    assert_eq!(list(&db, &HistoryFilter { search: None, ..filter }).unwrap().len(), 1);
}
