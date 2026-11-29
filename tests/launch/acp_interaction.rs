//! T3 interaction state machines, exercised with the same in-memory scripted
//! agent as `acp.rs`: one request cancelled without its siblings, the agent's
//! own `$/cancel_request`, per-object stops gated on the object's own
//! capability, login/logout per protocol version, and the url elicitation mode
//! (address policy, display without its query, completion by `elicitationId`).
//! Nothing starts a CLI, calls a model or opens a real browser.
use super::tests::{pair, snapshot_of, spec, temp_dir, tools, wait_for, Agent};
use super::*;
use std::path::Path;
use std::time::Duration;

fn reply(agent: &Agent, frame: &Value, result: Value) {
    agent.send(json!({ "jsonrpc": "2.0", "id": frame["id"], "result": result }));
}

fn error(agent: &Agent, frame: &Value, code: i64, message: &str) {
    agent.send(json!({
        "jsonrpc": "2.0",
        "id": frame["id"],
        "error": { "code": code, "message": message },
    }));
}

/// One authorization request for a tool call of this conversation.
fn ask_permission(agent: &Agent, id: u64, call: &str, extra: Value) {
    let mut params = json!({
        "sessionId": "session-1",
        "toolCall": { "toolCallId": call, "kind": "edit", "status": "pending", "title": format!("工具 {call}") },
        "options": [
            { "optionId": "ok", "kind": "allow_once", "name": "允许一次" },
            { "optionId": "no", "kind": "reject_once", "name": "拒绝" },
        ],
    });
    if let Some(extra) = extra.as_object() {
        for (key, value) in extra {
            params[key] = value.clone();
        }
    }
    agent.send(json!({ "jsonrpc": "2.0", "id": id, "method": "session/request_permission", "params": params }));
}

fn pending(snapshot: &AcpSessionSnapshot, request: &str) -> bool {
    snapshot.pending.iter().any(|item| item == request)
}

/// The request id the panel waits on for one elicitation entry.
fn pending_elicitation(snapshot: &AcpSessionSnapshot, mode: &str) -> Option<AcpElicitation> {
    elicitations(snapshot)
        .into_iter()
        .find(|entry| entry.mode == mode && entry.request_id.as_deref().is_some_and(|id| snapshot.pending.iter().any(|item| item == id)))
}

fn elicitations(snapshot: &AcpSessionSnapshot) -> Vec<AcpElicitation> {
    snapshot
        .timeline
        .iter()
        .filter_map(|item| match item {
            AcpTimelineItem::Elicitation(entry) => Some(entry.clone()),
            _ => None,
        })
        .collect()
}

fn ask_url(agent: &Agent, id: u64, elicitation_id: &str, url: &str) {
    agent.send(json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "elicitation/create",
        "params": {
            "sessionId": "session-1",
            "mode": "url",
            "message": "在浏览器里完成授权",
            "elicitationId": elicitation_id,
            "url": url,
        },
    }));
}

fn ask_form(agent: &Agent, id: u64) {
    agent.send(json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "elicitation/create",
        "params": {
            "sessionId": "session-1",
            "mode": "form",
            "message": "叫什么名字？",
            "requestedSchema": { "type": "object", "properties": { "name": { "type": "string" } } },
        },
    }));
}

fn v2_spec(directory: &Path) -> AcpStart {
    let mut start = spec(directory);
    start.protocol = ProtocolPreference::Auto;
    start
}

/// Answer initialize and session/new with the v2 shapes.
fn v2_handshake(agent: &mut Agent, capabilities: Value) {
    let initialize = agent.next_line();
    assert_eq!(initialize["params"]["protocolVersion"], 2);
    reply(
        agent,
        &initialize,
        json!({
            "protocolVersion": 2,
            "info": { "name": "fixture-v2", "title": "Fixture v2", "version": "2.0.0" },
            "capabilities": capabilities,
        }),
    );
    let created = agent.next_line();
    assert_eq!(created["method"], "session/new");
    reply(agent, &created, json!({ "sessionId": "session-1" }));
}

#[test]
fn an_agent_cancel_settles_one_card_and_leaves_its_siblings_answerable() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let prompt = agent.next_line();
        ask_permission(&agent, 70, "c1", json!({}));
        ask_permission(&agent, 71, "c2", json!({}));
        // A deliberate window so the test can observe both cards before the
        // agent withdraws one of them.
        std::thread::sleep(Duration::from_millis(300));
        // Only the first card is withdrawn by the agent.
        agent.send(json!({ "jsonrpc": "2.0", "method": "$/cancel_request", "params": { "requestId": 70 } }));
        let cancelled = agent.next_line();
        assert_eq!(cancelled, json!({ "jsonrpc": "2.0", "id": 70, "result": { "outcome": { "outcome": "cancelled" } } }));
        // The sibling is still answerable and answers with its own option id.
        let answer = agent.next_line();
        assert_eq!(answer["id"], 71);
        assert_eq!(answer["result"], json!({ "outcome": { "outcome": "selected", "optionId": "ok" } }));
        reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        agent.stay_connected();
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    prompt(&snapshot.id, "改两个文件").unwrap();
    wait_for(|| (pending(&snapshot_of(&snapshot.id), "70") && pending(&snapshot_of(&snapshot.id), "71")).then_some(()), "两张授权卡");
    // The withdrawn card leaves the panel; the sibling stays.
    wait_for(|| (!pending(&snapshot_of(&snapshot.id), "70")).then_some(()), "只撤回 70");
    let current = snapshot_of(&snapshot.id);
    assert!(pending(&current, "71"), "同级卡不受影响：{:?}", current.pending);
    let calls = tools(&current);
    let first = calls.iter().find(|call| call.call_id == "c1").unwrap();
    assert!(first.permission.is_none(), "撤回的卡不再挂在工具上");
    let second = calls.iter().find(|call| call.call_id == "c2").unwrap();
    assert!(second.permission.is_some(), "另一张卡仍然可答");
    respond_permission(&snapshot.id, "71", Some("ok")).unwrap();
    // A repeated answer is refused, and no second terminal frame is written.
    assert!(respond_permission(&snapshot.id, "71", Some("ok")).is_err());
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_pending_form_and_a_url_request_are_cancelled_independently() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let prompt = agent.next_line();
        ask_form(&agent, 80);
        ask_url(&agent, 81, "auth-1", "https://auth.example.test/callback?state=abc");
        // A deliberate window so the test can observe both cards before the
        // agent withdraws one of them.
        std::thread::sleep(Duration::from_millis(300));
        agent.send(json!({ "jsonrpc": "2.0", "method": "$/cancel_request", "params": { "requestId": 80 } }));
        let cancelled = agent.next_line();
        assert_eq!(cancelled, json!({ "jsonrpc": "2.0", "id": 80, "result": { "action": "cancel" } }));
        // The url request is answered by the user, and its acceptance reaches
        // the agent exactly once.
        let accepted = agent.next_line();
        assert_eq!(accepted, json!({ "jsonrpc": "2.0", "id": 81, "result": { "action": "accept" } }));
        reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        agent.stay_connected();
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    prompt(&snapshot.id, "问点事").unwrap();
    wait_for(
        || {
            let current = snapshot_of(&snapshot.id);
            (pending_elicitation(&current, "form").is_some() && pending_elicitation(&current, "url").is_some()).then_some(())
        },
        "表单与链接提问",
    );
    wait_for(
        || {
            let current = snapshot_of(&snapshot.id);
            elicitations(&current)
                .iter()
                .any(|entry| entry.mode == "form" && entry.decision == "cancelled")
                .then_some(())
        },
        "只撤回表单",
    );
    let current = snapshot_of(&snapshot.id);
    let url = pending_elicitation(&current, "url").expect("链接提问仍待答");
    assert!(url.request_id.is_some());
    let entries = elicitations(&current);
    let form = entries.iter().find(|entry| entry.mode == "form").unwrap();
    assert_eq!(form.decision, "cancelled");
    let request_id = url.request_id.clone().unwrap();
    respond_url_elicitation(&snapshot.id, &request_id, "accept").unwrap();
    // A second answer is refused: one request has one terminal answer.
    assert!(respond_url_elicitation(&snapshot.id, &request_id, "decline").is_err());
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_url_request_is_shown_without_its_query_and_completes_by_its_own_id() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let prompt = agent.next_line();
        ask_url(&agent, 90, "auth-a", "https://auth.example.test/callback?code=secret-token&state=1");
        ask_url(&agent, 91, "auth-b", "http://127.0.0.1:4319/finish");
        let first = agent.next_line();
        assert_eq!(first["result"], json!({ "action": "accept" }), "{first}");
        let second = agent.next_line();
        assert_eq!(second["result"], json!({ "action": "decline" }), "{second}");
        // The completion names its own id; the other request is untouched, and
        // repeating it changes nothing.
        agent.send(json!({
            "jsonrpc": "2.0",
            "method": "elicitation/complete",
            "params": { "sessionId": "session-1", "elicitationId": "auth-a" },
        }));
        agent.send(json!({
            "jsonrpc": "2.0",
            "method": "elicitation/complete",
            "params": { "sessionId": "session-1", "elicitationId": "auth-a" },
        }));
        agent.send(json!({
            "jsonrpc": "2.0",
            "method": "elicitation/complete",
            "params": { "sessionId": "session-1", "elicitationId": "never-asked" },
        }));
        reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        agent.stay_connected();
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    prompt(&snapshot.id, "登录一下").unwrap();
    let shown = wait_for(
        || {
            let entries = elicitations(&snapshot_of(&snapshot.id));
            entries.iter().find(|entry| entry.elicitation_id.as_deref() == Some("auth-a")).cloned()
        },
        "链接提问卡",
    );
    assert_eq!(shown.mode, "url");
    assert_eq!(shown.site.as_deref(), Some("auth.example.test"));
    let url = shown.url.clone().unwrap();
    assert!(url.starts_with("https://auth.example.test/callback"), "{url}");
    assert!(!url.contains('?') && !url.contains("secret-token"), "回调里的敏感参数不进入时间线：{url}");
    assert_eq!(shown.decision, "pending");
    let first_request = shown.request_id.clone().expect("待答的请求 id");
    respond_url_elicitation(&snapshot.id, &first_request, "accept").unwrap();
    let accepted = wait_for(
        || {
            let entries = elicitations(&snapshot_of(&snapshot.id));
            entries.iter().find(|entry| entry.elicitation_id.as_deref() == Some("auth-a")).cloned()
        },
        "已接受",
    );
    // No desktop window exists in the test process: opening failed, which is a
    // state of its own and not "waiting for the agent".
    assert!(matches!(accepted.decision, "accepted" | "open_failed"), "{}", accepted.decision);
    if accepted.decision == "open_failed" {
        assert!(accepted.detail.is_some(), "打开失败要留下原因");
    }
    let second = wait_for(
        || {
            let entries = elicitations(&snapshot_of(&snapshot.id));
            entries.iter().find(|entry| entry.elicitation_id.as_deref() == Some("auth-b")).cloned()
        },
        "第二个链接提问",
    );
    assert_eq!(second.decision, "pending");
    let second_request = second.request_id.clone().expect("第二个待答的请求 id");
    respond_url_elicitation(&snapshot.id, &second_request, "decline").unwrap();
    let completed = wait_for(
        || {
            let entries = elicitations(&snapshot_of(&snapshot.id));
            entries
                .iter()
                .find(|entry| entry.elicitation_id.as_deref() == Some("auth-a"))
                .filter(|entry| entry.decision == "completed")
                .cloned()
        },
        "完成状态",
    );
    assert_eq!(completed.request_id, None);
    let current = snapshot_of(&snapshot.id);
    let other = elicitations(&current)
        .into_iter()
        .find(|entry| entry.elicitation_id.as_deref() == Some("auth-b"))
        .unwrap();
    assert_eq!(other.decision, "declined", "完成回调不串到另一个 elicitationId");
    assert!(current.diagnostics.iter().any(|line| line.contains("重复") || line.contains("未知")), "{:?}", current.diagnostics);
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn unsafe_or_credential_bearing_urls_never_become_a_card() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let prompt = agent.next_line();
        for (id, url) in [
            (100, "javascript:alert(1)"),
            (101, "file:///etc/passwd"),
            (102, "http://auth.example.test/callback"),
            (103, "https://user:secret@auth.example.test/callback"),
            (104, "https://auth.example.test/callback?redirect=http://evil.example.test/"),
        ] {
            ask_url(&agent, id, &format!("bad-{id}"), url);
            let answer = agent.next_line();
            assert_eq!(answer["id"], id);
            assert_eq!(answer["error"]["code"], -32602, "{url}: {answer}");
        }
        reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        agent.stay_connected();
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    prompt(&snapshot.id, "打开一堆链接").unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let current = snapshot_of(&snapshot.id);
    assert!(elicitations(&current).is_empty(), "被拒绝的地址不生成卡片：{:?}", current.pending);
    assert!(current.pending.is_empty());
    assert!(current.diagnostics.iter().any(|line| line.contains("地址被拒绝")), "{:?}", current.diagnostics);
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

/// An agent that declares no login method refuses both a protocol login and a
/// sign-out, and says so instead of pretending the call failed for unknown
/// reasons.
#[test]
fn a_login_and_logout_are_refused_when_the_agent_declared_no_method() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        let initialize = agent.next_line();
        reply(
            &agent,
            &initialize,
            json!({ "protocolVersion": 1, "agentCapabilities": {}, "authMethods": [] }),
        );
        let created = agent.next_line();
        error(&agent, &created, -32000, "authentication required");
        let _ = created;
        agent.stay_connected();
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    wait_for(|| (snapshot_of(&snapshot.id).state == "auth_required").then_some(()), "等待登录");
    let reason = authenticate(&snapshot.id, "login").unwrap_err();
    assert!(reason.contains("未声明任何登录方式"), "{reason}");
    let reason = logout(&snapshot.id, None).unwrap_err();
    assert!(reason.contains("未声明"), "{reason}");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn each_version_sends_its_own_login_and_logout_method() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        let initialize = agent.next_line();
        reply(
            &agent,
            &initialize,
            json!({
                "protocolVersion": 1,
                "agentCapabilities": { "logout": {} },
                "authMethods": [{ "id": "login", "name": "登录", "type": "agent" }],
            }),
        );
        let created = agent.next_line();
        error(&agent, &created, -32000, "authentication required");
        let asked = agent.next_line();
        assert_eq!(asked["method"], "authenticate");
        assert_eq!(asked["params"], json!({ "methodId": "login" }));
        reply(&agent, &asked, json!(null));
        let created = agent.next_line();
        reply(&agent, &created, json!({ "sessionId": "session-1" }));
        let out = agent.next_line();
        assert_eq!(out["method"], "logout");
        assert_eq!(out["params"], json!({ "methodId": "login" }));
        reply(&agent, &out, json!(null));
        agent.stay_connected();
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    wait_for(|| (snapshot_of(&snapshot.id).state == "auth_required").then_some(()), "等待登录");
    authenticate(&snapshot.id, "login").unwrap();
    wait_for(|| (snapshot_of(&snapshot.id).state == "ready").then_some(()), "登录完成");
    logout(&snapshot.id, Some("login")).unwrap();
    let after = snapshot_of(&snapshot.id);
    assert_eq!(after.state, "auth_required", "退出后会话再次等待登录");
    assert!(after.auth_error.as_deref().is_some_and(|reason| reason.contains("已退出")), "{:?}", after.auth_error);
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn v2_sends_auth_login_and_auth_logout_by_name() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        let initialize = agent.next_line();
        reply(
            &agent,
            &initialize,
            json!({
                "protocolVersion": 2,
                "info": { "name": "fixture-v2" },
                "capabilities": {
                    "session": {},
                    "auth": { "methods": [{ "methodId": "login", "name": "登录" }], "logout": {} },
                },
            }),
        );
        let created = agent.next_line();
        error(&agent, &created, -32000, "authentication required");
        let asked = agent.next_line();
        assert_eq!(asked["method"], "auth/login");
        assert_eq!(asked["params"], json!({ "methodId": "login" }));
        reply(&agent, &asked, json!(null));
        let created = agent.next_line();
        reply(&agent, &created, json!({ "sessionId": "session-1" }));
        let out = agent.next_line();
        assert_eq!(out["method"], "auth/logout");
        reply(&agent, &out, json!(null));
        agent.stay_connected();
    });
    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    wait_for(|| (snapshot_of(&snapshot.id).state == "auth_required").then_some(()), "等待登录");
    authenticate(&snapshot.id, "login").unwrap();
    wait_for(|| (snapshot_of(&snapshot.id).state == "ready").then_some(()), "登录完成");
    logout(&snapshot.id, Some("login")).unwrap();
    assert_eq!(snapshot_of(&snapshot.id).state, "auth_required");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn v2_permission_title_description_and_subject_land_on_the_object_it_names() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        v2_handshake(&mut agent, json!({ "session": {} }));
        let prompt = agent.next_line();
        // A tool call the conversation already knows, addressed by subject.
        agent.send(json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": { "sessionId": "session-1", "update": {
                "sessionUpdate": "tool_call", "toolCallId": "call-7", "kind": "edit",
                "status": "pending", "title": "旧标题" } },
        }));
        agent.send(json!({
            "jsonrpc": "2.0",
            "id": 120,
            "method": "session/request_permission",
            "params": {
                "sessionId": "session-1",
                "title": "写入 src/main.rs",
                "description": "会把 3 行改为 5 行",
                "subject": { "kind": "tool_call", "toolCallId": "call-7" },
                "options": [{ "optionId": "ok", "kind": "allow_once", "name": "允许一次" }],
            },
        }));
        let answer = agent.next_line();
        assert_eq!(answer["result"], json!({ "outcome": { "outcome": "selected", "optionId": "ok" } }));
        reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        agent.stay_connected();
    });
    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    prompt(&snapshot.id, "改文件").unwrap();
    let call = wait_for(
        || {
            tools(&snapshot_of(&snapshot.id))
                .into_iter()
                .find(|call| call.call_id == "call-7" && call.permission.is_some())
        },
        "带序号的授权卡",
    );
    assert_eq!(call.title, "写入 src/main.rs", "title 先应用到对应工具");
    let permission = call.permission.unwrap();
    assert_eq!(permission.description.as_deref(), Some("会把 3 行改为 5 行"));
    assert_eq!(permission.subject.as_deref(), Some("call-7"));
    assert_eq!(tools(&snapshot_of(&snapshot.id)).len(), 1, "同一个对象只有一张卡");
    respond_permission(&snapshot.id, "120", Some("ok")).unwrap();
    wait_for(
        || {
            tools(&snapshot_of(&snapshot.id))
                .into_iter()
                .all(|call| call.permission.is_none())
                .then_some(())
        },
        "授权卡关闭",
    );
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_v2_tool_terminal_or_child_stop_needs_the_objects_own_cancel_capability() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        v2_handshake(&mut agent, json!({ "session": {} }));
        let prompt = agent.next_line();
        let update = |update: Value| {
            agent.send(json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": { "sessionId": "session-1", "update": update },
            }));
        };
        // A tool call that publishes cancel, and one that does not.
        update(json!({ "sessionUpdate": "tool_call", "toolCallId": "t-1", "kind": "execute", "status": "in_progress",
            "title": "长命令", "capabilities": ["cancel"] }));
        update(json!({ "sessionUpdate": "tool_call", "toolCallId": "t-2", "kind": "read", "status": "in_progress",
            "title": "读文件" }));
        // An agent-owned terminal that publishes cancel.
        update(json!({ "sessionUpdate": "terminal_update", "terminalId": "term-a", "command": "npm test",
            "capabilities": { "cancel": {} } }));
        // A child session that can be stopped on its own.
        update(json!({ "sessionUpdate": "subagent_update", "sessionId": "child-1", "title": "子代理",
            "capabilities": ["cancel"] }));
        let tool = agent.next_line();
        assert_eq!(tool["method"], "tool_call/cancel");
        assert_eq!(tool["params"], json!({ "sessionId": "session-1", "toolCallId": "t-1" }));
        reply(&agent, &tool, json!({}));
        let terminal = agent.next_line();
        assert_eq!(terminal["method"], "terminal/cancel");
        assert_eq!(terminal["params"], json!({ "sessionId": "session-1", "terminalId": "term-a" }));
        reply(&agent, &terminal, json!({}));
        let child = agent.next_line();
        assert_eq!(child["method"], "session/cancel");
        assert_eq!(child["params"], json!({ "sessionId": "child-1" }));
        reply(&agent, &prompt, json!({ "stopReason": "end_turn" }));
        agent.stay_connected();
    });
    let snapshot = open(v2_spec(directory.path()), io).unwrap();
    prompt(&snapshot.id, "跑起来").unwrap();
    wait_for(
        || {
            let current = snapshot_of(&snapshot.id);
            (tools(&current).len() == 2
                && current.terminals.iter().any(|terminal| terminal.terminal_id == "term-a")
                && current.timeline.iter().any(|item| matches!(item, AcpTimelineItem::Subagent(child) if child.session_id == "child-1")))
            .then_some(())
        },
        "工作项与子会话",
    );
    // An object without the capability cannot be stopped.
    let refused = cancel_work_item(&snapshot.id, "tool", "t-2").unwrap_err();
    assert!(refused.contains("没有声明可以取消"), "{refused}");
    cancel_work_item(&snapshot.id, "tool", "t-1").unwrap();
    cancel_work_item(&snapshot.id, "terminal", "term-a").unwrap();
    cancel_work_item(&snapshot.id, "session", "child-1").unwrap();
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn closing_a_conversation_answers_its_waiting_requests_before_the_close() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        let initialize = agent.next_line();
        reply(
            &agent,
            &initialize,
            json!({
                "protocolVersion": 1,
                "agentCapabilities": { "sessionCapabilities": { "close": {} } },
                "authMethods": [],
            }),
        );
        let created = agent.next_line();
        reply(&agent, &created, json!({ "sessionId": "session-1" }));
        let _prompt = agent.next_line();
        ask_permission(&agent, 95, "c9", json!({}));
        // Closing the tab answers the open card first, then ends the turn and
        // asks the agent to close the session.
        let cancelled = agent.next_line();
        assert_eq!(cancelled, json!({ "jsonrpc": "2.0", "id": 95, "result": { "outcome": { "outcome": "cancelled" } } }));
        let mut methods: Vec<String> = Vec::new();
        loop {
            let frame = agent.next_line();
            if let Some(method) = frame["method"].as_str() {
                methods.push(method.to_owned());
                if method == "session/close" {
                    reply(&agent, &frame, json!({}));
                    break;
                }
            }
        }
        assert!(methods.contains(&"session/cancel".to_string()), "{methods:?}");
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    prompt(&snapshot.id, "改个文件").unwrap();
    wait_for(|| pending(&snapshot_of(&snapshot.id), "95").then_some(()), "待答授权卡");
    // The agent's own frames are the evidence: the card's cancel arrives before
    // the session is closed, and the session is closed only after the turn too.
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_v1_conversation_offers_no_single_item_stop() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        agent.stay_connected();
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    let refused = cancel_work_item(&snapshot.id, "tool", "anything").unwrap_err();
    assert!(refused.contains("该协议版本不提供按工作项取消"), "{refused}");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}
