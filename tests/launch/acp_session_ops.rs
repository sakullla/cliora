//! Session operations an ACP conversation offers beyond a turn: login
//! (`authenticate`), structured questions (`elicitation/create`), prompts with
//! attachments, the project file list for `@` references, the agent's own
//! session history (list, resume, load, delete) and the restore record fixes.
//! The agent is the same in-memory script as `acp.rs`; files are real, in
//! temporary directories, so nothing here starts a CLI or calls a model.
use super::tests::{messages, pair, snapshot_of, spec, temp_dir, wait_for, Agent};
use super::*;
use base64::Engine;
use std::sync::mpsc::channel;
use std::time::Duration;

fn reply(agent: &Agent, frame: &Value, result: Value) {
    agent.send(json!({ "jsonrpc": "2.0", "id": frame["id"], "result": result }));
}

/// Answer initialize with the given result.
fn initialize(agent: &mut Agent, result: Value) -> Value {
    let frame = agent.next_line();
    assert_eq!(frame["method"], "initialize");
    reply(agent, &frame, result);
    frame
}

/// Answer the next session/new with a session id.
fn create(agent: &mut Agent, native: &str) -> Value {
    let frame = agent.next_line();
    assert_eq!(frame["method"], "session/new", "{frame}");
    reply(agent, &frame, json!({ "sessionId": native }));
    frame
}

/// Every frame the host still writes until it closes the connection.
fn drain(agent: &mut Agent) -> Vec<Value> {
    while let Ok(chunk) = agent.inbox.recv() {
        agent.buffer.extend_from_slice(&chunk);
    }
    let text = String::from_utf8(std::mem::take(&mut agent.buffer)).unwrap();
    text.lines().filter(|line| !line.trim().is_empty()).map(|line| serde_json::from_str(line).unwrap()).collect()
}

// ---------------------------------------------------------------- login

// ---------------------------------------------------------------- elicitation

// ---------------------------------------------------------------- attachments

fn png() -> String {
    base64::engine::general_purpose::STANDARD.encode([0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])
}

fn image(mime: &str, data: String) -> AcpAttachment {
    AcpAttachment::Image { mime_type: mime.into(), data_base64: data }
}

fn file(path: impl Into<String>) -> AcpAttachment {
    AcpAttachment::File { path: path.into(), upload: None }
}

#[test]
fn files_inside_are_embedded_or_linked_and_files_outside_need_approval() {
    let temp = temp_dir();
    let directory = temp.path().join("project");
    std::fs::create_dir_all(&directory).unwrap();
    std::fs::write(directory.join("notes.md"), "# 标题\n正文\n").unwrap();
    std::fs::write(directory.join("big.log"), "a".repeat(600 * 1024)).unwrap();
    std::fs::write(directory.join("binary.bin"), [0xff, 0xfe, 0x00, 0x01]).unwrap();
    let outside = temp.path().join("outside.txt");
    std::fs::write(&outside, "目录外的内容").unwrap();
    let (io, mut agent) = pair();
    let (prompts_tx, prompts_rx) = channel();
    let worker = std::thread::spawn(move || {
        initialize(
            &mut agent,
            json!({ "protocolVersion": 1, "agentCapabilities": { "promptCapabilities": { "image": false, "embeddedContext": true } } }),
        );
        create(&mut agent, "session-1");
        for _ in 0..2 {
            let prompt = agent.next_line();
            assert_eq!(prompt["method"], "session/prompt");
            let _ = prompts_tx.send(prompt.clone());
            reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        }
        drain(&mut agent)
    });
    let snapshot = open(spec(&std::fs::canonicalize(&directory).unwrap()), io).unwrap();
    let id = snapshot.id.clone();

    // No image capability: refused before a turn exists.
    let refused = prompt_with(&id, "看图", &[image("image/png", png())], None).unwrap_err();
    assert!(refused.contains("图片"), "{refused}");
    assert!(messages(&snapshot_of(&id)).is_empty(), "被拒绝的提示不进入时间线");
    assert_eq!(snapshot_of(&id).state, "ready");

    let big = directory.join("big.log").display().to_string();
    prompt_with(&id, "看看这些", &[file("notes.md"), file(big), file("binary.bin")], None).unwrap();
    let sent = prompts_rx.recv_timeout(Duration::from_secs(8)).unwrap();
    let blocks = sent["params"]["prompt"].as_array().unwrap().clone();
    assert_eq!(blocks.len(), 4, "{blocks:?}");
    assert_eq!(blocks[0], json!({ "type": "text", "text": "看看这些" }));
    assert_eq!(blocks[1]["type"], "resource", "小文本文件在 embeddedContext 下内嵌");
    assert_eq!(blocks[1]["resource"]["text"], "# 标题\n正文\n");
    assert_eq!(blocks[1]["resource"]["mimeType"], "text/markdown");
    assert!(blocks[1]["resource"]["uri"].as_str().unwrap().starts_with("file:///"));
    assert!(blocks[1]["resource"]["uri"].as_str().unwrap().ends_with("/project/notes.md"));
    assert_eq!(blocks[2]["type"], "resource_link", "超过 512 KiB 的文件只发送引用");
    assert_eq!(blocks[2]["name"], "big.log");
    assert_eq!(blocks[2]["size"], 600 * 1024);
    assert_eq!(blocks[3]["type"], "resource_link", "非文本文件只发送引用");
    wait_until_idle(&id, Duration::from_secs(8)).unwrap();
    let user = messages(&snapshot_of(&id)).into_iter().find(|message| message.role == "user").unwrap();
    assert_eq!(user.text, "看看这些");
    let labels: Vec<(&str, &str, Option<&str>)> =
        user.attachments.iter().map(|label| (label.kind, label.name.as_str(), label.delivery)).collect();
    assert_eq!(
        labels,
        [("file", "notes.md", Some("embedded")), ("file", "big.log", Some("link")), ("file", "binary.bin", Some("link"))]
    );
    let serialized = serde_json::to_string(&snapshot_of(&id)).unwrap();
    assert!(!serialized.contains("aaaaaaaaaaaaaaaa"), "附件内容不进入快照");

    // Outside the directory: the user approves once, then the prompt is sent.
    let outside_text = outside.display().to_string();
    let (done_tx, done_rx) = channel();
    let session = id.clone();
    let path = outside_text.clone();
    std::thread::spawn(move || {
        let _ = done_tx.send(prompt_with(&session, "", &[file(path)], None));
    });
    let card = wait_for(|| snapshot_of(&id).pending.first().cloned(), "目录外附件的审批卡");
    respond_access(&id, &card, "once").unwrap();
    done_rx.recv_timeout(Duration::from_secs(8)).unwrap().unwrap();
    let sent = prompts_rx.recv_timeout(Duration::from_secs(8)).unwrap();
    let blocks = sent["params"]["prompt"].as_array().unwrap().clone();
    assert_eq!(blocks.len(), 1, "空文本不发送文本块");
    assert_eq!(blocks[0]["resource"]["text"], "目录外的内容");
    wait_until_idle(&id, Duration::from_secs(8)).unwrap();

    // Denied: nothing is sent and the turn never starts.
    let (done_tx, done_rx) = channel();
    let session = id.clone();
    std::thread::spawn(move || {
        let _ = done_tx.send(prompt_with(&session, "再看一次", &[file(outside_text)], None));
    });
    let card = wait_for(|| snapshot_of(&id).pending.first().cloned(), "第二张审批卡");
    respond_access(&id, &card, "deny").unwrap();
    let denied = done_rx.recv_timeout(Duration::from_secs(8)).unwrap().unwrap_err();
    assert!(denied.contains("拒绝"), "{denied}");
    let after = snapshot_of(&id);
    assert_eq!(after.state, "ready");
    assert!(!messages(&after).iter().any(|message| message.text == "再看一次"));
    close(&id).unwrap();
    let rest = worker.join().unwrap();
    assert!(rest.iter().all(|frame| frame["method"] != "session/prompt"), "被拒绝的附件不发出提示");
}

fn phone(device: &str) -> crate::mobile_remote::rpc_handler::RpcContext {
    crate::mobile_remote::rpc_handler::RpcContext {
        db: Arc::new(crate::database::Database::open(Path::new(":memory:")).unwrap()),
        app: None,
        device_id: device.into(),
        device_name: "Phone".into(),
        transport: mobile_protocol::TransportKind::Lan,
    }
}

fn rpc(ctx: &crate::mobile_remote::rpc_handler::RpcContext, request: mobile_protocol::RpcRequest) -> mobile_protocol::RpcResult {
    tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap()
        .block_on(crate::mobile_remote::rpc_handler::dispatch_rpc(ctx.clone(), request))
}

fn rpc_error(ctx: &crate::mobile_remote::rpc_handler::RpcContext, request: mobile_protocol::RpcRequest) -> mobile_protocol::RpcErrorPayload {
    match rpc(ctx, request) {
        mobile_protocol::RpcResult::Err { error } => error,
        other => panic!("expected an error, got {other:?}"),
    }
}

fn rpc_ok(ctx: &crate::mobile_remote::rpc_handler::RpcContext, request: mobile_protocol::RpcRequest) -> mobile_protocol::RpcResponse {
    match rpc(ctx, request) {
        mobile_protocol::RpcResult::Ok { data } => data,
        other => panic!("expected an answer, got {other:?}"),
    }
}

fn upload(ctx: &crate::mobile_remote::rpc_handler::RpcContext, id: &str, name: &str, content: &[u8]) {
    for (index, chunk) in content.chunks(mobile_protocol::ATTACHMENT_CHUNK_BYTES).enumerate() {
        rpc_ok(ctx, mobile_protocol::RpcRequest::AcpAttachmentUpload {
            upload_id: id.into(),
            name: name.into(),
            mime_type: String::new(),
            total_bytes: content.len() as u64,
            offset: (index * mobile_protocol::ATTACHMENT_CHUNK_BYTES) as u64,
            data_base64: base64::engine::general_purpose::STANDARD.encode(chunk),
        });
    }
}

fn send_prompt(session: &str, text: &str, uploads: &[&str]) -> mobile_protocol::RpcRequest {
    mobile_protocol::RpcRequest::AcpSendPrompt { session_id: session.into(), text: text.into(), attachments: uploaded(uploads) }
}

fn uploaded(ids: &[&str]) -> Vec<mobile_protocol::RemoteAcpAttachment> {
    ids.iter().map(|id| mobile_protocol::RemoteAcpAttachment::Uploaded { upload_id: (*id).into() }).collect()
}

#[test]
fn the_environment_of_a_waiting_command_is_shown_on_the_desktop_only() {
    use mobile_protocol::RpcRequest;
    let temp = temp_dir();
    let directory = temp.path().join("project");
    let outside = temp.path().join("outside");
    std::fs::create_dir_all(&directory).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    let (io, mut agent) = pair();
    let (answer_tx, answer_rx) = channel();
    let worker = std::thread::spawn(move || {
        initialize(&mut agent, json!({ "protocolVersion": 1, "agentCapabilities": {} }));
        create(&mut agent, "session-1");
        let prompt = agent.next_line();
        agent.send(json!({ "jsonrpc": "2.0", "id": 701, "method": "terminal/create", "params": {
            "sessionId": "session-1", "command": "node", "args": ["run.js"], "cwd": outside,
            "env": [{ "name": "PATH", "value": "/tmp/canary-bin" }, { "name": "MODE", "value": "" }]
        } }));
        let _ = answer_tx.send(agent.next_line());
        reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        drain(&mut agent);
    });
    let id = open(spec(&std::fs::canonicalize(&directory).unwrap()), io).unwrap().id;
    prompt_with(&id, "运行", &[], None).unwrap();
    let card = wait_for(|| snapshot_of(&id).pending.first().cloned(), "命令的审批卡");
    let access = || snapshot_of(&id).timeline.into_iter().find_map(|item| match item {
        AcpTimelineItem::Access(entry) => Some(entry),
        _ => None,
    }).unwrap();
    let variable = |name: &str, value: &str| AcpEnvVariable { name: name.into(), value: value.into() };
    assert_eq!(access().environment, [variable("PATH", "/tmp/canary-bin"), variable("MODE", "")]);

    let ctx = phone("env-phone");
    for request in [
        RpcRequest::AcpGetSnapshot { session_id: id.clone(), tail_limit: None, before_seq: None },
        RpcRequest::AcpCatchUp { session_id: id.clone(), after_seq: 0 },
        RpcRequest::AcpListSessions,
    ] {
        let sent = serde_json::to_string(&rpc_ok(&ctx, request)).unwrap();
        assert!(sent.contains("run.js"), "手机仍收到命令本身");
        assert!(!sent.contains("canary-bin") && !sent.contains("\"environment\""), "{sent}");
    }

    respond_access(&id, &card, "deny").unwrap();
    let answer = answer_rx.recv_timeout(Duration::from_secs(8)).unwrap();
    assert!(answer.get("error").is_some(), "{answer}");
    assert_eq!(access().decision, "denied");
    assert!(access().environment.is_empty(), "答复后不再保留环境变量");
    close(&id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_phone_sends_and_queues_uploaded_files_without_an_approval() {
    use mobile_protocol::{ErrorCode, RpcRequest};
    let temp = temp_dir();
    let (io, mut agent) = pair();
    let (prompts_tx, prompts_rx) = channel();
    let (go_tx, go_rx) = channel::<()>();
    let (read_tx, read_rx) = channel();
    let worker = std::thread::spawn(move || {
        initialize(&mut agent, json!({ "protocolVersion": 1, "agentCapabilities": { "promptCapabilities": { "embeddedContext": true } } }));
        create(&mut agent, "session-1");
        let first = agent.next_line();
        let link = first["params"]["prompt"][2]["uri"].as_str().unwrap().to_owned();
        let _ = prompts_tx.send(first.clone());
        // The agent reads the linked file itself, later in the same turn.
        let path = url::Url::parse(&link).unwrap().to_file_path().unwrap();
        agent.send(json!({ "jsonrpc": "2.0", "id": 700, "method": "fs/read_text_file", "params": { "sessionId": "session-1", "path": path } }));
        let _ = read_tx.send(agent.next_line());
        go_rx.recv().unwrap();
        reply(&agent, &first, json!({ "stopReason": "end_turn" }));
        let second = agent.next_line();
        let _ = prompts_tx.send(second.clone());
        reply(&agent, &second, json!({ "stopReason": "end_turn" }));
        drain(&mut agent);
    });
    let id = open(spec(&std::fs::canonicalize(temp.path()).unwrap()), io).unwrap().id;
    let ctx = phone("ops-phone");
    let big = "日志\n".repeat(80 * 1024);
    upload(&ctx, "ops-notes", "笔记 100%.md", "# 标题".as_bytes());
    upload(&ctx, "ops-big-log", "../../运行 日志.log", big.as_bytes());
    upload(&ctx, "ops-queued", "later.txt", b"later");

    // Another phone, an unknown id and a ninth file are refused before a turn exists.
    assert_eq!(rpc_error(&phone("ops-tablet"), send_prompt(&id, "看", &["ops-notes"])).code, ErrorCode::NotFound);
    assert_eq!(rpc_error(&ctx, send_prompt(&id, "看", &["ops-missing"])).code, ErrorCode::NotFound);
    let many = rpc_error(&ctx, send_prompt(&id, "看", &["ops-notes"; 9]));
    assert!(many.message.starts_with("attachment_limit"), "{}", many.message);
    assert!(messages(&snapshot_of(&id)).is_empty());

    rpc_ok(&ctx, send_prompt(&id, "看看", &["ops-notes", "ops-big-log"]));
    let sent = prompts_rx.recv_timeout(Duration::from_secs(8)).unwrap();
    let blocks = sent["params"]["prompt"].as_array().unwrap();
    assert_eq!(blocks[1]["resource"]["text"], "# 标题");
    assert_eq!(blocks[1]["resource"]["mimeType"], "text/markdown");
    assert_eq!((&blocks[2]["type"], &blocks[2]["name"]), (&json!("resource_link"), &json!("运行 日志.log")));
    assert!(blocks[2]["uri"].as_str().unwrap().contains("/cliora-uploads/"));
    let user = messages(&snapshot_of(&id)).remove(0);
    let labels: Vec<_> = user.attachments.iter().map(|label| (label.name.as_str(), label.delivery)).collect();
    assert_eq!(labels, [("笔记 100%.md", Some("embedded")), ("运行 日志.log", Some("link"))]);
    // Attaching opened no card and granted nothing: the agent's own read asks.
    let card = wait_for(|| snapshot_of(&id).pending.first().cloned(), "AI 读取附件的审批卡");
    assert!(snapshot_of(&id).grants.is_empty());
    let accesses = snapshot_of(&id).timeline.iter().filter(|item| matches!(item, AcpTimelineItem::Access(_))).count();
    assert_eq!(accesses, 1);
    respond_access(&id, &card, "once").unwrap();
    let read = read_rx.recv_timeout(Duration::from_secs(8)).unwrap();
    assert_eq!(read["result"]["content"], big);

    // Queued during the turn, under its own name; the clean-up knows about it.
    rpc_ok(&ctx, RpcRequest::AcpQueueAdd { session_id: id.clone(), action: None, text: String::new(), attachments: uploaded(&["ops-queued"]) });
    let queue = snapshot_of(&id).queue;
    assert_eq!(queue.items[0].attachments, [queue::QueuedAttachment { kind: "file".into(), name: "later.txt".into() }]);
    assert_eq!(queued_upload_ids().len(), 1);
    // The stored form is an ordinary file for a version without uploads.
    let stored = serde_json::to_value(&guard(&lookup(&id).unwrap().queue).items[0].attachments[0]).unwrap();
    assert_eq!(stored["type"], "file");
    assert!(Path::new(stored["path"].as_str().unwrap()).is_file());
    assert_eq!(serde_json::from_value::<AcpAttachment>(stored).unwrap().upload_id(), Some(queued_upload_ids()[0].as_str()));
    go_tx.send(()).unwrap();
    let sent = prompts_rx.recv_timeout(Duration::from_secs(8)).unwrap();
    assert_eq!(sent["params"]["prompt"][0]["resource"]["text"], "later");
    wait_until_idle(&id, Duration::from_secs(8)).unwrap();
    assert!(queued_upload_ids().is_empty());
    assert_eq!(rpc_error(&ctx, RpcRequest::AcpAttachmentDiscard { upload_id: "ops-notes".into() }).code, ErrorCode::Conflict);
    close(&id).unwrap();
    worker.join().unwrap();
}

#[test]
fn uploads_are_refused_for_ssh_and_deleted_with_the_history() {
    use crate::mobile_remote::attachments;
    let temp = temp_dir();
    let agent = |native: &'static str, capabilities: Value| {
        let (io, mut agent) = pair();
        std::thread::spawn(move || {
            initialize(&mut agent, json!({ "protocolVersion": 1, "agentCapabilities": capabilities }));
            create(&mut agent, native);
            while let Ok(chunk) = agent.inbox.recv() {
                agent.buffer.extend_from_slice(&chunk);
                while agent.buffer.contains(&b'\n') {
                    let frame = agent.next_line();
                    if frame.get("id").is_some() {
                        reply(&agent, &frame, json!({ "stopReason": "end_turn" }));
                    }
                }
            }
        });
        io
    };
    let ctx = phone("history-phone");
    upload(&ctx, "history-file", "a.bin", &[0xff, 0xfe]);

    let mut ssh = spec(temp.path());
    ssh.project_id = Some("remote:host:project".into());
    let ssh = open(ssh, agent("ssh-1", json!({}))).unwrap().id;
    for request in [
        send_prompt(&ssh, "看", &["history-file"]),
        mobile_protocol::RpcRequest::AcpQueueAdd { session_id: ssh.clone(), action: None, text: "看".into(), attachments: uploaded(&["history-file"]) },
    ] {
        let error = rpc_error(&ctx, request);
        assert_eq!(error.code, mobile_protocol::ErrorCode::UnsupportedCapability);
        assert!(error.message.starts_with("attachment_unsupported_session"), "{}", error.message);
    }
    close(&ssh).unwrap();

    let old = open(spec(temp.path()), agent("history-old", json!({}))).unwrap().id;
    rpc_ok(&ctx, send_prompt(&old, "看", &["history-file"]));
    wait_until_idle(&old, Duration::from_secs(8)).unwrap();
    let store = attachments::store().unwrap();
    let file = store.claim("history-phone", "history-file").unwrap().id;
    crate::workbench_restore::close_conversation(&ctx.db, &old).unwrap();
    assert!(store.resolve(&file).is_ok(), "关闭后还有 7 天");

    let current = open(spec(temp.path()), agent("history-new", json!({ "sessionCapabilities": { "delete": {} } }))).unwrap().id;
    rpc_ok(&ctx, mobile_protocol::RpcRequest::AcpHistoryDelete { session_id: current.clone(), native_id: "history-old".into() });
    assert!(store.resolve(&file).is_err(), "删除历史立即清理");
    close(&current).unwrap();
}

#[test]
fn the_home_summary_reads_the_timeline_in_place_and_marks_new_replies() {
    use mobile_protocol::{AcpSessionSummary, RpcRequest, RpcResponse};
    let temp = temp_dir();
    let (io, mut agent) = pair();
    let (step_tx, step_rx) = channel::<()>();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let update = |agent: &Agent, update: Value| {
            agent.send(json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "session-1", "update": update } }));
        };
        update(&agent, json!({ "sessionUpdate": "session_info_update", "title": "标题", "updatedAt": "2026-12-30T08:00:00Z" }));
        for turn in 0..3 {
            let prompt = agent.next_line();
            step_rx.recv().unwrap();
            if turn == 0 {
                update(&agent, json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "第一条回复" } }));
                update(&agent, json!({ "sessionUpdate": "agent_thought_chunk", "content": { "type": "text", "text": "想法" } }));
            }
            if turn < 2 {
                reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
            } else {
                agent.send(json!({ "jsonrpc": "2.0", "id": prompt["id"], "error": { "code": -32603, "message": "broken" } }));
            }
        }
        agent.stay_connected();
    });
    let id = open(spec(temp.path()), io).unwrap().id;
    let ctx = phone("summary-phone");
    let summary = || -> AcpSessionSummary {
        match rpc_ok(&ctx, RpcRequest::WorkbenchSummary) {
            RpcResponse::WorkbenchSummary(payload) => payload.acp_sessions.into_iter().find(|session| session.id == id).unwrap(),
            other => panic!("expected a summary, got {other:?}"),
        }
    };
    // What the summary was built from before: the whole snapshot.
    let from_snapshot = |snap: &AcpSessionSnapshot, summary: &AcpSessionSummary| {
        let preview = snap.timeline.iter().rev().find_map(|item| match item {
            AcpTimelineItem::Message(message) if message.role != "thought" && !message.text.trim().is_empty() => {
                Some(message.text.trim().chars().take(140).collect::<String>())
            }
            _ => None,
        });
        assert_eq!(summary.id, snap.id);
        assert_eq!(summary.tool_id, snap.tool_id);
        assert_eq!(summary.project_id, snap.project_id);
        assert_eq!(summary.directory, snap.directory);
        assert_eq!(summary.state, snap.state);
        assert_eq!(summary.title, snap.info.title);
        assert_eq!(summary.pending_count, snap.pending.len());
        assert_eq!(summary.timeline_count, snap.timeline.len());
        assert_eq!(summary.last_message_preview, preview);
        assert_eq!(summary.seq, snap.seq);
        assert_eq!(summary.has_ssh_owner, snap.has_ssh_owner);
        assert_eq!(summary.end_reason, snap.end_reason);
        assert_eq!(summary.permission_profile.as_str(), "manual");
        assert_eq!(summary.permission_profile_locked, snap.permission_profile_locked);
        assert_eq!(summary.native_id, snap.native_session_id);
    };
    wait_for(|| snapshot_of(&id).info.title, "会话标题");
    let marker = || summary().reply_marker.unwrap();
    let settle = || {
        wait_until_idle(&id, Duration::from_secs(8)).unwrap();
        let summary = summary();
        from_snapshot(&snapshot_of(&id), &summary);
        assert_eq!(summary.updated_at, 1_798_617_600);
        summary.reply_marker.unwrap()
    };
    let empty = settle();
    assert_eq!(empty, mobile_protocol::AcpReplyMarker::default());

    prompt(&id, "第一条").unwrap();
    assert_eq!(marker(), empty, "自己发的消息不改变标记");
    step_tx.send(()).unwrap();
    let first = settle();
    assert_eq!((first.length, first.outcome.as_str()), ("第一条回复".len() as u64, "end_turn"));
    assert!(first.message_id.is_some() && first.turn_id.is_some());

    rpc_ok(&ctx, RpcRequest::AcpRenameSession { session_id: id.clone(), title: "新名字".into() });
    rpc_ok(&ctx, RpcRequest::AcpSetArchived { session_id: id.clone(), archived: true });
    let renamed = summary();
    assert_eq!((renamed.custom_title.as_deref(), renamed.archived), (Some("新名字"), true));
    assert_eq!(renamed.reply_marker.unwrap(), first, "改名和归档不改变标记");

    // A turn that ends without any text is still a completion.
    prompt(&id, "第二条").unwrap();
    assert_eq!(marker(), first);
    step_tx.send(()).unwrap();
    let second = settle();
    assert_eq!((&second.message_id, second.length), (&first.message_id, first.length));
    assert_ne!(second, first);

    prompt(&id, "第三条").unwrap();
    step_tx.send(()).unwrap();
    let failed = settle();
    assert_eq!(failed.outcome, "failed");
    assert_ne!(failed, second);
    close(&id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_stopped_turn_the_agent_calls_finished_is_not_reported_as_completed() {
    use crate::mobile_remote::events::{register_signal_sender, InternalSignal};
    use mobile_protocol::{RpcRequest, RpcResponse};
    let temp = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let stopped = agent.next_line();
        assert_eq!(agent.next_line()["method"], "session/cancel");
        reply(&agent, &stopped, json!({ "stopReason": "end_turn" }));
        let finished = agent.next_line();
        reply(&agent, &finished, json!({ "stopReason": "end_turn" }));
        agent.stay_connected();
    });
    let (signals, mut received) = tokio::sync::mpsc::unbounded_channel();
    register_signal_sender(Some(signals));
    let id = open(spec(temp.path()), io).unwrap().id;
    let ctx = phone("stop-phone");
    let outcome = || match rpc_ok(&ctx, RpcRequest::WorkbenchSummary) {
        RpcResponse::WorkbenchSummary(all) => {
            all.acp_sessions.into_iter().find(|session| session.id == id).unwrap().reply_marker.unwrap().outcome
        }
        other => panic!("expected a summary, got {other:?}"),
    };
    let mut completions = || {
        let mut count = 0;
        while let Ok(signal) = received.try_recv() {
            count += usize::from(matches!(signal, InternalSignal::AcpTurnCompleted { session_id } if session_id == id));
        }
        count
    };

    prompt(&id, "会被停止").unwrap();
    cancel(&id).unwrap();
    wait_until_idle(&id, Duration::from_secs(8)).unwrap();
    assert_eq!(snapshot_of(&id).last_turn_reason, "end_turn", "仍保留 CLI 报告的原因");
    assert_eq!(outcome(), "cancelled");
    assert_eq!(completions(), 0);

    prompt(&id, "正常完成").unwrap();
    wait_until_idle(&id, Duration::from_secs(8)).unwrap();
    assert_eq!(outcome(), "end_turn");
    assert_eq!(completions(), 1);
    close(&id).unwrap();
    worker.join().unwrap();
}

// ---------------------------------------------------------------- files

// ---------------------------------------------------------------- history

// ---------------------------------------------------------------- restore records

// ---------------------------------------------------------------- publication order

// ---------------------------------------------------------- initial settings

// ---------------------------------------------------------------- edit and resend (ADR-4)

// ---- Auto-approval switched while running and "always allow" rules (ADR-9) ----

// ---------------------------------------------------------------- stop recovery (ADR-12)

// ---------------------------------------------------------------- fork & auxiliary session release (R8)

