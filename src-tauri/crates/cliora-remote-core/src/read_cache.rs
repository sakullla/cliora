//! Bounded, secret-free read cache shared by UI and compatibility IPC callers.
//! Each waiter owns only its subscription; the final waiter cancels shared SSH.
use std::collections::HashMap;
use std::any::Any;
use std::sync::{atomic::{AtomicBool, AtomicUsize, Ordering}, Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};
use serde::Serialize;
type Value = Arc<dyn Any + Send + Sync>;
use super::{operations::{self, Context, Kind}, RemoteError, RemoteTarget};

const ENTRY_LIMIT: usize = 96;
const BYTE_LIMIT: usize = 48 * 1024 * 1024;
const TTL: Duration = Duration::from_secs(30);

/// Explicit cache invalidation domains so writing one resource on a remote host
/// only evicts affected entries instead of wiping the entire host cache.
#[derive(Clone, Debug, Eq, PartialEq, Hash)]
pub enum CacheDomain {
    Directories,
    CliProbes,
    ToolStore(String),
    Resources { tool_id: String, kind: String },
    LibraryAndRules,
    Prompts,
    History,
}

impl CacheDomain {
    pub fn tool_store(tool_id: impl Into<String>) -> Self {
        Self::ToolStore(tool_id.into())
    }

    pub fn resources(tool_id: impl Into<String>, kind: impl Into<String>) -> Self {
        Self::Resources {
            tool_id: tool_id.into(),
            kind: kind.into(),
        }
    }
}

struct Entry {
    target: String,
    domains: Vec<CacheDomain>,
    at: Instant,
    value: Value,
    bytes: usize,
    versions: super::transaction_types::Versions,
}
struct Flight {
    target: String,
    domains: Vec<CacheDomain>,
    context: Arc<Context>,
    readers: AtomicUsize,
    invalidated: AtomicBool,
    result: Mutex<Option<Result<Value, RemoteError>>>,
    ready: Condvar,
}
#[derive(Default)]
struct State { entries: HashMap<String, Entry>, flights: HashMap<String, Arc<Flight>>, bytes: usize }
fn state() -> &'static Mutex<State> {
    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(State::default()))
}

/// Full-host invalidation. Used when a target's configuration, credentials,
/// enabled status, or revision changes, or when a host is deleted.
pub fn invalidate(target_id: &str) {
    let mut cache = state().lock().unwrap_or_else(|e| e.into_inner());
    cache.entries.retain(|_, entry| entry.target != target_id);
    cache.bytes = cache.entries.values().map(|entry| entry.bytes).sum();
    cache.flights.retain(|_, flight| {
        if flight.target != target_id { return true; }
        flight.invalidated.store(true, Ordering::Release);
        flight.context.cancel();
        flight.ready.notify_all();
        false
    });
}

/// Invalidate a single resource domain on `target_id` without disturbing
/// unrelated cached reads or in-flight requests on the same host.
pub fn invalidate_domain(target_id: &str, domain: &CacheDomain) {
    invalidate_domains(target_id, std::slice::from_ref(domain));
}

/// Invalidate a set of resource domains on `target_id`.
pub fn invalidate_domains(target_id: &str, domains: &[CacheDomain]) {
    if domains.is_empty() {
        return;
    }
    let mut cache = state().lock().unwrap_or_else(|e| e.into_inner());
    cache.entries.retain(|_, entry| {
        entry.target != target_id || !entry.domains.iter().any(|existing| domains.contains(existing))
    });
    cache.bytes = cache.entries.values().map(|entry| entry.bytes).sum();
    cache.flights.retain(|_, flight| {
        if flight.target != target_id || !flight.domains.iter().any(|existing| domains.contains(existing)) {
            return true;
        }
        flight.invalidated.store(true, Ordering::Release);
        flight.context.cancel();
        flight.ready.notify_all();
        false
    });
}

fn infer_domains(resource: &str) -> Vec<CacheDomain> {
    if resource.starts_with("list_directories:") {
        return vec![CacheDomain::Directories];
    }
    if resource.starts_with("probe_cli:") || resource.starts_with("probe_clis:") {
        return vec![CacheDomain::CliProbes];
    }
    if resource.starts_with("history:") {
        return vec![CacheDomain::History];
    }
    if resource == "prompt_snapshot" || resource.starts_with("prompts:") {
        return vec![CacheDomain::Prompts];
    }
    if resource == "library_json" || resource == "list_rule_placements" || resource.starts_with("library:") {
        return vec![CacheDomain::LibraryAndRules];
    }
    if let Some(rest) = resource
        .strip_prefix("load_tool_store:")
        .or_else(|| resource.strip_prefix("load_scoped_tool_store:"))
        .or_else(|| resource.strip_prefix("read_scope_native:"))
    {
        if let Some(tool_id) = first_quoted_token(rest) {
            return vec![CacheDomain::ToolStore(tool_id)];
        }
    }
    if let Some(rest) = resource.strip_prefix("load_resource_store:") {
        let tokens = quoted_tokens(rest);
        if tokens.len() >= 2 {
            return vec![CacheDomain::Resources {
                tool_id: tokens[0].clone(),
                kind: tokens[1].clone(),
            }];
        }
    }
    if let Some(rest) = resource.strip_prefix("load_resource_stores:") {
        let tokens = quoted_tokens(rest);
        if tokens.len() >= 2 {
            let kind = tokens.last().cloned().unwrap_or_default();
            return tokens[..tokens.len() - 1]
                .iter()
                .map(|tool_id| CacheDomain::Resources {
                    tool_id: tool_id.clone(),
                    kind: kind.clone(),
                })
                .collect();
        }
    }
    Vec::new()
}

fn first_quoted_token(input: &str) -> Option<String> {
    quoted_tokens(input).into_iter().next()
}

fn quoted_tokens(input: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut chars = input.chars();
    while let Some(ch) = chars.next() {
        if ch != '"' {
            continue;
        }
        let mut token = String::new();
        let mut escaped = false;
        for next in chars.by_ref() {
            if escaped {
                token.push(next);
                escaped = false;
            } else if next == '\\' {
                escaped = true;
            } else if next == '"' {
                out.push(token);
                break;
            } else {
                token.push(next);
            }
        }
    }
    out
}

/// Retained success for an explicitly marked stale history source. Identity
/// and write invalidation remove these entries too; this never crosses hosts.
pub fn previous<T: Clone + Send + Sync + 'static>(target: &RemoteTarget, resource: &str) -> Option<T> {
    previous_shared::<T>(target, resource).map(|value| (*value).clone())
}

pub fn previous_shared<T: Send + Sync + 'static>(target: &RemoteTarget, resource: &str) -> Option<Arc<T>> {
    let key = format!("{}:{resource}", operations::target_identity(target));
    state().lock().unwrap_or_else(|e| e.into_inner()).entries.get(&key)
        .and_then(|entry| entry.value.clone().downcast::<T>().ok())
}

pub fn read<T>(target: &RemoteTarget, resource: &str, refresh: bool,
    load: impl FnOnce() -> Result<T, RemoteError> + Send + 'static) -> Result<T, RemoteError>
where T: Serialize + Clone + Send + Sync + 'static {
    read_in_domains(target, infer_domains(resource), resource, refresh, load)
}

pub fn read_in_domain<T>(target: &RemoteTarget, domain: CacheDomain, resource: &str, refresh: bool,
    load: impl FnOnce() -> Result<T, RemoteError> + Send + 'static) -> Result<T, RemoteError>
where T: Serialize + Clone + Send + Sync + 'static {
    read_in_domains(target, vec![domain], resource, refresh, load)
}

pub fn read_in_domains<T>(target: &RemoteTarget, domains: Vec<CacheDomain>, resource: &str, refresh: bool,
    load: impl FnOnce() -> Result<T, RemoteError> + Send + 'static) -> Result<T, RemoteError>
where T: Serialize + Clone + Send + Sync + 'static {
    read_shared_in_domains(target, domains, resource, refresh, load)
        .map(|value| Arc::try_unwrap(value).unwrap_or_else(|value| (*value).clone()))
}

/// Immutable consumers can select a summary or one transcript without copying
/// the entire source. Admission, cancellation and eviction remain shared.
pub fn read_shared<T>(target: &RemoteTarget, resource: &str, refresh: bool,
    load: impl FnOnce() -> Result<T, RemoteError> + Send + 'static) -> Result<Arc<T>, RemoteError>
where T: Serialize + Send + Sync + 'static {
    read_shared_in_domains(target, infer_domains(resource), resource, refresh, load)
}

pub fn read_shared_in_domain<T>(target: &RemoteTarget, domain: CacheDomain, resource: &str, refresh: bool,
    load: impl FnOnce() -> Result<T, RemoteError> + Send + 'static) -> Result<Arc<T>, RemoteError>
where T: Serialize + Send + Sync + 'static {
    read_shared_in_domains(target, vec![domain], resource, refresh, load)
}

pub fn read_shared_in_domains<T>(target: &RemoteTarget, domains: Vec<CacheDomain>, resource: &str, refresh: bool,
    load: impl FnOnce() -> Result<T, RemoteError> + Send + 'static) -> Result<Arc<T>, RemoteError>
where T: Serialize + Send + Sync + 'static {
    let caller = operations::current().unwrap_or_else(|| Context::local(Kind::Read, Duration::from_secs(40)));
    caller.bind(target)?;
    // Read-modify-write must inspect current remote contents and cannot share
    // a cancellable read with other subscribers.
    if caller.kind == Kind::Write { return load().map(Arc::new); }
    caller.check()?;
    let key = format!("{}:{resource}", operations::target_identity(target));
    let mut cache = state().lock().unwrap_or_else(|e| e.into_inner());
    if !refresh && !caller.refresh() {
        if let Some(entry) = cache.entries.get(&key).filter(|entry| entry.at.elapsed() < TTL) {
            caller.merge_files(entry.versions.clone());
            return entry.value.clone().downcast::<T>().map_err(|_| RemoteError::Storage("远程缓存类型无效".into()));
        }
    }
    let mut start = false;
    let flight = if let Some(flight) = cache.flights.get(&key) { flight.clone() } else {
        if cache.flights.len() >= 128 { return Err(caller.failure("queue", "远程读取队列已满")); }
        start = true;
        let flight = Arc::new(Flight {
            target: target.id.clone(),
            domains: domains.clone(),
            context: caller.shared_read(),
            readers: AtomicUsize::new(0),
            invalidated: AtomicBool::new(false),
            result: Mutex::new(None),
            ready: Condvar::new(),
        });
        cache.flights.insert(key.clone(), flight.clone());
        flight
    };
    flight.readers.fetch_add(1, Ordering::AcqRel);
    drop(cache);
    if start {
        let worker = flight.clone();
        let worker_key = key.clone();
        let target = target.clone();
        std::thread::spawn(move || {
            let mut bytes = BYTE_LIMIT + 1;
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| operations::scoped(worker.context.clone(), || {
                worker.context.bind(&target)?;
                let value = load()?;
                worker.context.check()?;
                bytes = serialized_size(&value);
                Ok(Arc::new(value) as Value)
            }))).unwrap_or_else(|_| Err(RemoteError::Storage("远程读取意外中断".into())));
            let mut cache = state().lock().unwrap_or_else(|e| e.into_inner());
            let current = cache.flights.get(&worker_key).is_some_and(|active| Arc::ptr_eq(active, &worker));
            if current && !worker.invalidated.load(Ordering::Acquire) && worker.readers.load(Ordering::Acquire) > 0 {
                if let Ok(value) = &result {
                    if bytes <= BYTE_LIMIT / 2 {
                        if let Some(old) = cache.entries.remove(&worker_key) { cache.bytes -= old.bytes; }
                        while !cache.entries.is_empty() && (cache.entries.len() >= ENTRY_LIMIT || cache.bytes + bytes > BYTE_LIMIT) {
                            let oldest = cache.entries.iter().min_by_key(|(_, entry)| entry.at).map(|(key, _)| key.clone()).unwrap();
                            if let Some(old) = cache.entries.remove(&oldest) { cache.bytes -= old.bytes; }
                        }
                        cache.entries.insert(worker_key.clone(), Entry {
                            target: target.id,
                            domains: worker.domains.clone(),
                            at: Instant::now(),
                            value: value.clone(),
                            bytes,
                            versions: worker.context.file_versions(),
                        });
                        cache.bytes += bytes;
                    }
                }
            }
            // Keep the result visible before removing the flight so an
            // overlapping refresh cannot start duplicate work at completion.
            *worker.result.lock().unwrap_or_else(|e| e.into_inner()) = Some(result);
            if current { cache.flights.remove(&worker_key); }
            worker.ready.notify_all();
        });
    }
    struct Subscription(Arc<Flight>, String);
    impl Drop for Subscription {
        fn drop(&mut self) {
            if self.0.readers.fetch_sub(1, Ordering::AcqRel) == 1 {
                let mut cache = state().lock().unwrap_or_else(|e| e.into_inner());
                if cache.flights.get(&self.1).is_some_and(|f| Arc::ptr_eq(f, &self.0)) {
                    cache.flights.remove(&self.1);
                    self.0.context.cancel();
                }
            }
        }
    }
    let _subscription = Subscription(flight.clone(), key);
    let _phase = caller.observe(&flight.context);
    let mut result = flight.result.lock().unwrap_or_else(|e| e.into_inner());
    loop {
        caller.check()?;
        if flight.invalidated.load(Ordering::Acquire) { return Err(caller.failure("identity", "远程读取期间目标或内容已变化，请刷新")); }
        if let Some(result) = result.as_ref() {
            caller.merge_files(flight.context.file_versions());
            return result.clone().and_then(|value| value.downcast::<T>().map_err(|_| RemoteError::Storage("远程缓存类型无效".into()))).map_err(|error| caller.subscriber_error(error));
        }
        result = flight.ready.wait_timeout(result, Duration::from_millis(15)).unwrap_or_else(|e| e.into_inner()).0;
    }
}

// Count without allocating another complete JSON copy of large transcripts.
// Stop as soon as the value cannot be admitted to the cache.
fn serialized_size(value: &impl Serialize) -> usize {
    struct Counter(usize);
    impl std::io::Write for Counter {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0 = self.0.saturating_add(bytes.len());
            if self.0 > BYTE_LIMIT / 2 { return Err(std::io::Error::other("cache entry too large")); }
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> { Ok(()) }
    }
    let mut counter = Counter(0);
    if serde_json::to_writer(&mut counter, value).is_err() { BYTE_LIMIT + 1 } else { counter.0 }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    fn target() -> RemoteTarget {
        RemoteTarget { id: uuid::Uuid::new_v4().to_string(), name: "cache fixture".into(),
            host: "fixture.invalid".into(), port: 22, user: "fixture".into(), auth_method: "key".into(),
            identity_file: None, ssh_config: None, default_path: None, enabled: true, created_at: 1, updated_at: 1 }
    }

    #[test]
    fn invalidated_old_flight_cannot_publish_over_the_new_value() {
        let target = target();
        let (started, start) = mpsc::channel();
        let (finish, release) = mpsc::channel();
        let old_target = target.clone();
        let old = std::thread::spawn(move || read(&old_target, "same", false, move || {
            started.send(operations::current().unwrap()).unwrap(); release.recv().unwrap(); Ok(vec!["old"])
        }));
        let old_worker = start.recv_timeout(Duration::from_secs(2)).unwrap();
        invalidate(&target.id);
        assert!(old_worker.check().is_err());
        assert_eq!(read(&target, "same", false, || Ok(vec!["new".to_owned()])).unwrap(), vec!["new"]);
        finish.send(()).unwrap();
        assert!(old.join().unwrap().is_err());
        assert_eq!(read(&target, "same", false, || Ok(vec!["wrong".to_owned()])).unwrap(), vec!["new"]);
    }

    #[test]
    fn domain_invalidation_only_evicts_matching_domain_on_target_host() {
        let host_a = target();
        let host_b = target();

        let _ = read_in_domain(&host_a, CacheDomain::Directories, "dirs:/srv", false, || Ok(vec!["a".to_owned()])).unwrap();
        let _ = read_in_domain(&host_a, CacheDomain::tool_store("codex"), "store:codex", false, || Ok(vec!["codex-v1".to_owned()])).unwrap();
        let _ = read_in_domain(&host_a, CacheDomain::tool_store("claude"), "store:claude", false, || Ok(vec!["claude-v1".to_owned()])).unwrap();
        let _ = read_in_domains(
            &host_a,
            vec![CacheDomain::resources("codex", "mcp"), CacheDomain::resources("claude", "mcp")],
            "mcp:bundle",
            false,
            || Ok(vec!["mcp-v1".to_owned()]),
        ).unwrap();
        let _ = read_in_domain(&host_a, CacheDomain::History, "history:codex", false, || Ok(vec!["hist-v1".to_owned()])).unwrap();
        let _ = read_in_domain(&host_b, CacheDomain::tool_store("codex"), "store:codex", false, || Ok(vec!["host-b".to_owned()])).unwrap();

        // Invalidate only codex tool store on host_a.
        invalidate_domain(&host_a.id, &CacheDomain::tool_store("codex"));

        assert_eq!(
            read_in_domain(&host_a, CacheDomain::tool_store("codex"), "store:codex", false, || Ok(vec!["codex-v2".to_owned()])).unwrap(),
            vec!["codex-v2"]
        );
        // Unrelated domains on host_a and same domain on host_b remain warm.
        assert_eq!(
            read_in_domain(&host_a, CacheDomain::Directories, "dirs:/srv", false, || -> Result<Vec<String>, _> { panic!("dirs should stay warm") }).unwrap(),
            vec!["a"]
        );
        assert_eq!(
            read_in_domain(&host_a, CacheDomain::tool_store("claude"), "store:claude", false, || -> Result<Vec<String>, _> { panic!("claude should stay warm") }).unwrap(),
            vec!["claude-v1"]
        );
        assert_eq!(
            read_in_domain(&host_a, CacheDomain::History, "history:codex", false, || -> Result<Vec<String>, _> { panic!("history should stay warm") }).unwrap(),
            vec!["hist-v1"]
        );
        assert_eq!(
            read_in_domain(&host_b, CacheDomain::tool_store("codex"), "store:codex", false, || -> Result<Vec<String>, _> { panic!("host_b should stay warm") }).unwrap(),
            vec!["host-b"]
        );

        // Multi-domain bundle entry is evicted when one of its member domains is invalidated.
        invalidate_domain(&host_a.id, &CacheDomain::resources("codex", "mcp"));
        assert_eq!(
            read_in_domains(
                &host_a,
                vec![CacheDomain::resources("codex", "mcp"), CacheDomain::resources("claude", "mcp")],
                "mcp:bundle",
                false,
                || Ok(vec!["mcp-v2".to_owned()]),
            ).unwrap(),
            vec!["mcp-v2"]
        );
        // History still warm.
        assert_eq!(
            read_in_domain(&host_a, CacheDomain::History, "history:codex", false, || -> Result<Vec<String>, _> { panic!("history should stay warm") }).unwrap(),
            vec!["hist-v1"]
        );
    }

}
