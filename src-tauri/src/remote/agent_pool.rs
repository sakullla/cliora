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

        let stdin = channel.stdin;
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
        !self.closed.load(Ordering::Acquire) && self.process.try_exit_code().is_none()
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

enum SlotState {
    Connecting,
    Connected(Arc<AgentConnection>),
}

struct PoolState {
    slots: HashMap<String, SlotState>,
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
        context: &Context,
    ) -> Result<Arc<AgentConnection>, RemoteError> {
        let identity = operations::target_identity(target);
        let (lock, cvar) = &*self.state;

        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            context.check()?;
            match guard.slots.get(&identity) {
                Some(SlotState::Connected(conn)) if conn.is_alive() => {
                    return Ok(Arc::clone(conn));
                }
                Some(SlotState::Connected(_)) => {
                    let removed = guard.slots.remove(&identity);
                    guard.slots.insert(identity.clone(), SlotState::Connecting);
                    drop(guard);
                    if let Some(SlotState::Connected(dead)) = removed {
                        dead.close(false);
                    }
                    break;
                }
                Some(SlotState::Connecting) => {
                    let wait = Duration::from_millis(20).min(context.remaining());
                    guard = cvar
                        .wait_timeout(guard, wait)
                        .unwrap_or_else(|e| e.into_inner())
                        .0;
                }
                None => {
                    guard.slots.insert(identity.clone(), SlotState::Connecting);
                    drop(guard);
                    break;
                }
            }
        }

        // Guard ensures the `Connecting` placeholder is cleared if bootstrap fails or panics.
        struct ConnectingGuard<'a> {
            state: &'a Arc<(Mutex<PoolState>, Condvar)>,
            identity: String,
            armed: bool,
        }
        impl Drop for ConnectingGuard<'_> {
            fn drop(&mut self) {
                if self.armed {
                    let (lock, cvar) = &**self.state;
                    let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                    if matches!(guard.slots.get(&self.identity), Some(SlotState::Connecting)) {
                        guard.slots.remove(&self.identity);
                    }
                    cvar.notify_all();
                }
            }
        }
        let mut connecting = ConnectingGuard {
            state: &self.state,
            identity: identity.clone(),
            armed: true,
        };

        let ssh_binary = self.ssh_binary();
        let channel =
            agent_bootstrap::bootstrap_channel(target, &self.store_config, context, &ssh_binary)?;
        let conn = AgentConnection::from_bootstrapped(target.id.clone(), identity.clone(), channel);

        self.ensure_reaper_started();

        {
            let (lock, cvar) = &*self.state;
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            if guard.stopped {
                drop(guard);
                conn.close(false);
                return Err(context.failure("cancelled", "远端连接池已关闭"));
            }
            guard.slots.insert(identity, SlotState::Connected(Arc::clone(&conn)));
            connecting.armed = false;
            cvar.notify_all();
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

    /// Immediately close and reap all persistent channels belonging to `target_id`.
    pub fn disconnect_target(&self, target_id: &str) -> usize {
        agent_bootstrap::forget_target_hints(target_id);
        let removed: Vec<Arc<AgentConnection>> = {
            let (lock, cvar) = &*self.state;
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            let keys: Vec<String> = guard
                .slots
                .iter()
                .filter_map(|(identity, slot)| match slot {
                    SlotState::Connected(conn) if conn.target_id == target_id => {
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
        let count = removed.len();
        for conn in removed {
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
            _ => false,
        }
    }

    pub fn evict_idle(&self) -> usize {
        evict_idle_in_state(&self.state, self.idle_timeout)
    }

    pub fn shutdown_all(&self) -> usize {
        let removed: Vec<Arc<AgentConnection>> = {
            let (lock, cvar) = &*self.state;
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            guard.stopped = true;
            let mut conns = Vec::new();
            for (_, slot) in guard.slots.drain() {
                if let SlotState::Connected(conn) = slot {
                    conns.push(conn);
                }
            }
            cvar.notify_all();
            conns
        };
        let count = removed.len();
        for conn in removed {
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

    fn real_agent_binary() -> Option<PathBuf> {
        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let bin_name = if cfg!(windows) {
            "cliora-remote-agent.exe"
        } else {
            "cliora-remote-agent"
        };
        let candidates = [
            manifest_dir.join("../remote-agent/target/debug").join(bin_name),
            manifest_dir.join("../remote-agent/target/release").join(bin_name),
        ];
        candidates.into_iter().find(|path| path.is_file())
    }

    #[cfg(unix)]
    fn write_executable(path: &Path, script: &str) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(path, script).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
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
            dev_binary_override: Some(agent_bin),
            ..AgentStoreConfig::default()
        };
        let pool = Arc::new(AgentPool::new(
            store,
            Duration::from_millis(120),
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
        let slow_ctx = Context::local(Kind::Read, Duration::from_secs(5));
        let slow_cancel = slow_ctx.clone();
        let p_slow = pool.clone();
        let t_slow = target.clone();
        let slow_handle = std::thread::spawn(move || {
            operations::scoped(slow_ctx, || {
                p_slow.call(
                    &t_slow,
                    "cli.exec_owned",
                    &serde_json::json!({"program": "sh", "args": ["-c", "sleep 2"]}),
                    &[],
                )
            })
        });
        std::thread::sleep(Duration::from_millis(60));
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

        // 7. Idle eviction closes the channel after idle_timeout, and next call reconnects.
        std::thread::sleep(Duration::from_millis(180));
        assert_eq!(pool.evict_idle(), 1);
        assert_eq!(pool.active_count(), 0);
        pool.call(&target, "sys.probe", &serde_json::json!({}), &[]).unwrap();
        assert_eq!(std::fs::read_to_string(&spawn_log).unwrap().lines().count(), 3);

        pool.shutdown_all();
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
}
