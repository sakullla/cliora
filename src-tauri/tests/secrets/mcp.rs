//! The secret MCP helper: its entry argument and command line, the four tools it
//! publishes, and the fact that every call is answered by the running broker over
//! the same per-user IPC surface the CLI helper uses.
//!
//! The protocol tests speak MCP in process: the server half wraps a duplex stream
//! exactly as the stdio transport does, and a real broker is served beside it, so
//! grants, approval, masking and audit are the production code paths. A helper
//! without a broker fails closed and no tool result carries a value unless an
//! approved `read_secret` returned one.
use super::*;
use crate::secrets::approval::{Host, Prompt};
use crate::secrets::audit;
use crate::secrets::executor::{self, Channel, NewExecutor};
use serde_json::json;
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::sync::Mutex;

const CANARY: &str = "canary-synthetic-mcp-51fa7c";
#[cfg(unix)]
const OTHER: &str = "canary-other-mcp-b3d2";

fn identifier() -> String {
    uuid::Uuid::new_v4().to_string()
}

#[derive(Default)]
struct MemoryCredentials {
    values: Mutex<BTreeMap<String, String>>,
}

impl CredentialStore for MemoryCredentials {
    fn put(&self, id: &str, secret: &str) -> Result<(), String> {
        self.values.lock().unwrap().insert(id.into(), secret.into());
        Ok(())
    }
    fn get(&self, id: &str) -> Result<String, String> {
        self.lookup(id)?.ok_or_else(|| "missing".into())
    }
    fn lookup(&self, id: &str) -> Result<Option<String>, String> {
        Ok(self.values.lock().unwrap().get(id).cloned())
    }
    fn delete(&self, id: &str) -> Result<(), String> {
        self.values.lock().unwrap().remove(id);
        Ok(())
    }
}

struct Uses {
    database: Arc<Database>,
    credentials: Arc<MemoryCredentials>,
    installation: Installation,
    secret: crate::secrets::PromptSecret,
    executor: executor::SecretExecutor,
}

fn uses() -> Uses {
    let database = Arc::new(Database::open(std::path::Path::new(":memory:")).unwrap());
    let credentials = Arc::new(MemoryCredentials::default());
    let secret = crate::secrets::create(&database, &*credentials, "部署口令", CANARY).unwrap();
    let executor = executor::register(
        &database,
        NewExecutor {
            label: "env 读取".into(),
            description: String::new(),
            executable: if cfg!(windows) { "cmd.exe" } else { "/usr/bin/env" }.into(),
            args: Vec::new(),
            cwd: None,
            channel: Channel::Env,
            env_name: Some("CLIORAMCP".into()),
        },
    )
    .unwrap();
    let installation = broker::create_installation(&database, "测试 MCP", Kind::Mcp, Some("fixture")).unwrap();
    Uses { database, credentials, installation, secret, executor }
}

// ---------------------------------------------------------------------------
// Entry argument and command line
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Tool metadata
// ---------------------------------------------------------------------------

#[test]
fn the_server_publishes_the_four_tools_without_a_value_in_their_metadata() {
    let tools = SecretMcp::new(identifier()).tools();
    let mut names: Vec<String> = tools.iter().map(|tool| tool.name.to_string()).collect();
    names.sort();
    assert_eq!(names, vec!["list_secret_executors", "list_secrets", "read_secret", "use_secret"]);

    let printed = serde_json::to_string(&tools).unwrap();
    assert!(!printed.contains(CANARY), "tool metadata must not carry a value");
    assert!(!printed.contains("canary"), "tool metadata must not carry a canary");
    for tool in &tools {
        assert!(!tool.description.as_deref().unwrap_or_default().is_empty(), "{} needs a description", tool.name);
    }
    let by_name = |name: &str| tools.iter().find(|tool| tool.name == name).cloned().unwrap();

    // A reference in the text identifies the secret id, so a model can go from the
    // prompt to a call without inventing an argument.
    let list = by_name("list_secrets");
    assert!(list.description.as_deref().unwrap().contains("{{cliora-secret:<secret-id>}}"));
    // The read tool states the two facts a caller has to know before using it.
    let read = by_name("read_secret");
    let read_text = read.description.as_deref().unwrap();
    assert!(read_text.contains("approval"), "{read_text}");
    assert!(read_text.contains("model context"), "{read_text}");
    assert!(read_text.contains("use_secret"), "{read_text}");
    // Both read shapes are documented, with the original single-secret form intact.
    let read_properties = read.input_schema.get("properties").unwrap().as_object().unwrap();
    let mut keys: Vec<_> = read_properties.keys().map(String::as_str).collect();
    keys.sort_unstable();
    assert_eq!(keys, vec!["handoffId", "secretId", "secretIds"]);

    let use_secret = by_name("use_secret");
    let use_properties = use_secret.input_schema.get("properties").unwrap().as_object().unwrap();
    let mut keys: Vec<&str> = use_properties.keys().map(String::as_str).collect();
    keys.sort();
    assert_eq!(keys, vec!["executorId", "secretId"]);
    assert_eq!(use_secret.input_schema.get("required").unwrap(), &json!(["secretId", "executorId"]));
    // No schema has a value-shaped input: a caller cannot hand a value back in.
    assert!(!printed.contains("\"value\""));
}

// ---------------------------------------------------------------------------
// Protocol, over a real broker
// ---------------------------------------------------------------------------

fn isolated() -> (tempfile::TempDir, std::sync::MutexGuard<'static, ()>) {
    let guard = ipc::test_lock();
    let directory = tempfile::tempdir().unwrap();
    #[cfg(unix)]
    ipc::set_test_root(Some(directory.path().to_path_buf()));
    #[cfg(windows)]
    ipc::set_test_root(Some(format!(r"\\.\pipe\cliora-secret-mcp-test-{}", identifier())));
    (directory, guard)
}

/// Stands in for the confirmation window at the public answer entry point.
struct Window {
    accept: bool,
    remember: bool,
    asked: Arc<Mutex<Vec<Prompt>>>,
}

impl Host for Window {
    fn ask(&self, prompt: &Prompt) -> Result<(), String> {
        let id = prompt.approval_id.clone();
        let accept = self.accept;
        self.asked.lock().unwrap().push(prompt.clone());
        crate::secrets::approval::answer_scoped(&id, accept, self.remember)?;
        Ok(())
    }
}

/// The broker's request handling, unchanged from the application: an installation
/// check, the grants, the executor run, the approval and the audit row.
struct Proxy {
    database: Arc<Database>,
    credentials: Arc<MemoryCredentials>,
    window: Window,
    last_read_session: Arc<Mutex<Option<String>>>,
}

impl ipc::Handler for Proxy {
    fn handle(&self, request: ipc::Request, cancel: &AtomicBool) -> ipc::Response {
        match request.operation {
            Operation::List => broker::list(&self.database, &*self.credentials, &request.installation),
            Operation::Use => match (request.secret_id.as_deref(), request.executor_id.as_deref()) {
                (Some(secret_id), Some(executor_id)) => broker::use_secret(
                    &self.database,
                    &*self.credentials,
                    &request.installation,
                    secret_id,
                    executor_id,
                    cancel,
                ),
                _ => ipc::Response::failure(audit::code::INVALID_REQUEST, "use 需要 secretId 和 executorId"),
            },
            Operation::Read => {
                self.last_read_session.lock().unwrap().clone_from(&request.session);
                broker::read_request(&self.database, &*self.credentials, &self.window, &request, cancel)
            }
        }
    }
}

fn broker_for(uses: &Uses, accept_reads: bool) -> ipc::Broker {
    ipc::serve(Arc::new(Proxy {
        database: uses.database.clone(),
        credentials: uses.credentials.clone(),
        window: Window { accept: accept_reads, remember: false, asked: Arc::default() },
        last_read_session: Arc::default(),
    }))
    .unwrap()
}

fn test_runtime() -> &'static tokio::runtime::Runtime {
    static RUNTIME: std::sync::OnceLock<tokio::runtime::Runtime> = std::sync::OnceLock::new();
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap()
    })
}

/// Runs the server and a client over one duplex stream, exactly as the stdio
/// transport connects them, and returns `(isError, text)` per call.
fn exchange(installation: &str, calls: Vec<(&'static str, Value)>) -> Vec<(bool, String)> {
    test_runtime().block_on(async move {
        let (server_io, client_io) = tokio::io::duplex(64 * 1024);
        let id = installation.to_owned();
        let server = tokio::spawn(async move {
            if let Ok(service) = SecretMcp::new(id).serve(server_io).await {
                let _ = service.waiting().await;
            }
        });
        let run = async {
            let client = ().serve(client_io).await.expect("the helper must complete the handshake");
            let mut results = Vec::new();
            for (tool, arguments) in calls {
                let params = rmcp::model::CallToolRequestParams::new(tool)
                    .with_arguments(arguments.as_object().cloned().unwrap_or_default());
                let result = client.call_tool(params).await.expect("the tool must answer");
                let text = result
                    .structured_content
                    .map(|value| value.to_string())
                    .or_else(|| result.content.first().and_then(|content| content.as_text().map(|text| text.text.clone())))
                    .unwrap_or_default();
                results.push((result.is_error.unwrap_or(false), text));
            }
            let _ = client.cancel().await;
            results
        };
        let results = tokio::time::timeout(PROTO_TIMEOUT, run).await.expect("the protocol must not hang");
        server.abort();
        results
    })
}

const PROTO_TIMEOUT: Duration = Duration::from_secs(30);

#[test]
#[cfg(unix)]
fn an_approved_use_runs_the_executor_and_masks_the_output() {
    let (_directory, _guard) = isolated();
    let uses = uses();
    let other = crate::secrets::create(&uses.database, &*uses.credentials, "另一个", OTHER).unwrap();
    broker::grant(&uses.database, &uses.installation.id, &uses.secret.id, &uses.executor.id).unwrap();
    let broker = broker_for(&uses, false);
    let results = exchange(
        &uses.installation.id,
        vec![("use_secret", json!({ "secretId": uses.secret.reference, "executorId": uses.executor.id }))],
    );
    let (is_error, text) = &results[0];
    assert!(!is_error, "{text}");
    // The executor printed its environment, so the masked line proves it received
    // the value on its registered channel and nothing was returned in the clear.
    assert!(text.contains("CLIORAMCP=[redacted]"), "{text}");
    assert!(!text.contains(CANARY));
    assert!(!text.contains(OTHER));
    assert!(!other.id.is_empty());
    let rows = audit::list(&uses.database, 20).unwrap();
    assert!(rows.iter().any(|row| row.operation == "use" && row.code == audit::code::OK));
    drop(broker);
}

#[test]
fn an_accepted_read_returns_the_value_only_after_the_native_approval() {
    let (_directory, _guard) = isolated();
    let uses = uses();
    broker::grant(&uses.database, &uses.installation.id, &uses.secret.id, &uses.executor.id).unwrap();
    let broker = broker_for(&uses, true);
    // Two reads: each one created its own approval, so each one is answered again.
    let results = exchange(
        &uses.installation.id,
        vec![("read_secret", json!({ "secretId": uses.secret.id })), ("read_secret", json!({ "secretId": uses.secret.id }))],
    );
    for (is_error, text) in &results {
        assert!(!is_error, "{text}");
        assert!(text.contains(CANARY), "the approved read returns the value: {text}");
    }
    let rows = audit::list(&uses.database, 20).unwrap();
    assert_eq!(rows.iter().filter(|row| row.operation == "read" && row.decision == "allowed").count(), 2);
    drop(broker);
}

// ---------------------------------------------------------------------------
// Placement, capability and protocol health
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Distribution through the shared preview/commit/CAS flow
// ---------------------------------------------------------------------------

