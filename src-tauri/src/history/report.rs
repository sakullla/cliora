//! Usage dashboard aggregation. Every usage record is normalized into four disjoint
//! buckets (fresh input, cache read, cache write, output) so totals can be added
//! across CLIs whose logs disagree about whether input already includes cache.

use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};

use chrono::{Datelike, Duration, Local, LocalResult, NaiveDate, NaiveDateTime, TimeZone, Timelike};
use rusqlite::types::Value as SqlValue;
use rusqlite::Connection;
use serde::Serialize;

use super::{models_dev, now_ms, prices, published_rate, scans, HistoryFilter, HistoryPrice, ScanStatus};
use crate::database::Database;

/// Requests above this prompt size are billed at long-context public rates.
const LONG_CONTEXT_PROMPT: u64 = 272_000;
const TOP_SESSIONS: usize = 10;
const MAX_GROUPS: usize = 24;

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageTotals {
    /// Sum of USD amounts recorded by the CLI, independent of the report currency.
    pub native_cost_usd: Option<f64>,
    pub native_usage: Vec<NativeUsageTotal>,
    /// Records with no reported token buckets (native credits are not tokens).
    pub unknown_token_records: u64,
    /// Known native model calls after de-duplication. Unknown aggregates add no calls.
    pub requests: u64,
    pub usage_records: u64,
    pub unknown_request_records: u64,
    pub sessions: u64,
    /// Prompt tokens that were neither read from nor written to cache.
    pub input: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub output: u64,
    pub total: u64,
    /// `None` when no call in the set has a known price.
    pub cost: Option<f64>,
    /// Tokens whose model has no price, so `cost` leaves them out.
    pub unpriced_tokens: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeUsageTotal {
    pub unit: String,
    pub billable: Option<bool>,
    pub value: f64,
    pub original_value: Option<f64>,
    pub records: u64,
    pub unknown_original_records: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageBucket {
    pub start: i64,
    pub end: i64,
    pub totals: UsageTotals,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageGroup {
    pub key: String,
    pub label: String,
    pub tool_id: Option<String>,
    pub model: Option<String>,
    pub project_id: Option<String>,
    pub priced: bool,
    pub totals: UsageTotals,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionUsage {
    pub id: String,
    pub tool_id: String,
    pub title: String,
    pub model: Option<String>,
    pub updated_at: Option<i64>,
    pub totals: UsageTotals,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviousPeriod {
    pub from: i64,
    pub to: i64,
    pub totals: UsageTotals,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageReport {
    pub generated_at: i64,
    /// Effective chart range; open-ended filters are closed with the data or now.
    pub from: Option<i64>,
    pub to: Option<i64>,
    pub bucket: &'static str,
    pub currency: String,
    pub totals: UsageTotals,
    /// Same elapsed length immediately before `from`, e.g. yesterday up to this time.
    pub previous: Option<PreviousPeriod>,
    pub timeline: Vec<UsageBucket>,
    pub by_model: Vec<UsageGroup>,
    pub by_tool: Vec<UsageGroup>,
    pub by_project: Vec<UsageGroup>,
    pub top_sessions: Vec<SessionUsage>,
    pub models: Vec<String>,
    /// Usage records without a timestamp, excluded from the selected date range.
    pub untimed_requests: u64,
    /// Duplicate usage records across sources, counted once (not native call counts).
    pub duplicate_requests: u64,
    pub partial_sessions: u64,
    pub stale_sessions: u64,
    pub mixed_currency: bool,
    pub latest_event_at: Option<i64>,
    pub price_sources: Vec<String>,
    pub scans: Vec<ScanStatus>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Bucket {
    Hour,
    Day,
    Month,
}

impl Bucket {
    fn name(self) -> &'static str {
        match self {
            Bucket::Hour => "hour",
            Bucket::Day => "day",
            Bucket::Month => "month",
        }
    }
    fn for_span(span: i64) -> Self {
        if span <= 2 * 86_400_000 + 3_600_000 {
            Bucket::Hour
        } else if span <= 92 * 86_400_000 {
            Bucket::Day
        } else {
            Bucket::Month
        }
    }
}

fn local_ms(naive: NaiveDateTime) -> i64 {
    match Local.from_local_datetime(&naive) {
        LocalResult::Single(time) | LocalResult::Ambiguous(time, _) => time.timestamp_millis(),
        // A wall-clock time skipped by a DST change starts one hour later.
        LocalResult::None => local_ms(naive + Duration::hours(1)),
    }
}

fn local_naive(ms: i64) -> Option<NaiveDateTime> {
    Local.timestamp_millis_opt(ms).earliest().map(|time| time.naive_local())
}

fn month_start(year: i32, month: u32) -> Option<NaiveDateTime> {
    NaiveDate::from_ymd_opt(year, month, 1)?.and_hms_opt(0, 0, 0)
}

fn floor(ms: i64, bucket: Bucket) -> i64 {
    let Some(time) = local_naive(ms) else { return ms };
    let floored = match bucket {
        Bucket::Hour => time.date().and_hms_opt(time.hour(), 0, 0),
        Bucket::Day => time.date().and_hms_opt(0, 0, 0),
        Bucket::Month => month_start(time.year(), time.month()),
    };
    floored.map(local_ms).unwrap_or(ms)
}

fn next(start: i64, bucket: Bucket) -> i64 {
    let fallback = start + 3_600_000;
    let Some(time) = local_naive(start) else { return fallback };
    let following = match bucket {
        Bucket::Hour => return fallback,
        Bucket::Day => time.date().succ_opt().and_then(|date| date.and_hms_opt(0, 0, 0)),
        Bucket::Month => if time.month() == 12 { month_start(time.year() + 1, 1) } else { month_start(time.year(), time.month() + 1) },
    };
    following.map(local_ms).filter(|value| *value > start).unwrap_or(fallback)
}

fn bucket_starts(from: i64, to: i64) -> (Bucket, Vec<i64>) {
    let mut bucket = Bucket::for_span(to - from);
    loop {
        let mut starts = Vec::new();
        let mut cursor = floor(from, bucket);
        while cursor < to && starts.len() <= 400 {
            starts.push(cursor);
            cursor = next(cursor, bucket);
        }
        if starts.len() <= 400 || bucket == Bucket::Month {
            return (bucket, starts);
        }
        bucket = if bucket == Bucket::Hour { Bucket::Day } else { Bucket::Month };
    }
}

struct PriceBook {
    custom: HashMap<(String, String), HistoryPrice>,
    imported: std::sync::Arc<models_dev::ImportedPrices>,
    currency: String,
    /// Set when a call had a price, but in another currency than `currency`.
    mixed: std::cell::Cell<bool>,
}

impl PriceBook {
    fn load(db: &Database) -> Result<Self, String> {
        let custom: HashMap<_, _> = prices(db)?
            .into_iter()
            .map(|price| ((price.tool_id.clone(), price.model.clone()), price))
            .collect();
        let currencies: HashSet<&str> = custom.values().map(|price| price.currency.as_str()).collect();
        // Costs are only summed in one currency. A single custom currency wins; otherwise
        // USD, which is also the currency of the built-in public rates.
        let currency = match currencies.iter().next() {
            Some(only) if currencies.len() == 1 => (*only).to_owned(),
            _ => "USD".to_owned(),
        };
        // models.dev 缓存过期时后台刷新，本次报表仍用现有缓存；读取失败该级为空。
        let imported = db.path()
            .and_then(std::path::Path::parent)
            .map(models_dev::load_index)
            .unwrap_or_default();
        Ok(Self { custom, imported, currency, mixed: std::cell::Cell::new(false) })
    }

    /// Resolves the rate and its provenance, or `None` when unpriced.
    fn resolve(&self, tool: &str, model: &str) -> Option<PricedModel> {
        let (price, published) = self
            .custom
            .get(&(tool.to_owned(), model.to_owned()))
            .cloned()
            .or_else(|| self.imported.resolve(model))
            .map(|price| (price, false))
            .or_else(|| published_rate(tool, model).map(|price| (price, true)))?;
        if price.currency != self.currency {
            self.mixed.set(true);
            return None;
        }
        let label = if price.updated_at == 0 {
            format!("{} / {} · {}", price.tool_id, price.model, price.source)
        } else {
            let updated = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(price.updated_at)
                .map(|time| time.with_timezone(&Local).format("%Y-%m-%d").to_string())
                .unwrap_or_default();
            format!("{} / {} · {} · {updated}", price.tool_id, price.model, price.source)
        };
        Some(PricedModel { price, published, label })
    }
}

// A report resolves each tool/model rate and formats its provenance once.
struct PricedModel {
    price: HistoryPrice,
    published: bool,
    label: String,
}
impl PricedModel {
    fn cost(&self, call: &Call) -> f64 {
        let (mut input, mut read, mut write, mut output) = (
            self.price.input_per_million,
            self.price.cache_read_per_million,
            self.price.cache_write_per_million,
            self.price.output_per_million,
        );
        if self.published && call.request_count == Some(1) && call.input + call.cache_read + call.cache_write > LONG_CONTEXT_PROMPT {
            input *= 2.0;
            read *= 2.0;
            write *= 2.0;
            output *= 1.5;
        }
        (call.input as f64 * input
            + call.cache_read as f64 * read
            + call.cache_write as f64 * write
            + call.output as f64 * output)
            / 1_000_000.0
    }
}

/// One de-duplicated usage record with disjoint token buckets.
#[derive(Clone, Debug)]
struct Call {
    native_cost_usd: Option<f64>,
    native_usage: Option<super::NativeUsage>,
    tokens_known: bool,
    session: usize,
    request_count: Option<u64>,
    /// Index into `Loaded::tools`.
    tool: usize,
    /// Index into Loaded::models; labels are allocated once per distinct model.
    model: usize,
    timestamp: Option<i64>,
    input: u64,
    cache_read: u64,
    cache_write: u64,
    output: u64,
    cost: Option<f64>,
}

impl Call {
    fn total(&self) -> u64 {
        self.input + self.cache_read + self.cache_write + self.output
    }
}

struct SessionRow {
    id: String,
    project_id: Option<String>,
    cwd: Option<String>,
    partial: bool,
    stale: bool,
}

#[derive(Default)]
struct Tally {
    totals: UsageTotals,
    sessions: HashSet<usize>,
    priced: bool,
    last_session: Option<usize>,
}

/// Percent units are instantaneous gauge samples, not additive quantities:
/// a set of readings aggregates to its maximum, never a sum (which could
/// exceed 100%, e.g. the kiro `context-usage-percent` context samples).
/// Everything else (credits, work units) stays additive.
fn gauge_unit(unit: &str) -> bool {
    unit.ends_with("-percent")
}

impl Tally {
    fn add(&mut self, call: &Call) {
        let totals = &mut self.totals;
        totals.requests += call.request_count.unwrap_or(0);
        totals.usage_records += 1;
        totals.unknown_request_records += u64::from(call.request_count.is_none());
        totals.unknown_token_records += u64::from(!call.tokens_known);
        if let Some(cost) = call.native_cost_usd {
            *totals.native_cost_usd.get_or_insert(0.0) += cost;
        }
        if let Some(native) = &call.native_usage {
            let index = totals.native_usage.iter().position(|item| item.unit == native.unit && item.billable == native.billable);
            let total = if let Some(index) = index { &mut totals.native_usage[index] } else {
                totals.native_usage.push(NativeUsageTotal { unit: native.unit.clone(), billable: native.billable, ..Default::default() });
                totals.native_usage.last_mut().unwrap()
            };
            if gauge_unit(&native.unit) {
                total.value = total.value.max(native.value);
                if let Some(value) = native.original_value {
                    let slot = total.original_value.get_or_insert(value);
                    *slot = (*slot).max(value);
                } else { total.unknown_original_records += 1; }
            } else {
                total.value += native.value;
                if let Some(value) = native.original_value { *total.original_value.get_or_insert(0.0) += value; }
                else { total.unknown_original_records += 1; }
            }
            total.records += 1;
        }
        totals.input += call.input;
        totals.cache_read += call.cache_read;
        totals.cache_write += call.cache_write;
        totals.output += call.output;
        totals.total += call.total();
        match call.cost {
            Some(cost) => {
                *totals.cost.get_or_insert(0.0) += cost;
                self.priced = true;
            }
            None => totals.unpriced_tokens += call.total(),
        }
        if self.last_session != Some(call.session) {
            self.sessions.insert(call.session);
            self.last_session = Some(call.session);
        }
    }
    fn finish(mut self) -> UsageTotals {
        self.totals.sessions = self.sessions.len() as u64;
        self.totals.native_usage.sort_by(|a, b| a.unit.cmp(&b.unit).then(a.billable.cmp(&b.billable)));
        self.totals
    }
}

/// Builds the shared WHERE clause. Time bounds are half-open: `[from, to)`.
fn conditions(filter: &HistoryFilter, from: Option<i64>, to: Option<i64>, untimed: bool, with_model: bool) -> (String, Vec<SqlValue>) {
    let mut clauses = vec!["1 = 1".to_owned()];
    let mut values = Vec::new();
    fn bind(clause: &str, value: SqlValue, clauses: &mut Vec<String>, values: &mut Vec<SqlValue>) {
        values.push(value);
        clauses.push(clause.replace('?', &format!("?{}", values.len())));
    }
    if let Some(tool) = filter.tool_id.as_deref().filter(|tool| !tool.is_empty()) {
        bind("u.tool = ?", SqlValue::Text(tool.into()), &mut clauses, &mut values);
    }
    if let Some(project) = filter.project_id.as_deref().filter(|project| !project.is_empty()) {
        if project == "__unknown__" {
            clauses.push("s.project_id IS NULL".into());
        } else {
            bind("s.project_id = ?", SqlValue::Text(project.into()), &mut clauses, &mut values);
        }
    }
    if filter.favorite_only {
        clauses.push("s.favorite = 1".into());
    }
    let raw_search = filter
        .search
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty());
    let raw_file_path = filter
        .file_path
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty());
    if raw_search.is_some() || raw_file_path.is_some() {
        let file_pattern = raw_file_path
            .map(super::search::normalize_path_for_search)
            .and_then(|path| super::search_pattern(Some(&path)));
        let fallback = super::search::fallback_predicate(raw_search, file_pattern.as_deref(), &mut values);
        if let Some(fts) = super::search::build_combined_fts_query(raw_search, raw_file_path) {
            values.push(SqlValue::Text(fts));
            let key = values.len();
            let paths = if let Some(pattern) = file_pattern {
                values.push(SqlValue::Text(pattern));
                let p = values.len();
                format!(
                    " AND (LOWER(REPLACE(f.file_paths, '\\', '/')) LIKE ?{p} ESCAPE '\\'
                       OR LOWER(REPLACE(COALESCE(h.cwd, ''), '\\', '/')) LIKE ?{p} ESCAPE '\\')"
                )
            } else { String::new() };
            // Materialize matching session IDs once, not one correlated
            // transcript search per usage event.
            clauses.push(format!(
                "s.id IN (
                     SELECT f.session_id FROM history_sessions_fts f
                     JOIN history_sessions h ON h.rowid=f.rowid AND h.id=f.session_id
                     WHERE history_sessions_fts MATCH ?{key} {paths}
                     AND NOT EXISTS (SELECT 1 FROM history_fts_pending p WHERE p.session_id = f.session_id)
                     UNION ALL
                     SELECT s.id FROM history_fts_pending p JOIN history_sessions s ON s.id=p.session_id
                     WHERE {fallback}
                 )"
            ));
        } else {
            clauses.push(fallback);
        }
    }
    if with_model {
        if let Some(model) = filter.model.as_deref().filter(|model| !model.is_empty()) {
            if model == "__unknown__" {
                clauses.push("u.model IS NULL".into());
            } else {
                bind("u.model = ?", SqlValue::Text(model.into()), &mut clauses, &mut values);
            }
        }
    }
    if let Some(from) = from {
        bind("u.timestamp >= ?", SqlValue::Integer(from), &mut clauses, &mut values);
    }
    if let Some(to) = to {
        bind("u.timestamp < ?", SqlValue::Integer(to), &mut clauses, &mut values);
    }
    if untimed {
        clauses.push("u.timestamp IS NULL".into());
    }
    let tools: Vec<&String> = filter.tools.iter().flatten().filter(|tool| !tool.is_empty()).collect();
    if !tools.is_empty() {
        let mut placeholders = Vec::new();
        for tool in tools {
            values.push(SqlValue::Text(tool.clone()));
            placeholders.push(format!("?{}", values.len()));
        }
        clauses.push(format!("u.tool IN ({})", placeholders.join(",")));
    }
    (clauses.join(" AND "), values)
}

/// Session filters require the join; unfiltered catalog scans can use the usage index.
fn usage_source(filter: &HistoryFilter) -> &'static str {
    if filter.favorite_only
        || super::search_pattern(filter.search.as_deref()).is_some()
        || filter.file_path.as_deref().is_some_and(|path| !path.trim().is_empty())
        || filter.project_id.as_deref().is_some_and(|project| !project.is_empty())
    {
        "history_usage u JOIN history_sessions s ON s.id = u.session_id"
    } else {
        "history_usage u"
    }
}

struct Loaded {
    tools: Vec<String>,
    models: Vec<(usize, Option<String>)>,
    calls: Vec<Call>,
    sessions: Vec<SessionRow>,
    duplicates: u64,
    price_sources: Vec<String>,
}

// The dashboard and the budget scan use the same column order and disjoint
// token buckets. Budget scans project NULL instead of native-usage JSON.
fn read_call(row: &rusqlite::Row<'_>, session: usize, tool: usize, model: usize) -> Result<Call, String> {
    let count = |value: Option<i64>| value.unwrap_or(0).max(0) as u64;
    let token_counts: [Option<i64>; 4] = [
        row.get(5).map_err(|error| error.to_string())?,
        row.get(6).map_err(|error| error.to_string())?,
        row.get(7).map_err(|error| error.to_string())?,
        row.get(8).map_err(|error| error.to_string())?,
    ];
    let tokens_known = token_counts.iter().any(Option::is_some);
    let input = count(token_counts[0]);
    let output = count(token_counts[1]);
    let mut cache_read = count(token_counts[2]);
    let mut cache_write = count(token_counts[3]);
    let includes_cache = row.get::<_, i64>(9).map_err(|error| error.to_string())? != 0;
    // OpenAI-style logs fold cache into input; others report it beside input.
    let fresh = if includes_cache {
        cache_read = cache_read.min(input);
        cache_write = cache_write.min(input - cache_read);
        input - cache_read - cache_write
    } else {
        input
    };
    let call = Call {
        native_cost_usd: row.get(12).map_err(|error| error.to_string())?,
        native_usage: row.get_ref(11).map_err(|error| error.to_string())?.as_str_or_null().map_err(|error| error.to_string())?
            .map(serde_json::from_str::<super::NativeUsage>).transpose().map_err(|error| error.to_string())?
            .filter(super::NativeUsage::valid),
        tokens_known,
        request_count: row.get::<_, Option<i64>>(10).map_err(|error| error.to_string())?.map(|value| value.max(0) as u64),
        session,
        tool,
        model,
        timestamp: row.get(4).map_err(|error| error.to_string())?,
        input: fresh,
        cache_read,
        cache_write,
        output,
        cost: None,
    };
    Ok(call)
}

fn event_key(tool: &str, event: &str) -> u64 {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    (tool, event).hash(&mut hasher);
    hasher.finish()
}

/// One ordered range scan for both periods. A repeated event from yesterday
/// still counts once today, exactly as in separate date-filtered reports.
pub(crate) fn budget_costs_usd(
    db: &Database,
    day: Option<i64>,
    month: Option<i64>,
    end: i64,
) -> Result<(Option<f64>, Option<f64>), String> {
    let Some(start) = day.into_iter().chain(month).min() else {
        return Ok((None, None));
    };
    let mut book = PriceBook::load(db)?;
    book.currency = "USD".to_owned();
    db.with_read_connection(|conn| {
        let mut statement = conn.prepare(
            "SELECT NULL, event_id, tool, model, timestamp, input, output, cache_read, cache_write,
                    input_includes_cache, request_count, NULL, native_cost_usd
             FROM history_usage WHERE timestamp >= ?1 AND timestamp < ?2 ORDER BY timestamp"
        ).map_err(|error| error.to_string())?;
        let mut rows = statement.query([start, end]).map_err(|error| error.to_string())?;
        let mut daily = None;
        let mut monthly = None;
        let mut daily_seen = HashSet::new();
        let mut monthly_seen = HashSet::new();
        let mut rates = HashMap::<String, HashMap<String, Option<PricedModel>>>::new();
        while let Some(row) = rows.next().map_err(|error| error.to_string())? {
            let text = |index| row.get_ref(index).map_err(|e| e.to_string())?
                .as_str().map_err(|e| e.to_string());
            let tool = text(2)?;
            let key = event_key(tool, text(1)?);
            let timestamp: i64 = row.get(4).map_err(|e| e.to_string())?;
            let in_day = day.is_some_and(|t| timestamp >= t) && daily_seen.insert(key);
            let in_month = month.is_some_and(|t| timestamp >= t) && monthly_seen.insert(key);
            if !in_day && !in_month { continue; }
            let cost = if let Some(usd) = row.get::<_, Option<f64>>(12).map_err(|e| e.to_string())? {
                usd
            } else {
                let Some(model) = row.get_ref(3).map_err(|e| e.to_string())?
                    .as_str_or_null().map_err(|e| e.to_string())? else { continue };
                if !rates.get(tool).is_some_and(|map| map.contains_key(model)) {
                    rates.entry(tool.to_owned()).or_default().insert(model.to_owned(), book.resolve(tool, model));
                }
                let Some(price) = &rates[tool][model] else { continue };
                let call = read_call(row, 0, 0, 0)?;
                if !call.tokens_known { continue; }
                price.cost(&call)
            };
            if !cost.is_finite() { continue; }
            if in_day { *daily.get_or_insert(0.0) += cost; }
            if in_month { *monthly.get_or_insert(0.0) += cost; }
        }
        Ok((daily, monthly))
    })
}

fn load_calls(conn: &Connection, filter: &HistoryFilter, from: Option<i64>, to: Option<i64>, book: &PriceBook, session_id: Option<&str>) -> Result<Loaded, String> {
    let (mut clause, mut values) = conditions(filter, from, to, false, true);
    if let Some(id) = session_id {
        values.push(SqlValue::Text(id.into()));
        clause.push_str(&format!(" AND u.session_id = ?{}", values.len()));
    }
    let sql = format!(
        "SELECT u.session_id, u.event_id, u.tool, u.model, u.timestamp, u.input, u.output, u.cache_read, u.cache_write,
                u.input_includes_cache, u.request_count, u.native_usage_json, u.native_cost_usd
         FROM {}
         WHERE {clause}
         ORDER BY u.timestamp", usage_source(filter)
    );
    let mut statement = conn.prepare(&sql).map_err(|error| error.to_string())?;
    let mut rows = statement
        .query(rusqlite::params_from_iter(values))
        .map_err(|error| error.to_string())?;
    let mut loaded = Loaded { tools: Vec::new(), models: Vec::new(), calls: Vec::new(), sessions: Vec::new(), duplicates: 0, price_sources: Vec::new() };
    let mut session_index = HashMap::<String, usize>::new();
    // Session bodies can occupy thousands of SQLite pages. Load metadata once
    // per session instead of joining that large table for every model call.
    let mut session_metadata = conn.prepare(
        if session_id.is_some() {
            "SELECT id, project_id, cwd, partial, stale FROM history_sessions WHERE id = ?1"
        } else {
            "SELECT id, project_id, cwd, partial, stale FROM history_sessions INDEXED BY idx_history_list WHERE ?1 IS NULL"
        }
    ).map_err(|error| error.to_string())?;
    let mut known_sessions = session_metadata.query_map([session_id], |row| {
        let id: String = row.get(0)?;
        Ok((id.clone(), SessionRow {
            id, project_id: row.get(1)?, cwd: row.get(2)?,
            partial: row.get::<_, i64>(3)? != 0, stale: row.get::<_, i64>(4)? != 0,
        }))
    }).map_err(|error| error.to_string())?
        .collect::<Result<HashMap<_, _>, _>>().map_err(|error| error.to_string())?;
    // Hashed (tool, event id) keys keep de-duplication cheap over hundreds of thousands of calls.
    let mut seen = HashSet::<u64>::new();
    let mut sources = std::collections::BTreeSet::new();
    let mut model_index = HashMap::<(usize, Option<String>), usize>::new();
    let mut last_model: Option<usize> = None;
    let mut rates = HashMap::new();
    let mut tool_index = HashMap::<String, usize>::new();
    while let Some(row) = rows.next().map_err(|error| error.to_string())? {
        // Borrow labels from SQLite's row; allocate only when interning a new
        // session/tool/model, rather than four strings for every usage event.
        let text = |column| row.get_ref(column).map_err(|error| error.to_string())?
            .as_str().map_err(|error| error.to_string());
        let session_id = text(0)?;
        let event_id = text(1)?;
        let tool_name = text(2)?;
        if !seen.insert(event_key(tool_name, event_id)) {
            loaded.duplicates += 1;
            continue;
        }
        let tool = if let Some(index) = tool_index.get(tool_name) { *index } else {
            let index = loaded.tools.len();
            loaded.tools.push(tool_name.to_owned());
            tool_index.insert(tool_name.to_owned(), index);
            index
        };
        let session = match session_index.get(session_id) {
            Some(index) => *index,
            None => {
                loaded.sessions.push(known_sessions.remove(session_id).ok_or("用量所属会话不存在")?);
                session_index.insert(session_id.to_owned(), loaded.sessions.len() - 1);
                loaded.sessions.len() - 1
            }
        };
        let model = match row.get_ref(3).map_err(|error| error.to_string())? {
            rusqlite::types::ValueRef::Null => None,
            value => Some(value.as_str().map_err(|error| error.to_string())?),
        };
        let model = if let Some(index) = last_model
            .filter(|&index| loaded.models[index].0 == tool && loaded.models[index].1.as_deref() == model) {
            index
        } else {
            let key = (tool, model.map(str::to_owned));
            let index = match model_index.get(&key) {
                Some(index) => *index,
                None => {
                    let index = loaded.models.len();
                    loaded.models.push(key.clone());
                    model_index.insert(key, index);
                    index
                }
            };
            last_model = Some(index);
            index
        };
        let mut call = read_call(row, session, tool, model)?;
        if let Some(cost) = call.native_cost_usd {
            if book.currency == "USD" {
                call.cost = Some(cost);
            } else {
                book.mixed.set(true);
            }
        } else if call.tokens_known {
            let rate = rates.entry(model).or_insert_with(|| {
                let name = loaded.models[model].1.as_deref()?;
                let price = book.resolve(tool_name, name)?;
                sources.insert(price.label.clone());
                Some(price)
            });
            call.cost = rate.as_ref().map(|price| price.cost(&call));
        }
        loaded.calls.push(call);
    }
    loaded.price_sources = sources.into_iter().collect();
    Ok(loaded)
}

/// Native-only reports rank within a common unit. Unlike units are never
/// converted or added together; requests provide a stable secondary ranking.
fn compare_totals(left: &UsageTotals, right: &UsageTotals) -> std::cmp::Ordering {
    let tokens = right.total.cmp(&left.total);
    if tokens != std::cmp::Ordering::Equal { return tokens; }
    let single_unit = |totals: &UsageTotals| -> Option<(String, f64)> {
        let unit = totals.native_usage.first()?.unit.as_str();
        totals.native_usage.iter().all(|item| item.unit == unit)
            .then(|| (unit.to_owned(), totals.native_usage.iter().map(|item| item.value).sum()))
    };
    match (single_unit(left), single_unit(right)) {
        (Some((a_unit, a)), Some((b_unit, b))) => a_unit.cmp(&b_unit).then(b.total_cmp(&a)).then(right.requests.cmp(&left.requests)),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => right.requests.cmp(&left.requests),
    }
}

fn ranked(groups: Vec<(UsageGroup, Tally)>, limit: usize) -> Vec<UsageGroup> {
    let mut groups: Vec<UsageGroup> = groups
        .into_iter()
        .map(|(mut group, tally)| {
            group.priced = tally.priced;
            group.totals = tally.finish();
            group
        })
        .collect();
    groups.sort_by(|left, right| {
        compare_totals(&left.totals, &right.totals).then_with(|| left.key.cmp(&right.key))
    });
    groups.truncate(limit);
    groups
}

fn group(key: String, label: String) -> UsageGroup {
    UsageGroup { key, label, tool_id: None, model: None, project_id: None, priced: false, totals: UsageTotals::default() }
}

fn directory_label(cwd: &str) -> String {
    cwd.trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .find(|part| !part.is_empty())
        .unwrap_or(cwd)
        .to_owned()
}

pub fn usage_report(db: &Database, filter: &HistoryFilter) -> Result<UsageReport, String> {
    let book = PriceBook::load(db)?;
    let scans: Vec<ScanStatus> = scans(db)?;
    let now = now_ms();
    db.with_read_connection(|conn| {
        let loaded = load_calls(conn, filter, filter.from_ms, filter.to_ms, &book, None)?;
        let dated = filter.from_ms.is_some() || filter.to_ms.is_some();

        let mut totals = Tally::default();
        for call in &loaded.calls {
            totals.add(call);
        }

        let first_time = loaded.calls.iter().filter_map(|call| call.timestamp).min();
        let last_time = loaded.calls.iter().filter_map(|call| call.timestamp).max();
        let from = filter.from_ms.or(first_time);
        let to = filter.to_ms.or_else(|| last_time.map(|last| last.max(now) + 1));
        let (bucket, timeline) = match (from, to) {
            (Some(from), Some(to)) if to > from => {
                let (bucket, starts) = bucket_starts(from, to);
                let mut tallies: Vec<Tally> = starts.iter().map(|_| Tally::default()).collect();
                for call in &loaded.calls {
                    let Some(time) = call.timestamp else { continue };
                    let slot = starts.partition_point(|start| *start <= time);
                    if slot > 0 {
                        tallies[slot - 1].add(call);
                    }
                }
                let timeline = starts
                    .iter()
                    .zip(tallies)
                    .map(|(start, tally)| UsageBucket { start: *start, end: next(*start, bucket).min(to.max(*start + 1)), totals: tally.finish() })
                    .collect();
                (bucket, timeline)
            }
            _ => (Bucket::Day, Vec::new()),
        };

        let project_names: HashMap<String, String> = {
            let mut statement = conn.prepare("SELECT id, name FROM projects").map_err(|error| error.to_string())?;
            let rows = statement
                .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
                .map_err(|error| error.to_string())?;
            rows.collect::<Result<_, _>>().map_err(|error| error.to_string())?
        };
        let session_projects: Vec<(String, String, Option<String>)> = loaded
            .sessions
            .iter()
            .map(|session| match (&session.project_id, &session.cwd) {
                (Some(id), _) => (format!("project:{id}"), project_names.get(id).cloned().unwrap_or_else(|| id.clone()), Some(id.clone())),
                (None, Some(cwd)) => (format!("dir:{}", cwd.to_ascii_lowercase()), directory_label(cwd), None),
                (None, None) => ("unknown".to_owned(), "未归类".to_owned(), None),
            })
            .collect();
        let mut models: Vec<Tally> = loaded.models.iter().map(|_| Tally::default()).collect();
        let mut tools: Vec<Tally> = loaded.tools.iter().map(|_| Tally::default()).collect();
        let mut projects_by_key: HashMap<&str, (usize, Tally)> = HashMap::new();
        let mut per_session: Vec<Tally> = loaded.sessions.iter().map(|_| Tally::default()).collect();
        for call in &loaded.calls {
            models[call.model].add(call);
            tools[call.tool].add(call);
            projects_by_key
                .entry(session_projects[call.session].0.as_str())
                .or_insert_with(|| (call.session, Tally::default()))
                .1
                .add(call);
            per_session[call.session].add(call);
        }
        let models = models
            .into_iter()
            .enumerate()
            .map(|(index, tally)| {
                let (tool, model) = &loaded.models[index];
                let model = model.as_deref();
                let tool = &loaded.tools[*tool];
                let mut value = group(format!("{tool}\u{1f}{}", model.unwrap_or("")), model.unwrap_or("模型未知").to_owned());
                value.tool_id = Some(tool.clone());
                value.model = model.map(str::to_owned);
                (value, tally)
            })
            .collect();
        let tools = tools
            .into_iter()
            .enumerate()
            .map(|(tool, tally)| {
                let tool = &loaded.tools[tool];
                let mut value = group(tool.clone(), tool.clone());
                value.tool_id = Some(tool.clone());
                (value, tally)
            })
            .collect();
        let projects_by_key = projects_by_key
            .into_values()
            .map(|(session, tally)| {
                let (key, label, project_id) = session_projects[session].clone();
                let mut value = group(key, label);
                value.project_id = project_id;
                (value, tally)
            })
            .collect();

        let mut ranked_sessions: Vec<(usize, UsageTotals)> = per_session
            .into_iter()
            .enumerate()
            .map(|(index, tally)| (index, tally.finish()))
            .collect();
        ranked_sessions.sort_by(|left, right| compare_totals(&left.1, &right.1).then_with(|| left.0.cmp(&right.0)));
        ranked_sessions.truncate(TOP_SESSIONS);
        let mut top_sessions = Vec::new();
        {
            let mut statement = conn
                .prepare("SELECT tool, title, model, updated_at FROM history_sessions WHERE id = ?1")
                .map_err(|error| error.to_string())?;
            for (index, totals) in ranked_sessions {
                let id = loaded.sessions[index].id.clone();
                let (tool_id, title, model, updated_at): (String, String, Option<String>, Option<i64>) = statement
                    .query_row([&id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))
                    .map_err(|error| error.to_string())?;
                top_sessions.push(SessionUsage { id, tool_id, title, model, updated_at, totals });
            }
        }

        let previous = filter.from_ms.and_then(|from| {
            let end = filter.to_ms.unwrap_or(now);
            let length = end - from;
            let elapsed = (end.min(now) - from).clamp(0, length);
            (length > 0 && elapsed > 0).then_some((from - length, from - length + elapsed))
        });
        let previous = match previous {
            Some((start, end)) => {
                let earlier = load_calls(conn, filter, Some(start), Some(end), &book, None)?;
                let mut tally = Tally::default();
                for call in &earlier.calls {
                    tally.add(call);
                }
                Some(PreviousPeriod { from: start, to: end, totals: tally.finish() })
            }
            None => None,
        };

        let untimed_requests = if dated {
            let (clause, values) = conditions(filter, None, None, true, true);
            conn.query_row(
                &format!("SELECT COUNT(*) FROM (SELECT DISTINCT u.tool, u.event_id FROM {} WHERE {clause})", usage_source(filter)),
                rusqlite::params_from_iter(values),
                |row| row.get::<_, i64>(0),
            )
            .map_err(|error| error.to_string())? as u64
        } else {
            0
        };
        let catalog_filter = HistoryFilter { model: None, ..filter.clone() };
        let (clause, values) = conditions(&catalog_filter, filter.from_ms, filter.to_ms, false, false);
        let mut statement = conn
            .prepare(&format!(
                "SELECT DISTINCT u.model FROM {} WHERE {clause} AND u.model IS NOT NULL ORDER BY u.model",
                usage_source(filter)
            ))
            .map_err(|error| error.to_string())?;
        let models_catalog = statement
            .query_map(rusqlite::params_from_iter(values), |row| row.get::<_, String>(0))
            .map_err(|error| error.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?;
        let latest_event_at: Option<i64> = conn
            .query_row("SELECT MAX(timestamp) FROM history_usage", [], |row| row.get(0))
            .map_err(|error| error.to_string())?;

        let touched: HashSet<usize> = loaded.calls.iter().map(|call| call.session).collect();
        Ok(UsageReport {
            generated_at: now,
            from,
            to,
            bucket: bucket.name(),
            currency: book.currency.clone(),
            totals: totals.finish(),
            previous,
            timeline,
            by_model: ranked(models, usize::MAX),
            by_tool: ranked(tools, usize::MAX),
            by_project: ranked(projects_by_key, MAX_GROUPS),
            top_sessions,
            models: models_catalog,
            untimed_requests,
            duplicate_requests: loaded.duplicates,
            partial_sessions: touched.iter().filter(|index| loaded.sessions[**index].partial).count() as u64,
            stale_sessions: touched.iter().filter(|index| loaded.sessions[**index].stale).count() as u64,
            mixed_currency: book.mixed.get(),
            latest_event_at,
            price_sources: loaded.price_sources,
            scans,
        })
    })
}

/// Details and dashboards use the same stored normalization and event de-duplication.
pub fn session_totals(db: &Database, id: &str) -> Result<UsageTotals, String> {
    let book = PriceBook::load(db)?;
    db.with_read_connection(|conn| {
        let loaded = load_calls(conn, &HistoryFilter::default(), None, None, &book, Some(id))?;
        let mut tally = Tally::default();
        for call in &loaded.calls { tally.add(call); }
        Ok(tally.finish())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;

    fn budget_history(count: u32) -> Database {
        let db = Database::open(std::path::Path::new(":memory:")).unwrap();
        db.with_connection(|conn| {
            conn.execute_batch(
                "INSERT INTO history_sessions
                    (id, tool, source_key, source_path, source_fingerprint, title,
                     started_at, updated_at, messages_json, usage_json, message_count, usage_count, partial)
                 VALUES ('a','test','a','/tmp/a','a','A',1,1,'[]','[]',0,2,0),
                        ('b','test','b','/tmp/b','b','B',1,1,'[]','[]',0,1,0);
                 INSERT INTO history_prices VALUES ('test','local','USD',10,20,1,5,'test',0);
                 INSERT INTO history_usage
                    (session_id,event_id,tool,timestamp,input_includes_cache,native_cost_usd)
                 VALUES ('a','repeat','test',1000,0,3.0),('b','repeat','test',2000,0,4.0),
                        ('a','other','test',1200,0,1.5),('b','end','test',3000,0,1000.0);"
            ).map_err(|e| e.to_string())?;
            conn.execute(
                "WITH RECURSIVE events(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM events WHERE n<?1)
                 INSERT INTO history_usage
                    (session_id,event_id,tool,model,timestamp,input,output,cache_read,cache_write,input_includes_cache)
                 SELECT 'a', 'event-'||n, 'test', 'local', 2200, 90000, 5000, 30000, 10000, 1 FROM events",
                [count],
            ).map_err(|e| e.to_string())?;
            Ok(())
        }).unwrap();
        db
    }

    #[test]
    fn usd_budget_uses_dashboard_buckets_and_deduplicates_each_period_independently() {
        let db = budget_history(1);
        let (day, month) = budget_costs_usd(&db, Some(2000), Some(1000), 3000).unwrap();
        assert_eq!(day, Some(4.68));
        assert_eq!(month, Some(5.18));
        assert_eq!(budget_costs_usd(&db, None, Some(1000), 3000).unwrap(), (None, month));
        assert_eq!(budget_costs_usd(&db, Some(2999), None, 3000).unwrap(), (None, None));
        for (from, spend) in [(1000, month), (2000, day)] {
            let report = usage_report(&db, &HistoryFilter {
                from_ms: Some(from), to_ms: Some(3000), ..Default::default()
            }).unwrap();
            assert_eq!(report.totals.cost, spend);
        }
    }

    #[test]
    #[ignore = "local timing comparison over synthetic records"]
    fn measure_budget_scan() {
        let db = budget_history(20_000);
        let start = std::time::Instant::now();
        let reports = [2000, 1000].map(|from| {
            usage_report(&db, &HistoryFilter {
                from_ms: Some(from), to_ms: Some(3000), ..Default::default()
            }).unwrap().totals.cost
        });
        let full = start.elapsed();
        let start = std::time::Instant::now();
        let (day, month) = budget_costs_usd(&db, Some(2000), Some(1000), 3000).unwrap();
        let scan = start.elapsed();
        assert_eq!(reports, [day, month]);
        eprintln!("20k synthetic events: two dashboard reports {full:?}, USD budget scan {scan:?}");
    }

    #[test]
    fn usage_report_supports_fts_search_and_file_path_compound_filter() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("usage-fts.db")).unwrap();
        let now = now_ms();
        db.with_connection(|conn| {
            let msg1 = serde_json::json!([
                {"id":"m1","role":"user","text":"Fix oauth login in src/auth/login.rs"}
            ])
            .to_string();
            let msg2 = serde_json::json!([
                {"id":"m2","role":"user","text":"Update docs/readme.md"}
            ])
            .to_string();
            conn.execute(
                "INSERT INTO history_sessions
                 (id, tool, source_key, source_path, source_fingerprint, native_id, title, cwd, model,
                  started_at, updated_at, messages_json, usage_json, children_json,
                  message_count, usage_count, partial, stale, project_id, favorite)
                 VALUES
                  ('s1','codex','k1','/tmp/1','fp','n1','OAuth fix','/repo','gpt-5',?1,?1,?2,'[]','[]',1,1,0,0,NULL,0),
                  ('s2','codex','k2','/tmp/2','fp','n2','Docs update','/repo','gpt-5',?1,?1,?3,'[]','[]',1,1,0,0,NULL,0)",
                params![now, msg1, msg2],
            )
            .map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO history_usage
                 (session_id, event_id, tool, model, timestamp, input, output, cache_read, cache_write, input_includes_cache, request_count)
                 VALUES
                  ('s1','e1','codex','gpt-5',?1,100,50,0,0,0,1),
                  ('s2','e2','codex','gpt-5',?1,200,80,0,0,0,1)",
                params![now],
            )
            .map_err(|e| e.to_string())?;
            super::super::search::upsert_fts_entry(conn, "s1", "codex", "OAuth fix", Some("/repo"), &msg1)?;
            super::super::search::upsert_fts_entry(conn, "s2", "codex", "Docs update", Some("/repo"), &msg2)?;
            Ok(())
        })
        .unwrap();

        let report = usage_report(
            &db,
            &HistoryFilter {
                search: Some("oauth".into()),
                file_path: Some("src/auth/login.rs".into()),
                ..HistoryFilter::default()
            },
        )
        .unwrap();
        assert_eq!(report.totals.sessions, 1);
        assert_eq!(report.totals.input, 100);
        assert_eq!(report.totals.output, 50);
    }
}
