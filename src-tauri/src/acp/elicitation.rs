//! Structured questions an agent asks through `elicitation/create`.
//!
//! Two modes are served: `form` (a flat object schema answered once with
//! accept/decline/cancel) and `url` (the user is asked to open an external page
//! and the agent reports `elicitation/complete` afterwards).
//!
//! A form is a timeline item plus a pending request id; it is answered at most
//! once with accept (and the content), decline or cancel. A stop, the end of the
//! turn that asked, or the end of the session withdraws it and the agent
//! receives a cancel; an answer that arrives after that is refused.
//!
//! The submitted content is checked against the requested schema here as well
//! as in the view: a field the form did not ask for, a value of the wrong type
//! or outside the declared choices never reaches the agent. The content itself
//! is not retained.
//!
//! A url request is registered by connection and `elicitationId` as well as by
//! its JSON-RPC id. The address is validated before anything opens: only HTTPS,
//! or plain HTTP for a loopback host, with no embedded credentials and no
//! redirect to an address this policy would refuse. The timeline keeps the
//! address without its query or fragment, so a callback token in it never
//! reaches a transcript, an export or a log. Opening and completion are
//! separate states: an accepted page that failed to open is not "waiting for
//! the agent", and a repeated or late completion only ever updates its own
//! `elicitationId`.

use serde_json::{json, Map, Value};

use super::timeline::{cap, AcpElicitation, AcpTimelineItem};
use super::{guard, AcpUpdate, Scope, Session};


/// The largest schema a form may carry, serialized.
const MAX_SCHEMA_BYTES: usize = 64 * 1024;
/// The largest number of fields one form may ask for.
const MAX_FIELDS: usize = 64;
/// The largest answer, serialized.
const MAX_CONTENT_BYTES: usize = 64 * 1024;
const MAX_MESSAGE_CHARS: usize = 4_000;

/// An open form: the protocol id to answer and the item that shows it.
pub(crate) struct PendingElicitation {
    pub id: Value,
    pub request_id: String,
    pub item_id: String,
    pub turn_id: String,
    pub subagent: Option<String>,
    pub schema: Value,
}

/// An open url request: the protocol id to answer, the connection's
/// `elicitationId` a later completion names, and the address to open.
pub(crate) struct PendingUrl {
    pub id: Value,
    pub request_id: String,
    pub item_id: String,
    pub elicitation_id: String,
    pub turn_id: String,
    pub subagent: Option<String>,
    /// Validated and kept in memory only: never published, logged or stored.
    pub url: String,
}

/// An accepted page the browser refused to open. It stays reopenable until it
/// really opens, is completed, or the user answers the request again; the
/// address (with its query) lives here only, never in the timeline.
#[derive(Clone)]
pub(crate) struct Reopenable {
    pub item_id: String,
    pub elicitation_id: String,
    pub url: String,
}

/// The most a requested address may hold, and the most an elicitation id may.
const MAX_URL_CHARS: usize = 4_096;
const MAX_ELICITATION_ID_CHARS: usize = 200;

/// A validated external address: what opens, what the timeline shows and which
/// site it belongs to.
struct SafeUrl {
    full: String,
    display: String,
    site: String,
}

fn loopback_host(host: &str) -> bool {
    let host = host.trim_start_matches('[').trim_end_matches(']');
    if host.eq_ignore_ascii_case("localhost") || host == "::1" {
        return true;
    }
    host.parse::<std::net::Ipv4Addr>().is_ok_and(|address| address.is_loopback())
}

/// Query parameters an external page may be told to return to. A redirect to
/// something this policy would itself refuse is a refusal, not a later surprise.
const REDIRECT_PARAMS: [&str; 6] = ["redirect", "redirect_uri", "redirectUrl", "return", "returnUrl", "callback"];

fn safe_url(raw: &str) -> Result<SafeUrl, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("链接提问缺少地址".into());
    }
    if raw.chars().count() > MAX_URL_CHARS || raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("链接提问的地址格式无效".into());
    }
    let url = url::Url::parse(raw).map_err(|_| "链接提问的地址格式无效".to_string())?;
    let host = url.host_str().ok_or("链接提问的地址缺少主机")?.to_owned();
    let scheme_ok = match url.scheme() {
        "https" => true,
        // Plain HTTP only reaches a host on this machine.
        "http" => loopback_host(&host),
        _ => false,
    };
    if !scheme_ok {
        return Err("只允许打开 HTTPS 链接（本机地址可用 HTTP）".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("链接提问的地址内嵌了凭据，已拒绝".into());
    }
    for (key, value) in url.query_pairs() {
        let redirects = REDIRECT_PARAMS.iter().any(|name| name.eq_ignore_ascii_case(&key));
        let unsafe_target = value.parse::<url::Url>().is_ok_and(|target| {
            !matches!(target.scheme(), "https") && !(target.scheme() == "http" && target.host_str().is_some_and(loopback_host))
        });
        if redirects && unsafe_target {
            return Err("链接提问的地址会重定向到不安全的位置，已拒绝".into());
        }
    }
    let mut display = format!("{}://{}", url.scheme(), host);
    if let Some(port) = url.port() {
        display.push(':');
        display.push_str(&port.to_string());
    }
    display.push_str(url.path());
    Ok(SafeUrl { full: url.to_string(), display: cap(&display, 500).0, site: cap(&host, 200).0 })
}

/// Open one address in the desktop browser. Failure is reported to the caller,
/// which keeps it apart from "the page is open and the agent has not finished".
fn open_in_browser(url: &str) -> Result<(), String> {
    #[cfg(test)]
    {
        // The test process has no desktop; a test states whether an opening
        // would have succeeded instead of starting a real browser.
        if let Some(outcome) = *guard(&TEST_OPENER) {
            return if outcome { Ok(()) } else { Err("测试中按设置拒绝打开浏览器".into()) };
        }
    }
    match super::APP.get() {
        Some(app) => crate::external::open(app, url),
        None => Err("当前环境没有可用的桌面浏览器".into()),
    }
}

/// Test-only: None keeps the real browser path; Some(true) pretends the page
/// opened, Some(false) pretends the browser refused it.
#[cfg(test)]
static TEST_OPENER: std::sync::Mutex<Option<bool>> = std::sync::Mutex::new(None);

#[cfg(test)]
pub(crate) fn set_test_opener(outcome: Option<bool>) {
    *guard(&TEST_OPENER) = outcome;
}


/// How the user answered a form.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Action {
    Accept,
    Decline,
    Cancel,
}

impl Action {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "accept" => Some(Self::Accept),
            "decline" => Some(Self::Decline),
            "cancel" => Some(Self::Cancel),
            _ => None,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Accept => "accept",
            Self::Decline => "decline",
            Self::Cancel => "cancel",
        }
    }

    fn decision(self) -> &'static str {
        match self {
            Self::Accept => "accepted",
            Self::Decline => "declined",
            Self::Cancel => "cancelled",
        }
    }
}

fn property_kind(property: &Value) -> &str {
    if let Some(kind) = property.get("type").and_then(Value::as_str) {
        return kind;
    }
    if property.get("enum").is_some() || property.get("oneOf").is_some() || property.get("anyOf").is_some() {
        return "string";
    }
    ""
}

/// A requested schema this client can render: a flat object whose properties
/// are strings, numbers, integers, booleans or arrays of enumerated strings.
fn check_schema(schema: &Value) -> Result<(), String> {
    if schema.to_string().len() > MAX_SCHEMA_BYTES {
        return Err("表单定义过大".into());
    }
    let object = schema.as_object().ok_or("表单定义必须是对象")?;
    if let Some(kind) = object.get("type") {
        if kind.as_str() != Some("object") {
            return Err("表单定义的顶层类型必须是 object".into());
        }
    }
    let properties = object
        .get("properties")
        .and_then(Value::as_object)
        .ok_or("表单定义缺少 properties")?;
    if properties.len() > MAX_FIELDS {
        return Err("表单字段过多".into());
    }
    for (name, property) in properties {
        let kind = property_kind(property);
        if !matches!(kind, "string" | "number" | "integer" | "boolean" | "array") {
            return Err(format!("表单字段 {name} 的类型不受支持"));
        }
    }
    if let Some(required) = object.get("required") {
        let names = required.as_array().ok_or("表单定义的 required 必须是数组")?;
        for name in names {
            let name = name.as_str().ok_or("表单定义的 required 只能列出字段名")?;
            if !properties.contains_key(name) {
                return Err(format!("必填字段 {name} 不在表单定义中"));
            }
        }
    }
    Ok(())
}

/// The string choices a property declares: `enum`, or `oneOf`/`anyOf` items
/// with a `const` (titled choices). Returns `None` when the property is free
/// text or explicitly allows custom "Other" free-text input.
fn choices(property: &Value) -> Option<Vec<&str>> {
    if property.get("allowOther").and_then(Value::as_bool) == Some(true)
        || property.get("x-allow-other").and_then(Value::as_bool) == Some(true)
    {
        return None;
    }
    if let Some(values) = property.get("enum").and_then(Value::as_array) {
        return Some(values.iter().filter_map(Value::as_str).collect());
    }
    for key in ["oneOf", "anyOf"] {
        if let Some(options) = property.get(key).and_then(Value::as_array) {
            // A `oneOf`/`anyOf` containing a free-text `{ "type": "string" }`
            // branch (without `const`) permits custom "Other" text.
            let allows_free_text = options.iter().any(|option| {
                option.get("const").is_none()
                    && option.get("enum").is_none()
                    && option.get("type").and_then(Value::as_str) == Some("string")
            });
            if allows_free_text {
                return None;
            }
            return Some(options.iter().filter_map(|option| option.get("const").and_then(Value::as_str)).collect());
        }
    }
    None
}

fn bound(property: &Value, key: &str) -> Option<f64> {
    property.get(key).and_then(Value::as_f64)
}

/// Check one submitted value against its property.
fn check_value(name: &str, property: &Value, value: &Value) -> Result<(), String> {
    let kind = property_kind(property);
    match kind {
        "string" => {
            let text = value.as_str().ok_or_else(|| format!("字段 {name} 需要文本"))?;
            let length = text.chars().count() as f64;
            if bound(property, "minLength").is_some_and(|min| length < min) {
                return Err(format!("字段 {name} 太短"));
            }
            if bound(property, "maxLength").is_some_and(|max| length > max) {
                return Err(format!("字段 {name} 太长"));
            }
            if let Some(allowed) = choices(property) {
                if !allowed.contains(&text) {
                    return Err(format!("字段 {name} 的取值不在可选项中"));
                }
            }
            Ok(())
        }
        "number" | "integer" => {
            let number = value.as_f64().ok_or_else(|| format!("字段 {name} 需要数字"))?;
            if kind == "integer" && (number.fract() != 0.0 || !number.is_finite()) {
                return Err(format!("字段 {name} 需要整数"));
            }
            if bound(property, "minimum").is_some_and(|min| number < min) {
                return Err(format!("字段 {name} 小于允许的最小值"));
            }
            if bound(property, "maximum").is_some_and(|max| number > max) {
                return Err(format!("字段 {name} 大于允许的最大值"));
            }
            Ok(())
        }
        "boolean" => value.as_bool().map(|_| ()).ok_or_else(|| format!("字段 {name} 需要是或否")),
        "array" => {
            let items = value.as_array().ok_or_else(|| format!("字段 {name} 需要多选列表"))?;
            let allowed = property.get("items").and_then(choices);
            for item in items {
                let text = item.as_str().ok_or_else(|| format!("字段 {name} 只能包含文本选项"))?;
                if let Some(allowed) = &allowed {
                    if !allowed.contains(&text) {
                        return Err(format!("字段 {name} 包含不在可选项中的取值"));
                    }
                }
            }
            let count = items.len() as f64;
            if bound(property, "minItems").is_some_and(|min| count < min) {
                return Err(format!("字段 {name} 选择的项太少"));
            }
            if bound(property, "maxItems").is_some_and(|max| count > max) {
                return Err(format!("字段 {name} 选择的项太多"));
            }
            Ok(())
        }
        _ => Err(format!("字段 {name} 的类型不受支持")),
    }
}

/// Check an accepted answer against the form it answers.
pub(crate) fn check_content(schema: &Value, content: Option<&Value>) -> Result<Map<String, Value>, String> {
    let empty = Map::new();
    let content = match content {
        None | Some(Value::Null) => &empty,
        Some(Value::Object(object)) => object,
        Some(_) => return Err("表单内容必须是对象".into()),
    };
    if Value::Object(content.clone()).to_string().len() > MAX_CONTENT_BYTES {
        return Err("表单内容过大".into());
    }
    let properties = schema.get("properties").and_then(Value::as_object).cloned().unwrap_or_default();
    for (name, value) in content {
        let property = properties.get(name).ok_or_else(|| format!("表单没有字段 {name}"))?;
        check_value(name, property, value)?;
    }
    for name in schema.get("required").and_then(Value::as_array).into_iter().flatten() {
        if let Some(name) = name.as_str() {
            if !content.contains_key(name) {
                return Err(format!("缺少必填字段 {name}"));
            }
        }
    }
    Ok(content.clone())
}

impl Session {
    pub(super) fn elicitation_pending_ids(&self) -> Vec<String> {
        guard(&self.elicitations).iter().map(|pending| pending.request_id.clone()).collect()
    }

    fn form_entry(&self, id: &str) -> Option<AcpElicitation> {
        match guard(&self.timeline).get(id) {
            Some(AcpTimelineItem::Elicitation(entry)) => Some(entry.clone()),
            _ => None,
        }
    }

    fn record_form(&self, entry: AcpElicitation) {
        let _order = self.order();
        let item = AcpTimelineItem::Elicitation(entry);
        guard(&self.timeline).upsert(item.clone());
        self.emit_update(AcpUpdate::Item { item });
    }

    /// Close a form in the timeline with its final decision.
    pub(super) fn settle_form(&self, item_id: &str, decision: &'static str) {
        let _order = self.order();
        if let Some(mut entry) = self.form_entry(item_id) {
            entry.decision = decision;
            entry.request_id = None;
            self.record_form(entry);
        }
    }

    /// `elicitation/create`: open a form card, or refuse a request this client
    /// cannot honour (another session, a mode it did not advertise, a schema
    /// it cannot render) with "invalid params".
    pub(super) fn open_elicitation(&self, id: Value, params: Value) {
        let subagent = match self.scope_of(&params) {
            Scope::Root => None,
            Scope::Child(child) => Some(child),
            Scope::Foreign => {
                self.answer_error(&id, -32602, "该请求不属于本会话");
                self.diagnostic("收到其他会话的结构化提问，已拒绝");
                return;
            }
        };
        // ACP v1 requires `mode: "form"` explicitly. On v2 (and MCP-bridged
        // servers such as codex-acp), an omitted `mode` carrying a valid
        // `requestedSchema` object is tolerated as form mode.
        let mode = params.get("mode").and_then(Value::as_str);
        let form_ok = mode == Some("form")
            || (mode.is_none()
                && self.version() == super::WireVersion::V2
                && params.get("requestedSchema").is_some_and(Value::is_object));
        if !form_ok {
            self.answer_error(&id, -32602, "客户端只支持表单形式的结构化提问");
            self.diagnostic("agent 请求了未声明的结构化提问形式，已拒绝");
            return;
        }
        let Some(message) = params.get("message").and_then(Value::as_str) else {
            self.answer_error(&id, -32602, "缺少参数 message");
            return;
        };
        // A form that arrives while history is replaying is history: it was
        // answerable when it happened, never now.
        if self.is_replaying() {
            self.answer_result(&id, json!({ "action": "cancel" }));
            self.diagnostic("回放中的结构化提问不可再答，已取消");
            return;
        }
        let schema = params.get("requestedSchema").cloned().unwrap_or(Value::Null);
        if let Err(reason) = check_schema(&schema) {
            self.answer_error(&id, -32602, &reason);
            self.diagnostic(&format!("结构化提问无法显示：{reason}"));
            return;
        }
        let tool_call_id = params
            .get("toolCallId")
            .and_then(Value::as_str)
            .map(|value| cap(value, 500).0);
        let item_id = guard(&self.timeline).auto_id("elicitation");
        let request_id = format!("{item_id}-request");
        // Register under the turn lock, like the other cards: a stop or a turn
        // end either finds this form and withdraws it, or ran first and the
        // form is cancelled at once.
        let turn_id = {
            let turn = guard(&self.turn);
            let turn_id = turn.as_ref().map(|turn| turn.id.clone()).unwrap_or_default();
            let cancelled = turn.as_ref().is_some_and(|turn| turn.cancel_requested);
            if cancelled || guard(&self.writer).is_none() {
                drop(turn);
                self.answer_result(&id, json!({ "action": "cancel" }));
                self.notice("warning", "elicitation_cancelled", "本轮已停止，新的提问已取消");
                return;
            }
            guard(&self.elicitations).push(PendingElicitation {
                id,
                request_id: request_id.clone(),
                item_id: item_id.clone(),
                turn_id: turn_id.clone(),
                subagent: subagent.clone(),
                schema: schema.clone(),
            });
            turn_id
        };
        self.record_form(AcpElicitation {
            id: item_id,
            mode: "form",
            message: cap(message, MAX_MESSAGE_CHARS).0,
            requested_schema: schema,
            tool_call_id,
            elicitation_id: None,
            url: None,
            site: None,
            detail: None,
            decision: "pending",
            request_id: Some(request_id),
            turn_id,
            subagent,
        });
        self.emit_pending();
        self.settle_status();
    }

    /// `elicitation/create` in url mode: show where the page leads and why
    /// before anything opens. A request this client cannot honour (another
    /// session, a mode it did not advertise, an address it refuses) is answered
    /// with "invalid params" and never becomes a card.
    pub(super) fn open_url_elicitation(&self, id: Value, params: Value) {
        let subagent = match self.scope_of(&params) {
            Scope::Root => None,
            Scope::Child(child) => Some(child),
            Scope::Foreign => {
                self.answer_error(&id, -32602, "该请求不属于本会话");
                self.diagnostic("收到其他会话的链接提问，已拒绝");
                return;
            }
        };
        let Some(elicitation_id) = params
            .get("elicitationId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|value| cap(value, MAX_ELICITATION_ID_CHARS).0)
        else {
            self.answer_error(&id, -32602, "缺少参数 elicitationId");
            return;
        };
        let Some(raw_url) = params.get("url").and_then(Value::as_str) else {
            self.answer_error(&id, -32602, "缺少参数 url");
            return;
        };
        let safe = match safe_url(raw_url) {
            Ok(safe) => safe,
            Err(reason) => {
                self.answer_error(&id, -32602, &reason);
                self.diagnostic(&format!("链接提问的地址被拒绝：{reason}"));
                return;
            }
        };
        // A form or url request that arrives while history is replaying belongs
        // to that history: it was answerable when it happened, never now.
        if self.is_replaying() {
            self.answer_result(&id, json!({ "action": "cancel" }));
            self.diagnostic("回放中的链接提问不可再答，已取消");
            return;
        }
        if guard(&self.url_elicitations).iter().any(|pending| pending.elicitation_id == elicitation_id)
            || guard(&self.elicitations).iter().any(|form| form.item_id == elicitation_id)
        {
            self.answer_error(&id, -32602, "该 elicitationId 正在等待处理");
            self.diagnostic("收到重复的 elicitationId，已拒绝");
            return;
        }
        let message = params
            .get("message")
            .and_then(Value::as_str)
            .map(|text| cap(text, MAX_MESSAGE_CHARS).0)
            .unwrap_or_default();
        let item_id = guard(&self.timeline).auto_id("url");
        let request_id = format!("{item_id}-request");
        let turn_id = {
            let turn = guard(&self.turn);
            let turn_id = turn.as_ref().map(|turn| turn.id.clone()).unwrap_or_default();
            let cancelled = turn.as_ref().is_some_and(|turn| turn.cancel_requested);
            if cancelled || guard(&self.writer).is_none() || (turn_id.is_empty() && subagent.is_none()) {
                drop(turn);
                self.answer_result(&id, json!({ "action": "cancel" }));
                self.notice("warning", "elicitation_cancelled", "该链接提问不对应进行中的轮次，已取消");
                return;
            }
            guard(&self.url_elicitations).push(PendingUrl {
                id,
                request_id: request_id.clone(),
                item_id: item_id.clone(),
                elicitation_id: elicitation_id.clone(),
                turn_id: turn_id.clone(),
                subagent: subagent.clone(),
                url: safe.full,
            });
            turn_id
        };
        self.record_form(AcpElicitation {
            id: item_id,
            mode: "url",
            message,
            requested_schema: Value::Null,
            tool_call_id: None,
            elicitation_id: Some(elicitation_id.clone()),
            url: Some(safe.display),
            site: Some(safe.site),
            detail: None,
            decision: "pending",
            request_id: Some(request_id),
            turn_id,
            subagent,
        });
        // A reused id belongs to this request now: an earlier page that failed to
        // open must not be reopened through it.
        self.forget_reopen(&elicitation_id);
        self.emit_pending();
        self.settle_status();
    }

    /// Answer one url request: accept (open the page), decline or cancel. The
    /// agent always receives exactly one answer. A page the browser refused stays
    /// reopenable — that state is kept apart from "open, waiting for the agent".
    pub(super) fn respond_url_elicitation(&self, request_id: &str, action: &str) -> Result<(), String> {
        let action = Action::parse(action).ok_or("未知的链接提问答复")?;
        let pending = {
            let mut urls = guard(&self.url_elicitations);
            let index = urls
                .iter()
                .position(|item| item.request_id == request_id || item.item_id == request_id)
                .ok_or("该链接提问已失效或已回答")?;
            urls.remove(index)
        };
        let opened = match action {
            Action::Accept => Some(open_in_browser(&pending.url)),
            _ => None,
        };
        let answer = match action {
            Action::Accept => json!({ "action": "accept" }),
            Action::Decline => json!({ "action": "decline" }),
            Action::Cancel => json!({ "action": "cancel" }),
        };
        let (decision, detail) = match opened {
            Some(Ok(())) => ("accepted", None),
            Some(Err(reason)) => ("open_failed", Some(cap(&reason, 300).0)),
            None => (action.decision(), None),
        };
        // Only a page that failed to open stays reopenable; every other answer
        // ends the request for good.
        self.forget_reopen(&pending.elicitation_id);
        if decision == "open_failed" {
            self.remember_reopen(Reopenable {
                item_id: pending.item_id.clone(),
                elicitation_id: pending.elicitation_id.clone(),
                url: pending.url.clone(),
            });
        }
        // The entry is settled before the agent hears the answer: an agent may send
        // `elicitation/complete` the moment it reads it, and that callback must find
        // an `accepted` (or `open_failed`) entry to finish instead of a still-pending
        // one it would ignore as a repeat.
        self.settle_url(&pending.item_id, decision, detail.clone());
        let written = self.write_value(&json!({ "jsonrpc": "2.0", "id": pending.id, "result": answer }));
        if let Some(reason) = detail {
            self.notice("warning", "url_open_failed", format!("浏览器没有打开该链接：{reason}"));
        }
        self.emit_pending();
        self.settle_status();
        written
    }

    /// Try to open a page the browser refused. Only the same `elicitationId`
    /// whose request is still waiting for that second attempt can be reopened:
    /// once it opened, was declined, cancelled or completed, there is nothing to
    /// reopen, and a new request that reuses the id starts on its own record.
    pub(super) fn open_elicitation_url(&self, elicitation_id: &str) -> Result<(), String> {
        let record = {
            let reopen = guard(&self.url_reopen);
            reopen.iter().position(|item| item.elicitation_id == elicitation_id).map(|index| reopen[index].clone())
        };
        let Some(record) = record else {
            return Err("该链接提问没有可以重新打开的页面".into());
        };
        // The item must still be the failed-open one: a later answer on the same
        // item settles it, and the record is dropped with it.
        let still_failed = match self.form_entry(&record.item_id) {
            Some(entry) => entry.decision == "open_failed" && entry.elicitation_id.as_deref() == Some(elicitation_id),
            None => false,
        };
        if !still_failed {
            self.forget_reopen(elicitation_id);
            return Err("该链接提问已结束，不能重新打开".into());
        }
        open_in_browser(&record.url)?;
        self.forget_reopen(elicitation_id);
        self.settle_url(&record.item_id, "accepted", None);
        self.emit_pending();
        self.settle_status();
        Ok(())
    }

    /// Keep one reopenable record per elicitation id; a newer record replaces the
    /// older one so a late press never opens an address that request no longer
    /// owns.
    fn remember_reopen(&self, record: Reopenable) {
        let mut reopen = guard(&self.url_reopen);
        reopen.retain(|item| item.elicitation_id != record.elicitation_id);
        reopen.push(record);
    }

    fn forget_reopen(&self, elicitation_id: &str) {
        guard(&self.url_reopen).retain(|item| item.elicitation_id != elicitation_id);
    }

    fn forget_reopen_item(&self, item_id: &str) {
        guard(&self.url_reopen).retain(|item| item.item_id != item_id);
    }

    /// `elicitation/complete`: only the entry of this connection with this
    /// `elicitationId` changes. A repeat is a no-op, an unknown or late id is
    /// diagnosed and never touches another request or session.
    pub(super) fn complete_url_elicitation(&self, params: &Value) {
        let Some(elicitation_id) = params.get("elicitationId").and_then(Value::as_str) else {
            self.diagnostic("完成回调缺少 elicitationId，已忽略");
            return;
        };
        if !matches!(self.scope_of(params), Scope::Root | Scope::Child(_)) {
            self.diagnostic("收到其他会话的链接完成回调，已忽略");
            return;
        }
        // A completion that arrives before the user answered settles nothing:
        // the request is withdrawn and the agent is told it was not accepted.
        let early = {
            let mut urls = guard(&self.url_elicitations);
            urls.iter().position(|item| item.elicitation_id == elicitation_id).map(|index| urls.remove(index))
        };
        if let Some(pending) = early {
            let _ = self.write_value(&json!({ "jsonrpc": "2.0", "id": pending.id, "result": { "action": "cancel" } }));
            self.forget_reopen(&pending.elicitation_id);
            self.settle_url(&pending.item_id, "withdrawn", Some("完成回调早于用户答复".into()));
            self.notice("warning", "url_completed_before_answer", "该链接提问在答复前已被标记完成，已取消");
            self.emit_pending();
            self.settle_status();
            return;
        }
        // The newest entry that is still waiting for completion is the one this
        // callback names: an id reused after an earlier request completed must
        // not leave the new one waiting.
        match self.unfinished_url_entry(elicitation_id) {
            Some(item_id) => {
                self.forget_reopen(elicitation_id);
                self.settle_url(&item_id, "completed", None);
            }
            None if self.url_entry(elicitation_id).is_some() => {
                // Idempotent: the same completion twice changes nothing.
                self.diagnostic("收到重复的链接完成回调，已忽略");
            }
            None => self.diagnostic("收到未知 elicitationId 的链接完成回调，已忽略"),
        }
    }

    /// The newest url entry of this elicitation id that has not finished yet
    /// (`accepted` or `open_failed`).
    fn unfinished_url_entry(&self, elicitation_id: &str) -> Option<String> {
        guard(&self.timeline)
            .items()
            .iter()
            .rev()
            .find_map(|item| match item {
                AcpTimelineItem::Elicitation(entry)
                    if entry.mode == "url"
                        && entry.elicitation_id.as_deref() == Some(elicitation_id)
                        && matches!(entry.decision, "accepted" | "open_failed") =>
                {
                    Some(entry.id.clone())
                }
                _ => None,
            })
    }

    fn url_entry(&self, elicitation_id: &str) -> Option<(String, AcpElicitation)> {
        guard(&self.timeline).items().iter().rev().find_map(|item| match item {
            AcpTimelineItem::Elicitation(entry) if entry.mode == "url" && entry.elicitation_id.as_deref() == Some(elicitation_id) => {
                Some((entry.id.clone(), entry.clone()))
            }
            _ => None,
        })
    }

    fn settle_url(&self, item_id: &str, decision: &'static str, detail: Option<String>) {
        // Anything but a failed opening ends the request for good: a page that
        // was opened, declined, cancelled or completed cannot be reopened.
        if decision != "open_failed" {
            self.forget_reopen_item(item_id);
        }
        let _order = self.order();
        if let Some(mut entry) = self.form_entry(item_id) {
            entry.decision = decision;
            entry.detail = detail;
            entry.request_id = None;
            self.record_form(entry);
        }
    }

    pub(super) fn url_pending_ids(&self) -> Vec<String> {
        guard(&self.url_elicitations).iter().map(|pending| pending.request_id.clone()).collect()
    }

    /// Withdraw every url request that matches `filter`: the agent receives a
    /// cancel and the card closes as withdrawn. Returns whether anything was
    /// withdrawn; the caller publishes the pending set.
    pub(super) fn withdraw_urls(&self, filter: impl Fn(&PendingUrl) -> bool) -> bool {
        let dropped: Vec<PendingUrl> = {
            let mut urls = guard(&self.url_elicitations);
            let (dropped, kept) = std::mem::take(&mut *urls).into_iter().partition(|item| filter(item));
            *urls = kept;
            dropped
        };
        let withdrew = !dropped.is_empty();
        for pending in dropped {
            let _ = self.write_value(&json!({ "jsonrpc": "2.0", "id": pending.id, "result": { "action": "cancel" } }));
            self.forget_reopen_item(&pending.item_id);
            self.settle_url(&pending.item_id, "withdrawn", None);
        }
        withdrew
    }

    /// The first pending url request whose JSON-RPC id is `request_id`; used by
    /// the agent's own `$/cancel_request`.
    pub(super) fn cancel_url_request(&self, rpc_id: &Value) -> bool {
        let pending = {
            let mut urls = guard(&self.url_elicitations);
            urls.iter().position(|item| super::same_request_id(&item.id, rpc_id)).map(|index| urls.remove(index))
        };
        let Some(pending) = pending else { return false };
        let _ = self.write_value(&json!({ "jsonrpc": "2.0", "id": pending.id, "result": { "action": "cancel" } }));
        self.forget_reopen_item(&pending.item_id);
        self.settle_url(&pending.item_id, "withdrawn", Some("agent 撤回了该请求".into()));
        true
    }

    /// Answer one form. An accepted answer must fit the schema; a refused one
    /// keeps the form open. The form is consumed, so a second answer — or one
    /// after the form was withdrawn — is refused.
    pub(super) fn respond_elicitation(&self, request_id: &str, action: &str, content: Option<&Value>) -> Result<(), String> {
        let action = Action::parse(action).ok_or("未知的表单答复")?;
        let (pending, content) = {
            let mut forms = guard(&self.elicitations);
            let index = forms
                .iter()
                .position(|form| form.request_id == request_id || form.item_id == request_id)
                .ok_or("该提问已失效或已回答")?;
            let content = match action {
                Action::Accept => Some(check_content(&forms[index].schema, content)?),
                _ => None,
            };
            (forms.remove(index), content)
        };
        let mut answer = json!({ "action": action.as_str() });
        if let Some(content) = content {
            answer["content"] = Value::Object(content);
        }
        let written = self.write_value(&json!({ "jsonrpc": "2.0", "id": pending.id, "result": answer }));
        self.settle_form(&pending.item_id, action.decision());
        self.emit_pending();
        self.settle_status();
        written
    }

    /// Withdraw every form that matches `filter`: the agent receives a cancel
    /// and the card closes as withdrawn. Returns whether anything was
    /// withdrawn; the caller publishes the pending set.
    pub(super) fn withdraw_elicitations(&self, filter: impl Fn(&PendingElicitation) -> bool) -> bool {
        let dropped: Vec<PendingElicitation> = {
            let mut forms = guard(&self.elicitations);
            let (dropped, kept) = std::mem::take(&mut *forms).into_iter().partition(|form| filter(form));
            *forms = kept;
            dropped
        };
        let withdrew = !dropped.is_empty();
        for pending in dropped {
            let _ = self.write_value(&json!({ "jsonrpc": "2.0", "id": pending.id, "result": { "action": "cancel" } }));
            self.settle_form(&pending.item_id, "withdrawn");
        }
        withdrew
    }
}
