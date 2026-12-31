use super::*;
use crate::usage::runtime::{self, BoundSecret, HelperInput};
use serde_json::{json, Value};

fn preset(id: &str) -> UsagePreset {
    usage_presets().into_iter().find(|p| p.id == id).unwrap()
}
fn fixture(provider: &str) -> Value {
    serde_json::from_str(
        &std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(format!(
                "../tests/fixtures/usage/providers/{provider}-site.json"
            )),
        )
        .unwrap(),
    )
    .unwrap()
}
fn input(config: QueryConfig) -> HelperInput {
    let name = if config.parameters.get("mode").and_then(Value::as_str) == Some("key") {
        "api_key"
    } else {
        "user_token"
    };
    let origin = config.site.clone();
    HelperInput {
        config,
        secrets: vec![BoundSecret {
            name: name.into(),
            allowed_origins: vec![origin],
            value: "fixture-site-secret".into(),
        }],
    }
}
fn parse_config(mut config: QueryConfig, responses: Value) -> RuntimeReport {
    let source = builtin_script(&config).unwrap();
    config.program = QueryProgram::JavaScript {
        source: format!(
            r#"
{source}
const original = query;
query = async ctx => original({{parameters: ctx.parameters, credentials: ctx.credentials, http: async request => {{
  if (!request.url.startsWith(site + '/') || request.method !== 'GET' || request.auth.credential !== (mode === 'key' ? 'api_key' : 'user_token')) throw new Error('wrong request');
  const responses = {responses};
  const response = responses[request.url.slice(site.length)];
  if (response && response.testError) throw response.testError;
  return {{json: () => response}};
}}}});
"#
        ),
    };
    runtime::execute(input(config))
}
fn parse(id: &str, responses: Value) -> UsageResult {
    let report = parse_config(preset(id).config, responses);
    assert!(report.error.is_none(), "{:?}", report.error);
    let result = report.result.unwrap();
    result.validate().unwrap();
    result
}

#[test]
fn sub2api_wallet_and_multiple_plans_keep_windows_expiry_and_overage() {
    let result = parse("sub2api-account-plans", fixture("sub2api"));
    assert_eq!(result.status, UsageStatus::Success);
    assert_eq!(result.metrics.len(), 5);
    assert_eq!(result.metrics[0].subject, UsageSubject::Account);
    assert_eq!(result.metrics[0].remaining, Some(18.75));
    assert_eq!(result.metrics[1].subject_id.as_deref(), Some("21"));
    assert_eq!(
        result.metrics[1].window.as_ref().unwrap().duration_seconds,
        Some(86400)
    );
    assert_eq!(
        result.metrics[3].window.as_ref().unwrap().duration_seconds,
        None
    );
    assert_ne!(
        result.metrics[1].expires_at,
        result.metrics[1].window.as_ref().unwrap().resets_at
    );
    assert_eq!(result.metrics[4].percent(), Some(120.0));
}

#[test]
fn newapi_key_and_optional_owner_wallet_remain_separate_metrics() {
    let mut responses = fixture("newapi");
    let both = parse("newapi-key", responses.clone());
    assert_eq!(both.metrics.len(), 2);
    assert_eq!(both.metrics[0].subject, UsageSubject::Key);
    assert_eq!(both.metrics[0].remaining, Some(150_000.0));
    assert_eq!(both.metrics[1].subject, UsageSubject::Account);
    assert_eq!(both.metrics[1].remaining, Some(90_000_000.0));
    responses["/api/usage/token/"]["data"].as_object_mut().unwrap().remove("user_quota");
    let key_only = parse("newapi-key", responses);
    assert_eq!(key_only.metrics, both.metrics[..1]);
}

#[test]
#[ignore = "requires freshly built cliora binary; run with --include-ignored"]
fn actual_helper_runs_multisite_builtins_and_copied_multiple_request_script() {
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::atomic::AtomicBool,
        time::{Duration, Instant},
    };
    // Cargo may put the test executable under deps/ or build/.../out/.
    let test_exe = std::env::current_exe().unwrap();
    let exe = test_exe
        .ancestors()
        .find(|dir| dir.ends_with("debug") || dir.ends_with("release"))
        .unwrap_or_else(|| test_exe.parent().unwrap().parent().unwrap())
        .join(if cfg!(windows) {
            "cliora.exe"
        } else {
            "cliora"
        });
    assert!(
        exe.is_file(),
        "cargo build --manifest-path src-tauri/Cargo.toml --bin cliora first"
    );
    for (index, (id, paths, expected_count, partial)) in [
        (
            "sub2api-account-plans",
            vec![
                "/api/v1/user/profile",
                "/api/v1/subscriptions/active",
                "/api/v1/subscriptions/progress",
            ],
            5,
            false,
        ),
        (
            "newapi-account-plans",
            vec![
                "/api/user/self",
                "/api/subscription/plans",
                "/api/subscription/self",
            ],
            3,
            false,
        ),
        (
            "newapi-account-plans",
            vec![
                "/api/user/self",
                "/api/subscription/plans",
                "/api/subscription/self",
            ],
            3,
            true,
        ),
        ("sub2api-key", vec!["/v1/usage"], 2, false),
        ("newapi-key", vec!["/api/usage/token/"], 2, false),
        (
            "javascript-multiple-plans",
            vec!["/balance", "/plans"],
            3,
            false,
        ),
        (
            "javascript-multiple-plans",
            vec!["/balance", "/plans"],
            1,
            true,
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let generic = id.starts_with("javascript");
        let responses = if generic {
            json!({"/balance":{"remaining":13,"currency":"USD"},"/plans":{"plans":[{"id":"a","used":2,"total":10},{"id":"b","used":8,"total":6}]}})
        } else {
            fixture(if id.starts_with("sub2api") {
                "sub2api"
            } else {
                "newapi"
            })
        };
        let secret = format!("fixture-account-{index}-secret");
        let header_secret = secret.clone();
        let server = std::thread::spawn(move || {
            for path in paths {
                let start = Instant::now();
                let mut stream = loop {
                    match listener.accept() {
                        Ok((stream, _)) => break stream,
                        Err(e)
                            if e.kind() == std::io::ErrorKind::WouldBlock
                                && start.elapsed() < Duration::from_secs(15) =>
                        {
                            std::thread::sleep(Duration::from_millis(5))
                        }
                        Err(e) => panic!("fixture request missing: {e}"),
                    }
                };
                // Windows accepted sockets inherit the listener's nonblocking mode.
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut request = Vec::new();
                loop {
                    let mut bytes = [0u8; 4096];
                    let len = stream.read(&mut bytes).unwrap();
                    request.extend_from_slice(&bytes[..len]);
                    if len == 0 || request.windows(4).any(|s| s == b"\r\n\r\n") {
                        break;
                    }
                }
                let request = String::from_utf8(request).unwrap().to_lowercase();
                assert!(request.starts_with(&format!("get {path} http/1.1")));
                assert!(request.contains(&format!("authorization: bearer {header_secret}")));
                let status = if partial && (path == "/plans" || path == "/api/subscription/plans") {
                    403
                } else {
                    200
                };
                let body = responses[path].to_string();
                write!(stream, "HTTP/1.1 {status} Test\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let mut config = preset(id).config;
        config.site = origin.clone();
        config.targets = vec![QueryTarget {
            origin: origin.clone(),
            allow_private_network: true,
        }];
        config.identity.account_id = Some(format!("account-{index}"));
        if generic {
            config
                .parameters
                .insert("site".into(), origin.clone().into());
        }
        let mut request = input(config.clone());
        request.secrets[0].value = secret.clone();
        let report =
            crate::usage::helper::run_child(&exe, request, &AtomicBool::new(false), Instant::now())
                .unwrap();
        server.join().unwrap();
        assert!(report.error.is_none(), "{id}: {:?}", report.error);
        let result = report.result.unwrap();
        assert_eq!(result.metrics.len(), expected_count, "{id}");
        assert_eq!(
            result.status,
            if partial {
                UsageStatus::Partial
            } else {
                UsageStatus::Success
            }
        );
        assert!(!report.preview.contains(&secret));
        let query = UsageQuery {
            id: format!("query-{index}"),
            version: 1,
            generation: 1,
            config,
            credentials: vec![],
        };
        let snapshot = UsageSnapshot::saved(&query, result).unwrap();
        let UsageExecution::Saved {
            query_id, identity, ..
        } = snapshot.execution
        else {
            panic!("wrong execution")
        };
        assert_eq!(query_id, format!("query-{index}"));
        assert_eq!(identity.account_id, Some(format!("account-{index}")));
    }
}
