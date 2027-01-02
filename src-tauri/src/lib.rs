pub mod adapters;

pub(crate) use cliora_core::hex_lower;
pub(crate) use cliora_core::path_policy;

#[cfg(test)]
mod workspace_bridge_tests {
    #[cfg(unix)]
    #[test]
    fn a_symlink_inside_the_managed_tree_is_not_a_platform_alias() {
        let temp = tempfile::tempdir().unwrap();
        let real = temp.path().join("real");
        std::fs::create_dir(&real).unwrap();
        let link = temp.path().join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        assert!(!crate::path_policy::is_platform_directory_alias(&link));
        let error = crate::accounts::context::check_path(&link).unwrap_err();
        assert_eq!(error, "账号目录不可包含符号链接");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_temp_directory_under_the_var_alias_can_be_checked() {
        let temp = tempfile::tempdir().unwrap();
        crate::accounts::context::check_path(temp.path()).unwrap();
    }

    #[test]
    fn migrated_integrity_and_backup_keys_restore_existing_native_history() {
        use crate::credentials::{CredentialStore, LocalCredentialStore};
        use crate::native::transaction::{self, TextPatch};
        struct Migrating<'a> {
            local: &'a LocalCredentialStore,
            legacy: &'a LocalCredentialStore,
        }
        impl CredentialStore for Migrating<'_> {
            fn put(&self, id: &str, value: &str) -> Result<(), String> {
                self.local.put(id, value)
            }
            fn delete(&self, id: &str) -> Result<(), String> {
                self.local.delete(id)
            }
            fn get(&self, id: &str) -> Result<String, String> {
                self.lookup(id)?.ok_or_else(|| "missing".into())
            }
            fn lookup(&self, id: &str) -> Result<Option<String>, String> {
                self.local
                    .lookup_or_migrate(id, |id| self.legacy.lookup(id))
            }
        }
        let root = tempfile::tempdir().unwrap();
        let db = crate::database::Database::open(&root.path().join("app.db")).unwrap();
        let legacy = LocalCredentialStore::new(root.path().join("legacy"));
        let current = LocalCredentialStore::new(root.path().join("current"));
        let target = root.path().join("settings.json");
        std::fs::write(&target, "original configuration").unwrap();
        let outcome = transaction::apply_text(
            &db,
            &legacy,
            &[TextPatch {
                path: target.clone(),
                baseline: "original configuration".into(),
                contents: "updated configuration".into(),
                sensitive: true,
            }],
            |_| Ok(()),
        )
        .unwrap();
        let integrity = transaction::integrity_key(&db, &legacy).unwrap();
        let migration = Migrating {
            local: &current,
            legacy: &legacy,
        };
        assert_eq!(
            transaction::preview_backup(&db, &migration, &target, &outcome.transaction_id)
                .unwrap()
                .original,
            "original configuration"
        );
        assert_eq!(
            transaction::integrity_key(&db, &current).unwrap(),
            integrity
        );
        std::fs::remove_dir_all(root.path().join("legacy")).unwrap();
        transaction::restore_backup(
            &db,
            &current,
            &target,
            &outcome.transaction_id,
            "updated configuration",
            |_| Ok(()),
        )
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(target).unwrap(),
            "original configuration"
        );
    }
}
pub mod accounts;
pub mod attention;
pub(crate) use cliora_core::background_process;
pub mod acp;
pub mod acp_presets;
pub mod commands;
pub use cliora_core::credentials;
pub mod database;
pub use cliora_storage::env_vars;
pub use cliora_core::domain;
mod external;
pub mod history;
pub mod launch;
pub mod library;
pub mod git_context;
pub mod git_delivery;
pub mod git_status;
pub mod git_worktree;
pub use cliora_core::workspace_files;
pub mod mobile_remote;
pub mod native;
pub mod portable;
mod power;
pub(crate) use cliora_core::process_environment;
pub mod projects;
pub mod prompts;
pub mod secrets;
pub mod workspaces;
pub mod remote;
pub mod resources;
pub(crate) use cliora_core::safe_fs;
pub mod session_host;
mod session_baseline;
pub mod team;
mod text_redaction;
pub mod workbench_restore;
pub use cliora_core::terminal_replay;
mod terminal_program_resume;
mod terminal_paths;
pub mod tray;
pub mod twiglane;
pub mod usage;
mod window_state;
pub(crate) use cliora_core::windows_registry;
#[cfg(windows)]
#[path = "../../remote-agent/src/windows_security.rs"]
mod windows_security;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Both `ring` (tungstenite) and `aws-lc-rs` (reqwest) are unified on `rustls`, so we must
    // install a process-wide CryptoProvider before any `wss://` or TLS client initializes.
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    // The host-sync helper must run before the single-instance plugin, the webview
    // or any background work so a sync works with the desktop closed.
    if crate::remote::twiglane_sync::helper_entry() {
        return;
    }
    tauri::Builder::default()
        // single-instance 必须最先注册，并启用 deep-link feature 才能把第二个
        // 实例的系统链接转交给已经在运行的窗口。
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            tray::show_main(app)
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state == tauri_plugin_global_shortcut::ShortcutState::Pressed {
                        attention::open_next(app);
                    }
                })
                .build(),
        )
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            use tauri::{Listener, Manager};
            // The window must remain available when local storage needs repair.
            app.manage(commands::AppState::default());
            session_host::install(app.handle().clone());
            acp::install(app.handle().clone());
            team::install(app.handle().clone());
            {
                // Startup recovery moves leftover in_progress/verifying team tasks to
                // paused and releases stale leases without eagerly starting the IPC server.
                let team_handle = app.handle().clone();
                tauri::async_runtime::spawn_blocking(move || {
                    if let Some(db) = commands::app_database(&team_handle) {
                        let _ = team::recover_on_startup(&db);
                    }
                });
            }
            {
                // A local conversation's waiting prompts are kept with its restore record.
                let handle = app.handle().clone();
                acp::queue::install_sink(Box::new(move |id, state| {
                    if let Some(db) = commands::app_database(&handle) {
                        let _ = workbench_restore::save_queue(&db, id, state);
                    }
                }));
            }
            register_deep_link(app.handle());
            // Windows and Linux draw their own title bar (src/components/WindowControls.tsx), so the
            // native frame goes before the first paint. macOS keeps its Overlay title bar and traffic
            // lights from tauri.conf.json. On Windows the undecorated window keeps the system shadow
            // and Windows 11 rounded corners; resizing from the edges is handled by Tauri.
            #[cfg(any(target_os = "windows", target_os = "linux"))]
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_decorations(false);
                #[cfg(target_os = "windows")]
                let _ = window.set_shadow(true);
            }
            app.manage(attention::AttentionState::default());
            // The window is created hidden. Place it after the frame is settled, then show it;
            // the focus event that follows needs the attention state above.
            window_state::restore_and_show(app.handle());
            tray::setup(app);
            attention::install(app.handle());
            let attention_handle = app.handle().clone();
            tauri::async_runtime::spawn_blocking(move || attention::apply_settings(&attention_handle));
            // Generating ACP turns keep the system awake unless the preference is off.
            power::install();
            let power_handle = app.handle().clone();
            tauri::async_runtime::spawn_blocking(move || power::apply_settings(&power_handle));
            // The secret broker serves the CLI (and later MCP) helper for this user
            // session; every request is authorized and audited here.
            commands::start_secret_broker(app.handle());
            mobile_remote::install(app.handle().clone());
            let usage_handle = app.handle().clone();
            std::thread::spawn(move || {
                // Poll the saved-query schedule every five seconds. History
                // spending has no dependency on quota refreshes.
                let mut next_budget = std::time::Instant::now();
                loop {
                    let now = std::time::Instant::now();
                    let check_budget = now >= next_budget;
                    if check_budget {
                        next_budget = now + std::time::Duration::from_secs(60);
                    }
                    let _ = commands::usage_background_tick(&usage_handle, check_budget);
                    std::thread::sleep(std::time::Duration::from_secs(5));
                }
            });
            let sync_handle = app.handle().clone();
            std::thread::spawn(move || loop {
                let _ = commands::sync_background_tick(&sync_handle);
                std::thread::sleep(std::time::Duration::from_secs(60));
            });
            let upload_handle = app.handle().clone();
            std::thread::spawn(move || loop {
                commands::upload_cleanup_tick(&upload_handle);
                std::thread::sleep(std::time::Duration::from_secs(60 * 60));
            });
            // ADR-4：启动后延迟自动检查一次更新，失败（网络/渠道不可用）静默忽略。
            let update_handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(20));
                tauri::async_runtime::block_on(auto_check_update(update_handle));
            });
            let handle = app.handle().clone();
            app.listen("cliora:bindings-changed", move |_| {
                tray::schedule_refresh(&handle);
            });
            let handle = app.handle().clone();
            app.listen("cliora:projects-changed", move |_| {
                tray::schedule_refresh(&handle);
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            use tauri::{Emitter, Manager};
            if window.label() != "main" {
                return;
            }
            if let tauri::WindowEvent::Focused(true) = event {
                attention::reconcile_badge(window.app_handle());
                mobile_remote::notify_window_focused();
                return;
            }
            if matches!(
                event,
                tauri::WindowEvent::Moved(_)
                    | tauri::WindowEvent::Resized(_)
                    | tauri::WindowEvent::ScaleFactorChanged { .. }
            ) {
                window_state::changed(window.app_handle());
                return;
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                window_state::flush(window.app_handle());
                let status = window.app_handle().state::<tray::TrayState>().status();
                if status.available {
                    if let Err(error) = window.hide() {
                        let _ = window.show();
                        let _ = window.app_handle().emit(
                            "cliora:tray-error",
                            format!("无法将窗口留在托盘，主窗口保持打开：{error}"),
                        );
                    }
                } else {
                    let _ = window.show();
                    let _ = window.set_focus();
                    let _ = window.app_handle().emit(
                        "cliora:tray-error",
                        status.error.unwrap_or_else(|| {
                            "托盘宿主不可用；主窗口保持打开，可在设置中完全退出".into()
                        }),
                    );
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::account_capabilities,
            commands::discover_native_logins,
            commands::adopt_native_codex_account,
            commands::adopt_native_account,
            commands::list_accounts,
            commands::account_impact,
            commands::create_account,
            commands::rename_account,
            commands::delete_account,
            commands::open_account_login_link,
            commands::start_account_login,
            commands::cancel_account_login,
            commands::check_account,
            commands::logout_account,
            commands::usage_presets,
            commands::ensure_profile_usage,
            commands::usage_builtin_script,
            commands::list_usage_cache,
            commands::list_usage_samples,
            commands::refresh_usage_query,
            commands::cancel_usage_refresh,
            commands::list_usage_queries,
            commands::create_usage_test,
            commands::cancel_usage_test,
            commands::test_usage_query,
            commands::get_usage_query,
            commands::save_usage_query,
            commands::delete_usage_query,
            commands::merge_registered_native_edits,
            commands::list_portable_items,
            commands::export_portable_bundle,
            commands::preview_portable_bundle,
            commands::apply_portable_bundle,
            commands::cancel_portable_preview,
            commands::get_webdav_status,
            commands::configure_webdav,
            commands::set_webdav_enabled,
            commands::retry_restore_blocker,
            commands::sync_webdav_now,
            commands::resolve_webdav_conflict,
            commands::preview_webdav_conflict,
            commands::refresh_history,
            commands::cancel_history_refresh,
            commands::get_history_scan_progress,
            commands::list_history_scans,
            commands::list_history_sessions,
            commands::history_search_previews,
            commands::get_history_session,
            commands::set_history_favorite,
            commands::set_history_project,
            commands::get_usage_report,
            commands::list_history_prices,
            commands::save_history_price,
            commands::copy_history_resume_command,
            commands::resume_history_session,
            commands::export_history_session,
            commands::query_prompts,
            commands::get_prompt,
            commands::save_prompt,
            commands::apply_prompt_batch,
            commands::preview_prompt_import,
            commands::delete_prompt,
            commands::record_prompt_usage,
            commands::query_env_groups,
            commands::get_env_group,
            commands::save_env_group,
            commands::delete_env_group,
            commands::record_env_group_usage,
            commands::set_env_group_auto_attach,
            commands::reveal_env_group_secret,
            commands::list_prompt_secrets,
            commands::list_prompt_secret_page,
            commands::create_prompt_secret,
            commands::rename_prompt_secret,
            commands::update_prompt_secret_value,
            commands::delete_prompt_secret,
            commands::resolve_prompt_secret_references,
            commands::list_secret_executors,
            commands::save_secret_executor,
            commands::delete_secret_executor,
            commands::list_secret_installations,
            commands::create_secret_installation,
            commands::revoke_secret_installation,
            commands::restore_cli_installation,
            commands::delete_cli_installation,
            commands::list_secret_grants,
            commands::grant_secret_usage,
            commands::set_secret_direct_read,
            commands::revoke_secret_usage,
            commands::secret_broker_status,
            commands::answer_prompt_secret_approval,
            commands::list_secret_audit,
            commands::secret_cli_context,
            commands::secret_access_options,
            commands::secret_mcp_status,
            commands::set_secret_mcp_enabled,
            commands::check_secret_mcp_health,
            commands::revoke_secret_mcp_installation,
            commands::list_library_items,
            commands::list_library_titles,
            commands::save_library_item,
            commands::delete_library_item,
            commands::list_remote_library_items,
            commands::save_remote_library_item,
            commands::delete_remote_library_item,
            commands::list_remote_rule_placements,
            commands::sync_remote_rule_clients,
            commands::list_mcp_definitions,
            commands::save_mcp_definition,
            commands::delete_mcp_definition,
            commands::export_mcp_definition,
            commands::remove_native_mcp,
            commands::set_external_mcp_enabled,
            commands::list_native_mcp,
            commands::list_mcp_placements,
            commands::scan_native_agents,
            commands::operate_native_agent,
            commands::scan_native_plugins,
            commands::preview_native_plugins,
            commands::operate_native_plugin,
            commands::operate_remote_plugin,
            commands::inspect_remote_plugin,
            commands::discover_remote_native_logins,
            commands::inspect_native_plugin,
            commands::read_native_plugin_file,
            commands::reveal_native_plugin_path,
            commands::save_native_plugin_file,
            commands::get_managed_mcp_enabled,
            commands::preview_mcp_targets,
            commands::preview_mcp_draft,
            commands::commit_mcp_draft,
            commands::distribute_mcp,
            commands::preview_rule_targets,
            commands::apply_rule_targets,
            commands::list_rule_placements,
            commands::sync_rule_clients,
            commands::list_memories,
            commands::list_all_memories,
            commands::read_memory,
            commands::read_memories,
            commands::set_memory_switch_group,
            commands::save_memory,
            commands::delete_memory,
            commands::set_memory_enabled,
            commands::set_skill_in_library,
            commands::list_skill_packages,
            commands::preview_skill_local,
            commands::import_skill_local,
            commands::preview_skill_draft,
            commands::save_skill_draft,
            commands::preview_skill_https_zip,
            commands::import_skill_https_zip,
            commands::list_skill_zip_entries,
            commands::preview_skill_local_zip,
            commands::import_skill_local_zip,
            commands::list_skill_installations,
            commands::list_skill_recovery_issues,
            commands::scan_native_skills,
            commands::read_native_skill,
            commands::analyze_skill_document,
            commands::list_native_skill_files,
            commands::read_native_skill_file,
            commands::resolve_native_skill_references,
            commands::read_native_skill_reference,
            commands::save_native_skill,
            commands::preview_skill_target,
            commands::install_skill,
            commands::remove_skill,
            commands::delete_skill_package,
            commands::get_bootstrap,
            commands::sync_attention_snapshot,
            commands::notify_turn_completed,
            commands::set_notification_settings,
            commands::set_power_settings,
            commands::notification_status,
            commands::request_notification_permission,
            commands::list_cli_adapters,
            commands::open_external_url,
            commands::open_workbench_path,
            commands::list_business_workspaces,
            commands::create_business_workspace,
            commands::rename_business_workspace,
            commands::delete_business_workspace,
            commands::scan_workspace_repositories,
            commands::cancel_workspace_scan,
            commands::add_workspace_repositories,
            commands::remove_workspace_repository,
            commands::favorite_workspace_repository,
            commands::relink_workspace_repository,
            commands::preview_workspace_manifest,
            commands::preview_workspace_link,
            commands::attach_workspace_manifest,
            commands::export_workspace_manifest,
            commands::refresh_workspace_manifest,
            commands::list_workspace_session_contexts,
            commands::launch_workspace_cli,
            commands::list_projects,
            commands::add_project,
            commands::relink_project,
            commands::rename_project,
            commands::remove_project,
            commands::open_project_directory,
            commands::set_project_tool,
            commands::set_project_model_override,
            commands::get_launch_settings,
            commands::set_preferred_terminal,
            commands::set_custom_terminal,
            commands::set_default_launch_mode,
            commands::set_launch_interaction,
            commands::acp_dependency_probe,
            commands::acp_dependency_latest_version,
            commands::acp_dependency_installed,
            commands::list_acp_sessions,
            commands::acp_events_ack,
            commands::acp_session,
            commands::acp_prompt,
            commands::acp_queue,
            commands::acp_authenticate,
            commands::acp_respond_elicitation,
            commands::acp_respond_url_elicitation,
            commands::acp_open_elicitation_url,
            commands::acp_logout,
            commands::acp_cancel_work_item,
            commands::acp_cancel_request,
            commands::acp_compact,
            commands::acp_load_subagent_history,
            commands::acp_outgoing_requests,
            commands::preview_launch,
            commands::acp_list_files,
            commands::acp_read_image,
            commands::acp_read_workspace_image,
            commands::acp_media,
            commands::acp_native_sessions,
            commands::acp_delete_native_session,
            commands::acp_cancel,
            commands::acp_force_stop,
            commands::acp_respond_permission,
            commands::acp_respond_access,
            commands::acp_revoke_grants,
            commands::acp_kill_terminal,
            commands::acp_set_mode,
            commands::acp_set_config,
            commands::acp_close,
            commands::acp_endpoints,
            commands::acp_save_endpoint,
            commands::acp_delete_endpoint,
            commands::acp_test_endpoint,
            commands::acp_test_endpoint_draft,
            commands::acp_start_endpoint,
            commands::list_acp_launch_presets,
            commands::save_acp_launch_preset,
            commands::delete_acp_launch_preset,
            commands::acp_reconnect,
            commands::acp_resume_session,
            commands::acp_worktree_changes,
            commands::acp_worktree_file_diff,
            commands::acp_checkpoints,
            commands::acp_preview_revert,
            commands::acp_revert_checkpoint,
            commands::acp_review_file_diff,
            commands::acp_revert_hunk,
            commands::acp_undo_revert,
            commands::acp_fork_session,
            commands::acp_export_markdown,
            commands::acp_draft_attachments_get,
            commands::acp_draft_attachments_set,
            commands::acp_draft_attachments_delete,
            commands::acp_set_auto_approve,
            commands::acp_set_permission_profile,
            commands::acp_config_catalog_list,
            commands::acp_config_catalog_record,
            commands::acp_config_catalog_import,
            commands::acp_custom_agents_list,
            commands::acp_custom_agents_enabled,
            commands::acp_custom_agent_save,
            commands::acp_custom_agent_delete,
            commands::acp_custom_agent_store_secret,
            commands::acp_custom_agent_test,
            commands::acp_start_custom_agent,
            commands::acp_registry_sources,
            commands::acp_registry_save_source,
            commands::acp_registry_delete_source,
            commands::acp_registry_fetch,
            commands::acp_registry_install_agent,
            commands::acp_add_permission_rule,
            commands::acp_permission_rules_list,
            commands::acp_permission_rule_delete,
            commands::set_worktree_launch,
            commands::launch_cli,
            commands::list_workbench_sessions,
            commands::list_workbench_restore_sessions,
            commands::restore_workbench_sessions,
            commands::restore_workbench_session,
            commands::checkpoint_workbench_sessions,
            commands::forget_workbench_restore,
            commands::get_workbench_grid_layout,
            commands::save_workbench_grid_layout,
            commands::list_remote_sessions,
            commands::list_remote_history,
            commands::list_remote_native_history,
            commands::list_remote_native_history_snapshot,
            commands::get_remote_native_history,
            commands::copy_remote_history_resume_command,
            commands::resume_remote_history_session,
            commands::replay_workbench_session,
            commands::workbench_git_context,
            commands::git_worktrees,
            commands::resolve_git_roots,
            commands::workspace_list_files,
            commands::workspace_git_changes,
            commands::workspace_git_file_diff,
            commands::workspace_compare_file_diff,
            commands::open_companion_terminal,
            commands::list_companion_terminals,
            commands::close_companion_terminal,
            commands::worktree_base_preview,
            commands::worktree_base_update,
            commands::worktree_status,
            commands::worktree_prepare,
            commands::save_worktree_prepare,
            commands::worktree_copy_files,
            commands::save_worktree_copy_files,
            commands::worktree_default_base,
            commands::save_worktree_default_base,
            commands::workbench_code_status,
            commands::twiglane_start_review,
            commands::twiglane_start_directory_review,
            commands::twiglane_review_state,
            commands::twiglane_review_link,
            commands::twiglane_feedback_link,
            commands::twiglane_feedback_send,
            commands::twiglane_feedback_dismiss,
            commands::list_worktree_ledger,
            commands::inspect_worktree_cleanup,
            commands::cleanup_worktree,
            commands::git_delivery_status,
            commands::git_delivery_draft_commit,
            commands::git_delivery_stage,
            commands::git_delivery_unstage,
            commands::git_delivery_stage_hunk,
            commands::git_delivery_unstage_hunk,
            commands::git_delivery_commit,
            commands::git_delivery_merge_worktree,
            commands::git_delivery_push,
            commands::git_delivery_create_pr,
            commands::workspace_list_tree,
            commands::workspace_read_file,
            commands::set_workbench_directory,
            commands::write_workbench_session,
            commands::resize_workbench_session,
            commands::close_workbench_session,
            commands::upload_session_files,
            commands::stage_session_paste_files,
            commands::reattach_workbench_session,
            commands::cli_latest_version,
            commands::maintain_registered_cli,
            commands::maintain_remote_cli,
            commands::cancel_cli_maintenance,
            commands::get_tray_status,
            commands::quit_app,
            commands::window_start_dragging,
            commands::set_registered_managed_tools,
            commands::list_profile_choices,
            commands::get_registered_tool_workspace,
            commands::get_registered_tool_context,
            commands::set_registered_custom_cli_path,
            commands::save_registered_native_profile,
            commands::compare_configuration_current,
            commands::rebase_configuration_current,
            commands::preview_configuration_backup,
            commands::restore_configuration_backup,
            commands::begin_configuration_draft,
            commands::update_configuration_draft,
            commands::select_configuration_credential,
            commands::set_configuration_draft_secret,
            commands::remove_configuration_draft_secret,
            commands::reveal_configuration_draft_secret,
            commands::cancel_configuration_draft,
            commands::cancel_configuration_requests,
            commands::add_configuration_models,
            commands::list_configuration_models,
            commands::check_configuration_connection,
            commands::save_configuration_draft,
            commands::common_influence,
            commands::apply_common_configuration,
            commands::describe_configuration,
            commands::open_configuration_draft,
            commands::edit_configuration_draft,
            commands::replace_configuration_text,
            commands::save_registered_common_config,
            commands::apply_registered_native_profile,
            commands::reapply_account_profile,
            commands::compare_registered_application,
            commands::apply_compared_application,
            commands::inspect_registered_native_draft,
            commands::prepare_registered_native_import,
            commands::prepare_registered_native_import_from_disk,
            commands::read_registered_native_file_for_edit,
            commands::save_registered_native_file,
            commands::list_native_backups,
            commands::preview_native_backup,
            commands::restore_native_backup,
            commands::preview_registered_native_profile,
            commands::list_preserved_profiles,
            commands::set_managed_tools,
            commands::set_theme,
            commands::set_language,
            commands::set_remote_ssh_enabled,
            commands::set_agent_teams_enabled,
            commands::set_agent_teams_auto_resume,
            commands::list_remote_targets,
            commands::cancel_remote_operation,
            commands::save_remote_target,
            commands::list_remote_saved_passwords,
            commands::delete_remote_target,
            commands::host_sync_begin,
            commands::host_sync_receive,
            commands::list_remote_projects,
            commands::list_remote_directories,
            commands::create_remote_directory,
            commands::list_remote_directory_receipts,
            commands::save_remote_directory_receipt,
            commands::save_remote_project,
            commands::delete_remote_project,
            commands::test_remote_target,
            commands::probe_remote_cli,
            commands::probe_remote_clis,
            commands::list_local_remote_agents,
            commands::import_local_remote_agent,
            commands::get_remote_write_snapshot,
            commands::list_remote_write_receipts,
            commands::inspect_remote_write,
            commands::get_remote_tool_store,
            commands::save_remote_tool_store,
            commands::delete_remote_tool_profile,
            commands::get_remote_resource_store,
            commands::list_remote_resource_stores,
            commands::save_remote_resource_store,
            commands::import_remote_skill_directory,
            commands::set_tool_icon,
            commands::get_tool_workspace,
            commands::set_custom_cli_path,
            commands::save_native_profile,
            commands::delete_native_profile,
            commands::save_common_config,
            commands::apply_native_profile,
            commands::recover_native_transactions,
            commands::set_connection_secret,
            commands::get_connection_secret,
            commands::launch_cli_login,
            commands::read_native_rule,
            commands::list_native_rule_files,
            commands::save_native_rule_file,
            commands::create_native_rule_file,
            commands::delete_native_rule_file,
            commands::set_native_rule_file_enabled,
            commands::get_skill_enabled,
            commands::set_skill_enabled,
            commands::set_observed_skill_enabled,
            commands::get_native_rule_enabled,
            commands::set_native_rule_enabled,
            commands::save_native_rule,
            commands::list_provider_models,
            commands::test_provider_connection,
            commands::test_registered_provider_connection,
            commands::inspect_native_draft,
            commands::prepare_native_import,
            commands::prepare_native_import_from_disk,
            commands::read_native_file_for_edit,
            commands::set_codex_reasoning_effort,
            commands::preview_native_profile,
            commands::mobile_remote_status,
            commands::mobile_remote_update_config,
            commands::mobile_remote_issue_pairing_ticket,
            commands::mobile_remote_start_quick_tunnel,
            commands::mobile_remote_stop_quick_tunnel,
            commands::mobile_remote_reconnect_relay,
            commands::mobile_remote_diagnose,
            commands::mobile_remote_list_devices,
            commands::mobile_remote_set_device_permission,
            commands::mobile_remote_revoke_device,
            commands::mobile_remote_list_notify_channels,
            commands::mobile_remote_save_notify_channel,
            commands::mobile_remote_delete_notify_channel,
            commands::mobile_remote_test_notify_channel,
            commands::mobile_remote_list_audit,
            commands::mobile_remote_reclaim_pty_width,
            commands::mobile_remote_list_pty_grids,
            commands::set_onboarding_completed,
            commands::team_list,
            commands::team_get_detail,
            commands::team_get_board,
            commands::team_get_overview,
            commands::team_get_graph,
            commands::team_get_task,
            commands::team_get_activity,
            commands::team_task_choices,
            commands::team_create,
            commands::team_add_member,
            commands::team_update_member,
            commands::team_remove_member,
            commands::team_launch_member,
            commands::team_bind_member_session,
            commands::team_stop_member,
            commands::team_update_limits,
            commands::team_set_orchestration_mode,
            commands::team_dispatch_ready,
            commands::team_nudge_terminal_member,
            commands::team_recover,
            commands::team_auto_resume_pending,
            commands::team_pause,
            commands::team_resume,
            commands::team_disband,
            commands::team_complete,
            commands::team_delete,
            commands::team_create_tasks,
            commands::team_update_task,
            commands::team_claim_task,
            commands::team_complete_task,
            commands::team_approve_task_gate,
            commands::team_retry_task,
            commands::team_reassign_task,
            commands::team_skip_task,
            commands::team_send_message,
            commands::team_list_mailbox,
            commands::team_read_inbox,
            commands::team_check_lease_conflicts,
            commands::team_record_member_usage,
            commands::list_workbench_compare_groups,
            commands::save_workbench_compare_group,
            commands::delete_workbench_compare_group,
            commands::workbench_meta::read_workbench_meta,
            commands::workbench_meta::apply_workbench_edits,
            commands::list_workbench_session_meta,
            commands::upsert_workbench_session_meta,
            commands::delete_workbench_session_meta,
            commands::migrate_workbench_meta_from_legacy,
            commands::acp_side_question,
            commands::batch_check_registered_connections,
            commands::cancel_batch_connection_check,
            commands::run_doctor,
            commands::scan_installed_tools_fast,
            commands::probe_mcp_server,
            commands::inspect_github_skills,
            commands::preview_github_selection,
            commands::import_github_selection,
            commands::preview_github_skill,
            commands::import_github_skill,
            commands::search_public_skill_index,
            commands::check_skill_updates,
            commands::check_all_skill_updates,
            commands::apply_skill_update,
            commands::list_quota_alerts,
            commands::start_history_fts_backfill,
            commands::get_history_fts_backfill_progress,
            commands::cancel_history_fts_backfill,
            commands::export_history_sessions_batch,
            commands::preview_ssh_config_import,
            commands::import_ssh_config_hosts,
            commands::probe_remote_target_health
        ])
        .build(tauri::generate_context!())
        .expect("failed to run Cliora")
        .run(handle_run_event);
}

/// 开发构建和 Linux 的 packaged 应用不会经过安装包写好的 scheme 注册，
/// 必须在这里运行期注册；已由安装包注册的 Windows 正式构建不重复写注册表。
fn register_deep_link(app: &tauri::AppHandle) {
    #[cfg(any(all(debug_assertions, target_os = "windows"), target_os = "linux"))]
    {
        use tauri_plugin_deep_link::DeepLinkExt;
        if let Err(error) = app.deep_link().register_all() {
            eprintln!("cliora:// 协议没有注册成功：{error}");
        }
    }
    #[cfg(not(any(all(debug_assertions, target_os = "windows"), target_os = "linux")))]
    let _ = app;
}

/// 自动更新检查（ADR-4）：发现更新时广播事件由前端提示；无更新或失败均静默。
async fn auto_check_update(handle: tauri::AppHandle) {
    use tauri::Emitter;
    use tauri_plugin_updater::UpdaterExt;
    let Ok(updater) = handle.updater() else {
        return;
    };
    if let Ok(Some(update)) = updater.check().await {
        let _ = handle.emit(
            "cliora:update-available",
            serde_json::json!({ "version": update.version, "notes": update.body }),
        );
    }
}

/// Idempotent exit checkpoint guard so `ExitRequested` and `Exit` (macOS Dock/Cmd+Q)
/// both guarantee workbench and team anchor persistence without double-running.
fn run_exit_checkpoint_once(app: &tauri::AppHandle) {
    use std::sync::atomic::{AtomicBool, Ordering};
    static EXIT_CHECKPOINTED: AtomicBool = AtomicBool::new(false);
    if !EXIT_CHECKPOINTED.swap(true, Ordering::AcqRel) {
        if let Err(error) = commands::checkpoint_workbench(app) {
            eprintln!("工作台恢复检查点保存失败：{error}");
        }
    }
}

/// Dock click on macOS. A hidden main window stays hidden unless we show it.
fn handle_run_event(app: &tauri::AppHandle, event: tauri::RunEvent) {
    if matches!(event, tauri::RunEvent::ExitRequested { .. }) {
        window_state::flush(app);
        mobile_remote::shutdown();
        run_exit_checkpoint_once(app);
        // Shut down team runtime before closing ACP/PTY transports so child exit
        // callbacks cannot overwrite live members as stopped or downgrade verifying tasks.
        team::shutdown();
        acp::shutdown();
        session_host::shutdown();
        remote::agent_pool::shutdown_all();
    } else if matches!(event, tauri::RunEvent::Exit) {
        // Quitting from the macOS application menu or Dock skips ExitRequested.
        window_state::flush(app);
        run_exit_checkpoint_once(app);
        // Double-cleanup safety net to guarantee quick-tunnel and remote listeners never leak.
        team::shutdown();
        mobile_remote::shutdown();
        acp::shutdown();
        session_host::shutdown();
        remote::agent_pool::shutdown_all();
    }
    #[cfg(target_os = "macos")]
    if let tauri::RunEvent::Reopen {
        has_visible_windows: false,
        ..
    } = event
    {
        tray::show_main(app);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, event);
}

#[cfg(test)]
pub(crate) mod test_support {
}
