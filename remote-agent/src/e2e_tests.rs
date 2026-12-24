//! End-to-end tests driving the real `cliora-remote-agent --stdio` server and
//! full-duplex multiplexed binary frame protocol over live pipes.

use std::fs;
use std::io::{BufReader, BufWriter, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use flate2::read::GzDecoder;
use rusqlite::Connection;

use crate::cli_ops::ExecOwnedResult;
use crate::fs_ops::{BundleReadResult, ListDirsResult, ReadFileResult};
use crate::history::{HistoryExportResult, HistoryPresenceResult};
use crate::paths::HostEnv;
use crate::protocol::{
    decode_rpc_payload, read_frame, write_frame, Frame, FrameKind, HelloMessage, RpcError,
    WelcomeMessage, PROTOCOL_VERSION,
};
use crate::server::{run_stream, ServerConfig};
use crate::sys::SysProbeResult;
use crate::tx::{digest_hex, TxCommitResult, TxInspectResult, TxListResult};
use crate::upload::{RecycleResult, UploadBatchResult};

struct AgentClient {
    server_thread: JoinHandle<std::io::Result<()>>,
    writer: Option<BufWriter<TcpStream>>,
    reader: BufReader<TcpStream>,
    next_id: u64,
}

impl AgentClient {
    fn spawn(home: &std::path::Path) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().unwrap();
        let env = HostEnv::with_home(home.to_path_buf());
        let server_thread = std::thread::spawn(move || {
            let (stream, _) = listener.accept()?;
            let reader_side = stream.try_clone()?;
            run_stream(env, ServerConfig::default(), reader_side, stream)
        });
        let client_stream = TcpStream::connect(addr).expect("connect loopback");
        let client_read = client_stream.try_clone().unwrap();
        Self {
            server_thread,
            writer: Some(BufWriter::new(client_stream)),
            reader: BufReader::new(client_read),
            next_id: 1,
        }
    }

    fn send(&mut self, frame: &Frame) {
        let writer = self.writer.as_mut().expect("writer still open");
        write_frame(writer, frame).unwrap();
        writer.flush().unwrap();
    }

    fn recv(&mut self) -> Option<Frame> {
        read_frame(&mut self.reader).unwrap()
    }

    fn handshake(&mut self) -> WelcomeMessage {
        let hello = Frame::json(
            FrameKind::Hello,
            0,
            &HelloMessage {
                protocol: PROTOCOL_VERSION,
                client_version: Some("test-client".into()),
            },
        )
        .unwrap();
        self.send(&hello);
        let frame = self.recv().expect("WELCOME frame");
        assert_eq!(frame.kind, FrameKind::Welcome);
        serde_json::from_slice(&frame.payload).unwrap()
    }

    fn send_req(&mut self, method: &str, params: serde_json::Value, binary: &[u8]) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        let frame = Frame::rpc_req(id, method, &params, binary).unwrap();
        self.send(&frame);
        id
    }

    fn call(
        &mut self,
        method: &str,
        params: serde_json::Value,
        binary: &[u8],
    ) -> Result<(serde_json::Value, Vec<u8>), RpcError> {
        let id = self.send_req(method, params, binary);
        let frame = self.recv().expect("response frame");
        assert_eq!(frame.req_id, id);
        match frame.kind {
            FrameKind::Res => {
                let (meta_bytes, bin) = decode_rpc_payload(&frame.payload).unwrap();
                let meta = serde_json::from_slice(meta_bytes).unwrap();
                Ok((meta, bin.to_vec()))
            }
            FrameKind::Err => Err(serde_json::from_slice(&frame.payload).unwrap()),
            other => panic!("unexpected frame kind: {other:?}"),
        }
    }

    fn close_and_wait(mut self) -> bool {
        if let Some(mut writer) = self.writer.take() {
            let _ = writer.flush();
            if let Ok(stream) = writer.into_inner() {
                let _ = stream.shutdown(Shutdown::Write);
            }
        }
        self.server_thread.join().unwrap().is_ok()
    }
}

fn wait_for_marker(path: &std::path::Path) {
    let deadline = Instant::now() + Duration::from_secs(30);
    while !path.exists() {
        assert!(Instant::now() < deadline, "fixture did not create {path:?}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
#[ignore = "launched as a child by the multiplexing test"]
fn exec_owned_child_fixture() {
    let Some(gate) = std::env::var_os("CLIORA_TEST_EXEC_GATE") else { return };
    let gate = std::path::PathBuf::from(gate);
    fs::write(gate.with_extension("ready"), []).unwrap();
    wait_for_marker(&gate);
    print!("exec-fixture-survived");
}

#[test]
fn stdio_handshake_ping_multiplexing_cancel_and_eof_shutdown() {
    let home = tempfile::tempdir().unwrap();
    let mut client = AgentClient::spawn(home.path());
    let welcome = client.handshake();
    assert_eq!(welcome.protocol, PROTOCOL_VERSION);
    assert_eq!(welcome.home, home.path().to_string_lossy());

    // Heartbeat PING/PONG
    client.send(&Frame::new(FrameKind::Ping, 999, b"hb-1".to_vec()));
    let pong = client.recv().unwrap();
    assert_eq!(pong.kind, FrameKind::Pong);
    assert_eq!(pong.req_id, 999);
    assert_eq!(pong.payload, b"hb-1");

    // Each subprocess announces that it started, then waits for its own file.
    // Process startup and a fixed delay no longer decide the response order.
    let program = std::env::current_exe().unwrap();
    let cancelled_gate = home.path().join("cancelled.release");
    let survivor_gate = home.path().join("survivor.release");
    let mut launch = |gate: &std::path::Path| client.send_req(
        "cli.exec_owned",
        serde_json::json!({
            "program": program, "args": ["--ignored", "--exact", "e2e_tests::exec_owned_child_fixture", "--nocapture"],
            "env": { "CLIORA_TEST_EXEC_GATE": gate },
            "timeoutMs": 90_000,
        }),
        &[],
    );
    let cancel_id = launch(&cancelled_gate);
    let survive_id = launch(&survivor_gate);
    wait_for_marker(&cancelled_gate.with_extension("ready"));
    wait_for_marker(&survivor_gate.with_extension("ready"));
    let fast_id = client.send_req("sys.probe", serde_json::json!({}), &[]);
    client.send(&Frame::new(FrameKind::Cancel, cancel_id, Vec::new()));

    // The probe and cancellation must settle while the survivor is still blocked.
    client.reader.get_ref().set_read_timeout(Some(Duration::from_secs(15))).unwrap();
    let first = client.recv().expect("probe or cancellation frame");
    let second = client.recv().expect("other frame");
    let (cancelled_frame, probe_frame) = if first.req_id == cancel_id {
        (first, second)
    } else {
        (second, first)
    };
    assert_eq!(cancelled_frame.req_id, cancel_id);
    assert_eq!(probe_frame.req_id, fast_id);
    assert_eq!(cancelled_frame.kind, FrameKind::Err);
    let err: RpcError = serde_json::from_slice(&cancelled_frame.payload).unwrap();
    assert_eq!(err.code, "cancelled");

    fs::write(&survivor_gate, []).unwrap();
    let survived_frame = client.recv().expect("survivor frame");
    assert_eq!(survived_frame.req_id, survive_id);
    assert_eq!(survived_frame.kind, FrameKind::Res);
    let (meta_bytes, bin_bytes) = decode_rpc_payload(&survived_frame.payload).unwrap();
    let exec_res: ExecOwnedResult = serde_json::from_slice(meta_bytes).unwrap();
    let (stdout, stderr) = exec_res.split_output(bin_bytes).unwrap();
    assert_eq!(
        exec_res.exit_code,
        0,
        "timed_out={} stdout={:?} stderr={:?}",
        exec_res.timed_out,
        String::from_utf8_lossy(stdout),
        String::from_utf8_lossy(stderr),
    );
    assert!(String::from_utf8_lossy(stdout).contains("exec-fixture-survived"));
    assert!(stderr.is_empty());

    assert_eq!(probe_frame.kind, FrameKind::Res);
    let (probe_bytes, _) = decode_rpc_payload(&probe_frame.payload).unwrap();
    let probe: SysProbeResult = serde_json::from_slice(probe_bytes).unwrap();
    assert_eq!(probe.protocol, PROTOCOL_VERSION);

    // Graceful EOF shutdown
    assert!(client.close_and_wait(), "agent server did not exit cleanly");
}

#[test]
fn stdio_protocol_mismatch_returns_err_and_exits_cleanly() {
    let home = tempfile::tempdir().unwrap();
    let mut client = AgentClient::spawn(home.path());
    let bad_hello = Frame::json(
        FrameKind::Hello,
        0,
        &HelloMessage {
            protocol: 99,
            client_version: None,
        },
    )
    .unwrap();
    client.send(&bad_hello);
    let resp = client.recv().unwrap();
    assert_eq!(resp.kind, FrameKind::Err);
    let err: RpcError = serde_json::from_slice(&resp.payload).unwrap();
    assert_eq!(err.code, "protocol_mismatch");
    assert!(client.close_and_wait());
}

#[test]
fn stdio_fs_tx_bundle_and_consistent_barrier() {
    let home = tempfile::tempdir().unwrap();
    fs::create_dir_all(home.path().join("workspace/alpha")).unwrap();
    fs::create_dir_all(home.path().join("workspace/beta")).unwrap();
    fs::create_dir_all(home.path().join(".codex/skills/my-skill")).unwrap();
    fs::write(
        home.path().join(".codex/skills/my-skill/SKILL.md"),
        "---\nname: my-skill\n---\nHello skill\n",
    )
    .unwrap();
    fs::create_dir_all(home.path().join(".claude/agents")).unwrap();
    fs::write(home.path().join(".claude/agents/reviewer.md"), "# Reviewer\n").unwrap();

    let mut client = AgentClient::spawn(home.path());
    client.handshake();

    // fs.list_dirs with truncation
    let (meta, _) = client
        .call(
            "fs.list_dirs",
            serde_json::json!({ "parent": "$HOME/workspace", "limit": 1 }),
            &[],
        )
        .unwrap();
    let listed: ListDirsResult = serde_json::from_value(meta).unwrap();
    assert_eq!(listed.items.len(), 1);
    assert!(listed.truncated);

    // fs.create_dir direct child succeeds; missing parent fails with directory_missing
    client
        .call(
            "fs.create_dir",
            serde_json::json!({ "path": "$HOME/workspace/gamma" }),
            &[],
        )
        .unwrap();
    assert!(home.path().join("workspace/gamma").is_dir());
    let missing_parent = client
        .call(
            "fs.create_dir",
            serde_json::json!({ "path": "$HOME/workspace/nope/child" }),
            &[],
        )
        .unwrap_err();
    assert_eq!(missing_parent.code, "directory_missing");

    // tx.commit with raw binary payload (including non-UTF8 bytes, zero Base64!)
    let raw_bin: Vec<u8> = (0u8..=255u8).collect();
    let json_doc = br#"{"hello":"world"}"#;
    let mut tx_body = Vec::new();
    tx_body.extend_from_slice(&raw_bin);
    tx_body.extend_from_slice(json_doc);
    let (commit_meta, _) = client
        .call(
            "tx.commit",
            serde_json::json!({
                "targetId": "t-1",
                "targetRevision": 3,
                "identity": "u@h:22",
                "items": [
                    {
                        "path": "$HOME/.cliora/bin.dat",
                        "expectedBefore": "missing",
                        "remove": false,
                        "byteOffset": 0,
                        "byteLen": raw_bin.len()
                    },
                    {
                        "path": "$HOME/.cliora/library.json",
                        "expectedBefore": "missing",
                        "remove": false,
                        "byteOffset": raw_bin.len(),
                        "byteLen": json_doc.len()
                    }
                ]
            }),
            &tx_body,
        )
        .unwrap();
    let committed: TxCommitResult = serde_json::from_value(commit_meta).unwrap();
    assert_eq!(committed.receipt.outcome, "committed");

    // fs.read_file returns exact raw binary payload without Base64
    let (read_meta, read_bin) = client
        .call(
            "fs.read_file",
            serde_json::json!({ "path": "$HOME/.cliora/bin.dat" }),
            &[],
        )
        .unwrap();
    let read_res: ReadFileResult = serde_json::from_value(read_meta).unwrap();
    assert!(!read_res.missing);
    assert_eq!(read_res.size, 256);
    assert_eq!(read_res.sha256, digest_hex(&raw_bin));
    assert_eq!(read_bin, raw_bin);

    // fs.bundle_read reads files + skill_md scan + glob_ext scan in ONE RPC
    let (bundle_meta, bundle_bin) = client
        .call(
            "fs.bundle_read",
            serde_json::json!({
                "consistent": true,
                "files": [
                    { "key": "lib", "path": "$HOME/.cliora/library.json", "rejectSymlink": true, "checkAncestors": true },
                    { "key": "absent", "path": "$HOME/.cliora/missing.json" }
                ],
                "scans": [
                    { "key": "skills", "root": "$HOME/.codex/skills", "mode": "skill_md" },
                    { "key": "agents", "root": "$HOME/.claude/agents", "mode": "glob_ext", "extension": "md" }
                ]
            }),
            &[],
        )
        .unwrap();
    let bundle: BundleReadResult = serde_json::from_value(bundle_meta).unwrap();
    assert_eq!(bundle.files[0].status, "ok");
    assert_eq!(
        &bundle_bin[bundle.files[0].byte_offset..bundle.files[0].byte_offset + bundle.files[0].byte_len],
        json_doc
    );
    assert_eq!(bundle.files[1].status, "missing");
    assert_eq!(bundle.scans[0].entries.len(), 1);
    assert_eq!(bundle.scans[0].entries[0].path, "$HOME/.codex/skills/my-skill/SKILL.md");
    assert_eq!(bundle.scans[1].entries.len(), 1);

    // tx.list_receipts and tx.inspect rollback restores both files back to missing
    let (list_meta, _) = client
        .call("tx.list_receipts", serde_json::json!({ "targetId": "t-1" }), &[])
        .unwrap();
    let listed_tx: TxListResult = serde_json::from_value(list_meta).unwrap();
    assert_eq!(listed_tx.receipts.len(), 1);

    let (inspect_meta, _) = client
        .call(
            "tx.inspect",
            serde_json::json!({
                "id": committed.receipt.id,
                "targetId": "t-1",
                "targetRevision": 3,
                "identity": "u@h:22",
                "rollback": true
            }),
            &[],
        )
        .unwrap();
    let inspected: TxInspectResult = serde_json::from_value(inspect_meta).unwrap();
    assert_eq!(inspected.receipt.outcome, "rolled_back");
    assert!(!home.path().join(".cliora/bin.dat").exists());
    assert!(!home.path().join(".cliora/library.json").exists());

    assert!(client.close_and_wait());
}

#[test]
fn stdio_upload_non_overwriting_claim_exhaustion_and_recycle() {
    let home = tempfile::tempdir().unwrap();
    let project = home.path().join("proj");
    fs::create_dir_all(&project).unwrap();
    let project_str = project.to_string_lossy().into_owned();

    let mut client = AgentClient::spawn(home.path());
    client.handshake();

    // Put two colliding files with the same name -> claim produces `doc.txt` and `doc-1.txt`
    let mut body = Vec::new();
    body.extend_from_slice(b"first");
    body.extend_from_slice(b"second");
    let (meta, _) = client
        .call(
            "upload.put_batch",
            serde_json::json!({
                "projectPath": project_str,
                "files": [
                    { "fileName": "doc.txt", "byteOffset": 0, "byteLen": 5 },
                    { "fileName": "doc.txt", "byteOffset": 5, "byteLen": 6 }
                ]
            }),
            &body,
        )
        .unwrap();
    let expected_suffix = |name: &str| {
        let sep = std::path::MAIN_SEPARATOR;
        format!("{sep}.cliora{sep}uploads{sep}{name}")
    };
    let batch: UploadBatchResult = serde_json::from_value(meta).unwrap();
    assert_eq!(batch.landed.len(), 2);
    assert!(batch.landed[0].remote_path.ends_with(&expected_suffix("doc.txt")));
    assert!(batch.landed[1].remote_path.ends_with(&expected_suffix("doc-1.txt")));
    assert_eq!(fs::read(&batch.landed[0].remote_path).unwrap(), b"first");
    assert_eq!(fs::read(&batch.landed[1].remote_path).unwrap(), b"second");

    // Streaming write_chunk + claim_batch works for large/chunked uploads
    client
        .call(
            "upload.write_chunk",
            serde_json::json!({
                "projectPath": project_str,
                "tempName": ".cliora-upload-chunktest01",
                "offset": 0,
                "truncate": true
            }),
            b"hello ",
        )
        .unwrap();
    client
        .call(
            "upload.write_chunk",
            serde_json::json!({
                "projectPath": project_str,
                "tempName": ".cliora-upload-chunktest01",
                "offset": 6,
                "truncate": false
            }),
            b"stream",
        )
        .unwrap();
    let (claimed_meta, _) = client
        .call(
            "upload.claim_batch",
            serde_json::json!({
                "projectPath": project_str,
                "entries": [{ "tempName": ".cliora-upload-chunktest01", "fileName": "doc.txt" }]
            }),
            &[],
        )
        .unwrap();
    let claimed: UploadBatchResult = serde_json::from_value(claimed_meta).unwrap();
    assert!(claimed.landed[0].remote_path.ends_with(&expected_suffix("doc-2.txt")));
    assert_eq!(fs::read(&claimed.landed[0].remote_path).unwrap(), b"hello stream");

    // Pre-fill all 64 candidates for `full.txt` -> exhaustion returns error with landed temp path!
    let uploads_dir = project.join(".cliora/uploads");
    fs::write(uploads_dir.join("full.txt"), b"x").unwrap();
    for i in 1..64 {
        fs::write(uploads_dir.join(format!("full-{i}.txt")), b"x").unwrap();
    }
    let taken_err = client
        .call(
            "upload.put_batch",
            serde_json::json!({
                "projectPath": project_str,
                "files": [{ "fileName": "full.txt", "byteOffset": 0, "byteLen": 3 }]
            }),
            b"abc",
        )
        .unwrap_err();
    assert_eq!(taken_err.code, "upload_name_taken");
    let residue = taken_err
        .data
        .as_ref()
        .and_then(|d| d.get("landed"))
        .and_then(|v| v.as_array())
        .unwrap();
    assert_eq!(residue.len(), 1);
    let temp_residue = residue[0].get("remotePath").unwrap().as_str().unwrap();
    assert!(std::path::Path::new(temp_residue).exists());

    // Recycle only the recorded files; unrecorded `full*.txt` stays intact and dir stays non-empty
    let recycle_paths = vec![
        batch.landed[0].remote_path.clone(),
        batch.landed[1].remote_path.clone(),
        claimed.landed[0].remote_path.clone(),
        temp_residue.to_owned(),
    ];
    let (rec_meta, _) = client
        .call(
            "upload.recycle",
            serde_json::json!({ "paths": recycle_paths }),
            &[],
        )
        .unwrap();
    let rec: RecycleResult = serde_json::from_value(rec_meta).unwrap();
    assert_eq!(rec.removed, 4);
    assert!(uploads_dir.join("full.txt").exists());

    assert!(client.close_and_wait());
}

#[test]
fn stdio_history_presence_and_export_e2e() {
    let home = tempfile::tempdir().unwrap();
    let root = home.path().join(".local/share/opencode");
    fs::create_dir_all(&root).unwrap();
    let db = Connection::open(root.join("opencode.db")).unwrap();
    db.execute_batch(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, time_updated INTEGER);
         CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, body TEXT);
         INSERT INTO session_v2 VALUES ('s1', 'First Session', 100);
         INSERT INTO session_message VALUES ('m1', 's1', 'hello world');",
    )
    .unwrap();

    let mut client = AgentClient::spawn(home.path());
    client.handshake();

    let (pres_meta, _) = client
        .call(
            "history.presence",
            serde_json::json!({
                "sources": [
                    { "id": "opencode", "alternatives": [".local/share/opencode"] },
                    { "id": "missing", "alternatives": [".missing/history"] }
                ]
            }),
            &[],
        )
        .unwrap();
    let pres: HistoryPresenceResult = serde_json::from_value(pres_meta).unwrap();
    assert_eq!(pres.present.get("opencode"), Some(&true));
    assert_eq!(pres.present.get("missing"), Some(&false));

    let layout = serde_json::json!({
        "relative": ".local/share/opencode",
        "fallbacks": [],
        "pinned": [],
        "sessions": ["opencode.db"],
        "companion": null,
        "order": "mtime_desc",
        "sqlite": {
            "index": "opencode.db",
            "tables": [
                {
                    "name": "session_v2",
                    "query": "SELECT id, title, time_updated FROM session_v2 ORDER BY time_updated DESC LIMIT :limit",
                    "required_columns": ["id", "title"],
                    "id": "id",
                    "link": null
                },
                {
                    "name": "session_message",
                    "query": "",
                    "required_columns": ["session_id"],
                    "id": null,
                    "link": "session_id"
                }
            ],
            "files": [],
            "file_tables": []
        },
        "catalogs": []
    });

    let (exp_meta, exp_bin) = client
        .call(
            "history.export",
            serde_json::json!({ "layout": layout, "previous": "" }),
            &[],
        )
        .unwrap();
    let exp: HistoryExportResult = serde_json::from_value(exp_meta).unwrap();
    assert_eq!(exp.status, "exported");
    let mut raw = Vec::new();
    GzDecoder::new(exp_bin.as_slice()).read_to_end(&mut raw).unwrap();
    assert!(raw.starts_with(b"F\n.local/share/opencode/opencode.db\n"));
    assert!(raw.ends_with(b"Z\n"));

    // Unchanged fast-path returns zero binary bytes
    let (hot_meta, hot_bin) = client
        .call(
            "history.export",
            serde_json::json!({ "layout": layout, "previous": exp.fingerprint }),
            &[],
        )
        .unwrap();
    let hot: HistoryExportResult = serde_json::from_value(hot_meta).unwrap();
    assert_eq!(hot.status, "unchanged");
    assert!(hot_bin.is_empty());

    assert!(client.close_and_wait());
}

#[test]
fn cancel_token_protects_commit_phase_from_cancellation() {
    let token = crate::server::CancelToken::new();
    token.enter_commit_phase();
    token.cancel();
    assert!(!token.is_cancelled());
    assert!(token.check().is_ok());
}

#[test]
fn stdio_consistent_bundle_read_blocks_on_unsettled_tx_and_rejects_symlink_skill_root() {
    let home = tempfile::tempdir().unwrap();
    let tx_id = uuid::Uuid::new_v4().to_string();
    let active_dir = home.path().join(".cliora/transactions/active").join(&tx_id);
    fs::create_dir_all(&active_dir).unwrap();
    fs::write(
        active_dir.join("receipt"),
        format!("cliora-tx-v1\n{tx_id}\nu@h:22\n1\ncommitting\n"),
    )
    .unwrap();

    let mut client = AgentClient::spawn(home.path());
    client.handshake();

    let err = client
        .call(
            "fs.bundle_read",
            serde_json::json!({
                "consistent": true,
                "files": [{ "key": "lib", "path": "$HOME/.cliora/library.json" }]
            }),
            &[],
        )
        .unwrap_err();
    assert_eq!(err.code, "unsettled_transaction");

    // Remove active dir, verify symlink skill root is rejected with directory_access
    fs::remove_dir_all(&active_dir).unwrap();
    #[cfg(unix)]
    {
        let outside = tempfile::tempdir().unwrap();
        fs::create_dir_all(home.path().join(".codex")).unwrap();
        std::os::unix::fs::symlink(outside.path(), home.path().join(".codex/skills")).unwrap();
        let sym_err = client
            .call(
                "fs.bundle_read",
                serde_json::json!({
                    "consistent": true,
                    "scans": [{ "key": "skills", "root": "$HOME/.codex/skills", "mode": "skill_md" }]
                }),
                &[],
            )
            .unwrap_err();
        assert_eq!(sym_err.code, "directory_access");
    }

    assert!(client.close_and_wait());
}

#[test]
fn stdio_history_file_layout_enforces_session_cap_and_copies_companion() {
    let home = tempfile::tempdir().unwrap();
    let root = home.path().join(".claude/projects/demo");
    fs::create_dir_all(&root).unwrap();
    for i in 0..65 {
        let name = format!("2026-11-{i:03}.jsonl");
        fs::write(root.join(&name), format!("{{\"id\":{i}}}\n")).unwrap();
    }
    // Companion directory next to the newest transcript (`2026-11-064`)
    let comp = root.join("2026-11-064/subagents");
    fs::create_dir_all(&comp).unwrap();
    fs::write(comp.join("agent-1.jsonl"), "{\"sub\":true}\n").unwrap();

    let mut client = AgentClient::spawn(home.path());
    client.handshake();

    let layout = serde_json::json!({
        "relative": ".claude/projects",
        "fallbacks": [],
        "pinned": [],
        "sessions": ["*.jsonl"],
        "companion": "subagents",
        "order": "path_desc",
        "sqlite": null,
        "catalogs": []
    });
    let (meta, bin) = client
        .call(
            "history.export",
            serde_json::json!({ "layout": layout, "previous": "" }),
            &[],
        )
        .unwrap();
    let exp: HistoryExportResult = serde_json::from_value(meta).unwrap();
    assert_eq!(exp.status, "exported");
    let mut raw = Vec::new();
    GzDecoder::new(bin.as_slice()).read_to_end(&mut raw).unwrap();
    let text = String::from_utf8_lossy(&raw);
    // 60 newest sessions (005..064) + 1 companion = 61 entries; oldest (000..004) excluded
    assert!(text.contains(".claude/projects/demo/2026-11-064.jsonl"));
    assert!(text.contains(".claude/projects/demo/2026-11-064/subagents/agent-1.jsonl"));
    assert!(!text.contains(".claude/projects/demo/2026-11-000.jsonl"));

    assert!(client.close_and_wait());
}

#[test]
fn stdio_oversized_response_returns_limit_exceeded_without_hanging_and_exec_uses_binary_payload() {
    let home = tempfile::tempdir().unwrap();
    let many_dir = home.path().join("many");
    fs::create_dir_all(&many_dir).unwrap();
    let long_prefix = "x".repeat(120);
    for i in 0..200 {
        fs::write(many_dir.join(format!("{long_prefix}-{i:03}.md")), b"").unwrap();
    }

    let mut client = AgentClient::spawn(home.path());
    client.handshake();

    // 1. Small request (~10 KiB) whose response JSON metadata exceeds MAX_RPC_JSON_LEN (4 MiB):
    // 100 scans x 200 entries x ~450 bytes JSON ~= 9 MiB metadata.
    let scans: Vec<serde_json::Value> = (0..100)
        .map(|i| {
            serde_json::json!({
                "key": format!("scan-{i}"),
                "root": "$HOME/many",
                "mode": "glob_ext",
                "extension": "md",
                "maxEntries": 256
            })
        })
        .collect();
    let err = client
        .call("fs.bundle_read", serde_json::json!({ "scans": scans }), &[])
        .unwrap_err();
    assert_eq!(err.code, "limit_exceeded");

    // 2. Connection remains healthy and serves subsequent requests normally.
    let (probe_meta, _) = client.call("sys.probe", serde_json::json!({}), &[]).unwrap();
    let probe: SysProbeResult = serde_json::from_value(probe_meta).unwrap();
    assert_eq!(probe.protocol, PROTOCOL_VERSION);

    // 3. cli.exec_owned separates stdout and stderr cleanly in binary payload.
    let cmd = if cfg!(windows) {
        "[Console]::Out.Write('out-ok'); [Console]::Error.Write('err-ok')"
    } else {
        "printf 'out-ok'; printf 'err-ok' >&2"
    };
    let (exec_meta, exec_bin) = client
        .call(
            "cli.exec_owned",
            serde_json::json!({ "shellCommand": cmd, "timeoutMs": if cfg!(windows) { 15_000 } else { 5_000 } }),
            &[],
        )
        .unwrap();
    let exec_res: ExecOwnedResult = serde_json::from_value(exec_meta).unwrap();
    let (stdout, stderr) = exec_res.split_output(&exec_bin).unwrap();
    assert_eq!(
        exec_res.exit_code,
        0,
        "timed_out={} stdout={:?} stderr={:?}",
        exec_res.timed_out,
        String::from_utf8_lossy(stdout),
        String::from_utf8_lossy(stderr),
    );
    assert_eq!(stdout, b"out-ok");
    assert_eq!(stderr, b"err-ok");

    assert!(client.close_and_wait());
}
