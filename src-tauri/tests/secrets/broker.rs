//! Broker contracts: an installation, a grant and a fixed executor are needed
//! before any value moves. Raw reads need explicit one-time or live-session
//! approval, and the audit trail never stores the value.
use super::*;
use crate::secrets::approval::{Host, Prompt};
use crate::secrets::executor::{Channel, NewExecutor};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const CANARY: &str = "canary-synthetic-7b2e4d";
const OTHER: &str = "canary-other-value-4f81";

#[derive(Default)]
struct MemoryCredentials {
    values: Mutex<BTreeMap<String, String>>,
    lookups: AtomicUsize,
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
        self.lookups.fetch_add(1, Ordering::Relaxed);
        Ok(self.values.lock().unwrap().get(id).cloned())
    }
    fn delete(&self, id: &str) -> Result<(), String> {
        self.values.lock().unwrap().remove(id);
        Ok(())
    }
}

fn db() -> Database {
    Database::open(std::path::Path::new(":memory:")).unwrap()
}

fn create_secret(database: &Database, store: &MemoryCredentials, alias: &str, value: &str) -> crate::secrets::PromptSecret {
    crate::secrets::create(database, store, alias, value).unwrap()
}

fn installation(database: &Database) -> Installation {
    create_installation(database, "测试 CLI", Kind::Cli, Some("fixture")).unwrap()
}

fn register(
    database: &Database,
    label: &str,
    executable: &str,
    args: &[&str],
    channel: Channel,
    env_name: Option<&str>,
) -> executor::SecretExecutor {
    executor::register(
        database,
        NewExecutor {
            label: label.into(),
            description: String::new(),
            executable: executable.into(),
            args: args.iter().map(|arg| (*arg).to_string()).collect(),
            cwd: None,
            channel,
            env_name: env_name.map(str::to_owned),
        },
    )
    .unwrap()
}

/// Everything the caller received, as one string, for "no value anywhere" checks.
fn body(response: &ipc::Response) -> String {
    format!(
        "{}{}{}",
        response.code,
        response.message,
        response.data.as_ref().map(|data| data.to_string()).unwrap_or_default()
    )
}

#[derive(Clone, Copy, PartialEq)]
#[allow(dead_code)]
enum Answer {
    Accept,
    Remember,
    Decline,
    Twice,
    Unavailable,
    Silence,
}

/// Stands in for the confirmation window: it answers through the same public entry
/// point the Tauri command uses, so a test cannot authorize by shortcut.
struct FakeHost {
    mode: Answer,
    asked: Mutex<Vec<Prompt>>,
    replays: Arc<Mutex<Vec<Result<(), String>>>>,
}

impl FakeHost {
    fn new(mode: Answer) -> Self {
        Self { mode, asked: Mutex::new(Vec::new()), replays: Arc::new(Mutex::new(Vec::new())) }
    }

    fn asked(&self) -> Vec<Prompt> {
        self.asked.lock().unwrap().clone()
    }

}

impl Host for FakeHost {
    fn ask(&self, prompt: &Prompt) -> Result<(), String> {
        self.asked.lock().unwrap().push(prompt.clone());
        let id = prompt.approval_id.clone();
        let mode = self.mode;
        let replays = self.replays.clone();
        match mode {
            Answer::Unavailable => Err("确认窗口不可用".to_string()),
            Answer::Silence => Ok(()),
            Answer::Accept | Answer::Remember | Answer::Decline => {
                let accept = mode != Answer::Decline;
                std::thread::spawn(move || {
                    let _ = approval::answer_scoped(&id, accept, mode == Answer::Remember);
                });
                Ok(())
            }
            Answer::Twice => {
                std::thread::spawn(move || {
                    let _ = approval::answer(&id, true);
                    // A replayed answer must find nothing left to authorize.
                    for _ in 0..200 {
                        if let Err(error) = approval::answer(&id, true) {
                            replays.lock().unwrap().push(Err(error));
                            return;
                        }
                        std::thread::sleep(Duration::from_millis(5));
                    }
                });
                Ok(())
            }
        }
    }
}

fn use_request(
    database: &Database,
    store: &MemoryCredentials,
    installation_id: &str,
    secret_id: &str,
    executor_id: &str,
) -> ipc::Response {
    use_secret(database, store, installation_id, secret_id, executor_id, &AtomicBool::new(false))
}

#[test]
fn a_grant_is_required_before_a_value_reaches_an_executor() {
    let database = db();
    let store = MemoryCredentials::default();
    let secret = create_secret(&database, &store, "部署口令", CANARY);
    let executor = register(&database, "env 读取", "env", &[], Channel::Env, Some("CLIORATEST"));
    let installation = installation(&database);
    let response = use_request(&database, &store, &installation.id, &secret.id, &executor.id);
    assert!(!response.ok);
    assert_eq!(response.code, audit::code::GRANT_MISSING);
    assert!(response.data.is_none());
    assert!(!body(&response).contains(CANARY));
}

#[cfg(unix)]
#[test]
fn the_env_channel_delivers_the_value_and_masks_every_returned_byte() {
    let database = db();
    let store = MemoryCredentials::default();
    let secret = create_secret(&database, &store, "env 口令", CANARY);
    create_secret(&database, &store, "无关执行口令", OTHER);
    let executor = register(&database, "env 读取", "/usr/bin/env", &[], Channel::Env, Some("CLIORATEST"));
    let installation = installation(&database);
    grant(&database, &installation.id, &secret.id, &executor.id).unwrap();
    store.lookups.store(0, Ordering::Relaxed);
    let response = use_request(&database, &store, &installation.id, &secret.id, &executor.id);
    assert!(response.ok, "{}", response.message);
    assert_eq!(store.lookups.load(Ordering::Relaxed), 1);
    let data = response.data.unwrap();
    let stdout = data["stdout"].as_str().unwrap();
    // The child printed its environment, so the masked line proves it received the
    // value on the chosen channel.
    assert!(stdout.contains("CLIORATEST=[redacted]"), "{stdout}");
    assert_eq!(data["exitCode"], 0);
    assert!(!data.to_string().contains(CANARY));
    // The audit row records the outcome, not the run.
    let rows = audit::list(&database, 10).unwrap();
    assert!(rows
        .iter()
        .any(|row| row.operation == "use" && row.decision == "allowed" && row.code == audit::code::OK));
    assert!(!format!("{rows:?}").contains(CANARY));
}

#[cfg(unix)]
#[test]
fn the_stdin_channel_carries_the_value_without_putting_it_in_argv() {
    let database = db();
    let store = MemoryCredentials::default();
    let secret = create_secret(&database, &store, "stdin 口令", CANARY);
    let executor = register(&database, "stdin 回显", "/bin/cat", &[], Channel::Stdin, None);
    let installation = installation(&database);
    grant(&database, &installation.id, &secret.id, &executor.id).unwrap();
    let response = use_request(&database, &store, &installation.id, &secret.id, &executor.id);
    assert!(response.ok, "{}", response.message);
    let data = response.data.unwrap();
    assert_eq!(data["stdout"].as_str().unwrap().trim(), "[redacted]");
    // The registered argv is the whole argv: no value is added at run time.
    assert_eq!(executor.args, Vec::<String>::new());
    assert!(!data.to_string().contains(CANARY));
}

#[test]
fn each_sessionless_read_needs_its_own_approval() {
    let database = db();
    let store = MemoryCredentials::default();
    let secret = create_secret(&database, &store, "读取口令", CANARY);
    create_secret(&database, &store, "无关口令", OTHER);
    store.lookups.store(0, Ordering::Relaxed);
    let installation = installation(&database);
    let executor = register(&database, "测试传递", "node", &[], Channel::Stdin, None);
    grant(&database, &installation.id, &secret.id, &executor.id).unwrap();
    let host = FakeHost::new(Answer::Accept);
    for _ in 0..2 {
        let response = read_secret(&database, &store, &host, &installation.id, &secret.id);
        assert!(response.ok, "{}", response.message);
        let data = response.data.unwrap();
        assert_eq!(data["value"], CANARY);
        assert_eq!(data["alias"], "读取口令");
    }
    let asked = host.asked();
    assert_eq!(store.lookups.load(Ordering::Relaxed), 2, "each approval reads only the selected credential once");
    assert_eq!(asked.len(), 2, "each read must create its own request");
    // Each completed read keeps its own access record.
    let rows = audit::list(&database, 20).unwrap();
    assert_eq!(rows.iter().filter(|row| row.operation == "read" && row.code == audit::code::OK).count(), 2);
    assert!(rows.iter().all(|row| row.code.len() < 32));
    assert_ne!(asked[0].approval_id, asked[1].approval_id);
    // The window only ever sees the alias, the source and how long it waits.
    for prompt in &asked {
        assert_eq!(prompt.alias, "读取口令");
        assert!(prompt.source.contains("CLI"), "{}", prompt.source);
        assert!(!prompt.source.contains(CANARY));
        assert_eq!(prompt.expires_in_seconds, 120);
    }
}

#[test]
fn batch_reads_remember_only_approved_references_in_one_live_session() {
    let database = db();
    let credentials = MemoryCredentials::default();
    let connection = installation(&database);
    let second_connection = installation(&database);
    let executor = register(&database, "测试传递", "node", &[], Channel::Stdin, None);
    let a = create_secret(&database, &credentials, "用户名", CANARY);
    let b = create_secret(&database, &credentials, "密码", OTHER);
    let c = create_secret(&database, &credentials, "区域", "synthetic-region");
    for install in [&connection, &second_connection] {
        for id in [&a.id, &b.id, &c.id] {
            grant(&database, &install.id, id, &executor.id).unwrap();
        }
    }

    let session = session::LocalSession::new();
    let next = session::LocalSession::new();
    let host = FakeHost::new(Answer::Remember);
    let read = |ids: &[String], token: &str, owner: &str| {
        read_secrets(&database, &credentials, &host, ReadSelection {
            installation_id: owner, requested: ids, batch: true, token: Some(token), confirmation: None,
        }, &AtomicBool::new(false))
    };
    let group = [a.reference.clone(), b.id.clone(), a.id.clone()];
    let response = read(&group, session.token(), &connection.id);
    assert!(response.ok, "{}", response.message);
    let data = response.data.unwrap();
    assert_eq!(data["secrets"].as_array().unwrap().len(), 2);
    assert_eq!(data["secrets"][0]["value"], CANARY);
    assert_eq!(data["secrets"][1]["id"], b.id);
    assert_eq!(host.asked()[0].aliases, vec!["用户名", "密码"]);
    assert!(host.asked()[0].session_available);
    assert!(!host.asked()[0].source.contains(session.token()));
    assert!(read(&group, session.token(), &connection.id).ok);
    assert_eq!(host.asked().len(), 1);
    assert!(read(&[a.id.clone(), c.id.clone()], session.token(), &connection.id).ok);
    assert_eq!(host.asked()[1].aliases, vec!["区域"]);
    assert!(read(&group, next.token(), &connection.id).ok);
    assert!(read(&group, session.token(), &second_connection.id).ok);
    assert_eq!(host.asked().len(), 4);

    revoke_grant(&database, &connection.id, &a.id, &executor.id).unwrap();
    let denied = read(&group, session.token(), &connection.id);
    assert_eq!(denied.code, audit::code::GRANT_MISSING);
    assert!(denied.data.is_none());
    grant(&database, &connection.id, &a.id, &executor.id).unwrap();
    assert!(read(&group, session.token(), &connection.id).ok);
    assert_eq!(host.asked()[4].aliases, vec!["用户名"]);
    let stale = session.token().to_owned();
    drop(session);
    assert_eq!(read(&group, &stale, &connection.id).code, ipc::CODE_SESSION_ENDED);
    let rows = audit::list(&database, 100).unwrap();
    assert_eq!(rows.iter().filter(|row| row.code == audit::code::GRANT_MISSING).count(), 2);
    assert_eq!(rows.iter().filter(|row| row.code == audit::code::OK).count(), 12);
}

#[test]
fn a_failed_batch_returns_no_partial_values_and_remembers_nothing() {
    let database = db();
    let credentials = MemoryCredentials::default();
    let connection = installation(&database);
    let executor = register(&database, "测试传递", "node", &[], Channel::Stdin, None);
    let a = create_secret(&database, &credentials, "A", CANARY);
    let b = create_secret(&database, &credentials, "B", OTHER);
    for id in [&a.id, &b.id] { grant(&database, &connection.id, id, &executor.id).unwrap(); }
    let group = [a.id.clone(), b.id.clone()];
    let session = session::LocalSession::new();
    let host = FakeHost::new(Answer::Remember);
    let read = |host: &FakeHost, token| {
        read_secrets(&database, &credentials, host, ReadSelection {
            installation_id: &connection.id, requested: &group, batch: true, token, confirmation: None,
        }, &AtomicBool::new(false))
    };
    credentials.delete(&reference::credential_id(&b.id).unwrap()).unwrap();
    let missing = read(&host, Some(session.token()));
    assert_eq!(missing.code, audit::code::CREDENTIAL_MISSING);
    assert!(missing.data.is_none());
    credentials.put(&reference::credential_id(&b.id).unwrap(), OTHER).unwrap();
    assert!(read(&host, Some(session.token())).ok);
    assert_eq!(host.asked().len(), 2);

    // The client cannot grant itself session scope by submitting a forged
    // remember decision to a one-time confirmation.
    let external = read(&host, None);
    assert_eq!(external.code, audit::code::DECLINED);
    assert!(!host.asked()[2].session_available);
    let reject = FakeHost::new(Answer::Decline);
    assert_eq!(read(&reject, None).code, audit::code::DECLINED);
    assert_eq!(reject.asked()[0].aliases.len(), 2);
}

#[test]
fn an_unknown_or_revoked_installation_fails_closed() {
    let database = db();
    let store = MemoryCredentials::default();
    let secret = create_secret(&database, &store, "安装口令", CANARY);
    let host = FakeHost::new(Answer::Accept);
    let unknown = read_secret(&database, &store, &host, &uuid::Uuid::new_v4().to_string(), &secret.id);
    assert!(!unknown.ok);
    assert_eq!(unknown.code, audit::code::INSTALLATION_UNKNOWN);
    let malformed = read_secret(&database, &store, &host, "not-a-uuid", &secret.id);
    assert!(!malformed.ok);
    assert_eq!(malformed.code, audit::code::INSTALLATION_UNKNOWN);

    let installation = installation(&database);
    revoke_installation(&database, &installation.id).unwrap();
    let revoked = read_secret(&database, &store, &host, &installation.id, &secret.id);
    assert!(!revoked.ok);
    assert_eq!(revoked.code, audit::code::INSTALLATION_REVOKED);
    // Revoking also dropped the grants, so re-enabling starts without authorization.
    assert!(list_grants(&database).unwrap().is_empty());
    assert!(host.asked().is_empty(), "a revoked installation must not open a confirmation");
}

#[test]
fn an_audit_row_keeps_only_opaque_identifiers() {
    let database = db();
    let known = uuid::Uuid::new_v4().to_string();
    record(
        &database,
        audit::Event {
            operation: audit::Operation::Use,
            decision: audit::Decision::Denied,
            code: audit::code::GRANT_MISSING,
            secret_id: Some("生产口令"),
            installation_id: Some(&known),
            executor_id: Some("/Users/me/deploy.sh --token abc"),
        },
    );
    let rows = audit::list(&database, 10).unwrap();
    assert_eq!(rows.len(), 1);
    // A caller-supplied string is not an identifier unless it parses as one.
    assert_eq!(rows[0].secret_id, None);
    assert_eq!(rows[0].installation_id.as_deref(), Some(known.as_str()));
    assert_eq!(rows[0].executor_id, None);
    assert!(!format!("{rows:?}").contains("deploy.sh"));
}

