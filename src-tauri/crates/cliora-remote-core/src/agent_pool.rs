//! On-demand single-channel persistent SSH agent pool.
//!
//! Guarantees:
//! - Zero connections on startup: global pool is lazily allocated on first use
//!   and spawns no background threads until a host is actively connected.
//! - One persistent `ssh -T` channel per `target_identity(target)` with
//!   full-duplex `cliora-agent-v1` binary frame multiplexing.
//! - Immediate process-tree shutdown on target config/credential change,
//!   disable, or deletion (`disconnect_target`).
//! - Automatic idle eviction after 10 minutes of inactivity (only when zero
//!   requests are in flight) and automatic on-demand reconnect on subsequent use.
//! - Per-request `CANCEL` frames without disrupting other in-flight RPCs.
//! - Strict no-fallback boundary (R5): never falls back to legacy per-command SSH.

use std::collections::HashMap;
use std::io::{BufReader, BufWriter, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde::Serialize;

use super::agent_bootstrap::{
    self, BootstrappedChannel, ManagedProcess, OsFlavor,
};
use super::agent_protocol::{
    decode_rpc_payload, read_frame, write_frame, Frame, FrameKind, RpcError, RpcResponse,
    WelcomeMessage,
};
use super::agent_store::{AgentStoreConfig, AgentTarget};
use super::operations::{self, Context, Kind};
use super::{RemoteError, RemoteTarget};

pub const DEFAULT_IDLE_TIMEOUT: Duration = Duration::from_secs(600);
const REAPER_INTERVAL: Duration = Duration::from_secs(15);
const DEFAULT_CALL_TIMEOUT: Duration = Duration::from_secs(40);
const GRACEFUL_CLOSE_BUDGET: Duration = Duration::from_millis(200);

#[derive(Debug)]
pub enum AgentRpcFailure {
    Rpc(RpcError),
    Remote(RemoteError),
}

impl AgentRpcFailure {
    pub fn into_remote_error(self, context: &Context) -> RemoteError {
        match self {
            Self::Remote(error) => error,
            Self::Rpc(rpc) => map_rpc_error(context, rpc),
        }
    }
}

pub fn map_rpc_error(context: &Context, error: RpcError) -> RemoteError {
    match error.code.as_str() {
        "cancelled" => context.failure("cancelled", &error.message),
        "directory_missing" => context.failure("directory_missing", &error.message),
        "directory_type" => context.failure("directory_type", &error.message),
        "directory_access" => context.failure("directory_access", &error.message),
        "permission" => context.failure("permission", &error.message),
        "remote_path" => context.failure("remote_path", &error.message),
        "dependency" => context.failure("dependency", &error.message),
        "invalid_path" => RemoteError::InvalidPath,
        _ => RemoteError::Storage(error.message),
    }
}

enum CallOutcome {
    Response(RpcResponse),
    RpcErr(RpcError),
    Pong,
    TransportClosed(String),
}

struct PendingCall {
    result: Mutex<Option<CallOutcome>>,
    ready: Condvar,
}

impl PendingCall {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            result: Mutex::new(None),
            ready: Condvar::new(),
        })
    }

    fn deliver(&self, outcome: CallOutcome) {
        let mut guard = self.result.lock().unwrap_or_else(|e| e.into_inner());
        if guard.is_none() {
            *guard = Some(outcome);
            self.ready.notify_all();
        }
    }
}

enum RawCallError {
    TransportBeforeDispatch(String),
    TransportAfterDispatch(String),
    Rpc(RpcError),
    Context(RemoteError),
}

pub struct AgentConnection {
    target_id: String,
    identity: String,
    welcome: WelcomeMessage,
    flavor: OsFlavor,
    agent_target: Option<AgentTarget>,
    process: Arc<ManagedProcess>,
    tx_out: Mutex<Option<mpsc::Sender<Frame>>>,
    next_req_id: AtomicU64,
    pending: Arc<Mutex<HashMap<u64, Arc<PendingCall>>>>,
    closed: Arc<AtomicBool>,
    close_reason: Arc<Mutex<Option<String>>>,
    inflight: Arc<AtomicUsize>,
    last_used: Arc<Mutex<Instant>>,
    stderr_tail: Arc<Mutex<Vec<u8>>>,
    threads: Mutex<Vec<JoinHandle<()>>>,
}

struct InflightGuard<'a>(&'a AgentConnection);
impl Drop for InflightGuard<'_> {
    fn drop(&mut self) {
        self.0.inflight.fetch_sub(1, Ordering::AcqRel);
        *self.0.last_used.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
    }
}

impl AgentConnection {
    fn from_bootstrapped(
        target_id: String,
        identity: String,
        channel: BootstrappedChannel,
    ) -> Arc<Self> {
        let (tx_out, rx_out) = mpsc::channel::<Frame>();
        let pending: Arc<Mutex<HashMap<u64, Arc<PendingCall>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let closed = Arc::new(AtomicBool::new(false));
        let close_reason = Arc::new(Mutex::new(None));
        let inflight = Arc::new(AtomicUsize::new(0));
        let last_used = Arc::new(Mutex::new(Instant::now()));

        let stdin = agent_bootstrap::SshWriter {
            inner: channel.stdin,
            pause: channel.pace_bulk_writes.then_some(agent_bootstrap::RPC_BULK_PAUSE),
        };
        let stdout = channel.stdout;
        let stderr_tail = channel.stderr_tail;
        let process = channel.process;

        let writer_closed = closed.clone();
        let writer_reason = close_reason.clone();
        let writer_pending = pending.clone();
        let writer_handle = std::thread::spawn(move || {
            let mut writer = BufWriter::new(stdin);
            while let Ok(frame) = rx_out.recv() {
                if let Err(error) = write_frame(&mut writer, &frame) {
                    fail_all_pending(
                        &writer_closed,
                        &writer_reason,
                        &writer_pending,
                        format!("写入远端 Agent 帧失败：{error}"),
                    );
                    break;
                }
                while let Ok(next) = rx_out.try_recv() {
                    if let Err(error) = write_frame(&mut writer, &next) {
                        fail_all_pending(
                            &writer_closed,
                            &writer_reason,
                            &writer_pending,
                            format!("写入远端 Agent 帧失败：{error}"),
                        );
                        return;
                    }
                }
                if let Err(error) = writer.flush() {
                    fail_all_pending(
                        &writer_closed,
                        &writer_reason,
                        &writer_pending,
                        format!("刷新远端 Agent 通道失败：{error}"),
                    );
                    break;
                }
            }
            let _ = writer.flush();
            // Dropping `writer` closes child stdin so remote agent exits cleanly on EOF.
        });

        let reader_closed = closed.clone();
        let reader_reason = close_reason.clone();
        let reader_pending = pending.clone();
        let reader_last_used = last_used.clone();
        let reader_stderr = stderr_tail.clone();
        let reader_handle = std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            loop {
                match read_frame(&mut reader) {
                    Ok(Some(frame)) => {
                        *reader_last_used.lock().unwrap_or_else(|e| e.into_inner()) =
                            Instant::now();
                        match frame.kind {
                            FrameKind::Res => {
                                let waiter = reader_pending
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .remove(&frame.req_id);
                                if let Some(waiter) = waiter {
                                    match decode_rpc_payload(&frame.payload) {
                                        Ok((meta_bytes, binary)) => {
                                            match serde_json::from_slice::<serde_json::Value>(
                                                meta_bytes,
                                            ) {
                                                Ok(meta) => waiter.deliver(CallOutcome::Response(
                                                    RpcResponse {
                                                        meta,
                                                        binary: binary.to_vec(),
                                                    },
                                                )),
                                                Err(error) => waiter.deliver(CallOutcome::RpcErr(
                                                    RpcError {
                                                        code: "protocol_error".into(),
                                                        message: format!(
                                                            "解析远端 Agent 响应元数据失败：{error}"
                                                        ),
                                                        data: None,
                                                    },
                                                )),
                                            }
                                        }
                                        Err(error) => waiter.deliver(CallOutcome::RpcErr(RpcError {
                                            code: "protocol_error".into(),
                                            message: format!("解析远端 Agent 响应载荷失败：{error}"),
                                            data: None,
                                        })),
                                    }
                                }
                            }
                            FrameKind::Err => {
                                let waiter = reader_pending
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .remove(&frame.req_id);
                                if let Some(waiter) = waiter {
                                    let rpc_err = serde_json::from_slice::<RpcError>(&frame.payload)
                                        .unwrap_or_else(|_| RpcError {
                                            code: "protocol_error".into(),
                                            message: "远端 Agent 返回了无法解析的错误帧".into(),
                                            data: None,
                                        });
                                    waiter.deliver(CallOutcome::RpcErr(rpc_err));
                                }
                            }
                            FrameKind::Pong => {
                                let waiter = reader_pending
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .remove(&frame.req_id);
                                if let Some(waiter) = waiter {
                                    waiter.deliver(CallOutcome::Pong);
                                }
                            }
                            FrameKind::Ping
                            | FrameKind::Hello
                            | FrameKind::Welcome
                            | FrameKind::Req
                            | FrameKind::Cancel => {}
                        }
                    }
                    Ok(None) => {
                        let detail = stderr_detail(&reader_stderr, "远端 Agent 通道已关闭");
                        fail_all_pending(&reader_closed, &reader_reason, &reader_pending, detail);
                        break;
                    }
                    Err(error) => {
                        let detail = stderr_detail(
                            &reader_stderr,
                            &format!("读取远端 Agent 通道失败：{error}"),
                        );
                        fail_all_pending(&reader_closed, &reader_reason, &reader_pending, detail);
                        break;
                    }
                }
            }
        });

        let mut threads = vec![writer_handle, reader_handle];
        if let Some(stderr_handle) = channel.stderr_thread {
            threads.push(stderr_handle);
        }

        Arc::new(Self {
            target_id,
            identity,
            welcome: channel.welcome,
            flavor: channel.flavor,
            agent_target: channel.agent_target,
            process,
            tx_out: Mutex::new(Some(tx_out)),
            next_req_id: AtomicU64::new(1),
            pending,
            closed,
            close_reason,
            inflight,
            last_used,
            stderr_tail,
            threads: Mutex::new(threads),
        })
    }

    pub fn identity(&self) -> &str {
        &self.identity
    }

    pub fn welcome(&self) -> &WelcomeMessage {
        &self.welcome
    }

    pub fn flavor(&self) -> OsFlavor {
        self.flavor
    }

    pub fn agent_target(&self) -> Option<AgentTarget> {
        self.agent_target
    }

    pub fn pid(&self) -> u32 {
        self.process.pid()
    }

    pub fn is_alive(&self) -> bool {
        !self.closed.load(Ordering::Acquire) && !self.process.has_exited()
    }

    pub fn is_idle_for(&self, timeout: Duration) -> bool {
        self.inflight.load(Ordering::Acquire) == 0
            && self
                .last_used
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .elapsed()
                >= timeout
    }

    fn send_frame(&self, frame: Frame) -> Result<(), String> {
        let guard = self.tx_out.lock().unwrap_or_else(|e| e.into_inner());
        let Some(tx) = guard.as_ref() else {
            return Err(self.closed_message());
        };
        tx.send(frame).map_err(|_| self.closed_message())
    }

    fn closed_message(&self) -> String {
        self.close_reason
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .unwrap_or_else(|| stderr_detail(&self.stderr_tail, "远端 Agent 常驻通道已断开"))
    }

    fn send_cancel_best_effort(&self, req_id: u64) {
        if let Ok(guard) = self.tx_out.lock() {
            if let Some(tx) = guard.as_ref() {
                let _ = tx.send(Frame::cancel(req_id));
            }
        }
    }

    fn call_raw<P: Serialize>(
        self: &Arc<Self>,
        method: &str,
        params: &P,
        binary: &[u8],
        context: &Context,
    ) -> Result<RpcResponse, RawCallError> {
        context.check().map_err(RawCallError::Context)?;
        if !self.is_alive() {
            return Err(RawCallError::TransportBeforeDispatch(self.closed_message()));
        }

        self.inflight.fetch_add(1, Ordering::AcqRel);
        *self.last_used.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
        let _inflight = InflightGuard(self);

        let req_id = self.next_req_id.fetch_add(1, Ordering::Relaxed);
        let frame = Frame::rpc_req(req_id, method, params, binary).map_err(|error| {
            RawCallError::Context(context.failure("invalid_request", &error.to_string()))
        })?;

        let waiter = PendingCall::new();
        {
            let mut map = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            if self.closed.load(Ordering::Acquire) {
                return Err(RawCallError::TransportBeforeDispatch(self.closed_message()));
            }
            map.insert(req_id, waiter.clone());
        }

        let cancel_conn = Arc::downgrade(self);
        let cancel_waiter = waiter.clone();
        context.on_cancel(move || {
            if let Some(conn) = cancel_conn.upgrade() {
                conn.send_cancel_best_effort(req_id);
            }
            cancel_waiter.ready.notify_all();
        });

        if let Err(reason) = self.send_frame(frame) {
            self.pending
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&req_id);
            return Err(RawCallError::TransportBeforeDispatch(reason));
        }

        context.dispatched();

        let mut guard = waiter.result.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if let Some(outcome) = guard.take() {
                return match outcome {
                    CallOutcome::Response(res) => Ok(res),
                    CallOutcome::RpcErr(err) => Err(RawCallError::Rpc(err)),
                    CallOutcome::TransportClosed(reason) => {
                        Err(RawCallError::TransportAfterDispatch(reason))
                    }
                    CallOutcome::Pong => Err(RawCallError::TransportAfterDispatch(
                        "收到非预期 PONG 帧".into(),
                    )),
                };
            }
            if let Err(error) = context.check() {
                drop(guard);
                self.send_cancel_best_effort(req_id);
                self.pending
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&req_id);
                return Err(RawCallError::Context(error));
            }
            let wait = Duration::from_millis(15).min(context.remaining());
            guard = waiter
                .ready
                .wait_timeout(guard, wait)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
    }

    pub fn ping(self: &Arc<Self>, context: &Context) -> Result<(), RemoteError> {
        context.check()?;
        if !self.is_alive() {
            return Err(context.failure("connect", &self.closed_message()));
        }
        self.inflight.fetch_add(1, Ordering::AcqRel);
        let _inflight = InflightGuard(self);

        let req_id = self.next_req_id.fetch_add(1, Ordering::Relaxed);
        let waiter = PendingCall::new();
        {
            let mut map = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            if self.closed.load(Ordering::Acquire) {
                return Err(context.failure("connect", &self.closed_message()));
            }
            map.insert(req_id, waiter.clone());
        }
        if let Err(reason) = self.send_frame(Frame::ping(req_id, b"ping".to_vec())) {
            self.pending
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&req_id);
            return Err(context.failure("connect", &reason));
        }
        let mut guard = waiter.result.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if let Some(outcome) = guard.take() {
                return match outcome {
                    CallOutcome::Pong => Ok(()),
                    CallOutcome::TransportClosed(reason) => Err(context.failure("connect", &reason)),
                    CallOutcome::RpcErr(err) => Err(map_rpc_error(context, err)),
                    CallOutcome::Response(_) => Err(context.failure("connect", "收到非预期响应帧")),
                };
            }
            context.check()?;
            let wait = Duration::from_millis(15).min(context.remaining());
            guard = waiter
                .ready
                .wait_timeout(guard, wait)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
    }

    pub fn close(&self, graceful: bool) {
        fail_all_pending(
            &self.closed,
            &self.close_reason,
            &self.pending,
            "远端 Agent 常驻通道已关闭".into(),
        );
        // Dropping the sender closes stdin so remote agent sees clean EOF.
        let _ = self.tx_out.lock().unwrap_or_else(|e| e.into_inner()).take();
        if graceful {
            let _ = self.process.shutdown_gracefully(GRACEFUL_CLOSE_BUDGET);
        } else {
            let _ = self.process.terminate_and_reap();
        }
        let handles: Vec<JoinHandle<()>> = std::mem::take(
            &mut *self.threads.lock().unwrap_or_else(|e| e.into_inner()),
        );
        for handle in handles {
            let _ = handle.join();
        }
    }
}

impl Drop for AgentConnection {
    fn drop(&mut self) {
        self.close(false);
    }
}

fn stderr_detail(tail: &Arc<Mutex<Vec<u8>>>, fallback: &str) -> String {
    let text = String::from_utf8_lossy(&tail.lock().unwrap_or_else(|e| e.into_inner()))
        .trim()
        .to_owned();
    if text.is_empty() {
        fallback.to_owned()
    } else {
        text.chars().take(500).collect()
    }
}

fn fail_all_pending(
    closed: &Arc<AtomicBool>,
    close_reason: &Arc<Mutex<Option<String>>>,
    pending: &Arc<Mutex<HashMap<u64, Arc<PendingCall>>>>,
    reason: String,
) {
    closed.store(true, Ordering::Release);
    {
        let mut slot = close_reason.lock().unwrap_or_else(|e| e.into_inner());
        if slot.is_none() {
            *slot = Some(reason.clone());
        }
    }
    let waiters: Vec<Arc<PendingCall>> = pending
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .drain()
        .map(|(_, waiter)| waiter)
        .collect();
    for waiter in waiters {
        waiter.deliver(CallOutcome::TransportClosed(reason.clone()));
    }
}

struct ConnectingSlot {
    target_id: String,
    epoch: u64,
    connect_ctx: Arc<Context>,
    /// Why this connection failed, for the calls that waited for it.
    failure: Arc<Mutex<Option<RemoteError>>>,
}

/// The answer of a failed connection as `context`'s own error, when it says something about the
/// host. A caller that left or ran out of time says nothing about it, so the next one dials.
fn shared_failure(context: &Context, failure: &Mutex<Option<RemoteError>>) -> Option<RemoteError> {
    let error = failure.lock().unwrap_or_else(|e| e.into_inner()).clone()?;
    let RemoteError::Operation(failed) = error else { return Some(error) };
    if matches!(failed.reason.as_str(), "cancelled" | "timeout" | "identity" | "queue") {
        return None;
    }
    let mut error = context.failure_with_agent(&failed.reason, &failed.message, failed.agent_target, failed.release_url);
    if let RemoteError::Operation(own) = &mut error {
        own.exit_code = failed.exit_code;
    }
    Some(error)
}

enum SlotState {
    Connecting(ConnectingSlot),
    Connected(Arc<AgentConnection>),
}

struct PoolState {
    slots: HashMap<String, SlotState>,
    disconnect_epochs: HashMap<String, u64>,
    reaper_started: bool,
    stopped: bool,
}

pub struct AgentPool {
    state: Arc<(Mutex<PoolState>, Condvar)>,
    store_config: AgentStoreConfig,
    idle_timeout: Duration,
    ssh_binary_override: Option<String>,
}

impl Default for AgentPool {
    fn default() -> Self {
        Self::new(AgentStoreConfig::default(), DEFAULT_IDLE_TIMEOUT, None)
    }
}

impl AgentPool {
    /// Creates an empty pool with zero connections and zero background threads.
    pub fn new(
        store_config: AgentStoreConfig,
        idle_timeout: Duration,
        ssh_binary_override: Option<String>,
    ) -> Self {
        Self {
            state: Arc::new((
                Mutex::new(PoolState {
                    slots: HashMap::new(),
                    disconnect_epochs: HashMap::new(),
                    reaper_started: false,
                    stopped: false,
                }),
                Condvar::new(),
            )),
            store_config,
            idle_timeout,
            ssh_binary_override,
        }
    }

    pub fn store_config(&self) -> &AgentStoreConfig {
        &self.store_config
    }

    fn ssh_binary(&self) -> String {
        self.ssh_binary_override
            .clone()
            .or_else(|| std::env::var("CLIORA_SSH_BINARY").ok())
            .unwrap_or_else(|| "ssh".into())
    }

    fn ensure_reaper_started(&self) {
        let (lock, cvar) = &*self.state;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        if guard.reaper_started || guard.stopped {
            return;
        }
        guard.reaper_started = true;
        drop(guard);

        let state = Arc::clone(&self.state);
        let idle_timeout = self.idle_timeout;
        let tick = REAPER_INTERVAL.min(idle_timeout.max(Duration::from_millis(50)));
        std::thread::spawn(move || loop {
            let (lock, cvar) = &*state;
            let guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            if guard.stopped {
                break;
            }
            let (guard, _) = cvar
                .wait_timeout(guard, tick)
                .unwrap_or_else(|e| e.into_inner());
            if guard.stopped {
                break;
            }
            drop(guard);
            evict_idle_in_state(&state, idle_timeout);
        });
        cvar.notify_all();
    }

    pub fn active_count(&self) -> usize {
        let (lock, _) = &*self.state;
        lock.lock()
            .unwrap_or_else(|e| e.into_inner())
            .slots
            .values()
            .filter(|slot| matches!(slot, SlotState::Connected(conn) if conn.is_alive()))
            .count()
    }

    pub fn has_connection(&self, target: &RemoteTarget) -> bool {
        let identity = operations::target_identity(target);
        let (lock, _) = &*self.state;
        matches!(
            lock.lock()
                .unwrap_or_else(|e| e.into_inner())
                .slots
                .get(&identity),
            Some(SlotState::Connected(conn)) if conn.is_alive()
        )
    }

    fn get_or_connect(
        &self,
        target: &RemoteTarget,
        context: &Arc<Context>,
    ) -> Result<Arc<AgentConnection>, RemoteError> {
        let identity = operations::target_identity(target);
        let (lock, cvar) = &*self.state;

        let (start_epoch, connect_ctx);
        let failure = Arc::new(Mutex::new(None));
        let mut waited: Option<Arc<Mutex<Option<RemoteError>>>> = None;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            context.check()?;
            if guard.stopped {
                return Err(context.failure("cancelled", "远端连接池已关闭"));
            }
            if let Some(error) = waited.take().and_then(|failure| shared_failure(context, &failure)) {
                return Err(error);
            }
            match guard.slots.get(&identity) {
                Some(SlotState::Connected(conn)) if conn.is_alive() => {
                    return Ok(Arc::clone(conn));
                }
                Some(SlotState::Connected(_)) => {
                    let removed = guard.slots.remove(&identity);
                    start_epoch = guard.disconnect_epochs.get(&target.id).copied().unwrap_or(0);
                    connect_ctx = context.child(context.remaining());
                    guard.slots.insert(
                        identity.clone(),
                        SlotState::Connecting(ConnectingSlot {
                            target_id: target.id.clone(),
                            epoch: start_epoch,
                            connect_ctx: connect_ctx.clone(),
                            failure: failure.clone(),
                        }),
                    );
                    drop(guard);
                    if let Some(SlotState::Connected(dead)) = removed {
                        dead.close(false);
                    }
                    break;
                }
                Some(SlotState::Connecting(slot)) => {
                    waited = Some(slot.failure.clone());
                    let wait = Duration::from_millis(20).min(context.remaining());
                    guard = cvar
                        .wait_timeout(guard, wait)
                        .unwrap_or_else(|e| e.into_inner())
                        .0;
                }
                None => {
                    start_epoch = guard.disconnect_epochs.get(&target.id).copied().unwrap_or(0);
                    connect_ctx = context.child(context.remaining());
                    guard.slots.insert(
                        identity.clone(),
                        SlotState::Connecting(ConnectingSlot {
                            target_id: target.id.clone(),
                            epoch: start_epoch,
                            connect_ctx: connect_ctx.clone(),
                            failure: failure.clone(),
                        }),
                    );
                    drop(guard);
                    break;
                }
            }
        }

        // Guard ensures our `Connecting` placeholder is cleared if bootstrap fails or panics,
        // without removing a newer slot started after a concurrent disconnect.
        struct ConnectingGuard<'a> {
            state: &'a Arc<(Mutex<PoolState>, Condvar)>,
            identity: String,
            connect_ctx: Arc<Context>,
            armed: bool,
        }
        impl Drop for ConnectingGuard<'_> {
            fn drop(&mut self) {
                if self.armed {
                    let (lock, cvar) = &**self.state;
                    let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                    let is_ours = matches!(
                        guard.slots.get(&self.identity),
                        Some(SlotState::Connecting(slot))
                            if Arc::ptr_eq(&slot.connect_ctx, &self.connect_ctx)
                    );
                    if is_ours {
                        guard.slots.remove(&self.identity);
                    }
                    cvar.notify_all();
                }
            }
        }
        let mut connecting = ConnectingGuard {
            state: &self.state,
            identity: identity.clone(),
            connect_ctx: connect_ctx.clone(),
            armed: true,
        };

        let ssh_binary = self.ssh_binary();
        let channel = agent_bootstrap::bootstrap_channel(
            target,
            &self.store_config,
            &connect_ctx,
            &ssh_binary,
        )
        .inspect_err(|error| {
            *failure.lock().unwrap_or_else(|e| e.into_inner()) = Some(error.clone());
        })?;
        let conn = AgentConnection::from_bootstrapped(target.id.clone(), identity.clone(), channel);

        let inserted = {
            let (lock, cvar) = &*self.state;
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            let current_epoch = guard.disconnect_epochs.get(&target.id).copied().unwrap_or(0);
            let slot_is_ours = matches!(
                guard.slots.get(&identity),
                Some(SlotState::Connecting(slot))
                    if slot.epoch == start_epoch && Arc::ptr_eq(&slot.connect_ctx, &connect_ctx)
            );
            if guard.stopped || current_epoch != start_epoch || !slot_is_ours {
                if slot_is_ours {
                    guard.slots.remove(&identity);
                }
                connecting.armed = false;
                cvar.notify_all();
                let stopped = guard.stopped;
                let epoch_changed = current_epoch != start_epoch;
                drop(guard);
                if epoch_changed {
                    agent_bootstrap::forget_target_hints(&target.id);
                }
                conn.close(false);
                let msg = if stopped {
                    "远端连接池已关闭"
                } else {
                    "远端主机配置已变更或连接已断开"
                };
                return Err(context.failure("cancelled", msg));
            }
            guard
                .slots
                .insert(identity, SlotState::Connected(Arc::clone(&conn)));
            connecting.armed = false;
            cvar.notify_all();
            true
        };
        if inserted {
            self.ensure_reaper_started();
        }
        Ok(conn)
    }

    fn evict_connection_if_same(&self, identity: &str, conn: &Arc<AgentConnection>) {
        let removed = {
            let (lock, cvar) = &*self.state;
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            let same = matches!(
                guard.slots.get(identity),
                Some(SlotState::Connected(existing)) if Arc::ptr_eq(existing, conn)
            );
            if same {
                let entry = guard.slots.remove(identity);
                cvar.notify_all();
                entry
            } else {
                None
            }
        };
        if let Some(SlotState::Connected(old)) = removed {
            old.close(false);
        }
    }

    /// Invoke an RPC on `target`, establishing and reusing a single persistent
    /// `ssh -T` agent channel on demand. Preserves raw `RpcError` payloads.
    pub fn call_rpc<P: Serialize>(
        &self,
        target: &RemoteTarget,
        method: &str,
        params: &P,
        binary: &[u8],
    ) -> Result<RpcResponse, AgentRpcFailure> {
        let context = operations::current()
            .unwrap_or_else(|| Context::local(Kind::Read, DEFAULT_CALL_TIMEOUT));
        let _mux_slot = operations::acquire_agent(target, &context)
            .map_err(AgentRpcFailure::Remote)?;
        let identity = operations::target_identity(target);

        for attempt in 0..2 {
            let conn = self
                .get_or_connect(target, &context)
                .map_err(AgentRpcFailure::Remote)?;
            match conn.call_raw(method, params, binary, &context) {
                Ok(response) => return Ok(response),
                Err(RawCallError::Rpc(rpc)) => return Err(AgentRpcFailure::Rpc(rpc)),
                Err(RawCallError::Context(err)) => return Err(AgentRpcFailure::Remote(err)),
                Err(RawCallError::TransportBeforeDispatch(reason)) => {
                    self.evict_connection_if_same(&identity, &conn);
                    if attempt == 0 && context.kind == Kind::Read && context.check().is_ok() {
                        continue;
                    }
                    return Err(AgentRpcFailure::Remote(context.failure("connect", &reason)));
                }
                Err(RawCallError::TransportAfterDispatch(reason)) => {
                    if binary.len() >= 32 * 1024 {
                        agent_bootstrap::note_bulk_disconnect(&identity);
                    }
                    self.evict_connection_if_same(&identity, &conn);
                    return Err(AgentRpcFailure::Remote(context.failure("connect", &reason)));
                }
            }
        }
        unreachable!("loop always returns")
    }

    /// Invoke an RPC on `target`, converting any agent RPC error into `RemoteError`.
    pub fn call<P: Serialize>(
        &self,
        target: &RemoteTarget,
        method: &str,
        params: &P,
        binary: &[u8],
    ) -> Result<RpcResponse, RemoteError> {
        let context = operations::current()
            .unwrap_or_else(|| Context::local(Kind::Read, DEFAULT_CALL_TIMEOUT));
        self.call_rpc(target, method, params, binary)
            .map_err(|failure| failure.into_remote_error(&context))
    }

    pub fn welcome(&self, target: &RemoteTarget) -> Result<WelcomeMessage, RemoteError> {
        let context = operations::current()
            .unwrap_or_else(|| Context::local(Kind::Read, DEFAULT_CALL_TIMEOUT));
        let _mux_slot = operations::acquire_agent(target, &context)?;
        let conn = self.get_or_connect(target, &context)?;
        Ok(conn.welcome().clone())
    }

    pub fn ping(&self, target: &RemoteTarget) -> Result<(), RemoteError> {
        let context = operations::current()
            .unwrap_or_else(|| Context::local(Kind::Read, DEFAULT_CALL_TIMEOUT));
        let _mux_slot = operations::acquire_agent(target, &context)?;
        let identity = operations::target_identity(target);
        let conn = self.get_or_connect(target, &context)?;
        match conn.ping(&context) {
            Ok(()) => Ok(()),
            Err(error) => {
                self.evict_connection_if_same(&identity, &conn);
                Err(error)
            }
        }
    }

    /// Immediately close and reap all active and in-flight channels belonging to `target_id`.
    pub fn disconnect_target(&self, target_id: &str) -> usize {
        agent_bootstrap::forget_target_hints(target_id);
        let (removed_conns, cancelled_connecting): (Vec<Arc<AgentConnection>>, Vec<Arc<Context>>) = {
            let (lock, cvar) = &*self.state;
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            let epoch = guard
                .disconnect_epochs
                .entry(target_id.to_owned())
                .or_insert(0);
            *epoch = epoch.saturating_add(1);

            let keys: Vec<String> = guard
                .slots
                .iter()
                .filter_map(|(identity, slot)| match slot {
                    SlotState::Connected(conn) if conn.target_id == target_id => {
                        Some(identity.clone())
                    }
                    SlotState::Connecting(slot) if slot.target_id == target_id => {
                        Some(identity.clone())
                    }
                    _ => None,
                })
                .collect();
            let mut conns = Vec::new();
            let mut contexts = Vec::new();
            for key in keys {
                match guard.slots.remove(&key) {
                    Some(SlotState::Connected(conn)) => conns.push(conn),
                    Some(SlotState::Connecting(slot)) => contexts.push(slot.connect_ctx),
                    None => {}
                }
            }
            if !conns.is_empty() || !contexts.is_empty() {
                cvar.notify_all();
            }
            (conns, contexts)
        };
        let count = removed_conns.len() + cancelled_connecting.len();
        for ctx in cancelled_connecting {
            ctx.cancel();
        }
        for conn in removed_conns {
            conn.close(false);
        }
        count
    }

    pub fn disconnect_identity(&self, identity: &str) -> bool {
        let removed = {
            let (lock, cvar) = &*self.state;
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            let entry = guard.slots.remove(identity);
            if entry.is_some() {
                cvar.notify_all();
            }
            entry
        };
        match removed {
            Some(SlotState::Connected(conn)) => {
                conn.close(false);
                true
            }
            Some(SlotState::Connecting(slot)) => {
                slot.connect_ctx.cancel();
                true
            }
            None => false,
        }
    }

    pub fn evict_idle(&self) -> usize {
        evict_idle_in_state(&self.state, self.idle_timeout)
    }

    pub fn shutdown_all(&self) -> usize {
        let (removed_conns, cancelled_connecting): (Vec<Arc<AgentConnection>>, Vec<Arc<Context>>) = {
            let (lock, cvar) = &*self.state;
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            guard.stopped = true;
            let mut conns = Vec::new();
            let mut contexts = Vec::new();
            for (_, slot) in guard.slots.drain() {
                match slot {
                    SlotState::Connected(conn) => conns.push(conn),
                    SlotState::Connecting(slot) => contexts.push(slot.connect_ctx),
                }
            }
            cvar.notify_all();
            (conns, contexts)
        };
        let count = removed_conns.len() + cancelled_connecting.len();
        for ctx in cancelled_connecting {
            ctx.cancel();
        }
        for conn in removed_conns {
            conn.close(true);
        }
        count
    }
}

impl Drop for AgentPool {
    fn drop(&mut self) {
        let _ = self.shutdown_all();
    }
}

fn evict_idle_in_state(
    state: &Arc<(Mutex<PoolState>, Condvar)>,
    idle_timeout: Duration,
) -> usize {
    let evicted: Vec<Arc<AgentConnection>> = {
        let (lock, cvar) = &**state;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let keys: Vec<String> = guard
            .slots
            .iter()
            .filter_map(|(identity, slot)| match slot {
                SlotState::Connected(conn) if !conn.is_alive() || conn.is_idle_for(idle_timeout) => {
                    Some(identity.clone())
                }
                _ => None,
            })
            .collect();
        let mut conns = Vec::with_capacity(keys.len());
        for key in keys {
            if let Some(SlotState::Connected(conn)) = guard.slots.remove(&key) {
                conns.push(conn);
            }
        }
        if !conns.is_empty() {
            cvar.notify_all();
        }
        conns
    };
    let count = evicted.len();
    for conn in evicted {
        conn.close(true);
    }
    count
}

static GLOBAL_POOL: OnceLock<AgentPool> = OnceLock::new();

pub fn global() -> &'static AgentPool {
    GLOBAL_POOL.get_or_init(AgentPool::default)
}

pub fn call<P: Serialize>(
    target: &RemoteTarget,
    method: &str,
    params: &P,
    binary: &[u8],
) -> Result<RpcResponse, RemoteError> {
    global().call(target, method, params, binary)
}

pub fn call_rpc<P: Serialize>(
    target: &RemoteTarget,
    method: &str,
    params: &P,
    binary: &[u8],
) -> Result<RpcResponse, AgentRpcFailure> {
    global().call_rpc(target, method, params, binary)
}

pub fn welcome(target: &RemoteTarget) -> Result<WelcomeMessage, RemoteError> {
    global().welcome(target)
}

/// Disconnects any active channels for `target_id` without initializing the
/// global pool if it has never been used (preserves zero-startup-cost).
pub fn disconnect_target(target_id: &str) {
    if let Some(pool) = GLOBAL_POOL.get() {
        let _ = pool.disconnect_target(target_id);
    } else {
        agent_bootstrap::forget_target_hints(target_id);
    }
}

pub fn shutdown_all() {
    if let Some(pool) = GLOBAL_POOL.get() {
        let _ = pool.shutdown_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::path::{Path, PathBuf};

    fn test_target(id: &str) -> RemoteTarget {
        RemoteTarget {
            id: id.into(),
            name: "fixture".into(),
            host: "fixture.invalid".into(),
            port: 22,
            user: "tester".into(),
            auth_method: "key".into(),
            identity_file: None,
            ssh_config: None,
            default_path: None,
            enabled: true,
            created_at: 1,
            updated_at: 1,
        }
    }

    #[cfg(unix)]
    fn real_agent_binary() -> Option<PathBuf> {
        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let bin_name = if cfg!(windows) {
            "cliora-remote-agent.exe"
        } else {
            "cliora-remote-agent"
        };
        let candidates = [
            manifest_dir.join("../../../remote-agent/target/debug").join(bin_name),
            manifest_dir.join("../../../remote-agent/target/release").join(bin_name),
        ];
        candidates.into_iter().find(|path| path.is_file())
    }

    #[cfg(unix)]
    fn write_executable(path: &Path, script: &str) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(path, script).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[cfg(unix)]
    fn scripted_pool(dir: &Path, script: &str) -> Arc<AgentPool> {
        let ssh = dir.join("fake-ssh.sh");
        write_executable(&ssh, script);
        Arc::new(AgentPool::new(
            AgentStoreConfig {
                cache_root: dir.join("cache"),
                allow_download: false,
                dev_binary_override: real_agent_binary(),
                ..AgentStoreConfig::default()
            },
            DEFAULT_IDLE_TIMEOUT,
            Some(ssh.to_string_lossy().into_owned()),
        ))
    }

    /// Reads that waited for one failed connection share its answer. Each of them used to dial
    /// the dead host again, one after another, so a page of reads took a timeout per read.
    #[cfg(unix)]
    #[test]
    fn reads_waiting_for_a_dead_host_share_one_failed_connection() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("spawns.log");
        let pool = scripted_pool(dir.path(), &format!(
            "#!/bin/sh\necho spawn >> {}\nsleep 0.6\necho 'ssh: connect to host fixture.invalid port 22: Operation timed out' >&2\nexit 255\n",
            super::super::shell_quote(&log.to_string_lossy()),
        ));
        let target = RemoteTarget { host: "dead.invalid".into(), ..test_target(&uuid::Uuid::new_v4().to_string()) };
        let started = Instant::now();
        let first = {
            let (pool, target) = (pool.clone(), target.clone());
            std::thread::spawn(move || pool.call(&target, "sys.probe", &serde_json::json!({}), &[]).map(|_| ()))
        };
        while !log.exists() {
            assert!(started.elapsed() < Duration::from_secs(5), "the first connection did not start");
            std::thread::sleep(Duration::from_millis(2));
        }
        let waiting: Vec<_> = (0..4)
            .map(|_| {
                let (pool, target) = (pool.clone(), target.clone());
                std::thread::spawn(move || pool.call(&target, "sys.probe", &serde_json::json!({}), &[]).map(|_| ()))
            })
            .collect();
        for call in std::iter::once(first).chain(waiting) {
            assert!(matches!(call.join().unwrap(), Err(RemoteError::Operation(failure)) if failure.reason == "connect"));
        }
        let spawns = std::fs::read_to_string(&log).unwrap().lines().count();
        eprintln!("dead host: 5 reads, {spawns} connections, {:?}", started.elapsed());
        assert_eq!(spawns, 1);

        // The answer belongs to the calls that waited. A later request dials again.
        assert!(pool.call(&target, "sys.probe", &serde_json::json!({}), &[]).is_err());
        assert_eq!(std::fs::read_to_string(&log).unwrap().lines().count(), 2);
    }

    /// Leaving a host mid-connection must not fail the reads that still want it.
    #[cfg(unix)]
    #[test]
    fn a_cancelled_connection_is_taken_over_by_the_next_waiting_read() {
        if real_agent_binary().is_none() { return; }
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        let log = dir.path().join("spawns.log");
        let gate = dir.path().join("answer");
        let pool = scripted_pool(dir.path(), &format!(
            "#!/bin/sh\nset -eu\necho spawn >> {}\nwhile [ ! -e {} ]; do sleep 0.01; done\nfor arg in \"$@\"; do last=\"$arg\"; done\nexport HOME={}\nexec sh -c \"$last\"\n",
            super::super::shell_quote(&log.to_string_lossy()),
            super::super::shell_quote(&gate.to_string_lossy()),
            super::super::shell_quote(&home.to_string_lossy()),
        ));
        let target = RemoteTarget { host: "leaving.invalid".into(), ..test_target(&uuid::Uuid::new_v4().to_string()) };
        let left = Context::local(Kind::Read, Duration::from_secs(20));
        let call = |context: Arc<Context>| {
            let (pool, target) = (pool.clone(), target.clone());
            std::thread::spawn(move || operations::scoped(context, || pool.call(&target, "sys.probe", &serde_json::json!({}), &[]).map(|_| ())))
        };
        let first = call(left.clone());
        while !log.exists() { std::thread::sleep(Duration::from_millis(2)); }
        let staying = call(Context::local(Kind::Read, Duration::from_secs(20)));
        left.cancel();
        assert!(matches!(first.join().unwrap(), Err(RemoteError::Operation(failure)) if failure.reason == "cancelled"));
        std::fs::write(&gate, "").unwrap();
        staying.join().unwrap().unwrap();
        assert!(pool.has_connection(&target));
        pool.shutdown_all();
    }

    /// A host that never answers holds nothing another host needs, and going back to a host used
    /// a moment ago reuses its channel.
    #[cfg(unix)]
    #[test]
    fn a_silent_host_delays_no_other_host_and_returning_keeps_the_channel() {
        if real_agent_binary().is_none() { return; }
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        let log = dir.path().join("spawns.log");
        let pool = scripted_pool(dir.path(), &format!(
            "#!/bin/sh\nset -eu\ncase \"$*\" in *silent.invalid*) echo silent >> {0}; exec sleep 30;; esac\necho healthy >> {0}\nsleep 0.2\nfor arg in \"$@\"; do last=\"$arg\"; done\nexport HOME={1}\nexec sh -c \"$last\"\n",
            super::super::shell_quote(&log.to_string_lossy()),
            super::super::shell_quote(&home.to_string_lossy()),
        ));
        let silent = RemoteTarget { host: "silent.invalid".into(), ..test_target(&uuid::Uuid::new_v4().to_string()) };
        let healthy = RemoteTarget { host: "healthy.invalid".into(), ..test_target(&uuid::Uuid::new_v4().to_string()) };
        let context = Context::local(Kind::Read, Duration::from_secs(20));
        let hanging = {
            let (pool, silent, context) = (pool.clone(), silent.clone(), context.clone());
            std::thread::spawn(move || operations::scoped(context, || pool.call(&silent, "session.list", &serde_json::json!({}), &[]).map(|_| ())))
        };
        while !log.exists() { std::thread::sleep(Duration::from_millis(2)); }
        for label in ["first visit", "return"] {
            let started = Instant::now();
            pool.call(&healthy, "session.list", &serde_json::json!({}), &[]).unwrap();
            eprintln!("{label} beside a silent host: {:?}", started.elapsed());
        }
        assert!(!hanging.is_finished(), "the silent host was still pending the whole time");
        let left = Instant::now();
        context.cancel();
        assert!(hanging.join().unwrap().is_err());
        eprintln!("leaving the silent host: {:?}", left.elapsed());
        let spawns = std::fs::read_to_string(&log).unwrap();
        assert_eq!(spawns.lines().filter(|line| *line == "healthy").count(), 1);
        pool.shutdown_all();
    }

    #[test]
    fn new_pool_establishes_zero_connections_on_startup() {
        let dir = tempfile::tempdir().unwrap();
        let store = AgentStoreConfig {
            cache_root: dir.path().join("cache"),
            allow_download: false,
            dev_binary_override: None,
            ..AgentStoreConfig::default()
        };
        let pool = AgentPool::new(store, DEFAULT_IDLE_TIMEOUT, Some("/nonexistent/ssh".into()));
        assert_eq!(pool.active_count(), 0);
        assert!(!pool.has_connection(&test_target("never-connected")));
    }

    #[cfg(unix)]
    #[test]
    fn single_channel_reuse_concurrency_cancel_disconnect_fast_path_and_idle_eviction() {
        let Some(agent_bin) = real_agent_binary() else {
            // Skip only if remote-agent binary has not been built in this environment.
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let remote_home = dir.path().join("remote-home");
        std::fs::create_dir_all(&remote_home).unwrap();
        let spawn_log = dir.path().join("spawns.log");
        let ssh_script = dir.path().join("fake-ssh.sh");

        // Fake `ssh` logs each spawn and runs the final remote command arg in an isolated HOME.
        write_executable(
            &ssh_script,
            &format!(
                "#!/bin/sh\nset -eu\nprintf 'spawn\\n' >> {}\nlast=''\nfor arg in \"$@\"; do last=\"$arg\"; done\nexport HOME={}\nexec sh -c \"$last\"\n",
                super::super::shell_quote(&spawn_log.to_string_lossy()),
                super::super::shell_quote(&remote_home.to_string_lossy()),
            ),
        );

        let store = AgentStoreConfig {
            cache_root: dir.path().join("cache"),
            allow_download: false,
            dev_binary_override: Some(agent_bin.clone()),
            ..AgentStoreConfig::default()
        };
        // Keep a long idle timeout during steps 1-7a so the background reaper never races
        // with reuse/cancel/disconnect assertions or deterministic eviction checks.
        let pool = Arc::new(AgentPool::new(
            store,
            DEFAULT_IDLE_TIMEOUT,
            Some(ssh_script.to_string_lossy().into_owned()),
        ));
        let target = test_target(&uuid::Uuid::new_v4().to_string());

        // 1. First on-demand RPC bootstraps via agent_bootstrap.sh + real cliora-remote-agent.
        let probe = pool
            .call(&target, "sys.probe", &serde_json::json!({}), &[])
            .unwrap();
        assert_eq!(probe.meta["protocol"], 1);
        assert_eq!(probe.meta["home"], remote_home.to_string_lossy().as_ref());
        assert!(remote_home.join(".cliora/agent/cliora-remote-agent").is_file());
        assert_eq!(pool.active_count(), 1);
        assert_eq!(std::fs::read_to_string(&spawn_log).unwrap().lines().count(), 1);

        // 2. 6 concurrent RPCs reuse the exact same single SSH channel (spawn count stays 1).
        let mut handles = Vec::new();
        for idx in 0..6 {
            let p = pool.clone();
            let t = target.clone();
            handles.push(std::thread::spawn(move || {
                let res = p.call(&t, "sys.probe", &serde_json::json!({}), &[]).unwrap();
                assert_eq!(res.meta["protocol"], 1, "call {idx}");
            }));
        }
        for handle in handles {
            handle.join().unwrap();
        }
        assert_eq!(
            std::fs::read_to_string(&spawn_log).unwrap().lines().count(),
            1,
            "all concurrent RPCs must reuse the single persistent ssh -T channel"
        );

        // 3. Ping works on live channel.
        pool.ping(&target).unwrap();

        // 4. Per-request cancellation sends CANCEL without breaking the channel for other RPCs.
        let cancel_started = dir.path().join("cancel-started");
        let cancel_cmd = format!(
            "touch {} && exec sleep 2",
            super::super::shell_quote(&cancel_started.to_string_lossy()),
        );
        let slow_ctx = Context::local(Kind::Read, Duration::from_secs(5));
        let slow_cancel = slow_ctx.clone();
        let p_slow = pool.clone();
        let t_slow = target.clone();
        let slow_handle = std::thread::spawn(move || {
            operations::scoped(slow_ctx, || {
                p_slow.call(
                    &t_slow,
                    "cli.exec_owned",
                    &serde_json::json!({"program": "sh", "args": ["-c", cancel_cmd]}),
                    &[],
                )
            })
        });
        let start_deadline = Instant::now() + Duration::from_secs(3);
        while !cancel_started.exists() {
            assert!(Instant::now() < start_deadline, "slow command did not start in time");
            std::thread::sleep(Duration::from_millis(2));
        }
        slow_cancel.cancel();
        let cancelled_err = slow_handle.join().unwrap().unwrap_err();
        assert!(matches!(cancelled_err, RemoteError::Operation(ref f) if f.reason == "cancelled"));
        // Channel is still alive and serves subsequent RPCs without reconnecting.
        pool.call(&target, "sys.probe", &serde_json::json!({}), &[]).unwrap();
        assert_eq!(std::fs::read_to_string(&spawn_log).unwrap().lines().count(), 1);

        // 5. disconnect_target immediately terminates and clears the channel.
        assert_eq!(pool.disconnect_target(&target.id), 1);
        assert_eq!(pool.active_count(), 0);
        assert!(!pool.has_connection(&target));

        // 6. Next RPC reconnects on demand (spawn count becomes 2) and reuses installed binary.
        pool.call(&target, "sys.probe", &serde_json::json!({}), &[]).unwrap();
        assert_eq!(pool.active_count(), 1);
        assert_eq!(std::fs::read_to_string(&spawn_log).unwrap().lines().count(), 2);

        // 7a. Deterministic idle eviction: active connection below timeout is retained;
        //     once idle threshold is reached it is evicted and the next call reconnects.
        assert_eq!(pool.evict_idle(), 0);
        assert_eq!(pool.active_count(), 1);
        assert_eq!(evict_idle_in_state(&pool.state, Duration::ZERO), 1);
        assert_eq!(pool.active_count(), 0);
        assert!(!pool.has_connection(&target));
        pool.call(&target, "sys.probe", &serde_json::json!({}), &[]).unwrap();
        assert_eq!(std::fs::read_to_string(&spawn_log).unwrap().lines().count(), 3);

        pool.shutdown_all();

        // 7b. Background reaper automatically evicts idle channels after idle_timeout
        //     without manual `evict_idle()`, and a subsequent call reconnects on demand.
        let reaper_pool = AgentPool::new(
            AgentStoreConfig {
                cache_root: dir.path().join("cache"),
                allow_download: false,
                dev_binary_override: Some(agent_bin),
                ..AgentStoreConfig::default()
            },
            Duration::from_millis(50),
            Some(ssh_script.to_string_lossy().into_owned()),
        );
        let reaper_target = test_target(&uuid::Uuid::new_v4().to_string());
        reaper_pool
            .call(&reaper_target, "sys.probe", &serde_json::json!({}), &[])
            .unwrap();
        assert_eq!(std::fs::read_to_string(&spawn_log).unwrap().lines().count(), 4);

        let evict_deadline = Instant::now() + Duration::from_secs(3);
        while reaper_pool.active_count() > 0 {
            assert!(
                Instant::now() < evict_deadline,
                "background reaper did not evict idle channel in time"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(!reaper_pool.has_connection(&reaper_target));

        reaper_pool
            .call(&reaper_target, "sys.probe", &serde_json::json!({}), &[])
            .unwrap();
        assert_eq!(std::fs::read_to_string(&spawn_log).unwrap().lines().count(), 5);

        reaper_pool.shutdown_all();
    }

    #[cfg(unix)]
    #[test]
    fn strict_structured_errors_without_fallback() {
        let dir = tempfile::tempdir().unwrap();

        // A. Unsupported platform (Linux riscv64) -> agent_unsupported_platform
        let unsup_ssh = dir.path().join("ssh-unsupported.sh");
        write_executable(
            &unsup_ssh,
            "#!/bin/sh\nprintf 'CLIORA_AGENT_NEED system=Linux arch=riscv64 installed=none\\n'\nIFS= read -r _ || true\n",
        );
        let pool_unsup = AgentPool::new(
            AgentStoreConfig {
                cache_root: dir.path().join("cache-a"),
                allow_download: false,
                dev_binary_override: None,
                ..AgentStoreConfig::default()
            },
            DEFAULT_IDLE_TIMEOUT,
            Some(unsup_ssh.to_string_lossy().into_owned()),
        );
        let err = pool_unsup
            .call(&test_target(&uuid::Uuid::new_v4().to_string()), "sys.probe", &serde_json::json!({}), &[])
            .unwrap_err();
        assert!(
            matches!(err, RemoteError::Operation(ref f) if f.stage == "agent_unsupported_platform"),
            "unexpected error: {err:?}"
        );

        // B. Empty cache + download disabled -> agent_download_failed with target + releaseUrl
        let miss_ssh = dir.path().join("ssh-miss.sh");
        write_executable(
            &miss_ssh,
            "#!/bin/sh\nprintf 'CLIORA_AGENT_NEED system=Linux arch=x86_64 installed=none\\n'\nIFS= read -r _ || true\n",
        );
        let pool_miss = AgentPool::new(
            AgentStoreConfig {
                cache_root: dir.path().join("cache-b"),
                allow_download: false,
                dev_binary_override: None,
                ..AgentStoreConfig::default()
            },
            DEFAULT_IDLE_TIMEOUT,
            Some(miss_ssh.to_string_lossy().into_owned()),
        );
        let err = pool_miss
            .call(&test_target(&uuid::Uuid::new_v4().to_string()), "sys.probe", &serde_json::json!({}), &[])
            .unwrap_err();
        let RemoteError::Operation(failure) = err else {
            panic!("expected operation failure");
        };
        assert_eq!(failure.stage, "agent_download_failed");
        assert_eq!(failure.agent_target.as_deref(), Some("x86_64-unknown-linux-musl"));
        assert!(failure.release_url.is_some());

        // C. Unsafe remote symlink directory -> agent_remote_permission
        let bad_home = dir.path().join("bad-home");
        let decoy = dir.path().join("decoy");
        std::fs::create_dir_all(bad_home.join(".cliora")).unwrap();
        std::fs::create_dir_all(&decoy).unwrap();
        std::os::unix::fs::symlink(&decoy, bad_home.join(".cliora/agent")).unwrap();
        let perm_ssh = dir.path().join("ssh-perm.sh");
        write_executable(
            &perm_ssh,
            &format!(
                "#!/bin/sh\nlast=''\nfor arg in \"$@\"; do last=\"$arg\"; done\nexport HOME={}\nexec sh -c \"$last\"\n",
                super::super::shell_quote(&bad_home.to_string_lossy()),
            ),
        );
        let pool_perm = AgentPool::new(
            AgentStoreConfig {
                cache_root: dir.path().join("cache-c"),
                allow_download: false,
                dev_binary_override: None,
                ..AgentStoreConfig::default()
            },
            DEFAULT_IDLE_TIMEOUT,
            Some(perm_ssh.to_string_lossy().into_owned()),
        );
        let err = pool_perm
            .call(&test_target(&uuid::Uuid::new_v4().to_string()), "sys.probe", &serde_json::json!({}), &[])
            .unwrap_err();
        assert!(
            matches!(err, RemoteError::Operation(ref f) if f.stage == "agent_remote_permission"),
            "unexpected error: {err:?}"
        );

        // D. Polluted stdout / broken handshake -> agent_handshake_failed
        let noise_ssh = dir.path().join("ssh-noise.sh");
        write_executable(&noise_ssh, "#!/bin/sh\nprintf 'Welcome to noisy MOTD\\n'\n");
        let pool_noise = AgentPool::new(
            AgentStoreConfig {
                cache_root: dir.path().join("cache-d"),
                allow_download: false,
                dev_binary_override: None,
                ..AgentStoreConfig::default()
            },
            DEFAULT_IDLE_TIMEOUT,
            Some(noise_ssh.to_string_lossy().into_owned()),
        );
        let err = pool_noise
            .call(&test_target(&uuid::Uuid::new_v4().to_string()), "sys.probe", &serde_json::json!({}), &[])
            .unwrap_err();
        assert!(
            matches!(err, RemoteError::Operation(ref f) if f.stage == "agent_handshake_failed"),
            "unexpected error: {err:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn windows_flavor_fallback_is_remembered_per_target_identity() {
        let dir = tempfile::tempdir().unwrap();
        let cmd_log = dir.path().join("cmds.log");
        let win_ssh = dir.path().join("ssh-win.sh");
        // Emulate a Windows OpenSSH server: POSIX `exec sh -c ...` fails with 127;
        // PowerShell `-EncodedCommand` emits a Windows NEED probe (then exits after ABORT).
        write_executable(
            &win_ssh,
            &format!(
                "#!/bin/sh\nlast=''\nfor arg in \"$@\"; do last=\"$arg\"; done\ncase \"$last\" in\n  powershell.exe*)\n    printf 'ps\\n' >> {}\n    printf 'CLIORA_AGENT_NEED system=Windows arch=AMD64 installed=none\\n'\n    IFS= read -r _ || true\n    exit 0\n    ;;\n  *)\n    printf 'sh\\n' >> {}\n    printf \"'sh' is not recognized as an internal or external command\\n\" >&2\n    exit 127\n    ;;\nesac\n",
                super::super::shell_quote(&cmd_log.to_string_lossy()),
                super::super::shell_quote(&cmd_log.to_string_lossy()),
            ),
        );

        let target = test_target(&uuid::Uuid::new_v4().to_string());
        let identity = operations::target_identity(&target);
        let pool = AgentPool::new(
            AgentStoreConfig {
                cache_root: dir.path().join("cache-win"),
                allow_download: false,
                dev_binary_override: None,
                ..AgentStoreConfig::default()
            },
            DEFAULT_IDLE_TIMEOUT,
            Some(win_ssh.to_string_lossy().into_owned()),
        );

        // First attempt tries POSIX (sh), switches to Windows (ps), and returns agent_download_failed for Windows target.
        let err = pool.call(&target, "sys.probe", &serde_json::json!({}), &[]).unwrap_err();
        let RemoteError::Operation(failure) = err else { panic!("expected failure") };
        assert_eq!(failure.stage, "agent_download_failed");
        assert_eq!(failure.agent_target.as_deref(), Some("x86_64-pc-windows-msvc"));
        assert_eq!(agent_bootstrap::remembered_flavor(&identity), Some(OsFlavor::Windows));
        assert_eq!(std::fs::read_to_string(&cmd_log).unwrap(), "sh\nps\n");

        // Second attempt goes straight to PowerShell without retrying POSIX!
        let _ = pool.call(&target, "sys.probe", &serde_json::json!({}), &[]);
        assert_eq!(std::fs::read_to_string(&cmd_log).unwrap(), "sh\nps\nps\n");

        agent_bootstrap::forget_target_hints(&target.id);
    }

    #[cfg(unix)]
    #[test]
    fn windows_powershell_and_localized_cmd_switch_and_failed_windows_is_not_cached() {
        let dir = tempfile::tempdir().unwrap();

        // 1. PowerShell default shell: `exec sh -c ...` fails with exit 1 + PowerShell stderr.
        let ps_log = dir.path().join("ps-cmds.log");
        let ps_ssh = dir.path().join("ssh-ps.sh");
        write_executable(
            &ps_ssh,
            &format!(
                "#!/bin/sh\nlast=''\nfor arg in \"$@\"; do last=\"$arg\"; done\ncase \"$last\" in\n  powershell.exe*)\n    printf 'ps\\n' >> {}\n    printf 'CLIORA_AGENT_NEED system=Windows arch=AMD64 installed=none\\n'\n    IFS= read -r _ || true\n    exit 0\n    ;;\n  *)\n    printf 'sh\\n' >> {}\n    printf \"exec : The term 'exec' is not recognized as the name of a cmdlet.\\n\" >&2\n    exit 1\n    ;;\nesac\n",
                super::super::shell_quote(&ps_log.to_string_lossy()),
                super::super::shell_quote(&ps_log.to_string_lossy()),
            ),
        );
        let ps_target = test_target(&uuid::Uuid::new_v4().to_string());
        let ps_identity = operations::target_identity(&ps_target);
        let ps_pool = AgentPool::new(
            AgentStoreConfig {
                cache_root: dir.path().join("cache-ps"),
                allow_download: false,
                dev_binary_override: None,
                ..AgentStoreConfig::default()
            },
            DEFAULT_IDLE_TIMEOUT,
            Some(ps_ssh.to_string_lossy().into_owned()),
        );
        let err = ps_pool
            .call(&ps_target, "sys.probe", &serde_json::json!({}), &[])
            .unwrap_err();
        let RemoteError::Operation(failure) = err else {
            panic!("expected operation failure");
        };
        assert_eq!(failure.stage, "agent_download_failed");
        assert_eq!(failure.agent_target.as_deref(), Some("x86_64-pc-windows-msvc"));
        assert_eq!(agent_bootstrap::remembered_flavor(&ps_identity), Some(OsFlavor::Windows));
        assert_eq!(std::fs::read_to_string(&ps_log).unwrap(), "sh\nps\n");
        agent_bootstrap::forget_target_hints(&ps_target.id);

        // 2. Non-English cmd.exe default shell: `exec sh -c ...` fails with exit 1 + Chinese stderr.
        let zh_log = dir.path().join("zh-cmds.log");
        let zh_ssh = dir.path().join("ssh-zh.sh");
        write_executable(
            &zh_ssh,
            &format!(
                "#!/bin/sh\nlast=''\nfor arg in \"$@\"; do last=\"$arg\"; done\ncase \"$last\" in\n  powershell.exe*)\n    printf 'ps\\n' >> {}\n    printf 'CLIORA_AGENT_NEED system=Windows arch=AMD64 installed=none\\n'\n    IFS= read -r _ || true\n    exit 0\n    ;;\n  *)\n    printf 'sh\\n' >> {}\n    printf \"'exec' 不是内部或外部命令，也不是可运行的程序或批处理文件。\\n\" >&2\n    exit 1\n    ;;\nesac\n",
                super::super::shell_quote(&zh_log.to_string_lossy()),
                super::super::shell_quote(&zh_log.to_string_lossy()),
            ),
        );
        let zh_target = test_target(&uuid::Uuid::new_v4().to_string());
        let zh_identity = operations::target_identity(&zh_target);
        let zh_pool = AgentPool::new(
            AgentStoreConfig {
                cache_root: dir.path().join("cache-zh"),
                allow_download: false,
                dev_binary_override: None,
                ..AgentStoreConfig::default()
            },
            DEFAULT_IDLE_TIMEOUT,
            Some(zh_ssh.to_string_lossy().into_owned()),
        );
        let err = zh_pool
            .call(&zh_target, "sys.probe", &serde_json::json!({}), &[])
            .unwrap_err();
        let RemoteError::Operation(failure) = err else {
            panic!("expected operation failure");
        };
        assert_eq!(failure.stage, "agent_download_failed");
        assert_eq!(failure.agent_target.as_deref(), Some("x86_64-pc-windows-msvc"));
        assert_eq!(agent_bootstrap::remembered_flavor(&zh_identity), Some(OsFlavor::Windows));
        assert_eq!(std::fs::read_to_string(&zh_log).unwrap(), "sh\nps\n");
        agent_bootstrap::forget_target_hints(&zh_target.id);

        // 3. When Windows bootstrap fails before probe/handshake, OsFlavor::Windows must NOT be cached.
        let fail_ssh = dir.path().join("ssh-win-fail.sh");
        write_executable(
            &fail_ssh,
            "#!/bin/sh\nlast=''\nfor arg in \"$@\"; do last=\"$arg\"; done\ncase \"$last\" in\n  powershell.exe*)\n    printf 'powershell.exe: command not found\\n' >&2\n    exit 127\n    ;;\n  *)\n    printf 'exec: failed\\n' >&2\n    exit 1\n    ;;\nesac\n",
        );
        let fail_target = test_target(&uuid::Uuid::new_v4().to_string());
        let fail_identity = operations::target_identity(&fail_target);
        let fail_pool = AgentPool::new(
            AgentStoreConfig {
                cache_root: dir.path().join("cache-fail"),
                allow_download: false,
                dev_binary_override: None,
                ..AgentStoreConfig::default()
            },
            DEFAULT_IDLE_TIMEOUT,
            Some(fail_ssh.to_string_lossy().into_owned()),
        );
        let err = fail_pool
            .call(&fail_target, "sys.probe", &serde_json::json!({}), &[])
            .unwrap_err();
        assert!(
            matches!(err, RemoteError::Operation(ref f) if f.stage == "agent_handshake_failed"),
            "unexpected error: {err:?}"
        );
        assert_eq!(agent_bootstrap::remembered_flavor(&fail_identity), None);
    }

    #[cfg(unix)]
    #[test]
    fn disconnect_target_cancels_inflight_connecting_slot_and_rejects_stale_connection() {
        let dir = tempfile::tempdir().unwrap();
        let started_marker = dir.path().join("connect-started");
        let slow_ssh = dir.path().join("ssh-slow-connect.sh");
        write_executable(
            &slow_ssh,
            &format!(
                "#!/bin/sh\ntouch {}\nexec sleep 5\n",
                super::super::shell_quote(&started_marker.to_string_lossy()),
            ),
        );

        let pool = Arc::new(AgentPool::new(
            AgentStoreConfig {
                cache_root: dir.path().join("cache-conn"),
                allow_download: false,
                dev_binary_override: None,
                ..AgentStoreConfig::default()
            },
            DEFAULT_IDLE_TIMEOUT,
            Some(slow_ssh.to_string_lossy().into_owned()),
        ));
        let target = test_target(&uuid::Uuid::new_v4().to_string());

        let pool_bg = pool.clone();
        let target_bg = target.clone();
        let start = Instant::now();
        let handle = std::thread::spawn(move || {
            pool_bg.call(&target_bg, "sys.probe", &serde_json::json!({}), &[])
        });

        let wait_deadline = Instant::now() + Duration::from_secs(3);
        while !started_marker.exists() {
            assert!(Instant::now() < wait_deadline, "connect did not start in time");
            std::thread::sleep(Duration::from_millis(2));
        }

        // Disconnect while slot is in `SlotState::Connecting`.
        let disconnected = pool.disconnect_target(&target.id);
        assert_eq!(disconnected, 1, "must account for and cancel in-flight Connecting slot");

        let err = handle.join().unwrap().unwrap_err();
        assert!(
            start.elapsed() < Duration::from_secs(3),
            "in-flight connect should abort immediately on disconnect_target, took {:?}",
            start.elapsed()
        );
        assert!(
            matches!(err, RemoteError::Operation(ref f) if f.reason == "cancelled"),
            "expected cancelled error, got: {err:?}"
        );
        assert_eq!(pool.active_count(), 0);
        assert!(!pool.has_connection(&target));

        // Second scenario: if a real agent finishes bootstrapping while `disconnect_target`
        // bumps the epoch, the completed connection must be rejected and closed, not pooled.
        let Some(agent_bin) = real_agent_binary() else {
            return;
        };
        let remote_home = dir.path().join("remote-home-race");
        std::fs::create_dir_all(&remote_home).unwrap();
        let race_started = dir.path().join("race-started");
        let race_release = dir.path().join("race-release");
        let race_ssh = dir.path().join("ssh-race.sh");
        write_executable(
            &race_ssh,
            &format!(
                "#!/bin/sh\nset -eu\nif [ ! -f {} ]; then\n  touch {}\n  i=0\n  while [ ! -f {} ] && [ $i -lt 300 ]; do\n    sleep 0.01\n    i=$((i + 1))\n  done\nfi\nlast=''\nfor arg in \"$@\"; do last=\"$arg\"; done\nexport HOME={}\nexec sh -c \"$last\"\n",
                super::super::shell_quote(&race_release.to_string_lossy()),
                super::super::shell_quote(&race_started.to_string_lossy()),
                super::super::shell_quote(&race_release.to_string_lossy()),
                super::super::shell_quote(&remote_home.to_string_lossy()),
            ),
        );

        let race_pool = Arc::new(AgentPool::new(
            AgentStoreConfig {
                cache_root: dir.path().join("cache-race"),
                allow_download: false,
                dev_binary_override: Some(agent_bin),
                ..AgentStoreConfig::default()
            },
            DEFAULT_IDLE_TIMEOUT,
            Some(race_ssh.to_string_lossy().into_owned()),
        ));
        let race_target = test_target(&uuid::Uuid::new_v4().to_string());

        let rp = race_pool.clone();
        let rt = race_target.clone();
        let h = std::thread::spawn(move || rp.call(&rt, "sys.probe", &serde_json::json!({}), &[]));

        let wait_deadline = Instant::now() + Duration::from_secs(3);
        while !race_started.exists() {
            assert!(Instant::now() < wait_deadline, "race connect did not start in time");
            std::thread::sleep(Duration::from_millis(2));
        }
        // Release the SSH script AND disconnect concurrently.
        std::fs::write(&race_release, b"go").unwrap();
        let _ = race_pool.disconnect_target(&race_target.id);
        let race_err = h.join().unwrap().unwrap_err();
        assert!(
            matches!(race_err, RemoteError::Operation(ref f) if f.reason == "cancelled"),
            "stale completed connect must be rejected as cancelled, got: {race_err:?}"
        );
        assert_eq!(race_pool.active_count(), 0);
        assert!(!race_pool.has_connection(&race_target));

        // A fresh call after disconnect_target succeeds cleanly.
        let ok = race_pool
            .call(&race_target, "sys.probe", &serde_json::json!({}), &[])
            .unwrap();
        assert_eq!(ok.meta["protocol"], 1);
        assert_eq!(race_pool.active_count(), 1);
        race_pool.shutdown_all();
    }
}
