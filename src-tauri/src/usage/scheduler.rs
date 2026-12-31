//! Saved-query scheduling is owned by the desktop process, independent of UI lifetime.
use super::*;
use crate::{
    credentials::AppCredentialStore,
    database::Database,
    domain::NotificationPreferences,
};
use chrono::{Datelike, Local, TimeZone};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex, OnceLock},
};
use tauri::{AppHandle, Emitter};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageCache {
    pub query_id: String,
    pub generation: u32,
    pub success: Option<UsageSnapshot>,
    pub attempted_at: Option<String>,
    pub errors: Vec<UsageError>,
    pub next_allowed_at: i64,
    pub next_auto_at: i64,
    pub failures: u32,
    pub auth_paused: bool,
    #[serde(default)]
    pub refreshing: bool,
}
struct Flight {
    generation: u32,
    execution: String,
    cancelled: bool,
}
type Flights = HashMap<String, Flight>;
static FLIGHTS: OnceLock<Mutex<Flights>> = OnceLock::new();
fn flights() -> &'static Mutex<Flights> {
    FLIGHTS.get_or_init(Mutex::default)
}
fn now() -> i64 {
    chrono::Utc::now().timestamp()
}
/// Automatic-refresh readings are kept per query for a rolling 90-day window.
const SAMPLE_RETENTION_SECONDS: i64 = 90 * 24 * 60 * 60;
/// One sampled reading of a successful automatic refresh, in measurement order.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSample {
    pub query_id: String,
    /// Unix seconds when the host measured the reading.
    pub measured_at: i64,
    pub snapshot: UsageSnapshot,
}
impl UsageCache {
    fn empty(q: &UsageQuery, time: i64) -> Self {
        Self {
            query_id: q.id.clone(),
            generation: q.generation,
            success: None,
            attempted_at: None,
            errors: vec![],
            next_allowed_at: 0,
            next_auto_at: time + i64::from(q.config.refresh_interval_seconds),
            failures: 0,
            auth_paused: false,
            refreshing: false,
        }
    }
}
fn read(conn: &rusqlite::Connection, q: &UsageQuery) -> Result<UsageCache, String> {
    let data: Option<String> = conn
        .query_row(
            "SELECT data FROM usage_cache WHERE query_id=?1 AND generation=?2",
            params![q.id, q.generation],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    data.map(|s| serde_json::from_str(&s).map_err(|e| e.to_string()))
        .unwrap_or_else(|| Ok(UsageCache::empty(q, 0)))
}
fn write(conn: &rusqlite::Connection, cache: &UsageCache) -> Result<(), String> {
    conn.execute("INSERT INTO usage_cache(query_id,generation,data) VALUES(?1,?2,?3) ON CONFLICT(query_id) DO UPDATE SET generation=excluded.generation,data=excluded.data", params![cache.query_id,cache.generation,serde_json::to_string(cache).map_err(|e| e.to_string())?]).map(|_| ()).map_err(|e| e.to_string())
}
pub(super) fn reset(conn: &rusqlite::Connection, q: &UsageQuery) -> Result<(), UsageError> {
    write(conn, &UsageCache::empty(q, now())).map_err(|_| UsageError::storage())
}
pub(super) fn invalidate(id: &str, generation: Option<u32>) {
    if let Ok(state) = flights().lock() {
        if let Some(flight) = state.get(id) {
            if generation.is_none_or(|current| flight.generation < current) {
                let _ = cancel_test_execution(&flight.execution);
            }
        }
    }
}
pub fn cancel_refresh(id: &str) -> Result<(), UsageError> {
    let mut state = flights().lock().map_err(|_| UsageError::storage())?;
    if let Some(flight) = state.get_mut(id) {
        flight.cancelled = true;
        cancel_test_execution(&flight.execution)?;
    }
    Ok(())
}
pub fn list_cache(db: &Database) -> Result<Vec<UsageCache>, UsageError> {
    let state = flights().lock().map_err(|_| UsageError::storage())?;
    let queries = list_queries(db)?;
    // Account/context/profile changes invalidate display immediately, even when
    // refresh is manual. Do not show another account's previous success.
    let invalid: HashMap<_, _> = queries
        .iter()
        .filter_map(|q| {
            if matches!(&q.config.program, QueryProgram::Official { tool, .. } if crate::adapters::official::get(tool).is_ok_and(|a|a.capability().account_required)) {
                super::official::selection(db, &q.config)
                    .err()
                    .map(|error| (q.id.clone(), error))
            } else {
                if matches!(q.config.program, QueryProgram::ProfileBuiltin { .. }) {
                    super::profile::selection(db, &q.config).err().map(|error| (q.id.clone(), error))
                } else { None }
            }
        })
        .collect();
    db.with_connection(|conn| {
        queries
            .iter()
            .map(|q| {
                let mut cache = read(conn, q)?;
                cache.refreshing = state.contains_key(&q.id);
                if let Some(error) = invalid.get(&q.id) {
                    cache.success = None;
                    cache.errors = vec![error.clone()];
                    cache.auth_paused = true;
                }
                Ok(cache)
            })
            .collect()
    })
    .map_err(|_| UsageError::storage())
}
fn due(cache: &UsageCache, q: &UsageQuery, manual: bool, time: i64) -> bool {
    q.config.enabled
        && time >= cache.next_allowed_at
        && (manual
            || (q.config.refresh_interval_seconds >= 60
                && !cache.auth_paused
                && time >= cache.next_auto_at))
}
fn update(cache: &mut UsageCache, q: &UsageQuery, result: UsageResult, time: i64) {
    cache.attempted_at = Some(chrono::Utc::now().to_rfc3339());
    cache.errors = result.errors.clone();
    let errors = &result.errors;
    cache.auth_paused = errors.iter().any(|e| {
        matches!(
            e.code,
            UsageErrorCode::Authentication
                | UsageErrorCode::Permission
                | UsageErrorCode::Credential
        )
    });
    let cancelled = errors.iter().any(|e| e.code == UsageErrorCode::Cancelled);
    let delay = errors
        .iter()
        .filter_map(|e| e.retry_after_seconds)
        .max()
        .unwrap_or(0);
    cache.next_allowed_at = time.saturating_add(i64::from(delay));
    if result.status != UsageStatus::Failed {
        cache.success = UsageSnapshot::saved(q, result.clone()).ok();
    }
    cache.failures = if errors.is_empty() || cancelled {
        0
    } else {
        cache.failures.saturating_add(1)
    };
    let backoff = if cache.failures == 0 {
        0
    } else {
        60i64
            .saturating_mul(1i64 << cache.failures.min(6))
            .min(3600)
    };
    // Stable query jitter avoids synchronized account requests after restart.
    let jitter = q.id.bytes().fold(0u32, |a, b| a.wrapping_add(u32::from(b))) % 17;
    cache.next_auto_at = time
        .saturating_add(
            i64::from(q.config.refresh_interval_seconds).max(backoff) + i64::from(jitter),
        )
        .max(cache.next_allowed_at);
    cache.refreshing = false;
}
/// Sampling failure is logged only; it must never roll back the refresh result.
fn record_sample(db: &Database, query_id: &str, snapshot: &UsageSnapshot) {
    let measured_at = now();
    let outcome = db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let payload = serde_json::to_string(snapshot).map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO usage_samples(query_id,measured_at,payload) VALUES(?1,?2,?3)",
            params![query_id, measured_at, payload],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM usage_samples WHERE query_id=?1 AND measured_at<?2",
            params![query_id, measured_at - SAMPLE_RETENTION_SECONDS],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())
    });
    if let Err(error) = outcome {
        eprintln!("usage sample for {query_id} not recorded: {error}");
    }
}
pub fn list_samples(db: &Database, query_id: &str) -> Result<Vec<UsageSample>, UsageError> {
    db.with_read_connection(|conn| {
        let mut statement = conn
            .prepare(
                "SELECT measured_at,payload FROM usage_samples WHERE query_id=?1 ORDER BY measured_at ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = statement
            .query_map([query_id], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| e.to_string())?;
        let mut samples = Vec::new();
        for row in rows {
            let (measured_at, payload) = row.map_err(|e| e.to_string())?;
            match serde_json::from_str::<UsageSnapshot>(&payload) {
                Ok(snapshot) => samples.push(UsageSample {
                    query_id: query_id.into(),
                    measured_at,
                    snapshot,
                }),
                Err(error) => {
                    eprintln!("usage sample for {query_id} at {measured_at} unreadable: {error}")
                }
            }
        }
        Ok(samples)
    })
    .map_err(|_| UsageError::storage())
}
/// `sample` is set for automatic refreshes only; manual refresh never samples.
/// Returns the persisted cache entry when the query generation still matches.
fn publish(
    db: &Database,
    q: &UsageQuery,
    result: UsageResult,
    sample: bool,
) -> Result<Option<UsageCache>, UsageError> {
    // Only a fresh non-failed reading becomes a sample; a preserved older
    // success after a failed refresh must not be recorded again.
    let sample = sample && result.status != UsageStatus::Failed;
    let published = db
        .with_connection(|conn| {
            let tx = conn
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .map_err(|e| e.to_string())?;
            let generation: Option<u32> = tx
                .query_row(
                    "SELECT generation FROM usage_queries WHERE id=?1",
                    [&q.id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            if generation != Some(q.generation) {
                return Ok(None);
            }
            let mut cache = read(&tx, q)?;
            update(&mut cache, q, result, now());
            write(&tx, &cache)?;
            tx.commit().map_err(|e| e.to_string())?;
            Ok(Some(cache))
        })
        .map_err(|_| UsageError::storage())?;
    if let Some(ref cache) = published {
        if let (true, Some(ref snapshot)) = (sample, &cache.success) {
            record_sample(db, &q.id, snapshot);
        }
    }
    Ok(published)
}
/// Returns immediately; repeated requests coalesce by persisted query identity.
pub fn refresh_query(db: Arc<Database>, id: &str, manual: bool) -> Result<(), UsageError> {
    refresh_query_with_app(db, id, manual, None)
}

/// Same as `refresh_query`, optionally notifying the desktop shell on publish
/// (`cliora:usage-updated`, tray refresh, and deduplicated quota/budget alerts).
pub fn refresh_query_with_app(
    db: Arc<Database>,
    id: &str,
    manual: bool,
    app: Option<AppHandle>,
) -> Result<(), UsageError> {
    refresh_with(db, id, manual, app, run_saved)
}
fn run_saved(db: &Database, q: &UsageQuery, execution: String) -> UsageResult {
    let draft = UsageQueryDraft {
        id: Some(q.id.clone()),
        expected_version: Some(q.version),
        config: q.config.clone(),
        credentials: q
            .credentials
            .iter()
            .map(|c| CredentialDraft {
                name: c.name.clone(),
                allowed_origins: c.allowed_origins.clone(),
                value: CredentialUpdate::Keep,
            })
            .collect(),
    };
    let report = test_draft(db, &AppCredentialStore, execution, 0, draft);
    match report {
        Ok(report) => report.runtime.result.unwrap_or_else(|| UsageResult {
            schema_version: 1,
            status: UsageStatus::Failed,
            metrics: vec![],
            errors: vec![report.runtime.error.unwrap_or_else(UsageError::storage)],
        }),
        Err(e) => UsageResult {
            schema_version: 1,
            status: UsageStatus::Failed,
            metrics: vec![],
            errors: vec![e],
        },
    }
}
fn refresh_with(
    db: Arc<Database>,
    id: &str,
    manual: bool,
    app: Option<AppHandle>,
    run: impl FnOnce(&Database, &UsageQuery, String) -> UsageResult + Send + 'static,
) -> Result<(), UsageError> {
    let mut state = flights().lock().map_err(|_| UsageError::storage())?;
    if state.contains_key(id) {
        return Ok(());
    }
    let q = get_query(&db, id)?;
    let cache = db
        .with_connection(|c| read(c, &q))
        .map_err(|_| UsageError::storage())?;
    if !due(&cache, &q, manual, now()) {
        return Ok(());
    }
    // Includes queued saved jobs; helper registry also bounds drafts + saved together.
    if state.len() >= 4 {
        return Err(UsageError::new(
            UsageErrorCode::ResourceLimit,
            UsageStage::Launch,
            "额度查询正在排队，请稍后刷新",
        ));
    }
    let execution = create_test_execution()?;
    state.insert(
        id.into(),
        Flight {
            generation: q.generation,
            execution: execution.clone(),
            cancelled: false,
        },
    );
    let task_id = id.to_owned();
    let spawn = std::thread::Builder::new()
        .name("usage-refresh".into())
        .spawn(move || {
            struct Finish(String);
            impl Drop for Finish {
                fn drop(&mut self) {
                    if let Ok(mut map) = flights().lock() {
                        map.remove(&self.0);
                    }
                }
            }
            let _finish = Finish(task_id);
            let mut result = run(&db, &q, execution.clone());
            let _ = cancel_test_execution(&execution);
            // Serialize cancellation with publication, including after helper EOF.
            let published = if let Ok(state) = flights().lock() {
                if state.get(&q.id).is_some_and(|flight| flight.cancelled) {
                    result = UsageResult {
                        schema_version: 1,
                        status: UsageStatus::Failed,
                        metrics: vec![],
                        errors: vec![UsageError::new(
                            UsageErrorCode::Cancelled,
                            UsageStage::Script,
                            "额度刷新已取消",
                        )],
                    };
                }
                publish(&db, &q, result, !manual).ok().flatten()
            } else {
                None
            };
            // Notify UI, refresh tray, and evaluate alerts strictly outside `flights()` lock.
            if let (Some(app), Some(cache)) = (app, published) {
                notify_after_publish(&app, &db, &q, &cache);
            }
        });
    if spawn.is_err() {
        if let Some(flight) = state.remove(id) {
            let _ = cancel_test_execution(&flight.execution);
        }
        return Err(UsageError::new(
            UsageErrorCode::ResourceLimit,
            UsageStage::Launch,
            "无法启动额度刷新",
        ));
    }
    Ok(())
}

fn notify_after_publish(app: &AppHandle, db: &Database, query: &UsageQuery, cache: &UsageCache) {
    let _ = app.emit(
        "cliora:usage-updated",
        serde_json::json!({ "queryId": query.id }),
    );
    crate::tray::schedule_refresh(app);
    let prefs = db
        .preferences()
        .map(|p| p.notifications)
        .unwrap_or_default();
    if !prefs.enabled || !prefs.quota_alerts_enabled {
        return;
    }
    let samples = list_samples(db, &query.id).unwrap_or_default();
    let current_ts = now();
    let mut alerts = evaluate_quota_alerts_for_cache(query, cache, &samples, &prefs, current_ts);
    alerts.extend(evaluate_budget_alerts(db, &prefs, current_ts));
    for alert in alerts {
        let _ = crate::attention::notify_quota_alert(app, &alert);
    }
}

pub fn scheduler_tick(db: Arc<Database>) -> Result<(), UsageError> {
    scheduler_tick_with_app(db, None)
}

pub fn scheduler_tick_with_app(
    db: Arc<Database>,
    app: Option<AppHandle>,
) -> Result<(), UsageError> {
    for q in list_queries(&db)? {
        if q.config.enabled && q.config.refresh_interval_seconds >= 60 {
            let _ = refresh_query_with_app(db.clone(), &q.id, false, app.clone());
        }
    }
    if let Some(ref app) = app {
        let prefs = db
            .preferences()
            .map(|p| p.notifications)
            .unwrap_or_default();
        if prefs.enabled && prefs.quota_alerts_enabled {
            for alert in evaluate_budget_alerts(&db, &prefs, now()) {
                let _ = crate::attention::notify_quota_alert(app, &alert);
            }
        }
    }
    Ok(())
}

fn query_tool_id(query: &UsageQuery) -> Option<String> {
    match &query.config.program {
        QueryProgram::Official { tool, .. } => Some(tool.clone()),
        _ => None,
    }
}

fn snapshot_age_seconds(snapshot: &UsageSnapshot, now_secs: i64) -> Option<i64> {
    let measured = snapshot.measured_at.as_deref()?;
    let dt = chrono::DateTime::parse_from_rfc3339(measured).ok()?;
    Some(now_secs.saturating_sub(dt.timestamp()))
}

fn is_cache_stale(query: &UsageQuery, cache: &UsageCache, now_secs: i64) -> bool {
    let Some(snapshot) = &cache.success else {
        return true;
    };
    let Some(age) = snapshot_age_seconds(snapshot, now_secs) else {
        return true;
    };
    let ttl = i64::from(query.config.refresh_interval_seconds)
        .saturating_mul(3)
        .max(3600);
    age > ttl
}

/// Linear burn-down extrapolation matching `UsageBurnDown.tsx`.
/// Returns seconds until projected depletion when it occurs before the known
/// reset window; returns `None` if there are fewer than 3 readings in the
/// current non-increasing segment, no consumption, or no known reset time.
pub(crate) fn depletion_before_reset_seconds(
    metric: &UsageMetric,
    samples: &[UsageSample],
    now_secs: i64,
) -> Option<i64> {
    let resets_at = metric.window.as_ref()?.resets_at.as_deref()?;
    let resets_ts = chrono::DateTime::parse_from_rfc3339(resets_at)
        .ok()?
        .timestamp();
    if resets_ts <= now_secs || metric.unlimited {
        return None;
    }
    let mut points: Vec<(i64, f64)> = samples
        .iter()
        .filter_map(|sample| {
            let item = sample
                .snapshot
                .result
                .metrics
                .iter()
                .find(|m| m.id == metric.id)?;
            let value = item.remaining_value()?;
            Some((sample.measured_at, value))
        })
        .collect();
    points.sort_by_key(|(t, _)| *t);
    if points.len() < 3 {
        return None;
    }
    // A rising reading marks a refill/reset; only extrapolate from the latest segment.
    let mut latest_segment: Vec<(i64, f64)> = Vec::new();
    for (t, value) in points {
        if let Some(&(_, prev)) = latest_segment.last() {
            if value > prev {
                latest_segment.clear();
            }
        }
        latest_segment.push((t, value));
    }
    if latest_segment.len() < 3 {
        return None;
    }
    let (first_t, first_val) = *latest_segment.first()?;
    let (last_t, last_val) = *latest_segment.last()?;
    let elapsed = (last_t - first_t) as f64;
    let consumed = first_val - last_val;
    if elapsed <= 0.0 || consumed <= 0.0 || last_val <= 0.0 {
        return None;
    }
    let rate_per_sec = consumed / elapsed;
    let depletion_ts = (last_t as f64 + last_val / rate_per_sec).floor() as i64;
    if depletion_ts > now_secs && depletion_ts < resets_ts {
        Some(depletion_ts - now_secs)
    } else {
        None
    }
}

fn format_eta_zh(seconds: i64) -> String {
    let mins = ((seconds.max(60) + 59) / 60) as u64;
    let days = mins / 1440;
    let hours = (mins % 1440) / 60;
    let rem_mins = mins % 60;
    if days > 0 {
        if hours > 0 {
            format!("{days} 天 {hours} 小时")
        } else {
            format!("{days} 天")
        }
    } else if hours > 0 {
        if rem_mins > 0 {
            format!("{hours} 小时 {rem_mins} 分钟")
        } else {
            format!("{hours} 小时")
        }
    } else {
        format!("{mins} 分钟")
    }
}

/// Evaluates low-remaining and projected-depletion alerts for one cached query.
/// Missing data, authentication/permission failures, query errors, failed
/// snapshots, and stale snapshots NEVER trigger a false 0% alert.
pub(crate) fn evaluate_quota_alerts_for_cache(
    query: &UsageQuery,
    cache: &UsageCache,
    samples: &[UsageSample],
    prefs: &NotificationPreferences,
    now_secs: i64,
) -> Vec<QuotaAlert> {
    if !prefs.quota_alerts_enabled || !query.config.enabled {
        return Vec::new();
    }
    if cache.auth_paused || !cache.errors.is_empty() {
        return Vec::new();
    }
    let Some(snapshot) = &cache.success else {
        return Vec::new();
    };
    if snapshot.result.status == UsageStatus::Failed || is_cache_stale(query, cache, now_secs) {
        return Vec::new();
    }

    let tool_id = query_tool_id(query);
    let profile_id = query.config.identity.profile_id.clone();
    let day_bucket = chrono::DateTime::from_timestamp(now_secs, 0)
        .map(|dt| dt.format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| "unknown".into());
    let mut alerts = Vec::new();

    for metric in &snapshot.result.metrics {
        let period_key = metric
            .window
            .as_ref()
            .and_then(|w| w.resets_at.as_deref())
            .unwrap_or(&day_bucket);

        if let Some(remaining_pct) = metric.remaining_percent() {
            if prefs.quota_low_threshold_pct > 0
                && remaining_pct <= f64::from(prefs.quota_low_threshold_pct)
            {
                let rounded = remaining_pct.round() as i64;
                let severity = if remaining_pct <= 5.0 {
                    "critical"
                } else {
                    "warning"
                };
                alerts.push(QuotaAlert {
                    key: format!("quota:low:{}:{}:{}", query.id, metric.id, period_key),
                    kind: "low_remaining".into(),
                    severity: severity.into(),
                    query_id: Some(query.id.clone()),
                    tool_id: tool_id.clone(),
                    profile_id: profile_id.clone(),
                    title: format!("{} · 额度余量偏低", query.config.label),
                    detail: format!(
                        "{} 当前剩余约 {}%（低于提醒阈值 {}%）",
                        metric.label, rounded, prefs.quota_low_threshold_pct
                    ),
                    remaining_pct: Some(remaining_pct),
                    created_at: now_secs,
                });
            }
        }

        if prefs.quota_depletion_alert {
            if let Some(eta_secs) = depletion_before_reset_seconds(metric, samples, now_secs) {
                alerts.push(QuotaAlert {
                    key: format!("quota:depletion:{}:{}:{}", query.id, metric.id, period_key),
                    kind: "depletion_risk".into(),
                    severity: "warning".into(),
                    query_id: Some(query.id.clone()),
                    tool_id: tool_id.clone(),
                    profile_id: profile_id.clone(),
                    title: format!("{} · 预计在重置前耗尽", query.config.label),
                    detail: format!(
                        "按当前消耗速率，{} 预计约 {} 后耗尽（早于下次重置）",
                        metric.label,
                        format_eta_zh(eta_secs)
                    ),
                    remaining_pct: metric.remaining_percent(),
                    created_at: now_secs,
                });
            }
        }
    }

    alerts
}

/// Evaluates daily and monthly estimated USD spending budgets from local
/// `history_usage` statistics. Unpriced usage (`None`) never triggers alerts.
pub(crate) fn evaluate_budget_alerts(
    db: &Database,
    prefs: &NotificationPreferences,
    now_secs: i64,
) -> Vec<QuotaAlert> {
    if !prefs.quota_alerts_enabled {
        return Vec::new();
    }
    if prefs.daily_cost_budget_usd.is_none() && prefs.monthly_cost_budget_usd.is_none() {
        return Vec::new();
    }
    let Some(local_now) = Local.timestamp_opt(now_secs, 0).single() else {
        return Vec::new();
    };
    let end_ms = now_secs.saturating_mul(1000).saturating_add(1000);
    let mut alerts = Vec::new();

    if let Some(daily_budget) = prefs.daily_cost_budget_usd.filter(|b| b.is_finite() && *b > 0.0) {
        if let Some(day_start) = local_now
            .date_naive()
            .and_hms_opt(0, 0, 0)
            .and_then(|dt| Local.from_local_datetime(&dt).earliest())
        {
            let filter = crate::history::HistoryFilter {
                from_ms: Some(day_start.timestamp_millis()),
                to_ms: Some(end_ms),
                ..Default::default()
            };
            if let Ok(report) = crate::history::usage_report(db, &filter) {
                if let Some(spent) = report.totals.cost.or(report.totals.native_cost_usd) {
                    if spent >= daily_budget {
                        let day_key = local_now.format("%Y-%m-%d").to_string();
                        alerts.push(QuotaAlert {
                            key: format!("budget:daily:{day_key}"),
                            kind: "daily_budget".into(),
                            severity: "warning".into(),
                            query_id: None,
                            tool_id: None,
                            profile_id: None,
                            title: "今日估算费用已达预算上限".into(),
                            detail: format!(
                                "今日估算花费约 ${spent:.2}（上限 ${daily_budget:.2}，基于本地记录估算）"
                            ),
                            remaining_pct: None,
                            created_at: now_secs,
                        });
                    }
                }
            }
        }
    }

    if let Some(monthly_budget) = prefs
        .monthly_cost_budget_usd
        .filter(|b| b.is_finite() && *b > 0.0)
    {
        if let Some(month_start) = chrono::NaiveDate::from_ymd_opt(local_now.year(), local_now.month(), 1)
            .and_then(|d| d.and_hms_opt(0, 0, 0))
            .and_then(|dt| Local.from_local_datetime(&dt).earliest())
        {
            let filter = crate::history::HistoryFilter {
                from_ms: Some(month_start.timestamp_millis()),
                to_ms: Some(end_ms),
                ..Default::default()
            };
            if let Ok(report) = crate::history::usage_report(db, &filter) {
                if let Some(spent) = report.totals.cost.or(report.totals.native_cost_usd) {
                    if spent >= monthly_budget {
                        let month_key = local_now.format("%Y-%m").to_string();
                        alerts.push(QuotaAlert {
                            key: format!("budget:monthly:{month_key}"),
                            kind: "monthly_budget".into(),
                            severity: "warning".into(),
                            query_id: None,
                            tool_id: None,
                            profile_id: None,
                            title: "本月估算费用已达预算上限".into(),
                            detail: format!(
                                "本月估算花费约 ${spent:.2}（上限 ${monthly_budget:.2}，基于本地记录估算）"
                            ),
                            remaining_pct: None,
                            created_at: now_secs,
                        });
                    }
                }
            }
        }
    }

    alerts
}

/// Evaluates all current quota and budget alerts across saved queries.
pub fn evaluate_all_alerts(db: &Database) -> Result<Vec<QuotaAlert>, UsageError> {
    let prefs = db
        .preferences()
        .map(|p| p.notifications)
        .unwrap_or_default();
    let current_ts = now();
    let queries = list_queries(db)?;
    let caches = list_cache(db)?;
    let cache_map: HashMap<String, UsageCache> = caches
        .into_iter()
        .map(|c| (c.query_id.clone(), c))
        .collect();
    let mut alerts = Vec::new();
    for query in &queries {
        if let Some(cache) = cache_map.get(&query.id) {
            let samples = list_samples(db, &query.id).unwrap_or_default();
            alerts.extend(evaluate_quota_alerts_for_cache(
                query, cache, &samples, &prefs, current_ts,
            ));
        }
    }
    alerts.extend(evaluate_budget_alerts(db, &prefs, current_ts));
    Ok(alerts)
}

/// Builds concise active quota summaries directly on an existing SQLite
/// connection (used by `tray.rs` Stage 1 to avoid opening a second connection).
/// Missing, errored, auth-paused, or stale caches are NEVER formatted as `0%`.
pub fn tray_quota_summaries_in_conn(
    conn: &rusqlite::Connection,
    active_profile_ids: &HashSet<String>,
    managed_tools: &HashSet<String>,
    low_threshold_pct: u8,
    now_secs: i64,
) -> Result<Vec<TrayQuotaSummary>, String> {
    let mut stmt = conn
        .prepare("SELECT id, version, generation, data FROM usage_queries ORDER BY id ASC")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, u32>(1)?,
                row.get::<_, u32>(2)?,
                row.get::<_, String>(3)?,
            ))
        })
        .map_err(|e| e.to_string())?;

    let mut queries = Vec::new();
    for row in rows {
        let (id, version, generation, data) = row.map_err(|e| e.to_string())?;
        let Ok(config) = serde_json::from_str::<QueryConfig>(&data) else {
            continue;
        };
        if !config.enabled {
            continue;
        }
        queries.push(UsageQuery {
            id,
            version,
            generation,
            config,
            credentials: Vec::new(),
        });
    }

    let mut summaries = Vec::new();
    for query in queries {
        let tool_id = query_tool_id(&query);
        let profile_id = query.config.identity.profile_id.clone();

        // Include queries linked to an active global profile, or official queries
        // for managed tools, or standalone enabled builtin queries.
        let relevant = match (&profile_id, &tool_id) {
            (Some(pid), _) => active_profile_ids.is_empty() || active_profile_ids.contains(pid),
            (None, Some(tid)) => managed_tools.is_empty() || managed_tools.contains(tid),
            (None, None) => true,
        };
        if !relevant {
            continue;
        }

        let cache = read(conn, &query)?;
        let summary = if cache.auth_paused {
            TrayQuotaSummary {
                query_id: query.id,
                label: query.config.label.clone(),
                tool_id,
                profile_id,
                status: "error".into(),
                remaining_pct: None,
                resets_at: None,
                display_text: format!("{} · 额度需重新认证", query.config.label),
            }
        } else if !cache.errors.is_empty() {
            TrayQuotaSummary {
                query_id: query.id,
                label: query.config.label.clone(),
                tool_id,
                profile_id,
                status: "error".into(),
                remaining_pct: None,
                resets_at: None,
                display_text: format!("{} · 额度刷新失败", query.config.label),
            }
        } else if let Some(snapshot) = &cache.success {
            if snapshot.result.status == UsageStatus::Failed {
                TrayQuotaSummary {
                    query_id: query.id,
                    label: query.config.label.clone(),
                    tool_id,
                    profile_id,
                    status: "error".into(),
                    remaining_pct: None,
                    resets_at: None,
                    display_text: format!("{} · 额度不可用", query.config.label),
                }
            } else if is_cache_stale(&query, &cache, now_secs) {
                TrayQuotaSummary {
                    query_id: query.id,
                    label: query.config.label.clone(),
                    tool_id,
                    profile_id,
                    status: "stale".into(),
                    remaining_pct: None,
                    resets_at: None,
                    display_text: format!("{} · 额度数据已过期", query.config.label),
                }
            } else {
                let best_metric = snapshot
                    .result
                    .metrics
                    .iter()
                    .filter_map(|m| Some((m, m.remaining_percent()?)))
                    .min_by(|a, b| a.1.total_cmp(&b.1));
                match best_metric {
                    Some((metric, remaining_pct)) => {
                        let rounded = remaining_pct.round() as i64;
                        let is_low = low_threshold_pct > 0
                            && remaining_pct <= f64::from(low_threshold_pct);
                        let status = if is_low { "low" } else { "ok" };
                        let display_text = if is_low {
                            format!("{} · 剩余 {rounded}%（偏低）", query.config.label)
                        } else {
                            format!("{} · 剩余 {rounded}%", query.config.label)
                        };
                        TrayQuotaSummary {
                            query_id: query.id,
                            label: query.config.label.clone(),
                            tool_id,
                            profile_id,
                            status: status.into(),
                            remaining_pct: Some(remaining_pct),
                            resets_at: metric.window.as_ref().and_then(|w| w.resets_at.clone()),
                            display_text,
                        }
                    }
                    None => TrayQuotaSummary {
                        query_id: query.id,
                        label: query.config.label.clone(),
                        tool_id,
                        profile_id,
                        status: "unknown".into(),
                        remaining_pct: None,
                        resets_at: None,
                        display_text: format!("{} · 额度未知", query.config.label),
                    },
                }
            }
        } else {
            continue;
        };
        summaries.push(summary);
    }

    // Surface low-remaining and errored items first in the tray.
    summaries.sort_by_key(|item| match item.status.as_str() {
        "low" | "depletion_risk" => 0,
        "error" => 1,
        "stale" => 2,
        "ok" => 3,
        _ => 4,
    });
    Ok(summaries)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn sample_query(id: &str, label: &str) -> UsageQuery {
        UsageQuery {
            id: id.into(),
            version: 1,
            generation: 1,
            config: QueryConfig {
                schema_version: USAGE_SCHEMA_VERSION,
                label: label.into(),
                site: "https://example.com".into(),
                identity: QueryIdentity {
                    account_id: None,
                    context_id: None,
                    profile_id: Some("prof-1".into()),
                    subject: UsageSubject::Plan,
                    subject_id: None,
                },
                program: QueryProgram::Official {
                    tool: "codex".into(),
                    adapter_version: 1,
                },
                parameters: Default::default(),
                targets: Vec::new(),
                enabled: true,
                refresh_interval_seconds: 300,
            },
            credentials: Vec::new(),
        }
    }

    fn metric_with_remaining(id: &str, remaining: Option<f64>, total: Option<f64>, resets_at: Option<&str>) -> UsageMetric {
        UsageMetric {
            id: id.into(),
            label: "5 小时窗口".into(),
            subject: UsageSubject::Plan,
            subject_id: None,
            unit: UsageUnit::Credits,
            used: remaining.zip(total).map(|(r, t)| t - r),
            remaining,
            total,
            source_percent: None,
            unlimited: false,
            expires_at: None,
            never_expires: false,
            window: resets_at.map(|ts| UsageWindow {
                duration_seconds: Some(18_000),
                resets_at: Some(ts.into()),
                recovery: RecoveryKind::Fixed,
            }),
            missing_reason: if remaining.is_none() && total.is_none() {
                Some("missing".into())
            } else {
                None
            },
        }
    }

    fn fresh_cache(q: &UsageQuery, metrics: Vec<UsageMetric>, now_ts: i64) -> UsageCache {
        let iso = chrono::DateTime::from_timestamp(now_ts, 0)
            .unwrap()
            .to_rfc3339();
        UsageCache {
            query_id: q.id.clone(),
            generation: q.generation,
            success: Some(UsageSnapshot {
                execution: UsageExecution::Saved {
                    query_id: q.id.clone(),
                    generation: q.generation,
                    identity: q.config.identity.clone(),
                },
                source: "native:codex:1".into(),
                attempted_at: iso.clone(),
                measured_at: Some(iso),
                result: UsageResult {
                    schema_version: USAGE_SCHEMA_VERSION,
                    status: UsageStatus::Success,
                    metrics,
                    errors: Vec::new(),
                },
            }),
            attempted_at: None,
            errors: Vec::new(),
            next_allowed_at: 0,
            next_auto_at: 0,
            failures: 0,
            auth_paused: false,
            refreshing: false,
        }
    }

    #[test]
    fn low_remaining_alerts_fire_at_threshold_and_never_false_zero_on_missing_auth_error_or_stale() {
        let now_ts = 1_750_000_000i64;
        let reset_iso = chrono::DateTime::from_timestamp(now_ts + 7200, 0)
            .unwrap()
            .to_rfc3339();
        let q = sample_query("q-low", "Codex Pro");
        let prefs = NotificationPreferences {
            quota_alerts_enabled: true,
            quota_low_threshold_pct: 20,
            quota_depletion_alert: true,
            ..Default::default()
        };

        // 15% remaining -> triggers low_remaining alert
        let low_cache = fresh_cache(&q, vec![metric_with_remaining("m1", Some(15.0), Some(100.0), Some(&reset_iso))], now_ts);
        let alerts = evaluate_quota_alerts_for_cache(&q, &low_cache, &[], &prefs, now_ts);
        assert_eq!(alerts.len(), 1);
        assert_eq!(alerts[0].kind, "low_remaining");
        assert!(alerts[0].key.contains(&reset_iso));

        // Missing numeric reading -> NEVER reported as 0%
        let missing_cache = fresh_cache(&q, vec![metric_with_remaining("m1", None, None, Some(&reset_iso))], now_ts);
        assert!(evaluate_quota_alerts_for_cache(&q, &missing_cache, &[], &prefs, now_ts).is_empty());

        // Auth paused -> NEVER triggers low alert even if stale cache was low
        let mut auth_err = low_cache.clone();
        auth_err.auth_paused = true;
        auth_err.errors.push(UsageError::new(
            UsageErrorCode::Authentication,
            UsageStage::Http,
            "401",
        ));
        assert!(evaluate_quota_alerts_for_cache(&q, &auth_err, &[], &prefs, now_ts).is_empty());

        // Stale cache (2 hours old while refresh_interval_seconds=300 -> TTL 3600s) -> NEVER triggers
        let stale_cache = fresh_cache(
            &q,
            vec![metric_with_remaining("m1", Some(10.0), Some(100.0), Some(&reset_iso))],
            now_ts - 7200,
        );
        assert!(evaluate_quota_alerts_for_cache(&q, &stale_cache, &[], &prefs, now_ts).is_empty());
    }

    #[test]
    fn projected_depletion_before_reset_detects_fast_burndown_and_resets_segments() {
        let now_ts = 1_750_000_000i64;
        let reset_iso = chrono::DateTime::from_timestamp(now_ts + 3600, 0)
            .unwrap()
            .to_rfc3339();
        let q = sample_query("q-burn", "Claude Max");
        let m = metric_with_remaining("m1", Some(40.0), Some(100.0), Some(&reset_iso));

        // Consuming 30 units per 600s -> 40 remaining depletes in ~800s (< 3600s reset!)
        let make_sample = |t: i64, rem: f64| UsageSample {
            query_id: q.id.clone(),
            measured_at: t,
            snapshot: fresh_cache(&q, vec![metric_with_remaining("m1", Some(rem), Some(100.0), Some(&reset_iso))], t)
                .success
                .unwrap(),
        };
        let samples = vec![
            make_sample(now_ts - 1800, 10.0), // earlier cycle before refill
            make_sample(now_ts - 1200, 100.0), // refill starts new segment
            make_sample(now_ts - 600, 70.0),
            make_sample(now_ts, 40.0),
        ];

        let eta = depletion_before_reset_seconds(&m, &samples, now_ts).expect("depletion eta");
        assert!(eta > 600 && eta < 1000, "unexpected eta {eta}");

        let prefs = NotificationPreferences {
            quota_alerts_enabled: true,
            quota_low_threshold_pct: 20, // 40% is above 20% low threshold
            quota_depletion_alert: true,
            ..Default::default()
        };
        let cache = fresh_cache(&q, vec![m], now_ts);
        let alerts = evaluate_quota_alerts_for_cache(&q, &cache, &samples, &prefs, now_ts);
        assert_eq!(alerts.len(), 1);
        assert_eq!(alerts[0].kind, "depletion_risk");
    }

    #[test]
    fn tray_quota_summaries_in_conn_never_shows_zero_for_auth_error_or_stale() {
        let now_ts = 1_750_000_000i64;
        let db = Database::open(Path::new(":memory:")).unwrap();
        let q_ok = sample_query("q-ok", "Codex Pro");
        let mut q_err = sample_query("q-err", "Claude Max");
        q_err.config.identity.profile_id = Some("prof-2".into());

        let c_ok = fresh_cache(&q_ok, vec![metric_with_remaining("m1", Some(15.0), Some(100.0), None)], now_ts);
        let mut c_err = fresh_cache(&q_err, vec![metric_with_remaining("m1", Some(50.0), Some(100.0), None)], now_ts);
        c_err.auth_paused = true;

        db.with_connection(|conn| {
            for (q, c) in [(&q_ok, &c_ok), (&q_err, &c_err)] {
                conn.execute(
                    "INSERT INTO usage_queries(id, version, generation, data) VALUES (?1, ?2, ?3, ?4)",
                    params![q.id, q.version, q.generation, serde_json::to_string(&q.config).unwrap()],
                )
                .map_err(|e| e.to_string())?;
                write(conn, c)?;
            }
            let active = HashSet::from(["prof-1".to_owned(), "prof-2".to_owned()]);
            let managed = HashSet::from(["codex".to_owned()]);
            let summaries = tray_quota_summaries_in_conn(conn, &active, &managed, 20, now_ts)?;
            assert_eq!(summaries.len(), 2);
            assert_eq!(summaries[0].status, "low");
            assert_eq!(summaries[0].remaining_pct, Some(15.0));
            assert!(summaries[0].display_text.contains("15%"));

            assert_eq!(summaries[1].status, "error");
            assert_eq!(summaries[1].remaining_pct, None);
            assert!(!summaries[1].display_text.contains("0%"));
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn attention_quota_alert_dedup_and_dnd_rules() {
        let state = crate::attention::AttentionState::default();
        assert!(state.record_quota_alert("quota:low:q1:m1:2026-12-31").unwrap());
        assert!(!state.record_quota_alert("quota:low:q1:m1:2026-12-31").unwrap());
        assert!(state.record_quota_alert("quota:low:q1:m1:2027-01-01").unwrap());

        let dnd_prefs = NotificationPreferences {
            dnd_enabled: true,
            dnd_start: "22:00".into(),
            dnd_end: "08:00".into(),
            ..Default::default()
        };
        assert!(crate::attention::within_dnd(
            &dnd_prefs,
            chrono::NaiveTime::from_hms_opt(23, 30, 0).unwrap()
        ));
        assert!(!crate::attention::within_dnd(
            &dnd_prefs,
            chrono::NaiveTime::from_hms_opt(12, 0, 0).unwrap()
        ));
    }

    #[test]
    fn budget_alerts_fire_only_when_priced_spend_reaches_budget_and_skip_unpriced() {
        let now_ts = chrono::Utc::now().timestamp();
        let now_ms = now_ts * 1000;
        let db = Database::open(Path::new(":memory:")).unwrap();

        // Insert a session and unpriced usage first -> must NOT trigger budget alert.
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO history_sessions (
                    id, tool, source_key, source_path, source_fingerprint, title,
                    started_at, updated_at, messages_json, usage_json, message_count, usage_count, partial
                 ) VALUES ('s1', 'codex', 'k1', '/tmp/s1', 'fp1', 'Test', ?1, ?1, '[]', '[]', 0, 1, 0)",
                params![now_ms],
            )
            .map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO history_usage (
                    session_id, event_id, tool, model, timestamp, input, output,
                    cache_read, cache_write, input_includes_cache, native_cost_usd
                 ) VALUES ('s1', 'e1', 'codex', 'unpriced-model', ?1, 1000, 1000, 0, 0, 0, NULL)",
                params![now_ms],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
        .unwrap();

        let prefs = NotificationPreferences {
            quota_alerts_enabled: true,
            daily_cost_budget_usd: Some(5.0),
            monthly_cost_budget_usd: Some(10.0),
            ..Default::default()
        };
        assert!(evaluate_budget_alerts(&db, &prefs, now_ts).is_empty());

        // Now add native_cost_usd = 12.50 -> triggers both daily ($5) and monthly ($10) alerts.
        db.with_connection(|conn| {
            conn.execute(
                "UPDATE history_usage SET native_cost_usd = 12.50 WHERE session_id = 's1' AND event_id = 'e1'",
                [],
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
        })
        .unwrap();

        let alerts = evaluate_budget_alerts(&db, &prefs, now_ts);
        assert_eq!(alerts.len(), 2);
        assert!(alerts.iter().any(|a| a.kind == "daily_budget"));
        assert!(alerts.iter().any(|a| a.kind == "monthly_budget"));
    }
}
