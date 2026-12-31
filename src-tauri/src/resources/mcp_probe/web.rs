//! Manual probes use the same bounded discovery loop over Streamable HTTP
//! and legacy SSE. They never invoke a tool or consume a resource body.
use super::*;
use reqwest::{Client, RequestBuilder, Response};
use std::collections::HashSet;
use url::Url;

type Failure = (&'static str, String);
type Probe<T> = Result<T, Failure>;
const MODERN: &str = "2026-07-28";
const ACCEPT: &str = "application/json, text/event-stream";

fn protocol(message: impl Into<String>) -> Failure {
    ("protocol_error", message.into())
}

fn connection(error: reqwest::Error) -> Failure {
    if error.is_timeout() {
        ("timeout", "MCP 请求超时".into())
    } else {
        (
            "unreachable",
            format!("MCP 连接失败：{}", error.without_url()),
        )
    }
}

async fn checked(request: RequestBuilder) -> Probe<Response> {
    check_status(request.send().await.map_err(connection)?)
}

fn check_status(response: Response) -> Probe<Response> {
    let status = response.status();
    if status.is_redirection() {
        Err(("redirect_blocked", "MCP 返回重定向，已中止探测".into()))
    } else if matches!(status.as_u16(), 401 | 403) {
        Err((
            "auth_failed",
            format!("MCP 认证失败（HTTP {}）", status.as_u16()),
        ))
    } else if !status.is_success() {
        Err(("http_error", format!("MCP 返回 HTTP {}", status.as_u16())))
    } else {
        Ok(response)
    }
}

fn charge(remaining: &mut usize, bytes: usize) -> Probe<()> {
    *remaining = remaining
        .checked_sub(bytes)
        .ok_or_else(|| protocol("MCP 响应总量超过 4 MiB 上限"))?;
    Ok(())
}

// Retain bytes across HTTP chunks. A character or CRLF may straddle chunks.
// Consume through the matching event, without waiting for a persistent stream to close.
struct Events {
    response: Response,
    buffer: Vec<u8>,
    position: usize,
}

impl Events {
    fn new(response: Response) -> Self {
        Self {
            response,
            buffer: Vec::new(),
            position: 0,
        }
    }

    async fn next(&mut self, remaining: &mut usize) -> Probe<(String, String)> {
        let mut event = String::new();
        let mut data = String::new();
        loop {
            if self.position == self.buffer.len() {
                self.buffer.clear();
                self.position = 0;
            }
            let mut scanned = self.position;
            let end = loop {
                if let Some(i) = self.buffer[scanned..]
                    .iter()
                    .position(|&byte| byte == b'\n')
                {
                    break scanned + i;
                }
                scanned = self.buffer.len();
                let chunk = self
                    .response
                    .chunk()
                    .await
                    .map_err(connection)?
                    .ok_or_else(|| protocol("SSE 流已结束，缺少预期事件"))?;
                charge(remaining, chunk.len())?;
                self.buffer.extend_from_slice(&chunk);
            };
            let line = std::str::from_utf8(&self.buffer[self.position..end])
                .map_err(|_| protocol("SSE 响应不是有效 UTF-8"))?
                .trim_end_matches('\r');
            self.position = end + 1;
            if line.is_empty() {
                if !data.is_empty() {
                    return Ok((event, data));
                }
                event.clear();
            } else if let Some(value) = line.strip_prefix("event:") {
                event = value.trim().to_owned();
            } else if let Some(value) = line.strip_prefix("data:") {
                if !data.is_empty() {
                    data.push('\n');
                }
                data.push_str(value.strip_prefix(' ').unwrap_or(value));
            }
        }
    }

    async fn rpc(&mut self, id: u64, remaining: &mut usize) -> Probe<Value> {
        for _ in 0..MAX_SSE_EVENTS {
            let (_, data) = self.next(remaining).await?;
            if let Ok(value) = serde_json::from_str::<Value>(&data) {
                if value.get("id").and_then(Value::as_u64) == Some(id) {
                    return Ok(value);
                }
            }
        }
        Err(protocol("SSE 事件过多，未找到匹配的请求"))
    }
}

async fn response_json(mut response: Response, id: u64, remaining: &mut usize) -> Probe<Value> {
    if response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("text/event-stream"))
    {
        return Events::new(response).rpc(id, remaining).await;
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(connection)? {
        charge(remaining, chunk.len())?;
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|_| protocol("MCP 响应不是有效 JSON"))
}

fn take_result(value: &mut Value, id: u64, method: &str) -> Probe<Value> {
    if value.get("jsonrpc").and_then(Value::as_str) != Some("2.0")
        || value.get("id").and_then(Value::as_u64) != Some(id)
    {
        return Err(protocol(format!("MCP {method} 响应与请求不匹配")));
    }
    if let Some(error) = value.get("error") {
        // Server error.data is arbitrary and can echo credentials or the whole request.
        let code = error
            .get("code")
            .and_then(Value::as_i64)
            .map(|n| format!(" ({n})"))
            .unwrap_or_default();
        return Err(protocol(format!("MCP {method} 返回错误{code}")));
    }
    value
        .get_mut("result")
        .filter(|v| v.is_object())
        .map(Value::take)
        .ok_or_else(|| protocol(format!("MCP {method} 缺少 result")))
}

struct Session {
    client: Client,
    url: Url,
    headers: IndexMap<String, String>,
    secrets: Vec<String>,
    version: Option<String>,
    session_id: Option<String>,
    events: Option<Events>,
    remaining: usize,
    next_id: u64,
}

impl Session {
    fn new(spec: &ResolvedMcpSpec, timeout: Duration) -> Probe<Self> {
        let url = validate_remote_mcp_url(&spec.url).map_err(|msg| ("invalid_config", msg))?;
        let mut secrets = Vec::new();
        collect_url_secrets(&url, &mut secrets);
        let headers = resolve_map_and_collect_secrets(&spec.headers, &mut secrets);
        let client = Client::builder()
            .timeout(timeout)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(connection)?;
        Ok(Self {
            client,
            url,
            headers,
            secrets,
            version: None,
            session_id: None,
            events: None,
            remaining: MAX_HTTP_BODY_BYTES,
            next_id: 1,
        })
    }

    fn request(&self, mut request: RequestBuilder) -> RequestBuilder {
        for (key, raw) in &self.headers {
            if matches!(
                key.to_ascii_lowercase().as_str(),
                "mcp-session-id"
                    | "mcp-method"
                    | "mcp-name"
                    | "mcp-protocol-version"
                    | "accept"
                    | "content-type"
                    | "content-length"
                    | "host"
                    | "transfer-encoding"
            ) {
                continue;
            }
            request = request.header(key, raw);
        }
        if let Some(id) = &self.session_id {
            request = request.header("Mcp-Session-Id", id);
        }
        if let Some(version) = &self.version {
            request = request.header("MCP-Protocol-Version", version);
        }
        request
    }

    async fn open_legacy(&mut self) -> Probe<()> {
        let response = checked(
            self.request(self.client.get(self.url.clone()))
                .header("Accept", "text/event-stream"),
        )
        .await?;
        let mut events = Events::new(response);
        for _ in 0..MAX_SSE_EVENTS {
            let (event, data) = events.next(&mut self.remaining).await?;
            if event != "endpoint" {
                continue;
            }
            let url = self
                .url
                .join(data.trim())
                .map_err(|_| protocol("SSE endpoint 地址无效"))?;
            if url.origin() != self.url.origin()
                || url.username() != self.url.username()
                || url.password() != self.url.password()
            {
                return Err((
                    "redirect_blocked",
                    "SSE endpoint 来源或身份发生变化，已中止探测".into(),
                ));
            }
            collect_url_secrets(&url, &mut self.secrets);
            self.url = url;
            self.events = Some(events);
            return Ok(());
        }
        Err(protocol("SSE 流未返回 endpoint 事件"))
    }

    fn post(&self, mut payload: Value) -> RequestBuilder {
        let mut request = self
            .request(self.client.post(self.url.clone()))
            .header("Accept", ACCEPT);
        if self.version.as_deref() == Some(MODERN) {
            request = request.header("Mcp-Method", payload["method"].as_str().unwrap_or_default());
            payload["params"]["_meta"] = json!({
                "io.modelcontextprotocol/protocolVersion": MODERN,
                "io.modelcontextprotocol/clientInfo": { "name": "cliora-mcp-probe", "version": env!("CARGO_PKG_VERSION") },
                "io.modelcontextprotocol/clientCapabilities": {},
            });
        }
        request.json(&payload)
    }

    // Stateless discovery has no initialized notification or session to delete.
    // Only a legacy rejection permits a second, initialization-based handshake.
    async fn probe_modern(&mut self) -> Probe<Option<Value>> {
        self.version = Some(MODERN.to_owned());
        let response = self
            .post(json!({
                "jsonrpc": "2.0", "id": 0, "method": "server/discover", "params": {},
            }))
            .send()
            .await
            .map_err(connection)?;
        let rejected = matches!(response.status().as_u16(), 400 | 404 | 405);
        let mut value = if rejected {
            let mut bytes = Vec::new();
            let mut response = response;
            while let Some(chunk) = response.chunk().await.map_err(connection)? {
                charge(&mut self.remaining, chunk.len())?;
                bytes.extend_from_slice(&chunk);
            }
            serde_json::from_slice(&bytes).unwrap_or(Value::Null)
        } else {
            response_json(check_status(response)?, 0, &mut self.remaining).await?
        };
        let code = value.pointer("/error/code").and_then(Value::as_i64);
        if matches!(code, Some(-32022..=-32020)) {
            return Err(protocol("MCP 版本或客户端能力不兼容"));
        }
        if rejected || matches!(code, Some(-32602..=-32600)) {
            self.version = None;
            return Ok(None);
        }
        let mut result = take_result(&mut value, 0, "server/discover")?;
        if !result
            .get("supportedVersions")
            .and_then(Value::as_array)
            .is_some_and(|versions| versions.iter().any(|v| v == MODERN))
        {
            return Err(protocol("MCP 服务没有可用的协议版本"));
        }
        if let Some(info) = result.pointer_mut("/_meta/io.modelcontextprotocol~1serverInfo") {
            let info = info.take();
            result["serverInfo"] = info;
        }
        Ok(Some(result))
    }

    async fn rpc(&mut self, method: &str, params: Value) -> Probe<Value> {
        let id = self.next_id;
        self.next_id += 1;
        let response = checked(self.post(json!({
            "jsonrpc": "2.0", "id": id, "method": method, "params": params
        })))
        .await?;
        let mut value = if let Some(events) = &mut self.events {
            drop(response);
            events.rpc(id, &mut self.remaining).await?
        } else {
            if method == "initialize" {
                if let Some(raw) = response.headers().get("mcp-session-id") {
                    let token = raw
                        .to_str()
                        .ok()
                        .filter(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_graphic()))
                        .ok_or_else(|| protocol("MCP 会话标识无效"))?;
                    self.session_id = Some(token.to_owned());
                    self.secrets.push(token.to_owned());
                }
            }
            response_json(response, id, &mut self.remaining).await?
        };
        take_result(&mut value, id, method)
    }

    async fn list(
        &mut self,
        field: &str,
        mut tools: Option<&mut Vec<McpProbedTool>>,
    ) -> Probe<usize> {
        let method = format!("{field}/list");
        let mut params = json!({});
        let mut seen = HashSet::new();
        let mut count = 0;
        for _ in 0..MAX_LIST_PAGES {
            let result = self.rpc(&method, params).await?;
            let items = result
                .get(field)
                .and_then(Value::as_array)
                .ok_or_else(|| protocol(format!("MCP {method} 缺少 {field} 数组")))?;
            count += items.len();
            if let Some(output) = &mut tools {
                if count > MAX_TOOLS {
                    return Err(protocol("MCP 工具清单超过上限"));
                }
                for item in items {
                    output.push(summarize_tool(item, &self.secrets).map_err(protocol)?);
                }
            }
            let Some(next) = result.get("nextCursor").filter(|v| !v.is_null()) else {
                return Ok(count);
            };
            let cursor = next.as_str().ok_or_else(|| protocol("MCP 分页游标无效"))?;
            if !seen.insert(cursor.to_owned()) {
                return Err(protocol("MCP 返回重复的分页游标"));
            }
            params = json!({ "cursor": cursor });
        }
        Err(protocol("MCP 清单分页超过上限"))
    }

    async fn discover(
        &mut self,
        transport: McpTransport,
        started: Instant,
    ) -> Probe<McpProbeResult> {
        let legacy = transport == McpTransport::Sse;
        if legacy {
            self.open_legacy().await?;
        }
        let modern = if legacy {
            None
        } else {
            self.probe_modern().await?
        };
        let init = if let Some(server) = modern {
            server
        } else {
            let init = self.rpc("initialize", json!({
            "protocolVersion": if legacy { "2024-11-05" } else { "2025-11-25" },
            "capabilities": {},
            "clientInfo": { "name": "cliora-mcp-probe", "version": env!("CARGO_PKG_VERSION") },
        })).await?;
            let version = init
                .get("protocolVersion")
                .and_then(Value::as_str)
                .filter(|v| {
                    matches!(
                        *v,
                        "2024-11-05" | "2025-03-26" | "2025-06-18" | "2025-11-25"
                    )
                })
                .ok_or_else(|| protocol("MCP 协议版本缺失或不兼容"))?;
            self.version = Some(version.to_owned());
            checked(self.post(json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })))
                .await?;
            init
        };
        let caps = init
            .get("capabilities")
            .and_then(Value::as_object)
            .ok_or_else(|| protocol("MCP initialize 缺少能力声明"))?;
        let mut tools = Vec::new();
        if caps.contains_key("tools") {
            self.list("tools", Some(&mut tools)).await?;
        }
        let resource_count = if caps.contains_key("resources") {
            self.list("resources", None).await.ok()
        } else {
            None
        };
        let prompt_count = if caps.contains_key("prompts") {
            self.list("prompts", None).await.ok()
        } else {
            None
        };
        let server = |field| {
            init.pointer(field)
                .and_then(Value::as_str)
                .map(|s| display_text(s, &self.secrets, 256))
        };
        Ok(McpProbeResult {
            ok: true,
            transport,
            latency_ms: started.elapsed().as_millis() as u64,
            server_name: server("/serverInfo/name"),
            server_version: server("/serverInfo/version"),
            protocol_version: self.version.clone(),
            estimated_context_tokens: estimate_tokens_from_tools(&tools),
            tools,
            resource_count,
            prompt_count,
            estimated_context_is_approximate: true,
            error_category: None,
            error: None,
            stderr_excerpt: None,
            checked_at: now_secs(),
        })
    }

    async fn close(&self) {
        if self.session_id.is_some() {
            // Only the fresh session returned by initialize belongs to this probe.
            let _ = self
                .request(self.client.delete(self.url.clone()))
                .send()
                .await;
        }
    }
}

pub(super) async fn probe(spec: ResolvedMcpSpec, timeout: Duration) -> McpProbeResult {
    let started = Instant::now();
    let mut session = match Session::new(&spec, timeout) {
        Ok(session) => session,
        Err((category, error)) => {
            return failed_result(spec.transport, started, category, error, None, &[])
        }
    };
    let budget = timeout.saturating_sub(started.elapsed());
    let result = tokio::time::timeout(budget, session.discover(spec.transport, started)).await;
    let left = timeout
        .saturating_sub(started.elapsed())
        .min(Duration::from_millis(200));
    if !left.is_zero() {
        let _ = tokio::time::timeout(left, session.close()).await;
    }
    match result {
        Ok(Ok(report)) => report,
        Ok(Err((category, error))) => failed_result(
            spec.transport,
            started,
            category,
            error,
            None,
            &session.secrets,
        ),
        Err(_) => failed_result(
            spec.transport,
            started,
            "timeout",
            "MCP 探测超时".into(),
            None,
            &session.secrets,
        ),
    }
}

#[cfg(test)]
mod tests;
