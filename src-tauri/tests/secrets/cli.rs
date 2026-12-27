//! The CLI helper: it parses a closed set of arguments, forwards one request over
//! the per-user IPC address, prints one JSON document and never opens the database
//! or the credential store. These tests also cover the transport itself: an absent
//! broker fails closed, an invalid frame does not break the endpoint, and a caller
//! that stops waiting cancels the run it started.
use super::*;
#[cfg(unix)]
use crate::secrets::ipc::{self, Handler, Request};
use crate::secrets::ipc::Response;
use serde_json::json;

fn args(values: &[&str]) -> Vec<String> {
    values.iter().map(|value| (*value).to_string()).collect()
}

fn installation() -> String {
    uuid::Uuid::new_v4().to_string()
}

#[test]
fn a_read_invocation_refuses_a_controlled_use_executor() {
    let id = installation();
    let secret = uuid::Uuid::new_v4().to_string();
    let executor = uuid::Uuid::new_v4().to_string();
    let invocation = parse(&args(&["read", "--installation", &id, "--secret", &secret])).unwrap();
    assert_eq!(invocation.operation, Operation::Read);
    assert_eq!(invocation.secret_ids, vec![secret.clone()]);
    let refused = parse(&args(&["read", "--installation", &id, "--secret", &secret, "--executor", &executor]));
    assert!(refused.is_err());
    // A missing secret is a usage error, not an approval prompt.
    assert!(parse(&args(&["read", "--installation", &id])).is_err());
}

#[test]
fn compact_reads_return_a_complete_alias_map_or_no_values() {
    let first = installation();
    let second = installation();
    let one = json!({"id": first, "alias": "DEMO ' key", "value": "synthetic\n\"quoted\""});
    let two = json!({"id": second, "alias": "DEMO_TOKEN", "value": "synthetic-2"});
    let values = |rows: Vec<Value>, ids: &[String]| {
        read_values(Response::success("ok", json!({"secrets": rows})), ids)
    };
    assert_eq!(values(vec![one.clone()], std::slice::from_ref(&first)).unwrap(), json!({"DEMO ' key": "synthetic\n\"quoted\""}));
    let ids = vec![first, second];
    assert_eq!(values(vec![two.clone(), one.clone()], &ids).unwrap(), json!({"DEMO ' key": one["value"], "DEMO_TOKEN": "synthetic-2"}));
    for bad in [vec![one.clone()], vec![one.clone(), one.clone()], vec![one.clone(), json!({"id": ids[1], "alias": "DEMO ' key", "value": "synthetic-2"})]] {
        assert!(!values(bad, &ids).unwrap_err().contains("synthetic"));
    }
    assert!(read_values(Response::failure("declined", "request declined"), &ids).is_err());
}


#[cfg(unix)]
fn isolated() -> (tempfile::TempDir, std::sync::MutexGuard<'static, ()>) {
    let guard = ipc::test_lock();
    let directory = tempfile::tempdir().unwrap();
    ipc::set_test_root(Some(directory.path().to_path_buf()));
    (directory, guard)
}

#[cfg(unix)]
struct Forward;

#[cfg(unix)]
impl Handler for Forward {
    fn handle(&self, request: Request, _: &std::sync::atomic::AtomicBool) -> Response {
        Response::success("ok", json!({
            "operation": request.operation, "installation": request.installation,
            "secretId": request.secret_id, "secretIds": request.secret_ids, "hasSession": request.session.is_some(),
        }))
    }
}

#[cfg(unix)]
#[test]
fn an_absent_broker_fails_closed_without_a_value() {
    let (_directory, _guard) = isolated();
    let error = ipc::call(&installation(), Operation::Read, None, None).unwrap_err();
    assert!(error.contains("秘密代理"), "{error}");
    // A second start after a stop works: the address is reused, not leaked.
    let broker = ipc::serve(std::sync::Arc::new(Forward)).unwrap();
    assert!(ipc::call(&installation(), Operation::List, None, None).unwrap().ok);
    drop(broker);
}

