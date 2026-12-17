//! Typed workbench, ACP, diff/checkpoint, PTY, quick-launch, and read-only overview RPC handler (R3–R10).

use std::collections::HashSet;
use std::sync::Arc;

use mobile_protocol::{
    AcpHunkRevertOutcomePayload, AcpRevertOutcomePayload, AcpUndoOutcomePayload, ActionAckPayload,
    AuditEventKind, AuditOutcome, DevicePermission, ElicitationAction, ErrorCode,
    HostStatusPayload, LaunchCatalogPayload, OverviewSnapshotPayload, PtyWidthOwner,
    RemoteAcpAttachment, RemoteAcpForkPrompt, RemoteLaunchInteraction, RemoteLaunchMode,
    RemoteLaunchRequest, RewindTarget, RpcErrorPayload, RpcRequest, RpcResponse, RpcResult,
    SubscribeResult, TransportKind, WorkbenchSnapshotPayload, PROTOCOL_NAME,
};
use serde_json::{json, Value};
use tauri::AppHandle;

use crate::acp::checkpoint::AcpHunkRange;
use crate::acp::queue::{QueueOp, QueuedAttachment};
use crate::acp::AcpAttachment;
use crate::adapters::LaunchMode;
use crate::database::Database;
use crate::history::HistoryFilter;
use crate::mobile_remote::attention::{
    build_remote_project_host_map, collect_live_attention_with_db, resolve_pty_remote_host,
    RemoteProjectHostMap,
};
use crate::mobile_remote::events::acp_catch_up;
use crate::mobile_remote::storage::{get_device, load_config, record_audit, unix_now_secs};

/// Execution context for one authenticated remote RPC call.
#[derive(Clone)]
pub struct RpcContext {
    pub db: Arc<Database>,
    pub app: Option<AppHandle>,
    pub device_id: String,
    pub device_name: String,
    pub transport: TransportKind,
}

/// Dispatch an already-authorized `RpcRequest` and return a typed `RpcResult`.
pub async fn dispatch_rpc(ctx: RpcContext, request: RpcRequest) -> RpcResult {
    match tokio::task::spawn_blocking(move || dispatch_blocking(&ctx, request)).await {
        Ok(Ok(response)) => RpcResult::Ok { data: response },
        Ok(Err(error)) => RpcResult::Err { error },
        Err(join_err) => RpcResult::Err {
            error: RpcErrorPayload::new(
                ErrorCode::InternalError,
                format!("RPC task failed: {join_err}"),
            ),
        },
    }
}

fn dispatch_blocking(ctx: &RpcContext, request: RpcRequest) -> Result<RpcResponse, RpcErrorPayload> {
    match request {
        RpcRequest::HostStatus => handle_host_status(ctx),
        RpcRequest::Subscribe {
            acp_cursors,
            pty_offsets,
        } => handle_subscribe(ctx, acp_cursors, pty_offsets),
        RpcRequest::WorkbenchSnapshot => handle_workbench_snapshot(ctx),
        RpcRequest::AttentionList => {
            let attn = collect_live_attention_with_db(Some(&ctx.db));
            Ok(RpcResponse::AttentionList {
                items: attn.items,
                secret_notices: attn.secret_notices,
            })
        }

        // --- ACP Read ---
        RpcRequest::AcpListSessions => {
            let sessions = crate::acp::list()
                .into_iter()
                .filter_map(|s| serde_json::to_value(s).ok())
                .collect();
            Ok(RpcResponse::AcpSessions { sessions })
        }
        RpcRequest::AcpGetSnapshot { session_id } => {
            let snap = crate::acp::snapshot(&session_id).map_err(map_session_error)?;
            let value = to_json(&snap)?;
            Ok(RpcResponse::AcpSnapshot { session: value })
        }
        RpcRequest::AcpCatchUp {
            session_id,
            after_seq,
        } => {
            let payload = acp_catch_up(&session_id, after_seq).map_err(map_session_error)?;
            Ok(RpcResponse::AcpCatchUp(payload))
        }
        RpcRequest::AcpGetMedia {
            session_id,
            media_id,
        } => {
            let blob = crate::acp::media_blob(&session_id, &media_id)
                .map_err(|err| RpcErrorPayload::new(ErrorCode::NotFound, err))?;
            Ok(RpcResponse::AcpMedia {
                mime_type: blob.mime_type,
                data_base64: blob.data_base64,
            })
        }
        RpcRequest::AcpGetWorktreeDiff { session_id } => {
            let diff = crate::acp::worktree_changes(&session_id).map_err(map_session_error)?;
            Ok(RpcResponse::AcpWorktreeDiff {
                diff: to_json(&diff)?,
            })
        }
        RpcRequest::AcpGetWorktreeFileDiff { session_id, path } => {
            let diff =
                crate::acp::worktree_file_diff(&session_id, &path).map_err(map_session_error)?;
            Ok(RpcResponse::AcpWorktreeFileDiff {
                diff: to_json(&diff)?,
            })
        }
        RpcRequest::AcpReviewFileDiff {
            session_id,
            scope,
            path,
        } => {
            let diff =
                crate::acp::review_file_diff(&session_id, &scope, &path).map_err(map_session_error)?;
            Ok(RpcResponse::AcpReviewFileDiff {
                diff: to_json(&diff)?,
            })
        }
        RpcRequest::AcpListCheckpoints { session_id } => {
            let list = crate::acp::checkpoints(&session_id).map_err(map_session_error)?;
            Ok(RpcResponse::AcpCheckpoints {
                checkpoints: to_json(&list)?,
            })
        }
        RpcRequest::AcpPreviewRewind { session_id, target } => match target {
            RewindTarget::Turn { turn_id, path } => {
                let preview = crate::acp::preview_revert(&session_id, &turn_id, path.as_deref())
                    .map_err(map_session_error)?;
                Ok(RpcResponse::AcpRewindPreview {
                    preview: to_json(&preview)?,
                })
            }
            RewindTarget::Hunk { scope, path, .. } => {
                let review = crate::acp::review_file_diff(&session_id, &scope, &path)
                    .map_err(map_session_error)?;
                Ok(RpcResponse::AcpRewindPreview {
                    preview: to_json(&review)?,
                })
            }
        },
        RpcRequest::AcpListFiles {
            session_id,
            query,
            limit,
        } => {
            let list = crate::acp::list_files(
                &session_id,
                query.as_deref().unwrap_or_default(),
                limit.unwrap_or(50) as usize,
            )
            .map_err(map_session_error)?;
            Ok(RpcResponse::AcpFiles {
                files: to_json(&list)?,
            })
        }

        // --- ACP Control ---
        RpcRequest::AcpSendPrompt {
            session_id,
            text,
            attachments,
        } => {
            let mapped = map_attachments(&attachments);
            crate::acp::prompt_with(&session_id, &text, &mapped, None)
                .map_err(map_session_error)?;
            Ok(RpcResponse::ActionAck(ActionAckPayload {
                settled: true,
                already_settled: false,
                detail: None,
            }))
        }
        RpcRequest::AcpStopTurn { session_id } => {
            crate::acp::cancel(&session_id).map_err(map_session_error)?;
            Ok(RpcResponse::ActionAck(ActionAckPayload {
                settled: true,
                already_settled: false,
                detail: None,
            }))
        }
        RpcRequest::AcpForceStop { session_id } => {
            crate::acp::force_stop(&session_id).map_err(map_session_error)?;
            Ok(RpcResponse::ActionAck(ActionAckPayload {
                settled: true,
                already_settled: false,
                detail: None,
            }))
        }
        RpcRequest::AcpSetMode {
            session_id,
            mode_id,
        } => {
            crate::acp::set_mode(&session_id, &mode_id).map_err(map_session_error)?;
            Ok(RpcResponse::ActionAck(ActionAckPayload {
                settled: true,
                already_settled: false,
                detail: None,
            }))
        }
        RpcRequest::AcpSetConfig {
            session_id,
            config_id,
            value,
        } => {
            crate::acp::set_config(&session_id, &config_id, &value).map_err(map_session_error)?;
            Ok(RpcResponse::ActionAck(ActionAckPayload {
                settled: true,
                already_settled: false,
                detail: None,
            }))
        }
        RpcRequest::AcpCancelWorkItem {
            session_id,
            kind,
            target,
            subagent,
        } => {
            crate::acp::cancel_work_item(&session_id, &kind, &target, subagent.as_deref())
                .map_err(map_session_error)?;
            Ok(RpcResponse::ActionAck(ActionAckPayload {
                settled: true,
                already_settled: false,
                detail: None,
            }))
        }
        RpcRequest::AcpKillTerminal {
            session_id,
            terminal_id,
        } => {
            crate::acp::kill_terminal(&session_id, &terminal_id).map_err(map_session_error)?;
            Ok(RpcResponse::ActionAck(ActionAckPayload {
                settled: true,
                already_settled: false,
                detail: None,
            }))
        }
        RpcRequest::AcpReconnect { session_id } => {
            let snap = crate::acp::reconnect(&session_id).map_err(map_session_error)?;
            Ok(RpcResponse::AcpSnapshot {
                session: to_json(&snap)?,
            })
        }
        RpcRequest::AcpResumeSession { session_id } => {
            let snap =
                crate::acp::resume_after_reconnect(&session_id).map_err(map_session_error)?;
            Ok(RpcResponse::AcpSnapshot {
                session: to_json(&snap)?,
            })
        }
        RpcRequest::AcpClose { session_id } => {
            crate::workbench_restore::close_conversation(&ctx.db, &session_id)
                .map_err(map_session_error)?;
            Ok(RpcResponse::ActionAck(ActionAckPayload {
                settled: true,
                already_settled: false,
                detail: None,
            }))
        }
        RpcRequest::AcpForkSession {
            session_id,
            source_native_id,
            message_id,
            initial_prompt,
        } => handle_acp_fork_session(
            ctx,
            &session_id,
            source_native_id.as_deref(),
            message_id.as_deref(),
            initial_prompt,
        ),
        RpcRequest::AcpRespondPermission {
            session_id,
            request_id,
            option_id,
            cancelled,
        } => {
            let opt = if cancelled { None } else { option_id.as_deref() };
            if let Some(opt_id) = opt {
                ensure_permission_option_allowed(
                    ctx,
                    &session_id,
                    &request_id,
                    opt_id,
                    "acp_respond_permission",
                )?;
            }
            let ack = settle_idempotently(&session_id, &request_id, || {
                crate::acp::respond_permission(&session_id, &request_id, opt)
            })?;
            audit_allowed(
                ctx,
                AuditEventKind::ApprovalSubmitted,
                "acp_respond_permission",
                Some(&session_id),
            );
            Ok(RpcResponse::ActionAck(ack))
        }
        RpcRequest::AcpRespondBatchPermission {
            session_id,
            decisions,
        } => {
            // Atomic pre-check: validate ALL non-cancelled decisions BEFORE settling ANY decision,
            // so a tampered batch containing a persistent option cannot partially settle.
            for decision in &decisions {
                if !decision.cancelled {
                    if let Some(opt_id) = decision.option_id.as_deref() {
                        ensure_permission_option_allowed(
                            ctx,
                            &session_id,
                            &decision.request_id,
                            opt_id,
                            "acp_respond_batch_permission",
                        )?;
                    }
                }
            }
            let mut settled_count = 0usize;
            let mut already_count = 0usize;
            for decision in decisions {
                let opt = if decision.cancelled {
                    None
                } else {
                    decision.option_id.as_deref()
                };
                let ack = settle_idempotently(&session_id, &decision.request_id, || {
                    crate::acp::respond_permission(&session_id, &decision.request_id, opt)
                })?;
                if ack.settled {
                    settled_count += 1;
                } else if ack.already_settled {
                    already_count += 1;
                }
            }
            audit_allowed(
                ctx,
                AuditEventKind::ApprovalSubmitted,
                "acp_respond_batch_permission",
                Some(&session_id),
            );
            Ok(RpcResponse::ActionAck(ActionAckPayload {
                settled: settled_count > 0,
                already_settled: settled_count == 0 && already_count > 0,
                detail: Some(format!(
                    "settled={settled_count}, already_settled={already_count}"
                )),
            }))
        }
        RpcRequest::AcpRespondAccess {
            session_id,
            request_id,
            decision,
        } => {
            let ack = settle_idempotently(&session_id, &request_id, || {
                crate::acp::respond_access(&session_id, &request_id, decision.as_str())
            })?;
            audit_allowed(
                ctx,
                AuditEventKind::ApprovalSubmitted,
                "acp_respond_access",
                Some(&session_id),
            );
            Ok(RpcResponse::ActionAck(ack))
        }
        RpcRequest::AcpRespondElicitation {
            session_id,
            request_id,
            action,
            content,
        } => {
            let action_str = elicitation_action_str(action);
            let ack = settle_idempotently(&session_id, &request_id, || {
                match crate::acp::respond_elicitation(
                    &session_id,
                    &request_id,
                    action_str,
                    content.as_ref(),
                ) {
                    Ok(()) => Ok(()),
                    Err(form_err) => {
                        if content.is_none() {
                            crate::acp::respond_url_elicitation(&session_id, &request_id, action_str)
                                .or(Err(form_err))
                        } else {
                            Err(form_err)
                        }
                    }
                }
            })?;
            audit_allowed(
                ctx,
                AuditEventKind::ApprovalSubmitted,
                "acp_respond_elicitation",
                Some(&session_id),
            );
            Ok(RpcResponse::ActionAck(ack))
        }
        RpcRequest::AcpQueueAdd {
            session_id,
            text,
            attachments,
        } => {
            let labels = build_queue_labels(&attachments);
            let mapped = map_attachments(&attachments);
            crate::acp::queue(
                &session_id,
                QueueOp::Add {
                    text,
                    attachments: mapped,
                    labels,
                    immediate: false,
                },
            )
            .map_err(map_session_error)?;
            Ok(RpcResponse::ActionAck(ActionAckPayload {
                settled: true,
                already_settled: false,
                detail: None,
            }))
        }
        RpcRequest::AcpQueueUpdate {
            session_id,
            item_id,
            text,
        } => {
            crate::acp::queue(&session_id, QueueOp::Update { id: item_id, text })
                .map_err(map_session_error)?;
            Ok(RpcResponse::ActionAck(ActionAckPayload {
                settled: true,
                already_settled: false,
                detail: None,
            }))
        }
        RpcRequest::AcpQueueRemove {
            session_id,
            item_id,
        } => {
            crate::acp::queue(&session_id, QueueOp::Remove { id: item_id })
                .map_err(map_session_error)?;
            Ok(RpcResponse::ActionAck(ActionAckPayload {
                settled: true,
                already_settled: false,
                detail: None,
            }))
        }
        RpcRequest::AcpQueueSetPaused { session_id, paused } => {
            let op = if paused { QueueOp::Pause } else { QueueOp::Resume };
            crate::acp::queue(&session_id, op).map_err(map_session_error)?;
            Ok(RpcResponse::ActionAck(ActionAckPayload {
                settled: true,
                already_settled: false,
                detail: None,
            }))
        }
        RpcRequest::AcpQueueSendNow {
            session_id,
            item_id,
        } => {
            crate::acp::queue(&session_id, QueueOp::SendNow { id: item_id })
                .map_err(map_session_error)?;
            Ok(RpcResponse::ActionAck(ActionAckPayload {
                settled: true,
                already_settled: false,
                detail: None,
            }))
        }
        RpcRequest::AcpRewindCheckpoint {
            session_id,
            target,
            confirmed,
        } => {
            if !confirmed {
                return Err(RpcErrorPayload::new(
                    ErrorCode::InvalidRequest,
                    "Explicit user confirmation is required before reverting a checkpoint",
                ));
            }
            match target {
                RewindTarget::Turn { turn_id, path } => {
                    let res =
                        crate::acp::revert_checkpoint(&session_id, &turn_id, path.as_deref())
                            .map_err(map_session_error)?;
                    audit_allowed(
                        ctx,
                        AuditEventKind::CheckpointReverted,
                        "acp_rewind_checkpoint",
                        Some(&session_id),
                    );
                    Ok(RpcResponse::AcpRevertResult(AcpRevertOutcomePayload {
                        turn_id: res.turn_id,
                        restored: res.restored,
                        deleted: res.deleted,
                        undo_id: res.undo_id,
                    }))
                }
                RewindTarget::Hunk {
                    scope,
                    path,
                    base_ref,
                    expected_hash,
                    hunk,
                } => {
                    let res = crate::acp::revert_hunk(
                        &session_id,
                        &scope,
                        &path,
                        &base_ref,
                        &expected_hash,
                        AcpHunkRange {
                            old_start: hunk.old_start,
                            old_count: hunk.old_count,
                            new_start: hunk.new_start,
                            new_count: hunk.new_count,
                        },
                    )
                    .map_err(map_session_error)?;
                    audit_allowed(
                        ctx,
                        AuditEventKind::CheckpointReverted,
                        "acp_rewind_hunk",
                        Some(&session_id),
                    );
                    Ok(RpcResponse::AcpHunkRevertResult(
                        AcpHunkRevertOutcomePayload {
                            status: res.status.to_owned(),
                            reason: res.reason.map(str::to_owned),
                            path: res.path,
                            undo_id: res.undo_id,
                        },
                    ))
                }
            }
        }
        RpcRequest::AcpUndoRewind {
            session_id,
            undo_id,
            confirmed,
        } => {
            if !confirmed {
                return Err(RpcErrorPayload::new(
                    ErrorCode::InvalidRequest,
                    "Explicit user confirmation is required before undoing a revert",
                ));
            }
            let res =
                crate::acp::undo_revert(&session_id, &undo_id).map_err(map_session_error)?;
            audit_allowed(
                ctx,
                AuditEventKind::CheckpointReverted,
                "acp_undo_rewind",
                Some(&session_id),
            );
            Ok(RpcResponse::AcpUndoResult(AcpUndoOutcomePayload {
                status: res.status.to_owned(),
                reason: res.reason.map(str::to_owned),
                paths: res.paths,
            }))
        }

        // --- High-Risk Persistent Auth (already verified by authz gate) ---
        RpcRequest::AcpAddPermissionRule {
            session_id,
            request_id,
        } => {
            let draft = crate::acp::permission_rule_draft(&session_id, &request_id)
                .map_err(map_session_error)?;
            let before = crate::acp::permission_rules::list(&ctx.db)
                .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
            let rule = crate::acp::permission_rules::insert(
                &ctx.db,
                &draft.project_key,
                &draft.tool_id,
                &draft.candidate,
            )
            .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
            if let Err(err) =
                crate::acp::respond_permission(&session_id, &request_id, Some(&draft.option_id))
            {
                if !before.iter().any(|existing| existing.id == rule.id) {
                    let _ = crate::acp::permission_rules::delete(&ctx.db, &rule.id);
                }
                return Err(map_session_error(err));
            }
            audit_allowed(
                ctx,
                AuditEventKind::HighRiskAction,
                "acp_add_permission_rule",
                Some(&session_id),
            );
            Ok(RpcResponse::AcpPermissionRule {
                rule: to_json(&rule)?,
            })
        }
        RpcRequest::AcpSetAutoApprove {
            session_id,
            enabled,
        } => {
            let mode =
                crate::acp::set_auto_approve(&session_id, enabled).map_err(map_session_error)?;
            let _ = crate::workbench_restore::record_mode(&ctx.db, &session_id, mode);
            audit_allowed(
                ctx,
                AuditEventKind::HighRiskAction,
                "acp_set_auto_approve",
                Some(&session_id),
            );
            Ok(RpcResponse::ActionAck(ActionAckPayload {
                settled: true,
                already_settled: false,
                detail: Some(format!("auto_approve={enabled}")),
            }))
        }

        // --- PTY Terminal ---
        RpcRequest::PtyListSessions => {
            let remote_hosts = build_remote_project_host_map(&ctx.db);
            let sessions = crate::session_host::list()
                .into_iter()
                .filter_map(|s| serialize_pty_session(&s, &remote_hosts))
                .collect();
            Ok(RpcResponse::PtySessions { sessions })
        }
        RpcRequest::PtyReplay {
            session_id,
            after_offset,
        } => {
            let payload =
                crate::session_host::replay_since(&session_id, after_offset).map_err(map_pty_error)?;
            Ok(RpcResponse::PtyReplay(payload))
        }
        RpcRequest::PtyWriteInput {
            session_id,
            data_base64,
        } => {
            crate::session_host::write(&session_id, &data_base64).map_err(map_pty_error)?;
            Ok(RpcResponse::ActionAck(ActionAckPayload {
                settled: true,
                already_settled: false,
                detail: None,
            }))
        }
        RpcRequest::PtySetWidthMode {
            session_id,
            take_control,
            cols,
            rows,
        } => {
            let owner = if take_control {
                PtyWidthOwner::Mobile {
                    device_id: ctx.device_id.clone(),
                }
            } else {
                PtyWidthOwner::Desktop
            };
            let size = match (cols, rows) {
                (Some(c), Some(r)) => Some((c, r)),
                _ => None,
            };
            let grid = crate::session_host::set_width_owner(&session_id, owner, size)
                .map_err(map_pty_error)?;
            Ok(RpcResponse::PtyGrid(grid))
        }
        RpcRequest::PtyResize {
            session_id,
            cols,
            rows,
        } => {
            let requester = PtyWidthOwner::Mobile {
                device_id: ctx.device_id.clone(),
            };
            let grid = crate::session_host::resize_owned(&session_id, cols, rows, &requester)
                .map_err(|err| {
                    if err.contains("另一端控制") {
                        RpcErrorPayload::new(ErrorCode::Conflict, err)
                    } else {
                        map_pty_error(err)
                    }
                })?;
            Ok(RpcResponse::PtyGrid(grid))
        }
        RpcRequest::PtyClose { session_id } => {
            crate::session_host::close(&session_id).map_err(map_pty_error)?;
            Ok(RpcResponse::ActionAck(ActionAckPayload {
                settled: true,
                already_settled: false,
                detail: None,
            }))
        }

        // --- Quick Launch, Resume & SSH Attach (R7) ---
        RpcRequest::LaunchCatalog => handle_launch_catalog(ctx),
        RpcRequest::LaunchSession { request } => handle_launch_session(ctx, request),
        RpcRequest::AttachRemoteSession {
            target_id,
            remote_session_id,
        } => handle_attach_remote_session(ctx, &target_id, &remote_session_id),

        // --- Read-Only Overview (R9) ---
        RpcRequest::OverviewSnapshot => handle_overview_snapshot(ctx),
        RpcRequest::OverviewRefreshQuota { tool_id } => {
            handle_overview_refresh_quota(ctx, tool_id.as_deref())
        }
        RpcRequest::OverviewHistoryList {
            query,
            tool_id,
            limit,
            offset,
        } => handle_overview_history_list(ctx, query, tool_id, limit, offset),
        RpcRequest::OverviewHistoryDetail { session_id, source } => {
            handle_overview_history_detail(ctx, &session_id, source.as_deref())
        }
        RpcRequest::OverviewUsageReport { days } => handle_overview_usage_report(ctx, days),
    }
}

fn handle_host_status(ctx: &RpcContext) -> Result<RpcResponse, RpcErrorPayload> {
    let cfg = load_config(&ctx.db)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
    let permission = get_device(&ctx.db, &ctx.device_id)
        .ok()
        .flatten()
        .map(|d| d.permission)
        .unwrap_or(DevicePermission::Readonly);
    Ok(RpcResponse::HostStatus(HostStatusPayload {
        host_id: cfg.host_id,
        host_name: cfg.host_name,
        protocol: PROTOCOL_NAME.to_owned(),
        app_version: env!("CARGO_PKG_VERSION").to_owned(),
        permission,
        allow_persistent_rules: cfg.allow_persistent_rules,
        keep_awake_enabled: cfg.keep_awake,
        transport: ctx.transport,
        server_time: unix_now_secs(),
    }))
}

fn handle_subscribe(
    ctx: &RpcContext,
    acp_cursors: std::collections::BTreeMap<String, u64>,
    pty_offsets: std::collections::BTreeMap<String, u64>,
) -> Result<RpcResponse, RpcErrorPayload> {
    let mut acp_catchups = Vec::with_capacity(acp_cursors.len());
    for (session_id, after_seq) in acp_cursors {
        if let Ok(payload) = acp_catch_up(&session_id, after_seq) {
            acp_catchups.push(payload);
        }
    }
    let mut pty_replays = Vec::with_capacity(pty_offsets.len());
    for (session_id, after_offset) in pty_offsets {
        if let Ok(payload) = crate::session_host::replay_since(&session_id, Some(after_offset)) {
            pty_replays.push(payload);
        }
    }
    let attn = collect_live_attention_with_db(Some(&ctx.db));
    Ok(RpcResponse::Subscribed(SubscribeResult {
        acp_catchups,
        pty_replays,
        attention: attn.items,
        secret_notices: attn.secret_notices,
    }))
}

fn handle_workbench_snapshot(ctx: &RpcContext) -> Result<RpcResponse, RpcErrorPayload> {
    let cfg = load_config(&ctx.db)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
    let attn = collect_live_attention_with_db(Some(&ctx.db));
    let remote_hosts = build_remote_project_host_map(&ctx.db);
    let acp_list = crate::acp::list();
    let pty_list = crate::session_host::list();
    let pty_grids = crate::session_host::list_grid_states();

    let mut attached_remote_ids: HashSet<String> = HashSet::new();
    for pty in &pty_list {
        if let Some(rid) = &pty.remote_session_id {
            attached_remote_ids.insert(rid.clone());
        }
    }
    let unattached_remote_sessions = crate::launch::list_remote_sessions(&ctx.db)
        .unwrap_or_default()
        .into_iter()
        .filter(|entry| !attached_remote_ids.contains(&entry.remote_session_id))
        .filter_map(|entry| serde_json::to_value(entry).ok())
        .collect();

    Ok(RpcResponse::WorkbenchSnapshot(WorkbenchSnapshotPayload {
        host_id: cfg.host_id,
        host_name: cfg.host_name,
        generated_at: unix_now_secs(),
        attention: attn.items,
        secret_notices: attn.secret_notices,
        acp_sessions: acp_list
            .into_iter()
            .filter_map(|s| serde_json::to_value(s).ok())
            .collect(),
        pty_sessions: pty_list
            .into_iter()
            .filter_map(|s| serialize_pty_session(&s, &remote_hosts))
            .collect(),
        pty_grids,
        unattached_remote_sessions,
    }))
}

fn serialize_pty_session(
    session: &crate::session_host::SessionSnapshot,
    remote_hosts: &RemoteProjectHostMap,
) -> Option<Value> {
    let mut val = serde_json::to_value(session).ok()?;
    let (target_id, host_label) =
        resolve_pty_remote_host(session.project_id.as_deref(), Some(remote_hosts));
    if let (Some(tid), Some(obj)) = (target_id, val.as_object_mut()) {
        obj.insert("targetId".to_owned(), Value::String(tid));
        obj.insert("hostLabel".to_owned(), Value::String(host_label));
    }
    Some(val)
}

fn handle_launch_catalog(ctx: &RpcContext) -> Result<RpcResponse, RpcErrorPayload> {
    let mut projects = Vec::new();
    for project in crate::projects::list(&ctx.db).unwrap_or_default() {
        let Ok(mut val) = serde_json::to_value(&project) else {
            continue;
        };
        if let Some(obj) = val.as_object_mut() {
            obj.insert("isRemote".to_owned(), Value::Bool(false));
            if let Some(path) = project.path.as_deref().filter(|p| !p.trim().is_empty()) {
                match crate::git_context::worktrees_checked(std::path::Path::new(path)) {
                    Ok(worktrees) => {
                        obj.insert(
                            "worktrees".to_owned(),
                            serde_json::to_value(worktrees).unwrap_or(Value::Array(Vec::new())),
                        );
                    }
                    Err(err) => {
                        obj.insert("worktrees".to_owned(), Value::Array(Vec::new()));
                        obj.insert("worktreeError".to_owned(), Value::String(err));
                    }
                }
            }
        }
        projects.push(val);
    }

    let remote_projects_all = crate::remote::list_projects(&ctx.db, None).unwrap_or_default();
    for rp in &remote_projects_all {
        if let Ok(mut val) = serde_json::to_value(rp) {
            if let Some(obj) = val.as_object_mut() {
                obj.insert("isRemote".to_owned(), Value::Bool(true));
                obj.insert(
                    "remoteProjectKey".to_owned(),
                    Value::String(format!("remote:{}", rp.id)),
                );
            }
            projects.push(val);
        }
    }

    let workspaces = crate::workspaces::session_contexts(&ctx.db)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|w| serde_json::to_value(w).ok())
        .collect();
    let presets = crate::acp_presets::list(&ctx.db)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|p| serde_json::to_value(p).ok())
        .collect();
    let catalog = crate::commands::adapter_catalog_for_db(&ctx.db)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err.message))?;
    let adapters = catalog
        .registered
        .into_iter()
        .filter_map(|d| serde_json::to_value(d).ok())
        .collect();
    let remote_targets = crate::remote::list_targets(&ctx.db)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|t| {
            let mut val = serde_json::to_value(&t).ok()?;
            if let Some(obj) = val.as_object_mut() {
                let target_projects: Vec<Value> = remote_projects_all
                    .iter()
                    .filter(|rp| rp.target_id == t.id)
                    .filter_map(|rp| {
                        let mut pval = serde_json::to_value(rp).ok()?;
                        if let Some(pobj) = pval.as_object_mut() {
                            pobj.insert(
                                "remoteProjectKey".to_owned(),
                                Value::String(format!("remote:{}", rp.id)),
                            );
                        }
                        Some(pval)
                    })
                    .collect();
                obj.insert("projects".to_owned(), Value::Array(target_projects));
            }
            Some(val)
        })
        .collect();

    Ok(RpcResponse::LaunchCatalog(LaunchCatalogPayload {
        generated_at: unix_now_secs(),
        projects,
        workspaces,
        presets,
        adapters,
        remote_targets,
    }))
}

fn resolve_remote_project_key(
    db: &Database,
    target_id: Option<&str>,
    requested_project_id: Option<&str>,
    directory: Option<&str>,
) -> Result<String, RpcErrorPayload> {
    let remote_projects = crate::remote::list_projects(db, target_id)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err.to_string()))?;

    if let Some(raw_pid) = requested_project_id
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        let bare = raw_pid.strip_prefix("remote:").unwrap_or(raw_pid);
        if let Some(found) = remote_projects.iter().find(|rp| rp.id == bare) {
            return Ok(format!("remote:{}", found.id));
        }
        return Err(RpcErrorPayload::new(
            ErrorCode::NotFound,
            format!("Remote project '{bare}' not found on configured SSH target"),
        ));
    }

    if let Some(dir) = directory.map(str::trim).filter(|d| !d.is_empty()) {
        let dir_norm = dir.trim_end_matches('/');
        if let Some(best) = remote_projects
            .iter()
            .filter(|rp| {
                let root = rp.path.trim().trim_end_matches('/');
                dir_norm == root
                    || dir_norm
                        .strip_prefix(root)
                        .is_some_and(|tail| tail.starts_with('/'))
            })
            .max_by_key(|rp| rp.path.len())
        {
            return Ok(format!("remote:{}", best.id));
        }
    }

    if let Some(first) = remote_projects.first() {
        return Ok(format!("remote:{}", first.id));
    }

    Err(RpcErrorPayload::new(
        ErrorCode::NotFound,
        "No remote project is configured on this SSH target; add a remote project on desktop first",
    ))
}

/// Build a validated desktop `LaunchEnvelope` from a mobile `RemoteLaunchRequest` (R7).
pub(crate) fn build_launch_envelope(
    db: &Database,
    request: RemoteLaunchRequest,
) -> Result<crate::launch::LaunchEnvelope, RpcErrorPayload> {
    let interaction = match request.interaction {
        RemoteLaunchInteraction::Acp => crate::launch::InteractionMode::Acp,
        RemoteLaunchInteraction::Terminal => crate::launch::InteractionMode::Terminal,
    };
    let mode = match request.mode {
        RemoteLaunchMode::Normal => LaunchMode::Normal,
        RemoteLaunchMode::Yolo => LaunchMode::Yolo,
    };

    // Resolve optional ACP preset configuration (never includes MCP secrets; ACP-only per launch.rs:1950-1960).
    let (protocol, additional_directories, system_prompt, mcp_servers) =
        if interaction == crate::launch::InteractionMode::Acp {
            if let Some(preset_id) = request.preset_id.as_deref() {
                let preset = crate::acp_presets::list(db)
                    .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?
                    .into_iter()
                    .find(|p| p.id == preset_id)
                    .ok_or_else(|| {
                        RpcErrorPayload::new(
                            ErrorCode::NotFound,
                            format!("Preset '{preset_id}' not found"),
                        )
                    })?;
                let mcp_specs = preset
                    .mcp_servers
                    .into_iter()
                    .map(|m| crate::acp::protocol::McpServerSpec {
                        name: m.name,
                        transport: m.transport,
                        command: m.command,
                        args: m.args,
                        environment: std::collections::BTreeMap::new(),
                        url: m.url,
                        headers: std::collections::BTreeMap::new(),
                    })
                    .collect();
                (
                    Some(preset.protocol),
                    preset.additional_directories,
                    preset.system_prompt,
                    mcp_specs,
                )
            } else {
                (None, Vec::new(), None, Vec::new())
            }
        } else {
            (None, Vec::new(), None, Vec::new())
        };

    let directory = request.worktree_path.or(request.directory);
    let is_remote = request.target_id.is_some()
        || request
            .project_id
            .as_deref()
            .is_some_and(|id| id.starts_with("remote:"));

    let project_id = if is_remote {
        Some(resolve_remote_project_key(
            db,
            request.target_id.as_deref(),
            request.project_id.as_deref(),
            directory.as_deref(),
        )?)
    } else {
        request.project_id
    };

    let resume_id = request
        .resume_native_id
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());

    let (session_id, remote_intent, envelope_resume_native_id, initial_prompt) =
        match (interaction, is_remote, resume_id) {
            // Remote Terminal history resume uses `RemoteLaunchIntent::Conversation { native_id }`.
            (crate::launch::InteractionMode::Terminal, true, Some(native_id)) => (
                None,
                Some(crate::launch::RemoteLaunchIntent::Conversation { native_id }),
                None,
                None,
            ),
            // Local Terminal history resume passes the CLI's `native_id` directly in `LaunchRequest.session_id`
            // so `launch::plan_with_stage_for` resolves it once via `history::unique_session_id` -> `history::resume_plan`
            // (preserving retained account context and surfacing multi-account ambiguity errors).
            (crate::launch::InteractionMode::Terminal, false, Some(native_id)) => {
                (Some(native_id), None, None, request.initial_prompt)
            }
            // Regular Terminal launch (local or remote).
            (crate::launch::InteractionMode::Terminal, true, None) => (
                None,
                Some(crate::launch::RemoteLaunchIntent::New),
                None,
                request.initial_prompt,
            ),
            (crate::launch::InteractionMode::Terminal, false, None) => {
                (None, None, None, request.initial_prompt)
            }
            // ACP launch or ACP native resume (local or remote).
            (crate::launch::InteractionMode::Acp, remote, native_opt) => (
                None,
                remote.then_some(crate::launch::RemoteLaunchIntent::New),
                native_opt,
                request.initial_prompt,
            ),
        };

    Ok(crate::launch::LaunchEnvelope {
        request: crate::launch::LaunchRequest {
            tool_id: request.tool_id,
            project_id,
            session_id,
            directory,
            initial_prompt,
            mode,
            resume_latest: false,
            agent: None,
            session_options: None,
            remote_intent,
            interaction: Some(interaction),
        },
        worktree_intent: crate::launch::WorktreeIntent::Given,
        task_text: None,
        worktree: crate::launch::WorktreeLaunchOptions::default(),
        acp_terminal_login: false,
        resume_native_id: envelope_resume_native_id,
        protocol,
        additional_directories,
        system_prompt,
        mcp_servers,
        acp_initial_settings: Vec::new(),
        initial_attachments: Vec::new(),
    })
}

fn handle_launch_session(
    ctx: &RpcContext,
    request: RemoteLaunchRequest,
) -> Result<RpcResponse, RpcErrorPayload> {
    let envelope = build_launch_envelope(&ctx.db, request)?;
    let Some(app) = &ctx.app else {
        return Err(RpcErrorPayload::new(
            ErrorCode::UnsupportedCapability,
            "Desktop launch host is unavailable in headless test mode",
        ));
    };
    let result = crate::commands::launch_now(app, envelope)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InvalidRequest, err.message))?;
    Ok(RpcResponse::LaunchResult {
        result: to_json(&result)?,
    })
}

/// Build a validated `LaunchEnvelope` for reattaching an unattached SSH remote session (R3, ADR-4).
pub(crate) fn build_attach_remote_envelope(
    db: &Database,
    target_id: &str,
    remote_session_id: &str,
    entry_json: &Value,
) -> Result<crate::launch::LaunchEnvelope, RpcErrorPayload> {
    let tool_id = entry_json
        .get("toolId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let directory = entry_json
        .get("directory")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let raw_project_id = entry_json
        .get("projectId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty());

    let project_id = match raw_project_id {
        Some(pid) if pid.starts_with("remote:") => pid.to_owned(),
        Some(pid) => format!("remote:{pid}"),
        None => resolve_remote_project_key(db, Some(target_id), None, directory.as_deref())?,
    };

    let mode = match entry_json.get("mode").and_then(Value::as_str) {
        Some("yolo") => LaunchMode::Yolo,
        _ => LaunchMode::Normal,
    };
    let interaction = match entry_json.get("interaction").and_then(Value::as_str) {
        Some("acp") => crate::launch::InteractionMode::Acp,
        _ => crate::launch::InteractionMode::Terminal,
    };

    Ok(crate::launch::LaunchEnvelope {
        request: crate::launch::LaunchRequest {
            tool_id,
            project_id: Some(project_id),
            session_id: None,
            directory,
            initial_prompt: None,
            mode,
            resume_latest: false,
            agent: None,
            session_options: None,
            remote_intent: Some(crate::launch::RemoteLaunchIntent::Reattach {
                remote_session_id: remote_session_id.to_owned(),
            }),
            interaction: Some(interaction),
        },
        worktree_intent: crate::launch::WorktreeIntent::Given,
        task_text: None,
        worktree: crate::launch::WorktreeLaunchOptions::default(),
        acp_terminal_login: false,
        resume_native_id: None,
        protocol: None,
        additional_directories: Vec::new(),
        system_prompt: None,
        mcp_servers: Vec::new(),
        acp_initial_settings: Vec::new(),
        initial_attachments: Vec::new(),
    })
}

fn handle_attach_remote_session(
    ctx: &RpcContext,
    target_id: &str,
    remote_session_id: &str,
) -> Result<RpcResponse, RpcErrorPayload> {
    let discovered = crate::launch::discover_remote_sessions(&ctx.db, Some(target_id))
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InvalidRequest, err))?;
    let entry_json = discovered
        .into_iter()
        .filter_map(|item| serde_json::to_value(item).ok())
        .find(|item| item.get("remoteSessionId").and_then(Value::as_str) == Some(remote_session_id))
        .ok_or_else(|| {
            RpcErrorPayload::new(
                ErrorCode::NotFound,
                format!("Remote session '{remote_session_id}' not found on target '{target_id}'"),
            )
        })?;
    let envelope =
        build_attach_remote_envelope(&ctx.db, target_id, remote_session_id, &entry_json)?;
    let Some(app) = &ctx.app else {
        return Err(RpcErrorPayload::new(
            ErrorCode::UnsupportedCapability,
            "Desktop launch host is unavailable in headless test mode",
        ));
    };
    let result = crate::commands::launch_now(app, envelope)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InvalidRequest, err.message))?;
    Ok(RpcResponse::LaunchResult {
        result: to_json(&result)?,
    })
}

fn handle_overview_snapshot(ctx: &RpcContext) -> Result<RpcResponse, RpcErrorPayload> {
    let cfg = load_config(&ctx.db)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
    let catalog = crate::commands::adapter_catalog_for_db(&ctx.db)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err.message))?;
    let mut failures = Vec::new();
    let quota_items = build_quota_items(&ctx.db, &catalog, &mut failures);

    let report_filter = default_history_filter(None, None, None);
    let usage_report = match crate::history::usage_report(&ctx.db, &report_filter) {
        Ok(report) => serde_json::to_value(report).unwrap_or(Value::Null),
        Err(err) => {
            failures.push(json!({ "source": "usage_report", "error": err }));
            Value::Null
        }
    };

    let list_filter = default_history_filter(None, None, Some(50));
    let recent_history = match crate::history::list(&ctx.db, &list_filter) {
        Ok(items) => items
            .into_iter()
            .filter_map(|item| serde_json::to_value(item).ok())
            .collect(),
        Err(err) => {
            failures.push(json!({ "source": "history_list", "error": err }));
            Vec::new()
        }
    };

    Ok(RpcResponse::OverviewSnapshot(OverviewSnapshotPayload {
        host_id: cfg.host_id,
        host_name: cfg.host_name,
        synced_at: unix_now_secs(),
        adapter_catalog: to_json(&catalog)?,
        quota_items,
        usage_report,
        recent_history,
        failures,
    }))
}

fn build_quota_items(
    db: &Database,
    catalog: &crate::adapters::AdapterCatalog,
    failures: &mut Vec<Value>,
) -> Vec<Value> {
    let queries = match crate::usage::list_queries(db) {
        Ok(q) => q,
        Err(err) => {
            failures.push(json!({ "source": "usage_queries", "error": err }));
            Vec::new()
        }
    };
    let caches = match crate::usage::list_cache(db) {
        Ok(c) => c,
        Err(err) => {
            failures.push(json!({ "source": "usage_cache", "error": err }));
            Vec::new()
        }
    };

    let mut items = Vec::new();
    let mut covered_tools = HashSet::new();

    for query in queries {
        let tool_id = query_tool_id(&query);
        if let Some(tid) = &tool_id {
            covered_tools.insert(tid.clone());
        }
        let cache = caches.iter().find(|c| c.query_id == query.id);
        let status = match cache {
            Some(c) if !c.errors.is_empty() && c.success.is_none() => "error",
            Some(c) if c.success.is_some() => "ok",
            Some(c) if !c.errors.is_empty() => "error",
            _ => "idle",
        };
        items.push(json!({
            "queryId": query.id,
            "name": query.config.label,
            "site": query.config.site,
            "toolId": tool_id,
            "supported": true,
            "status": status,
            "enabled": query.config.enabled,
            "cache": cache,
        }));
    }

    // Explicitly publish unsupported / unconfigured adapter metadata per R9 (never fabricate quota!).
    // Uses `adapter.official_usage().is_some()` (never `PublishedDescriptor.association` which is local history).
    let registry = crate::adapters::Registry::builtins();
    for desc in &catalog.registered {
        if covered_tools.contains(desc.descriptor.id) {
            continue;
        }
        let usage_supported = registry
            .get(desc.descriptor.id)
            .is_some_and(|adapter| adapter.official_usage().is_some());
        items.push(json!({
            "queryId": Value::Null,
            "name": desc.descriptor.name,
            "toolId": desc.descriptor.id,
            "supported": usage_supported,
            "status": if usage_supported { "unconfigured" } else { "unsupported" },
            "reason": if usage_supported {
                "No quota query configured on desktop"
            } else {
                "CLI adapter does not support official quota queries"
            },
            "cache": Value::Null,
        }));
    }

    items
}

fn query_tool_id(query: &crate::usage::UsageQuery) -> Option<String> {
    match &query.config.program {
        crate::usage::QueryProgram::Official { tool, .. } => Some(tool.clone()),
        crate::usage::QueryProgram::ProfileBuiltin { provider, .. }
        | crate::usage::QueryProgram::Builtin { provider, .. } => Some(provider.clone()),
        crate::usage::QueryProgram::JavaScript { .. } => None,
    }
}

fn handle_overview_refresh_quota(
    ctx: &RpcContext,
    tool_id: Option<&str>,
) -> Result<RpcResponse, RpcErrorPayload> {
    let queries = crate::usage::list_queries(&ctx.db)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err.message))?;
    for query in queries {
        if !query.config.enabled {
            continue;
        }
        if let Some(filter_tool) = tool_id {
            if query_tool_id(&query).as_deref() != Some(filter_tool) {
                continue;
            }
        }
        let _ = crate::usage::refresh_query(Arc::clone(&ctx.db), &query.id, true);
    }
    let catalog = crate::commands::adapter_catalog_for_db(&ctx.db)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err.message))?;
    let mut failures = Vec::new();
    let items = build_quota_items(&ctx.db, &catalog, &mut failures);
    Ok(RpcResponse::OverviewQuota {
        items,
        synced_at: unix_now_secs(),
    })
}

fn handle_overview_history_list(
    ctx: &RpcContext,
    query: Option<String>,
    tool_id: Option<String>,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<RpcResponse, RpcErrorPayload> {
    let off = offset.unwrap_or(0) as usize;
    let lim = limit.unwrap_or(50).clamp(1, 200);
    let fetch_limit = lim.saturating_add(offset.unwrap_or(0)).min(500);
    let filter = default_history_filter(query, tool_id, Some(fetch_limit));
    let all = crate::history::list(&ctx.db, &filter)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
    let total = u64::try_from(all.len()).ok();
    let items = all
        .into_iter()
        .skip(off)
        .take(lim as usize)
        .filter_map(|item| serde_json::to_value(item).ok())
        .collect();
    Ok(RpcResponse::OverviewHistoryList {
        items,
        total,
        failures: Vec::new(),
    })
}

fn handle_overview_history_detail(
    ctx: &RpcContext,
    session_id: &str,
    source: Option<&str>,
) -> Result<RpcResponse, RpcErrorPayload> {
    if let Some(target_id) = source.filter(|s| !s.trim().is_empty() && *s != "local") {
        crate::remote::ensure_enabled(&ctx.db)
            .map_err(|err| RpcErrorPayload::new(ErrorCode::UnsupportedCapability, err.to_string()))?;
        let target = crate::remote::list_targets(&ctx.db)
            .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err.to_string()))?
            .into_iter()
            .find(|t| t.id == target_id && t.enabled)
            .ok_or_else(|| {
                RpcErrorPayload::new(
                    ErrorCode::NotFound,
                    format!("Remote target '{target_id}' not found or disabled"),
                )
            })?;
        let detail = crate::history::remote_native::detail(
            &crate::adapters::Registry::builtins(),
            &target,
            session_id,
        )
        .map_err(|err| RpcErrorPayload::new(ErrorCode::NotFound, err))?;
        return Ok(RpcResponse::OverviewHistoryDetail {
            detail: to_json(&detail)?,
        });
    }

    let detail = crate::history::detail(&ctx.db, session_id)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::NotFound, err))?;
    Ok(RpcResponse::OverviewHistoryDetail {
        detail: to_json(&detail)?,
    })
}

fn handle_overview_usage_report(
    ctx: &RpcContext,
    days: Option<u32>,
) -> Result<RpcResponse, RpcErrorPayload> {
    let mut filter = default_history_filter(None, None, None);
    if let Some(days) = days.filter(|&d| d > 0) {
        let now_ms = i64::try_from(unix_now_secs()).unwrap_or(0) * 1000;
        let span_ms = i64::from(days) * 24 * 60 * 60 * 1000;
        filter.from_ms = Some(now_ms.saturating_sub(span_ms));
    }
    let report = crate::history::usage_report(&ctx.db, &filter)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
    Ok(RpcResponse::OverviewUsageReport {
        report: to_json(&report)?,
        synced_at: unix_now_secs(),
    })
}

fn default_history_filter(
    search: Option<String>,
    tool_id: Option<String>,
    limit: Option<u32>,
) -> HistoryFilter {
    HistoryFilter {
        tool_id,
        model: None,
        project_id: None,
        search,
        from_ms: None,
        to_ms: None,
        favorite_only: false,
        tools: None,
        limit,
    }
}

/// Idempotently settle a Layer-1 pending approval / access / elicitation item (R3, ADR-4).
///
/// If two clients (desktop + mobile, or two mobile devices) race to answer the same pending card,
/// the first writer settles it atomically inside `acp::Session`; the second writer receives
/// `ActionAckPayload { settled: false, already_settled: true }` when the session is still alive.
fn settle_idempotently(
    session_id: &str,
    request_id: &str,
    action: impl FnOnce() -> Result<(), String>,
) -> Result<ActionAckPayload, RpcErrorPayload> {
    match action() {
        Ok(()) => Ok(ActionAckPayload {
            settled: true,
            already_settled: false,
            detail: None,
        }),
        Err(err) => {
            let session_exists = crate::acp::snapshot(session_id).is_ok();
            let looks_settled = err.contains("已结束")
                || err.contains("已处理")
                || err.contains("不存在")
                || err.contains("已失效")
                || err.contains("expired");
            if session_exists && looks_settled {
                Ok(ActionAckPayload {
                    settled: false,
                    already_settled: true,
                    detail: Some(format!(
                        "Pending request '{request_id}' was already settled by another client"
                    )),
                })
            } else {
                Err(map_session_error(err))
            }
        }
    }
}

fn map_attachments(items: &[RemoteAcpAttachment]) -> Vec<AcpAttachment> {
    items
        .iter()
        .map(|item| match item {
            RemoteAcpAttachment::Image {
                mime_type,
                data_base64,
            } => AcpAttachment::Image {
                mime_type: mime_type.clone(),
                data_base64: data_base64.clone(),
            },
            RemoteAcpAttachment::Audio {
                mime_type,
                data_base64,
            } => AcpAttachment::Audio {
                mime_type: mime_type.clone(),
                data_base64: data_base64.clone(),
            },
            RemoteAcpAttachment::File { path } => AcpAttachment::File { path: path.clone() },
        })
        .collect()
}

fn build_queue_labels(items: &[RemoteAcpAttachment]) -> Vec<QueuedAttachment> {
    items
        .iter()
        .enumerate()
        .map(|(idx, item)| match item {
            RemoteAcpAttachment::Image { mime_type, .. } => QueuedAttachment {
                kind: "image".to_owned(),
                name: format!("image-{} ({mime_type})", idx + 1),
            },
            RemoteAcpAttachment::Audio { mime_type, .. } => QueuedAttachment {
                kind: "audio".to_owned(),
                name: format!("audio-{} ({mime_type})", idx + 1),
            },
            RemoteAcpAttachment::File { path } => QueuedAttachment {
                kind: "file".to_owned(),
                name: path.clone(),
            },
        })
        .collect()
}

fn elicitation_action_str(action: ElicitationAction) -> &'static str {
    match action {
        ElicitationAction::Accept => "accept",
        ElicitationAction::Decline => "decline",
        ElicitationAction::Cancel => "cancel",
    }
}

fn map_session_error(err: String) -> RpcErrorPayload {
    if err.contains("不存在或已结束") || err.contains("会话不存在") {
        RpcErrorPayload::new(ErrorCode::NotFound, err)
    } else if err.contains("已结束") {
        RpcErrorPayload::new(ErrorCode::SessionEnded, err)
    } else if err.contains("不支持") {
        RpcErrorPayload::new(ErrorCode::UnsupportedCapability, err)
    } else {
        RpcErrorPayload::new(ErrorCode::InvalidRequest, err)
    }
}

fn map_pty_error(err: String) -> RpcErrorPayload {
    if err.contains("会话不存在") {
        RpcErrorPayload::new(ErrorCode::NotFound, err)
    } else if err.contains("已经结束") || err.contains("已关闭") {
        RpcErrorPayload::new(ErrorCode::SessionEnded, err)
    } else {
        RpcErrorPayload::new(ErrorCode::InvalidRequest, err)
    }
}

fn to_json<T: serde::Serialize>(value: &T) -> Result<Value, RpcErrorPayload> {
    serde_json::to_value(value).map_err(|err| {
        RpcErrorPayload::new(
            ErrorCode::InternalError,
            format!("Serialization error: {err}"),
        )
    })
}

fn is_persistent_permission_kind(kind: &str) -> bool {
    let normalized = kind.trim().to_ascii_lowercase();
    matches!(normalized.as_str(), "allow_always" | "reject_always")
        || normalized.ends_with("_always")
}

fn ensure_permission_option_allowed(
    ctx: &RpcContext,
    session_id: &str,
    request_id: &str,
    option_id: &str,
    action: &str,
) -> Result<(), RpcErrorPayload> {
    let Some(kind) = crate::acp::pending_permission_option_kind(session_id, request_id, option_id)
    else {
        return Ok(());
    };
    if !is_persistent_permission_kind(&kind) {
        return Ok(());
    }
    let cfg = load_config(&ctx.db)
        .map_err(|err| RpcErrorPayload::new(ErrorCode::InternalError, err))?;
    if !cfg.allow_persistent_rules {
        let _ = record_audit(
            &ctx.db,
            AuditEventKind::ForbiddenRejected,
            AuditOutcome::Denied,
            Some(&ctx.device_id),
            Some(&ctx.device_name),
            Some(ctx.transport),
            Some(action),
            Some(session_id),
            Some(ErrorCode::ForbiddenHighRiskLocked),
        );
        return Err(RpcErrorPayload::forbidden_high_risk_locked(action));
    }
    Ok(())
}

fn audit_allowed(
    ctx: &RpcContext,
    event_kind: AuditEventKind,
    action: &str,
    session_id: Option<&str>,
) {
    let _ = record_audit(
        &ctx.db,
        event_kind,
        AuditOutcome::Allowed,
        Some(&ctx.device_id),
        Some(&ctx.device_name),
        Some(ctx.transport),
        Some(action),
        session_id,
        None,
    );
}

fn handle_acp_fork_session(
    ctx: &RpcContext,
    session_id: &str,
    source_native_id: Option<&str>,
    message_id: Option<&str>,
    initial_prompt: Option<RemoteAcpForkPrompt>,
) -> Result<RpcResponse, RpcErrorPayload> {
    let initial = initial_prompt.map(|prompt| crate::acp::AcpForkPrompt {
        text: prompt.text,
        attachments: map_attachments(&prompt.attachments),
    });
    let target = crate::acp::fork_session_prepare(session_id, source_native_id, message_id, initial)
        .map_err(map_fork_error)?;
    finalize_fork_target(ctx, target)
}

fn finalize_fork_target(
    ctx: &RpcContext,
    target: crate::acp::ForkTarget,
) -> Result<RpcResponse, RpcErrorPayload> {
    match target {
        crate::acp::ForkTarget::Endpoint(snapshot) => Ok(RpcResponse::AcpSnapshot {
            session: to_json(&*snapshot)?,
        }),
        crate::acp::ForkTarget::Launch(envelope) => {
            let forked = envelope.resume_native_id.clone().unwrap_or_default();
            let Some(app) = &ctx.app else {
                crate::acp::take_fork_attachments(&forked);
                return Err(RpcErrorPayload::new(
                    ErrorCode::UnsupportedCapability,
                    "Desktop launch host is unavailable in headless test mode",
                ));
            };
            let launched = crate::commands::launch_now(app, *envelope);
            crate::acp::take_fork_attachments(&forked);
            let started = launched
                .map_err(|err| RpcErrorPayload::new(ErrorCode::InvalidRequest, err.message))?;
            let new_id = started.session_id.ok_or_else(|| {
                RpcErrorPayload::new(
                    ErrorCode::InternalError,
                    "分叉会话已创建但未返回会话编号",
                )
            })?;
            let snap = crate::acp::snapshot(&new_id).map_err(map_session_error)?;
            Ok(RpcResponse::AcpSnapshot {
                session: to_json(&snap)?,
            })
        }
    }
}

fn map_fork_error(err: crate::acp::ForkError) -> RpcErrorPayload {
    match err {
        crate::acp::ForkError::Fork(msg) => map_session_error(msg),
        crate::acp::ForkError::Prompt(code) => RpcErrorPayload::new(ErrorCode::InvalidRequest, code),
        crate::acp::ForkError::Start(msg) => RpcErrorPayload::new(ErrorCode::InternalError, msg),
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::sync::Arc;

    use mobile_protocol::{
        AuditEventKind, AuditOutcome, DevicePermission, DevicePlatform, ErrorCode,
        RemoteAcpForkPrompt, RpcRequest, RpcResponse, RpcResult, TransportKind, WireMessage,
    };
    use serde_json::json;

    use super::{dispatch_rpc, finalize_fork_target, RpcContext};
    use crate::acp::{
        AcpAgentDescriptor, AcpBackground, AcpClientServices, AcpConnectionDescriptor,
        AcpForeground, AcpSessionConfig, AcpSessionInfo, AcpSessionSnapshot, ForkTarget,
        ProtocolPreference, TransportStatus,
    };
    use crate::adapters::LaunchMode;
    use crate::credentials::CredentialStore;
    use crate::database::Database;
    use crate::mobile_remote::authz::{parse_and_authorize, AuthorizedWireMessage};
    use crate::mobile_remote::storage::{
        ensure_host_identity, list_audit, save_config, upsert_paired_device,
        MobileRemoteConfigUpdate, PairedDeviceRecord,
    };

    #[derive(Default)]
    struct DummyCreds(std::sync::Mutex<std::collections::HashMap<String, String>>);

    impl CredentialStore for DummyCreds {
        fn put(&self, id: &str, secret: &str) -> Result<(), String> {
            self.0.lock().unwrap().insert(id.to_owned(), secret.to_owned());
            Ok(())
        }
        fn get(&self, id: &str) -> Result<String, String> {
            self.0
                .lock()
                .unwrap()
                .get(id)
                .cloned()
                .ok_or_else(|| "missing".to_owned())
        }
        fn delete(&self, id: &str) -> Result<(), String> {
            self.0.lock().unwrap().remove(id);
            Ok(())
        }
    }

    fn setup_db_with_devices() -> Arc<Database> {
        let db = Arc::new(Database::open(Path::new(":memory:")).expect("in-memory db"));
        let creds = DummyCreds::default();
        let _ = ensure_host_identity(&db, &creds).expect("host identity");
        save_config(
            &db,
            &creds,
            MobileRemoteConfigUpdate {
                enabled: Some(true),
                host_name: Some("RpcTestHost".to_owned()),
                allow_persistent_rules: Some(false),
                ..Default::default()
            },
        )
        .expect("enable remote");
        upsert_paired_device(
            &db,
            &PairedDeviceRecord {
                device_id: "dev-ro".to_owned(),
                name: "ReadonlyPhone".to_owned(),
                platform: DevicePlatform::Ios,
                pubkey_b64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=".to_owned(),
                permission: DevicePermission::Readonly,
                created_at: 100,
                last_seen_at: 100,
                last_transport: Some(TransportKind::Lan),
                revoked_at: None,
            },
        )
        .expect("insert ro device");
        upsert_paired_device(
            &db,
            &PairedDeviceRecord {
                device_id: "dev-ctl".to_owned(),
                name: "ControlPhone".to_owned(),
                platform: DevicePlatform::Web,
                pubkey_b64: "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=".to_owned(),
                permission: DevicePermission::Control,
                created_at: 100,
                last_seen_at: 100,
                last_transport: Some(TransportKind::Lan),
                revoked_at: None,
            },
        )
        .expect("insert ctl device");
        db
    }

    fn make_ctx(db: Arc<Database>) -> RpcContext {
        RpcContext {
            db,
            app: None,
            device_id: "dev-ctl".to_owned(),
            device_name: "ControlPhone".to_owned(),
            transport: TransportKind::Lan,
        }
    }

    fn sample_endpoint_snapshot(id: &str) -> AcpSessionSnapshot {
        AcpSessionSnapshot {
            id: id.to_owned(),
            has_ssh_owner: false,
            tool_id: "claude".to_owned(),
            project_id: None,
            directory: "/tmp/demo".to_owned(),
            mode: LaunchMode::Normal,
            interaction: "acp",
            state: "ready",
            native_session_id: Some("native-fork-1".to_owned()),
            resume: "resumed",
            auth_error: None,
            timeline: Vec::new(),
            pending: Vec::new(),
            grants: Vec::new(),
            terminals: Vec::new(),
            omitted_terminal_ids: Vec::new(),
            plans: Vec::new(),
            plan: Vec::new(),
            commands: Vec::new(),
            config: AcpSessionConfig::default(),
            info: AcpSessionInfo::default(),
            agent: AcpAgentDescriptor::default(),
            connection: AcpConnectionDescriptor {
                preference: ProtocolPreference::Auto,
                requested: 2,
                version: 2,
                generation: 1,
                transport: "websocket",
                target: "endpoint",
                downgrade: None,
                limits: Vec::new(),
            },
            foreground: AcpForeground::default(),
            background: AcpBackground::default(),
            media: Vec::new(),
            diagnostics: Vec::new(),
            last_turn_reason: "",
            end_reason: "",
            seq: 1,
            services: AcpClientServices {
                kind: "endpoint",
                fs: false,
                terminal: false,
                files: false,
                reason: Some("endpointTransportNoTargetAccess"),
            },
            transport: TransportStatus {
                kind: "websocket",
                target: "endpoint",
                endpoint_id: Some("ep-1".to_owned()),
                name: Some("Endpoint".to_owned()),
                host: Some("127.0.0.1".to_owned()),
                scheme: Some("ws"),
                secure: Some(false),
                auth: "none",
                generation: 1,
                phase: "ready",
                error: None,
            },
            queue: crate::acp::queue::AcpQueue {
                items: Vec::new(),
                paused: false,
                error: String::new(),
            },
            suggestions: Vec::new(),
            auto_approve: false,
            auto_approve_toggle: false,
            stopping_since: None,
        }
    }

    #[test]
    fn authz_enforces_readonly_vs_control_and_preserves_unknown_method_fallback() {
        let db = setup_db_with_devices();

        // 1. `acp_list_files` is ReadOnly -> allowed for both readonly and control devices.
        let list_files_bytes = serde_json::to_vec(&WireMessage::Request {
            id: 1,
            request: RpcRequest::AcpListFiles {
                session_id: "acp-42".to_owned(),
                query: Some("src".to_owned()),
                limit: Some(20),
            },
        })
        .unwrap();
        assert!(matches!(
            parse_and_authorize(&db, "dev-ro", TransportKind::Lan, &list_files_bytes),
            Ok(AuthorizedWireMessage::Request { id: 1, .. })
        ));
        assert!(matches!(
            parse_and_authorize(&db, "dev-ctl", TransportKind::Lan, &list_files_bytes),
            Ok(AuthorizedWireMessage::Request { id: 1, .. })
        ));

        // 2. All 9 Control ACP RPCs are denied for readonly (with session_id audited) and allowed for control.
        let control_requests: Vec<RpcRequest> = vec![
            RpcRequest::AcpSetMode {
                session_id: "acp-42".to_owned(),
                mode_id: "architect".to_owned(),
            },
            RpcRequest::AcpSetConfig {
                session_id: "acp-42".to_owned(),
                config_id: "thought_level".to_owned(),
                value: json!("high"),
            },
            RpcRequest::AcpForceStop {
                session_id: "acp-42".to_owned(),
            },
            RpcRequest::AcpCancelWorkItem {
                session_id: "acp-42".to_owned(),
                kind: "tool".to_owned(),
                target: "call-1".to_owned(),
                subagent: None,
            },
            RpcRequest::AcpKillTerminal {
                session_id: "acp-42".to_owned(),
                terminal_id: "term-1".to_owned(),
            },
            RpcRequest::AcpReconnect {
                session_id: "acp-42".to_owned(),
            },
            RpcRequest::AcpResumeSession {
                session_id: "acp-42".to_owned(),
            },
            RpcRequest::AcpClose {
                session_id: "acp-42".to_owned(),
            },
            RpcRequest::AcpForkSession {
                session_id: "acp-42".to_owned(),
                source_native_id: None,
                message_id: Some("msg-1".to_owned()),
                initial_prompt: Some(RemoteAcpForkPrompt {
                    text: "retry".to_owned(),
                    attachments: Vec::new(),
                }),
            },
        ];

        for (idx, req) in control_requests.into_iter().enumerate() {
            let expected_action = req.method_name();
            let bytes = serde_json::to_vec(&WireMessage::Request {
                id: (idx + 10) as u64,
                request: req,
            })
            .unwrap();

            let err = match parse_and_authorize(&db, "dev-ro", TransportKind::Lan, &bytes) {
                Ok(_) => panic!("readonly must reject {expected_action}"),
                Err(rej) => rej,
            };
            assert_eq!(err.error.code, ErrorCode::ForbiddenReadOnly);
            assert!(!err.disconnect);

            assert!(
                parse_and_authorize(&db, "dev-ctl", TransportKind::Lan, &bytes).is_ok(),
                "control device must allow {expected_action}"
            );
        }

        // Verify readonly denials preserved `session_id = Some("acp-42")` in audit log.
        let audits = list_audit(&db, 50).expect("list audit");
        assert!(audits.iter().any(|entry| {
            entry.event_kind == AuditEventKind::ForbiddenRejected
                && entry.outcome == AuditOutcome::Denied
                && entry.action.as_deref() == Some("acp_set_config")
                && entry.session_id.as_deref() == Some("acp-42")
                && entry.reason_code == Some(ErrorCode::ForbiddenReadOnly)
        }));
        assert!(audits.iter().any(|entry| {
            entry.action.as_deref() == Some("acp_fork_session")
                && entry.session_id.as_deref() == Some("acp-42")
        }));

        // 3. Unknown future method preserves non-disconnecting InvalidRequest (`Invalid wire request payload` + `unknown variant`).
        let unknown_bytes = serde_json::to_vec(&json!({
            "type": "request",
            "id": 99,
            "request": {
                "method": "acp_future_unrecognized_method",
                "params": { "session_id": "acp-42" }
            }
        }))
        .unwrap();
        let unknown_rej = match parse_and_authorize(&db, "dev-ctl", TransportKind::Lan, &unknown_bytes) {
            Ok(_) => panic!("unknown method must fail deserialization"),
            Err(rej) => rej,
        };
        assert_eq!(unknown_rej.request_id, 99);
        assert_eq!(unknown_rej.error.code, ErrorCode::InvalidRequest);
        assert!(!unknown_rej.disconnect);
        assert!(unknown_rej
            .error
            .message
            .contains("Invalid wire request payload"));
        assert!(unknown_rej.error.message.contains("unknown variant"));

        // 4. Prompt Secrets and heavy-config redline probes remain classified and audited.
        let secret_probe = serde_json::to_vec(&json!({
            "type": "request",
            "id": 100,
            "request": { "method": "approve_secret", "params": {} }
        }))
        .unwrap();
        let secret_rej = match parse_and_authorize(&db, "dev-ctl", TransportKind::Lan, &secret_probe) {
            Ok(_) => panic!("secret probe must be rejected"),
            Err(rej) => rej,
        };
        assert_eq!(secret_rej.error.code, ErrorCode::ForbiddenSecretRedline);
        assert!(!secret_rej.disconnect);

        let heavy_probe = serde_json::to_vec(&json!({
            "type": "request",
            "id": 101,
            "request": { "method": "save_config", "params": {} }
        }))
        .unwrap();
        let heavy_rej = match parse_and_authorize(&db, "dev-ctl", TransportKind::Lan, &heavy_probe) {
            Ok(_) => panic!("heavy config write must be rejected"),
            Err(rej) => rej,
        };
        assert_eq!(heavy_rej.error.code, ErrorCode::ForbiddenUnsupportedWrite);
        assert!(!heavy_rej.disconnect);
    }

    #[test]
    fn finalize_fork_target_handles_endpoint_and_headless_launch() {
        let db = setup_db_with_devices();
        let ctx = make_ctx(db);

        // Endpoint fork returns AcpSnapshot directly even without AppHandle.
        let snap = sample_endpoint_snapshot("acp-forked-ep");
        let resp = finalize_fork_target(&ctx, ForkTarget::Endpoint(Box::new(snap)))
            .expect("endpoint fork succeeds");
        match resp {
            RpcResponse::AcpSnapshot { session } => {
                assert_eq!(session["id"], "acp-forked-ep");
                assert_eq!(session["nativeSessionId"], "native-fork-1");
            }
            other => panic!("expected AcpSnapshot, got {other:?}"),
        }

        // Launch fork without AppHandle returns UnsupportedCapability.
        let envelope = crate::launch::LaunchEnvelope {
            request: crate::launch::LaunchRequest {
                tool_id: "claude".to_owned(),
                project_id: None,
                session_id: None,
                directory: Some("/tmp/demo".to_owned()),
                initial_prompt: None,
                mode: LaunchMode::Normal,
                resume_latest: false,
                agent: None,
                session_options: None,
                remote_intent: None,
                interaction: Some(crate::launch::InteractionMode::Acp),
            },
            worktree_intent: crate::launch::WorktreeIntent::Given,
            task_text: None,
            worktree: crate::launch::WorktreeLaunchOptions::default(),
            acp_terminal_login: false,
            resume_native_id: Some("native-fork-2".to_owned()),
            protocol: None,
            additional_directories: Vec::new(),
            system_prompt: None,
            mcp_servers: Vec::new(),
            acp_initial_settings: Vec::new(),
            initial_attachments: Vec::new(),
        };
        let err = finalize_fork_target(&ctx, ForkTarget::Launch(Box::new(envelope)))
            .expect_err("headless Launch fork must return UnsupportedCapability");
        assert_eq!(err.code, ErrorCode::UnsupportedCapability);
    }

    #[tokio::test]
    async fn dispatch_new_acp_rpcs_maps_missing_sessions_and_idempotent_close() {
        let db = setup_db_with_devices();
        let ctx = make_ctx(db);

        let missing_rpcs = vec![
            RpcRequest::AcpListFiles {
                session_id: "nonexistent-acp-rpc-test".to_owned(),
                query: None,
                limit: None,
            },
            RpcRequest::AcpSetMode {
                session_id: "nonexistent-acp-rpc-test".to_owned(),
                mode_id: "code".to_owned(),
            },
            RpcRequest::AcpSetConfig {
                session_id: "nonexistent-acp-rpc-test".to_owned(),
                config_id: "_model".to_owned(),
                value: json!("sonnet"),
            },
            RpcRequest::AcpForceStop {
                session_id: "nonexistent-acp-rpc-test".to_owned(),
            },
            RpcRequest::AcpCancelWorkItem {
                session_id: "nonexistent-acp-rpc-test".to_owned(),
                kind: "tool".to_owned(),
                target: "call-1".to_owned(),
                subagent: None,
            },
            RpcRequest::AcpKillTerminal {
                session_id: "nonexistent-acp-rpc-test".to_owned(),
                terminal_id: "term-1".to_owned(),
            },
            RpcRequest::AcpReconnect {
                session_id: "nonexistent-acp-rpc-test".to_owned(),
            },
            RpcRequest::AcpResumeSession {
                session_id: "nonexistent-acp-rpc-test".to_owned(),
            },
            RpcRequest::AcpForkSession {
                session_id: "nonexistent-acp-rpc-test".to_owned(),
                source_native_id: None,
                message_id: None,
                initial_prompt: None,
            },
        ];

        for req in missing_rpcs {
            let method = req.method_name();
            match dispatch_rpc(ctx.clone(), req).await {
                RpcResult::Err { error } => {
                    assert_eq!(
                        error.code,
                        ErrorCode::NotFound,
                        "{method} on missing session should map to NotFound, got: {error:?}"
                    );
                }
                RpcResult::Ok { data } => {
                    panic!("{method} on missing session should fail, got {data:?}");
                }
            }
        }

        // `acp_close` on an already-gone session succeeds idempotently via `close_conversation`.
        match dispatch_rpc(
            ctx,
            RpcRequest::AcpClose {
                session_id: "nonexistent-acp-rpc-test".to_owned(),
            },
        )
        .await
        {
            RpcResult::Ok {
                data: RpcResponse::ActionAck(ack),
            } => {
                assert!(ack.settled);
                assert!(!ack.already_settled);
            }
            other => panic!("expected ActionAck from acp_close, got {other:?}"),
        }
    }
}
