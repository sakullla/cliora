use super::*;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};

fn read(listener: &TcpListener) -> (TcpStream, String, Value) {
    let (mut stream, _) = listener.accept().unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    let mut reader = BufReader::new(&mut stream);
    let mut header = String::new();
    while !header.ends_with("\r\n\r\n") {
        assert!(reader.read_line(&mut header).unwrap() > 0);
    }
    let header = header.to_ascii_lowercase();
    let size = header
        .lines()
        .find_map(|line| line.strip_prefix("content-length: "))
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(0);
    let mut body = vec![0u8; size];
    reader.read_exact(&mut body).unwrap();
    (
        stream,
        header,
        serde_json::from_slice(&body).unwrap_or(Value::Null),
    )
}

fn reply(stream: &mut TcpStream, body: &str) {
    write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
}

fn spec(listener: &TcpListener, transport: McpTransport) -> ResolvedMcpSpec {
    ResolvedMcpSpec {
        transport,
        url: format!("http://{}/mcp", listener.local_addr().unwrap()),
        headers: IndexMap::from([("Authorization".into(), "Bearer synthetic-test-123".into())]),
        name: "test".into(),
        args: Vec::new(),
        env: IndexMap::new(),
        command: String::new(),
        cwd: String::new(),
    }
}

fn server_info() -> Value {
    json!({
        "supportedVersions": [MODERN], "capabilities":{"tools":{},"resources":{},"prompts":{}},
        "_meta":{"io.modelcontextprotocol/serverInfo":{"name":"demo","version":"2"}}
    })
}

#[tokio::test]
async fn stateless_discovery_follows_opaque_cursors_and_reads_open_sse_responses() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let spec = spec(&listener, McpTransport::Http);
    let server = std::thread::spawn(move || {
        // The first result stays open until the following requests arrive.
        let mut open = None;
        for step in 0..6 {
            let (mut stream, header, request) = read(&listener);
            assert!(header.contains("mcp-protocol-version: 2026-07-28"));
            assert!(!header.contains("mcp-session-id:"));
            assert!(header.contains(&format!(
                "mcp-method: {}",
                request["method"].as_str().unwrap()
            )));
            assert_eq!(
                request["params"]["_meta"]["io.modelcontextprotocol/protocolVersion"],
                MODERN
            );
            let result = match step {
                0 => server_info(),
                1 => {
                    json!({"tools":[{"name":"一","inputSchema":{"type":"object"}}],"nextCursor":"µ /?+==" })
                }
                2 => {
                    assert_eq!(request["params"]["cursor"], "µ /?+==");
                    json!({"tools":[{"name":"二","description":"synthetic-test-123","inputSchema":{"type":"object","properties":{"synthetic-test-123": {}}}}]})
                }
                3 => json!({"resources":[{}],"nextCursor":"res"}),
                4 => {
                    assert_eq!(request["params"]["cursor"], "res");
                    json!({"resources":[{},{}]})
                }
                _ => json!({"prompts":[{}]}),
            };
            let body = json!({"jsonrpc":"2.0","id":step,"result":result}).to_string();
            if step == 1 {
                let split = body.find('一').unwrap() + 1;
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nConnection: close\r\n\r\n: heartbeat\r\n\r\ndata: {{\"jsonrpc\":\"2.0\",\"id\":999,\"result\":{{}}}}\n\ndata: ").unwrap();
                stream.write_all(&body.as_bytes()[..split]).unwrap();
                stream.flush().unwrap();
                stream.write_all(&body.as_bytes()[split..]).unwrap();
                stream.write_all(b"\r\n\r\n").unwrap();
                open = Some(stream);
            } else {
                reply(&mut stream, &body);
            }
        }
        drop(open);
    });
    let report = probe_mcp_spec(spec, Duration::from_secs(3)).await;
    assert!(report.ok, "{:?}", report.error);
    server.join().unwrap();
    assert_eq!(report.server_name.as_deref(), Some("demo"));
    assert_eq!(
        report
            .tools
            .iter()
            .map(|t| t.name.as_str())
            .collect::<Vec<_>>(),
        ["一", "二"]
    );
    assert_eq!(report.resource_count, Some(3));
    assert_eq!(report.prompt_count, Some(1));
    assert_eq!(
        report.estimated_context_tokens,
        report
            .tools
            .iter()
            .map(|item| item.schema_bytes)
            .sum::<usize>()
            .div_ceil(4)
    );
    assert!(!serde_json::to_string(&report)
        .unwrap()
        .contains("synthetic-test-123"));
}

#[tokio::test]
async fn repeated_cursor_is_a_protocol_failure_instead_of_a_partial_tool_count() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let spec = spec(&listener, McpTransport::Http);
    let server = std::thread::spawn(move || {
        for id in 0..3 {
            let (mut stream, _, _) = read(&listener);
            let result = if id == 0 {
                server_info()
            } else {
                json!({"tools":[],"nextCursor":"opaque"})
            };
            reply(
                &mut stream,
                &json!({"jsonrpc":"2.0","id":id,"result":result}).to_string(),
            );
        }
    });
    let report = probe_mcp_spec(spec, Duration::from_secs(3)).await;
    assert_eq!(report.error_category, Some("protocol_error"));
    assert!(report.error.unwrap().contains("重复"));
    server.join().unwrap();
}

#[tokio::test]
async fn legacy_sse_uses_the_announced_endpoint_and_reads_all_pages() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let spec = spec(&listener, McpTransport::Sse);
    let server = std::thread::spawn(move || {
        let (mut channel, headers, _) = read(&listener);
        assert!(headers.starts_with("get /mcp "));
        write!(channel, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\nevent: endpoint\r\ndata: /rpc?session=sample-secret\r\n\r\n").unwrap();
        for step in 0..4 {
            let (mut stream, headers, request) = read(&listener);
            assert!(headers.starts_with("post /rpc?session=sample-secret "));
            write!(
                stream,
                "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )
            .unwrap();
            if step == 1 {
                assert_eq!(request["method"], "notifications/initialized");
                continue;
            }
            let result = match step {
                0 => {
                    json!({"protocolVersion":"2024-11-05","capabilities":{"tools":{}},"serverInfo":{"name":"fixture","version":"1"}})
                }
                2 => {
                    json!({"tools":[{"name":"alpha","inputSchema":{"type":"object"}}],"nextCursor":"more"})
                }
                _ => {
                    assert_eq!(request["params"]["cursor"], "more");
                    json!({"tools":[{"name":"sample-secret","inputSchema":{"type":"object"}}]})
                }
            };
            let response = json!({"jsonrpc":"2.0","id":request["id"],"result":result});
            write!(channel, "event: message\ndata: {response}\n\n").unwrap();
        }
    });
    let report = probe_mcp_spec(spec, Duration::from_secs(3)).await;
    assert!(report.ok, "{:?}", report.error);
    server.join().unwrap();
    assert_eq!(report.tools.len(), 2);
    assert!(!serde_json::to_string(&report)
        .unwrap()
        .contains("sample-secret"));
}

#[test]
fn malformed_or_unmatched_responses_are_rejected_without_echoing_data() {
    let mut bad = json!({"jsonrpc":"2.0","id":2,"result":{}});
    assert!(take_result(&mut bad, 1, "tools/list").is_err());
    let mut error = json!({"jsonrpc":"2.0","id":1,"error":{"code":-32601,"data":"raw-canary"}});
    let (_, message) = take_result(&mut error, 1, "tools/list").unwrap_err();
    assert!(message.contains("-32601") && !message.contains("raw-canary"));
    assert!(summarize_tool(&json!({"name":"bad"}), &[]).is_err());
}
