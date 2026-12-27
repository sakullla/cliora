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
    fn immutable_reads_share_payload_and_legacy_reads_remain_independent() {
        let target = target();
        let first = read_shared(&target, "large-history", false, || Ok(vec!["transcript".repeat(100_000)])).unwrap();
        let second = read_shared(&target, "large-history", false, || -> Result<Vec<String>, _> { panic!("cached") }).unwrap();
        assert!(Arc::ptr_eq(&first, &second));
        assert!(Arc::ptr_eq(&first, &previous_shared::<Vec<String>>(&target, "large-history").unwrap()));
        let mut editable = read(&target, "large-history", false, || -> Result<Vec<String>, _> { panic!("cached") }).unwrap();
        editable[0].clear();
        assert_eq!(first[0].len(), 1_000_000);
        invalidate(&target.id);
        assert!(previous_shared::<Vec<String>>(&target, "large-history").is_none());
        assert_eq!(second[0].len(), 1_000_000);
    }

    #[test]
    fn serialized_budget_counts_utf8_and_escaping_without_retaining_json() {
        let value = vec!["正文\n\"\\".repeat(100)];
        assert_eq!(serialized_size(&value), serde_json::to_vec(&value).unwrap().len());
        assert!(serialized_size(&"x".repeat(BYTE_LIMIT / 2 + 1)) > BYTE_LIMIT);
    }


    fn subscriber(target: &RemoteTarget, timeout: u64) -> (operations::Lease, String) {
        let id = uuid::Uuid::new_v4().to_string();
        let lease = operations::register("cache-test", operations::Request {
            expected_files: std::collections::BTreeMap::new(), request_id: id.clone(), cancel_token: uuid::Uuid::new_v4().to_string(),
            target_id: target.id.clone(), target_revision: Some(target.updated_at), kind: Kind::Read,
            priority: operations::Priority::Interactive, deadline_unix_ms: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64 + timeout, refresh: true,
            deadline_ceiling_ms: None,
        }, Kind::Read).unwrap();
        (lease, id)
    }

    #[test]
    fn nested_shared_reads_preserve_each_subscribers_identity_and_actual_phase() {
        for (phase, reason) in ["queue", "dispatch", "process_wait", "retry_wait"].into_iter()
            .flat_map(|phase| ["cancelled", "timeout"].into_iter().map(move |reason| (phase, reason))) {
            let target = target();
            // A must still be alive when B joins its flight; 300ms was exceeded under a
            // loaded full test run, ending the flight before B attached.
            let (a, a_id) = subscriber(&target, if reason == "timeout" { 1200 } else { 3000 });
            let (b, b_id) = subscriber(&target, 3000);
            let a_context = a.context.read_child(Duration::from_secs(3)); let b_context = b.context.clone();
            let first_target = target.clone(); let inner_target = target.clone();
            let (started, start) = mpsc::channel(); let (finish, release) = mpsc::channel();
            let first = std::thread::spawn(move || operations::scoped(a_context, || read(&first_target, "outer", true, move || {
                read(&inner_target, "inner", true, move || {
                    operations::current().unwrap().set_phase(phase);
                    started.send(()).unwrap(); release.recv().unwrap();
                    Err::<Vec<String>, _>(RemoteError::Storage(operations::current().unwrap().failure("permission", "denied").to_string()))
                })
            })));
            start.recv_timeout(Duration::from_secs(2)).unwrap();
            let second_target = target.clone();
            let second = std::thread::spawn(move || operations::scoped(b_context, || read(&second_target, "outer", true, || -> Result<Vec<String>, _> { panic!("duplicate flight") })));
            let deadline = Instant::now() + Duration::from_secs(2);
            while !state().lock().unwrap().flights.values().any(|flight| flight.target == target.id && flight.readers.load(Ordering::Acquire) == 2) {
                assert!(Instant::now() < deadline); std::thread::yield_now();
            }
            if reason == "cancelled" { a.context.cancel(); }
            let RemoteError::Operation(cancelled) = first.join().unwrap().unwrap_err() else { panic!("expected cancellation") };
            assert_eq!(cancelled.stage, phase); assert_eq!(cancelled.reason, reason);
            assert_eq!(cancelled.request_id, Some(a_id.clone())); assert_eq!(cancelled.target_id, Some(target.id.clone())); assert_eq!(cancelled.target_revision, Some(1));
            let RemoteError::Operation(final_check) = a.context.check().unwrap_err() else { panic!("expected final cancellation") };
            assert_eq!(final_check.stage, phase); assert_eq!(final_check.request_id, Some(a_id));
            finish.send(()).unwrap();
            let RemoteError::Operation(permission) = second.join().unwrap().unwrap_err() else { panic!("expected permission") };
            assert_eq!(permission.reason, "permission"); assert_eq!(permission.stage, "permission");
            assert_eq!(permission.request_id, Some(b_id)); assert_eq!(permission.target_id, Some(target.id)); assert_eq!(permission.target_revision, Some(1));
        }
    }

    #[test]
    fn cache_returns_the_version_snapshot_of_its_value_and_isolates_revisions() {
        let target = target();
        let first = operations::Context::local(Kind::Read, Duration::from_secs(3));
        operations::scoped(first.clone(), || read(&target, "versions", false, || {
            operations::current().unwrap().record_file("$HOME/config", "old".into());
            Ok(vec!["original".to_owned()])
        })).unwrap();
        assert_eq!(first.file_versions()["$HOME/config"], "old");
        let cached = operations::Context::local(Kind::Read, Duration::from_secs(3));
        let value = operations::scoped(cached.clone(), || read(&target, "versions", false, || -> Result<Vec<String>, _> { panic!("warm cache") })).unwrap();
        assert_eq!(value, vec!["original"]);
        assert_eq!(cached.file_versions()["$HOME/config"], "old");
        let mut changed = target.clone(); changed.updated_at += 1;
        let revised = operations::Context::local(Kind::Read, Duration::from_secs(3));
        operations::scoped(revised.clone(), || read(&changed, "versions", false, || {
            operations::current().unwrap().record_file("$HOME/config", "external".into());
            Ok(vec!["new".to_owned()])
        })).unwrap();
        assert_eq!(revised.file_versions()["$HOME/config"], "external");
        assert_eq!(first.file_versions()["$HOME/config"], "old");
    }

    #[test]
    fn compatibility_reads_are_warm_bounded_and_isolate_connection_scope_and_revision() {
        let target = target();
        let calls = Arc::new(AtomicUsize::new(0));
        let load = |target: &RemoteTarget, resource: &str| {
            let calls = calls.clone();
            read(target, resource, false, move || { calls.fetch_add(1, Ordering::SeqCst); Ok(vec!["nonempty".to_owned()]) }).unwrap()
        };
        assert_eq!(load(&target, "tool:global"), vec!["nonempty"]);
        assert_eq!(load(&target, "tool:global"), vec!["nonempty"]);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        load(&target, "tool:project:/one");
        load(&target, "tool:project:/two");
        let mut changed = target.clone(); changed.host = "other.invalid".into();
        load(&changed, "tool:global");
        changed.updated_at += 1;
        load(&changed, "tool:global");
        assert_eq!(calls.load(Ordering::SeqCst), 5);
        for index in 0..110 { load(&target, &format!("entry:{index}")); }
        let cache = state().lock().unwrap();
        assert!(cache.entries.len() <= ENTRY_LIMIT);
        assert!(cache.bytes <= BYTE_LIMIT);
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
    fn cancelling_one_waiter_keeps_shared_work_for_the_other_and_refreshes_merge() {
        let target = target();
        let (started, start) = mpsc::channel();
        let (finish, release) = mpsc::channel();
        let context = Context::local(Kind::Read, Duration::from_secs(3));
        let first_context = context.clone();
        let first_target = target.clone();
        let a = std::thread::spawn(move || operations::scoped(first_context, || read(&first_target, "shared", true, move || {
            started.send(()).unwrap(); release.recv().unwrap(); Ok(vec!["complete".to_owned()])
        })));
        start.recv_timeout(Duration::from_secs(2)).unwrap();
        let second_target = target.clone();
        let b = std::thread::spawn(move || read(&second_target, "shared", true, || -> Result<Vec<String>, RemoteError> { panic!("duplicate refresh") }));
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let joined = state().lock().unwrap().flights.values().any(|flight| flight.target == target.id && flight.readers.load(Ordering::Acquire) == 2);
            if joined { break; }
            assert!(Instant::now() < deadline);
            std::thread::yield_now();
        }
        context.cancel();
        assert!(a.join().unwrap().is_err());
        finish.send(()).unwrap();
        assert_eq!(b.join().unwrap().unwrap(), vec!["complete"]);
    }

    #[test]
    fn last_waiter_cancels_worker_and_a_slow_host_does_not_block_another() {
        let target = target();
        let fast = self::target();
        let caller = Context::local(Kind::Read, Duration::from_secs(3));
        let cancelling = caller.clone();
        let (started, start) = mpsc::channel();
        let (stopped, stop) = mpsc::channel();
        let slow = std::thread::spawn(move || operations::scoped(caller, || read(&target, "slow", false, move || {
            let context = operations::current().unwrap();
            started.send(()).unwrap();
            loop {
                if let Err(error) = context.check() { stopped.send(()).unwrap(); return Err::<Vec<String>, _>(error); }
                std::thread::sleep(Duration::from_millis(5));
            }
        })));
        start.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(read(&fast, "fast", false, || Ok(vec!["reachable"])).unwrap(), vec!["reachable"]);
        cancelling.cancel();
        assert!(slow.join().unwrap().is_err());
        stop.recv_timeout(Duration::from_secs(2)).unwrap();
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

    #[test]
    fn domain_invalidation_cancels_matching_inflight_without_disrupting_other_domains() {
        let host = target();
        let (dir_started, dir_rx) = mpsc::channel();
        let (dir_release, dir_gate) = mpsc::channel();
        let (hist_started, hist_rx) = mpsc::channel();
        let (hist_release, hist_gate) = mpsc::channel();

        let host_dir = host.clone();
        let dir_handle = std::thread::spawn(move || {
            read_in_domain(&host_dir, CacheDomain::Directories, "dirs:/", false, move || {
                dir_started.send(()).unwrap();
                dir_gate.recv().unwrap();
                Ok(vec!["stale-dir".to_owned()])
            })
        });
        let host_hist = host.clone();
        let hist_handle = std::thread::spawn(move || {
            read_in_domain(&host_hist, CacheDomain::History, "history:all", false, move || {
                hist_started.send(()).unwrap();
                hist_gate.recv().unwrap();
                Ok(vec!["fresh-history".to_owned()])
            })
        });

        dir_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        hist_rx.recv_timeout(Duration::from_secs(2)).unwrap();

        invalidate_domain(&host.id, &CacheDomain::Directories);

        dir_release.send(()).unwrap();
        hist_release.send(()).unwrap();

        assert!(dir_handle.join().unwrap().is_err(), "invalidated domain flight must fail");
        assert_eq!(hist_handle.join().unwrap().unwrap(), vec!["fresh-history"]);
    }

    #[test]
    fn write_bind_does_not_blindly_invalidate_unrelated_domains() {
        let host = target();
        let _ = read_in_domain(&host, CacheDomain::History, "history:codex", false, || Ok(vec!["warm".to_owned()])).unwrap();
        let write_ctx = Context::local(Kind::Write, Duration::from_secs(2));
        write_ctx.bind(&host).unwrap();
        assert_eq!(
            read_in_domain(&host, CacheDomain::History, "history:codex", false, || -> Result<Vec<String>, _> { panic!("must remain warm") }).unwrap(),
            vec!["warm"]
        );
    }
}
