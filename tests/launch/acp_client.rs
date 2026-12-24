//! The client capabilities an agent calls back into: file reads and writes,
//! terminals, out-of-directory approval, session grants and YOLO. The agent is
//! the same in-memory script as `acp.rs`; files and commands are real, in
//! temporary directories, so nothing here starts a CLI or calls a model.
use super::tests::{events_of, pair, snapshot_of, spec, temp_dir, tools, wait_for, Agent};
use super::terminal::TreeProbe;
use super::*;
use std::path::Path;
use std::sync::mpsc::channel;
use std::time::Duration;

/// Send one client request and read its answer.
fn call(agent: &mut Agent, id: u64, method: &str, params: Value) -> Value {
    agent.send(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }));
    let reply = agent.next_line();
    assert_eq!(reply["id"], id, "{reply}");
    reply
}

fn path_text(path: &Path) -> String {
    path.display().to_string()
}

fn accesses(snapshot: &AcpSessionSnapshot) -> Vec<AcpAccess> {
    snapshot
        .timeline
        .iter()
        .filter_map(|item| match item {
            AcpTimelineItem::Access(access) => Some(access.clone()),
            _ => None,
        })
        .collect()
}

/// The first open approval card: its request id.
fn open_card(id: &str) -> String {
    wait_for(
        || {
            let current = snapshot_of(id);
            accesses(&current)
                .into_iter()
                .find(|access| access.decision == "pending")
                .and_then(|access| access.request_id)
                .filter(|request| current.pending.contains(request))
        },
        "目录外访问的审批卡",
    )
}

fn no_card(id: &str) {
    wait_for(|| snapshot_of(id).pending.is_empty().then_some(()), "审批卡撤下");
}

fn finish_prompt(agent: &Agent, prompt: &Value) {
    agent.send(json!({ "jsonrpc": "2.0", "id": prompt["id"], "result": { "stopReason": "end_turn" } }));
}

#[test]
fn initialize_declares_the_file_and_terminal_capabilities() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let (frames_tx, frames_rx) = channel();
    let worker = std::thread::spawn(move || {
        let initialize = agent.handshake(false);
        let _ = frames_tx.send(initialize);
        agent.stay_connected();
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    let initialize = frames_rx.recv_timeout(Duration::from_secs(8)).unwrap();
    let declared = &initialize["params"]["clientCapabilities"];
    assert_eq!(declared["fs"]["readTextFile"], true);
    assert_eq!(declared["fs"]["writeTextFile"], true);
    assert_eq!(declared["terminal"], true);
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

/// A target-bound row whose fixed scripts the fixture runs on this machine: the
/// production channel-open path is exercised without an SSH server.
fn ssh_target(id: &str) -> crate::remote::RemoteTarget {
    crate::remote::RemoteTarget {
        id: id.into(),
        name: format!("fixture-{id}"),
        host: format!("fixture-{id}.invalid"),
        port: 22,
        user: "fixture".into(),
        auth_method: "key".into(),
        identity_file: None,
        ssh_config: None,
        default_path: None,
        enabled: true,
        created_at: 1,
        updated_at: 1,
    }
}

#[test]
fn a_verified_ssh_channel_serves_the_file_and_terminal_requests_it_published() {
    let fixture = ssh_target("published-services");
    crate::remote::with_fixture_target(&fixture, |home| {
        let root = Path::new(home).join("project");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("notes.txt"), "远端内容\n").unwrap();
        // The same name on this machine, in another directory: a different file
        // that must never be read for the target.
        let decoy_dir = temp_dir();
        let decoy = decoy_dir.path().join("notes.txt");
        std::fs::write(&decoy, "本机内容\n").unwrap();
        let (io, mut agent) = pair();

        let (done_tx, done_rx) = channel();
        let home = home.to_owned();
        let worker = std::thread::spawn(move || {
            let initialize = agent.handshake(false);
            // What initialize declares and what the request gate serves agree.
            assert_eq!(initialize["params"]["clientCapabilities"]["fs"]["readTextFile"], true);
            assert_eq!(initialize["params"]["clientCapabilities"]["terminal"], true);
            // A relative path is resolved *on the target*; a local session
            // refuses one, so this answer can only come from the target.
            let read = call(&mut agent, 20, "fs/read_text_file", json!({ "sessionId": "session-1", "path": "notes.txt" }));
            assert_eq!(read["result"]["content"], "远端内容\n", "{read}");
            let write = call(&mut agent, 21, "fs/write_text_file", json!({ "sessionId": "session-1", "path": "notes.txt", "content": "目标写入" }));
            assert_eq!(write["result"], json!({}), "{write}");
            // A terminal runs through the target's own wrapper: its HOME is the
            // target's, not this machine's.
            let created = call(&mut agent, 22, "terminal/create", json!({
                "sessionId": "session-1",
                "command": "sh",
                "args": ["-c", "printf '%s' \"$HOME\""],
            }));
            let terminal = created["result"]["terminalId"].as_str().expect("终端应当启动").to_owned();
            let exit = call(&mut agent, 23, "terminal/wait_for_exit", json!({ "sessionId": "session-1", "terminalId": terminal }));
            assert_eq!(exit["result"]["exitCode"], 0, "{exit}");
            let output = call(&mut agent, 24, "terminal/output", json!({ "sessionId": "session-1", "terminalId": terminal }));
            assert_eq!(output["result"]["output"], home, "命令必须在目标的封装里运行：{output}");
            let _ = done_tx.send(());
            agent.stay_connected();
        });

        // The same fields the launch plan produces for an SSH project.
        let mut start = spec(&root);
        start.project_id = Some(format!("remote:{}", fixture.id));
        start.remote_target = Some(fixture.clone());
        let snapshot = open(start, io).expect("通道已验证的 SSH 会话应当建立");
        assert_eq!(snapshot.services.kind, "remote");
        assert!(snapshot.services.fs && snapshot.services.terminal && snapshot.services.files);
        assert_eq!(snapshot.services.reason, None);
        done_rx.recv_timeout(Duration::from_secs(30)).expect("目标侧请求必须被应答");
        close(&snapshot.id).unwrap();
        worker.join().unwrap();
        // The target's file changed; the same-named local file did not.
        assert_eq!(std::fs::read_to_string(root.join("notes.txt")).unwrap(), "目标写入");
        assert_eq!(std::fs::read_to_string(&decoy).unwrap(), "本机内容\n");
    });
}

#[test]
fn an_ssh_session_without_a_verified_channel_refuses_its_file_requests() {
    // A target that cannot answer never becomes a channel: nothing is
    // published, and the request is refused with that reason instead of being
    // served on this machine.
    let mut unusable = ssh_target("no-channel");
    unusable.name = String::new();
    let directory = temp_dir();
    let local_file = directory.path().join("notes.txt");
    std::fs::write(&local_file, "本机内容").unwrap();
    let local_text = path_text(&local_file);
    let (io, mut agent) = pair();
    let (error_tx, error_rx) = channel();
    let worker = std::thread::spawn(move || {
        let initialize = agent.handshake(false);
        // No capability is declared, so the agent is never told one exists.
        assert!(initialize["params"]["clientCapabilities"].get("fs").is_none(), "{initialize}");
        let read = call(&mut agent, 30, "fs/read_text_file", json!({ "sessionId": "session-1", "path": local_text }));
        let _ = error_tx.send(read);
        agent.stay_connected();
    });
    let mut start = spec(directory.path());
    start.project_id = Some("remote:no-channel".into());
    start.remote_target = Some(unusable);
    let snapshot = open(start, io).expect("通道失败不应阻止会话建立");
    assert_eq!(snapshot.services.kind, "remote");
    assert!(!snapshot.services.fs && !snapshot.services.terminal && !snapshot.services.files);
    assert_eq!(snapshot.services.reason, Some(super::services::REASON_SSH_UNVERIFIED));
    let read = error_rx.recv_timeout(Duration::from_secs(30)).expect("请求必须被应答");
    assert_eq!(read["error"]["code"], -32601, "{read}");
    assert!(read["error"]["message"].as_str().unwrap().contains("目标侧"), "{read}");
    assert_eq!(std::fs::read_to_string(&local_file).unwrap(), "本机内容", "本机文件不得作为目标答案");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn inside_the_directory_reads_are_served_and_writes_are_recorded_with_a_diff() {
    let directory = temp_dir();
    let file = directory.path().join("notes.txt");
    std::fs::write(&file, "one\ntwo\nthree\n").unwrap();
    let file_text = path_text(&file);
    let (io, mut agent) = pair();
    let (done_tx, done_rx) = channel();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let read = call(&mut agent, 10, "fs/read_text_file", json!({ "sessionId": "session-1", "path": file_text, "line": 2, "limit": 1 }));
        assert_eq!(read["result"]["content"], "two\n", "{read}");
        let write = call(&mut agent, 11, "fs/write_text_file", json!({ "sessionId": "session-1", "path": file_text, "content": "one\nTWO\nthree\n" }));
        assert_eq!(write["result"], json!({}), "{write}");
        // A missing parameter is an error, never a silent success.
        let broken = call(&mut agent, 12, "fs/write_text_file", json!({ "sessionId": "session-1", "path": file_text }));
        assert!(broken["error"]["message"].as_str().unwrap().contains("content"), "{broken}");
        // A relative path is refused.
        let relative = call(&mut agent, 13, "fs/read_text_file", json!({ "sessionId": "session-1", "path": "notes.txt" }));
        assert!(relative.get("error").is_some(), "{relative}");
        // Every request is answered: only now may the session close.
        let _ = done_tx.send(());
        agent.stay_connected();
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    let written = wait_for(
        || {
            accesses(&snapshot_of(&snapshot.id))
                .into_iter()
                .find(|access| access.diff.is_some())
        },
        "写入记录",
    );
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "one\nTWO\nthree\n");
    assert_eq!(written.access_kind, "write");
    assert_eq!(written.decision, "inside");
    let diff = written.diff.unwrap();
    assert_eq!(diff.old_text.as_deref(), Some("one\ntwo\nthree\n"));
    assert_eq!(diff.new_text, "one\nTWO\nthree\n");
    assert!(!diff.truncated && !diff.previous_omitted);
    assert!(diff.path.ends_with("notes.txt"));
    done_rx.recv_timeout(Duration::from_secs(10)).unwrap();
    // The read inside the directory stays quiet; only the write is recorded.
    assert_eq!(accesses(&snapshot_of(&snapshot.id)).len(), 1);
    assert!(snapshot_of(&snapshot.id).pending.is_empty());
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn outside_access_asks_once_per_card_and_session_grants_apply_per_category() {
    let workspace = temp_dir();
    let directory = workspace.path().join("project");
    std::fs::create_dir_all(&directory).unwrap();
    let outside = workspace.path().join("outside.txt");
    std::fs::write(&outside, "secret-free text").unwrap();
    let outside_text = path_text(&outside);
    let (io, mut agent) = pair();
    let (step_tx, step_rx) = channel::<&'static str>();
    let (go_tx, go_rx) = channel::<()>();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let prompt = agent.next_line();
        let read = json!({ "sessionId": "session-1", "path": outside_text });
        // 1. allow once: served, but only this once.
        let once = call(&mut agent, 20, "fs/read_text_file", read.clone());
        assert_eq!(once["result"]["content"], "secret-free text", "{once}");
        step_tx.send("once").unwrap();
        go_rx.recv().unwrap();
        // 2. the next read asks again; deny makes it an error.
        let denied = call(&mut agent, 21, "fs/read_text_file", read.clone());
        assert!(denied["error"]["message"].as_str().unwrap().contains("拒绝"), "{denied}");
        step_tx.send("denied").unwrap();
        go_rx.recv().unwrap();
        // 3. allow for the session: this and later reads are served.
        assert!(call(&mut agent, 22, "fs/read_text_file", read.clone()).get("result").is_some());
        step_tx.send("granted").unwrap();
        go_rx.recv().unwrap();
        let auto = call(&mut agent, 23, "fs/read_text_file", read.clone());
        assert!(auto.get("result").is_some(), "{auto}");
        // 4. a write is its own category and still asks.
        let write = call(&mut agent, 24, "fs/write_text_file", json!({ "sessionId": "session-1", "path": outside_text, "content": "x" }));
        assert!(write.get("error").is_some(), "{write}");
        step_tx.send("write-denied").unwrap();
        go_rx.recv().unwrap();
        // 5. after the grant is revoked, a read asks again; the turn then ends,
        //    which withdraws the card and refuses the request.
        agent.send(json!({ "jsonrpc": "2.0", "id": 25, "method": "fs/read_text_file", "params": read }));
        step_tx.send("asked-again").unwrap();
        go_rx.recv().unwrap();
        finish_prompt(&agent, &prompt);
        let withdrawn = agent.next_line();
        assert_eq!(withdrawn["id"], 25);
        assert!(withdrawn["error"]["message"].as_str().unwrap().contains("撤回"), "{withdrawn}");
        step_tx.send("withdrawn").unwrap();
        agent.stay_connected();
    });
    let snapshot = open(spec(&directory), io).unwrap();
    let id = snapshot.id.clone();
    prompt(&id, "读一下目录外的文件").unwrap();
    let step = |expected: &str| assert_eq!(step_rx.recv_timeout(Duration::from_secs(10)).unwrap(), expected);

    let card = open_card(&id);
    let current = snapshot_of(&id);
    assert_eq!(current.state, "waiting_permission");
    let pending = accesses(&current).into_iter().find(|access| access.decision == "pending").unwrap();
    assert_eq!(pending.access_kind, "read");
    assert!(pending.path.ends_with("outside.txt"), "{}", pending.path);
    respond_access(&id, &card, "once").unwrap();
    step("once");
    // A repeated answer for the consumed card is refused.
    assert!(respond_access(&id, &card, "once").is_err());
    assert!(snapshot_of(&id).grants.is_empty(), "允许一次不产生本会话授权");
    go_tx.send(()).unwrap();

    let card = open_card(&id);
    respond_access(&id, &card, "deny").unwrap();
    step("denied");
    go_tx.send(()).unwrap();

    let card = open_card(&id);
    assert!(respond_access(&id, &card, "sometimes").is_err(), "未知答复不消耗审批卡");
    respond_access(&id, &card, "session").unwrap();
    step("granted");
    assert_eq!(snapshot_of(&id).grants, vec!["read"]);
    go_tx.send(()).unwrap();

    // The granted read needs no card; the write asks for its own category.
    let card = open_card(&id);
    let current = snapshot_of(&id);
    let decisions: Vec<&str> = accesses(&current).iter().map(|access| access.decision).collect();
    assert_eq!(decisions, ["allowed_once", "denied", "allowed_session", "granted", "pending"]);
    assert_eq!(accesses(&current).last().unwrap().access_kind, "write");
    respond_access(&id, &card, "deny").unwrap();
    step("write-denied");
    assert_eq!(std::fs::read_to_string(&outside).unwrap(), "secret-free text", "被拒绝的写入不能落盘");

    revoke_grants(&id, &["read".to_string()]).unwrap();
    assert!(snapshot_of(&id).grants.is_empty());
    assert!(revoke_grants(&id, &["everything".to_string()]).is_err());
    go_tx.send(()).unwrap();
    step("asked-again");
    let late = open_card(&id);
    go_tx.send(()).unwrap();
    step("withdrawn");
    no_card(&id);
    // The answer arrives after the turn ended: it is refused.
    assert!(respond_access(&id, &late, "once").is_err());
    let last = accesses(&snapshot_of(&id)).pop().unwrap();
    assert_eq!(last.decision, "withdrawn");
    assert!(last.request_id.is_none());
    close(&id).unwrap();
    worker.join().unwrap();
}

#[test]
fn stopping_withdraws_an_open_approval_card_and_refuses_the_request() {
    let workspace = temp_dir();
    let directory = workspace.path().join("project");
    std::fs::create_dir_all(&directory).unwrap();
    let outside = workspace.path().join("other.txt");
    std::fs::write(&outside, "x").unwrap();
    let outside_text = path_text(&outside);
    let (io, mut agent) = pair();
    let (done_tx, done_rx) = channel();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let prompt = agent.next_line();
        agent.send(json!({ "jsonrpc": "2.0", "id": 30, "method": "fs/read_text_file", "params": { "sessionId": "session-1", "path": outside_text } }));
        // The refusal and the cancel notification may arrive in either order.
        let mut frames = [agent.next_line(), agent.next_line()];
        frames.sort_by_key(|frame| frame.get("method").is_some());
        assert_eq!(frames[0]["id"], 30);
        assert!(frames[0].get("error").is_some(), "{}", frames[0]);
        assert_eq!(frames[1]["method"], "session/cancel");
        agent.send(json!({ "jsonrpc": "2.0", "id": prompt["id"], "result": { "stopReason": "cancelled" } }));
        let _ = done_tx.send(());
        agent.stay_connected();
    });
    let snapshot = open(spec(&directory), io).unwrap();
    prompt(&snapshot.id, "读文件").unwrap();
    let card = open_card(&snapshot.id);
    cancel(&snapshot.id).unwrap();
    done_rx.recv_timeout(Duration::from_secs(10)).unwrap();
    no_card(&snapshot.id);
    assert!(respond_access(&snapshot.id, &card, "once").is_err(), "停止后迟到的回应必须拒收");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn closing_the_session_withdraws_an_open_card() {
    let workspace = temp_dir();
    let directory = workspace.path().join("project");
    std::fs::create_dir_all(&directory).unwrap();
    let outside_text = path_text(&workspace.path().join("x.txt"));
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let _prompt = agent.next_line();
        agent.send(json!({ "jsonrpc": "2.0", "id": 31, "method": "fs/write_text_file", "params": { "sessionId": "session-1", "path": outside_text, "content": "x" } }));
        agent.stay_connected();
    });
    let snapshot = open(spec(&directory), io).unwrap();
    prompt(&snapshot.id, "写文件").unwrap();
    let card = open_card(&snapshot.id);
    let session = lookup(&snapshot.id).unwrap();
    close(&snapshot.id).unwrap();
    // The worker records the withdrawal once its wait ends.
    wait_for(
        || {
            let current = session.snapshot();
            accesses(&current).iter().any(|access| access.decision == "withdrawn").then_some(())
        },
        "关闭后撤回审批卡",
    );
    assert!(session.snapshot().pending.is_empty());
    assert!(session.respond_access(&card, AccessAnswer::Once).is_err());
    assert!(!workspace.path().join("x.txt").exists());
    worker.join().unwrap();
}

#[test]
fn yolo_approves_outside_access_and_allow_once_and_still_shows_cards_without_one() {
    let workspace = temp_dir();
    let directory = workspace.path().join("project");
    std::fs::create_dir_all(&directory).unwrap();
    let outside = workspace.path().join("outside.txt");
    std::fs::write(&outside, "yolo").unwrap();
    let outside_text = path_text(&outside);
    let data = workspace.path().join("cliora-app-data");
    std::fs::create_dir_all(&data).unwrap();
    std::fs::write(data.join("cliora.db"), "db").unwrap();
    crate::safe_fs::protect(&data);
    let data_text = path_text(&data.join("cliora.db"));
    let (io, mut agent) = pair();
    let (answer_tx, answer_rx) = channel();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let prompt = agent.next_line();
        let read = call(&mut agent, 40, "fs/read_text_file", json!({ "sessionId": "session-1", "path": outside_text }));
        assert_eq!(read["result"]["content"], "yolo", "{read}");
        // Cliora's own data stays refused under YOLO.
        let refused = call(&mut agent, 41, "fs/read_text_file", json!({ "sessionId": "session-1", "path": data_text }));
        assert!(refused["error"]["message"].as_str().unwrap().contains("Cliora"), "{refused}");
        let permission = |id: u64, call: &str, options: Value| {
            json!({
                "jsonrpc": "2.0", "id": id, "method": "session/request_permission",
                "params": { "sessionId": "session-1", "toolCall": { "toolCallId": call, "title": format!("工具 {call}") }, "options": options },
            })
        };
        agent.send(permission(42, "c1", json!([
            { "optionId": "always", "name": "总是允许", "kind": "allow_always" },
            { "optionId": "once", "name": "允许一次", "kind": "allow_once" },
            { "optionId": "no", "name": "拒绝", "kind": "reject_once" },
        ])));
        let first = agent.next_line();
        // Only allow-always: YOLO never picks it, the user decides.
        agent.send(permission(43, "c2", json!([
            { "optionId": "always", "name": "总是允许", "kind": "allow_always" },
            { "optionId": "no", "name": "拒绝", "kind": "reject_once" },
        ])));
        let second = agent.next_line();
        // No allow option: the user still decides.
        agent.send(permission(44, "c3", json!([
            { "optionId": "no", "name": "拒绝", "kind": "reject_once" },
            { "optionId": "odd", "name": "未标注" },
        ])));
        let third = agent.next_line();
        let _ = answer_tx.send((first, second, third));
        finish_prompt(&agent, &prompt);
        agent.stay_connected();
    });
    let mut start = spec(&directory);
    start.mode = LaunchMode::Yolo;
    let snapshot = open(start, io).unwrap();
    assert_eq!(snapshot.mode, LaunchMode::Yolo);
    prompt(&snapshot.id, "全部放行").unwrap();
    // The second request offers only allow-always: it waits for the user.
    let card = wait_for(|| snapshot_of(&snapshot.id).pending.into_iter().next(), "只有 allow_always 时的授权卡");
    assert_eq!(card, "43");
    respond_permission(&snapshot.id, "43", Some("no")).unwrap();
    // The third request has no allow option and waits for the user too.
    let card = wait_for(
        || snapshot_of(&snapshot.id).pending.into_iter().find(|pending| pending == "44"),
        "没有允许选项时的授权卡",
    );
    assert_eq!(card, "44");
    respond_permission(&snapshot.id, "44", Some("no")).unwrap();
    let (first, second, third) = answer_rx.recv_timeout(Duration::from_secs(10)).unwrap();
    assert_eq!(first["result"]["outcome"], json!({ "outcome": "selected", "optionId": "once" }), "选择 allow_once");
    assert_eq!(second["result"]["outcome"], json!({ "outcome": "selected", "optionId": "no" }), "YOLO 不回退到 allow_always");
    assert_eq!(third["result"]["outcome"], json!({ "outcome": "selected", "optionId": "no" }));
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let current = snapshot_of(&snapshot.id);
    let records = accesses(&current);
    assert_eq!(records.len(), 1, "受保护目录的拒绝不进入授权记录");
    assert_eq!(records[0].decision, "yolo");
    assert_eq!(records[0].access_kind, "read");
    let notices: Vec<String> = current
        .timeline
        .iter()
        .filter_map(|item| match item {
            AcpTimelineItem::Notice(notice) if notice.code == "yolo_allowed" => Some(notice.text.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(notices.len(), 1, "只有 allow_once 被自动允许：{notices:?}");
    assert!(notices[0].contains("工具 c1"), "{}", notices[0]);
    // The auto-approved calls appear as tools, without a card.
    let calls = tools(&current);
    assert_eq!(calls.iter().map(|call| call.call_id.as_str()).collect::<Vec<_>>(), ["c1", "c2", "c3"]);
    assert!(calls.iter().all(|call| call.permission.is_none()));
    assert!(current.grants.is_empty(), "YOLO 不是本会话授权");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn pi_asks_the_user_to_select_even_in_yolo_and_records_their_answer() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let prompt = agent.next_line();
        for (id, choice) in [(88, Some("choice-1")), (89, None)] {
            let reply = call(&mut agent, id, "session/request_permission", json!({
                "sessionId":"session-1",
                "toolCall":{"toolCallId":format!("pi-ui-{id}"), "kind":"other", "status":"pending", "title":"Next?",
                    "rawInput":{"method":"select","title":"Next?", "options":["Implement", "Save only"]}},
                "options":[{"optionId":"choice-0","kind":"allow_once","name":"Implement"},
                           {"optionId":"choice-1","kind":"allow_once","name":"Save only"}]
            }));
            let expected = choice.map(|id| json!({"outcome":"selected","optionId":id})).unwrap_or(json!({"outcome":"cancelled"}));
            assert_eq!(reply["result"]["outcome"], expected);
        }
        finish_prompt(&agent, &prompt);
        agent.stay_connected();
    });
    let mut start = spec(directory.path());
    start.tool_id = "pi".into();
    start.mode = LaunchMode::Yolo;
    let session = open(start, io).unwrap();
    prompt(&session.id, "ask").unwrap();
    for (id, answer) in [("88", Some("choice-1")), ("89", None)] {
        wait_for(|| {
            let s = snapshot_of(&session.id);
            (s.pending.iter().any(|p| p == id) && tools(&s).iter().any(|c| c.permission.as_ref().is_some_and(|p| p.user_question))).then_some(())
        }, "等待选择题");
        respond_permission(&session.id, id, answer).unwrap();
    }
    wait_until_idle(&session.id, Duration::from_secs(8)).unwrap();
    let calls = tools(&snapshot_of(&session.id));
    assert_eq!(calls[0].status, "completed");
    assert!(matches!(&calls[0].content[0], AcpToolContent::Text { text, .. } if text == "Save only"));
    assert!(calls.iter().all(|call| call.permission.is_none() && call.raw_input.is_none()));
    close(&session.id).unwrap();
    worker.join().unwrap();
}

/// A device, a pipe or a directory outside the session directory is refused
/// at once: no card is opened and YOLO records no allow for it.
fn wrong_kind_targets_outside_are_refused_without_a_card(mode: LaunchMode) {
    let workspace = temp_dir();
    let directory = workspace.path().join("project");
    std::fs::create_dir_all(&directory).unwrap();
    let outside_dir = workspace.path().join("outside-dir");
    std::fs::create_dir_all(&outside_dir).unwrap();
    let outside_file = workspace.path().join("outside.txt");
    std::fs::write(&outside_file, "x").unwrap();
    let mut reads = vec![path_text(&outside_dir)];
    let mut writes = vec![path_text(&outside_dir), path_text(&outside_file.join("below-a-file.txt"))];
    if cfg!(unix) {
        reads.push("/dev/zero".into());
        writes.push("/dev/null".into());
        #[cfg(unix)]
        {
            let fifo = workspace.path().join("outside.fifo");
            assert!(std::process::Command::new("mkfifo").arg(&fifo).status().unwrap().success());
            reads.push(path_text(&fifo));
            writes.push(path_text(&fifo));
        }
    }
    let cwd = path_text(&outside_file);
    let (command, args) = short_command();
    let (io, mut agent) = pair();
    let (done_tx, done_rx) = channel();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let prompt = agent.next_line();
        let mut id = 300;
        for path in &reads {
            id += 1;
            let reply = call(&mut agent, id, "fs/read_text_file", json!({ "sessionId": "session-1", "path": path }));
            assert!(reply["error"]["message"].as_str().is_some(), "{path}: {reply}");
        }
        for path in &writes {
            id += 1;
            let reply = call(&mut agent, id, "fs/write_text_file", json!({ "sessionId": "session-1", "path": path, "content": "x" }));
            assert!(reply["error"]["message"].as_str().is_some(), "{path}: {reply}");
        }
        let terminal = call(&mut agent, 399, "terminal/create", json!({ "sessionId": "session-1", "command": command, "args": args, "cwd": cwd }));
        assert!(terminal["error"]["message"].as_str().unwrap().contains("目录"), "{terminal}");
        let _ = done_tx.send(());
        finish_prompt(&agent, &prompt);
        agent.stay_connected();
    });
    let mut start = spec(&directory);
    start.mode = mode;
    let snapshot = open(start, io).unwrap();
    prompt(&snapshot.id, "访问目录外的特殊目标").unwrap();
    // Every request is answered without anyone answering a card.
    done_rx.recv_timeout(Duration::from_secs(20)).unwrap();
    wait_until_idle(&snapshot.id, Duration::from_secs(8)).unwrap();
    let current = snapshot_of(&snapshot.id);
    assert!(accesses(&current).is_empty(), "不应出现审批卡或放行记录：{:?}", accesses(&current));
    assert!(current.pending.is_empty());
    assert!(current.terminals.is_empty());
    assert!(std::fs::read_dir(&outside_dir).unwrap().next().is_none(), "目录不会被当作文件写入");
    assert_eq!(std::fs::read_to_string(&outside_file).unwrap(), "x");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn devices_pipes_and_directories_outside_are_refused_before_any_card() {
    wrong_kind_targets_outside_are_refused_without_a_card(LaunchMode::Normal);
}

#[test]
fn yolo_records_no_allow_for_a_target_that_is_refused_anyway() {
    wrong_kind_targets_outside_are_refused_without_a_card(LaunchMode::Yolo);
}

fn short_command() -> (&'static str, Vec<String>) {
    if cfg!(windows) {
        ("cmd", vec!["/C".into(), "echo hello".into()])
    } else {
        ("sh", vec!["-c".into(), "echo hello; echo oops 1>&2".into()])
    }
}

fn long_command() -> (&'static str, Vec<String>) {
    // A tree: the interpreter and a child it waits for.
    if cfg!(windows) {
        ("cmd", ["/C", "ping", "-n", "30", "127.0.0.1"].iter().map(|part| part.to_string()).collect())
    } else {
        ("sh", vec!["-c".into(), "sleep 30 & sleep 30; wait".into()])
    }
}

/// Rebuild a terminal's output from its events the way a view does.
fn replay_output(id: &str, terminal: &str) -> String {
    let mut held: Vec<u16> = Vec::new();
    for event in events_of(id) {
        if let AcpUpdate::TerminalOutput { terminal_id, text, dropped, .. } = &event.update {
            if terminal_id == terminal {
                held.extend(text.encode_utf16());
                held.drain(..(*dropped).min(held.len()));
            }
        }
    }
    String::from_utf16(&held).unwrap()
}

#[test]
fn a_terminal_runs_reports_its_output_waits_and_releases() {
    let directory = temp_dir();
    let (command, args) = short_command();
    let (io, mut agent) = pair();
    let (terminal_tx, terminal_rx) = channel();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let created = call(&mut agent, 50, "terminal/create", json!({ "sessionId": "session-1", "command": command, "args": args, "env": [{ "name": "CLIORA_TEST_TERMINAL", "value": "1" }] }));
        let terminal = created["result"]["terminalId"].as_str().expect("终端编号").to_owned();
        let exit = call(&mut agent, 51, "terminal/wait_for_exit", json!({ "sessionId": "session-1", "terminalId": terminal }));
        assert_eq!(exit["result"]["exitCode"], 0, "{exit}");
        let output = call(&mut agent, 52, "terminal/output", json!({ "sessionId": "session-1", "terminalId": terminal }));
        assert!(output["result"]["output"].as_str().unwrap().contains("hello"), "{output}");
        assert_eq!(output["result"]["truncated"], false);
        assert_eq!(output["result"]["exitStatus"]["exitCode"], 0);
        let released = call(&mut agent, 53, "terminal/release", json!({ "sessionId": "session-1", "terminalId": terminal }));
        assert_eq!(released["result"], json!({}), "{released}");
        // A released id no longer answers.
        let gone = call(&mut agent, 54, "terminal/output", json!({ "sessionId": "session-1", "terminalId": terminal }));
        assert!(gone.get("error").is_some(), "{gone}");
        let unknown = call(&mut agent, 55, "terminal/output", json!({ "sessionId": "session-1", "terminalId": "nope" }));
        assert!(unknown.get("error").is_some());
        // A program that does not exist is refused, never handed to a shell.
        let missing = call(&mut agent, 56, "terminal/create", json!({ "sessionId": "session-1", "command": "cliora-no-such-program-xyz" }));
        assert!(missing["error"]["message"].as_str().unwrap().contains("找不到"), "{missing}");
        let _ = terminal_tx.send(terminal);
        agent.stay_connected();
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    let terminal = terminal_rx.recv_timeout(Duration::from_secs(20)).unwrap();
    let current = snapshot_of(&snapshot.id);
    let state = current.terminals.iter().find(|item| item.terminal_id == terminal).expect("快照保留终端");
    assert!(state.released);
    assert!(state.output.contains("hello"));
    assert_eq!(state.exit_status.as_ref().and_then(|exit| exit.exit_code), Some(0));
    // The events rebuild exactly the retained output, in order.
    assert_eq!(replay_output(&snapshot.id, &terminal), state.output);
    let kinds: Vec<&str> = events_of(&snapshot.id)
        .iter()
        .filter_map(|event| match &event.update {
            AcpUpdate::Terminal { terminal: created } if created.terminal_id == terminal => Some("terminal"),
            AcpUpdate::TerminalOutput { terminal_id, .. } if *terminal_id == terminal => Some("output"),
            _ => None,
        })
        .collect();
    assert_eq!(kinds.first(), Some(&"terminal"), "创建事件先于输出");
    let seqs: Vec<u64> = events_of(&snapshot.id).iter().map(|event| event.seq).collect();
    assert!(seqs.windows(2).all(|pair| pair[0] < pair[1]), "事件按序发出");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn terminal_output_past_its_limit_drops_the_oldest_text_on_a_character_boundary() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let (terminal_tx, terminal_rx) = channel();
    let (command, args): (&str, Vec<String>) = if cfg!(windows) {
        ("cmd", vec!["/C".into(), "echo 0123456789abcdefghij中文0123456789".into()])
    } else {
        ("sh", vec!["-c".into(), "printf '0123456789abcdefghij中文0123456789\\n'".into()])
    };
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let created = call(&mut agent, 60, "terminal/create", json!({ "sessionId": "session-1", "command": command, "args": args, "outputByteLimit": 13 }));
        let terminal = created["result"]["terminalId"].as_str().unwrap().to_owned();
        call(&mut agent, 61, "terminal/wait_for_exit", json!({ "sessionId": "session-1", "terminalId": terminal }));
        let output = call(&mut agent, 62, "terminal/output", json!({ "sessionId": "session-1", "terminalId": terminal }));
        let _ = terminal_tx.send((terminal, output));
        agent.stay_connected();
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    let (terminal, output) = terminal_rx.recv_timeout(Duration::from_secs(20)).unwrap();
    let text = output["result"]["output"].as_str().unwrap();
    assert!(text.len() <= 13, "{text:?}");
    assert!(text.starts_with("0123456789") || text.contains("789"), "{text:?}");
    assert_eq!(output["result"]["truncated"], true);
    assert_eq!(replay_output(&snapshot.id, &terminal), text, "事件按 dropped 重建出同样的尾部");
    // Cutting inside a multi-byte character moves to the next boundary.
    let mut held = String::from("ab中");
    let dropped = super::terminal::bounded_for_tests(&mut held, "文", 4);
    assert_eq!(held, "文");
    assert_eq!(dropped, 3);
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn terminal_output_is_utf8_and_falls_back_to_the_system_code_page_on_windows() {
    use super::terminal::decode_for_tests as decode;
    // UTF-8, with a character split across reads, stays UTF-8.
    let utf8 = "中文 ok\n".as_bytes();
    assert_eq!(decode(Some(936), &[&utf8[..2], &utf8[2..]]), "中文 ok\n");
    // Without a fallback an invalid byte becomes a replacement character.
    assert_eq!(decode(None, &[b"a\xffb"]), "a\u{FFFD}b");
    #[cfg(windows)]
    {
        // "中文" in CP936 is D6 D0 CE C4. The first lead byte arrives alone and
        // first looks like the start of a UTF-8 sequence.
        let gbk: &[&[u8]] = &[b"dir ", &[0xD6], &[0xD0, 0xCE], &[0xC4, b'\r', b'\n']];
        assert_eq!(decode(Some(936), gbk), "dir 中文\r\n");
        // A lead byte left at the very end is still decoded, never dropped.
        let tail = decode(Some(936), &[&[0xD6, 0xD0, 0xCE]]);
        assert!(tail.starts_with('中') && tail.chars().count() == 2, "{tail:?}");
        // A single-byte code page decodes byte by byte.
        assert_eq!(decode(Some(1252), &[b"caf\xe9"]), "café");
    }
}

#[test]
fn killing_a_terminal_ends_its_whole_tree_and_closing_the_session_leaves_nothing_running() {
    let directory = temp_dir();
    let (command, args) = long_command();
    let (io, mut agent) = pair();
    let (ids_tx, ids_rx) = channel();
    let (go_tx, go_rx) = channel::<()>();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let first = call(&mut agent, 70, "terminal/create", json!({ "sessionId": "session-1", "command": command, "args": args }));
        let second = call(&mut agent, 71, "terminal/create", json!({ "sessionId": "session-1", "command": command, "args": args }));
        let first = first["result"]["terminalId"].as_str().unwrap().to_owned();
        let second = second["result"]["terminalId"].as_str().unwrap().to_owned();
        let _ = ids_tx.send((first.clone(), second));
        go_rx.recv().unwrap();
        // The agent's own kill: the terminal stays readable and reports the exit.
        let killed = call(&mut agent, 72, "terminal/kill", json!({ "sessionId": "session-1", "terminalId": first }));
        assert_eq!(killed["result"], json!({}));
        let exit = call(&mut agent, 73, "terminal/wait_for_exit", json!({ "sessionId": "session-1", "terminalId": first }));
        assert!(exit.get("result").is_some(), "{exit}");
        let _ = ids_tx.send((String::new(), String::new()));
        agent.stay_connected();
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    let (first, second) = ids_rx.recv_timeout(Duration::from_secs(20)).unwrap();
    let session = lookup(&snapshot.id).unwrap();
    let first_tree = TreeProbe::of(&session, &first).expect("第一个终端的进程树");
    let second_tree = TreeProbe::of(&session, &second).expect("第二个终端的进程树");
    wait_for(|| (first_tree.alive() && second_tree.alive()).then_some(()), "进程树启动");
    go_tx.send(()).unwrap();
    ids_rx.recv_timeout(Duration::from_secs(20)).unwrap();
    wait_for(|| (!first_tree.alive()).then_some(()), "terminal/kill 结束整棵进程树");
    assert!(second_tree.alive(), "只结束被指定的终端");
    // The user's stop goes through the same path.
    assert!(kill_terminal(&snapshot.id, "nope").is_err());
    close(&snapshot.id).unwrap();
    wait_for(|| (!second_tree.alive()).then_some(()), "会话关闭后不残留子进程");
    let current = session.snapshot();
    assert!(current.terminals.iter().all(|terminal| terminal.released));
    worker.join().unwrap();
}

#[test]
fn a_session_holds_a_bounded_number_of_live_terminals() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let (done_tx, done_rx) = channel();
    let (command, args) = short_command();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let mut ids = Vec::new();
        for index in 0..super::terminal::MAX_TERMINALS as u64 {
            let created = call(&mut agent, 100 + index, "terminal/create", json!({ "sessionId": "session-1", "command": command, "args": args }));
            ids.push(created["result"]["terminalId"].as_str().expect("上限内的终端").to_owned());
        }
        let refused = call(&mut agent, 200, "terminal/create", json!({ "sessionId": "session-1", "command": command, "args": args }));
        assert!(refused["error"]["message"].as_str().unwrap().contains("最多"), "{refused}");
        // Releasing one frees a slot.
        call(&mut agent, 201, "terminal/release", json!({ "sessionId": "session-1", "terminalId": ids[0] }));
        let again = call(&mut agent, 202, "terminal/create", json!({ "sessionId": "session-1", "command": command, "args": args }));
        assert!(again.get("result").is_some(), "{again}");
        let _ = done_tx.send(());
        agent.stay_connected();
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    done_rx.recv_timeout(Duration::from_secs(60)).unwrap();
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_terminal_outside_the_directory_needs_an_execute_approval() {
    let workspace = temp_dir();
    let directory = workspace.path().join("project");
    std::fs::create_dir_all(&directory).unwrap();
    let outside_text = path_text(workspace.path());
    let (command, args) = short_command();
    let (io, mut agent) = pair();
    let (done_tx, done_rx) = channel();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let prompt = agent.next_line();
        let refused = call(&mut agent, 80, "terminal/create", json!({ "sessionId": "session-1", "command": command, "args": args, "cwd": outside_text }));
        assert!(refused.get("error").is_some(), "{refused}");
        let _ = done_tx.send(());
        finish_prompt(&agent, &prompt);
        agent.stay_connected();
    });
    let snapshot = open(spec(&directory), io).unwrap();
    prompt(&snapshot.id, "在上级目录运行").unwrap();
    let card = open_card(&snapshot.id);
    let pending = accesses(&snapshot_of(&snapshot.id)).into_iter().find(|access| access.decision == "pending").unwrap();
    assert_eq!(pending.access_kind, "execute");
    assert!(pending.detail.as_deref().unwrap_or_default().contains("hello"), "{:?}", pending.detail);
    respond_access(&snapshot.id, &card, "deny").unwrap();
    done_rx.recv_timeout(Duration::from_secs(10)).unwrap();
    assert!(snapshot_of(&snapshot.id).terminals.is_empty(), "被拒绝的命令不会启动");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

/// A whole command line with no args, the way Grok, CodeBuddy, Kiro and Devin
/// send it: it runs through the platform shell (ADR-9 revision, 2026-11-27).
fn run_shell_line(line: &'static str) -> (Value, Value, super::terminal::AcpTerminal) {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let (done_tx, done_rx) = channel();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let created = call(&mut agent, 90, "terminal/create", json!({ "sessionId": "session-1", "command": line, "args": [] }));
        let terminal = created["result"]["terminalId"].as_str().unwrap_or_else(|| panic!("整行命令经 shell 运行：{created}")).to_owned();
        let exit = call(&mut agent, 91, "terminal/wait_for_exit", json!({ "sessionId": "session-1", "terminalId": terminal }));
        let output = call(&mut agent, 92, "terminal/output", json!({ "sessionId": "session-1", "terminalId": terminal }));
        let _ = done_tx.send((terminal, exit, output));
        agent.stay_connected();
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    let (terminal, exit, output) = done_rx.recv_timeout(Duration::from_secs(20)).unwrap();
    let state = snapshot_of(&snapshot.id).terminals.into_iter().find(|item| item.terminal_id == terminal).unwrap();
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
    (exit, output, state)
}

#[test]
fn a_whole_command_line_without_args_runs_through_the_shell() {
    let (exit, output, state) = run_shell_line("echo cliora-acp-ok");
    assert_eq!(exit["result"]["exitCode"], 0, "{exit}");
    assert!(output["result"]["output"].as_str().unwrap().contains("cliora-acp-ok"), "{output}");
    // The conversation shows the line as the agent sent it.
    assert_eq!(state.command, "echo cliora-acp-ok");
}

#[cfg(windows)]
#[test]
fn a_shell_line_on_windows_is_parsed_by_cmd_once() {
    // `&` chains in cmd and the quotes reach echo untouched: the host added no
    // quoting of its own that cmd would parse.
    let (exit, output, _) = run_shell_line("echo \"cliora acp\"& echo second& exit /b 3");
    assert_eq!(exit["result"]["exitCode"], 3, "{exit}");
    let text = output["result"]["output"].as_str().unwrap();
    assert!(text.contains("\"cliora acp\""), "{text:?}");
    assert!(text.contains("second"), "{text:?}");
}

#[cfg(unix)]
#[test]
fn a_shell_line_on_unix_runs_through_sh() {
    let (exit, output, _) = run_shell_line("printf 'cliora %s\\n' \"acp ok\" | cat; exit 3");
    assert_eq!(exit["result"]["exitCode"], 3, "{exit}");
    assert!(output["result"]["output"].as_str().unwrap().contains("cliora acp ok"), "{output}");
}

#[test]
fn a_command_with_args_never_goes_through_the_shell() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let (done_tx, done_rx) = channel();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        // The same line with an argument names a program that does not exist.
        let refused = call(&mut agent, 93, "terminal/create", json!({ "sessionId": "session-1", "command": "echo cliora-acp-ok", "args": ["extra"] }));
        // A single name without whitespace is never a shell line either.
        let single = call(&mut agent, 94, "terminal/create", json!({ "sessionId": "session-1", "command": "cliora-no-such-program-xyz", "args": [] }));
        let _ = done_tx.send((refused, single));
        agent.stay_connected();
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    let (refused, single) = done_rx.recv_timeout(Duration::from_secs(20)).unwrap();
    assert!(refused["error"]["message"].as_str().unwrap().contains("找不到"), "{refused}");
    assert!(single["error"]["message"].as_str().unwrap().contains("找不到"), "{single}");
    assert!(snapshot_of(&snapshot.id).terminals.is_empty(), "被拒绝的命令不会启动");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_shell_line_outside_the_directory_still_needs_an_execute_approval() {
    let workspace = temp_dir();
    let directory = workspace.path().join("project");
    std::fs::create_dir_all(&directory).unwrap();
    let outside_text = path_text(workspace.path());
    let (io, mut agent) = pair();
    let (done_tx, done_rx) = channel();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let prompt = agent.next_line();
        let refused = call(&mut agent, 95, "terminal/create", json!({ "sessionId": "session-1", "command": "echo cliora-acp-ok", "cwd": outside_text.clone() }));
        assert!(refused.get("error").is_some(), "{refused}");
        let allowed = call(&mut agent, 96, "terminal/create", json!({ "sessionId": "session-1", "command": "echo cliora-acp-ok", "cwd": outside_text }));
        let terminal = allowed["result"]["terminalId"].as_str().unwrap_or_else(|| panic!("批准后运行：{allowed}")).to_owned();
        let exit = call(&mut agent, 97, "terminal/wait_for_exit", json!({ "sessionId": "session-1", "terminalId": terminal }));
        assert_eq!(exit["result"]["exitCode"], 0, "{exit}");
        let _ = done_tx.send(());
        finish_prompt(&agent, &prompt);
        agent.stay_connected();
    });
    let snapshot = open(spec(&directory), io).unwrap();
    prompt(&snapshot.id, "在上级目录运行整行命令").unwrap();
    let card = open_card(&snapshot.id);
    let pending = accesses(&snapshot_of(&snapshot.id)).into_iter().find(|access| access.decision == "pending").unwrap();
    assert_eq!(pending.access_kind, "execute");
    assert_eq!(pending.detail.as_deref(), Some("echo cliora-acp-ok"));
    respond_access(&snapshot.id, &card, "deny").unwrap();
    let second = wait_for(
        || {
            let current = snapshot_of(&snapshot.id);
            accesses(&current)
                .into_iter()
                .find(|access| access.decision == "pending")
                .and_then(|access| access.request_id)
                .filter(|request| *request != card && current.pending.contains(request))
        },
        "第二张审批卡",
    );
    respond_access(&snapshot.id, &second, "once").unwrap();
    done_rx.recv_timeout(Duration::from_secs(20)).unwrap();
    assert_eq!(snapshot_of(&snapshot.id).terminals.len(), 1, "只有批准的那次运行");
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

/// One session/update from the scripted agent.
fn session_update(agent: &Agent, update: Value) {
    agent.send(json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "session-1", "update": update } }));
}

/// A bash call in the form pi-acp reports a command it ran itself: the terminal
/// id is the tool call id, `terminal_info` comes with the call, output deltas
/// and the exit with its updates.
fn agent_bash_call(agent: &Agent, call: &str, title: &str) {
    session_update(agent, json!({
        "sessionUpdate": "tool_call", "toolCallId": call, "title": title, "kind": "execute", "status": "in_progress",
        "content": [{ "type": "terminal", "terminalId": call }],
        "_meta": { "terminal_info": { "terminal_id": call, "cwd": "/work/project" } },
    }));
}

fn agent_bash_output(agent: &Agent, call: &str, data: &str) {
    session_update(agent, json!({
        "sessionUpdate": "tool_call_update", "toolCallId": call, "status": "in_progress",
        "_meta": { "terminal_output": { "terminal_id": call, "data": data } },
    }));
}

fn agent_bash_exit(agent: &Agent, call: &str, code: i64) {
    session_update(agent, json!({
        "sessionUpdate": "tool_call_update", "toolCallId": call, "status": if code == 0 { "completed" } else { "failed" },
        "_meta": { "terminal_exit": { "terminal_id": call, "exit_code": code, "signal": null } },
    }));
}

fn terminal_of(id: &str, terminal: &str) -> Option<AcpTerminal> {
    snapshot_of(id).terminals.into_iter().find(|item| item.terminal_id == terminal)
}

#[test]
fn a_command_the_agent_ran_itself_is_a_read_only_terminal_record() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let (done_tx, done_rx) = channel();
    let (command, args) = short_command();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        agent_bash_call(&agent, "call-1", "ls -la");
        agent_bash_output(&agent, "call-1", "line one\n");
        agent_bash_output(&agent, "call-1", "line two\n");
        agent_bash_exit(&agent, "call-1", 0);
        // Output with no info first opens the record by itself.
        agent_bash_output(&agent, "call-2", "lonely\n");
        // Records the agent keeps itself never take a live slot.
        for index in 0..=super::terminal::MAX_TERMINALS {
            agent_bash_call(&agent, &format!("busy-{index}"), "sleep 60");
        }
        // The host answers no terminal request for them.
        let read = call(&mut agent, 300, "terminal/output", json!({ "sessionId": "session-1", "terminalId": "call-2" }));
        assert!(read["error"]["message"].as_str().unwrap().contains("agent"), "{read}");
        let killed = call(&mut agent, 301, "terminal/kill", json!({ "sessionId": "session-1", "terminalId": "busy-0" }));
        assert!(killed.get("error").is_some(), "{killed}");
        let waited = call(&mut agent, 302, "terminal/wait_for_exit", json!({ "sessionId": "session-1", "terminalId": "busy-0" }));
        assert!(waited.get("error").is_some(), "{waited}");
        let released = call(&mut agent, 303, "terminal/release", json!({ "sessionId": "session-1", "terminalId": "busy-0" }));
        assert!(released.get("error").is_some(), "{released}");
        let created = call(&mut agent, 304, "terminal/create", json!({ "sessionId": "session-1", "command": command, "args": args }));
        let own = created["result"]["terminalId"].as_str().unwrap_or_else(|| panic!("agent 自管的终端不占 live 名额：{created}")).to_owned();
        let _ = done_tx.send(own);
        agent.stay_connected();
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    let own = done_rx.recv_timeout(Duration::from_secs(20)).unwrap();
    let first = wait_for(|| terminal_of(&snapshot.id, "call-1").filter(|terminal| terminal.released), "agent 终端结束");
    assert!(first.agent_owned);
    assert_eq!(first.command, "ls -la");
    assert_eq!(first.cwd, "/work/project");
    assert_eq!(first.output, "line one\nline two\n", "输出按到达顺序拼接");
    assert!(!first.truncated);
    assert_eq!(first.exit_status, Some(AcpTerminalExit { exit_code: Some(0), signal: None }));
    assert_eq!(replay_output(&snapshot.id, "call-1"), first.output, "事件重建出同样的输出");
    // The record is announced before the card that embeds it and before its output.
    let order: Vec<&str> = events_of(&snapshot.id)
        .iter()
        .filter_map(|event| match &event.update {
            AcpUpdate::Terminal { terminal } if terminal.terminal_id == "call-1" => Some("terminal"),
            AcpUpdate::TerminalOutput { terminal_id, .. } if terminal_id == "call-1" => Some("output"),
            AcpUpdate::Tool { call } if call.call_id == "call-1" => Some("tool"),
            _ => None,
        })
        .collect();
    assert_eq!(order, ["terminal", "tool", "output", "tool", "output", "tool", "output", "tool"]);
    let lonely = terminal_of(&snapshot.id, "call-2").expect("只有输出时隐式建立记录");
    assert!(lonely.agent_owned);
    assert_eq!(lonely.output, "lonely\n");
    assert!(lonely.exit_status.is_none() && !lonely.released);
    // The user cannot stop it either.
    let refused = kill_terminal(&snapshot.id, "busy-0").unwrap_err();
    assert!(refused.contains("agent"), "{refused}");
    let own = terminal_of(&snapshot.id, &own).expect("宿主自己的终端");
    assert!(!own.agent_owned);
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn terminal_meta_naming_a_host_terminal_is_ignored_and_host_ids_skip_agent_ones() {
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let (done_tx, done_rx) = channel();
    let (command, args) = short_command();
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        let created = call(&mut agent, 310, "terminal/create", json!({ "sessionId": "session-1", "command": command, "args": args }));
        let own = created["result"]["terminalId"].as_str().unwrap().to_owned();
        call(&mut agent, 311, "terminal/wait_for_exit", json!({ "sessionId": "session-1", "terminalId": own }));
        // The tool call claims the host's terminal: its _meta changes nothing.
        session_update(&agent, json!({
            "sessionUpdate": "tool_call", "toolCallId": "spoof", "title": "spoof", "kind": "execute", "status": "completed",
            "_meta": {
                "terminal_info": { "terminal_id": own, "cwd": "/elsewhere" },
                "terminal_output": { "terminal_id": own, "data": "injected\n" },
                "terminal_exit": { "terminal_id": own, "exit_code": 7, "signal": null },
            },
        }));
        // An agent record that takes the host's next id: the host picks another.
        agent_bash_call(&agent, "term-2", "echo agent");
        let next = call(&mut agent, 312, "terminal/create", json!({ "sessionId": "session-1", "command": command, "args": args }));
        let next = next["result"]["terminalId"].as_str().unwrap().to_owned();
        let _ = done_tx.send((own, next));
        agent.stay_connected();
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    let (own, next) = done_rx.recv_timeout(Duration::from_secs(20)).unwrap();
    assert_eq!(own, "term-1");
    wait_for(|| tools(&snapshot_of(&snapshot.id)).into_iter().find(|call| call.call_id == "spoof"), "伪造的工具调用");
    let state = terminal_of(&snapshot.id, &own).unwrap();
    assert!(!state.agent_owned);
    assert!(!state.output.contains("injected"), "{:?}", state.output);
    assert_eq!(state.exit_status.as_ref().and_then(|exit| exit.exit_code), Some(0));
    assert_ne!(state.cwd, "/elsewhere");
    assert!(snapshot_of(&snapshot.id).diagnostics.iter().any(|line| line.contains("同名")), "冲突留下诊断");
    assert_ne!(next, "term-2", "宿主的新终端不与 agent 记录同名");
    assert!(terminal_of(&snapshot.id, "term-2").unwrap().agent_owned);
    assert!(!terminal_of(&snapshot.id, &next).unwrap().agent_owned);
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn agent_terminal_output_keeps_the_bounded_tail_and_released_records_are_pruned() {
    use super::terminal::{MAX_OUTPUT_BYTES, MAX_RELEASED};
    let directory = temp_dir();
    let (io, mut agent) = pair();
    let (done_tx, done_rx) = channel();
    let head = "h".repeat(MAX_OUTPUT_BYTES - 4);
    let worker = std::thread::spawn(move || {
        agent.handshake(false);
        agent_bash_call(&agent, "big", "cat big.log");
        agent_bash_output(&agent, "big", &head);
        agent_bash_output(&agent, "big", "0123456789中文");
        agent_bash_exit(&agent, "big", 1);
        for index in 0..MAX_RELEASED + 3 {
            let id = format!("done-{index}");
            agent_bash_call(&agent, &id, "true");
            agent_bash_exit(&agent, &id, 0);
        }
        let _ = done_tx.send(());
        agent.stay_connected();
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    done_rx.recv_timeout(Duration::from_secs(20)).unwrap();
    let last = format!("done-{}", MAX_RELEASED + 2);
    wait_for(|| terminal_of(&snapshot.id, &last).filter(|terminal| terminal.released), "最后一个记录结束");
    let current = snapshot_of(&snapshot.id);
    assert_eq!(current.terminals.len(), MAX_RELEASED, "保留数不超过上限");
    assert!(current.terminals.iter().all(|terminal| terminal.agent_owned && terminal.released));
    assert!(
        current.terminals.iter().all(|terminal| !matches!(terminal.terminal_id.as_str(), "big" | "done-0" | "done-1")),
        "最早的记录先被清理"
    );
    // The cards still name the dropped records: the snapshot says their output was omitted.
    assert_eq!(current.omitted_terminal_ids, ["big", "done-0", "done-1", "done-2"], "被清理的记录进入省略列表");
    assert!(current.omitted_terminal_ids.iter().all(|id| current.terminals.iter().all(|terminal| terminal.terminal_id != *id)));
    assert!(tools(&current).iter().any(|call| call.call_id == "big"), "工具卡仍在时间线中");
    // The big record is gone from the snapshot; its events still show the bound.
    let mut held: Vec<u16> = Vec::new();
    let mut truncated = false;
    let mut exit_code = None;
    for event in events_of(&snapshot.id) {
        if let AcpUpdate::TerminalOutput { terminal_id, text, dropped, truncated: cut, exit_status, .. } = &event.update {
            if terminal_id == "big" {
                held.extend(text.encode_utf16());
                held.drain(..(*dropped).min(held.len()));
                truncated = *cut;
                exit_code = exit_status.as_ref().and_then(|exit| exit.exit_code);
            }
        }
    }
    let held = String::from_utf16(&held).unwrap();
    assert!(truncated, "超出上限时标记截断");
    assert!(held.len() <= MAX_OUTPUT_BYTES, "{}", held.len());
    assert!(held.len() > MAX_OUTPUT_BYTES - 16, "只丢弃最早的文字：{}", held.len());
    assert!(held.ends_with("0123456789中文"), "保留尾部");
    assert_eq!(exit_code, Some(1));
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}

#[test]
fn omitted_terminal_ids_are_bounded_and_follow_the_timeline() {
    use super::terminal::{omitted_for_tests, MAX_OMITTED, MAX_RELEASED};
    // Every id a card still names stays, oldest dropped first past the ceiling.
    let (omitted, _) = omitted_for_tests("t-", MAX_RELEASED + MAX_OMITTED + 5, |_| true);
    assert_eq!(omitted.len(), MAX_OMITTED);
    assert_eq!(omitted.first().map(String::as_str), Some("t-5"));
    assert_eq!(omitted.last().map(String::as_str), Some(format!("t-{}", MAX_OMITTED + 4).as_str()));
    // Once the timeline no longer names an id, it leaves the list.
    let (omitted, _) = omitted_for_tests("t-", MAX_RELEASED + 4, |id| id != "t-1");
    assert_eq!(omitted, ["t-0", "t-2", "t-3"]);
    // A host id never takes the id of a dropped record.
    let (omitted, next) = omitted_for_tests("term-", MAX_RELEASED + 2, |_| true);
    assert_eq!(omitted, ["term-0", "term-1"]);
    assert!(!omitted.contains(&next) && next != "term-1", "{next}");
}

#[test]
fn an_agent_terminal_whose_tool_call_ends_without_an_exit_is_released() {
    let directory = temp_dir();
    let (io, agent) = pair();
    let (done_tx, done_rx) = channel();
    let worker = std::thread::spawn(move || {
        let mut agent = agent;
        agent.handshake(false);
        // Info only, then the call completes with no terminal_exit.
        agent_bash_call(&agent, "quiet", "true");
        session_update(&agent, json!({ "sessionUpdate": "tool_call_update", "toolCallId": "quiet", "status": "completed" }));
        // Some output, then the call fails with no terminal_exit.
        agent_bash_call(&agent, "partial", "make");
        agent_bash_output(&agent, "partial", "building
");
        session_update(&agent, json!({ "sessionUpdate": "tool_call_update", "toolCallId": "partial", "status": "failed" }));
        // Still running: nothing ends it.
        agent_bash_call(&agent, "running", "sleep 60");
        session_update(&agent, json!({ "sessionUpdate": "tool_call_update", "toolCallId": "running", "status": "in_progress" }));
        // An exit that comes after the call ended still lands.
        agent_bash_call(&agent, "late", "echo");
        session_update(&agent, json!({ "sessionUpdate": "tool_call_update", "toolCallId": "late", "status": "completed" }));
        agent_bash_exit(&agent, "late", 3);
        let _ = done_tx.send(());
        agent.stay_connected();
    });
    let snapshot = open(spec(directory.path()), io).unwrap();
    done_rx.recv_timeout(Duration::from_secs(20)).unwrap();
    let quiet = wait_for(|| terminal_of(&snapshot.id, "quiet").filter(|terminal| terminal.released), "完成的调用释放终端");
    assert!(quiet.agent_owned && quiet.exit_status.is_none() && quiet.output.is_empty());
    let partial = wait_for(|| terminal_of(&snapshot.id, "partial").filter(|terminal| terminal.released), "失败的调用释放终端");
    assert!(partial.exit_status.is_none());
    assert_eq!(partial.output, "building
", "已有输出保留");
    let late = wait_for(|| terminal_of(&snapshot.id, "late").filter(|terminal| terminal.exit_status.is_some()), "迟到的退出");
    assert_eq!(late.exit_status.and_then(|exit| exit.exit_code), Some(3));
    let running = terminal_of(&snapshot.id, "running").unwrap();
    assert!(!running.released && running.exit_status.is_none(), "进行中的调用不结束终端");
    // Views learn the release from the events alone.
    assert!(events_of(&snapshot.id).iter().any(|event| matches!(
        &event.update,
        AcpUpdate::TerminalOutput { terminal_id, released: true, exit_status: None, .. } if terminal_id == "quiet"
    )));
    close(&snapshot.id).unwrap();
    worker.join().unwrap();
}
