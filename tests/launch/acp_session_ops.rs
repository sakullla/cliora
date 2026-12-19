//! Session operations an ACP conversation offers beyond a turn: login
//! (`authenticate`), structured questions (`elicitation/create`), prompts with
//! attachments, the project file list for `@` references, the agent's own
//! session history (list, resume, load, delete) and the restore record fixes.
//! The agent is the same in-memory script as `acp.rs`; files are real, in
//! temporary directories, so nothing here starts a CLI or calls a model.
use super::tests::{events_of, messages, pair, snapshot_of, spec, temp_dir, wait_for, Agent};
use super::*;
use base64::Engine;
use std::path::Path;
use std::sync::mpsc::channel;
use std::time::Duration;

fn reply(agent: &Agent, frame: &Value, result: Value) {
    agent.send(json!({ "jsonrpc": "2.0", "id": frame["id"], "result": result }));
}

fn refuse(agent: &Agent, frame: &Value, code: i64, message: &str) {
    agent.send(json!({ "jsonrpc": "2.0", "id": frame["id"], "error": { "code": code, "message": message } }));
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

fn forms(snapshot: &AcpSessionSnapshot) -> Vec<AcpElicitation> {
    snapshot
        .timeline
        .iter()
        .filter_map(|item| match item {
            AcpTimelineItem::Elicitation(form) => Some(form.clone()),
            _ => None,
        })
        .collect()
}

fn notices(snapshot: &AcpSessionSnapshot) -> Vec<&'static str> {
    snapshot
        .timeline
        .iter()
        .filter_map(|item| match item {
            AcpTimelineItem::Notice(notice) => Some(notice.code),
            _ => None,
        })
        .collect()
}

/// The request id of the `index`-th form (1-based) once it is pending.
fn open_form(id: &str, index: usize) -> String {
    wait_for(
        || {
            let current = snapshot_of(id);
            forms(&current)
                .get(index - 1)
                .and_then(|form| form.request_id.clone())
                .filter(|request| current.pending.contains(request))
        },
        "结构化提问表单",
    )
}

// ---------------------------------------------------------------- login

#[test]
fn a_login_is_required_then_a_failed_login_keeps_the_reason_and_a_retry_opens_the_session() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let (prompt_tx, prompt_rx) = channel();
    let worker = std::thread::spawn(move || {
        initialize(
            &mut agent,
            json!({
                "protocolVersion": 1,
                "agentCapabilities": {},
                "authMethods": [
                    { "id": "login", "name": "浏览器登录", "description": "在浏览器中完成登录" },
                    { "id": "tty", "name": "终端登录", "type": "terminal", "args": ["--login"] },
                ],
            }),
        );
        let new = agent.next_line();
        assert_eq!(new["method"], "session/new");
        refuse(&agent, &new, -32000, "Authentication required");
        // The first login is refused by the agent.
        let login = agent.next_line();
        assert_eq!(login["method"], "authenticate");
        assert_eq!(login["params"], json!({ "methodId": "login" }));
        refuse(&agent, &login, -32603, "login was cancelled");
        // The retry succeeds and the session is created right after it.
        let login = agent.next_line();
        assert_eq!(login["method"], "authenticate");
        reply(&agent, &login, json!({}));
        create(&mut agent, "session-1");
        // The launch's first prompt waited for the login and is sent once.
        let prompt = agent.next_line();
        assert_eq!(prompt["method"], "session/prompt");
        let _ = prompt_tx.send(prompt.clone());
        reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        let rest = drain(&mut agent);
        assert!(rest.iter().all(|frame| frame["method"] != "session/prompt"), "首条提示只发送一次");
    });
    let mut start = spec(directory.path());
    start.initial_prompt = Some("登录后开工".into());
    let snapshot = open(start, io).expect("需要登录不是启动失败");
    assert_eq!(snapshot.state, "auth_required");
    assert!(snapshot.native_session_id.is_none());
    let methods: Vec<&str> = snapshot.agent.auth_methods.iter().map(|method| method.id.as_str()).collect();
    assert_eq!(methods, ["login", "tty"], "快照列出各认证方式");
    assert_eq!(snapshot.agent.auth_methods[1].kind, "terminal");
    assert!(snapshot.auth_error.as_deref().unwrap().contains("Authentication required"));
    assert!(notices(&snapshot).contains(&"auth_required"));
    // Nothing can be sent before the login.
    assert!(prompt(&snapshot.id, "现在可以吗").is_err());
    // A terminal method is not answered through the protocol, and an unknown
    // method is refused without a request.
    assert!(authenticate(&snapshot.id, "tty").unwrap_err().contains("终端"));
    assert!(authenticate(&snapshot.id, "unknown").is_err());

    let failed = authenticate(&snapshot.id, "login").unwrap_err();
    assert!(failed.contains("login was cancelled"), "{failed}");
    let waiting = snapshot_of(&snapshot.id);
    assert_eq!(waiting.state, "auth_required", "登录失败后仍等待登录，可重试");
    assert!(waiting.auth_error.as_deref().unwrap().contains("login was cancelled"));

    authenticate(&snapshot.id, "login").unwrap();
    let prompt_frame = prompt_rx.recv_timeout(Duration::from_secs(8)).unwrap();
    assert_eq!(prompt_frame["params"]["sessionId"], "session-1");
    assert_eq!(prompt_frame["params"]["prompt"][0]["text"], "登录后开工");
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let ready = snapshot_of(&snapshot.id);
    assert_eq!(ready.state, "ready");
    assert!(ready.auth_error.is_none());
    assert_eq!(ready.native_session_id.as_deref(), Some("session-1"));
    assert!(notices(&ready).contains(&"authenticated"));
    // Logged in: a second login is not asked for.
    assert!(authenticate(&snapshot.id, "login").is_err());
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

fn turn_ends(snapshot: &AcpSessionSnapshot) -> Vec<&'static str> {
    snapshot
        .timeline
        .iter()
        .filter_map(|item| match item {
            AcpTimelineItem::Turn(end) => Some(end.reason),
            _ => None,
        })
        .collect()
}

#[test]
fn a_prompt_the_agent_answers_with_an_error_fails_the_turn_and_the_session_stays_ready() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let first = agent.next_line();
        assert_eq!(first["method"], "session/prompt");
        refuse(&agent, &first, -32603, "Invalid API key or the key has expired");
        // The session is still usable: the next prompt reaches the same session.
        let second = agent.next_line();
        assert_eq!(second["method"], "session/prompt");
        assert_eq!(second["params"]["sessionId"], "session-1");
        reply(&agent, &second, json!({ "stopReason": "end_turn" }));
        agent.stay_connected();
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    prompt(&snapshot.id, "第一轮").unwrap();
    wait_for(|| (snapshot_of(&snapshot.id).last_turn_reason == "failed").then_some(()), "本轮失败");
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let failed = snapshot_of(&snapshot.id);
    assert_eq!(failed.state, "ready", "agent 的错误回复不是断线");
    assert_eq!(turn_ends(&failed), ["failed"]);
    let reason = failed
        .timeline
        .iter()
        .find_map(|item| match item {
            AcpTimelineItem::Notice(notice) if notice.code == "prompt_failed" => Some(notice.text.clone()),
            _ => None,
        })
        .expect("显示 agent 给出的原因");
    assert!(reason.contains("Invalid API key"), "{reason}");
    assert!(!notices(&failed).contains(&"auth_required"));
    assert!(turn_reason_text("failed").contains("再次发送"));
    prompt(&snapshot.id, "第二轮").unwrap();
    wait_for(|| (snapshot_of(&snapshot.id).last_turn_reason == "end_turn").then_some(()), "第二轮结束");
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    assert_eq!(snapshot_of(&snapshot.id).state, "ready");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_prompt_answered_with_auth_required_waits_for_a_login_that_keeps_the_session() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize(&mut agent, json!({ "protocolVersion": 1, "authMethods": [{ "id": "login", "name": "浏览器登录" }] }));
        create(&mut agent, "session-1");
        let first = agent.next_line();
        assert_eq!(first["method"], "session/prompt");
        refuse(&agent, &first, -32000, "Authentication required");
        let login = agent.next_line();
        assert_eq!(login["method"], "authenticate", "{login}");
        reply(&agent, &login, json!({}));
        // The interrupted session continues: no new session is created.
        let next = agent.next_line();
        assert_eq!(next["method"], "session/prompt", "{next}");
        assert_eq!(next["params"]["sessionId"], "session-1");
        reply(&agent, &next, json!({ "stopReason": "end_turn" }));
        agent.stay_connected();
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    assert_eq!(snapshot.state, "ready");
    prompt(&snapshot.id, "需要登录的一轮").unwrap();
    let waiting = wait_for(
        || {
            let current = snapshot_of(&snapshot.id);
            (current.state == "auth_required" && !turn_ends(&current).is_empty()).then_some(current)
        },
        "轮次中要求登录",
    );
    assert_eq!(turn_ends(&waiting), ["failed"]);
    assert!(waiting.auth_error.as_deref().unwrap().contains("Authentication required"));
    assert!(notices(&waiting).contains(&"auth_required"), "登录面板的提示");
    assert!(prompt(&snapshot.id, "登录前不能发送").is_err());
    authenticate(&snapshot.id, "login").unwrap();
    let ready = snapshot_of(&snapshot.id);
    assert_eq!(ready.state, "ready");
    assert!(ready.auth_error.is_none());
    assert_eq!(ready.native_session_id.as_deref(), Some("session-1"));
    assert!(notices(&ready).contains(&"authenticated"));
    prompt(&snapshot.id, "登录后继续").unwrap();
    wait_for(|| (snapshot_of(&snapshot.id).last_turn_reason == "end_turn").then_some(()), "登录后的一轮");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_legacy_login_error_counts_only_when_the_agent_declares_methods() {
    // Declared methods: an ordinary error from session/new means "log in".
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize(
            &mut agent,
            json!({ "protocolVersion": 1, "authMethods": [{ "id": "login", "name": "登录" }] }),
        );
        let new = agent.next_line();
        refuse(&agent, &new, -32603, "not logged in");
        agent.stay_connected();
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    assert_eq!(snapshot.state, "auth_required");
    assert!(list_ids().contains(&snapshot.id));
    close(&snapshot.id).unwrap();
    worker.join().unwrap();

    // An agent may offer authentication even when the failure concerns its configuration.
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize(&mut agent, json!({ "protocolVersion": 1, "authMethods": [{ "id": "login" }] }));
        let new = agent.next_line();
        refuse(&agent, &new, -32603, "invalid model configuration");
        drain(&mut agent);
    });
    assert!(open(spec(directory.path()), io).unwrap_err().contains("invalid model configuration"));
    worker.join().unwrap();

    // No methods: the same error is a failed start.
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize(&mut agent, json!({ "protocolVersion": 1, "authMethods": [] }));
        let new = agent.next_line();
        refuse(&agent, &new, -32603, "not logged in");
        drain(&mut agent);
    });
    let failure = open(spec(directory.path()), io).unwrap_err();
    assert!(failure.contains("not logged in"), "{failure}");
    worker.join().unwrap();
}

// ---------------------------------------------------------------- elicitation

#[test]
fn an_elicitation_form_is_answered_once_validated_and_withdrawn_on_stop_turn_end_and_close() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let (init_tx, init_rx) = channel();
    let schema = json!({
        "type": "object",
        "properties": {
            "name": { "type": "string", "minLength": 1 },
            "count": { "type": "integer", "minimum": 1 },
            "color": { "type": "string", "enum": ["red", "blue"] },
            "tags": { "type": "array", "items": { "enum": ["a", "b"] } },
            "ok": { "type": "boolean" },
        },
        "required": ["name"],
    });
    let agent_schema = schema.clone();
    let worker = std::thread::spawn(move || {
        let initialize = agent.handshake(false);
        let _ = init_tx.send(initialize);
        let ask = |agent: &Agent, id: u64, mode: &str| {
            let mut params = json!({ "sessionId": "session-1", "message": "怎么称呼你？", "requestedSchema": agent_schema });
            // An empty mode stands for a request that omits it.
            if !mode.is_empty() {
                params["mode"] = json!(mode);
            }
            agent.send(json!({ "jsonrpc": "2.0", "id": id, "method": "elicitation/create", "params": params }));
        };
        let prompt = agent.next_line();
        // Accepted, with the submitted content.
        ask(&agent, 50, "form");
        let answer = agent.next_line();
        assert_eq!(answer["id"], 50);
        assert_eq!(
            answer["result"],
            json!({ "action": "accept", "content": { "name": "小明", "count": 3, "color": "red", "tags": ["a"], "ok": true } })
        );
        ask(&agent, 51, "form");
        let answer = agent.next_line();
        assert_eq!(answer, json!({ "jsonrpc": "2.0", "id": 51, "result": { "action": "decline" } }));
        ask(&agent, 52, "form");
        let answer = agent.next_line();
        assert_eq!(answer["result"], json!({ "action": "cancel" }));
        // A mode the client did not advertise is invalid params.
        ask(&agent, 53, "url");
        let answer = agent.next_line();
        assert_eq!(answer["id"], 53);
        assert_eq!(answer["error"]["code"], -32602);
        // ACP requires the mode explicitly: an omitted mode is not a form.
        ask(&agent, 57, "");
        let answer = agent.next_line();
        assert_eq!(answer["id"], 57);
        assert_eq!(answer["error"]["code"], -32602);
        // A stop withdraws the open form before the cancel notification.
        ask(&agent, 54, "form");
        let answer = agent.next_line();
        assert_eq!(answer, json!({ "jsonrpc": "2.0", "id": 54, "result": { "action": "cancel" } }));
        let cancel = agent.next_line();
        assert_eq!(cancel["method"], "session/cancel");
        reply(&agent, &prompt, json!({ "stopReason": "cancelled" }));
        // The end of the turn that asked withdraws its form.
        let prompt = agent.next_line();
        ask(&agent, 55, "form");
        reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        let answer = agent.next_line();
        assert_eq!(answer, json!({ "jsonrpc": "2.0", "id": 55, "result": { "action": "cancel" } }));
        // A form asked between turns stays until the session ends.
        ask(&agent, 56, "form");
        let rest = drain(&mut agent);
        assert!(
            rest.iter().any(|frame| frame["id"] == 56 && frame["result"] == json!({ "action": "cancel" })),
            "会话结束时未回答的表单收到取消：{rest:?}"
        );
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    let declared = init_rx.recv_timeout(Duration::from_secs(8)).unwrap();
    assert_eq!(
        declared["params"]["clientCapabilities"]["elicitation"],
        json!({ "form": {}, "url": {} }),
        "只声明已实现的表单和链接两种形式"
    );
    let id = snapshot.id.clone();
    prompt(&id, "需要问你点事").unwrap();

    let first = open_form(&id, 1);
    wait_for(|| (snapshot_of(&id).state == "waiting_permission").then_some(()), "等待表单的状态");
    let current = snapshot_of(&id);
    let form = &forms(&current)[0];
    assert_eq!((form.decision, form.message.as_str()), ("pending", "怎么称呼你？"));
    assert_eq!(form.requested_schema, schema);
    assert!(!form.turn_id.is_empty());
    // Content that does not fit the schema is refused and the form stays open.
    for (content, reason) in [
        (json!({}), "name"),
        (json!({ "name": "" }), "太短"),
        (json!({ "name": "小明", "count": 1.5 }), "整数"),
        (json!({ "name": "小明", "count": "3" }), "数字"),
        (json!({ "name": "小明", "color": "green" }), "可选项"),
        (json!({ "name": "小明", "tags": ["c"] }), "可选项"),
        (json!({ "name": "小明", "extra": 1 }), "extra"),
        (json!("小明"), "对象"),
    ] {
        let error = respond_elicitation(&id, &first, "accept", Some(&content)).unwrap_err();
        assert!(error.contains(reason), "{content}: {error}");
    }
    assert!(respond_elicitation(&id, &first, "maybe", None).is_err());
    assert!(snapshot_of(&id).pending.contains(&first), "校验失败不提交，表单保留");
    let content = json!({ "name": "小明", "count": 3, "color": "red", "tags": ["a"], "ok": true });
    respond_elicitation(&id, &first, "accept", Some(&content)).unwrap();
    assert!(respond_elicitation(&id, &first, "accept", Some(&content)).is_err(), "只回答一次");
    assert_eq!(forms(&snapshot_of(&id))[0].decision, "accepted");

    let second = open_form(&id, 2);
    respond_elicitation(&id, &second, "decline", None).unwrap();
    let third = open_form(&id, 3);
    respond_elicitation(&id, &third, "cancel", None).unwrap();
    let fourth = open_form(&id, 4);
    assert_eq!(forms(&snapshot_of(&id)).len(), 4, "未声明的 url 形式不生成表单");
    cancel(&id).unwrap();
    assert!(respond_elicitation(&id, &fourth, "decline", None).is_err(), "停止后迟到的回应被拒收");
    let decisions: Vec<&str> = forms(&snapshot_of(&id)).iter().map(|form| form.decision).collect();
    assert_eq!(decisions, ["accepted", "declined", "cancelled", "withdrawn"]);
    wait_until_idle(&id, Duration::from_secs(8)).unwrap();

    prompt(&id, "再问一次").unwrap();
    let withdrawn = wait_for(
        || forms(&snapshot_of(&id)).get(4).filter(|form| form.decision == "withdrawn").cloned(),
        "轮次结束撤回表单",
    );
    assert!(respond_elicitation(&id, &withdrawn.id, "cancel", None).is_err(), "轮次结束后迟到的回应被拒收");
    wait_until_idle(&id, Duration::from_secs(8)).unwrap();
    let between = open_form(&id, 6);
    assert!(forms(&snapshot_of(&id))[5].turn_id.is_empty(), "轮次之间的表单不属于任何轮次");
    wait_for(|| (snapshot_of(&id).state == "waiting_permission").then_some(()), "轮次之间的表单等待用户");
    close(&id).unwrap();
    assert!(respond_elicitation(&id, &between, "cancel", None).is_err());
    worker.join().unwrap();
}

#[test]
fn the_form_content_check_follows_the_schema() {
    let schema = json!({
        "type": "object",
        "properties": {
            "email": { "type": "string", "maxLength": 5 },
            "level": { "type": "string", "oneOf": [{ "const": "low", "title": "低" }, { "const": "high", "title": "高" }] },
            "ratio": { "type": "number", "minimum": 0, "maximum": 1 },
            "picks": { "type": "array", "items": { "anyOf": [{ "const": "x" }, { "const": "y" }] }, "maxItems": 1 },
        },
    });
    assert!(elicitation::check_content(&schema, None).is_ok(), "没有必填字段时可以不带内容");
    assert!(elicitation::check_content(&schema, Some(&json!({ "level": "high", "ratio": 0.5, "picks": ["y"] }))).is_ok());
    assert!(elicitation::check_content(&schema, Some(&json!({ "email": "123456" }))).is_err());
    assert!(elicitation::check_content(&schema, Some(&json!({ "level": "mid" }))).is_err());
    assert!(elicitation::check_content(&schema, Some(&json!({ "ratio": 2 }))).is_err());
    assert!(elicitation::check_content(&schema, Some(&json!({ "picks": ["x", "y"] }))).is_err());
    assert!(elicitation::check_content(&schema, Some(&json!({ "picks": "x" }))).is_err());
}

// ---------------------------------------------------------------- attachments

fn png() -> String {
    base64::engine::general_purpose::STANDARD.encode([0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])
}

fn image(mime: &str, data: String) -> AcpAttachment {
    AcpAttachment::Image { mime_type: mime.into(), data_base64: data }
}

fn file(path: impl Into<String>) -> AcpAttachment {
    AcpAttachment::File { path: path.into() }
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

#[test]
fn a_stop_while_an_attachment_waits_for_approval_ends_the_turn_and_sends_nothing() {
    let temp = temp_dir();
    let directory = temp.path().join("project");
    std::fs::create_dir_all(&directory).unwrap();
    let outside = temp.path().join("outside.txt");
    std::fs::write(&outside, "目录外的内容").unwrap();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        // The first frame the agent sees after every stop is the later prompt.
        let prompt = agent.next_line();
        assert_eq!(prompt["method"], "session/prompt", "{prompt}");
        assert_eq!(prompt["params"]["prompt"][0]["text"], "再发一次");
        reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        let mut frames = vec![prompt];
        frames.extend(drain(&mut agent));
        frames
    });
    let id = open(spec(&std::fs::canonicalize(&directory).unwrap()), io).unwrap().id;
    let outside = outside.display().to_string();
    // Repeated: the stop and the turn's own thread race to settle the state.
    for round in 0..20 {
        let (done_tx, done_rx) = channel();
        let session = id.clone();
        let path = outside.clone();
        std::thread::spawn(move || {
            let _ = done_tx.send(prompt_with(&session, "看看外面", &[file(path)], None));
        });
        let card = wait_for(|| snapshot_of(&id).pending.first().cloned(), "目录外附件的审批卡");
        if round == 0 {
            // The message that caused the card stands before it.
            let waiting = snapshot_of(&id);
            let message = waiting.timeline.iter().position(|item| matches!(item, AcpTimelineItem::Message(message) if message.role == "user")).unwrap();
            let access = waiting.timeline.iter().position(|item| matches!(item, AcpTimelineItem::Access(_))).unwrap();
            assert!(message < access, "用户消息在它引起的审批卡之前");
            let user = messages(&waiting).into_iter().find(|message| message.role == "user").unwrap();
            assert_eq!(user.attachments.len(), 1);
            assert_eq!(user.attachments[0].kind, "file");
        }
        cancel(&id).unwrap();
        let stopped = done_rx.recv_timeout(Duration::from_secs(8)).unwrap().unwrap_err();
        assert!(!stopped.is_empty());
        wait_until_idle(&id, Duration::from_secs(8)).expect("停止后不会停在 stopping");
        let after = snapshot_of(&id);
        assert_eq!(after.state, "ready", "round {round}");
        assert!(after.pending.is_empty());
        assert!(!messages(&after).iter().any(|message| message.text == "看看外面"), "没发出的提示不留在时间线");
        assert!(cancel(&id).is_err(), "轮次已结束，没有可停止的轮次");
        assert!(respond_access(&id, &card, "once").is_err(), "撤回的卡不再接受回应");
    }
    // The session accepts the next prompt as usual.
    prompt(&id, "再发一次").unwrap();
    wait_until_idle(&id, Duration::from_secs(8)).unwrap();
    let done = snapshot_of(&id);
    assert_eq!(done.state, "ready");
    assert_eq!(done.last_turn_reason, "end_turn");
    close(&id).unwrap();
    let frames = worker.join().unwrap();
    assert!(frames.iter().all(|frame| frame["method"] != "session/cancel"), "提示没有发出时不发送 session/cancel：{frames:?}");
    let prompts = frames.iter().filter(|frame| frame["method"] == "session/prompt").count();
    assert_eq!(prompts, 1, "只有停止后再发的那条提示到达 agent");
}

#[test]
fn images_need_the_capability_and_stay_within_count_type_and_size() {
    let directory = temp_dir();
    std::fs::write(directory.path().join("notes.md"), "# 标题\n").unwrap();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize(
            &mut agent,
            json!({ "protocolVersion": 1, "agentCapabilities": { "promptCapabilities": { "image": true } } }),
        );
        create(&mut agent, "session-1");
        let prompt = agent.next_line();
        reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        let rest = drain(&mut agent);
        (prompt, rest)
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    let id = snapshot.id.clone();
    let nine: Vec<AcpAttachment> = (0..9).map(|_| image("image/png", png())).collect();
    assert!(prompt_with(&id, "", &nine, None).unwrap_err().contains('8'));
    assert!(prompt_with(&id, "", &[image("image/bmp", png())], None).is_err());
    let huge = base64::engine::general_purpose::STANDARD.encode(vec![0u8; 6 * 1024 * 1024]);
    assert!(prompt_with(&id, "", &[image("image/png", huge)], None).unwrap_err().contains("MiB"));
    assert!(prompt_with(&id, "", &[image("image/png", "不是 base64".into())], None).is_err());
    assert!(prompt_with(&id, "  ", &[], None).is_err());

    prompt_with(&id, "看图", &[image("image/png", png()), file("notes.md")], None).unwrap();
    wait_until_idle(&id, Duration::from_secs(8)).unwrap();
    let user = messages(&snapshot_of(&id)).into_iter().find(|message| message.role == "user").unwrap();
    assert_eq!(user.attachments[0].kind, "image");
    assert_eq!(user.attachments[0].name, "image/png");
    assert!(!serde_json::to_string(&snapshot_of(&id)).unwrap().contains(&png()), "图片数据不进入快照");
    close(&id).unwrap();
    let (prompt, rest) = worker.join().unwrap();
    let blocks = prompt["params"]["prompt"].as_array().unwrap();
    assert_eq!(blocks[1], json!({ "type": "image", "mimeType": "image/png", "data": png() }));
    assert_eq!(blocks[2]["type"], "resource_link", "没有 embeddedContext 时文件只发送引用");
    assert!(rest.iter().all(|frame| frame["method"] != "session/prompt"), "被拒绝的图片不发出提示");
}

/// A session over `directory` whose agent declared (or did not declare)
/// images and stays connected.
fn image_session(directory: &Path, image: bool) -> (String, std::thread::JoinHandle<()>) {
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize(
            &mut agent,
            json!({ "protocolVersion": 1, "agentCapabilities": { "promptCapabilities": { "image": image } } }),
        );
        create(&mut agent, "session-1");
        agent.stay_connected();
    });
    (open(spec(directory), io).unwrap().id, worker)
}

const PNG_BYTES: [u8; 12] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13];

#[test]
fn a_dropped_image_file_is_read_inside_checked_and_asks_outside_between_turns() {
    let temp = temp_dir();
    let directory = temp.path().join("project");
    std::fs::create_dir_all(&directory).unwrap();
    std::fs::write(directory.join("shot.png"), PNG_BYTES).unwrap();
    std::fs::write(directory.join("photo.JPG"), [0xff, 0xd8, 0xff, 0xe0, 0, 0x10]).unwrap();
    std::fs::write(directory.join("fake.png"), "这不是图片").unwrap();
    std::fs::write(directory.join("jpeg-named.png"), [0xff, 0xd8, 0xff, 0xe0]).unwrap();
    std::fs::write(directory.join("empty.gif"), []).unwrap();
    std::fs::write(directory.join("notes.txt"), "text").unwrap();
    std::fs::write(directory.join("picture.bmp"), b"BM").unwrap();
    let mut big = PNG_BYTES.to_vec();
    big.resize(prompt::MAX_IMAGE_BYTES + 1, 0);
    std::fs::write(directory.join("big.png"), &big).unwrap();
    std::fs::create_dir_all(directory.join("folder.png")).unwrap();
    let outside = temp.path().join("outside.png");
    std::fs::write(&outside, PNG_BYTES).unwrap();
    let big_outside = temp.path().join("big-outside.png");
    std::fs::write(&big_outside, &big).unwrap();
    let (id, worker) = image_session(&std::fs::canonicalize(&directory).unwrap(), true);

    // Inside the directory: read at once, relative or absolute, no card, no turn.
    let image = read_image(&id, "shot.png").unwrap();
    assert_eq!(image.name, "shot.png");
    assert_eq!(image.mime_type, "image/png");
    assert_eq!(image.size, PNG_BYTES.len() as u64);
    assert_eq!(image.data_base64, png());
    let jpeg = read_image(&id, &directory.join("photo.JPG").display().to_string()).unwrap();
    assert_eq!(jpeg.mime_type, "image/jpeg", "扩展名不区分大小写");
    let quiet = snapshot_of(&id);
    assert!(quiet.pending.is_empty() && quiet.timeline.is_empty(), "目录内读取不出卡、不记录");
    assert_eq!(quiet.state, "ready");

    // Refused with the reason, before anyone is asked.
    let refused = |path: &str| read_image(&id, path).unwrap_err();
    assert!(refused("fake.png").contains("扩展名"), "伪造扩展名");
    assert!(refused("jpeg-named.png").contains("扩展名"), "文件头与扩展名不符");
    assert!(refused("empty.gif").contains("为空"));
    assert!(refused("notes.txt").contains("PNG"), "非图片");
    assert!(refused("picture.bmp").contains("PNG"), "不支持的图片格式");
    assert!(refused("big.png").contains("MiB"), "超限");
    assert!(refused("folder.png").contains("普通文件"), "目录");
    assert!(refused("missing.png").contains("不存在"));
    assert!(refused(&big_outside.display().to_string()).contains("MiB"), "目录外超限的图片不出卡");
    assert!(snapshot_of(&id).pending.is_empty(), "会被拒绝的文件不询问用户");

    // Outside: the same approval card, between turns; allowed once, then denied.
    let outside_text = outside.display().to_string();
    let read_outside = |path: String| {
        let (done_tx, done_rx) = channel();
        let session = id.clone();
        std::thread::spawn(move || {
            let _ = done_tx.send(read_image(&session, &path));
        });
        done_rx
    };
    let done = read_outside(outside_text.clone());
    let card = wait_for(|| snapshot_of(&id).pending.first().cloned(), "目录外图片的审批卡");
    let waiting = snapshot_of(&id);
    // The user's own card waits in the pending list but never makes the
    // session wait: with no turn it stays ready.
    assert_eq!(waiting.state, "ready");
    let access = waiting
        .timeline
        .iter()
        .find_map(|item| match item {
            AcpTimelineItem::Access(access) => Some(access.clone()),
            _ => None,
        })
        .unwrap();
    assert_eq!(access.access_kind, "read");
    assert_eq!(access.decision, "pending");
    assert!(access.turn_id.is_empty(), "不属于任何轮次");
    assert_eq!(access.user_path.as_deref(), Some(outside_text.as_str()), "卡片带着用户给出的路径");
    // Only once or deny: the user's own picture never grants the agent reads.
    assert!(respond_access(&id, &card, "session").unwrap_err().contains("允许一次"));
    assert_eq!(snapshot_of(&id).pending, vec![card.clone()], "被拒收的答复不消耗审批卡");
    respond_access(&id, &card, "once").unwrap();
    let image = done.recv_timeout(Duration::from_secs(8)).unwrap().unwrap();
    assert_eq!(image.name, "outside.png");
    assert_eq!(image.data_base64, png());
    assert_eq!(snapshot_of(&id).state, "ready");
    assert!(snapshot_of(&id).grants.is_empty(), "用户的卡不产生本会话授权");

    let done = read_outside(outside_text.clone());
    let card = wait_for(|| snapshot_of(&id).pending.first().cloned(), "第二张审批卡");
    respond_access(&id, &card, "deny").unwrap();
    assert!(done.recv_timeout(Duration::from_secs(8)).unwrap().unwrap_err().contains("拒绝"));

    let serialized = serde_json::to_string(&snapshot_of(&id)).unwrap();
    assert!(!serialized.contains(&png()), "图片数据不进入快照");

    // Closing the conversation withdraws an open card; the read is refused.
    let done = read_outside(outside_text);
    let card = wait_for(|| snapshot_of(&id).pending.first().cloned(), "第三张审批卡");
    close(&id).unwrap();
    assert!(done.recv_timeout(Duration::from_secs(8)).unwrap().unwrap_err().contains("撤回"));
    assert!(respond_access(&id, &card, "once").is_err(), "撤回的卡不再接受回应");
    assert!(read_image(&id, "shot.png").is_err(), "关闭后不再读取");
    worker.join().unwrap();

    // Without the image capability nothing is read.
    let (plain, worker) = image_session(&std::fs::canonicalize(&directory).unwrap(), false);
    assert!(read_image(&plain, "shot.png").unwrap_err().contains("没有声明"));
    close(&plain).unwrap();
    worker.join().unwrap();
}

#[test]
fn remote_and_endpoint_sessions_read_absolute_local_images_through_user_approval() {
    let temp = temp_dir();
    let local_image = temp.path().join("2026-10-27T20-24-02.744.png");
    std::fs::write(&local_image, PNG_BYTES).unwrap();
    let local_text = temp.path().join("notes.txt");
    std::fs::write(&local_text, "plain text").unwrap();
    let remote_dir = temp.path().join("remote-only");
    let open_remote = |image: bool, mode: LaunchMode| {
        let (io, mut agent) = pair();
        let worker = std::thread::spawn(move || {
            initialize(
                &mut agent,
                json!({ "protocolVersion": 1, "agentCapabilities": { "promptCapabilities": { "image": image } } }),
            );
            create(&mut agent, "session-1");
            agent.stay_connected();
        });
        let mut start = spec(&remote_dir);
        start.project_id = Some("remote:fixture".into());
        start.mode = mode;
        (open(start, io).unwrap().id, worker)
    };

    // Normal mode: relative paths and non-image files fail before any card; an
    // absolute local image asks for once-only user approval and reads cleanly.
    let (id, worker) = open_remote(true, LaunchMode::Normal);
    assert!(read_image(&id, "2026-10-27T20-24-02.744.png").unwrap_err().contains("绝对路径"));
    assert!(read_image(&id, &local_text.display().to_string()).unwrap_err().contains("PNG"));
    assert!(snapshot_of(&id).pending.is_empty());

    let done = read_image_later(&id, &local_image.display().to_string());
    let card = wait_for(|| snapshot_of(&id).pending.first().cloned(), "远端会话本机图片审批卡");
    assert!(respond_access(&id, &card, "session").unwrap_err().contains("允许一次"));
    respond_access(&id, &card, "once").unwrap();
    let image = done.recv_timeout(Duration::from_secs(8)).unwrap().unwrap();
    assert_eq!(image.name, "2026-10-27T20-24-02.744.png");
    assert_eq!(image.mime_type, "image/png");
    assert_eq!(image.size, PNG_BYTES.len() as u64);
    assert_eq!(image.data_base64, png());
    assert!(snapshot_of(&id).grants.is_empty());
    close(&id).unwrap();
    worker.join().unwrap();

    // YOLO mode: reads the absolute local image immediately.
    let (yolo_id, yolo_worker) = open_remote(true, LaunchMode::Yolo);
    let image = read_image(&yolo_id, &local_image.display().to_string()).unwrap();
    assert_eq!(image.name, "2026-10-27T20-24-02.744.png");
    assert_eq!(image.data_base64, png());
    close(&yolo_id).unwrap();
    yolo_worker.join().unwrap();

    // Without the image capability, nothing is read.
    let (plain_id, plain_worker) = open_remote(false, LaunchMode::Yolo);
    assert!(read_image(&plain_id, &local_image.display().to_string()).unwrap_err().contains("没有声明"));
    close(&plain_id).unwrap();
    plain_worker.join().unwrap();
}

fn access_records(snapshot: &AcpSessionSnapshot) -> Vec<AcpAccess> {
    snapshot
        .timeline
        .iter()
        .filter_map(|item| match item {
            AcpTimelineItem::Access(access) => Some(access.clone()),
            _ => None,
        })
        .collect()
}

/// Read an image on another thread; the receiver gets the result.
fn read_image_later(id: &str, path: &str) -> std::sync::mpsc::Receiver<Result<AcpImageFile, String>> {
    let (done_tx, done_rx) = channel();
    let session = id.to_owned();
    let path = path.to_owned();
    std::thread::spawn(move || {
        let _ = done_tx.send(read_image(&session, &path));
    });
    done_rx
}

/// A directory with an image outside it: (temp, directory, outside image).
fn outside_image() -> (tempfile::TempDir, std::path::PathBuf, String) {
    let temp = temp_dir();
    let directory = temp.path().join("project");
    std::fs::create_dir_all(&directory).unwrap();
    let outside = temp.path().join("outside.png");
    std::fs::write(&outside, PNG_BYTES).unwrap();
    let directory = std::fs::canonicalize(&directory).unwrap();
    (temp, directory, outside.display().to_string())
}

#[test]
fn a_dropped_image_card_never_hides_a_running_turn_and_a_stop_withdraws_it() {
    let (_temp, directory, outside) = outside_image();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize(&mut agent, json!({ "protocolVersion": 1, "agentCapabilities": { "promptCapabilities": { "image": true } } }));
        create(&mut agent, "session-1");
        let prompt = agent.next_line();
        assert_eq!(prompt["method"], "session/prompt", "{prompt}");
        let cancel = agent.next_line();
        assert_eq!(cancel["method"], "session/cancel", "{cancel}");
        reply(&agent, &prompt, json!({ "stopReason": "cancelled" }));
        agent.stay_connected();
    });
    let id = open(spec(&directory), io).unwrap().id;
    prompt(&id, "跑一会儿").unwrap();
    wait_for(|| (snapshot_of(&id).state == "running").then_some(()), "轮次进行中");

    // A drop during the running turn: the card waits, the turn stays running.
    let done = read_image_later(&id, &outside);
    let card = wait_for(|| snapshot_of(&id).pending.first().cloned(), "拖入图片的审批卡");
    let current = snapshot_of(&id);
    assert_eq!(current.state, "running", "用户的卡不遮住进行中的轮次");
    let access = access_records(&current).pop().unwrap();
    assert_eq!(access.decision, "pending");
    assert!(access.turn_id.is_empty());
    assert_eq!(access.user_path.as_deref(), Some(outside.as_str()));
    assert!(respond_access(&id, &card, "session").is_err(), "用户的卡不能本会话允许");
    assert!(snapshot_of(&id).grants.is_empty());

    // The stop ends the turn and withdraws the turn-less card with it.
    cancel(&id).unwrap();
    let refused = done.recv_timeout(Duration::from_secs(8)).unwrap().unwrap_err();
    assert!(refused.contains("撤回"), "{refused}");
    wait_until_idle(&id, Duration::from_secs(8)).unwrap();
    let after = snapshot_of(&id);
    assert_eq!(after.state, "ready");
    assert!(after.pending.is_empty());
    assert_eq!(access_records(&after).pop().unwrap().decision, "withdrawn");
    assert!(respond_access(&id, &card, "once").is_err(), "撤回的卡不再接受回应");
    close(&id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_dropped_image_outside_is_read_at_once_under_yolo() {
    let (_temp, directory, outside) = outside_image();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize(&mut agent, json!({ "protocolVersion": 1, "agentCapabilities": { "promptCapabilities": { "image": true } } }));
        create(&mut agent, "session-1");
        agent.stay_connected();
    });
    let mut start = spec(&directory);
    start.mode = LaunchMode::Yolo;
    let id = open(start, io).unwrap().id;
    let image = read_image(&id, &outside).unwrap();
    assert_eq!(image.data_base64, png());
    let current = snapshot_of(&id);
    assert!(current.pending.is_empty(), "YOLO 下不出卡");
    assert!(current.grants.is_empty(), "YOLO 不是本会话授权");
    let access = access_records(&current).pop().unwrap();
    assert_eq!(access.decision, "yolo");
    assert_eq!(access.user_path.as_deref(), Some(outside.as_str()));
    close(&id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_dropped_image_outside_is_read_at_once_when_the_agent_already_holds_a_read_grant() {
    let (_temp, directory, outside) = outside_image();
    let path = outside.clone();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize(&mut agent, json!({ "protocolVersion": 1, "agentCapabilities": { "promptCapabilities": { "image": true } } }));
        create(&mut agent, "session-1");
        let prompt = agent.next_line();
        // The agent's own read outside: the user allows reads for the session.
        agent.send(json!({ "jsonrpc": "2.0", "id": 70, "method": "fs/read_text_file", "params": { "sessionId": "session-1", "path": path } }));
        let read = agent.next_line();
        assert_eq!(read["id"], 70, "{read}");
        reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        agent.stay_connected();
    });
    let id = open(spec(&directory), io).unwrap().id;
    prompt(&id, "读一下外面").unwrap();
    let card = wait_for(|| snapshot_of(&id).pending.first().cloned(), "agent 的审批卡");
    assert_eq!(snapshot_of(&id).state, "waiting_permission", "agent 的卡照常让会话等待");
    respond_access(&id, &card, "session").unwrap();
    wait_until_idle(&id, Duration::from_secs(8)).unwrap();
    assert_eq!(snapshot_of(&id).grants, vec!["read"]);

    // The grant the agent already holds covers the user's drop: no card.
    let image = read_image(&id, &outside).unwrap();
    assert_eq!(image.data_base64, png());
    let current = snapshot_of(&id);
    assert!(current.pending.is_empty(), "已有读取授权时不出卡");
    let access = access_records(&current).pop().unwrap();
    assert_eq!(access.decision, "granted");
    assert_eq!(access.user_path.as_deref(), Some(outside.as_str()));
    assert!(access.turn_id.is_empty());
    close(&id).unwrap();
    worker.join().unwrap();
}

#[test]
fn workspace_image_preview_works_for_text_only_and_ended_local_sessions_and_refuses_escape_and_symlinks() {
    let temp = temp_dir();
    let directory = temp.path().join("project");
    std::fs::create_dir_all(directory.join("docs")).unwrap();
    let inside_image = directory.join("docs").join("shot.png");
    std::fs::write(&inside_image, PNG_BYTES).unwrap();
    std::fs::write(directory.join("fake.png"), b"not a png").unwrap();
    std::fs::write(directory.join("empty.gif"), b"").unwrap();
    std::fs::write(directory.join("notes.txt"), b"hello").unwrap();
    let mut big = PNG_BYTES.to_vec();
    big.resize(prompt::MAX_IMAGE_BYTES + 1, 0);
    std::fs::write(directory.join("big.png"), &big).unwrap();
    let outside = temp.path().join("outside.png");
    std::fs::write(&outside, PNG_BYTES).unwrap();
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, directory.join("escape-file.png")).unwrap();
        std::os::unix::fs::symlink(temp.path(), directory.join("escape-dir")).unwrap();
        std::os::unix::fs::symlink(&inside_image, directory.join("inner-link.png")).unwrap();
    }
    let canonical_dir = std::fs::canonicalize(&directory).unwrap();

    // Text-only agent (promptCapabilities.image = false) in YOLO mode:
    // inside relative preview must succeed, while escapes/symlinks must NEVER auto-approve under YOLO.
    let (io, mut agent) = pair();
    let (exit_tx, exit_rx) = channel::<()>();
    let worker = std::thread::spawn(move || {
        initialize(&mut agent, json!({ "protocolVersion": 1, "agentCapabilities": { "promptCapabilities": { "image": false } } }));
        create(&mut agent, "session-1");
        let _ = exit_rx.recv();
        // Dropping `agent` simulates natural agent process exit so the session stays
        // mounted in `SESSIONS` with `state == "closed"` and `writer == None`.
    });
    let mut start = spec(&canonical_dir);
    start.mode = LaunchMode::Yolo;
    let id = open(start, io).unwrap().id;

    let preview = read_workspace_image(&id, "./docs/shot.png").unwrap();
    assert_eq!(preview.name, "shot.png");
    assert_eq!(preview.mime_type, "image/png");
    assert_eq!(preview.size, PNG_BYTES.len() as u64);
    assert_eq!(preview.data_base64, png());
    let plain_rel = read_workspace_image(&id, "docs/shot.png").unwrap();
    assert_eq!(plain_rel.data_base64, png());

    // Refuse empty, absolute, UNC, drive, URI, traversal, bad format/header/size.
    assert!(read_workspace_image(&id, "").is_err());
    assert!(read_workspace_image(&id, "   ").is_err());
    assert!(read_workspace_image(&id, "../outside.png").is_err());
    assert!(read_workspace_image(&id, "docs/../../outside.png").is_err());
    assert!(read_workspace_image(&id, r"docs\..\..\outside.png").is_err());
    assert!(read_workspace_image(&id, "/etc/passwd.png").is_err());
    assert!(read_workspace_image(&id, r"C:\secret.png").is_err());
    assert!(read_workspace_image(&id, r"\\server\share\shot.png").is_err());
    assert!(read_workspace_image(&id, "file:///tmp/shot.png").is_err());
    assert!(read_workspace_image(&id, &outside.display().to_string()).is_err());
    assert!(read_workspace_image(&id, &inside_image.display().to_string()).is_err());
    assert!(read_workspace_image(&id, "fake.png").unwrap_err().contains("扩展名"));
    assert!(read_workspace_image(&id, "empty.gif").unwrap_err().contains("为空"));
    assert!(read_workspace_image(&id, "notes.txt").unwrap_err().contains("PNG"));
    assert!(read_workspace_image(&id, "big.png").unwrap_err().contains("MiB"));
    assert!(read_workspace_image(&id, "missing.png").unwrap_err().contains("不存在"));

    #[cfg(unix)]
    {
        assert!(read_workspace_image(&id, "escape-file.png").unwrap_err().contains("符号链接"));
        assert!(read_workspace_image(&id, "escape-dir/outside.png").unwrap_err().contains("符号链接"));
        assert!(read_workspace_image(&id, "inner-link.png").unwrap_err().contains("符号链接"));
    }

    let snap = snapshot_of(&id);
    assert!(snap.pending.is_empty(), "工作区图片预览绝不发出审批卡");
    assert!(access_records(&snap).is_empty(), "YOLO 下也绝不自动批准或记录目录外读取");

    // Ended session (agent exited, writer.is_none()): read_image refuses, while
    // read_workspace_image must STILL succeed for local relative paths.
    let _ = exit_tx.send(());
    worker.join().unwrap();
    wait_for(|| (snapshot_of(&id).state == "closed").then_some(()), "会话自然结束");
    assert!(read_image(&id, "docs/shot.png").unwrap_err().contains("已结束"));
    let after_end = read_workspace_image(&id, "docs/shot.png").unwrap();
    assert_eq!(after_end.data_base64, png());
    assert!(read_workspace_image(&id, "../outside.png").is_err());
    close(&id).unwrap();

    // Normal session holding an active read grant: symlinks and outside paths still strictly refused.
    let outside_str = outside.display().to_string();
    let (io2, mut agent2) = pair();
    let worker2 = std::thread::spawn(move || {
        initialize(&mut agent2, json!({ "protocolVersion": 1, "agentCapabilities": { "promptCapabilities": { "image": false } } }));
        create(&mut agent2, "session-2");
        let p = agent2.next_line();
        agent2.send(json!({ "jsonrpc": "2.0", "id": 71, "method": "fs/read_text_file", "params": { "sessionId": "session-2", "path": outside_str } }));
        let _ = agent2.next_line();
        reply(&agent2, &p, json!({ "stopReason": "end_turn" }));
        agent2.stay_connected();
    });
    let id2 = open(spec(&canonical_dir), io2).unwrap().id;
    prompt(&id2, "grant read").unwrap();
    let card = wait_for(|| snapshot_of(&id2).pending.first().cloned(), "读取授权审批卡");
    respond_access(&id2, &card, "session").unwrap();
    wait_until_idle(&id2, Duration::from_secs(8)).unwrap();
    assert_eq!(snapshot_of(&id2).grants, vec!["read"]);
    let access_count_before = access_records(&snapshot_of(&id2)).len();
    assert!(read_workspace_image(&id2, "../outside.png").is_err());
    assert!(read_workspace_image(&id2, &outside.display().to_string()).is_err());
    #[cfg(unix)]
    assert!(read_workspace_image(&id2, "escape-file.png").is_err());
    assert!(snapshot_of(&id2).pending.is_empty());
    assert_eq!(access_records(&snapshot_of(&id2)).len(), access_count_before);
    close(&id2).unwrap();
    worker2.join().unwrap();
}

#[test]
fn workspace_image_preview_refuses_ssh_and_endpoint_sessions_without_reading_local_disk() {
    let temp = temp_dir();
    let local_dir = std::fs::canonicalize(temp.path()).unwrap();
    std::fs::write(local_dir.join("shot.png"), PNG_BYTES).unwrap();

    // SSH session pointing at a directory that happens to exist locally with shot.png: must still refuse!
    let (ssh_io, mut ssh_agent) = pair();
    let ssh_worker = std::thread::spawn(move || {
        initialize(&mut ssh_agent, json!({ "protocolVersion": 1, "agentCapabilities": { "promptCapabilities": { "image": true } } }));
        create(&mut ssh_agent, "ssh-session");
        ssh_agent.stay_connected();
    });
    let mut ssh_start = spec(&local_dir);
    ssh_start.project_id = Some("remote:fixture".into());
    ssh_start.mode = LaunchMode::Yolo;
    let ssh_id = open(ssh_start, ssh_io).unwrap().id;
    assert!(read_workspace_image(&ssh_id, "shot.png").unwrap_err().contains("不支持预览"));
    assert!(snapshot_of(&ssh_id).pending.is_empty());
    assert!(access_records(&snapshot_of(&ssh_id)).is_empty());
    close(&ssh_id).unwrap();
    ssh_worker.join().unwrap();

    // Endpoint session: must also refuse without reading local disk!
    let (ep_io, mut ep_agent) = pair();
    let ep_worker = std::thread::spawn(move || {
        initialize(&mut ep_agent, json!({ "protocolVersion": 1, "agentCapabilities": { "promptCapabilities": { "image": true } } }));
        create(&mut ep_agent, "ep-session");
        ep_agent.stay_connected();
    });
    let mut ep_start = spec(&local_dir);
    ep_start.mode = LaunchMode::Yolo;
    ep_start.endpoint = Some(transport::EndpointPlan {
        id: "ep-1".into(),
        name: "Test Endpoint".into(),
        kind: EndpointKind::Http,
        url: "https://agent.example.com/acp".into(),
        host: "agent.example.com".into(),
        scheme: "https",
        secure: true,
        loopback: false,
        auth: EndpointAuthMode::None,
        credential_reference: None,
        http2_prior_knowledge: false,
    });
    let ep_id = open(ep_start, ep_io).unwrap().id;
    assert!(read_workspace_image(&ep_id, "shot.png").unwrap_err().contains("不支持预览"));
    assert!(snapshot_of(&ep_id).pending.is_empty());
    assert!(access_records(&snapshot_of(&ep_id)).is_empty());
    close(&ep_id).unwrap();
    ep_worker.join().unwrap();
}

// ---------------------------------------------------------------- files

#[cfg(windows)]
fn link_directory(link: &Path, target: &Path) {
    let status = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(link)
        .arg(target)
        .stdout(std::process::Stdio::null())
        .status()
        .unwrap();
    assert!(status.success(), "无法创建联接点");
}

#[cfg(unix)]
fn link_directory(link: &Path, target: &Path) {
    std::os::unix::fs::symlink(target, link).unwrap();
}

/// A session over `directory` whose agent stays connected.
fn idle_session(directory: &Path) -> (String, std::thread::JoinHandle<()>) {
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        agent.stay_connected();
    });
    (open(spec(directory), io).unwrap().id, worker)
}

#[test]
fn the_file_list_stays_inside_skips_heavy_directories_and_is_cached() {
    let temp = temp_dir();
    let root = temp.path().join("plain");
    for path in ["a.txt", "src/main.rs", "src/lib/util.rs", "node_modules/pkg/x.js", "target/out.bin", "dist/b.js"] {
        let full = root.join(path);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(full, "x").unwrap();
    }
    let outside = temp.path().join("secret-dir");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("secret.txt"), "k").unwrap();
    link_directory(&root.join("linked"), &outside);
    // The canonical form (a verbatim path on Windows) is what a planned launch
    // may hand over; relative entries must still resolve under it.
    let (id, worker) = idle_session(&std::fs::canonicalize(&root).unwrap());

    let listed = list_files(&id, "", 100).unwrap();
    assert_eq!(listed.source, "walk", "不在 git 工作树中时做有界遍历");
    assert!(!listed.truncated);
    let mut files = listed.files.clone();
    files.sort();
    assert_eq!(files, ["a.txt", "src/lib/util.rs", "src/main.rs"], "跳过重目录、链接与联接点");
    assert!(listed.files.iter().all(|path| !path.contains(':') && !path.starts_with('/') && !path.contains("..")));
    assert_eq!(list_files(&id, "main", 10).unwrap().files, ["src/main.rs"]);
    assert_eq!(list_files(&id, "util", 10).unwrap().files.first().map(String::as_str), Some("src/lib/util.rs"));
    assert_eq!(list_files(&id, "", 1).unwrap().files.len(), 1, "按 limit 截取");
    // Cached: a file created now shows up only after the cache expires.
    std::fs::write(root.join("later.txt"), "x").unwrap();
    assert!(!list_files(&id, "later", 10).unwrap().files.contains(&"later.txt".to_string()));
    close(&id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_git_worktree_is_listed_with_its_ignore_rules() {
    let Some(git) = crate::git_status::find_git() else { return };
    let temp = temp_dir();
    let root = temp.path().join("repo");
    std::fs::create_dir_all(root.join("src")).unwrap();
    let status = std::process::Command::new(git)
        .arg("-C")
        .arg(&root)
        .args(["init", "-q"])
        .env("GIT_CONFIG_GLOBAL", if cfg!(windows) { "NUL" } else { "/dev/null" })
        .env("GIT_CONFIG_SYSTEM", if cfg!(windows) { "NUL" } else { "/dev/null" })
        .status()
        .unwrap();
    assert!(status.success());
    std::fs::write(root.join(".gitignore"), "ignored.txt\n").unwrap();
    std::fs::write(root.join("ignored.txt"), "x").unwrap();
    std::fs::write(root.join("src/app.ts"), "x").unwrap();
    std::fs::create_dir_all(root.join("node_modules")).unwrap();
    let (id, worker) = idle_session(&root);
    let listed = list_files(&id, "", 100).unwrap();
    assert_eq!(listed.source, "git");
    let mut files = listed.files.clone();
    files.sort();
    assert_eq!(files, [".gitignore", "src/app.ts"], "git 工作树按忽略规则列出");
    close(&id).unwrap();
    worker.join().unwrap();
}

// ---------------------------------------------------------------- history

#[test]
fn native_sessions_are_listed_page_by_page_and_deleted_only_when_declared() {
    // Not declared: both are refused with the reason, nothing is asked.
    let directory = temp_dir();
    let (id, worker) = idle_session(directory.path());
    assert!(native_sessions(&id, None).unwrap_err().contains("sessionCapabilities.list"));
    assert!(delete_native_session(&id, "old-1").unwrap_err().contains("sessionCapabilities.delete"));
    close(&id).unwrap();
    worker.join().unwrap();

    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize(
            &mut agent,
            json!({ "protocolVersion": 1, "agentCapabilities": { "sessionCapabilities": { "list": {}, "delete": {} } } }),
        );
        create(&mut agent, "session-1");
        let list = agent.next_line();
        assert_eq!(list["method"], "session/list");
        assert!(list["params"]["cwd"].is_string(), "按会话目录过滤");
        assert!(list["params"].get("cursor").is_none());
        reply(
            &agent,
            &list,
            json!({
                "sessions": [
                    { "sessionId": "session-1", "cwd": "/w", "title": "当前", "updatedAt": "2026-11-27T10:00:00Z" },
                    { "sessionId": "old-1", "cwd": "/w", "title": "修复登录" },
                    { "cwd": "/w", "title": "缺编号的条目被跳过" },
                ],
                "nextCursor": "page-2",
            }),
        );
        let list = agent.next_line();
        assert_eq!(list["params"]["cursor"], "page-2");
        reply(&agent, &list, json!({ "sessions": [{ "sessionId": "old-2", "cwd": "/w" }] }));
        let delete = agent.next_line();
        assert_eq!(delete["method"], "session/delete");
        assert_eq!(delete["params"], json!({ "sessionId": "old-1" }));
        reply(&agent, &delete, json!({}));
        let delete = agent.next_line();
        refuse(&agent, &delete, -32002, "session not found");
        let delete = agent.next_line();
        refuse(&agent, &delete, -32603, "disk is locked");
        drain(&mut agent)
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    let id = snapshot.id.clone();
    let first = native_sessions(&id, None).unwrap();
    assert_eq!(first.sessions.len(), 2);
    assert!(first.sessions[0].current, "当前会话被标出");
    assert_eq!(first.sessions[1].native_id, "old-1");
    assert_eq!(first.sessions[1].title.as_deref(), Some("修复登录"));
    assert_eq!(first.next_cursor.as_deref(), Some("page-2"));
    let second = native_sessions(&id, first.next_cursor.as_deref()).unwrap();
    assert_eq!(second.sessions[0].native_id, "old-2");
    assert!(second.next_cursor.is_none(), "没有 nextCursor 即为末页");

    assert!(delete_native_session(&id, "session-1").is_err(), "不能删除正在使用的会话");
    delete_native_session(&id, "old-1").unwrap();
    delete_native_session(&id, "gone").unwrap();
    assert!(delete_native_session(&id, "locked").unwrap_err().contains("disk is locked"));
    close(&id).unwrap();
    let rest = worker.join().unwrap();
    assert!(
        !rest.iter().any(|frame| frame["method"] == "session/delete"),
        "删除当前会话不发出请求"
    );
}

#[test]
fn a_restore_prefers_the_replaying_load_and_a_failed_one_never_sends_the_first_prompt() {
    // An explicit restore wants the history, so the replaying session/load wins
    // over a resume that replays nothing; the first prompt follows it.
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize(
            &mut agent,
            json!({ "protocolVersion": 1, "agentCapabilities": { "loadSession": true, "sessionCapabilities": { "resume": {} } } }),
        );
        let resume = agent.next_line();
        assert_eq!(resume["method"], "session/load");
        assert_eq!(resume["params"]["sessionId"], "previous-1");
        assert_eq!(resume["params"]["mcpServers"], json!([]));
        reply(&agent, &resume, json!({ "modes": { "currentModeId": "ask", "availableModes": [{ "id": "ask", "name": "询问" }] } }));
        let prompt = agent.next_line();
        assert_eq!(prompt["params"]["sessionId"], "previous-1");
        reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        agent.stay_connected();
    });
    let mut start = spec(directory.path());
    start.resume_native_id = Some("previous-1".into());
    start.initial_prompt = Some("继续".into());
    let snapshot = open(start, io).unwrap();
    assert_eq!(snapshot.resume, "loaded");
    assert_eq!(snapshot.native_session_id.as_deref(), Some("previous-1"));
    assert_eq!(snapshot.config.modes.as_ref().unwrap().current_mode_id, "ask");
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    close(&snapshot.id).unwrap();
    worker.join().unwrap();

    // The load fails: the launch reports the reason and creates nothing. A new
    // conversation is only opened when the user explicitly asks for one, and
    // the first prompt is never resent.
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize(&mut agent, json!({ "protocolVersion": 1, "agentCapabilities": { "loadSession": true } }));
        let load = agent.next_line();
        assert_eq!(load["method"], "session/load");
        refuse(&agent, &load, -32002, "unknown session");
        drain(&mut agent)
    });
    let mut start = spec(directory.path());
    start.resume_native_id = Some("previous-2".into());
    start.initial_prompt = Some("不要发到新会话".into());
    let error = open(start, io).expect_err("恢复失败时不能自动新建会话");
    assert!(error.contains("原记录与环境已保留") && error.contains("明确新建"), "{error}");
    assert!(error.contains("unknown session"), "原因必须保留：{error}");
    let rest = worker.join().unwrap();
    assert!(rest.iter().all(|frame| frame["method"] != "session/new"), "恢复失败时不自动新建会话");
    assert!(rest.iter().all(|frame| frame["method"] != "session/prompt"), "恢复失败时不重发提示");
    assert!(
        list().iter().all(|item| item.directory != directory.path().display().to_string()),
        "恢复失败不留下会话"
    );
}

#[test]
fn a_load_replay_is_scoped_to_the_loaded_session_and_keeps_each_message() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize(&mut agent, json!({ "protocolVersion": 1, "agentCapabilities": { "loadSession": true } }));
        let load = agent.next_line();
        assert_eq!(load["method"], "session/load");
        let replay = |session: &str, kind: &str, text: &str| {
            agent.send(json!({
                "jsonrpc": "2.0", "method": "session/update",
                "params": { "sessionId": session, "update": { "sessionUpdate": kind, "content": { "type": "text", "text": text } } },
            }));
        };
        // Two user messages in a row and a reply, none with a message id, and
        // one update of another session in between.
        replay("previous-1", "user_message_chunk", "问题一");
        replay("previous-1", "user_message_chunk", "问题二");
        replay("other-session", "agent_message_chunk", "外来内容");
        replay("previous-1", "agent_message_chunk", "回答");
        reply(&agent, &load, json!({}));
        // Live chunks without a message id still continue one message.
        let prompt = agent.next_line();
        agent.send(json!({
            "jsonrpc": "2.0", "method": "session/update",
            "params": { "sessionId": "previous-1", "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "甲" } } },
        }));
        agent.send(json!({
            "jsonrpc": "2.0", "method": "session/update",
            "params": { "sessionId": "previous-1", "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "乙" } } },
        }));
        reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        agent.stay_connected();
    });
    let mut start = spec(directory.path());
    start.resume_native_id = Some("previous-1".into());
    let snapshot = open(start, io).unwrap();
    assert_eq!(snapshot.resume, "loaded");
    let replayed: Vec<(&str, String)> =
        messages(&snapshot).iter().map(|message| (message.role, message.text.clone())).collect();
    assert_eq!(
        replayed,
        [("user", "问题一".to_string()), ("user", "问题二".to_string()), ("agent", "回答".to_string())],
        "回放的每条消息各自成项，其他会话的更新不进入"
    );
    assert!(snapshot.diagnostics.iter().any(|line| line.contains("其他会话")));
    prompt(&snapshot.id, "接着说").unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let live: Vec<String> = messages(&snapshot_of(&snapshot.id))
        .iter()
        .filter(|message| message.role == "agent")
        .map(|message| message.text.clone())
        .collect();
    assert_eq!(live, ["回答", "甲乙"]);
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

// ---------------------------------------------------------------- restore records

fn saved(id: &str, directory: &Path) -> crate::workbench_restore::SavedSession {
    crate::workbench_restore::SavedSession {
        id: id.into(),
        tool_id: "fixture-agent".into(),
        project_id: None,
        directory: directory.display().to_string(),
        mode: LaunchMode::Normal,
        interaction: crate::launch::InteractionMode::Acp,
        started_at: 1,
        stopped_at: None,
        native_id: Some("session-1".into()),
        ssh_owner: None, program_resume_cleared: false,
        protocol: Default::default(),
        additional_directories: Vec::new(),
        system_prompt: None,
        mcp_servers: Vec::new(),
        account_id: None,
        context_id: None,
    }
}

#[test]
fn a_checkpoint_counts_open_conversations_and_closing_one_forgets_its_record() {
    use crate::workbench_restore as restore;
    let directory = temp_dir();
    let db = crate::database::Database::open(&directory.path().join("app.db")).unwrap();
    let (id, worker) = idle_session(directory.path());
    restore::save(&db, &saved(&id, directory.path())).unwrap();
    restore::save(&db, &saved("gone-conversation", directory.path())).unwrap();
    assert!(list_ids().contains(&id));

    restore::checkpoint(&db).unwrap();
    let records = restore::list(&db).unwrap();
    let live = records.iter().find(|record| record.id == id).unwrap();
    assert!(live.stopped_at.is_some(), "checkpoint 把打开的对话计入活跃");
    let gone = records.iter().find(|record| record.id == "gone-conversation").unwrap();
    assert!(gone.stopped_at.is_none());

    restore::close_conversation(&db, &id).unwrap();
    worker.join().unwrap();
    let remaining: Vec<String> = restore::list(&db).unwrap().into_iter().map(|record| record.id).collect();
    assert_eq!(remaining, ["gone-conversation"], "关闭的对话不再被恢复");
    // A conversation the host no longer holds still loses its record.
    restore::close_conversation(&db, "gone-conversation").unwrap();
    assert!(restore::list(&db).unwrap().is_empty());
}

#[test]
fn a_conversation_that_logs_in_after_start_records_its_native_session_for_restore() {
    use crate::workbench_restore as restore;
    let directory = temp_dir();
    let db = crate::database::Database::open(&directory.path().join("app.db")).unwrap();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize(&mut agent, json!({ "protocolVersion": 1, "authMethods": [{ "id": "login", "name": "登录" }] }));
        let new = agent.next_line();
        refuse(&agent, &new, -32000, "Authentication required");
        let login = agent.next_line();
        assert_eq!(login["method"], "authenticate");
        reply(&agent, &login, json!({}));
        create(&mut agent, "session-after-login");
        agent.stay_connected();
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    assert_eq!(snapshot.state, "auth_required");
    // Saved the way a launch saves it: no native session yet.
    let mut record = saved(&snapshot.id, directory.path());
    record.native_id = snapshot.native_session_id.clone();
    assert!(record.native_id.is_none());
    restore::save(&db, &record).unwrap();

    restore::authenticate_conversation(&db, &snapshot.id, "login").unwrap();
    let records = restore::list(&db).unwrap();
    assert_eq!(records[0].native_id.as_deref(), Some("session-after-login"), "登录后恢复记录带上原生会话");

    // A checkpoint also brings a stale record up to date.
    let mut stale = records[0].clone();
    stale.native_id = None;
    restore::save(&db, &stale).unwrap();
    restore::checkpoint(&db).unwrap();
    let records = restore::list(&db).unwrap();
    assert_eq!(records[0].native_id.as_deref(), Some("session-after-login"));
    assert!(records[0].stopped_at.is_some());

    // A tab closed meanwhile is not written back.
    restore::close_conversation(&db, &snapshot.id).unwrap();
    restore::record_native_id(&db, &snapshot.id, "session-after-login").unwrap();
    assert!(restore::list(&db).unwrap().is_empty());
    worker.join().unwrap();
}

// ---------------------------------------------------------------- publication order

#[test]
fn a_snapshot_from_another_thread_never_drops_or_repeats_a_delta() {
    const CHUNKS: usize = 400;
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let prompt = agent.next_line();
        for _ in 0..CHUNKS {
            agent.chunk("session-1", "m", "x");
        }
        reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        agent.stay_connected();
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    let id = snapshot.id.clone();
    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    // Whole snapshots published from this side while the reader thread
    // streams deltas: the race a view sees when an IPC call republishes.
    let publisher = {
        let id = id.clone();
        let stop = std::sync::Arc::clone(&stop);
        std::thread::spawn(move || {
            while !stop.load(std::sync::atomic::Ordering::SeqCst) {
                revoke_grants(&id, &[]).unwrap();
            }
        })
    };
    prompt(&id, "go").unwrap();
    wait_until_idle(&id, Duration::from_secs(20)).unwrap();
    stop.store(true, std::sync::atomic::Ordering::SeqCst);
    publisher.join().unwrap();

    // Fold the events exactly as the view does.
    let events = events_of(&id);
    let mut last = 0;
    let mut folded: Option<(u64, String)> = None;
    let mut snapshots = 0;
    for event in &events {
        assert!(event.seq > last, "事件按 seq 递增的顺序发出：{} 之后是 {}", last, event.seq);
        last = event.seq;
        match &event.update {
            AcpUpdate::Snapshot { snapshot } => {
                assert_eq!(snapshot.seq, event.seq, "快照携带它自己的 seq");
                let text = messages(snapshot).iter().find(|message| message.id == "m").map(|message| message.text.clone());
                folded = Some((snapshot.seq, text.unwrap_or_default()));
                snapshots += 1;
            }
            AcpUpdate::Chunk { message_id, text, .. } if message_id == "m" => {
                if let Some((seq, held)) = folded.as_mut() {
                    if event.seq > *seq {
                        held.push_str(text);
                        *seq = event.seq;
                    }
                }
            }
            _ => {
                if let Some((seq, _)) = folded.as_mut() {
                    *seq = (*seq).max(event.seq);
                }
            }
        }
    }
    assert!(snapshots > 2, "发布线程确实与增量交错");
    let expected = "x".repeat(CHUNKS);
    assert_eq!(folded.unwrap().1, expected, "折叠结果既不丢也不重复");
    let host = messages(&snapshot_of(&id)).into_iter().find(|message| message.id == "m").unwrap();
    assert_eq!(host.text, expected);
    close(&id).unwrap();
    worker.join().unwrap();
}

#[test]
fn terminal_output_falls_back_to_the_console_code_page_first() {
    // The console output code page when there is a console.
    assert_eq!(terminal::pick_code_page(437, 850, 1252), Some(437));
    // No console (a desktop process): the OEM code page a new console starts with.
    assert_eq!(terminal::pick_code_page(0, 936, 1252), Some(936));
    // Neither: the ANSI code page.
    assert_eq!(terminal::pick_code_page(0, 0, 1252), Some(1252));
    // UTF-8 already: no fallback, invalid bytes stay replacement characters.
    assert_eq!(terminal::pick_code_page(65001, 936, 936), None);
    assert_eq!(terminal::pick_code_page(0, 65001, 936), None);
    assert_eq!(terminal::pick_code_page(0, 0, 0), None);
}

// ---------------------------------------------------------- initial settings

fn initial(selector: InitialSettingSelector, config_id: Option<&str>, value: &str) -> AcpInitialSetting {
    AcpInitialSetting { selector, config_id: config_id.map(Into::into), value: value.into() }
}

fn notice_texts(snapshot: &AcpSessionSnapshot, code: &str) -> Vec<String> {
    snapshot
        .timeline
        .iter()
        .filter_map(|item| match item {
            AcpTimelineItem::Notice(notice) if notice.code == code => Some(notice.text.clone()),
            _ => None,
        })
        .collect()
}

#[test]
fn declared_initial_settings_are_applied_once_ready_and_before_the_first_prompt() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize(&mut agent, json!({ "protocolVersion": 1, "agentCapabilities": {} }));
        let new = agent.next_line();
        assert_eq!(new["method"], "session/new");
        reply(&agent, &new, json!({
            "sessionId": "session-1",
            "modes": { "currentModeId": "ask", "availableModes": [{ "id": "ask", "name": "询问" }, { "id": "code", "name": "编码" }] },
            "configOptions": [
                { "id": "model-pick", "type": "select", "category": "model", "name": "Model", "currentValue": "m1",
                  "options": [{ "value": "m1", "name": "M1" }, { "value": "m2", "name": "M2" }] },
                { "id": "effort", "type": "select", "category": "thought_level", "name": "Effort", "currentValue": "high",
                  "options": [{ "value": "low", "name": "Low" }, { "value": "high", "name": "High" }] },
            ],
        }));
        // The chosen mode first, then the model by its category (the remembered
        // id is stale); the thought level is already current and costs nothing.
        let mode = agent.next_line();
        assert_eq!(mode["method"], "session/set_mode", "{mode}");
        assert_eq!(mode["params"], json!({ "sessionId": "session-1", "modeId": "code" }));
        reply(&agent, &mode, json!({}));
        let model = agent.next_line();
        assert_eq!(model["method"], "session/set_config_option", "{model}");
        assert_eq!(model["params"]["configId"], "model-pick");
        assert_eq!(model["params"]["value"], "m2");
        reply(&agent, &model, json!({}));
        // Only then the launch's first prompt.
        let prompt = agent.next_line();
        assert_eq!(prompt["method"], "session/prompt", "设置应用完成后才发送首条提示：{prompt}");
        assert_eq!(prompt["params"]["prompt"][0]["text"], "开工");
        reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        let rest = drain(&mut agent);
        assert!(
            rest.iter().all(|frame| frame["method"] != "session/set_mode" && frame["method"] != "session/set_config_option"),
            "启动设置只应用一次：{rest:?}"
        );
    });
    let mut start = spec(directory.path());
    start.initial_prompt = Some("开工".into());
    start.session_environment.initial_settings = vec![
        initial(InitialSettingSelector::Mode, None, "code"),
        initial(InitialSettingSelector::Model, Some("stale-model"), "m2"),
        initial(InitialSettingSelector::ThoughtLevel, Some("effort"), "high"),
    ];
    let snapshot = open(start, io).unwrap();
    wait_for(|| (snapshot_of(&snapshot.id).last_turn_reason == "end_turn").then_some(()), "首轮结束");
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let ready = snapshot_of(&snapshot.id);
    assert_eq!(ready.state, "ready");
    assert_eq!(ready.config.modes.as_ref().unwrap().current_mode_id, "code");
    assert_eq!(ready.config.options[0].current_value, json!("m2"));
    assert_eq!(ready.config.options[1].current_value, json!("high"));
    assert!(notice_texts(&ready, "initial_settings_skipped").is_empty(), "全部应用时没有提示");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn undeclared_or_refused_initial_settings_keep_the_default_with_one_merged_notice() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize(&mut agent, json!({ "protocolVersion": 1, "agentCapabilities": {} }));
        let new = agent.next_line();
        assert_eq!(new["method"], "session/new");
        // No modes and no thought level; only the legacy model list.
        reply(&agent, &new, json!({
            "sessionId": "session-1",
            "models": { "currentModelId": "a", "availableModels": [{ "modelId": "a", "name": "A" }, { "modelId": "b", "name": "B" }] },
        }));
        // The declared model is tried and refused by the agent.
        let model = agent.next_line();
        assert_eq!(model["method"], "session/set_model", "{model}");
        assert_eq!(model["params"], json!({ "sessionId": "session-1", "modelId": "b" }));
        refuse(&agent, &model, -32603, "model unavailable");
        let prompt = agent.next_line();
        assert_eq!(prompt["method"], "session/prompt", "失败不阻止首条提示：{prompt}");
        reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        agent.stay_connected();
    });
    let mut start = spec(directory.path());
    start.initial_prompt = Some("照常开工".into());
    start.session_environment.initial_settings = vec![
        initial(InitialSettingSelector::Mode, None, "code"),
        initial(InitialSettingSelector::Model, Some(LEGACY_MODEL_CONFIG_ID), "b"),
        initial(InitialSettingSelector::ThoughtLevel, Some("effort"), "max"),
    ];
    let snapshot = open(start, io).unwrap();
    wait_for(|| (snapshot_of(&snapshot.id).last_turn_reason == "end_turn").then_some(()), "首轮结束");
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let ready = snapshot_of(&snapshot.id);
    assert_eq!(ready.state, "ready", "会话照常就绪");
    assert_eq!(ready.config.models.as_ref().unwrap().current_model_id, "a", "沿用 agent 默认值");
    let skipped = notice_texts(&ready, "initial_settings_skipped");
    assert_eq!(skipped.len(), 1, "合并为一条提示：{skipped:?}");
    for part in ["已沿用 agent 默认值", "模式（code）", "模型（b）", "思考强度（max）"] {
        assert!(skipped[0].contains(part), "{part} 不在提示中：{}", skipped[0]);
    }
    let notice = ready
        .timeline
        .iter()
        .find_map(|item| match item {
            AcpTimelineItem::Notice(notice) if notice.code == "initial_settings_skipped" => Some(notice.level),
            _ => None,
        })
        .unwrap();
    assert_eq!(notice, "info");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_yolo_entry_that_switches_modes_keeps_its_mode_over_the_chosen_one() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize(&mut agent, json!({ "protocolVersion": 1, "agentCapabilities": {} }));
        let new = agent.next_line();
        reply(&agent, &new, json!({
            "sessionId": "session-1",
            "modes": { "currentModeId": "ask", "availableModes": [
                { "id": "ask", "name": "询问" }, { "id": "code", "name": "编码" }, { "id": "bypass", "name": "免审批" },
            ] },
        }));
        let yolo = agent.next_line();
        assert_eq!(yolo["method"], "session/set_mode");
        assert_eq!(yolo["params"]["modeId"], "bypass");
        reply(&agent, &yolo, json!({}));
        drain(&mut agent)
    });
    let mut start = spec(directory.path());
    start.mode = LaunchMode::Yolo;
    start.yolo_mode = Some("bypass".into());
    start.session_environment.initial_settings = vec![initial(InitialSettingSelector::Mode, None, "code")];
    let snapshot = open(start, io).unwrap();
    wait_for(
        || (snapshot_of(&snapshot.id).config.modes.as_ref().map(|modes| modes.current_mode_id.clone()) == Some("bypass".into())).then_some(()),
        "YOLO 模式",
    );
    let current = snapshot_of(&snapshot.id);
    assert!(notice_texts(&current, "initial_settings_skipped").is_empty());
    close(&snapshot.id).unwrap();
    let rest = worker.join().unwrap();
    assert!(rest.iter().all(|frame| frame["method"] != "session/set_mode"), "所选模式不覆盖 YOLO 模式：{rest:?}");
}

// ---------------------------------------------------------------- edit and resend (ADR-4)

fn user_update(session: &str, message: Option<&str>, text: &str) -> Value {
    let mut update = json!({ "sessionUpdate": "user_message_chunk", "content": { "type": "text", "text": text } });
    if let Some(message) = message {
        update["messageId"] = json!(message);
    }
    json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": session, "update": update } })
}

/// A v1 parent that declares fork, resume and images. Launch-based forks never
/// send `session/fork` on the parent process; the new child process executes it.
fn fork_parent(
    directory: &Path,
) -> (String, std::thread::JoinHandle<Vec<Value>>) {
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize(
            &mut agent,
            json!({ "protocolVersion": 1, "agentCapabilities": {
                "promptCapabilities": { "image": true },
                "sessionCapabilities": { "fork": {}, "resume": {} },
            } }),
        );
        create(&mut agent, "parent-1");
        drain(&mut agent)
    });
    let id = open(spec(directory), io).unwrap().id;
    (id, worker)
}

#[test]
fn a_fork_with_an_edited_prompt_sends_it_with_its_pictures_once_the_fork_is_resumed() {
    let directory = temp_dir();
    let (parent, worker) = fork_parent(directory.path());
    let edited = AcpForkPrompt { text: "  改过的问题  ".into(), attachments: vec![image("image/png", png())] };
    let envelope = match fork_session_prepare(&parent, None, Some("u-7"), Some(edited)).unwrap() {
        ForkTarget::Launch(envelope) => envelope,
        ForkTarget::Endpoint(_) => panic!("本地会话应返回启动请求"),
    };
    assert!(envelope.resume_native_id.is_none());
    let fork_source = envelope.fork_source.clone().expect("Launch fork must carry fork_source");
    assert_eq!(fork_source.source_native_id, "parent-1");
    assert_eq!(fork_source.message_id.as_deref(), Some("u-7"));
    let staging_key = fork_source.staging_id.clone().expect("attachments must be staged under staging_id");
    assert_eq!(envelope.request.initial_prompt.as_deref(), Some("改过的问题"), "编辑后的文本作为首条提示");
    assert!(
        !format!("{envelope:?}").contains(&png()),
        "图片不进入启动请求"
    );
    close(&parent).unwrap();
    let frames = worker.join().unwrap();
    assert!(frames.iter().all(|frame| frame["method"] != "session/fork"), "父进程不得发送 session/fork");
    assert!(frames.iter().all(|frame| frame["method"] != "session/prompt"), "原会话不发送提示");

    // The new child process executes session/fork itself, then sends the edited
    // prompt with the staged picture.
    let child_directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize(
            &mut agent,
            json!({ "protocolVersion": 1, "agentCapabilities": {
                "promptCapabilities": { "image": true },
                "sessionCapabilities": { "fork": {}, "resume": {} },
            } }),
        );
        let fork = agent.next_line();
        assert_eq!(fork["method"], "session/fork");
        assert_eq!(fork["params"]["sessionId"], "parent-1");
        assert_eq!(fork["params"]["messageId"], "u-7");
        reply(&agent, &fork, json!({ "sessionId": "forked-edit-1" }));
        let prompt = agent.next_line();
        assert_eq!(prompt["method"], "session/prompt");
        reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        agent.stay_connected();
        prompt
    });
    let mut start = spec(child_directory.path());
    start.initial_prompt = envelope.request.initial_prompt.clone();
    let child = open_fork(start, fork_source, io).unwrap();
    assert_eq!(child.resume, "resumed");
    assert_eq!(child.native_session_id.as_deref(), Some("forked-edit-1"));
    wait_until_idle(&child.id, Duration::from_secs(8)).unwrap();
    let user = messages(&snapshot_of(&child.id)).into_iter().find(|message| message.role == "user").unwrap();
    assert_eq!(user.text, "改过的问题");
    assert_eq!(user.attachments.len(), 1);
    close(&child.id).unwrap();
    let prompt = worker.join().unwrap();
    let blocks = prompt["params"]["prompt"].as_array().unwrap();
    assert_eq!(prompt["params"]["sessionId"], "forked-edit-1");
    assert_eq!(blocks[0], json!({ "type": "text", "text": "改过的问题" }));
    assert_eq!(blocks[1], json!({ "type": "image", "mimeType": "image/png", "data": png() }));
    assert!(take_fork_attachments(&staging_key).is_empty(), "暂存的图片只取一次");
}

#[test]
fn a_long_edited_prompt_beyond_the_argument_limit_forks_and_is_sent_whole() {
    // A long pasted block makes prompts past the 20 000-character argument limit
    // common; a fork sends them like any turn, up to the conversation limit.
    let directory = temp_dir();
    let (parent, worker) = fork_parent(directory.path());
    let long = format!("开头\n{}\n结尾", "行".repeat(60_000));
    assert!(long.chars().count() > 20_000 && long.chars().count() <= MAX_PROMPT_CHARS);
    let edited = AcpForkPrompt { text: long.clone(), attachments: Vec::new() };
    let envelope = match fork_session_prepare(&parent, None, Some("u-3"), Some(edited)).unwrap() {
        ForkTarget::Launch(envelope) => envelope,
        ForkTarget::Endpoint(_) => panic!("本地会话应返回启动请求"),
    };
    let fork_source = envelope.fork_source.clone().expect("fork_source");
    assert_eq!(envelope.request.initial_prompt.as_deref(), Some(long.as_str()));
    close(&parent).unwrap();
    worker.join().unwrap();

    let child_directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize(
            &mut agent,
            json!({ "protocolVersion": 1, "agentCapabilities": { "sessionCapabilities": { "fork": {}, "resume": {} } } }),
        );
        let fork = agent.next_line();
        assert_eq!(fork["method"], "session/fork");
        assert_eq!(fork["params"]["sessionId"], "parent-1");
        assert_eq!(fork["params"]["messageId"], "u-3");
        reply(&agent, &fork, json!({ "sessionId": "forked-long-1" }));
        let prompt = agent.next_line();
        assert_eq!(prompt["method"], "session/prompt");
        reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        agent.stay_connected();
        prompt
    });
    let mut start = spec(child_directory.path());
    start.initial_prompt = envelope.request.initial_prompt.clone();
    let child = open_fork(start, fork_source, io).unwrap();
    wait_until_idle(&child.id, Duration::from_secs(8)).unwrap();
    let user = messages(&snapshot_of(&child.id)).into_iter().find(|message| message.role == "user").unwrap();
    assert_eq!(user.text, long, "时间线保留全文");
    close(&child.id).unwrap();
    let prompt = worker.join().unwrap();
    assert_eq!(prompt["params"]["prompt"][0], json!({ "type": "text", "text": long }), "首条提示逐字发送");
}

#[test]
fn a_fork_whose_session_does_not_resume_never_sends_the_edited_prompt() {
    let directory = temp_dir();
    let (parent, worker) = fork_parent(directory.path());
    let edited = AcpForkPrompt { text: "不要发到别处".into(), attachments: vec![image("image/png", png())] };
    let envelope = match fork_session_prepare(&parent, None, Some("u-1"), Some(edited)).unwrap() {
        ForkTarget::Launch(envelope) => envelope,
        ForkTarget::Endpoint(_) => panic!("本地会话应返回启动请求"),
    };
    let fork_source = envelope.fork_source.clone().expect("fork_source");
    let staging_key = fork_source.staging_id.clone().expect("staging_id");
    close(&parent).unwrap();
    worker.join().unwrap();

    let child_directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize(
            &mut agent,
            json!({ "protocolVersion": 1, "agentCapabilities": { "sessionCapabilities": { "fork": {}, "resume": {} } } }),
        );
        let fork = agent.next_line();
        assert_eq!(fork["method"], "session/fork");
        refuse(&agent, &fork, -32002, "unknown session");
        drain(&mut agent)
    });
    let mut start = spec(child_directory.path());
    start.initial_prompt = envelope.request.initial_prompt.clone();
    let error = open_fork(start, fork_source, io).expect_err("分叉失败时启动必须失败");
    assert!(error.contains("unknown session"), "{error}");
    let rest = worker.join().unwrap();
    assert!(rest.iter().all(|frame| frame["method"] != "session/prompt"), "分叉失败就不发送编辑后的提示");
    assert!(rest.iter().all(|frame| frame["method"] != "session/new"), "不自动新建会话");
    assert!(take_fork_attachments(&staging_key).is_empty(), "失败的启动也不留下暂存图片");
}

#[test]
fn a_refused_fork_or_prompt_starts_nothing_and_keeps_nothing() {
    let directory = temp_dir();
    let (parent, worker) = fork_parent(directory.path());
    // A prompt the fork could not send is refused before anything is staged or launched.
    for (refused, code) in [
        (AcpForkPrompt { text: "   ".into(), attachments: Vec::new() }, Some(FORK_PROMPT_EMPTY)),
        (AcpForkPrompt { text: "图".into(), attachments: vec![image("image/bmp", png())] }, None),
        (AcpForkPrompt { text: "长".repeat(MAX_PROMPT_CHARS + 1), attachments: Vec::new() }, Some(FORK_PROMPT_TOO_LONG)),
    ] {
        let error = match fork_session_prepare(&parent, None, Some("u-1"), Some(refused)) {
            Err(error) => error,
            Ok(_) => panic!("无法发送的提示不能分叉"),
        };
        match code {
            // The view words a refused prompt by its stable code.
            Some(code) => assert!(matches!(error, ForkError::Prompt(found) if found == code), "{error:?}"),
            None => assert!(matches!(error, ForkError::Fork(_)), "{error:?}"),
        }
    }
    // The child agent refuses session/fork itself: child fails cleanly, attachments are gone, parent stays ready.
    let edited = AcpForkPrompt { text: "改过".into(), attachments: vec![image("image/png", png())] };
    let envelope = match fork_session_prepare(&parent, None, Some("u-1"), Some(edited)).unwrap() {
        ForkTarget::Launch(env) => env,
        ForkTarget::Endpoint(_) => panic!("expected launch target"),
    };
    let fork_source = envelope.fork_source.clone().expect("fork_source");
    let staging_key = fork_source.staging_id.clone().expect("staging_id");
    let child_dir = temp_dir();
    let (child_io, mut child_agent) = pair();
    let child_worker = std::thread::spawn(move || {
        initialize(
            &mut child_agent,
            json!({ "protocolVersion": 1, "agentCapabilities": { "sessionCapabilities": { "fork": {} } } }),
        );
        let fork = child_agent.next_line();
        assert_eq!(fork["method"], "session/fork");
        refuse(&child_agent, &fork, -32603, "fork exploded");
        drain(&mut child_agent)
    });
    let mut start = spec(child_dir.path());
    start.initial_prompt = envelope.request.initial_prompt.clone();
    let error = open_fork(start, fork_source, child_io).expect_err("分叉失败时不能启动新会话");
    assert!(error.contains("fork exploded"), "{error}");
    assert!(take_fork_attachments(&staging_key).is_empty(), "失败的分叉不残留暂存附件");
    child_worker.join().unwrap();

    assert_eq!(snapshot_of(&parent).state, "ready", "原会话不受影响");
    close(&parent).unwrap();
    let frames = worker.join().unwrap();
    let forks = frames.iter().filter(|frame| frame["method"] == "session/fork").count();
    assert_eq!(forks, 0, "父会话绝不发出 session/fork：{frames:?}");
}

#[test]
fn only_a_prompt_the_agent_named_itself_is_protocol_bound() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        initialize(&mut agent, json!({ "protocolVersion": 1, "agentCapabilities": { "loadSession": true } }));
        let load = agent.next_line();
        assert_eq!(load["method"], "session/load");
        // History: one prompt under the agent's id, one without any.
        agent.send(user_update("previous-1", Some("agent-u-1"), "带编号的历史"));
        agent.send(user_update("previous-1", None, "没有编号的历史"));
        reply(&agent, &load, json!({}));
        // A live prompt the agent does not name, then one it echoes under its id.
        let first = agent.next_line();
        reply(&agent, &first, json!({ "stopReason": "end_turn" }));
        let second = agent.next_line();
        agent.send(user_update("previous-1", Some("agent-u-2"), "第二条"));
        reply(&agent, &second, json!({ "stopReason": "end_turn" }));
        agent.stay_connected();
    });
    let mut start = spec(directory.path());
    start.resume_native_id = Some("previous-1".into());
    let snapshot = open(start, io).unwrap();
    prompt(&snapshot.id, "第一条").unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    prompt(&snapshot.id, "第二条").unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let bound: Vec<(String, String, bool)> = messages(&snapshot_of(&snapshot.id))
        .into_iter()
        .filter(|message| message.role == "user")
        .map(|message| (message.text.clone(), message.id.clone(), message.protocol_bound))
        .collect();
    assert_eq!(bound.len(), 4, "{bound:?}");
    assert_eq!((bound[0].1.as_str(), bound[0].2), ("agent-u-1", true), "agent 命名的历史消息可以作为分叉点");
    assert!(!bound[1].2, "回放顺序编号不是 agent 的编号：{bound:?}");
    assert!(!bound[2].2 && bound[2].1.ends_with("-user"), "本地编号未经协议确认：{bound:?}");
    assert_eq!((bound[3].1.as_str(), bound[3].2), ("agent-u-2", true), "回显确认后可以作为分叉点：{bound:?}");
    let serialized = serde_json::to_value(snapshot_of(&snapshot.id)).unwrap();
    let flags: Vec<Value> = serialized["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| item["role"] == "user")
        .map(|item| item.get("protocolBound").cloned().unwrap_or(Value::Null))
        .collect();
    assert_eq!(flags, [json!(true), Value::Null, Value::Null, json!(true)], "未确认时省略该字段");
    // A view that only applies events learns the binding too.
    let carries = |item: &AcpTimelineItem, id: &str| matches!(item, AcpTimelineItem::Message(message) if message.id == id && message.protocol_bound);
    for id in ["agent-u-1", "agent-u-2"] {
        assert!(
            events_of(&snapshot.id).iter().any(|event| match &event.update {
                AcpUpdate::Item { item } => carries(item, id),
                AcpUpdate::Snapshot { snapshot } => snapshot.timeline.iter().any(|item| carries(item, id)),
                _ => false,
            }),
            "{id} 的绑定通过事件发出"
        );
    }
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

// ---- Auto-approval switched while running and "always allow" rules (ADR-9) ----

/// One authorization request with the usual allow-once / allow-always / reject options.
fn ask_permission(agent: &Agent, id: u64, call_id: &str, kind: &str, raw: Value) {
    agent.send(json!({
        "jsonrpc": "2.0", "id": id, "method": "session/request_permission",
        "params": {
            "sessionId": "session-1",
            "toolCall": { "toolCallId": call_id, "kind": kind, "title": format!("run {call_id}"), "rawInput": raw },
            "options": [
                { "optionId": "allow-once", "kind": "allow_once", "name": "允许一次" },
                { "optionId": "allow-always", "kind": "allow_always", "name": "总是允许" },
                { "optionId": "reject-once", "kind": "reject_once", "name": "拒绝" },
            ],
        },
    }));
}

fn selected(reply: &Value) -> &str {
    reply["result"]["outcome"]["optionId"].as_str().unwrap_or("")
}

fn wait_pending(id: &str, request: &str) -> AcpSessionSnapshot {
    wait_for(|| { let s = snapshot_of(id); s.pending.iter().any(|p| p == request).then_some(s) }, "等待授权卡")
}

fn permission_of(snapshot: &AcpSessionSnapshot, request: &str) -> AcpPermissionRequest {
    super::tests::tools(snapshot)
        .into_iter()
        .find_map(|call| call.permission.filter(|permission| permission.request_id == request))
        .expect("授权卡挂在工具调用上")
}

fn client_yolo_spec(directory: &Path) -> AcpStart {
    let mut start = spec(directory);
    start.command.yolo = Some(crate::adapters::AcpYolo::Client);
    start
}

#[test]
fn auto_approval_switched_while_running_decides_the_next_request() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let (go_tx, go_rx) = channel::<()>();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let prompt = agent.next_line();
        ask_permission(&agent, 101, "call-1", "execute", json!({ "command": "cargo build" }));
        let first = agent.next_line();
        assert_eq!((first["id"].as_u64(), selected(&first)), (Some(101), "reject-once"), "关闭时由用户回答");
        go_rx.recv().unwrap();
        ask_permission(&agent, 102, "call-2", "execute", json!({ "command": "cargo build" }));
        let second = agent.next_line();
        assert_eq!((second["id"].as_u64(), selected(&second)), (Some(102), "allow-once"), "开启后下一条自动允许一次");
        go_rx.recv().unwrap();
        ask_permission(&agent, 103, "call-3", "execute", json!({ "command": "cargo build" }));
        let third = agent.next_line();
        assert_eq!((third["id"].as_u64(), selected(&third)), (Some(103), "reject-once"), "关闭后恢复逐项审批");
        reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        agent.stay_connected();
    });
    let snapshot = open(client_yolo_spec(directory.path()), io).unwrap();
    assert!(snapshot.auto_approve_toggle && !snapshot.auto_approve);
    assert_eq!(snapshot.mode, LaunchMode::Normal);
    let id = snapshot.id.clone();
    prompt(&id, "构建").unwrap();

    wait_pending(&id, "101");
    respond_permission(&id, "101", Some("reject-once")).unwrap();

    assert_eq!(set_auto_approve(&id, true).unwrap(), LaunchMode::Yolo);
    let on = snapshot_of(&id);
    assert!(on.auto_approve);
    assert_eq!(on.mode, LaunchMode::Yolo, "快照与分叉沿用当前模式");
    go_tx.send(()).unwrap();
    wait_for(|| notices(&snapshot_of(&id)).contains(&"yolo_allowed").then_some(()), "自动允许记录");

    assert_eq!(set_auto_approve(&id, false).unwrap(), LaunchMode::Normal);
    assert!(!snapshot_of(&id).auto_approve);
    go_tx.send(()).unwrap();
    wait_pending(&id, "103");
    respond_permission(&id, "103", Some("reject-once")).unwrap();
    wait_until_idle(&id, Duration::from_secs(8)).unwrap();
    close(&id).unwrap();
    worker.join().unwrap();
}

#[test]
fn auto_approval_cannot_be_switched_without_a_client_side_yolo() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        agent.stay_connected();
    });
    // The fixture entry declares no YOLO form, so the registry offers no switch.
    let snapshot = open(spec(directory.path()), io).unwrap();
    assert!(!snapshot.auto_approve_toggle && !snapshot.auto_approve);
    assert!(set_auto_approve(&snapshot.id, true).is_err());
    assert!(!snapshot_of(&snapshot.id).auto_approve);
    let serialized = serde_json::to_value(snapshot_of(&snapshot.id)).unwrap();
    assert_eq!(serialized["autoApproveToggle"], false);
    assert_eq!(serialized["autoApprove"], false);
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn saved_rules_allow_matching_requests_once_and_never_outside_access() {
    let workspace = temp_dir();
    let directory = workspace.path().join("project");
    std::fs::create_dir_all(&directory).unwrap();
    let outside = workspace.path().join("outside.txt");
    std::fs::write(&outside, "outside").unwrap();
    let outside_text = outside.display().to_string();
    let key = permission_rules::project_key(None, &directory);
    let db = std::sync::Arc::new(crate::database::Database::open(&workspace.path().join("app.db")).unwrap());
    permission_rules::set_test_database(&key, Some(db.clone()));
    let execute = |prefix: &str| permission_rules::AcpRuleCandidate {
        tool_kind: "execute".into(),
        command_prefix: Some(prefix.into()),
        label: prefix.into(),
    };
    let cargo_test = permission_rules::insert(&db, &key, "fixture-agent", &execute("cargo test")).unwrap();
    // A read rule exists too: it must not answer an out-of-directory read.
    permission_rules::insert(&db, &key, "fixture-agent", &permission_rules::AcpRuleCandidate {
        tool_kind: "read".into(), command_prefix: None, label: "read".into(),
    }).unwrap();
    // The same rule for another agent and another project never applies.
    permission_rules::insert(&db, &key, "other-agent", &execute("npm run")).unwrap();
    permission_rules::insert(&db, "another-project", "fixture-agent", &execute("npm run")).unwrap();

    let (io, mut agent) = pair();
    let (go_tx, go_rx) = channel::<()>();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let prompt = agent.next_line();
        ask_permission(&agent, 201, "call-1", "execute", json!({ "command": "cargo test -p core" }));
        let ruled = agent.next_line();
        assert_eq!((ruled["id"].as_u64(), selected(&ruled)), (Some(201), "allow-once"), "规则匹配后自动允许一次，从不选 always");
        ask_permission(&agent, 202, "call-2", "execute", json!({ "command": "cargo build --release" }));
        let saved = agent.next_line();
        assert_eq!((saved["id"].as_u64(), selected(&saved)), (Some(202), "allow-once"), "保存规则同时允许本次");
        ask_permission(&agent, 203, "call-3", "execute", json!({ "command": ["cargo", "build"] }));
        let by_new_rule = agent.next_line();
        assert_eq!((by_new_rule["id"].as_u64(), selected(&by_new_rule)), (Some(203), "allow-once"));
        ask_permission(&agent, 204, "call-4", "execute", json!({ "command": "npm run lint" }));
        let other = agent.next_line();
        assert_eq!((other["id"].as_u64(), selected(&other)), (Some(204), "reject-once"), "其他项目或 agent 的规则不生效");
        go_rx.recv().unwrap();
        ask_permission(&agent, 205, "call-5", "execute", json!({ "command": "cargo test" }));
        let deleted = agent.next_line();
        assert_eq!((deleted["id"].as_u64(), selected(&deleted)), (Some(205), "reject-once"), "删除后恢复询问");
        let read = json!({ "sessionId": "session-1", "path": outside_text });
        agent.send(json!({ "jsonrpc": "2.0", "id": 206, "method": "fs/read_text_file", "params": read }));
        let denied = agent.next_line();
        assert_eq!(denied["id"], 206);
        assert!(denied.get("error").is_some(), "目录外访问不经规则：{denied}");
        reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        agent.stay_connected();
    });
    let snapshot = open(spec(&directory), io).unwrap();
    let id = snapshot.id.clone();
    prompt(&id, "跑测试").unwrap();

    // 201 was allowed by the saved rule, and the timeline says by which.
    let ruled = wait_for(
        || {
            snapshot_of(&id).timeline.into_iter().find_map(|item| match item {
                AcpTimelineItem::Notice(notice) if notice.code == "rule_allowed" => Some(notice),
                _ => None,
            })
        },
        "规则自动允许记录",
    );
    let basis = ruled.rule.expect("记录带规则依据");
    assert_eq!((basis.rule_id.as_str(), basis.label.as_str()), (cargo_test.id.as_str(), "cargo test"));
    assert!(ruled.text.starts_with("已自动允许："), "{}", ruled.text);

    // 202 offers "cargo build"; saving it answers this request once.
    let waiting = wait_pending(&id, "202");
    let candidate = permission_of(&waiting, "202").rule_candidate.expect("可识别的命令提供候选");
    assert_eq!(candidate.command_prefix.as_deref(), Some("cargo build"));
    let draft = permission_rule_draft(&id, "202").unwrap();
    assert_eq!((draft.project_key.as_str(), draft.tool_id.as_str(), draft.option_id.as_str()), (key.as_str(), "fixture-agent", "allow-once"));
    permission_rules::insert(&db, &draft.project_key, &draft.tool_id, &draft.candidate).unwrap();
    respond_permission(&id, "202", Some(&draft.option_id)).unwrap();

    wait_pending(&id, "204");
    respond_permission(&id, "204", Some("reject-once")).unwrap();
    permission_rules::delete(&db, &cargo_test.id).unwrap();
    go_tx.send(()).unwrap();
    wait_pending(&id, "205");
    respond_permission(&id, "205", Some("reject-once")).unwrap();

    // The out-of-directory read asks on its own card, whatever rules exist.
    let card = wait_for(
        || {
            let current = snapshot_of(&id);
            current.timeline.iter().find_map(|item| match item {
                AcpTimelineItem::Access(access) if access.decision == "pending" => access.request_id.clone(),
                _ => None,
            }).filter(|request| current.pending.contains(request))
        },
        "目录外访问的审批卡",
    );
    respond_access(&id, &card, "deny").unwrap();
    wait_until_idle(&id, Duration::from_secs(8)).unwrap();
    let rule_notices = notices(&snapshot_of(&id)).into_iter().filter(|code| *code == "rule_allowed").count();
    assert_eq!(rule_notices, 2, "201 与 203 由规则允许");
    close(&id).unwrap();
    worker.join().unwrap();
    permission_rules::set_test_database(&key, None);
}

#[test]
fn requests_without_a_reliable_scope_offer_no_rule() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let prompt = agent.next_line();
        ask_permission(&agent, 301, "call-1", "execute", json!({ "command": "cd src && rm -rf ." }));
        let _ = agent.next_line();
        ask_permission(&agent, 302, "call-2", "other", json!({ "anything": true }));
        let _ = agent.next_line();
        ask_permission(&agent, 303, "call-3", "edit", json!({ "path": "a.txt" }));
        let _ = agent.next_line();
        reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        agent.stay_connected();
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    let id = snapshot.id.clone();
    prompt(&id, "整理").unwrap();
    for (request, expected) in [("301", None), ("302", None), ("303", Some("edit"))] {
        let waiting = wait_pending(&id, request);
        let candidate = permission_of(&waiting, request).rule_candidate;
        assert_eq!(candidate.as_ref().map(|candidate| candidate.label.as_str()), expected, "{request}");
        if expected.is_none() {
            assert!(permission_rule_draft(&id, request).is_err());
        }
        respond_permission(&id, request, Some("reject-once")).unwrap();
    }
    wait_until_idle(&id, Duration::from_secs(8)).unwrap();
    close(&id).unwrap();
    worker.join().unwrap();
}

#[test]
fn endpoint_conversation_without_project_key_offers_no_rule() {
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let prompt = agent.next_line();
        ask_permission(&agent, 401, "call-1", "execute", json!({ "command": "cargo test --all" }));
        let _ = agent.next_line();
        ask_permission(&agent, 402, "call-2", "edit", json!({ "path": "src/main.rs" }));
        let _ = agent.next_line();
        reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        agent.stay_connected();
    });
    let mut start = endpoint_spec();
    start.project_id = None;
    start.directory = PathBuf::new();
    start.endpoint = Some(transport::EndpointPlan {
        id: "ep-rule-test".into(),
        name: "Test Endpoint".into(),
        kind: EndpointKind::Http,
        url: "https://agent.example.com/acp".into(),
        host: "agent.example.com".into(),
        scheme: "https",
        secure: true,
        loopback: false,
        auth: EndpointAuthMode::None,
        credential_reference: None,
        http2_prior_knowledge: false,
    });
    let snapshot = open(start, io).unwrap();
    let id = snapshot.id.clone();
    prompt(&id, "跑测试").unwrap();
    for request in ["401", "402"] {
        let waiting = wait_pending(&id, request);
        assert!(
            permission_of(&waiting, request).rule_candidate.is_none(),
            "无 project_key 的端点会话不得提供始终允许候选 ({request})"
        );
        assert!(permission_rule_draft(&id, request).is_err());
        respond_permission(&id, request, Some("reject-once")).unwrap();
    }
    wait_until_idle(&id, Duration::from_secs(8)).unwrap();
    close(&id).unwrap();
    worker.join().unwrap();
}

#[test]
fn remote_review_session_reports_current_mode_after_auto_approve_toggle() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let end = agent.next_line();
        assert_eq!(end["method"], "_cliora/end");
        reply(&agent, &end, json!({}));
        agent.stay_connected();
    });
    let mut start = client_yolo_spec(directory.path());
    start.ssh_owner = Some((uuid::Uuid::new_v4(), false));
    let id = open(start, io).unwrap().id;
    assert_eq!(remote_review_session(&id).unwrap().mode, LaunchMode::Normal);
    assert_eq!(set_auto_approve(&id, true).unwrap(), LaunchMode::Yolo);
    assert_eq!(remote_review_session(&id).unwrap().mode, LaunchMode::Yolo);
    assert_eq!(set_auto_approve(&id, false).unwrap(), LaunchMode::Normal);
    assert_eq!(remote_review_session(&id).unwrap().mode, LaunchMode::Normal);
    close(&id).unwrap();
    worker.join().unwrap();
}

// ---------------------------------------------------------------- stop recovery (ADR-12)

#[test]
fn stopping_repeat_cancel_resends_cancel_and_force_stop_recovers_turn_cards_and_pauses_queue() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let (late_tx, late_rx) = channel();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);

        // Turn 1: cancel -> stopping -> repeat cancel -> force_stop (normal queue paused).
        let first_prompt = agent.next_line();
        assert_eq!(first_prompt["method"], "session/prompt");

        // Open a permission card during the stuck turn.
        ask_permission(&agent, 901, "call-stuck-1", "read", json!({ "path": "README.md" }));
        // First cancel withdraws the card and sends session/cancel; agent ignores it.
        let withdraw1 = agent.next_line();
        assert_eq!(withdraw1["id"], 901);
        assert_eq!(withdraw1["result"]["outcome"]["outcome"], "cancelled");
        let cancel1 = agent.next_line();
        assert_eq!(cancel1["method"], "session/cancel");

        // Second cancel while already stopping resends session/cancel.
        let cancel2 = agent.next_line();
        assert_eq!(cancel2["method"], "session/cancel");

        // Wait until the test verifies force_stop settled, then send a late reply
        // to the abandoned first prompt; it must be ignored.
        late_rx.recv_timeout(Duration::from_secs(8)).unwrap();
        reply(&agent, &first_prompt, json!({ "stopReason": "end_turn" }));

        // Turn 2: stop while a permission card is pending must withdraw
        // the card and settle the stuck turn.
        let second_prompt = agent.next_line();
        assert_eq!(second_prompt["method"], "session/prompt");
        ask_permission(&agent, 902, "call-stuck-2", "read", json!({ "path": "Cargo.toml" }));
        let withdraw2 = agent.next_line();
        assert_eq!(withdraw2["id"], 902);
        assert_eq!(withdraw2["result"]["outcome"]["outcome"], "cancelled");
        let cancel4 = agent.next_line();
        assert_eq!(cancel4["method"], "session/cancel");

        // Turn 3: fresh prompt after force_stop completes normally.
        let third_prompt = agent.next_line();
        assert_eq!(third_prompt["method"], "session/prompt");
        reply(&agent, &third_prompt, json!({ "stopReason": "end_turn" }));
        agent.stay_connected();
    });
    let id = open(spec(directory.path()), io).unwrap().id;
    prompt(&id, "卡住的轮次").unwrap();
    wait_pending(&id, "901");

    // 1) First cancel enters stopping and sets stopping_since.
    cancel(&id).unwrap();
    let after_first_cancel = wait_for(
        || {
            let snap = snapshot_of(&id);
            (snap.state == "stopping" && snap.pending.is_empty()).then_some(snap)
        },
        "进入 stopping 并撤回卡片",
    );
    let since1 = after_first_cancel.stopping_since.expect("stopping_since must be set");

    // Queue a normal prompt while stopping: force_stop must pause (not send) it.
    queue(
        &id,
        queue::QueueOp::Add {
            text: "普通排队消息".into(),
            attachments: vec![],
            labels: vec![],
            immediate: false,
        },
    )
    .unwrap();

    // 2) Repeat cancel in stopping resends session/cancel and preserves stopping_since.
    std::thread::sleep(Duration::from_millis(20));
    cancel(&id).unwrap();
    let after_second_cancel = snapshot_of(&id);
    assert_eq!(after_second_cancel.state, "stopping");
    assert_eq!(after_second_cancel.stopping_since, Some(since1), "重复 cancel 不重置宽限起点");

    // 3) Force-stop writes force_stopped notice, settles the turn as cancelled,
    // restores ready, and pauses the normal queue.
    let target = snapshot_of(&id).foreground.action_turn_id.unwrap();
    assert!(force_stop(&id, Some("stale")).is_err());
    let held = lookup(&id).unwrap();
    let blocked_writer = guard(&held.writer);
    let (done_tx, done_rx) = channel();
    let stopped_id = id.clone();
    let stopper = std::thread::spawn(move || {
        done_tx.send(force_stop(&stopped_id, Some(&target))).unwrap();
    });
    done_rx.recv_timeout(Duration::from_secs(3)).expect("force stop must not wait for stdin").unwrap();
    drop(blocked_writer);
    stopper.join().unwrap();
    let settled = wait_for(
        || {
            let snap = snapshot_of(&id);
            (snap.state == "ready" && snap.queue.paused).then_some(snap)
        },
        "force_stop 恢复 ready 并暂停普通队列",
    );
    assert!(settled.pending.is_empty(), "force_stop 撤回全部未决卡片");
    assert_eq!(settled.stopping_since, None, "离开 stopping 清空 stopping_since");
    assert_eq!(settled.last_turn_reason, "cancelled");
    assert!(notices(&settled).contains(&"force_stopped"), "写入 force_stopped 提示: {:?}", notices(&settled));
    assert_eq!(turn_ends(&settled), vec!["cancelled"]);
    assert_eq!(settled.queue.items.len(), 1, "普通队列项保留不丢失");
    assert!(settled.queue.paused);

    // 4) Idempotent when called while idle: no error, no duplicate force_stopped notice.
    let notice_count = notices(&settled).iter().filter(|code| **code == "force_stopped").count();
    force_stop(&id, None).unwrap();
    let after_idle_force = snapshot_of(&id);
    assert_eq!(after_idle_force.state, "ready");
    assert_eq!(
        notices(&after_idle_force).iter().filter(|code| **code == "force_stopped").count(),
        notice_count,
        "空闲态幂等调用不重复写提示"
    );

    // 5) Late reply to the dropped prompt is ignored.
    late_tx.send(()).unwrap();
    std::thread::sleep(Duration::from_millis(50));
    assert_eq!(snapshot_of(&id).state, "ready");
    assert_eq!(snapshot_of(&id).last_turn_reason, "cancelled");

    // 6) Stopping a waiting_permission turn withdraws its pending card.
    prompt(&id, "带未决卡片的卡住轮次").unwrap();
    wait_pending(&id, "902");
    assert!(force_stop(&id, None).is_err(), "legacy clients cannot stop a fresh turn");
    assert!(!snapshot_of(&id).pending.is_empty());
    cancel(&id).unwrap();
    force_stop(&id, None).unwrap();
    let after_card_force = wait_for(
        || {
            let snap = snapshot_of(&id);
            (snap.state == "ready" && snap.pending.is_empty()).then_some(snap)
        },
        "force_stop 撤回未决授权卡并恢复 ready",
    );
    assert_eq!(after_card_force.last_turn_reason, "cancelled");

    // 7) Fresh prompt completes normally after force_stop recovery.
    prompt(&id, "恢复后的新轮次").unwrap();
    wait_until_idle(&id, Duration::from_secs(8)).unwrap();
    assert_eq!(snapshot_of(&id).last_turn_reason, "end_turn");

    close(&id).unwrap();
    worker.join().unwrap();
}

#[test]
fn force_stop_drives_immediate_queued_prompt_and_notifies_remote_ssh_owner() {
    // Part A: local session with an immediate queued item dispatches it right after force_stop.
    {
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let (second_tx, second_rx) = channel();
        let worker = std::thread::spawn(move || {
            agent.handshake(false);
            let stuck = agent.next_line();
            assert_eq!(stuck["method"], "session/prompt");
            let cancel1 = agent.next_line();
            assert_eq!(cancel1["method"], "session/cancel");

            // Immediate queued prompt arrives automatically after force_stop settles the stuck turn.
            let next = agent.next_line();
            assert_eq!(next["method"], "session/prompt");
            let _ = second_tx.send(next.clone());
            reply(&agent, &next, json!({ "stopReason": "end_turn" }));
            agent.stay_connected();
        });
        let id = open(spec(directory.path()), io).unwrap().id;
        prompt(&id, "卡住的第一轮").unwrap();
        wait_for(|| (snapshot_of(&id).state == "running").then_some(()), "进入 running");
        queue(
            &id,
            queue::QueueOp::Add {
                text: "立即插队消息".into(),
                attachments: vec![],
                labels: vec![],
                immediate: true,
            },
        )
        .unwrap();
        cancel(&id).unwrap();
        wait_for(|| (snapshot_of(&id).state == "stopping").then_some(()), "进入 stopping");
        force_stop(&id, None).unwrap();

        let dispatched = second_rx.recv_timeout(Duration::from_secs(8)).unwrap();
        assert_eq!(dispatched["params"]["prompt"][0]["text"], "立即插队消息");
        wait_for(
            || {
                let snap = snapshot_of(&id);
                (snap.state == "ready" && snap.last_turn_reason == "end_turn" && snap.queue.items.is_empty()).then_some(())
            },
            "插队项自动发送并正常完成",
        );
        close(&id).unwrap();
        worker.join().unwrap();
    }

    // Part B: SSH-owned session forwards `_cliora/force_stop` to the remote kernel.
    {
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let (remote_force_tx, remote_force_rx) = channel();
        let worker = std::thread::spawn(move || {
            agent.handshake(false);
            let stuck = agent.next_line();
            assert_eq!(stuck["method"], "session/prompt");
            let cancel1 = agent.next_line();
            assert_eq!(cancel1["method"], "session/cancel");
            let remote_force = agent.next_line();
            assert_eq!(remote_force["method"], "_cliora/force_stop");
            let _ = remote_force_tx.send(());
            reply(&agent, &remote_force, json!({}));
            let end = agent.next_line();
            assert_eq!(end["method"], "_cliora/end");
            reply(&agent, &end, json!({}));
            agent.stay_connected();
        });
        let mut start = spec(directory.path());
        start.ssh_owner = Some((uuid::Uuid::new_v4(), false));
        let id = open(start, io).unwrap().id;
        prompt(&id, "远端卡住的轮次").unwrap();
        wait_for(|| (snapshot_of(&id).state == "running").then_some(()), "远端进入 running");
        cancel(&id).unwrap();
        wait_for(|| (snapshot_of(&id).state == "stopping").then_some(()), "远端进入 stopping");
        force_stop(&id, None).unwrap();
        remote_force_rx.recv_timeout(Duration::from_secs(8)).unwrap();
        let snap = snapshot_of(&id);
        assert_eq!(snap.state, "ready");
        assert_eq!(snap.stopping_since, None);
        assert!(notices(&snap).contains(&"force_stopped"));
        close(&id).unwrap();
        worker.join().unwrap();
    }
}

#[test]
fn force_stop_does_not_double_settle_when_agent_replies_during_cancel_io() {
    // Part A (v1): agent replies immediately with end_turn after settlement.
    {
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let (late_tx, late_rx) = channel();
        let worker = std::thread::spawn(move || {
            agent.handshake(false);
            let stuck = agent.next_line();
            assert_eq!(stuck["method"], "session/prompt");
            ask_permission(&agent, 910, "call-race-1", "read", json!({ "path": "README.md" }));
            let withdraw = agent.next_line();
            assert_eq!(withdraw["id"], 910);
            assert_eq!(withdraw["result"]["outcome"]["outcome"], "cancelled");
            late_rx.recv_timeout(Duration::from_secs(8)).unwrap();
            reply(&agent, &stuck, json!({ "stopReason": "end_turn" }));
            let cancel = agent.next_line();
            assert_eq!(cancel["method"], "session/cancel");
            agent.stay_connected();
        });
        let id = open(spec(directory.path()), io).unwrap().id;
        prompt(&id, "竞态停止 v1").unwrap();
        wait_pending(&id, "910");
        queue(
            &id,
            queue::QueueOp::Add {
                text: "不应被 end_turn 抢发的普通排队".into(),
                attachments: vec![],
                labels: vec![],
                immediate: false,
            },
        )
        .unwrap();

        cancel(&id).unwrap();
        force_stop(&id, None).unwrap();
        late_tx.send(()).unwrap();
        let settled = wait_for(
            || {
                let snap = snapshot_of(&id);
                (snap.state == "ready" && snap.queue.paused).then_some(snap)
            },
            "v1 竞态 force_stop 单次结算并暂停队列",
        );
        std::thread::sleep(Duration::from_millis(60));
        let final_snap = snapshot_of(&id);
        assert_eq!(turn_ends(&final_snap), vec!["cancelled"], "不得重复生成 TurnEnd 或被 end_turn 覆盖");
        assert_eq!(final_snap.last_turn_reason, "cancelled");
        assert_eq!(
            notices(&final_snap).iter().filter(|code| **code == "force_stopped").count(),
            1,
            "只写入一次 force_stopped 提示"
        );
        assert_eq!(final_snap.queue.items.len(), 1);
        assert!(final_snap.queue.paused);
        assert_eq!(settled.id, final_snap.id);
        close(&id).unwrap();
        worker.join().unwrap();
    }

    // Part B (v2): agent emits terminal state_update(idle, end_turn) after force_stop; must not double-settle or corrupt the
    // immediate queued turn that follows.
    {
        let directory = temp_dir();
        let (io, mut agent) = pair();
        let (next_tx, next_rx) = channel();
        let (late_tx, late_rx) = channel();
        let worker = std::thread::spawn(move || {
            initialize(
                &mut agent,
                json!({ "protocolVersion": 2, "capabilities": {} }),
            );
            create(&mut agent, "v2-session-1");
            let stuck = agent.next_line();
            assert_eq!(stuck["method"], "session/prompt");
            reply(&agent, &stuck, json!({ "messageId": "srv-1" }));
            agent.send(json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "v2-session-1",
                    "update": { "sessionUpdate": "state_update", "state": "running" },
                }
            }));
            let cancel = agent.next_line();
            assert_eq!(cancel["method"], "session/cancel");
            late_rx.recv_timeout(Duration::from_secs(8)).unwrap();
            agent.send(json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "v2-session-1",
                    "update": { "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" },
                }
            }));
            // Immediate queued prompt must still be dispatched cleanly once.
            let next = agent.next_line();
            assert_eq!(next["method"], "session/prompt");
            let _ = next_tx.send(next.clone());
            reply(&agent, &next, json!({ "messageId": "srv-2" }));
            agent.send(json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "v2-session-1",
                    "update": { "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" },
                }
            }));
            agent.stay_connected();
        });
        let mut start = spec(directory.path());
        start.protocol = ProtocolPreference::Auto;
        let id = open(start, io).unwrap().id;
        prompt(&id, "竞态停止 v2").unwrap();
        wait_for(
            || {
                let snap = snapshot_of(&id);
                (snap.state == "running" && snap.foreground.state == "running").then_some(())
            },
            "v2 进入 running",
        );
        queue(
            &id,
            queue::QueueOp::Add {
                text: "v2 立即续发".into(),
                attachments: vec![],
                labels: vec![],
                immediate: true,
            },
        )
        .unwrap();

        cancel(&id).unwrap();
        force_stop(&id, None).unwrap();
        late_tx.send(()).unwrap();
        let dispatched = next_rx.recv_timeout(Duration::from_secs(8)).unwrap();
        assert_eq!(dispatched["params"]["prompt"][0]["text"], "v2 立即续发");
        wait_for(
            || {
                let snap = snapshot_of(&id);
                (snap.state == "ready" && snap.last_turn_reason == "end_turn" && snap.queue.items.is_empty()).then_some(())
            },
            "v2 后续插队轮次正常完成",
        );
        let final_snap = snapshot_of(&id);
        assert_eq!(turn_ends(&final_snap), vec!["cancelled", "end_turn"]);
        assert_eq!(
            notices(&final_snap).iter().filter(|code| **code == "force_stopped").count(),
            1
        );
        close(&id).unwrap();
        worker.join().unwrap();
    }
}

// ---------------------------------------------------------------- fork & auxiliary session release (R8)

#[test]
fn fork_releases_auxiliary_session_while_parent_stays_live_so_process_two_resumes_under_exclusive_lock() {
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    // Simulate codex-acp's real per-process exclusive writer lock where `session/close`
    // only detaches subscription without immediately releasing the underlying lock.
    // Because Launch forks execute `session/fork` directly in the new child process,
    // the parent never locks the forked session and zero occupancy error can occur.
    let lock_owners: Arc<Mutex<HashMap<String, &'static str>>> = Arc::new(Mutex::new(HashMap::new()));
    let dir1 = temp_dir();
    let (io1, mut agent1) = pair();
    let owners1 = Arc::clone(&lock_owners);
    let worker1 = std::thread::spawn(move || {
        initialize(
            &mut agent1,
            json!({
                "protocolVersion": 1,
                "agentCapabilities": {
                    "loadSession": true,
                    "sessionCapabilities": { "fork": {}, "resume": {}, "close": {} }
                }
            }),
        );
        let new = agent1.next_line();
        assert_eq!(new["method"], "session/new");
        owners1.lock().unwrap().insert("parent-live-1".into(), "process-1");
        reply(&agent1, &new, json!({ "sessionId": "parent-live-1" }));

        // Parent MUST NOT receive session/fork or session/close for forked sessions;
        // the only RPC it sees before exit is its own close.
        let close_parent = agent1.next_line();
        assert_eq!(close_parent["method"], "session/close", "父进程不得调用 session/fork：{close_parent}");
        assert_eq!(close_parent["params"]["sessionId"], "parent-live-1");
        owners1.lock().unwrap().remove("parent-live-1");
        reply(&agent1, &close_parent, json!({}));
        drain(&mut agent1)
    });

    let parent = open(spec(dir1.path()), io1).unwrap();
    assert_eq!(lock_owners.lock().unwrap().get("parent-live-1"), Some(&"process-1"));

    // Process 1 stays ALIVE during fork and while Process 2 forks & replays in-process.
    let envelope = match fork_session_prepare(&parent.id, None, None, None).unwrap() {
        ForkTarget::Launch(env) => env,
        ForkTarget::Endpoint(_) => panic!("expected launch target"),
    };
    assert!(envelope.resume_native_id.is_none());
    let fork_source = envelope.fork_source.clone().expect("expected AcpForkSource");
    assert_eq!(fork_source.source_native_id, "parent-live-1");
    assert_eq!(snapshot_of(&parent.id).state, "ready");

    // Process 2 executes session/fork itself and replays history in the SAME process.
    let dir2 = temp_dir();
    let (io2, mut agent2) = pair();
    let owners2 = Arc::clone(&lock_owners);
    let worker2 = std::thread::spawn(move || {
        initialize(
            &mut agent2,
            json!({
                "protocolVersion": 1,
                "agentCapabilities": {
                    "loadSession": true,
                    "sessionCapabilities": { "fork": {}, "resume": {}, "close": {} }
                }
            }),
        );
        let fork = agent2.next_line();
        assert_eq!(fork["method"], "session/fork");
        assert_eq!(fork["params"]["sessionId"], "parent-live-1");
        // Fork reads parent rollout read-only and grants exclusive ownership to process-2.
        owners2.lock().unwrap().insert("forked-live-1".into(), "process-2");
        reply(&agent2, &fork, json!({ "sessionId": "forked-live-1" }));

        let load = agent2.next_line();
        assert_eq!(load["method"], "session/load");
        let target = load["params"]["sessionId"].as_str().unwrap().to_owned();
        assert_eq!(target, "forked-live-1");
        // Same process owns the lock -> zero cross-client conflict!
        assert_eq!(owners2.lock().unwrap().get(&target), Some(&"process-2"));
        agent2.send(json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "forked-live-1",
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "messageId": "replayed-1",
                    "content": { "type": "text", "text": "同进程回放历史" }
                }
            }
        }));
        reply(&agent2, &load, json!({}));

        let close_req = agent2.next_line();
        assert_eq!(close_req["method"], "session/close");
        assert_eq!(close_req["params"]["sessionId"], target);
        owners2.lock().unwrap().remove(&target);
        reply(&agent2, &close_req, json!({}));
    });
    let child = open_fork(spec(dir2.path()), fork_source.clone(), io2)
        .expect("子进程直接执行 session/fork 并同进程回放不应撞锁");
    assert_eq!(child.resume, "loaded");
    assert_eq!(child.native_session_id.as_deref(), Some("forked-live-1"));
    assert!(messages(&child).iter().any(|m| m.text.contains("同进程回放历史")));
    close(&child.id).unwrap();
    worker2.join().unwrap();

    // Process 3 (non-fatal replay failure): if the agent refuses in-process replay after
    // session/fork succeeded, the forked session MUST still remain usable.
    let dir_noreplay = temp_dir();
    let (io_nr, mut agent_nr) = pair();
    let worker_nr = std::thread::spawn(move || {
        initialize(
            &mut agent_nr,
            json!({
                "protocolVersion": 1,
                "agentCapabilities": {
                    "loadSession": true,
                    "sessionCapabilities": { "fork": {}, "close": {} }
                }
            }),
        );
        let fork = agent_nr.next_line();
        assert_eq!(fork["method"], "session/fork");
        reply(&agent_nr, &fork, json!({ "sessionId": "forked-noreplay-1" }));
        let load = agent_nr.next_line();
        assert_eq!(load["method"], "session/load");
        refuse(&agent_nr, &load, -32601, "already loaded in this connection");
        let close_req = agent_nr.next_line();
        assert_eq!(close_req["method"], "session/close");
        assert_eq!(close_req["params"]["sessionId"], "forked-noreplay-1");
        reply(&agent_nr, &close_req, json!({}));
    });
    let child_nr = open_fork(spec(dir_noreplay.path()), fork_source, io_nr)
        .expect("同进程回放被拒不应导致分叉启动失败");
    assert_eq!(child_nr.native_session_id.as_deref(), Some("forked-noreplay-1"));
    assert_eq!(child_nr.state, "ready");
    close(&child_nr.id).unwrap();
    worker_nr.join().unwrap();

    // Real external client holding a lock must still surface the exact occupancy error on plain resume.
    lock_owners.lock().unwrap().insert("external-occupied-1".into(), "external-client");
    let dir3 = temp_dir();
    let (io3, mut agent3) = pair();
    let owners3 = Arc::clone(&lock_owners);
    let worker3 = std::thread::spawn(move || {
        initialize(
            &mut agent3,
            json!({
                "protocolVersion": 1,
                "agentCapabilities": {
                    "loadSession": true,
                    "sessionCapabilities": { "resume": {}, "close": {} }
                }
            }),
        );
        let load = agent3.next_line();
        assert_eq!(load["method"], "session/load");
        let target = load["params"]["sessionId"].as_str().unwrap().to_owned();
        assert_eq!(owners3.lock().unwrap().get(&target), Some(&"external-client"));
        refuse(&agent3, &load, -32602, "Invalid request: This Codex session is in use by another Codex client");
        drain(&mut agent3);
    });
    let mut start3 = spec(dir3.path());
    start3.resume_native_id = Some("external-occupied-1".into());
    let occupied_err = open(start3, io3).expect_err("真实外部占锁必须返回占用错误");
    assert!(
        occupied_err.contains("原会话正被另一个客户端占用。请在该客户端关闭会话，然后重试恢复。原记录与环境已保留。"),
        "{occupied_err}"
    );
    worker3.join().unwrap();

    close(&parent.id).unwrap();
    let rest = worker1.join().unwrap();
    assert!(rest.is_empty(), "父会话关闭后不应残留未消费帧：{rest:?}");
}

#[test]
fn fork_of_another_history_entry_never_leaks_current_session_cursor() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        let init = agent.next_line();
        assert_eq!(init["method"], "initialize");
        reply(
            &agent,
            &init,
            json!({
                "protocolVersion": 2,
                "info": { "name": "cursor-forker", "version": "1.0.0" },
                "capabilities": { "session": { "fork": {}, "resume": {} } }
            }),
        );
        create(&mut agent, "parent-cur-1");
        let prompt_req = agent.next_line();
        assert_eq!(prompt_req["method"], "session/prompt");
        agent.send(json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "parent-cur-1",
                "update": { "sessionUpdate": "user_message", "messageId": "u-1", "content": [{ "type": "text", "text": "第一轮" }] }
            }
        }));
        agent.send(json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "parent-cur-1",
                "update": { "sessionUpdate": "cursor_update", "cursorId": "cursor:parent-u1", "anchor": { "type": "user_message", "messageId": "u-1" } }
            }
        }));
        reply(&agent, &prompt_req, json!({ "messageId": "u-1" }));
        agent.send(json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "parent-cur-1",
                "update": { "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }
            }
        }));
        let prompt_req_2 = agent.next_line();
        assert_eq!(prompt_req_2["method"], "session/prompt");
        agent.send(json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "parent-cur-1",
                "update": { "sessionUpdate": "user_message", "messageId": "u-2", "content": [{ "type": "text", "text": "第二轮" }] }
            }
        }));
        agent.send(json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "parent-cur-1",
                "update": { "sessionUpdate": "cursor_update", "cursorId": "cursor:parent-latest", "anchor": { "type": "user_message", "messageId": "u-2" } }
            }
        }));
        reply(&agent, &prompt_req_2, json!({ "messageId": "u-2" }));
        agent.send(json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "parent-cur-1",
                "update": { "sessionUpdate": "state_update", "state": "idle", "stopReason": "end_turn" }
            }
        }));

        // Parent stays untouched until close; Launch forks carry AcpForkSource to child processes.
        let close_parent = agent.next_line();
        assert_eq!(close_parent["method"], "session/close");
        assert_eq!(close_parent["params"]["sessionId"], "parent-cur-1");
        reply(&agent, &close_parent, json!({}));
    });

    let mut start = spec(directory.path());
    start.protocol = ProtocolPreference::Auto;
    let snap = open(start, io).unwrap();
    prompt(&snap.id, "第一轮").unwrap();
    wait_until_idle(&snap.id, Duration::from_secs(8)).unwrap();
    prompt(&snap.id, "第二轮").unwrap();
    wait_until_idle(&snap.id, Duration::from_secs(8)).unwrap();

    let extract_fork = |target: ForkTarget| match target {
        ForkTarget::Launch(env) => env.fork_source.expect("expected AcpForkSource"),
        ForkTarget::Endpoint(_) => panic!("expected launch fork"),
    };
    // 1) Cross-entry fork (no message_id): cursor MUST be omitted.
    let f1 = extract_fork(fork_session_prepare(&snap.id, Some("other-history-9"), None, None).unwrap());
    assert_eq!(f1.source_native_id, "other-history-9");
    assert!(f1.cursor.is_none(), "跨条目分叉不得携带父会话 last_cursor：{f1:?}");

    // 2) Cross-entry fork (even with message_id matching current timeline): cursor MUST still be omitted.
    let f2 = extract_fork(fork_session_prepare(&snap.id, Some("other-history-9"), Some("u-1"), None).unwrap());
    assert_eq!(f2.source_native_id, "other-history-9");
    assert_eq!(f2.message_id.as_deref(), Some("u-1"));
    assert!(f2.cursor.is_none(), "跨条目分叉不得携带父会话 message_cursor：{f2:?}");

    // 3) Fork current session explicitly (no message_id): MUST pass last_cursor.
    let f3 = extract_fork(fork_session_prepare(&snap.id, Some("parent-cur-1"), None, None).unwrap());
    assert_eq!(f3.source_native_id, "parent-cur-1");
    assert_eq!(f3.cursor.as_deref(), Some("cursor:parent-latest"));

    // 4) Fork current session at message u-1: MUST pass u-1's message_cursor on the child wire.
    let f4 = extract_fork(fork_session_prepare(&snap.id, None, Some("u-1"), None).unwrap());
    assert_eq!(f4.source_native_id, "parent-cur-1");
    assert_eq!(f4.message_id.as_deref(), Some("u-1"));
    assert_eq!(f4.cursor.as_deref(), Some("cursor:parent-u1"));

    // Verify child sends messageId + cursor on v2 session/fork and replays in-process.
    let child_dir = temp_dir();
    let (child_io, mut child_agent) = pair();
    let child_worker = std::thread::spawn(move || {
        let init = child_agent.next_line();
        reply(
            &child_agent,
            &init,
            json!({
                "protocolVersion": 2,
                "info": { "name": "cursor-forker", "version": "1.0.0" },
                "capabilities": { "session": { "fork": {}, "resume": {} } }
            }),
        );
        let fork_req = child_agent.next_line();
        assert_eq!(fork_req["method"], "session/fork");
        assert_eq!(fork_req["params"]["sessionId"], "parent-cur-1");
        assert_eq!(fork_req["params"]["messageId"], "u-1");
        assert_eq!(fork_req["params"]["cursor"], "cursor:parent-u1");
        reply(&child_agent, &fork_req, json!({ "sessionId": "fork-self-b" }));
        let resume_req = child_agent.next_line();
        assert_eq!(resume_req["method"], "session/resume");
        assert_eq!(resume_req["params"]["sessionId"], "fork-self-b");
        assert_eq!(resume_req["params"]["replayFrom"], json!({ "type": "start" }));
        reply(&child_agent, &resume_req, json!({ "sessionId": "fork-self-b" }));
        child_agent.send(json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "fork-self-b",
                "update": { "sessionUpdate": "replay_complete" }
            }
        }));
        child_agent.stay_connected();
    });
    let mut child_start = spec(child_dir.path());
    child_start.protocol = ProtocolPreference::Auto;
    let forked_snap = open_fork(child_start, f4, child_io).unwrap();
    assert_eq!(forked_snap.native_session_id.as_deref(), Some("fork-self-b"));
    close(&forked_snap.id).unwrap();
    child_worker.join().unwrap();

    close(&snap.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn load_subagent_history_releases_child_lock_so_another_process_can_open_it() {
    use std::collections::HashSet;
    use std::sync::{Arc, Mutex};

    let locks: Arc<Mutex<HashSet<String>>> = Arc::new(Mutex::new(HashSet::new()));
    let dir1 = temp_dir();
    let (io1, mut agent1) = pair();
    let locks1 = Arc::clone(&locks);
    let worker1 = std::thread::spawn(move || {
        initialize(
            &mut agent1,
            json!({
                "protocolVersion": 1,
                "agentCapabilities": {
                    "loadSession": true,
                    "sessionCapabilities": { "resume": {}, "close": {} }
                }
            }),
        );
        let new = agent1.next_line();
        assert_eq!(new["method"], "session/new");
        locks1.lock().unwrap().insert("parent-sub-lock".into());
        reply(&agent1, &new, json!({ "sessionId": "parent-sub-lock" }));

        let load_child = agent1.next_line();
        assert_eq!(load_child["method"], "session/load");
        assert_eq!(load_child["params"]["sessionId"], "child-hist-lock");
        assert!(locks1.lock().unwrap().insert("child-hist-lock".into()));
        agent1.send(json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "child-hist-lock",
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "messageId": "cm-1",
                    "content": { "type": "text", "text": "子会话历史内容" }
                }
            }
        }));
        reply(&agent1, &load_child, json!({}));

        // load_subagent_history MUST release child-hist-lock synchronously after reading.
        let close_child = agent1.next_line();
        assert_eq!(close_child["method"], "session/close", "查看子任务历史后必须释放子会话：{close_child}");
        assert_eq!(close_child["params"]["sessionId"], "child-hist-lock");
        locks1.lock().unwrap().remove("child-hist-lock");
        reply(&agent1, &close_child, json!({}));

        let close_parent = agent1.next_line();
        assert_eq!(close_parent["method"], "session/close");
        assert_eq!(close_parent["params"]["sessionId"], "parent-sub-lock");
        locks1.lock().unwrap().remove("parent-sub-lock");
        reply(&agent1, &close_parent, json!({}));
    });

    let parent = open(spec(dir1.path()), io1).unwrap();
    let history = load_subagent_history(&parent.id, "child-hist-lock", Some(0), Some(10)).unwrap();
    assert!(history.error.is_none(), "{history:?}");
    assert_eq!(history.total_items, 1);
    assert!(
        !locks.lock().unwrap().contains("child-hist-lock"),
        "load_subagent_history 返回后子会话锁必须已释放"
    );
    assert!(
        locks.lock().unwrap().contains("parent-sub-lock"),
        "释放子会话绝不能误关父会话"
    );

    // Another process can now open child-hist-lock while parent remains alive.
    let dir2 = temp_dir();
    let (io2, mut agent2) = pair();
    let locks2 = Arc::clone(&locks);
    let worker2 = std::thread::spawn(move || {
        initialize(
            &mut agent2,
            json!({
                "protocolVersion": 1,
                "agentCapabilities": {
                    "loadSession": true,
                    "sessionCapabilities": { "close": {} }
                }
            }),
        );
        let load = agent2.next_line();
        assert_eq!(load["method"], "session/load");
        let target = load["params"]["sessionId"].as_str().unwrap().to_owned();
        if !locks2.lock().unwrap().insert(target.clone()) {
            refuse(&agent2, &load, -32602, "Invalid request: This Codex session is in use by another Codex client");
            return;
        }
        reply(&agent2, &load, json!({}));
        let close_req = agent2.next_line();
        assert_eq!(close_req["method"], "session/close");
        locks2.lock().unwrap().remove(&target);
        reply(&agent2, &close_req, json!({}));
    });
    let mut start2 = spec(dir2.path());
    start2.resume_native_id = Some("child-hist-lock".into());
    let child_open = open(start2, io2).expect("子会话锁释放后，其他进程应能正常打开");
    assert_eq!(child_open.native_session_id.as_deref(), Some("child-hist-lock"));
    close(&child_open.id).unwrap();
    worker2.join().unwrap();

    close(&parent.id).unwrap();
    worker1.join().unwrap();
}

#[test]
fn load_subagent_history_never_resumes_or_closes_live_registered_subagent() {
    let dir = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        let init = agent.next_line();
        reply(
            &agent,
            &init,
            json!({
                "protocolVersion": 2,
                "info": { "name": "codex-acp", "version": "2.12.1" },
                "capabilities": { "session": { "resume": {}, "close": {} } }
            }),
        );
        create(&mut agent, "v2-live-parent");
        let p = agent.next_line();
        assert_eq!(p["method"], "session/prompt");
        reply(&agent, &p, json!({ "messageId": "u-live-1" }));
        agent.send(json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "v2-live-parent",
                "update": {
                    "sessionUpdate": "subagent_update",
                    "sessionId": "v2-live-child",
                    "title": "Running explorer",
                    "state": "running"
                }
            }
        }));
        agent.send(json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "v2-live-child",
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "messageId": "cm-live-1",
                    "content": { "type": "text", "text": "正在排查子任务" }
                }
            }
        }));
        // Must NEVER receive session/resume, session/load, or session/close for v2-live-child.
        let mut frames = Vec::new();
        loop {
            let frame = agent.next_line();
            let is_close = frame["method"] == "session/close";
            if is_close {
                reply(&agent, &frame, json!({}));
            }
            frames.push(frame);
            if is_close {
                break;
            }
        }
        frames
    });

    let mut start = spec(dir.path());
    start.protocol = ProtocolPreference::Auto;
    let snap = open(start, io).unwrap();
    prompt(&snap.id, "启动子任务").unwrap();
    wait_for(
        || {
            snapshot_of(&snap.id)
                .timeline
                .iter()
                .any(|item| matches!(item, AcpTimelineItem::Message(m) if m.subagent.as_deref() == Some("v2-live-child")))
                .then_some(())
        },
        "等待活子任务内联输出",
    );

    let history = load_subagent_history(&snap.id, "v2-live-child", Some(0), Some(10)).unwrap();
    assert!(history.error.is_none(), "{history:?}");
    assert_eq!(history.total_items, 1);
    assert_eq!(history.items.len(), 1);

    close(&snap.id).unwrap();
    let frames = worker.join().unwrap();
    assert!(
        frames.iter().all(|f| f["method"] != "session/resume" && f["method"] != "session/load"),
        "不得对活子会话发 session/resume 或 session/load：{frames:?}"
    );
    assert!(
        frames.iter().all(|f| f["params"]["sessionId"] != "v2-live-child"),
        "不得对活子会话发 session/close 或其他控制帧：{frames:?}"
    );
}
