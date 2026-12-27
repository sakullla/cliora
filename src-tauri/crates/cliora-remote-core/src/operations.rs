//! Remote request ownership, one total deadline, and bounded fair admission.
use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::{atomic::{AtomicBool, AtomicU64, Ordering}, Arc, Condvar, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use super::{RemoteError, RemoteTarget};

pub const HOST_LIMIT: usize = 2;
pub const GLOBAL_LIMIT: usize = 8;
pub const AGENT_HOST_LIMIT: usize = 8;
pub const AGENT_HOST_BACKGROUND_LIMIT: usize = 4;
pub const AGENT_GLOBAL_LIMIT: usize = 32;
pub const AGENT_GLOBAL_BACKGROUND_LIMIT: usize = 24;
const QUEUE_LIMIT: usize = 128;
const AGENT_QUEUE_LIMIT: usize = 256;
const HOST_QUEUE_LIMIT: usize = 32;
const AGENT_HOST_QUEUE_LIMIT: usize = 64;
/// Default admission budget for one remote request, and the hard maximum an
/// explicit `deadline_ceiling_ms` may raise it to (uploads).
pub const DEADLINE_BUDGET: Duration = Duration::from_millis(120_000);
pub const DEADLINE_BUDGET_MAX: Duration = Duration::from_millis(600_000);
// Read inventories (up to 64 CLIs x 128 Skills, plus managed/native files)
// are larger than the 512 files a single transaction may mutate. Preserve the
// entire user baseline within explicit count/byte bounds; never truncate it.
const EXPECTED_FILES_LIMIT: usize = 16_384;
const EXPECTED_FILES_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Kind { Read, Write }

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Priority { Interactive, #[default] Background }

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub request_id: String,
    pub cancel_token: String,
    pub target_id: String,
    pub target_revision: Option<i64>,
    pub kind: Kind,
    #[serde(default)]
    pub priority: Priority,
    pub deadline_unix_ms: u64,
    #[serde(default)]
    pub refresh: bool,
    #[serde(default)]
    pub expected_files: BTreeMap<String, String>,
    /// Explicit per-request admission ceiling for `deadline_unix_ms`, clamped
    /// to at most 600 seconds. Upload requests are the one class that opts in
    /// (a large transfer legitimately outruns the interactive budget); every
    /// other request keeps the 120-second default regardless of the deadline
    /// it carries. Admission is granted by this explicit request parameter,
    /// never by command or provider identity.
    #[serde(default)]
    pub deadline_ceiling_ms: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Failure {
    pub code: String,
    pub stage: String,
    pub reason: String,
    pub message: String,
    pub action: String,
    pub request_id: Option<String>,
    pub target_id: Option<String>,
    pub target_revision: Option<i64>,
    pub outcome: String,
    pub retryable: bool,
    pub exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub receipt: Option<super::transaction_types::Receipt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release_url: Option<String>,
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Existing adapter ports return String. Preserve this envelope across
        // those ports instead of flattening the stage at the IPC boundary.
        write!(f, "cliora:remote:{}", serde_json::to_string(self).unwrap_or_default())
    }
}

pub struct Context {
    request: Option<Request>,
    files: Mutex<BTreeMap<String, String>>,
    pub kind: Kind,
    priority: Priority,
    refresh_reads: bool,
    parent: Option<Arc<Context>>,
    deadline: Instant,
    cancelled: AtomicBool,
    dispatched: AtomicBool,
    accepted: AtomicBool,
    identity: Mutex<Option<String>>,
    target_id: Mutex<Option<String>>,
    destination: Mutex<Option<String>>,
    phase: Mutex<&'static str>,
    observations: Mutex<Vec<(u64, Weak<Context>)>>,
    parent_observation: Mutex<Option<u64>>,
    cancel_hooks: Mutex<Vec<Box<dyn FnOnce() + Send>>>,
}

thread_local! { static CURRENT: RefCell<Option<Arc<Context>>> = const { RefCell::new(None) }; }

pub fn current() -> Option<Arc<Context>> { CURRENT.with(|slot| slot.borrow().clone()) }

pub fn scoped<T>(context: Arc<Context>, operation: impl FnOnce() -> T) -> T {
    struct Restore(Option<Arc<Context>>);
    impl Drop for Restore { fn drop(&mut self) { CURRENT.with(|slot| *slot.borrow_mut() = self.0.take()); } }
    let _restore = Restore(CURRENT.with(|slot| slot.replace(Some(context))));
    operation()
}

impl Context {
    pub fn local(kind: Kind, timeout: Duration) -> Arc<Self> {
        Arc::new(Self { files: Mutex::new(BTreeMap::new()), request: None, kind, priority: Priority::Interactive, refresh_reads: false, parent: None,
            deadline: Instant::now() + timeout, cancelled: AtomicBool::new(false),
            dispatched: AtomicBool::new(false), accepted: AtomicBool::new(false), identity: Mutex::new(None), target_id: Mutex::new(None), destination: Mutex::new(None), phase: Mutex::new("worker_queue"), observations: Mutex::new(Vec::new()), parent_observation: Mutex::new(None), cancel_hooks: Mutex::new(Vec::new()) })
    }

    /// A detached context for housekeeping work (for example the pending
    /// upload re-check after a successful operation): background priority can
    /// never take the final foreground admission slot, so the UI stays
    /// responsive while the check runs.
    pub fn background(kind: Kind, timeout: Duration) -> Arc<Self> {
        let mut context = Self::local(kind, timeout);
        if let Some(inner) = Arc::get_mut(&mut context) {
            inner.priority = Priority::Background;
        }
        context
    }

    pub fn check(&self) -> Result<(), RemoteError> {
        if let Some(parent) = &self.parent {
            if let Err(error) = parent.check() {
                let reason = match &error { RemoteError::Operation(failure) => failure.reason.as_str(), _ => "cancelled" };
                return Err(self.failure(reason, "远程操作已取消或超时"));
            }
        }
        if self.cancelled.load(Ordering::Acquire) { return Err(self.failure("cancelled", "远程操作已取消")); }
        if Instant::now() >= self.deadline { return Err(self.failure("timeout", "远程连接超时（包含排队和重试）")); }
        Ok(())
    }

    pub fn accept_persistent_launch(&self) { self.accepted.store(true, Ordering::Release); }
    pub fn accepted_persistent_launch(&self) -> bool { self.accepted.load(Ordering::Acquire) }

    pub fn request_id(&self) -> Option<String> { self.request.as_ref().map(|r| r.request_id.clone()) }
    pub fn record_file(&self, path: &str, version: String) { self.files.lock().unwrap_or_else(|e| e.into_inner()).insert(path.into(), version); }
    pub fn file_versions(&self) -> BTreeMap<String, String> { self.files.lock().unwrap_or_else(|e| e.into_inner()).clone() }
    pub fn merge_files(&self, versions: BTreeMap<String, String>) { self.files.lock().unwrap_or_else(|e| e.into_inner()).extend(versions); }
    pub fn expected_files(&self) -> BTreeMap<String, String> { self.request.as_ref().map(|r| r.expected_files.clone()).unwrap_or_default() }
    pub fn refresh(&self) -> bool { self.refresh_reads }
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
            || self.parent.as_ref().is_some_and(|parent| parent.is_cancelled())
    }

    fn fire_cancel_hooks(&self) {
        let hooks: Vec<_> = {
            let mut guard = self.cancel_hooks.lock().unwrap_or_else(|e| e.into_inner());
            std::mem::take(&mut *guard)
        };
        for hook in hooks {
            hook();
        }
    }

    /// Registers a one-shot callback invoked when this context (or an ancestor)
    /// is cancelled. If already cancelled, invokes `hook` immediately.
    pub fn on_cancel(&self, hook: impl FnOnce() + Send + 'static) {
        if self.is_cancelled() {
            hook();
            return;
        }
        let mut guard = self.cancel_hooks.lock().unwrap_or_else(|e| e.into_inner());
        if self.is_cancelled() {
            drop(guard);
            hook();
            return;
        }
        guard.push(Box::new(hook));
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        self.fire_cancel_hooks();
        gate().ready.notify_all();
        agent_gate().ready.notify_all();
    }
    pub fn bound_target_id(&self) -> Option<String> { self.target_id.lock().unwrap_or_else(|e| e.into_inner()).clone() }
    pub fn child(self: &Arc<Self>, budget: Duration) -> Arc<Self> {
        let mut child = Self::local(self.kind, budget.min(self.remaining()));
        if let Some(context) = Arc::get_mut(&mut child) {
            context.priority = self.priority;
            context.refresh_reads = self.refresh();
            context.parent = Some(self.clone());
        }
        let token = self.add_observation(&child);
        *child.parent_observation.lock().unwrap_or_else(|e| e.into_inner()) = Some(token);
        let weak = Arc::downgrade(&child);
        self.on_cancel(move || {
            if let Some(child) = weak.upgrade() {
                child.fire_cancel_hooks();
            }
        });
        child
    }

    pub fn read_child(self: &Arc<Self>, budget: Duration) -> Arc<Self> {
        let mut child = Self::local(Kind::Read, budget.min(self.remaining()));
        if let Some(context) = Arc::get_mut(&mut child) {
            context.priority = self.priority; context.refresh_reads = self.refresh(); context.parent = Some(self.clone());
        }
        let token = self.add_observation(&child);
        *child.parent_observation.lock().unwrap_or_else(|e| e.into_inner()) = Some(token);
        let weak = Arc::downgrade(&child);
        self.on_cancel(move || {
            if let Some(child) = weak.upgrade() {
                child.fire_cancel_hooks();
            }
        });
        child
    }

    pub fn shared_read(&self) -> Arc<Self> {
        let mut context = Self::local(Kind::Read, Duration::from_secs(120));
        if let Some(shared) = Arc::get_mut(&mut context) { shared.priority = self.priority; shared.refresh_reads = self.refresh(); }
        context
    }

    fn add_observation(&self, execution: &Arc<Context>) -> u64 {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let token = NEXT.fetch_add(1, Ordering::Relaxed);
        self.observations.lock().unwrap_or_else(|e| e.into_inner()).push((token, Arc::downgrade(execution)));
        token
    }

    pub fn observe(self: &Arc<Self>, execution: &Arc<Context>) -> PhaseObservation {
        PhaseObservation { owner: self.clone(), execution: execution.clone(), token: self.add_observation(execution) }
    }

    fn finish_observation(&self, token: u64, phase: &'static str) {
        self.set_phase(phase);
        self.observations.lock().unwrap_or_else(|e| e.into_inner()).retain(|(id, _)| *id != token);
    }

    fn effective_phase(&self) -> &'static str {
        let observations: Vec<_> = self.observations.lock().unwrap_or_else(|e| e.into_inner()).iter()
            .filter_map(|(_, observed)| observed.upgrade()).collect();
        // An aggregate may have independent sources in several phases. Report
        // real active process work before queued work, never a fabricated stage.
        observations.iter().map(|context| context.effective_phase()).max_by_key(|phase| match *phase {
            "process_wait" => 4, "dispatch" => 3, "retry_wait" => 2, "queue" => 1, _ => 0,
        }).unwrap_or_else(|| *self.phase.lock().unwrap_or_else(|e| e.into_inner()))
    }

    fn request_identity(&self) -> Option<&Request> {
        self.request.as_ref().or_else(|| self.parent.as_ref().and_then(|parent| parent.request_identity()))
    }

    pub fn subscriber_error(&self, error: RemoteError) -> RemoteError {
        let mut failure = match error {
            RemoteError::Operation(failure) => failure,
            RemoteError::Storage(ref message) => match message.strip_prefix("cliora:remote:").and_then(|json| serde_json::from_str::<Failure>(json).ok()) {
                Some(failure) => Box::new(failure), None => return error,
            },
            _ => return error,
        };
        let request = self.request_identity();
        failure.request_id = request.map(|request| request.request_id.clone());
        failure.target_id = request.map(|request| request.target_id.clone());
        failure.target_revision = request.and_then(|request| request.target_revision);
        RemoteError::Operation(failure)
    }

    pub fn remaining(&self) -> Duration { self.deadline.saturating_duration_since(Instant::now()) }
    pub fn dispatched(&self) { self.dispatched.store(true, Ordering::Release); self.set_phase("process_wait"); }
    pub fn set_phase(&self, phase: &'static str) { *self.phase.lock().unwrap_or_else(|e| e.into_inner()) = phase; }

    pub fn bind(&self, target: &RemoteTarget) -> Result<(), RemoteError> {
        if let Some(request) = &self.request {
            if request.target_id != target.id || request.target_revision.is_some_and(|revision| revision != target.updated_at) {
                return Err(self.failure("identity", "远程主机配置已变化，请刷新后重试"));
            }
        }
        let identity = target_identity(target);
        let mut bound = self.identity.lock().unwrap_or_else(|e| e.into_inner());
        if bound.as_ref().is_some_and(|previous| previous != &identity) {
            return Err(self.failure("identity", "远程请求不能跨主机身份执行"));
        }
        *bound = Some(identity);
        *self.target_id.lock().unwrap_or_else(|e| e.into_inner()) = Some(target.id.clone());
        *self.destination.lock().unwrap_or_else(|e| e.into_inner()) = Some(format!("{}@{}:{}", target.user, target.host, target.port));
        self.check()
    }

    pub fn failure(&self, stage: &str, message: &str) -> RemoteError {
        let uncertain = self.kind == Kind::Write && self.dispatched.load(Ordering::Acquire)
            && matches!(stage, "connect" | "timeout" | "cancelled" | "unknown" | "cleanup");
        let action = match stage {
            "client_arguments" => "本机 SSH/SFTP 启动参数不兼容，请更新 Cliora 或检查所配置的客户端。",
            _ if uncertain => "远端可能已执行；请核查目标状态，不要直接重复提交。",
            "authentication" => "检查所选主机的凭据或密钥后重试。",
            "host_key" => "通过可信渠道核实主机指纹，再更新 known_hosts。",
            "permission" => "检查远端目标目录和文件权限。",
            "directory_missing" => "检查父目录路径；请先创建已有目录下的直接子目录。",
            "directory_type" => "选择一个目录，不能使用普通文件作为父目录。",
            "directory_access" => "无法确认目录状态；检查路径、祖先目录权限及远端文件系统后再操作。",
            "dependency" => "检查远端所需命令和会话依赖。",
            "cancelled" => "需要时重新发起读取。",
            "identity" => "刷新主机配置并重新发起操作。",
            "agent_unsupported_platform" => "当前远端主机操作系统或架构不在受支持列表（支持 Linux x86_64/arm64、macOS arm64、Windows x86_64）。",
            "agent_download_failed" => "可重试下载远端 Agent，或在离线/受限网络环境中手动导入本地已签名 Agent 归档包。",
            "agent_verify_failed" => "远端 Agent 归档包签名、版本或校验和不匹配，请重新下载官方发布包或核对手动导入文件。",
            "agent_remote_permission" => "检查远端主机用户目录（~/.cliora/agent 或 %LOCALAPPDATA%\\Cliora\\agent）的写权限、属主与执行权限，且不能为符号链接。",
            "agent_handshake_failed" => "远端 Agent 进程未能完成协议握手；检查远端磁盘空间、架构兼容性及登录脚本标准输出。",
            _ => "检查网络与远端状态后重试。",
        };
        let retryable = !uncertain
            && ((self.kind == Kind::Read && matches!(stage, "connect" | "agent_handshake_failed"))
                || stage == "agent_download_failed");
        RemoteError::Operation(Box::new(Failure {
            code: if uncertain { "remote_unknown".into() } else { format!("remote_{stage}") },
            stage: if matches!(stage, "cancelled" | "timeout") { self.effective_phase().into() } else { stage.into() },
            reason: stage.into(),
            message: if message.trim().is_empty() { "远程操作失败，远端未返回错误详情。".into() } else { message.chars().take(500).collect() },
            action: action.into(),
            request_id: self.request_identity().map(|r| r.request_id.clone()),
            target_id: self.request_identity().map(|r| r.target_id.clone()),
            target_revision: self.request_identity().and_then(|r| r.target_revision),
            outcome: if uncertain { "unknown" } else { "failed" }.into(),
            receipt: None,
            exit_code: None,
            retryable,
            agent_target: None,
            release_url: None,
        }))
    }

    pub fn failure_with_agent(
        &self,
        stage: &str,
        message: &str,
        agent_target: Option<String>,
        release_url: Option<String>,
    ) -> RemoteError {
        let RemoteError::Operation(mut failure) = self.failure(stage, message) else { unreachable!() };
        failure.agent_target = agent_target;
        failure.release_url = release_url;
        RemoteError::Operation(failure)
    }

    pub fn failure_with_exit(&self, stage: &str, message: &str, exit_code: Option<i32>) -> RemoteError {
        let RemoteError::Operation(mut failure) = self.failure(stage, message) else { unreachable!() };
        failure.exit_code = exit_code;
        RemoteError::Operation(failure)
    }

    pub fn pause(&self, duration: Duration) -> Result<(), RemoteError> {
        self.set_phase("retry_wait");
        let end = Instant::now() + duration;
        while Instant::now() < end {
            self.check()?;
            std::thread::sleep(Duration::from_millis(10).min(end.saturating_duration_since(Instant::now())).min(self.remaining()));
        }
        self.check()
    }
}

pub struct PhaseObservation { owner: Arc<Context>, execution: Arc<Context>, token: u64 }
impl Drop for PhaseObservation {
    fn drop(&mut self) { self.owner.finish_observation(self.token, self.execution.effective_phase()); }
}
impl Drop for Context {
    fn drop(&mut self) {
        if let (Some(parent), Some(token)) = (&self.parent, *self.parent_observation.lock().unwrap_or_else(|e| e.into_inner())) {
            parent.finish_observation(token, self.effective_phase());
        }
    }
}

/// Secret-free identity suitable for cache keys. Authentication saves advance
/// updated_at, including saves made within the same wall-clock second.
pub fn target_identity(target: &RemoteTarget) -> String {
    let mut identity = target.clone();
    identity.name.clear(); // Display labels never change the connection or recovery authority.
    cliora_core::hex_lower(&Sha256::digest(serde_json::to_vec(&identity).unwrap_or_default()))
}

struct Registration { owner: String, token: String, context: Arc<Context> }
struct Registry { active: HashMap<String, Registration>, cancelled: HashMap<(String, String, String), Instant> }
fn registry() -> &'static Mutex<Registry> {
    static REGISTRY: OnceLock<Mutex<Registry>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(Registry { active: HashMap::new(), cancelled: HashMap::new() }))
}

pub struct Lease { id: String, pub context: Arc<Context> }
impl Drop for Lease {
    fn drop(&mut self) { registry().lock().unwrap_or_else(|e| e.into_inner()).active.remove(&self.id); }
}

pub fn register(owner: &str, request: Request, kind: Kind) -> Result<Lease, RemoteError> {
    let invalid = || Context::local(kind, Duration::from_secs(40)).failure("identity", "无效或重复的远程请求身份");
    if uuid::Uuid::parse_str(&request.request_id).is_err() || uuid::Uuid::parse_str(&request.cancel_token).is_err()
        || request.kind != kind || request.target_id.len() > 256
        || request.expected_files.len() > EXPECTED_FILES_LIMIT
        || request.expected_files.iter().map(|(path, hash)| path.len() + hash.len()).sum::<usize>() > EXPECTED_FILES_BYTES
        || request.expected_files.iter().any(|(path, hash)| !super::transaction_types::valid_path(path) || !super::transaction_types::valid_hash(hash)) { return Err(invalid()); }
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
    // An explicit ceiling is still bounded to the 600-second maximum; requests
    // without one keep the 120-second interactive budget.
    let budget = match request.deadline_ceiling_ms {
        Some(ceiling) => Duration::from_millis(ceiling).min(DEADLINE_BUDGET_MAX),
        None => DEADLINE_BUDGET,
    };
    let remaining = request.deadline_unix_ms.saturating_sub(now).min(budget.as_millis() as u64);
    let mut registry = registry().lock().unwrap_or_else(|e| e.into_inner());
    registry.cancelled.retain(|_, at| at.elapsed() < Duration::from_secs(120));
    if registry.active.contains_key(&request.request_id) || registry.active.len() >= 1024 { return Err(invalid()); }
    let cancelled = registry.cancelled.remove(&(owner.into(), request.request_id.clone(), request.cancel_token.clone())).is_some();
    let context = Arc::new(Context { files: Mutex::new(BTreeMap::new()), priority: request.priority, refresh_reads: request.refresh, parent: None, kind, deadline: Instant::now() + Duration::from_millis(remaining),
        cancelled: AtomicBool::new(cancelled), dispatched: AtomicBool::new(false), accepted: AtomicBool::new(false), identity: Mutex::new(None), target_id: Mutex::new(None), destination: Mutex::new(None), phase: Mutex::new("worker_queue"), observations: Mutex::new(Vec::new()), parent_observation: Mutex::new(None), cancel_hooks: Mutex::new(Vec::new()), request: Some(request.clone()) });
    registry.active.insert(request.request_id.clone(), Registration { owner: owner.into(), token: request.cancel_token, context: context.clone() });
    Ok(Lease { id: request.request_id, context })
}

pub fn cancel(owner: &str, id: &str, token: &str) -> bool {
    let target_context = {
        let mut registry = registry().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = registry.active.get(id) {
            if entry.owner != owner || entry.token != token { return false; }
            Some(entry.context.clone())
        } else {
            // Cancellation can overtake the operation IPC. Bounded tombstones prevent
            // that race from starting an already abandoned process.
            registry.cancelled.retain(|_, at| at.elapsed() < Duration::from_secs(120));
            if registry.cancelled.len() < 1024 && uuid::Uuid::parse_str(id).is_ok() && uuid::Uuid::parse_str(token).is_ok() {
                registry.cancelled.insert((owner.into(), id.into(), token.into()), Instant::now());
            }
            None
        }
    };
    if let Some(context) = target_context {
        context.cancel();
        return true;
    }
    false
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GateLimits {
    pub host_limit: usize,
    pub host_background_limit: usize,
    pub global_limit: usize,
    pub global_background_limit: usize,
    pub host_queue_limit: usize,
    pub global_queue_limit: usize,
}

impl GateLimits {
    pub const fn cold_ssh() -> Self {
        Self {
            host_limit: HOST_LIMIT,
            host_background_limit: HOST_LIMIT - 1,
            global_limit: GLOBAL_LIMIT,
            global_background_limit: GLOBAL_LIMIT - 1,
            host_queue_limit: HOST_QUEUE_LIMIT,
            global_queue_limit: QUEUE_LIMIT,
        }
    }

    pub const fn agent_mux() -> Self {
        Self {
            host_limit: AGENT_HOST_LIMIT,
            host_background_limit: AGENT_HOST_BACKGROUND_LIMIT,
            global_limit: AGENT_GLOBAL_LIMIT,
            global_background_limit: AGENT_GLOBAL_BACKGROUND_LIMIT,
            host_queue_limit: AGENT_HOST_QUEUE_LIMIT,
            global_queue_limit: AGENT_QUEUE_LIMIT,
        }
    }
}

struct Waiting { ticket: u64, destination: String, priority: Priority }
#[derive(Default)]
struct State { inflight: BTreeMap<String, usize>, background_inflight: BTreeMap<String, usize>, queue: VecDeque<Waiting>, next: u64, interactive_streak: usize, last_host: String }
pub struct Gate { state: Mutex<State>, ready: Condvar, limits: GateLimits }
impl Default for Gate { fn default() -> Self { Self::with_limits(GateLimits::cold_ssh()) } }
fn gate() -> &'static Gate { static GATE: OnceLock<Gate> = OnceLock::new(); GATE.get_or_init(Gate::default) }
fn agent_gate() -> &'static Gate { static AGENT_GATE: OnceLock<Gate> = OnceLock::new(); AGENT_GATE.get_or_init(Gate::agent_mux) }

pub struct Slot<'a> { gate: &'a Gate, destination: String, background: bool }
impl Drop for Slot<'_> {
    fn drop(&mut self) {
        let mut state = self.gate.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(count) = state.inflight.get_mut(&self.destination) { *count -= 1; if *count == 0 { state.inflight.remove(&self.destination); } }
        if self.background {
            if let Some(count) = state.background_inflight.get_mut(&self.destination) {
                *count -= 1;
                if *count == 0 { state.background_inflight.remove(&self.destination); }
            }
        }
        self.gate.ready.notify_all();
    }
}

impl Gate {
    pub fn with_limits(limits: GateLimits) -> Self {
        Self { state: Mutex::new(State::default()), ready: Condvar::new(), limits }
    }

    pub fn agent_mux() -> Self {
        Self::with_limits(GateLimits::agent_mux())
    }

    fn selected_with_limits(state: &State, limits: GateLimits) -> Option<u64> {
        if state.inflight.values().sum::<usize>() >= limits.global_limit { return None; }
        let background_total = state.background_inflight.values().sum::<usize>();
        let eligible: Vec<_> = state.queue.iter().filter(|w| {
            state.inflight.get(&w.destination).copied().unwrap_or(0) < limits.host_limit
                // Background-only work cannot consume foreground-reserved slots.
                && (w.priority != Priority::Background || (background_total < limits.global_background_limit
                    && state.background_inflight.get(&w.destination).copied().unwrap_or(0) < limits.host_background_limit))
        }).collect();
        let preferred = if state.interactive_streak >= 3 { Priority::Background } else { Priority::Interactive };
        let priority = if eligible.iter().any(|w| w.priority == preferred) { preferred } else if preferred == Priority::Interactive { Priority::Background } else { Priority::Interactive };
        // Rotate destinations while preserving FIFO order within each class.
        eligible.iter().find(|w| w.priority == priority && w.destination != state.last_host)
            .or_else(|| eligible.iter().find(|w| w.priority == priority)).map(|w| w.ticket)
    }

    #[cfg(test)]
    fn selected(state: &State) -> Option<u64> {
        Self::selected_with_limits(state, GateLimits::cold_ssh())
    }

    pub fn acquire<'a>(&'a self, destination: &str, context: &Context) -> Result<Slot<'a>, RemoteError> {
        context.set_phase("queue");
        context.check()?;
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.queue.len() >= self.limits.global_queue_limit || state.queue.iter().filter(|w| w.destination == destination).count() >= self.limits.host_queue_limit {
            return Err(context.failure("queue", "远程操作队列已满，请稍后再试"));
        }
        state.next += 1;
        let ticket = state.next;
        state.queue.push_back(Waiting { ticket, destination: destination.into(), priority: context.priority });
        loop {
            if let Err(error) = context.check() {
                state.queue.retain(|w| w.ticket != ticket);
                self.ready.notify_all();
                return Err(error);
            }
            if Self::selected_with_limits(&state, self.limits) == Some(ticket) {
                state.queue.retain(|w| w.ticket != ticket);
                *state.inflight.entry(destination.into()).or_default() += 1;
                if context.priority == Priority::Background { *state.background_inflight.entry(destination.into()).or_default() += 1; }
                state.last_host = destination.into();
                state.interactive_streak = if context.priority == Priority::Interactive { state.interactive_streak + 1 } else { 0 };
                self.ready.notify_all();
                context.set_phase("dispatch");
                return Ok(Slot { gate: self, destination: destination.into(), background: context.priority == Priority::Background });
            }
            state = self.ready.wait_timeout(state, Duration::from_millis(20).min(context.remaining())).unwrap_or_else(|e| e.into_inner()).0;
        }
    }
}

/// Conservative admission gate for cold SSH handshakes and terminal launches.
pub fn acquire(target: &RemoteTarget, context: &Context) -> Result<Slot<'static>, RemoteError> {
    context.bind(target)?;
    gate().acquire(&format!("{}@{}:{}", target.user, target.host, target.port), context)
}

/// Higher-concurrency admission gate for multiplexed RPCs over an established
/// persistent remote agent channel, preserving foreground slots and cancellation.
pub fn acquire_agent(target: &RemoteTarget, context: &Context) -> Result<Slot<'static>, RemoteError> {
    context.bind(target)?;
    agent_gate().acquire(&format!("{}@{}:{}", target.user, target.host, target.port), context)
}

pub fn acquire_bound(context: &Context) -> Result<Option<Slot<'static>>, RemoteError> {
    let destination = context.destination.lock().unwrap_or_else(|e| e.into_inner()).clone();
    destination.map(|destination| gate().acquire(&destination, context)).transpose()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(kind: Kind, timeout: u64) -> Request {
        Request {
            expected_files: BTreeMap::new(),
            request_id: uuid::Uuid::new_v4().to_string(), cancel_token: uuid::Uuid::new_v4().to_string(),
            target_id: "fixture".into(), target_revision: Some(7), kind, priority: Priority::Interactive, refresh: false,
            deadline_unix_ms: SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64 + timeout,
            deadline_ceiling_ms: None,
        }
    }

    #[test]
    fn only_an_explicit_ceiling_extends_the_deadline_and_600s_is_the_maximum() {
        // Without an explicit ceiling a 600-second upload deadline still gets
        // the ordinary 120-second interactive budget.
        let lease = register("deadline", request(Kind::Write, 600_000), Kind::Write).unwrap();
        assert!(lease.context.remaining() <= DEADLINE_BUDGET);
        drop(lease);

        // Upload requests opt in explicitly and may run up to 600 seconds.
        let mut upload = request(Kind::Write, 600_000);
        upload.deadline_ceiling_ms = Some(600_000);
        let lease = register("deadline", upload, Kind::Write).unwrap();
        assert!(lease.context.remaining() > DEADLINE_BUDGET);
        assert!(lease.context.remaining() <= DEADLINE_BUDGET_MAX);
        drop(lease);

        // The explicit ceiling itself stays bounded to the 600-second maximum.
        let mut oversized = request(Kind::Write, 3_600_000);
        oversized.deadline_ceiling_ms = Some(3_600_000);
        let lease = register("deadline", oversized, Kind::Write).unwrap();
        assert!(lease.context.remaining() <= DEADLINE_BUDGET_MAX);
    }

    #[test]
    fn background_contexts_never_compete_for_the_final_foreground_slot() {
        let context = Context::background(Kind::Read, Duration::from_secs(2));
        let mut state = State::default();
        for index in 0..GLOBAL_LIMIT {
            state.inflight.insert(format!("host-{index}"), 1);
            state.background_inflight.insert(format!("host-{index}"), 1);
        }
        state.queue.push_back(Waiting { ticket: 1, destination: "sweep".into(), priority: context.priority });
        assert_eq!(context.priority, Priority::Background);
        assert_eq!(Gate::selected(&state), None, "a saturated gate must not admit background housekeeping");
    }

    #[test]
    fn inventory_baselines_have_independent_explicit_count_and_byte_bounds() {
        let mut inventory = request(Kind::Write, 1000);
        inventory.expected_files = (0..8192).map(|n| (format!("$HOME/.fixture/skills/{n}/SKILL.md"), "a".repeat(64))).collect();
        assert!(register("large-inventory", inventory.clone(), Kind::Write).is_ok());
        inventory.request_id = uuid::Uuid::new_v4().to_string();
        inventory.expected_files = (0..=EXPECTED_FILES_LIMIT).map(|n| (format!("$HOME/{n}"), "missing".into())).collect();
        assert!(register("too-many", inventory.clone(), Kind::Write).is_err());
        inventory.expected_files = (0..1100).map(|n| (format!("$HOME/{}/{}", "x".repeat(3900), n), "a".repeat(64))).collect();
        assert!(register("too-many-bytes", inventory.clone(), Kind::Write).is_err());
        inventory.expected_files = BTreeMap::from([("$HOME/../unsafe".into(), "missing".into())]);
        assert!(register("unsafe", inventory, Kind::Write).is_err());
    }

    #[test]
    fn early_cancel_and_ownership_are_enforced() {
        let request = request(Kind::Read, 1000);
        assert!(!cancel("owner", &request.request_id, &request.cancel_token));
        let lease = register("owner", request.clone(), Kind::Read).unwrap();
        assert!(matches!(lease.context.check(), Err(RemoteError::Operation(failure)) if failure.reason == "cancelled"));
        drop(lease);
        let request = request_for_owner();
        let lease = register("owner", request.clone(), Kind::Read).unwrap();
        assert!(!cancel("other", &request.request_id, &request.cancel_token));
        assert!(!cancel("owner", &request.request_id, &uuid::Uuid::new_v4().to_string()));
        assert!(lease.context.check().is_ok());
        assert!(register("owner", request.clone(), Kind::Read).is_err());
        assert!(cancel("owner", &request.request_id, &request.cancel_token));
        assert!(lease.context.check().is_err());
    }

    fn request_for_owner() -> Request { request(Kind::Read, 1000) }

    #[test]
    fn ipc_cannot_classify_a_write_as_a_read() {
        assert!(register("owner", request(Kind::Read, 1000), Kind::Write).is_err());
    }

    #[test]
    fn request_revision_and_target_are_validated_before_admission() {
        let target = RemoteTarget {
            id: "fixture".into(), name: "fixture".into(), host: "fixture.invalid".into(), port: 22,
            user: "fixture".into(), auth_method: "key".into(), identity_file: None, ssh_config: None,
            default_path: None, enabled: true, created_at: 1, updated_at: 7,
        };
        let lease = register("owner", request(Kind::Read, 1000), Kind::Read).unwrap();
        lease.context.bind(&target).unwrap();
        let mut changed = target.clone();
        changed.host = "different.invalid".into();
        assert!(lease.context.bind(&changed).is_err());
        changed = target.clone();
        changed.updated_at += 1;
        assert!(lease.context.bind(&changed).is_err());
        changed = target;
        changed.id = "other".into();
        assert!(lease.context.bind(&changed).is_err());
    }

    #[test]
    fn queued_cancellation_releases_admission_without_dispatching() {
        let gate = Arc::new(Gate::default());
        let context = Context::local(Kind::Read, Duration::from_secs(2));
        let first = gate.acquire("slow", &context).unwrap();
        let second = gate.acquire("slow", &context).unwrap();
        let request = request(Kind::Read, 2000);
        let lease = register("owner", request.clone(), Kind::Read).unwrap();
        let waiting = lease.context.clone();
        let waiting_gate = gate.clone();
        let thread = std::thread::spawn(move || {
            waiting_gate.acquire("slow", &waiting).err().unwrap()
        });
        let start = Instant::now();
        while gate.state.lock().unwrap().queue.is_empty() && start.elapsed() < Duration::from_secs(1) { std::thread::yield_now(); }
        assert!(!gate.state.lock().unwrap().queue.is_empty());
        assert!(cancel("owner", &request.request_id, &request.cancel_token));
        let RemoteError::Operation(failure) = thread.join().unwrap() else { panic!("missing failure") };
        assert_eq!(failure.stage, "queue");
        assert_eq!(failure.reason, "cancelled");
        assert_eq!(failure.outcome, "failed");
        assert!(gate.state.lock().unwrap().queue.is_empty());
        drop((first, second));
    }

    #[test]
    fn a_total_deadline_is_not_renewed_and_queued_work_is_released() {
        let gate = Gate::default();
        let context = Context::local(Kind::Read, Duration::from_secs(1));
        let first = gate.acquire("slow", &context).unwrap();
        let second = gate.acquire("slow", &context).unwrap();
        let waiting = Context::local(Kind::Read, Duration::from_millis(45));
        let at = Instant::now();
        assert!(gate.acquire("slow", &waiting).is_err());
        assert!(at.elapsed() < Duration::from_millis(250));
        assert!(gate.state.lock().unwrap().queue.is_empty());
        // One saturated destination does not consume another host's budget.
        let other = gate.acquire("healthy", &context).unwrap();
        drop((first, second, other));
        assert!(gate.state.lock().unwrap().inflight.is_empty());
    }

    #[test]
    fn global_bound_priority_and_background_fairness_are_explicit() {
        let mut state = State::default();
        state.queue.push_back(Waiting { ticket: 1, destination: "a".into(), priority: Priority::Background });
        state.queue.push_back(Waiting { ticket: 2, destination: "a".into(), priority: Priority::Interactive });
        state.queue.push_back(Waiting { ticket: 3, destination: "b".into(), priority: Priority::Interactive });
        assert_eq!(Gate::selected(&state), Some(2));
        state.last_host = "a".into();
        assert_eq!(Gate::selected(&state), Some(3));
        state.interactive_streak = 3;
        assert_eq!(Gate::selected(&state), Some(1));
        for index in 0..GLOBAL_LIMIT { state.inflight.insert(format!("host-{index}"), 1); }
        assert_eq!(Gate::selected(&state), None);
    }

    #[test]
    fn background_work_preserves_foreground_capacity_per_host_and_globally() {
        let mut state = State::default();
        state.inflight.insert("a".into(), 1);
        state.background_inflight.insert("a".into(), 1);
        state.queue.push_back(Waiting { ticket: 1, destination: "a".into(), priority: Priority::Background });
        assert_eq!(Gate::selected(&state), None);
        state.queue.push_back(Waiting { ticket: 2, destination: "a".into(), priority: Priority::Interactive });
        assert_eq!(Gate::selected(&state), Some(2));
        state.queue.clear();
        state.inflight.clear();
        state.background_inflight.clear();
        for index in 0..GLOBAL_LIMIT - 1 {
            state.inflight.insert(format!("host-{index}"), 1);
            state.background_inflight.insert(format!("host-{index}"), 1);
        }
        state.queue.push_back(Waiting { ticket: 3, destination: "another".into(), priority: Priority::Background });
        assert_eq!(Gate::selected(&state), None);
        state.queue.push_back(Waiting { ticket: 4, destination: "another".into(), priority: Priority::Interactive });
        assert_eq!(Gate::selected(&state), Some(4));
    }

    #[test]
    fn cancellation_after_dispatch_is_unknown_only_for_writes() {
        for kind in [Kind::Read, Kind::Write] {
            let context = Context::local(kind, Duration::from_secs(1));
            context.dispatched();
            let RemoteError::Operation(failure) = context.failure("cancelled", "cancelled") else { unreachable!() };
            assert_eq!(failure.outcome, if kind == Kind::Write { "unknown" } else { "failed" });
            let RemoteError::Operation(failure) = context.failure("authentication", "denied") else { unreachable!() };
            assert_eq!(failure.outcome, "failed");
        }
    }

    #[test]
    fn agent_mux_gate_allows_eight_per_host_while_reserving_foreground_slots() {
        let gate = Gate::agent_mux();
        let bg = Context::background(Kind::Read, Duration::from_secs(2));
        let fg = Context::local(Kind::Read, Duration::from_secs(2));
        let mut bg_slots = Vec::new();
        for _ in 0..AGENT_HOST_BACKGROUND_LIMIT {
            bg_slots.push(gate.acquire("host-a", &bg).unwrap());
        }
        // A 5th background request on the same host must wait while foreground still has 4 slots.
        let bg_blocked = Context::background(Kind::Read, Duration::from_millis(40));
        assert!(gate.acquire("host-a", &bg_blocked).is_err());

        let mut fg_slots = Vec::new();
        for _ in 0..(AGENT_HOST_LIMIT - AGENT_HOST_BACKGROUND_LIMIT) {
            fg_slots.push(gate.acquire("host-a", &fg).unwrap());
        }
        // 8th slot filled -> 9th foreground must wait.
        let fg_blocked = Context::local(Kind::Read, Duration::from_millis(40));
        assert!(gate.acquire("host-a", &fg_blocked).is_err());
        drop((bg_slots, fg_slots));
        assert!(gate.state.lock().unwrap().inflight.is_empty());
    }

    #[test]
    fn cancel_hooks_fire_for_direct_and_child_contexts() {
        let parent = Context::local(Kind::Read, Duration::from_secs(2));
        let child = parent.read_child(Duration::from_secs(2));
        let parent_fired = Arc::new(AtomicBool::new(false));
        let child_fired = Arc::new(AtomicBool::new(false));
        let pf = parent_fired.clone();
        let cf = child_fired.clone();
        parent.on_cancel(move || pf.store(true, Ordering::SeqCst));
        child.on_cancel(move || cf.store(true, Ordering::SeqCst));
        assert!(!parent_fired.load(Ordering::SeqCst));
        assert!(!child_fired.load(Ordering::SeqCst));
        parent.cancel();
        assert!(parent_fired.load(Ordering::SeqCst));
        assert!(child_fired.load(Ordering::SeqCst));

        // Registering after cancel fires immediately.
        let late = Arc::new(AtomicBool::new(false));
        let late_clone = late.clone();
        child.on_cancel(move || late_clone.store(true, Ordering::SeqCst));
        assert!(late.load(Ordering::SeqCst));
    }

    #[test]
    fn agent_failure_stages_and_metadata_serialize_cleanly() {
        let context = Context::local(Kind::Read, Duration::from_secs(2));
        for stage in [
            "agent_unsupported_platform",
            "agent_download_failed",
            "agent_verify_failed",
            "agent_remote_permission",
            "agent_handshake_failed",
        ] {
            let RemoteError::Operation(failure) = context.failure_with_agent(
                stage,
                "detail",
                Some("x86_64-unknown-linux-musl".into()),
                Some("https://github.com/sakullla/cliora/releases/tag/v0.4.189".into()),
            ) else {
                unreachable!()
            };
            assert_eq!(failure.code, format!("remote_{stage}"));
            assert_eq!(failure.stage, stage);
            assert_eq!(failure.agent_target.as_deref(), Some("x86_64-unknown-linux-musl"));
            assert!(failure.release_url.is_some());
            assert_eq!(failure.retryable, matches!(stage, "agent_download_failed" | "agent_handshake_failed"));
            let json = serde_json::to_value(&*failure).unwrap();
            assert_eq!(json["agentTarget"], "x86_64-unknown-linux-musl");
            assert!(json["releaseUrl"].is_string());
        }
    }
}
