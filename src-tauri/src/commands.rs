use crate::adapters::{self, AdapterCatalog, PublishedDescriptor, UnknownAdapterRecord};
use base64::Engine;
use std::path::Path;
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::credentials::{AppCredentialStore, CredentialStore};
use crate::database::{Database, OpenError};
use crate::domain::{Bootstrap, CliId, Theme};
use crate::native::{
    adapter::{self, Scope, ToolProbe},
    apply::{self, AppliedBinding},
    intake::{self, NativeInspection},
    models::{self, ModelDirectory},
    profile::{self, CommonConfig, Connection, NativeProfile, RegisteredCommon, RegisteredProfile},
    transaction::{self, ApplyOutcome},
};
use crate::resources::rules;
use crate::{history, launch, library, portable, projects, resources};

#[tauri::command]
pub async fn scan_native_agents(
    app: AppHandle,
    target: resources::plugins::PluginTarget,
) -> Result<resources::agents::AgentSnapshot, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        resources::agents::scan(&db, &home()?, &target).map_err(native_error)
    })
    .await
}
#[tauri::command]
pub async fn operate_native_agent(
    app: AppHandle,
    request: resources::agents::AgentRequest,
) -> Result<resources::agents::AgentResult, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        resources::agents::operate(&db, &AppCredentialStore, &home()?, &request)
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn scan_native_plugins(
    app: AppHandle,
    target: resources::plugins::PluginTarget,
) -> Result<resources::plugins::PluginSnapshot, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        resources::plugins::scan(&db, &home()?, &target).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn preview_native_plugins(
    app: AppHandle,
    target: resources::plugins::PluginTarget,
) -> Result<Option<resources::plugins::PluginSnapshot>, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        resources::plugins::preview(&db, &home()?, &target).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn operate_native_plugin(
    app: AppHandle,
    request: resources::plugins::PluginRequest,
) -> Result<resources::plugins::PluginResult, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        resources::plugins::operate(&db, &AppCredentialStore, &home()?, &request)
            .map_err(native_error)
    })
    .await
}

/// Names what a plugin bundles. Read-only; resolved against a fresh scan of the target.
#[tauri::command]
pub async fn inspect_native_plugin(
    app: AppHandle,
    target: resources::plugins::PluginTarget,
    plugin_id: String,
) -> Result<resources::plugin_contents::PluginContents, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        resources::plugin_contents::inspect(&db, &home()?, &target, &plugin_id).map_err(native_error)
    })
    .await
}

/// Text of one file inside the plugin's root or declared resources.
#[tauri::command]
pub async fn read_native_plugin_file(
    app: AppHandle,
    target: resources::plugins::PluginTarget,
    plugin_id: String,
    path: String,
) -> Result<resources::plugin_contents::PluginFile, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        resources::plugin_contents::read_file(&db, &home()?, &target, &plugin_id, &path).map_err(native_error)
    })
    .await
}

/// Shows the plugin folder, or a file inside it, in the system file manager.
#[tauri::command]
pub async fn reveal_native_plugin_path(
    app: AppHandle,
    target: resources::plugins::PluginTarget,
    plugin_id: String,
    path: Option<String>,
) -> Result<(), ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        let location = resources::plugin_contents::locate(&db, &home()?, &target, &plugin_id, path.as_deref()).map_err(native_error)?;
        tauri_plugin_opener::reveal_item_in_dir(&location).map_err(|error| native_error(format!("无法在文件管理器中显示：{error}")))
    })
    .await
}

/// Saves an adapter-declared editable plugin resource file (the agy
/// plugin-root hooks.json): validated against the adapter's schema contract
/// first, then applied by the shared transaction service (baseline conflict
/// detection + encrypted backup). Read-only plugins and undeclared resources
/// are refused with the original file unchanged.
#[tauri::command]
pub async fn save_native_plugin_file(
    app: AppHandle,
    target: resources::plugins::PluginTarget,
    plugin_id: String,
    path: String,
    original: String,
    edited: String,
) -> Result<crate::native::transaction::ApplyOutcome, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        let home = home()?;
        let project = resources::plugins::project(&target).map_err(native_error)?;
        // Same identity and install-line basis as every other plugin write.
        let registry = adapters::Registry::builtins();
        let custom = registered_tool_path(&db, &target.tool_id).map_err(native_error)?;
        let probe = adapter::probe_registered(
            &registry,
            &target.tool_id,
            custom.as_deref(),
            &home,
            project.as_deref(),
            target.scope,
        )
        .map_err(native_error)?;
        if probe.native_writes.state != "supported" {
            return Err(native_error(probe.native_writes.reason.into()));
        }
        let version = probe
            .installations
            .iter()
            .find(|item| Some(&item.path) == probe.selected_path.as_ref())
            .and_then(|item| item.version.clone())
            .ok_or_else(|| native_error("未确认 CLI 版本".into()))?;
        resources::plugin_contents::save_file(
            &db,
            &AppCredentialStore,
            &home,
            &target,
            &plugin_id,
            &path,
            &original,
            &edited,
            &version,
        )
        .map_err(native_error)
    })
    .await
}
use std::path::PathBuf;

#[derive(Default)]
pub struct AppState {
    database: Mutex<Option<Arc<Database>>>,
    portable_draft: Mutex<Option<portable::ImportDraft>>,
    workspace: crate::native::workspace::DraftSessions,
    /// 内存态审查关联：按 reviewId 记录 session、worktree 与最新状态，不持久化。
    reviews: crate::twiglane::ReviewRegistry,
    /// 已接收的审阅意见批次：只存在运行期，重启后来源失效，不自动消费或发送。
    feedback: crate::twiglane::feedback::FeedbackStore,
    /// The running secret broker owns the per-user IPC address for this process.
    broker: Mutex<Option<crate::secrets::ipc::Broker>>,
}

async fn usage_blocking<T: Send + 'static>(
    app: AppHandle,
    operation: impl FnOnce(&Database) -> Result<T, crate::usage::UsageError> + Send + 'static,
) -> Result<T, crate::usage::UsageError> {
    use crate::usage::{UsageError, UsageErrorCode, UsageStage};
    let db = opened_database(&app).await.map_err(|_| UsageError::storage())?;
    tauri::async_runtime::spawn_blocking(move || operation(&db))
        .await
        .map_err(|_| {
            UsageError::new(
                UsageErrorCode::Storage,
                UsageStage::Storage,
                "额度查询后台操作中断",
            )
        })?
}

#[tauri::command]
pub fn account_capabilities() -> Vec<crate::accounts::AccountCapability> {
    adapters::accounts::capabilities()
}

#[tauri::command]
pub async fn discover_native_logins(
    app: AppHandle,
    include_quota: Option<bool>,
    tool_id: String,
) -> Result<crate::accounts::NativeLoginSnapshot, ApiError> {
    let db = opened_database(&app).await?;
    let home = home()?;
    blocking(move || {
        crate::accounts::discovery::discover_current(&db, &home, &tool_id, include_quota.unwrap_or(false))
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn adopt_native_account(
    app: AppHandle,
    tool_id: String,
    label: String,
) -> Result<crate::accounts::AuthAccount, ApiError> {
    let db = opened_database(&app).await?;
    let home = dirs::home_dir().ok_or_else(|| native_error("无法定位用户目录".into()))?;
    blocking(move || {
        crate::accounts::adopt_native(&db, &home, &tool_id, &label).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn adopt_native_codex_account(
    app: AppHandle,
    label: String,
) -> Result<crate::accounts::AuthAccount, ApiError> {
    let db = opened_database(&app).await?;
    let home = dirs::home_dir().ok_or_else(|| native_error("无法定位用户目录".into()))?;
    blocking(move || crate::accounts::adopt_codex(&db, &home, &label).map_err(native_error)).await
}

#[tauri::command]
pub async fn list_accounts(app: AppHandle) -> Result<Vec<crate::accounts::AuthAccount>, ApiError> {
    let db = opened_database(&app).await?;
    let home = dirs::home_dir();
    blocking(move || {
        let accounts = crate::accounts::list(&db).map_err(native_error)?;
        if let Some(home) = home {
            crate::accounts::recover_completed_login(&db, &home, &accounts);
            let accounts = crate::accounts::list(&db).map_err(native_error)?;
            crate::accounts::resume_pending(&db, &home, &accounts);
            return Ok(accounts);
        }
        Ok(accounts)
    })
    .await
}

#[tauri::command]
pub async fn account_impact(
    app: AppHandle,
    id: String,
) -> Result<crate::accounts::AccountImpact, ApiError> {
    let db = opened_database(&app).await?;
    blocking(move || crate::accounts::impact(&db, &id).map_err(native_error)).await
}

#[tauri::command]
pub async fn create_account(
    app: AppHandle,
    tool_id: String,
    label: String,
) -> Result<crate::accounts::AuthAccount, ApiError> {
    let db = opened_database(&app).await?;
    blocking(move || crate::accounts::create(&db, &tool_id, &label).map_err(native_error)).await
}

#[tauri::command]
pub async fn rename_account(
    app: AppHandle,
    id: String,
    expected_version: u32,
    label: String,
) -> Result<crate::accounts::AuthAccount, ApiError> {
    let db = opened_database(&app).await?;
    blocking(move || {
        crate::accounts::rename(&db, &id, expected_version, &label).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn start_account_login(
    app: AppHandle,
    id: String,
    expected_version: u32,
    method: String,
) -> Result<crate::accounts::AuthAccount, ApiError> {
    let db = opened_database(&app).await?;
    let base = app
        .path()
        .app_data_dir()
        .map_err(|_| native_error("无法定位账号数据目录".into()))?;
    let home = dirs::home_dir().ok_or_else(|| native_error("无法定位用户目录".into()))?;
    blocking(move || {
        crate::accounts::start_login(db, &base, &home, &id, expected_version, &method)
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn cancel_account_login(
    app: AppHandle,
    id: String,
    attempt_id: String,
) -> Result<crate::accounts::AuthAccount, ApiError> {
    let db = opened_database(&app).await?;
    blocking(move || crate::accounts::cancel(&db, &id, &attempt_id, false).map_err(native_error))
        .await
}

#[tauri::command]
pub async fn check_account(
    app: AppHandle,
    id: String,
) -> Result<crate::accounts::AuthAccount, ApiError> {
    let db = opened_database(&app).await?;
    let home = dirs::home_dir().ok_or_else(|| native_error("无法定位用户目录".into()))?;
    blocking(move || crate::accounts::check(&db, &home, &id).map_err(native_error)).await
}

#[tauri::command]
pub async fn logout_account(
    app: AppHandle,
    id: String,
    expected_version: u32,
) -> Result<crate::accounts::AuthAccount, ApiError> {
    let db = opened_database(&app).await?;
    let home = dirs::home_dir().ok_or_else(|| native_error("无法定位用户目录".into()))?;
    blocking(move || {
        crate::accounts::logout(db, &home, &id, expected_version).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub fn usage_presets() -> Vec<crate::usage::UsagePreset> {
    crate::usage::usage_presets()
}

#[tauri::command]
pub async fn ensure_profile_usage(
    app: AppHandle,
    profile_id: String,
    expected_profile_version: u64,
) -> Result<Option<crate::usage::UsageQuery>, crate::usage::UsageError> {
    usage_blocking(app, move |db| {
        crate::usage::ensure_profile_query(
            db,
            &AppCredentialStore,
            &profile_id,
            expected_profile_version,
        )
    })
    .await
}

#[tauri::command]
pub async fn delete_account(
    app: AppHandle,
    id: String,
    expected_version: u32,
) -> Result<(), ApiError> {
    let db = opened_database(&app).await?;
    blocking(move || crate::accounts::delete(&db, &id, expected_version).map_err(native_error))
        .await
}

#[tauri::command]
pub async fn open_account_login_link(
    app: AppHandle,
    id: String,
    attempt_id: String,
) -> Result<(), ApiError> {
    let db = opened_database(&app).await?;
    blocking(move || {
        let value =
            crate::accounts::native::login_url(&db, &id, &attempt_id).map_err(native_error)?;
        crate::external::open(&app, &value).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub fn usage_builtin_script(
    config: crate::usage::QueryConfig,
) -> Result<String, crate::usage::UsageError> {
    crate::usage::builtin_script(&config)
}

#[tauri::command]
pub async fn list_usage_cache(
    app: AppHandle,
) -> Result<Vec<crate::usage::UsageCache>, crate::usage::UsageError> {
    usage_blocking(app, crate::usage::list_cache).await
}

#[tauri::command]
pub async fn list_usage_samples(
    app: AppHandle,
    query_id: String,
) -> Result<Vec<crate::usage::UsageSample>, crate::usage::UsageError> {
    usage_blocking(app, move |db| crate::usage::list_samples(db, &query_id)).await
}

#[tauri::command]
pub async fn refresh_usage_query(
    app: AppHandle,
    id: String,
    wait_for_completion: Option<bool>,
) -> Result<(), crate::usage::UsageError> {
    let db = opened_database(&app).await.map_err(|_| crate::usage::UsageError::storage())?;
    let app_handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if wait_for_completion == Some(true) {
            crate::usage::refresh_and_wait(db, &id, app_handle)
        } else {
            crate::usage::refresh_query_with_app(db, &id, true, Some(app_handle))
        }
    })
    .await
    .map_err(|_| crate::usage::UsageError::storage())?
}

#[tauri::command]
pub async fn cancel_usage_refresh(id: String) -> Result<(), crate::usage::UsageError> {
    // A publication may hold the flight registry lock.
    tauri::async_runtime::spawn_blocking(move || crate::usage::cancel_refresh(&id))
        .await
        .map_err(|_| crate::usage::UsageError::storage())?
}

pub fn usage_background_tick(app: &AppHandle, check_budgets: bool) -> Result<(), crate::usage::UsageError> {
    let db = app
        .state::<AppState>()
        .database(app)
        .map_err(|_| crate::usage::UsageError::storage())?;
    crate::usage::scheduler_tick_with_app(db, Some(app.clone()), check_budgets)
}

#[tauri::command]
pub async fn list_usage_queries(
    app: AppHandle,
) -> Result<Vec<crate::usage::UsageQuery>, crate::usage::UsageError> {
    usage_blocking(app, crate::usage::list_queries).await
}

#[tauri::command]
pub fn create_usage_test() -> Result<String, crate::usage::UsageError> {
    crate::usage::create_test_execution()
}

#[tauri::command]
pub fn cancel_usage_test(execution_id: String) -> Result<(), crate::usage::UsageError> {
    crate::usage::cancel_test_execution(&execution_id)
}

#[tauri::command]
pub async fn test_usage_query(
    app: AppHandle,
    execution_id: String,
    draft_revision: u32,
    draft: crate::usage::UsageQueryDraft,
) -> Result<crate::usage::DraftTestReport, crate::usage::UsageError> {
    usage_blocking(app, move |db| {
        crate::usage::test_draft(
            db,
            &AppCredentialStore,
            execution_id,
            draft_revision,
            draft,
        )
    })
    .await
}

#[tauri::command]
pub async fn get_usage_query(
    app: AppHandle,
    id: String,
) -> Result<crate::usage::UsageQuery, crate::usage::UsageError> {
    usage_blocking(app, move |db| crate::usage::get_query(db, &id)).await
}

#[tauri::command]
pub async fn save_usage_query(
    app: AppHandle,
    draft: crate::usage::UsageQueryDraft,
) -> Result<crate::usage::SaveQueryResult, crate::usage::UsageError> {
    usage_blocking(app, move |db| {
        crate::usage::save_query(db, &AppCredentialStore, draft)
    })
    .await
}

#[tauri::command]
pub async fn delete_usage_query(
    app: AppHandle,
    id: String,
    expected_version: u32,
) -> Result<crate::usage::DeleteQueryResult, crate::usage::UsageError> {
    usage_blocking(app, move |db| {
        crate::usage::delete_query(db, &AppCredentialStore, &id, expected_version)
    })
    .await
}

#[tauri::command]
pub async fn list_portable_items(app: AppHandle) -> Result<Vec<portable::ImportItem>, ApiError> {
    let db = opened_database(&app).await?;
    blocking(move || {
        let snapshot = portable::collect_snapshot(
            &db,
            &AppCredentialStore,
            &adapters::Registry::builtins(),
        )
        .map_err(native_error)?;
        Ok(snapshot
            .entities
            .iter()
            .map(|entity| portable::ImportItem {
                key: entity.key(),
                kind: entity.kind().into(),
                label: entity.label(),
                status: "available",
                pending_fields: entity.pending_fields(),
                tool_id: match &entity.payload {
                    portable::PortablePayload::Profile(value) => Some(value.profile.tool.clone()),
                    _ => None,
                },
                local_preview: None,
                incoming_preview: String::new(),
            })
            .collect())
    })
    .await
}

#[tauri::command]
pub async fn export_portable_bundle(
    app: AppHandle,
    destination: String,
    password: String,
    selected: Vec<String>,
) -> Result<usize, ApiError> {
    let db = opened_database(&app).await?;
    blocking(move || {
        let _ = selected;
        portable::export_bundle(
            &db,
            &AppCredentialStore,
            &adapters::Registry::builtins(),
            &password,
            None,
            Path::new(&destination),
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn preview_portable_bundle(
    app: AppHandle,
    source: String,
    password: String,
) -> Result<portable::ImportPreview, ApiError> {
    let db = opened_database(&app).await?;
    let draft = blocking(move || {
        let snapshot =
            portable::unlock_bundle(Path::new(&source), &password).map_err(native_error)?;
        portable::preview_import(
            &db,
            &AppCredentialStore,
            &adapters::Registry::builtins(),
            snapshot,
        )
        .map_err(native_error)
    })
    .await?;
    let preview = portable::preview_dto(&draft);
    *app.state::<AppState>()
        .portable_draft
        .lock()
        .map_err(|_| native_error("迁移预览暂不可用".into()))? = Some(draft);
    Ok(preview)
}

#[derive(Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportProjectLink {
    pub project_id: String,
    pub path: String,
}

#[derive(Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportApplyTarget {
    pub profile_id: String,
    pub project_id: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportTargetResult {
    pub label: String,
    pub status: &'static str,
    pub detail: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportReport {
    pub imported: usize,
    pub targets: Vec<ImportTargetResult>,
}

#[tauri::command]
pub async fn apply_portable_bundle(
    app: AppHandle,
    preview_id: String,
    selected: Vec<String>,
    project_links: Vec<ImportProjectLink>,
    apply_targets: Vec<ImportApplyTarget>,
) -> Result<ImportReport, ApiError> {
    let db = opened_database(&app).await?;
    let app_state = app.state::<AppState>();
    let draft = {
        let mut guard = app_state
            .portable_draft
            .lock()
            .map_err(|_| native_error("迁移预览暂不可用".into()))?;
        if guard.as_ref().is_none_or(|draft| draft.id != preview_id) {
            return Err(native_error("导入预览已失效，请重新解锁".into()));
        }
        guard
            .take()
            .ok_or_else(|| native_error("导入预览已失效，请重新解锁".into()))?
    };
    let retry = draft.clone();
    let _ = (selected, project_links, apply_targets);
    let apply_app = app.clone();
    let result = blocking(move || {
        portable::with_change_notification(
            &db,
            || notify_portable_changed(&apply_app),
            || {
                let imported = portable::restore_preview(
                    &db,
                    &AppCredentialStore,
                    &adapters::Registry::builtins(),
                    &draft,
                )
                .map_err(native_error)?;
                let targets = portable::load_blockers(&db)
                    .unwrap_or_default()
                    .into_iter()
                    .map(|blocker| ImportTargetResult {
                        label: blocker.label,
                        status: "blocked",
                        detail: Some(blocker.detail),
                    })
                    .collect();
                Ok(ImportReport { imported, targets })
            },
        )
    })
    .await;
    if result.is_err() {
        let mut guard = app_state
            .portable_draft
            .lock()
            .map_err(|_| native_error("迁移预览暂不可用".into()))?;
        if guard.is_none() {
            *guard = Some(retry);
        }
    }
    result
}

#[tauri::command]
pub fn cancel_portable_preview(state: State<'_, AppState>) -> Result<(), ApiError> {
    state
        .portable_draft
        .lock()
        .map_err(|_| native_error("迁移预览暂不可用".into()))?
        .take();
    Ok(())
}

#[tauri::command]
pub async fn get_webdav_status(app: AppHandle) -> Result<portable::sync::SyncStatus, ApiError> {
    database_blocking(&app, |db| {
        portable::refresh_auth_read_blockers(db).map_err(native_error)?;
        portable::sync::status(db).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn configure_webdav(
    app: AppHandle,
    setup: portable::sync::SyncSetup,
) -> Result<portable::sync::ConfigureResult, ApiError> {
    let db = opened_database(&app).await?;
    blocking(move || {
        portable::sync::configure(&db, &AppCredentialStore, setup).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn set_webdav_enabled(
    app: AppHandle,
    enabled: bool,
) -> Result<portable::sync::SyncStatus, ApiError> {
    database_blocking(&app, move |db| portable::sync::set_enabled(db, enabled).map_err(native_error)).await
}

#[tauri::command]
pub async fn retry_restore_blocker(
    app: AppHandle,
    key: String,
) -> Result<portable::sync::SyncStatus, ApiError> {
    let db = opened_database(&app).await?;
    blocking(move || {
        portable::retry_native_blocker(
            &db,
            &AppCredentialStore,
            &adapters::Registry::builtins(),
            &key,
        )
        .map_err(native_error)?;
        portable::sync::status(&db).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn sync_webdav_now(app: AppHandle) -> Result<portable::sync::SyncStatus, ApiError> {
    let db = opened_database(&app).await?;
    blocking(move || {
        portable::with_change_notification(
            &db,
            || notify_portable_changed(&app),
            || {
                portable::sync::run_with_progress(
                    &db,
                    &AppCredentialStore,
                    &adapters::Registry::builtins(),
                    false,
                    &|progress| {
                        let _ = app.emit("cliora:sync-progress", progress.clone());
                    },
                )
                .map_err(native_error)
            },
        )
    })
    .await
}

#[tauri::command]
pub async fn resolve_webdav_conflict(
    app: AppHandle,
    key: String,
    chosen_version_id: Option<String>,
) -> Result<portable::sync::SyncStatus, ApiError> {
    let db = opened_database(&app).await?;
    blocking(move || {
        portable::with_change_notification(
            &db,
            || notify_portable_changed(&app),
            || {
                portable::sync::resolve(
                    &db,
                    &AppCredentialStore,
                    &adapters::Registry::builtins(),
                    &key,
                    chosen_version_id.as_deref(),
                )
                .map_err(native_error)
            },
        )
    })
    .await
}

#[tauri::command]
pub async fn preview_webdav_conflict(
    app: AppHandle,
    key: String,
) -> Result<portable::sync::ConflictPreview, ApiError> {
    let db = opened_database(&app).await?;
    blocking(move || {
        portable::sync::preview_conflict(
            &db,
            &AppCredentialStore,
            &adapters::Registry::builtins(),
            &key,
        )
        .map_err(native_error)
    })
    .await
}

pub fn sync_background_tick(app: &AppHandle) -> Result<(), ApiError> {
    let db = app.state::<AppState>().database(app)?;
    portable::with_change_notification(
        &db,
        || notify_portable_changed(app),
        || {
            portable::sync::run(
                &db,
                &AppCredentialStore,
                &adapters::Registry::builtins(),
                true,
            )
            .map(|_| ())
            .map_err(native_error)
        },
    )
}

fn notify_portable_changed(app: &AppHandle) {
    let _ = app.emit("cliora:portable-changed", ());
    let _ = app.emit("cliora:bindings-changed", "portable");
    let _ = app.emit("cliora:projects-changed", "portable");
}

#[derive(Clone, Debug, Serialize)]
pub struct ApiError {
    pub code: &'static str,
    pub message: String,
    pub action: &'static str,
    pub data_directory: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote: Option<Box<crate::remote::operations::Failure>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub launch_stage: Option<launch::LaunchStage>,
}

fn storage_error(message: String) -> ApiError {
    ApiError {
        code: "storage_error",
        message,
        action: "检查本机数据目录后重试；已有设置不会自动清空。",
        data_directory: None,
        remote: None,
        launch_stage: None,
    }
}

fn open_database(directory: &Path) -> Result<Database, ApiError> {
    let location = Some(directory.display().to_string());
    std::fs::create_dir_all(directory).map_err(|_| ApiError {
        code: "storage_directory",
        message: "无法创建本机数据目录".into(),
        action: "检查目录权限，修复后点击重试；原有文件不会自动删除。",
        data_directory: location.clone(),
        remote: None,
        launch_stage: None,
    })?;
    Database::open(&directory.join("cliora.db")).map_err(|error| match error {
        OpenError::UnsupportedVersion(version) => ApiError {
            code: "storage_unsupported_version",
            message: format!("本机数据库版本 {version} 高于当前应用支持的版本"),
            action: "请使用兼容的新版栖点，不要删除或覆盖原数据库。",
            data_directory: location,
            remote: None,
            launch_stage: None,
        },
        OpenError::Sqlite(_) => ApiError {
            code: "storage_unavailable",
            message: "无法打开本机数据库".into(),
            action: "先备份原数据库，再检查磁盘和权限；修复后点击重试。",
            data_directory: location,
            remote: None,
            launch_stage: None,
        },
    })
}

/// The app database for code outside a command (a background hook).
pub(crate) fn app_database(app: &AppHandle) -> Option<Arc<Database>> {
    app.try_state::<AppState>()?.database(app).ok()
}

impl AppState {
    fn database(&self, app: &AppHandle) -> Result<Arc<Database>, ApiError> {
        let mut current = self.database.lock().map_err(|_| ApiError {
            code: "storage_unavailable",
            message: "本机数据服务暂时不可用".into(),
            action: "请重新打开栖点；原数据库不会自动清空。",
            data_directory: None,
            remote: None,
            launch_stage: None,
        })?;
        if current.is_none() {
            let directory = app.path().app_data_dir().map_err(|_| ApiError {
                code: "storage_directory",
                message: "无法定位本机数据目录".into(),
                action: "检查系统用户目录后点击重试。",
                data_directory: None,
                remote: None,
                launch_stage: None,
            })?;
            *current = Some(Arc::new(open_database(&directory)?));
        }
        current.as_ref().cloned().ok_or(ApiError {
            code: "storage_unavailable",
            message: "本机数据服务暂时不可用".into(),
            action: "请重新打开栖点；原数据库不会自动清空。",
            data_directory: None,
            remote: None,
            launch_stage: None,
        })
    }

    /// Holds the broker for the application lifetime; dropping it removes the
    /// rendezvous so a later start does not find a stale address.
    pub(crate) fn hold_broker(&self, broker: crate::secrets::ipc::Broker) {
        if let Ok(mut current) = self.broker.lock() {
            *current = Some(broker);
        }
    }

    pub(crate) fn with_database<T>(
        &self,
        app: &AppHandle,
        operation: impl FnOnce(&Database) -> Result<T, ApiError>,
    ) -> Result<T, ApiError> {
        let database = self.database(app)?;
        operation(&database)
    }

    /// The open database, or `None` while another thread holds or opens it. Never waits.
    fn opened(&self) -> Option<Arc<Database>> {
        self.database.try_lock().ok()?.as_ref().cloned()
    }
}

/// The database for an async command body. The first open migrates, and every caller waits for
/// it; that wait belongs on a blocking thread, not on one of the runtime's few workers.
async fn opened_database(app: &AppHandle) -> Result<Arc<Database>, ApiError> {
    if let Some(database) = app.state::<AppState>().opened() {
        return Ok(database);
    }
    let app = app.clone();
    blocking(move || app.state::<AppState>().database(&app)).await
}

/// `opened_database` plus the enabled host a request names, when it names one.
async fn opened_database_and_target(
    app: &AppHandle,
    target_id: Option<&str>,
) -> Result<(Arc<Database>, Option<crate::remote::RemoteTarget>), ApiError> {
    let database = opened_database(app).await?;
    let Some(target_id) = target_id.map(str::to_owned) else { return Ok((database, None)); };
    blocking(move || {
        let target = enabled_target(&database, &target_id)?;
        Ok((database, Some(target)))
    })
    .await
}

/// The saved host of a request, read off the async workers.
async fn saved_target(app: &AppHandle, target_id: String) -> Result<crate::remote::RemoteTarget, ApiError> {
    database_blocking(app, move |db| {
        crate::remote::target(db, &target_id).map_err(|error| native_error(error.to_string()))
    })
    .await
}

/// A command that is not `async` runs on the main thread, where one wait for the database, the
/// credential store, a file or a lock freezes the whole window. Such a command goes through
/// `blocking` or one of the two helpers below; `tests/native/main-thread-commands.test.mjs`
/// lists the few that may stay synchronous. Calls whose order matters are queued by the caller
/// (`src/lib/orderedCommands.ts`), because background work finishes in any order.
async fn database_blocking<T: Send + 'static>(
    app: &AppHandle,
    operation: impl FnOnce(&Database) -> Result<T, ApiError> + Send + 'static,
) -> Result<T, ApiError> {
    let app = app.clone();
    blocking(move || app.state::<AppState>().with_database(&app, operation)).await
}

/// Draft sessions share one lock, and saving a draft holds it through database, credential and
/// file writes. Every call checks the draft's revision, so a late one fails instead of
/// overwriting a newer draft.
async fn draft_blocking<T: Send + 'static>(
    app: AppHandle,
    operation: impl FnOnce(&crate::native::workspace::DraftSessions) -> Result<T, String> + Send + 'static,
) -> Result<T, ApiError> {
    blocking(move || operation(&app.state::<AppState>().workspace).map_err(native_error)).await
}

async fn blocking<T: Send + 'static>(
    operation: impl FnOnce() -> Result<T, ApiError> + Send + 'static,
) -> Result<T, ApiError> {
    tauri::async_runtime::spawn_blocking(operation)
        .await
        .map_err(|_| native_error("后台操作意外中断，请重试".into()))?
}

async fn remote_blocking<T: Send + 'static>(
    window: tauri::WebviewWindow,
    request: Option<crate::remote::operations::Request>,
    kind: crate::remote::operations::Kind,
    operation: impl FnOnce() -> Result<T, ApiError> + Send + 'static,
) -> Result<T, ApiError> {
    use crate::remote::operations::{self, Context};
    let lease = request.map(|request| operations::register(window.label(), request, kind))
        .transpose().map_err(|error| native_error(error.to_string()))?;
    let context = lease.as_ref().map(|lease| lease.context.clone())
        .unwrap_or_else(|| Context::local(kind, std::time::Duration::from_secs(40)));
    let sweep_app = window.app_handle().clone();
    blocking(move || {
        let _lease = lease;
        operations::scoped(context.clone(), || {
            context.check().map_err(|error| native_error(error.to_string()))?;
            let result = operation();
            crate::remote::transactions::retain_snapshot(&context);
            // Cache invalidation is now domain-scoped inside each write service
            // (and full-host on target config/delete/rollback), never wiping the
            // entire host cache on every write operation.
            // Trigger point three: any successful remote operation proves the
            // host is reachable, so pending upload records of this target are
            // re-checked in the background (never blocking this result).
            if result.is_ok() {
                if let Some(target_id) = context.bound_target_id() {
                    schedule_pending_upload_sweep(&sweep_app, &target_id);
                }
            }
            // A persistent launch has crossed its acceptance boundary and has
            // a durable remote identity. Return that identity on late cancel;
            // it is not an ordinary cancellable SSH read or an undone launch.
            // Structured failures already carry the execution phase and caller
            // identity. A late caller check must not replace that evidence.
            let structured_failure = result.as_ref().err().is_some_and(|error| error.remote.is_some());
            if !structured_failure && !(result.is_ok() && context.accepted_persistent_launch()) {
                context.check().map_err(|error| native_error(error.to_string()))?;
            }
            result.map_err(|error| {
                if error.remote.is_some() { error }
                else {
                    let mut wrapped = native_error(context.failure("remote_command", &error.message).to_string());
                    wrapped.launch_stage = error.launch_stage;
                    wrapped
                }
            })
        })
    }).await
}

async fn remote_or_local_blocking<T: Send + 'static>(
    remote: bool,
    window: tauri::WebviewWindow,
    request: Option<crate::remote::operations::Request>,
    kind: crate::remote::operations::Kind,
    operation: impl FnOnce() -> Result<T, ApiError> + Send + 'static,
) -> Result<T, ApiError> {
    if remote { remote_blocking(window, request, kind, operation).await }
    else { blocking(operation).await }
}

fn bind_remote_target(target: &crate::remote::RemoteTarget) -> Result<(), ApiError> {
    if let Some(context) = crate::remote::operations::current() {
        context.bind(target).map_err(|error| native_error(error.to_string()))?;
    }
    Ok(())
}

#[tauri::command]
pub async fn cancel_remote_operation(window: tauri::WebviewWindow, request_id: String, cancel_token: String) -> Result<bool, ApiError> {
    // A cancel hook may wait for the ssh process it ends. Overtaking the operation is safe:
    // an unknown request leaves a record that stops it when it arrives.
    let owner = window.label().to_owned();
    blocking(move || Ok(crate::remote::operations::cancel(&owner, &request_id, &cancel_token))).await
}

/// The prefix launch.rs gives every refused ACP launch.
const ACP_LAUNCH_REFUSED: &str = "无法以 ACP 对话启动：";

pub(crate) fn native_error(message: String) -> ApiError {
    if let Some(encoded) = message.strip_prefix("cliora:remote:") {
        if let Ok(remote) = serde_json::from_str::<crate::remote::operations::Failure>(encoded) {
            return ApiError { code: "remote_error", message: remote.message.clone(),
                action: "请按远程操作建议处理。", data_directory: None, remote: Some(Box::new(remote)), launch_stage: None };
        }
    }
    // An ACP launch refusal already says what to install or fix; the generic
    // advice about native files and configuration does not apply to it.
    let action = if message.starts_with(ACP_LAUNCH_REFUSED) {
        "按上述提示修复 ACP 入口后重试，或在设置中改用终端启动。"
    } else {
        "检查工具版本、原生文件和作用范围后重试；原配置不会自动清空。"
    };
    ApiError {
        code: native_error_code(&message),
        message,
        action,
        data_directory: None,
        remote: None,
        launch_stage: None,
    }
}

/// A refused history resume keeps the stage it stopped at, so the page can offer the matching way
/// out. A structured remote failure already names its own cause.
fn resume_error(error: history::ResumePlanError) -> ApiError {
    let mut result = native_error(error.message);
    if result.remote.is_none() {
        result.launch_stage = error.stage;
    }
    result
}

/// Stable codes for the fixed native error literals the UI recognizes; every other
/// message keeps the generic `native_error` code with unchanged message/action text.
fn native_error_code(message: &str) -> &'static str {
    // native/apply.rs builds "原生文件已有不同的字段值：{role}{pointer}；请确认接管"
    // with a variable role/pointer segment, so the fixed template prefix and suffix
    // are the contract for recognizing that construction site.
    if message.starts_with("原生文件已有不同的字段值：") && message.ends_with("；请确认接管")
    {
        return "native_takeover_required";
    }
    // launch.rs rejects oversized CMD launch lines with this exact literal.
    if message == "启动命令超过 CMD 长度限制，请在设置中选择 PowerShell 或 Windows Terminal"
    {
        return "terminal_command_too_long";
    }
    // acp/checkpoint.rs refuses a revert while a turn is active with this literal.
    if message == crate::acp::TURN_BUSY_MESSAGE {
        return "acp_turn_busy";
    }
    "native_error"
}

static HISTORY_REFRESH_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
static HISTORY_REFRESH_GENERATION: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);
#[tauri::command]
pub fn cancel_history_refresh() {
    HISTORY_REFRESH_GENERATION.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
}
#[tauri::command]
pub fn get_history_scan_progress() -> history::ScanProgress {
    history::scan_progress()
}

#[tauri::command]
pub async fn list_history_scans(app: AppHandle) -> Result<Vec<history::ScanStatus>, ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| history::scans(db).map_err(native_error))
    })
    .await
}

#[tauri::command]
pub async fn refresh_history(app: AppHandle) -> Result<Vec<history::ScanStatus>, ApiError> {
    let generation = HISTORY_REFRESH_GENERATION.load(std::sync::atomic::Ordering::SeqCst);
    blocking(move || {
        let _guard = HISTORY_REFRESH_LOCK
            .try_lock()
            .map_err(|_| native_error("扫描已在后台进行".into()))?;
        let home = home()?;
        app.state::<AppState>().with_database(&app, |db| {
            let managed = db.preferences().map_err(native_error)?.managed_tool_ids();
            history::refresh_controlled(
                db,
                &adapters::Registry::builtins(),
                &home,
                &managed,
                &|| {
                    HISTORY_REFRESH_GENERATION.load(std::sync::atomic::Ordering::SeqCst)
                        != generation
                },
            )
            .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn list_history_sessions(
    app: AppHandle,
    filter: history::HistoryFilter,
) -> Result<Vec<history::HistorySession>, ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| history::list(db, &filter).map_err(native_error))
    })
    .await
}

#[tauri::command]
pub async fn history_search_previews(
    app: AppHandle,
    ids: Vec<String>,
    query: String,
) -> Result<Vec<history::HistorySearchPreview>, ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| history::search_previews(db, &ids, &query).map_err(native_error))
    })
    .await
}

#[tauri::command]
pub async fn get_history_session(
    app: AppHandle,
    id: String,
) -> Result<history::HistoryDetail, ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| history::detail(db, &id).map_err(native_error))
    })
    .await
}

#[tauri::command]
pub async fn set_history_favorite(
    app: AppHandle,
    id: String,
    favorite: bool,
) -> Result<(), ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            history::set_favorite(db, &id, favorite).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn set_history_project(
    app: AppHandle,
    id: String,
    project_id: Option<String>,
    recreate_missing_dir: Option<bool>,
) -> Result<(), ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            if recreate_missing_dir.unwrap_or(false) {
                history::recreate_missing_directory(db, &id)
                    .map(|_| ())
                    .map_err(native_error)
            } else {
                history::set_project(db, &id, project_id.as_deref()).map_err(native_error)
            }
        })
    })
    .await
}

#[tauri::command]
pub async fn get_usage_report(
    app: AppHandle,
    filter: history::HistoryFilter,
) -> Result<history::UsageReport, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            history::usage_report(db, &filter).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn list_history_prices(app: AppHandle) -> Result<Vec<history::HistoryPrice>, ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| history::prices(db).map_err(native_error))
    })
    .await
}

#[tauri::command]
pub async fn save_history_price(
    app: AppHandle,
    price: history::HistoryPrice,
) -> Result<history::HistoryPrice, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            history::save_price(db, &adapters::Registry::builtins(), price).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn copy_history_resume_command(
    app: AppHandle,
    id: String,
    mode: adapters::LaunchMode,
    directory_override: Option<String>,
) -> Result<String, ApiError> {
    blocking(move || {
        let home = home()?;
        app.state::<AppState>().with_database(&app, |db| {
            history::copy_resume_command_with_directory(
                db,
                &adapters::Registry::builtins(),
                &home,
                &id,
                mode,
                directory_override.as_deref(),
            )
            .map_err(resume_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn resume_history_session(
    app: AppHandle,
    id: String,
    mode: adapters::LaunchMode,
    directory_override: Option<String>,
    recreate_missing_dir: Option<bool>,
    environment: Option<launch::LaunchEnvironmentSelection>,
) -> Result<launch::LaunchResult, ApiError> {
    blocking(move || {
        let home = home()?;
        app.state::<AppState>().with_database(&app, |db| {
            if recreate_missing_dir.unwrap_or(false) {
                history::recreate_missing_directory(db, &id).map_err(native_error)?;
            }
            let plan = history::resume_plan_with_directory_and_environment(
                db,
                &adapters::Registry::builtins(),
                &home,
                &id,
                mode,
                directory_override.as_deref(),
                environment,
            )
            .map_err(resume_error)?;
            launch::spawn(db, plan).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn export_history_session(
    app: AppHandle,
    id: String,
    format: String,
    destination: String,
) -> Result<String, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            history::export(db, &id, &format, Path::new(&destination)).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn list_library_titles(app: AppHandle, kind: library::LibraryKind) -> Result<Vec<library::LibraryTitle>, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        library::list_titles(&db, kind).map_err(native_error)
    }).await
}

#[tauri::command]
pub async fn list_library_items(
    app: AppHandle,
    kind: library::LibraryKind,
    project_id: Option<String>,
    search: String,
) -> Result<Vec<library::LibraryItem>, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            library::list(db, kind, project_id.as_deref(), &search).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn save_library_item(
    app: AppHandle,
    draft: library::LibraryDraft,
) -> Result<library::LibraryItem, ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| library::save(db, draft).map_err(native_error))
    })
    .await
}

#[tauri::command]
pub async fn delete_library_item(
    app: AppHandle,
    id: String,
    expected_version: u64,
) -> Result<(), ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            resources::rules::release_rule(
                db,
                &AppCredentialStore,
                &adapters::Registry::builtins(),
                &home()?,
                &id,
                expected_version,
            )
            .map_err(native_error)?;
            library::delete(db, &id, expected_version).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn list_remote_library_items(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    target_id: String,
    kind: library::LibraryKind,
    search: String,
) -> Result<Vec<library::LibraryItem>, ApiError> {
    let target = saved_target(&app, target_id).await?;
        bind_remote_target(&target)?;
    remote_blocking(window, operation, crate::remote::operations::Kind::Read, move || crate::remote::list_library(&target, kind, &search).map_err(|error| native_error(error.to_string()))).await
}

#[tauri::command]
pub async fn save_remote_library_item(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    target_id: String,
    draft: library::LibraryDraft,
) -> Result<library::LibraryItem, ApiError> {
    let target = saved_target(&app, target_id).await?;
        bind_remote_target(&target)?;
    remote_blocking(window, operation, crate::remote::operations::Kind::Write, move || crate::remote::save_library(&target, draft).map_err(|error| native_error(error.to_string()))).await
}

#[tauri::command]
pub async fn delete_remote_library_item(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    target_id: String,
    id: String,
    expected_version: u64,
) -> Result<(), ApiError> {
    let target = saved_target(&app, target_id).await?;
        bind_remote_target(&target)?;
    remote_blocking(window, operation, crate::remote::operations::Kind::Write, move || crate::remote::delete_library(&target, &id, expected_version).map_err(|error| native_error(error.to_string()))).await
}

#[tauri::command]
pub async fn list_remote_rule_placements(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    target_id: String,
) -> Result<Vec<resources::rules::RulePlacement>, ApiError> {
    let target = saved_target(&app, target_id).await?;
        bind_remote_target(&target)?;
    remote_blocking(window, operation, crate::remote::operations::Kind::Read, move || crate::remote::list_rule_placements(&target).map_err(|error| native_error(error.to_string()))).await
}

#[tauri::command]
pub async fn sync_remote_rule_clients(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    target_id: String,
    rule_id: String,
    expected_version: u64,
    selection: resources::rules::RuleClientSelection,
) -> Result<Vec<resources::rules::RuleSyncResult>, ApiError> {
    let app = window.app_handle().clone();
    let target = saved_target(&app, target_id).await?;
        bind_remote_target(&target)?;
    remote_blocking(window, operation, crate::remote::operations::Kind::Write, move || crate::remote::sync_rules(&target, &rule_id, expected_version, selection).map_err(|error| native_error(error.to_string()))).await
}

#[tauri::command]
pub async fn list_mcp_definitions(
    app: AppHandle,
) -> Result<Vec<resources::mcp::McpDefinition>, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            resources::mcp::list_definitions(db).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn save_mcp_definition(
    app: AppHandle,
    draft: resources::mcp::McpDraft,
) -> Result<resources::mcp::McpDefinition, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            resources::mcp::save_definition(db, draft).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn delete_mcp_definition(
    app: AppHandle,
    id: String,
    expected_version: u64,
) -> Result<(), ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            resources::mcp::delete_definition(db, &id, expected_version).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn export_mcp_definition(app: AppHandle, id: String) -> Result<String, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            resources::mcp::export_definition(db, &id).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn remove_native_mcp(
    app: AppHandle,
    target: resources::mcp::McpTargetRequest,
    name: String,
) -> Result<(), ApiError> {
    blocking(move || {
        let home = home()?;
        let db = app.state::<AppState>().database(&app)?;
        resources::mcp::remove_native(
            &db,
            &AppCredentialStore,
            &adapters::Registry::builtins(),
            &home,
            &target,
            &name,
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn set_external_mcp_enabled(
    app: AppHandle,
    target: resources::mcp::McpTargetRequest,
    name: String,
    enabled: bool,
) -> Result<(), ApiError> {
    blocking(move || {
        let home = home()?;
        let db = app.state::<AppState>().database(&app)?;
        resources::mcp::set_external_mcp_enabled(
            &db,
            &AppCredentialStore,
            &adapters::Registry::builtins(),
            &home,
            &target,
            &name,
            enabled,
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn list_native_mcp(
    app: AppHandle,
    target: resources::mcp::McpTargetRequest,
) -> Result<resources::mcp::NativeMcpStore, ApiError> {
    blocking(move || {
        let home = home()?;
        let db = app.state::<AppState>().database(&app)?;
        resources::mcp::list_native(&db, &adapters::Registry::builtins(), &home, &target)
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn list_mcp_placements(
    app: AppHandle,
) -> Result<Vec<resources::mcp::McpPlacement>, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            resources::mcp::list_placements(db).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn get_managed_mcp_enabled(
    app: AppHandle,
    definition_id: String,
    target: resources::mcp::McpTargetRequest,
) -> Result<Option<bool>, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        resources::mcp::managed_enabled(&db, &definition_id, &target).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn preview_mcp_targets(
    app: AppHandle,
    definition_id: String,
    targets: Vec<resources::mcp::McpTargetRequest>,
) -> Result<Vec<resources::mcp::McpTargetResult>, ApiError> {
    blocking(move || {
        let home = home()?;
        let db = app.state::<AppState>().database(&app)?;
        Ok(resources::mcp::preview_targets(
            &db,
            &adapters::Registry::builtins(),
            &home,
            &definition_id,
            targets,
        ))
    })
    .await
}

#[tauri::command]
pub async fn preview_mcp_draft(
    app: AppHandle,
    draft: resources::mcp::McpDraft,
    targets: Vec<resources::mcp::McpDraftTargetRequest>,
) -> Result<resources::mcp::McpDraftPreview, ApiError> {
    blocking(move || {
        let home = home()?;
        let db = app.state::<AppState>().database(&app)?;
        resources::mcp::preview_draft(&db, &adapters::Registry::builtins(), &home, draft, targets)
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn commit_mcp_draft(
    app: AppHandle,
    draft: resources::mcp::McpDraft,
    targets: Vec<resources::mcp::McpDraftTargetRequest>,
) -> Result<resources::mcp::McpCommitResult, ApiError> {
    blocking(move || {
        let home = home()?;
        let db = app.state::<AppState>().database(&app)?;
        resources::mcp::commit_draft(
            &db,
            &AppCredentialStore,
            &adapters::Registry::builtins(),
            &home,
            draft,
            targets,
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn distribute_mcp(
    app: AppHandle,
    definition_id: String,
    targets: Vec<resources::mcp::McpTargetRequest>,
) -> Result<Vec<resources::mcp::McpTargetResult>, ApiError> {
    blocking(move || {
        let home = home()?;
        let db = app.state::<AppState>().database(&app)?;
        Ok(resources::mcp::distribute(
            &db,
            &AppCredentialStore,
            &adapters::Registry::builtins(),
            &home,
            &definition_id,
            targets,
        ))
    })
    .await
}

#[tauri::command]
pub async fn preview_rule_targets(
    app: AppHandle,
    rule_id: String,
    targets: Vec<resources::rules::RuleTarget>,
) -> Result<Vec<resources::rules::RulePreview>, ApiError> {
    blocking(move || {
        let home = home()?;
        let db = app.state::<AppState>().database(&app)?;
        Ok(resources::rules::preview(
            &db,
            &adapters::Registry::builtins(),
            &home,
            &rule_id,
            targets,
        ))
    })
    .await
}

#[tauri::command]
pub async fn list_rule_placements(
    app: AppHandle,
) -> Result<Vec<resources::rules::RulePlacement>, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            resources::rules::list_placements(db, &adapters::Registry::builtins(), &home()?)
                .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn sync_rule_clients(
    app: AppHandle,
    rule_id: String,
    expected_version: u64,
    selection: resources::rules::RuleClientSelection,
) -> Result<Vec<resources::rules::RuleSyncResult>, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            resources::rules::sync_clients(
                db,
                &AppCredentialStore,
                &adapters::Registry::builtins(),
                &home()?,
                &rule_id,
                expected_version,
                selection,
            )
            .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn apply_rule_targets(
    app: AppHandle,
    rule_id: String,
    expected_version: u64,
    targets: Vec<resources::rules::RuleTarget>,
) -> Result<Vec<resources::rules::RuleApplyResult>, ApiError> {
    blocking(move || {
        let home = home()?;
        let db = app.state::<AppState>().database(&app)?;
        Ok(resources::rules::apply(
            &db,
            &AppCredentialStore,
            &adapters::Registry::builtins(),
            &home,
            &rule_id,
            expected_version,
            targets,
        ))
    })
    .await
}

#[tauri::command]
pub async fn list_memories(
    app: AppHandle,
    target: resources::memory::MemoryTarget,
) -> Result<resources::memory::MemoryList, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        resources::memory::list_memories(&db, &adapters::Registry::builtins(), &home()?, &target)
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn list_all_memories(
    app: AppHandle,
    tool_id: String,
) -> Result<resources::memory::MemoryAggregate, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        resources::memory::list_all_memories(
            &db,
            &adapters::Registry::builtins(),
            &home()?,
            &tool_id,
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn read_memories(
    app: AppHandle,
    requests: Vec<resources::memory::MemoryReadRequest>,
) -> Result<Vec<resources::memory::MemoryReadResult>, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        resources::memory::read_memories(&db, &adapters::Registry::builtins(), &home()?, &requests)
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn set_memory_switch_group(
    app: AppHandle,
    tool_id: String,
    group_id: String,
    enabled: bool,
) -> Result<(), ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        resources::memory::set_memory_switch_group(
            &db,
            &AppCredentialStore,
            &adapters::Registry::builtins(),
            &home()?,
            &tool_id,
            &group_id,
            enabled,
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn read_memory(
    app: AppHandle,
    target: resources::memory::MemoryTarget,
    id: String,
    missing_ok: Option<bool>,
) -> Result<Option<resources::memory::MemoryDocument>, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        let registry = adapters::Registry::builtins();
        if missing_ok == Some(true) {
            resources::memory::read_memory_if_present(&db, &registry, &home()?, &target, &id)
                .map_err(native_error)
        } else {
            resources::memory::read_memory(&db, &registry, &home()?, &target, &id)
                .map(Some)
                .map_err(native_error)
        }
    })
    .await
}

#[tauri::command]
pub async fn save_memory(
    app: AppHandle,
    request: resources::memory::MemorySave,
) -> Result<resources::memory::MemoryDocument, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        resources::memory::save_memory(
            &db,
            &AppCredentialStore,
            &adapters::Registry::builtins(),
            &home()?,
            &request,
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn delete_memory(
    app: AppHandle,
    request: resources::memory::MemoryDelete,
) -> Result<(), ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        resources::memory::delete_memory(
            &db,
            &AppCredentialStore,
            &adapters::Registry::builtins(),
            &home()?,
            &request,
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn set_memory_enabled(
    app: AppHandle,
    request: resources::memory::MemoryEnable,
) -> Result<resources::memory::MemoryList, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        resources::memory::set_memory_enabled(
            &db,
            &AppCredentialStore,
            &adapters::Registry::builtins(),
            &home()?,
            &request,
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn set_skill_in_library(
    app: AppHandle,
    id: String,
    in_library: bool,
) -> Result<(), ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            resources::skills::set_in_library(db, &id, in_library).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn list_skill_packages(
    app: AppHandle,
) -> Result<Vec<resources::skills::SkillPackage>, ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| resources::skills::list(db).map_err(native_error))
    })
    .await
}

#[tauri::command]
pub async fn preview_skill_local(
    app: AppHandle,
    source: String,
) -> Result<resources::skills::SkillImportPreview, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            resources::skills::preview_local(db, &source).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn import_skill_local(
    app: AppHandle,
    source: String,
    expected_new: Option<String>,
    expected_existing: Option<String>,
) -> Result<resources::skills::SkillPackage, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            resources::skills::import_local(
                db,
                &source,
                expected_new.as_deref(),
                expected_existing.as_deref(),
            )
            .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn preview_skill_draft(
    app: AppHandle,
    name: String,
    content: String,
) -> Result<resources::skills::SkillImportPreview, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            resources::skills::preview_draft(db, &name, &content).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn save_skill_draft(
    app: AppHandle,
    name: String,
    content: String,
    expected_existing: Option<String>,
) -> Result<resources::skills::SkillPackage, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            resources::skills::save_draft(db, &name, &content, expected_existing.as_deref())
                .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn list_skill_zip_entries(source: String, local: bool) -> Result<Vec<String>, ApiError> {
    blocking(move || resources::skills::list_zip_entries(&source, local).map_err(native_error))
        .await
}

#[tauri::command]
pub async fn preview_skill_local_zip(
    app: AppHandle,
    source: String,
    subdirectory: Option<String>,
) -> Result<resources::skills::SkillImportPreview, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            resources::skills::preview_local_zip(db, &source, subdirectory.as_deref())
                .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn import_skill_local_zip(
    app: AppHandle,
    source: String,
    subdirectory: Option<String>,
    expected_new: Option<String>,
    expected_existing: Option<String>,
) -> Result<resources::skills::SkillPackage, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            resources::skills::import_local_zip(
                db,
                &source,
                subdirectory.as_deref(),
                expected_new.as_deref(),
                expected_existing.as_deref(),
            )
            .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn preview_skill_https_zip(
    app: AppHandle,
    source: String,
    subdirectory: Option<String>,
) -> Result<resources::skills::SkillImportPreview, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            resources::skills::preview_https_zip(db, &source, subdirectory.as_deref())
                .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn import_skill_https_zip(
    app: AppHandle,
    source: String,
    subdirectory: Option<String>,
    expected_new: Option<String>,
    expected_existing: Option<String>,
) -> Result<resources::skills::SkillPackage, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            resources::skills::import_https_zip(
                db,
                &source,
                subdirectory.as_deref(),
                expected_new.as_deref(),
                expected_existing.as_deref(),
            )
            .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn list_skill_installations(
    app: AppHandle,
    package_id: String,
) -> Result<Vec<resources::skills::SkillInstallation>, ApiError> {
    blocking(move || {
        let home = home()?;
        let db = app.state::<AppState>().database(&app)?;
        resources::skills::installations(&db, &adapters::Registry::builtins(), &home, &package_id)
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn list_skill_recovery_issues(
    app: AppHandle,
) -> Result<Vec<resources::skills::SkillRecoveryIssue>, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            resources::skills::recover_report(db).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn scan_native_skills(
    app: AppHandle,
    tool_id: String,
    scope: Scope,
    project_path: Option<String>,
) -> Result<Vec<resources::skills::NativeSkillEntry>, ApiError> {
    blocking(move || {
        let home = home()?;
        let db = app.state::<AppState>().database(&app)?;
        resources::skills::scan_native(
            &db,
            &adapters::Registry::builtins(),
            &home,
            &tool_id,
            scope,
            project_path.as_deref(),
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn read_native_skill(
    app: AppHandle,
    tool_id: String,
    scope: Scope,
    project_path: Option<String>,
    directory: String,
) -> Result<resources::skills::NativeSkillDocument, ApiError> {
    blocking(move || {
        let home = home()?;
        let db = app.state::<AppState>().database(&app)?;
        resources::skills::read_document(
            &db,
            &adapters::Registry::builtins(),
            &home,
            &tool_id,
            scope,
            project_path.as_deref(),
            &directory,
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn list_native_skill_files(
    app: AppHandle,
    tool_id: String,
    scope: Scope,
    project_path: Option<String>,
    directory: String,
) -> Result<resources::skills::SkillFileListing, ApiError> {
    blocking(move || {
        let home = home()?;
        let db = app.state::<AppState>().database(&app)?;
        resources::skills::list_files(&db, &adapters::Registry::builtins(), &home, &tool_id, scope, project_path.as_deref(), &directory)
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn read_native_skill_file(
    app: AppHandle,
    tool_id: String,
    scope: Scope,
    project_path: Option<String>,
    directory: String,
    path: String,
) -> Result<resources::skills::SkillFilePreview, ApiError> {
    blocking(move || {
        let home = home()?;
        let db = app.state::<AppState>().database(&app)?;
        resources::skills::read_file(&db, &adapters::Registry::builtins(), &home, &tool_id, scope, project_path.as_deref(), &directory, &path)
            .map_err(native_error)
    })
    .await
}

/// Resolves file references of one skill document; `None` for each target that is not a readable file.
#[tauri::command]
pub async fn resolve_native_skill_references(
    app: AppHandle,
    tool_id: String,
    scope: Scope,
    project_path: Option<String>,
    directory: String,
    from: String,
    targets: Vec<String>,
) -> Result<Vec<Option<String>>, ApiError> {
    blocking(move || {
        let home = home()?;
        let db = app.state::<AppState>().database(&app)?;
        resources::skills::resolve_references(&db, &adapters::Registry::builtins(), &home, &tool_id, scope, project_path.as_deref(), &directory, &from, &targets)
            .map_err(native_error)
    })
    .await
}

/// Reads a file a skill references, by path relative to the skill directory.
#[tauri::command]
pub async fn read_native_skill_reference(
    app: AppHandle,
    tool_id: String,
    scope: Scope,
    project_path: Option<String>,
    directory: String,
    path: String,
) -> Result<resources::skills::SkillFilePreview, ApiError> {
    blocking(move || {
        let home = home()?;
        let db = app.state::<AppState>().database(&app)?;
        resources::skills::read_reference(&db, &adapters::Registry::builtins(), &home, &tool_id, scope, project_path.as_deref(), &directory, &path)
            .map_err(native_error)
    })
    .await
}

/// Reads SKILL.md text the frontend already holds. Pure: no file access.
#[tauri::command]
pub fn analyze_skill_document(
    directory_name: String,
    content: String,
) -> resources::skill_manifest::SkillManifest {
    resources::skill_manifest::analyze(&content, &directory_name)
}

#[tauri::command]
pub async fn save_native_skill(
    app: AppHandle,
    tool_id: String,
    scope: Scope,
    project_path: Option<String>,
    directory: String,
    baseline: String,
    content: String,
) -> Result<(), ApiError> {
    blocking(move || {
        let home = home()?;
        let db = app.state::<AppState>().database(&app)?;
        resources::skills::save_document(
            &db,
            &AppCredentialStore,
            &adapters::Registry::builtins(),
            &home,
            &tool_id,
            scope,
            project_path.as_deref(),
            &directory,
            &baseline,
            &content,
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn preview_skill_target(
    app: AppHandle,
    package_id: String,
    tool_id: String,
    scope: Scope,
    project_path: Option<String>,
) -> Result<resources::skills::SkillTargetPreview, ApiError> {
    blocking(move || {
        let home = home()?;
        let db = app.state::<AppState>().database(&app)?;
        resources::skills::preview_target(
            &db,
            &adapters::Registry::builtins(),
            &home,
            &package_id,
            &tool_id,
            scope,
            project_path.as_deref(),
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn install_skill(
    app: AppHandle,
    package_id: String,
    tool_id: String,
    scope: Scope,
    project_path: Option<String>,
    preview_token: Option<String>,
    allow_takeover: bool,
) -> Result<resources::skills::SkillTargetResult, ApiError> {
    blocking(move || {
        let home = home()?;
        let db = app.state::<AppState>().database(&app)?;
        Ok(resources::skills::install_confirmed(
            &db,
            &adapters::Registry::builtins(),
            &home,
            &package_id,
            &tool_id,
            scope,
            project_path.as_deref(),
            preview_token.as_deref(),
            allow_takeover,
        ))
    })
    .await
}

#[tauri::command]
pub async fn delete_skill_package(app: AppHandle, package_id: String) -> Result<(), ApiError> {
    blocking(move || {
        let home = home()?;
        let db = app.state::<AppState>().database(&app)?;
        resources::skills::delete_package(&db, &adapters::Registry::builtins(), &home, &package_id)
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn remove_skill(
    app: AppHandle,
    expected_context_id: Option<String>,
    package_id: String,
    tool_id: String,
    scope: Scope,
    project_path: Option<String>,
) -> Result<resources::skills::SkillTargetResult, ApiError> {
    blocking(move || {
        let home = home()?;
        let db = app.state::<AppState>().database(&app)?;
        let _context = crate::accounts::selection::enter_bound(
            &db,
            &home,
            &tool_id,
            scope,
            project_path.as_deref().map(Path::new),
        )
        .map_err(native_error)?;
        crate::accounts::selection::validate_expected(&tool_id, expected_context_id.as_deref())
            .map_err(native_error)?;
        Ok(resources::skills::remove(
            &db,
            &adapters::Registry::builtins(),
            &home,
            &package_id,
            &tool_id,
            scope,
            project_path.as_deref(),
        ))
    })
    .await
}

fn tool_path(database: &Database, tool: CliId) -> Result<Option<PathBuf>, String> {
    registered_tool_path(database, tool.stable_id())
}

fn registered_tool_path(database: &Database, tool: &str) -> Result<Option<PathBuf>, String> {
    database.with_connection(|conn| {
        use rusqlite::OptionalExtension;
        let value: Option<String> = conn
            .query_row(
                "SELECT path FROM installation_choices WHERE tool = ?1",
                [tool],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        Ok(value.map(PathBuf::from))
    })
}

fn home() -> Result<PathBuf, ApiError> {
    dirs::home_dir().ok_or_else(|| native_error("无法定位当前用户目录".into()))
}

fn checked_project(
    scope: Scope,
    project_path: Option<String>,
) -> Result<Option<PathBuf>, ApiError> {
    if scope == Scope::Global {
        return Ok(None);
    }
    let path = PathBuf::from(project_path.ok_or_else(|| native_error("请选择项目目录".into()))?);
    let canonical = path
        .canonicalize()
        .map_err(|_| native_error("项目目录不存在或无法访问".into()))?;
    if !canonical.is_dir() {
        return Err(native_error("项目路径不是目录".into()));
    }
    Ok(Some(canonical))
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeSnapshot {
    pub role: String,
    pub text: Option<String>,
    pub fingerprint: Option<String>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolWorkspace {
    pub probe: ToolProbe,
    pub custom_path: Option<String>,
    pub profiles: Vec<NativeProfile>,
    pub common: Option<CommonConfig>,
    pub binding: Option<AppliedBinding>,
    pub effective_context_id: Option<String>,
    pub native_context_error: Option<String>,
    pub snapshots: Vec<NativeSnapshot>,
    pub recovery_needed: Vec<String>,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredToolWorkspace {
    pub probe: ToolProbe,
    pub custom_path: Option<String>,
    pub profiles: Vec<RegisteredProfile>,
    pub profile_model_summaries:
        std::collections::BTreeMap<String, Option<crate::native::configuration::ModelSummary>>,
    pub common: Option<RegisteredCommon>,
    pub binding: Option<AppliedBinding>,
    pub effective_context_id: Option<String>,
    pub native_context_error: Option<String>,
    pub snapshots: Vec<NativeSnapshot>,
    pub applied_file_state: apply::AppliedFileState,
    pub recovery_needed: Vec<String>,
}

fn native_snapshot(file: &adapter::NativeFile) -> NativeSnapshot {
    if file.sensitive {
        return NativeSnapshot {
            role: file.role.into(),
            text: None,
            fingerprint: None,
            error: Some("受保护的原生凭据文件不在通用编辑器中显示".into()),
        };
    }
    match transaction::native_file_present(Path::new(&file.path)) {
        Ok(true) => NativeSnapshot {
            role: file.role.into(),
            fingerprint: Some("present".into()),
            text: None,
            error: Some("点击“编辑当前磁盘原文”可查看和修改完整文件".into()),
        },
        Ok(false) => NativeSnapshot {
            role: file.role.into(),
            fingerprint: None,
            text: None,
            error: Some("文件尚不存在".into()),
        },
        Err(error) => NativeSnapshot {
            role: file.role.into(),
            fingerprint: None,
            text: None,
            error: Some(error),
        },
    }
}

#[tauri::command]
pub async fn get_registered_tool_context(
    app: AppHandle,
    tool_id: String,
    scope: Scope,
    project_path: Option<String>,
) -> Result<RegisteredToolContext, ApiError> {
    blocking(move || {
        let home = home()?;
        let project = checked_project(scope, project_path)?;
        if adapters::Registry::builtins().get(&tool_id).is_none() {
            return Err(native_error("此 CLI 适配器未注册".into()));
        }
        let database = app.state::<AppState>().database(&app)?;
        match crate::accounts::selection::bound(
            &database,
            &home,
            &tool_id,
            scope,
            project.as_deref(),
            false,
        ) {
            Ok(context) => Ok(RegisteredToolContext {
                effective_context_id: context.map(|(_, context)| context.id),
                native_context_error: None,
            }),
            Err(error) => Ok(RegisteredToolContext {
                effective_context_id: None,
                native_context_error: Some(error),
            }),
        }
    })
    .await
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredToolContext {
    pub effective_context_id: Option<String>,
    pub native_context_error: Option<String>,
}

#[tauri::command]
pub async fn list_profile_choices(
    app: AppHandle,
) -> Result<Vec<crate::native::profile_choices::ProfileChoice>, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::native::profile_choices::list(&adapters::Registry::builtins(), &db)
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn get_registered_tool_workspace(
    app: AppHandle,
    tool_id: String,
    scope: Scope,
    project_path: Option<String>,
    summary: Option<bool>,
    fresh: Option<bool>,
) -> Result<RegisteredToolWorkspace, ApiError> {
    let summary = summary.unwrap_or(false);
    let fresh = fresh.unwrap_or(false);
    blocking(move || {
        let home = home()?;
        let project = checked_project(scope, project_path)?;
        let registry = adapters::Registry::builtins();
        if registry.get(&tool_id).is_none() {
            return Err(native_error("此 CLI 适配器未注册；已有资料只读保留".into()));
        }
        let state = app.state::<AppState>();
        state.with_database(&app, |database| {
            let key = match scope {
                Scope::Global => "global".into(),
                Scope::Project => format!("project:{}", project.as_ref().unwrap().display()),
            };
            let mut saved =
                crate::native::workspace::saved_workspace(&registry, database, &tool_id, &key)
                    .map_err(native_error)?;
            let (_context, context_error) = match crate::accounts::selection::enter_bound(
                database,
                &home,
                &tool_id,
                scope,
                project.as_deref(),
            ) {
                Ok(context) => (Some(context), None),
                Err(error) => (None, Some(error)),
            };
            let custom = registered_tool_path(database, &tool_id).map_err(native_error)?;
            // The quick-start page only needs the selected CLI version. Skip sibling shims,
            // native file reads, and pending-transaction recovery.
            let mut probe = if summary || context_error.is_some() {
                adapter::probe_registered_summary_cached(
                    &registry,
                    &tool_id,
                    custom.as_deref(),
                    &home,
                    project.as_deref(),
                    scope,
                    fresh,
                )
            } else {
                adapter::probe_registered_cached(
                    &registry,
                    &tool_id,
                    custom.as_deref(),
                    &home,
                    project.as_deref(),
                    scope,
                    fresh,
                )
            }
            .map_err(native_error)?;
            let recovery_needed = if summary || context_error.is_some() {
                Vec::new()
            } else {
                transaction::recover_pending(database, &AppCredentialStore)
                    .map_err(native_error)?
            };
            if context_error.is_some() {
                probe.native_files.clear();
            }
            let snapshots = if summary {
                Vec::new()
            } else {
                probe.native_files.iter().map(native_snapshot).collect()
            };
            let applied_file_state = if summary {
                apply::AppliedFileState::Unchecked
            } else if context_error.is_some() {
                apply::AppliedFileState::Unknown
            } else {
                let adapter = registry.get(&tool_id).ok_or_else(|| native_error("此 CLI 适配器未注册".into()))?;
                apply::applied_file_state(adapter, saved.binding.as_ref(), &probe.native_files)
            };
            if let Some(binding) = &mut saved.binding { binding.managed.clear(); }
            Ok(RegisteredToolWorkspace {
                effective_context_id: crate::accounts::selection::current(&tool_id)
                    .map(|context| context.id),
                native_context_error: context_error,
                probe,
                custom_path: custom.map(|path| path.display().to_string()),
                profiles: saved.profiles,
                profile_model_summaries: saved.profile_model_summaries,
                common: saved.common,
                binding: saved.binding,
                applied_file_state,
                snapshots,
                recovery_needed,
            })
        })
    })
    .await
}

#[tauri::command]
pub async fn get_tool_workspace(
    app: AppHandle,
    tool: CliId,
    scope: Scope,
    project_path: Option<String>,
) -> Result<ToolWorkspace, ApiError> {
    blocking(move || {
        let home = home()?;
        let project = checked_project(scope, project_path)?;
        let state = app.state::<AppState>();
        state.with_database(&app, |database| {
            let (_context, context_error) = match crate::accounts::selection::enter_bound(
                database,
                &home,
                tool.stable_id(),
                scope,
                project.as_deref(),
            ) {
                Ok(context) => (Some(context), None),
                Err(error) => (None, Some(error)),
            };
            let custom = tool_path(database, tool).map_err(native_error)?;
            let mut probe = if context_error.is_some() {
                adapter::probe_registered_summary_cached(
                    &adapters::Registry::builtins(),
                    tool.stable_id(),
                    custom.as_deref(),
                    &home,
                    project.as_deref(),
                    scope,
                    false,
                )
                .map_err(native_error)?
            } else {
                adapter::probe(tool, custom.as_deref(), &home, project.as_deref(), scope)
            };
            let key = match scope {
                Scope::Global => "global".into(),
                Scope::Project => format!("project:{}", project.as_ref().unwrap().display()),
            };
            let profiles = profile::list_profiles(database, tool).map_err(native_error)?;
            let common = profile::get_common(database, tool).map_err(native_error)?;
            let recovery_needed = if context_error.is_some() {
                Vec::new()
            } else {
                transaction::recover_pending(database, &AppCredentialStore)
                    .map_err(native_error)?
            };
            if context_error.is_some() {
                probe.native_files.clear();
            }
            let binding = apply::get_binding(database, tool, &key)
                .map_err(native_error)?
                .map(|mut binding| {
                    // The page only needs identity/version. Legacy secret
                    // digests may await migration while Keyring is locked.
                    binding.managed.clear();
                    binding
                });
            let snapshots = probe.native_files.iter().map(native_snapshot).collect();
            Ok(ToolWorkspace {
                effective_context_id: crate::accounts::selection::current(tool.stable_id())
                    .map(|context| context.id),
                native_context_error: context_error,
                probe,
                custom_path: custom.map(|path| path.display().to_string()),
                profiles,
                common,
                binding,
                snapshots,
                recovery_needed,
            })
        })
    })
    .await
}

#[tauri::command]
pub async fn set_custom_cli_path(
    app: AppHandle,
    tool: CliId,
    path: Option<String>,
) -> Result<(), ApiError> {
    blocking(move || {
        let state = app.state::<AppState>();
        state.with_database(&app, |database| {
            if let Some(path) = &path {
                let candidate = PathBuf::from(path);
                if !candidate.is_file() {
                    return Err(native_error("自定义 CLI 路径不是文件".into()));
                }
                let installation = adapter::probe_path(tool, &candidate);
                if installation.status != "available" {
                    return Err(native_error(
                        installation.detail.unwrap_or("无法确认 CLI 身份".into()),
                    ));
                }
            }
            database
                .with_connection(|conn| {
                    let key = serde_json::to_value(tool).unwrap();
                    let key = key.as_str().unwrap();
                    if let Some(path) = path {
                        conn.execute("INSERT INTO installation_choices (tool, path) VALUES (?1, ?2) ON CONFLICT(tool) DO UPDATE SET path = excluded.path", rusqlite::params![key, path]).map_err(|e| e.to_string())?;
                    } else {
                        conn.execute("DELETE FROM installation_choices WHERE tool = ?1", [key]).map_err(|e| e.to_string())?;
                    }
                    Ok(())
                })
                .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn save_native_profile(
    app: AppHandle,
    profile: NativeProfile,
    expected_version: Option<u64>,
) -> Result<NativeProfile, ApiError> {
    let saved = database_blocking(&app, move |database| {
        profile::save_profile(database, profile, expected_version).map_err(native_error)
    })
    .await?;
    let _ = app.emit("cliora:bindings-changed", saved.tool.stable_id());
    Ok(saved)
}

#[tauri::command]
pub async fn delete_native_profile(
    app: AppHandle,
    id: String,
    expected_version: u64,
    expected_revision: String,
) -> Result<(), ApiError> {
    database_blocking(&app, move |database| {
        let deleted = profile::delete_profile_with_cleanup(
            database,
            &id,
            expected_version,
            &expected_revision,
        )
        .map_err(native_error)?;
        for secret_ref in deleted.credential_refs {
            let _ = crate::native::workspace::cleanup_unreferenced_credential(
                database,
                &AppCredentialStore,
                &secret_ref,
            );
        }
        let _ = crate::portable::clear_deleted_profile_blockers(
            database,
            &id,
            &deleted.removed_bindings,
        );
        Ok(())
    })
    .await?;
    let _ = app.emit("cliora:bindings-changed", "profiles");
    Ok(())
}

#[tauri::command]
pub async fn save_common_config(
    app: AppHandle,
    common: CommonConfig,
    expected_version: Option<u64>,
) -> Result<CommonSaveResult, ApiError> {
    let notify = app.clone();
    let result = blocking(move || {
        app.state::<AppState>().with_database(&app, |database| {
            let saved =
                profile::save_common(database, common, expected_version).map_err(native_error)?;
            Ok(CommonSaveResult {
                common: saved,
                applications: Vec::new(),
            })
        })
    })
    .await?;
    let _ = notify.emit("cliora:bindings-changed", result.common.tool.stable_id());
    Ok(result)
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommonApplication {
    pub scope_key: String,
    pub status: &'static str,
    pub detail: Option<String>,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommonSaveResult {
    pub common: CommonConfig,
    pub applications: Vec<CommonApplication>,
}

#[tauri::command]
pub async fn apply_native_profile(
    app: AppHandle,
    tool: CliId,
    profile_id: String,
    scope: Scope,
    project_path: Option<String>,
    allow_takeover: bool,
) -> Result<ApplyOutcome, ApiError> {
    blocking(move || {
        apply_registered_now(
            &app,
            tool.stable_id(),
            &profile_id,
            scope,
            project_path,
            allow_takeover,
        )
    })
    .await
}

#[tauri::command]
pub async fn recover_native_transactions(app: AppHandle) -> Result<Vec<String>, ApiError> {
    blocking(move || {
        let state = app.state::<AppState>();
        state.with_database(&app, |database| {
            transaction::recover_pending(database, &AppCredentialStore).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn set_connection_secret(secret: String) -> Result<String, ApiError> {
    blocking(move || {
        if secret.is_empty() || secret.len() > 16_384 {
            return Err(native_error("API 密钥不能为空或超过长度限制".into()));
        }
        let id = format!("connection-{}", uuid::Uuid::new_v4());
        AppCredentialStore
            .put(&id, &secret)
            .map_err(native_error)?;
        Ok(id)
    })
    .await
}

/// Explicit user action; only app-managed API-key IDs are readable here, never OAuth or backup credentials.
#[tauri::command]
pub async fn get_skill_enabled(
    app: AppHandle,
    package_id: String,
    tool_id: String,
    scope: Scope,
    project_path: Option<String>,
) -> Result<bool, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            resources::skills::enabled(
                db,
                &adapters::Registry::builtins(),
                &home()?,
                &package_id,
                &tool_id,
                scope,
                project_path.as_deref(),
            )
            .map_err(native_error)
        })
    })
    .await
}
#[tauri::command]
pub async fn set_skill_enabled(
    app: AppHandle,
    expected_context_id: Option<String>,
    package_id: String,
    tool_id: String,
    scope: Scope,
    project_path: Option<String>,
    enabled: bool,
) -> Result<(), ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            let home = home()?;
            let _context = crate::accounts::selection::enter_bound(
                db,
                &home,
                &tool_id,
                scope,
                project_path.as_deref().map(Path::new),
            )
            .map_err(native_error)?;
            crate::accounts::selection::validate_expected(&tool_id, expected_context_id.as_deref())
                .map_err(native_error)?;
            resources::skills::set_enabled(
                db,
                &AppCredentialStore,
                &adapters::Registry::builtins(),
                &home,
                &package_id,
                &tool_id,
                scope,
                project_path.as_deref(),
                enabled,
            )
            .map_err(native_error)
        })
    })
    .await
}
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn set_observed_skill_enabled(
    app: AppHandle,
    expected_context_id: Option<String>,
    tool_id: String,
    scope: Scope,
    project_path: Option<String>,
    name: String,
    path: String,
    enabled: bool,
) -> Result<(), ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            let home = home()?;
            let _context = crate::accounts::selection::enter_bound(
                db,
                &home,
                &tool_id,
                scope,
                project_path.as_deref().map(Path::new),
            )
            .map_err(native_error)?;
            crate::accounts::selection::validate_expected(&tool_id, expected_context_id.as_deref())
                .map_err(native_error)?;
            resources::skills::set_observed_enabled(
                db,
                &AppCredentialStore,
                &adapters::Registry::builtins(),
                &home,
                &tool_id,
                scope,
                project_path.as_deref(),
                &name,
                &path,
                enabled,
            )
            .map_err(native_error)
        })
    })
    .await
}
#[tauri::command]
pub async fn get_native_rule_enabled(
    app: AppHandle,
    target: rules::RuleTarget,
) -> Result<bool, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            rules::enabled(db, &adapters::Registry::builtins(), &home()?, &target)
                .map_err(native_error)
        })
    })
    .await
}
#[tauri::command]
pub async fn set_native_rule_enabled(
    app: AppHandle,
    target: rules::RuleTarget,
    enabled: bool,
) -> Result<(), ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            rules::set_enabled(
                db,
                &AppCredentialStore,
                &adapters::Registry::builtins(),
                &home()?,
                &target,
                enabled,
            )
            .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn read_native_rule(
    app: AppHandle,
    target: rules::RuleTarget,
) -> Result<rules::NativeRule, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            rules::read_current(db, &adapters::Registry::builtins(), &home()?, &target)
                .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn save_native_rule(
    app: AppHandle,
    target: rules::RuleTarget,
    original: String,
    edited: String,
) -> Result<transaction::ApplyOutcome, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            rules::save_current(
                db,
                &AppCredentialStore,
                &adapters::Registry::builtins(),
                &home()?,
                &target,
                &original,
                &edited,
            )
            .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn list_native_rule_files(
    app: AppHandle,
    target: rules::RuleTarget,
) -> Result<Vec<rules::NativeRuleFile>, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            rules::list_files(db, &adapters::Registry::builtins(), &home()?, &target)
                .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn save_native_rule_file(
    app: AppHandle,
    target: rules::RuleTarget,
    path: String,
    original: String,
    edited: String,
) -> Result<transaction::ApplyOutcome, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            rules::save_file(
                db,
                &AppCredentialStore,
                &adapters::Registry::builtins(),
                &home()?,
                &target,
                &path,
                &original,
                &edited,
            )
            .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn create_native_rule_file(
    app: AppHandle,
    target: rules::RuleTarget,
    name: String,
    text: String,
) -> Result<transaction::ApplyOutcome, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            rules::create_file(
                db,
                &AppCredentialStore,
                &adapters::Registry::builtins(),
                &home()?,
                &target,
                &name,
                &text,
            )
            .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn delete_native_rule_file(
    app: AppHandle,
    target: rules::RuleTarget,
    path: String,
    original: String,
) -> Result<transaction::ApplyOutcome, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            rules::delete_file(
                db,
                &AppCredentialStore,
                &adapters::Registry::builtins(),
                &home()?,
                &target,
                &path,
                &original,
            )
            .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn set_native_rule_file_enabled(
    app: AppHandle,
    target: rules::RuleTarget,
    path: String,
    enabled: bool,
    original: String,
) -> Result<transaction::ApplyOutcome, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            rules::set_file_enabled(
                db,
                &AppCredentialStore,
                &adapters::Registry::builtins(),
                &home()?,
                &target,
                &path,
                enabled,
                &original,
            )
            .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn launch_cli_login(
    app: AppHandle,
    tool_id: String,
) -> Result<launch::LaunchResult, ApiError> {
    blocking(move || {
        let home = home()?;
        app.state::<AppState>().with_database(&app, |db| {
            let custom = registered_tool_path(db, &tool_id).map_err(native_error)?;
            let plan = launch::login_plan(
                db,
                &adapters::Registry::builtins(),
                &home,
                &tool_id,
                custom.as_deref(),
            )
            .map_err(native_error)?;
            launch::spawn(db, plan).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn get_connection_secret(secret_ref: String) -> Result<String, ApiError> {
    blocking(move || {
        if !profile::valid_connection_secret_ref(&secret_ref) {
            return Err(native_error("不是本应用保存的 API 密钥".into()));
        }
        AppCredentialStore.get(&secret_ref).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn list_provider_models(
    app: AppHandle,
    connection: Connection,
    force: bool,
    query: String,
) -> Result<ModelDirectory, ApiError> {
    blocking(move || {
        let state = app.state::<AppState>();
        state.with_database(&app, |database| {
            models::list_models(database, &AppCredentialStore, &connection, force, &query)
                .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn test_provider_connection(
    tool: CliId,
    connection: Connection,
    allow_model_request: bool,
) -> Result<models::ConnectionCheck, ApiError> {
    blocking(move || {
        Ok(models::test_connection(
            tool,
            &connection,
            &AppCredentialStore,
            allow_model_request,
        ))
    })
    .await
}

#[tauri::command]
pub async fn test_registered_provider_connection(
    tool_id: String,
    connection: Connection,
    allow_model_request: bool,
) -> Result<models::ConnectionCheck, ApiError> {
    blocking(move || {
        Ok(models::test_registered_connection(
            &adapters::Registry::builtins(),
            &tool_id,
            &connection,
            &AppCredentialStore,
            allow_model_request,
        ))
    })
    .await
}

#[tauri::command]
pub async fn inspect_native_draft(
    tool: CliId,
    files: std::collections::BTreeMap<String, String>,
) -> Result<NativeInspection, ApiError> {
    blocking(move || intake::inspect(tool, &files).map_err(native_error)).await
}

#[tauri::command]
pub async fn prepare_native_import(
    tool: CliId,
    files: std::collections::BTreeMap<String, String>,
) -> Result<intake::NativeImport, ApiError> {
    blocking(move || {
        intake::prepare_import(tool, files, &AppCredentialStore).map_err(native_error)
    })
    .await
}

/// Read selected disk roles inside Rust so raw native credentials never cross
/// the workspace IPC boundary before they are moved to the credential store.
#[tauri::command]
pub async fn prepare_native_import_from_disk(
    app: AppHandle,
    tool: CliId,
    scope: Scope,
    project_path: Option<String>,
    roles: Vec<String>,
    mut files: std::collections::BTreeMap<String, String>,
) -> Result<intake::NativeImport, ApiError> {
    blocking(move || {
        if roles.is_empty() {
            return Err(native_error("请选择要接入的原生文件".into()));
        }
        let home = home()?;
        let project = checked_project(scope, project_path)?;
        let state = app.state::<AppState>();
        state.with_database(&app, |database| {
            let _context = crate::accounts::selection::enter_bound(
                database,
                &home,
                tool.stable_id(),
                scope,
                project.as_deref(),
            )
            .map_err(native_error)?;
            let custom = tool_path(database, tool).map_err(native_error)?;
            let probe = adapter::probe(tool, custom.as_deref(), &home, project.as_deref(), scope);
            for role in &roles {
                let text = adapters::read_registered_file(
                    &adapters::Registry::builtins(),
                    tool.stable_id(),
                    role,
                    scope,
                    &home,
                    project.as_deref(),
                    probe.native_writes.state == "supported",
                )
                .map_err(native_error)?;
                if text.trim().is_empty() {
                    files.remove(role);
                } else {
                    files.insert(role.clone(), text);
                }
            }
            intake::prepare_import(tool, files, &AppCredentialStore).map_err(native_error)
        })
    })
    .await
}

/// Explicit native-editor action. This is deliberately separate from the
/// background workspace snapshot, which never returns known raw credentials.
#[tauri::command]
pub async fn read_native_file_for_edit(
    app: AppHandle,
    tool: CliId,
    scope: Scope,
    project_path: Option<String>,
    role: String,
) -> Result<String, ApiError> {
    blocking(move || {
        let home = home()?;
        let project = checked_project(scope, project_path)?;
        let state = app.state::<AppState>();
        state.with_database(&app, |database| {
            let _context = crate::accounts::selection::enter_bound(
                database,
                &home,
                tool.stable_id(),
                scope,
                project.as_deref(),
            )
            .map_err(native_error)?;
            let custom = tool_path(database, tool).map_err(native_error)?;
            let probe = adapter::probe(tool, custom.as_deref(), &home, project.as_deref(), scope);
            adapters::read_registered_file(
                &adapters::Registry::builtins(),
                tool.stable_id(),
                &role,
                scope,
                &home,
                project.as_deref(),
                probe.native_writes.state == "supported",
            )
            .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn set_codex_reasoning_effort(
    text: String,
    effort: Option<String>,
) -> Result<String, ApiError> {
    blocking(move || {
        intake::set_codex_reasoning_effort(&text, effort.as_deref()).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn preview_native_profile(
    app: AppHandle,
    profile: NativeProfile,
    scope: Scope,
) -> Result<apply::NativePreview, ApiError> {
    database_blocking(&app, move |database| {
        let common = profile::get_common(database, profile.tool).map_err(native_error)?;
        apply::preview(&profile, common.as_ref(), scope).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn set_registered_custom_cli_path(
    app: AppHandle,
    tool_id: String,
    path: Option<String>,
) -> Result<(), ApiError> {
    blocking(move || {
        let registry = adapters::Registry::builtins();
        if registry.get(&tool_id).is_none() { return Err(native_error("此 CLI 适配器未注册".into())); }
        let state = app.state::<AppState>();
        state.with_database(&app, |database| {
            if let Some(path) = &path {
                let candidate = PathBuf::from(path);
                if !candidate.is_file() { return Err(native_error("自定义 CLI 路径不是文件".into())); }
                let installation = adapter::probe_registered_path(&registry, &tool_id, &candidate).map_err(native_error)?;
                if installation.status != "available" { return Err(native_error(installation.detail.unwrap_or("无法确认 CLI 身份".into()))); }
            }
            database.with_connection(|conn| {
                if let Some(path) = path {
                    conn.execute("INSERT INTO installation_choices (tool, path) VALUES (?1, ?2) ON CONFLICT(tool) DO UPDATE SET path = excluded.path", rusqlite::params![tool_id, path]).map_err(|e| e.to_string())?;
                } else {
                    conn.execute("DELETE FROM installation_choices WHERE tool = ?1", [&tool_id]).map_err(|e| e.to_string())?;
                }
                Ok(())
            }).map_err(native_error)
        })
    }).await
}

#[tauri::command]
pub async fn save_registered_native_profile(
    app: AppHandle,
    profile: RegisteredProfile,
    expected_version: Option<u64>,
) -> Result<RegisteredProfile, ApiError> {
    let saved = database_blocking(&app, move |database| {
        profile::save_registered_profile(
            database,
            &adapters::Registry::builtins(),
            profile,
            expected_version,
        )
        .map_err(native_error)
    })
    .await?;
    let _ = app.emit("cliora:bindings-changed", saved.tool.clone());
    Ok(saved)
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredCommonSaveResult {
    pub common: RegisteredCommon,
    pub applications: Vec<CommonApplication>,
}

#[tauri::command]
pub async fn save_registered_common_config(
    app: AppHandle,
    common: RegisteredCommon,
    expected_version: Option<u64>,
) -> Result<RegisteredCommonSaveResult, ApiError> {
    let notify = app.clone();
    let result = blocking(move || {
        app.state::<AppState>().with_database(&app, |database| {
            let saved = profile::save_registered_common(
                database,
                &adapters::Registry::builtins(),
                common,
                expected_version,
            )
            .map_err(native_error)?;
            Ok(RegisteredCommonSaveResult {
                common: saved,
                applications: Vec::new(),
            })
        })
    })
    .await?;
    let _ = notify.emit("cliora:bindings-changed", result.common.tool.clone());
    Ok(result)
}

#[tauri::command]
pub async fn apply_registered_native_profile(
    app: AppHandle,
    tool_id: String,
    profile_id: String,
    scope: Scope,
    project_path: Option<String>,
    allow_takeover: bool,
) -> Result<ApplyOutcome, ApiError> {
    blocking(move || {
        apply_registered_now(
            &app,
            &tool_id,
            &profile_id,
            scope,
            project_path,
            allow_takeover,
        )
    })
    .await
}

#[tauri::command]
pub async fn reapply_account_profile(
    app: AppHandle,
    request: crate::accounts::AccountReapplyRequest,
) -> Result<ApplyOutcome, ApiError> {
    blocking(move || {
        let _intent = crate::accounts::enter_reapply(request.clone()).map_err(native_error)?;
        apply_registered_now(
            &app,
            &request.tool_id,
            &request.profile_id,
            request.scope,
            request.project_path,
            false,
        )
    })
    .await
}

#[tauri::command]
pub async fn compare_registered_application(
    app: AppHandle,
    profile_id: String,
    scope: Scope,
    project_path: Option<String>,
) -> Result<apply::ApplyComparison, ApiError> {
    blocking(move || {
        let home = home()?;
        let project = checked_project(scope, project_path)?;
        let db = app.state::<AppState>().database(&app)?;
        apply::compare_registered_application(
            &adapters::Registry::builtins(),
            &db,
            &AppCredentialStore,
            &home,
            scope,
            project.as_deref(),
            &profile_id,
        )
        .map_err(native_error)
    })
    .await
}
#[tauri::command]
pub async fn apply_compared_application(
    app: AppHandle,
    comparison: apply::ApplyComparison,
    scope: Scope,
    project_path: Option<String>,
) -> Result<ApplyOutcome, ApiError> {
    blocking(move || {
        let home = home()?;
        let project = checked_project(scope, project_path)?;
        let state = app.state::<AppState>();
        let result = state.with_database(&app, |db| {
            let custom =
                registered_tool_path(db, &comparison.profile.tool).map_err(native_error)?;
            let result = apply::apply_compared_application(
                &adapters::Registry::builtins(),
                db,
                &AppCredentialStore,
                &comparison,
                &home,
                scope,
                project.as_deref(),
                custom.as_deref(),
            )
            .map_err(native_error)?;
            if let Some(path) = project.as_deref() {
                if let Err(error) = projects::record_applied_profile(
                    db,
                    path,
                    &comparison.profile.tool,
                    &comparison.profile.id,
                ) {
                    let _ = app.emit(
                        "cliora:tray-error",
                        format!("配置已应用，但项目快捷选择未能保存：{error}"),
                    );
                }
            }
            Ok(result)
        })?;
        let _ = app.emit("cliora:bindings-changed", &comparison.profile.tool);
        Ok(result)
    })
    .await
}

pub(crate) fn apply_registered_now(
    app: &AppHandle,
    tool_id: &str,
    profile_id: &str,
    scope: Scope,
    project_path: Option<String>,
    allow_takeover: bool,
) -> Result<ApplyOutcome, ApiError> {
    let home = home()?;
    let project = checked_project(scope, project_path)?;
    let state = app.state::<AppState>();
    let result = state.with_database(app, |database| {
        let custom = registered_tool_path(database, tool_id).map_err(native_error)?;
        let result = apply::apply_registered_profile(
            &adapters::Registry::builtins(),
            database,
            &AppCredentialStore,
            tool_id,
            profile_id,
            scope,
            &home,
            project.as_deref(),
            custom.as_deref(),
            allow_takeover,
        )
        .map_err(native_error)?;
        if let Some(path) = project.as_deref() {
            if let Err(error) =
                projects::record_applied_profile(database, path, tool_id, profile_id)
            {
                let _ = app.emit(
                    "cliora:tray-error",
                    format!("配置已应用，但项目快捷选择未能保存：{error}"),
                );
            }
        }
        Ok(result)
    })?;
    let _ = app.emit("cliora:bindings-changed", tool_id);
    Ok(result)
}

#[tauri::command]
pub async fn list_projects(app: AppHandle) -> Result<Vec<projects::Project>, ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| projects::list(db).map_err(native_error))
    })
    .await
}

#[tauri::command]
pub async fn add_project(
    app: AppHandle,
    project_path: String,
    name: Option<String>,
    preferred_tool: Option<String>,
) -> Result<projects::Project, ApiError> {
    let notify = app.clone();
    let project = blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            projects::add(
                db,
                &adapters::Registry::builtins(),
                &project_path,
                name.as_deref(),
                preferred_tool.as_deref(),
            )
            .map_err(native_error)
        })
    })
    .await?;
    let _ = notify.emit("cliora:projects-changed", &project.id);
    Ok(project)
}

#[tauri::command]
pub async fn rename_project(
    app: AppHandle,
    project_id: String,
    name: String,
) -> Result<projects::Project, ApiError> {
    let notify = app.clone();
    let result = blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            portable::with_change_notification(
                db,
                || notify_portable_changed(&app),
                || projects::rename(db, &project_id, &name).map_err(native_error),
            )
        })
    })
    .await?;
    let _ = notify.emit("cliora:projects-changed", &result.id);
    Ok(result)
}
#[tauri::command]
pub async fn remove_project(app: AppHandle, project_id: String) -> Result<(), ApiError> {
    let notify = app.clone();
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            portable::with_change_notification(
                db,
                || notify_portable_changed(&app),
                || projects::remove(db, &project_id).map_err(native_error),
            )
        })
    })
    .await?;
    let _ = notify.emit("cliora:projects-changed", "removed");
    Ok(())
}

#[tauri::command]
pub async fn relink_project(
    app: AppHandle,
    project_id: String,
    project_path: String,
) -> Result<projects::Project, ApiError> {
    let notify = app.clone();
    let project = blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            portable::with_change_notification(
                db,
                || notify_portable_changed(&app),
                || {
                    let previous = projects::get(db, &project_id).map_err(native_error)?;
                    let project =
                        projects::relink(db, &project_id, &project_path).map_err(native_error)?;
                    if let (Some(old), Some(new_path)) = (
                        previous.path.as_deref().filter(|path| !path.is_empty()),
                        project.path.as_deref(),
                    ) {
                        portable::apply_relinked_directory(
                            db,
                            &AppCredentialStore,
                            &adapters::Registry::builtins(),
                            old,
                            new_path,
                        )
                        .map_err(native_error)?;
                    }
                    Ok(project)
                },
            )
        })
    })
    .await?;
    let _ = notify.emit("cliora:projects-changed", &project.id);
    Ok(project)
}

#[tauri::command]
pub async fn open_project_directory(app: AppHandle, project_id: String) -> Result<(), ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            projects::open_directory(db, &project_id).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn set_project_tool(
    app: AppHandle,
    project_id: String,
    tool_id: Option<String>,
) -> Result<projects::Project, ApiError> {
    let notify = app.clone();
    let project = blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            projects::set_preferred_tool(
                db,
                &adapters::Registry::builtins(),
                &project_id,
                tool_id.as_deref(),
            )
            .map_err(native_error)
        })
    })
    .await?;
    let _ = notify.emit("cliora:projects-changed", &project.id);
    Ok(project)
}

#[tauri::command]
pub async fn set_project_model_override(
    app: AppHandle,
    project_id: String,
    tool_id: String,
    model: Option<String>,
) -> Result<projects::Project, ApiError> {
    let notify = app.clone();
    let project = blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            projects::set_model_override(
                db,
                &adapters::Registry::builtins(),
                &project_id,
                &tool_id,
                model.as_deref(),
            )
            .map_err(native_error)
        })
    })
    .await?;
    let _ = notify.emit("cliora:projects-changed", &project.id);
    Ok(project)
}

#[tauri::command]
pub async fn get_launch_settings(app: AppHandle) -> Result<launch::LaunchSettings, ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| launch::settings(db).map_err(native_error))
    })
    .await
}

#[tauri::command]
pub async fn set_preferred_terminal(
    app: AppHandle,
    terminal: launch::TerminalId,
) -> Result<launch::LaunchSettings, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            launch::set_terminal(db, terminal).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn set_custom_terminal(
    app: AppHandle,
    program: String,
    args: Vec<String>,
) -> Result<launch::LaunchSettings, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            launch::set_custom_terminal(db, program, args).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn set_default_launch_mode(
    app: AppHandle,
    target: String,
    mode: adapters::LaunchMode,
) -> Result<launch::LaunchSettings, ApiError> {
    let tray = app.clone();
    let settings = blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            launch::set_default_mode(db, &target, mode).map_err(native_error)
        })
    })
    .await?;
    crate::tray::schedule_refresh(&tray);
    Ok(settings)
}

#[tauri::command]
pub async fn cli_latest_version(
    tool_id: String,
    version: Option<String>,
) -> Result<String, ApiError> {
    blocking(move || {
        let registry = adapters::Registry::builtins();
        let adapter = registry
            .get(&tool_id)
            .ok_or_else(|| native_error("此 CLI 适配器未注册".into()))?;
        crate::native::releases::latest_for(adapter, version.as_deref()).map_err(native_error)
    })
    .await
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AcpDependencyChangedEvent {
    tool_id: String,
    target_id: Option<String>,
    action: String,
    version: Option<String>,
}

const ACP_DEPENDENCY_CHANGED_EVENT: &str = "cliora:acp-dependency-changed";

#[tauri::command]
pub async fn acp_dependency_probe(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    tool_id: String,
    target_id: Option<String>,
) -> Result<crate::adapters::AcpDependencyProbe, ApiError> {
    let app = window.app_handle().clone();
    remote_or_local_blocking(target_id.is_some(), window, operation, crate::remote::operations::Kind::Read, move || {
        let registry = adapters::Registry::builtins();
        let adapter = registry.get(&tool_id).ok_or_else(|| native_error("未注册的 CLI".into()))?;
        let entry = adapter.acp().entry.ok_or_else(|| native_error("此 CLI 没有 ACP 入口".into()))?;
        if let Some(id) = target_id {
            let db = app.state::<AppState>().database(&app)?;
            let target = enabled_target(&db, &id)?;
            bind_remote_target(&target)?;
            return entry.remote_probe(adapter, &target).map_err(native_error);
        }
        let user_home = home()?;
        let mut dirs = adapter.acp_search_directories(&user_home);
        let db = app.state::<AppState>().database(&app)?;
        let selected = registered_tool_path(&db, &tool_id).map_err(native_error)?;
        if let Some(parent) = selected.as_deref().and_then(std::path::Path::parent) {
            dirs.insert(0, parent.to_path_buf());
        }
        Ok(entry.probe_local(&user_home, &dirs))
    }).await
}

#[tauri::command]
pub async fn acp_dependency_latest_version(tool_id: String) -> Result<String, ApiError> {
    blocking(move || {
        let registry = adapters::Registry::builtins();
        let adapter = registry.get(&tool_id).ok_or_else(|| native_error("未注册的 CLI".into()))?;
        crate::native::releases::latest_for_acp_dependency(adapter).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn acp_dependency_installed(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    tool_id: String,
    target_id: Option<String>,
) -> Result<bool, ApiError> {
    let app = window.app_handle().clone();
    remote_or_local_blocking(target_id.is_some(), window, operation, crate::remote::operations::Kind::Read, move || {
        let registry = adapters::Registry::builtins();
        let adapter = registry.get(&tool_id).ok_or_else(|| native_error("未注册的 CLI".into()))?;
        let entry = adapter.acp().entry.ok_or_else(|| native_error("此 CLI 没有 ACP 入口".into()))?;
        if let Some(id) = target_id {
            let db = app.state::<AppState>().database(&app)?;
            let target = enabled_target(&db, &id)?;
            bind_remote_target(&target)?;
            return entry.remote_installed(adapter, &target).map_err(native_error);
        }
        let mut dirs = adapter.acp_search_directories(&home()?);
        let db = app.state::<AppState>().database(&app)?;
        let selected = registered_tool_path(&db, &tool_id).map_err(native_error)?;
        if let Some(parent) = selected.as_deref().and_then(std::path::Path::parent) {
            dirs.insert(0, parent.to_path_buf());
        }
        match entry.locate(&dirs) {
            Ok(_) => Ok(true),
            Err(issue) if issue.code == "dependency-missing" || issue.code == "not-installed" => Ok(false),
            Err(issue) => Err(native_error(issue.reason)),
        }
    }).await
}

#[tauri::command]
pub async fn maintain_registered_cli(
    app: AppHandle,
    tool_id: String,
    action: String,
    source: Option<String>,
    version: Option<String>,
) -> Result<crate::native::maintenance::MaintenanceResult, ApiError> {
    blocking(move || {
        let result = crate::native::maintenance::maintain(
            &adapters::Registry::builtins(),
            &tool_id,
            &action,
            source.as_deref().unwrap_or("unknown"),
            version.as_deref(),
            &home()?,
            |progress| {
                let _ = app.emit("cliora:maintenance-progress", progress);
            },
        )
        .map_err(native_error)?;
        if crate::native::maintenance::is_acp_action(&action) {
            let _ = app.emit(
                ACP_DEPENDENCY_CHANGED_EVENT,
                AcpDependencyChangedEvent {
                    tool_id,
                    target_id: None,
                    action,
                    version: result.version.clone(),
                },
            );
        }
        Ok(result)
    })
    .await
}

/// Run an adapter-declared lifecycle command on the selected SSH target.
/// Remote maintenance never touches the local installation registry.
#[tauri::command]
pub async fn maintain_remote_cli(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    target_id: String,
    tool_id: String,
    action: String,
    source: Option<String>,
    version: Option<String>,
) -> Result<crate::native::maintenance::MaintenanceResult, ApiError> {
    let app = window.app_handle().clone();
    remote_blocking(window, operation, crate::remote::operations::Kind::Write, move || {
        let database = app.state::<AppState>().database(&app)?;
        crate::remote::ensure_enabled(&database).map_err(|error| native_error(error.to_string()))?;
        let target = crate::remote::list_targets(&database)
            .map_err(|error| native_error(error.to_string()))?
            .into_iter()
            .find(|item| item.id == target_id && item.enabled)
            .ok_or_else(|| native_error("远程目标不存在或已停用".into()))?;
        bind_remote_target(&target)?;
        let adapter = adapters::Registry::builtins()
            .get(&tool_id)
            .ok_or_else(|| native_error("此 CLI 适配器未注册".into()))?;
        let is_acp = crate::native::maintenance::is_acp_action(&action);
        let mut probed_acp_version: Option<String> = None;
        let result = match action.as_str() {
            "install_acp" | "upgrade_acp" | "uninstall_acp" | "migrate_acp" => (|| {
                let entry = adapter.acp().entry.ok_or("此 CLI 没有 ACP 入口")?;
                let os = crate::remote::target_os(&target).map_err(|e| e.to_string())?;
                let script = crate::native::maintenance::remote_acp_action_command(adapter, &action, os)?;
                let result = adapter.dispatch_remote_owned_command_for_os(&target, os, &script)?;
                if action != "uninstall_acp" {
                    let probe = entry.remote_probe(adapter, &target)?;
                    if probe.status != "installed" {
                        return Err(probe
                            .detail
                            .unwrap_or_else(|| "操作完成后找不到可用的远程 ACP 入口".to_owned()));
                    }
                    probed_acp_version = probe.version;
                }
                Ok(result)
            })(),
            "install" | "install_native" => adapter.remote_install(&target),
            "upgrade" | "upgrade_major" => adapter.remote_upgrade(&target, source.as_deref().unwrap_or("npm_shim")),
            "uninstall_npm" => adapter.remote_uninstall(&target),
            _ => Err("不支持的远程维护操作".into()),
        }.map_err(native_error)?;
        crate::remote::read_cache::invalidate_domain(&target.id, &crate::remote::read_cache::CacheDomain::CliProbes);
        let stdout = result.stdout;
        let output = if result.stderr.trim().is_empty() { stdout.clone() } else { format!("{}\n{}", stdout, result.stderr) };
        let final_version = if action == "uninstall_acp" {
            None
        } else if is_acp {
            probed_acp_version
        } else {
            version.or_else(|| stdout.lines().find(|line| !line.trim().is_empty()).map(ToOwned::to_owned))
        };
        if is_acp {
            let _ = app.emit(
                ACP_DEPENDENCY_CHANGED_EVENT,
                AcpDependencyChangedEvent {
                    tool_id,
                    target_id: Some(target.id.clone()),
                    action,
                    version: final_version.clone(),
                },
            );
        }
        Ok(crate::native::maintenance::MaintenanceResult { output, version: final_version })
    }).await
}

#[tauri::command]
pub fn cancel_cli_maintenance(tool_id: String) {
    crate::native::maintenance::cancel(&tool_id);
}

fn is_remote_launch_request(
    operation: Option<&crate::remote::operations::Request>,
    request: &launch::LaunchEnvelope,
) -> bool {
    operation.is_some()
        || request.request.remote_intent.is_some()
        || request
            .request
            .project_id
            .as_deref()
            .is_some_and(|id| id.starts_with("remote:"))
}

#[tauri::command]
pub async fn launch_cli(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    request: launch::LaunchEnvelope,
) -> Result<launch::LaunchResult, ApiError> {
    let is_remote = is_remote_launch_request(operation.as_ref(), &request);
    remote_or_local_blocking(
        is_remote,
        window,
        operation,
        crate::remote::operations::Kind::Write,
        move || launch_now(&app, request),
    )
    .await
}

/// How a local new session starts (terminal or ACP conversation). Unknown
/// values are rejected before writing, so a failed save keeps the stored row.
#[tauri::command]
pub async fn set_launch_interaction(app: AppHandle, mode: String) -> Result<launch::LaunchSettings, ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| launch::set_interaction(db, &mode).map_err(native_error))
    })
    .await
}

/// One conversation's full state, for a panel that mounts after the session
/// started. Every ACP command is session-scoped: nothing here addresses "the
/// current conversation".
///
/// Every ACP command runs off the main thread. A synchronous command runs on
/// it, and these read a conversation under its publication order, which the
/// agent's reader thread may hold while it publishes megabytes of history: the
/// whole window would wait for that.
#[tauri::command]
pub async fn acp_session(session_id: String) -> Result<crate::acp::AcpSessionSnapshot, ApiError> {
    blocking(move || crate::acp::snapshot(&session_id).map_err(native_error)).await
}

#[tauri::command]
pub async fn list_acp_sessions(known: Option<std::collections::HashMap<String, u64>>) -> Result<Vec<crate::acp::AcpSessionSnapshot>, ApiError> {
    blocking(move || Ok(crate::acp::list_changed(&known.unwrap_or_default()))).await
}

/// The window took one batch of `cliora:acp-events`.
#[tauri::command]
pub async fn acp_events_ack(batch: u64) {
    crate::acp::confirm_events(batch);
}

/// Submit one turn with its attachments. A file outside the session directory
/// waits for the user's approval card, so this runs off the main thread.
/// `idempotencyKey` is set only when the user explicitly retries one submission;
/// a reconnect never resends a prompt on its own.
#[tauri::command]
pub async fn acp_prompt(
    session_id: String,
    text: String,
    attachments: Option<Vec<crate::acp::AcpAttachment>>,
    idempotency_key: Option<String>,
) -> Result<(), ApiError> {
    blocking(move || {
        crate::acp::prompt_with(&session_id, &text, &attachments.unwrap_or_default(), idempotency_key.as_deref())
            .map_err(native_error)
    })
    .await
}

/// One change to a conversation's queue of waiting prompts. A local queue may
/// send its head at once; a remote one is changed by its session kernel.
#[tauri::command]
pub async fn acp_queue(session_id: String, op: crate::acp::queue::QueueOp) -> Result<crate::acp::queue::QueueChange, ApiError> {
    blocking(move || crate::acp::queue(&session_id, op).map_err(native_error)).await
}

/// Log in with one of the agent's declared methods, then create the session.
/// The agent may wait for the user to finish its own login flow. The restore
/// record then names the native session the login created.
#[tauri::command]
pub async fn acp_authenticate(app: AppHandle, session_id: String, method_id: String) -> Result<(), ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::workbench_restore::authenticate_conversation(&db, &session_id, &method_id).map_err(native_error)
    })
    .await
}

/// Answer an elicitation form once: `accept` (with content), `decline` or
/// `cancel`. A late answer is refused.
#[tauri::command]
pub async fn acp_respond_elicitation(session_id: String, request_id: String, action: String, content: Option<serde_json::Value>) -> Result<(), ApiError> {
    blocking(move || crate::acp::respond_elicitation(&session_id, &request_id, &action, content.as_ref()).map_err(native_error)).await
}

/// Answer a url elicitation once: `accept` opens the page in the desktop
/// browser, `decline` and `cancel` answer the agent without opening anything.
#[tauri::command]
pub async fn acp_respond_url_elicitation(session_id: String, request_id: String, action: String) -> Result<(), ApiError> {
    blocking(move || crate::acp::respond_url_elicitation(&session_id, &request_id, &action).map_err(native_error)).await
}

/// Try to open an accepted url elicitation again, after the browser refused it.
#[tauri::command]
pub async fn acp_open_elicitation_url(session_id: String, elicitation_id: String) -> Result<(), ApiError> {
    blocking(move || crate::acp::open_elicitation_url(&session_id, &elicitation_id).map_err(native_error)).await
}

/// Sign out through the agent's declared method (v1 `logout`, v2 `auth/logout`).
/// Only this conversation's login ends; another host or account is untouched.
#[tauri::command]
pub async fn acp_logout(session_id: String, method_id: Option<String>) -> Result<(), ApiError> {
    blocking(move || crate::acp::logout(&session_id, method_id.as_deref()).map_err(native_error)).await
}

/// Ask the agent to stop one work item it published `cancel` for: `tool` or
/// `terminal` (v2 requests), or `session` (a child conversation, both versions).
/// `subagent` names the child a tool call was reported under, because the same
/// tool call id may exist in the conversation and in a child.
#[tauri::command]
pub async fn acp_cancel_work_item(session_id: String, kind: String, target: String, subagent: Option<String>) -> Result<(), ApiError> {
    blocking(move || crate::acp::cancel_work_item(&session_id, &kind, &target, subagent.as_deref()).map_err(native_error)).await
}

/// Withdraw one request this client sent (`$/cancel_request`). `requestId` is the
/// id the agent received; a cancelled request resolves to a cancellation.
#[tauri::command]
pub async fn acp_cancel_request(session_id: String, request_id: serde_json::Value) -> Result<(), ApiError> {
    blocking(move || crate::acp::cancel_request(&session_id, &request_id).map_err(native_error)).await
}

/// Request native context compaction (`session/compact`), strictly gated on
/// `sessionCapabilities.compact`.
#[tauri::command]
pub async fn acp_compact(session_id: String) -> Result<(), ApiError> {
    blocking(move || crate::acp::compact(&session_id).map_err(native_error)).await
}

/// Lazily load bounded read-only history for a reference-backed subagent
/// session without mutating the parent session's native id or replay state.
#[tauri::command]
pub async fn acp_load_subagent_history(
    session_id: String,
    child_session_id: String,
    offset: Option<usize>,
    limit: Option<usize>,
) -> Result<crate::acp::AcpSubagentHistory, ApiError> {
    blocking(move || {
        crate::acp::load_subagent_history(&session_id, &child_session_id, offset, limit).map_err(native_error)
    })
    .await
}

/// The requests this conversation is still waiting on: a caller that wants to
/// stop waiting (a history list the user closed) reads the id here and withdraws
/// it with `acp_cancel_request`.
#[tauri::command]
pub async fn acp_outgoing_requests(session_id: String) -> Result<Vec<crate::acp::AcpOutgoingRequest>, ApiError> {
    blocking(move || crate::acp::outgoing_requests(&session_id).map_err(native_error)).await
}

/// What a launch will run, without starting it: the confirmation dialog reads
/// this before an interactive login opens. The plan is the same planner the
/// launch itself uses, so the program and arguments shown are the ones run.
#[tauri::command]
pub async fn preview_launch(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    request: launch::LaunchEnvelope,
) -> Result<launch::LaunchPreview, ApiError> {
    remote_blocking(window, operation, crate::remote::operations::Kind::Read, move || {
        // A preview only reads what this launch would run: it never creates or
        // prepares a worktree, so any intent that would is refused here.
        if request.worktree_intent != launch::WorktreeIntent::Given {
            return Err(native_error("预览不会创建或改动 worktree，请先确认目录".into()));
        }
        let home = home()?;
        let login = request.acp_terminal_login;
        let intent = request.worktree_intent;
        app.state::<AppState>().with_database(&app, |db| {
            let plan = launch::plan_envelope(db, &adapters::Registry::builtins(), &home, request)
                .map_err(|error| native_error(error.message))?;
            launch::preview_only(&plan, login, intent).map_err(native_error)
        })
    })
    .await
}

/// Files inside the conversation's directory for `@` references, relative
/// paths only, best matches of `query` first.
#[tauri::command]
pub async fn acp_list_files(
    session_id: String,
    query: Option<String>,
    limit: Option<u32>,
    refresh: Option<bool>,
) -> Result<crate::acp::AcpFileList, ApiError> {
    blocking(move || {
        crate::acp::list_files_with_refresh(
            &session_id,
            query.as_deref().unwrap_or_default(),
            limit.unwrap_or(50) as usize,
            refresh.unwrap_or(false),
        )
        .map_err(native_error)
    })
    .await
}

/// Read an image file dropped on the composer for its preview and an image
/// attachment: declared image capability, PNG/JPEG/GIF/WebP whose header
/// matches, within the image limit; outside the directory it asks first.
#[tauri::command]
pub async fn acp_read_image(session_id: String, path: String) -> Result<crate::acp::AcpImageFile, ApiError> {
    blocking(move || crate::acp::read_image(&session_id, &path).map_err(native_error)).await
}

/// Read a relative image file strictly inside a local session's workspace
/// directory for Markdown preview. Refuses non-local sessions, absolute paths,
/// parent traversal and symlinks without opening approval cards or gating on
/// agent image capability or session liveness.
#[tauri::command]
pub async fn acp_read_workspace_image(session_id: String, path: String) -> Result<crate::acp::AcpImageFile, ApiError> {
    blocking(move || crate::acp::read_workspace_image(&session_id, &path).map_err(native_error)).await
}

/// The bytes of one media record of a conversation, for a preview that shows
/// the real picture. Refused with the reason the record could not be kept.
#[tauri::command]
pub async fn acp_media(session_id: String, media_id: String) -> Result<crate::acp::AcpMediaBlob, ApiError> {
    blocking(move || crate::acp::media_blob(&session_id, &media_id).map_err(native_error)).await
}

/// One page of the agent's own session history for this directory. Refused
/// with the reason when the agent did not declare session listing.
#[tauri::command]
pub async fn acp_native_sessions(session_id: String, cursor: Option<String>) -> Result<crate::acp::AcpNativeSessionPage, ApiError> {
    blocking(move || crate::acp::native_sessions(&session_id, cursor.as_deref()).map_err(native_error)).await
}

/// Delete one native session from the agent's history (declared capability only).
#[tauri::command]
pub async fn acp_delete_native_session(app: AppHandle, session_id: String, native_id: String) -> Result<(), ApiError> {
    blocking(move || {
        crate::acp::delete_native_session(&session_id, &native_id).map_err(native_error)?;
        if let Some(db) = app_database(&app) {
            crate::mobile_remote::attachments::conversation_deleted(&db, &session_id, &native_id);
        }
        Ok(())
    })
    .await
}

/// Remove files phones uploaded that are past their retention.
pub(crate) fn upload_cleanup_tick(app: &AppHandle) {
    if let Some(db) = app_database(app) {
        if let Err(error) = crate::mobile_remote::attachments::sweep_now(&db) {
            eprintln!("手机附件清理未完成：{error}");
        }
    }
}

/// Stop the current turn only. The turn stays open until the agent reports its
/// own result, so the panel keeps showing it as stopping.
#[tauri::command]
pub async fn acp_cancel(session_id: String) -> Result<(), ApiError> {
    blocking(move || crate::acp::cancel(&session_id).map_err(native_error)).await
}

/// Force-stop a stuck turn that ignored `session/cancel`: withdraws waiting
/// cards, cleans up local/remote prompt state, appends a `force_stopped`
/// notice, and settles the turn as cancelled (ADR-12).
#[tauri::command]
pub async fn acp_force_stop(session_id: String, turn_id: Option<String>) -> Result<(), ApiError> {
    blocking(move || crate::acp::force_stop(&session_id, turn_id.as_deref()).map_err(native_error)).await
}

/// Answer a pending authorization request once. A missing option withdraws it.
#[tauri::command]
pub async fn acp_respond_permission(
    session_id: String,
    request_id: String,
    option_id: Option<String>,
) -> Result<(), ApiError> {
    blocking(move || {
        crate::acp::respond_permission(&session_id, &request_id, option_id.as_deref()).map_err(native_error)
    })
    .await
}

/// Answer an out-of-directory approval card: `once`, `session` (allow that
/// category for the rest of the session) or `deny`. A late answer is refused.
#[tauri::command]
pub async fn acp_respond_access(session_id: String, access_id: String, decision: String) -> Result<(), ApiError> {
    blocking(move || crate::acp::respond_access(&session_id, &access_id, &decision).map_err(native_error)).await
}

/// Revoke session grants (`read`, `write`, `execute`); the next access asks again.
#[tauri::command]
pub async fn acp_revoke_grants(session_id: String, kinds: Vec<String>) -> Result<(), ApiError> {
    blocking(move || crate::acp::revoke_grants(&session_id, &kinds).map_err(native_error)).await
}

/// End a terminal's process tree at the user's request. Waiting for the tree
/// to drain happens off the main thread.
#[tauri::command]
pub async fn acp_kill_terminal(session_id: String, terminal_id: String) -> Result<(), ApiError> {
    blocking(move || crate::acp::kill_terminal(&session_id, &terminal_id).map_err(native_error)).await
}

/// Switch the conversation's mode to one the agent declared. The request waits
/// for the agent's answer off the main thread; a refusal keeps the previous
/// mode and republishes it.
#[tauri::command]
pub async fn acp_set_mode(session_id: String, mode_id: String) -> Result<(), ApiError> {
    blocking(move || crate::acp::set_mode(&session_id, &mode_id).map_err(native_error)).await
}

/// Set one declared configuration option: a select takes a string value, a
/// boolean takes true or false. A refusal keeps and republishes the old value.
#[tauri::command]
pub async fn acp_set_config(session_id: String, config_id: String, value: serde_json::Value) -> Result<(), ApiError> {
    blocking(move || crate::acp::set_config(&session_id, &config_id, &value).map_err(native_error)).await
}

/// Switch auto-approval of a running conversation (ADR-9). The restore record
/// keeps the new mode, so a restored conversation continues with it; a
/// conversation without a record (a remote one) is switched all the same.
#[tauri::command]
pub async fn acp_set_auto_approve(app: AppHandle, session_id: String, enabled: bool) -> Result<(), ApiError> {
    blocking(move || {
        let mode = crate::acp::set_auto_approve(&session_id, enabled).map_err(native_error)?;
        let db = app.state::<AppState>().database(&app)?;
        crate::workbench_restore::record_mode(&db, &session_id, mode).map_err(native_error)
    })
    .await
}

/// Switch the shared-service tiered permission profile (`manual` / `workspace_safe` / `auto_yolo`) (R14).
#[tauri::command]
pub async fn acp_set_permission_profile(
    app: AppHandle,
    session_id: String,
    profile: crate::acp::AcpPermissionProfile,
) -> Result<(), ApiError> {
    blocking(move || {
        let mode = crate::acp::set_permission_profile(&session_id, profile).map_err(native_error)?;
        let db = app.state::<AppState>().database(&app)?;
        crate::workbench_restore::record_mode(&db, &session_id, mode).map_err(native_error)
    })
    .await
}

/// Single authoritative SQLite ACP config catalog (R15): list all entries.
#[tauri::command]
pub async fn acp_config_catalog_list(
    app: AppHandle,
) -> Result<Vec<crate::acp::config_catalog::AcpConfigCatalogEntry>, ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| Ok(crate::acp::config_catalog::list(db)))
    })
    .await
}

/// Record observed selectors for `(tool_id, protocol)` into SQLite `acp_config_catalog_v1` (R15).
#[tauri::command]
pub async fn acp_config_catalog_record(
    app: AppHandle,
    tool_id: String,
    protocol: crate::acp::ProtocolPreference,
    selectors: Vec<crate::acp::config_catalog::AcpCatalogSelector>,
) -> Result<bool, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::acp::config_catalog::record_selectors(db, &tool_id, protocol, selectors)
                .map_err(native_error)
        })
    })
    .await
}

/// One-time silent migration of legacy frontend localStorage catalog entries into SQLite (R15).
#[tauri::command]
pub async fn acp_config_catalog_import(
    app: AppHandle,
    entries: Vec<crate::acp::config_catalog::AcpConfigCatalogEntry>,
) -> Result<Vec<crate::acp::config_catalog::AcpConfigCatalogEntry>, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::acp::config_catalog::import_entries(db, entries).map_err(native_error)
        })
    })
    .await
}

/// List all local desktop custom stdio ACP agents (R16).
#[tauri::command]
pub async fn acp_custom_agents_list(
    app: AppHandle,
) -> Result<Vec<crate::acp::custom_agents::AcpCustomAgent>, ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| crate::acp::custom_agents::list(db).map_err(native_error))
    })
    .await
}

/// List read-only enabled & confirmed custom stdio ACP agent summaries (R16).
#[tauri::command]
pub async fn acp_custom_agents_enabled(
    app: AppHandle,
) -> Result<Vec<crate::acp::custom_agents::AcpCustomAgentSummary>, ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| Ok(crate::acp::custom_agents::list_enabled(db)))
    })
    .await
}

#[tauri::command]
pub async fn acp_custom_agent_save(
    app: AppHandle,
    agent: crate::acp::custom_agents::AcpCustomAgent,
    secret_values: Option<std::collections::BTreeMap<String, String>>,
) -> Result<crate::acp::custom_agents::AcpCustomAgent, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::acp::custom_agents::save_with_credentials(
                db,
                agent,
                &AppCredentialStore,
                secret_values.unwrap_or_default(),
            )
            .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn acp_custom_agent_delete(app: AppHandle, id: String) -> Result<(), ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::acp::custom_agents::delete(db, &id, &AppCredentialStore).map_err(native_error)
        })?;
        if let Ok(data_dir) = app.path().app_data_dir() {
            crate::acp::acp_registry::cleanup_managed_binary(&data_dir, &id);
        }
        Ok(())
    })
    .await
}

/// Store one sensitive env var for a custom stdio ACP agent in `CredentialStore` and return its reference.
#[tauri::command]
pub async fn acp_custom_agent_store_secret(
    existing_ref: Option<String>,
    secret_value: String,
) -> Result<String, ApiError> {
    blocking(move || {
        crate::acp::custom_agents::store_env_secret(
            &AppCredentialStore,
            existing_ref.as_deref(),
            &secret_value,
        )
        .map_err(native_error)
    })
    .await
}

/// Run a real bounded JSON-RPC `initialize` handshake against a saved custom stdio ACP agent.
#[tauri::command]
pub async fn acp_custom_agent_test(
    app: AppHandle,
    id: String,
) -> Result<crate::acp::custom_agents::CustomAgentHandshakeResult, ApiError> {
    blocking(move || {
        let agent = app.state::<AppState>().with_database(&app, |db| {
            crate::acp::custom_agents::load(db, &id).map_err(native_error)
        })?;
        Ok(crate::acp::custom_agents::test_handshake(
            &agent,
            &AppCredentialStore,
            None,
        ))
    })
    .await
}

/// Start a live local stdio ACP session for an enabled & confirmed custom ACP agent (R16).
#[tauri::command]
pub async fn acp_start_custom_agent(
    app: AppHandle,
    agent_id: String,
    directory: String,
    options: Option<crate::acp::custom_agents::CustomAgentLaunchOptions>,
) -> Result<crate::acp::AcpSessionSnapshot, ApiError> {
    blocking(move || {
        let agent = app.state::<AppState>().with_database(&app, |db| {
            crate::acp::custom_agents::load(db, &agent_id).map_err(native_error)
        })?;
        let dir = if !directory.trim().is_empty() {
            std::path::PathBuf::from(directory.trim())
        } else if let Some(cwd) = agent.cwd.as_deref().filter(|s| !s.trim().is_empty()) {
            std::path::PathBuf::from(cwd.trim())
        } else {
            home()?
        };
        if !dir.is_dir() {
            return Err(native_error("请选择有效的本地工作区目录".into()));
        }
        let opts = options.unwrap_or_default();
        let mut protected_keys = launch::reserved_environment_keys();
        for var in &agent.env {
            protected_keys.push(var.key.clone());
        }
        let resolved_user_env = app.state::<AppState>().with_database(&app, |db| {
            let (ws_id, repo_id) = opts
                .project_id
                .as_deref()
                .and_then(|pid| crate::env_vars::resolve_project_scope(db, pid).ok())
                .unwrap_or((None, None));
            launch::resolve_user_environment_for_context(
                Some(db),
                &AppCredentialStore,
                opts.environment.as_ref(),
                ws_id.as_deref(),
                repo_id.as_deref(),
                &protected_keys,
            )
            .map_err(native_error)
        })?;
        let spec = crate::acp::custom_agents::build_acp_start_with_env(
            &agent,
            &AppCredentialStore,
            dir,
            opts.project_id,
            opts.mode.unwrap_or(adapters::LaunchMode::Normal),
            opts.protocol.unwrap_or(crate::acp::ProtocolPreference::Auto),
            opts.initial_prompt,
            opts.resume_native_id,
            opts.session_environment.unwrap_or_default(),
            resolved_user_env.variables,
        )
        .map_err(native_error)?;
        let snapshot = crate::acp::start(spec, None, None).map_err(native_error)?;
        if !resolved_user_env.group_ids.is_empty() {
            let _ = app.state::<AppState>().with_database(&app, |db| {
                for group_id in &resolved_user_env.group_ids {
                    let _ = crate::env_vars::record_usage(db, "local", group_id, None, true);
                }
                Ok::<(), ApiError>(())
            });
        }
        Ok(snapshot)
    })
    .await
}

/// Configured official and private ACP Registry sources (R16).
#[tauri::command]
pub async fn acp_registry_sources(
    app: AppHandle,
) -> Result<Vec<crate::acp::acp_registry::AcpRegistrySource>, ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| Ok(crate::acp::acp_registry::list_sources(db)))
    })
    .await
}

#[tauri::command]
pub async fn acp_registry_save_source(
    app: AppHandle,
    source: crate::acp::acp_registry::AcpRegistrySource,
) -> Result<Vec<crate::acp::acp_registry::AcpRegistrySource>, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::acp::acp_registry::save_source(db, source).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn acp_registry_delete_source(
    app: AppHandle,
    id: String,
) -> Result<Vec<crate::acp::acp_registry::AcpRegistrySource>, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::acp::acp_registry::delete_source(db, &id).map_err(native_error)
        })
    })
    .await
}

/// Fetch official & private ACP Registry entries with SQLite cache and offline fallback (R16).
#[tauri::command]
pub async fn acp_registry_fetch(
    app: AppHandle,
    cache_only: Option<bool>,
) -> Result<crate::acp::acp_registry::AcpRegistryFetchResult, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            Ok(crate::acp::acp_registry::fetch(db, cache_only.unwrap_or(false)))
        })
    })
    .await
}

/// Install or repair a custom stdio ACP agent from an ACP Registry entry, downloading
/// and safely extracting any binary distribution archive into local app data.
#[tauri::command]
pub async fn acp_registry_install_agent(
    app: AppHandle,
    entry: crate::acp::acp_registry::AcpRegistryEntry,
) -> Result<crate::acp::custom_agents::AcpCustomAgent, ApiError> {
    blocking(move || {
        let data_dir = app
            .path()
            .app_data_dir()
            .map_err(|err| native_error(format!("无法获取应用数据目录：{err}")))?;
        app.state::<AppState>().with_database(&app, |db| {
            crate::acp::acp_registry::install_registry_agent(db, &data_dir, &entry)
                .map_err(native_error)
        })
    })
    .await
}

/// Save the "always allow" rule a waiting request offered and allow that
/// request once. A rule that could not answer its request is removed again.
#[tauri::command]
pub async fn acp_add_permission_rule(
    app: AppHandle,
    session_id: String,
    request_id: String,
) -> Result<crate::acp::permission_rules::AcpPermissionRule, ApiError> {
    blocking(move || {
        let draft = crate::acp::permission_rule_draft(&session_id, &request_id).map_err(native_error)?;
        let db = app.state::<AppState>().database(&app)?;
        let before = crate::acp::permission_rules::list(&db).map_err(native_error)?;
        let rule = crate::acp::permission_rules::insert(&db, &draft.project_key, &draft.tool_id, &draft.candidate).map_err(native_error)?;
        if let Err(error) = crate::acp::respond_permission(&session_id, &request_id, Some(&draft.option_id)) {
            if !before.iter().any(|existing| existing.id == rule.id) {
                let _ = crate::acp::permission_rules::delete(&db, &rule.id);
            }
            return Err(native_error(error));
        }
        Ok(rule)
    })
    .await
}

/// Every saved "always allow" rule on this machine. Rules are local only.
#[tauri::command]
pub async fn acp_permission_rules_list(app: AppHandle) -> Result<Vec<crate::acp::permission_rules::AcpPermissionRule>, ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| crate::acp::permission_rules::list(db).map_err(native_error))
    })
    .await
}

/// Remove one rule; the next matching request asks again.
#[tauri::command]
pub async fn acp_permission_rule_delete(app: AppHandle, id: String) -> Result<(), ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| crate::acp::permission_rules::delete(db, &id).map_err(native_error))
    })
    .await
}

/// Close a conversation for good: the agent ends, any companion terminals bound
/// to it are cascade-closed inside `acp::close`, and its restore record is
/// forgotten so a restart does not bring back a tab the user closed.
#[tauri::command]
pub async fn acp_close(app: AppHandle, session_id: String) -> Result<(), ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::workbench_restore::close_conversation(&db, &session_id).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn set_worktree_launch(app: AppHandle, mode: String) -> Result<launch::LaunchSettings, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            launch::set_worktree_launch(db, &mode).map_err(native_error)
        })
    })
    .await
}

/// The stored ACP endpoints: HTTP and WebSocket addresses this machine may talk
/// to. A row carries the host, the transport and the credential *reference*;
/// never a credential.
#[tauri::command]
pub async fn acp_endpoints(app: AppHandle) -> Result<Vec<crate::acp::EndpointSummary>, ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| crate::acp::endpoints::list(db).map_err(native_error))
    })
    .await
}

/// Save one endpoint. The row is validated first, so a saved endpoint can
/// always be planned.
#[tauri::command]
pub async fn acp_save_endpoint(app: AppHandle, settings: crate::acp::AcpEndpointSettings) -> Result<crate::acp::EndpointSummary, ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| crate::acp::endpoints::save(db, settings).map_err(native_error))
    })
    .await
}

#[tauri::command]
pub async fn acp_delete_endpoint(app: AppHandle, endpoint_id: String) -> Result<(), ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| crate::acp::endpoints::delete(db, &endpoint_id).map_err(native_error))
    })
    .await
}

/// Stored ACP launch presets: protocol preference, additional directories,
/// system prompt, non-sensitive MCP descriptors and optional endpoint id.
#[tauri::command]
pub async fn list_acp_launch_presets(
    app: AppHandle,
) -> Result<Vec<crate::acp_presets::AcpLaunchPreset>, ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| crate::acp_presets::list(db).map_err(native_error))
    })
    .await
}

/// Create or update one ACP launch preset. Runtime MCP credentials (`environment`,
/// `headers`) are stripped before persistence and never stored or synced.
#[tauri::command]
pub async fn save_acp_launch_preset(
    app: AppHandle,
    draft: crate::acp_presets::AcpLaunchPresetDraft,
) -> Result<crate::acp_presets::AcpLaunchPreset, ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| crate::acp_presets::save(db, draft).map_err(native_error))
    })
    .await
}

#[tauri::command]
pub async fn delete_acp_launch_preset(app: AppHandle, id: String) -> Result<(), ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| crate::acp_presets::delete(db, &id).map_err(native_error))
    })
    .await
}

/// Test one endpoint by opening a real conversation over it and closing it
/// again. The credential is read from the shared credential store for this one
/// attempt and is never returned.
#[tauri::command]
pub async fn acp_test_endpoint(app: AppHandle, endpoint_id: String) -> Result<crate::acp::EndpointTest, ApiError> {
    blocking(move || {
        let settings = app
            .state::<AppState>()
            .with_database(&app, |db| crate::acp::endpoints::load(db, &endpoint_id).map_err(native_error))?;
        let credential = endpoint_credential(&settings)?;
        Ok(crate::acp::test_endpoint(&settings, credential))
    })
    .await
}

/// Test an unsaved endpoint draft in memory without writing to SQLite.
/// The credential (if Bearer auth is selected) is read from the shared
/// credential store for this one attempt and is never returned.
#[tauri::command]
pub async fn acp_test_endpoint_draft(
    _app: AppHandle,
    settings: crate::acp::AcpEndpointSettings,
) -> Result<crate::acp::EndpointTest, ApiError> {
    blocking(move || test_endpoint_draft_in_memory(&settings)).await
}

fn test_endpoint_draft_in_memory(
    settings: &crate::acp::AcpEndpointSettings,
) -> Result<crate::acp::EndpointTest, ApiError> {
    if let Err(error) = crate::acp::transport::plan_endpoint(settings) {
        return Ok(crate::acp::EndpointTest {
            ok: false,
            transport: None,
            agent: None,
            protocol_version: None,
            services: None,
            error: Some(error),
            certificate: None,
        });
    }
    let credential = endpoint_credential(settings)?;
    Ok(crate::acp::test_endpoint(settings, credential))
}

/// Start a real conversation over one stored endpoint. The credential is read
/// from the shared store for this connection only; protocol preference, mode,
/// resume target, session environment and initial prompt are forwarded through
/// `EndpointLaunchOptions`.
#[tauri::command]
pub async fn acp_start_endpoint(
    app: AppHandle,
    endpoint_id: String,
    initial_prompt: Option<String>,
    options: Option<crate::acp::EndpointLaunchOptions>,
) -> Result<crate::acp::AcpSessionSnapshot, ApiError> {
    blocking(move || {
        let settings = app
            .state::<AppState>()
            .with_database(&app, |db| crate::acp::endpoints::load(db, &endpoint_id).map_err(native_error))?;
        let credential = endpoint_credential(&settings)?;
        let mut launch_options = options.unwrap_or_default();
        if launch_options
            .initial_prompt
            .as_deref()
            .map(str::trim)
            .unwrap_or_default()
            .is_empty()
        {
            launch_options.initial_prompt = initial_prompt;
        }
        crate::acp::start_stored_endpoint(&settings, credential, Some(launch_options)).map_err(native_error)
    })
    .await
}

/// Read the endpoint's own credential for one connection attempt. A reference
/// that is not an app-managed connection secret is refused instead of being
/// sent as if it were one.
fn endpoint_credential(settings: &crate::acp::AcpEndpointSettings) -> Result<Option<String>, ApiError> {
    if settings.auth != crate::acp::EndpointAuthMode::Bearer {
        return Ok(None);
    }
    let reference = settings.credential_reference.as_deref().unwrap_or_default();
    if !profile::valid_connection_secret_ref(reference) {
        return Err(native_error("端点凭据引用无效，请重新选择".into()));
    }
    AppCredentialStore.get(reference).map(Some).map_err(native_error)
}

/// Open a new connection generation for an endpoint conversation. Nothing the
/// previous generation did not confirm is replayed; continuing the protocol
/// session is an explicit resume the user asks for.
#[tauri::command]
pub async fn acp_reconnect(session_id: String) -> Result<crate::acp::AcpSessionSnapshot, ApiError> {
    blocking(move || crate::acp::reconnect(&session_id).map_err(native_error)).await
}

/// Continue an endpoint conversation on the connection that replaced the one it
/// started on. The agent replays the session (v2 `session/resume` with a replay
/// from the start); nothing this host wrote before is resent.
#[tauri::command]
pub async fn acp_resume_session(session_id: String) -> Result<crate::acp::AcpSessionSnapshot, ApiError> {
    blocking(move || crate::acp::resume_after_reconnect(&session_id).map_err(native_error)).await
}

/// Read-only real Git worktree changes for one ACP session (local Git or verified SSH).
#[tauri::command]
pub async fn acp_worktree_changes(session_id: String) -> Result<crate::acp::AcpWorktreeChanges, ApiError> {
    blocking(move || crate::acp::worktree_changes(&session_id).map_err(native_error)).await
}

/// Read-only old/new diff for one changed worktree path (bounded to 512 KiB).
#[tauri::command]
pub async fn acp_worktree_file_diff(
    session_id: String,
    path: String,
) -> Result<crate::acp::AcpWorktreeFileDiff, ApiError> {
    blocking(move || crate::acp::worktree_file_diff(&session_id, &path).map_err(native_error)).await
}

/// Availability and summary list of local Git turn-level checkpoints.
#[tauri::command]
pub async fn acp_checkpoints(session_id: String) -> Result<crate::acp::AcpCheckpointList, ApiError> {
    blocking(move || crate::acp::checkpoints(&session_id).map_err(native_error)).await
}

/// Dry-run preview before reverting a single file or whole turn checkpoint.
#[tauri::command]
pub async fn acp_preview_revert(
    session_id: String,
    turn_id: String,
    path: Option<String>,
) -> Result<crate::acp::AcpRevertPreview, ApiError> {
    blocking(move || crate::acp::preview_revert(&session_id, &turn_id, path.as_deref()).map_err(native_error)).await
}

/// Revert a single file or whole turn to its pre-turn local Git checkpoint.
#[tauri::command]
pub async fn acp_revert_checkpoint(
    session_id: String,
    turn_id: String,
    path: Option<String>,
) -> Result<crate::acp::AcpRevertResult, ApiError> {
    blocking(move || crate::acp::revert_checkpoint(&session_id, &turn_id, path.as_deref()).map_err(native_error)).await
}

/// Checkpoint-net diff of one file for hunk review in the Diff drawer.
#[tauri::command]
pub async fn acp_review_file_diff(
    session_id: String,
    scope: String,
    path: String,
) -> Result<crate::acp::AcpReviewFileDiff, ApiError> {
    blocking(move || crate::acp::review_file_diff(&session_id, &scope, &path).map_err(native_error)).await
}

/// Revert one reviewed hunk back to its checkpoint content.
#[tauri::command]
pub async fn acp_revert_hunk(
    session_id: String,
    scope: String,
    path: String,
    base_ref: String,
    expected_hash: String,
    hunk: crate::acp::AcpHunkRange,
) -> Result<crate::acp::AcpHunkRevertResult, ApiError> {
    blocking(move || {
        crate::acp::revert_hunk(&session_id, &scope, &path, &base_ref, &expected_hash, hunk).map_err(native_error)
    })
    .await
}

/// Undo the latest revert of one session when its files were not edited since.
#[tauri::command]
pub async fn acp_undo_revert(session_id: String, undo_id: String) -> Result<crate::acp::AcpUndoResult, ApiError> {
    blocking(move || crate::acp::undo_revert(&session_id, &undo_id).map_err(native_error)).await
}

/// Fork an ACP session using declared `session/fork` capability and open the
/// resulting independent conversation. With `initial_prompt` the new
/// conversation sends it once the forked session has been resumed (ADR-4).
/// A failure after the agent forked is reported as `acp_fork_start_failed`, so
/// the view gives the prompt back instead of keeping it in the editor.
#[tauri::command]
pub async fn acp_fork_session(
    app: AppHandle,
    session_id: String,
    source_native_id: Option<String>,
    message_id: Option<String>,
    initial_prompt: Option<crate::acp::AcpForkPrompt>,
) -> Result<crate::acp::AcpSessionSnapshot, ApiError> {
    blocking(move || {
        let target = crate::acp::fork_session_prepare(&session_id, source_native_id.as_deref(), message_id.as_deref(), initial_prompt)
            .map_err(fork_error)?;
        let snapshot = match target {
            crate::acp::ForkTarget::Endpoint(snapshot) => *snapshot,
            crate::acp::ForkTarget::Launch(envelope) => {
                let cleanup_key = envelope
                    .fork_source
                    .as_ref()
                    .and_then(|fork| fork.staging_id.clone())
                    .or_else(|| envelope.resume_native_id.clone())
                    .unwrap_or_default();
                let launched = launch_now(&app, *envelope);
                // Taken by the new conversation, or left by a launch that failed.
                if !cleanup_key.is_empty() {
                    crate::acp::take_fork_attachments(&cleanup_key);
                }
                let started = launched.map_err(|error| ApiError { code: FORK_START_FAILED, ..error })?;
                let new_id = started
                    .session_id
                    .ok_or_else(|| fork_error(crate::acp::ForkError::Start("分叉会话已创建但未返回会话编号".into())))?;
                crate::acp::snapshot(&new_id).map_err(native_error)?
            }
        };
        // Persist parent-child fork lineage in local-only `workbench_session_meta` (R3).
        let _ = app.state::<AppState>().with_database(&app, |db| {
            let _ = upsert_workbench_session_meta_in_db(
                db,
                WorkbenchSessionMetaPatch {
                    session_id: snapshot.id.clone(),
                    parent_session_id: Some(Some(session_id.clone())),
                    fork_anchor_id: Some(message_id.clone()),
                    ..Default::default()
                },
            );
            Ok(())
        });
        Ok(snapshot)
    })
    .await
}

/// The error code of a fork whose agent-side session exists but whose new
/// conversation did not start.
const FORK_START_FAILED: &str = "acp_fork_start_failed";

/// A refused fork prompt keeps its stable code (`acp_fork_prompt_*`) so the
/// view can word it in the user's language.
fn fork_error(error: crate::acp::ForkError) -> ApiError {
    let mut api = native_error(error.message().to_owned());
    match error {
        crate::acp::ForkError::Start(_) => api.code = FORK_START_FAILED,
        crate::acp::ForkError::Prompt(code) => {
            api.code = code;
            api.action = "修改提示词后重试。";
        }
        crate::acp::ForkError::Fork(_) => {}
    }
    api
}

/// Safely write sanitized conversation Markdown to a user-selected file path.
#[tauri::command]
pub async fn acp_export_markdown(destination: String, content: String) -> Result<(), ApiError> {
    blocking(move || crate::acp::export_markdown(&destination, &content).map_err(native_error)).await
}

/// The pictures and files a conversation's draft keeps across a restart
/// (ADR-6); a file that no longer exists comes back marked `missing`. Local
/// only: never exported or synced.
#[tauri::command]
pub async fn acp_draft_attachments_get(app: AppHandle, draft_key: String) -> Result<Vec<crate::acp::AcpDraftAttachment>, ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| crate::acp::drafts::get(db, &draft_key).map_err(native_error))
    })
    .await
}

/// Replace what a draft keeps; an empty list forgets it, a list beyond the
/// 24 MiB bound is refused and the old one stays.
#[tauri::command]
pub async fn acp_draft_attachments_set(
    app: AppHandle,
    draft_key: String,
    attachments: Vec<crate::acp::AcpDraftAttachment>,
) -> Result<(), ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| crate::acp::drafts::set(db, &draft_key, attachments).map_err(native_error))
    })
    .await
}

/// Forget what a draft keeps (sent, cleared, or its conversation forgotten).
#[tauri::command]
pub async fn acp_draft_attachments_delete(app: AppHandle, draft_key: String) -> Result<(), ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| crate::acp::drafts::delete(db, &draft_key).map_err(native_error))
    })
    .await
}

#[tauri::command]
pub async fn list_workbench_sessions() -> Result<Vec<crate::session_host::SessionSnapshot>, ApiError> {
    blocking(|| Ok(crate::session_host::list())).await
}

pub(crate) fn checkpoint_workbench(app: &AppHandle) -> Result<(), String> {
    let database = app.state::<AppState>().database(app).map_err(|error| error.message)?;
    crate::workbench_restore::checkpoint(&database)
}

pub(crate) fn record_terminal_resume(app: &AppHandle, id: &str, hint: &crate::terminal_program_resume::Hint) -> Result<(), ApiError> {
    let database = app.state::<AppState>().database(app)?;
    crate::workbench_restore::record_program_resume(&database, id, hint).map_err(native_error)
}

#[tauri::command]
pub async fn checkpoint_workbench_sessions(app: AppHandle) -> Result<(), ApiError> {
    blocking(move || checkpoint_workbench(&app).map_err(native_error)).await
}

#[tauri::command]
pub async fn list_workbench_restore_sessions(
    app: AppHandle,
) -> Result<Vec<crate::workbench_restore::SavedSession>, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::workbench_restore::list_non_team(&db).map_err(native_error)
    })
    .await
}

/// Per-item recovery progress. Saved records are read separately through
/// list_workbench_restore_sessions, so a view can show the pending tabs before
/// the whole batch finishes.
const WORKBENCH_RESTORE_EVENT: &str = "cliora:workbench-restore";

fn workbench_restore_reporter(app: AppHandle) -> impl Fn(crate::workbench_restore::RestoreEvent) + Send + Sync {
    move |event| {
        let _ = app.emit(WORKBENCH_RESTORE_EVENT, event);
    }
}

#[tauri::command]
pub async fn restore_workbench_sessions(app: AppHandle) -> Result<crate::workbench_restore::RestoreReport, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        let reporter = workbench_restore_reporter(app.clone());
        let report = crate::workbench_restore::restore_with(&db, &adapters::Registry::builtins(), &home()?, &reporter).map_err(native_error)?;
        let _ = crate::workbench_restore::remap_grid_layout(&db, &report.restored);
        Ok(report)
    }).await
}

#[tauri::command]
pub async fn restore_workbench_session(app: AppHandle, session_id: String, native_id: Option<String>) -> Result<crate::workbench_restore::RestoreReport, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        let reporter = workbench_restore_reporter(app.clone());
        let report = crate::workbench_restore::restore_selected_with(&db, &adapters::Registry::builtins(), &home()?, &session_id, native_id.as_deref(), &reporter).map_err(native_error)?;
        let _ = crate::workbench_restore::remap_grid_layout(&db, &report.restored);
        Ok(report)
    }).await
}

#[tauri::command]
pub async fn forget_workbench_restore(app: AppHandle, session_id: String) -> Result<(), ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::workbench_restore::forget(&db, &session_id).map_err(native_error)
    }).await
}

#[tauri::command]
pub async fn get_workbench_grid_layout(app: AppHandle) -> Result<Option<crate::workbench_restore::SavedGridLayout>, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::workbench_restore::load_grid_layout(&db).map_err(native_error)
    }).await
}

#[tauri::command]
pub async fn save_workbench_grid_layout(app: AppHandle, layout: crate::workbench_restore::SavedGridLayout) -> Result<(), ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::workbench_restore::save_grid_layout(&db, &layout).map_err(native_error)
    }).await
}

#[tauri::command]
pub async fn list_remote_sessions(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    target_id: Option<String>,
) -> Result<Vec<crate::launch::DiscoveredSession>, ApiError> {
    remote_blocking(window, operation, crate::remote::operations::Kind::Read, move || {
        app.state::<AppState>().with_database(&app, |db| {
            launch::discover_remote_sessions(db,target_id.as_deref()).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn list_remote_history(
    app: AppHandle,
) -> Result<Vec<crate::launch::RemoteSessionIndexEntry>, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            launch::list_remote_history(db).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn list_remote_native_history(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    target_id: String,
    refresh: bool,
) -> Result<Vec<history::HistorySession>, ApiError> {
    remote_blocking(window, operation, crate::remote::operations::Kind::Read, move || {
        app.state::<AppState>().with_database(&app, |db| {
            let target = enabled_target(db, &target_id)?;
        bind_remote_target(&target)?;
            history::remote_native::list(&adapters::Registry::builtins(), &target, refresh).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn list_remote_native_history_snapshot(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    target_id: String,
    refresh: bool,
) -> Result<history::remote_native::HistorySnapshot, ApiError> {
    remote_blocking(window, operation, crate::remote::operations::Kind::Read, move || {
        app.state::<AppState>().with_database(&app, |db| {
            let target = enabled_target(db, &target_id)?;
        bind_remote_target(&target)?;
            history::remote_native::list_snapshot(&adapters::Registry::builtins(), &target, refresh).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn get_remote_native_history(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    target_id: String,
    id: String,
) -> Result<history::HistoryDetail, ApiError> {
    remote_blocking(window, operation, crate::remote::operations::Kind::Read, move || {
        app.state::<AppState>().with_database(&app, |db| {
            let target = enabled_target(db, &target_id)?;
        bind_remote_target(&target)?;
            history::remote_native::detail(&adapters::Registry::builtins(), &target, &id).map_err(native_error)
        })
    })
    .await
}

fn enabled_target(db: &crate::database::Database, target_id: &str) -> Result<crate::remote::RemoteTarget, ApiError> {
    crate::remote::ensure_enabled(db).map_err(|error| native_error(error.to_string()))?;
    crate::remote::list_targets(db)
        .map_err(|error| native_error(error.to_string()))?
        .into_iter()
        .find(|item| item.id == target_id && item.enabled)
        .ok_or_else(|| native_error("远程主机不可用".into()))
}

/// A remote history record continued where it ran: the record names its own
/// tool, conversation and directory. The project is the one the launch
/// belongs to; the flag says the resume creates it because no saved project
/// of the host contains that directory.
fn remote_history_resume(
    db: &crate::database::Database,
    target: &crate::remote::RemoteTarget,
    id: &str,
    mode: adapters::LaunchMode,
    interaction: Option<launch::InteractionMode>,
) -> Result<(launch::LaunchRequest, crate::remote::RemoteProject, bool), ApiError> {
    let registry = adapters::Registry::builtins();
    let detail = history::remote_native::detail(&registry, target, id)
        .map_err(native_error)?;
    let session = &detail.session;
    if session.stale {
        return Err(native_error("会话源最近读取失败，请刷新后重试".into()));
    }
    let native_id = session
        .native_id
        .as_deref()
        .filter(|id| history::valid_native_id(id))
        .ok_or_else(|| native_error("原始记录没有可验证的恢复 ID".into()))?;
    let directory = session
        .cwd
        .as_deref()
        .map(str::trim)
        .filter(|cwd| !cwd.is_empty())
        .ok_or_else(|| native_error("原会话没有工作目录".into()))?;
    let (project, created) =
        launch::remote_history_project(db, target, &session.tool_id, directory).map_err(native_error)?;
    let resolved_interaction = match interaction {
        Some(explicit) => explicit,
        None => {
            let preferred = launch::interaction_preference(db).map_err(native_error)?.0;
            if preferred == launch::InteractionMode::Acp
                && launch::can_resume_remote_history_as_acp(&registry, &session.tool_id, directory, mode)
            {
                launch::InteractionMode::Acp
            } else {
                launch::InteractionMode::Terminal
            }
        }
    };
    Ok((
        launch::remote_history_resume_request_with_interaction(
            &project,
            &session.tool_id,
            native_id,
            directory,
            mode,
            resolved_interaction,
        ),
        project,
        created,
    ))
}

#[tauri::command]
pub async fn copy_remote_history_resume_command(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    target_id: String,
    id: String,
    mode: adapters::LaunchMode,
) -> Result<String, ApiError> {
    remote_blocking(window, operation, crate::remote::operations::Kind::Read, move || {
        app.state::<AppState>().with_database(&app, |db| {
            let target = enabled_target(db, &target_id)?;
            bind_remote_target(&target)?;
            let (request, project, _) = remote_history_resume(
                db,
                &target,
                &id,
                mode,
                Some(launch::InteractionMode::Terminal),
            )?;
            let plan = launch::plan_remote_history(
                db,
                &adapters::Registry::builtins(),
                request,
                project,
                target,
            )
            .map_err(|error| resume_error(error.into()))?;
            launch::native_command(&plan).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn resume_remote_history_session(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    target_id: String,
    id: String,
    mode: adapters::LaunchMode,
    interaction: Option<launch::InteractionMode>,
    environment: Option<launch::LaunchEnvironmentSelection>,
) -> Result<launch::LaunchResult, ApiError> {
    remote_blocking(window, operation, crate::remote::operations::Kind::Write, move || {
        // The directory becomes a remote project first: the launch, its
        // session index and a later resume all name the same one.
        let (mut request, created) = app.state::<AppState>().with_database(&app, |db| {
            let target = enabled_target(db, &target_id)?;
            bind_remote_target(&target)?;
            let (request, project, created) =
                remote_history_resume(db, &target, &id, mode, interaction)?;
            let created = created.then(|| (project.path.clone(), project.name.clone()));
            if created.is_some() {
                crate::remote::save_project(db, project).map_err(|error| native_error(error.to_string()))?;
            }
            Ok::<_, ApiError>((request, created))
        })?;
        request.environment = environment;
        let mut result = launch_now(&app, request)?;
        if let Some((path, name)) = created {
            result.warnings.push(format!("已将 {path} 添加为远程项目「{name}」"));
        }
        Ok(result)
    })
    .await
}

#[tauri::command]
pub async fn replay_workbench_session(session_id: String) -> Result<crate::session_host::ReplaySnapshot, ApiError> {
    blocking(move || crate::session_host::replay_snapshot(&session_id).map_err(native_error)).await
}

/// Branch and worktree of a local session directory; `None` when it is not in a repository or runs remotely.
pub(crate) fn workbench_local_directory(id: &str) -> Result<Option<PathBuf>, String> {
    crate::session_host::local_directory(id).or_else(|_| crate::acp::local_directory(id))
}

/// Local working directory of a top-level session eligible to own companion
/// terminals. Companion terminals themselves are rejected so they cannot nest.
pub(crate) fn companion_owner_local_directory(id: &str) -> Result<Option<PathBuf>, String> {
    if crate::session_host::is_companion(id) {
        return Err("伴随终端不能作为另一个伴随终端的所属会话".into());
    }
    crate::session_host::local_owner_directory(id).or_else(|_| crate::acp::local_directory(id))
}

#[tauri::command]
pub async fn workbench_git_context(app: AppHandle, session_id: String) -> Result<Option<crate::git_context::GitContext>, ApiError> {
    blocking(move || {
        // A remote session shows its branch like a local one: the host's `.git` metadata
        // is read over the persistent agent channel, with a short budget so a slow link
        // never holds the workbench's one in-flight Git read for long.
        if let Some(session) = find_live_remote_session(&session_id) {
            return remote_git_context(&app, &session);
        }
        let directory = workbench_local_directory(&session_id).map_err(native_error)?;
        Ok(directory.and_then(|path| crate::git_context::read(&path)))
    }).await
}

fn remote_git_context(app: &AppHandle, session: &LiveRemoteSession) -> Result<Option<crate::git_context::GitContext>, ApiError> {
    let Some(project_id) = session.project_id.as_deref().and_then(|id| id.strip_prefix("remote:")) else {
        return Ok(None);
    };
    let db = app.state::<AppState>().database(app)?;
    crate::remote::ensure_enabled(&db).map_err(|error| native_error(error.to_string()))?;
    let resolved = crate::launch::resolve_remote_project_ref(&db, project_id, false)
        .map_err(|_| native_error("远程项目不可用".into()))?;
    if !resolved.target.enabled {
        return Ok(None);
    }
    let directory = if !session.directory.is_empty() {
        session.directory.clone()
    } else if let Some(project) = resolved.saved_project {
        project.path
    } else {
        return Ok(None);
    };
    let context = crate::remote::operations::Context::local(crate::remote::operations::Kind::Read, std::time::Duration::from_secs(8));
    crate::remote::operations::scoped(context, || crate::remote::git_context::read(&resolved.target, &directory))
        .map_err(|error| native_error(error.to_string()))
}

/// Every checkout (main working tree and linked worktrees) of the repository at
/// `directory`; empty when it is not in a repository. Takes a stable repository
/// path (the project's path), not a live session cwd, so the list does not shift
/// as an agent moves around inside a session.
#[tauri::command]
pub async fn git_worktrees(directory: String) -> Result<Vec<crate::git_context::Worktree>, ApiError> {
    blocking(move || {
        let path = std::path::PathBuf::from(directory);
        // Outside a repository is an empty list; a repository that cannot be
        // read is an error the menu shows and retries, never a silent empty list.
        crate::git_context::worktrees_checked(&path).map_err(native_error)
    }).await
}

/// Resolve local directories (main checkouts and linked worktrees) to their
/// canonical repository main checkout and branch without spawning `git`.
#[tauri::command]
pub async fn resolve_git_roots(
    directories: Vec<String>,
) -> Result<std::collections::HashMap<String, crate::git_context::GitRootInfo>, ApiError> {
    blocking(move || Ok(crate::git_context::resolve_git_roots(&directories))).await
}

/// Safe directory-scoped file listing for pre-session launcher `@` mentions.
#[tauri::command]
pub async fn workspace_list_files(
    directory: String,
    query: Option<String>,
    limit: Option<usize>,
) -> Result<crate::acp::AcpFileList, ApiError> {
    blocking(move || {
        crate::acp::files::list_directory_files(
            Path::new(&directory),
            query.as_deref().unwrap_or(""),
            limit.unwrap_or(50),
        )
        .map_err(native_error)
    })
    .await
}

/// Safe directory-scoped read-only Git worktree changes for pre-session launcher `@` mentions.
#[tauri::command]
pub async fn workspace_git_changes(directory: String) -> Result<crate::acp::AcpWorktreeChanges, ApiError> {
    blocking(move || {
        crate::acp::worktree_diff::directory_worktree_changes(Path::new(&directory)).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn workspace_git_file_diff(
    directory: String,
    path: String,
) -> Result<crate::acp::AcpWorktreeFileDiff, ApiError> {
    blocking(move || {
        crate::acp::worktree_diff::directory_worktree_file_diff(Path::new(&directory), &path).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn workspace_compare_file_diff(
    left_directory: String,
    right_directory: String,
    path: String,
) -> Result<crate::acp::AcpWorktreeFileDiff, ApiError> {
    blocking(move || {
        crate::acp::worktree_diff::compare_directories_file_diff(
            Path::new(&left_directory),
            Path::new(&right_directory),
            &path,
        )
        .map_err(native_error)
    })
    .await
}

fn open_companion_terminal_sync(
    owner_session_id: &str,
) -> Result<crate::session_host::CompanionTerminalSnapshot, String> {
    let directory = companion_owner_local_directory(owner_session_id)?
        .ok_or_else(|| "仅本地会话支持打开伴随终端".to_owned())?;
    let mut inherited_env = crate::session_host::owner_user_environment(owner_session_id);
    if inherited_env.is_empty() {
        inherited_env = crate::acp::owner_user_environment(owner_session_id);
    }
    crate::session_host::open_companion_with_env(owner_session_id, &directory, &inherited_env)
}

/// Open an isolated local companion PTY terminal bound to a live local session.
#[tauri::command]
pub async fn open_companion_terminal(
    owner_session_id: String,
) -> Result<crate::session_host::CompanionTerminalSnapshot, ApiError> {
    blocking(move || open_companion_terminal_sync(&owner_session_id).map_err(native_error)).await
}

/// List isolated companion terminals currently bound to `owner_session_id`.
#[tauri::command]
pub async fn list_companion_terminals(
    owner_session_id: String,
) -> Result<Vec<crate::session_host::CompanionTerminalSnapshot>, ApiError> {
    blocking(move || Ok(crate::session_host::list_companions(&owner_session_id))).await
}

/// Close one companion terminal by id. Refuses non-companion sessions.
#[tauri::command]
pub async fn close_companion_terminal(terminal_id: String) -> Result<(), ApiError> {
    blocking(move || crate::session_host::close_companion(&terminal_id).map_err(native_error)).await
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LiveRemoteKind {
    Terminal,
    Acp,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct LiveRemoteSession {
    kind: LiveRemoteKind,
    id: String,
    project_id: Option<String>,
    remote_session_id: String,
    tool_id: String,
    directory: String,
    mode: crate::adapters::LaunchMode,
}

fn find_live_remote_session(session_id: &str) -> Option<LiveRemoteSession> {
    if let Some(session) = crate::session_host::list()
        .into_iter()
        .find(|session| session.id == session_id && session.remote_session_id.is_some())
    {
        let remote_session_id = session.remote_session_id?;
        return Some(LiveRemoteSession {
            kind: LiveRemoteKind::Terminal,
            id: session.id,
            project_id: session.project_id,
            remote_session_id,
            tool_id: session.tool_id,
            directory: session.directory,
            mode: session.mode,
        });
    }
    crate::acp::remote_review_session(session_id).map(|session| LiveRemoteSession {
        kind: LiveRemoteKind::Acp,
        id: session.id,
        project_id: session.project_id,
        remote_session_id: session.remote_session_id,
        tool_id: session.tool_id,
        directory: session.directory,
        mode: session.mode,
    })
}

fn live_remote_origin(db: &Database, session: &LiveRemoteSession) -> Result<launch::RemoteSessionIndexEntry, ApiError> {
    let Some(project_id) = session.project_id.as_deref().and_then(|id| id.strip_prefix("remote:")) else {
        return Err(crate::twiglane::api_error("target_changed"));
    };
    if session.kind == LiveRemoteKind::Acp {
        if !crate::twiglane::remote_review::id(&session.remote_session_id) {
            return Err(crate::twiglane::api_error("target_changed"));
        }
        let resolved = crate::launch::resolve_remote_project_ref(db, project_id, false)
            .map_err(|_| crate::twiglane::api_error("target_changed"))?;
        return Ok(launch::RemoteSessionIndexEntry {
            remote_session_id: session.remote_session_id.clone(),
            project_id: resolved.project_key,
            target_id: resolved.target.id,
            tool_id: session.tool_id.clone(),
            directory: session.directory.clone(),
            mode: session.mode,
            started_at: 0,
            last_seen_at: 0,
            native_id: None,
        });
    }
    let mut origins = launch::list_remote_sessions(db).map_err(native_error)?.into_iter().filter(|entry| {
        entry.remote_session_id == session.remote_session_id && entry.project_id == project_id
            && entry.tool_id == session.tool_id && entry.directory == session.directory
    });
    let origin = origins.next().ok_or_else(|| crate::twiglane::api_error("target_changed"))?;
    if origins.next().is_some() { return Err(crate::twiglane::api_error("target_changed")); }
    Ok(origin)
}

fn bound_remote_origin(db: &Database, binding: &crate::remote::twiglane_review::Binding) -> Result<launch::RemoteSessionIndexEntry, ApiError> {
    if let Some(origin) = launch::list_remote_sessions(db)
        .map_err(native_error)?
        .into_iter()
        .find(|origin| binding.matches_origin(origin))
    {
        return Ok(origin);
    }
    if !crate::twiglane::remote_review::id(&binding.remote_session) {
        return Err(crate::twiglane::api_error("target_changed"));
    }
    let resolved = crate::launch::resolve_remote_project_ref(db, &binding.project_id, false)
        .ok()
        .filter(|resolved| resolved.target.id == binding.target_id)
        .ok_or_else(|| crate::twiglane::api_error("target_changed"))?;
    let origin = launch::RemoteSessionIndexEntry {
        remote_session_id: binding.remote_session.clone(),
        project_id: resolved.project_key,
        target_id: resolved.target.id,
        tool_id: binding.tool_id.clone(),
        directory: binding.directory.clone(),
        mode: crate::adapters::LaunchMode::Normal,
        started_at: 0,
        last_seen_at: 0,
        native_id: None,
    };
    let live_acp = crate::acp::remote_review_sessions().into_iter().any(|session| {
        session.remote_session_id == binding.remote_session
            && session.project_id.as_deref().and_then(|id| id.strip_prefix("remote:")) == Some(binding.project_id.as_str())
            && session.tool_id == binding.tool_id
            && session.directory == binding.directory
    });
    let saved_acp = live_acp || crate::workbench_restore::list(db)
        .map_err(native_error)?
        .into_iter()
        .any(|saved| {
            saved.interaction == launch::InteractionMode::Acp
                && saved.ssh_owner.as_deref() == Some(binding.remote_session.as_str())
                && saved.project_id.as_deref().and_then(|id| id.strip_prefix("remote:")) == Some(binding.project_id.as_str())
                && saved.tool_id == binding.tool_id
                && saved.directory == binding.directory
        });
    let persisted_review = saved_acp || crate::twiglane::remote_review::source_for_origin(db, &origin)
        .map_err(native_error)?
        .is_some();
    if persisted_review {
        Ok(origin)
    } else {
        Err(crate::twiglane::api_error("target_changed"))
    }
}

fn read_remote_review(
    db: &Database,
    origin: &launch::RemoteSessionIndexEntry,
    session_id: &str,
    expected: Option<&crate::remote::twiglane_review::Binding>,
) -> Result<(crate::remote::twiglane_review::Binding, crate::twiglane::CodeStatus), ApiError> {
    crate::remote::ensure_enabled(db).map_err(|_| crate::twiglane::api_error("target_changed"))?;
    let target = crate::remote::target(db, &origin.target_id).map_err(|_| crate::twiglane::api_error("target_changed"))?;
    let has_project = || crate::remote::list_projects(db, Some(&target.id))
        .is_ok_and(|projects| projects.iter().any(|p| p.id == origin.project_id));
    if !has_project() { return Err(crate::twiglane::api_error("target_changed")); }
    let data = crate::remote::twiglane_review::read(&target, origin, session_id, expected).map_err(crate::twiglane::api_error)?;
    let same_target = crate::remote::target(db, &target.id)
        .is_ok_and(|now| crate::remote::operations::target_identity(&now) == crate::remote::operations::target_identity(&target));
    bound_remote_origin(db, &data.0)?;
    if !same_target || !has_project() { return Err(crate::twiglane::api_error("target_changed")); }
    Ok(data)
}

#[tauri::command]
pub async fn workbench_code_status(app: AppHandle, session_id: String) -> Result<crate::twiglane::CodeStatus, ApiError> {
    blocking(move || {
        if let Some(session) = find_live_remote_session(&session_id) {
            let db = app.state::<AppState>().database(&app)?;
            let origin = live_remote_origin(&db, &session)?;
            let latest = crate::twiglane::remote_review::source_for_origin(&db, &origin).map_err(native_error)?;
            let pinned = latest.as_ref().and_then(|s| s.remote_binding.as_ref());
            return read_remote_review(&db, &origin, &session_id, pinned).map(|(_,status)| status);
        }
        let directory = review_directory(&session_id)?;
        Ok(crate::twiglane::code_status(&session_id, &directory))
    }).await
}

fn review_directory(session_id: &str) -> Result<PathBuf, ApiError> {
    let directory = workbench_local_directory(session_id)
        .map_err(|_| crate::twiglane::api_error("session_unknown"))?;
    crate::twiglane::review_target(directory).map_err(crate::twiglane::api_error)
}

/// Start one review: a fresh reviewId, the canonical worktree path and its HEAD.
/// Register before publishing the URL; a definite failure rolls back only this unconfirmed attempt.
#[tauri::command]
pub async fn twiglane_start_review(
    app: AppHandle,
    session_id: String,
) -> Result<crate::twiglane::ReviewState, ApiError> {
    blocking(move || {
        if let Some(session) = find_live_remote_session(&session_id) {
            let db = app.state::<AppState>().database(&app)?;
            let origin = live_remote_origin(&db, &session)?;
            let (binding, status) = read_remote_review(&db, &origin, &session_id, None)?;
            let active = find_live_remote_session(&session_id).is_some_and(|current| {
                current.kind == session.kind
                    && current.project_id == session.project_id
                    && current.remote_session_id == session.remote_session_id
                    && current.tool_id == session.tool_id
                    && current.directory == session.directory
            });
            if !active { return Err(crate::twiglane::api_error("target_changed")); }
            let root = status.worktree_path.as_deref().ok_or_else(|| crate::twiglane::api_error("not_a_worktree"))?;
            let mut state = crate::twiglane::new_review(&session_id, root, status.session_base.clone());
            state.protocol_version = 1;
            state.remote_binding = Some(binding);
            let url = crate::twiglane::source_review_url(&state).map_err(crate::twiglane::api_error)?;
            return crate::twiglane::remote_review::publish(&db, state, || {
                tauri_plugin_opener::open_url(&url, None::<&str>).map_err(|_| ())
            }).map_err(|error| {
                if error == "open_failed" { crate::twiglane::api_error("open_failed") } else { native_error(error) }
            });
        }
        let directory = review_directory(&session_id)?;
        let root = crate::twiglane::checked_worktree(&directory).map_err(crate::twiglane::api_error)?;
        let path = crate::twiglane::url_path(&root).map_err(crate::twiglane::api_error)?;
        let previous = app.state::<AppState>().reviews.latest_for_session(&session_id);
        let baseline = crate::twiglane::baseline(&session_id, &root, previous.as_ref());
        let mut state = crate::twiglane::new_review(&session_id, &path, baseline);
        app.state::<AppState>().with_database(&app, |db| {
            let host = crate::workspaces::local_host_id().map_err(native_error)?;
            if let Some(context) = crate::workspaces::session_contexts(db).map_err(native_error)?.into_iter().find(|context| context.session_id == session_id && context.host_id == host) {
                // Attribution belongs to this session, never to the currently selected project.
                state.workspace_id = Some(context.workspace_id.clone());
                state.repository_id = Some(context.repository_id);
                state.workspace_name = crate::workspaces::display_name(db, &context.workspace_id).map_err(native_error)?.map(|name| name.chars().take(80).collect());
            }
            Ok(())
        })?;
        let url = crate::twiglane::source_review_url(&state).map_err(crate::twiglane::api_error)?;
        app.state::<AppState>().reviews.publish(state, || {
            tauri_plugin_opener::open_url(&url, None::<&str>).map_err(|_| ())
        }).map_err(crate::twiglane::api_error)
    })
    .await
}

/// Start an offline Twiglane review directly from a local Git worktree directory
/// without requiring a live session ID (R4). Allocates/reuses a valid UUID v4
/// session identifier mapped to the canonical worktree root.
#[tauri::command]
pub async fn twiglane_start_directory_review(
    app: AppHandle,
    directory: String,
    title: Option<String>,
) -> Result<crate::twiglane::ReviewState, ApiError> {
    let _ = title;
    blocking(move || {
        let trimmed = directory.trim();
        if trimmed.is_empty() {
            return Err(crate::twiglane::api_error("invalid_path"));
        }
        let root = crate::twiglane::checked_worktree(Path::new(trimmed))
            .map_err(crate::twiglane::api_error)?;
        let path = crate::twiglane::url_path(&root).map_err(crate::twiglane::api_error)?;
        let reviews = &app.state::<AppState>().reviews;
        let session_id = reviews.session_id_for_directory(&path);
        let previous = reviews.latest_for_session(&session_id);
        let baseline = crate::twiglane::baseline(&session_id, &root, previous.as_ref());
        let state = crate::twiglane::new_review(&session_id, &path, baseline);
        let url = crate::twiglane::source_review_url(&state).map_err(crate::twiglane::api_error)?;
        reviews
            .publish(state, || {
                tauri_plugin_opener::open_url(&url, None::<&str>).map_err(|_| ())
            })
            .map_err(crate::twiglane::api_error)
    })
    .await
}

/// The latest review of one session, so the workbench can render after a restart
/// of the webview or a menu reopen without inventing state.
#[tauri::command]
pub async fn twiglane_review_state(
    app: AppHandle,
    session_id: String,
) -> Result<Option<crate::twiglane::ReviewState>, ApiError> {
    blocking(move || {
        let state = app.state::<AppState>();
        if let Some(session) = find_live_remote_session(&session_id) {
            let db = state.database(&app)?;
            let origin = live_remote_origin(&db, &session)?;
            let saved = crate::twiglane::remote_review::source_for_origin(&db, &origin).map_err(native_error)?;
            return Ok(saved.map(|mut review| {
                review.session_id = session_id.clone();
                if let Some(checked) = review.remote_check.as_mut() { checked.session_id = session_id; }
                review
            }));
        }
        if let Some(review) = state.reviews.latest_for_session(&session_id) {
            return Ok(Some(review));
        }
        let db = state.database(&app)?;
        crate::twiglane::remote_review::source_for_session(&db, &session_id).map_err(native_error)
    }).await
}

/// Apply one inbound cliora://review link. Invalid, unknown and superseded links
/// are ignored without touching any session or repository.
#[tauri::command]
pub async fn twiglane_review_link(
    app: AppHandle,
    url: String,
) -> Result<crate::twiglane::LinkOutcome, ApiError> {
    blocking(move || {
        let event = match crate::twiglane::parse_event_url(&url) {
            Ok(value) => value, Err(code) => return Ok(crate::twiglane::LinkOutcome::ignored(code)),
        };
        let state = app.state::<AppState>();
        if matches!(&event, crate::twiglane::LinkEvent::Remote { .. }) {
            use crate::twiglane::remote_review;
            let db = state.database(&app)?;
            let (mut outcome, pending) = remote_review::apply_event(&db, event).map_err(native_error)?;
            if let Some(source) = pending {
                let binding = source.remote_binding.as_ref().ok_or_else(|| crate::twiglane::api_error("target_changed"))?;
                let checked = bound_remote_origin(&db, binding)
                    .and_then(|origin| read_remote_review(&db, &origin, &source.session_id, Some(binding)))
                    .map(|(_, status)| status)
                    .unwrap_or_else(|error| crate::twiglane::CodeStatus::unknown(
                        &source.session_id, Some(source.worktree_path.clone()), error.code,
                    ));
                if !remote_review::verify_return(&db, &source, checked).map_err(native_error)? {
                    return Ok(crate::twiglane::LinkOutcome::ignored("late_result"));
                }
                // A reattached pane receives a fresh local ID. Protocol IDs
                // stay as originally registered in the durable source.
                let mut attached = crate::session_host::list().into_iter().filter(|session| {
                    session.remote_session_id.as_deref() == Some(binding.remote_session.as_str())
                        && session.project_id.as_deref().and_then(|id| id.strip_prefix("remote:")) == Some(binding.project_id.as_str())
                        && session.tool_id == binding.tool_id && session.directory == binding.directory
                }).map(|session| session.id).chain(
                    crate::acp::remote_review_sessions().into_iter().filter(|session| {
                        session.remote_session_id == binding.remote_session
                            && session.project_id.as_deref().and_then(|id| id.strip_prefix("remote:")) == Some(binding.project_id.as_str())
                            && session.tool_id == binding.tool_id && session.directory == binding.directory
                    }).map(|session| session.id)
                );
                if let Some(session_id) = attached.next() {
                    if attached.next().is_none() { outcome.session_id = Some(session_id); }
                }
            }
            return Ok(outcome);
        }
        let outcome = state.reviews.apply(event);
        if outcome.kind == "returned" {
            if let Some(session_id) = outcome.session_id.as_deref() {
                state.reviews.recheck_return(session_id);
            }
        }
        Ok(outcome)
    }).await
}

/// 接收一批 feedback-v1 审阅意见：校验 URL、文件 schema、digest、当前来源与 canonical
/// worktree，把有界意见读入内存供预览并删除一次性文件。它不启动 CLI、不写 PTY、不写 Git。
#[tauri::command]
pub async fn twiglane_feedback_link(
    app: AppHandle,
    url: String,
) -> Result<crate::twiglane::feedback::FeedbackPreview, ApiError> {
    blocking(move || {
        let link = crate::twiglane::feedback::parse_feedback_url(&url).map_err(crate::twiglane::feedback::api_error)?;
        let state = app.state::<AppState>();
        // 同一 feedbackId 只暂存一次：在读取文件之前就拒绝重复投递。
        if state.feedback.is_known(&link.feedback_id) {
            return Err(crate::twiglane::feedback::api_error("feedback_duplicate"));
        }
        let source = state.reviews.feedback_source(&link.review_id, &link.session_id);
        let file = crate::twiglane::feedback::receive_file(&link).map_err(crate::twiglane::feedback::api_error)?;
        crate::twiglane::feedback::check_source(&file, source.as_ref()).map_err(crate::twiglane::feedback::api_error)?;
        let preview = state.feedback.stage(file).map_err(crate::twiglane::feedback::api_error)?;
        // 一次性消费：删除失败就不保留暂存，避免同一文件被读第二次。
        if let Err(code) = crate::twiglane::feedback::consume_file(&link.feedback_id) {
            state.feedback.dismiss(&link.feedback_id);
            return Err(crate::twiglane::feedback::api_error(code));
        }
        Ok(preview)
    })
    .await
}

/// 用户确认后把一批意见写入终端一次。以 feedbackId 为一次性键：先在 store 锁内把 prepared
/// 原子切成 sending，再复核来源与目标会话，最后写一次 PTY。成功记为 written；写入失败或结果
/// 未知记为 uncertain 并且此后拒绝再次发送。成功只表示已写入终端，不代表 Agent 已接受。
#[tauri::command]
pub async fn twiglane_feedback_send(
    app: AppHandle,
    feedback_id: String,
    session_id: Option<String>,
) -> Result<crate::twiglane::feedback::FeedbackSendOutcome, ApiError> {
    use crate::twiglane::feedback::{self, SendCandidate};
    blocking(move || {
        let state = app.state::<AppState>();
        // 检查与占用是同一个临界区：并发或重复点击只有一个能走到写入。
        let file = state.feedback.begin_send(&feedback_id).map_err(feedback::api_error)?;
        // 写入之前的所有复核：失败时没有碰过 PTY，退回 prepared 让用户恢复后重试。
        let preflight = || -> Result<String, &'static str> {
            // 来源、结果版本与 canonical worktree 必须仍是接收时的那一份。
            let source = state.reviews.feedback_source(&file.review_id, &file.session_id);
            feedback::check_source(&file, source.as_ref())?;
            // 恢复会换掉会话 id，所以目标按"界面指定的会话 → 原会话 → 同一工作树里唯一的运行
            // 本地会话"解析；已结束的会话绝不自动恢复，远程会话不在本机 PTY 里。
            let candidates: Vec<SendCandidate> = crate::session_host::list()
                .into_iter()
                .filter(|session| session.running)
                .filter_map(|session| {
                    let directory = crate::session_host::local_directory(&session.id).ok().flatten();
                    directory.map(|directory| SendCandidate { id: session.id, directory: Some(directory) })
                })
                .collect();
            feedback::choose_target(&file, session_id.as_deref(), &candidates)
        };
        let target = match preflight() {
            Ok(target) => target,
            Err(code) => {
                state.feedback.abort_send(&feedback_id);
                return Err(feedback::api_error(code));
            }
        };
        let mut payload = feedback::prompt_text(&file).into_bytes();
        payload.push(b'\r');
        // 只有这里的失败是"可能已经写进去"的：标记 uncertain，绝不自动重试。
        if crate::session_host::write_bytes(&target, &payload).is_err() {
            state.feedback.finish_send(&feedback_id, false);
            return Err(feedback::api_error("feedback_write_failed"));
        }
        // PTY 写入已经发生：即使条目刚被并发取消清掉，也不能反过来说"没有这批暂存"。
        let state_text = state.feedback.finish_send(&feedback_id, true)
            .unwrap_or(feedback::STATE_WRITTEN).to_owned();
        Ok(feedback::FeedbackSendOutcome { feedback_id, session_id: target, state: state_text })
    })
    .await
}

/// 取消只清理这次运行期的暂存；不写 PTY、不写 Git，标识仍不可被再次暂存。
#[tauri::command]
pub async fn twiglane_feedback_dismiss(
    app: AppHandle,
    feedback_id: String,
) -> Result<bool, ApiError> {
    blocking(move || Ok(app.state::<AppState>().feedback.dismiss(&feedback_id))).await
}

#[tauri::command]
pub async fn worktree_prepare(app: AppHandle, directory: String) -> Result<Option<String>, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::git_worktree::read_prepare_command(db, Path::new(&directory)).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn save_worktree_prepare(app: AppHandle, directory: String, command: String) -> Result<crate::git_worktree::PrepareCommand, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::git_worktree::write_prepare_command(db, Path::new(&directory), &command).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn worktree_copy_files(app: AppHandle, directory: String) -> Result<Vec<String>, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::git_worktree::read_copy_files(db, Path::new(&directory)).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn save_worktree_copy_files(
    app: AppHandle,
    directory: String,
    paths: Vec<String>,
) -> Result<crate::git_worktree::WorktreeCopyFiles, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::git_worktree::write_copy_files(db, Path::new(&directory), &paths).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn worktree_default_base(app: AppHandle, directory: String) -> Result<Option<String>, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::git_worktree::read_default_base(db, Path::new(&directory)).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn save_worktree_default_base(app: AppHandle, directory: String, reference: String) -> Result<crate::git_worktree::DefaultBase, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::git_worktree::write_default_base(db, Path::new(&directory), &reference).map_err(native_error)
        })
    })
    .await
}

/// What a new worktree would start from, resolved read-only and shown before
/// anything is created.
#[tauri::command]
pub async fn worktree_base_preview(
    app: AppHandle,
    directory: String,
    base: Option<crate::git_worktree::WorktreeBase>,
    task_text: Option<String>,
) -> Result<crate::git_worktree::WorktreeBasePreview, ApiError> {
    blocking(move || {
        let configured = app.state::<AppState>().with_database(&app, |db| {
            crate::git_worktree::read_default_base(db, Path::new(&directory)).map_err(native_error)
        })?;
        crate::git_worktree::base_preview_for(
            Path::new(&directory),
            base.as_ref(),
            task_text.as_deref(),
            configured.as_deref(),
        )
        .map_err(native_error)
    })
    .await
}

/// Refresh only the selected remote base. A failure leaves the cached base and
/// the main checkout exactly as they were, so the user can retry or use the cache.
#[tauri::command]
pub async fn worktree_base_update(
    app: AppHandle,
    directory: String,
    base: Option<crate::git_worktree::WorktreeBase>,
) -> Result<crate::git_worktree::WorktreeBasePreview, ApiError> {
    blocking(move || {
        let configured = app.state::<AppState>().with_database(&app, |db| {
            crate::git_worktree::read_default_base(db, Path::new(&directory)).map_err(native_error)
        })?;
        crate::git_worktree::base_update(Path::new(&directory), base.as_ref(), configured.as_deref()).map_err(native_error)
    })
    .await
}

/// Ledger environment plus real Git status for one worktree the menu shows.
#[tauri::command]
pub async fn worktree_status(app: AppHandle, directory: String) -> Result<crate::git_status::WorktreeMenuStatus, ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| crate::git_status::menu_status(db, Path::new(&directory)).map_err(native_error))
    })
    .await
}

#[tauri::command]
pub async fn list_worktree_ledger(app: AppHandle) -> Result<Vec<crate::git_worktree::WorktreeRecord>, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::git_worktree::recorded_worktrees(db).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn inspect_worktree_cleanup(
    app: AppHandle,
    path: String,
    exclude_session_id: Option<String>,
) -> Result<crate::git_worktree::WorktreeCleanupInspection, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::git_worktree::inspect_worktree_cleanup(db, Path::new(&path), exclude_session_id.as_deref())
                .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn cleanup_worktree(
    app: AppHandle,
    path: String,
    confirm: bool,
    expected: Option<crate::git_worktree::CleanupTarget>,
) -> Result<crate::git_worktree::CleanupReport, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::git_worktree::cleanup_worktree(db, Path::new(&path), confirm, expected.as_ref()).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn git_delivery_status(directory: String) -> Result<crate::git_delivery::GitDeliveryStatus, ApiError> {
    blocking(move || Ok(crate::git_delivery::inspect_status(Path::new(&directory)))).await
}

#[tauri::command]
pub async fn git_delivery_draft_commit(directory: String) -> Result<crate::git_delivery::GitCommitDraft, ApiError> {
    blocking(move || crate::git_delivery::draft_commit_message(Path::new(&directory)).map_err(native_error)).await
}

#[tauri::command]
pub async fn git_delivery_stage(
    directory: String,
    expected_revision: Option<String>,
    paths: Option<Vec<String>>,
) -> Result<crate::git_delivery::GitDeliveryStatus, ApiError> {
    blocking(move || crate::git_delivery::stage_files(Path::new(&directory), paths.as_deref(), expected_revision.as_deref()).map_err(native_error)).await
}

#[tauri::command]
pub async fn git_delivery_unstage(
    directory: String,
    paths: Option<Vec<String>>,
) -> Result<crate::git_delivery::GitDeliveryStatus, ApiError> {
    blocking(move || crate::git_delivery::unstage_files(Path::new(&directory), paths.as_deref()).map_err(native_error)).await
}

#[tauri::command]
pub async fn git_delivery_stage_hunk(
    directory: String,
    path: String,
    base_ref: String,
    expected_hash: String,
    hunk: crate::acp::AcpHunkRange,
) -> Result<crate::git_delivery::GitHunkActionResult, ApiError> {
    blocking(move || {
        crate::git_delivery::stage_hunk(Path::new(&directory), &path, &base_ref, &expected_hash, hunk)
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn git_delivery_unstage_hunk(
    directory: String,
    path: String,
    base_ref: String,
    expected_hash: String,
    hunk: crate::acp::AcpHunkRange,
) -> Result<crate::git_delivery::GitHunkActionResult, ApiError> {
    blocking(move || {
        crate::git_delivery::unstage_hunk(Path::new(&directory), &path, &base_ref, &expected_hash, hunk)
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn git_delivery_commit(
    directory: String,
    request: crate::git_delivery::GitCommitRequest,
) -> Result<crate::git_delivery::GitCommitResult, ApiError> {
    blocking(move || crate::git_delivery::commit(Path::new(&directory), &request).map_err(native_error)).await
}

#[tauri::command]
pub async fn git_delivery_merge_worktree(
    directory: String,
    request: crate::git_delivery::GitMergeWorktreeRequest,
) -> Result<crate::git_delivery::GitMergeWorktreeResult, ApiError> {
    blocking(move || crate::git_delivery::merge_worktree(Path::new(&directory), &request).map_err(native_error)).await
}

#[tauri::command]
pub async fn git_delivery_push(
    directory: String,
    request: crate::git_delivery::GitPushRequest,
) -> Result<crate::git_delivery::GitPushResult, ApiError> {
    blocking(move || crate::git_delivery::push(Path::new(&directory), &request).map_err(native_error)).await
}

#[tauri::command]
pub async fn git_delivery_create_pr(
    directory: String,
    request: crate::git_delivery::GitCreatePrRequest,
) -> Result<crate::git_delivery::GitCreatePrResult, ApiError> {
    blocking(move || crate::git_delivery::create_pr(Path::new(&directory), &request).map_err(native_error)).await
}

#[tauri::command]
pub async fn workspace_list_tree(
    directory: String,
    relative_path: Option<String>,
    show_hidden: Option<bool>,
    query: Option<String>,
    limit: Option<usize>,
) -> Result<crate::workspace_files::WorkspaceTreeListing, ApiError> {
    blocking(move || {
        crate::workspace_files::list_tree(
            Path::new(&directory),
            relative_path.as_deref(),
            show_hidden.unwrap_or(false),
            query.as_deref(),
            limit,
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn workspace_read_file(
    directory: String,
    relative_path: String,
    start_line: Option<u32>,
    max_lines: Option<u32>,
    max_bytes: Option<u64>,
) -> Result<crate::workspace_files::WorkspaceFileContent, ApiError> {
    blocking(move || {
        crate::workspace_files::read_file(
            Path::new(&directory),
            &relative_path,
            start_line,
            max_lines,
            max_bytes,
        )
        .map_err(native_error)
    })
    .await
}

/// Update the visible local working directory from shell integration (OSC 7 /
/// OSC 1337). The session host validates and canonicalizes the path.
#[tauri::command]
pub async fn set_workbench_directory(session_id: String, directory: String) -> Result<String, ApiError> {
    blocking(move || crate::session_host::set_directory(&session_id, &directory).map_err(native_error)).await
}

#[tauri::command]
pub async fn write_workbench_session(
    session_id: String,
    data_base64: String,
) -> Result<(), ApiError> {
    blocking(move || crate::session_host::write(&session_id, &data_base64).map_err(native_error))
        .await
}

#[tauri::command]
pub async fn resize_workbench_session(
    session_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), ApiError> {
    blocking(move || crate::session_host::resize(&session_id, cols, rows).map_err(native_error))
        .await
}

#[tauri::command]
pub async fn close_workbench_session(window: tauri::WebviewWindow, operation: Option<crate::remote::operations::Request>, app: AppHandle, session_id: String) -> Result<(), ApiError> {
    remote_blocking(window, operation, crate::remote::operations::Kind::Write, move || {
        let database = app.state::<AppState>().database(&app)?;
        let remote_id = crate::session_host::remote_session_id(&session_id);
        let remote_project_id = crate::session_host::list().into_iter().find(|item| item.id == session_id)
            .and_then(|item| item.project_id).and_then(|id| id.strip_prefix("remote:").map(str::to_owned));
        let remote_target_id = remote_project_id.as_deref().and_then(|project_id| {
            crate::launch::resolve_remote_project_ref(&database, project_id, false)
                .ok()
                .map(|resolved| resolved.target.id)
        });
        if let Some(target_id) = remote_target_id.as_deref() {
            let target = enabled_target(&database, target_id)?;
            if let Some(context) = crate::remote::operations::current() {
                context.bind(&target).map_err(|error| native_error(error.to_string()))?;
            }
        }
        if remote_target_id.is_none() {
            let _ = crate::session_host::close_for_owner(&session_id);
        }
        crate::session_host::close_with_cleanup(&session_id, || {
            if let (Some(remote_id), Some(target_id)) = (remote_id, remote_target_id) {
                // Trigger point one: the end was confirmed absent. Recover the
                // session's uploads before its identity is forgotten; a failed
                // recovery keeps the rows pending (the background re-check on
                // the next successful operation of this target picks them up)
                // and never blocks the close result.
                if let Err(error) = recover_session_uploads(&database, &target_id, &remote_id) {
                    eprintln!("CLIORA_UPLOAD_RECOVERY_PENDING target={target_id} session={remote_id}: {error}");
                }
                crate::launch::forget_remote_session(&database, &target_id, &remote_id)?;
            }
            crate::workbench_restore::forget(&database, &session_id)
        }).map_err(native_error)?;
        Ok(())
    }).await
}

/// One inlined upload payload (for example a pasted image re-encoded as PNG).
/// The backend stages it as a local temporary file and then runs it through
/// the same SFTP channel as dropped local paths.
#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InlineUploadFile {
    pub name: String,
    pub bytes_base64: String,
}

/// Removes the local staging directory of inlined upload files when the
/// request ends, regardless of its outcome; no inline payload persists here.
struct StagedInlineUploads {
    directory: tempfile::TempDir,
    paths: Vec<String>,
}

fn stage_inline_uploads(database_root: &Path, inline_files: &[InlineUploadFile]) -> Result<StagedInlineUploads, ApiError> {
    let directory = tempfile::Builder::new().prefix("cliora-upload-").tempdir_in(database_root)
        .map_err(|_| native_error("无法创建上传临时目录".into()))?;
    let mut paths = Vec::with_capacity(inline_files.len());
    for (index, file) in inline_files.iter().enumerate() {
        if file.name.is_empty()
            || matches!(file.name.as_str(), "." | "..")
            || file.name.len() > 255
            || file.name.contains(['/', '\\', '\0', ':'])
            || file.name.chars().any(|ch| ch.is_control())
        {
            return Err(native_error(format!("内联上传文件名无效：{}", file.name)));
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&file.bytes_base64)
            .map_err(|_| {
                native_error(format!("内联上传文件字节编码无效：{}", file.name))
            })?;
        // Different source directories may contain the same basename. Keep
        // both payloads; the remote claim step resolves final name collisions.
        let parent = directory.path().join(index.to_string());
        std::fs::create_dir(&parent).map_err(|_| native_error("无法创建上传临时目录".into()))?;
        let path = parent.join(&file.name);
        if std::fs::write(&path, bytes).is_err() {
            return Err(native_error("无法写入上传临时文件".into()));
        }
        paths.push(path.to_string_lossy().into_owned());
    }
    Ok(StagedInlineUploads { directory, paths })
}

/// Local clipboard files use the same byte transport as remote uploads. Retain
/// the temporary files for the lifetime of the session, so the CLI can read them
/// after the paste (including when the user submits the prompt later).
#[tauri::command]
pub async fn stage_session_paste_files(session_id: String, inline_files: Vec<InlineUploadFile>) -> Result<Vec<String>, ApiError> {
    tauri::async_runtime::spawn_blocking(move || {
        if inline_files.is_empty() || inline_files.len() > crate::remote::upload_records::RECORD_LIMIT {
            return Err(native_error("粘贴文件数量无效".into()));
        }
        let staged = stage_inline_uploads(&std::env::temp_dir(), &inline_files)?;
        let paths = staged.paths;
        crate::session_host::retain_paste_files(&session_id, staged.directory).map_err(native_error)?;
        Ok(paths)
    }).await.map_err(|error| native_error(error.to_string()))?
}

/// Shared body of the upload command: resolve the remote project, target and
/// session, run the SFTP upload, and persist one record row per landed remote
/// name — claimed final names on success, and failed-attempt leftovers so the
/// session-end recovery also covers them.
pub(crate) fn upload_session_files_core(
    database: &Database,
    remote_session_id: &str,
    project_id: &str,
    local_paths: &[String],
    inline_files: &[InlineUploadFile],
) -> Result<Vec<String>, ApiError> {
    let Some(project_key) = project_id.strip_prefix("remote:") else {
        return Err(native_error("仅远程项目的会话支持上传文件".into()));
    };
    if local_paths.is_empty() && inline_files.is_empty() {
        return Err(native_error("请至少选择一个要上传的文件".into()));
    }
    if !local_paths.is_empty() && !inline_files.is_empty() {
        return Err(native_error("一次上传只能使用本地路径或内联文件之一".into()));
    }
    // Align the command layer with the storage limit of upload records before
    // anything is transferred: a request that cannot be recorded in full would
    // otherwise land files no recovery ever learns about.
    if local_paths.len() + inline_files.len() > crate::remote::upload_records::RECORD_LIMIT {
        return Err(native_error(format!(
            "单次上传文件数超过上限（{}），请分批上传",
            crate::remote::upload_records::RECORD_LIMIT
        )));
    }
    let resolved = crate::launch::resolve_remote_project_ref(database, project_key, false)
        .map_err(native_error)?;
    let upload_dir = resolved
        .saved_project
        .as_ref()
        .map(|p| p.path.clone())
        .or_else(|| {
            crate::launch::list_remote_sessions(database)
                .ok()?
                .into_iter()
                .find(|entry| {
                    entry.target_id == resolved.target.id
                        && entry.remote_session_id == remote_session_id
                        && !entry.directory.trim().is_empty()
                })
                .map(|entry| entry.directory)
        })
        .ok_or_else(|| native_error("远程路径无效".into()))?;
    let staged = if inline_files.is_empty() { None } else { Some(stage_inline_uploads(&std::env::temp_dir(), inline_files)?) };
    let target = enabled_target(database, &resolved.target.id)?;
    bind_remote_target(&target)?;
    let mut local_paths: Vec<String> = local_paths.to_vec();
    if let Some(staged) = &staged { local_paths.extend(staged.paths.clone()); }
    let result = crate::remote::uploads::upload_files_tracked(&target, &upload_dir, &local_paths);
    drop(staged);
    match result {
        Ok(claimed) => {
            crate::remote::upload_records::record(database, &target.id, remote_session_id, &claimed)
                .map_err(native_error)?;
            Ok(claimed.into_iter().map(|file| file.remote_path).collect())
        }
        Err(failure) => {
            // The failure residue belongs to the same session; recording it is
            // what lets the session-end recovery remove it. Keep the structured
            // upload error primary and only flag a recording problem, whatever
            // error variant it arrives as — never drop it silently.
            let error = match crate::remote::upload_records::record(
                database,
                &target.id,
                remote_session_id,
                &failure.landed,
            ) {
                Ok(()) => failure.error,
                Err(record_error) => match failure.error {
                    crate::remote::RemoteError::Operation(mut structured) => {
                        structured.message.push_str(&format!("；此外登记失败残留时出错：{record_error}"));
                        crate::remote::RemoteError::Operation(structured)
                    }
                    other => crate::remote::RemoteError::Storage(format!(
                        "{other}；此外登记失败残留时出错：{record_error}"
                    )),
                },
            };
            Err(native_error(error.to_string()))
        }
    }
}

/// Upload local files (dropped paths or inlined bytes) into the remote
/// project's `.cliora/uploads/` directory and return the claimed absolute
/// remote paths in input order. The session's persistent remote identity is
/// resolved from the active session host entry, exactly like session close, so
/// records survive restarts and scope recovery to that remote session.
#[tauri::command]
pub async fn upload_session_files(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    session_id: String,
    project_id: String,
    target_id: Option<String>,
    local_paths: Option<Vec<String>>,
    inline_files: Option<Vec<InlineUploadFile>>,
) -> Result<Vec<String>, ApiError> {
    let app = window.app_handle().clone();
    let _ = target_id; // request identity only; the target is resolved from the project
    remote_blocking(window, operation, crate::remote::operations::Kind::Write, move || {
        let database = app.state::<AppState>().database(&app)?;
        crate::session_host::with_remote_upload(&session_id, &project_id, |remote_session_id| {
            upload_session_files_core(
                &database,
                remote_session_id,
                &project_id,
                &local_paths.unwrap_or_default(),
                &inline_files.unwrap_or_default(),
            )
        }).map_err(native_error)?
    })
    .await
}

/// Outcome of one background liveness probe of a recorded remote session.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RemoteSessionPresence {
    /// The mux session still exists: its files stay until the session is ended.
    Present,
    /// The exact-identity probe confirmed the session is gone: recover.
    Absent,
    /// Probe failure or ambiguous output: keep the rows for a later retry.
    Unknown,
}

fn probe_session_presence(target: &crate::remote::RemoteTarget, id: &str) -> RemoteSessionPresence {
    let context = crate::remote::operations::Context::background(
        crate::remote::operations::Kind::Read,
        std::time::Duration::from_secs(40),
    );
    let result = crate::remote::operations::scoped(context, || {
        crate::remote::session_presence(target, &[id.to_owned()])
    });
    match result
        .as_ref()
        .ok()
        .and_then(|states| states.get(id))
        .map(String::as_str)
    {
        Some("absent") => RemoteSessionPresence::Absent,
        Some("present") => RemoteSessionPresence::Present,
        _ => RemoteSessionPresence::Unknown,
    }
}

/// Recover one session's recorded uploads: delete exactly the recorded remote
/// paths and drop the now-empty uploads directory. Rows are removed only after
/// the remote deletion succeeded, so a failed recovery stays pending for the
/// background re-check after the next successful operation on that target.
pub(crate) fn recover_session_uploads(
    database: &Database,
    target_id: &str,
    remote_session_id: &str,
) -> Result<(), String> {
    let records =
        crate::remote::upload_records::list_for_session(database, target_id, remote_session_id)?;
    if records.is_empty() {
        return Ok(());
    }
    let paths: Vec<String> = records.iter().map(|record| record.remote_path.clone()).collect();
    let target = enabled_target(database, target_id).map_err(|error| error.message)?;
    crate::remote::uploads::recycle_session_files(&target, &paths).map_err(|error| error.to_string())?;
    crate::remote::upload_records::delete_for_session(database, target_id, remote_session_id)?;
    Ok(())
}

/// Resolve a `remote:<project>` (or `remote:<target>:dir`) id to its enabled target.
fn project_target(database: &Database, project_id: &str) -> Result<crate::remote::RemoteTarget, String> {
    let key = project_id
        .strip_prefix("remote:")
        .ok_or_else(|| "仅远程项目的会话支持上传回收".to_owned())?;
    let resolved = crate::launch::resolve_remote_project_ref(database, key, false)?;
    enabled_target(database, &resolved.target.id).map_err(|error| error.message)
}

/// Trigger point two: an explicit absence signal of the reattach command was
/// consumed for this session. The recovery runs off-thread; the session state
/// change to remote_ended is never blocked by the recovery round-trip.
pub(crate) fn recover_ended_session_uploads(
    app: &AppHandle,
    session_id: &str,
    project_id: &str,
    remote_session_id: &str,
) {
    let app = app.clone();
    let session_id = session_id.to_owned();
    let project_id = project_id.to_owned();
    let remote_session_id = remote_session_id.to_owned();
    let log_project_id = project_id.clone();
    let log_session_id = remote_session_id.clone();
    let report_project_id = project_id.clone();
    let report_session_id = remote_session_id.clone();
    let log = move |context: &str, error: String| {
        eprintln!("CLIORA_UPLOAD_RECOVERY_PENDING project={log_project_id} session={log_session_id} {context}: {error}");
    };
    let spawned = std::thread::Builder::new()
        .name("cliora-upload-recovery".into())
        .spawn(move || {
            let database = match app.state::<AppState>().database(&app) {
                Ok(database) => database,
                Err(_) => return,
            };
            let target = match project_target(&database, &project_id) {
                Ok(target) => target,
                Err(error) => {
                    log("project", error);
                    return;
                }
            };
            if let Err(error) = crate::session_host::with_upload_cleanup(&session_id, || {
                recover_session_uploads(&database, &target.id, &remote_session_id)
            }) {
                log("recovery", error);
            }
        });
    if spawned.is_err() {
        eprintln!(
            "CLIORA_UPLOAD_RECOVERY_PENDING project={report_project_id} session={report_session_id}: 无法启动回收线程"
        );
    }
}

/// One background sweep per target at most once a minute, so a burst of
/// successful operations cannot turn into a probe storm.
const UPLOAD_SWEEP_COOLDOWN: std::time::Duration = std::time::Duration::from_secs(60);

fn upload_sweep_schedule() -> &'static Mutex<std::collections::BTreeMap<String, std::time::Instant>> {
    static SCHEDULE: std::sync::OnceLock<Mutex<std::collections::BTreeMap<String, std::time::Instant>>> =
        std::sync::OnceLock::new();
    SCHEDULE.get_or_init(|| Mutex::new(std::collections::BTreeMap::new()))
}

/// Trigger point three: after any successful remote operation on a target,
/// re-check its pending upload records in the background. Sessions whose
/// remote mux session is confirmed absent get their files recovered; present
/// or uncertain sessions keep their rows. Never blocks the caller.
pub(crate) fn schedule_pending_upload_sweep(app: &AppHandle, target_id: &str) {
    let now = std::time::Instant::now();
    let due = {
        let mut schedule = upload_sweep_schedule()
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        match schedule.get(target_id) {
            Some(at) if now.duration_since(*at) < UPLOAD_SWEEP_COOLDOWN => false,
            _ => {
                schedule.insert(target_id.to_owned(), now);
                true
            }
        }
    };
    if !due {
        return;
    }
    let app = app.clone();
    let target_id = target_id.to_owned();
    let abort_target_id = target_id.clone();
    let schedule_target_id = target_id.clone();
    let spawned = std::thread::Builder::new()
        .name("cliora-upload-sweep".into())
        .spawn(move || {
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                sweep_pending_uploads(&app, &target_id)
            }));
            if let Err(error) = result {
                eprintln!("CLIORA_UPLOAD_SWEEP_ABORTED target={abort_target_id}: {error:?}");
            }
        });
    if spawned.is_err() {
        upload_sweep_schedule()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(&schedule_target_id);
    }
}

/// The bounded core of one sweep, separated from scheduling so tests can drive
/// it with an injected presence decision.
pub(crate) fn sweep_pending_upload_records(
    database: &Database,
    target: &crate::remote::RemoteTarget,
    presence: impl Fn(&crate::remote::RemoteTarget, &str) -> RemoteSessionPresence,
) {
    let records = match crate::remote::upload_records::list_for_target(database, &target.id) {
        Ok(records) => records,
        Err(_) => return,
    };
    if records.is_empty() {
        return;
    }
    let mut sessions: Vec<String> = records.iter().map(|record| record.remote_session_id.clone()).collect();
    sessions.sort();
    sessions.dedup();
    for session in sessions {
        // Only an exact-identity confirmation of absence recovers anything;
        // present sessions and probe failures keep their rows for a retry.
        if presence(target, &session) == RemoteSessionPresence::Absent {
            if let Err(error) = crate::session_host::with_remote_upload_cleanup(&session, || {
                recover_session_uploads(database, &target.id, &session)
            }) {
                eprintln!("CLIORA_UPLOAD_RECOVERY_PENDING target={} session={session}: {error}", target.id);
            }
        }
    }
}

fn sweep_pending_uploads(app: &AppHandle, target_id: &str) {
    let database = match app.state::<AppState>().database(app) {
        Ok(database) => database,
        Err(_) => return,
    };
    let target = match enabled_target(&database, target_id) {
        Ok(target) => target,
        Err(_) => return,
    };
    sweep_pending_upload_records(&database, &target, probe_session_presence);
}

#[tauri::command]
pub async fn reattach_workbench_session(session_id: String, cols: Option<u16>, rows: Option<u16>) -> Result<(), ApiError> {
    blocking(move || {
        let size = match (cols, rows) {
            (Some(cols), Some(rows)) => Some((cols, rows)),
            (None, None) => None,
            _ => return Err(native_error("重新附着需要完整的终端尺寸".into())),
        };
        crate::session_host::reattach(&session_id, size).map_err(native_error)
    }).await
}

#[tauri::command]
pub async fn get_tray_status(app: AppHandle) -> Result<crate::tray::TrayStatus, ApiError> {
    blocking(move || Ok(app.state::<crate::tray::TrayState>().status())).await
}

#[tauri::command]
pub fn quit_app(app: AppHandle) {
    crate::session_host::shutdown();
    app.exit(0);
}

/// Packs signed screen coordinates into a Win32 `LPARAM` (`MAKELPARAM(x, y)`).
/// Preserves signed 16-bit low/high words for negative multi-monitor coordinates.
#[cfg(windows)]
fn pack_win32_lparam(x: i32, y: i32) -> isize {
    let low = u32::from(x as i16 as u16);
    let high = u32::from(y as i16 as u16);
    (low | (high << 16)) as isize
}

/// Starts a native window drag without triggering `tao 0.38.0`'s Windows
/// `window_state.dragging` sticky-flag bug (ADR-11).
#[tauri::command]
pub fn window_start_dragging(window: tauri::WebviewWindow) -> Result<(), ApiError> {
    #[cfg(windows)]
    {
        let target = window.clone();
        window
            .run_on_main_thread(move || {
                use windows_sys::Win32::Foundation::POINT;
                use windows_sys::Win32::UI::Input::KeyboardAndMouse::ReleaseCapture;
                use windows_sys::Win32::UI::WindowsAndMessaging::{
                    GetCursorPos, PostMessageW, HTCAPTION, WM_NCLBUTTONDOWN,
                };
                let Ok(hwnd) = target.hwnd() else {
                    return;
                };
                unsafe {
                    let mut point = POINT { x: 0, y: 0 };
                    let lparam = if GetCursorPos(&mut point) != 0 {
                        pack_win32_lparam(point.x, point.y)
                    } else {
                        0
                    };
                    let _ = ReleaseCapture();
                    let _ = PostMessageW(
                        hwnd.0,
                        WM_NCLBUTTONDOWN,
                        HTCAPTION as usize,
                        lparam,
                    );
                }
            })
            .map_err(|error| native_error(error.to_string()))
    }
    #[cfg(not(windows))]
    {
        window
            .start_dragging()
            .map_err(|error| native_error(error.to_string()))
    }
}

pub(crate) struct LaunchFailure {
    pub error: ApiError,
    pub stage: launch::LaunchStage,
    pub project_path: Option<String>,
    pub profile_id: Option<String>,
}

impl LaunchFailure {
    fn new(stage: launch::LaunchStage, error: ApiError) -> Box<Self> {
        Box::new(Self {
            error,
            stage,
            project_path: None,
            profile_id: None,
        })
    }
}

pub(crate) fn launch_now(
    app: &AppHandle,
    request: impl Into<launch::LaunchEnvelope>,
) -> Result<launch::LaunchResult, ApiError> {
    launch_with_policy(app, request.into(), launch::TerminalPolicy::Preference)
}

pub(crate) fn launch_with_policy(
    app: &AppHandle,
    envelope: launch::LaunchEnvelope,
    policy: launch::TerminalPolicy,
) -> Result<launch::LaunchResult, ApiError> {
    launch_with_stage_and_policy(app, envelope, policy).map_err(|failure| {
        let mut error = failure.error;
        error.launch_stage = Some(failure.stage);
        error
    })
}

pub(crate) fn launch_now_with_stage(
    app: &AppHandle,
    envelope: impl Into<launch::LaunchEnvelope>,
) -> Result<launch::LaunchResult, Box<LaunchFailure>> {
    launch_with_stage_and_policy(app, envelope.into(), launch::TerminalPolicy::Preference)
}

fn launch_with_stage_and_policy(
    app: &AppHandle,
    envelope: launch::LaunchEnvelope,
    policy: launch::TerminalPolicy,
) -> Result<launch::LaunchResult, Box<LaunchFailure>> {
    launch_with_stage_and_policy_and_team(app, envelope, policy, None).map(|(result, _)| result)
}

fn launch_with_stage_and_policy_and_team(
    app: &AppHandle,
    envelope: launch::LaunchEnvelope,
    policy: launch::TerminalPolicy,
    team_context: Option<&crate::team::MemberLaunchContext>,
) -> Result<(launch::LaunchResult, String), Box<LaunchFailure>> {
    launch_with_stage_and_policy_and_team_and_context(app, envelope, policy, team_context, None)
}

fn launch_with_stage_and_policy_and_team_and_context(
    app: &AppHandle,
    envelope: launch::LaunchEnvelope,
    policy: launch::TerminalPolicy,
    team_context: Option<&crate::team::MemberLaunchContext>,
    resume_context: Option<Option<(String, crate::accounts::NativeContext)>>,
) -> Result<(launch::LaunchResult, String), Box<LaunchFailure>> {
    let reporter = WorktreeLaunchReporter::new(app, &envelope);
    reporter.stage(crate::git_worktree::STAGE_CREATING, None, None, None, None);
    match launch_now_reported(app, envelope, &reporter, policy, team_context, resume_context) {
        Ok((result, directory)) => {
            reporter.stage(
                crate::git_worktree::STAGE_SUCCEEDED,
                Some(directory.clone()),
                None,
                result.session_id.clone(),
                None,
            );
            Ok((result, directory))
        }
        Err(failure) => {
            // The failure event carries the same operation id; the command
            // result stays the single source of truth for the final state.
            reporter.failed(failure.error.message.clone());
            Err(failure)
        }
    }
}

/// One explicit worktree launch. Reports its real stages while it runs and
/// returns the directory the session ended up in.
fn launch_now_reported(
    app: &AppHandle,
    envelope: launch::LaunchEnvelope,
    reporter: &WorktreeLaunchReporter,
    policy: launch::TerminalPolicy,
    team_context: Option<&crate::team::MemberLaunchContext>,
    resume_context: Option<Option<(String, crate::accounts::NativeContext)>>,
) -> Result<(launch::LaunchResult, String), Box<LaunchFailure>> {
    use launch::LaunchStage;
    let home = home().map_err(|error| LaunchFailure::new(LaunchStage::ProjectDirectory, error))?;
    let mut request = envelope.request;
    let worktree_intent = envelope.worktree_intent;
    let task_text = envelope.task_text;
    let worktree_options = envelope.worktree;
    let resume_native_id = envelope.resume_native_id;
    let fork_source = envelope.fork_source;
    let is_history_resume = resume_native_id.is_some() || fork_source.is_some() || request.session_id.is_some();
    let attach_acp = request.interaction == Some(launch::InteractionMode::Acp) && matches!(request.remote_intent, Some(launch::RemoteLaunchIntent::Reattach{..}));
    let launch_tool_id = request.tool_id.clone();
    let launch_mode = request.mode;
    // Remote projects live in the remote_projects table and are resolved by
    // launch::remote_launch_plan. Do not send their `remote:<id>` key through
    // the local project lookup, otherwise a valid remote project is reported
    // as “项目不存在” before the remote launch planner runs.
    // For history resumes with an explicit directory override (or recreated
    // original cwd), ignore a stale/mismatched local project so a deleted
    // project directory does not block recovery or apply wrong project rules.
    let project = app
        .state::<AppState>()
        .with_database(app, |db| {
            launch::resolve_launch_project(
                db,
                request.project_id.as_deref(),
                request.directory.as_deref(),
                is_history_resume,
            )
            .map_err(native_error)
        })
        .map_err(|error| LaunchFailure::new(LaunchStage::ProjectDirectory, error))?;
    if project.is_none()
        && request
            .project_id
            .as_deref()
            .is_some_and(|id| !id.starts_with("remote:"))
    {
        request.project_id = None;
    }
    let project_id = request.project_id.clone();
    if let Some(project) = &project {
        let path = project.path.as_deref().ok_or_else(|| {
            LaunchFailure::new(
                LaunchStage::ProjectDirectory,
                native_error("项目尚未关联本机目录".into()),
            )
        })?;
        projects::checked_directory(path).map_err(|message| {
            LaunchFailure::new(LaunchStage::ProjectDirectory, native_error(message))
        })?;
        // Team launch is session-scoped. Never rewrite native project files
        // just because an autonomous member was started or retried.
        if let Some(profile_id) = project.reapply_profiles.get(&request.tool_id).filter(|_| team_context.is_none()) {
            apply_registered_now(
                app,
                &request.tool_id,
                profile_id,
                Scope::Project,
                Some(path.to_owned()),
                false,
            )
            .map_err(|error| LaunchFailure {
                error,
                stage: LaunchStage::Configuration,
                project_path: Some(path.to_owned()),
                profile_id: Some(profile_id.clone()),
            })?;
        }
    }
    let project_path = project.as_ref().and_then(|item| item.path.clone());
    let mut progress = |update: crate::git_worktree::WorktreeProgress| reporter.progress(update);
    let model_override = team_context.and_then(|ctx| ctx.model.as_deref());
    let mut plan = app
        .state::<AppState>()
        .with_database(app, |db| {
            Ok(launch::plan_envelope_with_progress_and_model(
                db,
                &adapters::Registry::builtins(),
                &home,
                launch::LaunchEnvelope {
                    request,
                    worktree_intent,
                    task_text,
                    worktree: worktree_options,
                    resume_native_id,
                    fork_source: fork_source.clone(),
                    acp_terminal_login: envelope.acp_terminal_login,
                    protocol: envelope.protocol,
                    additional_directories: envelope.additional_directories,
                    system_prompt: envelope.system_prompt,
                    mcp_servers: envelope.mcp_servers,
                    acp_initial_settings: envelope.acp_initial_settings,
                    initial_attachments: envelope.initial_attachments,
                },
                policy,
                model_override,
                resume_context,
                &mut progress,
            ))
        })
        .map_err(|error| LaunchFailure::new(LaunchStage::Tool, error))?
        .map_err(|failure| LaunchFailure {
            error: native_error(failure.message),
            stage: failure.stage,
            project_path,
            profile_id: None,
        })?;
    if let Some(ctx) = team_context {
        launch::inject_team_member_context(&mut plan, ctx);
    }
    let db = app
        .state::<AppState>()
        .database(app)
        .map_err(|error| LaunchFailure::new(LaunchStage::Terminal, error))?;
    // Persist the identity before a remote process can be created. A failed
    // local spawn can be inspected/recovered by its exact durable identity.
    if let (Some(project_id), Some(remote_session_id)) =
        (project_id.as_deref(), plan.remote_session_id.as_deref().filter(|_|plan.interaction == launch::InteractionMode::Terminal))
    {
        launch::record_remote_session(
            &db,
            project_id,
            &launch_tool_id,
            plan.mode,
            remote_session_id,
            Some(plan.directory.as_path()),
            plan.resume_native_id.as_deref(),
        )
        .map_err(|message| LaunchFailure::new(LaunchStage::Terminal, native_error(message)))?;
    }
    let planned_directory = plan.directory.display().to_string();
    reporter.stage(crate::git_worktree::STAGE_STARTING, Some(planned_directory.clone()), None, None, None);
    let initial_watermark = team_context
        .map(|ctx| ctx.initial_cost_watermark_usd)
        .unwrap_or(0.0);
    let mut result = launch::spawn_with_baseline_fork_and_watermark(
        &db,
        plan,
        attach_acp.then_some(None),
        fork_source,
        initial_watermark,
    )
        .map_err(|message| LaunchFailure::new(LaunchStage::Terminal, native_error(message)))?;
    if let (Some(project_id), Some(remote_session_id)) =
        (project_id.as_deref(), result.remote_session_id.as_deref().filter(|_| result.interaction == launch::InteractionMode::Terminal))
    {
        if let Err(message) = launch::remember_remote_session(&db, project_id, &launch_tool_id, launch_mode, remote_session_id) {
            result.warnings.push(format!("会话已启动，更新恢复记录失败；请勿重复新建，可通过会话 {} 核查：{}", remote_session_id, message));
        }
    }
    if let Some(project_id) = project_id.as_deref().filter(|id| !id.starts_with("remote:")) {
        if let Err(error) = app.state::<AppState>().with_database(app, |db| {
            projects::touch(db, project_id).map_err(native_error)
        }) {
            let _ = app.emit(
                "cliora:tray-error",
                format!("终端已打开，但最近项目时间未保存：{}", error.message),
            );
        }
    }
    let _ = app.emit("cliora:projects-changed", project_id);
    if result.remote_session_id.is_some() || (result.interaction == launch::InteractionMode::Acp
        && result.project_id.as_deref().is_some_and(|id| id.starts_with("remote:"))) {
        if let Some(context) = crate::remote::operations::current() { context.accept_persistent_launch(); }
    }
    Ok((result, planned_directory))
}

/// Emits the progress events of one explicit worktree launch. Armed only when the
/// envelope carries an operation id and an explicit intent, so every other caller
/// keeps the plain synchronous result with no extra events.
struct WorktreeLaunchReporter {
    app: Option<AppHandle>,
    operation_id: Option<String>,
    /// A prepare failure is already reported with its directory; the final
    /// failure must not overwrite that stage with a pathless duplicate.
    reported_failure: std::cell::Cell<bool>,
}

impl WorktreeLaunchReporter {
    fn new(app: &AppHandle, envelope: &launch::LaunchEnvelope) -> Self {
        let explicit = matches!(
            envelope.worktree_intent,
            launch::WorktreeIntent::Explicit | launch::WorktreeIntent::PrepareRetry
        );
        let operation_id = envelope.worktree.operation_id.clone().filter(|_| explicit);
        Self { app: operation_id.as_ref().map(|_| app.clone()), operation_id, reported_failure: std::cell::Cell::new(false) }
    }

    fn stage(
        &self,
        stage: &'static str,
        worktree_path: Option<String>,
        branch: Option<String>,
        session_id: Option<String>,
        error: Option<String>,
    ) {
        self.emit_event(crate::git_worktree::WorktreeLaunchEvent {
            operation_id: String::new(),
            stage,
            worktree_path,
            branch,
            session_id,
            error,
            log_line: None,
            copy_summary: None,
        });
    }

    fn emit_event(&self, mut event: crate::git_worktree::WorktreeLaunchEvent) {
        let (Some(app), Some(operation_id)) = (self.app.as_ref(), self.operation_id.as_ref()) else {
            return;
        };
        event.operation_id = operation_id.clone();
        let _ = app.emit("cliora:worktree-launch", event);
    }

    /// Report the final failure once, keeping an earlier failure that already
    /// carried the created directory and its Git output.
    fn failed(&self, error: String) {
        if self.reported_failure.replace(true) {
            return;
        }
        self.stage(crate::git_worktree::STAGE_FAILED, None, None, None, Some(error));
    }

    fn progress(&self, update: crate::git_worktree::WorktreeProgress) {
        match update {
            crate::git_worktree::WorktreeProgress::Preparing { directory, branch } => self.stage(
                crate::git_worktree::STAGE_PREPARING,
                Some(directory.display().to_string()),
                Some(branch),
                None,
                None,
            ),
            crate::git_worktree::WorktreeProgress::CopySummary { directory, branch, summary } => {
                self.emit_event(crate::git_worktree::WorktreeLaunchEvent {
                    operation_id: String::new(),
                    stage: crate::git_worktree::STAGE_PREPARING,
                    worktree_path: Some(directory.display().to_string()),
                    branch: Some(branch),
                    session_id: None,
                    error: None,
                    log_line: None,
                    copy_summary: Some(summary),
                });
            }
            crate::git_worktree::WorktreeProgress::PrepareLog { directory, branch, line } => {
                self.emit_event(crate::git_worktree::WorktreeLaunchEvent {
                    operation_id: String::new(),
                    stage: crate::git_worktree::STAGE_PREPARING,
                    worktree_path: Some(directory.display().to_string()),
                    branch: Some(branch),
                    session_id: None,
                    error: None,
                    log_line: Some(line),
                    copy_summary: None,
                });
            }
            crate::git_worktree::WorktreeProgress::PrepareFailed { directory, branch, error } => {
                self.reported_failure.set(true);
                self.stage(
                    crate::git_worktree::STAGE_FAILED,
                    Some(directory.display().to_string()),
                    Some(branch),
                    None,
                    Some(error),
                );
            }
        }
    }
}

#[tauri::command]
pub async fn inspect_registered_native_draft(
    tool_id: String,
    files: std::collections::BTreeMap<String, String>,
) -> Result<NativeInspection, ApiError> {
    blocking(move || {
        intake::inspect_registered(&adapters::Registry::builtins(), &tool_id, &files)
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn prepare_registered_native_import(
    tool_id: String,
    files: std::collections::BTreeMap<String, String>,
) -> Result<intake::NativeImport, ApiError> {
    blocking(move || {
        intake::prepare_registered_import(
            &adapters::Registry::builtins(),
            &tool_id,
            files,
            &AppCredentialStore,
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn prepare_registered_native_import_from_disk(
    app: AppHandle,
    tool_id: String,
    scope: Scope,
    project_path: Option<String>,
    roles: Vec<String>,
    mut files: std::collections::BTreeMap<String, String>,
) -> Result<intake::NativeImport, ApiError> {
    blocking(move || {
        if roles.is_empty() {
            return Err(native_error("请选择要接入的原生文件".into()));
        }
        let home = home()?;
        let project = checked_project(scope, project_path)?;
        let state = app.state::<AppState>();
        state.with_database(&app, |database| {
            let registry = adapters::Registry::builtins();
            let _context = crate::accounts::selection::enter_bound(
                database,
                &home,
                &tool_id,
                scope,
                project.as_deref(),
            )
            .map_err(native_error)?;
            let custom = registered_tool_path(database, &tool_id).map_err(native_error)?;
            let probe = adapter::probe_registered(
                &registry,
                &tool_id,
                custom.as_deref(),
                &home,
                project.as_deref(),
                scope,
            )
            .map_err(native_error)?;
            for role in roles {
                let text = adapters::read_registered_file(
                    &registry,
                    &tool_id,
                    &role,
                    scope,
                    &home,
                    project.as_deref(),
                    probe.native_writes.state == "supported",
                )
                .map_err(native_error)?;
                if text.trim().is_empty() {
                    files.remove(&role);
                } else {
                    files.insert(role, text);
                }
            }
            intake::prepare_registered_import(&registry, &tool_id, files, &AppCredentialStore)
                .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn preview_registered_native_profile(
    app: AppHandle,
    profile: RegisteredProfile,
    scope: Scope,
) -> Result<apply::NativePreview, ApiError> {
    database_blocking(&app, move |database| {
        let registry = adapters::Registry::builtins();
        let common =
            profile::get_registered_common(database, &profile.tool).map_err(native_error)?;
        apply::preview_registered(&registry, &profile, common.as_ref(), scope).map_err(native_error)
    })
    .await
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreservedProfile {
    pub id: String,
    pub tool_id: String,
    pub version: u64,
    pub data: serde_json::Value,
}

/// Explicit read-only access to unknown profile data. No background workspace
/// or catalog response includes these contents.
#[tauri::command]
pub async fn list_preserved_profiles(
    app: AppHandle,
    tool_id: String,
) -> Result<Vec<PreservedProfile>, ApiError> {
    database_blocking(&app, move |database| {
        preserved_profiles(database, &tool_id).map_err(native_error)
    })
    .await
}

fn preserved_profiles(database: &Database, tool_id: &str) -> Result<Vec<PreservedProfile>, String> {
    if adapters::Registry::builtins().get(tool_id).is_some() {
        return Err("已注册 CLI 请使用命名配置工作区".into());
    }
    database.with_read_connection(|conn| {
        let mut statement = conn
            .prepare(
                "SELECT id, tool, version, data FROM native_profiles WHERE tool = ?1 ORDER BY id",
            )
            .map_err(|_| "无法读取保留的 CLI 资料")?;
        let rows = statement
            .query_map([&tool_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .map_err(|_| "无法读取保留的 CLI 资料")?;
        let mut result = Vec::new();
        for row in rows {
            let (id, tool_id, version, raw) = row.map_err(|_| "无法读取保留的 CLI 资料")?;
            if version < 0 {
                return Err("保留的 CLI 资料版本无效".into());
            }
            let data =
                serde_json::from_str(&raw).unwrap_or_else(|_| serde_json::Value::String(raw));
            result.push(PreservedProfile {
                id,
                tool_id,
                version: version as u64,
                data,
            });
        }
        Ok(result)
    })
}

#[tauri::command]
pub async fn read_registered_native_file_for_edit(
    app: AppHandle,
    tool_id: String,
    scope: Scope,
    project_path: Option<String>,
    role: String,
) -> Result<String, ApiError> {
    blocking(move || {
        let home = home()?;
        let project = checked_project(scope, project_path)?;
        let state = app.state::<AppState>();
        state.with_database(&app, |database| {
            let registry = adapters::Registry::builtins();
            let _context = crate::accounts::selection::enter_bound(
                database,
                &home,
                &tool_id,
                scope,
                project.as_deref(),
            )
            .map_err(native_error)?;
            // Reading a declared, non-sensitive file does not require starting
            // every installed CLI to check its version. Saving still performs
            // fresh capability checks and the native transaction comparison.
            adapters::read_registered_file(
                &registry,
                &tool_id,
                &role,
                scope,
                &home,
                project.as_deref(),
                false,
            )
            .map_err(native_error)
        })
    })
    .await
}

fn backup_target(
    registry: &adapters::Registry,
    tool_id: &str,
    scope: Scope,
    home: &Path,
    project: Option<&Path>,
    role: &str,
) -> Result<std::path::PathBuf, ApiError> {
    let adapter = registry
        .get(tool_id)
        .ok_or_else(|| native_error("未注册的 CLI 适配器".into()))?;
    let file = adapter
        .native_files(scope, home, project, true)
        .into_iter()
        .find(|file| file.role == role && file.writable && !file.sensitive)
        .ok_or_else(|| native_error("当前角色不允许恢复".into()))?;
    Ok(std::path::PathBuf::from(file.path))
}

#[tauri::command]
pub async fn list_native_backups(
    app: AppHandle,
    tool_id: String,
    scope: Scope,
    project_path: Option<String>,
    role: String,
) -> Result<Vec<transaction::BackupRecord>, ApiError> {
    blocking(move || {
        let home = home()?;
        let project = checked_project(scope, project_path)?;
        let account_db = app.state::<AppState>().database(&app)?;
        let _context = crate::accounts::selection::enter_bound(
            &account_db,
            &home,
            &tool_id,
            scope,
            project.as_deref(),
        )
        .map_err(native_error)?;
        let path = backup_target(
            &adapters::Registry::builtins(),
            &tool_id,
            scope,
            &home,
            project.as_deref(),
            &role,
        )?;
        app.state::<AppState>().with_database(&app, |db| {
            transaction::recent_backups(db, &path).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn preview_native_backup(
    app: AppHandle,
    tool_id: String,
    scope: Scope,
    project_path: Option<String>,
    role: String,
    transaction_id: String,
) -> Result<transaction::BackupPreview, ApiError> {
    blocking(move || {
        let home = home()?;
        let project = checked_project(scope, project_path)?;
        let account_db = app.state::<AppState>().database(&app)?;
        let _context = crate::accounts::selection::enter_bound(
            &account_db,
            &home,
            &tool_id,
            scope,
            project.as_deref(),
        )
        .map_err(native_error)?;
        let path = backup_target(
            &adapters::Registry::builtins(),
            &tool_id,
            scope,
            &home,
            project.as_deref(),
            &role,
        )?;
        app.state::<AppState>().with_database(&app, |db| {
            transaction::preview_backup(db, &AppCredentialStore, &path, &transaction_id)
                .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn restore_native_backup(
    app: AppHandle,
    expected_context_id: Option<String>,
    tool_id: String,
    scope: Scope,
    project_path: Option<String>,
    role: String,
    transaction_id: String,
    current: String,
) -> Result<transaction::ApplyOutcome, ApiError> {
    blocking(move || {
        let home = home()?; let project = checked_project(scope, project_path)?;
        let account_db=app.state::<AppState>().database(&app)?;
        let _context=crate::accounts::selection::enter_bound(&account_db,&home,&tool_id,scope,project.as_deref()).map_err(native_error)?;
        let registry = adapters::Registry::builtins();
        let path = backup_target(&registry, &tool_id, scope, &home, project.as_deref(), &role)?;
        app.state::<AppState>().with_database(&app, |db| {
            let _context = crate::accounts::selection::enter_bound(db, &home, &tool_id, scope, project.as_deref()).map_err(native_error)?;
            crate::accounts::selection::validate_expected(&tool_id,expected_context_id.as_deref()).map_err(native_error)?;
            let custom = registered_tool_path(db, &tool_id).map_err(native_error)?;
            let probe = adapter::probe_registered(&registry, &tool_id, custom.as_deref(), &home, project.as_deref(), scope).map_err(native_error)?;
            if probe.native_writes.state != "supported" { return Err(native_error(probe.native_writes.reason.into())); }
            let scope_key = apply::scope_key(scope, project.as_deref()).map_err(native_error)?;
            transaction::restore_backup(db, &AppCredentialStore, &path, &transaction_id, &current, |tx| {
                tx.execute("UPDATE applied_bindings SET managed='{}', profile_version=-1 WHERE tool=?1 AND scope_key=?2", rusqlite::params![tool_id, scope_key]).map(|_| ()).map_err(|e| e.to_string())
            }).map_err(native_error)
        })
    }).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn save_registered_native_file(
    app: AppHandle,
    expected_context_id: Option<String>,
    tool_id: String,
    scope: Scope,
    project_path: Option<String>,
    role: String,
    original: String,
    edited: String,
) -> Result<crate::native::transaction::ApplyOutcome, ApiError> {
    blocking(move || {
        let home = home()?;
        let project = checked_project(scope, project_path)?;
        app.state::<AppState>().with_database(&app, |db| {
            let registry = adapters::Registry::builtins();
            let _context = crate::accounts::selection::enter_bound(
                db,
                &home,
                &tool_id,
                scope,
                project.as_deref(),
            )
            .map_err(native_error)?;
            crate::accounts::selection::validate_expected(&tool_id, expected_context_id.as_deref())
                .map_err(native_error)?;
            let custom = registered_tool_path(db, &tool_id).map_err(native_error)?;
            let probe = adapter::probe_registered(
                &registry,
                &tool_id,
                custom.as_deref(),
                &home,
                project.as_deref(),
                scope,
            )
            .map_err(native_error)?;
            if probe.native_writes.state != "supported" {
                return Err(native_error(probe.native_writes.reason.into()));
            }
            let version = probe
                .installations
                .iter()
                .find(|item| Some(&item.path) == probe.selected_path.as_ref())
                .and_then(|item| item.version.as_deref())
                .ok_or_else(|| native_error("未确认 CLI 版本".into()))?;
            adapters::save_registered_text(
                &registry,
                &tool_id,
                &role,
                scope,
                &home,
                project.as_deref(),
                version,
                db,
                &AppCredentialStore,
                &original,
                &edited,
            )
            .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub fn merge_registered_native_edits(
    tool_id: String,
    role: String,
    original: String,
    edited: String,
    current: String,
) -> Result<String, ApiError> {
    let registry = adapters::Registry::builtins();
    let adapter = registry
        .get(&tool_id)
        .ok_or_else(|| native_error("未注册的 CLI 适配器".into()))?;
    let kind = adapter.file_kind(&role).map_err(native_error)?;
    crate::native::format::merge_edits(kind, &original, &edited, &current).map_err(native_error)
}

#[tauri::command]
pub async fn get_bootstrap(app: AppHandle) -> Result<Bootstrap, ApiError> {
    blocking(move || app.state::<AppState>().with_database(&app, |database| {
        database
            .preferences()
            .map(Bootstrap::new)
            .map_err(storage_error)
    })).await
}

#[tauri::command]
pub async fn sync_attention_snapshot(
    app: AppHandle,
    snapshot: crate::attention::AttentionSnapshot,
) -> Result<crate::attention::NotificationStatus, ApiError> {
    blocking(move || {
        crate::attention::sync(&app, snapshot);
        Ok(crate::attention::status(&app))
    })
    .await
}

#[tauri::command]
pub async fn notify_turn_completed(
    app: AppHandle,
    session_id: String,
    target_id: Option<String>,
    tool_name: String,
    place: String,
    completed_at_ms: u64,
) -> Result<(), ApiError> {
    blocking(move || {
        crate::attention::notify_completed(
            &app,
            &session_id,
            target_id.as_deref(),
            &tool_name,
            &place,
            completed_at_ms,
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn set_notification_settings(
    app: AppHandle,
    settings: crate::domain::NotificationPreferences,
) -> Result<Bootstrap, ApiError> {
    blocking(move || {
        settings.validate().map_err(native_error)?;
        if settings.shortcut_enabled {
            settings
                .shortcut
                .parse::<tauri_plugin_global_shortcut::Shortcut>()
                .map_err(|_| native_error("全局快捷键格式无法识别".into()))?;
        }
        let bootstrap = app.state::<AppState>().with_database(&app, |database| {
            database
                .update_preferences(|preferences| preferences.notifications = settings)
                .map(Bootstrap::new)
                .map_err(storage_error)
        })?;
        crate::attention::apply_settings(&app);
        Ok(bootstrap)
    })
    .await
}

/// Whether a generating ACP turn keeps the system from idle sleep (ADR-8).
/// The hold follows the saved value at once: off releases one in place.
#[tauri::command]
pub async fn set_power_settings(
    app: AppHandle,
    keep_awake_while_generating: bool,
) -> Result<Bootstrap, ApiError> {
    blocking(move || {
        let bootstrap = app.state::<AppState>().with_database(&app, |database| {
            database
                .update_preferences(|preferences| {
                    preferences.keep_awake_while_generating = keep_awake_while_generating
                })
                .map(Bootstrap::new)
                .map_err(storage_error)
        })?;
        crate::power::apply_settings(&app);
        Ok(bootstrap)
    })
    .await
}

#[tauri::command]
pub async fn notification_status(
    app: AppHandle,
) -> Result<crate::attention::NotificationStatus, ApiError> {
    blocking(move || Ok(crate::attention::status(&app))).await
}

#[tauri::command]
pub async fn request_notification_permission(app: AppHandle) -> Result<String, ApiError> {
    blocking(move || {
        crate::attention::request_permission(&app)
            .map(str::to_owned)
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn list_cli_adapters(app: AppHandle) -> Result<AdapterCatalog, ApiError> {
    blocking(move || app.state::<AppState>().with_database(&app, adapter_catalog)).await
}

#[tauri::command]
pub async fn set_registered_managed_tools(
    app: AppHandle,
    managed_ids: Vec<String>,
) -> Result<AdapterCatalog, ApiError> {
    let catalog = database_blocking(&app, move |database| {
        let registry = adapters::Registry::builtins();
        if managed_ids.iter().any(|id| registry.get(id).is_none()) {
            return Err(native_error("不能管理未注册的 CLI 适配器".into()));
        }
        database
            .update_preferences(|preferences| {
                preferences
                    .set_registered_managed(&managed_ids, |id| registry.get(id).is_some())
                    .expect("IDs checked against registry");
            })
            .map_err(storage_error)?;
        adapter_catalog(database)
    })
    .await?;
    let _ = app.emit("cliora:bindings-changed", "managed-tools");
    Ok(catalog)
}

pub(crate) fn adapter_catalog_for_db(database: &Database) -> Result<AdapterCatalog, ApiError> {
    adapter_catalog(database)
}

fn adapter_catalog(database: &Database) -> Result<AdapterCatalog, ApiError> {
    let registry = adapters::Registry::builtins();
    let preferences = database.preferences().map_err(storage_error)?;
    let mut unknown: std::collections::BTreeMap<String, u32> = preferences
        .unknown_managed_tools()
        .iter()
        .filter(|id| registry.get(id).is_none())
        .map(|id| (id.clone(), 0))
        .collect();
    database
        .with_read_connection(|conn| {
            for table in [
                "native_profiles",
                "common_configs",
                "applied_bindings",
                "installation_choices",
            ] {
                // Table names are closed constants; only tool identifiers come from the database.
                let statement = format!("SELECT tool, COUNT(*) FROM {table} GROUP BY tool");
                let mut query = conn
                    .prepare(&statement)
                    .map_err(|_| "无法读取 CLI 资料索引")?;
                let rows = query
                    .query_map([], |row| {
                        Ok((row.get::<_, String>(0)?, row.get::<_, u32>(1)?))
                    })
                    .map_err(|_| "无法读取 CLI 资料索引")?;
                for row in rows {
                    let (id, count) = row.map_err(|_| "无法读取 CLI 资料索引")?;
                    if registry.get(&id).is_none() {
                        let entry = unknown.entry(id).or_default();
                        if table == "native_profiles" {
                            *entry = count;
                        }
                    }
                }
            }
            Ok(())
        })
        .map_err(storage_error)?;
    Ok(AdapterCatalog {
        registered: registry
            .iter()
            .map(PublishedDescriptor::from_adapter)
            .collect(),
        managed_ids: preferences
            .managed_tools
            .iter()
            .map(|tool| tool.stable_id().to_owned())
            .chain(
                preferences
                    .unknown_managed_tools()
                    .iter()
                    .filter(|id| registry.get(id).is_some())
                    .cloned(),
            )
            .collect(),
        preserved_unknown: unknown
            .into_iter()
            .map(|(id, profile_count)| UnknownAdapterRecord {
                id,
                profile_count,
                read_only: true,
                reason: "此 CLI 的适配器未安装；原资料保留，只能查看索引，不能应用或改写",
            })
            .collect(),
    })
}

#[tauri::command]
pub async fn set_managed_tools(
    app: AppHandle,
    managed_tools: Vec<CliId>,
) -> Result<Bootstrap, ApiError> {
    let bootstrap = database_blocking(&app, move |database| {
        database
            .update_preferences(|preferences| preferences.set_managed(&managed_tools))
            .map(Bootstrap::new)
            .map_err(storage_error)
    })
    .await?;
    let _ = app.emit("cliora:bindings-changed", "managed-tools");
    Ok(bootstrap)
}

#[tauri::command]
pub async fn set_theme(
    app: AppHandle,
    theme: Theme,
) -> Result<Bootstrap, ApiError> {
    database_blocking(&app, move |database| {
        database
            .update_preferences(|preferences| preferences.theme = theme)
            .map(Bootstrap::new)
            .map_err(storage_error)
    })
    .await
}

#[tauri::command]
pub async fn set_language(
    app: AppHandle,
    language: String,
) -> Result<Bootstrap, ApiError> {
    if !matches!(language.as_str(), "zh" | "en") {
        return Err(storage_error("界面语言只支持中文或英文".into()));
    }
    database_blocking(&app, move |database| {
        database
            .update_preferences(|preferences| preferences.language = Some(language))
            .map(Bootstrap::new)
            .map_err(storage_error)
    })
    .await
}

#[tauri::command]
pub async fn set_remote_ssh_enabled(
    app: AppHandle,
    enabled: bool,
) -> Result<Bootstrap, ApiError> {
    let bootstrap = database_blocking(&app, move |database| {
        database
            .update_preferences(|preferences| preferences.remote_ssh_enabled = enabled)
            .map(Bootstrap::new)
            .map_err(storage_error)
    })
    .await?;
    let _ = app.emit("cliora:remote-ssh-changed", enabled);
    Ok(bootstrap)
}

/// Turning teams off pauses every running team and stops coordination before the switch is
/// saved. Any failure leaves the switch on. Member sessions keep running either way.
#[tauri::command]
pub async fn set_agent_teams_enabled(
    app: AppHandle,
    enabled: bool,
) -> Result<Bootstrap, ApiError> {
    let handle = app.clone();
    let bootstrap = blocking(move || {
        let db = handle.state::<AppState>().database(&handle)?;
        crate::team::feature::set_enabled(&db, enabled)
            .map(Bootstrap::new)
            .map_err(storage_error)
    })
    .await?;
    let _ = app.emit("cliora:agent-teams-changed", enabled);
    Ok(bootstrap)
}

#[tauri::command]
pub async fn set_agent_teams_auto_resume(
    app: AppHandle,
    enabled: bool,
) -> Result<Bootstrap, ApiError> {
    let handle = app.clone();
    let bootstrap = blocking(move || {
        let db = handle.state::<AppState>().database(&handle)?;
        db.update_preferences(|prefs| prefs.agent_teams_auto_resume = enabled)
            .map(Bootstrap::new)
            .map_err(storage_error)
    })
    .await?;
    let _ = app.emit("cliora:agent-teams-auto-resume-changed", enabled);
    Ok(bootstrap)
}

/// Switching hosts reads the hosts and their projects each time. A synchronous command runs
/// on the main thread, where one busy database would freeze the whole window.
#[tauri::command]
pub async fn list_remote_targets(app: AppHandle) -> Result<Vec<crate::remote::RemoteTarget>, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |database| {
            crate::remote::list_targets(database).map_err(|error| native_error(error.to_string()))
        })
    })
    .await
}

#[tauri::command]
pub async fn save_remote_target(
    app: AppHandle,
    target: crate::remote::RemoteTarget,
    password: Option<String>,
) -> Result<crate::remote::RemoteTarget, ApiError> {
    blocking(move || {
        let saved = app.state::<AppState>().with_database(&app, |database| {
            crate::remote::save_target_with_auth_change(database, target, password.is_some())
                .map_err(|error| native_error(error.to_string()))
        })?;
        crate::remote::read_cache::invalidate(&saved.id);
        // The secret goes straight to the system credential store; SQLite keeps
        // only the target record.
        crate::remote::password::apply_save_request(&crate::credentials::AppCredentialStore, &saved, password.as_deref())
            .map_err(|error| native_error(format!("主机已保存，但密码未能写入系统凭据：{error}")))?;
        Ok(saved)
    })
    .await
}

/// The requested targets that have a saved password. The secrets never cross IPC.
/// Every answer reads the credential store once per target, so the caller names the
/// hosts on screen, and the reads stay off the main thread.
#[tauri::command]
pub async fn list_remote_saved_passwords(
    app: AppHandle,
    target_ids: Vec<String>,
) -> Result<Vec<String>, ApiError> {
    blocking(move || {
        let targets = app.state::<AppState>().with_database(&app, |database| {
            crate::remote::list_targets(database).map_err(|error| native_error(error.to_string()))
        })?;
        crate::remote::password::saved_among(&crate::credentials::AppCredentialStore, &targets, &target_ids)
            .map_err(|_| native_error("无法读取主机的密码保存状态，请检查本机凭据库后重试".into()))
    })
    .await
}

#[tauri::command]
pub async fn delete_remote_target(app: AppHandle, id: String) -> Result<(), ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |database| {
            crate::remote::delete_target(database, &id).map_err(|error| native_error(error.to_string()))
        })?;
        crate::remote::read_cache::invalidate(&id);
        let _ = crate::remote::password::forget(&crate::credentials::AppCredentialStore, &id);
        Ok(())
    })
    .await
}

/// Create one host-sync session for the host the user is jumping from. Only the
/// session reference leaves the process; configuration and password stay local.
#[tauri::command]
pub async fn host_sync_begin(
    app: AppHandle,
    target_id: String,
) -> Result<serde_json::Value, ApiError> {
    blocking(move || {
        let database = app.state::<AppState>().database(&app)?;
        let dir = crate::remote::twiglane_sync::desktop_sessions_dir()
            .map_err(|error| native_error(error.to_string()))?;
        crate::remote::twiglane_sync::begin_with(&database, dir, &target_id)
            .map_err(native_error)
    }).await
}

/// Receive one jump: drive Twiglane's helper over the private pipe and write only
/// what this machine really lacks. Never returns a secret.
#[tauri::command]
pub async fn host_sync_receive(
    app: AppHandle,
    session_ref: String,
    resolve_to: Option<String>,
) -> Result<serde_json::Value, ApiError> {
    blocking(move || {
        let database = app.state::<AppState>().database(&app)?;
        let program = crate::remote::twiglane_sync::twiglane_helper()
            .map_err(|error| native_error(error.to_string()))?;
        crate::remote::twiglane_sync::receive_with(
            &database,
            &program,
            &session_ref,
            resolve_to.as_deref(),
        )
        .map_err(native_error)
    }).await
}

#[tauri::command]
pub async fn list_remote_projects(
    app: AppHandle,
    target_id: Option<String>,
) -> Result<Vec<crate::remote::RemoteProject>, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |database| {
            crate::remote::list_projects(database, target_id.as_deref())
                .map_err(|error| native_error(error.to_string()))
        })
    })
    .await
}

#[tauri::command]
pub async fn list_remote_directories(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    state: State<'_, AppState>,
    target_id: String,
    parent: String,
) -> Result<crate::remote::DirectoryListing, ApiError> {
    let _ = state;
    remote_blocking(window, operation, crate::remote::operations::Kind::Read, move || {
        let database = app.state::<AppState>().database(&app)?;
        crate::remote::ensure_enabled(&database).map_err(|error| native_error(error.to_string()))?;
        let target = crate::remote::list_targets(&database)
            .map_err(|error| native_error(error.to_string()))?
            .into_iter()
            .find(|item| item.id == target_id)
            .ok_or_else(|| native_error("远程目标不存在".into()))?;
        bind_remote_target(&target)?;
        crate::remote::list_directories(&target, &parent)
            .map_err(|error| native_error(error.to_string()))
    }).await
}

#[tauri::command]
pub async fn list_remote_directory_receipts(
    app: AppHandle,
) -> Result<Vec<crate::remote::directory_receipts::Receipt>, ApiError> {
    database_blocking(&app, |database| {
        crate::remote::directory_receipts::list(database).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn save_remote_directory_receipt(
    app: AppHandle,
    receipt: crate::remote::directory_receipts::Receipt,
) -> Result<(), ApiError> {
    database_blocking(&app, move |database| {
        crate::remote::directory_receipts::save(database, &receipt).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn create_remote_directory(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    state: State<'_, AppState>,
    target_id: String,
    path: String,
    receipt_id: Option<String>,
) -> Result<(), ApiError> {
    let _ = state;
    let database = opened_database(&app).await?;
    // Claimed before the remote work is queued, on a blocking thread: the claim reads and writes
    // the receipt.
    let (database, target, path, claim) = blocking(move || {
        let target = crate::remote::list_targets(&database)
            .map_err(|error| native_error(error.to_string()))?
            .into_iter().find(|item| item.id == target_id)
            .ok_or_else(|| native_error("远程目标不存在".into()))?;
        let claim = crate::remote::directory_receipts::claim(&database, receipt_id.as_deref(), &target, &path).map_err(native_error)?;
        Ok((database, target, path, claim))
    }).await?;
    remote_blocking(window, operation, crate::remote::operations::Kind::Write, move || {
        let mut dispatched = false;
        let result = (|| {
            crate::remote::ensure_enabled(&database).map_err(|error| native_error(error.to_string()))?;
            // Re-read before dispatch; a host can be edited while queued.
            let current = crate::remote::list_targets(&database).map_err(|error| native_error(error.to_string()))?
                .into_iter().find(|item| item.id == target.id)
                .ok_or_else(|| native_error("远程目标不存在".into()))?;
            if current.updated_at != target.updated_at { return Err(native_error("原主机连接信息已变化，请核查原路径".into())); }
            bind_remote_target(&current)?;
            dispatched = true;
            crate::remote::create_directory(&current, &path).map_err(|error| native_error(error.to_string()))
        })();
        use crate::remote::directory_receipts::Outcome;
        let outcome = match &result {
            Ok(()) => Outcome::Created,
            Err(error) if error.remote.as_ref().map_or(dispatched, |failure| failure.outcome == "unknown") => Outcome::Unknown,
            Err(_) => Outcome::Failed,
        };
        let detail = result.as_ref().err().map(|error| error.message.clone()).unwrap_or_default();
        claim.finish(&database, outcome, detail).map_err(native_error)?;
        result
    }).await
}

#[tauri::command]
pub async fn save_remote_project(
    app: AppHandle,
    project: crate::remote::RemoteProject,
) -> Result<crate::remote::RemoteProject, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |database| {
            crate::remote::save_project(database, project)
                .map_err(|error| native_error(error.to_string()))
        })
    })
    .await
}

#[tauri::command]
pub async fn delete_remote_project(
    app: AppHandle,
    id: String,
) -> Result<(), ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |database| {
            crate::remote::delete_project(database, &id)
                .map_err(|error| native_error(error.to_string()))
        })
    })
    .await
}

#[tauri::command]
pub async fn test_remote_target(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    target: crate::remote::RemoteTarget,
    password: Option<String>,
) -> Result<crate::remote::RemoteProbe, ApiError> {
    remote_blocking(window, operation, crate::remote::operations::Kind::Read, move || {
        bind_remote_target(&target)?;
        let database = app.state::<AppState>().database(&app)?;
        crate::remote::ensure_enabled(&database)
            .map_err(|error| native_error(error.to_string()))?;
        let typed = password.filter(|value| !value.is_empty() && target.auth_method == "password");
        let Some(typed) = typed else {
            return crate::remote::probe_target(&target).map_err(|error| native_error(error.to_string()));
        };
        // Test a password that is not saved yet under a throwaway credential id,
        // then remove it, so "test before save" never persists the secret.
        let store = crate::credentials::AppCredentialStore;
        let mut probe_target = target.clone();
        probe_target.id = uuid::Uuid::new_v4().to_string();
        crate::remote::password::save(&store, &probe_target.id, &typed)
            .map_err(|error| native_error(error.to_string()))?;
        let result = crate::remote::probe_target_using_credentials(&target, &probe_target);
        let _ = crate::remote::password::forget(&store, &probe_target.id);
        result
            .map(|mut probe| { probe.target_id = target.id.clone(); probe })
            .map_err(|error| native_error(error.to_string()))
    })
    .await
}

#[tauri::command]
pub async fn probe_remote_cli(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    target_id: String,
    tool_id: String,
) -> Result<crate::remote::RemoteCliProbe, ApiError> {
    remote_blocking(window, operation, crate::remote::operations::Kind::Read, move || {
        let database = app.state::<AppState>().database(&app)?;
        crate::remote::ensure_enabled(&database).map_err(|error| native_error(error.to_string()))?;
        let target = crate::remote::list_targets(&database)
            .map_err(|error| native_error(error.to_string()))?
            .into_iter()
            .find(|item| item.id == target_id && item.enabled)
            .ok_or_else(|| native_error("远程目标不存在或已停用".into()))?;
        bind_remote_target(&target)?;
        crate::remote::probe_cli(&target, &tool_id).map_err(|error| native_error(error.to_string()))
    }).await
}

#[tauri::command]
pub async fn list_local_remote_agents(
) -> Result<Vec<crate::remote::agent_store::LocalRemoteAgentInfo>, ApiError> {
    blocking(move || {
        let config = crate::remote::agent_store::AgentStoreConfig::default();
        Ok(crate::remote::agent_store::list_local_agents(&config))
    })
    .await
}

#[tauri::command]
pub async fn import_local_remote_agent(
    path: String,
) -> Result<crate::remote::agent_store::LocalRemoteAgentInfo, ApiError> {
    blocking(move || {
        let config = crate::remote::agent_store::AgentStoreConfig::default();
        crate::remote::agent_store::import_local_archive(&config, std::path::Path::new(&path))
            .map_err(|error| native_error(error.to_string()))
    })
    .await
}

#[tauri::command]
pub async fn probe_remote_clis(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    target_id: String,
    tool_ids: Vec<String>,
) -> Result<Vec<crate::remote::RemoteCliProbe>, ApiError> {
    remote_blocking(window, operation, crate::remote::operations::Kind::Read, move || {
        let database = app.state::<AppState>().database(&app)?;
        crate::remote::ensure_enabled(&database).map_err(|error| native_error(error.to_string()))?;
        let target = crate::remote::list_targets(&database)
            .map_err(|error| native_error(error.to_string()))?
            .into_iter()
            .find(|item| item.id == target_id && item.enabled)
            .ok_or_else(|| native_error("远程目标不存在或已停用".into()))?;
        bind_remote_target(&target)?;
        let registry = adapters::Registry::builtins();
        let tools = tool_ids.into_iter().filter_map(|tool_id| registry.get(&tool_id).map(|adapter| (tool_id, adapter.command().to_owned()))).collect::<Vec<_>>();
        crate::remote::probe_clis(&target, &tools).map_err(|error| native_error(error.to_string()))
    }).await
}

#[tauri::command]
pub async fn get_remote_write_snapshot(request_id: String) -> Result<crate::remote::transactions::Versions, ApiError> {
    blocking(move || Ok(crate::remote::transactions::snapshot(&request_id))).await
}

#[tauri::command]
pub async fn list_remote_write_receipts(window: tauri::WebviewWindow, operation: Option<crate::remote::operations::Request>, app: AppHandle, target_id: String) -> Result<Vec<crate::remote::transactions::Receipt>, ApiError> {
    remote_blocking(window, operation, crate::remote::operations::Kind::Read, move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::remote::ensure_enabled(db).map_err(|e| native_error(e.to_string()))?;
            let target = crate::remote::target(db, &target_id).map_err(|e| native_error(e.to_string()))?;
            if !target.enabled { return Err(native_error("远程主机已停用".into())); }
            bind_remote_target(&target)?;
            crate::remote::transactions::list(&target).map_err(|e| native_error(e.to_string()))
        })
    }).await
}

#[tauri::command]
pub async fn inspect_remote_write(window: tauri::WebviewWindow, operation: Option<crate::remote::operations::Request>, app: AppHandle, target_id: String, receipt_id: String, rollback: bool, receipt: Option<crate::remote::transactions::Receipt>) -> Result<crate::remote::transactions::Receipt, ApiError> {
    let kind = if rollback { crate::remote::operations::Kind::Write } else { crate::remote::operations::Kind::Read };
    remote_blocking(window, operation, kind, move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::remote::ensure_enabled(db).map_err(|e| native_error(e.to_string()))?;
            let target = crate::remote::target(db, &target_id).map_err(|e| native_error(e.to_string()))?;
            if !target.enabled { return Err(native_error("远程主机已停用".into())); }
            bind_remote_target(&target)?;
            crate::remote::transactions::inspect(&target, &receipt_id, rollback, receipt).map_err(|e| native_error(e.to_string()))
        })
    }).await
}

#[tauri::command]
pub async fn get_remote_tool_store(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    target_id: String,
    tool_id: String,
    scope: Option<String>,
    project_path: Option<String>,
) -> Result<crate::remote::RemoteToolStore, ApiError> {
    remote_blocking(window, operation, crate::remote::operations::Kind::Read, move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::remote::ensure_enabled(db).map_err(|error| native_error(error.to_string()))?;
            let target = crate::remote::list_targets(db)
                .map_err(|error| native_error(error.to_string()))?
                .into_iter()
                .find(|item| item.id == target_id && item.enabled)
                .ok_or_else(|| native_error("远程主机不可用".into()))?;
        bind_remote_target(&target)?;
            let scope = scope.unwrap_or_else(|| "global".into());
            crate::remote::load_scoped_tool_store(&target, &tool_id, &scope, project_path.as_deref()).map_err(|error| native_error(error.to_string()))
        })
    }).await
}

#[tauri::command]
pub async fn save_remote_tool_store(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    target_id: String,
    tool_id: String,
    store: crate::remote::RemoteToolStore,
    scope: Option<String>,
    project_path: Option<String>,
) -> Result<(), ApiError> {
    let app = window.app_handle().clone();
    remote_blocking(window, operation, crate::remote::operations::Kind::Write, move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::remote::ensure_enabled(db).map_err(|error| native_error(error.to_string()))?;
            let target = crate::remote::list_targets(db)
                .map_err(|error| native_error(error.to_string()))?
                .into_iter()
                .find(|item| item.id == target_id && item.enabled)
                .ok_or_else(|| native_error("远程主机不可用".into()))?;
        bind_remote_target(&target)?;
            let scope = scope.unwrap_or_else(|| "global".into());
            crate::remote::save_scoped_tool_store(&target, &tool_id, &store, &scope, project_path.as_deref()).map_err(|error| native_error(error.to_string()))
        })
    }).await
}

#[tauri::command]
pub async fn delete_remote_tool_profile(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    target_id: String,
    tool_id: String,
    profile_id: String,
) -> Result<(), ApiError> {
    remote_blocking(window, operation, crate::remote::operations::Kind::Write, move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::remote::ensure_enabled(db).map_err(|error| native_error(error.to_string()))?;
            let target = crate::remote::list_targets(db)
                .map_err(|error| native_error(error.to_string()))?
                .into_iter()
                .find(|item| item.id == target_id && item.enabled)
                .ok_or_else(|| native_error("远程主机不可用".into()))?;
        bind_remote_target(&target)?;
            crate::remote::delete_tool_profile(&target, &tool_id, &profile_id).map_err(|error| native_error(error.to_string()))
        })
    }).await
}

#[tauri::command]
pub async fn get_remote_resource_store(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    target_id: String,
    tool_id: String,
    kind: String,
    project_path: Option<String>,
) -> Result<serde_json::Value, ApiError> {
    remote_blocking(window, operation, crate::remote::operations::Kind::Read, move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::remote::ensure_enabled(db).map_err(|error| native_error(error.to_string()))?;
            let target = crate::remote::list_targets(db)
                .map_err(|error| native_error(error.to_string()))?
                .into_iter()
                .find(|item| item.id == target_id && item.enabled)
                .ok_or_else(|| native_error("远程主机不可用".into()))?;
        bind_remote_target(&target)?;
            let result = if project_path.is_some() {
                crate::remote::load_scoped_resource_store(&target, &tool_id, &kind, project_path.as_deref())
            } else {
                crate::remote::load_resource_store(&target, &tool_id, &kind)
            };
            result.map_err(|error| native_error(error.to_string()))
        })
    }).await
}

#[tauri::command]
pub async fn discover_remote_native_logins(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    target_id: String,
    tool_id: String,
) -> Result<crate::accounts::NativeLoginSnapshot, ApiError> {
    let app = window.app_handle().clone();
    remote_blocking(window, operation, crate::remote::operations::Kind::Read, move || {
        let db = app.state::<AppState>().database(&app)?;
        let target = enabled_target(&db, &target_id)?;
        bind_remote_target(&target)?;
        let adapter = crate::adapters::Registry::builtins().get(&tool_id)
            .filter(|adapter| adapter.remote_capabilities().accounts.state == "supported")
            .ok_or_else(|| native_error("此 CLI 未声明远程账号观察端口".into()))?;
        let logins = adapter.remote_native_logins(&target).map_err(native_error)?;
        Ok(crate::accounts::NativeLoginSnapshot { tool_id, logins, native_quota_available: false, native_quota: None, checked_at: crate::accounts::now() })
    }).await
}

#[tauri::command]
pub async fn inspect_remote_plugin(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    target_id: String,
    scope: resources::plugins::PluginTarget,
    plugin_id: String,
    install_scope: String,
    path: Option<String>,
) -> Result<serde_json::Value, ApiError> {
    let app = window.app_handle().clone();
    remote_blocking(window, operation, crate::remote::operations::Kind::Read, move || {
        let db = app.state::<AppState>().database(&app)?;
        let target = enabled_target(&db, &target_id)?;
        bind_remote_target(&target)?;
        crate::remote::plugin_resources::inspect(&target, &scope, &plugin_id, &install_scope, path.as_deref())
            .map_err(|error| native_error(error.to_string()))
    }).await
}

#[tauri::command]
pub async fn operate_remote_plugin(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    target_id: String,
    request: resources::plugins::PluginRequest,
) -> Result<resources::plugins::PluginResult, ApiError> {
    let app = window.app_handle().clone();
    remote_blocking(window, operation, crate::remote::operations::Kind::Write, move || {
        let db = app.state::<AppState>().database(&app)?;
        let target = enabled_target(&db, &target_id)?;
        bind_remote_target(&target)?;
        crate::remote::plugin_resources::operate(&target, &request)
            .map_err(|error| native_error(error.to_string()))
    }).await
}

#[tauri::command]
pub async fn list_remote_resource_stores(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    target_id: String,
    tool_ids: Vec<String>,
    kind: String,
) -> Result<serde_json::Value, ApiError> {
    remote_blocking(window, operation, crate::remote::operations::Kind::Read, move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::remote::ensure_enabled(db).map_err(|error| native_error(error.to_string()))?;
            let target = crate::remote::list_targets(db)
                .map_err(|error| native_error(error.to_string()))?
                .into_iter()
                .find(|item| item.id == target_id && item.enabled)
                .ok_or_else(|| native_error("远程主机不可用".into()))?;
        bind_remote_target(&target)?;
            crate::remote::load_resource_stores(&target, &tool_ids, &kind)
                .map_err(|error| native_error(error.to_string()))
        })
    }).await
}

#[tauri::command]
pub async fn save_remote_resource_store(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    target_id: String,
    tool_id: String,
    kind: String,
    value: serde_json::Value,
) -> Result<(), ApiError> {
    remote_blocking(window, operation, crate::remote::operations::Kind::Write, move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::remote::ensure_enabled(db).map_err(|error| native_error(error.to_string()))?;
            let target = crate::remote::list_targets(db)
                .map_err(|error| native_error(error.to_string()))?
                .into_iter()
                .find(|item| item.id == target_id && item.enabled)
                .ok_or_else(|| native_error("远程主机不可用".into()))?;
        bind_remote_target(&target)?;
            crate::remote::save_resource_store(&target, &tool_id, &kind, &value)
                .map_err(|error| native_error(error.to_string()))
        })
    }).await
}

#[tauri::command]
pub async fn import_remote_skill_directory(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    target_id: String,
    tool_id: String,
    source: String,
) -> Result<(), ApiError> {
    remote_blocking(window, operation, crate::remote::operations::Kind::Write, move || {
        let database = app.state::<AppState>().database(&app)?;
        crate::remote::ensure_enabled(&database).map_err(|error| native_error(error.to_string()))?;
        let target = crate::remote::list_targets(&database).map_err(|error| native_error(error.to_string()))?.into_iter().find(|item| item.id == target_id && item.enabled).ok_or_else(|| native_error("远程主机不可用".into()))?;
        bind_remote_target(&target)?;
        crate::remote::import_skill_directory(&target, &tool_id, &source).map_err(|error| native_error(error.to_string()))
    }).await
}

#[tauri::command]
pub async fn set_tool_icon(
    app: AppHandle,
    tool_id: String,
    data_url: Option<String>,
) -> Result<Bootstrap, ApiError> {
    let candidate = data_url
        .clone()
        .map(|data| std::collections::BTreeMap::from([(tool_id.clone(), data)]))
        .unwrap_or_default();
    if !crate::domain::valid_icon_id(&tool_id) || !crate::domain::valid_tool_icons(&candidate) {
        return Err(storage_error(
            "请选择不超过 128 KB 的 PNG、JPEG 或 WebP 图标".into(),
        ));
    }
    database_blocking(&app, move |database| {
        let current = database.preferences().map_err(storage_error)?;
        if data_url.is_some()
            && !current.tool_icons.contains_key(&tool_id)
            && current.tool_icons.len() >= 100
        {
            return Err(storage_error("最多保存 100 个工具图标".into()));
        }
        database
            .update_preferences(|preferences| {
                if let Some(data) = data_url {
                    preferences.tool_icons.insert(tool_id, data);
                } else {
                    preferences.tool_icons.remove(&tool_id);
                }
            })
            .map(Bootstrap::new)
            .map_err(storage_error)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_profiles_are_explicitly_readable_but_never_writable_as_known_tool() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("unknown.db")).unwrap();
        let original = r#"{"id":"future-1","tool":"future_cli","name":"保留方案","version":1,"inheritCommon":false,"files":{"settings":"custom = true"}}"#;
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO native_profiles (id, tool, version, data) VALUES (?1, ?2, 1, ?3)",
                rusqlite::params!["future-1", "future_cli", original],
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        })
        .unwrap();
        let listed = preserved_profiles(&db, "future_cli").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].data["files"]["settings"], "custom = true");
        assert!(preserved_profiles(&db, "codex").is_err());
        assert!(profile::save_registered_profile(
            &db,
            &adapters::Registry::builtins(),
            profile::RegisteredProfile {
                editing: None,
                revision: String::new(),
                id: "future-1".into(),
                tool: "future_cli".into(),
                name: "write denied".into(),
                version: 1,
                inherit_common: false,
                files: std::collections::BTreeMap::new(),
                suppressed: std::collections::BTreeMap::new(),
                connection: None,
                authentication: crate::native::profile::ProfileAuthentication::Native,
                native_credentials: std::collections::BTreeMap::new()
            },
            Some(1)
        )
        .is_err());
        let delete_error = profile::delete_profile(&db, "future-1", 1, "").unwrap_err();
        assert!(
            delete_error.contains("未注册的 CLI 适配器"),
            "{delete_error}"
        );
        let raw: String = db
            .with_connection(|conn| {
                conn.query_row(
                    "SELECT data FROM native_profiles WHERE id = 'future-1'",
                    [],
                    |row| row.get(0),
                )
                .map_err(|error| error.to_string())
            })
            .unwrap();
        assert_eq!(raw, original);
    }

    #[test]
    fn ordinary_workspace_snapshot_never_serializes_a_claude_native_key() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("settings.json");
        let source = include_str!("../../tests/fixtures/native/claude-key-only-settings.json");
        std::fs::write(&path, source).unwrap();
        let file = adapter::NativeFile {
            role: "settings",
            path: path.display().to_string(),
            format: "json",
            writable: true,
            reason: None,
            sensitive: false,
        };
        let snapshot = native_snapshot(&file);
        assert_eq!(snapshot.fingerprint.as_deref(), Some("present"));
        assert!(snapshot.text.is_none());
        assert!(!serde_json::to_string(&snapshot)
            .unwrap()
            .contains("test-only-global-secret"));
        assert!(!serde_json::to_string(&snapshot)
            .unwrap()
            .contains(&transaction::fingerprint(source.as_bytes())));
        // The separate explicit native-editor path can still read the full file.
        assert_eq!(transaction::read_native(&path).unwrap(), source);
    }

}

#[tauri::command]
pub async fn open_external_url(app: AppHandle, url: String) -> Result<(), ApiError> {
    blocking(move || crate::external::open(&app, &url).map_err(native_error)).await
}

#[tauri::command]
pub async fn open_workbench_path(app: AppHandle, session_id: String, path: String, allow_outside: Option<bool>) -> Result<(), ApiError> {
    let allow_outside = allow_outside.unwrap_or(false);
    blocking(move || crate::terminal_paths::open(&app, &session_id, &home()?, &path, allow_outside).map_err(native_error)).await
}

#[tauri::command]
pub fn describe_configuration(
    tool_id: String,
    scope: Scope,
) -> Result<Option<adapters::configuration::ConfigurationDescriptor>, ApiError> {
    crate::native::configuration::describe(&adapters::Registry::builtins(), &tool_id, scope)
        .map_err(native_error)
}
#[tauri::command]
pub async fn open_configuration_draft(
    app: AppHandle,
    profile: RegisteredProfile,
    scope: Scope,
    session_id: String,
) -> Result<crate::native::configuration::ConfigurationDraft, ApiError> {
    database_blocking(&app, move |database| {
        let common =
            profile::get_registered_common(database, &profile.tool).map_err(native_error)?;
        crate::native::configuration::open_with_common(
            &adapters::Registry::builtins(),
            profile,
            common,
            scope,
            session_id,
        )
        .map_err(native_error)
    })
    .await
}
#[tauri::command]
pub async fn edit_configuration_draft(
    app: AppHandle,
    draft: crate::native::configuration::ConfigurationDraft,
    action: adapters::configuration::ConfigurationAction,
) -> Result<crate::native::configuration::ConfigurationDraft, ApiError> {
    draft_blocking(app, move |drafts| {
        let registry = adapters::Registry::builtins();
        if draft.subject.is_some() {
            drafts.edit(&registry, draft, action)
        } else {
            crate::native::configuration::edit(&registry, draft, action)
        }
    })
    .await
}
#[tauri::command]
pub async fn replace_configuration_text(
    app: AppHandle,
    draft: crate::native::configuration::ConfigurationDraft,
    files: std::collections::BTreeMap<String, String>,
) -> Result<crate::native::configuration::ConfigurationDraft, ApiError> {
    draft_blocking(app, move |drafts| {
        let registry = adapters::Registry::builtins();
        if draft.subject.is_some() {
            drafts.raw(&registry, draft, files)
        } else {
            Ok(crate::native::configuration::replace_text(&registry, draft, files))
        }
    })
    .await
}

#[tauri::command]
pub async fn begin_configuration_draft(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    mut request: crate::native::workspace::ConfigurationBeginRequest,
) -> Result<crate::native::configuration::ConfigurationDraft, ApiError> {
    let remote = request.remote_target_id.is_some();
    remote_or_local_blocking(remote, window, operation, crate::remote::operations::Kind::Read, move || {
        let home = home()?;
        let project = checked_project(request.scope, request.project_path.clone())?;
        app.state::<AppState>().with_database(&app, |db| {
            let registry = adapters::Registry::builtins();
            if let Some(target_id) = request.remote_target_id.clone() {
                crate::remote::ensure_enabled(db).map_err(|error| native_error(error.to_string()))?;
                let target = crate::remote::list_targets(db)
                    .map_err(|error| native_error(error.to_string()))?
                    .into_iter()
                    .find(|item| item.id == target_id && item.enabled)
                    .ok_or_else(|| native_error("远程主机不可用".into()))?;
        bind_remote_target(&target)?;
                let store = crate::remote::load_tool_store(&target, &request.tool_id)
                    .map_err(|error| native_error(error.to_string()))?;
                request.remote_files = if request.subject == crate::adapters::configuration::ConfigurationSubject::Current && request.scope == Scope::Project {
                    let project = request.project_path.clone().filter(|path| !path.trim().is_empty()).ok_or_else(|| native_error("请选择项目目录".into()))?;
                    crate::remote::read_scope_native(&target, &request.tool_id, "project", Some(&project)).map_err(|error| native_error(error.to_string()))?
                } else {
                    store.current_files
                };
                request.remote_common = store.common;
                return app.state::<AppState>().workspace.begin(
                    &registry,
                    db,
                    request,
                    None,
                    Vec::new(),
                    None,
                ).map_err(native_error);
            }
            app.state::<AppState>()
                .workspace
                .begin_registered(&registry, db, request, &home, project.as_deref())
                .map_err(native_error)
        })
    })
    .await
}
#[tauri::command]
pub async fn update_configuration_draft(
    app: AppHandle,
    draft: crate::native::configuration::ConfigurationDraft,
    profile: RegisteredProfile,
) -> Result<crate::native::configuration::ConfigurationDraft, ApiError> {
    draft_blocking(app, move |drafts| drafts.update(&adapters::Registry::builtins(), draft, profile)).await
}
#[tauri::command]
pub async fn select_configuration_credential(
    app: AppHandle,
    draft: crate::native::configuration::ConfigurationDraft,
    credential: crate::native::workspace::ConfigurationCredential,
) -> Result<crate::native::configuration::ConfigurationDraft, ApiError> {
    let db = opened_database(&app).await?;
    draft_blocking(app, move |drafts| drafts.select_credential(&adapters::Registry::builtins(), &db, draft, credential)).await
}
#[tauri::command]
pub async fn set_configuration_draft_secret(
    app: AppHandle,
    draft: crate::native::configuration::ConfigurationDraft,
    secret: String,
) -> Result<crate::native::configuration::ConfigurationDraft, ApiError> {
    draft_blocking(app, move |drafts| drafts.set_secret(&adapters::Registry::builtins(), draft, secret)).await
}
#[tauri::command]
pub async fn remove_configuration_draft_secret(
    app: AppHandle,
    draft: crate::native::configuration::ConfigurationDraft,
) -> Result<crate::native::configuration::ConfigurationDraft, ApiError> {
    draft_blocking(app, move |drafts| drafts.remove_secret(&adapters::Registry::builtins(), draft)).await
}
#[tauri::command]
pub async fn reveal_configuration_draft_secret(
    app: AppHandle,
    draft: crate::native::configuration::ConfigurationDraft,
) -> Result<String, ApiError> {
    draft_blocking(app, move |drafts| drafts.reveal_secret(&draft, &AppCredentialStore)).await
}
#[tauri::command]
pub async fn cancel_configuration_draft(
    app: AppHandle,
    session_id: String,
) -> Result<(), ApiError> {
    draft_blocking(app, move |drafts| drafts.cancel(&session_id)).await
}
#[tauri::command]
pub async fn cancel_configuration_requests(
    app: AppHandle,
    draft: crate::native::configuration::ConfigurationDraft,
) -> Result<crate::native::configuration::ConfigurationDraft, ApiError> {
    draft_blocking(app, move |drafts| drafts.cancel_requests(draft)).await
}
#[tauri::command]
pub async fn add_configuration_models(
    app: AppHandle,
    draft: crate::native::configuration::ConfigurationDraft,
    ids: Vec<String>,
) -> Result<crate::native::configuration::ConfigurationDraft, ApiError> {
    draft_blocking(app, move |drafts| drafts.add_models(&adapters::Registry::builtins(), draft, ids)).await
}
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigurationDirectoryResult {
    session_id: String,
    revision: u64,
    request_generation: u64,
    directory: models::ModelDirectory,
}
#[tauri::command]
pub async fn list_configuration_models(
    app: AppHandle,
    draft: crate::native::configuration::ConfigurationDraft,
    force: bool,
    query: String,
) -> Result<ConfigurationDirectoryResult, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            let workspace = &app.state::<AppState>().workspace;
            // Remote and local drafts both ask the provider written in the draft.
            // The secret is the draft lease or the saved connection secret.
            let directory = workspace
                .provider_directory(db, &draft, &AppCredentialStore, force, &query)
                .map_err(native_error)?;
            workspace.finish_request(&draft).map_err(native_error)?;
            Ok(ConfigurationDirectoryResult {
                session_id: draft.session_id,
                revision: draft.revision,
                request_generation: draft.request_generation,
                directory,
            })
        })
    })
    .await
}
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigurationCheckResult {
    session_id: String,
    revision: u64,
    request_generation: u64,
    check: models::ConnectionCheck,
}
#[tauri::command]
pub async fn check_configuration_connection(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    draft: crate::native::configuration::ConfigurationDraft,
    allow_model_request: bool,
) -> Result<ConfigurationCheckResult, ApiError> {
    let remote = draft.remote_target_id.is_some();
    remote_or_local_blocking(remote, window, operation, crate::remote::operations::Kind::Read, move || {
        if let Some(target_id) = draft.remote_target_id.clone() {
            return app.state::<AppState>().with_database(&app, |db| {
                crate::remote::ensure_enabled(db).map_err(|error| native_error(error.to_string()))?;
                let target = crate::remote::list_targets(db).map_err(|error| native_error(error.to_string()))?.into_iter().find(|item| item.id == target_id && item.enabled).ok_or_else(|| native_error("远程主机不可用".into()))?;
        bind_remote_target(&target)?;
                let check = match crate::remote::probe_target(&target) {
                    Ok(_) => models::ConnectionCheck { format: models::CheckStep::new("passed", "远程 CLI 配置格式由所选主机维护"), connectivity: models::CheckStep::new("passed", "SSH 已连接到所选远程主机"), model_request: models::CheckStep::new("skipped", if allow_model_request { "模型请求需由远端 CLI 会话执行，未在本机发起" } else { "未发送模型请求" }) },
                    Err(error) => return Err(native_error(error.to_string())),
                };
                Ok(ConfigurationCheckResult { session_id: draft.session_id, revision: draft.revision, request_generation: draft.request_generation, check })
            });
        }
        let workspace = &app.state::<AppState>().workspace;
        let (mut connection, credential) = workspace
            .request(&draft, &AppCredentialStore)
            .map_err(native_error)?;
        if allow_model_request {
            let actual = draft
                .profile
                .connection
                .as_ref()
                .filter(|actual| {
                    actual.provider_id == connection.provider_id
                        && actual.base_url == connection.base_url
                        && actual.interface_format == connection.interface_format
                        && !actual.model.trim().is_empty()
                })
                .ok_or_else(|| native_error("请明确设置此连接的默认模型后再确认模型请求".into()))?;
            connection.model = actual.model.clone();
        }
        let check = models::test_registered_connection_guarded(
            &adapters::Registry::builtins(),
            &draft.profile.tool,
            &connection,
            &credential,
            allow_model_request,
            || !workspace.is_current(&draft),
        );
        workspace.finish_request(&draft).map_err(native_error)?;
        Ok(ConfigurationCheckResult {
            session_id: draft.session_id,
            revision: draft.revision,
            request_generation: draft.request_generation,
            check,
        })
    })
    .await
}
#[tauri::command]
pub async fn save_configuration_draft(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    draft: crate::native::configuration::ConfigurationDraft,
) -> Result<crate::native::workspace::ConfigurationSaveResult, ApiError> {
    if let Some(target_id) = draft.remote_target_id.clone() {
        let tool_id = draft.profile.tool.clone();
        return remote_blocking(window, operation, crate::remote::operations::Kind::Write, move || {
            app.state::<AppState>().with_database(&app, |db| {
                crate::remote::ensure_enabled(db).map_err(|error| native_error(error.to_string()))?;
                let target = crate::remote::list_targets(db)
                    .map_err(|error| native_error(error.to_string()))?
                    .into_iter()
                    .find(|item| item.id == target_id && item.enabled)
                    .ok_or_else(|| native_error("远程主机不可用".into()))?;
        bind_remote_target(&target)?;
                let mut store = crate::remote::load_tool_store(&target, &tool_id)
                    .map_err(|error| native_error(error.to_string()))?;
                let mut next = draft.clone();
                let registry = adapters::Registry::builtins();
                // The key typed into this draft is written into the remote file
                // by the same adapter writer a local save uses. The CLI reads
                // that file directly. A missing lease must not be saved as a
                // config that looks connected and then returns 401.
                let entered = match app.state::<AppState>().workspace.draft_secret(&draft) {
                    Ok(value) => value,
                    Err(error) => return Err(native_error(error)),
                };
                if entered.is_none()
                    && matches!(
                        draft.credential,
                        Some(crate::native::workspace::ConfigurationCredential::ApiKey {
                            secret_ref: Some(_),
                            remove: false
                        })
                    )
                {
                    return Err(native_error("远程 API 密钥已失效，请重新输入".into()));
                }
                let mut staged_secrets: Option<crate::native::apply::NativeSecrets> = None;
                if let Some(secret) = entered {
                    let secret_ref = match draft.credential.as_ref() {
                        Some(crate::native::workspace::ConfigurationCredential::ApiKey {
                            secret_ref: Some(id),
                            remove: false,
                        }) => id.clone(),
                        _ => return Err(native_error("远程 API 密钥已失效，请重新输入".into())),
                    };
                    let secrets = crate::native::workspace::remote_connection_secrets(
                        &registry,
                        &draft.profile,
                        draft.scope,
                        draft.draft_connection.as_ref(),
                        &secret_ref,
                        &secret,
                    )
                    .map_err(native_error)?;
                    let adapter = registry.get(&tool_id).ok_or_else(|| native_error("适配器未注册".into()))?;
                    for (role, text) in &mut next.profile.files {
                        let kind = adapter.file_kind(role).map_err(native_error)?;
                        *text = secrets.apply_text(role, kind, std::mem::take(text)).map_err(native_error)?;
                    }
                    if let Some(connection) = next.profile.connection.as_mut() {
                        connection.secret_ref = None;
                        connection.auth_env_var = None;
                    }
                    staged_secrets = Some(secrets);
                }
                match draft.subject.unwrap_or(crate::adapters::configuration::ConfigurationSubject::Profile) {
                    crate::adapters::configuration::ConfigurationSubject::Current => {
                        let mut files = app.state::<AppState>().workspace.remote_current_contents(&registry, &draft, &draft.profile.files).map_err(native_error)?;
                        if let (Some(secrets), Some(adapter)) = (&staged_secrets, registry.get(&tool_id)) {
                            for (role, text) in files.iter_mut() {
                                let kind = adapter.file_kind(role).map_err(native_error)?;
                                *text = secrets.apply_text(role, kind, std::mem::take(text)).map_err(native_error)?;
                            }
                        }
                        if draft.scope == Scope::Project {
                            let project = draft.project_path.clone().filter(|path| !path.trim().is_empty()).ok_or_else(|| native_error("请选择项目目录".into()))?;
                            crate::remote::write_scope_native(&target, &tool_id, "project", Some(&project), &files).map_err(|error| native_error(error.to_string()))?;
                        } else {
                            store.current_files = files;
                            crate::remote::save_tool_store(&target, &tool_id, &store).map_err(|error| native_error(error.to_string()))?;
                        }
                        next.revision = next.revision.saturating_add(1);
                        Ok(crate::native::workspace::ConfigurationSaveResult { draft: next, profile: None, common: None, application: None })
                    }
                    crate::adapters::configuration::ConfigurationSubject::Common => {
                        let common = crate::native::profile::RegisteredCommon { tool: tool_id.clone(), version: next.profile.version, revision: next.profile.revision.clone(), files: next.profile.files.clone() };
                        store.common = Some(common.clone());
                        store.current_files = next.profile.files.clone();
                        crate::remote::save_tool_store(&target, &tool_id, &store).map_err(|error| native_error(error.to_string()))?;
                        next.revision = next.revision.saturating_add(1);
                        Ok(crate::native::workspace::ConfigurationSaveResult { draft: next, profile: None, common: Some(common), application: None })
                    }
                    _ => {
                        let mut profile = next.profile.clone();
                        if staged_secrets.is_none() {
                            if !profile.id.is_empty() {
                                if let Some(previous) = store.profiles.iter().find(|item| item.id == profile.id) {
                                    profile.files = crate::native::workspace::preserve_withheld_credentials(&registry, &tool_id, &profile.files, &previous.files).map_err(native_error)?;
                                }
                            }
                            if !store.current_files.is_empty() {
                                profile.files = crate::native::workspace::preserve_withheld_credentials(&registry, &tool_id, &profile.files, &store.current_files).map_err(native_error)?;
                            }
                        }
                        if profile.id.is_empty() { profile.id = format!("remote-{}", uuid::Uuid::new_v4()); }
                        // The value is in the native file. Never persist the
                        // local draft lease ID in the remote metadata store.
                        // Saving a named profile keeps the file in use. Choosing
                        // the profile, or saving the current files, writes it.
                        if let Some(connection) = profile.connection.as_mut() {
                            connection.secret_ref = None;
                        }
                        profile.version = profile.version.saturating_add(1);
                        profile.revision = uuid::Uuid::new_v4().to_string();
                        store.profiles.retain(|item| item.id != profile.id);
                        store.profiles.push(profile.clone());
                        crate::remote::save_tool_store(&target, &tool_id, &store).map_err(|error| native_error(error.to_string()))?;
                        next.revision = next.revision.saturating_add(1);
                        Ok(crate::native::workspace::ConfigurationSaveResult { draft: next, profile: Some(profile), common: None, application: None })
                    }
                }
            })
        }).await;
    }
    let notify = app.clone();
    let tool = draft.profile.tool.clone();
    let result = blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            let registry = adapters::Registry::builtins();
            if draft.subject == Some(adapters::configuration::ConfigurationSubject::Current) {
                let home = home()?;
                let project = checked_project(draft.scope, draft.project_path.clone())?;
                let _context = crate::accounts::selection::enter_bound(
                    db,
                    &home,
                    &draft.profile.tool,
                    draft.scope,
                    project.as_deref(),
                )
                .map_err(native_error)?;
                crate::accounts::selection::validate_expected(
                    &draft.profile.tool,
                    draft.context_id.as_deref(),
                )
                .map_err(native_error)?;
                // The probe already runs the CLI that is being replaced.
                crate::native::maintenance::ensure_current_files_writable(&registry, &draft.profile.tool).map_err(native_error)?;
                let custom = registered_tool_path(db, &draft.profile.tool).map_err(native_error)?;
                let probe = adapter::probe_registered(
                    &registry,
                    &draft.profile.tool,
                    custom.as_deref(),
                    &home,
                    project.as_deref(),
                    draft.scope,
                )
                .map_err(native_error)?;
                if probe.native_writes.state != "supported" {
                    return Err(native_error(probe.native_writes.reason.into()));
                }
                app.state::<AppState>()
                    .workspace
                    .save_current(
                        &registry,
                        db,
                        &AppCredentialStore,
                        draft,
                        &probe.native_files,
                    )
                    .map_err(native_error)
            } else {
                app.state::<AppState>()
                    .workspace
                    .save_database(&registry, db, &AppCredentialStore, draft)
                    .map_err(native_error)
            }
        })
    })
    .await?;
    let _ = notify.emit("cliora:bindings-changed", tool);
    Ok(result)
}
#[tauri::command]
pub async fn common_influence(
    app: AppHandle,
    tool_id: String,
) -> Result<crate::native::workspace::CommonInfluence, ApiError> {
    database_blocking(&app, move |db| {
        crate::native::workspace::common_influence(db, &tool_id).map_err(native_error)
    })
    .await
}
#[tauri::command]
pub async fn apply_common_configuration(
    app: AppHandle,
    common: RegisteredCommon,
    targets: Vec<crate::native::workspace::CommonInfluenceTarget>,
) -> Result<Vec<crate::native::workspace::CommonApplicationResult>, ApiError> {
    let notify = app.clone();
    let tool = common.tool.clone();
    let result = blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::native::workspace::apply_common(
                &adapters::Registry::builtins(),
                db,
                &common,
                &targets,
                |target, profile, binding| {
                    let registry = adapters::Registry::builtins();
                    let home = home().map_err(|error| error.message)?;
                    let project = checked_project(target.scope, target.project_path.clone())
                        .map_err(|error| error.message)?;
                    crate::accounts::validate_reapply_profile(
                        db,
                        profile,
                        target.scope,
                        project.as_deref(),
                    )?;
                    let _context = crate::accounts::selection::enter(
                        crate::accounts::selection::for_profile(db, &home, profile)?,
                    );
                    crate::accounts::selection::validate_expected(
                        &common.tool,
                        target.context_id.as_deref(),
                    )?;
                    crate::native::maintenance::ensure_not_replacing(&registry, &common.tool)?;
                    let custom = registered_tool_path(db, &common.tool)?;
                    let probe = adapter::probe_registered(
                        &registry,
                        &common.tool,
                        custom.as_deref(),
                        &home,
                        project.as_deref(),
                        target.scope,
                    )?;
                    if probe.native_writes.state != "supported" {
                        return Err(probe.native_writes.reason.into());
                    }
                    apply::apply_registered_validated_expected(
                        &registry,
                        db,
                        &AppCredentialStore,
                        profile,
                        Some(&common),
                        &probe.native_files,
                        &apply::scope_key(target.scope, project.as_deref())?,
                        target.scope,
                        binding,
                    )
                },
            )
            .map_err(native_error)
        })
    })
    .await?;
    let _ = notify.emit("cliora:bindings-changed", tool);
    Ok(result)
}

#[tauri::command]
pub async fn compare_configuration_current(
    app: AppHandle,
    draft: crate::native::configuration::ConfigurationDraft,
) -> Result<crate::native::workspace::ConfigurationCurrentComparison, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            let home = home()?;
            let project = checked_project(draft.scope, draft.project_path.clone())?;
            let _context = crate::accounts::selection::enter_bound(
                db,
                &home,
                &draft.profile.tool,
                draft.scope,
                project.as_deref(),
            )
            .map_err(native_error)?;
            app.state::<AppState>()
                .workspace
                .compare_current(&adapters::Registry::builtins(), draft)
                .map_err(native_error)
        })
    })
    .await
}
#[tauri::command]
pub async fn rebase_configuration_current(
    app: AppHandle,
    draft: crate::native::configuration::ConfigurationDraft,
    comparison_id: String,
    files: std::collections::BTreeMap<String, String>,
) -> Result<crate::native::configuration::ConfigurationDraft, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            let home = home()?;
            let project = checked_project(draft.scope, draft.project_path.clone())?;
            let _context = crate::accounts::selection::enter_bound(
                db,
                &home,
                &draft.profile.tool,
                draft.scope,
                project.as_deref(),
            )
            .map_err(native_error)?;
            app.state::<AppState>()
                .workspace
                .rebase_current(&adapters::Registry::builtins(), draft, comparison_id, files)
                .map_err(native_error)
        })
    })
    .await
}
#[tauri::command]
pub async fn preview_configuration_backup(
    app: AppHandle,
    draft: crate::native::configuration::ConfigurationDraft,
    role: String,
    transaction_id: String,
) -> Result<crate::native::workspace::ConfigurationBackupPreview, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            let home = home()?;
            let project = checked_project(draft.scope, draft.project_path.clone())?;
            let _context = crate::accounts::selection::enter_bound(
                db,
                &home,
                &draft.profile.tool,
                draft.scope,
                project.as_deref(),
            )
            .map_err(native_error)?;
            app.state::<AppState>()
                .workspace
                .preview_backup(
                    &adapters::Registry::builtins(),
                    db,
                    &AppCredentialStore,
                    draft,
                    role,
                    transaction_id,
                )
                .map_err(native_error)
        })
    })
    .await
}
#[tauri::command]
pub async fn restore_configuration_backup(
    app: AppHandle,
    draft: crate::native::configuration::ConfigurationDraft,
    role: String,
    transaction_id: String,
) -> Result<crate::native::workspace::ConfigurationSaveResult, ApiError> {
    let notify = app.clone();
    let tool = draft.profile.tool.clone();
    let result = blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            let home = home()?;
            let project = checked_project(draft.scope, draft.project_path.clone())?;
            let _context = crate::accounts::selection::enter_bound(
                db,
                &home,
                &draft.profile.tool,
                draft.scope,
                project.as_deref(),
            )
            .map_err(native_error)?;
            app.state::<AppState>()
                .workspace
                .restore_backup(
                    &adapters::Registry::builtins(),
                    db,
                    &AppCredentialStore,
                    draft,
                    role,
                    transaction_id,
                )
                .map_err(native_error)
        })
    })
    .await?;
    let _ = notify.emit("cliora:bindings-changed", tool);
    Ok(result)
}

// Business workspaces never replace directory-scoped native configuration records.
#[tauri::command]
pub async fn list_business_workspaces(
    app: AppHandle,
) -> Result<Vec<crate::workspaces::Workspace>, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::workspaces::list(
                db,
                &crate::workspaces::local_host_id().map_err(native_error)?,
            )
            .map_err(native_error)
        })
    })
    .await
}
#[tauri::command]
pub async fn create_business_workspace(
    app: AppHandle,
    name: String,
) -> Result<crate::workspaces::Workspace, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::workspaces::create(
                db,
                &crate::workspaces::local_host_id().map_err(native_error)?,
                &name,
            )
            .map_err(native_error)
        })
    })
    .await
}
#[tauri::command]
pub async fn rename_business_workspace(
    app: AppHandle,
    workspace_id: String,
    name: String,
    expected_version: u64,
) -> Result<crate::workspaces::Workspace, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::workspaces::rename(
                db,
                &crate::workspaces::local_host_id().map_err(native_error)?,
                &workspace_id,
                &name,
                expected_version,
            )
            .map_err(native_error)
        })
    })
    .await
}
#[tauri::command]
pub async fn delete_business_workspace(app: AppHandle, workspace_id: String) -> Result<(), ApiError> {
    blocking(move || {
        app.state::<AppState>()
            .with_database(&app, |db| crate::workspaces::delete(db, &workspace_id).map_err(native_error))
    })
    .await
}
#[tauri::command]
pub async fn scan_workspace_repositories(
    paths: Vec<String>,
    operation_id: String,
    recursive: bool,
) -> Result<crate::workspaces::ScanResult, ApiError> {
    blocking(move || {
        crate::workspaces::scan(&paths, &operation_id, recursive).map_err(native_error)
    })
    .await
}
#[tauri::command]
pub fn cancel_workspace_scan(operation_id: String) {
    crate::workspaces::cancel_scan(&operation_id);
}
#[tauri::command]
pub async fn add_workspace_repositories(
    app: AppHandle,
    workspace_id: String,
    paths: Vec<String>,
    expected_version: u64,
) -> Result<Vec<crate::workspaces::MemberResult>, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::workspaces::add_paths(
                db,
                &crate::workspaces::local_host_id().map_err(native_error)?,
                &workspace_id,
                &paths,
                expected_version,
            )
            .map_err(native_error)
        })
    })
    .await
}
#[tauri::command]
pub async fn remove_workspace_repository(
    app: AppHandle,
    workspace_id: String,
    repository_id: String,
    expected_version: u64,
) -> Result<crate::workspaces::Workspace, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::workspaces::remove_member(
                db,
                &crate::workspaces::local_host_id().map_err(native_error)?,
                &workspace_id,
                &repository_id,
                expected_version,
            )
            .map_err(native_error)
        })
    })
    .await
}
#[tauri::command]
pub async fn favorite_workspace_repository(
    app: AppHandle,
    workspace_id: String,
    repository_id: String,
    favorite: bool,
) -> Result<crate::workspaces::Workspace, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::workspaces::favorite(
                db,
                &crate::workspaces::local_host_id().map_err(native_error)?,
                &workspace_id,
                &repository_id,
                favorite,
            )
            .map_err(native_error)
        })
    })
    .await
}
#[tauri::command]
pub async fn relink_workspace_repository(
    app: AppHandle,
    workspace_id: String,
    repository_id: String,
    path: String,
    expected_version: u64,
) -> Result<crate::workspaces::Workspace, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::workspaces::relink(
                db,
                &crate::workspaces::local_host_id().map_err(native_error)?,
                &workspace_id,
                &repository_id,
                &path,
                expected_version,
            )
            .map_err(native_error)
        })
    })
    .await
}
#[tauri::command]
pub async fn preview_workspace_manifest(
    app: AppHandle,
    path: String,
) -> Result<crate::workspaces::ManifestPreview, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::workspaces::preview_manifest(db, &path).map_err(native_error)
        })
    })
    .await
}
#[tauri::command]
pub async fn attach_workspace_manifest(
    app: AppHandle,
    path: String,
    expected_digest: String,
    replace: bool,
) -> Result<crate::workspaces::Workspace, ApiError> {
    let notify = app.clone();
    let result = blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::workspaces::attach_manifest(
                db,
                &crate::workspaces::local_host_id().map_err(native_error)?,
                &path,
                &expected_digest,
                replace,
            )
            .map_err(native_error)
        })
    })
    .await?;
    let _ = notify.emit("cliora:workspaces-changed", &result.id);
    Ok(result)
}
#[tauri::command]
pub async fn export_workspace_manifest(
    app: AppHandle,
    workspace_id: String,
    path: String,
    expected_version: u64,
) -> Result<crate::workspaces::Workspace, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::workspaces::export_manifest(
                db,
                &crate::workspaces::local_host_id().map_err(native_error)?,
                &workspace_id,
                &path,
                expected_version,
            )
            .map_err(native_error)
        })
    })
    .await
}
#[tauri::command]
pub async fn refresh_workspace_manifest(
    app: AppHandle,
    workspace_id: String,
) -> Result<crate::workspaces::Workspace, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::workspaces::refresh_manifest(
                db,
                &crate::workspaces::local_host_id().map_err(native_error)?,
                &workspace_id,
            )
            .map_err(native_error)
        })
    })
    .await
}
#[tauri::command]
pub async fn list_workspace_session_contexts(
    app: AppHandle,
) -> Result<Vec<crate::workspaces::SessionContext>, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::workspaces::session_contexts(db).map_err(native_error)
        })
    })
    .await
}
#[tauri::command]
pub async fn launch_workspace_cli(
    app: AppHandle,
    workspace_id: String,
    repository_id: String,
    mut request: launch::LaunchEnvelope,
) -> Result<launch::LaunchResult, ApiError> {
    blocking(move || {
        if request.request.session_id.is_some() {
            return Err(native_error(
                "请从原会话恢复入口继续，不能将历史会话迁到所选仓库".into(),
            ));
        }

        let host = crate::workspaces::local_host_id().map_err(native_error)?;
        let (project, directory) = app.state::<AppState>().with_database(&app, |db| {
            crate::workspaces::prepare_launch(
                db,
                &host,
                &workspace_id,
                &repository_id,
                request.request.directory.as_deref(),
            )
            .map_err(native_error)
        })?;
        request.request.project_id = Some(project);
        request.request.directory = Some(directory.clone());
        let mut result = launch_now(&app, request)?;
        if let Some(id) = &result.session_id {
            let actual = workbench_local_directory(id)
                .ok()
                .flatten()
                .and_then(|p| p.to_str().map(str::to_owned))
                .unwrap_or(directory);
            let context = crate::workspaces::SessionContext {
                session_id: id.clone(),
                workspace_id,
                repository_id,
                host_id: host,
                directory: actual,
            };
            if let Err(error) = app.state::<AppState>().with_database(&app, |db| {
                crate::workspaces::remember_session(db, &context).map_err(native_error)
            }) {
                result
                    .warnings
                    .push(format!("会话已启动，项目归属未保存：{}", error.message));
            }
        }
        let _ = app.emit("cliora:workspaces-changed", "session");
        Ok(result)
    })
    .await
}
#[tauri::command]
pub async fn preview_workspace_link(
    app: AppHandle,
    url: String,
) -> Result<crate::workspaces::ManifestPreview, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            crate::workspaces::preview_link(db, &url).map_err(native_error)
        })
    })
    .await
}

// Prompt APIs keep business scope distinct from the legacy rule/configuration directory scope.
fn prepare_prompt_context(_db: &Database) -> Result<(), ApiError> {
    // Launch directories are no longer seeded as business projects; prompt scopes resolve
    // through the mappings that already exist, and unmapped legacy scopes stay unresolved.
    Ok(())
}
#[tauri::command]
pub async fn query_prompts(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    target_id: Option<String>,
    query: crate::prompts::PromptQuery,
) -> Result<crate::prompts::PromptPage, ApiError> {
    let (db, target) = opened_database_and_target(&app, target_id.as_deref()).await?;
    if let Some(target) = &target {
        bind_remote_target(target)?;
    }
    remote_blocking(
        window,
        operation,
        crate::remote::operations::Kind::Read,
        move || {
            crate::prompts::validate_query_context(&db, &query).map_err(native_error)?;
            if let Some(target) = target {
                let usage = crate::prompts::usage(&db, &crate::remote::prompts::namespace(&target))
                    .map_err(native_error)?;
                crate::remote::prompts::query(&target, &query, &usage)
                    .map_err(|e| native_error(e.to_string()))
            } else {
                prepare_prompt_context(&db)?;
                crate::prompts::query(&db, &query).map_err(native_error)
            }
        },
    )
    .await
}
#[tauri::command]
pub async fn get_prompt(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    target_id: Option<String>,
    id: String,
    expected_version: Option<u64>,
) -> Result<crate::prompts::PromptDocument, ApiError> {
    let (db, target) = opened_database_and_target(&app, target_id.as_deref()).await?;
    if let Some(target) = &target {
        bind_remote_target(target)?;
    }
    remote_blocking(
        window,
        operation,
        crate::remote::operations::Kind::Read,
        move || {
            if let Some(target) = target {
                crate::remote::prompts::get(&target, &id, expected_version)
                    .map_err(|e| native_error(e.to_string()))
            } else {
                prepare_prompt_context(&db)?;
                crate::prompts::get(&db, &id, expected_version).map_err(native_error)
            }
        },
    )
    .await
}
#[tauri::command]
pub async fn save_prompt(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    target_id: Option<String>,
    draft: crate::prompts::PromptDraft,
) -> Result<crate::prompts::PromptDocument, ApiError> {
    let (db, target) = opened_database_and_target(&app, target_id.as_deref()).await?;
    if let Some(target) = &target {
        bind_remote_target(target)?;
    }
    remote_blocking(
        window,
        operation,
        crate::remote::operations::Kind::Write,
        move || {
            if let Some(target) = target {
                let item_id = uuid::Uuid::new_v4().to_string();
                let batch = crate::prompts::PromptBatch {
                    operation_id: uuid::Uuid::new_v4().to_string(),
                    items: vec![crate::prompts::BatchItem {
                        item_id: item_id.clone(),
                        action: if draft.id.is_some() {
                            crate::prompts::BatchAction::Replace
                        } else {
                            crate::prompts::BatchAction::Create
                        },
                        draft,
                    }],
                };
                let result = crate::remote::prompts::apply_batch(&target, &db, &batch)
                    .map_err(|e| native_error(e.to_string()))?;
                let item = &result.items[0];
                if let Some(error) = &item.error {
                    return Err(native_error(error.clone()));
                }
                crate::remote::prompts::get(
                    &target,
                    item.id.as_deref().unwrap_or(&item_id),
                    item.version,
                )
                .map_err(|e| native_error(e.to_string()))
            } else {
                prepare_prompt_context(&db)?;
                crate::prompts::save(&db, &draft).map_err(native_error)
            }
        },
    )
    .await
}
#[tauri::command]
pub async fn apply_prompt_batch(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    target_id: Option<String>,
    batch: crate::prompts::PromptBatch,
) -> Result<crate::prompts::BatchResult, ApiError> {
    let (db, target) = opened_database_and_target(&app, target_id.as_deref()).await?;
    if let Some(target) = &target {
        bind_remote_target(target)?;
    }
    remote_blocking(
        window,
        operation,
        crate::remote::operations::Kind::Write,
        move || {
            if let Some(target) = target {
                crate::remote::prompts::apply_batch(&target, &db, &batch)
                    .map_err(|e| native_error(e.to_string()))
            } else {
                prepare_prompt_context(&db)?;
                crate::prompts::apply_batch(&db, &batch).map_err(native_error)
            }
        },
    )
    .await
}
#[tauri::command]
pub async fn preview_prompt_import(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    target_id: Option<String>,
    input: crate::prompts::ImportInput,
) -> Result<crate::prompts::ImportPreview, ApiError> {
    let (db, target) = opened_database_and_target(&app, target_id.as_deref()).await?;
    if let Some(target) = &target {
        bind_remote_target(target)?;
    }
    remote_blocking(
        window,
        operation,
        crate::remote::operations::Kind::Read,
        move || {
            let existing = if let Some(target) = target {
                crate::remote::prompts::list(&target).map_err(|e| native_error(e.to_string()))?
            } else {
                prepare_prompt_context(&db)?;
                crate::prompts::all_documents(&db).map_err(native_error)?
            };
            let mut preview =
                crate::prompts::preview_import(input, &existing).map_err(native_error)?;
            for row in &mut preview.rows {
                if row.error.is_none() {
                    row.error = crate::prompts::validate_draft_scope(&db, &row.item.draft).err();
                }
            }
            Ok(preview)
        },
    )
    .await
}
#[tauri::command]
pub async fn delete_prompt(
    window: tauri::WebviewWindow,
    operation: Option<crate::remote::operations::Request>,
    app: AppHandle,
    target_id: Option<String>,
    id: String,
    expected_version: u64,
) -> Result<(), ApiError> {
    let (db, target) = opened_database_and_target(&app, target_id.as_deref()).await?;
    if let Some(target) = &target {
        bind_remote_target(target)?;
    }
    remote_blocking(
        window,
        operation,
        crate::remote::operations::Kind::Write,
        move || {
            if let Some(target) = target {
                crate::remote::prompts::delete(&target, &id, expected_version)
                    .map_err(|e| native_error(e.to_string()))
            } else {
                crate::prompts::get(&db, &id, Some(expected_version)).map_err(native_error)?;
                crate::library::delete(&db, &id, expected_version).map_err(native_error)
            }
        },
    )
    .await
}
#[tauri::command]
pub async fn record_prompt_usage(
    app: AppHandle,
    target_id: Option<String>,
    id: String,
    favorite: Option<bool>,
    used: bool,
) -> Result<(), ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        let host = if let Some(id) = target_id {
            crate::remote::prompts::namespace(&enabled_target(&db, &id)?)
        } else {
            "local".into()
        };
        crate::prompts::record_usage(&db, &host, &id, favorite, used).map_err(native_error)
    })
    .await
}

// Prompt secrets are local-only: metadata and reference status never travel with a
// remote target, and the value enters the native credential store only.
#[tauri::command]
pub async fn query_env_groups(
    app: AppHandle,
    query: Option<crate::env_vars::EnvGroupQuery>,
) -> Result<crate::env_vars::EnvGroupPage, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::env_vars::query(&db, &AppCredentialStore, &query.unwrap_or_default())
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn get_env_group(
    app: AppHandle,
    id: String,
    expected_version: Option<u64>,
) -> Result<crate::env_vars::EnvGroupDocument, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::env_vars::get(&db, &AppCredentialStore, &id, expected_version)
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn save_env_group(
    app: AppHandle,
    draft: crate::env_vars::EnvGroupDraft,
) -> Result<crate::env_vars::EnvGroupDocument, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::env_vars::save_with_scope_hook(
            &db,
            &AppCredentialStore,
            &draft,
            crate::portable::sync::remember_env_group_scope,
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn delete_env_group(
    app: AppHandle,
    id: String,
    expected_version: Option<u64>,
) -> Result<(), ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::env_vars::delete(&db, &AppCredentialStore, &id, expected_version)
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn record_env_group_usage(
    app: AppHandle,
    id: String,
    favorite: Option<bool>,
    used: Option<bool>,
) -> Result<(), ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::env_vars::record_usage(&db, "local", &id, favorite, used.unwrap_or(false))
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn set_env_group_auto_attach(
    app: AppHandle,
    id: String,
    auto_attach: bool,
) -> Result<crate::env_vars::EnvGroupDocument, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::env_vars::set_auto_attach(&db, &AppCredentialStore, &id, auto_attach)
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn reveal_env_group_secret(
    app: AppHandle,
    id: String,
    key: String,
) -> Result<String, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::env_vars::reveal_secret(&db, &AppCredentialStore, &id, &key).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn list_prompt_secrets(
    app: AppHandle,
) -> Result<Vec<crate::secrets::PromptSecret>, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::secrets::list(&db, &AppCredentialStore).map_err(native_error)
    })
    .await
}
#[tauri::command]
pub async fn list_prompt_secret_page(app: AppHandle, search: String, offset: u32, references: String) -> Result<crate::secrets::store::SecretPage, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::secrets::store::page(&db, &AppCredentialStore, &search, offset, &references).map_err(native_error)
    }).await
}

#[tauri::command]
pub async fn create_prompt_secret(
    app: AppHandle,
    alias: String,
    value: String,
    reference_id: Option<String>,
) -> Result<crate::secrets::PromptSecret, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::secrets::store::create_local(&db, &AppCredentialStore, &alias, &value, reference_id.as_deref()).map_err(native_error)
    })
    .await
}
#[tauri::command]
pub async fn rename_prompt_secret(
    app: AppHandle,
    id: String,
    expected_version: u64,
    alias: String,
) -> Result<crate::secrets::PromptSecret, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::secrets::rename(&db, &AppCredentialStore, &id, expected_version, &alias)
            .map_err(native_error)
    })
    .await
}
#[tauri::command]
pub async fn update_prompt_secret_value(
    app: AppHandle,
    id: String,
    expected_version: u64,
    value: String,
) -> Result<crate::secrets::PromptSecret, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::secrets::update_value(&db, &AppCredentialStore, &id, expected_version, &value)
            .map_err(native_error)
    })
    .await
}
#[tauri::command]
pub async fn delete_prompt_secret(
    app: AppHandle,
    id: String,
    expected_version: u64,
) -> Result<(), ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::secrets::delete(&db, &AppCredentialStore, &id, expected_version)
            .map_err(native_error)
    })
    .await
}
#[tauri::command]
pub async fn resolve_prompt_secret_references(
    app: AppHandle,
    body: String,
) -> Result<Vec<crate::secrets::PromptSecretReference>, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::secrets::resolve(&db, &AppCredentialStore, &body).map_err(native_error)
    })
    .await
}

// The secret broker owns every decision for controlled use and raw reads. These
// commands only manage the local registry (executors, installations, grants) and
// answer an approval that the broker created; none of them returns a value.

/// Forwards a read approval to the application's own confirmation host. Only the
/// alias, the request source and the risk notice reach the window.
pub struct TauriApprovals {
    pub app: AppHandle,
}

impl crate::secrets::approval::Host for TauriApprovals {
    fn ask(&self, prompt: &crate::secrets::approval::Prompt) -> Result<(), String> {
        if self.app.get_webview_window("main").is_none() {
            return Err("确认窗口不可用".into());
        }
        // A request nobody can see must not silently expire as an approval.
        crate::tray::show_main(&self.app);
        self.app
            .emit("cliora:secret-approval-request", prompt)
            .map_err(|_| "无法显示确认请求".to_string())
    }
}

/// Runs one IPC request against the shared database and credential store.
pub struct SecretBrokerHandler {
    pub app: AppHandle,
}

impl crate::secrets::ipc::Handler for SecretBrokerHandler {
    fn confirm_read_identity(&self, installation: &str, adapter: &str, thread: uuid::Uuid, metadata: &serde_json::Value) -> bool {
        self.app.state::<AppState>().with_database(&self.app, |db| {
            Ok(crate::secrets::broker::confirm_read_identity(db, installation, adapter, thread, metadata))
        }).unwrap_or(false)
    }

    fn handle_confirmed_read(
        &self, request: crate::secrets::ipc::Request, confirmation: crate::secrets::ipc::ReadConfirmation,
        cancel: &std::sync::atomic::AtomicBool,
    ) -> crate::secrets::ipc::Response {
        use crate::secrets::{audit, broker, ipc};
        let approvals = TauriApprovals { app: self.app.clone() };
        self.app.state::<AppState>().with_database(&self.app, |db| {
            Ok(broker::read_request_with_identity(db, &AppCredentialStore, &approvals, &request, Some(&confirmation), cancel))
        }).unwrap_or_else(|_| ipc::Response::failure(audit::code::STORAGE_FAILED, "本机秘密数据暂时不可用"))
    }

    fn handle(
        &self,
        request: crate::secrets::ipc::Request,
        cancel: &std::sync::atomic::AtomicBool,
    ) -> crate::secrets::ipc::Response {
        use crate::secrets::{broker, ipc};
        let approvals = TauriApprovals { app: self.app.clone() };
        let outcome = self
            .app
            .state::<AppState>()
            .with_database(&self.app, |db| {
                Ok(match request.operation {
                    ipc::Operation::List => broker::list(db, &AppCredentialStore, &request.installation),
                    ipc::Operation::Use => match (request.secret_id.as_deref(), request.executor_id.as_deref()) {
                        (Some(secret_id), Some(executor_id)) => broker::use_secret(
                            db,
                            &AppCredentialStore,
                            &request.installation,
                            secret_id,
                            executor_id,
                            cancel,
                        ),
                        _ => ipc::Response::failure(
                            crate::secrets::audit::code::INVALID_REQUEST,
                            "use 需要 secretId 和 executorId",
                        ),
                    },
                    ipc::Operation::Read => broker::read_request(db, &AppCredentialStore, &approvals, &request, cancel),
                })
            })
            .unwrap_or_else(|_| {
                ipc::Response::failure(crate::secrets::audit::code::STORAGE_FAILED, "本机秘密数据暂时不可用")
            });
        outcome
    }
}

/// Starts the broker for this user session and keeps it for the app lifetime.
pub(crate) fn start_secret_broker(app: &AppHandle) {
    let handler = std::sync::Arc::new(SecretBrokerHandler { app: app.clone() });
    let started = crate::secrets::ipc::serve(handler);
    match started {
        Ok(broker) => {
            crate::secrets::ipc::record_start(Ok(()));
            app.state::<AppState>().hold_broker(broker);
        }
        Err(error) => {
            // Keeping the window usable is more important than failing startup: the
            // helper reports the proxy as offline and no value is served.
            crate::secrets::ipc::record_start(Err(error.clone()));
            eprintln!("秘密代理未启动：{error}");
        }
    }
}

#[tauri::command]
pub async fn list_secret_executors(
    app: AppHandle,
) -> Result<Vec<crate::secrets::executor::SecretExecutor>, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::secrets::executor::list(&db).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn save_secret_executor(
    app: AppHandle,
    executor: crate::secrets::executor::NewExecutor,
) -> Result<crate::secrets::executor::SecretExecutor, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::secrets::executor::register(&db, executor).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn delete_secret_executor(app: AppHandle, id: String) -> Result<(), ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::secrets::executor::remove(&db, &id).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn list_secret_installations(
    app: AppHandle,
) -> Result<Vec<crate::secrets::broker::Installation>, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::secrets::broker::list_installations(&db).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn create_secret_installation(
    app: AppHandle,
    label: String,
    kind: crate::secrets::broker::Kind,
    target_id: Option<String>,
) -> Result<crate::secrets::broker::Installation, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::secrets::broker::create_installation(&db, &label, kind, target_id.as_deref())
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn revoke_secret_installation(app: AppHandle, id: String) -> Result<(), ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::secrets::broker::revoke_installation(&db, &id).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn restore_cli_installation(app: AppHandle, id: String) -> Result<(), ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::secrets::broker::restore_cli_installation(&db, &id).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn delete_cli_installation(app: AppHandle, id: String) -> Result<(), ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::secrets::broker::delete_cli_installation(&db, &id).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn list_secret_grants(
    app: AppHandle,
    secret_id: Option<String>,
) -> Result<Vec<crate::secrets::broker::Grant>, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::secrets::broker::grants_for_secret(&db, secret_id.as_deref()).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn set_secret_direct_read(app: AppHandle, secret_id: String, enabled: bool) -> Result<(), ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::secrets::broker::set_direct_read(&db, &secret_id, enabled).map_err(native_error)
    }).await
}

#[tauri::command]
pub async fn grant_secret_usage(
    app: AppHandle,
    installation_id: String,
    secret_id: String,
    executor_id: String,
) -> Result<(), ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::secrets::broker::grant(&db, &installation_id, &secret_id, &executor_id)
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn revoke_secret_usage(
    app: AppHandle,
    installation_id: String,
    secret_id: String,
    executor_id: String,
) -> Result<(), ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::secrets::broker::revoke_grant(&db, &installation_id, &secret_id, &executor_id)
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub fn secret_broker_status() -> crate::secrets::broker::BrokerStatus {
    crate::secrets::broker::status()
}

/// Answers one read approval with its id. The window never learns which secret it
/// authorized beyond the alias it already showed, and a repeated answer finds no
/// pending request.
#[tauri::command]
pub async fn answer_prompt_secret_approval(approval_id: String, accepted: bool, remember_session: Option<bool>) -> Result<(), ApiError> {
    blocking(move || crate::secrets::approval::answer_scoped(&approval_id, accepted, remember_session.unwrap_or(false)).map_err(native_error)).await
}

#[tauri::command]
pub async fn list_secret_audit(app: AppHandle, limit: u32) -> Result<Vec<crate::secrets::audit::Entry>, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::secrets::audit::list(&db, limit).map_err(native_error)
    })
    .await
}

/// Non-secret facts a command description needs: the running executable and the
/// installation it belongs to. The value and the secret text never appear here.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretCliContext {
    pub executable: String,
    pub entry: String,
}

#[tauri::command]
pub async fn secret_cli_context() -> Result<SecretCliContext, ApiError> {
    let executable = std::env::current_exe()
        .map_err(|_| native_error("无法定位栖点可执行文件".into()))?
        .to_string_lossy()
        .into_owned();
    Ok(SecretCliContext {
        executable,
        entry: crate::secrets::cli::CLI_ARGUMENT.into(),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptAccessOptions {
    reference_aliases: std::collections::BTreeMap<String, String>,
    direct_reads: Vec<crate::secrets::broker::DirectRead>,
    cli: SecretCliContext,
    installations: Vec<crate::secrets::broker::Installation>,
    executors: Vec<crate::secrets::executor::SecretExecutor>,
    grants: Vec<crate::secrets::broker::Grant>,
    available_programs: Vec<&'static str>,
    confirm_with: Option<String>,
}

#[tauri::command]
pub async fn secret_access_options(app: AppHandle, secret_id: Option<String>, references: Option<String>, tool_id: Option<String>) -> Result<ScriptAccessOptions, ApiError> {
    let cli = secret_cli_context().await?;
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        let installations = crate::secrets::broker::list_installations(&db).map_err(native_error)?;
        let registry = crate::adapters::Registry::builtins();
        let confirm_with = tool_id.filter(|id| {
            registry.get(id).and_then(|adapter| adapter.secret_shell_identity_environment()).is_some()
                && installations.iter().any(|connection| {
                    connection.kind == crate::secrets::broker::Kind::Mcp && !connection.revoked
                        && connection.target_id.as_deref() == Some(id.as_str())
                })
        });
        Ok(ScriptAccessOptions {
            reference_aliases: crate::secrets::store::reference_aliases(&db, references.as_deref().unwrap_or_default()).map_err(native_error)?,
            direct_reads: crate::secrets::broker::direct_reads(&db, secret_id.as_deref()).map_err(native_error)?,
            cli,
            installations,
            executors: crate::secrets::executor::list(&db).map_err(native_error)?,
            grants: crate::secrets::broker::grants_for_secret(&db, secret_id.as_deref()).map_err(native_error)?,
            available_programs: ["node", "gh"].into_iter().filter(|name| crate::secrets::executor::preset_available(name)).collect(),
            confirm_with,
        })
    }).await
}

// The secret MCP entry is per target and installed by the shared MCP preview,
// commit and compare-and-swap flow. Placement comes from the native files and
// protocol health from an actual helper probe; neither is inferred from the other.

#[tauri::command]
pub async fn secret_mcp_status(
    app: AppHandle,
    target: crate::secrets::mcp::SecretMcpTarget,
) -> Result<crate::secrets::mcp::SecretMcpState, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        let registry = crate::adapters::Registry::builtins();
        crate::secrets::mcp::status(&db, &registry, &home()?, &target).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn set_secret_mcp_enabled(
    app: AppHandle,
    target: crate::secrets::mcp::SecretMcpTarget,
    enabled: bool,
) -> Result<crate::secrets::mcp::SecretMcpState, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        let registry = crate::adapters::Registry::builtins();
        let home = home()?;
        crate::secrets::mcp::set_enabled(&db, &AppCredentialStore, &registry, &home, &target, enabled)
            .map_err(native_error)
    })
    .await
}

/// Spawns the distributed helper and asks it for `initialize` and `tools/list`.
/// The state returned afterwards still separates placement from protocol health.
#[tauri::command]
pub async fn check_secret_mcp_health(
    app: AppHandle,
    target: crate::secrets::mcp::SecretMcpTarget,
) -> Result<crate::secrets::mcp::SecretMcpState, ApiError> {
    let state = secret_mcp_status(app.clone(), target.clone()).await?;
    let Some(installation_id) = state.installation_id.as_deref().filter(|_| state.can_check) else {
        return Ok(state);
    };
    crate::secrets::mcp::verify(&target.tool_id, installation_id).await;
    secret_mcp_status(app, target).await
}

/// Revokes this target's installation so a reconnect starts without the grants of
/// the old one. The native entry stays until it is disabled or rewritten.
#[tauri::command]
pub async fn revoke_secret_mcp_installation(
    app: AppHandle,
    target: crate::secrets::mcp::SecretMcpTarget,
) -> Result<crate::secrets::mcp::SecretMcpState, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        let registry = crate::adapters::Registry::builtins();
        crate::secrets::mcp::revoke(&db, &registry, &home()?, &target).map_err(native_error)
    })
    .await
}

// --- Mobile Remote Control desktop Settings & PTY width sync commands (R1–R10) ---

#[tauri::command]
pub async fn mobile_remote_status(
    app: AppHandle,
) -> Result<crate::mobile_remote::MobileRemoteStatus, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::mobile_remote::get_status(&db).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn mobile_remote_update_config(
    app: AppHandle,
    update: crate::mobile_remote::storage::MobileRemoteConfigUpdate,
) -> Result<crate::mobile_remote::MobileRemoteStatus, ApiError> {
    let db = opened_database(&app).await?;
    crate::mobile_remote::update_config(db, Some(app), update)
        .await
        .map_err(native_error)
}

#[tauri::command]
pub async fn mobile_remote_reconnect_relay(
    app: AppHandle,
) -> Result<crate::mobile_remote::MobileRemoteStatus, ApiError> {
    let db = opened_database(&app).await?;
    crate::mobile_remote::reconnect_relay(db, Some(app))
        .await
        .map_err(native_error)
}

#[tauri::command]
pub async fn mobile_remote_issue_pairing_ticket(
    app: AppHandle,
    ttl_seconds: Option<u64>,
    target_session_id: Option<String>,
    target_session_kind: Option<String>,
) -> Result<crate::mobile_remote::IssuedPairingTicket, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::mobile_remote::issue_pairing_ticket(
            &db,
            ttl_seconds,
            target_session_id,
            target_session_kind,
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn mobile_remote_start_quick_tunnel(
    app: AppHandle,
) -> Result<crate::mobile_remote::MobileRemoteStatus, ApiError> {
    let db = opened_database(&app).await?;
    crate::mobile_remote::start_quick_tunnel_service(db, Some(app))
        .await
        .map_err(native_error)
}

#[tauri::command]
pub async fn mobile_remote_stop_quick_tunnel(
    app: AppHandle,
) -> Result<crate::mobile_remote::MobileRemoteStatus, ApiError> {
    let db = opened_database(&app).await?;
    crate::mobile_remote::stop_quick_tunnel_service(db, Some(app))
        .await
        .map_err(native_error)
}

#[tauri::command]
pub async fn mobile_remote_diagnose(
    app: AppHandle,
    stage: Option<crate::mobile_remote::diagnose::DiagnosticStage>,
    retry_relay: Option<bool>,
) -> Result<crate::mobile_remote::diagnose::MobileRemoteDiagnosis, ApiError> {
    let db = opened_database(&app).await?;
    crate::mobile_remote::diagnose(db, stage, retry_relay.unwrap_or(false))
        .await
        .map_err(native_error)
}

#[tauri::command]
pub async fn mobile_remote_list_devices(
    app: AppHandle,
    include_revoked: Option<bool>,
) -> Result<Vec<crate::mobile_remote::storage::PairedDeviceRecord>, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::mobile_remote::list_paired_devices(&db, include_revoked.unwrap_or(false))
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn mobile_remote_set_device_permission(
    app: AppHandle,
    device_id: String,
    permission: mobile_protocol::DevicePermission,
) -> Result<crate::mobile_remote::storage::PairedDeviceRecord, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::mobile_remote::update_device_permission(&db, &device_id, permission)
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn mobile_remote_revoke_device(
    app: AppHandle,
    device_id: String,
) -> Result<crate::mobile_remote::storage::PairedDeviceRecord, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::mobile_remote::revoke_paired_device(&db, &device_id).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn mobile_remote_list_notify_channels(
    app: AppHandle,
) -> Result<Vec<crate::mobile_remote::storage::NotifyChannelRecord>, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::mobile_remote::get_notify_channels(&db).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn mobile_remote_save_notify_channel(
    app: AppHandle,
    draft: crate::mobile_remote::storage::NotifyChannelDraft,
) -> Result<crate::mobile_remote::storage::NotifyChannelRecord, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::mobile_remote::upsert_notify_channel(&db, draft).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn mobile_remote_delete_notify_channel(
    app: AppHandle,
    channel_id: String,
) -> Result<(), ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::mobile_remote::remove_notify_channel(&db, &channel_id).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn mobile_remote_test_notify_channel(
    app: AppHandle,
    channel_id: String,
) -> Result<crate::mobile_remote::notify::NotifyDeliveryResult, ApiError> {
    let db = opened_database(&app).await?;
    crate::mobile_remote::test_notify_channel(db, channel_id)
        .await
        .map_err(native_error)
}

#[tauri::command]
pub async fn mobile_remote_list_audit(
    app: AppHandle,
    limit: Option<u32>,
) -> Result<Vec<mobile_protocol::RemoteAuditEntry>, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::mobile_remote::get_audit_log(&db, limit.unwrap_or(100)).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn mobile_remote_reclaim_pty_width(
    session_id: String,
    cols: Option<u16>,
    rows: Option<u16>,
) -> Result<mobile_protocol::PtyGridState, ApiError> {
    blocking(move || {
        let size = match (cols, rows) {
            (Some(c), Some(r)) => Some((c, r)),
            _ => None,
        };
        crate::session_host::set_width_owner(
            &session_id,
            mobile_protocol::PtyWidthOwner::Desktop,
            size,
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn mobile_remote_list_pty_grids() -> Result<Vec<mobile_protocol::PtyGridState>, ApiError> {
    blocking(|| Ok(crate::session_host::list_grid_states())).await
}

// ============================================================================
// Onboarding preference (R5)
// ============================================================================

#[tauri::command]
pub async fn set_onboarding_completed(
    app: AppHandle,
    completed: bool,
) -> Result<Bootstrap, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |database| {
            database
                .update_preferences(|preferences| {
                    preferences.onboarding_completed = completed;
                })
                .map(Bootstrap::new)
                .map_err(storage_error)
        })
    })
    .await
}

// ============================================================================
// Autonomous Cross-CLI Agent Team commands (R1 / R2)
// ============================================================================

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamMemberLaunchResult {
    pub member: crate::team::store::TeamMemberRecord,
    pub launch: launch::LaunchResult,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamResumeResult {
    pub team: crate::team::store::TeamRecord,
    pub dispatched: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamCreateTasksResult {
    pub tasks: Vec<crate::team::store::TeamTaskRecord>,
    pub dispatched: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamTaskActionResult {
    pub task: crate::team::store::TeamTaskRecord,
    pub dispatched: Vec<String>,
}

#[tauri::command]
pub async fn team_list(app: AppHandle) -> Result<Vec<crate::team::store::views::TeamListItem>, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::list_teams(&db).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_get_detail(
    app: AppHandle,
    team_id: String,
) -> Result<crate::team::store::TeamDetail, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::get_team_detail(&db, &team_id).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_get_board(
    app: AppHandle,
    team_id: String,
    query: crate::team::store::board::BoardQuery,
) -> Result<crate::team::store::board::TeamBoard, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::store::board::get_board(&db, &team_id, &query).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_task_choices(
    app: AppHandle,
    team_id: String,
    search: String,
    page: u32,
) -> Result<crate::team::store::board::TaskChoices, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::store::board::task_choices(&db, &team_id, &search, page).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_get_overview(
    app: AppHandle,
    team_id: String,
    offset: Option<u32>,
) -> Result<crate::team::store::views::TeamOverview, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::store::views::overview(&db, &team_id, offset.unwrap_or(0) as usize).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_get_graph(
    app: AppHandle,
    team_id: String,
) -> Result<crate::team::store::views::TeamGraph, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::store::views::graph(&db, &team_id).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_get_task(
    app: AppHandle,
    team_id: String,
    task_id: String,
) -> Result<crate::team::store::views::TeamTaskView, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::store::views::task(&db, &team_id, &task_id).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_get_activity(
    app: AppHandle,
    team_id: String,
    member_id: Option<String>,
    cursor: Option<crate::team::store::views::ActivityCursor>,
) -> Result<crate::team::store::views::TeamActivity, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::store::views::activity(&db, &team_id, member_id.as_deref(), cursor.as_ref())
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_create(
    app: AppHandle,
    input: crate::team::store::CreateTeamInput,
) -> Result<crate::team::store::TeamDetail, ApiError> {
    blocking(move || {
        crate::team::launching::validate_desktop_team(&input).map_err(native_error)?;
        let db = app.state::<AppState>().database(&app)?;
        crate::team::create_team(&db, input).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_add_member(
    app: AppHandle,
    team_id: String,
    member: crate::team::store::CreateTeamMemberInput,
) -> Result<crate::team::store::TeamMemberRecord, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::add_member(&db, &team_id, member).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_update_member(
    app: AppHandle,
    team_id: String,
    member_id: String,
    patch: crate::team::store::UpdateTeamMemberInput,
) -> Result<crate::team::store::TeamMemberRecord, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::update_member(&db, &team_id, &member_id, patch).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_remove_member(
    app: AppHandle,
    team_id: String,
    member_id: String,
) -> Result<(), ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::remove_member(&db, &team_id, &member_id).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_delete(
    app: AppHandle,
    team_id: String,
) -> Result<(), ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::delete_team(&db, &team_id).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_set_orchestration_mode(
    app: AppHandle,
    team_id: String,
    mode: crate::team::dag::OrchestrationMode,
) -> Result<crate::team::store::TeamRecord, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::set_orchestration_mode(&db, &team_id, mode).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_dispatch_ready(
    app: AppHandle,
    team_id: String,
    task_id: Option<String>,
) -> Result<Vec<String>, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::dispatch_ready(&db, &team_id, task_id.as_deref()).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_nudge_terminal_member(
    app: AppHandle,
    team_id: String,
    member_id: String,
    task_id: Option<String>,
) -> Result<String, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::nudge_terminal_member(&db, &team_id, &member_id, task_id.as_deref())
            .map_err(native_error)
    })
    .await
}

struct LiveMemberRecoveryLauncher<'a> {
    app: &'a AppHandle,
    db: &'a Arc<Database>,
    home: PathBuf,
}

impl<'a> crate::team::launching::MemberRecoveryLauncher for LiveMemberRecoveryLauncher<'a> {
    fn launch_member(
        &self,
        spec: &crate::team::launching::RecoveryLaunchSpec,
        attempt_native_resume: bool,
    ) -> Result<crate::team::launching::RecoveryLaunchOutcome, String> {
        let interaction = match spec.member.launch_mode {
            crate::team::dag::MemberLaunchMode::Acp => launch::InteractionMode::Acp,
            crate::team::dag::MemberLaunchMode::Terminal => launch::InteractionMode::Terminal,
        };
        let mode = if spec.profile == crate::acp::AcpPermissionProfile::AutoYolo {
            adapters::LaunchMode::Yolo
        } else {
            adapters::LaunchMode::Normal
        };
        let resume_account_context = match (&spec.account_id, &spec.context_id) {
            (Some(account_id), Some(context_id)) => {
                let context = crate::accounts::resolve_retained(
                    self.db,
                    &self.home,
                    account_id,
                    &spec.member.tool_id,
                    context_id,
                )?;
                Some(Some((account_id.clone(), context)))
            }
            _ => None,
        };

        let env_selection = spec
            .saved_session
            .as_ref()
            .filter(|saved| !saved.env_group_ids.is_empty())
            .map(|saved| launch::LaunchEnvironmentSelection {
                group_ids: saved.env_group_ids.clone(),
                inline_overrides: Vec::new(),
            });

        let (resume_native_id, terminal_session_id) = if attempt_native_resume {
            let native = spec
                .native_session_id
                .clone()
                .ok_or_else(|| "原成员缺少原生会话标识".to_owned())?;
            match interaction {
                launch::InteractionMode::Acp => (Some(native), None),
                launch::InteractionMode::Terminal => {
                    let adapter = adapters::Registry::builtins()
                        .get(&spec.member.tool_id)
                        .ok_or_else(|| "此 CLI 已不可用".to_owned())?;
                    if !adapter.history_supported() {
                        return Err("此 CLI 终端模式不支持按会话 ID 原生续接".into());
                    }
                    (None, Some(native))
                }
            }
        } else {
            (None, None)
        };

        let (additional_directories, system_prompt, mcp_servers) =
            if interaction == launch::InteractionMode::Acp {
                if let Some(saved) = spec.saved_session.as_ref() {
                    (
                        saved.additional_directories.clone(),
                        saved.system_prompt.clone(),
                        saved
                            .mcp_servers
                            .iter()
                            .map(crate::workbench_restore::SavedMcpServer::to_spec)
                            .collect(),
                    )
                } else {
                    (Vec::new(), None, Vec::new())
                }
            } else {
                (Vec::new(), None, Vec::new())
            };

        let acp_initial_settings = if interaction == launch::InteractionMode::Acp {
            spec.member
                .model
                .as_deref()
                .map(str::trim)
                .filter(|m| !m.is_empty())
                .map(|m| {
                    vec![crate::acp::AcpInitialSetting {
                        selector: crate::acp::InitialSettingSelector::Model,
                        config_id: None,
                        value: m.to_owned(),
                    }]
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        };

        let envelope = launch::LaunchEnvelope {
            request: launch::LaunchRequest {
                tool_id: spec.member.tool_id.clone(),
                project_id: spec.team.project_id.clone(),
                session_id: terminal_session_id,
                directory: Some(spec.directory.clone()),
                initial_prompt: None,
                mode,
                resume_latest: false,
                agent: None,
                session_options: None,
                remote_intent: None,
                interaction: Some(interaction),
                environment: env_selection,
            },
            worktree_intent: launch::WorktreeIntent::Given,
            task_text: None,
            worktree: launch::WorktreeLaunchOptions::default(),
            resume_native_id,
            fork_source: None,
            acp_terminal_login: false,
            protocol: (interaction == launch::InteractionMode::Acp).then_some(spec.protocol),
            additional_directories,
            system_prompt,
            mcp_servers,
            acp_initial_settings,
            initial_attachments: Vec::new(),
        };

        let (launched, directory) = launch_with_stage_and_policy_and_team_and_context(
            self.app,
            envelope,
            launch::TerminalPolicy::Workbench,
            Some(&spec.context),
            resume_account_context,
        )
        .map_err(|failure| failure.error.message)?;

        let session_id = launched
            .session_id
            .clone()
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(|| "团队成员会话已启动但未返回会话编号".to_owned())?;

        if interaction == launch::InteractionMode::Acp && attempt_native_resume {
            let snap = match crate::acp::snapshot(&session_id) {
                Ok(snap) => snap,
                Err(error) => {
                    let _ = crate::acp::close(&session_id);
                    let _ = crate::workbench_restore::forget(self.db, &session_id);
                    return Err(format!("无法读取恢复会话状态：{error}"));
                }
            };
            if snap.state == "auth_required" || !matches!(snap.resume, "loaded" | "resumed") {
                let _ = crate::acp::close(&session_id);
                let _ = crate::workbench_restore::forget(self.db, &session_id);
                return Err(format!(
                    "原 ACP 会话未能续接（{}），将降级为同工作树新会话",
                    snap.resume
                ));
            }
            return Ok(crate::team::launching::RecoveryLaunchOutcome {
                session_id,
                native_session_id: snap.native_session_id.or_else(|| spec.native_session_id.clone()),
                directory,
                interaction,
                resumed_native: true,
                detail: None,
            });
        }

        let native_session_id = if interaction == launch::InteractionMode::Acp {
            crate::acp::native_session_id(&session_id)
        } else {
            spec.native_session_id
                .clone()
                .filter(|_| attempt_native_resume)
                .or_else(|| {
                    crate::workbench_restore::get(self.db, &session_id)
                        .ok()
                        .flatten()
                        .and_then(|s| s.native_id)
                })
        };

        Ok(crate::team::launching::RecoveryLaunchOutcome {
            session_id,
            native_session_id,
            directory,
            interaction,
            resumed_native: attempt_native_resume,
            detail: None,
        })
    }
}

#[tauri::command]
pub async fn team_recover(
    app: AppHandle,
    team_id: String,
    member_ids: Option<Vec<String>>,
) -> Result<crate::team::TeamRecoveryReport, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        let home_dir = home()?;
        let launcher = LiveMemberRecoveryLauncher {
            app: &app,
            db: &db,
            home: home_dir,
        };
        crate::team::recover_team_with_launcher(
            &db,
            &team_id,
            member_ids.as_deref(),
            &launcher,
            &crate::team::scheduler::LiveWakeTransport,
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_auto_resume_pending(
    app: AppHandle,
) -> Result<Vec<crate::team::TeamRecoveryReport>, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        let home_dir = home()?;
        let launcher = LiveMemberRecoveryLauncher {
            app: &app,
            db: &db,
            home: home_dir,
        };
        crate::team::auto_resume_pending_with_launcher(
            &db,
            &launcher,
            &crate::team::scheduler::LiveWakeTransport,
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_launch_member(
    app: AppHandle,
    team_id: String,
    member_id: String,
    request: launch::LaunchEnvelope,
) -> Result<TeamMemberLaunchResult, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        let profile = crate::team::launching::validate_launch(&db, &team_id, &member_id, &request)
            .map_err(native_error)?;
        let ctx = crate::team::prepare_member_launch(&db, &team_id, &member_id)
            .map_err(native_error)?;
        // Roll back the ephemeral IPC token (and stop idle IPC if no active
        // sessions/tokens remain) if launch or session binding fails.
        struct MemberLaunchRollbackGuard {
            token: String,
            committed: bool,
        }
        impl Drop for MemberLaunchRollbackGuard {
            fn drop(&mut self) {
                if !self.committed {
                    crate::team::abort_member_launch(&self.token);
                }
            }
        }
        let mut rollback = MemberLaunchRollbackGuard {
            token: ctx.token.clone(),
            committed: false,
        };
        let (launched, directory) = launch_with_stage_and_policy_and_team(
            &app,
            request,
            launch::TerminalPolicy::Workbench,
            Some(&ctx),
        )
        .map_err(|failure| {
            let mut err = failure.error;
            err.launch_stage = Some(failure.stage);
            err
        })?;
        let session_id = launched
            .session_id
            .as_deref()
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(|| native_error("团队成员会话已启动但未返回会话编号".into()))?;
        let member = crate::team::launching::bind_launched(
            &db, &ctx, session_id, &directory, launched.interaction, profile,
        ).map_err(native_error)?;
        rollback.committed = true;
        Ok(TeamMemberLaunchResult {
            member,
            launch: launched,
        })
    })
    .await
}

#[tauri::command]
pub async fn team_bind_member_session(
    app: AppHandle,
    team_id: String,
    member_id: String,
    session_id: String,
) -> Result<crate::team::store::TeamMemberRecord, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::bind_member_session(&db, &team_id, &member_id, &session_id, None, None)
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_stop_member(
    app: AppHandle,
    team_id: String,
    member_id: String,
) -> Result<crate::team::store::TeamMemberRecord, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::stop_member(&db, &team_id, &member_id).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_update_limits(
    app: AppHandle,
    team_id: String,
    limits: crate::team::store::TeamLimits,
) -> Result<crate::team::store::TeamRecord, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::update_limits(&db, &team_id, limits).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_pause(
    app: AppHandle,
    team_id: String,
    reason: Option<String>,
) -> Result<crate::team::store::TeamRecord, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::pause_team(&db, &team_id, reason.as_deref()).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_resume(
    app: AppHandle,
    team_id: String,
) -> Result<TeamResumeResult, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        let (team, dispatched) = crate::team::resume_team(&db, &team_id).map_err(native_error)?;
        Ok(TeamResumeResult { team, dispatched })
    })
    .await
}

#[tauri::command]
pub async fn team_disband(
    app: AppHandle,
    team_id: String,
) -> Result<crate::team::store::TeamRecord, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::disband_team(&db, &team_id).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_complete(
    app: AppHandle,
    team_id: String,
) -> Result<crate::team::store::TeamRecord, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::complete_team(&db, &team_id).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_create_tasks(
    app: AppHandle,
    team_id: String,
    tasks: Vec<crate::team::store::CreateTeamTaskInput>,
) -> Result<TeamCreateTasksResult, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        let (created, dispatched) =
            crate::team::create_tasks(&db, &team_id, &tasks).map_err(native_error)?;
        Ok(TeamCreateTasksResult {
            tasks: created,
            dispatched,
        })
    })
    .await
}

#[tauri::command]
pub async fn team_update_task(
    app: AppHandle,
    team_id: String,
    task_id: String,
    patch: crate::team::store::UpdateTeamTaskInput,
) -> Result<crate::team::store::TeamTaskRecord, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::update_task(&db, &team_id, &task_id, patch).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_claim_task(
    app: AppHandle,
    team_id: String,
    task_id: String,
    member_id: String,
) -> Result<crate::team::store::ClaimOutcome, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::claim_task(&db, &team_id, &task_id, &member_id).map_err(native_error)
    })
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn team_complete_task(
    app: AppHandle,
    team_id: String,
    task_id: String,
    result_summary: String,
    actor_member_id: Option<String>,
    reviewer_decision: Option<String>,
    reviewer_notes: Option<String>,
) -> Result<crate::team::scheduler::CompleteTaskResult, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::complete_task(
            &db,
            &team_id,
            actor_member_id.as_deref(),
            &task_id,
            &result_summary,
            reviewer_decision.as_deref(),
            reviewer_notes.as_deref(),
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_approve_task_gate(
    app: AppHandle,
    team_id: String,
    task_id: String,
    note: Option<String>,
    expected: crate::team::scheduler::GateAttempt,
) -> Result<crate::team::scheduler::CompleteTaskResult, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::approve_task_gate(&db, &team_id, &task_id, note.as_deref(), expected)
            .map_err(native_error)
    })
    .await
}

fn resolve_retry_reassign(
    reassign_member_id: Option<&str>,
    clear_assignee: Option<bool>,
) -> Option<Option<&str>> {
    if clear_assignee.unwrap_or(false) {
        Some(None)
    } else {
        reassign_member_id.map(|id| {
            let trimmed = id.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            }
        })
    }
}

#[tauri::command]
pub async fn team_retry_task(
    app: AppHandle,
    team_id: String,
    task_id: String,
    reassign_member_id: Option<String>,
    clear_assignee: Option<bool>,
) -> Result<TeamTaskActionResult, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        let member_ref = resolve_retry_reassign(reassign_member_id.as_deref(), clear_assignee);
        let (task, dispatched) =
            crate::team::retry_task(&db, &team_id, &task_id, member_ref).map_err(native_error)?;
        Ok(TeamTaskActionResult { task, dispatched })
    })
    .await
}

#[tauri::command]
pub async fn team_reassign_task(
    app: AppHandle,
    team_id: String,
    task_id: String,
    member_id: Option<String>,
) -> Result<TeamTaskActionResult, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        let (task, dispatched) =
            crate::team::reassign_task(&db, &team_id, &task_id, member_id.as_deref())
                .map_err(native_error)?;
        Ok(TeamTaskActionResult { task, dispatched })
    })
    .await
}

#[tauri::command]
pub async fn team_skip_task(
    app: AppHandle,
    team_id: String,
    task_id: String,
    reason: Option<String>,
    mode: Option<crate::team::dag::SkipTaskMode>,
) -> Result<crate::team::store::TeamTaskRecord, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::skip_task(
            &db,
            &team_id,
            &task_id,
            reason.as_deref(),
            mode.unwrap_or_default(),
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn team_send_message(
    app: AppHandle,
    team_id: String,
    from_member_id: Option<String>,
    to_member_id: Option<String>,
    task_id: Option<String>,
    kind: Option<crate::team::dag::MailboxKind>,
    subject: String,
    body: String,
    inbox_only: Option<bool>,
    attachments: Option<Vec<crate::acp::AcpAttachment>>,
) -> Result<crate::team::scheduler::SendMessageResult, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        let resolved_kind = kind.unwrap_or_else(|| {
            if to_member_id.is_some() {
                crate::team::dag::MailboxKind::Direct
            } else {
                crate::team::dag::MailboxKind::Broadcast
            }
        });
        use crate::team::{dag::DeliveryState, store::InsertMailboxParams};
        crate::team::post_message_with_attachments(
            &db,
            InsertMailboxParams {
                team_id: &team_id,
                from_member_id: from_member_id.as_deref(),
                to_member_id: to_member_id.as_deref(),
                task_id: task_id.as_deref(),
                kind: resolved_kind,
                subject: &subject,
                body: &body,
                delivery_state: if inbox_only.unwrap_or(false) {
                    DeliveryState::InboxOnly
                } else {
                    DeliveryState::Deferred
                },
            },
            attachments.unwrap_or_default(),
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_list_mailbox(
    app: AppHandle,
    team_id: String,
    limit: Option<usize>,
) -> Result<Vec<crate::team::store::TeamMailboxRecord>, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::list_mailbox(&db, &team_id, limit.unwrap_or(200)).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_read_inbox(
    app: AppHandle,
    team_id: String,
    member_id: String,
    include_read: Option<bool>,
    mark_read: Option<bool>,
) -> Result<Vec<crate::team::store::TeamMailboxRecord>, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::read_inbox(
            &db,
            &team_id,
            &member_id,
            include_read.unwrap_or(false),
            mark_read.unwrap_or(true),
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_check_lease_conflicts(
    app: AppHandle,
    team_id: String,
    member_id: String,
    task_id: String,
) -> Result<Vec<crate::team::dag::LeaseConflict>, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::check_lease_conflicts(&db, &team_id, &member_id, &task_id)
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn team_record_member_usage(
    app: AppHandle,
    team_id: String,
    member_id: String,
    delta_tokens: u64,
    delta_cost_usd: f64,
) -> Result<bool, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::team::record_member_usage(&db, &team_id, &member_id, delta_tokens, delta_cost_usd)
            .map_err(native_error)
    })
    .await
}

// ============================================================================
// Workbench Compare Groups & Session Meta SQLite persistence (R2 / R3)
// ============================================================================

pub(crate) mod workbench_meta;

fn default_json_object() -> serde_json::Value {
    serde_json::Value::Object(serde_json::Map::new())
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: serde::Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    serde::Deserialize::deserialize(deserializer).map(Some)
}

#[derive(Clone, Debug, Serialize, serde::Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkbenchCompareGroupRecord {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub repository_root: String,
    #[serde(default)]
    pub adopted_candidate_id: Option<String>,
    pub data: serde_json::Value,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, serde::Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkbenchSessionMetaRecord {
    pub session_id: String,
    #[serde(default)]
    pub starred: bool,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub sort_order: Option<i64>,
    #[serde(default)]
    pub archived: bool,
    #[serde(default)]
    pub custom_name: Option<String>,
    #[serde(default)]
    pub parent_session_id: Option<String>,
    #[serde(default)]
    pub fork_anchor_id: Option<String>,
    #[serde(default)]
    pub handoff_source_id: Option<String>,
    #[serde(default = "default_json_object")]
    pub meta: serde_json::Value,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Clone, Debug, Default, serde::Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkbenchSessionMetaPatch {
    pub session_id: String,
    #[serde(default)]
    pub starred: Option<bool>,
    #[serde(default)]
    pub pinned: Option<bool>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub sort_order: Option<Option<i64>>,
    #[serde(default)]
    pub archived: Option<bool>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub custom_name: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub parent_session_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub fork_anchor_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub handoff_source_id: Option<Option<String>>,
    #[serde(default)]
    pub meta: Option<serde_json::Value>,
}

#[derive(Clone, Debug, Default, serde::Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkbenchLegacyMetaMigration {
    #[serde(default)]
    pub compare_groups: Vec<WorkbenchCompareGroupRecord>,
    #[serde(default)]
    pub session_meta: Vec<WorkbenchSessionMetaRecord>,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkbenchMetaMigrationResult {
    pub imported_compare_groups: usize,
    pub imported_session_meta: usize,
    pub already_migrated: bool,
}

const WORKBENCH_LEGACY_MIGRATED_KEY: &str = "workbench_legacy_meta_migrated";

fn list_workbench_compare_groups_in_db(
    db: &Database,
) -> Result<Vec<WorkbenchCompareGroupRecord>, String> {
    db.with_read_connection(workbench_meta::list_workbench_compare_groups)
}

fn save_workbench_compare_group_in_db(
    db: &Database,
    group: WorkbenchCompareGroupRecord,
) -> Result<WorkbenchCompareGroupRecord, String> {
    db.with_connection(|conn| workbench_meta::save_workbench_compare_group(conn, group))
}

fn delete_workbench_compare_group_in_db(db: &Database, id: &str) -> Result<(), String> {
    db.with_connection(|conn| {
        conn.execute("DELETE FROM workbench_compare_groups WHERE id = ?1", [id])
            .map_err(|e| e.to_string())?;
        Ok(())
    })
}

fn list_workbench_session_meta_in_db(
    db: &Database,
) -> Result<Vec<WorkbenchSessionMetaRecord>, String> {
    db.with_read_connection(workbench_meta::list_workbench_session_meta)
}

fn upsert_workbench_session_meta_in_db(
    db: &Database,
    patch: WorkbenchSessionMetaPatch,
) -> Result<WorkbenchSessionMetaRecord, String> {
    db.with_connection(|conn| workbench_meta::upsert_workbench_session_meta(conn, patch))
}

fn delete_workbench_session_meta_in_db(db: &Database, session_id: &str) -> Result<(), String> {
    db.with_connection(|conn| {
        conn.execute(
            "DELETE FROM workbench_session_meta WHERE session_id = ?1",
            [session_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    })
}

fn migrate_workbench_meta_from_legacy_in_db(
    db: &Database,
    payload: WorkbenchLegacyMetaMigration,
) -> Result<WorkbenchMetaMigrationResult, String> {
    let now = crate::team::store::now_ms();
    db.with_connection(|conn| {
        let already: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM app_settings WHERE key = ?1)",
                [WORKBENCH_LEGACY_MIGRATED_KEY],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if already {
            return Ok(WorkbenchMetaMigrationResult {
                imported_compare_groups: 0,
                imported_session_meta: 0,
                already_migrated: true,
            });
        }
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        let mut imported_compare_groups = 0usize;
        for group in payload.compare_groups {
            let id = group.id.trim().to_owned();
            if id.is_empty() || id.len() > 128 {
                continue;
            }
            let created_at = if group.created_at > 0 { group.created_at } else { now };
            let updated_at = if group.updated_at > 0 { group.updated_at } else { created_at };
            let data_json = serde_json::to_string(&group.data).map_err(|e| e.to_string())?;
            let changed = tx
                .execute(
                    "INSERT OR IGNORE INTO workbench_compare_groups
                       (id, title, repository_root, adopted_candidate_id, data_json, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    rusqlite::params![
                        id,
                        group.title,
                        group.repository_root,
                        group.adopted_candidate_id,
                        data_json,
                        created_at,
                        updated_at,
                    ],
                )
                .map_err(|e| e.to_string())?;
            imported_compare_groups += changed;
        }
        let mut imported_session_meta = 0usize;
        for meta in payload.session_meta {
            let sid = meta.session_id.trim().to_owned();
            if sid.is_empty() || sid.len() > 256 {
                continue;
            }
            let updated_at = if meta.updated_at > 0 { meta.updated_at } else { now };
            let meta_val = if meta.meta.is_object() {
                meta.meta
            } else {
                default_json_object()
            };
            let meta_json = serde_json::to_string(&meta_val).map_err(|e| e.to_string())?;
            let changed = tx
                .execute(
                    "INSERT OR IGNORE INTO workbench_session_meta
                       (session_id, starred, pinned, sort_order, archived, custom_name,
                        parent_session_id, fork_anchor_id, handoff_source_id, meta_json, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                    rusqlite::params![
                        sid,
                        i64::from(meta.starred),
                        i64::from(meta.pinned),
                        meta.sort_order,
                        i64::from(meta.archived),
                        meta.custom_name,
                        meta.parent_session_id,
                        meta.fork_anchor_id,
                        meta.handoff_source_id,
                        meta_json,
                        updated_at,
                    ],
                )
                .map_err(|e| e.to_string())?;
            imported_session_meta += changed;
        }
        tx.execute(
            "INSERT OR IGNORE INTO app_settings (key, value) VALUES (?1, '1')",
            [WORKBENCH_LEGACY_MIGRATED_KEY],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(WorkbenchMetaMigrationResult {
            imported_compare_groups,
            imported_session_meta,
            already_migrated: false,
        })
    })
}

#[tauri::command]
pub async fn list_workbench_compare_groups(
    app: AppHandle,
) -> Result<Vec<WorkbenchCompareGroupRecord>, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            list_workbench_compare_groups_in_db(db).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn save_workbench_compare_group(
    app: AppHandle,
    group: WorkbenchCompareGroupRecord,
) -> Result<WorkbenchCompareGroupRecord, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            save_workbench_compare_group_in_db(db, group).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn delete_workbench_compare_group(
    app: AppHandle,
    id: String,
) -> Result<(), ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            delete_workbench_compare_group_in_db(db, &id).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn list_workbench_session_meta(
    app: AppHandle,
) -> Result<Vec<WorkbenchSessionMetaRecord>, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            list_workbench_session_meta_in_db(db).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn upsert_workbench_session_meta(
    app: AppHandle,
    meta: WorkbenchSessionMetaPatch,
) -> Result<WorkbenchSessionMetaRecord, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            upsert_workbench_session_meta_in_db(db, meta).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn delete_workbench_session_meta(
    app: AppHandle,
    session_id: String,
) -> Result<(), ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            delete_workbench_session_meta_in_db(db, &session_id).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn migrate_workbench_meta_from_legacy(
    app: AppHandle,
    payload: WorkbenchLegacyMetaMigration,
) -> Result<WorkbenchMetaMigrationResult, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            migrate_workbench_meta_from_legacy_in_db(db, payload).map_err(native_error)
        })
    })
    .await
}

// ============================================================================
// ACP `/btw` read-only side question (R3)
// ============================================================================

#[tauri::command]
pub async fn acp_side_question(
    session_id: String,
    question: String,
) -> Result<crate::acp::AcpSideQuestionResult, ApiError> {
    blocking(move || crate::acp::side_question(&session_id, &question).map_err(native_error)).await
}

// ============================================================================
// Provider batch connectivity check (R4)
// ============================================================================

static BATCH_CHECK_CANCELS: std::sync::OnceLock<
    Mutex<std::collections::HashMap<String, Arc<std::sync::atomic::AtomicBool>>>,
> = std::sync::OnceLock::new();

fn batch_check_cancels(
) -> &'static Mutex<std::collections::HashMap<String, Arc<std::sync::atomic::AtomicBool>>> {
    BATCH_CHECK_CANCELS.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

struct BatchCheckCancelGuard {
    key: String,
    flag: Arc<std::sync::atomic::AtomicBool>,
}

impl Drop for BatchCheckCancelGuard {
    fn drop(&mut self) {
        self.flag.store(true, std::sync::atomic::Ordering::Release);
        if let Ok(mut map) = batch_check_cancels().lock() {
            if map
                .get(&self.key)
                .is_some_and(|existing| Arc::ptr_eq(existing, &self.flag))
            {
                map.remove(&self.key);
            }
        }
    }
}

fn register_batch_check_cancel(
    batch_id: Option<String>,
) -> (Arc<std::sync::atomic::AtomicBool>, BatchCheckCancelGuard) {
    let key = batch_id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let cancel_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
    {
        let mut map = batch_check_cancels()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(superseded) = map.insert(key.clone(), Arc::clone(&cancel_flag)) {
            superseded.store(true, std::sync::atomic::Ordering::Release);
        }
    }
    let guard = BatchCheckCancelGuard {
        key,
        flag: Arc::clone(&cancel_flag),
    };
    (cancel_flag, guard)
}

#[tauri::command]
pub async fn batch_check_registered_connections(
    app: AppHandle,
    tool_id: String,
    profile_ids: Option<Vec<String>>,
    batch_id: Option<String>,
) -> Result<Vec<models::BatchConnectionCheckResult>, ApiError> {
    // Register the cancel flag BEFORE dispatching onto the blocking pool so an
    // immediate `cancel_batch_connection_check` call can never race thread startup.
    let (cancel_flag, _guard) = register_batch_check_cancel(batch_id);
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::native::workspace::batch_check_saved_profiles(
            &adapters::Registry::builtins(),
            &db,
            &tool_id,
            profile_ids.as_deref(),
            &AppCredentialStore,
            || cancel_flag.load(std::sync::atomic::Ordering::Acquire),
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn cancel_batch_connection_check(batch_id: String) -> Result<(), ApiError> {
    if let Ok(map) = batch_check_cancels().lock() {
        if let Some(flag) = map.get(&batch_id) {
            flag.store(true, std::sync::atomic::Ordering::Release);
        }
    }
    Ok(())
}

// ============================================================================
// Cross-CLI Doctor & fast first-run tool scan (R5)
// ============================================================================

#[tauri::command]
pub async fn run_doctor(
    app: AppHandle,
    tool_id: Option<String>,
    project_path: Option<String>,
) -> Result<crate::native::doctor::DoctorReport, ApiError> {
    blocking(move || {
        let home = home()?;
        let db = app.state::<AppState>().database(&app)?;
        let project = project_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(Path::new);
        crate::native::doctor::run_doctor(
            &db,
            &adapters::Registry::builtins(),
            &home,
            tool_id.as_deref(),
            project,
        )
        .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn scan_installed_tools_fast(
    app: AppHandle,
    probe_versions: Option<bool>,
) -> Result<Vec<crate::native::doctor::InstalledToolScanItem>, ApiError> {
    blocking(move || {
        let home = home()?;
        let db = app.state::<AppState>().database(&app)?;
        crate::native::doctor::scan_installed_tools_fast(
            &db,
            &adapters::Registry::builtins(),
            &home,
            probe_versions.unwrap_or(true),
        )
        .map_err(native_error)
    })
    .await
}

// ============================================================================
// On-demand MCP server runtime probe (R6)
// ============================================================================

#[tauri::command]
pub async fn probe_mcp_server(
    app: AppHandle,
    target: resources::mcp_probe::McpProbeTarget,
) -> Result<resources::mcp_probe::McpProbeResult, ApiError> {
    let spec = blocking(move || {
        let home = home()?;
        let db = app.state::<AppState>().database(&app)?;
        resources::mcp_probe::resolve_target(&db, &adapters::Registry::builtins(), &home, target)
            .map_err(native_error)
    })
    .await?;
    Ok(resources::mcp_probe::probe_mcp_spec(spec, std::time::Duration::from_secs(10)).await)
}

// ============================================================================
// Remote Skill discovery, GitHub import, public index search & updates (R7)
// ============================================================================

#[tauri::command]
pub async fn inspect_github_skills(
    source: String,
) -> Result<resources::skill_remote::GitHubSkillDiscovery, ApiError> {
    blocking(move || resources::skill_remote::inspect_github_skills(&source).map_err(native_error))
        .await
}

#[tauri::command]
pub async fn preview_github_selection(
    app: AppHandle,
    source: String,
    subpaths: Vec<String>,
) -> Result<Vec<resources::skills::SkillImportPreview>, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        resources::skill_remote::preview_github_selection(&db, &source, &subpaths)
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn import_github_selection(
    app: AppHandle,
    source: String,
    selections: Vec<resources::skill_remote::SelectedSkill>,
) -> Result<Vec<resources::skill_remote::ImportOutcome>, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        resources::skill_remote::import_github_selection(&db, &source, &selections)
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn preview_github_skill(
    app: AppHandle,
    source: String,
    subpath: Option<String>,
    source_kind: Option<String>,
) -> Result<resources::skills::SkillImportPreview, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            resources::skill_remote::preview_github_skill(
                db,
                &source,
                subpath.as_deref(),
                source_kind.as_deref(),
            )
            .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn import_github_skill(
    app: AppHandle,
    source: String,
    subpath: Option<String>,
    source_kind: Option<String>,
    expected_new: Option<String>,
    expected_existing: Option<String>,
) -> Result<resources::skills::SkillPackage, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            resources::skill_remote::import_github_skill(
                db,
                &source,
                subpath.as_deref(),
                source_kind.as_deref(),
                expected_new.as_deref(),
                expected_existing.as_deref(),
            )
            .map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn search_public_skill_index(
    query: String,
    index_url: Option<String>,
) -> Result<resources::skill_remote::PublicSkillSearchResult, ApiError> {
    blocking(move || {
        resources::skill_remote::search_public_skill_index(&query, index_url.as_deref())
            .map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn check_skill_updates(
    app: AppHandle,
    package_id: String,
) -> Result<resources::skill_remote::SkillUpdateCheck, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            resources::skills::check_skill_updates(db, &package_id).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn check_all_skill_updates(
    app: AppHandle,
) -> Result<Vec<resources::skill_remote::SkillUpdateCheck>, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            resources::skills::check_all_skill_updates(db).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn apply_skill_update(
    app: AppHandle,
    package_id: String,
    expected_new: String,
    expected_existing: String,
) -> Result<resources::skills::SkillPackage, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            resources::skill_remote::apply_skill_update(
                db,
                &package_id,
                &expected_new,
                &expected_existing,
            )
            .map_err(native_error)
        })
    })
    .await
}

// ============================================================================
// Global Quota Alerts evaluation (R8)
// ============================================================================

#[tauri::command]
pub async fn list_quota_alerts(
    app: AppHandle,
    include_budgets: Option<bool>,
) -> Result<Vec<crate::usage::QuotaAlert>, crate::usage::UsageError> {
    usage_blocking(app, move |db| crate::usage::evaluate_all_alerts(db, include_budgets.unwrap_or(true))).await
}

// ============================================================================
// History FTS5 backfill & batch export (R11)
// ============================================================================

#[tauri::command]
pub async fn start_history_fts_backfill(
    app: AppHandle,
) -> Result<history::FtsBackfillProgress, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        history::start_fts_backfill(db).map_err(native_error)
    })
    .await
}

#[tauri::command]
pub async fn get_history_fts_backfill_progress(
    app: AppHandle,
) -> Result<history::FtsBackfillProgress, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            history::fts_backfill_progress(db).map_err(native_error)
        })
    })
    .await
}

#[tauri::command]
pub async fn cancel_history_fts_backfill() -> Result<(), ApiError> {
    history::cancel_fts_backfill();
    Ok(())
}

#[tauri::command]
pub async fn export_history_sessions_batch(
    app: AppHandle,
    ids: Vec<String>,
    format: String,
    destination: String,
) -> Result<history::BatchExportResult, ApiError> {
    blocking(move || {
        app.state::<AppState>().with_database(&app, |db| {
            history::export_history_sessions_batch(db, &ids, &format, Path::new(&destination))
                .map_err(native_error)
        })
    })
    .await
}

// ============================================================================
// SSH config read-only import & remote host health probe (R12)
// ============================================================================

#[tauri::command]
pub async fn preview_ssh_config_import(
    app: AppHandle,
    path: Option<String>,
) -> Result<crate::remote::SshConfigImportPreview, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::remote::ensure_enabled(&db).map_err(|e| native_error(e.to_string()))?;
        let path_ref = path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(Path::new);
        crate::remote::preview_ssh_config_import(&db, path_ref)
            .map_err(|e| native_error(e.to_string()))
    })
    .await
}

#[tauri::command]
pub async fn import_ssh_config_hosts(
    app: AppHandle,
    path: Option<String>,
    preview_revision: String,
    selections: Vec<crate::remote::SshConfigImportSelection>,
) -> Result<crate::remote::SshConfigImportResult, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::remote::ensure_enabled(&db).map_err(|e| native_error(e.to_string()))?;
        let path_ref = path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(Path::new);
        crate::remote::import_ssh_config_hosts(&db, path_ref, &preview_revision, &selections)
            .map_err(|e| native_error(e.to_string()))
    })
    .await
}

#[tauri::command]
pub async fn probe_remote_target_health(
    app: AppHandle,
    target_id: String,
    target_revision: Option<i64>,
) -> Result<crate::remote::RemoteProbe, ApiError> {
    blocking(move || {
        let db = app.state::<AppState>().database(&app)?;
        crate::remote::ensure_enabled(&db).map_err(|e| native_error(e.to_string()))?;
        let target = crate::remote::target(&db, &target_id)
            .map_err(|e| native_error(e.to_string()))?;
        if !target.enabled || target_revision.is_some_and(|revision| target.updated_at != revision) {
            return Err(native_error("主机已禁用或连接配置已更改，请重新选择主机".to_owned()));
        }
        Ok(crate::remote::probe_target_health(&target))
    })
    .await
}

#[cfg(test)]
mod remote_project_ref_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn workbench_meta_compare_groups_and_idempotent_legacy_migration() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("cliora.db")).unwrap();

        // Save and read compare group.
        let saved = save_workbench_compare_group_in_db(
            &db,
            WorkbenchCompareGroupRecord {
                id: "cmp-1".into(),
                title: "Auth Refactor".into(),
                repository_root: "/repo".into(),
                adopted_candidate_id: None,
                data: json!({ "prompt": "Refactor auth", "candidates": [] }),
                created_at: 1000,
                updated_at: 1000,
            },
        )
        .unwrap();
        assert_eq!(saved.id, "cmp-1");
        assert_eq!(list_workbench_compare_groups_in_db(&db).unwrap().len(), 1);

        // Partial upsert preserves existing fields; explicit null clears a field.
        let meta1 = upsert_workbench_session_meta_in_db(
            &db,
            WorkbenchSessionMetaPatch {
                session_id: "s-child".into(),
                starred: Some(true),
                custom_name: Some(Some("Branch A".into())),
                parent_session_id: Some(Some("s-parent".into())),
                fork_anchor_id: Some(Some("msg-3".into())),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(meta1.starred);
        assert_eq!(meta1.custom_name.as_deref(), Some("Branch A"));
        assert_eq!(meta1.parent_session_id.as_deref(), Some("s-parent"));
        assert_eq!(meta1.fork_anchor_id.as_deref(), Some("msg-3"));

        let meta2 = upsert_workbench_session_meta_in_db(
            &db,
            WorkbenchSessionMetaPatch {
                session_id: "s-child".into(),
                pinned: Some(true),
                custom_name: Some(None),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(meta2.starred, "omitted fields must be preserved");
        assert!(meta2.pinned);
        assert_eq!(meta2.custom_name, None, "explicit null clears field");
        assert_eq!(meta2.parent_session_id.as_deref(), Some("s-parent"));

        // One-time legacy migration imports missing rows without overwriting existing rows.
        let first = migrate_workbench_meta_from_legacy_in_db(
            &db,
            WorkbenchLegacyMetaMigration {
                compare_groups: vec![
                    WorkbenchCompareGroupRecord {
                        id: "cmp-1".into(),
                        title: "Stale Legacy".into(),
                        repository_root: "/old".into(),
                        adopted_candidate_id: None,
                        data: json!({}),
                        created_at: 1,
                        updated_at: 1,
                    },
                    WorkbenchCompareGroupRecord {
                        id: "cmp-2".into(),
                        title: "Migrated Group".into(),
                        repository_root: "/repo2".into(),
                        adopted_candidate_id: None,
                        data: json!({ "prompt": "Hello" }),
                        created_at: 2,
                        updated_at: 2,
                    },
                ],
                session_meta: vec![
                    WorkbenchSessionMetaRecord {
                        session_id: "s-child".into(),
                        starred: false,
                        pinned: false,
                        sort_order: None,
                        archived: true,
                        custom_name: Some("Old Name".into()),
                        parent_session_id: None,
                        fork_anchor_id: None,
                        handoff_source_id: None,
                        meta: json!({}),
                        updated_at: 1,
                    },
                    WorkbenchSessionMetaRecord {
                        session_id: "s-legacy".into(),
                        starred: true,
                        pinned: false,
                        sort_order: Some(3),
                        archived: false,
                        custom_name: Some("Legacy Session".into()),
                        parent_session_id: None,
                        fork_anchor_id: None,
                        handoff_source_id: Some("s-src".into()),
                        meta: json!({}),
                        updated_at: 2,
                    },
                ],
            },
        )
        .unwrap();
        assert!(!first.already_migrated);
        assert_eq!(first.imported_compare_groups, 1);
        assert_eq!(first.imported_session_meta, 1);

        // Second call is strictly a no-op.
        let second = migrate_workbench_meta_from_legacy_in_db(
            &db,
            WorkbenchLegacyMetaMigration {
                compare_groups: vec![WorkbenchCompareGroupRecord {
                    id: "cmp-3".into(),
                    title: "Should Not Import".into(),
                    repository_root: "/repo3".into(),
                    adopted_candidate_id: None,
                    data: json!({}),
                    created_at: 3,
                    updated_at: 3,
                }],
                session_meta: vec![],
            },
        )
        .unwrap();
        assert!(second.already_migrated);
        assert_eq!(second.imported_compare_groups, 0);
        assert_eq!(list_workbench_compare_groups_in_db(&db).unwrap().len(), 2);

        // Delete works cleanly.
        delete_workbench_compare_group_in_db(&db, "cmp-2").unwrap();
        assert_eq!(list_workbench_compare_groups_in_db(&db).unwrap().len(), 1);
        delete_workbench_session_meta_in_db(&db, "s-legacy").unwrap();
        assert_eq!(list_workbench_session_meta_in_db(&db).unwrap().len(), 1);
    }

    #[test]
    fn resolve_retry_reassign_distinguishes_keep_clear_and_reassign() {
        assert_eq!(resolve_retry_reassign(None, None), None);
        assert_eq!(resolve_retry_reassign(None, Some(false)), None);
        assert_eq!(resolve_retry_reassign(None, Some(true)), Some(None));
        assert_eq!(resolve_retry_reassign(Some("worker-b"), Some(true)), Some(None));
        assert_eq!(resolve_retry_reassign(Some("worker-b"), None), Some(Some("worker-b")));
        assert_eq!(resolve_retry_reassign(Some(" worker-b "), Some(false)), Some(Some("worker-b")));
        assert_eq!(resolve_retry_reassign(Some("   "), Some(false)), Some(None));
    }

    #[test]
    fn register_batch_check_cancel_allows_immediate_cancellation_and_cleans_up_on_drop() {
        let batch_id = format!("test-batch-{}", uuid::Uuid::new_v4());
        let (flag, guard) = register_batch_check_cancel(Some(batch_id.clone()));
        assert!(!flag.load(std::sync::atomic::Ordering::Acquire));

        // Cancel signal set before any blocking worker starts is immediately visible.
        if let Ok(map) = batch_check_cancels().lock() {
            let stored = map.get(&batch_id).expect("cancel flag must be registered eagerly");
            stored.store(true, std::sync::atomic::Ordering::Release);
        }
        assert!(flag.load(std::sync::atomic::Ordering::Acquire));

        drop(guard);
        let remaining = batch_check_cancels().lock().unwrap().contains_key(&batch_id);
        assert!(!remaining, "cancel guard drop must remove batch entry");
    }
}
