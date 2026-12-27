use super::*;
use std::{
    io::Write,
    net::TcpListener,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Condvar, Mutex,
    },
};

fn config() -> QueryConfig {
    QueryConfig {
        schema_version: 1,
        label: "Query".into(),
        site: "site-a".into(),
        identity: QueryIdentity {
            account_id: Some("account-a".into()),
            context_id: None,
            profile_id: None,
            subject: UsageSubject::Plan,
            subject_id: Some("plan-a".into()),
        },
        program: QueryProgram::JavaScript {
            source: "async function query(ctx) { throw new Error('MUST NOT EXECUTE ON SAVE'); }"
                .into(),
        },
        parameters: std::collections::BTreeMap::new(),
        targets: vec![QueryTarget {
            origin: "https://quota.example.com".into(),
            allow_private_network: false,
        }],
        enabled: false,
        refresh_interval_seconds: 0,
    }
}

fn input(source: &str) -> HelperInput {
    let mut config = config();
    config.program = QueryProgram::JavaScript {
        source: source.into(),
    };
    HelperInput {
        config,
        secrets: Vec::new(),
    }
}
fn success() -> String {
    include_str!("../fixtures/usage/contract-v1.json").into()
}
fn returns() -> String {
    format!("return {};", success())
}
fn script(body: &str) -> String {
    format!("async function query(ctx) {{{body}}}")
}
// A client can time out before connecting under load. Never leave a test
// waiting forever in accept()/join(); report the missing fixture request.
fn accept_fixture(listener: &TcpListener) -> std::net::TcpStream {
    listener.set_nonblocking(true).unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    loop {
        match listener.accept() {
            Ok((stream, _)) => {
                stream.set_nonblocking(false).unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
                stream.set_write_timeout(Some(Duration::from_secs(3))).unwrap();
                return stream;
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                assert!(std::time::Instant::now() < deadline, "HTTP fixture did not receive the expected request within 3 seconds");
                std::thread::sleep(Duration::from_millis(1));
            }
            Err(error) => panic!("HTTP fixture accept failed: {error}"),
        }
    }
}

fn server(
    count: usize,
    reply: impl Fn(String) -> String + Send + Sync + 'static,
) -> (String, std::thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let reply = Arc::new(reply);
    let handle = std::thread::spawn(move || {
        let mut children = Vec::new();
        for _ in 0..count {
            let mut stream = accept_fixture(&listener);
            let reply = reply.clone();
            children.push(std::thread::spawn(move || {
                stream
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut bytes = Vec::new();
                let mut buf = [0; 4096];
                loop {
                    let n = stream.read(&mut buf).unwrap();
                    if n == 0 {
                        break;
                    }
                    bytes.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&bytes);
                    if let Some(end) = text.find("\r\n\r\n") {
                        let len = text[..end]
                            .lines()
                            .find_map(|line| {
                                line.to_ascii_lowercase()
                                    .strip_prefix("content-length: ")
                                    .and_then(|n| n.parse::<usize>().ok())
                            })
                            .unwrap_or(0);
                        if bytes.len() >= end + 4 + len {
                            break;
                        }
                    }
                }
                let response = reply(String::from_utf8_lossy(&bytes).into());
                let _ = stream.write_all(response.as_bytes());
            }));
        }
        for child in children {
            child.join().unwrap();
        }
    });
    (origin, handle)
}
fn response(body: &str) -> String {
    format!(
        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
}
fn local(input: &mut HelperInput, origin: &str) {
    input.config.targets = vec![QueryTarget {
        origin: origin.into(),
        allow_private_network: true,
    }];
}
#[test]
fn sequential_and_bounded_parallel_requests_with_secret_as_data() {
    let active = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let records = Arc::new(Mutex::new(Vec::new()));
    let parallel_arrivals = Arc::new((Mutex::new(0usize), Condvar::new()));
    let (a, p, r) = (active.clone(), peak.clone(), records.clone());
    let (origin, handle) = server(5, move |request| {
        let current = a.fetch_add(1, Ordering::SeqCst) + 1;
        p.fetch_max(current, Ordering::SeqCst);
        if request.contains("application/x-www-form-urlencoded") {
            let (arrivals, changed) = &*parallel_arrivals;
            let mut arrived = arrivals.lock().unwrap();
            *arrived += 1;
            changed.notify_all();
            // Require the first two parallel requests to overlap regardless of
            // OS scheduling; a fixed sleep can finish before the other arrives.
            let (arrived, timeout) = changed.wait_timeout_while(arrived, Duration::from_secs(2), |count| *count < 2).unwrap();
            assert!(!timeout.timed_out() || *arrived >= 2, "parallel HTTP requests did not overlap");
        }
        r.lock().unwrap().push(request);
        a.fetch_sub(1, Ordering::SeqCst);
        response("{\"value\":7}")
    });
    let body = format!(
        r#"
      if (ctx.version !== 1 || typeof process !== 'undefined' || typeof fetch !== 'undefined' || typeof require !== 'undefined') throw Error('ambient API');
      const url = '{origin}/quota';
      const first = await ctx.http({{url,auth:{{credential:ctx.credentials.token,prefix:'Bearer '}}}});
      if (first.json().value !== 7) throw Error('parse');
      await ctx.http({{url,method:'POST',json:{{special:"'$`\\"}}}});
      await Promise.all([1,2,3].map(i=>ctx.http({{url,method:'POST',form:{{i:String(i)}}}})));
      {}
    "#,
        returns()
    );
    let mut value = input(&script(&body));
    local(&mut value, &origin);
    value.secrets.push(BoundSecret {
        name: "token".into(),
        allowed_origins: vec![origin],
        value: "fixture-'$`\\\"".into(),
    });
    let report = execute(value);
    assert!(report.error.is_none(), "{:?}", report.error);
    handle.join().unwrap();
    assert_eq!(peak.load(Ordering::SeqCst), 2);
    let records = records.lock().unwrap();
    assert!(records[0].contains("Bearer fixture-'$`\\\""));
    assert!(records.iter().any(|r| r.contains("application/json")));
    assert!(records
        .iter()
        .any(|r| r.contains("application/x-www-form-urlencoded")));
}

#[test]
fn echoed_secret_is_redacted_before_entering_javascript() {
    let secret = "fixture-'$`\\\"";
    let (origin, handle) = server(1, move |_| {
        response(&serde_json::json!({"echo":secret}).to_string())
    });
    let mut value=input(&script(&format!("const response=await ctx.http({{url:'{origin}/',auth:{{credential:'token'}}}});if(response.json().echo!=='[redacted]')throw Error('leak');{}",returns())));
    local(&mut value, &origin);
    value.secrets.push(BoundSecret {
        name: "token".into(),
        allowed_origins: vec![origin],
        value: secret.into(),
    });
    assert!(execute(value).error.is_none());
    handle.join().unwrap();
}

