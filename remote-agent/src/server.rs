//! Full-duplex multiplexed frame server with bounded thread pool,
//! per-request cancellation, heartbeat, and graceful stdin EOF shutdown.

use std::collections::{HashMap, VecDeque};
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::thread;

use crate::paths::HostEnv;
use crate::protocol::{
    decode_rpc_payload, read_frame, write_frame, Frame, FrameKind, HelloMessage, RpcError,
    RpcRequestMeta, RpcResponse, PROTOCOL_VERSION,
};
use crate::{cli_ops, fs_ops, history, sys, tx, upload};

pub const DEFAULT_WORKER_THREADS: usize = 12;
const MAX_QUEUED_REQUESTS: usize = 64;
const MAX_QUEUED_BYTES: usize = 2 * crate::protocol::MAX_FRAME_PAYLOAD;

#[derive(Clone, Debug)]
pub struct CancelToken {
    cancelled: Arc<AtomicBool>,
    in_commit: Arc<AtomicBool>,
}

impl Default for CancelToken {
    fn default() -> Self {
        Self::new()
    }
}

impl CancelToken {
    pub fn new() -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            in_commit: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn cancel(&self) {
        if !self.in_commit.load(Ordering::Acquire) {
            self.cancelled.store(true, Ordering::Release);
        }
    }

    pub fn enter_commit_phase(&self) {
        self.in_commit.store(true, Ordering::Release);
    }

    pub fn is_in_commit_phase(&self) -> bool {
        self.in_commit.load(Ordering::Acquire)
    }

    pub fn is_cancelled(&self) -> bool {
        !self.in_commit.load(Ordering::Acquire) && self.cancelled.load(Ordering::Acquire)
    }

    pub fn check(&self) -> Result<(), RpcError> {
        if self.is_cancelled() {
            Err(RpcError::cancelled())
        } else {
            Ok(())
        }
    }
}

#[derive(Clone, Debug)]
pub struct ServerConfig {
    pub workers: usize,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            workers: DEFAULT_WORKER_THREADS,
        }
    }
}

struct WorkItem {
    req_id: u64,
    payload: Vec<u8>,
    cancel: CancelToken,
}

#[derive(Default)]
struct QueueState {
    items: VecDeque<WorkItem>,
    bytes: usize,
    closed: bool,
}

impl QueueState {
    fn enqueue(&mut self, item: WorkItem) -> bool {
        if self.items.len() >= MAX_QUEUED_REQUESTS || item.payload.len() > MAX_QUEUED_BYTES - self.bytes {
            return false;
        }
        self.bytes += item.payload.len();
        self.items.push_back(item);
        true
    }

    fn pop(&mut self) -> Option<WorkItem> {
        let work = self.items.pop_front()?;
        self.bytes -= work.payload.len();
        Some(work)
    }
}

pub fn run_stdio(env: HostEnv, config: ServerConfig) -> io::Result<()> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    run_stream(env, config, stdin.lock(), stdout)
}

pub fn run_stream<R, W>(
    env: HostEnv,
    config: ServerConfig,
    reader: R,
    writer: W,
) -> io::Result<()>
where
    R: Read,
    W: Write + Send + 'static,
{
    let mut reader = BufReader::new(reader);

    // 1. Handshake: expect HELLO frame first.
    let hello_frame = match read_frame(&mut reader)? {
        Some(frame) => frame,
        None => return Ok(()),
    };
    let mut writer = BufWriter::new(writer);
    if hello_frame.kind != FrameKind::Hello {
        let err = Frame::rpc_err(
            hello_frame.req_id,
            &RpcError::new("handshake_failed", "Expected HELLO frame"),
        )?;
        let _ = write_frame(&mut writer, &err);
        let _ = writer.flush();
        return Ok(());
    }
    let hello: HelloMessage = match serde_json::from_slice(&hello_frame.payload) {
        Ok(msg) => msg,
        Err(error) => {
            let err = Frame::rpc_err(
                hello_frame.req_id,
                &RpcError::new("handshake_failed", format!("Invalid HELLO payload: {error}")),
            )?;
            let _ = write_frame(&mut writer, &err);
            let _ = writer.flush();
            return Ok(());
        }
    };
    if hello.protocol != PROTOCOL_VERSION {
        let err = Frame::rpc_err(
            hello_frame.req_id,
            &RpcError::new(
                "protocol_mismatch",
                format!(
                    "Unsupported protocol version {} (expected {PROTOCOL_VERSION})",
                    hello.protocol
                ),
            ),
        )?;
        let _ = write_frame(&mut writer, &err);
        let _ = writer.flush();
        return Ok(());
    }
    let welcome = sys::build_welcome(&env);
    let welcome_frame = Frame::json(FrameKind::Welcome, hello_frame.req_id, &welcome)?;
    write_frame(&mut writer, &welcome_frame)?;
    writer.flush()?;

    // 2. Spawn dedicated single writer thread so concurrent workers never interleave frames.
    // A slow SSH reader applies backpressure to workers producing large replies.
    let (tx_out, rx_out) = mpsc::sync_channel::<Frame>(1);
    let writer_handle = thread::spawn(move || -> io::Result<()> {
        while let Ok(frame) = rx_out.recv() {
            if write_frame(&mut writer, &frame).is_err() {
                break;
            }
            // Drain any immediately ready frames before flushing.
            while let Ok(next) = rx_out.try_recv() {
                if write_frame(&mut writer, &next).is_err() {
                    return Ok(());
                }
            }
            if writer.flush().is_err() {
                break;
            }
        }
        let _ = writer.flush();
        Ok(())
    });

    // 3. Spawn bounded worker thread pool.
    let env = Arc::new(env);
    let inflight: Arc<Mutex<HashMap<u64, CancelToken>>> = Arc::new(Mutex::new(HashMap::new()));
    let queue = Arc::new((
        Mutex::new(QueueState::default()),
        Condvar::new(),
    ));

    let worker_count = config.workers.clamp(1, 32);
    let mut workers = Vec::with_capacity(worker_count);
    for _ in 0..worker_count {
        let env = Arc::clone(&env);
        let inflight = Arc::clone(&inflight);
        let queue = Arc::clone(&queue);
        let tx_out = tx_out.clone();
        workers.push(thread::spawn(move || {
            worker_loop(env, inflight, queue, tx_out);
        }));
    }

    // 4. Main frame reader loop.
    loop {
        match read_frame(&mut reader) {
            Ok(Some(frame)) => match frame.kind {
                FrameKind::Ping => {
                    let _ = tx_out.send(Frame::new(FrameKind::Pong, frame.req_id, frame.payload));
                }
                FrameKind::Pong => {}
                FrameKind::Cancel => {
                    let guard = inflight.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(token) = guard.get(&frame.req_id) {
                        token.cancel();
                    }
                }
                FrameKind::Req => {
                    let token = CancelToken::new();
                    let inserted = {
                        let mut guard = inflight.lock().unwrap_or_else(|e| e.into_inner());
                        if let std::collections::hash_map::Entry::Vacant(entry) =
                            guard.entry(frame.req_id)
                        {
                            entry.insert(token.clone());
                            true
                        } else {
                            false
                        }
                    };
                    if !inserted {
                        if let Ok(err) = Frame::rpc_err(
                            frame.req_id,
                            &RpcError::new("duplicate_req_id", "Duplicate in-flight req_id"),
                        ) {
                            let _ = tx_out.send(err);
                        }
                        continue;
                    }
                    let (lock, cvar) = &*queue;
                    let queued = lock.lock().unwrap_or_else(|e| e.into_inner()).enqueue(WorkItem {
                        req_id: frame.req_id,
                        payload: frame.payload,
                        cancel: token,
                    });
                    if queued {
                        cvar.notify_one();
                    } else {
                        inflight.lock().unwrap_or_else(|e| e.into_inner()).remove(&frame.req_id);
                        let error = RpcError::new("busy", "Remote agent request queue is full");
                        let _ = tx_out.send(encode_error_frame(frame.req_id, &error));
                    }
                }
                FrameKind::Hello => {
                    if let Ok(err) = Frame::rpc_err(
                        frame.req_id,
                        &RpcError::new("invalid_request", "Unexpected duplicate HELLO"),
                    ) {
                        let _ = tx_out.send(err);
                    }
                }
                FrameKind::Welcome | FrameKind::Res | FrameKind::Err => {}
            },
            Ok(None) => {
                // Clean stdin EOF: cancel non-committing reads, wait for in-flight writes to settle.
                break;
            }
            Err(error) => {
                eprintln!("cliora-remote-agent: stdin read error: {error}");
                break;
            }
        }
    }

    // 5. Graceful shutdown: cancel all read-only in-flight work; committing writes finish intact.
    {
        let guard = inflight.lock().unwrap_or_else(|e| e.into_inner());
        for token in guard.values() {
            token.cancel();
        }
    }
    {
        let (lock, cvar) = &*queue;
        let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
        state.closed = true;
        cvar.notify_all();
    }
    for handle in workers {
        let _ = handle.join();
    }
    drop(tx_out);
    let _ = writer_handle.join();
    Ok(())
}

fn worker_loop(
    env: Arc<HostEnv>,
    inflight: Arc<Mutex<HashMap<u64, CancelToken>>>,
    queue: Arc<(Mutex<QueueState>, Condvar)>,
    tx_out: mpsc::SyncSender<Frame>,
) {
    loop {
        let item = {
            let (lock, cvar) = &*queue;
            let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
            loop {
                if let Some(work) = state.pop() {
                    break Some(work);
                }
                if state.closed {
                    break None;
                }
                state = cvar.wait(state).unwrap_or_else(|e| e.into_inner());
            }
        };
        let Some(work) = item else {
            break;
        };

        let response_frame = execute_work(&env, &work);
        {
            let mut guard = inflight.lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(&work.req_id);
        }
        drop(work);
        let _ = tx_out.send(response_frame);
    }
}

fn encode_response_frame(req_id: u64, resp: &RpcResponse) -> Frame {
    match Frame::rpc_res(req_id, &resp.meta, &resp.binary) {
        Ok(frame) => frame,
        Err(error) => encode_error_frame(
            req_id,
            &RpcError::new(
                "limit_exceeded",
                format!("RPC response exceeds frame limits: {error}"),
            ),
        ),
    }
}

fn encode_error_frame(req_id: u64, err: &RpcError) -> Frame {
    if let Ok(frame) = Frame::rpc_err(req_id, err) {
        return frame;
    }
    let code = if err.code.is_empty() {
        "internal".to_owned()
    } else {
        err.code.chars().take(64).collect()
    };
    let message: String = err.message.chars().take(512).collect();
    let fallback = RpcError::new(code, message);
    Frame::rpc_err(req_id, &fallback).unwrap_or_else(|_| {
        Frame::new(
            FrameKind::Err,
            req_id,
            br#"{"code":"internal","message":"Response encoding failed"}"#.to_vec(),
        )
    })
}

fn execute_work(env: &HostEnv, work: &WorkItem) -> Frame {
    if work.cancel.is_cancelled() {
        return encode_error_frame(work.req_id, &RpcError::cancelled());
    }
    let (meta_bytes, binary) = match decode_rpc_payload(&work.payload) {
        Ok(parts) => parts,
        Err(error) => {
            return encode_error_frame(
                work.req_id,
                &RpcError::invalid_request(format!("Invalid RPC frame payload: {error}")),
            );
        }
    };
    let req: RpcRequestMeta = match serde_json::from_slice(meta_bytes) {
        Ok(req) => req,
        Err(error) => {
            return encode_error_frame(
                work.req_id,
                &RpcError::invalid_request(format!("Invalid RPC JSON metadata: {error}")),
            );
        }
    };

    match dispatch_rpc(env, &req.method, req.params, binary, &work.cancel) {
        Ok(resp) => encode_response_frame(work.req_id, &resp),
        Err(err) => encode_error_frame(work.req_id, &err),
    }
}

pub fn dispatch_rpc(
    env: &HostEnv,
    method: &str,
    params: serde_json::Value,
    binary: &[u8],
    cancel: &CancelToken,
) -> Result<RpcResponse, RpcError> {
    match method {
        "sys.probe" => sys::handle_probe(env, params),
        "session.capabilities" => RpcResponse::json(serde_json::json!({"version":1,"catalog":true})),
        "session.write_text" => crate::session::write_text(params,binary),
        "session.presence" => crate::session::presence(env,params,cancel),
        "session.list" => crate::session::list(env),
        "fs.list_dirs" => fs_ops::handle_list_dirs(env, params, cancel),
        "fs.create_dir" => fs_ops::handle_create_dir(env, params),
        "fs.read_file" => fs_ops::handle_read_file(env, params, cancel),
        "fs.bundle_read" => fs_ops::handle_bundle_read(env, params, cancel),
        "tx.commit" => tx::handle_commit(env, params, binary, cancel),
        "tx.list_receipts" => tx::handle_list_receipts(env, params),
        "tx.inspect" => tx::handle_inspect(env, params, cancel),
        "cli.probe_batch" => cli_ops::handle_probe_batch(env, params, cancel),
        "cli.exec_owned" => cli_ops::handle_exec_owned(env, params, cancel),
        "history.presence" => history::handle_presence(env, params, cancel),
        "history.export" => history::handle_export(env, params, cancel),
        "upload.put_batch" => upload::handle_put_batch(env, params, binary),
        "upload.write_chunk" => upload::handle_write_chunk(env, params, binary),
        "upload.claim_batch" => upload::handle_claim_batch(env, params),
        "upload.recycle" => upload::handle_recycle(env, params),
        other => Err(RpcError::new(
            "unsupported_method",
            format!("Unsupported RPC method: {other}"),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{MAX_FRAME_PAYLOAD, MAX_RPC_JSON_LEN};

    #[test]
    fn queue_releases_byte_and_request_capacity_on_dequeue() {
        let item = || WorkItem { req_id: 1, payload: vec![0; 4], cancel: CancelToken::new() };
        let mut queue = QueueState::default();
        for _ in 0..MAX_QUEUED_REQUESTS {
            assert!(queue.enqueue(item()));
        }
        assert!(!queue.enqueue(item()));
        assert!(queue.pop().is_some());
        assert!(queue.enqueue(item()));
        assert_eq!(queue.bytes, 4 * MAX_QUEUED_REQUESTS);

        let mut queue = QueueState { bytes: MAX_QUEUED_BYTES - 4, ..QueueState::default() };
        assert!(queue.enqueue(item()));
        assert!(!queue.enqueue(item()));
        assert!(queue.pop().is_some());
        assert!(queue.enqueue(item()));
    }

    #[test]
    fn encode_response_frame_maps_oversized_meta_and_binary_to_limit_exceeded_err() {
        let huge_meta = RpcResponse {
            meta: serde_json::json!({ "blob": "a".repeat(MAX_RPC_JSON_LEN + 1024) }),
            binary: Vec::new(),
        };
        let frame = encode_response_frame(7, &huge_meta);
        assert_eq!(frame.kind, FrameKind::Err);
        assert_eq!(frame.req_id, 7);
        let err: RpcError = serde_json::from_slice(&frame.payload).unwrap();
        assert_eq!(err.code, "limit_exceeded");

        let huge_binary = RpcResponse {
            meta: serde_json::json!({ "ok": true }),
            binary: vec![0u8; MAX_FRAME_PAYLOAD],
        };
        let frame = encode_response_frame(8, &huge_binary);
        assert_eq!(frame.kind, FrameKind::Err);
        assert_eq!(frame.req_id, 8);
        let err: RpcError = serde_json::from_slice(&frame.payload).unwrap();
        assert_eq!(err.code, "limit_exceeded");
    }

    #[test]
    fn encode_error_frame_falls_back_when_error_data_exceeds_frame_limit() {
        let huge_err = RpcError::with_data(
            "upload_stage_failed",
            "boom",
            serde_json::json!({ "junk": "x".repeat(MAX_FRAME_PAYLOAD + 16) }),
        );
        let frame = encode_error_frame(9, &huge_err);
        assert_eq!(frame.kind, FrameKind::Err);
        assert_eq!(frame.req_id, 9);
        assert!(frame.payload.len() <= MAX_FRAME_PAYLOAD);
        let decoded: RpcError = serde_json::from_slice(&frame.payload).unwrap();
        assert_eq!(decoded.code, "upload_stage_failed");
        assert_eq!(decoded.message, "boom");
        assert!(decoded.data.is_none());
    }
}
