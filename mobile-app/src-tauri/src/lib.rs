//! Standalone Tauri 2 Mobile companion Rust library (`cliora_mobile_lib`) for Cliora remote control.
//!
//! Built with `crate-type = ["staticlib", "cdylib", "rlib"]` and `#[cfg_attr(mobile, tauri::mobile_entry_point)]`
//! for iOS and Android native targets while remaining fully testable on Linux hosts.

pub mod commands;
pub mod connection;
pub mod discovery;
pub mod notifications;
pub mod storage;
pub mod sync;
pub mod transport;

use std::path::PathBuf;
use std::sync::Arc;

use tauri::{Emitter, Manager};
use tauri_plugin_notification::NotificationExt;

use crate::commands::MobileAppState;
use crate::connection::{CompanionEvent, ConnectionConfig, MobileConnectionManager};
use crate::notifications::{
    resolve_action_route, NotificationRouteRegistry, TauriNotificationDispatcher,
    LOCAL_NOTIFICATION_ACTION_EVENT,
};
use crate::storage::MobileStore;

/// Unified Tauri WebView event channel for all companion updates.
pub const COMPANION_EVENT_NAME: &str = "cliora-mobile:event";

/// Convenience Tauri WebView event channel carrying the latest [`connection::ConnectionStatus`].
pub const CONNECTION_STATUS_EVENT_NAME: &str = "cliora-mobile:connection-status";

fn resolve_store_dir(app: &tauri::App) -> PathBuf {
    app.path()
        .app_data_dir()
        .ok()
        .or_else(|| dirs::data_local_dir().map(|dir| dir.join("com.cliora.mobile")))
        .unwrap_or_else(|| std::env::temp_dir().join("cliora-mobile"))
}

/// Tauri 2 Mobile & Desktop preview entry point.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init());
    #[cfg(any(target_os = "android", target_os = "ios"))]
    let builder = builder.plugin(tauri_plugin_barcode_scanner::init());

    builder
        .setup(|app| {
            let data_dir = resolve_store_dir(app);
            let store = Arc::new(
                MobileStore::open(data_dir)
                    .map_err(|err| std::io::Error::other(err.to_string()))?,
            );
            let route_registry = Arc::new(NotificationRouteRegistry::new());
            let dispatcher = Arc::new(TauriNotificationDispatcher::new(
                app.handle().clone(),
                Arc::clone(&route_registry),
            ));
            let manager =
                MobileConnectionManager::new(store, dispatcher, ConnectionConfig::default());

            // Bridge live companion events to the mobile WebView.
            let mut event_rx = manager.subscribe_events();
            let app_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    match event_rx.recv().await {
                        Ok(event) => {
                            if let CompanionEvent::ConnectionStatusChanged(ref status) = event {
                                let _ = app_handle.emit(CONNECTION_STATUS_EVENT_NAME, status);
                            }
                            let _ = app_handle.emit(COMPANION_EVENT_NAME, &event);
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            });

            // Forward native OS notification taps to the mobile WebView for host/session routing.
            let tap_app = app.handle().clone();
            let tap_registry = Arc::clone(&route_registry);
            let _ = app.notification().on_action(move |performed| {
                if performed.action_id() == "dismiss" {
                    return;
                }
                if let Some(route) = performed.notification().and_then(|notification| {
                    resolve_action_route(notification.extra(), notification.id(), &tap_registry)
                }) {
                    let _ = tap_app.emit(LOCAL_NOTIFICATION_ACTION_EVENT, &route);
                }
            });

            app.manage(MobileAppState { manager });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::mobile_get_device_identity,
            commands::mobile_update_device_name,
            commands::mobile_inspect_pairing_uri,
            commands::mobile_pair_host,
            commands::mobile_list_hosts,
            commands::mobile_select_host,
            commands::mobile_remove_host,
            commands::mobile_update_host_endpoints,
            commands::mobile_set_host_enabled,
            commands::mobile_connect_enabled_hosts,
            commands::mobile_connect,
            commands::mobile_disconnect,
            commands::mobile_get_connection_status,
            commands::mobile_get_all_connection_statuses,
            commands::mobile_get_session_connection_state,
            commands::mobile_notify_foreground,
            commands::mobile_send_rpc,
            commands::mobile_get_sync_cursors,
            commands::mobile_get_overview,
            commands::mobile_get_cached_overview,
            commands::mobile_dispatch_local_notification,
            commands::mobile_set_notification_context,
            commands::mobile_native_capabilities,
            commands::mobile_discover_lan_hosts,
            commands::mobile_apply_discovered_host_route,
            commands::mobile_export_profile_backup,
            commands::mobile_import_profile_backup,
            commands::mobile_storage_status,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Cliora Mobile companion application");
}
