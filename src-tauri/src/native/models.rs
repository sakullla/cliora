use crate::adapters::Registry;
use std::collections::{BTreeSet, HashSet};
use std::io::Read;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use reqwest::blocking::Client;
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, AUTHORIZATION};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::Url;

use super::{

    profile::{self, Connection},
};
use crate::credentials::CredentialStore;
use crate::database::Database;
use crate::domain::CliId;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelDirectory {
    pub models: Vec<String>,
    pub status: String,
    pub fetched_at: Option<u64>,
    pub error: Option<String>,
    pub source: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckStep {
    pub state: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
}

impl CheckStep {
    pub fn new(state: &'static str, message: impl Into<String>) -> Self {
        Self {
            state,
            message: message.into(),
            latency_ms: None,
            http_status: None,
        }
    }

    pub fn with_metrics(
        state: &'static str,
        message: impl Into<String>,
        latency_ms: Option<u64>,
        http_status: Option<u16>,
    ) -> Self {
        Self {
            state,
            message: message.into(),
            latency_ms,
            http_status,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionCheck {
    pub format: CheckStep,
    pub connectivity: CheckStep,
    pub model_request: CheckStep,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchConnectionCheckItem {
    pub id: String,
    pub tool_id: String,
    pub connection: Connection,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchConnectionCheckResult {
    pub id: String,
    pub tool_id: String,
    pub check: ConnectionCheck,
    pub checked_at: u64,
    pub cancelled: bool,
}

pub const BATCH_CHECK_MAX_CONCURRENCY: usize = 3;

impl BatchConnectionCheckResult {
    pub(super) fn cancelled(id: &str, tool_id: &str, checked_at: u64) -> Self {
        Self {
            id: id.to_owned(),
            tool_id: tool_id.to_owned(),
            check: skipped_check("批量测速已取消"),
            checked_at,
            cancelled: true,
        }
    }
}

fn step(state: &'static str, message: impl Into<String>) -> CheckStep {
    CheckStep::new(state, message)
}

fn step_with_metrics(
    state: &'static str,
    message: impl Into<String>,
    latency_ms: Option<u64>,
    http_status: Option<u16>,
) -> CheckStep {
    CheckStep::with_metrics(state, message, latency_ms, http_status)
}

/// A separate, explicitly charged probe. The default path only checks the
/// chosen wire format and a GET directory request; it never invokes a model.
pub fn test_connection(
    tool: CliId,
    connection: &Connection,
    credentials: &dyn CredentialStore,
    allow_model_request: bool,
) -> ConnectionCheck {
    test_registered_connection(
        &Registry::builtins(),
        tool.stable_id(),
        connection,
        credentials,
        allow_model_request,
    )
}

pub fn test_registered_connection(
    registry: &Registry,
    tool_id: &str,
    connection: &Connection,
    credentials: &dyn CredentialStore,
    allow_model_request: bool,
) -> ConnectionCheck {
    test_registered_connection_guarded(registry,tool_id,connection,credentials,allow_model_request,||false)
}

const CHECK_TIMEOUT: Duration = Duration::from_secs(8);

fn no_model_request() -> CheckStep {
    step("skipped", "未发送模型请求")
}

fn skipped_check(reason: &str) -> ConnectionCheck {
    ConnectionCheck {
        format: step("skipped", reason),
        connectivity: step("skipped", reason),
        model_request: no_model_request(),
    }
}

struct DirectoryProbe {
    adapter: &'static dyn crate::adapters::CliAdapter,
    url: Url,
    headers: HeaderMap,
    format: CheckStep,
}

// Only the single-profile workflow can proceed to an explicitly confirmed
// model request. Both entry points use identical validation and auth headers.
fn prepare_directory_probe(
    registry: &Registry,
    tool_id: &str,
    connection: &Connection,
    credentials: &dyn CredentialStore,
) -> Result<DirectoryProbe, Box<ConnectionCheck>> {
    let invalid = |message: &str| Box::new(ConnectionCheck {
        format: step("failed", message),
        connectivity: step("skipped", "格式或地址检查未通过"),
        model_request: no_model_request(),
    });
    let adapter = registry.get(tool_id).ok_or_else(|| invalid("CLI 适配器未注册"))?;
    if !adapter.interface_formats().contains(&connection.interface_format.as_str()) {
        return Err(invalid("该 CLI 不支持所选接口格式"));
    }
    let url = endpoint(connection).map_err(|error| invalid(&error))?;
    let format = step("passed", "接口格式与地址有效；供应商是否支持此格式仍须实际请求验证");
    let failed = |message: &str| Box::new(ConnectionCheck {
        format: format.clone(),
        connectivity: step("failed", message),
        model_request: no_model_request(),
    });
    let mut headers = HeaderMap::new();
    if let Some(id) = &connection.secret_ref {
        if !profile::valid_connection_secret_ref(id) {
            return Err(failed("连接密钥标识无效"));
        }
        let secret = credentials.get(id).ok().filter(|s| !s.is_empty())
            .ok_or_else(|| failed("系统凭据库中的密钥不可用"))?;
        let (key, value) = if connection.interface_format == "anthropic_messages" {
            headers.insert("anthropic-version", HeaderValue::from_static("2023-06-01"));
            ("x-api-key", secret)
        } else {
            ("authorization", format!("Bearer {secret}"))
        };
        let mut value = HeaderValue::from_str(&value).map_err(|_| failed("连接密钥格式无效"))?;
        value.set_sensitive(true);
        headers.insert(key, value);
    }
    Ok(DirectoryProbe { adapter, url, headers, format })
}

fn connectivity_step(response: Result<reqwest::StatusCode, reqwest::Error>, started: Instant) -> CheckStep {
    let elapsed = Some(started.elapsed().as_millis() as u64);
    match response {
        Ok(code) => {
            let status = code.as_u16();
            let (state, message) = match status {
                200..=299 => ("passed", format!("模型目录可访问（HTTP {status}）")),
                404 => ("partial", "服务器可达，但没有模型目录；可直接填写模型 ID".into()),
                401 | 403 => ("failed", "服务器可达，但认证失败".into()),
                _ => ("partial", format!("服务器返回 HTTP {status}；无法确认模型目录")),
            };
            step_with_metrics(state, message, elapsed, Some(status))
        }
        Err(error) if error.is_timeout() => step_with_metrics("failed", "连接超时", elapsed, None),
        Err(_) => step_with_metrics("failed", "无法连接服务器", elapsed, None),
    }
}

pub fn test_registered_connection_guarded<F: Fn() -> bool>(
    registry: &Registry,
    tool_id: &str,
    connection: &Connection,
    credentials: &dyn CredentialStore,
    allow_model_request: bool,
    cancelled: F,
) -> ConnectionCheck {
    if cancelled() {
        return skipped_check("请求已取消");
    }
    let DirectoryProbe { adapter, url, headers, format } =
        match prepare_directory_probe(registry, tool_id, connection, credentials) {
            Ok(probe) => probe,
            Err(check) => return *check,
        };
    let Ok(client) = Client::builder()
        .timeout(CHECK_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
    else {
        return ConnectionCheck {
            format,
            connectivity: step("failed", "无法建立 HTTP 客户端"),
            model_request: no_model_request(),
        };
    };
    if cancelled() {
        return skipped_check("请求已取消");
    }
    let started = Instant::now();
    let response = client.get(url.clone()).headers(headers.clone()).send();
    let connectivity = connectivity_step(response.map(|r| r.status()), started);
    if !allow_model_request {
        return ConnectionCheck {
            format,
            connectivity,
            model_request: no_model_request(),
        };
    }
    if connectivity.state == "failed" {
        return ConnectionCheck {
            format,
            connectivity,
            model_request: step("skipped", "连通性或认证失败，未发送可能计费的请求"),
        };
    }
    if connection.model.trim().is_empty() {
        return ConnectionCheck {
            format,
            connectivity,
            model_request: step("failed", "请先填写模型 ID"),
        };
    }
    let mut request_url = url;
    let suffix = match connection.interface_format.as_str() {
        "openai_completions" => "chat/completions",
        "openai_responses" => "responses",
        _ => "messages",
    };
    let path = request_url.path().trim_end_matches("models").to_owned() + suffix;
    request_url.set_path(&path);
    let request_model = adapter.request_model_id(&connection.model);
    let body = match connection.interface_format.as_str() {
        "openai_completions" => {
            serde_json::json!({"model":request_model,"messages":[{"role":"user","content":"Reply OK"}],"max_tokens":16})
        }
        "openai_responses" => {
            serde_json::json!({"model":request_model,"input":"Reply OK","max_output_tokens":16})
        }
        _ => {
            serde_json::json!({"model":request_model,"messages":[{"role":"user","content":"Reply OK"}],"max_tokens":16})
        }
    };
    if cancelled(){return ConnectionCheck {format,connectivity,model_request:step("skipped","请求已取消，未发送模型请求")};}
    let model_started = Instant::now();
    let model_request = match client.post(request_url).headers(headers).json(&body).send() {
        Ok(response) => {
            let status = response.status().as_u16();
            if response.status().is_success() {
                let mut bytes = Vec::new();
                let read = response.take(2_000_001).read_to_end(&mut bytes);
                let elapsed = Some(model_started.elapsed().as_millis() as u64);
                match read {
                    Ok(_) if bytes.len() <= 2_000_000 => match serde_json::from_slice::<serde_json::Value>(&bytes) {
                        Ok(value) if has_model_output(&connection.interface_format, &value) => {
                            step_with_metrics("passed", "模型返回了有效输出；供应商可能计费用量", elapsed, Some(status))
                        }
                        _ => step_with_metrics("failed", "模型请求收到 HTTP 成功，但响应缺少所选接口格式的有效输出；请检查格式、模型或输出令牌限制，供应商仍可能计费", elapsed, Some(status)),
                    },
                    _ => step_with_metrics("failed", "模型响应无法完整读取或超过 2 MB；不能确认输出，供应商仍可能计费", elapsed, Some(status)),
                }
            } else {
                let elapsed = Some(model_started.elapsed().as_millis() as u64);
                step_with_metrics(
                    "failed",
                    format!(
                        "模型请求返回 HTTP {status}；请检查模型、格式与配额"
                    ),
                    elapsed,
                    Some(status),
                )
            }
        }
        Err(error) => {
            let elapsed = Some(model_started.elapsed().as_millis() as u64);
            if error.is_timeout() {
                step_with_metrics("failed", "模型请求超时，不能确认供应商是否已计费", elapsed, None)
            } else {
                step_with_metrics("failed", "模型请求未完成，不能确认供应商是否已计费", elapsed, None)
            }
        }
    };
    ConnectionCheck {
        format,
        connectivity,
        model_request,
    }
}

/// One client per batch. Credential headers are scoped to a single GET and
/// redirects are disabled. Dropping the stream aborts outstanding requests and
/// never starts the remaining ones. The caller is a blocking command worker.
pub fn batch_check_registered_connections<F>(
    registry: &Registry,
    items: &[BatchConnectionCheckItem],
    credentials: &(dyn CredentialStore + Sync),
    cancelled: F,
) -> Vec<BatchConnectionCheckResult>
where
    F: Fn() -> bool + Sync,
{
    use futures_util::{stream, StreamExt};

    let mut results = vec![None; items.len()];
    let mut run = || -> Result<(), ()> {
        if items.is_empty() || cancelled() {
            return Ok(());
        }
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all().build().map_err(|_| ())?;
        runtime.block_on(async {
            let client = reqwest::Client::builder()
                .timeout(CHECK_TIMEOUT)
                .redirect(reqwest::redirect::Policy::none())
                .build().map_err(|_| ())?;
            let probe = |(index, item): (usize, &BatchConnectionCheckItem)| {
                let request = (!cancelled()).then(|| {
                    prepare_directory_probe(registry, &item.tool_id, &item.connection, credentials)
                });
                let client = &client;
                let cancelled = &cancelled;
                async move {
                    let check = match request? {
                        Ok(probe) => {
                            if cancelled() {
                                return None;
                            }
                            let started = Instant::now();
                            let response = client.get(probe.url).headers(probe.headers).send().await;
                            ConnectionCheck {
                                format: probe.format,
                                connectivity: connectivity_step(response.map(|r| r.status()), started),
                                model_request: no_model_request(),
                            }
                        }
                        Err(check) => *check,
                    };
                    Some((index, check, now()))
                }
            };
            let mut probes = stream::iter(items.iter().enumerate()).map(probe)
                .buffer_unordered(BATCH_CHECK_MAX_CONCURRENCY);
            // The same flag covers callers which cancel while validation or a
            // network request is underway. No timer exists outside a live batch.
            let mut cancellation = tokio::time::interval(Duration::from_millis(40));
            loop {
                tokio::select! {
                    biased;
                    _ = cancellation.tick() => if cancelled() { break; },
                    next = probes.next() => {
                        let Some(Some((index, check, checked_at))) = next else { break; };
                        results[index] = Some((check, checked_at));
                    }
                }
            }
            Ok(())
        })
    };
    let unavailable = run().is_err();
    items.iter().zip(results).map(|(item, result)| {
        if result.is_none() && !unavailable {
            return BatchConnectionCheckResult::cancelled(&item.id, &item.tool_id, now());
        }
        let (check, checked_at) = result.unwrap_or_else(|| {
            let mut check = skipped_check("测速未执行");
            check.connectivity = step("failed", "无法建立 HTTP 客户端");
            (check, now())
        });
        BatchConnectionCheckResult {
            id: item.id.clone(), tool_id: item.tool_id.clone(), check, checked_at, cancelled: false,
        }
    }).collect()
}

fn has_model_output(format: &str, value: &serde_json::Value) -> bool {
    let nonempty =
        |value: &serde_json::Value| value.as_str().is_some_and(|text| !text.trim().is_empty());
    match format {
        "openai_responses" => value
            .get("output")
            .and_then(serde_json::Value::as_array)
            .is_some_and(|items| {
                items.iter().any(|item| {
                    item.get("type").and_then(serde_json::Value::as_str) == Some("message")
                        && item
                            .get("content")
                            .and_then(serde_json::Value::as_array)
                            .is_some_and(|parts| {
                                parts.iter().any(|part| {
                                    part.get("type").and_then(serde_json::Value::as_str)
                                        == Some("output_text")
                                        && part.get("text").is_some_and(nonempty)
                                })
                            })
                })
            }),
        "openai_completions" => value
            .get("choices")
            .and_then(serde_json::Value::as_array)
            .is_some_and(|items| {
                items.iter().any(|item| {
                    item.get("message")
                        .and_then(|message| message.get("content"))
                        .is_some_and(nonempty)
                })
            }),
        "anthropic_messages" => value
            .get("content")
            .and_then(serde_json::Value::as_array)
            .is_some_and(|parts| {
                parts.iter().any(|part| {
                    part.get("type").and_then(serde_json::Value::as_str) == Some("text")
                        && part.get("text").is_some_and(nonempty)
                })
            }),
        _ => false,
    }
}

fn cache_key(connection: &Connection) -> String {
    let input = format!(
        "{}\n{}\n{}\n{}",
        connection.provider_id,
        connection.interface_format,
        connection.base_url,
        connection.secret_ref.as_deref().unwrap_or("")
    );
    crate::hex_lower(&Sha256::digest(input.as_bytes()))
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn cached(db: &Database, key: &str) -> Result<Option<ModelDirectory>, String> {
    db.with_connection(|conn| {
        let data: Option<String> = conn
            .query_row(
                "SELECT data FROM model_cache WHERE cache_key = ?1",
                [key],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        data.map(|json| serde_json::from_str(&json).map_err(|_| "模型缓存格式无法识别".into()))
            .transpose()
    })
}

fn save_cache(db: &Database, key: &str, directory: &ModelDirectory) -> Result<(), String> {
    let data = serde_json::to_string(directory).map_err(|_| "模型目录无法保存")?;
    db.with_connection(|conn| {
        conn.execute("INSERT INTO model_cache (cache_key, fetched_at, data) VALUES (?1, ?2, ?3) ON CONFLICT(cache_key) DO UPDATE SET fetched_at = excluded.fetched_at, data = excluded.data", params![key, directory.fetched_at.unwrap_or(0) as i64, data]).map_err(|_| "模型目录无法缓存")?;
        Ok(())
    })
}

fn checked_base(connection: &Connection) -> Result<Url, String> {
    let url = Url::parse(&connection.base_url).map_err(|_| "模型目录地址不是有效 URL")?;
    if !matches!(url.scheme(), "https" | "http") || url.host_str().is_none() {
        return Err("模型目录只支持 HTTP(S) 地址".into());
    }
    if url.username() != ""
        || url.password().is_some()
        || url.fragment().is_some()
        || url.query().is_some()
    {
        return Err("模型目录地址不能包含认证信息、查询或片段".into());
    }
    if url.scheme() == "http"
        && !matches!(
            url.host_str(),
            Some("localhost" | "127.0.0.1" | "[::1]" | "::1")
        )
    {
        return Err("远程模型目录须使用 HTTPS".into());
    }
    Ok(url)
}

fn version_segment(path: &str) -> bool {
    path.rsplit('/')
        .next()
        .and_then(|segment| segment.strip_prefix('v'))
        .is_some_and(|digits| !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit()))
}

use crate::adapters::model_directory::DirectoryAuth;

/// One documented directory URL. Anthropic lists `GET /v1/models`; an OpenAI-compatible
/// base that already ends in `/v1` or `/v4` lists `GET {base}/models`. DeepSeek publishes
/// the model list only at `GET https://api.deepseek.com/models`, including when chat uses
/// the Anthropic-compatible base `https://api.deepseek.com/anthropic`.
fn directory(connection: &Connection) -> Result<(Url, DirectoryAuth), String> {
    let mut url = checked_base(connection)?;
    if let Some(route) = crate::adapters::model_directory::route(&url)? {
        return Ok(route);
    }
    let path = url.path().trim_end_matches('/').to_owned();
    if !path.ends_with("/models") {
        let mut next = path;
        if version_segment(&next) {
            next.push_str("/models");
        } else if next.is_empty() || connection.interface_format == "anthropic_messages" {
            next.push_str("/v1/models");
        } else {
            next.push_str("/models");
        }
        url.set_path(&next);
    }
    let auth = if connection.interface_format == "anthropic_messages" {
        DirectoryAuth::Anthropic
    } else {
        DirectoryAuth::Bearer
    };
    Ok((url, auth))
}

fn endpoint(connection: &Connection) -> Result<Url, String> {
    directory(connection).map(|(url, _)| url)
}

fn fetch_guarded<F:Fn()->bool>(
    connection: &Connection,
    credentials: &dyn CredentialStore,
    cancelled:&F,
) -> Result<Vec<String>, String> {
    if connection
        .secret_ref
        .as_deref()
        .is_some_and(|id| !profile::valid_connection_secret_ref(id))
    {
        return Err("连接密钥标识无效".into());
    }
    let secret = match &connection.secret_ref {
        Some(id) => Some(credentials.get(id).map_err(|_| "模型目录凭据不可用")?),
        None => None,
    };
    let client = Client::builder()
        .timeout(Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法建立模型目录连接")?;
    let (mut url, auth) = directory(connection)?;
    let mut models = BTreeSet::new();
    let mut seen_cursors = HashSet::new();
    for _ in 0..10 {
        if cancelled(){return Err("模型目录请求已取消".into());}
        let mut request = client.get(url.clone()).header(ACCEPT, "application/json");
        if let Some(secret) = &secret {
            request = if auth == DirectoryAuth::Anthropic {
                request
                    .header("x-api-key", secret)
                    .header("anthropic-version", "2023-06-01")
            } else {
                request.header(AUTHORIZATION, format!("Bearer {secret}"))
            };
        }
        let response = request.send().map_err(|error| {
            if error.is_timeout() {
                "模型目录请求超时"
            } else {
                "无法连接模型目录"
            }
        })?;
        let status = response.status();
        if !status.is_success() {
            return Err(match status.as_u16() {
                401 | 403 => format!(
                    "模型目录返回 HTTP {}（{}）。请确认 API 地址、认证方式与所用密钥",
                    status.as_u16(),
                    if secret.is_none() {
                        "未提供密钥"
                    } else if auth == DirectoryAuth::Anthropic {
                        "x-api-key 认证"
                    } else {
                        "Bearer 认证"
                    }
                ),
                404 => "供应商没有在该地址提供模型目录，可直接填写模型 ID".into(),
                429 => "模型目录请求受到频率限制，请稍后刷新".into(),
                300..=399 => "模型目录发生跳转，出于凭据安全没有继续请求".into(),
                _ => format!("模型目录返回 HTTP {}", status.as_u16()),
            });
        }
        let mut bytes = Vec::new();
        response
            .take(2_000_001)
            .read_to_end(&mut bytes)
            .map_err(|_| "无法读取模型目录响应")?;
        if bytes.len() > 2_000_000 {
            return Err("模型目录响应过大".into());
        }
        let body: serde_json::Value =
            serde_json::from_slice(&bytes).map_err(|_| "这个地址返回的不是模型目录，请填写 API 地址而不是网站首页")?;
        let data = body
            .get("data")
            .and_then(serde_json::Value::as_array)
            .ok_or("模型目录缺少 data 列表")?;
        for item in data {
            if let Some(id) = item.get("id").and_then(serde_json::Value::as_str) {
                if !id.trim().is_empty()
                    && secret.as_ref().is_none_or(|secret|secret.is_empty()||!id.contains(secret)){models.insert(id.to_string());}
            }
        }
        let has_more = body
            .get("has_more")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
        if !has_more {
            return Ok(models.into_iter().collect());
        }
        let cursor = body
            .get("last_id")
            .and_then(serde_json::Value::as_str)
            .or_else(|| {
                data.last()
                    .and_then(|item| item.get("id"))
                    .and_then(serde_json::Value::as_str)
            })
            .ok_or("模型目录未提供下一页位置")?;
        if !seen_cursors.insert(cursor.to_string()) {
            return Err("模型目录分页重复，已停止请求".into());
        }
        url.query_pairs_mut().clear().append_pair(
            if auth == DirectoryAuth::Anthropic { "after_id" } else { "after" },
            cursor,
        );
    }
    Err("模型目录超过 10 页，请缩小查询范围或稍后重试".into())
}

pub fn list_models(
    db: &Database,
    credentials: &dyn CredentialStore,
    connection: &Connection,
    force: bool,
    query: &str,
) -> Result<ModelDirectory, String> {
    list_models_guarded(db,credentials,connection,force,query,||false)
}

pub fn list_models_guarded<F:Fn()->bool>(
    db: &Database,
    credentials: &dyn CredentialStore,
    connection: &Connection,
    force: bool,
    query: &str,
    cancelled:F,
) -> Result<ModelDirectory, String> {
    if cancelled(){return Err("模型目录请求已取消".into());}
    let key = cache_key(connection);
    let previous = cached(db, &key)?;
    let fresh = previous
        .as_ref()
        .and_then(|item| item.fetched_at)
        .is_some_and(|time| now().saturating_sub(time) < 3600);
    let mut directory = if fresh && !force {
        previous.unwrap()
    } else {
        match fetch_guarded(connection, credentials, &cancelled) {
            Ok(models) => {
                let result = ModelDirectory {
                    status: if models.is_empty() {
                        "empty".into()
                    } else {
                        "ready".into()
                    },
                    models,
                    fetched_at: Some(now()),
                    error: None,
                    source: "provider_directory".into(),
                };
                if cancelled(){return Err("模型目录请求已取消，旧结果未缓存".into());}
                save_cache(db, &key, &result)?;
                result
            }
            Err(error) => match previous {
                Some(mut cached) => {
                    cached.status = "stale".into();
                    cached.error = Some(error);
                    cached.source = "cached_provider_directory".into();
                    cached
                }
                None => ModelDirectory {
                    models: Vec::new(),
                    status: "error".into(),
                    fetched_at: None,
                    error: Some(error),
                    source: "provider_directory".into(),
                },
            },
        }
    };
    if cancelled(){return Err("模型目录请求已取消，旧结果已丢弃".into());}
    let needle = query.trim().to_lowercase();
    if !needle.is_empty() {
        directory
            .models
            .retain(|model| model.to_lowercase().contains(&needle));
    }
    Ok(directory)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::thread;

    struct NoCredential;
    impl CredentialStore for NoCredential {
        fn put(&self, _: &str, _: &str) -> Result<(), String> {
            Err("unused".into())
        }
        fn get(&self, _: &str) -> Result<String, String> {
            Err("unused".into())
        }
        fn delete(&self, _: &str) -> Result<(), String> {
            Err("unused".into())
        }
    }

    #[test]
    fn connection_check_only_sends_paid_request_after_explicit_opt_in() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            for (index, expected) in [
                "GET /v1/models",
                "GET /v1/models",
                "POST /v1/responses",
                "GET /v1/models",
                "POST /v1/responses",
            ]
            .into_iter()
            .enumerate()
            {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                assert!(line.starts_with(expected), "{line}");
                loop {
                    line.clear();
                    reader.read_line(&mut line).unwrap();
                    if line == "\r\n" {
                        break;
                    }
                }
                let body = if index == 2 {
                    r#"{"output":[{"type":"message","content":[{"type":"output_text","text":"OK"}]}]}"#
                } else {
                    "{}"
                };
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                )
                .unwrap();
            }
        });
        let connection = Connection {
            provider_id: "fixture".into(),
            interface_format: "openai_responses".into(),
            base_url: format!("http://{address}/v1"),
            model: "tiny".into(),
            secret_ref: None,
            auth_env_var: None,
            model_records: Vec::new(),
        };
        let free = test_connection(CliId::Codex, &connection, &NoCredential, false);
        assert_eq!(free.format.state, "passed");
        assert_eq!(free.connectivity.state, "passed");
        assert_eq!(free.connectivity.http_status, Some(200));
        assert!(free.connectivity.latency_ms.is_some());
        assert_eq!(free.model_request.state, "skipped");
        assert_eq!(free.model_request.latency_ms, None);
        let paid = test_connection(CliId::Codex, &connection, &NoCredential, true);
        assert_eq!(paid.model_request.state, "passed");
        assert_eq!(paid.model_request.http_status, Some(200));
        assert!(paid.model_request.latency_ms.is_some());
        let empty = test_connection(CliId::Codex, &connection, &NoCredential, true);
        assert_eq!(empty.model_request.state, "failed");
        assert_eq!(empty.model_request.http_status, Some(200));
        assert!(empty.model_request.message.contains("有效输出"));
        server.join().unwrap();
        let mut incompatible = connection;
        incompatible.interface_format = "anthropic_messages".into();
        let rejected = test_connection(CliId::Codex, &incompatible, &NoCredential, true);
        assert_eq!(rejected.format.state, "failed");
        assert_eq!(rejected.connectivity.state, "skipped");
        assert_eq!(rejected.model_request.state, "skipped");
    }

    #[test]
    fn batch_check_bounds_concurrency_never_bills_and_supports_cancellation() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::Arc;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let active = Arc::new(AtomicUsize::new(0));
        let max_active = Arc::new(AtomicUsize::new(0));
        let saw_post = Arc::new(AtomicBool::new(false));
        let active_server = Arc::clone(&active);
        let max_active_server = Arc::clone(&max_active);
        let saw_post_server = Arc::clone(&saw_post);

        let server = thread::spawn(move || {
            let mut handlers = Vec::new();
            for index in 0..6 {
                let (mut stream, _) = listener.accept().unwrap();
                let active = Arc::clone(&active_server);
                let max_active = Arc::clone(&max_active_server);
                let saw_post = Arc::clone(&saw_post_server);
                handlers.push(thread::spawn(move || {
                    let current = active.fetch_add(1, Ordering::SeqCst) + 1;
                    max_active.fetch_max(current, Ordering::SeqCst);
                    let mut reader = BufReader::new(stream.try_clone().unwrap());
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line.starts_with("POST ") {
                        saw_post.store(true, Ordering::SeqCst);
                    }
                    loop {
                        line.clear();
                        reader.read_line(&mut line).unwrap();
                        if line == "\r\n" {
                            break;
                        }
                    }
                    thread::sleep(Duration::from_millis(45));
                    let (status, body) = if index == 2 {
                        ("401 Unauthorized", "{}")
                    } else {
                        ("200 OK", r#"{"data":[]}"#)
                    };
                    write!(
                        stream,
                        "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .unwrap();
                    active.fetch_sub(1, Ordering::SeqCst);
                }));
            }
            for handle in handlers {
                handle.join().unwrap();
            }
        });

        let registry = Registry::builtins();
        let items: Vec<BatchConnectionCheckItem> = (0..6)
            .map(|index| BatchConnectionCheckItem {
                id: format!("profile-{index}"),
                tool_id: "codex".into(),
                connection: Connection {
                    provider_id: "fixture".into(),
                    interface_format: "openai_responses".into(),
                    base_url: format!("http://{address}/v1"),
                    model: "tiny".into(),
                    secret_ref: None,
                    auth_env_var: None,
                    model_records: Vec::new(),
                },
            })
            .collect();

        let results =
            batch_check_registered_connections(&registry, &items, &NoCredential, || false);
        server.join().unwrap();

        assert_eq!(results.len(), 6);
        assert!(!saw_post.load(Ordering::SeqCst));
        assert!(
            max_active.load(Ordering::SeqCst) <= BATCH_CHECK_MAX_CONCURRENCY,
            "observed max concurrency {}",
            max_active.load(Ordering::SeqCst)
        );
        for (index, item) in results.iter().enumerate() {
            assert_eq!(item.id, format!("profile-{index}"));
            assert_eq!(item.check.model_request.state, "skipped");
            assert!(!item.cancelled);
            assert!(item.check.connectivity.latency_ms.is_some());
            assert!(item.check.connectivity.http_status.is_some());
        }

        // Verify cancellation immediately skips all pending checks without sending HTTP requests.
        let cancelled =
            batch_check_registered_connections(&registry, &items, &NoCredential, || true);
        assert_eq!(cancelled.len(), 6);
        assert!(cancelled
            .iter()
            .all(|item| item.cancelled && item.check.connectivity.state == "skipped"));
    }

    #[test]
    fn cancellation_drops_pending_gets_but_retains_already_finished_results() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::{mpsc, Arc};

        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = server.local_addr().unwrap();
        let cancelled = Arc::new(AtomicBool::new(false));
        let stop = Arc::clone(&cancelled);
        let (done, wait) = mpsc::channel();
        let listener = thread::spawn(move || {
            let mut open = Vec::new();
            for n in 0..=BATCH_CHECK_MAX_CONCURRENCY {
                let (mut socket, _) = server.accept().unwrap();
                socket.set_read_timeout(Some(Duration::from_secs(4))).unwrap();
                let mut request = String::new();
                BufReader::new(&socket).read_line(&mut request).unwrap();
                assert!(request.starts_with("GET "));
                if n == 0 {
                    socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                } else {
                    open.push(socket);
                }
            }
            // The fourth GET proves the first one settled and released a slot.
            // Leave every other connection open until the batch itself returns.
            stop.store(true, Ordering::Release);
            wait.recv_timeout(Duration::from_secs(3)).expect("cancellation waited on slow responses");
        });
        let items: Vec<_> = (0..8).map(|n| BatchConnectionCheckItem {
            id: format!("test-{n}"),
            tool_id: "codex".into(),
            connection: Connection {
                provider_id: "fixture".into(), interface_format: "openai_responses".into(),
                base_url: format!("http://{address}/v1"), model: "tiny".into(),
                secret_ref: None, auth_env_var: None, model_records: Vec::new(),
            },
        }).collect();
        let results = batch_check_registered_connections(&Registry::builtins(), &items, &NoCredential, || {
            cancelled.load(Ordering::Acquire)
        });
        done.send(()).unwrap();
        listener.join().unwrap();
        assert_eq!(results.iter().filter(|r| r.cancelled).count(), 7);
        assert_eq!(results.iter().filter(|r| r.check.connectivity.state == "passed").count(), 1);
        for (result, item) in results.iter().zip(&items) {
            assert_eq!(result.id, item.id);
            assert_eq!(result.check.model_request.state, "skipped");
        }
    }
}
